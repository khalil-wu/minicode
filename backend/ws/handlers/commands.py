from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from backend.ws.handler import WebSocketSession


async def handle_commands_list(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.commands.catalog import get_enabled_composer_command_catalog
    from backend.async_cleanup import to_thread_cancel_safe

    # Capture the catalog owner before extension materialization yields. A
    # concurrent switch must not relabel the old scope's extension commands as
    # belonging to the new active conversation.
    conversation_id = str(session.active_conversation_id or "").strip()
    conversation = (
        await to_thread_cancel_safe(session.conversation_repo.get_conversation_summary, conversation_id)
        if conversation_id
        else None
    )
    workspace_root = (
        session.session_lifecycle.workspace_root_for_conversation(conversation)
        if conversation is not None
        else None
    )
    ensure_extension_commands = getattr(
        session,
        "_ensure_extension_commands_for_conversation",
        None,
    )
    if callable(ensure_extension_commands) and conversation_id:
        await ensure_extension_commands(conversation_id, bind_command_context=False)
    file_commands = await to_thread_cancel_safe(get_enabled_composer_command_catalog,
        workspace_root, resolve_active_workspace=False)
    commands = [
        *session.command_registry.list_extension_slash_commands(
            scope_id=conversation_id or None
        ),
        *file_commands,
    ]
    request_id = session.event_outbox.client_command_id
    await session.send_payload(
        {
            "type": "commands.list",
            # None is an explicit session catalog owner. The renderer applies
            # it only while it also has no active conversation.
            "conversation_id": conversation_id or None,
            "commands": commands,
            **({"request_id": request_id} if request_id else {}),
        },
        log_context="commands.list",
    )
    return True


HANDLERS: dict[str, Any] = {
    "commands.list": handle_commands_list,
}
