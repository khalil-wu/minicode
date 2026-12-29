"""Skills marketplace and extension routes."""

from __future__ import annotations

from backend.async_cleanup import to_thread_cancel_safe

import asyncio
import logging
import os
import stat
from typing import Any
from pathlib import Path
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Query, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field

from backend.skills.marketplace import SkillImportConflict, bundled_skill_detail
from backend.services.skills_api_service import (
    catalog_plugin_skill_detail_payload,
    install_skill_from_marketplace,
    remove_skill,
    import_skill,
    skills_marketplace_payload,
    skills_settings_payload,
    skill_detail_payload,
    update_skill_enabled,
)
from backend.plugins.package import package_plugin_directory, validate_plugin_directory
from backend.hooks.runtime import ConfigChangeHookBlocked
from backend.plugins.policy import PluginSettingsError
from backend.services.plugin_settings_service import (
    get_plugin_settings,
    import_plugin_from_path,
    list_apps_runtime_snapshot,
    remove_plugin,
    resolve_plugin_asset,
    update_plugin_enabled,
)
from backend.plugins.manager import MarketplaceRegistry, PluginManager
from backend.plugins.materializer import MaterializationError
from backend.config import load_config_layer_stack
from backend.config import SETTINGS_FILE
from backend.hooks.runtime import run_config_change_hook

from . import _state
from .models import (
    PluginImportRequest,
    PluginInstallRequest,
    PluginMarketplaceRequest,
    PluginMarketplaceRefreshRequest,
    PluginPackageRequest,
    PluginStateUpdateRequest,
    PluginValidateRequest,
    SkillInstallRequest,
    SkillImportRequest,
)

logger = logging.getLogger(__name__)

router = APIRouter()


class SkillEnabledRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1)
    enabled: bool
    workspace_root: str = ""


def _settings_skill_manager():
    if _state.bootstrap is None or _state.bootstrap.skill_manager is None:
        raise HTTPException(503, detail="Skill inventory is unavailable")
    return _state.bootstrap.skill_manager


@router.get("/api/skills/settings")
async def get_skill_settings_api(response: Response, workspace_root: str = "", include_projects: bool = False) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    return await to_thread_cancel_safe(skills_settings_payload,
        skill_manager=_settings_skill_manager(), workspace_root=workspace_root, include_projects=include_projects)


@router.put("/api/skills/settings")
async def update_skill_settings_api(request: SkillEnabledRequest, response: Response) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    try:
        result = await update_skill_enabled(request.path, request.enabled,
            skill_manager=_settings_skill_manager(), workspace_root=request.workspace_root)
    except (ValueError, ConfigChangeHookBlocked) as error:
        raise HTTPException(400, detail=str(error)) from error
    _state.invalidate_status_cache()
    return result


@router.get("/api/skills/detail")
async def get_skill_detail_api(
    response: Response,
    skill_path: str = Query(..., min_length=1),
    workspace_root: str = "",
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    try:
        return await to_thread_cancel_safe(skill_detail_payload, skill_path,
            skill_manager=_settings_skill_manager(), workspace_root=workspace_root)
    except ValueError as error:
        raise HTTPException(404, detail=str(error)) from error


_SKILL_ASSET_MEDIA_TYPES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
}


@router.get("/api/skills/asset")
async def get_skill_asset_api(
    skill_path: str = Query(..., min_length=1),
    variant: str = Query("small", pattern="^(small|large)$"),
    asset_token: str | None = Query(None),
    workspace_root: str = Query(""),
) -> FileResponse:
    """Serve metadata icons only for exact Skills in the discovered catalog."""
    _ = asset_token
    manager = _state.bootstrap.skill_manager if _state.bootstrap is not None else None
    raw_workspace = workspace_root.strip()
    if raw_workspace:
        raw_path = Path(raw_workspace).expanduser()
        if _is_symlink_or_reparse(raw_path):
            raise HTTPException(status_code=403, detail="Workspace folder is not trusted.")
        root = raw_path.resolve()
    else:
        root = None
    if root is not None:
        from backend.workspace.trust import is_workspace_trusted

        if not root.is_dir():
            raise HTTPException(status_code=409, detail="Workspace folder does not exist.")
        if not is_workspace_trusted(root):
            raise HTTPException(status_code=403, detail="Workspace folder is not trusted.")
    asset = (
        await to_thread_cancel_safe(lambda: manager.snapshot(root).resolve_asset(skill_path, variant))
        if manager is not None else None
    )
    if asset is None:
        raise HTTPException(status_code=404, detail="Skill asset not found")
    media_type = _SKILL_ASSET_MEDIA_TYPES.get(asset.suffix.lower())
    if media_type is None:
        raise HTTPException(status_code=415, detail="Unsupported Skill asset type")
    return FileResponse(
        asset,
        media_type=media_type,
        headers={
            "Cache-Control": "private, max-age=300",
            "Content-Disposition": "inline",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        },
    )


@router.get("/api/plugins/asset")
async def get_plugin_asset_api(
    plugin_path: str = Query(..., min_length=1),
    variant: str = Query("logo", pattern="^(composer|logo|logo-dark)$"),
    asset_token: str | None = Query(None),
    workspace_root: str | None = None,
) -> FileResponse:
    """Serve an official plugin interface asset from an installed bundle."""
    _ = asset_token
    stack, root = _plugin_scope(workspace_root)
    asset = resolve_plugin_asset(plugin_path, variant, config_stack=stack, workspace_root=root)
    if asset is None:
        raise HTTPException(status_code=404, detail="Plugin asset not found")
    media_type = _SKILL_ASSET_MEDIA_TYPES.get(asset.suffix.lower())
    if media_type is None:
        raise HTTPException(status_code=415, detail="Unsupported plugin asset type")
    return FileResponse(
        asset,
        media_type=media_type,
        headers={
            "Cache-Control": "private, max-age=300",
            "Content-Disposition": "inline",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        },
    )


@router.get("/api/skills/marketplace")
async def get_skills_marketplace_api(response: Response, refresh: bool = False) -> dict[str, Any]:
    """List the bundled public Skill metadata and current installed state."""
    response.headers["Cache-Control"] = "no-store"
    return await skills_marketplace_payload(
        skill_manager=_state.bootstrap.skill_manager if _state.bootstrap is not None else None,
    )


@router.get("/api/skills/marketplace/{skill_name}")
async def get_bundled_skill_detail_api(skill_name: str, response: Response) -> dict[str, str]:
    response.headers["Cache-Control"] = "no-store"
    try:
        return await to_thread_cancel_safe(bundled_skill_detail, skill_name)
    except KeyError as error:
        raise HTTPException(404, detail="Skill not found") from error
    except ValueError as error:
        raise HTTPException(400, detail=str(error)) from error


def _is_symlink_or_reparse(path: Path) -> bool:
    try:
        metadata = path.lstat()
    except OSError:
        return False
    return stat.S_ISLNK(metadata.st_mode) or (
        os.name == "nt" and bool(getattr(metadata, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0))
    )


def _annotate_user_config_writable(payload: dict[str, Any], stack: Any) -> dict[str, Any]:
    from backend.config_layers import ConfigLayerSource

    if not isinstance(payload, dict) or not hasattr(stack, "origins"):
        return payload
    origins = stack.origins()
    user_precedence = ConfigLayerSource("user").precedence
    for plugin in payload.get("plugins", []):
        if not isinstance(plugin, dict) or "id" not in plugin:
            continue
        origin = origins.get(f"plugins.{plugin['id']}.enabled")
        plugin["user_config_writable"] = origin is None or origin.source.precedence <= user_precedence
    return payload


@router.get("/api/plugins")
def list_plugins_api(
    response: Response,
    workspace_root: str | None = None,
    include_hidden: bool = False,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    stack, _ = _plugin_scope(workspace_root)
    payload = dict(get_plugin_settings(config_stack=stack))
    from backend.plugins.bundled_policy import filter_plugins_for_surface

    raw_plugins = payload.get("plugins")
    if isinstance(raw_plugins, list):
        payload["plugins"] = filter_plugins_for_surface(
            raw_plugins,
            surface="executor" if include_hidden else "ui",
        )
    return _annotate_user_config_writable(payload, stack)


def _plugin_scope(workspace_root: str | None):
    if workspace_root is None:
        from backend.workspace.state import get_explicit_active_workspace_root
        root = get_explicit_active_workspace_root()
        return load_config_layer_stack(cwd=root), root
    raw = workspace_root.strip()
    if not raw:
        return load_config_layer_stack(cwd=None), None
    raw_path = Path(raw).expanduser()
    if _is_symlink_or_reparse(raw_path):
        raise HTTPException(status_code=403, detail="Workspace folder is not trusted.")
    root = raw_path.resolve()
    if not root.is_dir():
        raise HTTPException(status_code=409, detail="Workspace folder does not exist.")
    return load_config_layer_stack(cwd=root), root


@router.get("/api/plugins/catalog/skill-detail")
async def get_catalog_plugin_skill_detail_api(
    response: Response,
    marketplace: str = Query(..., min_length=1),
    plugin_name: str = Query(..., min_length=1),
    skill_name: str = Query(..., min_length=1),
    workspace_root: str | None = None,
) -> dict[str, Any]:
    """Return skill body and optional included files for an uninstalled catalog plugin."""
    response.headers["Cache-Control"] = "no-store"
    stack, root = _plugin_scope(workspace_root)
    return await catalog_plugin_skill_detail_payload(
        marketplace=marketplace,
        plugin_name=plugin_name,
        skill_name=skill_name,
        config_stack=stack,
        workspace_root=root,
    )


@router.get("/api/plugins/marketplaces")
def list_plugin_marketplaces_api(
    response: Response,
    workspace_root: str | None = None,
    include_hidden: bool = False,
) -> dict[str, Any]:
    """List registered marketplace sources and their materialized metadata."""
    response.headers["Cache-Control"] = "no-store"
    stack, root = _plugin_scope(workspace_root)
    try:
        from backend.plugins.policy import _plugin_policy_from_stack

        policy = _plugin_policy_from_stack(stack)
        registry = MarketplaceRegistry(config_stack=stack, workspace_root=root, include_bundled=True)
        return {"marketplaces": registry.list(policy=policy, surface="executor" if include_hidden else "ui")}
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Plugin marketplace listing failed: {exc}") from exc


@router.get("/api/plugins/reconcile")
def reconcile_plugins_api(response: Response, workspace_root: str | None = None) -> dict[str, Any]:
    """Return one integrity report for marketplace/store/runtime state."""
    response.headers["Cache-Control"] = "no-store"
    stack, root = _plugin_scope(workspace_root)
    try:
        from backend.plugins.policy import _plugin_policy_from_stack

        policy = _plugin_policy_from_stack(stack)
        manager = PluginManager(config_stack=stack, workspace_root=root)
        return {
            "marketplaces": MarketplaceRegistry(config_stack=stack, workspace_root=root, include_bundled=True).reconcile(policy=policy),
            "plugins": manager.reconcile(),
        }
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    except MaterializationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/api/plugins/marketplaces")
def add_plugin_marketplace_api(
    request: PluginMarketplaceRequest,
    response: Response,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    stack, _ = _plugin_scope(request.workspace_root)
    try:
        from backend.plugins.policy import _plugin_policy_from_stack

        policy = _plugin_policy_from_stack(stack)
        registry = MarketplaceRegistry()
        if isinstance(request.source, str):
            record, already_added = registry.add_source(request.source, ref_name=request.ref_name, sparse_paths=request.sparse_paths or (), policy=policy)
        else:
            record = registry.add(request.name, request.source, policy=policy)
            already_added = False
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    except (ValueError, MaterializationError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Plugin policy unavailable: {exc}") from exc
    return {"marketplace": record, "already_added": already_added}


@router.delete("/api/plugins/marketplaces/{marketplace_name}")
def remove_plugin_marketplace_api(marketplace_name: str, response: Response, workspace_root: str | None = None) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    stack, root = _plugin_scope(workspace_root)
    try:
        from backend.plugins.policy import _plugin_policy_from_stack

        policy = _plugin_policy_from_stack(stack)
        registry = MarketplaceRegistry(config_stack=stack, workspace_root=root, include_bundled=True)
        removed = registry.remove(marketplace_name, policy=policy)
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Plugin policy unavailable: {exc}") from exc
    if removed is None:
        raise HTTPException(status_code=404, detail="Marketplace not found")
    return {"removed": removed, "marketplaces": registry.list(policy=policy)}


@router.post("/api/plugins/marketplaces/{marketplace_name}/refresh")
def refresh_plugin_marketplace_api(
    marketplace_name: str,
    response: Response,
    request: PluginMarketplaceRefreshRequest | None = None,
    workspace_root: str | None = None,
) -> dict[str, Any]:
    # ``request`` is accepted for clients that send a JSON body; the path is
    # authoritative and avoids two competing marketplace identities.
    del request
    response.headers["Cache-Control"] = "no-store"
    stack, root = _plugin_scope(workspace_root)
    try:
        from backend.plugins.policy import _plugin_policy_from_stack

        policy = _plugin_policy_from_stack(stack)
        refreshed = MarketplaceRegistry(config_stack=stack, workspace_root=root, include_bundled=True).refresh(marketplace_name, policy=policy)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Marketplace not found") from exc
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    except (ValueError, OSError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"marketplace": refreshed}


@router.post("/api/plugins/install")
async def install_plugin_api(request: PluginInstallRequest, response: Response) -> dict[str, Any]:
    """Materialize a local source or one entry from a registered marketplace."""
    response.headers["Cache-Control"] = "no-store"
    try:
        if request.plugin_name:
            stack, root = await to_thread_cancel_safe(_plugin_scope, request.workspace_root)
            manager = PluginManager(config_stack=stack, workspace_root=root)
            result = await manager.install_marketplace_plugin(
                request.marketplace,
                request.plugin_name,
                overwrite=request.overwrite,
                settings_file=SETTINGS_FILE,
                config_change_hook=run_config_change_hook,
                refresh=request.refresh_marketplace,
            )
        else:
            result = await import_plugin_from_path(
                request.source_path,
                overwrite=request.overwrite,
                marketplace=request.marketplace,
                settings_file=SETTINGS_FILE,
                config_change_hook=run_config_change_hook,
            )
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except (ValueError, OSError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if _state.bootstrap is not None:
        result["runtime_refresh"] = await _refresh_plugin_runtime_state()
    _state.invalidate_status_cache()
    return result


class PluginInstallPromptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    session_id: str
    request_id: str
    conversation_id: str
    turn_id: str
    message_id: str = ""


@router.get("/api/apps")
async def list_apps_api(response: Response, workspace_root: str | None = None) -> dict[str, Any]:
    """Return App Connector declarations merged with live `codex_apps` runtime projection."""
    response.headers["Cache-Control"] = "no-store"
    stack, root = await to_thread_cancel_safe(_plugin_scope, workspace_root)
    bootstrap = _state.bootstrap
    mcp_manager = bootstrap.get_mcp_manager_for_workspace(root) if bootstrap is not None else None
    return await to_thread_cancel_safe(
        list_apps_runtime_snapshot,
        config_stack=stack,
        mcp_manager=mcp_manager,
        workspace_root=root,
    )


@router.post("/api/plugins/install-request")
async def install_requested_plugin_api(request: PluginInstallPromptRequest, response: Response) -> dict[str, Any]:
    """Install exactly the candidate shown by an outstanding owned prompt."""
    from backend.plugins.install_suggestions import discover_install_candidates

    session = _state.ws_manager.get_session(request.session_id)
    if session is None:
        raise HTTPException(409, "The original plugin request session is unavailable")
    pending = session.turn_wait_state.pending_approval_payloads.get(request.request_id)
    if pending is None or any(str(pending.get(key) or "") != getattr(request, key)
            for key in ("conversation_id", "turn_id", "message_id")):
        raise HTTPException(409, "The original plugin installation request is no longer pending")
    prompt = pending.get("request", {})
    meta = prompt.get("_meta", {})
    if (prompt.get("subtype") != "elicitation" or meta.get("codex_approval_kind") != "tool_suggestion"
            or meta.get("tool_type") != "plugin" or meta.get("suggest_type") != "install"):
        raise HTTPException(409, "This request does not authorize plugin installation")
    stack, root = await to_thread_cancel_safe(_plugin_scope, pending.get("workspace_root", ""))
    manager = PluginManager(config_stack=stack, workspace_root=root)
    installed = await to_thread_cancel_safe(manager.resolve, meta["tool_id"], require_enabled=False)
    if installed is not None and installed.get("store_valid") is not False and not installed.get("load_errors"):
        return {"installed": True, "plugin_id": meta["tool_id"]}
    candidates = await to_thread_cancel_safe(discover_install_candidates, stack, root)
    candidate = next((entry for entry in candidates if entry.id == meta["tool_id"] and entry.source == meta["source"]), None)
    if candidate is None:
        raise HTTPException(409, "The selected plugin or its installation source has changed")
    result = await install_plugin_api(PluginInstallRequest(plugin_name=candidate.plugin_name, marketplace=candidate.marketplace,
        refresh_marketplace=False, workspace_root=str(root or "")), response)
    return {**result, "installed": True, "plugin_id": candidate.id}


@router.put("/api/plugins/{plugin_name}/state")
async def update_plugin_state_api(plugin_name: str, request: PluginStateUpdateRequest, response: Response) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    stack, _ = _plugin_scope(request.workspace_root)
    from backend.config_layers import ConfigLayerSource
    origin = stack.origins().get(f"plugins.{plugin_name}.enabled")
    if origin is not None and origin.source.precedence > ConfigLayerSource("user").precedence:
        raise HTTPException(status_code=409, detail="Plugin state is controlled by the current workspace configuration.")
    try:
        result = await update_plugin_enabled(
            plugin_name,
            request.enabled,
            settings_file=SETTINGS_FILE,
            config_change_hook=run_config_change_hook,
            config_stack=stack,
        )
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    from backend.config import load_config

    config = await to_thread_cancel_safe(load_config)
    if _state.bootstrap is not None:
        if config is not None:
            _state.bootstrap.config = config
        runtime_refresh = await _refresh_plugin_runtime_state()
        if isinstance(result, dict):
            result["runtime_refresh"] = runtime_refresh
    if isinstance(result, dict):
        _annotate_user_config_writable(result, stack)
    _state.invalidate_status_cache()
    return result


@router.post("/api/plugins/runtime/refresh")
async def refresh_plugin_runtime_api(response: Response) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    return {"runtime_refresh": await _refresh_plugin_runtime_state()}


@router.post("/api/plugins/import")
async def import_plugin_api(request: PluginImportRequest, response: Response) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    try:
        result = await import_plugin_from_path(
            request.source_path,
            overwrite=request.overwrite,
            marketplace=request.marketplace,
            settings_file=SETTINGS_FILE,
            config_change_hook=run_config_change_hook,
        )
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    if _state.bootstrap is not None:
        from backend.config import load_config

        _state.bootstrap.config = await to_thread_cancel_safe(load_config)
        runtime_refresh = await _refresh_plugin_runtime_state()
        if isinstance(result, dict):
            result["runtime_refresh"] = runtime_refresh
    _state.invalidate_status_cache()
    return result


@router.delete("/api/plugins/{plugin_name}")
async def remove_plugin_api(plugin_name: str, response: Response, workspace_root: str | None = None) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    stack, _ = _plugin_scope(workspace_root)
    try:
        result = await remove_plugin(
            plugin_name,
            settings_file=SETTINGS_FILE,
            config_change_hook=run_config_change_hook,
            config_stack=stack,
        )
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    if _state.bootstrap is not None:
        runtime_refresh = await _refresh_plugin_runtime_state()
        result["runtime_refresh"] = runtime_refresh
    if isinstance(result, dict):
        _annotate_user_config_writable(result, stack)
    _state.invalidate_status_cache()
    return result


class PluginFileWriteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1)
    content: str
    expected_etag: str | None = None
    expected_hash: str | None = None
    workspace_root: str | None = None


class PluginFileMkdirRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1)
    workspace_root: str | None = None


class PluginFileRenameRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    from_path: str = Field(min_length=1)
    to_path: str = Field(min_length=1)
    workspace_root: str | None = None


@router.get("/api/plugins/{plugin_id}/files/tree")
async def list_plugin_files_tree_api(
    plugin_id: str,
    response: Response,
    workspace_root: str | None = None,
) -> dict[str, Any]:
    """List files inside an installed/local plugin directory without weakening workspace trust."""
    from backend.services.plugin_editor_service import list_plugin_files_tree

    response.headers["Cache-Control"] = "no-store"
    stack, root = await to_thread_cancel_safe(_plugin_scope, workspace_root)
    try:
        return await to_thread_cancel_safe(
            list_plugin_files_tree,
            plugin_id,
            config_stack=stack,
            workspace_root=root,
        )
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc


def _content_disposition_attachment(filename: str) -> str:
    """Build an RFC 6266/5987-safe Content-Disposition attachment header."""
    cleaned = filename.replace("\\", "/").rsplit("/", 1)[-1]
    cleaned = "".join(
        ch for ch in cleaned
        if ch not in {'"', "\\", "\r", "\n", ";"} and ord(ch) >= 0x20 and ord(ch) != 0x7F
    ).strip()
    if not cleaned:
        cleaned = "download"
    ascii_fallback = cleaned.encode("ascii", "ignore").decode("ascii").strip()
    if not ascii_fallback:
        ascii_fallback = "download"
    elif ascii_fallback.startswith("."):
        ascii_fallback = f"download{ascii_fallback}"
    if ascii_fallback == cleaned:
        return f'attachment; filename="{ascii_fallback}"'
    return f'attachment; filename="{ascii_fallback}"; filename*=UTF-8\'\'{quote(cleaned, safe="")}'


@router.get("/api/plugins/{plugin_id}/files/content")
async def read_plugin_file_api(
    plugin_id: str,
    response: Response,
    path: str = Query(..., min_length=1),
    workspace_root: str | None = None,
) -> dict[str, Any]:
    """Read a single UTF-8 file inside an installed/local plugin directory."""
    from backend.services.plugin_editor_service import read_plugin_file

    response.headers["Cache-Control"] = "no-store"
    stack, root = await to_thread_cancel_safe(_plugin_scope, workspace_root)
    try:
        return await to_thread_cancel_safe(
            read_plugin_file,
            plugin_id,
            path,
            config_stack=stack,
            workspace_root=root,
        )
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc


@router.get("/api/plugins/{plugin_id}/files/raw")
async def read_plugin_file_raw_api(
    plugin_id: str,
    path: str = Query(..., min_length=1),
    workspace_root: str | None = None,
) -> Response:
    """Download a single plugin file as raw bytes with traversal/symlink guards."""
    from backend.services.plugin_editor_service import read_plugin_file_raw

    stack, root = await to_thread_cancel_safe(_plugin_scope, workspace_root)
    try:
        filename, media_type, data = await to_thread_cancel_safe(
            read_plugin_file_raw,
            plugin_id,
            path,
            config_stack=stack,
            workspace_root=root,
        )
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    return Response(
        content=data,
        media_type=media_type,
        headers={
            "Content-Disposition": _content_disposition_attachment(filename),
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        },
    )


@router.put("/api/plugins/{plugin_id}/files/content")
async def write_plugin_file_api(
    plugin_id: str,
    request: PluginFileWriteRequest,
    response: Response,
    workspace_root: str | None = None,
) -> dict[str, Any]:
    """Atomically write a UTF-8 file inside an editable installed/local plugin directory."""
    from backend.services.plugin_editor_service import write_plugin_file

    response.headers["Cache-Control"] = "no-store"
    effective_ws = request.workspace_root if request.workspace_root is not None else workspace_root
    stack, root = await to_thread_cancel_safe(_plugin_scope, effective_ws)
    expected = request.expected_etag if request.expected_etag is not None else request.expected_hash
    try:
        result = await to_thread_cancel_safe(
            write_plugin_file,
            plugin_id,
            request.path,
            request.content,
            expected_etag=expected,
            config_stack=stack,
            workspace_root=root,
        )
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    if _state.bootstrap is not None:
        result["runtime_refresh"] = await _refresh_plugin_runtime_state()
    _state.invalidate_status_cache()
    return result


@router.post("/api/plugins/{plugin_id}/files/mkdir")
async def mkdir_plugin_path_api(
    plugin_id: str,
    request: PluginFileMkdirRequest,
    response: Response,
    workspace_root: str | None = None,
) -> dict[str, Any]:
    """Create a directory inside an editable installed/local plugin."""
    from backend.services.plugin_editor_service import mkdir_plugin_path

    response.headers["Cache-Control"] = "no-store"
    effective_ws = request.workspace_root if request.workspace_root is not None else workspace_root
    stack, root = await to_thread_cancel_safe(_plugin_scope, effective_ws)
    try:
        return await to_thread_cancel_safe(
            mkdir_plugin_path,
            plugin_id,
            request.path,
            config_stack=stack,
            workspace_root=root,
        )
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc


@router.post("/api/plugins/{plugin_id}/files/rename")
async def rename_plugin_path_api(
    plugin_id: str,
    request: PluginFileRenameRequest,
    response: Response,
    workspace_root: str | None = None,
) -> dict[str, Any]:
    """Rename or move a file/directory within an editable installed/local plugin."""
    from backend.services.plugin_editor_service import rename_plugin_path

    response.headers["Cache-Control"] = "no-store"
    effective_ws = request.workspace_root if request.workspace_root is not None else workspace_root
    stack, root = await to_thread_cancel_safe(_plugin_scope, effective_ws)
    try:
        result = await to_thread_cancel_safe(
            rename_plugin_path,
            plugin_id,
            request.from_path,
            request.to_path,
            config_stack=stack,
            workspace_root=root,
        )
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    if _state.bootstrap is not None:
        result["runtime_refresh"] = await _refresh_plugin_runtime_state()
    _state.invalidate_status_cache()
    return result


@router.delete("/api/plugins/{plugin_id}/files")
async def delete_plugin_path_api(
    plugin_id: str,
    response: Response,
    path: str = Query(..., min_length=1),
    workspace_root: str | None = None,
) -> dict[str, Any]:
    """Delete a file or subdirectory inside an editable installed/local plugin."""
    from backend.services.plugin_editor_service import delete_plugin_path

    response.headers["Cache-Control"] = "no-store"
    stack, root = await to_thread_cancel_safe(_plugin_scope, workspace_root)
    try:
        result = await to_thread_cancel_safe(
            delete_plugin_path,
            plugin_id,
            path,
            config_stack=stack,
            workspace_root=root,
        )
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    if _state.bootstrap is not None:
        result["runtime_refresh"] = await _refresh_plugin_runtime_state()
    _state.invalidate_status_cache()
    return result


@router.post("/api/plugins/validate")
async def validate_plugin_api(request: PluginValidateRequest, response: Response) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    try:
        return await asyncio.to_thread(validate_plugin_directory, request.source_path)
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc


@router.post("/api/plugins/package")
async def package_plugin_api(request: PluginPackageRequest, response: Response) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    try:
        return await asyncio.to_thread(
            package_plugin_directory,
            request.source_path,
            request.output_dir,
            restrict_output_to_trusted=True,
        )
    except PluginSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc


@router.post("/api/skills/install")
async def install_skill_api(request: SkillInstallRequest, response: Response) -> dict[str, Any]:
    """Install an OpenAI curated Skill as a real SKILL.md file, then refresh Skill discovery."""
    response.headers["Cache-Control"] = "no-store"
    try:
        result = await install_skill_from_marketplace(
            request.skill_name,
            skill_manager=_state.bootstrap.skill_manager if _state.bootstrap is not None else None,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except FileExistsError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Failed to install Skill: {exc}") from exc

    _state.invalidate_status_cache()
    return result


@router.delete("/api/skills/{skill_name}")
async def remove_skill_api(skill_name: str, response: Response) -> dict[str, Any]:
    """Remove a user-installed Skill directory, then refresh Skill discovery."""
    response.headers["Cache-Control"] = "no-store"
    try:
        result = await to_thread_cancel_safe(
            remove_skill,
            skill_name,
            skill_manager=_state.bootstrap.skill_manager if _state.bootstrap is not None else None,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Failed to remove Skill: {exc}") from exc

    _state.invalidate_status_cache()
    return result


@router.post("/api/skills/import")
async def import_skill_api(request: SkillImportRequest, response: Response) -> dict[str, Any]:
    """Import a local SKILL.md into MiniCode's private extension directory."""
    response.headers["Cache-Control"] = "no-store"
    try:
        result = await to_thread_cancel_safe(
            import_skill,
            request.source_path,
            skill_manager=_state.bootstrap.skill_manager if _state.bootstrap is not None else None,
            expected_revision=request.expected_revision,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except SkillImportConflict as exc:
        raise HTTPException(status_code=409, detail={
            "message": str(exc), "resolution": "UPDATE_EXISTING",
            "skill_name": exc.skill_name, "revision": exc.revision,
        }) from exc
    except FileExistsError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except (ValueError, OSError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    _state.invalidate_status_cache()
    return result


async def _refresh_plugin_runtime_state() -> dict[str, Any]:
    report: dict[str, Any] = {
        "ok": True,
        "warnings": [],
        "errors": [],
        "refreshed": [],
        "sessions": [],
    }
    bootstrap = _state.bootstrap
    if bootstrap is None:
        return {
            "ok": False,
            "warnings": [],
            "errors": ["Plugin settings changed before runtime initialization"],
            "refreshed": [],
            "sessions": [],
        }
    if bootstrap.skill_manager is not None:
        try:
            bootstrap.skill_manager.discover()
            report["refreshed"].append("bootstrap.skills")
        except Exception as exc:
            report["ok"] = False
            report["errors"].append(f"Bootstrap skill refresh failed: {exc}")
            logger.warning(
                "Failed to refresh bootstrap skills after plugin state update",
                exc_info=True,
            )
    if bootstrap.mcp_manager is not None:
        try:
            reload_managers = getattr(bootstrap, "reload_mcp_managers", None)
            if callable(reload_managers):
                await reload_managers()
            else:
                await bootstrap.mcp_manager.reload_config()
            report["refreshed"].append("bootstrap.mcp")
        except Exception as exc:
            report["ok"] = False
            report["errors"].append(f"MCP refresh failed: {exc}")
            logger.warning("Failed to refresh plugin MCP servers", exc_info=True)

    iter_sessions = getattr(_state.ws_manager, "iter_sessions", None)
    sessions = (
        list(iter_sessions())
        if callable(iter_sessions)
        else list(getattr(_state.ws_manager, "_sessions", {}).values())
    )
    for session in sessions:
        session_id = str(getattr(session, "session_id", "") or "")
        session_report: dict[str, Any] = {
            "session_id": session_id,
            "skills_refreshed": False,
            "runtime": None,
        }
        skill_manager = getattr(session, "skill_manager", None)
        if skill_manager is not None:
            try:
                skill_manager.discover()
                session_report["skills_refreshed"] = True
                report["refreshed"].append(f"session:{session_id}:skills")
            except Exception as exc:
                report["ok"] = False
                report["errors"].append(
                    f"Session {session_id} skill refresh failed: {exc}"
                )
                logger.warning(
                    "Failed to refresh session skills for session %s",
                    session_id,
                    exc_info=True,
                )

        refresh_runtime = getattr(session, "refresh_plugin_runtime_state", None)
        if callable(refresh_runtime):
            try:
                runtime_report = await refresh_runtime(reason="plugin.settings")
                session_report["runtime"] = runtime_report
                report["refreshed"].append(f"session:{session_id}:plugin_runtime")
                if not bool(runtime_report.get("ok", False)):
                    report["ok"] = False
                report["warnings"].extend(
                    f"Session {session_id}: {warning}"
                    for warning in runtime_report.get("warnings", [])
                )
                report["errors"].extend(
                    f"Session {session_id}: {error}"
                    for error in runtime_report.get("errors", [])
                )
            except Exception as exc:
                report["ok"] = False
                report["errors"].append(
                    f"Session {session_id} plugin runtime refresh failed: {exc}"
                )
                logger.warning(
                    "Failed to refresh plugin runtime for session %s",
                    session_id,
                    exc_info=True,
                )
        else:
            report["warnings"].append(
                f"Session {session_id} has no plugin runtime refresh capability"
            )
        report["sessions"].append(session_report)
    return report
