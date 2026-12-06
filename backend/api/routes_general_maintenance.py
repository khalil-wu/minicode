"""Owned desktop idle scheduler and history-compression feature entry points."""
from __future__ import annotations

import os
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, ConfigDict

from backend.config import SETTINGS_FILE, get_config_requirements
from backend.feature_flags import feature_env_name
from backend.hooks.runtime import run_config_change_hook
from backend.services.feature_flag_settings_service import (
    FeatureFlagSettingsError,
    get_feature_flag_settings,
    update_feature_flag_settings,
)
from backend.services.general_maintenance import maintain_local_chats
from . import _state

router = APIRouter()

LOCAL_HISTORY_COMPRESSION_FLAG = "local_thread_store_compression"


class GeneralMaintenanceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    auto_archive_after_days: Literal[0, 1, 7, 14, 30, 90]
    compress_local_history: bool | None = None


class LocalHistoryCompressionUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool


def _local_history_compression_state(payload: dict[str, Any] | None = None) -> dict[str, Any]:
    data = payload if isinstance(payload, dict) else get_feature_flag_settings()
    effective_entry = (data.get("effective") or {}).get(LOCAL_HISTORY_COMPRESSION_FLAG) or {}
    enabled = bool(effective_entry.get("enabled", False))
    requirements = get_config_requirements()
    managed = LOCAL_HISTORY_COMPRESSION_FLAG in (requirements.feature_requirements or {})
    env_var = feature_env_name(LOCAL_HISTORY_COMPRESSION_FLAG)
    from_env = env_var in os.environ
    overrides = data.get("overrides") or {}
    if managed:
        source = "managed"
    elif from_env:
        source = "env"
    elif LOCAL_HISTORY_COMPRESSION_FLAG in overrides:
        source = "user"
    else:
        source = "default"
    return {
        "feature": LOCAL_HISTORY_COMPRESSION_FLAG,
        "enabled": enabled,
        "locked": bool(managed or from_env),
        "source": source,
    }


@router.get("/api/settings/general/local-history-compression")
async def get_local_history_compression(response: Response) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    return _local_history_compression_state()


@router.put("/api/settings/general/local-history-compression")
async def set_local_history_compression(
    request: LocalHistoryCompressionUpdateRequest,
    response: Response,
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    try:
        result = await update_feature_flag_settings(
            {LOCAL_HISTORY_COMPRESSION_FLAG: request.enabled},
            settings_file=SETTINGS_FILE,
            config_change_hook=run_config_change_hook,
        )
    except FeatureFlagSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Failed to save feature flag settings: {exc}") from exc
    config = result.pop("_config", None)
    if config is not None and _state.bootstrap is not None:
        _state.bootstrap.config = config
    _state.invalidate_status_cache()
    return _local_history_compression_state(result)


@router.post("/api/settings/general/maintenance")
async def general_maintenance(request: GeneralMaintenanceRequest):
    compress = request.compress_local_history
    if compress is None:
        compress = bool(_local_history_compression_state()["enabled"])
    return await maintain_local_chats(
        _state.ws_manager,
        auto_archive_after_days=request.auto_archive_after_days,
        compress_local_history=compress,
    )
