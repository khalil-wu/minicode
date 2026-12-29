"""LLM settings and MCP configuration routes."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, Field

from backend.agent.instruction_discovery import clear_guideline_cache
from backend.agent.markdown_scopes import get_minicode_config_home_dir
from backend.agent.user_instructions import canonical_user_instructions_path, resolve_user_instructions_path
from backend.atomic_io import atomic_write_text, file_mutation_locks
from backend.config import SETTINGS_FILE, SettingsError, load_config_layer_stack
from backend.hooks.runtime import run_config_change_hook
from backend.mcp.config_file import MCP_CONFIG_FILE
from backend.security.credential_backend import CredentialBackendError
from backend.vault.store import VaultReadError, VaultRollbackError, VaultWriteError
from backend.services.llm_provider_service import refresh_llm_models
from backend.services.feature_flag_settings_service import (
    FeatureFlagSettingsError,
    get_feature_flag_settings,
    update_feature_flag_settings,
)
from backend.services.llm_settings_service import (
    LLMSettingsServiceError,
    delete_provider_history,
    get_llm_settings,
    get_mcp_config,
    update_llm_settings,
    update_mcp_config,
)
from backend.services.bedrock_service import BedrockSetupRequest
from backend.application_network import ApplicationNetworkDenied

from . import _state
from .i18n import bind_request_locale, t_api
from .routes_health import get_mcp_status
from backend.services.llm_provider_helpers import (
    _fetch_anthropic_models,
    _fetch_openai_compatible_models,
)
from .models import (
    FeatureFlagsUpdateRequest,
    LLMModelsRefreshResponse,
    LLMProviderHistoryDeleteRequest,
    LLMSettingsUpdateRequest,
    MCPConfigUpdateRequest,
    OSSModelPrepareRequest,
    PersonalizationUpdateRequest,
)

router = APIRouter(dependencies=[Depends(bind_request_locale)])
USER_INSTRUCTIONS_FILE: Path | None = None


async def _provider_response(response: Response):
    # Don't let request validation, backend errors or nested rollback failures
    # send the original input or a keychain diagnostic back to the renderer.
    no_store = {"Cache-Control": "no-store"}
    response.headers.update(no_store)
    try:
        yield
    except RequestValidationError:
        raise HTTPException(422, t_api("settings.llm_invalid"), headers=no_store) from None
    except VaultRollbackError:
        raise HTTPException(500, t_api("settings.llm_rollback_failed"), headers=no_store) from None
    except (CredentialBackendError, VaultReadError, VaultWriteError, OSError):
        raise HTTPException(503, t_api("settings.llm_storage_unavailable"), headers=no_store) from None


def _user_instructions_file() -> Path:
    """Resolve the user instructions file dynamically at call time.

    ``USER_INSTRUCTIONS_FILE`` remains as a backwards-compatible monkeypatch
    seam: when set to a non-``None`` path it takes precedence over
    ``get_minicode_config_home_dir()``.
    """
    if USER_INSTRUCTIONS_FILE is not None:
        return Path(USER_INSTRUCTIONS_FILE)
    return canonical_user_instructions_path(get_minicode_config_home_dir())


class MemorySettingsUpdate(BaseModel):
    enabled: bool | None = None
    disable_on_external_context: bool | None = None


class MemoryResetRequest(BaseModel):
    confirmed: bool


@router.post("/api/settings/memory/reset")
async def reset_memory_settings_api(request: MemoryResetRequest):
    from backend.services.memory_reset_service import reset_host_memory
    try:
        return await reset_host_memory(confirmed=request.confirmed)
    except ValueError as error:
        raise HTTPException(409, str(error)) from error
    except TimeoutError as error:
        raise HTTPException(503, str(error) or "Memory is busy; please try again.") from error


@router.get("/api/settings/memory")
def get_memory_settings_api(response: Response):
    from backend.services.memory_settings_service import get_memory_settings
    response.headers["Cache-Control"] = "no-store"
    return get_memory_settings()


@router.put("/api/settings/memory")
async def update_memory_settings_api(request: MemorySettingsUpdate, response: Response):
    from backend.services.memory_settings_service import update_memory_settings
    from backend.hooks.runtime import ConfigChangeHookBlocked
    response.headers["Cache-Control"] = "no-store"
    try:
        payload, config = await update_memory_settings(request.model_dump(exclude_none=True), settings_file=SETTINGS_FILE,
            config_change_hook=run_config_change_hook)
    except (ValueError, SettingsError, ConfigChangeHookBlocked) as error:
        raise HTTPException(409, str(error)) from error
    except OSError as error:
        raise HTTPException(500, t_api("settings.memory_save_failed", error=error)) from error
    if _state.bootstrap is not None:
        _state.bootstrap.config = config
    _state.invalidate_status_cache()
    return payload


@router.get("/api/llm/bedrock/discover")
def discover_bedrock_api(response: Response):
    from backend.services.bedrock_service import discover_bedrock_for_account
    response.headers["Cache-Control"] = "no-store"
    try:
        return discover_bedrock_for_account()
    except ValueError as error:
        raise HTTPException(400, str(error)) from error


@router.get("/api/llm/gcp/discover")
def discover_gcp_api(response: Response, credentials_path: str = ""):
    from backend.llm.gcp import discover_gcp
    response.headers["Cache-Control"] = "no-store"
    return discover_gcp(credentials_path=credentials_path or None)


@router.get("/api/llm/bedrock/gov-cloud-check")
def bedrock_gov_cloud_check_api(response: Response):
    from backend.services.bedrock_service import bedrock_gov_cloud_check
    response.headers["Cache-Control"] = "no-store"
    try:
        return bedrock_gov_cloud_check()
    except ValueError as error:
        raise HTTPException(400, str(error)) from error


@router.post("/api/llm/bedrock/setup", dependencies=[Depends(_provider_response)])
async def setup_bedrock_api(request: BedrockSetupRequest):
    from backend.services.bedrock_service import setup_bedrock
    from botocore.exceptions import BotoCoreError
    from backend.hooks.runtime import ConfigChangeHookBlocked
    try:
        payload, config = await setup_bedrock(request)
    except ApplicationNetworkDenied as error:
        raise HTTPException(403, str(error)) from error
    except (ValueError, SettingsError, BotoCoreError, ConfigChangeHookBlocked) as error:
        raise HTTPException(400, str(error)) from error
    if _state.bootstrap is not None:
        _state.bootstrap.config = config
    _state.invalidate_status_cache()
    return payload


class HookStateUpdate(BaseModel):
    key: str
    enabled: bool | None = None
    trusted_hash: str | None = None


class HookSettingsUpdate(BaseModel):
    workspace_root: str = ""
    cwds: list[str] | None = None
    updates: list[HookStateUpdate] = Field(default_factory=list)


@router.get("/api/settings/hooks")
def get_hook_settings_api(
    response: Response, workspace_root: str = "", cwds: Annotated[list[str] | None, Query()] = None,
) -> dict[str, Any]:
    from backend.services.hook_settings_service import hook_settings
    response.headers["Cache-Control"] = "no-store"
    try:
        return hook_settings(workspace_root, cwds=cwds)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


def _resolve_registered_workspace_target(workspace_root: str | None) -> Path:
    """Resolve a registered/trusted workspace folder without widening trust."""
    from backend import config as app_config
    from backend.atomic_io import canonical_file_path_key
    from backend.workspace.recent_projects import RecentProjectStore
    from backend.workspace.state import get_explicit_active_workspace_root
    from backend.workspace.trust import is_workspace_trusted, trusted_workspace_roots

    raw_root = str(workspace_root or "").strip()
    if raw_root:
        candidate = Path(raw_root).expanduser().resolve()
    else:
        active = get_explicit_active_workspace_root()
        if active is None:
            raise HTTPException(404, detail="No registered workspace folder is available.")
        candidate = active.resolve()

    if not candidate.is_dir():
        raise HTTPException(404, detail="Workspace folder is no longer available.")

    candidate_key = canonical_file_path_key(candidate)
    trusted_keys = {canonical_file_path_key(root) for root in trusted_workspace_roots()}
    if candidate_key in trusted_keys:
        return candidate

    recent_store = RecentProjectStore(app_config.DATA_ROOT / "recent_projects.json")
    recent_keys = {
        canonical_file_path_key(folder)
        for project in recent_store.list()
        for folder in (project.path, *(project.workspace_roots or ()))
        if folder
    }
    if candidate_key in recent_keys and is_workspace_trusted(candidate):
        return candidate

    active_root = get_explicit_active_workspace_root()
    if (
        active_root is not None
        and canonical_file_path_key(active_root) == candidate_key
        and is_workspace_trusted(candidate)
    ):
        return candidate
    raise HTTPException(403, detail="Workspace folder is not registered or trusted.")


@router.get("/api/settings/open-target")
async def get_settings_open_target_api(
    response: Response,
    kind: Literal["config", "hook", "data", "import-item", "workspace"],
    workspace_root: str | None = None,
    editor_workspace_root: str | None = None,
    hook_key: str | None = None,
    scope_id: str | None = None,
    session_id: str = "",
    conversation_id: str = "",
    import_id: str = "",
    item_id: str = "",
) -> dict[str, str]:
    """Resolve an application's registered settings action, never a caller path."""
    from pathlib import Path
    from backend.config import DATA_ROOT
    from backend.services.hook_settings_service import hook_settings

    response.headers["Cache-Control"] = "no-store"
    resolved = None
    if kind == "config":
        if scope_id is None:
            target = SETTINGS_FILE
        else:
            from backend.services.agent_config_settings_service import agent_config_target
            try:
                resolved = await asyncio.to_thread(agent_config_target, workspace_root, scope_id)
            except ValueError as exc:
                raise HTTPException(404, detail=str(exc)) from exc
    elif kind == "import-item":
        from backend.api.routes_import import import_service
        try:
            resolved = await asyncio.to_thread(import_service().file_target, import_id, item_id)
        except ValueError as exc:
            raise HTTPException(404, detail=str(exc)) from exc
    elif kind == "data":
        target = DATA_ROOT
    elif kind == "workspace":
        target = await asyncio.to_thread(_resolve_registered_workspace_target, workspace_root)
    else:
        hooks = await asyncio.to_thread(hook_settings, workspace_root)
        hook = next((entry for entry in hooks["hooks"] if entry["key"] == hook_key), None)
        if hook is None:
            raise HTTPException(404, detail="Hook is no longer registered; reload its configuration.")
        if hook.get("is_managed"):
            raise HTTPException(404, detail="Managed hook files cannot be opened.")
        target = Path(hook["source_path"]).resolve()
        if not target.is_file():
            raise HTTPException(404, detail="Hook is no longer registered; reload its configuration.")
        if hook.get("source") == "project":
            if workspace_root:
                hook_workspace_root = str(Path(workspace_root).resolve())
            elif target.parent.name in {".minicode", ".codex"}:
                hook_workspace_root = str(target.parent.parent.resolve())
            else:
                hook_workspace_root = str(target.parent.resolve())
        else:
            hook_workspace_root = ""
        resolved = {"path": str(target), "workspace_root": hook_workspace_root}
    if resolved is not None:
        if "workspace_root" in resolved and (session_id or conversation_id or editor_workspace_root is not None):
            from backend.api import _state
            if not session_id:
                raise HTTPException(422, "An editor session owner is required.")
            session = _state.ws_manager.get_session(session_id)
            if session is None:
                raise HTTPException(404, "Session is not connected.")
            editor_root = editor_workspace_root if kind in {"config", "hook"} else workspace_root
            if not editor_root:
                raise HTTPException(422, "An editor workspace owner is required.")
            if conversation_id:
                if session.active_conversation_id != conversation_id:
                    raise HTTPException(409, "Workspace conversation owner is stale.")
                conversation = await asyncio.to_thread(session.conversation_repo.get_conversation_summary, conversation_id)
                if conversation is None or conversation.archived:
                    raise HTTPException(404, "The target conversation is not available.")
                bound = conversation.execution_cwd or conversation.worktree_path or conversation.workspace_root
                if not bound or bound.startswith("file:") or Path(bound).resolve() != Path(editor_root).resolve():
                    raise HTTPException(409, "Workspace execution owner is stale.")
            session.editor_config_files[(str(Path(editor_root).resolve()), resolved["path"])] = resolved["path"]
        return resolved
    return {"path": str(target.resolve())}


@router.put("/api/settings/hooks")
async def update_hook_settings_api(request: HookSettingsUpdate) -> dict[str, Any]:
    from backend.hooks.runtime import ConfigChangeHookBlocked
    from backend.services.hook_settings_service import update_hook_settings
    try:
        return await update_hook_settings(
            [update.model_dump(exclude_none=True) for update in request.updates],
            request.workspace_root, cwds=request.cwds,
        )
    except (ValueError, ConfigChangeHookBlocked) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


class AgentConfigUpdate(BaseModel):
    workspace_root: str | None = None
    scope_id: str = "user"
    expected_version: str | None = None
    approval_policy: Literal["untrusted", "on-request", "never"] | None = None
    sandbox_mode: Literal["read-only", "workspace-write", "danger-full-access"] | None = None
    web_search: Literal["disabled", "cached", "indexed", "live"] | None = None
    network_access: bool | None = None
    model_verbosity: Literal["low", "medium", "high"] | None = None
    model_reasoning_summary: Literal["auto", "concise", "detailed", "none"] | None = None
    service_tier: str | None = None


@router.get("/api/settings/agent-config")
def get_agent_config_settings_api(response: Response, workspace_root: str | None = None) -> dict[str, Any]:
    from backend.services.agent_config_settings_service import agent_config_settings
    response.headers["Cache-Control"] = "no-store"
    try:
        return agent_config_settings(workspace_root)
    except ValueError as exc:
        raise HTTPException(409, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(500, detail=str(exc)) from exc


@router.put("/api/settings/agent-config")
async def update_agent_config_settings_api(request: AgentConfigUpdate) -> dict[str, Any]:
    from backend.config_requirements import RequirementViolation
    from backend.hooks.runtime import ConfigChangeHookBlocked
    from backend.services.agent_config_settings_service import (
        AgentConfigWriteError,
        update_agent_config_settings,
    )
    try:
        return await update_agent_config_settings(request.model_dump(exclude_unset=True, exclude={"workspace_root", "scope_id", "expected_version"}), request.workspace_root,
                                                   scope_id=request.scope_id, expected_version=request.expected_version)
    except AgentConfigWriteError as exc:
        detail: dict[str, Any] = {"message": str(exc), "code": exc.code}
        if exc.path:
            detail["path"] = exc.path
        raise HTTPException(
            status_code=409,
            detail=detail,
            headers={"X-MiniCode-Error-Code": exc.code},
        ) from exc
    except (ValueError, RequirementViolation, ConfigChangeHookBlocked) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@router.get("/api/settings/config-layers")
def get_config_layers_api(response: Response) -> dict[str, Any]:
    """Expose provenance and managed constraints without returning secret values."""
    response.headers["Cache-Control"] = "no-store"
    return load_config_layer_stack().to_payload()


# ── LLM settings ──


@router.get("/api/llm/settings", dependencies=[Depends(_provider_response)])
def get_llm_settings_api(response: Response) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    return get_llm_settings()


@router.get("/api/llm/draft-selection")
async def get_draft_model_selection_api(response: Response, workspace_root: str = "", model: str = "", reasoning_effort: str = "", config_cwd: str = "") -> dict[str, Any]:
    from backend.services.draft_model_selection_service import draft_model_selection

    response.headers["Cache-Control"] = "no-store"
    try:
        return await draft_model_selection(workspace_root, model, reasoning_effort, config_cwd)
    except (ValueError, SettingsError) as error:
        raise HTTPException(400, str(error)) from error


@router.put("/api/llm/settings", dependencies=[Depends(_provider_response)])
async def update_llm_settings_api(request: LLMSettingsUpdateRequest) -> dict[str, Any]:
    try:
        result = await update_llm_settings(
            request,
            settings_file=SETTINGS_FILE,
            config_change_hook=run_config_change_hook,
        )
    except LLMSettingsServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    if _state.bootstrap is not None:
        _state.bootstrap.config = result.config
    return result.payload


@router.delete("/api/llm/provider-history", dependencies=[Depends(_provider_response)])
async def delete_llm_provider_history_api(request: LLMProviderHistoryDeleteRequest) -> dict[str, Any]:
    try:
        result = await delete_provider_history(
            request,
            settings_file=SETTINGS_FILE,
            config_change_hook=run_config_change_hook,
        )
    except LLMSettingsServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    if _state.bootstrap is not None:
        _state.bootstrap.config = result.config
    return result.payload


# ── Feature flags ──


@router.get("/api/settings/feature-flags")
def get_feature_flags_settings_api(response: Response) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    return get_feature_flag_settings()


@router.put("/api/settings/feature-flags")
async def update_feature_flags_settings_api(request: FeatureFlagsUpdateRequest, response: Response) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    try:
        result = await update_feature_flag_settings(
            request.flags,
            settings_file=SETTINGS_FILE,
            config_change_hook=run_config_change_hook,
        )
    except FeatureFlagSettingsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail=t_api("settings.feature_flags_save_failed", error=exc)) from exc
    config = result.pop("_config", None)
    if config is not None and _state.bootstrap is not None:
        _state.bootstrap.config = config
    _state.invalidate_status_cache()
    return result


# ── Personalization ──


def _personalization_payload() -> dict[str, Any]:
    from backend.agent.user_instructions import (
        has_active_user_instructions_override,
        override_user_instructions_path,
    )

    instructions_file = _user_instructions_file()
    override_file = override_user_instructions_path(instructions_file.parent)
    with file_mutation_locks([instructions_file, override_file, instructions_file.with_name("INSTRUCTIONS.md")]):
        try:
            source = resolve_user_instructions_path(instructions_file)
            instructions = source.read_text(encoding="utf-8") if source.is_file() else ""
            exists = source.is_file()
            has_override = has_active_user_instructions_override(instructions_file.parent)
        except (OSError, UnicodeDecodeError) as exc:
            raise HTTPException(status_code=500, detail=t_api("settings.personalization_read_failed", error=exc)) from exc
    return {
        "instructions": instructions,
        "path": str(instructions_file),
        "exists": exists,
        "hasOverride": has_override,
        "has_override": has_override,
        "overridePath": str(override_file),
    }


@router.get("/api/settings/personalization")
def get_personalization_settings_api(response: Response) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    return _personalization_payload()


@router.put("/api/settings/personalization")
def update_personalization_settings_api(
    request: PersonalizationUpdateRequest,
    response: Response,
) -> dict[str, Any]:
    from backend.agent.user_instructions import override_user_instructions_path

    response.headers["Cache-Control"] = "no-store"
    instructions = request.instructions.replace("\r\n", "\n")
    instructions_file = _user_instructions_file()
    override_file = override_user_instructions_path(instructions_file.parent)
    try:
        with file_mutation_locks([instructions_file, override_file, instructions_file.with_name("INSTRUCTIONS.md")]):
            if instructions.strip():
                atomic_write_text(instructions_file, instructions)
            elif instructions_file.name == "AGENTS.md" and instructions_file.with_name("INSTRUCTIONS.md").exists():
                # Keep the legacy document intact, but do not reactivate it
                # when the user explicitly clears their migrated guidance.
                atomic_write_text(instructions_file, "")
            else:
                instructions_file.unlink(missing_ok=True)
    except OSError as exc:
        raise HTTPException(status_code=500, detail=t_api("settings.personalization_save_failed", error=exc)) from exc
    clear_guideline_cache()
    return _personalization_payload()


# ── LLM model refresh / check ──


class LLMModelsRefreshRequest(LLMSettingsUpdateRequest):
    # RefreshStrategy.parse owns validation and the default online behavior.
    refresh_strategy: str | None = None


@router.post("/api/llm/models/refresh", response_model=LLMModelsRefreshResponse, dependencies=[Depends(_provider_response)])
async def refresh_llm_models_api(request: LLMModelsRefreshRequest) -> LLMModelsRefreshResponse:
    try:
        result = await refresh_llm_models(
            request,
            fetch_anthropic_models=_fetch_anthropic_models,
            fetch_openai_models=_fetch_openai_compatible_models,
        )
    except (SettingsError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return LLMModelsRefreshResponse(**result)


@router.post("/api/llm/oss/prepare")
async def prepare_local_oss_model_api(request: OSSModelPrepareRequest, response: Response) -> dict[str, Any]:
    """Probe local Ollama/LM Studio server, enforce version gate, and optionally pull/load a model."""
    from backend.llm.oss_providers import ensure_local_oss_model_ready

    response.headers["Cache-Control"] = "no-store"
    try:
        return await ensure_local_oss_model_ready(
            request.provider,
            request.model,
            pull_if_missing=request.pull_if_missing,
            preload=request.preload,
        )
    except ApplicationNetworkDenied as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ConnectionError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except (SettingsError, ValueError, RuntimeError, FileNotFoundError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# ── MCP configuration ──


@router.get("/api/mcp/config")
async def get_mcp_config_api(response: Response) -> dict[str, Any]:
    """Read the local .mcp.json file for the Settings center."""
    response.headers["Cache-Control"] = "no-store"
    try:
        return get_mcp_config(MCP_CONFIG_FILE)
    except LLMSettingsServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc


@router.put("/api/mcp/config")
async def update_mcp_config_api(request: MCPConfigUpdateRequest, response: Response) -> dict[str, Any]:
    """Validate, backup, save, and optionally reload the local .mcp.json file."""
    response.headers["Cache-Control"] = "no-store"
    try:
        result = await update_mcp_config(
            request,
            config_file=MCP_CONFIG_FILE,
            config_change_hook=run_config_change_hook,
        )
    except LLMSettingsServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    _state.invalidate_status_cache()
    if request.reload and _state.bootstrap is not None and _state.bootstrap.mcp_manager is not None:
        reload_managers = getattr(_state.bootstrap, "reload_mcp_managers", None)
        if callable(reload_managers):
            await reload_managers()
        else:
            await _state.bootstrap.mcp_manager.reload_config()

    return {
        **result,
        "mcp": get_mcp_status(),
    }
