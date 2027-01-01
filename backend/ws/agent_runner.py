"""
Agent run logic mixin extracted from ws/handler.py.

SessionAgentRunnerMixin provides the _run_agent method which orchestrates
LLM refresh, query engine submission, cost tracking, transcript persistence,
and conversation summary/facts updates.
"""
from __future__ import annotations

import asyncio
import base64
import binascii
import inspect
import logging
import os
import posixpath
import subprocess
import time
import uuid
from collections.abc import Callable, Mapping
from contextlib import AsyncExitStack, nullcontext, suppress
from dataclasses import dataclass, replace
from copy import deepcopy
from pathlib import Path
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

from backend.agent.attachment_policy import AttachmentUnavailableError
from backend.api.i18n import session_locale, t_api
from backend.async_cleanup import retain_cleanup_task, to_thread_cancel_safe
from backend.services.conversation_projection_service import (
    replay_pending_conversation_projections as _replay_pending_conversation_projections,
)
from backend.services.conversation_goal_service import build_goal_updated_payload
from backend.agent.context import ContextBuilder, MODEL_CONTEXT_SNAPSHOT_KEYS
from backend.agent.execution_journal import execution_journal_owner, conversation_projection_owner_fields, turn_user_prompt_id, turn_input_consumption_id, turn_input_rejection_id
from backend.agent.lifecycle_generation import LifecycleGenerationState
from backend.agent.loop import AgentLoopSessionContext
from backend.agent.message import (
    AGENT_PROGRESS_STAGES,
    AGENT_PROGRESS_STATUSES,
    AgentEvent,
    UserCommand,
)
from backend.agent.provider_activity import (
    merge_provider_activity_detail,
    provider_progress_lifecycle_regressed,
)
from backend.agent.query_engine import AgentSession, QuerySubmission
from backend.agent.runtime import default_runtime
from backend.agent.run_context import RunContext
from backend.ws.turn_settings import PreparedTurnSettings
from backend.agent.model_execution import ModelExecutionSnapshot, capture_model_config
from backend.agent.turn_state import AgentTurnState, is_sleep_item_event, record_user_input_block
from backend.artifact.store import MAX_CONTENT_LENGTH as MAX_ARTIFACT_CONTENT_CHARS
from backend.config import (
    AppConfig,
    get_active_provider_id,
    get_available_models,
    get_llm_provider,
    get_provider_profile_settings,
    load_config,
    load_llm_settings,
    resolve_legacy_custom_provider_id,
)
from backend.config_helpers import _has_meaningful_provider_config
from backend.conversations.models import CONVERSATION_ID_PATTERN
from backend.conversations.public_projection import project_guardian_abort_error, project_public_transcript_message
from backend.agent.conversation_query_guard import (
    ConversationQueryClaim,
    conversation_query_guards,
)
from backend.extensions.capability_source import ExtensionCapabilitySource
from backend.extensions.lifecycle_observer import lifecycle_observer_factory
from backend.llm.errors import classify_llm_error, sanitize_llm_error_message
from backend.llm.model_selection import (
    apply_model_thinking_level,
    clamp_model_thinking_level,
    config_with_model_budget,
    default_model_thinking_level,
    model_thinking_levels,
)
from backend.memory.pollution import pollution_sources_from_tool_calls
from backend.permissions.checker import PermissionChecker
from backend.ws.conversation_errors import emit_conversation_not_found
from backend.ws.utils import (
    USER_INPUT_METADATA_KEYS,
    build_conversation_summary,
    build_conversation_summary_updated_payload,
)
from backend.ws.stream_state import (
    create_stream_state,
    upsert_pending_tool_call,
)
from backend.ws.ui_agent_state_store import UiAgentStateStore
from backend.workspace.trust import is_workspace_trusted

UI_AGENT_STATE_SNAPSHOT_KEY = "ui_agent_state"
UI_AGENT_STATE_REVISION_KEY = "_ui_agent_state_revision"
_UI_AGENT_STATE_DEBOUNCE_SECONDS = 0.08
_PLAN_STEP_STATUSES = {"pending", "in_progress", "completed"}
_TODO_STATUSES = {"pending", "in_progress", "completed", "blocked"}
_SUBAGENT_STATUSES = {"pending", "running", "blocked", "done", "partial", "cancelled", "error"}
_PROGRESS_STAGES = AGENT_PROGRESS_STAGES
_PROGRESS_STATUSES = AGENT_PROGRESS_STATUSES
_UI_AGENT_STATE_EVENT_TYPES = {
    "turn.plan.updated",
    "task.update",
    "subagent.start",
    "subagent.progress",
    "subagent.done",
    "agent.progress",
}
logger = logging.getLogger(__name__)


def _is_persistent_reasoning_event(event: AgentEvent) -> bool:
    source = str(event.data.get("source") or "").strip().lower()
    if source != "provider":
        return True
    return (
        str(event.data.get("provider_reasoning_type") or "").strip().lower()
        == "reasoning_summary_text"
    )


_GENERATED_IMAGE_MEDIA_TYPES = frozenset(
    {"image/png", "image/jpeg", "image/webp", "image/gif"}
)
_GENERATED_IMAGE_MAGIC: dict[str, tuple[bytes, ...]] = {
    "image/png": (b"\x89PNG\r\n\x1a\n",),
    "image/jpeg": (b"\xff\xd8\xff",),
    "image/gif": (b"GIF87a", b"GIF89a"),
}
_TURN_MESSAGE_SCOPED_EVENT_TYPES = {
    "item.started",
    "agent_message.delta",
    "item.completed",
    "image_chunk",
    "thinking_delta",
    "thinking",
    "tool_call",
    "tool_output_delta",
    "command_output_chunk",
    "tool_result",
    "agent.run.started",
    "agent.run.completed",
    "agent.item",
    "agent.item.delta",
    "agent.progress",
    # MiniCode's turn-owned checklist and aggregate diff snapshots carry the
    # same turn/message owner as tool items. Keeping them in this set prevents
    # late events from another turn from being projected into the live bar.
    "turn.plan.updated",
    "turn.diff.updated",
    "runtime.span",
    "task.update",
    "approval_request",
    "approval.file_diff",
    "ask_user",
    "request_user_input",
    "guardian_assessment",
    "guardian_warning",
    "network_approval_resolved",
    "elicitation_abandoned",
    "patch_apply_updated",
    "citation.add",
    "artifact.preview",
    "done",
    "error",
    "rate_limit",
    "stream_resume",
}


def _validated_generated_image(
    image_data: str,
    media_type: str,
) -> tuple[str, str, bytes]:
    """Validate one provider image before persistence or renderer projection."""

    normalized_media_type = str(media_type or "image/png").split(";", 1)[0].strip().lower()
    if normalized_media_type == "image/jpg":
        normalized_media_type = "image/jpeg"
    if normalized_media_type not in _GENERATED_IMAGE_MEDIA_TYPES:
        raise ValueError("unsupported generated-image media type")

    encoded = str(image_data or "").strip()
    if encoded.startswith("data:"):
        header, separator, encoded_body = encoded.partition(",")
        expected_header = f"data:{normalized_media_type};base64"
        if not separator or header.strip().lower() != expected_header:
            raise ValueError("generated-image data URL does not match its media type")
        encoded = encoded_body.strip()
    if not encoded:
        raise ValueError("generated-image payload is empty")
    if len(encoded) > MAX_ARTIFACT_CONTENT_CHARS:
        raise ValueError("generated-image payload exceeds the artifact size limit")
    try:
        decoded = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("generated-image payload is not valid base64") from exc
    if not decoded:
        raise ValueError("generated-image payload decodes to an empty file")

    if normalized_media_type == "image/webp":
        valid_magic = (
            len(decoded) >= 12
            and decoded.startswith(b"RIFF")
            and decoded[8:12] == b"WEBP"
        )
    else:
        valid_magic = any(
            decoded.startswith(signature)
            for signature in _GENERATED_IMAGE_MAGIC[normalized_media_type]
        )
    if not valid_magic:
        raise ValueError("generated-image bytes do not match their declared media type")
    return encoded, normalized_media_type, decoded


def _generated_image_projection(
    *,
    artifact_id: str,
    media_type: str,
    decoded_image: bytes,
    conversation_id: str,
    message_id: str,
    text_offset: int,
    tool_call_id: str | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    image_format = media_type.removeprefix("image/").upper()
    summary = f"Generated {image_format} image"
    shared_artifact = {
        "kind": "image",
        "summary": summary,
        "bytes": len(decoded_image),
        "source": "image_generation",
    }
    transcript_artifact = {
        "artifactId": artifact_id,
        **shared_artifact,
        "mediaType": media_type,
        # JavaScript slices strings by UTF-16 code units. Persist that exact
        # coordinate so a cold reload can put the image back between the
        # provider's introductory and completion text, including when the
        # prefix contains emoji or other astral characters.
        "textOffset": max(0, int(text_offset)),
    }
    wire_artifact = {
        "artifact_id": artifact_id,
        **shared_artifact,
        "media_type": media_type,
        "text_offset": max(0, int(text_offset)),
    }
    if tool_call_id:
        transcript_artifact["toolCallId"] = tool_call_id
        wire_artifact["tool_call_id"] = tool_call_id
    return transcript_artifact, {
        "type": "artifact.preview",
        "conversation_id": conversation_id,
        "message_id": message_id,
        **wire_artifact,
    }


def _finalize_generated_image_text_offsets(
    artifacts: list[dict[str, Any]],
    assistant_content: str,
) -> None:
    """Repair image anchors when live answer deltas were disabled."""

    # The Images adapter emits its artifact between the introductory sentence
    # and this fixed completion sentence. When live text streaming is disabled
    # the event-time offset is zero, so resolve the boundary at finalization.
    completion_anchors = (
        "图像已经为你生成好了。",
        "The image has been generated.",
    )
    for artifact in artifacts:
        if str(artifact.get("kind") or "").strip().lower() != "image" or artifact.get("source") == "tool":
            continue
        try:
            current_offset = int(
                artifact.get("textOffset") or artifact.get("text_offset") or 0
            )
        except (TypeError, ValueError):
            current_offset = 0
        if current_offset > 0:
            continue
        for anchor in completion_anchors:
            anchor_offset = assistant_content.rfind(anchor)
            if anchor_offset > 0:
                offset = _utf16_code_unit_length(assistant_content[:anchor_offset])
                if "textOffset" in artifact:
                    artifact["textOffset"] = offset
                if "text_offset" in artifact:
                    artifact["text_offset"] = offset
                break


def _utf16_code_unit_length(value: str) -> int:
    """Return the string offset used by JavaScript ``String.slice``."""

    return len(str(value or "").encode("utf-16-le")) // 2


def _generated_image_rejection_notice(
    *,
    conversation_id: str,
    message_id: str,
    media_type: str,
    encoded_characters: int,
    reason: str,
) -> AgentEvent:
    return AgentEvent(
        type="system_notice",
        data={
            "conversation_id": conversation_id,
            "message_id": message_id,
            "content": (
                "A generated image was not displayed because the "
                f"provider payload was invalid: {reason}."
            ),
            "data": {
                "kind": "generated_image_rejected",
                "media_type": media_type,
                "encoded_characters": encoded_characters,
            },
        },
    )


def _should_persist_progress_block(data: dict[str, Any]) -> bool:
    """Mirror live frontend `runtime-events.ts` filtering so reload never invents extra cards."""
    if str(data.get("visibility") or "").strip().lower() == "debug":
        return False
    stage = str(data.get("stage") or "").strip().lower()
    if stage == "image_generation":
        return True
    if str(data.get("tool_call_id") or "").strip():
        return False
    progress_id = str(data.get("id") or "").strip()
    if progress_id.startswith("provider:"):
        return True
    if str(data.get("subagent_id") or "").strip():
        return True
    return False


def _attachment_artifact_ids(attachments: Any) -> list[str]:
    ids: list[str] = []
    if not isinstance(attachments, list):
        return ids
    for item in attachments:
        if not isinstance(item, dict):
            continue
        aid = str(
            item.get("artifact_id")
            or item.get("artifactId")
            or item.get("doc_id")
            or item.get("docId")
            or item.get("id")
            or ""
        ).strip()
        if aid:
            ids.append(aid)
    return ids


def _resolver_accepts_positional_arguments(resolver: Any, *args: Any) -> bool:
    """Whether a host resolver can accept this exact positional call shape.

    MiniCode keeps narrow one-argument seams for embedded hosts while the
    configuration resolvers accept an optional effective-settings argument.
    Inspecting the signature before invocation preserves both forms without
    catching a ``TypeError`` thrown *inside* the resolver itself.
    """

    try:
        inspect.signature(resolver).bind(*args)
    except (TypeError, ValueError):
        return False
    return True
_TOOL_TURN_SCOPED_EVENT_TYPES = {
    "tool_call",
    "tool_output_delta",
    "command_output_chunk",
    "tool_result",
    "runtime.span",
}


def _reply_attachments_from_tool_calls(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Collect verified deliverables for transcript restoration after restart."""
    attachments: list[dict[str, Any]] = []
    seen_paths: dict[str, int] = {}
    for record in records:
        output_files = record.get("outputFiles") or record.get("output_files")
        if not isinstance(output_files, list):
            continue
        for item in output_files:
            if not isinstance(item, dict):
                continue
            path = str(item.get("path") or "").strip()
            path_key = _attachment_path_key(path)
            if not path:
                continue
            try:
                size = max(0, int(item.get("size") or 0))
            except (TypeError, ValueError):
                size = 0
            if path_key in seen_paths:
                if item.get("purpose") == "output":
                    attachments[seen_paths[path_key]].update({
                        "path": path, "size": size,
                        "is_image": bool(item.get("isImage", item.get("is_image", False))),
                        "purpose": "output",
                    })
                continue
            seen_paths[path_key] = len(attachments)
            attachments.append({
                "path": path,
                "size": size,
                "is_image": bool(item.get("isImage", item.get("is_image", False))),
                "purpose": "output" if item.get("purpose") == "output" else "tool_result",
            })
    return attachments


def _attachment_path_key(value: str) -> str:
    """Compare deliverable paths in their own filesystem's case semantics.

    Drive-letter and UNC paths fold case like the Windows filesystems that
    serve them. A POSIX executor path keeps its case, so ``Report.txt`` and
    ``report.txt`` remain two deliverables; the restored chips apply the same
    split in workspace-path.ts.
    """
    normalized = posixpath.normpath(value.replace("\\", "/"))
    drive, separator, remainder = normalized.partition(":/")
    if separator and len(drive) == 1 and drive.isalpha():
        return f"{drive.lower()}:/{remainder.lower()}"
    if normalized.startswith("//"):
        return normalized.lower()
    return normalized


def _project_agent_message_event(
    turn_state: AgentTurnState,
    event_type: str,
    data: dict[str, Any],
) -> None:
    if is_sleep_item_event(event_type, data):
        turn_state.record_sleep_item(data, completed=event_type == "item.completed")
        return
    if event_type == "item.started":
        item = data.get("item") if isinstance(data.get("item"), dict) else {}
        if item.get("type") == "agent_message":
            turn_state.start_agent_message(
                str(item.get("id") or "agent-message"),
                {
                    key: item[key]
                    for key in ("phase", "visibility")
                    if item.get(key) is not None
                },
            )
        elif item.get("type") == "context_compaction":
            turn_state.record_context_compaction_item(item)
    elif event_type == "agent_message.delta":
        turn_state.append_agent_message_delta(
            str(data.get("item_id") or "agent-message"),
            str(data.get("delta") or ""),
            {
                key: data[key]
                for key in ("phase", "visibility")
                if data.get(key) is not None
            },
        )
    elif event_type == "item.completed":
        item = data.get("item") if isinstance(data.get("item"), dict) else {}
        if item.get("type") == "agent_message":
            turn_state.complete_agent_message(
                item,
                finish_reason=str(data.get("finish_reason") or ""),
                provider_raw=(
                    data.get("provider_raw")
                    if isinstance(data.get("provider_raw"), dict)
                    else None
                ),
            )
        elif item.get("type") == "context_compaction":
            turn_state.record_context_compaction_item(item)


def _empty_ui_agent_state() -> dict[str, Any]:
    return {"plan": None, "todos": [], "subagents": [], "agentProgress": []}


def _reset_ui_agent_state_snapshot(snapshot: Any) -> dict[str, Any]:
    next_snapshot = dict(snapshot or {}) if isinstance(snapshot, dict) else {}
    children = _coerce_ui_agent_state(next_snapshot.get(UI_AGENT_STATE_SNAPSHOT_KEY))["subagents"]
    next_snapshot[UI_AGENT_STATE_SNAPSHOT_KEY] = {**_empty_ui_agent_state(), "subagents": children}
    return next_snapshot


def _client_assistant_message_id(metadata: dict[str, Any] | None) -> str:
    raw = str((metadata or {}).get("assistant_message_id") or "").strip()
    if not raw:
        return ""
    if len(raw) > 128:
        return ""
    if not all(char.isalnum() or char in {"_", "-", ":", "."} for char in raw):
        return ""
    return raw


def _consume_previous_turn_aborted(session: Any, conversation_id: str = "") -> bool:
    conversation_id = str(conversation_id or "").strip()
    interrupted_conversations = getattr(session, "_interrupted_conversation_ids", None)
    if isinstance(interrupted_conversations, set) and conversation_id:
        if conversation_id in interrupted_conversations:
            interrupted_conversations.discard(conversation_id)
            return True
        return False
    previous_turn_aborted = bool(getattr(session, "_interrupted", False))
    session._interrupted = False
    return previous_turn_aborted


_LLM_ADAPTER_IDENTITY_FIELDS = (
    "api_key",
    "command_auth",
    "base_url",
    "small_fast_model",
    "reasoning_effort",
    "responses_reasoning_summary",
    "max_tokens",
    "wire_api",
    "responses_websocket",
    "proxy_mode",
    "prompt_cache_retention",
    "reasoning_effort_levels",
    "context_window",
    "context_window_source",
    "context_window_verified",
    "max_context_window",
    "max_context_window_source",
    "max_context_window_verified",
    "max_output_tokens",
    "max_output_tokens_source",
    "max_output_tokens_verified",
    "default_reasoning_effort",
    "default_reasoning_summary",
    "seed",
    "default_headers",
    "auth_header",
    "image_model",
    "image_size",
    "image_quality",
)


def _llm_settings_identity(value: Any) -> tuple[tuple[str, str], ...]:
    """Stable subset of LLM settings that changes adapter wire behavior.

    The effective model is already a separate cache-key dimension. Keeping it
    out of this subset lets a session reuse the correctly configured adapter
    when the saved default model changes but the active run still uses the same
    explicit model override.
    """
    if value is None:
        return ()
    items: list[tuple[str, str]] = []
    for key in _LLM_ADAPTER_IDENTITY_FIELDS:
        raw = value.get(key) if isinstance(value, dict) else getattr(value, key, "")
        if key == "base_url":
            normalized = str(raw or "").strip().rstrip("/")
        elif key == "wire_api":
            normalized = str(raw or "").strip().lower()
        elif isinstance(raw, str):
            normalized = raw.strip()
        else:
            normalized = raw
        items.append((key, repr(normalized)))
    return tuple(items)


def _llm_adapter_cache_key(
    *,
    config: Any,
    provider: str,
    model: str,
    model_runtime: Any | None = None,
) -> tuple[Any, ...]:
    return (
        str(provider or "").strip(),
        str(model or "").strip(),
        _llm_settings_identity(getattr(config, "llm", None)),
        (
            model_runtime.cache_identity(provider, model)
            if model_runtime is not None
            and callable(getattr(model_runtime, "cache_identity", None))
            else ()
        ),
    )


def _config_with_runtime_model_budget(
    config: Any,
    *,
    model_runtime: Any | None,
    provider: str,
    model: str,
) -> Any:
    return config_with_model_budget(
        config,
        model_runtime=model_runtime,
        provider=provider,
        model=model,
    )


def _runtime_get_provider(model_runtime: Any | None, provider_id: str) -> Any | None:
    """兼容仅实现目录读取方法（如 ModelCatalog）的轻量运行时替身。"""
    if model_runtime is None:
        return None
    getter = getattr(model_runtime, "get_provider", None)
    if callable(getter):
        return getter(provider_id)
    payload_getter = getattr(model_runtime, "provider_payload", None)
    if callable(payload_getter):
        try:
            payload = payload_getter(provider_id)
        except TypeError:
            payload = None
        if isinstance(payload, dict):
            return SimpleNamespace(source=str(payload.get("models_source") or "settings"))
    models_getter = getattr(model_runtime, "get_models", None)
    if callable(models_getter) and list(models_getter(provider_id)):
        return SimpleNamespace(source="settings")
    return None


def _upgrade_configured_provider_id(
    configured_provider: str,
    *,
    run_settings: dict[str, Any] | None,
    model_runtime: Any | None,
) -> str:
    """将内置默认 provider 名称升级为活跃独立服务卡 profile_id（若存在）。"""
    clean = str(configured_provider or "").strip().lower()
    if clean not in {"openai", "anthropic", "custom"} or not isinstance(run_settings, dict):
        return configured_provider
    active_id = get_active_provider_id(run_settings)
    if not active_id or active_id == clean:
        return configured_provider
    active_profile = get_provider_profile_settings(
        active_id,
        run_settings,
        resolve_credentials=False,
    )
    if (
        active_profile is not None
        and active_profile.get("provider") == clean
        and (model_runtime is None or _runtime_get_provider(model_runtime, active_id) is not None)
    ):
        return active_id
    return configured_provider


def _config_with_selected_builtin_provider(
    config: Any,
    provider: str,
    *,
    settings_data: dict[str, Any] | None,
    model_runtime: Any | None,
) -> Any:
    """Bind the selected built-in transport before applying conversation overrides."""
    if (
        model_runtime is not None
        or provider not in {"openai", "anthropic", "custom"}
        or provider == config.llm.provider
    ):
        return config

    # create_session_llm reuses config.llm for a matching provider. Relabelling
    # that object would retain the previous provider's endpoint and credentials.
    from backend.config import load_llm_settings

    snapshot = settings_data or {}
    section = snapshot.get("llm")
    selected = dict(section) if isinstance(section, dict) else {}
    selected["provider"] = provider
    return replace(config, llm=load_llm_settings({**snapshot, "llm": selected}))


def _provider_section_for_settings(
    provider_id: str,
    settings_data: dict[str, Any] | None,
) -> dict[str, Any] | None:
    """返回指定 provider_id 或内置槽位对应的非敏配置片段。"""
    if not isinstance(settings_data, dict):
        return None
    llm_block = settings_data.get("llm")
    clean = str(provider_id or "").strip().lower()
    if clean in {"openai", "anthropic", "custom"}:
        if isinstance(llm_block, dict) and isinstance(llm_block.get(clean), dict):
            return llm_block[clean]
        return None
    return get_provider_profile_settings(
        clean,
        settings_data,
        resolve_credentials=False,
    )


def _raise_if_custom_provider_unavailable(
    run_provider: str,
    *,
    available_models: list[str],
    models_source: str,
    config: Any,
    settings_data: dict[str, Any] | None,
    model_runtime: Any | None,
) -> None:
    """在自定义 provider 已被清空或无可用目录/端点时明确拒绝运行。"""
    if run_provider != "custom" or available_models:
        return
    base_url = str(getattr(getattr(config, "llm", None), "base_url", "") or "").strip()
    if models_source == "unavailable" and not base_url:
        raise RuntimeError(
            "provider_error_type=model: "
            "Selected provider 'custom' is no longer available or has been deleted. "
            "Please select another provider and model."
        )
    if isinstance(settings_data, dict):
        llm_block = settings_data.get("llm")
        raw_custom = llm_block.get("custom") if isinstance(llm_block, dict) else None
        has_custom_config = isinstance(raw_custom, dict) and _has_meaningful_provider_config(raw_custom)
        has_aws = getattr(getattr(config, "llm", None), "aws", None) is not None
        has_extension_custom = (
            model_runtime is not None
            and model_runtime.get_registered_provider_config("custom") is not None
        )
        if not base_url and not has_aws and not has_custom_config and not has_extension_custom:
            raise RuntimeError(
                "provider_error_type=model: "
                "Selected provider 'custom' is no longer available or has been deleted. "
                "Please select another provider and model."
            )


def _schedule_session_llm_close(session: Any, adapter: Any) -> None:
    close = getattr(adapter, "aclose", None)
    if not callable(close):
        return
    close_tasks = getattr(session, "_llm_close_tasks", None)
    if not isinstance(close_tasks, set):
        close_tasks = set()
        setattr(session, "_llm_close_tasks", close_tasks)
    try:
        task = asyncio.create_task(close())
    except RuntimeError:
        return
    close_tasks.add(task)

    def _closed(done: asyncio.Task[Any]) -> None:
        close_tasks.discard(done)
        try:
            done.result()
        except asyncio.CancelledError:
            pass
        except Exception:
            logger.debug("Failed to close retired LLM adapter", exc_info=True)

    task.add_done_callback(_closed)


def _release_session_llm_lease(
    session: Any,
    adapter_id: int,
    owner_task: asyncio.Task[Any],
) -> None:
    leases = getattr(session, "_llm_adapter_leases", None)
    if not isinstance(leases, dict):
        return
    owners = leases.get(adapter_id)
    if isinstance(owners, set):
        owners.discard(owner_task)
        if owners:
            return
    leases.pop(adapter_id, None)
    retired = getattr(session, "_retired_llm_adapters", None)
    adapter = retired.pop(adapter_id, None) if isinstance(retired, dict) else None
    if adapter is not None:
        _schedule_session_llm_close(session, adapter)


def _lease_session_llm_for_task(
    session: Any,
    adapter: Any,
    owner_task: asyncio.Task[Any] | None,
) -> None:
    """Keep an adapter alive until an explicitly owning task has ended.

    Foreground agent tasks normally call the current-task wrapper below.  A
    few session-owned maintenance jobs (memory consolidation in particular)
    run in a detached task but still use the session adapter.  They must hold
    the same lease, otherwise a provider/model refresh can retire and close
    the HTTP client while that background request is streaming.
    """

    if adapter is None or owner_task is None or owner_task.done():
        return
    leases = getattr(session, "_llm_adapter_leases", None)
    if not isinstance(leases, dict):
        leases = {}
        setattr(session, "_llm_adapter_leases", leases)
    adapter_id = id(adapter)
    owners = leases.setdefault(adapter_id, set())
    if owner_task in owners:
        return
    owners.add(owner_task)
    owner_task.add_done_callback(
        lambda done: _release_session_llm_lease(session, adapter_id, done)
    )


def _lease_session_llm_for_current_task(session: Any, adapter: Any) -> None:
    """Keep an adapter alive until the current Agent/command task ends."""

    try:
        current_task = asyncio.current_task()
    except RuntimeError:
        return
    _lease_session_llm_for_task(session, adapter, current_task)


def _activatable_tool_names(tool_registry: Any) -> list[str]:
    """Return selectable MiniCode tools while preserving registry order."""

    result: list[str] = []
    seen: set[str] = set()
    for raw_name in tool_registry.list_tools():
        name = str(raw_name).strip()
        if not name or name in seen:
            continue
        spec = tool_registry.get_tool_spec(name)
        if spec.exposure == "hidden":
            continue
        seen.add(name)
        result.append(name)
    return result


def _apply_thinking_level(adapter: Any, model: Any, requested: Any) -> str:
    """Apply the canonical clamped thinking level to the active adapter."""

    available = model_thinking_levels(model, adapter)
    requested_level = str(requested or "off").strip().lower()
    # MiniCode always clamps through getSupportedThinkingLevels(), including `off`.
    # A provider may explicitly map `off` to null, in which case MiniCode searches
    # upward for the first supported level instead of forcing an unsupported
    # sentinel onto the session.
    effective = clamp_model_thinking_level(requested_level, available)
    if not effective:
        effective = "off"
    return apply_model_thinking_level(adapter, model, effective)


def _clear_session_llm_cache(session: Any, *, conversation_id: str | None = None) -> None:
    cache = getattr(session, "_llm_adapter_cache", None)
    if isinstance(cache, dict):
        keys = list(cache) if conversation_id is None else [key for key in cache
            if (key[:2] == ("conversation", conversation_id) if conversation_id
                else not (len(key) == 3 and key[0] == "conversation"))]
        removed = [cache.pop(key) for key in keys]
        adapters = list({id(adapter): adapter for adapter in removed}.values())
        leases = getattr(session, "_llm_adapter_leases", None)
        retired = getattr(session, "_retired_llm_adapters", None)
        if not isinstance(retired, dict):
            retired = {}
            setattr(session, "_retired_llm_adapters", retired)
        for adapter in adapters:
            adapter_id = id(adapter)
            owners = leases.get(adapter_id) if isinstance(leases, dict) else None
            if isinstance(owners, set) and any(not task.done() for task in owners):
                retired[adapter_id] = adapter
                continue
            _schedule_session_llm_close(session, adapter)


def _get_or_create_session_llm(
    session: Any,
    *,
    config: Any,
    provider: str,
    model: str,
    model_runtime: Any | None = None,
    conversation_id: str = "",
) -> Any:
    cache = getattr(session, "_llm_adapter_cache", None)
    if not isinstance(cache, dict):
        # The cache must live on the session: it is what lets a later turn reuse
        # and eventually close this adapter. A local dict would leak it.
        cache = {}
        setattr(session, "_llm_adapter_cache", cache)
    key = _llm_adapter_cache_key(
        config=config,
        provider=provider,
        model=model,
        model_runtime=model_runtime,
    )
    if conversation_id:
        key = ("conversation", conversation_id, key)
    if key in cache:
        adapter = cache[key]
        _lease_session_llm_for_current_task(session, adapter)
        return adapter

    from backend.llm.model_registry import create_session_llm

    adapter = create_session_llm(
        config,
        model_override=model or None,
        provider_override=provider or None,
        model_runtime=model_runtime,
    )
    _clear_session_llm_cache(session, conversation_id=conversation_id)
    cache[key] = adapter
    _lease_session_llm_for_current_task(session, adapter)
    return adapter


async def _refresh_session_model_auth(
    session: Any,
    snapshot: ModelExecutionSnapshot,
    force: bool,
    owner_task: asyncio.Task,
) -> ModelExecutionSnapshot:
    """Rotate request auth without changing an admitted model's wire contract."""
    runtime = snapshot.model_runtime
    original = snapshot.llm.provider_adapter_spec
    if runtime is None or original is None:
        return snapshot
    await runtime.refresh_provider_auth(snapshot.provider, publish_snapshot=False, force=force)

    def refreshed_spec():
        current = runtime.resolve_adapter_spec(snapshot.provider, snapshot.model)
        return replace(original, api_key=current.api_key, base_url=current.base_url,
            headers=current.headers, env=current.env, auth_header=current.auth_header, request_auth=current.request_auth)

    spec = refreshed_spec()
    if force and spec == original:
        await runtime.refresh_oauth_credentials(snapshot.provider, publish_snapshot=False, force=True)
        spec = refreshed_spec()
    if spec == original:
        return snapshot

    from backend.services.llm_adapter_factory import _build_registered_provider_adapter

    adapter = _build_registered_provider_adapter(spec, network_policy=snapshot.config.application_network_policy)
    adapter.provider_adapter_spec = spec
    adapter._request_model_costs = snapshot.llm._request_model_costs
    _apply_thinking_level(adapter, snapshot.model_info, snapshot.thinking_level)
    # Auth replacements are run-owned, including child runs and paused cells.
    # Existing leases close them only after their final owner has finished.
    _lease_session_llm_for_task(session, adapter, owner_task)
    retired = getattr(session, "_retired_llm_adapters", None)
    if retired is None:
        retired = session._retired_llm_adapters = {}
    retired[id(adapter)] = adapter
    return replace(snapshot, llm=adapter)


def _coerce_ui_agent_state(value: Any) -> dict[str, Any]:
    state = _empty_ui_agent_state()
    if not isinstance(value, dict):
        return state
    if isinstance(value.get("plan"), dict) or value.get("plan") is None:
        state["plan"] = value.get("plan")
    if isinstance(value.get("todos"), list):
        state["todos"] = list(value["todos"])
    if isinstance(value.get("subagents"), list):
        state["subagents"] = list(value["subagents"])
    if isinstance(value.get("agentProgress"), list):
        state["agentProgress"] = list(value["agentProgress"])
    return state


def _normalized_plan_step(step: Any, index: int) -> dict[str, Any] | None:
    if not isinstance(step, dict):
        return None
    text = str(step.get("step") or "").strip()
    if not text:
        return None
    status = str(step.get("status") or "pending").strip()
    return {
        "step": text,
        "status": status if status in _PLAN_STEP_STATUSES else "pending",
    }


def _normalized_todo(todo: Any) -> dict[str, Any] | None:
    if not isinstance(todo, dict):
        return None
    todo_id = str(todo.get("id") or todo.get("todo_id") or "").strip()
    content = str(todo.get("content") or "").strip()
    status = str(todo.get("status") or "").strip()
    if not todo_id or not content or status not in _TODO_STATUSES:
        return None
    return {
        "id": todo_id,
        "content": content,
        "activeForm": str(todo.get("activeForm") or content),
        "status": status,
    }


def _upsert_by_id(items: list[Any], item: dict[str, Any]) -> list[dict[str, Any]]:
    item_id = str(item.get("id") or "").strip()
    normalized_items = [existing for existing in items if isinstance(existing, dict)]
    for index, existing in enumerate(normalized_items):
        if str(existing.get("id") or "").strip() == item_id:
            normalized_items[index] = {**existing, **item}
            return normalized_items
    return [*normalized_items, item]


def _subagent_summary(data: dict[str, Any]) -> str:
    for key in ("summary", "prompt", "current_activity", "detail"):
        value = str(data.get(key) or "").strip()
        if not value:
            continue
        return value
    return ""


def _subagent_completion_progress(data: dict[str, Any], *, locale: str | None = None) -> AgentEvent:
    """Project a real child terminal event at its place in the parent stream."""
    record = data.get("record") or data.get("snapshot") or {}
    result = data.get("result") or {}
    subagent_id = str(data["subagent_id"])
    identity = str(record.get("agent_path") or data.get("agent_path") or subagent_id)
    path_name = identity.rsplit("/", 1)[-1] if "/" in identity else ""
    path_name = path_name.replace("_", " ")
    path_name = path_name[:1].upper() + path_name[1:]
    name = str(
        record.get("teammate_name") or data.get("teammate_name")
        or path_name
        or record.get("agent_type") or data.get("role") or "Agent"
    )
    raw_status = str(data.get("status") or result.get("status") or "completed")
    if raw_status in {"cancelled", "interrupted"}:
        status, subagent_status, message_code = "partial", "cancelled", "ws.subagent.status_cancelled"
    elif raw_status == "partial" or data.get("timed_out") or result.get("timed_out"):
        status, subagent_status, message_code = "partial", "partial", "ws.subagent.status_partial"
    elif raw_status in {"error", "failed"} or data.get("error") or result.get("error"):
        status, subagent_status, message_code = "failed", "error", "ws.subagent.status_failed"
    else:
        status, subagent_status, message_code = "completed", "done", "ws.subagent.status_completed"
    mailbox_epoch = int(record.get("mailbox_epoch") or data.get("mailbox_epoch") or 0)
    progress = AgentEvent.progress(
        t_api(message_code, locale=locale, name=name),
        id=f"subagent-completed:{subagent_id}:{mailbox_epoch}",
        stage="status",
        phase="subagent",
        status=status,
        label=name,
        subagent_id=subagent_id,
        subagent_name=name,
        subagent_identity=identity,
        subagent_status=subagent_status,
    )
    completed_at = result.get("completed_at") or record.get("completed_at")
    progress.data["timestamp"] = (
        datetime.fromtimestamp(completed_at / 1000, UTC).isoformat()
        if isinstance(completed_at, (int, float))
        else datetime.now(UTC).isoformat()
    )
    for key in ("conversation_id", "message_id", "turn_id", "task_id"):
        if key in data:
            progress.data[key] = data[key]
    return progress


_UI_AGENT_STATE_HANDLER = Callable[[dict[str, Any], dict[str, Any]], dict[str, Any] | None]


def _project_turn_plan(state: dict[str, Any], data: dict[str, Any]) -> dict[str, Any] | None:
    raw_steps = data.get("plan")
    if not isinstance(raw_steps, list):
        return None
    steps = [
        normalized
        for index, step in enumerate(raw_steps)
        if (normalized := _normalized_plan_step(step, index)) is not None
    ]
    state["plan"] = {
        "threadId": str(data.get("thread_id") or data.get("conversation_id") or ""),
        "turnId": str(data.get("turn_id") or ""),
        "plan": steps,
        **({"explanation": str(data.get("explanation"))} if data.get("explanation") else {}),
    }
    return state


def _project_task_update(state: dict[str, Any], data: dict[str, Any]) -> dict[str, Any] | None:
    if isinstance(data.get("session"), dict):
        return None
    if isinstance(data.get("todos"), list):
        state["todos"] = [
            todo
            for raw in data["todos"]
            if (todo := _normalized_todo(raw)) is not None
        ]
        return state
    todo = _normalized_todo(data)
    if todo is None:
        return None
    state["todos"] = _upsert_by_id(list(state.get("todos") or []), todo)
    return state


def _subagent_ui_metadata(data: dict[str, Any]) -> dict[str, Any]:
    """Keep user-facing identity and relationships in the durable UI projection."""
    record = data.get("record") or data.get("snapshot") or {}
    source = {**record, **data}
    fields = {
        "agent_path": "agentPath", "mailbox_epoch": "mailboxEpoch",
        "parent_run_id": "parentRunId", "task_id": "taskId", "turn_id": "turnId",
        "model": "model", "provider": "provider", "reasoning_effort": "reasoningEffort",
        "source_spawn_version": "sourceSpawnVersion",
        "objective": "objective", "depends_on": "dependsOn", "blocked_by": "blockedBy",
        "background": "background", "read_only": "readOnly", "write_scope": "writeScope",
        "current_activity": "currentActivity", "waiting_on": "waitingOn",
        "current_tool": "currentTool", "iteration": "iteration",
        "last_progress_at": "lastProgressAt", "needs_input": "needsInput",
        "teammate_name": "teammateName", "display_name": "displayName", "team_name": "teamName",
        "accepted_at": "acceptedAt", "started_at": "startedAt", "completed_at": "completedAt",
        "last_assistant_message_at": "lastAssistantMessageAt", "recency_at": "recencyAt",
        "workspace_root": "workspaceRoot",
        "awaiting_plan_approval": "awaitingPlanApproval", "active_plan_request_id": "activePlanRequestId",
        "is_idle": "isIdle", "cleanup_pending": "cleanupPending", "cleanup_reason": "cleanupReason",
    }
    metadata = {target: source[key] for key, target in fields.items() if key in source}
    # Lifecycle envelopes supply empty parent IDs and a default task ID. The
    # durable record owns identity; absence in a refresh is not a reparenting.
    for key in ("agent_path", "parent_run_id", "task_id", "turn_id", "objective", "teammate_name", "team_name"):
        value = record.get(key) or data.get(key)
        if value:
            metadata[fields[key]] = value
        else:
            metadata.pop(fields[key], None)
    if "parentRunId" not in metadata and data.get("parent_id"):
        metadata["parentRunId"] = data["parent_id"]
    return metadata


def _newer_subagent_ui_incarnation(existing: dict[str, Any], incoming: dict[str, Any]) -> bool:
    return bool(existing.get("agentPath") and incoming.get("agentPath")
                and isinstance(existing.get("mailboxEpoch"), int) and isinstance(incoming.get("mailboxEpoch"), int)
                and incoming["mailboxEpoch"] > existing["mailboxEpoch"])


def _project_subagent_start(state: dict[str, Any], data: dict[str, Any]) -> dict[str, Any] | None:
    subagent_id = str(data.get("subagent_id") or "").strip()
    if not subagent_id:
        return None
    existing = next((row for row in state["subagents"] if row.get("id") == subagent_id), None)
    if existing and existing.get("status") in {"done", "partial", "cancelled", "error"} and not _newer_subagent_ui_incarnation(existing, _subagent_ui_metadata(data)):
        return state
    state["subagents"] = _upsert_by_id(list(state.get("subagents") or []), {
        "id": subagent_id,
        "role": str(data.get("role") or "subagent"),
        "status": "running",
        "summary": str(data.get("prompt") or ""),
        **({"parentRunId": str(data.get("parent_run_id"))} if data.get("parent_run_id") is not None else {}),
        **({"turnId": str(data.get("turn_id"))} if data.get("turn_id") else {}),
        **_subagent_ui_metadata(data),
    })
    return state


def _project_subagent_progress(state: dict[str, Any], data: dict[str, Any]) -> dict[str, Any] | None:
    subagent_id = str(data.get("subagent_id") or "").strip()
    if not subagent_id:
        return None
    existing_subagent = next(
        (item for item in state.get("subagents", [])
         if isinstance(item, dict) and str(item.get("id") or "") == subagent_id),
        None,
    )
    if isinstance(existing_subagent, dict) and str(existing_subagent.get("status") or "") in {
        "done", "partial", "cancelled", "error",
    } and not _newer_subagent_ui_incarnation(existing_subagent, _subagent_ui_metadata(data)):
        return state
    summary = _subagent_summary(data)
    reported_status = str(data.get("status") or "running")
    state["subagents"] = _upsert_by_id(list(state.get("subagents") or []), {
        "id": subagent_id,
        "role": str((existing_subagent or {}).get("role") or "subagent"),
        "status": reported_status if reported_status in {"pending", "running", "blocked"} else "running",
        **({"summary": summary} if summary else {}),
        **({"iteration": data.get("iteration")} if isinstance(data.get("iteration"), int) else {}),
        **({"maxIterations": data.get("max_iterations")} if isinstance(data.get("max_iterations"), int) else {}),
        **({"currentTool": str(data.get("tool_name"))} if data.get("tool_name") is not None else {}),
        **({"detail": str(data.get("detail"))} if data.get("detail") is not None else {}),
        **({"currentActivity": str(data.get("current_activity"))} if data.get("current_activity") is not None else {}),
        **({"waitingOn": str(data.get("waiting_on"))} if data.get("waiting_on") is not None else {}),
        **({"lastProgressAt": data.get("last_progress_at")} if isinstance(data.get("last_progress_at"), int) else {}),
        **_subagent_ui_metadata(data),
    })
    return state


def _project_subagent_done(state: dict[str, Any], data: dict[str, Any]) -> dict[str, Any] | None:
    subagent_id = str(data.get("subagent_id") or "").strip()
    if not subagent_id or subagent_id == "parallel-batch":
        return None
    raw_status = str(data.get("status") or "completed").strip().lower()
    event_error = data.get("error") if isinstance(data.get("error"), str) else ""
    status = (
        "partial" if raw_status == "partial"
        else "cancelled" if raw_status in {"cancelled", "interrupted"}
        else "error" if event_error.strip() or raw_status in {"error", "failed"}
        else "done"
    )
    result = data.get("result") if isinstance(data.get("result"), dict) else {}
    record = (
        data.get("record")
        if isinstance(data.get("record"), dict)
        else data.get("snapshot")
        if isinstance(data.get("snapshot"), dict)
        else {}
    )
    result_content = str(result.get("content") or data.get("summary") or "").strip()
    result_error = str(result.get("error") or event_error or "").strip()
    state["subagents"] = _upsert_by_id(list(state.get("subagents") or []), {
        "id": subagent_id,
        "role": str(record.get("agent_type") or record.get("role") or "subagent"),
        "status": status if status in _SUBAGENT_STATUSES else "done",
        **({"cleanupPending": data.get("cleanup_pending", record.get("cleanup_pending"))}
           if isinstance(data.get("cleanup_pending", record.get("cleanup_pending")), bool) else {}),
        **({"cleanupReason": str(data.get("cleanup_reason", record.get("cleanup_reason")) or "")}
           if "cleanup_reason" in data or "cleanup_reason" in record else {}),
        "summary": str(event_error or data.get("summary") or ""),
        "resultAvailable": bool(result_content or result_error),
        **({"resultContent": result_content} if result_content else {}),
        **({"resultError": result_error} if result_error else {}),
        **({"durationMs": data.get("duration_ms")} if isinstance(data.get("duration_ms"), int) else {}),
        **({"iteration": data.get("iterations")} if isinstance(data.get("iterations"), int) else {}),
        **({"toolCallCount": data.get("tool_call_count")} if isinstance(data.get("tool_call_count"), int) else {}),
        **({"terminationReason": str(data.get("termination_reason"))} if data.get("termination_reason") is not None else {}),
        **({"terminationInitiator": str(data.get("initiator"))} if data.get("initiator") is not None else {}),
        **({"checkpointId": str(record.get("checkpoint_id"))} if record.get("checkpoint_id") else {}),
        **({"objective": str(record.get("objective"))} if record.get("objective") else {}),
        **({"parentRunId": str(record.get("parent_run_id"))} if record.get("parent_run_id") else {}),
        **({"turnId": str(data.get("turn_id"))} if data.get("turn_id") else {}),
        **_subagent_ui_metadata(data),
    })
    return state


def _project_agent_progress(state: dict[str, Any], data: dict[str, Any]) -> dict[str, Any] | None:
    stage = str(data.get("stage") or "").strip()
    status = str(data.get("status") or "").strip()
    progress_id = str(data.get("id") or "").strip()
    message = str(data.get("message") or "").strip()
    if not progress_id or not message or stage not in _PROGRESS_STAGES or status not in _PROGRESS_STATUSES:
        return None
    if data.get("visibility") == "debug":
        # Debug provider completion closes the internal retry row without
        # leaving a stale running item in the durable UI snapshot. Other debug
        # progress remains non-persisted as before.
        provider_state = str(data.get("provider_state") or data.get("providerState") or "").strip().lower()
        if (
            progress_id.startswith("provider:")
            and (status == "completed" or provider_state == "completed")
        ):
            previous = list(state.get("agentProgress") or [])
            next_progress = [
                item for item in previous
                if not (isinstance(item, dict) and str(item.get("id") or "") == progress_id)
            ]
            if len(next_progress) != len(previous):
                next_state = dict(state)
                next_state["agentProgress"] = next_progress
                return next_state
        return None
    existing_progress = next(
        (item for item in state.get("agentProgress", [])
         if isinstance(item, dict) and str(item.get("id") or "") == progress_id),
        None,
    )
    provider_progress = progress_id.startswith("provider:")
    provider_retry_progress = provider_progress and any(
        key in data or key in (existing_progress or {})
        for key in (
            "retry_attempt",
            "max_retries",
            "retryAttempt",
            "maxRetries",
            "provider_state",
            "providerState",
        )
    )
    if provider_progress and isinstance(existing_progress, dict):
        previous_retry_attempt = existing_progress.get("retryAttempt")
        incoming_retry_attempt = data.get("retry_attempt")
        incoming_provider_state = data.get("provider_state", data.get("providerState"))
        lifecycle_regressed = provider_progress_lifecycle_regressed(
            previous_status=existing_progress.get("status"),
            incoming_status=status,
            previous_retry_attempt=(
                previous_retry_attempt
                if isinstance(previous_retry_attempt, int)
                and not isinstance(previous_retry_attempt, bool)
                else None
            ),
            incoming_retry_attempt=(
                incoming_retry_attempt
                if isinstance(incoming_retry_attempt, int)
                and not isinstance(incoming_retry_attempt, bool)
                else None
            ),
            previous_provider_state=existing_progress.get("providerState"),
            incoming_provider_state=incoming_provider_state,
        )
        if lifecycle_regressed:
            # A provider row is a terminal/liveness fence. Delayed frames
            # from an older attempt are diagnostic-only and must not
            # rewrite the persisted snapshot (including retry counters).
            return state
    elif (
        isinstance(existing_progress, dict)
        and str(existing_progress.get("status") or "")
        in {"completed", "failed", "partial"}
        and status not in {"completed", "failed", "partial"}
    ):
        return state
    # Provider retry detail is a live status line, not an event history.
    # Replace it on each update so five retries do not produce one giant
    # stale string.  Other progress kinds retain their existing merge
    # behavior for compatibility with their cumulative diagnostics.
    detail = (
        str(data.get("detail") or "").strip()
        if provider_retry_progress
        else merge_provider_activity_detail(
            existing_progress.get("detail")
            if isinstance(existing_progress, dict)
            else "",
            data.get("detail"),
        )
    )
    # A provider retry ladder is one logical activity. Keep the first
    # frame's timestamp as its start time when refreshing the persisted UI
    # snapshot; replacing it with ``now`` makes the row jump after every
    # retry and again after reconnect hydration.
    progress_timestamp = (
        existing_progress.get("timestamp")
        if (
            isinstance(existing_progress, dict)
            and provider_progress
            and isinstance(existing_progress.get("timestamp"), int)
            and existing_progress.get("timestamp") >= 0
        )
        else int(datetime.fromisoformat(str(data["timestamp"])).timestamp() * 1000)
        if data.get("subagent_id") and data.get("timestamp")
        else int(time.time() * 1000)
    )
    incoming_provider_state = data.get("provider_state", data.get("providerState"))
    entry = {
        "type": "progress",
        "id": progress_id,
        "stage": stage,
        **({"phase": str(data.get("phase"))} if data.get("phase") is not None else {}),
        "status": status,
        "message": message,
        **({"label": str(data.get("label"))} if data.get("label") is not None else {}),
        **({"summary": str(data.get("summary"))} if data.get("summary") is not None else {}),
        **({"visibility": str(data.get("visibility"))} if data.get("visibility") is not None else {}),
        **({"detail": detail} if detail else {}),
        **({"toolCallId": str(data.get("tool_call_id"))} if data.get("tool_call_id") is not None else {}),
        **({"toolName": str(data.get("tool_name"))} if data.get("tool_name") is not None else {}),
        **({"groupId": str(data.get("group_id"))} if data.get("group_id") is not None else {}),
        **({"stepId": str(data.get("step_id"))} if data.get("step_id") is not None else {}),
        **({"count": data.get("count")} if isinstance(data.get("count"), int) else {}),
        **({"retryAttempt": data.get("retry_attempt")} if isinstance(data.get("retry_attempt"), int) else {}),
        **({"maxRetries": data.get("max_retries")} if isinstance(data.get("max_retries"), int) else {}),
        **({"retryAfterMs": data.get("retry_after_ms")} if isinstance(data.get("retry_after_ms"), int) else {}),
        **({"statusCode": data["status_code"]} if data.get("status_code") is not None else {}),
        **({"providerErrorCode": data["provider_error_code"]} if data.get("provider_error_code") else {}),
        **({"errorMessage": str(data.get("error_message"))} if data.get("error_message") is not None else {}),
        **({"operationId": str(data.get("operation_id"))} if data.get("operation_id") is not None else {}),
        **({"providerState": str(incoming_provider_state).strip()} if incoming_provider_state is not None else {}),
        **({"iterationId": str(data.get("iteration_id"))} if data.get("iteration_id") is not None else {}),
        **({"subagentId": str(data.get("subagent_id"))} if data.get("subagent_id") else {}),
        **({"subagentName": str(data.get("subagent_name"))} if data.get("subagent_name") else {}),
        **({"subagentIdentity": str(data.get("subagent_identity"))} if data.get("subagent_identity") else {}),
        **({"subagentStatus": str(data.get("subagent_status"))} if data.get("subagent_status") else {}),
        "timestamp": progress_timestamp,
    }
    if provider_progress and isinstance(existing_progress, dict):
        for source_key, target_key in (
            ("retry_attempt", "retryAttempt"),
            ("max_retries", "maxRetries"),
            ("count", "count"),
        ):
            incoming_value = data.get(source_key)
            previous_value = existing_progress.get(target_key)
            if (
                isinstance(incoming_value, int)
                and not isinstance(incoming_value, bool)
                and isinstance(previous_value, int)
                and not isinstance(previous_value, bool)
            ):
                entry[target_key] = max(previous_value, incoming_value)
        if isinstance(incoming_provider_state, str) and incoming_provider_state.strip():
            entry["providerState"] = incoming_provider_state.strip()
    merged_progress = _upsert_by_id(list(state.get("agentProgress") or []), entry)
    if provider_retry_progress:
        current = next(item for item in merged_progress if item["id"] == progress_id)
        for key in ("statusCode", "providerErrorCode"):
            if key not in entry:
                current.pop(key, None)
    state["agentProgress"] = merged_progress[-80:]
    return state


_UI_AGENT_STATE_HANDLERS: dict[str, _UI_AGENT_STATE_HANDLER] = {
    "turn.plan.updated": _project_turn_plan,
    "task.update": _project_task_update,
    "subagent.start": _project_subagent_start,
    "subagent.progress": _project_subagent_progress,
    "subagent.done": _project_subagent_done,
    "agent.progress": _project_agent_progress,
}
if set(_UI_AGENT_STATE_HANDLERS) != _UI_AGENT_STATE_EVENT_TYPES:
    raise RuntimeError(
        "UI agent-state event registry is incomplete: "
        f"expected={sorted(_UI_AGENT_STATE_EVENT_TYPES)!r} "
        f"actual={sorted(_UI_AGENT_STATE_HANDLERS)!r}"
    )


def _ui_agent_state_for_event(current: Any, event_type: str, data: dict[str, Any]) -> dict[str, Any] | None:
    handler = _UI_AGENT_STATE_HANDLERS.get(event_type)
    if handler is None:
        return None
    state = _coerce_ui_agent_state(current)
    if event_type in {"subagent.start", "subagent.progress", "subagent.done"}:
        existing = next((row for row in state["subagents"] if row.get("id") == data.get("subagent_id")), None)
        incoming = _subagent_ui_metadata(data)
        if existing and existing.get("agentPath") and incoming.get("agentPath") and isinstance(existing.get("mailboxEpoch"), int) and isinstance(incoming.get("mailboxEpoch"), int):
            if incoming["mailboxEpoch"] < existing["mailboxEpoch"] or incoming["agentPath"] != existing["agentPath"]:
                return state
            if incoming["mailboxEpoch"] > existing["mailboxEpoch"]:
                # A resume keeps the thread history, but the previous execution
                # result must not masquerade as this incarnation's completion.
                state["subagents"] = [
                    {**row, "resultAvailable": False, "resultContent": None, "resultError": None,
                     "completedAt": None, "durationMs": None, "toolCallCount": None,
                     "terminationReason": None, "terminationInitiator": None, "checkpointId": None}
                    if row.get("id") == existing["id"] else row
                    for row in state["subagents"]
                ]
    return handler(state, data)


def _reconcile_ui_agent_state_with_runtime(
    current: Any,
    *,
    runtime: Any,
    conversation_id: str,
) -> tuple[dict[str, Any], bool]:
    """Refresh persisted child rows from the durable agent runtime.

    MiniCode restores child threads from authoritative thread items instead of
    trusting a cached presentation row. MiniCode resumes from the child
    transcript/metadata for the same reason. MiniCode's ``ui_agent_state`` is
    only a projection, so a terminal durable child must win over a stale
    ``running`` row after reconnect or conversation switching.
    """

    from backend.services.subagent_service import build_subagent_status_event

    state = _coerce_ui_agent_state(current)
    changed = False
    inventory = runtime.list_runs(conversation_id=conversation_id, include_subagents=True, include_swarm=False)
    owned_ids = {
        str(record["subagent_id"])
        for record in inventory.get("subagents", [])
        if record.get("subagent_id")
    }
    # Seed from the durable runtime inventory as well: older UI snapshots only
    # retained twenty rows and cannot themselves recover the omitted children.
    candidate_ids = list(dict.fromkeys([
        *(str(row.get("id") or "") for row in state["subagents"] if isinstance(row, dict) and row.get("id")),
        *(str(record["subagent_id"]) for record in inventory.get("subagents", []) if record.get("subagent_id")),
    ]))
    for subagent_id in candidate_ids:
        try:
            subagent_snapshot = runtime.get_subagent_snapshot(
                subagent_id,
                include_result=True,
            )
        except Exception:
            logger.debug(
                "Failed to inspect durable subagent %s while reconciling conversation %s",
                subagent_id,
                conversation_id,
                exc_info=True,
            )
            continue
        if not isinstance(subagent_snapshot, dict):
            continue

        parent_run_id = str(subagent_snapshot.get("parent_run_id") or "").strip()
        parent_run = runtime.get_run(parent_run_id) if parent_run_id else None
        if subagent_id not in owned_ids and (
            parent_run is None
            or str(getattr(parent_run, "conversation_id", "") or "").strip()
            != str(conversation_id or "").strip()
        ):
            continue

        event = build_subagent_status_event(
            subagent_id,
            subagent_snapshot,
            conversation_id=conversation_id,
        )
        next_state = _ui_agent_state_for_event(state, event.type, dict(event.data))
        if next_state is None or next_state == state:
            continue
        state = next_state
        changed = True
    return state, changed


def _merge_conversation_snapshot_metadata(snapshot: dict[str, Any], source_snapshot: Any) -> dict[str, Any]:
    if isinstance(source_snapshot, dict):
        # ContextBuilder exports model-context fields. Conversation/session
        # ownership metadata (Plan slug/reference, UI projection revisions,
        # scheduled-task provenance, etc.) must be merged across that replace.
        for key, value in source_snapshot.items():
            if key not in MODEL_CONTEXT_SNAPSHOT_KEYS:
                snapshot[key] = value
    return snapshot


async def _commit_automatic_compaction(
    repository: Any,
    *,
    conversation_id: str,
    context_builder: Any,
    summary: str,
    projection_lock: asyncio.Lock | None = None,
    window_receipt: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Durably replace context before a compacted loop may continue."""

    summary_text = str(summary or "").strip()
    async def _commit() -> dict[str, Any]:
        saved_snapshot = context_builder.export_snapshot()
        read_projection = getattr(repository, "get_projection_context", None)
        if callable(read_projection):
            projection = await asyncio.to_thread(read_projection, conversation_id)
        else:
            latest = await asyncio.to_thread(repository.get_conversation, conversation_id)
            projection = (getattr(latest, "revision", 0), latest.context_snapshot) if latest is not None else None
        if projection is None:
            raise RuntimeError(
                "conversation disappeared while committing automatic compaction"
            )
        revision, previous_snapshot = projection
        if not summary_text:
            from backend.agent.context_window import is_context_window_rollover
            advanced = is_context_window_rollover(previous_snapshot, saved_snapshot)
            if not advanced and window_receipt is not None:
                # A partial UI projection may already have persisted this
                # exact replacement. The core receipt still has to prove the
                # archived advance; an old empty compact is not a receipt.
                advanced = (
                    window_receipt == saved_snapshot.get("context_window_state")
                    and previous_snapshot.get("context_window_state") == window_receipt
                    and is_context_window_rollover({}, saved_snapshot)
                )
            if not advanced:
                raise RuntimeError("automatic compaction produced no durable summary or new context window")
        # The repository owns the immutable projection. Detach only the
        # metadata carried into the returned snapshot, not the old transcript.
        metadata = _merge_conversation_snapshot_metadata({}, previous_snapshot)
        saved_snapshot.update(deepcopy(metadata))
        from backend.ws.compaction_coordinator import rebase_turn_admissions_after_compaction

        rebase_turn_admissions_after_compaction(previous_snapshot, saved_snapshot)
        commit = getattr(repository, "commit_compaction", None)
        if not callable(commit):
            raise RuntimeError("conversation repository has no canonical compaction commit")
        committed = await to_thread_cancel_safe(
            commit,
            conversation_id,
            context_snapshot=saved_snapshot,
            state="compacted",
            summary=summary_text,
            expected_revision=max(0, int(revision or 0)),
        )
        if committed is None:
            raise RuntimeError(
                "conversation disappeared while committing automatic compaction"
            )
        return saved_snapshot

    if projection_lock is None:
        return await _commit()
    async with projection_lock:
        return await _commit()


@dataclass(frozen=True)
class AgentRunRequest:
    config: AppConfig
    workspace_root: Path | None
    model_selection: dict
    selected_provider: str
    selected_model: str
    provider_override: bool
    model_override: bool
    agent_mode: str
    permission: Any
    tool_registry: Any
    skill_manager: Any
    skill_executor: Any
    mcp_manager: Any
    memory_manager: Any
    skill_snapshot_pending: bool = False
    turn_settings: PreparedTurnSettings | None = None


def is_plan_collaboration_mode(
    metadata: Mapping[str, Any] | None = None,
    *,
    start_request: AgentRunRequest | None = None,
    conversation: Any = None,
) -> bool:
    """Resolve whether a WS turn runs in conversational Plan mode."""
    meta = metadata if isinstance(metadata, Mapping) else {}
    raw_collab_mode = str(meta.get("collaboration_mode") or "").strip().lower()
    if raw_collab_mode == "plan":
        return True
    if meta.get("code_review"):
        return False
    raw_agent_mode = str(meta.get("agent_mode") or "").strip().lower()
    if not raw_agent_mode and start_request is not None:
        raw_agent_mode = str(getattr(start_request, "agent_mode", "") or "").strip().lower()
    if not raw_agent_mode and conversation is not None:
        raw_agent_mode = str(getattr(conversation, "agent_mode", "") or "").strip().lower()
    if raw_agent_mode == "subagent":
        raw_agent_mode = str(meta.get("agent_role") or "").removeprefix("subagent:").strip().lower()
    return raw_agent_mode == "plan"


class SessionAgentRunnerMixin:
    """Agent run logic for WebSocketSession.

    Depends on session attributes: ws, query_engine, conversation_repo,
    context_builder, permission_checker, permission_context, config,
    llm, artifact_store, tool_registry, skill_manager,
    approval handling, run ownership, interruption state, and related session
    services.
    """

    def capture_agent_run_request(self, conversation_id: str, *, turn_settings: PreparedTurnSettings | None = None,
            config: AppConfig | None = None) -> AgentRunRequest:
        """Resolve window-dependent inputs before handing startup to the registered run."""
        conversation = self.conversation_repo.get_conversation_summary(conversation_id)
        if conversation is None:
            raise ValueError(f"Conversation '{conversation_id}' was not found")
        if (not conversation.execution_cwd or conversation.permission_mode == "plan"
                or turn_settings is not None and turn_settings.permission_mode == "plan"):
            conversation = self.conversation_repo.get_conversation(conversation_id)
            if conversation is None:
                raise ValueError(f"Conversation '{conversation_id}' was not found")
        if turn_settings is None:
            cwd = conversation.execution_cwd or str(Path.cwd().resolve())
            turn_settings = PreparedTurnSettings(workspace_revision=conversation.workspace_binding_revision,
                execution_cwd=cwd if not conversation.execution_cwd else "",
                legacy_scope_cwd=cwd if not conversation.workspace_root and not conversation.projectless_output_dir else "")
        conversation = turn_settings.preview(conversation)
        root = self.session_lifecycle.workspace_root_for_conversation(conversation)
        config = capture_model_config(config if config is not None else load_config(cwd=root))
        if conversation.permission_mode == "plan":
            from backend.agent.plans import (
                PLAN_SLUG_KEY, generate_plan_slug, get_plan_file_path, get_plans_directory, plan_slug_from_snapshot,
            )

            plan_settings = config.config_layer_stack.effective_config() if config.config_layer_stack is not None else {}
            slug = plan_slug_from_snapshot(conversation.context_snapshot) or generate_plan_slug(root,
                plans_directory=get_plans_directory(root, settings=plan_settings, create=False))
            plan_path = get_plan_file_path(slug, root, settings=plan_settings, create_directory=False)
            turn_settings = replace(turn_settings or PreparedTurnSettings(), plan_slug=slug, plan_path=plan_path)
            conversation = replace(conversation, context_snapshot={**conversation.context_snapshot, PLAN_SLUG_KEY: slug})
        skills = self.skill_manager
        from backend.skills.manager import SkillManager
        skill_snapshot_pending = isinstance(skills, SkillManager)
        if isinstance(skills, SkillManager):
            # Capture the host-owned inventory synchronously, but discover the
            # turn's workspace files on a worker while history is hydrating.
            host_skills = skills
            skills = host_skills.clone_host_catalog()
            skills._is_snapshot = host_skills._is_snapshot
            skills.runtime_roots = None
        active = conversation_id == self.active_conversation_id
        return AgentRunRequest(config=config, workspace_root=root,
            model_selection=deepcopy(conversation.model_selection),
            selected_provider=str(self.provider or "") if active else "",
            selected_model=str(self.selected_model or "") if active else "",
            provider_override=bool(self._provider_override_active) if active else False,
            model_override=bool(self._model_override_active) if active else False,
            agent_mode=conversation.agent_mode,
            permission=self.permission_context_for_conversation(conversation, source="agent.run"),
            tool_registry=self._conversation_tool_registry(conversation_id, workspace_root=root, config=config).fork(),
            skill_manager=skills, skill_executor=self.skill_executor,
            mcp_manager=self._mcp_manager_for_workspace(root), memory_manager=self.memory_manager,
            skill_snapshot_pending=skill_snapshot_pending, turn_settings=turn_settings)

    async def _publish_admitted_turn_settings(self, conversation_id: str, settings: PreparedTurnSettings) -> None:
        if (settings.permission_mode is None and settings.workspace_binding is None
                and not settings.execution_cwd and not settings.legacy_scope_cwd and not settings.plan_slug):
            return
        manager = self.ws_manager
        async with AsyncExitStack() as scope:
            await scope.enter_async_context(self.conversation_lifecycle_lock())
            if manager is not None:
                await scope.enter_async_context(manager.conversation_resource_scope((conversation_id,)))
            current = await to_thread_cancel_safe(self.conversation_repo.get_conversation, conversation_id)
            if current is None:
                raise RuntimeError("The admitted conversation disappeared while publishing its settings")
            if (settings.legacy_scope_cwd and current.execution_cwd == settings.legacy_scope_cwd
                    and not current.workspace_root and not current.projectless_output_dir):
                await to_thread_cancel_safe(self.session_lifecycle.share_execution_attachments, current)
            permission_applied = (settings.permission_mode is not None
                and current.permission_mode_revision == settings.permission_revision + 1
                and current.permission_mode == settings.permission_mode)
            workspace_applied = (settings.workspace_binding is not None
                and current.workspace_binding_revision == settings.workspace_revision + 1
                and all(getattr(current, key) == value for key, value in settings.workspace_binding.items()))
            cwd_applied = (bool(settings.execution_cwd) and settings.workspace_binding is None
                and current.workspace_binding_revision == settings.workspace_revision + 1
                and current.execution_cwd == settings.execution_cwd)
            from backend.agent.plans import plan_slug_from_snapshot

            plan_applied = (bool(settings.plan_slug) and current.permission_mode == "plan"
                and plan_slug_from_snapshot(current.context_snapshot) == settings.plan_slug)
            if not (permission_applied or workspace_applied or cwd_applied or plan_applied):
                return
            if workspace_applied:
                await to_thread_cancel_safe(self.conversation_repo._prepend_sidebar_occurrence, current, recent=False)
            sessions = manager.resource_sessions() if manager is not None else (self,)
            store_identity = self.conversation_repo.store_instance_id()
            for owner in sessions:
                lifecycle = owner.session_lifecycle
                if (owner.active_conversation_id != conversation_id
                        or owner.conversation_repo.store_instance_id() != store_identity
                        or lifecycle._foreground_navigation_pending
                        and lifecycle._foreground_navigation_target_id != conversation_id):
                    continue
                with lifecycle.bind_foreground_navigation(lifecycle._foreground_navigation_receipt):
                    if workspace_applied:
                        activated = await lifecycle.activate_workspace_path(current.execution_cwd,
                            announce=False, conversation_id=conversation_id, project_root=current.workspace_root,
                            prepared_context=settings.workspace_context if owner is self else None)
                        if not lifecycle.foreground_navigation_is_current():
                            continue
                        lifecycle.record_workspace_activation(conversation_id, activated)
                    elif cwd_applied:
                        lifecycle.workspace_root = Path(current.execution_cwd)
                    if permission_applied or plan_applied:
                        owner.permission_context = owner.permission_context_for_conversation(current, source="user_message")
                    if permission_applied:
                        await owner.emit_permission_mode_updated()
                        await owner.command_dispatcher._handle_user_message_permission(settings.permission_mode, conversation_id)
                    lifecycle.schedule_runtime_capabilities(source="turn.settings.applied")
                    await lifecycle.send_task_runtime_update(include_capabilities=False)

    @property
    def ui_agent_state_store(self) -> UiAgentStateStore:
        """Return the single owner for live UI agent-state projection data."""
        state = self.__dict__.get("_ui_agent_state_store")
        if state is None:
            state = UiAgentStateStore()
            for legacy_name, field_name in (
                ("_ui_agent_state_cache", "cache"),
                ("_ui_agent_state_pending", "pending"),
                ("_ui_agent_state_tasks", "tasks"),
                ("_terminal_projection_fences", "terminal_fences"),
            ):
                legacy_value = self.__dict__.pop(legacy_name, None)
                if isinstance(legacy_value, dict):
                    setattr(state, field_name, legacy_value)
            self.__dict__["_ui_agent_state_store"] = state
        return state

    @ui_agent_state_store.setter
    def ui_agent_state_store(self, value: UiAgentStateStore) -> None:
        self.__dict__["_ui_agent_state_store"] = value

    # Compatibility accessors keep older test doubles on the same storage;
    # production code uses ``ui_agent_state_store`` directly.
    @property
    def _ui_agent_state_cache(self) -> dict[str, tuple[int, dict[str, Any]]]:
        return self.ui_agent_state_store.cache

    @_ui_agent_state_cache.setter
    def _ui_agent_state_cache(self, value: dict[str, tuple[int, dict[str, Any]]]) -> None:
        self.ui_agent_state_store.cache = value

    @property
    def _ui_agent_state_pending(self) -> dict[str, tuple[int, dict[str, Any]]]:
        return self.ui_agent_state_store.pending

    @_ui_agent_state_pending.setter
    def _ui_agent_state_pending(self, value: dict[str, tuple[int, dict[str, Any]]]) -> None:
        self.ui_agent_state_store.pending = value

    @property
    def _ui_agent_state_tasks(self) -> dict[str, asyncio.Task[Any]]:
        return self.ui_agent_state_store.tasks

    @_ui_agent_state_tasks.setter
    def _ui_agent_state_tasks(self, value: dict[str, asyncio.Task[Any]]) -> None:
        self.ui_agent_state_store.tasks = value

    @property
    def _terminal_projection_fences(self) -> dict[str, str]:
        return self.ui_agent_state_store.terminal_fences

    @_terminal_projection_fences.setter
    def _terminal_projection_fences(self, value: dict[str, str]) -> None:
        self.ui_agent_state_store.terminal_fences = value

    def _conversation_projection_lock(self, conversation_id: str) -> asyncio.Lock:
        manager = self.ws_manager
        if manager is not None:
            return manager.conversation_projection_lock(conversation_id)
        lock = self._conversation_projection_locks.get(conversation_id)
        if lock is None:
            lock = asyncio.Lock()
            self._conversation_projection_locks[conversation_id] = lock
        return lock

    async def _flush_ui_agent_state_now(self, conversation_id: str) -> bool:
        async with self._conversation_projection_lock(conversation_id):
            return await self._flush_ui_agent_state_now_unlocked(conversation_id)

    async def _flush_ui_agent_state_now_unlocked(self, conversation_id: str) -> bool:
        state_store = self.ui_agent_state_store
        pending = state_store.pending
        tasks = state_store.tasks
        current_task = asyncio.current_task()
        scheduled = tasks.get(conversation_id)
        if scheduled is not None and scheduled is not current_task:
            if not scheduled.done():
                scheduled.cancel()
            try:
                await scheduled
            except asyncio.CancelledError:
                pass

        item = pending.get(conversation_id)
        if item is not None:
            revision, state = item
            try:
                await to_thread_cancel_safe(
                    self.conversation_repo.patch_context_snapshot,
                    conversation_id,
                    {UI_AGENT_STATE_SNAPSHOT_KEY: state},
                    revision=revision,
                    revision_key=UI_AGENT_STATE_REVISION_KEY,
                )
            except Exception:
                # Keep the newest pending revision for the next explicit
                # flush/reconnect. Removing it before the write turned a
                # transient persistence failure into silent projection loss.
                logger.error(
                    "Failed to persist UI agent state for conversation %s",
                    conversation_id,
                    exc_info=True,
                )
                if (
                    tasks.get(conversation_id) is current_task
                    or tasks.get(conversation_id) is scheduled
                ):
                    tasks.pop(conversation_id, None)
                return False
            if pending.get(conversation_id) == item:
                pending.pop(conversation_id, None)

        if tasks.get(conversation_id) is current_task or tasks.get(conversation_id) is scheduled:
            tasks.pop(conversation_id, None)
        if conversation_id in pending and conversation_id not in tasks:
            tasks[conversation_id] = asyncio.create_task(
                self._flush_ui_agent_state_after_delay(conversation_id)
            )
        return conversation_id not in pending

    async def _flush_ui_agent_state_after_delay(self, conversation_id: str) -> None:
        try:
            await asyncio.sleep(_UI_AGENT_STATE_DEBOUNCE_SECONDS)
            await self._flush_ui_agent_state_now(conversation_id)
        except asyncio.CancelledError:
            raise

    def _persist_ui_agent_state_event(
        self,
        conversation_id: str,
        event_type: str,
        data: dict[str, Any],
    ) -> None:
        if not conversation_id:
            return
        # Tool output, terminal spans, assistant deltas and ordinary timeline
        # events do not own the subagent/plan/todo projection. Return before
        # touching the conversation repository; otherwise every high-volume
        # output chunk causes a synchronous full conversation read merely to
        # discover that no UI-state handler applies.
        if event_type not in _UI_AGENT_STATE_HANDLERS:
            return
        terminal_fences = self.ui_agent_state_store.terminal_fences
        fenced_message_id = terminal_fences.get(conversation_id)
        incoming_message_id = str(data.get("message_id") or "").strip()
        if event_type not in {"subagent.start", "subagent.progress", "subagent.done"} and fenced_message_id and incoming_message_id in {
            "",
            str(fenced_message_id),
        }:
            return
        state_store = self.ui_agent_state_store
        cache = state_store.cache
        pending = state_store.pending
        tasks = state_store.tasks

        cached = cache.get(conversation_id)
        if isinstance(cached, tuple) and len(cached) == 2:
            revision, current_state = cached
        else:
            checkpoint = self.conversation_repo.get_projection_context(conversation_id)
            snapshot = checkpoint[1] if checkpoint is not None else {}
            revision = int(snapshot.get(UI_AGENT_STATE_REVISION_KEY) or 0)
            current_state = snapshot.get(UI_AGENT_STATE_SNAPSHOT_KEY)
        next_state = _ui_agent_state_for_event(
            current_state,
            event_type,
            data,
        )
        if next_state is None:
            return
        reset_fields = state_store.startup_reset_fields.get(conversation_id)
        if reset_fields is not None:
            field_name = {"turn.plan.updated": "plan", "task.update": "todos", "agent.progress": "agentProgress"}.get(event_type)
            if field_name is not None:
                reset_fields.discard(field_name)
        revision = state_store.next_revision(conversation_id, revision)
        cache[conversation_id] = (revision, next_state)
        pending[conversation_id] = (revision, next_state)
        task = tasks.get(conversation_id)
        if task is None or task.done():
            tasks[conversation_id] = asyncio.create_task(
                self._flush_ui_agent_state_after_delay(conversation_id)
            )

    async def reconcile_persisted_ui_agent_state(
        self,
        conversation_id: str,
        *,
        conversation: Any | None = None,
    ) -> Any | None:
        """Persist an authoritative child-status projection before hydration."""

        owner = str(conversation_id or "").strip()
        if not owner:
            return None
        runtime = await to_thread_cancel_safe(default_runtime)
        async with self._conversation_projection_lock(owner):
            state_store = self.ui_agent_state_store
            pending = state_store.pending
            tasks = state_store.tasks
            scheduled = tasks.get(owner) if isinstance(tasks, dict) else None
            must_reload_after_flush = (
                isinstance(pending, dict)
                and owner in pending
            ) or (
                scheduled is not None
                and not scheduled.done()
            )
            await self._flush_ui_agent_state_now_unlocked(owner)
            # A failed flush deliberately leaves the newest projection in
            # ``pending``. Reconcile that in-memory state with runtime data
            # instead of reloading an older durable snapshot and silently
            # discarding it.
            pending_item = pending.get(owner)
            loaded_owner = str(getattr(conversation, "id", "") or "").strip()
            if conversation is None or loaded_owner != owner or must_reload_after_flush:
                # Reconciliation reads metadata and UI state. The reader has
                # already hydrated history; do not copy it again for status.
                conversation = await asyncio.to_thread(
                    self.conversation_repo.get_execution_context,
                    owner,
                )
            if conversation is None:
                return None
            snapshot = dict(getattr(conversation, "context_snapshot", {}) or {})
            current_state = snapshot.get(UI_AGENT_STATE_SNAPSHOT_KEY)
            try:
                persisted_revision = int(snapshot.get(UI_AGENT_STATE_REVISION_KEY) or 0)
            except (TypeError, ValueError):
                persisted_revision = 0
            if (
                isinstance(pending_item, tuple)
                and len(pending_item) == 2
                and isinstance(pending_item[1], dict)
                and isinstance(pending_item[0], int)
                and pending_item[0] >= persisted_revision
            ):
                pending_revision, pending_state = pending_item
                current_state = pending_state
                persisted_revision = int(pending_revision)
            reconciled_state, changed = _reconcile_ui_agent_state_with_runtime(
                current_state,
                runtime=runtime,
                conversation_id=owner,
            )
            if not changed and pending_item is None:
                return conversation

            revision = (
                state_store.next_revision(owner, persisted_revision)
                if changed
                else persisted_revision
            )
            updated = await to_thread_cancel_safe(
                self.conversation_repo.patch_context_snapshot,
                owner,
                {UI_AGENT_STATE_SNAPSHOT_KEY: reconciled_state},
                revision=revision,
                revision_key=UI_AGENT_STATE_REVISION_KEY,
            )
            state_store.cache[owner] = (revision, reconciled_state)
            if pending_item is not None and pending.get(owner) == pending_item:
                pending.pop(owner, None)
            return updated or conversation

    def _extension_runtime_state(self, conversation_id: str) -> LifecycleGenerationState:
        states = getattr(self, "_extension_runtime_states", None)
        if not isinstance(states, dict):
            states = self._extension_runtime_states = {}
        clean_id = str(conversation_id or "").strip()
        if not clean_id:
            raise ValueError("conversation id is required for lifecycle runtime ownership")
        state = states.get(clean_id)
        if state is None:
            state = LifecycleGenerationState(clean_id)
            states[clean_id] = state
        elif not isinstance(state, LifecycleGenerationState):
            raise TypeError(
                f"lifecycle runtime state for {clean_id!r} is not canonical"
            )
        return state

    def _schedule_extension_session_shutdown(
        self,
        conversation_id: str,
        runner: Any,
    ) -> bool:
        """Honor MiniCode's deferred ``ctx.shutdown()`` at the WebSocket owner.

        Pi RPC records the request synchronously, then disposes the runtime
        only after the command that requested it (or the active agent run) has
        settled.  The WebSocket session is MiniCode's equivalent owner.  A
        candidate generation may record a request, but cannot close the live
        session until that generation has been atomically published.
        """

        clean_id = str(conversation_id or "").strip()
        state = getattr(self, "_extension_runtime_states", {}).get(clean_id)
        if not isinstance(state, LifecycleGenerationState) or not state.is_current(
            runner
        ):
            return False
        state["shutdown_requested"] = True
        setattr(self, "_extension_shutdown_requested", True)
        run_manager = getattr(self, "run_manager", None)
        stop_wakes = getattr(run_manager, "stop_notification_wake_intake", None)
        if callable(stop_wakes):
            stop_wakes()
        clear_queues = getattr(run_manager, "clear_all_user_message_queues", None)
        if callable(clear_queues):
            clear_queues()

        existing = getattr(self, "_extension_requested_shutdown_task", None)
        if isinstance(existing, asyncio.Task) and not existing.done():
            return True
        owner_task = asyncio.current_task()

        async def _shutdown_after_owner_boundary() -> None:
            if owner_task is not None and owner_task is not asyncio.current_task():
                try:
                    await asyncio.shield(owner_task)
                except (asyncio.CancelledError, Exception):
                    # Completion, cancellation, and failure are all settled
                    # command boundaries. Session shutdown still proceeds.
                    pass
            await asyncio.sleep(0)
            manager = self.ws_manager
            if manager is not None:
                await manager.shutdown_execution_host(
                    str(self.session_id or ""),
                    reason="extension_shutdown",
                )
                return
            await self.session_lifecycle.shutdown(reason="extension_shutdown")
            websocket = self.ws
            if websocket is not None:
                try:
                    await websocket.close(code=1000, reason="extension shutdown")
                except Exception:
                    logger.debug(
                        "Failed to close websocket after extension shutdown",
                        exc_info=True,
                    )

        try:
            task = asyncio.create_task(
                _shutdown_after_owner_boundary(),
                name=f"extension-session-shutdown:{clean_id or 'session'}",
            )
        except RuntimeError:
            return False
        self._extension_requested_shutdown_task = task

        def _done(done: asyncio.Task[Any]) -> None:
            if self._extension_requested_shutdown_task is done:
                self._extension_requested_shutdown_task = None
            if done.cancelled():
                return
            try:
                done.result()
            except Exception:
                logger.exception(
                    "Extension-requested session shutdown failed for %s",
                    clean_id or "<session>",
                )

        task.add_done_callback(_done)
        self.command_dispatcher.track_command_task(task)
        return True

    def _model_runtime_for_conversation(
        self, conversation_id: str | None
    ) -> Any | None:
        clean_id = str(conversation_id or "").strip()
        state = getattr(self, "_extension_runtime_states", {}).get(clean_id)
        if not isinstance(state, dict):
            return None
        runtime = state.get("model_runtime")
        return runtime if bool(getattr(runtime, "active", False)) else None

    def _model_registry_for_conversation(
        self, conversation_id: str | None
    ) -> Any | None:
        clean_id = str(conversation_id or "").strip()
        state = getattr(self, "_extension_runtime_states", {}).get(clean_id)
        if not isinstance(state, dict):
            return None
        registry = state.get("model_registry")
        runtime = getattr(registry, "runtime", None)
        return registry if bool(getattr(runtime, "active", False)) else None

    def _on_model_runtime_changed(
        self,
        conversation_id: str,
        runtime: Any,
        provider_id: str,
        action: str,
    ) -> None:
        """Refresh only if the mutating MiniCode generation is still published."""

        clean_id = str(conversation_id or "").strip()
        state = getattr(self, "_extension_runtime_states", {}).get(clean_id)
        if (
            not isinstance(state, dict)
            or state.get("model_runtime") is not runtime
            or bool(state.get("shutting_down"))
        ):
            return
        _clear_session_llm_cache(self, conversation_id=clean_id)
        existing = state.get("model_refresh_task")
        if isinstance(existing, asyncio.Task) and not existing.done():
            return
        try:
            task = asyncio.create_task(
                self._refresh_model_runtime_projection(
                    clean_id,
                    runtime,
                    provider_id=provider_id,
                    action=action,
                )
            )
        except RuntimeError:
            return
        state["model_refresh_task"] = task

        def _done(done: asyncio.Task[Any]) -> None:
            if state.get("model_refresh_task") is done:
                state.pop("model_refresh_task", None)
            try:
                done.result()
            except asyncio.CancelledError:
                pass
            except Exception:
                logger.exception(
                    "Failed to refresh provider projection for conversation %s",
                    clean_id,
                )

        task.add_done_callback(_done)
        self.command_dispatcher.track_command_task(task)

    async def _refresh_model_runtime_projection(
        self,
        conversation_id: str,
        runtime: Any,
        *,
        provider_id: str,
        action: str,
    ) -> None:
        del provider_id
        state = getattr(self, "_extension_runtime_states", {}).get(conversation_id)
        if not isinstance(state, dict) or state.get("model_runtime") is not runtime:
            return
        refresh_dynamic_models = getattr(runtime, "refresh_dynamic_models", None)
        if callable(refresh_dynamic_models):
            # MiniCode schedules an offline provider-model refresh after registration.
            # Run it for the owning conversation even while that conversation
            # is not the visible tab; refreshModels stores and OAuth-dependent
            # model projections belong to the runtime generation, not the UI.
            await refresh_dynamic_models(allow_network=False, force=True)
        else:
            runtime.refresh()
        state = getattr(self, "_extension_runtime_states", {}).get(conversation_id)
        if not isinstance(state, dict) or state.get("model_runtime") is not runtime:
            return
        if action in {"publish", "refresh"}:
            # OpenAI Codex 37103d7f catalog_processor::model_list resolves the
            # selected provider with OnlineIfUncached before projecting rows.
            # Keep this request on the already-published conversation owner.
            from backend.services.llm_provider_service import RefreshStrategy

            refresh_native_models = getattr(runtime, "refresh_native_models", None)
            if callable(refresh_native_models):
                conversation = await to_thread_cancel_safe(
                    self.conversation_repo.get_conversation_summary, conversation_id)
                selection = getattr(conversation, "model_selection", None) or {}
                selected_provider = str(selection.get("provider") or
                    get_active_provider_id(getattr(runtime, "_settings_snapshot", None)) or "openai")
                try:
                    await refresh_native_models(selected_provider, strategy=RefreshStrategy.ONLINE_IF_UNCACHED)
                except Exception:
                    if not runtime.active:
                        return
                    await refresh_native_models(selected_provider, strategy=RefreshStrategy.IN_MEMORY)
                state = getattr(self, "_extension_runtime_states", {}).get(conversation_id)
                if not isinstance(state, dict) or state.get("model_runtime") is not runtime:
                    return
        if conversation_id != str(getattr(self, "active_conversation_id", "") or ""):
            return
        self.refresh_llm_selection()
        refresh_provider_auth = getattr(runtime, "refresh_provider_auth", None)
        if callable(refresh_provider_auth):
            await refresh_provider_auth(self.provider)
        send_state = getattr(self, "send_llm_state", None)
        if callable(send_state):
            await send_state()

    def _conversation_tool_registry(
        self,
        conversation_id: str,
        *,
        workspace_root: Path | None = None,
        force_rebuild: bool = False,
        config: AppConfig | None = None,
    ) -> Any:
        """Return the MiniCode-owned tool registry for one conversation."""

        clean_id = str(conversation_id or "").strip()
        registries = getattr(self, "_conversation_tool_registries", None)
        if not isinstance(registries, dict):
            registries = self._conversation_tool_registries = {}
        if workspace_root is None and clean_id:
            conversation = self.conversation_repo.get_conversation_summary(clean_id)
            if conversation is not None:
                workspace_root = self.session_lifecycle.workspace_root_for_conversation(conversation)
        current_manager = self._mcp_manager_for_workspace(workspace_root)
        current_version = int(getattr(current_manager, "registry_version", 0) or 0)
        workspace_key = self._extension_workspace_key(workspace_root)
        existing = registries.get(clean_id)
        if isinstance(existing, tuple) and len(existing) == 3:
            version, registry_workspace_key, registry = existing
            if (
                not force_rebuild
                and int(version) == current_version
                and str(registry_workspace_key or "") == workspace_key
            ):
                return registry
            task = self.run_manager.run_tasks.get(clean_id)
            if (
                isinstance(task, asyncio.Task)
                and task is not asyncio.current_task()
                and not task.done()
            ):
                # An in-flight AgentSession keeps the registry it captured.  A
                # later turn rebuilds after the MCP/config generation changes.
                return registry

        effective_config = (load_config(cwd=workspace_root, resolve_credentials=False) if config is None
            else replace(config, llm=load_llm_settings(config.config_layer_stack.effective_config(), resolve_credentials=False)))
        registry = self._build_conversation_tool_registry(
            clean_id,
            workspace_root=workspace_root,
            config=effective_config,
            mcp_manager=current_manager,
        )
        registries[clean_id] = (current_version, workspace_key, registry)
        return registry

    def _mcp_manager_for_workspace(self, workspace_root: Path | None) -> Any | None:
        """Resolve an already-created MCP owner without changing global state."""

        try:
            from backend.api import _state

            bootstrap = getattr(_state, "bootstrap", None)
            get_manager = getattr(bootstrap, "get_mcp_manager_for_workspace", None)
            if callable(get_manager):
                manager = get_manager(workspace_root)
                if manager is not None:
                    return manager
        except Exception:
            logger.debug("Failed to resolve workspace MCP manager", exc_info=True)
        return getattr(self, "mcp_manager", None)

    def _build_conversation_tool_registry(
        self,
        conversation_id: str = "",
        *,
        workspace_root: Path | None = None,
        config: AppConfig | None = None,
        mcp_manager: Any | None = None,
    ) -> Any:
        """Build one fresh MiniCode agent-run tool-registry generation."""

        from backend.api import _state

        bootstrap = getattr(_state, "bootstrap", None)
        if bootstrap is None:
            raise RuntimeError(
                "MiniCode bootstrap is unavailable; conversation tool registry was not created"
            )
        manager = (
            mcp_manager
            if mcp_manager is not None
            else self._mcp_manager_for_workspace(workspace_root)
        )
        try:
            return bootstrap.create_tool_registry(
                self.artifact_store,
                workspace_root=workspace_root,
                config=config,
                mcp_manager=manager,
            )
        except Exception:
            logger.exception(
                "Failed to build conversation tool registry for %s",
                str(conversation_id or "").strip() or "<unbound>",
            )
            raise RuntimeError(
                "MiniCode could not create the conversation tool registry"
            )

    def _store_conversation_tool_registry(
        self,
        conversation_id: str,
        workspace_root: Path | None,
        registry: Any,
    ) -> None:
        registries = getattr(self, "_conversation_tool_registries", None)
        if not isinstance(registries, dict):
            registries = self._conversation_tool_registries = {}
        manager = self._mcp_manager_for_workspace(workspace_root)
        registries[str(conversation_id or "").strip()] = (
            int(getattr(manager, "registry_version", 0) or 0),
            self._extension_workspace_key(workspace_root),
            registry,
        )

    def _lifecycle_runtime_for_conversation(
        self, conversation_id: str | None
    ) -> Any | None:
        clean_id = str(conversation_id or "").strip()
        state = getattr(self, "_extension_runtime_states", {}).get(clean_id)
        if not isinstance(state, LifecycleGenerationState):
            return None
        runtime = state.runtime
        return runtime if bool(getattr(runtime, "active", False)) else None

    @staticmethod
    def _extension_workspace_key(workspace_root: Path | None) -> str:
        if workspace_root is None:
            return ""
        try:
            return str(Path(workspace_root).expanduser().resolve())
        except OSError:
            return ""

    async def _ensure_lifecycle_runtime(
        self,
        *,
        conversation_id: str,
        workspace_root: Path | None,
        tool_registry: Any,
        config: AppConfig | None = None,
        skill_manager: Any | None = None,
        force_reload: bool = False,
        reload_reason: str = "reload",
        defer_previous_shutdown_until: asyncio.Task[Any] | None = None,
    ) -> Any | None:
        """Load the extension generation owned by one MiniCode conversation.

        Discovery is intentionally limited to :class:`ExtensionLoader`'s
        MiniCode project/user roots. A project root is marked trusted only by
        the desktop workspace-trust ledger; no client metadata can opt a path
        into executable scope. The same runtime returned by ``load`` is retained
        and injected into the turn context so late registrations and tool hooks
        observe one lifecycle owner.
        """

        # Session shutdown is a one-way lifecycle fence. A slow extension
        # discovery that began before disconnect must not publish a fresh
        # generation after the websocket/session owner has been destroyed.
        if bool(getattr(self, "_extension_runtimes_shutting_down", False)):
            return None

        owner_id = str(conversation_id or "").strip()
        if not owner_id:
            raise ValueError("conversation id is required to load extensions")
        conversation_repo = getattr(self, "conversation_repo", None)
        if conversation_repo is None:
            raise RuntimeError("conversation repository is required to load extensions")
        conversation = await to_thread_cancel_safe(conversation_repo.get_conversation_summary, owner_id)
        if conversation is None:
            raise RuntimeError(
                f"Conversation {owner_id!r} disappeared while loading extensions"
            )
        state = self._extension_runtime_state(owner_id)
        lock = state["lock"]

        async with lock:
            if bool(getattr(self, "_extension_runtimes_shutting_down", False)) or bool(
                state.get("shutting_down")
            ):
                return None
            runtime = state.runtime
            workspace_key = self._extension_workspace_key(workspace_root)
            bound_registry = state.get("registry")
            runner_workspace_key = str(state.get("workspace_key") or "")
            registries = getattr(self, "_conversation_tool_registries", None)
            published_registry = None
            if isinstance(registries, dict):
                published = registries.get(owner_id)
                if isinstance(published, tuple) and len(published) == 3:
                    published_registry = published[-1]
            if (
                bound_registry is not None
                and published_registry is bound_registry
                and tool_registry is not published_registry
            ):
                # A turn can capture its registry just before a settings refresh
                # publishes a new complete MiniCode generation.  Reuse the canonical
                # published registry instead of replacing that fresh runtime
                # with the stale pre-refresh snapshot.  A genuine MCP registry
                # rebuild remains distinguishable because it is published
                # before the still-old runner is rebound.
                tool_registry = published_registry

            replacing_runtime = runtime is not None and bool(
                getattr(runtime, "active", False)
            )
            def discover_capability():
                source = ExtensionCapabilitySource(
                    session_owner=str(getattr(self, "session_id", "") or id(self)),
                    owner_id=owner_id,
                    workspace_root=workspace_root,
                    project_trusted=bool(workspace_root is not None and is_workspace_trusted(workspace_root)),
                    on_model_change=lambda runtime, provider_id, action: self._on_model_runtime_changed(
                        owner_id, runtime, provider_id, action),
                )
                captured_stack = config.config_layer_stack if config is not None else None
                fingerprint = (source.fingerprint(config_stack=captured_stack) if captured_stack is not None
                               else source.fingerprint())
                return source, fingerprint

            capability_source, generation_fingerprint = await to_thread_cancel_safe(discover_capability)
            if bool(getattr(self, "_extension_runtimes_shutting_down", False)) or state.get("shutting_down"):
                return None
            runtime_fingerprint = str(state.get("fingerprint") or "")

            if runtime is not None and bool(getattr(runtime, "active", False)):
                if (
                    not force_reload
                    and runner_workspace_key == workspace_key
                    and bound_registry is tool_registry
                    and runtime_fingerprint == generation_fingerprint
                ):
                    return runtime
            # The source owns discovery, trust-scoped path expansion, loader
            # cache partitioning and provider capability construction. The WS
            # owner only receives an unpublished candidate.
            try:
                capability = await capability_source.load(clear_cache=replacing_runtime)
            except Exception:
                logger.exception(
                    "Failed to initialize extension capability for conversation %s",
                    owner_id,
                )
                if replacing_runtime:
                    return runtime
                state.discard_published()
                return None
            loader = capability.loader
            previous_runtime = runtime
            previous_loader = state.get("loader")
            previous_model_runtime = state.get("model_runtime")
            if replacing_runtime:
                if bound_registry is tool_registry:
                    # MiniCode replaces the complete AgentSession registry on reload.
                    # Binding a fresh generation into the old registry would
                    # make rollback impossible if registration fails and can
                    # leave stale adapters as the replacement chain.  Build the
                    # candidate registry off to the side and publish it only
                    # after the new runner is fully bound.
                    tool_registry = self._build_conversation_tool_registry(
                        owner_id,
                        workspace_root=workspace_root,
                        config=config if config is not None else load_config(cwd=workspace_root),
                        mcp_manager=self._mcp_manager_for_workspace(workspace_root),
                    )
            candidate_model_runtime = capability.model_runtime
            candidate_model_registry = capability.model_registry
            result = capability.result

            next_runtime = result.runner
            if next_runtime is None:
                logger.warning(
                    "Extension loader returned no runner for conversation %s",
                    owner_id,
                )
                capability.discard("Extension loader returned no runner")
                if replacing_runtime:
                    return runtime
                retire_previous_model_runtime = getattr(
                    previous_model_runtime, "retire", None
                )
                if callable(retire_previous_model_runtime):
                    retire_previous_model_runtime()
                state.discard_published()
                return None
            if bool(getattr(self, "_extension_runtimes_shutting_down", False)) or bool(
                state.get("shutting_down")
            ):
                # Discovery completed after the session shutdown fence. This
                # candidate was never published, so invalidate it directly and
                # retire its private model runtime without session_start or
                # session_shutdown lifecycle events.
                capability.discard(
                    "Extension generation was discarded during session shutdown"
                )
                return None
            for error in result.errors:
                logger.warning(
                    "MiniCode extension unavailable for conversation %s (%s): %s",
                    owner_id,
                    error.get("path", "<unknown>"),
                    error.get("error", "unknown error"),
                )

            try:
                next_runtime.bind_tool_registry(tool_registry)
                if result.extensions:
                    # Executable extensions receive their complete context
                    # before callbacks or commands can run. A model/catalog
                    # generation with no extensions has no history consumer.
                    conversation = await to_thread_cancel_safe(conversation_repo.get_conversation, owner_id)
                    if conversation is None:
                        raise RuntimeError(f"Conversation {owner_id!r} disappeared while loading extensions")
                    await self._bind_lifecycle_runtime_command_snapshot(
                        next_runtime,
                        conversation=conversation,
                        tool_registry=tool_registry,
                        model_runtime=candidate_model_runtime,
                        model_registry=candidate_model_registry,
                        skill_manager=skill_manager,
                        config=config,
                    )
                if bool(getattr(self, "_extension_runtimes_shutting_down", False)) or state.get("shutting_down"):
                    capability.discard("Extension generation was discarded during command snapshot preparation")
                    return None
                command_registry = getattr(self, "command_registry", None)
                if command_registry is not None:
                    next_runtime.bind_command_registry(
                        command_registry,
                        scope_id=owner_id,
                    )
            except asyncio.CancelledError:
                capability.discard("Extension command snapshot preparation was cancelled before publication")
                raise
            except Exception:
                logger.exception(
                    "Failed to bind fresh MiniCode extension generation for conversation %s",
                    owner_id,
                )
                try:
                    # The candidate never became the active AgentSession
                    # generation, so it must not receive MiniCode's session_shutdown
                    # lifecycle event. Invalidate its wrappers directly, as an
                    # unpublished MiniCode active-component candidate.
                    capability.discard(
                        "Extension generation was discarded before publication"
                    )
                except Exception:
                    logger.debug("Fresh extension runner cleanup failed", exc_info=True)
                if replacing_runtime:
                    command_registry = getattr(self, "command_registry", None)
                    rebind_commands = getattr(runtime, "bind_command_registry", None)
                    if command_registry is not None and callable(rebind_commands):
                        try:
                            rebind_commands(command_registry, scope_id=owner_id)
                        except Exception:
                            logger.exception(
                                "Failed to restore previous extension command projection for %s",
                                owner_id,
                            )
                    return runtime
                retire_previous_model_runtime = getattr(
                    previous_model_runtime, "retire", None
                )
                if callable(retire_previous_model_runtime):
                    retire_previous_model_runtime()
                state.discard_published()
                return None

            runtime = next_runtime
            state.publish(
                runtime=runtime,
                loader=loader,
                registry=tool_registry,
                workspace_key=workspace_key,
                fingerprint=generation_fingerprint,
                result=result,
                host_actions_bound=bool(result.extensions),
                model_runtime=candidate_model_runtime,
                model_registry=candidate_model_registry,
            )
            state.pop("reload_pending", None)
            available_tool_names = _activatable_tool_names(tool_registry)
            available_tool_set = set(available_tool_names)
            if hasattr(runtime, "_pending_active_tools"):
                pending_active_tools = getattr(runtime, "_pending_active_tools")
                try:
                    delattr(runtime, "_pending_active_tools")
                except AttributeError:
                    pass
                state["active_tool_names"] = [
                    name
                    for name in pending_active_tools
                    if name in available_tool_set
                ]
            elif "active_tool_names" in state:
                selected_tool_names = [
                    str(name)
                    for name in state.get("active_tool_names") or []
                    if str(name) in available_tool_set
                ]
                if replacing_runtime:
                    registered_tools = getattr(
                        runtime,
                        "get_registered_tools",
                        lambda: [],
                    )()
                    selected_tool_names.extend(
                        str(getattr(definition, "name", "") or "")
                        for definition in registered_tools
                        if str(getattr(definition, "name", "") or "")
                        in available_tool_set
                    )
                state["active_tool_names"] = list(
                    dict.fromkeys(selected_tool_names)
                )
            pending_model_selection = getattr(
                runtime, "_pending_model_selection", None
            )
            if pending_model_selection is not None:
                try:
                    delattr(runtime, "_pending_model_selection")
                except AttributeError:
                    pass
                try:
                    await runtime.runtime.set_model(pending_model_selection)
                except Exception:
                    logger.exception(
                        "Failed to apply staged extension model selection for conversation %s",
                        owner_id,
                    )
            if bool(getattr(runtime, "_shutdown_requested", False)):
                self._schedule_extension_session_shutdown(owner_id, runtime)
            self._store_conversation_tool_registry(
                owner_id,
                workspace_root,
                tool_registry,
            )
            if previous_runtime is not None or previous_model_runtime is not None:
                reason = (
                    "workspace_switch"
                    if runner_workspace_key != workspace_key
                    else reload_reason
                    if force_reload or runtime_fingerprint != generation_fingerprint
                    else "registry_refresh"
                )
                await self._retire_lifecycle_runtime(
                    owner_id,
                    previous_runtime,
                    previous_loader,
                    previous_model_runtime,
                    reason=reason,
                    clear_loader_cache=True,
                    defer_until=defer_previous_shutdown_until,
                )
            try:
                # MiniCode emits session_start only after the complete AgentSession
                # runtime and command surface are live. This event may rename
                # the session, append entries, send messages, select tools, or
                # select a model, so running it against an unpublished
                # candidate would violate MiniCode's atomic refresh boundary.
                await runtime.startup(
                    "reload" if replacing_runtime else "startup"
                )
            except Exception:
                # Individual MiniCode handlers are isolated by ExtensionRunner.emit;
                # this guard covers only host/runtime failures after publish.
                logger.exception(
                    "MiniCode extension session_start failed for conversation %s",
                    owner_id,
                )
            self._on_model_runtime_changed(
                owner_id,
                candidate_model_runtime,
                "*",
                "publish",
            )
            return runtime

    async def _retire_lifecycle_runtime(
        self,
        conversation_id: str,
        runner: Any,
        loader: Any,
        model_runtime: Any,
        *,
        reason: str,
        clear_loader_cache: bool,
        defer_until: asyncio.Task[Any] | None,
    ) -> None:
        """Retire an old lifecycle generation after its captured turn releases it."""

        defer_until = self.run_manager.lifecycle_release_fence(
            conversation_id, after=defer_until
        )
        if isinstance(defer_until, asyncio.Task) and not defer_until.done():
            state = self._extension_runtime_state(conversation_id)
            state.retire(
                runtime=runner,
                loader=loader,
                model_runtime=model_runtime,
                reason=reason,
                clear_loader_cache=clear_loader_cache,
                defer_until=defer_until,
            )

            def _ready(_done: asyncio.Task[Any]) -> None:
                try:
                    cleanup = asyncio.create_task(
                        self._drain_retired_lifecycle_runtimes(conversation_id)
                    )
                except RuntimeError:
                    return
                self.command_dispatcher.track_command_task(cleanup)

            defer_until.add_done_callback(_ready)
            return
        await self._shutdown_extension_generation(
            conversation_id,
            runner,
            loader,
            model_runtime,
            reason=reason,
            clear_loader_cache=clear_loader_cache,
        )

    async def _drain_retired_lifecycle_runtimes(
        self,
        conversation_id: str,
        *,
        force: bool = False,
    ) -> None:
        states = getattr(self, "_extension_runtime_states", None)
        if not isinstance(states, dict):
            return
        state = states.get(str(conversation_id or "").strip())
        if not isinstance(state, LifecycleGenerationState):
            return
        lock = state.get("lock")
        if not isinstance(lock, asyncio.Lock):
            return
        async with lock:
            # force is a teardown request, not proof that the captured turn or
            # its cancellation-resistant callbacks released this generation.
            ready = state.take_ready_retirements()
        for record in ready:
            await self._retire_lifecycle_runtime(
                conversation_id,
                record.get("runtime"),
                record.get("loader"),
                record.get("model_runtime"),
                reason=str(record.get("reason") or "reload"),
                clear_loader_cache=bool(record.get("clear_loader_cache")),
                defer_until=None,
            )

    async def _shutdown_extension_generation(
        self,
        conversation_id: str,
        runner: Any,
        loader: Any,
        model_runtime: Any,
        *,
        reason: str,
        clear_loader_cache: bool,
    ) -> None:
        try:
            shutdown = getattr(runner, "shutdown", None)
            if callable(shutdown):
                await shutdown(reason)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception(
                "Failed to shut down stale extension generation for conversation %s",
                conversation_id,
            )
        finally:
            if clear_loader_cache:
                clear_cache = getattr(loader, "clear_cache", None)
                if callable(clear_cache):
                    try:
                        clear_cache()
                    except Exception:
                        logger.exception(
                            "Failed to clear previous extension cache for conversation %s",
                            conversation_id,
                        )
            retire_model_runtime = getattr(model_runtime, "retire", None)
            if callable(retire_model_runtime):
                try:
                    retire_model_runtime()
                except Exception:
                    logger.exception(
                        "Failed to retire model runtime for conversation %s",
                        conversation_id,
                    )

    async def _shutdown_lifecycle_runtimes(self, reason: str = "session_shutdown") -> None:
        """Close every conversation-owned extension lifecycle generation."""

        self._extension_runtimes_shutting_down = True
        states = getattr(self, "_extension_runtime_states", {})
        if not isinstance(states, dict):
            return
        cleanup_tasks: list[asyncio.Task[Any]] = []
        current_task = asyncio.current_task()
        for conversation_id, state in list(states.items()):
            if not isinstance(state, LifecycleGenerationState):
                continue
            state.fence_shutdown()
            refresh_task = state.get("model_refresh_task")
            if (
                isinstance(refresh_task, asyncio.Task)
                and refresh_task is not current_task
                and not refresh_task.done()
            ):
                refresh_task.cancel()
                retain_cleanup_task(refresh_task, self.cleanup_tasks)
                cleanup_tasks.append(refresh_task)
            shutdown_task = state.get("shutdown_task")
            if shutdown_task is None:
                shutdown_task = asyncio.create_task(
                    self._shutdown_conversation_lifecycle(
                        conversation_id, state, reason=reason
                    ),
                    name=f"extension-generation-shutdown:{conversation_id}",
                )
                state["shutdown_task"] = shutdown_task
                retain_cleanup_task(shutdown_task, self.cleanup_tasks)
            cleanup_tasks.append(shutdown_task)
        if cleanup_tasks:
            # The session's bounded teardown owns these tasks after its
            # deadline. It must not cancel them into invalidating resources
            # which a pending callback still borrows.
            await asyncio.gather(
                *(asyncio.shield(task) for task in cleanup_tasks),
                return_exceptions=True,
            )

    async def _shutdown_conversation_lifecycle(
        self,
        conversation_id: str,
        state: LifecycleGenerationState,
        *,
        reason: str,
    ) -> None:
        release = self.run_manager.lifecycle_release_fence(
            conversation_id, after=self.run_manager.run_tasks.get(conversation_id)
        )
        if release is not None:
            while not release.done():
                try:
                    await asyncio.shield(release)
                except asyncio.CancelledError:
                    continue
        # Deferred generations may have captured an earlier main task which
        # is no longer the conversation's registered run.
        for record in list(state.get("retired_generations") or []):
            release = self.run_manager.lifecycle_release_fence(
                conversation_id, after=record.get("defer_until")
            )
            if release is not None:
                while not release.done():
                    try:
                        await asyncio.shield(release)
                    except asyncio.CancelledError:
                        continue
        generations: list[tuple[Any, Any, Any]] = [
            (
                state.get("runtime"),
                state.get("loader"),
                state.get("model_runtime"),
            )
        ]
        generations.extend(
            (
                record.get("runtime"),
                record.get("loader"),
                record.get("model_runtime"),
            )
            for record in list(state.get("retired_generations") or [])
            if isinstance(record, dict)
        )
        seen_runners: set[int] = set()
        seen_loaders: set[int] = set()
        seen_model_runtimes: set[int] = set()
        for runner, loader, model_runtime in generations:
            shutdown_runner = runner
            if runner is None or id(runner) in seen_runners:
                shutdown_runner = None
            elif runner is not None:
                seen_runners.add(id(runner))
            clear_loader_cache = loader is not None and id(loader) not in seen_loaders
            if clear_loader_cache:
                seen_loaders.add(id(loader))
            retire_model_runtime = model_runtime
            if model_runtime is None or id(model_runtime) in seen_model_runtimes:
                retire_model_runtime = None
            elif model_runtime is not None:
                seen_model_runtimes.add(id(model_runtime))
            if (
                shutdown_runner is None
                and not clear_loader_cache
                and retire_model_runtime is None
            ):
                continue
            await self._shutdown_extension_generation(
                conversation_id,
                shutdown_runner,
                loader,
                retire_model_runtime,
                reason=reason,
                clear_loader_cache=clear_loader_cache,
            )
        state.clear()
        self._extension_runtime_states.pop(conversation_id, None)
        registries = getattr(self, "_conversation_tool_registries", None)
        if isinstance(registries, dict):
            registries.pop(conversation_id, None)

    def _bind_lifecycle_runtime_host_actions(
        self,
        runner: Any,
        *,
        conversation: Any,
        tool_registry: Any,
        run_metadata: dict[str, Any],
        run_context_builder: Any,
        run_llm: Any,
        cancel_event: asyncio.Event | None,
        model_runtime: Any | None = None,
        model_registry: Any | None = None,
        agent_session: AgentSession | None = None,
        run_context: RunContext | None = None,
    ) -> None:
        """Bind MiniCode runtime actions to the existing websocket/session owner.

        Pi's ExtensionRunner is the lifecycle owner, while the host remains
        authoritative for conversations, model selection, and turn queues.
        These callbacks are intentionally a thin projection of those existing
        services; they do not introduce a second session or message runtime.
        """

        bind_actions = getattr(runner, "bind_actions", None)
        bind_context_actions = getattr(runner, "bind_context_actions", None)
        if not callable(bind_actions) and not callable(bind_context_actions):
            return

        conversation_id = str(getattr(conversation, "id", "") or "").strip()
        run_manager = getattr(self, "run_manager", None)
        owner_context = run_context or RunContext()
        owner_context.enqueue_extension_followup = (
            (lambda command: run_manager.enqueue_user_message(conversation_id, command)) if run_manager is not None else None
        )
        owner_context.extension_name_setter = lambda name: self.conversation_repo.rename_conversation(conversation_id, name)
        model_runtime = model_runtime or self._model_runtime_for_conversation(
            conversation_id
        )
        model_registry = model_registry or self._model_registry_for_conversation(
            conversation_id
        )

        def _published_runtime_state() -> dict[str, Any] | None:
            state = getattr(self, "_extension_runtime_states", {}).get(
                conversation_id
            )
            return (
                state
                if isinstance(state, LifecycleGenerationState)
                and state.is_current(runner)
                else None
            )

        def _available_tool_names() -> list[str]:
            return _activatable_tool_names(tool_registry)

        def _remember_tool_selection(names: list[str]) -> None:
            state = _published_runtime_state()
            if state is None:
                runner._pending_active_tools = list(names)
            else:
                state["active_tool_names"] = list(names)

        owner_context.extension_tool_selection_setter = _remember_tool_selection

        def _default_active_tool_names() -> list[str]:
            from backend.tools.toolsets import ToolsetPolicy

            get_spec = getattr(tool_registry, "get_tool_spec", None)
            if not callable(get_spec):
                return _available_tool_names()
            policy = ToolsetPolicy.default()
            return [
                name
                for name in _available_tool_names()
                if policy.is_directly_visible(get_spec(name))
            ]

        def _message_text(value: Any) -> str:
            if isinstance(value, str):
                return value
            if isinstance(value, dict):
                return str(value.get("text") or value.get("content") or "")
            if isinstance(value, (list, tuple)):
                return "\n".join(
                    part
                    for item in value
                    if (part := _message_text(item)).strip()
                )
            return str(value or "")

        def _command(content: Any, options: Any = None) -> UserCommand:
            options_map = options if isinstance(options, dict) else {}
            text = _message_text(content)
            return UserCommand(
                type="user_message",
                data={
                    "content": text,
                    "conversation_id": conversation_id,
                    "assistant_message_id": f"assistant_extension_{uuid.uuid4().hex}",
                    "user_message_id": f"user_extension_{uuid.uuid4().hex}",
                    "streaming_behavior": str(
                        options_map.get("deliverAs")
                        or options_map.get("deliver_as")
                        or "steer"
                    ).strip().lower(),
                },
            )

        def _send_message(message: Any, options: Any = None) -> None:
            # MiniCode custom messages are converted to user-role provider messages;
            # keep them turn-local until the next context build boundary.
            run_metadata.setdefault("_extension_pending_messages", []).append(
                {"message": message, "options": options}
            )

        def _send_user_message(content: Any, options: Any = None) -> Any:
            command = _command(content, options)
            options_map = options if isinstance(options, dict) else {}
            deliver_as = str(
                options_map.get("deliverAs")
                or options_map.get("deliver_as")
                or "steer"
            ).strip().lower()
            if deliver_as != "followup" and (run_manager is None or not conversation_id):
                raise ValueError("No originating turn is available for extension steering")
            if run_manager is not None and conversation_id:
                if deliver_as == "followup":
                    return run_manager.enqueue_user_message(conversation_id, command)
                target_message_id = str(
                    getattr(self, "_conversation_streams", {})
                    .get(conversation_id, {})
                    .get("message_id")
                    or ""
                ).strip()
                command.data["expected_turn_id"] = str(run_metadata.get("run_id") or "").strip()
                item = run_manager.enqueue_turn_steer(
                    conversation_id,
                    command,
                    expected_turn_id=command.data["expected_turn_id"],
                    target_message_id=target_message_id,
                )
                if item is not None:
                    return item
                raise ValueError("The extension's originating turn is no longer available for steering")
            run_metadata.setdefault("_extension_pending_user_messages", []).append(
                command
            )
            return command

        def _append_entry(custom_type: Any, data: Any = None) -> None:
            run_metadata.setdefault("_extension_entries", []).append(
                {"custom_type": str(custom_type or ""), "data": data}
            )

        def _set_session_name(name: Any) -> Any:
            rename = getattr(self.conversation_repo, "rename_conversation", None)
            if callable(rename) and conversation_id:
                return rename(conversation_id, str(name or ""))
            return None

        def _get_session_name() -> str:
            return str(getattr(conversation, "title", "") or "")

        def _set_label(entry_id: Any, label: Any = None) -> None:
            run_metadata.setdefault("_extension_labels", []).append(
                {"entry_id": str(entry_id or ""), "label": label}
            )

        def _get_active_tools() -> list[str]:
            available = set(_available_tool_names())
            if agent_session is not None and agent_session.active_tool_names is not None:
                return [
                    name for name in agent_session.active_tool_names if name in available
                ]
            if hasattr(runner, "_pending_active_tools"):
                return [
                    str(name)
                    for name in getattr(runner, "_pending_active_tools") or []
                    if str(name) in available
                ]
            state = _published_runtime_state()
            if state is None:
                state = getattr(self, "_extension_runtime_states", {}).get(
                    conversation_id
                )
            if isinstance(state, dict) and "active_tool_names" in state:
                return [
                    str(name)
                    for name in state.get("active_tool_names") or []
                    if str(name) in available
                ]
            return _default_active_tool_names()

        def _get_all_tools() -> list[dict[str, Any]]:
            tools: list[dict[str, Any]] = []
            get_tool = getattr(tool_registry, "get_tool", None)
            source_info_for_tool = getattr(runner, "source_info_for_tool", None)
            for name in _available_tool_names():
                tool = get_tool(name) if callable(get_tool) else None
                if tool is None:
                    continue
                try:
                    schema = tool.model_schema() or tool.get_schema()
                    definition = getattr(tool, "definition", None)
                    raw_guidelines = getattr(
                        definition,
                        "prompt_guidelines",
                        getattr(tool, "prompt_guidelines", ()),
                    )
                    source_info = (
                        source_info_for_tool(name)
                        if callable(source_info_for_tool)
                        else None
                    )
                    if not isinstance(source_info, dict):
                        source_info = {
                            "path": f"<builtin:{name}>",
                            "source": "builtin",
                            "scope": "temporary",
                            "origin": "top-level",
                        }
                    tools.append(
                        {
                            "name": name,
                            "description": str(
                                getattr(schema, "description", "")
                                or getattr(tool, "description", "")
                                or ""
                            ),
                            "parameters": getattr(schema, "parameters", {"type": "object"}),
                            "promptGuidelines": (
                                [str(item) for item in raw_guidelines]
                                if raw_guidelines
                                else None
                            ),
                            "sourceInfo": source_info,
                        }
                    )
                except Exception:
                    continue
            return tools

        def _set_active_tools(names: Any) -> list[str]:
            requested = list(
                dict.fromkeys(
                    str(name).strip()
                    for name in (names or [])
                    if str(name).strip()
                )
            )
            available = set(_available_tool_names())
            selected = [name for name in requested if name in available]
            state = _published_runtime_state()
            if state is None:
                setattr(runner, "_pending_active_tools", selected)
            else:
                state["active_tool_names"] = selected
            if agent_session is not None:
                agent_session.active_tool_names = tuple(selected)
            return selected

        def _refresh_tools() -> None:
            before = set(_available_tool_names())
            override_existing = bool(
                getattr(runner, "_tool_bind_override_existing", True)
            )
            detach = getattr(runner, "detach_tool_registry", None)
            bind = getattr(runner, "bind_tool_registry", None)
            if not callable(detach) or not callable(bind):
                return
            detach()
            bind(tool_registry, override_existing=override_existing)
            after = _available_tool_names()
            added = [name for name in after if name not in before]
            if not added:
                return
            state = _published_runtime_state()
            if state is not None and "active_tool_names" in state:
                state["active_tool_names"] = list(
                    dict.fromkeys(
                        [*(state.get("active_tool_names") or []), *added]
                    )
                )
            elif hasattr(runner, "_pending_active_tools"):
                runner._pending_active_tools = list(
                    dict.fromkeys(
                        [*getattr(runner, "_pending_active_tools"), *added]
                    )
                )
            if agent_session is not None:
                current_active = list(agent_session.active_tool_names or ())
                agent_session.active_tool_names = tuple(
                    dict.fromkeys((*current_active, *added))
                )

        def _request_shutdown() -> bool:
            return self._schedule_extension_session_shutdown(
                conversation_id,
                runner,
            )

        def _get_commands() -> list[dict[str, Any]]:
            from backend.commands.catalog import get_enabled_composer_command_catalog

            extension_commands = [
                {
                    "name": command.name,
                    "description": str(command.description or ""),
                    "source": "extension",
                    "extension_path": command.extension_path,
                }
                for command in runner.get_commands()
            ]
            return [
                *extension_commands,
                *get_enabled_composer_command_catalog(
                    self.session_lifecycle.workspace_root_for_conversation(conversation),
                    resolve_active_workspace=False,
                ),
            ]

        def _model_execution_owner() -> RunContext:
            return getattr(runner, "execution_run_context", None) or owner_context

        async def _set_model(model: Any) -> bool:
            selection_owner = _model_execution_owner()
            snapshot = selection_owner.model_execution
            selected_catalog = snapshot.model_runtime if snapshot is not None else model_runtime
            if isinstance(model, dict):
                provider_name = str(model.get("provider") or "").strip()
                model_name = str(
                    model.get("id")
                    or model.get("model")
                    or model.get("modelId")
                    or ""
                ).strip()
            else:
                provider_name = str(getattr(model, "provider", "") or "").strip()
                model_name = str(
                    getattr(model, "id", "")
                    or getattr(model, "model_id", "")
                    or model
                    or ""
                ).strip()
            if not provider_name:
                provider_name = snapshot.provider if snapshot is not None else str(getattr(self, "provider", "") or "").strip()
            resolved_model = (
                selected_catalog.get_model(provider_name, model_name)
                if selected_catalog is not None
                else None
            )
            if (
                resolved_model is None
            ):
                return False
            published_state = getattr(self, "_extension_runtime_states", {}).get(
                conversation_id
            )
            if (
                not isinstance(published_state, LifecycleGenerationState)
                or not published_state.is_current(runner)
                or published_state.get("model_runtime") is not model_runtime
            ):
                # Candidate session_start runs before the atomic generation
                # swap. Validate now, then apply only after publication so a
                # later bind failure cannot mutate the live provider/model.
                setattr(runner, "_pending_model_selection", resolved_model)
                return True
            if snapshot is not None:
                from backend.agent.model_activation import ModelActivationRejected, ModelActivationTargetUnavailable

                activation = selection_owner.model_activation
                if activation is not None:
                    async with activation.updates:
                        ticket = activation.capture()
                        if not activation.admitted.config.feature_flags.enabled("step_model_switching"):
                            raise ModelActivationRejected("turn settings updates require the step_model_switching feature")
                        if provider_name != ticket.current.provider:
                            raise ModelActivationRejected("turn settings cannot change the admitted model provider")
                        await selected_catalog.refresh_oauth_credentials(provider_name)
                        await selected_catalog.refresh_provider_auth(provider_name)
                        previous_levels = model_thinking_levels(ticket.current.model_info, ticket.current.llm)
                        thinking_seed = ticket.current.thinking_level if previous_levels not in {(), ("off",)} else "medium"
                        selected = _publish_model_selection(provider_name, model_name, thinking_seed,
                            selection_owner=selection_owner, ticket=ticket)
                else:
                    await selected_catalog.refresh_oauth_credentials(provider_name)
                    await selected_catalog.refresh_provider_auth(provider_name)
                    previous_levels = model_thinking_levels(snapshot.model_info, snapshot.llm)
                    thinking_seed = snapshot.thinking_level if previous_levels not in {(), ("off",)} else "medium"
                    selected = _publish_model_selection(provider_name, model_name, thinking_seed,
                        selection_owner=selection_owner, ticket=None)
                await runner.emit({
                    "type": "model_select",
                    "model": {"provider": selected.provider, "id": selected.model},
                    "previousModel": {"provider": snapshot.provider, "id": snapshot.model},
                    "source": "next_provider_step",
                })
                return True
            setter = getattr(self, "_set_selected_provider_model", None)
            if not callable(setter):
                return False
            previous_provider = str(getattr(self, "provider", "") or "")
            previous_model = str(getattr(self, "selected_model", "") or "")
            previous_runtime_model = (
                model_runtime.get_model(previous_provider, previous_model)
                if model_runtime is not None
                else None
            )
            previous_thinking = _get_thinking_level()
            changed = await setter(
                provider_name,
                model_name,
                manual_override=True,
                model_runtime=model_runtime,
                emit_unavailable=False,
                conversation_id=conversation_id,
            )
            if not changed:
                return False
            selected_config = getattr(self, "config", None)
            selected_budget = getattr(selected_config, "token_budget", None)
            if selected_budget is not None:
                run_context_builder.bind_budget(selected_budget)
            active_llm = getattr(self, "llm", None)
            if active_llm is None:
                return False
            if agent_session is not None:
                agent_session.llm = active_llm
                agent_session.token_budget = selected_budget or agent_session.token_budget
                agent_session.agent_settings = getattr(
                    selected_config,
                    "agent",
                    agent_session.agent_settings,
                )
            run_context_builder.bind_llm(active_llm)
            # Match MiniCode AgentSession._getThinkingLevelForModelSwitch(): a
            # reasoning-capable current model carries its live session level
            # across the switch; a non-reasoning current model restores the
            # configured default (medium when unset) before target clamping.
            thinking_seed = (
                previous_thinking
                if bool(getattr(previous_runtime_model, "reasoning", False))
                else str(
                    getattr(getattr(selected_config, "llm", None), "reasoning_effort", "")
                    or "medium"
                ).strip().lower()
            )
            _apply_thinking_level(
                active_llm,
                resolved_model,
                thinking_seed,
            )
            emit = getattr(runner, "emit", None)
            current_provider = str(getattr(self, "provider", "") or "")
            current_model = str(getattr(self, "selected_model", "") or "")
            if callable(emit) and (
                previous_provider != current_provider or previous_model != current_model
            ):
                await emit(
                    {
                        "type": "model_select",
                        "model": {
                            "provider": current_provider,
                            "id": current_model,
                        },
                        "previousModel": {
                            "provider": previous_provider,
                            "id": previous_model,
                        },
                        "source": "set",
                    }
                )
            return True

        def _publish_model_selection(provider: str, model: str, level: str, *, selection_owner, ticket) -> ModelExecutionSnapshot:
            # Build before publishing; an in-flight request and its tools retain
            # their original adapter, budget and model identity.
            previous = ticket.current if ticket is not None else selection_owner.model_execution
            selected_catalog = previous.model_runtime
            config = _config_with_runtime_model_budget(
                replace(previous.config, llm=replace(previous.config.llm,
                    provider=provider, model=model, reasoning_effort=level)),
                model_runtime=selected_catalog, provider=provider, model=model,
            )
            adapter = _get_or_create_session_llm(self, config=config, provider=provider,
                model=model, model_runtime=selected_catalog, conversation_id=conversation_id)
            selected_model = (previous.model_info if (provider, model) == (previous.provider, previous.model)
                else selected_catalog.get_model(provider, model) if selected_catalog is not None else None)
            effective = _apply_thinking_level(adapter, selected_model, level)
            config = replace(config, llm=replace(config.llm, reasoning_effort=effective))
            selected = ModelExecutionSnapshot(config=config, llm=adapter, provider=provider, model=model,
                thinking_level=effective, model_runtime=selected_catalog,
                available_models=tuple(item.id for item in selected_catalog.get_models(provider)) if selected_catalog is not None else previous.available_models,
                models_source=previous.models_source, model_info=selected_model)
            if ticket is not None:
                from backend.config import load_config

                tool_context = selection_owner.context_builder._tool_execution_context
                live_config = load_config(cwd=tool_context.workspace_root, resolve_credentials=False)
                def original_execution_is_current():
                    generation = getattr(self, "_extension_runtime_states", {}).get(conversation_id)
                    return (_model_execution_owner() is selection_owner and isinstance(generation, LifecycleGenerationState)
                        and generation.is_current(runner))
                ticket.state.commit(ticket, selected, live_config=live_config, is_current=original_execution_is_current)
            else:
                if selection_owner is owner_context:
                    self.conversation_repo.update_model_selection(conversation_id,
                        provider=provider, model=model, reasoning_effort=effective)
                selection_owner.model_execution = selected
            if selection_owner.retain_model is not None and selection_owner.extension_actions is not None:
                selection_owner.retain_model(adapter, selection_owner.extension_actions.execution_task)
            if ticket is None and selection_owner is owner_context and agent_session is not None:
                agent_session.llm = adapter
                agent_session.token_budget = config.token_budget
            return selected

        def _get_thinking_level() -> str:
            snapshot = _model_execution_owner().model_execution
            if snapshot is not None:
                return snapshot.thinking_level
            return str(getattr(getattr(getattr(self, "config", None), "llm", None), "reasoning_effort", "") or "off")

        def _set_thinking_level(level: Any) -> str:
            previous = _get_thinking_level()
            selection_owner = _model_execution_owner()
            snapshot = selection_owner.model_execution
            if snapshot is not None:
                from backend.agent.model_activation import ModelActivationRejected

                activation = selection_owner.model_activation
                if activation is not None and activation.updates.locked():
                    raise ModelActivationRejected("a running-turn model settings update is already in progress")
                ticket = activation.capture() if activation is not None else None
                value = _publish_model_selection(snapshot.provider, snapshot.model, str(level or "off"),
                    selection_owner=selection_owner, ticket=ticket).thinking_level
            else:
                active_llm = agent_session.llm if agent_session is not None else run_llm
                current_provider = str(getattr(self, "provider", "") or "")
                current_model = str(getattr(self, "selected_model", "") or "")
                selected_model = model_runtime.get_model(current_provider, current_model) if model_runtime is not None else None
                value = _apply_thinking_level(active_llm, selected_model, level)
                self.conversation_repo.update_model_selection(conversation_id,
                    provider=current_provider, model=current_model, reasoning_effort=value)
            emit = getattr(runner, "emit", None)
            if callable(emit) and previous != value:
                asyncio.create_task(emit({"type": "thinking_level_select", "level": value,
                    "previousLevel": previous, "source": "next_provider_step"}))
            return value

        async def _exec(command: Any, args: Any = None, options: Any = None) -> Any:
            """Run extension commands through MiniCode's canonical shell tool.

            Extensions never receive a raw subprocess capability.  The live
            turn context is installed by loop bootstrap and carries the
            permission checker, sandbox policy, cancellation event, deadline,
            artifact store, and ownership metadata used by ``run_command``.
            Approval-required requests fail closed here because an extension
            action has no model tool-call receipt to attach to the websocket
            approval protocol.
            """
            from uuid import uuid4

            from backend.agent.context import clone_context_builder
            from backend.agent.state import AgentState
            from backend.agent.tool_batch_execution import execute_tool_batch
            from backend.llm.base import ToolCallEvent
            from backend.tools.base import ToolResult

            tool_context = getattr(runner, "execution_tool_context", None) or run_metadata.get("_tool_execution_context")
            if tool_context is None:
                raise RuntimeError("extension exec is only available during an active MiniCode turn")
            command_text = str(command or "").strip()
            if not command_text:
                return ToolResult(content="Missing command", is_error=True, status="failed")
            argv = [str(item) for item in (args or ())]
            if argv:
                import os
                import shlex

                command_text = (
                    subprocess.list2cmdline([command_text, *argv])
                    if os.name == "nt"
                    else shlex.join([command_text, *argv])
                )
            options_map = dict(options) if isinstance(options, dict) else {}
            registry = tool_context.tool_registry or tool_registry
            tool = registry.get_tool("exec_command") or registry.get_tool("run_command")
            if tool is None:
                raise RuntimeError("MiniCode shell execution capability is unavailable")
            if tool.name == "exec_command":
                if "cwd" in options_map:
                    options_map["workdir"] = options_map.pop("cwd")
                request_args = {"cmd": command_text, **options_map}
            else:
                request_args = {"command": command_text, **options_map}
            permission_context = getattr(tool_context, "permission", None)
            checker = getattr(tool_context, "permission_checker", None) or getattr(
                self, "permission_checker", None
            )
            metadata = getattr(tool_context, "metadata", {})
            parent_context = metadata.get("_context_builder") if isinstance(metadata, dict) else None
            parent_state = metadata.get("_agent_state") if isinstance(metadata, dict) else None
            if parent_context is None or parent_state is None or checker is None:
                raise RuntimeError("extension exec is missing canonical tool execution bindings")
            command_context = clone_context_builder(parent_context)
            command_state = AgentState(
                user_message=f"extension exec: {command_text}",
                max_iterations=max(1, int(getattr(parent_state, "max_iterations", 1) or 1)),
            )
            call_id = f"extension_exec_{uuid4().hex}"
            result_event = None
            batch = execute_tool_batch(
                [ToolCallEvent(id=call_id, name=tool.name, arguments=request_args)],
                ctx=command_context,
                state=command_state,
                tool_registry=registry,
                permission_checker=checker,
                approval_handler=None,
                skill_manager=None,
                permission_context=permission_context,
                tool_ctx=tool_context,
            )
            try:
                async for event in batch:
                    if event.type == "tool_result" and str(event.data.get("id") or "") == call_id:
                        result_event = event
            finally:
                await batch.aclose()
            if result_event is None:
                return ToolResult(
                    content="Extension command ended without a canonical tool result.",
                    is_error=True,
                    status="failed",
                )
            return ToolResult(
                content=str(result_event.data.get("summary") or ""),
                is_error=bool(result_event.data.get("is_error")),
                status=str(result_event.data.get("status") or ""),
                artifact_id=str(result_event.data.get("artifact_id") or "") or None,
                duration_ms=result_event.data.get("duration_ms"),
                display_summary=str(result_event.data.get("display_summary") or ""),
                result_kind=str(result_event.data.get("result_kind") or "") or None,
                limitation=str(result_event.data.get("limitation") or "") or None,
                artifact_kind=str(result_event.data.get("artifact_kind") or "") or None,
                artifact_media_type=str(result_event.data.get("artifact_media_type") or "") or None,
                artifact_bytes=result_event.data.get("artifact_bytes"),
                request_digest=str(result_event.data.get("request_digest") or ""),
                cleanup_receipt=dict(result_event.data.get("cleanup_receipt") or {}),
            )

        actions = {
            "send_message": _send_message,
            "send_user_message": _send_user_message,
            "append_entry": _append_entry,
            "set_session_name": _set_session_name,
            "get_session_name": _get_session_name,
            "set_label": _set_label,
            "get_active_tools": _get_active_tools,
            "get_all_tools": _get_all_tools,
            "set_active_tools": _set_active_tools,
            "get_commands": _get_commands,
            "set_model": _set_model,
            "get_thinking_level": _get_thinking_level,
            "set_thinking_level": _set_thinking_level,
            "refresh_tools": _refresh_tools,
            "shutdown": _request_shutdown,
            "exec": _exec,
        }
        if callable(bind_actions):
            bind_actions(actions)

        async def _wait_for_idle() -> None:
            task = self.run_manager.run_tasks.get(conversation_id)
            if isinstance(task, asyncio.Task) and not task.done():
                if task is asyncio.current_task():
                    raise RuntimeError(
                        "An extension cannot wait for the agent turn that is currently executing it"
                    )
                await asyncio.shield(task)

        async def _reload_extensions() -> None:
            nonlocal tool_registry
            task = self.run_manager.run_tasks.get(conversation_id)
            if isinstance(task, asyncio.Task) and not task.done():
                raise RuntimeError(
                    "Extension reload requires an idle conversation; await wait_for_idle() from a command context"
                )
            discover_skills = getattr(self.skill_manager, "discover", None)
            if callable(discover_skills):
                discover_skills()
            from backend.commands.slash_commands import refresh_slash_commands

            refresh_slash_commands(self.command_registry,
                self.session_lifecycle.workspace_root_for_conversation(conversation), resolve_active_workspace=False)
            tool_registry = self._conversation_tool_registry(
                conversation_id,
                workspace_root=self.session_lifecycle.workspace_root_for_conversation(conversation),
                force_rebuild=True,
            )
            refreshed = await self._ensure_lifecycle_runtime(
                conversation_id=conversation_id,
                workspace_root=self.session_lifecycle.workspace_root_for_conversation(conversation),
                tool_registry=tool_registry,
                force_reload=True,
                reload_reason="reload",
            )
            if refreshed is None:
                raise RuntimeError("Extension reload did not produce an active runtime")
            if agent_session is not None and getattr(self, "llm", None) is not None:
                agent_session.llm = self.llm
                selected_config = getattr(self, "config", None)
                selected_budget = getattr(selected_config, "token_budget", None)
                if selected_budget is not None:
                    agent_session.token_budget = selected_budget
                    run_context_builder.bind_budget(selected_budget)
                run_context_builder.bind_llm(self.llm)
            tool_registry = (
                self._extension_runtime_state(conversation_id).get("registry")
                or tool_registry
            )
            if agent_session is not None:
                agent_session.tool_registry = tool_registry
                available_after_reload = set(_activatable_tool_names(tool_registry))
                published_after_reload = self._extension_runtime_state(
                    conversation_id
                ).get("active_tool_names")
                if isinstance(published_after_reload, list):
                    agent_session.active_tool_names = tuple(
                        str(name)
                        for name in published_after_reload
                        if str(name) in available_after_reload
                    )
            # The new MiniCode generation owns a fresh runtime.  Rebind the host
            # projections that were intentionally absent during factory load.
            self._bind_lifecycle_runtime_host_actions(
                refreshed,
                conversation=conversation,
                tool_registry=tool_registry,
                run_metadata=run_metadata,
                run_context_builder=run_context_builder,
                run_llm=run_llm,
                cancel_event=cancel_event,
                model_runtime=model_runtime,
                model_registry=model_registry,
                agent_session=agent_session,
                run_context=owner_context,
            )
            self._mark_lifecycle_runtime_host_actions_bound(
                conversation_id,
                refreshed,
            )
            from backend.commands.catalog import get_enabled_composer_command_catalog

            await self.send_payload(
                {
                    "type": "commands.list",
                    "conversation_id": conversation_id,
                    "commands": [
                        *self.command_registry.list_extension_slash_commands(
                            scope_id=conversation_id
                        ),
                        *get_enabled_composer_command_catalog(
                            self.session_lifecycle.workspace_root_for_conversation(conversation),
                            resolve_active_workspace=False,
                        ),
                    ],
                },
                log_context="commands.list",
            )
            await self.session_lifecycle.send_runtime_capabilities(
                source="extension.reload"
            )

        async def _compact(options: Any = None) -> Any:
            from backend.ws.compaction_coordinator import compact_conversation
            from backend.llm.base import LLMTurnContext

            snapshot = owner_context.active_model_execution or owner_context.model_execution
            active_llm = snapshot.llm if snapshot is not None else (agent_session.llm if agent_session is not None else run_llm)
            run_context_builder.bind_llm(active_llm)
            _lease_session_llm_for_current_task(self, active_llm)
            llm_turn_context = owner_context.llm_turn_context
            if llm_turn_context is None:
                llm_turn_context = LLMTurnContext(
                    cost_session_id=str(conversation_id or ""),
                    lifecycle_runtime=runner,
                )
                owner_context.llm_turn_context = llm_turn_context
            else:
                llm_turn_context.lifecycle_runtime = runner
            run_context_builder.bind_llm_turn_context(llm_turn_context)
            options_map = options if isinstance(options, dict) else {}
            # MiniCode's compact options carry customInstructions
            # (agent-harness.ts); accept both it and the legacy focus key.
            focus = (
                str(options_map.get("customInstructions") or "").strip()
                or str(options_map.get("focus") or "").strip()
                or None
            )
            committed = await compact_conversation(
                self,
                conversation_id=conversation_id,
                context_builder=run_context_builder,
                focus=focus or "",
            )
            return committed.summary

        def _context_model():
            selection_owner = _model_execution_owner()
            snapshot = selection_owner.active_model_execution or selection_owner.model_execution
            if snapshot is not None and snapshot.model_info is not None:
                return snapshot.model_info
            provider = snapshot.provider if snapshot is not None else str(getattr(self, "provider", "") or "")
            model = snapshot.model if snapshot is not None else str(getattr(self, "selected_model", "") or "")
            catalog = snapshot.model_runtime if snapshot is not None else model_runtime
            return catalog.get_model(provider, model) if catalog is not None else None

        context_actions = {
            "model": _context_model,
            "session_manager": lambda: self,
            "model_registry": lambda: model_registry,
            "is_idle": lambda: not bool(
                isinstance(
                    self.run_manager.run_tasks.get(conversation_id),
                    asyncio.Task,
                )
                and not self.run_manager.run_tasks[conversation_id].done()
            ),
            "is_project_trusted": lambda: bool(
                self.session_lifecycle.workspace_root_for_conversation(conversation)
                and is_workspace_trusted(
                    self.session_lifecycle.workspace_root_for_conversation(conversation)
                )
            ),
            "abort": lambda: cancel_event.set() if isinstance(cancel_event, asyncio.Event) else None,
            "has_pending_messages": lambda: bool(
                run_manager
                and run_manager.pending_turn_input_snapshot()
            ),
            "get_context_usage": lambda: getattr(run_context_builder, "context_usage", lambda: {})(),
            "compact": _compact,
            "get_system_prompt": lambda: str(
                run_metadata.get("_extension_system_prompt") or ""
            ),
            "get_system_prompt_options": lambda: {
                "cwd": str(
                    self.session_lifecycle.workspace_root_for_conversation(conversation)
                    or Path.cwd()
                )
            },
            "wait_for_idle": _wait_for_idle,
            "reload": _reload_extensions,
        }
        if callable(bind_context_actions):
            bind_context_actions(context_actions)

    def _mark_lifecycle_runtime_host_actions_bound(
        self,
        conversation_id: str,
        runner: Any,
    ) -> None:
        """Mark only the still-published MiniCode generation as fully host-bound."""

        states = getattr(self, "_extension_runtime_states", None)
        if not isinstance(states, dict):
            return
        state = states.get(str(conversation_id or "").strip())
        if isinstance(state, LifecycleGenerationState) and state.is_current(runner):
            state["host_actions_bound"] = True

    async def _bind_lifecycle_runtime_command_snapshot(
        self,
        runner: Any,
        *,
        conversation: Any,
        tool_registry: Any,
        model_runtime: Any | None = None,
        model_registry: Any | None = None,
        skill_manager: Any | None = None,
        config: AppConfig | None = None,
    ) -> None:
        """Bind a conversation-owned MiniCode command context outside an Agent turn.

        Pi constructs and binds the replacement AgentSession runtime before
        publishing its command surface.  MiniCode keeps the same ownership
        boundary by giving a candidate runner an immutable conversation
        snapshot; an active turn may immediately replace this with its exact
        live ContextBuilder after publication.
        """

        conversation_id = str(getattr(conversation, "id", "") or "").strip()
        if not conversation_id:
            raise ValueError("conversation id is required to bind extension actions")
        workspace_root = self.session_lifecycle.workspace_root_for_conversation(conversation)
        config = _config_with_runtime_model_budget(
            config if config is not None else load_config(cwd=workspace_root),
            model_runtime=model_runtime,
            provider=str(getattr(self, "provider", "") or ""),
            model=str(getattr(self, "selected_model", "") or ""),
        )
        run_llm = getattr(self, "llm", None)
        if self.ws_manager is not None:
            store_id = await to_thread_cancel_safe(self.conversation_repo.store_instance_id)
            thread = self.ws_manager.execution_contexts.thread_runtime(store_id, conversation_id)
            config = replace(config, memories=thread.capture_memory_settings(config.memories))
        from backend.memory.settings import apply_conversation_memory_overrides, memory_policy_snapshot
        from backend.tools.memory_tools import memory_tools_for_run
        config = replace(
            config,
            memories=apply_conversation_memory_overrides(config.memories, conversation),
        )
        memory_policy = memory_policy_snapshot(config)
        run_memory_manager = getattr(self, "memory_manager", None) if memory_policy["enabled"] and memory_policy["use_memories"] else None
        if memory_policy["enabled"] and memory_policy["use_memories"]:
            from backend.memory.manager import MemoryManager

            run_memory_manager = await to_thread_cancel_safe(MemoryManager.for_workspace,
                workspace_root, version=config.memories.version)
        tool_registry = memory_tools_for_run(
            tool_registry,
            run_memory_manager.file_memory
            if (run_memory_manager is not None and config.memories.dedicated_tools)
            else None,
        )
        context_builder = ContextBuilder(
            token_budget=config.token_budget,
            agent_settings=config.agent,
            skill_executor=getattr(self, "skill_executor", None),
            memory_manager=run_memory_manager,
            llm=run_llm,
            skill_manager=skill_manager if skill_manager is not None else self.skill_manager,
            conversation_id=conversation_id,
            workspace_root=workspace_root,
            developer_instructions=config.developer_instructions,
            skill_config_stack=config.config_layer_stack,
        )
        state = self._extension_runtime_state(conversation_id)
        await to_thread_cancel_safe(context_builder.load_snapshot,
            dict(getattr(conversation, "context_snapshot", {}) or {})
        )
        # History reconstruction yields to input reception and other streams.
        # A turn can bind its live context, or retire this generation, while
        # the worker prepares the independent command snapshot.
        task = self.run_manager.run_tasks.get(conversation_id)
        if state.get("shutting_down") or not runner.active or (state.is_current(runner) and isinstance(task, asyncio.Task)
                and not task.done() and state.get("host_actions_bound")):
            return
        cancel_event = self.run_manager.cancel_events.get(conversation_id)
        self._bind_lifecycle_runtime_host_actions(
            runner,
            conversation=conversation,
            tool_registry=tool_registry,
            run_metadata={
                "conversation_id": conversation_id,
                "_extension_command_context": True,
                "memory_settings": memory_policy,
            },
            run_context_builder=context_builder,
            run_llm=run_llm,
            cancel_event=(
                cancel_event if isinstance(cancel_event, asyncio.Event) else None
            ),
            model_runtime=model_runtime,
            model_registry=model_registry,
        )

    async def _ensure_extension_commands_for_conversation(
        self, conversation_id: str, *, bind_command_context: bool = True,
    ) -> Any | None:
        """Materialize the MiniCode command surface before slash dispatch/catalog reads."""

        clean_id = str(conversation_id or "").strip()
        if not clean_id:
            return None
        conversation = await to_thread_cancel_safe(self.conversation_repo.get_conversation_summary, clean_id)
        if conversation is None:
            return None
        if bind_command_context and not conversation.execution_cwd:
            # Legacy dispatch may recover cwd from the full saved context.
            # Catalog-only readers keep their existing metadata-only scope.
            conversation = await to_thread_cancel_safe(self.conversation_repo.get_conversation, clean_id)
            if conversation is None:
                return None
        workspace_root = self.session_lifecycle.workspace_root_for_conversation(conversation)
        config = await to_thread_cancel_safe(load_config, cwd=workspace_root)
        refresh = getattr(self, "refresh_tool_registry_if_mcp_changed", None)
        if callable(refresh):
            refresh(allow_when_busy=False, workspace_root=workspace_root, config_snapshot=config)
        tool_registry = self._conversation_tool_registry(
            clean_id,
            workspace_root=workspace_root,
            config=config,
        )
        runner = await self._ensure_lifecycle_runtime(
            conversation_id=clean_id,
            workspace_root=workspace_root,
            tool_registry=tool_registry,
            config=config,
        )
        if runner is None:
            return None
        # Catalog readers use the published generation. Executable candidates
        # were bound before publication; slash dispatch captures current history.
        if not bind_command_context or not runner.extensions:
            from backend.ws.model_prewarm import schedule_model_prewarm

            if clean_id == self.active_conversation_id:
                schedule_model_prewarm(self, clean_id)
            return runner
        tool_registry = (
            self._extension_runtime_state(clean_id).get("registry") or tool_registry
        )

        state = self._extension_runtime_state(clean_id)
        task = self.run_manager.run_tasks.get(clean_id)
        if (
            isinstance(task, asyncio.Task)
            and not task.done()
            and state.is_current(runner)
            and bool(state.get("host_actions_bound"))
        ):
            # The active turn already installed the exact AgentSession binding.
            # A freshly reloaded generation is also pre-bound to its own
            # command snapshot before publication.  Do not overwrite either
            # context while streaming.
            return runner

        await self._bind_lifecycle_runtime_command_snapshot(
            runner,
            conversation=await to_thread_cancel_safe(self.conversation_repo.get_conversation, clean_id),
            tool_registry=tool_registry,
            config=config,
        )
        self._mark_lifecycle_runtime_host_actions_bound(clean_id, runner)
        return runner

    async def refresh_plugin_runtime_state(
        self,
        *,
        reason: str = "plugin.settings",
    ) -> dict[str, Any]:
        """Atomically refresh conversation-owned Hook and MiniCode generations.

        Claude Code publishes a freshly loaded plugin component snapshot only
        after discovery succeeds.  Pi rebuilds the complete extension runner
        and tool registry on reload.  This session-level refresh composes those
        two lifecycle rules without interrupting an in-flight Agent turn: the
        turn keeps its captured generation, while commands and the next turn
        observe the newly published one.
        """

        refresh_reason = str(reason or "plugin.settings").strip() or "plugin.settings"
        report: dict[str, Any] = {
            "ok": True,
            "reason": refresh_reason,
            "refreshed_hooks": [],
            "reloaded_extensions": [],
            "deferred_retirements": [],
            "invalidated_runs": [],
            "warnings": [],
            "errors": [],
        }

        from backend.config import load_config_layer_stack
        from backend.hooks.manager import (
            iter_hook_managers_for_owner,
            load_hook_manager_for_workspace,
            register_hook_manager_for_session,
        )

        owner_session_id = str(getattr(self, "session_id", "") or "")
        hook_scopes = iter_hook_managers_for_owner(owner_session_id)
        for scope_id, previous in hook_scopes:
            try:
                scope_kind = str(getattr(previous, "scope_kind", "") or "")
                is_session_root_scope = (
                    scope_kind == "session"
                    or (scope_id == owner_session_id and not CONVERSATION_ID_PATTERN.fullmatch(scope_id))
                )
                if is_session_root_scope:
                    workspace_root = (
                        getattr(previous, "workspace_root", None)
                        or self.session_lifecycle.workspace_root
                    )
                    next_scope_kind = "session"
                else:
                    conversation = await to_thread_cancel_safe(self.conversation_repo.get_conversation, scope_id)
                    workspace_root = (
                        self.session_lifecycle.workspace_root_for_conversation(conversation)
                        if conversation is not None
                        else getattr(previous, "workspace_root", None)
                    )
                    next_scope_kind = "conversation"
                config_stack = load_config_layer_stack(cwd=workspace_root)
                refreshed = load_hook_manager_for_workspace(
                    workspace_root,
                    config_layer_stack=config_stack,
                    session_id=scope_id,
                    owner_session_id=self.session_id,
                )
                register_hook_manager_for_session(
                    scope_id,
                    refreshed,
                    owner_session_id=owner_session_id,
                    scope_kind=next_scope_kind,
                )
                report["refreshed_hooks"].append(
                    {
                        "scope_id": scope_id,
                        "scope_kind": next_scope_kind,
                        "workspace_root": (
                            str(workspace_root) if workspace_root is not None else ""
                        ),
                        "fingerprint": str(
                            getattr(refreshed, "registry_fingerprint", "") or ""
                        ),
                    }
                )
            except Exception as exc:
                report["ok"] = False
                report["errors"].append(
                    f"Hook refresh failed for {scope_id}: {exc}"
                )
                logger.exception(
                    "Failed to refresh Claude hook generation for session %s scope %s",
                    getattr(self, "session_id", ""),
                    scope_id,
                )

        run_manager = getattr(self, "run_manager", None)
        active_runs = (
            run_manager.active_run_contexts()
            if run_manager is not None and hasattr(run_manager, "active_run_contexts")
            else ()
        )
        for conversation_id, run_context in active_runs:
            try:
                run_workspace = getattr(getattr(run_context, "workspace_context", None), "root_path", None)
                if run_workspace is None:
                    conversation = await to_thread_cancel_safe(self.conversation_repo.get_conversation, conversation_id)
                    run_workspace = (
                        self.session_lifecycle.workspace_root_for_conversation(conversation)
                        if conversation is not None
                        else self.session_lifecycle.workspace_root
                    )
                run_config_stack = load_config_layer_stack(cwd=run_workspace)
                run_context.invalidate_plugin_capabilities(run_config_stack)
                report["invalidated_runs"].append(conversation_id)
            except Exception as exc:
                report["warnings"].append(
                    f"Run capability invalidation failed for {conversation_id}: {exc}"
                )
                logger.warning(
                    "Failed to invalidate active plugin capabilities for run %s",
                    conversation_id,
                    exc_info=True,
                )

        extension_scope_ids = list(
            str(scope_id or "").strip()
            for scope_id in getattr(self, "_extension_runtime_states", {})
            if str(scope_id or "").strip()
        )
        active_conversation_id = str(
            getattr(self, "active_conversation_id", "") or ""
        ).strip()
        if (
            active_conversation_id
            and active_conversation_id not in extension_scope_ids
        ):
            extension_scope_ids.append(active_conversation_id)

        for conversation_id in extension_scope_ids:
            conversation = await to_thread_cancel_safe(self.conversation_repo.get_conversation, conversation_id)
            if conversation is None:
                report["warnings"].append(
                    f"Skipped extension refresh for missing conversation {conversation_id}"
                )
                continue
            workspace_root = self.session_lifecycle.workspace_root_for_conversation(conversation)
            state = self._extension_runtime_state(conversation_id)
            previous_runner = state.runtime
            running_task = self.run_manager.run_tasks.get(conversation_id)
            defer_until = (
                running_task
                if isinstance(running_task, asyncio.Task) and not running_task.done()
                else None
            )
            try:
                tool_registry = self._conversation_tool_registry(
                    conversation_id,
                    workspace_root=workspace_root,
                )
                refreshed_runner = await self._ensure_lifecycle_runtime(
                    conversation_id=conversation_id,
                    workspace_root=workspace_root,
                    tool_registry=tool_registry,
                    force_reload=True,
                    reload_reason=refresh_reason,
                    defer_previous_shutdown_until=defer_until,
                )
                current_state = self._extension_runtime_state(conversation_id)
                current_runner = current_state.runtime
                if refreshed_runner is None or current_runner is None:
                    raise RuntimeError("candidate did not produce an active extension runner")
                if previous_runner is not None and current_runner is previous_runner:
                    # Candidate discovery/binding failed. The lifecycle owner
                    # intentionally kept the last known-good generation.
                    report["ok"] = False
                    report["errors"].append(
                        "Extension refresh failed for "
                        f"{conversation_id}; retained the last known-good generation"
                    )
                    continue
                entry = {
                    "conversation_id": conversation_id,
                    "workspace_root": (
                        str(workspace_root) if workspace_root is not None else ""
                    ),
                    "generation": int(
                        getattr(current_runner, "generation", 0) or 0
                    ),
                    "deferred_previous_shutdown": bool(
                        defer_until is not None and previous_runner is not None
                    ),
                }
                report["reloaded_extensions"].append(entry)
                if entry["deferred_previous_shutdown"]:
                    report["deferred_retirements"].append(conversation_id)
                load_result = current_state.get("result")
                for load_error in list(getattr(load_result, "errors", []) or []):
                    if not isinstance(load_error, dict):
                        continue
                    report["warnings"].append(
                        "Extension source unavailable for "
                        f"{conversation_id} ({load_error.get('path', '<unknown>')}): "
                        f"{load_error.get('error', 'unknown error')}"
                    )
            except Exception as exc:
                report["ok"] = False
                report["errors"].append(
                    f"Extension refresh failed for {conversation_id}: {exc}"
                )
                logger.exception(
                    "Failed to refresh MiniCode extension generation for session %s conversation %s",
                    getattr(self, "session_id", ""),
                    conversation_id,
                )

        if active_conversation_id and self.is_connected:
            try:
                from backend.commands.catalog import (
                    get_enabled_composer_command_catalog,
                )

                active_conversation = await to_thread_cancel_safe(
                    self.conversation_repo.get_conversation,
                    active_conversation_id,
                )
                active_workspace_root = (
                    self.session_lifecycle.workspace_root_for_conversation(active_conversation)
                    if active_conversation is not None
                    else None
                )
                await self.send_payload(
                    {
                        "type": "commands.list",
                        "conversation_id": active_conversation_id,
                        "commands": [
                            *self.command_registry.list_extension_slash_commands(
                                scope_id=active_conversation_id
                            ),
                            *get_enabled_composer_command_catalog(
                                active_workspace_root,
                                resolve_active_workspace=False,
                            ),
                        ],
                    },
                    log_context="commands.list",
                )
                await self.session_lifecycle.send_runtime_capabilities(
                    source=refresh_reason
                )
            except Exception as exc:
                report["ok"] = False
                report["errors"].append(
                    f"Runtime capability projection failed: {exc}"
                )
                logger.exception(
                    "Failed to project refreshed plugin runtime for session %s",
                    getattr(self, "session_id", ""),
                )

        return report

    async def _run_agent(
        self,
        user_message: str,
        *,
        attachments: list[dict[str, Any]] | None = None,
        conversation_id: str | None = None,
        metadata: dict[str, Any] | None = None,
        cancel_event: asyncio.Event | None = None,
        run_context: RunContext | None = None,
    ) -> None:
        target_conversation_id = conversation_id or self.active_conversation_id or ""
        if not target_conversation_id:
            self._ensure_active_conversation()
            target_conversation_id = self.active_conversation_id or ""
        # _start_agent_run already copied caller metadata for this task. Keep
        # this exact object so admission facts (run_id/runtime) remain visible
        # to the scheduler if setup fails before QueryEngine takes over.
        run_metadata = metadata if isinstance(metadata, dict) else {}
        owner_id = ":".join(
            part
            for part in (
                "ws",
                str(getattr(self, "session_id", "") or ""),
                str(run_metadata.get("_run_task_id") or ""),
            )
            if part
        )
        query_guards = conversation_query_guards()
        run_context = run_context or RunContext()
        if run_context.turn_owner_task is None:
            run_context.prepare_turn_owner()
        run_context.turn_kind = "review" if run_metadata.get("code_review") is not None else "regular"
        run_context.accept_scheduled_input = lambda command: self.run_manager.enqueue_scheduled_input(target_conversation_id, command,
            expected_turn_id=str(run_metadata.get("run_id") or "").strip())
        transition = run_metadata.pop("_conversation_transition", None)
        query_claim = run_context.reserved_query_claim
        run_context.reserved_query_claim = None
        if query_claim is None:
            query_claim = (query_guards.handoff(transition, owner_id=owner_id, owner=run_context) if transition is not None
                else query_guards.try_start(target_conversation_id, owner_id=owner_id, owner=run_context))
        if query_claim is None:
            active_claim = query_guards.active_claim(target_conversation_id)
            message_id = _client_assistant_message_id(run_metadata)
            await self.send_event(AgentEvent(
                type="error",
                data={
                    "message": "This conversation already has an active turn. Queue the message as steer/follow-up or wait for completion.",
                    "recoverable": True,
                    "error_type": "conversation_busy",
                    "conversation_id": target_conversation_id,
                    "active_generation": active_claim.generation if active_claim else 0,
                    **({"message_id": message_id} if message_id else {}),
                },
            ))
            done_event = AgentEvent.done(
                status="failed",
                reason="conversation_busy",
            )
            done_event.data["conversation_id"] = target_conversation_id
            if message_id:
                done_event.data["message_id"] = message_id
            await self.send_event(done_event)
            run_manager = getattr(self, "run_manager", None)
            if run_manager is not None:
                run_manager.mark_terminal_status(target_conversation_id, "failed")
                run_manager.mark_delivery_complete(
                    target_conversation_id,
                    str(run_metadata.get("_run_task_id") or ""),
                )
            return
        if transition is not None:
            query_guards.bind_owner(query_claim, run_context)
        run_context.lifecycle_cleanup_tasks = self.run_manager.lifecycle_cleanup_tasks_for(
            target_conversation_id
        )
        try:
            run_metadata["conversation_run_generation"] = query_claim.generation
            from backend.official_agents.session_store import OfficialSessionStore
            official_binding = await asyncio.to_thread(OfficialSessionStore(self.conversation_repo).get, target_conversation_id)
            if official_binding is not None:
                from backend.official_agents.session_runner import run_official_conversation
                await run_official_conversation(self, conversation_id=target_conversation_id,
                    binding=official_binding, prompt=user_message, metadata=run_metadata,
                    run_context=run_context, cancel_event=cancel_event, attachments=attachments)
                return
            goal_record = None
            if (run_context.start_request is None
                    and await to_thread_cancel_safe(self.conversation_repo.get_conversation_summary, target_conversation_id) is not None):
                run_context.start_request = self.capture_agent_run_request(target_conversation_id)
            conversation_store_id = await asyncio.to_thread(self.conversation_repo.store_instance_id)
            run_context.environment_thread_runtime = self.execution_contexts.thread_runtime(
                conversation_store_id, target_conversation_id)
            from backend.services.goal_runtime import GoalTurnAccounting
            if run_context.start_request is not None:
                goal_config = run_context.start_request.config
            else:
                goal_record = await to_thread_cancel_safe(self.conversation_repo.get_conversation_summary, target_conversation_id)
                goal_config = load_config(cwd=self.session_lifecycle.workspace_root_for_conversation(goal_record), resolve_credentials=False)
            goals_enabled = goal_config.feature_flags.enabled("goals")
            plan_collaboration_mode = is_plan_collaboration_mode(
                run_metadata,
                start_request=run_context.start_request,
                conversation=goal_record,
            )
            if (isinstance(run_context.start_request, AgentRunRequest)
                    and ("agent_mode" in run_metadata or "collaboration_mode" in run_metadata or "code_review" in run_metadata)):
                effective_mode = (
                    "plan"
                    if plan_collaboration_mode
                    else "build"
                    if run_metadata.get("code_review")
                    else str(run_metadata.get("agent_mode") or run_context.start_request.agent_mode or "build").strip().lower()
                )
                if effective_mode and effective_mode != run_context.start_request.agent_mode:
                    run_context.start_request = replace(run_context.start_request, agent_mode=effective_mode)
            wall_clock = run_context.environment_thread_runtime.goal_wall_clock
            if not goals_enabled or plan_collaboration_mode:
                wall_clock.clear_active(wall_clock.goal_id)
            run_context.goal_accounting = (
                GoalTurnAccounting(
                    self.conversation_repo,
                    target_conversation_id,
                    wall_clock=wall_clock,
                    automatic=bool(run_metadata.get("_goal_continuation")),
                )
                if goals_enabled and not plan_collaboration_mode
                else None
            )
            if run_metadata.get("_goal_continuation") and (not goals_enabled or plan_collaboration_mode):
                if plan_collaboration_mode and hasattr(self.conversation_repo, "mutate_goal"):
                    continuation_goal_id = str(run_metadata.get("_goal_continuation") or "")
                    await to_thread_cancel_safe(
                        self.conversation_repo.mutate_goal,
                        target_conversation_id,
                        lambda goal: {**goal, "_continuation_pending": False},
                        expected_goal_id=continuation_goal_id or None,
                    )
                return
            from backend.owner_scope import bind_prepared_projectless_scope

            prepared = run_context.start_request.turn_settings if run_context.start_request is not None else None
            scope = (bind_prepared_projectless_scope(target_conversation_id, prepared.legacy_scope_cwd)
                     if prepared is not None and prepared.legacy_scope_cwd else nullcontext())
            with scope:
                await self._run_agent_locked(
                    user_message,
                    attachments=attachments,
                    conversation_id=target_conversation_id or None,
                    metadata=run_metadata,
                    cancel_event=cancel_event,
                    run_context=run_context,
                    query_claim=query_claim,
                )
            if not str(run_metadata.get("run_id") or "").strip():
                run_manager = getattr(self, "run_manager", None)
                delivery_complete = bool(
                    run_manager is not None
                    and run_manager.is_delivery_complete(
                        target_conversation_id,
                        str(run_metadata.get("_run_task_id") or ""),
                    )
                )
                if not delivery_complete:
                    message_id = _client_assistant_message_id(run_metadata)
                    done_event = AgentEvent.done(
                        status="failed",
                        reason="startup_rejected",
                    )
                    done_event.data["conversation_id"] = target_conversation_id
                    if message_id:
                        done_event.data["message_id"] = message_id
                    await self.send_event(done_event)
                    await self.send_event(
                        AgentEvent.session_state_changed(
                            state="idle",
                            conversation_id=target_conversation_id,
                            reason="startup_rejected",
                        )
                    )
                    if run_manager is not None:
                        run_manager.mark_terminal_status(
                            target_conversation_id,
                            "failed",
                        )
                        run_manager.mark_delivery_complete(
                            target_conversation_id,
                            str(run_metadata.get("_run_task_id") or ""),
                        )
        except asyncio.CancelledError:
            # The pre-admission setup zone (MCP refresh, conversation lookup,
            # hydration, registry and lifecycle construction) runs before
            # QueryEngine owns a terminal transaction, and ``except Exception``
            # does not cover cancellation. Without this branch a stop during
            # setup leaves the client with no terminal event at all: the
            # scheduler fallback declines to fabricate one for a run that was
            # never durably admitted, so the conversation stays busy forever.
            if run_context.goal_accounting is not None and not run_context.goal_accounting.finished:
                goal = run_context.goal_accounting.finish(status="cancelled")
                if goal is not None:
                    await self.send_payload(build_goal_updated_payload(conversation_id=target_conversation_id,
                        goal=goal, source="turn_cancelled", revision=run_context.goal_accounting.revision),
                        log_context="goal.updated")
            if not str(run_metadata.get("run_id") or "").strip():
                message_id = _client_assistant_message_id(run_metadata)
                done_event = AgentEvent.done(
                    status="cancelled",
                    reason="startup_cancelled",
                )
                done_event.data["conversation_id"] = target_conversation_id
                if message_id:
                    done_event.data["message_id"] = message_id
                try:
                    await self.send_event(done_event)
                    await self.send_event(
                        AgentEvent.session_state_changed(
                            state="idle",
                            conversation_id=target_conversation_id,
                            reason="startup_cancelled",
                        )
                    )
                finally:
                    run_manager = getattr(self, "run_manager", None)
                    if run_manager is not None:
                        run_manager.mark_terminal_status(
                            target_conversation_id,
                            "cancelled",
                        )
                        run_manager.mark_delivery_complete(
                            target_conversation_id,
                            str(run_metadata.get("_run_task_id") or ""),
                        )
            raise
        except Exception as exc:
            # Failures before durable admission (conversation lookup, registry
            # construction, hydration) cannot reach QueryEngine's terminal
            # transaction. Close the accepted scheduler task here so the UI
            # never receives only a recoverable error and remains busy forever.
            if not str(run_metadata.get("run_id") or "").strip():
                logger.exception(
                    "Agent turn setup failed before admission for session %s conversation %s",
                    getattr(self, "session_id", ""),
                    target_conversation_id,
                )
                message_id = _client_assistant_message_id(run_metadata)
                error_event = AgentEvent.error(
                    # The cause is the only actionable part of a pre-admission
                    # failure: without it the user sees a dead turn and no reason.
                    f"MiniCode could not initialize the agent turn: {exc}",
                    recoverable=False,
                    error_type="startup",
                    error_code="startup_failed",
                )
                error_event.data["conversation_id"] = target_conversation_id
                if message_id:
                    error_event.data["message_id"] = message_id
                done_event = AgentEvent.done(
                    status="failed",
                    reason="startup_failed",
                )
                done_event.data["conversation_id"] = target_conversation_id
                if message_id:
                    done_event.data["message_id"] = message_id
                try:
                    await self.send_event(error_event)
                    await self.send_event(done_event)
                    await self.send_event(
                        AgentEvent.session_state_changed(
                            state="idle",
                            conversation_id=target_conversation_id,
                            reason="startup_failed",
                        )
                    )
                finally:
                    run_manager = getattr(self, "run_manager", None)
                    if run_manager is not None:
                        run_manager.mark_terminal_status(
                            target_conversation_id,
                            "failed",
                        )
                        run_manager.mark_delivery_complete(
                            target_conversation_id,
                            str(run_metadata.get("_run_task_id") or ""),
                        )
                return
            raise
        finally:
            try:
                accounting = run_context.goal_accounting
                if accounting is not None and not accounting.finished:
                    admitted = bool(str(run_metadata.get("run_id") or "").strip())
                    goal = accounting.finish(status="failed", reason="turn_error" if admitted else "startup_failed")
                    if goal is not None:
                        await self.send_payload(build_goal_updated_payload(conversation_id=target_conversation_id,
                            goal=goal, source="turn_error" if admitted else "startup_error", revision=accounting.revision),
                            log_context="goal.updated")
            finally:
                self.run_manager.release_query_claim(query_claim)

    async def _run_agent_locked(
        self,
        user_message: str,
        *,
        attachments: list[dict[str, Any]] | None = None,
        conversation_id: str | None = None,
        metadata: dict[str, Any] | None = None,
        cancel_event: asyncio.Event | None = None,
        run_context: RunContext | None = None,
        query_claim: ConversationQueryClaim | None = None,
    ) -> None:
        run_interrupted = False
        run_cancel_event = cancel_event or asyncio.Event()
        # Keep the caller-owned metadata mapping so durable admission identity
        # and scheduler fallback fields remain visible to the task owner.
        run_metadata = metadata if isinstance(metadata, dict) else {}
        run_context = run_context or RunContext()
        run_task_id = str(run_metadata.get("_run_task_id") or "").strip()
        # Hot-reload any MCP tools connected since this session was created.
        # The conversation-owned AgentSession registry below is rebuilt from
        # that generation while in-flight conversations retain their snapshot.
        self.refresh_tool_registry_if_mcp_changed()
        target_conversation_id = conversation_id or self.active_conversation_id or ""
        if not target_conversation_id:
            self._ensure_active_conversation()
            target_conversation_id = self.active_conversation_id or ""
        run_context.lifecycle_cleanup_tasks = self.run_manager.lifecycle_cleanup_tasks_for(
            target_conversation_id
        )
        from backend.agent.turn_trace import turn_trace_shared

        pre_trace = turn_trace_shared(f"turn[{target_conversation_id}]")
        conversation = await to_thread_cancel_safe(self.conversation_repo.get_conversation_summary, target_conversation_id)
        pre_trace.mark("run.summary_loaded")
        if conversation is None:
            await emit_conversation_not_found(self, target_conversation_id)
            return

        # A turn's explicit mode belongs to this exact conversation. Resumed
        # or scheduled turns inherit its durable selection, never another tab.
        request_snapshot = run_context.start_request
        if request_snapshot is None:
            request_snapshot = self.capture_agent_run_request(target_conversation_id)
            run_context.start_request = request_snapshot
        run_metadata.setdefault("agent_mode", request_snapshot.agent_mode)

        if request_snapshot.skill_snapshot_pending:
            skill_snapshot_task = asyncio.create_task(to_thread_cancel_safe(
                request_snapshot.skill_manager.snapshot, request_snapshot.workspace_root,
                config_stack=request_snapshot.config.config_layer_stack,
                force_reload=True,
            ))
            run_context.skill_snapshot_task = skill_snapshot_task
            retain_cleanup_task(skill_snapshot_task, run_context.lifecycle_cleanup_tasks)

        def _owns_query_claim() -> bool:
            return query_claim is None or conversation_query_guards().owns(query_claim)

        terminal_projection_started = False

        def _accepts_projection_events() -> bool:
            return _owns_query_claim() and not terminal_projection_started

        # Establish durable run ownership before the first new-turn mutation.
        # Recovery must publish any prior terminal fact before this turn resets
        # the UI projection or writes its user message.
        assistant_message_id = _client_assistant_message_id(metadata) or f"assistant_{uuid.uuid4().hex[:8]}"
        # Match the app-server owner. A temporary thread still commits its
        # live input and projections, but it has no restart journal or run row.
        run_metadata["ephemeral"] = conversation.ephemeral
        admission_runtime = default_runtime()
        admission_record = admission_runtime.start_run(
            conversation_id=conversation.id,
            parent_run_id=str(run_metadata.get("parent_run_id") or ""),
            role=str(run_metadata.get("agent_role") or "main"),
            task_id=run_task_id,
            session_id=str(getattr(self, "session_id", "") or ""),
            budget=getattr(getattr(self, "config", None), "token_budget", None),
            run_id=str(run_metadata.get("run_id") or "") or None,
            mailbox_epoch=int(run_metadata.get("mailbox_epoch") or 0),
            ephemeral=conversation.ephemeral,
        )
        run_context.agent_runtime = admission_runtime
        run_metadata["run_id"] = admission_record.run_id
        run_metadata["conversation_id"] = conversation.id
        run_metadata["conversation_type"] = conversation.conversation_type
        run_metadata["parent_conversation_id"] = conversation.parent_conversation_id
        conversation_store_id = await asyncio.to_thread(
            self.conversation_repo.store_instance_id
        )
        run_metadata["conversation_store_id"] = conversation_store_id
        run_context.environment_manager = self.environment_manager
        run_context.session_source = "desktop"
        from backend.api import _state

        run_context.mcp_app_runtime = _state.bootstrap.mcp_apps if _state.bootstrap is not None else None
        run_context.environment_thread_runtime = self.execution_contexts.thread_runtime(
            conversation_store_id, conversation.id)
        journal_owner = execution_journal_owner(
            "conversation",
            conversation_store_id,
            conversation.id,
        )
        execution_journal = None if conversation.ephemeral else admission_runtime.execution_journal(journal_owner)
        run_context.execution_journal = execution_journal

        conversation = (request_snapshot.turn_settings.preview(conversation) if request_snapshot.turn_settings is not None
                        else self.session_lifecycle.bind_execution_for_operation(conversation, metadata_only=True))
        run_workspace_root = request_snapshot.workspace_root
        if conversation.execution_cwd.startswith("file:"):
            run_context.execution_cwd_uri = conversation.execution_cwd
        if not conversation.workspace_root and getattr(conversation, "projectless_output_dir", ""):
            run_metadata["projectless_context"] = {
                "cwd": str(run_workspace_root),
                "output_directory": conversation.projectless_output_dir,
                "browser_root": conversation.projectless_browser_root,
            }
        run_tool_registry = request_snapshot.tool_registry
        previous_turn_aborted = _consume_previous_turn_aborted(self, conversation.id)
        admission_ui_seed = None
        admission_ui_base = None
        admission_ui_fields = None
        async with self._conversation_projection_lock(conversation.id):
            if not conversation.ephemeral:
                await _replay_pending_conversation_projections(
                    self.conversation_repo,
                    execution_journal,
                    conversation_id=conversation.id,
                )
            pre_trace.mark("run.projections_replayed")
            flushed_ui_state = await self._flush_ui_agent_state_now_unlocked(conversation.id)
            pre_trace.mark("run.ui_state_flushed")
            # Execution reads the complete durable model window. The UI's
            # independent recent-page hydration is not a provider dependency.
            latest_for_turn = await asyncio.to_thread(
                self.conversation_repo.get_execution_context,
                conversation.id,
                prepare_resume=True,
            )
            pre_trace.mark("run.record_loaded")
            if latest_for_turn is None:
                raise RuntimeError(
                    "conversation disappeared while initializing a new turn"
                )
            conversation = (request_snapshot.turn_settings.preview(latest_for_turn) if request_snapshot.turn_settings is not None
                            else latest_for_turn)
            retry_projection = run_metadata.get("_retry_projection")
            if retry_projection is not None:
                run_context_snapshot = _reset_ui_agent_state_snapshot(retry_projection["context_snapshot"])
                # Retry rolls back model context, not facts about child threads
                # which already ran in this conversation after that checkpoint.
                run_context_snapshot[UI_AGENT_STATE_SNAPSHOT_KEY]["subagents"] = _coerce_ui_agent_state(
                    conversation.context_snapshot.get(UI_AGENT_STATE_SNAPSHOT_KEY)
                )["subagents"]
            elif flushed_ui_state:
                self.ui_agent_state_store.cache.pop(conversation.id, None)
                run_context_snapshot = _reset_ui_agent_state_snapshot(
                    conversation.context_snapshot
                )
                # An absent projection already displays the empty initial UI.
                # Only a real UI update needs to materialize durable state.
                if (UI_AGENT_STATE_SNAPSHOT_KEY in conversation.context_snapshot
                        and run_context_snapshot[UI_AGENT_STATE_SNAPSHOT_KEY]
                        != conversation.context_snapshot[UI_AGENT_STATE_SNAPSHOT_KEY]):
                    if not any(run_metadata.get(key) for key in (
                            "_parent_notification_only", "_goal_continuation", "resume_from_checkpoint", "_turn_admission_restored")):
                        admission_ui_base = _coerce_ui_agent_state(conversation.context_snapshot[UI_AGENT_STATE_SNAPSHOT_KEY])
                        admission_ui_seed = (int(conversation.context_snapshot.get(UI_AGENT_STATE_REVISION_KEY) or 0),
                            run_context_snapshot[UI_AGENT_STATE_SNAPSHOT_KEY])
                        admission_ui_fields = {"plan", "todos", "agentProgress"}
                        self.ui_agent_state_store.cache[conversation.id] = admission_ui_seed
                        self.ui_agent_state_store.startup_reset_fields[conversation.id] = admission_ui_fields

                        def release_unpublished_ui_seed(_done, owner=conversation.id, seed=admission_ui_seed, fields=admission_ui_fields):
                            if self.ui_agent_state_store.cache.get(owner) is seed:
                                self.ui_agent_state_store.cache.pop(owner)
                            if self.ui_agent_state_store.startup_reset_fields.get(owner) is fields:
                                self.ui_agent_state_store.startup_reset_fields.pop(owner)

                        asyncio.current_task().add_done_callback(release_unpublished_ui_seed)
                    else:
                        await to_thread_cancel_safe(
                            self.conversation_repo.commit_turn_projection,
                            conversation.id,
                            assistant_message=None,
                            context_delta={"set": {UI_AGENT_STATE_SNAPSHOT_KEY: run_context_snapshot[UI_AGENT_STATE_SNAPSHOT_KEY]}, "removed": []},
                            expected_revision=conversation.revision,
                            return_record=False,
                        )
            else:
                # Keep the durable snapshot and retained pending projection
                # intact until a later flush can commit it. Resetting here
                # would make a transient write failure look like a successful
                # empty UI state and strand the pending revision.
                run_context_snapshot = dict(conversation.context_snapshot)

        pre_trace.mark("run.snapshot_ready")
        thread_runtime = run_context.environment_thread_runtime
        run_context_builder = (await thread_runtime.acquire_model_context(run_context_snapshot, run_workspace_root)
            if thread_runtime is not None and retry_projection is None else None)
        history_task = None
        selected_personality = (
            str(request_snapshot.model_selection.get("personality") or "").strip().lower()
            or str(getattr(self, "_personality_override", "") or "").strip().lower()
            or None
        )
        if run_context_builder is not None:
            run_context_builder._developer_instructions = request_snapshot.config.developer_instructions
            if selected_personality is not None:
                run_context_builder._role_personality = selected_personality
        if run_context_builder is None:
            run_context_builder = ContextBuilder(
                token_budget=request_snapshot.config.token_budget,
                agent_settings=request_snapshot.config.agent,
                skill_executor=request_snapshot.skill_executor,
                conversation_id=conversation.id,
                workspace_root=run_workspace_root,
                developer_instructions=request_snapshot.config.developer_instructions,
                personality=selected_personality,
            )
            history_task = asyncio.create_task(to_thread_cancel_safe(
                run_context_builder.load_snapshot, run_context_snapshot))
            retain_cleanup_task(history_task, run_context.lifecycle_cleanup_tasks)
        pre_trace.mark("run.history.start")
        # Discovery is independent of journal recovery and the persisted model
        # snapshot. Join it at the first consumer instead of serializing both.
        if run_context.skill_snapshot_task is not None:
            skills = await asyncio.shield(run_context.skill_snapshot_task)
            request_snapshot = replace(request_snapshot, skill_manager=skills, skill_snapshot_pending=False)
            run_context.start_request = request_snapshot
            run_context.skill_snapshot_task = None

        # Track active streaming metadata for reconnection recovery. Prefer
        # the client-created assistant placeholder id so late events from an
        # old turn cannot attach to a newer assistant message.
        stream_state = create_stream_state(conversation.id, assistant_message_id)
        stream_state["agent_mode"] = run_metadata["agent_mode"]
        getattr(self, "_conversation_streams", {})[conversation.id] = stream_state

        # Extension providers must enter ModelRuntime before turn-model
        # resolution. Loading them after adapter creation makes a registered
        # provider unusable on the first normal prompt and gives setModel a
        # registry that is one turn behind.
        lifecycle_runtime = await self._ensure_lifecycle_runtime(
            conversation_id=conversation.id,
            workspace_root=run_workspace_root,
            tool_registry=run_tool_registry,
            config=request_snapshot.config,
            skill_manager=request_snapshot.skill_manager,
        )
        run_context.lifecycle_runtime = lifecycle_runtime
        pre_trace.mark("run.lifecycle_runtime_ready")
        run_model_runtime = self._model_runtime_for_conversation(conversation.id)
        if lifecycle_runtime is not None:
            run_tool_registry = (
                self._extension_runtime_state(conversation.id).get("registry")
                or run_tool_registry
            )

        # Each run uses a local LLM/provider/model/config snapshot to avoid overwriting
        # session fields that concurrent runs might be reading
        try:
            run_config = request_snapshot.config
            plan_collaboration_mode = is_plan_collaboration_mode(
                run_metadata,
                start_request=request_snapshot,
                conversation=conversation,
            )
            if not run_config.feature_flags.enabled("goals") or plan_collaboration_mode:
                if thread_runtime is not None:
                    wall_clock = thread_runtime.goal_wall_clock
                    wall_clock.clear_active(wall_clock.goal_id)
                run_context.goal_accounting = None
            run_settings = (
                run_config.config_layer_stack.effective_config()
                if run_config.config_layer_stack is not None
                else None
            )
            if run_model_runtime is not None:
                run_model_runtime.refresh(settings_snapshot=run_settings)
            provider_resolver = getattr(self, "_resolve_llm_provider", get_llm_provider)
            models_resolver = getattr(self, "_resolve_available_models", get_available_models)
            models_source_resolver = getattr(self, "_resolve_models_source", None)
            config_provider = str(getattr(run_config.llm, "provider", "") or "").strip().lower()
            resolved_provider = str(
                provider_resolver(run_settings)
                if _resolver_accepts_positional_arguments(
                    provider_resolver, run_settings
                )
                else provider_resolver()
            ).strip().lower()
            # ``LLMSettings`` uses ``custom`` as its dataclass default.  When
            # the loaded snapshot contains no custom endpoint/model, that value
            # is an absent provider selection, not an explicit user choice;
            # resolve the configured provider at the normal config boundary.
            configured_provider = (
                resolved_provider
                if (
                    config_provider == "custom"
                    and not str(getattr(run_config.llm, "base_url", "") or "").strip()
                    and not str(getattr(run_config.llm, "model", "") or "").strip()
                    and resolved_provider
                )
                else config_provider or resolved_provider
            )
            configured_provider = _upgrade_configured_provider_id(
                configured_provider,
                run_settings=run_settings,
                model_runtime=run_model_runtime,
            )
            task_selection = request_snapshot.model_selection
            selected_provider = request_snapshot.selected_provider.strip()
            preserve_provider_override = bool(
                request_snapshot.provider_override
                and run_model_runtime is not None
                and _runtime_get_provider(run_model_runtime, selected_provider) is not None
            )
            run_provider = (
                task_selection.get("provider")
                or (selected_provider if preserve_provider_override else configured_provider)
            )
            if task_selection.get("provider") == "custom" and isinstance(run_settings, dict):
                migrated_id, legacy_deleted = resolve_legacy_custom_provider_id(
                    run_settings,
                    model=str(task_selection.get("model") or "").strip(),
                )
                if legacy_deleted:
                    raise RuntimeError(
                        "provider_error_type=model: "
                        "Selected provider 'custom' is no longer available or has been deleted. "
                        "Please select another provider and model."
                    )
                if migrated_id and (
                    run_model_runtime is None
                    or _runtime_get_provider(run_model_runtime, migrated_id) is not None
                ):
                    run_provider = migrated_id
                    await to_thread_cancel_safe(
                        self.conversation_repo.update_model_selection,
                        conversation.id,
                        provider=migrated_id,
                        model=str(task_selection.get("model") or "").strip(),
                        reasoning_effort=(
                            task_selection["reasoning_effort"]
                            if "reasoning_effort" in task_selection
                            else None
                        ),
                    )
            if run_model_runtime is not None:
                refresh_oauth = getattr(
                    run_model_runtime,
                    "refresh_oauth_credentials",
                    None,
                )
                if callable(refresh_oauth):
                    await refresh_oauth(run_provider)
                refresh_provider_auth = getattr(
                    run_model_runtime,
                    "refresh_provider_auth",
                    None,
                )
                if callable(refresh_provider_auth):
                    await refresh_provider_auth(run_provider)
                pre_trace.mark("run.provider_auth_refreshed")
                run_available_models = [
                    model.id for model in run_model_runtime.get_models(run_provider)
                ]
                if run_model_runtime.get_registered_provider_config(run_provider) is not None:
                    run_models_source = "extension"
                elif run_provider in {"openai", "anthropic", "custom"}:
                    run_models_source = (
                        models_source_resolver(run_provider, run_settings)
                        if _resolver_accepts_positional_arguments(
                            models_source_resolver, run_provider, run_settings
                        )
                        else models_source_resolver(run_provider)
                    ) if models_source_resolver else ""
                else:
                    declared_provider = _runtime_get_provider(run_model_runtime, run_provider)
                    if declared_provider is None:
                        raise RuntimeError(
                            "provider_error_type=model: "
                            f"Selected provider '{run_provider}' is no longer available or has been deleted. "
                            "Please select another provider and model."
                        )
                    run_models_source = declared_provider.source
            else:
                has_profile = bool(
                    isinstance(run_settings, dict)
                    and get_provider_profile_settings(
                        run_provider,
                        run_settings,
                        resolve_credentials=False,
                    )
                    is not None
                )
                if run_provider not in {"openai", "anthropic", "custom"} and not has_profile:
                    raise RuntimeError(
                        "provider_error_type=model: "
                        f"Selected provider '{run_provider}' is no longer available or has been deleted. "
                        "Please select another provider and model."
                    )
                run_available_models = list(
                    models_resolver(run_provider, run_settings)
                    if _resolver_accepts_positional_arguments(
                        models_resolver, run_provider, run_settings
                    )
                    else models_resolver(run_provider)
                )
                run_models_source = (
                    models_source_resolver(run_provider, run_settings)
                    if _resolver_accepts_positional_arguments(
                        models_source_resolver, run_provider, run_settings
                    )
                    else models_source_resolver(run_provider)
                    if models_source_resolver
                    else ""
                )

            run_config = _config_with_selected_builtin_provider(
                run_config,
                run_provider,
                settings_data=run_settings,
                model_runtime=run_model_runtime,
            )
            _raise_if_custom_provider_unavailable(
                run_provider,
                available_models=run_available_models,
                models_source=run_models_source,
                config=run_config,
                settings_data=run_settings,
                model_runtime=run_model_runtime,
            )

            # Determine model for this run
            run_provider_section = _provider_section_for_settings(run_provider, run_settings)
            config_model = (
                str(run_provider_section.get("model") or "").strip()
                if isinstance(run_provider_section, dict)
                else ""
            ) or getattr(run_config.llm, "model", "").strip()
            if task_selection.get("model"):
                run_model = task_selection["model"]
            elif run_provider != request_snapshot.selected_provider:
                # Provider changed: use config model, not any previous override
                run_model = config_model
            elif not request_snapshot.model_override:
                # Track config changes, while retaining the conversation's
                # already-selected model when a partial config snapshot omits
                # ``model``.  This is the canonical session selection, not a
                # provider/catalog fallback; a completely empty selection is
                # still rejected below.
                run_model = config_model or request_snapshot.selected_model.strip()
            else:
                # Override active: keep using selected_model
                run_model = request_snapshot.selected_model

            run_runtime_model = (
                run_model_runtime.get_model(run_provider, run_model)
                if run_model_runtime is not None and run_provider and run_model
                else None
            )
            if (
                run_available_models
                and run_model
                and run_model not in run_available_models
                and run_runtime_model is None
            ):
                raise RuntimeError(
                    "provider_error_type=model: "
                    f"Selected model '{run_provider}/{run_model}' is unavailable "
                    "in the active provider model catalog"
                )
            if not run_model:
                raise RuntimeError(
                    f"provider_error_type=model: Provider '{run_provider}' requires an explicit model selection"
                )

            if (
                run_provider != getattr(run_config.llm, "provider", "")
                or run_model != getattr(run_config.llm, "model", "")
            ):
                run_config = replace(
                    run_config,
                    llm=replace(run_config.llm, provider=run_provider, model=run_model),
                )
            run_config = _config_with_runtime_model_budget(
                run_config,
                model_runtime=run_model_runtime,
                provider=run_provider,
                model=run_model,
            )
            if "reasoning_effort" in task_selection:
                run_config = replace(run_config, llm=replace(
                    run_config.llm, reasoning_effort=task_selection["reasoning_effort"],
                ))
            elif (
                str(getattr(conversation, "permission_mode", "") or "").strip().lower() == "plan"
                and getattr(run_config, "plan_mode_reasoning_effort", None)
            ):
                run_config = replace(run_config, llm=replace(
                    run_config.llm, reasoning_effort=str(run_config.plan_mode_reasoning_effort),
                ))
            # Resolve the tier from the same immutable snapshot used by this
            # turn. A thread's explicit Standard must suppress a profile default.
            from backend.llm.model_request_policy import (
                configured_service_tier, resolve_model_request_policy, source_model_request_capabilities,
            )
            selected_service_tier = task_selection.get("service_tier", getattr(self, "_service_tier_override", None))
            if selected_service_tier is not None:
                effective_service_tier = str(selected_service_tier).strip() or None
                if effective_service_tier == "default":
                    effective_service_tier = None
            elif run_config.model_request_policy is None and (run_settings or {}).get("service_tier"):
                catalog = source_model_request_capabilities(run_model, run_runtime_model)["service_tiers"]
                effective_service_tier = configured_service_tier(run_settings["service_tier"], catalog)
            else:
                effective_service_tier = None
            if selected_service_tier is not None or effective_service_tier is not None:
                tier_definition = run_runtime_model
                run_config = replace(
                    run_config,
                    model_request_policy=resolve_model_request_policy(
                        run_config,
                        model=run_model,
                        definition=tier_definition,
                        root_service_tier=effective_service_tier,
                    ),
                )

            run_llm = _get_or_create_session_llm(
                self,
                config=run_config,
                provider=run_provider,
                model=run_model,
                model_runtime=run_model_runtime,
                conversation_id=conversation.id,
            )
            if hasattr(run_llm, "apply_model_request_policy"):
                if run_config.model_request_policy is not None:
                    run_llm.apply_model_request_policy(run_config.model_request_policy)
                elif getattr(run_llm, "current_service_tier", lambda: None)() not in {None, "", "default"}:
                    tier_definition = run_runtime_model
                    reset_policy = resolve_model_request_policy(
                        run_config,
                        model=run_model,
                        definition=tier_definition,
                        root_service_tier=None,
                    )
                    run_config = replace(run_config, model_request_policy=reset_policy)
                    run_llm.apply_model_request_policy(reset_policy)
            run_context.active_final_output_json_schema = run_config.model_request_policy.final_output_json_schema if run_config.model_request_policy is not None else None
            run_thinking_levels = model_thinking_levels(run_runtime_model, run_llm)
            requested_run_thinking = str(
                getattr(getattr(run_config, "llm", None), "reasoning_effort", "")
                or default_model_thinking_level(
                    run_runtime_model,
                    run_thinking_levels,
                )
                or "off"
            ).strip().lower()
            # MiniCode resolves and clamps the initial session thinking level before
            # the first model request. Applying it here also translates a
            # canonical thinkingLevelMap key to the provider's wire value.
            run_thinking_level = _apply_thinking_level(
                run_llm,
                run_runtime_model,
                requested_run_thinking,
            )
            if not task_selection:
                await to_thread_cancel_safe(
                    self.conversation_repo.update_model_selection,
                    conversation.id,
                    provider=run_provider,
                    model=run_model,
                    reasoning_effort=str(run_config.llm.reasoning_effort or ""),
                    only_if_unset=True,
                )

            # Only update session fields if this is the active conversation run
            # This keeps the UI in sync without breaking concurrent background runs
            if conversation.id == self.active_conversation_id:
                self.config = run_config
                self.provider = run_provider
                self.available_models = run_available_models
                self.models_source = run_models_source
                self.selected_model = run_model
                self.llm = run_llm
                self.context_builder.bind_llm(run_llm)
                if not preserve_provider_override:
                    self._provider_override_active = False
        except Exception as exc:
            if not _owns_query_claim():
                try:
                    admission_runtime.commit_terminal(
                        admission_record.run_id,
                        "cancelled",
                        summary="stale_query_claim",
                        terminal_reason="stale_query_claim",
                    )
                except Exception:
                    logger.exception(
                        "Failed to close stale pre-query admission %s",
                        admission_record.run_id,
                    )
                logger.info(
                    "Discarding stale LLM initialization terminal projection for conversation %s",
                    conversation.id,
                )
                streams = getattr(self, "_conversation_streams", {})
                if streams.get(conversation.id) is stream_state:
                    streams.pop(conversation.id, None)
                return
            classification = classify_llm_error(exc)
            error_message = sanitize_llm_error_message(exc, classification)
            try:
                committed_run = admission_runtime.commit_terminal(
                    admission_record.run_id,
                    "failed",
                    summary="llm_initialization_failed",
                    terminal_reason="llm_initialization_failed",
                    error=error_message,
                )
            except Exception as commit_exc:
                terminal_error = AgentEvent.error(
                    "MiniCode could not durably commit the initialization failure.",
                    recoverable=False,
                    error_type="terminal_commit_failed",
                    error_code="runtime.initialization_terminal_commit_failed",
                )
                terminal_error.data.update({
                    "conversation_id": conversation.id,
                    "message_id": assistant_message_id,
                    "run_id": admission_record.run_id,
                    "terminal_commit_failed": True,
                })
                await self.send_event(terminal_error)
                done_event = AgentEvent.done(
                    status="failed",
                    reason="terminal_commit_failed",
                )
                done_event.data.update({
                    "conversation_id": conversation.id,
                    "message_id": assistant_message_id,
                })
                await self.send_event(done_event)
                logger.error(
                    "Failed to commit initialization terminal for %s: %s",
                    admission_record.run_id,
                    commit_exc,
                    exc_info=True,
                )
                run_manager = getattr(self, "run_manager", None)
                if run_manager is not None:
                    run_manager.mark_terminal_status(conversation.id, "failed")
                    run_manager.mark_delivery_complete(conversation.id, run_task_id)
                getattr(self, "_conversation_streams", {}).pop(conversation.id, None)
                return
            rejected_input = {
                "command": "user_message", "level": "error", "message": error_message,
                "client_command_id": str(run_metadata.get("client_command_id") or ""),
                "conversation_id": conversation.id,
                "data": {
                    "admitted": False, "reason": "llm_initialization_failed",
                    "conversation_id": conversation.id,
                    "user_message_id": str(run_metadata["user_message_id"]),
                    "assistant_message_id": assistant_message_id,
                    "run_id": admission_record.run_id,
                    "error_type": classification.error_type,
                    "provider_error_type": classification.provider_error_type,
                    "recoverable": not classification.fatal,
                },
            }
            if execution_journal is not None and rejected_input["client_command_id"]:
                await to_thread_cancel_safe(execution_journal.append_once, "system", {
                    "lifecycle": "turn_input_rejected",
                    "command": run_metadata["_submitted_command"],
                    "result": rejected_input,
                }, event_id=turn_input_rejection_id(
                    rejected_input["data"]["user_message_id"], rejected_input["client_command_id"],
                ))
            await self.send_event(
                AgentEvent(
                    type="error",
                    data={
                        "message": error_message,
                        "recoverable": not classification.fatal,
                        "error_type": classification.error_type,
                        "provider_error_type": classification.provider_error_type,
                        "conversation_id": conversation.id,
                        "message_id": assistant_message_id,
                    },
                )
            )
            await self.send_event(AgentEvent.agent_run_completed(committed_run))
            done_event = AgentEvent.done(status="failed", reason="llm_initialization_failed")
            done_event.data["failure_recoverable"] = not classification.fatal
            done_event.data["conversation_id"] = conversation.id
            done_event.data["message_id"] = assistant_message_id
            await self.send_event(done_event)
            await self.send_event(AgentEvent.session_state_changed(
                state="idle",
                conversation_id=conversation.id,
                reason="failed",
            ))
            admission_future = run_metadata.get("_turn_admission_future")
            if isinstance(admission_future, asyncio.Future) and not admission_future.done():
                admission_future.set_result(rejected_input)
            run_manager = getattr(self, "run_manager", None)
            mark_terminal_status = getattr(run_manager, "mark_terminal_status", None)
            if callable(mark_terminal_status):
                mark_terminal_status(conversation.id, "failed")
            mark_delivery_complete = getattr(run_manager, "mark_delivery_complete", None)
            if callable(mark_delivery_complete):
                mark_delivery_complete(conversation.id, run_task_id)
            getattr(self, "_conversation_streams", {}).pop(conversation.id, None)
            return

        from backend.memory.settings import apply_conversation_memory_overrides, memory_policy_snapshot
        from backend.tools.memory_tools import memory_tools_for_run
        if run_context.environment_thread_runtime is not None:
            run_config = replace(run_config, memories=run_context.environment_thread_runtime.capture_memory_settings(run_config.memories))
        run_config = replace(
            run_config,
            memories=apply_conversation_memory_overrides(run_config.memories, conversation),
        )
        run_memory_policy = memory_policy_snapshot(run_config)
        run_metadata["memory_settings"] = run_memory_policy
        run_memory_manager = request_snapshot.memory_manager if run_memory_policy["enabled"] and run_memory_policy["use_memories"] else None
        if run_memory_policy["enabled"] and run_memory_policy["use_memories"]:
            from backend.memory.manager import MemoryManager

            run_memory_manager = await to_thread_cancel_safe(MemoryManager.for_workspace,
                run_workspace_root, version=run_config.memories.version)
        run_tool_registry = memory_tools_for_run(
            run_tool_registry,
            run_memory_manager.file_memory
            if (run_memory_manager is not None and run_config.memories.dedicated_tools)
            else None,
        )

        # Decode durable history while the transport and extension runtime are
        # prepared. Bind the final selected runtime only after that work joins.
        if history_task is not None:
            await asyncio.shield(history_task)
        pre_trace.mark("run.load_snapshot")
        run_context_builder.bind_budget(run_config.token_budget)
        run_context_builder._agent_settings = run_config.agent
        run_context_builder._memory_manager = run_memory_manager
        run_context_builder.bind_llm(run_llm)
        run_agent_session = AgentSession(
            llm=run_llm,
            tool_registry=run_tool_registry,
            artifact_store=self.artifact_store,
            permission_checker=PermissionChecker(run_config.permissions),
            agent_settings=run_config.agent,
            token_budget=run_config.token_budget,
            context_builder=run_context_builder,
            code_store=self.conversation_runtime.code_store_for(conversation.id),
            approval_handler=self.approval_handler,
            lifecycle_observer_factory=lifecycle_observer_factory,
            lifecycle_runtime=lifecycle_runtime,
            guardian_host=self.guardian_host_for_conversation(conversation.id,
                evidence_checkpoint=run_context_snapshot.get("guardian_evidence")),
            owns_guardian_host=False,
            mcp_tool_approvals=self.mcp_approvals_for_conversation(conversation.id),
        )
        run_agent_session.lifecycle_cleanup_tasks = run_context.lifecycle_cleanup_tasks

        def _active_run_llm() -> Any:
            snapshot = run_context.active_model_execution
            return snapshot.llm if snapshot is not None else run_agent_session.llm

        run_context.retain_model = lambda adapter, task: _lease_session_llm_for_task(self, adapter, task)
        run_context.retain_background_model = lambda task: self.run_manager.retain_background_model_task(conversation.id, task)
        run_context.refresh_model_auth = lambda snapshot, force, task: _refresh_session_model_auth(self, snapshot, force, task)

        from backend.agent.turn_trace import turn_trace_shared

        run_trace = turn_trace_shared(f"turn[{conversation.id}]")
        run_trace.mark("run.start")
        normalized_attachments = list(attachments or [])
        if normalized_attachments and conversation.id:
            from backend.attachments.materializer import materialize_conversation_attachments

            normalized_attachments = await to_thread_cancel_safe(
                materialize_conversation_attachments,
                normalized_attachments,
                conversation_id=conversation.id,
                workspace_root=str(run_workspace_root or ""),
                attachment_store=getattr(self, "attachment_store", None),
                artifact_store=getattr(self, "artifact_store", None),
            )
        # These values are host capabilities or concrete runtime owners, never
        # transport metadata. A local adapter/checkpoint resume may supply
        # ordinary correlation fields, but it must not shadow the live Pi
        # generation, tool policy, callbacks, or conversation ownership.
        for reserved_key in (
            "_lifecycle_runtime",
            "_toolset_policy",
            "_session_toolset_policy",
            "_execution_journal",
            "_mcp_manager",
            "_mcp_owner_session_id",
            "previous_turn_aborted",
            "agent_runtime",
            "workspace_context",
            "cost_session_id",
            "requires_explicit_workspace",
            "connected_mcp_servers",
            "permission_mode_setter",
            "permission_context_provider",
            "command_prompt_allow_rules_setter",
            "conversation_repository",
            "turn_input_queue",
            "persist_consumed_turn_input",
            "acknowledge_consumed_turn_input",
            "_subagent_parent_runtime",
            "_extension_thinking_level",
            "_turn_model_snapshot",
        ):
            run_metadata.pop(reserved_key, None)
        # A UI selection may have arrived while startup awaited credentials or
        # history. Its published choice already belongs to this registered run.
        if run_context.model_execution is None:
            run_context.model_execution = ModelExecutionSnapshot(
                config=run_config, provider=run_provider, model=run_model,
                model_runtime=run_model_runtime, available_models=tuple(run_available_models),
                models_source=run_models_source, llm=run_llm, thinking_level=run_thinking_level,
                model_info=run_runtime_model,
            )
        extension_state = getattr(self, "_extension_runtime_states", {}).get(
            conversation.id
        )
        if isinstance(extension_state, dict) and "active_tool_names" in extension_state:
            available_tool_names = set(
                _activatable_tool_names(run_tool_registry)
            )
            selected_tool_names = [
                str(name)
                for name in extension_state.get("active_tool_names") or []
                if str(name) in available_tool_names
            ]
            extension_state["active_tool_names"] = selected_tool_names
            run_agent_session.active_tool_names = tuple(selected_tool_names)
        parent_notification_only = bool(
            run_metadata.get("_parent_notification_only", False)
        )
        internal_turn = parent_notification_only or bool(run_metadata.get("_goal_continuation"))
        if lifecycle_runtime is not None:
            self._bind_lifecycle_runtime_host_actions(
                lifecycle_runtime,
                conversation=conversation,
                tool_registry=run_tool_registry,
                run_metadata=run_metadata,
                run_context=run_context,
                run_context_builder=run_context_builder,
                run_llm=run_llm,
                cancel_event=run_cancel_event,
                model_runtime=run_model_runtime,
                model_registry=self._model_registry_for_conversation(
                    conversation.id
                ),
                agent_session=run_agent_session,
            )
            self._mark_lifecycle_runtime_host_actions_bound(
                conversation.id,
                lifecycle_runtime,
            )
            # Preserve the exact published runtime so late extension
            # registrations refresh the live conversation registry.
            run_context.lifecycle_runtime = lifecycle_runtime
        if previous_turn_aborted:
            run_context.previous_turn_aborted = True
        run_metadata["assistant_message_id"] = assistant_message_id
        run_metadata["run_id"] = admission_record.run_id
        run_context.execution_journal = execution_journal
        run_workspace_context = (request_snapshot.turn_settings.workspace_context
            if request_snapshot.turn_settings is not None and request_snapshot.turn_settings.workspace_context is not None
            else self.session_lifecycle.workspace_context_for_conversation(conversation))
        run_context.workspace_context = run_workspace_context
        run_metadata["conversation_id"] = conversation.id
        run_context.conversation_repository = self.conversation_repo
        run_context.cost_session_id = str(self.session_id or "")
        run_context.requires_explicit_workspace = True
        mcp_manager = request_snapshot.mcp_manager
        run_context.mcp_manager = mcp_manager
        run_context.mcp_owner_session_id = str(
            getattr(self, "session_id", "") or ""
        )
        iter_connected_mcp = getattr(mcp_manager, "iter_connected_clients", None)
        connected_mcp_servers: list[str] = []
        if callable(iter_connected_mcp):
            try:
                connected_mcp_servers = [
                    str(name)
                    for name, _client in iter_connected_mcp()
                    if str(name).strip()
                ]
            except Exception as exc:
                logger.debug("Unable to snapshot connected MCP servers: %s", exc)
        run_context.connected_mcp_servers = tuple(connected_mcp_servers)
        run_permission_context = request_snapshot.permission
        if run_permission_context.mode == "plan":
            from backend.agent.plans import merge_plan_constraints

            existing_plan_path = request_snapshot.turn_settings.plan_path
            run_permission_context = replace(self.permission_checker.build_context(
                mode=run_permission_context.mode,
                session_overrides=run_permission_context.session_overrides,
                denied_write_paths=run_permission_context.denied_write_paths,
                command_prompt_allow_rules=run_permission_context.command_prompt_allow_rules,
                tool_deny_rules=run_permission_context.tool_deny_rules,
                filesystem_constraints=merge_plan_constraints(
                    run_permission_context.filesystem_constraints,
                    existing_plan_path,
                ),
                workspace_scope=run_permission_context.workspace_scope,
                source=run_permission_context.source,
                pre_plan_mode=str(getattr(conversation, "permission_previous_mode", "") or "") or None,
                approval_policy=run_permission_context.approval_policy,
                granular_approval=run_permission_context.granular_approval,
                sandbox_mode=run_permission_context.sandbox_mode,
                requirements_source=run_permission_context.requirements_source,
            ), conversation_id=conversation.id)

        if run_memory_policy["enabled"] and run_workspace_root is not None and str(conversation.conversation_type) == "main":
            from backend.memory.generation import schedule_memory_startup
            from backend.sandbox.policy import SandboxEnforcement, sandbox_policy_for_permission_context

            startup_policy = sandbox_policy_for_permission_context(run_workspace_root, run_permission_context,
                config_stack=run_config.config_layer_stack).resolve(cwd=run_workspace_root)
            startup_sandbox_mode = ("external-sandbox" if startup_policy.enforcement is SandboxEnforcement.EXTERNAL
                else "danger-full-access" if startup_policy.full_disk_write
                else "workspace-write" if startup_policy.writable_roots else "read-only")
            memory_task = schedule_memory_startup(
                repository=self.conversation_repo,
                llm=run_llm,
                workspace_root=run_workspace_root,
                current_conversation_id=conversation.id,
                startup_sandbox_mode=startup_sandbox_mode,
                token_budget=int(getattr(run_config.token_budget, "total", 0) or 0),
                foreground_tasks=lambda: tuple(self.run_manager.run_tasks.values()),
                settings=run_config.memories,
            )
            _lease_session_llm_for_task(self, run_llm, memory_task)

        async def _set_run_permission_mode(mode: str, *, source: str = "agent.run") -> None:
            from backend.agent.plans import bind_plan_owner, merge_plan_constraints
            from backend.ws.utils import normalize_permission_mode

            owner_id = conversation.id
            target_mode = normalize_permission_mode(str(mode or "")) or "confirm"
            current = await to_thread_cancel_safe(self.conversation_repo.get_conversation, owner_id)
            if current is None:
                return

            # EnterPlanMode lazily binds the exact Markdown file owner before
            # persisting plan mode. ExitPlanMode rereads previous mode from the
            # repository before update_permission_mode clears it.
            if target_mode == "plan":
                _slug, plan_path = bind_plan_owner(
                    self.conversation_repo,
                    owner_id,
                    current.workspace_root or run_workspace_root,
                )
            else:
                previous = normalize_permission_mode(
                    str(getattr(current, "permission_previous_mode", "") or "")
                )
                if previous and previous != "plan":
                    target_mode = previous
                plan_path = None

            updated = await to_thread_cancel_safe(self.conversation_repo.update_permission_mode, owner_id, target_mode)
            if updated is None:
                return

            is_active_owner = self.active_conversation_id == owner_id
            if is_active_owner:
                self.set_permission_context_mode(target_mode, source=source)
                self.permission_context = replace(self.permission_checker.build_context(
                    mode=self.permission_context.mode,
                    session_overrides=self.permission_context.session_overrides,
                    denied_write_paths=self.permission_context.denied_write_paths,
                    command_prompt_allow_rules=self.permission_context.command_prompt_allow_rules,
                    tool_deny_rules=self.permission_context.tool_deny_rules,
                    filesystem_constraints=merge_plan_constraints(
                        self.permission_context.filesystem_constraints,
                        plan_path if target_mode == "plan" else None,
                    ),
                    workspace_scope=self.permission_context.workspace_scope,
                    source=source,
                    pre_plan_mode=(
                        str(getattr(updated, "permission_previous_mode", "") or "")
                        if target_mode == "plan"
                        else None
                    ),
                    approval_policy=self.permission_context.approval_policy,
                    granular_approval=self.permission_context.granular_approval,
                    sandbox_mode=self.permission_context.sandbox_mode,
                    requirements_source=self.permission_context.requirements_source,
                ), conversation_id=owner_id)
                await self.emit_permission_mode_updated()
                await self.session_lifecycle.send_task_runtime_update()

            send_conversations = getattr(self, "send_conversation_list", None)
            if callable(send_conversations):
                run_trace.mark("preloop.conversation_list.start")
                result = send_conversations()
                if asyncio.iscoroutine(result):
                    await result
                run_trace.mark("preloop.conversation_list.done")
            # ``PermissionContext`` is an immutable turn snapshot.  EnterPlanMode
            # updates the live tool context itself; mutating this frozen snapshot
            # used to raise ``FrozenInstanceError`` after the plan-mode switch.
            # Keep the callback side-effect free after persistence/UI updates.

        def _live_run_permission_context():
            """Return the session's current permission state for this run."""
            if self.active_conversation_id == conversation.id:
                live = self.permission_context
            else:
                current = self.conversation_repo.get_conversation(conversation.id)
                live = self.permission_context_for_conversation(current, source="agent.run.live")
            plan_settings = request_snapshot.turn_settings
            if (
                live.mode == "plan"
                and not live.filesystem_constraints.get("plan_files")
                and plan_settings is not None
                and plan_settings.plan_path is not None
            ):
                from backend.agent.plans import merge_plan_constraints

                return replace(
                    live,
                    filesystem_constraints=merge_plan_constraints(
                        live.filesystem_constraints,
                        plan_settings.plan_path,
                    ),
                )
            return live

        run_context.permission_mode_setter = _set_run_permission_mode
        run_context.permission_context_provider = _live_run_permission_context

        async def _add_run_command_prompt_allow_rules(
            prompts: list[str] | tuple[str, ...],
            *,
            source: str = "exit_plan_mode.command_prompts",
        ) -> None:
            normalized = [
                prompt
                for prompt in (str(item or "").strip() for item in prompts)
                if prompt
            ]
            if not normalized:
                return
            await self.add_command_prompt_rules_for_conversation(conversation.id, normalized, source=source)

        run_context.command_prompt_allow_rules_setter = _add_run_command_prompt_allow_rules
        run_manager = getattr(self, "run_manager", None)
        turn_input_queue = getattr(run_manager, "turn_input_queue", None)
        if callable(turn_input_queue):
            run_context.turn_input_queue = turn_input_queue(conversation.id)

        def _acknowledge_consumed_turn_input(item: Any) -> None:
            acknowledge = getattr(run_manager, "acknowledge_turn_input", None)
            if not callable(acknowledge):
                return
            acknowledge(conversation.id, getattr(item, "original_command", None))

        run_context.acknowledge_consumed_turn_input = (
            _acknowledge_consumed_turn_input
        )
        run_trace.mark("runner.setup.ready")

        selected_skills = run_metadata.get("selected_skills")
        selected_plugins = run_metadata.get("selected_plugins")
        persisted_context_refs: list[dict[str, str]] = []
        if isinstance(selected_skills, list):
            persisted_context_refs.extend(
                {
                    "kind": "skill",
                    "name": str(item.get("name") or ""),
                    "path": str(item.get("path") or ""),
                }
                for item in selected_skills
                if isinstance(item, dict) and str(item.get("name") or "").strip()
            )
        if isinstance(selected_plugins, list):
            persisted_context_refs.extend(
                {
                    "kind": "plugin",
                    "name": str(item.get("config_name") or item.get("name") or ""),
                    "config_name": str(item.get("config_name") or item.get("name") or ""),
                    "path": str(item.get("path") or ""),
                }
                for item in selected_plugins
                if isinstance(item, dict)
                and str(item.get("config_name") or item.get("name") or "").strip()
            )

        pending_admission_journal: dict[str, tuple[str, dict[str, Any], dict[str, Any]]] = {}

        async def _commit_turn_admission(
            *,
            boundary_input: Any,
            history_start: int,
            history_end: int,
            capture_snapshot: Callable[[], dict[str, Any]],
        ) -> None:
            if internal_turn and getattr(boundary_input, "consumed_steer", None) is None:
                return
            consumed_steer = getattr(boundary_input, "consumed_steer", None)
            user_message_id = str(
                getattr(consumed_steer, "user_message_id", "")
                or run_metadata.get("user_message_id")
                or ""
            ).strip()
            if not user_message_id:
                raise RuntimeError("turn admission has no stable user message id")
            admitted_content = str(
                getattr(consumed_steer, "content", "")
                if consumed_steer is not None
                else user_message
            )
            from backend.agent.turn_input import RealtimeDelegationCommand, ScheduledInputCommand

            host_input = (consumed_steer.original_command if consumed_steer is not None
                else run_context.initial_scheduled_input)
            admitted_input = consumed_steer.original_command.data if consumed_steer is not None else run_metadata
            source_key = "_submitted_content" if consumed_steer is not None else "submitted_content"
            public_admitted_content = (
                host_input.public_content
                if isinstance(host_input, (ScheduledInputCommand, RealtimeDelegationCommand))
                else admitted_content
            )
            if "_app_turn_input" in admitted_input:
                public_admitted_content = admitted_input[source_key]
            admitted_client_command_id = str(
                (
                    consumed_steer.original_command.data.get("client_command_id")
                    if consumed_steer is not None
                    else run_metadata.get("client_command_id")
                ) or ""
            ).strip()
            admitted_attachments = (
                [dict(item) for item in getattr(consumed_steer, "attachments", ())]
                if consumed_steer is not None
                else [dict(item) for item in normalized_attachments]
            )
            if admitted_attachments and conversation.id:
                from backend.attachments.materializer import materialize_conversation_attachments

                admitted_attachments = await to_thread_cancel_safe(
                    materialize_conversation_attachments,
                    admitted_attachments,
                    conversation_id=conversation.id,
                    workspace_root=str(run_workspace_root or ""),
                    attachment_store=getattr(self, "attachment_store", None),
                    artifact_store=getattr(self, "artifact_store", None),
                )
            input_metadata = {key: admitted_input[key] for key in USER_INPUT_METADATA_KEYS if key in admitted_input}
            if source_key in admitted_input:
                input_metadata["submitted_content"] = admitted_input[source_key]
            context_refs = list(persisted_context_refs)
            if consumed_steer is not None:
                context_refs = [
                    {"kind": "skill", "name": value["name"], "path": value["path"]}
                    for value in getattr(consumed_steer, "selected_skills", ())
                ]
                context_refs.extend(
                    {
                        "kind": "plugin",
                        "name": value["config_name"],
                        "config_name": value["config_name"],
                        "path": value["path"],
                    }
                    for value in getattr(consumed_steer, "selected_plugins", ())
                )
            if "context_refs" in input_metadata:
                context_refs = input_metadata["context_refs"]
            user_projection = {
                "id": user_message_id,
                "role": "user",
                "content": public_admitted_content,
                "timestamp": datetime.now(UTC).isoformat(),
                "attachments": admitted_attachments,
                **input_metadata,
                **({"context_refs": context_refs} if context_refs else {}),
                **(
                    {
                        "steered": True,
                        "steer_target_message_id": str(
                            getattr(consumed_steer, "target_message_id", "") or ""
                        ),
                    }
                    if consumed_steer is not None
                    else {}
                ),
            }
            if consumed_steer is not None:
                # Pending reasoning already occupies its canonical turn_state
                # position; publish it before the later user item as well.
                await _flush_pending_reasoning()
            run_trace.mark("admission.enter")
            async with self._conversation_projection_lock(conversation.id):
                state_store = self.ui_agent_state_store
                latest = await asyncio.to_thread(
                    self.conversation_repo.get_projection_context,
                    conversation.id,
                )
                run_trace.mark("admission.load_latest")
                if latest is None:
                    raise RuntimeError("conversation disappeared during turn admission")
                saved_snapshot = await asyncio.to_thread(capture_snapshot)
                run_trace.mark("admission.export_snapshot")
                _merge_conversation_snapshot_metadata(
                    saved_snapshot,
                    run_context_snapshot if run_metadata.get("_retry_projection") is not None
                    else latest[1],
                )
                ui_cache_at_admission = state_store.cache.get(conversation.id)
                pending_ui = state_store.pending.get(conversation.id)
                if pending_ui is not None and pending_ui[0] > int(saved_snapshot.get(UI_AGENT_STATE_REVISION_KEY) or 0):
                    saved_snapshot[UI_AGENT_STATE_SNAPSHOT_KEY] = pending_ui[1]
                    saved_snapshot[UI_AGENT_STATE_REVISION_KEY] = pending_ui[0]
                reset_with_input = (admission_ui_seed is not None
                    and consumed_steer is None and not run_metadata.get("_turn_admitted"))
                if reset_with_input:
                    current_ui = _coerce_ui_agent_state(saved_snapshot.get(UI_AGENT_STATE_SNAPSHOT_KEY))
                    empty_ui = _empty_ui_agent_state()
                    # Keep changes published since startup, including child
                    # completion from another window. Clear only the old fields.
                    admitted_ui = {**current_ui, **{key: empty_ui[key]
                        for key in admission_ui_fields if current_ui[key] == admission_ui_base[key]}}
                    saved_snapshot[UI_AGENT_STATE_SNAPSHOT_KEY] = admitted_ui
                    if admitted_ui != current_ui:
                        saved_snapshot[UI_AGENT_STATE_REVISION_KEY] = state_store.next_revision(
                            conversation.id, int(saved_snapshot.get(UI_AGENT_STATE_REVISION_KEY) or 0))
                admissions = dict(saved_snapshot.get("turn_admissions") or {})
                admissions[user_message_id] = {
                    "history_start": max(0, int(history_start)),
                    "history_end": max(0, int(history_end)),
                    "run_id": str(run_metadata.get("run_id") or ""),
                    "client_command_id": admitted_client_command_id,
                    "client_queue_key": str(admitted_input.get("_client_queue_key") or ""),
                    "assistant_message_id": str(admitted_input.get("assistant_message_id") or assistant_message_id),
                }
                saved_snapshot["turn_admissions"] = admissions
                run_context_builder.record_turn_admission(user_message_id, admissions[user_message_id])
                append_once = getattr(execution_journal, "append_once", None)
                if not conversation.ephemeral and not callable(append_once):
                    raise RuntimeError("turn admission has no idempotent journal writer")
                journal_event_id = turn_user_prompt_id(conversation_store_id, conversation.id, user_message_id)
                journal_payload = {
                        "content": admitted_content,
                        "provider_content": admitted_content,
                        "conversation_id": conversation.id,
                        "user_message_id": user_message_id,
                        "client_command_id": admitted_client_command_id,
                        "client_queue_key": str(admitted_input.get("_client_queue_key") or ""),
                        "assistant_message_id": str(admitted_input.get("assistant_message_id") or assistant_message_id),
                        "attachments": admitted_attachments,
                        **input_metadata,
                        **({"context_refs": context_refs} if context_refs else {}),
                        "context_snapshot": saved_snapshot,
                        "user_message": project_public_transcript_message(user_projection),
                    }
                steer_assistant = None
                if consumed_steer is not None:
                    steer_assistant = _partial_turn_message()
                    record_user_input_block(steer_assistant["blocks"], user_message_id)
                prepared_settings = run_context.start_request.turn_settings if run_context.start_request is not None else None
                if prepared_settings is not None and prepared_settings.plan_slug and consumed_steer is None:
                    from backend.agent.plans import PLAN_SLUG_KEY, PlanFileError, plan_slug_from_snapshot

                    existing_slug = plan_slug_from_snapshot(latest[1])
                    if existing_slug and existing_slug != prepared_settings.plan_slug:
                        raise PlanFileError("The conversation plan owner changed while this input was being prepared")
                    saved_snapshot[PLAN_SLUG_KEY] = prepared_settings.plan_slug
                run_trace.mark("admission.commit_start")
                committed = await to_thread_cancel_safe(
                    self.conversation_repo.commit_turn_admission,
                    conversation.id,
                    user_message=user_projection,
                    context_snapshot=saved_snapshot,
                    return_record=False,
                    assistant_message=steer_assistant,
                    expected_revision=latest[0],
                    rewind_projection=run_metadata.get("_retry_projection"),
                    **({
                        "agent_mode": run_metadata["agent_mode"],
                        "expected_agent_mode_revision": run_metadata["_agent_mode_selection_revision"],
                    } if consumed_steer is None
                        and "_agent_mode_selection_revision" in run_metadata
                        and not run_metadata.get("_turn_admission_restored")
                        and not str(run_metadata.get("agent_role") or "main").startswith("subagent:") else {}),
                    **(prepared_settings.admission_arguments() if prepared_settings is not None
                       and consumed_steer is None and not run_metadata.get("_turn_admission_restored") else {}),
                )
                run_trace.mark("admission.committed")
                if committed is None:
                    raise RuntimeError("conversation disappeared during turn admission")
                admitted_artifact_ids = _attachment_artifact_ids(admitted_attachments)
                if admitted_artifact_ids and getattr(self, "attachment_store", None) is not None:
                    with suppress(Exception):
                        await to_thread_cancel_safe(
                            self.attachment_store.mark_committed,
                            admitted_artifact_ids,
                            conversation_id=conversation.id,
                            workspace_root=str(run_workspace_root or ""),
                        )
                if consumed_steer is None and run_metadata.get("_retry_projection") is not None and thread_runtime is not None:
                    from backend.ws.passive_context import reset_passive_context_key

                    reset_passive_context_key(thread_runtime)
                    if run_context.passive_context_key_to_commit is not None:
                        thread_runtime.last_injected_passive_context_key = run_context.passive_context_key_to_commit
                        thread_runtime.passive_context_compaction_count = run_context_builder._compaction_count
                if reset_with_input and state_store.startup_reset_fields.get(conversation.id) is admission_ui_fields:
                    state_store.startup_reset_fields.pop(conversation.id)
                if pending_ui is not None and state_store.pending.get(conversation.id) is pending_ui:
                    state_store.pending.pop(conversation.id)
                if (reset_with_input or pending_ui is not None) and state_store.cache.get(conversation.id) is ui_cache_at_admission:
                    state_store.cache[conversation.id] = (int(saved_snapshot.get(UI_AGENT_STATE_REVISION_KEY) or 0),
                        saved_snapshot[UI_AGENT_STATE_SNAPSHOT_KEY])
                if consumed_steer is not None:
                    turn_state.record_user_input(user_message_id)
                run_metadata["_turn_admitted"] = True
                if run_metadata.get("_retry_projection") is not None:
                    self.ui_agent_state_store.cache.pop(conversation.id, None)
                    self.ui_agent_state_store.pending.pop(conversation.id, None)
                pending_admission_journal[user_message_id] = (
                    journal_event_id, journal_payload, journal_payload["user_message"])

        run_metadata["commit_turn_admission"] = _commit_turn_admission

        async def _restore_turn_admission() -> None:
            if internal_turn:
                return
            user_message_id = run_metadata["user_message_id"]
            journal_event_id = turn_user_prompt_id(conversation_store_id, conversation.id, user_message_id)
            async with self._conversation_projection_lock(conversation.id):
                restored = await to_thread_cancel_safe(
                    self.conversation_repo.get_execution_context, conversation.id,
                    transcript_ids=(user_message_id,))
                user_message = next(item for item in restored.transcript
                    if item["id"] == user_message_id and item["role"] == "user")
                saved_admission = restored.context_snapshot["turn_admissions"][user_message_id]
                prompt = (await to_thread_cancel_safe(execution_journal.get_event, journal_event_id)
                          if execution_journal is not None else None)
                if prompt is None:
                    # A database commit can survive without its publication
                    # journal. Recover the accepted input from that model
                    # window, without scheduling it or rerunning its hooks.
                    admitted_content = run_context_builder.admitted_user_text(
                        run_context_builder._history[saved_admission["history_end"] - 1])
                    journal_payload = {
                        "content": admitted_content,
                        "provider_content": admitted_content,
                        "conversation_id": conversation.id,
                        "user_message_id": user_message_id,
                        "client_command_id": run_metadata["client_command_id"],
                        "client_queue_key": run_metadata["_client_queue_key"],
                        "assistant_message_id": run_metadata["assistant_message_id"],
                        "attachments": [dict(item) for item in normalized_attachments],
                        **{key: user_message[key] for key in (
                            *USER_INPUT_METADATA_KEYS, "submitted_content", "metadata") if key in user_message},
                        "context_snapshot": deepcopy(restored.context_snapshot),
                        "user_message": project_public_transcript_message(user_message),
                    }
                else:
                    # The original prompt remains immutable evidence even
                    # though a replacement runtime now owns its completion.
                    journal_payload = deepcopy(prompt.payload)
                restored_admission = {**saved_admission, "run_id": run_metadata["run_id"],
                    "client_queue_key": run_metadata["_client_queue_key"],
                    "assistant_message_id": run_metadata["assistant_message_id"]}
                admissions = {**restored.context_snapshot["turn_admissions"],
                    user_message_id: restored_admission}
                committed = await to_thread_cancel_safe(
                    self.conversation_repo.commit_turn_projection, conversation.id,
                    assistant_message=None,
                    context_delta={"set": {"turn_admissions": admissions}, "removed": []},
                    expected_revision=restored.revision, return_record=False)
                if committed is None:
                    raise RuntimeError("conversation disappeared while restoring turn admission")
                run_context_builder.record_turn_admission(user_message_id, restored_admission)
                if user_message.get("steered") is True:
                    turn_state.record_user_input(user_message_id)
                pending_admission_journal[user_message_id] = (
                    journal_event_id, journal_payload, project_public_transcript_message(user_message))

        async def _report_turn_admission(*, boundary_input: Any = None) -> None:
            if internal_turn and getattr(boundary_input, "consumed_steer", None) is None:
                return
            consumed_steer = getattr(boundary_input, "consumed_steer", None)
            admitted_input = consumed_steer.original_command.data if consumed_steer is not None else run_metadata
            admitted_user_id = str(admitted_input.get("user_message_id") or "")
            admitted_command_id = str(admitted_input.get("client_command_id") or "")
            run_metadata["_turn_admitted"] = True
            admitted_message = pending_admission_journal[admitted_user_id][2]
            item = {"type": "user_message", "id": admitted_user_id,
                "message": admitted_message}
            for event_type in ("item.started", "item.completed"):
                await self.send_event(AgentEvent(type=event_type, data={
                    "conversation_id": conversation.id,
                    "message_id": assistant_message_id,
                    "turn_id": str(stream_state.get("turn_id") or run_metadata["run_id"]),
                    "item": item,
                }))
            receipt = AgentEvent(type="command.result", data={
                "command": "user_message", "level": "success", "message": "",
                "client_command_id": admitted_command_id, "conversation_id": conversation.id,
                "data": {
                    "admitted": True, "conversation_id": conversation.id,
                    "user_message_id": admitted_user_id,
                    "assistant_message_id": str(admitted_input.get("assistant_message_id") or assistant_message_id),
                    "run_id": str(run_metadata.get("run_id") or ""),
                    **({"retry_from_message_id": run_metadata["retry_from_message_id"]}
                       if run_metadata.get("retry_from_message_id") else {}),
                    **({"input": {key: admitted_message[key]
                                  for key in ("code_review", "display_content", "content", "metadata")
                                  if key in admitted_message}}
                       if "code_review" in admitted_message
                       or admitted_message.get("metadata", {}).get("source") == "codex_delegation" else {}),
                },
            })
            from backend.ws.conversation_stream import bind_response_origin
            manager = self.ws_manager
            submitting = manager.session_for_input_origin(str(admitted_input.get("_client_queue_key") or "")) if manager is not None else None
            receipt_owner = (submitting.session_id if submitting is not None else None) if manager is not None and admitted_input.get("_client_queue_key") else self.session_id
            with bind_response_origin(receipt_owner, admitted_command_id):
                await self.send_event(receipt)
            prepared_settings = run_context.start_request.turn_settings if run_context.start_request is not None else None
            if (prepared_settings is not None and consumed_steer is None
                    and not run_metadata.get("_turn_admission_restored")):
                await self._publish_admitted_turn_settings(conversation.id, prepared_settings)
            if manager is not None:
                await manager.publish_turn_input_admission(self, conversation.id)

        async def _publish_turn_admission(*, boundary_input: Any = None) -> None:
            if internal_turn and getattr(boundary_input, "consumed_steer", None) is None:
                return
            consumed_steer = getattr(boundary_input, "consumed_steer", None)
            admitted_input = consumed_steer.original_command.data if consumed_steer is not None else run_metadata
            admitted_user_id = str(admitted_input.get("user_message_id") or "")
            admitted_command_id = str(admitted_input.get("client_command_id") or "")
            run_trace.mark("admission.journal.start")
            pending_prompt = pending_admission_journal.get(admitted_user_id)
            entries = []
            if pending_prompt is not None:
                event_id, prompt_payload, _ = pending_prompt
                entries.append(("user_prompt", prompt_payload, event_id))
            entries.append(("system", {
                "lifecycle": "turn_input_consumed", "conversation_id": conversation.id,
                "user_message_id": admitted_user_id, "client_command_id": admitted_command_id,
                "client_queue_key": str(admitted_input.get("_client_queue_key") or ""),
                "assistant_message_id": str(admitted_input.get("assistant_message_id") or assistant_message_id),
                "run_id": str(run_metadata.get("run_id") or ""),
            }, turn_input_consumption_id(admitted_user_id, admitted_command_id)))
            if execution_journal is not None:
                await to_thread_cancel_safe(execution_journal.append_once_many, entries)
            pending_admission_journal.pop(admitted_user_id, None)
            run_trace.mark("admission.journal.done")
            admission_future = run_metadata.get("_turn_admission_future")
            if isinstance(admission_future, asyncio.Future) and not admission_future.done():
                admission_future.set_result(None)
            if consumed_steer is None and run_metadata.get("_retry_projection") is not None:
                run_metadata.pop("_retry_projection")

        run_metadata["report_turn_admission"] = _report_turn_admission
        run_metadata["publish_turn_admission"] = _publish_turn_admission

        from backend.conversations.visualization_passive_context import read_visualization_passive_context
        from backend.ws.passive_context import inject_visualization_passive_context, reset_passive_context_key

        receiving_repository = self.conversation_repo

        def _assert_passive_context_owner() -> None:
            if not _owns_query_claim() or self.conversation_repo is not receiving_repository:
                raise RuntimeError("The original visualization turn owner is no longer current")
            if (thread_runtime is not None and self.execution_contexts.thread_runtime_for(
                    thread_runtime.store_identity, conversation.id) is not thread_runtime):
                raise RuntimeError("The original visualization thread runtime is no longer current")

        async def _inject_passive_context(state: Any) -> None:
            if internal_turn or run_metadata.get("_turn_admission_restored"):
                return
            if run_metadata.get("resume_from_checkpoint"):
                if thread_runtime is not None:
                    reset_passive_context_key(thread_runtime)
                return
            _assert_passive_context_owner()
            if run_metadata.get("_queued_user_message_dispatch"):
                context = await to_thread_cancel_safe(read_visualization_passive_context, receiving_repository,
                    host_id=run_metadata.get("execution_host_id", "local"), thread_id=conversation.id,
                    attachments=run_metadata.get("mcp_app_model_context_attachments"))
            else:
                context = run_metadata.get("passive_context")
                if context is None and all(
                    hasattr(receiving_repository, attr)
                    for attr in ("storage_root", "_safe_id", "conversation_lifecycle")
                ):
                    context = await to_thread_cancel_safe(read_visualization_passive_context, receiving_repository,
                        host_id=run_metadata.get("execution_host_id", "local"), thread_id=conversation.id,
                        attachments=run_metadata.get("mcp_app_model_context_attachments"))
            app_turn_input = run_metadata.get("_app_turn_input")
            if app_turn_input is not None:
                state.prompt_context["app_turn_input"] = app_turn_input
            response_items = app_turn_input["responseItems"] if app_turn_input is not None else []
            rewind = run_metadata.get("_retry_projection") is not None
            injected = await inject_visualization_passive_context(repository=receiving_repository,
                thread_runtime=thread_runtime, context_builder=run_context_builder, state=state,
                context=context, journal=execution_journal,
                projection_lock=self._conversation_projection_lock(conversation.id),
                assert_current=_assert_passive_context_owner, run_id=str(run_metadata["run_id"]), rewind=rewind,
                response_items=response_items)
            if injected and rewind and context is not None:
                run_context.passive_context_key_to_commit = context["key"]

        run_context.inject_passive_context = _inject_passive_context

        # Attach workspace context to agent state so ContextBuilder can inject it
        from backend.agent.state import AgentState
        agent_state = AgentState(
            user_message=user_message,
            max_iterations=run_config.agent.max_iterations,
        )
        if isinstance(selected_skills, list):
            agent_state.prompt_context["selected_skills"] = [
                dict(item) for item in selected_skills if isinstance(item, dict)
            ]
        if isinstance(selected_plugins, list):
            from backend.services.plugin_settings_service import (
                connected_app_connectors_from_mcp_manager,
                resolve_enabled_plugin_mentions,
            )
            connected_apps = connected_app_connectors_from_mcp_manager(
                mcp_manager,
                config_stack=run_config.config_layer_stack,
            )
            plugin_injections = resolve_enabled_plugin_mentions(
                [item for item in selected_plugins if isinstance(item, dict)],
                connected_mcp_servers=connected_mcp_servers,
                connected_app_connectors=connected_apps,
                config_stack=run_config.config_layer_stack,
                workspace_root=run_workspace_root,
            )
            if plugin_injections:
                agent_state.prompt_context["plugin_injections"] = plugin_injections
        agent_state.workspace_context = run_workspace_context
        agent_state.attachments = normalized_attachments
        initial_artifact_ids = _attachment_artifact_ids(normalized_attachments)
        if initial_artifact_ids and getattr(self, "attachment_store", None) is not None:
            with suppress(Exception):
                await to_thread_cancel_safe(
                    self.attachment_store.mark_committed,
                    initial_artifact_ids,
                    conversation_id=conversation.id,
                    workspace_root=str(run_workspace_root or ""),
                )
        agent_state.checkpoint_manager = getattr(self, "checkpoint_manager", None)
        agent_state.conversation_id = conversation.id
        goal = dict(getattr(conversation, "goal", {}) or {})
        goal_text = str(goal.get("text") or "").strip()
        if goal_text and run_config.feature_flags.enabled("goals"):
            goal_status = str(goal.get("status") or "active").strip().lower()
            if goal_status != "active":
                agent_state.task_summary = (
                    f"Conversation goal is {goal_status}: {goal_text}\n"
                    "Do not proactively continue this goal unless the user asks to resume or work on it."
                )
            else:
                from backend.services.goal_runtime import continuation_prompt
                agent_state.task_summary = continuation_prompt(goal)
        self.last_agent_state = agent_state

        conv_id = conversation.id

        def _live_code_call(call_id: str):
            store = run_context.code_store
            cell = store.live_tool_calls().get(call_id) if store is not None else None
            return cell if cell is not None and cell.parent.run_context is run_context else None

        def _live_code_call_ids() -> set[str]:
            store = run_context.code_store
            return {call_id for call_id, cell in store.live_tool_calls().items()
                    if cell.parent.run_context is run_context} if store is not None else set()

        def _owned_code_fact(event_type: str, data: dict[str, Any]):
            if event_type not in {"tool_call", "tool_result", "tool_output_delta", "command_output_chunk", "runtime.span",
                                  "approval_request", "ask_user", "request_user_input", "artifact.preview", "file.changed"}:
                return None
            call_id = str(data.get("tool_call_id") or data.get("id") or data.get("step_id") or "")
            cell = _live_code_call(call_id)
            source = data.get("call_source") or {}
            claim = next((record for record in agent_state.tool_calls if record.tool_call_id == call_id), None)
            return cell if (cell is not None
                and ((claim is None and call_id in cell.pending_tools) or (claim is not None and source == claim.call_source))
                and source.get("kind") == "code_mode" and source.get("cell_id") == cell.id
                and source.get("parent_call_id") == cell.parent.tool_call_id) else None

        async def _stream_callback(
            line: str,
            stream: str = "stdout",
            tool_call_id: str = "",
        ) -> None:
            payload: dict[str, Any] = {
                "conversation_id": conv_id,
                "message_id": assistant_message_id,
                "content": line,
                "stream": stream if stream in {"stdout", "stderr"} else "stdout",
            }
            if not _accepts_projection_events():
                claim = next((record for record in agent_state.tool_calls if record.tool_call_id == tool_call_id), None)
                if claim is not None and _live_code_call(tool_call_id) is not None:
                    await _emit_runtime_event("command_output_chunk", {**payload, "id": tool_call_id,
                        "tool_call_id": tool_call_id, "call_source": claim.call_source})
                return
            canonical_turn_id = str(stream_state.get("turn_id") or "").strip()
            if canonical_turn_id:
                payload["turn_id"] = canonical_turn_id
            if tool_call_id:
                payload["id"] = tool_call_id
                payload["tool_call_id"] = tool_call_id
                turn_state.record_tool_output_delta({
                    "id": tool_call_id,
                    "output": line,
                    "stream": payload["stream"],
                })
                await _persist_partial_turn()
            await self.send_event(AgentEvent(type="command_output_chunk", data=payload))

        async def _emit_runtime_event(event_type: str, data: dict[str, Any]) -> None:
            accepts_parent_projection = _accepts_projection_events()
            child_lifecycle = event_type in {"subagent.start", "subagent.progress", "subagent.done"}
            late_hook_item = event_type == "agent.item" and str(data.get("kind") or "").strip() == "hook_response"
            cell = _owned_code_fact(event_type, data)
            if not accepts_parent_projection and not child_lifecycle and cell is None:
                if not late_hook_item:
                    return
                payload = dict(data)
                payload["conversation_id"] = conversation.id
                payload["message_id"] = assistant_message_id
                canonical_turn_id = str(stream_state.get("turn_id") or run_metadata.get("run_id") or "").strip()
                if canonical_turn_id:
                    payload["turn_id"] = canonical_turn_id
                payload["task_id"] = run_task_id
                persisted = False
                async with self._conversation_projection_lock(conversation.id):
                    if self.conversation_repo is receiving_repository:
                        process_block = turn_state.record_process_item(payload)
                        if process_block is not None:
                            persisted = await to_thread_cancel_safe(
                                self.conversation_repo.append_process_block,
                                conversation.id, message_id=assistant_message_id, process_block=process_block,
                            )
                if persisted:
                    await self.send_event(AgentEvent(type=event_type, data=payload))
                return
            payload = dict(data)
            if cell is not None:
                call_id = str(payload.get("tool_call_id") or payload.get("id") or payload.get("step_id") or "")
                payload.update(conversation_id=conversation.id, message_id=assistant_message_id,
                    turn_id=cell.parent.turn_id, task_id=run_task_id)
                immediate_pollution: list[str] = []
                if event_type == "tool_call":
                    turn_state.record_tool_call(payload)
                elif event_type == "tool_result":
                    recorded_tool = turn_state.record_tool_result(payload)
                    immediate_pollution = (
                        pollution_sources_from_tool_calls([recorded_tool])
                        if recorded_tool is not None
                        else []
                    )
                elif event_type in {"tool_output_delta", "command_output_chunk"}:
                    turn_state.record_tool_output_delta({**payload, "id": call_id,
                        "output": payload.get("output", payload.get("content", ""))})
                elif event_type == "runtime.span" and payload.get("event") == "tool.started":
                    turn_state.record_tool_execution_started(payload)
                if event_type in {"tool_output_delta", "command_output_chunk"} and accepts_parent_projection:
                    # The active turn coalesces its derived transcript. A
                    # retained cell outlives that turn's projection fence and
                    # must update its original tool item independently below.
                    await _persist_partial_turn()
                else:
                    async with self._conversation_projection_lock(conversation.id):
                        snapshot = turn_state.finalize(terminal_status="completed", live_tool_call_ids=_live_code_call_ids())
                        tool_record = next((record for record in snapshot.tool_calls if record["id"] == call_id), None)
                        if tool_record is not None:
                            await to_thread_cancel_safe(self.conversation_repo.update_tool_call,
                                conversation.id, message_id=assistant_message_id, tool_call=tool_record)
                if immediate_pollution:
                    await _persist_memory_pollution(
                        immediate_pollution,
                        allow_without_terminal_owner=True,
                    )
                await self.send_event(AgentEvent(type=event_type, data=payload))
                return
            payload.setdefault("conversation_id", conversation.id)
            if child_lifecycle:
                payload.setdefault("parent_message_id", assistant_message_id)
                direct_child = payload.get("parent_run_id", run_metadata.get("run_id")) == run_metadata.get("run_id") and payload["parent_message_id"] == assistant_message_id
                if not accepts_parent_projection or not direct_child:
                    if direct_child and event_type in {"subagent.start", "subagent.done"} and payload.get("parent_tool_call_id") and payload.get("delegation") is not None:
                        async with self._conversation_projection_lock(conversation.id):
                            await to_thread_cancel_safe(self.conversation_repo.update_tool_delegation,
                                conversation.id, message_id=assistant_message_id,
                                tool_call_id=payload["parent_tool_call_id"], delegation=payload["delegation"])
                    self._persist_ui_agent_state_event(conversation.id, event_type, payload)
                    await self.send_event(AgentEvent(type=event_type, data=payload))
                    return
            if event_type in _TURN_MESSAGE_SCOPED_EVENT_TYPES:
                payload.setdefault("message_id", assistant_message_id)
                canonical_turn_id = str(
                    stream_state.get("turn_id")
                    or run_metadata.get("run_id")
                    or ""
                ).strip()
                if canonical_turn_id:
                    payload["turn_id"] = canonical_turn_id
                # Stamp task_id from the same source as the EventEnvelope so
                # callback-emitted events are not missing the multi-agent task id.
                payload.setdefault(
                    "task_id",
                    self.run_manager.run_task_ids.get(
                        conversation.id, self.run_manager.active_task_id or ""
                    ),
                )
            if event_type == "turn.diff.updated":
                _remember_turn_diff(payload)
                await _persist_partial_turn(force=True)
            self._persist_ui_agent_state_event(conversation.id, event_type, payload)
            if event_type == "runtime.span":
                if payload.get('event') == 'tool.started' and turn_state.record_tool_execution_started(payload):
                    await _persist_partial_turn(force=True)
                span_id = str(payload.get("span_id") or "").strip()
                span_event = str(payload.get("event") or "")
                span_status = str(payload.get("status") or "")
                if span_id and (span_event.endswith(".started") or span_status == "running"):
                    active_runtime_spans[span_id] = dict(payload)
                elif span_id and (
                    span_event.endswith((".completed", ".failed", ".cancelled", ".interrupted"))
                    or span_status in {"completed", "failed", "cancelled", "interrupted"}
                ):
                    active_runtime_spans.pop(span_id, None)
            _project_agent_message_event(turn_state, event_type, payload)
            if is_sleep_item_event(event_type, payload):
                await _persist_partial_turn(force=True)
            if event_type == "agent.item":
                turn_state.record_process_item(payload)
            if event_type == "guardian_assessment":
                turn_state.record_guardian_assessment(payload)
                await _write_partial_turn(force=True)
            elif event_type == "guardian_warning":
                turn_state.record_guardian_warning(payload)
                await _write_partial_turn(force=True)
            if child_lifecycle and turn_state.record_subagent_lifecycle(payload):
                await _persist_partial_turn(force=True)
            if event_type == "agent.item" or (
                event_type == "agent.progress"
                and (str(payload.get("status") or "").strip().lower()
                    in {"completed", "failed", "partial", "cancelled", "interrupted"}
                    or payload.get("error_message") and payload.get("visibility") == "timeline")
            ):
                await _persist_partial_turn(force=True)
            await self.send_event(AgentEvent(type=event_type, data=payload))
            if event_type == "subagent.done":
                await _publish_subagent_completion(payload)

        assistant_artifacts: list[dict[str, Any]] = []
        assistant_image_contexts: list[dict[str, Any]] = []
        usage_payload: dict[str, int] | None = None
        run_failed_message = ""
        run_failure_recoverable: bool | None = None
        run_failure_event_data: dict[str, Any] = {}
        done_event_sent = False
        query_terminal_status = ""
        query_terminal_reason = ""
        query_done_payload: dict[str, Any] = {}
        query_run_completed_payload: dict[str, Any] = {}
        turn_completion_notification: dict[str, Any] | None = None
        provider_terminal_received = False
        active_runtime_spans: dict[str, dict[str, Any]] = {}
        latest_turn_diff: dict[str, Any] | None = None
        assistant_message_id = str(stream_state.get("message_id") or assistant_message_id)

        def _now_ms() -> int:
            return int(time.time() * 1000)

        turn_state = AgentTurnState(now_ms=_now_ms)
        published_subagent_completions: set[str] = set()
        turn_started_at_ms = _now_ms()
        partial_persist_lock = asyncio.Lock()
        last_partial_persisted_at = 0.0
        partial_persist_task: asyncio.Task[None] | None = None
        partial_persist_pending = False
        partial_persist_forced = False
        partial_persist_wake = asyncio.Event()
        partial_history_revision: int | None = None
        initial_memory_polluted = bool(getattr(conversation, "memory_polluted", False))
        initial_memory_pollution_sources = {
            str(source).casefold()
            for source in getattr(conversation, "memory_pollution_sources", [])
        }
        memory_polluted = initial_memory_polluted
        memory_pollution_sources = list(
            getattr(conversation, "memory_pollution_sources", [])
        )
        known_persisted_pollution_sources = set(initial_memory_pollution_sources)
        persisted_memory_polluted = initial_memory_polluted
        memory_pollution_updated_at = conversation.updated_at
        polluted_conversation: Any = None
        pollution_state_changed = False
        memory_forgetting_scheduled = False
        memory_pollution_persist_lock = asyncio.Lock()

        async def _persist_memory_pollution(
            sources: list[str],
            *,
            allow_without_terminal_owner: bool = False,
        ) -> None:
            nonlocal memory_polluted
            nonlocal memory_pollution_sources
            nonlocal known_persisted_pollution_sources
            nonlocal persisted_memory_polluted
            nonlocal memory_pollution_updated_at
            nonlocal polluted_conversation
            nonlocal pollution_state_changed
            nonlocal memory_forgetting_scheduled
            if not run_memory_policy["disable_on_external_context"] or not sources:
                return
            if allow_without_terminal_owner:
                if not _owns_query_claim():
                    return
                if (
                    run_metadata.get("_retry_projection") is not None
                    and not run_metadata.get("_turn_admitted", False)
                ):
                    return
            normalized_sources = [
                str(source or "").strip().lower()
                for source in sources
                if str(source or "").strip()
            ]
            if not normalized_sources:
                return
            incoming_keys = {source.casefold() for source in normalized_sources}
            async with memory_pollution_persist_lock:
                needs_persist = (
                    not persisted_memory_polluted
                    or bool(incoming_keys - known_persisted_pollution_sources)
                )
                if needs_persist:
                    memory_polluted = True
                    mark_polluted = getattr(self.conversation_repo, "mark_memory_polluted", None)
                    if callable(mark_polluted):
                        try:
                            async with self._conversation_projection_lock(conversation.id):
                                updated = await to_thread_cancel_safe(
                                    mark_polluted,
                                    conversation.id,
                                    normalized_sources,
                                )
                            if updated is not None:
                                polluted_conversation = updated
                                memory_polluted = bool(updated.memory_polluted)
                                persisted_memory_polluted = memory_polluted
                                memory_pollution_sources = list(updated.memory_pollution_sources)
                                known_persisted_pollution_sources = {
                                    str(source).casefold()
                                    for source in memory_pollution_sources
                                }
                                memory_pollution_updated_at = updated.updated_at
                                pollution_state_changed = (
                                    not initial_memory_polluted
                                    or known_persisted_pollution_sources != initial_memory_pollution_sources
                                )
                        except Exception:
                            # A persistence failure must not let external content enter
                            # generated facts during this turn.
                            logger.exception(
                                "Failed to persist memory isolation for conversation %s",
                                conversation.id,
                            )
                if memory_polluted and run_memory_policy["enabled"] and not memory_forgetting_scheduled:
                    memory_forgetting_scheduled = True
                    try:
                        from backend.memory.generation import (
                            evict_thread_memory_outputs,
                            schedule_memory_forgetting,
                        )

                        await to_thread_cancel_safe(
                            evict_thread_memory_outputs,
                            run_workspace_root,
                            conversation.id,
                        )
                        memory_llm = _active_run_llm()
                        memory_task = schedule_memory_forgetting(
                            repository=self.conversation_repo,
                            llm=memory_llm,
                            workspace_root=run_workspace_root,
                            conversation_id=conversation.id,
                            token_budget=int(
                                getattr(run_agent_session.token_budget, "total", 0) or 0
                            ),
                            settings=run_config.memories,
                        )
                        _lease_session_llm_for_task(self, memory_llm, memory_task)
                    except Exception:
                        logger.exception(
                            "Failed to schedule memory forgetting for conversation %s",
                            conversation.id,
                        )

        async def _on_external_context_pollution(sources: list[str]) -> None:
            await _persist_memory_pollution(sources, allow_without_terminal_owner=True)

        run_context.on_external_context_pollution = _on_external_context_pollution

        def _remember_turn_diff(payload: dict[str, Any]) -> None:
            nonlocal latest_turn_diff
            owner = str(payload.get("thread_id") or payload.get("conversation_id") or "")
            if owner == conversation.id:
                latest_turn_diff = {**payload, "truncated": False}

        def _partial_turn_message() -> dict[str, Any]:
            snapshot = turn_state.finalize(terminal_status="partial", live_tool_call_ids=_live_code_call_ids())
            runtime = run_context.agent_runtime
            run = runtime.get_run(run_metadata["run_id"]) if runtime is not None else None
            message: dict[str, Any] = {
                "id": assistant_message_id,
                "turn_id": run_metadata["run_id"],
                "role": "assistant",
                "content": snapshot.content,
                "timestamp": datetime.fromtimestamp((run.started_at if run is not None else turn_started_at_ms) / 1000, UTC).isoformat(),
                "terminal_status": "partial",
                "termination_reason": "run_in_progress",
                "usage": snapshot.usage,
                "blocks": snapshot.blocks,
            }
            duration_ms = run.elapsed_ms() if run is not None else None
            if duration_ms is not None:
                message["duration_ms"] = duration_ms
            if snapshot.tool_calls:
                message["tool_calls"] = snapshot.tool_calls
            if assistant_artifacts:
                message["artifacts"] = list(assistant_artifacts)
            if snapshot.citations:
                message["citations"] = snapshot.citations
            if latest_turn_diff is not None:
                message["metadata"] = {"turn_diff": dict(latest_turn_diff)}
            return message

        async def _persist_partial_turn(*, force: bool = False) -> None:
            """Coalesce the derived conversation view behind the durable journal."""
            nonlocal partial_persist_task, partial_persist_pending, partial_persist_forced
            partial_persist_pending = True
            partial_persist_forced |= force
            if force:
                partial_persist_wake.set()
            if partial_persist_task is None or partial_persist_task.done():
                partial_persist_task = asyncio.create_task(_flush_partial_turns())

        async def _flush_partial_turns() -> None:
            nonlocal partial_persist_pending, partial_persist_forced
            while partial_persist_pending:
                force = partial_persist_forced
                partial_persist_pending = partial_persist_forced = False
                if not force:
                    remaining = 1.0 - (time.monotonic() - last_partial_persisted_at)
                    if remaining > 0:
                        try:
                            await asyncio.wait_for(partial_persist_wake.wait(), timeout=remaining)
                        except asyncio.TimeoutError:
                            pass
                        force |= partial_persist_forced
                        partial_persist_pending = partial_persist_forced = False
                partial_persist_wake.clear()
                await _write_partial_turn(force=force)

        async def _write_partial_turn(*, force: bool = False) -> None:
            """Journal context changes and publish the current turn projection."""
            nonlocal last_partial_persisted_at
            nonlocal partial_history_revision
            if not _accepts_projection_events():
                return
            async with partial_persist_lock:
                now = time.monotonic()
                # Coalesce text updates, but persist tool/approval boundaries
                # immediately. Older turns stay in the immutable checkpoint.
                if not force and now - last_partial_persisted_at < 1.0:
                    return
                try:
                    if not _accepts_projection_events():
                        return
                    async with self._conversation_projection_lock(conversation.id):
                        if not _accepts_projection_events():
                            return
                        # Capture under the same boundary as user admission.
                        # A queued partial writer must not publish blocks from
                        # before an already committed steering user item.
                        partial_message = _partial_turn_message()
                        if not partial_message["blocks"] and not assistant_artifacts and latest_turn_diff is None:
                            return
                        projection_base = await asyncio.to_thread(
                            self.conversation_repo.get_projection_context,
                            conversation.id,
                        )
                        if projection_base is None:
                            raise RuntimeError(
                                "conversation disappeared during partial projection"
                            )
                        expected_revision, previous_snapshot = projection_base
                        partial_journal = run_context.execution_journal
                        append_lifecycle = getattr(
                            partial_journal,
                            "append_lifecycle",
                            None,
                        )
                        if not conversation.ephemeral and not callable(append_lifecycle):
                            raise RuntimeError(
                                "partial conversation projection has no execution journal owner"
                            )
                        snapshot_changes, captured_history_revision = run_context_builder.export_snapshot_delta(
                            previous_snapshot,
                            since_revision=partial_history_revision,
                        )
                        if not conversation.ephemeral:
                            pending_projection = await to_thread_cancel_safe(append_lifecycle,
                                "conversation_projection_pending",
                                {
                                    "conversation_id": conversation.id,
                                    "assistant_message": partial_message,
                                    "context_delta": snapshot_changes,
                                    "partial": True,
                                    "summary": None,
                                    "expected_revision": expected_revision,
                                    **conversation_projection_owner_fields(run_metadata, {
                                        **previous_snapshot, **snapshot_changes["set"],
                                    }),
                                },
                            )
                        committed = await to_thread_cancel_safe(
                            self.conversation_repo.commit_turn_projection,
                            conversation.id,
                            assistant_message=partial_message,
                            context_delta=snapshot_changes,
                            partial=True,
                            return_record=False,
                            summary=None,
                            expected_revision=expected_revision,
                        )
                        if committed is None:
                            raise RuntimeError(
                                "conversation disappeared during partial projection"
                            )
                        if not conversation.ephemeral:
                            await to_thread_cancel_safe(append_lifecycle,
                                "conversation_projection_committed",
                                {
                                    "conversation_id": conversation.id,
                                    "pending_event_id": pending_projection.event_id,
                                    "conversation_revision": int(
                                        getattr(committed, "revision", 0) or 0
                                    ),
                                    "message_id": assistant_message_id,
                                    "partial": True,
                                    "run_id": str(run_metadata.get("run_id") or ""),
                                },
                            )
                        last_partial_persisted_at = time.monotonic()
                        partial_history_revision = captured_history_revision
                except Exception:
                    logger.exception(
                        "Failed to persist partial assistant transcript projection for conversation %s",
                        conversation.id,
                    )
                    return

        async def _publish_subagent_completion(data: dict[str, Any]) -> None:
            if data["subagent_id"] == "parallel-batch":
                return
            progress = _subagent_completion_progress(data, locale=session_locale(self))
            progress_id = progress.data["id"]
            if progress_id in published_subagent_completions:
                return
            published_subagent_completions.add(progress_id)
            progress.data.setdefault("conversation_id", conversation.id)
            progress.data.setdefault("message_id", assistant_message_id)
            turn_state.record_progress(progress.data)
            self._persist_ui_agent_state_event(conversation.id, "agent.progress", progress.data)
            await _persist_partial_turn(force=True)
            await self.send_event(progress)

        async def _maybe_emit_source_citation(data: dict[str, Any]) -> None:
            citation = turn_state.record_source_citation(data)
            if citation is None:
                return
            await self.send_event(AgentEvent(type="citation.add", data={
                "conversation_id": conversation.id,
                "message_id": assistant_message_id,
                **citation,
            }))

        async def _cancel_child_subagents_for_run(reason: str) -> None:
            run_id = str(run_metadata.get("run_id") or "").strip()
            runtime = run_context.agent_runtime
            cancel_children = getattr(runtime, "cancel_child_subagent_tasks", None)
            if not run_id or not callable(cancel_children):
                return
            try:
                cancel_children(run_id, reason=reason)
            except Exception:
                logger.debug("Failed to cancel child subagents for run %s", run_id, exc_info=True)

        def _terminal_delivery_complete() -> bool:
            checker = getattr(run_manager, "is_delivery_complete", None)
            return bool(
                callable(checker)
                and checker(conversation.id, run_task_id)
            )

        def _durable_terminal_projection() -> tuple[str, str]:
            """Return the canonical terminal status/reason already committed.

            QueryEngine/TurnKernel owns the durable transition.  This transport
            may add conversation/message correlation, but it must never infer a
            different terminal outcome from a provider ``done`` event.
            """
            payload = query_run_completed_payload
            if not payload:
                return "", ""
            raw_status = str(payload.get("status") or "").strip().lower()
            status = (
                "cancelled"
                if raw_status == "interrupted"
                else raw_status
                if raw_status in {"completed", "partial", "failed", "cancelled"}
                else ""
            )
            reason = str(payload.get("terminal_reason") or "").strip()
            return status, reason

        async def _send_done_once(turn_error: dict[str, Any] | None = None) -> bool:
            nonlocal done_event_sent
            if not _owns_query_claim():
                return False
            if done_event_sent or _terminal_delivery_complete():
                done_event_sent = True
                return True
            if not query_done_payload:
                logger.error(
                    "Canonical done projection missing for conversation %s",
                    conversation.id,
                )
                return False
            done_event = AgentEvent(type="done", data=dict(query_done_payload))
            if terminal_duration_ms is not None:
                done_event.data["duration_ms"] = terminal_duration_ms
            else:
                done_event.data.pop("duration_ms", None)
            done_event.data["conversation_id"] = conversation.id
            done_event.data["message_id"] = assistant_message_id
            done_event.data["completion_notification"] = turn_completion_notification
            if turn_error is not None:
                done_event.data["turn_error"] = turn_error
            if isinstance(run_failure_recoverable, bool) and "failure_recoverable" not in done_event.data:
                done_event.data["failure_recoverable"] = run_failure_recoverable
            await self.send_event(done_event)
            done_event_sent = True
            return True

        from backend.ws.reasoning_batcher import (
            ReasoningEventBatcher,
            ReasoningFlushDeadline,
        )

        reasoning_batcher = ReasoningEventBatcher()
        reasoning_flush_lock = asyncio.Lock()
        reasoning_deadline: ReasoningFlushDeadline

        async def _flush_pending_reasoning(*, from_deadline: bool = False) -> None:
            async with reasoning_flush_lock:
                if not from_deadline:
                    await reasoning_deadline.disarm()
                pending = reasoning_batcher.flush_if_pending()
                if pending is not None:
                    await self.send_event(pending)
                    if _is_persistent_reasoning_event(pending):
                        await _persist_partial_turn()

        async def _flush_reasoning_at_deadline() -> None:
            await _flush_pending_reasoning(from_deadline=True)

        reasoning_deadline = ReasoningFlushDeadline(
            reasoning_batcher.max_delay_seconds,
            _flush_reasoning_at_deadline,
        )

        async def _push_reasoning(
            event: AgentEvent,
            content: str,
            metadata: dict[str, Any],
        ) -> None:
            async with reasoning_flush_lock:
                if _is_persistent_reasoning_event(event):
                    turn_state.append_thinking(content, metadata)
                emitted = reasoning_batcher.push(event)
                for reasoning_event in emitted:
                    await self.send_event(reasoning_event)
                    if _is_persistent_reasoning_event(reasoning_event):
                        await _persist_partial_turn()

                if reasoning_batcher.has_pending:
                    # An emitted batch followed by another pending batch means
                    # metadata/lifecycle changed. Give the new owner its own
                    # full deadline instead of inheriting the old timer.
                    if emitted:
                        await reasoning_deadline.disarm()
                    reasoning_deadline.arm()
                else:
                    await reasoning_deadline.disarm()

        try:
            # Emit session.state_changed: working
            await self.send_event(AgentEvent.session_state_changed(
                state="working",
                conversation_id=conversation.id,
                reason="agent_run_started",
            ))
            run_trace.mark("runner.pre_loop.ready")
            async for event in self.query_engine.submit(
                QuerySubmission(
                    user_message=user_message,
                    session=run_agent_session,
                    state=agent_state,
                    runtime=AgentLoopSessionContext(
                        skill_manager=request_snapshot.skill_manager,
                        permission_context=run_permission_context,
                        workspace_root=run_workspace_root,
                        session_id=self.session_id,
                        task_id=self.run_manager.run_task_ids.get(
                            conversation.id, self.run_manager.active_task_id or ""
                        ),
                        task_manager=self.task_manager,
                        background_manager=getattr(self, "background_manager", None),
                        terminal_manager=getattr(self, "terminal_manager", None),
                        permission_grants=self.permission_grants_for_conversation(conversation.id),
                        emit_event=_emit_runtime_event,
                        metadata=run_metadata,
                        run_context=run_context,
                        stream_callback=_stream_callback,
                        cancel_event=run_cancel_event,
                        lifecycle_runtime=lifecycle_runtime,
                        agent_session=run_agent_session,
                    ),
                )
            ):
                if not _owns_query_claim():
                    logger.info(
                        "Stopping stale event projection for conversation %s",
                        conversation.id,
                    )
                    break
                accounting = run_context.goal_accounting
                if accounting is not None:
                    if event.type == "item.completed":
                        accounting.record_item(event.data["item"])
                    elif event.type == "agent.item" and event.data.get("kind") == "process_text" and event.data.get("status") == "completed" and event.data.get("content", "").strip():
                        accounting.record_activity()
                    elif event.type in {"thinking_delta", "thinking"} and _is_persistent_reasoning_event(event) and event.data.get("content", "").strip():
                        accounting.record_activity()
                    elif event.type in {"tool_result", "context_compacted", "subagent.start", "subagent.done", "turn.plan.updated", "task.update", "file.changed"}:
                        accounting.record_activity()
                if event.type == "agent.run.started" and (internal_turn or run_metadata.get("resume_from_checkpoint")):
                    prepared_settings = request_snapshot.turn_settings
                    if prepared_settings is not None:
                        committed = await to_thread_cancel_safe(
                            self.conversation_repo.commit_started_turn_settings,
                            conversation.id,
                            execution_cwd=prepared_settings.execution_cwd,
                            expected_workspace_binding_revision=prepared_settings.workspace_revision,
                            plan_slug=prepared_settings.plan_slug,
                        )
                        if committed is None:
                            raise RuntimeError("The started conversation disappeared while committing its settings")
                        await self._publish_admitted_turn_settings(conversation.id, prepared_settings)
                if event.type == "agent.run.started" and run_metadata.get("resume_from_checkpoint"):
                    # Checkpoint recovery has no new user-message admission.
                    # Its durable run-start event is the acceptance boundary;
                    # otherwise /resume waits until the whole run finishes.
                    admission_future = run_metadata.get("_turn_admission_future")
                    if isinstance(admission_future, asyncio.Future) and not admission_future.done():
                        admission_future.set_result(None)
                if event.type == "context_compacted":
                    if thread_runtime is not None:
                        reset_passive_context_key(thread_runtime)
                    summary_text = str(event.data.get("summary", "")).strip()
                    await _commit_automatic_compaction(
                        self.conversation_repo,
                        conversation_id=conversation.id,
                        context_builder=run_context_builder,
                        summary=summary_text,
                        projection_lock=self._conversation_projection_lock(
                            conversation.id
                        ),
                        window_receipt=event.data.get("context_window_state"),
                    )
                    await self.send_payload(
                        {
                            "type": "conversation.compaction.updated",
                            "conversation_id": conversation.id,
                            "state": "compacted",
                            "summary": summary_text,
                            **({"compaction_item_id": event.data["compaction_item_id"]} if "compaction_item_id" in event.data else {}),
                        },
                        log_context="conversation.compaction.updated",
                    )
                    event.data.setdefault("conversation_id", conversation.id)
                    await self.send_event(event)
                    continue

                if event.type in _TURN_MESSAGE_SCOPED_EVENT_TYPES:
                    event.data.setdefault("message_id", assistant_message_id)
                    event_turn_id = str(event.data.get("turn_id") or "").strip()
                    if event_turn_id:
                        stream_state["turn_id"] = event_turn_id
                if event.type == "turn.diff.updated":
                    _remember_turn_diff(event.data)
                    await _persist_partial_turn(force=True)

                # Provider-managed progress is yielded by the main query
                # stream rather than the runtime callback used by local tools.
                # Persist both surfaces through the same reducer so a refresh
                # restores the complete Context timeline instead of only the
                # transcript's collapsed last progress message.
                if event.type in _UI_AGENT_STATE_EVENT_TYPES and _accepts_projection_events():
                    self._persist_ui_agent_state_event(
                        conversation.id,
                        event.type,
                        event.data,
                    )

                if event.type in {"thinking_delta", "thinking"}:
                    thinking_chunk = str(event.data.get("content", ""))
                    thinking_metadata = {
                        key: event.data[key]
                        for key in (
                            "source",
                            "visibility",
                            "phase",
                            "provider_reasoning_type",
                            "item_id",
                            "content_index",
                        )
                        if key in event.data
                    }
                    await _push_reasoning(event, thinking_chunk, thinking_metadata)
                    continue

                # Reasoning must never be reordered across text, tool, progress,
                # error, or terminal boundaries.
                await _flush_pending_reasoning()

                if event.type in {"item.started", "agent_message.delta", "item.completed"}:
                    _project_agent_message_event(turn_state, event.type, event.data)
                elif event.type in {"subagent.start", "subagent.done"}:
                    if turn_state.record_subagent_lifecycle(event.data):
                        await _persist_partial_turn(force=True)
                elif event.type == "artifact.preview":
                    event.data["message_id"] = assistant_message_id
                    if event.data.get("source") != "tool":
                        event.data.setdefault("text_offset", _utf16_code_unit_length(turn_state.content()))
                    artifact = {"artifactId": event.data["artifact_id"], "kind": event.data.get("kind", "file"),
                        "summary": event.data.get("summary", ""), "bytes": event.data.get("bytes", 0),
                        "mediaType": event.data.get("media_type", ""),
                        **({"textOffset": event.data["text_offset"]} if "text_offset" in event.data else {})}
                    for wire_key, stored_key in (("source", "source"), ("tool_call_id", "toolCallId"), ("call_source", "callSource"), ("operation", "operation")):
                        if event.data.get(wire_key):
                            artifact[stored_key] = event.data[wire_key]
                    for existing in assistant_artifacts:
                        if existing["artifactId"] == artifact["artifactId"]:
                            existing.update(artifact)
                            break
                    else:
                        assistant_artifacts.append(artifact)
                elif event.type == "image_chunk":
                    raw_image_data = str(event.data.get("image_data") or "").strip()
                    raw_media_type = str(
                        event.data.get("media_type") or "image/png"
                    ).strip() or "image/png"
                    try:
                        image_data, media_type, decoded_image = _validated_generated_image(
                            raw_image_data,
                            raw_media_type,
                        )
                    except ValueError as exc:
                        logger.warning(
                            "Discarding invalid generated image for conversation %s: %s",
                            conversation.id,
                            exc,
                        )
                        rejection_notice = _generated_image_rejection_notice(
                            conversation_id=conversation.id,
                            message_id=assistant_message_id,
                            media_type=raw_media_type,
                            encoded_characters=len(raw_image_data),
                            reason=str(exc),
                        )
                        await self.send_event(rejection_notice)
                        if getattr(self, "conversation_repo", None) is not None:
                            with suppress(Exception):
                                await to_thread_cancel_safe(
                                    self.conversation_repo.append_transcript_message,
                                    conversation.id,
                                    {
                                        "id": f"system-notice:{assistant_message_id}:generated_image_rejected:{len(assistant_artifacts)}",
                                        "role": "system",
                                        "content": str(rejection_notice.data.get("content") or ""),
                                        "timestamp": datetime.now(UTC).isoformat(),
                                        "customType": "generated_image_rejected",
                                    },
                                )
                    else:
                        artifact_id = self.artifact_store.save(
                            image_data,
                            source="generated_image",
                            type="image",
                            preview_lines=1,
                            conversation_id=conversation.id,
                            workspace_root=str(run_workspace_root or ""),
                            media_type=media_type,
                        )
                        artifact, artifact_event = _generated_image_projection(
                            artifact_id=artifact_id,
                            media_type=media_type,
                            decoded_image=decoded_image,
                            conversation_id=conversation.id,
                            message_id=assistant_message_id,
                            text_offset=_utf16_code_unit_length(turn_state.content()),
                            tool_call_id=event.data.get("tool_call_id"),
                        )
                        assistant_artifacts.append(artifact)
                        assistant_image_contexts.append(
                            {
                                "artifact_id": artifact_id,
                                "image_data": image_data,
                                "media_type": media_type,
                                "size_bytes": len(decoded_image),
                            }
                        )
                        if accounting is not None:
                            accounting.record_activity()
                        await self.send_payload(
                            artifact_event,
                            log_context="artifact.preview",
                        )
                    # The provider image has been converted into a typed
                    # artifact event.  Do not also forward it as answer text.
                    continue
                elif event.type == "tool_call":
                    record = turn_state.record_tool_call(event.data)
                    if record is not None:
                        tool_id = str(record.get("id") or "")
                        upsert_pending_tool_call(
                            stream_state,
                            tool_id,
                            record,
                        )
                elif event.type == "tool_output_delta":
                    # Preserve incremental tool output so restored transcripts keep command previews.
                    turn_state.record_tool_output_delta(event.data)
                elif event.type == "tool_result":
                    tool_id = str(event.data.get("id") or "").strip()
                    recorded_tool = turn_state.record_tool_result(event.data) if tool_id else None
                    immediate_pollution = pollution_sources_from_tool_calls(
                        [recorded_tool] if recorded_tool is not None else [event.data]
                    )
                    if immediate_pollution:
                        await _persist_memory_pollution(
                            immediate_pollution,
                            allow_without_terminal_owner=True,
                        )
                    await _maybe_emit_source_citation(event.data)
                elif event.type == "agent.progress":
                    if _should_persist_progress_block(event.data):
                        turn_state.record_progress(event.data)
                elif event.type == "agent.item":
                    turn_state.record_process_item(event.data)
                elif event.type == "agent.item.delta":
                    turn_state.record_process_delta(event.data)
                elif event.type == "guardian_assessment":
                    turn_state.record_guardian_assessment(event.data)
                elif event.type == "guardian_warning":
                    turn_state.record_guardian_warning(event.data)
                elif event.type == "agent.run.completed":
                    # Buffer the durable completion so lifecycle, transcript,
                    # and DONE share one immutable terminal status.
                    query_run_completed_payload = dict(event.data)
                elif event.type == "done":
                    provider_terminal_received = True
                    query_done_payload = dict(event.data)
                    usage_payload = turn_state.record_done(event.data)
                    raw_terminal_status = str(event.data.get("status") or "").strip().lower()
                    durable_status, durable_reason = _durable_terminal_projection()
                    effective_terminal_status = durable_status or raw_terminal_status
                    if effective_terminal_status in {"completed", "partial", "failed", "cancelled", "interrupted"}:
                        query_terminal_status = effective_terminal_status
                    if durable_status:
                        query_terminal_reason = durable_reason
                        query_done_payload["status"] = durable_status
                        if durable_reason:
                            query_done_payload["reason"] = durable_reason
                        else:
                            query_done_payload.pop("reason", None)
                    if effective_terminal_status == "completed":
                        run_failed_message = ""
                        run_failure_recoverable = None
                        run_failure_event_data = {}
                    elif isinstance(event.data.get("failure_recoverable"), bool):
                        run_failure_recoverable = bool(event.data["failure_recoverable"])
                    if not durable_status:
                        query_terminal_reason = str(event.data.get("reason") or "").strip()
                elif event.type == "error":
                    run_failed_message = turn_state.record_error(event.data)
                    run_failure_event_data = dict(event.data)
                    if isinstance(event.data.get("recoverable"), bool):
                        run_failure_recoverable = bool(event.data["recoverable"])
                    # Emit rate_limit event if this is a rate-limit error
                    provider_error_type = str(event.data.get("provider_error_type") or "")
                    if provider_error_type in ("rate_limit", "busy"):
                        rate_limit_event = AgentEvent.rate_limit(
                            provider=str(getattr(self, "provider", "") or event.data.get("provider") or ""),
                            error_type=provider_error_type,
                            message=str(event.data.get("message") or ""),
                            recoverable=bool(event.data.get("recoverable", True)),
                            conversation_id=conversation.id,
                        )
                        rate_limit_event.data.update({
                            "message_id": event.data["message_id"],
                            "turn_id": event.data.get("turn_id") or run_metadata["run_id"],
                        })
                        await self.send_event(rate_limit_event)

                if event.type in {
                    "tool_call",
                    "tool_result",
                    "agent.item",
                    "item.completed",
                    "error",
                    "approval_request",
                    "ask_user",
                    "request_user_input",
                    "guardian_assessment",
                    "guardian_warning",
                } or (event.type == "agent.progress" and event.data.get("error_message")
                      and event.data.get("visibility") == "timeline"):
                    await _persist_partial_turn(force=True)
                elif event.type in {"agent_message.delta", "tool_output_delta", "agent.item.delta"}:
                    await _persist_partial_turn()

                event.data.setdefault("conversation_id", conversation.id)
                if event.type == "agent.run.started" and event.data.get("role") == "main":
                    # Capture this admitted turn's canonical choice. The adapter's
                    # wire value and a later footer selection can both differ.
                    event.data["requested_reasoning_effort"] = run_thinking_level
                if event.type in _TURN_MESSAGE_SCOPED_EVENT_TYPES:
                    event.data.setdefault("message_id", assistant_message_id)
                if event.type in {"model.rerouted", "model_rerouted"}:
                    from_model = str(event.data.get("from_model") or event.data.get("fromModel") or "").strip()
                    to_model = str(event.data.get("to_model") or event.data.get("toModel") or "").strip()
                    if not from_model or not to_model or from_model == to_model:
                        continue
                    event = AgentEvent(
                        type="model_rerouted",
                        data={
                            "conversation_id": conversation.id,
                            "message_id": str(event.data.get("message_id") or assistant_message_id),
                            "turn_id": str(event.data.get("turn_id") or event.data.get("turnId") or run_metadata["run_id"]),
                            "from_model": from_model,
                            "to_model": to_model,
                            "reason": str(event.data.get("reason") or "highRiskCyberActivity"),
                        },
                    )
                if event.type in {"agent.run.completed", "done"}:
                    continue
                await self.send_event(event)
                if event.type == "agent.run.started" and run_metadata.get("_turn_admission_restored"):
                    await _restore_turn_admission()
                    await _report_turn_admission()
                    await _publish_turn_admission()
                if event.type == "subagent.done":
                    await _publish_subagent_completion(event.data)
            if not provider_terminal_received:
                query_terminal_status = "failed"
                query_terminal_reason = "provider_terminal_missing"
                run_failed_message = (
                    "The provider stream ended without its required terminal event."
                )
                run_failure_recoverable = False
                run_failure_event_data = {
                    "message": run_failed_message,
                    "error_type": "network",
                    "error_code": "provider_terminal_missing",
                }
                turn_state.record_error({"message": run_failed_message})
            await _flush_pending_reasoning()
        except asyncio.CancelledError:
            run_interrupted = True
            interrupted_conversations = getattr(self, "_interrupted_conversation_ids", None)
            if isinstance(interrupted_conversations, set):
                interrupted_conversations.add(conversation.id)
            else:
                self._interrupted = True
            run_cancel_event.set()
            await _cancel_child_subagents_for_run("parent_cancelled")
        except AttachmentUnavailableError as exc:
            run_failed_message = str(exc)
            run_failure_recoverable = True
            run_failure_event_data = {
                "message": run_failed_message,
                "error_type": "attachment",
                "error_code": "attachment_unavailable",
            }
            await _cancel_child_subagents_for_run("attachment_unavailable")
            await self.send_event(
                AgentEvent(
                    type="error",
                    data={
                        "message": run_failed_message,
                        "recoverable": True,
                        "error_type": "attachment",
                        "error_code": "attachment_unavailable",
                        "attachments": [dict(item) for item in exc.attachments],
                        "conversation_id": conversation.id,
                        "message_id": assistant_message_id,
                    },
                )
            )
        except Exception as exc:
            run_failed_message = f"Chat run failed: {exc}"
            run_failure_recoverable = False
            run_failure_event_data = {
                "message": run_failed_message,
                "error_type": "runtime",
            }
            await _cancel_child_subagents_for_run("parent_failed")
            await self.send_event(
                AgentEvent(
                    type="error",
                    data={
                        "message": run_failed_message,
                        "recoverable": False,
                        "error_type": "runtime",
                        "conversation_id": conversation.id,
                        "message_id": assistant_message_id,
                    },
                )
            )
        finally:
            # The deadline is owned by this run. Wait for an in-flight flush or
            # cancel a sleeping timer before terminal projection can complete.
            async with reasoning_flush_lock:
                await reasoning_deadline.close()
            if partial_persist_task is not None:
                # Repeated stop requests cannot detach the writer and let an
                # older partial projection commit after this turn's terminal.
                partial_persist_forced = True
                partial_persist_wake.set()
                while not partial_persist_task.done():
                    try:
                        await asyncio.shield(partial_persist_task)
                    except asyncio.CancelledError:
                        continue
                partial_persist_task.result()

            # Clear streaming metadata
            streams = getattr(self, "_conversation_streams", {})
            if streams.get(conversation.id) is stream_state:
                streams.pop(conversation.id, None)

            terminal_projection_owned = _owns_query_claim()
            if not terminal_projection_owned:
                logger.info(
                    "Discarding stale terminal projection for conversation %s",
                    conversation.id,
                )

            # Determine terminal status BEFORE using it (was previously
            # referenced before assignment, causing UnboundLocalError when
            # the finally block ran after an exception path).
            durable_status, durable_reason = _durable_terminal_projection()
            if durable_status:
                query_terminal_status = durable_status
                query_terminal_reason = durable_reason
                if query_done_payload:
                    query_done_payload["status"] = durable_status
                    if durable_reason:
                        query_done_payload["reason"] = durable_reason
                    else:
                        query_done_payload.pop("reason", None)
            terminal_status = (
                durable_status if durable_status
                else "cancelled" if run_interrupted
                else "cancelled" if query_terminal_status == "interrupted"
                else query_terminal_status
                if query_terminal_status
                else "failed"
                if run_failed_message
                else "completed"
            )
            guardian_abort_error = (
                project_guardian_abort_error(query_done_payload) if terminal_status == "cancelled" else None
            )

            terminal_duration_ms = query_run_completed_payload.get("duration_ms")
            turn_state.reconcile_committed_tool_results(agent_state.tool_calls)
            turn_snapshot = turn_state.finalize(terminal_status=terminal_status,
                live_tool_call_ids=_live_code_call_ids() if terminal_status == "completed" else frozenset())
            assistant_blocks = turn_snapshot.blocks
            assistant_citations = turn_snapshot.citations
            if not usage_payload:
                usage_payload = turn_snapshot.usage
            assistant_content = turn_snapshot.content

            _finalize_generated_image_text_offsets(
                assistant_artifacts,
                assistant_content,
            )

            assistant_tool_calls = turn_snapshot.tool_calls
            detected_pollution_sources = pollution_sources_from_tool_calls(
                assistant_tool_calls
            )
            if terminal_projection_owned and run_memory_policy["disable_on_external_context"] and detected_pollution_sources:
                await _persist_memory_pollution(detected_pollution_sources)
            run_manager = getattr(self, "run_manager", None)
            conversation_summary_payload: dict[str, Any] | None = None
            terminal_conversation_committed = False
            assistant_message: dict[str, Any] | None = None
            new_summary: str | None = None
            # A regeneration candidate becomes durable with atomic user
            # admission. Before that boundary, its terminal is already owned
            # by the run journal and events; it cannot rewrite saved history.
            terminal_conversation_projection_ready = terminal_projection_owned and (
                run_metadata.get("_retry_projection") is None
                or run_metadata.get("_turn_admitted", False)
            )
            if terminal_conversation_projection_ready and (
                not parent_notification_only
                or assistant_content
                or assistant_blocks
                or assistant_tool_calls
                or assistant_artifacts
            ):
                completed_at = _now_ms()
                from backend.services.turn_notifications import completion_notification

                queued_follow_ups = run_manager.queued_user_message_snapshot(conversation.id) if run_manager is not None else []
                has_pending_continuation = terminal_status != "cancelled" and bool(queued_follow_ups) and not queued_follow_ups[0]["paused"]
                turn_completion_notification = completion_notification(
                    status=terminal_status, last_agent_message=assistant_content,
                    thread_source=conversation.thread_source,
                    has_pending_continuation=has_pending_continuation,
                )
                assistant_message = {
                    "id": assistant_message_id,
                    "turn_id": run_metadata["run_id"],
                    "role": "assistant",
                    "content": assistant_content,
                    "timestamp": datetime.fromtimestamp(completed_at / 1000, UTC).isoformat(),
                    "completed_at": completed_at,
                    **({"duration_ms": terminal_duration_ms} if terminal_duration_ms is not None else {}),
                    "terminal_status": terminal_status,
                    "termination_reason": query_terminal_reason,
                    "usage": usage_payload or {},
                    "metadata": {"completion_notification": turn_completion_notification},
                }
                if guardian_abort_error is not None:
                    assistant_message["turn_error"] = guardian_abort_error
                elif run_failed_message:
                    from backend.conversations.public_projection import build_structured_turn_error

                    assistant_message["failure_message"] = run_failed_message
                    if isinstance(run_failure_recoverable, bool):
                        assistant_message["failure_recoverable"] = run_failure_recoverable
                    assistant_message["turn_error"] = build_structured_turn_error(
                        run_failed_message,
                        error_type=str(run_failure_event_data.get("error_type") or ""),
                        provider_error_type=str(run_failure_event_data.get("provider_error_type") or ""),
                        error_code=str(run_failure_event_data.get("error_code") or ""),
                        provider_error_code=str(run_failure_event_data.get("provider_error_code") or ""),
                        status_code=(
                            run_failure_event_data.get("status_code")
                            if isinstance(run_failure_event_data.get("status_code"), int)
                            else None
                        ),
                        request_id=str(run_failure_event_data.get("request_id") or ""),
                        cf_ray=str(run_failure_event_data.get("cf_ray") or ""),
                    )
                if assistant_tool_calls:
                    assistant_message["tool_calls"] = assistant_tool_calls
                    reply_attachments = _reply_attachments_from_tool_calls(assistant_tool_calls)
                    if reply_attachments:
                        assistant_message["reply_attachments"] = reply_attachments
                if assistant_blocks:
                    assistant_message["blocks"] = assistant_blocks
                if assistant_artifacts:
                    assistant_message["artifacts"] = assistant_artifacts
                if assistant_citations:
                    assistant_message["citations"] = assistant_citations
                if latest_turn_diff is not None:
                    assistant_message["metadata"]["turn_diff"] = dict(latest_turn_diff)

                if assistant_content and not parent_notification_only:
                    new_summary = build_conversation_summary(
                        user_message=user_message,
                        attachments=normalized_attachments,
                        assistant_content=assistant_content,
                        compaction_summary=conversation.compaction_summary or "",
                    )

            if terminal_conversation_projection_ready:
                terminal_projection_started = True
                terminal_fences = self.ui_agent_state_store.terminal_fences
                terminal_fences[conversation.id] = assistant_message_id
                try:
                    async with self._conversation_projection_lock(conversation.id):
                        if assistant_message is not None:
                            latest_snapshot = turn_state.finalize(terminal_status=terminal_status,
                                live_tool_call_ids=_live_code_call_ids() if terminal_status == "completed" else frozenset())
                            assistant_message["blocks"] = latest_snapshot.blocks
                            assistant_message["tool_calls"] = latest_snapshot.tool_calls
                        await self._flush_ui_agent_state_now_unlocked(conversation.id)
                        pending_ui_state = self.ui_agent_state_store.pending.get(
                            conversation.id
                        )
                        for image_context in assistant_image_contexts:
                            try:
                                run_context_builder.append_generated_image_context(
                                    artifact_id=str(image_context.get("artifact_id") or ""),
                                    image_data=str(image_context.get("image_data") or ""),
                                    media_type=str(image_context.get("media_type") or "image/png"),
                                    size_bytes=int(image_context.get("size_bytes") or 0),
                                )
                            except Exception:
                                logger.exception(
                                    "Failed to persist generated image context for conversation %s",
                                    conversation.id,
                                )

                        projection_base = await asyncio.to_thread(
                            self.conversation_repo.get_projection_context,
                            conversation.id,
                        )
                        if projection_base is None:
                            raise RuntimeError(
                                "conversation disappeared during terminal projection"
                            )
                        from backend.conversations.context_delta import apply_context_snapshot_delta
                        expected_revision, previous_snapshot = projection_base
                        snapshot_changes, _ = run_context_builder.export_snapshot_delta(
                            previous_snapshot, since_revision=partial_history_revision,
                        )
                        saved_snapshot = apply_context_snapshot_delta(previous_snapshot, snapshot_changes)
                        _merge_conversation_snapshot_metadata(
                            saved_snapshot,
                            previous_snapshot,
                        )
                        latest_snapshot = previous_snapshot
                        latest_snapshot_map = (
                            latest_snapshot
                            if isinstance(latest_snapshot, dict)
                            else {}
                        )
                        try:
                            latest_ui_revision = int(
                                latest_snapshot_map.get(UI_AGENT_STATE_REVISION_KEY) or 0
                            )
                        except (TypeError, ValueError):
                            latest_ui_revision = 0
                        pending_ui_state_merged = False
                        if (
                            isinstance(pending_ui_state, tuple)
                            and len(pending_ui_state) == 2
                            and isinstance(pending_ui_state[1], dict)
                            and isinstance(pending_ui_state[0], int)
                            and pending_ui_state[0] > latest_ui_revision
                        ):
                            pending_revision, pending_state = pending_ui_state
                            saved_snapshot[UI_AGENT_STATE_SNAPSHOT_KEY] = pending_state
                            saved_snapshot[UI_AGENT_STATE_REVISION_KEY] = pending_revision
                            pending_ui_state_merged = True
                        terminal_journal = run_context.execution_journal
                        append_lifecycle = getattr(
                            terminal_journal,
                            "append_lifecycle",
                            None,
                        )
                        if not conversation.ephemeral and not callable(append_lifecycle):
                            raise RuntimeError(
                                "terminal conversation projection has no execution journal owner"
                            )
                        terminal_delta = {
                            **snapshot_changes,
                            "set": {**snapshot_changes["set"], **{
                                key: value for key, value in saved_snapshot.items() if key not in MODEL_CONTEXT_SNAPSHOT_KEYS
                            }},
                            "removed": snapshot_changes["removed"],
                        }
                        if not conversation.ephemeral:
                            pending_projection = await to_thread_cancel_safe(append_lifecycle,
                                "conversation_projection_pending",
                                {
                                    "conversation_id": conversation.id,
                                    "assistant_message": assistant_message,
                                    "context_delta": terminal_delta,
                                    "summary": new_summary,
                                    "expected_revision": expected_revision,
                                    **conversation_projection_owner_fields(run_metadata, saved_snapshot),
                                },
                            )
                        updated_conversation = await to_thread_cancel_safe(
                            self.conversation_repo.commit_turn_projection,
                            conversation.id,
                            assistant_message=assistant_message,
                            context_delta=terminal_delta,
                            return_record=False,
                            summary=new_summary,
                            expected_revision=expected_revision,
                        )
                        if updated_conversation is None:
                            raise RuntimeError("conversation disappeared during terminal commit")
                        terminal_conversation_committed = True
                        if not conversation.ephemeral:
                            await to_thread_cancel_safe(append_lifecycle,
                                "conversation_projection_committed",
                                {
                                    "conversation_id": conversation.id,
                                    "pending_event_id": pending_projection.event_id,
                                    "conversation_revision": int(
                                        getattr(updated_conversation, "revision", 0) or 0
                                    ),
                                    "message_id": assistant_message_id,
                                    "run_id": str(run_metadata.get("run_id") or ""),
                                },
                            )
                        if (
                            pending_ui_state is not None
                            and self.ui_agent_state_store.pending.get(conversation.id)
                            == pending_ui_state
                        ):
                            self.ui_agent_state_store.pending.pop(conversation.id, None)
                        if pending_ui_state_merged:
                            self.ui_agent_state_store.cache[conversation.id] = (
                                int(pending_ui_state[0]),
                                pending_ui_state[1],
                            )
                        elif pending_ui_state is not None:
                            self.ui_agent_state_store.cache.pop(conversation.id, None)
                        if conversation.id == self.active_conversation_id or thread_runtime is not None:
                            hydration_generation = self.conversation_runtime._hydration_generation
                            committed_context = await asyncio.to_thread(
                                self.conversation_repo.get_projection_context, conversation.id,
                            )
                            if (thread_runtime is not None and terminal_status == "completed" and committed_context is not None
                                    and thread_runtime._model_snapshot(committed_context[1]) == thread_runtime._model_snapshot(saved_snapshot)):
                                thread_runtime.retain_model_context(run_context_builder, committed_context[1], run_workspace_root)
                            if thread_runtime is not None:
                                thread_runtime.model_config = run_context.model_execution.config
                            if (
                                conversation.id == self.active_conversation_id
                                and hydration_generation == self.conversation_runtime._hydration_generation
                            ):
                                if committed_context is None:
                                    raise RuntimeError("conversation disappeared after terminal commit")
                                committed_revision, committed_snapshot = committed_context
                                self.load_active_conversation_snapshot(
                                    conversation.id, committed_snapshot, snapshot_revision=committed_revision,
                                )
                        if updated_conversation is not None:
                            conversation_summary_payload = build_conversation_summary_updated_payload(
                                updated_conversation,
                                conversation_id=conversation.id,
                                fallback_title=conversation.title,
                                summary_override=new_summary if new_summary is not None else updated_conversation.summary,
                                updated_at_override=getattr(updated_conversation, "updated_at", conversation.updated_at),
                                memory_mode_override=str(
                                    getattr(
                                        updated_conversation,
                                        "memory_mode",
                                        "polluted" if memory_polluted else "enabled",
                                    )
                                ),
                                memory_polluted_override=memory_polluted,
                                memory_pollution_sources_override=memory_pollution_sources,
                            )
                except Exception:
                    logger.exception(
                        "Failed to atomically persist terminal conversation projection for %s",
                        conversation.id,
                    )
                    await self.send_event(
                        AgentEvent(
                            type="error",
                            data={
                                "message": (
                                    "The response finished, but its terminal conversation "
                                    "projection could not be saved."
                                ),
                                "recoverable": True,
                                "error_type": "persistence",
                                "error_code": "conversation.persistence_failed",
                                "conversation_id": conversation.id,
                                "message_id": assistant_message_id,
                            },
                        )
                    )
            if terminal_conversation_committed and run_context.goal_accounting is not None:
                goal = run_context.goal_accounting.finish(status=terminal_status, reason=query_terminal_reason)
                if goal is not None:
                    current_summary = (await to_thread_cancel_safe(self.conversation_repo.publish_thread_attention,
                        conversation.id, assistant_message) if assistant_message is not None
                        else await to_thread_cancel_safe(self.conversation_repo.get_conversation_summary, conversation.id))
                    if conversation_summary_payload is not None:
                        conversation_summary_payload.update(revision=current_summary.revision, updated_at=current_summary.updated_at,
                            read_state=current_summary.read_state, has_unread_turn=current_summary.has_unread_turn)
                    await self.send_payload(build_goal_updated_payload(conversation_id=conversation.id,
                        goal=goal, source="turn_completed", revision=run_context.goal_accounting.revision),
                        log_context="goal.updated")
            if pollution_state_changed and conversation_summary_payload is None and polluted_conversation is not None:
                conversation_summary_payload = build_conversation_summary_updated_payload(
                    polluted_conversation,
                    conversation_id=conversation.id,
                    fallback_title=conversation.title,
                    summary_override=polluted_conversation.summary or "",
                    updated_at_override=memory_pollution_updated_at,
                    memory_mode_override=polluted_conversation.memory_mode,
                    memory_polluted_override=memory_polluted,
                    memory_pollution_sources_override=memory_pollution_sources,
                )
            # QueryEngine/TurnKernel already committed the canonical terminal.
            # Transcript and UI state are recoverable projections and may emit
            # their own persistence errors, but cannot rewrite the run result.
            mark_terminal_status = getattr(run_manager, "mark_terminal_status", None)
            if terminal_projection_owned and callable(mark_terminal_status):
                mark_terminal_status(conversation.id, terminal_status)
            if (
                terminal_projection_owned
                and query_run_completed_payload
                and not _terminal_delivery_complete()
            ):
                run_completed_payload = dict(query_run_completed_payload)
                run_completed_payload["conversation_id"] = conversation.id
                run_completed_payload["message_id"] = assistant_message_id
                if query_terminal_reason:
                    run_completed_payload["terminal_reason"] = query_terminal_reason
                generic_summary = str(run_completed_payload.get("summary") or "").strip().lower()
                if terminal_status != "completed" and generic_summary in {"", "completed", "run completed"}:
                    run_completed_payload["summary"] = {
                        "partial": "Run partially completed",
                        "cancelled": "Run cancelled",
                        "failed": "Run failed",
                    }.get(terminal_status, "Run completed")
                await self.send_event(
                    AgentEvent(type="agent.run.completed", data=run_completed_payload)
                )
            terminal_delivered = await _send_done_once(guardian_abort_error)
            if (
                terminal_projection_owned
                and terminal_status == "completed"
                and not getattr(run_context, "is_subagent", False)
            ):
                notify_argv = getattr(run_config, "notify", ()) if run_config is not None else ()
                if notify_argv:
                    from backend.hooks.legacy_notify import dispatch_legacy_notify

                    input_msgs = [user_message] if isinstance(user_message, str) and user_message else []
                    dispatch_legacy_notify(
                        notify_argv,
                        thread_id=conversation.id,
                        turn_id=str(run_metadata.get("run_id") or ""),
                        cwd=str(run_workspace_root or ""),
                        client="minicode-ws",
                        input_messages=input_msgs,
                        last_assistant_message=assistant_content if assistant_content else None,
                    )
            mark_delivery_complete = getattr(run_manager, "mark_delivery_complete", None)
            if terminal_projection_owned and terminal_delivered and callable(mark_delivery_complete):
                mark_delivery_complete(conversation.id, run_task_id)
            if terminal_projection_owned and terminal_delivered:
                await self.send_event(AgentEvent.session_state_changed(
                    state="idle",
                    conversation_id=conversation.id,
                    reason=("completed" if terminal_status == "completed"
                            else terminal_status),
                ))
            if terminal_projection_owned and conversation_summary_payload is not None:
                await self.send_payload(
                    conversation_summary_payload,
                    log_context="conversation.summary.updated",
                )
                from backend.ws.conversation_activity import live_sessions

                for peer_session in live_sessions(self):
                    if peer_session is not self and peer_session.is_connected:
                        await peer_session.send_payload(conversation_summary_payload, log_context="conversation.summary.updated")
                if conversation_summary_payload.get("read_state"):
                    receipt_event = {"type": "thread/readState/changed", "conversation_id": conversation.id,
                        "threadId": conversation.id, "readState": conversation_summary_payload["read_state"],
                        "revision": conversation_summary_payload["revision"]}
                    await asyncio.gather(*(peer.send_payload(receipt_event, log_context="thread/readState/changed")
                        for peer in live_sessions(self) if peer.is_connected))
