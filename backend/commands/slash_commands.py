from __future__ import annotations

import logging
import re
import shlex
from pathlib import Path
from typing import TYPE_CHECKING, Any, Awaitable, Callable

from backend.commands.catalog import get_composer_command_catalog
from backend.commands.registry import slash_conversation_id

if TYPE_CHECKING:
    from backend.ws.handler import WebSocketSession


logger = logging.getLogger(__name__)

SlashHandler = Callable[["WebSocketSession", str, Any], Awaitable[tuple[bool, str]]]

_PERMISSION_MODE_TOKENS = {"plan", "confirm", "auto", "bypass"}

_EFFORT_ALIASES = {
    "none": "none",
    "minimal": "minimal",
    "min": "minimal",
    "low": "low",
    "medium": "medium",
    "med": "medium",
    "high": "high",
    "xhigh": "xhigh",
    "x-high": "xhigh",
    "extra-high": "xhigh",
    "extra_high": "xhigh",
    "max": "max",
    "maximum": "max",
    "ultra": "ultra",
}

_PERMISSION_LEVEL_ALIASES = {
    "confirm": "confirm",
    "diff": "diff",
    "diff_review": "diff",
    "diffreview": "diff",
    "deny": "deny",
    "always_deny": "deny",
    "block": "deny",
}

_MEMORY_MODE_ALIASES = {
    "enabled": "enabled",
    "enable": "enabled",
    "on": "enabled",
    "disabled": "disabled",
    "disable": "disabled",
    "off": "disabled",
}


def _split_args(arg: str) -> list[str]:
    raw = str(arg or "").strip()
    if not raw:
        return []
    try:
        # CC uses shell-quote parsing so quoted command arguments remain one
        # indexed value. shlex provides the same quoting behavior here; on an
        # incomplete quote both implementations fall back to whitespace split.
        return [token for token in shlex.split(raw, posix=True) if token]
    except ValueError:
        return [token for token in raw.split() if token]


def _normalize_permission_mode(token: str) -> str | None:
    normalized = str(token or "").strip().lower()
    return normalized if normalized in _PERMISSION_MODE_TOKENS else None


def _normalize_permission_level(token: str) -> str | None:
    return _PERMISSION_LEVEL_ALIASES.get(str(token or "").strip().lower())


def _normalize_memory_mode(token: str) -> str | None:
    return _MEMORY_MODE_ALIASES.get(str(token or "").strip().lower())


def _normalize_effort(token: str) -> str | None:
    normalized = str(token or "").strip().lower()
    if not normalized:
        return None
    # Codex accepts model-defined effort strings. The config service still
    # rejects any value the active model did not explicitly advertise.
    return _EFFORT_ALIASES.get(normalized, normalized)


async def _handle_conversation_export(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = arg, attachments
    from backend.ws.handlers.conversation import handle_conversation_export

    await handle_conversation_export(
        ws,
        {"conversation_id": slash_conversation_id() or ws.active_conversation_id},
    )
    return True, ""


def _active_conversation_id(ws: "WebSocketSession") -> str | None:
    target = slash_conversation_id()
    if target:
        return target
    if ws.active_conversation_id:
        return ws.active_conversation_id
    ws._ensure_active_conversation()
    return ws.active_conversation_id


async def _dispatch_command(
    ws: "WebSocketSession", command_type: str, payload: dict[str, Any]
) -> bool:
    conversation_id = slash_conversation_id()
    if conversation_id and command_type != "conversation.create":
        payload["conversation_id"] = conversation_id
    return await ws.command_registry.dispatch(command_type, payload)


async def _emit_usage_warning(ws: "WebSocketSession", command: str, usage: str) -> None:
    await ws.emit_command_result(command, usage, level="warning")


async def _emit_command_unavailable(ws: "WebSocketSession", command: str) -> None:
    await ws.emit_command_result(
        command,
        f"Command '/{command}' is unavailable in this runtime.",
        level="error",
    )


async def _apply_permission_mode(
    ws: "WebSocketSession",
    *,
    command: str,
    mode: str,
    source: str,
) -> bool:
    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    handled = await _dispatch_command(
        ws,
        "conversation.permission_mode.set",
        {
            "mode": mode,
            "source": source,
            "conversation_id": conversation_id,
        },
    )
    if not handled:
        await _emit_command_unavailable(ws, command)
        return False
    if conversation_id and conversation_id != ws.active_conversation_id:
        conversation = ws.conversation_repo.get_conversation(conversation_id)
        return conversation is not None and conversation.permission_mode == mode
    return ws.permission_context.mode == mode


async def _handle_new(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = attachments
    tokens = _split_args(arg)
    if tokens:
        await _emit_usage_warning(ws, "new", "Usage: /new")
        return True, ""

    handled = await _dispatch_command(
        ws,
        "conversation.create",
        {
            "source": "slash:/new",
        },
    )
    if not handled:
        await _emit_command_unavailable(ws, "new")
        return True, ""

    return True, ""


async def _handle_clear(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = arg
    _ = attachments
    handled = await _dispatch_command(
        ws,
        "conversation.clear",
        {
            "conversation_id": slash_conversation_id() or ws.active_conversation_id or "",
            "source": "slash:/clear",
        },
    )
    if not handled:
        await _emit_command_unavailable(ws, "clear")
        return True, ""

    # handle_conversation_clear owns the outcome: it emits its own success and
    # returns True on five distinct failure branches too. Emitting success here
    # overwrote a refusal in the durable activity trace (both entries share the
    # id "command-result-clear", and appendAgentProgress replaces in place).
    return True, ""


async def _handle_permissions(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    tokens = _split_args(arg)
    if not tokens:
        await _dispatch_command(
            ws,
            "session.permissions.inspect",
            {"source": "slash:/permissions"},
        )
        return True, ""

    first = tokens[0].lower()
    maybe_mode = _normalize_permission_mode(first)
    if maybe_mode is not None:
        remainder = " ".join(tokens[1:]).strip()
        success = await _apply_permission_mode(
            ws,
            command="permissions",
            mode=maybe_mode,
            source="slash:/permissions",
        )
        if not success:
            return True, ""
        if remainder or attachments:
            return False, remainder
        return True, ""

    if first != "rules":
        await _emit_usage_warning(
            ws,
            "permissions",
            "Usage: /permissions [default|confirm|auto] | /permissions rules [list|add|remove]",
        )
        return True, ""

    if len(tokens) == 1 or tokens[1].lower() == "list":
        payload: dict[str, Any] = {"source": "slash:/permissions"}
        conversation_id = _active_conversation_id(ws)
        if conversation_id:
            payload["conversation_id"] = conversation_id
        await _dispatch_command(ws, "conversation.permission.rules.list", payload)
        return True, ""

    action = tokens[1].lower()
    if action == "add":
        if len(tokens) < 4:
            await _emit_usage_warning(
                ws,
                "permissions",
                "Usage: /permissions rules add deny <pattern> | /permissions rules add override <pattern> <confirm|diff|deny>",
            )
            return True, ""

        kind = tokens[2].lower()
        conversation_id = _active_conversation_id(ws)
        payload = {
            "rule_kind": kind,
            "source": "slash:/permissions",
        }
        if conversation_id:
            payload["conversation_id"] = conversation_id

        if kind == "deny":
            pattern = " ".join(tokens[3:]).strip()
            if not pattern:
                await _emit_usage_warning(
                    ws,
                    "permissions",
                    "Usage: /permissions rules add deny <pattern>",
                )
                return True, ""
            payload["pattern"] = pattern
            await _dispatch_command(ws, "conversation.permission.rules.add", payload)
            return True, ""

        if kind == "override":
            if len(tokens) < 5:
                await _emit_usage_warning(
                    ws,
                    "permissions",
                    "Usage: /permissions rules add override <pattern> <confirm|diff|deny>",
                )
                return True, ""
            level = _normalize_permission_level(tokens[4])
            if level is None:
                await _emit_usage_warning(
                    ws,
                    "permissions",
                    "Usage: /permissions rules add override <pattern> <confirm|diff|deny>",
                )
                return True, ""
            payload["pattern"] = tokens[3]
            payload["level"] = level
            await _dispatch_command(ws, "conversation.permission.rules.add", payload)
            return True, ""

        await _emit_usage_warning(
            ws,
            "permissions",
            "Usage: /permissions rules add deny <pattern> | /permissions rules add override <pattern> <confirm|diff|deny>",
        )
        return True, ""

    if action == "remove":
        if len(tokens) < 4:
            await _emit_usage_warning(
                ws,
                "permissions",
                "Usage: /permissions rules remove <deny|override> <pattern>",
            )
            return True, ""
        kind = tokens[2].lower()
        if kind not in {"deny", "override"}:
            await _emit_usage_warning(
                ws,
                "permissions",
                "Usage: /permissions rules remove <deny|override> <pattern>",
            )
            return True, ""
        pattern = " ".join(tokens[3:]).strip()
        if not pattern:
            await _emit_usage_warning(
                ws,
                "permissions",
                "Usage: /permissions rules remove <deny|override> <pattern>",
            )
            return True, ""

        payload: dict[str, Any] = {
            "rule_kind": kind,
            "pattern": pattern,
            "source": "slash:/permissions",
        }
        conversation_id = _active_conversation_id(ws)
        if conversation_id:
            payload["conversation_id"] = conversation_id
        await _dispatch_command(ws, "conversation.permission.rules.remove", payload)
        return True, ""

    await _emit_usage_warning(
        ws,
        "permissions",
        "Usage: /permissions rules [list|add|remove]",
    )
    return True, ""


async def _handle_memory(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = attachments
    conversation_id = _active_conversation_id(ws)
    if not conversation_id:
        await _emit_command_unavailable(ws, "memory")
        return True, ""

    memory_mode = "enabled"
    tokens = _split_args(arg)
    if tokens:
        normalized = _normalize_memory_mode(tokens[0])
        if normalized is None:
            await _emit_usage_warning(ws, "memory", "Usage: /memory [enabled|disabled]")
            return True, ""
        memory_mode = normalized

    handled = await _dispatch_command(
        ws,
        "conversation.memory_mode.set",
        {
            "conversation_id": conversation_id,
            "memory_mode": memory_mode,
            "source": "slash:/memory",
        },
    )
    if not handled:
        await _emit_command_unavailable(ws, "memory")
        return True, ""

    return True, ""


async def _handle_archive(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = arg
    _ = attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id
    if not conversation_id:
        await _emit_command_unavailable(ws, "archive")
        return True, ""
    handled = await _dispatch_command(
        ws,
        "conversation.archive",
        {
            "conversation_id": conversation_id,
            "source": "slash:/archive",
        },
    )
    if not handled:
        await _emit_command_unavailable(ws, "archive")
        return True, ""
    return True, ""


async def _handle_unarchive(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = arg
    _ = attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id
    if not conversation_id:
        await _emit_command_unavailable(ws, "unarchive")
        return True, ""
    handled = await _dispatch_command(
        ws,
        "conversation.unarchive",
        {
            "conversation_id": conversation_id,
            "source": "slash:/unarchive",
        },
    )
    if not handled:
        await _emit_command_unavailable(ws, "unarchive")
        return True, ""
    return True, ""


async def _handle_tasks(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = arg
    _ = attachments
    await _dispatch_command(
        ws,
        "session.tasks.inspect",
        {"source": "slash:/tasks"},
    )
    return True, ""


async def _handle_status(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = arg
    _ = attachments
    await _dispatch_command(
        ws,
        "session.status.inspect",
        {"source": "slash:/status"},
    )
    return True, ""


async def _handle_effort(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = attachments
    tokens = _split_args(arg)
    if not tokens:
        await _emit_usage_warning(ws, "effort", "Usage: /effort [none|minimal|low|medium|high|xhigh|max|ultra]")
        return True, ""
    effort = _normalize_effort(tokens[0])
    if effort is None:
        await _emit_usage_warning(ws, "effort", "Usage: /effort [none|minimal|low|medium|high|xhigh|max|ultra]")
        return True, ""
    # The canonical handler resolves the target conversation's selected model,
    # validates its declared effort levels and emits the actual outcome.
    handled = await _dispatch_command(
        ws,
        "llm.config.set",
        {
            "reasoning_effort": effort,
            "source": "slash:/effort",
        },
    )
    if not handled:
        await _emit_command_unavailable(ws, "effort")
        return True, ""
    return True, ""


async def _handle_usage(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = arg
    _ = attachments
    await _dispatch_command(
        ws,
        "session.usage.inspect",
        {"source": "slash:/usage"},
    )
    return True, ""


async def _handle_context(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = arg
    _ = attachments
    # Focused view of the context/token budget (opens the usage inspector with
    # a focus hint the frontend can use to land on the context section).
    await _dispatch_command(
        ws,
        "session.usage.inspect",
        {"source": "slash:/context", "focus": "context"},
    )
    return True, ""


async def _handle_cost(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = arg
    _ = attachments
    await _dispatch_command(
        ws,
        "session.usage.inspect",
        {"source": "slash:/cost", "focus": "cost"},
    )
    return True, ""


async def _handle_help(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = arg
    _ = attachments

    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    conversation = ws.conversation_repo.get_conversation_summary(conversation_id) if conversation_id else None
    workspace_root = ws.session_lifecycle.workspace_root_for_conversation(conversation) if conversation is not None else None
    enabled_entries = [
        entry
        for entry in get_composer_command_catalog(workspace_root, resolve_active_workspace=False)
        if bool(entry.get("enabled", True))
    ]
    local_commands = sorted(
        {
            str(entry.get("command", "")).strip().lower()
            for entry in enabled_entries
            if str(entry.get("type", "")).strip().lower() == "local"
            and str(entry.get("command", "")).strip()
        }
    )
    template_commands = sorted(
        {
            str(entry.get("command", "")).strip().lower()
            for entry in enabled_entries
            if str(entry.get("type", "")).strip().lower() == "template"
            and str(entry.get("command", "")).strip()
        }
    )

    message_lines = [
        "Catalog-backed slash commands:",
        "Local: " + (", ".join(f"/{name}" for name in local_commands) if local_commands else "(none)"),
        "Templates: "
        + (", ".join(f"/{name}" for name in template_commands) if template_commands else "(none)"),
        "Examples:",
        "  /review Inspect recent changes",
        "  /permissions rules add deny run_in_terminal",
        "  /permissions rules add override write_file confirm",
    ]
    await ws.emit_command_result(
        "help",
        "\n".join(message_lines),
        data={
            "local_commands": local_commands,
            "template_commands": template_commands,
        },
    )
    return True, ""


async def _handle_skills(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = attachments
    skill_name = str(arg or "").strip()
    if skill_name:
        return False, f"${skill_name}"

    await _dispatch_command(ws, "skills.list", {"source": "slash:/skills"})
    await _dispatch_command(ws, "skills.marketplace.list", {"source": "slash:/skills"})
    await ws.emit_command_result(
        "skills",
        "Opening Skills browser.",
        data={"ui_action": "open_skills_marketplace"},
    )
    return True, ""


async def _handle_skill(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = attachments
    skill_name = str(arg or "").strip()
    if skill_name:
        return False, f"${skill_name}"
    await _dispatch_command(ws, "skills.list", {"source": "slash:/skill"})
    await ws.emit_command_result("skill", "Choose a skill from the composer menu.")
    return True, ""


async def _handle_plan(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    success = await _apply_permission_mode(
        ws,
        command="plan",
        mode="plan",
        source="slash:/plan",
    )
    if not success:
        return True, ""
    remainder = str(arg or "").strip()
    if remainder or attachments:
        return False, remainder
    return True, ""


def _settings_handler(command: str, tab: str) -> SlashHandler:
    async def _handler(
        ws: "WebSocketSession", arg: str, attachments: Any
    ) -> tuple[bool, str]:
        _ = arg, attachments
        await ws.emit_command_result(
            command,
            f"Opening {command} settings.",
            data={"ui_action": f"open_settings:{tab}"},
        )
        return True, ""

    return _handler


async def _handle_agent_editor(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = arg, attachments
    from backend.feature_flags import feature_enabled

    if not feature_enabled("agent_editor"):
        await ws.emit_command_result(
            "agent-editor",
            "智能体编辑器功能已禁用。",
            level="warning",
        )
        return True, ""
    await ws.emit_command_result(
        "agent-editor",
        "Opening Agent editor.",
        data={"ui_action": "open_agent_editor"},
    )
    return True, ""


async def _handle_compact(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = attachments
    from backend.ws.handlers.conversation import handle_context_compact

    await handle_context_compact(
        ws,
        {"focus": str(arg or "").strip(), "source": "slash:/compact",
         "conversation_id": slash_conversation_id() or ws.active_conversation_id},
    )
    return True, ""


async def _handle_goal(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    raw = str(arg or "").strip()
    conversation_id = _active_conversation_id(ws)
    if not conversation_id:
        await _emit_command_unavailable(ws, "goal")
        return True, ""

    action = "set"
    text = raw
    if not raw:
        action = "show"
        text = ""
    else:
        first = raw.split(maxsplit=1)[0].strip().lower()
        if first in {"show", "status", "inspect", "pause", "resume", "clear", "delete", "reset"}:
            action = first
            text = raw.split(maxsplit=1)[1].strip() if len(raw.split(maxsplit=1)) > 1 else ""

    image_attachments: list[dict[str, Any]] = []
    pasted_text_attachments: list[dict[str, Any]] = []
    if action == "set" and isinstance(attachments, list):
        for item in attachments:
            if not isinstance(item, dict):
                continue
            artifact_id = str(item.get("artifact_id") or "").strip()
            if not artifact_id:
                continue
            if item.get("input_source") == "pasted_text":
                pasted_text_attachments.append({
                    "artifact_id": artifact_id,
                    "filename": str(item.get("file_name") or ""),
                })
            elif (
                str(item.get("kind") or "").lower() == "image"
                or str(item.get("media_type") or "").lower().startswith("image/")
            ):
                image_attachments.append({
                    "artifact_id": artifact_id,
                    "filename": str(item.get("file_name") or ""),
                    "media_type": str(item.get("media_type") or ""),
                })

    attachment_directory: str | None = None
    workspace_root = ""
    if action == "set" and (len(text) > 4000 or image_attachments or pasted_text_attachments):
        from backend.services.chat_api_service import ChatApiServiceError
        from backend.services.goal_attachment_service import (
            cleanup_goal_attachment_directory,
            materialize_goal_draft,
        )

        target = ws.conversation_repo.get_conversation_summary(conversation_id)
        if target is not None:
            workspace_root = str(ws.session_lifecycle.workspace_root_for_conversation(target) or "")
        attachment_store = getattr(ws, "attachment_store", None)
        try:
            materialized = materialize_goal_draft(
                conversation_id=conversation_id,
                workspace_root=workspace_root,
                objective=text,
                pasted_text_attachments=pasted_text_attachments,
                image_attachments=image_attachments,
                attachment_store=attachment_store,
            )
            text = materialized["objective"]
            attachment_directory = materialized.get("attachment_directory")
        except ChatApiServiceError as exc:
            await ws.emit_command_result(
                "goal",
                exc.detail,
                level="error",
                data={"conversation_id": conversation_id},
            )
            return True, ""

    committed = False
    try:
        handled = await _dispatch_command(
            ws,
            "conversation.goal.set",
            {
                "conversation_id": conversation_id,
                "action": action,
                "text": text,
                "source": "slash:/goal",
            },
        )
        if not handled:
            await _emit_command_unavailable(ws, "goal")
        elif attachment_directory is not None:
            after = ws.conversation_repo.get_conversation_summary(conversation_id)
            committed = bool(
                after is not None
                and dict(getattr(after, "goal", {}) or {}).get("text") == text
            )
        return True, ""
    finally:
        if attachment_directory is not None and not committed:
            from backend.services.goal_attachment_service import cleanup_goal_attachment_directory

            cleanup_goal_attachment_directory(
                conversation_id=conversation_id,
                workspace_root=workspace_root,
                attachment_directory=attachment_directory,
            )


async def _handle_resume(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    """Use the same admission and checkpoint projection as the command API."""
    _ = arg, attachments
    await _dispatch_command(ws, "agent.resume", {"source": "slash:/resume"})
    return True, ""


MAX_RECENT_GUARDIAN_DENIALS = 10


def _collect_recent_guardian_denials(
    ws: "WebSocketSession",
    conversation_id: str,
) -> list[dict[str, Any]]:
    """Collect up to 10 most recent unapproved Guardian denials for `/approve`."""
    from copy import deepcopy

    ledger: dict[str, dict[str, Any]] = {}
    current_reset_version = 0
    if conversation_id and getattr(ws, "conversation_repo", None) is not None:
        current = ws.conversation_repo.get_conversation(conversation_id)
        if current is not None and isinstance(getattr(current, "context_snapshot", None), dict):
            ev = current.context_snapshot.get("guardian_evidence")
            if isinstance(ev, dict):
                current_reset_version = int(ev.get("history_reset_version") or 0)
                raw_ledger = ev.get("review_ledger")
                if isinstance(raw_ledger, dict):
                    for rid, rec in raw_ledger.items():
                        if isinstance(rec, dict):
                            ledger[str(rid)] = deepcopy(rec)
    host_getter = getattr(ws, "guardian_host_for_conversation", None)
    if conversation_id and callable(host_getter):
        try:
            host = host_getter(conversation_id)
            evidence = getattr(host, "evidence", None) if host is not None else None
            if evidence is not None and int(getattr(evidence, "history_reset_version", 0) or 0) >= current_reset_version:
                if int(getattr(evidence, "history_reset_version", 0) or 0) > current_reset_version:
                    ledger.clear()
                    current_reset_version = int(getattr(evidence, "history_reset_version", 0) or 0)
                for rid, rec in (getattr(evidence, "review_ledger", None) or {}).items():
                    if isinstance(rec, dict):
                        ledger[str(rid)] = deepcopy(rec)
        except Exception:
            pass

    denials: list[dict[str, Any]] = []
    for idx, (rid, rec) in enumerate(ledger.items()):
        assessment = rec.get("assessment")
        if not isinstance(assessment, dict):
            continue
        if str(assessment.get("status") or "").strip().lower() != "denied":
            continue
        if bool(rec.get("manually_approved", False)):
            continue
        if int(rec.get("history_reset_version", 0) or 0) != current_reset_version:
            continue
        started_at_ms = int(assessment.get("started_at_ms") or 0)
        denials.append(
            {
                "review_id": str(rec.get("review_id") or assessment.get("id") or rid),
                "turn_id": str(rec.get("turn_id") or assessment.get("turn_id") or ""),
                "started_at_ms": started_at_ms,
                "order": idx,
                "action": deepcopy(assessment.get("action") or {}),
                "rationale": str(assessment.get("rationale") or ""),
                "assessment": deepcopy(assessment),
            }
        )
    denials.sort(key=lambda item: (item["started_at_ms"], item["order"]), reverse=True)
    trimmed = denials[:MAX_RECENT_GUARDIAN_DENIALS]
    for item in trimmed:
        item.pop("order", None)
    return trimmed


async def _handle_guardian_approve(ws: "WebSocketSession", arg: str, attachments: Any) -> tuple[bool, str]:
    _ = attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    if not conversation_id:
        await _emit_command_unavailable(ws, "approve")
        return True, ""
    denials = _collect_recent_guardian_denials(ws, conversation_id)
    requested_id = str(arg or "").strip()
    if requested_id:
        matched = next(
            (item for item in denials if item["review_id"] == requested_id),
            None,
        )
        if matched is None:
            available = ", ".join(item["review_id"] for item in denials) or "(none)"
            await _emit_usage_warning(
                ws,
                "approve",
                f"Auto-review denial '{requested_id}' not found. Recent pending denials: {available}",
            )
            return True, ""
        from backend.ws.handlers.guardian import handle_approve_guardian_denied_action

        await handle_approve_guardian_denied_action(
            ws,
            {
                "threadId": conversation_id,
                "conversation_id": conversation_id,
                "event": matched["assessment"],
            },
        )
        return True, ""

    if denials:
        summary_lines = [
            f"Found {len(denials)} recent auto-review denial(s). Select one to approve a single retry (or run `/approve <review_id>`):"
        ]
        for item in denials:
            action = item.get("action") if isinstance(item.get("action"), dict) else {}
            desc = str(action.get("command") or action.get("tool") or action.get("type") or "action")
            summary_lines.append(f"  - {item['review_id']}: {desc}")
        message = "\n".join(summary_lines)
    else:
        message = "No recent unapproved auto-review denials in this conversation."
    await ws.emit_command_result(
        "approve",
        message,
        data={
            "ui_action": "open_guardian_approval_menu",
            "conversation_id": conversation_id,
            "denials": denials,
            "count": len(denials),
        },
    )
    return True, ""


def _resolve_command_workspace_root(ws: "WebSocketSession", conversation_id: str) -> Path | None:
    conversation = (
        ws.conversation_repo.get_conversation_summary(conversation_id)
        if conversation_id and getattr(ws, "conversation_repo", None) is not None
        else None
    )
    lifecycle = getattr(ws, "session_lifecycle", None)
    if lifecycle is not None and callable(getattr(lifecycle, "workspace_root_for_conversation", None)):
        root = lifecycle.workspace_root_for_conversation(conversation)
        if root is not None:
            return Path(root)
    if conversation is not None:
        raw = conversation.execution_cwd or conversation.worktree_path or conversation.workspace_root
        if raw:
            return Path(str(raw))
    return None


async def _handle_model(ws: "WebSocketSession", arg: str, attachments: Any) -> tuple[bool, str]:
    _ = attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    tokens = _split_args(arg)
    if not tokens:
        await ws.emit_command_result(
            "model",
            "Opening provider settings.",
            data={"ui_action": "open_settings:provider", "conversation_id": conversation_id},
        )
        return True, ""
    target_model = tokens[0].strip()
    effort: str | None = None
    if len(tokens) >= 2:
        effort = _normalize_effort(tokens[1])
        if effort is None:
            await _emit_usage_warning(
                ws,
                "model",
                "Usage: /model [<model>|default] [none|minimal|low|medium|high|xhigh|max|ultra]",
            )
            return True, ""
    payload: dict[str, Any] = {
        "source": "slash:/model",
        "conversation_id": conversation_id,
    }
    if target_model.lower() == "default":
        payload["selection_mode"] = "default"
    else:
        payload["model"] = target_model
        payload["selection_mode"] = "model"
    if effort is not None:
        payload["reasoning_effort"] = effort
    handled = await _dispatch_command(ws, "llm.model.set", payload)
    if not handled:
        await _emit_command_unavailable(ws, "model")
        return True, ""
    detail = f"Switched model to '{target_model}'" + (f" (effort={effort})" if effort else "") + "."
    await ws.emit_command_result(
        "model",
        detail,
        data={
            "conversation_id": conversation_id,
            "model": target_model,
            "reasoning_effort": effort,
        },
    )
    return True, ""


async def _handle_recap(ws: "WebSocketSession", arg: str, attachments: Any) -> tuple[bool, str]:
    _ = arg, attachments
    from backend.commands.recap import generate_thread_recap

    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    if not conversation_id:
        await _emit_command_unavailable(ws, "recap")
        return True, ""
    recap, error_msg, meta = await generate_thread_recap(ws, conversation_id)
    if recap is None:
        await ws.emit_command_result(
            "recap",
            error_msg or "There is no conversation history to recap.",
            level="warning",
            data={"conversation_id": conversation_id, **meta},
        )
        return True, ""
    rendered = recap.summary
    if recap.next_action:
        rendered = f"{recap.summary}\nNext: {recap.next_action}"
    await ws.emit_command_result(
        "recap",
        rendered,
        data={
            "conversation_id": conversation_id,
            "summary": recap.summary,
            "next_action": recap.next_action,
            **meta,
        },
    )
    return True, ""


async def _handle_btw(ws: "WebSocketSession", arg: str, attachments: Any) -> tuple[bool, str]:
    _ = attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    await ws.emit_command_result(
        "btw",
        "Opening temporary side conversation.",
        data={
            "ui_action": "open_side_chat",
            "conversation_id": conversation_id,
            "prompt": str(arg or "").strip(),
            "temporary": True,
        },
    )
    return True, ""


async def _handle_stop_background(
    ws: "WebSocketSession",
    arg: str,
    attachments: Any,
    *,
    command_name: str = "stop",
) -> tuple[bool, str]:
    _ = arg, attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    if not conversation_id:
        await _emit_command_unavailable(ws, command_name)
        return True, ""
    handled = await _dispatch_command(
        ws,
        "thread/backgroundTerminals/clean",
        {
            "conversation_id": conversation_id,
            "threadId": conversation_id,
            "source": f"slash:/{command_name}",
        },
    )
    if not handled:
        cleaned: list[str] = []
        manager = getattr(ws, "background_manager", None)
        if manager is not None:
            for item in manager.list_commands(include_completed=False, conversation_id=conversation_id):
                cid = str(item.get("command_id") or "").strip()
                if cid and await manager.cancel(cid, conversation_id=conversation_id):
                    cleaned.append(cid)
        await ws.emit_command_result(
            command_name,
            f"Stopped {len(cleaned)} background terminal(s).",
            data={
                "conversation_id": conversation_id,
                "cleaned_count": len(cleaned),
                "cleaned_command_ids": cleaned,
            },
        )
    return True, ""


async def _handle_stop(ws: "WebSocketSession", arg: str, attachments: Any) -> tuple[bool, str]:
    return await _handle_stop_background(ws, arg, attachments, command_name="stop")


async def _handle_clean(ws: "WebSocketSession", arg: str, attachments: Any) -> tuple[bool, str]:
    return await _handle_stop_background(ws, arg, attachments, command_name="clean")


async def _handle_ps(ws: "WebSocketSession", arg: str, attachments: Any) -> tuple[bool, str]:
    _ = arg, attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    processes: list[dict[str, Any]] = []
    manager = getattr(ws, "background_manager", None)
    if manager is not None and callable(getattr(manager, "list_commands", None)):
        for item in manager.list_commands(include_completed=False, conversation_id=conversation_id or None):
            if isinstance(item, dict):
                processes.append(dict(item))
    if processes:
        lines = [f"Active background terminals ({len(processes)}):"]
        for proc in processes:
            pid = proc.get("command_id") or proc.get("id") or "unknown"
            cmd = proc.get("command") or ""
            status = proc.get("status") or "running"
            lines.append(f"  - [{pid}] ({status}) {cmd}")
        message = "\n".join(lines)
    else:
        message = "No active background terminals."
    await ws.emit_command_result(
        "ps",
        message,
        data={
            "conversation_id": conversation_id,
            "processes": processes,
            "count": len(processes),
        },
    )
    return True, ""


async def _handle_diff(ws: "WebSocketSession", arg: str, attachments: Any) -> tuple[bool, str]:
    import asyncio
    import subprocess

    _ = attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    workspace_root = _resolve_command_workspace_root(ws, conversation_id)
    if workspace_root is None or not workspace_root.is_dir():
        await _emit_command_unavailable(ws, "diff")
        return True, ""

    def _collect_git_diff() -> tuple[str, str]:
        status_proc = subprocess.run(
            ["git", "status", "--short"],
            cwd=str(workspace_root),
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        diff_args = ["git", "diff"]
        extra_arg = str(arg or "").strip()
        if extra_arg:
            diff_args.extend(_split_args(extra_arg))
        diff_proc = subprocess.run(
            diff_args,
            cwd=str(workspace_root),
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        return status_proc.stdout.strip(), diff_proc.stdout

    status_out, diff_out = await asyncio.to_thread(_collect_git_diff)
    untracked = [line[3:] for line in status_out.splitlines() if line.startswith("?? ")]
    parts: list[str] = []
    if diff_out.strip():
        parts.append(diff_out[:32_000])
    if untracked:
        parts.append("Untracked files:\n" + "\n".join(f"  ?? {p}" for p in untracked))
    rendered = "\n\n".join(parts) if parts else "Working tree clean (no git diff)."
    await ws.emit_command_result(
        "diff",
        rendered,
        data={
            "ui_action": "open_diff",
            "conversation_id": conversation_id,
            "cwd": str(workspace_root),
            "status": status_out,
            "diff": diff_out[:32_000],
            "untracked": untracked,
            "has_changes": bool(parts),
        },
    )
    return True, ""


async def _handle_hooks(ws: "WebSocketSession", arg: str, attachments: Any) -> tuple[bool, str]:
    import asyncio

    _ = arg, attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    workspace_root = _resolve_command_workspace_root(ws, conversation_id)
    hooks_list: list[dict[str, Any]] = []
    try:
        from backend.hooks.manager import load_hook_manager_for_workspace

        mgr = await asyncio.to_thread(load_hook_manager_for_workspace, workspace_root)
        raw_hooks = getattr(mgr, "hooks", None) or getattr(mgr, "_hooks", None)
        if isinstance(raw_hooks, dict):
            for event_key, entries in raw_hooks.items():
                for entry in entries or []:
                    hooks_list.append(
                        {
                            "event": str(getattr(event_key, "value", event_key)),
                            "matcher": str(getattr(entry, "matcher", "") or ""),
                            "command": str(getattr(entry, "command", "") or ""),
                            "source": str(getattr(entry, "source", "") or ""),
                        }
                    )
    except Exception:
        pass
    summary = (
        f"Configured hooks ({len(hooks_list)})."
        if hooks_list
        else "No lifecycle hooks configured."
    )
    await ws.emit_command_result(
        "hooks",
        summary,
        data={
            "ui_action": "open_settings:hooks",
            "conversation_id": conversation_id,
            "hooks": hooks_list,
            "count": len(hooks_list),
        },
    )
    return True, ""


async def _handle_debug_config(ws: "WebSocketSession", arg: str, attachments: Any) -> tuple[bool, str]:
    import asyncio

    _ = arg, attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    workspace_root = _resolve_command_workspace_root(ws, conversation_id)
    from backend.config import load_config

    cfg = await asyncio.to_thread(load_config, cwd=workspace_root, resolve_credentials=False)
    stack = getattr(cfg, "config_layer_stack", None)
    layers_payload: list[dict[str, Any]] = []
    requirements_payload: dict[str, Any] = {}
    if stack is not None:
        raw_layers = getattr(stack, "layers", None) or []
        for layer in raw_layers:
            layers_payload.append(
                {
                    "name": str(getattr(layer, "name", "") or getattr(layer, "source", "") or "layer"),
                    "path": str(getattr(layer, "path", "") or ""),
                    "disabled_reason": getattr(layer, "disabled_reason", None),
                }
            )
        reqs = getattr(stack, "requirements", None)
        if isinstance(reqs, dict):
            requirements_payload = {str(k): str(v) for k, v in reqs.items()}
    lines = [f"Config layers ({len(layers_payload)}):"]
    for layer in layers_payload:
        suffix = f" ({layer['path']})" if layer["path"] else ""
        lines.append(f"  - {layer['name']}{suffix}")
    await ws.emit_command_result(
        "debug-config",
        "\n".join(lines),
        data={
            "conversation_id": conversation_id,
            "cwd": str(workspace_root) if workspace_root else "",
            "layers": layers_payload,
            "requirements": requirements_payload,
        },
    )
    return True, ""


async def _handle_worktree(ws: "WebSocketSession", arg: str, attachments: Any) -> tuple[bool, str]:
    _ = attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    workspace_root = _resolve_command_workspace_root(ws, conversation_id)
    await ws.emit_command_result(
        "worktree",
        "Opening worktree handoff.",
        data={
            "ui_action": "handoff_worktree",
            "conversation_id": conversation_id,
            "workspace_root": str(workspace_root) if workspace_root else "",
            "arg": str(arg or "").strip(),
        },
    )
    return True, ""


async def _handle_agents_list(
    ws: "WebSocketSession",
    arg: str,
    attachments: Any,
    *,
    command_name: str,
    ui_action: str,
) -> tuple[bool, str]:
    _ = arg, attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    agents: list[dict[str, Any]] = []
    try:
        from backend.agent.runtime import default_runtime_if_initialized

        rt = default_runtime_if_initialized()
        if rt is not None:
            list_fn = getattr(rt, "list_agents", None) or getattr(rt, "list_subagents", None)
            if callable(list_fn):
                raw_agents = list_fn(conversation_id=conversation_id) if conversation_id else list_fn()
                for item in raw_agents or []:
                    if isinstance(item, dict):
                        agents.append(dict(item))
                    else:
                        agents.append(
                            {
                                "id": str(getattr(item, "id", getattr(item, "agent_id", ""))),
                                "path": str(getattr(item, "path", getattr(item, "agent_path", ""))),
                                "status": str(getattr(item, "status", "unknown")),
                            }
                        )
    except Exception:
        pass
    msg = (
        f"Active agents ({len(agents)})."
        if agents
        else "No active subagents in this session."
    )
    await ws.emit_command_result(
        command_name,
        msg,
        data={
            "ui_action": ui_action,
            "conversation_id": conversation_id,
            "agents": agents,
            "count": len(agents),
        },
    )
    return True, ""


async def _handle_agents(ws: "WebSocketSession", arg: str, attachments: Any) -> tuple[bool, str]:
    return await _handle_agents_list(ws, arg, attachments, command_name="agents", ui_action="open_agents_panel")


async def _handle_subagents(ws: "WebSocketSession", arg: str, attachments: Any) -> tuple[bool, str]:
    return await _handle_agents_list(
        ws, arg, attachments, command_name="subagents", ui_action="open_subagents_picker"
    )


def _current_fast_service_tier(
    ws: "WebSocketSession", conversation_id: str,
) -> tuple["WebSocketSession", dict[str, Any] | None]:
    from backend.llm.model_request_policy import source_model_request_capabilities
    from backend.ws.handlers.misc import _model_execution_owner

    owner = _model_execution_owner(ws, conversation_id)
    conversation = owner.conversation_repo.get_conversation_summary(conversation_id) if conversation_id else None
    selection = conversation.model_selection if conversation is not None else {}
    model_id = selection.get("model") or owner.selected_model
    provider = selection.get("provider") or owner.provider
    runtime = owner._model_runtime_for_conversation(conversation_id)
    definition = runtime.get_model(provider, model_id) if runtime is not None else None
    tiers = source_model_request_capabilities(model_id, definition)["service_tiers"] if definition is not None else []
    for tier in tiers or []:
        if not isinstance(tier, dict):
            continue
        tier_id = tier.get("id")
        if not isinstance(tier_id, str) or not tier_id:
            continue
        if tier_id not in {"priority", "fast"} and str(tier.get("name") or "").strip().lower() != "fast":
            continue
        enabled = tier_id == "flex" or owner.config.feature_flags.enabled(
            "ultrafast_mode" if tier_id == "ultrafast" else "fast_mode")
        if enabled:
            return owner, tier
    return owner, None


def runtime_slash_command_handler(
    ws: "WebSocketSession", command_name: str, conversation_id: str,
) -> SlashHandler | None:
    """Resolve backend service-tier dispatch without publishing desktop commands."""
    if command_name.strip().lstrip("/").lower() == "fast":
        _, tier = _current_fast_service_tier(ws, conversation_id)
        if tier is not None:
            return _handle_fast
    return None


async def _handle_fast(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    owner, tier = _current_fast_service_tier(ws, conversation_id)
    if tier is None:
        await _emit_command_unavailable(ws, "fast")
        return True, ""
    fast_id = tier["id"]
    tokens = _split_args(arg)
    if not tokens:
        conversation = owner.conversation_repo.get_conversation_summary(conversation_id) if conversation_id else None
        current = (
            str(conversation.model_selection.get("service_tier") or "").strip()
            if conversation is not None and "service_tier" in conversation.model_selection
            else getattr(owner, "_service_tier_override", None)
        )
        if current is None:
            effective = owner.config.config_layer_stack.effective_config() if owner.config.config_layer_stack is not None else {}
            current = str(effective.get("service_tier") or "").strip()
        requested = "default" if current == fast_id else fast_id
    else:
        requested = tokens[0].strip()
        if requested.lower() in {"on", "fast"}:
            requested = fast_id
    try:
        if len(tokens) > 1:
            raise ValueError("Expected one service-tier selection")
        applied = await owner.set_service_tier(requested, conversation_id=conversation_id or None)
    except ValueError:
        await _emit_usage_warning(ws, "fast", "Usage: /fast [on|off|<catalog ID>|default]")
        return True, ""
    await ws.send_llm_state(force=True)
    await ws.session_lifecycle.send_runtime_capabilities(source="slash:/fast", include_catalogs=False)
    label = applied or "default"
    await ws.emit_command_result(
        "fast",
        f"Service tier set to '{label}'.",
        data={
            "service_tier": applied,
            "conversation_id": conversation_id,
        },
    )
    return True, ""


async def _handle_fork(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id
    if not conversation_id:
        await _emit_command_unavailable(ws, "fork")
        return True, ""
    tokens = _split_args(arg)
    mode = tokens[0].strip().lower() if tokens else "local"
    if mode not in {"local", "worktree"}:
        await _emit_usage_warning(ws, "fork", "Usage: /fork [local|worktree]")
        return True, ""
    handled = await _dispatch_command(
        ws,
        "context.fork",
        {
            "conversation_id": conversation_id,
            "message_index": -1,
            "create_branch": True,
            "activate": True,
            "source": "slash:/fork",
        },
    )
    if not handled:
        await _emit_command_unavailable(ws, "fork")
        return True, ""
    if mode == "worktree":
        await ws.emit_command_result(
            "fork",
            "Forked conversation; moving to isolated worktree.",
            data={
                "ui_action": "handoff_worktree",
                "conversation_id": ws.active_conversation_id or conversation_id,
            },
        )
    return True, ""


async def _handle_side(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    await ws.emit_command_result(
        "side",
        "Opening side chat.",
        data={
            "ui_action": "open_side_chat",
            "conversation_id": conversation_id,
            "prompt": str(arg or "").strip(),
        },
    )
    return True, ""


async def _handle_pet(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = attachments
    raw = str(arg or "").strip().lower()
    if raw and raw not in {"toggle", "show", "hide", "settings"}:
        await _emit_usage_warning(ws, "pet", "Usage: /pet [toggle|show|hide|settings]")
        return True, ""
    await ws.emit_command_result(
        "pet",
        "Toggling desktop pet." if raw != "settings" else "Opening desktop pet settings.",
        data={
            "ui_action": "open_settings:pets" if raw == "settings" else "toggle_pet",
            "pet_action": raw or "toggle",
        },
    )
    return True, ""


async def _handle_pin(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id
    if not conversation_id:
        await _emit_command_unavailable(ws, "pin")
        return True, ""
    tokens = _split_args(arg)
    summary = ws.conversation_repo.get_conversation_summary(conversation_id)
    if summary is None:
        await _emit_command_unavailable(ws, "pin")
        return True, ""
    if not tokens:
        next_pinned = not bool(summary.pinned)
    else:
        token = tokens[0].strip().lower()
        if token in {"on", "pin", "true", "1"}:
            next_pinned = True
        elif token in {"off", "unpin", "false", "0"}:
            next_pinned = False
        else:
            await _emit_usage_warning(ws, "pin", "Usage: /pin [on|off]")
            return True, ""
    handled = await _dispatch_command(
        ws,
        "conversation.pin.set",
        {
            "conversation_id": conversation_id,
            "pinned": next_pinned,
            "source": "slash:/pin",
        },
    )
    if not handled:
        await _emit_command_unavailable(ws, "pin")
        return True, ""
    return True, ""


async def _handle_rename(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id
    if not conversation_id:
        await _emit_command_unavailable(ws, "rename")
        return True, ""
    title = str(arg or "").strip()
    if not title:
        await ws.emit_command_result(
            "rename",
            "Opening rename dialog.",
            data={
                "ui_action": "rename_thread",
                "conversation_id": conversation_id,
            },
        )
        return True, ""
    handled = await _dispatch_command(
        ws,
        "conversation.rename",
        {
            "conversation_id": conversation_id,
            "title": title,
            "source": "slash:/rename",
        },
    )
    if not handled:
        await _emit_command_unavailable(ws, "rename")
        return True, ""
    return True, ""


async def _handle_delete(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = arg, attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id
    if not conversation_id:
        await _emit_command_unavailable(ws, "delete")
        return True, ""
    await ws.emit_command_result(
        "delete",
        "Confirm deleting current conversation.",
        data={
            "ui_action": "delete_thread",
            "conversation_id": conversation_id,
        },
    )
    return True, ""


async def _handle_personality(
    ws: "WebSocketSession", arg: str, attachments: Any
) -> tuple[bool, str]:
    _ = attachments
    conversation_id = slash_conversation_id() or ws.active_conversation_id or ""
    tokens = _split_args(arg)
    if not tokens:
        conversation = ws.conversation_repo.get_conversation_summary(conversation_id) if conversation_id else None
        current = (
            str(conversation.model_selection.get("personality") or "").strip().lower()
            if conversation is not None and "personality" in conversation.model_selection
            else str(getattr(ws, "_personality_override", "") or "").strip().lower()
        ) or "default"
        await ws.emit_command_result(
            "personality",
            f"Current personality: {current}. Usage: /personality [friendly|pragmatic|none|default]",
            data={"personality": "" if current == "default" else current, "conversation_id": conversation_id},
        )
        return True, ""
    try:
        applied = ws.set_personality(tokens[0], conversation_id=conversation_id or None)
    except ValueError:
        await _emit_usage_warning(ws, "personality", "Usage: /personality [friendly|pragmatic|none|default]")
        return True, ""
    await ws.send_llm_state(force=True)
    label = applied or "default"
    await ws.emit_command_result(
        "personality",
        f"Switched to {label} personality.",
        data={
            "personality": applied,
            "conversation_id": conversation_id,
            "notice_kind": "personality_changed",
        },
    )
    return True, ""


_LOCAL_COMMAND_HANDLERS: dict[str, SlashHandler] = {
    "approve": _handle_guardian_approve,
    "export": _handle_conversation_export,
    "plan": _handle_plan,
    "new": _handle_new,
    "clear": _handle_clear,
    "effort": _handle_effort,
    "permissions": _handle_permissions,
    "memory": _handle_memory,
    "archive": _handle_archive,
    "unarchive": _handle_unarchive,
    "tasks": _handle_tasks,
    "status": _handle_status,
    "usage": _handle_usage,
    "context": _handle_context,
    "cost": _handle_cost,
    "help": _handle_help,
    "skill": _handle_skill,
    "skills": _handle_skills,
    "model": _handle_model,
    "mcp": _settings_handler("mcp", "connectors"),
    "plugins": _settings_handler("plugins", "plugins"),
    "agent-editor": _handle_agent_editor,
    "compact": _handle_compact,
    "goal": _handle_goal,
    "resume": _handle_resume,
    "fast": _handle_fast,
    "fork": _handle_fork,
    "side": _handle_side,
    "btw": _handle_btw,
    "recap": _handle_recap,
    "stop": _handle_stop,
    "clean": _handle_clean,
    "ps": _handle_ps,
    "diff": _handle_diff,
    "hooks": _handle_hooks,
    "debug-config": _handle_debug_config,
    "worktree": _handle_worktree,
    "agents": _handle_agents,
    "subagents": _handle_subagents,
    "pet": _handle_pet,
    "pin": _handle_pin,
    "rename": _handle_rename,
    "delete": _handle_delete,
    "personality": _handle_personality,
}

def _build_local_handler(command_name: str) -> SlashHandler:
    async def _handler(
        ws: "WebSocketSession", arg: str, attachments: Any
    ) -> tuple[bool, str]:
        handler = _LOCAL_COMMAND_HANDLERS.get(command_name)
        if handler is None:
            await _emit_command_unavailable(ws, command_name)
            return True, ""
        return await handler(ws, arg, attachments)

    return _handler


# MiniCode's own token for the directory a SKILL.md was loaded from. This is the
# only spelling MiniCode emits or documents.
SKILL_DIR_TOKEN = "${MINICODE_SKILL_DIR}"

def _build_template_handler(
    command_name: str,
    template: str,
    argument_names: list[str] | None = None,
    *,
    base_dir: str = "",
    is_skill_file: bool = False,
) -> SlashHandler:
    base_template = str(template or "").strip()
    skill_dir = str(base_dir or "").strip()
    # Skill directories are rendered with POSIX separators even on Windows so
    # relative references in SKILL.md stay portable across the model/tool
    # boundary.
    if is_skill_file:
        skill_dir = skill_dir.replace("\\", "/")
    if is_skill_file and skill_dir:
        base_template = f"Base directory for this skill: {skill_dir}\n\n{base_template}"
    named_arguments = [str(name) for name in (argument_names or []) if str(name)]
    async def _handler(
        ws: "WebSocketSession", arg: str, attachments: Any
    ) -> tuple[bool, str]:
        _ = attachments
        if not base_template:
            await _emit_command_unavailable(ws, command_name)
            return True, ""
        extra = str(arg or "").strip()
        prompt = _substitute_command_arguments(
            base_template,
            extra,
            argument_names=named_arguments,
        )
        if skill_dir:
            prompt = _substitute_skill_dir(prompt, skill_dir)
        await ws.emit_command_result(
            command_name,
            f"Prepared template prompt for '/{command_name}'.",
        )
        return False, prompt

    return _handler


def _substitute_skill_dir(prompt: str, skill_dir: str) -> str:
    """Expand MiniCode's canonical skill-directory token."""
    return prompt.replace(SKILL_DIR_TOKEN, skill_dir)


def _substitute_command_arguments(
    template: str,
    arguments: str,
    *,
    argument_names: list[str] | None = None,
) -> str:
    """Apply CC's $ARGUMENTS, indexed, and shorthand substitutions."""
    raw = str(arguments or "").strip()
    values = _split_args(raw)
    named_indices: dict[str, int] = {}
    for index, name in enumerate(argument_names or []):
        if name and not name.isdecimal():
            named_indices.setdefault(name, index)
    pattern = r"\$ARGUMENTS\[(\d+)\]|\$ARGUMENTS|(?<![A-Za-z0-9_])\$(\d+)\b"
    if named_indices:
        pattern += r"|\$(?P<named>" + "|".join(re.escape(name) for name in named_indices) + r")(?![\[\w])"

    def substitute(match: Any) -> str:
        if match.group(1) is not None or match.group(2) is not None:
            index = int(match.group(1) or match.group(2))
        elif named_indices and match.group("named") is not None:
            index = named_indices[match.group("named")]
        else:
            return raw
        return values[index] if index < len(values) else ""

    # Match only the original template; inserted argument text is literal.
    content, substitutions = re.subn(pattern, substitute, template)
    if raw and not substitutions:
        content = f"{content.rstrip()}\n\nARGUMENTS: {raw}"
    return content.strip()


def _build_protocol_handler(entry: dict[str, Any]) -> SlashHandler:
    command_name = str(entry.get("command", "")).strip().lower()
    protocol_command = str(
        entry.get("protocol_command")
        or entry.get("command_type")
        or entry.get("handler")
        or ""
    ).strip()
    base_payload = dict(entry.get("payload") or {}) if isinstance(entry.get("payload"), dict) else {}
    arg_key = str(entry.get("arg_key") or "").strip()
    plugin_name = str(entry.get("plugin_name") or "").strip()

    async def _handler(
        ws: "WebSocketSession", arg: str, attachments: Any
    ) -> tuple[bool, str]:
        _ = attachments
        if not protocol_command:
            await _emit_command_unavailable(ws, command_name)
            return True, ""

        payload = dict(base_payload)
        payload.setdefault("source", f"slash:/{command_name}")
        if plugin_name:
            payload.setdefault("plugin_name", plugin_name)
        payload.setdefault("command", command_name)
        raw_arg = str(arg or "").strip()
        if raw_arg:
            payload[arg_key or "arg"] = raw_arg

        handled = await _dispatch_command(ws, protocol_command, payload)
        if not handled:
            await _emit_command_unavailable(ws, command_name)
        return True, ""

    return _handler


async def _handle_code_review(ws: "WebSocketSession", arg: str, attachments: Any) -> tuple[bool, str]:
    from backend.services.code_review_service import prepare_code_review_on_executor
    from backend.ws.command_scope import CommandScope
    from backend.ws.handlers.diff import _git_execution

    owner_id = _active_conversation_id(ws)
    owner = ws.conversation_repo.get_conversation_summary(owner_id)
    cwd = ws.session_lifecycle.workspace_path_for_conversation(owner)
    if not cwd:
        raise ValueError("Open a Git workspace before starting code review.")
    target, _, branch = arg.strip().partition(" ")
    mode = "base-branch" if target == "base-branch" else "uncommitted"
    request = f"Please review my uncommitted changes\n\n{arg.strip()}" if arg.strip() and target not in {"uncommitted", "base-branch"} else ""
    async with _git_execution(ws, CommandScope(owner_id, cwd, ""), {}, {}) as service:
        prepared = await prepare_code_review_on_executor(cwd, service, mode, branch.strip() if mode == "base-branch" else "", "", request)
    await ws.emit_command_result("review", "Code review request prepared.", data={"code_review": prepared["scope"]})
    return False, prepared["prompt"]


def build_slash_command_handler(entry: dict[str, Any]) -> SlashHandler | None:
    """Prepare one captured catalog entry without publishing another registry."""
    command_name = str(entry.get("command", "")).strip().lower()
    if not command_name or not bool(entry.get("enabled", True)):
        return None
    command_type = str(entry.get("type", "")).strip().lower()
    if command_name == "init" and entry.get("source") == "builtin":
        # Source SlashCommand::Init submits the embedded prompt as-is.
        prompt = str(entry.get("template", ""))

        async def source_init(_ws, _arg, _attachments):
            return False, prompt

        return source_init
    if command_name == "review" and entry.get("source") == "builtin":
        return _handle_code_review
    if command_type == "local":
        return _build_local_handler(command_name)
    if command_type == "template":
        return _build_template_handler(command_name, str(entry.get("template", "")),
            list(entry.get("argument_names") or []), base_dir=str(entry.get("base_dir") or ""),
            is_skill_file=bool(entry.get("is_skill_file")))
    if command_type == "protocol":
        return _build_protocol_handler(entry)
    return None


def register_all_slash_commands(
    registry: Any, workspace_root: str | Path | None = None, *, resolve_active_workspace: bool = True,
) -> None:
    """Register slash commands from the composer command catalog."""

    for entry in get_composer_command_catalog(workspace_root, resolve_active_workspace=resolve_active_workspace):
        handler = build_slash_command_handler(entry)
        if handler is not None:
            registry.register_slash(f"/{entry['command']}", handler)
    # Fast remains a backend runtime command. The desktop composer catalog
    # determines its own visible commands independently of this registration.
    registry.register_slash("/fast", _handle_fast)



def refresh_slash_commands(
    registry: Any, workspace_root: str | Path | None = None, *, resolve_active_workspace: bool = True,
) -> None:
    registry.clear_slash_handlers()
    register_all_slash_commands(registry, workspace_root, resolve_active_workspace=resolve_active_workspace)
