"""Conversation-owned MiniCode model/provider runtime.

Each conversation generation owns an isolated runtime, validates queued
provider registrations, and publishes the complete generation atomically.
Retiring an old generation cannot remove a same-named provider from the
currently published generation.
"""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import math
import os
import threading
import time
from copy import deepcopy
from collections.abc import Callable, Mapping, Sequence
from dataclasses import replace
from functools import partial
from pathlib import Path
from typing import Any

from backend.config import (
    get_active_provider_id,
    get_anthropic_settings,
    get_custom_settings,
    get_openai_settings,
    get_provider_profiles,
    resolve_context_window_details,
)
from backend.llm.reasoning_effort import normalize_reasoning_effort, reasoning_effort_wire_value, reasoning_effort_wire_map
from backend.llm.source_context_metadata import source_context_metadata
from backend.llm.model_metadata import source_guardian_model_metadata, source_model_metadata_source
from backend.llm.model_selection import (
    apply_model_thinking_level,
    clamp_model_thinking_level,
    config_with_model_budget,
    default_model_thinking_level,
    model_thinking_levels,
)
from backend.llm.provider_contracts import (
    ModelDefinition,
    ModelOrigin,
    TokenBudgetAuthContext,
    ProviderAdapterSpec,
    ProviderDefinition,
    ProviderRegistrationError,
    UnsupportedProviderCapabilityError,
    copy_model_info_metadata,
    is_model_info_i64,
    normalize_tool_mode,
)
from backend.llm.model_runtime_definitions import (
    DEFAULT_CONTEXT_WINDOW,
    DEFAULT_MAX_OUTPUT_TOKENS,
    SUPPORTED_REASONING_LEVELS,
    _AttributeMapping,
    _DEFAULT_MODELS_CONFIG_FILE,
    _EXTENSION_OVERRIDE_UNSET,
    _MAX_MODELS_CONFIG_BYTES,
    _ProviderAuthContext,
    _ProviderModelsStore,
    _as_mapping,
    _call_with_optional_signal,
    clear_api_key_cache,
    _clean_text,
    _config_value_env_names,
    _config_value_is_configured,
    _declared_boolean,
    _declared_optional_boolean,
    _declared_finite_number,
    _declared_model_reasoning,
    _extension_model_extra,
    _merge_headers,
    _merge_model_cost,
    _minicode_network_allowed,
    _normalize_api,
    _provider_member,
    _reject_duplicate_json_keys,
    _reject_noncanonical_fields,
    _resolved_config_environment,
    _signal_is_aborted,
    _strip_json_comments,
    _validate_model_cost,
    _validate_model_input,
    _validate_thinking_level_map,
    _validated_header_pair,
    _api_key_config,
    _base_model,
    _native_catalog_model,
    _native_bundled_model_catalog,
    _native_fallback_model_info,
    _load_base_providers,
    _matching_model_definition,
    _normalize_api_key_credential,
    _normalize_auth_check,
    _normalize_model_auth,
    _normalize_oauth_credentials,
    _normalize_provider_env,
    _oauth_config,
    _oauth_method,
    _provider_credential_payload,
    resolve_config_value,
)


def _declared_model_info_i64(value: Any, *, field: str, optional: bool = True) -> int | None:
    """Deserialize native limits without applying the host output-token policy."""
    if value is None and optional:
        return None
    if not is_model_info_i64(value):
        raise ProviderRegistrationError(f"{field} must be a signed 64-bit integer")
    return value


class ModelRuntime:
    """Provider composition owner for one conversation extension generation."""

    def __init__(
        self,
        *,
        on_change: Callable[["ModelRuntime", str, str], Any] | None = None,
        models_store: Any | None = None,
        models_path: str | Path | None = None,
        provider_configs: Mapping[str, Any] | None = None,
        settings_snapshot: Mapping[str, Any] | None = None,
        cwd: Path | None = None,
        network_policy=None,
        native_catalog_initialize: bool = True,
        native_models_cache: Any | None = None,
    ) -> None:
        self._extension_providers: dict[str, dict[str, Any]] = {}
        self._refreshed_extension_models: dict[str, tuple[Any, ...]] = {}
        self._on_change = on_change
        self._active = True
        self._revision = 0
        self._adapter_models: dict[tuple[str, str], ModelDefinition] = {}
        self._adapter_model_source_ids: dict[str, str] = {}
        self._dynamic_refresh_epoch = 0
        self._dynamic_refresh_task: asyncio.Task[None] | None = None
        self._dynamic_refresh_provider_generations: dict[str, int] = {}
        self._dynamic_refresh_guard = threading.RLock()
        self._errors: dict[str, str | Exception] = {}
        self._composition_errors: dict[str, str] = {}
        self._availability_error: str | None = None
        self._config_error: str | None = None
        self._resolved_api_key_auth: dict[str, dict[str, Any] | None] = {}
        self._api_key_auth_status: dict[str, dict[str, Any] | None] = {}
        self._resolved_oauth_auth: dict[str, dict[str, Any]] = {}
        self._resolved_auth_credential: dict[str, dict[str, Any] | None] = {}
        # Model modifiers use the credential captured by the most recent
        # provider refresh so catalog publication remains transactional.
        self._oauth_model_credentials: dict[str, dict[str, Any]] = {}
        self._oauth_refresh_locks: dict[str, asyncio.Lock] = {}
        self._api_key_resolution_locks: dict[str, asyncio.Lock] = {}
        self._provider_generations: dict[str, int] = {}
        self._auth_lock_guard = threading.RLock()
        if models_store is None:
            from backend.llm.provider_models import ProviderModelsStorage

            models_store = ProviderModelsStorage()
        self._models_store = models_store
        self._settings_snapshot = deepcopy(dict(settings_snapshot)) if settings_snapshot is not None else None
        from backend.config import STATE_ROOT
        self._cwd = cwd if cwd is not None else STATE_ROOT
        self._network_policy = network_policy
        self._native_models_cache = native_models_cache
        self._gcp_auth_owner = None
        self._custom_model_catalog: dict[str, Any] = {}
        self._native_catalogs: dict[tuple[str, str | None], Any] = {}
        self._command_auth_owners: dict[str, Any] = {}
        self._base_providers = self._load_base_providers()
        self._models_path = (
            Path(models_path).expanduser().resolve(strict=False)
            if models_path is not None
            else _DEFAULT_MODELS_CONFIG_FILE
        )
        self._model_configs_from_memory = provider_configs is not None
        if provider_configs is None:
            self._model_configs = self._load_model_configs_file(self._models_path)
        else:
            self._model_configs = self._normalize_model_configs(
                provider_configs,
                source="provider_configs",
            )
        self._initialize_native_catalogs(load_cache=native_catalog_initialize)
        self._available_snapshot: tuple[ModelDefinition, ...] = ()
        self._refresh_available_snapshot(apply_filters=False)

    @property
    def active(self) -> bool:
        return self._active

    @property
    def revision(self) -> int:
        return self._revision

    def assert_active(self) -> None:
        if not self._active:
            raise RuntimeError("Model runtime belongs to a retired extension generation")

    def retire(self) -> None:
        with self._dynamic_refresh_guard:
            self._active = False
        self._adapter_models.clear()
        self._adapter_model_source_ids.clear()
        self._on_change = None
        self._resolved_api_key_auth.clear()
        self._api_key_auth_status.clear()
        self._resolved_oauth_auth.clear()
        self._resolved_auth_credential.clear()
        self._oauth_model_credentials.clear()
        self._gcp_auth_owner = None
        self._native_catalogs.clear()
        self._command_auth_owners.clear()


    def _base_provider(self, provider_id: str) -> Any | None:
        clean_id = _clean_text(provider_id)
        return self._base_providers.get(clean_id)

    def _oauth_provider(self, provider_id: str) -> Any | None:
        clean_id = _clean_text(provider_id)
        extension = self._extension_providers.get(clean_id, {})
        configured = _oauth_config(extension)
        if configured is not None:
            return configured
        base = self._base_provider(clean_id)
        direct = _provider_member(base, "oauth")
        if direct is not None:
            return direct
        auth = _provider_member(base, "auth")
        return _provider_member(auth, "oauth")


    def _api_key_provider(self, provider_id: str) -> Any | None:
        clean_id = _clean_text(provider_id)
        extension = self._extension_providers.get(clean_id, {})
        configured = _api_key_config(extension)
        if configured is not None:
            return configured
        if clean_id == "gcp":
            return self._gcp_auth()
        base = self._base_provider(clean_id)
        auth = _provider_member(base, "auth")
        return _provider_member(auth, "api_key")

    def _gcp_config(self) -> dict:
        return {**self._base_providers["gcp"]["gcp"], **self._model_configs.get("gcp", {})}

    def _gcp_auth(self):
        from backend.llm.gcp import GcpAuth
        config = self._gcp_config()
        if self._gcp_auth_owner is None or self._gcp_auth_owner.config != config:
            self._gcp_auth_owner = GcpAuth(config, cwd=self._cwd, network_policy=self._network_policy)
        return self._gcp_auth_owner

    def _has_provider_auth_capability(self, provider_id: str) -> bool:
        if self._oauth_provider(provider_id) is not None:
            return True
        if self._api_key_provider(provider_id) is not None:
            return True
        extension = self._extension_providers.get(provider_id, {})
        config = self._model_configs.get(provider_id, {})
        if "api_key" in extension:
            return True
        if "api_key" in config:
            return True
        if provider_id in self._extension_providers or provider_id in self._model_configs:
            # Pi composes the default interactive API-key method for every
            # declarative/extension provider that is not OAuth-only.
            return True
        # MiniCode's settings-backed builtins expose the standard interactive
        # API-key method even when no key is currently configured.
        return provider_id in self._base_providers


    _auth_method = staticmethod(_oauth_method)
    _base_model = staticmethod(_base_model)

    @property
    def custom_model_catalog(self) -> dict[str, Any]:
        return dict(self._custom_model_catalog)

    def _resolve_custom_model_catalog(self, settings: Mapping[str, Any] | None) -> dict[str, Any]:
        from backend.llm.model_catalog import resolve_custom_model_catalog_from_settings

        _, entries = resolve_custom_model_catalog_from_settings(
            settings,
            base_dir=getattr(self, "_cwd", None),
        )
        return entries

    def _load_base_providers(self) -> dict[str, dict[str, Any]]:
        from backend.llm.gcp import base_provider
        from backend.llm.model_catalog import scoped_custom_model_catalog
        from backend.llm.oss_providers import (
            configured_model_providers_map,
            configured_model_provider_definitions,
            extract_model_provider_overrides,
            resolve_provider_headers,
        )
        from backend.config_helpers import _coerce_model_list, _get_llm_section, _load_effective_settings_json
        settings = self._settings_snapshot
        if settings is None:
            settings = _load_effective_settings_json()
        native_configured = configured_model_providers_map(settings)
        custom_catalog = self._resolve_custom_model_catalog(settings)
        self._custom_model_catalog = custom_catalog
        with scoped_custom_model_catalog(custom_catalog):
            providers = _load_base_providers(
                openai=get_openai_settings(settings, resolve_credentials=False),
                anthropic=get_anthropic_settings(settings, resolve_credentials=False),
                custom=get_custom_settings(settings, resolve_credentials=False),
                profiles=get_provider_profiles(settings, resolve_credentials=False),
            )
            providers["openai"]["name"] = "OpenAI"
            providers["gcp"] = base_provider(settings)
            # gcp/mod.rs:150-176 assigns Provider to its default static catalog,
            # even though the records originate in the bundled ModelInfo file.
            providers["gcp"]["models"] = tuple(replace(model, origin=ModelOrigin.PROVIDER)
                for model in providers["gcp"].get("models", ()))
            # Apply Codex `[model_providers.<id>]` overrides onto built-in base definitions
            # without expanding secret env vars into metadata definitions.
            for builtin_id in ("openai", "anthropic", "custom", "gcp"):
                definition = providers.get(builtin_id)
                if not isinstance(definition, dict):
                    continue
                overrides = extract_model_provider_overrides(builtin_id, settings)
                if not overrides:
                    continue
                if "name" in overrides:
                    definition["name"] = overrides["name"]
                if "model_catalog_url" in overrides:
                    definition["model_catalog_url"] = overrides["model_catalog_url"]
                if "base_url" in overrides:
                    definition["base_url"] = overrides["base_url"]
                    definition["models"] = tuple(
                        replace(m, base_url=overrides["base_url"]) for m in definition.get("models", ())
                    )
                if "wire_api" in overrides:
                    wire = overrides["wire_api"]
                    mapped_api = (
                        "anthropic-messages"
                        if wire == "anthropic"
                        else "openai-responses"
                        if wire == "responses"
                        else "openai-completions"
                    )
                    definition["api"] = mapped_api
                    definition["models"] = tuple(
                        replace(m, api=mapped_api) for m in definition.get("models", ())
                    )
                if "http_headers" in overrides:
                    merged_static = resolve_provider_headers(
                        overrides.get("http_headers"),
                        None,
                        base_headers=tuple((definition.get("headers") or {}).items()),
                        resolve_env_headers=False,
                    )
                    definition["headers"] = dict(merged_static)
                if "env_http_headers" in overrides:
                    definition["env_http_headers"] = dict(overrides["env_http_headers"])
                if "query_params" in overrides:
                    definition["query_params"] = dict(overrides["query_params"])
                for field_name in (
                    "request_max_retries",
                    "stream_max_retries",
                    "stream_idle_timeout_ms",
                    "websocket_connect_timeout_ms",
                    "supports_websockets",
                    "supports_standalone_web_search",
                    "command_auth",
                    "aws",
                    "env_key",
                    "env_key_instructions",
                    "gateway_oauth",
                    "requires_openai_auth",
                ):
                    if field_name in overrides:
                        definition[field_name] = overrides[field_name]
                if "experimental_bearer_token" in overrides:
                    definition["has_experimental_bearer_token"] = True
                if any(
                    overrides.get(k) is not None
                    for k in ("env_key", "experimental_bearer_token", "command_auth", "aws")
                ):
                    definition["has_explicit_mp_auth"] = True
                if "external_web_access" in overrides:
                    definition["supports_hosted_web_search"] = bool(overrides["external_web_access"])
                elif overrides.get("supports_standalone_web_search") and definition.get("supports_hosted_web_search") is None:
                    definition["supports_hosted_web_search"] = True
            providers.update(
                configured_model_provider_definitions(
                    settings,
                    existing_ids=frozenset(providers),
                )
            )
            # oss_providers.py supplies gpt-oss:20b when no model was declared.
            # Preserve that bundled source after normalization; an explicit
            # same-slug model/metadata still belongs to the user's config.
            llm_settings = _get_llm_section(settings)
            active_hint = _clean_text(llm_settings.get("provider") or settings.get("model_provider")).lower()
            for provider_id in ("ollama", "lmstudio"):
                raw = llm_settings.get(provider_id)
                raw = raw if isinstance(raw, Mapping) else {}
                explicit_ids = set(_coerce_model_list(raw.get("available_models")))
                configured_model = _clean_text(raw.get("model") or (
                    settings.get("model") if not active_hint or active_hint == provider_id else None))
                if configured_model:
                    explicit_ids.add(configured_model)
                metadata = raw.get("model_metadata")
                if isinstance(metadata, Mapping):
                    explicit_ids.update(metadata)
                definition = providers.get(provider_id)
                if isinstance(definition, dict):
                    definition["models"] = tuple(replace(model, origin=ModelOrigin.EXPLICIT_CONFIG
                        if model.id in explicit_ids else ModelOrigin.BUNDLED) for model in definition.get("models", ()))
            # The merged native definition is captured once, separately from
            # redacted UI settings and model-level extension headers.
            openai_raw = (settings.get("llm") or {}).get("openai") or {}
            native_openai = {"name": "OpenAI", "requires_openai_auth": True,
                "base_url": settings.get("openai_base_url") or openai_raw.get("base_url") or None,
                "model_catalog_url": (native_configured.get("openai") or {}).get("model_catalog_url")}
            providers["openai"]["native_provider_info"] = native_openai
            from backend.version import __version__
            providers["openai"]["headers"] = {"version": __version__, **providers["openai"].get("headers", {})}
            providers["openai"]["env_http_headers"] = {"OpenAI-Organization": "OPENAI_ORGANIZATION",
                "OpenAI-Project": "OPENAI_PROJECT", **providers["openai"].get("env_http_headers", {})}
            for key, raw in native_configured.items():
                if key != "openai" and key in providers and key not in {"gcp", "amazon-bedrock", "amazon-bedrock-runtime"}:
                    providers[key]["native_provider_info"] = deepcopy(dict(raw))
            return providers

    def _command_auth_owner(self, provider_id: str):
        from backend.llm.command_auth import CommandBearerAuth
        config = self._base_providers.get(provider_id, {}).get("command_auth")
        if not isinstance(config, Mapping):
            return None
        owner = self._command_auth_owners.get(provider_id)
        if owner is None or owner.config != config:
            owner = CommandBearerAuth(dict(config), network_policy=self._network_policy, provider_id=provider_id)
            self._command_auth_owners[provider_id] = owner
        return owner

    def _capture_native_catalog(self, provider_id: str):
        self.assert_active()
        base = self._base_providers[provider_id]
        info = deepcopy(base["native_provider_info"])
        info["name"] = self._provider_name(provider_id)
        info["headers"] = self._resolve_provider_headers(provider_id)
        info["query_params"] = dict(base.get("query_params") or {})
        info["proxy_mode"] = base.get("proxy_mode") or "inherit"
        features = (self._settings_snapshot or {}).get("features") or {}
        info["api_key_model_discovery_enabled"] = features.get("api_key_model_discovery", True)
        credential = self._stored_credential(provider_id)
        resolved = self._resolve_known_provider_auth(provider_id)
        auth = dict((resolved or {}).get("auth") or {})
        if isinstance(auth.get("headers"), Mapping):
            auth["headers"] = dict(auth["headers"])
        if auth.get("base_url") is not None:
            info["base_url"] = auth["base_url"]
        owner = self._command_auth_owner(provider_id)
        if owner is not None and owner._token is not None:
            auth["api_key"] = owner._token
        if credential is None and auth.get("api_key") and owner is None:
            credential = {"type": "api_key", "is_fedramp_account": str(auth["api_key"]).startswith("sk-proj-fedramp-")}
        return info, credential, auth

    async def _refresh_native_catalog_auth(self, provider_id: str) -> None:
        await self.refresh_provider_auth(provider_id, publish_snapshot=False)
        owner = self._command_auth_owner(provider_id)
        if owner is not None:
            await owner.token()

    def _native_catalog(self, provider_id: str, *, originator: str | None = None):
        from backend.services.llm_provider_service import NativeModelsCatalog
        originator = NativeModelsCatalog.normalize_originator(originator)
        base = self._base_providers.get(provider_id, {})
        if "native_provider_info" not in base or any(
            entry.belongs_to(provider_id) for entry in self._custom_model_catalog.values()
        ):
            return None
        key = (provider_id, originator)
        owner = self._native_catalogs.get(key)
        if owner is None:
            generation = self._provider_generation(provider_id)
            settings = self._settings_snapshot or {}
            # Native top-level providers and the unconfigured default use the
            # complete bundled ModelInfo catalog. Legacy llm/Pi hand-written
            # catalogs retain the models they explicitly supplied.
            fallback = _native_bundled_model_catalog() if (
                "model_provider" in settings or "model_providers" in settings or not settings.get("llm")) else None
            owner = NativeModelsCatalog(capture=partial(self._capture_native_catalog, provider_id),
                refresh_auth=partial(self._refresh_native_catalog_auth, provider_id), originator=originator,
                cache=self._native_models_cache,
                fallback_models=fallback,
                network_policy=self._network_policy,
                assert_current=partial(self._assert_provider_generation, provider_id, generation))
            self._native_catalogs[key] = owner
        return owner

    def _initialize_native_catalogs(self, *, load_cache: bool = True) -> None:
        settings = self._settings_snapshot or {}
        for provider_id in self._base_providers:
            # catalog_processor::model_list constructs the selected provider's catalog.
            # Do not resolve an unused implicit OpenAI account while reading a
            # legacy provider's rows. An explicit model/list still creates it.
            if (provider_id == "openai" and settings.get("llm")
                    and get_active_provider_id(settings) != "openai"
                    and "openai" not in (settings.get("model_providers") or {})):
                continue
            catalog = self._native_catalog(provider_id)
            if catalog is not None and load_cache:
                try:
                    catalog.load_cached()
                except Exception as exc:
                    self._errors[provider_id] = exc

    def _native_catalog_model_provider(self, provider_id: str) -> dict[str, Any]:
        from backend.services.llm_provider_service import native_models_resolved_base_url
        info, credential, auth = self._capture_native_catalog(provider_id)
        return {**self._base_providers[provider_id],
            "base_url": native_models_resolved_base_url(info, credential, auth)}

    async def refresh_native_models(self, provider_id: str, *, strategy=None, originator: str | None = None,
                                    etag: str | None = None) -> tuple[ModelDefinition, ...]:
        from backend.services.llm_provider_service import RefreshStrategy
        owner = self._native_catalog(provider_id, originator=originator)
        if owner is not None:
            if etag is not None:
                await owner.refresh_if_new_etag(etag)
            else:
                await owner.refresh(RefreshStrategy.parse(strategy, default=RefreshStrategy.ONLINE_IF_UNCACHED))
            self._changed(provider_id, "native_catalog")
            if originator is not None:
                catalog = owner.model_catalog()
                if catalog is not None:
                    return tuple(_native_catalog_model(provider_id, entry.model, self._native_catalog_model_provider(provider_id),
                        origin=entry.origin) for entry in catalog)
        return self.get_models(provider_id)

    def _provider_lock(self, provider_id: str, *, oauth: bool) -> asyncio.Lock:
        clean_id = _clean_text(provider_id)
        locks = self._oauth_refresh_locks if oauth else self._api_key_resolution_locks
        with self._auth_lock_guard:
            lock = locks.get(clean_id)
            if lock is None:
                lock = asyncio.Lock()
                locks[clean_id] = lock
            return lock

    def _provider_generation(self, provider_id: str) -> int:
        return int(self._provider_generations.get(_clean_text(provider_id), 0))

    def _bump_provider_generation(self, provider_id: str) -> int:
        with self._dynamic_refresh_guard:
            clean_id = _clean_text(provider_id)
            generation = self._provider_generation(clean_id) + 1
            self._provider_generations[clean_id] = generation
            self._dynamic_refresh_epoch += 1
            return generation

    def _assert_provider_generation(self, provider_id: str, generation: int) -> None:
        self.assert_active()
        if self._provider_generation(provider_id) != int(generation):
            raise RuntimeError(
                f'Provider "{_clean_text(provider_id)}" changed during an auth operation'
            )

    def _invalidate_provider_auth(self, provider_id: str) -> None:
        self._resolved_oauth_auth.pop(provider_id, None)
        self._resolved_auth_credential.pop(provider_id, None)
        self._oauth_model_credentials.pop(provider_id, None)
        self._resolved_api_key_auth.pop(provider_id, None)
        self._api_key_auth_status.pop(provider_id, None)

    def _stored_credential(self, provider_id: str) -> dict[str, Any] | None:
        from backend.llm.provider_auth import ProviderCredentialCorruptError
        from backend.vault.store import VaultReadError

        clean_id = _clean_text(provider_id)
        try:
            value = self._provider_auth_storage().get(clean_id)
        except (ProviderCredentialCorruptError, VaultReadError) as exc:
            self._errors[clean_id] = exc
            raise
        if isinstance(self._errors.get(clean_id), (ProviderCredentialCorruptError, VaultReadError)):
            self._errors.pop(clean_id)
        return dict(value) if isinstance(value, Mapping) else None


    async def _modify_stored_credential(
        self,
        provider_id: str,
        modifier: Callable[[dict[str, Any] | None], Any],
    ) -> dict[str, Any] | None:
        storage = self._provider_auth_storage()
        modify = getattr(storage, "modify", None)
        if callable(modify):
            result = modify(_clean_text(provider_id), modifier)
            if inspect.isawaitable(result):
                result = await result
            return dict(result) if isinstance(result, Mapping) else None

        # Compatibility for embedders with the pre-CredentialStore test/store
        # surface.  The runtime lock preserves correct in-process semantics;
        # production ProviderAuthStorage supplies the cross-process transaction.
        clean_id = _clean_text(provider_id)
        async with self._provider_lock(clean_id, oauth=True):
            current = self._stored_credential(clean_id)
            next_value = modifier(current)
            if inspect.isawaitable(next_value):
                next_value = await next_value
            if next_value is None:
                return current
            if not isinstance(next_value, Mapping):
                raise ProviderRegistrationError(
                    "Credential modifier must return a credential object"
                )
            storage.set(clean_id, dict(next_value))
            return dict(next_value)

    def is_using_oauth(self, model: ModelDefinition | str) -> bool:
        provider_id = model.provider if isinstance(model, ModelDefinition) else str(model)
        credentials = self._stored_credential(provider_id)
        return (
            self._oauth_provider(provider_id) is not None
            and isinstance(credentials, Mapping)
            and credentials.get("type") == "oauth"
        )

    def current_auth_uses_codex_backend(self, model: ModelDefinition | str) -> bool:
        """Source AuthManager gate: ordinary OAuth is not Codex backend auth."""
        from backend.services.llm_provider_service import _NATIVE_BACKEND_AUTH_MODES, _native_auth_mode

        self.assert_active()
        provider_id = model.provider if isinstance(model, ModelDefinition) else str(model)
        return _native_auth_mode(self._stored_credential(provider_id)) in _NATIVE_BACKEND_AUTH_MODES

    def token_budget_auth_context(self, model: ModelDefinition | str) -> TokenBudgetAuthContext:
        """Capture Source experimental-context facts without inferring an account."""
        provider_id = model.provider if isinstance(model, ModelDefinition) else str(model)
        provider = {**self._base_providers.get(provider_id, {}), **self._model_configs.get(provider_id, {}),
            **self._extension_providers.get(provider_id, {})}
        credential = self._stored_credential(provider_id)
        auth_mode = None
        plan = None
        if credential is not None:
            if credential.get("type") == "api_key":
                auth_mode = "api_key"
            elif credential.get("type") == "oauth" and credential.get("auth_mode") == "chatgpt":
                auth_mode = "chatgpt"
                plan = credential.get("account_plan_type")
        return TokenBudgetAuthContext(auth_mode=auth_mode, account_plan_type=plan,
            supports_codex_backend_routes=_declared_boolean(provider.get("supports_codex_backend_routes"), field="supports_codex_backend_routes"),
            requires_openai_auth=_declared_boolean(provider.get("requires_openai_auth"), field="requires_openai_auth"),
            has_env_key=provider.get("env_key") is not None,
            has_experimental_bearer_token=provider.get("experimental_bearer_token") is not None,
            has_auth=provider.get("auth") is not None,
            has_aws=self._provider_aws_config(provider_id) is not None)

    def history_notes_backend_enabled(self, model: ModelDefinition) -> bool:
        """Source HistoryNotesExtension's provider and actual-auth gate.

        Provider display configuration and a trusted login's API auth mode
        are separate facts. API keys, model names and backend-looking URLs do
        not establish a Codex service identity.
        """
        self.assert_active()
        provider_id = model.provider
        provider_name = self._provider_name(provider_id)
        credential = self._stored_credential(provider_id)
        return (
            provider_name == "OpenAI"
            and self._oauth_provider(provider_id) is not None
            and credential is not None
            and credential.get("type") == "oauth"
            and credential.get("auth_mode") in {
                "chatgpt", "chatgptAuthTokens", "headers", "agentIdentity",
                "personalAccessToken",
            }
        )

    def _provider_name(self, provider_id: str) -> str:
        for entry in (
            self._extension_providers.get(provider_id, {}),
            self._model_configs.get(provider_id, {}),
            self._base_providers.get(provider_id, {}),
        ):
            if isinstance(entry.get("name"), str):
                return entry["name"]
        return "OpenAI" if provider_id == "openai" else provider_id

    async def resolve_history_notes_backend_request(
        self, model: ModelDefinition,
    ) -> ProviderAdapterSpec:
        """Resolve the service request through this provider's real auth owner."""
        if not self.history_notes_backend_enabled(model):
            raise ProviderRegistrationError("Codex backend authentication is unavailable")
        await self.refresh_provider_auth(model.provider, publish_snapshot=False)
        if not self.history_notes_backend_enabled(model):
            raise ProviderRegistrationError("Codex backend authentication is unavailable")
        return self.resolve_adapter_spec(model.provider, model.id)

    def _provider_auth_storage(self) -> Any:
        storage = getattr(self, "_auth_storage", None)
        if storage is None:
            from backend.llm.provider_auth import ProviderAuthStorage

            storage = ProviderAuthStorage()
            self._auth_storage = storage
        return storage


    def _configured_api_key_credential(
        self,
        provider_id: str,
        stored: Mapping[str, Any] | None,
    ) -> dict[str, Any] | None:
        if isinstance(stored, Mapping) and stored.get("type") == "api_key":
            return {
                "type": "api_key",
                **({"key": str(stored.get("key"))} if stored.get("key") is not None else {}),
                **(
                    {"env": _normalize_provider_env(
                        stored.get("env"),
                        source="Stored API-key credential",
                    )}
                    if stored.get("env") is not None
                    else {}
                ),
            }
        raw_key = self._raw_api_key(_clean_text(provider_id))
        extension = self._extension_providers.get(_clean_text(provider_id), {})
        config = self._model_configs.get(_clean_text(provider_id), {})
        declared = "api_key" in extension or "api_key" in config
        if not declared:
            return None
        if not raw_key or not _config_value_is_configured(raw_key):
            return None
        key = resolve_config_value(
            raw_key,
            description=f'API key for provider "{_clean_text(provider_id)}"',
            use_command_cache=True,
        )
        return {
            "type": "api_key",
            "key": key,
            **(
                {"env": environment}
                if (environment := _resolved_config_environment([raw_key]))
                else {}
            ),
        }

    def _normalize_api_key_result(
        self,
        provider_id: str,
        value: Any,
        credential_env: Mapping[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        if value is None:
            return None
        if not isinstance(value, Mapping):
            raise ProviderRegistrationError("API-key resolve must return an auth result object")
        raw_auth = value.get("auth")
        auth = _normalize_model_auth(
            raw_auth,
            source="API-key resolve auth",
            allow_empty=True,
        )
        environment = _normalize_provider_env(
            credential_env,
            source="API-key credential",
        )
        environment.update(_normalize_provider_env(
            value.get("env"),
            source="API-key resolve",
        ))
        configured_headers = self._resolve_provider_headers(
            _clean_text(provider_id),
            environment,
        )
        raw_headers = auth.get("headers")
        headers = (
            {str(key): str(item) for key, item in raw_headers.items()}
            if isinstance(raw_headers, Mapping)
            else {}
        )
        headers = _merge_headers(headers, configured_headers)
        if self._auth_header_enabled(_clean_text(provider_id)):
            api_key = str(auth.get("api_key") or "")
            if not api_key:
                raise ProviderRegistrationError("auth_header requires a resolved API key")
            headers = _merge_headers(
                headers,
                {"Authorization": f"Bearer {api_key}"},
            )
        if headers:
            auth["headers"] = headers
        else:
            auth.pop("headers", None)
        source = value.get("source")
        return {
            "auth": auth,
            **({"env": environment} if environment else {}),
            **({"source": str(source)} if isinstance(source, str) and source else {}),
        }


    async def refresh_provider_auth(
        self,
        provider_id: str | None = None,
        *,
        signal: Any | None = None,
        publish_snapshot: bool = True,
        force: bool = False,
    ) -> None:
        """Resolve modern Pi API-key auth into a generation-owned request cache."""

        self.assert_active()
        if _signal_is_aborted(signal):
            return
        provider_ids = (
            (_clean_text(provider_id),)
            if provider_id is not None
            else tuple(
                dict.fromkeys(
                    [
                        *self._base_providers,
                        *self._model_configs,
                        *self._extension_providers,
                    ]
                )
            )
        )
        for clean_id in provider_ids:
            if _signal_is_aborted(signal):
                return
            provider_generation = self._provider_generation(clean_id)
            stored = self._stored_credential(clean_id)
            if isinstance(stored, Mapping) and stored.get("type") == "oauth":
                # A stored credential owns the provider.  Resolve/refresh OAuth
                # through the CredentialStore transaction and never fall back
                # to ambient API-key auth for the same provider.
                await self.refresh_oauth_credentials(
                    clean_id,
                    signal=signal,
                    publish_snapshot=publish_snapshot,
                    force=force,
                )
                continue
            self._resolved_oauth_auth.pop(clean_id, None)
            self._resolved_auth_credential.pop(clean_id, None)
            api_key_provider = self._api_key_provider(clean_id)
            if api_key_provider is None:
                continue
            resolve = self._auth_method(api_key_provider, "resolve")
            if not callable(resolve):
                raise ProviderRegistrationError(
                    f'Provider "{clean_id}" API-key auth does not expose resolve'
                )
            async with self._provider_lock(clean_id, oauth=False):
                self._assert_provider_generation(clean_id, provider_generation)
                if _signal_is_aborted(signal):
                    return
                stored = self._stored_credential(clean_id)
                if stored is not None and stored.get("type") == "oauth":
                    raise ProviderRegistrationError(f'Provider "{clean_id}" credential type changed while waiting for auth resolution')
                credential = self._configured_api_key_credential(clean_id, stored)
                explicit_env = (
                    credential.get("env")
                    if isinstance(credential, Mapping)
                    and isinstance(credential.get("env"), Mapping)
                    else None
                )
                context = _ProviderAuthContext(explicit_env)
                input_value = _AttributeMapping(ctx=context)
                if clean_id == "gcp" and api_key_provider is self._gcp_auth_owner:
                    input_value["force"] = force
                if credential is not None:
                    input_value["credential"] = _AttributeMapping(credential)
                check = self._auth_method(api_key_provider, "check")
                if callable(check):
                    checked = check(input_value)
                    if inspect.isawaitable(checked):
                        checked = await checked
                    self._assert_provider_generation(clean_id, provider_generation)
                    if _signal_is_aborted(signal):
                        return
                    status = _normalize_auth_check(checked)
                else:
                    status = None
                resolved = None
                if not callable(check) or status is not None:
                    resolved = resolve(input_value)
                    if inspect.isawaitable(resolved):
                        resolved = await resolved
                self._assert_provider_generation(clean_id, provider_generation)
                if _signal_is_aborted(signal):
                    return
                if _provider_credential_payload(self._stored_credential(clean_id)) != _provider_credential_payload(stored):
                    raise ProviderRegistrationError(f'Provider "{clean_id}" credential changed during auth resolution')
                normalized = self._normalize_api_key_result(clean_id, resolved, explicit_env)
                self._resolved_api_key_auth[clean_id] = normalized
                self._resolved_auth_credential[clean_id] = deepcopy(credential)
                if normalized is None:
                    self._api_key_auth_status[clean_id] = None
                    continue
                self._api_key_auth_status[clean_id] = status or {
                    "type": "api_key",
                    **(
                        {"source": str(normalized.get("source"))}
                        if normalized.get("source")
                        else {}
                    ),
                }
        if _signal_is_aborted(signal):
            return
        if publish_snapshot:
            try:
                self._refresh_available_snapshot(apply_filters=True)
            except Exception as exc:
                self._availability_error = str(exc) or type(exc).__name__
                raise
            self._availability_error = None

    def _resolve_modern_api_key_sync(self, provider_id: str, stored: dict[str, Any] | None) -> dict[str, Any] | None:
        clean_id = _clean_text(provider_id)
        credential = self._configured_api_key_credential(clean_id, stored)
        if clean_id in self._resolved_api_key_auth and self._resolved_auth_credential.get(clean_id) == credential:
            cached = self._resolved_api_key_auth[clean_id]
            return deepcopy(cached) if isinstance(cached, Mapping) else None
        self._resolved_api_key_auth.pop(clean_id, None)
        self._api_key_auth_status.pop(clean_id, None)
        provider_generation = self._provider_generation(clean_id)
        provider = self._api_key_provider(clean_id)
        if provider is None:
            return None
        resolve = self._auth_method(provider, "resolve")
        if not callable(resolve):
            raise ProviderRegistrationError(
                f'Provider "{clean_id}" API-key auth does not expose resolve'
            )
        if stored is not None and stored.get("type") == "oauth":
            return None
        explicit_env = (
            credential.get("env")
            if isinstance(credential, Mapping)
            and isinstance(credential.get("env"), Mapping)
            else None
        )
        context = _ProviderAuthContext(explicit_env)
        input_value = _AttributeMapping(ctx=context)
        if credential is not None:
            input_value["credential"] = _AttributeMapping(credential)
        check = self._auth_method(provider, "check")
        status: dict[str, Any] | None = None
        if callable(check):
            checked = check(input_value)
            if inspect.isawaitable(checked):
                close = getattr(checked, "close", None)
                if callable(close):
                    close()
                raise ProviderRegistrationError(
                    f'Provider "{clean_id}" requires asynchronous auth checking; '
                    "refresh provider auth before constructing its adapter"
                )
            self._assert_provider_generation(clean_id, provider_generation)
            status = _normalize_auth_check(checked)
            if status is None:
                self._resolved_api_key_auth[clean_id] = None
                self._api_key_auth_status[clean_id] = None
                self._resolved_auth_credential[clean_id] = deepcopy(credential)
                return None
        resolved = resolve(input_value)
        if inspect.isawaitable(resolved):
            close = getattr(resolved, "close", None)
            if callable(close):
                close()
            raise ProviderRegistrationError(
                f'Provider "{clean_id}" requires asynchronous auth resolution; '
                "refresh provider auth before constructing its adapter"
            )
        self._assert_provider_generation(clean_id, provider_generation)
        if self._configured_api_key_credential(clean_id, self._stored_credential(clean_id)) != credential:
            raise ProviderRegistrationError(f'Provider "{clean_id}" credential changed during auth resolution')
        normalized = self._normalize_api_key_result(
            clean_id,
            resolved,
            explicit_env,
        )
        self._resolved_api_key_auth[clean_id] = normalized
        self._resolved_auth_credential[clean_id] = deepcopy(credential)
        self._api_key_auth_status[clean_id] = (
            status
            or {
                "type": "api_key",
                **(
                    {"source": normalized.get("source")}
                    if normalized and normalized.get("source")
                    else {}
                ),
            }
            if normalized is not None
            else None
        )
        return deepcopy(normalized) if isinstance(normalized, Mapping) else None

    async def login_provider(
        self,
        provider_id: str,
        callbacks: Any,
        *,
        auth_type: str = "oauth",
    ) -> dict[str, Any]:
        self.assert_active()
        clean_id = _clean_text(provider_id)
        provider_generation = self._provider_generation(clean_id)
        normalized_type = _clean_text(auth_type).lower()
        if normalized_type not in {"oauth", "api_key"}:
            raise ProviderRegistrationError(
                "Provider login type must be 'oauth' or 'api_key'"
            )
        if normalized_type == "api_key":
            provider = self._api_key_provider(clean_id)
            login = (
                self._auth_method(provider, "login")
                if provider is not None
                else None
            )
            if callable(login):
                credential = login(callbacks)
                if inspect.isawaitable(credential):
                    credential = await credential
            else:
                # Pi composes a default secret prompt for every provider that
                # is not OAuth-only. Built-in MiniCode providers have the same
                # API-key capability even though their legacy settings do not
                # carry a nested auth.api_key object.
                oauth_only = (
                    self._oauth_provider(clean_id) is not None
                    and provider is None
                    and not self._raw_api_key(clean_id)
                )
                prompt = getattr(callbacks, "prompt", None)
                if oauth_only or not callable(prompt):
                    raise ProviderRegistrationError(
                        f'Provider "{provider_id}" does not expose API-key login'
                    )
                key = prompt(
                    _AttributeMapping(
                        type="secret",
                        message="Enter API key",
                    )
                )
                if inspect.isawaitable(key):
                    key = await key
                if not isinstance(key, str) or not key:
                    raise ProviderRegistrationError(
                        f'Provider "{provider_id}" API-key login returned an empty key'
                    )
                credential = {"type": "api_key", "key": key}
            self._assert_provider_generation(clean_id, provider_generation)
            drain = getattr(callbacks, "drain", None)
            if callable(drain):
                drained = drain()
                if inspect.isawaitable(drained):
                    await drained
            self._assert_provider_generation(clean_id, provider_generation)
            payload = _normalize_api_key_credential(clean_id, credential)

            async def publish_api_key(
                _current: dict[str, Any] | None,
            ) -> dict[str, Any]:
                self._assert_provider_generation(clean_id, provider_generation)
                return dict(payload)

            stored = await self._modify_stored_credential(
                clean_id,
                publish_api_key,
            )
            self._assert_provider_generation(clean_id, provider_generation)
            if not stored or stored.get("type") != "api_key":
                raise ProviderRegistrationError(
                    f'Provider "{clean_id}" API-key credential was not persisted'
                )
            latest = _provider_credential_payload(
                self._stored_credential(clean_id)
            )
            if latest != _provider_credential_payload(stored):
                raise ProviderRegistrationError(
                    f'Provider "{clean_id}" API-key credential changed during login'
                )
            self._resolved_oauth_auth.pop(clean_id, None)
            self._resolved_auth_credential.pop(clean_id, None)
            self._oauth_model_credentials.pop(clean_id, None)
            self._resolved_api_key_auth.pop(clean_id, None)
            self._api_key_auth_status.pop(clean_id, None)
            # Pi follows every login with a model refresh. Besides resolving
            # availability, this runs base/extension refresh_models callbacks
            # and updates any credential-dependent model projection.
            await self.refresh_dynamic_models(
                allow_network=_minicode_network_allowed(),
                force=True,
            )
            self._changed(
                clean_id,
                "api-key-login",
                refresh_snapshot=False,
            )
            self.assert_active()
            return {"type": "api_key"}

        provider = self._oauth_provider(clean_id)
        login = _oauth_method(provider, "login") if provider is not None else None
        if not callable(login):
            raise ProviderRegistrationError(f'Provider "{provider_id}" does not expose OAuth login')
        credentials = login(callbacks)
        if inspect.isawaitable(credentials):
            credentials = await credentials
        self._assert_provider_generation(clean_id, provider_generation)
        drain = getattr(callbacks, "drain", None)
        if callable(drain):
            drained = drain()
            if inspect.isawaitable(drained):
                await drained
        self._assert_provider_generation(clean_id, provider_generation)
        payload = _normalize_oauth_credentials(clean_id, credentials)
        resolved_auth = await self._derive_oauth_auth(clean_id, provider, payload)
        self._assert_provider_generation(clean_id, provider_generation)

        async def publish(_current: dict[str, Any] | None) -> dict[str, Any]:
            self._assert_provider_generation(clean_id, provider_generation)
            return dict(payload)

        stored = await self._modify_stored_credential(clean_id, publish)
        self._assert_provider_generation(clean_id, provider_generation)
        if not stored or stored.get("type") != "oauth":
            raise ProviderRegistrationError(
                f'Provider "{clean_id}" OAuth credential was not persisted'
            )
        latest = _provider_credential_payload(
            self._stored_credential(clean_id)
        )
        if latest != _provider_credential_payload(stored):
            raise ProviderRegistrationError(
                f'Provider "{clean_id}" OAuth credential changed during login'
            )
        self._resolved_oauth_auth[clean_id] = dict(resolved_auth)
        self._resolved_auth_credential[clean_id] = dict(latest or {})
        self._resolved_api_key_auth.pop(clean_id, None)
        self._api_key_auth_status.pop(clean_id, None)
        await self.refresh_dynamic_models(
            allow_network=_minicode_network_allowed(),
            force=True,
        )
        self._changed(
            clean_id,
            "oauth-login",
            refresh_snapshot=False,
        )
        return {"type": "oauth", "expires": payload.get("expires")}

    async def refresh_oauth_credentials(
        self,
        provider_id: str,
        *,
        signal: Any | None = None,
        publish_snapshot: bool = True,
        force: bool = False,
    ) -> bool:
        self.assert_active()
        if _signal_is_aborted(signal):
            return False
        clean_id = _clean_text(provider_id)
        provider_generation = self._provider_generation(clean_id)
        provider = self._oauth_provider(clean_id)
        refresh = _oauth_method(provider, "refresh") if provider is not None else None
        credentials = self._stored_credential(clean_id)
        if not credentials or credentials.get("type") != "oauth" or not callable(refresh):
            self._resolved_oauth_auth.pop(clean_id, None)
            self._resolved_auth_credential.pop(clean_id, None)
            return False

        refreshed = False

        async def refresh_if_expired(
            current: dict[str, Any] | None,
        ) -> dict[str, Any] | None:
            nonlocal refreshed
            self._assert_provider_generation(clean_id, provider_generation)
            if not current or current.get("type") != "oauth":
                return None
            provider_credentials = _provider_credential_payload(current) or {}
            try:
                expires = float(provider_credentials.get("expires") or 0)
            except (TypeError, ValueError, OverflowError):
                expires = 0.0
            # A queued 401 refresh must reuse a credential rotated by another
            # caller while it waited for the existing storage transaction.
            force_current = force and provider_credentials == _provider_credential_payload(credentials)
            if not force_current and math.isfinite(expires) and time.time() * 1000 < expires:
                return None
            if _signal_is_aborted(signal):
                return None
            updated = _call_with_optional_signal(refresh, provider_credentials, signal)
            if inspect.isawaitable(updated):
                updated = await updated
            # The credential rotation has already happened at the provider.
            # Save it under the credential lock before fencing runtime caches.
            payload = _normalize_oauth_credentials(clean_id, updated)
            refreshed = True
            return payload

        post = await self._modify_stored_credential(clean_id, refresh_if_expired)
        self._assert_provider_generation(clean_id, provider_generation)
        if _signal_is_aborted(signal):
            return refreshed
        canonical = _provider_credential_payload(post)
        if not canonical or canonical.get("type") != "oauth":
            self._resolved_oauth_auth.pop(clean_id, None)
            self._resolved_auth_credential.pop(clean_id, None)
            return False
        resolved_auth = await self._derive_oauth_auth(clean_id, provider, canonical)
        self._assert_provider_generation(clean_id, provider_generation)
        if _signal_is_aborted(signal):
            return refreshed
        latest = _provider_credential_payload(
            self._stored_credential(clean_id)
        )
        if latest != canonical:
            # A later login/refresh may already have published the new
            # credential. This older derivation owns no newer cache entry.
            return False
        self._resolved_oauth_auth[clean_id] = dict(resolved_auth)
        self._resolved_auth_credential[clean_id] = dict(canonical)
        self._resolved_api_key_auth.pop(clean_id, None)
        self._api_key_auth_status.pop(clean_id, None)
        if refreshed:
            if _signal_is_aborted(signal):
                return refreshed
            if publish_snapshot:
                try:
                    self._refresh_available_snapshot(apply_filters=True)
                except Exception as exc:
                    self._availability_error = str(exc) or type(exc).__name__
                    self._changed(
                        clean_id,
                        "oauth-refresh",
                        refresh_snapshot=False,
                    )
                    raise
                self._availability_error = None
            self._changed(
                clean_id,
                "oauth-refresh",
                refresh_snapshot=False,
            )
        return refreshed

    async def logout_provider(self, provider_id: str) -> bool:
        self.assert_active()
        clean_id = _clean_text(provider_id)
        self._bump_provider_generation(clean_id)
        storage = self._provider_auth_storage()
        delete_serialized = getattr(storage, "delete_serialized", None)
        if callable(delete_serialized):
            removed = delete_serialized(clean_id)
            if inspect.isawaitable(removed):
                removed = await removed
            removed = bool(removed)
        else:
            async with self._provider_lock(clean_id, oauth=True):
                removed = bool(storage.delete(clean_id))
        self._resolved_oauth_auth.pop(clean_id, None)
        self._resolved_auth_credential.pop(clean_id, None)
        self._oauth_model_credentials.pop(clean_id, None)
        self._resolved_api_key_auth.pop(clean_id, None)
        self._api_key_auth_status.pop(clean_id, None)
        if removed:
            self._changed(clean_id, "oauth-logout")
        return removed

    async def _derive_oauth_auth(
        self,
        provider_id: str,
        provider: Any,
        credentials: Mapping[str, Any],
    ) -> dict[str, Any]:
        credential_environment = _normalize_provider_env(
            credentials.get("env"),
            source="OAuth credential",
        ) if credentials.get("env") is not None else {}
        to_auth = _oauth_method(provider, "to_auth")
        if callable(to_auth):
            resolved = to_auth({
                key: value
                for key, value in credentials.items()
                if key != "_minicode_auth"
            })
            if inspect.isawaitable(resolved):
                resolved = await resolved
            auth = _normalize_model_auth(
                resolved,
                source="OAuth to_auth",
                allow_empty=True,
            )
            raw_headers = auth.get("headers")
            headers = (
                {str(key): str(value) for key, value in raw_headers.items()}
                if isinstance(raw_headers, Mapping)
                else {}
            )
            headers = _merge_headers(
                headers,
                self._resolve_provider_headers(
                    _clean_text(provider_id),
                    credential_environment,
                ),
            )
            if self._auth_header_enabled(_clean_text(provider_id)):
                api_key = str(auth.get("api_key") or "")
                if not api_key:
                    raise ProviderRegistrationError(
                        "auth_header requires a resolved API key"
                    )
                headers = _merge_headers(
                    headers,
                    {"Authorization": f"Bearer {api_key}"},
                )
            if headers:
                auth["headers"] = headers
            else:
                auth.pop("headers", None)
            return auth

        get_api_key = _oauth_method(provider, "get_api_key")
        if not callable(get_api_key):
            raise ProviderRegistrationError(
                f'Provider "{provider_id}" OAuth exposes neither to_auth nor get_api_key'
            )
        api_key = get_api_key({
            key: value
            for key, value in credentials.items()
            if key != "_minicode_auth"
        })
        if inspect.isawaitable(api_key):
            api_key = await api_key
        if not str(api_key or ""):
            raise ProviderRegistrationError("OAuth get_api_key returned no request credential")
        headers = self._resolve_provider_headers(
            _clean_text(provider_id),
            credential_environment,
        )
        if self._auth_header_enabled(_clean_text(provider_id)):
            headers = _merge_headers(
                headers,
                {"Authorization": f"Bearer {api_key}"},
            )
        return {
            "api_key": str(api_key),
            **({"headers": headers} if headers else {}),
        }

    def cache_identity(self, provider_id: str, model_id: str) -> tuple[Any, ...]:
        self.assert_active()
        # Auth can change without a catalog change (ambient API-key resolve,
        # OAuth to_auth before expiry). Keep the cache tied to resolved request
        # material without exposing credentials in its identity.
        spec = self.resolve_adapter_spec(provider_id, model_id)
        auth = {"api_key": spec.api_key, "base_url": spec.base_url, "headers": spec.headers, "env": spec.env}
        auth_identity = hashlib.sha256(json.dumps(auth, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()
        return (id(self), self._revision, provider_id, model_id, auth_identity)


    def _normalize_model_configs(
        self,
        providers: Mapping[str, Any],
        *,
        source: str,
    ) -> dict[str, dict[str, Any]]:
        normalized: dict[str, dict[str, Any]] = {}
        for raw_provider_id, raw_config in providers.items():
            provider_id = _clean_text(raw_provider_id)
            if not provider_id:
                raise ProviderRegistrationError(
                    f"{source} provider ids must not be empty"
                )
            config = _as_mapping(
                raw_config,
                description=f'{source} provider "{provider_id}"',
            )
            self._validate_model_config(provider_id, config)
            normalized[provider_id] = config
        return normalized

    def _load_model_configs_file(self, path: Path) -> dict[str, dict[str, Any]]:
        self._config_error = None
        try:
            if not path.exists():
                return {}
            size = path.stat().st_size
            if size > _MAX_MODELS_CONFIG_BYTES:
                raise ProviderRegistrationError(
                    f"models.json exceeds {_MAX_MODELS_CONFIG_BYTES} bytes"
                )
            raw = path.read_text(encoding="utf-8")
        except Exception as exc:
            self._config_error = (
                f"Failed to load models.json: {str(exc) or type(exc).__name__}\n\n"
                f"File: {path}"
            )
            return {}

        def reject_non_json_number(value: str) -> None:
            raise ValueError(f"invalid JSON number constant: {value}")

        try:
            parsed = json.loads(
                _strip_json_comments(raw),
                parse_constant=reject_non_json_number,
                object_pairs_hook=_reject_duplicate_json_keys,
            )
        except Exception as exc:
            self._config_error = (
                f"Failed to parse models.json: {str(exc) or type(exc).__name__}\n\n"
                f"File: {path}"
            )
            return {}

        try:
            if not isinstance(parsed, Mapping):
                raise ProviderRegistrationError("models.json root must be an object")
            providers = parsed.get("providers")
            if not isinstance(providers, Mapping):
                raise ProviderRegistrationError(
                    "models.json providers must be an object"
                )
            return self._normalize_model_configs(
                providers,
                source="models.json",
            )
        except Exception as exc:
            self._config_error = (
                f"Invalid models.json schema:\n"
                f"  - {str(exc) or type(exc).__name__}\n\n"
                f"File: {path}"
            )
            return {}

    def _validate_model_config(
        self,
        provider_id: str,
        config: Mapping[str, Any],
    ) -> None:
        _reject_noncanonical_fields(
            config,
            {
                "apiKey": "api_key",
                "authHeader": "auth_header",
                "baseUrl": "base_url",
                "modelOverrides": "model_overrides",
            },
            source=f"Provider {provider_id}",
        )
        for key in ("name", "base_url", "api", "api_key"):
            if key in config and (
                not isinstance(config[key], str) or not str(config[key]).strip()
            ):
                raise ProviderRegistrationError(
                    f"Provider {provider_id}: {key} must be a non-empty string"
                )
        raw_headers = config.get("headers")
        if raw_headers is not None and not isinstance(raw_headers, Mapping):
            raise ProviderRegistrationError(
                f"Provider {provider_id}: headers must be an object"
            )
        if isinstance(raw_headers, Mapping):
            for key, value in raw_headers.items():
                _validated_header_pair(key, value, source=f"Provider {provider_id}")
        if "auth_header" in config:
            _declared_boolean(
                config.get("auth_header"),
                field=f"Provider {provider_id}: auth_header",
            )

        raw_models = config.get("models")
        if raw_models is not None and (
            not isinstance(raw_models, Sequence)
            or isinstance(raw_models, (str, bytes, bytearray))
        ):
            raise ProviderRegistrationError(
                f"Provider {provider_id}: models must be an array"
            )
        if isinstance(raw_models, Sequence) and not isinstance(
            raw_models, (str, bytes, bytearray)
        ):
            for index, raw_model in enumerate(raw_models):
                model = _as_mapping(
                    raw_model,
                    description=f"Provider {provider_id} models[{index}]",
                )
                _reject_noncanonical_fields(
                    model,
                    {
                        "baseUrl": "base_url",
                        "contextWindow": "context_window",
                        "maxContextWindow": "max_context_window",
                        "maxTokens": "max_tokens",
                        "thinkingLevelMap": "thinking_level_map",
                    },
                    source=f"Provider {provider_id}.models[{index}]",
                )
                model_id = model.get("id")
                if not isinstance(model_id, str) or not model_id:
                    raise ProviderRegistrationError(
                        f"Provider {provider_id}, model {index}: id must be a non-empty string"
                    )
                model_label = model_id
                for key in ("name", "api", "base_url"):
                    if key in model and (
                        not isinstance(model[key], str) or not model[key]
                    ):
                        raise ProviderRegistrationError(
                            f"Provider {provider_id}, model {model_label}: "
                            f"{key} must be a non-empty string"
                        )
                _validate_thinking_level_map(
                    model.get("thinking_level_map"),
                    field=(
                        f"Provider {provider_id}, model {model_label}: "
                        "thinking_level_map"
                    ),
                )
                _validate_model_input(
                    model.get("input"),
                    field=f"Provider {provider_id}, model {model_label}: input",
                )
                _validate_model_cost(
                    model.get("cost"),
                    field=f"Provider {provider_id}, model {model_label}: cost",
                    partial=False,
                )
                if "reasoning" in model:
                    _declared_boolean(
                        model.get("reasoning"),
                        field=f"Provider {provider_id}, model {model_label}: reasoning",
                    )
                for key in ("context_window", "max_context_window", "auto_compact_token_limit",
                            "effective_context_window_percent"):
                    if key in model:
                        _declared_model_info_i64(
                            model[key],
                            field=f"Provider {provider_id}, model {model_label}: {key}",
                            optional=key != "effective_context_window_percent",
                        )
                if "max_tokens" in model:
                    _declared_finite_number(
                        model["max_tokens"],
                        field=f"Provider {provider_id}, model {model_label}: max_tokens",
                    )
                model_headers = model.get("headers")
                if model_headers is not None and not isinstance(
                    model_headers, Mapping
                ):
                    raise ProviderRegistrationError(
                        f"Provider {provider_id}, model {model_label}: headers must be an object"
                    )
                if isinstance(model_headers, Mapping):
                    for key, value in model_headers.items():
                        _validated_header_pair(
                            key,
                            value,
                            source=f"Provider {provider_id}, model {model_label}",
                        )

        raw_overrides = config.get("model_overrides")
        if raw_overrides is None:
            return
        if not isinstance(raw_overrides, Mapping):
            raise ProviderRegistrationError(
                f"Provider {provider_id}: model_overrides must be an object"
            )
        for raw_model_id, raw_override in raw_overrides.items():
            model_id = _clean_text(raw_model_id)
            if not model_id:
                raise ProviderRegistrationError(
                    f"Provider {provider_id}: model_overrides keys must not be empty"
                )
            override = _as_mapping(
                raw_override,
                description=f"Provider {provider_id}, model {model_id} override",
            )
            _reject_noncanonical_fields(
                override,
                {
                    "contextWindow": "context_window",
                    "maxContextWindow": "max_context_window",
                    "maxTokens": "max_tokens",
                    "thinkingLevelMap": "thinking_level_map",
                },
                source=f"Provider {provider_id}.model_overrides.{model_id}",
            )
            if "name" in override and (
                not isinstance(override["name"], str)
                or not override["name"].strip()
            ):
                raise ProviderRegistrationError(
                    f"Provider {provider_id}, model {model_id}: override name must be non-empty"
                )
            if "reasoning" in override:
                _declared_boolean(
                    override["reasoning"],
                    field=f"Provider {provider_id}, model {model_id}: override reasoning",
                )
            if "parallel_tool_calls" in override:
                _declared_optional_boolean(
                    override["parallel_tool_calls"],
                    field=f"Provider {provider_id}, model {model_id}: override parallel_tool_calls",
                )
            _validate_thinking_level_map(
                override.get("thinking_level_map"),
                field=(
                    f"Provider {provider_id}, model {model_id}: "
                    "override thinking_level_map"
                ),
            )
            _validate_model_input(
                override.get("input"),
                field=f"Provider {provider_id}, model {model_id}: override input",
            )
            _validate_model_cost(
                override.get("cost"),
                field=f"Provider {provider_id}, model {model_id}: override cost",
                partial=True,
            )
            for key in ("context_window", "max_context_window", "auto_compact_token_limit",
                        "effective_context_window_percent"):
                if key in override:
                    _declared_model_info_i64(
                        override[key],
                        field=f"Provider {provider_id}, model {model_id}: override {key}",
                        optional=key != "effective_context_window_percent",
                    )
            if "max_tokens" in override:
                _declared_finite_number(
                    override["max_tokens"],
                    field=f"Provider {provider_id}, model {model_id}: override max_tokens",
                )
            raw_headers = override.get("headers")
            if raw_headers is not None and not isinstance(raw_headers, Mapping):
                raise ProviderRegistrationError(
                    f"Provider {provider_id}, model {model_id}: override headers must be an object"
                )
            if isinstance(raw_headers, Mapping):
                for key, value in raw_headers.items():
                    _validated_header_pair(
                        key,
                        value,
                        source=f"Provider {provider_id}, model {model_id} override",
                    )

    def refresh(
        self,
        *,
        publish_snapshot: bool = True,
        settings_snapshot: Mapping[str, Any] | None = None,
    ) -> None:
        """Reload settings/models configuration for this runtime generation.

        Ordinary callers publish the callback-free availability projection
        immediately.  A dynamic model refresh is a wider transaction: it must
        reload configuration first, run provider auth/refresh/filter hooks, and
        only then replace the published availability snapshot.  Suppressing
        the provisional publication there prevents a failed filter from
        overwriting the last known-good filtered catalog.
        """

        self.assert_active()
        if settings_snapshot is not None:
            self._settings_snapshot = deepcopy(dict(settings_snapshot))
        previous_catalog = dict(self._custom_model_catalog)
        refreshed = self._load_base_providers()
        model_configs = (
            self._model_configs
            if self._model_configs_from_memory
            else self._load_model_configs_file(self._models_path)
        )
        if (
            refreshed == self._base_providers
            and model_configs == self._model_configs
            and self._custom_model_catalog == previous_catalog
        ):
            return
        changed_providers = {
            provider for provider in self._base_providers.keys() | refreshed.keys() | self._model_configs.keys() | model_configs.keys()
            if self._base_providers.get(provider) != refreshed.get(provider)
            or self._model_configs.get(provider) != model_configs.get(provider)
        }
        for provider in changed_providers:
            self._bump_provider_generation(provider)
            self._invalidate_provider_auth(provider)
            for key in tuple(self._native_catalogs):
                if key[0] == provider:
                    self._native_catalogs.pop(key, None)
            self._command_auth_owners.pop(provider, None)
        self._base_providers = refreshed
        self._model_configs = model_configs
        self._changed(
            "*",
            "refresh",
            refresh_snapshot=publish_snapshot,
        )

    async def refresh_dynamic_models(
        self,
        *,
        allow_network: bool | None = None,
        force: bool = False,
        signal: Any | None = None,
    ) -> None:
        """Coalesce readers and serialize forced Pi model refresh mutations."""

        self.assert_active()
        if _signal_is_aborted(signal):
            return
        loop = asyncio.get_running_loop()
        with self._dynamic_refresh_guard:
            pending = self._dynamic_refresh_task
            if pending is not None and pending.done():
                pending = None
                self._dynamic_refresh_task = None
            if pending is not None and not force and self._dynamic_refresh_provider_generations == self._provider_generations:
                task = pending
            else:

                async def queued_refresh(
                    after: asyncio.Task[None] | None,
                ) -> None:
                    if after is not None:
                        try:
                            await asyncio.shield(after)
                        except asyncio.CancelledError:
                            pass
                        except Exception as exc:
                            # The queued refresh remains ordered after the
                            # failed mutation, but the failure cannot vanish:
                            # callers must see that the previous availability
                            # transaction did not commit.
                            self._record_availability_failure(exc)
                    await self._run_dynamic_models_refresh(
                        allow_network=allow_network,
                        force=force,
                        signal=signal,
                    )

                task = loop.create_task(queued_refresh(pending))
                self._dynamic_refresh_task = task
                self._dynamic_refresh_provider_generations = dict(self._provider_generations)

                def clear_tracked(done: asyncio.Task[None]) -> None:
                    with self._dynamic_refresh_guard:
                        if self._dynamic_refresh_task is done:
                            self._dynamic_refresh_task = None

                task.add_done_callback(clear_tracked)
        await asyncio.shield(task)

    async def _run_dynamic_models_refresh(
        self,
        *,
        allow_network: bool | None,
        force: bool,
        signal: Any | None,
    ) -> None:
        """Execute one serialized settings/provider refresh transaction."""

        self.assert_active()
        if _signal_is_aborted(signal):
            return
        effective_allow_network = (
            _minicode_network_allowed()
            if allow_network is None
            else bool(allow_network)
        )
        # Configuration reload is part of this serialized refresh transaction.
        # Do not publish its unfiltered provisional view before provider auth,
        # model refresh, and filter callbacks have had a chance to succeed.
        self.refresh(publish_snapshot=False)
        self._dynamic_refresh_epoch += 1
        refresh_epoch = self._dynamic_refresh_epoch
        if self._dynamic_refresh_task is asyncio.current_task():
            self._dynamic_refresh_provider_generations = dict(self._provider_generations)
        provider_ids = tuple(
            dict.fromkeys(
                [
                    *self._base_providers,
                    *self._model_configs,
                    *self._extension_providers,
                ]
            )
        )
        for provider_id in provider_ids:
            if _signal_is_aborted(signal):
                return
            current = self._extension_providers.get(provider_id, {})
            base_callback = _provider_member(
                self._base_provider(provider_id),
                "refresh_models",
            )
            extension_callback = current.get("refresh_models")
            extension_oauth = _oauth_config(current)
            oauth_modifier = (
                _oauth_method(extension_oauth, "modify_models")
                if extension_oauth is not None
                else None
            )
            auth_error: str | None = None
            from backend.llm.provider_auth import ProviderCredentialCorruptError
            from backend.vault.store import VaultReadError
            try:
                stored_before_auth = self._stored_credential(provider_id)
            except (ProviderCredentialCorruptError, VaultReadError):
                continue
            # Pi's offline refresh uses a stored OAuth credential as-is. It
            # does not rotate an expired token merely because an extension or
            # provider registration requested a cache/model refresh.
            offline_stored_oauth = bool(
                not effective_allow_network
                and isinstance(stored_before_auth, Mapping)
                and stored_before_auth.get("type") == "oauth"
            )
            # Vertex has a bundled static catalog. Reading/refreshing that
            # catalog needs no token command; the selected request owns auth.
            if provider_id == "gcp" and not current:
                continue
            if not offline_stored_oauth:
                try:
                    await self.refresh_provider_auth(
                        provider_id,
                        signal=signal,
                        publish_snapshot=False,
                    )
                except Exception as exc:
                    if not self._active:
                        raise
                    if (
                        refresh_epoch != self._dynamic_refresh_epoch
                        or _signal_is_aborted(signal)
                    ):
                        return
                    auth_error = str(exc) or type(exc).__name__
                    self._errors[provider_id] = exc
            if _signal_is_aborted(signal) or refresh_epoch != self._dynamic_refresh_epoch:
                # OAuth/API-key resolution owns the same refresh transaction.
                # Once it observes cancellation, do not invoke extension code
                # that could ignore the signal and mutate its model store.
                return
            native_catalog = self._native_catalog(provider_id)
            if (
                not callable(base_callback)
                and not callable(extension_callback)
                and not callable(oauth_modifier)
                and native_catalog is None
            ):
                continue
            try:
                if native_catalog is not None:
                    from backend.services.llm_provider_service import RefreshStrategy
                    await native_catalog.refresh(RefreshStrategy.ONLINE if effective_allow_network and force
                        else RefreshStrategy.ONLINE_IF_UNCACHED if effective_allow_network else RefreshStrategy.OFFLINE)
                    if refresh_epoch != self._dynamic_refresh_epoch or _signal_is_aborted(signal):
                        return
                credential = _provider_credential_payload(
                    self._stored_credential(provider_id)
                )
                if credential is None:
                    resolved_api_key = self._resolved_api_key_auth.get(provider_id)
                    if isinstance(resolved_api_key, Mapping):
                        raw_auth = resolved_api_key.get("auth")
                        raw_auth = raw_auth if isinstance(raw_auth, Mapping) else {}
                        raw_env = resolved_api_key.get("env")
                        credential = {
                            "type": "api_key",
                            **(
                                {"key": str(raw_auth.get("api_key"))}
                                if raw_auth.get("api_key") is not None
                                else {}
                            ),
                            **(
                                {"env": dict(raw_env)}
                                if isinstance(raw_env, Mapping) and raw_env
                                else {}
                            ),
                        }
                if credential is None and auth_error is None and native_catalog is None:
                    continue
                refresh_context = _AttributeMapping(
                    **(
                        {"credential": _AttributeMapping(credential)}
                        if credential is not None
                        else {}
                    ),
                    store=_ProviderModelsStore(
                        self._models_store,
                        provider_id,
                        assert_current=partial(self._assert_provider_generation, provider_id, self._provider_generation(provider_id)),
                        mutation_lock=self._dynamic_refresh_guard,
                    ),
                    allow_network=(
                        effective_allow_network if auth_error is None else False
                    ),
                    force=bool(force),
                    signal=signal,
                )
                # Pi composes refresh mutations in layer order. Native/builtin
                # refresh may update its own synchronous getModels view; an
                # extension refresh then publishes a replacement list.
                if callable(base_callback):
                    base_result = base_callback(refresh_context)
                    if inspect.isawaitable(base_result):
                        await base_result
                    self.assert_active()
                    if (
                        refresh_epoch != self._dynamic_refresh_epoch
                        or _signal_is_aborted(signal)
                    ):
                        return

                if callable(extension_callback):
                    refreshed = extension_callback(refresh_context)
                    if inspect.isawaitable(refreshed):
                        refreshed = await refreshed
                    self.assert_active()
                    if (
                        refresh_epoch != self._dynamic_refresh_epoch
                        or _signal_is_aborted(signal)
                    ):
                        return
                    if refreshed is None:
                        stored_models = await refresh_context.store.read()
                        if refresh_epoch != self._dynamic_refresh_epoch or _signal_is_aborted(signal):
                            return
                        refreshed = (
                            stored_models.get("models")
                            if isinstance(stored_models, Mapping)
                            else None
                        )
                    if isinstance(refreshed, Mapping):
                        refreshed = refreshed.get("models")
                    if refreshed is not None:
                        if not isinstance(refreshed, Sequence) or isinstance(
                            refreshed,
                            (str, bytes, bytearray),
                        ):
                            raise ProviderRegistrationError(
                                f"Provider {provider_id}: refresh_models must return a models array"
                            )
                        candidate = dict(current)
                        candidate["models"] = list(refreshed)
                        self._validate_registration(provider_id, candidate)
                        self._compose_models_strict(
                            provider_id,
                            extension_override=candidate,
                        )
                        self._refreshed_extension_models[provider_id] = tuple(
                            refreshed
                        )

                # Legacy extension OAuth projects models from the credential
                # captured by this refresh context. Reading storage during
                # getModels would make the synchronous catalog change behind
                # the runtime's back and diverge from Pi's composed closure.
                if (
                    callable(oauth_modifier)
                    and isinstance(credential, Mapping)
                    and credential.get("type") == "oauth"
                ):
                    self._oauth_model_credentials[provider_id] = dict(credential)
                else:
                    self._oauth_model_credentials.pop(provider_id, None)
            except Exception as exc:
                if not self._active:
                    raise
                if (
                    refresh_epoch != self._dynamic_refresh_epoch
                    or _signal_is_aborted(signal)
                ):
                    return
                if auth_error is None:
                    self._errors[provider_id] = str(exc) or type(exc).__name__
                continue
            if auth_error is None:
                self._errors.pop(provider_id, None)
            self._changed(
                provider_id,
                "refresh_models",
                refresh_snapshot=False,
            )

        if _signal_is_aborted(signal) or refresh_epoch != self._dynamic_refresh_epoch:
            return
        try:
            # Publish one global filtered snapshot only after every provider's
            # auth, base refresh, extension refresh, and OAuth projection has
            # completed. A failing filter clears the published availability;
            # stale models must not remain selectable after refresh failure.
            self._refresh_available_snapshot(apply_filters=True)
        except Exception as exc:
            self._record_availability_failure(exc)
            return
        self._availability_error = None

    def _changed(
        self,
        provider_id: str,
        action: str,
        *,
        refresh_snapshot: bool = True,
    ) -> None:
        self._adapter_models.clear()
        self._adapter_model_source_ids.clear()
        if refresh_snapshot:
            # Registration/settings/auth mutations publish a callback-free
            # provisional view. Explicit auth/model refreshes then atomically
            # replace it with a filtered view after all callbacks succeed.
            self._refresh_available_snapshot(apply_filters=False)
        self._revision += 1
        callback = self._on_change
        if callback is not None:
            callback(self, provider_id, action)

    def _validate_registration(
        self,
        provider_id: str,
        config: Mapping[str, Any],
    ) -> None:
        _reject_noncanonical_fields(
            config,
            {
                "apiKey": "api_key",
                "authHeader": "auth_header",
                "baseUrl": "base_url",
                "filterModels": "filter_models",
                "refreshModels": "refresh_models",
            },
            source=f"Provider {provider_id}",
        )
        raw_auth = config.get("auth")
        if isinstance(raw_auth, Mapping):
            _reject_noncanonical_fields(
                raw_auth,
                {"apiKey": "api_key"},
                source=f"Provider {provider_id}.auth",
            )
        provider_api = (
            _normalize_api(config.get("api"))
            if config.get("api")
            else ""
        )
        headers = config.get("headers")
        if headers is not None and not isinstance(headers, Mapping):
            raise ProviderRegistrationError(
                f"Provider {provider_id}: headers must be an object"
            )
        if isinstance(headers, Mapping):
            for key, value in headers.items():
                _validated_header_pair(
                    key,
                    value,
                    source=f"Provider {provider_id}",
                )
        raw_auth_header = config.get("auth_header")
        if raw_auth_header is not None:
            _declared_boolean(
                raw_auth_header,
                field=f"Provider {provider_id}: auth_header",
            )
        refresh_models = config.get("refresh_models")
        if refresh_models is not None and not callable(refresh_models):
            raise ProviderRegistrationError(
                f"Provider {provider_id}: refresh_models must be callable"
            )
        filter_models = config.get("filter_models")
        if filter_models is not None and not callable(filter_models):
            raise ProviderRegistrationError(
                f"Provider {provider_id}: filter_models must be callable"
            )
        api_key_auth = _api_key_config(config)
        if api_key_auth is not None:
            resolve = self._auth_method(api_key_auth, "resolve")
            if not callable(resolve):
                raise ProviderRegistrationError(
                    f"Provider {provider_id}: auth.api_key.resolve must be callable"
                )
            for method_name in ("check", "login"):
                method = self._auth_method(api_key_auth, method_name)
                if method is not None and not callable(method):
                    raise ProviderRegistrationError(
                        f"Provider {provider_id}: auth.api_key.{method_name} must be callable"
                    )
        oauth = _oauth_config(config)
        if oauth is not None:
            if isinstance(oauth, Mapping):
                _reject_noncanonical_fields(
                    oauth,
                    {
                        "getApiKey": "get_api_key",
                        "modifyModels": "modify_models",
                        "refreshToken": "refresh",
                        "toAuth": "to_auth",
                    },
                    source=f"Provider {provider_id}.auth.oauth",
                )
            login = self._auth_method(oauth, "login")
            refresh = self._auth_method(oauth, "refresh")
            to_auth = self._auth_method(oauth, "to_auth")
            get_api_key = self._auth_method(oauth, "get_api_key")
            if not callable(login):
                raise ProviderRegistrationError(
                    f"Provider {provider_id}: OAuth login must be callable"
                )
            if not callable(refresh):
                raise ProviderRegistrationError(
                    f"Provider {provider_id}: OAuth refresh must be callable"
                )
            if not callable(to_auth) and not callable(get_api_key):
                raise ProviderRegistrationError(
                    f"Provider {provider_id}: OAuth requires to_auth or get_api_key"
                )
            modifier = self._auth_method(oauth, "modify_models")
            if modifier is not None and not callable(modifier):
                raise ProviderRegistrationError(
                    f"Provider {provider_id}: OAuth modify_models must be callable"
                )
        provider_base_models = self._base_models(provider_id)
        base_models = {model.id: model for model in provider_base_models}
        raw_models = config.get("models")
        if raw_models is None:
            return
        if not isinstance(raw_models, Sequence) or isinstance(
            raw_models, (str, bytes, bytearray)
        ):
            raise ProviderRegistrationError(
                f"Provider {provider_id}: models must be an array"
            )
        provider_base_url = _clean_text(config.get("base_url"))
        for raw_model in raw_models:
            model = _as_mapping(raw_model, description="provider model")
            _reject_noncanonical_fields(
                model,
                {
                    "baseUrl": "base_url",
                    "contextWindow": "context_window",
                    "maxContextWindow": "max_context_window",
                    "maxTokens": "max_tokens",
                    "thinkingLevelMap": "thinking_level_map",
                },
                source=f"Provider {provider_id}.models",
            )
            model_id = _clean_text(model.get("id"))
            if not model_id:
                raise ProviderRegistrationError(
                    f"Provider {provider_id}: model id must not be empty"
                )
            defaults = base_models.get(model_id)
            api = (
                _normalize_api(model.get("api"))
                if model.get("api")
                else provider_api or (defaults.api if defaults is not None else "")
            )
            if not api:
                raise ProviderRegistrationError(
                    f'Provider {provider_id}, model {model_id}: no "api" specified. '
                    "Set it at provider or model level."
                )
            base_url = (
                _clean_text(model.get("base_url"))
                or provider_base_url
                or (defaults.base_url if defaults is not None else "")
            )
            if not base_url:
                raise ProviderRegistrationError(
                    f'Provider {provider_id}: "base_url" is required when defining custom models.'
                )
            model_headers = model.get("headers")
            if model_headers is not None and not isinstance(model_headers, Mapping):
                raise ProviderRegistrationError(
                    f"Provider {provider_id}, model {model_id}: headers must be an object"
                )
            if isinstance(model_headers, Mapping):
                for key, value in model_headers.items():
                    _validated_header_pair(
                        key,
                        value,
                        source=f"Provider {provider_id}, model {model_id}",
                    )
            _declared_model_info_i64(
                model.get("max_context_window"),
                field=f"Provider {provider_id}, model {model_id}: max_context_window",
            )
            context_window = _declared_model_info_i64(
                model.get("context_window"),
                field=f"Provider {provider_id}, model {model_id}: context_window",
            )
            for key in ("auto_compact_token_limit", "effective_context_window_percent"):
                if key in model:
                    _declared_model_info_i64(
                        model[key],
                        field=f"Provider {provider_id}, model {model_id}: {key}",
                        optional=key != "effective_context_window_percent",
                    )
            max_tokens = _declared_finite_number(
                model.get("max_tokens"),
                field=f"Provider {provider_id}, model {model_id}: max_tokens",
            )
            if (
                context_window is not None
                and context_window > 0
                and max_tokens is not None
                and max_tokens > context_window
            ):
                raise ProviderRegistrationError(
                    f"Provider {provider_id}, model {model_id}: "
                    "max_tokens must not exceed context_window"
                )
            _declared_boolean(
                model.get("reasoning") if "reasoning" in model else None,
                field=f"Provider {provider_id}, model {model_id}: reasoning",
            )
            _declared_optional_boolean(
                model.get("parallel_tool_calls"),
                field=f"Provider {provider_id}, model {model_id}: parallel_tool_calls",
            )
            if model.get("cost") != {}:
                _validate_model_cost(
                    model.get("cost"),
                    field=f"Provider {provider_id}, model {model_id}: cost",
                    partial=False,
                )

    def register_provider(self, provider_id: str, config: Any) -> None:
        self.assert_active()
        clean_id = _clean_text(provider_id)
        if not clean_id:
            raise ProviderRegistrationError("Provider id must not be empty")
        incoming = _as_mapping(config, description=f"Provider {clean_id} config")
        self._validate_registration(clean_id, incoming)
        previous = self._extension_providers.get(clean_id, {})
        effective = dict(previous)
        for key, value in incoming.items():
            # None represents an omitted field during partial re-registration.
            if value is not None:
                effective[str(key)] = value
        self._validate_registration(clean_id, effective)
        self._bump_provider_generation(clean_id)
        self._refreshed_extension_models.pop(clean_id, None)
        self._extension_providers[clean_id] = effective
        self._invalidate_provider_auth(clean_id)
        self._errors.pop(clean_id, None)
        self._composition_errors.pop(clean_id, None)
        self._changed(clean_id, "register")

    def unregister_provider(self, provider_id: str) -> None:
        self.assert_active()
        clean_id = _clean_text(provider_id)
        self._bump_provider_generation(clean_id)
        removed = self._extension_providers.pop(clean_id, None)
        self._refreshed_extension_models.pop(clean_id, None)
        self._invalidate_provider_auth(clean_id)
        self._oauth_refresh_locks.pop(clean_id, None)
        self._api_key_resolution_locks.pop(clean_id, None)
        self._errors.pop(clean_id, None)
        self._composition_errors.pop(clean_id, None)
        if removed is not None:
            self._changed(clean_id, "unregister")

    def _base_models(self, provider_id: str) -> tuple[ModelDefinition, ...]:
        base = self._base_providers.get(provider_id)
        if not isinstance(base, Mapping):
            return ()
        catalog = self._native_catalogs.get((provider_id, None))
        if catalog is not None:
            selected = catalog.model_catalog()
            if selected is not None:
                return tuple(_native_catalog_model(provider_id, entry.model, self._native_catalog_model_provider(provider_id),
                    origin=entry.origin) for entry in selected)
        models = base.get("models")
        return tuple(models) if isinstance(models, tuple) else ()

    def _model_from_config_definition(
        self,
        provider_id: str,
        definition: Mapping[str, Any],
        provider_config: Mapping[str, Any],
        defaults: ModelDefinition | None,
    ) -> ModelDefinition:
        model_id = _clean_text(definition.get("id"))
        reasoning_metadata = _declared_model_reasoning(definition, model_id, defaults)
        api_value = definition.get("api") or provider_config.get("api") or (
            defaults.api if defaults is not None else ""
        )
        if not api_value:
            raise ProviderRegistrationError(
                f'Provider {provider_id}, model {model_id}: no "api" specified'
            )
        api = _normalize_api(api_value)
        base_url = (
            _clean_text(definition.get("base_url"))
            or _clean_text(provider_config.get("base_url"))
            or (defaults.base_url if defaults is not None else "")
        )
        if not base_url:
            raise ProviderRegistrationError(
                f'Provider {provider_id}: "base_url" is required when defining custom models'
            )
        context_window = (
            int(definition["context_window"])
            if definition.get("context_window") is not None
            else DEFAULT_CONTEXT_WINDOW
        )
        declared_max_context = (
            int(definition["max_context_window"])
            if definition.get("max_context_window") is not None else None
        )
        max_context_window = declared_max_context if declared_max_context is not None else context_window
        if declared_max_context is not None:
            context_window = min(context_window, max_context_window)
        max_tokens = (
            int(definition["max_tokens"])
            if definition.get("max_tokens") is not None
            else DEFAULT_MAX_OUTPUT_TOKENS
        )
        if context_window > 0 and max_tokens > context_window:
            raise ProviderRegistrationError(
                f"Provider {provider_id}, model {model_id}: "
                "max_tokens must not exceed context_window"
            )
        raw_input = definition.get("input_modalities", definition.get("input"))
        input_types = (
            tuple(str(item) for item in raw_input)
            if isinstance(raw_input, Sequence)
            and not isinstance(raw_input, (str, bytes, bytearray))
            else ()
        )
        raw_cost = definition.get("cost")
        raw_thinking_map = definition.get("thinking_level_map")
        return ModelDefinition(
            provider=provider_id,
            id=model_id,
            name=_clean_text(definition.get("name")) or _clean_text(definition.get("display_name")) or model_id,
            api=api,
            base_url=base_url,
            reasoning=_declared_boolean(
                definition.get("reasoning") if "reasoning" in definition else bool(reasoning_metadata["reasoning_effort_levels"]),
                field=f"Provider {provider_id}, model {model_id}: reasoning",
            ),
            **reasoning_metadata,
            thinking_level_map=(
                dict(raw_thinking_map)
                if isinstance(raw_thinking_map, Mapping)
                else None
            ),
            supports_custom_tools=_declared_boolean(
                definition.get("supports_custom_tools"), field=f"Model {model_id}: supports_custom_tools",
            ),
            supports_hosted_web_search=_declared_optional_boolean(
                definition.get("supports_hosted_web_search"), field=f"Model {model_id}: supports_hosted_web_search",
            ),
            responses_websocket=_declared_boolean(
                definition.get("responses_websocket"), field=f"Model {model_id}: responses_websocket",
            ),
            native_compaction=_declared_optional_boolean(definition.get("native_compaction"), field=f"Model {model_id}: native_compaction"),
            comp_hash=definition.get("comp_hash", defaults.comp_hash if defaults is not None else source_context_metadata(model_id).get("comp_hash")),
            supports_experimental_context=_declared_boolean(
                definition.get("supports_experimental_context"), field=f"Model {model_id}: supports_experimental_context",
                default=defaults.supports_experimental_context if defaults is not None else False),
            supports_search_tool=_declared_boolean(definition.get("supports_search_tool"),
                field=f"Model {model_id}: supports_search_tool", default=defaults.supports_search_tool if defaults is not None else source_context_metadata(model_id)["supports_search_tool"]),
            extra={**dict(defaults.extra if defaults is not None else {**source_guardian_model_metadata(model_id), "model_messages": source_context_metadata(model_id)["model_messages"]}), **_extension_model_extra(definition)},
            source_model_metadata=defaults.source_model_metadata if defaults is not None else source_model_metadata_source(model_id),
            origin=ModelOrigin.EXPLICIT_CONFIG,
            truncation_policy=definition.get("truncation_policy", defaults.truncation_policy if defaults is not None else source_context_metadata(model_id)["truncation_policy"]),
            supports_image_detail_original=_declared_boolean(definition.get("supports_image_detail_original"),
                field=f"Model {model_id}: supports_image_detail_original", default=defaults.supports_image_detail_original if defaults is not None else source_context_metadata(model_id)["supports_image_detail_original"]),
            model_instructions=_clean_text(definition.get("model_instructions")),
            parallel_tool_calls=_declared_optional_boolean(definition.get("parallel_tool_calls"), field=f"Model {model_id}: parallel_tool_calls"),
            tool_mode=normalize_tool_mode(definition.get("tool_mode")),
            input=input_types,
            cost=(
                dict(raw_cost)
                if isinstance(raw_cost, Mapping)
                else {}
            ),
            context_window=context_window,
            context_window_source="models_json" if definition.get("context_window") is not None or declared_max_context is not None else "fallback",
            context_window_verified=definition.get("context_window") is not None or declared_max_context is not None,
            max_context_window=max_context_window,
            max_context_window_source="models_json" if declared_max_context is not None or definition.get("context_window") is not None else "fallback",
            max_context_window_verified=declared_max_context is not None or definition.get("context_window") is not None,
            max_tokens=max_tokens,
            max_output_tokens=max_tokens,
            max_output_tokens_source="models_json" if definition.get("max_tokens") is not None else "models_json_default",
            max_output_tokens_verified=definition.get("max_tokens") is not None,
        )

    def _apply_model_config(
        self,
        provider_id: str,
        base_models: tuple[ModelDefinition, ...],
        config: Mapping[str, Any] | None,
    ) -> tuple[ModelDefinition, ...]:
        if config is None:
            return base_models
        provider_base_url = _clean_text(config.get("base_url"))
        raw_models = config.get("models")
        raw_overrides = config.get("model_overrides")
        has_models = bool(
            isinstance(raw_models, Sequence)
            and not isinstance(raw_models, (str, bytes, bytearray))
            and len(raw_models) > 0
        )
        has_overrides = bool(
            isinstance(raw_overrides, Mapping) and len(raw_overrides) > 0
        )
        if (
            not has_models
            and not provider_base_url
            and config.get("headers") is None
            and not has_overrides
            and config.get("api_key") is None
            and "auth_header" not in config
            and provider_id != "gcp"
        ):
            raise ProviderRegistrationError(
                f'Provider {provider_id}: must specify "base_url", "headers", '
                '"api_key", "auth_header", "model_overrides", or "models"'
            )
        models = [
            replace(
                model,
                base_url=provider_base_url or model.base_url,
            )
            for model in base_models
        ]
        if raw_models is None:
            return tuple(models)
        for raw_definition in raw_models:
            definition = _as_mapping(
                raw_definition,
                description=f"Provider {provider_id} models.json model",
            )
            model_id = _clean_text(definition.get("id"))
            existing_index = next(
                (index for index, item in enumerate(models) if item.id == model_id),
                -1,
            )
            defaults = models[existing_index] if existing_index >= 0 else None
            projected = self._model_from_config_definition(
                provider_id,
                definition,
                config,
                defaults,
            )
            if existing_index >= 0:
                models[existing_index] = projected
            else:
                models.append(projected)
        return tuple(models)


    def _configured_model_headers(
        self,
        provider_id: str,
        model_id: str,
        *,
        extension: Mapping[str, Any] | None,
    ) -> dict[str, str]:
        config = self._model_configs.get(provider_id, {})
        raw_overrides = config.get("model_overrides")
        override = (
            raw_overrides.get(model_id)
            if isinstance(raw_overrides, Mapping)
            else None
        )
        definition = _matching_model_definition(config.get("models"), model_id)
        extension_model = _matching_model_definition(
            extension.get("models") if isinstance(extension, Mapping) else None,
            model_id,
        )
        headers: dict[str, str] = {}
        for source in (override, definition, extension_model):
            raw_headers = source.get("headers") if isinstance(source, Mapping) else None
            if isinstance(raw_headers, Mapping):
                headers = _merge_headers(headers, raw_headers)
        return headers

    def _apply_model_overrides(
        self,
        provider_id: str,
        models: tuple[ModelDefinition, ...],
        *,
        extension: Mapping[str, Any] | None,
    ) -> tuple[ModelDefinition, ...]:
        config = self._model_configs.get(provider_id, {})
        raw_overrides = config.get("model_overrides")
        overrides = raw_overrides if isinstance(raw_overrides, Mapping) else {}
        result: list[ModelDefinition] = []
        for model in models:
            raw_override = overrides.get(model.id)
            override = (
                _as_mapping(
                    raw_override,
                    description=f"Provider {provider_id}, model {model.id} override",
                )
                if raw_override is not None
                else {}
            )
            reasoning_metadata = _declared_model_reasoning(override, model.id, model)
            thinking_level_map = model.thinking_level_map
            raw_thinking_map = override.get("thinking_level_map")
            if isinstance(raw_thinking_map, Mapping):
                thinking_level_map = {
                    **dict(thinking_level_map or {}),
                    **dict(raw_thinking_map),
                }
            raw_input = override.get("input_modalities", override.get("input"))
            input_types = (
                tuple(str(item) for item in raw_input)
                if isinstance(raw_input, Sequence)
                and not isinstance(raw_input, (str, bytes, bytearray))
                else model.input
            )
            context_window = (
                int(override["context_window"])
                if override.get("context_window") is not None
                else model.context_window
            )
            max_context_window = (
                int(override["max_context_window"])
                if override.get("max_context_window") is not None
                else model.max_context_window
                if model.max_context_window_verified or model.max_context_window != 0
                else context_window
            )
            if override.get("max_context_window") is not None or model.max_context_window_verified:
                context_window = min(context_window, max_context_window)
            max_tokens = (
                int(override["max_tokens"])
                if override.get("max_tokens") is not None
                else model.max_tokens
            )
            configured_headers = self._configured_model_headers(
                provider_id,
                model.id,
                extension=extension,
            )
            result.append(
                replace(
                    model,
                    name=(
                        _clean_text(override.get("name"))
                        if override.get("name") is not None
                        else _clean_text(override.get("display_name"))
                        if override.get("display_name") is not None
                        else model.name
                    ),
                    reasoning=(
                        _declared_boolean(
                            override.get("reasoning"),
                            field=f"Provider {provider_id}, model {model.id}: override reasoning",
                        )
                        if "reasoning" in override
                        else bool(reasoning_metadata["reasoning_effort_levels"])
                        if "supported_reasoning_levels" in override else model.reasoning
                    ),
                    **reasoning_metadata,
                    thinking_level_map=thinking_level_map,
                    supports_custom_tools=_declared_boolean(
                        override.get("supports_custom_tools"), field=f"Model {model.id}: supports_custom_tools",
                        default=model.supports_custom_tools,
                    ),
                    supports_hosted_web_search=_declared_optional_boolean(
                        override.get("supports_hosted_web_search", model.supports_hosted_web_search),
                        field=f"Model {model.id}: supports_hosted_web_search",
                    ),
                    responses_websocket=_declared_boolean(
                        override.get("responses_websocket"), field=f"Model {model.id}: responses_websocket",
                        default=model.responses_websocket,
                    ),
                    native_compaction=_declared_optional_boolean(
                        override.get("native_compaction", model.native_compaction), field=f"Model {model.id}: native_compaction",
                    ),
                    comp_hash=override.get("comp_hash", model.comp_hash),
                    model_instructions=(
                        _clean_text(override["model_instructions"])
                        if "model_instructions" in override else model.model_instructions
                    ),
                    parallel_tool_calls=_declared_optional_boolean(
                        override.get("parallel_tool_calls", model.parallel_tool_calls),
                        field=f"Model {model.id}: parallel_tool_calls",
                    ),
                    tool_mode=(
                        normalize_tool_mode(override["tool_mode"])
                        if "tool_mode" in override else model.tool_mode
                    ),
                    input=input_types,
                    cost=_merge_model_cost(
                        model.cost,
                        override.get("cost")
                        if isinstance(override.get("cost"), Mapping)
                        else None,
                    ),
                    context_window=context_window,
                    context_window_source=(
                        "models_json_override"
                        if override.get("context_window") is not None
                        or context_window != model.context_window
                        else model.context_window_source
                    ),
                    context_window_verified=(
                        True
                        if override.get("context_window") is not None
                        or context_window != model.context_window
                        else model.context_window_verified
                    ),
                    max_context_window=max_context_window,
                    max_context_window_source=(
                        "models_json_override"
                        if override.get("max_context_window") is not None
                        else model.max_context_window_source
                    ),
                    max_context_window_verified=(
                        True
                        if override.get("max_context_window") is not None
                        else model.max_context_window_verified
                    ),
                    max_tokens=max_tokens,
                    max_output_tokens=(
                        max_tokens if override.get("max_tokens") is not None
                        else model.max_output_tokens
                    ),
                    max_output_tokens_source=(
                        "models_json_override"
                        if override.get("max_tokens") is not None
                        else model.max_output_tokens_source
                    ),
                    max_output_tokens_verified=(
                        True
                        if override.get("max_tokens") is not None
                        else model.max_output_tokens_verified
                    ),
                    headers=_merge_headers(model.headers, configured_headers),
                    supports_experimental_context=_declared_boolean(
                        override.get("supports_experimental_context"), field=f"Model {model.id}: supports_experimental_context",
                        default=model.supports_experimental_context),
                    origin=ModelOrigin.EXPLICIT_CONFIG if raw_override is not None else model.origin,
                    extra={**dict(model.extra), **_extension_model_extra(override)},
                    truncation_policy=override.get("truncation_policy", model.truncation_policy),
                    supports_search_tool=_declared_boolean(override.get("supports_search_tool"),
                        field=f"Model {model.id}: supports_search_tool", default=model.supports_search_tool),
                    supports_image_detail_original=_declared_boolean(override.get("supports_image_detail_original"),
                        field=f"Model {model.id}: supports_image_detail_original", default=model.supports_image_detail_original),
                )
            )
        return tuple(result)

    def _compose_models_strict(
        self,
        provider_id: str,
        *,
        extension_override: Any = _EXTENSION_OVERRIDE_UNSET,
        apply_oauth_modifier: bool = True,
        apply_model_overrides: bool = True,
    ) -> tuple[ModelDefinition, ...]:
        base_models = self._base_models(provider_id)
        extension = (
            self._extension_providers.get(provider_id)
            if extension_override is _EXTENSION_OVERRIDE_UNSET
            else extension_override
        )
        if (
            extension_override is _EXTENSION_OVERRIDE_UNSET
            and extension is not None
            and provider_id in self._refreshed_extension_models
        ):
            extension = {
                **extension,
                "models": list(self._refreshed_extension_models[provider_id]),
            }
        config = self._model_configs.get(provider_id)
        if provider_id == "gcp":
            from backend.llm.gcp import GCP_MODELS, configured, vertex_base_url
            config = self._gcp_config()
            if configured(config):
                config["base_url"] = vertex_base_url(config)
            if "models" in config:
                config["models"] = [model for model in config["models"] if model["id"] in GCP_MODELS]
            if not config:
                config = None
        base_models = self._apply_model_config(provider_id, base_models, config)

        def finalize(
            models: tuple[ModelDefinition, ...],
        ) -> tuple[ModelDefinition, ...]:
            projected = (
                self._apply_oauth_model_modifier(provider_id, models)
                if apply_oauth_modifier and extension is not None
                else models
            )
            if apply_model_overrides:
                projected = self._apply_model_overrides(provider_id, projected, extension=extension)
            if provider_id == "gcp" and (config is not None or extension is not None):
                from backend.llm.gcp import GCP_MODELS, configured, vertex_base_url, vertex_model
                gcp_config = self._gcp_config()
                url = vertex_base_url(gcp_config) if configured(gcp_config) else ""
                ids = {model["id"] for model in gcp_config["models"]} if "models" in gcp_config else set(GCP_MODELS)
                projected = tuple(vertex_model(replace(model, base_url=url)) for model in projected if model.id in GCP_MODELS and model.id in ids)
            return projected

        if extension is None:
            return finalize(base_models)
        raw_models = extension.get("models")
        provider_base_url = _clean_text(extension.get("base_url"))
        if raw_models is None:
            if not provider_base_url:
                return finalize(base_models)
            return finalize(tuple(
                ModelDefinition(
                    **{
                        **model.__dict__,
                        "base_url": provider_base_url,
                    }
                )
                for model in base_models
            ))
        base_by_id = {model.id: model for model in base_models}
        provider_api = (
            _normalize_api(extension.get("api"))
            if extension.get("api")
            else ""
        )
        result: list[ModelDefinition] = []
        for raw_model in raw_models:
            model = _as_mapping(raw_model, description="provider model")
            model_id = _clean_text(model.get("id"))
            defaults = base_by_id.get(model_id)
            reasoning_metadata = _declared_model_reasoning(model, model_id, defaults)
            api = (
                _normalize_api(model.get("api"))
                if model.get("api")
                else provider_api or (defaults.api if defaults is not None else "")
            )
            base_url = (
                _clean_text(model.get("base_url"))
                or provider_base_url
                or (defaults.base_url if defaults is not None else "")
            )
            raw_input = model.get("input_modalities", model.get("input"))
            input_types = (
                tuple(_clean_text(item) for item in raw_input if _clean_text(item))
                if isinstance(raw_input, Sequence)
                and not isinstance(raw_input, (str, bytes, bytearray))
                else defaults.input if defaults is not None else ()
            )
            raw_context_window = model.get("context_window")
            declared_context_window = _declared_model_info_i64(
                raw_context_window,
                field=f"Provider {provider_id}, model {model_id}: context_window",
            )
            if declared_context_window is not None:
                context_window = declared_context_window
                context_window_source = "extension"
                context_window_verified = True
            elif defaults is not None and (defaults.context_window_verified or defaults.context_window > 0):
                context_window = defaults.context_window
                context_window_source = defaults.context_window_source
                context_window_verified = defaults.context_window_verified
            else:
                context_resolution = resolve_context_window_details(model_id)
                context_window = (
                    context_resolution.tokens
                    if context_resolution.source != "fallback"
                    else DEFAULT_CONTEXT_WINDOW
                )
                context_window_source = (
                    context_resolution.source
                    if context_resolution.source != "fallback"
                    else "extension_default"
                )
                context_window_verified = context_resolution.source != "fallback"
            raw_max_context_window = model.get("max_context_window")
            declared_max_context_window = _declared_model_info_i64(
                raw_max_context_window,
                field=f"Provider {provider_id}, model {model_id}: max_context_window",
            )
            if declared_max_context_window is not None:
                max_context_window = declared_max_context_window
                max_context_window_source = "extension"
                max_context_window_verified = True
                if context_window > max_context_window:
                    context_window = max_context_window
                    context_window_source = "extension"
                    context_window_verified = True
            elif defaults is not None and (defaults.max_context_window_verified or defaults.max_context_window > 0):
                max_context_window = defaults.max_context_window
                max_context_window_source = defaults.max_context_window_source
                max_context_window_verified = defaults.max_context_window_verified
                if max_context_window_verified:
                    context_window = min(context_window, max_context_window)
            else:
                max_context_window = context_window
                max_context_window_source = context_window_source
                max_context_window_verified = context_window_verified
            raw_max_tokens = model.get("max_tokens")
            declared_max_tokens = _declared_finite_number(
                raw_max_tokens,
                field=f"Provider {provider_id}, model {model_id}: max_tokens",
            )
            if declared_max_tokens is not None:
                max_tokens = declared_max_tokens
                max_output_tokens_source = "extension"
                max_output_tokens_verified = True
            elif defaults is not None and (
                defaults.max_tokens > 0 or defaults.max_output_tokens > 0
            ):
                max_tokens = defaults.max_tokens or defaults.max_output_tokens
                max_output_tokens_source = defaults.max_output_tokens_source
                max_output_tokens_verified = defaults.max_output_tokens_verified
            else:
                max_tokens = DEFAULT_MAX_OUTPUT_TOKENS
                max_output_tokens_source = "extension_default"
                max_output_tokens_verified = False
            if context_window > 0 and declared_max_tokens is not None and max_tokens > context_window:
                raise ProviderRegistrationError(
                    f"Provider {provider_id}, model {model_id}: "
                    "max_tokens must not exceed context_window"
                )
            if context_window > 0 and declared_max_tokens is None and max_tokens > context_window:
                max_tokens = context_window
                max_output_tokens_source = "context_window_clamp"
                max_output_tokens_verified = True
            raw_headers = model.get("headers")
            headers = (
                {str(key): str(value) for key, value in raw_headers.items()}
                if isinstance(raw_headers, Mapping)
                else {}
            )
            raw_cost = model.get("cost")
            raw_thinking_map = model.get("thinking_level_map")
            result.append(
                ModelDefinition(
                    provider=provider_id,
                    id=model_id,
                    name=_clean_text(model.get("name")) or _clean_text(model.get("display_name")) or model_id,
                    api=api,
                    base_url=base_url,
                    reasoning=_declared_boolean(
                        model.get("reasoning") if "reasoning" in model else bool(reasoning_metadata["reasoning_effort_levels"]),
                        field=f"Provider {provider_id}, model {model_id}: reasoning",
                    ),
                    thinking_level_map=(
                        dict(raw_thinking_map)
                        if isinstance(raw_thinking_map, Mapping)
                        else None
                    ),
                    input=input_types,
                    cost=dict(raw_cost) if isinstance(raw_cost, Mapping) else {},
                    context_window=context_window,
                    context_window_source=context_window_source,
                    context_window_verified=context_window_verified,
                    max_context_window=max_context_window,
                    max_context_window_source=max_context_window_source,
                    max_context_window_verified=max_context_window_verified,
                    max_tokens=max_tokens,
                    max_output_tokens=max_tokens,
                    max_output_tokens_source=max_output_tokens_source,
                    max_output_tokens_verified=max_output_tokens_verified,
                    **reasoning_metadata,
                    supports_custom_tools=_declared_boolean(
                        model.get("supports_custom_tools"), field=f"Model {model_id}: supports_custom_tools",
                        default=defaults.supports_custom_tools if defaults is not None else False,
                    ),
                    supports_hosted_web_search=_declared_optional_boolean(
                        model.get("supports_hosted_web_search", defaults.supports_hosted_web_search if defaults is not None else None),
                        field=f"Provider {provider_id}, model {model_id}: supports_hosted_web_search",
                    ),
                    responses_websocket=_declared_boolean(
                        model.get("responses_websocket"), field=f"Model {model_id}: responses_websocket",
                        default=defaults.responses_websocket if defaults is not None else False,
                    ),
                    native_compaction=_declared_optional_boolean(
                        model.get("native_compaction", defaults.native_compaction if defaults is not None else None),
                        field=f"Model {model_id}: native_compaction",
                    ),
                    comp_hash=model.get("comp_hash", defaults.comp_hash if defaults is not None else source_context_metadata(model_id).get("comp_hash")),
                    supports_experimental_context=_declared_boolean(
                        model.get("supports_experimental_context"), field=f"Model {model_id}: supports_experimental_context",
                        default=defaults.supports_experimental_context if defaults is not None else False),
                    model_instructions=(
                        _clean_text(model["model_instructions"]) if "model_instructions" in model
                        else defaults.model_instructions if defaults is not None else ""
                    ),
                    parallel_tool_calls=_declared_optional_boolean(
                        model.get("parallel_tool_calls", defaults.parallel_tool_calls if defaults is not None else None),
                        field=f"Provider {provider_id}, model {model_id}: parallel_tool_calls",
                    ),
                    tool_mode=normalize_tool_mode(
                        model.get("tool_mode", defaults.tool_mode if defaults is not None else "")
                    ),
                    headers=headers,
                    extra={**dict(defaults.extra if defaults is not None else {**source_guardian_model_metadata(model_id), "model_messages": source_context_metadata(model_id)["model_messages"]}), **_extension_model_extra(model)},
                    source_model_metadata=defaults.source_model_metadata if defaults is not None else source_model_metadata_source(model_id),
                    origin=ModelOrigin.PROVIDER,
                    truncation_policy=model.get("truncation_policy", defaults.truncation_policy if defaults is not None else source_context_metadata(model_id)["truncation_policy"]),
                    supports_search_tool=_declared_boolean(model.get("supports_search_tool"),
                        field=f"Model {model_id}: supports_search_tool", default=defaults.supports_search_tool if defaults is not None else source_context_metadata(model_id)["supports_search_tool"]),
                    supports_image_detail_original=_declared_boolean(model.get("supports_image_detail_original"),
                        field=f"Model {model_id}: supports_image_detail_original", default=defaults.supports_image_detail_original if defaults is not None else source_context_metadata(model_id)["supports_image_detail_original"]),
                )
            )
        return finalize(tuple(result))

    def _composed_models(
        self,
        provider_id: str,
        *,
        extension_override: Any = _EXTENSION_OVERRIDE_UNSET,
        apply_oauth_modifier: bool = True,
    ) -> tuple[ModelDefinition, ...]:
        try:
            models = self._compose_models_strict(
                provider_id,
                extension_override=extension_override,
                apply_oauth_modifier=apply_oauth_modifier,
                apply_model_overrides=True,
            )
        except Exception as exc:
            self._composition_errors[provider_id] = (
                str(exc) or type(exc).__name__
            )
            if extension_override is not _EXTENSION_OVERRIDE_UNSET:
                raise
            return ()
        self._composition_errors.pop(provider_id, None)
        return tuple(models)

    @staticmethod
    def _canonical_extension_model_dict(model: ModelDefinition) -> dict[str, Any]:
        payload = model.to_extension_dict()
        payload.pop("maxContextWindow", None)
        return payload

    def _apply_oauth_model_modifier(
        self,
        provider_id: str,
        models: tuple[ModelDefinition, ...],
    ) -> tuple[ModelDefinition, ...]:
        extension_config = self._extension_providers.get(provider_id, {})
        oauth = _oauth_config(extension_config)
        credentials = (
            self._oauth_model_credentials.get(provider_id)
            if oauth is not None
            else None
        )
        modifier = _oauth_method(oauth, "modify_models") if oauth is not None else None
        if (
            credentials is None
            or credentials.get("type") != "oauth"
            or not callable(modifier)
        ):
            return models
        try:
            projected_credentials = {
                key: value
                for key, value in credentials.items()
                if key != "_minicode_auth"
            }
            modified = modifier(
                [self._canonical_extension_model_dict(model) for model in models],
                projected_credentials,
            )
            if not isinstance(modified, Sequence) or isinstance(modified, (str, bytes, bytearray)):
                raise ProviderRegistrationError("OAuth modify_models must return a models array")
            extension = dict(extension_config)
            extension["models"] = list(modified)
            self._validate_registration(provider_id, extension)
            return self._compose_models_strict(
                provider_id,
                extension_override=extension,
                apply_oauth_modifier=False,
                apply_model_overrides=False,
            )
        except Exception as exc:
            message = str(exc) or type(exc).__name__
            self._errors[provider_id] = message
            # OAuth model projection is part of the selected provider's model
            # contract. Publishing the unmodified base list would silently
            # change the catalog after an extension callback failed.
            raise ProviderRegistrationError(
                f"Provider {provider_id}: OAuth model projection failed: {message}"
            ) from exc

    def get_models(self, provider_id: str | None = None) -> tuple[ModelDefinition, ...]:
        self.assert_active()
        if provider_id is not None:
            return self._composed_models(_clean_text(provider_id))
        provider_ids = list(
            dict.fromkeys(
                [
                    *self._base_providers,
                    *self._model_configs,
                    *self._extension_providers,
                ]
            )
        )
        return tuple(
            model
            for provider in provider_ids
            for model in self._composed_models(provider)
        )

    def get_model(self, provider_id: str, model_id: str) -> ModelDefinition | None:
        explicit = (self._base_providers.get(provider_id, {}).get("native_provider_info") or {}).get("model_catalog_url") is not None
        owner = self._native_catalogs.get((provider_id, None))
        native_metadata = owner is not None and (explicit or owner.fallback_models is not None)
        clean_model = model_id if native_metadata else _clean_text(model_id)
        model = next(
            (
                model
                for model in self.get_models(_clean_text(provider_id))
                if model.id == clean_model
            ),
            None,
        )
        if model is not None:
            return model
        if (not native_metadata or provider_id in self._model_configs
                or provider_id in self._extension_providers or not clean_model):
            return None
        candidates = owner.model_catalog() or []
        def longest_prefix(value):
            matches = [entry for entry in candidates if value.startswith(entry.model["slug"])]
            return max(matches, key=lambda entry: len(entry.model["slug"])) if matches else None
        # Explicit catalogs use exact metadata lookup. Missing metadata still
        # becomes ModelOrigin::Synthetic in construct_model_info, including
        # when a configured model is absent from the visible model list.
        entry = None if explicit else longest_prefix(clean_model)
        if not explicit and entry is None and "/" in clean_model:
            namespace, suffix = clean_model.split("/", 1)
            if namespace and "/" not in suffix and all(char.isascii() and (char.isalnum() or char in "_-") for char in namespace):
                entry = longest_prefix(suffix)
        synthetic = entry is None
        record = _native_fallback_model_info(clean_model) if synthetic else {**deepcopy(entry.model), "slug": clean_model}
        model = _native_catalog_model(provider_id, record, self._native_catalog_model_provider(provider_id),
            origin=ModelOrigin.SYNTHETIC if synthetic else entry.origin)
        return replace(model, context_window_source="native_fallback_model_info", context_window_verified=False,
            max_context_window_source="native_fallback_model_info", max_context_window_verified=False) if synthetic else model

    def _raw_api_key_with_origin(self, provider_id: str) -> tuple[str, bool]:
        """Return ``(raw_key, allow_template)``.

        Only extension registrations and ``models.json`` entries opt into Pi's
        ``!command`` / ``$VAR`` template expansion. Built-in provider API keys
        loaded from ``EnvVault`` / settings are strict literals and must never
        be shell-executed or env-interpolated.
        """
        extension = self._extension_providers.get(provider_id, {})
        if "api_key" in extension:
            return str(extension.get("api_key") or ""), True
        config = self._model_configs.get(provider_id, {})
        if "api_key" in config:
            return str(config.get("api_key") or ""), True
        base = self._base_providers.get(provider_id, {})
        if not base.get("api_key"):
            base_provider = _clean_text(base.get("base_provider")).lower()
            if provider_id in {"openai", "anthropic", "custom"}:
                from backend.config_helpers import _profile_api_key

                return (
                    _profile_api_key(
                        provider_id,
                        str(base.get("base_url") or ""),
                        profile_id="",
                    ),
                    False,
                )
            if base_provider in {"openai", "anthropic", "custom"}:
                from backend.config_helpers import _profile_api_key

                return (
                    _profile_api_key(
                        base_provider,
                        str(base.get("base_url") or ""),
                        profile_id=provider_id,
                    ),
                    False,
                )
        return str(base.get("api_key") or ""), False

    def _raw_api_key(self, provider_id: str) -> str:
        return self._raw_api_key_with_origin(provider_id)[0]

    def _raw_provider_headers_with_origin(
        self, provider_id: str
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        """Return ``(literal_base_headers, templated_override_headers)``."""
        base = self._base_provider(provider_id)
        raw_base_headers = _provider_member(base, "headers")
        literal_headers = (
            dict(raw_base_headers)
            if isinstance(raw_base_headers, Mapping)
            else {}
        )
        templated_headers: dict[str, Any] = {}
        config = self._model_configs.get(provider_id, {})
        raw_config_headers = config.get("headers")
        if isinstance(raw_config_headers, Mapping):
            templated_headers = _merge_headers(templated_headers, raw_config_headers)
        extension = self._extension_providers.get(provider_id, {})
        raw_headers = extension.get("headers")
        if isinstance(raw_headers, Mapping):
            templated_headers = _merge_headers(templated_headers, raw_headers)
        return literal_headers, templated_headers

    def _raw_provider_headers(self, provider_id: str) -> dict[str, Any]:
        literal_headers, templated_headers = self._raw_provider_headers_with_origin(provider_id)
        return _merge_headers(literal_headers, templated_headers)

    def _auth_header_enabled(self, provider_id: str) -> bool:
        extension = self._extension_providers.get(provider_id, {})
        extension_value = extension.get("auth_header")
        if extension_value is not None:
            return _declared_boolean(
                extension_value,
                field=f"Provider {provider_id}: auth_header",
            )
        config = self._model_configs.get(provider_id, {})
        config_value = config.get("auth_header")
        return (
            _declared_boolean(
                config_value,
                field=f"Provider {provider_id}: auth_header",
            )
            if config_value is not None
            else bool(self._base_providers.get(provider_id, {}).get("auth_header", False))
        )

    def _resolve_provider_headers(
        self,
        provider_id: str,
        environment: Mapping[str, Any] | None = None,
    ) -> dict[str, str]:
        literal_headers, templated_headers = self._raw_provider_headers_with_origin(provider_id)
        headers: dict[str, str] = {}
        for key, value in literal_headers.items():
            name, literal_value = _validated_header_pair(
                key,
                value,
                source=f'Provider "{provider_id}"',
            )
            headers[name] = literal_value
        resolved_overrides: dict[str, str] = {}
        for key, value in templated_headers.items():
            name, raw_value = _validated_header_pair(
                key,
                value,
                source=f'Provider "{provider_id}"',
            )
            resolved = resolve_config_value(
                raw_value,
                description=f'provider "{provider_id}" header "{name}"',
                use_command_cache=True,
                environment=environment,
            )
            name, resolved = _validated_header_pair(
                name,
                resolved,
                source=f'Provider "{provider_id}"',
            )
            resolved_overrides[name] = resolved
        if resolved_overrides:
            headers = _merge_headers(headers, resolved_overrides)
        base = self._base_providers.get(provider_id, {})
        raw_env_headers = base.get("env_http_headers") if isinstance(base, Mapping) else None
        if isinstance(raw_env_headers, Mapping):
            for header_name, env_var in raw_env_headers.items():
                env_name = str(env_var or "").strip()
                if not env_name:
                    continue
                env_value = (
                    str(environment.get(env_name) or "")
                    if isinstance(environment, Mapping) and env_name in environment
                    else os.environ.get(env_name, "")
                )
                if env_value.strip():
                    name, resolved = _validated_header_pair(
                        header_name,
                        env_value,
                        source=f'Provider "{provider_id}"',
                    )
                    headers = _merge_headers(headers, {name: resolved})
        return headers

    def _provider_auth_status_source(
        self,
        provider_id: str,
        raw_key: str,
    ) -> tuple[str | None, str | None]:
        extension = self._extension_providers.get(provider_id, {})
        extension_key_declared = "api_key" in extension
        if extension_key_declared:
            if raw_key.startswith("!"):
                return "fallback", None
            env_names = _config_value_env_names(raw_key)
            if env_names:
                return "environment", ", ".join(env_names)
            return "fallback", None
        config = self._model_configs.get(provider_id, {})
        config_key_declared = "api_key" in config
        if config_key_declared:
            if raw_key.startswith("!"):
                return "models_json_command", None
            env_names = _config_value_env_names(raw_key)
            if env_names:
                return "environment", ", ".join(env_names)
            return "models_json_key", None

        env_name = {
            "anthropic": "ANTHROPIC_API_KEY",
            "custom": "CUSTOM_API_KEY",
            "openai": "OPENAI_API_KEY",
        }.get(provider_id)
        if env_name and str(os.getenv(env_name) or "").strip() == raw_key:
            return "environment", env_name
        return "stored", None

    def _provider_aws_config(self, provider_id: str) -> dict | None:
        for definitions in (self._extension_providers, self._model_configs, self._base_providers):
            provider = definitions.get(provider_id, {})
            if "aws" in provider:
                if provider["aws"] is None:
                    return None
                from backend.llm.bedrock import aws_settings
                return aws_settings(provider["aws"])
        return None

    def has_configured_auth(self, provider_or_model: str | ModelDefinition) -> bool:
        from backend.llm.provider_auth import ProviderCredentialCorruptError
        from backend.vault.store import VaultReadError
        provider_id = (
            provider_or_model.provider
            if isinstance(provider_or_model, ModelDefinition)
            else _clean_text(provider_or_model)
        )
        if self._provider_aws_config(provider_id) is not None:
            # This selects the real SDK credential chain. Its credentials are
            # resolved at execution; it is not a successful connection claim.
            return True
        if provider_id == "gcp":
            from backend.llm.gcp import configured
            return configured(self._gcp_config())
        try:
            credentials = self._stored_credential(provider_id)
        except (ProviderCredentialCorruptError, VaultReadError):
            return False
        if credentials is not None:
            credential_type = credentials.get("type")
            if credential_type == "oauth":
                return self._oauth_provider(provider_id) is not None
            if credential_type == "api_key":
                if self._api_key_provider(provider_id) is not None:
                    if provider_id in self._api_key_auth_status:
                        return self._api_key_auth_status[provider_id] is not None
                    if provider_id in self._resolved_api_key_auth:
                        return self._resolved_api_key_auth[provider_id] is not None
                return bool(str(credentials.get("key") or ""))
            return False
        if self._api_key_provider(provider_id) is not None:
            if provider_id in self._api_key_auth_status:
                return self._api_key_auth_status[provider_id] is not None
            if provider_id in self._resolved_api_key_auth:
                return self._resolved_api_key_auth[provider_id] is not None
        raw_key, allow_template = self._raw_api_key_with_origin(provider_id)
        if raw_key and (not allow_template or _config_value_is_configured(raw_key)):
            return True
        base = self._base_providers.get(provider_id, {})
        if isinstance(base, Mapping):
            if base.get("command_auth") is not None:
                return True
            from backend.llm.oss_providers import OSS_PROVIDER_IDS, _has_env_or_vault_key

            if provider_id.lower() in OSS_PROVIDER_IDS:
                return True
            env_key = _clean_text(base.get("env_key"))
            if env_key and _has_env_or_vault_key(env_key):
                return True
        return False

    def _compute_available(
        self,
        provider_id: str | None = None,
        *,
        apply_filters: bool,
        apply_model_modifiers: bool,
    ) -> tuple[ModelDefinition, ...]:
        provider_ids = (
            (_clean_text(provider_id),)
            if provider_id is not None
            else tuple(dict.fromkeys([
                *self._base_providers,
                *self._model_configs,
                *self._extension_providers,
            ]))
        )
        available: list[ModelDefinition] = []
        for clean_id in provider_ids:
            models = self._composed_models(
                clean_id,
                apply_oauth_modifier=apply_model_modifiers,
            )
            extension = self._extension_providers.get(clean_id, {})
            # Deliberately base-provider only: a registered extension config must
            # not be able to cull the composed catalog. See
            # test_extension_filter_models_is_not_promoted_to_composed_provider_filter.
            filter_models = _provider_member(
                self._base_provider(clean_id),
                "filter_models",
            )
            if apply_filters and callable(filter_models):
                credential = _provider_credential_payload(
                    self._stored_credential(clean_id)
                )
                filtered = filter_models(
                    [self._canonical_extension_model_dict(model) for model in models],
                    credential,
                )
                if inspect.isawaitable(filtered):
                    close = getattr(filtered, "close", None)
                    if callable(close):
                        close()
                    raise ProviderRegistrationError(
                        f"Provider {clean_id}: filter_models must be synchronous"
                    )
                if filtered is not None:
                    if not isinstance(filtered, Sequence) or isinstance(
                        filtered,
                        (str, bytes, bytearray),
                    ):
                        raise ProviderRegistrationError(
                            f"Provider {clean_id}: filter_models must return a models array"
                        )
                    candidate = dict(extension)
                    candidate["models"] = list(filtered)
                    self._validate_registration(clean_id, candidate)
                    models = self._compose_models_strict(
                        clean_id,
                        extension_override=candidate,
                        apply_oauth_modifier=False,
                        apply_model_overrides=False,
                    )
            available.extend(models)
        return tuple(available)

    def _refresh_available_snapshot(self, *, apply_filters: bool) -> None:
        from backend.llm.model_catalog import scoped_custom_model_catalog

        with scoped_custom_model_catalog(self._custom_model_catalog):
            self._available_snapshot = self._compute_available(
                apply_filters=apply_filters,
                apply_model_modifiers=apply_filters,
            )

    def _record_availability_failure(self, exc: BaseException) -> None:
        self._availability_error = str(exc) or type(exc).__name__
        self._available_snapshot = ()

    def get_available(self, provider_id: str | None = None) -> tuple[ModelDefinition, ...]:
        from backend.llm.model_catalog import scoped_custom_model_catalog

        try:
            with scoped_custom_model_catalog(self._custom_model_catalog):
                available = self._compute_available(
                    provider_id,
                    apply_filters=True,
                    apply_model_modifiers=True,
                )
        except Exception as exc:
            if provider_id is None:
                self._record_availability_failure(exc)
            raise
        if provider_id is None:
            self._available_snapshot = available
            self._availability_error = None
        return available

    def get_available_snapshot(self) -> tuple[ModelDefinition, ...]:
        return tuple(self._available_snapshot)

    def get_provider(self, provider_id: str) -> ProviderDefinition | None:
        clean_id = _clean_text(provider_id)
        models = self.get_models(clean_id)
        base = self._base_providers.get(clean_id, {})
        config = self._model_configs.get(clean_id, {})
        extension = self._extension_providers.get(clean_id, {})
        if (
            clean_id in self._composition_errors
            and clean_id not in self._base_providers
        ):
            return None
        if not models and not base and not config and not extension:
            return None
        return ProviderDefinition(
            id=clean_id,
            name=_clean_text(extension.get("name"))
            or _clean_text(config.get("name"))
            or _clean_text(base.get("name"))
            or clean_id,
            base_url=_clean_text(extension.get("base_url"))
            or _clean_text(config.get("base_url"))
            or _clean_text(base.get("base_url")),
            models=models,
            configured=self.has_configured_auth(clean_id),
            source=(
                "extension"
                if clean_id in self._extension_providers
                else "models_json"
                if clean_id in self._model_configs
                else "settings"
            ),
        )

    def get_providers(self) -> tuple[ProviderDefinition, ...]:
        provider_ids = tuple(
            dict.fromkeys(
                [
                    *self._base_providers,
                    *self._model_configs,
                    *self._extension_providers,
                ]
            )
        )
        return tuple(
            provider
            for provider_id in provider_ids
            if (provider := self.get_provider(provider_id)) is not None
        )

    def get_registered_provider_config(self, provider_id: str) -> dict[str, Any] | None:
        config = self._extension_providers.get(_clean_text(provider_id))
        return dict(config) if config is not None else None

    def get_configured_provider_base_url(self, provider_id: str) -> str | None:
        """Return explicit URL provenance before endpoint defaults/normalization.

        Optional Decisions credentials depend on whether an override was
        configured, including an explicit empty builtin setting. A resolved
        endpoint cannot answer that question.
        """
        self.assert_active()
        clean_id = _clean_text(provider_id)
        for definitions in (self._extension_providers, self._model_configs):
            config = definitions.get(clean_id)
            if config is not None and "base_url" in config:
                return config["base_url"]
        if clean_id not in self._base_providers:
            if clean_id in self._extension_providers or clean_id in self._model_configs:
                return None
            raise ProviderRegistrationError(f"Unknown provider '{clean_id}'")
        base_entry = self._base_providers.get(clean_id, {})
        if _clean_text(base_entry.get("profile_id")) and clean_id not in {"openai", "anthropic", "custom", "gcp"}:
            return _clean_text(base_entry.get("base_url")) or None
        from backend.config_helpers import _get_llm_section
        settings = _get_llm_section(self._settings_snapshot).get(clean_id, {})
        if clean_id == "gcp":
            return self._gcp_config().get("base_url")
        if "base_url" in settings:
            return settings["base_url"]
        environment_name = {"openai": "OPENAI_BASE_URL", "anthropic": "ANTHROPIC_BASE_URL", "custom": "CUSTOM_BASE_URL"}[clean_id]
        return os.environ.get(environment_name)

    def get_registered_provider_ids(self) -> tuple[str, ...]:
        return tuple(self._extension_providers)

    def get_provider_auth_status(self, provider_id: str) -> dict[str, Any]:
        from backend.llm.provider_auth import ProviderCredentialCorruptError
        from backend.vault.store import VaultReadError
        clean_id = _clean_text(provider_id)
        oauth = self._oauth_provider(clean_id)
        if clean_id == "gcp":
            return {"configured": self.has_configured_auth(clean_id), "source": "command", "oauth_supported": False}
        api_key_provider = self._api_key_provider(clean_id)
        try:
            credentials = self._stored_credential(clean_id)
        except (ProviderCredentialCorruptError, VaultReadError):
            return {"configured": False, "oauth_supported": oauth is not None}
        if credentials is not None and credentials.get("type") == "oauth":
            return {
                "configured": oauth is not None,
                "source": "oauth",
                "oauth_supported": oauth is not None,
            }
        if api_key_provider is not None:
            status = self._api_key_auth_status.get(clean_id)
            if clean_id in self._api_key_auth_status:
                return {
                    "configured": status is not None,
                    **(
                        {"source": str(status.get("source"))}
                        if isinstance(status, Mapping) and status.get("source")
                        else {}
                    ),
                    "oauth_supported": oauth is not None,
                }
            if credentials is not None and credentials.get("type") == "api_key":
                return {
                    "configured": bool(str(credentials.get("key") or "")),
                    "source": "stored",
                    "oauth_supported": oauth is not None,
                }
        raw_key, allow_template = self._raw_api_key_with_origin(clean_id)
        configured = bool(raw_key and (not allow_template or _config_value_is_configured(raw_key)))
        if not configured:
            return {"configured": False, "oauth_supported": oauth is not None}
        source, label = self._provider_auth_status_source(clean_id, raw_key)
        return {
            "configured": True,
            **({"source": source} if source else {}),
            **({"label": label} if label else {}),
            "oauth_supported": oauth is not None,
        }

    def resolve_provider_auth(self, provider_id: str) -> dict[str, Any] | None:
        """Resolve Pi's provider-level ``AuthResult`` without model headers."""

        self.assert_active()
        clean_id = _clean_text(provider_id)
        provider = self.get_provider(clean_id)
        if provider is None:
            return None
        return self._resolve_known_provider_auth(clean_id)

    def _resolve_known_provider_auth(self, clean_id: str) -> dict[str, Any] | None:
        """Resolve auth after the caller established the provider/model owner."""
        base = self._base_providers.get(clean_id, {})
        native_info = base.get("native_provider_info") if isinstance(base, Mapping) else None
        if isinstance(native_info, Mapping) and any(native_info.get(field) is not None
                for field in ("env_key", "experimental_bearer_token")):
            # resolve_provider_auth starts with bearer_auth_for_provider. A
            # configured Some bearer replaces the stored login, including the
            # empty token; api_key() has already rejected missing Some env keys.
            from backend.llm.oss_providers import resolve_configured_model_provider_credentials

            resolved = resolve_configured_model_provider_credentials(clean_id, self._settings_snapshot)
            if resolved is not None:
                api_key = resolved["api_key"]
                headers = _merge_headers(self._resolve_provider_headers(clean_id), resolved.get("headers") or {})
                headers = _merge_headers(headers, {"Authorization": f"Bearer {api_key}"})
                return {"auth": {"api_key": api_key, "headers": headers}, "source": "configured model provider"}
        credentials = self._stored_credential(clean_id)
        oauth = self._oauth_provider(clean_id)
        if credentials is not None and credentials.get("type") == "oauth":
            if oauth is None:
                return None
            cached_auth = self._resolved_oauth_auth.get(clean_id)
            cached_credential = self._resolved_auth_credential.get(clean_id)
            current_credential = _provider_credential_payload(credentials)
            if (
                isinstance(cached_auth, Mapping)
                and isinstance(cached_credential, Mapping)
                and dict(cached_credential) == current_credential
            ):
                auth = dict(cached_auth)
                if isinstance(auth.get("headers"), Mapping):
                    auth["headers"] = dict(auth["headers"])
                return {"auth": auth, "source": "oauth"}
            self._resolved_oauth_auth.pop(clean_id, None)
            self._resolved_auth_credential.pop(clean_id, None)
            stored_auth = credentials.get("_minicode_auth")
            if isinstance(stored_auth, Mapping):
                credential_environment = _normalize_provider_env(
                    credentials.get("env"),
                    source="OAuth credential",
                ) if credentials.get("env") is not None else {}
                auth = _normalize_model_auth(
                    stored_auth,
                    source="Stored OAuth auth",
                    allow_empty=True,
                )
                raw_headers = auth.get("headers")
                headers = (
                    {str(key): str(value) for key, value in raw_headers.items()}
                    if isinstance(raw_headers, Mapping)
                    else {}
                )
                configured_headers = self._resolve_provider_headers(
                    clean_id,
                    credential_environment,
                )
                headers = _merge_headers(headers, configured_headers)
                if self._auth_header_enabled(clean_id):
                    api_key = str(auth.get("api_key") or "")
                    if not api_key:
                        raise ProviderRegistrationError(
                            "auth_header requires a resolved API key"
                        )
                    headers = _merge_headers(
                        headers,
                        {"Authorization": f"Bearer {api_key}"},
                    )
                if headers:
                    auth["headers"] = headers
                else:
                    auth.pop("headers", None)
                return {"auth": auth, "source": "oauth"}
            to_auth = _oauth_method(oauth, "to_auth")
            if callable(to_auth):
                raise ProviderRegistrationError(
                    f'Provider "{clean_id}" requires asynchronous OAuth auth derivation; '
                    "refresh provider auth before constructing its adapter"
                )
            get_api_key = _oauth_method(oauth, "get_api_key")
            if not callable(get_api_key):
                return None
            api_key = get_api_key({
                key: value
                for key, value in credentials.items()
                if key != "_minicode_auth"
            })
            if inspect.isawaitable(api_key):
                raise ProviderRegistrationError("OAuth get_api_key must be synchronous")
            if not str(api_key or ""):
                raise ProviderRegistrationError(
                    "OAuth get_api_key returned no request credential"
                )
            credential_environment = _normalize_provider_env(
                credentials.get("env"),
                source="OAuth credential",
            ) if credentials.get("env") is not None else {}
            headers = self._resolve_provider_headers(
                clean_id,
                credential_environment,
            )
            if self._auth_header_enabled(clean_id):
                headers = _merge_headers(
                    headers,
                    {"Authorization": f"Bearer {api_key}"},
                )
            auth: dict[str, Any] = {"api_key": str(api_key or "")}
            if headers:
                auth["headers"] = headers
            return {"auth": auth, "source": "oauth"}
        if credentials is not None and credentials.get("type") not in {"api_key"}:
            return None
        if self._api_key_provider(clean_id) is not None:
            return self._resolve_modern_api_key_sync(clean_id, credentials)
        if credentials is not None and credentials.get("type") == "api_key":
            api_key = str(credentials.get("key") or "")
            environment = _normalize_provider_env(
                credentials.get("env"),
                source="Stored API-key credential",
            )
            headers = self._resolve_provider_headers(clean_id, environment)
            if self._auth_header_enabled(clean_id):
                if not api_key:
                    raise ProviderRegistrationError(
                        "auth_header requires a resolved API key"
                    )
                headers = _merge_headers(
                    headers,
                    {"Authorization": f"Bearer {api_key}"},
                )
            auth: dict[str, Any] = {}
            if api_key:
                auth["api_key"] = api_key
            if headers:
                auth["headers"] = headers
            return {
                "auth": auth,
                **({"env": environment} if environment else {}),
                "source": "stored credential",
            }
        base = self._base_providers.get(clean_id, {})
        if isinstance(base, Mapping) and base.get("has_explicit_mp_auth"):
            from backend.llm.oss_providers import resolve_configured_model_provider_credentials

            resolved_mp = resolve_configured_model_provider_credentials(
                clean_id,
                self._settings_snapshot,
            )
            if resolved_mp is not None:
                uses_non_key_auth = (
                    resolved_mp.get("command_auth") is not None
                    or resolved_mp.get("aws") is not None
                )
                mp_api_key = "" if uses_non_key_auth else str(resolved_mp.get("api_key") or "")
                headers = _merge_headers(
                    self._resolve_provider_headers(clean_id),
                    resolved_mp.get("headers") or {},
                )
                if self._auth_header_enabled(clean_id) and not uses_non_key_auth:
                    if not mp_api_key:
                        raise ProviderRegistrationError(
                            "auth_header requires a resolved API key"
                        )
                    headers = _merge_headers(
                        headers,
                        {"Authorization": f"Bearer {mp_api_key}"},
                    )
                auth_payload: dict[str, Any] = {}
                if mp_api_key:
                    auth_payload["api_key"] = mp_api_key
                if headers:
                    auth_payload["headers"] = headers
                return {
                    "auth": auth_payload,
                    "source": "configured model provider",
                }
        raw_key, allow_template = self._raw_api_key_with_origin(clean_id)
        if not raw_key or (allow_template and not _config_value_is_configured(raw_key)):
            if isinstance(base, Mapping) and (
                base.get("dynamic_models_allowed")
                or base.get("env_key")
                or base.get("has_experimental_bearer_token")
                or base.get("command_auth") is not None
                or base.get("env_http_headers")
            ):
                from backend.llm.oss_providers import resolve_configured_model_provider_credentials

                resolved_mp = resolve_configured_model_provider_credentials(
                    clean_id,
                    self._settings_snapshot,
                )
                if resolved_mp is not None:
                    mp_api_key = str(resolved_mp.get("api_key") or "")
                    headers = _merge_headers(
                        self._resolve_provider_headers(clean_id),
                        resolved_mp.get("headers") or {},
                    )
                    if self._auth_header_enabled(clean_id):
                        if not mp_api_key:
                            raise ProviderRegistrationError(
                                "auth_header requires a resolved API key"
                            )
                        headers = _merge_headers(
                            headers,
                            {"Authorization": f"Bearer {mp_api_key}"},
                        )
                    auth: dict[str, Any] = {}
                    if mp_api_key:
                        auth["api_key"] = mp_api_key
                    if headers:
                        auth["headers"] = headers
                    if auth:
                        return {
                            "auth": auth,
                            "source": "configured model provider",
                        }
            return None
        api_key = (
            resolve_config_value(
                raw_key,
                description=f'API key for provider "{clean_id}"',
                use_command_cache=True,
            )
            if allow_template
            else raw_key
        )
        headers = self._resolve_provider_headers(clean_id)
        auth_header = self._auth_header_enabled(clean_id)
        if auth_header:
            headers = _merge_headers(
                headers,
                {"Authorization": f"Bearer {api_key}"},
            )
        environment = _resolved_config_environment([raw_key]) if allow_template else {}
        source, _ = self._provider_auth_status_source(clean_id, raw_key)
        auth: dict[str, Any] = {"api_key": api_key}
        if headers:
            auth["headers"] = headers
        return {
            "auth": auth,
            **({"env": environment} if environment else {}),
            "source": (
                "stored credential"
                if source == "stored"
                else "configured API key"
            ),
        }

    def get_error(self) -> str | None:
        errors: list[str] = []
        if self._config_error:
            errors.append(self._config_error)
        errors.extend(
            f'Provider "{provider}": {message}'
            for provider, message in self._composition_errors.items()
        )
        errors.extend(
            f'Provider "{provider}": {message}'
            for provider, message in self._errors.items()
            if provider not in self._composition_errors
            or message != self._composition_errors[provider]
        )
        if self._availability_error:
            errors.append(f"Availability refresh: {self._availability_error}")
        return "\n\n".join(errors) or None

    def resolve_adapter_spec(
        self,
        provider_id: str,
        model_id: str,
    ) -> ProviderAdapterSpec:
        self.assert_active()
        clean_provider = _clean_text(provider_id)
        source_values = (
            self._base_providers.get(clean_provider),
            self._model_configs.get(clean_provider),
            self._extension_providers.get(clean_provider),
            self._custom_model_catalog,
            self._native_catalogs.get((clean_provider, None))._identity()
                if (clean_provider, None) in self._native_catalogs else None,
        )
        source_serialized = json.dumps(
            source_values,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
            default=repr,
        )
        source_signature = hashlib.sha256(source_serialized.encode("utf-8")).hexdigest()
        previous_source_signature = self._adapter_model_source_ids.get(clean_provider)
        if (
            previous_source_signature is not None
            and previous_source_signature != source_signature
        ):
            for cached_key in tuple(self._adapter_models):
                if cached_key[0] == clean_provider:
                    self._adapter_models.pop(cached_key, None)
        self._adapter_model_source_ids[clean_provider] = source_signature
        explicit = (self._base_providers.get(clean_provider, {}).get("native_provider_info") or {}).get("model_catalog_url") is not None
        native_owner = self._native_catalogs.get((clean_provider, None))
        native_metadata = native_owner is not None and (explicit or native_owner.fallback_models is not None)
        model_key = (clean_provider, model_id if native_metadata else _clean_text(model_id))
        model = self._adapter_models.get(model_key)
        if model is None:
            model = self.get_model(*model_key)
        if model is None:
            base_for_dynamic = self._base_providers.get(clean_provider)
            if (
                isinstance(base_for_dynamic, Mapping)
                and base_for_dynamic.get("dynamic_models_allowed")
                and not (base_for_dynamic.get("native_provider_info") or {}).get("model_catalog_url")
                and model_key[1]
            ):
                from backend.llm.model_catalog import scoped_custom_model_catalog

                with scoped_custom_model_catalog(self._custom_model_catalog):
                    model = _base_model(
                        clean_provider,
                        model_key[1],
                        api=str(base_for_dynamic.get("api") or "openai-responses"),
                        base_url=_clean_text(base_for_dynamic.get("base_url")),
                        max_tokens=int(base_for_dynamic.get("max_tokens") or 0),
                        settings=base_for_dynamic,
                    )
        if model is None:
            raise ProviderRegistrationError(
                f"Unknown model '{clean_provider}/{_clean_text(model_id)}'"
            )
        self._adapter_models[model_key] = model
        provider_auth = self._resolve_known_provider_auth(clean_provider)
        auth = (
            dict(provider_auth.get("auth"))
            if isinstance(provider_auth, Mapping)
            and isinstance(provider_auth.get("auth"), Mapping)
            else {}
        )
        api_key = str(auth.get("api_key") or "")
        raw_auth_headers = auth.get("headers")
        headers: dict[str, str] = (
            {str(key): str(value) for key, value in raw_auth_headers.items()}
            if isinstance(raw_auth_headers, Mapping)
            else {}
        )
        environment = _normalize_provider_env(
            provider_auth.get("env") if isinstance(provider_auth, Mapping) else None,
            source="Resolved provider auth",
        )
        if provider_auth is None:
            headers = self._resolve_provider_headers(clean_provider)
        # Header templates may reference environment variables. Those values
        # belong to the header they render, not to the provider's ``env``
        # contract, so merging header material into it would widen the
        # credential material returned by ModelRegistry.
        header_environment = dict(environment)
        _, templated_provider_headers = self._raw_provider_headers_with_origin(clean_provider)
        header_environment.update(
            _resolved_config_environment(
                [
                    *templated_provider_headers.values(),
                    *model.headers.values(),
                ],
                environment,
            )
        )
        model_headers: dict[str, str] = {}
        for key, value in model.headers.items():
            name, raw_value = _validated_header_pair(
                key,
                value,
                source=f'Model "{clean_provider}/{model.id}"',
            )
            resolved = resolve_config_value(
                raw_value,
                description=(
                    f'model "{clean_provider}/{model.id}" header "{name}"'
                ),
                use_command_cache=True,
                environment=header_environment,
            )
            name, resolved = _validated_header_pair(
                name,
                resolved,
                source=f'Model "{clean_provider}/{model.id}"',
            )
            model_headers[name] = resolved
        headers = _merge_headers(headers, model_headers)
        auth_header = self._auth_header_enabled(clean_provider)
        if auth_header:
            if not api_key:
                raise ProviderRegistrationError(
                    "auth_header requires a resolved API key"
                )
            headers = _merge_headers(
                headers,
                {"Authorization": f"Bearer {api_key}"},
            )
        base = self._base_providers.get(clean_provider, {})
        extension_defined = (
            clean_provider in self._extension_providers
            or clean_provider in self._model_configs
        )
        resolved_base_url = (
            _clean_text(auth.get("base_url")) or model.base_url
        )
        if not extension_defined and base.get("native_provider_info") is not None:
            from backend.services.llm_provider_service import native_models_resolved_base_url
            info, credential, native_auth = self._capture_native_catalog(clean_provider)
            resolved_base_url = native_models_resolved_base_url(info, credential, native_auth)
        request_model = (
            replace(model, base_url=resolved_base_url)
            if resolved_base_url != model.base_url
            else model
        )
        raw_query_params = base.get("query_params")
        query_params_tuple = (
            tuple((str(k), str(v)) for k, v in raw_query_params.items() if str(k).strip())
            if isinstance(raw_query_params, Mapping)
            else tuple((str(k), str(v)) for k, v in (raw_query_params or ()) if str(k).strip())
        )
        raw_env_headers = base.get("env_http_headers")
        env_http_headers_tuple = (
            tuple((str(k), str(v)) for k, v in raw_env_headers.items() if str(k).strip())
            if isinstance(raw_env_headers, Mapping)
            else tuple((str(k), str(v)) for k, v in (raw_env_headers or ()) if str(k).strip())
        )
        effective_responses_ws = (
            bool(base["supports_websockets"])
            if "supports_websockets" in base and base.get("supports_websockets") is not None
            else model.responses_websocket
        )
        effective_hosted_web_search = (
            base.get("supports_hosted_web_search")
            if "supports_hosted_web_search" in base and base.get("supports_hosted_web_search") is not None
            else model.supports_hosted_web_search
        )
        gcp_auth = self._gcp_auth() if clean_provider == "gcp" else None
        return ProviderAdapterSpec(
            provider_id=clean_provider,
            provider_name=self._provider_name(clean_provider),
            request_auth=gcp_auth.request_auth if gcp_auth is not None else self._command_auth_owner(clean_provider),
            aws=self._provider_aws_config(clean_provider),
            gateway_oauth=deepcopy(base.get("gateway_oauth")),
            command_auth=(
                dict(gcp_auth.request_auth.config)
                if gcp_auth is not None
                else (base.get("command_auth") if isinstance(base.get("command_auth"), Mapping) else None)
            ),
            model_id=model.id,
            api=model.api,
            api_key=api_key,
            base_url=resolved_base_url,
            headers=headers,
            env=environment,
            proxy_mode=_clean_text(base.get("proxy_mode")) or "inherit",
            auth_header=auth_header,
            max_tokens=model.max_tokens,
            model=request_model,
            small_fast_model=_clean_text(base.get("small_fast_model")),
            reasoning_effort=_clean_text(base.get("reasoning_effort")),
            responses_reasoning_summary=_clean_text(
                base.get("responses_reasoning_summary")
            )
            or "off",
            thinking_budget=(
                int(base.get("thinking_budget") or 0) or None
            ),
            prompt_cache_retention=_clean_text(
                base.get("prompt_cache_retention")
            ),
            reasoning_effort_levels=model.reasoning_effort_levels,
            context_window=model.context_window,
            context_window_source=model.context_window_source,
            context_window_verified=model.context_window_verified,
            max_context_window=model.max_context_window,
            max_context_window_source=model.max_context_window_source,
            max_context_window_verified=model.max_context_window_verified,
            max_output_tokens=model.max_output_tokens,
            max_output_tokens_source=model.max_output_tokens_source,
            max_output_tokens_verified=model.max_output_tokens_verified,
            default_reasoning_effort=model.default_reasoning_effort,
            default_reasoning_summary=model.default_reasoning_summary,
            supports_custom_tools=model.supports_custom_tools,
            supports_hosted_web_search=effective_hosted_web_search,
            supports_search_tool=model.supports_search_tool,
            responses_websocket=effective_responses_ws,
            native_compaction=model.native_compaction,
            comp_hash=model.comp_hash,
            model_instructions=model.model_instructions,
            parallel_tool_calls=model.parallel_tool_calls,
            tool_mode=model.tool_mode,
            extension_defined=extension_defined,
            query_params=query_params_tuple,
            env_http_headers=env_http_headers_tuple,
            request_max_retries=base.get("request_max_retries"),
            stream_max_retries=base.get("stream_max_retries"),
            stream_idle_timeout_ms=base.get("stream_idle_timeout_ms"),
            websocket_connect_timeout_ms=base.get("websocket_connect_timeout_ms"),
            supports_standalone_web_search=bool(base.get("supports_standalone_web_search", False)),
            env_key=str(base.get("env_key") or "") if base.get("native_provider_info") is not None else _clean_text(base.get("env_key")),
            env_key_instructions=(str(base.get("env_key_instructions") or "") if base.get("native_provider_info") is not None
                else _clean_text(base.get("env_key_instructions"))),
        )

    def provider_payload(
        self,
        provider_id: str,
        model_id: str | None = None,
    ) -> dict[str, Any]:
        clean_id = _clean_text(provider_id)
        base = self._base_providers.get(clean_id, {})
        config = self._model_configs.get(clean_id, {})
        extension = self._extension_providers.get(clean_id, {})
        if clean_id in self._composition_errors and clean_id not in self._base_providers:
            return {}
        if not base and not config and not extension:
            return {}
        model = self.get_model(clean_id, model_id) if model_id else None
        levels = (
            model_thinking_levels(model, configured_reasoning_effort=_clean_text(base.get("reasoning_effort")))
            if model is not None and model.reasoning else ()
        )
        metadata = {
            "reasoning_effort_levels": list(levels),
            "context_window": model.context_window if model is not None else 0,
            "context_window_source": (
                model.context_window_source if model is not None else ""
            ),
            "context_window_verified": (
                model.context_window_verified if model is not None else False
            ),
            "max_context_window": (
                model.max_context_window if model is not None else 0
            ),
            "max_context_window_source": (
                model.max_context_window_source if model is not None else ""
            ),
            "max_context_window_verified": (
                model.max_context_window_verified if model is not None else False
            ),
            "max_output_tokens": (
                model.max_output_tokens if model is not None else 0
            ),
            "max_output_tokens_source": (
                model.max_output_tokens_source if model is not None else ""
            ),
            "max_output_tokens_verified": (
                model.max_output_tokens_verified if model is not None else False
            ),
            "default_reasoning_effort": (
                default_model_thinking_level(model, levels) if model is not None else ""
            ),
            "default_reasoning_summary": (
                model.default_reasoning_summary if model is not None else ""
            ),
        }
        levels = metadata["reasoning_effort_levels"]
        configured_effort = _clean_text(base.get("reasoning_effort")).lower()
        wire_api = model.api if model is not None else ""
        normalized_wire_api = {
            "anthropic-messages": "anthropic",
            "openai-responses": "responses",
            "openai-completions": "chat",
        }.get(wire_api, wire_api)
        effective_effort = (
            normalize_reasoning_effort(
                model.id if model is not None else "",
                normalized_wire_api,
                configured_effort,
                levels,
                metadata["default_reasoning_effort"],
            )
            if levels else ""
        )
        from backend.llm.model_catalog import scoped_custom_model_catalog

        with scoped_custom_model_catalog(self._custom_model_catalog, provider_id=clean_id):
            wire_effort = reasoning_effort_wire_value(model.id if model is not None else "", effective_effort, wire_api)
            wire_map = reasoning_effort_wire_map(model.id if model is not None else "", levels, wire_api)
        return {
            "provider_id": clean_id,
            "model_metadata": {model.id: copy_model_info_metadata(model.extra)} if model is not None else {},
            "display_name": (_clean_text(extension.get("name")) or _clean_text(config.get("name"))
                             or _clean_text(base.get("name")) or clean_id),
            "base_url": (_clean_text(extension.get("base_url")) or _clean_text(config.get("base_url"))
                         or _clean_text(base.get("base_url"))),
            "wire_api": wire_api,
            "proxy_mode": _clean_text(base.get("proxy_mode")) or "inherit",
            "models_source": ("extension" if clean_id in self._extension_providers
                              else "models_json" if clean_id in self._model_configs
                              else _clean_text(base.get("models_source")) or "settings"),
            "reasoning_effort": configured_effort,
            "configured_reasoning_effort": configured_effort,
            "effective_reasoning_effort": effective_effort,
            "wire_reasoning_effort": wire_effort,
            "reasoning_effort_wire_map": wire_map,
            "reasoning_effort_supported": bool(levels),
            "reasoning_effort_levels": levels,
            "context_window": metadata["context_window"],
            "context_window_source": str(metadata["context_window_source"]),
            "context_window_verified": bool(metadata["context_window_verified"]),
            "max_context_window": metadata["max_context_window"],
            "max_context_window_source": str(metadata["max_context_window_source"]),
            "max_context_window_verified": bool(metadata["max_context_window_verified"]),
            "max_output_tokens": metadata["max_output_tokens"],
            "max_output_tokens_source": str(metadata["max_output_tokens_source"]),
            "max_output_tokens_verified": bool(metadata["max_output_tokens_verified"]),
            "default_reasoning_effort": str(metadata["default_reasoning_effort"]),
            "default_reasoning_summary": str(metadata["default_reasoning_summary"]),
            "supports_hosted_web_search": model.supports_hosted_web_search if model is not None else None,
            "supports_search_tool": model.supports_search_tool if model is not None else False,
            "input_modalities": list(model.input) if model is not None else [],
            "declared_reasoning_effort_levels": list(model.reasoning_effort_levels) if model is not None else [],
            "thinking_budget": int(base.get("thinking_budget") or 0),
            "parallel_tool_calls": model.parallel_tool_calls if model is not None else None,
            "native_compaction": model.native_compaction if model is not None else None,
            "comp_hash": model.comp_hash if model is not None else None,
        }


__all__ = [
    "ModelDefinition",
    "ModelRuntime",
    "SUPPORTED_REASONING_LEVELS",
    "ProviderAdapterSpec",
    "ProviderDefinition",
    "ProviderRegistrationError",
    "UnsupportedProviderCapabilityError",
    "apply_model_thinking_level",
    "clear_api_key_cache",
    "clamp_model_thinking_level",
    "config_with_model_budget",
    "default_model_thinking_level",
    "model_thinking_levels",
    "resolve_config_value",
]
