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
from backend.mcp.app_runtime import validate_host_resource_path
from backend.mcp.app_ui import MCPAppError, registered_app_declaration, resource_csp
from backend.mcp.viewer_catalog import discover_plugin_viewers

router = APIRouter()
_LEGACY_BRIDGE = Path(__file__).parents[1] / "mcp/app_legacy_bridge.js"
_HEAD_OR_COMMENT_RE = re.compile(r"<!--.*?-->|<head\b[^>]*>", re.IGNORECASE | re.DOTALL)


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
    from backend.owner_scope import canonical_workspace_root

    bootstrap = _state.bootstrap
    if bootstrap is None:
        return None
    raw = str(workspace_root or "").strip()
    if raw.startswith("file:"):
        return None
    try:
        root = Path(raw).expanduser() if raw else None
        if root is not None and (not root.is_absolute() or not await asyncio.to_thread(root.is_dir)):
            return None
        requested = canonical_workspace_root(root)
    except (OSError, RuntimeError, ValueError):
        return None

    resolver = getattr(bootstrap, "get_mcp_manager_for_workspace", None)
    if callable(resolver):
        manager = resolver(root)
        if hasattr(manager, "__await__"):
            manager = await manager
    else:
        manager = getattr(bootstrap, "mcp_manager", None)
    if manager is None or bootstrap is not _state.bootstrap:
        return None
    # A missing owner must never borrow the last active window's viewer.
    try:
        owner = canonical_workspace_root(getattr(manager, "workspace_root", None))
    except ValueError:
        return None
    return manager if owner == requested else None


async def _viewer_scope(body: OpenViewerAppRequest, runtime: Any) -> tuple[Any | None, str]:
    from backend.owner_scope import canonical_workspace_root
    from backend.services.workspace_service import conversation_execution_path

    requested = str(body.workspace_root or "").strip()
    resolver = getattr(runtime, "_repository_resolver", None)
    if not callable(resolver):
        return None, requested
    try:
        repo = resolver(body.conversation_id)
        getter = getattr(repo, "get_conversation_summary", None) or getattr(repo, "get_conversation", None)
        if not callable(getter):
            raise RuntimeError("Conversation repository unavailable")
        conversation = await asyncio.to_thread(getter, body.conversation_id)
    except Exception as exc:
        raise MCPAppError(
            "Viewer conversation is unavailable", code="source_unavailable", status=503,
        ) from exc
    if conversation is None:
        raise MCPAppError(
            f"Conversation '{body.conversation_id}' not found", code="conversation_not_found", status=404,
        )
    if getattr(conversation, "archived", False):
        raise MCPAppError(
            "Archived conversations cannot open viewer apps", code="conversation_archived", status=409,
        )

    # Use the same fixed execution directory as the owning WebSocket session.
    owner = conversation_execution_path(conversation)
    if requested:
        try:
            matches = canonical_workspace_root(requested) == canonical_workspace_root(owner)
        except ValueError:
            matches = False
        if not matches:
            raise MCPAppError(
                "workspace_root does not belong to the target conversation",
                code="workspace_mismatch",
                status=403,
            )
    return conversation, owner


@router.get("/api/settings/file-type-handlers/catalog")
async def read_file_type_handlers_catalog(
    response: Response,
    host_id: str = Query(default="local"),
    workspace_root: str | None = Query(default=None),
):
    response.headers["Cache-Control"] = "no-store"
    manager = await _resolve_mcp_manager(workspace_root)
    return discover_plugin_viewers(manager, host_id=host_id or "local")


def _authorize_viewer_open(
    body: OpenViewerAppRequest,
    *,
    manager: Any,
    config: Any,
    tool_def: Any,
    conversation: Any | None,
    effective_workspace_root: str,
) -> bool:
    """Enforce server tool allow/deny lists, managed policies, conversation ownership, and PermissionChecker."""
    from backend.mcp.policy import load_mcp_policy
    from backend.mcp.registry import MCPToolProxy
    from backend.mcp.viewer_catalog import extract_all_tool_entrypoints, is_tool_viewer_eligible
    from backend.permissions.checker import PermissionChecker, PermissionSettings
    from backend.plugins.app_connectors import AppToolPolicyEvaluator
    from backend.tools.base import PermissionLevel
    from backend.ws.utils import normalize_permission_overrides, normalize_tool_patterns

    extracted_entrypoints = extract_all_tool_entrypoints(getattr(tool_def, "meta", None))
    if any(extracted_entrypoints.values()) and not is_tool_viewer_eligible(config, tool_def):
        raise MCPAppError(
            f"Viewer tool '{body.server}/{body.tool}' is not owned by an eligible plugin or connector",
            code="viewer_not_eligible",
            status=403,
        )

    if config is not None:
        enabled_tools = getattr(config, "enabled_tools", None)
        disabled_tools = {str(item) for item in (getattr(config, "disabled_tools", None) or ())}
        if body.tool in disabled_tools or (
            enabled_tools is not None and body.tool not in {str(item) for item in enabled_tools}
        ):
            raise MCPAppError(
                f"Viewer tool '{body.server}/{body.tool}' is disabled by server configuration",
                code="tool_disabled",
                status=403,
            )

    bootstrap = _state.bootstrap
    config_stack = getattr(manager, "_last_config_stack", None)
    if config_stack is None and bootstrap is not None:
        config_stack = getattr(getattr(bootstrap, "config", None), "config_layer_stack", None)

    if (
        config is not None
        and config_stack is not None
        and all(hasattr(config, attr) for attr in ("name", "command", "args", "transport", "url", "source"))
    ):
        mcp_policy = load_mcp_policy(config_stack=config_stack)
        disabled_reason = mcp_policy.disabled_reason(config)
        if not mcp_policy.allows(config) or disabled_reason:
            raise MCPAppError(
                disabled_reason or f"Viewer server '{body.server}' is blocked by MCP policy",
                code="tool_denied",
                status=403,
            )

    meta = getattr(tool_def, "meta", None)
    meta = meta if isinstance(meta, dict) else {}
    ann = getattr(tool_def, "annotations", None)
    ann = ann if isinstance(ann, dict) else {}
    raw_connector_id = meta.get("connector_id")
    connector_id = (
        raw_connector_id.strip()
        if isinstance(raw_connector_id, str) and raw_connector_id.strip()
        else None
    )
    explicit_app_approval: str | None = None
    if config_stack is not None and (body.server == "codex_apps" or connector_id is not None):
        raw_link_id = meta.get("link_id") or meta.get("linkId")
        link_id = raw_link_id.strip() if isinstance(raw_link_id, str) and raw_link_id.strip() else None
        tool_title = ann.get("title") if isinstance(ann.get("title"), str) else getattr(tool_def, "title", None)
        app_policy = AppToolPolicyEvaluator(config_stack).policy(
            connector_id=connector_id,
            tool_name=body.tool,
            destructive_hint=ann.get("destructiveHint"),
            open_world_hint=ann.get("openWorldHint"),
            link_id=link_id,
            tool_title=tool_title if isinstance(tool_title, str) and tool_title.strip() else None,
        )
        if not app_policy.enabled:
            raise MCPAppError(
                f"Viewer tool '{body.server}/{body.tool}' is disabled by app policy",
                code="tool_denied",
                status=403,
            )
        explicit_app_approval = app_policy.approval

    tool_modes = getattr(config, "tool_approval_modes", None) if config is not None else None
    tool_modes = tool_modes if isinstance(tool_modes, dict) else {}
    approval_mode = (
        explicit_app_approval
        or tool_modes.get(body.tool)
        or (getattr(config, "default_tools_approval_mode", None) if config is not None else None)
    )
    read_only_hint = ann.get("readOnlyHint") is True
    destructive_hint = ann.get("destructiveHint") is True
    requires_explicit_approval = (
        approval_mode == "prompt"
        or (approval_mode == "writes" and not read_only_hint)
        or destructive_hint
    )

    read_only = False
    if conversation is not None:
        conv_mode = str(getattr(conversation, "permission_mode", "confirm") or "confirm").strip().lower()
        stored_policy = getattr(conversation, "app_server_policy", None)
        if stored_policy is None:
            snapshot = getattr(conversation, "context_snapshot", None)
            stored_policy = snapshot.get("app_server_policy") if isinstance(snapshot, dict) else None
        stored_sandbox = (
            str(stored_policy.get("sandbox_mode") or "").strip().lower()
            if isinstance(stored_policy, dict)
            else ""
        )
        read_only = conv_mode == "plan" or stored_sandbox == "read-only"

        create_checker = getattr(bootstrap, "create_permission_checker", None) if bootstrap is not None else None
        if callable(create_checker):
            checker = create_checker(
                workspace_root=effective_workspace_root or None,
                config=getattr(bootstrap, "config", None),
            )
        else:
            perm_settings = getattr(getattr(bootstrap, "config", None), "permissions", None)
            checker = PermissionChecker(
                perm_settings if perm_settings is not None else PermissionSettings(),
                workspace_root=effective_workspace_root or None,
            )

        proxy_tool = None
        if hasattr(tool_def, "description") and hasattr(tool_def, "input_schema"):
            try:
                proxy_tool = MCPToolProxy(body.server, tool_def, manager)
            except Exception:
                proxy_tool = None
        tool_name = proxy_tool.name if proxy_tool is not None else f"mcp__{body.server}__{body.tool}"
        perm_ctx = checker.build_context(
            mode=conv_mode,
            session_overrides=normalize_permission_overrides(
                getattr(conversation, "permission_overrides", {})
            ),
            tool_deny_rules=normalize_tool_patterns(
                getattr(conversation, "permission_deny_rules", [])
            ),
            source="mcp.viewer.open",
            sandbox_mode=stored_sandbox or None,
        )
        decision = checker.check(tool_name, body.arguments, context=perm_ctx, tool=proxy_tool)
        if decision == PermissionLevel.ALWAYS_DENY:
            raise MCPAppError(
                f"Viewer tool '{body.server}/{body.tool}' is denied by permission policy",
                code="permission_denied",
                status=403,
            )
        if requires_explicit_approval and decision != PermissionLevel.AUTO:
            raise MCPAppError(
                f"Viewer tool '{body.server}/{body.tool}' requires interactive approval",
                code="approval_required",
                status=403,
            )
    elif requires_explicit_approval:
        raise MCPAppError(
            f"Viewer tool '{body.server}/{body.tool}' requires interactive approval",
            code="approval_required",
            status=403,
        )

    return read_only


def _viewer_tool(body: OpenViewerAppRequest, manager: Any):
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
    return config, tool_def, declaration


@router.post("/api/mcp/apps/viewer/open")
async def open_viewer_app(body: OpenViewerAppRequest):
    async with _app_operation():
        runtime = _runtime()
        prepared_manager = None
        while True:
            conversation, effective_workspace_root = await _viewer_scope(body, runtime)
            manager = await _resolve_mcp_manager(effective_workspace_root)
            if manager is None or runtime is not _runtime() or (
                prepared_manager is not None and manager is not prepared_manager
            ):
                raise MCPAppError("MCP manager is unavailable", code="source_unavailable", status=503)
            config, tool_def, declaration = _viewer_tool(body, manager)
            read_only = _authorize_viewer_open(
                body,
                manager=manager,
                config=config,
                tool_def=tool_def,
                conversation=conversation,
                effective_workspace_root=effective_workspace_root,
            )
            validated_host_resource: dict[str, Any] | None = None
            if body.host_resource is not None:
                if not body.host_resource.resource_uri.startswith("codex-resource://"):
                    raise MCPAppError(
                        "host_resource.resource_uri must use the codex-resource:// scheme",
                        code="invalid_host_resource",
                        status=400,
                    )
                resolved_root, resolved_target = validate_host_resource_path(
                    body.host_resource.path,
                    effective_workspace_root,
                )
                validated_host_resource = body.host_resource.model_dump(exclude_none=True)
                validated_host_resource["path"] = str(resolved_target)
                validated_host_resource["workspace_root"] = str(resolved_root)
                effective_workspace_root = str(resolved_root)
            client = manager.get_client(body.server)
            if client is not None:
                break
            prepare = getattr(manager, "prepare_server_call", None)
            if prepared_manager is not None or not callable(prepare):
                raise MCPAppError(
                    f"Viewer server '{body.server}' is not connected",
                    code="source_unavailable",
                    status=502,
                )
            # A lazy server can reconnect with new tools. Repeat admission once,
            # including the latest conversation permissions, before calling it.
            prepared_manager = manager
            await prepare(body.server)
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
        receipt = runtime.capture_viewer_invocation(
            conversation_id=body.conversation_id,
            manager=manager,
            server_name=body.server,
            tool_def=tool_def,
            declaration=declaration,
            client=client,
            arguments=body.arguments,
            result=result,
            workspace_root=effective_workspace_root,
            host_resource=validated_host_resource,
            read_only=read_only,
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
    runtime = _runtime()
    async with _app_operation():
        runtime.validate_view_scope(invocation_id, conversation_id, view_id)

    async def _stream():
        cleanup = None
        try:
            queue, cleanup = runtime.open_view_event_stream(invocation_id, conversation_id, view_id)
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
        except MCPAppError:
            return
        finally:
            if cleanup is not None:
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
            head = next(
                (
                    match
                    for match in _HEAD_OR_COMMENT_RE.finditer(html)
                    if not match.group(0).startswith("<!--")
                ),
                None,
            )
            html = (html[:head.end()] + script + html[head.end():] if head is not None else
                "<!doctype html><html><head>" + script + "</head><body>" + html + "</body></html>")
        return HTMLResponse(html, headers={"Content-Security-Policy": resource_csp(resource),
            "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store",
            "Permissions-Policy": "camera=(), microphone=(), geolocation=()"})


@router.get("/mcp-app/frame/{token}/legacy.js")
async def app_legacy_bridge(token: str, request: Request):
    async with _app_operation():
        invocation, _ = _frame(request, token)
        globals_payload = {"toolInput": invocation.tool_input,
            "toolOutput": invocation.tool_result.get("structuredContent"),
            "toolResponseMetadata": invocation.tool_result.get("_meta", {}),
            "widgetState": invocation.widget_state, "displayMode": invocation.receipt.declaration.preferred_model_display_mode or "inline"}
        bridge_text = await asyncio.to_thread(_LEGACY_BRIDGE.read_text, encoding="utf-8")
        serialized_globals = json.dumps(globals_payload, ensure_ascii=False).replace("</", "<\\/")
        source = "const initialGlobals = " + serialized_globals + ";\n" + bridge_text
        return Response(source, media_type="text/javascript", headers={"Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff"})
