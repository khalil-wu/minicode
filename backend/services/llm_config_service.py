from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Awaitable, Callable

from backend.agent.message import AgentEvent
from backend.config import (
    BUILTIN_PROVIDERS,
    AppConfig,
    get_available_models,
    get_custom_settings,
    get_llm_provider,
    get_openai_settings,
    get_anthropic_settings,
    get_provider_model_metadata,
    get_provider_profile_settings,
    load_config,
)
from backend.hooks.runtime import run_config_change_hook
from backend.hooks.runtime import raise_if_config_change_blocked
from backend.llm.reasoning_effort import normalize_reasoning_effort, reasoning_effort_wire_value, reasoning_effort_wire_map

ConfigChangeHook = Callable[..., Awaitable[Any]]
ProviderResolver = Callable[[], str]
ModelsResolver = Callable[[str], Any]
ConfigLoader = Callable[[], AppConfig]

@dataclass
class CommandResultNotice:
    command: str
    message: str
    level: str = "info"
    data: dict[str, Any] | None = None


@dataclass
class LLMConfigUpdateResult:
    config: AppConfig
    saved_payload: dict[str, Any]
    provider: str
    reasoning_effort: str
    notice: CommandResultNotice | None = None


@dataclass(frozen=True)
class LLMSelectionState:
    config: AppConfig
    provider: str
    available_models: list[str]
    selected_model: str
    model_override_active: bool


def refresh_llm_selection_state(
    *,
    previous_provider: str,
    selected_model: str,
    model_override_active: bool,
    prefer_config: bool = False,
    provider_resolver: ProviderResolver | None = None,
    models_resolver: ModelsResolver | None = None,
    config_loader: ConfigLoader = load_config,
) -> LLMSelectionState:
    config = config_loader()
    resolve_provider = provider_resolver or get_llm_provider
    resolve_models = models_resolver or get_available_models
    provider = resolve_provider()
    available_models = list(resolve_models(provider))
    config_model = str(getattr(config.llm, "model", "") or "").strip()
    selected = str(selected_model or "").strip()
    override_active = bool(model_override_active)

    if provider != str(previous_provider or ""):
        override_active = False
        selected = config_model
    elif prefer_config or not override_active:
        selected = config_model

    return LLMSelectionState(
        config=config,
        provider=provider,
        available_models=available_models,
        selected_model=selected,
        model_override_active=override_active,
    )


def model_unavailable_event(model: str, available_models: list[str]) -> AgentEvent:
    return AgentEvent.error(
        (
            f"Model '{model}' is not in the configured model list. "
            f"Open Settings to add it, or choose one of: {', '.join(available_models)}."
        ),
        recoverable=True,
        error_type="llm",
        provider_error_type="model",
    )


def llm_model_updated_payload(
    *,
    provider: str,
    selected_model: str,
    available_models: list[str],
    workspace_root: Any,
    models_source: str = "",
    provider_metadata: dict[str, Any] | None = None,
    settings_data: dict[str, Any] | None = None,
    configured_reasoning_effort: str | None = None,
    resolved_reasoning_effort: str | None = None,
) -> dict[str, Any]:
    requested_provider = str(provider or "").strip() or "openai"
    runtime_metadata = provider_metadata if provider_metadata is not None else {}
    extension_defined = (
        str(runtime_metadata.get("models_source") or "").strip().lower()
        == "extension"
    )
    catalog_unavailable = models_source == "unavailable"
    normalized_provider = (
        requested_provider
        if extension_defined or catalog_unavailable
        else requested_provider.lower()
    )
    payload_section: dict[str, Any]
    if provider_metadata is not None:
        payload_section = runtime_metadata
        provider_id = str(
            payload_section.get("provider_id") or normalized_provider
        ).strip()
    elif normalized_provider == "anthropic":
        payload_section = (
            get_anthropic_settings(settings_data, resolve_credentials=False)
            if settings_data is not None
            else get_anthropic_settings(resolve_credentials=False)
        )
        provider_id = "anthropic"
    elif normalized_provider == "custom":
        payload_section = (
            get_custom_settings(settings_data, resolve_credentials=False)
            if settings_data is not None
            else get_custom_settings(resolve_credentials=False)
        )
        wire_api = str(payload_section.get("wire_api") or "chat").strip()
        provider_id = "custom_anthropic" if wire_api == "anthropic" else "custom"
    elif normalized_provider == "openai":
        payload_section = (
            get_openai_settings(settings_data, resolve_credentials=False)
            if settings_data is not None
            else get_openai_settings(resolve_credentials=False)
        )
        provider_id = "openai"
    else:
        profile_section = get_provider_profile_settings(
            normalized_provider,
            settings_data,
            resolve_credentials=False,
        )
        if profile_section is not None:
            payload_section = profile_section
        else:
            from backend.llm.oss_providers import get_configured_model_provider_settings

            mp_section = get_configured_model_provider_settings(
                requested_provider,
                settings_data,
                resolve_credentials=False,
            )
            payload_section = mp_section if mp_section is not None else runtime_metadata
        provider_id = str(
            payload_section.get("provider_id")
            or payload_section.get("profile_id")
            or normalized_provider
        ).strip()
    raw_wire_api = str(
        payload_section.get("wire_api")
        or ("" if catalog_unavailable else "anthropic" if normalized_provider == "anthropic" else "chat")
    ).strip()
    wire_api = {
        "anthropic-messages": "anthropic",
        "openai-responses": "responses",
        "openai-completions": "chat",
    }.get(raw_wire_api, raw_wire_api)
    base_url = str(payload_section.get("base_url") or "").strip()
    resolved_models_source = str(models_source or payload_section.get("models_source") or "").strip()
    if provider_metadata is None and (
        normalized_provider in {"openai", "anthropic", "custom"}
        or bool(payload_section.get("profile_id"))
    ):
        resolved_metadata = get_provider_model_metadata(
            payload_section,
            selected_model,
        )
    else:
        resolved_metadata = payload_section
    reasoning_levels = list(resolved_metadata.get("reasoning_effort_levels", []))
    context_window = int(resolved_metadata.get("context_window") or 0)
    context_window_source = str(resolved_metadata.get("context_window_source") or "")
    context_window_verified = bool(resolved_metadata.get("context_window_verified", False))
    max_context_window = int(resolved_metadata.get("max_context_window") or context_window)
    max_context_window_source = str(resolved_metadata.get("max_context_window_source") or "")
    max_context_window_verified = bool(resolved_metadata.get("max_context_window_verified", False))
    max_output_tokens = int(resolved_metadata.get("max_output_tokens") or 0)
    max_output_tokens_source = str(resolved_metadata.get("max_output_tokens_source") or "")
    max_output_tokens_verified = bool(resolved_metadata.get("max_output_tokens_verified", False))
    default_reasoning_effort = str(resolved_metadata.get("default_reasoning_effort") or "")
    default_reasoning_summary = str(resolved_metadata.get("default_reasoning_summary") or "")
    if configured_reasoning_effort is None:
        configured_reasoning_effort = str(
            payload_section.get("configured_reasoning_effort")
            or payload_section.get("reasoning_effort")
            or ""
        )
    configured_reasoning_effort = configured_reasoning_effort.strip().lower()
    reasoning_effort_supported = bool(reasoning_levels)
    if resolved_reasoning_effort is not None:
        effective_reasoning_effort = resolved_reasoning_effort
    else:
        effective_reasoning_effort = (
            normalize_reasoning_effort(
                selected_model,
                wire_api,
                configured_reasoning_effort,
                reasoning_levels,
                default_reasoning_effort,
            )
            if reasoning_effort_supported
            else ""
        )
    return {
        "type": "llm.model.updated",
        "provider": normalized_provider,
        "provider_id": provider_id,
        **({"provider_display_name": str(payload_section.get("display_name") or "").strip()} if str(payload_section.get("display_name") or "").strip() else {}),
        "base_url": base_url,
        "wire_api": wire_api,
        "model": selected_model,
        "current_model": selected_model,
        "available_models": available_models,
        "models_source": resolved_models_source,
        # Composer choices use the canonical session level; adapters apply
        # the selected model's thinking-level map at the wire boundary.
        "reasoning_effort": effective_reasoning_effort,
        "configured_reasoning_effort": configured_reasoning_effort,
        "effective_reasoning_effort": effective_reasoning_effort,
        "wire_reasoning_effort": (
            reasoning_effort_wire_value(selected_model, effective_reasoning_effort, wire_api)
            if reasoning_effort_supported and effective_reasoning_effort != "off"
            and wire_api != "anthropic" else ""
        ),
        "reasoning_effort_wire_map": reasoning_effort_wire_map(selected_model, reasoning_levels, wire_api),
        "reasoning_effort_supported": reasoning_effort_supported,
        "reasoning_effort_levels": reasoning_levels,
        "context_window": context_window,
        "context_window_source": context_window_source,
        "context_window_verified": context_window_verified,
        "max_context_window": max_context_window,
        "max_context_window_source": max_context_window_source,
        "max_context_window_verified": max_context_window_verified,
        "max_output_tokens": max_output_tokens,
        "max_output_tokens_source": max_output_tokens_source,
        "max_output_tokens_verified": max_output_tokens_verified,
        "default_reasoning_effort": default_reasoning_effort,
        "default_reasoning_summary": default_reasoning_summary,
        "input_modalities": list(resolved_metadata.get("input_modalities", ())),
        "declared_reasoning_effort_levels": list(resolved_metadata.get("declared_reasoning_effort_levels", resolved_metadata.get("reasoning_effort_levels", ()))),
        "thinking_budget": int(payload_section.get("thinking_budget") or 0),
        "parallel_tool_calls": resolved_metadata.get("parallel_tool_calls"),
        "native_compaction": resolved_metadata.get("native_compaction"),
        "supports_hosted_web_search": resolved_metadata.get("supports_hosted_web_search"),
        "working_directory": str(workspace_root) if workspace_root is not None else "",
    }


async def apply_llm_config_update(
    data: dict[str, Any],
    *,
    config_change_hook: ConfigChangeHook = run_config_change_hook,
) -> LLMConfigUpdateResult:
    import backend.config as config_mod

    raw_provider = str(data.get("provider", "")).strip()
    source = str(data.get("source") or "").strip()
    from_slash_command = source.startswith("slash:")
    reasoning_effort = str(data.get("reasoning_effort") or "").strip().lower()

    raw_provider_lower = raw_provider.lower()
    config = config_mod.load_config(resolve_credentials=False)
    saved_payload = config_mod.get_llm_settings_payload()
    profiles = saved_payload.get("provider_profiles") if isinstance(saved_payload.get("provider_profiles"), dict) else {}
    if raw_provider_lower and raw_provider_lower in profiles:
        provider = raw_provider_lower
    else:
        provider = config_mod._normalize_provider(raw_provider) if raw_provider else "openai"
    notice: CommandResultNotice | None = None

    if reasoning_effort:
        import inspect
        from backend.application_network import reload_application_config
        from backend.async_cleanup import to_thread_cancel_safe

        def _save_with_reload(delta: dict[str, Any]) -> tuple[AppConfig, dict[str, Any]]:
            reloaded_config = None

            def _reload() -> None:
                nonlocal reloaded_config
                reloaded_config = reload_application_config(
                    lambda: config_mod.load_config(resolve_credentials=False)
                )

            save_fn = config_mod.save_llm_settings
            try:
                sig = inspect.signature(save_fn)
                accepts_after_publish = (
                    "after_publish" in sig.parameters
                    or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())
                )
            except (TypeError, ValueError):
                accepts_after_publish = True
            if accepts_after_publish:
                save_fn(delta, after_publish=_reload)
            else:
                save_fn(delta)
                _reload()
            next_config = (
                reloaded_config
                if reloaded_config is not None
                else config_mod.load_config(resolve_credentials=False)
            )
            return next_config, config_mod.get_llm_settings_payload()

        active_id = str(saved_payload.get("active_provider_id") or saved_payload.get("provider") or provider)
        target_provider = raw_provider_lower if raw_provider_lower in profiles else active_id
        if target_provider in profiles and isinstance(profiles[target_provider], dict):
            section = profiles[target_provider]
            base_bp = str(section.get("provider") or "custom").strip().lower()
            if base_bp in {"openai", "custom", "anthropic"}:
                declared_levels = config_mod.provider_reasoning_effort_levels(target_provider, section)
                if reasoning_effort not in declared_levels:
                    if not from_slash_command:
                        notice = CommandResultNotice(
                            command="effort",
                            message=(
                                "Reasoning effort was not applied because the active model "
                                f"did not declare the '{reasoning_effort}' level."
                            ),
                            level="warning",
                            data={
                                "reasoning_effort": reasoning_effort,
                                "applied": False,
                            },
                        )
                    reasoning_effort = ""
                else:
                    hook_result = await config_change_hook(
                        source="llm",
                        file_path=str(config_mod.SETTINGS_FILE),
                    )
                    raise_if_config_change_blocked(
                        hook_result,
                        source="llm",
                        file_path=str(config_mod.SETTINGS_FILE),
                    )
                    # Pass only the reasoning_effort field delta so concurrent
                    # changes to model/base_url/headers during config_change_hook
                    # are preserved inside save_llm_settings' serialized lock.
                    config, saved_payload = await to_thread_cancel_safe(
                        _save_with_reload,
                        {
                            "profile_id": target_provider,
                            "profile_mode": "edit",
                            base_bp: {"reasoning_effort": reasoning_effort},
                        },
                    )
            else:
                if not from_slash_command:
                    notice = CommandResultNotice(
                        command="effort",
                        message="Reasoning effort is not supported for this provider.",
                        level="warning",
                        data={
                            "reasoning_effort": reasoning_effort,
                            "applied": False,
                        },
                    )
                reasoning_effort = ""
        elif str(saved_payload.get("provider") or provider) in {"openai", "custom", "anthropic"}:
            builtin_target = str(saved_payload.get("provider") or provider)
            section = saved_payload.get(builtin_target)
            if isinstance(section, dict):
                declared_levels = config_mod.active_provider_reasoning_effort_levels(
                    saved_payload
                )
                if reasoning_effort not in declared_levels:
                    if not from_slash_command:
                        notice = CommandResultNotice(
                            command="effort",
                            message=(
                                "Reasoning effort was not applied because the active model "
                                f"did not declare the '{reasoning_effort}' level."
                            ),
                            level="warning",
                            data={
                                "reasoning_effort": reasoning_effort,
                                "applied": False,
                            },
                        )
                    reasoning_effort = ""
                else:
                    hook_result = await config_change_hook(
                        source="llm",
                        file_path=str(config_mod.SETTINGS_FILE),
                    )
                    raise_if_config_change_blocked(
                        hook_result,
                        source="llm",
                        file_path=str(config_mod.SETTINGS_FILE),
                    )
                    # Persist only the reasoning_effort delta under the
                    # serialized settings lock to avoid clobbering concurrent
                    # edits made while config_change_hook ran.
                    config, saved_payload = await to_thread_cancel_safe(
                        _save_with_reload,
                        {builtin_target: {"reasoning_effort": reasoning_effort}},
                    )
        else:
            if not from_slash_command:
                notice = CommandResultNotice(
                    command="effort",
                    message="Reasoning effort is not supported for this provider.",
                    level="warning",
                    data={
                        "reasoning_effort": reasoning_effort,
                        "applied": False,
                    },
                )
            reasoning_effort = ""

    resolved_provider = (
        raw_provider_lower
        if raw_provider_lower in profiles
        else (
            provider
            if raw_provider
            else str(saved_payload.get("active_provider_id") or saved_payload.get("provider") or provider)
        )
    )
    return LLMConfigUpdateResult(
        config=config,
        saved_payload=saved_payload,
        provider=resolved_provider,
        reasoning_effort=reasoning_effort,
        notice=notice,
    )
