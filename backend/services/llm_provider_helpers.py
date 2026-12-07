"""Helper functions for LLM model discovery."""

from __future__ import annotations

import json
import logging
from collections.abc import Mapping
from copy import deepcopy
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx
from backend.application_network import application_http_client

from backend.secret_redaction import redact_secrets
from backend.llm.errors import llm_error_status_code as _http_error_status
from backend.llm.provider_contracts import copy_model_info_metadata, normalize_model_limit

logger = logging.getLogger(__name__)
MAX_MODELS_RESPONSE_BYTES = 8 * 1024 * 1024

# ── Normalization / resolution helpers ──


def _normalize_provider_value(value: str) -> str:
    normalized = str(value or "").strip().lower()
    if normalized in {"openai", "anthropic", "custom", "gcp", "ollama", "lmstudio"}:
        return normalized
    raise ValueError(
        f"Unknown LLM provider '{str(value or '').strip() or '<empty>'}'. "
        "Choose one of: openai, anthropic, custom, gcp, ollama, lmstudio."
    )


def _model_id_from_item(item: Any) -> str:
    if isinstance(item, str):
        return item.strip()
    if not isinstance(item, dict):
        return ""
    for key in ("id", "slug", "model", "name", "value"):
        value = item.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _model_created_from_item(item: Any) -> float | None:
    if not isinstance(item, dict):
        return None
    raw_created = item.get("created", item.get("created_at"))
    if isinstance(raw_created, (int, float)):
        return float(raw_created)
    return None


def _candidate_model_items(payload: Any) -> list[Any]:
    if isinstance(payload, list):
        return payload
    if not isinstance(payload, dict):
        return []
    for key in ("data", "models", "available_models"):
        value = payload.get(key)
        if isinstance(value, list):
            return value
    for key in ("result", "response"):
        nested = payload.get(key)
        if isinstance(nested, (dict, list)):
            items = _candidate_model_items(nested)
            if items:
                return items
    return []


def _extract_model_ids(payload: Any) -> list[str]:
    raw_items = _candidate_model_items(payload)
    model_items: list[tuple[str, float | None, int]] = []
    for index, item in enumerate(raw_items):
        model_id = _model_id_from_item(item)
        created_at = _model_created_from_item(item)
        if model_id:
            model_items.append((model_id, created_at, index))

    if any(created_at is not None for _, created_at, _ in model_items):
        model_items.sort(
            key=lambda entry: (entry[1] is not None, entry[1] or 0.0, -entry[2]),
            reverse=True,
        )

    models: list[str] = []
    for model_id, _, _ in model_items:
        if model_id not in models:
            models.append(model_id)
    return models


class ModelDiscovery(list[str]):
    """List-compatible discovery result with provider-declared model metadata."""

    def __init__(
        self,
        models: list[str],
        model_metadata: dict[str, dict[str, Any]] | None = None,
    ) -> None:
        super().__init__(models)
        self.model_metadata = deepcopy(model_metadata or {})
        # Compatibility for older callers while the persisted source of truth
        # is the per-model metadata catalog.
        self.reasoning_efforts = {
            model_id: list(metadata.get("reasoning_effort_levels") or [])
            for model_id, metadata in self.model_metadata.items()
            if metadata.get("reasoning_effort_levels")
        }


def _reasoning_effort_from_item(item: Any) -> str:
    if isinstance(item, str):
        candidate = item.strip().lower()
    elif isinstance(item, dict):
        candidate = ""
        for key in (
            "reasoning_effort",
            # MiniCode app-server ReasoningEffortOption uses this exact field.
            "reasoningEffort",
            "effort",
            "id",
            "value",
            "name",
        ):
            value = item.get(key)
            if isinstance(value, str) and value.strip():
                candidate = value.strip().lower()
                break
    else:
        candidate = ""
    # MiniCode's catalog protocol deliberately preserves future/model-defined
    # effort strings. The value is still gated later against this exact
    # model's provider-declared list before MiniCode sends it on the wire.
    return candidate


def _model_reasoning_efforts(item: dict[str, Any]) -> list[str]:
    capabilities = item.get("capabilities") if isinstance(item.get("capabilities"), dict) else {}
    raw_levels = next((source[key] for source in (item, capabilities) for key in (
        "supported_reasoning_levels", "reasoning_effort_levels",
        "supported_reasoning_efforts", "supportedReasoningEfforts",
    ) if key in source), None)
    if not isinstance(raw_levels, list):
        return []
    levels = [
        effort
        for raw_level in raw_levels
        if (effort := _reasoning_effort_from_item(raw_level))
    ]
    return list(dict.fromkeys(levels))


def _positive_model_integer(item: dict[str, Any], keys: tuple[str, ...]) -> int:
    capabilities = item.get("capabilities") if isinstance(item.get("capabilities"), dict) else {}
    for source in (item, capabilities):
        for key in keys:
            parsed = normalize_model_limit(source.get(key))
            if parsed > 0:
                return parsed
    return 0


def _extract_model_discovery(payload: Any) -> ModelDiscovery:
    models = _extract_model_ids(payload)
    model_metadata: dict[str, dict[str, Any]] = {}
    for item in _candidate_model_items(payload):
        if not isinstance(item, dict):
            continue
        model_id = _model_id_from_item(item)
        if not model_id:
            continue
        metadata: dict[str, Any] = {}
        context_window = _positive_model_integer(
            item,
            (
                "context_window",
                "contextWindow",
                "context_length",
                "contextLength",
                # MiniCode model capabilities use this exact field.
                "max_input_tokens",
            ),
        )
        if context_window:
            metadata["context_window"] = context_window
        max_context_window = _positive_model_integer(
            item,
            ("max_context_window", "maxContextWindow"),
        )
        if max_context_window:
            metadata["max_context_window"] = max_context_window
        max_output_tokens = _positive_model_integer(
            item,
            (
                "max_output_tokens",
                "maxOutputTokens",
                "max_tokens",
                "maxTokens",
            ),
        )
        if max_output_tokens:
            metadata["max_output_tokens"] = max_output_tokens
        levels = _model_reasoning_efforts(item)
        if levels:
            metadata["reasoning_effort_levels"] = levels
        for source in (
            item,
            item.get("capabilities")
            if isinstance(item.get("capabilities"), dict)
            else {},
        ):
            default_effort = str(
                source.get("default_reasoning_effort")
                or source.get("defaultReasoningEffort")
                or source.get("default_reasoning_level")
                or source.get("defaultReasoningLevel")
                or ""
            ).strip().lower()
            if default_effort:
                metadata["default_reasoning_effort"] = default_effort
                break
        for source in (
            item,
            item.get("capabilities")
            if isinstance(item.get("capabilities"), dict)
            else {},
        ):
            default_summary = str(
                source.get("default_reasoning_summary")
                or source.get("defaultReasoningSummary")
                or ""
            ).strip().lower()
            if default_summary:
                metadata["default_reasoning_summary"] = default_summary
                break
        for key in (
            "supports_custom_tools",
            "supports_hosted_web_search",
            "native_compaction",
            "supports_reasoning_effort_updates",
            "use_responses_lite",
        ):
            for source in (item, item.get("capabilities") or {}):
                if isinstance(source, dict) and isinstance(source.get(key), bool):
                    metadata[key] = source[key]
                    break
        effective_pct = _positive_model_integer(
            item, ("effective_context_window_percent", "effectiveContextWindowPercent")
        )
        if effective_pct:
            metadata["effective_context_window_percent"] = effective_pct
        auto_compact_limit = _positive_model_integer(
            item, ("auto_compact_token_limit", "autoCompactTokenLimit")
        )
        if auto_compact_limit:
            metadata["auto_compact_token_limit"] = auto_compact_limit
        for source in (item, item.get("capabilities") if isinstance(item.get("capabilities"), dict) else {}):
            modalities = source.get("input_modalities") or source.get("inputModalities")
            if isinstance(modalities, list):
                clean_modalities = [str(m).strip() for m in modalities if isinstance(m, str) and str(m).strip()]
                if clean_modalities:
                    metadata["input_modalities"] = list(dict.fromkeys(clean_modalities))
                    break
        # ModelInfo is the provider-owned descriptor. Compatibility aliases
        # must not drop native false/null/empty values or nested instructions.
        capabilities = item.get("capabilities") if isinstance(item.get("capabilities"), dict) else {}
        native = copy_model_info_metadata(capabilities)
        native.update(copy_model_info_metadata(item))
        metadata.update(native)
        if "default_reasoning_level" in native:
            metadata["default_reasoning_effort"] = str(native["default_reasoning_level"] or "").strip().lower()
        if metadata:
            metadata["source"] = "provider"
            model_metadata[model_id] = metadata
    return ModelDiscovery(models, model_metadata)


def _build_openai_models_url(base_url: str) -> str:
    root = base_url.strip()
    if not root:
        return ""

    parsed = urlsplit(root)
    if not parsed.scheme or not parsed.netloc:
        return f"{root.rstrip('/')}/models"

    path = parsed.path.rstrip("/")
    for suffix in ("/chat/completions", "/responses", "/completions"):
        if path.endswith(suffix):
            path = path[: -len(suffix)].rstrip("/")
            break
    if path.endswith("/models"):
        next_path = path
    elif not path:
        next_path = "/v1/models"
    else:
        next_path = f"{path}/models"

    return urlunsplit((parsed.scheme, parsed.netloc, next_path, parsed.query, ""))


def _build_anthropic_models_url(base_url: str) -> str:
    root = base_url.strip()
    if not root:
        return "https://api.anthropic.com/v1/models"

    parsed = urlsplit(root)
    if not parsed.scheme or not parsed.netloc:
        endpoint = root.rstrip("/")
        if not endpoint.endswith("/v1"):
            endpoint = f"{endpoint}/v1"
        return f"{endpoint}/models"

    path = parsed.path.rstrip("/")
    if path.endswith("/models"):
        next_path = path
    elif path.endswith("/v1"):
        next_path = f"{path}/models"
    else:
        next_path = f"{path}/v1/models" if path else "/v1/models"

    return urlunsplit((parsed.scheme, parsed.netloc, next_path, parsed.query, ""))




def _merge_models(models: list[str], current_model: str) -> list[str]:
    merged: list[str] = []
    current = current_model.strip()
    for model in models:
        if model and model not in merged:
            merged.append(model)
    if current and current not in merged:
        merged.append(current)
    return merged


def _select_refreshed_model(provider_id: str, models: list[str], current_model: str) -> str:
    del provider_id
    current = str(current_model or "").strip()
    # A configured model is an explicit selection. Keep it visible when live
    # discovery no longer advertises it so the subsequent adapter boundary can
    # report the mismatch instead of silently switching to another model.
    if current:
        return current
    return next((str(item).strip() for item in models if str(item).strip()), "")


def _manual_models_from_payload(payload: Any) -> list[str]:
    available = getattr(payload, "available_models", [])
    return [model.strip() for model in available if isinstance(model, str) and model.strip()]


# ── HTTP model fetching ──


def _set_header_case_insensitive(headers: dict[str, str], name: str, value: str) -> None:
    target_lower = name.lower()
    for existing in [k for k in headers if k.lower() == target_lower]:
        headers.pop(existing, None)
    headers[name] = value


def _setdefault_header_case_insensitive(headers: dict[str, str], name: str, value: str) -> None:
    target_lower = name.lower()
    if any(k.lower() == target_lower for k in headers):
        return
    headers[name] = value


def _provider_request_headers(
    *,
    api_key: str,
    headers: Mapping[str, str],
    auth_header: bool,
    wire_api: str,
    include_content_type: bool = False,
) -> dict[str, str]:
    request_headers = {
        str(name): str(value)
        for name, value in headers.items()
        if str(name).strip()
    }
    key = api_key.strip()
    if auth_header and not key:
        raise ValueError("auth_header=true requires an API key")
    if key:
        if auth_header or wire_api != "anthropic":
            _set_header_case_insensitive(request_headers, "Authorization", f"Bearer {key}")
        else:
            _set_header_case_insensitive(request_headers, "x-api-key", key)
    if wire_api == "anthropic":
        _setdefault_header_case_insensitive(request_headers, "anthropic-version", "2023-06-01")
    if include_content_type:
        _setdefault_header_case_insensitive(request_headers, "Content-Type", "application/json")
    return request_headers


async def _fetch_bounded_models_json(
    client: Any,
    models_url: str,
    *,
    headers: dict[str, str],
    max_bytes: int = MAX_MODELS_RESPONSE_BYTES,
) -> Any:
    stream_fn = getattr(client, "stream", None)
    if callable(stream_fn):
        async with stream_fn("GET", models_url, headers=headers) as response:
            response.raise_for_status()
            raw_len = getattr(response, "headers", {}).get("content-length")
            if raw_len is not None:
                try:
                    if int(raw_len) > max_bytes:
                        raise ValueError(
                            f"Models endpoint response exceeded maximum allowed size ({max_bytes} bytes)"
                        )
                except ValueError as exc:
                    if "maximum allowed size" in str(exc):
                        raise
            chunks = bytearray()
            async for chunk in response.aiter_bytes():
                chunks.extend(chunk)
                if len(chunks) > max_bytes:
                    raise ValueError(
                        f"Models endpoint response exceeded maximum allowed size ({max_bytes} bytes)"
                    )
            return json.loads(chunks.decode("utf-8", errors="replace"))

    response = await client.get(models_url, headers=headers)
    response.raise_for_status()
    raw_content = getattr(response, "content", None)
    if isinstance(raw_content, (bytes, bytearray)) and len(raw_content) > max_bytes:
        raise ValueError(
            f"Models endpoint response exceeded maximum allowed size ({max_bytes} bytes)"
        )
    return response.json()


async def _fetch_openai_compatible_models(
    base_url: str,
    api_key: str,
    *,
    headers: Mapping[str, str],
    auth_header: bool,
    proxy_mode: str = "inherit",
) -> list[str]:
    if not base_url.strip():
        raise ValueError("Provider base URL is required for model discovery")
    models_url = _build_openai_models_url(base_url)
    if not models_url:
        raise ValueError("Provider models endpoint could not be resolved")
    async with application_http_client(models_url, proxy_mode=proxy_mode,
        timeout=10.0, follow_redirects=False) as client:
        payload = await _fetch_bounded_models_json(
            client,
            models_url,
            headers=_provider_request_headers(
                api_key=api_key,
                headers=headers,
                auth_header=auth_header,
                wire_api="openai",
            ),
        )
        return _extract_model_discovery(payload)


async def _fetch_anthropic_models(
    base_url: str,
    api_key: str,
    *,
    headers: Mapping[str, str],
    auth_header: bool,
    proxy_mode: str = "inherit",
) -> list[str]:
    models_url = _build_anthropic_models_url(base_url)
    async with application_http_client(models_url, proxy_mode=proxy_mode,
        timeout=10.0, follow_redirects=False) as client:
        payload = await _fetch_bounded_models_json(
            client,
            models_url,
            headers=_provider_request_headers(
                api_key=api_key,
                headers=headers,
                auth_header=auth_header,
                wire_api="anthropic",
            ),
        )
        return _extract_model_discovery(payload)


# ── Error / status helpers ──


def _status_hint_for_provider(provider_id: str, status_code: int | None, has_api_key: bool) -> str:
    if not has_api_key:
        return (
            "No API key was sent. Keyless endpoints are supported; if this endpoint "
            "requires authentication, configure its key or custom headers."
        )
    if status_code in {401, 403}:
        return "Authentication failed. Check that API key, base URL, and provider match."
    if status_code == 404:
        return "The selected model or API endpoint was not found. Check Base URL, API format, and model."
    if status_code == 429:
        return "The provider is rate limited. Retry later or switch model/key."
    if status_code and status_code >= 500:
        return "The upstream provider is temporarily unavailable. Retry later or switch provider."
    return ""


def _is_network_error(exc: Exception) -> bool:
    return isinstance(
        exc,
        (
            httpx.RequestError,
            TimeoutError,
            ConnectionError,
        ),
    )


def _http_error_message(exc: Exception) -> str:
    response = getattr(exc, "response", None)
    if response is not None and _http_error_status(exc) is not None:
        text = redact_secrets(str(getattr(response, "text", "") or "").strip())
        if text:
            return text[:500]
        reason_phrase = str(getattr(response, "reason_phrase", "") or "").strip()
        status_code = _http_error_status(exc)
        return f"HTTP {status_code}{f' {reason_phrase}' if reason_phrase else ''}"
    return redact_secrets(str(exc))[:500]
