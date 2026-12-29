from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

from backend.api.i18n import session_locale, t_api
from backend.async_cleanup import to_thread_cancel_safe
from backend.config import get_available_models, get_models_source
from backend.ws.command_results import emit_command_error

if TYPE_CHECKING:
    from backend.ws.handler import WebSocketSession


def _model_execution_owner(session: "WebSocketSession", conversation_id: str) -> "WebSocketSession":
    if session.ws_manager is not None and conversation_id:
        owner = session.ws_manager.running_session_for_conversation(conversation_id)
        if owner is not None:
            return owner
    return session


async def handle_model_command(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.model_command_service import parse_model_command

    request = parse_model_command(data)
    if request.error_event is not None:
        await emit_command_error(session, "model.set", request.error_event)
        return True
    conversation_id = str(data.get("conversation_id") or session.active_conversation_id or "")
    owner = _model_execution_owner(session, conversation_id)
    changed = False
    try:
        changed = (await owner.restore_default_model_selection(conversation_id or None)
            if request.selection_mode == "default" else await owner.set_selected_model(request.model,
                manual_override=True, conversation_id=conversation_id or None,
                reasoning_effort=request.reasoning_effort, selection_mode="model"))
        if not changed and owner is not session:
            await emit_command_error(session, "model.set", "The requested model is unavailable for this conversation.")
    except ValueError as exc:
        await emit_command_error(session, "model.set", exc)
    # A rejected selection must still restore the client from the session's
    # authoritative model state. This is an explicit command response, not a
    # duplicate background runtime projection.
    if owner is not session:
        await session.send_payload(owner._llm_selection_payload(conversation_id=conversation_id),
            log_context="llm.model.updated")
    elif conversation_id and conversation_id != session.active_conversation_id:
        if await to_thread_cancel_safe(session.conversation_repo.get_conversation_summary, conversation_id) is not None:
            await session.send_llm_state(force=True, conversation_id=conversation_id)
    else:
        await session.send_llm_state(force=True)
    if not conversation_id or conversation_id == session.active_conversation_id:
        await session.session_lifecycle.send_runtime_capabilities(source="llm.model.set", include_catalogs=False)
    if changed:
        await session.emit_command_result("model.set", "", level="success", data={
            "conversation_id": conversation_id, "selection_mode": request.selection_mode,
        })
    return True


async def handle_turn_settings_update(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    command = "turn.settings.update"
    if any(name in data for name in ("approvals_reviewer", "environments", "summary")):
        await emit_command_error(session, command, "Only model, effort, and service_tier turn settings are supported")
        return True
    conversation_id, turn_id = data["conversation_id"], data["turn_id"]
    owner = _model_execution_owner(session, conversation_id)
    update_kwargs: dict[str, Any] = {"model": data.get("model"), "effort": data.get("effort")}
    if "service_tier" in data:
        update_kwargs["service_tier"] = data.get("service_tier")
    try:
        applied = await owner.update_turn_model_settings(conversation_id, turn_id, **update_kwargs)
    except ValueError as error:
        await emit_command_error(session, command, error)
        return True
    result_data: dict[str, Any] = {
        "conversation_id": conversation_id,
        "turn_id": turn_id,
        "status": "applied" if applied else "targetUnavailable",
    }
    if "service_tier" in data:
        from backend.ws.command_handlers import normalize_service_tier_value

        result_data["service_tier"] = normalize_service_tier_value(data.get("service_tier"))
        if not conversation_id or conversation_id == session.active_conversation_id or owner is not session:
            await session.send_llm_state(force=True)
    await session.emit_command_result(command, "", level="success", data=result_data)
    return True


async def handle_llm_config_set(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    source = str(data.get("source") or "").strip()
    from_slash_command = source.startswith("slash:")
    if source.startswith("settings.provider."):
        from backend.config import load_config

        # A settings HTTP save can finish after the renderer selects another
        # task. Apply the persisted profile through the existing model owner.
        conversation_id = str(data.get("conversation_id") or "").strip()
        requested_workspace = str(data.get("workspace_root") or "").strip()
        conversation = (
            await to_thread_cancel_safe(
                session.conversation_repo.get_conversation_summary,
                conversation_id,
            )
            if conversation_id
            else None
        )
        try:
            if conversation_id and (conversation is None or conversation.archived):
                raise ValueError("The conversation that requested this provider change is unavailable")
            if not conversation_id and session.active_conversation_id:
                raise ValueError("The blank conversation that requested this provider change is no longer active")
            if conversation_id:
                from backend.official_agents.session_store import OfficialSessionStore

                if OfficialSessionStore(session.conversation_repo).get(conversation_id) is not None:
                    raise ValueError(t_api("ws.llm.official_agent_forbids_api_provider", locale=session_locale(session)))
            workspace = session.session_lifecycle.workspace_root_for_conversation(conversation)
            if bool(requested_workspace) != bool(workspace) or (workspace and Path(requested_workspace).resolve() != Path(workspace).resolve()):
                raise ValueError("The conversation workspace changed while the provider was being saved")
            owner = _model_execution_owner(session, conversation_id)
            changed = await owner._set_selected_provider_model(
                str(data.get("provider") or ""), str(data.get("model") or ""),
                manual_override=True, conversation_id=conversation_id or None,
                config_override=load_config(cwd=workspace, resolve_credentials=False), emit_unavailable=False,
            )
            if not changed:
                raise ValueError("The saved provider model is unavailable for this conversation")
        except ValueError as exc:
            await emit_command_error(session, "llm.config.set", exc)
            return True
        if conversation_id == str(session.active_conversation_id or ""):
            await session.send_llm_state(force=True)
            await session.session_lifecycle.send_runtime_capabilities(source="llm.config.set")
        await session.emit_command_result("llm.config.set", "", level="success", data={"conversation_id": conversation_id})
        return True
    conversation_id = str(data.get("conversation_id") or session.active_conversation_id or "")
    owner = _model_execution_owner(session, conversation_id)
    if "service_tier" in data and not any(key in data for key in ("provider", "model", "api_key", "base_url", "reasoning_effort")):
        try:
            applied_tier = await owner.set_service_tier(data.get("service_tier"), conversation_id=conversation_id or None)
        except ValueError as exc:
            await emit_command_error(session, "llm.config.set", exc)
            return True
        if not conversation_id or conversation_id == str(session.active_conversation_id or "") or owner is not session:
            await session.send_llm_state(force=True)
            await session.session_lifecycle.send_runtime_capabilities(source="llm.config.set", include_catalogs=False)
        await session.emit_command_result(
            "llm.config.set",
            "",
            level="success",
            data={"conversation_id": conversation_id, "service_tier": applied_tier},
        )
        return True
    if "personality" in data and not any(key in data for key in ("provider", "model", "api_key", "base_url", "reasoning_effort")):
        try:
            applied_personality = owner.set_personality(data.get("personality"), conversation_id=conversation_id or None)
        except ValueError as exc:
            await emit_command_error(session, "llm.config.set", exc)
            return True
        if not conversation_id or conversation_id == str(session.active_conversation_id or "") or owner is not session:
            await session.send_llm_state(force=True)
        await session.emit_command_result(
            "llm.config.set",
            "",
            level="success",
            data={"conversation_id": conversation_id, "personality": applied_personality},
        )
        return True
    from backend.services.model_command_service import is_conversation_effort_command

    if is_conversation_effort_command(data, conversation_id):
        level = str(data["reasoning_effort"]).strip().lower()
        try:
            changed = await owner.set_selected_model("", manual_override=True, conversation_id=conversation_id, reasoning_effort=level)
        except ValueError as exc:
            await emit_command_error(session, "effort", exc)
            return True
        if not changed:
            if owner is not session:
                await emit_command_error(session, "effort", "The task's selected model is unavailable; reasoning effort was not changed.")
            return True
        if owner is not session:
            await session.send_payload(owner._llm_selection_payload(conversation_id=conversation_id),
                log_context="llm.model.updated")
        elif conversation_id != session.active_conversation_id:
            await session.send_llm_state(conversation_id=conversation_id)
        else:
            await session.send_llm_state()
        await session.emit_command_result("effort", f"Reasoning effort set to '{level}'.",
            data={"reasoning_effort": level, "applied": True, "conversation_id": conversation_id})
        if conversation_id == session.active_conversation_id:
            await session.session_lifecycle.send_runtime_capabilities(source="llm.config.set", include_catalogs=False)
        return True
    from backend.services.llm_config_service import apply_llm_config_update

    try:
        update = await apply_llm_config_update(data)
    except ValueError as exc:
        error_command = (
            "effort"
            if "reasoning_effort" in data and not from_slash_command
            else "llm.config.set"
        )
        await emit_command_error(session, error_command, exc)
        return True

    config = update.config
    saved_payload = update.saved_payload
    reasoning_effort = update.reasoning_effort
    provider = update.provider
    section = saved_payload.get(provider)
    if not isinstance(section, dict):
        profiles = saved_payload.get("provider_profiles")
        if isinstance(profiles, dict) and isinstance(profiles.get(provider), dict):
            section = profiles[provider]
        else:
            section = {}
    available_models = list(section.get("available_models") or get_available_models(provider))
    models_source = str(section.get("models_source") or get_models_source(provider)).strip()
    selected_model = str(data.get("model") or section.get("model") or saved_payload.get("active_model") or "").strip()
    model_runtime_resolver = getattr(session, "_model_runtime_for_conversation", None)
    model_runtime = (
        model_runtime_resolver(conversation_id or None)
        if callable(model_runtime_resolver)
        else None
    )
    if model_runtime is not None:
        model_runtime.refresh(
            settings_snapshot=(
                config.config_layer_stack.effective_config()
                if config.config_layer_stack is not None
                else None
            )
        )
        composed_models = [
            model.id for model in model_runtime.get_models(provider)
        ]
        if composed_models:
            available_models = composed_models
    # Discovery is informational. It must never invent a selected model when
    # the persisted configuration has none; run admission owns the explicit
    # capability failure for that state.

    from backend.ws.agent_runner import _config_with_runtime_model_budget

    config = _config_with_runtime_model_budget(
        config,
        model_runtime=model_runtime,
        provider=provider,
        model=selected_model,
    )

    if conversation_id and selected_model:
        try:
            changed = await owner._set_selected_provider_model(provider, selected_model,
                manual_override=True, conversation_id=conversation_id, config_override=config,
                reasoning_effort=reasoning_effort or None, emit_unavailable=False)
            if not changed:
                raise ValueError("The saved provider model is unavailable for this conversation")
        except ValueError as exc:
            await emit_command_error(session, "llm.config.set", exc)
            return True
    elif conversation_id:
        await to_thread_cancel_safe(
            session.conversation_repo.update_model_selection,
            conversation_id,
            provider=provider,
            model=selected_model,
            reasoning_effort=str(config.llm.reasoning_effort or ""),
        )
    # The target can change while the settings hook or model selection awaits.
    # Publish only to the session that still displays the captured owner.
    if conversation_id == str(session.active_conversation_id or "") and not (
        conversation_id and selected_model and owner is session
    ):
        session.config = config
        session.provider = provider
        session.available_models = available_models
        session.models_source = models_source
        session.selected_model = selected_model
        session.reset_model_selection_overrides()
    if update.notice is not None:
        await session.emit_command_result(
            update.notice.command,
            update.notice.message,
            level=update.notice.level,
            data=update.notice.data,
        )
    if reasoning_effort and not from_slash_command:
        await session.emit_command_result(
            "effort",
            f"Reasoning effort set to '{reasoning_effort}'.",
            data={
                "reasoning_effort": reasoning_effort,
                "applied": True,
            },
        )
    await session.send_llm_state()
    await session.session_lifecycle.send_runtime_capabilities(source="llm.config.set", include_catalogs=False)
    return True


HANDLERS: dict[str, Any] = {
    "llm.model.set": handle_model_command,
    "turn.settings.update": handle_turn_settings_update,
    "llm.config.set": handle_llm_config_set,
}
