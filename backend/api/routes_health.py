"""Health, status, doctor diagnostics, and guidelines endpoints."""

from __future__ import annotations

import logging
import asyncio
import time
import os
import sys
import hashlib
from urllib.parse import urlsplit
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from backend.agent.instruction_discovery import load_project_guideline_bundle
from backend.async_cleanup import to_thread_cancel_safe
from backend.config import PROJECT_ROOT, STATE_ROOT, DATA_ROOT
from backend.services.feedback_archive import install_feedback_log_handler

install_feedback_log_handler()
from backend.workspace import trust
from backend.workspace.state import get_active_workspace_root
from backend.services.health_service import (
    build_capability_unavailable_payload,
    build_capability_status_payload,
    build_doctor_payload,
    build_git_doctor_payload,
    build_health_payload,
    build_llm_status_payload,
    build_status_payload,
    cached_payload,
)

from . import _state
from .i18n import bind_request_locale, t_api
from backend.services.tool_registry_factory import build_tool_registry as _build_tool_registry

logger = logging.getLogger(__name__)

router = APIRouter(dependencies=[Depends(bind_request_locale)])


def _desktop_bridge_fingerprint() -> str:
    endpoint = os.environ.get("MINICODE_EMBEDDED_BROWSER_ENDPOINT", "").strip()
    token = os.environ.get("MINICODE_EMBEDDED_BROWSER_TOKEN", "")
    if not endpoint or not token:
        return ""
    target = urlsplit(endpoint)
    host = (target.hostname or "").lower()
    if ":" in host:
        host = f"[{host}]"
    port = target.port or 80
    origin = f"{target.scheme.lower()}://{host}" + (f":{port}" if port != 80 else "")
    return hashlib.sha256(f"{origin}\0{token}".encode("utf-8")).hexdigest()


# ── Health / status endpoints ──


@router.get("/health")
async def health_check() -> dict[str, Any]:
    """Health check endpoint."""
    return build_health_payload(bootstrap=_state.bootstrap, active_sessions=_state.ws_manager.active_count)


@router.get("/readyz")
async def readiness_check(request: Request, response: Response) -> dict[str, Any]:
    """Report whether the backend composition root can accept sessions."""
    from .auth import _is_runtime_authorized

    ready = bool(
        _state.bootstrap is not None
        and getattr(_state.bootstrap, "config", None) is not None
    )
    response.status_code = 200 if ready else 503
    response.headers["Cache-Control"] = "no-store"
    payload: dict[str, Any] = {"status": "ok" if ready else "starting", "ready": ready}
    if _is_runtime_authorized(request):
        payload["desktop_bridge_fingerprint"] = _desktop_bridge_fingerprint()
    return payload


@router.get("/healthz")
async def liveness_check(response: Response) -> dict[str, str]:
    """Report that the HTTP process is alive independently of optional services."""
    response.headers["Cache-Control"] = "no-store"
    return {"status": "ok"}


@router.get("/api/status")
async def system_status(response: Response) -> dict[str, Any]:
    """Return runtime status for the desktop sidebar."""
    response.headers["Cache-Control"] = "public, max-age=30"
    return {
        **_get_cached_status_payload(),
        "llm": _build_llm_status_payload(),
    }


@router.get("/api/doctor")
async def doctor_status(response: Response) -> dict[str, Any]:
    """Aggregate desktop workbench diagnostics for the right-side Doctor panel."""
    response.headers["Cache-Control"] = "no-store"
    return await _build_doctor_payload()


@router.get("/api/doctor/report")
async def doctor_structured_report(
    response: Response,
    feedback: bool = Query(default=False),
    workspace: str | None = Query(default=None),
) -> dict[str, Any]:
    """Run bounded local structured Doctor health checks (redacted JSON + low-cardinality tags)."""
    from backend.services.doctor_service import build_doctor_report, doctor_report_tags

    response.headers["Cache-Control"] = "no-store"
    raw_workspace = workspace.strip() if isinstance(workspace, str) else ""
    if raw_workspace:
        candidate = Path(raw_workspace).expanduser()
        if not await to_thread_cancel_safe(trust.is_workspace_trusted, candidate):
            raise HTTPException(status_code=403, detail="Project folder is not trusted.")
        ws_root = candidate.resolve()
    else:
        ws_root = get_active_workspace_root(PROJECT_ROOT).resolve()
    report = await to_thread_cancel_safe(
        build_doctor_report,
        workspace_root=ws_root,
        feedback=feedback,
    )
    return {"report": report, "tags": doctor_report_tags(report)}


def _default_feedback_save_path() -> Path:
    """Native-save fallback for Web mode: Downloads when available, else home."""
    import time
    from pathlib import Path as _Path

    home = _Path.home()
    downloads = home / "Downloads"
    directory = downloads if downloads.is_dir() else home
    directory.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    candidate = directory / f"minicode-feedback-{stamp}.zip"
    counter = 1
    while candidate.exists():
        candidate = directory / f"minicode-feedback-{stamp}-{counter}.zip"
        counter += 1
    return candidate


class FeedbackSaveHttpRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    savePath: str | None = Field(default=None, repr=False)
    classification: str = "other"
    reason: str | None = Field(default=None, repr=False)
    threadId: str | None = None
    includeLogs: bool = True
    extraLogFiles: list[str] = Field(default_factory=list, repr=False)
    tags: dict[str, str] = Field(default_factory=dict, repr=False)


@router.post("/api/feedback/save")
async def save_feedback_archive_http(request: FeedbackSaveHttpRequest) -> dict[str, Any]:
    """HTTP bridge for local bounded redacted feedback ZIP export (parity with feedback/save RPC)."""
    from backend.services.doctor_service import generate_doctor_feedback_report
    from backend.services.feedback_archive import (
        CONNECTIVITY_ATTACHMENT_FILENAME,
        LOGS_ATTACHMENT_FILENAME,
        FeedbackAttachment,
        collect_connectivity_diagnostics,
        compute_feedback_prompt_hash,
        guardian_review_failures,
        save_feedback_archive,
        snapshot_ring_logs,
    )

    raw_save_path = (request.savePath or "").strip()
    save_path = Path(raw_save_path) if raw_save_path else _default_feedback_save_path()
    if not save_path.is_absolute():
        raise HTTPException(400, "feedback savePath must be an absolute host path")
    if save_path.exists():
        raise HTTPException(409, f"feedback savePath already exists: {save_path}")

    # The application-server feedback/save route owns the prompt metadata.
    tags = dict(request.tags or {})
    tags.pop("prompt_hash", None)
    tags.pop("prompt_version", None)
    attachments: list[FeedbackAttachment | Path] = []
    if request.includeLogs:
        ring_bytes = snapshot_ring_logs()
        if ring_bytes:
            attachments.append(
                FeedbackAttachment(LOGS_ATTACHMENT_FILENAME, ring_bytes, "text/plain")
            )
        attachments.append(
            FeedbackAttachment(
                CONNECTIVITY_ATTACHMENT_FILENAME,
                collect_connectivity_diagnostics(),
                "text/plain",
            )
        )
        guardian_bundle = await to_thread_cancel_safe(
            guardian_review_failures,
            [request.threadId] if request.threadId else None,
        )
        if guardian_bundle.get("attachment") is not None:
            attachments.append(guardian_bundle["attachment"])
        doctor_bundle = await generate_doctor_feedback_report(
            workspace_root=get_active_workspace_root(PROJECT_ROOT).resolve()
        )
        if doctor_bundle is not None:
            attachments.append(
                FeedbackAttachment(
                    doctor_bundle.filename,
                    doctor_bundle.buffer,
                    doctor_bundle.content_type,
                )
            )
            for k, v in doctor_bundle.tags.items():
                tags.setdefault(k, v)
    for raw_extra in request.extraLogFiles:
        extra_path = Path(raw_extra.strip())
        if not extra_path.is_absolute():
            raise HTTPException(400, f"extraLogFiles entry must be an absolute path: {raw_extra}")
        attachments.append(extra_path)

    prompt_hash = compute_feedback_prompt_hash(
        classification=request.classification,
        reason=request.reason,
        thread_id=request.threadId,
        tags=tags,
    )
    report_payload = {
        "schemaVersion": 1,
        "classification": request.classification,
        "reason": request.reason,
        "threadId": request.threadId,
        "includeLogs": request.includeLogs,
        "tags": tags,
        "promptHash": prompt_hash,
    }
    try:
        saved = await to_thread_cancel_safe(
            save_feedback_archive,
            save_path,
            report_payload,
            attachments,
        )
    except FileExistsError as exc:
        raise HTTPException(409, str(exc)) from exc
    except (ValueError, FileNotFoundError) as exc:
        raise HTTPException(400, str(exc)) from exc
    return {
        "savedPath": str(saved),
        "threadId": request.threadId,
        "promptHash": prompt_hash,
    }


def _build_sandbox_status_payload() -> dict[str, Any]:
    from backend.permissions.context import PermissionContext
    from backend.permissions.profiles import sandbox_capability_for_context

    # Single authoritative managed capability probe that also refreshes the
    # cached native OS sandbox detection (avoiding duplicate synchronous probes).
    capability = sandbox_capability_for_context(
        PROJECT_ROOT,
        PermissionContext(mode="confirm", workspace_root=PROJECT_ROOT),
        update_native_cache=True,
    )
    available = capability["backend_available"] is True and capability["filesystem_isolated"] is True
    native_available = False
    setup_supported = False
    sandbox_executable = None
    if sys.platform == "win32":
        from backend.sandbox.windows_native import _candidate_executables, discover_runtime

        runtime, _native_reason = discover_runtime()
        native_available = runtime is not None
        sandbox_executable = next((str(path.resolve()) for path in _candidate_executables() if path.is_file()), None)
        setup_supported = sandbox_executable is not None
    setup_required = sys.platform == "win32" and not available and not native_available
    network_provisioning = (_state.bootstrap.environment_manager.network_provisioning_status()
        if _state.bootstrap is not None and _state.bootstrap.environment_manager is not None else None)
    network_setup_required = network_provisioning is not None and not network_provisioning["ready"]
    setup_required |= network_setup_required
    description = (
        t_api("sandbox.windows_proxy_setup_required") if network_setup_required
        else t_api("sandbox.ready") if available
        else t_api("sandbox.windows_initialized_restricted") if native_available
        else t_api("sandbox.windows_setup_required") if setup_supported
        else t_api("sandbox.windows_component_missing") if sys.platform == "win32"
        else t_api("sandbox.unavailable")
    )
    return {
        "platform": sys.platform,
        "available": available,
        "backend": capability["backend"],
        "reason": capability["reason"],
        "description": description,
        "setup_required": setup_required,
        "setup_supported": setup_supported,
        "native_available": native_available,
        "permission_mode": "confirm",
        "state_root": str(STATE_ROOT),
        "sandbox_home": str(Path(str(os.environ.get("MINICODE_WINDOWS_SANDBOX_HOME") or "").strip() or DATA_ROOT / "windows-sandbox").expanduser().resolve()),
        "sandbox_executable": sandbox_executable,
        "network_provisioning": network_provisioning,
    }


@router.get("/api/sandbox/status")
async def sandbox_status(response: Response) -> dict[str, Any]:
    """Read actual managed capability and refresh its host detection cache."""
    response.headers["Cache-Control"] = "no-store"
    return await asyncio.to_thread(_build_sandbox_status_payload)


@router.get("/api/guidelines")
async def project_guidelines_status(
    response: Response,
    workspace_dir: str | None = Query(default=None),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    if workspace_dir and not trust.is_workspace_trusted(Path(workspace_dir)):
        raise HTTPException(status_code=403, detail="Project folder is not trusted.")
    bundle = load_project_guideline_bundle(workspace_dir=workspace_dir)
    return bundle.to_dict()


# ── Status payload builders ──


def _get_cached_status_payload() -> dict[str, Any]:
    if _state.bootstrap is not None:
        return _state.bootstrap.build_status_payload()

    now = time.monotonic()
    if _state.status_cache_payload is not None and now < _state.status_cache_expires_at:
        return _state.status_cache_payload

    payload, expires_at = cached_payload(
        now=now,
        cached=_state.status_cache_payload,
        expires_at=_state.status_cache_expires_at,
        ttl=_state.STATUS_CACHE_TTL_SECONDS,
        builder=_build_status_payload,
    )
    _state.status_cache_payload = payload
    _state.status_cache_expires_at = expires_at
    return payload


def _build_status_payload() -> dict[str, Any]:
    return build_status_payload(
        bootstrap=_state.bootstrap,
        runtime_snapshot=_state.ws_manager.runtime_snapshot(),
        capability_payload=_build_capability_status_payload(),
    )

def _build_capability_status_payload() -> dict[str, Any]:
    now = time.monotonic()
    if _state.capability_cache_payload is not None and now < _state.capability_cache_expires_at:
        return _state.capability_cache_payload
    try:
        snapshot = build_capability_status_payload(
            bootstrap=_state.bootstrap,
            build_tool_registry=_build_tool_registry,
        )
        _state.capability_cache_payload = snapshot
        _state.capability_cache_expires_at = now + _state.CAPABILITY_CACHE_TTL_SECONDS
        return snapshot
    except Exception as exc:
        logger.warning("Capability snapshot build failed: %s", exc)
        result = build_capability_unavailable_payload()
        result.update(
            {
                "status": "error",
                "error": {
                    "type": "capability_snapshot_failed",
                    "detail": type(exc).__name__,
                },
            }
        )
        _state.capability_cache_payload = result
        _state.capability_cache_expires_at = now + 5
        return result

def _build_llm_status_payload() -> dict[str, Any]:
    return build_llm_status_payload()

async def _build_doctor_payload() -> dict[str, Any]:
    workspace_root = get_active_workspace_root(PROJECT_ROOT).resolve()
    git_payload = await asyncio.to_thread(build_git_doctor_payload, workspace_root)
    return build_doctor_payload(
        workspace_root=workspace_root,
        runtime_snapshot=_state.ws_manager.runtime_snapshot(),
        active_sessions=_state.ws_manager.active_count,
        llm=_build_llm_status_payload(),
        mcp_status=get_mcp_status(),
        capabilities=_build_capability_status_payload(),
        preview_processes=_build_preview_doctor_payload(),
        git_payload=git_payload,
    )

def _build_preview_doctor_payload() -> list[dict[str, Any]]:
    try:
        from backend.preview import all_running_preview_processes

        return [process.to_dict() for process in all_running_preview_processes()]
    except Exception as exc:
        logger.warning("Preview doctor payload failed: %s", exc)
        return []


def get_mcp_status() -> list[dict[str, Any]]:
    """Return MCP server status for websocket handlers."""
    if _state.bootstrap is not None:
        return _state.bootstrap.get_mcp_status()
    return []


def get_mcp_manager():
    """Return the MCP manager instance."""
    if _state.bootstrap is not None:
        return _state.bootstrap.mcp_manager
    return None
