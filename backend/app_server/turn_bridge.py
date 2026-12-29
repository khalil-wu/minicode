"""Turn execution and Codex v2 notification/approval projection for app-server."""
from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Mapping, Sequence
import copy
from dataclasses import dataclass, field, replace
import json
import logging
from pathlib import Path
import re
import time
from typing import TYPE_CHECKING, Any, Callable
import uuid

if TYPE_CHECKING:
    from backend.agent.model_execution import ModelExecutionSnapshot
    from backend.agent.review_task import ReviewRequest
    from backend.app_server.service import AppServerService
    from backend.config import AppConfig
    from backend.llm.base import LLMAdapter
    from backend.llm.model_runtime import ModelRuntime

from backend.agent.message import MESSAGE_PHASES
from backend.tools.toolsets import SOURCE_V1_COORDINATION_TOOLS, SOURCE_V2_COORDINATION_TOOLS
from backend.agent.provider_protocol import update_responses_client_metadata
from backend.llm.responses_metadata import responses_review_metadata, routes_approval_policy_to_guardian
from backend.mcp.codex_json_schema import ToolInputSchemaError, parse_tool_input_schema
from backend.agent.turn_input import TurnInput, TurnInputQueue
from backend.agent.turn_state import complete_agent_message_block, content_from_blocks, record_user_input_block
from backend.async_cleanup import to_thread_cancel_safe
from backend.conversations.multi_agent_version import multi_agent_version_from_snapshot
from backend.conversations.public_projection import project_guardian_abort_error
from backend.ids import new_uuid7
from .dynamic_tools import dynamic_tool_registrations
from .protocol import JsonRpcSession, v2_turn_error
from .thread_rollout import session_source_kind, thread_turn_responses_metadata

logger = logging.getLogger(__name__)


_COMMAND_TOOLS = frozenset({
    "run_command",
    "bash",
    "shell",
    "exec_command",
    "write_stdin",
    "commandexecution",
})
_FILE_CHANGE_TOOLS = frozenset({
    "apply_patch",
    "write_file",
    "edit_file",
    "file_change",
    "filechange",
})
_WEB_SEARCH_TOOLS = frozenset({"web_search", "websearch", "web__run", "web.run"})
_IMAGE_VIEW_TOOLS = frozenset({"view_image", "imageview"})
_IMAGE_GENERATION_TOOLS = frozenset({"generate_image", "image_gen:imagegen", "imagegen", "imagegeneration"})
_MCP_BRIDGE_TOOLS = frozenset({
    "list_mcp_resources",
    "read_mcp_resource",
    "list_mcp_resource_templates",
    "mcpToolCall",
    "mcptoolcall",
})
_COLLAB_AGENT_TOOL_MAP: dict[str, str] = {
    "multi_agent_v1__spawn_agent": "spawnAgent",
    "multi_agent_v1__wait_agent": "wait",
    "spawn_agent": "spawnAgent",
    "spawnagent": "spawnAgent",
    "send_input": "sendInput",
    "sendinput": "sendInput",
    "resume_agent": "resumeAgent",
    "resumeagent": "resumeAgent",
    "wait": "wait",
    "wait_agent": "wait",
    "waitagent": "wait",
    "close_agent": "closeAgent",
    "closeagent": "closeAgent",
    "send_message": "sendMessage",
    "sendmessage": "sendMessage",
    "followup_task": "followupTask",
    "followuptask": "followupTask",
    "interrupt_agent": "interruptAgent",
    "interruptagent": "interruptAgent",
    "list_agents": "listAgents",
    "listagents": "listAgents",
}
_SANDBOX_ALIASES = {
    "read-only": "read-only",
    "readonly": "read-only",
    "workspace-write": "workspace-write",
    "workspacewrite": "workspace-write",
    "danger-full-access": "danger-full-access",
    "dangerfullaccess": "danger-full-access",
    "external-sandbox": "external-sandbox",
    "externalsandbox": "external-sandbox",
}
_PENDING_TURN_CLOSE_TASKS: set[asyncio.Task[Any]] = set()


@dataclass
class ActiveTurn:
    thread_id: str
    turn_id: str
    cancel_event: asyncio.Event
    task: asyncio.Task[None] | None = None
    steer_queue: list[str] = field(default_factory=list)
    turn_input_queue: TurnInputQueue = field(default_factory=TurnInputQueue)
    accepting_steer: bool = True
    termination_reason: str = ""
    cwd: Path | None = None
    session: JsonRpcSession | None = None
    interrupt_dispatched: bool = False
    interrupt_requested: bool = False
    interrupt_hook_fired: bool = False
    finalizing: bool = False
    run_context: Any | None = None
    completed_event: asyncio.Event = field(default_factory=asyncio.Event)
    context_builder: Any | None = None
    sdk_session: Any | None = None
    live_settings: dict[str, Any] = field(default_factory=dict)
    pending_settings_updates: list[dict[str, Any]] = field(default_factory=list)
    drained_pending_inputs: list[Any] = field(default_factory=list)
    output_schema: dict[str, Any] | None = None
    turn_settings_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    task_kind: str = "regular"
    awaiting_runner: bool = False
    run_id: str = ""
    suspended: bool = False
    suppress_terminal_events: bool = False
    flush_persistence: Callable[[], Awaitable[None]] | None = None
    apply_dynamic_tools: Callable[[list[dict[str, Any]]], None] | None = None
    pending_patch_approvals: dict[str, tuple[str, asyncio.Future[dict[str, Any]], asyncio.Task[Any] | None]] = field(default_factory=dict)
    pending_network_approvals: dict[str, tuple[str | int, asyncio.Future[dict[str, Any]], asyncio.Task[Any] | None]] = field(default_factory=dict)
    pending_elicitations: dict[str, tuple[str | int, asyncio.Future[dict[str, Any]], asyncio.Task[Any] | None]] = field(default_factory=dict)
    resolved_rpc_request_ids: set[str | int] = field(default_factory=set)
    initial_input_state: dict[str, Any] = field(default_factory=dict)
    item_started_at_ms: dict[str, int] = field(default_factory=dict)
    live_tool_items: dict[str, dict[str, Any]] = field(default_factory=dict)
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    auxiliary_shell_tasks: set[asyncio.Task[None]] = field(default_factory=set)
    aborted_shell_items: list[dict[str, Any]] = field(default_factory=list)

    app_server: AppServerService | None = field(default=None, repr=False, compare=False)

    def include_live_tool_items(self, items: list[dict[str, Any]]) -> None:
        """Merge pending tools by creation order only into a running resume reply."""
        pending = copy.deepcopy(self.live_tool_items)
        for index, item in enumerate(items):
            if item["id"] in pending:
                items[index] = pending.pop(item["id"])
        if pending:
            order = {key: n for n, key in enumerate(self.item_started_at_ms)}
            for key, item in pending.items():
                # Another call can finish while an earlier one still awaits its client.
                pos = next((n for n, other in enumerate(items)
                            if order.get(other["id"], -1) > order[key]), len(items))
                items.insert(pos, item)


_HIDDEN_VISIBILITIES = frozenset({"debug", "hidden", "internal", "redacted"})
_STRICT_HIDDEN_VISIBILITIES = frozenset({"hidden", "internal", "redacted"})


def _is_hidden_visibility(data: Mapping[str, Any] | None) -> bool:
    if not isinstance(data, Mapping):
        return False
    if data.get("private_model_only") is True:
        return True
    visibility = str(data.get("visibility") or "").strip().lower()
    return visibility in _HIDDEN_VISIBILITIES


def _resolve_tool_result_visibility(
    prior: Mapping[str, Any],
    data: Mapping[str, Any],
) -> tuple[str, bool, bool]:
    """Compute (visibility, private_model_only, hidden) for a completed tool_result.

    A debug-only tool call can escalate to ``timeline`` on failure (matching
    history recovery in AppServerService), whereas ``private_model_only`` and
    strictly hidden visibilities (``hidden``, ``internal``, ``redacted``) never
    become visible on the live stream or in saved history.
    """
    prior_visibility = str(prior.get("visibility") or "").strip().lower()
    result_visibility = str(data.get("visibility") or "").strip().lower()
    tool_private_only = bool(prior.get("private_model_only")) or (data.get("private_model_only") is True)
    if prior_visibility in _STRICT_HIDDEN_VISIBILITIES:
        effective_visibility = prior_visibility
    else:
        effective_visibility = result_visibility or prior_visibility
    if tool_private_only:
        return effective_visibility, True, True
    if effective_visibility in _HIDDEN_VISIBILITIES:
        return effective_visibility, False, True
    if not effective_visibility and bool(prior.get("hidden")):
        return effective_visibility, False, True
    return effective_visibility, False, False


def normalize_sandbox_mode(raw: Any) -> str:
    """Normalize Codex v2 sandbox string/object tokens to canonical sandbox modes."""
    mode, _ = normalize_sandbox_policy(raw)
    return mode


def normalize_sandbox_policy(raw: Any) -> tuple[str, dict[str, Any] | None]:
    """Validate and normalize Codex v2 sandboxPolicy object or string into `(mode, structured_policy)`."""
    if raw is None or raw == "":
        return "", None
    structured: dict[str, Any] | None = None
    raw_mode = raw
    if isinstance(raw, Mapping):
        raw_mode = raw.get("type") if raw.get("type") is not None else raw.get("mode")
        if raw_mode is None or raw_mode == "":
            raise ValueError("sandboxPolicy object must define 'type'")
    if not isinstance(raw_mode, str):
        raise ValueError(f"Unsupported sandbox mode: {raw_mode!r}")
    token = raw_mode.strip().lower().replace("_", "-")
    normalized = _SANDBOX_ALIASES.get(token)
    if normalized is None:
        raise ValueError(f"Unsupported sandbox mode: {raw_mode!r}")
    if isinstance(raw, Mapping):
        structured = {"mode": normalized}
        raw_type = str(raw.get("type") or "").strip()
        if raw_type:
            structured["type"] = raw_type
        if normalized == "workspace-write":
            raw_roots = raw.get("writableRoots") if "writableRoots" in raw else raw.get("writable_roots")
            if raw_roots is not None:
                if not isinstance(raw_roots, list) or not all(isinstance(item, str) and item.strip() for item in raw_roots):
                    raise ValueError("sandboxPolicy.writableRoots must be an array of non-empty strings")
                structured["writable_roots"] = [item.strip() for item in raw_roots]
            for camel, snake in (
                ("networkAccess", "network_access"),
                ("excludeTmpdirEnvVar", "exclude_tmpdir_env_var"),
                ("excludeSlashTmp", "exclude_slash_tmp"),
            ):
                if camel in raw or snake in raw:
                    val = raw[camel] if camel in raw else raw[snake]
                    if val is not None:
                        if not isinstance(val, bool):
                            raise ValueError(f"sandboxPolicy.{camel} must be a boolean")
                        structured[snake] = val
            raw_ro = raw.get("readOnlyAccess") if "readOnlyAccess" in raw else raw.get("read_only_access")
            if raw_ro is not None:
                structured["read_only_access"] = _normalize_read_only_access_payload(raw_ro)
        elif normalized == "read-only":
            if "networkAccess" in raw or "network_access" in raw:
                val = raw["networkAccess"] if "networkAccess" in raw else raw["network_access"]
                if val is not None:
                    if not isinstance(val, bool):
                        raise ValueError("sandboxPolicy.networkAccess must be a boolean for readOnly")
                    structured["network_access"] = val
            raw_ro = (
                raw.get("access")
                if "access" in raw
                else (raw.get("readOnlyAccess") if "readOnlyAccess" in raw else raw.get("read_only_access"))
            )
            if raw_ro is not None:
                structured["read_only_access"] = _normalize_read_only_access_payload(raw_ro)
        elif normalized == "external-sandbox":
            if "networkAccess" in raw or "network_access" in raw:
                val = raw["networkAccess"] if "networkAccess" in raw else raw["network_access"]
                if val is not None:
                    if isinstance(val, bool):
                        structured["network_access"] = "enabled" if val else "restricted"
                    elif isinstance(val, str) and val.strip().lower() in {"enabled", "restricted"}:
                        structured["network_access"] = val.strip().lower()
                    else:
                        raise ValueError("sandboxPolicy.networkAccess must be 'enabled' or 'restricted'")
    return normalized, structured


_ALLOWED_READ_ONLY_ACCESS_TYPES: frozenset[str] = frozenset(
    {"fullAccess", "full-access", "full_access", "restricted"}
)


def _normalize_read_only_access_payload(raw_ro: Any) -> Any:
    if raw_ro is None:
        return None
    if isinstance(raw_ro, str):
        stripped = raw_ro.strip()
        if stripped not in _ALLOWED_READ_ONLY_ACCESS_TYPES:
            raise ValueError(
                f"sandboxPolicy.readOnlyAccess must be one of {sorted(_ALLOWED_READ_ONLY_ACCESS_TYPES)}"
            )
        return stripped
    if not isinstance(raw_ro, Mapping):
        raise ValueError("sandboxPolicy.readOnlyAccess must be a string or object")
    normalized: dict[str, Any] = {}
    raw_type = str(raw_ro.get("type") or raw_ro.get("mode") or "").strip()
    if raw_type:
        if raw_type not in _ALLOWED_READ_ONLY_ACCESS_TYPES:
            raise ValueError(
                f"sandboxPolicy.readOnlyAccess.type must be one of {sorted(_ALLOWED_READ_ONLY_ACCESS_TYPES)}"
            )
        normalized["type"] = raw_type
    if "includePlatformDefaults" in raw_ro or "include_platform_defaults" in raw_ro:
        val = (
            raw_ro["includePlatformDefaults"]
            if "includePlatformDefaults" in raw_ro
            else raw_ro["include_platform_defaults"]
        )
        if not isinstance(val, bool):
            raise ValueError("sandboxPolicy.readOnlyAccess.includePlatformDefaults must be a boolean")
        normalized["include_platform_defaults"] = val
    if "readableRoots" in raw_ro or "readable_roots" in raw_ro:
        roots = (
            raw_ro["readableRoots"]
            if "readableRoots" in raw_ro
            else raw_ro["readable_roots"]
        )
        if not isinstance(roots, list) or not all(isinstance(item, str) and item.strip() for item in roots):
            raise ValueError("sandboxPolicy.readOnlyAccess.readableRoots must be an array of non-empty strings")
        normalized["readable_roots"] = [item.strip() for item in roots]
    for key, value in raw_ro.items():
        if key not in {
            "type",
            "mode",
            "includePlatformDefaults",
            "include_platform_defaults",
            "readableRoots",
            "readable_roots",
        }:
            normalized[key] = copy.deepcopy(value)
    return normalized


def resolve_thread_sandbox_policy(
    params: dict[str, Any] | None = None,
    *,
    existing_record: Any | None = None,
) -> dict[str, Any] | None:
    """Resolve and validate structured sandboxPolicy override from params or persisted policy."""
    params = params or {}
    if "sandboxPolicy" in params and params["sandboxPolicy"] is not None:
        _, structured = normalize_sandbox_policy(params["sandboxPolicy"])
        return structured
    if "sandbox" in params and params["sandbox"] is not None and params["sandbox"] != "":
        _, structured = normalize_sandbox_policy(params["sandbox"])
        return structured
    snapshot = getattr(existing_record, "context_snapshot", None) if existing_record is not None else None
    stored = snapshot.get("app_server_policy") if isinstance(snapshot, Mapping) else None
    if isinstance(stored, Mapping) and isinstance(stored.get("sandbox_policy"), Mapping):
        return copy.deepcopy(dict(stored["sandbox_policy"]))
    return None


def normalize_approval_policy(raw: Any) -> str | dict[str, Any]:
    """Validate and normalize Codex v2 approvalPolicy values."""
    if raw is None or raw == "":
        return ""
    from backend.permissions.approval_policy import ApprovalPolicy

    return ApprovalPolicy.parse(raw, label="approvalPolicy").to_wire()


def resolve_thread_instruction_overrides(
    params: dict[str, Any] | None = None,
    *,
    existing_record: Any | None = None,
) -> dict[str, str]:
    """Preserve or update stored baseInstructions, developerInstructions, and personality."""
    data = params or {}
    snapshot = getattr(existing_record, "context_snapshot", None) if existing_record is not None else None
    stored = snapshot.get("app_server_policy") if isinstance(snapshot, dict) else None
    stored = stored if isinstance(stored, dict) else {}

    resolved: dict[str, str] = {}
    for wire_key, stored_key in (
        ("baseInstructions", "base_instructions"),
        ("developerInstructions", "developer_instructions"),
        ("personality", "personality"),
    ):
        if wire_key in data and data[wire_key] is not None:
            raw_val = data[wire_key]
            if not isinstance(raw_val, str):
                raise ValueError(f"{wire_key} must be a string")
            if wire_key == "personality":
                cleaned = raw_val.strip()
                if cleaned:
                    resolved[stored_key] = cleaned
            else:
                resolved[stored_key] = raw_val
        elif isinstance(stored.get(stored_key), str):
            resolved[stored_key] = stored[stored_key]
    return resolved


def resolve_model_override_params(
    params: dict[str, Any] | None = None,
    *,
    cwd: Path | None = None,
) -> dict[str, str]:
    """Validate and resolve camelCase/legacy model, provider, and effort overrides."""
    from backend.config import SettingsError, get_provider_profile_settings
    from backend.config_helpers import _load_effective_settings_json, _normalize_provider
    from backend.llm.oss_providers import lookup_configured_model_provider_entry

    data = params or {}
    raw_collab = data.get("collaborationMode")
    collab_settings = (
        raw_collab.get("settings")
        if isinstance(raw_collab, dict) and isinstance(raw_collab.get("settings"), dict)
        else {}
    )
    model = str(data.get("model") or collab_settings.get("model") or "").strip()
    raw_model_provider = str(data.get("modelProvider") or "").strip()
    raw_legacy_provider = str(data.get("provider") or "").strip()
    if raw_model_provider and raw_legacy_provider:
        if raw_model_provider.lower() != raw_legacy_provider.lower():
            raise ValueError("Conflicting modelProvider and provider parameters")
    raw_provider = raw_model_provider or raw_legacy_provider
    provider = ""
    if raw_provider:
        try:
            provider = _normalize_provider(raw_provider)
        except SettingsError as exc:
            # Codex config::Config resolves model_provider in the thread's
            # merged model_providers map, before creating its model client.
            settings = (
                _load_effective_settings_json(cwd=cwd)
                if cwd is not None
                else _load_effective_settings_json()
            )
            configured = lookup_configured_model_provider_entry(raw_provider, settings)
            if configured is not None:
                provider = configured[0]
            else:
                profile = get_provider_profile_settings(raw_provider, settings, resolve_credentials=False)
                if profile is not None:
                    provider = profile["profile_id"]
                else:
                    raise ValueError(str(exc)) from exc
    raw_effort = str(data.get("effort") or "").strip()
    raw_reasoning_effort = str(data.get("reasoningEffort") or "").strip()
    if raw_effort and raw_reasoning_effort and raw_effort.lower() != raw_reasoning_effort.lower():
        raise ValueError("Conflicting effort and reasoningEffort parameters")
    collab_effort = str(
        collab_settings.get("reasoning_effort") or collab_settings.get("reasoningEffort") or ""
    ).strip()
    reasoning_effort = raw_effort or raw_reasoning_effort or collab_effort

    resolved: dict[str, str] = {}
    if model:
        resolved["model"] = model
    if provider:
        resolved["provider"] = provider
    if reasoning_effort:
        resolved["reasoning_effort"] = reasoning_effort
    return resolved


def resolve_thread_policy(
    params: dict[str, Any] | None = None,
    *,
    existing_record: Any | None = None,
) -> tuple[str, str | dict[str, Any], str]:
    """Derive `(permission_mode, approval_policy, sandbox_mode)` independently."""
    from backend.permissions.checker import normalize_permission_mode_token

    params = params or {}
    snapshot = getattr(existing_record, "context_snapshot", None) if existing_record is not None else None
    stored = snapshot.get("app_server_policy") if isinstance(snapshot, dict) else None
    stored = stored if isinstance(stored, dict) else {}

    has_approval_override = "approvalPolicy" in params and params["approvalPolicy"] is not None and params["approvalPolicy"] != ""
    has_sandbox_override = (
        ("sandboxPolicy" in params and params["sandboxPolicy"] is not None)
        or ("sandbox" in params and params["sandbox"] is not None and params["sandbox"] != "")
    )
    has_policy_override = has_approval_override or has_sandbox_override

    raw_approval = params["approvalPolicy"] if has_approval_override else stored.get("approval_policy")
    if "sandboxPolicy" in params and params["sandboxPolicy"] is not None:
        raw_sandbox = params["sandboxPolicy"]
    elif "sandbox" in params and params["sandbox"] is not None and params["sandbox"] != "":
        raw_sandbox = params["sandbox"]
    else:
        raw_sandbox = stored.get("sandbox_mode")

    approval_policy = normalize_approval_policy(raw_approval)
    sandbox_mode = normalize_sandbox_mode(raw_sandbox)

    explicit_perm = ""
    raw_perm_mode = params.get("permissionMode")
    if raw_perm_mode is not None and str(raw_perm_mode).strip():
        explicit_perm = normalize_permission_mode_token(str(raw_perm_mode))
    elif (
        existing_record is not None
        and not has_policy_override
        and getattr(existing_record, "permission_mode", None)
    ):
        explicit_perm = normalize_permission_mode_token(str(existing_record.permission_mode))

    if not sandbox_mode:
        if explicit_perm == "bypass":
            sandbox_mode = "danger-full-access"
        elif explicit_perm == "plan":
            sandbox_mode = "read-only"
        else:
            sandbox_mode = "workspace-write"

    if not approval_policy:
        approval_policy = "never" if explicit_perm == "bypass" else "on-request"

    if sandbox_mode == "read-only":
        permission_mode = "plan"
    elif sandbox_mode in {"danger-full-access", "external-sandbox"} and (
        approval_policy == "never" or explicit_perm == "bypass"
    ):
        permission_mode = "bypass"
    elif explicit_perm == "auto":
        permission_mode = "auto"
    else:
        permission_mode = "confirm"

    return permission_mode, approval_policy, sandbox_mode


def build_thread_permission_context(
    record: Any | None,
    params: dict[str, Any] | None,
    *,
    permission_checker: Any,
    cwd: Path,
    thread_id: str,
) -> Any:
    """Construct PermissionContext with independent approval_policy and sandbox_mode."""
    mode, approval_policy, sandbox_mode = resolve_thread_policy(
        params,
        existing_record=record,
    )
    sandbox_policy_override = resolve_thread_sandbox_policy(
        params,
        existing_record=record,
    )
    context = permission_checker.build_context(
        mode=mode,
        approval_policy=approval_policy,
        sandbox_mode=sandbox_mode,
        sandbox_policy_override=sandbox_policy_override,
    )
    return replace(context, conversation_id=thread_id, workspace_root=cwd)


def map_tool_name_to_v2_item_type(tool_name: str) -> str:
    """Map MiniCode tool names to Codex app-server v2 ThreadItem types."""
    normalized = str(tool_name or "").strip()
    lowered = normalized.lower()
    if lowered in _COMMAND_TOOLS:
        return "commandExecution"
    if lowered in _FILE_CHANGE_TOOLS:
        return "fileChange"
    if lowered in _IMAGE_VIEW_TOOLS:
        return "imageView"
    if lowered in _IMAGE_GENERATION_TOOLS:
        return "imageGeneration"
    if lowered in _WEB_SEARCH_TOOLS:
        return "webSearch"
    if lowered in _COLLAB_AGENT_TOOL_MAP:
        return "collabAgentToolCall"
    if normalized.startswith("mcp__") or lowered in _MCP_BRIDGE_TOOLS or normalized in _MCP_BRIDGE_TOOLS:
        return "mcpToolCall"
    return "dynamicToolCall"


def _extract_image_view_path(
    args: dict[str, Any] | None,
    data: dict[str, Any] | None,
    output_text: str,
) -> str:
    """Resolve the displayed image path from view_image result metadata or args."""
    if isinstance(data, dict):
        output_files = data.get("output_files") or data.get("outputFiles")
        if isinstance(output_files, list):
            for entry in output_files:
                if isinstance(entry, dict):
                    candidate = str(entry.get("path") or "").strip()
                    if candidate:
                        return candidate
                elif isinstance(entry, str) and entry.strip():
                    return entry.strip()
    if isinstance(args, dict):
        for key in ("path", "file_path", "filePath", "image_path", "imagePath"):
            candidate = str(args.get(key) or "").strip()
            if candidate:
                return candidate
    stripped = str(output_text or "").strip()
    if stripped.startswith("Loaded image: "):
        return stripped[len("Loaded image: "):].strip()
    if isinstance(data, dict):
        display_summary = str(data.get("display_summary") or data.get("displaySummary") or "").strip()
        if display_summary and display_summary.lower() not in {"view image", "view_image"}:
            return display_summary
    return ""


def set_message_wire_defaults(item: dict[str, Any]) -> None:
    """Codex v2 serializes missing optional fields on live and timeline messages."""
    if item.get("type") == "agentMessage":
        for field in ("moderation", "phase", "memoryCitation", "delivery", "questions"):
            item.setdefault(field, None)
    elif item.get("type") == "userMessage":
        item.setdefault("clientId", None)
        for part in item.get("content", []):
            if isinstance(part, dict) and part.get("type") == "text":
                part.setdefault("text_elements", [])


def build_v2_user_item(msg: Mapping[str, Any], msg_id: str) -> dict[str, Any]:
    """Render the same UserMessageItem for turn events and replayed history."""
    parts: list[dict[str, Any]] = []
    content = msg.get("content")
    if isinstance(content, list):
        for part in content:
            if isinstance(part, dict):
                parts.append(copy.deepcopy(part))
            elif isinstance(part, str) and part:
                parts.append({"type": "text", "text": part})
    elif content is not None and str(content):
        parts.append({"type": "text", "text": str(content)})
    parts.extend(dict(a) for a in msg.get("attachments") or ()
                 if isinstance(a, dict) and a.get("type") in {"image", "localImage"})
    for skill in msg.get("skills") or ():
        if isinstance(skill, dict) and (path := str(skill.get("path") or "").strip()):
            parts.append({"type": "skill", "name": str(skill.get("name") or "").strip(), "path": path})
    item = {"id": msg_id, "type": "userMessage", "content": parts or [{"type": "text", "text": ""}]}
    if msg.get("client_user_message_id"):
        item["clientId"] = msg["client_user_message_id"]
    if msg.get("completed_at") is not None:
        item.update(startedAtMs=msg.get("timestamp"), completedAtMs=msg["completed_at"])
        set_message_wire_defaults(item)
    return item


def _turn_summary_items(status: str, completed: list[dict[str, Any]]) -> list[dict[str, Any]]:
    # thread_state.rs::track_current_turn_event starts with an empty summary,
    # including after recovery. Earlier items remain in the persisted history.
    if status == "completed":
        for item in reversed(completed):
            if (item.get("type") == "agentMessage" and item.get("phase") in (None, "final_answer")
                    and isinstance(item.get("text"), str) and item["text"].strip()):
                return [copy.deepcopy(item)]
    return []


def _agent_message_phase(raw_item: Mapping[str, Any] | None) -> str:
    if not isinstance(raw_item, Mapping):
        return ""
    phase = str(raw_item.get("phase") or raw_item.get("response_message_phase") or "").strip().lower()
    return phase if phase in MESSAGE_PHASES else ""


def _agent_message_source(raw_item: Mapping[str, Any] | None) -> str:
    phase = _agent_message_phase(raw_item)
    if phase == "commentary":
        return "commentary"
    if phase == "partial_answer":
        return "partial_answer"
    if isinstance(raw_item, Mapping):
        source = str(raw_item.get("source") or "").strip().lower()
        if source in {"model_final", "reply", "partial", "commentary"}:
            return source
    return "model_final"


def _build_v2_agent_message_item(
    msg_id: str,
    text: str,
    raw_item: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    item: dict[str, Any] = {
        "id": msg_id,
        "type": "agentMessage",
        "text": text,
    }
    if isinstance(raw_item, Mapping):
        if raw_item.get("phase") is not None:
            item["phase"] = raw_item["phase"]
        if raw_item.get("delivery") is not None:
            item["delivery"] = raw_item["delivery"]
        if raw_item.get("questions") is not None:
            item["questions"] = copy.deepcopy(raw_item["questions"])
    return item


_SUBAGENT_ACTIVITY_KINDS: dict[str, str] = {
    "started": "started",
    "spawned": "started",
    "running": "started",
    "interacted": "interacted",
    "steered": "interacted",
    "sent_input": "interacted",
    "interrupted": "interrupted",
    "cancelled": "interrupted",
    "canceled": "interrupted",
    "completed": "completed",
    "finished": "completed",
    "closed": "completed",
    "failed": "completed",
}


def build_v2_hook_prompt_item(
    item_id: str,
    fragments: Sequence[Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    """Build 1:1 Codex v2 `ThreadItem::HookPrompt` (`v2/item.rs:351`)."""
    norm_fragments: list[dict[str, str]] = []
    for frag in fragments or ():
        if not isinstance(frag, Mapping):
            continue
        text = str(frag.get("text") or frag.get("content") or "")
        hook_run_id = str(frag.get("hookRunId") or frag.get("hook_run_id") or frag.get("run_id") or "").strip()
        if text or hook_run_id:
            norm_fragments.append({"text": text, "hookRunId": hook_run_id})
    return {
        "id": str(item_id),
        "type": "hookPrompt",
        "fragments": norm_fragments,
    }


def build_v2_function_call_output_item(
    item_id: str,
    name: str,
    output: Any,
    *,
    namespace: str | None = None,
) -> dict[str, Any]:
    """Build 1:1 Codex v2 `ThreadItem::FunctionCallOutput` (`v2/item.rs:373`)."""
    if isinstance(output, (str, list)):
        norm_output: Any = copy.deepcopy(output)
    elif output is None:
        norm_output = ""
    else:
        norm_output = json.dumps(output, ensure_ascii=False)
    clean_ns = str(namespace).strip() if isinstance(namespace, str) and namespace.strip() else None
    return {
        "id": str(item_id),
        "type": "functionCallOutput",
        "name": str(name or ""),
        "namespace": clean_ns,
        "output": norm_output,
    }


def build_v2_subagent_activity_item(
    item_id: str,
    kind: str,
    agent_thread_id: str,
    agent_path: str,
    *,
    model: str | None = None,
    reasoning_effort: str | None = None,
) -> dict[str, Any]:
    """Build 1:1 Codex v2 `ThreadItem::SubAgentActivity` (`v2/item.rs:504`)."""
    norm_kind = _SUBAGENT_ACTIVITY_KINDS.get(str(kind or "").strip().lower(), "started")
    clean_model = str(model).strip() if isinstance(model, str) and model.strip() else None
    clean_effort = str(reasoning_effort).strip() if isinstance(reasoning_effort, str) and reasoning_effort.strip() else None
    return {
        "id": str(item_id),
        "type": "subAgentActivity",
        "kind": norm_kind,
        "agentThreadId": str(agent_thread_id or ""),
        "agentPath": str(agent_path or ""),
        "model": clean_model,
        "reasoningEffort": clean_effort,
    }


def build_v2_entered_review_mode_item(item_id: str, review: str) -> dict[str, Any]:
    """Build 1:1 Codex v2 `ThreadItem::EnteredReviewMode` (`v2/item.rs:525`)."""
    return {
        "id": str(item_id),
        "type": "enteredReviewMode",
        "review": str(review or ""),
    }


def build_v2_exited_review_mode_item(item_id: str, review: str) -> dict[str, Any]:
    """Build 1:1 Codex v2 `ThreadItem::ExitedReviewMode` (`v2/item.rs:531`)."""
    return {
        "id": str(item_id),
        "type": "exitedReviewMode",
        "review": str(review or ""),
    }


def _extract_patch_diff_lines(patch: str, prefix: str) -> str:
    """Reconstruct added or deleted file body from a unified diff chunk."""
    lines: list[str] = []
    no_trailing_newline = False
    for line in str(patch or "").splitlines():
        if line.startswith("--- ") or line.startswith("+++ ") or line.startswith("@@"):
            continue
        if line == "\\ No newline at end of file":
            no_trailing_newline = True
            continue
        if line.startswith(prefix):
            lines.append(line[1:])
    if not lines:
        return ""
    body = "\n".join(lines)
    return body if no_trailing_newline else body + "\n"


def _patch_text_to_v2_changes(patch_text: str) -> list[dict[str, Any]]:
    """Build Codex v2 FileUpdateChange list from apply_patch input text."""
    if not isinstance(patch_text, str) or not patch_text.strip():
        return []
    try:
        import difflib
        from backend.tools.apply_patch_parser import ChangeKind, parse_patch

        parsed = parse_patch(patch_text)
    except Exception:
        return []
    changes: list[dict[str, Any]] = []
    for entry in parsed:
        if entry.kind == ChangeKind.ADD:
            changes.append({
                "path": entry.path,
                "kind": {"type": "add"},
                "diff": str(entry.new_content or ""),
            })
        elif entry.kind == ChangeKind.DELETE:
            changes.append({
                "path": entry.path,
                "kind": {"type": "delete"},
                "diff": "",
            })
        elif entry.kind == ChangeKind.UPDATE:
            hunk_parts: list[str] = []
            for hunk in entry.hunks:
                diff_lines = list(
                    difflib.unified_diff(
                        hunk.old_lines,
                        hunk.new_lines,
                        fromfile=f"a/{entry.path}",
                        tofile=f"b/{entry.move_to or entry.path}",
                        lineterm="",
                    )
                )
                if diff_lines:
                    hunk_parts.append("\n".join(diff_lines))
            changes.append({
                "path": entry.path,
                "kind": {"type": "update", "move_path": entry.move_to},
                "diff": "\n".join(hunk_parts),
            })
    changes.sort(key=lambda item: str(item.get("path") or ""))
    return changes


def _structured_diff_to_v2_changes(diff_payload: Mapping[str, Any] | None) -> list[dict[str, Any]]:
    """Convert committed structured diff (`tool_result.diff`) to Codex FileUpdateChange items."""
    if not isinstance(diff_payload, Mapping):
        return []
    raw_files = diff_payload.get("files")
    if not isinstance(raw_files, list):
        return []
    changes: list[dict[str, Any]] = []
    for entry in raw_files:
        if not isinstance(entry, Mapping):
            continue
        file_path = str(entry.get("path") or "").strip()
        if not file_path:
            continue
        status = str(entry.get("status") or "modified").strip().lower()
        patch = str(entry.get("patch") or "")
        if status == "added":
            changes.append({
                "path": file_path,
                "kind": {"type": "add"},
                "diff": _extract_patch_diff_lines(patch, "+"),
            })
        elif status == "deleted":
            changes.append({
                "path": file_path,
                "kind": {"type": "delete"},
                "diff": _extract_patch_diff_lines(patch, "-"),
            })
        else:
            raw_old_path = str(entry.get("old_path") or "").strip()
            is_rename = bool(raw_old_path and raw_old_path != file_path) or (
                status == "renamed" and bool(raw_old_path)
            )
            source_path = raw_old_path if is_rename else file_path
            move_path = file_path if is_rename else None
            changes.append({
                "path": source_path,
                "kind": {
                    "type": "update",
                    "move_path": move_path,
                },
                "diff": patch,
            })
    changes.sort(key=lambda item: str(item.get("path") or ""))
    return changes


def _build_web_search_action(arg_map: Mapping[str, Any], query: str) -> dict[str, Any]:
    raw_action = arg_map.get("action")
    if isinstance(raw_action, Mapping) and raw_action.get("type"):
        return copy.deepcopy(dict(raw_action))
    url = str(arg_map.get("url") or "").strip()
    pattern = str(arg_map.get("pattern") or "").strip()
    if url and pattern:
        return {"type": "findInPage", "url": url, "pattern": pattern}
    if url and not query:
        return {"type": "openPage", "url": url}
    queries = arg_map.get("queries")
    action: dict[str, Any] = {"type": "search", "query": query or None}
    if isinstance(queries, list) and queries:
        action["queries"] = [str(q) for q in queries if q is not None]
    return action


def _guardian_action_to_v2(raw_action: Any) -> dict[str, Any]:
    if not isinstance(raw_action, Mapping):
        return {"type": "command", "source": "shell", "command": "", "cwd": ""}
    action = copy.deepcopy(dict(raw_action))
    raw_type = str(action.get("type") or "").strip()
    type_map = {
        "command": "command",
        "execve": "execve",
        "write_stdin": "writeStdin",
        "writeStdin": "writeStdin",
        "apply_patch": "applyPatch",
        "applyPatch": "applyPatch",
        "network_access": "networkAccess",
        "networkAccess": "networkAccess",
        "mcp_tool_call": "mcpToolCall",
        "mcpToolCall": "mcpToolCall",
        "request_permissions": "requestPermissions",
        "requestPermissions": "requestPermissions",
    }
    v2_type = type_map.get(raw_type, raw_type or "command")
    if v2_type == "command":
        src = str(action.get("source") or "shell").strip()
        return {
            "type": "command",
            "source": "unifiedExec" if src in {"unified_exec", "unifiedExec"} else "shell",
            "command": str(action.get("command") or ""),
            "cwd": str(action.get("cwd") or ""),
        }
    if v2_type == "execve":
        src = str(action.get("source") or "shell").strip()
        return {
            "type": "execve",
            "source": "unifiedExec" if src in {"unified_exec", "unifiedExec"} else "shell",
            "program": str(action.get("program") or ""),
            "argv": [str(a) for a in (action.get("argv") or [])],
            "cwd": str(action.get("cwd") or ""),
        }
    if v2_type == "writeStdin":
        return {
            "type": "writeStdin",
            "approvalId": str(action.get("approvalId") or action.get("approval_id") or ""),
            "processId": str(action.get("processId") or action.get("process_id") or ""),
            "stdin": str(action.get("stdin") or ""),
            "cwd": str(action.get("cwd") or ""),
        }
    if v2_type == "applyPatch":
        return {
            "type": "applyPatch",
            "cwd": str(action.get("cwd") or ""),
            "files": [str(f) for f in (action.get("files") or [])],
        }
    if v2_type == "networkAccess":
        return {
            "type": "networkAccess",
            "target": str(action.get("target") or ""),
            "host": str(action.get("host") or ""),
            "protocol": str(action.get("protocol") or "https"),
            "port": int(action.get("port") or 443),
        }
    if v2_type == "mcpToolCall":
        return {
            "type": "mcpToolCall",
            "server": str(action.get("server") or ""),
            "toolName": str(action.get("toolName") or action.get("tool_name") or ""),
            "connectorId": action.get("connectorId") if "connectorId" in action else action.get("connector_id"),
            "connectorName": action.get("connectorName") if "connectorName" in action else action.get("connector_name"),
            "toolTitle": action.get("toolTitle") if "toolTitle" in action else action.get("tool_title"),
        }
    if v2_type == "requestPermissions":
        return {
            "type": "requestPermissions",
            "reason": action.get("reason"),
            "permissions": copy.deepcopy(action.get("permissions") or {}),
        }
    action["type"] = v2_type
    return action


def _guardian_assessment_to_v2(
    event_data: Mapping[str, Any],
    *,
    thread_id: str,
    turn_id: str,
) -> tuple[str, dict[str, Any], bool]:
    """Translate internal guardian_assessment event to Codex v2 autoApprovalReview notification."""
    raw_status = str(event_data.get("status") or "in_progress").strip().lower()
    status_map = {
        "in_progress": "inProgress",
        "inprogress": "inProgress",
        "approved": "approved",
        "denied": "denied",
        "timed_out": "timedOut",
        "timedout": "timedOut",
        "aborted": "aborted",
    }
    v2_status = status_map.get(raw_status, "inProgress")
    review_id = str(event_data.get("id") or event_data.get("reviewId") or uuid.uuid4().hex)
    resolved_turn_id = str(event_data.get("turn_id") or event_data.get("turnId") or turn_id).strip() or turn_id
    now_ms = int(time.time() * 1000)
    raw_started = event_data.get("started_at_ms", event_data.get("startedAtMs"))
    started_at_ms = int(raw_started) if isinstance(raw_started, (int, float)) and not isinstance(raw_started, bool) else now_ms
    target_item_id = event_data.get("target_item_id") if "target_item_id" in event_data else event_data.get("targetItemId")
    risk_level = event_data.get("risk_level") if "risk_level" in event_data else event_data.get("riskLevel")
    user_auth = (
        event_data.get("user_authorization")
        if "user_authorization" in event_data
        else event_data.get("userAuthorization")
    )
    review_obj = {
        "status": v2_status,
        "riskLevel": str(risk_level).strip().lower() if risk_level is not None else None,
        "userAuthorization": str(user_auth).strip().lower() if user_auth is not None else None,
        "rationale": event_data.get("rationale"),
    }
    action_obj = _guardian_action_to_v2(event_data.get("action"))
    review_reason = str(event_data.get("review_reason") or event_data.get("reviewReason") or "").strip().lower()
    strict_required = v2_status == "inProgress" and (
        bool(event_data.get("strict_auto_review") or event_data.get("strictAutoReview"))
        or review_reason in {
            "fresh_required",
            "elevated_risk",
            "stale_score",
            "incompatible_compaction",
            "scoring_failure",
            "authorization_changed",
        }
    )
    if v2_status == "inProgress":
        return (
            "item/autoApprovalReview/started",
            {
                "threadId": thread_id,
                "turnId": resolved_turn_id,
                "startedAtMs": started_at_ms,
                "reviewId": review_id,
                "targetItemId": str(target_item_id) if target_item_id is not None else None,
                "review": review_obj,
                "action": action_obj,
            },
            strict_required,
        )
    raw_completed = event_data.get("completed_at_ms", event_data.get("completedAtMs"))
    completed_at_ms = (
        int(raw_completed)
        if isinstance(raw_completed, (int, float)) and not isinstance(raw_completed, bool)
        else now_ms
    )
    return (
        "item/autoApprovalReview/completed",
        {
            "threadId": thread_id,
            "turnId": resolved_turn_id,
            "startedAtMs": started_at_ms,
            "completedAtMs": completed_at_ms,
            "reviewId": review_id,
            "targetItemId": str(target_item_id) if target_item_id is not None else None,
            "decisionSource": str(event_data.get("decision_source") or event_data.get("decisionSource") or "agent"),
            "review": review_obj,
            "action": action_obj,
        },
        False,
    )


def _normalize_command_cwd(raw_cwd: Any) -> str:
    text = str(raw_cwd or "").strip()
    if not text:
        return ""
    if text.startswith("file://"):
        from urllib.parse import unquote, urlparse

        parsed = urlparse(text)
        path_part = unquote(parsed.path or "")
        if len(path_part) >= 3 and path_part[0] == "/" and path_part[2] == ":" and path_part[1].isalpha():
            path_part = path_part[1:]
        return path_part or text
    return text


def _extract_command_presentation_cwd(data: Mapping[str, Any]) -> str:
    presentation = data.get("command_presentation")
    if not isinstance(presentation, Mapping):
        presentation = data.get("commandPresentation")
    if isinstance(presentation, Mapping):
        cwd = _normalize_command_cwd(presentation.get("cwd"))
        if cwd:
            return cwd
    return _normalize_command_cwd(data.get("cwd"))


def _extract_command_actions(data: Mapping[str, Any]) -> list[dict[str, Any]] | None:
    raw = data.get("command_actions")
    if not isinstance(raw, list):
        raw = data.get("commandActions")
    if not isinstance(raw, list):
        return None
    return [copy.deepcopy(dict(item)) for item in raw if isinstance(item, Mapping)]


def _normalize_dynamic_content_items(raw_items: Any) -> list[dict[str, Any]]:
    """Normalize dynamic tool contentItems into canonical Codex v2 order."""
    if not isinstance(raw_items, list):
        return []
    normalized: list[dict[str, Any]] = []
    for item in raw_items:
        if not isinstance(item, Mapping):
            continue
        itype = str(item.get("type") or "").strip()
        if itype in {"inputText", "input_text", "text"}:
            normalized.append({"type": "inputText", "text": str(item.get("text") or "")})
        elif itype in {"inputImage", "input_image"}:
            url = str(item.get("imageUrl") or item.get("image_url") or "")
            normalized.append({"type": "inputImage", "imageUrl": url})
        elif itype in {"inputAudio", "input_audio"}:
            url = str(item.get("audioUrl") or item.get("audio_url") or "")
            normalized.append({"type": "inputAudio", "audioUrl": url})
    return normalized


@dataclass(frozen=True)
class _DecodedDynamicToolResult:
    success: bool
    content_items: list[dict[str, Any]]
    observer_result: dict[str, Any] | None = None


def _decode_dynamic_tool_result(
    response: Any, *, desktop_rpc: bool = False,
) -> _DecodedDynamicToolResult:
    """Select the source Dynamic reply union before using existing carriers.

    OpenAI Codex rust-v0.174.0-alpha.17, protocol/v2/item.rs:1918-1965,
    app-server/src/dynamic_tools.rs:47-109 and core/tools/handlers/dynamic.rs:
    178-235,266-271. See NOTICE.source-dynamic-result-decoder. Legacy aliases and
    content-item normalization retain MiniCode's existing compatibility.
    """
    def failure(text: str = "dynamic tool response was invalid", *, structured: bool = False) -> _DecodedDynamicToolResult:
        observer = {"content": [{"type": "text", "text": text}], "isError": True} if structured else None
        return _DecodedDynamicToolResult(False, [{"type": "inputText", "text": text}], observer)

    if not isinstance(response, Mapping):
        return failure()
    has_structured = "structuredContent" in response
    has_error = "errorMessage" in response
    has_content = "contentItems" in response
    invalid = failure(structured=desktop_rpc and (has_structured or has_error))
    if not desktop_rpc and not has_structured and not has_error:
        # The existing snake-case alias belongs only to the legacy branch;
        # the source advanced union ignores it as an unknown client extension.
        has_content = has_content or "content_items" in response
    success = response.get("success")
    if not isinstance(success, bool) or sum((has_content, has_structured, has_error)) != 1:
        return invalid
    if has_structured:
        # Presence distinguishes a selected JSON null from an absent result.
        try:
            value = copy.deepcopy(response["structuredContent"])
            text = json.dumps(value, ensure_ascii=False,
                              separators=(",", ":"), allow_nan=False)
        except (TypeError, ValueError, OverflowError):
            return invalid
        return _DecodedDynamicToolResult(success, [{"type": "inputText", "text": text}], {
            "content": [{"type": "text", "text": text}],
            "isError": not success,
            "structuredContent": value,
        })
    if has_error:
        text = response["errorMessage"]
        if success or not isinstance(text, str):
            return invalid
        return _DecodedDynamicToolResult(False, [{"type": "inputText", "text": text}], {
            "content": [{"type": "text", "text": text}], "isError": True,
        })
    raw_items = response.get("contentItems")
    if desktop_rpc:
        # Deserialize every typed item before accepting any content or media.
        if not isinstance(raw_items, list):
            return invalid
        fields = {"inputText": "text", "inputImage": "imageUrl", "inputAudio": "audioUrl"}
        items = []
        for item in raw_items:
            kind = item.get("type") if isinstance(item, Mapping) else None
            if not isinstance(kind, str) or kind not in fields or not isinstance(item.get(fields[kind]), str):
                return invalid
            items.append({"type": kind, fields[kind]: item[fields[kind]]})
    else:
        if raw_items is None:
            raw_items = response.get("content_items")
        items = _normalize_dynamic_content_items(raw_items)
    # Codex dynamic_tools.rs checks the complete reply for remote images
    # before validating audio, even when audio appears first in the array.
    if any(item["type"] == "inputImage" and is_remote_http_image_url(item["imageUrl"])
           for item in items):
        return failure(REMOTE_IMAGE_URL_ERROR)
    if any(item["type"] == "inputAudio" and item["audioUrl"][:5].lower() != "data:" for item in items):
        return failure("audio URLs must use an inline data URL")
    return _DecodedDynamicToolResult(success, items)


def _dynamic_content_items_to_native_output(
    canonical_items: list[dict[str, Any]],
) -> str | list[dict[str, Any]]:
    """Convert dynamic tool output items into ordered Responses FunctionCallOutputBody.

    Mirrors ``codex-rs/protocol/src/models.rs:2389-2407`` and
    ``codex-rs/core/src/tools/context.rs:605-610``.
    """
    native_items: list[dict[str, Any]] = []
    for item in canonical_items:
        itype = item.get("type")
        if itype == "inputText":
            native_items.append({"type": "input_text", "text": str(item.get("text") or "")})
        elif itype == "inputImage":
            native_items.append({
                "type": "input_image",
                "image_url": str(item.get("imageUrl") or ""),
                "detail": "high",
            })
        elif itype == "inputAudio":
            native_items.append({
                "type": "input_audio",
                "audio_url": str(item.get("audioUrl") or ""),
            })
    if len(native_items) == 1 and native_items[0]["type"] == "input_text":
        return native_items[0]["text"]
    return native_items


def _dynamic_native_output_to_code_mode_json(
    native_output: str | list[dict[str, Any]],
) -> str:
    """Source tools/src/tool_output.rs:280-339, scoped to Dynamic inline items."""
    if isinstance(native_output, str):
        return native_output
    values = []
    for item in native_output:
        field = {"input_text": "text", "input_image": "image_url", "input_audio": "audio_url"}.get(item["type"])
        value = item.get(field, "") if field else ""
        if value.strip():
            values.append(value)
    return "\n".join(values)


def _collab_state(value: Any) -> dict[str, Any] | None:
    """AgentStatus in a collaboration receipt → CollabAgentState on the app-server wire."""
    if isinstance(value, str) and value in {"running", "pending_init", "interrupted", "shutdown"}:
        return {"status": "pendingInit" if value == "pending_init" else value, "message": None}
    if isinstance(value, Mapping):
        for status in ("completed", "errored"):
            if status in value and (value[status] is None or isinstance(value[status], str)):
                return {"status": status, "message": value[status]}
    return None


def _v1_collaboration_item(
    item_id: str, name: str, args: Mapping[str, Any], status: str, output: str, sender: str,
    metadata: Mapping[str, Any],
) -> dict[str, Any]:
    # Codex 49173: a wait starts with resolved targets and ends with responding
    # thread ids only. A timed-out wait is complete with no receivers.
    tool = _COLLAB_AGENT_TOOL_MAP[name]
    receivers = metadata.get("recipientIds")
    if not isinstance(receivers, list):
        receivers = args.get("targets") or args.get("ids") or [args.get("target") or args.get("id")]
    receivers = [v.strip() for v in receivers if isinstance(v, str) and v.strip()] if isinstance(receivers, list) else []
    states: dict[str, Any] = {}
    prompt = None
    if tool in {"spawnAgent", "sendInput"}:
        from backend.tools.collaboration_tools import _parse_collab_input
        try:
            prompt, _ = _parse_collab_input(args.get("message"), args.get("items"))
        except ValueError:
            pass
    model, effort = None, None
    if tool == "spawnAgent":
        model = metadata.get("agentModel") or args.get("model") or ""
        effort = args.get("reasoning_effort") or metadata.get("reasoningEffort")
        receivers = []
    if status != "inProgress":
        try:
            raw = json.loads(output)
        except (TypeError, ValueError, RecursionError):
            raw = None
        result = raw if isinstance(raw, dict) else {}
        if tool == "spawnAgent":
            child = result.get("agent_id")
            if isinstance(child, str) and child.strip():
                receivers = [child]
                states[child] = _collab_state("pending_init")
        elif tool == "wait":
            replies = result.get("status")
            if isinstance(replies, dict):
                for target, value in replies.items():
                    if value == "not_found":
                        status = "failed"
                    elif target in receivers and (state := _collab_state(value)):
                        states[target] = state
            receivers = list(states)
        elif len(receivers) == 1:
            if tool == "sendInput":
                previous = metadata.get("agentsStates")
                snapshot = previous.get(receivers[0]) if isinstance(previous, Mapping) else None
                if isinstance(snapshot, Mapping) and isinstance(snapshot.get("status"), str):
                    states[receivers[0]] = {"status": snapshot["status"], "message": snapshot.get("message")}
            else:
                value = result.get("previous_status" if tool == "closeAgent" else "status")
                if state := _collab_state(value):
                    states[receivers[0]] = state
        if any(state["status"] == "errored" for state in states.values()):
            status = "failed"
    return {
        "id": item_id, "type": "collabAgentToolCall", "tool": tool, "status": status,
        "senderThreadId": sender, "receiverThreadIds": receivers, "prompt": prompt,
        "model": model if isinstance(model, str) else None,
        "reasoningEffort": effort if isinstance(effort, str) and effort else None,
        "agentsStates": states,
    }


def build_v2_tool_item(
    call_id: str,
    tool_name: str,
    args: dict[str, Any] | None = None,
    *,
    status: str = "inProgress",
    output: str = "",
    is_error: bool = False,
    exit_code: int | None = None,
    process_id: str | None = None,
    command_source: str | None = None,
    command_actions: list[dict[str, Any]] | None = None,
    cwd: str | None = None,
    duration_ms: int | None = None,
    sender_thread_id: str = "",
    collaboration: Mapping[str, Any] | None = None,
    web_search_results: list[Any] | None = None,
    web_search: Mapping[str, Any] | None = None,
    mcp_result: Mapping[str, Any] | None = None,
    mcp_source: Mapping[str, Any] | None = None,
    mcp_app: Mapping[str, Any] | None = None,
    mcp_app_ui: Mapping[str, Any] | None = None,
    mcp_app_resource_uri: str | None = None,
    image_generation: Mapping[str, Any] | None = None,
    dynamic_content_items: list[Mapping[str, Any]] | None = None,
    dynamic_namespace: str | None = None,
    dynamic_tool_name: str | None = None,
    dynamic_result_format: str | None = None,
) -> dict[str, Any]:
    """Build a valid Codex v2 ThreadItem payload for live events and thread history."""
    item_id = str(call_id or "").strip() or f"tool_{uuid.uuid4().hex[:8]}"
    name = str(tool_name or "run_command").strip() or "run_command"
    arg_map = dict(args) if isinstance(args, dict) else {}
    item_type = map_tool_name_to_v2_item_type(name)
    is_terminal = status != "inProgress"

    if item_type == "commandExecution":
        raw_cmd = arg_map.get("command") or arg_map.get("cmd")
        if isinstance(raw_cmd, list):
            command_str = " ".join(str(part) for part in raw_cmd)
        else:
            command_str = str(raw_cmd or "")
        actions = (
            command_actions
            if isinstance(command_actions, list)
            else (arg_map.get("command_actions") or arg_map.get("commandActions") or [])
        )
        resolved_cwd = _normalize_command_cwd(cwd) or _normalize_command_cwd(
            arg_map.get("cwd") or arg_map.get("workdir") or ""
        )
        resolved_process_id = str(
            process_id
            or arg_map.get("processId")
            or arg_map.get("process_id")
            or arg_map.get("commandId")
            or arg_map.get("command_id")
            or ""
        ).strip() or None
        default_source = "unifiedExecStartup" if name == "exec_command" and resolved_process_id else "agent"
        resolved_source = str(arg_map.get("source") or command_source or default_source).strip() or "agent"
        if resolved_source not in {"agent", "userShell", "unifiedExecStartup", "unifiedExecInteraction"}:
            resolved_source = "agent"
        item: dict[str, Any] = {
            "id": item_id,
            "type": "commandExecution",
            "command": command_str,
            "cwd": resolved_cwd,
            "processId": resolved_process_id,
            "source": resolved_source,
            "commandActions": list(actions) if isinstance(actions, list) else [],
            "status": status,
            "durationMs": int(duration_ms) if duration_ms is not None else None,
        }
        item["aggregatedOutput"] = output if is_terminal or output else None
        item["exitCode"] = int(exit_code) if is_terminal and exit_code is not None else None
        if resolved_source == "userShell":
            item["pluginId"] = None
            item["scriptPath"] = None
        return item

    if item_type == "fileChange":
        changes = arg_map.get("changes") or arg_map.get("files")
        if not isinstance(changes, list) or not changes:
            patch_changes = _patch_text_to_v2_changes(str(arg_map.get("patch") or ""))
            if patch_changes:
                changes = patch_changes
            else:
                path = str(arg_map.get("file_path") or arg_map.get("path") or "").strip()
                changes = [{"path": path, "kind": {"type": "update", "move_path": None}, "diff": ""}] if path else []
        item = {
            "id": item_id,
            "type": "fileChange",
            "changes": list(changes),
            "status": status,
        }
        if is_terminal:
            item["aggregatedOutput"] = output
        return item

    if item_type == "mcpToolCall":
        server = str(arg_map.get("server") or "").strip()
        mcp_tool = str(arg_map.get("tool") or "").strip()
        plugin_id: str | None = None
        read_only_hint: bool | None = None
        app_context: dict[str, Any] | None = None
        if isinstance(mcp_source, Mapping):
            source_server = str(mcp_source.get("server") or "").strip()
            source_tool = str(mcp_source.get("tool") or "").strip()
            if source_server:
                server = server or source_server
            if source_tool:
                mcp_tool = mcp_tool or source_tool
            raw_plugin_id = mcp_source.get("pluginId") if "pluginId" in mcp_source else mcp_source.get("plugin_id")
            if isinstance(raw_plugin_id, str) and raw_plugin_id.strip():
                plugin_id = raw_plugin_id.strip()
            raw_ro = mcp_source.get("readOnlyHint") if "readOnlyHint" in mcp_source else mcp_source.get("read_only_hint")
            if isinstance(raw_ro, bool):
                read_only_hint = raw_ro
            raw_app_ctx = mcp_source.get("appContext") if "appContext" in mcp_source else mcp_source.get("app_context")
            if isinstance(raw_app_ctx, Mapping):
                app_context = copy.deepcopy(dict(raw_app_ctx))
        if isinstance(mcp_app, Mapping) and app_context is None and mcp_app.get("connectorId"):
            app_context = {
                "connectorId": str(mcp_app.get("connectorId") or ""),
                "linkId": mcp_app.get("linkId"),
                "resourceUri": mcp_app.get("resourceUri"),
                "appName": mcp_app.get("appName"),
                "actionName": mcp_app.get("actionName"),
            }
        if name.startswith("mcp__"):
            parts = name.split("__", 2)
            if len(parts) == 3:
                server = server or parts[1]
                mcp_tool = mcp_tool or parts[2]
        if not mcp_tool:
            mcp_tool = name
        arguments = arg_map.get("arguments")
        item = {
            "id": item_id,
            "type": "mcpToolCall",
            "server": server or "mcp",
            "tool": mcp_tool,
            "arguments": dict(arguments) if isinstance(arguments, dict) else arg_map,
            "status": status,
            "appContext": app_context,
            "mcpAppUi": copy.deepcopy(dict(mcp_app_ui)) if isinstance(mcp_app_ui, Mapping) else None,
            "pluginId": plugin_id,
            "readOnlyHint": read_only_hint,
            "result": None,
            "error": None,
            "durationMs": int(duration_ms) if duration_ms is not None else None,
        }
        resolved_app_uri = mcp_app_resource_uri
        if not resolved_app_uri and isinstance(mcp_app, Mapping) and mcp_app.get("resourceUri") is not None:
            resolved_app_uri = str(mcp_app["resourceUri"])
        if not resolved_app_uri and isinstance(mcp_app_ui, Mapping) and mcp_app_ui.get("resourceUri") is not None:
            resolved_app_uri = str(mcp_app_ui["resourceUri"])
        if resolved_app_uri:
            item["mcpAppResourceUri"] = str(resolved_app_uri)
        if is_terminal:
            # Codex parity (thread_history.rs:996-1018): preserve peer CallToolResult
            # even when status=="failed" (isError=True tool error) so desktop classifies
            # it as kind="tool" rather than kind="protocol". Only transport/protocol
            # failures (no mcp_result) populate item["error"].
            if isinstance(mcp_result, Mapping):
                raw_content = mcp_result.get("content")
                content_blocks = copy.deepcopy(list(raw_content)) if isinstance(raw_content, list) else []
                structured = mcp_result.get("structuredContent")
                if structured is None and "structured_content" in mcp_result:
                    structured = mcp_result.get("structured_content")
                meta_val = mcp_result.get("_meta")
                if meta_val is None and "meta" in mcp_result:
                    meta_val = mcp_result.get("meta")
                item["result"] = {
                    "content": content_blocks,
                    "structuredContent": copy.deepcopy(structured) if structured is not None else None,
                    "_meta": copy.deepcopy(meta_val) if meta_val is not None else None,
                }
            elif is_error:
                item["error"] = {"message": output or "MCP tool failed"}
        return item

    if item_type == "collabAgentToolCall":
        if name in SOURCE_V1_COORDINATION_TOOLS:
            return _v1_collaboration_item(
                item_id, name, arg_map, "failed" if is_error else status, output,
                sender_thread_id, collaboration or {},
            )
        collab_tool = _COLLAB_AGENT_TOOL_MAP.get(name.lower(), "spawnAgent")
        raw_receivers = (
            arg_map.get("receiverThreadIds")
            or arg_map.get("receiver_thread_ids")
            or arg_map.get("ids")
            or arg_map.get("agent_ids")
        )
        receivers: list[str] = []
        if isinstance(raw_receivers, list):
            receivers = [str(x).strip() for x in raw_receivers if str(x).strip()]
        else:
            single_target = str(
                arg_map.get("id")
                or arg_map.get("agent_id")
                or arg_map.get("target")
                or arg_map.get("receiver_thread_id")
                or ""
            ).strip()
            if single_target:
                receivers = [single_target]
        prompt_val = arg_map.get("message") or arg_map.get("prompt") or arg_map.get("input") or arg_map.get("task")
        model_val = arg_map.get("model")
        effort_val = arg_map.get("reasoning_effort") or arg_map.get("reasoningEffort")
        agents_states = arg_map.get("agentsStates") or arg_map.get("agents_states")
        collab_status = status if status in {"inProgress", "completed", "failed", "interrupted"} else (
            "failed" if is_error else "completed"
        )
        return {
            "id": item_id,
            "type": "collabAgentToolCall",
            "tool": collab_tool,
            "status": collab_status,
            "senderThreadId": str(sender_thread_id or arg_map.get("senderThreadId") or ""),
            "receiverThreadIds": receivers,
            "prompt": str(prompt_val) if prompt_val is not None else None,
            "model": str(model_val) if isinstance(model_val, str) and model_val.strip() else None,
            "reasoningEffort": str(effort_val) if isinstance(effort_val, str) and effort_val.strip() else None,
            "agentsStates": copy.deepcopy(dict(agents_states)) if isinstance(agents_states, Mapping) else {},
        }

    if item_type == "webSearch":
        if name.lower() in {"web__run", "web.run"}:
            from backend.tools.native_web_search import source_web_search_details
            details = (dict(web_search) if isinstance(web_search, Mapping) else
                source_web_search_details(arg_map, web_search_results)) if is_terminal else {
                    "query": "", "action": None, "results": None}
            return {"id": item_id, "type": "webSearch", **copy.deepcopy(details)}
        query_str = str(arg_map.get("query") or arg_map.get("q") or "")
        item = {
            "id": item_id,
            "type": "webSearch",
            "query": query_str,
            "action": _build_web_search_action(arg_map, query_str),
        }
        resolved_results = web_search_results if web_search_results is not None else arg_map.get("results")
        if isinstance(resolved_results, list):
            item["results"] = copy.deepcopy(resolved_results)
        return item

    if item_type == "imageView" and not is_error:
        resolved_path = str(
            arg_map.get("path")
            or arg_map.get("file_path")
            or arg_map.get("filePath")
            or arg_map.get("image_path")
            or arg_map.get("imagePath")
            or ""
        ).strip()
        return {
            "id": item_id,
            "type": "imageView",
            "path": resolved_path,
        }

    if item_type == "imageGeneration":
        ig = dict(image_generation) if isinstance(image_generation, Mapping) else {}
        if not is_terminal:
            ig_status = str(ig.get("status") or "in_progress")
        elif is_error:
            ig_status = str(ig.get("status") or "failed")
        else:
            ig_status = str(ig.get("status") or "completed")
        revised_prompt = ig.get("revisedPrompt") if "revisedPrompt" in ig else ig.get("revised_prompt")
        if revised_prompt is None and is_terminal:
            raw_prompt = arg_map.get("prompt")
            revised_prompt = str(raw_prompt) if isinstance(raw_prompt, str) and raw_prompt.strip() else None
        raw_file_id = ig.get("fileId") if "fileId" in ig else ig.get("file_id")
        raw_result = ig.get("result")
        raw_transparent = (
            ig.get("transparentBackground")
            if "transparentBackground" in ig
            else ig.get("transparent_background")
        )
        raw_failure = ig.get("failure")
        raw_saved_path = ig.get("savedPath") if "savedPath" in ig else ig.get("saved_path")
        raw_input_images = ig.get("inputImages") if "inputImages" in ig else ig.get("input_images")
        raw_generation_id = ig.get("generationId") if "generationId" in ig else ig.get("generation_id")
        item = {
            "id": item_id,
            "type": "imageGeneration",
            "status": ig_status,
            "revisedPrompt": revised_prompt,
            **(
                {"fileId": str(raw_file_id)}
                if isinstance(raw_file_id, str) and raw_file_id.strip()
                else {"result": str(raw_result) if isinstance(raw_result, str) else ""}
            ),
            "transparentBackground": raw_transparent if isinstance(raw_transparent, bool) else None,
            "failure": copy.deepcopy(dict(raw_failure)) if isinstance(raw_failure, Mapping) else None,
            "generationId": str(raw_generation_id) if isinstance(raw_generation_id, str) and raw_generation_id.strip() else None,
        }
        if isinstance(raw_saved_path, str) and raw_saved_path.strip():
            item["savedPath"] = raw_saved_path.strip()
        if isinstance(raw_input_images, list) and raw_input_images:
            normalized_inputs = [
                {"path": str(entry.get("path") or ""), "sha256": str(entry.get("sha256") or "")}
                for entry in raw_input_images
                if isinstance(entry, Mapping) and entry.get("path") and entry.get("sha256")
            ]
            if normalized_inputs:
                item["inputImages"] = normalized_inputs
        return item

    resolved_dynamic_ns = (
        str(dynamic_namespace).strip()
        if isinstance(dynamic_namespace, str) and dynamic_namespace.strip()
        else None
    )
    resolved_dynamic_tool = (
        str(dynamic_tool_name).strip()
        if isinstance(dynamic_tool_name, str) and dynamic_tool_name.strip()
        else name
    )
    item = {
        "id": item_id,
        "type": "dynamicToolCall",
        "namespace": resolved_dynamic_ns,
        "tool": resolved_dynamic_tool,
        "arguments": arg_map,
        "status": status,
        "contentItems": None,
        "success": None,
        "durationMs": int(duration_ms) if duration_ms is not None else None,
    }
    if is_terminal:
        item["success"] = not is_error
        if dynamic_content_items is not None:
            item["contentItems"] = _normalize_dynamic_content_items(dynamic_content_items)
        else:
            item["contentItems"] = [{"type": "inputText", "text": output}] if output else []
        if dynamic_result_format is None:
            item["aggregatedOutput"] = output
    return item


_PLAN_STEP_STATUS_TO_WIRE: dict[str, str] = {
    "pending": "pending",
    "in_progress": "inProgress",
    "inProgress": "inProgress",
    "completed": "completed",
}


def _normalize_turn_plan_updated_payload(
    event_data: Mapping[str, Any],
    *,
    thread_id: str,
    turn_id: str,
) -> dict[str, Any] | None:
    raw_tid = str(event_data.get("threadId") or event_data.get("thread_id") or "").strip()
    if raw_tid and raw_tid != thread_id:
        return None
    raw_plan = event_data.get("plan")
    normalized_plan: list[dict[str, str]] = []
    if isinstance(raw_plan, list):
        for step in raw_plan:
            if not isinstance(step, Mapping):
                continue
            raw_status = str(step.get("status") or "pending").strip()
            normalized_plan.append({
                "step": str(step.get("step") or ""),
                "status": _PLAN_STEP_STATUS_TO_WIRE.get(raw_status, raw_status),
            })
    raw_explanation = event_data.get("explanation")
    explanation = raw_explanation if isinstance(raw_explanation, str) else None
    resolved_turn_id = str(event_data.get("turnId") or event_data.get("turn_id") or turn_id).strip() or turn_id
    return {
        "threadId": thread_id,
        "turnId": resolved_turn_id,
        "explanation": explanation,
        "plan": normalized_plan,
    }


def _transcript_assistant_items(msg: Mapping[str, Any]) -> tuple[list[dict[str, Any]], bool]:
    """Project identified text blocks and check that they account for the scalar answer."""
    raw_blocks = msg.get("blocks")
    if not isinstance(raw_blocks, list):
        return [], False
    blocks: list[dict[str, Any]] = []
    items: list[dict[str, Any]] = []
    for block in raw_blocks:
        if not isinstance(block, dict) or block.get("type") != "text":
            continue
        if block.get("delivery") == "async" or block.get("isStreaming") is True or block.get("private_model_only"):
            continue
        status = str(block.get("status") or "").strip().lower()
        item_id = str(block.get("itemId") or block.get("item_id") or "").strip()
        text = str(block.get("content") or "")
        if not item_id or not (status == "completed" or (status == "partial" and text)):
            continue
        raw = block.get("providerRaw")
        raw = raw if isinstance(raw, Mapping) else {}
        phase = str(raw.get("message_phase") or block.get("phase") or "").strip().lower()
        content = []
        if text:
            if raw.get("provider_refusal") is True:
                content.append({"type": "refusal", "refusal": text})
            else:
                content.append({"type": "output_text", "text": text})
        item = {"type": "message", "id": item_id, "role": "assistant", "content": content}
        if phase in MESSAGE_PHASES:
            item["phase"] = phase
        items.append(item)
        blocks.append(block)

    # The current writer uses the latest accepted answer. Older carriers
    # can instead contain the concatenated text of every message.
    scalar = str(msg.get("content") or "")
    covered = content_from_blocks(blocks) == scalar or "".join(str(b.get("content") or "") for b in blocks) == scalar
    return items, covered


def _restore_scalar_message_items(history: list[dict[str, Any]], transcript: Sequence[Any]) -> None:
    """Repair only a retained user/answer pair with a matching turn and a lost empty item."""
    candidates = {}
    for user, answer in zip(history, history[1:]):
        if not isinstance(user, dict) or not isinstance(answer, dict):
            continue
        accepted = user.get("accepted_input")
        if user.get("role") != "user" or not user.get("is_user_input") or not isinstance(accepted, dict):
            continue
        turn_id = accepted.get("turn_id")
        if (
            not isinstance(turn_id, str) or not turn_id or user.get("private_model_only")
            or answer.get("role") != "assistant" or answer.get("answer_source") != "model_final"
            or not answer.get("content") or answer.get("provider_items") or answer.get("tool_calls")
            or answer.get("private_model_only")
        ):
            continue
        candidates[turn_id] = answer if turn_id not in candidates else None
    if not candidates:
        return
    for msg in transcript:
        if not isinstance(msg, dict) or msg.get("role") != "assistant" or msg.get("terminal_status") != "completed":
            continue
        answer = candidates.get(msg.get("turn_id"))
        if not answer or msg.get("tool_calls") or msg.get("private_model_only") or msg.get("content") != answer["content"]:
            continue
        items, covered = _transcript_assistant_items(msg)
        if covered and any(not item["content"] for item in items):
            answer["provider_items"] = items


def build_restored_context_builder(
    record: Any,
    *,
    llm: Any,
    workspace_root: Path,
    config: Any | None,
    skill_manager: Any | None = None,
    memory_manager: Any | None = None,
    restore_history: bool = True,
    thread_runtime: Any | None = None,
) -> Any:
    """Construct a thread builder, optionally restoring its persisted history."""
    from backend.agent.context import ContextBuilder

    effective_cfg: dict[str, Any] = {}
    layer_stack = getattr(config, "config_layer_stack", None)
    if layer_stack is not None and callable(getattr(layer_stack, "effective_config", None)):
        raw_effective = layer_stack.effective_config()
        if isinstance(raw_effective, dict):
            effective_cfg = raw_effective
    raw_snapshot = getattr(record, "context_snapshot", None)
    stored_policy = raw_snapshot.get("app_server_policy") if isinstance(raw_snapshot, dict) else None
    stored_policy = stored_policy if isinstance(stored_policy, dict) else {}
    raw_personality = stored_policy.get("personality") if isinstance(stored_policy.get("personality"), str) else effective_cfg.get("personality")
    personality = (
        str(raw_personality).strip()
        if isinstance(raw_personality, str) and raw_personality.strip()
        else None
    )
    base_instructions = (
        stored_policy["base_instructions"]
        if isinstance(stored_policy.get("base_instructions"), str)
        else getattr(config, "base_instructions", None)
    )
    developer_instructions = (
        stored_policy["developer_instructions"]
        if isinstance(stored_policy.get("developer_instructions"), str)
        else getattr(config, "developer_instructions", None)
    )

    builder = ContextBuilder(
        token_budget=getattr(config, "token_budget", None),
        agent_settings=getattr(config, "agent", None),
        llm=llm,
        memory_manager=memory_manager,
        conversation_id=str(getattr(record, "id", "") or ""),
        workspace_root=workspace_root,
        developer_instructions=developer_instructions,
        personality=personality,
        base_instructions=base_instructions,
        skill_manager=skill_manager,
        skill_config_stack=layer_stack,
        client_supplies_worktree_preference=True,
    )
    snapshot = copy.deepcopy(dict(raw_snapshot)) if restore_history and isinstance(raw_snapshot, dict) else {}
    if thread_runtime is not None:
        if bool(getattr(thread_runtime, "auto_compaction_disabled", False)):
            builder.auto_compaction_disabled = True
        # The prewarm and real turn have independent builders. Share only
        # the initial ID before the first durable window snapshot exists.
        window = (raw_snapshot or {}).get("context_window_state")
        if window is None:
            if thread_runtime.initial_context_window_id is None:
                thread_runtime.initial_context_window_id = builder._context_window_state.first_window_id
            window = {"first_window_id": thread_runtime.initial_context_window_id}
        snapshot["context_window_state"] = dict(window)
    if not restore_history:
        if snapshot:
            builder.load_snapshot(snapshot)
        return builder
    existing_history = snapshot.get("history")
    if isinstance(existing_history, list) and existing_history:
        if not snapshot.get("compaction_count"):
            _restore_scalar_message_items(existing_history, getattr(record, "transcript", None) or ())
        builder.load_snapshot(snapshot)
        return builder

    from backend.agent.review_task import parent_history_transcript

    synthesized: list[dict[str, Any]] = []
    for msg in parent_history_transcript(getattr(record, "transcript", None)):
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "").strip().lower()
        if role not in {"user", "assistant", "developer"}:
            continue
        if role == "developer" and msg.get("client_authored") is not True:
            continue
        raw_content = msg.get("content")
        content = (
            _parse_turn_input(raw_content, cwd=workspace_root)[0]
            if role == "user" and isinstance(raw_content, list)
            else str(raw_content or "")
        )
        assistant_provider_items: list[dict[str, Any]] = []
        if role == "assistant":
            calls = msg.get("tool_calls") or []
            summaries = [
                f"{c.get('name', 'tool')}: {c.get('summary') or c.get('output') or ''}"
                for c in calls
                if isinstance(c, dict)
            ]
            summary_block = "\n".join(part for part in summaries if part).strip()
            if summary_block:
                content = f"{content}\n{summary_block}".strip() if content.strip() else summary_block
            assistant_provider_items, covered = _transcript_assistant_items(msg)
            if summary_block or not covered:
                # An incomplete projection must not replace the scalar answer
                # or tool summary on the Responses wire.
                assistant_provider_items = [item for item in assistant_provider_items if not item["content"]]
        if not content and not assistant_provider_items:
            continue
        entry: dict[str, Any] = {
            "role": role,
            "content": content,
            "is_user_input": role == "user",
        }
        if assistant_provider_items:
            entry["provider_items"] = assistant_provider_items
            if (
                (not content or assistant_provider_items[0]["content"])
                and len(assistant_provider_items) == 1
                and assistant_provider_items[0].get("phase")
            ):
                entry["phase"] = assistant_provider_items[0]["phase"]
        if role == "developer" and msg.get("client_authored") is True:
            entry["client_authored"] = True
            entry["content_kind"] = "client_injected"
            entry["content_metadata"] = {"client_authored": True}
        synthesized.append(entry)

    if synthesized:
        snapshot["history"] = synthesized
        builder.load_snapshot(snapshot)
    elif snapshot:
        builder.load_snapshot(snapshot)
    return builder


_ALLOWED_REASONING_SUMMARIES: frozenset[str] = frozenset({"auto", "concise", "detailed", "none"})
_ALLOWED_APPROVALS_REVIEWERS: frozenset[str] = frozenset({"user", "guardian_subagent", "auto_review"})
_ALLOWED_RESPONSE_ITEM_TYPES: frozenset[str] = frozenset(
    {
        "message",
        "function_call",
        "function_call_output",
        "custom_tool_call",
        "custom_tool_call_output",
        "reasoning",
        "local_shell_call",
        "web_search_call",
        "compaction",
        "ghost_snapshot",
    }
)


REMOTE_IMAGE_URL_ERROR = "remote image URLs are not supported; use an inline data URL instead"


def is_remote_http_image_url(raw_url: Any) -> bool:
    """Match codex-rs/app-server/src/image_url.rs (`is_remote_image_url`)."""
    if not isinstance(raw_url, str):
        return False
    scheme, sep, _rest = raw_url.strip().partition(":")
    if not sep:
        return False
    return scheme.lower() in {"http", "https"}


def _extract_image_url_from_mapping(item: Mapping[str, Any]) -> str | None:
    for key in ("url", "image_url", "imageUrl"):
        val = item.get(key)
        if isinstance(val, str) and val.strip():
            return val
        if isinstance(val, Mapping):
            nested = val.get("url")
            if isinstance(nested, str) and nested.strip():
                return nested
    return None


def validate_user_input_image_urls(raw_input: Any) -> None:
    """Reject remote http(s) inline image URLs (Codex turn_processor.rs:23-38, image_url.rs:1-8)."""
    if not isinstance(raw_input, list):
        return
    for item in raw_input:
        if not isinstance(item, Mapping):
            continue
        kind = str(item.get("type") or "").strip()
        if kind in {"image", "input_image", "image_url"}:
            url = _extract_image_url_from_mapping(item)
            if url is not None and is_remote_http_image_url(url):
                raise ValueError(REMOTE_IMAGE_URL_ERROR)


def _validate_content_parts_image_urls(parts: Any, *, reject_audio_file: bool = False) -> None:
    if not isinstance(parts, list):
        return
    for part in parts:
        if not isinstance(part, Mapping):
            continue
        ptype = str(part.get("type") or "").strip()
        if ptype in {"input_image", "image", "image_url"}:
            url = _extract_image_url_from_mapping(part)
            if url is not None and is_remote_http_image_url(url):
                raise ValueError(REMOTE_IMAGE_URL_ERROR)
        if reject_audio_file and ptype == "input_audio":
            audio = part.get("audio")
            if isinstance(audio, Mapping) and (
                str(audio.get("type") or "").strip().lower() == "file"
                or "file_id" in audio
                or "fileId" in audio
                or "path" in audio
            ):
                raise ValueError("Uploaded audio files must be submitted as turn input.")


def validate_response_item_image_urls(items: Any) -> None:
    """Reject remote http(s):// image URLs in Responses API items (turn_processor.rs:40-79)."""
    if isinstance(items, Mapping):
        items = [items]
    if not isinstance(items, list):
        return
    for item in items:
        if not isinstance(item, Mapping):
            continue
        itype = str(item.get("type") or "").strip()
        if itype == "message":
            _validate_content_parts_image_urls(item.get("content"))
        elif itype in {"function_call_output", "custom_tool_call_output", "tool_output"}:
            out = item.get("output")
            if isinstance(out, list):
                _validate_content_parts_image_urls(out)
            elif isinstance(out, Mapping):
                _validate_content_parts_image_urls(out.get("content") or out.get("items"))
            _validate_content_parts_image_urls(item.get("content") or item.get("contentItems"))


def validate_injected_response_item(item: Any) -> dict[str, Any]:
    """Strictly validate one Responses API ResponseItem (codex inject.rs + turn_processor.rs)."""
    if not isinstance(item, Mapping):
        raise ValueError("each injected item must be a JSON object")
    itype = str(item.get("type") or "").strip()
    if not itype or itype not in _ALLOWED_RESPONSE_ITEM_TYPES:
        raise ValueError(f"unsupported ResponseItem type: {itype or '<missing>'}")
    if itype == "message":
        role = str(item.get("role") or "").strip()
        if role not in {"user", "assistant", "developer", "system"}:
            raise ValueError(f"message ResponseItem has invalid role: {role or '<missing>'}")
        content = item.get("content")
        if not isinstance(content, (list, str)):
            raise ValueError("message ResponseItem requires content array or string")
        if isinstance(content, list):
            for part in content:
                if not isinstance(part, Mapping) or not str(part.get("type") or "").strip():
                    raise ValueError("each message content item must be an object with 'type'")
            _validate_content_parts_image_urls(content, reject_audio_file=True)
    elif itype == "function_call":
        name = str(item.get("name") or "").strip()
        call_id = str(item.get("call_id") or item.get("callId") or "").strip()
        if not name or not call_id:
            raise ValueError("function_call ResponseItem requires non-empty name and call_id")
        args = item.get("arguments")
        if args is not None and not isinstance(args, (str, Mapping)):
            raise ValueError("function_call arguments must be a JSON string or object")
    elif itype == "custom_tool_call":
        name = str(item.get("name") or "").strip()
        call_id = str(item.get("call_id") or item.get("callId") or "").strip()
        if not name or not call_id:
            raise ValueError("custom_tool_call ResponseItem requires non-empty name and call_id")
    elif itype in {"function_call_output", "custom_tool_call_output"}:
        call_id = str(item.get("call_id") or item.get("callId") or "").strip()
        if not call_id:
            raise ValueError(f"{itype} ResponseItem requires non-empty call_id")
        if "output" not in item:
            raise ValueError(f"{itype} ResponseItem requires output")
        validate_response_item_image_urls([item])
    return copy.deepcopy(dict(item))


def normalize_collaboration_mode(
    raw_collab: Mapping[str, Any],
    *,
    selected_model: str = "",
    selected_effort: str | None = None,
) -> dict[str, Any]:
    """Normalize Codex CollaborationMode and backfill built-in developer_instructions when None."""
    from backend.agent.codex_prompts import _COLLABORATION_MODES

    raw_mode = str(raw_collab.get("mode") or "default").strip().lower()
    if raw_mode not in {"plan", "default"}:
        raise ValueError(f"Unsupported collaborationMode.mode: {raw_mode}")
    raw_settings = raw_collab.get("settings")
    if raw_settings is not None and not isinstance(raw_settings, Mapping):
        raise ValueError("collaborationMode.settings must be an object")
    settings_map = dict(raw_settings or {})
    raw_dev_inst = settings_map.get("developer_instructions")
    if raw_dev_inst is None and "developerInstructions" in settings_map:
        raw_dev_inst = settings_map.get("developerInstructions")
    if raw_dev_inst is not None and not isinstance(raw_dev_inst, str):
        raise ValueError("collaborationMode.settings.developer_instructions must be a string or null")
    if raw_dev_inst is None:
        dev_inst = _COLLABORATION_MODES[raw_mode]
    else:
        dev_inst = raw_dev_inst
    effort = (
        settings_map.get("reasoning_effort")
        if "reasoning_effort" in settings_map
        else (
            settings_map.get("reasoningEffort")
            if "reasoningEffort" in settings_map
            else selected_effort
        )
    )
    if effort is not None and (not isinstance(effort, str) or not effort.strip()):
        raise ValueError(f"Invalid collaborationMode reasoning_effort: {effort!r}")
    return {
        "mode": raw_mode,
        "settings": {
            "model": str(settings_map.get("model") or selected_model or ""),
            "reasoning_effort": effort,
            "developer_instructions": dev_inst,
        },
    }


def thread_collaboration_prompt(config, snapshot, mode: str, instructions: str | None) -> dict[str, Any]:
    """Select the receiving turn's collaboration text without changing thread settings."""
    from backend.agent.codex_prompts import _COLLABORATION_MODES
    from backend.tools.source_tool_gates import source_utility_tool_gates

    # Both desktop CLI rollouts keep collaboration_mode out of TurnContext
    # until Plan is used. The settings event still carries the selected preset.
    # A custom Default body is visible even before that first Plan turn.
    previous = (snapshot or {}).get("reference_context_item") or {}
    record_mode = mode == "plan" or previous.get("collaboration_mode") is not None
    if not record_mode and instructions == _COLLABORATION_MODES["default"]:
        instructions = None
    return {
        "collaboration_mode": mode,
        "collaboration_mode_developer_instructions": instructions or "",
        "record_collaboration_mode": record_mode,
        "update_plan_enabled": source_utility_tool_gates(config)["update_plan"],
    }


def validate_and_normalize_output_schema(raw_schema: Any) -> dict[str, Any] | None:
    if raw_schema is None:
        return None
    if not isinstance(raw_schema, Mapping):
        raise ValueError("outputSchema must be a JSON Schema object")
    return copy.deepcopy(dict(raw_schema))


def _has_raw_turn_input(raw_input: Any) -> bool:
    """Return True when raw turn/start `input` is non-empty (turn_processor.rs:563)."""
    if raw_input is None:
        return False
    if isinstance(raw_input, (list, tuple, str)):
        return len(raw_input) > 0
    return bool(raw_input)


def _serde_unexpected_kind(value: Any) -> str:
    """Format a Python value to match serde's `Unexpected` Display text."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return f"boolean `{str(value).lower()}`"
    if isinstance(value, int):
        return f"integer `{value}`"
    if isinstance(value, float):
        return f"floating point `{value}`"
    if isinstance(value, str):
        return f"string {json.dumps(value, ensure_ascii=False)}"
    if isinstance(value, list):
        return "sequence"
    if isinstance(value, Mapping):
        return "map"
    return type(value).__name__


_IMAGE_DETAIL_VALUES: frozenset[str] = frozenset({"auto", "low", "high", "original"})
_FUNCTION_CALL_OUTPUT_BODY_ERR = (
    "Invalid request: data did not match any variant of untagged enum FunctionCallOutputBody"
)


def _is_valid_function_call_output_content_item(item: Any) -> bool:
    """Validate one `FunctionCallOutputContentItem` (codex-rs protocol/src/models.rs:2312-2334)."""
    if not isinstance(item, Mapping):
        return False
    itype = item.get("type")
    if itype == "input_text":
        return isinstance(item.get("text"), str)
    if itype == "input_image":
        has_inline = isinstance(item.get("image_url"), str)
        has_file = isinstance(item.get("file_id"), str)
        if not (has_inline or has_file):
            return False
        if "detail" in item and item["detail"] is not None:
            detail = item["detail"]
            if not isinstance(detail, str) or detail not in _IMAGE_DETAIL_VALUES:
                return False
        return True
    if itype == "input_audio":
        return isinstance(item.get("audio_url"), str)
    if itype == "encrypted_content":
        return isinstance(item.get("encrypted_content"), str)
    return False


def _validate_function_call_output_body(value: Any) -> None:
    """Validate `FunctionCallOutputBody` (`Text(String) | ContentItems(Vec<...>)`).

    Mirrors ``codex-rs/protocol/src/models.rs:2420-2425`` and serde's untagged
    enum error surfaced via ``message_processor.rs:121-126``.
    """
    if isinstance(value, str):
        return
    if isinstance(value, list) and all(_is_valid_function_call_output_content_item(el) for el in value):
        return
    raise ValueError(_FUNCTION_CALL_OUTPUT_BODY_ERR)


def validate_and_normalize_tool_output(
    raw_tool_output: Any,
    *,
    has_non_empty_input: bool,
    validate_image_urls: bool = True,
) -> dict[str, Any] | None:
    """Validate `turn/start` `toolOutput` (Codex turn.rs:160-167, message_processor.rs:125, turn_processor.rs:562-571)."""
    if raw_tool_output is None:
        return None
    if not isinstance(raw_tool_output, Mapping):
        raise ValueError(
            f"Invalid request: invalid type: {_serde_unexpected_kind(raw_tool_output)}, expected struct TurnToolOutput"
        )
    # Serde deserialization runs before turn_processor.rs:563 checks !input.is_empty().
    # codex-rs app-server-protocol/src/protocol/v2/turn.rs:160-167 (TurnToolOutput) &
    # message_processor.rs:125 (serde errors -> INVALID_REQUEST).
    if "name" not in raw_tool_output:
        raise ValueError("Invalid request: missing field `name`")
    raw_name = raw_tool_output["name"]
    if not isinstance(raw_name, str):
        raise ValueError(
            f"Invalid request: invalid type: {_serde_unexpected_kind(raw_name)}, expected a string"
        )
    raw_ns = raw_tool_output.get("namespace")
    if raw_ns is not None and not isinstance(raw_ns, str):
        raise ValueError(
            f"Invalid request: invalid type: {_serde_unexpected_kind(raw_ns)}, expected a string"
        )
    if "output" not in raw_tool_output:
        raise ValueError("Invalid request: missing field `output`")
    output = raw_tool_output["output"]
    _validate_function_call_output_body(output)
    retain = False
    if "retain" in raw_tool_output:
        raw_retain = raw_tool_output["retain"]
        if not isinstance(raw_retain, bool):
            raise ValueError(
                f"Invalid request: invalid type: {_serde_unexpected_kind(raw_retain)}, expected a boolean"
            )
        retain = raw_retain
    if has_non_empty_input:
        raise ValueError("`toolOutput` cannot be combined with nonempty `input`")
    # codex-rs turn_processor.rs:568-570, 630: raw .is_empty() check (no .trim()),
    # and preserve tool_output.name verbatim in FunctionCallOutput.
    if raw_name == "":
        raise ValueError("toolOutput.name must be a non-empty string")
    name = raw_name
    namespace = raw_ns.strip() if isinstance(raw_ns, str) and raw_ns.strip() else None
    raw_call_id = raw_tool_output.get("callId") if "callId" in raw_tool_output else raw_tool_output.get("call_id")
    call_id = str(raw_call_id).strip() if isinstance(raw_call_id, str) and raw_call_id.strip() else None
    if validate_image_urls:
        validate_response_item_image_urls([{"type": "function_call_output", "call_id": call_id, "name": name, "output": output}])
    return {
        "name": name,
        "namespace": namespace,
        "call_id": call_id,
        "output": copy.deepcopy(output),
        "retain": retain,
        "success": raw_tool_output.get("success"),
    }


def build_turn_tool_output_message(tool_output_spec: Mapping[str, Any]) -> Any:
    """Build the canonical LLMMessage for AppServer `turn/start` `toolOutput`.

    Mirrors ``codex-rs/core/src/session/turn_input.rs:1110-1147``:
    - preserves orphan named outputs (`call_id=None, name=Some(...)`) as native
      `function_call_output` items;
    - sets `LLMMessage.client_authored = True` iff `retain=True` so V2
      compaction retention checks the exact provenance flag.
    """
    from backend.llm.base import LLMMessage

    # codex-rs turn_processor.rs:630: preserve tool_output.name verbatim.
    name = str(tool_output_spec["name"])
    namespace = tool_output_spec.get("namespace")
    call_id = tool_output_spec.get("call_id")
    retain = bool(tool_output_spec.get("retain", False))
    raw_out_val = tool_output_spec["output"]
    if isinstance(raw_out_val, list):
        wire_output: Any = []
        for entry in raw_out_val:
            if not isinstance(entry, Mapping):
                wire_output.append(copy.deepcopy(entry))
                continue
            etype = str(entry.get("type") or "").strip()
            if etype in {"inputText", "input_text", "text"}:
                wire_output.append({"type": "input_text", "text": str(entry.get("text") or "")})
            elif etype in {"inputImage", "input_image"}:
                img_item: dict[str, Any] = {"type": "input_image"}
                if entry.get("imageUrl") is not None or entry.get("image_url") is not None:
                    img_item["image_url"] = str(
                        entry.get("imageUrl") if entry.get("imageUrl") is not None else entry.get("image_url")
                    )
                elif entry.get("file_id") is not None:
                    img_item["file_id"] = str(entry["file_id"])
                else:
                    img_item["image_url"] = ""
                if entry.get("detail") is not None:
                    img_item["detail"] = entry.get("detail")
                wire_output.append(img_item)
            elif etype in {"inputAudio", "input_audio"}:
                wire_output.append({
                    "type": "input_audio",
                    "audio_url": str(entry.get("audioUrl") or entry.get("audio_url") or ""),
                })
            else:
                wire_output.append(copy.deepcopy(dict(entry)))
        out_text = json.dumps(wire_output, ensure_ascii=False)
    elif isinstance(raw_out_val, str):
        wire_output = raw_out_val
        out_text = raw_out_val
    else:
        wire_output = copy.deepcopy(raw_out_val)
        out_text = json.dumps(raw_out_val, ensure_ascii=False)

    fco_item: dict[str, Any] = {
        "type": "function_call_output",
        "call_id": call_id,
        "name": name,
        "output": wire_output,
    }
    if namespace:
        fco_item["namespace"] = namespace
    return LLMMessage(
        role="tool",
        content=out_text,
        name=name,
        tool_call_id=call_id,
        provider_items=[fco_item],
        is_user_input=False,
        content_kind="turn.tool_output",
        content_metadata={
            "tool_name": name,
            "namespace": namespace,
            "retain": retain,
        },
        client_authored=retain,
    )


def validate_and_normalize_permissions_profile(
    raw_permissions: Any,
    *,
    has_sandbox_policy: bool,
) -> dict[str, Any] | None:
    """Validate `permissions` profile and enforce mutual exclusion with `sandboxPolicy`."""
    if raw_permissions is None:
        return None
    if has_sandbox_policy:
        raise ValueError("permissions and sandboxPolicy cannot both be set")
    if not isinstance(raw_permissions, Mapping):
        raise ValueError("permissions must be an object")
    return copy.deepcopy(dict(raw_permissions))


def _environment_path(value: str, env_id: str, label: str, *, allow_file_uri: bool) -> str:
    """LegacyAppPathString::to_inferred_path_uri uses the input's native syntax."""
    from backend.workspace.executor_paths import ExecutorPath

    if allow_file_uri and value.startswith("file:"):
        return ExecutorPath.parse(value).uri
    windows = re.match(r"[a-zA-Z]:[\\/]|[\\/]{2}", value)
    try:
        return ExecutorPath.from_native(value, convention="windows" if windows else "posix").uri
    except ValueError as exc:
        raise ValueError(f"invalid {label} for environment `{env_id}`: path `{value}` "
                         "does not use absolute POSIX or Windows path syntax") from exc


def validate_and_normalize_environments(raw_envs: Any, *, allow_file_uris: bool = False) -> list[dict[str, Any]] | None:
    """Codex request_processors.rs:645–696. Convert to executor URIs before storage."""
    if raw_envs is None:
        return None
    if not isinstance(raw_envs, list):
        raise ValueError("environments must be an array of environment selections")
    normalized: list[dict[str, Any]] = []
    for entry in raw_envs:
        if not isinstance(entry, Mapping):
            raise ValueError("each environment selection must be an object")
        env_id = str(entry.get("environmentId") or entry.get("environment_id") or entry.get("id") or "").strip()
        if not env_id:
            raise ValueError("each environment selection requires environmentId")
        if "cwd" not in entry and not allow_file_uris:
            raise ValueError("Invalid request: missing field `cwd`")
        item: dict[str, Any] = {"environment_id": env_id}
        raw_cwd = entry.get("cwd")
        if raw_cwd is not None or not allow_file_uris:
            if not isinstance(raw_cwd, str):
                raise ValueError("environment cwd must be a non-empty string")
            item["cwd"] = _environment_path(raw_cwd, env_id, "cwd", allow_file_uri=allow_file_uris)
        raw_roots = entry.get("runtimeWorkspaceRoots", entry.get("workspaceRoots", entry.get("workspace_roots")))
        if raw_roots is not None:
            if not isinstance(raw_roots, list) or not all(isinstance(r, str) for r in raw_roots):
                raise ValueError("environment workspaceRoots must be an array of non-empty strings")
            item["workspace_roots"] = list(dict.fromkeys(
                _environment_path(root, env_id, "runtime workspace root", allow_file_uri=allow_file_uris)
                for root in raw_roots))
        normalized.append(item)
    return normalized


def validate_and_normalize_runtime_workspace_roots(raw_roots: Any) -> list[str] | None:
    if raw_roots is None:
        return None
    if not isinstance(raw_roots, list) or not all(isinstance(r, str) and r.strip() for r in raw_roots):
        raise ValueError("runtimeWorkspaceRoots must be an array of non-empty strings")
    for root in raw_roots:
        if not Path(root).is_absolute():
            raise ValueError(f"invalid runtimeWorkspaceRoots: path is not absolute: {root}")
    return list(dict.fromkeys(raw_roots))


def normalize_selected_service_tier(value: Any) -> str:
    """Codex step_settings.rs:269–278. Catalog ids are case sensitive."""
    if value is None:
        return "default"
    if not isinstance(value, str):
        raise ValueError("serviceTier must be a string or null")
    return "priority" if value == "fast" else value


def validate_turn_settings_fields(params: Mapping[str, Any]) -> dict[str, Any]:
    """Validate and normalize model/effort/summary/serviceTier/approvalsReviewer/personality/disabledPluginIds."""
    out: dict[str, Any] = {}
    if "model" in params and params["model"] is not None:
        if not isinstance(params["model"], str) or not params["model"].strip():
            raise ValueError("model must be a non-empty string")
        out["model"] = params["model"].strip()
    if "effort" in params and params["effort"] is not None:
        # protocol/src/openai_models.rs::ReasoningEffort::from_str keeps
        # non-empty model-defined strings, including their original case.
        if not isinstance(params["effort"], str) or not params["effort"].strip():
            raise ValueError(f"Invalid effort: {params['effort']!r}")
        out["effort"] = params["effort"].strip()
    if "summary" in params and params["summary"] is not None:
        if not isinstance(params["summary"], str) or params["summary"].strip().lower() not in _ALLOWED_REASONING_SUMMARIES:
            raise ValueError(f"Invalid summary: {params['summary']!r}")
        out["summary"] = params["summary"].strip().lower()
    if "serviceTier" in params:
        out["service_tier"] = normalize_selected_service_tier(params["serviceTier"])
        out["has_service_tier"] = True
    if "serviceTierForTurn" in params:
        # turn_context.rs:1271–1274 copies the override verbatim. Unlike
        # persistent selections, null leaves this turn's selection unchanged.
        raw_turn_tier = params["serviceTierForTurn"]
        if raw_turn_tier is not None and not isinstance(raw_turn_tier, str):
            raise ValueError("serviceTierForTurn must be a string or null")
        out["service_tier_for_turn"] = raw_turn_tier
        out["has_service_tier_for_turn"] = True
    if "approvalsReviewer" in params and params["approvalsReviewer"] is not None:
        raw_rev = params["approvalsReviewer"]
        if not isinstance(raw_rev, str) or raw_rev.strip().lower() not in _ALLOWED_APPROVALS_REVIEWERS:
            raise ValueError(f"Invalid approvalsReviewer: {raw_rev!r}")
        out["approvals_reviewer"] = raw_rev.strip().lower()
    if "personality" in params and params["personality"] is not None:
        if not isinstance(params["personality"], str):
            raise ValueError("personality must be a string")
        out["personality"] = params["personality"].strip() or None
    if "disabledPluginIds" in params and params["disabledPluginIds"] is not None:
        raw_disabled = params["disabledPluginIds"]
        if not isinstance(raw_disabled, list) or not all(isinstance(x, str) for x in raw_disabled):
            raise ValueError("disabledPluginIds must be an array of strings")
        out["disabled_plugin_ids"] = [str(x) for x in raw_disabled]
    return out


def parse_turn_environment_requests(
    raw_envs: Any,
    *,
    default_cwd_uri: str,
) -> tuple[Any, ...]:
    """Parse normalized AppServer environment entries into TurnEnvironmentRequest objects."""
    from backend.agent.environment_selection import TurnEnvironmentRequest

    if not isinstance(raw_envs, list):
        return ()
    parsed: list[TurnEnvironmentRequest] = []
    # Earlier records may contain either URI-based or native selections.
    for entry in validate_and_normalize_environments(raw_envs, allow_file_uris=True) or ():
        env_cwd = entry.get("cwd", default_cwd_uri)
        parsed.append(
            TurnEnvironmentRequest(
                environment_id=entry["environment_id"],
                cwd=env_cwd,
                workspace_roots=tuple(entry.get("workspace_roots", [env_cwd])),
            )
        )
    return tuple(parsed)


def thread_environment_requests(manager: Any, cwd_uri: str, stored: Mapping[str, Any]) -> tuple[Any, ...]:
    """Use selected environments or the fallback workspace roots, preserving explicit empty lists."""
    from backend.agent.environment_selection import default_thread_environment_requests

    entries = stored.get("environments")
    if isinstance(entries, list):
        return parse_turn_environment_requests(entries, default_cwd_uri=cwd_uri)
    fallback = stored.get("runtime_workspace_roots")
    roots = (tuple(Path(p).as_uri() for p in fallback) if isinstance(fallback, list) else (cwd_uri,))
    return default_thread_environment_requests(manager, cwd_uri, roots)


def response_item_to_llm_message_and_v2(
    item: Mapping[str, Any],
    *,
    retain_client_developer_messages: bool | None = None,
) -> tuple[Any, dict[str, Any] | None]:
    """Convert one validated Responses API ResponseItem into an LLMMessage and optional v2 ThreadItem."""
    from backend.llm.base import LLMMessage
    from backend.llm.responses_input import pop_content_token_count

    itype = str(item.get("type") or "").strip()
    raw_copy = copy.deepcopy(dict(item))
    item_meta = raw_copy.pop("metadata", None)
    meta_dict = item_meta if isinstance(item_meta, Mapping) else {}
    explicit_client_authored = bool(
        item.get("client_authored") is True
        or item.get("clientAuthored") is True
        or meta_dict.get("client_authored") is True
        or meta_dict.get("clientAuthored") is True
    )
    if itype == "message":
        pop_content_token_count(raw_copy)
        role = str(item.get("role") or "user").strip()
        raw_content = item.get("content")
        text_parts: list[str] = []
        v2_content: list[dict[str, Any]] = []
        if isinstance(raw_content, str):
            text_parts.append(raw_content)
            v2_content.append({"type": "text", "text": raw_content})
        elif isinstance(raw_content, list):
            for part in raw_content:
                if not isinstance(part, Mapping):
                    continue
                ptype = str(part.get("type") or "").strip()
                if ptype in {"input_text", "output_text", "text"}:
                    t = str(part.get("text") or "")
                    text_parts.append(t)
                    v2_content.append({"type": "text", "text": t})
                elif ptype in {"input_image", "image", "image_url"}:
                    url = _extract_image_url_from_mapping(part)
                    if url:
                        v2_content.append({"type": "image", "url": url})
        text_joined = "\n".join(p for p in text_parts if p)
        mark_dev_client_authored = role == "developer" and (
            explicit_client_authored or retain_client_developer_messages is not False
        )
        msg = LLMMessage(
            role=role,
            content=text_joined,
            provider_items=[raw_copy],
            is_user_input=(role == "user"),
            content_kind="client_injected" if role == "developer" else "",
            content_metadata={"client_authored": True} if mark_dev_client_authored else {},
            client_authored=mark_dev_client_authored or (explicit_client_authored and role != "developer"),
        )
        v2_item: dict[str, Any] | None = None
        item_id = str(item.get("id") or f"item_{uuid.uuid4().hex[:12]}").strip()
        if role == "user":
            v2_item = {"id": item_id, "type": "userMessage", "content": v2_content or [{"type": "text", "text": text_joined}]}
        elif role == "assistant":
            v2_item = {"id": item_id, "type": "agentMessage", "text": text_joined}
        return msg, v2_item

    if itype in {"function_call", "custom_tool_call"}:
        from backend.llm.base import ToolCallEvent

        call_id = str(item.get("call_id") or item.get("callId") or f"call_{uuid.uuid4().hex[:12]}").strip()
        name = str(item.get("name") or "").strip()
        raw_args = item.get("arguments") if itype == "function_call" else item.get("input")
        if isinstance(raw_args, Mapping):
            parsed_args: dict[str, Any] = copy.deepcopy(dict(raw_args))
        elif isinstance(raw_args, str):
            try:
                loaded = json.loads(raw_args)
                parsed_args = loaded if isinstance(loaded, dict) else {"input": raw_args}
            except Exception:
                parsed_args = {"patch": raw_args} if name == "apply_patch" else {"input": raw_args}
        else:
            parsed_args = {}
        msg = LLMMessage(
            role="assistant",
            content="",
            tool_calls=[ToolCallEvent(id=call_id, name=name, arguments=parsed_args)],
            provider_items=[raw_copy],
        )
        return msg, None

    if itype in {"function_call_output", "custom_tool_call_output"}:
        call_id = str(item.get("call_id") or item.get("callId") or "").strip()
        raw_out = item.get("output")
        if isinstance(raw_out, str):
            out_text = raw_out
        else:
            out_text = json.dumps(raw_out, ensure_ascii=False)
        item_name = str(item.get("name") or "").strip() or None
        msg = LLMMessage(
            role="tool",
            content=out_text,
            name=item_name,
            tool_call_id=call_id or None,
            provider_items=[raw_copy],
            client_authored=bool(explicit_client_authored or item.get("retain")),
        )
        v2_output_item = build_v2_function_call_output_item(
            str(item.get("id") or call_id or f"fco_{uuid.uuid4().hex[:12]}"),
            str(item.get("name") or ""),
            raw_out if isinstance(raw_out, (str, list)) else out_text,
            namespace=(
                str(item.get("namespace")).strip()
                if isinstance(item.get("namespace"), str) and str(item.get("namespace")).strip()
                else None
            ),
        )
        return msg, v2_output_item

    if itype == "reasoning":
        summary_parts = []
        raw_summary = item.get("summary")
        if isinstance(raw_summary, list):
            for s in raw_summary:
                if isinstance(s, Mapping) and isinstance(s.get("text"), str):
                    summary_parts.append(s["text"])
                elif isinstance(s, str):
                    summary_parts.append(s)
        msg = LLMMessage(
            role="assistant",
            content="",
            thinking="\n".join(summary_parts),
            provider_items=[raw_copy],
        )
        return msg, None

    msg = LLMMessage(
        role="assistant",
        content="",
        provider_items=[raw_copy],
    )
    return msg, None


def _parse_turn_input(
    raw_input: Any,
    *,
    cwd: Path | None = None,
) -> tuple[str, list[dict[str, Any]], list[dict[str, str]]]:
    """Convert Codex v2 turn/start or turn/steer `input` items into prompt text, attachments, and selected skills."""
    if raw_input is None:
        return "", [], []
    if isinstance(raw_input, str):
        return raw_input, [], []
    if not isinstance(raw_input, list):
        raise ValueError("turn input must be a list of input items")
    validate_user_input_image_urls(raw_input)
    text_parts: list[str] = []
    attachments: list[dict[str, Any]] = []
    skills: list[dict[str, str]] = []
    seen_skill_paths: set[str] = set()
    for item in raw_input:
        if not isinstance(item, dict):
            raise ValueError("each turn input item must be an object")
        kind = str(item.get("type") or "")
        if kind == "text":
            text = str(item.get("text") or "")
            if text:
                text_parts.append(text)
        elif kind in {"localImage", "image"}:
            attachments.append(dict(item))
        elif kind == "skill":
            raw_path = str(item.get("path") or "").strip()
            if not raw_path:
                raise ValueError("skill input item requires a non-empty path")
            resolved = Path(raw_path).expanduser()
            if not resolved.is_absolute() and cwd is not None:
                resolved = cwd / resolved
            normalized_path = str(resolved)
            dedup_key = normalized_path.casefold()
            if dedup_key in seen_skill_paths:
                continue
            seen_skill_paths.add(dedup_key)
            raw_name = str(item.get("name") or "").strip()
            skill_name = raw_name or resolved.parent.name or resolved.stem
            skills.append({"name": skill_name, "path": normalized_path})
        elif item.get("text"):
            text_parts.append(str(item["text"]))
    return "\n\n".join(text_parts), attachments, skills


def _format_turn_input(raw_input: Any) -> tuple[str, list[dict[str, Any]]]:
    """Convert Codex v2 turn/start or turn/steer `input` items into MiniCode prompt text + attachments."""
    prompt, attachments, _skills = _parse_turn_input(raw_input)
    return prompt, attachments


def _retained_text_input(raw_input: Any) -> list[dict[str, Any]] | None:
    """Retain native text item boundaries and UI byte spans in transcript content.

    Source: installed 26.1201.41126 UserInput/TextElement schema and njnN.p/R.
    Keep the legacy single plain-text representation and all media/skill paths.
    The provider prompt still comes exclusively from `_parse_turn_input`.
    """
    if not isinstance(raw_input, list) or not raw_input:
        return None
    if any(
        not isinstance(item, dict)
        or item.get("type") != "text"
        or not isinstance(item.get("text"), str)
        or not isinstance(item.get("text_elements", []), list)
        for item in raw_input
    ):
        return None
    if len(raw_input) == 1 and not raw_input[0].get("text_elements"):
        return None
    return [{"type": "text", "text": item["text"],
             "text_elements": copy.deepcopy(item.get("text_elements", []))}
            for item in raw_input]


def _parse_mcp_tool_identity(tool_name: str, args: Mapping[str, Any]) -> tuple[str, str]:
    server_name = str(args.get("mcp_server") or args.get("server_name") or args.get("serverName") or "").strip()
    leaf_name = str(args.get("mcp_tool_name") or args.get("mcp_tool") or "").strip()
    if tool_name.startswith("mcp__"):
        parts = tool_name.split("__", 2)
        if len(parts) >= 3:
            if not server_name:
                server_name = parts[1]
            if not leaf_name:
                leaf_name = parts[2]
        elif len(parts) == 2 and not leaf_name:
            leaf_name = parts[1]
    return server_name or "mcp", leaf_name or tool_name


def _approval_decision_to_minicode(
    method: str,
    response: Any,
    *,
    tool_name: str = "",
    spec_args: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    if not isinstance(response, dict):
        return {"action": "reject"}
    if method == "item/tool/requestUserInput":
        answers = dict(response.get("answers") or {})
        is_mcp_fallback = (
            tool_name.startswith("mcp__")
            or bool((spec_args or {}).get("mcp_server"))
            or bool((spec_args or {}).get("server_name"))
            or isinstance((spec_args or {}).get("mcp_approval"), Mapping)
        )
        if is_mcp_fallback:
            from backend.mcp.approval import parse_mcp_tool_approval_answers

            question_id = (
                str((spec_args or {}).get("_mcp_approval_question_id") or "").strip()
                or None
            )
            parsed = parse_mcp_tool_approval_answers(answers, question_id=question_id)
            parsed["answers"] = answers
            return parsed
        return {"action": "approve", "answers": answers}
    if method == "mcpServer/elicitation/request":
        action = str(response.get("action") or "").strip().lower()
        raw_meta_obj = (
            response.get("_meta")
            if isinstance(response.get("_meta"), Mapping)
            else response.get("meta")
            if isinstance(response.get("meta"), Mapping)
            else None
        )
        raw_meta = copy.deepcopy(dict(raw_meta_obj)) if raw_meta_obj is not None else None
        is_ask_user = bool((spec_args or {}).get("_ask_user_elicitation")) or tool_name in {
            "request_plugin_install",
            "create_worktree",
            "ask_user",
        }
        if is_ask_user:
            if action in {"accept", "approve"}:
                normalized_action = "accept"
            elif action == "cancel":
                normalized_action = "cancel"
            else:
                normalized_action = "decline"
            result: dict[str, Any] = {
                "action": normalized_action,
                "elicitation_action": normalized_action,
            }
            content = response.get("content")
            if content is not None:
                result["content"] = copy.deepcopy(content)
            if raw_meta is not None:
                result["_meta"] = raw_meta
            return result
        if action in {"accept", "approve"}:
            result = {"action": "approve", "elicitation_action": "accept"}
            content = response.get("content")
            if content is not None:
                result["content"] = content
            if raw_meta is not None:
                result["_meta"] = raw_meta
            meta = raw_meta or {}
            content_map = content if isinstance(content, Mapping) else {}
            remember_token = str(
                meta.get("persist")
                or meta.get("remember")
                or content_map.get("persist")
                or content_map.get("remember")
                or response.get("persist")
                or ""
            ).strip().lower()
            remember_session = (
                response.get("remember_for_session") is True
                or response.get("rememberForSession") is True
                or meta.get("remember_for_session") is True
                or meta.get("rememberForSession") is True
                or content_map.get("remember_for_session") is True
                or content_map.get("rememberForSession") is True
                or remember_token in {"session", "accept_for_session", "acceptforsession"}
            )
            remember_future = (
                response.get("remember_for_future") is True
                or response.get("rememberForFuture") is True
                or meta.get("remember_for_future") is True
                or meta.get("rememberForFuture") is True
                or content_map.get("remember_for_future") is True
                or content_map.get("rememberForFuture") is True
                or remember_token in {"always", "future", "forever", "persistent", "permanent"}
            )
            if remember_session:
                result["remember_for_session"] = True
            if remember_future:
                result["remember_for_future"] = True
                result["remember_for_session"] = True
            return result
        if action == "cancel":
            from backend.mcp.approval import extract_elicitation_cancellation_reason

            cancelled: dict[str, Any] = {
                "action": "reject",
                "elicitation_action": "cancel",
                "abort_turn": True,
            }
            if raw_meta is not None:
                cancelled["_meta"] = raw_meta
                cancel_reason = extract_elicitation_cancellation_reason(raw_meta)
                if cancel_reason is not None:
                    cancelled["cancellation_reason"] = cancel_reason
            return cancelled
        declined: dict[str, Any] = {"action": "reject", "elicitation_action": "decline"}
        if raw_meta is not None:
            declined["_meta"] = raw_meta
        return declined
    if method == "item/permissions/requestApproval":
        perms = response.get("permissions")
        if isinstance(perms, dict) and perms:
            result: dict[str, Any] = {
                "action": "approve",
                "permissions": perms,
                "scope": response.get("scope", "turn"),
            }
            if "strictAutoReview" in response:
                strict = response.get("strictAutoReview")
            elif "strict_auto_review" in response:
                strict = response.get("strict_auto_review")
            else:
                strict = None
            if strict is not None:
                result["strict_auto_review"] = strict
            return result
        return {"action": "reject"}
    def _extract_execpolicy_amendment(raw: Any) -> list[str] | None:
        candidate = raw
        if isinstance(candidate, Mapping):
            for key in (
                "execpolicy_amendment",
                "execpolicyAmendment",
                "proposed_execpolicy_amendment",
                "proposedExecpolicyAmendment",
                "command",
            ):
                if key in candidate:
                    candidate = candidate.get(key)
                    break
        if isinstance(candidate, Mapping) and "command" in candidate:
            candidate = candidate.get("command")
        if not isinstance(candidate, (list, tuple)) or not candidate:
            return None
        tokens = [str(item) for item in candidate if isinstance(item, str) and item]
        return tokens if len(tokens) == len(candidate) else None

    def _extract_network_amendment(raw: Any) -> tuple[str, str] | None:
        candidate = raw
        if isinstance(candidate, Mapping):
            for key in ("network_policy_amendment", "networkPolicyAmendment"):
                if key in candidate:
                    candidate = candidate.get(key)
                    break
        if not isinstance(candidate, Mapping):
            return None
        host = str(candidate.get("host") or "").strip()
        net_action = str(candidate.get("action") or "").strip().lower()
        if not host or net_action not in {"allow", "deny"}:
            return None
        return host, net_action

    raw_decision = response.get("decision")
    if isinstance(raw_decision, Mapping):
        if "acceptWithExecpolicyAmendment" in raw_decision or "accept_with_execpolicy_amendment" in raw_decision:
            inner = raw_decision.get("acceptWithExecpolicyAmendment")
            if inner is None:
                inner = raw_decision.get("accept_with_execpolicy_amendment")
            tokens = _extract_execpolicy_amendment(inner)
            if tokens is None:
                return {"action": "reject"}
            return {
                "action": "approve",
                "decision": {
                    "approved_execpolicy_amendment": {
                        "proposed_execpolicy_amendment": tokens,
                    }
                },
                "execpolicy_amendment": tokens,
            }
        if "applyNetworkPolicyAmendment" in raw_decision or "apply_network_policy_amendment" in raw_decision:
            inner = raw_decision.get("applyNetworkPolicyAmendment")
            if inner is None:
                inner = raw_decision.get("apply_network_policy_amendment")
            parsed_net = _extract_network_amendment(inner)
            if parsed_net is None:
                return {"action": "reject"}
            net_host, net_action = parsed_net
            amendment_obj = {"host": net_host, "action": net_action}
            return {
                "action": "reject" if net_action == "deny" else "approve",
                "decision": {
                    "network_policy_amendment": {
                        "network_policy_amendment": amendment_obj,
                    }
                },
                "network_policy_amendment": dict(amendment_obj),
            }
        return {"action": "reject"}
    decision = str(raw_decision or "").strip()
    if decision in {"accept", "acceptForSession"}:
        # Codex parity: `network_access` expects "approved_for_session" whereas
        # `ExecPolicyDecision.available_decisions()` only accepts "approved".
        resolved_decision = (
            "approved_for_session"
            if decision == "acceptForSession" and tool_name == "network_access"
            else "approved"
        )
        return {
            "action": "approve",
            "decision": resolved_decision,
            **({"persist": True} if decision == "acceptForSession" else {}),
        }
    if decision == "acceptWithExecpolicyAmendment":
        raw_exec = (
            response.get("execpolicy_amendment")
            if "execpolicy_amendment" in response
            else response.get("execpolicyAmendment")
        )
        tokens = _extract_execpolicy_amendment(raw_exec)
        if tokens is None:
            return {"action": "reject"}
        return {
            "action": "approve",
            "decision": {
                "approved_execpolicy_amendment": {
                    "proposed_execpolicy_amendment": tokens,
                }
            },
            "execpolicy_amendment": tokens,
        }
    if decision == "applyNetworkPolicyAmendment":
        raw_net = (
            response.get("network_policy_amendment")
            if "network_policy_amendment" in response
            else response.get("networkPolicyAmendment")
        )
        parsed_net = _extract_network_amendment(raw_net)
        if parsed_net is None:
            return {"action": "reject"}
        net_host, net_action = parsed_net
        amendment_obj = {"host": net_host, "action": net_action}
        return {
            "action": "reject" if net_action == "deny" else "approve",
            "decision": {
                "network_policy_amendment": {
                    "network_policy_amendment": amendment_obj,
                }
            },
            "network_policy_amendment": dict(amendment_obj),
        }
    if decision == "cancel":
        return {"action": "reject", "decision": "abort", "abort_turn": True}
    # Codex parity: `decline` denies only this single tool call and allows the
    # agent to continue the turn (never inject `"decision": "abort"`).
    return {"action": "reject"}


def _core_available_decision_to_codex_v2(decision: Any) -> Any:
    """Translate Core snake_case approval decisions to Codex v2 camelCase wire values (`v2/item.rs:91-114`)."""
    if isinstance(decision, str):
        mapping = {
            "approved": "accept",
            "accept": "accept",
            "approved_for_session": "acceptForSession",
            "acceptForSession": "acceptForSession",
            "abort": "cancel",
            "cancel": "cancel",
            "denied": "decline",
            "decline": "decline",
            "timed_out": "decline",
            "approved_mcp_policy_amendment": "decline",
        }
        return mapping.get(decision.strip(), decision)
    if isinstance(decision, Mapping):
        if "acceptWithExecpolicyAmendment" in decision:
            inner = decision["acceptWithExecpolicyAmendment"]
            if isinstance(inner, Mapping):
                tokens = inner.get("execpolicy_amendment") or inner.get("proposed_execpolicy_amendment") or []
                return {"acceptWithExecpolicyAmendment": {"execpolicy_amendment": [str(t) for t in tokens]}}
            return copy.deepcopy(dict(decision))
        if "approved_execpolicy_amendment" in decision:
            inner = decision["approved_execpolicy_amendment"]
            tokens = (
                inner.get("proposed_execpolicy_amendment") or inner.get("execpolicy_amendment") or []
                if isinstance(inner, Mapping)
                else (inner if isinstance(inner, list) else [])
            )
            return {"acceptWithExecpolicyAmendment": {"execpolicy_amendment": [str(t) for t in tokens]}}
        if "applyNetworkPolicyAmendment" in decision:
            inner = decision["applyNetworkPolicyAmendment"]
            if isinstance(inner, Mapping):
                amend = inner.get("network_policy_amendment") if isinstance(inner.get("network_policy_amendment"), Mapping) else inner
                return {
                    "applyNetworkPolicyAmendment": {
                        "network_policy_amendment": {
                            "host": str(amend.get("host") or ""),
                            "action": str(amend.get("action") or "allow"),
                        }
                    }
                }
            return copy.deepcopy(dict(decision))
        if "network_policy_amendment" in decision:
            inner = decision["network_policy_amendment"]
            amend = (
                inner.get("network_policy_amendment")
                if isinstance(inner, Mapping) and isinstance(inner.get("network_policy_amendment"), Mapping)
                else (inner if isinstance(inner, Mapping) else {})
            )
            return {
                "applyNetworkPolicyAmendment": {
                    "network_policy_amendment": {
                        "host": str(amend.get("host") or ""),
                        "action": str(amend.get("action") or "allow"),
                    }
                }
            }
        if "denied" in decision:
            return "decline"
    return decision


def without_thread_item_media(item: Mapping[str, Any]) -> dict[str, Any]:
    """Strip inline media payloads from an App-Server ThreadItem (`notification_media.rs`)."""
    copied = copy.deepcopy(dict(item))
    item_type = str(copied.get("type") or "").strip()
    if item_type == "userMessage":
        content = copied.get("content")
        if isinstance(content, list):
            copied["content"] = [
                entry
                for entry in content
                if not (
                    isinstance(entry, Mapping)
                    and str(entry.get("type") or "").strip() in {"image", "audio"}
                )
            ]
    elif item_type == "dynamicToolCall":
        content_items = copied.get("contentItems")
        if isinstance(content_items, list):
            copied["contentItems"] = [
                entry
                for entry in content_items
                if not (
                    isinstance(entry, Mapping)
                    and str(entry.get("type") or "").strip()
                    in {"inputImage", "inputAudio", "input_image", "input_audio"}
                )
            ]
    elif item_type == "functionCallOutput":
        output = copied.get("output")
        if isinstance(output, list):
            copied["output"] = [
                entry
                for entry in output
                if not (
                    isinstance(entry, Mapping)
                    and str(entry.get("type") or "").strip()
                    in {"inputImage", "inputAudio", "input_image", "input_audio"}
                )
            ]
    elif item_type == "mcpToolCall":
        result = copied.get("result")
        if isinstance(result, dict) and isinstance(result.get("content"), list):
            result["content"] = [
                entry
                for entry in result["content"]
                if not (
                    isinstance(entry, Mapping)
                    and (
                        str(entry.get("type") or "").strip() in {"image", "audio"}
                        or (
                            isinstance(entry.get("resource"), Mapping)
                            and entry["resource"].get("blob") is not None
                        )
                    )
                )
            ]
    elif item_type == "imageGeneration":
        if isinstance(copied.get("image"), dict):
            copied["image"] = {"result": ""}
        if "result" in copied:
            copied["result"] = ""
    return copied


def without_raw_response_item_media(item: Mapping[str, Any]) -> dict[str, Any]:
    """Strip inline media payloads from a rawResponseItem/completed item (`notification_media.rs`)."""
    copied = copy.deepcopy(dict(item))
    item_type = str(copied.get("type") or "").strip()
    if item_type == "message":
        content = copied.get("content")
        if isinstance(content, list):
            copied["content"] = [
                entry
                for entry in content
                if not (
                    isinstance(entry, Mapping)
                    and str(entry.get("type") or "").strip()
                    in {"input_image", "input_audio", "inputImage", "inputAudio"}
                )
            ]
    elif item_type in {"function_call_output", "custom_tool_call_output"}:
        output = copied.get("output")
        if isinstance(output, list):
            copied["output"] = [
                entry
                for entry in output
                if not (
                    isinstance(entry, Mapping)
                    and str(entry.get("type") or "").strip()
                    in {"input_image", "input_audio", "inputImage", "inputAudio"}
                )
            ]
    elif item_type == "image_generation_call":
        copied["result"] = ""
    return copied


def without_notification_media(method: str, payload: Mapping[str, Any]) -> dict[str, Any]:
    """Strip inline media payloads from App-Server notifications per Feature::OmitAppServerNotificationMedia."""
    copied = copy.deepcopy(dict(payload))
    if method in {"item/started", "item/completed"} and isinstance(copied.get("item"), Mapping):
        copied["item"] = without_thread_item_media(copied["item"])
    elif method == "rawResponseItem/completed" and isinstance(copied.get("item"), Mapping):
        copied["item"] = without_raw_response_item_media(copied["item"])
    return copied


def _minicode_approval_to_codex_request(
    thread_id: str,
    turn_id: str,
    request_id: str,
    tool_name: str,
    args: dict[str, Any],
    *,
    tool_call_mcp_elicitation: bool = True,
) -> tuple[str, dict[str, Any]]:
    raw_started = args.get("started_at_ms")
    started_at_ms = (
        int(raw_started)
        if raw_started is not None and not isinstance(raw_started, bool)
        else int(time.time() * 1000)
    )
    if tool_name == "request_user_input":
        raw_blocking = args.get("isBlocking") if "isBlocking" in args else args.get("is_blocking")
        is_blocking = True if raw_blocking is None else bool(raw_blocking)
        return "item/tool/requestUserInput", {
            "threadId": thread_id,
            "turnId": turn_id,
            "itemId": request_id,
            "questions": list(args.get("questions") or []),
            "isBlocking": is_blocking,
        }
    if tool_name in {"apply_patch", "write_file", "edit_file", "file_change"}:
        payload: dict[str, Any] = {
            "threadId": thread_id,
            "turnId": turn_id,
            "itemId": request_id,
            "startedAtMs": started_at_ms,
            "reason": str(args.get("reason") or "") or None,
            "grantRoot": str(args["grant_root"]) if args.get("grant_root") else (
                str(args["grantRoot"]) if args.get("grantRoot") else None
            ),
        }
        return "item/fileChange/requestApproval", payload
    if tool_name == "request_permissions":
        payload: dict[str, Any] = {
            "threadId": thread_id,
            "turnId": turn_id,
            "itemId": request_id,
            "reason": args.get("reason") or "",
            "permissions": args.get("permissions") or {},
            "startedAtMs": started_at_ms,
        }
        if args.get("cwd"):
            payload["cwd"] = str(args["cwd"])
        if args.get("environment_id"):
            payload["environmentId"] = str(args["environment_id"])
        return "item/permissions/requestApproval", payload
    if args.get("_ask_user_elicitation") or (
        tool_name in {"request_plugin_install", "create_worktree", "ask_user"}
        and ("schema" in args or "requested_schema" in args or args.get("mode") in {"form", "url"})
    ):
        mode = str(args.get("mode") or "form").strip().lower()
        if mode not in {"form", "url"}:
            mode = "form"
        message = str(args.get("question") or args.get("message") or args.get("reason") or "").strip()
        server_name = str(
            args.get("serverName") or args.get("server_name") or args.get("mcp_server") or "minicode"
        ).strip() or "minicode"
        meta = copy.deepcopy(dict(args["_meta"])) if isinstance(args.get("_meta"), Mapping) else {}
        if tool_name and "tool_name" not in meta:
            meta["tool_name"] = tool_name
        if "tool_call_id" not in meta:
            meta["tool_call_id"] = request_id
        payload = {
            "threadId": thread_id,
            "turnId": turn_id,
            "serverName": server_name,
            "mode": mode,
            "message": message,
            "_meta": meta,
        }
        if mode == "url":
            payload["url"] = str(args.get("url") or "")
            raw_elic_id = args.get("elicitation_id") or args.get("elicitationId")
            if raw_elic_id:
                payload["elicitationId"] = str(raw_elic_id)
        else:
            raw_schema = (
                args.get("requested_schema")
                if isinstance(args.get("requested_schema"), Mapping)
                else args.get("schema")
            )
            if not isinstance(raw_schema, Mapping):
                raw_schema = {"type": "object", "properties": {}}
            payload["requestedSchema"] = copy.deepcopy(dict(raw_schema))
        return "mcpServer/elicitation/request", payload
    if tool_name.startswith("mcp__") or args.get("mcp_server") or args.get("server_name") or isinstance(args.get("mcp_approval"), Mapping):
        from backend.mcp.approval import (
            MCP_TOOL_APPROVAL_QUESTION_ID_PREFIX,
            build_mcp_tool_approval_elicitation_request,
            build_mcp_tool_approval_question,
        )

        server_name, leaf_tool = _parse_mcp_tool_identity(tool_name, args)
        mcp_snapshot = args.get("mcp_approval") if isinstance(args.get("mcp_approval"), Mapping) else {}
        if isinstance(mcp_snapshot.get("server"), str) and mcp_snapshot["server"].strip():
            server_name = mcp_snapshot["server"].strip()
        if isinstance(mcp_snapshot.get("tool_name"), str) and mcp_snapshot["tool_name"].strip():
            leaf_tool = mcp_snapshot["tool_name"].strip()
        allow_session = bool(mcp_snapshot.get("allow_session_remember", args.get("allow_session_remember", False)))
        allow_persistent = bool(mcp_snapshot.get("allow_persistent_approval", args.get("allow_persistent_approval", False)))
        raw_reason = str(args.get("reason") or "").strip() or None
        excluded_arg_keys = {
            "reason",
            "requested_schema",
            "_meta",
            "mcp_server",
            "server_name",
            "serverName",
            "mcp_tool_name",
            "mcp_tool",
            "mcp_approval",
            "started_at_ms",
            "allow_session_remember",
            "allow_persistent_approval",
        }
        tool_params = {
            k: v for k, v in args.items() if k not in excluded_arg_keys
        } or None
        if not tool_call_mcp_elicitation:
            question_id = f"{MCP_TOOL_APPROVAL_QUESTION_ID_PREFIX}_{request_id}"
            args["_mcp_approval_question_id"] = question_id
            question = build_mcp_tool_approval_question(
                question_id=question_id,
                server=server_name,
                tool_name=leaf_tool,
                connector_name=str(mcp_snapshot.get("connector_name") or "").strip() or None,
                allow_session_remember=allow_session,
                allow_persistent_approval=allow_persistent,
                message_override=raw_reason,
            )
            return "item/tool/requestUserInput", {
                "threadId": thread_id,
                "turnId": turn_id,
                "itemId": request_id,
                "questions": [question],
                "isBlocking": True,
            }
        requested_schema = args.get("requested_schema")
        extra_meta = args.get("_meta") if isinstance(args.get("_meta"), Mapping) else None
        payload = build_mcp_tool_approval_elicitation_request(
            thread_id=thread_id,
            turn_id=turn_id,
            request_id=request_id,
            server=server_name,
            tool_name=leaf_tool,
            message=raw_reason,
            requested_schema=requested_schema if isinstance(requested_schema, Mapping) else None,
            metadata=mcp_snapshot or None,
            tool_params=tool_params,
            allow_session_remember=allow_session,
            allow_persistent_approval=allow_persistent,
            extra_meta=extra_meta,
        )
        return "mcpServer/elicitation/request", payload
    raw_command = (
        args.get("display_command")
        if args.get("display_command") is not None
        else (args.get("command") if args.get("command") is not None else args.get("cmd"))
    )
    if isinstance(raw_command, list):
        command_str = " ".join(str(part) for part in raw_command)
    else:
        command_str = str(raw_command or "")
    payload: dict[str, Any] = {
        "threadId": thread_id,
        "turnId": turn_id,
        "itemId": request_id,
        "startedAtMs": started_at_ms,
        "command": command_str,
        "cwd": str(args.get("cwd") or args.get("workdir") or ""),
        "reason": str(args.get("reason") or ""),
    }
    if args.get("approval_id"):
        payload["approvalId"] = str(args["approval_id"])
    human_only = bool(args.get("requires_human_approval") or args.get("approval_kind") == "human_command")
    if not human_only and args.get("proposed_execpolicy_amendment") is not None:
        payload["proposedExecpolicyAmendment"] = args["proposed_execpolicy_amendment"]
    if not human_only and args.get("proposed_network_policy_amendments") is not None:
        payload["proposedNetworkPolicyAmendments"] = args["proposed_network_policy_amendments"]
    raw_net_ctx = (
        args.get("network_approval_context")
        if args.get("network_approval_context") is not None
        else args.get("networkApprovalContext")
    )
    if isinstance(raw_net_ctx, Mapping):
        net_host = str(raw_net_ctx.get("host") or "").strip()
        net_proto = str(raw_net_ctx.get("protocol") or "").strip()
        if net_host and net_proto:
            payload["networkApprovalContext"] = {"host": net_host, "protocol": net_proto}
    if args.get("available_decisions") is not None:
        raw_decisions = args["available_decisions"]
        if isinstance(raw_decisions, list):
            payload["availableDecisions"] = [
                _core_available_decision_to_codex_v2(item) for item in raw_decisions
            ]
        else:
            payload["availableDecisions"] = raw_decisions
    return "item/commandExecution/requestApproval", payload


_DYNAMIC_TOOL_NAME_MAX_LEN = 128
_DYNAMIC_TOOL_NAMESPACE_MAX_LEN = 64
_DYNAMIC_TOOL_NAMESPACE_DESCRIPTION_MAX_LEN = 1024
_DYNAMIC_TOOL_IDENTIFIER_RE = re.compile(r"^[a-zA-Z0-9_-]+$")
_RESERVED_RESPONSES_NAMESPACES = frozenset({
    "api_tool",
    "browser",
    "computer",
    "container",
    "file_search",
    "functions",
    "image_gen",
    "multi_tool_use",
    "python",
    "python_user_visible",
    "submodel_delegator",
    "terminal",
    "tool_search",
    "web",
})


def _escape_dynamic_identifier(value: str) -> str:
    # Rust str::escape_default in thread_processor.rs::validate_dynamic_tools.
    escapes = {"\n": r"\n", "\r": r"\r", "\t": r"\t", "\\": "\\\\", '"': '\\"', "'": "\\'"}
    return "".join(escapes.get(char, char if " " <= char <= "~" else f"\\u{{{ord(char):x}}}") for char in value)


def _validate_dynamic_tool_identifier(value: str, label: str, max_len: int) -> None:
    if not _DYNAMIC_TOOL_IDENTIFIER_RE.fullmatch(value):
        raise ValueError(f"{label} must match ^[a-zA-Z0-9_-]+$ to match Responses API: {_escape_dynamic_identifier(value)}")
    if len(value) > max_len:
        raise ValueError(f"{label} must be at most {max_len} characters to match Responses API: {value}")


def _validate_dynamic_tool_namespace(raw_ns: str, description: str = "") -> str:
    ns = raw_ns.strip()
    if not ns:
        raise ValueError("dynamic tool namespace must not be empty")
    if ns != raw_ns:
        raise ValueError(f"dynamic tool namespace has leading/trailing whitespace: {_escape_dynamic_identifier(raw_ns)}")
    _validate_dynamic_tool_identifier(ns, "dynamic tool namespace", _DYNAMIC_TOOL_NAMESPACE_MAX_LEN)
    if len(description) > _DYNAMIC_TOOL_NAMESPACE_DESCRIPTION_MAX_LEN:
        raise ValueError(
            f"dynamic tool namespace description must be at most {_DYNAMIC_TOOL_NAMESPACE_DESCRIPTION_MAX_LEN} characters"
        )
    if ns == "mcp" or ns.startswith("mcp__"):
        raise ValueError(f"dynamic tool namespace is reserved: {ns}")
    if ns in _RESERVED_RESPONSES_NAMESPACES:
        raise ValueError(f"dynamic tool namespace collides with a reserved Responses API namespace: {ns}")
    return ns


def _validate_dynamic_tool_function(
    entry: Mapping[str, Any],
    *,
    namespace: str | None,
    namespace_description: str | None = None,
    seen_names: set[tuple[str | None, str]],
    allow_legacy_expose: bool = False,
) -> dict[str, Any]:
    raw_name = entry.get("name")
    if not isinstance(raw_name, str) or not raw_name.strip():
        raise ValueError("dynamic tool name must not be empty")
    name = raw_name.strip()
    if name != raw_name:
        raise ValueError(f"dynamic tool name has leading/trailing whitespace: {_escape_dynamic_identifier(raw_name)}")
    _validate_dynamic_tool_identifier(name, "dynamic tool name", _DYNAMIC_TOOL_NAME_MAX_LEN)
    if name == "mcp" or name.startswith("mcp__"):
        raise ValueError(f"dynamic tool name is reserved: {name}")
    full_key = (namespace, name)
    if full_key in seen_names:
        if namespace:
            raise ValueError(f"duplicate dynamic tool name in namespace {namespace}: {name}")
        raise ValueError(f"duplicate dynamic tool name: {name}")
    seen_names.add(full_key)
    raw_defer = entry.get("deferLoading") if "deferLoading" in entry else entry.get("defer_loading")
    if raw_defer is not None and not isinstance(raw_defer, bool):
        raise ValueError(f"dynamicTools[{name}].deferLoading must be a boolean")
    defer_loading = bool(raw_defer) if raw_defer is not None else False
    if allow_legacy_expose and raw_defer is None:
        raw_expose = entry.get("exposeToContext") if "exposeToContext" in entry else entry.get("expose_to_context")
        if raw_expose is not None:
            if not isinstance(raw_expose, bool):
                raise ValueError(f"dynamicTools[{name}].exposeToContext must be a boolean")
            defer_loading = not raw_expose
    if defer_loading and namespace is None:
        raise ValueError(f"deferred dynamic tool must include a namespace: {name}")
    description = str(entry.get("description") or "")
    input_schema = entry.get("inputSchema", entry.get("input_schema", {"type": "object", "properties": {}}))
    if isinstance(input_schema, Mapping):
        input_schema = dict(input_schema)
    try:
        parse_tool_input_schema(input_schema, allow_positional=True)
    except ToolInputSchemaError as exc:
        raise ValueError(f"dynamic tool input schema is not supported for {name}: {exc.reason}") from exc
    spec_entry: dict[str, Any] = {
        "name": name,
        "description": description,
        "inputSchema": copy.deepcopy(input_schema),
    }
    if namespace is not None:
        spec_entry["namespace"] = namespace
        if namespace_description is not None:
            spec_entry["namespaceDescription"] = namespace_description
    if defer_loading:
        spec_entry["deferLoading"] = True
    return spec_entry


def normalize_dynamic_tools(raw_tools: Any) -> list[dict[str, Any]]:
    """Validate Codex v2 dynamicTools declarations (canonical and legacy formats)."""
    if raw_tools is None:
        return []
    if not isinstance(raw_tools, list):
        raise ValueError("dynamicTools must be an array")
    if not raw_tools:
        return []

    from .dynamic_tools import canonical_dynamic_tools

    for entry in raw_tools:
        if not isinstance(entry, Mapping):
            raise ValueError("Each dynamicTools entry must be an object")

    has_canonical = canonical_dynamic_tools(raw_tools, internal=True)

    normalized: list[dict[str, Any]] = []
    seen_names: set[tuple[str | None, str]] = set()
    seen_namespaces: set[str] = set()

    if has_canonical:
        for entry in raw_tools:
            entry_type = str(entry.get("type") or "").strip()
            if entry_type == "function":
                normalized.append(
                    _validate_dynamic_tool_function(entry, namespace=None, seen_names=seen_names)
                )
            elif entry_type == "namespace":
                raw_ns = entry.get("name")
                if not isinstance(raw_ns, str):
                    raise ValueError("dynamic tool namespace must be a string")
                ns_desc = str(entry.get("description") or "")
                ns = _validate_dynamic_tool_namespace(raw_ns, ns_desc)
                if ns in seen_namespaces:
                    raise ValueError(f"duplicate dynamic tool namespace: {ns}")
                seen_namespaces.add(ns)
                ns_tools = entry.get("tools")
                if not isinstance(ns_tools, list) or not ns_tools:
                    raise ValueError(f"dynamic tool namespace must contain at least one tool: {ns}")
                for sub in ns_tools:
                    if not isinstance(sub, Mapping) or str(sub.get("type") or "").strip() != "function":
                        raise ValueError(f"dynamic tool namespace {ns} tools must be function objects")
                    normalized.append(
                        _validate_dynamic_tool_function(
                            sub,
                            namespace=ns,
                            namespace_description=ns_desc,
                            seen_names=seen_names,
                        )
                    )
            else:
                raise ValueError(f"Unsupported dynamicTools entry type: {entry_type!r}")
        return normalized

    for entry in raw_tools:
        raw_ns = entry.get("namespace")
        namespace: str | None = None
        if raw_ns is not None:
            if not isinstance(raw_ns, str):
                raise ValueError("dynamic tool namespace must be a string")
            if raw_ns != "":
                namespace = _validate_dynamic_tool_namespace(raw_ns)
        legacy_ns_desc: str | None = None
        if namespace is not None:
            raw_legacy_ns_desc = (
                entry.get("namespaceDescription")
                if "namespaceDescription" in entry
                else entry.get("namespace_description")
            )
            if raw_legacy_ns_desc is not None:
                if not isinstance(raw_legacy_ns_desc, str):
                    raise ValueError("dynamic tool namespace description must be a string")
                if len(raw_legacy_ns_desc) > _DYNAMIC_TOOL_NAMESPACE_DESCRIPTION_MAX_LEN:
                    raise ValueError(
                        f"dynamic tool namespace description must be at most {_DYNAMIC_TOOL_NAMESPACE_DESCRIPTION_MAX_LEN} characters"
                    )
                legacy_ns_desc = raw_legacy_ns_desc
        normalized.append(
            _validate_dynamic_tool_function(
                entry,
                namespace=namespace,
                namespace_description=legacy_ns_desc,
                seen_names=seen_names,
                allow_legacy_expose=True,
            )
        )
    return normalized


def _normalize_turn_diff_updated_payload(
    event_data: Mapping[str, Any],
    *,
    thread_id: str,
    turn_id: str,
) -> dict[str, Any] | None:
    event_tid = str(event_data.get("thread_id") or event_data.get("threadId") or "").strip()
    if event_tid and event_tid != thread_id:
        return None
    diff = event_data.get("diff")
    if not isinstance(diff, str):
        return None
    return {
        "threadId": thread_id,
        "turnId": turn_id,
        "diff": diff,
    }


def _build_token_usage_breakdown(usage: Mapping[str, Any] | None) -> dict[str, int]:
    data = usage if isinstance(usage, Mapping) else {}
    input_tokens = int(data.get("inputTokens") if "inputTokens" in data else (data.get("input_tokens") or 0))
    cached_input_tokens = int(
        data.get("cachedInputTokens")
        if "cachedInputTokens" in data
        else (data.get("cache_read_input_tokens") or data.get("cached_input_tokens") or 0)
    )
    cache_write_input_tokens = int(
        data.get("cacheWriteInputTokens")
        if "cacheWriteInputTokens" in data
        else (data.get("cache_creation_input_tokens") or data.get("cache_write_input_tokens") or 0)
    )
    output_tokens = int(data.get("outputTokens") if "outputTokens" in data else (data.get("output_tokens") or 0))
    reasoning_output_tokens = int(
        data.get("reasoningOutputTokens")
        if "reasoningOutputTokens" in data
        else (data.get("reasoning_output_tokens") or data.get("reasoning_tokens") or 0)
    )
    raw_total = data.get("totalTokens") if "totalTokens" in data else data.get("total_tokens")
    total_tokens = int(raw_total) if raw_total is not None else (input_tokens + output_tokens)
    return {
        "totalTokens": total_tokens,
        "inputTokens": input_tokens,
        "cachedInputTokens": cached_input_tokens,
        "cacheWriteInputTokens": cache_write_input_tokens,
        "outputTokens": output_tokens,
        "reasoningOutputTokens": reasoning_output_tokens,
    }


def _accumulate_token_usage(
    prior: Mapping[str, Any] | None,
    delta: Mapping[str, int],
) -> dict[str, int]:
    base = _build_token_usage_breakdown(prior)
    return {
        key: int(base.get(key, 0)) + int(delta.get(key, 0))
        for key in (
            "totalTokens",
            "inputTokens",
            "cachedInputTokens",
            "cacheWriteInputTokens",
            "outputTokens",
            "reasoningOutputTokens",
        )
    }


def _dynamic_tool_declaration(spec: Mapping[str, Any], *, registered_name: str | None = None) -> type | None:
    """Expose the client declaration before an executing turn or RPC session exists."""
    from backend.tools.base import BaseTool, PermissionLevel, ToolSchema, default_namespace_description
    from backend.tools.contracts import ToolSpec
    from backend.tools.tool_search import dynamic_tool_search_text

    if not isinstance(spec, Mapping) or not spec.get("name"):
        return None
    raw_name = str(spec["name"])
    namespace = str(spec.get("namespace") or "").strip() or None
    legacy_name = f"{namespace}__{raw_name}" if namespace else raw_name
    reg_name = registered_name or legacy_name
    tool_description = str(spec.get("description") or "")
    raw_ns_desc = (
        spec.get("namespaceDescription")
        if "namespaceDescription" in spec
        else spec.get("namespace_description")
    )
    if namespace is not None:
        namespace_description = (
            raw_ns_desc
            if isinstance(raw_ns_desc, str) and raw_ns_desc.strip()
            else default_namespace_description(namespace)
        )
    else:
        namespace_description = ""
    supplied = spec.get("inputSchema", {"type": "object", "properties": {}})
    try:
        model_parameters = parse_tool_input_schema(supplied, allow_positional=True)
    except ToolInputSchemaError:
        # DynamicToolHandler::from_parts skips an unrepresentable saved tool.
        # Never rewrite a historical catalog or discard the rest of the turn.
        return None
    input_schema = copy.deepcopy(dict(supplied)) if isinstance(supplied, Mapping) else {}
    is_deferred = bool(spec.get("deferLoading") or spec.get("defer_loading"))

    class _DynamicDeclaration(BaseTool):
        name = reg_name
        description = tool_description
        permission = PermissionLevel.AUTO
        read_only = False
        supports_parallel_tool_calls = True
        idempotent = False
        third_party = True
        is_dynamic_tool = True
        policy_deny_aliases = (legacy_name,) if reg_name != legacy_name else ()
        dynamic_namespace = namespace
        dynamic_tool_name = raw_name
        model_namespace = namespace or ""
        model_tool_name = raw_name
        model_namespace_description = namespace_description
        search_hint = dynamic_tool_search_text(namespace, namespace_description, raw_name, tool_description, model_parameters)

        def get_spec(self) -> ToolSpec:
            return ToolSpec(
                name=self.name,
                exposure="deferred" if is_deferred else "core",
                toolset="extension",
                third_party=True,
                namespace=namespace or "functions",
                is_dynamic_tool=True,
                policy_deny_aliases=self.policy_deny_aliases,
            )

        def get_schema(self) -> ToolSchema:
            return ToolSchema(
                name=self.name,
                description=self.description,
                parameters=input_schema,
                namespace=namespace or "",
                namespace_description=namespace_description,
                namespace_tool_name=raw_name if namespace or reg_name != raw_name else "",
            )

        def model_schema(self) -> ToolSchema:
            return replace(self.get_schema(), parameters=copy.deepcopy(model_parameters))

        async def execute(self, args, context=None):
            raise RuntimeError("Dynamic tool execution requires an active turn")

    return _DynamicDeclaration


def _create_app_server_dynamic_tool(
    spec: Mapping[str, Any],
    *,
    registered_name: str | None = None,
    session: JsonRpcSession,
    thread_id: str,
    turn_id: str,
    active_turn: ActiveTurn,
    safe_notify: Callable[[str, dict[str, Any]], Any],
    supported_result_format: str | None = None,
) -> Any:
    from backend.tools.base import CodeModeToolResult, CodeModeToolResultFormat, ToolResult

    declaration = _dynamic_tool_declaration(spec, registered_name=registered_name)
    if declaration is None:
        return None
    namespace, raw_name = declaration.dynamic_namespace, declaration.dynamic_tool_name
    identity_payload = {"namespace": namespace, "tool": raw_name}

    class _DynamicClientTool(declaration):
        async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
            call_id = str(getattr(context, "tool_call_id", "") or f"dyn_{uuid.uuid4().hex[:12]}")

            def cancelled_result(*, dispatched: bool) -> ToolResult:
                cancel_message = "dynamic tool call was cancelled before receiving a response"
                result = ToolResult(
                    cancel_message,
                    is_error=True,
                    status="cancelled",
                    native_tool_output=cancel_message,
                    runtime_metadata={
                        "dynamic_content_items": [],
                        "dynamic_tool_identity": dict(identity_payload),
                    },
                )
                # dynamic.rs finishes a dispatched call on cancellation. The
                # registry can cancel this coroutine before it returns a value.
                pending = getattr(context, "cancelled_tool_results", None)
                if (dispatched and supported_result_format is not None and active_turn.cancel_event.is_set()
                        and pending is not None and context.result_sink is None):
                    pending[call_id] = result
                return result

            if active_turn.cancel_event.is_set():
                return cancelled_result(dispatched=False)
            req_params: dict[str, Any] = {
                "threadId": thread_id,
                "turnId": turn_id,
                "callId": call_id,
                "namespace": namespace,
                "tool": raw_name,
                "arguments": copy.deepcopy(args or {}),
            }
            next_req_id = getattr(session, "next_request_id", None)
            if supported_result_format is not None:
                req_params["supportedResultFormat"] = supported_result_format
                req_coro = session.send_request("item/tool/call", req_params, timeout=None)
            elif callable(next_req_id):
                rpc_request_id = next_req_id()
                req_coro = session.send_request("item/tool/call", req_params, request_id=rpc_request_id)
            else:
                rpc_request_id = call_id
                req_coro = session.send_request("item/tool/call", req_params)
            req_task = asyncio.create_task(req_coro)
            cancel_task = asyncio.create_task(active_turn.cancel_event.wait())
            try:
                done, _ = await asyncio.wait(
                    {req_task, cancel_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if cancel_task in done and req_task not in done:
                    req_task.cancel()
                    await asyncio.gather(req_task, return_exceptions=True)
                    return cancelled_result(dispatched=True)
                response = req_task.result()
            except asyncio.CancelledError:
                cancelled_result(dispatched=True)
                req_task.cancel()
                await asyncio.gather(req_task, return_exceptions=True)
                raise
            except Exception:
                # dynamic_tools.rs keeps private JSON-RPC error bodies out
                # of model history and public notifications.
                response = {"success": False, "contentItems": [
                    {"type": "inputText", "text": "dynamic tool request failed"},
                ]}
            finally:
                if not cancel_task.done():
                    cancel_task.cancel()
                    await asyncio.gather(cancel_task, return_exceptions=True)
                if supported_result_format is None:
                    await safe_notify("serverRequest/resolved", {"threadId": thread_id, "requestId": rpc_request_id})

            decoded = _decode_dynamic_tool_result(response, desktop_rpc=supported_result_format is not None)
            success, canonical_items = decoded.success, decoded.content_items
            native_output = _dynamic_content_items_to_native_output(canonical_items)
            text_parts: list[str] = []
            images: list[dict[str, Any]] = []
            audios: list[dict[str, Any]] = []
            for item in canonical_items:
                itype = item["type"]
                if itype == "inputText":
                    text_parts.append(item["text"])
                elif itype == "inputImage":
                    url = item["imageUrl"]
                    if url[:5].lower() == "data:" and "," in url:
                        meta_part, b64 = url[5:].split(",", 1)
                        media_type = meta_part.split(";", 1)[0].lower() or "image/png"
                        images.append({"media_type": media_type, "data": b64})
                elif itype == "inputAudio":
                    url = item["audioUrl"]
                    if url[:5].lower() == "data:" and "," in url:
                        meta_part, b64 = url[5:].split(",", 1)
                        media_type = meta_part.split(";", 1)[0].lower() or "audio/wav"
                        audios.append({"media_type": media_type, "data": b64})
            non_empty_texts = [t for t in text_parts if t.strip()]
            content = (
                "\n".join(non_empty_texts)
                if non_empty_texts
                else ("\n".join(text_parts) if text_parts else ("" if success else "Dynamic tool call failed."))
            )
            metadata = {
                "dynamic_content_items": canonical_items,
                "dynamic_tool_identity": dict(identity_payload),
            }
            if success and decoded.observer_result is not None:
                metadata["hook_output"] = decoded.observer_result
            # The already selected response owns both advanced and error values.
            # Clone the optional observer once; do not read the RPC payload again.
            metadata["code_mode_result"] = CodeModeToolResult(
                CodeModeToolResultFormat.MCP_CALL_TOOL_RESULT if decoded.observer_result is not None
                else CodeModeToolResultFormat.JSON,
                copy.deepcopy(decoded.observer_result) if decoded.observer_result is not None
                else _dynamic_native_output_to_code_mode_json(native_output),
            )
            return ToolResult(
                content=content,
                images=images,
                audios=audios,
                is_error=not success,
                status="success" if success else "failed",
                native_tool_output=native_output,
                runtime_metadata=metadata,
            )

    return _DynamicClientTool()


def _pop_steer_mirror(queue: list[str], text: str) -> None:
    try:
        queue.remove(text)
    except ValueError:
        if queue:
            queue.pop(0)


_FENCE_RE = re.compile(r"^[ \t]*(`{3,}|~{3,})")
_POTENTIAL_FENCE_PREFIX_RE = re.compile(r"^[ \t]*(?:`+|~+)?$")
_OPEN_PLAN_TAG = "<proposed_plan>"
_CLOSE_PLAN_TAG = "</proposed_plan>"


class ProposedPlanStreamParser:
    """Line-aware streaming splitter for `<proposed_plan>...</proposed_plan>` blocks.

    Code fences (` ``` ` or `~~~`) prevent XML examples from triggering plan items.
    Ordinary text outside tags is emitted as `("normal", text)`, while interior
    plan text is emitted via `("plan_start", "")`, `("plan_delta", text)`, and
    `("plan_end", "")` with exact newlines preserved.
    """

    def __init__(self) -> None:
        self._fence: tuple[str, int] | None = None
        self._in_plan = False
        self._plan_completed = False
        self._pending = ""
        self._at_line_start = True

    def _could_be_special_prefix(self, buf: str) -> bool:
        if not buf:
            return False
        if _POTENTIAL_FENCE_PREFIX_RE.match(buf):
            return True
        if _FENCE_RE.match(buf):
            return True
        if self._fence is None:
            if not self._in_plan and not self._plan_completed:
                if _OPEN_PLAN_TAG.startswith(buf):
                    return True
                if buf.startswith(_OPEN_PLAN_TAG) and buf[len(_OPEN_PLAN_TAG):].rstrip(" \t\r") == "":
                    return True
            elif self._in_plan:
                if _CLOSE_PLAN_TAG.startswith(buf):
                    return True
                if buf.startswith(_CLOSE_PLAN_TAG) and buf[len(_CLOSE_PLAN_TAG):].rstrip(" \t\r") == "":
                    return True
        return False

    def _handle_complete_line(self, line: str, out: list[tuple[str, str]]) -> None:
        body = line[:-1].rstrip("\r")
        fence_match = _FENCE_RE.match(body)
        if fence_match:
            marker = fence_match.group(1)
            ch, length = marker[0], len(marker)
            if self._fence is None:
                self._fence = (ch, length)
            elif ch == self._fence[0] and length >= self._fence[1] and body[fence_match.end():].strip() == "":
                self._fence = None
            out.append(("plan_delta" if self._in_plan else "normal", line))
            return

        if self._fence is None and not self._in_plan and not self._plan_completed and body.rstrip() == _OPEN_PLAN_TAG:
            self._in_plan = True
            out.append(("plan_start", ""))
            return

        if self._fence is None and self._in_plan and body.rstrip() == _CLOSE_PLAN_TAG:
            self._in_plan = False
            self._plan_completed = True
            out.append(("plan_end", ""))
            return

        out.append(("plan_delta" if self._in_plan else "normal", line))

    def feed(self, chunk: str) -> list[tuple[str, str]]:
        if not chunk:
            return []
        out: list[tuple[str, str]] = []
        pos = 0
        n = len(chunk)
        while pos < n:
            nl = chunk.find("\n", pos)
            if nl != -1:
                piece = chunk[pos : nl + 1]
                pos = nl + 1
                if self._at_line_start:
                    line = self._pending + piece
                    self._pending = ""
                    self._handle_complete_line(line, out)
                else:
                    out.append(("plan_delta" if self._in_plan else "normal", piece))
                    self._at_line_start = True
            else:
                tail = chunk[pos:]
                pos = n
                if not self._at_line_start:
                    out.append(("plan_delta" if self._in_plan else "normal", tail))
                else:
                    self._pending += tail
                    if not self._could_be_special_prefix(self._pending):
                        out.append(("plan_delta" if self._in_plan else "normal", self._pending))
                        self._pending = ""
                        self._at_line_start = False
        return out

    def finish(self) -> list[tuple[str, str]]:
        out: list[tuple[str, str]] = []
        if self._pending:
            buf = self._pending
            self._pending = ""
            stripped = buf.rstrip("\r")
            if self._at_line_start and self._fence is None and self._in_plan and stripped.rstrip() == _CLOSE_PLAN_TAG:
                self._in_plan = False
                self._plan_completed = True
                out.append(("plan_end", ""))
            else:
                out.append(("plan_delta" if self._in_plan else "normal", buf))
            self._at_line_start = False
        if self._in_plan:
            self._in_plan = False
            self._plan_completed = True
            out.append(("plan_end", ""))
        return out


def _turn_block_id(block: Mapping[str, Any]) -> str:
    if block.get("type") == "user_input":
        return str(block.get("userMessageId") or "")
    if block.get("type") == "thread_item":
        return str(block.get("item", {}).get("id") or "")
    if block.get("type") == "tool_call":
        return str(block.get("record", {}).get("id") or "")
    return str(block.get("itemId") or block.get("item_id") or "")


def _extend_recovered_history(
    previous: list[dict[str, Any]],
    updates: list[dict[str, Any]],
    *,
    item_id: Callable[[dict[str, Any]], str],
) -> list[dict[str, Any]]:
    # Codex thread_history.rs::upsert_item keeps the first creation ordinal.
    # Unidentified blocks do not establish identity, even with identical text.
    if not previous:
        return updates
    result: list[dict[str, Any]] = []
    positions: dict[str, int] = {}
    for item in (*previous, *updates):
        key = item_id(item)
        if key and key in positions:
            result[positions[key]] = item
        else:
            if key:
                positions[key] = len(result)
            result.append(item)
    return result


def compaction_retry_notification(thread_id: str, turn_id: str, event_type: str,
                                  data: Mapping[str, Any]) -> tuple[str, dict[str, Any]] | None:
    """Project direct compaction callbacks for standalone and inline turns."""
    if data.get("query_source") != "compact":
        return None
    if event_type == "system_notice" and data.get("level") == "warning":
        return "warning", {"threadId": thread_id, "message": data["message"]}
    if event_type == "error" and data.get("recoverable") and data.get("error_type") == "response_stream_disconnected":
        from backend.conversations.public_projection import build_structured_turn_error

        error = build_structured_turn_error(data["message"], error_type=data["error_type"],
                                            additional_details=data.get("additional_details"))
        return "error", {"threadId": thread_id, "turnId": turn_id, "error": v2_turn_error(error), "willRetry": True}
    return None


def thread_model_config(config: AppConfig, *, record: Any, selected_model: str, selected_provider: str,
        selected_effort: str, effective_summary: str | None, effective_service_tier: str | None,
        output_schema: dict[str, Any] | None = None) -> AppConfig:
    """Apply the thread's selection and request preferences before capturing its adapter."""
    from backend.llm.model_request_policy import enabled_service_tier, resolve_model_request_policy

    if selected_model or selected_provider or selected_effort:
        llm_updates: dict[str, Any] = {}
        if selected_model:
            llm_updates["model"] = selected_model
        if selected_provider:
            llm_updates["provider"] = selected_provider
        if selected_effort:
            llm_updates["reasoning_effort"] = selected_effort
        # Codex turn_context.rs::with_model resolves the selected ModelInfo.
        # The existing catalog/factory owns any replacement declaration.
        if (
            (selected_model and selected_model != config.llm.model)
            or (selected_provider and selected_provider != config.llm.provider)
        ):
            llm_updates["input_modalities"] = ()
        config = replace(config, llm=replace(config.llm, **llm_updates))

    base_policy = config.model_request_policy
    if base_policy is None:
        base_policy = resolve_model_request_policy(
            config,
            model=config.llm.model,
            root_service_tier=effective_service_tier,
        )
    policy_updates: dict[str, Any] = {}
    # session/session.rs:1055–1070,1953. The source routes cache lookups
    # for root ephemeral forks. Every other identity belongs to the child.
    if (record is not None and record.ephemeral and record.branch_kind == "fork"
            and record.parent_conversation_id and not session_source_kind(record).startswith("subAgent")
            and base_policy.prompt_cache_key_override is None):
        policy_updates["prompt_cache_key_override"] = record.parent_conversation_id
    if effective_summary is not None:
        policy_updates["reasoning_summary"] = effective_summary
    if config.model_request_policy is not None and effective_service_tier is not None:
        policy_updates["service_tier"] = enabled_service_tier(config, effective_service_tier)
    if output_schema is not None:
        policy_updates["final_output_json_schema"] = copy.deepcopy(output_schema)
    if policy_updates:
        config = replace(config, model_request_policy=replace(base_policy, **policy_updates))
    elif config.model_request_policy is None:
        config = replace(config, model_request_policy=base_policy)
    return config


def _bind_native_thread_policy(adapter: LLMAdapter, config: AppConfig) -> bool:
    """Bind the owned Responses transport to this step's captured native ModelInfo."""
    from backend.llm.model_request_policy import native_reasoning_policy, resolve_model_request_policy

    spec = getattr(adapter, "provider_adapter_spec", None)
    if spec is None or spec.api != "openai-responses" or spec.provider_id == "gcp" or spec.aws is not None:
        return False
    definition = spec.model
    if (definition is None or definition.id != config.llm.model
            or definition.extra.get("slug") != definition.id or "supported_reasoning_levels" not in definition.extra):
        return False
    # StepSettings keeps the user's selection distinct from the model-owned
    # defaults and request aliases. Rebind only the new adapter on an update.
    policy = config.model_request_policy or adapter.model_request_policy()
    resolved = resolve_model_request_policy(config, model=definition.id, definition=definition,
        root_service_tier=policy.service_tier)
    reasoning = native_reasoning_policy(definition, config.llm.reasoning_effort)
    adapter.apply_reasoning_policy(reasoning)
    adapter.apply_model_request_policy(replace(policy, model=definition.id,
        service_tier=resolved.service_tier, service_tiers=resolved.service_tiers,
        responses_reasoning_effort=reasoning.wire_level,
        reasoning_summary=policy.reasoning_summary or definition.default_reasoning_summary,
        supports_reasoning_summary_parameter=definition.extra.get("supports_reasoning_summary_parameter", True)))
    return True


@dataclass(slots=True)
class ThreadModelResources:
    """Capture the same provider contract for regular turns and compaction.

    The service can supply a borrowed adapter and/or runtime. Only release
    resources built for this turn, even if a factory finishes after cancellation.
    """
    runtime: ModelRuntime | None = None
    owned_runtime: ModelRuntime | None = None
    owned_adapter: LLMAdapter | None = None

    async def capture(self, service: Any, config: AppConfig, cwd: Path) -> ModelExecutionSnapshot:
        from backend.agent.model_execution import ModelExecutionSnapshot
        from backend.async_cleanup import to_thread_cancel_safe_settled
        from backend.llm.model_registry import create_session_llm
        from backend.llm.model_runtime import ModelRuntime
        from backend.llm.provider_contracts import ProviderRegistrationError

        self.runtime = getattr(service, "model_runtime", None)
        llm_adapter = service.llm_factory(config) if callable(service.llm_factory) else None
        if llm_adapter is None:
            if self.runtime is None:
                settings_snapshot = (
                    config.config_layer_stack.effective_config()
                    if config.config_layer_stack is not None
                    else None
                )
                network_policy = (
                    config.application_network_policy
                    if getattr(config, "application_network_policy", None) is not None
                    and getattr(config.application_network_policy, "managed", False)
                    else None
                )
                cancelled, self.owned_runtime = await to_thread_cancel_safe_settled(
                    lambda: ModelRuntime(
                        settings_snapshot=settings_snapshot,
                        cwd=cwd,
                        network_policy=network_policy,
                    )
                )
                if cancelled:
                    raise asyncio.CancelledError
                if self.owned_runtime.get_model(config.llm.provider, config.llm.model) is not None:
                    self.runtime = self.owned_runtime
                else:
                    self.owned_runtime.retire()
                    self.owned_runtime = None
            if (
                self.runtime is not None
                and self.runtime.get_model(config.llm.provider, config.llm.model) is not None
            ):
                try:
                    refresh_oauth = getattr(self.runtime, "refresh_oauth_credentials", None)
                    if callable(refresh_oauth):
                        await refresh_oauth(config.llm.provider)
                    refresh_auth = getattr(self.runtime, "refresh_provider_auth", None)
                    if callable(refresh_auth):
                        await refresh_auth(config.llm.provider, publish_snapshot=False)
                    cancelled, self.owned_adapter = await to_thread_cancel_safe_settled(
                        create_session_llm,
                        config,
                        provider_override=config.llm.provider,
                        model_override=config.llm.model,
                        model_runtime=self.runtime,
                    )
                except (ProviderRegistrationError, ValueError):
                    cancelled, self.owned_adapter = await to_thread_cancel_safe_settled(create_session_llm, config)
            else:
                cancelled, self.owned_adapter = await to_thread_cancel_safe_settled(create_session_llm, config)
            if cancelled:
                raise asyncio.CancelledError
            llm_adapter = self.owned_adapter

        apply_policy_fn = getattr(llm_adapter, "apply_model_request_policy", None)
        native = self.owned_adapter is not None and _bind_native_thread_policy(llm_adapter, config)
        if not native and callable(apply_policy_fn) and config.model_request_policy is not None:
            try:
                apply_policy_fn(config.model_request_policy)
            except Exception:
                pass

        model_execution = ModelExecutionSnapshot.capture(config, llm_adapter)
        if model_execution.model_runtime is None and self.runtime is not None:
            resolved_info = model_execution.model_info or self.runtime.get_model(
                model_execution.provider,
                model_execution.model,
            )
            model_execution = replace(
                model_execution,
                model_runtime=self.runtime,
                model_info=resolved_info,
            )
        return model_execution

    async def bind_transport(self, thread_runtime: Any, *, owned_candidate: LLMAdapter | None = None) -> None:
        # A factory-supplied adapter belongs to its caller and may serve
        # several threads. Bind only the adapters created by this turn.
        adapter = owned_candidate if owned_candidate is not None else self.owned_adapter
        if adapter is None:
            return
        from backend.llm.openai_adapter import OpenAIAdapter

        await thread_runtime.finish_startup_prewarm()
        if isinstance(adapter, OpenAIAdapter):
            thread_runtime.responses_session = await adapter.bind_responses_session(thread_runtime.responses_session)
        elif thread_runtime.responses_session is not None:
            await thread_runtime.responses_session.aclose()
            thread_runtime.responses_session = None

    def release(self) -> Callable[[], Awaitable[None]] | None:
        runtime, self.owned_runtime = self.owned_runtime, None
        adapter, self.owned_adapter = self.owned_adapter, None
        if runtime is not None:
            try:
                runtime.retire()
            except Exception:
                logger.warning("Could not retire the turn model runtime", exc_info=True)
        return getattr(adapter, "aclose", None)


async def prepare_thread_skills(service: Any, *, thread_runtime: Any, thread_id: str, turn_id: str,
    cwd: Path, config: Any, env_manager: Any, turn_environment_requests: Any) -> Any:
    """Resolve one skill catalog for the selected thread and captured step."""
    from backend.agent.environment_runtime import default_thread_environment_requests
    from backend.skills.loader import SkillLoader
    from backend.skills.manager import SkillManager

    skill_loader = SkillLoader(cwd)
    skill_loader._config_stack = config.config_layer_stack
    runtime_skill_roots = getattr(service, "runtime_skill_roots", None)
    if runtime_skill_roots is not None:
        turn_skill_manager = SkillManager(skill_loader, runtime_roots=runtime_skill_roots)
    else:
        extra_skill_roots = getattr(service, "_extra_skill_roots", None) or ()
        if extra_skill_roots:
            skill_loader.set_extra_roots(tuple(Path(p) for p in extra_skill_roots))
        turn_skill_manager = SkillManager(skill_loader)

    get_cloud_state = getattr(service, "get_or_create_thread_cloud_skill_state", None)
    if callable(get_cloud_state) and getattr(service, "cloud_skill_provider", None) is not None:
        existing_thread_envs = getattr(thread_runtime, "thread_environments", None)
        if existing_thread_envs is not None:
            has_local_env = any(
                selection.environment_id == "local"
                for selection in existing_thread_envs.selections()
            )
        elif turn_environment_requests is not None:
            has_local_env = any(req.environment_id == "local" for req in turn_environment_requests)
        elif env_manager is not None:
            cwd_uri = cwd.expanduser().resolve().as_uri()
            default_reqs = default_thread_environment_requests(env_manager, cwd_uri, (cwd_uri,))
            has_local_env = any(req.environment_id == "local" for req in default_reqs)
        else:
            has_local_env = False
        cloud_state, thread_aliases = get_cloud_state(
            thread_id,
            cloud_skill_enabled=turn_skill_manager.cloud_skills_enabled,
            has_local_environment=has_local_env,
        )
        if cloud_state is not None:
            from backend.skills.cloud_catalog import SelectedPluginSnapshot

            turn_skill_manager.attach_cloud_skill_state(cloud_state)
            selected_plugins_getter = getattr(service, "get_selected_plugin_snapshot", None)
            if callable(selected_plugins_getter):
                try:
                    selected_plugins = await to_thread_cancel_safe(
                        selected_plugins_getter,
                        thread_id,
                        workspace_root=cwd,
                        config_stack=config.config_layer_stack,
                    )
                except TypeError:
                    selected_plugins = await to_thread_cancel_safe(
                        selected_plugins_getter,
                        thread_id,
                    )
            else:
                selected_plugins = SelectedPluginSnapshot()
            await turn_skill_manager.prepare_step_skill_catalog(
                turn_id=turn_id,
                discovery_v2=bool(config.feature_flags.enabled("skill_discovery_v2", False)),
                selected_plugins=selected_plugins,
                aliases=thread_aliases,
            )
    return turn_skill_manager


async def run_thread_turn(
    *,
    session: JsonRpcSession,
    service: Any,
    thread_id: str,
    turn_id: str,
    params: dict[str, Any],
    active_turn: ActiveTurn,
    review_request: ReviewRequest | None = None,
) -> None:
    """Execute one MiniCode SDK turn and emit Codex v2 notifications on `session`."""
    from backend.agent.execution_journal import execution_journal_owner
    from backend.agent.model_execution import ModelExecutionSnapshot
    from backend.agent.run_context import RunContext
    from backend.agent.runtime import default_runtime
    from backend.artifact.store import ArtifactStore
    from backend.config import load_config
    from backend.llm.model_registry import create_session_llm
    from backend.permissions.checker import PermissionChecker
    from backend.sdk import create_session
    from backend.services.tool_registry_factory import build_tool_registry
    from backend.agent.review_task import (
        REVIEW_FALLBACK_MESSAGE, ReviewEventBuffer, build_review_context, parse_review_output,
        review_config, review_exit_messages,
    )

    is_review_task = review_request is not None
    dynamic_result_format = ("structuredContent" if isinstance(session, JsonRpcSession)
                             and session.connection_origin != "inProcess" else None)
    review_events = ReviewEventBuffer() if is_review_task else None
    parent_context_builder: Any | None = None
    parent_config: Any | None = None
    repo = service.repository
    sdk_session: Any | None = None
    sdk_query_iterator: Any | None = None
    artifact_store: ArtifactStore | None = None
    context_builder: Any | None = None
    model_resources = ThreadModelResources()
    extra_owned_adapters: list[Any] = []
    captured_default_factory_started = False
    llm_lease_count = 1
    llm_resources_released = False
    run_context: Any | None = None
    thread_runtime: Any | None = None
    restored_mav: str | None = None
    pending_user_entry: dict[str, Any] | None = None
    prompt_hook_manager = None
    interrupted_prewarm = False
    turn_input_messages: list[str] = []

    async def _close_extra_owned_adapters() -> None:
        async def _close_registered_adapters() -> None:
            for extra_adapter in list(extra_owned_adapters):
                close_extra = getattr(extra_adapter, "aclose", None)
                if callable(close_extra):
                    try:
                        await close_extra()
                    except Exception:
                        pass
            extra_owned_adapters.clear()

        activation_state = run_context.model_activation if run_context is not None else None
        if captured_default_factory_started and activation_state is not None:
            # Only turns with this captured default worker need the barrier.
            # Release it before aclose, which may call back into settings.
            async with activation_state.updates:
                pass
        await _close_registered_adapters()

    def _release_turn_llm_resources_sync(*, schedule_close: bool = True) -> Any | None:
        nonlocal llm_lease_count, llm_resources_released
        llm_lease_count = max(0, llm_lease_count - 1)
        if llm_lease_count > 0 or llm_resources_released:
            return None
        llm_resources_released = True
        close_fn = model_resources.release()
        if callable(close_fn):
            if not schedule_close:
                return close_fn
            try:
                close_task = asyncio.get_running_loop().create_task(close_fn())
                _PENDING_TURN_CLOSE_TASKS.add(close_task)

                def _finish_close_task(done_task: asyncio.Task[Any]) -> None:
                    _PENDING_TURN_CLOSE_TASKS.discard(done_task)
                    if not done_task.cancelled():
                        try:
                            done_task.exception()
                        except Exception:
                            pass

                close_task.add_done_callback(_finish_close_task)
            except Exception:
                pass
        return None

    def _lease_turn_llm_for_task(task: asyncio.Task[Any] | None) -> None:
        nonlocal llm_lease_count
        if task is None or task.done() or llm_resources_released:
            return
        llm_lease_count += 1
        task.add_done_callback(lambda _done: _release_turn_llm_resources_sync())
    is_recovery_turn = bool(params.get("_recovery_turn"))
    recovery_state = params.get("_recovery_state") if isinstance(params.get("_recovery_state"), Mapping) else None
    record: Any | None = None
    recovered_assistant_id = (
        str(recovery_state.get("assistant_msg_id") or "").strip()
        if is_recovery_turn and isinstance(recovery_state, Mapping)
        else ""
    )
    assistant_msg_id = recovered_assistant_id or f"ast_{uuid.uuid4().hex}"
    status = "completed"
    done_status = ""
    done_reason = ""
    error_payload: dict[str, Any] | None = None
    interruption_error: dict[str, Any] | None = None
    recoverable_error_payload: dict[str, Any] | None = None
    completed_emitted = False
    last_notified_goal_key: tuple[Any, ...] | None = None
    emitted_plan_event_ids: set[int] = set()
    emitted_diff_event_ids: set[int] = set()
    turn_compaction_checkpoints: list[dict[str, Any]] = []
    turn_dynamic_tool_calls: dict[str, dict[str, Any]] = {}
    thread_total_usage: dict[str, int] | None = None
    latest_turn_count: dict[str, Any] | None = None
    turn_step_usage_emitted = False
    active_turn.session = session
    active_turn.app_server = service

    started_messages: set[str] = set()
    completed_messages: set[str] = set()
    started_compactions: set[str] = set()
    completed_compactions: set[str] = set()
    started_extra_items: set[str] = set()
    completed_extra_items: set[str] = set()
    turn_extra_items: list[dict[str, Any]] = []
    entered_review_label: str | None = None
    exited_review_emitted = False
    auth_recovery_token: Any = None
    message_text_by_id: dict[str, list[str]] = {}
    agent_message_blocks: list[dict[str, Any]] = []
    final_chunks: list[str] = []
    reasoning_chunks: list[str] = []
    active_reasoning_item_id: str | None = None
    active_reasoning_chunks: list[str] = []
    active_reasoning_summaries: list[str] = []
    reasoning_item_counter = 0
    item_started_at_ms = active_turn.item_started_at_ms
    first_tool_times: dict[str, tuple[int, int]] = {}
    turn_completed_items: list[dict[str, Any]] = []
    recovered_blocks: list[dict[str, Any]] = []
    recovered_content = ""
    recovered_timestamp: int | str | None = None
    turn_started_at_ms = int(time.time() * 1000)
    turn_started_at_sec = turn_started_at_ms // 1000
    active_flags_count: dict[str, int] = {"waitingOnApproval": 0, "waitingOnUserInput": 0}
    emitted_guardian_keys: set[tuple[Any, ...]] = set()
    emitted_hook_keys: set[tuple[str, str]] = set()
    active_tool_items: dict[str, dict[str, Any]] = {}
    turn_tool_calls = active_turn.tool_calls

    def _retain_tool_history_times(record: dict[str, Any]) -> None:
        # Codex 37103d7f thread_history.rs:1903–1928,1954–1963. Within a
        # turn the latest item payload occupies the first slot and retains its
        # recorded times, even when an extension and a dynamic tool share an ID.
        iid = record.get("id")
        start, end = record.get("startedAtMs"), record.get("completedAtMs")
        if iid and start is not None and end is not None:
            record["startedAtMs"], record["completedAtMs"] = first_tool_times.setdefault(iid, (start, end))

    def _record_turn_tool_call(call_record: dict[str, Any]) -> None:
        rec_id = str(call_record.get("id") or "")
        if rec_id:
            for idx, existing in enumerate(turn_tool_calls):
                if str(existing.get("id") or "") == rec_id:
                    turn_tool_calls[idx] = call_record
                    return
        turn_tool_calls.append(call_record)
    turn_async_items: list[dict[str, Any]] = []
    seen_async_item_ids: set[str] = set()
    turn_plan_items: list[dict[str, Any]] = []
    plan_parsers_by_msg_id: dict[str, ProposedPlanStreamParser] = {}
    pending_agent_message_meta: dict[str, dict[str, Any]] = {}
    active_plan_item_id: str | None = None
    active_plan_chunks: list[str] = []
    plan_item_counter = 0
    is_plan_collaboration_mode = False
    active_feature_flags: Any = None

    def _discard_open_response_message(msg_id: str) -> None:
        started_messages.discard(msg_id)
        plan_parsers_by_msg_id.pop(msg_id, None)
        meta = pending_agent_message_meta.pop(msg_id, None)
        chunks = message_text_by_id.pop(msg_id, None)
        if chunks and _agent_message_source(meta) in {"model_final", "reply", "partial"}:
            if final_chunks[-len(chunks):] == chunks:
                del final_chunks[-len(chunks):]

    def _discard_interrupted_response_messages() -> None:
        if active_turn.interrupt_requested and getattr(getattr(context_builder, "_llm", None), "responses_stream_transport", None):
            # The interrupted consumer may close before the final SDK event.
            for msg_id in (started_messages | plan_parsers_by_msg_id.keys()) - completed_messages:
                _discard_open_response_message(msg_id)

    def _turn_feature_enabled(key: str, default: bool = False) -> bool:
        flags = active_feature_flags
        checker = getattr(flags, "enabled", None)
        if callable(checker):
            return bool(checker(key, default))
        if isinstance(flags, Mapping):
            return bool(flags.get(key, default))
        return bool(default)

    async def _notify_turn(method: str, payload: dict[str, Any]) -> None:
        # thread_lifecycle.rs:567–598 takes a fresh subscriber snapshot for
        # each event. Standalone SDK runners do not own a thread listener.
        if thread_id in getattr(service, "_loaded_threads", ()):
            await service._notify_thread_subscribers(thread_id, method, payload)
        else:
            await session.notify(method, payload)

    async def _safe_notify(method: str, payload: dict[str, Any]) -> None:
        outgoing = (
            without_notification_media(method, payload)
            if _turn_feature_enabled("omit_app_server_notification_media", False)
            else payload
        )
        try:
            await _notify_turn(method, outgoing)
        except Exception:
            pass

    async def _notify_thread_status(status_obj: dict[str, Any]) -> None:
        helper = getattr(service, "_notify_thread_status_changed", None)
        if callable(helper):
            try:
                await helper(thread_id, status_obj, trigger_session=session)
                return
            except Exception:
                pass
        await _safe_notify("thread/status/changed", {"threadId": thread_id, "status": status_obj})

    def _current_active_flags() -> list[str]:
        flags: list[str] = []
        if active_flags_count.get("waitingOnApproval", 0) > 0:
            flags.append("waitingOnApproval")
        if active_flags_count.get("waitingOnUserInput", 0) > 0:
            flags.append("waitingOnUserInput")
        return flags

    def _prepare_item_started(item_payload: dict[str, Any]) -> dict[str, Any]:
        # Source: core/session/mod.rs prepare_item_started and turn_timing.rs.
        # Prepare once so durable history and the notification share the first start.
        now_ms = int(time.time() * 1000)
        iid = str(item_payload.get("id") or "")
        # core/src/session/mod.rs:3050–3106 consumes the live start on
        # completion. Reuse the slot, but open a new notification interval.
        if iid in first_tool_times and item_payload.get("type") in {"sleep", "dynamicToolCall"}:
            item_started_at_ms[iid] = now_ms
        started_ms = item_started_at_ms.setdefault(iid, now_ms) if iid else now_ms
        enriched = dict(item_payload)
        enriched["startedAtMs"] = started_ms
        enriched["completedAtMs"] = None
        return enriched

    def _prepare_item_completed(item_payload: dict[str, Any]) -> dict[str, Any]:
        # Source: canonical ItemCompleted is prepared before persistence/delivery.
        now_ms = int(time.time() * 1000)
        iid = str(item_payload.get("id") or "")
        started_ms = item_started_at_ms.get(iid) if iid else None
        enriched = dict(item_payload)
        enriched["startedAtMs"] = started_ms
        enriched["completedAtMs"] = now_ms
        if (
            started_ms is not None
            and enriched.get("type") in {"commandExecution", "mcpToolCall", "dynamicToolCall"}
            and enriched.get("durationMs") is None
        ):
            enriched["durationMs"] = max(0, now_ms - started_ms)
        return enriched

    async def _emit_item_started(
        item_payload: dict[str, Any], *, safe: bool = False, prepared_timing: bool = False,
    ) -> None:
        enriched = dict(item_payload) if prepared_timing else _prepare_item_started(item_payload)
        set_message_wire_defaults(enriched)
        if enriched.get("type") == "sleep":
            active_turn.live_tool_items[enriched["id"]] = enriched
        payload = {
            "threadId": thread_id,
            "turnId": turn_id,
            "startedAtMs": enriched["startedAtMs"],
            "item": enriched,
        }
        if safe or is_review_task:
            await _safe_notify("item/started", payload)
        else:
            outgoing = (
                without_notification_media("item/started", payload)
                if _turn_feature_enabled("omit_app_server_notification_media", False)
                else payload
            )
            await _notify_turn("item/started", outgoing)

    async def _emit_item_completed(
        item_payload: dict[str, Any], *, safe: bool = False, prepared_timing: bool = False,
        content_token_count: int | None = None,
    ) -> None:
        enriched = dict(item_payload) if prepared_timing else _prepare_item_completed(item_payload)
        set_message_wire_defaults(enriched)
        if enriched.get("type") in {"dynamicToolCall", "sleep"}:
            active_turn.live_tool_items.pop(enriched["id"], None)
        turn_completed_items.append(copy.deepcopy(enriched))
        payload = {
            "threadId": thread_id,
            "turnId": turn_id,
            "completedAtMs": enriched["completedAtMs"],
            "contentTokenCount": content_token_count,
            "item": enriched,
        }
        if safe or is_review_task:
            await _safe_notify("item/completed", payload)
        else:
            outgoing = (
                without_notification_media("item/completed", payload)
                if _turn_feature_enabled("omit_app_server_notification_media", False)
                else payload
            )
            await _notify_turn("item/completed", outgoing)

    async def _record_user_item(entry: dict[str, Any], *, before_assistant: bool = False) -> dict[str, Any]:
        # Codex 37103d7f core/src/session/mod.rs:5938-5961 and
        # protocol/src/items.rs:551-553,567-574. The server ID is independent
        # of the client's correlation ID and survives a cold history read.
        item = build_v2_user_item(entry, entry["id"])
        set_message_wire_defaults(item)
        opened = _prepare_item_started(item)
        closed = _prepare_item_completed(opened)
        entry.update(timestamp=closed["startedAtMs"], completed_at=closed["completedAtMs"])
        if before_assistant:
            await to_thread_cancel_safe(repo.append_transcript_message, thread_id, entry, before_message_id=assistant_msg_id)
        else:
            await to_thread_cancel_safe(repo.append_transcript_message, thread_id, entry)
        return closed

    async def _publish_user_item(closed: dict[str, Any]) -> None:
        await _emit_item_started({**closed, "completedAtMs": None}, safe=True, prepared_timing=True)
        await _emit_item_completed(closed, safe=True, prepared_timing=True)

    async def _close_active_reasoning(*, safe: bool = False) -> None:
        nonlocal active_reasoning_item_id, active_reasoning_chunks, active_reasoning_summaries
        if active_reasoning_item_id is None:
            return
        rsn_id = active_reasoning_item_id
        content_parts = list(active_reasoning_chunks)
        summaries = list(active_reasoning_summaries)
        active_reasoning_item_id = None
        active_reasoning_chunks = []
        active_reasoning_summaries = []
        await _emit_item_completed(
            {
                "id": rsn_id,
                "type": "reasoning",
                "summary": summaries,
                "content": content_parts,
            },
            safe=safe,
        )

    def _record_turn_extra_item(v2_item: dict[str, Any]) -> None:
        eid = str(v2_item.get("id") or "")
        if v2_item.get("type") == "sleep":
            v2_item = dict(v2_item)
            _retain_tool_history_times(v2_item)
        if eid:
            for idx, existing in enumerate(turn_extra_items):
                if str(existing.get("id") or "") == eid:
                    turn_extra_items[idx] = copy.deepcopy(v2_item)
                    return
        turn_extra_items.append(copy.deepcopy(v2_item))

    async def _emit_structured_extra_item(
        v2_item: dict[str, Any],
        *,
        phase_event: str = "item.completed",
        safe: bool = False,
    ) -> None:
        eid = str(v2_item.get("id") or "")
        if phase_event in {"agent_message.started", "item.started"}:
            # Codex core/src/tools/handlers/sleep.rs:103–143 starts a new
            # lifecycle per invocation. A duplicate end alone cannot reopen it.
            if v2_item.get("type") == "sleep" and eid in completed_extra_items:
                completed_extra_items.remove(eid)
            elif eid in started_extra_items:
                return
            started_extra_items.add(eid)
            await _emit_item_started(v2_item, safe=safe)
            return
        if eid in completed_extra_items:
            return
        instant_activity = eid not in started_extra_items and v2_item.get("type") == "subAgentActivity"
        if eid not in started_extra_items:
            started_extra_items.add(eid)
            await _emit_item_started(v2_item, safe=safe)
        completed_extra_items.add(eid)
        completed = _prepare_item_completed(v2_item)
        if instant_activity:
            # One activity event describes a point in time, even if notifying
            # the client of its opening phase took another event-loop turn.
            completed["completedAtMs"] = completed["startedAtMs"]
        _record_turn_extra_item(completed)
        await _emit_item_completed(completed, safe=safe, prepared_timing=True)

    async def _record_review_exit() -> None:
        nonlocal parent_context_builder
        output = (
            parse_review_output(review_events.last_text)
            if status == "completed" and review_events is not None and review_events.last_text is not None
            else None
        )
        user_text, assistant_text = review_exit_messages(output)
        if parent_context_builder is None:
            # A review can be interrupted before its delegate is constructed.
            # Restore the parent without constructing a provider or child runner.
            latest = await to_thread_cancel_safe(repo.get_conversation, thread_id)
            if latest is not None:
                # Loading configuration may itself have failed. Restoring the
                # stored parent only needs the builder's history defaults.
                parent_context_builder = build_restored_context_builder(
                    latest, llm=None, workspace_root=active_turn.cwd or service.default_workspace,
                    config=parent_config,
                )
        if parent_context_builder is not None:
            parent_context_builder.append_user(user_text)
            parent_context_builder.append_assistant(assistant_text)
        # The synthetic user XML belongs only to provider history. Persist
        # the rendered response through the same block writer as regular turns.
        final_chunks[:] = [assistant_text]
        reasoning_chunks.clear()
        await _emit_structured_extra_item(
            build_v2_exited_review_mode_item(
                f"review_exit_{turn_id}", assistant_text if output is not None else REVIEW_FALLBACK_MESSAGE,
            ),
            phase_event="item.completed", safe=True,
        )
        result_item = {"id": assistant_msg_id, "type": "agentMessage", "text": assistant_text}
        complete_agent_message_block(agent_message_blocks, result_item)
        await _emit_item_started(result_item, safe=True)
        await _emit_item_completed(result_item, safe=True)

    progress_lock = asyncio.Lock()

    async def _persist_turn_progress(
        terminal_status: str,
        error_obj: dict[str, Any] | None = None,
        *,
        persist_empty_assistant: bool = False,
        suspended_payload: dict[str, Any] | None = None,
        completed_at_ms: int | None = None,
    ) -> None:
        # Auxiliary shell tasks share the active assistant and its checkpoint.
        # Serialize their flushes with ordinary progress and terminal writes.
        async with progress_lock:
            await _write_turn_progress(
                terminal_status, error_obj, persist_empty_assistant, suspended_payload, completed_at_ms,
            )

    async def _write_turn_progress(
        terminal_status: str, error_obj: dict[str, Any] | None, persist_empty_assistant: bool,
        suspended_payload: dict[str, Any] | None, completed_at_ms: int | None,
    ) -> None:
        if record is None or active_turn.termination_reason == "deleted":
            return
        try:
            exists = (await to_thread_cancel_safe(repo.get_conversation_summary, thread_id)) is not None
        except Exception:
            exists = False
        if not exists:
            return

        persisted_terminal_status = "in_progress" if terminal_status == "suspended" else terminal_status
        persisted_message_blocks = copy.deepcopy(agent_message_blocks)
        for pending_id, chunks in message_text_by_id.items():
            if pending_id in completed_messages:
                continue
            pending_meta = pending_agent_message_meta.get(pending_id, {})
            phase = str(pending_meta.get("phase") or pending_meta.get("response_message_phase") or "").strip().lower()
            source = "commentary" if phase == "commentary" else "partial_answer" if phase == "partial_answer" else "partial"
            complete_agent_message_block(
                persisted_message_blocks,
                {"id": pending_id, "text": "".join(chunks), "source": source, "status": "partial"},
                provider_raw={"message_phase": phase} if phase in MESSAGE_PHASES else None,
            )
        assistant_text = content_from_blocks(persisted_message_blocks) or recovered_content
        reasoning_text = "".join(reasoning_chunks)
        reasoning_items = [
            copy.deepcopy(item)
            for item in turn_completed_items
            if item.get("type") == "reasoning"
        ]
        if active_reasoning_item_id is not None:
            reasoning_items.append({
                "id": active_reasoning_item_id,
                "type": "reasoning",
                "summary": list(active_reasoning_summaries),
                "content": list(active_reasoning_chunks),
            })
        if (
            persist_empty_assistant
            or recovered_blocks
            or assistant_text
            or persisted_message_blocks
            or turn_tool_calls
            or turn_async_items
            or turn_plan_items
            or turn_extra_items
            or reasoning_text
            or persisted_terminal_status != "completed"
            or bool(error_obj)
        ):
            blocks: list[dict[str, Any]] = []
            for reasoning_item in reasoning_items:
                blocks.append({"type": "thread_item", "item": reasoning_item})
            blocks.extend(copy.deepcopy(persisted_message_blocks))
            for call in turn_tool_calls:
                blocks.append({"type": "tool_call", "record": call})
            for extra_item in turn_extra_items:
                blocks.append({
                    "type": "thread_item",
                    "item": copy.deepcopy(extra_item),
                })
            for async_item in turn_async_items:
                text_block: dict[str, Any] = {
                    "type": "text",
                    "itemId": str(async_item.get("id") or ""),
                    "content": str(async_item.get("text") or ""),
                    "source": "async",
                    "status": "completed",
                    "delivery": "async",
                }
                if async_item.get("questions") is not None:
                    text_block["questions"] = copy.deepcopy(async_item["questions"])
                blocks.append(text_block)
            for plan_item in turn_plan_items:
                blocks.append({
                    "type": "plan",
                    "itemId": str(plan_item.get("id") or f"{turn_id}-plan"),
                    "content": str(plan_item.get("text") or ""),
                    "status": "completed" if plan_item.get("completed") else "in_progress",
                })
            # Preserve first item position, as the source history creation ordinal does.
            item_order = {iid: index for index, iid in enumerate(item_started_at_ms)}
            # thread_history.rs:732–781 attaches lifecycle times to the stable
            # message ID. The enclosing assistant may span several messages.
            message_completions = {item["id"]: item["completedAtMs"] for item in turn_completed_items
                                   if item.get("type") == "agentMessage"}
            positioned_blocks: list[tuple[int, dict[str, Any]]] = []
            positioned_indices: list[int] = []
            for index, block in enumerate(blocks):
                block_id = _turn_block_id(block)
                if block["type"] == "text" and (block_id in item_order or block_id in message_completions):
                    block["startedAtMs"] = item_started_at_ms.get(block_id)
                    block["completedAtMs"] = message_completions.get(block_id)
                if block_id in item_order:
                    positioned_indices.append(index)
                    positioned_blocks.append((item_order[block_id], block))
            for index, (_, block) in zip(
                positioned_indices, sorted(positioned_blocks, key=lambda pair: pair[0])
            ):
                blocks[index] = block
            blocks = _extend_recovered_history(recovered_blocks, blocks, item_id=_turn_block_id)
            assistant_start = recovered_timestamp or next((item_started_at_ms[iid] for block in blocks
                if block.get("type") != "user_input" and (iid := _turn_block_id(block)) in item_started_at_ms), None)
            assistant_msg: dict[str, Any] = {
                "id": assistant_msg_id,
                "role": "assistant",
                "content": assistant_text,
                "turn_id": turn_id,
                "timestamp": assistant_start or int(time.time() * 1000),
                "terminal_status": persisted_terminal_status,
            }
            if completed_at_ms is not None:
                assistant_msg["completed_at"] = completed_at_ms
                assistant_msg["duration_ms"] = max(0, completed_at_ms - turn_started_at_ms)
            if is_review_task:
                assistant_msg["root_turn_id"] = turn_id
            if persisted_terminal_status in {"failed", "interrupted"} and error_obj:
                assistant_msg["turn_error"] = copy.deepcopy(error_obj)
                if persisted_terminal_status == "failed":
                    err_message = str(error_obj.get("message") or "").strip()
                    if err_message:
                        assistant_msg["failure_message"] = err_message
            if reasoning_text:
                assistant_msg["thinking"] = reasoning_text
            if turn_tool_calls:
                assistant_msg["tool_calls"] = copy.deepcopy(turn_tool_calls)
            if blocks:
                assistant_msg["blocks"] = blocks
            try:
                await to_thread_cancel_safe(
                    repo.upsert_transcript_message,
                    thread_id,
                    assistant_msg,
                )
            except Exception:
                pass

        # The review delegate's private history never replaces its parent.
        live_cb = parent_context_builder if is_review_task else (
            getattr(sdk_session, "context_builder", None)
            if sdk_session is not None
            else context_builder
        )
        exported: dict[str, Any] | None = None
        if live_cb is not None and callable(getattr(live_cb, "export_snapshot", None)):
            try:
                raw_exported = live_cb.export_snapshot()
                if isinstance(raw_exported, dict):
                    exported = raw_exported
                    # tasks/admission.rs only saves unconsumed input on abort
                    # if the initial prompt was still unclaimed. A shell that
                    # was itself aborted records its output before the marker.
                    claimed = active_turn.initial_input_state.get("already_recorded")
                    pending_items = () if claimed and terminal_status in {"interrupted", "suspended"} else (
                        active_turn.turn_input_queue.pending_response_items()
                    )
                    if pending_items:
                        exported["history"] = [*exported.get("history", []), *pending_items]
                    if active_turn.aborted_shell_items:
                        history = list(exported.get("history", []))
                        end = len(history)
                        if end and history[-1].get("content_kind") == "generic.turn_aborted":
                            end -= 1
                        history[end:end] = active_turn.aborted_shell_items
                        exported["history"] = history
            except Exception:
                exported = None
        if exported is None and suspended_payload is not None:
            latest_for_snap = await to_thread_cancel_safe(repo.get_conversation, thread_id)
            base_snap = getattr(latest_for_snap, "context_snapshot", None) if latest_for_snap is not None else getattr(record, "context_snapshot", None)
            exported = copy.deepcopy(dict(base_snap)) if isinstance(base_snap, Mapping) else {}
        if exported is not None:
            try:
                latest_rec = await to_thread_cancel_safe(repo.get_conversation, thread_id)
                old_snap = getattr(latest_rec, "context_snapshot", None) if latest_rec is not None else getattr(record, "context_snapshot", None)
                if isinstance(old_snap, dict):
                    for snap_key, snap_val in old_snap.items():
                        if str(snap_key).startswith("app_server_") and snap_key not in exported:
                            exported[snap_key] = copy.deepcopy(snap_val)
                # The builder exports turn context, which may be absent before
                # sampling or after compaction. Keep the session's own version.
                active_mav = run_context.multi_agent_version if run_context is not None and not is_review_task else None
                persisted_mav = active_mav or restored_mav or multi_agent_version_from_snapshot(old_snap)
                if persisted_mav is not None:
                    exported["multi_agent_version"] = persisted_mav
                if turn_compaction_checkpoints:
                    merged_cps = [
                        copy.deepcopy(cp)
                        for cp in (exported.get("app_server_compaction_checkpoints") or [])
                        if isinstance(cp, Mapping)
                    ]
                    for cp in turn_compaction_checkpoints:
                        cid_key = str(cp.get("compaction_id") or "")
                        merged_cps = [
                            existing for existing in merged_cps
                            if str(existing.get("compaction_id") or "") != cid_key
                        ]
                        merged_cps.append(copy.deepcopy(cp))
                    exported["app_server_compaction_checkpoints"] = merged_cps[-20:]
                if turn_dynamic_tool_calls:
                    merged_dyn_calls: dict[str, Any] = {}
                    existing_dyn_calls = exported.get("app_server_dynamic_tool_calls")
                    if isinstance(existing_dyn_calls, Mapping):
                        for k, v in existing_dyn_calls.items():
                            if isinstance(k, str) and isinstance(v, Mapping):
                                merged_dyn_calls[k] = copy.deepcopy(dict(v))
                    for call_k, meta_v in turn_dynamic_tool_calls.items():
                        merged_dyn_calls[call_k] = copy.deepcopy(meta_v)
                    exported["app_server_dynamic_tool_calls"] = merged_dyn_calls
                if thread_total_usage is not None:
                    exported["app_server_token_usage"] = copy.deepcopy(thread_total_usage)
                if latest_turn_count is not None:
                    # Only the last TokenCount per turn is needed for replay
                    # and for restoring the preceding turn after a cut.
                    exported.setdefault("app_server_token_counts", {})[turn_id] = latest_turn_count
                if suspended_payload is not None:
                    exported["app_server_suspended_turn"] = copy.deepcopy(suspended_payload)
                elif terminal_status in {"completed", "interrupted", "failed"}:
                    exported.pop("app_server_suspended_turn", None)
                await to_thread_cancel_safe(repo.save_context_snapshot, thread_id, exported)
            except Exception:
                if suspended_payload is not None:
                    raise

    async def _flush_turn_persistence() -> None:
        await _persist_turn_progress("in_progress", persist_empty_assistant=True)

    active_turn.flush_persistence = _flush_turn_persistence
    effective_run_id = f"{turn_id}_rec_{uuid.uuid4().hex[:8]}" if is_recovery_turn else turn_id
    active_turn.run_id = effective_run_id
    active_turn.turn_input_queue.begin_turn(effective_run_id)

    try:
        try:
            from backend.services.conversation_projection_service import (
                recover_persisted_conversation_projections,
            )

            if not repo.is_live_ephemeral(thread_id):
                await recover_persisted_conversation_projections(
                    repo,
                    conversation_id=thread_id,
                    runtime=getattr(service, "runtime", None),
                )
        except Exception:
            logger.debug("Pre-turn journal recovery skipped for thread %s", thread_id, exc_info=True)
        record = await to_thread_cancel_safe(repo.get_conversation, thread_id)
        if record is None:
            from backend.conversations.public_projection import build_structured_turn_error

            status = "failed"
            error_payload = build_structured_turn_error("Thread not found", error_type="bad_request")
            await _safe_notify("error", {
                "threadId": thread_id,
                "turnId": turn_id,
                "willRetry": False,
                "error": v2_turn_error(error_payload),
            })
            return
        if recovered_assistant_id:
            # The very first in-progress write replaces the entire assistant by
            # ID. Restore its ordered carriers before even a pre-cancel flush.
            # Project through the same reader as thread/resume. Prior items are
            # history only, never live tool executions or notifications.
            from .service import (
                _dynamic_tool_identity_map_from_record,
                _transcript_to_turns_with_entries,
                _transcript_tool_calls,
            )

            previous = next((
                msg for msg in reversed(record.transcript)
                if isinstance(msg, dict) and msg.get("id") == recovered_assistant_id
            ), None)
            if previous is not None and (previous.get("role") != "assistant" or previous.get("turn_id") != turn_id):
                # The repository keys upserts by message ID alone.
                assistant_msg_id = f"ast_{uuid.uuid4().hex}"
            elif previous is not None:
                recovered_content = str(previous.get("content") or "")
                recovered_timestamp = previous.get("timestamp")
                recovered_blocks = [copy.deepcopy(b) for b in previous.get("blocks") or () if isinstance(b, dict)]
                turn_tool_calls.extend(copy.deepcopy(_transcript_tool_calls(previous)))
                if previous.get("thinking"):
                    reasoning_chunks.append(str(previous["thinking"]))
                turns, _ = _transcript_to_turns_with_entries(
                    [previous], active_turn_ids=(turn_id,),
                    dynamic_tool_identities=_dynamic_tool_identity_map_from_record(record),
                )
                for item in turns[0]["items"]:
                    if item["type"] == "reasoning":
                        reasoning_item_counter += 1
                    elif item["type"] == "enteredReviewMode":
                        completed_extra_items.add(item["id"])
        if getattr(record, "archived", False):
            from backend.conversations.public_projection import build_structured_turn_error

            status = "failed"
            error_payload = build_structured_turn_error(
                f"Thread is archived: {thread_id}",
                error_type="bad_request",
            )
            await _safe_notify("error", {
                "threadId": thread_id,
                "turnId": turn_id,
                "willRetry": False,
                "error": v2_turn_error(error_payload),
            })
            return
        if active_turn.cancel_event.is_set() and not is_review_task:
            status = "interrupted"
            return

        previous_cwd = record.execution_cwd or record.workspace_root or service.default_workspace
        cwd = Path(params.get("cwd") or previous_cwd)
        if params.get("cwd"):
            cwd = cwd.expanduser().resolve()
        active_turn.cwd = cwd
        if is_review_task:
            entered_review_label = review_request.hint
            await _emit_structured_extra_item(
                build_v2_entered_review_mode_item(f"review_task_enter_{turn_id}", entered_review_label),
                phase_event="item.completed", safe=True,
            )
        if active_turn.cancel_event.is_set():
            status = "interrupted"
            return
        recovery_pending_input = (
            recovery_state.get("pending_initial_input")
            if is_recovery_turn and isinstance(recovery_state, Mapping)
            else None
        )
        recovery_already_recorded = bool(
            is_recovery_turn
            and isinstance(recovery_pending_input, Mapping)
            and recovery_pending_input.get("already_recorded", True)
        )
        retained_text_input = _retained_text_input(
            recovery_pending_input.get("input")
            if is_recovery_turn and isinstance(recovery_pending_input, Mapping)
            else params.get("input")
        )
        if is_recovery_turn and isinstance(recovery_pending_input, Mapping) and not recovery_already_recorded:
            prompt = str(recovery_pending_input.get("prompt") or "")
            attachments = [dict(a) for a in (recovery_pending_input.get("attachments") or []) if isinstance(a, Mapping)]
            selected_skills = [dict(s) for s in (recovery_pending_input.get("selected_skills") or []) if isinstance(s, Mapping)]
            tool_output_spec = (
                copy.deepcopy(dict(recovery_pending_input["tool_output"]))
                if isinstance(recovery_pending_input.get("tool_output"), Mapping)
                else None
            )
            additional_context_items = copy.deepcopy(recovery_pending_input.get("additional_context"))
        elif is_recovery_turn:
            prompt, attachments, selected_skills = "", [], []
            tool_output_spec = None
            additional_context_items = None
        else:
            prompt, attachments, selected_skills = _parse_turn_input(params.get("input"), cwd=cwd)
            tool_output_spec = validate_and_normalize_tool_output(
                params.get("toolOutput"),
                has_non_empty_input=_has_raw_turn_input(params.get("input")),
            )
            additional_context_items = params.get("additionalContext")
        output_schema = validate_and_normalize_output_schema(params.get("outputSchema"))
        has_sandbox_param = (
            ("sandboxPolicy" in params and params["sandboxPolicy"] is not None)
            or ("sandbox" in params and params["sandbox"] is not None and params["sandbox"] != "")
        )
        permissions_override = validate_and_normalize_permissions_profile(
            params.get("permissions"),
            has_sandbox_policy=has_sandbox_param,
        )
        environments_override = params.get("environments")
        runtime_ws_roots_override = validate_and_normalize_runtime_workspace_roots(params.get("runtimeWorkspaceRoots"))
        validated_settings = validate_turn_settings_fields(params)
        active_turn.output_schema = copy.deepcopy(output_schema)
        preserved_turn_params = {
            k: copy.deepcopy(v)
            for k, v in params.items()
            if k not in {"input", "_recovery_turn", "_recovery_state"}
        }
        active_turn.initial_input_state = {
            "prompt": prompt,
            "attachments": copy.deepcopy(attachments),
            "selected_skills": copy.deepcopy(selected_skills),
            "additional_context": copy.deepcopy(additional_context_items),
            "tool_output": copy.deepcopy(tool_output_spec) if tool_output_spec is not None else None,
            "client_user_message_id": str(params.get("clientUserMessageId") or "").strip(),
            "responsesapi_client_metadata": (
                {str(k): str(v) for k, v in params["responsesapiClientMetadata"].items()}
                if isinstance(params.get("responsesapiClientMetadata"), Mapping)
                else None
            ),
            "already_recorded": recovery_already_recorded,
            "transcript_recorded": bool(
                is_recovery_turn
                and isinstance(recovery_pending_input, Mapping)
                and recovery_pending_input.get("transcript_recorded", recovery_already_recorded)
            ),
            "assistant_msg_id": assistant_msg_id,
            "params": preserved_turn_params,
            "cwd": str(cwd),
        }
        if retained_text_input is not None:
            active_turn.initial_input_state["input"] = copy.deepcopy(retained_text_input)

        config = await to_thread_cancel_safe(load_config, cwd=cwd)
        active_feature_flags = getattr(config, "feature_flags", None)

        stored_snapshot_early = getattr(record, "context_snapshot", None)
        stored_settings_early = (
            dict(stored_snapshot_early.get("app_server_settings") or {})
            if isinstance(stored_snapshot_early, dict) and isinstance(stored_snapshot_early.get("app_server_settings"), dict)
            else {}
        )
        # Codex 37103d7f turn_processor.rs::build_environment_override. A
        # cwd override selects the default environments unless the request
        # supplied its own selections, including an explicit empty list.
        select_defaults = environments_override is None and (bool(params.get("cwd")) or runtime_ws_roots_override is not None)
        if select_defaults and runtime_ws_roots_override is None and isinstance(stored_settings_early.get("runtime_workspace_roots"), list):
            runtime_ws_roots_override = list(dict.fromkeys(
                str(cwd) if root == str(previous_cwd) else root
                for root in stored_settings_early["runtime_workspace_roots"]
            ))
        selection = dict(getattr(record, "model_selection", None) or {})
        model_overrides = resolve_model_override_params(params, cwd=cwd)
        selected_model = model_overrides.get("model") or str(selection.get("model") or "").strip()
        selected_provider = model_overrides.get("provider") or str(selection.get("provider") or "").strip()
        selected_effort = model_overrides.get("reasoning_effort") or str(selection.get("reasoning_effort") or "").strip()
        effective_summary = (
            validated_settings["summary"]
            if "summary" in validated_settings
            else stored_settings_early.get("summary")
        )
        if validated_settings.get("service_tier_for_turn") is not None:
            effective_service_tier = validated_settings.get("service_tier_for_turn")
        elif validated_settings.get("has_service_tier"):
            effective_service_tier = validated_settings.get("service_tier")
        else:
            effective_service_tier = stored_settings_early.get("service_tier")
        effective_reviewer = (
            validated_settings.get("approvals_reviewer")
            or stored_settings_early.get("approvals_reviewer")
            or "user"
        )
        if effective_reviewer == "guardian_subagent":
            effective_reviewer = "auto_review"
        effective_personality = (
            validated_settings["personality"]
            if "personality" in validated_settings
            else stored_settings_early.get("personality")
        )
        effective_disabled_plugins = (
            validated_settings["disabled_plugin_ids"]
            if "disabled_plugin_ids" in validated_settings
            else stored_settings_early.get("disabled_plugin_ids")
        )
        if effective_personality:
            base_dev = str(getattr(config, "developer_instructions", "") or "")
            personality_marker = f"<personality>\n{effective_personality}\n</personality>"
            if personality_marker not in base_dev:
                merged_dev = f"{base_dev}\n\n{personality_marker}".strip() if base_dev else personality_marker
                config = replace(config, developer_instructions=merged_dev)

        from backend.llm.model_request_policy import enabled_service_tier, resolve_model_request_policy

        config = thread_model_config(config, record=None if is_review_task else record,
            selected_model=selected_model, selected_provider=selected_provider,
            selected_effort=selected_effort, effective_summary=effective_summary,
            effective_service_tier=effective_service_tier, output_schema=output_schema)

        parent_config = config
        if is_review_task:
            config = review_config(config, cwd=cwd)
            active_feature_flags = config.feature_flags

        model_execution = await model_resources.capture(service, config, cwd)
        llm_adapter = model_execution.llm
        turn_model_runtime = model_resources.runtime

        if active_turn.cancel_event.is_set():
            status = "interrupted"
            return

        artifact_store = ArtifactStore()
        tool_registry = build_tool_registry(
            artifact_store,
            workspace_root=cwd,
            config=config,
            llm_provider=llm_adapter,
            mcp_manager=service.mcp_manager,
        )
        raw_snap_for_init = getattr(record, "context_snapshot", None)
        initial_dynamic_tools_specs: list[Mapping[str, Any]] = []
        if isinstance(raw_snap_for_init, Mapping):
            raw_prior_usage = raw_snap_for_init.get("app_server_token_usage")
            if isinstance(raw_prior_usage, Mapping):
                thread_total_usage = _build_token_usage_breakdown(raw_prior_usage)
            raw_dynamic_tools = raw_snap_for_init.get("app_server_dynamic_tools")
            if isinstance(raw_dynamic_tools, list):
                initial_dynamic_tools_specs = [
                    spec for spec in raw_dynamic_tools if isinstance(spec, Mapping)
                ]
        permission_checker = PermissionChecker(config.permissions, cwd)
        permission_context = build_thread_permission_context(
            record,
            {**params, "approvalPolicy": "never"} if is_review_task else params,
            permission_checker=permission_checker,
            cwd=cwd,
            thread_id=thread_id,
        )
        effective_runtime_ws_roots = (
            runtime_ws_roots_override
            if runtime_ws_roots_override is not None
            else stored_settings_early.get("runtime_workspace_roots")
        )
        effective_permissions_profile = (
            permissions_override
            if permissions_override is not None
            else stored_settings_early.get("active_permission_profile")
        )
        if (
            (isinstance(effective_runtime_ws_roots, list) and effective_runtime_ws_roots)
            or isinstance(effective_permissions_profile, Mapping)
        ):
            from backend.sandbox.policy import (
                AdditionalPermissionProfile,
                FileSystemAccessMode,
                FileSystemPath,
                FileSystemPermissions,
                FileSystemSandboxEntry,
                NetworkPermissions,
            )

            existing_constraints = copy.deepcopy(dict(getattr(permission_context, "filesystem_constraints", None) or {}))
            readable_roots = list(existing_constraints.get("readable_roots") or [])
            write_allowlist = list(existing_constraints.get("write_allowlist") or [])
            existing_additional = getattr(permission_context, "additional_permissions", None)
            extra_fs_entries: list[FileSystemSandboxEntry] = list(
                existing_additional.file_system.entries
                if existing_additional is not None and existing_additional.file_system is not None
                else ()
            )
            net_perm: NetworkPermissions | None = (
                existing_additional.network if existing_additional is not None else None
            )

            if isinstance(effective_runtime_ws_roots, list):
                for raw_root in effective_runtime_ws_roots:
                    if isinstance(raw_root, str) and raw_root.strip():
                        resolved_root = Path(raw_root).expanduser().resolve()
                        root_str = str(resolved_root)
                        if root_str not in write_allowlist:
                            write_allowlist.append(root_str)
                        if root_str not in readable_roots:
                            readable_roots.append(root_str)
                        extra_fs_entries.append(
                            FileSystemSandboxEntry(FileSystemPath.path(resolved_root), FileSystemAccessMode.WRITE)
                        )

            sandbox_override_updated = (
                copy.deepcopy(dict(permission_context.sandbox_policy_override))
                if isinstance(getattr(permission_context, "sandbox_policy_override", None), Mapping)
                else None
            )
            net_overlay_controller: dict[str, Any] | None = None
            if isinstance(effective_permissions_profile, Mapping):
                fs_prof = effective_permissions_profile.get("fileSystem") or effective_permissions_profile.get("file_system")
                if isinstance(fs_prof, Mapping):
                    for raw_read in fs_prof.get("read") or []:
                        if isinstance(raw_read, str) and raw_read.strip():
                            resolved_read = Path(raw_read).expanduser().resolve()
                            read_str = str(resolved_read)
                            if read_str not in readable_roots:
                                readable_roots.append(read_str)
                            extra_fs_entries.append(
                                FileSystemSandboxEntry(FileSystemPath.path(resolved_read), FileSystemAccessMode.READ)
                            )
                    for raw_write in fs_prof.get("write") or []:
                        if isinstance(raw_write, str) and raw_write.strip():
                            resolved_write = Path(raw_write).expanduser().resolve()
                            write_str = str(resolved_write)
                            if write_str not in write_allowlist:
                                write_allowlist.append(write_str)
                            extra_fs_entries.append(
                                FileSystemSandboxEntry(FileSystemPath.path(resolved_write), FileSystemAccessMode.WRITE)
                            )
                net_prof = effective_permissions_profile.get("network")
                if isinstance(net_prof, Mapping):
                    raw_net_enabled = net_prof.get("enabled")
                    allowed_domains = [
                        str(d).strip()
                        for d in (net_prof.get("allowedDomains") if "allowedDomains" in net_prof else net_prof.get("allowed_domains") or [])
                        if isinstance(d, str) and d.strip()
                    ]
                    denied_domains = [
                        str(d).strip()
                        for d in (net_prof.get("deniedDomains") if "deniedDomains" in net_prof else net_prof.get("denied_domains") or [])
                        if isinstance(d, str) and d.strip()
                    ]
                    if isinstance(raw_net_enabled, bool):
                        net_perm = NetworkPermissions(enabled=raw_net_enabled)
                    elif allowed_domains or denied_domains:
                        net_perm = NetworkPermissions(enabled=True)
                    if isinstance(raw_net_enabled, bool) or allowed_domains or denied_domains:
                        net_overlay_controller = {}
                        if isinstance(raw_net_enabled, bool):
                            net_overlay_controller["enabled"] = raw_net_enabled
                        else:
                            net_overlay_controller["enabled"] = True
                        if allowed_domains or denied_domains:
                            domains_map = {d: "allow" for d in allowed_domains}
                            domains_map.update({d: "deny" for d in denied_domains})
                            net_overlay_controller["domains"] = domains_map
                        if sandbox_override_updated is None:
                            sandbox_override_updated = {}
                        if isinstance(raw_net_enabled, bool):
                            sandbox_override_updated["networkAccess"] = raw_net_enabled
                        sandbox_override_updated["network"] = {
                            **({"enabled": net_overlay_controller["enabled"]}),
                            **({"allowedDomains": allowed_domains} if allowed_domains else {}),
                            **({"deniedDomains": denied_domains} if denied_domains else {}),
                        }

            if readable_roots:
                existing_constraints["readable_roots"] = readable_roots
            if write_allowlist:
                existing_constraints["write_allowlist"] = write_allowlist
            deduped_entries = tuple(dict.fromkeys(extra_fs_entries))
            merged_additional = AdditionalPermissionProfile(
                file_system=FileSystemPermissions(entries=deduped_entries) if deduped_entries else None,
                network=net_perm,
            )
            permission_context = replace(
                permission_context,
                filesystem_constraints=existing_constraints,
                additional_permissions=merged_additional if not merged_additional.is_empty else permission_context.additional_permissions,
                sandbox_policy_override=sandbox_override_updated if sandbox_override_updated is not None else permission_context.sandbox_policy_override,
            )
            if net_overlay_controller is not None and config.config_layer_stack is not None:
                from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack

                net_layer = ConfigLayer(
                    source=ConfigLayerSource(kind="session_flags", name="turn_permissions_network"),
                    config={"permissions": {"network": copy.deepcopy(net_overlay_controller)}},
                )
                base_layers = list(config.config_layer_stack.layers)
                insert_idx = len(base_layers)
                for idx, existing_layer in enumerate(base_layers):
                    if existing_layer.source.precedence > net_layer.source.precedence:
                        insert_idx = idx
                        break
                base_layers.insert(insert_idx, net_layer)
                config = replace(
                    config,
                    config_layer_stack=ConfigLayerStack(
                        layers=tuple(base_layers),
                        requirements=config.config_layer_stack.requirements,
                        startup_warnings=config.config_layer_stack.startup_warnings,
                        managed_policy_errors=config.config_layer_stack.managed_policy_errors,
                        project_trusted=config.config_layer_stack.project_trusted,
                        project_instructions_allowed=config.config_layer_stack.project_instructions_allowed,
                    ),
                )
                model_execution = replace(model_execution, config=config)

        # The accepted turn has already applied persistent settings through
        # the thread owner. Never save a stale full record after model capture.
        stored_snapshot = stored_snapshot_early
        raw_collab = params.get("collaborationMode") or stored_settings_early.get("collaboration_mode")
        if isinstance(raw_collab, dict):
            normalized_collab = normalize_collaboration_mode(
                raw_collab, selected_model=selected_model, selected_effort=selected_effort or None,
            )
            collab_mode = normalized_collab["mode"]
            collab_dev_inst = normalized_collab["settings"]["developer_instructions"]
        else:
            collab_mode = (
                "plan"
                if (
                    str(getattr(record, "agent_mode", "") or "").strip().lower() == "plan"
                    or str(getattr(permission_context, "permission_mode", "") or "").strip().lower() == "plan"
                )
                else "default"
            )
            collab_dev_inst = None
        if is_review_task:
            # ReviewTask disables collaboration in its child configuration.
            collab_mode, collab_dev_inst = "default", None
        is_plan_collaboration_mode = collab_mode == "plan"

        from backend.agent.environment_selection import TurnEnvironmentRequest

        runtime = default_runtime()
        store_id = await to_thread_cancel_safe(repo.store_instance_id)
        thread_runtime = service.thread_runtime(store_id, thread_id)
        restored_mav = service._resolve_thread_multi_agent_version(thread_id, thread_runtime) or (
            multi_agent_version_from_snapshot(record.context_snapshot)
        )
        journal = None if record.ephemeral else runtime.execution_journal(
            execution_journal_owner("review", store_id, thread_id, turn_id)
            if is_review_task else execution_journal_owner("conversation", store_id, thread_id)
        )
        env_manager = (
            service.environment_manager()
            if callable(getattr(service, "environment_manager", None))
            else None
        )
        cwd_uri = cwd.expanduser().resolve().as_uri()
        raw_stored_envs = stored_settings_early.get("environments")
        turn_environment_requests: tuple[TurnEnvironmentRequest, ...] | None = None
        if isinstance(raw_stored_envs, list) or (env_manager is not None and
                (select_defaults or isinstance(effective_runtime_ws_roots, list))):
            turn_environment_requests = thread_environment_requests(env_manager, cwd_uri, stored_settings_early)

        turn_skill_manager = await prepare_thread_skills(service, thread_runtime=thread_runtime,
            thread_id=thread_id, turn_id=turn_id, cwd=cwd, config=config, env_manager=env_manager,
            turn_environment_requests=turn_environment_requests)

        from backend.memory.manager import MemoryManager
        from backend.memory.pollution import pollution_sources_from_tool_calls
        from backend.memory.settings import apply_conversation_memory_overrides, memory_policy_snapshot
        from backend.tools.memory_tools import memory_tools_for_run

        config = replace(
            config,
            memories=apply_conversation_memory_overrides(
                thread_runtime.capture_memory_settings(config.memories),
                record,
            ),
        )
        run_memory_policy = memory_policy_snapshot(config)
        run_memory_manager = (
            await to_thread_cancel_safe(
                MemoryManager.for_workspace,
                cwd,
                version=config.memories.version,
            )
            if run_memory_policy["enabled"] and run_memory_policy["use_memories"]
            else None
        )
        tool_registry = memory_tools_for_run(
            tool_registry,
            run_memory_manager.file_memory
            if (run_memory_manager is not None and config.memories.dedicated_tools)
            else None,
        )

        dynamic_tool_identities: dict[str, tuple[str | None, str]] = {}

        def _resolve_dynamic_tool_identity(
            registered_name: str,
            *,
            event_data: Mapping[str, Any] | None = None,
            prior_entry: Mapping[str, Any] | None = None,
        ) -> tuple[str | None, str | None, bool]:
            if isinstance(event_data, Mapping):
                raw_ident = event_data.get("dynamic_tool_identity")
                if isinstance(raw_ident, Mapping):
                    ident_tool = str(raw_ident.get("tool") or "").strip()
                    if ident_tool:
                        raw_ident_ns = raw_ident.get("namespace")
                        ident_ns = str(raw_ident_ns).strip() if isinstance(raw_ident_ns, str) and raw_ident_ns.strip() else None
                        return ident_ns, ident_tool, True
            if isinstance(prior_entry, Mapping) and prior_entry.get("is_dynamic_tool"):
                prior_tool = str(prior_entry.get("dynamic_tool") or "").strip() or None
                raw_prior_ns = prior_entry.get("dynamic_namespace")
                prior_ns = str(raw_prior_ns).strip() if isinstance(raw_prior_ns, str) and raw_prior_ns.strip() else None
                if prior_tool:
                    return prior_ns, prior_tool, True
            live_rc = active_turn.run_context
            live_reg = getattr(live_rc, "active_tool_registry", None) if live_rc is not None else None
            for reg_candidate in (live_reg, tool_registry):
                if reg_candidate is None:
                    continue
                registered_tool = reg_candidate.get_tool(registered_name)
                if registered_tool is not None and getattr(registered_tool, "is_dynamic_tool", False):
                    raw_ns = getattr(registered_tool, "dynamic_namespace", None)
                    ns_val = str(raw_ns).strip() if isinstance(raw_ns, str) and raw_ns.strip() else None
                    leaf_val = str(getattr(registered_tool, "dynamic_tool_name", "") or "").strip()
                    if leaf_val:
                        return ns_val, leaf_val, True
            if registered_name in dynamic_tool_identities:
                ident_ns, ident_tool = dynamic_tool_identities[registered_name]
                return ident_ns, ident_tool, True
            return None, None, False

        def _apply_live_dynamic_tools(raw_specs: list[dict[str, Any]]) -> None:
            targets = [tool_registry]
            live_rc = active_turn.run_context
            live_reg = getattr(live_rc, "active_tool_registry", None) if live_rc is not None else None
            if live_reg is not None and live_reg is not tool_registry:
                targets.append(live_reg)
            for reg_target in targets:
                for existing_name in list(reg_target.list_tools()):
                    if reg_target.get_tool_owner(existing_name) == "app_server_dynamic":
                        reg_target.unregister(existing_name)
                for registered_name, dyn_spec in dynamic_tool_registrations(raw_specs):
                    dyn_tool = _create_app_server_dynamic_tool(
                        dyn_spec,
                        registered_name=registered_name,
                        session=session,
                        thread_id=thread_id,
                        turn_id=turn_id,
                        active_turn=active_turn,
                        safe_notify=_safe_notify,
                        supported_result_format=dynamic_result_format,
                    )
                    if dyn_tool is None:
                        continue
                    existing_owner = reg_target.get_tool_owner(dyn_tool.name)
                    if reg_target.get_tool(dyn_tool.name) is None or existing_owner == "app_server_dynamic":
                        reg_target.register(dyn_tool, replace=True, owner="app_server_dynamic")
                        dynamic_tool_identities[dyn_tool.name] = (
                            getattr(dyn_tool, "dynamic_namespace", None),
                            str(getattr(dyn_tool, "dynamic_tool_name", dyn_tool.name)),
                        )

        # codex_delegate.rs passes no parent dynamic tools into the review child.
        _apply_live_dynamic_tools([] if is_review_task else [dict(spec) for spec in initial_dynamic_tools_specs])
        active_turn.apply_dynamic_tools = None if is_review_task else _apply_live_dynamic_tools

        # Hydrate prior context strictly before appending the new user turn to transcript.
        context_builder = build_restored_context_builder(
            record,
            llm=llm_adapter,
            workspace_root=cwd,
            config=parent_config if is_review_task else config,
            thread_runtime=thread_runtime,
            skill_manager=turn_skill_manager,
            memory_manager=run_memory_manager,
        )
        if is_review_task:
            parent_context_builder = context_builder
            context_builder = build_review_context(
                parent_context_builder, config=config, llm=llm_adapter,
                workspace_root=cwd, skill_manager=turn_skill_manager,
                memory_manager=run_memory_manager,
            )
        # Only context-only and tool output submissions have no user admission
        # boundary. For all other submissions the SDK records context immediately
        # before the accepted input, after UserPromptSubmit and session prewarm.
        if tool_output_spec is not None or not (prompt.strip() or attachments or selected_skills):
            context_builder.append_client_additional_context(additional_context_items,
                untrusted_as_tool_output=config.feature_flags.enabled("untrusted_as_tool_output", True),
                truncation_policy=getattr(model_execution.model_info, "truncation_policy", None))
            additional_context_items = None
        if tool_output_spec is not None:
            tool_out_msg = build_turn_tool_output_message(tool_output_spec)
            context_builder._history_store.append(tool_out_msg, raw_content=tool_out_msg.content)
            active_turn.initial_input_state["already_recorded"] = True

        if active_turn.cancel_event.is_set():
            status = "interrupted"
            return

        goal_continuation_id = str(params.get("_goal_continuation") or "").strip()
        is_goal_continuation = bool(goal_continuation_id)
        raw_client_msg_id = str(params.get("clientUserMessageId") or "").strip()
        raw_responses_meta = params.get("responsesapiClientMetadata")
        clean_responses_meta = (
            {str(k): str(v) for k, v in raw_responses_meta.items()}
            if isinstance(raw_responses_meta, Mapping) and len(raw_responses_meta) > 0
            else None
        )

        # Source session/review.rs and tasks/review.rs forward the delegate's
        # TurnStarted and UserMessage. Its parent alone receives TurnComplete.
        input_turn_id = f"turn_{uuid.uuid4().hex[:12]}" if is_review_task else turn_id
        turn_started_at_ms = int(time.time() * 1000)
        turn_started_at_sec = turn_started_at_ms // 1000
        review_user_item = None
        initial_user_item = None
        if not is_goal_continuation and tool_output_spec is None and not active_turn.initial_input_state.get("transcript_recorded"):
            has_existing_user_for_turn = is_recovery_turn and any(
                isinstance(msg, Mapping)
                and str(msg.get("role") or "") == "user"
                and str(msg.get("turn_id") or "") == turn_id
                for msg in (getattr(record, "transcript", None) or [])
            )
            if not has_existing_user_for_turn and (prompt or attachments or selected_skills or not is_recovery_turn):
                user_transcript_entry: dict[str, Any] = {
                    "id": new_uuid7(),
                    "role": "user",
                    "content": copy.deepcopy(retained_text_input) if retained_text_input is not None else prompt,
                    "attachments": attachments,
                    "turn_id": input_turn_id,
                    "timestamp": turn_started_at_ms,
                    "turn_status": "in_progress",
                }
                if is_review_task:
                    content = [{"type": "text", "text": prompt, "text_elements": []}]
                    user_transcript_entry.update(
                        content=content, display_content=prompt, root_turn_id=turn_id, excludeFromContext=True,
                    )
                    review_user_item = {
                        "type": "userMessage", "id": user_transcript_entry["id"], "clientId": None, "content": content,
                    }
                if retained_text_input is not None:
                    user_transcript_entry["display_content"] = prompt
                if raw_client_msg_id:
                    user_transcript_entry["client_user_message_id"] = raw_client_msg_id
                if clean_responses_meta:
                    user_transcript_entry["responsesapi_client_metadata"] = copy.deepcopy(clean_responses_meta)
                if selected_skills:
                    user_transcript_entry["skills"] = [dict(item) for item in selected_skills]
                if is_review_task:
                    await to_thread_cancel_safe(repo.append_transcript_message, thread_id, user_transcript_entry)
                else:
                    # Reuse bootstrap's turn-scoped manager. A UserPromptSubmit
                    # decision must precede both public and model history.
                    from backend.hooks.manager import HookEvent, load_hook_manager_for_workspace

                    pending_user_entry = user_transcript_entry
                    stack = getattr(config, "config_layer_stack", None)
                    prompt_hook_manager = await to_thread_cancel_safe(
                        load_hook_manager_for_workspace, cwd, requirements=getattr(stack, "requirements", None),
                        config_layer_stack=stack, session_id=thread_id, owner_session_id=thread_id,
                    )
                    # Selected remote environments can attach command hooks
                    # only after bootstrap has captured their executors.
                    remote_selected = (any(req.environment_id != "local" for req in turn_environment_requests)
                        if turn_environment_requests is not None
                        else getattr(env_manager, "default_environment_id", None) not in {None, "local"})
                    if not remote_selected and not prompt_hook_manager.has_hooks(HookEvent.USER_PROMPT_SUBMIT):
                        initial_user_item = await _record_user_item(user_transcript_entry)
                        pending_user_entry = None
            active_turn.initial_input_state["transcript_recorded"] = pending_user_entry is None

        if active_turn.cancel_event.is_set():
            status = "interrupted"
            return

        # Write-ahead: persist in-progress assistant placeholder before announcing turn/started
        # so a hard crash between user write and first tool/token never reports completed.
        await _persist_turn_progress("in_progress", persist_empty_assistant=True)

        pending_approvals: dict[str, asyncio.Future[dict[str, Any]]] = {}
        approval_specs: dict[str, tuple[str, dict[str, Any]]] = {}

        async def approval_handler(request_id: str) -> dict[str, Any]:
            loop = asyncio.get_running_loop()
            fut = pending_approvals.get(request_id)
            if fut is None:
                fut = loop.create_future()
                pending_approvals[request_id] = fut
            if request_id not in approval_specs:
                await asyncio.sleep(0)
            if active_turn.cancel_event.is_set():
                decision = {"action": "reject"}
                if not fut.done():
                    fut.set_result(decision)
                return decision
            spec = approval_specs.get(request_id) or ("run_command", {})
            method, req_params = _minicode_approval_to_codex_request(
                thread_id,
                turn_id,
                request_id,
                spec[0],
                spec[1],
                tool_call_mcp_elicitation=_turn_feature_enabled("tool_call_mcp_elicitation", True),
            )
            active_flag = "waitingOnUserInput" if method == "item/tool/requestUserInput" else "waitingOnApproval"
            active_flags_count[active_flag] = active_flags_count.get(active_flag, 0) + 1
            await _notify_thread_status({"type": "active", "activeFlags": _current_active_flags()})
            next_req_id = getattr(session, "next_request_id", None)
            if callable(next_req_id):
                rpc_request_id = next_req_id()
                req_coro = session.send_request(method, req_params, request_id=rpc_request_id)
            else:
                rpc_request_id = request_id
                req_coro = session.send_request(method, req_params)
            req_task = asyncio.create_task(req_coro)
            cancel_task = asyncio.create_task(active_turn.cancel_event.wait())
            is_patch_approval = method == "item/fileChange/requestApproval"
            is_network_approval = (spec[0] == "network_access" or "networkApprovalContext" in req_params)
            is_elicitation_request = method == "mcpServer/elicitation/request"
            if is_patch_approval:
                active_turn.pending_patch_approvals[request_id] = (turn_id, fut, req_task)
            if is_network_approval:
                active_turn.pending_network_approvals[request_id] = (rpc_request_id, fut, req_task)
            if is_elicitation_request:
                active_turn.pending_elicitations[request_id] = (rpc_request_id, fut, req_task)
            try:
                done, _ = await asyncio.wait(
                    {req_task, cancel_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if cancel_task in done and req_task not in done:
                    req_task.cancel()
                    await asyncio.gather(req_task, return_exceptions=True)
                    decision = fut.result() if fut.done() and not fut.cancelled() else {"action": "reject"}
                else:
                    try:
                        reply = req_task.result()
                        decision = _approval_decision_to_minicode(
                            method,
                            reply,
                            tool_name=spec[0],
                            spec_args=spec[1],
                        )
                    except asyncio.CancelledError:
                        if fut.done() and not fut.cancelled():
                            decision = fut.result()
                        else:
                            raise
                    except Exception:
                        decision = {"action": "reject"}
            except asyncio.CancelledError:
                req_task.cancel()
                await asyncio.gather(req_task, return_exceptions=True)
                raise
            finally:
                if not cancel_task.done():
                    cancel_task.cancel()
                    await asyncio.gather(cancel_task, return_exceptions=True)
                if is_network_approval:
                    current_net = active_turn.pending_network_approvals.get(request_id)
                    if current_net is not None and current_net[1] is fut:
                        active_turn.pending_network_approvals.pop(request_id, None)
                if is_elicitation_request:
                    current_elicit = active_turn.pending_elicitations.get(request_id)
                    if current_elicit is not None and current_elicit[1] is fut:
                        active_turn.pending_elicitations.pop(request_id, None)
                active_flags_count[active_flag] = max(0, active_flags_count.get(active_flag, 0) - 1)
                if not completed_emitted and active_turn.termination_reason != "deleted":
                    await _notify_thread_status({"type": "active", "activeFlags": _current_active_flags()})
                if rpc_request_id not in active_turn.resolved_rpc_request_ids:
                    active_turn.resolved_rpc_request_ids.add(rpc_request_id)
                    await asyncio.shield(_safe_notify("serverRequest/resolved", {"threadId": thread_id, "requestId": rpc_request_id}))
            if decision.get("abort_turn") is True:
                if is_patch_approval:
                    # Codex Op::CancelPatchApproval parity (handlers.rs:228-239):
                    # Bind file-change abort strictly to (approval_id, expected_turn_id)
                    # so a stale/mismatched cancel never aborts a newer turn.
                    cancel_patch_fn = getattr(service, "cancel_patch_approval", None)
                    if callable(cancel_patch_fn):
                        cancel_patch_fn(thread_id, request_id, expected_turn_id=turn_id)
                    else:
                        active_turn.pending_patch_approvals.pop(request_id, None)
                        active_turn.termination_reason = active_turn.termination_reason or "cancelled"
                        active_turn.cancel_event.set()
                else:
                    active_turn.termination_reason = active_turn.termination_reason or "cancelled"
                    active_turn.cancel_event.set()
            elif is_patch_approval:
                current_pending = active_turn.pending_patch_approvals.get(request_id)
                if current_pending is not None and current_pending[1] is fut:
                    active_turn.pending_patch_approvals.pop(request_id, None)
            digest = spec[1].get("request_digest")
            if digest and "request_digest" not in decision:
                decision["request_digest"] = str(digest)
            if not fut.done():
                fut.set_result(decision)
            return decision

        sdk_session = create_session(
            session_id=f"{thread_id}-review-{turn_id}" if is_review_task else thread_id,
            llm=llm_adapter,
            tool_registry=tool_registry,
            artifact_store=artifact_store,
            permission_checker=permission_checker,
            permission_context=permission_context,
            permission_grants=thread_runtime.permission_grants,
            approval_handler=approval_handler,
            context_builder=context_builder,
            workspace_root=cwd,
            config=config,
            background_manager=getattr(service, "_background_manager", None),
            environment_manager=env_manager,
            metadata={
                "conversation_id": thread_id,
                **({"session_source": "review", "query_source": "review"} if is_review_task else {}),
                "conversation_store_id": store_id,
                "conversation_type": str(getattr(record, "conversation_type", "main") or "main"),
                "ephemeral": bool(getattr(record, "ephemeral", False)),
                "run_id": effective_run_id,
                "turn_id": turn_id,
                "assistant_message_id": assistant_msg_id,
                **thread_collaboration_prompt(config, stored_snapshot, collab_mode, collab_dev_inst),
                "approvals_reviewer": effective_reviewer,
                "emit_hook_lifecycle_events": True,
                "memory_settings": run_memory_policy,
                **(
                    {"disabled_plugin_ids": list(effective_disabled_plugins)}
                    if isinstance(effective_disabled_plugins, list)
                    else {}
                ),
                **(
                    {"_goal_continuation": goal_continuation_id}
                    if is_goal_continuation
                    else {}
                ),
                **(
                    {"client_user_message_id": raw_client_msg_id}
                    if raw_client_msg_id
                    else {}
                ),
                **(
                    {"responsesapi_client_metadata": copy.deepcopy(clean_responses_meta)}
                    if clean_responses_meta
                    else {}
                ),
            },
        )
        if getattr(sdk_session, "guardian_host", None) is not None:
            try:
                setattr(thread_runtime, "guardian_host", sdk_session.guardian_host)
            except Exception:
                pass

        active_turn.context_builder = context_builder
        active_turn.sdk_session = sdk_session
        active_turn.live_settings = {
            "model": config.llm.model,
            "effort": config.llm.reasoning_effort,
            "summary": effective_summary,
            "service_tier": effective_service_tier,
            "approvals_reviewer": effective_reviewer,
        }

        async def _persist_steered_user(
            steer_content: str,
            steer_attachments: tuple[dict[str, Any], ...] | list[dict[str, Any]],
            steer_skills: tuple[dict[str, str], ...] | list[dict[str, str]] = (),
            steer_client_msg_id: str = "",
            steer_responses_meta: Mapping[str, Any] | None = None,
            steer_input: Any = None,
        ) -> None:
            retained_steer_input = _retained_text_input(steer_input)
            steer_entry: dict[str, Any] = {
                "id": new_uuid7(),
                "role": "user",
                "content": retained_steer_input if retained_steer_input is not None else steer_content,
                "attachments": [dict(a) for a in steer_attachments],
                "turn_id": turn_id,
                "steered": True,
                "steer_target_message_id": assistant_msg_id,
            }
            if retained_steer_input is not None:
                steer_entry["display_content"] = steer_content
            if steer_client_msg_id:
                steer_entry["client_user_message_id"] = steer_client_msg_id
            if isinstance(steer_responses_meta, Mapping) and steer_responses_meta:
                steer_entry["responsesapi_client_metadata"] = {
                    str(k): str(v) for k, v in steer_responses_meta.items()
                }
            if steer_skills:
                steer_entry["skills"] = [dict(s) for s in steer_skills]
            async with active_turn.turn_settings_lock:
                closed = await _record_user_item(steer_entry)
            record_user_input_block(agent_message_blocks, closed["id"])
            await _publish_user_item(closed)

        def _on_steer_consumed(item: TurnInput) -> None:
            # Rejected entries are consumed too. Only report_turn_admission
            # is allowed to publish an accepted steer to the transcript.
            _pop_steer_mirror(active_turn.steer_queue, item.content)

        async def _publish_accepted_steer(item: TurnInput) -> None:
            if isinstance(item.content, str) and item.content:
                turn_input_messages.append(item.content)
            raw_cmd_data = getattr(item.original_command, "data", None)
            cmd_map = raw_cmd_data if isinstance(raw_cmd_data, Mapping) else {}
            await _persist_steered_user(
                item.content,
                item.attachments,
                item.selected_skills,
                steer_client_msg_id=str(cmd_map.get("client_user_message_id") or "").strip(),
                steer_responses_meta=cmd_map.get("responsesapi_client_metadata") if isinstance(cmd_map.get("responsesapi_client_metadata"), Mapping) else None,
                steer_input=cmd_map.get("input"),
            )

        goals_enabled = config.feature_flags.enabled("goals")
        if not goals_enabled:
            wall_clock = thread_runtime.goal_wall_clock
            wall_clock.clear_active(wall_clock.goal_id)
        if goals_enabled and not is_plan_collaboration_mode:
            from backend.services.goal_runtime import GoalTurnAccounting

            goal_accounting = await to_thread_cancel_safe(
                lambda: GoalTurnAccounting(
                    repo,
                    thread_id,
                    wall_clock=thread_runtime.goal_wall_clock,
                    automatic=is_goal_continuation,
                )
            )
        else:
            goal_accounting = None

        def _goal_state_key(serialized_goal: Mapping[str, Any]) -> tuple[Any, ...]:
            return (
                serialized_goal.get("threadId"),
                serialized_goal.get("objective"),
                serialized_goal.get("status"),
                serialized_goal.get("tokenBudget"),
                serialized_goal.get("tokensUsed"),
                serialized_goal.get("timeUsedSeconds"),
            )

        initial_serialized_goal = service._serialize_thread_goal(
            getattr(record, "goal", None),
            thread_id=thread_id,
        )
        if initial_serialized_goal is not None:
            last_notified_goal_key = _goal_state_key(initial_serialized_goal)

        async def _notify_goal_updated(
            raw_goal: Mapping[str, Any] | None,
            *,
            target_thread_id: str = thread_id,
            force: bool = False,
        ) -> None:
            nonlocal last_notified_goal_key
            serialized = service._serialize_thread_goal(raw_goal, thread_id=target_thread_id)
            if serialized is None:
                return
            state_key = _goal_state_key(serialized)
            if not force and target_thread_id == thread_id and state_key == last_notified_goal_key:
                return
            if target_thread_id == thread_id:
                last_notified_goal_key = state_key
            try:
                await service._broadcast_notification(
                    "thread/goal/updated",
                    {"threadId": target_thread_id, "goal": serialized},
                    trigger_session=session,
                )
            except Exception:
                pass

        memory_forgetting_scheduled = False
        memory_pollution_lock = asyncio.Lock()

        async def _persist_memory_pollution(sources: list[str]) -> None:
            nonlocal memory_forgetting_scheduled
            if not run_memory_policy["disable_on_external_context"] or not sources:
                return
            normalized = [str(s or "").strip().lower() for s in sources if str(s or "").strip()]
            if not normalized:
                return
            async with memory_pollution_lock:
                mark_polluted = getattr(repo, "mark_memory_polluted", None)
                if callable(mark_polluted):
                    try:
                        await to_thread_cancel_safe(mark_polluted, thread_id, normalized)
                    except Exception:
                        logger.exception("AppServer failed to persist memory isolation for thread %s", thread_id)
                if run_memory_policy["enabled"] and not memory_forgetting_scheduled:
                    memory_forgetting_scheduled = True
                    try:
                        from backend.memory.generation import (
                            evict_thread_memory_outputs,
                            schedule_memory_forgetting,
                        )

                        await to_thread_cancel_safe(evict_thread_memory_outputs, cwd, thread_id)
                        forget_task = schedule_memory_forgetting(
                            repository=repo,
                            llm=llm_adapter,
                            workspace_root=cwd,
                            conversation_id=thread_id,
                            token_budget=int(getattr(getattr(config, "token_budget", None), "total", 0) or 0),
                            settings=config.memories,
                        )
                        _lease_turn_llm_for_task(forget_task)
                    except Exception:
                        logger.exception("AppServer failed to schedule memory forgetting for thread %s", thread_id)

        if (
            run_memory_policy["enabled"]
            and str(getattr(record, "conversation_type", "main") or "main") == "main"
            and not bool(getattr(record, "ephemeral", False))
        ):
            try:
                from backend.memory.generation import schedule_memory_startup
                from backend.sandbox.policy import SandboxEnforcement, sandbox_policy_for_permission_context

                startup_policy = sandbox_policy_for_permission_context(
                    cwd,
                    permission_context,
                    config_stack=config.config_layer_stack,
                ).resolve(cwd=cwd)
                startup_sandbox_mode = (
                    "external-sandbox"
                    if startup_policy.enforcement is SandboxEnforcement.EXTERNAL
                    else "danger-full-access"
                    if startup_policy.full_disk_write
                    else "workspace-write"
                    if startup_policy.writable_roots
                    else "read-only"
                )
                startup_task = schedule_memory_startup(
                    repository=repo,
                    llm=llm_adapter,
                    workspace_root=cwd,
                    current_conversation_id=thread_id,
                    startup_sandbox_mode=startup_sandbox_mode,
                    token_budget=int(getattr(getattr(config, "token_budget", None), "total", 0) or 0),
                    foreground_tasks=lambda: tuple(
                        t.task
                        for t in getattr(service, "_active_turns", {}).values()
                        if getattr(t, "task", None) is not None
                    ),
                    settings=config.memories,
                )
                _lease_turn_llm_for_task(startup_task)
            except Exception:
                logger.debug("AppServer memory startup schedule skipped for thread %s", thread_id, exc_info=True)

        async def _apply_pending_turn_settings() -> None:
            nonlocal config, llm_adapter, model_execution, effective_summary, effective_service_tier, effective_reviewer
            nonlocal captured_default_factory_started
            from backend.agent.model_activation import ModelActivationTargetUnavailable

            async with active_turn.turn_settings_lock:
                if not active_turn.pending_settings_updates:
                    return
                updates = list(active_turn.pending_settings_updates)
                active_turn.pending_settings_updates.clear()
            merged_update: dict[str, Any] = {}
            for item in updates:
                if isinstance(item, Mapping):
                    merged_update.update(item)
            state = run_context.model_activation
            if state is None or state.turn_id != active_turn.turn_id:
                raise ModelActivationTargetUnavailable()
            async with state.updates:
                if active_turn.finalizing or active_turn.cancel_event.is_set():
                    raise ModelActivationTargetUnavailable()
                ticket = state.capture()
                target_task = active_turn.task
                requires_model_switching = (
                    any(key in merged_update for key in ("model", "effort", "summary"))
                    or merged_update.get("has_service_tier", False)
                    or merged_update.get("has_service_tier_for_turn", False)
                    or not ("approvals_reviewer" in merged_update or "environments" in merged_update or "request_country" in merged_update)
                )
                current_exec = ticket.current
                current_cfg = current_exec.config if current_exec is not None else config
                llm_patch: dict[str, Any] = {}
                model_changed = False
                if "model" in merged_update and merged_update["model"] and merged_update["model"] != current_cfg.llm.model:
                    llm_patch["model"] = str(merged_update["model"])
                    llm_patch["input_modalities"] = ()
                    model_changed = True
                if "effort" in merged_update and merged_update["effort"]:
                    llm_patch["reasoning_effort"] = str(merged_update["effort"])
                if llm_patch:
                    current_cfg = replace(current_cfg, llm=replace(current_cfg.llm, **llm_patch))

                pol = current_cfg.model_request_policy or resolve_model_request_policy(
                    current_cfg,
                    model=current_cfg.llm.model,
                    root_service_tier=effective_service_tier,
                )
                pol_patch: dict[str, Any] = {}
                next_summary = effective_summary
                next_service_tier = effective_service_tier
                next_reviewer = effective_reviewer
                if "summary" in merged_update:
                    next_summary = merged_update["summary"]
                    pol_patch["reasoning_summary"] = next_summary
                if merged_update.get("has_service_tier"):
                    next_service_tier = merged_update.get("service_tier")
                    pol_patch["service_tier"] = enabled_service_tier(current_cfg, next_service_tier)
                if model_changed:
                    pol_patch["model"] = current_cfg.llm.model
                if pol_patch:
                    current_cfg = replace(current_cfg, model_request_policy=replace(pol, **pol_patch))

                if "approvals_reviewer" in merged_update and merged_update["approvals_reviewer"]:
                    rev = str(merged_update["approvals_reviewer"]).strip().lower()
                    next_reviewer = "auto_review" if rev == "guardian_subagent" else rev

                next_adapter = current_exec.llm if current_exec is not None else llm_adapter
                captured_spec = (
                    getattr(current_exec.llm, "provider_adapter_spec", None)
                    if "reasoning_effort" in llm_patch and not model_changed
                    and current_exec is not None and not callable(service.llm_factory)
                    else None
                )
                if captured_spec is not None and (
                    captured_spec.model is None or captured_spec.model is not current_exec.model_info
                ):
                    captured_spec = None
                owned_candidate = False
                if model_changed or pol_patch or captured_spec is not None:
                    candidate = service.llm_factory(current_cfg) if callable(service.llm_factory) else None
                    if candidate is None:
                        owned_candidate = True
                        if captured_spec is not None:
                            captured_default_factory_started = True
                            candidate = await to_thread_cancel_safe(
                                create_session_llm,
                                current_cfg,
                                provider_override=current_exec.provider,
                                model_override=current_exec.model,
                                model_runtime=current_exec.model_runtime,
                                captured_adapter_spec=replace(captured_spec, reasoning_effort=current_cfg.llm.reasoning_effort),
                                captured_model_costs=getattr(current_exec.llm, "_request_model_costs", {}),
                                captured_adapter_owner=extra_owned_adapters.append,
                            )
                        elif turn_model_runtime is not None and turn_model_runtime.get_model(current_cfg.llm.provider, current_cfg.llm.model) is not None:
                            candidate = await to_thread_cancel_safe(
                                create_session_llm,
                                current_cfg,
                                provider_override=current_cfg.llm.provider,
                                model_override=current_cfg.llm.model,
                                model_runtime=turn_model_runtime,
                            )
                        else:
                            candidate = await to_thread_cancel_safe(create_session_llm, current_cfg)
                        if captured_spec is None:
                            extra_owned_adapters.append(candidate)
                    next_adapter = candidate

                apply_pol = getattr(next_adapter, "apply_model_request_policy", None)
                native = owned_candidate and _bind_native_thread_policy(next_adapter, current_cfg)
                if not native and next_adapter is not current_exec.llm and callable(apply_pol) and current_cfg.model_request_policy is not None:
                    try:
                        apply_pol(current_cfg.model_request_policy)
                    except Exception:
                        pass
                if not native and captured_spec is not None:
                    from backend.llm.model_selection import apply_model_thinking_level

                    definition = current_exec.model_info
                    try:
                        apply_model_thinking_level(next_adapter, definition, current_cfg.llm.reasoning_effort)
                    except Exception:
                        pass

                next_exec = ModelExecutionSnapshot.capture(current_cfg, next_adapter)
                next_exec = replace(next_exec, responses_auto_review_enabled=routes_approval_policy_to_guardian(
                    permission_context.approval_policy, next_reviewer))
                if next_exec.model_runtime is None and turn_model_runtime is not None:
                    resolved_info = next_exec.model_info or turn_model_runtime.get_model(
                        next_exec.provider,
                        next_exec.model,
                    )
                    next_exec = replace(next_exec, model_runtime=turn_model_runtime, model_info=resolved_info)
                live_config = await to_thread_cancel_safe(load_config, cwd=cwd, resolve_credentials=False)
                state.commit(ticket, next_exec, live_config=live_config,
                    requires_model_switching=requires_model_switching, approvals_reviewer=next_reviewer,
                    is_current=lambda: (
                        service._active_turns.get((thread_id, active_turn.turn_id)) is active_turn
                        and active_turn.run_context is run_context and active_turn.task is target_task
                        and not active_turn.finalizing and not active_turn.cancel_event.is_set()
                    ))
                if owned_candidate and not is_review_task:
                    await model_resources.bind_transport(thread_runtime, owned_candidate=next_adapter)
                effective_summary = next_summary
                effective_service_tier = next_service_tier
                effective_reviewer = next_reviewer
                if "approvals_reviewer" in merged_update:
                    sdk_meta = getattr(sdk_session, "metadata", None)
                    if isinstance(sdk_meta, dict):
                        sdk_meta["approvals_reviewer"] = next_reviewer
                    turn_base_metadata["approvals_reviewer"] = next_reviewer
                config = current_cfg
                llm_adapter = next_adapter
                model_execution = next_exec
                active_turn.live_settings.update({
                    "model": current_cfg.llm.model,
                    "effort": current_cfg.llm.reasoning_effort,
                    "summary": effective_summary,
                    "service_tier": effective_service_tier,
                    "approvals_reviewer": effective_reviewer,
                })

        from backend.feature_flags import load_current_time_reminder_config, load_feature_flags

        cfg_stack = getattr(config, "config_layer_stack", None) if config is not None else None
        effective_settings = cfg_stack.effective_config() if cfg_stack is not None and callable(getattr(cfg_stack, "effective_config", None)) else None
        try:
            ctr_cfg = load_current_time_reminder_config(effective_settings)
        except Exception:
            ctr_cfg = load_current_time_reminder_config({})
        turn_feature_flags = config.feature_flags if is_review_task else load_feature_flags(effective_settings)
        nonfatal_clock_errors = bool(turn_feature_flags.enabled("nonfatal_clock_read_errors", False))
        bound_time_provider = getattr(service, "time_provider", None)
        if bound_time_provider is None and ctr_cfg.clock_source == "external":
            make_provider = getattr(service, "make_app_server_time_provider", None)
            if callable(make_provider):
                bound_time_provider = make_provider(
                    fallback_session=session,
                    cancel_event=active_turn.cancel_event,
                )

        model_execution = replace(model_execution, responses_auto_review_enabled=routes_approval_policy_to_guardian(
            permission_context.approval_policy, effective_reviewer))
        run_context = RunContext(
            app_server_message_phases=True,
            responses_workspaces={},
            response_item_id_generator=(
                (lambda prefix: f"{prefix}_{new_uuid7()}") if model_resources.owned_adapter is not None else None
            ),
            cancel_event=active_turn.cancel_event,
            agent_runtime=runtime,
            execution_journal=journal,
            turn_input_queue=active_turn.turn_input_queue,
            submitted_additional_context=additional_context_items,
            hook_manager=prompt_hook_manager,
            prompt_rejection_status="completed",
            acknowledge_consumed_turn_input=_on_steer_consumed,
            retain_completed_query=lambda _terminal: (
                active_turn.accepting_steer and not active_turn.finalizing
                and not active_turn.cancel_event.is_set()
            ),
            model_execution=model_execution,
            active_final_output_json_schema=copy.deepcopy(output_schema),
            apply_pending_turn_settings=_apply_pending_turn_settings,
            disabled_plugin_ids=tuple(effective_disabled_plugins or ()),
            multi_agent_version=restored_mav or "" if not is_review_task else "",
            conversation_repository=repo,
            environment_thread_runtime=thread_runtime,
            environment_requests=turn_environment_requests,
            mcp_manager=service.mcp_manager,
            environment_host_mcp_manager=service.mcp_manager,
            mcp_servers_disabled=bool(getattr(thread_runtime, "mcp_servers_disabled", False)),
            mcp_app_runtime=(
                getattr(service, "_mcp_apps", None)
                or getattr(service, "mcp_apps", None)
            ),
            goal_accounting=goal_accounting,
            skill_manager=turn_skill_manager,
            on_external_context_pollution=_persist_memory_pollution,
            time_provider=bound_time_provider,
            clock_source=ctr_cfg.clock_source,
            nonfatal_clock_read_errors=nonfatal_clock_errors,
        )
        active_turn.run_context = run_context

        async def _persist_compaction_item(cid: str, source_label: str = "automatic") -> None:
            if is_review_task:
                return
            if record is None or active_turn.termination_reason == "deleted":
                return
            if sdk_session is not None:
                live_cb = getattr(sdk_session, "context_builder", None)
                pre_snap = getattr(live_cb, "_last_pre_compaction_snapshot", None) if live_cb is not None else None
                if isinstance(pre_snap, Mapping):
                    try:
                        setattr(live_cb, "_last_pre_compaction_snapshot", None)
                    except Exception:
                        pass
                    clean_pre = {
                        k: copy.deepcopy(v)
                        for k, v in pre_snap.items()
                        if not str(k).startswith("app_server_") and k != "inactive_context_windows"
                    }
                    if clean_pre.get("history"):
                        turn_compaction_checkpoints[:] = [
                            cp for cp in turn_compaction_checkpoints
                            if str(cp.get("compaction_id") or "") != cid
                        ]
                        turn_compaction_checkpoints.append({
                            "compaction_id": cid,
                            "turn_id": turn_id,
                            "snapshot": clean_pre,
                        })
            now_ms = int(time.time() * 1000)
            try:
                # The user and assistant may already be written ahead. A
                # pre-turn completion precedes both in the durable timeline.
                before = (initial_user_item["id"] if initial_user_item is not None
                          else assistant_msg_id if pending_user_entry is not None else None)
                await to_thread_cancel_safe(
                    repo.upsert_transcript_message,
                    thread_id,
                    {
                        "id": cid,
                        "role": "system",
                        "content": "",
                        "turn_id": turn_id,
                        "timestamp": now_ms,
                        "blocks": [
                            {
                                "type": "process",
                                "id": cid,
                                "itemKind": "context_compaction",
                                "content": "",
                                "source": source_label,
                                "status": "completed",
                            }
                        ],
                    },
                    before_message_id=before,
                )
            except Exception:
                pass
            await _persist_turn_progress("in_progress")

        async def _emit_plan_stream_events(
            msg_id: str,
            events: list[tuple[str, str]],
            *,
            record_final: bool = True,
        ) -> None:
            nonlocal active_plan_item_id, active_plan_chunks, plan_item_counter
            for kind, piece in events:
                if kind == "normal" and piece:
                    await _close_active_reasoning()
                    if msg_id not in started_messages:
                        started_messages.add(msg_id)
                        meta = pending_agent_message_meta.get(msg_id)
                        started_item = (
                            _build_v2_agent_message_item(msg_id, "", meta)
                            if meta is not None
                            else {"id": msg_id, "type": "agentMessage", "text": ""}
                        )
                        await _emit_item_started(started_item)
                    message_text_by_id.setdefault(msg_id, []).append(piece)
                    if record_final:
                        final_chunks.append(piece)
                    await _notify_turn("item/agentMessage/delta", {
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "itemId": msg_id,
                        "delta": piece,
                    })
                elif kind == "plan_start":
                    await _close_active_reasoning()
                    plan_item_counter += 1
                    pid = f"{turn_id}-plan" if plan_item_counter == 1 else f"{turn_id}-plan-{plan_item_counter}"
                    active_plan_item_id = pid
                    active_plan_chunks = []
                    await _emit_item_started({"id": pid, "type": "plan", "text": ""})
                elif kind == "plan_delta" and piece:
                    await _close_active_reasoning()
                    if active_plan_item_id is None:
                        plan_item_counter += 1
                        pid = f"{turn_id}-plan" if plan_item_counter == 1 else f"{turn_id}-plan-{plan_item_counter}"
                        active_plan_item_id = pid
                        active_plan_chunks = []
                        await _emit_item_started({"id": pid, "type": "plan", "text": ""})
                    active_plan_chunks.append(piece)
                    await _notify_turn("item/plan/delta", {
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "itemId": active_plan_item_id,
                        "delta": piece,
                    })
                elif kind == "plan_end":
                    if active_plan_item_id is not None:
                        pid = active_plan_item_id
                        plan_text = "".join(active_plan_chunks)
                        active_plan_item_id = None
                        active_plan_chunks = []
                        turn_plan_items.append({"id": pid, "text": plan_text, "completed": True})
                        await _emit_item_completed({"id": pid, "type": "plan", "text": plan_text})
                        await _persist_turn_progress("in_progress")

        async def _notify_auth_recovery(phase: str, provider: str, message: str) -> None:
            if completed_emitted or active_turn.termination_reason == "deleted":
                return
            method_name = (
                "modelProvider/authRecoveryStarted"
                if phase == "started"
                else "modelProvider/authRecoveryCompleted"
            )
            await _safe_notify(method_name, {
                "threadId": thread_id,
                "turnId": turn_id,
                "provider": str(provider or "provider"),
                "message": str(message or ""),
            })

        async def _notify_model_rerouted(
            from_model: str,
            to_model: str,
            reason: str = "highRiskCyberActivity",
        ) -> None:
            if completed_emitted or active_turn.termination_reason == "deleted":
                return
            if not from_model or not to_model or from_model == to_model:
                return
            await _safe_notify("model/rerouted", {
                "threadId": thread_id,
                "turnId": turn_id,
                "fromModel": str(from_model),
                "toModel": str(to_model),
                "reason": str(reason or "highRiskCyberActivity"),
            })

        async def _notify_environment_connection(env_id: str, *, connected: bool) -> None:
            if completed_emitted or active_turn.termination_reason == "deleted":
                return
            clean_env = str(env_id or "").strip()
            if not clean_env:
                return
            method_name = (
                "thread/environment/connected"
                if connected
                else "thread/environment/disconnected"
            )
            await _safe_notify(method_name, {
                "threadId": thread_id,
                "environmentId": clean_env,
            })

        # Only successful, resolved calls in this turn own a completion. A
        # child can finish while its parent's tool is still returning.
        v2_tasks: dict[str, tuple[str, str]] = {}
        early_v2_completions: set[tuple[str, str]] = set()

        def _v2_call(name: str) -> bool:
            return name in SOURCE_V2_COORDINATION_TOOLS and run_context.multi_agent_version == "v2"

        async def _complete_v2_task(call_id: str, child_id: str) -> None:
            admitted = v2_tasks.get(call_id)
            if admitted and admitted[0] == child_id:
                del v2_tasks[call_id]
                await _emit_structured_extra_item(build_v2_subagent_activity_item(
                    f"subagent-completed-{new_uuid7()}", "completed", child_id, admitted[1],
                ), safe=True)
            elif active_tool_items.get(call_id, {}).get("name") in {"spawn_agent", "followup_task"}:
                early_v2_completions.add((call_id, child_id))

        async def _start_collaboration_item(
            call_id: str, receivers: list[str], *, previous: Any = None, child: Mapping[str, Any] | None = None,
        ) -> None:
            entry = active_tool_items.get(call_id)
            if not entry or entry.get("hidden") or entry.get("collaboration") is not None:
                return
            if entry["name"] not in SOURCE_V1_COORDINATION_TOOLS and not (
                entry["name"] == "wait_agent" and _v2_call(entry["name"])
            ):
                return
            name, args = entry["name"], entry["args"]
            metadata: dict[str, Any] = {"senderThreadId": thread_id, "recipientIds": receivers}
            if name == "multi_agent_v1__spawn_agent":
                effort = args.get("reasoning_effort") or (child or {}).get("reasoning_effort")
                if effort and effort != "off":
                    metadata["reasoningEffort"] = effort
            prepared = _prepare_item_started(build_v2_tool_item(
                call_id, name, args, sender_thread_id=thread_id, collaboration=metadata,
            ))
            _record_turn_tool_call({
                "id": call_id, "name": name, "args": copy.deepcopy(args), "status": "in_progress",
                **metadata, "startedAtMs": prepared["startedAtMs"],
            })
            if child and child.get("model"):
                metadata["agentModel"] = child["model"]
            if name == "send_input" and len(receivers) == 1 and (state := _collab_state(previous)):
                metadata["agentsStates"] = {receivers[0]: state}
            entry["collaboration"] = metadata
            await _persist_turn_progress("in_progress")
            await _emit_item_started(prepared, prepared_timing=True)

        async def _handle_runtime_item_event(phase_event: str, event_data: Mapping[str, Any]) -> None:
            nonlocal entered_review_label, exited_review_emitted
            raw_item = dict(event_data.get("item") or {})
            fallback_id = str(event_data.get("item_id") or event_data.get("tool_call_id") or event_data.get("id") or f"msg_{turn_id}")
            msg_id = str(raw_item.get("id") or fallback_id)
            raw_type = str(raw_item.get("type") or "agentMessage")
            norm_type = (
                "agentMessage"
                if raw_type in {"agent_message", "agentMessage"}
                else "contextCompaction"
                if raw_type in {"context_compaction", "contextCompaction"}
                else "hookPrompt"
                if raw_type in {"hook_prompt", "hookPrompt"}
                else "functionCallOutput"
                if raw_type in {"function_call_output", "functionCallOutput"}
                else "subAgentActivity"
                if raw_type in {"subagent_activity", "sub_agent_activity", "subAgentActivity"}
                else "enteredReviewMode"
                if raw_type in {"entered_review_mode", "enteredReviewMode"}
                else "exitedReviewMode"
                if raw_type in {"exited_review_mode", "exitedReviewMode"}
                else raw_type
            )

            if norm_type == "collabAgentToolCall":
                targets = raw_item.get("receiverThreadIds")
                if phase_event == "item.started" and isinstance(targets, list):
                    await _start_collaboration_item(msg_id, targets, previous=event_data.get("previous_status"))
                return
            if norm_type == "sleep":
                await _emit_structured_extra_item({
                    "id": msg_id,
                    "type": "sleep",
                    "durationMs": raw_item.get("duration_ms", raw_item.get("durationMs")),
                }, phase_event=phase_event)
                return

            if norm_type == "hookPrompt":
                v2_item = build_v2_hook_prompt_item(
                    msg_id,
                    raw_item.get("fragments") if isinstance(raw_item.get("fragments"), list) else (),
                )
                await _emit_structured_extra_item(v2_item, phase_event=phase_event)
                return

            if norm_type == "functionCallOutput":
                v2_item = build_v2_function_call_output_item(
                    msg_id,
                    str(raw_item.get("name") or raw_item.get("tool") or ""),
                    raw_item.get("output"),
                    namespace=raw_item.get("namespace"),
                )
                await _emit_structured_extra_item(v2_item, phase_event=phase_event)
                return

            if norm_type == "subAgentActivity":
                v2_item = build_v2_subagent_activity_item(
                    msg_id,
                    str(raw_item.get("kind") or "started"),
                    str(raw_item.get("agentThreadId") or raw_item.get("agent_thread_id") or ""),
                    str(raw_item.get("agentPath") or raw_item.get("agent_path") or ""),
                    model=raw_item.get("model"),
                    reasoning_effort=raw_item.get("reasoningEffort") or raw_item.get("reasoning_effort"),
                )
                await _emit_structured_extra_item(v2_item, phase_event=phase_event)
                return

            if norm_type == "enteredReviewMode":
                review_text = str(raw_item.get("review") or "")
                entered_review_label = review_text
                v2_item = build_v2_entered_review_mode_item(msg_id, review_text)
                await _emit_structured_extra_item(v2_item, phase_event=phase_event)
                return

            if norm_type == "exitedReviewMode":
                exited_review_emitted = True
                review_text = str(raw_item.get("review") or entered_review_label or "")
                v2_item = build_v2_exited_review_mode_item(msg_id, review_text)
                await _emit_structured_extra_item(v2_item, phase_event=phase_event)
                return

            if norm_type == "contextCompaction":
                src = str(raw_item.get("source") or "automatic")
                if phase_event in {"agent_message.started", "item.started"}:
                    if msg_id in started_compactions:
                        return
                    started_compactions.add(msg_id)
                    await _emit_item_started({"id": msg_id, "type": "contextCompaction"})
                    return
                if msg_id in completed_compactions:
                    return
                if msg_id not in started_compactions:
                    started_compactions.add(msg_id)
                    await _emit_item_started({"id": msg_id, "type": "contextCompaction"})
                completed_compactions.add(msg_id)
                await _emit_item_completed({"id": msg_id, "type": "contextCompaction"})
                await _persist_compaction_item(msg_id, src)
                return

            if norm_type == "agentMessage":
                await _close_active_reasoning()
                is_async_delivery = (
                    str(raw_item.get("delivery") or "").strip().lower() == "async"
                    or raw_item.get("questions") is not None
                )
                if phase_event in {"agent_message.started", "item.started"}:
                    pending_agent_message_meta[msg_id] = dict(raw_item)
                    if msg_id in started_messages:
                        return
                    if is_plan_collaboration_mode and not is_async_delivery and not str(raw_item.get("text") or ""):
                        pending_agent_message_meta[msg_id] = dict(raw_item)
                        return
                    started_messages.add(msg_id)
                    await _emit_item_started(
                        _build_v2_agent_message_item(msg_id, str(raw_item.get("text") or ""), raw_item)
                    )
                    return

                if msg_id in completed_messages:
                    return
                if raw_item.get("status") == "cancelled" and event_data.get("finish_reason") in {
                    "provider_retry", "user_steer", "turn_interrupted",
                }:
                    # The open Responses item has no OutputItemDone. Neither
                    # the transcript nor the terminal callback should seal it.
                    _discard_open_response_message(msg_id)
                    return
                text_val = str(raw_item.get("text") or "")
                if is_plan_collaboration_mode and not is_async_delivery:
                    source = _agent_message_source(raw_item)
                    record_final = source in {"model_final", "reply", "partial"}
                    parser = plan_parsers_by_msg_id.pop(msg_id, None)
                    if parser is not None:
                        await _emit_plan_stream_events(msg_id, parser.finish(), record_final=record_final)
                    elif text_val and msg_id not in message_text_by_id:
                        fresh = ProposedPlanStreamParser()
                        await _emit_plan_stream_events(
                            msg_id,
                            fresh.feed(text_val) + fresh.finish(),
                            record_final=record_final,
                        )
                    pending_agent_message_meta.pop(msg_id, None)
                    streamed_chunks = message_text_by_id.pop(msg_id, None)
                    final_item_text = "".join(streamed_chunks or [])
                    was_started = msg_id in started_messages
                    started_messages.discard(msg_id)
                    completed_messages.add(msg_id)
                    if was_started or final_item_text:
                        v2_item = _build_v2_agent_message_item(msg_id, final_item_text, raw_item)
                        source = _agent_message_source(raw_item)
                        phase = _agent_message_phase(raw_item)
                        complete_agent_message_block(
                            agent_message_blocks,
                            {"id": msg_id, "text": final_item_text, "source": source, "status": "completed"},
                            provider_raw={"message_phase": phase} if phase in MESSAGE_PHASES else None,
                        )
                        await _emit_item_completed(v2_item, content_token_count=event_data.get("content_token_count"))
                    await _persist_turn_progress("in_progress")
                    return

                streamed_chunks = message_text_by_id.pop(msg_id, None)
                source = _agent_message_source(raw_item)
                phase = _agent_message_phase(raw_item)
                pending_agent_message_meta.pop(msg_id, None)
                if not is_async_delivery and text_val and streamed_chunks is None and source in {"model_final", "reply", "partial"}:
                    final_chunks.append(text_val)
                final_item_text = "".join(streamed_chunks or []) or text_val
                started_messages.discard(msg_id)
                completed_messages.add(msg_id)
                v2_item = _build_v2_agent_message_item(msg_id, final_item_text, raw_item)
                if not is_async_delivery:
                    block_metadata: dict[str, Any] = {"message_phase": phase} if phase in MESSAGE_PHASES else {}
                    provider_raw = event_data.get("provider_raw")
                    if isinstance(provider_raw, Mapping) and provider_raw.get("provider_refusal") is True:
                        block_metadata["provider_refusal"] = True
                    complete_agent_message_block(
                        agent_message_blocks,
                        {"id": msg_id, "text": final_item_text, "source": source, "status": "completed"},
                        provider_raw=block_metadata,
                    )
                if is_async_delivery and msg_id not in seen_async_item_ids:
                    seen_async_item_ids.add(msg_id)
                    turn_async_items.append(copy.deepcopy(v2_item))
                await _emit_item_completed(v2_item, content_token_count=event_data.get("content_token_count"))
                await _persist_turn_progress("in_progress")
                return

            if phase_event in {"agent_message.started", "item.started"}:
                await _emit_item_started({**raw_item, "id": msg_id, "type": norm_type})
            else:
                await _emit_item_completed({**raw_item, "id": msg_id, "type": norm_type})

        def _record_approval_spec(event_type: str, data: Mapping[str, Any], fallback_item_id: str = "") -> None:
            req_id = str(data.get("tool_call_id") or data.get("request_id") or data.get("item_id") or data.get("id") or fallback_item_id)
            if not req_id:
                return
            tname = (
                "request_user_input"
                if event_type == "request_user_input"
                else str(
                    data.get("tool_name")
                    or data.get("name")
                    or ("ask_user" if event_type == "ask_user" else "run_command")
                )
            )
            raw_args = data.get("args")
            merged_spec = dict(raw_args) if isinstance(raw_args, dict) and raw_args else dict(data)
            for key in (
                "display_command",
                "cwd",
                "workspace_root",
                "reason",
                "question",
                "message",
                "mode",
                "schema",
                "url",
                "elicitation_id",
                "elicitationId",
                "request_digest",
                "proposed_execpolicy_amendment",
                "proposed_network_policy_amendments",
                "available_decisions",
                "questions",
                "isBlocking",
                "is_blocking",
                "changes",
                "files",
                "grant_root",
                "grantRoot",
                "permissions",
                "environment_id",
                "started_at_ms",
                "mcp_server",
                "server_name",
                "serverName",
                "mcp_tool_name",
                "mcp_tool",
                "mcp_approval",
                "requested_schema",
                "_meta",
            ):
                if key not in data or data[key] is None:
                    continue
                if key == "permissions":
                    if isinstance(data[key], Mapping) and data[key]:
                        merged_spec[key] = dict(data[key])
                elif key in {"isBlocking", "is_blocking"}:
                    if isinstance(data[key], bool):
                        merged_spec[key] = data[key]
                elif key == "started_at_ms":
                    if not isinstance(data[key], bool):
                        merged_spec[key] = data[key]
                elif key in {"cwd", "environment_id"}:
                    if data[key]:
                        merged_spec[key] = data[key]
                elif not merged_spec.get(key):
                    merged_spec[key] = data[key]
            if event_type == "ask_user":
                merged_spec["_ask_user_elicitation"] = True
                if isinstance(data.get("schema"), Mapping) and not isinstance(merged_spec.get("requested_schema"), Mapping):
                    merged_spec["requested_schema"] = copy.deepcopy(dict(data["schema"]))
            if "command" in data and data["command"] is not None and "command" not in merged_spec:
                merged_spec["command"] = data["command"]
            approval_specs[req_id] = (tname, merged_spec)

        async def _notify_turn_plan_updated(event_data: Mapping[str, Any]) -> None:
            if completed_emitted or active_turn.termination_reason == "deleted" or active_turn.cancel_event.is_set():
                return
            event_identity = id(event_data)
            if event_identity in emitted_plan_event_ids:
                return
            payload = _normalize_turn_plan_updated_payload(
                event_data,
                thread_id=thread_id,
                turn_id=turn_id,
            )
            if payload is None:
                return
            emitted_plan_event_ids.add(event_identity)
            await _notify_turn("turn/plan/updated", payload)

        async def _notify_turn_diff_updated(event_data: Mapping[str, Any]) -> None:
            if completed_emitted or active_turn.termination_reason == "deleted" or active_turn.cancel_event.is_set():
                return
            event_identity = id(event_data)
            if event_identity in emitted_diff_event_ids:
                return
            payload = _normalize_turn_diff_updated_payload(
                event_data,
                thread_id=thread_id,
                turn_id=turn_id,
            )
            if payload is None:
                return
            emitted_diff_event_ids.add(event_identity)
            await _notify_turn("turn/diff/updated", payload)

        async def _notify_guardian_assessment(event_data: Mapping[str, Any]) -> None:
            if completed_emitted or active_turn.termination_reason == "deleted":
                return
            method_name, payload, strict_required = _guardian_assessment_to_v2(
                event_data,
                thread_id=thread_id,
                turn_id=turn_id,
            )
            dedupe_key = ("assessment", method_name, payload["reviewId"], payload["review"]["status"])
            if dedupe_key in emitted_guardian_keys:
                return
            emitted_guardian_keys.add(dedupe_key)
            await _notify_turn(method_name, payload)
            if strict_required:
                await _notify_turn("autoApprovalReview/strictReviewRequired", {
                    "threadId": thread_id,
                    "turnId": payload["turnId"],
                    "startedAtMs": payload["startedAtMs"],
                })

        async def _notify_guardian_warning(event_data: Mapping[str, Any]) -> None:
            if completed_emitted or active_turn.termination_reason == "deleted":
                return
            msg = str(event_data.get("message") or "").strip()
            if not msg:
                return
            dedupe_key = ("warning", str(event_data.get("turn_id") or turn_id), msg)
            if dedupe_key in emitted_guardian_keys:
                return
            emitted_guardian_keys.add(dedupe_key)
            await _notify_turn("guardianWarning", {
                "threadId": thread_id,
                "message": msg,
            })

        async def _resolve_rpc_request_once(rpc_req_id: str | int) -> None:
            if rpc_req_id == "" or rpc_req_id in active_turn.resolved_rpc_request_ids:
                return
            active_turn.resolved_rpc_request_ids.add(rpc_req_id)
            await _safe_notify("serverRequest/resolved", {"threadId": thread_id, "requestId": rpc_req_id})

        async def _handle_network_approval_resolved(event_data: Mapping[str, Any]) -> None:
            approval_id = str(
                event_data.get("approval_id")
                or event_data.get("approvalId")
                or event_data.get("request_id")
                or ""
            ).strip()
            if not approval_id:
                return
            pending = active_turn.pending_network_approvals.pop(approval_id, None)
            if pending is None:
                return
            rpc_req_id, fut, req_task = pending
            if not fut.done():
                fut.set_result({"action": "reject", "decision": "abort"})
            if req_task is not None and not req_task.done():
                req_task.cancel()
            await _resolve_rpc_request_once(rpc_req_id)

        async def _handle_elicitation_abandoned(event_data: Mapping[str, Any]) -> None:
            server_name = str(event_data.get("server_name") or event_data.get("serverName") or "").strip() or "mcp"
            raw_req_id = event_data.get("request_id")
            if raw_req_id is None:
                raw_req_id = event_data.get("id")
            req_id = str(raw_req_id if raw_req_id is not None else "").strip()
            reason = str(event_data.get("reason") or "abandoned").strip() or "abandoned"
            resolve_mcp = getattr(service, "resolve_abandoned_elicitation", None)
            if callable(resolve_mcp) and req_id:
                await resolve_mcp(server_name, req_id, thread_id=thread_id, reason=reason)
            if req_id:
                pending = active_turn.pending_elicitations.pop(req_id, None)
                if pending is not None:
                    rpc_req_id, fut, req_task = pending
                    if not fut.done():
                        fut.set_result({"action": "reject", "elicitation_action": "cancel"})
                    if req_task is not None and not req_task.done():
                        req_task.cancel()
                    await _resolve_rpc_request_once(rpc_req_id)

        async def _notify_patch_apply_updated(event_data: Mapping[str, Any], *, fallback_item_id: str = "") -> None:
            if completed_emitted or active_turn.termination_reason == "deleted":
                return
            call_id = str(
                event_data.get("call_id")
                or event_data.get("id")
                or event_data.get("tool_call_id")
                or fallback_item_id
            ).strip()
            prior = active_tool_items.get(call_id) or {}
            if prior.get("hidden") or _is_hidden_visibility(event_data):
                return
            changes = event_data.get("changes")
            if not call_id or not isinstance(changes, list) or not changes:
                return
            await _safe_notify("item/fileChange/patchUpdated", {
                "threadId": thread_id,
                "turnId": turn_id,
                "itemId": call_id,
                "changes": copy.deepcopy(changes),
            })

        async def _notify_private_session_event(event_data: Mapping[str, Any]) -> None:
            if active_turn.termination_reason == "deleted":
                return
            private_tid = str(event_data.get("thread_id") or event_data.get("threadId") or "").strip()
            if not private_tid:
                return
            private_turn_id = str(event_data.get("turn_id") or event_data.get("turnId") or turn_id).strip()
            payload_type = str(event_data.get("payload_type") or event_data.get("payloadType") or "").strip()
            if payload_type == "recorded_item":
                raw_item = event_data.get("item")
                if not isinstance(raw_item, Mapping):
                    return
                item_copy = copy.deepcopy(dict(raw_item))
                item_copy.pop("executed_tool_calls", None)
                item_copy.pop("executedToolCalls", None)
                await _safe_notify("rawResponseItem/completed", {
                    "threadId": private_tid,
                    "turnId": private_turn_id,
                    "item": item_copy,
                })
            elif payload_type == "turn_aborted":
                aborted = event_data.get("aborted") if isinstance(event_data.get("aborted"), Mapping) else {}
                # Notify private observers without completing or clearing the parent's turn.
                turn_obj: dict[str, Any] = {
                    "id": private_turn_id,
                    "items": [],
                    "itemsView": "notLoaded",
                    "status": "interrupted",
                    "error": copy.deepcopy(aborted.get("error")) if aborted.get("error") is not None else None,
                }
                root_tid = aborted.get("root_turn_id") or aborted.get("rootTurnId")
                if root_tid is not None:
                    turn_obj["rootTurnId"] = root_tid
                for src_snake, src_camel, dst in (
                    ("started_at", "startedAt", "startedAt"),
                    ("completed_at", "completedAt", "completedAt"),
                    ("duration_ms", "durationMs", "durationMs"),
                ):
                    val = aborted.get(src_snake) if aborted.get(src_snake) is not None else aborted.get(src_camel)
                    if val is not None:
                        turn_obj[dst] = val
                await _safe_notify("turn/completed", {
                    "threadId": private_tid,
                    "turn": turn_obj,
                })

        async def _notify_hook_lifecycle(event_type: str, event_data: Mapping[str, Any]) -> None:
            if completed_emitted or active_turn.termination_reason == "deleted":
                return
            run_obj = event_data.get("run")
            if not isinstance(run_obj, Mapping):
                return
            if (active_turn.cancel_event.is_set() and event_type == "hook.completed"
                    and run_obj.get("eventName") == "userPromptSubmit" and run_obj.get("status") == "stopped"):
                # Cancelling inspect_pending_input drops the pending hook
                # future. There is no completed decision to project in v2.
                return
            run_id = str(run_obj.get("id") or "")
            dedupe_key = (event_type, run_id)
            if run_id and dedupe_key in emitted_hook_keys:
                return
            if run_id:
                emitted_hook_keys.add(dedupe_key)
            if (
                event_type == "hook.completed"
                and str(run_obj.get("eventName") or "").strip().lower() == "interrupt"
            ):
                active_turn.interrupt_hook_fired = True
            resolved_turn = str(event_data.get("turn_id") or event_data.get("turnId") or turn_id).strip() or None
            wire_method = "hook/started" if event_type == "hook.started" else "hook/completed"
            wire_run = copy.deepcopy(dict(run_obj))
            if wire_run.get("eventName") == "userPromptSubmit" and wire_run.get("sourcePath"):
                # engine/mod.rs::ConfiguredHandler::run_id identifies the
                # configured handler. Deduplicate using the invocation above,
                # so a second steer still emits another hook pair.
                wire_run["id"] = f"user-prompt-submit:{wire_run.get('displayOrder', 0)}:{wire_run['sourcePath']}"
            await _safe_notify(wire_method, {
                "threadId": thread_id,
                "turnId": resolved_turn,
                "run": wire_run,
            })
            if event_type == "hook.completed":
                raw_frags = (
                    event_data.get("fragments")
                    or event_data.get("promptFragments")
                    or run_obj.get("fragments")
                    or run_obj.get("promptFragments")
                )
                fragments: list[dict[str, str]] = []
                if isinstance(raw_frags, list):
                    for f in raw_frags:
                        if isinstance(f, Mapping):
                            ftext = str(f.get("text") or f.get("content") or "")
                            frid = str(f.get("hookRunId") or f.get("hook_run_id") or run_id or "")
                            if ftext:
                                fragments.append({"text": ftext, "hookRunId": frid})
                else:
                    raw_ctxs = event_data.get("additional_contexts") or event_data.get("additionalContexts")
                    if isinstance(raw_ctxs, list):
                        for ctx_item in raw_ctxs:
                            ctext = str(
                                ctx_item.get("text") if isinstance(ctx_item, Mapping) else getattr(ctx_item, "text", ctx_item)
                            ).strip()
                            if ctext:
                                fragments.append({"text": ctext, "hookRunId": run_id})
                if fragments:
                    hp_id = str(event_data.get("hook_prompt_id") or f"hook_prompt_{run_id or uuid.uuid4().hex[:10]}")
                    await _emit_structured_extra_item(
                        build_v2_hook_prompt_item(hp_id, fragments),
                        phase_event="item.completed",
                        safe=True,
                    )

        async def _on_runtime_emit(event_type: str, event_data: Mapping[str, Any]) -> None:
            if not isinstance(event_data, Mapping):
                return
            if retry := compaction_retry_notification(thread_id, turn_id, event_type, event_data):
                await _notify_turn(*retry)
                return
            if is_review_task and event_type == "item.completed":
                emitted_item = event_data.get("item")
                if isinstance(emitted_item, Mapping) and emitted_item.get("type") in {"agent_message", "agentMessage"}:
                    return
            if event_type in {"approval_request", "request_user_input", "ask_user"}:
                _record_approval_spec(event_type, event_data)
                return
            if event_type == "turn.plan.updated":
                await _notify_turn_plan_updated(event_data)
                return
            if event_type == "turn.diff.updated":
                await _notify_turn_diff_updated(event_data)
                return
            if event_type == "guardian_assessment":
                await _notify_guardian_assessment(event_data)
                return
            if event_type == "guardian_warning":
                await _notify_guardian_warning(event_data)
                return
            if event_type == "network_approval_resolved":
                await _handle_network_approval_resolved(event_data)
                return
            if event_type == "elicitation_abandoned":
                await _handle_elicitation_abandoned(event_data)
                return
            if event_type == "approval.cancelled":
                for cancelled_id in event_data.get("request_ids") or ():
                    if str(cancelled_id) in active_turn.pending_network_approvals:
                        await _handle_network_approval_resolved({"approval_id": str(cancelled_id)})
                return
            if event_type == "patch_apply_updated":
                await _notify_patch_apply_updated(event_data)
                return
            if event_type == "private_session_event":
                await _notify_private_session_event(event_data)
                return
            if event_type in {"hook.started", "hook.completed"}:
                await _notify_hook_lifecycle(event_type, event_data)
                return
            if event_type in {"auth_recovery.started", "auth_recovery.completed"}:
                await _notify_auth_recovery(
                    "started" if event_type == "auth_recovery.started" else "completed",
                    str(event_data.get("provider") or "provider"),
                    str(event_data.get("message") or ""),
                )
                return
            if event_type in {"model.rerouted", "model_rerouted"}:
                await _notify_model_rerouted(
                    str(event_data.get("fromModel") or event_data.get("from_model") or ""),
                    str(event_data.get("toModel") or event_data.get("to_model") or ""),
                    str(event_data.get("reason") or "highRiskCyberActivity"),
                )
                return
            if event_type in {"environment.connected", "environment.disconnected"}:
                await _notify_environment_connection(
                    str(event_data.get("environmentId") or event_data.get("environment_id") or ""),
                    connected=(event_type == "environment.connected"),
                )
                return
            if event_type in {"hook_prompt", "hook.prompt"}:
                hp_id = str(event_data.get("id") or f"hook_prompt_{uuid.uuid4().hex[:10]}")
                await _emit_structured_extra_item(
                    build_v2_hook_prompt_item(hp_id, event_data.get("fragments") if isinstance(event_data.get("fragments"), list) else ()),
                    phase_event="item.completed",
                    safe=True,
                )
                return
            if event_type == "subagent.start":
                call_id = event_data.get("parent_tool_call_id")
                if active_tool_items.get(call_id, {}).get("name") == "multi_agent_v1__spawn_agent":
                    await _start_collaboration_item(call_id, [], child=event_data)
                return
            if event_type == "subagent.done" and run_context.multi_agent_version == "v2":
                if event_data.get("status") == "completed":
                    await _complete_v2_task(str(event_data.get("parent_tool_call_id") or ""),
                                            str(event_data.get("subagent_id") or ""))
                return
            if event_type in {"subagent_activity", "subagent.activity"}:
                sa_id = str(event_data.get("id") or event_data.get("event_id") or f"subagent_act_{uuid.uuid4().hex[:10]}")
                entry = active_tool_items.get(sa_id)
                if entry and entry.get("hidden"):
                    return
                child_id = str(event_data.get("agentThreadId") or event_data.get("agent_thread_id") or "")
                path = str(event_data.get("agentPath") or event_data.get("agent_path") or "")
                await _emit_structured_extra_item(
                    build_v2_subagent_activity_item(
                        sa_id, str(event_data.get("kind") or "started"), child_id, path,
                        model=event_data.get("model"),
                        reasoning_effort=event_data.get("reasoningEffort") or event_data.get("reasoning_effort"),
                    ),
                    phase_event="item.completed",
                    safe=True,
                )
                if entry and entry["name"] in {"spawn_agent", "followup_task"} and _v2_call(entry["name"]):
                    v2_tasks[sa_id] = (child_id, path)
                    if (sa_id, child_id) in early_v2_completions:
                        early_v2_completions.remove((sa_id, child_id))
                        await _complete_v2_task(sa_id, child_id)
                return
            if event_type in {"entered_review_mode", "exited_review_mode"}:
                await _handle_runtime_item_event(
                    "item.completed",
                    {
                        "item": {
                            "id": str(event_data.get("id") or f"{event_type}_{uuid.uuid4().hex[:10]}"),
                            "type": event_type,
                            "review": str(event_data.get("review") or ""),
                        }
                    },
                )
                return
            if event_type == "goal.updated":
                raw_goal = event_data.get("goal")
                if isinstance(raw_goal, Mapping):
                    target_tid = str(event_data.get("conversation_id") or thread_id).strip() or thread_id
                    src = str(event_data.get("source") or "").strip()
                    await _notify_goal_updated(
                        raw_goal,
                        target_thread_id=target_tid,
                        force=(src in {"create_goal", "update_goal"}),
                    )
                return
            if event_type in {"item.started", "item.completed"}:
                raw_item = event_data.get("item")
                if isinstance(raw_item, Mapping):
                    rtype = str(raw_item.get("type") or "")
                    if rtype in {
                        "agent_message",
                        "agentMessage",
                        "context_compaction",
                        "contextCompaction",
                        "sleep",
                        "hook_prompt",
                        "hookPrompt",
                        "function_call_output",
                        "functionCallOutput",
                        "subagent_activity",
                        "sub_agent_activity",
                        "subAgentActivity",
                        "collabAgentToolCall",
                        "entered_review_mode",
                        "enteredReviewMode",
                        "exited_review_mode",
                        "exitedReviewMode",
                    }:
                        await _handle_runtime_item_event(event_type, event_data)

        current_prompt = prompt
        if pending_user_entry is None and prompt:
            turn_input_messages.append(prompt)
        current_attachments = attachments
        current_selected_skills = list(selected_skills)
        outer_steer: TurnInput | None = None

        async def _report_initial_input() -> None:
            nonlocal pending_user_entry, initial_user_item
            active_turn.initial_input_state["already_recorded"] = True
            if pending_user_entry is not None:
                item = await _record_user_item(pending_user_entry, before_assistant=True)
                pending_user_entry = None
                active_turn.initial_input_state["transcript_recorded"] = True
                if prompt:
                    turn_input_messages.append(prompt)
                await _publish_user_item(item)
            elif initial_user_item is not None:
                item, initial_user_item = initial_user_item, None
                await _publish_user_item(item)

        async def _report_turn_admission(*, boundary_input: Any) -> None:
            if boundary_input.consumed_steer is not None:
                await _publish_accepted_steer(boundary_input.consumed_steer)
            elif outer_steer is not None:
                await _publish_accepted_steer(outer_steer)
            else:
                await _report_initial_input()

        await _notify_thread_status({"type": "active", "activeFlags": []})
        await _safe_notify("turn/started", {
            "threadId": thread_id,
            "turn": {
                "id": input_turn_id,
                "rootTurnId": turn_id,
                "items": [],
                "itemsView": "notLoaded",
                "status": "inProgress",
                "error": None,
                "startedAt": turn_started_at_sec,
                "completedAt": None,
                "durationMs": None,
            },
        })

        # tasks/regular.rs consumes startup prewarm after TurnStarted, before
        # UserPromptSubmit and any model generation. A slow peer cannot hide
        # the turn from the client while its prefix is in flight.
        if not is_review_task:
            startup = thread_runtime.startup_prewarm
            pending_prewarm = startup is not None and not startup.done()
            try:
                await model_resources.bind_transport(thread_runtime)
            except asyncio.CancelledError:
                interrupted_prewarm = pending_prewarm and active_turn.interrupt_requested
                raise
        if review_user_item is not None:
            await _emit_item_started(review_user_item)
            await _emit_item_completed(review_user_item)
        elif initial_user_item is not None and not (
            context_builder.history_length and (prompt.strip() or attachments or selected_skills)
        ):
            # On a continuation the SDK may compact the previous window
            # before it claims this turn's already durable input.
            await _publish_user_item(initial_user_item)
            initial_user_item = None

        turn_base_metadata: dict[str, Any] = {"report_turn_admission": _report_turn_admission}
        if is_goal_continuation:
            turn_base_metadata["_goal_continuation"] = goal_continuation_id
        if raw_client_msg_id:
            turn_base_metadata["client_user_message_id"] = raw_client_msg_id
        source_metadata = thread_turn_responses_metadata(
            record, thread_runtime.history_initialization, turn_id, turn_started_at_ms)
        source_metadata["request_kind"] = "turn"
        source_metadata["workspaces"] = run_context.responses_workspaces
        source_metadata.update(responses_review_metadata(model_execution.model_info, model_execution.responses_auto_review_enabled))
        turn_base_metadata["_source_responses_metadata"] = source_metadata
        update_responses_client_metadata(turn_base_metadata, raw_responses_meta,
                                         params.get("responsesapiClientMetadataPatch"))
        from backend.llm.command_auth import _AUTH_RECOVERY_LISTENER

        def _on_transport_auth_recovery(phase: str, provider: str, message: str):
            return _notify_auth_recovery(phase, provider, message)

        auth_recovery_token = _AUTH_RECOVERY_LISTENER.set(_on_transport_auth_recovery)
        if not is_review_task and (bool(params.get("reviewMode")) or str(params.get("reviewLabel") or "").strip()):
            init_review_label = str(params.get("reviewLabel") or "Code review").strip()
            entered_review_label = init_review_label
            await _emit_structured_extra_item(
                build_v2_entered_review_mode_item(f"review_enter_{turn_id}", init_review_label),
                phase_event="item.completed",
                safe=True,
            )

        while True:
            query_kwargs: dict[str, Any] = {
                "run_context": run_context,
                "emit_event": _on_runtime_emit,
            }
            if current_attachments:
                query_kwargs["attachments"] = current_attachments
            iter_metadata = dict(turn_base_metadata)
            if current_selected_skills:
                iter_metadata["selected_skills"] = current_selected_skills
            if iter_metadata:
                query_kwargs["metadata"] = iter_metadata
            # Keep the outer iterator owned until the shielded turn finalizer
            # closes it before SDK resource cleanup can touch its inner stream.
            sdk_query_iterator = sdk_session.query(current_prompt, **query_kwargs)
            async for event in sdk_query_iterator:
                etype = event.type
                data = event.data or {}
                if review_events is not None:
                    suppressed, previous = review_events.consume(etype, data)
                    if previous is not None:
                        await _handle_runtime_item_event("item.completed", {"item": previous})
                    if suppressed:
                        continue
                if run_context is not None and run_context.goal_accounting is not None:
                    if etype == "item.completed" and isinstance(data.get("item"), Mapping):
                        run_context.goal_accounting.record_item(data["item"])
                    elif etype in {"agent_message.delta", "text_chunk"} and str(data.get("delta") or data.get("content") or "").strip():
                        run_context.goal_accounting.record_activity()
                    elif etype == "tool_call":
                        run_context.goal_accounting.record_activity()
                item_id = str(data.get("item_id") or data.get("tool_call_id") or data.get("id") or f"msg_{turn_id}")
                live_rt = getattr(thread_runtime, "realtime_runtime", None)
                if live_rt is not None and getattr(live_rt, "active", False) and etype in {"agent_message.delta", "agent.progress", "item.completed", "done"}:
                    try:
                        await live_rt.observe_backend_event(
                            etype,
                            {**data, "turn_id": turn_id, "run_id": turn_id, "assistant_message_id": assistant_msg_id},
                        )
                    except Exception:
                        pass

                if etype in {"approval_request", "request_user_input", "ask_user"}:
                    _record_approval_spec(etype, data, fallback_item_id=item_id)

                if etype in {"agent_message.started", "item.started", "item.completed"}:
                    await _handle_runtime_item_event(etype, data)
                elif etype == "context_compacted":
                    cid = str(data.get("compaction_item_id") or f"compact_{uuid.uuid4().hex[:8]}")
                    src = str(data.get("source") or "automatic")
                    await _handle_runtime_item_event(
                        "item.completed",
                        {"item": {"id": cid, "type": "context_compaction", "source": src}},
                    )
                elif etype in {"agent_message.delta", "text_chunk"}:
                    delta = str(data.get("delta") if data.get("delta") is not None else (data.get("content") or ""))
                    if delta:
                        await _close_active_reasoning()
                        if is_plan_collaboration_mode:
                            parser = plan_parsers_by_msg_id.setdefault(item_id, ProposedPlanStreamParser())
                            await _emit_plan_stream_events(item_id, parser.feed(delta), record_final=True)
                        else:
                            if item_id not in started_messages:
                                started_messages.add(item_id)
                                await _emit_item_started({"id": item_id, "type": "agentMessage", "text": ""})
                            message_text_by_id.setdefault(item_id, []).append(delta)
                            meta = pending_agent_message_meta.get(item_id, {})
                            if _agent_message_source(meta) in {"model_final", "reply", "partial"}:
                                final_chunks.append(delta)
                            await _notify_turn("item/agentMessage/delta", {
                                "threadId": thread_id,
                                "turnId": turn_id,
                                "itemId": item_id,
                                "delta": delta,
                            })
                elif etype in {"thinking", "thinking_delta"}:
                    visibility = str(data.get("visibility") or "").strip().lower()
                    delta = str(data.get("content") if data.get("content") is not None else (data.get("delta") or ""))
                    if delta and visibility not in {"hidden", "internal", "redacted", "debug"}:
                        raw_content_idx = data.get("content_index", data.get("contentIndex", 0))
                        content_index = raw_content_idx if raw_content_idx is not None else 0
                        provider_rsn_type = str(data.get("provider_reasoning_type") or "").strip().lower()
                        is_summary_delta = (
                            provider_rsn_type == "reasoning_summary_text"
                            or str(data.get("kind") or "").strip().lower() == "reasoning_summary"
                        )
                        # Match the SDK and original desktop part-index
                        # contract before a delta creates or mutates an item.
                        if isinstance(content_index, bool) or not isinstance(content_index, int) or not 0 <= content_index <= 9_007_199_254_740_991:
                            continue
                        if is_summary_delta:
                            # Provider summaries retain their native part index
                            # in the shared SDK content_index field.
                            raw_sum_idx = data.get("summary_index", data.get("summaryIndex", content_index))
                            summary_index = raw_sum_idx if raw_sum_idx is not None else content_index
                            if isinstance(summary_index, bool) or not isinstance(summary_index, int) or not 0 <= summary_index <= 9_007_199_254_740_991:
                                continue
                        reasoning_chunks.append(delta)
                        explicit_rsn_id = str(data.get("item_id") or data.get("id") or "").strip()
                        if active_reasoning_item_id is None or (
                            explicit_rsn_id
                            and explicit_rsn_id != active_reasoning_item_id
                            and not explicit_rsn_id.startswith("msg_")
                        ):
                            if active_reasoning_item_id is not None:
                                await _close_active_reasoning()
                            reasoning_item_counter += 1
                            active_reasoning_item_id = (
                                explicit_rsn_id
                                if explicit_rsn_id and not explicit_rsn_id.startswith("msg_")
                                else f"rsn_{turn_id}_{reasoning_item_counter}"
                            )
                            active_reasoning_chunks = []
                            active_reasoning_summaries = []
                            await _emit_item_started({
                                "id": active_reasoning_item_id,
                                "type": "reasoning",
                                "summary": [],
                                "content": [],
                            })
                        if is_summary_delta:
                            while len(active_reasoning_summaries) <= summary_index:
                                part_idx = len(active_reasoning_summaries)
                                active_reasoning_summaries.append("")
                                await _notify_turn("item/reasoning/summaryPartAdded", {
                                    "threadId": thread_id,
                                    "turnId": turn_id,
                                    "itemId": active_reasoning_item_id,
                                    "summaryIndex": part_idx,
                                })
                            active_reasoning_summaries[summary_index] += delta
                            await _notify_turn("item/reasoning/summaryTextDelta", {
                                "threadId": thread_id,
                                "turnId": turn_id,
                                "itemId": active_reasoning_item_id,
                                "delta": delta,
                                "summaryIndex": summary_index,
                            })
                        else:
                            while len(active_reasoning_chunks) <= content_index:
                                active_reasoning_chunks.append("")
                            active_reasoning_chunks[content_index] += delta
                            await _notify_turn("item/reasoning/textDelta", {
                                "threadId": thread_id,
                                "turnId": turn_id,
                                "itemId": active_reasoning_item_id,
                                "delta": delta,
                                "contentIndex": content_index,
                            })
                elif etype == "tool_call" or (
                    etype == "approval_request" and data.get("tool_name") == "apply_patch"
                ):
                    # Codex core/src/tools/handlers/apply_patch.rs:604 begins the prepared
                    # patch before review. The approval event already has its frozen args.
                    await _close_active_reasoning()
                    call_id = str(data.get("id") or data.get("tool_call_id") or item_id)
                    tname = str(data.get("name") or data.get("tool_name") or "run_command")
                    if etype == "approval_request" and active_tool_items.get(call_id, {}).get("hidden"):
                        continue
                    targs = dict(data.get("args") if isinstance(data.get("args"), dict) else (data.get("arguments") or {}))
                    tool_visibility = str(data.get("visibility") or "").strip().lower()
                    tool_private_only = data.get("private_model_only") is True
                    tool_hidden = _is_hidden_visibility(data)
                    merged_command_id = ""
                    command_interaction = tname == "write_stdin"
                    command_source = "unifiedExecStartup" if tname == "exec_command" and model_execution.config.feature_flags.enabled("unified_exec", True) else "agent"
                    if command_interaction or tname == "monitor":
                        requested_process_id = targs.get("session_id") if command_interaction else targs.get("command_id")
                        candidate_cmd_id = service.resolve_command_execution_id(thread_id, requested_process_id)
                        tracked_entry = (
                            service.get_tracked_command_execution(thread_id, candidate_cmd_id)
                            if candidate_cmd_id else None
                        )
                        if tracked_entry is not None:
                            merged_command_id = candidate_cmd_id
                    prior_entry = active_tool_items.get(call_id) or {}
                    interaction_already_sent = bool(prior_entry.get("interaction_notified"))
                    cmd_actions = _extract_command_actions(data)
                    if cmd_actions is None:
                        cmd_actions = prior_entry.get("command_actions")
                    cmd_cwd = _extract_command_presentation_cwd(data) or str(prior_entry.get("cwd") or "")
                    if cmd_cwd and not targs.get("cwd"):
                        targs["cwd"] = cmd_cwd
                    dyn_ns, dyn_tool_name, is_dyn_tool = _resolve_dynamic_tool_identity(
                        tname,
                        event_data=data,
                        prior_entry=prior_entry,
                    )
                    tool_status = str(data.get("status") or "").strip().lower()
                    if tname == "exec_command" and tool_status in {"pending", "preview"}:
                        # Codex bespoke_event_handling.rs:760–768,1474–1514.
                        # An approval opens a planned Agent item, not a process.
                        # Provider previews do not even open that item. Only a
                        # subsequent command event belongs in durable history.
                        if (data.get("streaming_announcement") is False and not tool_hidden
                                and call_id not in item_started_at_ms):
                            await _emit_item_started(build_v2_tool_item(
                                call_id, tname, targs, status="inProgress", command_source="agent",
                                command_actions=cmd_actions, cwd=cmd_cwd or None, sender_thread_id=thread_id,
                            ))
                        continue
                    dynamic_call_is_executable = (
                        data.get("streaming_announcement") is False
                        or (
                            data.get("streaming_announcement") is not True
                            and tool_status not in {"pending", "preview"}
                        )
                    )
                    # In the desktop API ItemStarted is transient (rollout/src/policy.rs).
                    # Keep the last completed item and its identity visible until
                    # the new invocation finishes, even if it reuses a call ID.
                    if is_dyn_tool and dyn_tool_name and dynamic_call_is_executable and dynamic_result_format is None:
                        turn_dynamic_tool_calls[call_id] = {
                            "namespace": dyn_ns,
                            "tool": dyn_tool_name,
                        }
                    active_tool_items[call_id] = {
                        "id": call_id,
                        "name": tname,
                        "args": targs,
                        "output_chunks": list(prior_entry.get("output_chunks") or []),
                        "visibility": tool_visibility,
                        "private_model_only": tool_private_only,
                        "hidden": tool_hidden,
                        "merged_command_id": merged_command_id,
                        "command_interaction": command_interaction,
                        "command_source": command_source,
                        "interaction_notified": interaction_already_sent,
                        "command_actions": cmd_actions,
                        "cwd": cmd_cwd,
                        # Provider announcements/input previews are transcript-only.
                        # A Dynamic item starts only when the complete executable call
                        # reaches the bridge (the native Responses path dispatches from
                        # OutputItemDone, not OutputItemAdded/argument deltas).
                        "started_at_ms": (
                            prior_entry["started_at_ms"]
                            if prior_entry.get("started_at_ms") is not None
                            else (
                                int(time.time() * 1000)
                                if map_tool_name_to_v2_item_type(tname) != "dynamicToolCall"
                                or dynamic_call_is_executable
                                else None
                            )
                        ),
                        "dynamic_item_started": (
                            bool(prior_entry.get("dynamic_item_started"))
                            or (
                                map_tool_name_to_v2_item_type(tname) == "dynamicToolCall"
                                and dynamic_call_is_executable
                            )
                        ),
                        "dynamic_namespace": dyn_ns,
                        "dynamic_tool": dyn_tool_name,
                        "is_dynamic_tool": is_dyn_tool,
                    }
                    # Pending announcements and input previews are not FileChange begins.
                    # Streamed changes have their own item/fileChange/patchUpdated channel.
                    if tname == "apply_patch" and data.get("status") == "pending":
                        continue
                    if tname in SOURCE_V1_COORDINATION_TOOLS or _v2_call(tname):
                        continue
                    native_web_begin = tname.lower() not in {"web__run", "web.run"} or (
                        data.get("status") != "pending" and call_id not in item_started_at_ms)
                    dynamic_item_begin = (
                        map_tool_name_to_v2_item_type(tname) == "dynamicToolCall"
                        and dynamic_call_is_executable
                        and not prior_entry.get("dynamic_item_started")
                    )
                    should_emit_item_started = (
                        dynamic_item_begin
                        if map_tool_name_to_v2_item_type(tname) == "dynamicToolCall"
                        else native_web_begin
                    )
                    if not merged_command_id and not command_interaction and not tool_hidden and map_tool_name_to_v2_item_type(tname) != "imageView" and should_emit_item_started:
                        in_progress_record: dict[str, Any] = {
                            "id": call_id,
                            "name": tname,
                            "args": copy.deepcopy(targs),
                            "status": "in_progress",
                            "summary": "",
                            "isError": False,
                        }
                        if map_tool_name_to_v2_item_type(tname) == "commandExecution":
                            in_progress_record["commandSource"] = command_source
                        if is_dyn_tool and dyn_tool_name:
                            in_progress_record["dynamicTool"] = dyn_tool_name
                            in_progress_record["dynamicNamespace"] = dyn_ns
                        if cmd_actions:
                            in_progress_record["commandActions"] = copy.deepcopy(cmd_actions)
                        if cmd_cwd:
                            in_progress_record["cwd"] = cmd_cwd
                        if tool_visibility:
                            in_progress_record["visibility"] = tool_visibility
                        if tool_private_only:
                            in_progress_record["private_model_only"] = True
                        prepared_dynamic_start = None
                        if dynamic_item_begin:
                            prepared_dynamic_start = _prepare_item_started(
                                build_v2_tool_item(
                                    call_id, tname, targs, status="inProgress",
                                    dynamic_namespace=dyn_ns, dynamic_tool_name=dyn_tool_name,
                                )
                            )
                            in_progress_record["startedAtMs"] = prepared_dynamic_start["startedAtMs"]
                        if is_dyn_tool and dynamic_result_format is not None and prepared_dynamic_start is not None:
                            active_turn.live_tool_items[call_id] = prepared_dynamic_start
                        else:
                            _record_turn_tool_call(in_progress_record)
                        await _persist_turn_progress("in_progress")
                        if prepared_dynamic_start is not None:
                            await _emit_item_started(prepared_dynamic_start, prepared_timing=True)
                        elif tname not in {"apply_patch", "exec_command"} or call_id not in item_started_at_ms:
                            await _emit_item_started(
                                build_v2_tool_item(
                                    call_id,
                                    tname,
                                    targs,
                                    status="inProgress",
                                    command_source=command_source,
                                    command_actions=cmd_actions,
                                    cwd=cmd_cwd or None,
                                    sender_thread_id=thread_id,
                                    dynamic_namespace=dyn_ns if is_dyn_tool else None,
                                    dynamic_tool_name=dyn_tool_name if is_dyn_tool else None,
                                )
                            )
                elif etype == "tool_output_delta":
                    call_id = str(data.get("id") or data.get("tool_call_id") or item_id)
                    delta = str(data.get("output") if data.get("output") is not None else (data.get("delta") or ""))
                    prior = active_tool_items.get(call_id) or {}
                    if call_id in active_tool_items and delta:
                        active_tool_items[call_id]["output_chunks"].append(delta)
                    tool_hidden = bool(prior.get("hidden")) or _is_hidden_visibility(data)
                    if not tool_hidden and not prior.get("merged_command_id") and not prior.get("command_interaction"):
                        delta_tool_name = str(prior.get("name") or data.get("tool_name") or data.get("name") or "run_command")
                        delta_item_type = map_tool_name_to_v2_item_type(delta_tool_name)
                        if delta_item_type == "commandExecution":
                            await _notify_turn("item/commandExecution/outputDelta", {
                                "threadId": thread_id,
                                "turnId": turn_id,
                                "itemId": call_id,
                                "delta": delta,
                            })
                        elif delta_item_type == "fileChange":
                            patch_changes: list[dict[str, Any]] = []
                            if isinstance(data.get("changes"), list) and data["changes"]:
                                patch_changes = copy.deepcopy(data["changes"])
                            elif isinstance(data.get("diff"), Mapping):
                                patch_changes = _structured_diff_to_v2_changes(data.get("diff"))
                            elif delta:
                                patch_changes = _patch_text_to_v2_changes(delta)
                            if patch_changes:
                                await _notify_turn("item/fileChange/patchUpdated", {
                                    "threadId": thread_id,
                                    "turnId": turn_id,
                                    "itemId": call_id,
                                    "changes": patch_changes,
                                })
                elif etype == "patch_apply_updated":
                    await _notify_patch_apply_updated(data, fallback_item_id=item_id)
                elif etype == "private_session_event":
                    await _notify_private_session_event(data)
                elif etype == "tool_result":
                    call_id = str(data.get("id") or data.get("tool_call_id") or item_id)
                    prior = active_tool_items.pop(call_id, None) or {}
                    tname = str(prior.get("name") or data.get("tool_name") or data.get("name") or "run_command")
                    # The SDK cancels abandoned previews for Chat. Until OutputItemDone
                    # dispatches the call, the Rust dynamic handler has no item to finish.
                    if (
                        data.get("status") == "cancelled"
                        and prior.get("dynamic_item_started") is False
                        and map_tool_name_to_v2_item_type(tname) == "dynamicToolCall"
                    ):
                        continue
                    targs = dict(prior.get("args") if isinstance(prior.get("args"), dict) else (data.get("args") if isinstance(data.get("args"), dict) else {}))
                    merged_command_id = str(prior.get("merged_command_id") or "").strip()
                    if merged_command_id or prior.get("command_interaction"):
                        tracked_entry = service.get_tracked_command_execution(thread_id, merged_command_id) if merged_command_id else None
                        accepted = str(data.get("command_id") or "").strip() == merged_command_id and bool(merged_command_id)
                        sends_interaction = (
                            tname == "write_stdin" and (bool(targs.get("chars")) or str(data.get("process_status") or "").lower() == "running")
                            or tname == "monitor" and str(targs.get("action") or "").lower() == "write_stdin"
                        )
                        if tracked_entry is not None and accepted and sends_interaction and not prior.get("interaction_notified"):
                            await _notify_turn(
                                "item/commandExecution/terminalInteraction",
                                {
                                    "threadId": thread_id,
                                    "turnId": turn_id,
                                    "itemId": tracked_entry["item_id"],
                                    "processId": tracked_entry["process_id"],
                                    "stdin": str(targs.get("chars") or ""),
                                },
                            )
                        if merged_command_id:
                            await service.sync_tracked_command_execution(
                                merged_command_id,
                                thread_id=thread_id,
                                tool_result_data=data,
                                trigger_session=session,
                            )
                        continue
                    raw_summary = data.get("summary")
                    raw_content = data.get("content")
                    raw_output = data.get("output")
                    streamed = "".join(prior.get("output_chunks") or [])
                    if raw_summary is not None and str(raw_summary):
                        output_text = str(raw_summary)
                    elif raw_content is not None and str(raw_content):
                        output_text = str(raw_content)
                    elif raw_output is not None and str(raw_output):
                        output_text = str(raw_output)
                    else:
                        output_text = streamed
                    is_error = (
                        bool(data.get("is_error"))
                        or str(data.get("status") or "").strip().lower() in {"failed", "error", "timeout", "cancelled"}
                    )
                    exit_code = data.get("exit_code", data.get("exitCode"))
                    command_id = str(
                        data.get("command_id")
                        or data.get("process_id")
                        or data.get("processId")
                        or ""
                    ).strip() or None
                    process_status = str(data.get("process_status") or "").strip().lower()
                    public_process_id = service.command_execution_process_id(command_id, thread_id=thread_id) if command_id else None
                    tool_visibility, tool_private_only, tool_hidden = _resolve_tool_result_visibility(prior, data)
                    v2_item_type = map_tool_name_to_v2_item_type(tname)
                    if _v2_call(tname) and not prior.get("collaboration"):
                        # V2 actions resolve to subAgentActivity, except wait.
                        # list_agents and rejected calls produce no visible item.
                        continue
                    if tname in SOURCE_V1_COORDINATION_TOOLS and not prior.get("collaboration"):
                        # Validation and lookup failures do not create a child activity.
                        if is_error or tool_hidden:
                            continue
                    if v2_item_type == "commandExecution":
                        bg_mgr = getattr(service, "_background_manager", None)
                        live_cmd = (
                            bg_mgr.get_status(command_id, conversation_id=thread_id)
                            if command_id and bg_mgr is not None and callable(getattr(bg_mgr, "get_status", None))
                            else None
                        )
                        if live_cmd is not None and not str(targs.get("cwd") or targs.get("workdir") or "").strip():
                            live_cwd = str(getattr(live_cmd, "cwd", "") or "").strip()
                            if live_cwd:
                                targs["cwd"] = live_cwd
                        if command_id and process_status == "running":
                            bg_cmd_actions = _extract_command_actions(data)
                            if bg_cmd_actions is None:
                                bg_cmd_actions = prior.get("command_actions")
                            bg_cmd_cwd = _extract_command_presentation_cwd(data) or str(prior.get("cwd") or "")
                            if bg_cmd_cwd and not targs.get("cwd"):
                                targs["cwd"] = bg_cmd_cwd
                            live_output = str(
                                data.get("stdout_preview")
                                if data.get("stdout_preview") is not None
                                else streamed
                            )
                            call_record: dict[str, Any] = {
                                "id": call_id,
                                "name": tname,
                                "args": targs,
                                "status": "inProgress",
                                "processId": public_process_id,
                                "commandSource": prior.get("command_source"),
                                "summary": live_output,
                                "isError": False,
                                "startedAtMs": prior.get("started_at_ms") or item_started_at_ms.get(call_id),
                            }
                            if bg_cmd_actions:
                                call_record["commandActions"] = copy.deepcopy(bg_cmd_actions)
                            if bg_cmd_cwd:
                                call_record["cwd"] = bg_cmd_cwd
                            if tool_visibility:
                                call_record["visibility"] = tool_visibility
                            if tool_private_only:
                                call_record["private_model_only"] = True
                            _record_turn_tool_call(call_record)
                            register_fn = getattr(service, "register_command_execution", None)
                            if callable(register_fn):
                                register_fn(
                                    command_id=command_id,
                                    thread_id=thread_id,
                                    turn_id=turn_id,
                                    assistant_msg_id=assistant_msg_id,
                                    item_id=call_id,
                                    tool_name=tname,
                                    args=targs,
                                    call_record=call_record,
                                    last_output=live_output,
                                    trigger_session=session,
                                )
                            await _persist_turn_progress("in_progress")
                            if not tool_hidden:
                                await _emit_item_started(
                                    build_v2_tool_item(
                                        call_id,
                                        tname,
                                        targs,
                                        status="inProgress",
                                        output=live_output,
                                        is_error=False,
                                        process_id=public_process_id,
                                        command_source=prior.get("command_source"),
                                        command_actions=bg_cmd_actions,
                                        cwd=bg_cmd_cwd or None,
                                        sender_thread_id=thread_id,
                                    )
                                )
                            if live_cmd is not None and str(getattr(live_cmd, "status", "") or "").strip().lower() != "running":
                                finalize_fn = getattr(service, "finalize_command_execution", None)
                                if callable(finalize_fn):
                                    await finalize_fn(command_id, live_cmd, trigger_session=session)
                            await bg_mgr.release_initial_result(command_id, conversation_id=thread_id)
                            continue
                        cmd_failed = (
                            is_error
                            or process_status in {"failed", "cancelled", "timeout"}
                            or (isinstance(exit_code, int) and exit_code != 0)
                        )
                        is_error = cmd_failed
                        item_status = "failed" if cmd_failed else "completed"
                        if command_id and data.get("stdout_preview") is not None:
                            output_text = str(data.get("stdout_preview") or "")
                    else:
                        item_status = "failed" if is_error else "completed"
                    result_cmd_actions = _extract_command_actions(data)
                    if result_cmd_actions is None:
                        result_cmd_actions = prior.get("command_actions")
                    result_cmd_cwd = _extract_command_presentation_cwd(data) or str(prior.get("cwd") or "")
                    if result_cmd_cwd and not targs.get("cwd"):
                        targs["cwd"] = result_cmd_cwd
                    if v2_item_type == "fileChange" and isinstance(data.get("diff"), Mapping):
                        resolved_changes = _structured_diff_to_v2_changes(data.get("diff"))
                        if resolved_changes:
                            targs["changes"] = resolved_changes
                    raw_mcp_result = data.get("mcp_result") if isinstance(data.get("mcp_result"), Mapping) else (
                        data.get("mcpResult") if isinstance(data.get("mcpResult"), Mapping) else None
                    )
                    raw_mcp_source = data.get("mcp_source") if isinstance(data.get("mcp_source"), Mapping) else (
                        data.get("mcpSource") if isinstance(data.get("mcpSource"), Mapping) else None
                    )
                    raw_mcp_app = data.get("mcp_app") if isinstance(data.get("mcp_app"), Mapping) else (
                        data.get("mcpApp") if isinstance(data.get("mcpApp"), Mapping) else None
                    )
                    raw_mcp_app_ui = data.get("mcp_app_ui") if isinstance(data.get("mcp_app_ui"), Mapping) else (
                        data.get("mcpAppUi") if isinstance(data.get("mcpAppUi"), Mapping) else None
                    )
                    raw_mcp_app_resource_uri = (
                        str(data.get("mcp_app_resource_uri") or data.get("mcpAppResourceUri") or "").strip() or None
                    )
                    raw_image_generation = (
                        data.get("image_generation")
                        if isinstance(data.get("image_generation"), Mapping)
                        else (data.get("imageGeneration") if isinstance(data.get("imageGeneration"), Mapping) else None)
                    )
                    raw_web_search = data.get("native_web_search") if isinstance(data.get("native_web_search"), Mapping) else None
                    raw_dynamic_content_items = (
                        data.get("dynamic_content_items")
                        if isinstance(data.get("dynamic_content_items"), list)
                        else (
                            data.get("contentItems")
                            if isinstance(data.get("contentItems"), list)
                            else (data.get("content_items") if isinstance(data.get("content_items"), list) else None)
                        )
                    )
                    res_dyn_ns, res_dyn_tool, res_is_dyn = _resolve_dynamic_tool_identity(
                        tname,
                        event_data=data,
                        prior_entry=prior,
                    )
                    is_image_view = v2_item_type == "imageView"
                    if is_image_view and not is_error:
                        resolved_path = _extract_image_view_path(targs, data, output_text)
                        if resolved_path:
                            targs["path"] = resolved_path
                    # Record durable tool completion AND persist write-ahead BEFORE awaiting
                    # client notifications so cancellation or crash after item/completed cannot
                    # drop completed tool history or context snapshot.
                    call_record = {
                        "id": call_id,
                        "name": tname,
                        "args": targs,
                        "status": item_status,
                        "summary": output_text,
                        "isError": is_error,
                    }
                    if res_is_dyn and res_dyn_tool:
                        call_record["dynamicTool"] = res_dyn_tool
                        call_record["dynamicNamespace"] = res_dyn_ns
                        if dynamic_result_format is not None:
                            call_record["supportedResultFormat"] = dynamic_result_format
                        dyn_meta: dict[str, Any] = {
                            "namespace": res_dyn_ns,
                            "tool": res_dyn_tool,
                        }
                        if raw_dynamic_content_items is not None:
                            dyn_meta["contentItems"] = _normalize_dynamic_content_items(raw_dynamic_content_items)
                        turn_dynamic_tool_calls[call_id] = dyn_meta
                    if v2_item_type == "fileChange" and isinstance(data.get("diff"), Mapping):
                        call_record["diff"] = copy.deepcopy(dict(data["diff"]))
                    if result_cmd_actions:
                        call_record["commandActions"] = copy.deepcopy(result_cmd_actions)
                    if result_cmd_cwd:
                        call_record["cwd"] = result_cmd_cwd
                    if raw_mcp_result is not None:
                        call_record["mcpResult"] = copy.deepcopy(dict(raw_mcp_result))
                    if raw_mcp_source is not None:
                        call_record["mcpSource"] = copy.deepcopy(dict(raw_mcp_source))
                    if raw_mcp_app is not None:
                        call_record["mcpApp"] = copy.deepcopy(dict(raw_mcp_app))
                    if raw_mcp_app_ui is not None:
                        call_record["mcpAppUi"] = copy.deepcopy(dict(raw_mcp_app_ui))
                    if raw_mcp_app_resource_uri is not None:
                        call_record["mcpAppResourceUri"] = raw_mcp_app_resource_uri
                    if raw_image_generation is not None:
                        call_record["imageGeneration"] = copy.deepcopy(dict(raw_image_generation))
                    if raw_web_search is not None:
                        call_record["webSearch"] = copy.deepcopy(dict(raw_web_search))
                    if raw_dynamic_content_items is not None:
                        call_record["contentItems"] = _normalize_dynamic_content_items(raw_dynamic_content_items)
                    if command_id:
                        call_record["processId"] = public_process_id
                    if v2_item_type == "commandExecution":
                        call_record["commandSource"] = prior.get("command_source")
                    if tool_visibility:
                        call_record["visibility"] = tool_visibility
                    if tool_private_only:
                        call_record["private_model_only"] = True
                    if isinstance(exit_code, int):
                        call_record["exitCode"] = exit_code
                    if data.get("external_context") is True or data.get("externalContext") is True:
                        call_record["external_context"] = True
                    prepared_tool_completion = None
                    if (tname in SOURCE_V1_COORDINATION_TOOLS or prior.get("collaboration")) and not tool_hidden:
                        if _v2_call(tname) and call_id in item_started_at_ms:
                            # A v2 wait is committed after the activity that woke
                            # it. Preserve the live start time at its history slot.
                            item_started_at_ms[call_id] = item_started_at_ms.pop(call_id)
                        metadata = prior.get("collaboration") or {"senderThreadId": thread_id}
                        if call_id not in item_started_at_ms:
                            await _emit_item_started(build_v2_tool_item(
                                call_id, tname, targs, sender_thread_id=thread_id, collaboration=metadata,
                            ))
                        call_record.update(metadata)
                        prepared_tool_completion = _prepare_item_completed(build_v2_tool_item(
                            call_id, tname, targs, status=item_status, output=output_text, is_error=is_error,
                            sender_thread_id=thread_id, collaboration=metadata,
                        ))
                        for timing_key in ("startedAtMs", "completedAtMs"):
                            call_record[timing_key] = prepared_tool_completion[timing_key]
                    if v2_item_type == "dynamicToolCall" and not tool_hidden:
                        tool_started_ms = prior.get("started_at_ms")
                        if tool_started_ms is None:
                            tool_started_ms = item_started_at_ms.get(call_id)
                        # Retain the existing wall-duration measurement/source. The SDK
                        # handler duration is a separate measurement, outside this port.
                        tool_duration_ms = (
                            max(0, int(time.time() * 1000) - int(tool_started_ms))
                            if isinstance(tool_started_ms, (int, float))
                            else None
                        )
                        prepared_tool_completion = _prepare_item_completed(
                            build_v2_tool_item(
                                call_id, tname, targs, status=item_status, output=output_text,
                                is_error=is_error, duration_ms=tool_duration_ms,
                                dynamic_content_items=raw_dynamic_content_items,
                                dynamic_namespace=res_dyn_ns, dynamic_tool_name=res_dyn_tool,
                                dynamic_result_format=call_record.get("supportedResultFormat"),
                            )
                        )
                        for timing_key in ("startedAtMs", "completedAtMs", "durationMs"):
                            call_record[timing_key] = prepared_tool_completion[timing_key]
                        _retain_tool_history_times(call_record)
                    _record_turn_tool_call(call_record)
                    immediate_pollution = pollution_sources_from_tool_calls([call_record])
                    if immediate_pollution:
                        await _persist_memory_pollution(immediate_pollution)
                    await _persist_turn_progress("in_progress")
                    if prepared_tool_completion is not None:
                        await _emit_item_completed(prepared_tool_completion, prepared_timing=True)
                    elif not tool_hidden:
                        tool_started_ms = prior.get("started_at_ms") or item_started_at_ms.get(call_id)
                        tool_duration_ms = (
                            max(0, int(time.time() * 1000) - int(tool_started_ms))
                            if isinstance(tool_started_ms, (int, float))
                            else None
                        )
                        raw_web_results = data.get("results") if isinstance(data.get("results"), list) else None
                        if is_image_view:
                            started_item = build_v2_tool_item(
                                call_id,
                                tname,
                                targs,
                                status="inProgress",
                                is_error=is_error,
                                sender_thread_id=thread_id,
                            )
                            await _emit_item_started(started_item)
                        await _emit_item_completed(
                            build_v2_tool_item(
                                call_id,
                                tname,
                                targs,
                                status=item_status,
                                output=output_text,
                                is_error=is_error,
                                exit_code=exit_code if isinstance(exit_code, int) else None,
                                process_id=public_process_id,
                                command_source=prior.get("command_source"),
                                command_actions=result_cmd_actions,
                                cwd=result_cmd_cwd or None,
                                duration_ms=tool_duration_ms,
                                sender_thread_id=thread_id,
                                web_search_results=raw_web_results,
                                web_search=raw_web_search,
                                mcp_result=raw_mcp_result,
                                mcp_source=raw_mcp_source,
                                mcp_app=raw_mcp_app,
                                mcp_app_ui=raw_mcp_app_ui,
                                mcp_app_resource_uri=raw_mcp_app_resource_uri,
                                image_generation=raw_image_generation,
                                dynamic_content_items=raw_dynamic_content_items,
                                dynamic_namespace=res_dyn_ns if res_is_dyn else None,
                                dynamic_tool_name=res_dyn_tool if res_is_dyn else None,
                            )
                        )
                    if v2_item_type == "commandExecution" and command_id:
                        release_result = getattr(service._background_manager, "release_initial_result", None)
                        if callable(release_result):
                            await release_result(command_id, conversation_id=thread_id)
                elif etype == "turn.diff.updated":
                    await _notify_turn_diff_updated(data)
                elif etype == "turn.plan.updated":
                    await _notify_turn_plan_updated(data)
                elif etype == "guardian_assessment":
                    await _notify_guardian_assessment(data)
                elif etype == "guardian_warning":
                    await _notify_guardian_warning(data)
                elif etype == "network_approval_resolved":
                    await _handle_network_approval_resolved(data)
                elif etype == "elicitation_abandoned":
                    await _handle_elicitation_abandoned(data)
                elif etype == "approval.cancelled":
                    for cancelled_id in data.get("request_ids") or ():
                        if str(cancelled_id) in active_turn.pending_network_approvals:
                            await _handle_network_approval_resolved({"approval_id": str(cancelled_id)})
                elif etype in {"hook.started", "hook.completed"}:
                    await _notify_hook_lifecycle(etype, data)
                elif etype in {"auth_recovery.started", "auth_recovery.completed"}:
                    await _notify_auth_recovery(
                        "started" if etype == "auth_recovery.started" else "completed",
                        str(data.get("provider") or "provider"),
                        str(data.get("message") or ""),
                    )
                elif etype in {"model.rerouted", "model_rerouted"}:
                    await _notify_model_rerouted(
                        str(data.get("fromModel") or data.get("from_model") or ""),
                        str(data.get("toModel") or data.get("to_model") or ""),
                        str(data.get("reason") or "highRiskCyberActivity"),
                    )
                elif etype in {"environment.connected", "environment.disconnected"}:
                    await _notify_environment_connection(
                        str(data.get("environmentId") or data.get("environment_id") or ""),
                        connected=(etype == "environment.connected"),
                    )
                elif etype in {"hook_prompt", "hook.prompt"}:
                    hp_id = str(data.get("id") or f"hook_prompt_{uuid.uuid4().hex[:10]}")
                    await _emit_structured_extra_item(
                        build_v2_hook_prompt_item(hp_id, data.get("fragments") if isinstance(data.get("fragments"), list) else ()),
                        phase_event="item.completed",
                        safe=True,
                    )
                elif etype in {"subagent_activity", "subagent.activity"}:
                    sa_id = str(data.get("id") or data.get("event_id") or f"subagent_act_{uuid.uuid4().hex[:10]}")
                    await _emit_structured_extra_item(
                        build_v2_subagent_activity_item(
                            sa_id,
                            str(data.get("kind") or "started"),
                            str(data.get("agentThreadId") or data.get("agent_thread_id") or ""),
                            str(data.get("agentPath") or data.get("agent_path") or ""),
                            model=data.get("model"),
                            reasoning_effort=data.get("reasoningEffort") or data.get("reasoning_effort"),
                        ),
                        phase_event="item.completed",
                        safe=True,
                    )
                elif etype in {"entered_review_mode", "exited_review_mode"}:
                    await _handle_runtime_item_event(
                        "item.completed",
                        {
                            "item": {
                                "id": str(data.get("id") or f"{etype}_{uuid.uuid4().hex[:10]}"),
                                "type": etype,
                                "review": str(data.get("review") or ""),
                            }
                        },
                    )
                elif etype == "goal.updated":
                    raw_goal = data.get("goal")
                    if isinstance(raw_goal, Mapping):
                        target_tid = str(data.get("conversation_id") or thread_id).strip() or thread_id
                        src = str(data.get("source") or "").strip()
                        await _notify_goal_updated(
                            raw_goal,
                            target_thread_id=target_tid,
                            force=(src in {"create_goal", "update_goal"}),
                        )
                elif etype == "context_usage":
                    live_cb_for_window = getattr(sdk_session, "context_builder", None) if sdk_session is not None else context_builder
                    raw_step_usage = getattr(live_cb_for_window, "_last_request_usage", None)
                    if not isinstance(raw_step_usage, Mapping):
                        used_tokens = int(data.get("used") or 0)
                        raw_step_usage = {"total_tokens": used_tokens} if used_tokens > 0 else None
                    if isinstance(raw_step_usage, Mapping):
                        step_breakdown = _build_token_usage_breakdown(raw_step_usage)
                        thread_total_usage = _accumulate_token_usage(thread_total_usage, step_breakdown)
                        turn_step_usage_emitted = True
                        model_ctx_window: int | None = None
                        raw_limit = data.get("limit")
                        if isinstance(raw_limit, (int, float)) and int(raw_limit) > 0:
                            model_ctx_window = int(raw_limit)
                        else:
                            cw_cfg = getattr(live_cb_for_window, "context_window_config", None)
                            if cw_cfg is not None and getattr(cw_cfg, "model_context_window", None):
                                model_ctx_window = int(cw_cfg.model_context_window)
                            elif getattr(live_cb_for_window, "token_budget", None) is not None and getattr(live_cb_for_window.token_budget, "total", None):
                                model_ctx_window = int(live_cb_for_window.token_budget.total)
                            elif getattr(model_execution, "model_info", None) is not None and getattr(model_execution.model_info, "context_window", None):
                                model_ctx_window = int(model_execution.model_info.context_window)
                        await _notify_turn("thread/tokenUsage/updated", {
                            "threadId": thread_id,
                            "turnId": turn_id,
                            "tokenUsage": {
                                "total": copy.deepcopy(thread_total_usage),
                                "last": step_breakdown,
                                "modelContextWindow": model_ctx_window,
                            },
                        })
                    snapshot = data.get("rate_limits")
                    if isinstance(snapshot, Mapping):
                        from backend.llm.rate_limits import rate_limit_snapshot_for_api
                        await _notify_turn("account/rateLimits/updated", {
                            "rateLimits": rate_limit_snapshot_for_api(dict(snapshot)),
                        })
                elif etype == "token_count":
                    from backend.llm.rate_limits import rate_limit_snapshot_for_api, token_usage_info_for_api
                    info, snapshot = data.get("info"), data.get("rate_limits")
                    turn_step_usage_emitted = True
                    if isinstance(info, Mapping):
                        latest_turn_count = copy.deepcopy(dict(info))
                        canonical_usage = token_usage_info_for_api(info)
                        thread_total_usage = copy.deepcopy(canonical_usage["total"])
                        await _notify_turn("thread/tokenUsage/updated", {
                            "threadId": thread_id, "turnId": turn_id,
                            "tokenUsage": canonical_usage,
                        })
                    if isinstance(snapshot, Mapping):
                        await _notify_turn("account/rateLimits/updated", {
                            "rateLimits": rate_limit_snapshot_for_api(dict(snapshot)),
                        })
                elif etype == "done":
                    done_status = str(data.get("status") or "").strip().lower()
                    done_reason = str(data.get("reason") or "").strip()
                    if done_status == "completed" and done_reason == "blocked":
                        # The hook owns the feedback. There was no additional
                        # sampling step for which to synthesize a token count.
                        continue
                    usage = data.get("usage")
                    last_breakdown = (
                        _build_token_usage_breakdown(usage)
                        if isinstance(usage, dict) and not turn_step_usage_emitted else None
                    )
                    # An aborted SDK run can report an empty usage summary even
                    # when the Responses stream never sent a terminal event.
                    if last_breakdown is not None and not (
                        active_turn.interrupt_requested
                        and getattr(llm_adapter, "responses_stream_transport", None)
                        and not any(last_breakdown.values())
                    ):
                        thread_total_usage = _accumulate_token_usage(thread_total_usage, last_breakdown)
                        model_ctx_window: int | None = None
                        live_cb_for_window = getattr(sdk_session, "context_builder", None) if sdk_session is not None else context_builder
                        cw_cfg = getattr(live_cb_for_window, "context_window_config", None)
                        if cw_cfg is not None and getattr(cw_cfg, "model_context_window", None):
                            model_ctx_window = int(cw_cfg.model_context_window)
                        elif getattr(live_cb_for_window, "token_budget", None) is not None and getattr(live_cb_for_window.token_budget, "total", None):
                            model_ctx_window = int(live_cb_for_window.token_budget.total)
                        elif getattr(model_execution, "model_info", None) is not None and getattr(model_execution.model_info, "context_window", None):
                            model_ctx_window = int(model_execution.model_info.context_window)
                        await _notify_turn("thread/tokenUsage/updated", {
                            "threadId": thread_id,
                            "turnId": turn_id,
                            "tokenUsage": {
                                "total": copy.deepcopy(thread_total_usage),
                                "last": last_breakdown,
                                "modelContextWindow": model_ctx_window,
                            },
                        })
                    if done_status == "cancelled":
                        status = "interrupted"
                        interruption_error = project_guardian_abort_error(data)
                    elif done_status == "failed":
                        status = "failed"
                        if error_payload is None:
                            from backend.conversations.public_projection import build_structured_turn_error

                            error_payload = recoverable_error_payload or build_structured_turn_error(
                                str(data.get("reason") or "Turn failed"),
                                error_type=str(data.get("error_type") or ""),
                                error_code=str(data.get("error_code") or ""),
                                status_code=data.get("status_code") if isinstance(data.get("status_code"), int) else None,
                                codex_error_info=data.get("codexErrorInfo") or data.get("codex_error_info"),
                            )
                    elif done_status == "partial" and recoverable_error_payload is not None:
                        # A retained partial reply after a provider error did
                        # not recover successfully. Preserve the existing v2
                        # failure projection and its original diagnostic.
                        status = "failed"
                        error_payload = error_payload or recoverable_error_payload
                    recoverable_error_payload = None
                elif etype == "system_notice" and data.get("level") == "warning":
                    message = data.get("message") or data.get("content")
                    if message:
                        await _notify_turn("warning", {"threadId": thread_id, "message": str(message)})
                elif etype == "error":
                    from backend.conversations.public_projection import build_structured_turn_error

                    event_error = build_structured_turn_error(
                        str(data.get("message") or data.get("error") or "Turn failed"),
                        error_type=str(data.get("error_type") or ""),
                        provider_error_type=str(data.get("provider_error_type") or ""),
                        error_code=str(data.get("error_code") or ""),
                        provider_error_code=str(data.get("provider_error_code") or ""),
                        status_code=data.get("status_code") if isinstance(data.get("status_code"), int) else None,
                        request_id=str(data.get("request_id") or ""),
                        cf_ray=str(data.get("cf_ray") or ""),
                        additional_details=str(data.get("additional_details") or ""),
                    )
                    # Source StreamError notifies the client without failing
                    # the turn. Keep its detail only if the SDK later seals
                    # this operation as failed; terminal errors remain final.
                    if bool(data.get("recoverable")):
                        recoverable_error_payload = event_error
                        if data.get("error_type") == "response_stream_disconnected":
                            started_messages.clear()
                            message_text_by_id.clear()
                    else:
                        status = "failed"
                        error_payload = event_error
                        # A Responses delta without OutputItemDone has no
                        # completed item to synthesize or carry into history.
                        if data.get("provider_error_type") in {"response_incomplete", "response_disconnected"}:
                            started_messages.clear()
                            message_text_by_id.clear()
                        # bespoke_event_handling.rs:1059–1083 publishes status
                        # before the terminal error, unlike a retryable stream error.
                        set_agent_status = getattr(service, "_set_thread_agent_status", None)
                        if callable(set_agent_status):
                            err_msg = (
                                str(event_error.get("message") or "").strip()
                                if isinstance(event_error, Mapping)
                                else str(event_error or "").strip()
                            )
                            set_agent_status(
                                thread_id,
                                {"errored": err_msg} if err_msg else "errored",
                                owner=thread_runtime,
                            )
                        await _notify_thread_status({"type": "systemError"})
                    await _notify_turn("error", {
                        "threadId": thread_id,
                        "turnId": turn_id,
                        "willRetry": bool(data.get("recoverable")),
                        "error": v2_turn_error(event_error),
                    })

            if active_turn.cancel_event.is_set() or status != "completed":
                break
            next_steer = active_turn.turn_input_queue.pop_steer()
            outer_steer = next_steer
            if next_steer is None:
                pending = active_turn.turn_input_queue.take_response_items()
                if pending:
                    # tasks/mod.rs::on_task_finished keeps the same regular
                    # task when input races the end of its last sampling step.
                    for item in pending:
                        context_builder.append_injected_response(item)
                    current_prompt, current_attachments, current_selected_skills = "", [], []
                    continue
                # Codex on_task_finished claims the task under the same lock
                # as steering admission. No await separates our empty queue
                # check from closing this event-loop-owned ActiveTurn.
                active_turn.accepting_steer = False
                active_turn.finalizing = True
                break
            raw_next_data = getattr(next_steer.original_command, "data", None)
            for item in next_steer.preceding_response_items:
                context_builder.append_injected_response(item)
            next_cmd_map = raw_next_data if isinstance(raw_next_data, Mapping) else {}
            run_context.submitted_additional_context = next_cmd_map.get("additional_context")
            update_responses_client_metadata(turn_base_metadata, next_cmd_map.get("responsesapi_client_metadata"),
                                             next_cmd_map.get("responsesapi_client_metadata_patch"))
            _on_steer_consumed(next_steer)
            current_prompt = next_steer.content
            current_attachments = list(next_steer.attachments)
            current_selected_skills = list(next_steer.selected_skills)

        _discard_interrupted_response_messages()
        for pending_msg_id, pending_parser in list(plan_parsers_by_msg_id.items()):
            plan_parsers_by_msg_id.pop(pending_msg_id, None)
            await _emit_plan_stream_events(pending_msg_id, pending_parser.finish(), record_final=True)

        await _close_active_reasoning(safe=True)
        for msg_id in started_messages:
            if is_review_task:
                continue
            if msg_id not in completed_messages:
                await _emit_item_completed(
                    {
                        "id": msg_id,
                        "type": "agentMessage",
                        "text": "".join(message_text_by_id.get(msg_id, [])),
                    },
                    safe=True,
                )
    except asyncio.CancelledError:
        status = "interrupted"
    except Exception as exc:
        from backend.conversations.public_projection import build_structured_turn_error

        status = "failed"
        error_payload = build_structured_turn_error(
            str(exc) or "Turn failed",
            error_type=str(getattr(exc, "error_type", "") or ""),
            provider_error_type=str(getattr(exc, "provider_error_type", "") or ""),
            error_code=str(getattr(exc, "error_code", "") or ""),
            provider_error_code=str(getattr(exc, "provider_error_code", "") or ""),
            status_code=getattr(exc, "status_code", None) if isinstance(getattr(exc, "status_code", None), int) else None,
            codex_error_info=getattr(exc, "codex_error_info", None),
        )
        await _safe_notify("error", {
            "threadId": thread_id,
            "turnId": turn_id,
            "willRetry": False,
            "error": v2_turn_error(error_payload),
        })
    finally:
        active_turn.finalizing = True
        active_turn.accepting_steer = False
        drained_final = active_turn.turn_input_queue.seal_and_drain_commands()
        if drained_final:
            seen_drained = {id(item) for item in active_turn.drained_pending_inputs}
            for item in drained_final:
                if id(item) not in seen_drained:
                    active_turn.drained_pending_inputs.append(item)
                    seen_drained.add(id(item))
        if active_turn.suspended:
            status = "suspended"
        elif active_turn.cancel_event.is_set() and status == "completed":
            status = "interrupted"
        if status == "interrupted":
            # Only the query's committed Guardian abort can attach an error
            # to this interruption. Earlier provider errors were already sent.
            error_payload = interruption_error
            _discard_interrupted_response_messages()

        async def _finish_retained_query() -> None:
            nonlocal status, done_status, done_reason, error_payload
            terminal = run_context.retained_query_terminal if run_context is not None else None
            if terminal is None:
                return
            # The ActiveTurn stopped admission before any finalization await.
            # Use the query's existing journal/runtime transaction exactly once.
            terminal_status = "cancelled" if status == "interrupted" else status
            if status == "interrupted":
                terminal_reason = "user_interrupted"
            elif status == "failed":
                terminal_reason = active_turn.termination_reason or "runtime_error"
            elif status == "suspended":
                terminal_reason = "session_shutdown"
            else:
                terminal_reason = done_reason
            result = await terminal.finish_retained(
                status=terminal_status, reason=terminal_reason,
                error=error_payload if status == "failed" else None,
            )
            if result is None:
                return
            done_status, done_reason = result.status, result.reason
            if result.status == "failed":
                status = "failed"
            elif result.status == "cancelled":
                status = "interrupted"
                error_payload = project_guardian_abort_error(result.terminal_event.data)
            events = [*result.evidence_events]
            if result.completion_event is not None:
                events.append(result.completion_event)
            for event in events:
                if event.type != "error":
                    continue
                from backend.conversations.public_projection import build_structured_turn_error

                data = event.data or {}
                projected = build_structured_turn_error(
                    str(data.get("message") or data.get("error") or "Turn failed"),
                    error_type=str(data.get("error_type") or ""),
                    error_code=str(data.get("error_code") or ""),
                    codex_error_info=data.get("codexErrorInfo") or data.get("codex_error_info"),
                )
                if not bool(data.get("recoverable")):
                    status = "failed"
                    error_payload = projected
                await _safe_notify("error", {
                    "threadId": thread_id, "turnId": turn_id,
                    "willRetry": bool(data.get("recoverable")), "error": v2_turn_error(projected),
                })

        def _bind_teardown_hooks(hook_mgr: Any) -> None:
            from backend.permissions.context import ToolExecutionContext

            teardown_tool_ctx = getattr(hook_mgr, "_tool_context", None)
            if teardown_tool_ctx is None:
                teardown_tool_ctx = ToolExecutionContext(
                    permission=permission_context,
                    run_context=run_context,
                    session_id=thread_id,
                    conversation_id=thread_id,
                    turn_id=turn_id,
                    workspace_root=cwd,
                    emit_event=_on_runtime_emit,
                    metadata={
                        "emit_hook_lifecycle_events": True,
                        "hook_session_id": thread_id,
                        "conversation_id": thread_id,
                        "turn_id": turn_id,
                        "run_id": turn_id,
                    },
                )
            else:
                td_meta = dict(getattr(teardown_tool_ctx, "metadata", {}) or {})
                td_meta["emit_hook_lifecycle_events"] = True
                td_meta.setdefault("hook_session_id", thread_id)
                td_meta.setdefault("conversation_id", thread_id)
                td_meta["turn_id"] = turn_id
                teardown_tool_ctx = replace(
                    teardown_tool_ctx,
                    turn_id=turn_id,
                    cancel_event=None,
                    deadline_monotonic=None,
                    emit_event=_on_runtime_emit,
                    metadata=td_meta,
                )
            hook_mgr.bind_runtime(
                llm=getattr(hook_mgr, "_llm", None),
                tool_registry=getattr(hook_mgr, "_tool_registry", None),
                tool_context=teardown_tool_ctx,
                mcp_executor=getattr(hook_mgr, "_mcp_executor", None),
            )

        async def _record_prewarm_input() -> None:
            # core/src/tasks/regular.rs::Cancelled still inspects the initial
            # submission. A blocked prompt cannot publish user or client data.
            from backend.hooks.manager import HookEvent

            if (is_goal_continuation or is_recovery_turn or tool_output_spec is not None
                    or not (prompt or attachments or selected_skills)):
                return
            result = None
            if prompt_hook_manager is not None and prompt_hook_manager.has_hooks(HookEvent.USER_PROMPT_SUBMIT):
                # The query normally materializes this transcript before
                # preflight. An interrupted prefix has no provider claim.
                if journal is not None:
                    from backend.agent.query_journal import turn_started_entry

                    initial = turn_started_entry(conversation_id=thread_id, run_id=effective_run_id,
                        turn_id=turn_id, snapshot=context_builder.export_snapshot())
                    await to_thread_cancel_safe(journal.append_once_many, [initial])
                _bind_teardown_hooks(prompt_hook_manager)
                result = await prompt_hook_manager.run_user_prompt_submit(prompt)
                if result.blocked:
                    context_builder.append_hook_contexts(result.additional_contexts)
                    return
            entry = pending_user_entry or initial_user_item
            if entry is None:
                return
            accepted = result.updated_input if result is not None and result.has_updated_input else prompt
            context_builder.record_interrupted_input(accepted, attachments, turn_id=turn_id,
                message_id=entry["id"], additional_context=run_context.submitted_additional_context,
                model_execution=model_execution)
            run_context.submitted_additional_context = None
            await _report_initial_input()
            if result is not None:
                context_builder.append_hook_contexts(result.additional_contexts)

        async def _finalize_turn() -> None:
            nonlocal completed_emitted, last_notified_goal_key, exited_review_emitted
            nonlocal sdk_query_iterator
            if (interrupted_prewarm and status == "interrupted"
                    and active_turn.termination_reason not in {"deleted", "archived", "shutdown", "replaced"}):
                from backend.agent.turn_markers import append_interruption_marker

                try:
                    await _record_prewarm_input()
                except Exception:
                    logger.exception("Failed to record initial input on startup interruption for %s", turn_id)
                append_interruption_marker(context_builder, run_context,
                    before_initial_context=context_builder.reference_context_item() is None)
            if active_turn.cancel_event.is_set() and active_turn.auxiliary_shell_tasks:
                # The same cancellation signal stops each process. Collect its
                # item before publishing the terminal assistant and checkpoint.
                await asyncio.gather(*tuple(active_turn.auxiliary_shell_tasks), return_exceptions=True)
            if active_turn.suspended:
                await _finish_retained_query()
                # Codex Op::SuspendTurnAndShutdown parity (turn_suspension.rs:57-121):
                # Do not emit TurnAborted / turn/completed / Interrupt hooks / failed tool items.
                # Reconcile dangling tool calls, record unclaimed initial input with abort_reason=None,
                # close resources, and persist resumable suspension state under the original turn_id.
                live_cb = (
                    getattr(sdk_session, "context_builder", None)
                    if sdk_session is not None
                    else context_builder
                )
                init_state = dict(active_turn.initial_input_state or {})
                init_prompt = str(init_state.get("prompt") or "")
                init_already_recorded = bool(init_state.get("already_recorded", False))
                if live_cb is not None:
                    reconcile_fn = getattr(live_cb, "reconcile_dangling_tool_calls", None)
                    if callable(reconcile_fn):
                        try:
                            reconcile_fn()
                        except Exception:
                            pass
                    # Only unclaimed plain input can be recorded here. Keep media
                    # and skill input pending for the normal SDK admission path.
                    if (
                        not init_already_recorded and init_prompt.strip() and pending_user_entry is None
                        and not init_state.get("attachments") and not init_state.get("selected_skills")
                    ):
                        try:
                            live_cb.append_client_additional_context(init_state.get("additional_context"),
                                untrusted_as_tool_output=config.feature_flags.enabled("untrusted_as_tool_output", True),
                                truncation_policy=getattr(model_execution.model_info, "truncation_policy", None))
                            live_cb.append_user(init_prompt, is_user_input=True)
                            init_already_recorded = True
                        except Exception:
                            logger.debug("Keeping initial input pending for recovery", exc_info=True)
                if (
                    not init_state.get("transcript_recorded") and pending_user_entry is None
                    and init_state.get("tool_output") is None
                    and init_prompt.strip()
                    and record is not None
                ):
                    try:
                        await to_thread_cancel_safe(
                            repo.append_transcript_message,
                            thread_id,
                            {
                                "id": str(init_state.get("client_user_message_id") or f"usr_{uuid.uuid4().hex}"),
                                "role": "user",
                                "content": copy.deepcopy(init_state.get("input", init_prompt)),
                                **({"display_content": init_prompt} if "input" in init_state else {}),
                                "attachments": copy.deepcopy(init_state.get("attachments") or []),
                                "turn_id": turn_id,
                                "turn_status": "in_progress",
                            },
                        )
                        init_state["transcript_recorded"] = True
                    except Exception:
                        pass
                suspended_payload: dict[str, Any] = {
                    "turn_id": turn_id,
                    "root_turn_id": turn_id,
                    "assistant_msg_id": assistant_msg_id,
                    "cwd": str(init_state.get("cwd") or (active_turn.cwd or "")),
                    "pending_initial_input": {
                        "prompt": init_prompt,
                        **({"input": copy.deepcopy(init_state["input"])} if "input" in init_state else {}),
                        "attachments": copy.deepcopy(init_state.get("attachments") or []),
                        "selected_skills": copy.deepcopy(init_state.get("selected_skills") or []),
                        "additional_context": copy.deepcopy(init_state.get("additional_context")),
                        "tool_output": copy.deepcopy(init_state.get("tool_output")),
                        "client_user_message_id": str(init_state.get("client_user_message_id") or ""),
                        "responsesapi_client_metadata": copy.deepcopy(init_state.get("responsesapi_client_metadata")),
                        "already_recorded": init_already_recorded,
                        "transcript_recorded": bool(init_state.get("transcript_recorded", False)),
                    },
                    "params": copy.deepcopy(init_state.get("params") or {}),
                    "suspended_at_ms": int(time.time() * 1000),
                    "abort_reason": None,
                }
                active_turn.drained_pending_inputs.clear()
                if run_context is not None:
                    run_context.staged_pending_turn_inputs.clear()
                await _persist_turn_progress(
                    "suspended",
                    persist_empty_assistant=(record is not None),
                    suspended_payload=suspended_payload,
                )
                if sdk_session is not None:
                    try:
                        try:
                            if sdk_query_iterator is not None:
                                await sdk_query_iterator.aclose()
                        finally:
                            sdk_query_iterator = None
                            await sdk_session.aclose()
                    except Exception:
                        pass
                await _close_extra_owned_adapters()
                if artifact_store is not None:
                    try:
                        artifact_store.shutdown()
                    except Exception:
                        pass
                close_llm_fn = _release_turn_llm_resources_sync(schedule_close=False)
                if callable(close_llm_fn):
                    try:
                        await close_llm_fn()
                    except Exception:
                        pass
                return

            staged_inputs = (
                list(getattr(run_context, "staged_pending_turn_inputs", []) or [])
                if run_context is not None
                else []
            )
            if staged_inputs:
                merged_pending: list[Any] = []
                seen_pending_ids: set[int] = set()
                for item in [*staged_inputs, *active_turn.drained_pending_inputs]:
                    if id(item) not in seen_pending_ids:
                        merged_pending.append(item)
                        seen_pending_ids.add(id(item))
                active_turn.drained_pending_inputs[:] = merged_pending
                if run_context is not None:
                    run_context.staged_pending_turn_inputs.clear()
            if (
                status == "interrupted"
                and active_turn.termination_reason not in {"deleted", "archived"}
                and active_turn.drained_pending_inputs
                # tasks/admission.rs:94-101 returns before draining when the
                # initial input was already claimed. An explicit interrupt
                # ends that task without delivering queued user prompts.
                and not (active_turn.interrupt_requested and active_turn.initial_input_state.get("already_recorded"))
            ):
                # Codex admission.rs:80-133 parity: persist recordable pending inputs
                # drained during interruption, excluding user prompts that still require
                # a UserPromptSubmit hook.
                has_submit_hook = False
                try:
                    from backend.hooks.manager import HookEvent

                    hook_mgr_check = getattr(run_context, "hook_manager", None) if run_context is not None else None
                    if hook_mgr_check is not None and hook_mgr_check.has_hooks(HookEvent.USER_PROMPT_SUBMIT):
                        has_submit_hook = True
                except Exception:
                    has_submit_hook = False
                live_cb = getattr(sdk_session, "context_builder", None) if sdk_session is not None else context_builder
                for drained_cmd in list(active_turn.drained_pending_inputs):
                    cmd_data = getattr(drained_cmd, "data", None)
                    if not isinstance(cmd_data, Mapping):
                        continue
                    cmd_type = str(getattr(drained_cmd, "type", "user_message") or "user_message")
                    if cmd_type == "user_message" and has_submit_hook:
                        continue
                    content = str(cmd_data.get("content") or "")
                    cmd_attachments = [dict(a) for a in (cmd_data.get("attachments") or []) if isinstance(a, Mapping)]
                    if live_cb is not None:
                        live_cb.append_client_additional_context(cmd_data.get("additional_context"))
                    if not content.strip() and not cmd_attachments:
                        continue
                    if live_cb is not None and callable(getattr(live_cb, "append_user", None)):
                        try:
                            live_cb.append_user(content)
                        except Exception:
                            pass
                    pending_entry: dict[str, Any] = {
                        "id": str(cmd_data.get("client_user_message_id") or cmd_data.get("user_message_id") or f"usr_{uuid.uuid4().hex}"),
                        "role": "user",
                        "content": content,
                        "attachments": cmd_attachments,
                        "turn_id": turn_id,
                        "steered": True,
                        "pending_input_preserved": True,
                    }
                    retained_pending_input = _retained_text_input(cmd_data.get("input"))
                    if retained_pending_input is not None:
                        pending_entry["content"] = retained_pending_input
                        pending_entry["display_content"] = content
                    if cmd_data.get("client_user_message_id"):
                        pending_entry["client_user_message_id"] = str(cmd_data["client_user_message_id"])
                    try:
                        await to_thread_cancel_safe(repo.append_transcript_message, thread_id, pending_entry)
                    except Exception:
                        pass
                active_turn.drained_pending_inputs.clear()
            await _finish_retained_query()
            if sdk_session is not None:
                try:
                    try:
                        if sdk_query_iterator is not None:
                            await sdk_query_iterator.aclose()
                    finally:
                        sdk_query_iterator = None
                        await sdk_session.aclose()
                except Exception:
                    pass
            await _close_extra_owned_adapters()
            if (
                run_context is not None
                and run_context.environment_thread_runtime is not None
                and getattr(run_context.environment_thread_runtime.thread_environments, "closed", False)
            ):
                run_context.environment_thread_runtime.thread_environments = None
            if artifact_store is not None:
                try:
                    artifact_store.shutdown()
                except Exception:
                    pass
            close_llm_fn = _release_turn_llm_resources_sync(schedule_close=False)
            if callable(close_llm_fn):
                try:
                    await close_llm_fn()
                except Exception:
                    pass

            if active_tool_items:
                recorded_ids = {
                    str(item.get("id") or "")
                    for item in turn_tool_calls
                    if str(item.get("status") or "").strip().lower() not in {"in_progress", "inprogress", "pending", "running"}
                }
                for pending_call_id, pending_entry in list(active_tool_items.items()):
                    active_tool_items.pop(pending_call_id, None)
                    if pending_entry.get("merged_command_id") or pending_entry.get("command_interaction"):
                        continue
                    # A previous result with this ID is still in history while
                    # a new desktop request awaits its reply. The active entry
                    # is removed by tool_result, so a leftover start needs its own end.
                    if pending_call_id in recorded_ids and pending_call_id not in active_turn.live_tool_items:
                        continue
                    pending_name = str(pending_entry.get("name") or "run_command")
                    pending_args = dict(pending_entry.get("args") or {})
                    pending_cmd_actions = pending_entry.get("command_actions")
                    pending_cmd_cwd = str(pending_entry.get("cwd") or "")
                    pending_streamed = "".join(pending_entry.get("output_chunks") or [])
                    pending_output = pending_streamed or (
                        "Tool call interrupted." if status == "interrupted" else "Tool call did not complete."
                    )
                    pending_visibility = str(pending_entry.get("visibility") or "").strip().lower()
                    pending_private_only = bool(pending_entry.get("private_model_only"))
                    pending_hidden = bool(pending_entry.get("hidden"))
                    pending_dyn_ns, pending_dyn_tool, pending_is_dyn = _resolve_dynamic_tool_identity(
                        pending_name,
                        prior_entry=pending_entry,
                    )
                    # A provider announcement/input preview is not an executable
                    # Dynamic call. OutputItemDone is the native dispatch boundary;
                    # cancellation before it must not manufacture item/completed or
                    # a durable tool record.
                    if (
                        map_tool_name_to_v2_item_type(pending_name) == "dynamicToolCall"
                        and not pending_entry.get("dynamic_item_started")
                    ):
                        continue
                    if (pending_name in SOURCE_V1_COORDINATION_TOOLS or _v2_call(pending_name)) and not pending_entry.get("collaboration"):
                        continue
                    interrupted_record: dict[str, Any] = {
                        "id": pending_call_id,
                        "name": pending_name,
                        "args": pending_args,
                        "status": "failed",
                        "summary": pending_output,
                        "isError": True,
                    }
                    if map_tool_name_to_v2_item_type(pending_name) == "commandExecution":
                        interrupted_record["commandSource"] = pending_entry.get("command_source")
                    if pending_is_dyn and pending_dyn_tool:
                        interrupted_record["dynamicTool"] = pending_dyn_tool
                        interrupted_record["dynamicNamespace"] = pending_dyn_ns
                        if dynamic_result_format is not None:
                            interrupted_record["supportedResultFormat"] = dynamic_result_format
                        turn_dynamic_tool_calls[pending_call_id] = {
                            "namespace": pending_dyn_ns,
                            "tool": pending_dyn_tool,
                        }
                    if pending_cmd_actions:
                        interrupted_record["commandActions"] = copy.deepcopy(pending_cmd_actions)
                    if pending_cmd_cwd:
                        interrupted_record["cwd"] = pending_cmd_cwd
                    if pending_visibility:
                        interrupted_record["visibility"] = pending_visibility
                    if pending_private_only:
                        interrupted_record["private_model_only"] = True
                    prepared_pending_item = None
                    if pending_entry.get("collaboration") and not pending_hidden:
                        metadata = pending_entry["collaboration"]
                        interrupted_record.update(metadata)
                        prepared_pending_item = _prepare_item_completed(build_v2_tool_item(
                            pending_call_id, pending_name, pending_args, status="failed", output=pending_output,
                            is_error=True, sender_thread_id=thread_id, collaboration=metadata,
                        ))
                        for timing_key in ("startedAtMs", "completedAtMs"):
                            interrupted_record[timing_key] = prepared_pending_item[timing_key]
                    if (
                        pending_is_dyn and not pending_hidden
                        and map_tool_name_to_v2_item_type(pending_name) == "dynamicToolCall"
                    ):
                        # Pending cancellation keeps its existing first-start wall fallback.
                        prepared_pending_item = _prepare_item_completed(
                            build_v2_tool_item(
                                pending_call_id, pending_name, pending_args, status="failed",
                                output=pending_output, is_error=True, dynamic_content_items=[],
                                dynamic_namespace=pending_dyn_ns, dynamic_tool_name=pending_dyn_tool,
                                dynamic_result_format=dynamic_result_format,
                            )
                        )
                        for timing_key in ("startedAtMs", "completedAtMs", "durationMs"):
                            interrupted_record[timing_key] = prepared_pending_item[timing_key]
                        _retain_tool_history_times(interrupted_record)
                        interrupted_record["contentItems"] = prepared_pending_item["contentItems"]
                    _record_turn_tool_call(interrupted_record)
                    recorded_ids.add(pending_call_id)
                    if prepared_pending_item is not None:
                        await _persist_turn_progress("in_progress")
                        await _emit_item_completed(
                            prepared_pending_item, safe=True, prepared_timing=True,
                        )
                    elif not pending_hidden:
                        await _emit_item_completed(
                            build_v2_tool_item(
                                pending_call_id,
                                pending_name,
                                pending_args,
                                status="failed",
                                command_source=pending_entry.get("command_source"),
                                output=pending_output,
                                is_error=True,
                                command_actions=pending_cmd_actions,
                                cwd=pending_cmd_cwd or None,
                                sender_thread_id=thread_id,
                                dynamic_content_items=[] if pending_is_dyn else None,
                                dynamic_namespace=pending_dyn_ns if pending_is_dyn else None,
                                dynamic_tool_name=pending_dyn_tool if pending_is_dyn else None,
                            ),
                            safe=True,
                        )

            if (
                run_context is not None
                and run_context.goal_accounting is not None
                and not run_context.goal_accounting.finished
                and active_turn.termination_reason != "deleted"
            ):
                finish_status = (
                    "cancelled"
                    if status == "interrupted"
                    else "failed"
                    if status == "failed"
                    else (done_status if done_status in {"completed", "partial"} else "completed")
                )
                try:
                    finished_goal = await to_thread_cancel_safe(
                        lambda: run_context.goal_accounting.finish(
                            status=finish_status,
                            reason=done_reason,
                        )
                    )
                except Exception:
                    finished_goal = None
                if isinstance(finished_goal, Mapping):
                    serialized_final = service._serialize_thread_goal(finished_goal, thread_id=thread_id)
                    if serialized_final is not None:
                        final_key = (
                            serialized_final.get("threadId"),
                            serialized_final.get("objective"),
                            serialized_final.get("status"),
                            serialized_final.get("tokenBudget"),
                            serialized_final.get("tokensUsed"),
                            serialized_final.get("timeUsedSeconds"),
                        )
                        if final_key != last_notified_goal_key:
                            last_notified_goal_key = final_key
                            try:
                                await service._broadcast_notification(
                                    "thread/goal/updated",
                                    {"threadId": thread_id, "goal": serialized_final},
                                    trigger_session=session,
                                )
                            except Exception:
                                pass

            if is_review_task:
                if entered_review_label is not None and record is not None and active_turn.termination_reason != "deleted":
                    await _record_review_exit()
            elif entered_review_label is not None and not exited_review_emitted:
                exited_review_emitted = True
                exit_summary = "".join(final_chunks).strip() or entered_review_label
                await _emit_structured_extra_item(
                    build_v2_exited_review_mode_item(f"review_exit_{turn_id}", exit_summary),
                    phase_event="item.completed",
                    safe=True,
                )
            await _close_active_reasoning(safe=True)
            completed_at_ms = int(time.time() * 1000)
            await _persist_turn_progress(
                status,
                error_payload,
                persist_empty_assistant=(record is not None),
                completed_at_ms=completed_at_ms,
            )
            # Codex thread_read_state.rs:91-157 parity: publish durable terminal attention
            # for eligible user-visible local threads after persistence, respecting
            # DONT_NOTIFY and active-goal suppression, and broadcast thread/readState/changed.
            if (
                active_turn.termination_reason not in {"deleted", "archived"}
                and not (run_context is not None and run_context.is_subagent)
                and status in {"completed", "failed", "interrupted"}
            ):
                try:
                    before_summary = await to_thread_cancel_safe(repo.get_conversation_summary, thread_id)
                    if (
                        before_summary is not None
                        and not bool(getattr(before_summary, "ephemeral", False))
                        and str(getattr(before_summary, "conversation_type", "main") or "main") == "main"
                        and str(getattr(before_summary, "thread_source", "user") or "user") == "user"
                    ):
                        before_rs = getattr(before_summary, "read_state", None)
                        before_rev = (
                            str(before_rs.get("revision") or "")
                            if isinstance(before_rs, Mapping)
                            else ""
                        )
                        final_attention_text = ""
                        for item in reversed(turn_completed_items):
                            if (
                                isinstance(item, Mapping)
                                and item.get("type") == "agentMessage"
                                and _agent_message_source(item) in {"model_final", "reply", "partial"}
                            ):
                                candidate = str(item.get("text") or "")
                                if candidate:
                                    final_attention_text = candidate
                                    break
                        if not final_attention_text and final_chunks:
                            final_attention_text = "".join(final_chunks)
                        attention_msg = {
                            "id": assistant_msg_id,
                            "turn_id": turn_id,
                            "content": final_attention_text,
                            "terminal_status": status,
                            "turn_error": error_payload,
                            "metadata": {
                                "completion_notification": {
                                    "should_mark_unread": bool(error_payload or final_attention_text.strip()),
                                }
                            },
                        }
                        after_summary = await to_thread_cancel_safe(
                            repo.publish_thread_attention,
                            thread_id,
                            attention_msg,
                        )
                        after_rs = (
                            getattr(after_summary, "read_state", None)
                            if after_summary is not None
                            else None
                        )
                        after_rev = (
                            str(after_rs.get("revision") or "")
                            if isinstance(after_rs, Mapping)
                            else ""
                        )
                        if isinstance(after_rs, Mapping) and after_rev and after_rev != before_rev:
                            await service._broadcast_notification(
                                "thread/readState/changed",
                                {
                                    "threadId": thread_id,
                                    "readState": copy.deepcopy(dict(after_rs)),
                                },
                                trigger_session=session,
                            )
                except Exception:
                    logger.debug(
                        "AppServer terminal attention publish failed for %s/%s",
                        thread_id,
                        turn_id,
                        exc_info=True,
                    )

            # Codex parity (W11RPC-10): run Interrupt hooks on user-initiated
            # turn/interrupt after transcript/journal persistence, before
            # emitting turn/completed, if QueryEngine did not already run them.
            if (
                status == "interrupted"
                and active_turn.interrupt_requested
                and not active_turn.interrupt_hook_fired
                and active_turn.termination_reason not in {"deleted", "archived", "shutdown"}
                and not (run_context is not None and run_context.is_subagent)
            ):
                active_turn.interrupt_hook_fired = True
                try:
                    from backend.hooks.manager import HookEvent, load_hook_manager_for_workspace

                    hook_mgr = getattr(run_context, "hook_manager", None) if run_context is not None else None
                    if hook_mgr is None:
                        hook_mgr = await to_thread_cancel_safe(
                            load_hook_manager_for_workspace,
                            cwd,
                            config_layer_stack=getattr(config, "config_layer_stack", None),
                            session_id=thread_id,
                            owner_session_id=thread_id,
                        )
                    if hook_mgr is not None and hook_mgr.has_hooks(HookEvent.INTERRUPT):
                        _bind_teardown_hooks(hook_mgr)
                        active_model = (
                            (run_context.active_model_execution or run_context.model_execution)
                            if run_context is not None
                            else model_execution
                        )
                        model_name = str(
                            getattr(active_model, "model", "")
                            or getattr(getattr(config, "llm", None), "model", "")
                            or ""
                        )
                        perm_mode = (
                            "bypassPermissions"
                            if permission_context is not None
                            and getattr(permission_context, "approval_policy", None) == "never"
                            else "default"
                        )
                        transcript_path = (
                            str(journal.path)
                            if journal is not None and getattr(journal, "path", None) is not None
                            else ""
                        )
                        await asyncio.wait_for(
                            hook_mgr.run_interrupt(
                                turn_id=turn_id,
                                model=model_name,
                                permission_mode=perm_mode,
                                transcript_path=transcript_path,
                            ),
                            timeout=3.5,
                        )
                except Exception:
                    logger.debug(
                        "AppServer interrupt hook execution failed for %s/%s",
                        thread_id,
                        turn_id,
                        exc_info=True,
                    )

            if not completed_emitted:
                completed_emitted = True
                completed_at_sec = completed_at_ms // 1000
                turn_duration_ms = max(0, completed_at_ms - turn_started_at_ms)
                summary_items = _turn_summary_items(status, turn_completed_items)
                turn_obj: dict[str, Any] = {
                    "id": turn_id,
                    "rootTurnId": turn_id,
                    "items": summary_items,
                    "itemsView": "summary" if summary_items else "notLoaded",
                    "status": status,
                    "error": v2_turn_error(error_payload),
                    "startedAt": turn_started_at_sec,
                    "completedAt": completed_at_sec,
                    "durationMs": turn_duration_ms,
                }
                set_mav = getattr(service, "_set_thread_multi_agent_version", None)
                if callable(set_mav) and run_context is not None and not is_review_task:
                    rc_mav = getattr(run_context, "multi_agent_version", None)
                    if isinstance(rc_mav, str) and rc_mav.strip():
                        set_mav(thread_id, rc_mav, owner=thread_runtime, only_if_unset=True)
                if active_turn.termination_reason != "deleted":
                    set_agent_status = getattr(service, "_set_thread_agent_status", None)
                    if callable(set_agent_status):
                        if status == "failed":
                            err_msg = (
                                str(error_payload.get("message") or "").strip()
                                if isinstance(error_payload, Mapping)
                                else str(error_payload or "").strip()
                            )
                            set_agent_status(
                                thread_id,
                                {"errored": err_msg} if err_msg else "errored",
                                owner=thread_runtime,
                            )
                        elif status == "interrupted":
                            set_agent_status(thread_id, "interrupted", owner=thread_runtime)
                        else:
                            set_agent_status(thread_id, "completed", owner=thread_runtime)
                    await _notify_thread_status(
                        {"type": "systemError"} if status == "failed" else {"type": "idle"}
                    )
                if active_turn.task is not None:
                    service._release_registered_turn(active_turn)
                elif not active_turn.suppress_terminal_events:
                    service._record_terminal_turn(thread_id, turn_id)
                await _safe_notify("turn/completed", {"threadId": thread_id, "turn": turn_obj})
                if (
                    status == "completed"
                    and active_turn.termination_reason != "deleted"
                    and not (run_context is not None and run_context.is_subagent)
                ):
                    notify_argv = getattr(config, "notify", ()) if config is not None else ()
                    if notify_argv:
                        from backend.hooks.legacy_notify import dispatch_legacy_notify

                        last_assistant_text: str | None = None
                        for item in reversed(turn_completed_items):
                            if (
                                isinstance(item, Mapping)
                                and item.get("type") == "agentMessage"
                                and _agent_message_source(item) in {"model_final", "reply", "partial"}
                            ):
                                candidate_text = str(item.get("text") or "")
                                if candidate_text:
                                    last_assistant_text = candidate_text
                                    break
                        if last_assistant_text is None and final_chunks:
                            joined_text = "".join(final_chunks)
                            if joined_text:
                                last_assistant_text = joined_text
                        raw_client_info = getattr(session, "client_info", None)
                        client_name = (
                            str(raw_client_info.get("name") or "").strip()
                            if isinstance(raw_client_info, Mapping)
                            else ""
                        ) or "minicode-app-server"
                        dispatch_legacy_notify(
                            notify_argv,
                            thread_id=thread_id,
                            turn_id=turn_id,
                            cwd=cwd,
                            client=client_name,
                            input_messages=turn_input_messages,
                            last_assistant_message=last_assistant_text,
                        )

        if auth_recovery_token is not None:
            try:
                from backend.llm.command_auth import _AUTH_RECOVERY_LISTENER

                _AUTH_RECOVERY_LISTENER.reset(auth_recovery_token)
            except Exception:
                pass
            auth_recovery_token = None

        # Shield finalization (session close, interrupted-tool recording,
        # durable transcript/context snapshot persistence, and turn/completed
        # delivery) from re-entrant CancelledError injected by repeated interrupts.
        finalizer_task = asyncio.ensure_future(_finalize_turn())
        while not finalizer_task.done():
            try:
                await asyncio.shield(finalizer_task)
            except asyncio.CancelledError:
                continue
        try:
            finalizer_task.result()
        except Exception:
            logger.exception("Error while finalizing app-server turn %s/%s", thread_id, turn_id)
        finally:
            active_turn.completed_event.set()
