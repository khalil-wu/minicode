"""Thread-owned Source MCP approvals, keyed by tool identity rather than arguments."""
from __future__ import annotations

from collections.abc import Mapping
from copy import deepcopy
from dataclasses import dataclass, field
import json
import logging
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

MCPApprovalKey = tuple[str, str | None, str | None, str | None, str]

# Codex `core/src/mcp_tool_call.rs` elicitation approval constants.
MCP_TOOL_APPROVAL_QUESTION_ID_PREFIX = "mcp_tool_call_approval"
MCP_TOOL_APPROVAL_ACCEPT = "Approve Once"
MCP_TOOL_APPROVAL_ACCEPT_FOR_SESSION = "Approve this Session"
MCP_TOOL_APPROVAL_ACCEPT_AND_REMEMBER = "Always Approve"
MCP_TOOL_APPROVAL_CANCEL = "Cancel"
MCP_TOOL_APPROVAL_KIND_KEY = "codex_approval_kind"
MCP_TOOL_APPROVAL_KIND_MCP_TOOL_CALL = "mcp_tool_call"
MCP_TOOL_APPROVAL_PERSIST_KEY = "persist"
MCP_TOOL_APPROVAL_PERSIST_SESSION = "session"
MCP_TOOL_APPROVAL_PERSIST_ALWAYS = "always"
MCP_TOOL_APPROVAL_SOURCE_KEY = "source"
MCP_TOOL_APPROVAL_SOURCE_CONNECTOR = "connector"
MCP_TOOL_APPROVAL_CONNECTOR_ID_KEY = "connector_id"
MCP_TOOL_APPROVAL_CONNECTOR_NAME_KEY = "connector_name"
MCP_TOOL_APPROVAL_CONNECTOR_DESCRIPTION_KEY = "connector_description"
MCP_TOOL_LINK_ID_META_KEY = "link_id"
MCP_TOOL_LINK_IS_IMPLICIT_META_KEY = "is_implicit_link"
MCP_TOOL_APPROVAL_TOOL_NAME_KEY = "tool_name"
MCP_TOOL_APPROVAL_TOOL_TITLE_KEY = "tool_title"
MCP_TOOL_APPROVAL_TOOL_DESCRIPTION_KEY = "tool_description"
MCP_TOOL_APPROVAL_TOOL_ANNOTATIONS_KEY = "tool_annotations"
MCP_TOOL_APPROVAL_TOOL_PARAMS_KEY = "tool_params"
MCP_TOOL_APPROVAL_TOOL_PARAMS_DISPLAY_KEY = "tool_params_display"
CANCELLATION_REASON_KEY = "cancellation_reason"
CODEX_APPS_MCP_SERVER_NAME = "codex_apps"


def build_mcp_tool_approval_display_params(
    tool_params: Mapping[str, Any] | None,
) -> list[dict[str, Any]] | None:
    """Build deterministic display parameter entries sorted by parameter name."""
    if not isinstance(tool_params, Mapping):
        return None
    display_params = [
        {
            "name": str(name),
            "value": deepcopy(value),
            "display_name": str(name),
        }
        for name, value in tool_params.items()
    ]
    display_params.sort(key=lambda item: item["name"])
    return display_params


def build_mcp_tool_approval_question(
    *,
    question_id: str,
    server: str,
    tool_name: str,
    connector_name: str | None = None,
    allow_session_remember: bool = False,
    allow_persistent_approval: bool = False,
    message_override: str | None = None,
) -> dict[str, Any]:
    """Build `item/tool/requestUserInput` fallback question when `ToolCallMcpElicitation` is off."""
    target = (
        f"The {connector_name} app"
        if connector_name
        else f"The {server} MCP server"
    )
    question_text = (
        str(message_override).strip()
        if isinstance(message_override, str) and message_override.strip()
        else f"{target} wants to run the tool \"{tool_name}\", which may modify or delete data. Allow this action?"
    )
    options: list[dict[str, str]] = [
        {
            "label": MCP_TOOL_APPROVAL_ACCEPT,
            "description": "Run the tool and continue.",
        },
    ]
    if allow_session_remember:
        options.append({
            "label": MCP_TOOL_APPROVAL_ACCEPT_FOR_SESSION,
            "description": "Run the tool and remember this choice for this session.",
        })
    if allow_persistent_approval:
        options.append({
            "label": MCP_TOOL_APPROVAL_ACCEPT_AND_REMEMBER,
            "description": "Run the tool and always approve this tool in the future.",
        })
    options.append({
        "label": MCP_TOOL_APPROVAL_CANCEL,
        "description": "Cancel this tool call.",
    })
    return {
        "id": question_id,
        "header": f"Approve app tool call?" if connector_name else "Approve MCP tool call?",
        "question": question_text,
        "options": options,
    }


def _normalize_tool_annotations_hint(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, Mapping):
        return None
    mapping = {
        "readOnlyHint": raw.get("readOnlyHint", raw.get("read_only_hint")),
        "destructiveHint": raw.get("destructiveHint", raw.get("destructive_hint")),
        "idempotentHint": raw.get("idempotentHint", raw.get("idempotent_hint")),
        "openWorldHint": raw.get("openWorldHint", raw.get("open_world_hint")),
    }
    cleaned = {k: bool(v) for k, v in mapping.items() if isinstance(v, bool)}
    return cleaned or None


def build_mcp_tool_approval_elicitation_meta(
    *,
    server: str,
    tool_name: str,
    request_id: str | None = None,
    metadata: Mapping[str, Any] | None = None,
    tool_params: Mapping[str, Any] | None = None,
    tool_params_display: list[dict[str, Any]] | None = None,
    allow_session_remember: bool = False,
    allow_persistent_approval: bool = False,
    extra_meta: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Build standard `_meta` payload for `Feature::ToolCallMcpElicitation`."""
    meta: dict[str, Any] = deepcopy(dict(extra_meta)) if isinstance(extra_meta, Mapping) else {}
    meta[MCP_TOOL_APPROVAL_KIND_KEY] = MCP_TOOL_APPROVAL_KIND_MCP_TOOL_CALL
    if allow_session_remember and allow_persistent_approval:
        meta[MCP_TOOL_APPROVAL_PERSIST_KEY] = [
            MCP_TOOL_APPROVAL_PERSIST_SESSION,
            MCP_TOOL_APPROVAL_PERSIST_ALWAYS,
        ]
    elif allow_session_remember:
        meta[MCP_TOOL_APPROVAL_PERSIST_KEY] = MCP_TOOL_APPROVAL_PERSIST_SESSION
    elif allow_persistent_approval:
        meta[MCP_TOOL_APPROVAL_PERSIST_KEY] = MCP_TOOL_APPROVAL_PERSIST_ALWAYS

    meta[MCP_TOOL_APPROVAL_TOOL_NAME_KEY] = tool_name
    if request_id:
        meta["tool_call_id"] = request_id

    if isinstance(metadata, Mapping):
        annotations = _normalize_tool_annotations_hint(metadata.get("annotations"))
        if annotations is not None:
            meta[MCP_TOOL_APPROVAL_TOOL_ANNOTATIONS_KEY] = annotations
        tool_title = metadata.get("tool_title")
        if isinstance(tool_title, str) and tool_title.strip():
            meta[MCP_TOOL_APPROVAL_TOOL_TITLE_KEY] = tool_title.strip()
        tool_description = metadata.get("tool_description")
        if isinstance(tool_description, str) and tool_description.strip():
            meta[MCP_TOOL_APPROVAL_TOOL_DESCRIPTION_KEY] = tool_description.strip()
        connector_id = metadata.get("connector_id")
        connector_name = metadata.get("connector_name")
        connector_description = metadata.get("connector_description")
        link_id = metadata.get("link_id")
        if server == CODEX_APPS_MCP_SERVER_NAME and (
            connector_id or connector_name or connector_description
        ):
            meta[MCP_TOOL_APPROVAL_SOURCE_KEY] = MCP_TOOL_APPROVAL_SOURCE_CONNECTOR
            if isinstance(connector_id, str) and connector_id.strip():
                meta[MCP_TOOL_APPROVAL_CONNECTOR_ID_KEY] = connector_id.strip()
            if isinstance(link_id, str) and link_id.strip():
                clean_link = link_id.strip()
                meta[MCP_TOOL_LINK_ID_META_KEY] = clean_link
                meta[MCP_TOOL_LINK_IS_IMPLICIT_META_KEY] = clean_link.startswith("implicit_link::")
            if isinstance(connector_name, str) and connector_name.strip():
                meta[MCP_TOOL_APPROVAL_CONNECTOR_NAME_KEY] = connector_name.strip()
            if isinstance(connector_description, str) and connector_description.strip():
                meta[MCP_TOOL_APPROVAL_CONNECTOR_DESCRIPTION_KEY] = connector_description.strip()

    if isinstance(tool_params, Mapping):
        meta[MCP_TOOL_APPROVAL_TOOL_PARAMS_KEY] = deepcopy(dict(tool_params))
    display = (
        tool_params_display
        if tool_params_display is not None
        else build_mcp_tool_approval_display_params(tool_params)
    )
    if display is not None:
        meta[MCP_TOOL_APPROVAL_TOOL_PARAMS_DISPLAY_KEY] = deepcopy(display)
    return meta


def build_mcp_tool_approval_elicitation_request(
    *,
    thread_id: str,
    turn_id: str,
    request_id: str,
    server: str,
    tool_name: str,
    message: str | None = None,
    requested_schema: Mapping[str, Any] | None = None,
    metadata: Mapping[str, Any] | None = None,
    tool_params: Mapping[str, Any] | None = None,
    allow_session_remember: bool = False,
    allow_persistent_approval: bool = False,
    extra_meta: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Build standard `mcpServer/elicitation/request` payload for MCP tool approvals."""
    connector_name = (
        str(metadata.get("connector_name") or "").strip() or None
        if isinstance(metadata, Mapping)
        else None
    )
    question = build_mcp_tool_approval_question(
        question_id=f"{MCP_TOOL_APPROVAL_QUESTION_ID_PREFIX}_{request_id}",
        server=server,
        tool_name=tool_name,
        connector_name=connector_name,
        allow_session_remember=allow_session_remember,
        allow_persistent_approval=allow_persistent_approval,
        message_override=message,
    )
    schema = (
        deepcopy(dict(requested_schema))
        if isinstance(requested_schema, Mapping)
        else {"type": "object", "properties": {}}
    )
    meta = build_mcp_tool_approval_elicitation_meta(
        server=server,
        tool_name=tool_name,
        request_id=request_id,
        metadata=metadata,
        tool_params=tool_params,
        allow_session_remember=allow_session_remember,
        allow_persistent_approval=allow_persistent_approval,
        extra_meta=extra_meta,
    )
    return {
        "threadId": thread_id,
        "turnId": turn_id,
        "serverName": server,
        "mode": "form",
        "message": question["question"],
        "requestedSchema": schema,
        "_meta": meta,
    }


def parse_mcp_tool_approval_answers(
    answers: Mapping[str, Any] | None,
    *,
    question_id: str | None = None,
) -> dict[str, Any]:
    """Parse `item/tool/requestUserInput` answers for MCP tool call approvals."""
    if not isinstance(answers, Mapping):
        return {"action": "reject", "abort_turn": True}
    raw_entry: Any = None
    if question_id and question_id in answers:
        raw_entry = answers[question_id]
    elif answers:
        raw_entry = next(iter(answers.values()))
    selected: list[str] = []
    if isinstance(raw_entry, Mapping) and isinstance(raw_entry.get("answers"), list):
        selected = [str(item).strip() for item in raw_entry["answers"] if str(item).strip()]
    elif isinstance(raw_entry, list):
        selected = [str(item).strip() for item in raw_entry if str(item).strip()]
    elif isinstance(raw_entry, str) and raw_entry.strip():
        selected = [raw_entry.strip()]
    if not selected:
        return {"action": "reject", "abort_turn": True}
    choice = selected[0]
    if choice == MCP_TOOL_APPROVAL_ACCEPT:
        return {"action": "approve"}
    if choice == MCP_TOOL_APPROVAL_ACCEPT_FOR_SESSION:
        return {"action": "approve", "remember_for_session": True}
    if choice == MCP_TOOL_APPROVAL_ACCEPT_AND_REMEMBER:
        return {
            "action": "approve",
            "remember_for_session": True,
            "remember_for_future": True,
        }
    if choice == MCP_TOOL_APPROVAL_CANCEL:
        return {"action": "reject", "abort_turn": True}
    return {"action": "reject", "reason": "user rejected MCP tool call"}


def extract_elicitation_cancellation_reason(raw_meta: Mapping[str, Any] | None) -> str | None:
    if not isinstance(raw_meta, Mapping):
        return None
    reason = raw_meta.get(CANCELLATION_REASON_KEY)
    if isinstance(reason, str) and reason.strip():
        return reason.strip()
    return None


@dataclass
class MCPApprovalStore:
    session_approved: set[MCPApprovalKey] = field(default_factory=set)


async def apply_mcp_approval(proxy, response: dict, owner) -> None:
    key = proxy.session_approval_key()
    if key is None or owner is None or owner.mcp_tool_approvals is None:
        return
    persistent = response.get("remember_for_future") is True
    if persistent:
        # Source logs a failed config edit and remembers this session instead.
        # It does not turn a user-approved tool into a fabricated execution.
        try:
            await persist_mcp_approval(proxy)
        except (OSError, ValueError, RuntimeError) as error:
            logger.error("Failed to persist MCP tool approval for %s: %s", proxy.policy_identity, error)
    if persistent or response.get("remember_for_session") is True:
        owner.mcp_tool_approvals.session_approved.add(key)


async def persist_mcp_approval(proxy) -> None:
    from backend.mcp.config_file import _MCP_CONFIG_WRITE_LOCK, read_mcp_config, write_mcp_config
    from backend.config_helpers import _SETTINGS_WRITE_LOCK, _load_settings_json, _write_settings_json

    target = proxy.persistent_approval_target()
    if target is None:
        raise ValueError("MCP tool has no configured permanent approval target")
    if target["kind"] == "plugin":
        with _SETTINGS_WRITE_LOCK:
            data = _load_settings_json()
            plugin = data.setdefault("plugins", {}).setdefault(target["plugin_id"], {})
            server = plugin.setdefault("mcp_servers", {}).setdefault(target["server"], {})
            server.setdefault("tools", {}).setdefault(proxy._tool_def.name, {})["approval_mode"] = "approve"
            _write_settings_json(data)
    else:
        path = Path(target["path"])
        with _MCP_CONFIG_WRITE_LOCK:
            data = json.loads(read_mcp_config(path)["content"])
            server = data["servers"][target["server"]]
            server.setdefault("tools", {}).setdefault(proxy._tool_def.name, {})["approval_mode"] = "approve"
            write_mcp_config(json.dumps(data, ensure_ascii=False), path)
    await proxy._manager.reload_config()
