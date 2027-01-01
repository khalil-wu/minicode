"""Standalone Codex JSON-RPC 2.0 app-server request dispatcher."""
from __future__ import annotations

import asyncio
import base64
import binascii
from collections.abc import Mapping
import copy
from dataclasses import replace
from datetime import datetime, timezone
import errno
import hashlib
import inspect
from ipaddress import IPv6Address
import json
import logging
import os
from pathlib import Path
import re
try:
    import resource
except ImportError:  # pragma: no cover - Windows fallback
    resource = None  # type: ignore[assignment]
import shlex
import shutil
import signal
import stat
import struct
import subprocess
import sys
import threading
import time

try:
    import fcntl
    import pty
    import termios
except ImportError:  # pragma: no cover - Windows fallback
    fcntl = None  # type: ignore[assignment]
    pty = None  # type: ignore[assignment]
    termios = None  # type: ignore[assignment]
from typing import TYPE_CHECKING, Any, Callable
from urllib.parse import quote, urlsplit
import uuid

if TYPE_CHECKING:
    from backend.agent.review_task import ReviewRequest

logger = logging.getLogger(__name__)

from backend.agent.conversation_query_guard import conversation_query_guards
from backend.api.i18n import session_locale, t_api
from backend.official_agents.compaction_owner import CompactionOwnerError, official_compaction_binding, run_official_compaction
from backend.app_server.thread_rollout import (
    SpawnedThreadView, is_subagent_id, read_spawned_thread, spawned_thread_id_from_path,
    record_session_metadata, resolve_thread_id_by_rollout_path, rollout_path,
    session_source, session_source_kind, thread_responses_metadata,
    thread_source_label, thread_turn_responses_metadata,
)
from backend.agent.message import MESSAGE_PHASES, UserCommand
from backend.async_cleanup import (
    CANCELLATION_DRAIN_TIMEOUT_SECONDS,
    await_with_deadline,
    cancel_and_drain,
    to_thread_cancel_safe,
)
from backend.agents.source_roles import source_multi_agent_version_override
from backend.config import (
    SettingsError,
    get_active_provider_id,
    get_provider_profile_settings,
    load_config,
    load_config_layer_stack,
)
from backend.terminal.manager import BackgroundCommandManager
from backend.conversations.models import ConversationSummary
from backend.conversations.multi_agent_version import (
    multi_agent_version_from_snapshot,
    resolve_history_multi_agent_version,
)
from backend.conversations.public_projection import _nonnegative_int, read_guardian_abort_error
from backend.conversations.read_state import initial_read_state
from backend.conversations.repository import ConversationRepository
from backend.feature_flags import feature_flags_payload, load_feature_flags
from backend.hooks.discovery import discover_hook_snapshot
from backend.ids import new_uuid7
from backend.llm.model_registry import create_session_llm
from backend.llm.model_runtime import ModelRuntime
from backend.llm.model_selection import default_model_thinking_level, model_thinking_levels
from backend.plugins.manager import MarketplaceRegistry, PluginManager
from backend.plugins.materializer import MaterializationError
from backend.plugins.policy import PluginSettingsError, _plugin_policy_from_stack
from backend.services.plugin_settings_service import (
    get_plugin_settings,
    list_apps_runtime_snapshot,
    remove_plugin,
)
from backend.skills.loader import SkillDiscoveryCache, SkillLoader
from backend.skills.manager import SkillManager
from backend.skills.runtime_roots import RuntimeSkillRoots
from backend.workspace.executor_fs_native import remove_file
from .fs_watch import FsWatchManager
from .outgoing import OutgoingMessageQueue
from .request_serialization import RequestSerializationQueues
from .additional_context import decode_additional_context, validate_additional_context_names
from .thread_items import has_materialized_history, history_mode, is_local_thread, required_string
from .thread_turns import TurnHistory, record_turn_cut, validate_resume_page, validate_start_history_mode, validate_turn_list
from .token_usage_replay import restored_token_usage, retain_token_counts
from .remote_control import normalize_params as normalize_remote_control_params
from .extended_handlers import AppServerExtendedHandlersMixin
from .protocol import (
    INTERNAL_ERROR,
    INVALID_PARAMS,
    INVALID_REQUEST,
    MAX_USER_INPUT_TEXT_CHARS,
    METHOD_NOT_FOUND,
    OVERLOADED_ERROR_CODE,
    JsonRpcError,
    JsonRpcSession,
    input_too_large_error,
    overloaded_error,
    server_draining_error,
    v2_turn_error,
)
from .turn_bridge import (
    ActiveTurn,
    _format_turn_input,
    _is_hidden_visibility,
    _has_raw_turn_input,
    _parse_turn_input,
    _retained_text_input,
    build_restored_context_builder,
    build_v2_user_item,
    build_v2_tool_item,
    map_tool_name_to_v2_item_type,
    normalize_collaboration_mode,
    normalize_dynamic_tools,
    normalize_sandbox_policy,
    normalize_selected_service_tier,
    parse_turn_environment_requests,
    resolve_model_override_params,
    resolve_thread_instruction_overrides,
    resolve_thread_policy,
    resolve_thread_sandbox_policy,
    run_thread_turn,
    set_message_wire_defaults,
    thread_collaboration_prompt,
    thread_environment_requests,
    validate_and_normalize_environments,
    validate_and_normalize_output_schema,
    validate_and_normalize_permissions_profile,
    validate_and_normalize_runtime_workspace_roots,
    validate_and_normalize_tool_output,
    validate_response_item_image_urls,
    validate_turn_settings_fields,
    validate_user_input_image_urls,
)

_THREAD_OCCURRENCES_DEFAULT_LIMIT = 50
_THREAD_OCCURRENCES_MAX_LIMIT = 250
_FORBIDDEN_CONFIG_KEY_SEGMENTS = frozenset({"__proto__", "prototype", "constructor"})


def _file_sha256(path: Path) -> str:
    try:
        raw = path.read_bytes() if path.is_file() else b""
    except OSError:
        raw = b""
    return hashlib.sha256(raw).hexdigest()


def _extract_item_search_text(item: dict[str, Any]) -> str:
    from backend.conversations.search import extract_item_search_text

    return extract_item_search_text(item)


def _normalize_timestamp_ms(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        if value <= 0:
            return None
        return int(value * 1000) if value < 1_000_000_000_000 else int(value)
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            numeric = float(text)
            if numeric > 0:
                return int(numeric * 1000) if numeric < 1_000_000_000_000 else int(numeric)
        except ValueError:
            pass
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
            return int(parsed.timestamp() * 1000)
        except ValueError:
            return None
    return None


def _encode_pagination_cursor(payload: dict[str, Any]) -> str:
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _decode_pagination_cursor(token: Any, *, expected_kind: str, thread_id: str) -> dict[str, Any]:
    if not isinstance(token, str) or not token.strip():
        raise JsonRpcError(INVALID_PARAMS, f"Invalid {expected_kind} cursor")
    padded = token.strip() + ("=" * ((4 - len(token.strip()) % 4) % 4))
    try:
        decoded = base64.urlsafe_b64decode(padded.encode("ascii"))
        payload = json.loads(decoded.decode("utf-8"))
    except Exception as exc:
        raise JsonRpcError(INVALID_PARAMS, f"Invalid {expected_kind} cursor") from exc
    if (
        not isinstance(payload, dict)
        or payload.get("v") != 1
        or payload.get("kind") != expected_kind
        or payload.get("threadId") != thread_id
    ):
        raise JsonRpcError(INVALID_PARAMS, f"Invalid {expected_kind} cursor")
    return payload


def _parse_sort_direction(params: dict[str, Any], *, default: str) -> str:
    has_direction = "sortDirection" in params and params["sortDirection"] is not None
    has_order = "sortOrder" in params and params["sortOrder"] is not None
    raw_dir = params.get("sortDirection") if has_direction else None
    raw_order = params.get("sortOrder") if has_order else None
    if has_direction and not isinstance(raw_dir, str):
        raise JsonRpcError(INVALID_PARAMS, f"Invalid sortDirection: {raw_dir!r}")
    if has_order and not isinstance(raw_order, str):
        raise JsonRpcError(INVALID_PARAMS, f"Invalid sortOrder: {raw_order!r}")
    if has_direction and has_order:
        if raw_dir.strip().lower() != raw_order.strip().lower():
            raise JsonRpcError(INVALID_PARAMS, "Conflicting sortDirection and sortOrder parameters")
    raw = raw_dir if has_direction else (raw_order if has_order else default)
    normalized = str(raw or "").strip().lower()
    if normalized not in {"asc", "desc"}:
        raise JsonRpcError(INVALID_PARAMS, f"Invalid sortDirection: {raw!r}")
    return normalized


def _parse_page_limit(raw: Any, *, default: int, maximum: int) -> int:
    if raw is None:
        return default
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 0:
        raise JsonRpcError(INVALID_PARAMS, f"Invalid limit: {raw!r}")
    return max(1, min(maximum, raw))


def _is_plain_mcp_output_text(block: Any) -> str | None:
    if not isinstance(block, Mapping):
        return None
    if len(block) != 2 or block.get("type") != "text":
        return None
    text = block.get("text")
    if not isinstance(text, str):
        return None
    idx = 0
    while idx < len(text) and (text[idx].isspace() or text[idx] == "﻿"):
        idx += 1
    trimmed = text[idx:]
    if trimmed.startswith(("{", "[", "```", "~~~")):
        return None
    return text


def _is_deferrable_mcp_result(result: Any) -> bool:
    if not isinstance(result, Mapping):
        return False
    if result.get("structuredContent") is not None or result.get("_meta") is not None:
        return False
    content = result.get("content")
    if not isinstance(content, list) or not content:
        return False
    has_text = False
    for block in content:
        text = _is_plain_mcp_output_text(block)
        if text is None:
            return False
        if text:
            has_text = True
    return has_text


def _defer_item_output(item: dict[str, Any], options: Mapping[str, bool]) -> bool:
    item_type = item.get("type")
    if (
        item_type == "commandExecution"
        and options.get("commandExecution")
        and item.get("status") == "completed"
        and type(item.get("exitCode")) is int
        and item.get("exitCode") == 0
        and isinstance(item.get("aggregatedOutput"), str)
        and len(item["aggregatedOutput"]) > 0
    ):
        item["aggregatedOutput"] = None
        return True
    if (
        item_type == "mcpToolCall"
        and options.get("mcpToolCall")
        and item.get("status") == "completed"
        and item.get("server") != "codex_app"
        and item.get("error") is None
        and item.get("mcpAppResourceUri") is None
        and item.get("mcpAppUi") is None
    ):
        app_ctx = item.get("appContext")
        if app_ctx is not None and (not isinstance(app_ctx, Mapping) or app_ctx.get("resourceUri") is not None):
            return False
        result = item.get("result")
        if isinstance(result, dict) and _is_deferrable_mcp_result(result):
            result["content"] = []
            if "aggregatedOutput" in item:
                item["aggregatedOutput"] = None
            return True
    return False


def _shell_timeout_error(stdout: str, stderr: str, combined: str, elapsed_ns: int) -> str:
    # core/src/exec.rs returns SandboxErr::Timeout with the captured output.
    # tasks/user_shell.rs then includes its Debug representation in the item.
    def stream(text: str) -> str:
        return "StreamOutput { text: " + json.dumps(text, ensure_ascii=False) + ", truncated_after_lines: None }"

    for scale, unit in ((10**9, "s"), (10**6, "ms"), (10**3, "µs"), (1, "ns")):
        if elapsed_ns >= scale or scale == 1:
            elapsed = f"{elapsed_ns / scale:.9f}".rstrip("0").rstrip(".") + unit
            break
    return (
        "execution error: Sandbox(Timeout { output: ExecToolCallOutput { exit_code: 124, "
        f"stdout: {stream(stdout)}, stderr: {stream(stderr)}, aggregated_output: {stream(combined)}, "
        f"duration: {elapsed}, timed_out: true" + " } })"
    )


def _turn_start_response(turn_id: str) -> dict[str, Any]:
    # turn_processor.rs::start_or_steer_turn returns the same shape for both outcomes.
    return {"turn": {
        "id": turn_id, "rootTurnId": turn_id, "items": [], "itemsView": "notLoaded",
        "status": "inProgress", "error": None, "startedAt": None, "completedAt": None, "durationMs": None,
    }}


def _to_unix_sec(value: Any) -> int:
    ms = _normalize_timestamp_ms(value)
    return int(ms // 1000) if ms is not None else 0


def _timestamp_to_us(value: Any) -> int:
    """Convert ISO-8601 timestamp or epoch number to integer microseconds for lossless sorting."""
    if isinstance(value, bool) or value is None:
        return 0
    if isinstance(value, (int, float)):
        if value <= 0:
            return 0
        if value < 1_000_000_000_000:
            return int(round(value * 1_000_000))
        if value < 1_000_000_000_000_000:
            return int(round(value * 1_000))
        return int(value)
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return 0
        try:
            numeric = float(text)
            if numeric > 0:
                if numeric < 1_000_000_000_000:
                    return int(round(numeric * 1_000_000))
                if numeric < 1_000_000_000_000_000:
                    return int(round(numeric * 1_000))
                return int(numeric)
        except ValueError:
            pass
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
            return int(parsed.timestamp() * 1_000_000)
        except ValueError:
            return 0
    return 0


_DEFAULT_UNTITLED_THREAD_TITLES = frozenset({"", "New thread", "New chat"})
_THREAD_LIST_DEFAULT_LIMIT = 25
_THREAD_LIST_MAX_LIMIT = 100
_THREAD_LIST_MAX_EXCLUDED_IDS = 100
_THREAD_LIST_SORT_KEYS = {
    "created_at": "created_at",
    "createdat": "created_at",
    "updated_at": "updated_at",
    "updatedat": "updated_at",
    "recency_at": "recency_at",
    "recencyat": "recency_at",
    "section_position": "section_position",
    "sectionposition": "section_position",
}
_THREAD_LIST_SOURCE_KINDS = frozenset({
    "cli",
    "vscode",
    "exec",
    "appServer",
    "subAgent",
    "subAgentReview",
    "subAgentCompact",
    "subAgentThreadSpawn",
    "subAgentOther",
    "unknown",
})
_INTERACTIVE_THREAD_SOURCES = frozenset({
    "",
    "user",
    "cli",
    "vscode",
    "appserver",
    "app_server",
    "mcp",
    "atlas",
    "chatgpt",
})
_UUID_THREAD_ID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


def _validate_relation_thread_id(raw: Any, *, field_name: str) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str) or not raw.strip():
        raise JsonRpcError(INVALID_PARAMS, f"{field_name} must be a non-empty string")
    return raw.strip()


def _ensure_valid_relation_thread_id_format(value: str, *, label: str) -> str:
    from backend.conversations.models import CONVERSATION_ID_PATTERN

    if _UUID_THREAD_ID_RE.fullmatch(value) or CONVERSATION_ID_PATTERN.fullmatch(value):
        return value
    raise JsonRpcError(INVALID_REQUEST, f"invalid {label}: {value}")


def _copy_turn_metadata_update(params: Mapping[str, Any], command: dict[str, Any]) -> None:
    # These string maps have already passed typed RPC decoding. An explicitly
    # empty replacement clears the last input's metadata, unlike omission.
    for wire, key in (("responsesapiClientMetadata", "responsesapi_client_metadata"),
                      ("responsesapiClientMetadataPatch", "responsesapi_client_metadata_patch")):
        if params.get(wire) is not None:
            command[key] = dict(params[wire])


def _thread_source_matches_kinds(row: Any, allowed_kinds: set[str]) -> bool:
    kind = session_source_kind(row)
    return kind in allowed_kinds or (kind.startswith("subAgent") and "subAgent" in allowed_kinds)


def _is_interactive_thread_source(row: Any) -> bool:
    src = str(getattr(row, "thread_source", "") or "").strip().lower()
    return src in _INTERACTIVE_THREAD_SOURCES


def _paths_match_after_normalization(left: str | Path, right: str | Path) -> bool:
    """Compare paths after canonicalization (codex-rs path_utils.rs:36-44)."""
    left_path = Path(left)
    right_path = Path(right)
    try:
        return left_path.resolve(strict=True) == right_path.resolve(strict=True)
    except OSError:
        return left_path == right_path


def _extract_thread_name(summary_or_record: Any) -> str | None:
    title = str(getattr(summary_or_record, "title", "") or "").strip()
    if title not in _DEFAULT_UNTITLED_THREAD_TITLES:
        return title
    snapshot = getattr(summary_or_record, "context_snapshot", None)
    meta = snapshot.get("app_server_meta") if isinstance(snapshot, dict) else None
    if isinstance(meta, dict) and bool(meta.get("explicit_name")) and title:
        return title
    return None


def _extract_message_text_for_preview(row: Mapping[str, Any]) -> str:
    content = row.get("content")
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str) and item.strip():
                parts.append(item.strip())
            elif isinstance(item, Mapping):
                text = item.get("text")
                if isinstance(text, str) and text.strip():
                    parts.append(text.strip())
        return " ".join(parts).strip()
    return ""


def _extract_thread_preview(summary_or_record: Any, *, fallback_record: Any | None = None) -> str:
    summary = str(getattr(summary_or_record, "summary", "") or "").strip()
    if summary:
        return summary
    first_user_text = str(getattr(summary_or_record, "first_user_text", "") or "").strip()
    if first_user_text:
        return first_user_text
    source = fallback_record if fallback_record is not None else summary_or_record
    transcript = getattr(source, "transcript", None)
    if isinstance(transcript, list):
        for row in transcript:
            if isinstance(row, Mapping) and str(row.get("role") or "").strip().lower() == "user":
                text = _extract_message_text_for_preview(row)
                if text:
                    return text
    return ""


def _normalize_cwd_for_filter(raw: str) -> str:
    text = raw.strip()
    if not text:
        return ""
    return os.path.normpath(os.path.realpath(text))


def _decode_thread_list_cursor(token: Any, *, expected_sort_key: str) -> tuple[int, str, bool]:
    if not isinstance(token, str) or not token.strip():
        raise JsonRpcError(INVALID_PARAMS, f"invalid cursor: {token}")
    cleaned = token.strip()
    padded = cleaned + ("=" * ((4 - len(cleaned) % 4) % 4))
    try:
        decoded = base64.urlsafe_b64decode(padded.encode("ascii"))
        payload = json.loads(decoded.decode("utf-8"))
    except Exception as exc:
        raise JsonRpcError(INVALID_PARAMS, f"invalid cursor: {token}") from exc
    if (
        not isinstance(payload, dict)
        or payload.get("v") != 1
        or payload.get("kind") != "thread_list"
        or payload.get("sortKey") != expected_sort_key
    ):
        raise JsonRpcError(INVALID_PARAMS, f"invalid cursor: {token}")
    anchor_key = payload.get("anchorKey")
    anchor_id = payload.get("anchorId")
    inclusive = payload.get("inclusive")
    if (
        isinstance(anchor_key, bool)
        or not isinstance(anchor_key, int)
        or not isinstance(anchor_id, str)
        or not anchor_id.strip()
        or not isinstance(inclusive, bool)
    ):
        raise JsonRpcError(INVALID_PARAMS, f"invalid cursor: {token}")
    return anchor_key, anchor_id, inclusive


def _is_thread_read_state_eligible(summary_or_record: Any) -> bool:
    if bool(getattr(summary_or_record, "ephemeral", False)):
        return False
    conv_type = str(getattr(summary_or_record, "conversation_type", "main") or "main").strip().lower()
    if conv_type == "side_chat":
        return False
    if str(getattr(summary_or_record, "parent_conversation_id", "") or "").strip():
        return False
    thread_source = getattr(summary_or_record, "thread_source", "user")
    if thread_source is None:
        return True
    src = str(thread_source).strip().lower()
    return src in {"", "user"}


def _thread_read_state_snapshot(summary_or_record: Any) -> dict[str, Any] | None:
    if not _is_thread_read_state_eligible(summary_or_record):
        return None
    raw_state = getattr(summary_or_record, "read_state", None)
    if not isinstance(raw_state, Mapping):
        raw_state = initial_read_state(
            str(summary_or_record.id),
            bool(getattr(summary_or_record, "has_unread_turn", False)),
        )
    return {
        "firstUnread": copy.deepcopy(raw_state.get("firstUnread")),
        "revision": str(raw_state.get("revision") or f"initial:{summary_or_record.id}"),
    }


_REMOTE_PLUGIN_MARKETPLACES = frozenset({
    "openai-curated-remote",
    "created-by-me-remote",
    "workspace-directory",
    "workspace-shared-with-me",
    "workspace-shared-with-me-private",
    "workspace-shared-with-me-unlisted",
})
_REMOTE_PLUGIN_ID_RE = re.compile(r"^[A-Za-z0-9_~-]+$")


def _load_remote_plugin_auth() -> tuple[str, str | None]:
    """Load ChatGPT bearer token + optional account_id from CODEX_HOME/auth.json or MINICODE config."""
    candidates: list[Path] = []
    for env_key in ("CODEX_HOME", "MINICODE_CONFIG_DIR", "MINICODE_STATE_ROOT"):
        raw_dir = str(os.environ.get(env_key) or "").strip()
        if raw_dir:
            candidates.append(Path(raw_dir).expanduser() / "auth.json")
    candidates.append(Path.home() / ".codex" / "auth.json")

    saw_api_key_only = False
    for auth_path in candidates:
        if not auth_path.is_file():
            continue
        try:
            payload = json.loads(auth_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise JsonRpcError(INTERNAL_ERROR, f"failed to read auth token for remote plugin catalog: {exc}") from exc
        if not isinstance(payload, Mapping):
            continue
        tokens = payload.get("tokens")
        if isinstance(tokens, Mapping):
            access_token = str(tokens.get("access_token") or "").strip()
            if access_token:
                account_id = str(tokens.get("account_id") or "").strip() or None
                return access_token, account_id
        if str(payload.get("OPENAI_API_KEY") or "").strip():
            saw_api_key_only = True

    env_token = str(os.environ.get("CODEX_CONNECTORS_TOKEN") or os.environ.get("CHATGPT_ACCESS_TOKEN") or "").strip()
    if env_token:
        account_id = str(os.environ.get("CHATGPT_ACCOUNT_ID") or "").strip() or None
        return env_token, account_id

    if saw_api_key_only:
        raise JsonRpcError(
            INVALID_REQUEST,
            "chatgpt authentication required for remote plugin catalog; api key auth is not supported",
        )
    raise JsonRpcError(INVALID_REQUEST, "chatgpt authentication required for remote plugin catalog")


_GIT_URL_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*$")
_GIT_URL_BAD_HOST_CHARS = frozenset(' \t\r\n<>"{}|^`\\')


def _validate_git_url_host_port(host_port: str, *, allow_empty_host: bool = False) -> None:
    if not host_port:
        if allow_empty_host:
            return
        raise ValueError("invalid git remote URL")
    if any(ch in _GIT_URL_BAD_HOST_CHARS or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in host_port):
        raise ValueError("invalid git remote URL")
    if host_port.startswith("["):
        end = host_port.find("]")
        if end < 0:
            raise ValueError("invalid git remote URL")
        ipv6_host = host_port[1:end]
        rest = host_port[end + 1 :]
        try:
            IPv6Address(ipv6_host)
        except ValueError as exc:
            raise ValueError("invalid git remote URL") from exc
        if rest:
            if not rest.startswith(":"):
                raise ValueError("invalid git remote URL")
            port_str = rest[1:]
            if not port_str or not port_str.isascii() or not port_str.isdigit() or int(port_str) > 65535:
                raise ValueError("invalid git remote URL")
        return
    if "[" in host_port or "]" in host_port:
        raise ValueError("invalid git remote URL")
    if ":" in host_port:
        host, port_str = host_port.split(":", 1)
        if not host or ":" in port_str:
            raise ValueError("invalid git remote URL")
        if not port_str or not port_str.isascii() or not port_str.isdigit() or int(port_str) > 65535:
            raise ValueError("invalid git remote URL")
    else:
        host = host_port
    if not host:
        raise ValueError("invalid git remote URL")


def _sanitize_git_origin_url(raw: str) -> str:
    """Validate and strip embedded credentials following codex-rs SanitizedGitUrl::try_from.

    Mirrors ``codex-rs/protocol/src/sanitized_git_url.rs:26-114``:
    - Iteratively peels ``<transport>::`` remote-helper prefixes and rejects
      whitespace command payloads (e.g. ``ext::sshpass -p ...``).
    - Preserves ``git@`` only for SSH/SCP remotes without a password.
    - Handles HTTP(S) query/fragment authority boundaries, non-HTTP credentials
      containing ``?``/``#``, ``file://`` userinfo, percent-encoded paths, and
      SCP-style IPv6 remotes with opaque paths.
    - Raises ``ValueError("invalid git remote URL")`` without echoing input.
    """
    value = raw
    # codex-rs sanitized_git_url.rs:30-46: peel remote-helper prefixes without recursion.
    address = value
    while "::" in address:
        transport, nested_address = address.split("::", 1)
        if not transport or not all(
            ch.isascii() and (ch.isalnum() or ch in "+-.") for ch in transport
        ):
            break
        if len(address) == len(value) and any(ch.isspace() for ch in nested_address):
            raise ValueError("invalid git remote URL")
        address = nested_address
    helper_prefix = value[: len(value) - len(address)]
    if not address or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in address):
        raise ValueError("invalid git remote URL")

    # Scheme-based URL form (sanitized_git_url.rs:76-94).
    if "://" in address:
        scheme, authority_and_path = address.split("://", 1)
        if not _GIT_URL_SCHEME_RE.fullmatch(scheme):
            raise ValueError("invalid git remote URL")
        scheme_lower = scheme.lower()
        delimiters = ("/", "?", "#") if scheme in ("http", "https") else ("/",)
        authority_end = len(authority_and_path)
        for delim in delimiters:
            idx = authority_and_path.find(delim)
            if idx != -1 and idx < authority_end:
                authority_end = idx
        authority = authority_and_path[:authority_end]
        path = authority_and_path[authority_end:]

        if "@" in authority:
            userinfo, host_port = authority.rsplit("@", 1)
            user_part, sep, password_part = userinfo.partition(":")
            user = user_part or None
            password = password_part if sep else None
        else:
            userinfo = None
            host_port = authority
            user = None
            password = None

        if scheme_lower == "file":
            if not host_port and not path:
                raise ValueError("invalid git remote URL")
            _validate_git_url_host_port(host_port, allow_empty_host=True)
        else:
            _validate_git_url_host_port(host_port, allow_empty_host=False)

        if userinfo is None:
            return raw
        preserve_ssh_git_user = scheme_lower == "ssh" and user == "git"
        if preserve_ssh_git_user and password is None:
            return raw
        user_prefix = "git@" if preserve_ssh_git_user else ""
        return f"{helper_prefix}{scheme}://{user_prefix}{host_port}{path}"

    # SCP-style IPv6 fallback (sanitized_git_url.rs:53-68, 108-112).
    if "@" in address:
        user_part, host_and_path = address.split("@", 1)
        if host_and_path.startswith("["):
            if "]:" not in host_and_path:
                raise ValueError("invalid git remote URL")
            ipv6_host, path = host_and_path[1:].split("]:", 1)
            if not user_part or not path or ":" in user_part or any(ch.isspace() for ch in user_part):
                raise ValueError("invalid git remote URL")
            try:
                IPv6Address(ipv6_host)
            except ValueError as exc:
                raise ValueError("invalid git remote URL") from exc
            if user_part == "git":
                return raw
            return f"{helper_prefix}{host_and_path}"

    # Standard SCP-style remote: [user@]host:path (sanitized_git_url.rs:99-112).
    colon_idx = address.find(":")
    if colon_idx <= 0 or colon_idx == len(address) - 1:
        raise ValueError("invalid git remote URL")
    host_part = address[:colon_idx]
    path = address[colon_idx + 1 :]
    if "/" in host_part or "\\" in host_part or not path:
        raise ValueError("invalid git remote URL")
    # codex-rs sanitized_git_url.rs:108-111: reject user:password@host:path where
    # the first ':' lands inside userinfo before '@'.
    if "@" not in host_part and "@" in path:
        at_idx = path.find("@")
        if "/" not in path[:at_idx] and ":" in path[at_idx + 1 :]:
            raise ValueError("invalid git remote URL")
    if "@" in host_part:
        user_part, host = host_part.rsplit("@", 1)
        if not user_part or "@" in user_part or any(ch.isspace() for ch in user_part):
            raise ValueError("invalid git remote URL")
    else:
        user_part = None
        host = host_part
        if len(host) == 1 and path.startswith(("/", "\\")):
            raise ValueError("invalid git remote URL")
    _validate_git_url_host_port(host, allow_empty_host=False)
    if user_part is None or user_part == "git":
        return raw
    return f"{helper_prefix}{address[host_part.rfind('@') + 1:]}"


def _serialize_git_info(summary_or_record: Any) -> dict[str, str | None] | None:
    branch = str(getattr(summary_or_record, "git_branch", "") or "").strip() or None
    sha = str(getattr(summary_or_record, "git_sha", "") or "").strip() or None
    origin_url = str(getattr(summary_or_record, "git_origin_url", "") or "").strip() or None
    if branch is None and sha is None and origin_url is None:
        return None
    return {"sha": sha, "branch": branch, "originUrl": origin_url}


def _extract_disabled_plugin_ids(record: Any | None) -> list[str]:
    if record is None:
        return []
    snapshot = getattr(record, "context_snapshot", None)
    if not isinstance(snapshot, Mapping):
        return []
    settings = snapshot.get("app_server_settings")
    if not isinstance(settings, Mapping):
        return []
    raw = settings.get("disabled_plugin_ids")
    if not isinstance(raw, list):
        return []
    return [str(item) for item in raw if isinstance(item, str)]


def _sandbox_mode_to_policy_wire(sandbox_mode: str) -> dict[str, Any]:
    token = str(sandbox_mode or "").strip().lower().replace("_", "-")
    if token == "read-only":
        return {"type": "readOnly"}
    if token == "danger-full-access":
        return {"type": "dangerFullAccess"}
    if token == "external-sandbox":
        return {"type": "externalSandbox"}
    return {"type": "workspaceWrite"}


def _resume_overrides_differ(params: Mapping[str, Any], settings: Mapping[str, Any]) -> bool:
    """Match thread_processor.rs::collect_resume_override_mismatches for idle rejoin."""
    for key in ("model", "modelProvider", "cwd", "approvalPolicy", "approvalsReviewer", "personality"):
        if params.get(key) is not None and params[key] != settings.get(key):
            return True
    if "serviceTier" in params and (params["serviceTier"] or "default") != settings.get("serviceTier"):
        return True
    if params.get("runtimeWorkspaceRoots") is not None:
        roots = next((item["runtimeWorkspaceRoots"] for item in settings["environments"]
                      if item["environmentId"] == "local"), [])
        if params["runtimeWorkspaceRoots"] != roots:
            return True
    if params.get("sandbox") is not None:
        requested = _sandbox_mode_to_policy_wire(params["sandbox"])["type"]
        existing = settings["sandboxPolicy"]["type"]
        if requested != existing and (requested, existing) != ("dangerFullAccess", "externalSandbox"):
            return True
    return any(params.get(key) is not None for key in ("permissions", "config", "baseInstructions", "developerInstructions"))


def _thread_sandbox_policy_wire(record: Any, *, config: Any, cwd: str) -> dict[str, Any]:
    """Project the thread's accepted policy for v2 clients without changing its execution inputs."""
    _, _, mode = resolve_thread_policy(existing_record=record)
    policy = _sandbox_mode_to_policy_wire(mode)
    override = resolve_thread_sandbox_policy(existing_record=record) or {}
    if override.get("mode") != mode:
        override = {}
    if mode == "read-only":
        policy["networkAccess"] = override.get("network_access") is True
    elif mode == "external-sandbox":
        policy["networkAccess"] = "enabled" if override.get("network_access") == "enabled" else "restricted"
    elif mode == "workspace-write":
        # Codex 37103d7f core/config/mod.rs:3846 and protocol/permissions.rs:1921.
        # Configured roots precede explicit ones. The cwd is implicit. An
        # explicit v2 policy supplies its own defaults for omitted booleans.
        stack = getattr(config, "config_layer_stack", None)
        workspace = stack.effective_config().get("sandbox_workspace_write") if stack is not None else None
        workspace = workspace if isinstance(workspace, Mapping) else {}
        roots: dict[str, None] = {}
        for source in (workspace, override):
            entries = source.get("writable_roots")
            if isinstance(entries, (list, tuple)):
                for root in entries:
                    if isinstance(root, str) and root.strip():
                        path = os.path.normpath(os.path.join(cwd, root.strip()))
                        if path != cwd:
                            roots[path] = None
        flags = override or workspace
        policy.update(writableRoots=list(roots), networkAccess=flags.get("network_access") is True,
                      excludeTmpdirEnvVar=flags.get("exclude_tmpdir_env_var") is True,
                      excludeSlashTmp=flags.get("exclude_slash_tmp") is True)
    return policy


def _carry_app_server_snapshot_keys(
    source_snapshot: Any,
    target_snapshot: dict[str, Any],
) -> dict[str, Any]:
    if isinstance(source_snapshot, Mapping):
        for key, value in source_snapshot.items():
            if str(key).startswith("app_server_") and key not in target_snapshot:
                target_snapshot[key] = copy.deepcopy(value)
    return target_snapshot


def _strip_app_server_snapshot_keys(snapshot: Any) -> dict[str, Any]:
    if not isinstance(snapshot, Mapping):
        return {}
    return {
        key: copy.deepcopy(value)
        for key, value in snapshot.items()
        if not str(key).startswith("app_server_") and key != "inactive_context_windows"
    }


def _append_compaction_checkpoint(
    target_snapshot: dict[str, Any],
    *,
    compaction_id: str,
    turn_id: str,
    snapshot: Mapping[str, Any],
) -> None:
    clean_snapshot = _strip_app_server_snapshot_keys(snapshot)
    if not clean_snapshot.get("history"):
        return
    existing = [
        copy.deepcopy(cp)
        for cp in (target_snapshot.get("app_server_compaction_checkpoints") or [])
        if isinstance(cp, Mapping) and str(cp.get("compaction_id") or "") != compaction_id
    ]
    existing.append({
        "compaction_id": compaction_id,
        "turn_id": turn_id,
        "snapshot": clean_snapshot,
    })
    target_snapshot["app_server_compaction_checkpoints"] = existing[-20:]


def _compaction_message_identifiers(msg: Mapping[str, Any]) -> set[str]:
    ids: set[str] = set()
    for field in ("id", "turn_id"):
        val = str(msg.get(field) or "").strip()
        if val:
            ids.add(val)
    blocks = msg.get("blocks")
    if isinstance(blocks, list):
        for block in blocks:
            if isinstance(block, Mapping) and block.get("itemKind") == "context_compaction":
                bid = str(block.get("id") or "").strip()
                if bid:
                    ids.add(bid)
    return ids


def _prune_compaction_checkpoints(
    target_snapshot: dict[str, Any],
    kept_transcript: list[dict[str, Any]],
) -> dict[str, Any]:
    raw_cps = target_snapshot.get("app_server_compaction_checkpoints")
    if not isinstance(raw_cps, list):
        return target_snapshot
    kept_compact_ids: set[str] = set()
    for msg in kept_transcript:
        if isinstance(msg, Mapping) and _is_compaction_transcript_message(msg):
            kept_compact_ids.update(_compaction_message_identifiers(msg))
    if not kept_compact_ids:
        target_snapshot.pop("app_server_compaction_checkpoints", None)
        return target_snapshot
    pruned = [
        cp for cp in raw_cps
        if isinstance(cp, Mapping)
        and (
            str(cp.get("compaction_id") or "").strip() in kept_compact_ids
            or str(cp.get("turn_id") or "").strip() in kept_compact_ids
        )
    ]
    if pruned:
        target_snapshot["app_server_compaction_checkpoints"] = pruned
    else:
        target_snapshot.pop("app_server_compaction_checkpoints", None)
    return target_snapshot


def _build_thread_settings_snapshot(
    record: Any,
    *,
    config: Any | None = None,
    default_workspace: Path | None = None,
    environment_manager: Any | None = None,
) -> dict[str, Any]:
    selection = dict(getattr(record, "model_selection", None) or {})
    snapshot = getattr(record, "context_snapshot", None)
    policy = snapshot.get("app_server_policy") if isinstance(snapshot, Mapping) else None
    policy = policy if isinstance(policy, Mapping) else {}
    stored_settings = snapshot.get("app_server_settings") if isinstance(snapshot, Mapping) else None
    stored_settings = stored_settings if isinstance(stored_settings, Mapping) else {}

    model = str(selection.get("model") or "").strip()
    model_provider = str(selection.get("provider") or "").strip()
    effort = str(selection.get("reasoning_effort") or "").strip()
    if config is not None and getattr(config, "llm", None) is not None:
        if not model:
            model = str(getattr(config.llm, "model", "") or "").strip()
        if not model_provider:
            model_provider = str(getattr(config.llm, "provider", "") or "").strip()
        if not effort:
            effort = str(getattr(config.llm, "reasoning_effort", "") or "").strip()

    cwd = str(
        getattr(record, "execution_cwd", "")
        or getattr(record, "workspace_root", "")
        or (str(default_workspace) if default_workspace is not None else "")
    )
    approval_policy = policy.get("approval_policy")
    if approval_policy is None or approval_policy == "":
        perm_mode = str(getattr(record, "permission_mode", "confirm") or "confirm").strip().lower()
        approval_policy = "never" if perm_mode == "full" else "on-request"
    sandbox_policy = _thread_sandbox_policy_wire(record, config=config, cwd=cwd)
    stored_collab = stored_settings.get("collaboration_mode")
    if isinstance(stored_collab, Mapping):
        collab_mode_kind = str(stored_collab.get("mode") or "default").strip() or "default"
        raw_collab_settings = stored_collab.get("settings")
        collab_settings_map = raw_collab_settings if isinstance(raw_collab_settings, Mapping) else {}
        collab_model = str(collab_settings_map.get("model") or model or "")
        collab_effort = (
            collab_settings_map.get("reasoning_effort")
            if "reasoning_effort" in collab_settings_map
            else (effort or None)
        )
        collab_dev_inst = (
            collab_settings_map.get("developer_instructions")
            if "developer_instructions" in collab_settings_map
            else None
        )
    else:
        collab_mode_kind = "plan" if str(getattr(record, "agent_mode", "") or "").strip().lower() == "plan" else "default"
        collab_model = model
        collab_effort = effort or None
        collab_dev_inst = None

    personality = policy.get("personality")
    if personality is None:
        personality = stored_settings.get("personality")

    environments = {}
    if environment_manager is not None:
        from backend.workspace.executor_paths import ExecutorPath

        uri = Path(cwd).expanduser().resolve().as_uri()
        selections = thread_environment_requests(environment_manager, uri, stored_settings)
        # The desktop protocol exposes configured executor paths as native strings.
        environments["environments"] = [{
            "environmentId": item.environment_id,
            "cwd": ExecutorPath.parse(item.cwd).native,
            "runtimeWorkspaceRoots": [ExecutorPath.parse(p).native for p in item.workspace_roots],
        } for item in selections]
    return {
        "disabledPluginIds": _extract_disabled_plugin_ids(record),
        "cwd": cwd,
        **environments,
        "approvalPolicy": approval_policy,
        "approvalsReviewer": str(stored_settings.get("approvals_reviewer") or "user"),
        "sandboxPolicy": sandbox_policy,
        "activePermissionProfile": copy.deepcopy(stored_settings.get("active_permission_profile")),
        "model": model,
        "modelProvider": model_provider,
        "serviceTier": stored_settings.get("service_tier"),
        "effort": effort or None,
        "summary": stored_settings.get("summary"),
        "collaborationMode": {
            "mode": collab_mode_kind,
            "settings": {
                "model": collab_model,
                "reasoning_effort": collab_effort,
                "developer_instructions": collab_dev_inst,
            },
        },
        "multiAgentMode": "explicitRequestOnly",
        "personality": personality,
    }


def _resolve_package_version() -> str:
    """Resolve the single package version matching upstream `env!("CARGO_PKG_VERSION")`.

    Mirrors ``codex-rs/app-server/src/request_processors/thread_processor.rs:6989``
    and ``codex-rs/login/src/auth/default_client.rs:152-167``.
    """
    try:
        from importlib.metadata import PackageNotFoundError, version

        installed = version("minicode")
        if isinstance(installed, str) and installed.strip():
            return installed.strip()
    except (PackageNotFoundError, Exception):
        pass
    pyproject_path = Path(__file__).resolve().parents[2] / "pyproject.toml"
    try:
        import tomllib

        data = tomllib.loads(pyproject_path.read_text(encoding="utf-8"))
        raw = data.get("project", {}).get("version")
        if isinstance(raw, str) and raw.strip():
            return raw.strip()
    except Exception:
        pass
    return "0.0.0"


_APP_SERVER_CLI_VERSION = _resolve_package_version()
# codex-rs app-server/src/request_processors/initialize_processor.rs:19.
_NON_ORIGINATING_CLIENT_NAMES = frozenset({"codex_app_server_daemon", "codex-backend"})


def _is_thread_spawn_source(thread: Mapping[str, Any]) -> bool:
    """Return True when serialized `thread.source` is `subAgent.thread_spawn`."""
    source = thread.get("source")
    if not isinstance(source, Mapping):
        return False
    sub = source.get("subAgent")
    return isinstance(sub, Mapping) and isinstance(sub.get("thread_spawn"), Mapping)


_DIRECT_INPUT_TO_MULTI_AGENT_V2_SUBAGENT_ERROR = (
    "direct app-server input is not allowed for multi-agent v2 sub-agents"
)
_DIRECT_INPUT_TO_UNLOADED_SUBAGENT_ERROR = (
    "direct app-server input is not allowed for unloaded spawned sub-agents"
)


def _can_accept_direct_input(
    multi_agent_version: str | None,
    *,
    is_thread_spawn: bool,
) -> bool:
    """Mirror ``codex-rs/app-server/src/request_processors/thread_input.rs:12-21``."""
    normalized = str(multi_agent_version or "").strip().lower()
    return normalized != "v2" or not is_thread_spawn


def _normalize_agent_status(raw_status: Any) -> str | None:
    """Normalize upstream `AgentStatus` (string or single-key enum dict) to snake_case tag."""
    tag: str | None = None
    if isinstance(raw_status, str):
        tag = raw_status
    elif isinstance(raw_status, Mapping) and len(raw_status) == 1:
        key = next(iter(raw_status.keys()))
        if isinstance(key, str):
            tag = key
    if tag is None:
        return None
    normalized = tag.strip().lower()
    mapping = {
        "running": "running",
        "pending_init": "pending_init",
        "pendinginit": "pending_init",
        "interrupted": "interrupted",
        "completed": "completed",
        "errored": "errored",
        "shutdown": "shutdown",
        "not_found": "not_found",
        "notfound": "not_found",
    }
    return mapping.get(normalized)


def _apply_live_thread_settings(thread: dict[str, Any], live_settings: Mapping[str, Any]) -> None:
    """Overlay live thread settings onto a serialized Thread.

    Mirrors ``codex-rs/app-server/src/request_processors.rs:622-635``
    (``apply_live_thread_settings``).
    """
    if "environments" in live_settings:
        thread["environments"] = copy.deepcopy(live_settings["environments"])
    live_model = live_settings.get("model")
    if isinstance(live_model, str) and live_model.strip():
        thread["model"] = live_model
    if "effort" in live_settings:
        live_effort = live_settings.get("effort")
        thread["reasoningEffort"] = (
            live_effort.strip() if isinstance(live_effort, str) and live_effort.strip() else None
        )


def _serialize_thread(
    summary_or_record: Any,
    *,
    include_turns: bool = False,
    active_turn_ids: tuple[str, ...] | set[str] = (),
    preview_override: str | None = None,
    section: Mapping[str, Any] | None = None,
    section_entered_at: int | None = None,
) -> dict[str, Any]:
    selection = dict(getattr(summary_or_record, "model_selection", {}) or {})
    provider = str(selection.get("provider") or "").strip()
    model = str(selection.get("model") or "").strip()
    reasoning_effort = str(selection.get("reasoning_effort") or "").strip() or None
    name = _extract_thread_name(summary_or_record)
    preview = preview_override if preview_override is not None else _extract_thread_preview(summary_or_record)
    updated_sec = _to_unix_sec(getattr(summary_or_record, "updated_at", None))
    recency_raw = getattr(summary_or_record, "content_updated_at", None) or getattr(summary_or_record, "updated_at", None)
    parent = str(getattr(summary_or_record, "parent_conversation_id", "") or "").strip() or None
    is_fork = getattr(summary_or_record, "branch_kind", "") == "fork"
    spawned = parent and not is_fork and _thread_source_matches_kinds(summary_or_record, {"subAgentThreadSpawn"})
    raw_cli_version = getattr(summary_or_record, "cli_version", None)
    raw_originator = getattr(summary_or_record, "originator", None)
    raw_agent_nickname = getattr(summary_or_record, "agent_nickname", None)
    raw_agent_role = getattr(summary_or_record, "agent_role", None)
    # codex-rs app-server-protocol/src/protocol/v2/thread_data.rs:205-299 &
    # thread_processor.rs:6740-6815: zero skip_serializing_if on Thread; every
    # upstream field (including nullable fields) is emitted unconditionally.
    payload: dict[str, Any] = {
        "id": str(summary_or_record.id),
        "environments": None,
        "extra": None,
        "sessionId": str(summary_or_record.id),
        # Local list summaries omit the fork source. A stored thread exposes its immediate source.
        "forkedFromId": parent if is_fork and not isinstance(summary_or_record, ConversationSummary) else None,
        "attachedToThreadId": str(getattr(summary_or_record, "attached_to_thread_id", "") or "").strip() or None,
        "parentThreadId": parent if spawned else None,
        "ephemeral": bool(getattr(summary_or_record, "ephemeral", False)),
        "historyMode": history_mode(summary_or_record),
        "threadSource": thread_source_label(summary_or_record),
        "turns": [],
        "name": name,
        "preview": preview,
        "cwd": str(getattr(summary_or_record, "execution_cwd", "") or getattr(summary_or_record, "workspace_root", "") or ""),
        "createdAt": _to_unix_sec(getattr(summary_or_record, "created_at", None)),
        "updatedAt": updated_sec,
        "recencyAt": _to_unix_sec(recency_raw) or updated_sec,
        "status": {"type": "active", "activeFlags": []} if active_turn_ids else {"type": "notLoaded"},
        "path": None,
        "cliVersion": raw_cli_version if isinstance(raw_cli_version, str) and raw_cli_version else _APP_SERVER_CLI_VERSION,
        "originator": raw_originator if isinstance(raw_originator, str) and raw_originator else None,
        "source": session_source(summary_or_record, lambda _id: None),
        "canAcceptDirectInput": None,
        "agentNickname": raw_agent_nickname if isinstance(raw_agent_nickname, str) and raw_agent_nickname else None,
        "agentRole": raw_agent_role if isinstance(raw_agent_role, str) and raw_agent_role else None,
        "modelProvider": provider,
        "model": model or None,
        "reasoningEffort": reasoning_effort,
        "archived": bool(getattr(summary_or_record, "archived", False)),
        "permissionMode": str(getattr(summary_or_record, "permission_mode", "confirm") or "confirm"),
        "modelSelection": selection,
    }
    snapshot = getattr(summary_or_record, "context_snapshot", None)
    policy = snapshot.get("app_server_policy") if isinstance(snapshot, dict) else None
    if isinstance(policy, dict):
        if policy.get("approval_policy") is not None:
            payload["approvalPolicy"] = policy["approval_policy"]
    payload["gitInfo"] = _serialize_git_info(summary_or_record)
    # codex-rs protocol/v2/thread_data.rs:290-292: daybreakEnabled is nullable, not omitted.
    raw_daybreak = snapshot.get("daybreak_enabled") if isinstance(snapshot, dict) else None
    payload["daybreakEnabled"] = raw_daybreak if isinstance(raw_daybreak, bool) else None
    if isinstance(section, Mapping):
        raw_app = section.get("appearance")
        serialized_app: dict[str, str | None] | None = None
        if isinstance(raw_app, Mapping):
            serialized_app = {
                "icon": str(raw_app["icon"]) if isinstance(raw_app.get("icon"), str) else None,
                "color": str(raw_app["color"]) if isinstance(raw_app.get("color"), str) else None,
            }
        payload["section"] = {
            "id": str(section.get("id") or ""),
            "name": str(section.get("name") or ""),
            "appearance": serialized_app,
        }
    else:
        payload["section"] = None
    payload["sectionEnteredAt"] = (
        int(section_entered_at)
        if isinstance(section_entered_at, (int, float)) and not isinstance(section_entered_at, bool)
        else None
    )
    # codex-rs protocol/v2/thread_data.rs:238-243 & thread_processor.rs:6788:
    # projectId is required, nullable, and emitted verbatim (no .trim()).
    raw_project_id = getattr(summary_or_record, "project_id", None)
    payload["projectId"] = (
        raw_project_id
        if isinstance(raw_project_id, str) and raw_project_id != ""
        else None
    )
    if include_turns and hasattr(summary_or_record, "transcript"):
        turns, _ = _thread_history_page(summary_or_record, active_turn_ids=active_turn_ids)
        payload["turns"] = turns
    return payload


def _thread_pagination_cursors(
    history: TurnHistory,
    entries: list[dict[str, Any]],
    start: int,
) -> tuple[str | None, str | None]:
    from .thread_items import item_cursor

    if not history.paginated:
        return None, None
    turns_cursor = history.cursor(history.turns[-1]["id"]) if history.turns else None
    items_cursor = item_cursor(history.tid, start + len(entries) - 1, include_anchor=True) if entries else None
    return turns_cursor, items_cursor


def _check_model_provider_requirement(config: Any, provider: str) -> None:
    """Enforce managed model_provider requirements (codex-rs config_manager.rs::check_thread_model_provider)."""
    if not provider:
        return
    stack = getattr(config, "config_layer_stack", None)
    requirements = getattr(stack, "requirements", None) if stack is not None else None
    required = requirements.value_for("model_provider") if requirements is not None else None
    if required and required != provider:
        raise JsonRpcError(
            INVALID_REQUEST,
            f"This chat uses model provider “{provider}”, but your organization requires “{required}”. "
            "Contact your administrator or start a new chat using the required provider.",
            data={"type": "modelProviderPolicyConflict", "modelProvider": provider, "requiredModelProvider": required},
        )


def _resolve_resume_model_overrides(
    params: dict[str, Any], *, saved: str, config: Any, cwd: Path, rejoining: bool,
) -> dict[str, str]:
    """Codex 37103d7f config_manager.rs::load_for_resume and check_thread_model_provider."""
    # The typed option takes precedence over config.model_provider. Preserve
    # the existing validation of MiniCode's legacy provider/effort aliases.
    typed = params.get("modelProvider")
    legacy = params.get("provider")
    if typed is not None and (not isinstance(typed, str) or not typed.strip()):
        raise ValueError("modelProvider must be a non-empty string")
    if typed and legacy and typed.strip().lower() != str(legacy).strip().lower():
        raise ValueError("Conflicting modelProvider and provider parameters")
    overrides = params.get("config")
    if overrides is not None and not isinstance(overrides, Mapping):
        raise ValueError("config must be an object")
    overrides = overrides or {}
    model_params = {**params, "modelProvider": None}
    if not rejoining:
        if params.get("model") is None and isinstance(overrides.get("model"), str):
            model_params["model"] = overrides["model"]
        if not params.get("effort") and not params.get("reasoningEffort"):
            model_params["reasoningEffort"] = overrides.get("model_reasoning_effort")
    updates = resolve_model_override_params(model_params, cwd=cwd)
    requested = typed or updates.get("provider") or overrides.get("model_provider")
    if rejoining:
        # A live session keeps its route. Only a new managed requirement can
        # invalidate it. Do not look up a requested replacement provider.
        requested = None
    elif requested is not None:
        if not isinstance(requested, str) or not requested.strip():
            raise ValueError("model_provider must be a non-empty string")
        requested = requested.strip()
    for provider in dict.fromkeys((saved, requested)):
        if not provider:
            continue
        _check_model_provider_requirement(config, provider)
        if rejoining:
            continue
        try:
            resolved = resolve_model_override_params({"modelProvider": provider}, cwd=cwd)["provider"]
        except ValueError as exc:
            raise JsonRpcError(
                INVALID_REQUEST,
                f"This chat uses model provider “{provider}”, which is no longer configured. "
                "Restore this provider’s configuration to continue.",
                data={"type": "modelProviderNotConfigured", "modelProvider": provider},
            ) from exc
        if provider == requested:
            updates["provider"] = resolved
    if saved and requested and saved != updates["provider"]:
        raise JsonRpcError(
            INVALID_REQUEST,
            f"failed to load configuration: Cannot change this thread's model provider from `{saved}` "
            f"to `{requested}` on resume.",
        )
    return {} if rejoining else updates


def _configured_thread_reviewer(params: Mapping[str, Any], cfg: Any) -> str | None:
    """Resolve the same constrained reviewer for the reply, prewarm and admitted turn."""
    requested = params.get("approvalsReviewer")
    overrides = params.get("config")
    layer = cfg.config_layer_stack
    if requested is None and isinstance(overrides, Mapping):
        requested = overrides.get("approvals_reviewer")
    if requested is None and layer is not None:
        requested = layer.effective_config().get("approvals_reviewer")
    try:
        reviewer = validate_turn_settings_fields({"approvalsReviewer": requested}).get("approvals_reviewer")
    except ValueError as exc:
        raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
    if reviewer == "guardian_subagent":
        reviewer = "auto_review"
    allowed = layer.requirements.value_for("allowed_approvals_reviewers") if layer is not None else None
    if allowed is not None and (reviewer or "user") not in allowed:
        if not allowed:
            raise JsonRpcError(INVALID_PARAMS, "allowed_approvals_reviewers must not be empty")
        reviewer = allowed[0]
    return reviewer


def _configured_thread_service_tier(params: Mapping[str, Any], cfg: Any) -> str | None:
    """Codex config/mod.rs:4267–4283 applies typed overrides before request and file config."""
    from backend.llm.model_request_policy import enabled_service_tier

    overrides = params.get("config")
    if "serviceTier" in params:
        value = params["serviceTier"]
    elif isinstance(overrides, Mapping) and "service_tier" in overrides:
        value = overrides["service_tier"]
    else:
        layer = cfg.config_layer_stack
        value = layer.effective_config().get("service_tier") if layer is not None else None
        if value is None:
            return None
    try:
        tier = normalize_selected_service_tier(value)
    except ValueError as exc:
        raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
    return enabled_service_tier(cfg, tier) if tier in ("priority", "ultrafast") else tier


def _build_thread_lifecycle_response(
    thread: dict[str, Any],
    *,
    settings_snap: Mapping[str, Any],
    config: Any | None = None,
    record: Any | None = None,
    instruction_sources: list[str] | None = None,
    turns_backwards_cursor: str | None = None,
    items_backwards_cursor: str | None = None,
    include_cursors: bool = False,
    initial_turns_page: dict[str, Any] | None = None,
) -> dict[str, Any]:
    selection = dict(thread.get("modelSelection") or {})
    model = str(thread.get("model") or selection.get("model") or "").strip()
    model_provider = str(thread.get("modelProvider") or selection.get("provider") or "").strip()
    effort = str(selection.get("reasoning_effort") or "").strip()
    if config is not None and getattr(config, "llm", None) is not None:
        if not model:
            model = str(getattr(config.llm, "model", "") or "").strip()
        if not model_provider:
            model_provider = str(getattr(config.llm, "provider", "") or "").strip()
        if not effort:
            effort = str(getattr(config.llm, "reasoning_effort", "") or "").strip()
    resp: dict[str, Any] = {
        "thread": thread,
        "runtimeWorkspaceRoots": list(next((item["runtimeWorkspaceRoots"] for item in settings_snap["environments"]
                                             if item["environmentId"] == "local"), ())),
        "disabledPluginIds": _extract_disabled_plugin_ids(record),
        "reasoningEffort": effort or None,
        "serviceTier": settings_snap.get("serviceTier"),
        "approvalsReviewer": settings_snap.get("approvalsReviewer") or "user",
        "activePermissionProfile": copy.deepcopy(settings_snap.get("activePermissionProfile")),
        "collaborationMode": settings_snap.get("collaborationMode"),
        "multiAgentMode": settings_snap.get("multiAgentMode") or "explicitRequestOnly",
        "instructionSources": list(instruction_sources) if instruction_sources is not None else [],
    }
    if model:
        resp["model"] = model
    if model_provider:
        resp["modelProvider"] = model_provider
        if not thread.get("modelProvider"):
            thread["modelProvider"] = model_provider
    if "cwd" in thread:
        resp["cwd"] = thread["cwd"]
    if "approvalPolicy" in thread:
        resp["approvalPolicy"] = thread["approvalPolicy"]
    if "sandboxPolicy" in settings_snap:
        resp["sandbox"] = settings_snap["sandboxPolicy"]
    if include_cursors:
        resp["turnsBackwardsCursor"] = turns_backwards_cursor
        resp["itemsBackwardsCursor"] = items_backwards_cursor
        resp["initialTurnsPage"] = initial_turns_page
    return resp


def _transcript_tool_calls(msg: dict[str, Any]) -> list[dict[str, Any]]:
    calls: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    candidates: list[dict[str, Any]] = []
    raw_calls = msg.get("tool_calls")
    if isinstance(raw_calls, list):
        candidates.extend(call for call in raw_calls if isinstance(call, dict))
    blocks = msg.get("blocks")
    if isinstance(blocks, list):
        for block in blocks:
            if isinstance(block, dict) and block.get("type") == "tool_call" and isinstance(block.get("record"), dict):
                candidates.append(block["record"])
    for call in candidates:
        raw_id = call.get("id") or call.get("tool_call_id") or call.get("toolCallId") or ""
        call_id = str(raw_id).strip()
        if call_id:
            if call_id in seen_ids:
                continue
            seen_ids.add(call_id)
        calls.append(call)
    return calls


def _dynamic_tool_identity_map_from_record(
    record: Any,
) -> dict[str, tuple[str | None, str]]:
    """Build call_id and registered-name -> (namespace, tool) lookup from a thread's snapshot."""
    from .dynamic_tools import dynamic_tool_registrations

    snapshot = getattr(record, "context_snapshot", None)
    if not isinstance(snapshot, Mapping):
        return {}
    identities: dict[str, tuple[str | None, str]] = {}
    raw_tools = snapshot.get("app_server_dynamic_tools")
    if isinstance(raw_tools, list):
        for reg_name, spec in dynamic_tool_registrations(raw_tools):
            raw_name = str(spec.get("name") or "").strip()
            if not raw_name:
                continue
            raw_ns = spec.get("namespace")
            ns = str(raw_ns).strip() if isinstance(raw_ns, str) and raw_ns.strip() else None
            identities[reg_name] = (ns, raw_name)
    raw_calls = snapshot.get("app_server_dynamic_tool_calls")
    if isinstance(raw_calls, Mapping):
        for call_id, meta in raw_calls.items():
            if not isinstance(call_id, str) or not call_id.strip() or not isinstance(meta, Mapping):
                continue
            raw_tool = str(meta.get("tool") or "").strip()
            if not raw_tool:
                continue
            raw_ns = meta.get("namespace")
            ns = str(raw_ns).strip() if isinstance(raw_ns, str) and raw_ns.strip() else None
            identities[f"call:{call_id}"] = (ns, raw_tool)
    return identities


def _extract_transcript_turns(
    transcript: list[dict[str, Any]],
    *,
    active_turn_ids: tuple[str, ...] | set[str] = (),
    dynamic_tool_identities: Mapping[str, tuple[str | None, str]] | None = None,
    item_indices: list[int] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[list[dict[str, Any]]]]:
    ordered_turns: list[dict[str, Any]] = []
    turn_messages: list[list[dict[str, Any]]] = []
    turns_by_id: dict[str, tuple[int, dict[str, Any]]] = {}
    current_turn_idx: int = -1
    entries: list[dict[str, Any]] = []
    active_set = {str(tid) for tid in active_turn_ids if str(tid).strip()}
    # The physical assistant row is written ahead of its first item. Resolve
    # accepted steers at their user_input blocks, in item creation order.
    steers = {
        (msg["turn_id"], msg["id"]): msg for msg in transcript or ()
        if isinstance(msg, dict) and msg.get("role") == "user" and msg.get("steered")
        and msg.get("turn_id") and msg.get("id")
    }
    emitted_steers: set[tuple[str, str]] = set()

    def _get_or_create_turn(explicit_tid: str, *, start_new: bool) -> dict[str, Any]:
        nonlocal current_turn_idx
        if explicit_tid:
            existing = turns_by_id.get(explicit_tid)
            if existing is not None:
                current_turn_idx = existing[0]
                return existing[1]
            turn = {"id": explicit_tid, "status": "inProgress" if explicit_tid in active_set else "completed", "items": [], "error": None}
            idx = len(ordered_turns)
            turns_by_id[explicit_tid] = (idx, turn)
            ordered_turns.append(turn)
            turn_messages.append([])
            current_turn_idx = idx
            return turn
        if start_new or current_turn_idx < 0:
            tid = f"turn-{len(ordered_turns)}"
            while tid in turns_by_id:
                tid = f"turn-{len(ordered_turns)}-{uuid.uuid4().hex[:4]}"
            turn = {"id": tid, "status": "completed", "items": [], "error": None}
            idx = len(ordered_turns)
            turns_by_id[tid] = (idx, turn)
            ordered_turns.append(turn)
            turn_messages.append([])
            current_turn_idx = idx
            return turn
        return ordered_turns[current_turn_idx]

    def _append_item(
        turn: dict[str, Any],
        item: dict[str, Any],
        *,
        started_at_ms: int | None,
        completed_at_ms: int | None,
        text_block: Mapping[str, Any] | None = None,
    ) -> None:
        if text_block is not None and ("startedAtMs" in text_block or "completedAtMs" in text_block):
            # v2/item.rs:282–313. A recorded null means the lifecycle lacks
            # that boundary. Only older, untimed blocks use the row fallback.
            started_at_ms = _nonnegative_int(text_block.get("startedAtMs"))
            completed_at_ms = _nonnegative_int(text_block.get("completedAtMs")) or None
            item.update(startedAtMs=started_at_ms, completedAtMs=completed_at_ms)
            set_message_wire_defaults(item)
        turn["items"].append(item)
        if item_indices is not None:
            item_indices.append(index)
        entries.append({
            "turnId": turn["id"],
            "item": copy.deepcopy(item),
            "startedAtMs": started_at_ms,
            "completedAtMs": completed_at_ms,
        })

    for index, msg in enumerate(transcript or ()):
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "").strip().lower()
        explicit_tid = str(msg.get("turn_id") or "").strip()
        msg_id = str(msg.get("id") or f"item-{index}")
        turn = _get_or_create_turn(explicit_tid, start_new=(role == "user"))
        root_turn_id = str(msg.get("root_turn_id") or "").strip()
        if root_turn_id:
            turn["rootTurnId"] = root_turn_id
        turn_messages[current_turn_idx].append(msg)

        msg_started_ms = _normalize_timestamp_ms(
            msg.get("startedAtMs") or msg.get("startedAt") or msg.get("started_at") or msg.get("timestamp")
        )
        msg_completed_ms = _normalize_timestamp_ms(
            msg.get("completedAtMs")
            or msg.get("finishedAt")
            or msg.get("completedAt")
            or msg.get("finished_at")
            or msg.get("completed_at")
        )
        if msg_completed_ms is None and turn["status"] != "inProgress":
            msg_completed_ms = msg_started_ms

        if role == "user":
            if (explicit_tid, msg_id) in emitted_steers:
                continue
            if msg.get("steered"):
                emitted_steers.add((explicit_tid, msg_id))
            if (
                turn["id"] not in active_set
                and str(msg.get("turn_status") or "").strip().lower() in {"in_progress", "inprogress", "running"}
            ):
                turn["status"] = "interrupted"
                turn["error"] = None
            user_item = build_v2_user_item(msg, msg_id)
            # The forwarded delegate turn starts under the review root, whose
            # completion closes it without a separate child TurnComplete.
            if root_turn_id and root_turn_id != explicit_tid and msg.get("excludeFromContext") is True:
                turn["status"] = "inProgress" if root_turn_id in active_set else "interrupted"
                user_item["clientId"] = None
            _append_item(
                turn,
                user_item,
                started_at_ms=msg_started_ms,
                completed_at_ms=msg_completed_ms or msg_started_ms,
            )
            continue

        # An interrupted or failed standalone compaction has a terminal turn
        # without an assistant message or a completed contextCompaction item.
        if role == "assistant" or (role == "system" and msg.get("terminal_status")):
            terminal = str(msg.get("terminal_status") or "").strip().lower()
            if turn["id"] not in active_set:
                if terminal in {"interrupted", "cancelled", "in_progress", "partial", "running"}:
                    turn["status"] = "interrupted"
                    turn["error"] = v2_turn_error(read_guardian_abort_error(msg))
                elif terminal == "failed":
                    turn["status"] = "failed"
                    raw_turn_error = msg.get("turn_error")
                    if isinstance(raw_turn_error, dict) and raw_turn_error:
                        turn["error"] = v2_turn_error(copy.deepcopy(raw_turn_error))
                    elif str(msg.get("failure_message") or "").strip():
                        turn["error"] = v2_turn_error({"message": str(msg["failure_message"])})
                else:
                    turn["status"] = "completed"
                    turn["error"] = None

        if role == "assistant":
            message_item_offset = len(turn["items"])
            message_entry_offset = len(entries)
            block_item_ids: dict[int, str] = {}
            projected_answer_texts: set[str] = set()
            blocks = msg.get("blocks")
            tool_block_positions: dict[str, int] = {}
            for b_idx, block in enumerate(blocks if isinstance(blocks, list) else ()):
                if isinstance(block, dict) and block.get("type") == "tool_call" and isinstance(block.get("record"), dict):
                    record = block["record"]
                    record_id = str(record.get("id") or record.get("tool_call_id") or record.get("toolCallId") or "").strip()
                    if record_id:
                        tool_block_positions.setdefault(record_id, b_idx)
            has_typed_reasoning = isinstance(blocks, list) and any(
                isinstance(block, dict)
                and block.get("type") == "thread_item"
                and isinstance(block.get("item"), dict)
                and block["item"].get("type") == "reasoning"
                for block in blocks
            )
            reasoning_emitted = has_typed_reasoning
            if isinstance(blocks, list):
                for b_idx, block in enumerate(blocks):
                    if not isinstance(block, dict):
                        continue
                    btype = str(block.get("type") or "")
                    bsource = str(block.get("source") or "").strip().lower()
                    if not has_typed_reasoning and (btype == "thinking" or (btype == "process" and bsource in {"thinking", "reasoning"})):
                        rtext = str(block.get("content") or "")
                        if rtext:
                            _append_item(
                                turn,
                                {
                                    "id": str(block.get("item_id") or block.get("id") or f"{msg_id}_reason_{b_idx}"),
                                    "type": "reasoning",
                                    "summary": [],
                                    "content": [rtext],
                                },
                                started_at_ms=msg_started_ms,
                                completed_at_ms=msg_completed_ms,
                            )
                            reasoning_emitted = True
            if not reasoning_emitted and msg.get("thinking"):
                _append_item(
                    turn,
                    {
                        "id": f"{msg_id}_reason_0",
                        "type": "reasoning",
                        "summary": [],
                        "content": [str(msg["thinking"])],
                    },
                    started_at_ms=msg_started_ms,
                    completed_at_ms=msg_completed_ms,
                )

            for t_idx, call in enumerate(_transcript_tool_calls(msg)):
                if _is_hidden_visibility(call):
                    continue
                call_id = str(call.get("id") or call.get("tool_call_id") or call.get("toolCallId") or f"{msg_id}_tool_{t_idx}")
                tool_name = str(call.get("name") or call.get("tool_name") or call.get("toolName") or "run_command")
                if tool_name == "write_stdin":
                    continue
                args = dict(call.get("args")) if isinstance(call.get("args"), dict) else (
                    dict(call.get("arguments")) if isinstance(call.get("arguments"), dict) else {}
                )
                if not args.get("changes") and isinstance(call.get("diff"), Mapping):
                    from backend.app_server.turn_bridge import _structured_diff_to_v2_changes

                    fallback_changes = _structured_diff_to_v2_changes(call.get("diff"))
                    if fallback_changes:
                        args["changes"] = fallback_changes
                raw_status = str(call.get("status") or "").strip().lower()
                is_active_turn = turn["id"] in active_set
                is_crashed_in_progress = (
                    raw_status in {"pending", "running", "in_progress", "inprogress"}
                    and not is_active_turn
                    and turn.get("status") == "interrupted"
                    and map_tool_name_to_v2_item_type(tool_name) != "commandExecution"
                )
                is_error = bool(call.get("isError") or call.get("is_error")) or is_crashed_in_progress or raw_status in {
                    "failed",
                    "error",
                    "cancelled",
                    "interrupted",
                    "timeout",
                }
                v2_status = (
                    "failed"
                    if is_error
                    else ("inProgress" if raw_status in {"pending", "running", "in_progress", "inprogress"} else "completed")
                )
                output = str(
                    call.get("summary")
                    or call.get("output")
                    or call.get("content")
                    or call.get("result")
                    or call.get("contentPreview")
                    or ""
                )
                exit_code = call.get("exitCode", call.get("exit_code"))
                process_id = str(
                    call.get("processId")
                    or call.get("process_id")
                    or call.get("commandId")
                    or call.get("command_id")
                    or ""
                ).strip() or None
                projected_type = map_tool_name_to_v2_item_type(tool_name)
                # Codex 37103d7f rollout/src/policy.rs:133–215. ItemStarted is
                # transient. Keep yielded sessions and terminal command items,
                # but don't revive an unfinished foreground launch on resume.
                if (
                    tool_name == "exec_command"
                    and v2_status == "inProgress"
                    and not is_active_turn
                    and turn["status"] == "interrupted"
                    and process_id is None
                    and call.get("commandSource") != "userShell"
                ):
                    continue
                timed_item = (
                    projected_type in {"dynamicToolCall", "collabAgentToolCall"}
                    or (projected_type == "commandExecution" and call.get("commandSource") == "userShell")
                )
                tool_duration_ms = None
                if timed_item:
                    # Source: ThreadItem's optional lifecycle envelope and the stored
                    # item's exact Ms columns. Unknown times stay unknown; zero is valid.
                    tool_started_ms = _nonnegative_int(
                        call.get("startedAtMs") if call.get("startedAtMs") is not None else call.get("started_at_ms")
                    )
                    tool_completed_ms = None if v2_status == "inProgress" else _nonnegative_int(
                        call.get("completedAtMs") if call.get("completedAtMs") is not None else call.get("completed_at_ms")
                    )
                    tool_duration_ms = _nonnegative_int(
                        call.get("durationMs") if call.get("durationMs") is not None else call.get("duration_ms")
                    )
                else:
                    tool_started_ms = _normalize_timestamp_ms(
                        call.get("startedAtMs") or call.get("startedAt") or call.get("started_at")
                    ) or msg_started_ms
                    tool_completed_ms = (
                        None
                        if v2_status == "inProgress"
                        else (
                            _normalize_timestamp_ms(
                                call.get("completedAtMs")
                                or call.get("finishedAt")
                                or call.get("completedAt")
                                or call.get("finished_at")
                                or call.get("completed_at")
                            )
                            or msg_completed_ms
                            or tool_started_ms
                        )
                    )
                raw_mcp_result = call.get("mcpResult") if isinstance(call.get("mcpResult"), Mapping) else (
                    call.get("mcp_result") if isinstance(call.get("mcp_result"), Mapping) else (
                        call.get("result") if isinstance(call.get("result"), Mapping) and isinstance(call.get("result", {}).get("content"), list) else None
                    )
                )
                raw_mcp_source = call.get("mcpSource") if isinstance(call.get("mcpSource"), Mapping) else (
                    call.get("mcp_source") if isinstance(call.get("mcp_source"), Mapping) else None
                )
                raw_mcp_app = call.get("mcpApp") if isinstance(call.get("mcpApp"), Mapping) else (
                    call.get("mcp_app") if isinstance(call.get("mcp_app"), Mapping) else None
                )
                raw_mcp_app_ui = call.get("mcpAppUi") if isinstance(call.get("mcpAppUi"), Mapping) else (
                    call.get("mcp_app_ui") if isinstance(call.get("mcp_app_ui"), Mapping) else None
                )
                raw_mcp_app_resource_uri = (
                    str(call.get("mcpAppResourceUri") or call.get("mcp_app_resource_uri") or "").strip() or None
                )
                raw_cmd_actions = (
                    call.get("commandActions")
                    if isinstance(call.get("commandActions"), list)
                    else (call.get("command_actions") if isinstance(call.get("command_actions"), list) else None)
                )
                raw_cmd_pres = (
                    call.get("commandPresentation")
                    if isinstance(call.get("commandPresentation"), Mapping)
                    else (call.get("command_presentation") if isinstance(call.get("command_presentation"), Mapping) else None)
                )
                raw_cmd_cwd = (
                    str(call.get("cwd") or (raw_cmd_pres.get("cwd") if raw_cmd_pres else "") or "").strip() or None
                )
                raw_image_generation = (
                    call.get("imageGeneration")
                    if isinstance(call.get("imageGeneration"), Mapping)
                    else (call.get("image_generation") if isinstance(call.get("image_generation"), Mapping) else None)
                )
                raw_web_search = call.get("webSearch") if isinstance(call.get("webSearch"), Mapping) else (
                    call.get("native_web_search") if isinstance(call.get("native_web_search"), Mapping) else None)
                raw_dynamic_content_items = (
                    call.get("contentItems")
                    if isinstance(call.get("contentItems"), list)
                    else (
                        call.get("content_items")
                        if isinstance(call.get("content_items"), list)
                        else (
                            call.get("dynamic_content_items")
                            if isinstance(call.get("dynamic_content_items"), list)
                            else None
                        )
                    )
                )
                raw_dyn_ns = (
                    call.get("dynamicNamespace")
                    if "dynamicNamespace" in call
                    else call.get("dynamic_namespace")
                )
                raw_dyn_tool = (
                    call.get("dynamicTool")
                    if "dynamicTool" in call
                    else call.get("dynamic_tool")
                )
                if not raw_dyn_tool and isinstance(call.get("dynamicToolIdentity"), Mapping):
                    raw_dyn_tool = call["dynamicToolIdentity"].get("tool")
                    if raw_dyn_ns is None:
                        raw_dyn_ns = call["dynamicToolIdentity"].get("namespace")
                dyn_ns = str(raw_dyn_ns).strip() if isinstance(raw_dyn_ns, str) and raw_dyn_ns.strip() else None
                dyn_tool = str(raw_dyn_tool).strip() if isinstance(raw_dyn_tool, str) and raw_dyn_tool.strip() else None
                if dyn_tool is None and dynamic_tool_identities:
                    call_key = f"call:{call_id}"
                    if call_key in dynamic_tool_identities:
                        dyn_ns, dyn_tool = dynamic_tool_identities[call_key]
                    elif tool_name in dynamic_tool_identities:
                        dyn_ns, dyn_tool = dynamic_tool_identities[tool_name]
                tool_item = build_v2_tool_item(
                    call_id,
                    tool_name,
                    args,
                    status=v2_status,
                    output=output,
                    is_error=is_error,
                    exit_code=exit_code if isinstance(exit_code, int) else None,
                    process_id=process_id,
                    duration_ms=tool_duration_ms,
                    sender_thread_id=str(call.get("senderThreadId") or ""),
                    collaboration=call,
                    command_source=call.get("commandSource") or None,
                    command_actions=raw_cmd_actions,
                    cwd=raw_cmd_cwd,
                    mcp_result=raw_mcp_result,
                    mcp_source=raw_mcp_source,
                    mcp_app=raw_mcp_app,
                    mcp_app_ui=raw_mcp_app_ui,
                    mcp_app_resource_uri=raw_mcp_app_resource_uri,
                    image_generation=raw_image_generation,
                    web_search=raw_web_search,
                    dynamic_content_items=raw_dynamic_content_items,
                    dynamic_namespace=dyn_ns,
                    dynamic_tool_name=dyn_tool,
                    dynamic_result_format=call.get("supportedResultFormat"),
                )
                if timed_item:
                    tool_item["startedAtMs"] = tool_started_ms
                    tool_item["completedAtMs"] = tool_completed_ms
                _append_item(
                    turn,
                    tool_item,
                    started_at_ms=tool_started_ms,
                    completed_at_ms=tool_completed_ms,
                )
                block_position = tool_block_positions.get(call_id.strip())
                if block_position is not None:
                    block_item_ids[block_position] = call_id

            for b_idx, block in enumerate(blocks if isinstance(blocks, list) else ()):
                if not isinstance(block, dict):
                    continue
                previous_item_count = len(turn["items"])
                if block.get("type") == "user_input":
                    key = (explicit_tid, str(block.get("userMessageId") or ""))
                    steer = steers.get(key)
                    if steer is not None and key not in emitted_steers:
                        emitted_steers.add(key)
                        _append_item(
                            turn,
                            build_v2_user_item(steer, key[1]),
                            started_at_ms=_normalize_timestamp_ms(steer.get("timestamp")),
                            completed_at_ms=_normalize_timestamp_ms(steer.get("completed_at")),
                        )
                elif block.get("type") == "text" and block.get("delivery") == "async":
                    aid = str(block.get("itemId") or block.get("item_id") or block.get("id") or f"{msg_id}_async_{b_idx}")
                    if aid not in {str(existing.get("id") or "") for existing in turn["items"]}:
                        async_item: dict[str, Any] = {
                            "id": aid,
                            "type": "agentMessage",
                            "text": str(block.get("content") or ""),
                            "phase": str(block.get("phase") or "final_answer"),
                            "delivery": "async",
                        }
                        if isinstance(block.get("questions"), list):
                            async_item["questions"] = copy.deepcopy(block["questions"])
                        _append_item(
                            turn,
                            async_item,
                            text_block=block,
                            started_at_ms=msg_started_ms,
                            completed_at_ms=msg_completed_ms,
                        )
                elif block.get("type") == "async_agent_message" and isinstance(block.get("item"), dict):
                    async_item = copy.deepcopy(block["item"])
                    aid = str(async_item.get("id") or f"{msg_id}_async_{b_idx}")
                    if aid not in {str(existing.get("id") or "") for existing in turn["items"]}:
                        async_item["id"] = aid
                        async_item.setdefault("type", "agentMessage")
                        _append_item(
                            turn,
                            async_item,
                            started_at_ms=msg_started_ms,
                            completed_at_ms=msg_completed_ms,
                        )
                elif block.get("type") == "text" and block.get("delivery") != "async":
                    if block.get("private_model_only") or block.get("isStreaming") is True:
                        continue
                    text_id = str(block.get("itemId") or block.get("item_id") or "").strip()
                    text_value = str(block.get("content") or "")
                    existing_ids = {str(existing.get("id") or "") for existing in turn["items"]}
                    if (
                        text_id
                        and text_id not in existing_ids
                        and (text_value or block.get("status") in {"completed", "partial"})
                    ):
                        provider_raw = block.get("providerRaw")
                        provider_raw = provider_raw if isinstance(provider_raw, Mapping) else {}
                        phase = str(provider_raw.get("message_phase") or block.get("phase") or "").strip().lower()
                        rebuilt = {"id": text_id, "type": "agentMessage", "text": text_value}
                        if phase in MESSAGE_PHASES:
                            rebuilt["phase"] = phase
                        # Only a projected answer can replace the legacy scalar carrier.
                        source = str(block.get("source") or "").strip().lower()
                        if phase not in {"commentary", "partial_answer"} and source not in {"commentary", "partial_answer"}:
                            if source in {"model_final", "reply", "partial"} or phase == "final_answer" or not (source or phase):
                                projected_answer_texts.add(text_value)
                        _append_item(
                            turn,
                            rebuilt,
                            text_block=block,
                            started_at_ms=msg_started_ms,
                            completed_at_ms=msg_completed_ms,
                        )
                elif block.get("type") == "plan":
                    pid = str(block.get("itemId") or block.get("item_id") or block.get("id") or f"{turn['id']}-plan")
                    if pid not in {str(existing.get("id") or "") for existing in turn["items"]}:
                        _append_item(
                            turn,
                            {
                                "id": pid,
                                "type": "plan",
                                "text": str(block.get("content") or block.get("text") or ""),
                            },
                            started_at_ms=msg_started_ms,
                            completed_at_ms=msg_completed_ms,
                        )
                elif block.get("type") == "thread_item" and isinstance(block.get("item"), dict):
                    raw_ti = copy.deepcopy(block["item"])
                    ti_type = str(raw_ti.get("type") or "")
                    ti_id = str(raw_ti.get("id") or f"{msg_id}_ti_{b_idx}")
                    if ti_type in {
                        "reasoning",
                        "sleep",
                        "hookPrompt",
                        "functionCallOutput",
                        "subAgentActivity",
                        "enteredReviewMode",
                        "exitedReviewMode",
                    } and ti_id not in {str(existing.get("id") or "") for existing in turn["items"]}:
                        raw_ti["id"] = ti_id
                        _append_item(
                            turn,
                            raw_ti,
                            started_at_ms=raw_ti.get("startedAtMs", msg_started_ms),
                            completed_at_ms=raw_ti.get("completedAtMs", msg_completed_ms),
                        )
                elif block.get("type") in {
                    "hook_prompt",
                    "function_call_output",
                    "subagent_activity",
                    "entered_review_mode",
                    "exited_review_mode",
                }:
                    from backend.app_server.turn_bridge import (
                        build_v2_entered_review_mode_item,
                        build_v2_exited_review_mode_item,
                        build_v2_function_call_output_item,
                        build_v2_hook_prompt_item,
                        build_v2_subagent_activity_item,
                    )

                    bid = str(block.get("itemId") or block.get("item_id") or block.get("id") or f"{msg_id}_blk_{b_idx}")
                    if bid not in {str(existing.get("id") or "") for existing in turn["items"]}:
                        blk_type = str(block.get("type"))
                        if blk_type == "hook_prompt":
                            rebuilt = build_v2_hook_prompt_item(bid, block.get("fragments") if isinstance(block.get("fragments"), list) else ())
                        elif blk_type == "function_call_output":
                            rebuilt = build_v2_function_call_output_item(
                                bid,
                                str(block.get("name") or ""),
                                block.get("output"),
                                namespace=block.get("namespace"),
                            )
                        elif blk_type == "subagent_activity":
                            rebuilt = build_v2_subagent_activity_item(
                                bid,
                                str(block.get("kind") or "started"),
                                str(block.get("agentThreadId") or block.get("agent_thread_id") or ""),
                                str(block.get("agentPath") or block.get("agent_path") or ""),
                                model=block.get("model"),
                                reasoning_effort=block.get("reasoningEffort") or block.get("reasoning_effort"),
                            )
                        elif blk_type == "entered_review_mode":
                            rebuilt = build_v2_entered_review_mode_item(bid, str(block.get("review") or ""))
                        else:
                            rebuilt = build_v2_exited_review_mode_item(bid, str(block.get("review") or ""))
                        _append_item(
                            turn,
                            rebuilt,
                            started_at_ms=msg_started_ms,
                            completed_at_ms=msg_completed_ms,
                        )
                if len(turn["items"]) > previous_item_count:
                    block_item_ids[b_idx] = str(turn["items"][-1]["id"])

            # Keep the existing canonical tool records and stable-ID rules,
            # but use their persisted block positions for history chronology.
            # Items without an explicit block position retain their old slots.
            block_ranks = {item_id: position for position, item_id in block_item_ids.items()}
            block_slots = [
                offset for offset, item in enumerate(turn["items"][message_item_offset:])
                if str(item.get("id") or "") in block_ranks
            ]
            block_pairs = [
                (turn["items"][message_item_offset + offset], entries[message_entry_offset + offset])
                for offset in block_slots
            ]
            block_pairs.sort(key=lambda pair: block_ranks[str(pair[0]["id"])])
            for offset, (item, entry) in zip(block_slots, block_pairs):
                turn["items"][message_item_offset + offset] = item
                entries[message_entry_offset + offset] = entry

            text = str(msg.get("content") or "")
            if text and text not in projected_answer_texts:
                _append_item(
                    turn,
                    {
                        "id": msg_id,
                        "type": "agentMessage",
                        "text": text,
                    },
                    started_at_ms=msg_started_ms,
                    completed_at_ms=msg_completed_ms,
                )
            continue

        if role == "tool":
            blocks = msg.get("blocks")
            emitted_ti = False
            if isinstance(blocks, list):
                for b_idx, block in enumerate(blocks):
                    if isinstance(block, dict) and block.get("type") == "thread_item" and isinstance(block.get("item"), dict):
                        raw_ti = copy.deepcopy(block["item"])
                        ti_id = str(raw_ti.get("id") or msg_id)
                        if ti_id not in {str(existing.get("id") or "") for existing in turn["items"]}:
                            raw_ti["id"] = ti_id
                            _append_item(
                                turn,
                                raw_ti,
                                started_at_ms=msg_started_ms,
                                completed_at_ms=msg_completed_ms or msg_started_ms,
                            )
                            emitted_ti = True
            if not emitted_ti:
                from backend.app_server.turn_bridge import build_v2_function_call_output_item

                fco = build_v2_function_call_output_item(
                    msg_id,
                    str(msg.get("name") or ""),
                    msg.get("output") if "output" in msg else str(msg.get("content") or ""),
                    namespace=msg.get("namespace"),
                )
                _append_item(
                    turn,
                    fco,
                    started_at_ms=msg_started_ms,
                    completed_at_ms=msg_completed_ms or msg_started_ms,
                )
            continue

        if role == "system":
            blocks = msg.get("blocks")
            compaction_block = next(
                (b for b in (blocks if isinstance(blocks, list) else ()) if isinstance(b, dict) and b.get("itemKind") == "context_compaction"),
                None,
            )
            if compaction_block is not None:
                cid = str(compaction_block.get("id") or msg_id)
                _append_item(
                    turn,
                    {
                        "id": cid,
                        "type": "contextCompaction",
                    },
                    started_at_ms=_normalize_timestamp_ms(compaction_block.get("startedAt")) or msg_started_ms,
                    completed_at_ms=_normalize_timestamp_ms(compaction_block.get("finishedAt")) or msg_completed_ms,
                )
            if isinstance(blocks, list):
                for b_idx, block in enumerate(blocks):
                    if not isinstance(block, dict):
                        continue
                    if block.get("type") == "thread_item" and isinstance(block.get("item"), dict):
                        raw_ti = copy.deepcopy(block["item"])
                        ti_id = str(raw_ti.get("id") or f"{msg_id}_sys_{b_idx}")
                        if ti_id not in {str(existing.get("id") or "") for existing in turn["items"]}:
                            raw_ti["id"] = ti_id
                            _append_item(
                                turn,
                                raw_ti,
                                started_at_ms=msg_started_ms,
                                completed_at_ms=msg_completed_ms or msg_started_ms,
                            )
                    elif block.get("itemKind") in {
                        "hook_prompt",
                        "function_call_output",
                        "subagent_activity",
                        "entered_review_mode",
                        "exited_review_mode",
                    }:
                        from backend.app_server.turn_bridge import (
                            build_v2_entered_review_mode_item,
                            build_v2_exited_review_mode_item,
                            build_v2_function_call_output_item,
                            build_v2_hook_prompt_item,
                            build_v2_subagent_activity_item,
                        )

                        ik = str(block.get("itemKind"))
                        sid = str(block.get("id") or msg_id)
                        if sid in {str(existing.get("id") or "") for existing in turn["items"]}:
                            continue
                        if ik == "hook_prompt":
                            sys_item = build_v2_hook_prompt_item(sid, block.get("fragments") if isinstance(block.get("fragments"), list) else ())
                        elif ik == "function_call_output":
                            sys_item = build_v2_function_call_output_item(
                                sid,
                                str(block.get("name") or ""),
                                block.get("output"),
                                namespace=block.get("namespace"),
                            )
                        elif ik == "subagent_activity":
                            sys_item = build_v2_subagent_activity_item(
                                sid,
                                str(block.get("kind") or "started"),
                                str(block.get("agentThreadId") or block.get("agent_thread_id") or ""),
                                str(block.get("agentPath") or block.get("agent_path") or ""),
                                model=block.get("model"),
                                reasoning_effort=block.get("reasoningEffort") or block.get("reasoning_effort"),
                            )
                        elif ik == "entered_review_mode":
                            sys_item = build_v2_entered_review_mode_item(sid, str(block.get("review") or ""))
                        else:
                            sys_item = build_v2_exited_review_mode_item(sid, str(block.get("review") or ""))
                        _append_item(
                            turn,
                            sys_item,
                            started_at_ms=msg_started_ms,
                            completed_at_ms=msg_completed_ms or msg_started_ms,
                        )

    for active_tid in active_turn_ids:
        tid_str = str(active_tid or "").strip()
        if tid_str and tid_str not in turns_by_id:
            turn = {"id": tid_str, "status": "inProgress", "items": [], "error": None}
            turns_by_id[tid_str] = (len(ordered_turns), turn)
            ordered_turns.append(turn)
            turn_messages.append([])

    # Both thread/turns/list and timeline boundaries consume the same durable
    # times. Older transcripts may only have the original message timestamp.
    for turn, messages in zip(ordered_turns, turn_messages, strict=True):
        first = messages[0] if messages else {}
        last = messages[-1] if messages else {}
        if last.get("steered"):
            last = next((msg for msg in reversed(messages) if msg.get("terminal_status")), last)
        started = _normalize_timestamp_ms(first.get("startedAtMs") or first.get("timestamp"))
        completed = duration = None
        if turn["status"] != "inProgress":
            completed = _normalize_timestamp_ms(last.get("completed_at") or last.get("completedAtMs") or last.get("timestamp"))
            duration = _nonnegative_int(last.get("duration_ms"))
            if completed is not None and duration is not None:
                started = completed - duration
            elif completed is not None and started is not None:
                duration = max(0, completed - started)
        turn.setdefault("rootTurnId", turn["id"])
        turn["itemsView"] = "full"
        turn["startedAt"] = started // 1000 if started is not None else None
        turn["completedAt"] = completed // 1000 if completed is not None else None
        turn["durationMs"] = duration
    return ordered_turns, entries, turn_messages


def _transcript_to_turns_with_entries(
    transcript: list[dict[str, Any]],
    *,
    active_turn_ids: tuple[str, ...] | set[str] = (),
    dynamic_tool_identities: Mapping[str, tuple[str | None, str]] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    turns, entries, _ = _extract_transcript_turns(
        transcript,
        active_turn_ids=active_turn_ids,
        dynamic_tool_identities=dynamic_tool_identities,
    )
    return turns, entries


def _transcript_to_turns(transcript: list[dict[str, Any]]) -> list[dict[str, Any]]:
    turns, _, _ = _extract_transcript_turns(transcript)
    return turns


def _thread_history_start(record: Any) -> int:
    """First visible transcript message, following RolloutLineage::for_history_page."""
    if getattr(record, "attached_to_thread_id", None):
        index = getattr(record, "parent_message_index", None)
        if index is not None:
            return max(0, index + 1)
    base = getattr(record, "history_base", None)
    if isinstance(base, Mapping) and base.get("hides_parent"):
        return _nonnegative_int(base.get("end_ordinal_exclusive")) or 0
    snapshot = getattr(record, "context_snapshot", None)
    meta = snapshot.get("app_server_meta") if isinstance(snapshot, Mapping) else None
    return (_nonnegative_int(meta.get("history_page_start")) or 0) if isinstance(meta, Mapping) else 0


def _thread_history_page(
    record: Any,
    *,
    active_turn_ids: tuple[str, ...] | set[str] = (),
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    start = _thread_history_start(record)
    return _transcript_to_turns_with_entries(
        record.transcript[start:] if start else record.transcript,
        active_turn_ids=active_turn_ids,
        dynamic_tool_identities=_dynamic_tool_identity_map_from_record(record),
    )


def _build_turn_slices(
    record: Any,
    *,
    active_turn_ids: tuple[str, ...] | set[str] = (),
) -> tuple[list[dict[str, Any]], list[list[dict[str, Any]]], int]:
    # Cuts address visible turns only. Retain the inherited prefix in the model snapshot.
    start = _thread_history_start(record)
    transcript = record.transcript
    turns, _, messages = _extract_transcript_turns(
        transcript[start:] if start else transcript, active_turn_ids=active_turn_ids,
    )
    if not start:
        return turns, messages, 0
    inherited, _, prefix = _extract_transcript_turns(transcript[:start])
    return inherited + turns, prefix + messages, len(inherited)


def _is_compaction_transcript_message(msg: dict[str, Any]) -> bool:
    if str(msg.get("role") or "").strip().lower() != "system":
        return False
    blocks = msg.get("blocks")
    return isinstance(blocks, list) and any(
        isinstance(b, dict) and b.get("itemKind") == "context_compaction"
        for b in blocks
    )


_FREEFORM_CUSTOM_TOOL_INPUT_FIELDS: dict[str, str] = {
    "tool_exec": "code",
    "apply_patch": "patch",
}


def _extract_legacy_tool_call_args(
    call: Mapping[str, Any],
    tool_name: str,
) -> tuple[dict[str, Any] | None, str | None]:
    """Extract persisted tool arguments and optional freeform custom input.

    Returns ``(arguments_dict, custom_input_str)`` on success, or ``(None, None)``
    when the persisted record is missing argument metadata or uses an unknown/corrupt
    legacy shape so callers explicitly degrade instead of fabricating empty ``{}`` args.
    """
    present_keys = [key for key in ("args", "arguments", "input") if key in call]
    if not present_keys:
        return None, None

    parsed_args: dict[str, Any] | None = None
    explicit_custom_input: str | None = None
    freeform_field = _FREEFORM_CUSTOM_TOOL_INPUT_FIELDS.get(tool_name)

    for key in ("args", "arguments", "input"):
        if key not in call:
            continue
        raw_val = call.get(key)
        if isinstance(raw_val, Mapping):
            parsed_args = copy.deepcopy(dict(raw_val))
            break
        if key == "arguments" and isinstance(raw_val, str):
            text = raw_val.strip()
            if text:
                try:
                    decoded = json.loads(text)
                except (TypeError, ValueError):
                    return None, None
                if isinstance(decoded, dict):
                    parsed_args = copy.deepcopy(decoded)
                    break
            return None, None
        if key == "input" and isinstance(raw_val, str) and freeform_field is not None:
            parsed_args = {freeform_field: raw_val}
            explicit_custom_input = raw_val
            break
        # Present key has an unknown or unsupported shape (e.g. list/int/None/str on function tool).
        return None, None

    if parsed_args is None:
        return None, None

    if explicit_custom_input is None and freeform_field is not None:
        candidate = parsed_args.get(freeform_field)
        if not isinstance(candidate, str) or not candidate.strip():
            return None, None
        call_type = str(call.get("type") or call.get("call_type") or call.get("format") or "").strip().lower()
        if len(parsed_args) == 1 or call_type == "custom_tool_call":
            explicit_custom_input = candidate

    return parsed_args, explicit_custom_input


def _synthesize_clean_snapshot_from_transcript(
    kept_transcript: list[dict[str, Any]],
    *,
    cwd: Path,
) -> dict[str, Any]:
    from backend.agent.context import ContextBuilder
    from backend.agent.review_task import parent_history_transcript

    synthesized: list[dict[str, Any]] = []
    for msg in parent_history_transcript(kept_transcript):
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "").strip().lower()
        if role not in {"user", "assistant"}:
            continue
        raw_content = msg.get("content")
        content = (
            _parse_turn_input(raw_content, cwd=cwd)[0]
            if role == "user" and isinstance(raw_content, list)
            else str(raw_content or "")
        )
        if role == "user":
            if not content:
                continue
            synthesized.append({
                "role": "user",
                "content": content,
                "is_user_input": True,
            })
            continue

        calls = _transcript_tool_calls(msg)
        emitted_structured_tools = False
        degraded_notes: list[str] = []
        if calls:
            call_ids = {
                str(c.get("id") or c.get("tool_call_id") or c.get("toolCallId") or "").strip()
                for c in calls
            }
            call_ids.discard("")
            has_outer_tool_exec = any(
                str(c.get("name") or c.get("tool_name") or c.get("toolName") or "").strip() == "tool_exec"
                for c in calls
            )
            top_level_calls: list[dict[str, Any]] = []
            for call in calls:
                parent_id = str(
                    call.get("parent_tool_call_id")
                    or call.get("parentToolCallId")
                    or ""
                ).strip()
                if parent_id and parent_id in call_ids:
                    continue
                cid = str(call.get("id") or call.get("tool_call_id") or call.get("toolCallId") or "").strip()
                cname = str(call.get("name") or call.get("tool_name") or call.get("toolName") or "").strip()
                if has_outer_tool_exec and cname != "tool_exec" and cid.startswith("code_"):
                    continue
                top_level_calls.append(call)

            tool_calls_payload: list[dict[str, Any]] = []
            provider_items_payload: list[dict[str, Any]] = []
            tool_results_payload: list[dict[str, Any]] = []
            for idx, call in enumerate(top_level_calls):
                cname = str(call.get("name") or call.get("tool_name") or call.get("toolName") or "").strip()
                cid = str(call.get("id") or call.get("tool_call_id") or call.get("toolCallId") or "").strip() or f"restored_call_{idx}"
                raw_output = call.get("output")
                if raw_output is None:
                    raw_output = call.get("error")
                if raw_output is None:
                    raw_output = call.get("summary")
                if raw_output is None:
                    raw_output = call.get("content")
                if raw_output is None:
                    raw_output = call.get("result")
                if raw_output is None:
                    raw_output = ""
                output_text = raw_output if isinstance(raw_output, str) else json.dumps(raw_output, ensure_ascii=False)
                if not cname:
                    degraded_notes.append(
                        f"[Legacy tool record degraded ({cid}): missing tool name"
                        + (f"; output: {output_text}]" if output_text else "]")
                    )
                    continue
                parsed_args, custom_input = _extract_legacy_tool_call_args(call, cname)
                if parsed_args is None:
                    degraded_notes.append(
                        f"[Legacy tool record degraded: {cname} ({cid}) had unsupported or missing arguments"
                        + (f"; output: {output_text}]" if output_text else "]")
                    )
                    continue
                is_error = (
                    str(call.get("status") or "").strip().lower() in {"failed", "error"}
                    or bool(call.get("is_error"))
                    or bool(call.get("isError"))
                )
                tool_calls_payload.append({
                    "id": cid,
                    "name": cname,
                    "arguments": parsed_args,
                })
                if custom_input is not None:
                    provider_items_payload.append({
                        "type": "custom_tool_call",
                        "call_id": cid,
                        "name": cname,
                        "input": custom_input,
                    })
                tool_results_payload.append({
                    "role": "tool",
                    "tool_call_id": cid,
                    "name": cname,
                    "content": output_text,
                    "is_error": is_error,
                    "is_user_input": False,
                })

            if tool_calls_payload:
                assistant_tool_msg: dict[str, Any] = {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": tool_calls_payload,
                    "is_user_input": False,
                }
                if provider_items_payload:
                    assistant_tool_msg["provider_items"] = provider_items_payload
                synthesized.append(assistant_tool_msg)
                synthesized.extend(tool_results_payload)
                emitted_structured_tools = True

        if degraded_notes:
            degraded_text = "\n".join(degraded_notes)
            content = f"{degraded_text}\n{content}".strip() if content.strip() else degraded_text
        elif not content.strip() and not emitted_structured_tools and calls:
            summaries = [
                f"{c.get('name', 'tool')}: {c.get('summary') or c.get('output') or ''}"
                for c in calls
            ]
            content = "\n".join(part for part in summaries if part).strip()
        if content:
            synthesized.append({
                "role": "assistant",
                "content": content,
                "is_user_input": False,
            })
    if not synthesized:
        return {}
    builder = ContextBuilder(workspace_root=cwd)
    builder.load_snapshot({"history": synthesized})
    return builder.export_snapshot()


def _find_dropped_compaction_checkpoint(
    raw_snapshot: Any,
    dropped_transcript: list[dict[str, Any]],
    *,
    last_kept_compact_idx: int,
) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
    if not isinstance(raw_snapshot, Mapping):
        return None, dropped_transcript
    raw_cps = raw_snapshot.get("app_server_compaction_checkpoints")
    if not isinstance(raw_cps, list) or not raw_cps:
        return None, dropped_transcript
    checkpoints = [
        cp for cp in raw_cps
        if isinstance(cp, Mapping) and isinstance(cp.get("snapshot"), Mapping)
    ]
    if not checkpoints:
        return None, dropped_transcript

    earliest_dropped_compact_idx = next(
        (
            idx
            for idx, msg in enumerate(dropped_transcript)
            if isinstance(msg, Mapping) and _is_compaction_transcript_message(msg)
        ),
        -1,
    )
    if earliest_dropped_compact_idx >= 0:
        dropped_scope = dropped_transcript[:earliest_dropped_compact_idx]
        target_ids = _compaction_message_identifiers(dropped_transcript[earliest_dropped_compact_idx])
        for cp in checkpoints:
            cp_id = str(cp.get("compaction_id") or "").strip()
            cp_tid = str(cp.get("turn_id") or "").strip()
            if (cp_id and cp_id in target_ids) or (cp_tid and cp_tid in target_ids):
                return copy.deepcopy(dict(cp["snapshot"])), dropped_scope
        for msg in dropped_transcript[earliest_dropped_compact_idx:]:
            if not isinstance(msg, Mapping) or not _is_compaction_transcript_message(msg):
                continue
            msg_ids = _compaction_message_identifiers(msg)
            for cp in checkpoints:
                cp_id = str(cp.get("compaction_id") or "").strip()
                cp_tid = str(cp.get("turn_id") or "").strip()
                if (cp_id and cp_id in msg_ids) or (cp_tid and cp_tid in msg_ids):
                    return copy.deepcopy(dict(cp["snapshot"])), dropped_scope
        if last_kept_compact_idx < 0:
            return copy.deepcopy(dict(checkpoints[0]["snapshot"])), dropped_scope
        return None, dropped_scope

    if last_kept_compact_idx < 0:
        return copy.deepcopy(dict(checkpoints[0]["snapshot"])), dropped_transcript
    return None, dropped_transcript


def _slice_snapshot_to_boundary(
    snapshot_data: Mapping[str, Any],
    *,
    kept_transcript: list[dict[str, Any]],
    dropped_transcript: list[dict[str, Any]],
    kept_turns: list[dict[str, Any]],
    last_kept_compact_idx: int,
    cwd: Path,
) -> dict[str, Any] | None:
    from backend.agent.context import (
        ContextBuilder,
        _extract_compaction_summary,
        _is_internal_control_prompt,
    )

    existing_history = snapshot_data.get("history")
    if not isinstance(existing_history, list) or not existing_history:
        return None

    builder = ContextBuilder(workspace_root=cwd)
    builder.load_snapshot(copy.deepcopy(dict(snapshot_data)))

    kept_turn_ids = {str(t.get("id") or "") for t in kept_turns if t.get("id")}
    dropped_turn_ids = {
        str(m.get("turn_id") or "")
        for m in dropped_transcript
        if str(m.get("turn_id") or "").strip()
    }
    kept_msg_ids = {str(m.get("id") or "") for m in kept_transcript if str(m.get("id") or "").strip()}
    dropped_msg_ids = {str(m.get("id") or "") for m in dropped_transcript if str(m.get("id") or "").strip()}

    cut_end: int | None = None
    admissions = builder._turn_admissions
    if admissions:
        dropped_starts = [
            int(boundary["history_start"])
            for mid, boundary in admissions.items()
            if mid in dropped_msg_ids or str(boundary.get("run_id") or "") in dropped_turn_ids
        ]
        kept_ends = [
            int(boundary["history_end"])
            for mid, boundary in admissions.items()
            if mid in kept_msg_ids or str(boundary.get("run_id") or "") in kept_turn_ids
        ]
        if dropped_starts:
            candidate = min(dropped_starts)
            if not kept_ends or candidate >= max(kept_ends):
                cut_end = candidate

    if cut_end is None:
        user_indices = [
            i
            for i, message in enumerate(builder._history)
            if message.role == "user"
            and not message.private_model_only
            and _extract_compaction_summary(str(message.content or "")) is None
            and not _is_internal_control_prompt(str(message.content or ""))
        ]
        dropped_user_count = sum(
            1 for msg in dropped_transcript if str(msg.get("role") or "").strip().lower() == "user"
        )
        tail_kept_user_count = sum(
            1
            for msg in kept_transcript[last_kept_compact_idx + 1 :]
            if str(msg.get("role") or "").strip().lower() == "user"
        )
        if dropped_user_count == 0:
            cut_end = len(builder._history)
        elif len(user_indices) >= tail_kept_user_count + dropped_user_count:
            cut_end = user_indices[len(user_indices) - dropped_user_count]

    if cut_end is None or cut_end <= 0:
        return None

    forked_builder = builder.fork_from(cut_end - 1)
    return forked_builder.export_snapshot()


def _truncate_context_snapshot_for_fork(
    source_record: Any,
    *,
    kept_transcript: list[dict[str, Any]],
    dropped_transcript: list[dict[str, Any]],
    kept_turns: list[dict[str, Any]],
    cwd: Path,
) -> tuple[dict[str, Any], bool]:
    """Slice source_record.context_snapshot cleanly to kept_transcript, purging post-cutoff turns and unsafe compaction."""
    from backend.agent.context import (
        ContextBuilder,
        _extract_compaction_summary,
        native_compaction_windows,
    )

    raw_snapshot = getattr(source_record, "context_snapshot", None)

    def finish(target: dict[str, Any]) -> dict[str, Any]:
        carried = _carry_app_server_snapshot_keys(raw_snapshot, target)
        if dropped_transcript or not kept_transcript:
            retain_token_counts(carried, kept_turns)
        return _prune_compaction_checkpoints(carried, kept_transcript)

    if not kept_transcript:
        return finish({}), True

    snapshot = copy.deepcopy(dict(raw_snapshot)) if isinstance(raw_snapshot, dict) else {}
    existing_history = snapshot.get("history")
    if not isinstance(existing_history, list) or not existing_history:
        return finish(_synthesize_clean_snapshot_from_transcript(kept_transcript, cwd=cwd)), False

    dropped_has_compaction = any(_is_compaction_transcript_message(msg) for msg in dropped_transcript)
    last_kept_compact_idx = -1
    for idx, msg in enumerate(kept_transcript):
        if _is_compaction_transcript_message(msg):
            last_kept_compact_idx = idx

    builder = ContextBuilder(workspace_root=cwd)
    builder.load_snapshot(snapshot)
    has_compaction_in_history = any(
        _extract_compaction_summary(str(m.content or "")) is not None or native_compaction_windows(m)
        for m in builder._history
    )
    compacted_flag = (
        str(getattr(source_record, "compaction_state", "") or "").strip().lower() not in {"", "clean", "none"}
        or has_compaction_in_history
    )

    # If compaction happened after the kept boundary (or state indicates compaction
    # that is not scoped strictly before the kept tail), first restore from the
    # durable pre-compaction checkpoint so retained turns keep lossless tool/media
    # observations, falling back to structured transcript synthesis if absent.
    if dropped_has_compaction or (compacted_flag and last_kept_compact_idx < 0):
        checkpoint_snapshot, dropped_scope = _find_dropped_compaction_checkpoint(
            raw_snapshot,
            dropped_transcript,
            last_kept_compact_idx=last_kept_compact_idx,
        )
        clear_compaction = last_kept_compact_idx < 0
        if checkpoint_snapshot is not None:
            sliced_checkpoint = _slice_snapshot_to_boundary(
                checkpoint_snapshot,
                kept_transcript=kept_transcript,
                dropped_transcript=dropped_scope,
                kept_turns=kept_turns,
                last_kept_compact_idx=last_kept_compact_idx,
                cwd=cwd,
            )
            if sliced_checkpoint is not None:
                return finish(sliced_checkpoint), clear_compaction
        return finish(_synthesize_clean_snapshot_from_transcript(kept_transcript, cwd=cwd)), clear_compaction

    sliced = _slice_snapshot_to_boundary(
        snapshot,
        kept_transcript=kept_transcript,
        dropped_transcript=dropped_transcript,
        kept_turns=kept_turns,
        last_kept_compact_idx=last_kept_compact_idx,
        cwd=cwd,
    )
    if sliced is None:
        return finish(_synthesize_clean_snapshot_from_transcript(kept_transcript, cwd=cwd)), True

    return finish(sliced), False


def _resolve_fs_path(raw: Any, default_root: Path) -> Path:
    if not isinstance(raw, str) or not raw:
        raise JsonRpcError(INVALID_PARAMS, "Missing or invalid path parameter")
    if "\x00" in raw:
        raise JsonRpcError(INVALID_PARAMS, "path must not contain null bytes")
    expanded = os.path.expanduser(raw)
    if not os.path.isabs(expanded):
        joined = os.path.join(os.path.abspath(os.fspath(default_root)), expanded)
    else:
        joined = expanded
    return Path(os.path.normpath(joined))


def _parse_optional_bool(params: dict[str, Any], key: str, *, default: bool) -> bool:
    raw = params.get(key)
    if raw is None:
        return default
    if isinstance(raw, bool):
        return raw
    raise JsonRpcError(INVALID_PARAMS, f"{key} must be a boolean or null")


def _decode_strict_base64(raw_b64: Any) -> bytes:
    if raw_b64 is None:
        raise JsonRpcError(INVALID_PARAMS, "dataBase64 is required")
    if not isinstance(raw_b64, str):
        raise JsonRpcError(INVALID_PARAMS, "fs/writeFile requires string dataBase64")
    try:
        ascii_bytes = raw_b64.encode("ascii")
        decoded = base64.b64decode(ascii_bytes, validate=True)
    except (UnicodeEncodeError, binascii.Error, ValueError) as exc:
        raise JsonRpcError(INVALID_PARAMS, f"fs/writeFile requires valid base64 dataBase64: {exc}") from exc
    if base64.b64encode(decoded).decode("ascii") != raw_b64:
        raise JsonRpcError(INVALID_PARAMS, "fs/writeFile requires valid standard base64 dataBase64")
    return decoded


def _is_symlink_stat(st: Any) -> bool:
    return stat.S_ISLNK(st.st_mode) or (
        os.name == "nt" and getattr(st, "st_reparse_tag", 0) in {0xA0000003, 0xA000000C}
    )


def _stat_created_at_ms(st: Any) -> int:
    birthtime_ns = getattr(st, "st_birthtime_ns", None)
    if birthtime_ns is not None:
        return max(0, int(birthtime_ns) // 1_000_000)
    birthtime = getattr(st, "st_birthtime", None)
    if birthtime is not None:
        return max(0, int(float(birthtime) * 1000))
    if os.name == "nt":
        ctime_ns = getattr(st, "st_ctime_ns", None)
        if ctime_ns is not None:
            return max(0, int(ctime_ns) // 1_000_000)
        ctime = getattr(st, "st_ctime", None)
        if ctime is not None:
            return max(0, int(float(ctime) * 1000))
    return 0


def _stat_modified_at_ms(st: Any) -> int:
    mtime_ns = getattr(st, "st_mtime_ns", None)
    if mtime_ns is not None:
        return max(0, int(mtime_ns) // 1_000_000)
    mtime = getattr(st, "st_mtime", None)
    if mtime is not None:
        return max(0, int(float(mtime) * 1000))
    return 0


def _map_fs_os_error(exc: OSError) -> JsonRpcError:
    if exc.errno == errno.EINVAL:
        return JsonRpcError(INVALID_REQUEST, str(exc))
    return JsonRpcError(INTERNAL_ERROR, str(exc))


async def _maybe_await(result: Any) -> Any:
    if inspect.isawaitable(result):
        return await result
    return result


def _is_method_not_found_mcp_error(exc: BaseException) -> bool:
    for candidate in (exc, getattr(exc, "__cause__", None)):
        error = getattr(candidate, "error", None)
        if getattr(error, "code", None) == METHOD_NOT_FOUND:
            return True
    return False


def _mcp_attr_or_key(obj: Any, attr: str, default: Any = None) -> Any:
    if isinstance(obj, Mapping):
        return obj.get(attr, default)
    return getattr(obj, attr, default)


def _map_mcp_runtime_status(entry: Mapping[str, Any]) -> str:
    status = str(entry.get("status") or "").strip().lower()
    if status == "connected":
        return "connected"
    if status in {"starting", "reconnecting"}:
        return "starting"
    if status in {"cancelled", "canceled"}:
        return "cancelled"
    if status == "error":
        phase = str(entry.get("phase") or "").strip().lower()
        auth_status = str(entry.get("auth_status") or "").strip().lower()
        if phase in {"auth_required", "expired"} or auth_status == "not_logged_in":
            return "authenticationRequired"
        return "failed"
    if entry.get("enabled") is False:
        return "disabled"
    return "notStarted"


def _map_mcp_auth_status(raw_auth: Any, config: Any | None) -> str:
    normalized = str(raw_auth or "").strip().lower()
    mapping = {
        "oauth": "oAuth",
        "not_logged_in": "notLoggedIn",
        "bearer_token": "bearerToken",
        "unknown": "unknown",
    }
    if normalized in mapping:
        return mapping[normalized]
    if config is not None and bool(getattr(config, "bearer_token_env_var", "") or ""):
        return "bearerToken"
    return "unsupported"


def _mcp_http_origin(config: Any | None) -> str | None:
    if config is None:
        return None
    transport = str(getattr(config, "transport", "") or "").strip().lower()
    raw_url = str(getattr(config, "url", "") or "").strip()
    if transport == "stdio" or not raw_url:
        return None
    parsed = urlsplit(raw_url)
    scheme = parsed.scheme.lower()
    host = parsed.hostname
    if scheme not in {"http", "https"} or not host:
        return None
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    try:
        port = parsed.port
    except ValueError:
        return None
    default_port = 80 if scheme == "http" else 443
    authority = f"{host}:{port}" if port is not None and port != default_port else host
    return f"{scheme}://{authority}"


def _serialize_mcp_tool(tool: Any) -> dict[str, Any]:
    raw_schema = _mcp_attr_or_key(tool, "input_schema")
    if raw_schema is None and isinstance(tool, Mapping):
        raw_schema = tool.get("inputSchema")
    payload: dict[str, Any] = {
        "name": str(_mcp_attr_or_key(tool, "name") or ""),
        "description": str(_mcp_attr_or_key(tool, "description") or ""),
        "inputSchema": copy.deepcopy(dict(raw_schema)) if isinstance(raw_schema, Mapping) else {},
    }
    title = _mcp_attr_or_key(tool, "title")
    if isinstance(title, str) and title:
        payload["title"] = title
    output_schema = _mcp_attr_or_key(tool, "output_schema")
    if output_schema is None and isinstance(tool, Mapping):
        output_schema = tool.get("outputSchema")
    if isinstance(output_schema, Mapping) and output_schema:
        payload["outputSchema"] = copy.deepcopy(dict(output_schema))
    annotations = _mcp_attr_or_key(tool, "annotations")
    if isinstance(annotations, Mapping) and annotations:
        payload["annotations"] = copy.deepcopy(dict(annotations))
    meta = _mcp_attr_or_key(tool, "meta")
    if meta is None and isinstance(tool, Mapping):
        meta = tool.get("_meta")
    if isinstance(meta, Mapping) and meta:
        payload["_meta"] = copy.deepcopy(dict(meta))
    return payload


def _serialize_mcp_capabilities(client: Any | None, entry: Mapping[str, Any]) -> dict[str, Any] | None:
    if client is None:
        return None
    raw_caps = getattr(client, "raw_server_capabilities", None)
    if isinstance(raw_caps, Mapping):
        return copy.deepcopy(dict(raw_caps))
    caps_obj = getattr(client, "server_capabilities", None)
    entry_caps = entry.get("capabilities")
    source = caps_obj if caps_obj is not None else (entry_caps if isinstance(entry_caps, Mapping) else {})
    result: dict[str, Any] = {}
    if bool(_mcp_attr_or_key(source, "tools", False)):
        result["tools"] = {}
    if bool(_mcp_attr_or_key(source, "resources", False)):
        res_caps: dict[str, Any] = {}
        if bool(_mcp_attr_or_key(source, "resources_subscribe", False)):
            res_caps["subscribe"] = True
        if bool(_mcp_attr_or_key(source, "resources_list_changed", False)):
            res_caps["listChanged"] = True
        result["resources"] = res_caps
    if bool(_mcp_attr_or_key(source, "prompts", False)):
        result["prompts"] = {}
    if bool(_mcp_attr_or_key(source, "logging", False)):
        result["logging"] = {}
    return result


def _parse_mcp_status_list_params(params: dict[str, Any]) -> tuple[str, str | None, int, int | None]:
    raw_detail = params.get("detail")
    if raw_detail is None:
        detail = "full"
    elif isinstance(raw_detail, str) and raw_detail in {"full", "toolsAndAuthOnly"}:
        detail = raw_detail
    else:
        raise JsonRpcError(INVALID_PARAMS, f"Invalid detail: {raw_detail!r}")

    raw_server_name = params.get("serverName")
    if raw_server_name is not None and not isinstance(raw_server_name, str):
        raise JsonRpcError(INVALID_PARAMS, "serverName must be a string")
    server_name = raw_server_name if isinstance(raw_server_name, str) and raw_server_name else None

    raw_cursor = params.get("cursor")
    if raw_cursor is not None:
        # codex-rs mcp_processor.rs:552-558 parses cursor as Rust usize (strict ASCII digits).
        if not isinstance(raw_cursor, str):
            raise JsonRpcError(INVALID_PARAMS, f"Invalid cursor: {raw_cursor!r}")
        if not raw_cursor or not raw_cursor.isascii() or not raw_cursor.isdigit():
            raise JsonRpcError(INVALID_REQUEST, f"invalid cursor: {raw_cursor}")
        start = int(raw_cursor)
    else:
        start = 0

    raw_limit = params.get("limit")
    if raw_limit is not None:
        if isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or raw_limit < 0:
            raise JsonRpcError(INVALID_PARAMS, f"Invalid limit: {raw_limit!r}")
        # codex-rs mcp_processor.rs:550 clamps `limit` with `.max(1)`.
        limit: int | None = max(1, raw_limit)
    else:
        limit = None
    return detail, server_name, start, limit


class _AppServerThreadCoordinator:
    """Process-wide turn and lifecycle fence registry scoped by (store_id, thread_id)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._active_turns: dict[tuple[str, str, str], ActiveTurn] = {}
        self._closing_threads: dict[tuple[str, str], str] = {}

    def closing_operation(self, store_id: str, thread_id: str) -> str | None:
        with self._lock:
            return self._closing_threads.get((store_id, thread_id))

    def try_begin_closing(self, store_id: str, thread_id: str, operation: str) -> tuple[bool, str | None]:
        key = (store_id, thread_id)
        with self._lock:
            existing = self._closing_threads.get(key)
            if existing is not None:
                return False, existing
            self._closing_threads[key] = operation
            return True, None

    def end_closing(self, store_id: str, thread_id: str, operation: str) -> None:
        key = (store_id, thread_id)
        with self._lock:
            if self._closing_threads.get(key) == operation:
                self._closing_threads.pop(key, None)

    def try_register_turn(self, store_id: str, thread_id: str, active: ActiveTurn) -> str | None:
        with self._lock:
            closing = self._closing_threads.get((store_id, thread_id))
            if closing is not None:
                return f"closing:{closing}"
            if any(s == store_id and t == thread_id for s, t, _ in self._active_turns):
                return "active"
            self._active_turns[(store_id, thread_id, active.turn_id)] = active
            return None

    def unregister_turn(
        self, store_id: str, thread_id: str, turn_id: str, *, owner: ActiveTurn | None = None,
    ) -> bool:
        key = (store_id, thread_id, turn_id)
        with self._lock:
            if owner is not None and self._active_turns.get(key) is not owner:
                return False
            return self._active_turns.pop(key, None) is not None

    def active_turns_for(self, store_id: str, thread_id: str) -> list[ActiveTurn]:
        with self._lock:
            return [
                active
                for (s, t, _), active in self._active_turns.items()
                if s == store_id and t == thread_id
            ]

    def active_turn_ids_for(self, store_id: str, thread_id: str) -> tuple[str, ...]:
        with self._lock:
            return tuple(
                turn_id
                for (s, t, turn_id) in self._active_turns
                if s == store_id and t == thread_id
            )


_THREAD_COORDINATOR = _AppServerThreadCoordinator()


def active_app_server_for_thread(store_id: str, thread_id: str) -> AppServerService | None:
    """Use the executing connection for app tools arriving over the separate HTTP bridge."""
    turns = _THREAD_COORDINATOR.active_turns_for(store_id, thread_id)
    return turns[0].app_server if turns else None


def has_registered_app_server_turn(store_id: str, thread_id: str) -> bool:
    # Registration precedes the runner attaching its AppServerService.
    return bool(_THREAD_COORDINATOR.active_turn_ids_for(store_id, thread_id))


async def stop_app_server_turns_for_conversation(
    store_id: str,
    thread_id: str,
    *,
    operation: str = "interrupted",
    timeout: float = CANCELLATION_DRAIN_TIMEOUT_SECONDS,
) -> bool:
    """Cancel and bounded-drain all active app-server turns for a thread across connections."""
    targets = _THREAD_COORDINATOR.active_turns_for(store_id, thread_id)
    if not targets:
        return True
    tasks: list[asyncio.Task[Any]] = []
    for active in targets:
        active.termination_reason = operation
        active.accepting_steer = False
        active.turn_input_queue.seal_and_drain_commands()
        if active.run_context is not None and not str(getattr(active.run_context, "cancel_reason", "") or "").strip():
            active.run_context.cancel_reason = f"conversation_{operation}"
        active.cancel_event.set()
        if active.task is not None and not active.task.done():
            tasks.append(active.task)
    if not tasks:
        return True
    pending = await cancel_and_drain(
        tasks,
        timeout=max(0.05, float(timeout)),
        label=f"app-server turns for {operation} thread {thread_id}",
    )
    return not pending


def _marketplace_identity(item: Mapping[str, Any]) -> tuple[Any, ...]:
    name = str(item.get("name") or "").strip().casefold()
    source = item.get("source") if isinstance(item.get("source"), Mapping) else {}
    source_type = str(source.get("source") or "").strip().casefold()
    if source_type == "git" and isinstance(source.get("url"), str) and source.get("url").strip():
        return ("git", str(source["url"]).strip().casefold(), name)
    raw_path = item.get("materialized_path") or (source.get("path") if source_type == "directory" else None)
    if isinstance(raw_path, str) and raw_path.strip():
        return ("path", str(Path(raw_path).expanduser().resolve()), name)
    return ("other", name, json.dumps(dict(source), sort_keys=True, ensure_ascii=False))


def _resolve_cwds_param(params: Any) -> list[Path]:
    raw_cwds = params.get("cwds") if isinstance(params, Mapping) else None
    if raw_cwds is None:
        return []
    if not isinstance(raw_cwds, list):
        raise JsonRpcError(INVALID_PARAMS, "cwds must be an array of paths")
    resolved_cwds: list[Path] = []
    seen_cwds: set[Path] = set()
    for raw_entry in raw_cwds:
        if not isinstance(raw_entry, str) or not raw_entry.strip():
            raise JsonRpcError(INVALID_PARAMS, "cwds entries must be non-empty strings")
        candidate = Path(raw_entry).expanduser().resolve()
        if candidate not in seen_cwds:
            seen_cwds.add(candidate)
            resolved_cwds.append(candidate)
    return resolved_cwds


def _normalize_plugin_source_for_rpc(
    raw_source: Any,
    *,
    resolved_path: str | None = None,
) -> dict[str, Any]:
    source = raw_source if isinstance(raw_source, Mapping) else {}
    kind = str(source.get("source") or source.get("type") or "").strip().casefold()
    if kind in {"git", "github", "git-subdir"}:
        url = str(source.get("url") or "").strip()
        if not url and kind == "github" and source.get("repo"):
            url = f"https://github.com/{str(source['repo']).strip()}.git"
        return {
            "type": "git",
            "url": url,
            "path": str(source.get("path")).strip() if source.get("path") else None,
            "refName": str(source.get("ref") or source.get("refName") or "").strip() or None,
            "sha": str(source.get("sha") or "").strip() or None,
        }
    if kind == "npm":
        return {
            "type": "npm",
            "package": str(source.get("package") or "").strip(),
            "version": str(source.get("version") or "").strip() or None,
            "registry": str(source.get("registry") or "").strip() or None,
        }
    if kind == "remote":
        return {"type": "remote"}
    local_path = str(resolved_path or source.get("path") or "").strip()
    if local_path:
        return {"type": "local", "path": local_path}
    return {"type": "remote"}


def _normalize_plugin_interface_for_rpc(raw_interface: Any) -> dict[str, Any] | None:
    if not isinstance(raw_interface, Mapping) or not raw_interface:
        return None
    capabilities_raw = raw_interface.get("capabilities")
    capabilities = (
        [str(item) for item in capabilities_raw if isinstance(item, str) and item.strip()]
        if isinstance(capabilities_raw, list)
        else []
    )
    default_prompt_raw = raw_interface.get("defaultPrompt", raw_interface.get("default_prompt"))
    default_prompt = (
        [str(item) for item in default_prompt_raw if isinstance(item, str)][:3]
        if isinstance(default_prompt_raw, list)
        else None
    )
    screenshots_raw = raw_interface.get("screenshots")
    screenshots = (
        [str(item) for item in screenshots_raw if isinstance(item, str) and item.strip()]
        if isinstance(screenshots_raw, list)
        else []
    )
    screenshot_urls_raw = raw_interface.get("screenshotUrls", raw_interface.get("screenshot_urls"))
    screenshot_urls = (
        [str(item) for item in screenshot_urls_raw if isinstance(item, str) and item.strip()]
        if isinstance(screenshot_urls_raw, list)
        else []
    )
    return {
        "displayName": raw_interface.get("displayName", raw_interface.get("display_name")),
        "shortDescription": raw_interface.get("shortDescription", raw_interface.get("short_description")),
        "longDescription": raw_interface.get("longDescription", raw_interface.get("long_description")),
        "developerName": raw_interface.get("developerName", raw_interface.get("developer_name")),
        "category": raw_interface.get("category"),
        "capabilities": capabilities,
        "websiteUrl": raw_interface.get("websiteUrl", raw_interface.get("website_url")),
        "privacyPolicyUrl": raw_interface.get("privacyPolicyUrl", raw_interface.get("privacy_policy_url")),
        "termsOfServiceUrl": raw_interface.get("termsOfServiceUrl", raw_interface.get("terms_of_service_url")),
        "defaultPrompt": default_prompt,
        "brandColor": raw_interface.get("brandColor", raw_interface.get("brand_color")),
        "composerIcon": raw_interface.get("composerIcon", raw_interface.get("composer_icon")),
        "composerIconUrl": raw_interface.get("composerIconUrl", raw_interface.get("composer_icon_url")),
        "logo": raw_interface.get("logo"),
        "logoDark": raw_interface.get("logoDark", raw_interface.get("logo_dark")),
        "logoUrl": raw_interface.get("logoUrl", raw_interface.get("logo_url")),
        "logoUrlDark": raw_interface.get("logoUrlDark", raw_interface.get("logo_url_dark")),
        "screenshots": screenshots,
        "screenshotUrls": screenshot_urls,
    }


def _extract_plugin_auth_policy(raw_plugin: Mapping[str, Any] | None) -> str:
    if not isinstance(raw_plugin, Mapping):
        return "ON_INSTALL"
    policy = raw_plugin.get("policy")
    if isinstance(policy, Mapping):
        auth = str(policy.get("authentication") or "").strip().upper()
        if auth in {"ON_INSTALL", "ON_USE"}:
            return auth
    direct = str(raw_plugin.get("authPolicy") or raw_plugin.get("auth_policy") or "").strip().upper()
    if direct in {"ON_INSTALL", "ON_USE"}:
        return direct
    return "ON_INSTALL"


def _extract_plugin_install_policy(raw_plugin: Mapping[str, Any] | None) -> str:
    if not isinstance(raw_plugin, Mapping):
        return "AVAILABLE"
    policy = raw_plugin.get("policy")
    if isinstance(policy, Mapping):
        inst = str(policy.get("installation") or "").strip().upper()
        if inst in {"NOT_AVAILABLE", "AVAILABLE", "INSTALLED_BY_DEFAULT"}:
            return inst
    direct = str(raw_plugin.get("installPolicy") or raw_plugin.get("install_policy") or "").strip().upper()
    if direct in {"NOT_AVAILABLE", "AVAILABLE", "INSTALLED_BY_DEFAULT"}:
        return direct
    return "AVAILABLE"


def _build_plugin_summary_for_rpc(
    raw_plugin: Mapping[str, Any],
    *,
    marketplace_name: str,
    installed_record: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    name = str(
        raw_plugin.get("name")
        or (installed_record.get("name") if isinstance(installed_record, Mapping) else "")
        or ""
    ).strip()
    pid = str(
        (installed_record.get("id") if isinstance(installed_record, Mapping) else "")
        or raw_plugin.get("id")
        or (f"{name}@{marketplace_name}" if name and marketplace_name else name)
    ).strip()
    is_installed = installed_record is not None or bool(raw_plugin.get("installed"))
    is_enabled = (
        bool(installed_record.get("enabled", False))
        if isinstance(installed_record, Mapping)
        else bool(raw_plugin.get("enabled", False))
    )
    resolved_path = str(
        (installed_record.get("path") if isinstance(installed_record, Mapping) else "")
        or raw_plugin.get("resolved_path")
        or raw_plugin.get("path")
        or ""
    ).strip() or None
    source_descriptor = (
        raw_plugin.get("source")
        if isinstance(raw_plugin.get("source"), Mapping)
        else (installed_record.get("source_descriptor") if isinstance(installed_record, Mapping) else None)
    )
    raw_version = str(raw_plugin.get("version") or "").strip() or None
    local_version = (
        str(installed_record.get("version") or "").strip() or None
        if isinstance(installed_record, Mapping)
        else (raw_version if is_installed else None)
    )
    keywords_raw = (
        raw_plugin.get("keywords")
        if isinstance(raw_plugin.get("keywords"), list)
        else (installed_record.get("keywords") if isinstance(installed_record, Mapping) else None)
    )
    keywords = (
        [str(item).strip() for item in keywords_raw if isinstance(item, str) and item.strip()]
        if isinstance(keywords_raw, list)
        else []
    )
    raw_interface = (
        raw_plugin.get("interface")
        if isinstance(raw_plugin.get("interface"), Mapping) and raw_plugin.get("interface")
        else (installed_record.get("interface") if isinstance(installed_record, Mapping) else None)
    )
    installed_at_raw = (
        installed_record.get("installed_at")
        if isinstance(installed_record, Mapping)
        else raw_plugin.get("installedAt")
    )
    installed_at = int(installed_at_raw) if isinstance(installed_at_raw, (int, float)) else None
    return {
        "id": pid,
        "remotePluginId": raw_plugin.get("remotePluginId") or raw_plugin.get("remote_plugin_id"),
        "version": raw_version or local_version,
        "localVersion": local_version,
        "name": name,
        "shareContext": None,
        "source": _normalize_plugin_source_for_rpc(source_descriptor, resolved_path=resolved_path),
        "installed": is_installed,
        "installedAt": installed_at,
        "enabled": is_enabled,
        "installPolicy": _extract_plugin_install_policy(raw_plugin),
        "installPolicySource": None,
        "mustShowInstallationInterstitial": None,
        "authPolicy": _extract_plugin_auth_policy(raw_plugin),
        "availability": "AVAILABLE",
        "disabledReason": None,
        "eligiblePlanTypes": None,
        "interface": _normalize_plugin_interface_for_rpc(raw_interface),
        "keywords": keywords,
    }


def _collect_plugin_apps_for_rpc(
    plugin_root: Path | None,
    *,
    only_needing_auth: bool = False,
) -> list[dict[str, Any]]:
    if plugin_root is None or not plugin_root.is_dir():
        return []
    from backend.plugins.app_connectors import CODEX_CONNECTORS_TOKEN_ENV_VAR
    from backend.plugins.layout import find_plugin_manifest_path
    from backend.plugins.manifest import _manifest_app_declarations

    manifest_path = find_plugin_manifest_path(plugin_root)
    if manifest_path is None:
        return []
    declarations = _manifest_app_declarations(manifest_path)
    if not declarations:
        return []
    has_connector_token = bool(str(os.environ.get(CODEX_CONNECTORS_TOKEN_ENV_VAR) or "").strip())
    apps: list[dict[str, Any]] = []
    for decl in declarations:
        if only_needing_auth and has_connector_token:
            continue
        apps.append({
            "id": str(decl.get("connector_id") or ""),
            "name": str(decl.get("name") or ""),
            "description": None,
            "installUrl": None,
            "category": decl.get("category"),
        })
    return apps


def _collect_plugin_hooks_for_rpc(plugin_root: Path | None) -> list[dict[str, Any]]:
    if plugin_root is None or not plugin_root.is_dir():
        return []
    from backend.plugins.layout import find_plugin_manifest_path
    from backend.plugins.manifest import _declared_component_payload, _iter_hook_maps, _load_plugin_manifest

    manifest_path = find_plugin_manifest_path(plugin_root)
    if manifest_path is None:
        return []
    loaded = _load_plugin_manifest(manifest_path)
    if loaded is None or loaded.format == "agent_plugin":
        return []
    raw_hooks = _declared_component_payload(plugin_root, loaded.payload.get("hooks"), "hooks/hooks.json", "hooks")
    summaries: list[dict[str, Any]] = []
    idx = 0
    for hook_map in _iter_hook_maps(raw_hooks):
        for event_name, entries in hook_map.items():
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if not isinstance(entry, Mapping):
                    continue
                handlers = entry.get("hooks")
                count = len(handlers) if isinstance(handlers, list) else int(bool(entry.get("command")))
                for _ in range(max(count, 0)):
                    summaries.append({
                        "key": f"{event_name}:{idx}",
                        "eventName": str(event_name),
                    })
                    idx += 1
    return summaries


def _collect_plugin_skills_for_rpc(
    plugin_root: Path | None,
    raw_plugin: Mapping[str, Any],
    *,
    plugin_enabled: bool,
) -> list[dict[str, Any]]:
    if plugin_root is not None and plugin_root.is_dir():
        from backend.plugins.layout import find_plugin_manifest_path
        from backend.plugins.manifest import plugin_skill_sources
        from backend.skills.loader import SkillLoader

        manifest_path = find_plugin_manifest_path(plugin_root)
        if manifest_path is not None:
            skill_roots, direct_children = plugin_skill_sources(plugin_root, [manifest_path])
            loader = SkillLoader()
            results: list[dict[str, Any]] = []
            for skill_root in skill_roots:
                if not skill_root.is_dir():
                    continue
                for skill_file in loader.skill_files_for_root(skill_root, direct_children=direct_children):
                    meta = loader._parse_frontmatter(skill_file, "plugin")
                    if meta is None or (meta.products and "codex" not in meta.products):
                        continue
                    results.append({
                        "name": meta.name,
                        "description": meta.description or meta.short_description or "",
                        "shortDescription": meta.short_description or None,
                        "interface": None,
                        "path": str(meta.source_path),
                        "enabled": bool(plugin_enabled),
                    })
            return results
    raw_summaries = raw_plugin.get("skill_summaries")
    if isinstance(raw_summaries, list):
        return [
            {
                "name": str(item.get("name") or ""),
                "description": str(item.get("description") or ""),
                "shortDescription": str(item.get("description") or "") or None,
                "interface": None,
                "path": None,
                "enabled": bool(plugin_enabled),
            }
            for item in raw_summaries
            if isinstance(item, Mapping) and str(item.get("name") or "").strip()
        ]
    return []


def _build_plugin_detail_for_rpc(
    raw_plugin: Mapping[str, Any],
    installed_record: Mapping[str, Any] | None,
    *,
    marketplace_name: str,
    marketplace_path: str | None,
) -> dict[str, Any]:
    summary = _build_plugin_summary_for_rpc(
        raw_plugin,
        marketplace_name=marketplace_name,
        installed_record=installed_record,
    )
    resolved_dir_str = str(
        (installed_record.get("path") if isinstance(installed_record, Mapping) else "")
        or raw_plugin.get("resolved_path")
        or raw_plugin.get("path")
        or ""
    ).strip()
    plugin_root = Path(resolved_dir_str).expanduser() if resolved_dir_str else None
    mcp_servers: list[str] = []
    if plugin_root is not None and plugin_root.is_dir():
        from backend.plugins.layout import find_plugin_manifest_path
        from backend.plugins.manifest import _manifest_mcp_server_names

        manifest_path = find_plugin_manifest_path(plugin_root)
        if manifest_path is not None:
            mcp_servers = _manifest_mcp_server_names(manifest_path, plugin_id=summary["id"])
    if not mcp_servers and isinstance(raw_plugin.get("mcp_server_names"), list):
        mcp_servers = [str(name) for name in raw_plugin["mcp_server_names"] if str(name).strip()]
    description = str(
        raw_plugin.get("description")
        or (installed_record.get("description") if isinstance(installed_record, Mapping) else "")
        or ""
    ).strip() or None
    skills = _collect_plugin_skills_for_rpc(plugin_root, raw_plugin, plugin_enabled=summary["enabled"])
    hooks = _collect_plugin_hooks_for_rpc(plugin_root)
    apps = _collect_plugin_apps_for_rpc(plugin_root, only_needing_auth=False)
    detail: dict[str, Any] = {}
    if isinstance(installed_record, Mapping):
        detail.update(dict(installed_record))
    detail.update({
        # Backward-compatible flat fields for existing MiniCode callers
        "id": summary["id"],
        "name": summary["name"],
        "marketplace": marketplace_name,
        "version": summary["localVersion"] or summary["version"] or "",
        "enabled": summary["enabled"],
        "installed": summary["installed"],
        # Codex PluginDetail v2 fields (protocol/v2/plugin.rs:763-778)
        "marketplaceName": marketplace_name,
        "marketplacePath": marketplace_path,
        "summary": summary,
        "shareUrl": None,
        "description": description,
        "skills": skills,
        "onboardingSkill": None,
        "hooks": hooks,
        "apps": apps,
        "appTemplates": [],
        "mcpServers": mcp_servers,
        "scheduledTasks": None,
    })
    if resolved_dir_str and not detail.get("path"):
        detail["path"] = resolved_dir_str
    return detail


def _load_local_marketplace_at_path(
    raw_marketplace_path: str,
) -> tuple[Path, Path, dict[str, Any], list[dict[str, Any]]]:
    """Load a local marketplace directory or `marketplace.json` manifest path."""
    from backend.plugins.manager import (
        _marketplace_root_for_manifest,
        _read_marketplace_manifest,
        _read_marketplace_plugins,
    )

    candidate = Path(raw_marketplace_path).expanduser().resolve()
    if candidate.is_file():
        if candidate.name.casefold().endswith(".json"):
            root = _marketplace_root_for_manifest(candidate, candidate.parent)
            manifest_path, manifest = _read_marketplace_manifest(root)
            mkt_name = str(manifest["name"]).strip()
            plugins = _read_marketplace_plugins(root, mkt_name)
            return root, manifest_path, manifest, plugins
        raise ValueError(f"marketplacePath must be a marketplace directory or marketplace.json file: {candidate}")
    if candidate.is_dir():
        manifest_path, manifest = _read_marketplace_manifest(candidate)
        mkt_name = str(manifest["name"]).strip()
        plugins = _read_marketplace_plugins(candidate, mkt_name)
        return candidate, manifest_path, manifest, plugins
    raise ValueError(f"marketplacePath does not exist: {candidate}")


def _resolve_model_list_params(
    params: Any,
    *,
    validate_cursor: bool = True,
) -> tuple[str | None, str | None, bool, int, int | None]:
    """Validate and normalize standalone model/list request parameters."""
    if not isinstance(params, Mapping):
        raise JsonRpcError(INVALID_PARAMS, "params must be an object")

    raw_cwd = params.get("cwd")
    if raw_cwd is None:
        cwd_override: str | None = None
    elif isinstance(raw_cwd, str) and raw_cwd.strip() and "\x00" not in raw_cwd:
        cwd_override = raw_cwd.strip()
    else:
        raise JsonRpcError(INVALID_PARAMS, "cwd must be a non-empty string")

    raw_provider_camel = params.get("modelProvider")
    raw_provider_snake = params.get("model_provider")
    if raw_provider_camel is not None:
        if not isinstance(raw_provider_camel, str) or not raw_provider_camel.strip():
            raise JsonRpcError(INVALID_PARAMS, f"Invalid modelProvider: {raw_provider_camel!r}")
    if raw_provider_snake is not None:
        if not isinstance(raw_provider_snake, str) or not raw_provider_snake.strip():
            raise JsonRpcError(INVALID_PARAMS, f"Invalid model_provider: {raw_provider_snake!r}")
    if (
        raw_provider_camel is not None
        and raw_provider_snake is not None
        and raw_provider_camel.strip() != raw_provider_snake.strip()
    ):
        raise JsonRpcError(INVALID_PARAMS, "Conflicting modelProvider and model_provider parameters")
    provider_raw = raw_provider_camel if raw_provider_camel is not None else raw_provider_snake
    requested_provider = provider_raw.strip() if isinstance(provider_raw, str) else None

    raw_hidden_camel = params.get("includeHidden")
    raw_hidden_snake = params.get("include_hidden")
    if raw_hidden_camel is not None and not isinstance(raw_hidden_camel, bool):
        raise JsonRpcError(INVALID_PARAMS, f"Invalid includeHidden: {raw_hidden_camel!r}")
    if raw_hidden_snake is not None and not isinstance(raw_hidden_snake, bool):
        raise JsonRpcError(INVALID_PARAMS, f"Invalid include_hidden: {raw_hidden_snake!r}")
    if raw_hidden_camel is not None and raw_hidden_snake is not None and raw_hidden_camel is not raw_hidden_snake:
        raise JsonRpcError(INVALID_PARAMS, "Conflicting includeHidden and include_hidden parameters")
    include_hidden = (
        raw_hidden_camel
        if raw_hidden_camel is not None
        else (raw_hidden_snake if raw_hidden_snake is not None else False)
    )

    raw_cursor = params.get("cursor")
    if raw_cursor is None:
        start = 0
    else:
        # codex-rs catalog_processor.rs:337-342 parses cursor as Rust usize (strict ASCII digits).
        if not isinstance(raw_cursor, str):
            raise JsonRpcError(INVALID_PARAMS, f"Invalid cursor: {raw_cursor!r}")
        if validate_cursor:
            if not raw_cursor or not raw_cursor.isascii() or not raw_cursor.isdigit():
                raise JsonRpcError(INVALID_REQUEST, f"invalid cursor: {raw_cursor}")
            start = int(raw_cursor)
        else:
            start = 0

    raw_limit = params.get("limit")
    if raw_limit is None:
        limit: int | None = None
    elif isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or raw_limit < 0:
        raise JsonRpcError(INVALID_PARAMS, f"Invalid limit: {raw_limit!r}")
    else:
        # codex-rs catalog_processor.rs:335 clamps `limit` with `.max(1)`.
        limit = max(1, raw_limit)

    return cwd_override, requested_provider, include_hidden, start, limit


def _model_is_hidden(item: Any) -> bool:
    extra = getattr(item, "extra", None)
    if not isinstance(extra, Mapping):
        return False
    raw_hidden = extra.get("hidden")
    if isinstance(raw_hidden, bool):
        return raw_hidden
    visibility = str(extra.get("visibility") or "").strip().lower()
    return visibility in {"hide", "hidden", "none"}


def _provider_default_selection(
    provider_id: str,
    cfg: Any,
    settings: Mapping[str, Any],
    *,
    active_provider: str,
) -> tuple[str, str]:
    if provider_id in {"openai", "anthropic", "custom", "gcp"}:
        llm_section = settings.get("llm") if isinstance(settings, Mapping) else None
        provider_section = llm_section.get(provider_id) if isinstance(llm_section, Mapping) else None
        model = str(provider_section.get("model") or "").strip() if isinstance(provider_section, Mapping) else ""
        effort = (
            str(provider_section.get("reasoning_effort") or "").strip()
            if isinstance(provider_section, Mapping)
            else ""
        )
        if provider_id == active_provider:
            if not model:
                model = str(getattr(cfg.llm, "model", "") or "").strip()
            if not effort:
                effort = str(getattr(cfg.llm, "reasoning_effort", "") or "").strip()
        return model, effort
    profile_section = get_provider_profile_settings(provider_id, settings, resolve_credentials=False)
    if isinstance(profile_section, Mapping):
        return (
            str(profile_section.get("model") or "").strip(),
            str(profile_section.get("reasoning_effort") or "").strip(),
        )
    return "", ""


def _parse_skills_list_params(params: Any, default_workspace: Path) -> tuple[list[str], bool]:
    """Validate and normalize standalone skills/list request parameters."""
    if not isinstance(params, Mapping):
        raise JsonRpcError(INVALID_PARAMS, "params must be an object")

    raw_reload_camel = params.get("forceReload")
    raw_reload_snake = params.get("force_reload")
    if raw_reload_camel is not None and not isinstance(raw_reload_camel, bool):
        raise JsonRpcError(INVALID_PARAMS, f"Invalid forceReload: {raw_reload_camel!r}")
    if raw_reload_snake is not None and not isinstance(raw_reload_snake, bool):
        raise JsonRpcError(INVALID_PARAMS, f"Invalid force_reload: {raw_reload_snake!r}")
    if raw_reload_camel is not None and raw_reload_snake is not None and raw_reload_camel is not raw_reload_snake:
        raise JsonRpcError(INVALID_PARAMS, "Conflicting forceReload and force_reload parameters")
    force_reload = (
        raw_reload_camel
        if raw_reload_camel is not None
        else (raw_reload_snake if raw_reload_snake is not None else False)
    )

    raw_cwds = params.get("cwds")
    if raw_cwds is None:
        return [str(default_workspace)], force_reload
    if not isinstance(raw_cwds, list):
        raise JsonRpcError(INVALID_PARAMS, "cwds must be an array of paths")
    if not raw_cwds:
        return [str(default_workspace)], force_reload

    target_cwds: list[str] = []
    for raw_entry in raw_cwds:
        if not isinstance(raw_entry, str) or "\x00" in raw_entry or not raw_entry.strip():
            raise JsonRpcError(INVALID_PARAMS, "cwds entries must be non-empty strings")
        target_cwds.append(raw_entry.strip())
    return target_cwds, force_reload


def _parse_extra_skill_roots_params(params: Any) -> list[str]:
    """Validate standard extraRoots (and compat alias roots) before mutating state."""
    if not isinstance(params, Mapping):
        raise JsonRpcError(INVALID_PARAMS, "params must be an object")

    has_extra = "extraRoots" in params
    has_roots = "roots" in params
    if not has_extra and not has_roots:
        raise JsonRpcError(INVALID_PARAMS, "extraRoots is required")

    def _validate_list(value: Any, field_name: str) -> list[str]:
        if not isinstance(value, list):
            raise JsonRpcError(INVALID_PARAMS, f"{field_name} must be an array of absolute paths")
        cleaned: list[str] = []
        for item in value:
            if not isinstance(item, str) or "\x00" in item:
                raise JsonRpcError(INVALID_PARAMS, f"{field_name} entries must be strings")
            stripped = item.strip()
            if not stripped or not Path(stripped).is_absolute():
                raise JsonRpcError(INVALID_PARAMS, f"{field_name} entries must be absolute paths")
            cleaned.append(stripped)
        return cleaned

    raw_extra = params.get("extraRoots")
    raw_roots = params.get("roots")
    if has_extra and has_roots and raw_extra is not None and raw_roots is not None:
        extra_list = _validate_list(raw_extra, "extraRoots")
        roots_list = _validate_list(raw_roots, "roots")
        extra_norm = tuple(dict.fromkeys(RuntimeSkillRoots._normalize_path(item) for item in extra_list))
        roots_norm = tuple(dict.fromkeys(RuntimeSkillRoots._normalize_path(item) for item in roots_list))
        if extra_norm != roots_norm:
            raise JsonRpcError(INVALID_PARAMS, "Conflicting extraRoots and roots parameters")
        return extra_list
    if has_extra and raw_extra is not None:
        return _validate_list(raw_extra, "extraRoots")
    if has_roots and raw_roots is not None:
        return _validate_list(raw_roots, "roots")
    field_name = "extraRoots" if has_extra else "roots"
    return _validate_list(params.get(field_name), field_name)


_RESPONSE_ITEM_TYPES = frozenset({
    "message",
    "function_call",
    "function_call_output",
    "custom_tool_call",
    "custom_tool_call_output",
    "reasoning",
})


def _extract_response_item_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if isinstance(block, str):
                parts.append(block)
            elif isinstance(block, Mapping):
                btype = str(block.get("type") or "").strip().lower()
                if btype in {"input_text", "output_text", "text", "summary_text"} or "text" in block:
                    text = block.get("text")
                    if isinstance(text, str):
                        parts.append(text)
        return "\n".join(parts)
    if content is None:
        return ""
    return str(content)


def _supplied_history_preview(history: list[Mapping[str, Any]]) -> str:
    """thread_processor.rs::preview_from_rollout_items, protocol.rs::user_message_preview."""
    for item in history:
        if item.get("type") != "message" or item.get("role") != "user":
            continue
        parts = item["content"]
        text = "".join(part["text"] for part in parts if part["type"] == "input_text")
        preview = text.split("## My request for Codex:", 1)[-1].strip()
        if preview:
            return preview
        if any(part["type"] == "input_image" for part in parts):
            return "[Image]"
        if any(part["type"] == "input_audio" for part in parts):
            return "[Audio]"
    return ""


def _decode_resume_history_items(raw_history: list[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Project supplied ResponseItems into the private model history, preserving wire content."""
    decoded: list[dict[str, Any]] = []
    for raw in raw_history:
        item = copy.deepcopy(dict(raw))
        raw_type = item["type"]
        if not isinstance(raw_type, str) or raw_type not in _RESPONSE_ITEM_TYPES:
            # ResponseItem::Other cannot become a user message by default.
            continue

        if raw_type == "message":
            role = str(item.get("role") or "user").strip().lower()
            if role not in {"system", "developer", "user", "assistant", "tool"}:
                role = "user"
            raw_meta = item.get("metadata")
            meta_map = raw_meta if isinstance(raw_meta, Mapping) else {}
            is_client_authored = bool(
                item.get("client_authored") is True
                or item.get("clientAuthored") is True
                or meta_map.get("client_authored") is True
                or meta_map.get("clientAuthored") is True
            )
            msg: dict[str, Any] = {
                "role": role,
                "content": _extract_response_item_text(item.get("content")),
            }
            if role == "user":
                msg["is_user_input"] = True
            if role == "developer":
                msg["content_kind"] = "client_injected"
            if role in ("user", "developer"):
                # This is replay of a ResponseItem, with no new admission.
                # A scalar projection loses file references and part ordering.
                msg["input_origin"] = "supplied_history"
                msg["provider_items"] = [{key: item[key] for key in (
                    "type", "id", "role", "content", "phase", "status", "encrypted_content",
                    "internal_chat_message_metadata_passthrough",
                ) if key in item}]
            if is_client_authored:
                msg["client_authored"] = True
                if role == "developer":
                    msg["content_metadata"] = {"client_authored": True}
            phase = str(item.get("phase") or "").strip()
            if phase:
                msg["phase"] = phase
            if role == "assistant":
                wire_item = copy.deepcopy(item)
                wire_item.pop("metadata", None)
                msg["provider_items"] = [wire_item]
            decoded.append(msg)
            continue

        if raw_type in {"function_call", "custom_tool_call"}:
            call_id = str(item.get("call_id") or item.get("id") or "").strip() or f"call_{uuid.uuid4().hex[:12]}"
            name = str(item.get("name") or "").strip() or "tool"
            raw_args = item.get("arguments") if raw_type == "function_call" else item.get("input")
            parsed_args: dict[str, Any]
            if isinstance(raw_args, Mapping):
                parsed_args = dict(raw_args)
            elif isinstance(raw_args, str):
                try:
                    loaded = json.loads(raw_args)
                    parsed_args = dict(loaded) if isinstance(loaded, Mapping) else {"input": raw_args}
                except (ValueError, TypeError):
                    parsed_args = {"input": raw_args}
            elif raw_args is None:
                parsed_args = {}
            else:
                parsed_args = {"input": raw_args}
            tool_call = {"id": call_id, "name": name, "arguments": parsed_args}
            if decoded and decoded[-1].get("role") == "assistant":
                decoded[-1].setdefault("tool_calls", []).append(tool_call)
                decoded[-1].setdefault("provider_items", []).append(item)
            else:
                decoded.append({
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [tool_call],
                    "provider_items": [item],
                })
            continue

        if raw_type in {"function_call_output", "custom_tool_call_output"}:
            call_id = str(item.get("call_id") or "").strip()
            raw_meta = item.get("metadata")
            meta_map = raw_meta if isinstance(raw_meta, Mapping) else {}
            is_client_authored = bool(
                item.get("client_authored") is True
                or item.get("clientAuthored") is True
                or item.get("retain") is True
                or meta_map.get("client_authored") is True
                or meta_map.get("clientAuthored") is True
            )
            raw_output = item.get("output")
            output_text = (
                _extract_response_item_text(raw_output)
                if isinstance(raw_output, (str, list))
                else json.dumps(raw_output, ensure_ascii=False)
                if raw_output is not None
                else ""
            )
            tool_msg: dict[str, Any] = {
                "role": "tool",
                "tool_call_id": call_id or None,
                "content": output_text,
            }
            if item.get("name"):
                tool_msg["name"] = str(item["name"])
            if isinstance(raw_output, (str, list)):
                tool_msg["native_tool_output"] = raw_output
            if isinstance(item.get("id"), str) and item["id"]:
                tool_msg["content_metadata"] = {"model_item_id": item["id"]}
            if is_client_authored:
                tool_msg["client_authored"] = True
            if is_client_authored or (not call_id and item.get("name")):
                wire_item = copy.deepcopy(item)
                wire_item.pop("metadata", None)
                tool_msg["provider_items"] = [wire_item]
            decoded.append(tool_msg)
            continue

        if raw_type == "reasoning":
            if decoded and decoded[-1].get("role") == "assistant" and not decoded[-1].get("tool_calls"):
                decoded[-1].setdefault("provider_items", []).append(item)
            else:
                decoded.append({
                    "role": "assistant",
                    "content": "",
                    "provider_items": [item],
                })
            continue
    return decoded


class AppServerService(AppServerExtendedHandlersMixin):
    """Implements Codex app-server v2 JSON-RPC methods over MiniCode's native backend."""

    def __init__(
        self,
        *,
        repository: ConversationRepository | None = None,
        mcp_manager: Any | None = None,
        runtime_skill_roots: RuntimeSkillRoots | None = None,
        default_workspace: Path | None = None,
        llm_factory: Callable[[Any], Any] | None = None,
        model_runtime: Any | None = None,
        drain_timeout: float = CANCELLATION_DRAIN_TIMEOUT_SECONDS,
        mcp_apps: Any | None = None,
        on_plugin_changed: Callable[[], Any] | None = None,
        on_mcp_reload: Callable[[], Any] | None = None,
        background_manager: Any | None = None,
        cloud_skills_snapshot: Path | str | None = None,
        cloud_skill_provider: Any | None = None,
        project_store: Any | None = None,
        time_provider: Any | None = None,
        remote_control_handle: Any | None = None,
    ) -> None:
        self.repository = repository or ConversationRepository()
        self.mcp_manager = mcp_manager
        if self.mcp_manager is not None and getattr(self.mcp_manager, "_elicitation_handler", None) is None:
            self.mcp_manager._elicitation_handler = self._handle_mcp_elicitation
        self.runtime_skill_roots = runtime_skill_roots
        self.default_workspace = (default_workspace or Path.cwd()).resolve()
        self.llm_factory = llm_factory
        self.model_runtime = model_runtime
        self._model_list_runtimes: dict[Path, tuple[dict[str, Any], ModelRuntime]] = {}
        self._model_list_runtime_lock = asyncio.Lock()
        self._drain_timeout = max(0.05, float(drain_timeout))
        self._mcp_apps = mcp_apps
        self._on_plugin_changed = on_plugin_changed
        self._on_mcp_reload = on_mcp_reload
        if cloud_skill_provider is not None:
            self.cloud_skill_provider: Any | None = cloud_skill_provider
        elif cloud_skills_snapshot is not None:
            from backend.skills.cloud_catalog import FrozenCloudSkillProvider

            self.cloud_skill_provider = FrozenCloudSkillProvider.from_file(cloud_skills_snapshot)
        else:
            self.cloud_skill_provider = None
        self._thread_cloud_skill_states: dict[str, Any] = {}
        self._thread_skill_aliases: dict[str, Any] = {}
        self._thread_persistence_locks: dict[str, asyncio.Lock] = {}
        self._thread_suspend_locks: dict[str, asyncio.Lock] = {}
        if background_manager is None:
            self._background_manager = BackgroundCommandManager(
                session_id=f"app-server-{uuid.uuid4().hex[:8]}",
            )
            self._owns_background_manager = True
        else:
            self._background_manager = background_manager
            self._owns_background_manager = False
        add_listener = getattr(self._background_manager, "add_completion_listener", None)
        if callable(add_listener):
            add_listener(self._on_background_command_completed)
        self._command_executions: dict[str, dict[str, Any]] = {}
        self._command_finalize_locks: dict[str, asyncio.Lock] = {}
        self._active_turns: dict[tuple[str, str], ActiveTurn] = {}
        # Per-thread terminal turn tracking & pending interrupt waiters
        # (codex-rs thread_state.rs:128-131, 258-262; turn_processor.rs:1478-1522).
        self._last_terminal_turn_id: dict[str, str] = {}
        self._pending_interrupts: dict[str, list[tuple[str, asyncio.Future[None]]]] = {}
        # Loaded thread ID -> delay captured by its listener, in seconds.
        self._loaded_threads: dict[str, int] = {}
        self._idle_unloads: dict[str, asyncio.Task[None]] = {}
        self._session_end_fired: set[str] = set()
        self._extra_skill_roots: list[str] = []
        self._owns_skill_roots = False
        self._fs_watches = FsWatchManager()
        self._active_search_streams: dict[str, asyncio.Event] = {}
        self._fuzzy_sessions: dict[tuple[int, str], dict[str, Any]] = {}
        self._exec_processes: dict[tuple[int, str], dict[str, Any]] = {}
        self._spawned_processes: dict[str, dict[str, Any]] = {}
        self._spawned_tasks: set[asyncio.Task[Any]] = set()
        self._import_tasks: set[asyncio.Task[Any]] = set()
        self._sessions: set[JsonRpcSession] = set()
        self._thread_subscribers: dict[str, set[JsonRpcSession]] = {}
        self._thread_status_cache: dict[str, dict[str, Any]] = {}
        self._thread_multi_agent_versions: dict[str, str] = {}
        self._thread_agent_statuses: dict[str, Any] = {}
        self._shared_ws_queues: dict[Path, Any] = {}
        self._queued_messages: dict[str, list[dict[str, Any]]] = self._load_persisted_queues()
        self._post_turn_dispatch_tasks: dict[str, asyncio.Task[Any]] = {}
        self._elicitation_counts: dict[str, int] = {}
        self._pending_mcp_elicitations: dict[tuple[str, str], dict[str, Any]] = {}
        self._realtime_sessions: dict[str, dict[str, Any]] = {}
        self._environments: dict[str, dict[str, Any]] = {}
        self._import_histories: list[dict[str, Any]] = []
        self._project_store_cache: Any | None = project_store
        self.time_provider: Any | None = time_provider
        self._remote_control_handle = remote_control_handle
        self._request_serialization_queues = RequestSerializationQueues()
        self._outgoing = OutgoingMessageQueue()
        self._draining: bool = False
        self._explicit_gateway_oauth: bool = False
        self._default_originator: str = ""
        from backend.mcp.event_stream import ACTIVATION_TIMEOUT_SECONDS, McpEventStreamManager

        self._mcp_event_stream_manager = McpEventStreamManager()
        self._mcp_event_stream_dispatcher_task: asyncio.Task[None] | None = None
        self._mcp_event_stream_activation_timeout: float = ACTIVATION_TIMEOUT_SECONDS
        self._mcp_event_streams: dict[str, dict[str, Any]] = {}
        self._sample_tasks: dict[str, asyncio.Task[Any]] = {}
        self._skills_list_cache: dict[str, dict[str, Any]] = {}
        self._thread_runtimes: dict[tuple[str, str], Any] = {}
        self._environment_manager: Any | None = None
        self._environment_manager_lease: Any | None = None
        self._started_monotonic = time.monotonic()
        if self.mcp_manager is not None:
            for reg_name, cb in (
                ("add_status_listener", self._on_mcp_status_changed),
                ("add_progress_listener", self._on_mcp_tool_progress),
                ("add_server_notification_listener", self._on_mcp_server_notification),
            ):
                register = getattr(self.mcp_manager, reg_name, None)
                if callable(register):
                    register(cb)

    async def _on_mcp_status_changed(self, server_name: str, status: Any) -> None:
        raw_status = str(getattr(status, "value", status) or "").strip().lower()
        status_map = {
            "starting": "starting",
            "reconnecting": "starting",
            "connected": "ready",
            "error": "failed",
            "offline": "cancelled",
        }
        v2_status = status_map.get(raw_status)
        if not v2_status:
            return
        err_msg: str | None = None
        failure_reason: str | None = None
        if v2_status == "failed" and self.mcp_manager is not None:
            state = getattr(self.mcp_manager, "_servers", {}).get(server_name)
            if state is not None:
                raw_err = str(getattr(state, "last_error", "") or "").strip()
                err_msg = raw_err or None
                raw_phase = str(getattr(state, "failure_phase", "") or "").strip()
                failure_reason = raw_phase or None
        await self._broadcast_notification(
            "mcpServer/startupStatus/updated",
            {
                "threadId": None,
                "name": server_name,
                "status": v2_status,
                "error": err_msg,
                "failureReason": failure_reason,
            },
        )
        if v2_status in {"failed", "cancelled"}:
            await self._mcp_event_stream_manager.cancel_server(server_name)
            for sid in [k for k, v in list(self._mcp_event_streams.items()) if v.get("server") == server_name]:
                self._mcp_event_streams.pop(sid, None)

    async def _on_mcp_tool_progress(self, _server_name: str, payload: dict[str, Any]) -> None:
        message = str(payload.get("message") or "").strip()
        if not message:
            return
        thread_id = str(payload.get("conversation_id") or "").strip()
        turn_id = str(payload.get("turn_id") or "").strip()
        item_id = str(payload.get("tool_call_id") or payload.get("progressToken") or "").strip()
        if not thread_id:
            # Never cross-route unattributed progress across concurrent turns;
            # only resolve unambiguously when a single active turn exists.
            active_items = list(self._active_turns.items())
            if len(active_items) != 1:
                return
            (active_tid, active_turn_id), _active = active_items[0]
            thread_id = active_tid
            turn_id = turn_id or active_turn_id
        if not thread_id:
            return
        await self._notify_thread_subscribers(
            thread_id,
            "item/mcpToolCall/progress",
            {
                "threadId": thread_id,
                "turnId": turn_id,
                "itemId": item_id,
                "message": message,
            },
        )

    def _ensure_mcp_event_stream_dispatcher(self) -> None:
        if self._mcp_event_stream_dispatcher_task is not None and not self._mcp_event_stream_dispatcher_task.done():
            return
        self._mcp_event_stream_dispatcher_task = asyncio.create_task(
            self._run_mcp_event_stream_dispatcher(),
            name="app-server-mcp-event-stream-dispatcher",
        )

    async def _run_mcp_event_stream_dispatcher(self) -> None:
        from backend.mcp.event_stream import (
            EVENT_TERMINATED_NOTIFICATION,
            McpEventStreamEndedUpdate,
            McpEventStreamNotificationUpdate,
        )

        queue = self._mcp_event_stream_manager.updates
        while True:
            try:
                update = await queue.get()
            except asyncio.CancelledError:
                break
            if isinstance(update, McpEventStreamNotificationUpdate):
                entry = self._mcp_event_streams.get(update.subscription_id)
                target_session = entry.get("_session") if isinstance(entry, Mapping) else None
                payload = {
                    "subscriptionId": update.subscription_id,
                    "notification": {
                        "method": update.notification.method,
                        "params": copy.deepcopy(update.notification.params),
                    },
                }
                if update.notification.method == EVENT_TERMINATED_NOTIFICATION and isinstance(entry, dict):
                    entry["_terminated_sent"] = True
                if update.thread_id:
                    await self._notify_thread_subscribers(
                        update.thread_id,
                        "mcpServer/event/stream/notification",
                        payload,
                        trigger_session=target_session,
                    )
                elif target_session is not None:
                    try:
                        await target_session.notify("mcpServer/event/stream/notification", payload)
                    except Exception:
                        pass
            elif isinstance(update, McpEventStreamEndedUpdate):
                entry = self._mcp_event_streams.pop(update.subscription_id, None)
                if isinstance(entry, Mapping) and entry.get("_active") and not entry.get("_terminated_sent"):
                    target_session = entry.get("_session")
                    terminated_payload = {
                        "subscriptionId": update.subscription_id,
                        "notification": {
                            "method": EVENT_TERMINATED_NOTIFICATION,
                            "params": {},
                        },
                    }
                    if update.thread_id:
                        await self._notify_thread_subscribers(
                            update.thread_id,
                            "mcpServer/event/stream/notification",
                            terminated_payload,
                            trigger_session=target_session,
                        )
                    elif target_session is not None:
                        try:
                            await target_session.notify(
                                "mcpServer/event/stream/notification",
                                terminated_payload,
                            )
                        except Exception:
                            pass

    async def _on_mcp_server_notification(
        self,
        server_name: str,
        method: str,
        params: dict[str, Any],
    ) -> None:
        self._mcp_event_stream_manager.dispatch_server_notification(server_name, method, params)

    def begin_drain(self) -> None:
        """Enter server draining state; new thread/turn admissions return serverShuttingDown."""
        self._draining = True

    @property
    def is_draining(self) -> bool:
        return self._draining

    def _ensure_not_draining(self) -> None:
        if self._draining:
            raise server_draining_error()

    async def request_current_time(
        self,
        thread_id: str,
        *,
        timeout: float = 10.0,
        fallback_session: JsonRpcSession | None = None,
        cancel_event: asyncio.Event | None = None,
    ) -> datetime:
        """Issue bidirectional Codex `ServerRequest::CurrentTimeRead` (`"currentTime/read"`)."""
        subscribers = list(self._thread_subscribers.get(thread_id, ()))
        if not subscribers and fallback_session is not None:
            subscribers = [fallback_session]
        # Codex parity (`current_time.rs:142-151`): external clocks are not interchangeable.
        if len(subscribers) != 1:
            raise RuntimeError(
                f"expected exactly one client subscribed to the thread, found {len(subscribers)}"
            )
        target_session = subscribers[0]
        req_id = (
            target_session.next_request_id()
            if hasattr(target_session, "next_request_id")
            else f"srv_time_{uuid.uuid4().hex[:8]}"
        )
        req_task = asyncio.create_task(
            target_session.send_request(
                "currentTime/read",
                {"threadId": thread_id},
                timeout=timeout,
                request_id=req_id,
            )
        )
        cancel_task = (
            asyncio.create_task(cancel_event.wait())
            if cancel_event is not None
            else None
        )
        try:
            if cancel_task is None:
                result = await req_task
            else:
                done, _ = await asyncio.wait(
                    {req_task, cancel_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if req_task in done:
                    result = req_task.result()
                else:
                    req_task.cancel()
                    await asyncio.gather(req_task, return_exceptions=True)
                    raise RuntimeError("current-time request was canceled")
        finally:
            if cancel_task is not None and not cancel_task.done():
                cancel_task.cancel()
                await asyncio.gather(cancel_task, return_exceptions=True)
            try:
                await target_session.notify(
                    "serverRequest/resolved",
                    {"threadId": thread_id, "requestId": req_id},
                )
            except Exception:
                pass

        if not isinstance(result, Mapping):
            raise ValueError("invalid current-time response: expected JSON object")
        raw_ts = result.get("currentTimeAt")
        if isinstance(raw_ts, bool) or not isinstance(raw_ts, int):
            raise ValueError("invalid current-time response: currentTimeAt must be an integer Unix timestamp")
        try:
            return datetime.fromtimestamp(raw_ts, tz=timezone.utc)
        except (OSError, OverflowError, ValueError) as exc:
            raise ValueError("current-time response is outside the supported range") from exc

    def make_app_server_time_provider(
        self,
        *,
        fallback_session: JsonRpcSession | None = None,
        cancel_event: asyncio.Event | None = None,
        timeout: float = 10.0,
        poll_interval: float = 1.0,
    ) -> Any:
        """Create a Codex `AppServerTimeProvider` backed by `currentTime/read`."""
        service = self

        class _AppServerTimeProvider:
            async def current_time(self, thread_id: str) -> datetime:
                return await service.request_current_time(
                    thread_id,
                    timeout=timeout,
                    fallback_session=fallback_session,
                    cancel_event=cancel_event,
                )

            async def sleep(self, thread_id: str, duration_seconds: float) -> None:
                from datetime import timedelta

                started_at = await self.current_time(thread_id)
                wake_at = started_at + timedelta(seconds=float(duration_seconds))
                while True:
                    if cancel_event is not None and cancel_event.is_set():
                        return
                    await asyncio.sleep(max(0.01, float(poll_interval)))
                    if await self.current_time(thread_id) >= wake_at:
                        return

        return _AppServerTimeProvider()

    async def resolve_abandoned_elicitation(
        self,
        server_name: str,
        request_id: str | int,
        *,
        thread_id: str = "",
        reason: str = "abandoned",
    ) -> bool:
        """Dismiss an unresolved MCP elicitation popup when upstream abandons it."""
        key = (str(server_name or "").strip() or "mcp", str(request_id))
        entry = self._pending_mcp_elicitations.pop(key, None)
        if entry is None:
            return False
        req_task = entry.get("req_task")
        if isinstance(req_task, asyncio.Task) and not req_task.done():
            req_task.cancel()
        if entry.get("resolved"):
            return True
        entry["resolved"] = True
        session = entry.get("session")
        rpc_id = entry.get("rpc_request_id")
        target_tid = str(entry.get("thread_id") or thread_id or "")
        if session is not None and rpc_id is not None:
            await self._notify_mcp_elicitation_resolved(session, target_tid, rpc_id)
        return True

    @staticmethod
    async def _notify_mcp_elicitation_resolved(
        session: JsonRpcSession,
        thread_id: str,
        rpc_request_id: str | int,
    ) -> None:
        """Best-effort shielded `serverRequest/resolved` notify without swallowing cancellation."""
        notify_task = asyncio.ensure_future(
            session.notify(
                "serverRequest/resolved",
                {"threadId": thread_id, "requestId": rpc_request_id},
            )
        )

        def _consume_notify_error(done: asyncio.Task[Any]) -> None:
            if done.cancelled():
                return
            exc = done.exception()
            if exc is not None:
                logger.debug(
                    "Failed to emit serverRequest/resolved for MCP elicitation %s: %s",
                    rpc_request_id,
                    exc,
                )

        notify_task.add_done_callback(_consume_notify_error)
        try:
            await asyncio.shield(notify_task)
        except Exception:
            logger.debug(
                "Failed to emit serverRequest/resolved for MCP elicitation %s",
                rpc_request_id,
                exc_info=True,
            )

    async def _handle_mcp_elicitation(self, params: dict[str, Any]) -> dict[str, Any]:
        """Bridge MCP server `elicitation/create` requests to Codex `mcpServer/elicitation/request`."""
        server_name = str(params.get("_mcp_server_name") or params.get("serverName") or "").strip() or "mcp"
        thread_id = str(params.get("conversation_id") or params.get("thread_id") or params.get("threadId") or "").strip()
        turn_id: str | None = str(params.get("turn_id") or params.get("turnId") or "").strip() or None
        target_session: JsonRpcSession | None = None
        matched_active: ActiveTurn | None = None
        if thread_id:
            for (active_tid, active_turn_id), active in list(self._active_turns.items()):
                if active_tid == thread_id:
                    if turn_id is None or turn_id == active_turn_id:
                        matched_active = active
                    if turn_id is None:
                        turn_id = active_turn_id
                    if active.session is not None:
                        target_session = active.session
                    break
            if target_session is None:
                subscribers = self._thread_subscribers.get(thread_id) or set()
                for sub in subscribers:
                    target_session = sub
                    break
        if target_session is None:
            for (active_tid, active_turn_id), active in list(self._active_turns.items()):
                if active.session is not None:
                    target_session = active.session
                    matched_active = matched_active or active
                    if not thread_id:
                        thread_id = active_tid
                    if turn_id is None:
                        turn_id = active_turn_id
                    break
        if target_session is None and self._sessions:
            target_session = next(iter(self._sessions))
        if target_session is None:
            return {"action": "cancel", "abandoned": True, "error": "MCP elicitation has no active app-server client session"}

        server_cancel_event = params.get("_mcp_server_cancel_event")
        cancel_reason_getter = params.get("_mcp_server_cancel_reason_getter")
        if isinstance(server_cancel_event, asyncio.Event) and server_cancel_event.is_set():
            cancel_reason = (
                str(cancel_reason_getter() or "") if callable(cancel_reason_getter) else ""
            ) or "mcp_elicitation_server_cancelled"
            return {"action": "cancel", "abandoned": True, "reason": cancel_reason}
        if matched_active is not None and matched_active.cancel_event.is_set():
            return {"action": "cancel", "abandoned": True, "reason": "mcp_elicitation_owner_cancelled"}

        mode = str(params.get("mode") or "form").strip() or "form"
        message = str(params.get("message") or params.get("prompt") or "")
        meta = params.get("_meta") if isinstance(params.get("_meta"), Mapping) else None
        req_payload: dict[str, Any] = {
            "threadId": thread_id,
            "turnId": turn_id,
            "serverName": server_name,
            "mode": mode,
            "message": message,
        }
        if meta is not None:
            req_payload["_meta"] = copy.deepcopy(dict(meta))
        if mode == "url":
            req_payload["url"] = str(params.get("url") or "")
            req_payload["elicitationId"] = str(
                params.get("elicitationId") or params.get("elicitation_id") or f"elicit_{uuid.uuid4().hex}"
            )
        else:
            raw_schema = params.get("requestedSchema")
            if raw_schema is None:
                raw_schema = params.get("schema")
            if not isinstance(raw_schema, Mapping):
                raw_schema = {"type": "object", "properties": {}}
            from backend.mcp.elicitation import ElicitationFormSchema
            from pydantic import ValidationError

            computer_use_approval = (
                mode == "form"
                and isinstance(meta, Mapping)
                and meta.get("codex_approval_kind") == "mcp_tool_call"
                and meta.get("connector_id") == "computer-use"
            )
            if not computer_use_approval and mode == "form":
                try:
                    validated = ElicitationFormSchema.model_validate(dict(raw_schema)).model_dump(
                        by_alias=True, exclude_none=True
                    )
                except ValidationError:
                    return {"action": "cancel", "abandoned": True, "error": f"Invalid MCP elicitation form schema from {server_name}"}
                req_payload["requestedSchema"] = validated
            else:
                req_payload["requestedSchema"] = copy.deepcopy(dict(raw_schema))

        next_req_id = getattr(target_session, "next_request_id", None)
        if callable(next_req_id):
            rpc_request_id = next_req_id()
            coro = target_session.send_request(
                "mcpServer/elicitation/request",
                req_payload,
                request_id=rpc_request_id,
            )
        else:
            rpc_request_id = f"elicit_{uuid.uuid4().hex[:12]}"
            coro = target_session.send_request("mcpServer/elicitation/request", req_payload)

        mcp_request_id = str(
            params.get("_mcp_request_id")
            or params.get("elicitationId")
            or params.get("elicitation_id")
            or rpc_request_id
        )
        pending_key = (server_name, mcp_request_id)
        req_task = asyncio.create_task(coro)
        entry: dict[str, Any] = {
            "thread_id": thread_id,
            "rpc_request_id": rpc_request_id,
            "session": target_session,
            "req_task": req_task,
            "resolved": False,
        }
        self._pending_mcp_elicitations[pending_key] = entry
        waiters: set[asyncio.Task[Any]] = set()
        server_cancel_task = (
            asyncio.create_task(server_cancel_event.wait())
            if isinstance(server_cancel_event, asyncio.Event)
            else None
        )
        turn_cancel_task = (
            asyncio.create_task(matched_active.cancel_event.wait())
            if matched_active is not None
            else None
        )
        for wt in (server_cancel_task, turn_cancel_task):
            if wt is not None:
                waiters.add(wt)
        response: Any = None
        try:
            if waiters:
                done, _ = await asyncio.wait(
                    {req_task, *waiters},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if req_task not in done:
                    req_task.cancel()
                    await asyncio.gather(req_task, return_exceptions=True)
                    reason = "mcp_elicitation_owner_cancelled"
                    if server_cancel_task is not None and server_cancel_task in done:
                        reason = (
                            str(cancel_reason_getter() or "") if callable(cancel_reason_getter) else ""
                        ) or "mcp_elicitation_server_cancelled"
                    return {"action": "cancel", "abandoned": True, "reason": reason}
            response = await req_task
        except asyncio.CancelledError:
            if not req_task.done():
                req_task.cancel()
                await asyncio.gather(req_task, return_exceptions=True)
            raise
        except Exception as exc:
            return {"action": "cancel", "abandoned": True, "reason": "mcp_elicitation_failed", "error": str(exc)}
        finally:
            for wt in waiters:
                if not wt.done():
                    wt.cancel()
            if waiters:
                await asyncio.gather(*waiters, return_exceptions=True)
            if self._pending_mcp_elicitations.get(pending_key) is entry:
                self._pending_mcp_elicitations.pop(pending_key, None)
            if not entry["resolved"]:
                entry["resolved"] = True
                await self._notify_mcp_elicitation_resolved(target_session, thread_id, rpc_request_id)
        if not isinstance(response, Mapping):
            return {"action": "cancel", "abandoned": True, "reason": "mcp_elicitation_invalid_response"}
        action = str(response.get("action") or "cancel").strip().lower()
        if action not in {"accept", "decline", "cancel"}:
            action = "cancel"
        result: dict[str, Any] = {"action": action}
        if action == "accept" and mode != "url" and "content" in response and response.get("content") is not None:
            result["content"] = copy.deepcopy(response["content"])
        if isinstance(response.get("_meta"), Mapping):
            result["_meta"] = copy.deepcopy(dict(response["_meta"]))
        return result

    def get_or_create_thread_cloud_skill_state(
        self,
        thread_id: str,
        *,
        cloud_skill_enabled: bool = True,
        has_local_environment: bool = False,
    ) -> tuple[Any | None, Any | None]:
        """Return thread-scoped ``(CloudSkillState, SkillCatalogAliases)``."""
        if self.cloud_skill_provider is None:
            return None, None
        from backend.skills.cloud_catalog import CloudSkillState, SkillCatalogAliases

        state = self._thread_cloud_skill_states.get(thread_id)
        if state is None:
            state = CloudSkillState(
                self.cloud_skill_provider,
                cloud_skill_enabled=cloud_skill_enabled,
                has_local_environment=has_local_environment,
            )
            self._thread_cloud_skill_states[thread_id] = state
        else:
            state.set_cloud_skill_enabled(cloud_skill_enabled)
        aliases = self._thread_skill_aliases.get(thread_id)
        if aliases is None:
            aliases = SkillCatalogAliases()
            self._thread_skill_aliases[thread_id] = aliases
        return state, aliases

    def get_selected_plugin_snapshot(
        self,
        thread_id: str,
        *,
        workspace_root: Path | None = None,
        config_stack: Any | None = None,
    ) -> Any:
        """Build the current ``SelectedPluginSnapshot`` for cloud/executor skill filtering."""
        from backend.plugins.manager import PluginManager
        from backend.skills.cloud_catalog import SelectedPluginInfo, SelectedPluginSnapshot

        resolved_workspace = workspace_root if workspace_root is not None else self.default_workspace
        manager = PluginManager(
            workspace_root=resolved_workspace,
            config_stack=config_stack,
        )
        snap = manager.snapshot(force_refresh=False)
        selected: list[SelectedPluginInfo] = []
        disabled_ids: set[str] = set()
        seen: set[tuple[str, str | None]] = set()

        plugins_globally_enabled = snap.get("plugins_enabled") is not False
        env_ids: list[str] = ["local"]
        try:
            store_id = self.repository.store_instance_id()
        except Exception:
            store_id = ""
        rt = self._thread_runtimes.get((store_id, thread_id)) if store_id else None
        thread_envs = getattr(rt, "thread_environments", None) if rt is not None else None
        if thread_envs is not None:
            for sel in thread_envs.selections():
                eid = str(getattr(sel, "environment_id", "") or "").strip()
                if eid and eid not in env_ids:
                    env_ids.append(eid)

        for item in snap.plugins:
            pid = str(item.get("id") or item.get("name") or "").strip()
            rpid = str(item.get("remote_plugin_id") or item.get("remotePluginId") or "").strip()
            enabled = plugins_globally_enabled and bool(item.get("enabled"))
            if not enabled:
                if pid:
                    disabled_ids.add(pid)
                if rpid:
                    disabled_ids.add(rpid)
                continue
            if pid:
                for eid in env_ids:
                    exec_root_id = f"{eid}:{pid}"
                    if (pid, exec_root_id) not in seen:
                        seen.add((pid, exec_root_id))
                        selected.append(SelectedPluginInfo(plugin_id=pid, selected_root_id=exec_root_id))
                if (pid, None) not in seen:
                    seen.add((pid, None))
                    selected.append(SelectedPluginInfo(plugin_id=pid, selected_root_id=None))
            if rpid and (rpid, None) not in seen:
                seen.add((rpid, None))
                selected.append(SelectedPluginInfo(plugin_id=rpid, selected_root_id=None))

        if config_stack is not None:
            requirements = getattr(config_stack, "requirements", None)
            req_enabled = getattr(requirements, "enabled_plugins", None)
            if isinstance(req_enabled, Mapping):
                for raw_pid, raw_flag in req_enabled.items():
                    clean_pid = str(raw_pid or "").strip()
                    if clean_pid and raw_flag is False:
                        disabled_ids.add(clean_pid)

        return SelectedPluginSnapshot(
            plugins=tuple(selected),
            disabled_plugin_ids=frozenset(disabled_ids),
        )

    def _on_environment_connection_change(self, environment_id: str, connected: bool) -> None:
        """Broadcast `thread/environment/{connected,disconnected}` for loaded threads on that environment."""
        method_name = (
            "thread/environment/connected"
            if connected
            else "thread/environment/disconnected"
        )
        target_threads: set[str] = set()
        for tid in list(self._loaded_threads):
            try:
                rec = self.repository.get_conversation_summary(tid)
            except Exception:
                rec = None
            rec_env = str(getattr(rec, "environment_id", "") or "").strip() if rec is not None else ""
            if rec_env == environment_id or (not rec_env and environment_id == "local"):
                target_threads.add(tid)
        for (_sid, tid), rt in list(self._thread_runtimes.items()):
            rt_env = str(getattr(rt, "environment_id", "") or "").strip()
            if rt_env == environment_id:
                target_threads.add(tid)
        if not target_threads:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        for tid in sorted(target_threads):
            loop.create_task(
                self._notify_thread_subscribers(
                    tid,
                    method_name,
                    {"threadId": tid, "environmentId": environment_id},
                )
            )

    def environment_manager(self) -> Any:
        if self._environment_manager is None:
            from backend.agent.environment_selection import EnvironmentManagerLease
            from backend.config import STATE_ROOT
            from backend.environments.manager import EnvironmentManager
            from backend.workspace.executor_local import LocalExecutionEnvironmentBackend

            manager = EnvironmentManager(
                STATE_ROOT,
                local_backend=LocalExecutionEnvironmentBackend(),
                on_connection_change=self._on_environment_connection_change,
            )
            self._environment_manager = manager
            self._environment_manager_lease = EnvironmentManagerLease.own(manager)
        return self._environment_manager

    def thread_runtime(self, store_id: str, thread_id: str) -> Any:
        key = (store_id, thread_id)
        existing = self._thread_runtimes.get(key)
        if existing is not None:
            return existing
        from backend.ws.execution_context import ConversationThreadRuntime

        created = ConversationThreadRuntime(store_identity=store_id, conversation_id=thread_id)
        self._thread_runtimes[key] = created
        return created

    def _sync_thread_goal_wall_clock(self, thread_id: str, goal: Mapping[str, Any] | None) -> None:
        try:
            store_id = self.repository.store_instance_id()
        except Exception:
            return
        rt = self._thread_runtimes.get((store_id, thread_id))
        if rt is None:
            return
        wall_clock = getattr(rt, "goal_wall_clock", None)
        if wall_clock is None:
            return
        if goal:
            wall_clock.restore(goal)
        else:
            wall_clock.clear_active(wall_clock.goal_id)

    def _invalidate_skills_cache(self) -> None:
        self._skills_list_cache.clear()

    def resolve_command_execution_id(self, thread_id: str, process_id: Any) -> str | None:
        """Resolve the public unified-exec session id within its owning thread."""
        manager = self._background_manager
        resolver = getattr(manager, "resolve_command_id", None)
        if callable(resolver):
            resolved = resolver(process_id, conversation_id=thread_id)
            return str(resolved).strip() if resolved else None
        candidate = str(process_id or "").strip()
        getter = getattr(manager, "get_status", None)
        if candidate and callable(getter) and getter(candidate, conversation_id=thread_id) is not None:
            return candidate
        return None

    def command_execution_process_id(self, command_id: str, *, thread_id: str, bg_cmd: Any = None) -> str:
        """Keep manager command ids private; the wire uses the tool's numeric session id."""
        if bg_cmd is None:
            getter = getattr(self._background_manager, "get_status", None)
            if callable(getter):
                bg_cmd = getter(command_id, conversation_id=thread_id)
        session_id = getattr(bg_cmd, "unified_session_id", None)
        if isinstance(session_id, int) and not isinstance(session_id, bool) and session_id > 0:
            return str(session_id)
        tracked = self.get_tracked_command_execution(thread_id, command_id)
        return str((tracked or {}).get("process_id") or command_id)

    def register_command_execution(
        self,
        *,
        command_id: str,
        thread_id: str,
        turn_id: str,
        assistant_msg_id: str,
        item_id: str,
        tool_name: str,
        args: Mapping[str, Any],
        call_record: dict[str, Any],
        last_output: str = "",
        trigger_session: JsonRpcSession | None = None,
    ) -> None:
        cid = str(command_id or "").strip()
        if not cid:
            return
        self._command_executions[cid] = {
            "command_id": cid,
            "process_id": self.command_execution_process_id(cid, thread_id=thread_id),
            "started_at_ms": call_record.get("startedAtMs"),
            "thread_id": str(thread_id or "").strip(),
            "turn_id": str(turn_id or "").strip(),
            "assistant_msg_id": str(assistant_msg_id or "").strip(),
            "item_id": str(item_id or "").strip(),
            "tool_name": str(tool_name or "run_command").strip() or "run_command",
            "args": copy.deepcopy(dict(args)) if isinstance(args, Mapping) else {},
            "call_record": call_record,
            "last_output": str(last_output or ""),
            "trigger_session": trigger_session,
            "finalized": False,
        }

    def get_tracked_command_execution(self, thread_id: str, command_id: str) -> dict[str, Any] | None:
        cid = str(command_id or "").strip()
        tid = str(thread_id or "").strip()
        if not cid or not tid:
            return None
        tracked = self._command_executions.get(cid)
        if tracked is None or tracked.get("thread_id") != tid:
            return None
        return tracked

    def _read_background_command_output(
        self,
        command_id: str,
        *,
        thread_id: str,
        bg_cmd: Any | None = None,
        fallback: str = "",
    ) -> str:
        mgr = self._background_manager
        if mgr is not None and callable(getattr(mgr, "get_output_snapshot", None)):
            try:
                snap = mgr.get_output_snapshot(command_id, conversation_id=thread_id)
                if snap is not None and isinstance(snap[0], str):
                    return snap[0]
            except Exception:
                pass
        if bg_cmd is not None and isinstance(getattr(bg_cmd, "output", None), str):
            return str(bg_cmd.output)
        return str(fallback or "")

    async def sync_tracked_command_execution(
        self,
        command_id: str,
        *,
        thread_id: str,
        tool_result_data: Mapping[str, Any] | None = None,
        trigger_session: JsonRpcSession | None = None,
    ) -> None:
        tracked = self.get_tracked_command_execution(thread_id, command_id)
        if tracked is None:
            return
        if trigger_session is not None:
            tracked["trigger_session"] = trigger_session
        mgr = self._background_manager
        live_cmd = (
            mgr.get_status(command_id, conversation_id=thread_id)
            if mgr is not None and callable(getattr(mgr, "get_status", None))
            else None
        )
        data = tool_result_data if isinstance(tool_result_data, Mapping) else {}
        latest_output = self._read_background_command_output(
            command_id,
            thread_id=thread_id,
            bg_cmd=live_cmd,
            fallback=str(
                data.get("stdout_preview")
                if data.get("stdout_preview") is not None
                else tracked.get("last_output", "")
            ),
        )
        prev_output = str(tracked.get("last_output") or "")
        if latest_output and latest_output != prev_output:
            delta = (
                latest_output[len(prev_output):]
                if latest_output.startswith(prev_output)
                else latest_output
            )
            tracked["last_output"] = latest_output
            if delta:
                await self._notify_thread_subscribers(
                    thread_id,
                    "item/commandExecution/outputDelta",
                    {
                        "threadId": thread_id,
                        "turnId": tracked["turn_id"],
                        "itemId": tracked["item_id"],
                        "delta": delta,
                    },
                    trigger_session=trigger_session or tracked.get("trigger_session"),
                )
        process_status = str(
            getattr(live_cmd, "status", None)
            or data.get("process_status")
            or ""
        ).strip().lower()
        if process_status and process_status != "running":
            await self.finalize_command_execution(
                command_id,
                live_cmd,
                fallback_status=process_status,
                fallback_exit_code=data.get("exit_code", data.get("exitCode")),
                fallback_output=latest_output,
                trigger_session=trigger_session,
            )
            return
        call_record = tracked.get("call_record")
        if isinstance(call_record, dict):
            call_record["summary"] = latest_output
            call_record["status"] = "inProgress"
            call_record["processId"] = tracked["process_id"]
        try:
            await to_thread_cancel_safe(
                self.repository.update_transcript_tool_call,
                thread_id,
                message_id=tracked["assistant_msg_id"],
                tool_call_id=tracked["item_id"],
                process_id=tracked["process_id"],
                updates={
                    "status": "inProgress",
                    "processId": tracked["process_id"],
                    "summary": latest_output,
                    "isError": False,
                },
            )
        except Exception:
            logger.debug("Failed to persist running command output update for %s", command_id, exc_info=True)

    async def finalize_command_execution(
        self,
        command_id: str,
        bg_cmd: Any | None = None,
        *,
        fallback_status: str = "",
        fallback_exit_code: Any = None,
        fallback_output: str = "",
        trigger_session: JsonRpcSession | None = None,
    ) -> None:
        cid = str(command_id or "").strip()
        if not cid:
            return
        lock = self._command_finalize_locks.setdefault(cid, asyncio.Lock())
        async with lock:
            tracked = self._command_executions.get(cid)
            if tracked is None or tracked.get("finalized"):
                return
            tracked["finalized"] = True
            thread_id = tracked["thread_id"]
            turn_id = tracked["turn_id"]
            item_id = tracked["item_id"]
            assistant_msg_id = tracked["assistant_msg_id"]
            sess = trigger_session or tracked.get("trigger_session")

            raw_status = str(
                getattr(bg_cmd, "status", None) or fallback_status or "failed"
            ).strip().lower()
            raw_exit = getattr(bg_cmd, "exit_code", None) if bg_cmd is not None else fallback_exit_code
            exit_code = int(raw_exit) if isinstance(raw_exit, int) and not isinstance(raw_exit, bool) else None
            is_failed = (
                raw_status in {"failed", "cancelled", "error", "timeout"}
                or (exit_code is not None and exit_code != 0)
            )
            v2_status = "failed" if is_failed else "completed"

            final_output = self._read_background_command_output(
                cid,
                thread_id=thread_id,
                bg_cmd=bg_cmd,
                fallback=fallback_output or str(tracked.get("last_output") or ""),
            )
            prev_output = str(tracked.get("last_output") or "")
            if final_output and final_output != prev_output:
                delta = (
                    final_output[len(prev_output):]
                    if final_output.startswith(prev_output)
                    else final_output
                )
                tracked["last_output"] = final_output
                if delta:
                    await self._notify_thread_subscribers(
                        thread_id,
                        "item/commandExecution/outputDelta",
                        {
                            "threadId": thread_id,
                            "turnId": turn_id,
                            "itemId": item_id,
                            "delta": delta,
                        },
                        trigger_session=sess,
                    )

            completed_at_s = getattr(bg_cmd, "completed_at", None) if bg_cmd is not None else None
            completed_at_ms = int((completed_at_s or time.time()) * 1000)

            call_record = tracked.get("call_record")
            if isinstance(call_record, dict):
                call_record["status"] = v2_status
                call_record["processId"] = tracked["process_id"]
                call_record["summary"] = final_output
                call_record["isError"] = is_failed
                call_record["completedAtMs"] = completed_at_ms
                if exit_code is not None:
                    call_record["exitCode"] = exit_code

            updates: dict[str, Any] = {
                "status": v2_status,
                "processId": tracked["process_id"],
                "summary": final_output,
                "isError": is_failed,
                "completedAtMs": completed_at_ms,
            }
            if exit_code is not None:
                updates["exitCode"] = exit_code
            try:
                await to_thread_cancel_safe(
                    self.repository.update_transcript_tool_call,
                    thread_id,
                    message_id=assistant_msg_id,
                    tool_call_id=item_id,
                    process_id=tracked["process_id"],
                    updates=updates,
                )
            except Exception:
                logger.debug("Failed to persist terminal commandExecution for %s", cid, exc_info=True)

            started_at_ms = tracked.get("started_at_ms")
            if started_at_ms is None and isinstance(call_record, Mapping):
                started_at_ms = call_record.get("startedAtMs")
            duration_ms = (
                max(0, completed_at_ms - int(started_at_ms))
                if isinstance(started_at_ms, (int, float))
                else None
            )
            completed_item = build_v2_tool_item(
                item_id,
                tracked["tool_name"],
                tracked["args"],
                status=v2_status,
                output=final_output,
                is_error=is_failed,
                exit_code=exit_code,
                process_id=tracked["process_id"],
                command_source=call_record.get("commandSource") if isinstance(call_record, Mapping) else None,
                duration_ms=duration_ms,
                command_actions=call_record.get("commandActions") if isinstance(call_record, Mapping) else None,
                cwd=call_record.get("cwd") if isinstance(call_record, Mapping) else None,
            )
            completed_item["startedAtMs"] = int(started_at_ms) if isinstance(started_at_ms, (int, float)) else None
            completed_item["completedAtMs"] = completed_at_ms
            await self._notify_thread_subscribers(
                thread_id,
                "item/completed",
                {
                    "threadId": thread_id,
                    "turnId": turn_id,
                    "completedAtMs": completed_at_ms,
                    "contentTokenCount": None,
                    "item": completed_item,
                },
                trigger_session=sess,
            )

    async def _on_background_command_completed(self, bg_cmd: Any) -> None:
        command_id = str(getattr(bg_cmd, "command_id", "") or "").strip()
        if not command_id:
            return
        await self.finalize_command_execution(command_id, bg_cmd)

    async def _reconcile_thread_command_executions(self, record: Any) -> Any:
        """Persist observed exits without inferring a terminal event from a missing live owner."""
        if record is None:
            return None
        tid = str(getattr(record, "id", "") or "").strip()
        transcript = getattr(record, "transcript", None)
        if not tid or not isinstance(transcript, list):
            return record
        manager = self._background_manager
        reconciled_any = False
        for msg in transcript:
            if not isinstance(msg, dict) or str(msg.get("role") or "").lower() != "assistant":
                continue
            msg_id = str(msg.get("id") or "").strip()
            for call in msg.get("tool_calls") or ():
                if not isinstance(call, dict) or map_tool_name_to_v2_item_type(call.get("name") or call.get("tool_name") or "") != "commandExecution":
                    continue
                if str(call.get("status") or "").lower() not in {"pending", "running", "in_progress", "inprogress"}:
                    continue
                process_id = str(call.get("processId") or call.get("process_id") or call.get("commandId") or call.get("command_id") or "").strip()
                command_id = self.resolve_command_execution_id(tid, process_id)
                if not command_id:
                    continue
                live_cmd = manager.get_status(command_id, conversation_id=tid)
                if live_cmd is None or str(getattr(live_cmd, "status", "") or "").lower() == "running":
                    continue
                tracked = self.get_tracked_command_execution(tid, command_id)
                if tracked is not None and not tracked.get("finalized"):
                    await self.finalize_command_execution(command_id, live_cmd)
                    reconciled_any = True
                    continue
                raw_exit = getattr(live_cmd, "exit_code", None)
                exit_code = int(raw_exit) if isinstance(raw_exit, int) and not isinstance(raw_exit, bool) else None
                live_status = str(getattr(live_cmd, "status", "") or "").lower()
                is_failed = live_status in {"failed", "cancelled", "error", "timeout"} or (exit_code is not None and exit_code != 0)
                updates: dict[str, Any] = {
                    "status": "failed" if is_failed else "completed",
                    "processId": self.command_execution_process_id(command_id, thread_id=tid, bg_cmd=live_cmd),
                    "summary": self._read_background_command_output(command_id, thread_id=tid, bg_cmd=live_cmd, fallback=str(call.get("summary") or "")),
                    "isError": is_failed,
                    "completedAtMs": int((getattr(live_cmd, "completed_at", None) or time.time()) * 1000),
                }
                if exit_code is not None:
                    updates["exitCode"] = exit_code
                await to_thread_cancel_safe(
                    self.repository.update_transcript_tool_call,
                    tid,
                    message_id=msg_id,
                    tool_call_id=str(call.get("id") or call.get("tool_call_id") or call.get("toolCallId") or ""),
                    process_id=process_id,
                    updates=updates,
                )
                reconciled_any = True
        if reconciled_any:
            refreshed = await to_thread_cancel_safe(self.repository.get_conversation, tid)
            if refreshed is not None:
                return refreshed
        return record

    def bind(self, session: JsonRpcSession) -> None:
        """Register all JSON-RPC 2.0 request and notification handlers onto a session."""
        session.configure_shared_dispatch(self._request_serialization_queues, self._outgoing, normalize_remote_control_params)
        handlers = {
            "initialize": self.handle_initialize,
            "server/diagnostics": self.handle_server_diagnostics,
            "model/list": self.handle_model_list,
            "experimentalFeature/list": self.handle_experimental_feature_list,
            "experimentalFeature/enablement/set": self.handle_experimental_feature_enablement_set,
            "permissionProfile/list": self.handle_permission_profile_list,
            "hooks/list": self.handle_hooks_list,
            "config/read": self.handle_config_read,
            "config/value/write": self.handle_config_value_write,
            "config/batchWrite": self.handle_config_batch_write,
            "configRequirements/read": self.handle_config_requirements_read,
            "thread/start": self.handle_thread_start,
            "thread/resume": self.handle_thread_resume,
            "thread/fork": self.handle_thread_fork,
            "thread/revert": self.handle_thread_revert,
            "thread/list": self.handle_thread_list,
            "thread/read": self.handle_thread_read,
            "thread/turns/list": self.handle_thread_turns_list,
            "thread/items/list": self.handle_thread_items_list,
            "thread/searchOccurrences": self.handle_thread_search_occurrences,
            "thread/backgroundTerminals/clean": self.handle_thread_background_terminals_clean,
            "thread/backgroundTerminals/list": self.handle_thread_background_terminals_list,
            "thread/backgroundTerminals/terminate": self.handle_thread_background_terminals_terminate,
            "thread/goal/get": self.handle_thread_goal_get,
            "thread/goal/set": self.handle_thread_goal_set,
            "thread/goal/clear": self.handle_thread_goal_clear,
            "thread/memory/read": self.handle_thread_memory_read,
            "thread/memoryMode/set": self.handle_thread_memory_mode_set,
            "memory/status": self.handle_memory_status,
            "memory/reset": self.handle_memory_reset,
            "thread/name/set": self.handle_thread_name_set,
            "thread/metadata/update": self.handle_thread_metadata_update,
            "thread/settings/update": self.handle_thread_settings_update,
            "thread/archive": self.handle_thread_archive,
            "thread/unarchive": self.handle_thread_unarchive,
            "thread/delete": self.handle_thread_delete,
            "thread/unsubscribe": self.handle_thread_unsubscribe,
            "thread/stop": self.handle_thread_stop,
            "thread/loaded/list": self.handle_thread_loaded_list,
            "thread/compact/start": self._submit_thread_compact_start,
            "turn/start": self.handle_turn_start,
            "turn/steer": self.handle_turn_steer,
            "turn/interrupt": self.handle_turn_interrupt,
            "plugin/list": self.handle_plugin_list,
            "plugin/installed": self.handle_plugin_installed,
            "plugin/read": self.handle_plugin_read,
            "plugin/install": self.handle_plugin_install,
            "plugin/uninstall": self.handle_plugin_uninstall,
            "plugin/skill/read": self.handle_plugin_skill_read,
            "marketplace/add": self.handle_marketplace_add,
            "marketplace/remove": self.handle_marketplace_remove,
            "marketplace/upgrade": self.handle_marketplace_upgrade,
            "thread/shellCommand": self.handle_thread_shell_command,
            "app/list": self.handle_app_list,
            "app/installed": self.handle_app_installed,
            "app/read": self.handle_app_read,
            "skills/list": self.handle_skills_list,
            "skills/extraRoots/set": self.handle_skills_extra_roots_set,
            "mcpServerStatus/list": self.handle_mcp_status_list,
            "config/mcpServer/reload": self.handle_mcp_reload,
            "mcpServer/resource/read": self.handle_mcp_resource_read,
            "mcpServer/tool/call": self.handle_mcp_tool_call,
            "mcpServer/oauth/login": self.handle_mcp_oauth_login,
            "review/start": self.handle_review_start,
            "thread/queue/list": self.handle_thread_queue_list,
            "thread/elicitation/increment": self.handle_thread_elicitation_increment,
            "thread/elicitation/decrement": self.handle_thread_elicitation_decrement,
            "thread/elicitation/status": self.handle_thread_elicitation_status,
            "skills/config/write": self.handle_skills_config_write,
            "git/status": self.handle_git_status,
            "git/branches": self.handle_git_branches,
            "git/diff": self.handle_git_diff,
            "thread/realtime/listVoices": self.handle_thread_realtime_list_voices,
            "thread/realtime/start": self.handle_thread_realtime_start,
            "thread/realtime/appendAudio": self.handle_thread_realtime_append_audio,
            "thread/realtime/appendText": self.handle_thread_realtime_append_text,
            "thread/realtime/appendSpeech": self.handle_thread_realtime_append_speech,
            "thread/realtime/stop": self.handle_thread_realtime_stop,
            "thread/realtime/status": self.handle_thread_realtime_status,
            "fs/readFile": self.handle_fs_read_file,
            "fs/writeFile": self.handle_fs_write_file,
            "fs/copy": self.handle_fs_copy,
            "fs/getMetadata": self.handle_fs_get_metadata,
            "fs/readDirectory": self.handle_fs_read_directory,
            "fs/createDirectory": self.handle_fs_create_directory,
            "fs/createUniqueDirectory": self.handle_fs_create_unique_directory,
            "fs/remove": self.handle_fs_remove,
            "fs/watch": self.handle_fs_watch,
            "fs/unwatch": self.handle_fs_unwatch,
            "fuzzyFileSearch": self.handle_fuzzy_file_search,
            "fuzzyFileSearch/sessionStart": self.handle_fuzzy_file_search_session_start,
            "fuzzyFileSearch/sessionUpdate": self.handle_fuzzy_file_search_session_update,
            "fuzzyFileSearch/sessionStop": self.handle_fuzzy_file_search_session_stop,
            "command/exec": self.handle_command_exec,
            "command/exec/write": self.handle_command_exec_write,
            "command/exec/resize": self.handle_command_exec_resize,
            "command/exec/terminate": self.handle_command_exec_terminate,
            "process/spawn": self.handle_process_spawn,
            "process/writeStdin": self.handle_process_write_stdin,
            "process/resizePty": self.handle_process_resize_pty,
            "process/kill": self.handle_process_kill,
            "interactive/liveSessions/list": self.handle_interactive_live_sessions_list,
            "interactive/liveSessions/create": self.handle_interactive_live_sessions_create,
            "interactive/liveSessions/write": self.handle_interactive_live_sessions_write,
            "interactive/liveSessions/resize": self.handle_interactive_live_sessions_resize,
            "interactive/liveSessions/terminate": self.handle_interactive_live_sessions_terminate,
            "collaborationMode/list": self.handle_collaboration_mode_list,
            "getConversationSummary": self.handle_get_conversation_summary,
            "gitDiffToRemote": self.handle_git_diff_to_remote,
            "thread/search": self.handle_thread_search,
            "thread/search/stream": self.handle_thread_search_stream,
            "thread/search/stream/cancel": self.handle_thread_search_stream_cancel,
            "thread/items/read": self.handle_thread_items_read,
            "thread/timeline/list": self.handle_thread_timeline_list,
            "thread/readState/update": self.handle_thread_read_state_update,
            "thread/increment_elicitation": self.handle_thread_elicitation_increment,
            "thread/decrement_elicitation": self.handle_thread_elicitation_decrement,
            "thread/queue/add": self.handle_thread_queue_add,
            "thread/queue/update": self.handle_thread_queue_update,
            "thread/queue/delete": self.handle_thread_queue_delete,
            "thread/queue/reorder": self.handle_thread_queue_reorder,
            "thread/queue/start": self.handle_thread_queue_start,
            "turn/settings/update": self.handle_turn_settings_update,
            "modelProvider/list": self.handle_model_provider_list,
            "modelProvider/capabilities/read": self.handle_model_provider_capabilities_read,
            "modelProvider/config/write": self.handle_model_provider_config_write,
            "externalAgentConfig/detect": self.handle_external_agent_config_detect,
            "externalAgentConfig/import": self.handle_external_agent_config_import,
            "externalAgentConfig/import/readHistories": self.handle_external_agent_config_import_read_histories,
            "externalAgentConfig/import/recordHistory": self.handle_external_agent_config_import_record_history,
            "plugin/search": self.handle_plugin_search,
            "plugin/reconcile": self.handle_plugin_reconcile,
            "environment/status": self.handle_environment_status,
            "environment/info": self.handle_environment_info,
            "environment/add": self.handle_environment_add,
            "windowsSandbox/readiness": self.handle_windows_sandbox_readiness,
            "project/list": self.handle_project_list,
            "project/read": self.handle_project_read,
            "project/create": self.handle_project_create,
            "project/update": self.handle_project_update,
            "project/delete": self.handle_project_delete,
            "project/move": self.handle_project_move,
            "project/import": self.handle_project_import,
            "threadSection/list": self.handle_thread_section_list,
            "threadSection/create": self.handle_thread_section_create,
            "threadSection/update": self.handle_thread_section_update,
            "threadSection/delete": self.handle_thread_section_delete,
            "thread/section/move": self.handle_thread_section_move,
            "thread/attachment/list": self.handle_thread_attachment_list,
            "thread/attachment/add": self.handle_thread_attachment_add,
            "thread/attachment/remove": self.handle_thread_attachment_remove,
            "thread/attachmentOwner/list": self.handle_thread_attachment_owner_list,
            "rollout/compress": self.handle_rollout_compress,
            "thread/inject_items": self.handle_thread_inject_items,
            "thread/guardianReview": self.handle_thread_guardian_review,
            "thread/approveGuardianDeniedAction": self.handle_thread_approve_guardian_denied_action,
            "mcpServer/event/stream/start": self.handle_mcp_server_event_stream_start,
            "mcpServer/event/stream/stop": self.handle_mcp_server_event_stream_stop,
            "thread/prediction/request": self.handle_thread_prediction_request,
            "thread/sample": self.handle_thread_sample,
            "thread/sample/cancel": self.handle_thread_sample_cancel,
            "feedback/save": self.handle_feedback_save,
            "account/bedrock/discover": self.handle_account_bedrock_discover,
            "account/bedrock/setup": self.handle_account_bedrock_setup,
            "account/bedrock/checkGovCloudRequirements": self.handle_account_bedrock_check_gov_cloud_requirements,
            "account/gcp/setup": self.handle_account_gcp_setup,
            "thread/listForks": self.handle_thread_list_forks,
            "remoteControl/enable": self.handle_remote_control_enable,
            "remoteControl/disable": self.handle_remote_control_disable,
            "remoteControl/status/read": self.handle_remote_control_status_read,
            "remoteControl/pairing/start": self.handle_remote_control_pairing_start,
            "remoteControl/pairing/status": self.handle_remote_control_pairing_status,
            "remoteControl/client/list": self.handle_remote_control_client_list,
            "remoteControl/client/revoke": self.handle_remote_control_client_revoke,
            "userVerification/status": self.handle_user_verification_status,
            "userVerification/enroll": self.handle_user_verification_enroll,
            "userVerification/verify": self.handle_user_verification_verify,
            "userVerification/delete": self.handle_user_verification_delete,
            "userVerification/cancel": self.handle_user_verification_cancel,
        }
        for method, handler in handlers.items():
            session.register_request(method, handler)
        self._sessions.add(session)

    def unbind(self, session: JsonRpcSession) -> None:
        """Detach a disconnected client session without closing shared server state."""
        self._sessions.discard(session)
        self._request_serialization_queues.discard_connection(session)
        self._outgoing.detach(session)
        session_key = id(session)
        for proc_key in [k for k in self._exec_processes if k[0] == session_key]:
            entry = self._exec_processes.pop(proc_key, None)
            if entry is not None:
                self._terminate_exec_entry(entry)
                self._close_exec_entry_fds(entry)
        self._fs_watches.close(session)
        for fuzzy_key in [k for k in self._fuzzy_sessions if k[0] == session_key]:
            fuzzy_entry = self._fuzzy_sessions.pop(fuzzy_key, None)
            if isinstance(fuzzy_entry, dict):
                for evt_key in ("cancel", "query_cancel"):
                    evt = fuzzy_entry.get(evt_key)
                    if evt is not None:
                        evt.set()
                warm_task = fuzzy_entry.get("warm_task")
                if warm_task is not None and not warm_task.done():
                    warm_task.cancel()
        for tid in list(self._thread_subscribers):
            self._unsubscribe_thread(tid, session)
        for sid in [k for k, v in list(self._mcp_event_streams.items()) if v.get("_session") is session]:
            self._mcp_event_streams.pop(sid, None)
        try:
            loop = asyncio.get_running_loop()
            if not loop.is_closed():
                task = loop.create_task(self._mcp_event_stream_manager.cancel_owner(session_key))
                self._spawned_tasks.add(task)
                task.add_done_callback(self._spawned_tasks.discard)
        except RuntimeError:
            pass

    def _subscribe_thread(self, tid: str, session: JsonRpcSession | None) -> None:
        if session is not None and tid:
            self._cancel_idle_unload(tid)
            self._thread_subscribers.setdefault(tid, set()).add(session)

    def _unsubscribe_thread(self, tid: str, session: JsonRpcSession | None = None) -> None:
        if not tid:
            return
        if session is None:
            self._cancel_idle_unload(tid)
            self._thread_subscribers.pop(tid, None)
            return
        subscribers = self._thread_subscribers.get(tid)
        if subscribers is not None:
            subscribers.discard(session)
            if not subscribers:
                self._thread_subscribers.pop(tid, None)
                self._schedule_idle_unload(tid)

    def _cancel_idle_unload(self, tid: str) -> None:
        task = self._idle_unloads.pop(tid, None)
        if task is None or task.done():
            return
        try:
            current = asyncio.current_task()
        except RuntimeError:
            current = None
        if task is not current and not task.get_loop().is_closed():
            task.cancel()

    def _thread_has_active_realtime(self, tid: str) -> bool:
        rt = self._thread_runtimes.get((self._store_id(), tid))
        realtime = getattr(rt, "realtime_runtime", None) if rt is not None else None
        if realtime is None:
            return False
        if bool(getattr(realtime, "active", False)):
            return True
        task = getattr(realtime, "task", None)
        if task is not None and not task.done():
            return True
        admissions = getattr(realtime, "admissions", None) or ()
        return any(not adm.done() for adm in admissions)

    def _schedule_idle_unload(self, tid: str) -> None:
        # thread_lifecycle.rs::UnloadingState counts from the later of the
        # last subscriber leaving and the last active turn completing.
        if self._draining or tid not in self._loaded_threads or self._thread_subscribers.get(tid):
            return
        if self._active_turn_ids_for(tid) or self._thread_has_active_realtime(tid) or tid in self._idle_unloads:
            return
        delay = self._loaded_threads[tid]

        task: asyncio.Task[None] | None = None

        async def wait_for_idle() -> None:
            try:
                await asyncio.sleep(delay)
                async with self._thread_persistence_lock(tid):
                    if task is not None and self._idle_unloads.get(tid) is task:
                        await self._unload_idle_thread(tid)
            finally:
                if task is not None and self._idle_unloads.get(tid) is task:
                    self._idle_unloads.pop(tid, None)

        task = asyncio.create_task(wait_for_idle())
        self._idle_unloads[tid] = task

    async def _release_ephemeral_thread(self, tid: str) -> None:
        if self.repository.is_live_ephemeral(tid):
            from backend.agent.runtime import default_runtime_if_initialized

            await to_thread_cancel_safe(self.repository.release_ephemeral, tid)
            if runtime := default_runtime_if_initialized():
                runtime.release_ephemeral_runs(tid)

    async def _unload_idle_thread(self, tid: str) -> bool:
        """Tear down only the idle owner, under the same lock as resume."""
        if self._draining or tid not in self._loaded_threads or self._thread_subscribers.get(tid):
            return False
        store_id = self._store_id()
        acquired, _ = _THREAD_COORDINATOR.try_begin_closing(store_id, tid, "unload")
        if not acquired:
            return False
        try:
            if self._active_turn_ids_for(tid) or self._thread_has_active_realtime(tid):
                return False
            await self._run_thread_session_end_hooks(tid)
            await self._close_and_drop_thread_runtime(tid)
            await self._release_ephemeral_thread(tid)
            self._loaded_threads.pop(tid, None)
            await self._notify_thread_status_changed(tid, {"type": "notLoaded"}, force=True)
            await self._broadcast_notification("thread/closed", {"threadId": tid})
            return True
        finally:
            _THREAD_COORDINATOR.end_closing(store_id, tid, "unload")

    async def _notify_thread_subscribers(
        self,
        tid: str,
        method: str,
        params: dict[str, Any],
        *,
        trigger_session: JsonRpcSession | None = None,
    ) -> None:
        """Deliver a thread-scoped notification to sessions subscribed to that thread."""
        subscribers = list(self._thread_subscribers.get(tid, ()))
        if not subscribers and trigger_session is not None and hasattr(trigger_session, "notify"):
            subscribers = [trigger_session]
        seen: set[int] = set()
        targets: list[Any] = []
        for sess in subscribers:
            sid = id(sess)
            if sid in seen:
                continue
            seen.add(sid)
            targets.append(sess)

        async def _send_one(sess: Any) -> None:
            try:
                await sess.notify(method, copy.deepcopy(params))
            except Exception:
                self._unsubscribe_thread(tid, sess)

        if len(targets) == 1:
            # Preserve cancellation raised during an item delivery. Gathering
            # a single handler with return_exceptions would swallow it.
            await _send_one(targets[0])
        elif targets:
            await asyncio.gather(*(_send_one(sess) for sess in targets), return_exceptions=True)

    async def _notify_thread_status_changed(
        self,
        tid: str,
        status: dict[str, Any],
        *,
        trigger_session: JsonRpcSession | None = None,
        force: bool = False,
    ) -> None:
        if not tid:
            return
        normalized = copy.deepcopy(status)
        if not force and self._thread_status_cache.get(tid) == normalized:
            return
        if normalized.get("type") == "notLoaded":
            self._thread_status_cache.pop(tid, None)
            self._clear_thread_agent_state(tid)
        else:
            self._thread_status_cache[tid] = normalized
            status_type = normalized.get("type")
            if status_type == "active":
                self._set_thread_agent_status(tid, "running")
            elif status_type == "systemError":
                current_owner = self._thread_runtimes.get((self._store_id(), tid))
                if self._resolve_thread_agent_status(tid, current_owner) != "errored":
                    self._set_thread_agent_status(tid, "errored", owner=current_owner)
            elif status_type == "idle":
                current_owner = self._thread_runtimes.get((self._store_id(), tid))
                current_status = self._resolve_thread_agent_status(tid, current_owner)
                if current_status is None:
                    self._set_thread_agent_status(tid, "pending_init", owner=current_owner)
                elif current_status == "running":
                    self._set_thread_agent_status(tid, "completed", owner=current_owner)
        if normalized.get("type") == "active":
            self._cancel_idle_unload(tid)
        await self._broadcast_notification(
            "thread/status/changed",
            {"threadId": tid, "status": normalized},
            trigger_session=trigger_session,
        )

    async def _broadcast_notification(
        self,
        method: str,
        params: dict[str, Any],
        *,
        trigger_session: JsonRpcSession | None = None,
    ) -> None:
        """Broadcast a server notification to all active client sessions (and direct unit-test RPCs)."""
        targets: list[Any] = []
        seen: set[int] = set()
        for sess in list(self._sessions):
            sid = id(sess)
            if sid not in seen:
                seen.add(sid)
                targets.append(sess)
        if trigger_session is not None and id(trigger_session) not in seen and hasattr(trigger_session, "notify"):
            targets.append(trigger_session)

        async def _send_one(sess: Any) -> None:
            try:
                await sess.notify(method, copy.deepcopy(params))
            except Exception:
                self._sessions.discard(sess)

        if targets:
            await asyncio.gather(*(_send_one(sess) for sess in targets), return_exceptions=True)

    async def _broadcast_after_response(
        self,
        method: str,
        params: dict[str, Any],
        *,
        trigger_session: JsonRpcSession,
    ) -> None:
        """Emit a lifecycle notification after sending the RPC response (codex-rs thread_processor.rs:727-736,769-778,868-880)."""
        async def emit() -> None:
            await self._broadcast_notification(method, params, trigger_session=trigger_session)

        if hasattr(trigger_session, "after_response"):
            trigger_session.after_response(emit)
        else:
            await emit()

    @staticmethod
    async def _notify_full_history(session: JsonRpcSession, *, read: bool = False) -> None:
        # thread_processor.rs:59–60,926–936. This notice only goes to the
        # connection requesting the deprecated full-history response.
        if hasattr(session, "notify"):
            option = "omit `includeTurns` or set it to `false`" if read else "use `excludeTurns: true`"
            await session.notify("deprecationNotice", {
                "summary": f"Full-history hydration is deprecated for paginated threads; {option}, then page "
                           "with `thread/turns/list` and `thread/items/list`.",
                "details": None,
            })

    async def _notify_thread_started(self, thread: dict[str, Any], session: JsonRpcSession) -> None:
        # Codex thread_summary.rs::thread_started_notification clears restored turns.
        payload = {"thread": {**thread, "turns": []}}

        async def emit() -> None:
            await self._broadcast_notification("thread/started", payload, trigger_session=session)

        if hasattr(session, "after_response"):
            session.after_response(emit)
        else:
            await emit()

    def _resolve_thread_section(
        self,
        summary_or_record: Any,
        *,
        section_map: Mapping[str, tuple[dict[str, Any], int | None]] | None = None,
    ) -> tuple[dict[str, Any] | None, int | None]:
        from backend.conversations.thread_sections import (
            BUILTIN_PINNED_SECTION_ID,
            BUILTIN_PINNED_SECTION_NAME,
        )

        tid = str(getattr(summary_or_record, "id", "") or "").strip()
        if not tid:
            return None, None
        pinned = bool(getattr(summary_or_record, "pinned", False))
        pinned_ts = _to_unix_sec(getattr(summary_or_record, "updated_at", None)) or None
        if section_map is not None:
            hit = section_map.get(tid)
            if hit is not None:
                return hit
            if pinned:
                return (
                    {
                        "id": BUILTIN_PINNED_SECTION_ID,
                        "name": BUILTIN_PINNED_SECTION_NAME,
                        "appearance": None,
                    },
                    pinned_ts,
                )
            return None, None
        thread_sections = getattr(self.repository, "thread_sections", None)
        if thread_sections is not None and callable(getattr(thread_sections, "thread_section_for", None)):
            return thread_sections.thread_section_for(tid, pinned=pinned, pinned_entered_at=pinned_ts)
        return None, None

    def _serialize_thread_for_service(
        self,
        summary_or_record: Any,
        *,
        include_turns: bool = False,
        active_turn_ids: tuple[str, ...] | set[str] = (),
        preview_override: str | None = None,
        store_id: str | None = None,
        section_map: Mapping[str, tuple[dict[str, Any], int | None]] | None = None,
        summary_lookup: Callable[[str], Any] | None = None,
    ) -> dict[str, Any]:
        section, section_entered_at = self._resolve_thread_section(
            summary_or_record,
            section_map=section_map,
        )
        thread = _serialize_thread(
            summary_or_record,
            include_turns=include_turns,
            active_turn_ids=active_turn_ids,
            preview_override=preview_override,
            section=section,
            section_entered_at=section_entered_at,
        )
        if isinstance(summary_or_record, SpawnedThreadView):
            thread["path"] = str(summary_or_record.journal_path)
            return thread
        thread["source"] = session_source(summary_or_record, summary_lookup or self.repository.get_conversation_summary)
        thread["path"] = None if thread["ephemeral"] else str(rollout_path(store_id or self._store_id(), thread["id"]))
        return thread

    async def _run_thread_session_end_hooks(
        self,
        tid: str,
        *,
        session: JsonRpcSession | None = None,
        cwd: Path | None = None,
        reason: str = "other",
    ) -> None:
        """Run Codex-aligned SessionEnd hooks (1s default / 3s cap) once per thread lifecycle."""
        clean_tid = str(tid or "").strip()
        # A child subscription does not own the worker's hooks or lifetime.
        if not clean_tid or clean_tid in self._session_end_fired or is_subagent_id(clean_tid):
            return
        self._session_end_fired.add(clean_tid)
        try:
            from dataclasses import replace as _dc_replace

            from backend.hooks.manager import (
                HookEvent,
                _release_hook_manager_for_owner,
                _session_hook_managers,
                get_hook_manager_for_session,
                load_hook_manager_for_workspace,
            )
            from backend.permissions.context import PermissionContext, ToolExecutionContext

            hook_mgr = get_hook_manager_for_session(clean_tid, owner_session_id=clean_tid)
            owner_key = clean_tid
            if hook_mgr is None:
                for (own_id, scope_id), candidate in tuple(_session_hook_managers.items()):
                    if scope_id == clean_tid or own_id == clean_tid:
                        hook_mgr = candidate
                        owner_key = own_id
                        break

            resolved_cwd = cwd
            if resolved_cwd is None:
                rt = self._thread_runtimes.get((self._store_id(), clean_tid))
                if rt is not None and getattr(rt, "workspace_root", None):
                    resolved_cwd = Path(str(rt.workspace_root)).expanduser()
            if resolved_cwd is None:
                try:
                    summary = await to_thread_cancel_safe(self.repository.get_conversation_summary, clean_tid)
                except Exception:
                    summary = None
                if summary is not None:
                    raw_cwd = str(getattr(summary, "execution_cwd", "") or getattr(summary, "workspace_root", "") or "").strip()
                    if raw_cwd:
                        resolved_cwd = Path(raw_cwd).expanduser()
            if resolved_cwd is None:
                resolved_cwd = self.default_workspace

            if hook_mgr is None:
                hook_mgr = await to_thread_cancel_safe(
                    load_hook_manager_for_workspace,
                    resolved_cwd,
                    session_id=clean_tid,
                    owner_session_id=clean_tid,
                )

            if hook_mgr is None:
                return

            async def _emit_session_end_hook(event_type: str, event_data: Mapping[str, Any]) -> None:
                if event_type not in {"hook.started", "hook.completed"}:
                    return
                run_obj = event_data.get("run")
                if not isinstance(run_obj, Mapping):
                    return
                wire_method = "hook/started" if event_type == "hook.started" else "hook/completed"
                await self._notify_thread_subscribers(
                    clean_tid,
                    wire_method,
                    {
                        "threadId": clean_tid,
                        "turnId": None,
                        "run": copy.deepcopy(dict(run_obj)),
                    },
                    trigger_session=session,
                )

            existing_ctx = getattr(hook_mgr, "_tool_context", None)
            if existing_ctx is not None:
                td_meta = dict(getattr(existing_ctx, "metadata", {}) or {})
                td_meta["emit_hook_lifecycle_events"] = True
                td_meta.setdefault("hook_session_id", clean_tid)
                td_meta.setdefault("conversation_id", clean_tid)
                teardown_ctx = _dc_replace(
                    existing_ctx,
                    cancel_event=None,
                    deadline_monotonic=None,
                    emit_event=_emit_session_end_hook,
                    metadata=td_meta,
                )
            else:
                teardown_ctx = ToolExecutionContext(
                    permission=PermissionContext(workspace_root=resolved_cwd),
                    session_id=clean_tid,
                    conversation_id=clean_tid,
                    workspace_root=resolved_cwd,
                    emit_event=_emit_session_end_hook,
                    metadata={
                        "emit_hook_lifecycle_events": True,
                        "hook_session_id": clean_tid,
                        "conversation_id": clean_tid,
                    },
                )
            hook_mgr.bind_runtime(
                llm=getattr(hook_mgr, "_llm", None),
                tool_registry=getattr(hook_mgr, "_tool_registry", None),
                tool_context=teardown_ctx,
                mcp_executor=getattr(hook_mgr, "_mcp_executor", None),
            )
            try:
                if hook_mgr.has_hooks(HookEvent.SESSION_END):
                    await asyncio.wait_for(
                        hook_mgr.run_session_end(session_id=clean_tid, reason=reason),
                        timeout=3.5,
                    )
            finally:
                try:
                    await hook_mgr.finalize_async_hooks()
                finally:
                    _release_hook_manager_for_owner(owner_key, hook_mgr)
        except Exception:
            logger.debug("AppServer SessionEnd hook teardown failed for %s", clean_tid, exc_info=True)

    async def shutdown(self) -> None:
        """Cancel any active turn tasks owned by this service session."""
        self._draining = True
        timers = list(self._idle_unloads.values())
        for tid in list(self._idle_unloads):
            if _THREAD_COORDINATOR.closing_operation(self._store_id(), tid) != "unload":
                self._cancel_idle_unload(tid)
        if timers:
            await asyncio.gather(*timers, return_exceptions=True)
        for _settings, catalog_runtime in self._model_list_runtimes.values():
            catalog_runtime.retire()
        self._model_list_runtimes.clear()
        self._request_serialization_queues.close()
        await self._outgoing.aclose()
        for active in list(self._active_turns.values()):
            active.termination_reason = active.termination_reason or "shutdown"
            if active.run_context is not None and not str(getattr(active.run_context, "cancel_reason", "") or "").strip():
                active.run_context.cancel_reason = "app_shutdown"
            active.cancel_event.set()
            if (
                active.task is not None
                and not active.task.done()
                and not active.interrupt_dispatched
                and not active.finalizing
            ):
                active.interrupt_dispatched = True
                active.task.cancel()
        tasks = [a.task for a in self._active_turns.values() if a.task is not None]
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._active_turns.clear()
        for loaded_tid in list(self._loaded_threads):
            await self._run_thread_session_end_hooks(loaded_tid, reason="shutdown")
            await self._release_ephemeral_thread(loaded_tid)
        self._loaded_threads.clear()
        self._close_shared_ws_queues()
        if self.mcp_manager is not None:
            for unreg_name, cb in (
                ("remove_status_listener", self._on_mcp_status_changed),
                ("remove_progress_listener", self._on_mcp_tool_progress),
                ("remove_server_notification_listener", self._on_mcp_server_notification),
            ):
                unregister = getattr(self.mcp_manager, unreg_name, None)
                if callable(unregister):
                    unregister(cb)
        if self._background_manager is not None:
            if self._owns_background_manager and callable(getattr(self._background_manager, "shutdown", None)):
                try:
                    await self._background_manager.shutdown()
                except Exception:
                    logger.debug("Ignoring error shutting down background manager during shutdown", exc_info=True)
            remove_listener = getattr(self._background_manager, "remove_completion_listener", None)
            if callable(remove_listener):
                remove_listener(self._on_background_command_completed)
        self._command_executions.clear()
        self._command_finalize_locks.clear()
        for (_sid, rt_tid), rt in list(self._thread_runtimes.items()):
            self._clear_thread_agent_state(rt_tid, runtime=rt)
            await self._close_thread_runtime(rt)
        self._thread_runtimes.clear()
        if self._environment_manager_lease is not None:
            try:
                await self._environment_manager_lease.aclose()
            except Exception:
                logger.debug("Ignoring error closing environment manager during shutdown", exc_info=True)
            self._environment_manager_lease = None
            self._environment_manager = None
        if self._owns_skill_roots and self.runtime_skill_roots is not None:
            await self.runtime_skill_roots.aclose()
        self._fs_watches.close()
        for fuzzy_entry in list(self._fuzzy_sessions.values()):
            if isinstance(fuzzy_entry, dict):
                for evt_key in ("cancel", "query_cancel"):
                    evt = fuzzy_entry.get(evt_key)
                    if evt is not None:
                        evt.set()
                warm_task = fuzzy_entry.get("warm_task")
                if warm_task is not None and not warm_task.done():
                    warm_task.cancel()
        self._fuzzy_sessions.clear()
        for entry in list(self._exec_processes.values()):
            self._terminate_exec_entry(entry)
            self._close_exec_entry_fds(entry)
        self._exec_processes.clear()
        for entry in list(self._spawned_processes.values()):
            self._terminate_exec_entry(entry)
            self._close_exec_entry_fds(entry)
        spawned_tasks = list(self._spawned_tasks)
        for t in spawned_tasks:
            if not t.done():
                t.cancel()
        if spawned_tasks:
            await asyncio.gather(*spawned_tasks, return_exceptions=True)
        self._spawned_tasks.clear()
        self._spawned_processes.clear()
        import_tasks = list(self._import_tasks)
        for t in import_tasks:
            if not t.done():
                t.cancel()
        if import_tasks:
            await asyncio.gather(*import_tasks, return_exceptions=True)
        self._import_tasks.clear()
        await self._save_persisted_queues_async()
        self._queued_messages.clear()
        self._elicitation_counts.clear()
        self._realtime_sessions.clear()
        self._environments.clear()
        self._import_histories.clear()
        self._mcp_event_streams.clear()
        await self._mcp_event_stream_manager.shutdown()
        if self._mcp_event_stream_dispatcher_task is not None:
            if not self._mcp_event_stream_dispatcher_task.done():
                self._mcp_event_stream_dispatcher_task.cancel()
            await asyncio.gather(self._mcp_event_stream_dispatcher_task, return_exceptions=True)
            self._mcp_event_stream_dispatcher_task = None
        sample_tasks = list(self._sample_tasks.values())
        for task in sample_tasks:
            if not task.done():
                task.cancel()
        if sample_tasks:
            await asyncio.gather(*sample_tasks, return_exceptions=True)
        self._sample_tasks.clear()

    async def handle_initialize(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from backend.config import STATE_ROOT

        raw_params = params if isinstance(params, Mapping) else {}
        client_info_raw = raw_params.get("clientInfo")
        if client_info_raw is None:
            raise JsonRpcError(INVALID_PARAMS, "clientInfo is required")
        if not isinstance(client_info_raw, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "clientInfo must be an object")
        raw_name = client_info_raw.get("name")
        if raw_name is None:
            raise JsonRpcError(INVALID_PARAMS, "clientInfo.name is required")
        if not isinstance(raw_name, str) or not raw_name or any(
            ord(ch) < 0x20 or ord(ch) == 0x7F for ch in raw_name
        ):
            raise JsonRpcError(
                INVALID_REQUEST,
                f"Invalid clientInfo.name: '{raw_name}'. Must be a valid HTTP header value.",
            )
        client_name = raw_name
        raw_version = client_info_raw.get("version")
        if raw_version is None:
            raise JsonRpcError(INVALID_PARAMS, "clientInfo.version is required")
        if not isinstance(raw_version, str):
            raise JsonRpcError(INVALID_PARAMS, "clientInfo.version must be a string")
        client_version = raw_version
        raw_title = client_info_raw.get("title")
        if raw_title is not None and not isinstance(raw_title, str):
            raise JsonRpcError(INVALID_PARAMS, "clientInfo.title must be a string or null")
        client_info = copy.deepcopy(dict(client_info_raw))

        capabilities_raw = raw_params.get("capabilities")
        capabilities: dict[str, Any] = {}
        experimental_api = False
        required_human_approval = False
        explicit_gateway_oauth = False
        request_attestation = False
        mcp_form_elicitation = False
        opt_out_methods: list[str] = []
        extensions: dict[str, Any] = {}
        if capabilities_raw is not None:
            if not isinstance(capabilities_raw, Mapping):
                raise JsonRpcError(INVALID_PARAMS, "capabilities must be an object")
            for bool_key in (
                "experimentalApi",
                "requiredHumanApproval",
                "explicitGatewayOauth",
                "requestAttestation",
                "mcpServerOpenaiFormElicitation",
                "incrementalExecTools",
            ):
                if bool_key in capabilities_raw and capabilities_raw[bool_key] is not None:
                    if not isinstance(capabilities_raw[bool_key], bool):
                        raise JsonRpcError(INVALID_PARAMS, f"capabilities.{bool_key} must be a boolean")
            experimental_api = bool(capabilities_raw.get("experimentalApi", False))
            required_human_approval = bool(capabilities_raw.get("requiredHumanApproval", False))
            explicit_gateway_oauth = bool(capabilities_raw.get("explicitGatewayOauth", False))
            request_attestation = bool(capabilities_raw.get("requestAttestation", False))
            mcp_form_elicitation = bool(capabilities_raw.get("mcpServerOpenaiFormElicitation", False))
            raw_opt_out = capabilities_raw.get("optOutNotificationMethods")
            if raw_opt_out is not None:
                if not isinstance(raw_opt_out, list) or any(not isinstance(m, str) for m in raw_opt_out):
                    raise JsonRpcError(
                        INVALID_PARAMS,
                        "capabilities.optOutNotificationMethods must be an array of strings",
                    )
                opt_out_methods = [m for m in raw_opt_out if m.strip()]
            raw_ext = capabilities_raw.get("extensions")
            if raw_ext is not None:
                if not isinstance(raw_ext, Mapping):
                    raise JsonRpcError(INVALID_PARAMS, "capabilities.extensions must be an object")
                extensions = copy.deepcopy(dict(raw_ext))
            capabilities = copy.deepcopy(dict(capabilities_raw))

        if explicit_gateway_oauth:
            self._explicit_gateway_oauth = True
        # codex-rs app-server/src/request_processors/initialize_processor.rs:129,170-185:
        # set_default_originator only records the first non-excluded clientInfo.name.
        if client_name not in _NON_ORIGINATING_CLIENT_NAMES and not self._default_originator:
            self._default_originator = client_name

        configure = getattr(_session, "configure_initialize_state", None)
        if callable(configure):
            configure(
                client_info=client_info,
                capabilities=capabilities,
                experimental_api=experimental_api,
                required_human_approval=required_human_approval,
                explicit_gateway_oauth=explicit_gateway_oauth,
                request_attestation=request_attestation,
                mcp_server_openai_form_elicitation=mcp_form_elicitation,
                opt_out_notification_methods=opt_out_methods,
                extensions=extensions,
            )
        elif client_info:
            setattr(_session, "client_info", client_info)

        platform_family = "windows" if os.name == "nt" else "unix"
        if sys.platform == "darwin":
            platform_os = "macos"
        elif sys.platform == "win32":
            platform_os = "windows"
        else:
            platform_os = "linux"
        user_agent = (
            f"minicode-app-server/{_APP_SERVER_CLI_VERSION} ({client_name}; {client_version or '0.0.0'})"
            if client_name
            else f"minicode-app-server/{_APP_SERVER_CLI_VERSION}"
        )
        return {
            "userAgent": user_agent,
            "codexHome": str(STATE_ROOT.expanduser().resolve()),
            "platformFamily": platform_family,
            "platformOs": platform_os,
        }

    async def _capture_model_list_owner(self, cwd: Path, *, resolve_credentials: bool, config: Any = None):
        from copy import deepcopy

        # Config/account reloads replace the catalog owner before any fetch can
        # publish. Retained thread runtimes have their own request lifetimes.
        lock = getattr(self, "_model_list_runtime_lock", None)
        if lock is None:
            lock = self._model_list_runtime_lock = asyncio.Lock()
        owners = getattr(self, "_model_list_runtimes", None)
        if owners is None:
            owners = self._model_list_runtimes = {}
        async with lock:
            cfg = config or await to_thread_cancel_safe(load_config, cwd=cwd, resolve_credentials=resolve_credentials)
            settings = cfg.config_layer_stack.effective_config()
            previous = owners.get(cwd)
            if previous is not None and previous[0] == settings and previous[1].active:
                runtime = previous[1]
            else:
                if previous is not None:
                    previous[1].retire()
                runtime = await to_thread_cancel_safe(lambda: ModelRuntime(settings_snapshot=settings, cwd=cwd,
                    native_catalog_initialize=False))
                owners[cwd] = (deepcopy(settings), runtime)
            return cfg, settings, runtime

    async def handle_model_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from copy import deepcopy
        from backend.services.llm_provider_service import RefreshStrategy

        cwd_override, requested_provider, include_hidden, _start, limit = _resolve_model_list_params(
            params, validate_cursor=False
        )
        raw_strategy_camel = params.get("refreshStrategy")
        raw_strategy_snake = params.get("refresh_strategy")
        if (
            raw_strategy_camel is not None
            and raw_strategy_snake is not None
            and str(raw_strategy_camel).strip().lower() != str(raw_strategy_snake).strip().lower()
        ):
            raise JsonRpcError(INVALID_PARAMS, "Conflicting refreshStrategy and refresh_strategy parameters")
        raw_strategy = raw_strategy_camel if raw_strategy_camel is not None else raw_strategy_snake
        try:
            refresh_strategy = RefreshStrategy.parse(raw_strategy, default=RefreshStrategy.ONLINE_IF_UNCACHED)
        except ValueError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        raw_originator = params.get("originator")
        if raw_originator is not None and (not isinstance(raw_originator, str) or not raw_originator.strip()):
            raise JsonRpcError(INVALID_PARAMS, f"Invalid originator: {raw_originator!r}")
        originator = raw_originator.strip() if isinstance(raw_originator, str) else None

        cwd = (Path(cwd_override).expanduser() if cwd_override is not None else self.default_workspace).resolve()
        need_credentials = refresh_strategy in {RefreshStrategy.ONLINE, RefreshStrategy.ONLINE_IF_UNCACHED}
        cfg, settings, runtime = await AppServerService._capture_model_list_owner(self, cwd,
            resolve_credentials=need_credentials)
        active_provider = get_active_provider_id(settings) or str(getattr(cfg.llm, "provider", "") or "openai")
        provider_id = requested_provider or active_provider
        temporary_runtime = requested_provider is not None and requested_provider != active_provider
        if temporary_runtime:
            from backend.services.llm_provider_service import NoopModelsCache
            runtime = await to_thread_cancel_safe(lambda: ModelRuntime(settings_snapshot=settings, cwd=cwd,
                native_catalog_initialize=False, native_models_cache=NoopModelsCache()))
        try:
            provider_def = runtime.get_provider(provider_id)
            if requested_provider is not None and provider_def is None:
                raise JsonRpcError(INVALID_PARAMS, f"Unknown model provider: {provider_id}")
            definitions = list(provider_def.models) if provider_def is not None else []

            # The provider's catalog owns auth, routing, identity and metadata. A
            # settings-form draft is a separate request and cannot be this consumer.
            try:
                definitions = list(await runtime.refresh_native_models(
                    provider_id, strategy=refresh_strategy, originator=originator))
            except Exception:
                if not runtime.active:
                    raise JsonRpcError(INVALID_REQUEST, "Model provider settings changed while fetching the model list") from None
                # Native refresh failures preserve the last successful snapshot;
                # explicit catalog access denial has already invalidated it.
                definitions = list(await runtime.refresh_native_models(provider_id,
                    strategy=RefreshStrategy.IN_MEMORY, originator=originator))

            configured_default_model, configured_effort = _provider_default_selection(
                provider_id,
                cfg,
                settings,
                active_provider=active_provider,
            )

            native_catalog = runtime._native_catalog(provider_id, originator=originator)
            native_records = native_catalog.selected_models() if native_catalog is not None else None
            if native_records is not None:
                _info, credential, _auth = runtime._capture_native_catalog(provider_id)
                backend_auth = (credential or {}).get("auth_mode") in {
                    "chatgpt", "chatgptAuthTokens", "headers", "agentIdentity", "personalAccessToken"}
                definitions = sorted((item for item in definitions if backend_auth or item.extra.get("supported_in_api", False)),
                    key=lambda item: item.extra["priority"])

            visible_items: list[tuple[Any, bool]] = []
            for item in definitions:
                is_hidden = _model_is_hidden(item)
                if not include_hidden and is_hidden:
                    continue
                visible_items.append((item, is_hidden))

            filtered_ids = {item.id for item, _ in visible_items}
            default_id = configured_default_model if native_records is None and configured_default_model in filtered_ids else ""
            if not default_id and visible_items:
                default_id = next((item.id for item, is_hidden in visible_items if not is_hidden), visible_items[0][0].id)
            if native_records is not None and provider_id == "openai" and native_catalog.uses_provider_order():
                # model_catalog.rs preserves first-party provider response order;
                # the default remains the highest-priority visible preset.
                positions = {record["slug"]: index for index, record in enumerate(native_records)}
                visible_items.sort(key=lambda value: positions[value[0].id])

            projected: list[dict[str, Any]] = []
            for item, is_hidden in visible_items:
                extra = item.extra if isinstance(getattr(item, "extra", None), Mapping) else {}
                levels = list(model_thinking_levels(item, configured_reasoning_effort=configured_effort))
                default_effort = default_model_thinking_level(item, levels) or (levels[0] if levels else "off")
                if native_records is not None:
                    levels = [value["effort"] for value in extra["supported_reasoning_levels"]]
                    default_effort = extra.get("default_reasoning_level") or "none"
                upgrade = extra.get("upgrade") if native_records is not None else None
                retirement_at = None
                if upgrade is not None and upgrade.get("retirement_at") is not None:
                    retirement_at = int(datetime.fromisoformat(upgrade["retirement_at"].replace("Z", "+00:00")).timestamp())
                projected.append(
                    {
                        "id": item.id,
                        "model": item.id,
                        "provider": item.provider or provider_id,
                        "displayName": item.name if native_records is not None else str(item.name or item.id).strip() or item.id,
                        "description": (extra.get("description") or "") if native_records is not None else str(extra.get("description") or "").strip(),
                        "hidden": is_hidden,
                        "isDefault": item.id == default_id,
                        "supportedReasoningEfforts": [
                            {"reasoningEffort": level, "description": next((value["description"]
                                for value in extra.get("supported_reasoning_levels", []) if value["effort"] == level), "")}
                            for level in levels
                        ],
                        "defaultReasoningEffort": default_effort,
                        "inputModalities": list(item.input) if native_records is not None or item.input else ["text"],
                        **({"supportsPersonality": False, "modelSpecialty": extra.get("model_specialty"),
                            "multiAgentVersion": extra.get("multi_agent_version"),
                            "additionalSpeedTiers": deepcopy(extra["additional_speed_tiers"]),
                            "serviceTiers": deepcopy(extra["service_tiers"]),
                            "defaultServiceTier": extra.get("default_service_tier"),
                            "availableAccessPrograms": deepcopy(extra.get("available_access_programs")),
                            "availabilityNux": deepcopy(extra.get("availability_nux")),
                            "upgrade": (upgrade or {}).get("model"),
                            "upgradeInfo": {"model": upgrade["model"], "upgradeCopy": None, "modelLink": None,
                                "migrationMarkdown": upgrade["migration_markdown"], "retirementAt": retirement_at}
                                if upgrade is not None else None}
                           if native_records is not None else {}),
                    }
                )

            total = len(projected)
            # codex-rs catalog_processor.rs:328-348 returns empty before cursor parsing when total == 0.
            if total == 0:
                return {"data": [], "nextCursor": None}
            raw_cursor = params.get("cursor")
            if raw_cursor is None:
                start = 0
            elif not raw_cursor or not raw_cursor.isascii() or not raw_cursor.isdigit():
                raise JsonRpcError(INVALID_REQUEST, f"invalid cursor: {raw_cursor}")
            else:
                start = int(raw_cursor)
            if start > total:
                raise JsonRpcError(INVALID_REQUEST, f"cursor {start} exceeds total models {total}")
            if start == total:
                return {"data": [], "nextCursor": None}
            if limit is None:
                return {"data": projected[start:], "nextCursor": None}
            end = min(start + limit, total)
            next_cursor = str(end) if end < total else None
            return {"data": projected[start:end], "nextCursor": next_cursor}
        finally:
            if temporary_runtime:
                runtime.retire()

    async def handle_experimental_feature_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from backend.feature_flags import experimental_feature_list_entries

        if not isinstance(params, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "params must be an object")
        raw_thread_id = params.get("threadId")
        if raw_thread_id is not None:
            # codex-rs catalog_processor.rs:386-393 validates thread_id format and returns INVALID_REQUEST.
            if not isinstance(raw_thread_id, str):
                raise JsonRpcError(INVALID_PARAMS, "threadId must be a string")
            if not raw_thread_id.strip():
                raise JsonRpcError(INVALID_REQUEST, "invalid thread id: threadId must not be empty")
            thread_id = raw_thread_id.strip()
            try:
                record = await to_thread_cancel_safe(self.repository.get_conversation, thread_id)
            except ValueError as exc:
                if _UUID_THREAD_ID_RE.fullmatch(thread_id):
                    raise JsonRpcError(INVALID_REQUEST, f"thread not found: {thread_id}") from exc
                raise JsonRpcError(INVALID_REQUEST, f"invalid thread id: {exc}") from exc
            if record is None:
                raise JsonRpcError(INVALID_REQUEST, f"thread not found: {thread_id}")
            raw_cwd = str(getattr(record, "execution_cwd", "") or getattr(record, "workspace_root", "") or "").strip()
            cwd = Path(raw_cwd) if raw_cwd and not raw_cwd.startswith("file:") else Path(self.default_workspace)
        else:
            raw_cwd = params.get("cwd")
            cwd = Path(str(raw_cwd).strip()) if isinstance(raw_cwd, str) and raw_cwd.strip() else Path(self.default_workspace)

        stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=cwd)
        entries = experimental_feature_list_entries(
            stack.effective_config(),
            managed_requirements=stack.requirements.feature_requirements,
        )
        total = len(entries)
        if total == 0:
            return {"data": [], "nextCursor": None}

        raw_limit = params.get("limit")
        if raw_limit is not None:
            if isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or raw_limit < 0:
                raise JsonRpcError(INVALID_PARAMS, "limit must be a non-negative integer")
            effective_limit = min(max(1, raw_limit), total)
        else:
            effective_limit = total

        raw_cursor = params.get("cursor")
        if raw_cursor is not None:
            # codex-rs catalog_processor.rs:451-457 parses cursor as Rust usize (strict ASCII digits).
            if not isinstance(raw_cursor, str):
                raise JsonRpcError(INVALID_PARAMS, f"invalid cursor: {raw_cursor!r}")
            if not raw_cursor or not raw_cursor.isascii() or not raw_cursor.isdigit():
                raise JsonRpcError(INVALID_REQUEST, f"invalid cursor: {raw_cursor}")
            start = int(raw_cursor)
        else:
            start = 0

        if start > total:
            raise JsonRpcError(INVALID_REQUEST, f"cursor {start} exceeds total feature flags {total}")

        end = min(start + effective_limit, total)
        next_cursor = str(end) if end < total else None
        return {"data": entries[start:end], "nextCursor": next_cursor}

    async def handle_experimental_feature_enablement_set(
        self,
        params: dict[str, Any],
        _session: JsonRpcSession,
    ) -> dict[str, Any]:
        if not isinstance(params, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "params must be an object")
        raw_enablement = params.get("enablement")
        if not isinstance(raw_enablement, dict):
            raise JsonRpcError(INVALID_PARAMS, "enablement must be an object mapping feature names to booleans")
        if not raw_enablement:
            return {"enablement": {}}

        from backend import config as backend_config
        from backend.feature_flags import DEFAULT_FEATURE_FLAGS, normalize_feature_name
        from backend.hooks.runtime import run_config_change_hook
        from backend.services.feature_flag_settings_service import (
            FeatureFlagSettingsError,
            update_feature_flag_settings,
        )

        # codex-rs config_processor.rs:321-338 warns and drops unknown/invalid keys rather than erroring.
        updates: dict[str, bool] = {}
        invalid_keys: list[str] = []
        for key, value in raw_enablement.items():
            if not isinstance(key, str):
                raise JsonRpcError(INVALID_PARAMS, "Feature names must be strings")
            if not isinstance(value, bool):
                raise JsonRpcError(INVALID_PARAMS, f"Feature enablement for '{key}' must be a boolean")
            if not key or normalize_feature_name(key) not in DEFAULT_FEATURE_FLAGS:
                invalid_keys.append(key)
                continue
            updates[key] = value
        if invalid_keys:
            logger.warning(
                "ignoring invalid experimental feature enablement keys: %s",
                ", ".join(invalid_keys),
            )
        if not updates:
            return {"enablement": {}}

        try:
            result = await update_feature_flag_settings(
                updates,
                settings_file=backend_config.SETTINGS_FILE,
                config_change_hook=run_config_change_hook,
            )
        except FeatureFlagSettingsError as exc:
            code = INVALID_PARAMS if exc.status_code == 400 else INVALID_REQUEST
            raise JsonRpcError(code, str(exc), data={"statusCode": exc.status_code}) from exc

        effective = result.get("effective", {})
        applied = {
            name: bool(effective.get(normalize_feature_name(name), {}).get("enabled", value))
            for name, value in updates.items()
        }
        return {"enablement": applied}

    async def handle_permission_profile_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from backend.permissions.profiles import build_permission_profile_catalog

        if not isinstance(params, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "params must be an object")
        raw_cwd = params.get("cwd")
        if raw_cwd is not None and not isinstance(raw_cwd, str):
            raise JsonRpcError(INVALID_PARAMS, "cwd must be a string")
        cwd = Path(raw_cwd.strip()) if isinstance(raw_cwd, str) and raw_cwd.strip() else Path(self.default_workspace)
        stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=cwd)
        catalog = build_permission_profile_catalog(stack)
        total = len(catalog)
        if total == 0:
            return {"data": [], "nextCursor": None}

        raw_limit = params.get("limit")
        if raw_limit is not None:
            if isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or raw_limit < 0:
                raise JsonRpcError(INVALID_PARAMS, "limit must be a non-negative integer")
            effective_limit = min(max(1, raw_limit), total)
        else:
            effective_limit = total

        raw_cursor = params.get("cursor")
        if raw_cursor is not None:
            # codex-rs catalog_processor.rs:514-519 parses cursor as Rust usize (strict ASCII digits).
            if not isinstance(raw_cursor, str):
                raise JsonRpcError(INVALID_PARAMS, f"invalid cursor: {raw_cursor!r}")
            if not raw_cursor or not raw_cursor.isascii() or not raw_cursor.isdigit():
                raise JsonRpcError(INVALID_REQUEST, f"invalid cursor: {raw_cursor}")
            start = int(raw_cursor)
        else:
            start = 0

        if start > total:
            raise JsonRpcError(INVALID_REQUEST, f"cursor {start} exceeds total permission profiles {total}")

        end = min(start + effective_limit, total)
        next_cursor = str(end) if end < total else None
        return {"data": catalog[start:end], "nextCursor": next_cursor}

    @staticmethod
    def _hook_event_name_v2(raw_event: Any) -> str:
        token = str(getattr(raw_event, "value", raw_event) or "").strip()
        if not token:
            return ""
        if "_" not in token and "-" not in token:
            return token[:1].lower() + token[1:]
        parts = [p for p in token.replace("-", "_").split("_") if p]
        if not parts:
            return token
        return parts[0].lower() + "".join(p[:1].upper() + p[1:].lower() for p in parts[1:])

    @staticmethod
    def _hook_source_v2(raw_source: Any) -> str:
        token = str(getattr(raw_source, "value", raw_source) or "unknown").strip().lower()
        mapping = {
            "system": "system",
            "user": "user",
            "project": "project",
            "mdm": "mdm",
            "session_flags": "sessionFlags",
            "plugin": "plugin",
            "managed_requirements": "cloudRequirements",
            "policy": "cloudManagedConfig",
            "enterprise_managed": "cloudManagedConfig",
            "legacy_managed_config_file": "legacyManagedConfigFile",
            "legacy_managed_config_mdm": "legacyManagedConfigMdm",
            "unknown": "unknown",
        }
        return mapping.get(token, "unknown")

    @staticmethod
    def _hook_trust_status_v2(raw_trust: Any) -> str:
        token = str(getattr(raw_trust, "value", raw_trust) or "untrusted").strip().lower()
        if token in {"managed", "untrusted", "trusted", "modified"}:
            return token
        return "untrusted"

    @classmethod
    def _serialize_hook_metadata(
        cls,
        entry: Any,
        *,
        disabled_reason: str = "",
        environment_id: str | None = None,
    ) -> dict[str, Any]:
        from backend.hooks.runners import _entry_timeout_seconds

        raw_htype = str(getattr(entry, "handler_type", "command") or "command").strip().lower()
        raw_timeout = getattr(entry, "timeout_seconds", None)
        if raw_timeout is not None:
            timeout_sec = max(0, int(round(float(raw_timeout))))
        else:
            try:
                timeout_sec = max(0, int(round(float(_entry_timeout_seconds(entry, getattr(entry, "event", ""))))))
            except Exception:
                timeout_sec = 600
        is_managed = bool(getattr(entry, "is_managed", False))
        effective_enabled = bool(getattr(entry, "enabled", True)) and (not disabled_reason or is_managed)
        metadata: dict[str, Any] = {
            "key": str(getattr(entry, "key", "") or ""),
            "eventName": cls._hook_event_name_v2(getattr(entry, "event", "")),
        }
        if raw_htype in {"mcp_tool", "mcptool"}:
            metadata["handlerType"] = "mcpTool"
            metadata["server"] = str(getattr(entry, "server", "") or "")
            metadata["tool"] = str(getattr(entry, "tool", "") or "")
        elif raw_htype == "prompt":
            metadata["handlerType"] = "prompt"
        elif raw_htype == "agent":
            metadata["handlerType"] = "agent"
        elif raw_htype == "http":
            metadata["handlerType"] = "http"
            metadata["url"] = str(getattr(entry, "url", "") or "")
        else:
            metadata["handlerType"] = "command"
            metadata["command"] = str(getattr(entry, "command", "") or "")
            metadata["async"] = bool(getattr(entry, "run_async", False))
        matcher = getattr(entry, "matcher", None)
        status_message = getattr(entry, "status_message", None)
        plugin_id = getattr(entry, "plugin_id", None)
        resolved_env_id = environment_id or getattr(entry, "environment_id", None) or None
        metadata.update({
            "matcher": str(matcher) if matcher is not None else None,
            "timeoutSec": timeout_sec,
            "statusMessage": str(status_message) if status_message else None,
            "additionalContextLimit": getattr(entry, "additional_context_limit", None),
            "sourcePath": str(getattr(entry, "source_path", "") or ""),
            "source": cls._hook_source_v2(getattr(entry, "source", "unknown")),
            "pluginId": str(plugin_id) if plugin_id else None,
            "environmentId": str(resolved_env_id) if resolved_env_id else None,
            "displayOrder": int(getattr(entry, "display_order", 0) or 0),
            "enabled": effective_enabled,
            "isManaged": is_managed,
            "currentHash": str(getattr(entry, "current_hash", "") or ""),
            "trustStatus": cls._hook_trust_status_v2(getattr(entry, "trust_status", "untrusted")),
        })
        return metadata

    def _collect_hooks_list_entry(
        self,
        cwd: Path,
        *,
        thread_runtime: Any | None = None,
    ) -> dict[str, Any]:
        from backend.workspace.trust import is_workspace_trusted

        try:
            trusted = bool(is_workspace_trusted(cwd))
            stack = load_config_layer_stack(cwd=cwd)
            snap = discover_hook_snapshot(
                config_stack=stack,
                workspace_root=cwd,
                workspace_trusted=trusted,
                verify_plugin_content=True,
            )
        except Exception as exc:
            return {
                "cwd": str(cwd),
                "hooks": [],
                "warnings": [],
                "errors": [{"path": str(cwd), "message": str(exc)}],
            }
        disabled_reason = str(getattr(snap, "disabled_reason", "") or "")
        hooks_out: list[dict[str, Any]] = [
            self._serialize_hook_metadata(entry, disabled_reason=disabled_reason)
            for entry in getattr(snap, "entries", ())
            if not getattr(entry, "builtin", False)
        ]
        # When querying a loaded thread, also include hooks bound to its active environments,
        # strictly honoring global/managed disable_all_hooks and managed-only gates.
        thread_envs = getattr(thread_runtime, "thread_environments", None) if thread_runtime is not None else None
        effective_cfg = stack.effective_config() if stack is not None else {}
        requirements = getattr(stack, "requirements", None) if stack is not None else None
        env_hooks_blocked = bool(disabled_reason) or (
            requirements is not None
            and (
                getattr(requirements, "disable_all_hooks", None) is True
                or getattr(requirements, "allow_managed_hooks_only", None) is True
            )
        ) or (
            isinstance(effective_cfg, Mapping)
            and (
                effective_cfg.get("disable_all_hooks") is True
                or effective_cfg.get("allow_managed_hooks_only") is True
            )
        )
        if thread_envs is not None and not env_hooks_blocked:
            from backend.hooks.environment import collect_environment_hook_definitions

            env_items: list[Any] = []
            turn_envs_fn = getattr(thread_envs, "turn_environments", None)
            if callable(turn_envs_fn):
                env_items.extend(turn_envs_fn())
            attached = getattr(thread_envs, "attached", None)
            if isinstance(attached, Mapping):
                env_items.extend(attached.values())
            for defn, env_id in collect_environment_hook_definitions(env_items, start_order=len(hooks_out)):
                hooks_out.append(
                    self._serialize_hook_metadata(defn, environment_id=env_id)
                )
        return {
            "cwd": str(cwd),
            "hooks": hooks_out,
            "warnings": [str(w) for w in getattr(snap, "warnings", ())],
            "errors": [
                {"path": str(getattr(err, "path", "") or ""), "message": str(getattr(err, "message", "") or "")}
                for err in getattr(snap, "errors", ())
            ],
        }

    async def handle_hooks_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        raw_cwds = params.get("cwds")
        parsed_cwds: list[Path] = []
        if raw_cwds is not None:
            if not isinstance(raw_cwds, list) or not all(isinstance(item, str) and item.strip() for item in raw_cwds):
                raise JsonRpcError(INVALID_PARAMS, "cwds must be an array of non-empty path strings")
            parsed_cwds = [Path(item.strip()).expanduser().resolve() for item in raw_cwds]

        raw_thread_id = params.get("threadId")
        thread_id: str | None = None
        if raw_thread_id is not None:
            if not isinstance(raw_thread_id, str) or not raw_thread_id.strip():
                raise JsonRpcError(INVALID_REQUEST, "invalid thread id: threadId must be a non-empty string")
            thread_id = raw_thread_id.strip()

        if thread_id is not None and parsed_cwds:
            raise JsonRpcError(INVALID_REQUEST, "specify either threadId or cwds")

        if thread_id is not None:
            try:
                record = await to_thread_cancel_safe(self.repository.get_conversation, thread_id)
            except ValueError as exc:
                raise JsonRpcError(INVALID_REQUEST, f"invalid thread id: {exc}") from exc
            if record is None:
                raise JsonRpcError(INVALID_REQUEST, f"thread not found: {thread_id}")
            thread_cwd = Path(record.workspace_root or self.default_workspace).expanduser().resolve()
            thread_runtime = self._thread_runtimes.get((self._store_id(), thread_id))
            entry = await to_thread_cancel_safe(
                self._collect_hooks_list_entry,
                thread_cwd,
                thread_runtime=thread_runtime,
            )
            return {"data": [entry]}

        if not parsed_cwds:
            raw_legacy_cwd = params.get("cwd")
            if isinstance(raw_legacy_cwd, str) and raw_legacy_cwd.strip():
                parsed_cwds = [Path(raw_legacy_cwd.strip()).expanduser().resolve()]
            else:
                parsed_cwds = [self.default_workspace.resolve()]

        entries: list[dict[str, Any]] = []
        for cwd in parsed_cwds:
            entry = await to_thread_cancel_safe(self._collect_hooks_list_entry, cwd)
            entries.append(entry)
        return {"data": entries}

    @staticmethod
    def _config_layer_source_payload(source: Any) -> dict[str, Any]:
        kind = str(getattr(source, "kind", "") or "user")
        if kind == "mdm":
            return {
                "type": "mdm",
                "domain": getattr(source, "domain", "") or "",
                "key": getattr(source, "key", "") or "",
            }
        if kind == "system":
            return {"type": "system", "file": getattr(source, "file", "") or ""}
        if kind == "user":
            payload: dict[str, Any] = {"type": "user", "file": getattr(source, "file", "") or ""}
            if getattr(source, "profile", ""):
                payload["profile"] = source.profile
            return payload
        if kind == "project":
            folder = getattr(source, "project_config_folder", "") or ""
            return {
                "type": "project",
                "dotCodexFolder": folder,
                "file": str(Path(folder) / "config.toml") if folder else "",
            }
        if kind == "session_flags":
            return {"type": "sessionFlags"}
        if kind == "legacy_managed_config_file":
            return {"type": "legacyManagedConfigTomlFromFile", "file": getattr(source, "file", "") or ""}
        if kind == "legacy_managed_config_mdm":
            return {"type": "legacyManagedConfigTomlFromMdm"}
        return {
            "type": kind,
            "file": getattr(source, "file", "") or None,
            "name": getattr(source, "name", "") or None,
            "id": getattr(source, "source_id", "") or None,
        }

    @staticmethod
    def _config_layer_file_path(source: Any) -> str | None:
        kind = str(getattr(source, "kind", "") or "")
        if kind == "project":
            folder = getattr(source, "project_config_folder", "") or ""
            return str((Path(folder) / "config.toml").resolve()) if folder else None
        raw_file = getattr(source, "file", "") or ""
        return str(Path(raw_file).expanduser().resolve()) if raw_file else None

    async def handle_config_read(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        raw_cwd = params.get("cwd")
        cwd = Path(raw_cwd.strip()).expanduser().resolve() if isinstance(raw_cwd, str) and raw_cwd.strip() else self.default_workspace
        include_layers = bool(params.get("includeLayers", False))
        stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=cwd)
        origins_map: dict[str, dict[str, Any]] = {}
        for key_path, meta in sorted(stack.origins().items()):
            origins_map[key_path] = {
                "name": self._config_layer_source_payload(meta.source),
                "version": meta.version,
            }
        layers_payload: list[dict[str, Any]] | None = None
        if include_layers:
            layers_payload = [
                {
                    "name": self._config_layer_source_payload(layer.source),
                    "version": layer.version,
                    "config": dict(layer.config),
                    "disabledReason": layer.disabled_reason,
                    "filePath": self._config_layer_file_path(layer.source),
                }
                for layer in stack.get_layers(include_disabled=True)
            ]
        if stack.config_warnings or stack.deprecation_notices:
            emitted = getattr(_session, "_emitted_config_diagnostics", None)
            if emitted is None:
                emitted = set()
                setattr(_session, "_emitted_config_diagnostics", emitted)
            if stack.fingerprint not in emitted:
                emitted.add(stack.fingerprint)
                for warning in stack.config_warnings:
                    await _session.notify(
                        "configWarning",
                        {
                            "summary": warning.get("summary", ""),
                            "details": warning.get("details"),
                            "path": warning.get("path"),
                        },
                    )
                for notice in stack.deprecation_notices:
                    await _session.notify(
                        "deprecationNotice",
                        {
                            "summary": notice.get("summary", ""),
                            "details": notice.get("details"),
                        },
                    )
        effective_cfg = dict(stack.effective_config())
        effective_cfg.setdefault("file_opener", "vscode")
        effective_cfg.setdefault("hide_agent_reasoning", False)
        effective_cfg.setdefault("show_raw_agent_reasoning", False)
        effective_cfg.setdefault("suppress_unstable_features_warning", False)
        effective_cfg.setdefault("check_for_update_on_startup", True)
        if "audio" in effective_cfg and isinstance(effective_cfg.get("audio"), Mapping):
            effective_cfg["audio"] = dict(effective_cfg["audio"])
        return {
            "config": effective_cfg,
            "origins": origins_map,
            "layers": layers_payload,
        }

    async def _apply_config_writes(
        self,
        edits: list[dict[str, Any]],
        *,
        file_path: Any = None,
        expected_version: Any = None,
        reload_user_config: bool = True,
        cwd: Path | None = None,
    ) -> dict[str, Any]:
        import tomlkit
        from backend import config as backend_config
        from backend.application_network import reload_application_config
        from backend.atomic_io import atomic_write_text, file_mutation_locks
        from backend.config_layers import ConfigLayer, ConfigLayerSource, _PROJECT_LOCAL_CONFIG_DENYLIST
        from backend.config_requirements import RequirementViolation
        from backend.feature_flags import normalize_feature_name
        from backend.hooks.runtime import ConfigChangeHookBlocked, raise_if_config_change_blocked, run_config_change_hook

        def _write_error(code: int, message: str, error_code: str, extra: dict[str, Any] | None = None) -> JsonRpcError:
            payload: dict[str, Any] = {"configWriteErrorCode": error_code}
            if extra:
                payload.update(extra)
            return JsonRpcError(code, message, data=payload)

        if not isinstance(edits, list) or not edits:
            # config_processor.rs:947-953 maps ConfigWriteErrorCode errors to invalid_request.
            raise _write_error(INVALID_REQUEST, "At least one config edit is required", "configValidationError")

        effective_cwd = (cwd or self.default_workspace).resolve()
        stack_before = await to_thread_cancel_safe(load_config_layer_stack, cwd=effective_cwd)
        user_settings = backend_config.SETTINGS_FILE.resolve()
        project_config_toml = (effective_cwd / ".minicode" / "config.toml").resolve()

        # Only expose paths actually loaded by `config_layers.py` (never black-hole
        # `~/.minicode/config.toml` or `<cwd>/.minicode/settings.json`).
        writable_paths: dict[Path, tuple[str, ConfigLayerSource]] = {
            user_settings: ("json", ConfigLayerSource("user", file=str(user_settings))),
        }
        readonly_paths: set[Path] = set()
        if stack_before.project_trusted:
            writable_paths[project_config_toml] = (
                "toml",
                ConfigLayerSource("project", project_config_folder=str(project_config_toml.parent)),
            )
        else:
            # Untrusted workspace cannot be written even before `.minicode/` exists.
            readonly_paths.add(project_config_toml)

        for layer in stack_before.get_layers(include_disabled=True):
            layer_fp = self._config_layer_file_path(layer.source)
            if not layer_fp:
                continue
            resolved_fp = Path(layer_fp).resolve()
            if layer.source.kind in {"system", "mdm", "enterprise_managed", "policy", "legacy_managed_config_file"}:
                readonly_paths.add(resolved_fp)
                writable_paths.pop(resolved_fp, None)
            elif layer.source.kind == "project":
                if layer.is_disabled or not stack_before.project_trusted:
                    readonly_paths.add(resolved_fp)
                    writable_paths.pop(resolved_fp, None)
                else:
                    writable_paths[resolved_fp] = ("toml", layer.source)
            elif layer.source.kind == "user":
                fmt = "toml" if resolved_fp.suffix.lower() == ".toml" else "json"
                writable_paths[resolved_fp] = (fmt, layer.source)

        if file_path is None or (isinstance(file_path, str) and not file_path.strip()):
            target_path = user_settings
        else:
            if not isinstance(file_path, str):
                raise _write_error(INVALID_PARAMS, "filePath must be a string", "configValidationError")
            candidate = Path(file_path.strip()).expanduser().resolve()
            if candidate in readonly_paths:
                raise _write_error(
                    INVALID_REQUEST,
                    f"Config layer is read-only: {file_path}",
                    "configLayerReadonly",
                    {"filePath": str(candidate)},
                )
            if candidate not in writable_paths:
                raise _write_error(
                    INVALID_REQUEST,
                    f"Unsupported config filePath: {file_path}",
                    "configPathNotFound",
                    {"filePath": str(candidate)},
                )
            target_path = candidate

        target_format, target_source = writable_paths[target_path]

        def _validate_mcp_server_identity(srv_name: str, req_entry: Any, cand_fields: Mapping[str, Any]) -> None:
            if not isinstance(req_entry, Mapping):
                return
            req_identity = req_entry.get("identity") if isinstance(req_entry.get("identity"), Mapping) else req_entry
            req_cmd = req_identity.get("command")
            req_url = req_identity.get("url")
            if isinstance(req_cmd, str) and req_cmd.strip():
                if "url" in cand_fields and cand_fields.get("url") is not None:
                    raise RequirementViolation(
                        f"mcp_servers.{srv_name}.url",
                        cand_fields.get("url"),
                        {"command": req_cmd},
                        requirements.source_for("mcp_servers"),
                    )
                if "command" in cand_fields and str(cand_fields.get("command") or "").strip() != req_cmd.strip():
                    raise RequirementViolation(
                        f"mcp_servers.{srv_name}.command",
                        cand_fields.get("command"),
                        req_cmd,
                        requirements.source_for("mcp_servers"),
                    )
            if isinstance(req_url, str) and req_url.strip():
                if "command" in cand_fields and cand_fields.get("command") is not None:
                    raise RequirementViolation(
                        f"mcp_servers.{srv_name}.command",
                        cand_fields.get("command"),
                        {"url": req_url},
                        requirements.source_for("mcp_servers"),
                    )
                if "url" in cand_fields and str(cand_fields.get("url") or "").strip() != req_url.strip():
                    raise RequirementViolation(
                        f"mcp_servers.{srv_name}.url",
                        cand_fields.get("url"),
                        req_url,
                        requirements.source_for("mcp_servers"),
                    )

        parsed_edits: list[tuple[list[str], Any, str]] = []
        requirements = stack_before.requirements
        for raw_edit in edits:
            if not isinstance(raw_edit, Mapping):
                raise _write_error(INVALID_PARAMS, "Each config edit must be an object", "configValidationError")
            raw_key_path = raw_edit.get("keyPath")
            if not isinstance(raw_key_path, str) or not raw_key_path.strip():
                raise _write_error(INVALID_PARAMS, "keyPath must be a non-empty string", "configValidationError")
            segments = raw_key_path.strip().split(".")
            if any(not seg or seg in _FORBIDDEN_CONFIG_KEY_SEGMENTS for seg in segments):
                raise _write_error(INVALID_REQUEST, f"Invalid config keyPath: {raw_key_path}", "configValidationError")
            strategy = str(raw_edit.get("mergeStrategy") or "upsert").strip().lower()
            if strategy not in {"upsert", "replace"}:
                raise _write_error(INVALID_REQUEST, f"Unsupported mergeStrategy: {strategy}", "configValidationError")
            value = raw_edit.get("value")

            if target_source.kind == "project" and segments[0] in _PROJECT_LOCAL_CONFIG_DENYLIST:
                raise _write_error(
                    INVALID_REQUEST,
                    f"Project config cannot modify restricted key: {segments[0]}",
                    "configValidationError",
                    {"keyPath": raw_key_path},
                )

            # Enforce managed requirements across features, approval/sandbox/web_search, mcp_servers, network.
            try:
                if segments[0] == "features":
                    if len(segments) == 2 and isinstance(value, bool):
                        requirements.ensure_feature_value(normalize_feature_name(segments[1]), value)
                    elif len(segments) == 1 and isinstance(value, Mapping):
                        for feat_key, feat_val in value.items():
                            if isinstance(feat_val, bool):
                                requirements.ensure_feature_value(normalize_feature_name(str(feat_key)), feat_val)
                elif segments == ["approval_policy"] and value is not None:
                    requirements.ensure_approval_policy(value)
                elif segments == ["sandbox_mode"] and value is not None:
                    allowed_sandbox = requirements.value_for("allowed_sandbox_modes")
                    if isinstance(allowed_sandbox, list) and value not in allowed_sandbox:
                        raise RequirementViolation(
                            "sandbox_mode", value, allowed_sandbox, requirements.source_for("allowed_sandbox_modes")
                        )
                elif segments == ["web_search"] and value is not None:
                    allowed_search = requirements.value_for("allowed_web_search_modes")
                    if isinstance(allowed_search, list) and value != "disabled" and value not in allowed_search:
                        raise RequirementViolation(
                            "web_search", value, allowed_search, requirements.source_for("allowed_web_search_modes")
                        )
                elif (
                    segments == ["sandbox_workspace_write", "network_access"]
                    or (segments == ["sandbox_workspace_write"] and isinstance(value, Mapping) and "network_access" in value)
                    or (segments[0] == "network")
                ):
                    net_reqs = requirements.network_constraints
                    if net_reqs.get("enabled") is False:
                        requested_enable = (
                            value is True
                            if segments == ["sandbox_workspace_write", "network_access"]
                            else (value.get("network_access") is True if segments == ["sandbox_workspace_write"] else (value.get("enabled") is True if isinstance(value, Mapping) else value is True))
                        )
                        if requested_enable:
                            raise RequirementViolation(
                                ".".join(segments), True, False, requirements.source_for("network")
                            )
                elif segments[0] == "mcp_servers":
                    req_mcp = requirements.value_for("mcp_servers")
                    if isinstance(req_mcp, Mapping):
                        if len(segments) == 2:
                            srv_name = segments[1]
                            # Allow deleting (`None`) non-allowlisted legacy MCP servers.
                            if value is not None:
                                if srv_name not in req_mcp:
                                    raise RequirementViolation(
                                        f"mcp_servers.{srv_name}",
                                        srv_name,
                                        sorted(req_mcp.keys()),
                                        requirements.source_for("mcp_servers"),
                                    )
                                if isinstance(value, Mapping):
                                    _validate_mcp_server_identity(srv_name, req_mcp[srv_name], value)
                        elif len(segments) >= 3:
                            srv_name = segments[1]
                            if value is not None:
                                if srv_name not in req_mcp:
                                    raise RequirementViolation(
                                        f"mcp_servers.{srv_name}",
                                        srv_name,
                                        sorted(req_mcp.keys()),
                                        requirements.source_for("mcp_servers"),
                                    )
                                _validate_mcp_server_identity(srv_name, req_mcp[srv_name], {segments[2]: value})
                        elif len(segments) == 1 and isinstance(value, Mapping):
                            for srv_name, srv_val in value.items():
                                if srv_val is None:
                                    continue
                                if srv_name not in req_mcp:
                                    raise RequirementViolation(
                                        f"mcp_servers.{srv_name}",
                                        srv_name,
                                        sorted(req_mcp.keys()),
                                        requirements.source_for("mcp_servers"),
                                    )
                                if isinstance(srv_val, Mapping):
                                    _validate_mcp_server_identity(srv_name, req_mcp[srv_name], srv_val)
            except RequirementViolation as exc:
                raise _write_error(INVALID_REQUEST, str(exc), "configRequirementReadonly") from exc
            except ValueError as exc:
                raise _write_error(INVALID_REQUEST, str(exc), "configValidationError") from exc

            parsed_edits.append((segments, value, strategy))

        normalized_expected_version: str | None = None
        if expected_version is not None:
            if not isinstance(expected_version, str):
                raise _write_error(INVALID_PARAMS, "expectedVersion must be a string", "configValidationError")
            if expected_version.strip():
                normalized_expected_version = expected_version.strip()

        hook_source = "project_settings" if target_source.kind == "project" else "app_server_config"
        hook_result = await run_config_change_hook(source=hook_source, file_path=str(target_path))
        try:
            raise_if_config_change_blocked(hook_result, source=hook_source, file_path=str(target_path))
        except ConfigChangeHookBlocked as exc:
            raise _write_error(INVALID_REQUEST, str(exc), "configValidationError") from exc

        def _deep_merge(target: dict[str, Any], patch: Mapping[str, Any]) -> dict[str, Any]:
            merged = dict(target)
            for k, v in patch.items():
                if isinstance(v, Mapping) and isinstance(merged.get(k), dict):
                    merged[k] = _deep_merge(merged[k], v)
                else:
                    merged[k] = copy.deepcopy(v)
            return merged

        def _strip_none_for_toml(val: Any) -> Any:
            if isinstance(val, Mapping):
                return {str(k): _strip_none_for_toml(v) for k, v in val.items() if v is not None}
            if isinstance(val, list):
                return [_strip_none_for_toml(item) for item in val if item is not None]
            return copy.deepcopy(val)

        def _check_version_under_lock(raw_data: Mapping[str, Any]) -> None:
            if normalized_expected_version is None:
                return
            current_sha = _file_sha256(target_path)
            try:
                layer_ver = ConfigLayer(target_source, raw_data).version
            except Exception:
                layer_ver = ""
            if normalized_expected_version not in {current_sha, layer_ver}:
                # config_processor.rs:947-953 + config_manager_service.rs:341-348:
                # ConfigVersionConflict returns INVALID_REQUEST.
                raise _write_error(
                    INVALID_REQUEST,
                    "Config version mismatch",
                    "configVersionConflict",
                    {
                        "expectedVersion": normalized_expected_version,
                        "actualVersion": current_sha,
                        "actualLayerVersion": layer_ver,
                    },
                )

        def _snapshot_prior_file() -> tuple[bool, bytes | None]:
            with file_mutation_locks([target_path]):
                if target_path.exists():
                    return True, target_path.read_bytes()
                return False, None

        def _rollback_prior_file(existed: bool, prior_bytes: bytes | None) -> None:
            with file_mutation_locks([target_path]):
                if existed and prior_bytes is not None:
                    atomic_write_text(target_path, prior_bytes.decode("utf-8", errors="replace"))
                elif not existed and target_path.exists():
                    try:
                        target_path.unlink(missing_ok=True)
                    except OSError:
                        pass

        def _split_combined_hook_trust_hashes(container: Any) -> None:
            hooks_tbl = container.get("hooks") if isinstance(container, Mapping) else None
            states_tbl = hooks_tbl.get("state") if isinstance(hooks_tbl, Mapping) else None
            if not isinstance(states_tbl, Mapping):
                return
            for _hook_key, raw_state in list(states_tbl.items()):
                if not isinstance(raw_state, Mapping):
                    continue
                raw_hash = raw_state.get("trusted_hash")
                if isinstance(raw_hash, str) and "/" in raw_hash:
                    decl_hash, content_hash = raw_hash.split("/", 1)
                    if decl_hash and content_hash:
                        raw_state["trusted_hash"] = decl_hash
                        raw_state["trusted_content_hash"] = content_hash

        def _mutate_json(settings_data: dict[str, Any]) -> None:
            _check_version_under_lock(settings_data)
            for segments, value, strategy in parsed_edits:
                cursor: dict[str, Any] = settings_data
                for seg in segments[:-1]:
                    nxt = cursor.get(seg)
                    if not isinstance(nxt, dict):
                        nxt = {}
                        cursor[seg] = nxt
                    cursor = nxt
                leaf = segments[-1]
                if value is None:
                    cursor.pop(leaf, None)
                elif strategy == "upsert" and isinstance(value, Mapping) and isinstance(cursor.get(leaf), dict):
                    cursor[leaf] = _deep_merge(cursor[leaf], value)
                else:
                    cursor[leaf] = copy.deepcopy(value)
            _split_combined_hook_trust_hashes(settings_data)

        def _write_toml_atomic() -> None:
            with file_mutation_locks([target_path]):
                raw_text = target_path.read_text(encoding="utf-8") if target_path.exists() else ""
                doc = tomlkit.parse(raw_text)
                raw_unwrapped = doc.unwrap()
                _check_version_under_lock(raw_unwrapped)
                for segments, value, strategy in parsed_edits:
                    cursor: Any = doc
                    for seg in segments[:-1]:
                        nxt = cursor.get(seg)
                        if not isinstance(nxt, Mapping):
                            nxt = tomlkit.table()
                            cursor[seg] = nxt
                        cursor = nxt
                    leaf = segments[-1]
                    if value is None:
                        if leaf in cursor:
                            del cursor[leaf]
                    elif strategy == "upsert" and isinstance(value, Mapping) and isinstance(cursor.get(leaf), Mapping):
                        existing = cursor[leaf].unwrap() if hasattr(cursor[leaf], "unwrap") else dict(cursor[leaf])
                        merged = _deep_merge(existing, _strip_none_for_toml(value))
                        cursor[leaf] = tomlkit.item(merged)
                    else:
                        cursor[leaf] = tomlkit.item(_strip_none_for_toml(value))
                _split_combined_hook_trust_hashes(doc)
                target_path.parent.mkdir(parents=True, exist_ok=True)
                atomic_write_text(target_path, tomlkit.dumps(doc))

        prior_existed, prior_bytes = await to_thread_cancel_safe(_snapshot_prior_file)
        if target_format == "toml":
            await to_thread_cancel_safe(_write_toml_atomic)
        else:
            await to_thread_cancel_safe(backend_config._update_settings_json, _mutate_json, settings_file=target_path)

        try:
            if reload_user_config:
                await to_thread_cancel_safe(reload_application_config, lambda: load_config(cwd=effective_cwd))
            else:
                await to_thread_cancel_safe(load_config, cwd=effective_cwd, resolve_credentials=False)
        except (SettingsError, ValueError) as exc:
            await to_thread_cancel_safe(_rollback_prior_file, prior_existed, prior_bytes)
            raise _write_error(INVALID_REQUEST, str(exc), "configValidationError") from exc

        new_version = await to_thread_cancel_safe(_file_sha256, target_path)
        after_stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=effective_cwd)
        after_effective = after_stack.effective_config()
        after_origins = after_stack.origins()
        active_layers = after_stack.get_layers()
        precedence_by_source = {layer.source: idx for idx, layer in enumerate(active_layers)}
        written_precedence = precedence_by_source.get(target_source)
        if written_precedence is None:
            for idx, layer in enumerate(active_layers):
                if self._config_layer_file_path(layer.source) == str(target_path):
                    written_precedence = idx
                    break
        if written_precedence is None:
            written_precedence = target_source.precedence

        overridden_metadata: dict[str, Any] | None = None
        for segments, requested_val, _strategy in parsed_edits:
            key_path = ".".join(segments)
            origin_meta = after_origins.get(key_path)
            if origin_meta is None:
                continue
            origin_prec = precedence_by_source.get(origin_meta.source, origin_meta.source.precedence)
            if origin_prec <= written_precedence:
                continue
            eff_cursor: Any = after_effective
            for seg in segments:
                if isinstance(eff_cursor, Mapping) and seg in eff_cursor:
                    eff_cursor = eff_cursor[seg]
                else:
                    eff_cursor = None
                    break
            if eff_cursor != requested_val:
                overridden_metadata = {
                    "message": f"Config key `{key_path}` was written but overridden by higher-precedence layer `{origin_meta.source.display()}`.",
                    "overridingLayer": {
                        "name": self._config_layer_source_payload(origin_meta.source),
                        "version": origin_meta.version,
                    },
                    "effectiveValue": copy.deepcopy(eff_cursor),
                }
                break

        return {
            "status": "okOverridden" if overridden_metadata is not None else "ok",
            "version": new_version,
            "filePath": str(target_path),
            "overriddenMetadata": overridden_metadata,
        }

    @staticmethod
    def _config_edits_affect_skills(edits: list[Any]) -> bool:
        for edit in edits:
            if not isinstance(edit, Mapping):
                continue
            key_path = str(edit.get("keyPath") or edit.get("key_path") or "").strip().lower()
            if (
                key_path == "skills"
                or key_path.startswith("skills.")
                or key_path == "plugins"
                or key_path.startswith("plugins.")
                or key_path == "features.plugins"
                or key_path == "customization"
                or key_path.startswith("customization.")
            ):
                return True
        return False

    async def handle_config_value_write(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        raw_cwd = params.get("cwd")
        cwd = Path(raw_cwd.strip()).expanduser().resolve() if isinstance(raw_cwd, str) and raw_cwd.strip() else self.default_workspace
        edit = {
            "keyPath": params.get("keyPath"),
            "value": params.get("value"),
            "mergeStrategy": params.get("mergeStrategy") or "upsert",
        }
        result = await self._apply_config_writes(
            [edit],
            file_path=params.get("filePath"),
            expected_version=params.get("expectedVersion"),
            reload_user_config=bool(params.get("reloadUserConfig", True)),
            cwd=cwd,
        )
        if self._config_edits_affect_skills([edit]):
            self._invalidate_skills_cache()
        return result

    async def handle_config_batch_write(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        raw_cwd = params.get("cwd")
        cwd = Path(raw_cwd.strip()).expanduser().resolve() if isinstance(raw_cwd, str) and raw_cwd.strip() else self.default_workspace
        raw_edits = params.get("edits")
        if not isinstance(raw_edits, list):
            raise JsonRpcError(INVALID_PARAMS, "edits must be an array")
        edits = raw_edits
        result = await self._apply_config_writes(
            edits,
            file_path=params.get("filePath"),
            expected_version=params.get("expectedVersion"),
            reload_user_config=bool(params.get("reloadUserConfig", True)),
            cwd=cwd,
        )
        if self._config_edits_affect_skills(edits):
            self._invalidate_skills_cache()
        return result

    def _store_id(self) -> str:
        return self.repository.store_instance_id()

    def _active_turn_ids_for(self, thread_id: str) -> tuple[str, ...]:
        local_ids = {k_turn for k_tid, k_turn in self._active_turns if k_tid == thread_id}
        shared_ids = set(_THREAD_COORDINATOR.active_turn_ids_for(self._store_id(), thread_id))
        return tuple(sorted(local_ids | shared_ids))

    def _remove_pending_interrupt(self, thread_id: str, waiter: asyncio.Future[None]) -> None:
        pending = self._pending_interrupts.get(thread_id)
        if not pending:
            return
        remaining = [entry for entry in pending if entry[1] is not waiter]
        if remaining:
            self._pending_interrupts[thread_id] = remaining
        else:
            self._pending_interrupts.pop(thread_id, None)

    def _record_terminal_turn(self, thread_id: str, turn_id: str) -> None:
        """Record terminal turn id and wake pending turn/interrupt waiters for that turn.

        Mirrors codex-rs thread_state.rs:128-131, 258-262 and
        bespoke_event_handling.rs:1637-1649.
        """
        tid = str(thread_id or "").strip()
        if tid and turn_id:
            self._last_terminal_turn_id[tid] = turn_id
        pending = self._pending_interrupts.pop(tid, None)
        if pending:
            remaining: list[tuple[str, asyncio.Future[None]]] = []
            for pending_turn_id, waiter in pending:
                if pending_turn_id == turn_id:
                    if not waiter.done():
                        waiter.set_result(None)
                else:
                    remaining.append((pending_turn_id, waiter))
            if remaining:
                self._pending_interrupts[tid] = remaining

    def _release_registered_turn(self, active: ActiveTurn) -> None:
        """Release the finished owner before a client can act on turn/completed."""
        key = (active.thread_id, active.turn_id)
        if self._active_turns.get(key) is not active:
            return
        # Standalone bridge callers own their turns outside the coordinator.
        if not _THREAD_COORDINATOR.unregister_turn(self._store_id(), *key, owner=active):
            return
        self._active_turns.pop(key)
        self._record_terminal_turn(active.thread_id, active.turn_id)
        self._schedule_idle_unload(active.thread_id)
        # Keep the runner owned during delivery without blocking the next turn.
        if active.task is not None and active.task not in self._spawned_tasks:
            self._spawned_tasks.add(active.task)
            active.task.add_done_callback(self._spawned_tasks.discard)

    def _resolve_environment_overrides(
        self, params: Mapping[str, Any], *, allow_file_uris: bool = False,
    ) -> tuple[list[dict[str, Any]] | None, list[str] | None]:
        """Validate before saving a thread or accepting input into an existing run."""
        from backend.agent.environment_selection import validate_environment_requests

        raw = params.get("environments")
        if raw is not None and not isinstance(raw, list):
            raise JsonRpcError(INVALID_PARAMS, "environments must be an array")
        try:
            roots = validate_and_normalize_runtime_workspace_roots(params.get("runtimeWorkspaceRoots"))
            entries = validate_and_normalize_environments(raw, allow_file_uris=allow_file_uris)
            if entries:
                requests = parse_turn_environment_requests(entries, default_cwd_uri=self.default_workspace.resolve().as_uri())
                validate_environment_requests(self.environment_manager(), requests)
            return entries, roots
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc

    def _use_default_environments_on_load(self, settings: Mapping[str, Any]) -> bool:
        # Ordinary desktop threads rebuild from the fallback roots. Retain
        # explicit remote bindings and an attached cloud-only provider.
        entries = settings.get("environments")
        if not isinstance(entries, list) or (not entries and self.cloud_skill_provider is not None):
            return False
        return all((item.get("environment_id") or item.get("environmentId")) == "local" for item in entries)

    async def _start_thread_instructions(self, record: Any, cfg: Any, cwd: Path) -> list[str]:
        """Codex session/session.rs refreshes the applied snapshot before reporting sources."""
        from backend.agent.environment_prompt import ThreadInstructionCache, project_instruction_settings
        from backend.agent.environment_runtime import capture_conversation_environments
        from backend.app_server.turn_bridge import build_thread_permission_context
        from backend.environments.errors import ExecutorError
        from backend.permissions.checker import PermissionChecker

        runtime = self.thread_runtime(self._store_id(), record.id)
        runtime.instruction_cache = cache = ThreadInstructionCache()
        stack = cfg.config_layer_stack
        settings = project_instruction_settings(stack.project_instruction_config() if stack is not None else None)
        snapshot = None
        if stack is not None and settings.trusted and settings.max_bytes != 0:
            # Use the turn's executor filesystem and sandbox, including an
            # explicitly empty selection. Never substitute the host project.
            cwd = cwd.expanduser().resolve()
            uri = cwd.as_uri()
            manager = self.environment_manager()
            stored = (record.context_snapshot or {}).get("app_server_settings") or {}
            try:
                requests = thread_environment_requests(manager, uri, stored)
                permission = build_thread_permission_context(
                    record, {}, permission_checker=PermissionChecker(cfg.permissions, cwd), cwd=cwd, thread_id=record.id,
                )
                snapshot = await capture_conversation_environments(
                    environment_manager=manager, execution_registry=self, conversation_repository=self.repository,
                    conversation_id=record.id, permission_context=permission, config_stack=stack,
                    cwd_uri=uri, workspace_root_uris=(uri,), requests=requests,
                )
            except (ExecutorError, OSError, ValueError) as exc:
                logger.warning("Cannot capture instruction environments for %s: %s", record.id, exc)
        try:
            await cache.refresh(snapshot, settings)
        finally:
            if snapshot is not None:
                await snapshot.aclose()
        return list(cache.sources)

    async def _thread_lifecycle_response(
        self, thread: dict[str, Any], record: Any, cfg: Any, session: JsonRpcSession, *,
        notify_started: bool = False, replay_usage: dict[str, Any] | None = None, **options: Any,
    ) -> dict[str, Any]:
        """session.rs::effective_thread_config_snapshot and thread_state.rs:183,267."""
        from backend.llm.model_request_policy import enabled_service_tier, resolve_model_request_policy

        settings = _build_thread_settings_snapshot(record, config=cfg, default_workspace=self.default_workspace,
            environment_manager=self.environment_manager())
        tier = enabled_service_tier(cfg, settings["serviceTier"])
        owner = self.thread_runtime(self._store_id(), record.id)
        warning = None
        if tier is not None and tier not in ("default", "flex"):
            model = settings["model"]
            runtime = self.model_runtime
            if runtime is None:
                _, _, runtime = await self._capture_model_list_owner(Path(settings["cwd"]).resolve(),
                    resolve_credentials=False, config=cfg)
            definition = runtime.get_model(settings["modelProvider"], model)
            policy = resolve_model_request_policy(cfg, model=model, definition=definition, root_service_tier=tier)
            if policy.service_tier_for_request(tier) is None:
                if owner.last_thread_settings is None:
                    warning = (f"Configured service tier `{tier}` is not advertised as supported for model "
                               f"`{model}` and will be omitted from requests.")
                tier = None
        settings["serviceTier"] = tier
        # The first listener starts at the effective snapshot. Subsequent
        # notifications carry the user's selected tier, even if unsupported.
        if owner.last_thread_settings is None:
            owner.last_thread_settings = settings
            if (not isinstance(record, SpawnedThreadView)
                    and not callable(self.llm_factory) and cfg.llm.wire_api == "responses"
                    and cfg.llm.responses_websocket and settings["model"]
                    and settings["modelProvider"] == cfg.llm.provider
                    and not self._active_turn_ids_for(record.id)):
                owner.startup_prewarm = asyncio.create_task(
                    self._prewarm_thread(record, cfg, Path(settings["cwd"]).resolve(), owner),
                    name=f"thread-startup-prewarm:{record.id}",
                )
        thread["environments"] = copy.deepcopy(settings["environments"])
        thread["status"] = copy.deepcopy(self._thread_status_cache.get(record.id, {"type": "idle"}))
        # codex-rs thread_processor.rs:6982, 6995-6998 (build_thread_from_snapshot);
        # thread_input.rs:12-21.
        thread["reasoningEffort"] = settings["effort"]
        if session_source_kind(record) != "subAgentThreadSpawn":
            thread["canAcceptDirectInput"] = True
        else:
            mav = self._resolve_thread_multi_agent_version(record.id, owner)
            thread["canAcceptDirectInput"] = (
                _can_accept_direct_input(mav, is_thread_spawn=True)
                if mav is not None
                else None
            )
        if record.ephemeral:
            thread.update(path=None, name=None)
        response = _build_thread_lifecycle_response(thread, config=cfg, record=record, settings_snap=settings, **options)
        if replay_usage is not None:
            # Only the requesting window receives restored usage, immediately
            # after its reply and before thread/started or the goal snapshot.
            async def replay() -> None:
                await session.notify("thread/tokenUsage/updated", replay_usage)

            if hasattr(session, "after_response"):
                session.after_response(replay)
            else:
                await replay()
        if notify_started:
            await self._notify_thread_started(thread, session)
        if warning is not None:
            async def warn() -> None:
                await self._notify_thread_subscribers(record.id, "warning",
                    {"threadId": record.id, "message": warning}, trigger_session=session)

            if hasattr(session, "after_response"):
                session.after_response(warn)
            else:
                await warn()
        return response

    async def handle_thread_start(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        self._ensure_not_draining()
        validate_start_history_mode(params)
        record, cfg, instruction_sources = await self._create_thread_session(params)
        owner = self.thread_runtime(self._store_id(), record.id)
        owner.history_initialization = "new"
        explicit_mav = source_multi_agent_version_override(cfg) or self._requested_multi_agent_version(params)
        if explicit_mav is not None:
            self._set_thread_multi_agent_version(record.id, explicit_mav, owner=owner, only_if_unset=True)
        if owner.agent_status is None:
            self._set_thread_agent_status(record.id, "pending_init", owner=owner)
        self._loaded_threads[record.id] = cfg.thread_unload_delay_secs
        self._session_end_fired.discard(record.id)
        self._subscribe_thread(record.id, session)
        thread = self._serialize_thread_for_service(record, include_turns=True)
        return await self._thread_lifecycle_response(thread, record, cfg, session,
            notify_started=True, instruction_sources=instruction_sources)

    async def _create_thread_session(
        self, params: dict[str, Any], *, supplied_history: list[dict[str, Any]] | None = None,
    ) -> tuple[Any, Any, list[str]]:
        """Create a new owner after validating all settings, including history-only resumes."""
        if supplied_history is not None:
            # ThreadResumeParams cannot set the origin, history mode, lifetime
            # or dynamic catalog of the new session via thread/start fields.
            params = {k: v for k, v in params.items() if k not in (
                "threadSource", "historyMode", "ephemeral", "name", "title", "dynamicTools", "daybreakEnabled",
            )}
        thread_source = required_string(params, "threadSource") if params.get("threadSource") is not None else None
        ephemeral = params.get("ephemeral")
        if ephemeral is not None and not isinstance(ephemeral, bool):
            from .thread_items import invalid_type

            raise invalid_type(ephemeral, "a boolean")
        daybreak_enabled: bool | None = None
        if "daybreakEnabled" in params:
            raw_daybreak = params.get("daybreakEnabled")
            if raw_daybreak is not None and not isinstance(raw_daybreak, bool):
                raise JsonRpcError(INVALID_PARAMS, "daybreakEnabled must be a boolean or null")
            daybreak_enabled = raw_daybreak
        # codex-rs thread_processor.rs:1465-1482.
        if ephemeral is True and daybreak_enabled is not None:
            raise JsonRpcError(
                INVALID_REQUEST,
                "daybreakEnabled is not supported for ephemeral threads",
            )
        cwd = str(params.get("cwd") or self.default_workspace)
        try:
            mode, approval_policy, sandbox_mode = resolve_thread_policy(params)
            sandbox_policy = resolve_thread_sandbox_policy(params)
            if supplied_history is None:
                model_selection = resolve_model_override_params(params, cwd=Path(cwd))
            instruction_overrides = resolve_thread_instruction_overrides(params)
        except ValueError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        try:
            dynamic_tools = normalize_dynamic_tools(params.get("dynamicTools"))
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
        try:
            cfg = await to_thread_cancel_safe(load_config, cwd=Path(cwd))
            if supplied_history is not None:
                model_selection = await to_thread_cancel_safe(_resolve_resume_model_overrides,
                    params, saved="", config=cfg, cwd=Path(cwd), rejoining=False)
                overrides = validate_turn_settings_fields(params)
            # codex-rs thread_processor.rs:1309-1312, 1752-1770; protocol/v2/thread.rs:98, 216.
            permissions = validate_and_normalize_permissions_profile(
                params.get("permissions"), has_sandbox_policy=sandbox_policy is not None
                or params.get("sandbox") not in (None, ""),
            )
        except (SettingsError, ValueError) as exc:
            if "cannot both be set" in str(exc):
                raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        clean_project_id: str | None = None
        if supplied_history is None and "projectId" in params and params["projectId"] is not None:
            raw_project_id = params.get("projectId")
            if not isinstance(raw_project_id, str):
                raise JsonRpcError(INVALID_PARAMS, "projectId must be a non-empty string or null")
            if raw_project_id == "":
                # codex-rs thread_processor.rs:1315-1316: raw .is_empty() -> invalid_request (-32600).
                raise JsonRpcError(INVALID_REQUEST, "projectId must not be empty")
            clean_project_id = raw_project_id
            # codex-rs thread_processor.rs:1318-1330: invalid_request (-32600) when missing.
            await self._validate_project_id_exists(clean_project_id, not_found_code=INVALID_REQUEST)
        # Persist the resolved route even when both options came from config.
        # With no model selected yet, a host can supply its adapter at turn/start.
        if cfg.llm.model:
            model_selection.setdefault("model", cfg.llm.model)
        if model_selection.get("model") and cfg.llm.provider:
            model_selection.setdefault("provider", cfg.llm.provider)
        # StepSettings stores configured choices separately from the model's
        # own defaults. A later turn with the same choice emits no change.
        effective = cfg.config_layer_stack.effective_config() if cfg.config_layer_stack is not None else {}
        configured_effort = effective.get("model_reasoning_effort")
        if isinstance(configured_effort, str) and configured_effort:
            model_selection.setdefault("reasoning_effort", configured_effort)
        initial_policy: dict[str, Any] = {
            "approval_policy": approval_policy,
            "sandbox_mode": sandbox_mode,
            **instruction_overrides,
        }
        if sandbox_policy is not None:
            initial_policy["sandbox_policy"] = sandbox_policy
        initial_snapshot: dict[str, Any] = {
            "app_server_policy": initial_policy,
        }
        if daybreak_enabled is not None:
            initial_snapshot["daybreak_enabled"] = daybreak_enabled
        if params.get("historyMode") == "legacy":
            initial_policy["history_mode"] = "legacy"
        configured_summary = effective.get("model_reasoning_summary")
        if isinstance(configured_summary, str) and configured_summary:
            initial_snapshot["app_server_settings"] = {"summary": configured_summary}
        configured_tier = _configured_thread_service_tier(params, cfg)
        if configured_tier is not None:
            initial_snapshot.setdefault("app_server_settings", {})["service_tier"] = configured_tier
        configured_reviewer = _configured_thread_reviewer(params, cfg)
        if configured_reviewer is not None:
            initial_snapshot.setdefault("app_server_settings", {})["approvals_reviewer"] = configured_reviewer
        if dynamic_tools:
            initial_snapshot["app_server_dynamic_tools"] = dynamic_tools
        raw_disabled_plugins = params.get("disabledPluginIds")
        if raw_disabled_plugins is not None:
            if not isinstance(raw_disabled_plugins, list) or not all(
                isinstance(item, str) for item in raw_disabled_plugins
            ):
                raise JsonRpcError(INVALID_PARAMS, "disabledPluginIds must be an array of strings")
            initial_snapshot.setdefault("app_server_settings", {})["disabled_plugin_ids"] = [
                str(item) for item in raw_disabled_plugins
            ]
        if permissions is not None:
            initial_snapshot.setdefault("app_server_settings", {})["active_permission_profile"] = permissions
        if supplied_history is not None:
            initial_snapshot["history"] = supplied_history
            initial_snapshot["multi_agent_version"] = resolve_history_multi_agent_version(
                initial_snapshot,
                override=source_multi_agent_version_override(cfg) or self._requested_multi_agent_version(params),
            )
            initial_snapshot["app_server_meta"] = {"history_mode": "paginated"}
            for key in ("summary", "personality"):
                if key in overrides:
                    initial_snapshot.setdefault("app_server_settings", {})[key] = overrides[key]
        normalized_environments, roots = self._resolve_environment_overrides(
            params, allow_file_uris=supplied_history is not None,
        )
        if normalized_environments is not None:
            initial_snapshot.setdefault("app_server_settings", {})["environments"] = normalized_environments
        if roots is not None:
            initial_snapshot.setdefault("app_server_settings", {})["runtime_workspace_roots"] = roots
        explicit_title = str(params.get("name") or params.get("title") or "").strip()
        if explicit_title and explicit_title in _DEFAULT_UNTITLED_THREAD_TITLES:
            initial_snapshot["app_server_meta"] = {"explicit_name": True}
        if thread_source is not None:
            initial_snapshot.setdefault("app_server_meta", {})["thread_source"] = thread_source
        record = await to_thread_cancel_safe(
            self.repository.create_conversation,
            title=explicit_title or "New thread",
            workspace_root=cwd,
            execution_cwd=cwd,
            permission_mode=mode,
            model_selection=model_selection or None,
            context_snapshot=initial_snapshot,
            ephemeral=ephemeral is True,
        )
        dirty = False
        if clean_project_id is not None:
            record.project_id = clean_project_id
            dirty = True
        if not record.cli_version:
            record.cli_version = _APP_SERVER_CLI_VERSION
            dirty = True
        if not record.originator and self._default_originator:
            record.originator = self._default_originator
            dirty = True
        if dirty:
            record = await to_thread_cancel_safe(self.repository.save_conversation, record)
        if supplied_history is not None:
            await to_thread_cancel_safe(record_session_metadata, self._store_id(), record)
        if self.cloud_skill_provider is not None:
            from backend.agent.environment_runtime import default_thread_environment_requests

            cwd_uri = Path(cwd).expanduser().resolve().as_uri()
            if normalized_environments is not None:
                has_local_env = any(e["environment_id"] == "local" for e in normalized_environments)
            else:
                default_reqs = default_thread_environment_requests(
                    self.environment_manager(),
                    cwd_uri,
                    (cwd_uri,),
                )
                has_local_env = any(req.environment_id == "local" for req in default_reqs)
            start_loader = SkillLoader(Path(cwd))
            start_loader._config_stack = cfg.config_layer_stack
            cloud_enabled = bool(getattr(start_loader.skills_configuration, "cloud_enabled", True))
            self.get_or_create_thread_cloud_skill_state(
                record.id,
                cloud_skill_enabled=cloud_enabled,
                has_local_environment=has_local_env,
            )
        instruction_sources = await self._start_thread_instructions(record, cfg, Path(cwd))
        return record, cfg, instruction_sources

    async def _load_thread_for_resume(
        self, tid: str, params: dict[str, Any],
    ) -> tuple[Any, Any, list[str]]:
        """Load the saved session and apply accepted changes under its persistence lock."""
        record = await to_thread_cancel_safe(self.repository.get_conversation_for_resume, tid)
        if record is None or record.ephemeral:
            raise JsonRpcError(INVALID_REQUEST, f"no rollout found for thread id {tid}")
        # Codex 37103d7f thread_processor.rs::resume_running_thread. Only
        # an unobserved idle thread can be rebuilt with new configuration.
        rejoining = bool(self._thread_subscribers.get(tid) or self._active_turn_ids_for(tid))
        if not rejoining and tid in self._loaded_threads:
            owner = self._thread_runtimes.get((self._store_id(), tid))
            settings = getattr(owner, "last_thread_settings", None)
            rejoining = True
            if (settings is not None and self._thread_status_cache.get(tid, {}).get("type", "idle") == "idle"
                    and _resume_overrides_differ(params, settings)):
                self._cancel_idle_unload(tid)
                if await self._unload_idle_thread(tid):
                    record = await to_thread_cancel_safe(self.repository.get_conversation_for_resume, tid)
                    if record is None:
                        raise JsonRpcError(INVALID_REQUEST, f"no rollout found for thread id {tid}")
                    rejoining = False
        if bool(getattr(record, "archived", False)):
            raise JsonRpcError(
                INVALID_REQUEST,
                f"session {tid} is archived. Run `codex unarchive {tid}` to unarchive it first.",
            )
        raw_cwd = "" if rejoining else str(params.get("cwd") or "").strip()
        effective_cwd = Path(raw_cwd or record.execution_cwd or record.workspace_root or self.default_workspace)
        has_sandbox_param = (
            ("sandboxPolicy" in params and params["sandboxPolicy"] is not None)
            or ("sandbox" in params and params["sandbox"] is not None and params["sandbox"] != "")
        )
        raw_config_overrides = params.get("config")
        config_overrides = raw_config_overrides if isinstance(raw_config_overrides, Mapping) else {}
        has_typed_approval_policy = params.get("approvalPolicy") is not None and params.get("approvalPolicy") != ""
        has_config_approval_policy = (
            not has_typed_approval_policy
            and "approval_policy" in config_overrides
            and config_overrides["approval_policy"] is not None
        )
        # session/session.rs restores dynamic tools from saved history. Only
        # the host's replace_dynamic_tools operation can update a live catalog.
        try:
            permissions_override = validate_and_normalize_permissions_profile(
                params.get("permissions"),
                has_sandbox_policy=has_sandbox_param,
            )
            environments_override, runtime_ws_roots_override = self._resolve_environment_overrides(params,
                allow_file_uris=True)
            validated_fields = validate_turn_settings_fields(params)
            cfg = await to_thread_cancel_safe(load_config, cwd=effective_cwd)
            model_updates = await to_thread_cancel_safe(
                _resolve_resume_model_overrides,
                params,
                saved=str((record.model_selection or {}).get("provider") or "").strip(),
                config=cfg,
                cwd=effective_cwd,
                rejoining=rejoining,
            )
            policy_params = params
            if has_config_approval_policy:
                # codex-rs thread_processor.rs:4255-4264 falls back to config.approval_policy.
                cfg_approval = config_overrides["approval_policy"]
                if cfg_approval == "":
                    raise ValueError("invalid `approval_policy` config override: must not be empty")
                policy_params = {**params, "approvalPolicy": cfg_approval}
            mode, approval_policy, sandbox_mode = resolve_thread_policy(policy_params, existing_record=record)
            sandbox_policy = resolve_thread_sandbox_policy(params, existing_record=record)
            instruction_overrides = resolve_thread_instruction_overrides(params, existing_record=record)
        except (SettingsError, ValueError) as exc:
            msg = str(exc)
            if "cannot both be set" in msg:
                raise JsonRpcError(INVALID_REQUEST, msg) from exc
            raise JsonRpcError(INVALID_PARAMS, msg) from exc
        # codex-rs thread_processor.rs:4294-4297, 4334-4336: clear ambient
        # reasoning_effort when persisted metadata recorded None without an
        # explicit model/provider/reasoning override on resume.
        has_explicit_model_resume_override = (
            any(params.get(key) is not None for key in ("model", "modelProvider", "provider", "effort", "reasoningEffort"))
            or any(key in config_overrides for key in ("model", "model_provider", "model_reasoning_effort"))
        )
        saved_selection = dict(record.model_selection or {})
        clear_reasoning_effort = (
            not has_explicit_model_resume_override
            and bool(saved_selection)
            and saved_selection.get("reasoning_effort") in (None, "")
        )
        if clear_reasoning_effort:
            cfg = replace(cfg, llm=replace(cfg.llm, reasoning_effort=""))
        changes: dict[str, Any] = {}
        publish_environments = False
        if not rejoining:
            settings_updates = {
                key: validated_fields[key]
                for key in ("summary", "approvals_reviewer", "personality", "disabled_plugin_ids")
                if key in validated_fields
            }
            # thread_processor.rs:4286,4370 keeps the last selection except
            # when the resume itself supplies a typed or config override.
            if "serviceTier" in params or "service_tier" in (params.get("config") or {}):
                settings_updates["service_tier"] = _configured_thread_service_tier(params, cfg)
            if permissions_override is not None:
                settings_updates["active_permission_profile"] = permissions_override
            if environments_override is not None:
                settings_updates["environments"] = environments_override
            else:
                # thread_processor.rs:4204–4251,4385–4395 starts a cold
                # desktop thread from its fallback cwd and workspace roots.
                stored = (record.context_snapshot or {}).get("app_server_settings") or {}
                if self._use_default_environments_on_load(stored):
                    settings_updates["environments"] = None
            if runtime_ws_roots_override is not None:
                settings_updates["runtime_workspace_roots"] = list(runtime_ws_roots_override)
            if settings_updates:
                changes["app_server_settings_updates"] = settings_updates
            if raw_cwd:
                changes["cwd"] = raw_cwd
            if model_updates:
                changes["model_selection"] = {**(record.model_selection or {}), **model_updates}

            # config/mod.rs:4304 and session/mod.rs:912,1019. An explicit
            # empty string wins over config. Only the base falls back to the
            # rollout. Previously admitted developer messages stay in history.
            if params.get("baseInstructions") is None and cfg.base_instructions is not None:
                instruction_overrides["base_instructions"] = cfg.base_instructions
            if params.get("developerInstructions") is None:
                instruction_overrides.pop("developer_instructions", None)
            previous_instructions = resolve_thread_instruction_overrides(existing_record=record)
            has_policy_change = (
                instruction_overrides != previous_instructions
                or has_config_approval_policy
                or any(
                    params.get(key) is not None and (key == "personality" or params[key] != "")
                    for key in ("approvalPolicy", "sandbox", "sandboxPolicy", "permissionMode", "personality")
                )
            )
            if raw_cwd or has_policy_change:
                resume_policy: dict[str, Any] = {
                    "approval_policy": approval_policy,
                    "sandbox_mode": sandbox_mode,
                    **instruction_overrides,
                }
                if sandbox_policy is not None:
                    resume_policy["sandbox_policy"] = sandbox_policy
                if history_mode(record) == "legacy":
                    resume_policy["history_mode"] = "legacy"
                changes["app_server_policy"] = resume_policy
                changes["permission_mode"] = mode
            publish_environments = ("environments" in settings_updates or runtime_ws_roots_override is not None
                or has_policy_change or bool(raw_cwd))

        if changes:
            updated = await to_thread_cancel_safe(self.repository.update_thread_overrides, tid, **changes)
            if updated is None:
                raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
            record = updated
            if publish_environments:
                await self._publish_thread_configured_environments(
                    tid,
                    record,
                    update_selections=True,
                    cfg=cfg,
                    effective_cwd=effective_cwd,
                )
        # thread_processor.rs::resume_running_thread reads get_loaded(), even
        # when the original sources have since been moved or deleted.
        cache = self.thread_runtime(self._store_id(), tid).instruction_cache
        if rejoining and cache is not None:
            return record, cfg, list(cache.sources)
        return record, cfg, await self._start_thread_instructions(record, cfg, effective_cwd)

    def _validate_resume_source(
        self,
        tid: str,
        summary_or_record: Any,
        requested_path: str | None,
        *,
        is_loaded: bool,
    ) -> None:
        """Enforce codex-rs S3 checks (thread_processor.rs:4748-4756, 5095-5126)."""
        active_path = (summary_or_record.journal_path if isinstance(summary_or_record, SpawnedThreadView)
                       else rollout_path(self._store_id(), tid))
        if is_loaded:
            if bool(getattr(summary_or_record, "archived", False)):
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"session {tid} is archived. Run `codex unarchive {tid}` to unarchive it first.",
                )
            if requested_path and not _paths_match_after_normalization(requested_path, active_path):
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"cannot resume running thread {tid} with stale path: requested `{requested_path}`, active `{active_path}`",
                )
            return
        if requested_path and history_mode(summary_or_record) == "paginated":
            if not _paths_match_after_normalization(requested_path, active_path):
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"cannot resume paginated thread {tid} with stale path: requested {requested_path}, current {active_path}; omit path and resume by thread id",
                )
        if bool(getattr(summary_or_record, "archived", False)):
            raise JsonRpcError(
                INVALID_REQUEST,
                f"session {tid} is archived. Run `codex unarchive {tid}` to unarchive it first.",
            )

    async def handle_thread_resume(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        self._ensure_not_draining()
        validate_resume_page(params)
        raw_history = params.get("history")
        tid = params["threadId"] if raw_history is not None else str(params.get("threadId") or "").strip()
        requested_path: str | None = None
        if raw_history is None:
            raw_path = params.get("path")
            if raw_path is not None:
                if not isinstance(raw_path, str):
                    raise JsonRpcError(INVALID_PARAMS, "path must be a non-empty string")
                requested_path = raw_path.strip() or None
                # thread_processor.rs:5066–5092 reads a stored rollout by path
                # even if the caller supplied a placeholder wire UUID.
                if requested_path and tid not in self._loaded_threads:
                    tid = spawned_thread_id_from_path(requested_path) or tid
            if not tid:
                if requested_path:
                    # codex-rs thread_processor.rs:4092-4094, 5066-5092 allows empty threadId with valid path.
                    tid = await to_thread_cancel_safe(resolve_thread_id_by_rollout_path, self.repository, requested_path)
                if not tid:
                    raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        exclude_turns = params.get("excludeTurns", False)
        raw_initial_page = params.get("initialTurnsPage")

        if params.get("cwd") is not None and not isinstance(params["cwd"], str):
            raise JsonRpcError(INVALID_PARAMS, "cwd must be a string")
        store_id = self._store_id()
        # codex-rs thread_processor.rs:3983-3991, 4114-4122; thread_lifecycle.rs:140-144.
        if tid and _THREAD_COORDINATOR.closing_operation(store_id, tid) is not None:
            raise JsonRpcError(
                INVALID_REQUEST,
                f"thread {tid} is closing; retry thread/resume after the thread is closed",
            )
        # thread_processor.rs::lock_goal_resume. Serialise admission through
        # the first subscription, so racing clients join the same session.
        async with self._thread_persistence_lock(tid):
            if tid and _THREAD_COORDINATOR.closing_operation(store_id, tid) is not None:
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"thread {tid} is closing; retry thread/resume after the thread is closed",
                )
            if raw_history is not None:
                # thread_processor.rs::resume_running_thread and resume_thread_from_history.
                # A supplied history has no stored source. Do not recover, change
                # or subscribe to the thread named only for the running check.
                if tid in self._loaded_threads or self._thread_subscribers.get(tid) or self._active_turn_ids_for(tid):
                    raise JsonRpcError(INVALID_REQUEST, f"cannot resume thread {tid} with history while it is already running")
                if not raw_history:
                    raise JsonRpcError(INVALID_REQUEST, "history must not be empty")
                record, cfg, instruction_sources = await self._create_thread_session(
                    params, supplied_history=_decode_resume_history_items(raw_history),
                )
            elif is_subagent_id(tid):
                # thread_processor.rs:4140–4179. Only the parent can start its
                # worker. Rejoin its existing journal, retaining paging alone.
                record = await to_thread_cancel_safe(read_spawned_thread, self.repository, tid, include_turns=True)
                if record is None:
                    raise JsonRpcError(INVALID_REQUEST, f"thread not loaded: {tid}")
                self._validate_resume_source(tid, record, requested_path, is_loaded=tid in self._loaded_threads)
                parent_id = record.parent_conversation_id
                if tid not in self._loaded_threads and (
                    parent_id not in self._loaded_threads or _THREAD_COORDINATOR.closing_operation(store_id, parent_id)
                ):
                    raise JsonRpcError(INVALID_REQUEST, (
                        "cannot resume an unloaded multi-agent v2 sub-agent through its parent; "
                        "resume the parent first, or use thread/read to inspect it"
                    ))
                cfg = await to_thread_cancel_safe(load_config, cwd=Path(record.workspace_root), resolve_credentials=False)
                instruction_sources = []
            else:
                resume_summary = await to_thread_cancel_safe(self.repository.get_conversation_summary, tid)
                if resume_summary is not None and not getattr(resume_summary, "ephemeral", False):
                    self._validate_resume_source(
                        tid,
                        resume_summary,
                        requested_path,
                        is_loaded=tid in self._loaded_threads,
                    )
                await self._recover_thread_journal(tid)
                record, cfg, instruction_sources = await self._load_thread_for_resume(tid, params)
            cold = record.id not in self._loaded_threads
            child_view = isinstance(record, SpawnedThreadView)
            if cold:
                owner = self.thread_runtime(self._store_id(), record.id)
                owner.history_initialization = (
                    "supplied_history" if raw_history is not None else "cold_resume"
                )
                restored_mav = resolve_history_multi_agent_version(
                    record.context_snapshot,
                    override=None if child_view else (
                        source_multi_agent_version_override(cfg) or self._requested_multi_agent_version(params)
                    ),
                    inherited=self._resolve_thread_multi_agent_version(record.id, owner),
                )
                self._set_thread_multi_agent_version(record.id, restored_mav, owner=owner)
                if owner.agent_status is None:
                    self._set_thread_agent_status(record.id, "pending_init", owner=owner)
            self._loaded_threads.setdefault(record.id, cfg.thread_unload_delay_secs)
            self._session_end_fired.discard(record.id)
            self._subscribe_thread(record.id, session)
        paginated = history_mode(record) == "paginated"
        if paginated and not exclude_turns:
            await self._notify_full_history(session)
        if cold:
            await self._notify_thread_status_changed(record.id, {"type": "idle"}, trigger_session=session)
        if not child_view:
            record = await self._reconcile_thread_command_executions(record) or record
        recovered_turn_payload: dict[str, Any] | None = None
        if not child_view and params.get("recoverTurn") is True and not self._active_turn_ids_for(record.id):
            recovery_result = await self.recover_turn(record.id, session=session)
            if recovery_result.get("status") == "started":
                recovered_turn_payload = copy.deepcopy(recovery_result.get("turn"))
        active_ids = self._active_turn_ids_for(record.id)
        turns, entries = _thread_history_page(record, active_turn_ids=active_ids)
        start = _thread_history_start(record)
        history = TurnHistory(record, turns, start)
        turns_cursor, items_cursor = _thread_pagination_cursors(history, entries, start)
        # thread_processor.rs::resume_running_thread overlays the active turn.
        # Cursor positions still refer to the stored history, before that overlay.
        if active_ids:
            running = {t["id"]: t for t in turns if t["status"] == "inProgress"}
            for active in self._all_active_turns_for(record.id):
                if active.live_tool_items and active.turn_id in running:
                    active.include_live_tool_items(running[active.turn_id]["items"])
        initial_turns_page = history.page(raw_initial_page) if raw_initial_page is not None else None
        thread = self._serialize_thread_for_service(record)
        if raw_history is not None:
            # Only the initial resume reply previews the supplied input. The
            # public timeline is built from this thread's own committed turns.
            thread["preview"] = _supplied_history_preview(raw_history)
        if not exclude_turns:
            thread["turns"] = turns
        replay_usage = None
        if not paginated and not exclude_turns:
            replay_usage = restored_token_usage(record, turns, history=turns)
        elif paginated and cold and not thread["forkedFromId"]:
            visible = thread["turns"] or (initial_turns_page or {}).get("data", [])
            replay_usage = restored_token_usage(record, visible, history=turns)
        elif not cold and not exclude_turns:
            replay_usage = restored_token_usage(record, thread["turns"])
        response = await self._thread_lifecycle_response(
            thread, record, cfg, session,
            replay_usage=replay_usage,
            instruction_sources=instruction_sources,
            turns_backwards_cursor=turns_cursor,
            items_backwards_cursor=items_cursor,
            include_cursors=True,
            initial_turns_page=initial_turns_page,
        )
        if recovered_turn_payload is not None:
            response["recoveredTurn"] = recovered_turn_payload
        # Only the rejoining desktop receives outstanding calls, after its
        # resume response. The stored thread and its cursors remain unchanged.
        if active_ids and isinstance(session, JsonRpcSession) and session.connection_origin in {"websocket", "stdio"}:
            replay = self._outgoing.replay_tool_calls(session, record.id)
            if replay is not None:
                session.after_response(replay)
        return response

    async def handle_thread_fork(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        self._ensure_not_draining()
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        raw_exclude_turns = params.get("excludeTurns", False)
        if not isinstance(raw_exclude_turns, bool):
            raise JsonRpcError(INVALID_PARAMS, "excludeTurns must be a boolean")
        exclude_turns = raw_exclude_turns
        raw_attach = params.get("attachToSource", False)
        if not isinstance(raw_attach, bool):
            raise JsonRpcError(INVALID_PARAMS, "attachToSource must be a boolean")
        attach_to_source = raw_attach
        raw_ephemeral = params.get("ephemeral", False)
        if not isinstance(raw_ephemeral, bool):
            raise JsonRpcError(INVALID_PARAMS, "ephemeral must be a boolean")
        ephemeral = raw_ephemeral
        raw_pred_mode = params.get("experimentalPredictionMode", False)
        if not isinstance(raw_pred_mode, bool):
            raise JsonRpcError(INVALID_PARAMS, "experimentalPredictionMode must be a boolean")
        raw_disable_pred_mcp = params.get("experimentalDisablePredictionMcp", False)
        if not isinstance(raw_disable_pred_mcp, bool):
            raise JsonRpcError(INVALID_PARAMS, "experimentalDisablePredictionMcp must be a boolean")
        # codex-rs thread_processor.rs:5318-5348, 5388-5393, 5426-5437.
        pred_unload_delay_secs: int | None = None
        if raw_disable_pred_mcp and not raw_pred_mode:
            raise JsonRpcError(
                INVALID_REQUEST,
                "`experimentalDisablePredictionMcp` requires `experimentalPredictionMode: true`",
            )
        if raw_pred_mode:
            raw_fork_cfg = params.get("config")
            has_config_overrides = (
                any(
                    params.get(key) is not None
                    for key in (
                        "model",
                        "modelProvider",
                        "serviceTier",
                        "cwd",
                        "runtimeWorkspaceRoots",
                        "approvalPolicy",
                        "approvalsReviewer",
                        "sandbox",
                        "permissions",
                        "baseInstructions",
                        "developerInstructions",
                    )
                )
                or (isinstance(raw_fork_cfg, Mapping) and any(key != "thread_unload_delay_secs" for key in raw_fork_cfg))
            )
            if has_config_overrides:
                raise JsonRpcError(
                    INVALID_REQUEST,
                    "`experimentalPredictionMode` cannot be combined with configuration overrides",
                )
            if not ephemeral:
                raise JsonRpcError(
                    INVALID_REQUEST,
                    "`experimentalPredictionMode` requires `ephemeral: true`",
                )
        defer_goal = _parse_optional_bool(params, "deferGoalContinuation", default=False)
        if attach_to_source and (ephemeral or defer_goal):
            raise JsonRpcError(INVALID_REQUEST, "attachToSource cannot be combined with ephemeral or deferGoalContinuation")
        has_sandbox_param = (
            ("sandboxPolicy" in params and params["sandboxPolicy"] is not None)
            or ("sandbox" in params and params["sandbox"] is not None and params["sandbox"] != "")
        )
        if has_sandbox_param and params.get("permissions") is not None:
            # codex-rs thread_processor.rs:5383-5387.
            raise JsonRpcError(INVALID_REQUEST, "permissions and sandboxPolicy cannot both be set")
        if raw_pred_mode and (
            params.get("path") is not None
            or params.get("lastTurnId") is not None
            or params.get("beforeTurnId") is not None
        ):
            # codex-rs thread_processor.rs:5388-5393.
            raise JsonRpcError(
                INVALID_REQUEST,
                "`experimentalPredictionMode` requires a thread id without a path or turn cutoff",
            )
        raw_shallow = params.get("shallow")
        raw_cow_camel = params.get("copyOnWrite")
        raw_cow_snake = params.get("copy_on_write")
        raw_history_mode = params.get("historyMode") if "historyMode" in params else params.get("history_mode")
        for flag_name, flag_val in (
            ("shallow", raw_shallow),
            ("copyOnWrite", raw_cow_camel),
            ("copy_on_write", raw_cow_snake),
        ):
            if flag_val is not None and not isinstance(flag_val, bool):
                raise JsonRpcError(INVALID_PARAMS, f"{flag_name} must be a boolean")
        explicit_shallow_flags = [v for v in (raw_shallow, raw_cow_camel, raw_cow_snake) if v is not None]
        if len(set(explicit_shallow_flags)) > 1:
            raise JsonRpcError(INVALID_PARAMS, "Conflicting shallow / copyOnWrite parameters")
        if raw_history_mode is not None:
            if not isinstance(raw_history_mode, str) or raw_history_mode.strip().lower() not in {"full", "paginated"}:
                raise JsonRpcError(INVALID_PARAMS, "historyMode must be 'full' or 'paginated'")
        shallow = (
            explicit_shallow_flags[0]
            if explicit_shallow_flags
            else (
                isinstance(raw_history_mode, str)
                and raw_history_mode.strip().lower() == "paginated"
            )
        )
        thread_source = required_string(params, "threadSource") if params.get("threadSource") is not None else None
        fork_settings_updates: dict[str, Any] = {}
        if "approvalsReviewer" in params and params.get("approvalsReviewer") is not None:
            raw_reviewer = params.get("approvalsReviewer")
            if not isinstance(raw_reviewer, str) or not raw_reviewer.strip():
                raise JsonRpcError(INVALID_PARAMS, "approvalsReviewer must be a non-empty string")
            fork_settings_updates["approvals_reviewer"] = raw_reviewer.strip()

        try:
            source = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        except ValueError as exc:
            # codex-rs thread_processor.rs:5081-5086, 5396-5401; matches handle_thread_read.
            raise JsonRpcError(INVALID_REQUEST, f"invalid thread id: {exc}") from exc
        if source is None or source.ephemeral:
            raise JsonRpcError(INVALID_REQUEST, f"no rollout found for thread id {tid}")
        if raw_pred_mode:
            if (
                tid not in self._loaded_threads
                or _THREAD_COORDINATOR.closing_operation(self._store_id(), tid)
            ):
                # codex-rs thread_processor.rs:5411-5421 (`fork_options_from_parent` requires loaded parent).
                raise JsonRpcError(INVALID_REQUEST, "`experimentalPredictionMode` requires a loaded parent")
            # codex-rs thread_processor.rs:5425-5437.
            raw_fork_cfg = params.get("config")
            if isinstance(raw_fork_cfg, Mapping) and "thread_unload_delay_secs" in raw_fork_cfg:
                raw_delay = raw_fork_cfg["thread_unload_delay_secs"]
                if not isinstance(raw_delay, int) or isinstance(raw_delay, bool) or raw_delay < 0:
                    raise JsonRpcError(
                        INVALID_REQUEST,
                        "`thread_unload_delay_secs` must be a non-negative integer",
                    )
                if raw_delay > (1 << 53) - 1:
                    raise JsonRpcError(
                        INVALID_REQUEST,
                        "`thread_unload_delay_secs` is too large",
                    )
                pred_unload_delay_secs = raw_delay
        paginated = history_mode(source) == "paginated"
        if attach_to_source and not paginated:
            # codex-rs thread_processor.rs:5470-5474.
            raise JsonRpcError(INVALID_REQUEST, "attachToSource requires a paginated parent")
        has_last_param = "lastTurnId" in params and params["lastTurnId"] is not None
        has_before_param = "beforeTurnId" in params and params["beforeTurnId"] is not None
        last_turn_id = str(params["lastTurnId"]).strip() if has_last_param else ""
        before_turn_id = str(params["beforeTurnId"]).strip() if has_before_param else ""
        if has_last_param and not last_turn_id:
            raise JsonRpcError(INVALID_PARAMS, "lastTurnId cannot be empty")
        if has_before_param and not before_turn_id:
            raise JsonRpcError(INVALID_PARAMS, "beforeTurnId cannot be empty")
        if last_turn_id and before_turn_id:
            # codex-rs thread_processor.rs:5475-5479.
            raise JsonRpcError(
                INVALID_REQUEST,
                "`beforeTurnId` cannot be combined with `lastTurnId`",
            )
        if ephemeral and defer_goal:
            # codex-rs thread_processor.rs:5480-5484.
            raise JsonRpcError(INVALID_REQUEST, "`deferGoalContinuation` cannot be combined with `ephemeral`")
        if paginated and not exclude_turns:
            if ephemeral:
                # codex-rs thread_processor.rs:5485-5489.
                raise JsonRpcError(INVALID_REQUEST, "ephemeral paginated thread/fork requires `excludeTurns: true`")
            await self._notify_full_history(session)

        # session/mod.rs inherits the catalog in the forked history.
        try:
            permissions_override = validate_and_normalize_permissions_profile(
                params.get("permissions"),
                has_sandbox_policy=has_sandbox_param,
            )
            model_updates = resolve_model_override_params(
                params, cwd=Path(params.get("cwd") or source.execution_cwd or source.workspace_root or self.default_workspace)
            )
            mode, approval_policy, sandbox_mode = resolve_thread_policy(params, existing_record=source)
            sandbox_policy = resolve_thread_sandbox_policy(params, existing_record=source)
            instruction_overrides = resolve_thread_instruction_overrides(params, existing_record=source)
        except ValueError as exc:
            msg = str(exc)
            if "cannot both be set" in msg:
                raise JsonRpcError(INVALID_REQUEST, msg) from exc
            raise JsonRpcError(INVALID_PARAMS, msg) from exc
        if permissions_override is not None:
            fork_settings_updates["active_permission_profile"] = permissions_override
        elif has_sandbox_param:
            fork_settings_updates["active_permission_profile"] = None

        raw_cwd = str(params.get("cwd") or "").strip()
        effective_cwd = Path(
            raw_cwd or source.execution_cwd or source.workspace_root or self.default_workspace
        )
        try:
            cfg = await to_thread_cancel_safe(load_config, cwd=effective_cwd)
        except SettingsError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc

        # thread_processor.rs:5646–5678. Ordinary forks load fresh config
        # even if the source thread has a different active tier.
        if not params.get("experimentalPredictionMode"):
            tier = _configured_thread_service_tier(params, cfg)
            inherited = (source.context_snapshot or {}).get("app_server_settings") or {}
            if tier is not None or "service_tier" in inherited:
                fork_settings_updates["service_tier"] = tier
            _, roots = self._resolve_environment_overrides({"runtimeWorkspaceRoots": params.get("runtimeWorkspaceRoots")})
            if roots is not None or "runtime_workspace_roots" in inherited:
                fork_settings_updates["runtime_workspace_roots"] = roots
            if self._use_default_environments_on_load(inherited):
                fork_settings_updates["environments"] = None

        store_id = self._store_id()
        source_rt = self._thread_runtimes.get((store_id, source.id))
        fork_mav_override = source_multi_agent_version_override(cfg) or self._requested_multi_agent_version(params)
        live_source_mav = self._resolve_thread_multi_agent_version(source.id, source_rt)
        active_turn_ids = self._active_turn_ids_for(tid)
        transcript_override: list[dict[str, Any]] | None = None
        snapshot_override: dict[str, Any] | None = None
        clear_compaction = False
        if last_turn_id or before_turn_id:
            slices, slice_messages, visible_start = _build_turn_slices(source, active_turn_ids=active_turn_ids)
            target_id = last_turn_id or before_turn_id
            target_idx = next(
                (i for i in range(visible_start, len(slices)) if slices[i]["id"] == target_id),
                None,
            )
            if target_idx is None:
                if visible_start:
                    raise JsonRpcError(INVALID_REQUEST, f"turn not found: {target_id}")
                raise JsonRpcError(INVALID_PARAMS, f"Turn not found: {target_id}")
            if target_id in active_turn_ids or slices[target_idx].get("status") == "inProgress":
                raise JsonRpcError(INVALID_PARAMS, f"Cannot fork at in-progress turn: {target_id}")
            cut_idx = target_idx + 1 if last_turn_id else target_idx
            kept_transcript = [msg for group in slice_messages[:cut_idx] for msg in group]
            dropped_transcript = [msg for group in slice_messages[cut_idx:] for msg in group]
            transcript_override = kept_transcript
            snapshot_override, clear_compaction = await to_thread_cancel_safe(
                _truncate_context_snapshot_for_fork,
                source,
                kept_transcript=kept_transcript,
                dropped_transcript=dropped_transcript,
                kept_turns=slices[:cut_idx],
                cwd=effective_cwd,
            )
            # thread_processor.rs:5632-5645,5704-5717 uses the version from the
            # exact untrimmed history used for the cutoff. Full forks can read
            # the latest snapshot under the repository lock instead.
            fork_mav_override = resolve_history_multi_agent_version(
                source.context_snapshot, override=fork_mav_override, inherited=live_source_mav,
            )

        # An ordinary fork of an attached thread retains the last hidden boundary even
        # when the repository materializes its history and replaces parent_message_index.
        history_start = _thread_history_start(source)
        # The fork has its own analytics label. It cannot set the stored
        # session identity used by subagent routing and read receipts.
        fork_meta: dict[str, Any] = {"thread_source": thread_source}
        if history_start and not attach_to_source:
            fork_meta["history_page_start"] = history_start
        merged_selection = (
            {**(dict(source.model_selection or {})), **model_updates}
            if model_updates
            else None
        )
        fork_policy: dict[str, Any] = {
            "approval_policy": approval_policy,
            "sandbox_mode": sandbox_mode,
            **instruction_overrides,
        }
        if sandbox_policy is not None:
            fork_policy["sandbox_policy"] = sandbox_policy
        if not paginated:
            fork_policy["history_mode"] = "legacy"
        from backend.conversations.rollout_lineage import RolloutLineageError

        warm = tid in self._loaded_threads and not _THREAD_COORDINATOR.closing_operation(store_id, tid)
        try:
            cloned = await to_thread_cancel_safe(
                self.repository.clone_conversation,
                tid,
                title=source.title or "New thread",
                branch_kind="fork",
                attach_to_source=attach_to_source,
                ephemeral=ephemeral,
                shallow=shallow,
                transcript_override=transcript_override,
                context_snapshot_override=snapshot_override,
                multi_agent_version_override=fork_mav_override,
                multi_agent_version_fallback=live_source_mav,
                app_server_meta_override=fork_meta,
                clear_compaction=clear_compaction,
                cwd_override=raw_cwd or None,
                permission_mode_override=mode,
                app_server_policy_override=fork_policy,
                app_server_settings_override=fork_settings_updates or None,
                model_selection_override=merged_selection,
            )
        except RolloutLineageError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
        if cloned is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
        if not cloned.ephemeral:
            await to_thread_cancel_safe(record_session_metadata, store_id, cloned)
        instruction_sources = await self._start_thread_instructions(cloned, cfg, effective_cwd)
        cloned_rt = self.thread_runtime(store_id, cloned.id)
        cloned_rt.history_initialization = "warm_fork" if warm else "cold_fork"
        inherited_mav = multi_agent_version_from_snapshot(cloned.context_snapshot)
        if inherited_mav is not None:
            self._set_thread_multi_agent_version(
                cloned.id, inherited_mav, owner=cloned_rt, only_if_unset=True
            )
        if cloned_rt.agent_status is None:
            self._set_thread_agent_status(cloned.id, "pending_init", owner=cloned_rt)
        if raw_pred_mode:
            # codex-rs thread_processor.rs:5438-5459 (AutoCompactionDisabled, McpServersDisabled).
            cloned_rt.auto_compaction_disabled = True
            if raw_disable_pred_mcp and self._parent_has_additional_tools(source):
                sel = dict(cloned.model_selection or {})
                pred_model = str(sel.get("model") or getattr(cfg.llm, "model", "") or "").strip()
                pred_provider = str(sel.get("provider") or getattr(cfg.llm, "provider", "") or "").strip()
                if pred_model:
                    runtime = self.model_runtime
                    if runtime is None:
                        try:
                            _, _, runtime = await self._capture_model_list_owner(
                                effective_cwd.resolve(),
                                resolve_credentials=False,
                                config=cfg,
                            )
                        except Exception:
                            runtime = None
                    definition = runtime.get_model(pred_provider, pred_model) if runtime is not None else None
                    if definition is not None and bool(definition.extra.get("use_responses_lite")):
                        cloned_rt.mcp_servers_disabled = True
        self._loaded_threads[cloned.id] = (
            pred_unload_delay_secs if pred_unload_delay_secs is not None else cfg.thread_unload_delay_secs
        )
        self._session_end_fired.discard(cloned.id)
        self._subscribe_thread(cloned.id, session)
        thread = self._serialize_thread_for_service(cloned, include_turns=not exclude_turns)
        if isinstance(cloned.history_base, dict):
            hb = cloned.history_base
            thread["historyBase"] = {
                "threadId": hb.get("thread_id"),
                "endOrdinalExclusive": hb.get("end_ordinal_exclusive"),
                **(
                    {"endByteOffset": hb["end_byte_offset"]}
                    if hb.get("end_byte_offset") is not None
                    else {}
                ),
                **(
                    {"sourceGeneration": hb["source_generation"]}
                    if hb.get("source_generation") is not None
                    else {}
                ),
                **(
                    {"snapshotHistoryCount": hb["snapshot_history_count"]}
                    if hb.get("snapshot_history_count") is not None
                    else {}
                ),
                **({"hidesParent": True} if hb.get("hides_parent") else {}),
            }
        replay_usage = restored_token_usage(cloned, thread["turns"], history=thread["turns"]) if thread["turns"] else None
        return await self._thread_lifecycle_response(thread, cloned, cfg, session, replay_usage=replay_usage,
            notify_started=not attach_to_source, instruction_sources=instruction_sources)

    async def _close_and_drop_thread_runtime(self, tid: str) -> None:
        popped_rt = self._thread_runtimes.pop((self._store_id(), tid), None)
        self._clear_thread_agent_state(tid, runtime=popped_rt)
        if popped_rt is not None:
            await self._close_thread_runtime(popped_rt)

    @staticmethod
    async def _close_thread_runtime(runtime: Any) -> None:
        await runtime.finish_startup_prewarm(cancel=True)
        for name in ("responses_session", "realtime_runtime", "mcp_connections",
                     "node_repl_companions", "cua_repl_companions", "thread_environments"):
            resource = getattr(runtime, name, None)
            if not callable(getattr(resource, "aclose", None)):
                continue
            try:
                await resource.aclose()
            except Exception:
                logger.debug("Ignoring error closing thread resource %s", name, exc_info=True)
            setattr(runtime, name, None)

    async def _truncate_thread_at_cut(
        self,
        tid: str,
        *,
        record: Any,
        slices: list[dict[str, Any]],
        slice_messages: list[list[Any]],
        cut_idx: int,
    ) -> Any:
        from backend.conversations.models import normalize_memory_mode
        from backend.conversations.read_state import retire_removed_unread_turn, stored_read_receipt
        from backend.memory.pollution import pollution_sources_from_transcript

        kept_transcript = [msg for group in slice_messages[:cut_idx] for msg in group]
        dropped_transcript = [msg for group in slice_messages[cut_idx:] for msg in group]
        effective_cwd = Path(record.execution_cwd or record.workspace_root or self.default_workspace)
        snapshot_override, clear_compaction = await to_thread_cancel_safe(
            _truncate_context_snapshot_for_fork,
            record,
            kept_transcript=kept_transcript,
            dropped_transcript=dropped_transcript,
            kept_turns=slices[:cut_idx],
            cwd=effective_cwd,
        )

        updated = copy.deepcopy(record)
        previous_read_revision = (
            updated.read_state.get("revision") if isinstance(updated.read_state, dict) else None
        )
        if previous_read_revision:
            retire_removed_unread_turn(
                updated,
                kept_transcript,
                expected_revision=str(previous_read_revision),
            )
        receipt_update = (
            stored_read_receipt(updated)
            if isinstance(updated.read_state, dict) and updated.read_state.get("revision") != previous_read_revision
            else None
        )
        updated.transcript = kept_transcript
        if snapshot_override is not None:
            updated.context_snapshot = snapshot_override
        # thread_processor.rs:2422–2426 and local/revert_thread.rs:124 keep
        # the session version even when the first TurnContext is removed.
        version = self._selected_multi_agent_version(tid, record)
        if version is not None:
            updated.context_snapshot["multi_agent_version"] = version
        if dropped_transcript:
            record_turn_cut(updated.context_snapshot, slices[:cut_idx])
        if dropped_transcript and not kept_transcript:
            # thread_history/read.rs:204–231 checks saved history mode even
            # when no turns survive the cut. Do not retain their payloads.
            updated.context_snapshot.setdefault("app_server_meta", {})["history_mode"] = "paginated"
        updated.last_published_turn = str(slices[cut_idx - 1].get("id") or "") if cut_idx > 0 else ""

        # Recompute memory pollution from retained transcript (aligning WS rollback & Codex).
        normalized_sources = pollution_sources_from_transcript(kept_transcript)
        updated.memory_polluted = bool(normalized_sources)
        updated.memory_pollution_sources = normalized_sources
        if normalized_sources:
            updated.memory_mode = "polluted"
        elif str(updated.memory_mode or "").strip().lower() == "polluted":
            updated.memory_mode = normalize_memory_mode(
                "enabled",
                conversation_type=getattr(updated, "conversation_type", "main"),
            )

        # Clear stale summary generated from dropped turns so thread/list preview stays accurate.
        if dropped_transcript or not kept_transcript:
            updated.summary = ""

        if clear_compaction:
            updated.compaction_state = "clean"
            updated.compaction_summary = ""
            updated.committed_compaction_commands = {}
            if isinstance(updated.context_snapshot, dict):
                updated.context_snapshot.pop("compaction_summary", None)
                updated.context_snapshot.pop("compaction_state", None)

        saved = await to_thread_cancel_safe(
            self.repository.save_conversation,
            updated,
            read_receipt_update=receipt_update,
        )
        # Prune stale file-rewind checkpoints from rolled-back / reverted turns
        # so subsequent rewind calls cannot resurrect discarded edits (UNCOV-09).
        try:
            from backend.checkpoint import CheckpointManager

            dropped_tool_call_ids: set[str] = set()
            for msg in dropped_transcript:
                if not isinstance(msg, dict):
                    continue
                direct_tcid = str(msg.get("tool_call_id") or "").strip()
                if direct_tcid:
                    dropped_tool_call_ids.add(direct_tcid)
                for tc in msg.get("tool_calls") or ():
                    if isinstance(tc, dict):
                        tc_id = str(tc.get("id") or tc.get("call_id") or "").strip()
                        if tc_id:
                            dropped_tool_call_ids.add(tc_id)
                for block in msg.get("content_blocks") or ():
                    if isinstance(block, dict):
                        tc_id = str(block.get("tool_call_id") or block.get("call_id") or "").strip()
                        if tc_id:
                            dropped_tool_call_ids.add(tc_id)
            cutoff_ts = ""
            for msg in reversed(kept_transcript):
                if isinstance(msg, dict):
                    ts = str(msg.get("timestamp") or msg.get("created_at") or "").strip()
                    if ts:
                        cutoff_ts = ts
                        break
            checkpoint_mgr = CheckpointManager()
            if not kept_transcript:
                await to_thread_cancel_safe(checkpoint_mgr.delete_for_conversation, tid)
            elif dropped_tool_call_ids or cutoff_ts:
                await to_thread_cancel_safe(
                    checkpoint_mgr.delete_matching_for_conversation,
                    tid,
                    tool_call_ids=dropped_tool_call_ids,
                    after_timestamp=cutoff_ts or None,
                )
        except Exception:
            logger.debug("Failed to prune rolled-back checkpoints for thread %s", tid, exc_info=True)
        await self._close_and_drop_thread_runtime(tid)
        if version is not None and tid in self._loaded_threads:
            self._set_thread_multi_agent_version(tid, version, owner=self.thread_runtime(self._store_id(), tid))
        return saved

    async def handle_thread_rollback(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        self._ensure_not_draining()
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        raw_num = params.get("numTurns")
        if isinstance(raw_num, bool) or not isinstance(raw_num, int) or raw_num < 1:
            raise JsonRpcError(INVALID_PARAMS, "numTurns must be a positive integer")

        store_id = self._store_id()
        acquired, existing = _THREAD_COORDINATOR.try_begin_closing(store_id, tid, "rollback")
        if not acquired:
            raise JsonRpcError(
                INVALID_REQUEST,
                f"Thread is closing ({existing}): {tid}",
                data={"codexErrorInfo": "threadRollbackFailed"},
            )
        claim = None
        try:
            try:
                record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
            except ValueError as exc:
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"invalid thread id: {exc}",
                    data={"codexErrorInfo": "threadRollbackFailed"},
                ) from exc
            if record is None:
                raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
            if bool(getattr(record, "archived", False)):
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"Thread is archived: {tid}",
                    data={"codexErrorInfo": "threadRollbackFailed"},
                )
            # Align with handle_thread_revert / codex-rs thread_processor.rs:2274.
            self._ensure_direct_input_allowed(tid, record)
            if bool(getattr(record, "ephemeral", False)):
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"Cannot rollback an ephemeral thread: {tid}",
                    data={"codexErrorInfo": "threadRollbackFailed"},
                )

            active_turn_ids = self._active_turn_ids_for(tid)
            if active_turn_ids:
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"Cannot rollback thread while a turn is active: {tid}",
                    data={"codexErrorInfo": "threadRollbackFailed"},
                )

            deadline = time.monotonic() + self._drain_timeout
            claim = await self._acquire_query_guard_with_deadline(tid, operation="rollback", deadline=deadline)
            try:
                record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
            except ValueError as exc:
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"invalid thread id: {exc}",
                    data={"codexErrorInfo": "threadRollbackFailed"},
                ) from exc
            if record is None:
                raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
            if bool(getattr(record, "archived", False)):
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"Thread is archived: {tid}",
                    data={"codexErrorInfo": "threadRollbackFailed"},
                )

            slices, slice_messages, visible_start = _build_turn_slices(record)
            available = len(slices) - visible_start
            if raw_num > available:
                raise JsonRpcError(
                    INVALID_PARAMS,
                    f"Cannot rollback {raw_num} turn(s); thread only has {available} turn(s)",
                    data={"codexErrorInfo": "threadRollbackFailed"},
                )
            if any(turn.get("status") == "inProgress" for turn in slices[len(slices) - raw_num :]):
                raise JsonRpcError(
                    INVALID_REQUEST,
                    "Cannot rollback an in-progress turn",
                    data={"codexErrorInfo": "threadRollbackFailed"},
                )

            saved = await self._truncate_thread_at_cut(
                tid,
                record=record,
                slices=slices,
                slice_messages=slice_messages,
                cut_idx=len(slices) - raw_num,
            )
            return {
                "thread": self._serialize_thread_for_service(
                    saved,
                    include_turns=True,
                    active_turn_ids=(),
                )
            }
        finally:
            if claim is not None:
                conversation_query_guards().end(claim)
            _THREAD_COORDINATOR.end_closing(store_id, tid, "rollback")

    async def handle_thread_revert(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        # codex-rs thread_processor.rs:697-719, 2261-2473.
        self._ensure_not_draining()
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        before_turn_id = str(params.get("beforeTurnId") or "").strip()
        if not before_turn_id:
            raise JsonRpcError(INVALID_PARAMS, "beforeTurnId is required")

        store_id = self._store_id()
        acquired, existing = _THREAD_COORDINATOR.try_begin_closing(store_id, tid, "revert")
        if not acquired:
            raise JsonRpcError(INVALID_REQUEST, f"Thread is closing ({existing}): {tid}")
        claim = None
        try:
            try:
                record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
            except ValueError as exc:
                raise JsonRpcError(INVALID_REQUEST, f"invalid thread id: {exc}") from exc
            if record is None:
                raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
            if bool(getattr(record, "archived", False)):
                raise JsonRpcError(INVALID_REQUEST, f"Thread is archived: {tid}")
            # codex-rs thread_processor.rs:2274-2285.
            self._ensure_direct_input_allowed(tid, record)
            if bool(getattr(record, "ephemeral", False)):
                raise JsonRpcError(INVALID_REQUEST, "ephemeral threads do not support thread/revert")
            if history_mode(record) != "paginated":
                raise JsonRpcError(INVALID_REQUEST, "thread/revert only supports paginated threads")

            deadline = time.monotonic() + self._drain_timeout
            await self._drain_active_work_for_mutation(
                tid,
                store_id=store_id,
                operation="revert",
                termination="reverted",
                deadline=deadline,
            )
            claim = await self._acquire_query_guard_with_deadline(tid, operation="revert", deadline=deadline)

            # Re-read after shutdown/drain so any interrupted turn flushed to disk is visible.
            try:
                record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
            except ValueError as exc:
                raise JsonRpcError(INVALID_REQUEST, f"invalid thread id: {exc}") from exc
            if record is None:
                raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
            if bool(getattr(record, "archived", False)):
                raise JsonRpcError(INVALID_REQUEST, f"Thread is archived: {tid}")

            slices, slice_messages, visible_start = _build_turn_slices(record)
            cut_idx = next((i for i in range(visible_start, len(slices)) if slices[i]["id"] == before_turn_id), None)
            if cut_idx is None:
                if visible_start:
                    raise JsonRpcError(INVALID_REQUEST, f"turn not found: {before_turn_id}")
                raise JsonRpcError(INVALID_PARAMS, f"Turn not found in thread: {before_turn_id}")
            if any(turn.get("status") == "inProgress" for turn in slices[cut_idx:]):
                raise JsonRpcError(INVALID_REQUEST, "Cannot revert an in-progress turn")

            saved = await self._truncate_thread_at_cut(
                tid,
                record=record,
                slices=slices,
                slice_messages=slice_messages,
                cut_idx=cut_idx,
            )
            turns, entries = _thread_history_page(saved)
            start = _thread_history_start(saved)
            turns_backwards_cursor, items_backwards_cursor = _thread_pagination_cursors(TurnHistory(saved, turns, start), entries, start)
            thread_payload = self._serialize_thread_for_service(saved, include_turns=False, active_turn_ids=())
            thread_payload["turns"] = []
            await self._broadcast_after_response("thread/reverted", {"threadId": tid}, trigger_session=session)
            return {
                "thread": thread_payload,
                "turnsBackwardsCursor": turns_backwards_cursor,
                "itemsBackwardsCursor": items_backwards_cursor,
            }
        finally:
            if claim is not None:
                conversation_query_guards().end(claim)
            _THREAD_COORDINATOR.end_closing(store_id, tid, "revert")

    def _supports_projects(self) -> bool:
        """Return whether the configured project store supports project operations."""
        store = self._project_store()
        if store is None:
            return False
        supports = getattr(store, "supports_projects", None)
        if callable(supports):
            return bool(supports())
        if supports is not None:
            return bool(supports)
        return True

    async def _validate_project_id_exists(
        self,
        project_id: str,
        *,
        not_found_code: int = INVALID_PARAMS,
    ) -> tuple[str, Any]:
        """Validate projectId existence against the configured project store.

        Raises METHOD_NOT_FOUND when projects are unsupported, `not_found_code`
        (INVALID_REQUEST for thread/start and thread/metadata/update, INVALID_PARAMS
        for thread/list) with "project not found: <id>" when missing, and
        INTERNAL_ERROR on read errors.
        """
        if not self._supports_projects():
            raise JsonRpcError(METHOD_NOT_FOUND, "projects is not supported yet")
        try:
            resolved_pid, resolved_proj, _, _ = await to_thread_cancel_safe(
                self._find_project_by_id,
                project_id,
            )
        except JsonRpcError as exc:
            if exc.code == INVALID_PARAMS:
                raise JsonRpcError(
                    not_found_code,
                    f"project not found: {project_id}",
                ) from exc
            raise
        except Exception as exc:
            raise JsonRpcError(
                INTERNAL_ERROR,
                f"failed to read project: {exc}",
            ) from exc
        return resolved_pid, resolved_proj

    async def handle_thread_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from backend.conversations.thread_sections import is_builtin_pinned_section_id

        raw_archived = params.get("archived")
        if raw_archived is not None and not isinstance(raw_archived, bool):
            raise JsonRpcError(INVALID_PARAMS, "archived must be a boolean")
        archived_filter = False if raw_archived is None else raw_archived

        has_section_filter = "sectionId" in params
        raw_section_id = params.get("sectionId")
        if has_section_filter and raw_section_id is not None:
            if not isinstance(raw_section_id, str):
                raise JsonRpcError(INVALID_PARAMS, "sectionId must be a string or null")
            # codex-rs state/src/runtime/threads.rs:1572-1580,
            # thread-store/src/in_memory.rs:1040-1042: exact equality match with
            # no empty/whitespace rejection, so unmatched IDs return empty data.
            section_filter = raw_section_id
        else:
            section_filter = None

        has_project_filter = "projectId" in params
        # codex-rs thread_processor.rs:2798-2800.
        if has_project_filter and not self._supports_projects():
            raise JsonRpcError(METHOD_NOT_FOUND, "projects is not supported yet")
        raw_project_id = params.get("projectId")
        project_filter_values: set[str] | None = None
        if has_project_filter and raw_project_id is not None:
            if not isinstance(raw_project_id, str):
                raise JsonRpcError(INVALID_PARAMS, "projectId must be a non-empty string or null")
            if raw_project_id == "":
                # codex-rs thread_processor.rs:2802-2804: raw .is_empty() -> invalid_params (-32602).
                raise JsonRpcError(INVALID_PARAMS, "projectId must not be empty")
            project_filter = raw_project_id
            # codex-rs thread_processor.rs:2805-2816: validate projectId existence.
            resolved_pid, resolved_proj = await self._validate_project_id_exists(project_filter)
            project_filter_values = {
                v
                for v in (project_filter, resolved_pid, getattr(resolved_proj, "path", None))
                if isinstance(v, str) and v
            }
        else:
            project_filter = None

        raw_included = (
            params["includedIds"]
            if "includedIds" in params
            else params.get("includedThreadIds")
        )
        included_ids: set[str] | None = None
        if raw_included is not None:
            if not isinstance(raw_included, list):
                raise JsonRpcError(INVALID_PARAMS, "includedIds must be an array of strings")
            if len(raw_included) > _THREAD_LIST_MAX_EXCLUDED_IDS:
                raise JsonRpcError(
                    INVALID_PARAMS,
                    f"includedIds accepts at most {_THREAD_LIST_MAX_EXCLUDED_IDS} entries",
                )
            included_ids = set()
            for item in raw_included:
                if not isinstance(item, str) or not item.strip():
                    raise JsonRpcError(INVALID_PARAMS, "invalid included thread id")
                included_ids.add(item.strip())

        raw_listing_scope = params.get("listingScope")
        if raw_listing_scope is not None:
            if not isinstance(raw_listing_scope, str) or raw_listing_scope.strip() not in {"default", "forkSource"}:
                raise JsonRpcError(INVALID_PARAMS, f"invalid listingScope: {raw_listing_scope!r}")
            listing_scope = raw_listing_scope.strip()
        else:
            listing_scope = "default"

        raw_list_forks = params.get("listForks", False)
        if not isinstance(raw_list_forks, bool):
            raise JsonRpcError(INVALID_PARAMS, "listForks must be a boolean")
        is_fork_listing = listing_scope == "forkSource" or raw_list_forks
        fork_source_id = str(
            params.get("forkSourceThreadId")
            or params.get("sourceThreadId")
            or (params.get("parentThreadId") if is_fork_listing else "")
            or ""
        ).strip()
        if is_fork_listing and not fork_source_id:
            raise JsonRpcError(
                INVALID_PARAMS,
                "forkSourceThreadId (or sourceThreadId) is required when listingScope='forkSource' or listForks=true",
            )

        raw_originators = params.get("originators")
        if raw_originators is not None:
            if not isinstance(raw_originators, list) or not all(isinstance(v, str) for v in raw_originators):
                raise JsonRpcError(INVALID_PARAMS, "originators must be an array of strings")
            if raw_originators:
                raise JsonRpcError(
                    INVALID_PARAMS,
                    "originator filtering is not supported by the local app-server",
                )

        raw_source_kinds = params.get("sourceKinds")
        source_kinds_provided = raw_source_kinds is not None
        source_kinds_filter: set[str] | None = None
        if raw_source_kinds is not None:
            if not isinstance(raw_source_kinds, list):
                raise JsonRpcError(INVALID_PARAMS, "sourceKinds must be an array of strings")
            parsed_source_kinds: set[str] = set()
            for entry in raw_source_kinds:
                if not isinstance(entry, str) or entry not in _THREAD_LIST_SOURCE_KINDS:
                    raise JsonRpcError(INVALID_PARAMS, f"invalid sourceKind: {entry!r}")
                parsed_source_kinds.add(entry)
            if parsed_source_kinds:
                source_kinds_filter = parsed_source_kinds

        raw_use_state_db_only = params.get("useStateDbOnly", False)
        if raw_use_state_db_only is None:
            use_state_db_only = False
        elif isinstance(raw_use_state_db_only, bool):
            use_state_db_only = raw_use_state_db_only
        else:
            raise JsonRpcError(INVALID_PARAMS, "useStateDbOnly must be a boolean")

        raw_include_attached = params.get("includeAttachedThreads", False)
        if raw_include_attached is None:
            include_attached_threads = False
        elif isinstance(raw_include_attached, bool):
            include_attached_threads = raw_include_attached
        else:
            raise JsonRpcError(INVALID_PARAMS, "includeAttachedThreads must be a boolean")

        parent_thread_id: str | None = (
            None
            if is_fork_listing
            else _validate_relation_thread_id(params.get("parentThreadId"), field_name="parentThreadId")
        )
        ancestor_thread_id = _validate_relation_thread_id(
            params.get("ancestorThreadId"), field_name="ancestorThreadId"
        )
        attached_to_thread_id = _validate_relation_thread_id(
            params.get("attachedToThreadId"), field_name="attachedToThreadId"
        )
        if attached_to_thread_id is not None and (
            parent_thread_id is not None or ancestor_thread_id is not None or is_fork_listing
        ):
            raise JsonRpcError(
                INVALID_REQUEST,
                "attachedToThreadId cannot be combined with parentThreadId or ancestorThreadId",
            )
        if parent_thread_id is not None and ancestor_thread_id is not None:
            raise JsonRpcError(
                INVALID_REQUEST,
                "parentThreadId and ancestorThreadId are mutually exclusive",
            )
        if is_fork_listing and ancestor_thread_id is not None:
            raise JsonRpcError(
                INVALID_REQUEST,
                "parentThreadId and ancestorThreadId are mutually exclusive",
            )
        if parent_thread_id is not None:
            parent_thread_id = _ensure_valid_relation_thread_id_format(
                parent_thread_id, label="parent thread id"
            )
        if ancestor_thread_id is not None:
            ancestor_thread_id = _ensure_valid_relation_thread_id_format(
                ancestor_thread_id, label="ancestor thread id"
            )
        if attached_to_thread_id is not None:
            attached_to_thread_id = _ensure_valid_relation_thread_id_format(
                attached_to_thread_id, label="attached thread parent id"
            )

        raw_excluded = params.get("excludedThreadIds")
        excluded_ids: set[str] = set()
        if raw_excluded is not None:
            if not isinstance(raw_excluded, list):
                raise JsonRpcError(INVALID_PARAMS, "excludedThreadIds must be an array of strings")
            if len(raw_excluded) > _THREAD_LIST_MAX_EXCLUDED_IDS:
                raise JsonRpcError(
                    INVALID_PARAMS,
                    f"excludedThreadIds accepts at most {_THREAD_LIST_MAX_EXCLUDED_IDS} entries",
                )
            # codex-rs thread_processor.rs:2784-2790 validates each excluded thread id with INVALID_PARAMS.
            from backend.conversations.models import CONVERSATION_ID_PATTERN

            for item in raw_excluded:
                if not isinstance(item, str) or not item.strip():
                    raise JsonRpcError(INVALID_PARAMS, "invalid excluded thread id")
                cleaned = item.strip()
                if not (
                    _UUID_THREAD_ID_RE.fullmatch(cleaned)
                    or CONVERSATION_ID_PATTERN.fullmatch(cleaned)
                ):
                    raise JsonRpcError(INVALID_PARAMS, f"invalid excluded thread id: {cleaned}")
                excluded_ids.add(cleaned)

        raw_providers = params.get("modelProviders")
        provider_filter: set[str] | None = None
        if raw_providers is not None:
            if not isinstance(raw_providers, list) or not all(isinstance(p, str) for p in raw_providers):
                raise JsonRpcError(INVALID_PARAMS, "modelProviders must be an array of strings")
            cleaned_providers = {p.strip().lower() for p in raw_providers if p.strip()}
            if cleaned_providers:
                provider_filter = cleaned_providers

        raw_cwd = params.get("cwd")
        cwd_filter: set[str] | None = None
        if raw_cwd is not None:
            if isinstance(raw_cwd, str):
                if not raw_cwd.strip():
                    raise JsonRpcError(INVALID_PARAMS, "cwd filter must not be empty")
                cwd_filter = {_normalize_cwd_for_filter(raw_cwd)}
            elif isinstance(raw_cwd, list):
                normalized_cwds: set[str] = set()
                for entry in raw_cwd:
                    if not isinstance(entry, str) or not entry.strip():
                        raise JsonRpcError(INVALID_PARAMS, "cwd filter entries must be non-empty strings")
                    normalized_cwds.add(_normalize_cwd_for_filter(entry))
                cwd_filter = normalized_cwds
            else:
                raise JsonRpcError(INVALID_PARAMS, "cwd must be a string or an array of strings")

        raw_search_term = params.get("searchTerm")
        search_needle = ""
        if raw_search_term is not None:
            if not isinstance(raw_search_term, str):
                raise JsonRpcError(INVALID_PARAMS, "searchTerm must be a string")
            search_needle = raw_search_term.strip().lower()

        if include_attached_threads and not search_needle:
            raise JsonRpcError(
                INVALID_REQUEST,
                "includeAttachedThreads requires a non-empty searchTerm",
            )

        raw_sort_key = params.get("sortKey")
        if raw_sort_key is None:
            sort_key = "created_at"
        elif isinstance(raw_sort_key, str) and raw_sort_key.strip().lower() in _THREAD_LIST_SORT_KEYS:
            sort_key = _THREAD_LIST_SORT_KEYS[raw_sort_key.strip().lower()]
        else:
            raise JsonRpcError(INVALID_PARAMS, f"invalid sortKey: {raw_sort_key!r}")

        default_direction = "asc" if sort_key == "section_position" else "desc"
        sort_direction = _parse_sort_direction(params, default=default_direction)

        raw_limit = params.get("limit")
        if raw_limit is None:
            page_limit = _THREAD_LIST_DEFAULT_LIMIT
        elif isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or raw_limit < 0:
            raise JsonRpcError(INVALID_PARAMS, "limit must be a non-negative integer")
        else:
            page_limit = max(1, min(raw_limit, _THREAD_LIST_MAX_LIMIT))

        raw_cursor = params.get("cursor")
        decoded_cursor = (
            _decode_thread_list_cursor(raw_cursor, expected_sort_key=sort_key)
            if raw_cursor is not None
            else None
        )

        parent_scoped = bool(
            parent_thread_id is not None
            or ancestor_thread_id is not None
            or attached_to_thread_id is not None
            or is_fork_listing
            or included_ids is not None
        )

        def _list_filtered() -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]], str | None, str | None]:
            if included_ids is not None and not included_ids:
                return [], {}, None, None
            include_attached = bool(
                is_fork_listing
                or included_ids is not None
                or attached_to_thread_id is not None
                or include_attached_threads
            )
            list_fn = self.repository.list_conversations
            try:
                if use_state_db_only:
                    try:
                        rows = list(list_fn(include_attached=include_attached, use_state_db_only=True))
                    except TypeError:
                        rows = list(list_fn(include_attached=include_attached))
                else:
                    rows = list(list_fn(include_attached=include_attached))
            except ValueError as exc:
                raise JsonRpcError(INTERNAL_ERROR, str(exc)) from exc

            ancestor_descendant_ids: set[str] | None = None
            if ancestor_thread_id is not None:
                children_by_parent: dict[str, list[str]] = {}
                for row in rows:
                    if bool(getattr(row, "ephemeral", False)):
                        continue
                    if str(getattr(row, "attached_to_thread_id", "") or "").strip():
                        continue
                    row_parent = str(getattr(row, "parent_conversation_id", "") or "").strip()
                    if row_parent:
                        children_by_parent.setdefault(row_parent, []).append(str(row.id))
                descendants: set[str] = set()
                queue: list[str] = list(children_by_parent.get(ancestor_thread_id, ()))
                while queue:
                    current_id = queue.pop()
                    if current_id == ancestor_thread_id or current_id in descendants:
                        continue
                    descendants.add(current_id)
                    queue.extend(children_by_parent.get(current_id, ()))
                ancestor_descendant_ids = descendants

            section_member_ids: set[str] | None = None
            assigned_ids: set[str] = set()
            section_rank_by_id: dict[str, int] = {}
            if has_section_filter or sort_key == "section_position":
                sections = self.repository.thread_sections.list()
                for section in sections:
                    item_keys = [
                        str(k).removeprefix("thread:")
                        for k in (section.get("item_keys") or [])
                        if isinstance(k, str) and k.startswith("thread:")
                    ]
                    assigned_ids.update(item_keys)
                    for idx, tid in enumerate(item_keys):
                        section_rank_by_id.setdefault(tid, idx)
                    if section_filter is not None and section.get("id") == section_filter:
                        section_member_ids = set(item_keys)
                        section_rank_by_id = {tid: idx for idx, tid in enumerate(item_keys)}

            preview_cache: dict[str, str] = {}
            fallback_provider: str | None = None

            def _get_fallback_provider() -> str:
                nonlocal fallback_provider
                if fallback_provider is None:
                    fallback_provider = self._resolve_fallback_provider()
                return fallback_provider

            def _preview_for_row(row: Any) -> str:
                rid = str(row.id)
                if rid in preview_cache:
                    return preview_cache[rid]
                direct = _extract_thread_preview(row)
                if direct:
                    preview_cache[rid] = direct
                    return direct
                if not use_state_db_only and int(getattr(row, "message_count", 0) or 0) > 0:
                    full_record = self.repository.get_conversation(rid)
                    direct = _extract_thread_preview(row, fallback_record=full_record)
                preview_cache[rid] = direct
                return direct

            matched_rows: list[Any] = []
            for row in rows:
                rid = str(row.id)
                if bool(getattr(row, "ephemeral", False)):
                    continue
                if included_ids is not None and rid not in included_ids:
                    continue
                if rid in excluded_ids:
                    continue
                row_attached_parent = str(getattr(row, "attached_to_thread_id", "") or "").strip()
                row_parent = str(getattr(row, "parent_conversation_id", "") or "").strip()
                if is_fork_listing:
                    row_fork_id = str(getattr(row, "fork_id", "") or "").strip()
                    if row_parent != fork_source_id and row_fork_id != fork_source_id:
                        continue
                elif attached_to_thread_id is not None:
                    if row_attached_parent != attached_to_thread_id:
                        continue
                elif parent_thread_id is not None:
                    if row_attached_parent or row_parent != parent_thread_id or rid == parent_thread_id:
                        continue
                elif ancestor_thread_id is not None:
                    if row_attached_parent or ancestor_descendant_ids is None or rid not in ancestor_descendant_ids:
                        continue
                elif not include_attached_threads and included_ids is None:
                    if row_attached_parent:
                        continue

                if source_kinds_filter is not None:
                    if not _thread_source_matches_kinds(row, source_kinds_filter):
                        continue
                elif not parent_scoped or source_kinds_provided:
                    if not _is_interactive_thread_source(row):
                        continue

                if bool(getattr(row, "archived", False)) is not archived_filter:
                    continue
                is_pinned = bool(getattr(row, "pinned", False))
                if has_section_filter:
                    if section_filter is None:
                        if is_pinned or rid in assigned_ids:
                            continue
                    elif is_builtin_pinned_section_id(section_filter):
                        if not is_pinned:
                            continue
                    else:
                        if is_pinned or section_member_ids is None or rid not in section_member_ids:
                            continue
                if has_project_filter:
                    row_project = str(getattr(row, "project_id", "") or "").strip() or None
                    if project_filter is None:
                        if row_project is not None:
                            continue
                    elif row_project not in (project_filter_values or {project_filter}):
                        continue
                if cwd_filter is not None:
                    row_cwd = str(getattr(row, "execution_cwd", "") or getattr(row, "workspace_root", "") or "")
                    if not row_cwd or _normalize_cwd_for_filter(row_cwd) not in cwd_filter:
                        continue
                if provider_filter is not None:
                    selection = getattr(row, "model_selection", None) or {}
                    row_provider = str(selection.get("provider") or "").strip().lower()
                    if not row_provider and not use_state_db_only:
                        # codex-rs rollout/src/list.rs:951-974 (ProviderMatcher): empty stored
                        # provider matches the configured default provider. The state DB path
                        # (state/src/runtime/threads.rs:1600-1609) compares stored values literally.
                        row_provider = _get_fallback_provider().strip().lower()
                    if row_provider not in provider_filter:
                        continue
                if search_needle:
                    row_name = _extract_thread_name(row) or ""
                    row_preview = _preview_for_row(row) or ""
                    if (
                        search_needle not in row_name.lower()
                        and search_needle not in row_preview.lower()
                    ):
                        continue
                matched_rows.append(row)

            def _row_sort_value(row: Any) -> int:
                if sort_key == "created_at":
                    return _timestamp_to_us(getattr(row, "created_at", None))
                if sort_key == "updated_at":
                    return _timestamp_to_us(getattr(row, "updated_at", None))
                if sort_key == "recency_at":
                    raw = getattr(row, "content_updated_at", None) or getattr(row, "updated_at", None)
                    return _timestamp_to_us(raw)
                return section_rank_by_id.get(str(row.id), 1_000_000_000)

            keyed_rows = [(_row_sort_value(row), str(row.id), row) for row in matched_rows]
            keyed_rows.sort(key=lambda entry: (entry[0], entry[1]), reverse=(sort_direction == "desc"))

            if decoded_cursor is not None:
                anchor_key, anchor_id, inclusive = decoded_cursor
                anchor = (anchor_key, anchor_id)
                if sort_direction == "desc":
                    keyed_rows = [
                        entry for entry in keyed_rows
                        if ((entry[0], entry[1]) <= anchor if inclusive else (entry[0], entry[1]) < anchor)
                    ]
                else:
                    keyed_rows = [
                        entry for entry in keyed_rows
                        if ((entry[0], entry[1]) >= anchor if inclusive else (entry[0], entry[1]) > anchor)
                    ]

            has_more = len(keyed_rows) > page_limit
            page_entries = keyed_rows[:page_limit]

            next_cursor: str | None = None
            if has_more and page_entries:
                last_val, last_id, _ = page_entries[-1]
                next_cursor = _encode_pagination_cursor(
                    {
                        "v": 1,
                        "kind": "thread_list",
                        "sortKey": sort_key,
                        "anchorKey": last_val,
                        "anchorId": last_id,
                        "inclusive": False,
                    }
                )

            backwards_cursor: str | None = None
            if page_entries:
                first_val, first_id, _ = page_entries[0]
                backwards_cursor = _encode_pagination_cursor(
                    {
                        "v": 1,
                        "kind": "thread_list",
                        "sortKey": sort_key,
                        "anchorKey": first_val,
                        "anchorId": first_id,
                        "inclusive": True,
                    }
                )

            section_map = (
                self.repository.thread_sections.thread_section_map()
                if getattr(self.repository, "thread_sections", None) is not None
                and callable(getattr(self.repository.thread_sections, "thread_section_map", None))
                else {}
            )
            result: list[dict[str, Any]] = []
            read_states: dict[str, dict[str, Any]] = {}
            store_id = self._store_id()
            summaries = {row.id: row for row in rows} if any(
                session_source_kind(row) == "subAgentThreadSpawn" for _, _, row in page_entries
            ) else {}
            for _val, rid, row in page_entries:
                result.append(
                    self._serialize_thread_for_service(
                        row,
                        preview_override=_preview_for_row(row),
                        store_id=store_id,
                        summary_lookup=summaries.get,
                        section_map=section_map,
                    )
                )
                if not bool(getattr(row, "archived", False)):
                    snap = _thread_read_state_snapshot(row)
                    if snap is not None:
                        read_states[rid] = snap
            # codex-rs app-server/src/request_processors/thread_processor.rs:2910-2919 &
            # thread_from_stored_thread (6791-6795): replace empty stored modelProvider
            # with the configured fallback provider without mutating _serialize_thread.
            if any(not str(item.get("modelProvider") or "").strip() for item in result):
                resolved_fallback = _get_fallback_provider()
                for item in result:
                    if not str(item.get("modelProvider") or "").strip():
                        item["modelProvider"] = resolved_fallback
            return result, read_states, next_cursor, backwards_cursor

        data, read_states, next_cursor, backwards_cursor = await to_thread_cancel_safe(_list_filtered)
        # codex-rs app-server/src/request_processors/thread_processor.rs:2920-2926 &
        # thread_enrichment.rs:14-90: overlay live status and settings for loaded threads.
        self._enrich_loaded_threads(data)
        return {
            "data": data,
            "readStates": read_states,
            "nextCursor": next_cursor,
            "backwardsCursor": backwards_cursor,
        }

    def _resolve_loaded_thread_status(
        self,
        tid: str,
        *,
        active_turn_ids: tuple[str, ...] | set[str] = (),
    ) -> dict[str, Any]:
        """Mirror ``codex-rs/app-server/src/thread_status.rs:287-301``."""
        if tid not in self._loaded_threads:
            return {"type": "notLoaded"}
        cached = copy.deepcopy(self._thread_status_cache.get(tid, {"type": "idle"}))
        if active_turn_ids and cached.get("type") in {"idle", "notLoaded"}:
            return {"type": "active", "activeFlags": []}
        return cached

    def _selected_multi_agent_version(self, tid: str, record: Any) -> str | None:
        owner = self._thread_runtimes.get((self._store_id(), tid))
        return (
            self._resolve_thread_multi_agent_version(tid, owner)
            or multi_agent_version_from_snapshot(getattr(record, "context_snapshot", None))
        )

    def _ensure_direct_input_allowed(self, tid: str, record: Any) -> None:
        """Mirror ``codex-rs/app-server/src/request_processors/thread_input.rs:23-36``."""
        if session_source_kind(record) != "subAgentThreadSpawn":
            return
        mav = self._selected_multi_agent_version(tid, record)
        if not _can_accept_direct_input(mav, is_thread_spawn=True):
            raise JsonRpcError(
                INVALID_REQUEST,
                _DIRECT_INPUT_TO_MULTI_AGENT_V2_SUBAGENT_ERROR,
            )

    def _ensure_queue_direct_input_allowed(self, tid: str, record: Any) -> None:
        """Mirror ``codex-rs/app-server/src/request_processors/thread_queue_processor.rs:298-315``."""
        if session_source_kind(record) != "subAgentThreadSpawn":
            return
        owner = self._thread_runtimes.get((self._store_id(), tid))
        if tid not in self._loaded_threads and owner is None:
            raise JsonRpcError(
                INVALID_REQUEST,
                _DIRECT_INPUT_TO_UNLOADED_SUBAGENT_ERROR,
            )
        self._ensure_direct_input_allowed(tid, record)

    async def _resolve_direct_input_record(self, tid: str, record: Any) -> Any:
        """Upgrade a summary record to the full conversation record when checking sub-agent ownership."""
        if (
            session_source_kind(record) == "subAgentThreadSpawn"
            and self._resolve_thread_multi_agent_version(
                tid, self._thread_runtimes.get((self._store_id(), tid))
            )
            is None
        ):
            try:
                full_record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
            except ValueError as exc:
                raise JsonRpcError(INVALID_REQUEST, f"invalid thread id: {exc}") from exc
            if full_record is not None:
                return full_record
        return record

    def _resolve_thread_multi_agent_version(self, tid: str, owner: Any = None) -> str | None:
        raw = getattr(owner, "multi_agent_version", None) if owner is not None else None
        if raw is None:
            raw = self._thread_multi_agent_versions.get(tid)
        if isinstance(raw, str) and raw.strip():
            return raw.strip()
        return None

    def _resolve_thread_agent_status(self, tid: str, owner: Any = None) -> str | None:
        raw = getattr(owner, "agent_status", None) if owner is not None else None
        if raw is None:
            raw = self._thread_agent_statuses.get(tid)
        return _normalize_agent_status(raw)

    def _set_thread_multi_agent_version(
        self,
        tid: str,
        version: Any,
        *,
        owner: Any = None,
        only_if_unset: bool = False,
    ) -> None:
        """Write multi_agent_version to owner runtime (fallback dict when no owner exists)."""
        normalized = version.strip() if isinstance(version, str) and version.strip() else None
        if normalized is None:
            return
        rt = owner if owner is not None else self._thread_runtimes.get((self._store_id(), tid))
        if rt is not None:
            if not only_if_unset or getattr(rt, "multi_agent_version", None) is None:
                rt.multi_agent_version = normalized
        elif not only_if_unset or tid not in self._thread_multi_agent_versions:
            self._thread_multi_agent_versions[tid] = normalized

    def _set_thread_agent_status(
        self,
        tid: str,
        status: Any,
        *,
        owner: Any = None,
    ) -> None:
        """Write agent_status to owner runtime (fallback dict when no owner exists)."""
        if _normalize_agent_status(status) is None:
            return
        value = copy.deepcopy(status) if isinstance(status, Mapping) else status
        rt = owner if owner is not None else self._thread_runtimes.get((self._store_id(), tid))
        if rt is not None:
            rt.agent_status = value
        else:
            self._thread_agent_statuses[tid] = value

    def _clear_thread_agent_state(self, tid: str, *, runtime: Any = None) -> None:
        """Clear multi_agent_version & agent_status from fallback dicts and owner runtime."""
        self._thread_multi_agent_versions.pop(tid, None)
        self._thread_agent_statuses.pop(tid, None)
        rt = runtime if runtime is not None else self._thread_runtimes.get((self._store_id(), tid))
        if rt is not None:
            rt.multi_agent_version = None
            rt.agent_status = None

    @staticmethod
    def _requested_multi_agent_version(params: Mapping[str, Any]) -> str | None:
        for key in ("multiAgentVersion", "multi_agent_version"):
            val = params.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
        return None

    def _resolve_fallback_provider(self) -> str:
        """Resolve configured fallback model provider for empty stored thread records.

        Mirrors ``codex-rs/app-server/src/request_processors/thread_processor.rs``
        (``self.config.model_provider_id`` passed to ``thread_from_stored_thread``).
        """
        cfg = load_config(cwd=getattr(self, "default_workspace", None), resolve_credentials=False)
        stack = getattr(cfg, "config_layer_stack", None)
        settings = stack.effective_config() if stack is not None else None
        return (
            get_active_provider_id(settings)
            or str(getattr(getattr(cfg, "llm", None), "provider", "") or "openai").strip()
            or "openai"
        )

    def _enrich_loaded_threads(self, threads: list[dict[str, Any]]) -> None:
        """Overlay live status, settings, and sub-agent state onto listed threads.

        Mirrors ``codex-rs/app-server/src/request_processors/thread_enrichment.rs:14-90``.
        """
        store_id = self._store_id()
        for thread in threads:
            tid = str(thread.get("id") or "")
            if not tid:
                continue
            watched_status = self._thread_status_cache.get(tid)
            status = self._resolve_loaded_thread_status(
                tid,
                active_turn_ids=self._active_turn_ids_for(tid),
            )
            thread["status"] = status
            if status.get("type") == "notLoaded" or (
                watched_status is not None and watched_status.get("type") == "notLoaded"
            ):
                continue
            owner = self._thread_runtimes.get((store_id, tid))
            if owner is not None and owner.last_thread_settings is not None:
                _apply_live_thread_settings(thread, owner.last_thread_settings)
            if not _is_thread_spawn_source(thread):
                continue
            agent_status = self._resolve_thread_agent_status(tid, owner)
            if agent_status == "running":
                if watched_status is None:
                    thread["status"] = {"type": "active", "activeFlags": []}
            elif agent_status in {"pending_init", "interrupted", "completed"}:
                if watched_status is None:
                    thread["status"] = {"type": "idle"}
            elif agent_status == "errored":
                thread["status"] = {"type": "systemError"}
            elif agent_status in {"shutdown", "not_found"}:
                thread["status"] = {"type": "notLoaded"}
                continue
            mav = self._resolve_thread_multi_agent_version(tid, owner)
            if mav is not None:
                thread["canAcceptDirectInput"] = _can_accept_direct_input(
                    mav, is_thread_spawn=True
                )

    async def _recover_thread_journal(self, tid: str) -> None:
        """Replay unprojected execution-journal facts before exposing cold thread state."""
        if not tid or self._active_turn_ids_for(tid) or self.repository.is_live_ephemeral(tid):
            return
        try:
            from backend.services.conversation_projection_service import (
                recover_persisted_conversation_projections,
            )

            await recover_persisted_conversation_projections(
                self.repository,
                conversation_id=tid,
                runtime=getattr(self, "runtime", None),
            )
        except Exception:
            logger.debug("Execution journal recovery skipped for thread %s", tid, exc_info=True)

    async def handle_thread_read(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        # codex-rs thread_processor.rs:3115-3138 validates thread_id before loading view.
        raw_thread_id = params.get("threadId")
        if not isinstance(raw_thread_id, str):
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        if not raw_thread_id.strip():
            raise JsonRpcError(INVALID_REQUEST, "invalid thread id: threadId must not be empty")
        tid = raw_thread_id.strip()
        raw_include_turns = params.get("includeTurns")
        if raw_include_turns is None:
            include_turns = False
        elif isinstance(raw_include_turns, bool):
            include_turns = raw_include_turns
        else:
            raise JsonRpcError(INVALID_PARAMS, "includeTurns must be a boolean")
        if is_subagent_id(tid):
            record = await to_thread_cancel_safe(read_spawned_thread, self.repository, tid, include_turns=include_turns)
        else:
            _ensure_valid_relation_thread_id_format(tid, label="thread id")
            from backend.conversations.models import CONVERSATION_ID_PATTERN

            if not CONVERSATION_ID_PATTERN.fullmatch(tid):
                raise JsonRpcError(INVALID_REQUEST, f"thread not loaded: {tid}")
            if include_turns:
                await self._recover_thread_journal(tid)
            try:
                record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
            except ValueError as exc:
                raise JsonRpcError(INVALID_REQUEST, f"invalid thread id: {exc}") from exc
        if record is None or (record.ephemeral and tid not in self._loaded_threads):
            raise JsonRpcError(INVALID_REQUEST, f"thread not loaded: {tid}")
        if record.ephemeral and include_turns:
            raise JsonRpcError(INVALID_REQUEST, "ephemeral threads do not support includeTurns")
        if include_turns and not isinstance(record, SpawnedThreadView):
            record = await self._reconcile_thread_command_executions(record) or record
        active = self._active_turn_ids_for(record.id)
        response: dict[str, Any] = {
            "thread": self._serialize_thread_for_service(
                record,
                include_turns=include_turns,
                active_turn_ids=active,
            )
        }
        # codex-rs app-server/src/request_processors/thread_processor.rs:3236-3261 &
        # thread_from_stored_thread (6791-6795): replace empty stored modelProvider
        # with the configured fallback provider before overlaying live settings.
        if not str(response["thread"].get("modelProvider") or "").strip():
            response["thread"]["modelProvider"] = await to_thread_cancel_safe(
                self._resolve_fallback_provider
            )
        # A stored legacy view lacks the label. Resume still uses the original
        # session configuration, as does read before the first turn is stored.
        if history_mode(record) == "legacy" and has_materialized_history(record, active):
            response["thread"]["threadSource"] = None
        owner = self._thread_runtimes.get((self._store_id(), tid))
        # codex-rs thread_processor.rs:3212-3228, thread_lifecycle.rs:1443-1457, thread_status.rs:287-301.
        resolved_status = self._resolve_loaded_thread_status(tid, active_turn_ids=active)
        if resolved_status.get("type") != "active":
            for turn in response["thread"].get("turns") or ():
                if turn.get("status") == "inProgress":
                    turn["status"] = "interrupted"
        response["thread"]["status"] = resolved_status
        response["thread"]["environments"] = None
        persisted_effort = str((getattr(record, "model_selection", None) or {}).get("reasoning_effort") or "").strip()
        response["thread"]["reasoningEffort"] = persisted_effort or None
        # codex-rs thread_processor.rs:3325, 6808, 6998; thread_input.rs:12-21.
        # Unloaded threads return None; loaded spawned threads return None when
        # multi_agent_version is not tracked, otherwise apply can_accept_direct_input.
        if tid in self._loaded_threads:
            if session_source_kind(record) != "subAgentThreadSpawn":
                response["thread"]["canAcceptDirectInput"] = True
            else:
                mav = self._resolve_thread_multi_agent_version(tid, owner)
                response["thread"]["canAcceptDirectInput"] = (
                    _can_accept_direct_input(mav, is_thread_spawn=True)
                    if mav is not None
                    else None
                )
        else:
            response["thread"]["canAcceptDirectInput"] = None
        if tid in self._loaded_threads and owner is not None and owner.last_thread_settings is not None:
            # codex-rs request_processors.rs:622-635 (apply_live_thread_settings).
            _apply_live_thread_settings(response["thread"], owner.last_thread_settings)
        if record.ephemeral:
            # thread_processor.rs::load_live_thread_view has no persisted
            # preview, fork metadata or read receipt to overlay on the config.
            response["thread"].update(preview="", forkedFromId=None, name=None, path=None)
        if include_turns and response["thread"]["historyMode"] == "paginated":
            await self._notify_full_history(_session, read=True)
        # codex-rs protocol/v2/thread.rs:1771-1776 has no skip_serializing_if
        # on read_state, so readState is always present (null when unavailable).
        response["readState"] = None if record.ephemeral else _thread_read_state_snapshot(record)
        return response

    async def handle_thread_turns_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from .thread_items import has_materialized_history, is_local_thread

        tid = validate_turn_list(params)
        record = None
        if is_subagent_id(tid):
            record = await to_thread_cancel_safe(read_spawned_thread, self.repository, tid, include_turns=True)
        elif is_local_thread(tid):
            await self._recover_thread_journal(tid)
            record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        active = self._active_turn_ids_for(tid)
        if record is None or (
            tid not in self._loaded_threads
            and (record.ephemeral or not has_materialized_history(record, active))
        ):
            raise JsonRpcError(INVALID_REQUEST, f"thread not loaded: {tid}")
        if record.ephemeral:
            raise JsonRpcError(INVALID_REQUEST, "ephemeral threads do not support thread/turns/list")
        if not has_materialized_history(record, active):
            raise JsonRpcError(INVALID_REQUEST,
                f"thread {tid} is not materialized yet; thread/turns/list is unavailable before first user message")
        turns, _ = _thread_history_page(record, active_turn_ids=active)
        return TurnHistory(record, turns, _thread_history_start(record)).page(params, cursor=params.get("cursor"))

    async def handle_thread_search_occurrences(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from backend.conversations.search import (
            OccurrencesCursorError,
            decode_occurrences_cursor,
            search_turn_occurrences,
        )

        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        raw_term = params.get("searchTerm")
        if not isinstance(raw_term, str) or not raw_term.strip():
            raise JsonRpcError(INVALID_PARAMS, "thread/searchOccurrences requires a non-empty searchTerm")
        search_term = raw_term
        case_sensitive = bool(params.get("caseSensitive", False))
        page_size = _parse_page_limit(
            params.get("limit"),
            default=_THREAD_OCCURRENCES_DEFAULT_LIMIT,
            maximum=_THREAD_OCCURRENCES_MAX_LIMIT,
        )
        raw_cursor = params.get("cursor")
        if raw_cursor is not None:
            try:
                decode_occurrences_cursor(
                    raw_cursor,
                    thread_id=tid,
                    search_term=search_term,
                    case_sensitive=case_sensitive,
                )
            except OccurrencesCursorError as exc:
                raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc

        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None or record.ephemeral or history_mode(record) != "paginated":
            raise JsonRpcError(METHOD_NOT_FOUND, "thread/searchOccurrences is not supported yet")
        turns, _ = _thread_history_page(record, active_turn_ids=self._active_turn_ids_for(tid))

        history = TurnHistory(record, turns, _thread_history_start(record))
        try:
            return search_turn_occurrences(
                thread_id=tid,
                turns=turns,
                search_term=search_term,
                case_sensitive=case_sensitive,
                cursor=raw_cursor,
                limit=page_size,
                turn_cursor_builder=history.cursor,
            )
        except OccurrencesCursorError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc

    async def handle_thread_background_terminals_clean(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
        if self._background_manager is not None:
            running = self._background_manager.list_commands(include_completed=True, conversation_id=tid)
            for item in running:
                command_id = str(item.get("command_id") or "").strip()
                if not command_id:
                    continue
                await self._background_manager.terminate(command_id, conversation_id=tid)
        return {}

    async def handle_thread_background_terminals_list(
        self,
        params: dict[str, Any],
        _session: JsonRpcSession,
    ) -> dict[str, Any]:
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")

        raw_limit = params.get("limit")
        if raw_limit is None:
            limit = 50
        elif isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or raw_limit < 1:
            raise JsonRpcError(INVALID_PARAMS, "limit must be a positive integer")
        else:
            limit = min(raw_limit, 200)

        raw_cursor = params.get("cursor")
        offset = 0
        if raw_cursor is not None:
            if not isinstance(raw_cursor, str) or not raw_cursor.strip().isdigit():
                raise JsonRpcError(INVALID_PARAMS, "cursor must be a non-negative integer string")
            offset = int(raw_cursor.strip())

        running = (
            self._background_manager.list_commands(include_completed=False, conversation_id=tid)
            if self._background_manager is not None
            else []
        )
        entries = [
            {
                "itemId": str(
                    (self._command_executions.get(str(item.get("command_id") or "").strip()) or {}).get("item_id")
                    or item.get("item_id")
                    or item.get("command_id")
                    or ""
                ),
                "processId": self.command_execution_process_id(str(item.get("command_id") or ""), thread_id=tid),
                "command": str(item.get("command") or ""),
                "cwd": str(item.get("cwd") or record.workspace_root or self.default_workspace),
                "osPid": None,
                "cpuPercent": None,
                "rssKb": None,
            }
            for item in running
            if str(item.get("command_id") or "").strip()
        ]
        entries.sort(key=lambda entry: int(entry["processId"]) if entry["processId"].isdigit() else 0)
        if offset > len(entries):
            raise JsonRpcError(INVALID_PARAMS, f"cursor {offset} exceeds background terminal count {len(entries)}")
        page = entries[offset : offset + limit]
        next_cursor = str(offset + limit) if offset + limit < len(entries) else None
        return {"data": page, "nextCursor": next_cursor}

    async def handle_thread_background_terminals_terminate(
        self,
        params: dict[str, Any],
        _session: JsonRpcSession,
    ) -> dict[str, Any]:
        tid = str(params.get("threadId") or "").strip()
        process_id = str(params.get("processId") or "").strip()
        if not tid or not process_id:
            raise JsonRpcError(INVALID_PARAMS, "threadId and processId are required")
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
        command_id = self.resolve_command_execution_id(tid, process_id)
        terminated = bool(command_id and await self._background_manager.terminate(command_id, conversation_id=tid))
        return {"terminated": terminated}

    @staticmethod
    def _goal_epoch_seconds(value: Any, *, fallback: int) -> int:
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return int(value)
        if isinstance(value, str) and value.strip():
            try:
                parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
                if parsed.tzinfo is None:
                    parsed = parsed.replace(tzinfo=timezone.utc)
                return int(parsed.timestamp())
            except ValueError:
                return fallback
        return fallback

    _GOAL_STATUS_WIRE_TO_INTERNAL: dict[str, str] = {
        "active": "active",
        "paused": "paused",
        "blocked": "blocked",
        "usageLimited": "usage_limited",
        "budgetLimited": "budget_limited",
        "usage_limited": "usage_limited",
        "budget_limited": "budget_limited",
        "complete": "complete",
    }
    _GOAL_STATUS_INTERNAL_TO_WIRE: dict[str, str] = {
        "active": "active",
        "paused": "paused",
        "blocked": "blocked",
        "usage_limited": "usageLimited",
        "budget_limited": "budgetLimited",
        "complete": "complete",
    }

    @classmethod
    def _serialize_thread_goal(cls, goal: Mapping[str, Any] | None, *, thread_id: str) -> dict[str, Any] | None:
        if not goal:
            return None
        objective = str(goal.get("text") or goal.get("objective") or "").strip()
        if not objective and not goal.get("id"):
            return None
        now_sec = int(time.time())
        budget = goal.get("token_budget")
        raw_status = str(goal.get("status") or "active").strip()
        wire_status = cls._GOAL_STATUS_INTERNAL_TO_WIRE.get(raw_status, raw_status)
        return {
            "threadId": thread_id,
            "objective": objective,
            "status": wire_status,
            "tokenBudget": int(budget) if isinstance(budget, int) and not isinstance(budget, bool) else None,
            "tokensUsed": int(goal.get("tokens_used") or 0),
            "timeUsedSeconds": int(goal.get("time_used_seconds") or 0),
            "createdAt": cls._goal_epoch_seconds(goal.get("created_at"), fallback=now_sec),
            "updatedAt": cls._goal_epoch_seconds(goal.get("updated_at"), fallback=now_sec),
        }

    async def handle_thread_goal_get(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        # codex-rs thread_goal_processor.rs:258-260: Feature::Goals check runs
        # before thread_id parsing and state_db/persistence lookup.
        default_workspace = Path(self.default_workspace)
        default_cfg = await to_thread_cancel_safe(load_config, cwd=default_workspace, resolve_credentials=False)
        if not default_cfg.feature_flags.enabled("goals"):
            raise JsonRpcError(INVALID_REQUEST, "goals feature is disabled")
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
        self._require_thread_persistence(tid, "goals")
        workspace = Path(record.execution_cwd or record.workspace_root or self.default_workspace)
        if workspace.resolve() != default_workspace.resolve():
            cfg = await to_thread_cancel_safe(load_config, cwd=workspace, resolve_credentials=False)
            if not cfg.feature_flags.enabled("goals"):
                raise JsonRpcError(INVALID_REQUEST, "goals feature is disabled")
        return {"goal": self._serialize_thread_goal(getattr(record, "goal", None), thread_id=tid)}

    def _active_turn_for_thread(self, tid: str) -> ActiveTurn | None:
        for (k_tid, _k_turn), active in self._active_turns.items():
            if k_tid == tid:
                return active
        turns = _THREAD_COORDINATOR.active_turns_for(self._store_id(), tid)
        return turns[0] if turns else None

    def _cancel_post_turn_dispatch(self, tid: str) -> None:
        task = self._post_turn_dispatch_tasks.pop(tid, None)
        if task is not None and not task.done():
            task.cancel()

    def _schedule_post_turn_dispatch(
        self,
        tid: str,
        *,
        session: JsonRpcSession | None,
    ) -> None:
        """Schedule post-turn queued follow-up dequeue or active goal auto-continuation."""
        if self.repository.is_live_ephemeral(tid):
            return
        existing = self._post_turn_dispatch_tasks.get(tid)
        if existing is not None and not existing.done():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return

        async def _dispatch() -> None:
            try:
                # Yield once so immediate caller requests / shutdown fences settle before background dispatch.
                await asyncio.sleep(0)
                store_id = self._store_id()
                if _THREAD_COORDINATOR.closing_operation(store_id, tid) is not None:
                    return
                if self._active_turn_for_thread(tid) is not None:
                    return
                guards = conversation_query_guards()
                if guards.active_claim(tid) is not None or guards.has_transition(tid):
                    return
                def _session_live(candidate: JsonRpcSession | None) -> bool:
                    if candidate is None or bool(getattr(candidate, "_closed", False)):
                        return False
                    return (not self._sessions) or (candidate in self._sessions)

                dispatch_session = session if _session_live(session) else None
                if dispatch_session is None:
                    subscribers = self._thread_subscribers.get(tid) or set()
                    live_sub = next((s for s in subscribers if _session_live(s)), None)
                    dispatch_session = live_sub or next((s for s in self._sessions if _session_live(s)), None)
                if dispatch_session is None:
                    return

                # 1. User-queued follow-up messages take precedence over automatic goal continuation.
                await self._merge_shared_durable_queue_for_thread_async(tid)
                if (
                    _THREAD_COORDINATOR.closing_operation(store_id, tid) is not None
                    or self._active_turn_for_thread(tid) is not None
                    or not _session_live(dispatch_session)
                ):
                    return
                queue = self._queued_messages.get(tid, [])
                if queue:
                    removed = queue.pop(0)
                    if not queue:
                        self._queued_messages.pop(tid, None)
                    try:
                        turn_params = self._build_turn_start_params_from_queue_entry(tid, removed)
                        await self.handle_turn_start(turn_params, dispatch_session)
                    except Exception:
                        still_exists = (
                            _THREAD_COORDINATOR.closing_operation(store_id, tid) is None
                            and await to_thread_cancel_safe(self.repository.get_conversation, tid) is not None
                        )
                        if still_exists:
                            restored = self._queued_messages.setdefault(tid, [])
                            restored.insert(0, removed)
                            await self._save_persisted_queues_async()
                            await self._sync_thread_queue_to_shared_durable_async(tid)
                        return
                    await self._save_persisted_queues_async()
                    await self._sync_thread_queue_to_shared_durable_async(tid)
                    await self._notify_queue_changed(dispatch_session, tid)
                    return

                # 2. Automatic goal continuation when an active goal still has `_continuation_pending`.
                record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
                if record is None or getattr(record, "archived", False):
                    return
                goal = dict(getattr(record, "goal", None) or {})
                if goal.get("status") != "active" or not goal.get("_continuation_pending"):
                    return
                ws = Path(record.execution_cwd or record.workspace_root or self.default_workspace)
                cfg = await to_thread_cancel_safe(load_config, cwd=ws, resolve_credentials=False)
                if not cfg.feature_flags.enabled("goals"):
                    return
                # Re-verify no new user turn or queued message arrived during async config load.
                if self._active_turn_for_thread(tid) is not None or self._queued_messages.get(tid):
                    return
                from backend.services.goal_runtime import continuation_prompt

                prompt_text = continuation_prompt(goal)
                await self.handle_turn_start(
                    {
                        "threadId": tid,
                        "input": [{"type": "text", "text": prompt_text}],
                        "_goal_continuation": str(goal.get("id") or ""),
                    },
                    dispatch_session,
                )
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.debug("AppServer post-turn dispatch failed for thread %s", tid, exc_info=True)
            finally:
                if dispatch_task is not None and self._post_turn_dispatch_tasks.get(tid) is dispatch_task:
                    self._post_turn_dispatch_tasks.pop(tid, None)

        dispatch_task: asyncio.Task[None] | None = None
        dispatch_task = loop.create_task(_dispatch())
        self._post_turn_dispatch_tasks[tid] = dispatch_task

    async def handle_thread_goal_set(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        # codex-rs thread_goal_processor.rs:138-140: Feature::Goals check runs
        # before thread_id parsing, state_db/persistence lookup, and archived check.
        default_workspace = Path(self.default_workspace)
        default_cfg = await to_thread_cancel_safe(load_config, cwd=default_workspace, resolve_credentials=False)
        if not default_cfg.feature_flags.enabled("goals"):
            raise JsonRpcError(INVALID_REQUEST, "goals feature is disabled")
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
        # codex-rs thread_goal_processor.rs:145 -> 330 (GoalAccess::Mutate).
        self._ensure_direct_input_allowed(tid, record)
        self._require_thread_persistence(tid, "goals")
        if getattr(record, "archived", False):
            raise JsonRpcError(
                INVALID_REQUEST,
                "Archived conversations cannot update or resume goals; unarchive the conversation first.",
            )

        workspace = Path(record.execution_cwd or record.workspace_root or self.default_workspace)
        if workspace.resolve() == default_workspace.resolve():
            cfg = default_cfg
        else:
            cfg = await to_thread_cancel_safe(load_config, cwd=workspace, resolve_credentials=False)
            if not cfg.feature_flags.enabled("goals"):
                raise JsonRpcError(INVALID_REQUEST, "goals feature is disabled")
        effective_cfg = (
            cfg.config_layer_stack.effective_config()
            if cfg.config_layer_stack is not None
            else {}
        )
        max_budget = (
            effective_cfg.get("goals", {}).get("max_goal_token_budget")
            if isinstance(effective_cfg.get("goals"), Mapping)
            else None
        )

        from backend.services.conversation_goal_service import (
            GoalRequestError,
            normalize_goal_request,
            prepare_goal_action,
        )

        raw_objective = params.get("objective")
        raw_status = params.get("status")
        has_budget = "tokenBudget" in params
        raw_budget = params.get("tokenBudget")

        normalized_status: str | None = None
        if raw_status is not None:
            if not isinstance(raw_status, str) or raw_status.strip() not in self._GOAL_STATUS_WIRE_TO_INTERNAL:
                raise JsonRpcError(INVALID_PARAMS, f"Invalid goal status: {raw_status}")
            normalized_status = self._GOAL_STATUS_WIRE_TO_INTERNAL[raw_status.strip()]

        # codex-rs thread_goal_processor.rs:150-169: active goals can immediately
        # inject an objective or start an idle turn, so enforce managed
        # model_provider policy on loaded threads; stopping a goal stays allowed.
        existing_goal_status = str((getattr(record, "goal", None) or {}).get("status") or "").strip()
        resulting_status = normalized_status or existing_goal_status or "active"
        if resulting_status == "active" and tid in self._loaded_threads:
            saved_provider = str((getattr(record, "model_selection", None) or {}).get("provider") or "").strip()
            _check_model_provider_requirement(cfg, saved_provider or cfg.llm.provider)

        req_data: dict[str, Any] = {"action": "set"}
        if raw_objective is not None:
            req_data["text"] = raw_objective
        if normalized_status is not None:
            req_data["status"] = normalized_status
        if has_budget:
            req_data["token_budget"] = raw_budget

        try:
            goal_req = normalize_goal_request(req_data, max_token_budget=max_budget)
        except GoalRequestError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc

        active_turn = self._active_turn_for_thread(tid)
        active_rc = getattr(active_turn, "run_context", None) if active_turn is not None else None
        accounting = getattr(active_rc, "goal_accounting", None) if active_rc is not None else None
        if accounting is not None:
            await to_thread_cancel_safe(accounting.prepare_external_update)

        refreshed = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if refreshed is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
        if getattr(refreshed, "archived", False):
            raise JsonRpcError(
                INVALID_REQUEST,
                "Archived conversations cannot update or resume goals; unarchive the conversation first.",
            )
        current_goal = dict(getattr(refreshed, "goal", None) or {})
        execution_failure_goal_id = accounting.execution_failure_goal_id if accounting is not None else ""
        preview_action = prepare_goal_action(
            goal_req,
            conversation_id=tid,
            current_goal=current_goal,
            source="app_server",
            execution_failure_goal_id=execution_failure_goal_id,
        )
        if not preview_action.should_update:
            raise JsonRpcError(INVALID_PARAMS, preview_action.outcome.message or "objective is required when setting a new goal")

        if goal_req.objective is not None or goal_req.status is not None:
            try:
                active_ctx_builder = getattr(active_rc, "context_builder", None) if active_rc is not None else None
                _recorded, instruction = await to_thread_cancel_safe(
                    lambda: self.repository.append_user_goal_update(
                        tid,
                        objective=goal_req.objective,
                        status=goal_req.status,
                        clear=False,
                        context_builder=active_ctx_builder,
                    )
                )
                if accounting is not None and instruction is not None:
                    accounting.pending_user_updates.append(instruction)
            except Exception:
                pass

        previous_goal = current_goal

        def _mutate_goal(live_current: dict[str, Any]) -> dict[str, Any]:
            nonlocal previous_goal
            previous_goal = dict(live_current)
            live_action = prepare_goal_action(
                goal_req,
                conversation_id=tid,
                current_goal=live_current,
                source="app_server",
                execution_failure_goal_id=execution_failure_goal_id,
            )
            return live_action.next_goal

        updated_record = await to_thread_cancel_safe(
            lambda: self.repository.mutate_goal(
                tid,
                _mutate_goal,
                expected_goal_id=current_goal.get("id"),
            )
        )
        if updated_record is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found or goal changed concurrently: {tid}")
        next_goal = dict(getattr(updated_record, "goal", None) or {})
        if accounting is not None:
            accounting.apply_external_update(next_goal, previous_goal)
        else:
            self._sync_thread_goal_wall_clock(tid, next_goal)
        if next_goal.get("status") != "active":
            self._cancel_post_turn_dispatch(tid)
        serialized = self._serialize_thread_goal(next_goal, thread_id=tid)
        await self._broadcast_notification(
            "thread/goal/updated",
            {"threadId": tid, "goal": serialized},
            trigger_session=session,
        )
        return {"goal": serialized}

    async def handle_thread_goal_clear(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        # codex-rs thread_goal_processor.rs:280-282: Feature::Goals check runs
        # before thread_id parsing, state_db/persistence lookup, and archived check.
        default_workspace = Path(self.default_workspace)
        default_cfg = await to_thread_cancel_safe(load_config, cwd=default_workspace, resolve_credentials=False)
        if not default_cfg.feature_flags.enabled("goals"):
            raise JsonRpcError(INVALID_REQUEST, "goals feature is disabled")
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
        # codex-rs thread_goal_processor.rs:287 -> 330 (GoalAccess::Mutate).
        self._ensure_direct_input_allowed(tid, record)
        self._require_thread_persistence(tid, "goals")
        if getattr(record, "archived", False):
            raise JsonRpcError(
                INVALID_REQUEST,
                "Archived conversations cannot update or resume goals; unarchive the conversation first.",
            )
        workspace = Path(record.execution_cwd or record.workspace_root or self.default_workspace)
        if workspace.resolve() != default_workspace.resolve():
            cfg = await to_thread_cancel_safe(load_config, cwd=workspace, resolve_credentials=False)
            if not cfg.feature_flags.enabled("goals"):
                raise JsonRpcError(INVALID_REQUEST, "goals feature is disabled")
        previous_goal = dict(getattr(record, "goal", None) or {})
        had_goal = self._serialize_thread_goal(previous_goal, thread_id=tid) is not None
        if not had_goal:
            return {"cleared": False}
        self._cancel_post_turn_dispatch(tid)
        active_turn = self._active_turn_for_thread(tid)
        active_rc = getattr(active_turn, "run_context", None) if active_turn is not None else None
        accounting = getattr(active_rc, "goal_accounting", None) if active_rc is not None else None
        if accounting is not None:
            await to_thread_cancel_safe(accounting.prepare_external_update)
        try:
            active_ctx_builder = getattr(active_rc, "context_builder", None) if active_rc is not None else None
            _recorded, instruction = await to_thread_cancel_safe(
                lambda: self.repository.append_user_goal_update(
                    tid,
                    clear=True,
                    context_builder=active_ctx_builder,
                )
            )
            if accounting is not None and instruction is not None:
                accounting.pending_user_updates.append(instruction)
        except Exception:
            pass
        mutated = await to_thread_cancel_safe(
            lambda: self.repository.mutate_goal(
                tid,
                lambda _live: {},
                expected_goal_id=previous_goal.get("id"),
            )
        )
        if mutated is None:
            await to_thread_cancel_safe(self.repository.update_goal, tid, {})
        if accounting is not None:
            accounting.apply_external_update({}, previous_goal)
        else:
            self._sync_thread_goal_wall_clock(tid, None)
        try:
            from backend.services.goal_attachment_service import cleanup_goal_attachments_for_conversation

            # Pass workspace_root=None so attachments created before a worktree switch
            # (where execution_cwd != workspace_root) are also cleaned for this conversation.
            await to_thread_cancel_safe(
                cleanup_goal_attachments_for_conversation,
                conversation_id=tid,
                workspace_root=None,
                goal=previous_goal,
            )
        except Exception:
            logger.debug("AppServer failed to clean goal attachments on clear for %s", tid, exc_info=True)
        await self._broadcast_notification("thread/goal/cleared", {"threadId": tid}, trigger_session=session)
        return {"cleared": True}

    async def handle_thread_memory_read(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")

        from backend.memory.file_memory import FileMemory

        workspace = Path(record.workspace_root or self.default_workspace)
        cfg = await to_thread_cancel_safe(load_config, cwd=workspace, resolve_credentials=False)
        store_id = await to_thread_cancel_safe(self.repository.store_instance_id)
        thread_rt = self.thread_runtime(store_id, tid)
        mem_settings = thread_rt.capture_memory_settings(cfg.memories)
        if not cfg.feature_flags.enabled("memories") or not mem_settings.use_memories:
            return {"summary": None}

        summary = await to_thread_cancel_safe(
            lambda: FileMemory.for_workspace(workspace, version=mem_settings.version, initialize=False).read_summary()
        )
        return {"summary": summary if summary and summary.strip() else None}

    async def handle_thread_memory_mode_set(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        raw_mode = params.get("mode")
        if not isinstance(raw_mode, str) or raw_mode.strip().lower() not in {"enabled", "disabled"}:
            raise JsonRpcError(INVALID_PARAMS, "mode must be 'enabled' or 'disabled'")
        normalized_mode = raw_mode.strip().lower()
        self._require_thread_persistence(tid, "metadata updates")
        updated = await to_thread_cancel_safe(self.repository.update_memory_mode, tid, normalized_mode)
        if updated is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
        if normalized_mode == "disabled":
            from backend.memory.file_memory import FileMemory
            from backend.memory.generation import evict_thread_memory_outputs, schedule_memory_forgetting

            workspace = Path(updated.workspace_root or self.default_workspace)
            authoritative_workspace = FileMemory.resolve_workspace_identity(workspace) or workspace
            await to_thread_cancel_safe(evict_thread_memory_outputs, authoritative_workspace, tid)
            try:
                config_cwd = authoritative_workspace if not workspace.exists() else workspace
                cfg = await to_thread_cancel_safe(load_config, cwd=config_cwd, resolve_credentials=False)
                if cfg.feature_flags.enabled("memories") and cfg.memories.generate_memories:
                    memory_llm = None
                    owns_llm = False
                    if callable(self.llm_factory):
                        try:
                            memory_llm = self.llm_factory(cfg)
                        except Exception:
                            memory_llm = None
                    if memory_llm is None:
                        try:
                            cfg_with_creds = await to_thread_cancel_safe(load_config, cwd=config_cwd, resolve_credentials=True)
                            memory_llm = await to_thread_cancel_safe(create_session_llm, cfg_with_creds)
                            owns_llm = True
                        except Exception:
                            memory_llm = None
                    forget_task = schedule_memory_forgetting(
                        repository=self.repository,
                        llm=memory_llm,
                        workspace_root=authoritative_workspace,
                        conversation_id=tid,
                        token_budget=int(getattr(getattr(cfg, "token_budget", None), "total", 0) or 0),
                        settings=cfg.memories,
                    )
                    if owns_llm and memory_llm is not None:
                        close_fn = getattr(memory_llm, "aclose", None)
                        if forget_task is not None and callable(close_fn):
                            def _close_owned(_done: Any, _close: Any = close_fn) -> None:
                                try:
                                    asyncio.get_running_loop().create_task(_close())
                                except Exception:
                                    pass
                            forget_task.add_done_callback(_close_owned)
                        elif callable(close_fn):
                            await close_fn()
            except Exception:
                logger.debug("AppServer memory forgetting schedule skipped for thread %s", tid, exc_info=True)
        return {}

    async def handle_memory_status(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        minimum = params.get("minConsolidatedThreads", 20)
        if minimum is None:
            minimum = 20
        if isinstance(minimum, bool) or not isinstance(minimum, int) or not 1 <= minimum <= 4096:
            raise JsonRpcError(INVALID_PARAMS, "minConsolidatedThreads must be between 1 and 4096")

        from backend.memory.file_memory import FileMemory
        from backend.memory.job_store import MEMORY_DB_NAME, MemoryJobStore
        from backend.memory.prompts import valid_v2_summary
        from backend.memory.settings import MemoryVersion

        def _read_status() -> dict[str, Any]:
            memory = FileMemory.for_workspace(self.default_workspace, version=MemoryVersion.V2, initialize=False)
            count = MemoryJobStore(
                memory.memory_dir / MEMORY_DB_NAME,
                reset_lock=memory.reset_lock,
                version=MemoryVersion.V2,
            ).max_consolidated_thread_count()
            summary = memory.read_summary()
            has_v1 = FileMemory.workspace_memory_dir(self.default_workspace).exists()
            return {
                "v2ConsolidatedThreads": count,
                "v2Ready": not has_v1 or (count >= minimum and summary is not None and valid_v2_summary(summary)),
            }

        return await to_thread_cancel_safe(_read_status)

    async def handle_memory_reset(self, _params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        if self._active_turns:
            raise JsonRpcError(INVALID_REQUEST, "Cannot reset memory while turns are active")

        from backend.memory.file_memory import FileMemory
        from backend.memory.generation import begin_memory_reset, end_memory_reset
        from backend.memory.manager import MemoryManager
        from backend.memory.settings import MemoryVersion

        pending = await begin_memory_reset(timeout=5.0)
        if pending is None:
            raise JsonRpcError(INVALID_REQUEST, "Memory maintenance is already stopping or resetting")
        if pending:
            raise JsonRpcError(INVALID_REQUEST, "Memory maintenance did not stop within the safety window")
        try:
            def _do_reset() -> None:
                manager = MemoryManager(
                    FileMemory(
                        FileMemory.version_root(MemoryVersion.V1),
                        version=MemoryVersion.V1,
                        initialize=False,
                    )
                )
                manager.reset()
                self.repository.reset_memory_state()

            await to_thread_cancel_safe(_do_reset)
        finally:
            end_memory_reset()
        return {}

    async def handle_server_diagnostics(self, _params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        resident_bytes: int | None = None
        if resource is not None:
            rss = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
            resident_bytes = rss * 1024 if sys.platform.startswith("linux") else rss
        return {
            "process": {
                "id": os.getpid(),
                "residentMemoryBytes": resident_bytes,
                "physicalFootprintBytes": resident_bytes,
            },
            "gauges": [
                {"name": "active_turns", "value": len(self._active_turns)},
                {"name": "loaded_threads", "value": len(self._loaded_threads)},
                {"name": "fs_watches", "value": len(self._fs_watches)},
                {"name": "fuzzy_sessions", "value": len(self._fuzzy_sessions)},
                {"name": "exec_processes", "value": len(self._exec_processes)},
                {"name": "spawned_processes", "value": len(self._spawned_processes)},
            ],
        }

    async def _item_history(self, method: str, params: dict[str, Any]) -> tuple[list[dict[str, Any]], int]:
        from .thread_items import has_paginated_history, is_local_thread, validate_params

        validate_params(method, params)
        if method == "thread/items/read":
            if not 1 <= len(params["itemIds"]) <= 100:
                raise JsonRpcError(INVALID_REQUEST, "itemIds must contain 1 to 100 IDs")
        elif isinstance(params.get("cursor"), Mapping) and not params.get("turnId"):
            raise JsonRpcError(INVALID_PARAMS, "turnId is required when cursor is an item anchor")
        tid = params["threadId"]
        if is_subagent_id(tid):
            record = await to_thread_cancel_safe(read_spawned_thread, self.repository, tid, include_turns=True)
        else:
            record = await to_thread_cancel_safe(self.repository.get_conversation, tid) if is_local_thread(tid) else None
        active = self._active_turn_ids_for(tid)
        if not has_paginated_history(record, active):
            raise JsonRpcError(METHOD_NOT_FOUND, f"{method} is not supported yet")
        _, entries = _thread_history_page(record, active_turn_ids=active)
        return entries, _thread_history_start(record)

    async def handle_thread_items_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from .thread_items import item_page

        entries, start = await self._item_history("thread/items/list", params)
        page = item_page(params, entries, start)
        options = params.get("deferOutput") if params.get("turnId") is not None else None
        if options:
            for entry in page["data"]:
                if entry["completedAtMs"] is not None and _defer_item_output(entry["item"], options):
                    entry["outputDeferred"] = True
        return page

    async def handle_thread_name_set(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        # codex-rs thread_processor.rs:763-780, 1973-2003; protocol/v2/thread.rs:818; core/src/util.rs:90-97.
        from backend.agent.side_conversation import is_temporary_side_chat_record
        from backend.conversations.models import CONVERSATION_ID_PATTERN

        raw_thread_id = params.get("threadId")
        if not isinstance(raw_thread_id, str):
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        if not raw_thread_id.strip():
            raise JsonRpcError(INVALID_REQUEST, "invalid thread id: threadId must not be empty")
        tid = raw_thread_id.strip()
        _ensure_valid_relation_thread_id_format(tid, label="thread id")

        raw_name = params.get("name")
        if not isinstance(raw_name, str):
            raise JsonRpcError(INVALID_PARAMS, "name must be a string")
        name = raw_name.strip()
        if not name:
            raise JsonRpcError(INVALID_REQUEST, "thread name must not be empty")

        if not CONVERSATION_ID_PATTERN.fullmatch(tid):
            raise JsonRpcError(INVALID_REQUEST, f"thread not found: {tid}")
        existing = await to_thread_cancel_safe(self.repository.get_conversation_summary, tid)
        if is_temporary_side_chat_record(existing):
            raise JsonRpcError(INVALID_REQUEST, f"Cannot rename a temporary side conversation: {tid}")
        self._require_thread_persistence(tid, "metadata updates")
        if existing is None or bool(getattr(existing, "archived", False)):
            raise JsonRpcError(INVALID_REQUEST, f"thread not found: {tid}")
        try:
            updated = await to_thread_cancel_safe(self.repository.rename_conversation, tid, name)
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, "thread name must not be empty") from exc
        if updated is None:
            raise JsonRpcError(INVALID_REQUEST, f"thread not found: {tid}")
        await self._broadcast_after_response(
            "thread/name/updated",
            {"threadId": tid, "threadName": name},
            trigger_session=session,
        )
        return {}

    async def _begin_thread_closing_fence(self, store_id: str, tid: str, operation: str, deadline: float) -> None:
        while True:
            acquired, _existing = _THREAD_COORDINATOR.try_begin_closing(store_id, tid, operation)
            if acquired:
                return
            if time.monotonic() >= deadline:
                raise JsonRpcError(
                    INTERNAL_ERROR,
                    f"Thread lifecycle operation {operation} timed out waiting on concurrent request: {tid}",
                )
            await asyncio.sleep(0.01)

    async def _acquire_query_guard_with_deadline(self, tid: str, *, operation: str, deadline: float) -> Any:
        guards = conversation_query_guards()
        owner_id = f"app-server:{operation}:{uuid.uuid4().hex}"
        while True:
            claim = guards.try_start(tid, owner_id=owner_id)
            if claim is not None:
                return claim
            if time.monotonic() >= deadline:
                raise JsonRpcError(
                    INTERNAL_ERROR,
                    f"Thread query execution did not drain before thread/{operation}; thread was kept intact.",
                )
            await asyncio.sleep(0.01)

    async def _drain_active_work_for_mutation(
        self,
        tid: str,
        *,
        store_id: str,
        operation: str,
        termination: str,
        deadline: float,
    ) -> Any:
        """Stop and bounded-drain active turns, WS runs, and subagents before mutating a thread."""
        # 1. Stop and bounded-drain all active app-server turns across every connection.
        remaining = max(0.05, deadline - time.monotonic())
        turns_stopped = await stop_app_server_turns_for_conversation(
            store_id,
            tid,
            operation=termination,
            timeout=remaining,
        )
        if not turns_stopped:
            raise JsonRpcError(
                INTERNAL_ERROR,
                f"Active turn did not stop before thread/{operation}; thread was kept intact.",
            )
        local_tasks: list[asyncio.Task[Any]] = []
        for (k_tid, _), active in list(self._active_turns.items()):
            if k_tid != tid:
                continue
            active.termination_reason = termination
            active.accepting_steer = False
            active.turn_input_queue.seal_and_drain_commands()
            if active.run_context is not None and not str(getattr(active.run_context, "cancel_reason", "") or "").strip():
                active.run_context.cancel_reason = f"conversation_{termination}"
            active.cancel_event.set()
            if active.task is not None and not active.task.done():
                local_tasks.append(active.task)
        if local_tasks:
            pending_local = await cancel_and_drain(
                local_tasks,
                timeout=max(0.05, deadline - time.monotonic()),
                label=f"local app-server turns for {termination} thread {tid}",
            )
            if pending_local:
                raise JsonRpcError(
                    INTERNAL_ERROR,
                    f"Active turn did not stop before thread/{operation}; thread was kept intact.",
                )

        # 2. Stop matching WS runs/subagents sharing the same repository store.
        from backend.api import _state
        from backend.ws.handlers.conversation import _stop_conversation_run

        ws_manager = getattr(_state, "ws_manager", None)
        if ws_manager is not None:
            iter_sessions = getattr(ws_manager, "iter_sessions", None)
            sessions = (
                list(iter_sessions())
                if callable(iter_sessions)
                else list(getattr(ws_manager, "_sessions", {}).values())
            )
            for owner in sessions:
                owner_repo = getattr(owner, "conversation_repo", None)
                if owner_repo is None or owner_repo.store_instance_id() != store_id:
                    continue
                stopped = await _stop_conversation_run(
                    owner,
                    tid,
                    reason=f"conversation_{termination}",
                )
                if not stopped:
                    raise JsonRpcError(
                        INTERNAL_ERROR,
                        f"Active session run did not stop before thread/{operation}; thread was kept intact.",
                    )

        try:
            from backend.agent.runtime import default_runtime_if_initialized

            subagent_runtime = default_runtime_if_initialized()
            if subagent_runtime is not None:
                subagents_stopped = await subagent_runtime.stop_subagent_tasks_for_conversation(
                    tid,
                    reason=f"conversation_{termination}",
                )
                if not subagents_stopped:
                    raise JsonRpcError(
                        INTERNAL_ERROR,
                        f"Active subagents did not stop before thread/{operation}; thread was kept intact.",
                    )
        except JsonRpcError:
            raise
        except Exception as exc:
            raise JsonRpcError(
                INTERNAL_ERROR,
                f"Failed stopping subagents before thread/{operation}: {exc}",
            ) from exc
        return ws_manager

    async def _fence_and_drain_for_lifecycle(
        self,
        tid: str,
        *,
        operation: str,
        session: JsonRpcSession,
    ) -> Any:
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
        store_id = self._store_id()
        deadline = time.monotonic() + self._drain_timeout
        await self._begin_thread_closing_fence(store_id, tid, operation, deadline)
        scheduler = None
        scheduler_fenced = False
        claim = None
        try:
            record = await to_thread_cancel_safe(self.repository.get_conversation_summary, tid)
            if record is None:
                if operation == "archive":
                    raise JsonRpcError(INVALID_REQUEST, f"no rollout found for thread id {tid}")
                raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
            if operation == "archive" and bool(getattr(record, "archived", False)):
                # codex-rs thread_processor.rs:1855-1868 (include_archived=false).
                raise JsonRpcError(INVALID_REQUEST, f"no rollout found for thread id {tid}")

            termination = "archived" if operation == "archive" else "deleted"
            ws_manager = await self._drain_active_work_for_mutation(
                tid,
                store_id=store_id,
                operation=operation,
                termination=termination,
                deadline=deadline,
            )

            # 3. Stop/suspend matching scheduled tasks before taking the query mutation fence.
            try:
                from backend.tasks.scheduler import get_global_scheduler, scheduler_for_archive

                if operation == "archive":
                    scheduler = scheduler_for_archive(self.repository)
                else:
                    candidate = get_global_scheduler()
                    if any(
                        str(getattr(item, "conversation_id", "") or "").strip() == tid
                        for field in ("_tasks", "_runs") for item in getattr(candidate, field, {}).values()
                    ):
                        scheduler = candidate
                if scheduler is not None and callable(getattr(scheduler, "suspend_for_conversation", None)):
                    scheduler_fenced = True
                    sched_ok = await await_with_deadline(
                        scheduler.suspend_for_conversation(tid),
                        timeout=max(0.05, deadline - time.monotonic()),
                        label=f"scheduled work for {termination} thread {tid}",
                    )
                    if not sched_ok:
                        raise JsonRpcError(
                            INTERNAL_ERROR,
                            f"Scheduled work did not stop before thread/{operation}; thread was kept intact.",
                        )
            except JsonRpcError:
                raise
            except Exception as exc:
                raise JsonRpcError(
                    INTERNAL_ERROR,
                    f"Scheduled work could not be stopped before thread/{operation}: {exc}",
                ) from exc

            # 4. Acquire the process-wide conversation query guard (allowing tiny tick for sdk cleanup).
            claim = await self._acquire_query_guard_with_deadline(tid, operation=operation, deadline=deadline)

            if operation == "delete" and scheduler is not None:
                remaining = max(0.05, deadline - time.monotonic())
                destroyed = await await_with_deadline(
                    scheduler.destroy_for_conversation(tid),
                    timeout=remaining,
                    label=f"scheduled work cleanup for deleted thread {tid}",
                )
                if not destroyed:
                    raise JsonRpcError(
                        INTERNAL_ERROR,
                        "Scheduled work cleanup timed out before thread/delete; thread was kept intact.",
                    )

            # 5. Close MCP App invocations/admissions before mutating durable persistence.
            for app_runtime in self._collect_mcp_app_runtimes(tid, store_id=store_id, ws_manager=ws_manager):
                remaining = max(0.05, deadline - time.monotonic())
                try:
                    await app_runtime.close_conversation(store_id, tid, timeout=remaining)
                except Exception as exc:
                    raise JsonRpcError(
                        INTERNAL_ERROR,
                        f"MCP App invocations could not close before thread/{operation}: {exc}",
                    ) from exc

            # 5b. Stop and drain any owned background shell commands for this thread.
            if self._background_manager is not None and callable(
                getattr(self._background_manager, "destroy_for_conversation", None)
            ):
                remaining = max(0.05, deadline - time.monotonic())
                try:
                    bg_ok = await await_with_deadline(
                        self._background_manager.destroy_for_conversation(tid),
                        timeout=remaining,
                        label=f"background shell cleanup for thread/{operation} {tid}",
                    )
                except Exception as exc:
                    raise JsonRpcError(
                        INTERNAL_ERROR,
                        f"Background commands could not be stopped before thread/{operation}: {exc}",
                    ) from exc
                if not bg_ok:
                    raise JsonRpcError(
                        INTERNAL_ERROR,
                        f"Background commands did not stop before thread/{operation}; thread was kept intact.",
                    )
                for cid in [
                    key
                    for key, entry in list(self._command_executions.items())
                    if entry.get("thread_id") == tid
                ]:
                    self._command_executions.pop(cid, None)
                    self._command_finalize_locks.pop(cid, None)

            # 6. Commit the durable state transition only after all writers drained.
            if operation == "archive":
                from backend.tasks.scheduler import commit_conversation_archive

                try:
                    subtree_thread_ids = await to_thread_cancel_safe(self._spawn_subtree_thread_ids_sync, tid)
                except Exception as exc:
                    raise JsonRpcError(
                        INTERNAL_ERROR,
                        f"failed to list spawned descendants for thread id {tid}: {exc}",
                    ) from exc

                updated = await commit_conversation_archive(self.repository, tid, scheduler)
                if updated is None:
                    raise JsonRpcError(INVALID_REQUEST, f"no rollout found for thread id {tid}")
                # codex-rs thread_processor.rs:1192-1215, 1895-1900 removes archived thread from loaded state and subscribers.
                await self._teardown_archived_thread(tid, store_id=store_id, ws_manager=ws_manager)

                archived_thread_ids = [tid]
                descendant_ids = list(reversed(subtree_thread_ids[1:]))
                for desc_id in descendant_ids:
                    try:
                        desc_summary = await to_thread_cancel_safe(self.repository.get_conversation_summary, desc_id)
                        if desc_summary is None or bool(getattr(desc_summary, "archived", False)):
                            continue
                        if await self._archive_descendant_best_effort(
                            desc_id,
                            store_id=store_id,
                            ws_manager=ws_manager,
                            deadline=deadline,
                        ):
                            archived_thread_ids.append(desc_id)
                    except Exception as exc:
                        logger.warning(
                            "failed to archive spawned descendant thread %s while archiving %s: %s",
                            desc_id,
                            tid,
                            exc,
                        )

                for archived_tid in archived_thread_ids:
                    await self._broadcast_after_response(
                        "thread/archived",
                        {"threadId": archived_tid},
                        trigger_session=session,
                    )
                return {}
            else:
                from backend.conversations.repository import AttachedThreadsExistError, LineageReferentsExistError

                self._cancel_post_turn_dispatch(tid)
                prior_record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
                try:
                    deleted = await to_thread_cancel_safe(self.repository.delete_conversation, tid)
                except (LineageReferentsExistError, AttachedThreadsExistError) as exc:
                    raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
                if not deleted:
                    raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
                try:
                    from backend.services.goal_attachment_service import cleanup_goal_attachments_for_conversation

                    prior_goal = getattr(prior_record, "goal", None) if prior_record is not None else None
                    await to_thread_cancel_safe(
                        cleanup_goal_attachments_for_conversation,
                        conversation_id=tid,
                        workspace_root=None,
                        goal=prior_goal if isinstance(prior_goal, dict) else None,
                    )
                except Exception:
                    logger.debug("AppServer failed to clean goal attachments on delete for %s", tid, exc_info=True)
                await self._cleanup_deleted_thread_secondary_stores(tid)
                try:
                    from backend.agent.guardian.v3_board import delete_local_boards
                    from backend.config import STATE_ROOT, load_config

                    del_cfg = await to_thread_cancel_safe(lambda: load_config(cwd=None, resolve_credentials=False))
                    if del_cfg.feature_enabled("guardianv3"):
                        await to_thread_cancel_safe(delete_local_boards, STATE_ROOT, [tid])
                except Exception:
                    logger.debug("AppServer failed to clean Guardian V3 board on delete for %s", tid, exc_info=True)
                prior_cwd_raw = (
                    str(getattr(prior_record, "execution_cwd", "") or getattr(prior_record, "workspace_root", "") or "").strip()
                    if prior_record is not None
                    else ""
                )
                prior_cwd = Path(prior_cwd_raw).expanduser() if prior_cwd_raw else None
                await self._run_thread_session_end_hooks(
                    tid,
                    session=session,
                    cwd=prior_cwd,
                    reason="other",
                )
                self._loaded_threads.pop(tid, None)
                self._unsubscribe_thread(tid)
                popped_rt = self._thread_runtimes.pop((store_id, tid), None)
                self._clear_thread_agent_state(tid, runtime=popped_rt)
                if popped_rt is not None:
                    await self._close_thread_runtime(popped_rt)
                if self._queued_messages.pop(tid, None) is not None:
                    await self._save_persisted_queues_async()
                await self._sync_thread_queue_to_shared_durable_async(tid)
                self._elicitation_counts.pop(tid, None)
                self._realtime_sessions.pop(tid, None)
                await self._mcp_event_stream_manager.cancel_thread(tid)
                for sid in [k for k, v in list(self._mcp_event_streams.items()) if v.get("threadId") == tid]:
                    self._mcp_event_streams.pop(sid, None)
                if ws_manager is not None:
                    ctx = ws_manager.execution_contexts.context_for(tid)
                    if ctx is not None and ctx.thread_runtime.store_identity == store_id:
                        await ws_manager.unload_conversation_execution(tid, reason="conversation_deleted")
                await self._broadcast_notification(
                    "thread/deleted",
                    {"threadId": tid},
                    trigger_session=session,
                )
                return {}
        finally:
            if claim is not None:
                conversation_query_guards().end(claim)
            if scheduler_fenced and scheduler is not None and callable(getattr(scheduler, "end_conversation_delete", None)):
                scheduler.end_conversation_delete(tid)
            _THREAD_COORDINATOR.end_closing(store_id, tid, operation)

    async def _cleanup_deleted_thread_secondary_stores(self, tid: str) -> None:
        """Mirror WS conversation.delete cleanup so AppServer thread/delete leaks zero sidecars."""
        def _purge_sync() -> None:
            from backend.agent.diagnostic_store import DiagnosticStore
            from backend.agent.runtime import default_runtime_if_initialized, purge_persisted_conversation_runtime
            from backend.artifact.store import ArtifactStore
            from backend.attachments.store import AttachmentStore
            from backend.checkpoint import CheckpointManager
            from backend.ws.fork_registry import ForkRegistry

            stores: list[tuple[str, Any]] = [
                ("attachments", lambda: AttachmentStore().delete_for_conversation(tid)),
                ("artifacts", lambda: ArtifactStore().delete_for_conversation(tid)),
                ("checkpoints", lambda: CheckpointManager().delete_for_conversation(tid)),
                ("diagnostics", lambda: DiagnosticStore().delete_for_conversation(tid)),
                ("forks", lambda: ForkRegistry().delete_for_conversation_across_sessions(tid)),
            ]
            runtime = default_runtime_if_initialized()
            if runtime is not None:
                stores.append(("agent_runtime", lambda: runtime.purge_conversation(tid)))
            else:
                stores.append(("agent_runtime", lambda: purge_persisted_conversation_runtime(tid)))
            for label, action in stores:
                try:
                    action()
                except Exception:
                    logger.debug("AppServer secondary delete cleanup failed for %s (%s)", tid, label, exc_info=True)

        try:
            await to_thread_cancel_safe(_purge_sync)
        except Exception:
            logger.debug("AppServer secondary store cleanup interrupted for %s", tid, exc_info=True)

    @staticmethod
    def _parent_has_additional_tools(record: Any) -> bool:
        """Return True if parent history contains a ResponseItem::AdditionalTools-equivalent entry."""
        sources: list[Any] = []
        transcript = getattr(record, "transcript", None)
        if isinstance(transcript, list):
            sources.extend(transcript)
        snapshot = getattr(record, "context_snapshot", None)
        if isinstance(snapshot, Mapping):
            history = snapshot.get("history")
            if isinstance(history, list):
                sources.extend(history)
        for item in sources:
            if not isinstance(item, Mapping):
                continue
            if item.get("type") == "additional_tools":
                return True
            for nested_key in ("blocks", "items"):
                nested = item.get(nested_key)
                if isinstance(nested, list) and any(
                    isinstance(sub, Mapping) and sub.get("type") == "additional_tools"
                    for sub in nested
                ):
                    return True
        return False

    def _spawn_subtree_thread_ids_sync(self, root_tid: str) -> list[str]:
        """codex-rs thread_processor.rs:1920 + state/src/runtime/threads.rs:314-366.

        Returns `[root_tid, ...descendants]` ordered by `(depth ASC, child_thread_id ASC)`
        for spawned subagent threads (`branch_kind != "fork"` and `subAgentThreadSpawn`).
        """
        summaries = self.repository.list_conversations(include_attached=True)
        children_by_parent: dict[str, list[str]] = {}
        for row in summaries:
            rid = str(getattr(row, "id", "") or "").strip()
            parent = str(getattr(row, "parent_conversation_id", "") or "").strip()
            if not rid or not parent or rid == parent:
                continue
            if getattr(row, "branch_kind", "") == "fork":
                continue
            if not _thread_source_matches_kinds(row, {"subAgentThreadSpawn"}):
                continue
            children_by_parent.setdefault(parent, []).append(rid)

        subtree: list[str] = [root_tid]
        seen: set[str] = {root_tid}
        frontier = [root_tid]
        while frontier:
            next_frontier: list[str] = []
            for parent_id in frontier:
                for child_id in children_by_parent.get(parent_id, ()):
                    if child_id not in seen:
                        seen.add(child_id)
                        next_frontier.append(child_id)
            next_frontier.sort()
            subtree.extend(next_frontier)
            frontier = next_frontier
        return subtree

    def _collect_mcp_app_runtimes(self, tid: str, *, store_id: str, ws_manager: Any) -> list[Any]:
        from backend.api import _state

        mcp_runtimes: list[Any] = []
        for candidate in (
            self._mcp_apps,
            getattr(getattr(_state, "bootstrap", None), "mcp_apps", None),
        ):
            if candidate is not None and candidate not in mcp_runtimes:
                mcp_runtimes.append(candidate)
        if ws_manager is not None:
            ctx = ws_manager.execution_contexts.context_for(tid)
            if ctx is not None and ctx.thread_runtime.store_identity == store_id:
                runtime_candidate = getattr(ctx.thread_runtime, "mcp_app_runtime", None)
                if runtime_candidate is not None and runtime_candidate not in mcp_runtimes:
                    mcp_runtimes.append(runtime_candidate)
        return mcp_runtimes

    async def _teardown_archived_thread(self, tid: str, *, store_id: str, ws_manager: Any) -> None:
        self._loaded_threads.pop(tid, None)
        self._unsubscribe_thread(tid)
        self._thread_status_cache.pop(tid, None)
        popped_rt = self._thread_runtimes.pop((store_id, tid), None)
        self._clear_thread_agent_state(tid, runtime=popped_rt)
        if popped_rt is not None:
            await self._close_thread_runtime(popped_rt)
        if ws_manager is not None:
            ctx = ws_manager.execution_contexts.context_for(tid)
            if ctx is not None and ctx.thread_runtime.store_identity == store_id:
                await ws_manager.unload_conversation_execution(tid, reason="conversation_archived")
        await self._mcp_event_stream_manager.cancel_thread(tid)
        for sid in [k for k, v in list(self._mcp_event_streams.items()) if v.get("threadId") == tid]:
            self._mcp_event_streams.pop(sid, None)

    async def _archive_descendant_best_effort(
        self,
        desc_id: str,
        *,
        store_id: str,
        ws_manager: Any,
        deadline: float,
    ) -> bool:
        from backend.tasks.scheduler import commit_conversation_archive, scheduler_for_archive

        self._cancel_post_turn_dispatch(desc_id)
        acquired, _ = _THREAD_COORDINATOR.try_begin_closing(store_id, desc_id, "archive")
        if not acquired:
            logger.warning("skipping busy spawned descendant thread %s during archive", desc_id)
            return False
        desc_scheduler = None
        desc_scheduler_fenced = False
        desc_claim = None
        try:
            summary = await to_thread_cancel_safe(self.repository.get_conversation_summary, desc_id)
            if summary is None or bool(getattr(summary, "archived", False)):
                return False
            remaining = max(0.05, deadline - time.monotonic())
            if not await stop_app_server_turns_for_conversation(
                store_id, desc_id, operation="archived", timeout=remaining
            ):
                logger.warning("active turn did not stop for spawned descendant %s during archive", desc_id)
                return False
            # Best-effort WS run, subagent, and background cleanup matching root archive.
            if ws_manager is not None:
                from backend.ws.handlers.conversation import _stop_conversation_run

                iter_sessions = getattr(ws_manager, "iter_sessions", None)
                sessions = (
                    list(iter_sessions())
                    if callable(iter_sessions)
                    else list(getattr(ws_manager, "_sessions", {}).values())
                )
                for owner in sessions:
                    owner_repo = getattr(owner, "conversation_repo", None)
                    if owner_repo is None or owner_repo.store_instance_id() != store_id:
                        continue
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        logger.warning("deadline exceeded stopping WS run for spawned descendant %s during archive", desc_id)
                        return False
                    try:
                        stopped = bool(
                            await asyncio.wait_for(
                                _stop_conversation_run(owner, desc_id, reason="conversation_archived"),
                                timeout=remaining,
                            )
                        )
                    except Exception as exc:
                        logger.warning("failed stopping WS run for spawned descendant %s during archive: %s", desc_id, exc)
                        return False
                    if not stopped:
                        logger.warning("WS run did not stop for spawned descendant %s during archive", desc_id)
                        return False
            try:
                from backend.agent.runtime import default_runtime_if_initialized

                subagent_runtime = default_runtime_if_initialized()
                if subagent_runtime is not None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        logger.warning("deadline exceeded stopping subagents for spawned descendant %s during archive", desc_id)
                        return False
                    subagents_stopped = bool(
                        await asyncio.wait_for(
                            subagent_runtime.stop_subagent_tasks_for_conversation(
                                desc_id,
                                reason="conversation_archived",
                            ),
                            timeout=remaining,
                        )
                    )
                    if not subagents_stopped:
                        logger.warning("subagents did not stop for spawned descendant %s during archive", desc_id)
                        return False
            except Exception as exc:
                logger.warning("failed stopping subagents for spawned descendant %s during archive: %s", desc_id, exc)
                return False
            desc_scheduler = scheduler_for_archive(self.repository)
            if desc_scheduler is not None and callable(getattr(desc_scheduler, "suspend_for_conversation", None)):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    logger.warning("deadline exceeded suspending scheduled work for spawned descendant %s during archive", desc_id)
                    return False
                desc_scheduler_fenced = True
                if not await await_with_deadline(
                    desc_scheduler.suspend_for_conversation(desc_id),
                    timeout=remaining,
                    label=f"scheduled work for archived descendant {desc_id}",
                ):
                    logger.warning("scheduled work did not stop for spawned descendant %s during archive", desc_id)
                    return False
            # Acquire the conversation query guard with bounded retry matching root archive.
            guards = conversation_query_guards()
            owner_id = f"app-server:archive:{uuid.uuid4().hex}"
            while True:
                desc_claim = guards.try_start(desc_id, owner_id=owner_id)
                if desc_claim is not None:
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    logger.warning("query guard busy for spawned descendant %s during archive", desc_id)
                    return False
                await asyncio.sleep(min(0.01, remaining))
            # Best-effort MCP App close matching root archive before committing persistence.
            for app_runtime in self._collect_mcp_app_runtimes(desc_id, store_id=store_id, ws_manager=ws_manager):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    logger.warning(
                        "deadline exceeded closing MCP Apps for spawned descendant %s during archive",
                        desc_id,
                    )
                    return False
                try:
                    await app_runtime.close_conversation(store_id, desc_id, timeout=remaining)
                except Exception as exc:
                    logger.warning(
                        "failed closing MCP Apps for spawned descendant %s during archive: %s",
                        desc_id,
                        exc,
                    )
                    return False
            if self._background_manager is not None and callable(
                getattr(self._background_manager, "destroy_for_conversation", None)
            ):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    logger.warning("deadline exceeded stopping background commands for spawned descendant %s during archive", desc_id)
                    return False
                if not await await_with_deadline(
                    self._background_manager.destroy_for_conversation(desc_id),
                    timeout=remaining,
                    label=f"background shell cleanup for archived descendant {desc_id}",
                ):
                    logger.warning(
                        "background commands did not stop for spawned descendant %s during archive",
                        desc_id,
                    )
                    return False
                for cid in [
                    key
                    for key, entry in list(self._command_executions.items())
                    if entry.get("thread_id") == desc_id
                ]:
                    self._command_executions.pop(cid, None)
                    self._command_finalize_locks.pop(cid, None)
            updated = await commit_conversation_archive(self.repository, desc_id, desc_scheduler)
            if updated is None:
                return False
            await self._teardown_archived_thread(desc_id, store_id=store_id, ws_manager=ws_manager)
            return True
        finally:
            if desc_claim is not None:
                conversation_query_guards().end(desc_claim)
            if desc_scheduler_fenced and desc_scheduler is not None and callable(
                getattr(desc_scheduler, "end_conversation_delete", None)
            ):
                desc_scheduler.end_conversation_delete(desc_id)
            _THREAD_COORDINATOR.end_closing(store_id, desc_id, "archive")

    async def handle_thread_archive(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        # codex-rs thread_processor.rs:721-741, 1834-1927; thread-store/src/local/archive_thread.rs:52-78.
        from backend.conversations.models import CONVERSATION_ID_PATTERN

        raw_thread_id = params.get("threadId")
        if not isinstance(raw_thread_id, str):
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        if not raw_thread_id.strip():
            raise JsonRpcError(INVALID_REQUEST, "invalid session id: threadId must not be empty")
        tid = raw_thread_id.strip()
        _ensure_valid_relation_thread_id_format(tid, label="session id")
        if not CONVERSATION_ID_PATTERN.fullmatch(tid) or self.repository.is_live_ephemeral(tid):
            raise JsonRpcError(INVALID_REQUEST, f"no rollout found for thread id {tid}")
        summary = await to_thread_cancel_safe(self.repository.get_conversation_summary, tid)
        if summary is None or bool(getattr(summary, "archived", False)):
            raise JsonRpcError(INVALID_REQUEST, f"no rollout found for thread id {tid}")
        self._cancel_post_turn_dispatch(tid)
        return await self._fence_and_drain_for_lifecycle(tid, operation="archive", session=session)

    async def handle_thread_unarchive(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        # codex-rs thread_processor.rs:861-884, 2221-2258; protocol/v2/thread.rs:1200-1202;
        # thread-store/src/local/unarchive_thread.rs:61-82.
        from backend.conversations.models import CONVERSATION_ID_PATTERN

        raw_thread_id = params.get("threadId")
        if not isinstance(raw_thread_id, str):
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        if not raw_thread_id.strip():
            raise JsonRpcError(INVALID_REQUEST, "invalid session id: threadId must not be empty")
        tid = raw_thread_id.strip()
        _ensure_valid_relation_thread_id_format(tid, label="session id")
        if not CONVERSATION_ID_PATTERN.fullmatch(tid) or self.repository.is_live_ephemeral(tid):
            raise JsonRpcError(INVALID_REQUEST, f"no archived rollout found for thread id {tid}")

        async with self._thread_persistence_lock(tid):
            existing = await to_thread_cancel_safe(self.repository.get_conversation_summary, tid)
            if existing is None or not bool(getattr(existing, "archived", False)):
                raise JsonRpcError(INVALID_REQUEST, f"no archived rollout found for thread id {tid}")
            try:
                subtree_thread_ids = await to_thread_cancel_safe(self._spawn_subtree_thread_ids_sync, tid)
            except Exception as exc:
                logger.warning("failed to list spawned descendants while unarchiving %s: %s", tid, exc)
                subtree_thread_ids = [tid]
            updated = await to_thread_cancel_safe(self.repository.set_archived, tid, False)
            if updated is None:
                raise JsonRpcError(INVALID_REQUEST, f"no archived rollout found for thread id {tid}")

        restored_thread_ids = [tid]
        for desc_id in subtree_thread_ids[1:]:
            try:
                async with self._thread_persistence_lock(desc_id):
                    desc_summary = await to_thread_cancel_safe(self.repository.get_conversation_summary, desc_id)
                    if desc_summary is None or not bool(getattr(desc_summary, "archived", False)):
                        continue
                    desc_updated = await to_thread_cancel_safe(self.repository.set_archived, desc_id, False)
                    if desc_updated is not None:
                        restored_thread_ids.append(desc_id)
            except Exception as exc:
                logger.warning("failed to unarchive spawned descendant thread %s: %s", desc_id, exc)

        thread = self._serialize_thread_for_service(updated)
        thread["status"] = (
            copy.deepcopy(self._thread_status_cache.get(tid, {"type": "idle"}))
            if tid in self._loaded_threads
            else {"type": "notLoaded"}
        )
        for restored_tid in restored_thread_ids:
            await self._broadcast_after_response(
                "thread/unarchived",
                {"threadId": restored_tid},
                trigger_session=session,
            )
        return {"thread": thread}

    async def handle_thread_delete(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        tid = str(params.get("threadId") or "").strip()
        if self.repository.is_live_ephemeral(tid):
            raise JsonRpcError(INVALID_REQUEST, f"thread is not persisted and cannot be deleted: {tid}")
        return await self._fence_and_drain_for_lifecycle(tid, operation="delete", session=session)

    async def handle_thread_unsubscribe(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        from .thread_items import is_local_thread, required_string

        tid = required_string(params, "threadId")
        if not is_subagent_id(tid) and not is_local_thread(tid):
            return {"status": "notLoaded"}
        async with self._thread_persistence_lock(tid):
            subscribed = session in self._thread_subscribers.get(tid, ())
            self._unsubscribe_thread(tid, session)
            if tid not in self._loaded_threads:
                return {"status": "notLoaded"}
            return {"status": "unsubscribed" if subscribed else "notSubscribed"}

    async def handle_thread_stop(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        """Interrupt any active turn and unsubscribe the caller from the thread."""
        from .thread_items import is_local_thread, required_string

        tid = required_string(params, "threadId")
        if not is_subagent_id(tid) and not is_local_thread(tid):
            return {"status": "notLoaded"}
        turns = self._all_active_turns_for(tid)
        if turns:
            self._cancel_post_turn_dispatch(tid)
            await self._interrupt_active_turns(turns, reason="user_interrupted")
        async with self._thread_persistence_lock(tid):
            subscribed = session in self._thread_subscribers.get(tid, ())
            self._unsubscribe_thread(tid, session)
            if tid not in self._loaded_threads:
                return {"status": "notLoaded"}
            return {"status": "unsubscribed" if subscribed else "notSubscribed"}

    async def handle_thread_loaded_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from bisect import bisect_right
        from .thread_items import is_local_thread, page_limit, required_string

        cursor = required_string(params, "cursor") if params.get("cursor") is not None else None
        ids = sorted(self._loaded_threads)
        limit = page_limit(params.get("limit"), default=len(ids), maximum=None)
        start = 0
        if ids and cursor is not None:
            try:
                if not is_subagent_id(cursor) and not is_local_thread(cursor):
                    cursor = str(uuid.UUID(cursor))
            except (JsonRpcError, ValueError) as exc:
                raise JsonRpcError(INVALID_REQUEST, f"invalid cursor: {cursor}") from exc
            # A cursor remains usable if its thread was unloaded between pages.
            start = bisect_right(ids, cursor)
        page = ids[start:start + limit]
        return {"data": page, "nextCursor": page[-1] if page and start + limit < len(ids) else None}

    async def _submit_thread_compact_start(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        """Codex thread_compact_start_inner acknowledges Op::Compact before the model responds."""
        self._ensure_not_draining()
        tid = str(params.get("threadId") or "").strip()
        if not is_subagent_id(tid):
            _ensure_valid_relation_thread_id_format(tid, label="thread id")
        # A valid wire UUID may still be unknown to the local store.
        from backend.conversations.models import CONVERSATION_ID_PATTERN

        record = (await to_thread_cancel_safe(self.repository.get_conversation_summary, tid)
                  if CONVERSATION_ID_PATTERN.fullmatch(tid) else None)
        if is_subagent_id(tid) and tid in self._loaded_threads:
            record = await to_thread_cancel_safe(read_spawned_thread, self.repository, tid, include_turns=False)
        if record is None or getattr(record, "archived", False):
            raise JsonRpcError(INVALID_REQUEST, f"thread not found: {tid}")
        if _THREAD_COORDINATOR.closing_operation(self._store_id(), tid) is not None:
            raise JsonRpcError(INVALID_REQUEST, f"Thread is closing: {tid}")
        # codex-rs thread_processor.rs:2603-2608: check direct input before
        # check_thread_model_provider and returning the {} ack.
        direct_input_record = await self._resolve_direct_input_record(tid, record)
        self._ensure_direct_input_allowed(tid, direct_input_record)
        cwd = Path(params.get("cwd") or record.execution_cwd or record.workspace_root or self.default_workspace)
        try:
            expected_binding = await official_compaction_binding(self.repository, tid)
        except CompactionOwnerError as exc:
            raise JsonRpcError(INVALID_REQUEST, t_api(f"ws.compaction.{exc}", locale=session_locale(session))) from exc
        if expected_binding is None:
            try:
                model_updates = resolve_model_override_params(params, cwd=cwd)
                compact_cfg = await to_thread_cancel_safe(load_config, cwd=cwd)
            except (SettingsError, ValueError) as exc:
                raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
            selection = dict(getattr(record, "model_selection", None) or {})
            selected_provider = model_updates.get("provider") or str(selection.get("provider") or "").strip()
            # codex-rs thread_processor.rs:2596-2614: enforce check_thread_model_provider
            # before returning the {} ack.
            _check_model_provider_requirement(compact_cfg, selected_provider or compact_cfg.llm.provider)

        async def _run() -> None:
            active = ActiveTurn(
                thread_id=tid, turn_id=f"compact_{uuid.uuid4().hex[:12]}", cancel_event=asyncio.Event(),
                task_kind="compact", accepting_steer=False, cwd=cwd, task=asyncio.current_task(),
            )
            try:
                # session/handlers.rs::compact replaces the previous task before
                # capturing the next turn's context, including another CompactTask.
                previous = self._all_active_turns_for(tid)
                if previous:
                    await self._interrupt_active_turns(previous, reason="replaced")
                self._ensure_not_draining()
                await self.handle_thread_compact_start(params, session, active_turn=active, expected_binding=expected_binding)
            except JsonRpcError as exc:
                # Execution errors already have a terminal notification. A race
                # before admission still needs to reach the client after the ack.
                if not active.completed_event.is_set():
                    await self._notify_thread_subscribers(tid, "error", {
                        "threadId": tid, "turnId": active.turn_id,
                        "error": {"message": exc.message}, "willRetry": False,
                    }, trigger_session=session)
            finally:
                active.completed_event.set()
                self._release_registered_turn(active)

        def _launch() -> None:
            if self._draining:
                return
            task = asyncio.create_task(_run())
            self._spawned_tasks.add(task)
            task.add_done_callback(self._spawned_tasks.discard)

        # No guard is acquired until the response has been written successfully.
        session.after_response(_launch)
        return {}

    async def _prewarm_thread(self, record, config, cwd: Path, owner) -> None:
        """Start the optional Responses prefix once per loaded thread, before the first submit."""
        from backend.app_server.turn_bridge import ThreadModelResources, thread_model_config

        resources = ThreadModelResources()
        try:
            async with asyncio.timeout(10):
                selection = record.model_selection or {}
                stored = (record.context_snapshot or {}).get("app_server_settings") or {}
                config = thread_model_config(config, record=record, selected_model=selection.get("model") or config.llm.model,
                    selected_provider=selection.get("provider") or config.llm.provider,
                    selected_effort=selection.get("reasoning_effort") or "", effective_summary=stored.get("summary"),
                    effective_service_tier=stored.get("service_tier"))
                execution = await resources.capture(self, config, cwd)
                if (not execution.llm.supports_session_prewarm or execution.provider != config.llm.provider
                        or execution.model != config.llm.model):
                    return
                await resources.bind_transport(owner)
                task = await self._schedule_thread_prefix(record, execution, cwd, owner)
                if task is not None:
                    await task
        except Exception as exc:
            # The regular turn owns errors, retries and transport fallback.
            logger.info("Thread startup prewarm unavailable (%s)", type(exc).__name__)
        finally:
            if (close := resources.release()) is not None:
                await close()

    async def _schedule_thread_prefix(self, record, execution, cwd: Path, owner):
        from contextlib import AsyncExitStack
        from backend.agent.agent_identity import AgentPath
        from backend.agent.prompting import PromptBuilderV2
        from backend.agent.reference_context import turn_sandbox_metadata
        from backend.agent.run_context import RunContext
        from backend.app_server.turn_bridge import build_thread_permission_context
        from backend.artifact.store import ArtifactStore
        from backend.llm.base import LLMMessage
        from backend.llm.responses_metadata import responses_review_metadata, routes_approval_policy_to_guardian
        from backend.permissions.checker import PermissionChecker
        from backend.permissions.context import ToolExecutionContext
        from backend.services.tool_registry_factory import build_tool_registry

        config, adapter, tid = execution.config, execution.llm, record.id
        checker = PermissionChecker(config.permissions, cwd)
        permission = build_thread_permission_context(record, {}, permission_checker=checker, cwd=cwd, thread_id=tid)
        builder = build_restored_context_builder(record, llm=adapter, workspace_root=cwd,
            config=config, restore_history=False, thread_runtime=owner)
        if bool(getattr(owner, "auto_compaction_disabled", False)):
            builder.auto_compaction_disabled = True
        run = RunContext(model_execution=execution, active_model_execution=execution,
            context_builder=builder, environment_thread_runtime=owner, conversation_repository=self.repository,
            mcp_servers_disabled=bool(getattr(owner, "mcp_servers_disabled", False)))
        async with AsyncExitStack() as stack:
            artifacts = ArtifactStore()
            stack.push_async_callback(artifacts.aclose)
            stack.callback(owner.release_turn, asyncio.current_task())
            stack.push_async_callback(run.close_environment_snapshots)
            registry = build_tool_registry(artifacts, workspace_root=cwd, config=config,
                llm_provider=adapter, mcp_manager=self.mcp_manager)
            context = ToolExecutionContext(permission=permission, permission_checker=checker, run_context=run,
                model_execution=execution, workspace_root=cwd, conversation_id=tid, llm=adapter, tool_registry=registry)
            state, schemas = await self._capture_thread_model_tools(record, context, artifacts)
            model_messages, has_model = builder._captured_prompt_model_messages()
            prompt = PromptBuilderV2().build(state=state, model_slug=execution.model,
                base_instructions=builder._base_instructions, personality=builder._role_personality,
                captured_model_messages=model_messages, has_captured_model=has_model, include_host_context=False,
                update_plan_enabled=builder._prompt_config_flag("update_plan_enabled", state)).stable
            metadata = {"session_id": tid, "thread_id": tid, "conversation_id": tid, "turn_id": "",
                "query_source": "user", "_source_hosted_web_search_tool": run.toolset_policy.hosted_web_search_tool}
            source = thread_responses_metadata(record, owner.history_initialization)
            source["agent_name"] = AgentPath.main(tid).logical_name
            source.update(builder._context_window_state.responses_metadata(tid))
            source.update(turn_sandbox_metadata(run, permission, execution, cwd))
            stored = (record.context_snapshot or {}).get("app_server_settings") or {}
            source.update(responses_review_metadata(execution.model_info, routes_approval_policy_to_guardian(
                permission.approval_policy, stored.get("approvals_reviewer"))))
            if execution.thinking_level and execution.thinking_level != "off":
                source["reasoning_effort"] = execution.thinking_level
            metadata["_source_responses_metadata"] = source
            return adapter.schedule_session_prewarm([LLMMessage(role="system", content=prompt)],
                schemas, metadata)

    async def _capture_thread_model_tools(self, record, context, artifact_store):
        """Capture the current model-visible inventory for a prewarm or V2 compact step."""
        from backend.agent.environment_runtime import prepare_environment_companions
        from backend.agent.loop_components import capture_mcp_catalog
        from backend.agent.loop_session import active_toolset_policy_for_context
        from backend.agent.token_budget_activation import register_context_window_tools
        from backend.agent.turn_iteration_runtime import ModelToolSchemas
        from backend.app_server.dynamic_tools import dynamic_tool_registrations
        from backend.app_server.turn_bridge import _dynamic_tool_declaration
        from backend.tools.plugin_install import plugin_install_declarations

        run, registry, cwd = context.run_context, context.tool_registry, context.workspace_root
        execution, config = run.model_execution, run.model_execution.config
        catalog = (record.context_snapshot or {}).get("app_server_dynamic_tools") or ()
        for registered_name, spec in dynamic_tool_registrations(catalog):
            declaration = _dynamic_tool_declaration(spec, registered_name=registered_name)
            if declaration is None:
                continue
            tool = declaration()
            if registry.get_tool(tool.name) is None:
                registry.register(tool, owner="app_server_dynamic")
        state = await self._capture_thread_step(record, cwd, context.permission, run, context.turn_id or "",
            registry=registry, artifact_store=artifact_store)
        await prepare_environment_companions(run, registry, None, config_stack=config.config_layer_stack)
        register_context_window_tools(registry, run.context_builder._context_window_config,
            model_messages=config.llm.model_messages)
        mcp_version, mcp_instructions = await capture_mcp_catalog(registry, run)
        registry = registry.fork()
        for tool in await plugin_install_declarations(run, execution, cwd, approvals_available=True):
            registry.register(tool, owner="plugin-install-suggestions")
        context.tool_registry = run.active_tool_registry = registry
        schemas = ModelToolSchemas().derive(tool_context=context, tool_registry=registry, state=state,
            permission_checker=context.permission_checker, workspace_root=cwd, llm=execution.llm,
            code_mode_only=config.agent.code_mode_only,
            base_policy=active_toolset_policy_for_context(permission_context=context.permission),
            mcp_version=mcp_version, mcp_instructions=mcp_instructions)
        return state, schemas.tool_schemas

    async def _capture_thread_step(self, record, cwd: Path, permission, run, turn_id: str,
            *, registry, artifact_store):
        """Capture the receiving thread's model, executor and tools for startup or compaction."""
        from backend.agent.environment_runtime import refresh_run_environment_capabilities
        from backend.agent.loop_bootstrap import execution_policy_load
        from backend.agent.state import AgentState
        from backend.app_server.turn_bridge import prepare_thread_skills

        execution = run.model_execution
        config = execution.config
        stack = config.config_layer_stack
        if stack is None:
            stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=cwd)
            config = replace(config, config_layer_stack=stack)
        runtime = run.environment_thread_runtime
        stored = (record.context_snapshot or {}).get("app_server_settings") or {}
        uri = cwd.expanduser().resolve().as_uri()
        manager = run.environment_manager = self.environment_manager()
        if isinstance(stored.get("environments"), list) or isinstance(stored.get("runtime_workspace_roots"), list):
            run.environment_requests = thread_environment_requests(manager, uri, stored)
        run.context_builder.bind_context_window_model(execution, startup=True)
        run.context_builder.configure_project_instructions(stack.project_instruction_config())
        owner = runtime.exec_policy_owner
        if (load_policy := execution_policy_load(owner, stack)) is not None:
            owner = await load_policy
            runtime.exec_policy_owner = owner
        run.exec_policy_owner = owner
        # session/mod.rs:4293-4375,4460-4469 captures the selected model,
        # executor, host catalog and MCP sources for the receiving step.
        run.disabled_plugin_ids = tuple(stored.get("disabled_plugin_ids") or ())
        run.environment_host_mcp_manager = self.mcp_manager
        run.mcp_app_runtime = runtime.mcp_app_runtime
        run.environment_host_skill_manager = await prepare_thread_skills(
            self, thread_runtime=runtime, thread_id=record.id, turn_id=turn_id, cwd=cwd,
            config=config, env_manager=manager, turn_environment_requests=run.environment_requests,
        )
        prepared = await refresh_run_environment_capabilities(run, permission_context=permission,
            config_stack=stack, feature_flags=config.feature_flags, registry=registry, artifact_store=artifact_store,
            workspace_root=cwd, conversation_id=record.id, turn_id=turn_id,
            mcp_optional_startup_grace_ms=config.mcp_optional_startup_grace_ms)
        run.context_builder.bind_skill_manager(prepared.skill_manager, cwd, config_stack=stack)
        state = AgentState(user_message="", conversation_id=record.id, workspace_root=cwd)
        if isinstance(stored.get("collaboration_mode"), dict):
            mode = normalize_collaboration_mode(stored["collaboration_mode"], selected_model=execution.model,
                selected_effort=execution.thinking_level)
            kind, instructions = mode["mode"], mode["settings"]["developer_instructions"]
        else:
            kind, instructions = ("plan" if record.agent_mode == "plan" else "default"), None
        state.prompt_context.update(thread_collaboration_prompt(config, record.context_snapshot, kind, instructions))
        return state

    async def handle_thread_compact_start(
        self, params: dict[str, Any], session: JsonRpcSession, *, active_turn: ActiveTurn | None = None,
        expected_binding: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Execute manual compaction. In-process callers await the committed summary."""
        self._ensure_not_draining()
        from backend.agent.context import CompactionNoopError
        from backend.app_server.turn_bridge import ThreadModelResources, compaction_retry_notification, thread_model_config
        from backend.conversations.public_projection import build_structured_turn_error

        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        store_id = self._store_id()
        closing = _THREAD_COORDINATOR.closing_operation(store_id, tid)
        if closing is not None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread is closing ({closing}): {tid}")
        if self._active_turn_ids_for(tid):
            raise JsonRpcError(INVALID_PARAMS, f"Thread has an active turn: {tid}")
        compact_turn_id = active_turn.turn_id if active_turn else f"compact_{uuid.uuid4().hex[:12]}"
        item_id = f"compact_item_{uuid.uuid4().hex[:12]}"
        started_ms = int(time.time() * 1000)
        turn_started = False
        item_started_ms: int | None = None
        item_completed = False
        status = "completed"
        error = None
        thread_status = "idle"
        failure_stage = "Context compaction failed"

        async def _notify_compact(method: str, payload: dict[str, Any]) -> None:
            await self._notify_thread_subscribers(tid, method, payload, trigger_session=session)

        async def _notify_turn(method: str, turn_status: str, completed_ms: int | None = None) -> None:
            await _notify_compact(method, {
                "threadId": tid,
                "turn": {
                    "id": compact_turn_id, "rootTurnId": compact_turn_id,
                    "items": [], "itemsView": "notLoaded", "status": turn_status, "error": v2_turn_error(error),
                    "startedAt": started_ms // 1000,
                    "completedAt": completed_ms // 1000 if completed_ms is not None else None,
                    "durationMs": max(0, completed_ms - started_ms) if completed_ms is not None else None,
                },
            })

        async def _start_turn() -> None:
            nonlocal turn_started
            turn_started = True
            await self._notify_thread_status_changed(tid, {"type": "active", "activeFlags": []}, trigger_session=session)
            await _notify_turn("turn/started", "inProgress")

        async def _notify_item(completed_ms: int | None = None) -> None:
            completed = completed_ms is not None
            await _notify_compact("item/completed" if completed else "item/started", {
                "threadId": tid, "turnId": compact_turn_id,
                "completedAtMs" if completed else "startedAtMs": completed_ms if completed else item_started_ms,
                **({"contentTokenCount": None} if completed else {}),
                "item": {
                    "id": item_id, "type": "contextCompaction",
                    "startedAtMs": item_started_ms, "completedAtMs": completed_ms,
                },
            })

        async def _commit_compaction(saved_snapshot: dict[str, Any], summary_text: str) -> None:
            nonlocal now_ms, item_completed
            now_ms = int(time.time() * 1000)
            compaction_item = {
                "id": item_id,
                "source": "manual",
                "status": "completed",
                "turn_started_at": started_ms,
                "started_at": item_started_ms,
                "finished_at": now_ms,
            }
            committed = await to_thread_cancel_safe(
                self.repository.commit_compaction,
                tid,
                context_snapshot=saved_snapshot,
                state="compacted",
                summary=summary_text,
                expected_revision=record.revision,
                compaction_item=compaction_item,
                operation_turn_id=compact_turn_id,
            )
            if committed is None:
                raise JsonRpcError(INVALID_PARAMS, f"Thread disappeared during compaction: {tid}")
            await _notify_item(now_ms)
            item_completed = True
            await _notify_compact("thread/compacted", {"threadId": tid, "turnId": compact_turn_id})

        now_ms = started_ms
        guards = conversation_query_guards()
        claim = guards.try_start(tid, owner_id=f"app-server:compact:{compact_turn_id}")
        if claim is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread is busy: {tid}")
        try:
            if active_turn is not None:
                conflict = _THREAD_COORDINATOR.try_register_turn(store_id, tid, active_turn)
                if conflict is not None:
                    raise JsonRpcError(INVALID_REQUEST, f"Thread cannot compact ({conflict}): {tid}")
                self._active_turns[tid, compact_turn_id] = active_turn
                await _start_turn()
            from backend.conversations.models import CONVERSATION_ID_PATTERN

            record = (
                await to_thread_cancel_safe(self.repository.get_conversation, tid)
                if CONVERSATION_ID_PATTERN.fullmatch(tid)
                else None
            )
            if is_subagent_id(tid) and tid in self._loaded_threads:
                record = await to_thread_cancel_safe(read_spawned_thread, self.repository, tid, include_turns=False)
            if record is None or getattr(record, "archived", False):
                # Align with _submit_thread_compact_start and codex-rs load_thread
                # (thread_processor.rs:1109-1112).
                raise JsonRpcError(INVALID_REQUEST, f"thread not found: {tid}")
            # codex-rs thread_processor.rs:2604 (also covers direct in-process callers).
            self._ensure_direct_input_allowed(tid, record)
            try:
                binding = await official_compaction_binding(self.repository, tid)
                # The thread can change owners while the RPC ack is in flight.
                if active_turn is not None and binding != expected_binding:
                    raise CompactionOwnerError("owner_unavailable")
                if binding is not None:
                    async def _start_native_item() -> None:
                        nonlocal item_started_ms
                        if not turn_started:
                            await _start_turn()
                        item_started_ms = int(time.time() * 1000)
                        await _notify_item()

                    await run_official_compaction(record, binding, focus=str(params.get("focus") or "").strip(),
                                                  on_started=_start_native_item)
                    if active_turn is not None:
                        if active_turn.cancel_event.is_set():
                            raise asyncio.CancelledError
                        active_turn.finalizing = True
                    failure_stage = "Context compaction commit failed"
                    summary_text = record.compaction_summary or ""
                    await _commit_compaction(record.context_snapshot or {}, summary_text)
                    return {"turnId": compact_turn_id, "summary": summary_text}
            except CompactionOwnerError as exc:
                raise JsonRpcError(INVALID_REQUEST, t_api(f"ws.compaction.{exc}", locale=session_locale(session))) from exc
            cwd = Path(params.get("cwd") or record.execution_cwd or record.workspace_root or self.default_workspace)
            config = await to_thread_cancel_safe(load_config, cwd=cwd)
            selection = dict(getattr(record, "model_selection", None) or {})
            try:
                model_updates = resolve_model_override_params(params, cwd=cwd)
            except ValueError as exc:
                raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
            selected_model = model_updates.get("model") or str(selection.get("model") or "").strip()
            selected_provider = model_updates.get("provider") or str(selection.get("provider") or "").strip()
            selected_effort = model_updates.get("reasoning_effort") or str(selection.get("reasoning_effort") or "").strip()
            stored = (record.context_snapshot or {}).get("app_server_settings") or {}
            config = thread_model_config(config, record=record, selected_model=selected_model,
                selected_provider=selected_provider, selected_effort=selected_effort,
                effective_summary=stored.get("summary"), effective_service_tier=stored.get("service_tier"))
            # codex-rs thread_processor.rs:2605-2608 (check_thread_model_provider).
            _check_model_provider_requirement(config, config.llm.provider)
            model_resources = ThreadModelResources()
            compact_artifact_store = None
            compact_run = None
            try:
                execution = await model_resources.capture(self, config, cwd)
                llm_adapter = execution.llm
                compact_memory_manager = None
                thread_rt_for_compact = self.thread_runtime(store_id, tid)
                compact_mav = self._selected_multi_agent_version(tid, record)
                await model_resources.bind_transport(thread_rt_for_compact)
                compact_mem_settings = thread_rt_for_compact.capture_memory_settings(config.memories)
                config = replace(config, memories=compact_mem_settings)
                if config.feature_flags.enabled("memories") and compact_mem_settings.use_memories:
                    from backend.memory.manager import MemoryManager

                    compact_memory_manager = await to_thread_cancel_safe(
                        MemoryManager.for_workspace,
                        cwd,
                        version=compact_mem_settings.version,
                    )
                context_builder = build_restored_context_builder(
                    record,
                    llm=llm_adapter,
                    workspace_root=cwd,
                    config=config,
                    thread_runtime=thread_rt_for_compact,
                    memory_manager=compact_memory_manager,
                )
                if active_turn is None and context_builder.history_length == 0:
                    raise JsonRpcError(INVALID_PARAMS, f"Thread has no history to compact: {tid}")
                pre_compact_snapshot = _strip_app_server_snapshot_keys(context_builder.export_snapshot())
                focus = str(params.get("focus") or "").strip()

                from backend.agent.context_compaction_hooks import run_context_compaction_hook
                from backend.agent.provider_protocol import build_llm_request_metadata
                from backend.agent.reference_context import turn_sandbox_metadata
                from backend.agent.run_context import RunContext
                from backend.app_server.turn_bridge import build_thread_permission_context
                from backend.artifact.store import ArtifactStore
                from backend.hooks.manager import HookEvent, load_hook_manager_for_workspace
                from backend.llm.responses_metadata import responses_review_metadata, routes_approval_policy_to_guardian
                from backend.permissions.checker import PermissionChecker
                from backend.permissions.context import ToolExecutionContext
                from backend.services.tool_registry_factory import build_tool_registry

                async def _emit_compact_event(event_type: str, event_data: dict[str, Any]) -> None:
                    if retry := compaction_retry_notification(tid, compact_turn_id, event_type, event_data):
                        await _notify_compact(*retry)
                        return
                    if event_type in {"hook.started", "hook.completed"} and isinstance(event_data.get("run"), Mapping):
                        wire_method = "hook/started" if event_type == "hook.started" else "hook/completed"
                        await _notify_compact(wire_method, {
                            "threadId": tid,
                            "turnId": compact_turn_id,
                            "run": copy.deepcopy(dict(event_data["run"])),
                        })

                hook_manager = load_hook_manager_for_workspace(
                    cwd,
                    config_layer_stack=config.config_layer_stack,
                    session_id=tid,
                    owner_session_id=tid,
                )
                perm_checker = PermissionChecker(config.permissions, cwd)
                perm_ctx = build_thread_permission_context(
                    record,
                    params,
                    permission_checker=perm_checker,
                    cwd=cwd,
                    thread_id=tid,
                )
                compact_artifact_store = ArtifactStore()
                compact_tool_registry = build_tool_registry(
                    compact_artifact_store,
                    workspace_root=cwd,
                    config=config,
                    llm_provider=llm_adapter,
                    mcp_manager=self.mcp_manager,
                )
                hook_metadata = {
                    "hook_session_id": tid,
                    "conversation_id": tid,
                    "conversation_store_id": store_id,
                    "turn_id": compact_turn_id,
                    "run_id": compact_turn_id,
                    "model": config.llm.model,
                    "emit_hook_lifecycle_events": True,
                }
                compact_request_metadata = build_llm_request_metadata(
                    metadata=hook_metadata,
                    session_id=tid,
                    task_id=compact_turn_id,
                    workspace_root=cwd,
                    run_id=compact_turn_id,
                    conversation_id=tid,
                )
                # Session::compaction_responses_metadata_for_window uses the
                # standalone turn's identity, without the previous step's model
                # settings, client extras or tool inventory.
                compact_request_metadata["_source_responses_metadata"] = thread_turn_responses_metadata(
                    record, thread_rt_for_compact.history_initialization, compact_turn_id, started_ms)
                compact_request_metadata["_source_responses_metadata"].update(responses_review_metadata(
                    execution.model_info, routes_approval_policy_to_guardian(
                        perm_ctx.approval_policy, stored.get("approvals_reviewer"))))
                compact_run = RunContext(context_builder=context_builder, hook_manager=hook_manager,
                    mcp_app_runtime=thread_rt_for_compact.mcp_app_runtime,
                    environment_thread_runtime=thread_rt_for_compact, turn_kind="compact", responses_workspaces={},
                    multi_agent_version=compact_mav or "",
                    conversation_repository=self.repository, model_execution=execution, active_model_execution=execution)
                compact_request_metadata["_source_responses_metadata"]["workspaces"] = compact_run.responses_workspaces
                hook_context = ToolExecutionContext(
                    permission=perm_ctx,
                    permission_checker=perm_checker,
                    tool_registry=compact_tool_registry,
                    session_id=tid,
                    conversation_id=tid,
                    workspace_root=cwd,
                    turn_id=compact_turn_id,
                    llm=llm_adapter,
                    model_execution=execution,
                    emit_event=_emit_compact_event,
                    run_context=compact_run,
                    metadata=hook_metadata,
                )
                if llm_adapter.remote_compaction_v2:
                    # CompactTask captures a new step. Reuse its actual tool
                    # policy, never the last sampling call's possibly stale list.
                    prompt_state, compact_tool_schemas = await self._capture_thread_model_tools(
                        record, hook_context, compact_artifact_store)
                    compact_state = None
                    compact_tool_registry = hook_context.tool_registry
                    compact_request_metadata["_source_hosted_web_search_tool"] = (
                        compact_run.toolset_policy.hosted_web_search_tool)
                else:
                    prompt_state = None
                    compact_state = await self._capture_thread_step(
                        record, cwd, perm_ctx, compact_run, compact_turn_id,
                        registry=compact_tool_registry, artifact_store=compact_artifact_store,
                    )
                    compact_tool_schemas = []
                compact_request_metadata["_source_responses_metadata"].update(
                    turn_sandbox_metadata(compact_run, perm_ctx, execution, cwd))
                hook_manager.bind_runtime(
                    llm=llm_adapter,
                    tool_registry=compact_tool_registry,
                    tool_context=hook_context,
                )
                context_builder.bind_hook_manager(hook_manager)
                context_builder.bind_tool_context(hook_context)

                if not turn_started:
                    await _start_turn()
                pre_compact_hook = await run_context_compaction_hook(
                    context_builder, HookEvent.PRE_COMPACT, trigger="manual"
                )
                if pre_compact_hook is not None and pre_compact_hook.prevent_continuation:
                    raise JsonRpcError(
                        INVALID_REQUEST, str(pre_compact_hook.stop_reason or "PreCompact hook prevented compaction"),
                    )
                item_started_ms = int(time.time() * 1000)
                await _notify_item()
                summary = await context_builder.compact(
                    focus=focus,
                    restore_state=compact_state,
                    prompt_state=prompt_state,
                    manual=True,
                    tool_schemas=compact_tool_schemas,
                    request_metadata=compact_request_metadata,
                )
                # A provider can finish after a replacement request. Never commit
                # its stale result. Once the durable write begins, drain it first.
                if active_turn is not None:
                    if active_turn.cancel_event.is_set():
                        raise asyncio.CancelledError
                    active_turn.finalizing = True
                failure_stage = "Context compaction commit failed"
                saved_snapshot = context_builder.export_snapshot()
                _carry_app_server_snapshot_keys(getattr(record, "context_snapshot", None), saved_snapshot)
                if compact_mav is not None:
                    # core/src/session/mod.rs saves the selected version in the
                    # compacted resume metadata even when history is rewritten.
                    saved_snapshot["multi_agent_version"] = compact_mav
                summary_text = str(summary or "").strip()
                # Rollback checkpoints are keyed by the operation, independently
                # of the item ID used for the live and persisted history entry.
                _append_compaction_checkpoint(
                    saved_snapshot,
                    compaction_id=compact_turn_id,
                    turn_id=compact_turn_id,
                    snapshot=pre_compact_snapshot,
                )
                await _commit_compaction(saved_snapshot, summary_text)
                await run_context_compaction_hook(context_builder, HookEvent.POST_COMPACT, trigger="manual")
                return {"turnId": compact_turn_id, "summary": summary_text}
            finally:
                async def release_compact_resources():
                    if compact_run is not None and compact_run.turn_environments is not None:
                        try:
                            await compact_run.close_environment_snapshots()
                        except Exception:
                            logger.warning("Could not close compaction environments", exc_info=True)
                    if compact_artifact_store is not None:
                        try:
                            compact_artifact_store.shutdown()
                        except Exception:
                            logger.warning("Could not close compaction artifacts", exc_info=True)
                    close_fn = model_resources.release()
                    if callable(close_fn):
                        try:
                            await close_fn()
                        except Exception:
                            logger.warning("Could not close compaction adapter", exc_info=True)

                close_task = asyncio.create_task(release_compact_resources())
                try:
                    while not close_task.done():
                        try:
                            await asyncio.shield(close_task)
                        except asyncio.CancelledError:
                            continue
                    close_task.result()
                finally:
                    if compact_run is not None:
                        compact_run.environment_thread_runtime.release_turn(asyncio.current_task())
        except asyncio.CancelledError:
            status = "interrupted"
            raise
        except CompactionNoopError as exc:
            status = "failed"
            error = build_structured_turn_error(str(exc) or "Nothing to compact")
            raise JsonRpcError(INVALID_PARAMS, error["message"]) from exc
        except JsonRpcError as exc:
            status = "failed"
            error = build_structured_turn_error(exc.message)
            if item_started_ms is not None:
                thread_status = "systemError"
            raise
        except Exception as exc:
            status = "failed"
            error = build_structured_turn_error(f"{failure_stage}: {exc}")
            thread_status = "systemError"
            raise JsonRpcError(INTERNAL_ERROR, error["message"]) from exc
        finally:
            if active_turn is not None:
                active_turn.finalizing = True
            completed_ms = now_ms if item_completed else int(time.time() * 1000)
            try:
                if turn_started:
                    if active_turn is not None and status != "completed" and not item_completed:
                        # Keep the outcome in the rollout without appending a
                        # summary, changing the model window or closing the item.
                        try:
                            await to_thread_cancel_safe(self.repository.upsert_transcript_message, tid, {
                                "id": compact_turn_id, "turn_id": compact_turn_id, "root_turn_id": compact_turn_id,
                                "role": "system", "content": "", "excludeFromContext": True,
                                "timestamp": started_ms, "completed_at": completed_ms,
                                "duration_ms": max(0, completed_ms - started_ms),
                                "terminal_status": status, "turn_error": error,
                            })
                        except Exception:
                            logger.exception("Failed to persist compact turn outcome for %s", tid)
                    await self._notify_thread_status_changed(tid, {"type": thread_status}, trigger_session=session)
                    if error and active_turn is not None:
                        await _notify_compact("error", {
                            "threadId": tid, "turnId": compact_turn_id, "error": v2_turn_error(error), "willRetry": False,
                        })
            finally:
                guards.end(claim)
                if active_turn is not None:
                    self._release_registered_turn(active_turn)
            if turn_started:
                await _notify_turn("turn/completed", status, completed_ms)
                if active_turn is not None:
                    active_turn.completed_event.set()

    @staticmethod
    def _validate_turn_input_size(
        raw_input: Any,
        parsed_text: str,
        *,
        tool_output: Any = None,
    ) -> None:
        total_chars = len(parsed_text)
        if isinstance(raw_input, list):
            item_chars = 0
            for item in raw_input:
                if isinstance(item, Mapping) and isinstance(item.get("text"), str):
                    item_chars += len(item["text"])
            total_chars = max(total_chars, item_chars)
        elif isinstance(raw_input, str):
            total_chars = max(total_chars, len(raw_input))
        if isinstance(tool_output, Mapping):
            raw_body = tool_output.get("output")
            if isinstance(raw_body, str):
                total_chars += len(raw_body)
            elif isinstance(raw_body, list):
                for item in raw_body:
                    if isinstance(item, Mapping) and str(item.get("type") or "") in {
                        "input_text",
                        "inputText",
                        "text",
                    }:
                        text = item.get("text")
                        if isinstance(text, str):
                            total_chars += len(text)
        if total_chars > MAX_USER_INPUT_TEXT_CHARS:
            raise input_too_large_error(total_chars, max_chars=MAX_USER_INPUT_TEXT_CHARS)

    async def _api_turn_block_reason(self, tid: str) -> str | None:
        # Only the WS official-agent runner owns native account turns. An
        # app-server API turn must not substitute the workspace's credentials.
        # Account changes reserve a transition before checking registered turns.
        if conversation_query_guards().has_transition(tid):
            return "activeTurn"
        try:
            binding = await official_compaction_binding(self.repository, tid)
        except CompactionOwnerError:
            return "accountUnavailable"
        return "officialAgent" if binding is not None else None

    async def _ensure_api_turn_allowed(self, tid: str, session: JsonRpcSession) -> None:
        reason = await self._api_turn_block_reason(tid)
        if reason == "activeTurn":
            raise JsonRpcError(INVALID_PARAMS, f"Thread already has an active turn: {tid}")
        if reason is not None:
            key = "ws.llm.official_agent_forbids_api_provider" if reason == "officialAgent" else "ws.provider_runtime_unavailable"
            raise JsonRpcError(INVALID_REQUEST, t_api(key, locale=session_locale(session)))

    async def handle_turn_start(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        self._ensure_not_draining()
        # codex-rs turn_processor.rs:169: validate_user_input_image_urls runs
        # before load_thread / turn_start_inner.
        try:
            validate_user_input_image_urls(params.get("input"))
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
        additional_context = decode_additional_context(params.get("additionalContext"))
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        store_id = self._store_id()
        closing = _THREAD_COORDINATOR.closing_operation(store_id, tid)
        if closing is not None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread is closing ({closing}): {tid}")
        if is_subagent_id(tid):
            record = await to_thread_cancel_safe(read_spawned_thread, self.repository, tid, include_turns=False)
        else:
            record = await to_thread_cancel_safe(self.repository.get_conversation, tid) if is_local_thread(tid) else None
        if record is None or (tid not in self._loaded_threads and (record.ephemeral or session in self._sessions)):
            raise JsonRpcError(INVALID_REQUEST, f"thread not found: {tid}")
        if getattr(record, "archived", False):
            raise JsonRpcError(INVALID_PARAMS, f"Thread is archived: {tid}")
        # codex-rs turn_processor.rs:556-561.
        self._ensure_direct_input_allowed(tid, record)
        await self._ensure_api_turn_allowed(tid, session)
        environments, _ = self._resolve_environment_overrides(params)
        if environments is not None:
            # turn_processor.rs:783–803. Explicit selections own their roots.
            # Only the local executor can supply a native fallback cwd.
            params = dict(params)
            params.pop("runtimeWorkspaceRoots", None)
            if params.get("cwd") is None:
                from backend.workspace.executor_paths import ExecutorPath

                local = next((entry for entry in environments if entry["environment_id"] == "local"), None)
                if local is not None:
                    try:
                        params["cwd"] = str(ExecutorPath.parse(local["cwd"]).to_local_path())
                    except ValueError:
                        pass  # Retain the host cwd for a foreign path convention.
        turn_cwd = Path(params.get("cwd") or record.execution_cwd or record.workspace_root or self.default_workspace)
        try:
            turn_cfg = await to_thread_cancel_safe(load_config, cwd=turn_cwd)
        except SettingsError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        saved_provider = str((getattr(record, "model_selection", None) or {}).get("provider") or "").strip()
        # codex-rs turn_processor.rs:554-558 (check_thread_model_provider).
        _check_model_provider_requirement(turn_cfg, saved_provider or turn_cfg.llm.provider)
        has_sandbox_param = (
            ("sandboxPolicy" in params and params["sandboxPolicy"] is not None)
            or ("sandbox" in params and params["sandbox"] is not None and params["sandbox"] != "")
        )
        try:
            prompt_text, prompt_attachments, prompt_skills = _parse_turn_input(params.get("input"), cwd=turn_cwd)
            has_non_empty_input = bool(prompt_text.strip() or prompt_attachments or prompt_skills)
            # codex-rs turn_processor.rs:562-627: validate toolOutput shape/name,
            # then combined input+toolOutput char limit, then response item image URLs.
            tool_output_spec = validate_and_normalize_tool_output(
                params.get("toolOutput"),
                has_non_empty_input=_has_raw_turn_input(params.get("input")),
                validate_image_urls=False,
            )
            self._validate_turn_input_size(
                params.get("input"),
                prompt_text,
                tool_output=tool_output_spec,
            )
            if tool_output_spec is not None:
                validate_response_item_image_urls(
                    [
                        {
                            "type": "function_call_output",
                            "call_id": tool_output_spec["call_id"],
                            "name": tool_output_spec["name"],
                            "output": tool_output_spec["output"],
                        }
                    ]
                )
            output_schema = validate_and_normalize_output_schema(params.get("outputSchema"))
            validate_additional_context_names(additional_context)
            validate_and_normalize_permissions_profile(
                params.get("permissions"),
                has_sandbox_policy=has_sandbox_param,
            )
            validate_turn_settings_fields(params)
            if isinstance(params.get("collaborationMode"), Mapping):
                normalize_collaboration_mode(params["collaborationMode"])
            resolve_thread_policy(params, existing_record=record)
            resolve_thread_sandbox_policy(params, existing_record=record)
            resolve_model_override_params(params, cwd=turn_cwd)
        except ValueError as exc:
            msg = str(exc)
            # turn_processor.rs:562-571 & message_processor.rs:125 return INVALID_REQUEST
            # for serde deserialization errors and toolOutput validation errors.
            if msg.startswith("Invalid request: "):
                raise JsonRpcError(INVALID_REQUEST, msg) from exc
            if msg == "toolOutput.name must be a non-empty string":
                raise JsonRpcError(INVALID_REQUEST, "`toolOutput.name` must not be empty") from exc
            if (
                "remote image urls" in msg.lower()
                or "cannot both be set" in msg
                or "cannot be combined with nonempty `input`" in msg
            ):
                raise JsonRpcError(INVALID_REQUEST, msg) from exc
            raise JsonRpcError(INVALID_PARAMS, msg) from exc

        existing_active = next(
            (active for (k_tid, _), active in list(self._active_turns.items()) if k_tid == tid),
            None,
        )
        if existing_active is None:
            existing_active = next(iter(_THREAD_COORDINATOR.active_turns_for(store_id, tid)), None)

        guards = conversation_query_guards()
        if existing_active is not None:
            # Codex start_or_steer_turn parity (turn_processor.rs:687-738):
            # When the thread already has a steerable active turn, turn/start steers it
            # rather than rejecting with "Thread already has an active turn".
            steerable_active = (
                existing_active.accepting_steer
                and not existing_active.finalizing
                and not existing_active.cancel_event.is_set()
                and not existing_active.turn_input_queue.sealed
            )
            schema_matches = (
                output_schema is None
                or (
                    existing_active.output_schema is not None
                    and json.dumps(output_schema, sort_keys=True, ensure_ascii=False)
                    == json.dumps(existing_active.output_schema, sort_keys=True, ensure_ascii=False)
                )
            )
            if steerable_active and tool_output_spec is None and has_non_empty_input and not schema_matches:
                # core/src/session/turn_input.rs:1003-1006 -> turn_processor.rs:730-738.
                raise JsonRpcError(
                    INTERNAL_ERROR,
                    "failed to submit turn input: ActiveTurnOutputSchemaMismatch",
                )
            can_steer = (
                steerable_active
                and tool_output_spec is None
                and has_non_empty_input
                and schema_matches
            )
            if can_steer:
                client_msg_id = str(params.get("clientUserMessageId") or "").strip()
                cmd_data: dict[str, Any] = {
                    "content": prompt_text,
                    "attachments": prompt_attachments,
                    "user_message_id": client_msg_id or f"usr_{uuid.uuid4().hex}",
                }
                retained = _retained_text_input(params.get("input"))
                if retained is not None:
                    cmd_data["input"] = retained
                if client_msg_id:
                    cmd_data["client_user_message_id"] = client_msg_id
                if prompt_skills:
                    cmd_data["skills"] = prompt_skills
                if additional_context is not None:
                    cmd_data["additional_context"] = additional_context
                _copy_turn_metadata_update(params, cmd_data)
                enqueued = existing_active.turn_input_queue.enqueue_command(
                    UserCommand(type="user_message", data=cmd_data),
                    expected_turn_id=existing_active.turn_id,
                )
                if enqueued is not None:
                    existing_active.steer_queue.append(prompt_text)
                    # session/turn_input.rs:224-232 changes future settings
                    # only after the active turn accepted the steer.
                    async with existing_active.turn_settings_lock:
                        await self._apply_turn_start_settings(params, session, steered=True)
                    return _turn_start_response(existing_active.turn_id)
            active_kind = str(getattr(existing_active, "task_kind", "") or "").strip().lower()
            if active_kind == "compact":
                # turn_processor.rs maps NotSubmittedReason to an internal error.
                raise JsonRpcError(
                    INTERNAL_ERROR, "failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Compact }",
                )
            err_data = (
                {"codexErrorInfo": {"activeTurnNotSteerable": {"turnKind": active_kind}}}
                if active_kind == "review"
                else None
            )
            raise JsonRpcError(INVALID_REQUEST, f"Thread already has an active turn: {tid}", data=err_data)
        if guards.active_claim(tid) is not None or guards.has_transition(tid):
            raise JsonRpcError(INVALID_PARAMS, f"Thread already has an active turn: {tid}")

        if additional_context is not None:
            params = {**params, "additionalContext": additional_context}
        return await self._start_registered_thread_turn(params, session, record=record)

    async def _start_registered_thread_turn(
        self, params: dict[str, Any], session: JsonRpcSession, *, record: Any,
        review_request: ReviewRequest | None = None,
    ) -> dict[str, Any]:
        """Share turn admission, execution ownership and cleanup with ReviewTask."""
        tid = str(record.id)
        store_id = self._store_id()
        turn_cwd = Path(params.get("cwd") or record.execution_cwd or record.workspace_root or self.default_workspace)
        turn_id = f"turn_{uuid.uuid4().hex[:12]}"
        cancel_event = asyncio.Event()
        active = ActiveTurn(
            thread_id=tid, turn_id=turn_id, cancel_event=cancel_event, cwd=turn_cwd,
            task_kind="review" if review_request is not None else "regular",
            accepting_steer=review_request is None, awaiting_runner=True,
        )
        active.turn_input_queue.begin_turn(turn_id)
        conflict = _THREAD_COORDINATOR.try_register_turn(store_id, tid, active)
        if conflict is not None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread cannot accept turn ({conflict}): {tid}")
        try:
            # Recheck after registration, before a concurrent account change
            # can be hidden by persisting the requested API model settings.
            await self._ensure_api_turn_allowed(tid, session)
            refreshed = await to_thread_cancel_safe(self.repository.get_conversation_summary, tid)
            if refreshed is None or getattr(refreshed, "archived", False):
                raise JsonRpcError(
                    INVALID_PARAMS,
                    f"Thread is archived: {tid}" if refreshed is not None else f"Thread not found: {tid}",
                )
            if review_request is None:
                await self._apply_turn_start_settings(params, session)
        except BaseException:
            _THREAD_COORDINATOR.unregister_turn(store_id, tid, turn_id)
            raise
        key = (tid, turn_id)
        self._active_turns[key] = active
        if review_request is not None:
            self._subscribe_thread(tid, session)

        async def _runner() -> None:
            active.awaiting_runner = False
            try:
                await run_thread_turn(
                    session=session,
                    service=self,
                    thread_id=tid,
                    turn_id=turn_id,
                    params=params,
                    active_turn=active,
                    **({"review_request": review_request} if review_request is not None else {}),
                )
            finally:
                active.completed_event.set()
                self._release_registered_turn(active)
                if (
                    active.termination_reason not in {"deleted", "archived", "cancelled", "suspended", "replaced"}
                    and not active.cancel_event.is_set()
                    and _THREAD_COORDINATOR.closing_operation(store_id, tid) is None
                ):
                    self._schedule_post_turn_dispatch(tid, session=session)

        active.task = asyncio.create_task(_runner())
        return _turn_start_response(turn_id)

    async def handle_turn_steer(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        self._ensure_not_draining()
        # codex-rs turn_processor.rs:297: validate_user_input_image_urls runs
        # before load_thread / turn_steer_inner.
        try:
            validate_user_input_image_urls(params.get("input"))
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
        steer_additional = decode_additional_context(params.get("additionalContext"))
        validate_additional_context_names(steer_additional)
        tid = str(params.get("threadId") or "").strip()
        # turn_processor.rs:1089,1139–1148,1208. An obsolete expected id
        # cannot enqueue input on the new turn. Keep the legacy turnId alias.
        turn_id = str(params.get("expectedTurnId", params.get("turnId")) or "")
        turns = self._all_active_turns_for(tid)
        if not turns and tid not in self._loaded_threads and _session in self._sessions:
            raise JsonRpcError(INVALID_REQUEST, f"thread not found: {tid}")
        steer_record = (
            await to_thread_cancel_safe(self.repository.get_conversation_summary, tid)
            if tid and is_local_thread(tid)
            else None
        )
        if steer_record is not None:
            # codex-rs turn_processor.rs:1083-1088.
            direct_input_record = await self._resolve_direct_input_record(tid, steer_record)
            self._ensure_direct_input_allowed(tid, direct_input_record)
            active_cwd = next((item.cwd for item in turns if item.cwd), None)
            steer_cwd = Path(
                active_cwd or steer_record.execution_cwd or steer_record.workspace_root or self.default_workspace
            )
            try:
                steer_cfg = await to_thread_cancel_safe(load_config, cwd=steer_cwd)
            except SettingsError as exc:
                raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
            saved_provider = str((getattr(steer_record, "model_selection", None) or {}).get("provider") or "").strip()
            # codex-rs turn_processor.rs:1084-1088 (check_thread_model_provider).
            _check_model_provider_requirement(steer_cfg, saved_provider or steer_cfg.llm.provider)
        if not turn_id:
            raise JsonRpcError(INVALID_REQUEST, "expectedTurnId must not be empty")
        # codex-rs turn_processor.rs:1095-1102: validate v2 input char limit
        # before steer_turn checks active turn / mismatch / non-steerable state.
        self._validate_turn_input_size(params.get("input"), "")
        active = next((item for item in turns if item.turn_id == turn_id), None)
        if active is None:
            actual = next((item.turn_id for item in turns
                if not item.finalizing and not item.cancel_event.is_set() and not item.turn_input_queue.sealed), None)
            if actual is not None:
                raise JsonRpcError(INVALID_REQUEST, f"expected active turn id `{turn_id}` but found `{actual}`")
            raise JsonRpcError(INVALID_REQUEST, "no active turn to steer")
        if not active.accepting_steer or active.cancel_event.is_set() or active.turn_input_queue.sealed:
            # turn_processor.rs:1152-1192: ActiveTurnNotSteerable returns invalid_request
            # with TurnError payload containing message and codexErrorInfo.
            active_kind = str(getattr(active, "task_kind", "") or "").strip().lower()
            if active_kind in {"review", "compact"}:
                non_steerable_msg = f"cannot steer a {active_kind} turn"
                err_data = {
                    "message": non_steerable_msg,
                    "codexErrorInfo": {"activeTurnNotSteerable": {"turnKind": active_kind}},
                }
                raise JsonRpcError(INVALID_REQUEST, non_steerable_msg, data=err_data)
            raise JsonRpcError(INVALID_REQUEST, "no active turn to steer")
        try:
            steer_text, steer_attachments, steer_skills = _parse_turn_input(
                params.get("input"),
                cwd=active.cwd or self.default_workspace,
            )
            self._validate_turn_input_size(params.get("input"), steer_text)
            steer_output_schema = validate_and_normalize_output_schema(params.get("outputSchema"))
            steer_settings = validate_turn_settings_fields(params)
            if isinstance(params.get("collaborationMode"), Mapping):
                normalize_collaboration_mode(params["collaborationMode"])
        except ValueError as exc:
            msg = str(exc)
            if "remote image urls" in msg.lower():
                raise JsonRpcError(INVALID_REQUEST, msg) from exc
            raise JsonRpcError(INVALID_PARAMS, msg) from exc
        if not steer_text.strip() and not steer_attachments and not steer_skills:
            raise JsonRpcError(INVALID_REQUEST, "input must not be empty")
        if steer_output_schema is not None and (
            active.output_schema is None
            or json.dumps(steer_output_schema, sort_keys=True, ensure_ascii=False)
            != json.dumps(active.output_schema, sort_keys=True, ensure_ascii=False)
        ):
            # codex-rs core/src/session/turn_input.rs:1003-1006 -> turn_processor.rs:1193-1197.
            raise JsonRpcError(INVALID_REQUEST, "active turn uses a different output schema")
        client_msg_id = str(params.get("clientUserMessageId") or "").strip()
        cmd_data: dict[str, Any] = {
            "content": steer_text,
            "attachments": steer_attachments,
            "user_message_id": client_msg_id or f"usr_{uuid.uuid4().hex}",
        }
        retained_steer_input = _retained_text_input(params.get("input"))
        if retained_steer_input is not None:
            cmd_data["input"] = retained_steer_input
        if client_msg_id:
            cmd_data["client_user_message_id"] = client_msg_id
        if steer_skills:
            cmd_data["skills"] = steer_skills
        if steer_additional is not None:
            cmd_data["additional_context"] = steer_additional
        _copy_turn_metadata_update(params, cmd_data)
        cmd = UserCommand(
            type="user_message",
            data=cmd_data,
        )
        enqueued = active.turn_input_queue.enqueue_command(cmd, expected_turn_id=turn_id)
        if enqueued is None:
            raise JsonRpcError(INVALID_PARAMS, f"Turn rejected steer: {tid}/{turn_id}")
        active.steer_queue.append(steer_text)
        if steer_settings:
            active.pending_settings_updates.append(dict(steer_settings))
        return {"turnId": turn_id}

    async def handle_turn_interrupt(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        turn_id = str(params.get("turnId") or "")
        is_startup_interrupt = not turn_id
        turns = self._all_active_turns_for(tid)
        # turn_processor.rs:1475–1523. Validate the target before cancelling
        # any pending dispatch. An empty id still requests a startup interrupt.
        if not is_startup_interrupt:
            targets = [active for active in turns if active.turn_id == turn_id]
            if not targets:
                if turns:
                    raise JsonRpcError(INVALID_REQUEST,
                        f"expected active turn id {turn_id} but found {turns[0].turn_id}")
                if tid not in self._loaded_threads and _session in self._sessions:
                    raise JsonRpcError(INVALID_REQUEST, f"thread not found: {tid}")
                if self._last_terminal_turn_id.get(tid) == turn_id or not turns:
                    raise JsonRpcError(INVALID_REQUEST, "no active turn to interrupt")
            # Race guard (turn_processor.rs:1488-1491): a target still in the
            # lookup snapshot may already have transitioned to terminal.
            if all(
                active.completed_event.is_set()
                or (active.task is not None and active.task.done())
                or self._last_terminal_turn_id.get(tid) == active.turn_id
                for active in targets
            ):
                raise JsonRpcError(INVALID_REQUEST, "no active turn to interrupt")
            turns = targets
        elif not turns and tid not in self._loaded_threads and _session in self._sessions:
            # turn_processor.rs:1473 calls load_thread before checking is_startup_interrupt.
            raise JsonRpcError(INVALID_REQUEST, f"thread not found: {tid}")

        waiter: asyncio.Future[None] | None = None
        if not is_startup_interrupt:
            waiter = asyncio.get_running_loop().create_future()
            self._pending_interrupts.setdefault(tid, []).append((turn_id, waiter))
        self._cancel_post_turn_dispatch(tid)
        try:
            await self._interrupt_active_turns(turns, reason="user_interrupted")
        except Exception as exc:
            if waiter is not None:
                self._remove_pending_interrupt(tid, waiter)
            if isinstance(exc, JsonRpcError):
                raise
            interrupt_target = "startup" if is_startup_interrupt else "turn"
            raise JsonRpcError(INTERNAL_ERROR, f"failed to interrupt {interrupt_target}: {exc}") from exc
        finally:
            if waiter is not None:
                self._remove_pending_interrupt(tid, waiter)
        return {}

    @staticmethod
    async def _interrupt_active_turns(active_turns: list[ActiveTurn], *, reason: str) -> None:
        for active in active_turns:
            if reason == "replaced":
                active.termination_reason = reason
            else:
                active.interrupt_requested = True
            active.accepting_steer = False
            drained = active.turn_input_queue.seal_and_drain_commands()
            if drained:
                seen_drained = {id(item) for item in active.drained_pending_inputs}
                for item in drained:
                    if id(item) not in seen_drained:
                        active.drained_pending_inputs.append(item)
                        seen_drained.add(id(item))
            if active.run_context is not None:
                active.run_context.cancel_reason = reason
            active.cancel_event.set()
            if (
                active.task is not None
                and not active.task.done()
                and not active.interrupt_dispatched
                and not active.finalizing
                # Cancelling before the coroutine starts skips its cleanup.
                and not active.awaiting_runner
            ):
                active.interrupt_dispatched = True
                active.task.cancel()
        # Codex turn_processor.rs:1475-1527 parity: await TurnAborted (turn/completed)
        # completion before acknowledging turn/interrupt.
        for active in active_turns:
            if not active.completed_event.is_set() and active.task is not None and not active.task.done():
                try:
                    await asyncio.wait_for(active.completed_event.wait(), timeout=10.0)
                except asyncio.TimeoutError:
                    pass

    def _thread_persistence_lock(self, thread_id: str) -> asyncio.Lock:
        lock = self._thread_persistence_locks.get(thread_id)
        if lock is None:
            lock = asyncio.Lock()
            self._thread_persistence_locks[thread_id] = lock
        return lock

    def _thread_suspend_lock(self, thread_id: str) -> asyncio.Lock:
        lock = self._thread_suspend_locks.get(thread_id)
        if lock is None:
            lock = asyncio.Lock()
            self._thread_suspend_locks[thread_id] = lock
        return lock

    def _all_active_turns_for(self, thread_id: str) -> list[ActiveTurn]:
        found: list[ActiveTurn] = []
        seen: set[int] = set()
        for (k_tid, _), active in list(self._active_turns.items()):
            if k_tid == thread_id and id(active) not in seen:
                seen.add(id(active))
                found.append(active)
        for active in _THREAD_COORDINATOR.active_turns_for(self._store_id(), thread_id):
            if id(active) not in seen:
                seen.add(id(active))
                found.append(active)
        return found

    async def replace_dynamic_tools(
        self,
        thread_id: str,
        tools: Any,
        *,
        allow_persistent_updates: bool = True,
    ) -> list[dict[str, Any]]:
        """Atomically replace a thread's dynamic tool catalog (persist before publish).

        Matches Codex `Session::replace_dynamic_tools` (`thread_settings.rs:25-57`):
        validates tools, persists under a per-thread lock before publishing to live
        running turns so a write failure never mutates the running catalog, preserves
        in-flight tool calls, and accepts an empty list `[]` to clear all dynamic tools.
        """
        tid = str(thread_id or "").strip()
        if not tid:
            raise ValueError("threadId is required")
        normalized = normalize_dynamic_tools(tools)
        async with self._thread_persistence_lock(tid):
            record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
            if record is None:
                raise LookupError(f"Thread not found: {tid}")
            is_persistent = not bool(getattr(record, "ephemeral", False))
            if is_persistent and not allow_persistent_updates:
                raise PermissionError(
                    "The host has disabled dynamic tool updates for persistent threads."
                )
            updated = await to_thread_cancel_safe(
                self.repository.update_thread_overrides,
                tid,
                app_server_dynamic_tools=normalized,
            )
            if updated is None:
                raise LookupError(f"Thread not found: {tid}")
            for live_active in self._all_active_turns_for(tid):
                if not live_active.finalizing and callable(live_active.apply_dynamic_tools):
                    live_active.apply_dynamic_tools(copy.deepcopy(normalized))
        return normalized

    async def handle_thread_replace_dynamic_tools(
        self,
        params: dict[str, Any],
        _session: JsonRpcSession,
    ) -> dict[str, Any]:
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        if "tools" in params:
            raw_tools = params.get("tools")
        elif "dynamicTools" in params:
            raw_tools = params.get("dynamicTools")
        else:
            raise JsonRpcError(INVALID_PARAMS, "tools (or dynamicTools) is required")
        if raw_tools is None or not isinstance(raw_tools, list):
            raise JsonRpcError(INVALID_PARAMS, "tools must be an array")
        allow_persistent = bool(params.get("allowPersistentUpdates", True))
        try:
            replaced = await self.replace_dynamic_tools(
                tid,
                raw_tools,
                allow_persistent_updates=allow_persistent,
            )
        except LookupError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        except PermissionError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
        except ValueError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        return {"dynamicTools": replaced}

    def cancel_patch_approval(
        self,
        thread_id: str,
        approval_id: str,
        *,
        expected_turn_id: str | None = None,
    ) -> bool:
        """Turn-bound file-change approval cancel (`Op::CancelPatchApproval`).

        Matches Codex `handlers.rs:228-239`: atomically takes the pending patch
        approval only if `(approval_id, expected_turn_id)` matches the currently
        active turn, aborts that exact turn, and resolves the approval waiter with
        `ReviewDecision::Abort`. A stale cancel for an older turn is a safe no-op.
        """
        tid = str(thread_id or "").strip()
        aid = str(approval_id or "").strip()
        exp_tid = str(expected_turn_id).strip() if expected_turn_id is not None else None
        if not tid or not aid:
            return False
        for active in self._all_active_turns_for(tid):
            if exp_tid is not None and active.turn_id != exp_tid:
                continue
            pending = active.pending_patch_approvals.get(aid)
            if pending is None:
                continue
            pending_turn_id, fut, req_task = pending
            if exp_tid is not None and pending_turn_id != exp_tid:
                continue
            active.pending_patch_approvals.pop(aid, None)
            abort_decision = {"action": "reject", "decision": "abort", "abort_turn": True}
            if not fut.done():
                fut.set_result(abort_decision)
            active.termination_reason = active.termination_reason or "cancelled"
            if active.run_context is not None and not str(getattr(active.run_context, "cancel_reason", "") or "").strip():
                active.run_context.cancel_reason = "user_interrupted"
            active.cancel_event.set()
            if req_task is not None and not req_task.done():
                req_task.cancel()
            return True
        return False

    async def handle_cancel_patch_approval(
        self,
        params: dict[str, Any],
        _session: JsonRpcSession,
    ) -> dict[str, Any]:
        tid = str(params.get("threadId") or "").strip()
        aid = str(params.get("id") or params.get("approvalId") or params.get("itemId") or "").strip()
        raw_turn = params.get("turnId")
        exp_turn = str(raw_turn).strip() if raw_turn is not None and str(raw_turn).strip() else None
        if not tid or not aid:
            raise JsonRpcError(INVALID_PARAMS, "threadId and id are required")
        cancelled = self.cancel_patch_approval(tid, aid, expected_turn_id=exp_turn)
        return {"cancelled": cancelled}

    async def interrupt_turn_if_no_pending_input(
        self,
        thread_id: str,
        turn_id: str,
    ) -> bool:
        """Atomically interrupt `turn_id` only if no pending/mailbox input is queued.

        Mirrors Codex `Op::InterruptIfNoPendingInput` (`extension_interruption.rs:62-97`):
        never blocks on joining the cancelled task so in-turn callbacks can await the decision.
        """
        tid = str(thread_id or "").strip()
        target_turn_id = str(turn_id or "").strip()
        if not tid or not target_turn_id:
            return False
        target_active: ActiveTurn | None = None
        for active in self._all_active_turns_for(tid):
            if active.turn_id == target_turn_id:
                target_active = active
                break
        if target_active is None or target_active.finalizing or target_active.completed_event.is_set():
            return False

        def _has_pending_mailbox() -> bool:
            try:
                from backend.agent.runtime import get_agent_runtime

                rt = get_agent_runtime()
                rc = target_active.run_context
                agent_id = (
                    str(getattr(rc, "subagent_id", "") or getattr(rc, "agent_id", "") or "").strip()
                    or "parent"
                )
                return bool(
                    rt.has_pending_agent_input(
                        agent_id=agent_id,
                        conversation_id=tid,
                        trigger_turn_only=False,
                    )
                )
            except Exception:
                return False

        accepted = target_active.turn_input_queue.try_begin_interrupt_if_no_pending(
            target_turn_id,
            has_pending_mailbox=_has_pending_mailbox,
            has_other_pending=lambda: bool(target_active.steer_queue),
        )
        if not accepted:
            return False

        target_active.interrupt_requested = True
        target_active.accepting_steer = False
        target_active.termination_reason = target_active.termination_reason or "cancelled"
        if target_active.run_context is not None and not str(
            getattr(target_active.run_context, "cancel_reason", "") or ""
        ).strip():
            target_active.run_context.cancel_reason = "user_interrupted"
        target_active.cancel_event.set()
        if (
            target_active.task is not None
            and not target_active.task.done()
            and not target_active.interrupt_dispatched
            and not target_active.finalizing
        ):
            target_active.interrupt_dispatched = True
            current_task = asyncio.current_task()
            if target_active.task is current_task:
                asyncio.get_running_loop().call_soon(target_active.task.cancel)
            else:
                target_active.task.cancel()
        return True

    async def handle_turn_interrupt_if_no_pending_input(
        self,
        params: dict[str, Any],
        _session: JsonRpcSession,
    ) -> dict[str, Any]:
        tid = str(params.get("threadId") or "").strip()
        turn_id = str(params.get("turnId") or "").strip()
        if not tid or not turn_id:
            raise JsonRpcError(INVALID_PARAMS, "threadId and turnId are required")
        interrupted = await self.interrupt_turn_if_no_pending_input(tid, turn_id)
        return {"interrupted": interrupted}

    async def suspend_turn_and_shutdown(
        self,
        thread_id: str,
        *,
        session: JsonRpcSession | None = None,
        graceful_timeout: float = 5.0,
    ) -> dict[str, Any]:
        """Gracefully suspend an active root turn without emitting terminal TurnAborted.

        Matches Codex `turn_suspension.rs:13-122`:
        1. Reject non-root subagent threads.
        2. Verify an active Regular task exists (else `notActive` / `unsupportedTask`).
        3. Flush live thread persistence BEFORE cancelling execution (flush failure leaves turn running).
        4. Recheck under per-thread suspension lock.
        5. Suppress terminal outcome, cancel task and wait up to `graceful_timeout`.
        6. Persist unclaimed initial input (`abort_reason=None`) and suspension state under original `turn_id`.
        7. Stop local subagents owned by this root turn/thread.
        8. Second flush + close runtime writers.
        9. Emit `thread/shutdownComplete` and return `{"status": "suspended", "turnId": turn_id}`.
        """
        tid = str(thread_id or "").strip()
        if not tid:
            raise ValueError("threadId is required")
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None:
            raise LookupError(f"Thread not found: {tid}")
        conv_type = str(getattr(record, "conversation_type", "main") or "main").strip().lower()
        thread_src = str(getattr(record, "thread_source", "") or "").strip().lower()
        if conv_type == "subagent" or thread_src == "subagent" or bool(getattr(record, "is_subagent", False)):
            raise PermissionError("turn suspension requires the owning root thread")

        def _pick_active_turn() -> tuple[ActiveTurn | None, str | None]:
            turns = self._all_active_turns_for(tid)
            for candidate in turns:
                if candidate.finalizing or (candidate.task is not None and candidate.task.done()):
                    continue
                if candidate.task_kind != "regular":
                    return None, "unsupportedTask"
                return candidate, None
            claim = conversation_query_guards().active_claim(tid)
            if claim is not None:
                owner_id = str(getattr(claim, "owner_id", "") or "")
                if owner_id and "compact" in owner_id:
                    return None, "unsupportedTask"
            return None, "notActive"

        active, early_status = _pick_active_turn()
        if early_status is not None or active is None:
            return {"status": early_status or "notActive"}

        # Step 1: Pre-cancel flush. A flush failure leaves the running turn untouched.
        if callable(active.flush_persistence):
            await active.flush_persistence()

        # Step 2: Recheck under per-thread suspension lock after flush yield.
        async with self._thread_suspend_lock(tid):
            rechecked, recheck_status = _pick_active_turn()
            if recheck_status is not None or rechecked is None:
                return {"status": recheck_status or "notActive"}
            active = rechecked
            turn_id = active.turn_id
            self._cancel_post_turn_dispatch(tid)

            # Step 3: Suppress terminal outcome and cancel execution gracefully.
            active.suspended = True
            active.suppress_terminal_events = True
            active.accepting_steer = False
            active.termination_reason = "suspended"
            if active.run_context is not None:
                active.run_context.cancel_reason = "turn_suspended"
            active.turn_input_queue.seal_and_drain_commands()
            active.cancel_event.set()
            task = active.task
            if task is not None and not task.done():
                active.interrupt_dispatched = True
                task.cancel()
                try:
                    await asyncio.wait_for(asyncio.shield(task), timeout=max(0.1, float(graceful_timeout)))
                except (asyncio.CancelledError, Exception):
                    pass
                if not task.done():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)

            # Step 4: Stop local subagents owned by this root turn/thread.
            # Recovered turns allocate a fresh runtime `run_id`, so check both
            # `active.run_id` and `turn_id` to handle re-suspension cleanly.
            runtime_obj = (
                getattr(active.run_context, "agent_runtime", None)
                if active.run_context is not None
                else None
            ) or getattr(self, "runtime", None)
            if runtime_obj is not None:
                target_run_ids = tuple(
                    dict.fromkeys(
                        rid for rid in (str(getattr(active, "run_id", "") or "").strip(), turn_id) if rid
                    )
                )
                target_run_id_set = set(target_run_ids)
                suspend_run_fn = getattr(runtime_obj, "suspend_run", None)
                if callable(suspend_run_fn):
                    for target_rid in target_run_ids:
                        try:
                            await to_thread_cancel_safe(suspend_run_fn, target_rid, reason="turn_suspended")
                        except Exception:
                            logger.debug("Runtime suspend_run skipped during turn suspension %s/%s", tid, target_rid, exc_info=True)
                cancel_children_fn = getattr(runtime_obj, "cancel_child_subagent_tasks", None)
                if callable(cancel_children_fn):
                    for target_rid in target_run_ids:
                        try:
                            cancel_children_fn(target_rid, reason="turn_suspended", force=False)
                        except Exception:
                            pass
                subagent_tasks = getattr(runtime_obj, "_subagent_tasks", None)
                subagent_parents = getattr(runtime_obj, "_subagent_parent_run_ids", None)
                close_sub_fn = getattr(runtime_obj, "close_subagent_session", None)
                if isinstance(subagent_tasks, dict) and isinstance(subagent_parents, dict) and callable(close_sub_fn):
                    for sub_id, parent_rid in list(subagent_parents.items()):
                        if parent_rid in target_run_id_set:
                            try:
                                await close_sub_fn(sub_id, reason="turn_suspended")
                            except Exception:
                                pass

            # Step 5: Second flush verification — ensure durable suspension state exists before closing writers.
            verified_rec = await to_thread_cancel_safe(self.repository.get_conversation, tid)
            if verified_rec is None:
                raise RuntimeError(f"Thread disappeared during suspension flush: {tid}")
            snap = copy.deepcopy(dict(getattr(verified_rec, "context_snapshot", None) or {}))
            existing_suspended = snap.get("app_server_suspended_turn")
            if not isinstance(existing_suspended, Mapping) or str(existing_suspended.get("turn_id") or "") != turn_id:
                init_state = dict(active.initial_input_state or {})
                snap["app_server_suspended_turn"] = {
                    "turn_id": turn_id,
                    "root_turn_id": turn_id,
                    "assistant_msg_id": str(init_state.get("assistant_msg_id") or f"ast_{turn_id}"),
                    "cwd": str(init_state.get("cwd") or (active.cwd or "")),
                    "pending_initial_input": {
                        "prompt": str(init_state.get("prompt") or ""),
                        **({"input": copy.deepcopy(init_state["input"])} if "input" in init_state else {}),
                        "attachments": copy.deepcopy(init_state.get("attachments") or []),
                        "selected_skills": copy.deepcopy(init_state.get("selected_skills") or []),
                        "additional_context": copy.deepcopy(init_state.get("additional_context")),
                        "tool_output": copy.deepcopy(init_state.get("tool_output")),
                        "client_user_message_id": str(init_state.get("client_user_message_id") or ""),
                        "responsesapi_client_metadata": copy.deepcopy(init_state.get("responsesapi_client_metadata")),
                        "already_recorded": bool(init_state.get("already_recorded", False)),
                        "transcript_recorded": bool(init_state.get("transcript_recorded", False)),
                    },
                    "params": copy.deepcopy(init_state.get("params") or {}),
                    "suspended_at_ms": int(time.time() * 1000),
                    "abort_reason": None,
                }
                await to_thread_cancel_safe(self.repository.save_context_snapshot, tid, snap)

            # Close runtime writers and release thread ownership.
            self._active_turns.pop((tid, turn_id), None)
            _THREAD_COORDINATOR.unregister_turn(self._store_id(), tid, turn_id)
            await self._close_and_drop_thread_runtime(tid)
            self._loaded_threads.pop(tid, None)
            self._cancel_idle_unload(tid)

            # Step 6: Announce ShutdownComplete only after cleanup & writer closure.
            shutdown_payload = {"threadId": tid, "turnId": turn_id, "reason": "suspended"}
            if session is not None:
                await self._broadcast_notification("thread/shutdownComplete", shutdown_payload, trigger_session=session)
            else:
                await self._broadcast_notification("thread/shutdownComplete", shutdown_payload)
            return {"status": "suspended", "turnId": turn_id}

    async def handle_turn_suspend_and_shutdown(
        self,
        params: dict[str, Any],
        session: JsonRpcSession,
    ) -> dict[str, Any]:
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        try:
            return await self.suspend_turn_and_shutdown(tid, session=session)
        except LookupError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        except PermissionError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
        except Exception as exc:
            raise JsonRpcError(INTERNAL_ERROR, str(exc)) from exc

    async def recover_turn(
        self,
        thread_id: str,
        *,
        params: Mapping[str, Any] | None = None,
        session: JsonRpcSession | None = None,
    ) -> dict[str, Any]:
        """Recover a suspended/unfinished turn on an idle thread (`Op::RecoverTurn`).

        Matches Codex `turn_input.rs:338-366,650-682`: starts recovery only when the
        thread is idle, preserves the original `turn_id` and context continuity without
        duplicating already-recorded user input, and replays unclaimed initial input if
        suspension happened before admission.
        """
        tid = str(thread_id or "").strip()
        if not tid:
            raise ValueError("threadId is required")
        store_id = self._store_id()
        closing = _THREAD_COORDINATOR.closing_operation(store_id, tid)
        if closing is not None:
            return {"status": "notSubmitted", "reason": f"closing:{closing}"}
        if self._all_active_turns_for(tid):
            return {"status": "notSubmitted", "reason": "activeTurn"}
        guards = conversation_query_guards()
        if guards.active_claim(tid) is not None or guards.has_transition(tid):
            return {"status": "notSubmitted", "reason": "activeTurn"}

        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None:
            raise LookupError(f"Thread not found: {tid}")
        if getattr(record, "archived", False):
            raise ValueError(f"Thread is archived: {tid}")

        snap = getattr(record, "context_snapshot", None)
        suspended = (
            copy.deepcopy(dict(snap["app_server_suspended_turn"]))
            if isinstance(snap, Mapping) and isinstance(snap.get("app_server_suspended_turn"), Mapping)
            else None
        )
        if suspended is None:
            # Fallback: detect an unfinished non-terminal in-progress assistant turn from transcript.
            for msg in reversed(getattr(record, "transcript", None) or []):
                if not isinstance(msg, Mapping):
                    continue
                if str(msg.get("role") or "") == "assistant":
                    term_st = str(msg.get("terminal_status") or "").strip().lower()
                    msg_turn_id = str(msg.get("turn_id") or "").strip()
                    if term_st == "in_progress" and msg_turn_id:
                        suspended = {
                            "turn_id": msg_turn_id,
                            "root_turn_id": msg_turn_id,
                            "assistant_msg_id": str(msg.get("id") or f"ast_{msg_turn_id}"),
                            "cwd": str(record.execution_cwd or record.workspace_root or self.default_workspace),
                            "pending_initial_input": {
                                "prompt": "",
                                "attachments": [],
                                "selected_skills": [],
                                "additional_context": None,
                                "tool_output": None,
                                "already_recorded": True,
                                "transcript_recorded": True,
                            },
                            "params": {},
                            "abort_reason": None,
                        }
                    break
        if suspended is None:
            return {"status": "notSubmitted", "reason": "noSuspendedTurn"}

        turn_id = str(suspended.get("turn_id") or "").strip()
        if not turn_id:
            return {"status": "notSubmitted", "reason": "noSuspendedTurn"}
        root_turn_id = str(suspended.get("root_turn_id") or turn_id)

        merged_params: dict[str, Any] = copy.deepcopy(dict(suspended.get("params") or {}))
        if isinstance(params, Mapping):
            for k, v in params.items():
                if k not in {"threadId", "input", "_recovery_turn", "_recovery_state"}:
                    merged_params[k] = copy.deepcopy(v)
        merged_params["threadId"] = tid
        merged_params["_recovery_turn"] = True
        merged_params["_recovery_state"] = suspended

        turn_cwd = Path(
            merged_params.get("cwd")
            or suspended.get("cwd")
            or record.execution_cwd
            or record.workspace_root
            or self.default_workspace
        )
        cancel_event = asyncio.Event()
        active = ActiveTurn(thread_id=tid, turn_id=turn_id, cancel_event=cancel_event, cwd=turn_cwd)
        active.turn_input_queue.begin_turn(turn_id)
        conflict = _THREAD_COORDINATOR.try_register_turn(store_id, tid, active)
        if conflict is not None:
            return {"status": "notSubmitted", "reason": str(conflict)}

        try:
            reason = await self._api_turn_block_reason(tid)
            if reason is not None:
                _THREAD_COORDINATOR.unregister_turn(store_id, tid, turn_id, owner=active)
                return {"status": "notSubmitted", "reason": reason}
            await self._apply_turn_start_settings(merged_params, session)
        except BaseException:
            _THREAD_COORDINATOR.unregister_turn(store_id, tid, turn_id)
            raise

        key = (tid, turn_id)
        self._active_turns[key] = active
        self._loaded_threads.setdefault(tid, 60)
        self._session_end_fired.discard(tid)
        effective_session = session or next(iter(self._thread_subscribers.get(tid) or ()), None)
        if effective_session is None:
            service_ref = self

            class _HeadlessRecoverySession:
                initialized = True
                client_info: dict[str, Any] = {}

                async def notify(self, method: str, payload: dict[str, Any] | None = None) -> None:
                    await service_ref._broadcast_notification(method, payload or {})

                async def send_request(self, _method: str, _payload: dict[str, Any] | None = None, **_kwargs: Any) -> dict[str, Any]:
                    return {"decision": "decline"}

            effective_session = _HeadlessRecoverySession()  # type: ignore[assignment]
        else:
            self._subscribe_thread(tid, effective_session)

        async def _runner() -> None:
            try:
                await run_thread_turn(
                    session=effective_session,
                    service=self,
                    thread_id=tid,
                    turn_id=turn_id,
                    params=merged_params,
                    active_turn=active,
                )
            finally:
                active.completed_event.set()
                self._release_registered_turn(active)
                if (
                    active.termination_reason not in {"deleted", "archived", "cancelled", "suspended"}
                    and not active.cancel_event.is_set()
                    and _THREAD_COORDINATOR.closing_operation(store_id, tid) is None
                ):
                    self._schedule_post_turn_dispatch(tid, session=effective_session)

        active.task = asyncio.create_task(_runner())
        return {
            "status": "started",
            "turnId": turn_id,
            "rootTurnId": root_turn_id,
            "turn": {"id": turn_id, "status": "inProgress", "items": []},
        }

    async def handle_turn_recover(
        self,
        params: dict[str, Any],
        session: JsonRpcSession,
    ) -> dict[str, Any]:
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        try:
            return await self.recover_turn(tid, params=params, session=session)
        except LookupError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc

    async def handle_plugin_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        resolved_cwds = _resolve_cwds_param(params)
        include_hidden = bool(isinstance(params, Mapping) and params.get("includeHidden"))
        surface = "executor" if include_hidden else "ui"

        async def _list_for_cwd(target_cwd: Path | None) -> list[dict[str, Any]]:
            stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=target_cwd)
            return await to_thread_cancel_safe(
                lambda: MarketplaceRegistry(
                    config_stack=stack,
                    workspace_root=target_cwd,
                    include_bundled=True,
                ).list(surface=surface)
            )

        if not resolved_cwds:
            markets = await _list_for_cwd(None)
            return {"marketplaces": markets}

        aggregated: list[dict[str, Any]] = []
        seen_identities: set[tuple[Any, ...]] = set()
        for target_cwd in resolved_cwds:
            for item in await _list_for_cwd(target_cwd):
                identity = _marketplace_identity(item)
                if identity in seen_identities:
                    continue
                seen_identities.add(identity)
                aggregated.append(item)
        return {"marketplaces": aggregated}

    async def handle_plugin_installed(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        resolved_cwds = _resolve_cwds_param(params)
        raw_suggestions = (
            params.get("installSuggestionPluginNames")
            if isinstance(params, Mapping)
            else None
        )
        if raw_suggestions is None:
            suggestion_names: set[str] = set()
        elif isinstance(raw_suggestions, list) and all(isinstance(x, str) for x in raw_suggestions):
            suggestion_names = {x.strip() for x in raw_suggestions if x.strip()}
        else:
            raise JsonRpcError(INVALID_PARAMS, "installSuggestionPluginNames must be an array of strings")

        include_hidden = bool(isinstance(params, Mapping) and params.get("includeHidden"))
        surface = "executor" if include_hidden else "ui"
        from backend.plugins.bundled_policy import filter_plugins_for_surface

        snapshot = await to_thread_cancel_safe(get_plugin_settings)
        installed_plugins = filter_plugins_for_surface(
            list(snapshot.get("plugins") or []),
            surface=surface,
        )
        installed_by_id: dict[str, dict[str, Any]] = {}
        for item in installed_plugins:
            if not isinstance(item, Mapping):
                continue
            item_id = str(item.get("id") or "").strip().casefold()
            if item_id:
                installed_by_id[item_id] = dict(item)

        async def _list_for_cwd(target_cwd: Path | None) -> list[dict[str, Any]]:
            stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=target_cwd)
            return await to_thread_cancel_safe(
                lambda: MarketplaceRegistry(
                    config_stack=stack,
                    workspace_root=target_cwd,
                    include_bundled=True,
                ).list(surface=surface)
            )

        if not resolved_cwds:
            discovered_markets = await _list_for_cwd(None)
        else:
            discovered_markets = []
            seen_identities: set[tuple[Any, ...]] = set()
            for target_cwd in resolved_cwds:
                for item in await _list_for_cwd(target_cwd):
                    identity = _marketplace_identity(item)
                    if identity in seen_identities:
                        continue
                    seen_identities.add(identity)
                    discovered_markets.append(item)

        marketplace_entries: list[dict[str, Any]] = []
        load_errors: list[dict[str, Any]] = []
        covered_installed_ids: set[str] = set()

        for mkt in discovered_markets:
            if not isinstance(mkt, Mapping):
                continue
            mkt_name = str(mkt.get("name") or "").strip()
            mkt_path = str(mkt.get("materialized_path") or "").strip() or None
            if str(mkt.get("status") or "").strip().lower() == "error" and mkt.get("error"):
                load_errors.append({
                    "marketplacePath": mkt_path or mkt_name,
                    "message": str(mkt.get("error") or ""),
                })
                continue
            raw_iface = mkt.get("interface") if isinstance(mkt.get("interface"), Mapping) else {}
            display_name = raw_iface.get("displayName", raw_iface.get("display_name"))
            mkt_interface = {"displayName": display_name} if display_name is not None else (
                {"displayName": None} if raw_iface else None
            )
            matched_summaries: list[dict[str, Any]] = []
            for raw_plugin in mkt.get("plugins") or ():
                if not isinstance(raw_plugin, Mapping):
                    continue
                pname = str(raw_plugin.get("name") or "").strip()
                pid = str(raw_plugin.get("id") or (f"{pname}@{mkt_name}" if pname and mkt_name else pname)).strip()
                inst = installed_by_id.get(pid.casefold())
                if inst is None and pname not in suggestion_names:
                    continue
                if inst is not None:
                    covered_installed_ids.add(pid.casefold())
                matched_summaries.append(
                    _build_plugin_summary_for_rpc(
                        raw_plugin,
                        marketplace_name=mkt_name,
                        installed_record=inst,
                    )
                )
            if matched_summaries:
                marketplace_entries.append({
                    "name": mkt_name,
                    "path": mkt_path,
                    "interface": mkt_interface,
                    "plugins": matched_summaries,
                })

        # Ensure installed plugins whose marketplace is local/unregistered remain visible
        # in `marketplaces` as well as in the legacy flat `plugins` list.
        orphans_by_market: dict[str, list[dict[str, Any]]] = {}
        for item_id_cf, inst in installed_by_id.items():
            if item_id_cf in covered_installed_ids:
                continue
            mkt_name = str(inst.get("marketplace") or "local").strip() or "local"
            orphans_by_market.setdefault(mkt_name, []).append(
                _build_plugin_summary_for_rpc(
                    inst,
                    marketplace_name=mkt_name,
                    installed_record=inst,
                )
            )
        for mkt_name, summaries in orphans_by_market.items():
            marketplace_entries.append({
                "name": mkt_name,
                "path": None,
                "interface": None,
                "plugins": summaries,
            })

        return {
            "marketplaces": marketplace_entries,
            "marketplaceLoadErrors": load_errors,
            "plugins": installed_plugins,
        }

    async def handle_plugin_read(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        if not isinstance(params, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "params must be an object")
        plugin_name = str(params.get("pluginName") or "").strip()
        legacy_pid = str(params.get("pluginId") or params.get("name") or "").strip()
        raw_marketplace_path = params.get("marketplacePath")
        raw_remote_mkt = params.get("remoteMarketplaceName")
        remote_marketplace_name = (
            str(raw_remote_mkt).strip()
            if isinstance(raw_remote_mkt, str) and raw_remote_mkt.strip()
            else None
        )
        if raw_marketplace_path is not None and remote_marketplace_name is not None:
            raise JsonRpcError(
                INVALID_REQUEST,
                "plugin/read requires at most one of marketplacePath or remoteMarketplaceName",
            )
        if raw_marketplace_path is not None and (
            not isinstance(raw_marketplace_path, str) or not raw_marketplace_path.strip()
        ):
            raise JsonRpcError(INVALID_PARAMS, "marketplacePath must be a non-empty string")
        if raw_remote_mkt is not None and remote_marketplace_name is None:
            raise JsonRpcError(INVALID_PARAMS, "remoteMarketplaceName must be a non-empty string")

        query_name = plugin_name or legacy_pid
        if not query_name:
            raise JsonRpcError(INVALID_PARAMS, "pluginName is required")

        manager = PluginManager(workspace_root=self.default_workspace)

        # Path 1: Codex standard `marketplacePath` + `pluginName`
        if isinstance(raw_marketplace_path, str):
            try:
                mkt_root, _manifest_path, mkt_manifest, mkt_plugins = await to_thread_cancel_safe(
                    _load_local_marketplace_at_path,
                    raw_marketplace_path.strip(),
                )
            except (OSError, ValueError) as exc:
                raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
            mkt_name = str(mkt_manifest.get("name") or mkt_root.name).strip()
            matched = next(
                (
                    p
                    for p in mkt_plugins
                    if str(p.get("name") or "").strip().casefold() == query_name.casefold()
                    or str(p.get("id") or "").strip().casefold() == query_name.casefold()
                ),
                None,
            )
            if matched is None:
                raise JsonRpcError(INVALID_PARAMS, f"Plugin not found: {query_name}")
            expected_id = str(matched.get("id") or f"{matched['name']}@{mkt_name}")
            installed_record = await to_thread_cancel_safe(manager.resolve, expected_id, require_enabled=False)
            detail = await to_thread_cancel_safe(
                _build_plugin_detail_for_rpc,
                matched,
                installed_record,
                marketplace_name=mkt_name,
                marketplace_path=str(mkt_root),
            )
            return {"plugin": detail}

        # Path 2: Codex standard `remoteMarketplaceName` + `pluginName`
        if remote_marketplace_name is not None:
            stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=self.default_workspace)
            registry = MarketplaceRegistry(
                config_stack=stack,
                workspace_root=self.default_workspace,
                include_bundled=True,
            )
            mkt_record = await to_thread_cancel_safe(registry.get, remote_marketplace_name)
            if mkt_record is None:
                raise JsonRpcError(INVALID_PARAMS, f"Marketplace not found: {remote_marketplace_name}")
            mkt_name = str(mkt_record.get("name") or remote_marketplace_name).strip()
            mkt_path = str(mkt_record.get("materialized_path") or "").strip() or None
            matched = next(
                (
                    p
                    for p in mkt_record.get("plugins") or ()
                    if isinstance(p, Mapping)
                    and (
                        str(p.get("name") or "").strip().casefold() == query_name.casefold()
                        or str(p.get("id") or "").strip().casefold() == query_name.casefold()
                    )
                ),
                None,
            )
            if matched is None:
                raise JsonRpcError(INVALID_PARAMS, f"Plugin not found: {query_name}")
            expected_id = str(matched.get("id") or f"{matched['name']}@{mkt_name}")
            installed_record = await to_thread_cancel_safe(manager.resolve, expected_id, require_enabled=False)
            detail = await to_thread_cancel_safe(
                _build_plugin_detail_for_rpc,
                matched,
                installed_record,
                marketplace_name=mkt_name,
                marketplace_path=mkt_path,
            )
            return {"plugin": detail}

        # Path 3: Installed plugin lookup (`pluginId`/`name`/`pluginName`)
        installed_record = await to_thread_cancel_safe(manager.resolve, query_name, require_enabled=False)
        if installed_record is not None:
            mkt_name = str(installed_record.get("marketplace") or "local").strip() or "local"
            stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=self.default_workspace)
            registry = MarketplaceRegistry(
                config_stack=stack,
                workspace_root=self.default_workspace,
                include_bundled=True,
            )
            mkt_record = await to_thread_cancel_safe(registry.get, mkt_name)
            mkt_path = str(mkt_record.get("materialized_path") or "").strip() or None if isinstance(mkt_record, Mapping) else None
            detail = await to_thread_cancel_safe(
                _build_plugin_detail_for_rpc,
                installed_record,
                installed_record,
                marketplace_name=mkt_name,
                marketplace_path=mkt_path,
            )
            return {"plugin": detail}

        # Fallback when Codex `pluginName` was passed without marketplace qualifier:
        # search discovered marketplaces for an exact or unambiguous match.
        if plugin_name:
            stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=self.default_workspace)
            registry = MarketplaceRegistry(
                config_stack=stack,
                workspace_root=self.default_workspace,
                include_bundled=True,
            )
            matches: list[tuple[Mapping[str, Any], Mapping[str, Any]]] = []
            for mkt_record in await to_thread_cancel_safe(registry.list):
                if not isinstance(mkt_record, Mapping):
                    continue
                for p in mkt_record.get("plugins") or ():
                    if not isinstance(p, Mapping):
                        continue
                    if (
                        str(p.get("name") or "").strip().casefold() == plugin_name.casefold()
                        or str(p.get("id") or "").strip().casefold() == plugin_name.casefold()
                    ):
                        matches.append((mkt_record, p))
            if len(matches) == 1:
                mkt_record, matched = matches[0]
                mkt_name = str(mkt_record.get("name") or "local").strip() or "local"
                mkt_path = str(mkt_record.get("materialized_path") or "").strip() or None
                detail = await to_thread_cancel_safe(
                    _build_plugin_detail_for_rpc,
                    matched,
                    None,
                    marketplace_name=mkt_name,
                    marketplace_path=mkt_path,
                )
                return {"plugin": detail}

        raise JsonRpcError(INVALID_PARAMS, f"Plugin not found: {query_name}")

    async def handle_plugin_install(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        if not isinstance(params, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "params must be an object")
        plugin_name = str(params.get("pluginName") or params.get("name") or "").strip()
        if not plugin_name:
            raise JsonRpcError(INVALID_PARAMS, "pluginName is required")
        raw_marketplace_path = params.get("marketplacePath")
        raw_remote_mkt = params.get("remoteMarketplaceName")
        remote_marketplace_name = (
            str(raw_remote_mkt).strip()
            if isinstance(raw_remote_mkt, str) and raw_remote_mkt.strip()
            else None
        )
        legacy_marketplace = str(params.get("marketplace") or "").strip() or None
        raw_attempt_id = params.get("installAttemptId")
        install_attempt_id = (
            str(raw_attempt_id).strip()
            if isinstance(raw_attempt_id, str) and raw_attempt_id.strip()
            else None
        )

        if raw_marketplace_path is not None and remote_marketplace_name is not None:
            raise JsonRpcError(
                INVALID_REQUEST,
                "plugin/install requires at most one of marketplacePath or remoteMarketplaceName",
            )
        if raw_marketplace_path is not None and (
            not isinstance(raw_marketplace_path, str) or not raw_marketplace_path.strip()
        ):
            raise JsonRpcError(INVALID_PARAMS, "marketplacePath must be a non-empty string")
        if raw_remote_mkt is not None and remote_marketplace_name is None:
            raise JsonRpcError(INVALID_PARAMS, "remoteMarketplaceName must be a non-empty string")

        from backend import config as backend_config
        from backend.hooks.runtime import run_config_change_hook
        from backend.plugins.materializer import MaterializationError, materialize_source, parse_marketplace_source
        from backend.plugins.policy import PluginSettingsError, _plugin_policy_from_stack

        auth_policy = "ON_INSTALL"
        installed_path: Path | None = None

        if isinstance(raw_marketplace_path, str):
            try:
                mkt_root, _manifest_path, mkt_manifest, mkt_plugins = await to_thread_cancel_safe(
                    _load_local_marketplace_at_path,
                    raw_marketplace_path.strip(),
                )
            except (OSError, ValueError) as exc:
                raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
            mkt_name = str(mkt_manifest.get("name") or mkt_root.name).strip()
            matched = next(
                (
                    p
                    for p in mkt_plugins
                    if str(p.get("name") or "").strip().casefold() == plugin_name.casefold()
                    or str(p.get("id") or "").strip().casefold() == plugin_name.casefold()
                ),
                None,
            )
            if matched is None:
                raise JsonRpcError(
                    INVALID_PARAMS,
                    f"Plugin '{plugin_name}' was not found in marketplace '{mkt_name}'",
                )
            if matched.get("load_error"):
                raise JsonRpcError(INVALID_REQUEST, str(matched["load_error"]))
            auth_policy = _extract_plugin_auth_policy(matched)
            stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=mkt_root)
            try:
                policy = await to_thread_cancel_safe(_plugin_policy_from_stack, stack)
                from backend.plugins.manager import _assert_marketplace_plugin_installable, _current_product
                from backend.services.plugin_settings_service import import_plugin_from_path

                _assert_marketplace_plugin_installable(matched, product=_current_product())
                raw_local = str(matched.get("resolved_path") or matched.get("path") or "").strip()
                if raw_local:
                    source_dir = Path(raw_local).expanduser().resolve()
                else:
                    src = matched.get("source") if isinstance(matched.get("source"), Mapping) else {}
                    parsed_src = parse_marketplace_source(src, base_dir=mkt_root)
                    registry = MarketplaceRegistry(config_stack=stack, workspace_root=mkt_root, include_bundled=True)
                    dest_root = registry._plugin_materialized_root(mkt_name, str(matched["name"]))
                    source_dir = (await to_thread_cancel_safe(materialize_source, parsed_src, dest_root)).path
                result = await import_plugin_from_path(
                    source_dir,
                    marketplace=mkt_name,
                    settings_file=backend_config.SETTINGS_FILE,
                    config_change_hook=run_config_change_hook,
                    _policy=policy,
                    _trusted_marketplace=True,
                    _expected_plugin_id=str(matched.get("id") or f"{matched['name']}@{mkt_name}"),
                    _marketplace_source_descriptor={"source": "directory", "path": str(mkt_root)},
                )
            except PluginSettingsError as exc:
                code = INVALID_PARAMS if exc.status_code in {400, 404} else INVALID_REQUEST
                raise JsonRpcError(code, str(exc), data={"statusCode": exc.status_code}) from exc
            except (MaterializationError, ValueError) as exc:
                raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
            if isinstance(result, Mapping):
                imported_obj = result.get("imported") if isinstance(result.get("imported"), Mapping) else None
                plugin_obj = (
                    imported_obj
                    or (result.get("plugin") if isinstance(result.get("plugin"), Mapping) else None)
                    or next(
                        (
                            item
                            for item in result.get("plugins") or ()
                            if isinstance(item, Mapping)
                            and str(item.get("id") or "").casefold() == f"{matched['name']}@{mkt_name}".casefold()
                        ),
                        None,
                    )
                    or result
                )
                raw_inst_path = str(plugin_obj.get("path") or "").strip()
                installed_path = Path(raw_inst_path) if raw_inst_path else source_dir
        else:
            marketplace = remote_marketplace_name or legacy_marketplace or "openai-api-curated"
            stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=self.default_workspace)
            manager = PluginManager(config_stack=stack, workspace_root=self.default_workspace)
            registry = MarketplaceRegistry(
                config_stack=stack,
                workspace_root=self.default_workspace,
                include_bundled=True,
            )
            try:
                mkt_record = await to_thread_cancel_safe(registry.get, marketplace)
                if isinstance(mkt_record, Mapping):
                    matched_mkt_plugin = next(
                        (
                            p
                            for p in mkt_record.get("plugins") or ()
                            if isinstance(p, Mapping)
                            and (
                                str(p.get("name") or "").strip().casefold() == plugin_name.casefold()
                                or str(p.get("id") or "").strip().casefold() == plugin_name.casefold()
                            )
                        ),
                        None,
                    )
                    if matched_mkt_plugin is not None:
                        auth_policy = _extract_plugin_auth_policy(matched_mkt_plugin)
                result = await manager.install_marketplace_plugin(marketplace, plugin_name)
            except KeyError as exc:
                raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
            except PluginSettingsError as exc:
                code = INVALID_PARAMS if exc.status_code in {400, 404} else INVALID_REQUEST
                raise JsonRpcError(code, str(exc), data={"statusCode": exc.status_code}) from exc
            except (MaterializationError, ValueError) as exc:
                raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
            if isinstance(result, Mapping):
                imported_obj = result.get("imported") if isinstance(result.get("imported"), Mapping) else None
                plugin_obj = (
                    imported_obj
                    or (result.get("plugin") if isinstance(result.get("plugin"), Mapping) else None)
                    or next(
                        (
                            item
                            for item in result.get("plugins") or ()
                            if isinstance(item, Mapping)
                            and (
                                str(item.get("id") or "").casefold() == f"{plugin_name}@{marketplace}".casefold()
                                or str(item.get("name") or "").casefold() == plugin_name.casefold()
                            )
                        ),
                        None,
                    )
                    or result
                )
                raw_inst_path = str(plugin_obj.get("path") or "").strip()
                if raw_inst_path:
                    installed_path = Path(raw_inst_path)

        apps_needing_auth = await to_thread_cancel_safe(
            _collect_plugin_apps_for_rpc,
            installed_path,
            only_needing_auth=True,
        )
        self._invalidate_skills_cache()
        raw_cwd = params.get("cwd")
        cwd = (
            Path(raw_cwd.strip()).expanduser().resolve()
            if isinstance(raw_cwd, str) and raw_cwd.strip()
            else self.default_workspace
        )
        try:
            await self._refresh_and_broadcast_app_list({"cwd": str(cwd)}, trigger_session=_session)
        except Exception:
            pass
        response: dict[str, Any] = {
            "authPolicy": auth_policy,
            "appsNeedingAuth": apps_needing_auth,
            "result": result,
        }
        if install_attempt_id is not None:
            response["installAttemptId"] = install_attempt_id
        return response

    async def handle_plugin_uninstall(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        pid = str(params.get("pluginId") or "").strip()
        if not pid:
            raise JsonRpcError(INVALID_PARAMS, "pluginId is required")
        raw_cwd = params.get("cwd")
        cwd = Path(raw_cwd.strip()).expanduser().resolve() if isinstance(raw_cwd, str) and raw_cwd.strip() else self.default_workspace
        stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=cwd)
        from backend import config as backend_config
        from backend.hooks.runtime import run_config_change_hook
        from backend.plugins.policy import PluginSettingsError

        try:
            result = await remove_plugin(
                pid,
                settings_file=backend_config.SETTINGS_FILE,
                config_change_hook=run_config_change_hook,
                config_stack=stack,
            )
        except PluginSettingsError as exc:
            code = INVALID_PARAMS if exc.status_code in {400, 404} else INVALID_REQUEST
            raise JsonRpcError(code, str(exc), data={"statusCode": exc.status_code}) from exc
        if self._on_plugin_changed is not None:
            runtime_refresh = await _maybe_await(self._on_plugin_changed())
            if isinstance(result, dict) and isinstance(runtime_refresh, dict):
                result["runtime_refresh"] = runtime_refresh
        self._invalidate_skills_cache()
        try:
            await self._refresh_and_broadcast_app_list({"cwd": str(cwd)}, trigger_session=_session)
        except Exception:
            pass
        return result

    async def handle_plugin_skill_read(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        has_remote_keys = any(
            key in params and params.get(key) is not None
            for key in ("remoteMarketplaceName", "remotePluginId", "skillName")
        )
        if has_remote_keys:
            marketplace = str(params.get("remoteMarketplaceName") or "").strip()
            plugin_id = str(params.get("remotePluginId") or "").strip()
            skill_name = str(params.get("skillName") or "").strip()

            stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=self.default_workspace)
            effective = stack.effective_config()
            reqs = getattr(getattr(stack, "requirements", None), "feature_requirements", None)
            flags = load_feature_flags(effective, managed_requirements=reqs or {})
            if not flags.enabled("plugins"):
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"remote plugin skill read is not enabled for marketplace {marketplace}",
                )

            if not _REMOTE_PLUGIN_ID_RE.match(plugin_id):
                raise JsonRpcError(
                    INVALID_REQUEST,
                    "invalid remote plugin id: only ASCII letters, digits, `_`, `-`, and `~` are allowed",
                )
            if not skill_name or "/" in skill_name or "\\" in skill_name or skill_name in {".", ".."}:
                raise JsonRpcError(INVALID_REQUEST, "invalid remote plugin skill name")
            if marketplace not in _REMOTE_PLUGIN_MARKETPLACES:
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"read remote plugin skill details: unknown remote marketplace {marketplace}",
                )

            access_token, account_id = _load_remote_plugin_auth()
            base_url = str(
                effective.get("chatgpt_base_url")
                or os.environ.get("CODEX_CHATGPT_BASE_URL")
                or os.environ.get("MINICODE_CHATGPT_BASE_URL")
                or ""
            ).strip().rstrip("/")
            if not base_url:
                raise JsonRpcError(
                    INVALID_REQUEST,
                    "read remote plugin skill details: chatgpt_base_url is not configured",
                )

            url = f"{base_url}/ps/plugins/{quote(plugin_id, safe='~_-')}/skills/{quote(skill_name, safe='~_-')}"
            headers = {
                "Authorization": f"Bearer {access_token}",
                "OAI-Product-Sku": "codex",
            }
            if account_id:
                headers["chatgpt-account-id"] = account_id

            import httpx

            try:
                async with httpx.AsyncClient(timeout=15.0) as client:
                    resp = await client.get(url, headers=headers)
            except httpx.HTTPError as exc:
                raise JsonRpcError(
                    INTERNAL_ERROR,
                    f"read remote plugin skill details: request failed: {exc}",
                ) from exc

            if resp.status_code == 404:
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"read remote plugin skill details: unexpected status 404 for {plugin_id}/{skill_name}",
                )
            if resp.status_code >= 400:
                code = INVALID_REQUEST if resp.status_code in {401, 403} else INTERNAL_ERROR
                raise JsonRpcError(
                    code,
                    f"read remote plugin skill details: unexpected status {resp.status_code}",
                )
            try:
                data = resp.json()
            except ValueError as exc:
                raise JsonRpcError(
                    INTERNAL_ERROR,
                    f"read remote plugin skill details: decode error: {exc}",
                ) from exc
            if not isinstance(data, Mapping):
                raise JsonRpcError(INTERNAL_ERROR, "read remote plugin skill details: invalid payload")
            if str(data.get("plugin_id") or "") != plugin_id:
                raise JsonRpcError(
                    INTERNAL_ERROR,
                    f"read remote plugin skill details: unexpected plugin id {data.get('plugin_id')!r}",
                )
            if str(data.get("name") or "") != skill_name:
                raise JsonRpcError(
                    INTERNAL_ERROR,
                    f"read remote plugin skill details: unexpected skill name {data.get('name')!r}",
                )
            return {"contents": data.get("skill_md_contents")}

        skill_path = _resolve_fs_path(params.get("path"), self.default_workspace)
        if not skill_path.is_file():
            raise JsonRpcError(INVALID_PARAMS, f"Skill file not found: {skill_path}")
        content = await to_thread_cancel_safe(skill_path.read_text, encoding="utf-8")
        return {"path": str(skill_path), "content": content, "contents": content}

    async def _resolve_apps_snapshot(
        self,
        params: Mapping[str, Any],
        *,
        force_refresh: bool = False,
    ) -> tuple[dict[str, Any], Any, Path]:
        cwd = Path(params.get("cwd") or self.default_workspace)
        raw_tid = str(params.get("threadId") or "").strip()
        if raw_tid:
            record = await to_thread_cancel_safe(self.repository.get_conversation, raw_tid)
            if record is not None:
                rec_cwd = str(getattr(record, "execution_cwd", "") or getattr(record, "workspace_root", "") or "").strip()
                if rec_cwd:
                    cwd = Path(rec_cwd)
        if force_refresh and self.mcp_manager is not None:
            refresh = getattr(self.mcp_manager, "refresh_server_tools", None) or getattr(self.mcp_manager, "refresh_tools", None)
            if callable(refresh):
                try:
                    res = refresh("codex_apps") if "server" in str(inspect.signature(refresh)) else refresh()
                    if inspect.isawaitable(res):
                        await res
                except Exception:
                    logger.debug("Best-effort codex_apps tool refresh skipped", exc_info=True)
        stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=cwd)
        snap = await to_thread_cancel_safe(
            list_apps_runtime_snapshot,
            config_stack=stack,
            mcp_manager=self.mcp_manager,
            workspace_root=cwd,
        )
        return snap, stack, cwd

    @staticmethod
    def _serialize_app_info(item: Mapping[str, Any]) -> dict[str, Any]:
        """Serialize one connector row into Codex v2 camelCase `AppInfo` (`v2/apps.rs:118-143`)."""
        category = item.get("category")
        branding = (
            {
                "category": str(category),
                "developer": None,
                "website": None,
                "privacyPolicy": None,
                "termsOfService": None,
                "isDiscoverableApp": False,
            }
            if isinstance(category, str) and category.strip()
            else None
        )
        plugin_names = [
            str(n) for n in (item.get("plugin_names") or item.get("pluginDisplayNames") or []) if str(n).strip()
        ]
        is_enabled = bool(item.get("enabled", True))
        is_accessible = bool(item.get("callable", False))
        return {
            "id": str(item.get("id") or ""),
            "name": str(item.get("name") or item.get("runtime_name") or item.get("id") or ""),
            "description": item.get("description") if isinstance(item.get("description"), str) else None,
            "logoUrl": item.get("logoUrl") if isinstance(item.get("logoUrl"), str) else None,
            "logoUrlDark": item.get("logoUrlDark") if isinstance(item.get("logoUrlDark"), str) else None,
            "iconAssets": copy.deepcopy(dict(item["iconAssets"])) if isinstance(item.get("iconAssets"), Mapping) else None,
            "iconDarkAssets": copy.deepcopy(dict(item["iconDarkAssets"])) if isinstance(item.get("iconDarkAssets"), Mapping) else None,
            "distributionChannel": item.get("distributionChannel") if isinstance(item.get("distributionChannel"), str) else None,
            "branding": branding,
            "appMetadata": copy.deepcopy(dict(item["appMetadata"])) if isinstance(item.get("appMetadata"), Mapping) else None,
            "labels": copy.deepcopy(dict(item["labels"])) if isinstance(item.get("labels"), Mapping) else None,
            "installUrl": item.get("installUrl") if isinstance(item.get("installUrl"), str) else None,
            "isAccessible": is_accessible,
            "isEnabled": is_enabled,
            "pluginDisplayNames": plugin_names,
        }

    def _serialize_connector_metadata(
        self,
        item: Mapping[str, Any],
        *,
        include_tools: bool,
        config_stack: Any,
    ) -> dict[str, Any]:
        """Serialize one connector row into Codex v2 `ConnectorMetadata` (`v2/apps.rs:207-218`)."""
        cid = str(item.get("id") or "")
        plugin_names = [
            str(n) for n in (item.get("plugin_names") or item.get("pluginDisplayNames") or []) if str(n).strip()
        ]
        tool_summaries: list[dict[str, Any]] | None = None
        if include_tools:
            from backend.plugins.app_connectors import (
                AppToolPolicyEvaluator,
                CODEX_APPS_MCP_SERVER_NAME,
                connector_tool_is_synthetic,
            )

            evaluator = AppToolPolicyEvaluator(config_stack)
            all_tools: list[Any] = []
            if self.mcp_manager is not None and callable(getattr(self.mcp_manager, "get_all_tools", None)):
                all_tools = list((self.mcp_manager.get_all_tools() or {}).get(CODEX_APPS_MCP_SERVER_NAME) or ())
            summaries: list[dict[str, Any]] = []
            for tool in all_tools:
                meta = tool.get("meta") if isinstance(tool, Mapping) else getattr(tool, "meta", None)
                if not isinstance(meta, Mapping) or connector_tool_is_synthetic(meta):
                    continue
                if str(meta.get("connector_id") or "").strip() != cid:
                    continue
                t_name = str(tool.get("name") if isinstance(tool, Mapping) else getattr(tool, "name", "") or "")
                ann = (tool.get("annotations") if isinstance(tool, Mapping) else getattr(tool, "annotations", None)) or {}
                t_title = ann.get("title") if isinstance(ann, Mapping) and isinstance(ann.get("title"), str) else None
                t_desc = str(tool.get("description") if isinstance(tool, Mapping) else getattr(tool, "description", "") or "")
                d_hint = ann.get("destructiveHint") if isinstance(ann, Mapping) and isinstance(ann.get("destructiveHint"), bool) else None
                o_hint = ann.get("openWorldHint") if isinstance(ann, Mapping) and isinstance(ann.get("openWorldHint"), bool) else None
                r_hint = ann.get("readOnlyHint") if isinstance(ann, Mapping) and isinstance(ann.get("readOnlyHint"), bool) else False
                raw_link_id = meta.get("link_id") if "link_id" in meta else meta.get("linkId")
                pol = evaluator.policy(
                    connector_id=cid,
                    tool_name=t_name,
                    destructive_hint=d_hint,
                    open_world_hint=o_hint,
                    tool_title=t_title,
                    link_id=str(raw_link_id).strip() if isinstance(raw_link_id, str) and raw_link_id.strip() else None,
                )
                summaries.append({
                    "name": t_name,
                    "title": t_title,
                    "description": t_desc,
                    "isEnabled": bool(pol.enabled),
                    "disabledReason": None if pol.enabled else "disabled_by_policy",
                    "isReadOnly": bool(r_hint),
                })
            tool_summaries = summaries
        return {
            "id": cid,
            "name": str(item.get("name") or item.get("runtime_name") or cid),
            "description": item.get("description") if isinstance(item.get("description"), str) else None,
            "iconUrl": item.get("iconUrl") if isinstance(item.get("iconUrl"), str) else None,
            "iconUrlDark": item.get("iconUrlDark") if isinstance(item.get("iconUrlDark"), str) else None,
            "distributionChannel": item.get("distributionChannel") if isinstance(item.get("distributionChannel"), str) else None,
            "installUrl": item.get("installUrl") if isinstance(item.get("installUrl"), str) else None,
            "pluginDisplayNames": plugin_names,
            "toolSummaries": tool_summaries,
        }

    async def _broadcast_app_list_updated(
        self,
        serialized_apps: list[dict[str, Any]],
        *,
        trigger_session: JsonRpcSession | None = None,
        force: bool = False,
    ) -> None:
        fingerprint = json.dumps(serialized_apps, sort_keys=True, ensure_ascii=False)
        previous = getattr(self, "_last_app_list_fingerprint", None)
        if not force and previous == fingerprint:
            return
        self._last_app_list_fingerprint = fingerprint
        await self._broadcast_notification(
            "app/list/updated",
            {"data": copy.deepcopy(serialized_apps)},
            trigger_session=trigger_session,
        )

    async def _refresh_and_broadcast_app_list(
        self,
        params: Mapping[str, Any] | None = None,
        *,
        trigger_session: JsonRpcSession | None = None,
        force: bool = True,
    ) -> list[dict[str, Any]]:
        snap, _stack, _cwd = await self._resolve_apps_snapshot(dict(params or {}), force_refresh=True)
        serialized = [self._serialize_app_info(item) for item in snap.get("apps", ())]
        await self._broadcast_app_list_updated(serialized, trigger_session=trigger_session, force=force)
        return serialized

    async def handle_app_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """List available apps/connectors with pagination (`v2/apps.rs::AppsListResponse`)."""
        from .extended_handlers import _paginate_slice, _parse_offset_cursor

        raw_force = params.get("forceRefetch", False)
        if not isinstance(raw_force, bool):
            raise JsonRpcError(INVALID_PARAMS, "forceRefetch must be a boolean")
        start = _parse_offset_cursor(params.get("cursor"))
        raw_limit = params.get("limit")
        if raw_limit is not None and (isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or raw_limit < 0):
            raise JsonRpcError(INVALID_PARAMS, f"Invalid limit: {raw_limit!r}")
        snap, _stack, _cwd = await self._resolve_apps_snapshot(params, force_refresh=raw_force)
        serialized = [self._serialize_app_info(item) for item in snap.get("apps", ())]
        if raw_force or getattr(self, "_last_app_list_fingerprint", None) is not None:
            await self._broadcast_app_list_updated(serialized, trigger_session=_session, force=raw_force)
        else:
            self._last_app_list_fingerprint = json.dumps(serialized, sort_keys=True, ensure_ascii=False)
        if start > len(serialized):
            raise JsonRpcError(INVALID_REQUEST, f"cursor {start} exceeds total apps {len(serialized)}")
        effective_limit = max(1, len(serialized) if raw_limit is None else raw_limit)
        page, next_cursor = _paginate_slice(serialized, start=start, limit=effective_limit)
        return {
            "data": page,
            "nextCursor": next_cursor,
        }

    async def handle_thread_list_forks(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        """List all forked/attached threads originating from `threadId` (`26.1123` `listForks`)."""
        source_id = str(
            params.get("threadId")
            or params.get("forkSourceThreadId")
            or params.get("sourceThreadId")
            or ""
        ).strip()
        if not source_id:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        forwarded = {
            **params,
            "listingScope": "forkSource",
            "forkSourceThreadId": source_id,
            "listForks": True,
        }
        return await self.handle_thread_list(forwarded, session)

    async def handle_app_installed(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Return installed connector runtime snapshot including disabled apps (`v2/apps.rs::AppsInstalledResponse`)."""
        raw_force = params.get("forceRefresh", False)
        if not isinstance(raw_force, bool):
            raise JsonRpcError(INVALID_PARAMS, "forceRefresh must be a boolean")
        snap, _stack, _cwd = await self._resolve_apps_snapshot(params, force_refresh=raw_force)
        if raw_force:
            serialized = [self._serialize_app_info(item) for item in snap.get("apps", ())]
            await self._broadcast_app_list_updated(serialized, trigger_session=_session, force=True)
        installed_apps = [
            {
                "id": str(item.get("id") or ""),
                "runtimeName": (
                    str(item["runtime_name"])
                    if isinstance(item.get("runtime_name"), str) and item["runtime_name"].strip()
                    else (
                        str(item["name"])
                        if isinstance(item.get("name"), str) and item["name"].strip()
                        else None
                    )
                ),
                "enabled": bool(item.get("enabled", True)),
                "callable": bool(item.get("callable", False)),
            }
            for item in snap.get("apps", ())
        ]
        return {"apps": installed_apps}

    async def handle_app_read(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Read batch connector metadata by `appIds[]` (`v2/apps.rs::AppsReadResponse`)."""
        raw_include_tools = params.get("includeTools", False)
        if not isinstance(raw_include_tools, bool):
            raise JsonRpcError(INVALID_PARAMS, "includeTools must be a boolean")

        has_batch = "appIds" in params and params["appIds"] is not None
        if has_batch:
            raw_ids = params["appIds"]
            if not isinstance(raw_ids, list) or any(not isinstance(item, str) or not item.strip() for item in raw_ids):
                raise JsonRpcError(INVALID_PARAMS, "appIds must be an array of non-empty strings")
            if len(raw_ids) > 100:
                raise JsonRpcError(INVALID_PARAMS, "appIds accepts at most 100 app ids")
            requested_ids = list(dict.fromkeys(item.strip() for item in raw_ids))
        else:
            single_id = str(params.get("id") or params.get("appId") or "").strip()
            if not single_id:
                raise JsonRpcError(INVALID_PARAMS, "appIds is required")
            requested_ids = [single_id]

        snap, stack, _cwd = await self._resolve_apps_snapshot(params, force_refresh=False)
        by_id = {str(item.get("id") or ""): item for item in snap.get("apps", ())}
        found: list[dict[str, Any]] = []
        missing: list[str] = []
        for aid in requested_ids:
            row = by_id.get(aid)
            if row is None:
                missing.append(aid)
            else:
                found.append(
                    self._serialize_connector_metadata(
                        row,
                        include_tools=raw_include_tools,
                        config_stack=stack,
                    )
                )
        if not has_batch:
            if not found:
                raise JsonRpcError(INVALID_PARAMS, f"App connector not found: {requested_ids[0]}")
            return {"apps": found, "missingAppIds": [], "app": found[0]}
        return {"apps": found, "missingAppIds": missing}

    @staticmethod
    def _serialize_skill_scope(source_level: str) -> str:
        level = str(source_level or "").strip().lower()
        if level in {"workspace", "repo", "project"}:
            return "repo"
        if level in {"builtin", "system"}:
            return "system"
        if level in {"managed", "admin"}:
            return "admin"
        return "user"

    @classmethod
    def _serialize_skill_metadata(cls, meta: Any, skill_enabled: bool) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "name": meta.name,
            "description": meta.description,
            "path": str(meta.source_path),
            "scope": cls._serialize_skill_scope(getattr(meta, "source_level", "")),
            "enabled": bool(skill_enabled),
            "pluginId": getattr(meta, "plugin_id", None) or None,
        }
        short_desc = str(getattr(meta, "short_description", "") or "").strip()
        if short_desc:
            payload["shortDescription"] = short_desc

        display_name = str(getattr(meta, "display_name", "") or "").strip()
        icon_small = str(getattr(meta, "icon", "") or "").strip()
        icon_large = str(getattr(meta, "icon_large", "") or "").strip()
        brand_color = str(getattr(meta, "brand_color", "") or "").strip()
        default_prompt = str(getattr(meta, "default_prompt", "") or "").strip()
        if any((display_name, short_desc, icon_small, icon_large, brand_color, default_prompt)):
            payload["interface"] = {
                "displayName": display_name or None,
                "shortDescription": short_desc or None,
                "iconSmall": icon_small or None,
                "iconLarge": icon_large or None,
                "iconSmallUrl": None,
                "iconLargeUrl": None,
                "brandColor": brand_color or None,
                "defaultPrompt": default_prompt or None,
            }

        dep_specs = getattr(meta, "mcp_dependency_specs", None)
        if isinstance(dep_specs, list) and dep_specs:
            tools = [
                {
                    "type": "mcp",
                    "value": str(spec.get("value") or "").strip(),
                    "description": spec.get("description") or None,
                    "transport": spec.get("transport") or None,
                    "command": spec.get("command") or None,
                    "url": spec.get("url") or None,
                }
                for spec in dep_specs
                if isinstance(spec, Mapping) and str(spec.get("value") or "").strip()
            ]
            if tools:
                payload["dependencies"] = {"tools": tools}

        return payload

    async def handle_skills_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        target_cwds, force_reload = _parse_skills_list_params(params, self.default_workspace)
        discovery_cache = SkillDiscoveryCache()
        entries: list[dict[str, Any]] = []

        for cwd_text in target_cwds:
            cwd_path = Path(cwd_text).expanduser()
            if not cwd_path.exists() or not cwd_path.is_dir():
                entries.append(
                    {
                        "cwd": cwd_text,
                        "skills": [],
                        "errors": [{"path": cwd_text, "message": f"Workspace directory does not exist: {cwd_text}"}],
                    }
                )
                continue
            try:
                cache_key = os.path.normcase(str(cwd_path.resolve()))
            except OSError:
                cache_key = os.path.normcase(str(cwd_path.absolute()))

            if not force_reload and cache_key in self._skills_list_cache:
                cached = self._skills_list_cache[cache_key]
                entries.append(
                    {
                        "cwd": cwd_text,
                        "skills": copy.deepcopy(cached["skills"]),
                        "errors": copy.deepcopy(cached["errors"]),
                    }
                )
                continue

            try:
                stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=cwd_path)
                loader = SkillLoader(cwd_path)
                loader._config_stack = stack
                if self.runtime_skill_roots is not None:
                    mgr = SkillManager(loader, runtime_roots=self.runtime_skill_roots)
                else:
                    if self._extra_skill_roots:
                        loader.set_extra_roots(tuple(Path(p) for p in self._extra_skill_roots))
                    mgr = SkillManager(loader)
                await to_thread_cancel_safe(mgr.discover, discovery_cache=discovery_cache)
                skills = [
                    self._serialize_skill_metadata(meta, skill_enabled)
                    for meta, skill_enabled in loader.list_settings_metas()
                ]
                errors = loader.discovery_errors
                self._skills_list_cache[cache_key] = {
                    "skills": copy.deepcopy(skills),
                    "errors": copy.deepcopy(errors),
                }
                entries.append({"cwd": cwd_text, "skills": skills, "errors": errors})
            except Exception as exc:
                entries.append(
                    {
                        "cwd": cwd_text,
                        "skills": [],
                        "errors": [{"path": cwd_text, "message": str(exc) or type(exc).__name__}],
                    }
                )

        return {"data": entries}

    async def handle_skills_extra_roots_set(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        validated_roots = _parse_extra_skill_roots_params(params)
        normalized_roots = [
            str(RuntimeSkillRoots._normalize_path(item))
            for item in dict.fromkeys(validated_roots)
        ]
        if self.runtime_skill_roots is None:
            self.runtime_skill_roots = RuntimeSkillRoots(
                lambda: session.notify("skills/changed", {})
            )
            self._owns_skill_roots = True

        previous_roots = list(self._extra_skill_roots)
        self._extra_skill_roots = normalized_roots
        try:
            await self.runtime_skill_roots.set_extra_roots(validated_roots)
        except ValueError as exc:
            self._extra_skill_roots = previous_roots
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        except Exception:
            self._extra_skill_roots = previous_roots
            raise
        if not self._owns_skill_roots:
            await session.notify("skills/changed", {})
        self._invalidate_skills_cache()
        return {}

    async def handle_mcp_status_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        detail, server_filter, start, limit = _parse_mcp_status_list_params(params)
        if self.mcp_manager is None:
            if start > 0:
                raise JsonRpcError(INVALID_REQUEST, f"cursor {start} exceeds total MCP servers 0")
            return {"data": [], "nextCursor": None}

        statuses = await to_thread_cancel_safe(self.mcp_manager.get_all_status) if hasattr(self.mcp_manager, "get_all_status") else []
        tools_by_server = await to_thread_cancel_safe(self.mcp_manager.get_all_tools) if hasattr(self.mcp_manager, "get_all_tools") else {}
        entries_by_name = {
            str(entry["name"]): entry
            for entry in (statuses or [])
            if isinstance(entry, Mapping) and str(entry.get("name") or "").strip()
        }
        server_names = sorted(entries_by_name.keys())
        if server_filter is not None:
            server_names = [name for name in server_names if name == server_filter]
        total = len(server_names)
        if start > total:
            raise JsonRpcError(INVALID_REQUEST, f"cursor {start} exceeds total MCP servers {total}")
        effective_limit = min(limit, total) if limit is not None else total
        end = min(start + effective_limit, total)
        next_cursor = str(end) if end < total else None

        data: list[dict[str, Any]] = []
        for name in server_names[start:end]:
            entry = entries_by_name[name]
            config = self.mcp_manager.get_server_config(name) if hasattr(self.mcp_manager, "get_server_config") else None
            client = self.mcp_manager.get_client(name) if hasattr(self.mcp_manager, "get_client") else None
            raw_tools = tools_by_server.get(name) if isinstance(tools_by_server, Mapping) else None
            serialized_tools: dict[str, Any] = {}
            for tool in (raw_tools or []):
                tool_name = str(_mcp_attr_or_key(tool, "name") or "")
                if tool_name:
                    serialized_tools[tool_name] = _serialize_mcp_tool(tool)
            entry_status = str(entry.get("status") or "").strip().lower()
            entry_error = str(entry.get("error") or "").strip()
            tools_error = entry_error if entry_status == "error" and not serialized_tools and entry_error else None
            raw_server_info = getattr(client, "server_info", None) if client is not None else None
            server_info = dict(raw_server_info) if isinstance(raw_server_info, Mapping) and raw_server_info else None
            plugin_id_raw = entry.get("plugin_id") or (getattr(config, "plugin_id", None) if config is not None else None)
            plugin_id = str(plugin_id_raw).strip() or None if plugin_id_raw is not None else None

            resources_payload: list[dict[str, Any]] = []
            resource_templates_payload: list[dict[str, Any]] = []
            resources_error: str | None = None
            resource_templates_error: str | None = None
            client_caps = getattr(client, "server_capabilities", None) if client is not None else None
            has_resources_cap = (
                bool(getattr(client_caps, "resources", False))
                if client_caps is not None
                else bool(_mcp_attr_or_key(entry.get("capabilities"), "resources", False))
            )
            if detail == "full" and client is not None and has_resources_cap:
                try:
                    listed_resources = await client.list_resources()
                    resources_payload = [
                        {
                            "uri": str(_mcp_attr_or_key(res, "uri") or ""),
                            "name": str(_mcp_attr_or_key(res, "name") or ""),
                            "description": str(_mcp_attr_or_key(res, "description") or ""),
                            "mimeType": str(
                                _mcp_attr_or_key(res, "mime_type")
                                or _mcp_attr_or_key(res, "mimeType")
                                or "text/plain"
                            ),
                        }
                        for res in (listed_resources or [])
                    ]
                except Exception as exc:
                    resources_payload = []
                    resources_error = str(exc) or type(exc).__name__

                try:
                    listed_templates = await client.list_resource_templates()
                    resource_templates_payload = [
                        {
                            "uriTemplate": str(
                                _mcp_attr_or_key(tpl, "uri_template")
                                or _mcp_attr_or_key(tpl, "uriTemplate")
                                or ""
                            ),
                            "name": str(_mcp_attr_or_key(tpl, "name") or ""),
                            "description": str(_mcp_attr_or_key(tpl, "description") or ""),
                            "mimeType": str(
                                _mcp_attr_or_key(tpl, "mime_type")
                                or _mcp_attr_or_key(tpl, "mimeType")
                                or "text/plain"
                            ),
                        }
                        for tpl in (listed_templates or [])
                    ]
                except Exception as exc:
                    if _is_method_not_found_mcp_error(exc):
                        resource_templates_payload = []
                        resource_templates_error = None
                    else:
                        resource_templates_payload = []
                        resource_templates_error = str(exc) or type(exc).__name__

            raw_tool_list_meta = getattr(client, "tool_list_meta", None) if client is not None else None
            tool_list_meta = copy.deepcopy(dict(raw_tool_list_meta)) if isinstance(raw_tool_list_meta, Mapping) else None
            data.append({
                "name": name,
                "runtimeStatus": _map_mcp_runtime_status(entry),
                "pluginId": plugin_id,
                "httpOrigin": _mcp_http_origin(config),
                "serverInfo": server_info,
                "serverCapabilities": _serialize_mcp_capabilities(client, entry),
                "toolListMeta": tool_list_meta,
                "tools": serialized_tools,
                "toolsError": tools_error,
                "resources": resources_payload,
                "resourceTemplates": resource_templates_payload,
                "authStatus": _map_mcp_auth_status(entry.get("auth_status"), config),
            })

        return {"data": data, "nextCursor": next_cursor}

    async def handle_mcp_reload(self, _params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        if self._on_mcp_reload is not None:
            await _maybe_await(self._on_mcp_reload())
        elif self.mcp_manager is not None and hasattr(self.mcp_manager, "reload_config"):
            await self.mcp_manager.reload_config()
        try:
            await self._refresh_and_broadcast_app_list({}, trigger_session=_session, force=True)
        except Exception:
            pass
        return {}

    async def handle_mcp_resource_read(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        # codex-rs mcp_processor.rs:630-709, codex-mcp/src/connection_pool.rs:43
        if not isinstance(params, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "params must be an object")
        server = str(params.get("server") or "").strip()
        uri = str(params.get("uri") or "").strip()
        raw_meta = params.get("_meta")
        if raw_meta is not None and not isinstance(raw_meta, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "_meta must be an object")
        is_codex_apps = server == "codex_apps"
        if isinstance(raw_meta, Mapping):
            for key, value in raw_meta.items():
                key_str = str(key)
                if key_str in {"x-codex-turn-metadata", "threadId", "codex/connectionLease"}:
                    raise JsonRpcError(INVALID_REQUEST, f"reserved resource read metadata key: {key_str}")
                if is_codex_apps and key_str in {"connector_id", "link_id"}:
                    raise JsonRpcError(INVALID_REQUEST, f"reserved resource read metadata key: {key_str}")
                if is_codex_apps and key_str == "_codex_apps" and isinstance(value, Mapping) and "resource_uri" in value and value["resource_uri"] is not None:
                    raise JsonRpcError(INVALID_REQUEST, "reserved resource read metadata key: _codex_apps.resource_uri")
        raw_thread_id = params.get("threadId")
        if raw_thread_id is not None and not isinstance(raw_thread_id, str):
            raise JsonRpcError(INVALID_PARAMS, "threadId must be a string")
        thread_id = raw_thread_id.strip() if isinstance(raw_thread_id, str) and raw_thread_id.strip() else None
        raw_origin_call_id = params.get("originCallId")
        if raw_origin_call_id is not None and not isinstance(raw_origin_call_id, str):
            raise JsonRpcError(INVALID_PARAMS, "originCallId must be a string")
        origin_call_id = raw_origin_call_id if isinstance(raw_origin_call_id, str) else None
        if origin_call_id is None and "target" in params and params.get("target") is not None:
            target = params.get("target")
            if not isinstance(target, Mapping):
                raise JsonRpcError(INVALID_PARAMS, "target must be an object")
            connector_id = target.get("connectorId")
            link_id = target.get("linkId")
            if not isinstance(connector_id, str):
                raise JsonRpcError(INVALID_PARAMS, "target.connectorId must be a string")
            if link_id is not None and not isinstance(link_id, str):
                raise JsonRpcError(INVALID_PARAMS, "target.linkId must be a string or null")
            if (
                not is_codex_apps
                or not connector_id.strip()
                or (isinstance(link_id, str) and (not link_id.strip() or link_id.startswith("synthetic_link::")))
            ):
                raise JsonRpcError(
                    INVALID_REQUEST,
                    "target requires codex_apps, a connectorId, and a real linkId or null",
                )
        if thread_id is None and origin_call_id is not None:
            raise JsonRpcError(INVALID_REQUEST, "originCallId requires threadId")
        if self.mcp_manager is None:
            raise JsonRpcError(METHOD_NOT_FOUND, "MCP manager is not configured")
        client = self.mcp_manager.get_client(server) if hasattr(self.mcp_manager, "get_client") else None
        if client is None:
            raise JsonRpcError(INVALID_PARAMS, f"MCP server is not connected: {server}")
        return {"contents": await client.read_resource(uri)}

    async def handle_mcp_tool_call(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        if self.mcp_manager is None:
            raise JsonRpcError(METHOD_NOT_FOUND, "MCP manager is not configured")
        server = str(params.get("server") or "").strip()
        tool = str(params.get("tool") or "").strip()
        client = self.mcp_manager.get_client(server) if hasattr(self.mcp_manager, "get_client") else None
        if client is None:
            raise JsonRpcError(INVALID_PARAMS, f"MCP server is not connected: {server}")
        raw_arguments = params.get("arguments")
        if raw_arguments is not None and not isinstance(raw_arguments, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "arguments must be an object")
        raw_meta = params.get("_meta")
        if raw_meta is not None and not isinstance(raw_meta, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "_meta must be an object")
        raw_thread_id = params.get("threadId")
        if raw_thread_id is not None and not isinstance(raw_thread_id, str):
            raise JsonRpcError(INVALID_PARAMS, "threadId must be a string")
        thread_id = raw_thread_id.strip() if isinstance(raw_thread_id, str) and raw_thread_id.strip() else None
        if thread_id is not None:
            # codex-rs mcp_processor.rs:787-788: guard direct input on persisted sub-agent threads.
            mcp_record = None
            try:
                mcp_record = await to_thread_cancel_safe(self.repository.get_conversation, thread_id)
            except ValueError:
                mcp_record = None
            if mcp_record is not None:
                self._ensure_direct_input_allowed(thread_id, mcp_record)
        # codex-rs mcp_processor.rs:831-852 injects threadId into _meta when supplied.
        effective_meta: dict[str, Any] | None = None
        if raw_meta is not None:
            effective_meta = dict(raw_meta)
            if thread_id is not None:
                effective_meta["threadId"] = thread_id
        elif thread_id is not None:
            effective_meta = {"threadId": thread_id}
        call_kwargs: dict[str, Any] = {}
        if effective_meta is not None:
            try:
                sig = inspect.signature(client.call_tool)
                if "request_meta" in sig.parameters or any(
                    p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
                ):
                    call_kwargs["request_meta"] = effective_meta
            except (TypeError, ValueError):
                pass
        try:
            raw_result = await client.call_tool(
                tool,
                dict(raw_arguments or {}),
                **call_kwargs,
            )
        except JsonRpcError:
            raise
        except Exception as exc:
            raise JsonRpcError(INTERNAL_ERROR, str(exc)) from exc
        if isinstance(raw_result, Mapping):
            return dict(raw_result)
        is_error = getattr(raw_result, "is_error", None)
        wire_result = getattr(raw_result, "wire_result", None)
        content = getattr(raw_result, "content", None)
        content_list = copy.deepcopy(list(content)) if isinstance(content, list) else []
        if is_error is True and wire_result is None:
            err_msg = ""
            for block in content_list:
                if isinstance(block, Mapping) and block.get("type") == "text" and isinstance(block.get("text"), str):
                    err_msg = block["text"].strip()
                    if err_msg:
                        break
            raise JsonRpcError(INTERNAL_ERROR, err_msg or f"MCP tool call failed: {server}/{tool}")
        response: dict[str, Any] = {"content": content_list}
        structured = getattr(raw_result, "structured_content", None)
        if structured is not None:
            response["structuredContent"] = copy.deepcopy(structured)
        if is_error is not None:
            response["isError"] = bool(is_error)
        meta = getattr(raw_result, "meta", None)
        if meta is not None:
            response["_meta"] = copy.deepcopy(meta)
        return response

    async def handle_fs_read_file(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        path = _resolve_fs_path(params.get("path"), self.default_workspace)
        try:
            raw = await to_thread_cancel_safe(path.read_bytes)
        except OSError as exc:
            raise _map_fs_os_error(exc) from exc
        return {"dataBase64": base64.b64encode(raw).decode("ascii")}

    async def handle_fs_write_file(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        path = _resolve_fs_path(params.get("path"), self.default_workspace)
        data = _decode_strict_base64(params.get("dataBase64"))
        try:
            await to_thread_cancel_safe(path.write_bytes, data)
        except OSError as exc:
            raise _map_fs_os_error(exc) from exc
        return {}

    async def handle_fs_get_metadata(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        path = _resolve_fs_path(params.get("path"), self.default_workspace)

        def _read_metadata() -> dict[str, Any]:
            link_st = os.lstat(path)
            is_symlink = _is_symlink_stat(link_st)
            target_st = os.stat(path) if is_symlink else link_st
            return {
                "isDirectory": stat.S_ISDIR(target_st.st_mode),
                "isFile": stat.S_ISREG(target_st.st_mode),
                "isSymlink": is_symlink,
                "createdAtMs": _stat_created_at_ms(target_st),
                "modifiedAtMs": _stat_modified_at_ms(target_st),
            }

        try:
            return await to_thread_cancel_safe(_read_metadata)
        except OSError as exc:
            raise _map_fs_os_error(exc) from exc

    async def handle_fs_read_directory(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        path = _resolve_fs_path(params.get("path"), self.default_workspace)
        try:
            entries = await to_thread_cancel_safe(lambda: [
                {"fileName": item.name, "isDirectory": item.is_dir(), "isFile": item.is_file()}
                for item in sorted(path.iterdir(), key=lambda p: p.name)
            ])
        except OSError as exc:
            raise _map_fs_os_error(exc) from exc
        return {"entries": entries}

    async def handle_fs_create_directory(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        path = _resolve_fs_path(params.get("path"), self.default_workspace)
        recursive = _parse_optional_bool(params, "recursive", default=True)
        try:
            await to_thread_cancel_safe(path.mkdir, parents=recursive, exist_ok=recursive)
        except OSError as exc:
            raise _map_fs_os_error(exc) from exc
        return {}

    async def handle_fs_create_unique_directory(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Atomically claim a unique directory (Codex 49173 fs/createUniqueDirectory)."""
        target = _resolve_fs_path(params.get("path"), self.default_workspace)
        raw_resolve_through = params.get("resolveSymlinksThrough")
        if raw_resolve_through is not None:
            _resolve_fs_path(raw_resolve_through, self.default_workspace)
        raw_subdirs = params.get("subdirectories")
        sub_list: list[str] = []
        if raw_subdirs is not None:
            if not isinstance(raw_subdirs, list):
                raise JsonRpcError(INVALID_PARAMS, "subdirectories must be a list of relative paths")
            for entry in raw_subdirs:
                if (
                    not isinstance(entry, str)
                    or not entry
                    or "\x00" in entry
                    or os.path.isabs(entry)
                    or entry.startswith(("/", "\\"))
                ):
                    raise JsonRpcError(INVALID_PARAMS, "subdirectories entries must be non-empty relative paths")
                rel = Path(entry)
                if rel.drive or not rel.parts or ".." in rel.parts:
                    raise JsonRpcError(INVALID_PARAMS, "subdirectories entries must not traverse parent directories")
                sub_list.append(entry)

        def _claim() -> dict[str, Any]:
            parent = target.parent
            parent.mkdir(parents=True, exist_ok=True)
            resolved_parent = Path(os.path.realpath(parent)) if raw_resolve_through is not None else parent
            base_dir = resolved_parent / target.name
            claimed: Path | None = None
            candidates: list[Path] = [
                base_dir,
                *(base_dir.parent / f"{base_dir.name}-{idx}" for idx in range(2, 101)),
            ]
            for candidate in candidates:
                try:
                    os.mkdir(candidate, 0o755)
                    claimed = candidate
                    break
                except FileExistsError:
                    continue
            if claimed is None:
                fallback = base_dir.parent / f"{base_dir.name}-{uuid.uuid4()}"
                os.mkdir(fallback, 0o755)
                claimed = fallback
            for sub in sub_list:
                (claimed / sub).mkdir(parents=True, exist_ok=True)
            normalized = os.path.normpath(str(claimed))
            if len(normalized) > 1 and normalized.endswith(os.sep):
                normalized = normalized.rstrip(os.sep)
            return {
                "path": normalized,
                "subdirectoriesCreated": bool(sub_list),
            }

        try:
            return await to_thread_cancel_safe(_claim)
        except OSError as exc:
            raise _map_fs_os_error(exc) from exc

    async def handle_fs_remove(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        path = _resolve_fs_path(params.get("path"), self.default_workspace)
        recursive = _parse_optional_bool(params, "recursive", default=True)
        force = _parse_optional_bool(params, "force", default=True)

        def _remove() -> None:
            try:
                link_st = os.lstat(path)
            except FileNotFoundError:
                if force:
                    return
                raise
            if stat.S_ISDIR(link_st.st_mode) and not _is_symlink_stat(link_st):
                if recursive:
                    shutil.rmtree(path)
                else:
                    os.rmdir(path)
            else:
                remove_file(path)

        try:
            await to_thread_cancel_safe(_remove)
        except OSError as exc:
            raise _map_fs_os_error(exc) from exc
        return {}

    async def handle_fs_watch(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        try:
            return self._fs_watches.watch(params, session)
        except OSError as exc:
            raise _map_fs_os_error(exc) from exc

    async def handle_fs_unwatch(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        await self._fs_watches.unwatch(params, session)
        return {}

    def _resolve_fuzzy_roots(self, raw_roots: Any) -> list[Path]:
        if not isinstance(raw_roots, list) or not raw_roots:
            raise JsonRpcError(INVALID_PARAMS, "roots must be a non-empty list")
        resolved: list[Path] = []
        seen: set[Path] = set()
        for raw_root in raw_roots:
            if not isinstance(raw_root, str) or not raw_root.strip():
                raise JsonRpcError(INVALID_PARAMS, "Each root must be a non-empty string")
            root_path = _resolve_fs_path(raw_root, self.default_workspace).resolve()
            if not root_path.is_dir():
                continue
            if root_path not in seen:
                seen.add(root_path)
                resolved.append(root_path)
        if not resolved:
            raise JsonRpcError(INVALID_PARAMS, "roots must contain at least one existing directory")
        return resolved

    @staticmethod
    def _run_fuzzy_search_across_roots(
        roots: list[Path],
        query: str,
        limit: int = 100,
        cancel_event: threading.Event | None = None,
    ) -> list[dict[str, Any]]:
        from backend.workspace.fuzzy_search import get_global_fuzzy_search

        stripped = query.strip()
        if not stripped or limit <= 0:
            return []

        class _SearchCancelled(Exception):
            pass

        def _check_cancelled() -> None:
            if cancel_event is not None and cancel_event.is_set():
                raise _SearchCancelled()

        collected: list[tuple[float, str, str, dict[str, Any]]] = []
        try:
            for root in roots:
                _check_cancelled()
                engine = get_global_fuzzy_search(root)
                matches = engine.search(
                    stripped,
                    max_results=limit,
                    include_directories=True,
                    check_cancelled=_check_cancelled,
                )
                for match in matches:
                    match_path = Path(match.path)
                    try:
                        rel_posix = match_path.resolve().relative_to(root).as_posix()
                    except ValueError:
                        rel_posix = Path(os.path.relpath(match_path, root)).as_posix()
                    collected.append((
                        -float(match.score),
                        str(root),
                        rel_posix,
                        {
                            "root": str(root),
                            "path": rel_posix,
                            "file_name": match_path.name,
                            "match_type": match.match_type,
                            "score": match.score,
                            "indices": list(match.matched_indices),
                        },
                    ))
        except _SearchCancelled:
            return []
        collected.sort(key=lambda item: (item[0], item[1], item[2]))
        return [item[3] for item in collected[:limit]]

    async def handle_fuzzy_file_search(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        query = params.get("query")
        if not isinstance(query, str):
            raise JsonRpcError(INVALID_PARAMS, "query must be a string")
        roots = self._resolve_fuzzy_roots(params.get("roots"))
        files = await to_thread_cancel_safe(self._run_fuzzy_search_across_roots, roots, query)
        return {"files": files}

    async def handle_fuzzy_file_search_session_start(
        self,
        params: dict[str, Any],
        session: JsonRpcSession,
    ) -> dict[str, Any]:
        session_id = str(params.get("sessionId") or "").strip()
        if not session_id:
            raise JsonRpcError(INVALID_PARAMS, "sessionId is required")
        roots = self._resolve_fuzzy_roots(params.get("roots"))
        fuzzy_key = (id(session), session_id)
        previous = self._fuzzy_sessions.pop(fuzzy_key, None)
        if isinstance(previous, dict):
            prev_cancel = previous.get("cancel")
            if prev_cancel is not None:
                prev_cancel.set()
            prev_warm = previous.get("warm_task")
            if prev_warm is not None and not prev_warm.done():
                prev_warm.cancel()

        cancel_evt = threading.Event()

        def _warm_roots() -> None:
            from backend.workspace.fuzzy_search import get_global_fuzzy_search

            def _check() -> None:
                if cancel_evt.is_set():
                    raise RuntimeError("cancelled")

            for root in roots:
                if cancel_evt.is_set():
                    break
                try:
                    get_global_fuzzy_search(root).warm_cache(check_cancelled=_check)
                except Exception:
                    break

        warm_task = asyncio.create_task(to_thread_cancel_safe(_warm_roots))
        self._spawned_tasks.add(warm_task)
        warm_task.add_done_callback(self._spawned_tasks.discard)
        self._fuzzy_sessions[fuzzy_key] = {
            "roots": roots,
            "cancel": cancel_evt,
            "warm_task": warm_task,
        }
        return {}

    async def handle_fuzzy_file_search_session_update(
        self,
        params: dict[str, Any],
        session: JsonRpcSession,
    ) -> dict[str, Any]:
        session_id = str(params.get("sessionId") or "").strip()
        if not session_id:
            raise JsonRpcError(INVALID_PARAMS, "sessionId is required")
        fuzzy_key = (id(session), session_id)
        entry = self._fuzzy_sessions.get(fuzzy_key)
        if entry is None:
            raise JsonRpcError(INVALID_PARAMS, f"Fuzzy file search session not found: {session_id}")
        query = params.get("query")
        if not isinstance(query, str):
            raise JsonRpcError(INVALID_PARAMS, "query must be a string")
        prev_query_cancel = entry.get("query_cancel")
        if prev_query_cancel is not None:
            prev_query_cancel.set()
        query_cancel = threading.Event()
        entry["query_cancel"] = query_cancel
        roots = entry["roots"]
        files = await to_thread_cancel_safe(
            self._run_fuzzy_search_across_roots,
            roots,
            query,
            100,
            query_cancel,
        )
        if query_cancel.is_set() or fuzzy_key not in self._fuzzy_sessions:
            return {}
        await session.notify(
            "fuzzyFileSearch/sessionUpdated",
            {"sessionId": session_id, "query": query, "files": files},
        )
        await session.notify(
            "fuzzyFileSearch/sessionCompleted",
            {"sessionId": session_id},
        )
        return {}

    async def handle_fuzzy_file_search_session_stop(
        self,
        params: dict[str, Any],
        session: JsonRpcSession,
    ) -> dict[str, Any]:
        session_id = str(params.get("sessionId") or "").strip()
        if not session_id:
            raise JsonRpcError(INVALID_PARAMS, "sessionId is required")
        entry = self._fuzzy_sessions.pop((id(session), session_id), None)
        if isinstance(entry, dict):
            for key in ("cancel", "query_cancel"):
                evt = entry.get(key)
                if evt is not None:
                    evt.set()
            warm_task = entry.get("warm_task")
            if warm_task is not None and not warm_task.done():
                warm_task.cancel()
        return {}

    async def handle_fs_copy(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        src = _resolve_fs_path(params.get("sourcePath"), self.default_workspace)
        dst = _resolve_fs_path(params.get("destinationPath"), self.default_workspace)
        src_resolved = src.resolve()
        dst_resolved = dst.resolve()
        if src_resolved == dst_resolved or (src.is_dir() and dst_resolved.is_relative_to(src_resolved)):
            raise JsonRpcError(INVALID_PARAMS, "Cannot copy a path onto or inside itself")
        if not src.exists():
            raise _map_fs_os_error(FileNotFoundError(errno.ENOENT, "No such file or directory", str(src)))

        def _copy() -> None:
            if src.is_dir():
                shutil.copytree(src, dst, dirs_exist_ok=True)
            else:
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)

        try:
            await to_thread_cancel_safe(_copy)
        except OSError as exc:
            raise _map_fs_os_error(exc) from exc
        return {}

    async def handle_config_requirements_read(
        self,
        params: dict[str, Any],
        _session: JsonRpcSession,
    ) -> dict[str, Any]:
        del params
        from backend.config import get_config_requirements

        payload = await to_thread_cancel_safe(
            lambda: get_config_requirements().to_codex_requirements_payload()
        )
        return {"requirements": payload}

    async def handle_thread_metadata_update(
        self,
        params: dict[str, Any],
        _session: JsonRpcSession,
    ) -> dict[str, Any]:
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")

        # codex-rs protocol/v2/thread.rs:1053-1071: projectId, gitInfo, and
        # daybreakEnabled are all Option<T> (NOT Option<Option<T>>), so omitted
        # and null both deserialize to None and leave the field unchanged.
        raw_pid = params.get("projectId")
        if raw_pid is not None and not isinstance(raw_pid, str):
            raise JsonRpcError(INVALID_PARAMS, "projectId must be a non-empty string or null")
        git_info = params.get("gitInfo")
        if git_info is not None and not isinstance(git_info, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "gitInfo must be an object")
        daybreak = params.get("daybreakEnabled")
        if daybreak is not None and not isinstance(daybreak, bool):
            raise JsonRpcError(INVALID_PARAMS, "daybreakEnabled must be a boolean or null")

        # codex-rs thread_processor.rs:2065-2081: raw !project_id.is_empty() check
        # (no .trim()) runs before empty-update, gitInfo, and thread lookup checks.
        if isinstance(raw_pid, str) and raw_pid != "":
            await self._validate_project_id_exists(raw_pid, not_found_code=INVALID_REQUEST)

        # codex-rs thread_processor.rs:2083-2087.
        if git_info is None and raw_pid is None and daybreak is None:
            raise JsonRpcError(
                INVALID_REQUEST,
                "thread metadata update must include at least one field",
            )

        git_patches: list[tuple[str, str]] = []
        if git_info is not None:
            # codex-rs thread_processor.rs:2092-2119: field validation order is
            # originUrl (including SanitizedGitUrl::try_from), then sha, then branch.
            git_field_map = (
                ("originUrl", "git_origin_url", True),
                ("sha", "git_sha", False),
                ("branch", "git_branch", False),
            )
            if not any(wire_key in git_info for wire_key, _, _ in git_field_map):
                # codex-rs thread_processor.rs:2097: invalid_request (-32600).
                raise JsonRpcError(INVALID_REQUEST, "gitInfo must include at least one field")
            for wire_key, _, _ in git_field_map:
                if wire_key not in git_info:
                    continue
                raw_val = git_info.get(wire_key)
                if raw_val is not None and not isinstance(raw_val, str):
                    raise JsonRpcError(INVALID_PARAMS, f"gitInfo.{wire_key} must be a string or null")
            for wire_key, attr_name, sanitize_url in git_field_map:
                if wire_key not in git_info:
                    continue
                raw_val = git_info.get(wire_key)
                if raw_val is None:
                    git_patches.append((attr_name, ""))
                    continue
                cleaned = raw_val.strip()
                if not cleaned:
                    # codex-rs thread_processor.rs:2212: invalid_request (-32600).
                    raise JsonRpcError(INVALID_REQUEST, f"gitInfo.{wire_key} must not be empty")
                if sanitize_url:
                    try:
                        cleaned = _sanitize_git_origin_url(cleaned)
                    except ValueError:
                        # codex-rs thread_processor.rs:2104-2106: static error without secrets.
                        raise JsonRpcError(
                            INVALID_REQUEST,
                            "gitInfo.originUrl must be a valid Git remote",
                        ) from None
                git_patches.append((attr_name, cleaned))

        # codex-rs thread_processor.rs:2135-2167:
        # - When projectId is updated, thread_store.read_thread runs first; missing
        #   or unpersisted (ephemeral) threads return INVALID_REQUEST "thread not found: <id>".
        # - Otherwise thread_manager.update_thread_metadata checks ephemeral first
        #   and maps ThreadNotFound via core_thread_write_error (thread_processor.rs:6710-6719)
        #   to INVALID_REQUEST "thread not found: <id>".
        has_project_update = raw_pid is not None
        if has_project_update:
            if self.repository.is_live_ephemeral(tid):
                raise JsonRpcError(INVALID_REQUEST, f"thread not found: {tid}")
            record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
            if record is None:
                raise JsonRpcError(INVALID_REQUEST, f"thread not found: {tid}")
        else:
            self._require_thread_persistence(tid, "metadata updates")
            record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
            if record is None:
                raise JsonRpcError(INVALID_REQUEST, f"thread not found: {tid}")

        updated = copy.deepcopy(record)
        for attr_name, value in git_patches:
            setattr(updated, attr_name, value)

        if daybreak is not None:
            if not isinstance(updated.context_snapshot, dict):
                updated.context_snapshot = {}
            updated.context_snapshot["daybreak_enabled"] = daybreak

        project_updated = False
        new_project_id: str | None = None
        if has_project_update:
            # codex-rs thread_processor.rs:2124-2132:
            # "" clears assignment (Some(None)); non-empty string assigns verbatim.
            clean_pid = "" if raw_pid == "" else raw_pid
            if clean_pid != str(getattr(updated, "project_id", "") or ""):
                updated.project_id = clean_pid
                project_updated = True
                new_project_id = clean_pid or None

        self._require_thread_persistence(tid, "metadata updates")
        saved = await to_thread_cancel_safe(self.repository.save_conversation, updated)
        if project_updated:
            await self._broadcast_notification(
                "thread/project/updated",
                {"threadId": tid, "projectId": new_project_id},
                trigger_session=_session,
            )
        return {
            "thread": self._serialize_thread_for_service(
                saved,
                include_turns=False,
                active_turn_ids=self._active_turn_ids_for(tid),
            )
        }

    async def handle_thread_settings_update(
        self,
        params: dict[str, Any],
        session: JsonRpcSession,
    ) -> dict[str, Any]:
        return await self._apply_thread_settings(params, session, source="update")

    async def _apply_turn_start_settings(self, params: dict[str, Any], session: JsonRpcSession | None,
                                         *, steered: bool = False) -> None:
        # Codex 37103d7f turn_processor.rs:666-686,873-884 and
        # session/turn_input.rs:143-205. Exclude start-only options such
        # as serviceTierForTurn, input, outputSchema and response metadata.
        changes = {k: params[k] for k in (
            "disabledPluginIds", "cwd", "runtimeWorkspaceRoots", "environments", "approvalPolicy",
            "approvalsReviewer", "sandboxPolicy", "permissions", "model", "serviceTier", "effort",
            "summary", "collaborationMode", "personality", "modelProvider", "provider", "reasoningEffort",
        ) if k in params and (params[k] is not None or k == "serviceTier")}
        if changes:
            await self._apply_thread_settings({"threadId": params["threadId"], **changes}, session,
                                              source="steer" if steered else "start")

    async def _apply_thread_settings(
        self, params: dict[str, Any], session: JsonRpcSession | None, *, source: str,
    ) -> dict[str, Any]:
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
        # codex-rs turn_processor.rs:981-983.
        self._ensure_direct_input_allowed(tid, record)

        has_sandbox_param = (
            ("sandboxPolicy" in params and params["sandboxPolicy"] is not None)
            or ("sandbox" in params and params["sandbox"] is not None and params["sandbox"] != "")
        )
        try:
            permissions_override = validate_and_normalize_permissions_profile(
                params.get("permissions"),
                has_sandbox_policy=has_sandbox_param,
            )
            environments_override, runtime_ws_roots_override = self._resolve_environment_overrides(params,
                allow_file_uris=source == "update")
            validated_fields = validate_turn_settings_fields(params)
            model_updates = resolve_model_override_params(
                params, cwd=Path(params.get("cwd") or record.execution_cwd or record.workspace_root or self.default_workspace)
            )
            mode, approval_policy, sandbox_mode = resolve_thread_policy(params, existing_record=record)
            sandbox_policy = resolve_thread_sandbox_policy(params, existing_record=record)
            instruction_overrides = resolve_thread_instruction_overrides(params, existing_record=record)
        except ValueError as exc:
            msg = str(exc)
            if "cannot both be set" in msg:
                raise JsonRpcError(INVALID_REQUEST, msg) from exc
            raise JsonRpcError(INVALID_PARAMS, msg) from exc

        updated = copy.deepcopy(record)
        if model_updates:
            updated.model_selection = {**dict(updated.model_selection or {}), **model_updates}
        if mode and str(mode).strip():
            updated.permission_mode = str(mode).strip()
        if not isinstance(updated.context_snapshot, dict):
            updated.context_snapshot = {}

        existing_policy = (
            dict(updated.context_snapshot.get("app_server_policy") or {})
            if isinstance(updated.context_snapshot.get("app_server_policy"), Mapping)
            else {}
        )
        next_policy = {
            **existing_policy,
            "approval_policy": approval_policy,
            "sandbox_mode": sandbox_mode,
            **instruction_overrides,
        }
        if sandbox_policy is not None:
            next_policy["sandbox_policy"] = sandbox_policy
        elif "sandbox" in params and params["sandbox"] is not None and params["sandbox"] != "":
            next_policy.pop("sandbox_policy", None)
        updated.context_snapshot["app_server_policy"] = next_policy

        existing_settings = (
            copy.deepcopy(dict(updated.context_snapshot.get("app_server_settings") or {}))
            if isinstance(updated.context_snapshot.get("app_server_settings"), Mapping)
            else {}
        )
        if "disabledPluginIds" in params and params["disabledPluginIds"] is not None:
            raw_disabled = params["disabledPluginIds"]
            if not isinstance(raw_disabled, list) or not all(
                isinstance(item, str) for item in raw_disabled
            ):
                raise JsonRpcError(INVALID_PARAMS, "disabledPluginIds must be an array of strings")
            existing_settings["disabled_plugin_ids"] = [str(item) for item in raw_disabled]

        if "approvalsReviewer" in params and params["approvalsReviewer"] is not None:
            if not isinstance(params["approvalsReviewer"], str) or not params["approvalsReviewer"].strip():
                raise JsonRpcError(INVALID_PARAMS, "approvalsReviewer must be a non-empty string")
            existing_settings["approvals_reviewer"] = params["approvalsReviewer"].strip()

        if "sandboxPolicy" in params and params["sandboxPolicy"] is not None:
            if not isinstance(params["sandboxPolicy"], Mapping) or not params["sandboxPolicy"].get("type"):
                raise JsonRpcError(INVALID_PARAMS, "sandboxPolicy must be an object with 'type'")
            existing_settings["sandbox_policy"] = copy.deepcopy(dict(params["sandboxPolicy"]))
            existing_settings.pop("active_permission_profile", None)
        elif "sandbox" in params and params["sandbox"] is not None and params["sandbox"] != "":
            existing_settings["sandbox_policy"] = _sandbox_mode_to_policy_wire(sandbox_mode)
            existing_settings.pop("active_permission_profile", None)

        if permissions_override is not None:
            existing_settings["active_permission_profile"] = copy.deepcopy(permissions_override)
        if environments_override is not None:
            existing_settings["environments"] = copy.deepcopy(environments_override)
        elif params.get("cwd") or runtime_ws_roots_override is not None:
            existing_settings.pop("environments", None)
        if params.get("cwd"):
            # Retain the fallback root set independently of explicit selections.
            previous = record.execution_cwd or record.workspace_root or self.default_workspace
            if runtime_ws_roots_override is None and isinstance(existing_settings.get("runtime_workspace_roots"), list):
                runtime_ws_roots_override = list(dict.fromkeys(
                    params["cwd"] if root == str(previous) else root
                    for root in existing_settings["runtime_workspace_roots"]))
        if runtime_ws_roots_override is not None:
            existing_settings["runtime_workspace_roots"] = list(runtime_ws_roots_override)

        if "service_tier" in validated_fields:
            existing_settings["service_tier"] = validated_fields["service_tier"]

        if "summary" in params and params["summary"] is not None:
            if not isinstance(params["summary"], str):
                raise JsonRpcError(INVALID_PARAMS, "summary must be a string")
            existing_settings["summary"] = params["summary"].strip() or None

        if "personality" in params and params["personality"] is not None:
            if not isinstance(params["personality"], str):
                raise JsonRpcError(INVALID_PARAMS, "personality must be a string")
            existing_settings["personality"] = params["personality"].strip() or None

        if "collaborationMode" in params and params["collaborationMode"] is not None:
            raw_collab = params["collaborationMode"]
            if not isinstance(raw_collab, Mapping):
                raise JsonRpcError(INVALID_PARAMS, "collaborationMode must be an object")
            try:
                normalized_collab = normalize_collaboration_mode(
                    raw_collab,
                    selected_model=str((updated.model_selection or {}).get("model") or ""),
                    selected_effort=(updated.model_selection or {}).get("reasoning_effort"),
                )
            except ValueError as exc:
                raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
            existing_settings["collaboration_mode"] = normalized_collab
            raw_mode = normalized_collab["mode"]
            if raw_mode.lower() == "plan":
                updated.agent_mode = "plan"
            elif raw_mode.lower() == "default":
                updated.agent_mode = "build"
        elif "collaboration_mode" in existing_settings and isinstance(existing_settings["collaboration_mode"], Mapping):
            # Keep stored collaborationMode.settings aligned with updated model/effort.
            stored_collab = copy.deepcopy(dict(existing_settings["collaboration_mode"]))
            stored_cs = dict(stored_collab.get("settings") or {})
            if "model" in model_updates:
                stored_cs["model"] = model_updates["model"]
            if "reasoning_effort" in model_updates:
                stored_cs["reasoning_effort"] = model_updates["reasoning_effort"]
            stored_collab["settings"] = stored_cs
            existing_settings["collaboration_mode"] = stored_collab

        updated.context_snapshot["app_server_settings"] = existing_settings

        raw_cwd = params.get("cwd")
        if raw_cwd is not None:
            if not isinstance(raw_cwd, str) or not raw_cwd.strip():
                raise JsonRpcError(INVALID_PARAMS, "cwd must be a non-empty string")
            candidate_cwd = Path(raw_cwd.strip()).expanduser().resolve()
            if not candidate_cwd.is_dir():
                raise JsonRpcError(INVALID_PARAMS, f"cwd directory does not exist: {raw_cwd}")
            updated.execution_cwd = str(candidate_cwd)

        saved = await to_thread_cancel_safe(self.repository.save_conversation, updated)
        effective_cwd = Path(saved.execution_cwd or saved.workspace_root or self.default_workspace)
        cfg = await to_thread_cancel_safe(load_config, cwd=effective_cwd, resolve_credentials=False)
        # Mirror codex-rs/core/src/session/mod.rs:2217-2224:
        # Publish updated configured environment defaults & selections to the
        # thread's independent configured bindings without mutating active-turn
        # attachments so newly spawned subagents with SubagentThreadEnvironments
        # inherit the updated thread configuration immediately.
        await self._publish_thread_configured_environments(
            tid,
            saved,
            update_selections=(environments_override is not None or runtime_ws_roots_override is not None or bool(raw_cwd)),
            cfg=cfg,
            effective_cwd=effective_cwd,
        )
        # bespoke_event_handling.rs:1301-1320 delivers only an effective
        # settings change to the thread's listeners. Both desktop binaries
        # acknowledge explicit updates and accepted steers before notifying.
        options = dict(config=cfg, default_workspace=self.default_workspace, environment_manager=self.environment_manager())
        thread_settings = _build_thread_settings_snapshot(saved, **options)
        owner = self.thread_runtime(self._store_id(), tid)
        previous = owner.last_thread_settings or _build_thread_settings_snapshot(record, **options)
        owner.last_thread_settings = thread_settings
        if previous == thread_settings:
            return {}

        async def emit() -> None:
            await self._notify_thread_subscribers(tid, "thread/settings/updated",
                {"threadId": tid, "threadSettings": thread_settings}, trigger_session=session)

        if source != "start" and hasattr(session, "after_response"):
            session.after_response(emit)
        else:
            await emit()
        return {}

    async def _publish_thread_configured_environments(
        self,
        tid: str,
        saved: Any,
        *,
        update_selections: bool,
        cfg: Any,
        effective_cwd: Path,
    ) -> None:
        """Update live ThreadEnvironments configured bindings without mutating active-turn state."""
        from backend.agent.environment_runtime import thread_environment_defaults
        from backend.agent.environment_selection import TurnEnvironmentSelection
        from backend.permissions.context import PermissionContext

        owners: list[tuple[Any, Any]] = []
        seen_owner_ids: set[int] = set()
        store_id = self._store_id()
        rt = self.thread_runtime(store_id, tid)
        rt_owner = getattr(rt, "thread_environments", None) if rt is not None else None
        if rt_owner is not None and not getattr(rt_owner, "closed", False):
            seen_owner_ids.add(id(rt_owner))
            owners.append((getattr(rt, "environment_lock", None), rt_owner))
        for active in self._all_active_turns_for(tid):
            active_rc = getattr(active, "run_context", None)
            active_owner = getattr(active_rc, "thread_environments", None) if active_rc is not None else None
            if active_owner is not None and not getattr(active_owner, "closed", False) and id(active_owner) not in seen_owner_ids:
                seen_owner_ids.add(id(active_owner))
                owners.append((getattr(active_rc, "environment_lock", None), active_owner))
        if not owners:
            return

        snap = saved.context_snapshot if isinstance(getattr(saved, "context_snapshot", None), Mapping) else {}
        policy_map = snap.get("app_server_policy") if isinstance(snap.get("app_server_policy"), Mapping) else {}
        perm_ctx = PermissionContext(
            mode=str(getattr(saved, "permission_mode", "") or "default"),
            approval_policy=str(policy_map.get("approval_policy") or "on-request"),
            sandbox_mode=str(policy_map.get("sandbox_mode") or "workspace-write"),
            workspace_root=effective_cwd,
        )
        defaults = (
            thread_environment_defaults(perm_ctx, cfg.config_layer_stack)
            if getattr(cfg, "config_layer_stack", None) is not None
            else None
        )
        cwd_uri = effective_cwd.expanduser().resolve().as_uri()
        selections: tuple[TurnEnvironmentSelection, ...] | None = None
        if update_selections:
            stored = snap.get("app_server_settings") or {}
            reqs = thread_environment_requests(self.environment_manager(), cwd_uri, stored)
            selections = tuple(TurnEnvironmentSelection.from_request(req) for req in reqs)

        for lock, owner in owners:
            if lock is not None:
                async with lock:
                    if getattr(owner, "closed", False):
                        continue
                    if defaults is not None and callable(getattr(owner, "set_configured_thread_defaults", None)):
                        await owner.set_configured_thread_defaults(defaults)
                    if selections is not None and callable(getattr(owner, "update_configured_selections", None)):
                        await owner.update_configured_selections(selections)
            else:
                if getattr(owner, "closed", False):
                    continue
                if defaults is not None and callable(getattr(owner, "set_configured_thread_defaults", None)):
                    await owner.set_configured_thread_defaults(defaults)
                if selections is not None and callable(getattr(owner, "update_configured_selections", None)):
                    await owner.update_configured_selections(selections)

    async def _resolve_marketplace_scope(
        self,
        params: Mapping[str, Any],
    ) -> tuple[Path | None, Any]:
        raw_cwd = params.get("cwd") if params.get("cwd") is not None else params.get("workspaceRoot")
        target_cwd: Path | None = None
        if raw_cwd is not None:
            if not isinstance(raw_cwd, str) or not raw_cwd.strip():
                raise JsonRpcError(INVALID_PARAMS, "cwd must be a non-empty string")
            target_cwd = Path(raw_cwd.strip()).expanduser().resolve()
            if not target_cwd.is_dir():
                raise JsonRpcError(INVALID_PARAMS, f"cwd directory does not exist: {raw_cwd}")
        stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=target_cwd)
        try:
            policy = await to_thread_cancel_safe(_plugin_policy_from_stack, stack)
        except PluginSettingsError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        return target_cwd, policy

    async def handle_marketplace_add(
        self,
        params: dict[str, Any],
        _session: JsonRpcSession,
    ) -> dict[str, Any]:
        target_cwd, policy = await self._resolve_marketplace_scope(params)
        raw_source = params.get("source")
        stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=target_cwd)
        registry = MarketplaceRegistry(config_stack=stack, workspace_root=target_cwd, include_bundled=True)

        try:
            if isinstance(raw_source, str):
                source_str = raw_source.strip()
                if not source_str:
                    raise JsonRpcError(INVALID_PARAMS, "source must be a non-empty string or object")
                ref_raw = params.get("refName") if params.get("refName") is not None else params.get("ref")
                ref_name = str(ref_raw).strip() if isinstance(ref_raw, str) and ref_raw.strip() else None
                raw_sparse = params.get("sparsePaths")
                if raw_sparse is not None and (
                    not isinstance(raw_sparse, list)
                    or not all(isinstance(entry, str) and entry.strip() for entry in raw_sparse)
                ):
                    raise JsonRpcError(INVALID_PARAMS, "sparsePaths must be an array of non-empty strings")
                sparse_paths = tuple(entry.strip() for entry in raw_sparse) if raw_sparse else ()
                record, already_added = await to_thread_cancel_safe(
                    lambda: registry.add_source(
                        source_str,
                        ref_name=ref_name,
                        sparse_paths=sparse_paths,
                        policy=policy,
                    )
                )
                return {"marketplace": record, "alreadyAdded": bool(already_added)}

            if isinstance(raw_source, Mapping):
                name = str(
                    params.get("name")
                    or params.get("marketplaceName")
                    or params.get("marketplace")
                    or ""
                ).strip()
                if not name:
                    raise JsonRpcError(INVALID_PARAMS, "name is required when source is an object")
                record = await to_thread_cancel_safe(
                    lambda: registry.add(name, dict(raw_source), policy=policy)
                )
                return {"marketplace": record, "alreadyAdded": False}

            raise JsonRpcError(INVALID_PARAMS, "source is required")
        except JsonRpcError:
            raise
        except (ValueError, MaterializationError, PluginSettingsError) as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc

    async def handle_marketplace_remove(
        self,
        params: dict[str, Any],
        _session: JsonRpcSession,
    ) -> dict[str, Any]:
        target_cwd, policy = await self._resolve_marketplace_scope(params)
        name = str(
            params.get("name")
            or params.get("marketplaceName")
            or params.get("marketplace")
            or ""
        ).strip()
        if not name:
            raise JsonRpcError(INVALID_PARAMS, "name is required")

        stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=target_cwd)
        registry = MarketplaceRegistry(config_stack=stack, workspace_root=target_cwd, include_bundled=True)
        try:
            removed = await to_thread_cancel_safe(lambda: registry.remove(name, policy=policy))
        except (ValueError, MaterializationError, PluginSettingsError) as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        if removed is None:
            raise JsonRpcError(INVALID_PARAMS, f"Marketplace not found: {name}")
        markets = await to_thread_cancel_safe(lambda: registry.list(policy=policy))
        return {"removed": removed, "marketplaces": markets}

    async def _upgrade_installed_plugins_for_marketplaces(
        self,
        marketplace_names: list[str],
        *,
        target_cwd: Path,
        config_stack: Any,
    ) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
        targets = {str(item or "").strip() for item in marketplace_names if str(item or "").strip()}
        if not targets:
            return [], []
        snapshot = await to_thread_cancel_safe(get_plugin_settings)
        installed = list(snapshot.get("plugins") or [])
        manager = PluginManager(workspace_root=target_cwd, config_stack=config_stack)
        upgraded_plugins: list[dict[str, Any]] = []
        failed_plugins: list[dict[str, str]] = []
        seen: set[tuple[str, str]] = set()
        for entry in installed:
            if not isinstance(entry, Mapping):
                continue
            mkt = str(entry.get("marketplace") or "").strip()
            plugin_name = str(entry.get("name") or "").strip()
            plugin_id = str(entry.get("id") or "").strip()
            if not mkt or mkt not in targets or not plugin_name:
                continue
            dedup_key = (mkt, plugin_name)
            if dedup_key in seen:
                continue
            seen.add(dedup_key)
            try:
                result = await manager.install_marketplace_plugin(
                    mkt,
                    plugin_name,
                    overwrite=True,
                    refresh=False,
                )
                imported = result.get("imported") if isinstance(result, Mapping) else {}
                imported_map = imported if isinstance(imported, Mapping) else {}
                mkt_plugin = imported_map.get("marketplace_plugin") if isinstance(imported_map.get("marketplace_plugin"), Mapping) else {}
                version = str(
                    imported_map.get("version")
                    or imported_map.get("installed_version")
                    or mkt_plugin.get("version")
                    or entry.get("version")
                    or ""
                )
                upgraded_plugins.append({
                    "id": str(imported_map.get("id") or plugin_id),
                    "name": str(imported_map.get("name") or plugin_name),
                    "marketplace": mkt,
                    "version": version,
                })
            except (KeyError, ValueError, MaterializationError, PluginSettingsError, OSError) as exc:
                failed_plugins.append({
                    "id": plugin_id,
                    "name": plugin_name,
                    "marketplace": mkt,
                    "error": str(exc),
                })
        if upgraded_plugins and self._on_plugin_changed is not None:
            await _maybe_await(self._on_plugin_changed())
        return upgraded_plugins, failed_plugins

    async def handle_marketplace_upgrade(
        self,
        params: dict[str, Any],
        _session: JsonRpcSession,
    ) -> dict[str, Any]:
        target_cwd, policy = await self._resolve_marketplace_scope(params)
        name = str(
            params.get("name")
            or params.get("marketplaceName")
            or params.get("marketplace")
            or ""
        ).strip()
        upgrade_installed = bool(
            params.get("upgradeInstalled")
            or params.get("upgrade_installed")
            or params.get("upgradePlugins")
            or False
        )
        stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=target_cwd)

        if name:
            registry = MarketplaceRegistry(config_stack=stack, workspace_root=target_cwd, include_bundled=True)
            try:
                refreshed = await to_thread_cancel_safe(lambda: registry.refresh(name, policy=policy))
            except KeyError as exc:
                raise JsonRpcError(INVALID_PARAMS, f"Marketplace not found: {name}") from exc
            except (ValueError, MaterializationError, PluginSettingsError, OSError) as exc:
                raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
            response: dict[str, Any] = {"marketplace": refreshed, "upgraded": [refreshed]}
            if upgrade_installed:
                upgraded_plugins, failed_plugins = await self._upgrade_installed_plugins_for_marketplaces(
                    [name],
                    target_cwd=target_cwd,
                    config_stack=stack,
                )
                response["upgradedPlugins"] = upgraded_plugins
                response["failedPlugins"] = failed_plugins
            return response

        user_registry = MarketplaceRegistry(config_stack=stack, workspace_root=target_cwd, include_bundled=False)
        try:
            configured = await to_thread_cancel_safe(lambda: user_registry.list(policy=policy))
        except (ValueError, MaterializationError, PluginSettingsError) as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc

        upgraded: list[dict[str, Any]] = []
        failed: list[dict[str, str]] = []
        refreshed_names: list[str] = []
        for entry in configured:
            entry_name = str(entry.get("name") or "").strip()
            if not entry_name:
                continue
            try:
                refreshed = await to_thread_cancel_safe(lambda n=entry_name: user_registry.refresh(n, policy=policy))
                upgraded.append(refreshed)
                refreshed_names.append(entry_name)
            except (KeyError, ValueError, MaterializationError, PluginSettingsError, OSError) as exc:
                failed.append({"name": entry_name, "error": str(exc)})
        response = {"upgraded": upgraded, "failed": failed}
        if upgrade_installed:
            upgraded_plugins, failed_plugins = await self._upgrade_installed_plugins_for_marketplaces(
                refreshed_names,
                target_cwd=target_cwd,
                config_stack=stack,
            )
            response["upgradedPlugins"] = upgraded_plugins
            response["failedPlugins"] = failed_plugins
        return response

    @staticmethod
    def _format_user_shell_command_context(
        command: str,
        *,
        exit_code: int,
        duration_seconds: float,
        output: str,
        max_output_bytes: int = 10_000,
    ) -> str:
        """Format `<user_shell_command>` identically to `codex-rs/core/src/context/user_shell_command.rs`."""
        raw_bytes = output.encode("utf-8", errors="replace")
        if len(raw_bytes) > max_output_bytes:
            marker = "\n...[output truncated]...\n"
            keep = max(0, max_output_bytes - len(marker.encode("utf-8")))
            head = raw_bytes[: keep // 2].decode("utf-8", errors="ignore")
            tail = raw_bytes[-(keep - keep // 2) :].decode("utf-8", errors="ignore") if keep > 1 else ""
            truncated_output = f"{head}{marker}{tail}"
        else:
            truncated_output = output
        return (
            "<user_shell_command>\n"
            "<command>\n"
            f"{command}\n"
            "</command>\n"
            "<result>\n"
            f"Exit code: {exit_code}\n"
            f"Duration: {duration_seconds:.4f} seconds\n"
            "Output:\n"
            f"{truncated_output}\n"
            "</result>\n"
            "</user_shell_command>"
        )

    async def handle_thread_shell_command(
        self,
        params: dict[str, Any],
        session: JsonRpcSession,
    ) -> dict[str, Any]:
        """Submit an async, streaming, interruptible local user shell command (`thread/shellCommand`).

        Mirrors `codex-rs/app-server/src/request_processors/thread_processor.rs:2679-2729`
        and `codex-rs/core/src/tasks/user_shell.rs`:
        - Accepts `timeoutMs >= 0` (including `0`, default 3,600,000 ms).
        - Runs standalone (registered in `_active_turns` for `turn/interrupt`) or attaches
          as an auxiliary command to an already-active turn without replacing it.
        - Broadcasts `item/started`, streaming `item/commandExecution/outputDelta`,
          `item/completed`, and standalone `turn/started`/`turn/completed` to all thread subscribers.
        - Persists formatted truncated `<user_shell_command>` into `context_snapshot["history"]`
          (and live `ContextBuilder` when active) so subsequent model turns observe it.
        - Returns `{}` immediately per `ThreadShellCommandResponse`.
        """
        from backend.agent.command_actions import display_shell_command, parse_command_actions
        from backend.runtime_env import default_user_shell, shell_subprocess_env
        from backend.tools.command_support import command_shell_argv

        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")

        raw_cmd = params.get("command")
        if isinstance(raw_cmd, str):
            command = raw_cmd.strip()
        elif isinstance(raw_cmd, list) and raw_cmd and all(isinstance(part, str) and part for part in raw_cmd):
            command = shlex.join(raw_cmd)
        else:
            command = ""
        if isinstance(raw_cmd, str) and not command:
            raise JsonRpcError(INVALID_REQUEST, "command must not be empty")
        if not command:
            raise JsonRpcError(INVALID_PARAMS, "command must be a non-empty string or string array")

        raw_cwd = params.get("cwd")
        if raw_cwd is not None:
            if not isinstance(raw_cwd, str) or not raw_cwd.strip():
                raise JsonRpcError(INVALID_PARAMS, "cwd must be a non-empty string")
            run_cwd = Path(raw_cwd.strip()).expanduser().resolve()
            if not run_cwd.is_dir():
                raise JsonRpcError(INVALID_PARAMS, f"cwd directory does not exist: {raw_cwd}")
        else:
            fallback_cwd = str(record.execution_cwd or record.workspace_root or self.default_workspace or Path.cwd())
            run_cwd = Path(fallback_cwd).expanduser().resolve()
            if not run_cwd.is_dir():
                raise JsonRpcError(INVALID_PARAMS, f"cwd directory does not exist: {fallback_cwd}")

        raw_timeout = params.get("timeoutMs")
        if raw_timeout is None:
            timeout_ms: int = 60 * 60 * 1000  # USER_SHELL_TIMEOUT_MS (1 hour)
        elif isinstance(raw_timeout, bool) or not isinstance(raw_timeout, int) or raw_timeout < 0:
            raise JsonRpcError(
                INVALID_PARAMS,
                f"thread/shellCommand timeoutMs must be non-negative, got {raw_timeout!r}",
            )
        else:
            timeout_ms = raw_timeout

        # codex-rs thread_processor.rs:2704-2705.
        self._ensure_direct_input_allowed(tid, record)

        # core/src/tasks/user_shell.rs uses the host environment's login shell.
        # Its display string is never used to execute the command.
        shell = default_user_shell(native_process=True)
        argv = command_shell_argv(command, shell=shell["path"], login=True, wrap_powershell=False)
        argv[0] = shell["path"]
        command_args = {"command": display_shell_command(argv), "cwd": str(run_cwd)}
        actions = parse_command_actions(command, str(run_cwd), powershell=shell["name"] == "powershell")
        stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=run_cwd)
        child_env = shell_subprocess_env(stack.effective_config().get("shell_environment_policy"))
        child_env.pop("CODEX_PROXY_ACTIVE", None)

        store_id = self._store_id()
        existing_turns = self._all_active_turns_for(tid)
        auxiliary_parent: ActiveTurn | None = existing_turns[0] if existing_turns else None
        standalone = auxiliary_parent is None

        if standalone:
            turn_id = f"turn-{uuid.uuid4().hex[:12]}"
            cancel_event = asyncio.Event()
            active: ActiveTurn | None = ActiveTurn(
                thread_id=tid,
                turn_id=turn_id,
                cancel_event=cancel_event,
                cwd=str(run_cwd),
            )
            active.turn_input_queue.begin_turn(turn_id)
            conflict = _THREAD_COORDINATOR.try_register_turn(store_id, tid, active)
            if conflict is not None:
                # Another turn started racing us — fall back to auxiliary attachment if active,
                # otherwise fail cleanly if thread is closing.
                raced_turns = self._all_active_turns_for(tid)
                if raced_turns:
                    auxiliary_parent = raced_turns[0]
                    standalone = False
                    active = None
                    turn_id = auxiliary_parent.turn_id
                    cancel_event = auxiliary_parent.cancel_event
                else:
                    raise JsonRpcError(INVALID_REQUEST, f"Thread cannot run shell command ({conflict}): {tid}")
            else:
                self._active_turns[(tid, turn_id)] = active
        else:
            active = None
            turn_id = auxiliary_parent.turn_id
            cancel_event = auxiliary_parent.cancel_event

        cmd_item_id = f"cmd-{uuid.uuid4().hex[:12]}"
        max_output_bytes = 1024 * 1024  # codex-rs/utils/pty/src/lib.rs::DEFAULT_OUTPUT_BYTES_CAP

        async def _notify_all(method: str, payload: dict[str, Any]) -> None:
            await self._notify_thread_subscribers(tid, method, payload, trigger_session=session)

        async def _run_user_shell() -> None:
            started_ms = int(time.time() * 1000)
            started_sec = started_ms // 1000
            timed_out = False
            aborted = False
            exit_code = 0
            stdout_chunks: list[bytes] = []
            stderr_chunks: list[bytes] = []
            stdout_bytes_total = 0
            stderr_bytes_total = 0
            proc: asyncio.subprocess.Process | None = None

            def _kill_proc() -> None:
                if proc is None or proc.returncode is not None:
                    return
                if os.name == "posix" and getattr(proc, "pid", None):
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                        return
                    except ProcessLookupError:
                        return
                    except Exception:
                        pass
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass

            try:
                if standalone:
                    await self._notify_thread_status_changed(
                        tid,
                        {"type": "active", "activeFlags": []},
                        trigger_session=session,
                    )
                    await _notify_all("turn/started", {
                        "threadId": tid,
                        "turn": {
                            "id": turn_id,
                            "rootTurnId": turn_id,
                            "items": [],
                            "itemsView": "notLoaded",
                            "status": "inProgress",
                            "error": None,
                            "startedAt": started_sec,
                            "completedAt": None,
                            "durationMs": None,
                        },
                    })

                started_cmd_item = build_v2_tool_item(
                    cmd_item_id,
                    "run_command",
                    command_args,
                    status="inProgress",
                    command_source="userShell",
                    command_actions=actions,
                )
                started_cmd_item["startedAtMs"] = started_ms
                started_cmd_item["completedAtMs"] = None
                if auxiliary_parent is not None:
                    auxiliary_parent.item_started_at_ms.setdefault(cmd_item_id, started_ms)
                await _notify_all("item/started", {
                    "threadId": tid,
                    "turnId": turn_id,
                    "startedAtMs": started_ms,
                    "item": started_cmd_item,
                })

                exec_started_ns = time.monotonic_ns()
                if cancel_event.is_set():
                    aborted = True
                    exit_code = -1
                elif timeout_ms == 0:
                    timed_out = True
                    exit_code = -1
                else:
                    try:
                        proc = await asyncio.create_subprocess_exec(
                            *argv,
                            cwd=str(run_cwd),
                            stdout=asyncio.subprocess.PIPE,
                            stderr=asyncio.subprocess.PIPE,
                            env=child_env,
                            start_new_session=(os.name == "posix"),
                        )
                    except (OSError, ValueError) as exc:
                        exit_code = -1
                        stderr_chunks.append(f"execution error: {exc}".encode("utf-8", errors="replace"))
                if proc is not None:
                    async def _pump_stream(
                        stream: asyncio.StreamReader | None,
                        sink: list[bytes],
                        is_stderr: bool,
                    ) -> None:
                        nonlocal stdout_bytes_total, stderr_bytes_total
                        if stream is None:
                            return
                        while True:
                            chunk = await stream.read(4096)
                            if not chunk:
                                break
                            if is_stderr:
                                if stderr_bytes_total < max_output_bytes:
                                    sink.append(chunk[: max_output_bytes - stderr_bytes_total])
                                stderr_bytes_total += len(chunk)
                            else:
                                if stdout_bytes_total < max_output_bytes:
                                    sink.append(chunk[: max_output_bytes - stdout_bytes_total])
                                stdout_bytes_total += len(chunk)
                            delta_text = chunk.decode("utf-8", errors="replace")
                            if delta_text:
                                try:
                                    await _notify_all("item/commandExecution/outputDelta", {
                                        "threadId": tid,
                                        "turnId": turn_id,
                                        "itemId": cmd_item_id,
                                        "delta": delta_text,
                                    })
                                except Exception:
                                    pass

                    pump_out = asyncio.create_task(_pump_stream(proc.stdout, stdout_chunks, False))
                    pump_err = asyncio.create_task(_pump_stream(proc.stderr, stderr_chunks, True))
                    wait_proc = asyncio.create_task(proc.wait())
                    cancel_wait = asyncio.create_task(cancel_event.wait())
                    timeout_task = asyncio.create_task(asyncio.sleep(timeout_ms / 1000.0))

                    try:
                        done, _ = await asyncio.wait(
                            {wait_proc, cancel_wait, timeout_task},
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                        if cancel_wait in done or cancel_event.is_set():
                            aborted = True
                            exit_code = -1
                            _kill_proc()
                        elif timeout_task in done and wait_proc not in done:
                            timed_out = True
                            exit_code = -1
                            _kill_proc()
                        else:
                            exit_code = proc.returncode if proc.returncode is not None else 0
                    except asyncio.CancelledError:
                        aborted = True
                        exit_code = -1
                        _kill_proc()
                    finally:
                        for helper_task in (cancel_wait, timeout_task):
                            if not helper_task.done():
                                helper_task.cancel()
                        try:
                            await asyncio.wait_for(
                                asyncio.gather(pump_out, pump_err, wait_proc, return_exceptions=True),
                                timeout=2.0,
                            )
                        except asyncio.TimeoutError:
                            for t in (pump_out, pump_err, wait_proc):
                                if not t.done():
                                    t.cancel()
                            await asyncio.gather(pump_out, pump_err, wait_proc, return_exceptions=True)

                completed_ms = int(time.time() * 1000)
                duration_ms = max(0, completed_ms - started_ms)
                elapsed_ns = time.monotonic_ns() - exec_started_ns
                item_ns = 0 if aborted or timed_out or proc is None else elapsed_ns

                # core/src/exec.rs::aggregate_output appends stderr directly.
                # Reserve a third for stdout, then give back unused stderr space.
                stdout = b"".join(stdout_chunks)
                stderr = b"".join(stderr_chunks)
                stderr_take = min(len(stderr), max_output_bytes - min(len(stdout), max_output_bytes // 3))
                combined = stdout[:max_output_bytes - stderr_take] + stderr[:stderr_take]
                aggregated_output = combined.decode("utf-8", errors="replace")
                if aborted:
                    aggregated_output = "command aborted by user"
                elif timed_out:
                    aggregated_output = _shell_timeout_error(
                        stdout.decode("utf-8", errors="replace"), stderr.decode("utf-8", errors="replace"),
                        aggregated_output, elapsed_ns,
                    )

                is_error = aborted or timed_out or exit_code != 0
                completed_item = build_v2_tool_item(
                    cmd_item_id,
                    "run_command",
                    command_args,
                    status="failed" if is_error else "completed",
                    output=aggregated_output,
                    is_error=is_error,
                    exit_code=exit_code,
                    command_source="userShell",
                    command_actions=actions,
                    duration_ms=item_ns // 1_000_000,
                )
                completed_item["startedAtMs"] = started_ms
                completed_item["completedAtMs"] = completed_ms

                shell_context_text = self._format_user_shell_command_context(
                    command,
                    exit_code=exit_code,
                    duration_seconds=item_ns / 1_000_000_000,
                    output=aggregated_output,
                )
                shell_history_entry: dict[str, Any] = {
                    "role": "user",
                    "content": shell_context_text,
                    "content_kind": "shell.user_command",
                    "content_metadata": {"model_item_id": f"msg_{new_uuid7()}"},
                    "timestamp_ms": completed_ms,
                }

                record = {
                    "id": cmd_item_id,
                    "name": "run_command",
                    "args": command_args,
                    "status": completed_item["status"],
                    "commandSource": completed_item["source"],
                    "commandActions": completed_item["commandActions"],
                    "durationMs": completed_item["durationMs"],
                    "summary": aggregated_output,
                    "isError": is_error,
                    "exitCode": exit_code,
                    "startedAtMs": started_ms,
                    "completedAtMs": completed_ms,
                }
                # inject_no_new_turn delivers a response item to the current
                # owner. No new UserInput or user-message lifecycle is created.
                parent = auxiliary_parent
                if (
                    parent is not None and parent.flush_persistence is not None
                    and parent.cancel_event.is_set() and not parent.completed_event.is_set()
                ):
                    parent.tool_calls.append(record)
                    parent.aborted_shell_items.append(shell_history_entry)
                elif (
                    parent is not None and parent.flush_persistence is not None
                    and not parent.finalizing and not parent.cancel_event.is_set()
                    and parent.turn_input_queue.inject_response_item(
                        shell_history_entry, expected_turn_id=parent.run_id or turn_id,
                    )
                ):
                    parent.tool_calls.append(record)
                    if parent.context_builder is not None:
                        await parent.flush_persistence()
                else:
                    if parent is not None and parent.finalizing and parent.task is not None:
                        # A result arriving after admission closed is independent
                        # of the final checkpoint. Do not wait on each other.
                        parent.auxiliary_shell_tasks.discard(asyncio.current_task())
                        await parent.completed_event.wait()
                    async with self._thread_persistence_lock(tid):
                        latest = await to_thread_cancel_safe(self.repository.get_conversation, tid)
                        if latest is not None:
                            updated = copy.deepcopy(latest)
                            transcript = list(getattr(updated, "transcript", None) or [])
                            # The command is the visible item. The separate user
                            # fragment belongs only to the model context below.
                            owner = next((m for m in reversed(transcript) if isinstance(m, dict)
                                and m.get("role") == "assistant" and m.get("turn_id") == turn_id), None)
                            if not standalone and owner is not None:
                                # A late command has no terminal status of its own.
                                # Keep the parent's failure or interruption intact.
                                owner["tool_calls"] = [*_transcript_tool_calls(owner), record]
                                owner["blocks"] = [*(owner.get("blocks") or []), {"type": "tool_call", "record": record}]
                            else:
                                transcript.append({
                                    "id": f"msg-{uuid.uuid4().hex[:12]}",
                                    "role": "assistant",
                                    "content": "",
                                    "turn_id": turn_id,
                                    "timestamp": completed_ms,
                                    "startedAtMs": started_ms,
                                    "completedAtMs": completed_ms,
                                    **({"terminal_status": "interrupted" if aborted else "completed",
                                        "completed_at": completed_ms, "duration_ms": duration_ms} if standalone else {}),
                                    "tool_calls": [record],
                                })
                            updated.transcript = transcript
                            snapshot = copy.deepcopy(dict(getattr(updated, "context_snapshot", None) or {}))
                            history_list = list(snapshot.get("history") or [])
                            history_list.append(shell_history_entry)
                            if standalone and aborted and active.termination_reason != "replaced":
                                from backend.agent.turn_markers import interrupted_turn_history_marker

                                config = await to_thread_cancel_safe(load_config, cwd=run_cwd, resolve_credentials=False)
                                marker = interrupted_turn_history_marker(config)
                                if marker is not None:
                                    history_list.append({**marker, "timestamp_ms": completed_ms,
                                        "content_metadata": {"model_item_id": f"msg_{new_uuid7()}"}})
                            snapshot["history"] = history_list
                            updated.context_snapshot = snapshot
                            await to_thread_cancel_safe(self.repository.save_conversation, updated)

                await _notify_all("item/completed", {
                    "threadId": tid,
                    "turnId": turn_id,
                    "completedAtMs": completed_ms,
                    "contentTokenCount": None,
                    "item": completed_item,
                })
                if standalone:
                    turn_status = "interrupted" if aborted else "completed"
                    await self._notify_thread_status_changed(tid, {"type": "idle"}, trigger_session=session)
                    if active is not None:
                        active.finalizing = True
                        self._release_registered_turn(active)
                    await _notify_all("turn/completed", {
                        "threadId": tid,
                        "turn": {
                            "id": turn_id,
                            "rootTurnId": turn_id,
                            "items": [],
                            "itemsView": "notLoaded",
                            "status": turn_status,
                            "error": None,
                            "startedAt": started_sec,
                            "completedAt": completed_ms // 1000,
                            "durationMs": duration_ms,
                        },
                    })
            finally:
                if standalone and active is not None:
                    active.finalizing = True
                    self._release_registered_turn(active)
                    active.completed_event.set()

        shell_task = asyncio.create_task(_run_user_shell())
        if standalone and active is not None:
            active.task = shell_task
        else:
            auxiliary_parent.auxiliary_shell_tasks.add(shell_task)
            shell_task.add_done_callback(auxiliary_parent.auxiliary_shell_tasks.discard)
            self._spawned_tasks.add(shell_task)
            shell_task.add_done_callback(self._spawned_tasks.discard)

        return {}

    @staticmethod
    def _set_pty_winsize(fd: int, rows: int, cols: int) -> None:
        if fcntl is None or termios is None:
            return
        winsize = struct.pack("HHHH", rows, cols, 0, 0)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)

    @staticmethod
    def _terminate_exec_entry(entry: dict[str, Any]) -> None:
        entry["terminated"] = True
        proc = entry.get("process")
        if proc is not None and proc.returncode is None:
            if os.name == "posix" and getattr(proc, "pid", None):
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                    return
                except (ProcessLookupError, PermissionError, OSError):
                    pass
            try:
                proc.terminate()
            except ProcessLookupError:
                pass
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass

    @staticmethod
    def _close_exec_entry_fds(entry: dict[str, Any]) -> None:
        loop = entry.get("loop")
        master_fd = entry.get("master_fd")
        if isinstance(master_fd, int):
            entry["master_fd"] = None
            if loop is not None:
                try:
                    loop.remove_reader(master_fd)
                except Exception:
                    pass
            try:
                os.close(master_fd)
            except OSError:
                pass
        pty_queue = entry.get("pty_queue")
        if isinstance(pty_queue, asyncio.Queue):
            try:
                pty_queue.put_nowait(None)
            except Exception:
                pass
        slave_fd = entry.get("slave_fd")
        if isinstance(slave_fd, int):
            entry["slave_fd"] = None
            try:
                os.close(slave_fd)
            except OSError:
                pass

    @staticmethod
    def _parse_tty_size(raw_size: Any) -> tuple[int, int]:
        if not isinstance(raw_size, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "size must be an object with positive rows and cols")
        rows = raw_size.get("rows")
        cols = raw_size.get("cols")
        if (
            isinstance(rows, bool) or not isinstance(rows, int) or rows <= 0
            or isinstance(cols, bool) or not isinstance(cols, int) or cols <= 0
        ):
            raise JsonRpcError(INVALID_PARAMS, "size.rows and size.cols must be positive integers")
        return rows, cols

    @staticmethod
    def _merge_process_env(
        raw_env: Any,
        *,
        base_env: Mapping[str, str] | None = None,
        shell_environment_policy: Any = None,
    ) -> dict[str, str]:
        from backend.runtime_env import _scrub_non_inheritable_env, shell_subprocess_env

        if raw_env is not None and not isinstance(raw_env, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "env must be an object mapping strings to string or null")
        if base_env is not None:
            exec_env = dict(base_env)
        elif shell_environment_policy is not None:
            exec_env = shell_subprocess_env(shell_environment_policy, None)
        else:
            exec_env = dict(os.environ)
        if raw_env is not None:
            for k, v in raw_env.items():
                if not isinstance(k, str):
                    raise JsonRpcError(INVALID_PARAMS, "env keys must be strings")
                if v is None:
                    exec_env.pop(k, None)
                elif isinstance(v, str):
                    exec_env[k] = v
                else:
                    raise JsonRpcError(INVALID_PARAMS, f"env[{k}] must be a string or null")
        _scrub_non_inheritable_env(exec_env)
        return exec_env

    @staticmethod
    def _resolve_command_exec_sandbox_policy(
        run_cwd: Path,
        *,
        raw_sandbox_policy: Any,
        raw_permission_profile: Any,
    ) -> tuple[Any, Any]:
        """Compile Codex-parity SandboxPolicy for `command/exec` (never naked by default)."""
        from backend.sandbox.policy import (
            FileSystemAccessMode,
            FileSystemPath,
            FileSystemSandboxEntry,
            SandboxEnforcement,
            _absolute_path,
            sandbox_policy_from_config_snapshot,
        )
        from backend.security.sensitive_files import application_state_roots

        stack = load_config_layer_stack(cwd=run_cwd)
        effective_config = stack.effective_config()
        policy_config = stack.policy_config() or {}
        requirements = stack.requirements
        allowed_modes = requirements.value_for("allowed_sandbox_modes", ())
        if not isinstance(allowed_modes, list):
            allowed_modes = ()

        effective_sandbox = (
            dict(effective_config.get("sandbox"))
            if isinstance(effective_config.get("sandbox"), Mapping)
            else {}
        )
        effective_permissions = (
            dict(effective_config.get("permissions"))
            if isinstance(effective_config.get("permissions"), Mapping)
            else {}
        )
        effective_workspace_write = (
            dict(effective_config.get("sandbox_workspace_write"))
            if isinstance(effective_config.get("sandbox_workspace_write"), Mapping)
            else {}
        )
        managed_sandbox = (
            dict(policy_config.get("sandbox"))
            if isinstance(policy_config.get("sandbox"), Mapping)
            else {}
        )
        managed_permissions = (
            dict(policy_config.get("permissions"))
            if isinstance(policy_config.get("permissions"), Mapping)
            else {}
        )
        managed_sandbox_snapshot = dict(managed_sandbox)
        for key, value in requirements.sandbox_settings.items():
            if isinstance(value, Mapping) and isinstance(managed_sandbox_snapshot.get(key), Mapping):
                managed_sandbox_snapshot[key] = {
                    **dict(managed_sandbox_snapshot[key]),
                    **dict(value),
                }
            else:
                managed_sandbox_snapshot[key] = value

        read_only_network_access = False
        resolved_sandbox_mode = str(effective_config.get("sandbox_mode") or "workspace-write").strip().lower()
        if resolved_sandbox_mode not in {"read-only", "workspace-write", "danger-full-access", "external-sandbox"}:
            resolved_sandbox_mode = "workspace-write"

        if raw_permission_profile is not None:
            if not isinstance(raw_permission_profile, str) or not raw_permission_profile.strip():
                raise JsonRpcError(INVALID_REQUEST, "invalid permission profile: must be a non-empty string")
            profile_id = raw_permission_profile.strip()
            allowed_profiles = requirements.value_for("allowed_permission_profiles")
            if isinstance(allowed_profiles, list) and profile_id not in allowed_profiles:
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"invalid permission profile: Configured value for `permission_profile` is disallowed ({profile_id})",
                )
            disallowed_profiles = requirements.value_for("disallowed_permission_profiles")
            if isinstance(disallowed_profiles, list) and profile_id in disallowed_profiles:
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"invalid permission profile: Configured value for `permission_profile` is disallowed ({profile_id})",
                )
            builtin_profiles = {
                "plan": "read-only",
                "read-only": "read-only",
                "read_only": "read-only",
                "confirm": "workspace-write",
                "auto_edit": "workspace-write",
                "auto-edit": "workspace-write",
                "workspace-write": "workspace-write",
                "workspace_write": "workspace-write",
                "bypass": "danger-full-access",
                "danger-full-access": "danger-full-access",
                "danger_full_access": "danger-full-access",
            }
            from backend.permissions.profiles import (
                PermissionProfileResolutionError,
                apply_network_toml_mitm,
                extract_named_permission_profiles,
                resolve_permission_profile_toml,
            )

            named_profile: Mapping[str, Any] | None = None
            from_managed = False
            managed_profiles = extract_named_permission_profiles(managed_permissions)
            effective_profiles = extract_named_permission_profiles(effective_permissions)
            if profile_id in managed_profiles:
                try:
                    named_profile = resolve_permission_profile_toml(
                        {**effective_profiles, **managed_profiles},
                        profile_id,
                    )
                except PermissionProfileResolutionError as exc:
                    raise JsonRpcError(INVALID_REQUEST, f"invalid permission profile: {exc}") from exc
                from_managed = True
            elif profile_id in effective_profiles:
                try:
                    named_profile = resolve_permission_profile_toml(effective_profiles, profile_id)
                except PermissionProfileResolutionError as exc:
                    raise JsonRpcError(INVALID_REQUEST, f"invalid permission profile: {exc}") from exc
                from_managed = False
            if named_profile is not None:
                if requirements.allow_managed_permission_rules_only is True and not from_managed:
                    raise JsonRpcError(
                        INVALID_REQUEST,
                        f"invalid permission profile: Configured value for `permission_profile` is disallowed ({profile_id})",
                    )
                prof_mode = str(named_profile.get("sandbox_mode") or named_profile.get("sandboxMode") or "").strip().lower()
                if prof_mode:
                    try:
                        resolved_sandbox_mode, _ = normalize_sandbox_policy(prof_mode)
                    except ValueError as exc:
                        raise JsonRpcError(INVALID_REQUEST, f"invalid permission profile: {exc}") from exc
                elif str(named_profile.get("mode") or "").strip().lower() in builtin_profiles:
                    resolved_sandbox_mode = builtin_profiles[str(named_profile["mode"]).strip().lower()]
                if isinstance(named_profile.get("filesystem"), Mapping):
                    effective_sandbox["filesystem"] = copy.deepcopy(dict(named_profile["filesystem"]))
                    effective_sandbox["enabled"] = True
                if isinstance(named_profile.get("network"), Mapping):
                    try:
                        effective_permissions["network"] = apply_network_toml_mitm(named_profile["network"])
                    except PermissionProfileResolutionError as exc:
                        raise JsonRpcError(INVALID_REQUEST, f"invalid permission profile: {exc}") from exc
                    effective_sandbox["enabled"] = True
            elif profile_id.lower() in builtin_profiles:
                resolved_sandbox_mode = builtin_profiles[profile_id.lower()]
            else:
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"invalid permission profile: unknown permission profile '{profile_id}'",
                )
            if allowed_modes and resolved_sandbox_mode not in allowed_modes:
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"invalid permission profile: Configured value for `permission_profile` is disallowed (sandbox mode '{resolved_sandbox_mode}' not in {allowed_modes})",
                )
        elif raw_sandbox_policy is not None:
            try:
                normalized_mode, structured = normalize_sandbox_policy(raw_sandbox_policy)
            except ValueError as exc:
                raise JsonRpcError(INVALID_REQUEST, f"invalid sandbox policy: {exc}") from exc
            resolved_sandbox_mode = normalized_mode or "workspace-write"
            if allowed_modes and resolved_sandbox_mode not in allowed_modes:
                raise JsonRpcError(
                    INVALID_REQUEST,
                    f"invalid sandbox policy: sandbox mode '{resolved_sandbox_mode}' is disallowed by managed requirements",
                )
            if isinstance(structured, Mapping):
                if "writable_roots" in structured and isinstance(structured["writable_roots"], (list, tuple)):
                    merged_roots = [
                        str(r).strip()
                        for r in (effective_workspace_write.get("writable_roots") or ())
                        if isinstance(r, str) and r.strip()
                    ]
                    for root in structured["writable_roots"]:
                        if isinstance(root, str) and root.strip() and root.strip() not in merged_roots:
                            merged_roots.append(root.strip())
                    effective_workspace_write["writable_roots"] = merged_roots
                if isinstance(structured.get("exclude_tmpdir_env_var"), bool):
                    effective_workspace_write["exclude_tmpdir_env_var"] = structured["exclude_tmpdir_env_var"]
                if isinstance(structured.get("exclude_slash_tmp"), bool):
                    effective_workspace_write["exclude_slash_tmp"] = structured["exclude_slash_tmp"]
                if structured.get("read_only_access") is not None:
                    effective_sandbox["read_only_access"] = copy.deepcopy(structured["read_only_access"])
                if structured.get("network_access") is not None:
                    net_val = structured["network_access"]
                    if resolved_sandbox_mode == "workspace-write":
                        effective_workspace_write["network_access"] = (
                            bool(net_val) if isinstance(net_val, bool) else str(net_val).strip().lower() == "enabled"
                        )
                    elif resolved_sandbox_mode == "external-sandbox":
                        effective_sandbox["network_access"] = net_val
                    elif resolved_sandbox_mode == "read-only":
                        read_only_network_access = (
                            bool(net_val) if isinstance(net_val, bool) else str(net_val).strip().lower() == "enabled"
                        )

        policy = sandbox_policy_from_config_snapshot(
            run_cwd,
            sandbox_mode=resolved_sandbox_mode,
            sandbox_settings=effective_sandbox,
            managed_sandbox_settings=managed_sandbox_snapshot,
            permission_settings=effective_permissions,
            managed_permission_settings=managed_permissions,
            workspace_write_settings=effective_workspace_write,
            filesystem_constraints={},
            requirements_deny_read=requirements.filesystem_deny_read,
            requirements_network=requirements.network_constraints,
            allowed_sandbox_modes=allowed_modes,
            shell_environment_policy=effective_config.get("shell_environment_policy"),
            read_only_network_access=read_only_network_access,
        )
        profile = policy.permission_profile
        if profile is not None and profile.enforcement is SandboxEnforcement.MANAGED:
            state_roots = tuple(dict.fromkeys(application_state_roots()))
            entries = [
                entry for entry in profile.file_system.entries
                if not (
                    entry.access is FileSystemAccessMode.WRITE
                    and entry.path.kind == "path"
                    and any(_absolute_path(entry.path.value).is_relative_to(root) for root in state_roots)
                )
            ]
            entries.extend(
                FileSystemSandboxEntry(FileSystemPath.path(root), FileSystemAccessMode.READ)
                for root in state_roots
            )
            policy = replace(
                policy,
                permission_profile=replace(
                    profile,
                    file_system=replace(profile.file_system, entries=tuple(entries)),
                ),
            )
        return policy, stack

    async def _maybe_start_command_exec_network_lease(
        self,
        *,
        config_stack: Any,
        sandbox_policy: Any,
        exec_env: dict[str, str],
        process_id: str,
    ) -> tuple[Any | None, Any | None]:
        """Start managed network proxy lease when network constraints are configured and native runtime is available."""
        from backend.network.native import NativeNetworkRuntime
        from backend.network.policy import capture_thread_network_policy
        from backend.permissions.environment_scope import executor_permission_profile

        draft = capture_thread_network_policy(config_stack)
        if draft.controller is None and draft.requirements is None:
            return None, None
        runtime = None
        owned_runtime = None
        if self._environment_manager is not None and callable(getattr(self._environment_manager, "network_runtime", None)):
            runtime = self._environment_manager.network_runtime()
        else:
            candidate = NativeNetworkRuntime()
            if not candidate.binary.is_file():
                return None, None
            runtime = candidate
            owned_runtime = candidate
        platform_os = "windows" if os.name == "nt" else "macos" if sys.platform == "darwin" else "linux"
        policy_payload = {
            "controller": copy.deepcopy(draft.controller),
            "requirements": copy.deepcopy(draft.requirements),
            "environmentPolicy": None,
            "permissionProfile": executor_permission_profile(sandbox_policy.permission_profile),
            "platformOs": platform_os,
            "windowsSandbox": "none",
            "execPolicySources": [],
        }
        try:
            inspected = await runtime.inspect(policy_payload)
            if not inspected.get("enabled"):
                if owned_runtime is not None:
                    await owned_runtime.aclose()
                return None, None
            lease = await runtime.prepare_local(
                policy_payload,
                exec_env,
                environment_id="command-exec",
                execution_id=f"cmdexec-{uuid.uuid4().hex[:12]}",
                attribution_token=process_id,
            )
            return lease, owned_runtime
        except Exception as exc:
            if owned_runtime is not None:
                try:
                    await owned_runtime.aclose()
                except Exception:
                    pass
            raise JsonRpcError(INTERNAL_ERROR, f"failed to start managed network proxy: {exc}") from exc

    @staticmethod
    def _validate_command_argv(raw_cmd: Any) -> list[str]:
        if (
            not isinstance(raw_cmd, list)
            or not raw_cmd
            or not all(isinstance(part, str) for part in raw_cmd)
            or not raw_cmd[0]
        ):
            raise JsonRpcError(INVALID_PARAMS, "command must be a non-empty array of strings")
        return list(raw_cmd)

    async def _start_managed_process(
        self,
        entry: dict[str, Any],
        *,
        command: list[str],
        run_cwd: Path,
        exec_env: dict[str, str] | None,
        tty: bool,
        tty_size: tuple[int, int] | None,
        stream_stdin: bool,
        pass_fds: tuple[int, ...] = (),
    ) -> asyncio.Queue[bytes | None] | None:
        loop = entry["loop"]
        extra_kwargs: dict[str, Any] = {}
        if pass_fds and os.name == "posix":
            extra_kwargs["pass_fds"] = pass_fds
        if tty:
            assert pty is not None
            master_fd, slave_fd = pty.openpty()
            entry["master_fd"] = master_fd
            entry["slave_fd"] = slave_fd
            if tty_size is not None:
                self._set_pty_winsize(master_fd, tty_size[0], tty_size[1])
            os.set_blocking(master_fd, False)

            pty_queue: asyncio.Queue[bytes | None] = asyncio.Queue()
            entry["pty_queue"] = pty_queue

            def _on_pty_readable() -> None:
                fd_now = entry.get("master_fd")
                if not isinstance(fd_now, int):
                    pty_queue.put_nowait(None)
                    return
                try:
                    chunk = os.read(fd_now, 8192)
                except OSError as exc:
                    if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                        return
                    try:
                        loop.remove_reader(fd_now)
                    except Exception:
                        pass
                    pty_queue.put_nowait(None)
                    return
                if not chunk:
                    try:
                        loop.remove_reader(fd_now)
                    except Exception:
                        pass
                    pty_queue.put_nowait(None)
                    return
                pty_queue.put_nowait(chunk)

            loop.add_reader(master_fd, _on_pty_readable)
            proc = await asyncio.create_subprocess_exec(
                *command,
                cwd=str(run_cwd),
                env=exec_env,
                stdin=slave_fd,
                stdout=slave_fd,
                stderr=slave_fd,
                start_new_session=True,
                **extra_kwargs,
            )
            entry["process"] = proc
            os.close(slave_fd)
            entry["slave_fd"] = None
            return pty_queue

        proc = await asyncio.create_subprocess_exec(
            *command,
            cwd=str(run_cwd),
            env=exec_env,
            stdin=asyncio.subprocess.PIPE if stream_stdin else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=(os.name == "posix"),
            **extra_kwargs,
        )
        entry["process"] = proc
        return None

    async def _collect_managed_process_output(
        self,
        entry: dict[str, Any],
        session: JsonRpcSession,
        *,
        pty_queue: asyncio.Queue[bytes | None] | None,
        stream_output: bool,
        output_cap: int | None,
        timeout_seconds: float | None,
        delta_method: str,
        id_field: str,
        id_value: str,
    ) -> dict[str, Any]:
        proc = entry["process"]
        assert proc is not None

        if pty_queue is not None:
            emitted_bytes = 0
            cap_hit = False

            async def _pump_pty() -> None:
                nonlocal emitted_bytes, cap_hit
                while True:
                    if proc.returncode is not None:
                        try:
                            chunk = await asyncio.wait_for(pty_queue.get(), timeout=0.1)
                        except asyncio.TimeoutError:
                            break
                    else:
                        chunk = await pty_queue.get()
                    if chunk is None:
                        break
                    if cap_hit:
                        continue
                    send_chunk = chunk
                    reached = False
                    if output_cap is not None and emitted_bytes + len(send_chunk) >= output_cap:
                        remaining = max(0, output_cap - emitted_bytes)
                        send_chunk = send_chunk[:remaining]
                        reached = True
                        cap_hit = True
                    if send_chunk or reached:
                        emitted_bytes += len(send_chunk)
                        await session.notify(delta_method, {
                            id_field: id_value,
                            "stream": "stdout",
                            "deltaBase64": base64.b64encode(send_chunk).decode("ascii"),
                            "capReached": reached,
                        })

            pump_task = asyncio.create_task(_pump_pty())
            try:
                if timeout_seconds is not None:
                    await asyncio.wait_for(proc.wait(), timeout=timeout_seconds)
                else:
                    await proc.wait()
            except asyncio.TimeoutError:
                self._terminate_exec_entry(entry)
                await proc.wait()
                exit_code = 124
            else:
                exit_code = proc.returncode if proc.returncode is not None else 0
            if entry.get("master_fd") is None:
                pty_queue.put_nowait(None)
            try:
                await asyncio.wait_for(pump_task, timeout=1.0)
            except asyncio.TimeoutError:
                pump_task.cancel()
                await asyncio.gather(pump_task, return_exceptions=True)
            return {
                "exitCode": exit_code,
                "stdout": "",
                "stderr": "",
                "stdoutCapReached": cap_hit,
                "stderrCapReached": False,
            }

        buffered_stdout = bytearray()
        buffered_stderr = bytearray()
        caps = {"stdout": False, "stderr": False}

        async def _read_pipe(reader: asyncio.StreamReader | None, stream_name: str, buf: bytearray) -> None:
            if reader is None:
                return
            total = 0
            cap_hit = False
            while True:
                chunk = await reader.read(8192)
                if not chunk:
                    break
                if cap_hit:
                    continue
                send_chunk = chunk
                reached = False
                if output_cap is not None and total + len(send_chunk) >= output_cap:
                    remaining = max(0, output_cap - total)
                    send_chunk = send_chunk[:remaining]
                    reached = True
                    cap_hit = True
                    caps[stream_name] = True
                total += len(send_chunk)
                if stream_output:
                    if send_chunk or reached:
                        await session.notify(delta_method, {
                            id_field: id_value,
                            "stream": stream_name,
                            "deltaBase64": base64.b64encode(send_chunk).decode("ascii"),
                            "capReached": reached,
                        })
                elif send_chunk:
                    buf.extend(send_chunk)

        readers_task = asyncio.gather(
            _read_pipe(proc.stdout, "stdout", buffered_stdout),
            _read_pipe(proc.stderr, "stderr", buffered_stderr),
        )
        timed_out = False
        try:
            if timeout_seconds is not None:
                await asyncio.wait_for(asyncio.gather(readers_task, proc.wait()), timeout=timeout_seconds)
            else:
                await asyncio.gather(readers_task, proc.wait())
        except asyncio.TimeoutError:
            timed_out = True
            self._terminate_exec_entry(entry)
            await asyncio.gather(readers_task, proc.wait(), return_exceptions=True)

        exit_code = 124 if timed_out else (proc.returncode if proc.returncode is not None else 0)
        return {
            "exitCode": exit_code,
            "stdout": "" if stream_output else buffered_stdout.decode("utf-8", errors="replace"),
            "stderr": "" if stream_output else buffered_stderr.decode("utf-8", errors="replace"),
            "stdoutCapReached": caps["stdout"],
            "stderrCapReached": caps["stderr"],
        }

    async def _write_process_stdin_entry(
        self,
        entry: dict[str, Any] | None,
        *,
        missing_msg: str,
        params: Mapping[str, Any],
    ) -> dict[str, Any]:
        if entry is None:
            raise JsonRpcError(INVALID_PARAMS, missing_msg)
        if not entry.get("stream_stdin"):
            raise JsonRpcError(INVALID_PARAMS, "Stdin streaming is not enabled for this process")
        if entry.get("stdin_closed"):
            raise JsonRpcError(INVALID_PARAMS, "Stdin is already closed for this process")

        raw_delta = params.get("deltaBase64")
        data = b""
        if raw_delta is not None:
            if not isinstance(raw_delta, str):
                raise JsonRpcError(INVALID_PARAMS, "deltaBase64 must be a base64 string")
            try:
                data = base64.b64decode(raw_delta, validate=True)
            except (ValueError, binascii.Error) as exc:
                raise JsonRpcError(INVALID_PARAMS, "deltaBase64 is not valid base64") from exc

        close_stdin = bool(params.get("closeStdin", False))
        if entry.get("tty"):
            master_fd = entry.get("master_fd")
            if not isinstance(master_fd, int):
                raise JsonRpcError(INVALID_PARAMS, "PTY handle unavailable for this process")
            if data:
                await to_thread_cancel_safe(os.write, master_fd, data)
            if close_stdin:
                entry["stdin_closed"] = True
                await to_thread_cancel_safe(os.write, master_fd, b"\x04")
            return {}

        proc = entry.get("process")
        if proc is None or proc.stdin is None:
            raise JsonRpcError(INVALID_PARAMS, "Stdin handle unavailable for this process")
        if data:
            proc.stdin.write(data)
            await proc.stdin.drain()
        if close_stdin:
            entry["stdin_closed"] = True
            try:
                if proc.stdin.can_write_eof():
                    proc.stdin.write_eof()
                proc.stdin.close()
            except Exception:
                pass
        return {}

    def _resize_process_pty_entry(
        self,
        entry: dict[str, Any] | None,
        *,
        missing_msg: str,
        raw_size: Any,
    ) -> dict[str, Any]:
        if entry is None:
            raise JsonRpcError(INVALID_PARAMS, missing_msg)
        if not entry.get("tty"):
            raise JsonRpcError(INVALID_PARAMS, "Process is not running in PTY mode")
        rows, cols = self._parse_tty_size(raw_size)
        master_fd = entry.get("master_fd")
        if not isinstance(master_fd, int):
            raise JsonRpcError(INVALID_PARAMS, "PTY handle unavailable for this process")
        try:
            self._set_pty_winsize(master_fd, rows, cols)
        except OSError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        return {}

    async def handle_command_exec(
        self,
        params: dict[str, Any],
        session: JsonRpcSession,
    ) -> dict[str, Any]:
        from backend.sandbox.runner import SandboxRunner, SandboxUnavailableError

        command = self._validate_command_argv(params.get("command"))
        raw_sandbox_policy = params.get("sandboxPolicy")
        raw_permission_profile = params.get("permissionProfile")
        if raw_sandbox_policy is not None and raw_permission_profile is not None:
            raise JsonRpcError(
                INVALID_REQUEST,
                "`permissionProfile` cannot be combined with `sandboxPolicy`",
            )

        tty = params.get("tty", False)
        if not isinstance(tty, bool):
            raise JsonRpcError(INVALID_PARAMS, "tty must be a boolean")
        raw_stream_stdin = params.get("streamStdin", False)
        raw_stream_out = params.get("streamStdoutStderr", False)
        if not isinstance(raw_stream_stdin, bool) or not isinstance(raw_stream_out, bool):
            raise JsonRpcError(INVALID_PARAMS, "streamStdin and streamStdoutStderr must be booleans")
        stream_stdin = bool(tty or raw_stream_stdin)
        stream_output = bool(tty or raw_stream_out)

        raw_pid = params.get("processId")
        if raw_pid is not None:
            if not isinstance(raw_pid, str) or not raw_pid.strip():
                raise JsonRpcError(INVALID_PARAMS, "processId must be a non-empty string")
            process_id = raw_pid.strip()
        else:
            if tty or stream_stdin or stream_output:
                raise JsonRpcError(
                    INVALID_PARAMS,
                    "processId is required when tty, streamStdin, or streamStdoutStderr is enabled",
                )
            process_id = f"exec-{uuid.uuid4().hex[:12]}"

        proc_key = (id(session), process_id)
        if proc_key in self._exec_processes:
            raise JsonRpcError(INVALID_PARAMS, f"processId already active: {process_id}")

        raw_cap = params.get("outputBytesCap")
        disable_cap = params.get("disableOutputCap", False)
        if not isinstance(disable_cap, bool):
            raise JsonRpcError(INVALID_PARAMS, "disableOutputCap must be a boolean")
        if raw_cap is not None and disable_cap:
            raise JsonRpcError(INVALID_PARAMS, "command/exec cannot set both outputBytesCap and disableOutputCap")
        if raw_cap is not None:
            if isinstance(raw_cap, bool) or not isinstance(raw_cap, int) or raw_cap <= 0:
                raise JsonRpcError(INVALID_PARAMS, "outputBytesCap must be a positive integer")
            output_cap: int | None = raw_cap
        elif disable_cap:
            output_cap = None
        else:
            output_cap = 256 * 1024

        raw_timeout = params.get("timeoutMs")
        disable_timeout = params.get("disableTimeout", False)
        if not isinstance(disable_timeout, bool):
            raise JsonRpcError(INVALID_PARAMS, "disableTimeout must be a boolean")
        if raw_timeout is not None and disable_timeout:
            raise JsonRpcError(INVALID_PARAMS, "command/exec cannot set both timeoutMs and disableTimeout")
        if raw_timeout is not None:
            if isinstance(raw_timeout, bool) or not isinstance(raw_timeout, int) or raw_timeout < 0:
                raise JsonRpcError(INVALID_PARAMS, f"command/exec timeoutMs must be non-negative, got {raw_timeout}")
            timeout_seconds: float | None = raw_timeout / 1000.0
        elif disable_timeout:
            timeout_seconds = None
        else:
            timeout_seconds = 60.0

        raw_size = params.get("size")
        tty_size: tuple[int, int] | None = None
        if raw_size is not None:
            if not tty:
                raise JsonRpcError(INVALID_PARAMS, "command/exec size requires tty: true")
            tty_size = self._parse_tty_size(raw_size)

        if tty and (pty is None or fcntl is None or termios is None or os.name != "posix"):
            raise JsonRpcError(INVALID_PARAMS, "PTY mode is not supported on this platform")

        raw_cwd = params.get("cwd")
        if raw_cwd is not None:
            if not isinstance(raw_cwd, str) or not raw_cwd.strip():
                raise JsonRpcError(INVALID_PARAMS, "cwd must be a non-empty string")
            candidate_cwd = Path(raw_cwd.strip()).expanduser()
            run_cwd = (candidate_cwd if candidate_cwd.is_absolute() else (self.default_workspace / candidate_cwd)).resolve()
            if not run_cwd.is_dir():
                raise JsonRpcError(INVALID_PARAMS, f"cwd directory does not exist: {raw_cwd}")
        else:
            run_cwd = self.default_workspace.resolve()

        sandbox_policy, config_stack = await to_thread_cancel_safe(
            self._resolve_command_exec_sandbox_policy,
            run_cwd,
            raw_sandbox_policy=raw_sandbox_policy,
            raw_permission_profile=raw_permission_profile,
        )
        exec_env = self._merge_process_env(
            params.get("env"),
            shell_environment_policy=sandbox_policy.shell_environment_policy,
        )
        network_lease, owned_network_runtime = await self._maybe_start_command_exec_network_lease(
            config_stack=config_stack,
            sandbox_policy=sandbox_policy,
            exec_env=exec_env,
            process_id=process_id,
        )
        runner: Any | None = None
        entry: dict[str, Any] = {
            "process_id": process_id,
            "session_key": id(session),
            "cwd": str(run_cwd),
            "startedAtMs": int(time.time() * 1000),
            "tty": tty,
            "stream_stdin": stream_stdin,
            "stream_output": stream_output,
            "stdin_closed": False,
            "terminated": False,
            "process": None,
            "master_fd": None,
            "slave_fd": None,
            "loop": asyncio.get_running_loop(),
        }
        registered_entry = False

        try:
            if network_lease is not None:
                exec_env = self._merge_process_env(None, base_env=network_lease.env)
                sandbox_policy = replace(
                    sandbox_policy,
                    captured_env=exec_env,
                    enforce_managed_network=True,
                    managed_network=network_lease.sandbox_context,
                    network_proxy_restricting_sid=network_lease.restricting_sid,
                )
            else:
                sandbox_policy = replace(sandbox_policy, captured_env=exec_env)

            runner = SandboxRunner(sandbox_policy)
            host_cmd = subprocess.list2cmdline(command) if os.name == "nt" else shlex.join(command)
            try:
                wrapped, _capability = await to_thread_cancel_safe(
                    runner.prepare_command,
                    host_cmd,
                    cwd=run_cwd,
                    host_command=host_cmd,
                    argv=command,
                    tty=tty,
                )
            except SandboxUnavailableError as exc:
                raise JsonRpcError(INTERNAL_ERROR, f"sandbox unavailable for command/exec: {exc}") from exc

            if isinstance(wrapped, list):
                launch_argv = list(wrapped)
            elif os.name == "nt":
                launch_argv = ["cmd.exe", "/c", str(wrapped)]
            else:
                launch_argv = ["sh", "-c", str(wrapped)]
            launch_env = runner._build_env()
            pass_fds = (
                tuple(runner._bubblewrap_mount_targets.preserved_fds)
                if getattr(runner, "_bubblewrap_mount_targets", None) is not None
                else ()
            )

            self._exec_processes[proc_key] = entry
            registered_entry = True
            pty_queue = await self._start_managed_process(
                entry,
                command=launch_argv,
                run_cwd=run_cwd,
                exec_env=launch_env,
                tty=tty,
                tty_size=tty_size,
                stream_stdin=stream_stdin,
                pass_fds=pass_fds,
            )
            outcome = await self._collect_managed_process_output(
                entry,
                session,
                pty_queue=pty_queue,
                stream_output=stream_output,
                output_cap=output_cap,
                timeout_seconds=timeout_seconds,
                delta_method="command/exec/outputDelta",
                id_field="processId",
                id_value=process_id,
            )
            return {
                "exitCode": outcome["exitCode"],
                "stdout": outcome["stdout"],
                "stderr": outcome["stderr"],
            }
        except OSError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        finally:
            proc = entry.get("process")
            if proc is not None and proc.returncode is None:
                self._terminate_exec_entry(entry)
                try:
                    await asyncio.wait_for(proc.wait(), timeout=2.0)
                except Exception:
                    try:
                        proc.kill()
                        await proc.wait()
                    except Exception:
                        pass
            self._close_exec_entry_fds(entry)
            if registered_entry and self._exec_processes.get(proc_key) is entry:
                self._exec_processes.pop(proc_key, None)
            if runner is not None:
                try:
                    await runner.cleanup()
                except Exception:
                    pass
            if network_lease is not None:
                try:
                    await network_lease.aclose()
                except Exception:
                    pass
            if owned_network_runtime is not None:
                try:
                    await owned_network_runtime.aclose()
                except Exception:
                    pass

    async def handle_command_exec_write(
        self,
        params: dict[str, Any],
        session: JsonRpcSession,
    ) -> dict[str, Any]:
        pid = str(params.get("processId") or "").strip()
        if not pid:
            raise JsonRpcError(INVALID_PARAMS, "processId is required")
        return await self._write_process_stdin_entry(
            self._exec_processes.get((id(session), pid)),
            missing_msg=f"Active command/exec process not found: {pid}",
            params=params,
        )

    async def handle_command_exec_resize(
        self,
        params: dict[str, Any],
        session: JsonRpcSession,
    ) -> dict[str, Any]:
        pid = str(params.get("processId") or "").strip()
        if not pid:
            raise JsonRpcError(INVALID_PARAMS, "processId is required")
        return self._resize_process_pty_entry(
            self._exec_processes.get((id(session), pid)),
            missing_msg=f"Active command/exec process not found: {pid}",
            raw_size=params.get("size"),
        )

    async def handle_command_exec_terminate(
        self,
        params: dict[str, Any],
        session: JsonRpcSession,
    ) -> dict[str, Any]:
        pid = str(params.get("processId") or "").strip()
        if not pid:
            raise JsonRpcError(INVALID_PARAMS, "processId is required")
        entry = self._exec_processes.get((id(session), pid))
        if entry is None:
            raise JsonRpcError(INVALID_PARAMS, f"Active command/exec process not found: {pid}")
        self._terminate_exec_entry(entry)
        return {}

    async def handle_process_spawn(
        self,
        params: dict[str, Any],
        session: JsonRpcSession,
    ) -> dict[str, Any]:
        command = self._validate_command_argv(params.get("command"))
        handle = str(params.get("processHandle") or "").strip()
        if not handle:
            raise JsonRpcError(INVALID_PARAMS, "processHandle is required")
        if handle in self._spawned_processes:
            raise JsonRpcError(INVALID_PARAMS, f"processHandle already active: {handle}")

        raw_cwd = params.get("cwd")
        if not isinstance(raw_cwd, str) or not raw_cwd.strip():
            raise JsonRpcError(INVALID_PARAMS, "cwd is required")
        run_cwd = Path(raw_cwd.strip()).expanduser().resolve()
        if not run_cwd.is_dir():
            raise JsonRpcError(INVALID_PARAMS, f"cwd directory does not exist: {raw_cwd}")

        tty = params.get("tty", False)
        if not isinstance(tty, bool):
            raise JsonRpcError(INVALID_PARAMS, "tty must be a boolean")
        raw_stream_stdin = params.get("streamStdin", False)
        raw_stream_out = params.get("streamStdoutStderr", False)
        if not isinstance(raw_stream_stdin, bool) or not isinstance(raw_stream_out, bool):
            raise JsonRpcError(INVALID_PARAMS, "streamStdin and streamStdoutStderr must be booleans")
        stream_stdin = bool(tty or raw_stream_stdin)
        stream_output = bool(tty or raw_stream_out)

        if "outputBytesCap" not in params:
            output_cap: int | None = 256 * 1024
        else:
            raw_cap = params.get("outputBytesCap")
            if raw_cap is None:
                output_cap = None
            elif isinstance(raw_cap, bool) or not isinstance(raw_cap, int) or raw_cap <= 0:
                raise JsonRpcError(INVALID_PARAMS, "outputBytesCap must be a positive integer or null")
            else:
                output_cap = raw_cap

        if "timeoutMs" not in params:
            timeout_seconds: float | None = 60.0
        else:
            raw_timeout = params.get("timeoutMs")
            if raw_timeout is None:
                timeout_seconds = None
            elif isinstance(raw_timeout, bool) or not isinstance(raw_timeout, int) or raw_timeout < 0:
                raise JsonRpcError(INVALID_PARAMS, f"process/spawn timeoutMs must be non-negative, got {raw_timeout}")
            else:
                timeout_seconds = raw_timeout / 1000.0

        raw_size = params.get("size")
        tty_size: tuple[int, int] | None = None
        if raw_size is not None:
            if not tty:
                raise JsonRpcError(INVALID_PARAMS, "process/spawn size requires tty: true")
            tty_size = self._parse_tty_size(raw_size)

        if tty and (pty is None or fcntl is None or termios is None or os.name != "posix"):
            raise JsonRpcError(INVALID_PARAMS, "PTY mode is not supported on this platform")

        exec_env = self._merge_process_env(params.get("env"))
        entry: dict[str, Any] = {
            "process_handle": handle,
            "tty": tty,
            "stream_stdin": stream_stdin,
            "stream_output": stream_output,
            "stdin_closed": False,
            "terminated": False,
            "process": None,
            "master_fd": None,
            "slave_fd": None,
            "loop": asyncio.get_running_loop(),
        }
        self._spawned_processes[handle] = entry

        try:
            pty_queue = await self._start_managed_process(
                entry,
                command=command,
                run_cwd=run_cwd,
                exec_env=exec_env,
                tty=tty,
                tty_size=tty_size,
                stream_stdin=stream_stdin,
            )
        except OSError as exc:
            self._close_exec_entry_fds(entry)
            self._spawned_processes.pop(handle, None)
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc

        async def _monitor_spawned() -> None:
            try:
                outcome = await self._collect_managed_process_output(
                    entry,
                    session,
                    pty_queue=pty_queue,
                    stream_output=stream_output,
                    output_cap=output_cap,
                    timeout_seconds=timeout_seconds,
                    delta_method="process/outputDelta",
                    id_field="processHandle",
                    id_value=handle,
                )
            except asyncio.CancelledError:
                self._terminate_exec_entry(entry)
                self._close_exec_entry_fds(entry)
                if self._spawned_processes.get(handle) is entry:
                    self._spawned_processes.pop(handle, None)
                raise
            finally:
                self._close_exec_entry_fds(entry)
                if self._spawned_processes.get(handle) is entry:
                    self._spawned_processes.pop(handle, None)
            try:
                await session.notify("process/exited", {
                    "processHandle": handle,
                    "exitCode": outcome["exitCode"],
                    "outputDrainTimedOut": False,
                    "stdout": outcome["stdout"],
                    "stdoutCapReached": outcome["stdoutCapReached"],
                    "stderr": outcome["stderr"],
                    "stderrCapReached": outcome["stderrCapReached"],
                })
            except Exception:
                logger.debug("Ignoring error notifying process/exited for %s", handle, exc_info=True)

        task = asyncio.create_task(_monitor_spawned())
        self._spawned_tasks.add(task)
        task.add_done_callback(self._spawned_tasks.discard)
        return {}

    async def handle_process_write_stdin(
        self,
        params: dict[str, Any],
        _session: JsonRpcSession,
    ) -> dict[str, Any]:
        handle = str(params.get("processHandle") or "").strip()
        if not handle:
            raise JsonRpcError(INVALID_PARAMS, "processHandle is required")
        return await self._write_process_stdin_entry(
            self._spawned_processes.get(handle),
            missing_msg=f"Active process not found: {handle}",
            params=params,
        )

    async def handle_process_resize_pty(
        self,
        params: dict[str, Any],
        _session: JsonRpcSession,
    ) -> dict[str, Any]:
        handle = str(params.get("processHandle") or "").strip()
        if not handle:
            raise JsonRpcError(INVALID_PARAMS, "processHandle is required")
        return self._resize_process_pty_entry(
            self._spawned_processes.get(handle),
            missing_msg=f"Active process not found: {handle}",
            raw_size=params.get("size"),
        )

    async def handle_process_kill(
        self,
        params: dict[str, Any],
        _session: JsonRpcSession,
    ) -> dict[str, Any]:
        handle = str(params.get("processHandle") or "").strip()
        if not handle:
            raise JsonRpcError(INVALID_PARAMS, "processHandle is required")
        entry = self._spawned_processes.get(handle)
        if entry is None:
            raise JsonRpcError(INVALID_PARAMS, f"Active process not found: {handle}")
        self._terminate_exec_entry(entry)
        return {}

    def _require_thread_persistence(self, tid: str, operation: str) -> None:
        if self.repository.is_live_ephemeral(tid):
            raise JsonRpcError(INVALID_REQUEST, f"ephemeral thread does not support {operation}: {tid}")

    async def _require_existing_thread(self, params: Mapping[str, Any], *, persisted_for: str = "") -> str:
        tid = str(params.get("threadId") or "").strip()
        if not tid:
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
        if persisted_for:
            self._require_thread_persistence(tid, persisted_for)
        return tid

    async def handle_mcp_oauth_login(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        from backend.services.mcp_service import MCPServiceError, login_mcp_server

        if self.mcp_manager is None:
            raise JsonRpcError(METHOD_NOT_FOUND, "MCP manager is not configured")
        server = str(params.get("name") or params.get("server") or "").strip()
        if not server:
            raise JsonRpcError(INVALID_PARAMS, "name is required")
        raw_thread_id = params.get("threadId")
        if raw_thread_id is not None:
            if not isinstance(raw_thread_id, str):
                raise JsonRpcError(INVALID_PARAMS, "threadId must be a string")
            if not raw_thread_id.strip():
                raise JsonRpcError(INVALID_REQUEST, "invalid thread id: threadId must not be empty")
            thread_id = raw_thread_id.strip()
        else:
            thread_id = None
        raw_scopes = params.get("scopes")
        scopes: list[str] | None = None
        if raw_scopes is not None:
            if not isinstance(raw_scopes, list) or not all(isinstance(s, str) and s.strip() for s in raw_scopes):
                raise JsonRpcError(INVALID_PARAMS, "scopes must be an array of non-empty strings")
            scopes = [s.strip() for s in raw_scopes]
        raw_timeout = params.get("timeoutSecs")
        timeout_secs: float | None = None
        if raw_timeout is not None:
            if isinstance(raw_timeout, bool) or not isinstance(raw_timeout, (int, float)) or float(raw_timeout) <= 0:
                raise JsonRpcError(INVALID_PARAMS, "timeoutSecs must be a positive number")
            timeout_secs = float(raw_timeout)
        raw_client_reg = params.get("clientRegistration")
        if raw_client_reg is not None and not isinstance(raw_client_reg, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "clientRegistration must be an object")
        # codex-rs mcp_processor.rs:163-168,190-192 returns INVALID_REQUEST for missing/disabled servers.
        if hasattr(self.mcp_manager, "get_all_status"):
            server_status = next(
                (item for item in self.mcp_manager.get_all_status() if str(item.get("name") or "") == server),
                None,
            )
            if server_status is None:
                raise JsonRpcError(INVALID_REQUEST, f"No MCP server named '{server}' found.")
            if server_status.get("enabled") is False:
                reason = str(server_status.get("disabled_reason") or "").strip()
                msg = f"MCP server '{server}' is disabled." if not reason else f"MCP server '{server}' is disabled: {reason}"
                raise JsonRpcError(INVALID_REQUEST, msg)
        try:
            login = await login_mcp_server(
                self.mcp_manager,
                server,
                scopes=scopes,
                timeout_secs=timeout_secs,
                client_registration=raw_client_reg,
            )
        except (MCPServiceError, KeyError, ValueError) as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        auth_url = str(getattr(login, "authorization_url", "") or "")
        login_id = str(getattr(login, "login_id", "") or "")
        wait_fn = getattr(login, "wait", None)
        completion = getattr(login, "_completion", None) or getattr(login, "completion", None)
        if callable(wait_fn) or completion is not None:
            async def _watch_oauth_completion() -> None:
                try:
                    res = await (wait_fn() if callable(wait_fn) else completion)
                    success = bool(res.get("success")) if isinstance(res, Mapping) else False
                    err = res.get("error") if isinstance(res, Mapping) else None
                except asyncio.CancelledError:
                    success = False
                    err = "MCP OAuth login cancelled"
                except Exception as exc:
                    success = False
                    err = str(exc) or type(exc).__name__
                notif = {
                    "name": server,
                    "threadId": thread_id,
                    "loginId": login_id,
                    "success": success,
                    "error": str(err) if err is not None else None,
                }
                if thread_id:
                    await self._notify_thread_subscribers(
                        thread_id,
                        "mcpServer/oauthLogin/completed",
                        notif,
                        trigger_session=session,
                    )
                else:
                    await self._broadcast_notification(
                        "mcpServer/oauthLogin/completed",
                        notif,
                        trigger_session=session,
                    )

            watcher = asyncio.create_task(_watch_oauth_completion(), name=f"app-server-mcp-oauth-{server}")
            self._spawned_tasks.add(watcher)
            watcher.add_done_callback(self._spawned_tasks.discard)
        return {
            "authorizationUrl": auth_url,
            "loginId": login_id,
        }

    async def handle_mcp_oauth_logout(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from backend.services.mcp_service import MCPServiceError, logout_mcp_server

        if self.mcp_manager is None:
            raise JsonRpcError(METHOD_NOT_FOUND, "MCP manager is not configured")
        server = str(params.get("server") or params.get("name") or "").strip()
        if not server:
            raise JsonRpcError(INVALID_PARAMS, "server is required")
        try:
            servers = await logout_mcp_server(self.mcp_manager, server)
        except (MCPServiceError, KeyError, ValueError) as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        if self._on_mcp_reload is not None:
            await _maybe_await(self._on_mcp_reload())
        return {
            "server": server,
            "loggedOut": True,
            "servers": copy.deepcopy(servers),
        }

    async def handle_review_options(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from backend.services.code_review_service import code_review_options_on_executor

        cwd = _resolve_fs_path(params.get("cwd") or ".", self.default_workspace)
        try:
            return await code_review_options_on_executor(str(cwd), None)
        except (ValueError, OSError, subprocess.SubprocessError) as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc

    async def handle_review_start(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        # Source turn_processor.rs::review_start -> Op::Review -> ReviewTask.
        # Desktop Git/Markdown preparation remains with its separate WS consumer.
        from backend.agent.review_task import review_request_from_target, resolve_review_request

        self._ensure_not_draining()
        # codex-rs turn_processor.rs:426-435 returns INVALID_REQUEST for invalid/missing thread ids.
        raw_thread_id = params.get("threadId")
        if not isinstance(raw_thread_id, str):
            raise JsonRpcError(INVALID_PARAMS, "threadId is required")
        if not raw_thread_id.strip():
            raise JsonRpcError(INVALID_REQUEST, "invalid thread id: threadId must not be empty")
        tid = raw_thread_id.strip()
        if params.get("delivery") not in (None, "inline"):
            raise JsonRpcError(INVALID_PARAMS, "review delivery must be inline")
        closing = _THREAD_COORDINATOR.closing_operation(self._store_id(), tid)
        if closing is not None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread is closing ({closing}): {tid}")
        try:
            record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, f"invalid thread id: {exc}") from exc
        if record is None or getattr(record, "archived", False):
            raise JsonRpcError(INVALID_REQUEST, f"thread not found: {tid}")
        # codex-rs turn_processor.rs:385-387.
        self._ensure_direct_input_allowed(tid, record)
        # Refuse before review replaces an existing native operation.
        await self._ensure_api_turn_allowed(tid, session)
        try:
            request = review_request_from_target(params.get("target"))
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
        cwd = Path(record.execution_cwd or record.workspace_root or self.default_workspace)
        try:
            request = await resolve_review_request(request, cwd)
        except (ValueError, OSError, subprocess.SubprocessError, RuntimeError) as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc

        # session/review.rs aborts previous tasks before registering TaskKind::Review.
        # Await their canonical finalizers so they cannot persist into the new turn.
        self._cancel_post_turn_dispatch(tid)
        await self._interrupt_active_turns(self._all_active_turns_for(tid), reason="replaced")
        guards = conversation_query_guards()
        if guards.active_claim(tid) is not None or guards.has_transition(tid):
            raise JsonRpcError(INVALID_PARAMS, f"Thread already has an active turn: {tid}")
        try:
            record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, f"invalid thread id: {exc}") from exc
        if record is None or getattr(record, "archived", False):
            raise JsonRpcError(INVALID_REQUEST, f"thread not found: {tid}")
        result = await self._start_registered_thread_turn(
            {"threadId": tid, "input": [{"type": "text", "text": request.prompt}]},
            session, record=record, review_request=request,
        )
        turn_id = result["turn"]["id"]
        return {
            "turn": {
                "id": turn_id, "rootTurnId": None,
                "items": [{"id": turn_id, "type": "userMessage", "clientId": None,
                           "content": [{"type": "text", "text": request.hint, "text_elements": []}],
                           "startedAtMs": None, "completedAtMs": None}],
                "itemsView": "notLoaded", "status": "inProgress", "error": None,
                "startedAt": None, "completedAt": None, "durationMs": None,
            },
            "reviewThreadId": tid,
        }

    async def handle_thread_queue_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from .extended_handlers import _paginate_slice, _parse_page_limit as _parse_ext_limit

        tid = await self._require_existing_thread(params, persisted_for="queued submissions")
        await self._merge_shared_durable_queue_for_thread_async(tid)
        # thread_queue_processor.rs:103-109 returns invalid_request on unparseable cursor strings.
        raw_cursor = params.get("cursor")
        if raw_cursor is None:
            start = 0
        elif not isinstance(raw_cursor, str):
            raise JsonRpcError(INVALID_PARAMS, f"Invalid cursor: {raw_cursor!r}")
        elif not raw_cursor or not raw_cursor.isascii() or not raw_cursor.isdigit():
            raise JsonRpcError(INVALID_REQUEST, f"invalid queue pagination cursor: {raw_cursor}")
        else:
            start = int(raw_cursor)
        limit = _parse_ext_limit(params.get("limit"), default=25, maximum=100, clamp_zero=True)
        all_items = copy.deepcopy(self._queued_messages.get(tid, []))
        page, next_cursor = _paginate_slice(all_items, start=start, limit=limit)
        return {
            "threadId": tid,
            "data": page,
            "nextCursor": next_cursor,
            "items": copy.deepcopy(page),
        }

    async def handle_thread_elicitation_increment(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        tid = await self._require_existing_thread(params)
        count = self._elicitation_counts.get(tid, 0) + 1
        self._elicitation_counts[tid] = count
        return {"threadId": tid, "count": count, "paused": count > 0}

    async def handle_thread_elicitation_decrement(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        tid = await self._require_existing_thread(params)
        current = self._elicitation_counts.get(tid, 0)
        if current <= 0:
            raise JsonRpcError(INVALID_PARAMS, "Elicitation count cannot be negative")
        count = current - 1
        if count == 0:
            self._elicitation_counts.pop(tid, None)
        else:
            self._elicitation_counts[tid] = count
        return {"threadId": tid, "count": count, "paused": count > 0}

    async def handle_thread_elicitation_status(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        tid = await self._require_existing_thread(params)
        count = self._elicitation_counts.get(tid, 0)
        return {"threadId": tid, "count": count, "paused": count > 0}

    async def handle_skills_config_write(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from backend.services import skills_api_service
        from backend.skills.manager import SkillManager

        raw_path = params.get("path")
        raw_name = params.get("name")
        has_path = "path" in params and raw_path is not None
        has_name = "name" in params and raw_name is not None
        if has_path == has_name:
            raise JsonRpcError(INVALID_PARAMS, "skills/config/write requires exactly one of path or name")

        enabled = params.get("enabled")
        if not isinstance(enabled, bool):
            raise JsonRpcError(INVALID_PARAMS, "enabled must be a boolean")

        settings_file = skills_api_service._settings_file()
        settings_root = settings_file.parent

        if has_path:
            if not isinstance(raw_path, str) or not raw_path.strip():
                raise JsonRpcError(INVALID_PARAMS, "path must be a non-empty string")
            requested = Path(raw_path).expanduser().resolve()

            def apply_path(settings: dict[str, Any]) -> None:
                skills_cfg = settings.setdefault("skills", {})
                rules = []
                for entry in skills_cfg.get("config", []):
                    entry_path = entry.get("path") if isinstance(entry, dict) else None
                    if entry_path is None:
                        rules.append(entry)
                        continue
                    if (settings_root / Path(str(entry_path)).expanduser()).resolve() != requested:
                        rules.append(entry)
                rules.append({"path": str(requested), "enabled": enabled})
                skills_cfg["config"] = rules

            await to_thread_cancel_safe(
                lambda: skills_api_service._update_settings_json(apply_path, settings_file=settings_file)
            )
            selector_key, selector_value = "path", str(requested)
        else:
            if not isinstance(raw_name, str) or not raw_name.strip():
                raise JsonRpcError(INVALID_PARAMS, "name must be a non-empty string")
            skill_name = raw_name.strip()

            def apply_name(settings: dict[str, Any]) -> None:
                skills_cfg = settings.setdefault("skills", {})
                rules = []
                for entry in skills_cfg.get("config", []):
                    entry_name = entry.get("name") if isinstance(entry, dict) else None
                    if isinstance(entry_name, str) and entry_name.strip() == skill_name:
                        continue
                    rules.append(entry)
                rules.append({"name": skill_name, "enabled": enabled})
                skills_cfg["config"] = rules

            await to_thread_cancel_safe(
                lambda: skills_api_service._update_settings_json(apply_name, settings_file=settings_file)
            )
            selector_key, selector_value = "name", skill_name

        self._invalidate_skills_cache()
        effective_enabled = enabled
        raw_cwd = params.get("cwd")
        cwd_path = Path(raw_cwd).expanduser() if isinstance(raw_cwd, str) and raw_cwd.strip() else self.default_workspace
        if cwd_path.exists():
            try:
                stack = await to_thread_cancel_safe(load_config_layer_stack, cwd=cwd_path)
                loader = SkillLoader(cwd_path)
                loader._config_stack = stack
                if self.runtime_skill_roots is not None:
                    mgr = SkillManager(loader, runtime_roots=self.runtime_skill_roots)
                else:
                    if self._extra_skill_roots:
                        loader.set_extra_roots(tuple(Path(p) for p in self._extra_skill_roots))
                    mgr = SkillManager(loader)
                await to_thread_cancel_safe(mgr.discover)
                for meta, skill_enabled in loader.list_settings_metas():
                    if has_path and Path(str(meta.source_path)).expanduser().resolve() == requested:
                        effective_enabled = bool(skill_enabled)
                        break
                    if has_name and meta.name == skill_name:
                        effective_enabled = bool(skill_enabled)
                        break
            except Exception:
                effective_enabled = enabled

        return {
            selector_key: selector_value,
            "enabled": enabled,
            "effectiveEnabled": effective_enabled,
        }

    async def _is_git_repo(self, cwd: Path) -> bool:
        from backend.diff.git_integration import is_not_git_repository
        from backend.services.workspace_api_service import run_ui_git_metadata

        res = await to_thread_cancel_safe(run_ui_git_metadata, cwd, "rev-parse", "--is-inside-work-tree")
        if res.returncode == 0 and res.stdout.strip() == "true":
            return True
        if is_not_git_repository(res.returncode, res.stderr):
            return False
        raise JsonRpcError(INVALID_PARAMS, res.stderr.strip() or "Unable to inspect Git repository")

    async def handle_git_status(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from backend.services.workspace_api_service import run_ui_git_metadata

        cwd = _resolve_fs_path(params.get("cwd") or ".", self.default_workspace)
        if not await self._is_git_repo(cwd):
            return {"cwd": str(cwd), "isGitRepo": False, "branch": "", "clean": True, "files": []}

        branch_res = await to_thread_cancel_safe(run_ui_git_metadata, cwd, "symbolic-ref", "--quiet", "--short", "HEAD")
        branch = branch_res.stdout.strip() if branch_res.returncode == 0 else "HEAD"
        status_res = await to_thread_cancel_safe(run_ui_git_metadata, cwd, "status", "--porcelain=v1", "-z")
        if status_res.returncode != 0:
            raise JsonRpcError(INVALID_PARAMS, status_res.stderr.strip() or "git status failed")

        files: list[dict[str, str]] = []
        tokens = status_res.stdout.split("\0")
        idx = 0
        while idx < len(tokens):
            token = tokens[idx]
            idx += 1
            if not token or len(token) < 4:
                continue
            code = token[:2]
            rel_path = token[3:]
            files.append({"status": code, "path": rel_path})
            if code[0] in {"R", "C"} and idx < len(tokens):
                idx += 1

        return {"cwd": str(cwd), "isGitRepo": True, "branch": branch, "clean": len(files) == 0, "files": files}

    async def handle_git_branches(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from backend.services.workspace_api_service import run_ui_git_metadata

        cwd = _resolve_fs_path(params.get("cwd") or ".", self.default_workspace)
        if not await self._is_git_repo(cwd):
            return {"cwd": str(cwd), "isGitRepo": False, "current": "", "branches": []}

        res = await to_thread_cancel_safe(run_ui_git_metadata, cwd, "branch", "--format=%(refname:short)|%(HEAD)")
        if res.returncode != 0:
            raise JsonRpcError(INVALID_PARAMS, res.stderr.strip() or "git branch failed")

        current = ""
        branches: list[str] = []
        for line in res.stdout.splitlines():
            if not line.strip():
                continue
            name, _, marker = line.partition("|")
            branches.append(name)
            if marker.strip() == "*":
                current = name
        return {"cwd": str(cwd), "isGitRepo": True, "current": current, "branches": branches}

    async def handle_git_diff(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from backend.services.workspace_api_service import run_ui_git_metadata

        cwd = _resolve_fs_path(params.get("cwd") or ".", self.default_workspace)
        staged = params.get("staged", False)
        if not isinstance(staged, bool):
            raise JsonRpcError(INVALID_PARAMS, "staged must be a boolean")
        raw_path = params.get("path")
        filter_path = raw_path.strip() if isinstance(raw_path, str) and raw_path.strip() else ""
        if not await self._is_git_repo(cwd):
            return {"cwd": str(cwd), "isGitRepo": False, "staged": staged, "diff": ""}

        args = ["diff", "--no-color"]
        if staged:
            args.append("--cached")
        if filter_path:
            args.extend(["--", filter_path])
        res = await to_thread_cancel_safe(run_ui_git_metadata, cwd, *args)
        if res.returncode != 0:
            raise JsonRpcError(INVALID_PARAMS, res.stderr.strip() or "git diff failed")
        return {"cwd": str(cwd), "isGitRepo": True, "staged": staged, "diff": res.stdout}

    async def handle_thread_realtime_list_voices(self, _params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from backend.realtime.protocol import voices

        return voices()

    def _build_realtime_config_for_thread(self, record: Any) -> Any:
        from backend.realtime.session import _realtime_config

        cwd = Path(record.execution_cwd or record.workspace_root or self.default_workspace)
        config = load_config(cwd=cwd)
        llm = config.llm
        selection = dict(getattr(record, "model_selection", None) or {})
        provider = str(selection.get("provider") or llm.provider).strip() or llm.provider
        model = str(selection.get("model") or llm.model).strip() or llm.model
        configured_provider = bool(llm.api_key or llm.default_headers)
        runtime = getattr(self, "model_runtime", None)
        owned_runtime = None
        if runtime is None and provider != llm.provider:
            settings = config.config_layer_stack.effective_config() if config.config_layer_stack is not None else {}
            owned_runtime = ModelRuntime(settings_snapshot=settings, cwd=cwd, native_catalog_initialize=False)
            runtime = owned_runtime
        try:
            if runtime is not None:
                available = runtime.get_provider(provider)
                configured_provider = bool(available.configured) if available is not None else False
                definition = runtime.get_model(provider, model) if model else None
                if definition is not None:
                    spec = runtime.resolve_adapter_spec(provider, model)
                    wire = {
                        "openai-responses": "responses",
                        "openai-completions": "chat",
                        "anthropic-messages": "anthropic",
                    }.get(spec.api, spec.api)
                    llm = replace(
                        llm,
                        provider=provider,
                        model=model,
                        base_url=spec.base_url,
                        api_key=spec.api_key,
                        default_headers=tuple(spec.headers.items()),
                        auth_header=spec.auth_header,
                        proxy_mode=spec.proxy_mode,
                        aws=spec.aws,
                        wire_api=wire,
                    )
        finally:
            if owned_runtime is not None:
                owned_runtime.retire()
        if provider != llm.provider:
            raise ValueError("The realtime thread's selected provider is unavailable")
        if model != llm.model:
            llm = replace(llm, model=model)
        return _realtime_config(config, llm, configured_provider=configured_provider)

    @staticmethod
    def _validate_realtime_existing_call_options(params: Mapping[str, Any]) -> None:
        # codex-rs turn_processor.rs:1250-1278: validate unsupported options for
        # ExistingCall transport before prepare_realtime_conversation_thread / load_thread.
        transport = params.get("transport")
        if not isinstance(transport, Mapping) or transport.get("type") != "existingCall":
            return
        initial_items = params.get("initialItems")
        if params.get("includeStartupContext") is True:
            unsupported_option: str | None = "includeStartupContext"
        elif "prompt" in params:
            # codex-rs protocol/v2/realtime.rs:250-257 & turn_processor.rs:1257:
            # `prompt` uses serde double_option, so explicit null is Some(None)
            # and still rejected on existingCall transport.
            unsupported_option = "prompt"
        elif isinstance(initial_items, list) and len(initial_items) > 0:
            unsupported_option = "initialItems"
        elif params.get("model") is not None:
            unsupported_option = "model"
        elif params.get("voice") is not None:
            unsupported_option = "voice"
        elif params.get("delegationAckFiller") is not None:
            unsupported_option = "delegationAckFiller"
        else:
            unsupported_option = None
        if unsupported_option is not None:
            raise JsonRpcError(
                INVALID_REQUEST,
                f"existingCall transport does not support {unsupported_option}",
            )

    async def handle_thread_realtime_start(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        from datetime import datetime, timezone
        from pydantic import ValidationError
        from backend.agent.context import ContextBuilder
        from backend.realtime.protocol import Start, handoff_delegation_fragment
        from backend.realtime.runtime import RealtimeRuntime
        from backend.realtime.session import startup_context

        self._validate_realtime_existing_call_options(params)
        tid = await self._require_existing_thread(params)
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None or getattr(record, "archived", False):
            raise JsonRpcError(INVALID_PARAMS, f"Thread does not exist or is archived: {tid}")
        # codex-rs turn_processor.rs:1222-1224 -> 1281.
        self._ensure_direct_input_allowed(tid, record)
        try:
            start_params = Start.model_validate(dict(params))
        except ValidationError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc

        try:
            rt_config = await to_thread_cancel_safe(self._build_realtime_config_for_thread, record)
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
        if not rt_config.configured:
            raise JsonRpcError(
                INVALID_REQUEST,
                "The selected provider has no configured realtime endpoint/authentication",
            )

        owner = self.thread_runtime(self._store_id(), tid)
        self._subscribe_thread(tid, session)
        self._loaded_threads.setdefault(tid, 60)
        self._realtime_sessions.pop(tid, None)

        async def _emit(payload: dict[str, Any]) -> None:
            method = str(payload.get("type") or "").strip()
            if not method:
                return
            wire_params = {
                k: copy.deepcopy(v)
                for k, v in payload.items()
                if k not in {"type", "conversation_id", "timestamp"}
            }
            wire_params.setdefault("threadId", tid)
            await self._notify_thread_subscribers(tid, method, wire_params, trigger_session=session)

        async def _commit(item: dict[str, Any]) -> None:
            kind = str(item.get("type") or "")
            message = {
                "id": str(item.get("id") or f"rti_{uuid.uuid4().hex[:12]}"),
                "role": item["role"] if kind == "transcriptSegment" and "role" in item else "assistant",
                "content": item["text"] if kind == "transcriptSegment" and "text" in item else "",
                "blocks": [{"type": "realtime", "item": copy.deepcopy(item)}],
                "timestamp": datetime.now(timezone.utc).isoformat(),
            }
            saved = await to_thread_cancel_safe(self.repository.upsert_transcript_message, tid, message)
            if saved is None:
                raise ValueError("The realtime thread disappeared before its timeline item was saved")

        async def _delegate(prompt_text: str, delegation: Any) -> bool:
            wrapped = handoff_delegation_fragment(prompt_text, getattr(delegation, "transcript_delta", ""))
            active_ids = self._active_turn_ids_for(tid)
            if active_ids:
                target_turn_id = active_ids[-1]
                delegation.turn_id = target_turn_id
                await self.handle_turn_steer(
                    {
                        "threadId": tid,
                        "expectedTurnId": target_turn_id,
                        "input": [{"type": "text", "text": wrapped}],
                    },
                    session,
                )
                return True
            started = await self.handle_turn_start(
                {
                    "threadId": tid,
                    "input": [{"type": "text", "text": wrapped}],
                },
                session,
            )
            turn_obj = started.get("turn") if isinstance(started, Mapping) else None
            if isinstance(turn_obj, Mapping) and turn_obj.get("id"):
                delegation.turn_id = str(turn_obj["id"])
            return False

        async def _record_tail(text: str, identity: str) -> None:
            current = await to_thread_cancel_safe(self.repository.get_conversation, tid)
            if current is None:
                raise ValueError("The realtime thread disappeared before its transcript context was saved")
            builder = ContextBuilder(
                conversation_id=tid,
                workspace_root=current.execution_cwd or current.workspace_root or self.default_workspace,
            )
            builder.load_snapshot(dict(current.context_snapshot or {}))
            builder.append_realtime_transcript_tail(text, identity)
            exported = builder.export_snapshot()
            _carry_app_server_snapshot_keys(getattr(current, "context_snapshot", None), exported)
            committed = await to_thread_cancel_safe(
                self.repository.commit_turn_projection,
                tid,
                assistant_message=None,
                context_snapshot=exported,
                expected_revision=current.revision,
            )
            if committed is None:
                raise ValueError("The realtime thread disappeared before its transcript context was saved")

        def _active_changed() -> None:
            if self._thread_has_active_realtime(tid):
                self._cancel_idle_unload(tid)
            else:
                self._schedule_idle_unload(tid)

        def _track_admission(task: asyncio.Task[Any]) -> None:
            self._spawned_tasks.add(task)
            task.add_done_callback(self._spawned_tasks.discard)
            if not task.done():
                self._cancel_idle_unload(tid)
            task.add_done_callback(lambda _done: _active_changed())

        try:
            runtime = RealtimeRuntime(
                rt_config,
                start_params,
                emit=_emit,
                commit=_commit,
                delegate=_delegate,
                record_tail=_record_tail,
                track_admission=_track_admission,
                startup_context=(
                    rt_config.startup_context
                    if rt_config.startup_context is not None
                    else startup_context(record)
                ),
                active_changed=_active_changed,
            )
        except ValueError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc

        while (previous := getattr(owner, "realtime_runtime", None)) is not None:
            await previous.aclose()
            if getattr(owner, "realtime_runtime", None) is previous:
                owner.realtime_runtime = None
        owner.realtime_runtime = runtime
        runtime.launch()
        return {}

    async def handle_thread_realtime_append_audio(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from pydantic import ValidationError
        from backend.realtime.protocol import AppendAudio

        tid = await self._require_existing_thread(params)
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is not None:
            # codex-rs turn_processor.rs:1222-1224 -> 1349.
            self._ensure_direct_input_allowed(tid, record)
        try:
            parsed = AppendAudio.model_validate(dict(params))
        except ValidationError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        owner = self._thread_runtimes.get((self._store_id(), tid))
        runtime = getattr(owner, "realtime_runtime", None) if owner is not None else None
        if runtime is None or not getattr(runtime, "active", False):
            raise JsonRpcError(INVALID_PARAMS, f"No active realtime session for thread: {tid}")
        try:
            await runtime.append_audio(parsed.audio)
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
        return {}

    async def handle_thread_realtime_append_text(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from pydantic import ValidationError
        from backend.realtime.protocol import AppendText

        tid = await self._require_existing_thread(params)
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is not None:
            # codex-rs turn_processor.rs:1222-1224 -> 1376.
            self._ensure_direct_input_allowed(tid, record)
        try:
            parsed = AppendText.model_validate(dict(params))
        except ValidationError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        owner = self._thread_runtimes.get((self._store_id(), tid))
        runtime = getattr(owner, "realtime_runtime", None) if owner is not None else None
        if runtime is None or not getattr(runtime, "active", False):
            raise JsonRpcError(INVALID_PARAMS, f"No active realtime session for thread: {tid}")
        try:
            await runtime.append_text(parsed.text, parsed.role)
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
        return {}

    async def handle_thread_realtime_append_speech(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from pydantic import ValidationError
        from backend.realtime.protocol import AppendSpeech

        tid = await self._require_existing_thread(params)
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is not None:
            # codex-rs turn_processor.rs:1222-1224 -> 1404.
            self._ensure_direct_input_allowed(tid, record)
        try:
            parsed = AppendSpeech.model_validate(dict(params))
        except ValidationError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        owner = self._thread_runtimes.get((self._store_id(), tid))
        runtime = getattr(owner, "realtime_runtime", None) if owner is not None else None
        if runtime is None or not getattr(runtime, "active", False):
            raise JsonRpcError(INVALID_PARAMS, f"No active realtime session for thread: {tid}")
        try:
            await runtime.append_speech(parsed.text)
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
        return {}

    async def handle_thread_realtime_stop(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from pydantic import ValidationError
        from backend.realtime.protocol import Thread

        tid = await self._require_existing_thread(params)
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is not None:
            # codex-rs turn_processor.rs:1222-1224 -> 1429.
            self._ensure_direct_input_allowed(tid, record)
        try:
            Thread.model_validate(dict(params))
        except ValidationError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        owner = self._thread_runtimes.get((self._store_id(), tid))
        runtime = getattr(owner, "realtime_runtime", None) if owner is not None else None
        if runtime is not None:
            await runtime.aclose()
            if getattr(owner, "realtime_runtime", None) is runtime:
                owner.realtime_runtime = None
        self._realtime_sessions.pop(tid, None)
        return {}

    async def handle_thread_realtime_status(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        tid = await self._require_existing_thread(params)
        owner = self._thread_runtimes.get((self._store_id(), tid))
        runtime = getattr(owner, "realtime_runtime", None) if owner is not None else None
        is_active = bool(runtime is not None and getattr(runtime, "active", False))
        session_info = (
            {
                "realtimeSessionId": runtime.connection.session_id,
                "version": runtime.connection.version,
                "active": is_active,
                "started": bool(getattr(runtime, "started", False)),
            }
            if runtime is not None and is_active
            else None
        )
        return {"threadId": tid, "active": is_active, "session": session_info}

    def _find_live_session_entry(
        self,
        params: Mapping[str, Any],
        session: JsonRpcSession | None = None,
    ) -> tuple[str, dict[str, Any], str]:
        sid = str(params.get("sessionId") or "").strip()
        if not sid:
            raise JsonRpcError(INVALID_PARAMS, "sessionId is required")
        entry = self._spawned_processes.get(sid)
        if entry is not None:
            return sid, entry, "spawned"
        if session is not None:
            entry = self._exec_processes.get((id(session), sid))
            if entry is not None:
                return sid, entry, "exec"
        raise JsonRpcError(INVALID_PARAMS, f"Active live session not found: {sid}")

    @staticmethod
    def _serialize_live_session(sid: str, entry: Mapping[str, Any], kind: str) -> dict[str, Any]:
        proc = entry.get("process")
        pid = getattr(proc, "pid", None) if proc is not None else None
        running = bool(proc is not None and getattr(proc, "returncode", None) is None and not entry.get("terminated"))
        return {
            "sessionId": sid,
            "kind": kind,
            "pid": pid,
            "cwd": str(entry.get("cwd") or ""),
            "running": running,
            "tty": bool(entry.get("tty")),
            "startedAtMs": entry.get("startedAtMs"),
        }

    async def handle_interactive_live_sessions_list(self, _params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        sessions: list[dict[str, Any]] = []
        for sid, entry in self._spawned_processes.items():
            sessions.append(self._serialize_live_session(sid, entry, "spawned"))
        sess_key = id(session)
        for (owner_key, pid), entry in self._exec_processes.items():
            if owner_key == sess_key:
                sessions.append(self._serialize_live_session(pid, entry, "exec"))
        return {"sessions": sessions}

    async def handle_interactive_live_sessions_create(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        sid = str(params.get("sessionId") or "").strip() or f"live_{uuid.uuid4().hex[:12]}"
        raw_command = params.get("command")
        if isinstance(raw_command, str):
            command: Any = shlex.split(raw_command)
        else:
            command = raw_command

        raw_cwd = params.get("cwd")
        cwd_str = str(raw_cwd).strip() if isinstance(raw_cwd, str) and raw_cwd.strip() else str(self.default_workspace)
        tty = params.get("tty", True)
        if not isinstance(tty, bool):
            raise JsonRpcError(INVALID_PARAMS, "tty must be a boolean")

        spawn_params: dict[str, Any] = {
            "processHandle": sid,
            "command": command,
            "cwd": cwd_str,
            "tty": tty,
            "streamStdin": bool(params.get("streamStdin", True)),
            "streamStdoutStderr": bool(params.get("streamStdoutStderr", True)),
        }
        if "size" in params and params["size"] is not None:
            spawn_params["size"] = params["size"]
        if "env" in params and params["env"] is not None:
            spawn_params["env"] = params["env"]
        if "timeoutMs" in params:
            spawn_params["timeoutMs"] = params["timeoutMs"]
        if "outputBytesCap" in params:
            spawn_params["outputBytesCap"] = params["outputBytesCap"]

        await self.handle_process_spawn(spawn_params, session)
        entry = self._spawned_processes.get(sid)
        started_at_ms = int(time.time() * 1000)
        if entry is not None:
            entry["cwd"] = str(Path(cwd_str).expanduser().resolve())
            entry["startedAtMs"] = started_at_ms
        proc = entry.get("process") if entry is not None else None
        return {
            "sessionId": sid,
            "pid": getattr(proc, "pid", None) if proc is not None else None,
            "running": True,
        }

    async def handle_interactive_live_sessions_write(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        sid, entry, _ = self._find_live_session_entry(params, session)
        delta_b64 = params.get("deltaBase64")
        if delta_b64 is None and params.get("dataBase64") is not None:
            delta_b64 = params.get("dataBase64")
        if delta_b64 is None and "text" in params:
            raw_text = params.get("text")
            if not isinstance(raw_text, str):
                raise JsonRpcError(INVALID_PARAMS, "text must be a string")
            delta_b64 = base64.b64encode(raw_text.encode("utf-8")).decode("ascii")
        forwarded = {
            "deltaBase64": delta_b64,
            "closeStdin": bool(params.get("closeStdin", False)),
        }
        return await self._write_process_stdin_entry(
            entry,
            missing_msg=f"Active live session not found: {sid}",
            params=forwarded,
        )

    async def handle_interactive_live_sessions_resize(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        sid, entry, _ = self._find_live_session_entry(params, session)
        return self._resize_process_pty_entry(
            entry,
            missing_msg=f"Active live session not found: {sid}",
            raw_size=params.get("size"),
        )

    async def handle_interactive_live_sessions_terminate(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        sid, entry, kind = self._find_live_session_entry(params, session)
        self._terminate_exec_entry(entry)
        if kind == "spawned":
            if self._spawned_processes.get(sid) is entry:
                self._spawned_processes.pop(sid, None)
        else:
            proc_key = (id(session), sid)
            if self._exec_processes.get(proc_key) is entry:
                self._exec_processes.pop(proc_key, None)
        return {"sessionId": sid, "terminated": True}
