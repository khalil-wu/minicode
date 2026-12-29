from __future__ import annotations

from typing import TYPE_CHECKING, Any

from backend.agent.message import AgentEvent
from backend.ws.command_results import emit_command_error
from backend.ws.command_scope import resolve_command_scope

if TYPE_CHECKING:
    from backend.ws.handler import WebSocketSession


async def handle_inspector_focus(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    try:
        scope = resolve_command_scope(session, data)
    except ValueError as exc:
        await emit_command_error(session, "inspector.focus", exc)
        return True
    target_kind = str(data.get("target_kind", "")).strip() or "message"
    target_id = str(data.get("target_id", "")).strip()
    stored = session.diagnostic_store.get(target_kind, target_id) if target_id else None
    if stored is not None:
        owners = set(stored.conversation_ids)
        if stored.conversation_id:
            owners.add(stored.conversation_id)
        if not owners or scope.conversation_id not in owners:
            await emit_command_error(
                session,
                "inspector.focus",
                "The diagnostic payload belongs to a different conversation.",
            )
            return True
    if stored is None:
        event = AgentEvent.inspector_update(
            target_kind=target_kind,
            target_id=target_id,
            payload={"diagnostics_loaded": False, "diagnostics_missing": True},
        )
    else:
        event = AgentEvent.inspector_update(
            target_kind=target_kind,
            target_id=target_id,
            payload={**stored.payload, "diagnostics_deferred": False, "diagnostics_loaded": True},
        )
        if stored.conversation_id:
            event.data["conversation_id"] = stored.conversation_id
    event.data["diagnostics_loaded"] = True
    event.data["conversation_id"] = scope.conversation_id
    if scope.request_id:
        event.data["request_id"] = scope.request_id
    await session.send_event(event)
    return True


HANDLERS: dict[str, Any] = {
    "inspector.focus": handle_inspector_focus,
}
