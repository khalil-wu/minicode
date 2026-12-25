from __future__ import annotations

import logging
import os
from collections.abc import Callable, Mapping
from dataclasses import replace
from copy import deepcopy
from typing import TYPE_CHECKING

from backend.config import (
    MINICODE_CAPPED_DEFAULT_MAX_TOKENS,
    LLMSettings,
    get_active_provider_id,
    get_anthropic_settings,
    get_custom_settings,
    get_llm_provider,
    get_openai_settings,
    get_provider_model_metadata,
    get_provider_profile_settings,
)
from backend.llm.base import LLMAdapter
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.model_request_policy import resolve_model_request_policy

if TYPE_CHECKING:
    from backend.config import AppConfig
    from backend.llm.model_runtime import ModelRuntime
    from backend.llm.provider_contracts import ProviderAdapterSpec

logger = logging.getLogger(__name__)


def build_wire_adapter(
    settings: LLMSettings,
    *,
    thinking_budget: int | None = None,
    cache_editing_beta_header: str = "",
    provider_id: str | None = None,
    network_policy=None,
) -> LLMAdapter:
    """Construct one mature adapter from an explicit provider wire contract.

    This is the shared production/evaluation boundary: OpenAI Chat and
    Responses stay on ``OpenAIAdapter``; Anthropic Messages stays on
    ``AnthropicAdapter``. Unknown contracts fail closed instead of silently
    falling back to a different protocol.
    """

    wire_api = str(settings.wire_api or "").strip().lower()
    if settings.aws is not None and wire_api != "responses":
        raise ValueError("Amazon Bedrock requires the Responses HTTP transport")
    if wire_api in {"chat", "responses"}:
        return OpenAIAdapter(settings=settings, **({"network_policy": network_policy} if network_policy is not None and network_policy.managed else {}))
    if wire_api == "anthropic":
        from backend.llm.anthropic_adapter import AnthropicAdapter

        resolved_provider_id = str(
            provider_id or settings.provider or "custom"
        ).strip() or "custom"
        return AnthropicAdapter(
            api_key=settings.api_key,
            model=settings.model,
            model_instructions=settings.model_instructions,
            tool_mode=settings.tool_mode,
            small_fast_model=settings.small_fast_model,
            base_url=settings.base_url or None,
            max_tokens=max(
                1,
                settings.max_tokens
                or MINICODE_CAPPED_DEFAULT_MAX_TOKENS,
            ),
            context_window=settings.context_window,
            context_window_source=settings.context_window_source,
            context_window_verified=settings.context_window_verified,
            max_context_window=settings.max_context_window,
            max_context_window_source=settings.max_context_window_source,
            max_context_window_verified=settings.max_context_window_verified,
            thinking_budget=(settings.thinking_budget or None) if thinking_budget is None else thinking_budget,
            reasoning_effort=settings.reasoning_effort,
            reasoning_effort_levels=tuple(settings.reasoning_effort_levels),
            use_auth_token=bool(settings.auth_header),
            cache_editing_beta_header=cache_editing_beta_header,
            default_headers=dict(settings.default_headers),
            provider_id=resolved_provider_id,
            supports_hosted_web_search=settings.supports_hosted_web_search,
            input_modalities=settings.input_modalities,
            parallel_tool_calls=settings.parallel_tool_calls,
            proxy_mode=str(getattr(settings, "proxy_mode", "inherit") or "inherit"),
            query_params=tuple(getattr(settings, "query_params", ()) or ()),
            command_auth=getattr(settings, "command_auth", None),
            stream_idle_timeout_ms=getattr(settings, "stream_idle_timeout_ms", None),
            request_max_retries=getattr(settings, "request_max_retries", None),
            stream_max_retries=getattr(settings, "stream_max_retries", None),
            **({"network_policy": network_policy} if network_policy is not None and network_policy.managed else {}),
        )
    raise ValueError(f"Unsupported LLM wire API: {wire_api or '<empty>'}")


def _section_default_headers(section: Mapping[str, object]) -> tuple[tuple[str, str], ...]:
    raw_headers = section.get("default_headers") or section.get("headers") or {}
    if isinstance(raw_headers, Mapping):
        return tuple(
            (str(key), str(value))
            for key, value in raw_headers.items()
            if str(key).strip()
        )
    if isinstance(raw_headers, (list, tuple)):
        return tuple(
            (str(item[0]), str(item[1]))
            for item in raw_headers
            if isinstance(item, (list, tuple))
            and len(item) == 2
            and str(item[0]).strip()
        )
    return ()


def _openai_compatible_settings(
    section: dict[str, object],
    *,
    provider: str,
    model_override: str | None,
) -> LLMSettings:
    selected_model = str(model_override or section.get("model") or "").strip()
    from backend.llm.capabilities import is_gpt_image_model

    dedicated_image_model = is_gpt_image_model(selected_model)
    image_size = str(section.get("image_size") or "1024x1024")
    image_quality = str(section.get("image_quality") or "")
    image_model = ""
    api_key = str(section.get("api_key") or "")
    base_url = str(section.get("base_url") or "")
    wire_api = str(section.get("wire_api") or "chat")
    if dedicated_image_model:
        image_mode = str(section.get("image_mode") or "inherit").strip().lower()
        if image_mode == "disabled":
            raise ValueError("Image generation is disabled for this provider profile")
        if image_mode == "custom":
            api_key = str(section.get("image_api_key") or "")
            base_url = str(section.get("image_base_url") or "")
        elif wire_api.strip().lower() == "anthropic":
            raise ValueError(
                "Anthropic Messages cannot be inherited as an Images API; "
                "configure an independent OpenAI-compatible image channel"
            )
        image_model = str(section.get("image_model") or selected_model).strip()
        if not base_url.strip():
            raise ValueError("Dedicated image model requires an Images API base URL")
        if not image_model:
            raise ValueError("Dedicated image model requires an Images API model id")
        # A custom profile can retain an Anthropic Messages transport for its
        # text models, but a dedicated image model always uses the
        # OpenAI-compatible Images API boundary.
        wire_api = "chat"
    metadata = get_provider_model_metadata(section, selected_model)
    supports_websockets = (
        bool(section["responses_websocket"])
        if "responses_websocket" in section and section.get("responses_websocket") is not None
        else (
            bool(section["supports_websockets"])
            if "supports_websockets" in section and section.get("supports_websockets") is not None
            else metadata["responses_websocket"]
        )
    )
    supports_hosted_web_search = (
        section.get("supports_hosted_web_search")
        if section.get("supports_hosted_web_search") is not None
        else metadata["supports_hosted_web_search"]
    )
    return LLMSettings(
        api_key=api_key,
        aws=section.get("aws"),
        command_auth=section.get("command_auth"),
        gateway_oauth=deepcopy(section.get("gateway_oauth")),
        provider=provider,
        base_url=base_url,
        model=selected_model,
        small_fast_model=str(section.get("small_fast_model") or ""),
        reasoning_effort=str(section.get("reasoning_effort") or ""),
        responses_reasoning_summary=str(
            section.get("responses_reasoning_summary") or "off"
        ),
        max_tokens=max(0, int(section.get("max_tokens") or 0)),
        thinking_budget=int(section.get("thinking_budget") or 0),
        wire_api=wire_api,
        proxy_mode=str(section.get("proxy_mode") or "inherit"),
        prompt_cache_retention=str(section.get("prompt_cache_retention") or ""),
        reasoning_effort_levels=tuple(metadata["reasoning_effort_levels"]),
        context_window=int(metadata["context_window"]),
        context_window_source=str(metadata["context_window_source"]),
        context_window_verified=bool(metadata["context_window_verified"]),
        max_context_window=int(metadata["max_context_window"]),
        max_context_window_source=str(metadata["max_context_window_source"]),
        max_context_window_verified=bool(metadata["max_context_window_verified"]),
        max_output_tokens=int(metadata["max_output_tokens"]),
        max_output_tokens_source=str(metadata["max_output_tokens_source"]),
        max_output_tokens_verified=bool(metadata["max_output_tokens_verified"]),
        default_reasoning_effort=str(metadata["default_reasoning_effort"]),
        default_reasoning_summary=str(metadata["default_reasoning_summary"]),
        supports_custom_tools=metadata["supports_custom_tools"],
        supports_experimental_context=metadata["supports_experimental_context"],
        model_messages=metadata["model_messages"],
        truncation_policy=metadata["truncation_policy"],
        supports_image_detail_original=metadata["supports_image_detail_original"],
        supports_hosted_web_search=supports_hosted_web_search,
        responses_websocket=supports_websockets,
        native_compaction=metadata["native_compaction"],
        comp_hash=metadata["comp_hash"],
        model_instructions=metadata["model_instructions"],
        parallel_tool_calls=metadata["parallel_tool_calls"],
        input_modalities=metadata["input_modalities"],
        tool_mode=metadata["tool_mode"],
        image_model=image_model,
        image_size=image_size,
        image_quality=image_quality,
        default_headers=_section_default_headers(section),
        auth_header=bool(section.get("auth_header", section.get("authHeader", False))),
        query_params=tuple(section.get("query_params") or ()),
        env_http_headers=tuple(section.get("env_http_headers") or ()),
        request_max_retries=section.get("request_max_retries"),
        stream_max_retries=section.get("stream_max_retries"),
        stream_idle_timeout_ms=section.get("stream_idle_timeout_ms"),
        websocket_connect_timeout_ms=section.get("websocket_connect_timeout_ms"),
        supports_standalone_web_search=bool(section.get("supports_standalone_web_search", False)),
        env_key=str(section.get("env_key") or ""),
        env_key_instructions=str(section.get("env_key_instructions") or ""),
    )


def build_provider_adapter(
    provider: str,
    model_override: str | None = None,
    *,
    model_runtime: "ModelRuntime | None" = None,
    settings_snapshot: dict | None = None,
    network_policy=None,
    captured_adapter_spec: "ProviderAdapterSpec | None" = None,
    captured_model_costs: Mapping | None = None,
    captured_adapter_owner: Callable[[LLMAdapter], None] | None = None,
) -> LLMAdapter:
    """Construct one provider adapter, or fail explicitly."""
    requested_provider = (provider or "").strip() or get_llm_provider(settings_snapshot)
    # Provider ids are registry keys and remain case-sensitive. Built-in MiniCode
    # settings retain their normalized lowercase ids, while an extension-owned
    # ModelRuntime must receive the exact id registered by the extension.
    normalized = (
        requested_provider
        if model_runtime is not None or captured_adapter_spec is not None
        else requested_provider.lower()
    )

    if model_runtime is not None or captured_adapter_spec is not None:
        if captured_adapter_spec is not None:
            # Same-model settings retain the issuing step's provider contract.
            spec = captured_adapter_spec
            model_id = str(model_override or spec.model_id).strip()
            if spec.provider_id != normalized or spec.model_id != model_id:
                raise ValueError("Captured provider contract does not match the selected model")
        else:
            from backend.llm.oss_providers import DEFAULT_OSS_MODEL, OSS_PROVIDER_IDS

            models = model_runtime.get_models(normalized)
            model_id = str(model_override or "").strip()
            base_providers = getattr(model_runtime, "_base_providers", None)
            base_provider_def = (
                base_providers.get(normalized) if isinstance(base_providers, Mapping) else None
            )
            dynamic_models_allowed = bool(
                isinstance(base_provider_def, Mapping) and base_provider_def.get("dynamic_models_allowed")
            )
            if not model_id and normalized.lower() in OSS_PROVIDER_IDS:
                model_id = models[0].id if models else DEFAULT_OSS_MODEL
            if not model_id:
                raise ValueError(
                    f"Selected provider '{normalized}' requires an explicit model selection"
                )
            if not models and not dynamic_models_allowed:
                raise ValueError(f"Selected provider '{normalized}' has no model configuration")
            spec = model_runtime.resolve_adapter_spec(normalized, model_id)
        adapter = _build_registered_provider_adapter(spec, network_policy=network_policy)
        if captured_adapter_spec is not None and captured_adapter_owner is not None:
            # Register before cost/policy binding or the worker can settle.
            captured_adapter_owner(adapter)
        adapter.provider_adapter_spec = spec
        adapter._model_runtime = model_runtime
        if captured_adapter_spec is not None:
            adapter._request_model_costs = deepcopy(dict(captured_model_costs or {}))
        else:
            cost_models = [spec.model]
            if spec.small_fast_model and spec.small_fast_model != model_id:
                cost_models.append(model_runtime.get_model(normalized, spec.small_fast_model))
            adapter._request_model_costs = {
                model.id: deepcopy(dict(model.cost))
                for model in cost_models if model is not None and model.cost
            }
        return adapter

    if normalized == "gcp":
        from backend.config import STATE_ROOT
        from backend.llm.gcp import llm_settings
        from backend.config_helpers import _load_effective_settings_json
        settings = llm_settings(settings_snapshot if settings_snapshot is not None else _load_effective_settings_json(),
            cwd=STATE_ROOT, model_override=model_override)
        return build_wire_adapter(settings, network_policy=network_policy)

    if normalized == "anthropic":
        from backend.config_helpers import _apply_model_provider_overrides

        anthropic_settings = get_anthropic_settings(settings_snapshot)
        api_key = anthropic_settings["api_key"]

        model = (model_override or anthropic_settings["model"]).strip()
        if not model:
            raise ValueError("Selected provider 'anthropic' requires an explicit model selection")
        base_url = anthropic_settings["base_url"] or None
        max_tokens = max(
            1,
            int(anthropic_settings["max_tokens"] or MINICODE_CAPPED_DEFAULT_MAX_TOKENS),
        )
        # Transport follows the explicit provider selection. Do not infer
        # it from a hostname; custom Messages gateways use the `custom`
        # branch below.
        anthropic_llm = _apply_model_provider_overrides(
            LLMSettings(
                api_key=api_key,
                provider="anthropic",
                base_url=str(base_url or ""),
                model=model,
                model_instructions=get_provider_model_metadata(anthropic_settings, model)["model_instructions"],
                supports_hosted_web_search=get_provider_model_metadata(anthropic_settings, model)["supports_hosted_web_search"],
                input_modalities=get_provider_model_metadata(anthropic_settings, model)["input_modalities"],
                parallel_tool_calls=get_provider_model_metadata(anthropic_settings, model)["parallel_tool_calls"],
                small_fast_model=str(
                    anthropic_settings["small_fast_model"] or ""
                ),
                max_tokens=max_tokens,
                wire_api="anthropic",
                proxy_mode=str(anthropic_settings.get("proxy_mode") or "inherit"),
                context_window=int(anthropic_settings.get("context_window") or 0),
                context_window_source=anthropic_settings["context_window_source"],
                context_window_verified=anthropic_settings["context_window_verified"],
                max_context_window=anthropic_settings["max_context_window"],
                max_context_window_source=anthropic_settings["max_context_window_source"],
                max_context_window_verified=anthropic_settings["max_context_window_verified"],
                default_headers=tuple(anthropic_settings.get("default_headers") or ()),
                auth_header=bool(anthropic_settings.get("auth_header")),
            ),
            "anthropic",
            settings_snapshot,
            resolve_credentials=True,
        )
        return build_wire_adapter(
            anthropic_llm,
            thinking_budget=int(anthropic_settings["thinking_budget"]) or None,
            cache_editing_beta_header=os.getenv(
                "MINICODE_ANTHROPIC_CACHE_EDITING_BETA_HEADER", ""
            ),
            provider_id="anthropic",
            network_policy=network_policy,
        )

    if normalized in ("openai", "custom"):
        from backend.config_helpers import _apply_model_provider_overrides

        if normalized == "custom":
            custom = get_custom_settings(settings_snapshot)
            from backend.llm.capabilities import is_gpt_image_model

            selected_model = str(model_override or custom.get("model") or "").strip()
            if not selected_model:
                raise ValueError("Selected provider 'custom' requires an explicit model selection")
            custom_llm = _apply_model_provider_overrides(
                _openai_compatible_settings(
                    custom,
                    provider="custom",
                    model_override=model_override,
                ),
                "custom",
                settings_snapshot,
                resolve_credentials=True,
            )
            if custom_llm.wire_api == "anthropic" and not is_gpt_image_model(selected_model):
                return build_wire_adapter(
                    custom_llm,
                    thinking_budget=int(custom["thinking_budget"]) or None,
                    cache_editing_beta_header=os.getenv(
                        "MINICODE_ANTHROPIC_CACHE_EDITING_BETA_HEADER", ""
                    ),
                    provider_id="custom",
                    network_policy=network_policy,
                )
            openai_settings = custom_llm
        else:
            openai_section = get_openai_settings(settings_snapshot)
            if not str(model_override or openai_section.get("model") or "").strip():
                raise ValueError("Selected provider 'openai' requires an explicit model selection")
            openai_settings = _apply_model_provider_overrides(
                _openai_compatible_settings(
                    openai_section,
                    provider="openai",
                    model_override=model_override,
                ),
                "openai",
                settings_snapshot,
                resolve_credentials=True,
            )
        return build_wire_adapter(openai_settings, network_policy=network_policy)

    profile = get_provider_profile_settings(normalized, settings_snapshot)
    if profile is not None:
        base_provider = str(profile.get("provider") or "custom").strip().lower()
        selected_model = str(model_override or profile.get("model") or "").strip()
        if not selected_model:
            raise ValueError(f"Selected provider '{normalized}' requires an explicit model selection")
        from backend.llm.capabilities import is_gpt_image_model

        if (base_provider == "anthropic" or profile.get("wire_api") == "anthropic") and not is_gpt_image_model(selected_model):
            return build_wire_adapter(
                _openai_compatible_settings(
                    profile,
                    provider=normalized,
                    model_override=model_override,
                ),
                thinking_budget=int(profile.get("thinking_budget") or 0) or None,
                cache_editing_beta_header=os.getenv(
                    "MINICODE_ANTHROPIC_CACHE_EDITING_BETA_HEADER", ""
                ),
                provider_id=normalized,
                network_policy=network_policy,
            )
        return build_wire_adapter(
            _openai_compatible_settings(
                profile,
                provider=normalized,
                model_override=model_override,
            ),
            network_policy=network_policy,
        )

    from backend.llm.oss_providers import (
        DEFAULT_OSS_MODEL,
        OSS_PROVIDER_IDS,
        get_configured_model_provider_settings,
        validate_required_env_key,
    )

    configured_provider = get_configured_model_provider_settings(
        requested_provider,
        settings_snapshot,
        resolve_credentials=True,
    )
    if configured_provider is not None:
        provider_id_label = configured_provider["provider_id"]
        validate_required_env_key(
            provider_id_label,
            env_key=str(configured_provider.get("env_key") or ""),
            env_key_instructions=str(configured_provider.get("env_key_instructions") or ""),
            api_key=str(configured_provider.get("api_key") or ""),
            command_auth=configured_provider.get("command_auth"),
            aws=configured_provider.get("aws"),
        )
        selected_model = str(model_override or configured_provider.get("model") or "").strip()
        if not selected_model and provider_id_label.lower() in OSS_PROVIDER_IDS:
            selected_model = DEFAULT_OSS_MODEL
        if not selected_model:
            raise ValueError(
                f"Selected provider '{provider_id_label}' requires an explicit model selection"
            )
        from backend.llm.capabilities import is_gpt_image_model

        wire = str(configured_provider.get("wire_api") or "responses").strip().lower()
        effective_model_override = selected_model
        if wire == "anthropic" and not is_gpt_image_model(selected_model):
            return build_wire_adapter(
                _openai_compatible_settings(
                    configured_provider,
                    provider=provider_id_label,
                    model_override=effective_model_override,
                ),
                thinking_budget=int(configured_provider.get("thinking_budget") or 0) or None,
                cache_editing_beta_header=os.getenv(
                    "MINICODE_ANTHROPIC_CACHE_EDITING_BETA_HEADER", ""
                ),
                provider_id=provider_id_label,
                network_policy=network_policy,
            )
        return build_wire_adapter(
            _openai_compatible_settings(
                configured_provider,
                provider=provider_id_label,
                model_override=effective_model_override,
            ),
            network_policy=network_policy,
        )

    raise ValueError(f"Unknown LLM provider '{requested_provider}'")


def _build_registered_provider_adapter(spec: "ProviderAdapterSpec", *, network_policy=None) -> LLMAdapter:
    """Map a registered provider contract onto MiniCode transport adapters."""

    if spec.aws is not None and spec.api != "openai-responses":
        raise ValueError("Amazon Bedrock requires the Responses HTTP transport")
    if spec.api == "anthropic-messages":
        from backend.llm.anthropic_adapter import AnthropicAdapter

        return AnthropicAdapter(
            api_key=spec.api_key,
            model=spec.model_id,
            model_instructions=spec.model_instructions,
            tool_mode=spec.tool_mode,
            small_fast_model=spec.small_fast_model or spec.model_id,
            base_url=spec.base_url or None,
            max_tokens=max(
                1,
                spec.max_tokens or MINICODE_CAPPED_DEFAULT_MAX_TOKENS,
            ),
            context_window=spec.context_window,
            context_window_source=spec.context_window_source,
            context_window_verified=spec.context_window_verified,
            max_context_window=spec.max_context_window,
            max_context_window_source=spec.max_context_window_source,
            max_context_window_verified=spec.max_context_window_verified,
            thinking_budget=spec.thinking_budget,
            reasoning_effort=spec.reasoning_effort,
            reasoning_effort_levels=tuple(spec.reasoning_effort_levels),
            use_auth_token=bool(spec.auth_header),
            cache_editing_beta_header="",
            default_headers=spec.headers,
            provider_id=spec.provider_id,
            supports_hosted_web_search=spec.supports_hosted_web_search,
            input_modalities=spec.model.input if spec.model is not None else (),
            parallel_tool_calls=spec.parallel_tool_calls,
            proxy_mode=spec.proxy_mode,
            query_params=tuple(spec.query_params),
            command_auth=spec.command_auth,
            stream_idle_timeout_ms=spec.stream_idle_timeout_ms,
            request_max_retries=spec.request_max_retries,
            stream_max_retries=spec.stream_max_retries,
            **({"network_policy": network_policy} if network_policy is not None and network_policy.managed else {}),
        )

    if spec.api in {"openai-responses", "openai-completions"}:
        settings = LLMSettings(
            api_key=spec.api_key,
            aws=spec.aws,
            command_auth=spec.command_auth,
            gateway_oauth=deepcopy(spec.gateway_oauth),
            provider=spec.provider_id,
            provider_name=spec.provider_name,
            base_url=spec.base_url,
            model=spec.model_id,
            small_fast_model=spec.small_fast_model or spec.model_id,
            reasoning_effort=spec.reasoning_effort,
            responses_reasoning_summary=spec.responses_reasoning_summary,
            # Zero is MiniCode's persisted Auto/Unset sentinel for OpenAI
            # transports. Preserve it through the factory so Responses can
            # omit max_output_tokens and Chat can omit both output-cap fields
            # instead of accidentally issuing a one-token request.
            max_tokens=spec.max_tokens,
            wire_api=(
                "responses" if spec.api == "openai-responses" else "chat"
            ),
            proxy_mode=spec.proxy_mode,
            prompt_cache_retention=spec.prompt_cache_retention,
            reasoning_effort_levels=tuple(spec.reasoning_effort_levels),
            context_window=spec.context_window,
            context_window_source=spec.context_window_source,
            context_window_verified=spec.context_window_verified,
            max_context_window=spec.max_context_window,
            max_context_window_source=spec.max_context_window_source,
            max_context_window_verified=spec.max_context_window_verified,
            max_output_tokens=spec.max_output_tokens,
            max_output_tokens_source=spec.max_output_tokens_source,
            max_output_tokens_verified=spec.max_output_tokens_verified,
            default_reasoning_effort=spec.default_reasoning_effort,
            default_reasoning_summary=spec.default_reasoning_summary,
            supports_custom_tools=spec.supports_custom_tools,
            supports_hosted_web_search=spec.supports_hosted_web_search,
            supports_search_tool=spec.supports_search_tool,
            responses_websocket=spec.responses_websocket,
            native_compaction=spec.native_compaction,
            comp_hash=spec.comp_hash,
            model_instructions=spec.model_instructions,
            parallel_tool_calls=spec.parallel_tool_calls,
            supports_experimental_context=spec.model.supports_experimental_context if spec.model is not None else False,
            model_messages=spec.model.model_messages if spec.model is not None else None,
            truncation_policy=spec.model.truncation_policy if spec.model is not None else None,
            supports_image_detail_original=spec.model.supports_image_detail_original if spec.model is not None else False,
            input_modalities=spec.model.input if spec.model is not None else (),
            tool_mode=spec.tool_mode,
            default_headers=tuple(
                (str(key), str(value)) for key, value in spec.headers.items()
            ),
            auth_header=bool(spec.auth_header),
            query_params=tuple(spec.query_params),
            env_http_headers=tuple(spec.env_http_headers),
            request_max_retries=spec.request_max_retries,
            stream_max_retries=spec.stream_max_retries,
            stream_idle_timeout_ms=spec.stream_idle_timeout_ms,
            websocket_connect_timeout_ms=spec.websocket_connect_timeout_ms,
            supports_standalone_web_search=spec.supports_standalone_web_search,
            env_key=spec.env_key,
            env_key_instructions=spec.env_key_instructions,
        )
        return OpenAIAdapter(settings=settings, **({"request_auth": spec.request_auth} if spec.request_auth is not None else {}),
            **({"network_policy": network_policy} if network_policy is not None and network_policy.managed else {}))

    # ModelRuntime validates this before publication. Keep the construction
    # boundary fail-closed if a future runtime accidentally passes a new API.
    raise RuntimeError(f"Unsupported registered provider API: {spec.api}")


def _bind_config_model_request_policy(adapter: LLMAdapter, config: "AppConfig", model: str) -> LLMAdapter:
    if isinstance(adapter, OpenAIAdapter):
        adapter.configure_content_item_kinds(config.feature_flags.enabled("content_item_kinds"))
    effective = config.config_layer_stack.effective_config() if config.config_layer_stack is not None else {}
    if isinstance(adapter, OpenAIAdapter):
        settings = adapter._settings
        # ModelRuntime rebuilds settings from its provider registration. The
        # configured Responses extras belong to this session, not the provider.
        configured = tuple(config.responses_api_metadata.items()) or config.llm.responses_api_metadata
        if configured != settings.responses_api_metadata:
            adapter._settings = replace(settings, responses_api_metadata=configured)
        from backend.llm.oss_providers import (
            extract_model_provider_overrides,
            resolve_provider_headers,
        )

        mp_overrides = extract_model_provider_overrides(settings.provider, effective)
        if mp_overrides:
            if "http_headers" in mp_overrides or "env_http_headers" in mp_overrides:
                merged_headers = resolve_provider_headers(
                    mp_overrides.get("http_headers"),
                    mp_overrides.get("env_http_headers"),
                    base_headers=tuple(adapter._default_headers.items()),
                )
                adapter._default_headers = {k: v for k, v in merged_headers}
            if "query_params" in mp_overrides and not adapter._query_params:
                adapter._query_params = tuple(mp_overrides["query_params"])
            if "stream_idle_timeout_ms" in mp_overrides and settings.stream_idle_timeout_ms is None:
                adapter._stream_idle_timeout_seconds = max(
                    0.001, float(mp_overrides["stream_idle_timeout_ms"]) / 1000.0
                )
            if "websocket_connect_timeout_ms" in mp_overrides and settings.websocket_connect_timeout_ms is None:
                adapter._websocket_connect_timeout_seconds = max(
                    0.001, float(mp_overrides["websocket_connect_timeout_ms"]) / 1000.0
                )
            if "request_max_retries" in mp_overrides and adapter._request_max_retries is None:
                adapter._request_max_retries = mp_overrides["request_max_retries"]
            if "stream_max_retries" in mp_overrides and adapter._stream_max_retries is None:
                adapter._stream_max_retries = mp_overrides["stream_max_retries"]
                adapter._compaction_stream_max_retries = adapter._stream_max_retries
        provider = effective.get("model_providers", {}).get(settings.provider, {})
        support = provider.get("capabilities", {}).get("remote_compaction")
        if support is None and settings.wire_api == "responses" and (
                settings.native_compaction is None or settings.provider == "gcp" or settings.aws is not None):
            azure = settings.provider.lower() == "azure" or any(marker in settings.base_url.lower()
                for marker in ("openai.azure.", "cognitiveservices.azure.", "aoai.azure.", "azure-api.", "azurefd.", "windows.net/openai"))
            if settings.is_openai_provider() or settings.provider == "gcp" or settings.aws is not None or azure:
                support = "v2"
        if support is not None:
            raw_stream_retries = provider.get("stream_max_retries")
            stream_retries = (
                int(raw_stream_retries)
                if isinstance(raw_stream_retries, int) and not isinstance(raw_stream_retries, bool)
                else None
            )
            adapter.configure_remote_compaction(
                support,
                charge_images=config.feature_flags.enabled("compaction_image_budget"),
                retain_client_developer_messages=bool(
                    getattr(config, "retain_client_developer_messages", False)
                ),
                retain_client_tool_outputs=config.feature_flags.enabled(
                    "retain_client_tool_outputs",
                    True,
                ),
                stream_max_retries=stream_retries,
            )
        if callable(getattr(adapter, "configure_interrupt_on_cancel", None)):
            adapter.configure_interrupt_on_cancel(
                config.feature_flags.enabled("interrupt_on_cancel", False)
            )
    else:
        from backend.llm.anthropic_adapter import AnthropicAdapter

        if isinstance(adapter, AnthropicAdapter):
            from backend.llm.oss_providers import (
                extract_model_provider_overrides,
                resolve_provider_headers,
            )

            mp_overrides = extract_model_provider_overrides(adapter._provider_id, effective)
            if mp_overrides:
                if "http_headers" in mp_overrides or "env_http_headers" in mp_overrides:
                    merged_headers = resolve_provider_headers(
                        mp_overrides.get("http_headers"),
                        mp_overrides.get("env_http_headers"),
                        base_headers=tuple(adapter._default_headers.items()),
                    )
                    adapter._default_headers = {k: v for k, v in merged_headers}
                if "query_params" in mp_overrides and not adapter._query_params:
                    adapter._query_params = tuple(mp_overrides["query_params"])
                if "stream_idle_timeout_ms" in mp_overrides and adapter._stream_idle_timeout_seconds is None:
                    adapter._stream_idle_timeout_seconds = max(
                        0.001, float(mp_overrides["stream_idle_timeout_ms"]) / 1000.0
                    )
                if "request_max_retries" in mp_overrides and adapter._request_max_retries is None:
                    adapter._request_max_retries = mp_overrides["request_max_retries"]
                if "stream_max_retries" in mp_overrides and adapter._stream_max_retries is None:
                    adapter._stream_max_retries = mp_overrides["stream_max_retries"]
                if "command_auth" in mp_overrides and adapter._command_auth is None:
                    adapter._command_auth = dict(mp_overrides["command_auth"])
    definition = adapter.provider_adapter_spec.model if adapter.provider_adapter_spec is not None else None
    policy = config.model_request_policy or resolve_model_request_policy(config, model=model, definition=definition,
        root_service_tier=effective.get("service_tier"))
    adapter.apply_model_request_policy(policy)
    return adapter


def create_session_llm(
    config: "AppConfig",
    model_override: str | None = None,
    *,
    provider_override: str | None = None,
    model_runtime: "ModelRuntime | None" = None,
    captured_adapter_spec: "ProviderAdapterSpec | None" = None,
    captured_model_costs: Mapping | None = None,
    captured_adapter_owner: Callable[[LLMAdapter], None] | None = None,
) -> LLMAdapter:
    """Create the one explicitly selected provider transport for this session."""
    requested_provider = str(provider_override or config.llm.provider).strip()
    if captured_adapter_spec is not None:
        adapter = build_provider_adapter(
            requested_provider,
            model_override=str(model_override or config.llm.model),
            model_runtime=model_runtime,
            captured_adapter_spec=captured_adapter_spec,
            captured_model_costs=captured_model_costs,
            captured_adapter_owner=captured_adapter_owner,
            **({"network_policy": config.application_network_policy} if config.application_network_policy.managed else {}),
        )
        return _bind_config_model_request_policy(adapter, config, str(model_override or config.llm.model))
    primary_provider = (
        requested_provider
        if model_runtime is not None
        else requested_provider.lower()
    )
    settings_snapshot = (
        config.config_layer_stack.effective_config()
        if config.config_layer_stack is not None else None
    )
    snapshot_profile = (
        get_provider_profile_settings(
            primary_provider,
            settings_snapshot,
            resolve_credentials=False,
        )
        if isinstance(settings_snapshot, dict)
        else None
    )
    if (
        model_runtime is None
        and primary_provider.lower() == str(config.llm.provider or "").lower()
        and (
            snapshot_profile is None
            or not isinstance(settings_snapshot, dict)
            or get_active_provider_id(settings_snapshot).lower() == primary_provider.lower()
        )
    ):
        selected_model = str(model_override or config.llm.model).strip()
        if not selected_model:
            raise ValueError(f"Selected provider '{primary_provider}' requires an explicit model selection")
        if selected_model == config.llm.model or config.config_layer_stack is None:
            model_settings = (
                config.llm if selected_model == config.llm.model
                else replace(config.llm, model=selected_model, supports_custom_tools=False, responses_websocket=False, native_compaction=None, comp_hash=None, model_instructions="", input_modalities=(), model_messages=None, supports_experimental_context=False, truncation_policy=None, supports_image_detail_original=False)
            )
            adapter = build_wire_adapter(
                model_settings,
                **({"network_policy": config.application_network_policy} if config.application_network_policy.managed else {}),
                cache_editing_beta_header=os.getenv("MINICODE_ANTHROPIC_CACHE_EDITING_BETA_HEADER", ""),
            )
            return _bind_config_model_request_policy(adapter, config, selected_model)
    from backend.llm.oss_providers import OSS_PROVIDER_IDS, lookup_configured_model_provider_entry

    has_snapshot_provider = (
        primary_provider.lower() in OSS_PROVIDER_IDS
        or (
            isinstance(settings_snapshot, dict)
            and (
                primary_provider in settings_snapshot.get("llm", {})
                or snapshot_profile is not None
                or lookup_configured_model_provider_entry(requested_provider, settings_snapshot) is not None
            )
        )
    )
    if model_runtime is None and (
        (settings_snapshot is None and primary_provider.lower() not in OSS_PROVIDER_IDS)
        or not has_snapshot_provider
    ):
        raise ValueError(f"Provider '{primary_provider}' is not configured in this session")
    adapter = build_provider_adapter(
        requested_provider if model_runtime is not None else primary_provider,
        model_override=model_override,
        model_runtime=model_runtime,
        settings_snapshot=settings_snapshot,
        **({"network_policy": config.application_network_policy} if config.application_network_policy.managed else {}),
    )
    return _bind_config_model_request_policy(adapter, config, str(model_override or config.llm.model))
