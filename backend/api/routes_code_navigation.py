"""Code navigation settings and language server inventory API routes."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator

from backend.lsp.editor import CUSTOM_LSP_LANGUAGE_RE, load_custom_editor_lsp_servers
from backend.services.code_navigation_settings import (
    CodeNavigationServerId,
    CodeNavigationUpdateRequest,
    SERVER_LANGUAGES,
    get_code_navigation_snapshot,
    remove_installed_language_server,
    stop_installed_language_server,
    update_code_navigation_settings,
)


router = APIRouter()


class CodeNavigationServerStopRequest(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    server_id: str = Field(min_length=1, max_length=128)
    workspace_root: str = Field(default="", max_length=4096)
    host_id: str = Field(default="local", max_length=128)

    @field_validator("server_id")
    @classmethod
    def validate_server_id(cls, value: str) -> str:
        if value in SERVER_LANGUAGES:
            return value
        custom = load_custom_editor_lsp_servers()
        custom_ids = {str(spec.get("server_id") or "") for spec in custom.values()}
        if value in custom_ids and CUSTOM_LSP_LANGUAGE_RE.match(value.lower()):
            return value
        raise ValueError(f"Unsupported language server id: {value}")


@router.get("/api/settings/code-navigation")
def get_code_navigation_settings_api(
    response: Response,
    workspace_root: str = "",
    host_id: str = "local",
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    return get_code_navigation_snapshot(workspace_root=workspace_root, host_id=host_id)


@router.put("/api/settings/code-navigation")
async def put_code_navigation_settings_api(
    request: CodeNavigationUpdateRequest,
    response: Response,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    try:
        return await update_code_navigation_settings(request)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    except OSError as error:
        raise HTTPException(500, str(error)) from error


@router.post("/api/settings/code-navigation/servers/stop")
async def stop_code_navigation_server_api(
    request: CodeNavigationServerStopRequest,
    response: Response,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    try:
        return await stop_installed_language_server(
            request.server_id,
            workspace_root=request.workspace_root,
            host_id=request.host_id,
        )
    except (RuntimeError, OSError) as error:
        raise HTTPException(500, str(error)) from error


@router.post("/api/settings/code-navigation/servers/remove")
async def remove_code_navigation_server_api(
    request: CodeNavigationServerStopRequest,
    response: Response,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    try:
        return await remove_installed_language_server(
            request.server_id,
            workspace_root=request.workspace_root,
            host_id=request.host_id,
        )
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    except (RuntimeError, OSError) as error:
        raise HTTPException(500, str(error)) from error
