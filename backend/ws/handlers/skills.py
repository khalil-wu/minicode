from __future__ import annotations

from typing import TYPE_CHECKING, Any

from backend.agent.message import AgentEvent
from backend.ws.command_results import emit_command_error
from backend.ws.command_scope import resolve_command_scope

if TYPE_CHECKING:
    from backend.ws.handler import WebSocketSession


async def handle_skills_list(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.async_cleanup import to_thread_cancel_safe

    try:
        scope = resolve_command_scope(session, data, require_conversation=False)
    except ValueError as exc:
        await emit_command_error(session, "skills.list", exc)
        return True
    manager = session.skill_manager
    skills = (
        await to_thread_cancel_safe(lambda: manager.snapshot(scope.workspace_root or None).list_all())
        if manager is not None else []
    )
    await session.send_payload({
        "type": "skills.list", "skills": skills,
        "conversation_id": scope.conversation_id, "workspace_root": scope.workspace_root,
    }, log_context="skills.list")
    await session.send_event(
        AgentEvent.command_result("skills.list", "", data=scope.apply({"count": len(skills)}))
    )
    return True


async def handle_skills_install(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.async_cleanup import to_thread_cancel_safe
    from backend.services.skills_api_service import install_skill_from_marketplace

    try:
        scope = resolve_command_scope(session, data, require_conversation=False)
    except ValueError as exc:
        await emit_command_error(session, "skills.install", exc)
        return True
    conversation_id = scope.conversation_id
    manager = session.skill_manager
    skill_manager = (
        await to_thread_cancel_safe(manager.snapshot, scope.workspace_root or None)
        if manager is not None else None
    )
    try:
        result = await install_skill_from_marketplace(
            str(data.get("name", "")), skill_manager=skill_manager,
        )
    except ValueError as exc:
        await emit_command_error(session, "skills.install", exc, data={"conversation_id": conversation_id})
        return True
    except Exception as exc:
        await emit_command_error(session, "skills.install", f"Failed to install skill '{data.get('name', '')}': {exc}", data={"conversation_id": conversation_id})
        return True
    notice = f"Skill '{result['skill']['name']}' installed successfully"
    await session.send_event(AgentEvent(type="system_notice", data={"content": notice, "conversation_id": conversation_id}))
    await session.send_payload({
        "type": "skills.list",
        "skills": result["skills"],
        "conversation_id": conversation_id,
        "workspace_root": scope.workspace_root,
    }, log_context="skills.list")
    await session.send_event(
        AgentEvent.command_result(
            "skills.install",
            notice,
            data={
                "conversation_id": conversation_id,
                "name": result["skill"]["name"],
                "installed": result["installed"],
            },
        )
    )
    return True


async def handle_skills_marketplace_list(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.async_cleanup import to_thread_cancel_safe
    from backend.skills.marketplace import list_extensions_marketplace
    from backend.services.skills_api_service import installed_skill_names

    installed_names = await to_thread_cancel_safe(installed_skill_names, session.skill_manager)
    payload = await list_extensions_marketplace(installed_names=installed_names)
    marketplace_skills = payload["skills"]
    await session.send_payload({"type": "skills.marketplace.list", "skills": marketplace_skills}, log_context="skills.marketplace.list")
    return True


async def handle_skills_extra_roots_set(session, data: dict[str, Any]) -> bool:
    manager = session.skill_manager
    if manager is None or manager.runtime_roots is None:
        await emit_command_error(session, "skills/extraRoots/set", "Runtime skill roots are unavailable")
        return True
    try:
        await manager.runtime_roots.set_extra_roots(data.get("extraRoots"))
    except ValueError as exc:
        await emit_command_error(session, "skills/extraRoots/set", exc)
        return True
    await session.emit_command_result("skills/extraRoots/set", "", level="success", data={})
    return True


HANDLERS: dict[str, Any] = {
    "skills.list": handle_skills_list,
    "skills.install": handle_skills_install,
    "skills.marketplace.list": handle_skills_marketplace_list,
    "skills/extraRoots/set": handle_skills_extra_roots_set,
}
