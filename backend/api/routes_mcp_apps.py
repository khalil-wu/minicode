"""Authenticated App host RPC and single-invocation HTML capabilities."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
from pathlib import Path
import re
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import HTMLResponse, Response, StreamingResponse
from mcp.shared.exceptions import McpError
from pydantic import BaseModel, ConfigDict, Field

from backend.api import _state
from backend.mcp.app_ui import MCPAppError, registered_app_declaration, resource_csp
from backend.mcp.viewer_catalog import discover_plugin_viewers

router = APIRouter()
_LEGACY_BRIDGE = Path(__file__).parents[1] / "mcp/app_legacy_bridge.js"


class AppScope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    conversation_id: str


class AppView(AppScope):
    view_id: str


class AppRequest(AppView):
    method: str
    params: dict[str, Any]


class ViewerHostResource(BaseModel):
    model_config = ConfigDict(extra="forbid")
    resource_uri: str
    path: str
    host_id: str | None = None
    extension: str | None = None


class OpenViewerAppRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    conversation_id: str
    server: str
    tool: str
    resource_uri: str
    arguments: dict[str, Any] = Field(default_factory=dict)
    workspace_root: str | None = None
    host_resource: ViewerHostResource | None = None


def _extract_tool_error_message(result: Any, fallback: str) -> str:
    content = getattr(result, "content", None)
    if content is None and isinstance(getattr(result, "wire_result", None), dict):
        content = result.wire_result.get("content")
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, dict):
                text = item.get("text")
                if isinstance(text, str) and text.strip():
                    parts.append(text.strip())
            elif isinstance(item, str) and item.strip():
                parts.append(item.strip())
        if parts:
            return "\n".join(parts)
    if isinstance(content, str) and content.strip():
        return content.strip()
    return fallback


def _runtime():
    if _state.bootstrap is None:
        raise HTTPException(503, detail={"code": "app_unavailable", "message": "MCP App host is unavailable"})
    return _state.bootstrap.mcp_apps


async def _resolve_mcp_manager(workspace_root: str | None = None):
    if _state.bootstrap is None:
        return None
    if workspace_root:
        resolver = getattr(_state.bootstrap, "get_mcp_manager_for_workspace", None)
        if callable(resolver):
            resolved = resolver(Path(workspace_root).expanduser())
            if hasattr(resolved, "__await__"):
                resolved = await resolved
            if resolved is not None:
                return resolved
    return getattr(_state.bootstrap, "mcp_manager", None)


@router.get("/api/settings/file-type-handlers/catalog")
async def read_file_type_handlers_catalog(
    response: Response,
    host_id: str = Query(default="local"),
    workspace_root: str | None = Query(default=None),
):
    response.headers["Cache-Control"] = "no-store"
    manager = await _resolve_mcp_manager(workspace_root)
    return discover_plugin_viewers(manager, host_id=host_id or "local")


@router.post("/api/mcp/apps/viewer/open")
async def open_viewer_app(body: OpenViewerAppRequest):
    async with _app_operation():
        manager = await _resolve_mcp_manager(body.workspace_root)
        if manager is None:
            raise MCPAppError("MCP manager is unavailable", code="source_unavailable", status=503)
        get_config = getattr(manager, "get_server_config", None)
        config = get_config(body.server) if callable(get_config) else None
        if config is not None and not getattr(config, "enabled", True):
            raise MCPAppError(
                f"Viewer server '{body.server}' is disabled or unavailable",
                code="source_unavailable",
                status=410,
            )
        tools_by_server = manager.get_all_tools() or {}
        tool_def = next(
            (t for t in tools_by_server.get(body.server, ()) if getattr(t, "name", None) == body.tool),
            None,
        )
        if tool_def is None:
            raise MCPAppError(
                f"Viewer tool '{body.server}/{body.tool}' is no longer installed",
                code="viewer_unavailable",
                status=404,
            )
        declaration = registered_app_declaration(getattr(tool_def, "meta", None))
        if declaration is None or declaration.resource_uri != body.resource_uri:
            raise MCPAppError(
                f"Viewer tool '{body.server}/{body.tool}' does not declare resource '{body.resource_uri}'",
                code="viewer_unavailable",
                status=409,
            )
        client = manager.get_client(body.server)
        if client is None:
            prepare = getattr(manager, "prepare_server_call", None)
            if callable(prepare):
                await prepare(body.server)
                client = manager.get_client(body.server)
        if client is None:
            raise MCPAppError(
                f"Viewer server '{body.server}' is not connected",
                code="source_unavailable",
                status=502,
            )
        if body.host_resource is not None:
            if not body.host_resource.resource_uri.startswith("codex-resource://"):
                raise MCPAppError(
                    "host_resource.resource_uri must use the codex-resource:// scheme",
                    code="invalid_host_resource",
                    status=400,
                )
            if not body.host_resource.path.strip() or "\x00" in body.host_resource.path:
                raise MCPAppError(
                    "host_resource.path must be a valid file path",
                    code="invalid_host_resource",
                    status=400,
                )
        result = await client.call_tool(body.tool, body.arguments)
        wire_error = (
            bool(result.wire_result.get("isError"))
            if isinstance(getattr(result, "wire_result", None), dict)
            else False
        )
        if bool(getattr(result, "is_error", False)) or wire_error:
            raise MCPAppError(
                _extract_tool_error_message(
                    result,
                    f"Viewer tool '{body.server}/{body.tool}' returned an error",
                ),
                code="viewer_tool_error",
                status=502,
            )
        receipt = _runtime().capture_viewer_invocation(
            conversation_id=body.conversation_id,
            manager=manager,
            server_name=body.server,
            tool_def=tool_def,
            declaration=declaration,
            client=client,
            arguments=body.arguments,
            result=result,
            workspace_root=body.workspace_root or "",
            host_resource=(
                body.host_resource.model_dump(exclude_none=True)
                if body.host_resource is not None
                else None
            ),
        )
        return receipt.public_fields()["mcp_app"]


@asynccontextmanager
async def _app_operation():
    try:
        yield
    except MCPAppError as error:
        raise HTTPException(error.status, detail={"code": error.code, "message": str(error)}) from error
    except McpError as error:
        raise HTTPException(502, detail={"code": "mcp_error", "message": error.error.message,
            "mcp_code": error.error.code}) from error
    except (ConnectionError, TimeoutError) as error:
        raise HTTPException(502, detail={"code": "source_unavailable", "message": str(error)}) from error


@router.post("/api/mcp/apps/{invocation_id}/open")
async def open_app(invocation_id: str, scope: AppScope, request: Request):
    async with _app_operation():
        view = await _runtime().open(invocation_id, scope.conversation_id)
        frame_url = request.url.replace(scheme="http", hostname=view.pop("hostname"),
            path=f"/mcp-app/frame/{view.pop('frameToken')}", query="")
        return {**view, "frameUrl": str(frame_url), "frameOrigin": f"{frame_url.scheme}://{frame_url.netloc}"}


@router.post("/api/mcp/apps/{invocation_id}/request")
async def app_request(invocation_id: str, body: AppRequest):
    async with _app_operation():
        return await _runtime().request(invocation_id, body.conversation_id, body.view_id, body.method, body.params)


@router.get("/api/mcp/apps/{invocation_id}/events")
async def app_events(
    invocation_id: str,
    request: Request,
    conversation_id: str = Query(..., min_length=1),
    view_id: str = Query(..., min_length=1),
):
    async with _app_operation():
        queue, cleanup = _runtime().open_view_event_stream(invocation_id, conversation_id, view_id)

    async def _stream():
        try:
            yield ": connected\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=15.0)
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                if event is None:
                    break
                payload = json.dumps(event, ensure_ascii=False, separators=(",", ":"))
                yield f"event: notification\ndata: {payload}\n\n"
        finally:
            cleanup()

    return StreamingResponse(
        _stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-store",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/api/mcp/apps/{invocation_id}/close")
async def close_app(invocation_id: str, body: AppView):
    async with _app_operation():
        await _runtime().close_view(invocation_id, body.conversation_id, body.view_id)
        return {}


def _frame(request: Request, token: str):
    return _runtime().frame(token, request.url.hostname or "")


@router.get("/mcp-app/frame/{token}")
async def app_frame(token: str, request: Request):
    async with _app_operation():
        invocation, _ = _frame(request, token)
        resource = invocation.resource
        html = resource.html
        if resource.mime_type == "text/html+skybridge":
            script = f'<script src="/mcp-app/frame/{token}/legacy.js"></script>'
            head = re.search(r"<head\b[^>]*>", html, re.IGNORECASE)
            html = (html[:head.end()] + script + html[head.end():] if head is not None else
                "<!doctype html><html><head>" + script + "</head><body>" + html + "</body></html>")
        return HTMLResponse(html, headers={"Content-Security-Policy": resource_csp(resource),
            "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store",
            "Permissions-Policy": "camera=(), microphone=(), geolocation=()"})


@router.get("/mcp-app/frame/{token}/legacy.js")
async def app_legacy_bridge(token: str, request: Request):
    async with _app_operation():
        invocation, _ = _frame(request, token)
        globals = {"toolInput": invocation.tool_input,
            "toolOutput": invocation.tool_result.get("structuredContent"),
            "toolResponseMetadata": invocation.tool_result.get("_meta", {}),
            "widgetState": invocation.widget_state, "displayMode": invocation.receipt.declaration.preferred_model_display_mode or "inline"}
        source = "const initialGlobals = " + json.dumps(globals, ensure_ascii=False) + ";\n" + _LEGACY_BRIDGE.read_text(encoding="utf-8")
        return Response(source, media_type="text/javascript", headers={"Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff"})
