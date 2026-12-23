"""MiniCode lifecycle hook runner.

Configuration is loaded from MiniCode's config.toml/settings hook layers:

    {
      "hooks": {
        "user_prompt_submit": [
          {"matcher": ".*", "hooks": [{"type": "command", "command": "python .minicode/on_prompt.py"}]}
        ],
        "pre_tool_use": [
          {"matcher": "write_file|edit_file", "hooks": [{"type": "command", "command": "python .minicode/check_write.py"}]}
        ]
      }
    }

Hook events:
  - session_start:       fires once when agent session begins
  - user_prompt_submit:  fires after user message received, before model call
  - pre_tool_use:        fires before each tool execution
  - post_tool_use:       fires after each tool execution
  - pre_compact:         fires before context compaction
  - stop:               fires when model produces final reply (no more tool calls)

Codex hook events use Codex's stdin and structured stdout contracts. The
additional MiniCode lifecycle events use their own existing event fields.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shlex
import time
from uuid import uuid4
from copy import deepcopy
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Awaitable, Callable

from backend.hooks.models import CODEX_HOOK_EVENTS, HookContext, HookEvent
from backend.hooks.value_utils import coerce_bool as _coerce_hook_bool
from backend.hooks.value_utils import parse_json_object

logger = logging.getLogger(__name__)

# Hook payloads are passed in full over stdin, so OS environment limits do not
# constrain prompt and tool-result fields.
_RESULT_TRUNCATE = 50_000
_PROMPT_TRUNCATE = 50_000
_DRAFT_TRUNCATE = 50_000

def _parse_json_stdout(stdout: str) -> dict[str, Any] | None:
    """Parse hook stdout as JSON if it looks like a JSON object.

    Returns the parsed dict, or None if stdout isn't JSON. Tolerates leading/
    trailing whitespace. A non-object (e.g. a bare number) is treated as None.
    """
    stripped = stdout.strip()
    if not stripped or stripped[0] not in "{[":
        return None
    try:
        parsed = json.loads(stripped)
    except (ValueError, TypeError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _async_hook_stdout(
    stdout: str,
) -> tuple[str, dict[str, Any] | None]:
    """Parse the complete stdout as one hook response."""

    response = parse_json_object(stdout)
    visible_stdout = stdout.strip()
    if response is not None and response.get("suppress_output") is True:
        visible_stdout = ""
    return visible_stdout, response


def _async_hook_context_messages(
    stdout: str, entry: Any, *, context_metadata: dict[str, Any],
    response: dict[str, Any] | None = None,
) -> tuple[HookContext, ...]:
    """Extract model context from one completed async hook response.

    Structured hook context is delivered separately from diagnostic stdout.
    """

    if response is None:
        _, response = _async_hook_stdout(stdout)
    if response is None:
        return ()

    additional = response.get("additional_context")
    if isinstance(additional, str) and additional.strip():
        return (HookContext(additional, deepcopy(context_metadata)),)
    return ()


_HOOK_EVENT_NAME_CAMEL: dict[str, str] = {
    "pre_model_request": "preModelRequest",
    "post_model_request": "postModelRequest",
    "pre_tool_use": "preToolUse",
    "permission_request": "permissionRequest",
    "post_tool_use": "postToolUse",
    "pre_compact": "preCompact",
    "post_compact": "postCompact",
    "session_start": "sessionStart",
    "session_end": "sessionEnd",
    "user_prompt_submit": "userPromptSubmit",
    "subagent_start": "subagentStart",
    "subagent_stop": "subagentStop",
    "stop": "stop",
    "interrupt": "interrupt",
}

_HOOK_SOURCE_CAMEL: dict[str, str] = {
    "system": "system",
    "user": "user",
    "project": "project",
    "mdm": "mdm",
    "session_flags": "sessionFlags",
    "plugin": "plugin",
    "cloud_requirements": "cloudRequirements",
    "cloud_managed_config": "cloudManagedConfig",
    "legacy_managed_config_file": "legacyManagedConfigFile",
    "legacy_managed_config_mdm": "legacyManagedConfigMdm",
    "policy": "mdm",
    "managed_requirements": "cloudRequirements",
    "enterprise_managed": "cloudManagedConfig",
    "unknown": "unknown",
}

_HOOK_HANDLER_TYPE_CAMEL: dict[str, str] = {
    "command": "command",
    "mcp_tool": "mcpTool",
    "prompt": "prompt",
    "agent": "agent",
}


def _to_v2_hook_run_summary(
    *,
    run_id: str,
    entry: Any,
    event: "HookEvent",
    status: str,
    started_at: int,
    completed_at: int | None = None,
    duration_ms: int | None = None,
    entries: list[dict[str, str]] | None = None,
) -> dict[str, Any]:
    raw_event = str(event.value or "").strip()
    event_name = _HOOK_EVENT_NAME_CAMEL.get(raw_event)
    if not event_name:
        parts = [p for p in raw_event.split("_") if p]
        event_name = (parts[0].lower() + "".join(p.title() for p in parts[1:])) if parts else raw_event
    raw_handler = str(getattr(entry, "hook_type", "command") or "command").strip().lower()
    handler_type = _HOOK_HANDLER_TYPE_CAMEL.get(raw_handler, "command")
    is_async = bool(getattr(entry, "run_async", False) or getattr(entry, "async_rewake", False))
    scope = "thread" if event in {HookEvent.SESSION_START, HookEvent.SESSION_END} else "turn"
    raw_source = str(getattr(entry, "source", "unknown") or "unknown").strip().lower()
    source = _HOOK_SOURCE_CAMEL.get(raw_source, "unknown")
    status_norm = {
        "running": "running",
        "succeeded": "completed",
        "success": "completed",
        "completed": "completed",
        "failed": "failed",
        "error": "failed",
        "blocked": "blocked",
        "stopped": "stopped",
        "cancelled": "stopped",
    }.get(str(status or "completed").strip().lower(), "completed")
    status_message = str(getattr(entry, "status_message", "") or "").strip() or None
    return {
        "id": run_id,
        "eventName": event_name,
        "handlerType": handler_type,
        "executionMode": "async" if is_async else "sync",
        "scope": scope,
        "sourcePath": str(getattr(entry, "source_path", "") or ""),
        "source": source,
        "displayOrder": int(getattr(entry, "display_order", 0) or 0),
        "status": status_norm,
        "statusMessage": status_message,
        "startedAt": int(started_at),
        "completedAt": int(completed_at) if completed_at is not None else None,
        "durationMs": int(duration_ms) if duration_ms is not None else None,
        "entries": list(entries or []),
    }


async def _maybe_mark_mcp_tool_hook_pollution(
    run_summary: dict[str, Any],
    *,
    tool_context: Any | None,
) -> None:
    """Codex parity (hook_runtime.rs:941-961): mark thread memory polluted on mcp_tool hook completion."""
    if tool_context is None:
        return
    if str(run_summary.get("handlerType") or "") != "mcpTool":
        return
    if str(run_summary.get("status") or "").strip().lower() not in {"completed", "blocked", "stopped"}:
        return

    metadata = getattr(tool_context, "metadata", None)
    run_context = getattr(tool_context, "run_context", None)

    disable_on_external: bool | None = None
    if isinstance(metadata, dict):
        mem_settings = metadata.get("memory_settings")
        if isinstance(mem_settings, dict) and "disable_on_external_context" in mem_settings:
            disable_on_external = bool(mem_settings.get("disable_on_external_context"))
    if disable_on_external is None and run_context is not None:
        model_exec = getattr(run_context, "active_model_execution", None) or getattr(run_context, "model_execution", None)
        cfg = getattr(model_exec, "config", None)
        memories_cfg = getattr(cfg, "memories", None)
        if memories_cfg is not None:
            disable_on_external = bool(getattr(memories_cfg, "disable_on_external_context", False))
    if disable_on_external is None:
        workspace_root = getattr(tool_context, "workspace_root", None)
        if workspace_root:
            try:
                from backend.memory.settings import memory_settings_for_workspace

                disable_on_external = bool(memory_settings_for_workspace(workspace_root).disable_on_external_context)
            except Exception:
                disable_on_external = False
    if not disable_on_external:
        return

    callback = getattr(run_context, "on_external_context_pollution", None) if run_context is not None else None
    if callable(callback):
        try:
            await callback(["mcp_tool_hook"])
            return
        except Exception as exc:
            logger.debug("MCP tool hook pollution callback failed: %s", exc)

    repo = getattr(run_context, "conversation_repository", None) if run_context is not None else None
    conversation_id = str(
        getattr(tool_context, "conversation_id", "")
        or (metadata.get("conversation_id") if isinstance(metadata, dict) else "")
        or ""
    ).strip()
    if repo is not None and conversation_id and callable(getattr(repo, "mark_memory_polluted", None)):
        try:
            from backend.async_cleanup import to_thread_cancel_safe

            await to_thread_cancel_safe(repo.mark_memory_polluted, conversation_id, ["mcp_tool_hook"])
            workspace_root = getattr(tool_context, "workspace_root", None)
            if workspace_root:
                from backend.memory.generation import evict_thread_memory_outputs

                await to_thread_cancel_safe(evict_thread_memory_outputs, workspace_root, conversation_id)
        except Exception as exc:
            logger.debug("MCP tool hook direct memory pollution failed: %s", exc)


async def _emit_hook_lifecycle_event(
    event_type: str,
    run_summary: dict[str, Any],
    *,
    tool_context: Any | None,
) -> None:
    if event_type == "hook.completed":
        await _maybe_mark_mcp_tool_hook_pollution(run_summary, tool_context=tool_context)
    if tool_context is None:
        return
    metadata = getattr(tool_context, "metadata", None)
    if not isinstance(metadata, dict) or not metadata.get("emit_hook_lifecycle_events"):
        return
    emit = getattr(tool_context, "emit_event", None)
    if not callable(emit):
        return
    turn_id = str(getattr(tool_context, "turn_id", "") or metadata.get("turn_id") or "").strip() or None
    try:
        await emit(event_type, {"turn_id": turn_id, "run": run_summary})
    except Exception as exc:
        logger.debug("Hook lifecycle emit %s failed: %s", event_type, exc)


async def _emit_async_hook_response(
    *,
    process_id: str,
    entry: Any,
    event: "HookEvent",
    stdout: str,
    stderr: str,
    exit_code: int | None,
    outcome: str,
    tool_context: Any | None,
) -> None:
    """Project a hook response through MiniCode's item stream."""

    emit = getattr(tool_context, "emit_event", None) if tool_context is not None else None
    if not callable(emit):
        return
    from backend.agent.message import AgentEvent

    title = str(entry.status_message or "").strip() or f"{hook_event_name(event)} hook"
    output = f"{stdout}{stderr}"
    if not output.strip():
        output = (
            f"{title} cancelled"
            if outcome == "cancelled"
            else f"{title} completed with exit code {exit_code if exit_code is not None else 1}"
        )
    status = "completed" if outcome == "success" else "failed"
    response_event = AgentEvent.agent_item(
        id=process_id,
        kind="hook_response",
        content=output,
        role="runtime",
        source="hook",
        status=status,
        title=title,
        summary=(
            "Hook completed"
            if outcome == "success"
            else "Hook cancelled"
            if outcome == "cancelled"
            else f"Hook exited {exit_code if exit_code is not None else 1}"
        ),
        visibility="timeline",
        default_collapsed=True,
        source_level=str(entry.plugin_id or entry.source or "settings"),
        reason=outcome,
    )
    try:
        await emit(response_event.type, dict(response_event.data))
    except Exception as exc:
        logger.debug("Async HookResponse emit failed for %s: %s", process_id, exc)


def _canonical_config_change_source(source: str, file_path: str = "") -> str:
    raw = str(source or "").strip().casefold()
    if raw in {"user_settings", "project_settings", "local_settings", "policy_settings", "skills"}:
        return raw
    path = str(file_path or "").casefold()
    if "policy" in raw or "managed" in raw or "requirements" in path:
        return "policy_settings"
    if "skill" in raw or "skill" in path:
        return "skills"
    if "project" in raw or "settings.local" in path:
        return "local_settings" if "local" in path else "project_settings"
    return "user_settings"


def hook_event_name(event: HookEvent) -> str:
    return event.value


def _json_object(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return dict(value)
    if not isinstance(value, str) or not value.strip():
        return {}
    try:
        parsed = json.loads(value)
    except (TypeError, ValueError):
        return {}
    return dict(parsed) if isinstance(parsed, dict) else {}


def _json_value(value: Any, default: Any = "") -> Any:
    if not isinstance(value, str):
        return value if value is not None else default
    text = value.strip()
    if not text:
        return default
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return value


def _substitute_hook_arguments(prompt: str, json_input: str) -> str:
    """Apply $ARGUMENTS and indexed argument substitution."""

    try:
        parsed_args = shlex.split(json_input)
    except ValueError:
        parsed_args = [item for item in json_input.split() if item]
    original = prompt
    prompt = re.sub(
        r"\$ARGUMENTS\[(\d+)\]",
        lambda match: parsed_args[int(match.group(1))]
        if int(match.group(1)) < len(parsed_args)
        else "",
        prompt,
    )
    prompt = re.sub(
        r"\$(\d+)(?!\w)",
        lambda match: parsed_args[int(match.group(1))]
        if int(match.group(1)) < len(parsed_args)
        else "",
        prompt,
    )
    prompt = prompt.replace("$ARGUMENTS", json_input)
    if prompt == original and json_input:
        prompt = f"{prompt}\n\nARGUMENTS: {json_input}"
    return prompt


def _hook_verdict(stdout: str) -> tuple[bool, str] | None:
    try:
        payload = json.loads(stdout.strip())
    except (TypeError, ValueError):
        return None
    if not isinstance(payload, dict) or not isinstance(payload.get("ok"), bool):
        return None
    reason = payload.get("reason")
    if reason is not None and not isinstance(reason, str):
        return None
    return bool(payload["ok"]), str(reason or "")


def _prepare_hook_condition_matcher(
    *,
    event: "HookEvent | None" = None,
    match_target: str,
    env_extras: dict[str, str] | None,
    tool_registry: Any | None = None,
    has_conditions: bool = True,
) -> tuple[Callable[[Any], bool], tuple[str, ...], Callable[[Any], bool]]:
    """Read one tool identity for this batch's condition and matcher aliases."""

    condition_event = event in {
        HookEvent.PRE_TOOL_USE,
        HookEvent.POST_TOOL_USE,
        HookEvent.POST_TOOL_USE_FAILURE,
        HookEvent.PERMISSION_REQUEST,
    }
    if not condition_event and event != HookEvent.PERMISSION_DENIED:
        return (lambda entry: not bool(str(getattr(entry, "condition", "") or "").strip())), (), (lambda entry: True)
    fields = env_extras or {}
    tool_name = fields.get("TOOL_NAME", match_target)
    tool = tool_registry.get_tool(tool_name) if tool_registry is not None else None
    grant_aliases = tool.policy_aliases if tool is not None else ()
    policy_aliases = tuple(dict.fromkeys((*grant_aliases, *tool.policy_deny_aliases))) if tool is not None else ()
    tool_identity = tool.policy_identity if tool is not None else tool_name
    from backend.hooks.dispatcher import matcher_matches

    def grant_matches(entry: Any) -> bool:
        matcher = entry.raw_matcher if hasattr(entry, "raw_matcher") else entry.matcher.pattern
        if matcher and not any(matcher_matches(matcher, candidate, tool_match=True)
                               for candidate in (tool_identity, *grant_aliases)):
            return False
        condition = str(getattr(entry, "condition", "") or "").strip()
        if not condition:
            return True
        from backend.permissions.content_rules import parse_content_rule, rule_matches_call
        rule = parse_content_rule(condition)
        return bool(rule is not None and rule_matches_call(rule, tool_identity,
            _json_object(fields.get("TOOL_ARGS_JSON", "")), policy_aliases=grant_aliases))
    if not condition_event:
        return (lambda entry: not bool(str(getattr(entry, "condition", "") or "").strip())), policy_aliases, grant_matches
    if not has_conditions:
        return (lambda entry: True), policy_aliases, grant_matches
    arguments = _json_object(fields.get("TOOL_ARGS_JSON", ""))
    from backend.permissions.content_rules import parse_content_rule, rule_matches_call
    from backend.tools.base import validate_tool_input

    input_is_valid = tool is not None and not validate_tool_input(tool, arguments)

    def condition_matches(entry: Any) -> bool:
        condition = str(getattr(entry, "condition", "") or "").strip()
        if not condition:
            return True
        if not input_is_valid:
            return False
        rule = parse_content_rule(condition)
        return bool(rule is not None and rule_matches_call(rule, tool_name, arguments, effect="deny", policy_aliases=policy_aliases))

    return condition_matches, policy_aliases, grant_matches


def _hook_input(
    event: HookEvent,
    fields: dict[str, str] | None,
    workspace_root: Path | None,
) -> dict[str, Any]:
    """Translate internal call-site values to the event's stdin schema."""
    raw = dict(fields or {})
    default_cwd = str(workspace_root or Path.cwd())
    tool_events_with_cwd = {
        HookEvent.PRE_TOOL_USE,
        HookEvent.POST_TOOL_USE,
        HookEvent.PERMISSION_REQUEST,
        HookEvent.POST_TOOL_USE_FAILURE,
        HookEvent.PERMISSION_DENIED,
    }
    effective_cwd = (
        str(raw.get("TOOL_CWD") or "").strip() or default_cwd
        if event in tool_events_with_cwd
        else default_cwd
    )
    if event in CODEX_HOOK_EVENTS:
        payload: dict[str, Any] = {
            "session_id": raw.get("SESSION_ID", ""),
            "transcript_path": raw.get("TRANSCRIPT_PATH") or None,
            "cwd": effective_cwd,
            "hook_event_name": "".join(part.title() for part in event.value.split("_")),
        }
        if event not in {HookEvent.SESSION_START, HookEvent.SESSION_END}:
            payload["turn_id"] = raw.get("TURN_ID", "")
        if event in {HookEvent.PRE_TOOL_USE, HookEvent.POST_TOOL_USE, HookEvent.PERMISSION_REQUEST,
                     HookEvent.PRE_COMPACT, HookEvent.POST_COMPACT, HookEvent.USER_PROMPT_SUBMIT,
                     HookEvent.PRE_MODEL_REQUEST, HookEvent.POST_MODEL_REQUEST}:
            for source, name in (("AGENT_ID", "agent_id"), ("AGENT_TYPE", "agent_type")):
                if raw.get(source):
                    payload[name] = raw[source]
        if event != HookEvent.SESSION_END:
            payload["model"] = raw.get("MODEL", "")
        if event not in {HookEvent.SESSION_END, HookEvent.PRE_COMPACT, HookEvent.POST_COMPACT,
                         HookEvent.PRE_MODEL_REQUEST, HookEvent.POST_MODEL_REQUEST}:
            payload["permission_mode"] = raw.get("PERMISSION_MODE") or "default"
        if event in {HookEvent.PRE_TOOL_USE, HookEvent.POST_TOOL_USE, HookEvent.PERMISSION_REQUEST}:
            payload.update(tool_name=raw.get("TOOL_NAME", ""),
                           tool_input=_json_object(raw.get("TOOL_ARGS_JSON", "")))
            if event != HookEvent.PERMISSION_REQUEST:
                payload["tool_use_id"] = raw.get("TOOL_CALL_ID", "")
            if event == HookEvent.POST_TOOL_USE:
                payload["tool_response"] = _json_value(raw.get("TOOL_RESULT", ""), "")
        elif event == HookEvent.USER_PROMPT_SUBMIT:
            payload["prompt"] = raw.get("USER_PROMPT", "")
        elif event == HookEvent.SESSION_START:
            payload["source"] = raw.get("SESSION_SOURCE", "startup")
        elif event == HookEvent.SESSION_END:
            payload["reason"] = raw.get("SESSION_END_REASON", "")
        elif event in {HookEvent.SUBAGENT_START, HookEvent.SUBAGENT_STOP}:
            payload.update(agent_id=raw.get("SUBAGENT_ID", ""),
                           agent_type=raw.get("SUBAGENT_AGENT_TYPE", ""))
            if event == HookEvent.SUBAGENT_STOP:
                payload.update(
                    stop_hook_active=_coerce_hook_bool(raw.get("STOP_HOOK_ACTIVE"), False),
                    agent_transcript_path=raw.get("SUBAGENT_TRANSCRIPT_PATH") or None,
                    last_assistant_message=raw.get("SUBAGENT_SUMMARY"),
                )
        elif event == HookEvent.STOP:
            payload.update(stop_hook_active=_coerce_hook_bool(raw.get("STOP_HOOK_ACTIVE"), False),
                           last_assistant_message=raw.get("DRAFT_REPLY"))
        elif event in {HookEvent.PRE_COMPACT, HookEvent.POST_COMPACT}:
            payload["trigger"] = raw.get("COMPACT_TRIGGER", "manual")
        elif event == HookEvent.POST_MODEL_REQUEST:
            payload.update(status=raw.get("MODEL_REQUEST_STATUS", "cancelled"),
                           error=raw.get("MODEL_REQUEST_ERROR") or None,
                           token_usage=_json_value(raw.get("MODEL_REQUEST_USAGE"), None))
        return payload
    payload: dict[str, Any] = {
        "session_id": raw.get("SESSION_ID", ""),
        "transcript_path": raw.get("TRANSCRIPT_PATH", ""),
        "cwd": effective_cwd,
        "event": hook_event_name(event),
    }
    permission_mode = raw.get("PERMISSION_MODE", "")
    if permission_mode:
        payload["permission_mode"] = permission_mode
    for key, field_name in (("AGENT_ID", "agent_id"), ("AGENT_TYPE", "agent_type")):
        value = raw.get(key, "")
        if value:
            payload[field_name] = value

    tool_name = raw.get("TOOL_NAME", "")
    tool_input = _json_object(raw.get("TOOL_ARGS_JSON", ""))
    tool_use_id = raw.get("TOOL_CALL_ID", "")
    if event in {
        HookEvent.PRE_TOOL_USE,
        HookEvent.POST_TOOL_USE,
        HookEvent.POST_TOOL_USE_FAILURE,
        HookEvent.PERMISSION_REQUEST,
        HookEvent.PERMISSION_DENIED,
    }:
        payload.update({"tool_name": tool_name, "tool_input": tool_input})
        if event != HookEvent.PERMISSION_REQUEST:
            payload["tool_use_id"] = tool_use_id

    if event == HookEvent.POST_TOOL_USE_FAILURE:
        payload.update({
            "error": raw.get("TOOL_ERROR", ""),
            "is_interrupt": _coerce_hook_bool(raw.get("TOOL_IS_INTERRUPT"), False),
        })
    elif event == HookEvent.PERMISSION_DENIED:
        payload["reason"] = raw.get("PERMISSION_DENIED_REASON", "")
    elif event == HookEvent.NOTIFICATION:
        payload.update({
            "message": raw.get("NOTIFICATION_MESSAGE", ""),
            "title": raw.get("NOTIFICATION_TITLE", ""),
            "notification_type": raw.get("NOTIFICATION_TYPE", ""),
        })
    elif event == HookEvent.STOP_FAILURE:
        payload.update({
            "error": raw.get("STOP_FAILURE_ERROR", "") or "unknown",
            "error_details": raw.get("STOP_FAILURE_ERROR_DETAILS", ""),
            "last_assistant_message": raw.get("LAST_ASSISTANT_MESSAGE", ""),
        })
    elif event == HookEvent.TEAMMATE_IDLE:
        payload.update({"teammate_name": raw.get("TEAMMATE_NAME", ""), "team_name": raw.get("TEAM_NAME", "")})
    elif event in {HookEvent.TASK_CREATED, HookEvent.TASK_COMPLETED}:
        payload.update({
            "task_id": raw.get("TASK_ID", ""),
            "task_subject": raw.get("TASK_SUBJECT", ""),
            "task_description": raw.get("TASK_DESCRIPTION", ""),
            "teammate_name": raw.get("TEAMMATE_NAME", ""),
            "team_name": raw.get("TEAM_NAME", ""),
        })
    elif event == HookEvent.CONFIG_CHANGE:
        payload.update({"source": raw.get("CONFIG_CHANGE_SOURCE", ""), "file_path": raw.get("CONFIG_FILE_PATH", "")})
    elif event == HookEvent.CWD_CHANGED:
        payload.update({"old_cwd": raw.get("OLD_CWD", ""), "new_cwd": raw.get("NEW_CWD", "")})
    elif event == HookEvent.FILE_CHANGED:
        payload.update({
            "file_path": raw.get("FILE_PATH", ""),
            "change_kind": raw.get("FILE_EVENT", ""),
        })
    elif event == HookEvent.INSTRUCTIONS_LOADED:
        payload.update({
            "file_path": raw.get("INSTRUCTIONS_FILE_PATH", ""),
            "memory_type": raw.get("INSTRUCTIONS_MEMORY_TYPE", ""),
            "load_reason": raw.get("INSTRUCTIONS_LOAD_REASON", ""),
            "trigger_file_path": raw.get("INSTRUCTIONS_TRIGGER_FILE_PATH", ""),
            "parent_file_path": raw.get("INSTRUCTIONS_PARENT_FILE_PATH", ""),
        })
    elif event == HookEvent.ELICITATION:
        payload.update({
            "mcp_server_name": raw.get("MCP_SERVER_NAME", ""),
            "message": raw.get("ELICITATION_PROMPT", ""),
            "mode": raw.get("ELICITATION_MODE", ""),
            "url": raw.get("ELICITATION_URL", ""),
            "elicitation_id": raw.get("ELICITATION_ID", ""),
            "requested_schema": _json_value(raw.get("ELICITATION_REQUESTED_SCHEMA_JSON", ""), None),
        })
    elif event == HookEvent.ELICITATION_RESULT:
        payload.update({
            "mcp_server_name": raw.get("MCP_SERVER_NAME", ""),
            "elicitation_id": raw.get("ELICITATION_ID", ""),
            "mode": raw.get("ELICITATION_MODE", ""),
            "action": raw.get("ELICITATION_ACTION", ""),
            "content": _json_object(raw.get("ELICITATION_CONTENT_JSON", "")),
        })
    elif event == HookEvent.WORKTREE_CREATE:
        payload["name"] = raw.get("WORKTREE_BRANCH", "") or Path(raw.get("WORKTREE_PATH", "worktree")).name
    elif event == HookEvent.WORKTREE_REMOVE:
        payload["worktree_path"] = raw.get("WORKTREE_PATH", "")
    return payload


def _hook_config_keys() -> dict[str, HookEvent]:
    return {event.value: event for event in HookEvent}


def is_workspace_trusted_for_hooks(workspace_root: Path | None) -> bool:
    """Return whether project command hooks may execute for ``workspace_root``."""
    from backend.workspace.trust import is_workspace_trusted

    return is_workspace_trusted(workspace_root)


def load_hook_manager_for_workspace(
    workspace_root: Path | None,
    *,
    requirements: Any | None = None,
    config_layer_stack: Any | None = None,
    plugin_sources: Any | None = None,
    session_id: str = "",
    owner_session_id: str = "",
    verify_plugin_content: bool = False,
) -> "HookManager":
    """Load hooks exclusively from MiniCode's immutable config snapshot."""
    if config_layer_stack is None:
        from backend.config import load_config_layer_stack

        config_layer_stack = load_config_layer_stack(cwd=workspace_root)

    from backend.hooks.discovery import discover_hook_snapshot

    snapshot = discover_hook_snapshot(
        config_stack=config_layer_stack,
        workspace_root=workspace_root,
        workspace_trusted=(
            workspace_root is None or is_workspace_trusted_for_hooks(workspace_root)
        ),
        plugin_sources=plugin_sources,
        verify_plugin_content=verify_plugin_content,
    )
    previous = get_hook_manager_for_session(session_id, owner_session_id=owner_session_id)
    if previous is not None and previous.registry_fingerprint == snapshot.fingerprint:
        manager = previous.fork_for_turn(workspace_root=workspace_root)
    else:
        manager = HookManager.from_snapshot(snapshot, workspace_root=workspace_root)
        if previous is not None:
            manager.adopt_session_runtime(previous)
    manager.scope_id = str(session_id or "").strip()
    manager.owner_session_id = str(owner_session_id or "").strip() or manager.scope_id
    return manager


@dataclass
class HookResult:
    blocked: bool = False
    failed: bool = False
    message: str = ""
    feedback: str | None = None
    stdout: str = ""
    errors: tuple[str, ...] = ()
    # Hook-provided permission decision: allow, deny, or ask.
    permission_decision: str = ""
    permission_decision_reason: str = ""
    # Extra context injected into the conversation.
    additional_contexts: tuple[HookContext, ...] = ()
    custom_instructions: str = ""
    # Replacement tool input from a PreToolUse hook.
    updated_input: Any = None
    updated_mcp_tool_output: Any = None
    retry: bool = False
    prevent_continuation: bool = False
    stop_reason: str = ""
    system_message: str = ""
    initial_user_message: str = ""
    watch_paths: tuple[str, ...] = ()
    worktree_path: str = ""
    elicitation_action: str = ""
    elicitation_content: Any = None
    run_summaries: tuple[dict[str, Any], ...] = ()

    @property
    def has_feedback(self) -> bool:
        return self.feedback is not None

    @property
    def has_additional_context(self) -> bool:
        return any(context.text.strip() for context in self.additional_contexts)

    @property
    def additional_context(self) -> str:
        return "\n\n".join(context.text for context in self.additional_contexts)

    @property
    def has_updated_input(self) -> bool:
        if isinstance(self.updated_input, str):
            return bool(self.updated_input.strip())
        return self.updated_input is not None

    @property
    def has_permission_decision(self) -> bool:
        return self.permission_decision in {"allow", "deny", "ask"}


@dataclass
class _HookEntry:
    matcher: re.Pattern[str]
    hook_type: str = "command"
    command: str = ""
    prompt: str = ""
    url: str = ""
    server: str = ""
    tool: str = ""
    input: dict[str, Any] = field(default_factory=dict)
    headers: dict[str, str] = field(default_factory=dict)
    allowed_env_vars: tuple[str, ...] = ()
    model: str = ""
    condition: str = ""
    once: bool = False
    entry_id: str = ""
    raw_matcher: str = ""
    run_async: bool = False
    async_timeout: float | None = None
    plugin_root: str = ""
    plugin_data_root: str = ""
    plugin_id: str = ""
    shell: str = ""
    status_message: str = ""
    additional_context_limit: int | None = None
    async_rewake: bool = False
    source_path: str = ""
    source: str = "unknown"
    display_order: int = 0
    env: dict[str, str] = field(default_factory=dict)
    environment_id: str = ""
    metadata: dict[str, Any] = field(default_factory=dict)
    plugin_trust: Any | None = field(default=None, repr=False)
    execution_environment: Any | None = field(default=None, repr=False)


MAX_CONCURRENT_ASYNC_HOOKS = 8


@dataclass
class _HookSessionRuntime:
    """Session registry kept separate from one config snapshot.

    MiniCode replaces active hook configuration atomically but keeps
    already-started async hook processes in ``AsyncHookRegistry``.  A new
    MiniCode HookManager therefore receives a fresh turn binding and snapshot
    while sharing only session lifetime state with the previous generation.
    """

    async_tasks: set[asyncio.Task[Any]] = field(default_factory=set)
    consumed_once_hooks: set[str] = field(default_factory=set)
    inflight_once_hooks: set[str] = field(default_factory=set)
    async_context: list[HookContext] = field(default_factory=list)
    session_started: bool = False
    _async_semaphores: dict[int, asyncio.Semaphore] = field(default_factory=dict, repr=False)

    def async_semaphore(self) -> asyncio.Semaphore:
        loop_id = id(asyncio.get_running_loop())
        sem = self._async_semaphores.get(loop_id)
        if sem is None:
            sem = asyncio.Semaphore(MAX_CONCURRENT_ASYNC_HOOKS)
            self._async_semaphores[loop_id] = sem
        return sem


@dataclass
class HookManager:
    hooks: dict[HookEvent, list[_HookEntry]] = field(default_factory=dict)
    workspace_root: Path | None = None
    allowed_http_hook_urls: tuple[str, ...] | None = None
    http_hook_allowed_env_vars: tuple[str, ...] | None = None
    snapshot: Any | None = None
    registry_fingerprint: str = ""
    _session_runtime: _HookSessionRuntime = field(
        default_factory=_HookSessionRuntime,
        repr=False,
    )
    _last_run_summaries: tuple[dict[str, Any], ...] = ()
    owner_session_id: str = ""
    scope_id: str = ""
    scope_kind: str = ""
    _llm: Any | None = field(default=None, repr=False)
    _tool_registry: Any | None = field(default=None, repr=False)
    _tool_context: Any | None = field(default=None, repr=False)
    _mcp_executor: Any | None = field(default=None, repr=False)

    # Legacy compatibility properties
    @property
    def pre_tool(self) -> list[_HookEntry]:
        return self.hooks.get(HookEvent.PRE_TOOL_USE, [])

    @property
    def post_tool(self) -> list[_HookEntry]:
        return self.hooks.get(HookEvent.POST_TOOL_USE, [])

    @property
    def _async_tasks(self) -> set[asyncio.Task[Any]]:
        return self._session_runtime.async_tasks

    @property
    def _consumed_once_hooks(self) -> set[str]:
        return self._session_runtime.consumed_once_hooks

    @property
    def _inflight_once_hooks(self) -> set[str]:
        return self._session_runtime.inflight_once_hooks

    @property
    def _async_context(self) -> list[HookContext]:
        return self._session_runtime.async_context

    @property
    def _session_started(self) -> bool:
        return self._session_runtime.session_started

    @_session_started.setter
    def _session_started(self, value: bool) -> None:
        self._session_runtime.session_started = bool(value)

    def adopt_session_runtime(self, previous: "HookManager") -> None:
        self._session_runtime = previous._session_runtime
        self.owner_session_id = previous.owner_session_id
        self.scope_id = previous.scope_id
        if previous.scope_kind and not self.scope_kind:
            self.scope_kind = previous.scope_kind

    def fork_for_turn(self, *, workspace_root: Path | None) -> "HookManager":
        """Create one turn-bound manager over the same immutable registry."""

        return HookManager(
            hooks=self.hooks,
            workspace_root=workspace_root,
            allowed_http_hook_urls=self.allowed_http_hook_urls,
            http_hook_allowed_env_vars=self.http_hook_allowed_env_vars,
            snapshot=self.snapshot,
            registry_fingerprint=self.registry_fingerprint,
            _session_runtime=self._session_runtime,
            owner_session_id=self.owner_session_id,
            scope_id=self.scope_id,
            scope_kind=self.scope_kind,
        )

    def fork_for_subagent(self, *, workspace_root: Path | None, session_id: str) -> "HookManager":
        """Give a child thread its own bindings and async hook lifetime."""
        return HookManager(
            hooks=self.hooks,
            workspace_root=workspace_root,
            allowed_http_hook_urls=self.allowed_http_hook_urls,
            http_hook_allowed_env_vars=self.http_hook_allowed_env_vars,
            snapshot=self.snapshot,
            registry_fingerprint=self.registry_fingerprint,
            owner_session_id=session_id,
            scope_id=session_id,
        )

    def for_memory_consolidation(self) -> "HookManager":
        """Keep policy hooks while excluding user, project and plugin hooks."""
        manager = self.fork_for_turn(workspace_root=self.workspace_root)
        excluded = {"user", "project", "session_flags", "plugin"}
        manager.hooks = {
            event: [entry for entry in entries if entry.source not in excluded]
            for event, entries in self.hooks.items()
        }
        manager.bind_runtime(llm=self._llm, tool_registry=self._tool_registry,
                             tool_context=self._tool_context, mcp_executor=self._mcp_executor)
        return manager

    @classmethod
    def from_snapshot(
        cls,
        snapshot: Any,
        *,
        workspace_root: Path | None = None,
    ) -> "HookManager":
        mgr = cls(
            workspace_root=workspace_root,
            allowed_http_hook_urls=snapshot.allowed_http_hook_urls,
            http_hook_allowed_env_vars=snapshot.http_hook_allowed_env_vars,
            snapshot=snapshot,
            registry_fingerprint=snapshot.fingerprint,
        )
        for definition in snapshot.executable_entries:
            try:
                event = HookEvent(definition.event)
            except ValueError:
                continue
            try:
                from backend.hooks.dispatcher import compile_hook_matcher

                matcher = compile_hook_matcher(definition.matcher)
            except re.error as exc:
                logger.warning(
                    "Skipping hook with invalid matcher %r in %s: %s",
                    definition.matcher,
                    definition.source_path,
                    exc,
                )
                continue
            mgr.hooks.setdefault(event, []).append(
                _HookEntry(
                    matcher=matcher,
                    hook_type=definition.handler_type,
                    command=definition.command,
                    prompt=definition.prompt,
                    url=definition.url,
                    server=definition.server,
                    tool=definition.tool,
                    input=dict(definition.input),
                    headers=dict(definition.headers),
                    allowed_env_vars=definition.allowed_env_vars,
                    model=definition.model,
                    condition=definition.condition,
                    once=definition.once,
                    entry_id=definition.key,
                    raw_matcher=definition.matcher or "",
                    run_async=definition.run_async,
                    async_timeout=definition.timeout_seconds,
                    plugin_root=definition.plugin_root,
                    plugin_data_root=definition.plugin_data_root,
                    plugin_id=definition.plugin_id,
                    shell=definition.shell,
                    status_message=definition.status_message,
                    additional_context_limit=definition.additional_context_limit,
                    async_rewake=definition.async_rewake,
                    source_path=definition.source_path,
                    source=definition.source.value,
                    display_order=definition.display_order,
                    env=dict(definition.env),
                    plugin_trust=getattr(definition, "plugin_trust", None),
                )
            )
        return mgr

    @classmethod
    def from_settings(cls, settings: dict[str, Any], workspace_root: Path | None = None) -> "HookManager":
        from backend.hooks.discovery import snapshot_from_settings

        return cls.from_snapshot(
            snapshot_from_settings(settings, workspace_root=workspace_root),
            workspace_root=workspace_root,
        )

    def bind_runtime(
        self,
        *,
        llm: Any,
        tool_registry: Any,
        tool_context: Any,
        mcp_executor: Any | None = None,
    ) -> None:
        self._llm = llm
        self._tool_registry = tool_registry
        self._tool_context = tool_context
        self._mcp_executor = mcp_executor

    def has_hooks(self, event: HookEvent) -> bool:
        return bool(self.hooks.get(event))

    @property
    def pending_async_hooks(self) -> int:
        return len(self._async_tasks)

    async def drain_async_hooks(self) -> None:
        while self._async_tasks:
            tracked = self._async_tasks
            tasks = tuple(tracked)
            await asyncio.gather(*tasks, return_exceptions=True)
            # A completed older generation may have adopted a different
            # session runtime before its callback runs. Drain the set we
            # actually awaited, while retaining newly scheduled work.
            tracked.difference_update(tasks)

    async def finalize_async_hooks(self) -> None:
        """Cancel and drain unfinished session hooks during final teardown."""

        tasks = tuple(self._async_tasks)
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._async_tasks.clear()
        self._inflight_once_hooks.clear()

    def take_async_context(self) -> tuple[HookContext, ...]:
        values = tuple(self._async_context)
        self._async_context.clear()
        return values

    def list_hooks(self) -> dict[str, Any]:
        if self.snapshot is None:
            return {"hooks": [], "warnings": []}
        return self.snapshot.to_payload()

    def preview(
        self,
        event: HookEvent,
        *,
        match_target: str = "",
        env_extras: dict[str, str] | None = None,
    ) -> tuple[dict[str, Any], ...]:
        from backend.hooks.dispatcher import select_handlers
        from backend.hooks.policy import event_policy

        entries = self.hooks.get(event, ())
        if not entries:
            return ()
        condition_matches, policy_aliases, _grant_matches = _prepare_hook_condition_matcher(
            event=event,
            match_target=match_target,
            env_extras=env_extras,
            tool_registry=self._tool_registry,
            has_conditions=any(str(entry.condition or "").strip() for entry in entries),
        )
        selected = select_handlers(
            entries,
            event=event,
            match_target=match_target,
            condition_matches=condition_matches,
            match_aliases=policy_aliases,
        )
        policy = event_policy(event)
        return tuple(
            {
                "key": entry.entry_id,
                "event": hook_event_name(event),
                "handler_type": entry.hook_type,
                "execution_mode": "async" if (entry.run_async or entry.async_rewake) else "sync",
                "scope": policy.scope.value,
                "source": entry.source,
                "source_path": entry.source_path,
                "display_order": entry.display_order,
                "status": "pending",
                "status_message": entry.status_message,
            }
            for entry in selected
        )

    async def run_pre_tool(
        self,
        tool_name: str,
        args: dict[str, Any],
        *,
        tool_call_id: str = "",
        session_id: str = "",
        permission_mode: str = "",
        tool_cwd: str | Path | None = None,
    ) -> HookResult:
        fields = self._tool_env(tool_name, args, tool_cwd=tool_cwd)
        fields["TOOL_CALL_ID"] = tool_call_id
        fields["SESSION_ID"] = session_id
        fields["PERMISSION_MODE"] = permission_mode
        return await self._run_event(
            HookEvent.PRE_TOOL_USE, match_target=tool_name,
            env_extras=fields,
        )

    async def run_post_tool(
        self,
        tool_name: str,
        args: dict[str, Any],
        result_content: Any,
        *,
        tool_call_id: str = "",
        session_id: str = "",
        permission_mode: str = "",
        tool_cwd: str | Path | None = None,
    ) -> HookResult:
        extras = self._tool_env(tool_name, args, tool_cwd=tool_cwd)
        extras["TOOL_CALL_ID"] = tool_call_id
        extras["SESSION_ID"] = session_id
        extras["PERMISSION_MODE"] = permission_mode
        extras["TOOL_RESULT"] = json.dumps(result_content, ensure_ascii=False, separators=(",", ":"))
        return await self._run_event(
            HookEvent.POST_TOOL_USE, match_target=tool_name, env_extras=extras,
        )

    async def run_post_tool_failure(
        self,
        tool_name: str,
        args: dict[str, Any],
        error_content: str,
        *,
        tool_call_id: str = "",
        session_id: str = "",
        permission_mode: str = "",
        tool_cwd: str | Path | None = None,
    ) -> HookResult:
        """Fires when a tool call errors — useful for logging/alerting/telemetry."""
        extras = self._tool_env(tool_name, args, tool_cwd=tool_cwd)
        extras["TOOL_CALL_ID"] = tool_call_id
        extras["SESSION_ID"] = session_id
        extras["PERMISSION_MODE"] = permission_mode
        extras["TOOL_ERROR"] = error_content[:_RESULT_TRUNCATE]
        return await self._run_event(
            HookEvent.POST_TOOL_USE_FAILURE, match_target=tool_name, env_extras=extras,
        )

    async def run_notification(
        self,
        message: str,
        *,
        title: str = "",
        notification_type: str = "",
    ) -> HookResult:
        return await self._run_event(
            HookEvent.NOTIFICATION,
            match_target=notification_type,
            env_extras={
                "NOTIFICATION_MESSAGE": message[:_RESULT_TRUNCATE],
                "NOTIFICATION_TITLE": title,
                "NOTIFICATION_TYPE": notification_type,
            },
        )

    async def run_post_compact(
        self,
        *,
        summary: str = "",
        trigger: str = "auto",
    ) -> HookResult:
        """Fires after context compaction completes (symmetric with pre_compact)."""
        return await self._run_event(
            HookEvent.POST_COMPACT,
            match_target=trigger,
            env_extras={
                "COMPACT_TRIGGER": trigger,
                "COMPACT_SUMMARY": summary[:_RESULT_TRUNCATE],
            },
        )

    async def run_permission_request(
        self,
        tool_name: str,
        args: dict[str, Any],
        *,
        reason: str = "",
        permission_level: str = "",
        tool_call_id: str = "",
        session_id: str = "",
        permission_mode: str = "",
        tool_cwd: str | Path | None = None,
    ) -> HookResult:
        extras = self._tool_env(tool_name, args, tool_cwd=tool_cwd)
        extras["TOOL_CALL_ID"] = tool_call_id
        extras["PERMISSION_REASON"] = reason
        extras["PERMISSION_LEVEL"] = permission_level
        extras["SESSION_ID"] = session_id
        extras["PERMISSION_MODE"] = permission_mode
        return await self._run_event(
            HookEvent.PERMISSION_REQUEST,
            match_target=tool_name,
            env_extras=extras,
        )

    async def run_permission_denied(
        self,
        tool_name: str,
        args: dict[str, Any],
        *,
        reason: str = "",
        permission_level: str = "",
        tool_call_id: str = "",
        session_id: str = "",
        permission_mode: str = "",
        tool_cwd: str | Path | None = None,
    ) -> HookResult:
        extras = self._tool_env(tool_name, args, tool_cwd=tool_cwd)
        extras["TOOL_CALL_ID"] = tool_call_id
        extras["PERMISSION_DENIED_REASON"] = reason
        extras["PERMISSION_LEVEL"] = permission_level
        extras["SESSION_ID"] = session_id
        extras["PERMISSION_MODE"] = permission_mode
        return await self._run_event(
            HookEvent.PERMISSION_DENIED,
            match_target=tool_name,
            env_extras=extras,
        )

    async def run_stop_failure(
        self,
        error: str,
        *,
        error_details: str = "",
        last_assistant_message: str = "",
    ) -> HookResult:
        return await self._run_event(
            HookEvent.STOP_FAILURE,
            match_target=error,
            env_extras={
                "STOP_FAILURE_ERROR": error,
                "STOP_FAILURE_ERROR_DETAILS": error_details[:_RESULT_TRUNCATE],
                "LAST_ASSISTANT_MESSAGE": last_assistant_message[:_DRAFT_TRUNCATE],
            },
        )

    async def run_subagent_start(
        self,
        *,
        subagent_id: str = "",
        agent_type: str = "",
    ) -> HookResult:
        return await self._run_event(
            HookEvent.SUBAGENT_START,
            match_target=agent_type,
            env_extras={
                "SUBAGENT_ID": subagent_id,
                "SUBAGENT_AGENT_TYPE": agent_type,
            },
        )

    async def run_subagent_start_once(self, *, subagent_id: str, agent_type: str) -> HookResult:
        if self._session_started:
            return HookResult()
        self._session_started = True
        return await self.run_subagent_start(subagent_id=subagent_id, agent_type=agent_type)

    async def run_subagent_stop(
        self,
        *,
        subagent_id: str = "",
        agent_type: str = "",
        status: str = "",
        summary: str = "",
        stop_hook_active: bool = False,
    ) -> HookResult:
        return await self._run_event(
            HookEvent.SUBAGENT_STOP,
            match_target=agent_type,
            env_extras={
                "SUBAGENT_ID": subagent_id,
                "SUBAGENT_AGENT_TYPE": agent_type,
                "SUBAGENT_STATUS": status,
                "SUBAGENT_SUMMARY": summary,
                "STOP_HOOK_ACTIVE": "true" if stop_hook_active else "false",
            },
        )

    async def run_teammate_idle(
        self,
        *,
        teammate_name: str = "",
        team_name: str = "",
    ) -> HookResult:
        return await self._run_event(
            HookEvent.TEAMMATE_IDLE,
            match_target="",
            env_extras={
                "TEAMMATE_NAME": teammate_name,
                "TEAM_NAME": team_name,
            },
        )

    async def run_task_created(
        self,
        *,
        task_id: str = "",
        subject: str = "",
        description: str = "",
        teammate_name: str = "",
        team_name: str = "",
    ) -> HookResult:
        return await self._run_event(
            HookEvent.TASK_CREATED,
            match_target="",
            env_extras={
                "TASK_ID": task_id,
                "TASK_SUBJECT": subject,
                "TASK_DESCRIPTION": description[:_RESULT_TRUNCATE],
                "TEAMMATE_NAME": teammate_name,
                "TEAM_NAME": team_name,
            },
        )

    async def run_task_completed(
        self,
        *,
        task_id: str = "",
        subject: str = "",
        description: str = "",
        teammate_name: str = "",
        team_name: str = "",
    ) -> HookResult:
        return await self._run_event(
            HookEvent.TASK_COMPLETED,
            match_target="",
            env_extras={
                "TASK_ID": task_id,
                "TASK_SUBJECT": subject,
                "TASK_DESCRIPTION": description[:_RESULT_TRUNCATE],
                "TEAMMATE_NAME": teammate_name,
                "TEAM_NAME": team_name,
            },
        )

    async def run_elicitation(
        self,
        prompt: str,
        *,
        response: str = "",
        elicitation_id: str = "",
        mcp_server_name: str = "",
        mode: str = "",
        url: str = "",
        requested_schema: dict[str, Any] | None = None,
    ) -> HookResult:
        return await self._run_event(
            HookEvent.ELICITATION,
            match_target=mcp_server_name,
            env_extras={
                "MCP_SERVER_NAME": mcp_server_name,
                "ELICITATION_ID": elicitation_id,
                "ELICITATION_PROMPT": prompt[:_PROMPT_TRUNCATE],
                "ELICITATION_RESPONSE": response[:_RESULT_TRUNCATE],
                "ELICITATION_MODE": mode,
                "ELICITATION_URL": url,
                "ELICITATION_REQUESTED_SCHEMA_JSON": json.dumps(
                    requested_schema, ensure_ascii=False, default=str
                ) if requested_schema is not None else "",
            },
        )

    async def run_elicitation_result(
        self,
        *,
        mcp_server_name: str = "",
        elicitation_id: str = "",
        action: str = "",
        content: dict[str, Any] | None = None,
        mode: str = "",
    ) -> HookResult:
        try:
            content_json = json.dumps(content or {}, ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            content_json = "{}"
        return await self._run_event(
            HookEvent.ELICITATION_RESULT,
            match_target=mcp_server_name,
            env_extras={
                "MCP_SERVER_NAME": mcp_server_name,
                "ELICITATION_ID": elicitation_id,
                "ELICITATION_ACTION": action,
                "ELICITATION_MODE": mode,
                "ELICITATION_CONTENT_JSON": content_json[:_RESULT_TRUNCATE],
            },
        )

    async def run_config_change(
        self,
        *,
        source: str,
        file_path: str = "",
    ) -> HookResult:
        canonical_source = _canonical_config_change_source(source, file_path)
        return await self._run_event(
            HookEvent.CONFIG_CHANGE,
            match_target=canonical_source,
            env_extras={
                "CONFIG_CHANGE_SOURCE": canonical_source,
                "CONFIG_FILE_PATH": file_path,
            },
        )

    async def run_worktree_create(
        self,
        *,
        path: str,
        branch: str = "",
        base: str = "",
    ) -> HookResult:
        return await self._run_event(
            HookEvent.WORKTREE_CREATE,
            match_target=branch or Path(path).name,
            env_extras={
                "WORKTREE_PATH": path,
                "WORKTREE_BRANCH": branch,
                "WORKTREE_BASE": base,
            },
        )

    async def run_worktree_remove(
        self,
        *,
        path: str,
        reason: str = "",
    ) -> HookResult:
        return await self._run_event(
            HookEvent.WORKTREE_REMOVE,
            match_target=path,
            env_extras={
                "WORKTREE_PATH": path,
                "WORKTREE_REMOVE_REASON": reason,
            },
        )

    async def run_instructions_loaded(
        self,
        *,
        file_path: str,
        memory_type: str = "",
        load_reason: str = "",
        trigger_file_path: str = "",
        parent_file_path: str = "",
    ) -> HookResult:
        return await self._run_event(
            HookEvent.INSTRUCTIONS_LOADED,
            match_target=load_reason,
            env_extras={
                "INSTRUCTIONS_FILE_PATH": file_path,
                "INSTRUCTIONS_MEMORY_TYPE": memory_type,
                "INSTRUCTIONS_LOAD_REASON": load_reason,
                "INSTRUCTIONS_TRIGGER_FILE_PATH": trigger_file_path,
                "INSTRUCTIONS_PARENT_FILE_PATH": parent_file_path,
            },
        )

    async def run_cwd_changed(
        self,
        *,
        old_cwd: str,
        new_cwd: str,
    ) -> HookResult:
        return await self._run_event(
            HookEvent.CWD_CHANGED,
            match_target="",
            env_extras={
                "OLD_CWD": old_cwd,
                "NEW_CWD": new_cwd,
            },
        )

    async def run_file_changed(
        self,
        path: str,
        *,
        event: str = "modified",
        tool_name: str = "",
        tool_call_id: str = "",
    ) -> HookResult:
        return await self._run_event(
            HookEvent.FILE_CHANGED,
            match_target=Path(path).name,
            env_extras={
                "FILE_PATH": path,
                "FILE_EVENT": event if event in {"change", "add", "unlink"} else "change",
                "TOOL_NAME": tool_name,
                "TOOL_CALL_ID": tool_call_id,
            },
        )

    async def run_interrupt(
        self, *, turn_id: str, model: str, permission_mode: str, transcript_path: str = "",
    ) -> HookResult:
        return await self._run_event(
            HookEvent.INTERRUPT, match_target="", runtime=self._teardown_runtime(),
            env_extras={
                "SESSION_ID": self.scope_id or self.owner_session_id, "TURN_ID": turn_id,
                "MODEL": model, "PERMISSION_MODE": permission_mode,
                "TRANSCRIPT_PATH": transcript_path,
            },
        )

    async def run_session_end(
        self,
        *,
        session_id: str = "",
        reason: str = "",
    ) -> HookResult:
        # Codex dispatches SessionEnd with the fixed matcher/reason "other".
        del reason
        return await self._run_event(
            HookEvent.SESSION_END,
            match_target="other",
            runtime=self._teardown_runtime(),
            env_extras={
                "SESSION_ID": session_id,
                "SESSION_END_REASON": "other",
            },
        )

    def _teardown_runtime(self) -> Any:
        from backend.hooks.runners import HookRuntimeBindings

        context = (
            replace(self._tool_context, cancel_event=None, deadline_monotonic=None)
            if self._tool_context is not None else None
        )
        return HookRuntimeBindings(
            workspace_root=self.workspace_root, llm=self._llm,
            tool_registry=self._tool_registry, tool_context=context,
            mcp_executor=self._mcp_executor,
        )

    async def run_session_start(self, session_id: str = "", *, source: str = "startup") -> HookResult:
        return await self._run_event(
            HookEvent.SESSION_START,
            match_target=source,
            env_extras={"SESSION_ID": session_id, "SESSION_SOURCE": source},
        )

    async def run_session_start_once(self, session_id: str) -> HookResult:
        """Fire session_start once per session (first agent turn). No-op on
        subsequent turns of the same session."""
        if not session_id:
            return HookResult()
        key = (self.owner_session_id or session_id, session_id)
        if key in _session_hook_managers:
            return HookResult()
        _session_hook_managers[key] = self
        return await self.run_session_start(session_id)

    async def run_user_prompt_submit(self, user_message: str) -> HookResult:
        return await self._run_event(
            HookEvent.USER_PROMPT_SUBMIT, match_target="prompt",
            env_extras={"USER_PROMPT": user_message},
        )

    async def run_pre_model_request(self) -> HookResult:
        return await self._run_event(
            HookEvent.PRE_MODEL_REQUEST, match_target="", runtime=self._teardown_runtime(),
        )

    def has_synchronous_post_model_request(self) -> bool:
        return any(not entry.run_async for entry in self.hooks.get(HookEvent.POST_MODEL_REQUEST, ()))

    def schedule_post_model_request(
        self, *, status: str, error: str | None, token_usage: dict[str, int] | None,
        on_complete: Callable[[HookResult], Awaitable[None]] | None = None,
    ) -> asyncio.Task[Any] | None:
        if not self.has_hooks(HookEvent.POST_MODEL_REQUEST):
            return None

        runtime = self._teardown_runtime()
        env_extras = {
            "MODEL_REQUEST_STATUS": status,
            "MODEL_REQUEST_ERROR": error or "",
            "MODEL_REQUEST_USAGE": json.dumps(token_usage),
        }

        async def _run_post() -> HookResult:
            result = await self._run_event(
                HookEvent.POST_MODEL_REQUEST, match_target="", runtime=runtime, env_extras=env_extras,
            )
            if on_complete is not None:
                await on_complete(result)
            return result

        task = asyncio.create_task(_run_post(), name="hook:post_model_request")
        self._track_async_task(task, HookEvent.POST_MODEL_REQUEST)
        return task

    async def run_pre_compact(
        self,
        *,
        trigger: str = "auto",
        custom_instructions: str = "",
    ) -> HookResult:
        return await self._run_event(
            HookEvent.PRE_COMPACT,
            match_target=trigger,
            env_extras={
                "COMPACT_TRIGGER": trigger,
                "COMPACT_CUSTOM_INSTRUCTIONS": custom_instructions[:_PROMPT_TRUNCATE],
            },
        )

    async def run_stop(
        self,
        user_message: str,
        draft_reply: str,
        tool_results: list[Any] | None = None,
        stop_hook_active: bool = False,
    ) -> HookResult:
        del user_message, tool_results
        extras: dict[str, str] = {
            "DRAFT_REPLY": draft_reply,
            "STOP_HOOK_ACTIVE": "true" if stop_hook_active else "false",
        }
        return await self._run_event(
            HookEvent.STOP, match_target="stop", env_extras=extras,
        )

    async def _run_event(
        self,
        event: HookEvent,
        *,
        match_target: str,
        env_extras: dict[str, str] | None = None,
        runtime: Any | None = None,
    ) -> HookResult:
        entries = self.hooks.get(event, [])
        if not entries:
            return HookResult()

        from backend.hooks.dispatcher import execute_handlers, select_handlers
        from backend.hooks.reducer import reduce_hook_executions

        condition_matches, policy_aliases, grant_matches = _prepare_hook_condition_matcher(
            event=event,
            match_target=match_target,
            env_extras=env_extras,
            tool_registry=self._tool_registry,
            has_conditions=any(str(entry.condition or "").strip() for entry in entries),
        )
        selected = select_handlers(
            entries,
            event=event,
            match_target=match_target,
            condition_matches=condition_matches,
            match_aliases=policy_aliases,
        )
        synchronous: list[_HookEntry] = []
        for entry in selected:
            if entry.once:
                if (
                    entry.entry_id in self._consumed_once_hooks
                    or entry.entry_id in self._inflight_once_hooks
                ):
                    continue
                self._inflight_once_hooks.add(entry.entry_id)
            if entry.run_async or entry.async_rewake:
                self._schedule_async_hook(entry, event, env_extras, runtime=runtime)
            else:
                synchronous.append(entry)

        if not synchronous:
            return HookResult()
        from backend.agent.turn_trace import turn_trace_shared

        hook_trace = turn_trace_shared(
            "turn[{}]".format(
                getattr(getattr(runtime, "tool_context", None), "conversation_id", "") or ""
            )
        )
        hook_trace.mark("hooks.selected[{}]={}".format(len(synchronous), ",".join(entry.entry_id for entry in synchronous)[:160]))
        active_tool_context = runtime.tool_context if runtime is not None else self._tool_context
        sync_run_ids: dict[str, tuple[str, int]] = {}
        for entry in synchronous:
            run_id = f"hook_{uuid4().hex[:12]}"
            started_sec = int(time.time())
            sync_run_ids[entry.entry_id] = (run_id, started_sec)
            await _emit_hook_lifecycle_event(
                "hook.started",
                _to_v2_hook_run_summary(
                    run_id=run_id,
                    entry=entry,
                    event=event,
                    status="running",
                    started_at=started_sec,
                ),
                tool_context=active_tool_context,
            )
        try:
            hook_trace.mark("hooks.execute.start")
            executions = await execute_handlers(
                synchronous,
                lambda entry: self._execute_entry(entry, event, env_extras, runtime=runtime),
                permission_grant_allowed=grant_matches,
            )
        except asyncio.CancelledError:
            completed_sec = int(time.time())
            for entry in synchronous:
                if entry.once:
                    self._inflight_once_hooks.discard(entry.entry_id)
                run_id, started_sec = sync_run_ids.get(entry.entry_id, (f"hook_{uuid4().hex[:12]}", completed_sec))
                await _emit_hook_lifecycle_event(
                    "hook.completed",
                    _to_v2_hook_run_summary(
                        run_id=run_id,
                        entry=entry,
                        event=event,
                        status="stopped",
                        started_at=started_sec,
                        completed_at=completed_sec,
                        duration_ms=max(0, (completed_sec - started_sec) * 1000),
                    ),
                    tool_context=active_tool_context,
                )
            raise

        hook_trace.mark("hooks.execute.done")
        reduction = reduce_hook_executions(
            event,
            executions,
            expected_event_name=hook_event_name(event),
        )
        completed_sec = int(time.time())
        summary_by_key = {
            str(item.get("key") or ""): item
            for item in (reduction.run_summaries or ())
            if isinstance(item, dict)
        }
        for execution in executions:
            entry = execution.entry
            run_id, started_sec = sync_run_ids.get(entry.entry_id, (f"hook_{uuid4().hex[:12]}", completed_sec))
            summary_row = summary_by_key.get(entry.entry_id) or {}
            row_status = str(summary_row.get("status") or ("completed" if execution.exit_code == 0 else "failed"))
            if reduction.blocked and row_status == "completed":
                row_status = "blocked"
            entries_out: list[dict[str, str]] = []
            err_text = str(summary_row.get("error") or summary_row.get("stderr") or "").strip()
            if event == HookEvent.USER_PROMPT_SUBMIT and row_status == "blocked" and err_text:
                entries_out.append({"kind": "feedback", "text": err_text})
            elif err_text:
                entries_out.append({"kind": "error" if row_status == "failed" else "warning", "text": err_text})
            elif reduction.feedback and row_status == "blocked":
                entries_out.append({"kind": "feedback", "text": str(reduction.feedback)})
            elif reduction.stop_reason and row_status == "stopped":
                entries_out.append({"kind": "stop", "text": str(reduction.stop_reason)})
            await _emit_hook_lifecycle_event(
                "hook.completed",
                _to_v2_hook_run_summary(
                    run_id=run_id,
                    entry=entry,
                    event=event,
                    status=row_status,
                    started_at=started_sec,
                    completed_at=completed_sec,
                    duration_ms=int(execution.duration_ms),
                    entries=entries_out,
                ),
                tool_context=active_tool_context,
            )
        from backend.hooks.reducer import execution_succeeded_for_once

        for execution in executions:
            entry = execution.entry
            if not entry.once:
                continue
            self._inflight_once_hooks.discard(entry.entry_id)
            if execution_succeeded_for_once(
                event,
                execution,
                expected_event_name=hook_event_name(event),
            ) and not (event == HookEvent.WORKTREE_CREATE and reduction.failed):
                self._consumed_once_hooks.add(entry.entry_id)
        self._last_run_summaries = reduction.run_summaries
        tool_context = runtime.tool_context if runtime is not None else self._tool_context
        additional_contexts = await self._materialize_context(reduction, tool_context)
        return HookResult(
            blocked=reduction.blocked,
            failed=reduction.failed,
            message=reduction.message,
            feedback=reduction.feedback,
            stdout=reduction.stdout,
            errors=reduction.errors,
            permission_decision=reduction.permission_decision,
            permission_decision_reason=reduction.permission_decision_reason,
            additional_contexts=additional_contexts,
            custom_instructions=reduction.custom_instructions,
            updated_input=reduction.updated_input,
            updated_mcp_tool_output=reduction.updated_mcp_tool_output,
            retry=reduction.retry,
            prevent_continuation=reduction.prevent_continuation,
            stop_reason=reduction.stop_reason,
            system_message=reduction.system_message,
            initial_user_message=reduction.initial_user_message,
            watch_paths=reduction.watch_paths,
            worktree_path=reduction.worktree_path,
            elicitation_action=reduction.elicitation_action,
            elicitation_content=reduction.elicitation_content,
            run_summaries=reduction.run_summaries,
        )

    async def _materialize_context(self, reduction: Any, tool_context: Any | None) -> tuple[HookContext, ...]:
        from backend.hooks.task_output import spill_hook_context

        conversation_id = str(getattr(tool_context, "conversation_id", "") or self.scope_id)
        workspace_root = getattr(tool_context, "workspace_root", None) or self.workspace_root
        contexts = []
        for context, entry in reduction.additional_context_items:
            text = await spill_hook_context(context.text, entry,
                conversation_id=conversation_id, workspace_root=workspace_root)
            contexts.append(replace(context, text=text))
        return tuple(contexts)

    async def _execute_entry(
        self,
        entry: _HookEntry,
        event: HookEvent,
        env_extras: dict[str, str] | None,
        *,
        runtime: Any | None = None,
    ) -> Any:
        from backend.hooks.runners import HookRuntimeBindings, execute_hook

        resolved_runtime = runtime or HookRuntimeBindings(
            workspace_root=self.workspace_root,
            llm=self._llm,
            tool_registry=self._tool_registry,
            tool_context=self._tool_context,
            allowed_http_hook_urls=self.allowed_http_hook_urls,
            http_hook_allowed_env_vars=self.http_hook_allowed_env_vars,
            mcp_executor=self._mcp_executor,
        )
        hook_fields = dict(env_extras or {})
        tool_context = resolved_runtime.tool_context
        metadata = getattr(tool_context, "metadata", {}) if tool_context is not None else {}
        if isinstance(metadata, dict):
            hook_fields["SESSION_ID"] = str(
                self.scope_id or metadata.get("hook_session_id")
                or getattr(tool_context, "conversation_id", "") or hook_fields.get("SESSION_ID")
                or metadata.get("conversation_id") or getattr(tool_context, "session_id", "")
                or metadata.get("session_id") or ""
            )
            hook_fields.setdefault("TRANSCRIPT_PATH", str(metadata.get("transcript_path") or ""))
            hook_fields.setdefault("AGENT_ID", str(metadata.get("agent_id") or ""))
            hook_fields.setdefault("AGENT_TYPE", str(metadata.get("agent_type") or ""))
            hook_fields.setdefault("TURN_ID", str(getattr(tool_context, "turn_id", "") or metadata.get("turn_id") or ""))
            run_context = getattr(tool_context, "run_context", None)
            if event == HookEvent.USER_PROMPT_SUBMIT and getattr(run_context, "app_server_message_phases", False):
                # hook_runtime.rs::inspect_pending_input and session/mod.rs::hook_transcript_path
                # expose the same materialized thread log as the Interrupt hook.
                # Ephemeral threads have no journal and never borrow a caller path.
                journal = run_context.execution_journal
                hook_fields["TRANSCRIPT_PATH"] = str(journal.path) if journal is not None else ""
            model_snapshot = getattr(tool_context, "model_execution", None)
            if model_snapshot is None and run_context is not None:
                model_snapshot = run_context.active_model_execution or run_context.model_execution
            hook_fields.setdefault("MODEL", model_snapshot.model if model_snapshot is not None else str(metadata.get("model") or ""))
            permission = getattr(tool_context, "permission", None)
            if permission is not None:
                hook_fields["PERMISSION_MODE"] = "bypassPermissions" if permission.approval_policy == "never" else "default"
            elif hook_fields.get("PERMISSION_MODE") not in {"default", "bypassPermissions"}:
                hook_fields["PERMISSION_MODE"] = "bypassPermissions" if hook_fields.get("PERMISSION_MODE") == "bypass" else "default"
        hook_input = _hook_input(event, hook_fields, self.workspace_root)
        # Keeping command-hook JSON ASCII avoids PowerShell/Git
        # Bash code-page reinterpretation on Windows.
        json_input = json.dumps(hook_input, ensure_ascii=True, default=str)
        return await execute_hook(
            entry,
            event=event,
            json_input=json_input,
            event_name=hook_event_name(event),
            runtime=resolved_runtime,
            substitute_arguments=_substitute_hook_arguments,
            parse_verdict=_hook_verdict,
        )

    def _schedule_async_hook(
        self,
        entry: _HookEntry,
        event: HookEvent,
        env_extras: dict[str, str] | None,
        *, runtime: Any | None = None,
    ) -> None:
        from uuid import uuid4

        from backend.hooks.runners import HookRuntimeBindings

        # Snapshot the turn binding before scheduling.  HookManager config
        # generations share async session state, but an old process
        # must never read the LLM/tool context that a later turn bound.
        runtime = runtime or HookRuntimeBindings(
            workspace_root=self.workspace_root,
            llm=self._llm,
            tool_registry=self._tool_registry,
            tool_context=self._tool_context,
            allowed_http_hook_urls=self.allowed_http_hook_urls,
            http_hook_allowed_env_vars=self.http_hook_allowed_env_vars,
            mcp_executor=self._mcp_executor,
        )
        task = asyncio.create_task(
            self._run_async_entry(
                f"async_hook_{uuid4().hex}",
                entry,
                event,
                dict(env_extras or {}),
                runtime=runtime,
            ),
            name=f"hook:{event.value}:{entry.raw_matcher or '*'}",
        )
        if entry.hook_type == "prompt" and not entry.model:
            owner = getattr(runtime.tool_context, "run_context", None)
            if owner is not None:
                owner.retain_lifecycle_task(task, label="async_prompt_hook", llm=runtime.llm)
        self._track_async_task(task, event)

    def _track_async_task(
        self,
        task: asyncio.Task[Any],
        event: HookEvent,
    ) -> None:
        tracked = self._async_tasks
        tracked.add(task)

        def _done(done: asyncio.Task[Any]) -> None:
            tracked.discard(done)
            if done.cancelled():
                return
            try:
                done.result()
            except Exception as exc:
                logger.warning("Async hook failed for event %s: %s", event.value, exc)

        task.add_done_callback(_done)

    async def _run_async_entry(
        self,
        process_id: str,
        entry: _HookEntry,
        event: HookEvent,
        env_extras: dict[str, str] | None,
        *,
        runtime: Any,
    ) -> None:
        started_sec = int(time.time())
        started_mono = time.monotonic()
        await _emit_hook_lifecycle_event(
            "hook.started",
            _to_v2_hook_run_summary(
                run_id=process_id,
                entry=entry,
                event=event,
                status="running",
                started_at=started_sec,
            ),
            tool_context=runtime.tool_context,
        )
        try:
            async with self._session_runtime.async_semaphore():
                result = await self._execute_entry(
                    entry,
                    event,
                    env_extras,
                    runtime=runtime,
                )
        except asyncio.CancelledError:
            if entry.once:
                self._inflight_once_hooks.discard(entry.entry_id)
            completed_sec = int(time.time())
            await _emit_hook_lifecycle_event(
                "hook.completed",
                _to_v2_hook_run_summary(
                    run_id=process_id,
                    entry=entry,
                    event=event,
                    status="stopped",
                    started_at=started_sec,
                    completed_at=completed_sec,
                    duration_ms=int((time.monotonic() - started_mono) * 1000),
                    entries=[{"kind": "stop", "text": "Hook cancelled"}],
                ),
                tool_context=runtime.tool_context,
            )
            await _emit_async_hook_response(
                process_id=process_id,
                entry=entry,
                event=event,
                stdout="",
                stderr="Hook cancelled",
                exit_code=1,
                outcome="cancelled",
                tool_context=runtime.tool_context,
            )
            raise
        except Exception as exc:
            if entry.once:
                self._inflight_once_hooks.discard(entry.entry_id)
            completed_sec = int(time.time())
            await _emit_hook_lifecycle_event(
                "hook.completed",
                _to_v2_hook_run_summary(
                    run_id=process_id,
                    entry=entry,
                    event=event,
                    status="failed",
                    started_at=started_sec,
                    completed_at=completed_sec,
                    duration_ms=int((time.monotonic() - started_mono) * 1000),
                    entries=[{"kind": "error", "text": str(exc)}],
                ),
                tool_context=runtime.tool_context,
            )
            await _emit_async_hook_response(
                process_id=process_id,
                entry=entry,
                event=event,
                stdout="",
                stderr=str(exc),
                exit_code=1,
                outcome="error",
                tool_context=runtime.tool_context,
            )
            raise

        completed_sec = int(time.time())
        duration_ms = int((time.monotonic() - started_mono) * 1000)
        await _emit_hook_lifecycle_event(
            "hook.completed",
            _to_v2_hook_run_summary(
                run_id=process_id,
                entry=entry,
                event=event,
                status="completed" if result.exit_code == 0 else "failed",
                started_at=started_sec,
                completed_at=completed_sec,
                duration_ms=duration_ms,
                entries=([{"kind": "error", "text": str(result.stderr).strip()}] if result.exit_code != 0 and str(result.stderr).strip() else []),
            ),
            tool_context=runtime.tool_context,
        )
        await self._complete_async_entry(
            process_id,
            entry,
            event,
            result.stdout,
            result.stderr,
            result.exit_code,
            runtime=runtime,
            semantic_stdout=result.semantic_stdout,
            context_metadata=result.context_metadata,
        )

    async def _complete_async_entry(
        self,
        process_id: str,
        entry: _HookEntry,
        event: HookEvent,
        stdout: str,
        stderr: str,
        exit_code: int,
        *,
        runtime: Any,
        context_metadata: dict[str, Any],
        semantic_stdout: str | None = None,
    ) -> None:
        from backend.hooks.reducer import _CODEX_EVENTS

        if event.value in _CODEX_EVENTS | {"interrupt", "pre_compact", "post_compact"}:
            from backend.hooks.dispatcher import HookExecution
            from backend.hooks.reducer import reduce_hook_executions

            execution = HookExecution(
                entry=entry, stdout=stdout, stderr=stderr, exit_code=exit_code,
                configured_order=0, completion_order=0, duration_ms=0,
                semantic_stdout=semantic_stdout,
                context_metadata=context_metadata,
            )
            reduction = reduce_hook_executions(
                event, [execution], expected_event_name=hook_event_name(event),
            )
            if entry.once:
                self._inflight_once_hooks.discard(entry.entry_id)
                if not reduction.failed:
                    self._consumed_once_hooks.add(entry.entry_id)
            if reduction.additional_context_items and not entry.async_rewake:
                self._async_context.extend(await self._materialize_context(reduction, runtime.tool_context))
            await _emit_async_hook_response(
                process_id=process_id, entry=entry, event=event,
                stdout=reduction.stdout or reduction.system_message,
                stderr="\n".join(dict.fromkeys(part for part in (stderr, *reduction.errors) if part)),
                exit_code=exit_code,
                outcome="error" if reduction.failed else "success",
                tool_context=runtime.tool_context,
            )
            if entry.async_rewake and exit_code == 2:
                self._enqueue_async_rewake(process_id, entry, event, stderr or stdout, tool_context=runtime.tool_context)
            return

        visible_stdout, response = _async_hook_stdout(
            semantic_stdout if semantic_stdout is not None else stdout
        )
        if semantic_stdout is not None:
            visible_stdout = "" if response is not None and response.get("suppress_output") is True else stdout
        semantic_stdout = (
            json.dumps(response, ensure_ascii=False)
            if response is not None
            else visible_stdout
        )
        if entry.once:
            self._inflight_once_hooks.discard(entry.entry_id)
            from backend.hooks.reducer import execution_succeeded_for_once
            from backend.hooks.dispatcher import HookExecution

            synthetic = HookExecution(
                entry=entry,
                stdout=semantic_stdout,
                stderr=stderr,
                exit_code=exit_code,
                configured_order=0,
                completion_order=0,
                duration_ms=0,
                context_metadata=context_metadata,
            )
            if execution_succeeded_for_once(
                event,
                synthetic,
                expected_event_name=hook_event_name(event),
            ):
                self._consumed_once_hooks.add(entry.entry_id)
        # Regular async hooks enter MiniCode's async registry and are attached
        # to the next model query even when their process exits non-zero.  An
        # asyncRewake hook deliberately bypasses that registry and only wakes
        # the model for exit code 2.
        if not entry.async_rewake and stdout:
            from backend.hooks.reducer import HookReduction

            contexts = _async_hook_context_messages(stdout, entry,
                context_metadata=context_metadata, response=response)
            reduction = HookReduction(additional_context_items=tuple((context, entry) for context in contexts))
            self._async_context.extend(await self._materialize_context(reduction, runtime.tool_context))
        await _emit_async_hook_response(
            process_id=process_id,
            entry=entry,
            event=event,
            stdout=visible_stdout,
            stderr=stderr,
            exit_code=exit_code,
            outcome="success" if exit_code == 0 else "error",
            tool_context=runtime.tool_context,
        )
        if entry.async_rewake and exit_code == 2:
            self._enqueue_async_rewake(
                process_id,
                entry,
                event,
                stderr or stdout,
                tool_context=runtime.tool_context,
            )
        if exit_code not in (0, None):
            logger.warning(
                "Async hook exited %d for event %s: stdout=%s stderr=%s",
                exit_code,
                event.value,
                visible_stdout[:200],
                stderr[:200],
            )

    def _enqueue_async_rewake(
        self,
        process_id: str,
        entry: _HookEntry,
        event: HookEvent,
        content: str,
        *,
        tool_context: Any | None,
    ) -> None:
        from backend.agent.parent_notification_outbox import enqueue_parent_notification

        metadata = getattr(tool_context, "metadata", {}) if tool_context is not None else {}
        parent_run_id = str(metadata.get("run_id") or "").strip()
        conversation_id = str(getattr(tool_context, "conversation_id", "") or "").strip()
        if not parent_run_id and not conversation_id:
            logger.warning(
                "asyncRewake hook %s completed without a parent run/conversation scope",
                entry.entry_id,
            )
            return
        run_context = getattr(tool_context, "run_context", None)
        runtime = run_context.agent_runtime if run_context is not None else None
        blocking_message = (
            f'{hook_event_name(event)} hook blocking error from command "{entry.command}": '
            f"{str(content or 'Hook blocked event')}"
        )
        enqueue_parent_notification(
            parent_run_id=parent_run_id,
            conversation_id=conversation_id,
            session_id=str(
                getattr(tool_context, "session_id", "") or metadata.get("session_id") or ""
            ).strip(),
            subagent_id=f"hook:{entry.entry_id}",
            kind="async_hook",
            payload={
                "status": "blocked",
                "content": blocking_message,
                "hook_id": entry.entry_id,
                "event": hook_event_name(event),
                "command": entry.command,
                "plugin_id": entry.plugin_id,
            },
            idempotency_key=f"async_hook:{process_id}",
            base_dir=getattr(runtime, "_outbox_root", None),
        )

    def _tool_env(
        self,
        tool_name: str,
        args: dict[str, Any],
        *,
        tool_cwd: str | Path | None = None,
    ) -> dict[str, str]:
        env: dict[str, str] = {"TOOL_NAME": tool_name}
        try:
            env["TOOL_ARGS_JSON"] = json.dumps(args, ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            env["TOOL_ARGS_JSON"] = "{}"
        path_arg = args.get("path") or args.get("file_path") or args.get("directory")
        if isinstance(path_arg, str):
            env["TOOL_PATH"] = path_arg
        raw_tool_cwd: str | Path | None = (
            tool_cwd
            if (isinstance(tool_cwd, Path) or (isinstance(tool_cwd, str) and tool_cwd.strip()))
            else (args.get("workdir") or args.get("cwd"))
        )
        if isinstance(raw_tool_cwd, Path):
            raw_tool_cwd_str = str(raw_tool_cwd).strip()
        elif isinstance(raw_tool_cwd, str):
            raw_tool_cwd_str = raw_tool_cwd.strip()
        else:
            raw_tool_cwd_str = ""
        if raw_tool_cwd_str:
            candidate = Path(raw_tool_cwd_str).expanduser()
            if not candidate.is_absolute() and self.workspace_root is not None:
                candidate = self.workspace_root / candidate
            env["TOOL_CWD"] = os.path.normpath(str(candidate))
        return env

_active_manager: HookManager | None = None
_session_hook_managers: dict[tuple[str, str], HookManager] = {}


def get_hook_manager() -> HookManager | None:
    return _active_manager


def get_hook_manager_for_session(
    session_id: str, *, owner_session_id: str = "",
) -> HookManager | None:
    clean_session_id = str(session_id or "").strip()
    clean_owner = str(owner_session_id or "").strip() or clean_session_id
    return _session_hook_managers.get((clean_owner, clean_session_id)) if clean_session_id else None


def register_hook_manager_for_session(
    session_id: str,
    manager: HookManager,
    *,
    owner_session_id: str = "",
    scope_kind: str = "",
) -> None:
    clean_session_id = str(session_id or "").strip()
    if clean_session_id:
        clean_owner = str(owner_session_id or "").strip() or clean_session_id
        manager.scope_id = clean_session_id
        manager.owner_session_id = clean_owner
        if scope_kind:
            manager.scope_kind = scope_kind
        _session_hook_managers[(clean_owner, clean_session_id)] = manager


def iter_hook_managers_for_owner(
    session_id: str,
) -> tuple[tuple[str, HookManager], ...]:
    """Snapshot conversation hook registries owned by one websocket session."""

    clean_owner = str(session_id or "").strip()
    if not clean_owner:
        return ()
    return tuple(
        (scope_id, manager)
        for (owner_id, scope_id), manager in _session_hook_managers.items()
        if owner_id == clean_owner
    )


def _release_hook_manager_for_owner(session_id: str, manager: HookManager) -> None:
    """Detach aliases only after this session runtime has actually finalized."""

    for key, current in tuple(_session_hook_managers.items()):
        if (
            key[0] == session_id
            and current._session_runtime is manager._session_runtime
        ):
            _session_hook_managers.pop(key)


def set_hook_manager(manager: HookManager | None) -> None:
    global _active_manager
    _active_manager = manager
