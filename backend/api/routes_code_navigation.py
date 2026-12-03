"""Code navigation settings and language server inventory API routes."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, ConfigDict

from backend.services.code_navigation_settings import (
    CodeNavigationServerId,
    CodeNavigationUpdateRequest,
    get_code_navigation_snapshot,
    stop_installed_language_server,
    update_code_navigation_settings,
)


router = APIRouter()


class CodeNavigationServerStopRequest(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    server_id: CodeNavigationServerId
    workspace_root: str = ""
    host_id: str = "local"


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
