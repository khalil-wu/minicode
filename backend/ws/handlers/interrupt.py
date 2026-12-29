from __future__ import annotations

import asyncio
from functools import partial
from typing import TYPE_CHECKING, Any

from backend.agent.message import AgentEvent
from backend.ws.command_results import emit_command_error, pending_interrupts
from backend.ws.handlers.user_message_queue import _emit_user_queue_state

if TYPE_CHECKING:
    from backend.ws.handler import WebSocketSession


async def handle_interrupt_command(
    session: "WebSocketSession", data: dict[str, Any], *, reply_to: str | None = None,
) -> bool:
    """A handled command may still target a stale turn. Only the wire caller needs a result."""
    batch = pending_interrupts.get() if reply_to == "interrupt" else None
    rejection = None
    if batch is None or str(data.get("client_command_id") or "").strip() not in batch.confirmed_ids:
        rejection = await _interrupt_target(session, data)
        if batch is not None and not rejection:
            batch.confirm_waiting()
    if reply_to:
        if rejection:
            await emit_command_error(session, reply_to, rejection)
        else:
            await session.send_event(AgentEvent.command_result(reply_to, "", level="success"))
    return True


async def _interrupt_target(session: "WebSocketSession", data: dict[str, Any]) -> str | None:
    target_conversation_id = str(data.get("conversation_id") or "").strip()
    target_conversation_id = target_conversation_id or str(session.active_conversation_id or "").strip()
    expected_turn_id = str(data.get("turn_id") or "").strip()
    expected_message_id = str(data.get("message_id") or "").strip()
    expected_task_id = str(data.get("task_id") or "").strip()
    stream_state = (
        getattr(session, "_conversation_streams", {}).get(target_conversation_id) or {}
        if target_conversation_id
        else {}
    )
    current_turn_id = str(stream_state.get("turn_id") or "").strip()
    current_message_id = str(stream_state.get("message_id") or "").strip()
    current_task_id = str(
        session.run_manager.run_task_ids.get(target_conversation_id) or ""
    ).strip()
    # Codex turn_processor.rs:1465–1519 accepts an empty startup interrupt,
    # but rejects a stale turn before touching the next run or its queue.
    if not (expected_turn_id or expected_message_id or expected_task_id):
        if target_conversation_id and session.running_agent_task_for(target_conversation_id) is None:
            await session.run_manager.cancel_mcp_startup(target_conversation_id)
            from backend.ws.conversation_activity import resource_sessions
            from backend.ws.handlers.conversation import cancel_manual_compaction
            stopped_compaction = False
            for owner in resource_sessions(session):
                if await cancel_manual_compaction(owner, target_conversation_id):
                    stopped_compaction = True
            if stopped_compaction:
                await _emit_user_queue_state(session, target_conversation_id)
            return None
        return "no active turn to interrupt"
    if (
        (expected_turn_id and expected_turn_id != current_turn_id)
        or (expected_message_id and expected_message_id != current_message_id)
        or (expected_task_id and expected_task_id != current_task_id)
    ):
        from backend.ws.conversation_activity import live_sessions, resource_sessions
        from backend.ws.handlers.conversation import cancel_manual_compaction
        if expected_message_id and not (expected_turn_id or expected_task_id):
            stopped = False
            for submitting in live_sessions(session):
                if await submitting.command_dispatcher.interrupt_user_message_admission(target_conversation_id, expected_message_id):
                    stopped = True
                    break
            if stopped:
                await _emit_user_queue_state(session, target_conversation_id)
                return None
        if expected_turn_id and not expected_task_id:
            stopped_compaction = False
            for owner in resource_sessions(session):
                if await cancel_manual_compaction(owner, target_conversation_id, turn_id=expected_turn_id):
                    stopped_compaction = True
            if stopped_compaction:
                await _emit_user_queue_state(session, target_conversation_id)
                return None
        if (expected_turn_id and current_turn_id and expected_turn_id != current_turn_id
                and not stream_state.get("terminal_fenced")):
            return f"expected active turn id {expected_turn_id} but found {current_turn_id}"
        return "no active turn to interrupt"
    if stream_state.get("terminal_fenced"):
        return "no active turn to interrupt"
    run_task = session.run_manager.run_tasks.get(target_conversation_id)
    run_context = session.run_manager.context_for(target_conversation_id)
    terminal_receipt = run_context.turn_terminal_receipt if run_context is not None else None
    if terminal_receipt is not None and terminal_receipt.done():
        return "no active turn to interrupt"
    # ``_cancel_agent_runs`` is the one cancellation entry: it stops the run
    # task, its child subagents and its pending approvals, then drains them and
    # retains ownership of whatever refused to stop.
    accepted = await session.cancel_agent_runs(
        conversation_id=target_conversation_id or None,
        reason="user_interrupted",
    )
    if accepted is False:
        return "no active turn to interrupt"
    if run_task is not None:
        await asyncio.wait({run_task})
    if terminal_receipt is not None:
        await asyncio.shield(terminal_receipt)
    await _emit_user_queue_state(session, target_conversation_id)
    # The run owner emits the terminal DONE from its finally block after tool,
    # subprocess, subagent, persistence, and approval cleanup has settled.
    # Emitting DONE here races that cleanup and can claim cancellation while
    # external side effects are still active.
    return None


HANDLERS: dict[str, Any] = {
    "interrupt": partial(handle_interrupt_command, reply_to="interrupt"),
}
