"""Computer Use settings stay bound to the requesting window's WS owner."""
from fastapi import APIRouter, Body, HTTPException, Response
from pydantic import BaseModel, ConfigDict
from typing import Annotated, Literal

from backend.api import _state
from backend.async_cleanup import to_thread_cancel_safe
from backend.owner_scope import canonical_workspace_root
from backend.services.messages_permissions import Change, messages_permissions
from backend.services.computer_use_settings import (
    messages_available,
    capture_ws_session_state,
    get_computer_use_settings,
    remove_computer_use_app_approval,
    selected_computer_use_plugin_control,
)

router = APIRouter()


@router.get("/api/settings/computer-use")
async def get_settings(response: Response, session_id: str, conversation_id: str | None = None, workspace_root: str | None = None):
    response.headers["Cache-Control"] = "no-store"
    session_state = capture_ws_session_state(_state.ws_manager, session_id)
    payload = await to_thread_cancel_safe(
        get_computer_use_settings,
        _state.ws_manager,
        session_id=session_id,
        conversation_id=conversation_id,
        workspace_root=workspace_root,
        session_state=session_state,
        verify_session_state=session_state,
    )
    # Re-verify session identity on the event loop after off-loop probe work.
    latest_state = capture_ws_session_state(_state.ws_manager, session_id)
    if latest_state["active"] != session_state["active"] or latest_state["root"] != session_state["root"]:
        from fastapi import HTTPException
        raise HTTPException(409, "The settings conversation or workspace has changed")
    return payload


def _check_messages_owner(session_id, conversation_id, workspace_root):
    state = capture_ws_session_state(_state.ws_manager, session_id)
    if (state["active"] != (conversation_id or None)
            or canonical_workspace_root(state["root"]) != canonical_workspace_root(workspace_root)):
        raise HTTPException(409, "The settings conversation or workspace has changed")
    if not messages_available(state["receiving_known"], state["receiving_ids"]):
        raise HTTPException(403, "Messages permissions require a local macOS session")


@router.get("/api/settings/computer-use/messages")
async def read_messages_permissions(response: Response, session_id: str, conversation_id: str | None = None,
                                    workspace_root: str | None = None):
    response.headers["Cache-Control"] = "no-store"
    _check_messages_owner(session_id, conversation_id, workspace_root)
    result = await to_thread_cancel_safe(messages_permissions)
    _check_messages_owner(session_id, conversation_id, workspace_root)
    return result


class MessagesMutation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    session_id: str
    conversation_id: str | None = None
    workspace_root: str | None = None
    revision: str
    change: Change


@router.post("/api/settings/computer-use/messages")
async def update_messages_permissions(request: MessagesMutation, response: Response):
    response.headers["Cache-Control"] = "no-store"
    _check_messages_owner(request.session_id, request.conversation_id, request.workspace_root)
    return await to_thread_cancel_safe(messages_permissions, request.change, request.revision)


class RemoveAppApproval(BaseModel):
    model_config = ConfigDict(extra="forbid")
    session_id: str
    conversation_id: str | None = None
    workspace_root: str | None = None
    provider_id: Literal["minicode-win32", "minicode-macos", "minicode-native", "installed-source"]
    selection_id: str
    app_id: str


@router.post("/api/settings/computer-use/app-approvals/remove")
async def remove_approval(request: RemoveAppApproval, response: Response):
    response.headers["Cache-Control"] = "no-store"
    session_state = capture_ws_session_state(_state.ws_manager, request.session_id)
    payload = await to_thread_cancel_safe(
        remove_computer_use_app_approval,
        _state.ws_manager,
        session_state=session_state,
        verify_session_state=session_state,
        **request.model_dump(),
    )
    latest_state = capture_ws_session_state(_state.ws_manager, request.session_id)
    if latest_state["active"] != session_state["active"] or latest_state["root"] != session_state["root"]:
        from fastapi import HTTPException
        raise HTTPException(409, "The settings conversation or workspace has changed")
    return payload


class PluginControlOwner(BaseModel):
    model_config = ConfigDict(extra="forbid")
    session_id: str
    conversation_id: str | None = None
    workspace_root: str | None = None
    provider_id: str | None
    selection_id: str
    control_id: Literal["any-app"]


class InstallPluginControl(PluginControlOwner):
    action: Literal["install"]


class SetPluginControlEnabled(PluginControlOwner):
    action: Literal["set_enabled"]
    enabled: bool


PluginControlAction = Annotated[InstallPluginControl | SetPluginControlEnabled, Body(discriminator="action")]


@router.post("/api/settings/computer-use/controls/plugin")
async def mutate_plugin_control(request: PluginControlAction, response: Response):
    from backend.api import routes_skills

    response.headers["Cache-Control"] = "no-store"
    values = request.model_dump()
    session_state = capture_ws_session_state(_state.ws_manager, request.session_id)
    control = await to_thread_cancel_safe(
        selected_computer_use_plugin_control,
        _state.ws_manager,
        session_state=session_state,
        **{key: value for key, value in values.items() if key != "enabled"},
    )
    if request.action == "install":
        mutation = await routes_skills.install_plugin_api(routes_skills.PluginInstallRequest(
            plugin_name=control["plugin_name"], marketplace=control["marketplace"], refresh_marketplace=False,
            workspace_root=request.workspace_root or ""), response)
    else:
        mutation = await routes_skills.update_plugin_state_api(control["plugin_id"],
            routes_skills.PluginStateUpdateRequest(enabled=request.enabled, workspace_root=request.workspace_root or ""), response)
    post_state = capture_ws_session_state(_state.ws_manager, request.session_id)
    result = await to_thread_cancel_safe(
        get_computer_use_settings,
        _state.ws_manager,
        session_id=request.session_id,
        conversation_id=request.conversation_id,
        workspace_root=request.workspace_root,
        session_state=post_state,
        verify_session_state=post_state,
    )
    if "runtime_refresh" in mutation:
        result["runtime_refresh"] = mutation["runtime_refresh"]
    return result
