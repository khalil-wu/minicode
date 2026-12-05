"""
MiniCode Backend entry point.

Provides two interfaces:
  - POST /api/chat  - REST API (Phase 1 compatible, synchronous blocking)
  - WS   /ws        - WebSocket (streaming, full Agent Loop)

Startup initialisation:
  - MCP Server manager (loads from .mcp.json and starts)
  - Skills discovery and manager
  - File memory system
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import signal
from contextlib import asynccontextmanager
from typing import Any
from urllib.parse import urlsplit

import httpx
from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from backend.api.status_gzip import StatusGzipMiddleware
from fastapi.responses import FileResponse, Response
from backend.api.static_files import WebAssetFiles
from starlette.websockets import WebSocketState

from backend.agent.message import AgentEvent
from backend.artifact.store import ArtifactStore
from backend.bootstrap.app import AppBootstrap
from backend.config import DATA_ROOT, PROJECT_ROOT, load_config
from backend.public_asset_root import PUBLIC_ASSET_ROOT
from backend.runtime_env import ensure_utf8_console_logging
from backend.version import __version__
from backend.llm.model_registry import create_session_llm as _create_session_llm
from backend.ui.preferences import UIPreferencesStore
from backend.workspace import create_workspace_router
from backend.ws.manager import _dispose_unadopted_connection_resources

# ── Decomposed sub-modules ──
from backend.api.auth import (
    _is_artifact_asset_token_authorized,
    _is_attachment_asset_token_authorized,
    _is_plugin_asset_token_authorized,
    _is_skill_asset_token_authorized,
    _is_workspace_browser_raw_token_authorized,
    _is_workspace_raw_token_authorized,
    _is_runtime_authorized,
    _is_websocket_authorized,
    _runtime_token_configured,
    _websocket_accept_subprotocol,
)
from backend.services.tool_registry_factory import build_tool_registry
from backend.api.routes_health import _build_status_payload, get_mcp_manager
from backend.api.routes_chat import router as chat_router
from backend.api.routes_storage import router as storage_router
from backend.api.routes_general_maintenance import router as general_maintenance_router
from backend.api.routes_llm import router as llm_router
from backend.api.routes_voice import router as voice_router
from backend.api.routes_github import router as github_router
from backend.api.routes_official_agents import router as official_agents_router
from backend.api.routes_official_conversations import router as official_conversations_router
from backend.api.routes_git_settings import router as git_settings_router
from backend.api.routes_code_navigation import router as code_navigation_router
from backend.api.routes_projects import router as projects_router
from backend.api.routes_thread_metadata import router as thread_metadata_router
from backend.api.routes_import import router as import_router, start_import_sync, stop_import_sync
from backend.api.routes_worktree_settings import router as worktree_settings_router
from backend.api.routes_local_environments import router as local_environments_router
from backend.api.routes_pets import router as pets_router
from backend.api.routes_skills import router as skills_router
from backend.api.routes_agents import router as agents_router
from backend.api.routes_replay import router as replay_router
from backend.api.routes_health import router as health_router
from backend.api.routes_mcp_apps import router as mcp_apps_router
from backend.api.routes_computer_use import router as computer_use_router
from backend.api.routes_visualizations import router as visualizations_router
from backend.api.routes_app_tools import router as app_tools_router
from backend.mcp.app_ui import is_app_sandbox_hostname, is_app_sandbox_origin
from backend.api import _state

logger = logging.getLogger(__name__)

# UTF-8 console/logging so Chinese log output is not mojibake'd by the Windows
# console codepage. Idempotent; runs once at import.
ensure_utf8_console_logging()

# ── Windows event loop policy ──
if hasattr(asyncio, "WindowsProactorEventLoopPolicy"):
    try:
        asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())
    except Exception as exc:
        logger.warning("Failed to set WindowsProactorEventLoopPolicy: %s", exc)



# ── Frontend paths ──

# Prefer built Vite assets when they exist; otherwise proxy to the dev server.
FRONTEND_DIST = PROJECT_ROOT / "frontend" / "dist"
FRONTEND_SRC = PROJECT_ROOT / "frontend"
FRONTEND_DIR = FRONTEND_DIST if FRONTEND_DIST.is_dir() else FRONTEND_SRC
IS_PRODUCTION = FRONTEND_DIR == FRONTEND_DIST


# ── MCP status broadcast callback (used by AppBootstrap) ──

async def _broadcast_mcp_status_change(
    server_name: str,
    _status: Any,
    manager: Any | None = None,
) -> None:
    """Push MCP status + per-server lifecycle/progress to every connected session.

    ``mcp_status`` keeps carrying the whole list (back-compat). ``mcp.lifecycle``
    and ``mcp.progress`` are per-server so the UI can surface auth/reconnect/failed
    state and connect progress without diffing the list. Fired on every status
    change, including health-loop auto-reconnects.
    """
    _state.invalidate_status_cache()
    manager = manager or get_mcp_manager()
    if manager is None:
        return
    iter_sessions = getattr(_state.ws_manager, "iter_sessions", None)
    if callable(iter_sessions):
        all_sessions = list(iter_sessions())
    else:
        raw_sessions = getattr(_state.ws_manager, "_sessions", None)
        all_sessions = list(raw_sessions.values()) if isinstance(raw_sessions, dict) else []
    sessions = [
        session
        for session in all_sessions
        if getattr(session, "mcp_manager", None) is manager
        and session.is_connected
    ]
    from backend.services.mcp_service import get_mcp_status
    from backend.ws.mcp_projection import send_mcp_projection

    servers = get_mcp_status(manager)
    for session in sessions:
        await send_mcp_projection(session, manager, {"type": "mcp_status", "servers": servers})
    lifecycle = manager.get_server_lifecycle(server_name)
    if lifecycle is not None:
        for session in sessions:
            await send_mcp_projection(session, manager, {"type": "mcp.lifecycle", **lifecycle})
    progress = manager.get_server_progress(server_name)
    if progress is not None:
        for session in sessions:
            await send_mcp_projection(session, manager, {"type": "mcp.progress", **progress})

    # Compatibility for pre-session manager doubles and integrations.  The
    # production WebSocketManager exposes concrete sessions above, where
    # manager identity is required and cross-workspace broadcast is impossible.
    if not all_sessions:
        broadcast_event = getattr(_state.ws_manager, "broadcast_event", None)
        if callable(broadcast_event):
            await broadcast_event(
                AgentEvent(type="mcp_status", data={"servers": servers})
            )
            if lifecycle is not None:
                await broadcast_event(AgentEvent(type="mcp.lifecycle", data=lifecycle))
            if progress is not None:
                await broadcast_event(AgentEvent(type="mcp.progress", data=progress))


async def _broadcast_mcp_oauth_login_completed(manager: Any, payload: dict[str, Any]) -> None:
    """Publish the SDK completion even when an observer changed workspaces."""
    from backend.services.mcp_service import get_mcp_status
    from backend.ws.mcp_projection import send_mcp_projection

    try:
        if payload["success"]:
            await _state.bootstrap.reload_mcp_managers(exclude=manager)
    finally:
        _state.invalidate_status_cache()
        for session in _state.ws_manager.iter_sessions():
            if not session.is_connected:
                continue
            if session.mcp_manager is manager:
                session.refresh_tool_registry_if_mcp_changed(allow_when_busy=False)
                await send_mcp_projection(session, manager, {"type": "mcp_status", "servers": get_mcp_status(manager)})
            await session.send_payload({
                "type": "mcp.oauth.login.completed", **payload,
                "workspace_root": str(manager.workspace_root or ""),
            }, log_context="mcp.oauth.login.completed")


# ── FastAPI application ──

@asynccontextmanager
async def lifespan(app: FastAPI):
    """Application lifecycle - delegates to AppBootstrap."""
    from backend.security.process_hardening import pre_main_hardening

    pre_main_hardening()

    bootstrap = AppBootstrap(
        build_tool_registry=build_tool_registry,
        build_status_payload=_build_status_payload,
        create_session_llm=_create_session_llm,
        ws_manager=_state.ws_manager,
        on_mcp_status_change=_broadcast_mcp_status_change,
        on_mcp_oauth_login_completed=_broadcast_mcp_oauth_login_completed,
        status_cache_ttl_seconds=_state.STATUS_CACHE_TTL_SECONDS,
    )
    _state.bootstrap = bootstrap
    try:
        await bootstrap.startup()
        await start_import_sync()
        warmup_task: asyncio.Task[None] | None = None
        if not os.environ.get("PYTEST_CURRENT_TEST"):
            try:
                from backend.artifact.store import ArtifactStore
                from backend.services.tool_registry_factory import get_attachment_store

                await asyncio.to_thread(
                    get_attachment_store().prune_unreferenced_drafts,
                    max_age_seconds=86_400.0,
                    artifact_store=ArtifactStore(),
                )
            except Exception as exc:
                logger.debug("Startup draft attachment prune skipped: %s", exc)
            from backend.services.official_agents_service import get_official_agents_service
            warmup_task = asyncio.create_task(
                get_official_agents_service().warm_enabled_connections(),
                name="official-agents-warmup",
            )
        logger.info("MiniCode Backend startup complete")
        try:
            yield
        finally:
            if warmup_task is not None and not warmup_task.done():
                warmup_task.cancel()
                await asyncio.gather(warmup_task, return_exceptions=True)
            await stop_import_sync()
            from backend.services.official_agents_service import close_official_agents_service
            await close_official_agents_service()
            from backend.workspace.dap_debugger import get_dap_session_manager
            await get_dap_session_manager().aclose_all()
    finally:
        bootstrap.begin_drain()
        bootstrap_closed = False
        try:
            await _state.ws_manager.shutdown(reason="application_shutdown")
        finally:
            from backend.agent.runtime import default_runtime_if_initialized
            runtime = default_runtime_if_initialized()
            try:
                try:
                    if runtime is not None and not await runtime.aclose(release_lease=False):
                        raise RuntimeError("Agent runtime still owns unsettled child thread resources")
                finally:
                    await bootstrap.shutdown()
                    bootstrap_closed = True
            finally:
                if bootstrap_closed and _state.bootstrap is bootstrap:
                    _state.bootstrap = None
                # Relinquish the process lease after its session and service
                # teardown, including interrupted startup.
                if runtime is not None:
                    runtime.close(release_lease=True)
        logger.info("MiniCode Backend shutdown complete")


app = FastAPI(
    title="MiniCode Agent API",
    description="AI coding assistant backend - REST and WebSocket interfaces",
    version=__version__,
    lifespan=lifespan,
)


@app.post("/api/runtime/shutdown")
async def shutdown_runtime(request: Request) -> dict[str, bool]:
    """Ask the local sidecar to enter Uvicorn's normal lifespan shutdown."""
    if not _is_runtime_authorized(request):
        from fastapi import HTTPException

        raise HTTPException(status_code=401, detail="Unauthorized")
    loop = asyncio.get_running_loop()
    loop.call_later(0.2, lambda: signal.raise_signal(signal.SIGINT))
    return {"accepted": True}


# ── CORS configuration ──

def _configured_cors_origins() -> list[str]:
    configured = os.environ.get("MINICODE_CORS_ORIGINS", "")
    return list(dict.fromkeys(origin.strip() for origin in configured.split(",") if origin.strip()))


def _build_cors_origins() -> list[str]:
    origins = _configured_cors_origins()
    runtime_frontend = os.environ.get("MINICODE_FRONTEND_URL") or os.environ.get("VITE_DEV_FRONTEND_ORIGIN")
    if runtime_frontend:
        parsed = urlsplit(runtime_frontend.strip())
        if parsed.scheme in {"http", "https"} and parsed.netloc:
            origins.append(f"{parsed.scheme}://{parsed.netloc}")
    if os.environ.get("MINICODE_RUNTIME_TOKEN"):
        # Electron's packaged file:// renderer sends Origin: null for
        # cross-origin backend fetches. The runtime token remains the auth gate.
        origins.append("null")
    if IS_PRODUCTION:
        return list(dict.fromkeys(origin for origin in origins if origin))
    return list(
        dict.fromkeys(
            [
                *origins,
                "http://localhost",
                "http://127.0.0.1",
                "http://localhost:5173",
                "http://127.0.0.1:5173",
            ]
        )
    )


def _build_cors_origin_regex() -> str | None:
    if os.environ.get("MINICODE_DISABLE_DEV_CORS") == "1":
        return None
    if IS_PRODUCTION:
        return None
    return r"https?://(localhost|127\.0\.0\.1):(5[1-2][0-9]{2}|80[0-9]{2})"


def _websocket_origin_allowed(websocket: WebSocket) -> bool:
    """Validate the WebSocket handshake Origin against the CORS allowlist.

    Browsers do NOT apply the Same-Origin Policy or CORS preflight to the
    WebSocket handshake, and CORSMiddleware only governs HTTP. Without this,
    in tokenless mode (loopback trusted) any web page the user visits could open
    ws://127.0.0.1/ws and drive the full agent — Cross-Site WebSocket Hijacking.
    We reuse the exact same allowlist HTTP fetches trust (no new config): the
    built origin list + the dev regex. A missing Origin (non-browser client:
    Electron file:// sends "null", native tools send none) is allowed — those
    are not the CSWSH vector and remain gated by the token/host auth above.
    """
    origin = websocket.headers.get("origin")
    if is_app_sandbox_hostname(websocket.url.hostname) or is_app_sandbox_origin(origin):
        return False
    if origin is None:
        return True  # non-browser client; token/host auth is the gate
    origin = origin.strip()
    if not origin or origin == "null":
        # Opaque browser origins are indistinguishable from a hostile local web
        # page. Electron may use them only when the per-launch token is active.
        return _runtime_token_configured() and _is_websocket_authorized(websocket)
    if origin == "file://":
        # Chromium uses this Origin for the unpackaged Electron renderer on
        # Windows. Keep it behind the same runtime-token check as packaged
        # Electron instead of rejecting an otherwise authenticated desktop.
        return _runtime_token_configured() and _is_websocket_authorized(websocket)
    # The HTTP server also serves the production UI. Its own loopback origin
    # remains valid when the backend uses a port outside the dev-server range.
    scheme = "https" if websocket.url.scheme == "wss" else "http"
    if (
        websocket.url.hostname in {"localhost", "127.0.0.1", "::1"}
        and origin == f"{scheme}://{websocket.url.netloc}"
    ):
        return True
    allowed = _build_cors_origins()
    if origin in allowed:
        return True
    regex = _build_cors_origin_regex()
    if regex is not None and re.fullmatch(regex, origin):
        return True
    return False


# ── Middleware ──

@app.middleware("http")
async def _api_v1_path_alias(request: Request, call_next):
    """Rewrite /api/v1/* -> /api/* so v1 callers reach the same handlers."""
    path = request.scope.get("path", "")
    # HTML capabilities are the sandbox's entire HTTP authority. In tokenless
    # loopback mode the normal API gate alone cannot distinguish this origin.
    sandbox_host = is_app_sandbox_hostname(request.url.hostname)
    sandbox_origin = is_app_sandbox_origin(request.headers.get("origin"))
    if sandbox_host or sandbox_origin:
        if not (sandbox_host and request.method == "GET"
                and re.fullmatch(r"/mcp-app/frame/[A-Za-z0-9_-]+(?:/legacy\.js)?", path)):
            return Response("MCP App origin cannot access the host runtime", status_code=403)
    is_embedded_asset_authorized = (
        _is_artifact_asset_token_authorized(request)
        or _is_attachment_asset_token_authorized(request)
        or _is_workspace_raw_token_authorized(request)
        or _is_workspace_browser_raw_token_authorized(request)
        or _is_skill_asset_token_authorized(request)
        or _is_plugin_asset_token_authorized(request)
    )
    if (
        request.method != "OPTIONS"
        and path.startswith("/api/")
        and not is_embedded_asset_authorized
        and not _is_runtime_authorized(request)
    ):
        return Response("Unauthorized", status_code=401)
    if path.startswith("/api/v1/"):
        rewritten = "/api/" + path[len("/api/v1/"):]
        request.scope["path"] = rewritten
        raw_path = request.scope.get("raw_path")
        if isinstance(raw_path, bytes) and raw_path.startswith(b"/api/v1/"):
            request.scope["raw_path"] = b"/api/" + raw_path[len(b"/api/v1/"):]
    return await call_next(request)


app.add_middleware(
    CORSMiddleware,
    allow_origins=_build_cors_origins(),
    allow_origin_regex=_build_cors_origin_regex(),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


app.add_middleware(StatusGzipMiddleware, minimum_size=4096)


# ── Existing sub-routers ──




# ── Decomposed API routers ──

app.include_router(chat_router)
app.include_router(storage_router)
app.include_router(general_maintenance_router)
app.include_router(llm_router)
app.include_router(voice_router)
app.include_router(github_router)
app.include_router(official_agents_router)
app.include_router(official_conversations_router)
app.include_router(git_settings_router)
app.include_router(code_navigation_router)
app.include_router(projects_router)
app.include_router(thread_metadata_router)
app.include_router(import_router)
app.include_router(worktree_settings_router)
app.include_router(local_environments_router)
app.include_router(pets_router)
app.include_router(skills_router)
app.include_router(agents_router)
app.include_router(replay_router)
app.include_router(health_router)
app.include_router(mcp_apps_router)
app.include_router(computer_use_router)
app.include_router(visualizations_router)
app.include_router(app_tools_router)


# ── Workspace router ──

app.include_router(create_workspace_router())


# ── Static file serving ──

# Prefer Vite build artifacts (dist/), proxy to Vite dev server in development
_public_dir = FRONTEND_DIST if IS_PRODUCTION else PUBLIC_ASSET_ROOT
app.mount("/apps", WebAssetFiles(directory=str(_public_dir / "apps")), name="app-icons")
app.mount("/pets", WebAssetFiles(directory=str(_public_dir / "pets")), name="pet-assets")
if IS_PRODUCTION:
    # Production: serve static assets from dist/
    app.mount("/assets", WebAssetFiles(directory=str(FRONTEND_DIST / "assets")), name="assets")
    if (FRONTEND_DIST / "fonts").is_dir():
        app.mount("/fonts", WebAssetFiles(directory=str(FRONTEND_DIST / "fonts")), name="fonts")
    logger.info("Frontend: production mode, serving dist/")
else:
    # Development: proxy frontend resource requests to Vite dev server
    _vite_dev_origin = os.environ.get("MINICODE_FRONTEND_URL") or os.environ.get("VITE_DEV_FRONTEND_ORIGIN") or "http://localhost:5173"
    _vite_client = httpx.AsyncClient(base_url=_vite_dev_origin, timeout=5.0)
    logger.info("Frontend: dev mode, proxying to Vite dev server (%s)", _vite_dev_origin)

    async def _proxy_vite_request(path: str) -> Response:
        try:
            resp = await _vite_client.get(path)
            content_type = resp.headers.get("content-type", "text/plain")
            return Response(
                content=resp.content,
                status_code=resp.status_code,
                media_type=content_type,
            )
        except Exception as exc:
            logger.debug("Vite proxy request failed: %s", exc)
            return Response(
                content="Vite dev server is not running. Start it with npm run dev.",
                status_code=502,
            )

    @app.api_route("/src/{path:path}", methods=["GET"])
    async def proxy_vite_src(path: str):
        """Proxy /src/* requests to the Vite dev server."""
        return await _proxy_vite_request(f"/src/{path}")

    @app.api_route("/@react-refresh", methods=["GET"])
    async def proxy_vite_react_refresh():
        """Proxy the React Refresh runtime from Vite."""
        return await _proxy_vite_request("/@react-refresh")

    @app.api_route("/@id/{path:path}", methods=["GET"])
    @app.api_route("/@vite/{path:path}", methods=["GET"])
    @app.api_route("/@fs/{path:path}", methods=["GET"])
    @app.api_route("/node_modules/{path:path}", methods=["GET"])
    async def proxy_vite_other(request: Request, path: str):
        """Proxy Vite special runtime/module paths."""
        return await _proxy_vite_request(request.url.path)


_FAVICON_SVG = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">'
    '<rect width="32" height="32" rx="6" fill="#171717"/>'
    '<text x="16" y="23" text-anchor="middle" font-size="20" fill="#cc785c">M</text>'
    "</svg>"
)


@app.get("/favicon.ico")
@app.get("/favicon.svg")
async def favicon():
    """Serve the MiniCode favicon."""
    return Response(
        content=_FAVICON_SVG,
        media_type="image/svg+xml",
        headers={"Cache-Control": "public, max-age=86400"},
    )


@app.get("/theme-boot.js")
async def theme_boot():
    root = FRONTEND_DIST if IS_PRODUCTION else PUBLIC_ASSET_ROOT
    return FileResponse(root / "theme-boot.js", media_type="application/javascript")


@app.get("/")
async def index():
    """Serve the frontend index page."""
    if IS_PRODUCTION and (FRONTEND_DIST / "index.html").is_file():
        return FileResponse(str(FRONTEND_DIST / "index.html"))
    # Dev mode: proxy to Vite dev server
    if not IS_PRODUCTION:
        try:
            resp = await _vite_client.get("/")
            return Response(content=resp.content, status_code=resp.status_code,
                            media_type=resp.headers.get("content-type", "text/html"))
        except Exception as exc:
            # Vite not running, fallback to local index.html
            logger.debug("Vite not running, serving local index.html: %s", exc)
            return FileResponse(str(FRONTEND_SRC / "index.html"))
    return FileResponse(str(FRONTEND_SRC / "index.html"))


# ── UI Preferences API ──

@app.get("/api/ui/preferences")
async def get_ui_preferences(session_id: str = Query(..., min_length=1)) -> dict[str, Any]:
    """Get user UI preferences (layout, panel sizes, theme overrides)."""
    store = UIPreferencesStore(DATA_ROOT / "ui_preferences")
    try:
        prefs = await asyncio.to_thread(store.get, session_id)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except TimeoutError as exc:
        raise HTTPException(
            status_code=503,
            detail="UI preferences store is temporarily busy; please retry.",
        ) from exc
    return prefs.to_dict()


@app.put("/api/ui/preferences")
async def update_ui_preferences(
    preferences: dict[str, Any],
    session_id: str = Query(..., min_length=1)
) -> dict[str, Any]:
    """Save UI preferences."""
    store = UIPreferencesStore(DATA_ROOT / "ui_preferences")
    try:
        updated = await asyncio.to_thread(store.update, session_id, preferences)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except TimeoutError as exc:
        raise HTTPException(
            status_code=503,
            detail="UI preferences store is temporarily busy; please retry.",
        ) from exc
    return {"status": "ok", "preferences": updated.to_dict()}


# ── WebSocket endpoint ──

@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket) -> None:
    """WebSocket chat endpoint."""
    if not _is_websocket_authorized(websocket) or not _websocket_origin_allowed(websocket):
        await websocket.accept(subprotocol=_websocket_accept_subprotocol(websocket))
        await websocket.close(code=1008)
        return

    from backend.workspace.state import get_explicit_active_workspace_root

    workspace_root = get_explicit_active_workspace_root()
    await websocket.accept(subprotocol=_websocket_accept_subprotocol(websocket))
    config = load_config(cwd=workspace_root)

    # The transport hosts settings, files and catalogs before a model is chosen.
    # A real query or explicit model change owns adapter creation and binding.
    artifact_store = None
    try:
        try:
            artifact_store = ArtifactStore()
            tool_registry = _state.bootstrap.create_tool_registry(
                artifact_store,
                workspace_root=workspace_root,
                config=config,
            )
            permission_checker = _state.bootstrap.create_permission_checker(
                workspace_root=workspace_root,
                config=config,
            )
        except BaseException:
            await _dispose_unadopted_connection_resources(None, artifact_store)
            raise

        session, connection_generation = await _state.ws_manager.connect(
            websocket=websocket,
            llm=None,
            artifact_store=artifact_store,
            tool_registry=tool_registry,
            permission_checker=permission_checker,
            config=config,
            skill_manager=_state.bootstrap.skill_manager,
            runtime_skill_roots=_state.bootstrap.runtime_skill_roots,
            skill_executor=_state.bootstrap.skill_executor,
            memory_manager=_state.bootstrap.memory_manager,
            mcp_manager=_state.bootstrap.mcp_manager,
            environment_manager=_state.bootstrap.environment_manager,
            websocket_accepted=True,
        )
    except WebSocketDisconnect:
        return
    except Exception as exc:
        logger.exception("WebSocket session initialization failed")
        try:
            if websocket.application_state is WebSocketState.CONNECTING:
                await websocket.accept(subprotocol=_websocket_accept_subprotocol(websocket))
            await websocket.send_json(
                AgentEvent.error(
                    f"Session initialization failed: {exc}",
                    recoverable=False,
                    error_code="connection.session_initialization_failed",
                ).to_ws_message()
            )
            await websocket.close(code=1011)
        except WebSocketDisconnect:
            return
        return

    try:
        await session.session_lifecycle.handle(connection_generation=connection_generation)
    finally:
        _state.ws_manager.disconnect(
            session.session_id,
            connection_generation=connection_generation,
        )


@app.websocket("/ws/app-server")
async def app_server_websocket_endpoint(websocket: WebSocket) -> None:
    """Codex JSON-RPC 2.0 app-server WebSocket endpoint."""
    if not _is_websocket_authorized(websocket) or not _websocket_origin_allowed(websocket):
        await websocket.accept(subprotocol=_websocket_accept_subprotocol(websocket))
        await websocket.close(code=1008)
        return

    from backend.app_server.protocol import FastAPIWebSocketTransport, JsonRpcSession
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository
    from backend.workspace.state import get_explicit_active_workspace_root

    await websocket.accept(subprotocol=_websocket_accept_subprotocol(websocket))
    bootstrap = _state.bootstrap
    repository = (
        getattr(bootstrap, "conversation_repo", None)
        or (getattr(_state.ws_manager, "conversation_repo", None) if _state.ws_manager is not None else None)
        or ConversationRepository()
    )

    async def _on_plugin_changed() -> dict[str, Any] | None:
        from backend.api.routes_skills import _refresh_plugin_runtime_state

        if _state.bootstrap is not None:
            report = await _refresh_plugin_runtime_state()
            _state.invalidate_status_cache()
            return report
        _state.invalidate_status_cache()
        return None

    async def _on_mcp_reload() -> None:
        _state.invalidate_status_cache()
        current_bootstrap = _state.bootstrap
        if current_bootstrap is not None and current_bootstrap.mcp_manager is not None:
            reload_managers = getattr(current_bootstrap, "reload_mcp_managers", None)
            if callable(reload_managers):
                await reload_managers()
            else:
                await current_bootstrap.mcp_manager.reload_config()

    service = AppServerService(
        repository=repository,
        mcp_manager=getattr(bootstrap, "mcp_manager", None) if bootstrap is not None else None,
        runtime_skill_roots=getattr(bootstrap, "runtime_skill_roots", None) if bootstrap is not None else None,
        default_workspace=get_explicit_active_workspace_root(),
        mcp_apps=getattr(bootstrap, "mcp_apps", None) if bootstrap is not None else None,
        on_plugin_changed=_on_plugin_changed,
        on_mcp_reload=_on_mcp_reload,
    )
    session = JsonRpcSession(FastAPIWebSocketTransport(websocket), on_disconnect=service.shutdown)
    service.bind(session)
    await session.serve_forever()

