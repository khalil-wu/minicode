from __future__ import annotations

import logging
import asyncio
import copy
import time
from pathlib import Path
from typing import Any, TYPE_CHECKING
from uuid import uuid4

from backend.agent.message import AgentEvent
from backend.async_cleanup import to_thread_cancel_safe
from backend.ws.command_results import emit_command_error
from backend.ws.command_scope import CommandScope, resolve_command_scope

if TYPE_CHECKING:
    from backend.ws.handler import WebSocketSession

logger = logging.getLogger(__name__)


_TERMINAL_WORKSPACE_KEYS: tuple[str, ...] = ("execution_cwd", "workspace_root", "workspace", "cwd")


def _workspace_terminal_owner_key(workspace_root: str) -> str:
    root = str(workspace_root or "").strip()
    return f"workspace:{Path(root).expanduser().resolve()}" if root else ""


def _terminal_owner_key(scope: CommandScope) -> str:
    return scope.conversation_id or _workspace_terminal_owner_key(scope.workspace_root)


def _wants_workspace_terminal_scope(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    if _requested_conversation_id(data):
        return False
    has_workspace = any(str(data.get(key) or "").strip() for key in _TERMINAL_WORKSPACE_KEYS)
    explicit_empty_owner = any(
        key in data and not str(data.get(key) or "").strip()
        for key in ("conversation_id", "owner_conversation_id", "ownerConversationId")
    )
    return has_workspace and (not _active_conversation_id(session) or explicit_empty_owner)


def _active_conversation_id(session: "WebSocketSession") -> str:
    return str(getattr(session, "active_conversation_id", "") or "").strip()


def _owned_terminal(
    session: "WebSocketSession",
    session_id: str,
    data: dict[str, Any] | None = None,
) -> Any | None:
    payload = data or {}
    try:
        if _wants_workspace_terminal_scope(session, payload):
            scope = resolve_command_scope(
                session,
                payload,
                require_conversation=False,
                require_workspace=True,
                workspace_keys=_TERMINAL_WORKSPACE_KEYS,
                allow_standalone_workspace=True,
            )
        else:
            scope = resolve_command_scope(session, payload)
        return _terminal_owned_by_conversation(session, session_id, _terminal_owner_key(scope))
    except (ValueError, PermissionError):
        return None


def _terminal_owned_by_conversation(
    session: "WebSocketSession",
    session_id: str,
    conversation_id: str,
) -> Any | None:
    terminal_session = session.terminal_manager.get_session(session_id)
    if terminal_session is None:
        return None
    owner = str(conversation_id or "").strip()
    if not owner or str(getattr(terminal_session, "conversation_id", "") or "") != owner:
        return None
    return terminal_session


def _requested_conversation_id(data: dict[str, Any]) -> str:
    return str(
        data.get("owner_conversation_id")
        or data.get("ownerConversationId")
        or data.get("conversation_id")
        or ""
    ).strip()


def _known_conversation(session: "WebSocketSession", conversation_id: str) -> bool:
    return bool(conversation_id and session.conversation_repo.get_conversation(conversation_id) is not None)


async def _resolve_terminal_scope(
    session: "WebSocketSession",
    data: dict[str, Any],
    command: str,
) -> CommandScope | None:
    standalone = _wants_workspace_terminal_scope(session, data)
    try:
        if standalone:
            return resolve_command_scope(
                session,
                data,
                require_conversation=False,
                require_workspace=True,
                workspace_keys=_TERMINAL_WORKSPACE_KEYS,
                allow_standalone_workspace=True,
            )
        scope = resolve_command_scope(session, data)
        if command in {"terminal.create", "terminal.exec"}:
            if not scope.workspace_root:
                conversation = await to_thread_cancel_safe(
                    session.conversation_repo.get_conversation,
                    scope.conversation_id,
                )
                session.session_lifecycle.bind_execution_for_operation(conversation)
            scope = resolve_command_scope(
                session,
                data,
                require_workspace=True,
            )
        return scope
    except (ValueError, PermissionError) as exc:
        await emit_command_error(session, command, exc)
        return None


async def handle_terminal_create(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.terminal_service import terminal_created_payload
    from backend.services.workspace_service import resolve_workspace_cwd

    scope = await _resolve_terminal_scope(session, data, "terminal.create")
    if scope is None:
        return True
    owner_key = _terminal_owner_key(scope)
    cwd = str(data.get("cwd", "")).strip() or None
    if not cwd:
        cwd = scope.workspace_root
    try:
        if scope.conversation_id:
            cwd_path = session.resolve_workspace_cwd(cwd)
        else:
            cwd_path = resolve_workspace_cwd(Path(scope.workspace_root).expanduser().resolve(), cwd)
        terminal_session = await session.terminal_manager.create_session(
            cwd=str(cwd_path),
            shell=str(data.get("shell") or ""),
            on_output=lambda sid, chunk, start, end: session.session_lifecycle.on_terminal_output(
                sid, chunk, start, end, owner_key
            ),
            on_exit=lambda sid, code: session.session_lifecycle.on_terminal_exit(
                sid, code, owner_key
            ),
            conversation_id=owner_key,
            use_pty=True,
        )
        session.active_terminal_session_id = terminal_session.session_id
        payload = terminal_created_payload(terminal_session)
        scope.apply(payload)
        if not scope.conversation_id:
            payload["conversation_id"] = owner_key
        await session.send_payload(payload, log_context="terminal.created")
        await session.emit_command_result(
            "terminal.create",
            "",
            data={
                "session_id": terminal_session.session_id,
                "conversation_id": owner_key,
                "workspace_root": scope.workspace_root,
            },
        )
    except Exception as exc:
        logger.error("Terminal creation failed: %s", exc, exc_info=True)
        await emit_command_error(session, "terminal.create", f"Terminal creation failed: {exc}")
    return True


async def handle_terminal_input(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    session_id = str(data.get("session_id", ""))
    input_data = str(data.get("data", ""))
    terminal_session = _owned_terminal(session, session_id, data)
    if terminal_session is None:
        await emit_command_error(session, "terminal.input", f"Terminal session '{session_id}' not found")
        return True
    session.active_terminal_session_id = session_id
    try:
        await terminal_session.send_input(input_data)
    except RuntimeError as exc:
        await emit_command_error(session, "terminal.input", exc)
    return True


async def handle_terminal_resize(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    """Resize a terminal session's PTY window."""
    from backend.services.terminal_service import resolve_terminal_session_id, terminal_resized_payload

    session_id = resolve_terminal_session_id(data, active_session_id=str(getattr(session, "active_terminal_session_id", "") or ""))
    if not session_id:
        await emit_command_error(session, "terminal.resize", "No terminal session to resize")
        return True

    cols = int(data.get("cols") or data.get("columns") or 80)
    rows = int(data.get("rows") or 24)

    terminal_session = _owned_terminal(session, session_id, data)
    if terminal_session is None:
        await emit_command_error(session, "terminal.resize", f"Terminal session '{session_id}' not found")
        return True

    owner_key = str(getattr(terminal_session, "conversation_id", "") or _active_conversation_id(session))
    resized = await terminal_session.resize(cols=cols, rows=rows)

    await session.send_payload(
        terminal_resized_payload(
            session_id=session_id,
            cols=cols,
            rows=rows,
            applied=resized,
            conversation_id=owner_key,
        ),
        log_context="terminal.resize",
    )
    return True


async def handle_terminal_kill(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.terminal_service import terminal_killed_payload

    session_id = str(data.get("session_id", ""))
    terminal_session = _owned_terminal(session, session_id, data)
    if terminal_session is None:
        await emit_command_error(session, "terminal.kill", f"Terminal session '{session_id}' not found")
        return True
    owner_key = str(getattr(terminal_session, "conversation_id", "") or _active_conversation_id(session))
    try:
        destroyed = await session.terminal_manager.destroy_session(
            session_id,
            conversation_id=owner_key,
        )
    except RuntimeError as exc:
        await emit_command_error(session, "terminal.kill", exc)
        return True
    if destroyed:
        if getattr(session, "active_terminal_session_id", None) == session_id:
            session.active_terminal_session_id = None
        await session.send_payload(
            terminal_killed_payload(session_id, conversation_id=owner_key),
            log_context="terminal.killed",
        )
        await session.emit_command_result(
            "terminal.kill",
            "Terminal stopped",
            data={"session_id": session_id, "conversation_id": owner_key},
        )
    else:
        await emit_command_error(session, "terminal.kill", f"Terminal session '{session_id}' not found")
    return True


async def handle_terminal_restart(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    """Replace one owned web terminal only after its deletion is confirmed."""
    from backend.services.terminal_service import terminal_created_payload, terminal_killed_payload

    session_id = str(data.get("session_id", "")).strip()
    terminal_session = _owned_terminal(session, session_id, data)
    if terminal_session is None:
        await emit_command_error(session, "terminal.restart", f"Terminal session '{session_id}' not found")
        return True
    conversation_id = str(getattr(terminal_session, "conversation_id", "") or _active_conversation_id(session))

    cwd = terminal_session._initial_cwd
    shell = str(data.get("shell") or getattr(terminal_session, "_requested_shell", "") or "")
    try:
        destroyed = await session.terminal_manager.destroy_session(
            session_id,
            conversation_id=conversation_id,
        )
        if not destroyed:
            await emit_command_error(session, "terminal.restart", f"Terminal session '{session_id}' was not removed")
            return True

        if getattr(session, "active_terminal_session_id", None) == session_id:
            session.active_terminal_session_id = None
        await session.send_payload(
            terminal_killed_payload(session_id, conversation_id=conversation_id),
            log_context="terminal.killed",
        )

        replacement = await session.terminal_manager.create_session(
            cwd=cwd,
            shell=shell,
            on_output=lambda sid, chunk, start, end: session.session_lifecycle.on_terminal_output(
                sid, chunk, start, end, conversation_id
            ),
            on_exit=lambda sid, code: session.session_lifecycle.on_terminal_exit(
                sid, code, conversation_id
            ),
            conversation_id=conversation_id,
            use_pty=True,
        )
        session.active_terminal_session_id = replacement.session_id
        await session.send_payload(
            terminal_created_payload(replacement),
            log_context="terminal.created",
        )
        await session.send_event(
            AgentEvent.command_result(
                "terminal.restart",
                "Terminal restarted",
                level="success",
                data={
                    "old_session_id": session_id,
                    "session_id": replacement.session_id,
                    "conversation_id": conversation_id,
                },
            )
        )
    except Exception as exc:
        logger.error("Terminal restart failed: %s", exc, exc_info=True)
        await emit_command_error(
            session,
            "terminal.restart",
            f"Terminal restart failed: {exc}",
            data={"old_session_id": session_id, "conversation_id": conversation_id},
        )
    return True


async def handle_terminal_list(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.terminal_service import terminal_list_payload

    scope = await _resolve_terminal_scope(session, data, "terminal.list")
    if scope is None:
        return True
    owner_key = _terminal_owner_key(scope)
    sessions = session.terminal_manager.list_sessions_for_conversation(owner_key)
    payload = terminal_list_payload(sessions, conversation_id=owner_key)
    scope.apply(payload)
    if not scope.conversation_id:
        payload["conversation_id"] = owner_key
    await session.send_payload(
        payload,
        log_context="terminal.list",
    )
    await session.emit_command_result(
        "terminal.list",
        "",
        data={
            "conversation_id": owner_key,
            "workspace_root": scope.workspace_root,
            "session_count": len(sessions),
        },
    )
    return True


async def handle_terminal_snapshot_request(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.terminal_service import (
        normalize_snapshot_max_chars,
        resolve_terminal_session_id,
        terminal_snapshot_payload,
    )

    scope = await _resolve_terminal_scope(session, data, "terminal.snapshot.request")
    if scope is None:
        return True
    conversation_id = _terminal_owner_key(scope)
    session_id = resolve_terminal_session_id(
        data,
        active_session_id=str(getattr(session, "active_terminal_session_id", "") or ""),
    )
    if session_id and _terminal_owned_by_conversation(session, session_id, conversation_id) is None:
        explicitly_requested = bool(str(data.get("session_id") or "").strip())
        if explicitly_requested:
            payload = terminal_snapshot_payload(
                None,
                session_id=session_id,
                conversation_id=conversation_id,
            )
            scope.apply(payload)
            await session.send_payload(payload, log_context="terminal.snapshot")
            return True
        session_id = ""
    if not session_id:
        sessions = session.terminal_manager.list_sessions_for_conversation(conversation_id)
        session_id = sessions[-1].session_id if sessions else ""
    if not session_id:
        payload = terminal_snapshot_payload(None, conversation_id=conversation_id)
        scope.apply(payload)
        await session.send_payload(payload, log_context="terminal.snapshot")
        return True

    max_chars = normalize_snapshot_max_chars(data)
    if _terminal_owned_by_conversation(session, session_id, conversation_id) is None:
        payload = terminal_snapshot_payload(
                None,
                session_id=session_id,
                conversation_id=conversation_id,
            )
        scope.apply(payload)
        await session.send_payload(payload, log_context="terminal.snapshot")
        return True
    snapshot = session.terminal_manager.snapshot(
        session_id,
        max_chars=max_chars,
        conversation_id=conversation_id,
    )
    if snapshot is None:
        payload = terminal_snapshot_payload(
                None,
                session_id=session_id,
                conversation_id=conversation_id,
            )
        scope.apply(payload)
        await session.send_payload(payload, log_context="terminal.snapshot")
        return True
    session.active_terminal_session_id = session_id
    payload = terminal_snapshot_payload(snapshot)
    scope.apply(payload)
    await session.send_payload(payload, log_context="terminal.snapshot")
    return True


async def handle_terminal_clear(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    """Clear owned reconnectable scrollback while leaving the shell alive."""
    from backend.services.terminal_service import (
        resolve_terminal_session_id,
        terminal_snapshot_payload,
    )

    scope = await _resolve_terminal_scope(session, data, "terminal.clear")
    if scope is None:
        return True
    owner_key = _terminal_owner_key(scope)
    session_id = resolve_terminal_session_id(
        data,
        active_session_id=str(getattr(session, "active_terminal_session_id", "") or ""),
    )
    if not session_id:
        await emit_command_error(session, "terminal.clear", "No terminal session to clear")
        return True
    if not session.terminal_manager.clear_output(
        session_id,
        conversation_id=owner_key,
    ):
        await emit_command_error(session, "terminal.clear", f"Terminal session '{session_id}' not found")
        return True

    snapshot = session.terminal_manager.snapshot(
        session_id,
        conversation_id=owner_key,
    )
    payload = terminal_snapshot_payload(snapshot)
    scope.apply(payload)
    if not scope.conversation_id:
        payload["conversation_id"] = owner_key
    await session.send_payload(payload, log_context="terminal.snapshot")
    await session.emit_command_result(
        "terminal.clear",
        "Terminal scrollback cleared",
        data={
            "session_id": session_id,
            "conversation_id": owner_key,
            "workspace_root": scope.workspace_root,
            "output_cursor": snapshot["output_end_cursor"],
        },
    )
    return True


def _mirror_session_id(data: dict[str, Any]) -> str:
    from backend.services.terminal_service import mirror_session_id

    return mirror_session_id(data)


def _optional_int(value: Any) -> int | None:
    from backend.services.terminal_service import optional_int

    return optional_int(value)


def _mirror_cursor_span(data: dict[str, Any], output: str, *, snapshot: bool = False) -> tuple[int | None, int | None]:
    start_field, end_field = ("output_start_cursor", "output_end_cursor") if snapshot else ("start_cursor", "end_cursor")
    start, end = data.get(start_field), data.get(end_field)
    if start is None and end is None:
        return None, None
    if (type(start) is not int or type(end) is not int or start < 0
            or end - start != len(output.encode("utf-16-le", "surrogatepass")) // 2):
        raise ValueError("Terminal output cursor span does not match its UTF-16 output")
    return start, end


async def handle_terminal_mirror_created(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    session_id = _mirror_session_id(data)
    if not session_id:
        await emit_command_error(session, "terminal.mirror.created", "terminal.mirror.created requires session_id")
        return True
    conversation_id = _requested_conversation_id(data)
    if not _known_conversation(session, conversation_id):
        await emit_command_error(
            session,
            "terminal.mirror.created",
            "terminal.mirror.created requires an existing conversation owner",
        )
        return True
    try:
        output = data.get("output")
        if output is not None and not isinstance(output, str):
            raise ValueError("Terminal snapshot output must be text")
        _, end_cursor = _mirror_cursor_span(data, output or "", snapshot=True)
        terminal = session.terminal_manager.upsert_external_session(
            session_id,
            cwd=str(data.get("cwd") or "").strip() or None,
            shell=str(data.get("shell") or "").strip() or None,
            pid=_optional_int(data.get("pid")),
            is_alive=data.get("is_alive") is not False,
            exit_code=_optional_int(data.get("exit_code")),
            exit_signal=data.get("exit_signal"),
            exited_at=data.get("exited_at"),
            conversation_id=conversation_id,
        )
        if output is not None and end_cursor is not None:
            terminal.set_external_snapshot(output, end_cursor)
    except (RuntimeError, ValueError) as exc:
        await emit_command_error(session, "terminal.mirror.created", exc)
        return True
    if conversation_id == _active_conversation_id(session):
        session.active_terminal_session_id = session_id
    return True


async def handle_terminal_mirror_output(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.terminal_service import mirror_output_chunk

    session_id = _mirror_session_id(data)
    if not session_id:
        await emit_command_error(session, "terminal.mirror.output", "terminal.mirror.output requires session_id")
        return True
    conversation_id = _requested_conversation_id(data)
    if _terminal_owned_by_conversation(session, session_id, conversation_id) is None:
        await emit_command_error(session, "terminal.mirror.output", f"Terminal session '{session_id}' not found")
        return True
    try:
        chunk = str(data.get("data") or data.get("output") or "")
        start_cursor, end_cursor = _mirror_cursor_span(data, chunk)
        if start_cursor is None:
            chunk = mirror_output_chunk(data)
        session.terminal_manager.append_external_output(
            session_id,
            chunk,
            cwd=str(data.get("cwd") or "").strip() or None,
            shell=str(data.get("shell") or "").strip() or None,
            pid=_optional_int(data.get("pid")),
            conversation_id=conversation_id,
            start_cursor=start_cursor,
            end_cursor=end_cursor,
        )
    except (RuntimeError, ValueError) as exc:
        await emit_command_error(session, "terminal.mirror.output", exc)
        return True
    if conversation_id == _active_conversation_id(session):
        session.active_terminal_session_id = session_id
    return True


async def handle_terminal_mirror_exit(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    session_id = _mirror_session_id(data)
    if not session_id:
        await emit_command_error(session, "terminal.mirror.exit", "terminal.mirror.exit requires session_id")
        return True
    conversation_id = _requested_conversation_id(data)
    if _terminal_owned_by_conversation(session, session_id, conversation_id) is None:
        await emit_command_error(session, "terminal.mirror.exit", f"Terminal session '{session_id}' not found")
        return True
    session.terminal_manager.mark_external_exit(
        session_id,
        conversation_id=conversation_id,
        exit_code=_optional_int(data.get("exit_code")),
        exit_signal=data.get("exit_signal"),
        exited_at=data.get("exited_at"),
    )
    # The mirror record survives the exit (mark_external_exit only flips
    # is_alive), so the implicit terminal target must be released the same way
    # terminal.kill/terminal.restart release it. Leaving it set makes
    # terminal.resize / terminal.clear / terminal.snapshot.request keep
    # addressing the exited terminal instead of falling back to the newest one.
    if getattr(session, "active_terminal_session_id", None) == session_id:
        session.active_terminal_session_id = None
    return True


async def handle_terminal_exec(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.permissions.context import ToolExecutionContext
    from backend.sandbox.policy import sandbox_policy_for_permission_context
    from backend.services.terminal_service import (
        parse_terminal_exec_command,
        run_terminal_exec_command,
        terminal_output_payload,
    )

    local_action = data.get("local_environment_action")
    if local_action is None:
        command_request = parse_terminal_exec_command(data)
        if command_request.error_event is not None:
            await emit_command_error(session, "terminal.exec", command_request.error_event)
            return True
        command = command_request.command

    scope = await _resolve_terminal_scope(session, data, "terminal.exec")
    if scope is None:
        return True
    conversation_id = scope.conversation_id
    from backend.services.workspace_service import resolve_workspace_cwd

    workspace_root = Path(scope.workspace_root).resolve()
    if local_action is not None:
        from backend.services.local_environment_settings import LocalEnvironmentActionRequest, environment_action
        try:
            command = await asyncio.to_thread(environment_action, workspace_root, LocalEnvironmentActionRequest.model_validate(local_action))
        except (ValueError, OSError) as error:
            await emit_command_error(session, "terminal.exec", str(error))
            return True
    cwd = str(resolve_workspace_cwd(workspace_root, str(data.get("cwd", "")).strip() or None))
    checker = session.permission_checker.with_workspace_root(workspace_root)
    target_conversation = await to_thread_cancel_safe(
        session.conversation_repo.get_conversation,
        conversation_id,
    )
    if target_conversation is None:
        await emit_command_error(
            session,
            "terminal.exec",
            "terminal.exec requires an existing conversation owner",
        )
        return True
    from dataclasses import replace

    target_permission = replace(
        session.permission_context_for_conversation(
            target_conversation,
            source="terminal.exec",
        ),
        conversation_id=conversation_id,
        workspace_root=workspace_root,
    )
    sandbox_policy = sandbox_policy_for_permission_context(
        workspace_root,
        target_permission,
    )
    tool = session.tool_registry.get_tool("exec_command") or session.tool_registry.get_tool("run_command")
    if tool is None:
        await session.send_payload(
            terminal_output_payload(
                command,
                "Shell execution is unavailable in this session.",
                -1,
                conversation_id=conversation_id,
            ),
            log_context="terminal.output",
        )
        return True
    command_receipt: dict[str, Any] = {}

    async def emit_tool_event(event: AgentEvent) -> None:
        if event.type == "tool_result":
            command_id = str(event.data.get("command_id") or "").strip()
            manager = getattr(session, "background_manager", None)
            if command_id and manager is not None:
                owned_command = manager.get_status(command_id, conversation_id=conversation_id)
                if owned_command is not None:
                    command_receipt["command_id"] = owned_command.command_id
                    if owned_command.status == "running" and owned_command.unified_session_id:
                        command_receipt["session_id"] = owned_command.unified_session_id
        if event.type != "approval_request":
            return
        event.data["conversation_id"] = conversation_id
        payload = session.build_approval_request_payload(event)
        await session.send_payload(payload, log_context="terminal.approval_request")

    record_transcript = bool(data.get("record_transcript") or False)
    if record_transcript:
        running_fn = getattr(session, "running_agent_task_for", None)
        has_active_turn = callable(running_fn) and running_fn(conversation_id) is not None
        if not has_active_turn:
            try:
                from backend.agent.conversation_query_guard import conversation_query_guards

                has_active_turn = conversation_query_guards().active_claim(conversation_id) is not None
            except Exception:
                has_active_turn = True
        if has_active_turn:
            await emit_command_error(
                session,
                "terminal.exec",
                "Cannot run shell command while a turn is active on this conversation",
            )
            return True

    started_ms = int(time.time() * 1000)
    result_payload = await run_terminal_exec_command(
        command,
        cwd,
        tool=tool,
        context=ToolExecutionContext(
            permission=target_permission,
            session_id=session.session_id,
            conversation_id=conversation_id,
            workspace_root=workspace_root,
            allow_network=sandbox_policy.allow_network,
            sandbox_policy=sandbox_policy,
            permission_checker=checker,
            artifact_store=session.artifact_store,
            background_manager=session.background_manager,
            terminal_manager=session.terminal_manager,
        ),
        conversation_id=conversation_id,
        approval_handler=session.approval_handler,
        event_handler=emit_tool_event,
    )
    await session.send_payload(result_payload, log_context="terminal.output")

    if record_transcript:
        completed_ms = int(time.time() * 1000)
        output_text = str(result_payload.get("output") or "")
        raw_exit = result_payload.get("exit_code")
        exit_code = int(raw_exit) if isinstance(raw_exit, int) and not isinstance(raw_exit, bool) else None
        is_error = exit_code is not None and exit_code != 0
        status = "pending" if exit_code is None else "failed" if is_error else "success"
        tool_args = ({"cmd": command, "workdir": cwd}
            if tool.name == "exec_command" else {"command": command, "cwd": cwd})
        turn_id = f"turn-{uuid4().hex[:12]}"
        user_msg_id = f"msg-{uuid4().hex[:12]}"
        assistant_msg_id = f"msg-{uuid4().hex[:12]}"
        cmd_item_id = f"call-{uuid4().hex[:12]}"
        repo = getattr(session, "conversation_repo", None)
        if repo is not None and local_action is None:
            def _persist_shell_turn() -> None:
                latest = repo.get_conversation(conversation_id)
                if latest is None:
                    return
                updated = copy.deepcopy(latest)
                transcript = list(getattr(updated, "transcript", None) or [])
                transcript.append({
                    "id": user_msg_id,
                    "role": "user",
                    "content": f"!{command}",
                    "turn_id": turn_id,
                    "timestamp": started_ms,
                    "startedAtMs": started_ms,
                    "completedAtMs": started_ms,
                })
                transcript.append({
                    "id": assistant_msg_id,
                    "role": "assistant",
                    "content": "",
                    "turn_id": turn_id,
                    "timestamp": completed_ms,
                    "startedAtMs": started_ms,
                    **({"completedAtMs": completed_ms} if exit_code is not None else {}),
                    "tool_calls": [{
                        "id": cmd_item_id,
                        "name": tool.name,
                        "args": tool_args,
                        "status": status,
                        "summary": output_text,
                        "output": output_text,
                        "isError": is_error,
                        **({"commandId": command_receipt["command_id"]} if "command_id" in command_receipt else {}),
                        **({"processId": str(command_receipt["session_id"])} if "session_id" in command_receipt else {}),
                        **({"exitCode": exit_code} if exit_code is not None else {}),
                        "startedAtMs": started_ms,
                        **({"completedAtMs": completed_ms} if exit_code is not None else {}),
                    }],
                })
                updated.transcript = transcript
                repo.save_conversation(updated)

            await asyncio.to_thread(_persist_shell_turn)
        await session.emit_command_result(
            "terminal.exec",
            "",
            data={
                "command": command,
                "cwd": cwd,
                "output": output_text,
                **({"exit_code": exit_code} if exit_code is not None else {}),
                "status": status,
                "tool_name": tool.name,
                "tool_args": tool_args,
                **command_receipt,
                "conversation_id": conversation_id,
                "workspace_root": str(workspace_root),
                "turn_id": turn_id,
                "user_message_id": user_msg_id,
                "assistant_message_id": assistant_msg_id,
                "tool_call_id": cmd_item_id,
                "recorded_in_transcript": True,
            },
        )
    return True


async def handle_background_clean(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    conversation_id = str(
        data.get("conversation_id")
        or data.get("threadId")
        or _active_conversation_id(session)
    ).strip()
    if not _known_conversation(session, conversation_id):
        await emit_command_error(session, "background.clean", "Conversation not found")
        return True
    cleaned: list[str] = []
    manager = getattr(session, "background_manager", None)
    if manager is not None:
        for item in manager.list_commands(include_completed=False, conversation_id=conversation_id):
            command_id = str(item.get("command_id") or "").strip()
            if not command_id:
                continue
            if await manager.cancel(command_id, conversation_id=conversation_id):
                cleaned.append(command_id)
    await session.emit_command_result(
        "background.clean",
        f"Cleaned {len(cleaned)} background command(s)",
        data={
            "conversation_id": conversation_id,
            "cleaned_count": len(cleaned),
            "cleaned_command_ids": cleaned,
        },
    )
    return True


HANDLERS: dict[str, Any] = {
    "terminal.create": handle_terminal_create,
    "terminal.input": handle_terminal_input,
    "terminal.resize": handle_terminal_resize,
    "terminal.kill": handle_terminal_kill,
    "terminal.restart": handle_terminal_restart,
    "terminal.list": handle_terminal_list,
    "terminal.snapshot.request": handle_terminal_snapshot_request,
    "terminal.clear": handle_terminal_clear,
    "terminal.mirror.created": handle_terminal_mirror_created,
    "terminal.mirror.output": handle_terminal_mirror_output,
    "terminal.mirror.exit": handle_terminal_mirror_exit,
    "terminal.exec": handle_terminal_exec,
    "background.clean": handle_background_clean,
    "thread/backgroundTerminals/clean": handle_background_clean,
}
