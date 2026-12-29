from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

from backend.async_cleanup import to_thread_cancel_safe
from backend.ws.command_results import emit_command_error
from backend.ws.command_scope import CommandScope, resolve_command_scope

if TYPE_CHECKING:
    from backend.agent.runtime import AgentRuntime
    from backend.ws.handler import WebSocketSession

_SUBAGENT_TERMINAL_STATUSES = {"completed", "partial", "failed", "cancelled", "interrupted"}


async def handle_subagent_cancel(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.agent.runtime import default_runtime
    from backend.services.subagent_service import build_subagent_cancelling_event, build_subagent_status_event

    subagent_id = str(data.get("subagent_id", "")).strip()
    if not subagent_id:
        await emit_command_error(session, "subagent.cancel", "subagent_id is required")
        return True
    runtime = default_runtime()
    try:
        scope = resolve_command_scope(session, data)
        conversation_id = _require_subagent_owner(
            session,
            runtime,
            subagent_id,
            scope=scope,
        )
    except ValueError as exc:
        await emit_command_error(session, "subagent.cancel", exc)
        return True
    runtime_cancel_status = runtime.cancel_subagent_task(subagent_id)
    if runtime_cancel_status == "cancelled":
        await session.send_event(
            build_subagent_cancelling_event(subagent_id, conversation_id=conversation_id)
        )
        await session.emit_command_result(
            "subagent.cancel",
            "Subagent cancellation accepted.",
            data={"subagent_id": subagent_id, "conversation_id": conversation_id},
        )
        return True
    if runtime_cancel_status == "done":
        snapshot = runtime.get_subagent_snapshot(subagent_id, include_result=True)
        if snapshot is not None:
            await session.send_event(
                build_subagent_status_event(
                    subagent_id,
                    snapshot,
                    conversation_id=conversation_id,
                )
            )
        await session.emit_command_result(
            "subagent.cancel",
            "Subagent already finished.",
            data={"subagent_id": subagent_id, "conversation_id": conversation_id},
        )
        return True

    # A manager cancellation is merely an accepted request.  The owning
    # runtime must publish the actual terminal event after its cleanup has
    # completed; publishing `subagent.done(cancelled)` here would make the UI
    # ignore that later authoritative result.
    await session.emit_command_result(
        "subagent.cancel",
        f"No running subagent found for {subagent_id}.",
        level="warning",
        data={"subagent_id": subagent_id, "conversation_id": conversation_id},
    )
    return True


async def handle_subagent_status(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.agent.runtime import default_runtime
    from backend.services.subagent_service import build_subagent_status_event

    subagent_id = str(data.get("subagent_id", "")).strip()
    if not subagent_id:
        await emit_command_error(session, "subagent.status", "subagent_id is required")
        return True

    include_result = bool(data.get("include_result", True))
    runtime = default_runtime()
    try:
        scope = resolve_command_scope(session, data)
        conversation_id = _require_subagent_owner(
            session,
            runtime,
            subagent_id,
            scope=scope,
            read_only=True,
        )
    except ValueError as exc:
        await emit_command_error(session, "subagent.status", exc)
        return True

    snapshot = runtime.get_subagent_snapshot(subagent_id, include_result=include_result)
    if snapshot is None:
        await session.emit_command_result(
            "subagent.status",
            f"No subagent found for {subagent_id}.",
            level="warning",
            data={"subagent_id": subagent_id},
        )
        return True

    status = str(snapshot.get("status") or "running")
    await session.send_event(
        build_subagent_status_event(
            subagent_id,
            snapshot,
            conversation_id=conversation_id,
        )
    )
    await session.emit_command_result(
        "subagent.status",
        f"{subagent_id}: {status}",
        data={"subagent_id": subagent_id, "snapshot": snapshot},
    )
    return True


async def handle_subagent_plan_review(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    """User decision on a teammate plan approval request.

    This is the only approval path for sessions whose permission mode does
    not pre-authorize broad execution; the leader poller deliberately leaves
    those requests pending instead of approving them itself.
    """
    import json as _json

    from backend.agent.runtime import default_runtime

    subagent_id = str(data.get("subagent_id", "")).strip()
    request_id = str(data.get("request_id", "")).strip()
    approved = data.get("approved")
    if not isinstance(approved, bool):
        await emit_command_error(session, "subagent.plan_review", "approved must be a boolean")
        return True
    if not subagent_id or not request_id:
        await emit_command_error(
            session, "subagent.plan_review", "subagent_id and request_id are required"
        )
        return True

    runtime = default_runtime()
    try:
        scope = resolve_command_scope(session, data)
        conversation_id = _require_subagent_owner(
            session,
            runtime,
            subagent_id,
            scope=scope,
        )
    except ValueError as exc:
        await emit_command_error(session, "subagent.plan_review", exc)
        return True

    sender = runtime.get_subagent(subagent_id)
    if sender is None or str(getattr(sender, "status", "") or "") != "running":
        await emit_command_error(
            session,
            "subagent.plan_review",
            f"Teammate {subagent_id} is not running; the request is no longer actionable.",
        )
        return True
    parent_run_id = str(getattr(sender, "parent_run_id", "") or "").strip()

    # Locate the pending request and re-verify every ownership fence the
    # leader poller enforces before any response is reserved.
    try:
        messages = runtime.list_swarm_messages(
            participant_id="parent",
            conversation_id=conversation_id,
            since_seq=0,
            limit=1000,
            message_kind="plan_approval_request",
        )
    except Exception as exc:
        await emit_command_error(session, "subagent.plan_review", exc)
        return True
    matched = None
    for message in messages:
        if str(getattr(message, "recipient_id", "") or "") != "parent":
            continue
        try:
            payload = _json.loads(str(getattr(message, "content", "") or ""))
        except (TypeError, ValueError):
            continue
        if not isinstance(payload, dict) or payload.get("type") != "plan_approval_request":
            continue
        if str(payload.get("request_id") or "").strip() != request_id:
            continue
        if str(getattr(message, "sender_id", "") or "").strip() != subagent_id:
            continue
        sender_team = str(getattr(sender, "team_name", "") or "")
        message_team = str(getattr(message, "team_name", "") or "")
        if not sender_team or sender_team != message_team:
            continue
        if str(payload.get("from") or "") != str(getattr(sender, "teammate_name", "") or ""):
            continue
        if int(getattr(message, "sender_mailbox_epoch", 0) or 0) != int(
            getattr(sender, "mailbox_epoch", 0) or 0
        ):
            continue
        matched = (message, payload)
        break
    if matched is None:
        await emit_command_error(
            session,
            "subagent.plan_review",
            f"No pending plan approval request '{request_id}' from {subagent_id}.",
        )
        return True
    sender_epoch = int(getattr(sender, "mailbox_epoch", 0) or 0)
    # Grant stays capped at default execution permissions: user approval
    # authorizes the plan to proceed, it does not transfer the leader's own
    # permission mode to a teammate context.
    granted_mode = "confirm" if approved else ""
    try:
        response = runtime.respond_to_teammate_plan(
            leader_run_id=parent_run_id, subagent_id=subagent_id,
            conversation_id=conversation_id, request_id=request_id,
            mailbox_epoch=sender_epoch, approved=approved,
        )
    except Exception as exc:
        await emit_command_error(session, "subagent.plan_review", exc)
        return True
    if response is None:
        await emit_command_error(
            session, "subagent.plan_review", f"Plan request '{request_id}' is no longer active.",
        )
        return True
    decision = "approved" if approved else "rejected"
    await session.emit_command_result(
        "subagent.plan_review",
        f"Plan request from teammate '{getattr(sender, 'teammate_name', '') or subagent_id}' {decision}.",
        data={
            "subagent_id": subagent_id,
            "conversation_id": conversation_id,
            "request_id": request_id,
            "approved": approved,
            **({"granted_permission_mode": granted_mode} if approved else {}),
        },
    )
    return True


async def handle_subagent_transcript(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.agent.runtime import default_runtime
    from backend.services.subagent_service import build_subagent_transcript_messages

    subagent_id = str(data.get("subagent_id", "")).strip()
    if not subagent_id:
        await emit_command_error(session, "subagent.transcript", "subagent_id is required")
        return True

    runtime = default_runtime()
    try:
        scope = resolve_command_scope(session, data)
        conversation_id = _require_subagent_owner(
            session,
            runtime,
            subagent_id,
            scope=scope,
            read_only=True,
        )
    except ValueError as exc:
        await emit_command_error(session, "subagent.transcript", exc)
        return True

    from backend.agent.public_projection import project_public_subagent_run

    snapshot = runtime.get_subagent_snapshot(subagent_id, include_result=False)
    public_snapshot = project_public_subagent_run(snapshot)
    execution_metadata = {key: public_snapshot[key] for key in (
        "model", "provider", "reasoning_effort", "agent_path", "mailbox_epoch",
        "workspace_root", "accepted_at", "started_at", "completed_at", "last_assistant_message_at", "recency_at",
    ) if key in public_snapshot}
    transcript = runtime.load_agent_transcript(subagent_id)
    events = transcript.get("events") if isinstance(transcript, dict) else None
    if not isinstance(events, list) or not events:
        status = str((snapshot or {}).get("status") or "").strip().lower()
        if status in {"pending", "running", "blocked"}:
            await session.emit_command_result(
                "subagent.transcript",
                f"Subagent {subagent_id} is starting; its durable transcript is not available yet.",
                data={
                    "subagent_id": subagent_id,
                    "conversation_id": conversation_id,
                    "seq": 0,
                    "messages": [],
                    "status": status or "running",
                    **execution_metadata,
                },
            )
            return True
        await session.emit_command_result(
            "subagent.transcript",
            f"Terminal subagent {subagent_id} has no durable transcript.",
            level="warning",
            data={
                "subagent_id": subagent_id,
                "conversation_id": conversation_id,
                "seq": 0,
                "messages": [],
                "status": status or "unknown",
                "error_kind": "subagent_transcript_missing",
                **execution_metadata,
            },
        )
        return True

    messages = build_subagent_transcript_messages(transcript)
    transcript_seq = max(
        (
            int(event.get("seq") or 0)
            for event in events
            if isinstance(event, dict)
        ),
        default=0,
    )
    await session.emit_command_result(
        "subagent.transcript",
        f"Loaded transcript for {subagent_id}.",
        data={
            "subagent_id": subagent_id,
            "conversation_id": conversation_id,
            "seq": transcript_seq,
            "messages": messages,
            **execution_metadata,
        },
    )
    return True


async def handle_send_message(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_agent_message(session, data, trigger_turn=False)


async def handle_followup_task(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_agent_message(session, data, trigger_turn=True)


async def _handle_agent_message(session: "WebSocketSession", data: dict[str, Any], *, trigger_turn: bool) -> bool:
    from backend.agent.message import AgentEvent
    from backend.agent.runtime import default_runtime
    from backend.agent.run_context import RunContext
    from backend.permissions.context import ToolExecutionContext

    command = "followup_task" if trigger_turn else "send_message"
    recipient = str(data.get("target") or data.get("recipient") or data.get("recipient_id") or "").strip()
    content = str(data.get("message") or data.get("content") or "").strip()
    message_id = str(data.get("message_id") or "").strip()
    if not recipient or not content:
        await session.emit_command_result(
            command,
            "recipient and message are required.",
            level="error",
            data={"recipient": recipient, "message_id": message_id},
        )
        return True

    runtime = default_runtime()
    subagent = _load_subagent_record(runtime, recipient)
    if subagent is None:
        await session.emit_command_result(
            command,
            f"No subagent found for {recipient}.",
            level="error",
            data={"recipient": recipient, "message_id": message_id},
        )
        return True
    try:
        scope = resolve_command_scope(session, data)
        target_conversation_id = _require_subagent_owner(
            session,
            runtime,
            recipient,
            scope=scope,
            allow_terminal_resume=True,
        )
    except ValueError as exc:
        await session.emit_command_result(
            command,
            str(exc),
            level="error",
            data={"recipient": recipient, "message_id": message_id},
        )
        return True
    parent_run_id = str(getattr(subagent, "parent_run_id", "") or "").strip()
    subagent_status = str(getattr(subagent, "status", "") or "evicted")
    if trigger_turn and subagent_status in _SUBAGENT_TERMINAL_STATUSES:
        registry = session._conversation_tool_registry(target_conversation_id)
        from backend.tools.registry import get_task_tool_delegate

        task_tool = get_task_tool_delegate(registry)
        resume = getattr(task_tool, "resume_background_subtask", None)
        if not callable(resume):
            await session.emit_command_result(
                command,
                "The stopped subagent cannot be resumed because TaskTool is unavailable.",
                level="error",
                data={
                    "recipient": recipient,
                    "message_id": message_id,
                    "status": subagent_status,
                },
            )
            return True

        async def emit_subagent_event(event_type: str, payload: dict[str, Any]) -> None:
            # The command-side resume publishes the same conversation-scoped
            # lifecycle events a running parent turn does; the owner boundary
            # drops them unless the resolved owning conversation is attached.
            await session.send_event(AgentEvent(type=event_type,
                data={**payload, "conversation_id": target_conversation_id}))

        try:
            await resume(
                subagent_id=recipient,
                prompt=content,
                context=ToolExecutionContext(
                    permission=session.permission_context_for_conversation(
                        await to_thread_cancel_safe(
                            session.conversation_repo.get_conversation,
                            target_conversation_id,
                        ),
                        source=command,
                    ),
                    workspace_root=(
                        Path(scope.workspace_root)
                        if scope.workspace_root
                        else None
                    ),
                    session_id=session.session_id,
                    task_id=parent_run_id or session.session_id,
                    conversation_id=target_conversation_id,
                    emit_event=emit_subagent_event,
                    metadata={"run_id": parent_run_id or session.session_id},
                    run_context=RunContext(agent_runtime=runtime),
                    tool_registry=registry,
                ),
            )
        except Exception as exc:
            await session.emit_command_result(
                command,
                f"Stopped subagent resume failed: {exc}",
                level="error",
                data={
                    "recipient": recipient,
                    "message_id": message_id,
                    "status": subagent_status,
                },
            )
            return True
        await session.emit_command_result(
            command,
            "Stopped subagent resumed with the message.",
            data={
                "recipient": recipient,
                "message_id": message_id,
                "resumed": True,
            },
        )
        return True

    record = runtime.send_swarm_message(
        sender_id=str(data.get("sender") or data.get("sender_id") or "user"),
        recipient_id=recipient,
        content=content,
        conversation_id=target_conversation_id,
        team_name=str(data.get("team_name") or ""),
        task_id=str(data.get("task_id") or getattr(subagent, "task_id", "") or ""),
        message_id=message_id,
        delivery_mode="trigger_turn" if trigger_turn else "queue_only",
    )
    message_event_type = "message"
    await session.send_payload(
        {
            "type": "subagent.event",
            "subagent_id": recipient,
            "conversation_id": target_conversation_id,
            "event": {
                "type": message_event_type,
                "message": record.public_dict(),
            },
        },
        log_context="subagent.message",
    )
    await session.emit_command_result(
        command,
        "Message sent to subagent.",
        data={"recipient": recipient, "message_id": record.message_id},
    )
    return True


def _require_subagent_owner(
    session: "WebSocketSession",
    runtime: "AgentRuntime",
    subagent_id: str,
    *,
    scope: CommandScope,
    read_only: bool = False,
    allow_terminal_resume: bool = False,
) -> str:
    record = _load_subagent_record(runtime, subagent_id)
    metadata = runtime.get_subagent_task_metadata(subagent_id) or {}
    if record is None and not metadata:
        raise ValueError(f"No subagent found for {subagent_id}.")
    owner = runtime.get_agent_owner_run(subagent_id)
    conversation_id = str(owner.conversation_id or "").strip() if owner is not None else ""
    if not conversation_id:
        raise ValueError("The subagent owner could not be verified.")
    if conversation_id != scope.conversation_id:
        raise ValueError("The subagent belongs to a different conversation.")
    # resolve_command_scope has already bound the active conversation and its
    # workspace. History belongs to that durable scope, not its old websocket.
    if not read_only:
        if allow_terminal_resume and record is not None and record.status in _SUBAGENT_TERMINAL_STATUSES:
            if record.cleanup_pending or runtime.has_live_subagent_task(subagent_id):
                raise ValueError("The subagent is still finishing its previous execution; retry after cleanup completes.")
            if not str(session.session_id or "").strip():
                raise ValueError("The new subagent execution session could not be verified.")
            # The user's explicit follow-up starts a new incarnation through
            # TaskTool.resume_background_subtask, which claims the new session.
            return conversation_id
        owner_session_id = str(
            metadata.get("session_id")
            or (record.session_id if record is not None else "")
            or owner.session_id
            or ""
        ).strip()
        if not owner_session_id:
            raise ValueError("The subagent execution session could not be verified.")
        if owner_session_id != str(session.session_id or "").strip():
            raise ValueError("The subagent belongs to a different session.")
    return conversation_id


def _load_subagent_record(runtime: "AgentRuntime", subagent_id: str) -> Any | None:
    record = runtime.get_subagent(subagent_id)
    if record is not None:
        return record
    return runtime.load_persisted_subagent(subagent_id)


HANDLERS: dict[str, Any] = {
    "subagent.cancel": handle_subagent_cancel,
    "subagent.status": handle_subagent_status,
    "subagent.plan_review": handle_subagent_plan_review,
    "subagent.transcript": handle_subagent_transcript,
    "send_message": handle_send_message,
    "followup_task": handle_followup_task,
}
