"""Provider settings writers and model-list helpers.

Extracted from ``backend/config.py``; depends on :mod:`backend.config_helpers`.
"""

from __future__ import annotations

from typing import (
    Any,
    Literal,
    Mapping,
    Callable,
)
from urllib.parse import urlsplit
import json
import logging
import os
import time

from backend.atomic_io import atomic_write_text

from backend.config_helpers import (
    BUILTIN_PROVIDERS,
    MINICODE_CAPPED_DEFAULT_MAX_TOKENS,
    SettingsError,
    SETTINGS_FILE,
    _RUNTIME_API_KEY_SCOPES,
    _RUNTIME_IMAGE_API_KEY_SCOPES,
    _coerce_int,
    _coerce_model_labels,
    _coerce_model_list,
    _coerce_model_metadata,
    _effective_provider_endpoint,
    _get_llm_section,
    _has_meaningful_provider_config,
    _history_identity,
    _history_profile_identity,
    _image_api_key_for_base_url,
    _image_scoped_vault_names,
    _is_api_key_replacement,
    _llm_history,
    _load_effective_settings_json,
    _load_settings_json,
    _matching_profile_id_by_endpoint,
    _normalize_image_mode,
    _normalize_image_quality,
    _normalize_image_size,
    _normalize_openai_base_url,
    _normalize_prompt_cache_retention,
    _normalize_provider,
    _normalize_provider_profile_section,
    _normalize_proxy_mode,
    _profile_api_key,
    _profile_image_api_key,
    _profile_vault_names,
    _provider_api_key_for_base_url,
    _provider_display_name,
    _provider_id_for_history,
    _provider_key_scope,
    _responses_prompt_cache_retention_default,
    _scoped_vault_names,
    _select_custom_model,
    _sensitive_headers_vault_name,
    _serialized_settings_update,
    _split_sensitive_headers,
    _vault_api_key,
    _write_settings_json,
    generate_provider_profile_id,
    get_active_provider_id,
    get_anthropic_settings,
    get_custom_settings,
    get_llm_provider,
    get_llm_settings_payload,
    get_openai_settings,
    get_provider_model_metadata,
    get_provider_profile_settings,
    get_provider_profiles,
    is_valid_provider_profile_id,
    legacy_provider_profile_id,
    normalize_custom_wire_api,
    validate_provider_base_url,
)


logger = logging.getLogger(__name__)


def _credential_changes(provider: str, api_key: str, base_url: str, *, image: bool = False):
    provider = _normalize_provider(provider)
    names = _image_scoped_vault_names(provider, base_url) if image else _scoped_vault_names(provider, base_url)
    if image and not names:
        raise SettingsError("An independent image API key requires an image base URL.")
    global_name = {
        "openai": "OPENAI_API_KEY",
        "anthropic": "ANTHROPIC_API_KEY",
        "custom": "CUSTOM_API_KEY",
        "ollama": "OLLAMA_API_KEY",
        "lmstudio": "LMSTUDIO_API_KEY",
    }[provider]
    description = f"{provider}{' image' if image else ''} provider API key for {urlsplit(base_url).netloc or base_url}"
    changes = {name: (api_key, description, "global") for name in names}
    if not image:
        changes[global_name] = (api_key, f"{provider} provider API key", "global")
    scope_map = _RUNTIME_IMAGE_API_KEY_SCOPES if image else _RUNTIME_API_KEY_SCOPES
    scope_change = (scope_map, provider, _provider_key_scope(base_url)) if names else None
    return changes, scope_change


def _credential_deletions(
    provider: str, base_url: str, *, image: bool = False, scoped_only: bool = True,
):
    """Remove an endpoint family while preserving another endpoint's alias."""
    provider = _normalize_provider(provider)
    names = list(
        _image_scoped_vault_names(provider, base_url)
        if image else _scoped_vault_names(provider, base_url)
    )
    scope_map = _RUNTIME_IMAGE_API_KEY_SCOPES if image else _RUNTIME_API_KEY_SCOPES
    scope_matches = scope_map.get(provider) == _provider_key_scope(base_url)
    if not image:
        global_name = {
            "openai": "OPENAI_API_KEY", "anthropic": "ANTHROPIC_API_KEY", "custom": "CUSTOM_API_KEY",
        }[provider]
        alias_scope = scope_map.get(provider) or _provider_key_scope(
            os.getenv({"openai": "OPENAI_BASE_URL", "anthropic": "ANTHROPIC_BASE_URL", "custom": "CUSTOM_BASE_URL"}[provider], "")
        )
        clear_global = not scoped_only or bool(alias_scope) and alias_scope == _provider_key_scope(base_url)
        if scoped_only and names and not alias_scope:
            scoped_values = {
                value for name in names
                if _is_api_key_replacement(
                    value := (os.getenv(name, "").strip() or _vault_api_key(name).strip())
                )
            }
            global_values = {
                value for value in (os.getenv(global_name, "").strip(), _vault_api_key(global_name).strip())
                if _is_api_key_replacement(value)
            }
            clear_global = bool(scoped_values & global_values)
        if clear_global:
            names.append(global_name)
    changes = {name: (None, "", "") for name in names}
    scope_changes = [(scope_map, provider, None)] if scope_matches or not scoped_only else []
    return changes, scope_changes


def _profile_credential_changes(
    profile_id: str,
    provider: str,
    api_key: str,
    base_url: str,
    *,
    image: bool = False,
    write_endpoint_compat: bool = True,
    write_global_compat: bool = True,
):
    """生成独立服务卡的凭据变更，并在多卡共享 URL 时保护其他卡片的凭据。"""
    provider = _normalize_provider(provider)
    changes: dict[str, tuple[str | None, str, str]] = {}
    scope_changes: list[tuple[dict[str, str], str, str | None]] = []
    if write_endpoint_compat:
        endpoint_changes, scope_change = _credential_changes(
            provider,
            api_key,
            base_url,
            image=image,
        )
        if not image and not write_global_compat:
            global_name = {
                "openai": "OPENAI_API_KEY",
                "anthropic": "ANTHROPIC_API_KEY",
                "custom": "CUSTOM_API_KEY",
                "ollama": "OLLAMA_API_KEY",
                "lmstudio": "LMSTUDIO_API_KEY",
            }[provider]
            endpoint_changes.pop(global_name, None)
        changes.update(endpoint_changes)
        if scope_change is not None and write_global_compat:
            scope_changes.append(scope_change)
    for vault_name in _profile_vault_names(profile_id, base_url, image=image):
        description = f"{provider} profile '{profile_id}'{' image' if image else ''} API key"
        changes[vault_name] = (api_key, description, "global")
    return changes, scope_changes


def _profile_vault_deletions(
    profile_id: str,
    base_url: str,
    *,
    image: bool = False,
) -> dict[str, tuple[None, str, str]]:
    """仅当独立服务卡专属凭据确曾写入时构造删除条目，避免无谓触碰系统钥匙串。"""
    names = _profile_vault_names(profile_id, base_url, image=image)
    if not names:
        return {}
    from backend.vault import EnvVault

    existing_vault_names: set[str] = set()
    try:
        existing_vault_names = {
            entry["name"]
            for entry in EnvVault().list_names(prefix="MINICODE_PROFILE_")
            if isinstance(entry, Mapping) and isinstance(entry.get("name"), str)
        }
    except Exception:
        existing_vault_names = set()
    deletions: dict[str, tuple[None, str, str]] = {}
    for name in names:
        if os.environ.get(name) is not None or name in existing_vault_names:
            deletions[name] = (None, "", "")
    return deletions


def _commit_credential_changes(changes, scope_changes, settings_data=None, after_publish=None):
    """Publish one update or restore the exact previous profile on failure."""
    env_before = {name: os.environ.get(name) for name in changes}
    scopes_before = [(mapping, provider, mapping.get(provider)) for mapping, provider, _scope in scope_changes]
    settings_before = (
        SETTINGS_FILE.read_bytes() if SETTINGS_FILE.exists() else None
    ) if settings_data is not None else None

    def publish():
        try:
            if settings_data is not None:
                _write_settings_json(settings_data)
            for name, (value, _description, _scope) in changes.items():
                if _scope == "provider_auth":
                    continue
                if value is None:
                    os.environ.pop(name, None)
                else:
                    os.environ[name] = value
            for mapping, provider, scope in scope_changes:
                if scope is None:
                    mapping.pop(provider, None)
                else:
                    mapping[provider] = scope
            try:
                from backend.llm.model_runtime_definitions import clear_api_key_cache

                clear_api_key_cache()
            except Exception:
                pass
            if after_publish is not None:
                after_publish()
            return get_llm_settings_payload(settings_data) if settings_data is not None else None
        except Exception as failure:
            for name, value in env_before.items():
                if value is None:
                    os.environ.pop(name, None)
                else:
                    os.environ[name] = value
            for mapping, provider, scope in scopes_before:
                if scope is None:
                    mapping.pop(provider, None)
                else:
                    mapping[provider] = scope
            if settings_data is not None:
                try:
                    current = SETTINGS_FILE.read_bytes() if SETTINGS_FILE.exists() else None
                    if current != settings_before:
                        if settings_before is None:
                            SETTINGS_FILE.unlink()
                        else:
                            atomic_write_text(SETTINGS_FILE, settings_before.decode("utf-8"), mode=0o600)
                except OSError as rollback_failure:
                    from backend.vault.store import VaultRollbackError

                    raise VaultRollbackError(
                        "Provider settings publication and rollback failed", [failure, rollback_failure]
                    ) from failure
            raise

    if changes:
        from backend.vault import EnvVault
        return EnvVault().set_many(changes, publish=publish)
    return publish()


def _set_runtime_image_api_key(provider: str, api_key: str, base_url: str) -> None:
    """Persist an independent Images API key without replacing the text key."""

    if not api_key:
        return
    changes, scope_change = _credential_changes(provider, api_key, base_url, image=True)
    _commit_credential_changes(changes, [scope_change])



def _set_runtime_api_key(provider: str, api_key: str, base_url: str = "") -> None:
    if not api_key:
        _clear_runtime_api_key(provider, base_url)
        return
    changes, scope_change = _credential_changes(provider, api_key, base_url)
    _commit_credential_changes(changes, [scope_change] if scope_change is not None else [])


def _clear_runtime_api_key(provider: str, base_url: str = "") -> None:
    changes, scope_changes = _credential_deletions(provider, base_url, scoped_only=False)
    _commit_credential_changes(changes, scope_changes)


def _clear_scoped_runtime_api_key(provider: str, base_url: str = "") -> None:
    changes, scope_changes = _credential_deletions(provider, base_url)
    _commit_credential_changes(changes, scope_changes)


def _clear_scoped_runtime_image_api_key(provider: str, base_url: str) -> None:
    changes, scope_changes = _credential_deletions(provider, base_url, image=True)
    _commit_credential_changes(changes, scope_changes)



def _next_model_metadata(
    updates: Mapping[str, Any],
    current: Mapping[str, Any],
    *,
    capabilities_match: bool,
) -> dict[str, dict[str, Any]]:
    """Persist submitted metadata, otherwise retain it only for the same target.

    Provider metadata belongs to one endpoint/model selection.  A model or
    endpoint change without a fresh catalog must not inherit the previous
    model's capabilities.
    """

    if "model_metadata" in updates:
        return _coerce_model_metadata(updates.get("model_metadata"))
    if capabilities_match:
        return _coerce_model_metadata(current.get("model_metadata"))
    return {}


def _resolve_url_validation_mode(
    raw_mode: Any,
    current_section: Mapping[str, Any],
) -> Literal["create", "edit"]:
    normalized = str(raw_mode or "").strip().lower()
    if normalized == "create":
        return "create"
    if normalized == "edit":
        return "edit"
    return "edit" if str(current_section.get("base_url") or "").strip() else "create"


def _next_image_settings(
    provider: str,
    updates: Mapping[str, Any],
    current: Mapping[str, Any],
) -> dict[str, Any]:
    mode = _normalize_image_mode(
        updates.get("image_mode", current.get("image_mode", "inherit")),
    )
    base_url = str(
        updates.get("image_base_url", current.get("image_base_url", "")) or ""
    ).strip()
    if "image_base_url" in updates and base_url:
        validate_provider_base_url(base_url, field_name="Image base URL", required=False)
    normalized_base_url = _normalize_openai_base_url(base_url) if base_url else ""
    image_key_provided = "image_api_key" in updates
    image_key = str(updates.get("image_api_key") or "").strip()
    if image_key_provided and _is_api_key_replacement(image_key) and not normalized_base_url:
        raise SettingsError("An independent image API key requires an image base URL.")
    return {
        "image_mode": mode,
        # Secrets live only in the endpoint-scoped vault.
        "image_api_key": "",
        "image_base_url": normalized_base_url,
        "image_model": str(
            updates.get("image_model", current.get("image_model", "")) or ""
        ).strip(),
        "image_size": _normalize_image_size(
            updates.get("image_size", current.get("image_size", "1024x1024")),
        ),
        "image_quality": _normalize_image_quality(
            updates.get("image_quality", current.get("image_quality", "")),
        ),
    }



def _upsert_llm_history(
    settings_data: dict[str, Any],
    provider: str,
    section: dict[str, Any],
    *,
    profile_id: str = "",
) -> list[dict[str, Any]]:
    llm_data = settings_data.setdefault("llm", {})
    base_url = str(section.get("base_url") or "").strip()
    model = str(section.get("model") or "").strip()
    default_wire_api = "anthropic" if provider == "anthropic" else "responses" if provider == "openai" else "chat"
    wire_api = _history_identity(provider, base_url, str(section.get("wire_api") or default_wire_api))[2]
    if not (base_url or model or section.get("aws") is not None):
        return _llm_history(settings_data)

    resolved_profile_id = str(profile_id or section.get("profile_id") or "").strip().lower()
    if resolved_profile_id and not is_valid_provider_profile_id(resolved_profile_id):
        resolved_profile_id = provider if provider in {"openai", "anthropic"} else ""

    provider_id = _provider_id_for_history(provider, base_url, wire_api)
    key = _history_profile_identity(provider, base_url, wire_api)
    responses_defaults_enabled = wire_api == "responses"
    prompt_cache_retention_default = _responses_prompt_cache_retention_default(
        responses_defaults_enabled,
        provider,
    )
    next_entry = {
        "provider": provider,
        "provider_id": provider_id,
        **({"profile_id": resolved_profile_id} if is_valid_provider_profile_id(resolved_profile_id) else {}),
        "aws": section.get("aws"),
        "display_name": _provider_display_name(section),
        "base_url": base_url,
        "model": model,
        "small_fast_model": str(section.get("small_fast_model") or "").strip(),
        "available_models": _coerce_model_list(section.get("available_models")),
        "models_source": str(section.get("models_source") or "").strip(),
        "model_metadata": _coerce_model_metadata(section.get("model_metadata")),
        "model_labels": _coerce_model_labels(section.get("model_labels")),
        "wire_api": wire_api,
        "proxy_mode": _normalize_proxy_mode(section.get("proxy_mode")),
        "headers": _split_sensitive_headers(
            section.get("default_headers", section.get("headers", {}))
        )[0],
        "auth_header": bool(section.get("auth_header", False)),
        "reasoning_effort": str(section.get("reasoning_effort") or "").strip().lower(),
        "responses_reasoning_summary": str(section.get("responses_reasoning_summary") or "off").strip(),
        "max_tokens": max(0, _coerce_int(section.get("max_tokens", 0), 0)),
        "prompt_cache_retention": _normalize_prompt_cache_retention(
            section.get("prompt_cache_retention", prompt_cache_retention_default),
            prompt_cache_retention_default,
        ),
        "reasoning_effort_levels": _coerce_model_list(section.get("reasoning_effort_levels")),
        "thinking_budget": max(0, _coerce_int(section.get("thinking_budget", 0), 0)),
        "image_mode": _normalize_image_mode(section.get("image_mode")),
        "has_image_api_key": bool(
            _profile_image_api_key(
                provider,
                str(section.get("image_base_url") or "").strip(),
                profile_id=resolved_profile_id,
            )
        ),
        "image_api_key": "",
        "image_base_url": str(section.get("image_base_url") or "").strip(),
        "image_model": str(section.get("image_model") or "").strip(),
        "image_size": _normalize_image_size(section.get("image_size")),
        "image_quality": _normalize_image_quality(section.get("image_quality")),
        "has_api_key": bool(_profile_api_key(provider, base_url, profile_id=resolved_profile_id)),
        "updated_at": time.time(),
    }

    merged: list[dict[str, Any]] = [next_entry]
    for entry in _llm_history(settings_data):
        entry_pid = str(entry.get("profile_id") or "").strip().lower()
        if is_valid_provider_profile_id(resolved_profile_id):
            if entry_pid == resolved_profile_id:
                continue
        else:
            entry_key = _history_profile_identity(
                str(entry.get("provider") or ""),
                str(entry.get("base_url") or ""),
                str(entry.get("wire_api") or ""),
            )
            if entry_key == key:
                continue
        merged.append(entry)
    llm_data["provider_history"] = merged[:16]
    return llm_data["provider_history"]



def get_available_models(
    provider: str | None = None,
    settings_data: dict[str, Any] | None = None,
) -> list[str]:
    requested = str(provider or "").strip()
    if requested and requested.lower() not in BUILTIN_PROVIDERS:
        profile = get_provider_profile_settings(
            requested.lower(),
            settings_data,
            resolve_credentials=False,
        )
        if profile is not None:
            return list(profile["available_models"])
        from backend.llm.oss_providers import get_configured_model_provider_settings

        mp_section = get_configured_model_provider_settings(
            requested, settings_data, resolve_credentials=False
        )
        if mp_section is not None:
            return list(mp_section["available_models"])
        return []
    resolved = requested or get_llm_provider(settings_data)
    if resolved.lower() not in BUILTIN_PROVIDERS:
        from backend.llm.oss_providers import get_configured_model_provider_settings

        mp_section = get_configured_model_provider_settings(
            resolved, settings_data, resolve_credentials=False
        )
        return list(mp_section["available_models"]) if mp_section is not None else []
    active_provider = _normalize_provider(resolved)
    if active_provider == "gcp":
        from backend.llm.gcp import GCP_MODELS
        return list(GCP_MODELS)
    if active_provider in {"ollama", "lmstudio"}:
        from backend.llm.oss_providers import get_configured_model_provider_settings

        oss = get_configured_model_provider_settings(
            active_provider, settings_data, resolve_credentials=False
        )
        return list(oss["available_models"]) if oss is not None else []
    if active_provider == "anthropic":
        return get_anthropic_settings(settings_data, resolve_credentials=False)["available_models"]
    if active_provider == "custom":
        return get_custom_settings(settings_data, resolve_credentials=False)["available_models"]
    return get_openai_settings(settings_data, resolve_credentials=False)["available_models"]


def get_models_source(
    provider: str | None = None,
    settings_data: dict[str, Any] | None = None,
) -> str:
    """Return the persisted model list source ('live' or '') for the given provider."""
    requested = str(provider or "").strip()
    if requested and requested.lower() not in BUILTIN_PROVIDERS:
        profile = get_provider_profile_settings(
            requested.lower(),
            settings_data,
            resolve_credentials=False,
        )
        if profile is not None:
            return str(profile.get("models_source") or "")
        from backend.llm.oss_providers import get_configured_model_provider_settings

        mp_section = get_configured_model_provider_settings(
            requested, settings_data, resolve_credentials=False
        )
        if mp_section is not None:
            return str(mp_section.get("models_source") or "")
        return "unavailable"
    resolved = requested or get_llm_provider(settings_data)
    if resolved.lower() not in BUILTIN_PROVIDERS:
        from backend.llm.oss_providers import get_configured_model_provider_settings

        mp_section = get_configured_model_provider_settings(
            resolved, settings_data, resolve_credentials=False
        )
        return str(mp_section.get("models_source") or "") if mp_section is not None else "unavailable"
    active_provider = _normalize_provider(resolved)
    if active_provider == "gcp":
        return "bundled"
    if active_provider in {"ollama", "lmstudio"}:
        return "local"
    if active_provider == "anthropic":
        return get_anthropic_settings(settings_data, resolve_credentials=False).get("models_source", "")
    if active_provider == "custom":
        return get_custom_settings(settings_data, resolve_credentials=False).get("models_source", "")
    return get_openai_settings(settings_data, resolve_credentials=False).get("models_source", "")


def _serialize_stored_profile(
    base_provider: str,
    section: Mapping[str, Any],
) -> dict[str, Any]:
    """将归一化或刚构造的服务配置序列化为磁盘可安全持久化且无明文密钥的档案对象。"""
    default_wire = (
        "anthropic"
        if base_provider == "anthropic"
        else "responses"
        if base_provider == "openai" or section.get("aws") is not None
        else "chat"
    )
    raw_headers = section.get("headers") if "headers" in section else section.get("default_headers", {})
    headers_dict = dict(raw_headers) if isinstance(raw_headers, Mapping) else {str(k): str(v) for k, v in (raw_headers or ())}
    return {
        "provider": base_provider,
        "aws": dict(section["aws"]) if isinstance(section.get("aws"), Mapping) else None,
        "display_name": str(section.get("display_name") or "").strip(),
        "api_key": "",
        "base_url": str(section.get("base_url") or "").strip(),
        "model": str(section.get("model") or "").strip(),
        "small_fast_model": str(section.get("small_fast_model") or "").strip(),
        "available_models": _coerce_model_list(section.get("available_models")),
        "models_source": str(section.get("models_source") or "").strip(),
        "model_metadata": _coerce_model_metadata(section.get("model_metadata")),
        "model_labels": _coerce_model_labels(section.get("model_labels")),
        "reasoning_effort": str(section.get("reasoning_effort") or "").strip().lower(),
        "responses_reasoning_summary": str(section.get("responses_reasoning_summary") or "off").strip(),
        "max_tokens": max(0, _coerce_int(section.get("max_tokens", 0), 0)),
        "thinking_budget": max(0, _coerce_int(section.get("thinking_budget", 0), 0)),
        "wire_api": str(section.get("wire_api") or default_wire).strip().lower(),
        "proxy_mode": _normalize_proxy_mode(section.get("proxy_mode")),
        "headers": _split_sensitive_headers(headers_dict)[0],
        "auth_header": bool(section.get("auth_header", False)),
        "prompt_cache_retention": str(section.get("prompt_cache_retention") or ""),
        "reasoning_effort_levels": _coerce_model_list(section.get("reasoning_effort_levels")),
        "image_mode": _normalize_image_mode(section.get("image_mode")),
        "image_api_key": "",
        "image_base_url": str(section.get("image_base_url") or "").strip(),
        "image_model": str(section.get("image_model") or "").strip(),
        "image_size": _normalize_image_size(section.get("image_size")),
        "image_quality": _normalize_image_quality(section.get("image_quality")),
    }


def _empty_provider_baseline(section_provider: str) -> dict[str, Any]:
    """返回新建服务卡时的空白基准配置，确保绝不继承已有默认卡的 URL/请求头/元数据。"""
    default_wire = (
        "anthropic"
        if section_provider == "anthropic"
        else "responses"
        if section_provider == "openai"
        else "chat"
    )
    return {
        "aws": None,
        "display_name": "",
        "api_key": "",
        "base_url": "",
        "model": "",
        "small_fast_model": "",
        "available_models": [],
        "models_source": "",
        "model_metadata": {},
        "model_labels": {},
        "reasoning_effort": "",
        "responses_reasoning_summary": "off",
        "max_tokens": MINICODE_CAPPED_DEFAULT_MAX_TOKENS if section_provider == "anthropic" else 0,
        "thinking_budget": 0,
        "wire_api": default_wire,
        "proxy_mode": "inherit",
        "default_headers": (),
        "auth_header": False,
        "prompt_cache_retention": "",
        "reasoning_effort_levels": [],
        "image_mode": "inherit",
        "image_api_key": "",
        "has_image_api_key": False,
        "image_base_url": "",
        "image_model": "",
        "image_size": "1024x1024",
        "image_quality": "",
    }


def _stored_profile_entries(stored_llm: Mapping[str, Any]) -> tuple[dict[str, dict[str, Any]], str]:
    """仅从磁盘可写层 llm 段加载并无损物化独立档案，绝不把仅环境变量服务写入磁盘。"""
    profiles: dict[str, dict[str, Any]] = {}
    raw_profiles = stored_llm.get("provider_profiles")
    if isinstance(raw_profiles, Mapping):
        for raw_pid, raw_entry in raw_profiles.items():
            pid = str(raw_pid or "").strip().lower()
            if not is_valid_provider_profile_id(pid) or not isinstance(raw_entry, Mapping):
                continue
            if not _has_meaningful_provider_config(raw_entry):
                continue
            try:
                base_provider = _normalize_provider(str(raw_entry.get("provider") or "custom"))
            except SettingsError:
                continue
            if base_provider == "gcp":
                continue
            profiles[pid] = _serialize_stored_profile(base_provider, raw_entry)

    active_custom_id = str(stored_llm.get("active_custom_provider_id") or "").strip().lower()
    if active_custom_id and not is_valid_provider_profile_id(active_custom_id):
        active_custom_id = ""
    raw_custom = stored_llm.get("custom")
    if isinstance(raw_custom, Mapping) and _has_meaningful_provider_config(raw_custom):
        custom_url = str(raw_custom.get("base_url") or "").strip()
        custom_model = str(raw_custom.get("model") or "").strip()
        if active_custom_id:
            if active_custom_id not in profiles:
                profiles[active_custom_id] = _serialize_stored_profile("custom", raw_custom)
        else:
            matched = _matching_profile_id_by_endpoint(
                profiles,
                base_provider="custom",
                base_url=custom_url,
                model=custom_model,
            )
            if matched:
                active_custom_id = matched
            else:
                candidate = legacy_provider_profile_id("custom", custom_url)
                if candidate in profiles:
                    candidate = generate_provider_profile_id(
                        profiles.keys(),
                        display_name=_provider_display_name(raw_custom),
                        base_url=custom_url,
                        base_provider="custom",
                    )
                profiles[candidate] = _serialize_stored_profile("custom", raw_custom)
                active_custom_id = candidate
    elif active_custom_id not in profiles:
        active_custom_id = ""

    raw_history = stored_llm.get("provider_history")
    if isinstance(raw_history, list):
        builtin_scopes = {
            builtin_name: (
                _provider_key_scope(str(stored_llm[builtin_name].get("base_url") or ""))
                if isinstance(stored_llm.get(builtin_name), Mapping)
                and _has_meaningful_provider_config(stored_llm.get(builtin_name))
                else ""
            )
            for builtin_name in ("openai", "anthropic")
        }
        for raw_entry in raw_history:
            if not isinstance(raw_entry, Mapping) or not _has_meaningful_provider_config(raw_entry):
                continue
            try:
                entry_provider = _normalize_provider(str(raw_entry.get("provider") or ""))
            except SettingsError:
                continue
            if entry_provider == "gcp":
                continue
            entry_pid = str(raw_entry.get("profile_id") or "").strip().lower()
            if is_valid_provider_profile_id(entry_pid):
                if entry_pid not in profiles:
                    profiles[entry_pid] = _serialize_stored_profile(entry_provider, raw_entry)
                continue
            entry_url = str(raw_entry.get("base_url") or "").strip()
            entry_model = str(raw_entry.get("model") or "").strip()
            entry_scope = _provider_key_scope(entry_url)
            if entry_provider == "custom":
                if not _matching_profile_id_by_endpoint(
                    profiles,
                    base_provider="custom",
                    base_url=entry_url,
                    model=entry_model,
                ):
                    candidate = legacy_provider_profile_id("custom", entry_url)
                    if candidate in profiles:
                        candidate = generate_provider_profile_id(
                            profiles.keys(),
                            display_name=_provider_display_name(raw_entry),
                            base_url=entry_url,
                            base_provider="custom",
                        )
                    profiles[candidate] = _serialize_stored_profile("custom", raw_entry)
            elif entry_scope and builtin_scopes.get(entry_provider) and entry_scope != builtin_scopes[entry_provider]:
                if not _matching_profile_id_by_endpoint(
                    profiles,
                    base_provider=entry_provider,
                    base_url=entry_url,
                    model=entry_model,
                ):
                    candidate = legacy_provider_profile_id(entry_provider, entry_url)
                    if candidate in profiles:
                        candidate = generate_provider_profile_id(
                            profiles.keys(),
                            display_name=_provider_display_name(raw_entry),
                            base_url=entry_url,
                            base_provider=entry_provider,
                        )
                    profiles[candidate] = _serialize_stored_profile(entry_provider, raw_entry)

    return profiles, active_custom_id


def _build_next_section_for_provider(
    section_provider: str,
    updates: Mapping[str, Any],
    current_section: Mapping[str, Any],
    *,
    validation_mode: Literal["create", "edit"],
    require_base_url: bool = False,
) -> dict[str, Any]:
    """按 base_provider 类型校验并构造更新后的服务配置段。"""
    if section_provider == "openai":
        openai_base_url = str(updates.get("base_url", current_section["base_url"])).strip()
        if "base_url" in updates:
            validate_provider_base_url(
                openai_base_url,
                field_name="OpenAI base URL",
                required=False,
                mode=validation_mode,
            )
        openai_model = str(updates.get("model", current_section["model"])).strip()
        capabilities_match = (
            (openai_model or current_section["model"]) == current_section["model"]
            and _normalize_openai_base_url(openai_base_url) == current_section["base_url"]
        )
        openai_reasoning_effort = str(
            updates.get("reasoning_effort", current_section["reasoning_effort"])
        ).strip()
        openai_responses_reasoning_summary = str(
            updates.get(
                "responses_reasoning_summary",
                current_section["responses_reasoning_summary"],
            )
        ).strip()
        openai_wire_api = str(updates.get("wire_api", current_section["wire_api"])).strip()
        current_openai_wire_api = normalize_custom_wire_api(
            str(current_section.get("base_url") or openai_base_url),
            str(current_section["wire_api"]),
            "responses",
        )
        next_openai_wire_api = normalize_custom_wire_api(
            openai_base_url,
            openai_wire_api or current_section["wire_api"],
            current_section["wire_api"],
        )
        switched_to_responses = current_openai_wire_api != "responses" and next_openai_wire_api == "responses"
        retention_default = (
            _responses_prompt_cache_retention_default(True)
            if switched_to_responses
            else current_section["prompt_cache_retention"] if next_openai_wire_api == "responses" else ""
        )
        next_model = openai_model or current_section["model"]
        next_metadata = _next_model_metadata(
            updates,
            current_section,
            capabilities_match=capabilities_match,
        )
        resolved_metadata = get_provider_model_metadata(
            {
                "model": next_model,
                "model_metadata": next_metadata,
                "reasoning_effort_levels": updates.get(
                    "reasoning_effort_levels",
                    current_section["reasoning_effort_levels"] if capabilities_match else [],
                ),
            },
            next_model,
        )
        next_image = _next_image_settings("openai", updates, current_section)
        result = {
            "display_name": str(updates.get("display_name", current_section["display_name"])).strip(),
            "api_key": "",
            "base_url": _normalize_openai_base_url(openai_base_url),
            "model": next_model,
            "small_fast_model": str(
                updates.get("small_fast_model", current_section["small_fast_model"])
            ).strip(),
            "available_models": _coerce_model_list(
                updates.get("available_models", current_section["available_models"])
            ),
            "models_source": str(updates.get("models_source", current_section.get("models_source", ""))).strip(),
            "model_metadata": next_metadata,
            "model_labels": _coerce_model_labels(
                updates.get("model_labels", current_section.get("model_labels", {}))
            ),
            "reasoning_effort": openai_reasoning_effort,
            "responses_reasoning_summary": (
                openai_responses_reasoning_summary
                or current_section["responses_reasoning_summary"]
            ),
            "max_tokens": max(
                0,
                _coerce_int(
                    updates.get("max_tokens", current_section["max_tokens"]),
                    current_section["max_tokens"],
                ),
            ),
            "wire_api": next_openai_wire_api,
            "proxy_mode": _normalize_proxy_mode(
                updates.get("proxy_mode", current_section["proxy_mode"]),
            ),
            "headers": dict(updates.get("headers", current_section["default_headers"])),
            "auth_header": bool(updates.get("auth_header", current_section["auth_header"])),
            "prompt_cache_retention": (
                _normalize_prompt_cache_retention(
                    updates.get("prompt_cache_retention", retention_default),
                    retention_default,
                )
                if next_openai_wire_api == "responses"
                else ""
            ),
            "reasoning_effort_levels": resolved_metadata["reasoning_effort_levels"],
            **next_image,
        }
        if result["model"] and result["model"] not in result["available_models"]:
            result["available_models"].insert(0, result["model"])
        return result

    if section_provider == "anthropic":
        anthropic_base_url = str(updates.get("base_url", current_section["base_url"])).strip()
        if "base_url" in updates:
            validate_provider_base_url(
                anthropic_base_url,
                field_name="Anthropic base URL",
                required=False,
                mode=validation_mode,
            )
        next_model = str(updates.get("model", current_section["model"])).strip() or current_section["model"]
        capabilities_match = (
            next_model == current_section["model"]
            and anthropic_base_url.rstrip("/") == str(current_section["base_url"]).rstrip("/")
        )
        next_metadata = _next_model_metadata(
            updates,
            current_section,
            capabilities_match=capabilities_match,
        )
        next_reasoning_levels = _coerce_model_list(
            updates.get(
                "reasoning_effort_levels",
                current_section.get("reasoning_effort_levels", []) if capabilities_match else [],
            )
        )
        resolved_metadata = get_provider_model_metadata(
            {
                "model": next_model,
                "model_metadata": next_metadata,
                "reasoning_effort_levels": next_reasoning_levels,
            },
            next_model,
        )
        next_image = _next_image_settings("anthropic", updates, current_section)
        result = {
            "display_name": str(updates.get("display_name", current_section["display_name"])).strip(),
            "api_key": "",
            "base_url": anthropic_base_url,
            "model": next_model,
            "small_fast_model": str(
                updates.get("small_fast_model", current_section["small_fast_model"])
            ).strip(),
            "available_models": _coerce_model_list(
                updates.get("available_models", current_section["available_models"])
            ),
            "models_source": str(updates.get("models_source", current_section.get("models_source", ""))).strip(),
            "model_metadata": next_metadata,
            "model_labels": _coerce_model_labels(
                updates.get("model_labels", current_section.get("model_labels", {}))
            ),
            "reasoning_effort": str(
                updates.get("reasoning_effort", current_section.get("reasoning_effort", ""))
            ).strip().lower(),
            "reasoning_effort_levels": resolved_metadata["reasoning_effort_levels"],
            "max_tokens": max(
                0,
                _coerce_int(
                    updates.get("max_tokens", current_section["max_tokens"]),
                    current_section["max_tokens"],
                ),
            ),
            "thinking_budget": max(
                0,
                _coerce_int(
                    updates.get("thinking_budget", current_section["thinking_budget"]),
                    current_section["thinking_budget"],
                ),
            ),
            "proxy_mode": _normalize_proxy_mode(
                updates.get("proxy_mode", current_section["proxy_mode"]),
            ),
            "headers": dict(updates.get("headers", current_section["default_headers"])),
            "auth_header": bool(updates.get("auth_header", current_section["auth_header"])),
            **next_image,
        }
        if result["max_tokens"] <= 0:
            result["max_tokens"] = MINICODE_CAPPED_DEFAULT_MAX_TOKENS
        if result["model"] and result["model"] not in result["available_models"]:
            result["available_models"].insert(0, result["model"])
        return result

    custom_base_url = str(updates.get("base_url", current_section["base_url"])).strip()
    has_aws_config = bool(updates.get("aws") or current_section.get("aws"))
    if "base_url" in updates:
        if custom_base_url:
            validate_provider_base_url(
                custom_base_url,
                field_name="Custom provider base URL",
                required=True,
                mode=validation_mode,
            )
        elif require_base_url and not has_aws_config:
            validate_provider_base_url(
                "",
                field_name="Custom provider base URL",
                required=True,
                mode=validation_mode,
            )
    custom_model = str(updates.get("model", current_section["model"])).strip()
    custom_wire_api = normalize_custom_wire_api(
        custom_base_url,
        str(updates.get("wire_api", current_section["wire_api"])),
        current_section["wire_api"],
    )
    current_custom_wire_api = normalize_custom_wire_api(
        str(current_section.get("base_url") or custom_base_url),
        str(current_section["wire_api"]),
        "chat",
    )
    switched_to_responses = current_custom_wire_api != "responses" and custom_wire_api == "responses"
    retention_default = (
        _responses_prompt_cache_retention_default(True, "custom")
        if switched_to_responses
        else current_section["prompt_cache_retention"] if custom_wire_api == "responses" else ""
    )
    next_available = _coerce_model_list(
        updates.get("available_models", current_section["available_models"])
    )
    next_model = _select_custom_model(
        custom_model or current_section["model"],
        next_available,
    )
    capabilities_match = (
        next_model == current_section["model"]
        and custom_base_url.rstrip("/") == str(current_section["base_url"]).rstrip("/")
    )
    next_metadata = _next_model_metadata(
        updates,
        current_section,
        capabilities_match=capabilities_match,
    )
    resolved_metadata = get_provider_model_metadata(
        {
            "model": next_model,
            "model_metadata": next_metadata,
            "reasoning_effort_levels": updates.get(
                "reasoning_effort_levels",
                current_section["reasoning_effort_levels"] if capabilities_match else [],
            ),
        },
        next_model,
    )
    next_image = _next_image_settings("custom", updates, current_section)
    max_tokens_default = MINICODE_CAPPED_DEFAULT_MAX_TOKENS if custom_wire_api == "anthropic" else 0
    if "max_tokens" in updates:
        custom_max_tokens = _coerce_int(updates.get("max_tokens"), max_tokens_default)
    elif custom_wire_api == current_custom_wire_api:
        custom_max_tokens = _coerce_int(current_section.get("max_tokens"), max_tokens_default)
    else:
        custom_max_tokens = max_tokens_default
    if custom_wire_api == "anthropic" and custom_max_tokens <= 0:
        custom_max_tokens = MINICODE_CAPPED_DEFAULT_MAX_TOKENS

    result = {
        "aws": (
            updates.get("aws", current_section.get("aws"))
            if _normalize_openai_base_url(custom_base_url) == current_section["base_url"]
            and custom_wire_api == current_section["wire_api"]
            else updates.get("aws")
        ),
        "display_name": str(updates.get("display_name", current_section["display_name"])).strip(),
        "api_key": "",
        "base_url": (
            _normalize_openai_base_url(custom_base_url)
            if custom_base_url and custom_wire_api != "anthropic"
            else custom_base_url
        ),
        "model": next_model,
        "small_fast_model": str(
            updates.get("small_fast_model", current_section["small_fast_model"])
        ).strip(),
        "available_models": next_available,
        "models_source": str(updates.get("models_source", current_section.get("models_source", ""))).strip(),
        "model_metadata": next_metadata,
        "model_labels": _coerce_model_labels(
            updates.get("model_labels", current_section.get("model_labels", {}))
        ),
        "reasoning_effort": str(updates.get("reasoning_effort", current_section["reasoning_effort"])).strip(),
        "responses_reasoning_summary": str(
            updates.get(
                "responses_reasoning_summary",
                current_section["responses_reasoning_summary"],
            )
        ).strip(),
        "max_tokens": max(0, custom_max_tokens),
        "thinking_budget": max(
            0,
            _coerce_int(
                updates.get("thinking_budget", current_section["thinking_budget"]),
                current_section["thinking_budget"],
            ),
        ),
        "wire_api": custom_wire_api or current_section["wire_api"],
        "proxy_mode": _normalize_proxy_mode(
            updates.get("proxy_mode", current_section["proxy_mode"]),
        ),
        "headers": dict(updates.get("headers", current_section["default_headers"])),
        "auth_header": bool(updates.get("auth_header", current_section["auth_header"])),
        "prompt_cache_retention": (
            _normalize_prompt_cache_retention(
                updates.get("prompt_cache_retention", retention_default),
                retention_default,
            )
            if custom_wire_api == "responses"
            else ""
        ),
        "reasoning_effort_levels": resolved_metadata["reasoning_effort_levels"],
        **next_image,
    }
    if result["model"] and result["model"] not in result["available_models"]:
        result["available_models"].insert(0, result["model"])
    return result


def _build_next_oss_section(
    provider_id: str,
    updates: Mapping[str, Any],
    current_section: Mapping[str, Any],
    *,
    validation_mode: Literal["create", "edit"] = "edit",
) -> dict[str, Any]:
    from backend.llm.oss_providers import (
        OLLAMA_OSS_PROVIDER_ID,
        _SENSITIVE_HEADER_NAMES,
        normalize_model_provider_wire_api,
        resolve_oss_base_url,
    )

    default_display = "Ollama" if provider_id == OLLAMA_OSS_PROVIDER_ID else "LM Studio"
    raw_base_url = (
        str(updates.get("base_url") or "").strip()
        if "base_url" in updates
        else str(current_section.get("base_url") or "").strip()
    )
    if raw_base_url:
        raw_base_url = validate_provider_base_url(
            raw_base_url,
            field_name="Base URL",
            mode=validation_mode,
        )
    else:
        raw_base_url = resolve_oss_base_url(provider_id)
    raw_headers = (
        updates.get("headers")
        if "headers" in updates
        else dict(current_section.get("default_headers") or current_section.get("headers") or ())
    )
    clean_headers: dict[str, str] = {}
    if isinstance(raw_headers, Mapping):
        for k, v in raw_headers.items():
            clean_key = str(k or "").strip()
            if not clean_key or v is None:
                continue
            val_str = str(v)
            if any(ch in clean_key or ch in val_str for ch in ("\r", "\n", "\x00")):
                raise SettingsError(f"Header '{clean_key}' contains illegal control characters.")
            if any(ord(ch) < 32 or ch == "\x7f" or ch in " \t:" for ch in clean_key):
                raise SettingsError(f"Header name '{clean_key}' is invalid.")
            if clean_key.lower() in _SENSITIVE_HEADER_NAMES:
                if "headers" in updates:
                    raise SettingsError(
                        f"Sensitive header '{clean_key}' must not be saved in plaintext settings.json; "
                        "use `api_key` (stored in EnvVault) or `env_http_headers` instead."
                    )
                continue
            clean_headers[clean_key] = val_str
    model = (
        str(updates.get("model") or "").strip()
        if "model" in updates
        else str(current_section.get("model") or "").strip()
    )
    available_models = (
        _coerce_model_list(updates.get("available_models"))
        if "available_models" in updates
        else _coerce_model_list(current_section.get("available_models"))
    )
    if model and model not in available_models:
        available_models = [model, *available_models]
    wire_api = normalize_model_provider_wire_api(
        updates.get("wire_api") if "wire_api" in updates else current_section.get("wire_api"),
        default="responses",
    )
    proxy_mode = _normalize_proxy_mode(
        updates.get("proxy_mode") if "proxy_mode" in updates else current_section.get("proxy_mode"),
        default="inherit",
    )
    return {
        "display_name": str(
            updates.get("display_name")
            if "display_name" in updates
            else current_section.get("display_name") or default_display
        ).strip()
        or default_display,
        "base_url": raw_base_url,
        "model": model,
        "available_models": available_models,
        "models_source": str(
            updates.get("models_source")
            if "models_source" in updates
            else current_section.get("models_source") or "local"
        ).strip()
        or "local",
        "reasoning_effort": str(
            updates.get("reasoning_effort")
            if "reasoning_effort" in updates
            else current_section.get("reasoning_effort") or ""
        ).strip(),
        "wire_api": wire_api,
        "proxy_mode": proxy_mode,
        "headers": clean_headers,
        "api_key": "",
    }


def _build_next_gcp_section(
    updates: Mapping[str, Any],
    current_section: Mapping[str, Any],
    *,
    validation_mode: Literal["create", "edit"] = "edit",
) -> dict[str, Any]:
    from backend.llm.gcp import GCP_MODELS, configured, vertex_base_url
    from backend.llm.oss_providers import _SENSITIVE_HEADER_NAMES

    project_id = (
        str(updates.get("project_id") or "").strip()
        if "project_id" in updates
        else str(current_section.get("project_id") or "").strip()
    )
    location = (
        str(updates.get("location") or "").strip()
        if "location" in updates
        else str(current_section.get("location") or "").strip()
    )
    raw_base_url = (
        str(updates.get("base_url") or "").strip()
        if "base_url" in updates
        else str(current_section.get("base_url") or "").strip()
    )
    if raw_base_url:
        raw_base_url = validate_provider_base_url(
            raw_base_url,
            field_name="Base URL",
            mode=validation_mode,
        )
    validation_cfg: dict[str, Any] = {}
    if raw_base_url:
        validation_cfg["base_url"] = raw_base_url
    else:
        if project_id or "project_id" in updates:
            validation_cfg["project_id"] = project_id
        if location or "location" in updates:
            validation_cfg["location"] = location or "global"
    if validation_cfg and (raw_base_url or project_id or location or configured(validation_cfg)):
        try:
            vertex_base_url(validation_cfg)
        except ValueError as exc:
            raise SettingsError(str(exc)) from exc

    raw_headers = (
        updates.get("headers")
        if "headers" in updates
        else dict(current_section.get("headers") or ())
    )
    clean_headers: dict[str, str] = {}
    if isinstance(raw_headers, Mapping):
        for k, v in raw_headers.items():
            clean_key = str(k or "").strip()
            if not clean_key or v is None:
                continue
            val_str = str(v)
            if any(ch in clean_key or ch in val_str for ch in ("\r", "\n", "\x00")):
                raise SettingsError(f"Header '{clean_key}' contains illegal control characters.")
            if any(ord(ch) < 32 or ch == "\x7f" or ch in " \t:" for ch in clean_key):
                raise SettingsError(f"Header name '{clean_key}' is invalid.")
            if clean_key.lower() in _SENSITIVE_HEADER_NAMES:
                if "headers" in updates:
                    raise SettingsError(
                        f"Sensitive header '{clean_key}' must not be saved in plaintext settings.json."
                    )
                continue
            clean_headers[clean_key] = val_str

    model = (
        str(updates.get("model") or "").strip()
        if "model" in updates
        else str(current_section.get("model") or "").strip()
    )
    available_models = (
        _coerce_model_list(updates.get("available_models"))
        if "available_models" in updates
        else _coerce_model_list(current_section.get("available_models"))
    ) or list(GCP_MODELS)
    if model and model not in available_models:
        available_models = [model, *available_models]

    auth_mode = str(
        updates.get("auth_mode")
        if "auth_mode" in updates
        else current_section.get("auth_mode") or "adc"
    ).strip() or "adc"
    if auth_mode not in {"adc", "command", "credentials_file"}:
        raise SettingsError(f"Unsupported GCP auth_mode '{auth_mode}'.")

    credentials_path = (
        str(updates.get("credentials_path") or "").strip()
        if "credentials_path" in updates
        else str(current_section.get("credentials_path") or "").strip()
    )
    if any(ch in credentials_path for ch in ("\r", "\n", "\x00")):
        raise SettingsError("GCP credentials_path contains illegal control characters.")

    result: dict[str, Any] = {
        "display_name": str(
            updates.get("display_name")
            if "display_name" in updates
            else current_section.get("display_name") or "Google Cloud Vertex AI"
        ).strip()
        or "Google Cloud Vertex AI",
        "model": model or GCP_MODELS[0],
        "available_models": available_models,
        "auth_mode": auth_mode,
        "reasoning_effort": str(
            updates.get("reasoning_effort")
            if "reasoning_effort" in updates
            else current_section.get("reasoning_effort") or ""
        ).strip(),
        "proxy_mode": _normalize_proxy_mode(
            updates.get("proxy_mode") if "proxy_mode" in updates else current_section.get("proxy_mode"),
            default="inherit",
        ),
        "headers": clean_headers,
    }
    if project_id:
        result["project_id"] = project_id
    if location:
        result["location"] = location
    if raw_base_url:
        result["base_url"] = raw_base_url
    if credentials_path:
        result["credentials_path"] = credentials_path
    if isinstance(current_section.get("auth"), Mapping):
        result["auth"] = dict(current_section["auth"])
    return result


def _legacy_sensitive_headers(
    stored_llm: Mapping[str, Any],
    provider: str,
    profile_id: str,
    target_scope: str,
) -> dict[str, str]:
    """Migrate this slot's legacy on-disk headers, never a resolved keychain value."""
    profiles = stored_llm.get("provider_profiles")
    slot = profiles.get(profile_id) if isinstance(profiles, Mapping) else None
    if not isinstance(slot, Mapping):
        active_key = "active_custom_provider_id" if provider == "custom" else "active_provider_profile_id"
        active_id = str(stored_llm.get(active_key) or "").strip().lower()
        if active_id and active_id != profile_id and is_valid_provider_profile_id(profile_id):
            return {}
        slot = stored_llm.get(provider)
    if not isinstance(slot, Mapping) or str(slot.get("provider") or provider).strip().lower() != provider:
        return {}
    endpoint = _effective_provider_endpoint(provider, str(slot.get("base_url") or ""))
    if not target_scope or target_scope != _provider_key_scope(endpoint):
        return {}
    headers = slot.get("headers")
    return _split_sensitive_headers(headers)[1] if isinstance(headers, Mapping) else {}


@_serialized_settings_update
def save_llm_settings(
    payload: dict[str, Any],
    *,
    after_publish: Callable[[], None] | None = None,
    revoked_endpoints: list[str] | None = None,
    extra_credential_changes: (
        Mapping[str, tuple[str | None, str, str]]
        | Callable[[], Mapping[str, tuple[str | None, str, str]]]
        | None
    ) = None,
) -> dict[str, Any]:
    from backend.llm.oss_providers import (
        OSS_PROVIDER_IDS,
        get_configured_model_provider_settings,
        lookup_configured_model_provider_entry,
    )

    settings_data = _load_settings_json()
    effective_settings_for_lookup = _load_effective_settings_json()
    settings_data.pop("prompt_persona", None)
    raw_llm = settings_data.get("llm")
    stored_llm = dict(raw_llm) if isinstance(raw_llm, dict) else {}
    effective_raw_llm = _get_llm_section(settings_data)

    profiles, effective_active_custom_id = _stored_profile_entries(stored_llm)
    effective_active_profile_id = str(stored_llm.get("active_provider_profile_id") or "").strip().lower()
    if effective_active_profile_id not in profiles:
        effective_active_profile_id = ""
    had_default_custom = bool(
        effective_active_custom_id
        or (isinstance(stored_llm.get("custom"), Mapping) and _has_meaningful_provider_config(stored_llm.get("custom")))
    )

    raw_provider = payload.get("provider")
    raw_profile_mode = str(payload.get("profile_mode") or "").strip().lower()
    raw_validation_mode = payload.get("validation_mode")

    section_updates_by_provider = {
        "openai": dict(payload.get("openai")) if isinstance(payload.get("openai"), dict) and payload.get("openai") else {},
        "anthropic": dict(payload.get("anthropic")) if isinstance(payload.get("anthropic"), dict) and payload.get("anthropic") else {},
        "custom": dict(payload.get("custom")) if isinstance(payload.get("custom"), dict) and payload.get("custom") else {},
    }
    oss_updates_by_provider = {
        oss_id: dict(payload.get(oss_id))
        if isinstance(payload.get(oss_id), dict) and payload.get(oss_id)
        else {}
        for oss_id in ("ollama", "lmstudio")
    }
    gcp_updates = dict(payload.get("gcp")) if isinstance(payload.get("gcp"), dict) and payload.get("gcp") else {}

    requested_profile_id = str(payload.get("profile_id") or "").strip().lower()
    if not requested_profile_id:
        for upd in section_updates_by_provider.values():
            if upd.get("profile_id"):
                requested_profile_id = str(upd.get("profile_id") or "").strip().lower()
                break

    custom_mp_provider_id = ""
    if raw_provider is not None and str(raw_provider).strip().lower() not in BUILTIN_PROVIDERS:
        clean_raw = str(raw_provider).strip().lower()
        if clean_raw in profiles:
            if not requested_profile_id:
                requested_profile_id = clean_raw
            raw_provider = profiles[clean_raw]["provider"]
        else:
            matched_mp = lookup_configured_model_provider_entry(
                str(raw_provider),
                effective_settings_for_lookup,
            )
            if matched_mp is not None:
                custom_mp_provider_id = matched_mp[0]
    current_base_provider = get_llm_provider(settings_data)
    if custom_mp_provider_id:
        requested_base_provider = custom_mp_provider_id
    elif raw_provider is not None:
        requested_base_provider = _normalize_provider(str(raw_provider))
    else:
        requested_base_provider = current_base_provider

    next_llm = dict(stored_llm)
    next_llm["provider_history"] = _llm_history(settings_data)
    if (
        not str(stored_llm.get("legacy_custom_provider_id") or "").strip()
        and not stored_llm.get("provider_profiles")
        and effective_active_custom_id
    ):
        next_llm["legacy_custom_provider_id"] = effective_active_custom_id

    # 记录本轮发生凭据或配置更新的目标档案/槽位: (base_provider, profile_id, next_section, current_section, updates, is_default_slot)
    updated_targets: list[tuple[str, str, dict[str, Any], Mapping[str, Any], Mapping[str, Any], bool]] = []
    saved_profile_id = ""

    if raw_profile_mode in {"create", "edit", "activate"}:
        submitted_pairs = [(bp, upd) for bp, upd in section_updates_by_provider.items() if upd]
        submitted_oss_pairs = [(bp, upd) for bp, upd in oss_updates_by_provider.items() if upd]
        submitted_gcp = bool(gcp_updates)
        if len(submitted_pairs) + len(submitted_oss_pairs) + (1 if submitted_gcp else 0) > 1:
            raise SettingsError("Only one provider profile may be updated per profile operation.")
        if submitted_gcp or (
            raw_profile_mode == "activate"
            and not submitted_pairs
            and not submitted_oss_pairs
            and (requested_base_provider == "gcp" or requested_profile_id == "gcp")
        ):
            if submitted_gcp:
                current_gcp = (
                    dict(stored_llm.get("gcp"))
                    if isinstance(stored_llm.get("gcp"), Mapping)
                    else {}
                )
                next_gcp = _build_next_gcp_section(
                    gcp_updates,
                    current_gcp,
                    validation_mode=_resolve_url_validation_mode(raw_validation_mode, current_gcp),
                )
                next_llm["gcp"] = next_gcp
            saved_profile_id = "gcp"
            if raw_provider is not None or raw_profile_mode == "activate":
                next_llm["provider"] = "gcp"
                next_llm.pop("active_provider_profile_id", None)
            else:
                next_llm["provider"] = stored_llm.get("provider", current_base_provider)
        elif submitted_oss_pairs or (
            raw_profile_mode == "activate"
            and not submitted_pairs
            and (
                requested_base_provider in OSS_PROVIDER_IDS
                or requested_profile_id in OSS_PROVIDER_IDS
                or bool(custom_mp_provider_id)
            )
        ):
            if submitted_oss_pairs:
                oss_id, oss_upd = submitted_oss_pairs[0]
                current_oss = get_configured_model_provider_settings(
                    oss_id, settings_data, resolve_credentials=False
                ) or {}
                raw_saved = effective_raw_llm.get(oss_id) if isinstance(effective_raw_llm.get(oss_id), dict) else {}
                next_oss = _build_next_oss_section(
                    oss_id,
                    oss_upd,
                    current_oss,
                    validation_mode=_resolve_url_validation_mode(raw_validation_mode, raw_saved),
                )
                next_llm[oss_id] = next_oss
                saved_profile_id = oss_id
                if raw_provider is not None or raw_profile_mode == "activate":
                    next_llm["provider"] = oss_id
                    next_llm.pop("active_provider_profile_id", None)
                else:
                    next_llm["provider"] = stored_llm.get("provider", current_base_provider)
                updated_targets.append((oss_id, oss_id, next_oss, current_oss, oss_upd, True))
            else:
                target_oss_or_mp = (
                    requested_profile_id
                    if requested_profile_id in OSS_PROVIDER_IDS
                    else requested_base_provider
                )
                next_llm["provider"] = target_oss_or_mp
                next_llm.pop("active_provider_profile_id", None)
                saved_profile_id = target_oss_or_mp
        elif raw_profile_mode == "create":
            if not submitted_pairs:
                raise SettingsError("Creating a provider profile requires configuration fields.")
            section_provider, updates = submitted_pairs[0]
            current_section = _empty_provider_baseline(section_provider)
            validation_mode = _resolve_url_validation_mode(raw_validation_mode, {})
            if section_provider == "custom" or (
                isinstance(stored_llm.get(section_provider), Mapping)
                and _has_meaningful_provider_config(stored_llm.get(section_provider))
            ):
                target_profile_id = generate_provider_profile_id(
                    profiles.keys(),
                    display_name=str(updates.get("display_name") or ""),
                    base_url=str(updates.get("base_url") or ""),
                    base_provider=section_provider,
                )
            else:
                target_profile_id = section_provider
            next_section = _build_next_section_for_provider(
                section_provider,
                updates,
                current_section,
                validation_mode=validation_mode,
                require_base_url=(section_provider == "custom"),
            )
            saved_profile_id = target_profile_id
            if is_valid_provider_profile_id(target_profile_id):
                profiles[target_profile_id] = _serialize_stored_profile(section_provider, next_section)
            activate_new = raw_provider is not None
            is_default_slot = False
            if activate_new:
                next_llm["provider"] = section_provider
                if section_provider == "custom":
                    next_llm["active_custom_provider_id"] = target_profile_id
                    next_llm["custom"] = next_section
                    effective_active_custom_id = target_profile_id
                    is_default_slot = True
                elif is_valid_provider_profile_id(target_profile_id):
                    next_llm["active_provider_profile_id"] = target_profile_id
                    next_llm[section_provider] = next_section
                    effective_active_profile_id = target_profile_id
                    is_default_slot = True
                else:
                    next_llm.pop("active_provider_profile_id", None)
                    next_llm[section_provider] = next_section
                    is_default_slot = True
            elif section_provider == "custom" and not had_default_custom:
                next_llm["provider"] = next_llm.get("provider") or "custom"
                next_llm["active_custom_provider_id"] = target_profile_id
                next_llm["custom"] = next_section
                effective_active_custom_id = target_profile_id
                is_default_slot = True
            elif target_profile_id == section_provider:
                next_llm[section_provider] = next_section
                is_default_slot = True
            else:
                next_llm["provider"] = stored_llm.get("provider", current_base_provider)
                if effective_active_custom_id:
                    next_llm["active_custom_provider_id"] = effective_active_custom_id
            updated_targets.append((section_provider, target_profile_id, next_section, current_section, updates, is_default_slot))

        elif raw_profile_mode == "edit":
            if not submitted_pairs:
                raise SettingsError("Editing a provider profile requires configuration fields.")
            section_provider, updates = submitted_pairs[0]
            if requested_profile_id in profiles:
                target_profile_id = requested_profile_id
                existing_profile = profiles[target_profile_id]
                existing_base = str(existing_profile.get("provider") or section_provider)
                current_section = _normalize_provider_profile_section(
                    existing_base,
                    existing_profile,
                    profile_id=target_profile_id,
                    resolve_credentials=True,
                )
                validation_mode = _resolve_url_validation_mode(raw_validation_mode, existing_profile)
                next_section = _build_next_section_for_provider(
                    section_provider,
                    updates,
                    current_section,
                    validation_mode=validation_mode,
                    require_base_url=(section_provider == "custom" and (raw_provider == "custom" or target_profile_id == effective_active_custom_id)),
                )
                profiles[target_profile_id] = _serialize_stored_profile(section_provider, next_section)
                saved_profile_id = target_profile_id
                was_active_custom = target_profile_id == effective_active_custom_id
                was_active_profile = target_profile_id == effective_active_profile_id
                is_default_slot = False
                if raw_provider is not None:
                    next_llm["provider"] = section_provider
                if (section_provider == "custom" and (was_active_custom or raw_provider == "custom")):
                    next_llm["active_custom_provider_id"] = target_profile_id
                    next_llm["custom"] = next_section
                    effective_active_custom_id = target_profile_id
                    is_default_slot = True
                elif (section_provider in {"openai", "anthropic"} and (was_active_profile or raw_provider == section_provider)):
                    next_llm["active_provider_profile_id"] = target_profile_id
                    next_llm[section_provider] = next_section
                    effective_active_profile_id = target_profile_id
                    is_default_slot = True
                else:
                    if was_active_custom and section_provider != "custom":
                        next_llm["active_custom_provider_id"] = ""
                        next_llm.pop("custom", None)
                    elif was_active_profile and section_provider != existing_base:
                        next_llm.pop("active_provider_profile_id", None)
                next_llm["provider"] = next_llm.get("provider") or stored_llm.get("provider", current_base_provider)
                updated_targets.append((section_provider, target_profile_id, next_section, current_section, updates, is_default_slot))
            else:
                if requested_profile_id and is_valid_provider_profile_id(requested_profile_id):
                    raise SettingsError(
                        f"Provider profile '{requested_profile_id}' does not exist or was deleted; "
                        "refresh settings before saving."
                    )
                builtin_current = (
                    get_openai_settings(settings_data)
                    if section_provider == "openai"
                    else get_anthropic_settings(settings_data)
                    if section_provider == "anthropic"
                    else get_custom_settings(settings_data)
                )
                raw_saved = effective_raw_llm.get(section_provider) if isinstance(effective_raw_llm.get(section_provider), dict) else {}
                validation_mode = _resolve_url_validation_mode(raw_validation_mode, raw_saved)
                next_section = _build_next_section_for_provider(
                    section_provider,
                    updates,
                    builtin_current,
                    validation_mode=validation_mode,
                    require_base_url=(section_provider == "custom" and requested_base_provider == "custom"),
                )
                target_profile_id = section_provider
                if section_provider == "custom":
                    target_profile_id = (
                        requested_profile_id
                        if is_valid_provider_profile_id(requested_profile_id)
                        else generate_provider_profile_id(
                            profiles.keys(),
                            display_name=str(next_section.get("display_name") or ""),
                            base_url=str(next_section.get("base_url") or ""),
                            base_provider="custom",
                        )
                    )
                    profiles[target_profile_id] = _serialize_stored_profile("custom", next_section)
                    next_llm["active_custom_provider_id"] = target_profile_id
                    effective_active_custom_id = target_profile_id
                else:
                    if stored_llm.get("active_provider_profile_id") in profiles and profiles[stored_llm["active_provider_profile_id"]].get("provider") == section_provider:
                        next_llm.pop("active_provider_profile_id", None)
                saved_profile_id = target_profile_id
                next_llm[section_provider] = next_section
                next_llm["provider"] = section_provider if raw_provider is not None else stored_llm.get("provider", current_base_provider)
                updated_targets.append((section_provider, target_profile_id, next_section, builtin_current, updates, True))

        else:  # activate
            if requested_profile_id in profiles:
                existing_profile = profiles[requested_profile_id]
                existing_base = str(existing_profile.get("provider") or (submitted_pairs[0][0] if submitted_pairs else "custom"))
                section_provider = submitted_pairs[0][0] if submitted_pairs else existing_base
                updates = submitted_pairs[0][1] if submitted_pairs else {}
                current_section = _normalize_provider_profile_section(
                    existing_base,
                    existing_profile,
                    profile_id=requested_profile_id,
                    resolve_credentials=True,
                )
                if updates:
                    validation_mode = _resolve_url_validation_mode(raw_validation_mode, existing_profile)
                    next_section = _build_next_section_for_provider(
                        section_provider,
                        updates,
                        current_section,
                        validation_mode=validation_mode,
                        require_base_url=(section_provider == "custom"),
                    )
                    profiles[requested_profile_id] = _serialize_stored_profile(section_provider, next_section)
                else:
                    next_section = _serialize_stored_profile(section_provider, current_section)
                saved_profile_id = requested_profile_id
                next_llm["provider"] = section_provider
                if section_provider == "custom":
                    next_llm["active_custom_provider_id"] = requested_profile_id
                    next_llm["custom"] = next_section
                    effective_active_custom_id = requested_profile_id
                    if stored_llm.get("active_provider_profile_id"):
                        next_llm.pop("active_provider_profile_id", None)
                else:
                    next_llm["active_provider_profile_id"] = requested_profile_id
                    next_llm[section_provider] = next_section
                    effective_active_profile_id = requested_profile_id
                updated_targets.append((section_provider, requested_profile_id, next_section, current_section, updates, True))
            else:
                if requested_profile_id and is_valid_provider_profile_id(requested_profile_id):
                    raise SettingsError(
                        f"Provider profile '{requested_profile_id}' does not exist or was deleted; "
                        "refresh settings before saving."
                    )
                target_bp = requested_profile_id if requested_profile_id in {"openai", "anthropic", "custom"} else requested_base_provider
                if submitted_pairs:
                    target_bp, updates = submitted_pairs[0]
                else:
                    updates = {}
                builtin_current = (
                    get_openai_settings(settings_data)
                    if target_bp == "openai"
                    else get_anthropic_settings(settings_data)
                    if target_bp == "anthropic"
                    else get_custom_settings(settings_data)
                )
                if updates:
                    raw_saved = effective_raw_llm.get(target_bp) if isinstance(effective_raw_llm.get(target_bp), dict) else {}
                    next_section = _build_next_section_for_provider(
                        target_bp,
                        updates,
                        builtin_current,
                        validation_mode=_resolve_url_validation_mode(raw_validation_mode, raw_saved),
                        require_base_url=(target_bp == "custom"),
                    )
                    next_llm[target_bp] = next_section
                else:
                    next_section = builtin_current
                if target_bp == "custom":
                    if not effective_active_custom_id and _has_meaningful_provider_config(next_section):
                        effective_active_custom_id = generate_provider_profile_id(
                            profiles.keys(),
                            display_name=str(next_section.get("display_name") or ""),
                            base_url=str(next_section.get("base_url") or ""),
                            base_provider="custom",
                        )
                    if effective_active_custom_id:
                        profiles[effective_active_custom_id] = _serialize_stored_profile("custom", next_section)
                        next_llm["active_custom_provider_id"] = effective_active_custom_id
                        saved_profile_id = effective_active_custom_id
                    target_id = effective_active_custom_id or "custom"
                else:
                    next_llm.pop("active_provider_profile_id", None)
                    target_id = target_bp
                    saved_profile_id = target_id
                next_llm["provider"] = target_bp
                updated_targets.append((target_bp, target_id, next_section, builtin_current, updates, True))
    else:
        # 向后兼容遗留调用方（未传 profile_mode / profile_id）
        current_by_bp = {
            "openai": get_openai_settings(settings_data),
            "anthropic": get_anthropic_settings(settings_data),
            "custom": get_custom_settings(settings_data),
        }
        next_llm["provider"] = requested_base_provider
        if requested_profile_id in profiles and len([u for u in section_updates_by_provider.values() if u]) <= 1:
            # 传入了显式 profile_id 且未传 profile_mode（例如 apply_llm_config_update）
            for bp, updates in section_updates_by_provider.items():
                if not updates:
                    continue
                existing_profile = profiles[requested_profile_id]
                current_section = _normalize_provider_profile_section(
                    str(existing_profile.get("provider") or bp),
                    existing_profile,
                    profile_id=requested_profile_id,
                    resolve_credentials=True,
                )
                next_section = _build_next_section_for_provider(
                    bp,
                    updates,
                    current_section,
                    validation_mode=_resolve_url_validation_mode(raw_validation_mode, existing_profile),
                    require_base_url=(bp == "custom"),
                )
                profiles[requested_profile_id] = _serialize_stored_profile(bp, next_section)
                saved_profile_id = requested_profile_id
                is_default_slot = (
                    (bp == "custom" and requested_profile_id == effective_active_custom_id)
                    or (bp in {"openai", "anthropic"} and requested_profile_id == effective_active_profile_id)
                    or raw_provider is not None
                )
                if is_default_slot:
                    next_llm[bp] = next_section
                    if bp == "custom":
                        next_llm["active_custom_provider_id"] = requested_profile_id
                        effective_active_custom_id = requested_profile_id
                    else:
                        next_llm["active_provider_profile_id"] = requested_profile_id
                else:
                    next_llm["provider"] = stored_llm.get("provider", current_base_provider)
                updated_targets.append((bp, requested_profile_id, next_section, current_section, updates, is_default_slot))
        else:
            next_sections: dict[str, dict[str, Any]] = {}
            for section_provider in ("openai", "anthropic", "custom"):
                updates = section_updates_by_provider[section_provider]
                current_section = current_by_bp[section_provider]
                raw_saved = effective_raw_llm.get(section_provider) if isinstance(effective_raw_llm.get(section_provider), dict) else {}
                next_section = _build_next_section_for_provider(
                    section_provider,
                    updates,
                    current_section,
                    validation_mode=_resolve_url_validation_mode(raw_validation_mode, raw_saved),
                    require_base_url=(section_provider == "custom" and requested_base_provider == "custom"),
                )
                next_sections[section_provider] = next_section
                if updates:
                    next_llm[section_provider] = next_section
                    if section_provider == "custom":
                        new_url = str(next_section.get("base_url") or "").strip()
                        matched_pid = (
                            _matching_profile_id_by_endpoint(
                                profiles,
                                base_provider="custom",
                                base_url=new_url,
                                model=str(next_section.get("model") or ""),
                            )
                            if "base_url" in updates
                            else effective_active_custom_id
                        )
                        if not matched_pid or matched_pid not in profiles:
                            if effective_active_custom_id and not _has_meaningful_provider_config(stored_llm.get("custom")):
                                matched_pid = effective_active_custom_id
                            else:
                                matched_pid = generate_provider_profile_id(
                                    profiles.keys(),
                                    display_name=str(next_section.get("display_name") or ""),
                                    base_url=new_url,
                                    base_provider="custom",
                                )
                        profiles[matched_pid] = _serialize_stored_profile("custom", next_section)
                        next_llm["active_custom_provider_id"] = matched_pid
                        effective_active_custom_id = matched_pid
                        saved_profile_id = matched_pid
                        updated_targets.append(("custom", matched_pid, next_section, current_section, updates, True))
                    else:
                        if stored_llm.get("active_provider_profile_id"):
                            next_llm.pop("active_provider_profile_id", None)
                        updated_targets.append((section_provider, section_provider, next_section, current_section, updates, True))
                else:
                    stored_section = next_llm.get(section_provider)
                    if isinstance(stored_section, dict):
                        preserved_section = dict(stored_section)
                        preserved_section["api_key"] = ""
                        preserved_section["image_api_key"] = ""
                        next_llm[section_provider] = preserved_section
                    else:
                        next_llm.pop(section_provider, None)

            for oss_id in ("ollama", "lmstudio"):
                oss_upd = oss_updates_by_provider[oss_id]
                if oss_upd:
                    current_oss = get_configured_model_provider_settings(
                        oss_id, settings_data, resolve_credentials=False
                    ) or {}
                    raw_saved = effective_raw_llm.get(oss_id) if isinstance(effective_raw_llm.get(oss_id), dict) else {}
                    next_oss = _build_next_oss_section(
                        oss_id,
                        oss_upd,
                        current_oss,
                        validation_mode=_resolve_url_validation_mode(raw_validation_mode, raw_saved),
                    )
                    next_llm[oss_id] = next_oss
                    if not saved_profile_id and requested_base_provider == oss_id:
                        saved_profile_id = oss_id
                    updated_targets.append((oss_id, oss_id, next_oss, current_oss, oss_upd, True))
            if gcp_updates:
                current_gcp = (
                    dict(stored_llm.get("gcp"))
                    if isinstance(stored_llm.get("gcp"), Mapping)
                    else {}
                )
                next_gcp = _build_next_gcp_section(
                    gcp_updates,
                    current_gcp,
                    validation_mode=_resolve_url_validation_mode(raw_validation_mode, current_gcp),
                )
                next_llm["gcp"] = next_gcp
                if not saved_profile_id and requested_base_provider == "gcp":
                    saved_profile_id = "gcp"
            if requested_base_provider == "gcp" or requested_base_provider in OSS_PROVIDER_IDS or custom_mp_provider_id:
                next_llm.pop("active_provider_profile_id", None)
            if not updated_targets and raw_provider is not None:
                active_section = next_sections.get(requested_base_provider)
                if active_section is not None:
                    upsert_pid = effective_active_custom_id if requested_base_provider == "custom" else requested_base_provider
                    _upsert_llm_history(settings_data, requested_base_provider, active_section, profile_id=upsert_pid)

    # 统一清洗所有保留槽位与 profiles 注册表，保证密钥永不写盘
    for builtin_slot in ("openai", "anthropic", "custom", "ollama", "lmstudio"):
        if builtin_slot in next_llm and isinstance(next_llm[builtin_slot], dict):
            next_llm[builtin_slot]["api_key"] = ""
            if "image_api_key" in next_llm[builtin_slot] or builtin_slot in ("openai", "anthropic", "custom"):
                next_llm[builtin_slot]["image_api_key"] = ""
    if profiles:
        next_llm["provider_profiles"] = {
            pid: _serialize_stored_profile(str(entry.get("provider") or "custom"), entry)
            for pid, entry in profiles.items()
        }
    elif "provider_profiles" in stored_llm:
        next_llm.pop("provider_profiles", None)

    # 先校验所有待写头格式，再将敏感凭据头剥离到 EnvVault，保证 settings.json 绝不落盘明文凭据头
    settings_data["llm"] = next_llm
    get_llm_settings_payload(settings_data)

    credential_changes: dict[str, tuple[str | None, str, str]] = {}
    scope_changes: list[tuple[dict[str, str], str, str | None]] = []
    for section_provider, target_profile_id, section, current_section, updates, is_default_slot in updated_targets:
        if updates:
            section_endpoint = _effective_provider_endpoint(section_provider, str(section["base_url"]))
            current_endpoint = _effective_provider_endpoint(section_provider, str(current_section["base_url"]))
            target_scope = _provider_key_scope(section_endpoint)
            if section_provider in {"openai", "anthropic", "custom"}:
                raw_section_headers = section.get("headers") if isinstance(section.get("headers"), Mapping) else {}
                public_headers, sensitive_headers = _split_sensitive_headers(raw_section_headers)
                section["headers"] = public_headers
                if target_profile_id in profiles and isinstance(profiles[target_profile_id], dict):
                    profiles[target_profile_id]["headers"] = dict(public_headers)
                header_vault_key = _sensitive_headers_vault_name(
                    section_provider,
                    str(section["base_url"]),
                    profile_id=target_profile_id if is_valid_provider_profile_id(target_profile_id) else "",
                )
                if "headers" not in updates:
                    # Metadata updates inherit resolved request headers. Leave
                    # vaulted values in place, never copy them to a new URL.
                    sensitive_headers = _legacy_sensitive_headers(
                        stored_llm, section_provider, target_profile_id, target_scope
                    )
                if sensitive_headers:
                    credential_changes[header_vault_key] = (
                        json.dumps(sensitive_headers, ensure_ascii=False),
                        f"{section_provider} sensitive custom headers",
                        "provider_auth",
                    )
                elif "headers" in updates:
                    prev_sensitive = _split_sensitive_headers(current_section.get("default_headers") or ())[1]
                    if prev_sensitive:
                        credential_changes[header_vault_key] = (None, "", "provider_auth")

            builtin_slot_entry = (
                next_llm.get(section_provider)
                if section_provider in {"openai", "anthropic"}
                and isinstance(next_llm.get(section_provider), Mapping)
                else stored_llm.get(section_provider)
                if section_provider in {"openai", "anthropic"}
                and isinstance(stored_llm.get(section_provider), Mapping)
                else None
            )
            builtin_shares_scope = bool(
                target_scope
                and section_provider in {"openai", "anthropic"}
                and is_valid_provider_profile_id(target_profile_id)
                and (
                    (
                        isinstance(builtin_slot_entry, Mapping)
                        and _provider_key_scope(
                            _effective_provider_endpoint(
                                section_provider,
                                str(builtin_slot_entry.get("base_url") or ""),
                            )
                        )
                        == target_scope
                    )
                    or (
                        builtin_slot_entry is None
                        and _provider_key_scope(_effective_provider_endpoint(section_provider, "")) == target_scope
                    )
                )
            )
            shared_with_other_profile = bool(
                target_scope
                and is_valid_provider_profile_id(target_profile_id)
                and (
                    builtin_shares_scope
                    or any(
                        other_pid != target_profile_id
                        and str(other.get("provider") or "") == section_provider
                        and _provider_key_scope(
                            _effective_provider_endpoint(
                                section_provider,
                                str(other.get("base_url") or ""),
                            )
                        )
                        == target_scope
                        for other_pid, other in profiles.items()
                    )
                )
            )
            api_key = str(updates.get("api_key") or "").strip()
            if _is_api_key_replacement(api_key):
                existing_key = _profile_api_key(
                    section_provider,
                    str(section["base_url"]),
                    profile_id=target_profile_id,
                )
                if revoked_endpoints is not None and section_endpoint and api_key != existing_key:
                    revoked_endpoints.append(section_endpoint)
                changes, scopes = _profile_credential_changes(
                    target_profile_id,
                    section_provider,
                    api_key,
                    str(section["base_url"]),
                    write_endpoint_compat=not shared_with_other_profile,
                    write_global_compat=is_default_slot and not shared_with_other_profile,
                )
                credential_changes.update(changes)
                scope_changes.extend(scopes)

            image_key = str(updates.get("image_api_key") or "").strip()
            if _is_api_key_replacement(image_key):
                image_url = str(section["image_base_url"])
                image_endpoint = _effective_provider_endpoint(section_provider, image_url)
                existing_image_key = _profile_image_api_key(
                    section_provider,
                    image_url,
                    profile_id=target_profile_id,
                )
                if revoked_endpoints is not None and image_endpoint and image_key != existing_image_key:
                    revoked_endpoints.append(image_endpoint)
                image_scope = _provider_key_scope(image_url)
                builtin_shares_image_scope = bool(
                    image_scope
                    and section_provider in {"openai", "anthropic"}
                    and is_valid_provider_profile_id(target_profile_id)
                    and isinstance(builtin_slot_entry, Mapping)
                    and _provider_key_scope(str(builtin_slot_entry.get("image_base_url") or "")) == image_scope
                )
                shared_image_scope = bool(
                    image_scope
                    and is_valid_provider_profile_id(target_profile_id)
                    and (
                        builtin_shares_image_scope
                        or any(
                            other_pid != target_profile_id
                            and str(other.get("provider") or "") == section_provider
                            and _provider_key_scope(str(other.get("image_base_url") or "")) == image_scope
                            for other_pid, other in profiles.items()
                        )
                    )
                )
                changes, scopes = _profile_credential_changes(
                    target_profile_id,
                    section_provider,
                    image_key,
                    image_url,
                    image=True,
                    write_endpoint_compat=not shared_image_scope,
                    write_global_compat=False,
                )
                credential_changes.update(changes)
                scope_changes.extend(scopes)

            if revoked_endpoints is not None and (
                dict(section.get("headers") or {}) != _split_sensitive_headers(current_section.get("default_headers") or ())[0]
                or ("headers" in updates and _split_sensitive_headers(updates.get("headers") or {})[1] != _split_sensitive_headers(current_section.get("default_headers") or ())[1])
                or section.get("auth_header") != current_section.get("auth_header")
                or section.get("proxy_mode") != current_section.get("proxy_mode")
                or section.get("aws") != current_section.get("aws")
                or str(section.get("wire_api") or "") != str(current_section.get("wire_api") or "")
            ):
                for affected in (current_endpoint, section_endpoint):
                    if affected and affected not in revoked_endpoints:
                        revoked_endpoints.append(affected)

        if section_provider not in OSS_PROVIDER_IDS:
            _upsert_llm_history(
                settings_data,
                section_provider,
                section,
                profile_id=target_profile_id if is_valid_provider_profile_id(target_profile_id) else "",
            )

    # 迁移并清洗任何遗留在内置槽位 / profiles / history 中的明文敏感请求头
    for builtin_slot in ("openai", "anthropic", "custom"):
        slot_data = next_llm.get(builtin_slot)
        if isinstance(slot_data, dict) and isinstance(slot_data.get("headers"), Mapping):
            pub_h, sens_h = _split_sensitive_headers(slot_data["headers"])
            if sens_h:
                slot_data["headers"] = pub_h
                h_key = _sensitive_headers_vault_name(builtin_slot, str(slot_data.get("base_url") or ""))
                credential_changes.setdefault(
                    h_key,
                    (json.dumps(sens_h, ensure_ascii=False), f"{builtin_slot} sensitive custom headers", "provider_auth"),
                )
    if isinstance(next_llm.get("provider_profiles"), Mapping):
        previous_profiles = stored_llm.get("provider_profiles")
        handled = {pid for _, pid, _, _, updates, _ in updated_targets if updates}
        for pid, entry in next_llm["provider_profiles"].items():
            if isinstance(entry, dict) and isinstance(entry.get("headers"), Mapping):
                pub_h, sens_h = _split_sensitive_headers(entry["headers"])
                ep = str(entry.get("provider") or "custom")
                base_url = str(entry.get("base_url") or "")
                if (
                    not sens_h and pid not in handled
                    and isinstance(previous_profiles, Mapping) and pid in previous_profiles
                ):
                    # Serialization has already stripped untouched profiles.
                    # Migrate the original slot before publishing the new file.
                    scope = _provider_key_scope(_effective_provider_endpoint(ep, base_url))
                    sens_h = _legacy_sensitive_headers(stored_llm, ep, pid, scope)
                if sens_h:
                    entry["headers"] = pub_h
                    h_key = _sensitive_headers_vault_name(ep, base_url, profile_id=pid)
                    credential_changes.setdefault(
                        h_key,
                        (json.dumps(sens_h, ensure_ascii=False), f"{ep} sensitive custom headers", "provider_auth"),
                    )
    if isinstance(next_llm.get("provider_history"), list):
        for entry in next_llm["provider_history"]:
            if isinstance(entry, dict) and isinstance(entry.get("headers"), Mapping):
                pub_h, sens_h = _split_sensitive_headers(entry["headers"])
                if sens_h:
                    entry["headers"] = pub_h
    if extra_credential_changes is not None:
        resolved_extra = (
            extra_credential_changes()
            if callable(extra_credential_changes)
            else extra_credential_changes
        )
        if resolved_extra:
            credential_changes.update(resolved_extra)

    committed = _commit_credential_changes(credential_changes, scope_changes, settings_data, after_publish)
    if isinstance(committed, dict) and saved_profile_id:
        committed["saved_profile_id"] = saved_profile_id
    return committed
