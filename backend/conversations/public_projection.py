"""Public, secret-redacted projections for conversation persistence and UI payloads."""

from __future__ import annotations

import math
import hashlib
import re
import json
from collections.abc import Mapping
from copy import deepcopy
from dataclasses import fields, is_dataclass
from typing import Any

from backend.agent.provider_protocol import provider_raw_for_projection
from backend.agent.public_projection import (
    project_public_usage,
    public_string_list,
    public_text,
)
from backend.secret_redaction import is_sensitive_field_name, redact_secrets
from backend.agent.value_utils import finite_number as _finite_number
from backend.conversations.message_sources import parse_codex_delegation
from backend.tools.toolsets import SOURCE_V1_COORDINATION_TOOLS


_MAX_SAFE_INTEGER = 9_007_199_254_740_991
_MAX_PUBLIC_DATA_URL_CHARS = 8 * 1024 * 1024
_MAX_PUBLIC_JSON_TEXT_CHARS = 8 * 1024 * 1024
# A resumed live tool record carries the same text budget as its persisted
# projection, so recovery can replay any record the live turn accepted.
PUBLIC_RECORD_TEXT_BUDGET = _MAX_PUBLIC_JSON_TEXT_CHARS
_PUBLIC_DATA_URL_PREFIXES = (
    "data:image/png;base64,",
    "data:image/jpeg;base64,",
    "data:image/gif;base64,",
    "data:image/webp;base64,",
    "data:application/pdf;base64,",
    "data:audio/wav;base64,",
)
_MESSAGE_ROLES = frozenset(
    {
        "user",
        "assistant",
        "system",
        "developer",
        "tool",
        "tool_result",
        "toolResult",
        "bashExecution",
        "custom",
        "branchSummary",
        "compactionSummary",
    }
)


def _nonnegative_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    try:
        numeric = float(value)
    except (TypeError, ValueError):
        return None
    if (
        not math.isfinite(numeric)
        or numeric < 0
        or not numeric.is_integer()
        or numeric > _MAX_SAFE_INTEGER
    ):
        return None
    return int(numeric)


def _public_json(
    value: Any,
    *,
    preserve_data_urls: bool = False,
    depth: int = 0,
    max_depth: int = 16,
    data_url_budget: list[int] | None = None,
    text_budget: list[int] | None = None,
) -> Any:
    """Bound arbitrary extension/tool data before it reaches a public record."""

    if depth > max_depth:
        return "[public value omitted: nesting limit exceeded]"
    if preserve_data_urls and data_url_budget is None:
        data_url_budget = [_MAX_PUBLIC_DATA_URL_CHARS]
    if text_budget is None:
        text_budget = [_MAX_PUBLIC_JSON_TEXT_CHARS]
    if isinstance(value, str):
        if preserve_data_urls and value[:5].casefold() == "data:":
            folded = value[:64].casefold()
            if (
                len(value) <= _MAX_PUBLIC_DATA_URL_CHARS
                and data_url_budget is not None
                and len(value) <= data_url_budget[0]
                and any(folded.startswith(prefix) for prefix in _PUBLIC_DATA_URL_PREFIXES)
            ):
                data_url_budget[0] -= len(value)
                return value
            return "[public data URL omitted: unsupported type or size limit exceeded]"
        if text_budget[0] <= 0:
            return "[public value omitted: message text budget exceeded]"
        rendered = public_text(value, max_chars=min(262_144, text_budget[0]))
        text_budget[0] = max(0, text_budget[0] - len(rendered))
        return rendered
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, int) and not isinstance(value, bool):
        return value if abs(value) <= _MAX_SAFE_INTEGER else None
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, (list, tuple)):
        return [
            _public_json(
                item,
                preserve_data_urls=preserve_data_urls,
                depth=depth + 1,
                max_depth=max_depth,
                data_url_budget=data_url_budget,
                text_budget=text_budget,
            )
            for item in value[:4_096]
        ]
    if isinstance(value, Mapping):
        projected: dict[str, Any] = {}
        for raw_key, item in list(value.items())[:4_096]:
            if is_sensitive_field_name(raw_key):
                continue
            key = public_text(raw_key, max_chars=256, single_line=True)
            if not key:
                continue
            projected[key] = _public_json(
                item,
                preserve_data_urls=preserve_data_urls,
                depth=depth + 1,
                max_depth=max_depth,
                data_url_budget=data_url_budget,
                text_budget=text_budget,
            )
        return projected
    return public_text(value, max_chars=4_096)


def _public_diff_body(value: Any) -> str | None:
    """Retain complete file-change data with the existing secret redaction."""
    return redact_secrets(value) if isinstance(value, str) else None


def _public_diff(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, Mapping):
        return None
    projected: dict[str, Any] = {}
    diff_format = value.get("format")
    if isinstance(diff_format, str) and diff_format in {"structured", "raw"}:
        projected["format"] = diff_format
    for key in ("plus", "minus", "additions", "deletions"):
        count = _nonnegative_int(value.get(key))
        if count is not None:
            projected[key] = count
    raw_stats = value.get("stats")
    if isinstance(raw_stats, Mapping):
        stats = {key: count for key in ("files_count", "additions", "deletions")
                 if (count := _nonnegative_int(raw_stats.get(key))) is not None}
        if stats:
            projected["stats"] = stats
    for key in ("patch", "raw"):
        body = _public_diff_body(value.get(key))
        if body is not None:
            projected[key] = body
    raw_files = value.get("files")
    if isinstance(raw_files, list):
        files: list[dict[str, Any]] = []
        for raw_file in raw_files:
            if not isinstance(raw_file, Mapping):
                continue
            path = public_text(raw_file.get("path"), max_chars=4_096)
            if not path:
                continue
            item: dict[str, Any] = {"path": path}
            for key in ("oldPath", "old_path"):
                old_path = public_text(raw_file.get(key), max_chars=4_096)
                if old_path:
                    item[key] = old_path
            if "oldPath" not in item and "old_path" in item:
                item["oldPath"] = item["old_path"]
            for key in ("plus", "minus", "additions", "deletions", "size_bytes"):
                count = _nonnegative_int(raw_file.get(key))
                if count is not None:
                    item[key] = count
            file_patch = _public_diff_body(raw_file.get("patch"))
            if file_patch is not None:
                item["patch"] = file_patch
            status = public_text(raw_file.get("status"), max_chars=64, single_line=True)
            if status:
                item["status"] = status
            files.append(item)
        if files:
            projected["files"] = files
    return projected or None


_DELEGATION_OPTIONAL_TEXT_FIELDS = (
    ("agent_path", 1_024),
    ("display_name", 1_024),
    ("role", 128),
    ("avatar_seed", 1_024),
    ("model", 256),
    ("provider", 256),
    ("reasoning_effort", 128),
    ("effective_status", 64),
)

_DELEGATION_PRESERVED_FIELDS = (
    "name",
    "agent_path",
    "accepted_at",
    "display_name",
    "role",
    "avatar_seed",
    "completed_at",
    "model",
    "provider",
    "reasoning_effort",
    "effective_status",
)


def _delegation_started_at(item: Mapping[str, Any]) -> int:
    count = _nonnegative_int(item.get("started_at"))
    return 0 if count is None else count


def _project_delegation_item(item: Mapping[str, Any]) -> dict[str, Any]:
    projected: dict[str, Any] = {
        "agent_id": public_text(item.get("agent_id"), max_chars=1_024, single_line=True),
        "name": public_text(item.get("name"), max_chars=1_024, single_line=True),
        "status": public_text(item.get("status"), max_chars=64, single_line=True),
        "started_at": _delegation_started_at(item),
    }
    for key, maximum in _DELEGATION_OPTIONAL_TEXT_FIELDS:
        if key in item:
            projected[key] = public_text(item.get(key), max_chars=maximum, single_line=True)
    if "accepted_at" in item:
        projected["accepted_at"] = _nonnegative_int(item.get("accepted_at"))
    if "completed_at" in item:
        raw_completed = item.get("completed_at")
        projected["completed_at"] = None if raw_completed is None else _nonnegative_int(raw_completed)
    return projected


def merge_delegation_facts(previous: list[dict[str, Any]], incoming: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """A delayed task-result observation cannot retract an actual child start or terminal outcome."""
    current = {
        str(item.get("agent_id") or ""): dict(item)
        for item in previous
        if isinstance(item, Mapping) and str(item.get("agent_id") or "")
    }
    for item in incoming:
        if not isinstance(item, Mapping):
            continue
        agent_id = str(item.get("agent_id") or "")
        if not agent_id:
            continue
        old = current.get(agent_id)
        updated = dict(item)
        if old is not None:
            old_started = _delegation_started_at(old)
            new_started = _delegation_started_at(updated)
            old_status = str(old.get("status") or "").strip().lower()
            new_status = str(updated.get("status") or "").strip().lower()
            if old_started > 0 and new_started == 0:
                updated["started_at"] = old["started_at"]
                if new_status in {"", "pending"} and old.get("status"):
                    updated["status"] = old["status"]
            if old_status and old_status not in {"pending", "running"} and new_status in {"", "pending", "running"}:
                updated["status"] = old.get("status", "")
                if "completed_at" in old and updated.get("completed_at") is None:
                    updated["completed_at"] = old["completed_at"]
            for key in _DELEGATION_PRESERVED_FIELDS:
                if key in old and (key not in updated or updated[key] in (None, "")):
                    updated[key] = old[key]
        current[agent_id] = updated
    return list(current.values())


def merge_message_delegations(previous: dict[str, Any], incoming: dict[str, Any]) -> None:
    current = {record["id"]: record for record in previous.get("tool_calls", [])}
    current.update({block["record"]["id"]: block["record"] for block in previous.get("blocks", []) if block.get("type") == "tool_call"})
    records = [*incoming.get("tool_calls", []), *(block["record"] for block in incoming.get("blocks", []) if block.get("type") == "tool_call")]
    for record in records:
        old = current.get(record["id"])
        if old is not None and old.get("delegations"):
            record["delegations"] = merge_delegation_facts(old["delegations"], record.get("delegations", []))


def _sanitize_mcp_app_resource_uri(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    text = public_text(value, max_chars=2_048, single_line=True)
    return text or None


def _sanitize_mcp_app_ui(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, Mapping):
        return None
    resource_uri = _sanitize_mcp_app_resource_uri(value.get("resourceUri"))
    if resource_uri is None:
        return None
    sanitized: dict[str, Any] = {"resourceUri": resource_uri}
    mode = value.get("preferredModelDisplayMode")
    if isinstance(mode, str) and mode in {"inline", "fullscreen"}:
        sanitized["preferredModelDisplayMode"] = mode
    return sanitized


def _sanitize_mcp_app(value: Any, *, expected_source: Mapping[str, Any]) -> dict[str, Any] | None:
    if not isinstance(value, Mapping):
        return None
    app_id = public_text(value.get("id"), max_chars=256, single_line=True)
    server = public_text(value.get("server"), max_chars=256, single_line=True)
    tool = public_text(value.get("tool"), max_chars=256, single_line=True)
    resource_uri = _sanitize_mcp_app_resource_uri(value.get("resourceUri"))
    if not app_id or not server or not tool or resource_uri is None:
        return None
    if server != expected_source.get("server") or tool != expected_source.get("tool"):
        return None
    mode = value.get("displayMode")
    title = public_text(value.get("title"), max_chars=512, single_line=True) or tool
    return {
        "id": app_id,
        "server": server,
        "tool": tool,
        "resourceUri": resource_uri,
        "displayMode": mode if isinstance(mode, str) and mode in {"inline", "fullscreen"} else "inline",
        "title": title,
        "readOnly": bool(value.get("readOnly", False)),
    }


def project_public_tool_call(value: Any) -> dict[str, Any]:
    source = value if isinstance(value, Mapping) else {}
    if source.get("private_model_only") is True or source.get("privateModelOnly") is True:
        return {}
    projected: dict[str, Any] = {}
    for key, maximum in (
        ("id", 1_024),
        ("name", 512),
        ("namespace", 512),
        ("status", 64),
        ("transition", 128),
        ("waitingOn", 2_048),
        ("blockingReason", 12_000),
        ("summary", 50_000),
        ("artifactId", 2_048),
        ("artifactKind", 64),
        ("artifactMediaType", 128),
        ("sourceUrl", 4_096),
        ("extractionStatus", 128),
        ("contentPreview", 60_000),
        ("evidenceType", 128),
        ("displaySummary", 12_000),
        ("resultKind", 128),
        ("activityKind", 128),
        ("visibility", 32),
        ("limitation", 12_000),
        ("provider", 256),
        ("providerErrorType", 256),
        ("errorKind", 256),
        ("userSummary", 12_000),
        ("developerDetail", 12_000),
        ("projection", 256),
        ("displayHint", 2_048),
        ("inputSummary", 12_000),
        ("groupId", 1_024),
        ("stepId", 1_024),
        ("taskId", 1_024),
        ("turnId", 1_024),
        ("iterationId", 1_024),
        ("phase", 128),
        ("outputPreview", 60_000),
        ("stdoutPreview", 60_000),
        ("stderrPreview", 60_000),
        ("recipientId", 1_024),
        ("processId", 1_024),
        ("commandId", 1_024),
        ("commandSource", 64),
    ):
        raw = source.get(key)
        if raw is None:
            snake_key = "".join(("_" + char.lower()) if char.isupper() else char for char in key)
            raw = source.get(snake_key)
        text = public_text(raw, max_chars=maximum, single_line=maximum <= 2_048)
        if text or (key in {"stdoutPreview", "stderrPreview"} and raw is not None):
            projected[key] = text
    arguments = source.get("args")
    command_presentation = source.get("commandPresentation", source.get("command_presentation"))
    if isinstance(command_presentation, Mapping):
        projected["commandPresentation"] = _public_json(command_presentation)
    if source.get("exitCode", source.get("exit_code")) is not None:
        projected["exitCode"] = source.get("exitCode", source.get("exit_code"))
    if source.get("recipientIds", source.get("recipient_ids")) is not None:
        projected["recipientIds"] = list(source.get("recipientIds", source.get("recipient_ids")))
    if projected.get("name") == "wait_agent" and isinstance(source.get("senderThreadId"), str):
        projected["senderThreadId"] = public_text(source["senderThreadId"], max_chars=256, single_line=True)
    if source.get("senderThreadId") and projected.get("name") in SOURCE_V1_COORDINATION_TOOLS:
        for key in ("senderThreadId", "agentModel", "reasoningEffort"):
            if isinstance(source.get(key), str):
                projected[key] = public_text(source[key], max_chars=256, single_line=True)
        if source.get("name") == "send_input" and isinstance(source.get("agentsStates"), Mapping):
            states = {}
            for receiver in projected.get("recipientIds", ()):
                if not isinstance(receiver, str):
                    continue
                state = source["agentsStates"].get(receiver)
                if isinstance(state, Mapping) and state.get("status") in (
                    "running", "pendingInit", "interrupted", "completed", "errored", "shutdown",
                ):
                    states[receiver] = {
                        "status": state["status"],
                        "message": public_text(state["message"], max_chars=50_000)
                        if isinstance(state.get("message"), str) else None,
                    }
            projected["agentsStates"] = states
    command_actions = source.get("commandActions", source.get("command_actions"))
    if isinstance(command_actions, list):
        projected["commandActions"] = [
            {key: public_text(value, max_chars=12_000 if key in {"command", "query"} else 4_096)
             for key, value in action.items() if key in {"type", "command", "name", "path", "query"}}
            for action in command_actions
        ]
    raw_interactions = source.get("terminalInteractions", source.get("terminal_interactions"))
    if isinstance(raw_interactions, list):
        interactions: list[dict[str, Any]] = []
        for entry in raw_interactions[:256]:
            if not isinstance(entry, Mapping):
                continue
            stdin_val = entry.get("stdin")
            if not isinstance(stdin_val, str) or not stdin_val:
                continue
            item: dict[str, Any] = {"stdin": public_text(stdin_val, max_chars=12_000)}
            pid = public_text(entry.get("processId", entry.get("process_id")), max_chars=1_024, single_line=True)
            if pid:
                item["processId"] = pid
                item["process_id"] = pid
            ts = _nonnegative_int(entry.get("timestamp"))
            if ts is not None:
                item["timestamp"] = ts
            interactions.append(item)
        if interactions:
            projected["terminalInteractions"] = interactions
    if isinstance(source.get("delegations"), list):
        projected["delegations"] = [
            _project_delegation_item(item)
            for item in source["delegations"]
            if isinstance(item, Mapping)
        ]
    if not isinstance(arguments, Mapping):
        arguments = source.get("arguments")
    projected["args"] = _public_json(arguments if isinstance(arguments, Mapping) else {})
    dynamic_tool = source.get("dynamicTool")
    if isinstance(dynamic_tool, str) and dynamic_tool.strip():
        # Source: thread_history.rs retains the canonical Dynamic payload,
        # including an explicit null namespace and a valid empty content list.
        projected["dynamicTool"] = public_text(dynamic_tool, max_chars=512, single_line=True)
        if source.get("supportedResultFormat") == "structuredContent":
            projected["supportedResultFormat"] = "structuredContent"
        if "dynamicNamespace" in source:
            dynamic_namespace = source["dynamicNamespace"]
            if dynamic_namespace is None:
                projected["dynamicNamespace"] = None
            elif isinstance(dynamic_namespace, str):
                projected["dynamicNamespace"] = public_text(dynamic_namespace, max_chars=512, single_line=True)
        if isinstance(source.get("contentItems"), list):
            projected["contentItems"] = _public_json(source["contentItems"], preserve_data_urls=True)
    for key in ("durationMs", "seq", "startedAt", "finishedAt", "startedAtMs", "completedAtMs", "artifactBytes", "executionStartedAt"):
        raw = source.get(key)
        if raw is None:
            snake_key = "".join(("_" + char.lower()) if char.isupper() else char for char in key)
            raw = source.get(snake_key)
        count = _nonnegative_int(raw)
        if count is not None:
            projected[key] = count
    for key in ("recoverable", "temporaryRemoved", "streamingAnnouncement", "isError", "externalContext"):
        raw = source.get(key)
        if raw is None:
            snake_key = "".join(("_" + char.lower()) if char.isupper() else char for char in key)
            raw = source.get(snake_key)
        if isinstance(raw, bool):
            projected[key] = raw
    web_search = source.get("webSearch", source.get("native_web_search"))
    if isinstance(web_search, Mapping):
        # Source extension results are opaque out-of-band JSON, not a text preview.
        projected["webSearch"] = deepcopy(dict(web_search))
    mcp_source = source.get("mcpSource", source.get("mcp_source"))
    if (isinstance(mcp_source, Mapping) and isinstance(mcp_source.get("server"), str)
            and mcp_source["server"] and isinstance(mcp_source.get("tool"), str)
            and mcp_source["tool"] and isinstance(mcp_source.get("result_meta"), Mapping)):
        # Only these native source keys cross the client-private MCP _meta
        # boundary. Preserve absent, invalid, null and valid-empty payloads.
        projected["mcpSource"] = {
            "server": mcp_source["server"], "tool": mcp_source["tool"],
            "result_meta": {key: deepcopy(mcp_source["result_meta"][key]) for key in
                ("openai/resourceActivities", "openai/toolSource", "codex/toolSurface", "browser_use") if key in mcp_source["result_meta"]},
        }
        if isinstance(mcp_source.get("plugin_id"), str):
            projected["mcpSource"]["plugin_id"] = mcp_source["plugin_id"]
    mcp_result = source.get("mcpResult", source.get("mcp_result"))
    if "mcpSource" in projected and isinstance(mcp_result, Mapping):
        # The accepted producer has removed client-private result metadata.
        # Preserve the public JSON body independently of display/log budgets.
        projected["mcpResult"] = deepcopy(mcp_result)
    if "mcpSource" in projected:
        app_uri = _sanitize_mcp_app_resource_uri(
            source.get("mcpAppResourceUri", source.get("mcp_app_resource_uri"))
        )
        if app_uri is not None:
            projected["mcpAppResourceUri"] = app_uri
        app_ui = _sanitize_mcp_app_ui(source.get("mcpAppUi", source.get("mcp_app_ui")))
        if app_ui is not None:
            projected["mcpAppUi"] = app_ui
        app_receipt = _sanitize_mcp_app(
            source.get("mcpApp", source.get("mcp_app")),
            expected_source=projected["mcpSource"],
        )
        if app_receipt is not None:
            projected["mcpApp"] = app_receipt
    cleanup_receipt = source.get("cleanupReceipt", source.get("cleanup_receipt"))
    call_source = source.get("callSource", source.get("call_source"))
    if isinstance(call_source, Mapping) and call_source.get("kind") in {"code_mode", "extension"}:
        projected["callSource"] = {key: public_text(call_source.get(key), max_chars=1024, single_line=True) for key in ("kind", "cell_id", "parent_call_id", "runtime_call_id")}
    if isinstance(cleanup_receipt, Mapping):
        projected["cleanupReceipt"] = _public_json(cleanup_receipt)
    for source_key, target_key in (
        ("supersededToolCallIds", "supersededToolCallIds"),
        ("superseded_tool_call_ids", "supersededToolCallIds"),
        ("removedFilePaths", "removedFilePaths"),
        ("removed_file_paths", "removedFilePaths"),
    ):
        values = public_string_list(
            source.get(source_key), maximum=2_048, item_max_chars=4_096
        )
        if values:
            projected[target_key] = values
    error_info = source.get("errorInfo", source.get("error_info"))
    if isinstance(error_info, Mapping):
        projected["errorInfo"] = _public_json(error_info)
    diff = _public_diff(source.get("diff"))
    if diff:
        projected["diff"] = diff
    raw_files = source.get("outputFiles", source.get("output_files"))
    if isinstance(raw_files, list):
        files: list[dict[str, Any]] = []
        for raw_file in raw_files[:2_048]:
            if not isinstance(raw_file, Mapping):
                continue
            path = public_text(raw_file.get("path"), max_chars=4_096)
            if not path:
                continue
            item: dict[str, Any] = {"path": path, "size": _nonnegative_int(raw_file.get("size")) or 0}
            for source_key, target_key in (("name", "name"), ("mimeType", "mimeType"), ("mime_type", "mimeType")):
                text = public_text(raw_file.get(source_key), max_chars=512, single_line=True)
                if text:
                    item[target_key] = text
            if raw_file.get("purpose") == "output":
                item["purpose"] = "output"
            image = raw_file.get("isImage", raw_file.get("is_image"))
            if isinstance(image, bool):
                item["isImage"] = image
            files.append(item)
        if files:
            projected["outputFiles"] = files
    # Older transcripts recorded goal controls as ordinary activity. Reapply
    # the tool owner's projection at read time without rewriting raw history.
    from backend.tools.goal_tools import GoalTool

    if projected.get("name") in GoalTool.names and projected.get("namespace", "") in {"", "functions"}:
        projected["visibility"] = (GoalTool.projection_failure_visibility
            if projected.get("status") in {"failed", "blocked", "partial", "timeout", "cancelled", "error"}
            else GoalTool.projection_visibility)
    return projected


def _project_block(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, Mapping):
        return None
    block_type = public_text(value.get("type"), max_chars=64, single_line=True)
    if block_type == "realtime":
        return {"type": "realtime", "item": _public_json(value["item"])}
    if block_type == "user_input":
        user_message_id = public_text(value["userMessageId"], max_chars=1_024, single_line=True)
        return {"type": "user_input", "userMessageId": user_message_id}
    if block_type == "guardian_assessment":
        review = value["review"]
        return {"type": block_type, "review": _public_json({key: review[key] for key in (
            "id", "target_item_id", "turn_id", "started_at_ms", "completed_at_ms", "status", "action",
            "risk_level", "user_authorization", "rationale", "decision_source", "review_reason") if key in review})}
    if block_type == "guardian_warning":
        return _public_json({key: value[key] for key in ("type", "message", "turnId", "interruption") if key in value})
    if block_type == "tool_call":
        record = project_public_tool_call(value.get("record"))
        return {"type": "tool_call", "record": record} if record.get("id") and record.get("name") else None
    if block_type == "text":
        block: dict[str, Any] = {
            "type": "text",
            "content": public_text(value.get("content"), max_chars=4_194_304),
        }
        for source_key, target_key, maximum in (
            ("itemId", "itemId", 1_024),
            ("item_id", "itemId", 1_024),
            ("source", "source", 128),
            ("status", "status", 64),
            ("finishReason", "finishReason", 128),
            ("finish_reason", "finishReason", 128),
        ):
            text = public_text(value.get(source_key), max_chars=maximum, single_line=True)
            if text:
                block[target_key] = text
        streaming = value.get("isStreaming", value.get("is_streaming"))
        if isinstance(streaming, bool):
            block["isStreaming"] = streaming
        for key in ("startedAtMs", "completedAtMs"):
            if key in value:
                block[key] = _nonnegative_int(value[key])
        provider_raw = value.get("providerRaw", value.get("provider_raw"))
        safe_provider_raw = provider_raw_for_projection(
            dict(provider_raw) if isinstance(provider_raw, Mapping) else None
        )
        if safe_provider_raw:
            block["providerRaw"] = safe_provider_raw
        if value.get("delivery") == "async":
            block["delivery"] = "async"
            if isinstance(value.get("questions"), list):
                block["questions"] = _public_json(value["questions"])
        return block
    if block_type == "plan":
        raw_content = value.get("content") if value.get("content") is not None else value.get("text")
        block = {
            "type": "plan",
            "content": public_text(raw_content, max_chars=4_194_304),
        }
        for source_key, target_key, maximum in (
            ("itemId", "itemId", 1_024),
            ("item_id", "itemId", 1_024),
            ("id", "itemId", 1_024),
            ("status", "status", 64),
        ):
            text = public_text(value.get(source_key), max_chars=maximum, single_line=True)
            if text and target_key not in block:
                block[target_key] = text
        return block
    if block_type == "thread_item":
        raw_item = value.get("item")
        if not isinstance(raw_item, Mapping):
            return None
        item_type = public_text(raw_item.get("type"), max_chars=64, single_line=True)
        item_id = public_text(raw_item.get("id"), max_chars=1_024, single_line=True)
        if not item_id:
            return None
        if item_type == "sleep":
            duration = _nonnegative_int(raw_item.get("durationMs"))
            if duration is None or not 1 <= duration <= 43_200_000:
                return None
            return {"type": "thread_item", "item": {
                "id": item_id, "type": "sleep", "durationMs": duration,
                "startedAtMs": _nonnegative_int(raw_item.get("startedAtMs")),
                "completedAtMs": _nonnegative_int(raw_item.get("completedAtMs")),
            }}
        if item_type == "reasoning":
            parts: dict[str, list[str]] = {}
            for field in ("summary", "content"):
                raw_parts = raw_item.get(field, [])
                if not isinstance(raw_parts, list) or not all(isinstance(part, str) for part in raw_parts):
                    return None
                # Empty entries retain the canonical part indices.
                parts[field] = [public_text(part, max_chars=262_144) for part in raw_parts]
            return {
                "type": "thread_item",
                "item": {"id": item_id, "type": "reasoning", **parts},
            }
        if item_type == "hookPrompt":
            frags: list[dict[str, str]] = []
            for frag in (raw_item.get("fragments") if isinstance(raw_item.get("fragments"), list) else ()):
                if isinstance(frag, Mapping):
                    frags.append({
                        "text": public_text(frag.get("text"), max_chars=262_144),
                        "hookRunId": public_text(frag.get("hookRunId"), max_chars=256, single_line=True),
                    })
            return {"type": "thread_item", "item": {"id": item_id, "type": "hookPrompt", "fragments": frags}}
        if item_type == "functionCallOutput":
            raw_out = raw_item.get("output")
            safe_out: Any = (
                public_text(raw_out, max_chars=262_144)
                if isinstance(raw_out, str)
                else _public_json(raw_out) if isinstance(raw_out, list) else public_text(raw_out, max_chars=262_144)
            )
            ns_val = raw_item.get("namespace")
            safe_ns = public_text(ns_val, max_chars=256, single_line=True) if isinstance(ns_val, str) and ns_val.strip() else None
            return {
                "type": "thread_item",
                "item": {
                    "id": item_id,
                    "type": "functionCallOutput",
                    "name": public_text(raw_item.get("name"), max_chars=256, single_line=True),
                    "namespace": safe_ns,
                    "output": safe_out,
                },
            }
        if item_type == "subAgentActivity":
            model_val = raw_item.get("model")
            effort_val = raw_item.get("reasoningEffort")
            return {
                "type": "thread_item",
                "item": {
                    "id": item_id,
                    "type": "subAgentActivity",
                    **{key: _nonnegative_int(raw_item.get(key)) for key in ("startedAtMs", "completedAtMs") if key in raw_item},
                    "kind": public_text(raw_item.get("kind"), max_chars=64, single_line=True) or "started",
                    "agentThreadId": public_text(raw_item.get("agentThreadId"), max_chars=256, single_line=True),
                    "agentPath": public_text(raw_item.get("agentPath"), max_chars=1_024, single_line=True),
                    "model": public_text(model_val, max_chars=256, single_line=True) if isinstance(model_val, str) and model_val.strip() else None,
                    "reasoningEffort": public_text(effort_val, max_chars=64, single_line=True) if isinstance(effort_val, str) and effort_val.strip() else None,
                },
            }
        if item_type in {"enteredReviewMode", "exitedReviewMode"}:
            return {
                "type": "thread_item",
                "item": {
                    "id": item_id,
                    "type": item_type,
                    "review": public_text(raw_item.get("review"), max_chars=262_144),
                },
            }
        return None
    if block_type == "thinking":
        visibility = public_text(value.get("visibility"), max_chars=64, single_line=True).lower()
        source = public_text(value.get("source"), max_chars=128, single_line=True).lower()
        reasoning_type = public_text(
            value.get("provider_reasoning_type", value.get("providerReasoningType")),
            max_chars=128,
            single_line=True,
        ).lower()
        if visibility in {"hidden", "internal", "redacted", "debug"} or bool(
            value.get("is_raw_provider_reasoning", value.get("isRawProviderReasoning"))
        ):
            return None
        if reasoning_type in {
            "reasoning_text",
            "reasoning_content",
            "raw_reasoning",
            "raw_provider_reasoning",
            "thinking",
            "thinking_delta",
        }:
            return None
        if source in {"provider", "reasoning"} and reasoning_type != "reasoning_summary_text":
            return None
        content = public_text(value.get("content"), max_chars=262_144)
        if not content:
            return None
        block = {"type": "thinking", "content": content}
        for key, maximum in (("source", 128), ("visibility", 64), ("phase", 128), ("item_id", 1_024), ("lifecycle", 64)):
            text = public_text(value.get(key), max_chars=maximum, single_line=True)
            if text:
                block[key] = text
        if reasoning_type:
            block["provider_reasoning_type"] = reasoning_type
        content_index = _nonnegative_int(value.get("content_index"))
        if content_index is not None:
            block["content_index"] = content_index
        return block
    if block_type in {"process", "progress"}:
        allowed = {
            "process": (
                "id", "itemKind", "content", "title", "summary", "source", "status", "role",
                "visibility", "loopId", "iterationId", "parentId", "groupId", "stepId", "skillName",
                "triggerMode", "sourceLevel", "reason",
            ),
            "progress": (
                "id", "stage", "phase", "status", "message", "label", "summary", "visibility",
                "detail", "toolCallId", "toolName", "groupId", "stepId", "iterationId",
                "providerState", "retryAttempt", "maxRetries", "retryAfterMs", "errorMessage", "operationId",
                "statusCode", "providerErrorCode",
                "subagentId", "subagentName", "subagentIdentity", "subagentStatus",
            ),
        }[block_type]
        block = {"type": block_type}
        for key in allowed:
            raw = value.get(key)
            if raw is None:
                snake_key = "".join(("_" + char.lower()) if char.isupper() else char for char in key)
                raw = value.get(snake_key)
            if key in {"retryAttempt", "maxRetries", "retryAfterMs"}:
                count = _nonnegative_int(raw)
                if count is not None:
                    block[key] = count
                continue
            if key == "statusCode":
                status_code = _nonnegative_int(raw)
                if status_code is not None and 100 <= status_code <= 599:
                    block[key] = status_code
                continue
            text = public_text(raw, max_chars=50_000 if key in {"content", "message", "detail", "summary"} else 2_048)
            if text:
                block[key] = text
        if block_type == "process" and block.get("itemKind") == "context_compaction":
            block["content"] = ""
        for key in ("timestamp", "startedAt", "finishedAt", "seq", "order", "tokenEstimate", "count"):
            raw = value.get(key)
            if raw is None:
                snake_key = "".join(("_" + char.lower()) if char.isupper() else char for char in key)
                raw = value.get(snake_key)
            count = _nonnegative_int(raw)
            if count is not None:
                block[key] = count
        for key in ("defaultCollapsed", "ephemeral"):
            raw = value.get(key)
            if raw is None:
                snake_key = "".join(("_" + char.lower()) if char.isupper() else char for char in key)
                raw = value.get(snake_key)
            if isinstance(raw, bool):
                block[key] = raw
        tool_ids = value.get("toolCallIds", value.get("tool_call_ids"))
        if isinstance(tool_ids, (list, tuple)):
            block["toolCallIds"] = public_string_list(
                tool_ids, maximum=2_048, item_max_chars=4_096
            )
        return block
    return None


def _project_context_snapshot(value: Any) -> dict[str, Any]:
    source = value if isinstance(value, Mapping) else {}
    projected: dict[str, Any] = {}
    ledger = source.get("context_ledger")
    if isinstance(ledger, Mapping):
        safe_ledger: dict[str, Any] = {}
        for key in (
            "schema_version",
            "estimated_tokens",
            "actual_tokens",
            "compaction_count",
            "native_attachment_tokens",
            "native_attachment_count",
        ):
            count = _nonnegative_int(ledger.get(key))
            if count is not None:
                safe_ledger[key] = count
        entries: list[dict[str, Any]] = []
        raw_entries = ledger.get("entries")
        if isinstance(raw_entries, list):
            for raw_entry in raw_entries[:128]:
                if not isinstance(raw_entry, Mapping):
                    continue
                entry: dict[str, Any] = {}
                for key in ("category", "label"):
                    text = public_text(raw_entry.get(key), max_chars=512, single_line=True)
                    if text:
                        entry[key] = text
                for key in ("estimated_tokens", "item_count", "source_count"):
                    count = _nonnegative_int(raw_entry.get(key))
                    if count is not None:
                        entry[key] = count
                sources = public_string_list(
                    raw_entry.get("sources"), maximum=256, item_max_chars=4_096
                )
                if sources:
                    entry["sources"] = sources
                if entry:
                    entries.append(entry)
        safe_ledger["entries"] = entries
        projected["context_ledger"] = safe_ledger

    sampling = source.get("context_sampling_usage")
    if isinstance(sampling, Mapping):
        used = _nonnegative_int(sampling.get("used"))
        limit = _nonnegative_int(sampling.get("limit"))
        provider = public_text(sampling.get("provider"), max_chars=256, single_line=True)
        model = public_text(sampling.get("model"), max_chars=512, single_line=True)
        if used is not None and limit and provider and model:
            projected["context_sampling_usage"] = {"used": used, "limit": limit, "provider": provider, "model": model}

    ui_state = source.get("ui_agent_state")
    if isinstance(ui_state, Mapping):
        safe_state: dict[str, Any] = {
            "plan": None,
            "todos": [],
            "subagents": [],
            "agentProgress": [],
        }
        plan = ui_state.get("plan")
        if isinstance(plan, Mapping):
            safe_plan: dict[str, Any] = {}
            for source_key, target_key in (("threadId", "threadId"), ("turnId", "turnId"), ("explanation", "explanation")):
                text = public_text(plan.get(source_key), max_chars=12_000 if source_key == "explanation" else 2_048)
                if text:
                    safe_plan[target_key] = text
            raw_steps = plan.get("plan")
            if isinstance(raw_steps, list):
                safe_plan["plan"] = [
                    {
                        "step": public_text(step.get("step"), max_chars=12_000),
                        "status": public_text(step.get("status"), max_chars=64, single_line=True) or "pending",
                    }
                    for step in raw_steps[:256]
                    if isinstance(step, Mapping) and str(step.get("step") or "").strip()
                ]
            safe_state["plan"] = safe_plan
        raw_todos = ui_state.get("todos")
        if isinstance(raw_todos, list):
            for todo in raw_todos[:512]:
                if not isinstance(todo, Mapping):
                    continue
                todo_id = public_text(todo.get("id"), max_chars=2_048, single_line=True)
                content = public_text(todo.get("content"), max_chars=12_000)
                if not todo_id or not content:
                    continue
                safe_state["todos"].append(
                    {
                        "id": todo_id,
                        "content": content,
                        "activeForm": public_text(todo.get("activeForm", content), max_chars=12_000),
                        "status": public_text(todo.get("status"), max_chars=64, single_line=True) or "pending",
                    }
                )
        raw_subagents = ui_state.get("subagents")
        if isinstance(raw_subagents, list):
            # Task membership is durable state, not a collapsed-list preview.
            # Bound optional inline results with the existing text budget;
            # omitted bodies remain available through subagent.status.
            result_budget = _MAX_PUBLIC_JSON_TEXT_CHARS
            for row in raw_subagents:
                if not isinstance(row, Mapping):
                    continue
                inline_row = dict(row)
                result_content = inline_row.get("resultContent")
                if isinstance(result_content, str):
                    if len(result_content) > result_budget:
                        inline_row.pop("resultContent")
                        inline_row["resultAvailable"] = True
                    else:
                        result_budget -= len(result_content)
                safe_row = _public_json(inline_row)
                if isinstance(safe_row, dict) and safe_row.get("id"):
                    safe_state["subagents"].append(safe_row)
        raw_progress = ui_state.get("agentProgress")
        if isinstance(raw_progress, list):
            for row in raw_progress[-80:]:
                block = _project_block({"type": "progress", **dict(row)}) if isinstance(row, Mapping) else None
                if block:
                    # ui_agent_state.agentProgress already supplies the record
                    # kind through its container. Keep the persisted/public
                    # shape stable instead of injecting a transcript block tag.
                    block.pop("type", None)
                    safe_state["agentProgress"].append(block)
        projected["ui_agent_state"] = safe_state
    approved_review_ids: set[str] = set()
    existing_approved = source.get("guardian_approved_review_ids")
    if isinstance(existing_approved, list):
        for raw_id in existing_approved:
            review_id = public_text(raw_id, max_chars=256, single_line=True)
            if review_id:
                approved_review_ids.add(review_id)
    guardian_evidence = source.get("guardian_evidence")
    if isinstance(guardian_evidence, Mapping):
        ledger = guardian_evidence.get("review_ledger")
        if isinstance(ledger, Mapping):
            for entry in ledger.values():
                if not isinstance(entry, Mapping) or entry.get("manually_approved") is not True:
                    continue
                review_id = public_text(entry.get("review_id"), max_chars=256, single_line=True)
                if review_id:
                    approved_review_ids.add(review_id)
    if approved_review_ids:
        projected["guardian_approved_review_ids"] = sorted(approved_review_ids)[:512]
    return projected


def _with_tool_artifact_ownership(message: Mapping[str, Any]) -> Mapping[str, Any]:
    artifacts = message.get("artifacts", [])
    if not isinstance(artifacts, list) or not any(isinstance(artifact, Mapping) and not artifact.get("source") for artifact in artifacts):
        return message
    blocks = message.get("blocks")
    records = [block["record"] for block in blocks if isinstance(block, Mapping) and block.get("type") == "tool_call" and isinstance(block.get("record"), Mapping)] if isinstance(blocks, list) else []
    calls = message.get("tool_calls")
    if isinstance(calls, list):
        records.extend(record for record in calls if isinstance(record, Mapping))
    owners = {record.get("artifactId", record.get("artifact_id")): record for record in records
              if record.get("artifactId", record.get("artifact_id")) and record.get("id") and record.get("name")}
    projected = []
    for artifact in artifacts:
        owner = owners.get(artifact.get("artifactId", artifact.get("artifact_id"))) if isinstance(artifact, Mapping) else None
        if owner and not artifact.get("source"):
            artifact = {**artifact, "source": "image_generation" if owner.get("resultKind", owner.get("result_kind")) == "image_generation" else "tool",
                        "toolCallId": owner["id"], "operation": owner["name"]}
            if owner.get("callSource", owner.get("call_source")):
                artifact["callSource"] = owner.get("callSource", owner.get("call_source"))
        projected.append(artifact)
    return {**message, "artifacts": projected}


_INLINE_TURN_DIFF_MAX_CHARS = 65_536


_GIT_QUOTED_TOKEN = re.compile(r'"(?:[^"\\]|\\.)*"')
_GIT_SIMPLE_ESCAPES = {"n": 10, "t": 9, "r": 13, "a": 7, "b": 8, "f": 12, "v": 11, '"': 34, "\\": 92}


def _unquote_git_path(token: str) -> str:
    """Decode a Git-quoted header name; an unquoted name keeps only the path."""
    text = token.strip()
    if len(text) < 2 or not (text.startswith('"') and text.endswith('"')):
        return token.split("\t", 1)[0]
    inner = text[1:-1]
    out = bytearray()
    index = 0
    while index < len(inner):
        char = inner[index]
        if char != "\\":
            out.extend(char.encode("utf-8"))
            index += 1
            continue
        octal = re.match(r"[0-7]{1,3}", inner[index + 1:index + 4])
        if octal:
            out.append(int(octal.group(0), 8))
            index += 1 + len(octal.group(0))
            continue
        following = inner[index + 1] if index + 1 < len(inner) else ""
        out.append(_GIT_SIMPLE_ESCAPES.get(following, ord(following) if following else 92))
        index += 2
    return out.decode("utf-8", "replace")


def _strip_crlf_line_ending(line: str) -> str:
    """Strip one trailing physical CR from CRLF diff lines without trimming path whitespace."""
    return line[:-1] if line.endswith("\r") else line


def _split_diff_git_header(line: str) -> tuple[str, str] | None:
    """Read `diff --git a/old b/new` with either side possibly Git-quoted."""
    rest = _strip_crlf_line_ending(line)[len("diff --git "):]
    if rest.startswith('"'):
        match = _GIT_QUOTED_TOKEN.match(rest)
        if match is None:
            return None
        first, remainder = match.group(0), rest[match.end():].lstrip(" ")
    else:
        at = rest.find(' "b/')
        if at < 0:
            at = rest.rfind(" b/")
        if at < 0:
            return None
        first, remainder = rest[:at], rest[at + 1:]
    if remainder.startswith('"'):
        match = _GIT_QUOTED_TOKEN.match(remainder)
        if match is None:
            return None
        second = match.group(0)
    else:
        second = remainder
    old_path = _unquote_git_path(first)
    new_path = _unquote_git_path(second)
    if not old_path.startswith("a/") or not new_path.startswith("b/"):
        return None
    return old_path[2:], new_path[2:]


def turn_diff_file_summaries(diff: str) -> list[dict[str, Any]]:
    """Read file headers and hunk counts without retaining a second patch body."""
    files: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    in_hunk = False
    for line in diff.split("\n"):
        raw_line = _strip_crlf_line_ending(line)
        if raw_line.startswith("diff --git "):
            header = _split_diff_git_header(raw_line)
            current = None if header is None else {"path": header[1], "old_path": header[0], "additions": 0, "deletions": 0}
            if current is not None:
                files.append(current)
            in_hunk = False
        elif current is not None:
            if not in_hunk and (raw_line == "--- /dev/null" or raw_line.startswith("--- /dev/null\t")):
                current["old_path"] = None
            elif not in_hunk and raw_line.startswith(("--- a/", '--- "a/')):
                current["old_path"] = _unquote_git_path(raw_line[4:])[2:]
            elif not in_hunk and raw_line.startswith(("+++ b/", '+++ "b/')):
                current["path"] = _unquote_git_path(raw_line[4:])[2:]
            elif not in_hunk and raw_line.startswith("rename from "):
                current["old_path"] = _unquote_git_path(raw_line[12:])
            elif not in_hunk and raw_line.startswith("rename to "):
                current["path"] = _unquote_git_path(raw_line[10:])
            elif not in_hunk and raw_line.startswith(("Binary files ", "GIT binary patch")):
                current["is_binary"] = True
            elif raw_line.startswith("@@ "):
                in_hunk = True
            elif in_hunk and raw_line.startswith("+"):
                current["additions"] += 1
            elif in_hunk and raw_line.startswith("-"):
                current["deletions"] += 1
    for file in files:
        if file.get("old_path") is None or file["old_path"] == file["path"]:
            file.pop("old_path", None)
    return files


def build_structured_turn_error(
    message: str,
    *,
    error_type: str = "",
    provider_error_type: str = "",
    error_code: str = "",
    provider_error_code: str = "",
    status_code: int | None = None,
    request_id: str = "",
    cf_ray: str = "",
    additional_details: str | None = None,
    turn_kind: str = "",
    codex_error_info: Any = None,
) -> dict[str, Any]:
    """Build a Codex v2 ``TurnError`` dict (`{message, codexErrorInfo, additionalDetails}`)."""
    from backend.app_server.protocol import classify_codex_error_info

    clean_message = public_text(message, max_chars=12_000) or "Turn failed"
    code = str(provider_error_code or error_code or "").strip().lower()
    http_status: int | None = None
    if isinstance(status_code, int) and not isinstance(status_code, bool) and 100 <= status_code <= 599:
        http_status = status_code

    resolved_codex_error_info = classify_codex_error_info(
        clean_message,
        error_type=error_type,
        provider_error_type=provider_error_type,
        error_code=error_code,
        provider_error_code=provider_error_code,
        status_code=http_status,
        turn_kind=turn_kind,
        explicit_codex_error_info=codex_error_info,
    )

    detail_parts: list[str] = []
    if additional_details and str(additional_details).strip():
        detail_parts.append(str(additional_details).strip())
    if code:
        detail_parts.append(f"code={code}")
    if http_status is not None:
        detail_parts.append(f"status={http_status}")
    if str(request_id or "").strip():
        detail_parts.append(f"request_id={str(request_id).strip()}")
    if str(cf_ray or "").strip():
        detail_parts.append(f"cf_ray={str(cf_ray).strip()}")

    turn_error: dict[str, Any] = {
        "message": clean_message,
        "codexErrorInfo": resolved_codex_error_info,
    }
    if detail_parts:
        turn_error["additionalDetails"] = public_text("; ".join(detail_parts), max_chars=4_096)
    return turn_error


def project_guardian_abort_error(terminal: Mapping[str, Any]) -> dict[str, Any] | None:
    """Project the strict Guardian error from the committed query terminal."""
    if terminal.get("status") != "cancelled" or terminal.get("reason") != "guardian_denials":
        return None
    error = terminal.get("error")
    if not isinstance(error, Mapping) or error.get("codex_error_info") != "too_many_denials":
        return None
    message = error.get("message")
    if not isinstance(message, str) or not message.strip():
        return None
    return build_structured_turn_error(message, error_type="too_many_denials")


def read_guardian_abort_error(message: Mapping[str, Any]) -> dict[str, Any] | None:
    """Read a saved strict Guardian error from a terminal transcript row."""
    if message.get("terminal_status") not in ("interrupted", "cancelled"):
        return None
    error = message.get("turn_error")
    if not isinstance(error, Mapping) or error.get("codexErrorInfo") != "tooManyDenials":
        return None
    text = error.get("message")
    if not isinstance(text, str) or not text.strip():
        return None
    return {"message": public_text(text, max_chars=12_000), "codexErrorInfo": "tooManyDenials"}


def project_public_transcript_message(value: Any, *, defer_turn_diff: bool = False) -> dict[str, Any]:
    source = _with_tool_artifact_ownership(value) if isinstance(value, Mapping) else {}
    data_url_budget = [_MAX_PUBLIC_DATA_URL_CHARS]
    public_json_text_budget = [_MAX_PUBLIC_JSON_TEXT_CHARS]
    role = public_text(source.get("role"), max_chars=64, single_line=True)
    if not role:
        role = "system"
    projected: dict[str, Any] = {
        "id": public_text(source.get("id"), max_chars=1_024, single_line=True),
        "role": role,
        "content": (
            _public_json(
                source.get("content"),
                preserve_data_urls=True,
                data_url_budget=data_url_budget,
                text_budget=public_json_text_budget,
            )
            if isinstance(source.get("content"), (list, tuple, Mapping))
            else public_text(source.get("content"), max_chars=4_194_304)
        ),
    }
    timestamp = source.get("timestamp")
    if role == "user" and isinstance(source.get("client_user_message_id"), str):
        projected["client_user_message_id"] = public_text(
            source["client_user_message_id"], max_chars=1_024, single_line=True,
        )
    if role == "user" and isinstance(source.get("display_content"), str):
        projected["display_content"] = public_text(source["display_content"], max_chars=4_194_304)
    if role == "user" and source.get("user_message_format") in {"plain", "markdown"}:
        projected["user_message_format"] = source["user_message_format"]
    if role == "user" and isinstance(source.get("submitted_content"), str):
        projected["submitted_content"] = public_text(source["submitted_content"], max_chars=4_194_304)
    if role == "user" and isinstance(source.get("responsesapi_client_metadata"), Mapping):
        clean_meta: dict[str, str] = {}
        for k, v in list(source["responsesapi_client_metadata"].items())[:64]:
            ck = public_text(k, max_chars=256, single_line=True)
            if ck:
                clean_meta[ck] = public_text(v, max_chars=4_096)
        if clean_meta:
            projected["responsesapi_client_metadata"] = clean_meta
    if isinstance(timestamp, str):
        projected["timestamp"] = public_text(timestamp, max_chars=128, single_line=True)
    else:
        count = _nonnegative_int(timestamp)
        if count is not None:
            projected["timestamp"] = count
    for key, maximum in (
        ("thinking", 262_144),
        ("terminal_status", 64),
        ("termination_reason", 256),
        ("failure_message", 12_000),
        ("steer_target_message_id", 1_024),
        ("async_request_id", 1_024),
        ("turn_id", 1_024),
        ("root_turn_id", 1_024),
        ("api", 256),
        ("wire_api", 256),
        ("provider", 256),
        ("model", 512),
        ("model_id", 512),
        ("stop_reason", 128),
        ("stopReason", 128),
        ("tool_call_id", 1_024),
        ("toolCallId", 1_024),
        ("toolName", 512),
        ("name", 512),
        ("command", 262_144),
        ("output", 262_144),
        ("fullOutputPath", 4_096),
        ("customType", 512),
        ("summary", 262_144),
        ("fromId", 1_024),
    ):
        if key not in source:
            continue
        text = public_text(source[key], max_chars=maximum, single_line=maximum <= 1_024)
        if text:
            projected[key] = text
    for source_key, target_key in (
        ("completed_at", "completed_at"),
        ("completedAt", "completed_at"),
        ("duration_ms", "duration_ms"),
        ("durationMs", "duration_ms"),
        ("queue_position", "queue_position"),
        ("exitCode", "exitCode"),
        ("tokensBefore", "tokensBefore"),
    ):
        if source_key not in source:
            continue
        number = _finite_number(source[source_key])
        if number is not None:
            projected[target_key] = number
    for source_key, target_key in (
        ("failure_recoverable", "failure_recoverable"),
        ("failureRecoverable", "failure_recoverable"),
        ("steered", "steered"),
        ("is_error", "is_error"),
        ("cancelled", "cancelled"),
        ("truncated", "truncated"),
        ("excludeFromContext", "excludeFromContext"),
        ("display", "display"),
        ("isError", "isError"),
    ):
        if isinstance(source.get(source_key), bool):
            projected[target_key] = bool(source.get(source_key))
    usage = project_public_usage(source.get("usage"))
    if usage:
        projected["usage"] = usage
    raw_turn_error = source.get("turn_error")
    if isinstance(raw_turn_error, Mapping):
        projected_error: dict[str, Any] = {}
        err_message = public_text(raw_turn_error.get("message"), max_chars=12_000)
        if err_message:
            projected_error["message"] = err_message
        if raw_turn_error.get("codexErrorInfo") is not None:
            codex_error_info = _public_json(
                raw_turn_error["codexErrorInfo"],
                max_depth=4,
                text_budget=[4_096],
            )
            if codex_error_info is not None:
                projected_error["codexErrorInfo"] = codex_error_info
        if raw_turn_error.get("additionalDetails") is not None:
            raw_details = raw_turn_error["additionalDetails"]
            details = (
                public_text(raw_details, max_chars=4_096)
                if isinstance(raw_details, str)
                else _public_json(raw_details, max_depth=4, text_budget=[4_096])
            )
            if details:
                projected_error["additionalDetails"] = details
        if projected_error:
            projected["turn_error"] = projected_error
    raw_blocks = source.get("blocks")
    if isinstance(raw_blocks, list):
        blocks = []
        for raw_block in raw_blocks:
            block = _project_block(raw_block)
            if block is not None:
                position = _nonnegative_int(raw_block.get("transcriptIndex"))
                if position is not None:
                    block["transcriptIndex"] = position
                blocks.append(block)
        if blocks:
            projected["blocks"] = blocks
    raw_mem_citation = source.get("memory_citation")
    if not isinstance(raw_mem_citation, Mapping) and isinstance(projected.get("blocks"), list):
        for blk in reversed(projected["blocks"]):
            if isinstance(blk, Mapping) and isinstance(blk.get("providerRaw"), Mapping):
                candidate = blk["providerRaw"].get("memory_citation")
                if isinstance(candidate, Mapping):
                    raw_mem_citation = candidate
                    break
    if isinstance(raw_mem_citation, Mapping):
        safe_mem = provider_raw_for_projection({"memory_citation": dict(raw_mem_citation)}).get("memory_citation")
        if safe_mem:
            projected["memory_citation"] = safe_mem
    tool_page = source.get("tool_page")
    if isinstance(tool_page, Mapping):
        page = {key: _nonnegative_int(tool_page.get(key)) for key in ("before", "remaining", "total")}
        if all(value is not None for value in page.values()):
            projected["tool_page"] = page
            if isinstance(tool_page.get("revision"), str):
                projected["tool_page"]["revision"] = tool_page["revision"]
    raw_calls = source.get("tool_calls")
    if isinstance(raw_calls, list):
        calls = [
            project_public_tool_call(raw_call)
            for raw_call in raw_calls
            if isinstance(raw_call, Mapping)
        ]
        calls = [call for call in calls if call.get("id") and call.get("name")]
        if calls:
            projected["tool_calls"] = calls
    for source_key, target_key, preserve_data_urls in (
        ("artifacts", "artifacts", True),
        ("attachments", "attachments", True),
        ("attachmentRefs", "attachmentRefs", True),
        ("skills", "skills", False),
        ("context_refs", "context_refs", False),
        ("contextRefs", "context_refs", False),
        ("quoted_message", "quoted_message", False),
        ("code_review", "code_review", False),
        ("reply_attachments", "reply_attachments", False),
        ("replyAttachments", "reply_attachments", False),
        ("citations", "citations", False),
        ("tool_result_details", "tool_result_details", False),
        ("details", "details", False),
    ):
        if source_key not in source:
            continue
        raw = source[source_key]
        if isinstance(raw, (list, tuple, Mapping)):
            projected[target_key] = _public_json(
                raw,
                preserve_data_urls=preserve_data_urls,
                data_url_budget=data_url_budget,
                text_budget=public_json_text_budget,
            )
    metadata = source.get("metadata")
    if role == "user" and isinstance(source.get("content"), str):
        delegation = parse_codex_delegation(source["content"])
        if delegation is not None and not (isinstance(metadata, Mapping) and metadata.get("source") == "scheduled_task"):
            projected["display_content"] = public_text(delegation.input, max_chars=4_194_304)
            projected.setdefault("metadata", {}).update({
                "source": "codex_delegation",
                "source_thread_id": public_text(delegation.source_thread_id, max_chars=1_024, single_line=True),
            })
    if isinstance(metadata, Mapping) and isinstance(metadata.get("completion_notification"), Mapping):
        projected.setdefault("metadata", {})["completion_notification"] = _public_json(metadata["completion_notification"])
    if isinstance(metadata, Mapping) and str(metadata.get("source") or "") == "scheduled_task":
        safe_metadata: dict[str, Any] = {"source": "scheduled_task"}
        for key in ("scheduled_task_id", "scheduled_run_id", "stopped_reason"):
            text = public_text(metadata.get(key), max_chars=2_048, single_line=True)
            if text:
                safe_metadata[key] = text
        iterations = _nonnegative_int(metadata.get("iterations"))
        if iterations is not None:
            safe_metadata["iterations"] = iterations
        errors = public_string_list(
            metadata.get("errors"), maximum=64, item_max_chars=4_096
        )
        if errors:
            safe_metadata["errors"] = errors
        projected.setdefault("metadata", {}).update(safe_metadata)
    if isinstance(metadata, Mapping) and isinstance(metadata.get("turn_diff"), Mapping):
        source_diff = metadata["turn_diff"]
        turn_diff: dict[str, Any] = {}
        for key in ("thread_id", "turn_id", "conversation_id", "message_id", "task_id", "tool_call_id", "source", "workspace_root"):
            text = public_text(source_diff.get(key), max_chars=4_096, single_line=True)
            if text:
                turn_diff[key] = text
        diff = source_diff.get("diff")
        if isinstance(diff, str) or diff is None:
            # Persistence retains the whole committed patch. Only wire pages
            # defer large bodies; the indexed message remains their read owner.
            text = public_text(diff, max_chars=len(diff)) if isinstance(diff, str) else None
            legacy_truncated = isinstance(diff, str) and len(diff) == 4_194_304 and diff.endswith("...")
            turn_diff["truncated"] = bool(source_diff.get("truncated", legacy_truncated))
            if defer_turn_diff and text and (len(text) > _INLINE_TURN_DIFF_MAX_CHARS or source_diff.get("source") == "workspace_snapshot"):
                turn_diff.update(diff=None, deferred=True, files=turn_diff_file_summaries(text))
            else:
                turn_diff["diff"] = text
        if source_diff.get("deferred") is True:
            turn_diff["deferred"] = True
            turn_diff["files"] = [
                {**{key: public_text(file[key], max_chars=4_096, single_line=True)
                    for key in ("path", "old_path") if isinstance(file.get(key), str)},
                 **{key: number for key in ("additions", "deletions")
                    if (number := _nonnegative_int(file.get(key))) is not None},
                 **({"is_binary": file["is_binary"]} if isinstance(file.get("is_binary"), bool) else {})}
                for file in source_diff.get("files", []) if isinstance(file, Mapping)
            ]
        revision = _nonnegative_int(source_diff.get("revision"))
        if revision is not None:
            turn_diff["revision"] = revision
        projected.setdefault("metadata", {})["turn_diff"] = turn_diff
    return projected


def project_public_transcript(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, (list, tuple)):
        return []
    return [
        project_public_transcript_message(message)
        for message in value
        if isinstance(message, Mapping)
    ]


def project_transcript_page(
    transcript: list[dict[str, Any]], *, limit: int, before_message_id: str = "",
) -> dict[str, Any]:
    end = len(transcript)
    if before_message_id:
        end = next((i for i, message in enumerate(transcript) if message.get("id") == before_message_id), -1)
        if end < 0:
            raise ValueError("The history page anchor no longer exists; reload the conversation.")
    start = max(0, end - limit)
    if start > 0 and transcript[start].get("role") == "assistant" and transcript[start - 1].get("role") == "user":
        start -= 1
    return {
        "transcript": [project_tool_window(message) for message in transcript[start:end]],
        "transcript_page": {
            "before_message_id": str(transcript[start].get("id") or "") if start < end else "",
            "has_more": start > 0,
            "total_messages": len(transcript),
        },
    }


def tool_history_revision(message: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps(message.get("blocks", []), ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def project_tool_items(message: dict[str, Any], *, before: int, limit: int = 40, revision: str = "") -> dict[str, Any]:
    blocks = message.get("blocks", [])
    if message.get("terminal_status", message.get("terminalStatus")) != "completed":
        raise ValueError("The message is being updated; reload its conversation.")
    if not 0 <= before <= len(blocks):
        raise ValueError("The tool history cursor no longer exists; reload its conversation.")
    current_revision = tool_history_revision(message)
    if revision and revision != current_revision:
        raise ValueError("The message changed; reload its conversation before loading earlier steps.")
    positions = [index for index, block in enumerate(blocks)
                 if isinstance(block, Mapping) and block.get("type") == "tool_call" and isinstance(block.get("record"), Mapping)]
    earlier = [index for index in positions if index < before]
    selected = earlier[-limit:]
    return {
        "message_id": message["id"],
        "blocks": [{**projected, "transcriptIndex": index} for index in selected
                   if (projected := _project_block(blocks[index])) is not None],
        "tool_page": {"before": selected[0] if selected else 0,
                      "remaining": len(earlier) - len(selected), "total": len(positions), "revision": current_revision},
    }


def project_tool_window(message: dict[str, Any], *, limit: int = 40) -> dict[str, Any]:
    """Keep the answer/narration and latest completed tool steps on the first page."""
    message = _with_tool_artifact_ownership(message)
    blocks = message.get("blocks", [])
    if not isinstance(blocks, list):
        return project_public_transcript_message(message, defer_turn_diff=True)
    positions = [index for index, block in enumerate(blocks)
                 if isinstance(block, Mapping) and block.get("type") == "tool_call" and isinstance(block.get("record"), Mapping)]
    if (message.get("terminal_status", message.get("terminalStatus")) != "completed"
            or len(positions) <= limit or "tool_page" in message
            or any((blocks[index].get("record") or {}).get("status") in {"running", "pending"} for index in positions)):
        return project_public_transcript_message(message, defer_turn_diff=True)
    first = positions[-limit]
    projected = project_public_transcript_message({key: value for key, value in message.items()
                                                  if key not in {"blocks", "tool_calls", "toolCalls"}}, defer_turn_diff=True)
    projected["blocks"] = [
        {**block, "transcriptIndex": index}
        for index, source in enumerate(blocks)
        if isinstance(source, Mapping) and (source.get("type") != "tool_call" or index >= first)
        and (block := _project_block(source)) is not None
    ]
    projected["tool_page"] = {"before": first, "remaining": len(positions) - limit, "total": len(positions), "revision": tool_history_revision(message)}
    return projected


def project_public_conversation(
    value: Any, *, include_transcript: bool = True, transcript_limit: int | None = None,
    defer_turn_diff: bool = True,
) -> dict[str, Any]:
    # Project only public fields; asdict would first copy the entire private
    # provider history even for a metadata or recent-page response.
    source = ({field.name: getattr(value, field.name) for field in fields(value)}
              if is_dataclass(value) else value.to_dict() if hasattr(value, "to_dict") else value)
    source = source if isinstance(source, Mapping) else {}
    projected: dict[str, Any] = {}
    for key, maximum in (
        ("id", 1_024),
        ("title", 512),
        ("created_at", 128),
        ("updated_at", 128),
        ("conversation_type", 64),
        ("memory_mode", 64),
        ("permission_mode", 64),
        ("agent_mode", 64),
        ("summary", 50_000),
        ("compaction_state", 64),
        ("compaction_summary", 262_144),
        ("archived_at", 128),
        ("pinned_at", 128),
        ("thread_source", 128),
        ("workspace_root", 4_096),
        ("execution_cwd", 4_096),
        ("projectless_output_dir", 4_096),
        ("projectless_browser_root", 4_096),
        ("git_branch", 1_024),
        ("git_sha", 128),
        ("git_origin_url", 4_096),
        ("worktree_path", 4_096),
        ("worktree_repo_root", 4_096),
        ("parent_conversation_id", 1_024),
        ("attached_to_thread_id", 1_024),
        ("fork_id", 1_024),
        ("branch_kind", 128),
        ("merged_into_conversation_id", 1_024),
        ("merged_at", 128),
    ):
        text = public_text(source.get(key), max_chars=maximum, single_line=maximum <= 1_024)
        if text or key in {"summary", "compaction_summary", "archived_at", "workspace_root", "git_branch", "worktree_path"}:
            projected[key] = text
    if projected.get("worktree_path") and not projected.get("worktree_repo_root"):
        try:
            from backend.services.worktree_settings_service import resolve_managed_worktree_repo_root

            derived_repo_root = resolve_managed_worktree_repo_root(
                projected["worktree_path"],
                workspace_root=projected.get("workspace_root", ""),
            )
            if derived_repo_root:
                projected["worktree_repo_root"] = public_text(derived_repo_root, max_chars=4_096, single_line=False)
        except Exception:
            pass
    for key in ("revision", "message_count"):
        count = _nonnegative_int(source.get(key))
        if count is not None:
            projected[key] = count
    projected["project_id"] = public_text(source["project_id"], max_chars=4_096) if source.get("project_id") is not None else None
    projected["resource_references"] = source.get("resource_references", [])
    for key in ("memory_polluted", "archived", "git_isolated", "pinned", "has_unread_turn"):
        if isinstance(source.get(key), bool):
            projected[key] = bool(source.get(key))
    if bool(source.get("ephemeral")):
        projected["ephemeral"] = True
    from backend.conversations.read_state import initial_read_state
    if source.get("id"):
        projected["read_state"] = deepcopy(source.get("read_state") or initial_read_state(
            source["id"], bool(source.get("has_unread_turn"))))
    pollution_sources = public_string_list(
        source.get("memory_pollution_sources"), maximum=256, item_max_chars=4_096
    )
    projected["memory_pollution_sources"] = pollution_sources
    deny_rules = public_string_list(
        source.get("permission_deny_rules"), maximum=512, item_max_chars=4_096
    )
    if deny_rules:
        projected["permission_deny_rules"] = deny_rules
    overrides = source.get("permission_overrides")
    if isinstance(overrides, Mapping):
        projected["permission_overrides"] = {
            public_text(key, max_chars=4_096): public_text(level, max_chars=64, single_line=True)
            for key, level in list(overrides.items())[:512]
            if public_text(key, max_chars=4_096)
        }
    goal = source.get("goal")
    if isinstance(goal, Mapping):
        safe_goal: dict[str, Any] = {}
        for key, maximum in (
            ("id", 1_024),
            ("text", 4_000),
            ("status", 64),
            ("created_at", 128),
            ("updated_at", 128),
            ("source", 256),
        ):
            text = public_text(goal.get(key), max_chars=maximum, single_line=key != "text")
            if text:
                safe_goal[key] = text
        for int_key in ("token_budget", "tokens_used"):
            int_val = _nonnegative_int(goal.get(int_key))
            if int_val is not None:
                safe_goal[int_key] = int_val
        elapsed = _finite_number(goal.get("time_used_seconds"))
        if elapsed is not None and elapsed >= 0 and elapsed <= _MAX_SAFE_INTEGER:
            safe_goal["time_used_seconds"] = int(elapsed) if isinstance(elapsed, int) or elapsed.is_integer() else elapsed
        projected["goal"] = safe_goal
    parent_index = source.get("parent_message_index")
    if parent_index is None:
        projected["parent_message_index"] = None
    else:
        count = _nonnegative_int(parent_index)
        if count is not None:
            projected["parent_message_index"] = count
    if include_transcript:
        if transcript_limit is None:
            transcript = [project_public_transcript_message(message, defer_turn_diff=defer_turn_diff)
                          for message in source.get("transcript", []) if isinstance(message, Mapping)]
            projected["transcript"] = transcript
            projected["message_count"] = len(transcript)
        else:
            projected.update(project_transcript_page(source.get("transcript", []), limit=transcript_limit))
            projected["message_count"] = projected["transcript_page"]["total_messages"]
    projected["context_snapshot"] = _project_context_snapshot(source.get("context_snapshot"))
    return projected


def project_public_conversation_summary(value: Any) -> dict[str, Any]:
    return project_public_conversation(value, include_transcript=False)


project_public_content_block = _project_block


__all__ = [
    "project_public_content_block",
    "project_public_conversation",
    "project_public_conversation_summary",
    "project_public_tool_call",
    "project_public_transcript",
    "project_public_transcript_message",
]
