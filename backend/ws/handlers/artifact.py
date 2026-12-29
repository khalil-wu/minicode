from __future__ import annotations

from typing import TYPE_CHECKING, Any

from backend.async_cleanup import to_thread_cancel_safe
from backend.ws.command_results import emit_command_error

if TYPE_CHECKING:
    from backend.ws.handler import WebSocketSession


async def handle_read_artifact_command(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.artifact_service import read_artifact_content

    try:
        artifact_id = str(data.get("artifact_id", "")).strip()
        conversation_id = str(
            data.get("conversation_id") or session.active_conversation_id or ""
        ).strip()
        if not conversation_id:
            raise ValueError("read_artifact requires an active or explicit conversation owner")
        # Older clients only sent artifact_id.  Preserve their stable read
        # path while still attaching a server-owned correlation id to the
        # response; newer clients may provide request_id/client_command_id.
        request_id = str(
            data.get("request_id") or data.get("client_command_id") or f"read_artifact:{artifact_id}"
        ).strip()
        conversation = await to_thread_cancel_safe(
            session.conversation_repo.get_conversation,
            conversation_id,
        )
        if conversation is None:
            raise ValueError("The conversation that owns this file no longer exists")
        if getattr(conversation, "archived", False):
            raise ValueError("Files from an archived conversation cannot be opened")
        workspace_root = str(
            session.session_lifecycle.workspace_root_for_conversation(conversation) or ""
        )
        result = read_artifact_content(
            session.artifact_store,
            session.attachment_store,
            artifact_id,
            purpose=str(data.get("purpose") or ""),
            conversation_id=conversation_id,
            workspace_root=workspace_root,
            request_id=request_id,
        )
    except ValueError as exc:
        await emit_command_error(session, "read_artifact", exc)
        return True
    await session.send_event(result.to_event())
    await session.emit_command_result(
        "read_artifact",
        "",
        data={
            "artifact_id": result.artifact_id,
            "conversation_id": conversation_id,
            "workspace_root": workspace_root,
            "request_id": request_id,
        },
    )
    return True


HANDLERS: dict[str, Any] = {
    "read_artifact": handle_read_artifact_command,
}
