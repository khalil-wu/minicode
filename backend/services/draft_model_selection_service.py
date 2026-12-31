"""Read the model selection for an unsubmitted draft without selecting a thread."""
from __future__ import annotations

from pathlib import Path
from copy import deepcopy

from backend.async_cleanup import to_thread_cancel_safe
from backend.config import get_active_provider_id, get_provider_profile_settings, load_config
from backend.commands.catalog import get_enabled_composer_command_catalog
from backend.feature_flags import feature_flags_payload
from backend.llm.capabilities import capabilities_from_settings
from backend.llm.model_runtime import ModelRuntime
from backend.llm.model_selection import default_model_thinking_level, model_thinking_levels
from backend.llm.model_request_policy import configured_service_tier, source_model_request_capabilities
from backend.permissions.approval_policy import policy_for_mode
from backend.services.llm_config_service import llm_model_updated_payload
from backend.services.llm_provider_service import RefreshStrategy


async def draft_model_selection(workspace_root: str, model: str = "", reasoning_effort: str = "", config_cwd: str = "") -> dict:
    scope = config_cwd or workspace_root
    config = await to_thread_cancel_safe(load_config, cwd=Path(scope) if scope else None, resolve_credentials=False)
    stack = config.config_layer_stack
    settings = stack.effective_config()
    # A request owns this catalog. Refreshing a live thread's ModelRuntime here
    # would change its next step while the user was only editing another draft.
    runtime = await to_thread_cancel_safe(ModelRuntime, settings_snapshot=settings, cwd=Path(scope) if scope else None)
    try:
        provider = get_active_provider_id(settings) or config.llm.provider
        profile_section = (
            get_provider_profile_settings(provider, settings, resolve_credentials=False)
            if provider not in {"openai", "anthropic", "custom", "gcp"}
            else None
        )
        default_model = (
            str(profile_section.get("model") or "").strip()
            if isinstance(profile_section, dict)
            else config.llm.model
        )
        default_configured_effort = (
            str(profile_section.get("reasoning_effort") or "").strip()
            if isinstance(profile_section, dict)
            else config.llm.reasoning_effort
        )
        # OpenAI Codex 37103d7f, app-server/src/request_processors/catalog_processor.rs:
        # model/list resolves the requested provider with OnlineIfUncached before
        # projecting picker rows. The draft retains its own immutable owner.
        try:
            definitions = await runtime.refresh_native_models(provider, strategy=RefreshStrategy.ONLINE_IF_UNCACHED)
        except Exception:
            runtime.assert_active()
            definitions = await runtime.refresh_native_models(provider, strategy=RefreshStrategy.IN_MEMORY)
        if error := runtime.get_error():
            raise ValueError(error)
        selected = model or default_model
        definition = runtime.get_model(provider, selected) if selected else None
        if model and definition is None:
            raise ValueError(f"Model '{model}' is unavailable for this project")
        options = []
        selected_catalog = {"service_tiers": [], "default_service_tier": None}
        for item in definitions:
            levels = model_thinking_levels(item, configured_reasoning_effort=default_configured_effort)
            capability = source_model_request_capabilities(item.id, item)
            catalog = {"service_tiers": deepcopy(capability.get("service_tiers") or []),
                "default_service_tier": capability.get("default_service_tier")}
            model_vision = (
                "image" in item.input if item.input
                else ("image" in config.llm.input_modalities if config.llm.input_modalities else None)
            )
            options.append({"model": item.id, "reasoning_effort_levels": list(levels),
                "default_reasoning_effort": default_model_thinking_level(item, levels) or "off",
                "vision": model_vision, **catalog})
            if item.id == selected:
                selected_catalog = deepcopy(catalog)
        levels = (model_thinking_levels(definition, configured_reasoning_effort=default_configured_effort)
            if definition is not None else capabilities_from_settings(config.llm, provider=provider).reasoning_effort_levels or ("off",))
        configured_effort = reasoning_effort or default_configured_effort
        effort = configured_effort
        if reasoning_effort and reasoning_effort not in levels:
            raise ValueError(f"Reasoning effort '{reasoning_effort}' is unavailable for '{selected}'")
        if effort not in levels:
            effort = default_model_thinking_level(definition or config.llm, levels) or "off"
        default_definition = runtime.get_model(provider, default_model) if default_model else None
        defaults = None
        if default_definition is not None:
            default_levels = model_thinking_levels(default_definition, configured_reasoning_effort=default_configured_effort)
            default_effort = default_configured_effort
            if default_effort not in default_levels:
                default_effort = default_model_thinking_level(default_definition, default_levels) or "off"
            defaults = {"provider": provider, "model": default_model, "reasoning_effort": default_effort,
                "conversation_id": "", "working_directory": workspace_root}
        payload = llm_model_updated_payload(provider=provider, selected_model=selected if definition is not None else "",
            available_models=[item.id for item in definitions], workspace_root=workspace_root,
            models_source="extension" if runtime.get_registered_provider_config(provider) is not None else "configured",
            provider_metadata=runtime.provider_payload(provider, selected), settings_data=settings,
            configured_reasoning_effort=configured_effort,
            resolved_reasoning_effort=effort if definition is not None else None)
        configured_tier = configured_service_tier(settings.get("service_tier"), selected_catalog["service_tiers"])
        return {**payload, "model_selection_mode": "model" if model else "default",
            "default_model_selection": defaults, "available_model_options": options,
            **selected_catalog,
            "service_tier": configured_tier if configured_tier in {
                item["id"] for item in selected_catalog["service_tiers"] if isinstance(item, dict) and item.get("id")
            } else "",
            "config_version": stack.fingerprint, "config_cwd": scope,
            "feature_flags": feature_flags_payload(settings, managed_requirements=stack.requirements.feature_requirements),
            "composer_commands": get_enabled_composer_command_catalog(scope or None, resolve_active_workspace=False),
            "available_permission_modes": [mode for mode in ("confirm", "auto", "plan", "bypass")
                if stack.requirements.resolve_permission_mode(mode,
                    approval_policy=policy_for_mode(mode, config.permissions.approval_policy))[1] is None]}
    finally:
        runtime.retire()
