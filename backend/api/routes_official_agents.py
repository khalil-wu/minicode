"""Conversation-independent official agent configuration and native login."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field

from backend.services.official_agents_service import OfficialAgentError, get_official_agents_service

router = APIRouter(prefix="/api/official-agents")


class ConnectionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    provider: str | None = None
    name: str | None = None
    binary_path: str | None = None
    enabled: bool | None = None
    arguments: list[str] | None = None
    confirm_sensitive_change: bool | None = None


class ConnectInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    provider: str = Field(min_length=1, max_length=100)


class LoginMethod(BaseModel):
    model_config = ConfigDict(extra="forbid")
    method_id: str | None = Field(default=None, max_length=128)


class LoginConsent(BaseModel):
    model_config = ConfigDict(extra="forbid")
    interaction_id: str = Field(min_length=1, max_length=128)
    action: str = Field(pattern="^(accept|decline)$")


class LoginCode(BaseModel):
    model_config = ConfigDict(extra="forbid")
    code: str = Field(min_length=1, max_length=8192)


class EnvSecretsInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    env: dict[str, str]


async def _call(name: str, *args):
    try:
        return await getattr(get_official_agents_service(), name)(*args)
    except OfficialAgentError as error:
        raise HTTPException(error.status_code, str(error)) from error


@router.get("")
def list_official_agents(response: Response):
    response.headers["Cache-Control"] = "no-store"
    try:
        return get_official_agents_service().list_connections()
    except OfficialAgentError as error:
        raise HTTPException(error.status_code, str(error)) from error


def _connection_payload(request: ConnectionInput) -> dict:
    payload = request.model_dump(exclude_unset=True)
    confirm = payload.pop("confirm_sensitive_change", None)
    has_exec_override = bool(str(payload.get("binary_path") or "").strip()) or bool(payload.get("arguments"))
    if has_exec_override and confirm is False:
        raise HTTPException(409, "Modifying executable path or arguments requires explicit confirmation.")
    return payload


@router.post("")
async def create_official_agent(request: ConnectionInput):
    return await _call("create", _connection_payload(request))


@router.post("/connect")
async def connect_official_agent(request: ConnectInput):
    return await _call("connect", request.provider)


@router.post("/providers/{provider}/install")
async def install_official_agent_provider(provider: str):
    return await _call("install_provider", provider)


@router.post("/quotas/refresh")
async def refresh_all_official_agent_quotas():
    return await _call("refresh_all_quotas", True)


@router.get("/registry")
async def search_official_agent_registry(response: Response, query: str = Query(default="", max_length=200)):
    response.headers["Cache-Control"] = "no-store"
    try:
        return await get_official_agents_service().registry.search(query)
    except OfficialAgentError as error:
        raise HTTPException(error.status_code, str(error)) from error


@router.post("/registry/{agent_id}/install")
async def install_official_agent_registry(agent_id: str):
    try:
        service = get_official_agents_service()
        return await service.registry.install(agent_id, service)
    except OfficialAgentError as error:
        raise HTTPException(error.status_code, str(error)) from error


@router.post("/registry/{agent_id}/connect-local")
async def connect_local_official_agent_registry(agent_id: str):
    try:
        service = get_official_agents_service()
        return await service.registry.connect_local(agent_id, service)
    except OfficialAgentError as error:
        raise HTTPException(error.status_code, str(error)) from error


@router.get("/{connection_id}")
def get_official_agent(connection_id: str, response: Response):
    response.headers["Cache-Control"] = "no-store"
    try:
        return get_official_agents_service().get_connection(connection_id)
    except OfficialAgentError as error:
        raise HTTPException(error.status_code, str(error)) from error


@router.put("/{connection_id}")
async def update_official_agent(connection_id: str, request: ConnectionInput):
    return await _call("update", connection_id, _connection_payload(request))


@router.delete("/{connection_id}")
async def remove_official_agent(connection_id: str):
    return await _call("remove", connection_id)


@router.post("/{connection_id}/refresh")
async def refresh_official_agent(connection_id: str):
    return await _call("start", connection_id, "refresh")


@router.post("/{connection_id}/quota/refresh")
async def refresh_official_agent_quota(connection_id: str):
    return await _call("refresh_quota", connection_id, True)


@router.post("/{connection_id}/install")
async def install_official_agent(connection_id: str):
    return await _call("start", connection_id, "install")


@router.post("/{connection_id}/uninstall")
async def uninstall_official_agent(connection_id: str):
    return await _call("uninstall_runtime", connection_id)


@router.post("/{connection_id}/env")
async def set_official_agent_env(connection_id: str, request: EnvSecretsInput):
    return await _call("set_env_secrets", connection_id, request.env)


@router.post("/{connection_id}/login")
async def login_official_agent(connection_id: str, request: LoginMethod | None = None):
    return await _call("start", connection_id, "login", request.method_id if request else None)


@router.post("/{connection_id}/login/{operation_id}/submit")
async def submit_official_agent_code(connection_id: str, operation_id: str, request: LoginCode):
    return await _call("submit_code", connection_id, operation_id, request.code)


@router.post("/{connection_id}/login/{operation_id}/respond")
async def respond_official_agent_login(connection_id: str, operation_id: str, request: LoginConsent):
    return await _call("respond_login", connection_id, operation_id, request.interaction_id, request.action)


@router.post("/{connection_id}/login/{operation_id}/cancel")
async def cancel_official_agent_login(connection_id: str, operation_id: str):
    return await _call("cancel", connection_id, operation_id)


@router.post("/{connection_id}/logout")
async def logout_official_agent(connection_id: str):
    return await _call("logout", connection_id)
