from __future__ import annotations

from typing import TYPE_CHECKING, Any

from backend.ws.command_results import emit_command_error

if TYPE_CHECKING:
    from backend.ws.handler import WebSocketSession


async def handle_approval_file_diff_command(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.approval_diff_service import get_approval_file_diff

    tool_call_id = str(data.get("tool_call_id") or "").strip()
    owner_error = session.approval_response_owner_error(tool_call_id, data)
    if owner_error:
        await emit_command_error(session, "approval.file_diff", owner_error)
        return True
    try:
        pending = session.turn_wait_state.pending_approval_payloads.get(tool_call_id)
        pending_turn_id = str(pending.get("turn_id") or "").strip() if isinstance(pending, dict) else ""
        conversation_id = str(
            data.get("conversation_id")
            or session.active_conversation_id
            or (pending.get("conversation_id") if isinstance(pending, dict) else "")
            or ""
        ).strip()
        turn_id = str(data.get("turn_id") or pending_turn_id).strip()
        result = get_approval_file_diff(
            session.approval_diff_cache,
            tool_call_id=tool_call_id,
            path=str(data.get("path", "")),
            conversation_id=conversation_id,
            turn_id=turn_id,
        )
    except ValueError as exc:
        await emit_command_error(session, "approval.file_diff", exc)
        return True

    await session.send_payload(result.to_payload(), log_context="approval.file_diff")
    return True


HANDLERS: dict[str, Any] = {
    "approval.file_diff": handle_approval_file_diff_command,
}
