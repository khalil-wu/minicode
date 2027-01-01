"""Conversation bindings for official runtimes, separate from API models."""
from __future__ import annotations

import asyncio
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field

from backend.api import _state
from backend.api.i18n import bind_request_locale, t_api
from backend.agent.conversation_query_guard import conversation_query_guards
from backend.async_cleanup import to_thread_cancel_safe
from backend.official_agents.session_store import OfficialSessionStore
from backend.official_agents.reasoning import validate_reasoning_effort
from backend.services.official_agents_service import OfficialAgentError, get_official_agents_service

router = APIRouter(prefix="/api/official-agents", dependencies=[Depends(bind_request_locale)])


class NewOfficialConversation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    session_id: str = Field(min_length=1, max_length=256)
    workspace_root: str = Field(default="", max_length=8192)
    model: str = Field(default="", max_length=2048)
    reasoning_effort: str | None = Field(default=None, min_length=1, max_length=100)


class OfficialConversationModel(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model: str = Field(max_length=2048)
    reasoning_effort: str | None = Field(default=None, min_length=1, max_length=100)


class OfficialConversationBinding(BaseModel):
    model_config = ConfigDict(extra="forbid")
    connection_id: str | None = Field(default=None, max_length=128)
    model: str = Field(default="", max_length=2048)
    reasoning_effort: str | None = Field(default=None, min_length=1, max_length=100)


def _validated_effort(models, model, effort):
    try:
        return validate_reasoning_effort(models, model, effort)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


def _session(session_id):
    session = _state.ws_manager.get_session(session_id)
    if session is None:
        raise HTTPException(404, "Session is not connected")
    return session


def _assert_conversation_mutable(session, conversation_id) -> None:
    from backend.app_server.service import has_registered_app_server_turn

    summary = session.conversation_repo.get_conversation_summary(conversation_id)
    if summary is None:
        raise HTTPException(404, "Conversation does not exist")
    if getattr(summary, "archived", False):
        raise HTTPException(409, "Archived conversations are read-only")
    # The caller holds the conversation transition. RPC also checks this
    # transition after registering, including before the runner is scheduled.
    if has_registered_app_server_turn(session.conversation_repo.store_instance_id(), conversation_id):
        raise HTTPException(409, "Stop the active turn before changing its model")


def _snapshot(session, conversation_id):
    if session.conversation_repo.get_conversation_summary(conversation_id) is None:
        raise HTTPException(404, "Conversation does not exist")
    binding = OfficialSessionStore(session.conversation_repo).get(conversation_id)
    if binding is None:
        return {"binding": None, "models": [], "connection": None, "unavailable_reason": None}
    try:
        connection = get_official_agents_service().get_connection(binding["connection_id"])["connection"]
    except OfficialAgentError as error:
        if error.status_code != 404:
            raise HTTPException(error.status_code, str(error)) from error
        return {"binding": {k: binding[k] for k in ("connection_id", "provider", "label", "model", "reasoning_effort") if k in binding},
            "models": [], "connection": None, "unavailable_reason": "removed"}
    return {"binding": {**{k: binding[k] for k in ("connection_id", "provider", "label", "model", "reasoning_effort") if k in binding}, "label": connection["name"]},
        "models": connection.get("models", []),
        "connection": {k: connection[k] for k in ("id", "name", "enabled", "can_run", "state")},
        "unavailable_reason": None if connection["can_run"] or connection.get("verify_on_use") else connection["state"]}


@router.get("/conversations/{conversation_id}")
async def get_official_conversation(conversation_id: str, response: Response, session_id: str = Query(..., min_length=1)):
    response.headers["Cache-Control"] = "no-store"
    return await asyncio.to_thread(_snapshot, _session(session_id), conversation_id)


async def _broadcast_sidebar_refresh(session) -> None:
    try:
        from backend.ws.handlers.conversation import _broadcast_conversation_lists

        await _broadcast_conversation_lists(session)
    except Exception:
        pass


async def _recycle_old_official_session(service, old_connection_id: str | None) -> None:
    clean_old = str(old_connection_id or "").strip()
    if not clean_old:
        return
    stop_sessions = getattr(service, "_stop_sessions", None)
    if callable(stop_sessions):
        try:
            await stop_sessions(clean_old)
        except Exception:
            pass


@router.patch("/conversations/{conversation_id}")
async def set_official_conversation_model(conversation_id: str, request: OfficialConversationModel, session_id: str = Query(..., min_length=1)):
    session = _session(session_id)
    guard = conversation_query_guards()
    # Selection belongs to the next turn. Do not change it under an active
    # runtime or silently replace a model that the account cannot use.
    transition = guard.try_transition(conversation_id, owner_id="official_model_selection")
    if transition is None:
        raise HTTPException(409, "Stop the active turn before changing its model")
    try:
        await asyncio.to_thread(_assert_conversation_mutable, session, conversation_id)
        snapshot = await asyncio.to_thread(_snapshot, session, conversation_id)
        if snapshot["binding"] is None:
            raise HTTPException(409, "Conversation does not use an official agent")
        service = get_official_agents_service()
        async with service._lock(snapshot["binding"]["connection_id"]):
            # Recheck after taking the same lock used by logout, disable and
            # removal; the first snapshot may predate an account mutation.
            await asyncio.to_thread(_assert_conversation_mutable, session, conversation_id)
            snapshot = await asyncio.to_thread(_snapshot, session, conversation_id)
            if snapshot["binding"] is None:
                raise HTTPException(409, "Conversation does not use an official agent")
            if snapshot.get("unavailable_reason"):
                raise HTTPException(409, t_api("official_agents.account_unavailable"))
            if request.model and request.model not in {m["id"] for m in snapshot["models"]}:
                raise HTTPException(422, "Model is not available from this official agent; refresh its model list")
            effort = request.reasoning_effort
            if "reasoning_effort" not in request.model_fields_set and request.model == snapshot["binding"]["model"]:
                effort = snapshot["binding"].get("reasoning_effort")
            effort = _validated_effort(snapshot["models"], request.model, effort)
            await to_thread_cancel_safe(OfficialSessionStore(session.conversation_repo).update, conversation_id,
                model=request.model, reasoning_effort=effort)
            return await asyncio.to_thread(_snapshot, session, conversation_id)
    finally:
        guard.release_transition(transition)


@router.put("/conversations/{conversation_id}")
async def rebind_official_conversation(
    conversation_id: str,
    request: OfficialConversationBinding,
    session_id: str = Query(..., min_length=1),
):
    session = _session(session_id)
    guard = conversation_query_guards()
    transition = guard.try_transition(conversation_id, owner_id="official_model_selection")
    if transition is None:
        raise HTTPException(409, "Stop the active turn before changing its model")
    try:
        await asyncio.to_thread(_assert_conversation_mutable, session, conversation_id)
        snapshot = await asyncio.to_thread(_snapshot, session, conversation_id)
        connection_id = str(request.connection_id or "").strip()
        store = OfficialSessionStore(session.conversation_repo)
        service = get_official_agents_service()
        if not connection_id:
            old_connection_id = (snapshot.get("binding") or {}).get("connection_id")
            if old_connection_id:
                async with service._lock(old_connection_id):
                    await asyncio.to_thread(_assert_conversation_mutable, session, conversation_id)
                    snapshot = await asyncio.to_thread(_snapshot, session, conversation_id)
                    await to_thread_cancel_safe(store.delete, conversation_id)
                    await _recycle_old_official_session(service, old_connection_id)
            else:
                await to_thread_cancel_safe(store.delete, conversation_id)
            await _broadcast_sidebar_refresh(session)
            return await asyncio.to_thread(_snapshot, session, conversation_id)

        old_connection_id = None
        async with service._lock(connection_id):
            await asyncio.to_thread(_assert_conversation_mutable, session, conversation_id)
            snapshot = await asyncio.to_thread(_snapshot, session, conversation_id)
            try:
                connection = (await asyncio.to_thread(service.get_connection, connection_id))["connection"]
            except OfficialAgentError as error:
                raise HTTPException(error.status_code, str(error)) from error
            if not (connection.get("can_run") or connection.get("verify_on_use")):
                raise HTTPException(409, "Install, sign in and refresh this official agent before starting a conversation")
            models = connection.get("models", [])
            if request.model and request.model not in {m["id"] for m in models}:
                raise HTTPException(422, "Model is not available from this official agent; refresh its model list")
            existing = snapshot["binding"]
            effort = request.reasoning_effort
            if (
                existing is not None
                and existing["connection_id"] == connection_id
                and "reasoning_effort" not in request.model_fields_set
                and request.model == existing["model"]
            ):
                effort = existing.get("reasoning_effort")
            effort = _validated_effort(models, request.model, effort)
            if existing is not None and existing["connection_id"] == connection_id:
                await to_thread_cancel_safe(store.update, conversation_id, model=request.model, reasoning_effort=effort)
            else:
                if existing is not None:
                    old_connection_id = existing.get("connection_id")
                await to_thread_cancel_safe(
                    store.rebind,
                    conversation_id,
                    connection_id=connection_id,
                    provider=connection["provider"],
                    label=connection.get("name") or connection["provider"],
                    model=request.model,
                    reasoning_effort=effort,
                )
        if old_connection_id and old_connection_id != connection_id:
            async with service._lock(old_connection_id):
                await _recycle_old_official_session(service, old_connection_id)
        await _broadcast_sidebar_refresh(session)
        return await asyncio.to_thread(_snapshot, session, conversation_id)
    finally:
        guard.release_transition(transition)


@router.delete("/conversations/{conversation_id}")
async def unbind_official_conversation(
    conversation_id: str,
    session_id: str = Query(..., min_length=1),
):
    session = _session(session_id)
    guard = conversation_query_guards()
    transition = guard.try_transition(conversation_id, owner_id="official_model_selection")
    if transition is None:
        raise HTTPException(409, "Stop the active turn before changing its model")
    try:
        await asyncio.to_thread(_assert_conversation_mutable, session, conversation_id)
        snapshot = await asyncio.to_thread(_snapshot, session, conversation_id)
        old_connection_id = (snapshot.get("binding") or {}).get("connection_id")
        service = get_official_agents_service()
        if old_connection_id:
            async with service._lock(old_connection_id):
                await asyncio.to_thread(_assert_conversation_mutable, session, conversation_id)
                await asyncio.to_thread(_snapshot, session, conversation_id)
                await to_thread_cancel_safe(OfficialSessionStore(session.conversation_repo).delete, conversation_id)
                await _recycle_old_official_session(service, old_connection_id)
        else:
            await to_thread_cancel_safe(OfficialSessionStore(session.conversation_repo).delete, conversation_id)
        await _broadcast_sidebar_refresh(session)
        return await asyncio.to_thread(_snapshot, session, conversation_id)
    finally:
        guard.release_transition(transition)


@router.post("/connections/{connection_id}/conversations")
async def new_official_conversation(connection_id: str, request: NewOfficialConversation):
    from backend.config_requirements import RequirementViolation
    from backend.workspace.trust import is_workspace_trusted
    from backend.services.workspace_service import parse_workspace_activation_request
    from backend.ws.permission_runtime import _managed_permission_projection

    session = _session(request.session_id)
    service = get_official_agents_service()
    # Account deletion or disabling must not finish between readiness checking
    # and publishing a newly bound conversation.
    async with service._lock(connection_id):
        try:
            connection = (await asyncio.to_thread(service.get_connection, connection_id))["connection"]
        except OfficialAgentError as error:
            raise HTTPException(error.status_code, str(error)) from error
        if not (connection.get("can_run") or connection.get("verify_on_use")):
            raise HTTPException(409, "Install, sign in and refresh this official agent before starting a conversation")
        if request.model and request.model not in {m["id"] for m in connection.get("models", [])}:
            raise HTTPException(422, "Model is not available from this official agent")
        effort = _validated_effort(connection.get("models", []), request.model, request.reasoning_effort)
        workspace = request.workspace_root.strip()
        if workspace:
            try:
                activation = await asyncio.to_thread(parse_workspace_activation_request, workspace)
            except (OSError, ValueError) as exc:
                raise HTTPException(422, f"Workspace is not an available local directory: {exc}") from exc
            if activation.error_event is not None:
                event_data = (
                    activation.error_event.data
                    if hasattr(activation.error_event, "data") and isinstance(activation.error_event.data, dict)
                    else activation.error_event
                    if isinstance(activation.error_event, dict)
                    else {}
                )
                if event_data.get("error_code") == "workspace_untrusted":
                    raise HTTPException(403, "Open and trust this project before starting an official agent")
                raise HTTPException(422, "Workspace is not an available local directory")
            workspace = str(activation.project_path)
            if not await asyncio.to_thread(is_workspace_trusted, Path(workspace)):
                raise HTTPException(403, "Open and trust this project before starting an official agent")
        permission_mode = "confirm"
        try:
            config = getattr(session, "config", None)
            configured_policy = getattr(getattr(config, "permissions", None), "approval_policy", None)
            config_stack = getattr(config, "config_layer_stack", None)
            permission_mode, _ap, _sm, _src = _managed_permission_projection(
                "confirm",
                configured_policy,
                config_stack=config_stack,
            )
        except RequirementViolation as exc:
            raise HTTPException(403, str(exc)) from exc
        created = await asyncio.to_thread(session.conversation_repo.create_conversation,
            workspace_root=workspace, execution_cwd=workspace, title="New chat", memory_mode="disabled", permission_mode=permission_mode)
        try:
            await asyncio.to_thread(OfficialSessionStore(session.conversation_repo).bind, created.id,
                connection_id=connection_id, provider=connection["provider"],
                label=connection.get("name") or connection["provider"], model=request.model, reasoning_effort=effort)
        except Exception:
            # The new conversation has no user input yet, so a failed binding must
            # not leave an ordinary API conversation behind the official-agent CTA.
            await asyncio.to_thread(session.conversation_repo.delete_conversation, created.id)
            raise
        await _broadcast_sidebar_refresh(session)
        return {"conversation_id": created.id}
