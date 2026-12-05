from __future__ import annotations

import logging
from collections.abc import Mapping
from typing import Any, Awaitable, Callable

from backend.async_cleanup import to_thread_cancel_safe

from backend.config import (
    get_anthropic_settings,
    get_custom_settings,
    get_openai_settings,
    get_provider_model_metadata,
    get_provider_profile_settings,
    normalize_custom_wire_api,
    resolve_provider_api_key_for_base_url,
)
from backend.config_helpers import (
    SettingsError,
    _get_llm_section,
    _load_settings_json,
    _profile_api_key,
    validate_provider_base_url,
)
from backend.llm.provider_contracts import normalize_model_limit
from backend.llm.reasoning_effort import normalize_reasoning_effort, reasoning_effort_levels
from backend.llm.proxy_policy import normalize_provider_proxy_mode
from backend.application_network import ApplicationNetworkDenied

from backend.services.llm_provider_helpers import (
    _fetch_anthropic_models,
    _fetch_openai_compatible_models,
    _http_error_message,
    _http_error_status,
    _is_network_error,
    _manual_models_from_payload,
    _merge_models,
    _normalize_provider_value,
    _select_refreshed_model,
    _status_hint_for_provider,
)

logger = logging.getLogger(__name__)

FetchModels = Callable[..., Awaitable[list[str]]]


async def _call_provider_helper(
    callback: Callable[..., Awaitable[Any]],
    *args: Any,
    proxy_mode: str,
    headers: Mapping[str, str],
    auth_header: bool,
) -> Any:
    return await callback(
        *args,
        proxy_mode=proxy_mode,
        headers=headers,
        auth_header=auth_header,
    )


def _request_proxy_mode(incoming: Any, current: dict[str, Any]) -> str:
    """Resolve an explicitly submitted mode without erasing saved profiles.

    Pydantic fills omitted nested fields with their schema defaults. Older
    clients therefore appear to submit ``inherit`` even when the saved profile
    is ``direct`` unless we inspect the field-set metadata first. Plain test
    doubles and embedders without Pydantic metadata retain the established
    attribute-or-current behavior.
    """

    fields_set = getattr(incoming, "model_fields_set", None)
    if fields_set is None:
        fields_set = getattr(incoming, "__fields_set__", None)
    if fields_set is not None:
        raw_mode = (
            getattr(incoming, "proxy_mode", None)
            if "proxy_mode" in fields_set
            else current.get("proxy_mode")
        )
    else:
        raw_mode = getattr(incoming, "proxy_mode", None) or current.get("proxy_mode")
    return normalize_provider_proxy_mode(raw_mode)




def _connection_failure_retryable(failure_kind: str) -> bool:
    return failure_kind in {"rate_limited", "provider_unavailable", "network_error"}




def _request_field_was_set(incoming: Any, name: str) -> bool:
    """Return whether a request explicitly supplied one field.

    Pydantic payload objects expose every default as an attribute, so checking
    ``hasattr`` alone would make an older client silently reset saved image
    settings to the schema defaults.  SimpleNamespace-based tests do not have
    a fields-set marker and naturally fall back to attribute presence.
    """

    fields_set = getattr(incoming, "model_fields_set", None)
    if fields_set is None:
        fields_set = getattr(incoming, "__fields_set__", None)
    if fields_set is not None:
        return name in fields_set
    return hasattr(incoming, name)


def _request_text_value(
    incoming: Any,
    current: dict[str, Any],
    name: str,
    *,
    default: str = "",
    blank_is_value: bool = False,
) -> str:
    if _request_field_was_set(incoming, name):
        value = str(getattr(incoming, name, "") or "").strip()
        if value or blank_is_value:
            return value
    return str(current.get(name, default) or default).strip()


def _request_headers(incoming: Any, current: dict[str, Any]) -> dict[str, str]:
    request_supplied = _request_field_was_set(incoming, "headers")
    raw = getattr(incoming, "headers") if request_supplied else current.get("default_headers", {})
    if raw is None:
        return {}
    if request_supplied and not isinstance(raw, Mapping):
        raise ValueError("Provider headers must be an object")
    if not request_supplied:
        if isinstance(raw, Mapping):
            return {str(name): str(value) for name, value in raw.items()}
        if isinstance(raw, tuple):
            return {str(name): str(value) for name, value in raw}
        raise ValueError("Saved provider headers must be an object or header pairs")
    return {str(name): str(value) for name, value in raw.items()}


def _request_auth_header(incoming: Any, current: dict[str, Any]) -> bool:
    return bool(
        getattr(incoming, "auth_header")
        if _request_field_was_set(incoming, "auth_header")
        else current.get("auth_header", False)
    )






def _model_discovery_failure(
    provider_id: str,
    *,
    exc: Exception | None = None,
    missing_fields: list[str] | None = None,
    empty: bool = False,
    has_api_key: bool = True,
) -> dict[str, Any]:
    """Build one redacted, retry-aware model-discovery result contract."""

    missing = [field for field in (missing_fields or []) if field]
    if missing:
        return {
            "status_code": None,
            "failure_kind": "configuration_error",
            "retryable": False,
            "message": f"Missing provider configuration: {', '.join(missing)}.",
            "hint": "Complete the listed provider configuration before discovering models.",
        }
    if empty:
        return {
            "status_code": None,
            "failure_kind": "model_list_empty",
            "retryable": True,
            "message": "The provider model-list endpoint returned no models.",
            "hint": "Keep the manually configured model or retry model discovery later.",
        }

    status_code = _http_error_status(exc) if exc is not None else None
    if isinstance(exc, ApplicationNetworkDenied):
        return {"status_code": None, "failure_kind": "application_network_policy", "retryable": False,
            "message": _http_error_message(exc), "hint": "The managed application network policy must permit this operation."}
    if status_code in {401, 403}:
        failure_kind = "authentication_failed"
    elif status_code == 404:
        failure_kind = "models_endpoint_not_found"
    elif status_code == 429:
        failure_kind = "rate_limited"
    elif status_code is not None and status_code >= 500:
        failure_kind = "provider_unavailable"
    elif status_code is None and exc is not None and _is_network_error(exc):
        failure_kind = "network_error"
    else:
        failure_kind = "model_discovery_failed"
    hint = _status_hint_for_provider(provider_id, status_code, has_api_key)
    if failure_kind == "models_endpoint_not_found":
        hint = "The provider does not expose a compatible /models endpoint. Keep the manual model or correct the Base URL."
    elif failure_kind == "network_error":
        hint = "The provider could not be reached. Check the Base URL, proxy, DNS, and network, then retry."
    return {
        "status_code": status_code,
        "failure_kind": failure_kind,
        "retryable": _connection_failure_retryable(failure_kind),
        "message": _http_error_message(exc) if exc is not None else "Model discovery failed.",
        "hint": hint,
    }


def _selected_model_capability_payload(
    section: dict[str, Any],
    *,
    selected_model: str,
    model_metadata: dict[str, dict[str, Any]],
    wire_api: str,
    live_refresh: bool,
) -> dict[str, Any]:
    projected_section = dict(section)
    projected_section["model"] = selected_model
    projected_section["model_metadata"] = model_metadata
    if live_refresh:
        # The live catalog is authoritative even when it declares no
        # reasoning levels. Do not fall back to a stale compatibility field.
        projected_section["reasoning_effort_levels"] = []
    resolved = get_provider_model_metadata(projected_section, selected_model)
    levels = list(
        reasoning_effort_levels(
            selected_model,
            wire_api,
            resolved["reasoning_effort_levels"],
        )
    )
    configured = str(section.get("reasoning_effort") or "").strip().lower()
    effort_supported = bool(levels)
    effective = (
        normalize_reasoning_effort(
            selected_model,
            wire_api,
            configured,
            levels,
            resolved["default_reasoning_effort"],
        )
        if effort_supported
        else ""
    )
    return {
        "model_metadata": model_metadata,
        "reasoning_effort_levels": levels,
        "configured_reasoning_effort": configured,
        "effective_reasoning_effort": effective,
        "reasoning_effort_supported": effort_supported,
        "context_window": resolved["context_window"],
        "context_window_source": resolved["context_window_source"],
        "context_window_verified": resolved["context_window_verified"],
        "max_context_window": resolved["max_context_window"],
        "max_context_window_source": resolved["max_context_window_source"],
        "max_context_window_verified": resolved["max_context_window_verified"],
        "max_output_tokens": resolved["max_output_tokens"],
        "max_output_tokens_source": resolved["max_output_tokens_source"],
        "max_output_tokens_verified": resolved["max_output_tokens_verified"],
        "default_reasoning_effort": resolved["default_reasoning_effort"],
        "default_reasoning_summary": resolved["default_reasoning_summary"],
    }


def _invalid_base_url_discovery_failure(message: str) -> dict[str, Any]:
    return {
        "status_code": None,
        "failure_kind": "configuration_error",
        "retryable": False,
        "message": message,
        "hint": "Enter a valid http:// or https:// Base URL before discovering models.",
    }


_BEHAVIOR_METADATA_KEYS = frozenset({
    "supports_custom_tools",
    "supports_hosted_web_search",
    "model_instructions",
    "responses_websocket",
    "native_compaction",
    "tool_mode",
})


def _retain_model_behavior(
    discovered: dict[str, dict[str, Any]], *, current: dict[str, Any], incoming: Any,
    base_url: str, wire_api: str, models: list[str],
) -> dict[str, dict[str, Any]]:
    """Keep explicit model behavior and manual context limits on the same provider draft."""
    if _request_field_was_set(incoming, "model_metadata"):
        configured = incoming.model_metadata
    elif (base_url.rstrip("/") == str(current.get("base_url") or "").rstrip("/")
          and wire_api == str(current.get("wire_api") or wire_api)):
        configured = current.get("model_metadata", {})
    else:
        configured = {}
    merged = {name: dict(value) for name, value in discovered.items()}
    for name in models:
        entry = configured.get(name, {})
        if not isinstance(entry, Mapping):
            continue
        behavior = {key: value for key, value in entry.items() if key in _BEHAVIOR_METADATA_KEYS}
        merged_entry = dict(merged.get(name, {}))
        if behavior:
            merged_entry.update(behavior)
        if entry.get("context_window_manual") is True:
            manual_ctx = normalize_model_limit(entry.get("context_window"))
            if manual_ctx > 0:
                discovered_ctx = normalize_model_limit(merged_entry.get("context_window"))
                merged_entry["context_window"] = manual_ctx
                merged_entry["context_window_manual"] = True
                if discovered_ctx > 0 and discovered_ctx != manual_ctx:
                    merged_entry["discovered_context_window"] = discovered_ctx
        if merged_entry:
            merged[name] = merged_entry
    return merged


async def refresh_llm_models(
    request: Any,
    *,
    fetch_anthropic_models: FetchModels = _fetch_anthropic_models,
    fetch_openai_models: FetchModels = _fetch_openai_compatible_models,
) -> dict[str, Any]:
    """Discover candidates for a provider draft without changing saved settings."""
    provider = _normalize_provider_value(request.provider)

    if provider == "gcp":
        from pathlib import Path
        from backend.config_helpers import _load_effective_settings_json
        from backend.llm.gcp import GCP_MODELS, GcpAuth, discover_gcp, provider_config, vertex_base_url

        effective_settings = await to_thread_cancel_safe(_load_effective_settings_json)
        current = provider_config(effective_settings)
        incoming = getattr(request, "gcp", None)
        merged: dict[str, Any] = dict(current)
        if incoming is not None:
            for field in ("project_id", "location", "base_url", "model", "auth_mode", "credentials_path", "proxy_mode", "reasoning_effort"):
                if _request_field_was_set(incoming, field):
                    val = str(getattr(incoming, field, "") or "").strip()
                    if val:
                        merged[field] = val
                    else:
                        merged.pop(field, None)
        proxy_mode = str(merged.get("proxy_mode") or "inherit")
        headers = _request_headers(incoming, {"default_headers": tuple(dict(current.get("headers") or {}).items())}) if incoming is not None else dict(current.get("headers") or {})
        current_model = str(merged.get("model") or "").strip()
        manual_models = _manual_models_from_payload(incoming) if incoming is not None else []
        fallback_models = manual_models or list(GCP_MODELS)
        discovery_failure: dict[str, Any] = {}
        base_url = ""
        try:
            base_url = vertex_base_url(merged)
        except ValueError as exc:
            discovery_failure = _invalid_base_url_discovery_failure(str(exc))

        models: list[str] = []
        source = "manual"
        source_message = ""
        if not discovery_failure:
            discovered = await to_thread_cancel_safe(
                discover_gcp,
                credentials_path=str(merged.get("credentials_path") or "") or None,
            )
            if not discovered["adc_configured"] and not discovered["gcloud_available"]:
                discovery_failure = {
                    "failure_kind": "auth_missing",
                    "status_code": None,
                    "message": "Google Cloud ADC / gcloud CLI is not available; using bundled Vertex AI model list.",
                }
            else:
                token = ""
                try:
                    auth_result = await GcpAuth(merged, cwd=Path.cwd()).resolve({"force": False})
                    token = str((auth_result.get("auth") or {}).get("api_key") or "").strip()
                    if token:
                        models = await fetch_openai_models(
                            base_url,
                            token,
                            proxy_mode,
                            headers=headers,
                            auth_header=False,
                        )
                    if not models:
                        discovery_failure = _model_discovery_failure("gcp", empty=True, has_api_key=bool(token))
                except Exception as exc:
                    discovery_failure = _model_discovery_failure("gcp", exc=exc, has_api_key=bool(token))
        if models:
            source = "live"
            source_message = "Fetched available models from Google Cloud Vertex AI endpoint."
        else:
            models = fallback_models
            source_message = discovery_failure.get(
                "message",
                "Vertex AI live model discovery unavailable; using bundled Vertex AI model list.",
            )
        selected_model = _select_refreshed_model("gcp", models, current_model)
        final_models = _merge_models(models, selected_model)
        return {
            "provider": "gcp",
            "provider_id": "gcp",
            "models": final_models,
            "selected_model": selected_model,
            "proxy_mode": proxy_mode,
            "source": source,
            "source_message": source_message,
            **discovery_failure,
            **_selected_model_capability_payload(
                current,
                selected_model=selected_model,
                model_metadata={},
                wire_api="responses",
                live_refresh=source == "live",
            ),
        }

    if provider in {"ollama", "lmstudio"}:
        from backend.config_helpers import _load_effective_settings_json
        from backend.llm.oss_providers import (
            DEFAULT_OSS_MODEL,
            LMStudioClient,
            OLLAMA_OSS_PROVIDER_ID,
            OllamaClient,
            get_configured_model_provider_settings,
            normalize_model_provider_wire_api,
            resolve_oss_base_url,
        )

        effective_settings = await to_thread_cancel_safe(_load_effective_settings_json)
        current = (
            await to_thread_cancel_safe(
                get_configured_model_provider_settings,
                provider,
                effective_settings,
                resolve_credentials=True,
            )
            or {}
        )
        incoming = getattr(request, provider, None)
        proxy_mode = _request_proxy_mode(incoming, current) if incoming is not None else str(current.get("proxy_mode") or "inherit")
        headers = _request_headers(incoming, current) if incoming is not None else dict(current.get("default_headers") or ())
        raw_base_url = (
            _request_text_value(incoming, current, "base_url", blank_is_value=True)
            if incoming is not None
            else str(current.get("base_url") or "")
        )
        base_url = raw_base_url or resolve_oss_base_url(provider)
        discovery_failure: dict[str, Any] = {}
        raw_validation_mode = str(getattr(request, "validation_mode", None) or "").strip().lower()
        validation_mode = raw_validation_mode if raw_validation_mode in {"create", "edit"} else "edit"
        try:
            validate_provider_base_url(base_url, field_name="Base URL", mode=validation_mode)
        except SettingsError as exc:
            discovery_failure = _invalid_base_url_discovery_failure(str(exc))
        api_key = (
            str(getattr(incoming, "api_key", "") or "").strip()
            if incoming is not None and str(getattr(incoming, "api_key", "") or "").strip()
            else str(current.get("api_key") or "")
        )
        command_auth = current.get("command_auth")
        raw_saved_oss = (
            (effective_settings.get("llm") or {}).get(provider)
            if isinstance(effective_settings.get("llm"), Mapping)
            else None
        )
        raw_mp_oss = (
            (effective_settings.get("model_providers") or {}).get(provider)
            if isinstance(effective_settings.get("model_providers"), Mapping)
            else None
        )
        saved_explicit_model = str(
            (raw_mp_oss.get("model") if isinstance(raw_mp_oss, Mapping) else "")
            or (raw_saved_oss.get("model") if isinstance(raw_saved_oss, Mapping) else "")
            or ""
        ).strip()
        current_model = (
            _request_text_value(incoming, {"model": saved_explicit_model}, "model", blank_is_value=True)
            if incoming is not None
            else saved_explicit_model
        )
        wire_api = normalize_model_provider_wire_api(
            getattr(incoming, "wire_api", None) if incoming is not None and _request_field_was_set(incoming, "wire_api") else current.get("wire_api"),
            default="responses",
        )
        manual_models = _manual_models_from_payload(incoming) if incoming is not None else list(current.get("available_models") or [])
        models: list[str] = []
        source = "manual"
        source_message = ""
        if not discovery_failure:
            try:
                effective_proxy = proxy_mode if proxy_mode == "direct" else None
                if provider == OLLAMA_OSS_PROVIDER_ID:
                    async with OllamaClient(
                        base_url,
                        proxy_mode=effective_proxy,
                        headers=headers,
                        api_key=api_key,
                        command_auth=command_auth,
                    ) as ollama_client:
                        await ollama_client.probe_server()
                        await ollama_client.ensure_responses_supported()
                        models = await ollama_client.fetch_models()
                else:
                    async with LMStudioClient(
                        base_url,
                        proxy_mode=effective_proxy,
                        headers=headers,
                        api_key=api_key,
                        command_auth=command_auth,
                    ) as lms_client:
                        await lms_client.check_server()
                        models = await lms_client.fetch_models()
                if not models:
                    discovery_failure = _model_discovery_failure(provider, empty=True, has_api_key=bool(api_key.strip()))
            except Exception as exc:
                discovery_failure = _model_discovery_failure(provider, exc=exc, has_api_key=bool(api_key.strip()))
                logger.info(
                    "%s model discovery failed kind=%s status=%s",
                    provider,
                    discovery_failure["failure_kind"],
                    discovery_failure["status_code"],
                )
        if models:
            source = "live"
            source_message = (
                "Fetched installed models from local Ollama server."
                if provider == OLLAMA_OSS_PROVIDER_ID
                else "Fetched available models from local LM Studio server."
            )
        else:
            models = manual_models or [DEFAULT_OSS_MODEL]
            source_message = discovery_failure.get(
                "message",
                "Local model discovery unavailable; keeping the configured model list.",
            )
        selected_model = _select_refreshed_model(provider, models, current_model)
        final_models = _merge_models(models, selected_model)
        model_metadata = dict(
            getattr(incoming, "model_metadata", None) or {}
            if incoming is not None and _request_field_was_set(incoming, "model_metadata")
            else current.get("model_metadata", {})
        )
        return {
            "provider": provider,
            "provider_id": provider,
            "models": final_models,
            "selected_model": selected_model,
            "proxy_mode": proxy_mode,
            "source": source,
            "source_message": source_message,
            **discovery_failure,
            **_selected_model_capability_payload(
                current,
                selected_model=selected_model,
                model_metadata=model_metadata,
                wire_api=wire_api,
                live_refresh=source == "live",
            ),
        }

    raw_validation_mode = str(getattr(request, "validation_mode", None) or "").strip().lower()
    raw_profile_mode = str(getattr(request, "profile_mode", None) or "").strip().lower()
    raw_profile_id = str(getattr(request, "profile_id", None) or "").strip().lower()
    if not raw_profile_id:
        incoming_for_provider = getattr(request, provider, None)
        raw_profile_id = str(getattr(incoming_for_provider, "profile_id", "") or "").strip().lower()
    raw_llm = _get_llm_section(await to_thread_cancel_safe(_load_settings_json))

    if provider == "anthropic":
        matched_profile = (
            None
            if raw_profile_mode == "create"
            else (await to_thread_cancel_safe(get_provider_profile_settings, raw_profile_id) if raw_profile_id else None)
        )
        if raw_profile_mode == "create":
            current = {}
            raw_saved = {}
        elif matched_profile is not None:
            current = matched_profile
            raw_saved = matched_profile
        else:
            current = await to_thread_cancel_safe(get_anthropic_settings)
            raw_saved = raw_llm.get("anthropic") if isinstance(raw_llm.get("anthropic"), dict) else {}
        validation_mode = (
            raw_validation_mode
            if raw_validation_mode in {"create", "edit"}
            else ("create" if raw_profile_mode == "create" else "edit" if str(raw_saved.get("base_url") or "").strip() else "create")
        )
        proxy_mode = _request_proxy_mode(request.anthropic, current)
        headers = _request_headers(request.anthropic, current)
        auth_header = _request_auth_header(request.anthropic, current)
        base_url = _request_text_value(request.anthropic, current, "base_url", blank_is_value=True)
        discovery_failure: dict[str, Any] = {}
        if base_url:
            try:
                validate_provider_base_url(base_url, field_name="Base URL", mode=validation_mode)
            except SettingsError as exc:
                discovery_failure = _invalid_base_url_discovery_failure(str(exc))
        api_key = request.anthropic.api_key.strip()
        if not api_key and not discovery_failure and raw_profile_mode != "create":
            if raw_profile_id:
                api_key = await to_thread_cancel_safe(
                    _profile_api_key, "anthropic", base_url, profile_id=raw_profile_id
                )
            else:
                api_key = await to_thread_cancel_safe(
                    resolve_provider_api_key_for_base_url, "anthropic", base_url
                )
        current_model = _request_text_value(request.anthropic, current, "model", blank_is_value=True)
        provider_id = "anthropic"
        models: list[str] = []
        discovered_model_metadata: dict[str, dict[str, Any]] = {}
        source = "manual"
        source_message = ""
        manual_models = _manual_models_from_payload(request.anthropic)
        if not discovery_failure and auth_header and not api_key.strip():
            discovery_failure = _model_discovery_failure(
                provider_id,
                missing_fields=["API key required by auth_header=true"],
                has_api_key=False,
            )
        elif not discovery_failure:
            try:
                models = await _call_provider_helper(
                    fetch_anthropic_models,
                    base_url,
                    api_key,
                    proxy_mode=proxy_mode,
                    headers=headers,
                    auth_header=auth_header,
                )
                discovered_model_metadata = dict(
                    getattr(models, "model_metadata", {}) or {}
                )
                if not models:
                    discovery_failure = _model_discovery_failure(
                        provider_id,
                        empty=True,
                        has_api_key=bool(api_key.strip()),
                    )
            except Exception as exc:
                discovery_failure = _model_discovery_failure(
                    provider_id,
                    exc=exc,
                    has_api_key=bool(api_key.strip()),
                )
                logger.info(
                    "Anthropic model discovery failed kind=%s status=%s",
                    discovery_failure["failure_kind"],
                    discovery_failure["status_code"],
                )
        if models:
            source = "live"
            source_message = "Fetched available models from Anthropic /models."
        else:
            models = manual_models
            source_message = discovery_failure.get(
                "message",
                "Live model discovery unavailable; keeping the configured model list.",
            )
        selected_model = _select_refreshed_model(provider_id, models, current_model)
        final_models = _merge_models(models, selected_model)
        model_metadata = (
            discovered_model_metadata
            if source == "live"
            else dict(request.anthropic.model_metadata
                      if _request_field_was_set(request.anthropic, "model_metadata")
                      else current.get("model_metadata", {}))
        )
        if source == "live":
            retained_models = list(dict.fromkeys([*final_models, *manual_models]))
            model_metadata = _retain_model_behavior(
                model_metadata, current=current, incoming=request.anthropic,
                base_url=base_url, wire_api="anthropic", models=retained_models,
            )
        payload = {
            "provider": provider,
            "provider_id": provider_id,
            "models": final_models,
            "selected_model": selected_model,
            "proxy_mode": proxy_mode,
            "source": source,
            "source_message": source_message,
            **discovery_failure,
            **_selected_model_capability_payload(
                {**current, "reasoning_effort": _request_text_value(
                    request.anthropic, current, "reasoning_effort", blank_is_value=True,
                )},
                selected_model=selected_model,
                model_metadata=model_metadata,
                wire_api="anthropic",
                live_refresh=source == "live",
            ),
        }
        return payload

    matched_profile = (
        None
        if raw_profile_mode == "create"
        else (await to_thread_cancel_safe(get_provider_profile_settings, raw_profile_id) if raw_profile_id else None)
    )
    if raw_profile_mode == "create":
        current = {}
        raw_saved = {}
    elif matched_profile is not None:
        current = matched_profile
        raw_saved = matched_profile
    else:
        current = await to_thread_cancel_safe(
            get_custom_settings if provider == "custom" else get_openai_settings
        )
        raw_saved = raw_llm.get(provider) if isinstance(raw_llm.get(provider), dict) else {}
    validation_mode = (
        raw_validation_mode
        if raw_validation_mode in {"create", "edit"}
        else ("create" if raw_profile_mode == "create" else "edit" if str(raw_saved.get("base_url") or "").strip() else "create")
    )
    incoming = request.custom if provider == "custom" else request.openai
    proxy_mode = _request_proxy_mode(incoming, current)
    headers = _request_headers(incoming, current)
    auth_header = _request_auth_header(incoming, current)
    base_url = _request_text_value(incoming, current, "base_url", blank_is_value=True)
    discovery_failure: dict[str, Any] = {}
    if base_url:
        try:
            validate_provider_base_url(base_url, field_name="Base URL", mode=validation_mode)
        except SettingsError as exc:
            discovery_failure = _invalid_base_url_discovery_failure(str(exc))
    api_key = incoming.api_key.strip()
    if not api_key and not discovery_failure and raw_profile_mode != "create":
        if raw_profile_id:
            api_key = await to_thread_cancel_safe(
                _profile_api_key, provider, base_url, profile_id=raw_profile_id
            )
        else:
            api_key = await to_thread_cancel_safe(
                resolve_provider_api_key_for_base_url, provider, base_url
            )
    current_model = _request_text_value(incoming, current, "model", blank_is_value=True)
    raw_wire_api = str(getattr(incoming, "wire_api", "") or current.get("wire_api", "") or "").strip().lower()
    wire_api = normalize_custom_wire_api(base_url, raw_wire_api, str(current.get("wire_api", "chat")))
    custom_anthropic = provider == "custom" and wire_api == "anthropic"
    provider_id = "custom_anthropic" if custom_anthropic else provider
    models: list[str] = []
    discovered_model_metadata: dict[str, dict[str, Any]] = {}
    source = "manual"
    source_message = ""
    manual_models = _manual_models_from_payload(incoming)
    # A wire protocol is not a model-vendor assertion. Custom Messages
    # gateways may expose arbitrary model ids, so never inject/filter Claude
    # models merely because wire_api=anthropic.
    missing_fields = [
        field
        for field, missing in (
            ("base URL", not base_url),
            ("API key required by auth_header=true", auth_header and not api_key),
        )
        if missing
    ]
    if discovery_failure:
        pass
    elif missing_fields:
        discovery_failure = _model_discovery_failure(
            provider_id,
            missing_fields=missing_fields,
        )
    else:
        try:
            if custom_anthropic:
                models = await _call_provider_helper(
                    fetch_anthropic_models,
                    base_url,
                    api_key,
                    proxy_mode=proxy_mode,
                    headers=headers,
                    auth_header=auth_header,
                )
            else:
                models = await _call_provider_helper(
                    fetch_openai_models,
                    base_url,
                    api_key,
                    proxy_mode=proxy_mode,
                    headers=headers,
                    auth_header=auth_header,
                )
            discovered_model_metadata = dict(
                getattr(models, "model_metadata", {}) or {}
            )
            if not models:
                discovery_failure = _model_discovery_failure(
                    provider_id,
                    empty=True,
                    has_api_key=bool(api_key.strip()),
                )
        except Exception as exc:
            discovery_failure = _model_discovery_failure(
                provider_id,
                exc=exc,
                has_api_key=bool(api_key.strip()),
            )
            logger.info(
                "%s model discovery failed kind=%s status=%s",
                provider_id,
                discovery_failure["failure_kind"],
                discovery_failure["status_code"],
            )
    if models:
        source = "live"
        source_message = "Fetched models from the current provider /models endpoint."
    else:
        models = manual_models
        source_message = discovery_failure.get(
            "message",
            "Live model discovery unavailable; keeping the configured model list.",
        )
    selected_model = _select_refreshed_model(provider_id, models, current_model)
    final_models = _merge_models(models, selected_model)
    model_metadata = (
        discovered_model_metadata
        if source == "live"
        else dict(incoming.model_metadata
                  if _request_field_was_set(incoming, "model_metadata")
                  else current.get("model_metadata", {}))
    )
    if source == "live":
        retained_models = list(dict.fromkeys([*final_models, *manual_models]))
        model_metadata = _retain_model_behavior(
            model_metadata, current=current, incoming=incoming,
            base_url=base_url, wire_api=wire_api, models=retained_models,
        )
    payload = {
        "provider": provider,
        "provider_id": provider_id,
        "models": final_models,
        "selected_model": selected_model,
        "proxy_mode": proxy_mode,
        "source": source,
        "source_message": source_message,
        **discovery_failure,
        **_selected_model_capability_payload(
            {**current, "reasoning_effort": _request_text_value(
                incoming, current, "reasoning_effort", blank_is_value=True,
            )},
            selected_model=selected_model,
            model_metadata=model_metadata,
            wire_api="anthropic" if custom_anthropic else wire_api,
            live_refresh=source == "live",
        ),
    }
    return payload
