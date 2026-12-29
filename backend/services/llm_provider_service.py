from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import logging
import os
import random
import re
import threading
import time
from collections.abc import Mapping
from contextlib import nullcontext
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from enum import Enum
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any, Awaitable, Callable
from urllib.parse import urlsplit

import httpx

from backend.atomic_io import atomic_write_text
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
    _effective_provider_endpoint,
    _provider_key_scope,
    _get_llm_section,
    _load_settings_json,
    _profile_api_key,
    validate_provider_base_url,
)
from backend.llm.provider_contracts import CatalogModel, ModelOrigin, normalize_model_limit
from backend.llm.reasoning_effort import normalize_reasoning_effort, reasoning_effort_levels
from backend.llm.proxy_policy import normalize_provider_proxy_mode
from backend.application_network import ApplicationNetworkDenied, SourceHttpOptions
from backend.network.native import SourceTransportError

from backend.services import llm_provider_helpers as _llm_provider_helpers
from backend.services.llm_provider_helpers import (
    MAX_MODELS_RESPONSE_BYTES,
    ModelDiscovery,
    _build_anthropic_models_url,
    _build_openai_models_url,
    _extract_model_discovery,
    _fetch_anthropic_models,
    _fetch_openai_compatible_models,
    _http_error_message,
    _http_error_status,
    _is_network_error,
    _manual_models_from_payload,
    _merge_models,
    _normalize_provider_value,
    _provider_request_headers,
    _select_refreshed_model,
    _set_header_case_insensitive,
    _status_hint_for_provider,
)
from backend.version import __version__ as _MINICODE_CLIENT_VERSION

logger = logging.getLogger(__name__)

FetchModels = Callable[..., Awaitable[list[str]]]

MODEL_CACHE_FILE = "models_cache.json"
DEFAULT_MODEL_CACHE_TTL_SECONDS = 300.0
INVALIDATED_FETCHED_AT = "1970-01-01T00:00:00+00:00"
_ORIGINATOR_SAFE_RE = re.compile(r"[^a-zA-Z0-9._-]+")
_AUTH_SENSITIVE_HEADER_KEYS = frozenset({
    "authorization",
    "x-api-key",
    "api-key",
    "x-auth-token",
    "x-goog-api-key",
    "cookie",
    "proxy-authorization",
})


class RefreshStrategy(str, Enum):
    """1:1 Codex `models_manager::RefreshStrategy`."""

    IN_MEMORY = "in_memory"
    ONLINE = "online"
    OFFLINE = "offline"
    ONLINE_IF_UNCACHED = "online_if_uncached"

    @classmethod
    def parse(
        cls,
        raw: RefreshStrategy | str | None,
        *,
        default: RefreshStrategy = ONLINE,
    ) -> RefreshStrategy:
        if raw is None:
            return default
        if isinstance(raw, cls):
            return raw
        if not isinstance(raw, str):
            raise ValueError(f"invalid RefreshStrategy: {raw!r}")
        normalized = raw.strip().replace("-", "_").lower()
        aliases = {
            "in_memory": cls.IN_MEMORY,
            "inmemory": cls.IN_MEMORY,
            "online": cls.ONLINE,
            "offline": cls.OFFLINE,
            "online_if_uncached": cls.ONLINE_IF_UNCACHED,
            "onlineifuncached": cls.ONLINE_IF_UNCACHED,
        }
        resolved = aliases.get(normalized)
        if resolved is None:
            raise ValueError(f"invalid RefreshStrategy: {raw!r}")
        return resolved


class ModelsCacheError(RuntimeError):
    """Error raised when a models cache backend fails an operation."""


_MODELS_FILE_LOCKS_GUARD = threading.Lock()
_MODELS_FILE_LOCKS: dict[Path, Any] = {}


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _parse_utc_timestamp(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=timezone.utc)


def _format_utc_timestamp(dt: datetime) -> str:
    utc_dt = dt.astimezone(timezone.utc) if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
    return utc_dt.isoformat()


def _resolve_client_version(override: str | None = None) -> str:
    if isinstance(override, str) and override.strip():
        return override.strip()
    return str(_MINICODE_CLIENT_VERSION or "0.0.0").strip() or "0.0.0"


def resolve_models_cache_root() -> Path:
    """Resolve the active STATE_ROOT dynamically so test env overrides stay isolated."""
    env_root = str(os.environ.get("MINICODE_STATE_ROOT") or "").strip()
    if env_root:
        return Path(env_root).expanduser().resolve()
    from backend import config_helpers

    settings_file = getattr(config_helpers, "SETTINGS_FILE", None)
    if isinstance(settings_file, Path):
        return settings_file.parent.expanduser().resolve()
    return Path(config_helpers.STATE_ROOT).expanduser().resolve()


def compute_models_cache_identity(
    *,
    provider: str,
    base_url: str,
    wire_api: str = "",
    api_key: str = "",
    headers: Mapping[str, str] | None = None,
    auth_header: bool = False,
    profile_id: str = "",
    originator: str | None = None,
    extra_scope: Mapping[str, Any] | None = None,
) -> str:
    """Compute an opaque provider+credential identity hash without persisting raw secrets."""
    normalized_provider = str(provider or "").strip().lower()
    normalized_url = str(base_url or "").strip().rstrip("/")
    normalized_wire = str(wire_api or "").strip().lower()
    normalized_profile = str(profile_id or "").strip().lower()
    normalized_originator = str(originator or "").strip().lower()
    key_digest = (
        hashlib.sha256(api_key.strip().encode("utf-8")).hexdigest()
        if isinstance(api_key, str) and api_key.strip()
        else "anonymous"
    )
    header_items: list[tuple[str, str]] = []
    if isinstance(headers, Mapping):
        for name, val in sorted((str(k).strip().lower(), str(v)) for k, v in headers.items() if str(k).strip()):
            if name in _AUTH_SENSITIVE_HEADER_KEYS or name.startswith("x-"):
                header_items.append((name, hashlib.sha256(val.encode("utf-8")).hexdigest()))
            else:
                header_items.append((name, val))
    payload = {
        "provider": normalized_provider,
        "base_url": normalized_url,
        "wire_api": normalized_wire,
        "profile_id": normalized_profile,
        "auth_header": bool(auth_header),
        "api_key_sha256": key_digest,
        "headers": header_items,
        "originator": normalized_originator,
        "extra": dict(extra_scope) if isinstance(extra_scope, Mapping) else {},
    }
    digest = hashlib.sha256(
        json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    ).hexdigest()
    return f"v1:{normalized_provider}:{digest}"


@dataclass(frozen=True)
class ModelsCacheEntry:
    """1:1 Codex `ModelsCacheEntry` stored in `models_cache.json`."""

    fetched_at: str
    models: list[str]
    etag: str | None = None
    client_version: str | None = None
    identity: str | None = None
    model_metadata: dict[str, dict[str, Any]] = field(default_factory=dict)
    native_models: list[dict[str, Any]] | None = None

    def is_invalidated(self) -> bool:
        parsed = _parse_utc_timestamp(self.fetched_at)
        if parsed is None:
            return True
        epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
        return parsed <= epoch

    def is_fresh(self, ttl_seconds: float, *, now: datetime | None = None) -> bool:
        if ttl_seconds <= 0 or self.is_invalidated():
            return False
        parsed = _parse_utc_timestamp(self.fetched_at)
        if parsed is None:
            return False
        current = now if now is not None else _utc_now()
        age = current - parsed
        return age <= timedelta(seconds=float(ttl_seconds))

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "fetched_at": self.fetched_at,
            "models": deepcopy(self.native_models) if self.native_models is not None else list(self.models),
        }
        if self.etag is not None:
            out["etag"] = self.etag
        if self.client_version is not None:
            out["client_version"] = self.client_version
        if self.identity is not None:
            out["identity"] = self.identity
        if self.model_metadata and self.native_models is None:
            out["model_metadata"] = {
                str(model_id): deepcopy(dict(meta))
                for model_id, meta in self.model_metadata.items()
                if isinstance(meta, Mapping)
            }
        return out

    @classmethod
    def from_dict(cls, raw: Any) -> ModelsCacheEntry | None:
        if not isinstance(raw, Mapping):
            return None
        fetched_at = raw.get("fetched_at")
        if not isinstance(fetched_at, str) or not fetched_at.strip():
            return None
        raw_models = raw.get("models")
        if not isinstance(raw_models, list):
            return None
        native_models = None
        raw_identity = raw.get("identity")
        if isinstance(raw_identity, str) and re.fullmatch(r"[0-9a-f]{64}", raw_identity):
            try:
                native_models = _llm_provider_helpers.parse_native_model_catalog({"models": raw_models}, explicit=True)
            except ValueError:
                return None
        models: list[str] = []
        extracted_metadata: dict[str, dict[str, Any]] = {}
        for item in raw_models:
            if isinstance(item, str) and item.strip():
                if item.strip() not in models:
                    models.append(item.strip())
            elif isinstance(item, Mapping):
                discovered = _extract_model_discovery([dict(item)])
                for mid in discovered:
                    if mid not in models:
                        models.append(mid)
                extracted_metadata.update(discovered.model_metadata)
        if native_models is not None:
            models = [item["slug"] for item in native_models]
            extracted_metadata = {item["slug"]: deepcopy(item) for item in native_models}
        raw_meta = raw.get("model_metadata")
        if native_models is None and isinstance(raw_meta, Mapping):
            for model_id, meta in raw_meta.items():
                if isinstance(model_id, str) and isinstance(meta, Mapping):
                    extracted_metadata[model_id] = deepcopy(dict(meta))
        raw_etag = raw.get("etag")
        etag = raw_etag.strip() if isinstance(raw_etag, str) and raw_etag.strip() else None
        raw_version = raw.get("client_version")
        client_version = raw_version.strip() if isinstance(raw_version, str) and raw_version.strip() else None
        raw_identity = raw.get("identity")
        identity = raw_identity.strip() if isinstance(raw_identity, str) and raw_identity.strip() else None
        if native_models is not None:
            if any(raw.get(name) is not None and not isinstance(raw[name], str)
                    for name in ("etag", "client_version", "identity")):
                return None
            etag, client_version, identity = raw_etag, raw_version, raw_identity
        return cls(
            fetched_at=fetched_at.strip(),
            etag=etag,
            client_version=client_version,
            identity=identity,
            models=models,
            model_metadata=extracted_metadata,
            native_models=native_models,
        )


_NATIVE_AUTH_MODES = {"api_key": "ApiKey", "apikey": "ApiKey", "chatgpt": "Chatgpt",
    "chatgptAuthTokens": "ChatgptAuthTokens", "headers": "Headers", "agentIdentity": "AgentIdentity",
    "personalAccessToken": "PersonalAccessToken"}
_NATIVE_BACKEND_AUTH_MODES = frozenset({"chatgpt", "chatgptAuthTokens", "headers", "agentIdentity", "personalAccessToken"})
_NATIVE_MODEL_CATALOG_ORIGINATORS = frozenset({
    "codex_work_cca", "codex_work_web", "codex_work_desktop", "codex_work_mobile", "chatgpt_cca"})


def _native_auth_mode(credential: Mapping[str, Any] | None) -> str | None:
    if credential is None:
        return None
    return "api_key" if credential.get("type") == "api_key" else credential.get("auth_mode")


def native_models_resolved_base_url(provider: Mapping[str, Any], credential: Mapping[str, Any] | None,
                                   auth: Mapping[str, Any]) -> str:
    if provider.get("base_url") is not None:
        return provider["base_url"]
    mode = _native_auth_mode(credential)
    if mode in _NATIVE_BACKEND_AUTH_MODES:
        return "https://chatgpt.com/backend-api/codex"
    if native_provider_uses_fedramp_api_key(provider, credential, auth):
        return "https://gov.api.openai.com/v1"
    return "https://api.openai.com/v1"


def native_provider_uses_fedramp_api_key(provider: Mapping[str, Any], credential: Mapping[str, Any] | None,
                                       auth: Mapping[str, Any]) -> bool:
    # model-provider/auth.rs::uses_fedramp_api_key: name and command auth
    # determine whether an API-key prefix can change a default endpoint.
    if provider["name"] != "OpenAI" or provider.get("auth") is not None:
        return False
    if provider.get("env_key") is not None or provider.get("experimental_bearer_token") is not None:
        return str(auth.get("api_key") or "").startswith("sk-proj-fedramp-")
    return bool(provider.get("requires_openai_auth") and _native_auth_mode(credential) == "api_key"
        and ((credential or {}).get("is_fedramp_account")
             or str(auth.get("api_key") or "").startswith("sk-proj-fedramp-")))


def compute_native_models_cache_identity(provider: Mapping[str, Any], credential: Mapping[str, Any] | None,
                                        auth: Mapping[str, Any]) -> str:
    """Exact length-prefixed models_identity.rs fields; only the digest persists."""
    if provider.get("env_key") is not None or provider.get("experimental_bearer_token") is not None:
        credential = None
    digest = hashlib.sha256()

    def field(value: bytes | str) -> None:
        encoded = value.encode("utf-8") if isinstance(value, str) else value
        digest.update(len(encoded).to_bytes(8, "little"))
        digest.update(encoded)

    def option(value: Any, *, enum: bool = False) -> str:
        if value is None:
            return "None"
        rendered = str(value) if enum else json.dumps(value, ensure_ascii=False)
        return f"Some({rendered})"

    field("models-cache-v1")
    field(provider["name"])
    field(native_models_resolved_base_url(provider, credential, auth))
    if provider.get("model_catalog_url") is not None:
        field("model_catalog_url")
        field(provider["model_catalog_url"])
    query = sorted((provider.get("query_params") or {}).items())
    field(len(query).to_bytes(8, "little"))
    for name, value in query:
        field(name)
        field(value)
    command_auth = provider.get("auth") is not None
    field(bytes([bool(provider.get("requires_openai_auth"))]))
    field(bytes([command_auth]))
    mode = _native_auth_mode(credential)
    field(option(_NATIVE_AUTH_MODES.get(mode), enum=True))
    if credential is not None:
        account_id = credential.get("account_id")
        if mode == "headers":
            account_id = next((value for name, value in (auth.get("headers") or {}).items()
                if name.lower() == "chatgpt-account-id"), account_id)
            if not isinstance(account_id, str) or not account_id or account_id.strip() != account_id:
                account_id = None
        field(option(account_id))
        field(option(credential.get("chatgpt_user_id", credential.get("user_id")) if mode != "headers" else None))
        field(option(credential.get("account_email", credential.get("email")) if mode != "headers" else None))
        plan = credential.get("account_plan_type") if mode != "headers" else None
        plans = {"free": "Free", "go": "Go", "plus": "Plus", "pro": "Pro", "prolite": "ProLite",
            "promax": "ProMax", "team": "Team", "self_serve_business_prolite": "SelfServeBusinessProLite",
            "self_serve_business_usage_based": "SelfServeBusinessUsageBased", "business": "Business",
            "ent26": "Ent26", "enterprise_cbp_automation": "EnterpriseCbpAutomation",
            "enterprise_cbp_usage_based": "EnterpriseCbpUsageBased", "enterprise": "Enterprise", "hc": "Enterprise",
            "education": "Edu", "edu": "Edu", "edu_plus": "EduPlus", "edu_pro": "EduPro",
            "sci": "Sci", "sci_plus": "SciPlus"}
        plan_enum = plans.get(str(plan).lower(), "Unknown") if plan is not None else (
            "Unknown" if mode in {"chatgpt", "chatgptAuthTokens"} else None)
        field(option(plan_enum, enum=True))
        raw_plan = credential.get("chatgpt_plan_type_raw", credential.get("account_plan_type_raw", plan)) if mode != "headers" else None
        field(option(raw_plan))
        field(bytes([bool(credential.get("is_fedramp_account")) if mode != "headers" else False]))
    stable_account = bool(credential is not None and account_id is not None and (
        (mode == "headers" and not command_auth) or (mode in {"chatgpt", "chatgptAuthTokens", "agentIdentity"}
            and (credential.get("chatgpt_user_id", credential.get("user_id")) is not None
                 or credential.get("account_email", credential.get("email")) is not None))))
    headers = {str(name).lower(): str(value) for name, value in (provider.get("headers") or {}).items()}
    if not stable_account or provider.get("env_key") is not None or provider.get("experimental_bearer_token") is not None:
        headers.update({str(name).lower(): str(value) for name, value in (auth.get("headers") or {}).items()})
        if auth.get("api_key"):
            headers["authorization"] = f"Bearer {auth['api_key']}"
    header_items = sorted(headers.items())
    field(len(header_items).to_bytes(8, "little"))
    for name, value in header_items:
        field(name)
        field(value)
    if provider.get("gateway_oauth") is not None:
        field(json.dumps(provider["gateway_oauth"], separators=(",", ":"), ensure_ascii=False))
    return digest.hexdigest()


def _sanitize_originator_suffix(originator: str) -> str:
    cleaned = _ORIGINATOR_SAFE_RE.sub("_", str(originator or "").strip().lower()).strip("._-")
    return cleaned or "default"


class FileModelsCache:
    """1:1 Codex `FileModelsCache` backed by atomic `models_cache.json` with 300s TTL and identity scoping."""

    def __init__(
        self,
        cache_path: Path | None = None,
        cache_ttl_seconds: float = DEFAULT_MODEL_CACHE_TTL_SECONDS,
    ) -> None:
        self.cache_path = (
            Path(cache_path).expanduser().resolve()
            if cache_path is not None
            else (resolve_models_cache_root() / MODEL_CACHE_FILE)
        )
        self.cache_ttl_seconds = float(cache_ttl_seconds)
        with _MODELS_FILE_LOCKS_GUARD:
            self._lock = _MODELS_FILE_LOCKS.setdefault(self.cache_path, threading.RLock())

    def for_originator(self, originator: str) -> FileModelsCache:
        """Return an isolated cache file for a distinct catalog originator."""
        suffix = _sanitize_originator_suffix(originator)
        stem = self.cache_path.stem
        target = self.cache_path.with_name(f"{stem}.{suffix}.json")
        return FileModelsCache(cache_path=target, cache_ttl_seconds=self.cache_ttl_seconds)

    def _read_raw_document(self) -> dict[str, Any] | None:
        if not self.cache_path.exists():
            return None
        try:
            text = self.cache_path.read_text(encoding="utf-8")
            parsed = json.loads(text)
        except (OSError, json.JSONDecodeError) as exc:
            raise ModelsCacheError(f"failed to read models cache {self.cache_path}: {exc}") from exc
        if not isinstance(parsed, dict):
            raise ModelsCacheError(f"invalid models cache payload in {self.cache_path}")
        return parsed

    def _extract_entries(self, doc: Mapping[str, Any]) -> tuple[ModelsCacheEntry | None, dict[str, ModelsCacheEntry]]:
        top = ModelsCacheEntry.from_dict(doc)
        if top is not None and top.identity is not None and re.fullmatch(r"[0-9a-f]{64}", top.identity):
            # Native FileModelsCache retains one selected provider/auth snapshot.
            # The settings-form v1 cache keeps its separate legacy partitions.
            return top, {top.identity: top}
        entries: dict[str, ModelsCacheEntry] = {}
        raw_entries = doc.get("entries")
        if isinstance(raw_entries, Mapping):
            for key, raw_entry in raw_entries.items():
                parsed = ModelsCacheEntry.from_dict(raw_entry)
                if parsed is not None and parsed.identity:
                    entries[str(key)] = parsed
        if top is not None and top.identity and top.identity not in entries:
            entries[top.identity] = top
        return top, entries

    def _write_entries(
        self,
        active_entry: ModelsCacheEntry,
        entries: Mapping[str, ModelsCacheEntry],
    ) -> None:
        payload = active_entry.to_dict()
        serialized_entries = {
            ident: entry.to_dict()
            for ident, entry in entries.items()
            if ident and entry.identity == ident
        }
        if serialized_entries and not (active_entry.identity and re.fullmatch(r"[0-9a-f]{64}", active_entry.identity)):
            payload["entries"] = serialized_entries
        try:
            self.cache_path.parent.mkdir(parents=True, exist_ok=True)
            atomic_write_text(
                self.cache_path,
                json.dumps(payload, indent=2, ensure_ascii=False) + "\n",
            )
        except OSError as exc:
            raise ModelsCacheError(f"failed to write models cache {self.cache_path}: {exc}") from exc

    def load_entry(
        self,
        *,
        client_version: str,
        identity: str | None,
        allow_stale: bool = False,
        now: datetime | None = None,
    ) -> ModelsCacheEntry | None:
        """Load a scoped entry matching `client_version` and `identity`.

        Unscoped legacy entries (identity is None) are always treated as cache misses.
        """
        if not identity:
            return None
        with self._lock:
            doc = self._read_raw_document()
            if doc is None:
                return None
            top, entries = self._extract_entries(doc)
            # A native request only reads the one top-level snapshot. Legacy
            # settings-form partitions cannot resurrect a retired native owner.
            candidate = top if re.fullmatch(r"[0-9a-f]{64}", identity) else entries.get(identity)
            if candidate is None and top is not None and top.identity == identity:
                candidate = top
            if candidate is None:
                return None
            if candidate.identity != identity:
                return None
            if candidate.client_version != client_version:
                return None
            if candidate.is_invalidated():
                return None
            if not allow_stale and not candidate.is_fresh(self.cache_ttl_seconds, now=now):
                return None
            return candidate

    def load(
        self,
        client_version: str,
        *,
        identity: str | None = None,
        now: datetime | None = None,
    ) -> ModelsCacheEntry | None:
        """Load a fresh entry for `client_version` and `identity` (1:1 Codex `ModelsCache::load`)."""
        return self.load_entry(
            client_version=client_version,
            identity=identity,
            allow_stale=False,
            now=now,
        )

    def store(self, entry: ModelsCacheEntry) -> None:
        """Atomically persist `entry`, isolating partitions by `identity`."""
        with self._lock:
            entries: dict[str, ModelsCacheEntry] = {}
            try:
                doc = self._read_raw_document()
            except ModelsCacheError:
                doc = None
            if doc is not None:
                _, entries = self._extract_entries(doc)
            if entry.identity:
                entries[entry.identity] = entry
            self._write_entries(entry, entries)

    def refresh_ttl(
        self,
        client_version: str,
        identity: str,
        etag: str,
        *,
        force: bool = False,
        now: datetime | None = None,
    ) -> bool:
        """Extend freshness in place ONLY when version, identity, and ETag all match.

        1:1 Codex `FileModelsCache::refresh_ttl`:
        - Works even if the stored entry has already expired.
        - Never touches the file when version/identity/etag do not match.
        - When `force=False`, skips redundant writes if still within `ttl / 2`.
        """
        if not client_version or not identity or not etag:
            return False
        current_time = now if now is not None else _utc_now()
        with self._lock:
            doc = self._read_raw_document()
            if doc is None:
                raise ModelsCacheError("cache not found")
            top, entries = self._extract_entries(doc)
            candidate = entries.get(identity)
            if candidate is None and top is not None and top.identity == identity:
                candidate = top
            if candidate is None:
                return False
            if (
                candidate.client_version != client_version
                or candidate.identity != identity
                or candidate.etag != etag
                or candidate.is_invalidated()
            ):
                return False
            if not force and candidate.is_fresh(self.cache_ttl_seconds / 2.0, now=current_time):
                return False
            renewed = ModelsCacheEntry(
                fetched_at=_format_utc_timestamp(current_time),
                etag=candidate.etag,
                client_version=candidate.client_version,
                identity=candidate.identity,
                models=list(candidate.models),
                model_metadata=deepcopy(candidate.model_metadata),
                native_models=deepcopy(candidate.native_models),
            )
            entries[identity] = renewed
            self._write_entries(renewed, entries)
            return True

    def invalidate(self, client_version: str, identity: str) -> None:
        """Mark the matching scoped entry as invalidated (equivalent to `DateTime::<Utc>::MIN_UTC`)."""
        if not identity:
            return
        with self._lock:
            try:
                doc = self._read_raw_document()
            except ModelsCacheError:
                return
            if doc is None:
                return
            top, entries = self._extract_entries(doc)
            candidate = entries.get(identity)
            if candidate is None and top is not None and top.identity == identity:
                candidate = top
            if candidate is None or candidate.client_version != client_version:
                return
            invalidated = ModelsCacheEntry(
                fetched_at=INVALIDATED_FETCHED_AT,
                etag=None,
                client_version=candidate.client_version,
                identity=identity,
                models=[],
                model_metadata={},
                native_models=[] if candidate.native_models is not None else None,
            )
            entries[identity] = invalidated
            self._write_entries(invalidated, entries)


@dataclass(frozen=True)
class ModelsFetchResult:
    discovery: ModelDiscovery | None = None
    etag: str | None = None
    not_modified: bool = False


_IN_MEMORY_LOCK = threading.RLock()
_IN_MEMORY_CATALOGS: dict[tuple[str, str], ModelsCacheEntry] = {}


def clear_in_memory_models_cache() -> None:
    """Clear process-wide in-memory model catalog snapshots (primarily for tests)."""
    with _IN_MEMORY_LOCK:
        _IN_MEMORY_CATALOGS.clear()


def _in_memory_get(cache_path: Path, identity: str, client_version: str) -> ModelsCacheEntry | None:
    key = (str(cache_path), identity)
    with _IN_MEMORY_LOCK:
        entry = _IN_MEMORY_CATALOGS.get(key)
    if entry is None or entry.is_invalidated():
        return None
    if entry.identity != identity or entry.client_version != client_version:
        return None
    return deepcopy(entry)


def _in_memory_put(cache_path: Path, entry: ModelsCacheEntry) -> None:
    if not entry.identity:
        return
    key = (str(cache_path), entry.identity)
    with _IN_MEMORY_LOCK:
        _IN_MEMORY_CATALOGS[key] = deepcopy(entry)


def _in_memory_invalidate(cache_path: Path, identity: str, client_version: str) -> None:
    if not identity:
        return
    key = (str(cache_path), identity)
    with _IN_MEMORY_LOCK:
        _IN_MEMORY_CATALOGS[key] = ModelsCacheEntry(
            fetched_at=INVALIDATED_FETCHED_AT,
            etag=None,
            client_version=client_version,
            identity=identity,
            models=[],
            model_metadata={},
        )


def _is_in_memory_invalidated(cache_path: Path, identity: str, client_version: str) -> bool:
    key = (str(cache_path), identity)
    with _IN_MEMORY_LOCK:
        entry = _IN_MEMORY_CATALOGS.get(key)
    return (
        entry is not None
        and entry.is_invalidated()
        and entry.identity == identity
        and entry.client_version == client_version
    )


def get_models_cache(
    *,
    cache: FileModelsCache | None = None,
    originator: str | None = None,
    ttl_seconds: float = DEFAULT_MODEL_CACHE_TTL_SECONDS,
) -> FileModelsCache:
    base = cache if cache is not None else FileModelsCache(cache_ttl_seconds=ttl_seconds)
    if originator is not None and str(originator).strip():
        return base.for_originator(str(originator).strip())
    return base


def _extract_etag_header(headers: Any) -> str | None:
    if not isinstance(headers, Mapping) and not hasattr(headers, "get"):
        return None
    for key in ("etag", "ETag", "Etag"):
        val = headers.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    if hasattr(headers, "items"):
        for key, val in headers.items():
            if str(key).lower() == "etag" and isinstance(val, str) and val.strip():
                return val.strip()
    return None


async def _fetch_models_http_with_etag(
    *,
    models_url: str,
    api_key: str,
    headers: Mapping[str, str],
    auth_header: bool,
    wire_api: str,
    proxy_mode: str = "inherit",
    if_none_match: str | None = None,
    max_bytes: int = MAX_MODELS_RESPONSE_BYTES,
) -> ModelsFetchResult:
    request_headers = _provider_request_headers(
        api_key=api_key,
        headers=headers,
        auth_header=auth_header,
        wire_api=wire_api,
    )
    if isinstance(if_none_match, str) and if_none_match.strip():
        _set_header_case_insensitive(request_headers, "If-None-Match", if_none_match.strip())

    async with _llm_provider_helpers.application_http_client(
        models_url,
        proxy_mode=proxy_mode,
        timeout=10.0,
        follow_redirects=False,
    ) as client:
        stream_fn = getattr(client, "stream", None)
        if callable(stream_fn):
            async with stream_fn("GET", models_url, headers=request_headers) as response:
                status_code = getattr(response, "status_code", 200)
                response_etag = _extract_etag_header(getattr(response, "headers", {}))
                if status_code == 304:
                    return ModelsFetchResult(
                        discovery=None,
                        etag=response_etag or (if_none_match.strip() if isinstance(if_none_match, str) else None),
                        not_modified=True,
                    )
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
                payload = json.loads(chunks.decode("utf-8", errors="replace"))
                return ModelsFetchResult(
                    discovery=_extract_model_discovery(payload, require_catalog=True),
                    etag=response_etag,
                    not_modified=False,
                )

        response = await client.get(models_url, headers=request_headers)
        status_code = getattr(response, "status_code", 200)
        response_etag = _extract_etag_header(getattr(response, "headers", {}))
        if status_code == 304:
            return ModelsFetchResult(
                discovery=None,
                etag=response_etag or (if_none_match.strip() if isinstance(if_none_match, str) else None),
                not_modified=True,
            )
        response.raise_for_status()
        raw_content = getattr(response, "content", None)
        if isinstance(raw_content, (bytes, bytearray)) and len(raw_content) > max_bytes:
            raise ValueError(
                f"Models endpoint response exceeded maximum allowed size ({max_bytes} bytes)"
            )
        payload = response.json()
        return ModelsFetchResult(
            discovery=_extract_model_discovery(payload, require_catalog=True),
            etag=response_etag,
            not_modified=False,
        )


def _callback_accepts_kwarg(callback: Callable[..., Any], kwarg_name: str) -> bool:
    try:
        sig = inspect.signature(callback)
    except (TypeError, ValueError):
        return False
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD or param.name == kwarg_name:
            return True
    return False


async def _fetch_models_with_cache(
    *,
    strategy: RefreshStrategy,
    cache: FileModelsCache,
    identity: str,
    client_version: str,
    default_wire_api: str,
    base_url: str,
    api_key: str,
    proxy_mode: str,
    headers: Mapping[str, str],
    auth_header: bool,
    callback: FetchModels,
    is_default_callback: bool,
) -> tuple[list[str], dict[str, dict[str, Any]], str, str | None]:
    """Execute 4-state RefreshStrategy with `models_cache.json` + ETag 304 renewal.

    Returns `(models, model_metadata, cache_status, etag)`.
    """
    if strategy is RefreshStrategy.IN_MEMORY:
        mem = _in_memory_get(cache.cache_path, identity, client_version)
        if mem is not None:
            return list(mem.models), deepcopy(mem.model_metadata), "in_memory_hit", mem.etag
        return [], {}, "in_memory_miss", None

    if strategy is RefreshStrategy.OFFLINE:
        if _is_in_memory_invalidated(cache.cache_path, identity, client_version):
            return [], {}, "invalidated", None
        mem = _in_memory_get(cache.cache_path, identity, client_version)
        if mem is not None and mem.is_fresh(cache.cache_ttl_seconds):
            return list(mem.models), deepcopy(mem.model_metadata), "in_memory_hit", mem.etag
        try:
            disk = await to_thread_cancel_safe(
                cache.load,
                client_version,
                identity=identity,
            )
        except ModelsCacheError as exc:
            logger.warning("models cache load failed: %s", exc)
            disk = None
        if disk is not None:
            _in_memory_put(cache.cache_path, disk)
            return list(disk.models), deepcopy(disk.model_metadata), "disk_hit", disk.etag
        return [], {}, "offline_miss", None

    if strategy is RefreshStrategy.ONLINE_IF_UNCACHED:
        if not _is_in_memory_invalidated(cache.cache_path, identity, client_version):
            mem = _in_memory_get(cache.cache_path, identity, client_version)
            if mem is not None and mem.is_fresh(cache.cache_ttl_seconds):
                return list(mem.models), deepcopy(mem.model_metadata), "in_memory_hit", mem.etag
            try:
                disk = await to_thread_cancel_safe(
                    cache.load,
                    client_version,
                    identity=identity,
                )
            except ModelsCacheError as exc:
                logger.warning("models cache load failed: %s", exc)
                disk = None
            if disk is not None:
                _in_memory_put(cache.cache_path, disk)
                return list(disk.models), deepcopy(disk.model_metadata), "disk_hit", disk.etag

    # Online fetch path (for ONLINE or ONLINE_IF_UNCACHED miss/stale).
    prior_entry: ModelsCacheEntry | None = _in_memory_get(cache.cache_path, identity, client_version)
    if prior_entry is None:
        try:
            prior_entry = await to_thread_cancel_safe(
                cache.load_entry,
                client_version=client_version,
                identity=identity,
                allow_stale=True,
            )
        except ModelsCacheError:
            prior_entry = None
    prior_etag = prior_entry.etag if prior_entry is not None else None

    try:
        if is_default_callback:
            if default_wire_api == "anthropic":
                models_url = _build_anthropic_models_url(base_url)
            else:
                if not base_url.strip():
                    raise ValueError("Provider base URL is required for model discovery")
                models_url = _build_openai_models_url(base_url)
                if not models_url:
                    raise ValueError("Provider models endpoint could not be resolved")
            fetch_result = await _fetch_models_http_with_etag(
                models_url=models_url,
                api_key=api_key,
                headers=headers,
                auth_header=auth_header,
                wire_api=default_wire_api,
                proxy_mode=proxy_mode,
                if_none_match=prior_etag,
            )
        else:
            call_headers = dict(headers)
            if prior_etag and _callback_accepts_kwarg(callback, "if_none_match"):
                raw_result = await callback(
                    base_url,
                    api_key,
                    proxy_mode=proxy_mode,
                    headers=call_headers,
                    auth_header=auth_header,
                    if_none_match=prior_etag,
                )
            else:
                raw_result = await _call_provider_helper(
                    callback,
                    base_url,
                    api_key,
                    proxy_mode=proxy_mode,
                    headers=call_headers,
                    auth_header=auth_header,
                )
            if isinstance(raw_result, ModelsFetchResult):
                fetch_result = raw_result
            else:
                meta = deepcopy(dict(getattr(raw_result, "model_metadata", {}) or {}))
                resp_etag = getattr(raw_result, "etag", None)
                not_mod = bool(getattr(raw_result, "not_modified", False))
                fetch_result = ModelsFetchResult(
                    discovery=None if not_mod else ModelDiscovery(list(raw_result), meta),
                    etag=resp_etag if isinstance(resp_etag, str) and resp_etag.strip() else None,
                    not_modified=not_mod,
                )
    except Exception as exc:
        status_code = _http_error_status(exc)
        if status_code in {401, 403}:
            _in_memory_invalidate(cache.cache_path, identity, client_version)
            try:
                await to_thread_cancel_safe(cache.invalidate, client_version, identity)
            except ModelsCacheError as cache_exc:
                logger.warning("failed to invalidate models cache: %s", cache_exc)
        raise

    if fetch_result.not_modified and prior_entry is not None:
        effective_etag = prior_etag or fetch_result.etag
        if effective_etag:
            try:
                await to_thread_cancel_safe(
                    cache.refresh_ttl,
                    client_version,
                    identity,
                    effective_etag,
                    force=True,
                )
            except ModelsCacheError as exc:
                logger.warning("failed to renew models cache TTL after 304: %s", exc)
        renewed = ModelsCacheEntry(
            fetched_at=_format_utc_timestamp(_utc_now()),
            etag=effective_etag,
            client_version=client_version,
            identity=identity,
            models=list(prior_entry.models),
            model_metadata=deepcopy(prior_entry.model_metadata),
        )
        _in_memory_put(cache.cache_path, renewed)
        return (
            list(renewed.models),
            deepcopy(renewed.model_metadata),
            "revalidated_304",
            renewed.etag,
        )

    discovery = fetch_result.discovery
    discovered_models = list(discovery) if discovery is not None else []
    discovered_meta = deepcopy(discovery.model_metadata) if discovery is not None else {}
    # A successful empty catalog replaces its prior contents, just like
    # models-manager's fetch_and_update_models. Failed fetches return above.
    if discovery is not None:
        entry = ModelsCacheEntry(
            fetched_at=_format_utc_timestamp(_utc_now()),
            etag=fetch_result.etag,
            client_version=client_version,
            identity=identity,
            models=discovered_models,
            model_metadata=discovered_meta,
        )
        _in_memory_put(cache.cache_path, entry)
        try:
            await to_thread_cancel_safe(cache.store, entry)
        except ModelsCacheError as exc:
            logger.warning("failed to write models cache: %s", exc)
    return discovered_models, discovered_meta, "fetched", fetch_result.etag


async def refresh_if_new_etag(
    request: Any,
    etag: str,
    *,
    originator: str | None = None,
    models_cache: FileModelsCache | None = None,
    client_version: str | None = None,
    fetch_anthropic_models: FetchModels = _fetch_anthropic_models,
    fetch_openai_models: FetchModels = _fetch_openai_compatible_models,
) -> dict[str, Any]:
    """1:1 Codex `OpenAiModelsManager::refresh_if_new_etag`.

    If the cached entry for the current provider/credential identity already has
    `etag`, renew TTL in place without issuing a network request; otherwise
    perform an `ONLINE` refresh.
    """
    cache = get_models_cache(cache=models_cache, originator=originator)
    version = _resolve_client_version(client_version)
    offline = await refresh_llm_models(
        request,
        refresh_strategy=RefreshStrategy.OFFLINE,
        originator=originator,
        models_cache=models_cache,
        client_version=version,
        fetch_anthropic_models=fetch_anthropic_models,
        fetch_openai_models=fetch_openai_models,
    )
    identity = str(offline.get("cache_identity") or "").strip()
    if identity and etag:
        stored = await to_thread_cancel_safe(
            cache.load_entry,
            client_version=version,
            identity=identity,
            allow_stale=True,
        )
        if stored is not None and stored.etag == etag:
            await to_thread_cancel_safe(cache.refresh_ttl, version, identity, etag, force=False)
            renewed = ModelsCacheEntry(
                fetched_at=_format_utc_timestamp(_utc_now()),
                etag=stored.etag,
                client_version=stored.client_version,
                identity=stored.identity,
                models=list(stored.models),
                model_metadata=deepcopy(stored.model_metadata),
            )
            _in_memory_put(cache.cache_path, renewed)
            return {
                **offline,
                "models": _merge_models(list(renewed.models), str(offline.get("selected_model") or "")),
                "source": "live",
                "cache_status": "etag_unchanged_renewed",
                "etag": etag,
            }
    return await refresh_llm_models(
        request,
        refresh_strategy=RefreshStrategy.ONLINE,
        originator=originator,
        models_cache=models_cache,
        client_version=version,
        fetch_anthropic_models=fetch_anthropic_models,
        fetch_openai_models=fetch_openai_models,
    )


def load_cached_models_for_provider_settings(
    provider_id: str,
    provider_settings: Mapping[str, Any],
    *,
    refresh_strategy: RefreshStrategy = RefreshStrategy.OFFLINE,
    originator: str | None = None,
    models_cache: FileModelsCache | None = None,
    client_version: str | None = None,
) -> ModelsCacheEntry | None:
    """Read an identity-scoped cached catalog entry for `handle_model_list` (in_memory/offline)."""
    cache = get_models_cache(cache=models_cache, originator=originator)
    version = _resolve_client_version(client_version)
    base_url = str(provider_settings.get("base_url") or "").strip()
    wire_api = str(provider_settings.get("wire_api") or "").strip()
    api_key = str(provider_settings.get("api_key") or "").strip()
    auth_header = bool(provider_settings.get("auth_header", False))
    raw_headers = provider_settings.get("default_headers") or provider_settings.get("headers") or {}
    headers_map = dict(raw_headers) if isinstance(raw_headers, Mapping) else (dict(raw_headers) if isinstance(raw_headers, tuple) else {})
    identity = compute_models_cache_identity(
        provider=provider_id,
        base_url=base_url,
        wire_api=wire_api,
        api_key=api_key,
        headers=headers_map,
        auth_header=auth_header,
        profile_id=str(provider_settings.get("profile_id") or ""),
        originator=originator,
    )
    if refresh_strategy is RefreshStrategy.IN_MEMORY:
        return _in_memory_get(cache.cache_path, identity, version)
    if _is_in_memory_invalidated(cache.cache_path, identity, version):
        return None
    mem = _in_memory_get(cache.cache_path, identity, version)
    if mem is not None and mem.is_fresh(cache.cache_ttl_seconds):
        return mem
    try:
        disk = cache.load(version, identity=identity)
    except ModelsCacheError:
        return None
    if disk is not None:
        _in_memory_put(cache.cache_path, disk)
    return disk


class NativeModelsCatalogError(RuntimeError):
    def __init__(self, message: str, *, status_code: int | None = None, credentials_rejected: bool = False):
        super().__init__(message)
        self.status_code = status_code
        self.credentials_rejected = credentials_rejected


class NoopModelsCache:
    """ModelCatalogSettings::default has no disk cache for temporary catalogs."""

    def for_originator(self, _originator):
        return self

    def load(self, *_args, **_kwargs):
        return None

    def store(self, _entry):
        pass

    def refresh_ttl(self, *_args, **_kwargs):
        return False

    def invalidate(self, *_args, **_kwargs):
        pass


def _native_retry_after_delay(value: str | None) -> float | None:
    """http-client/retry_after.rs accepts u64 delay seconds or an HTTP date."""
    if value is None:
        return None
    value = value.strip()
    if value and value.isascii() and value.isdigit():
        seconds = int(value)
        return float(seconds) if seconds <= (1 << 64) - 1 else None
    # httpdate accepts IMF-fixdate and the two obsolete HTTP date forms.
    date_forms = (r"[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT",
        r"[A-Z][a-z]+, \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT",
        r"[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}")
    if not any(re.fullmatch(form, value) for form in date_forms):
        return None
    try:
        target = parsedate_to_datetime(value)
        if target.tzinfo is None:
            target = target.replace(tzinfo=timezone.utc)
        return max(0.0, (target - _utc_now()).total_seconds())
    except (ValueError, TypeError, OverflowError):
        return None


async def fetch_native_models_http(provider: Mapping[str, Any], auth: Mapping[str, Any], *,
                                   client_version: str, network_policy=None, originator: str | None = None):
    """OpenAiModelsEndpoint transport: exact routing and request-time credentials."""
    url = _llm_provider_helpers.native_models_request_url(provider, client_version)
    headers = dict(provider.get("headers") or {})
    for name, value in (auth.get("headers") or {}).items():
        _set_header_case_insensitive(headers, name, value)
    if auth.get("api_key"):
        _set_header_case_insensitive(headers, "Authorization", f"Bearer {auth['api_key']}")
    if originator is not None:
        _set_header_case_insensitive(headers, "originator", originator)
    explicit = provider.get("model_catalog_url") is not None
    gateway = provider.get("gateway_oauth") or {}
    reject_redirects = explicit or gateway.get("credential_export") is not None
    try:
        async with _llm_provider_helpers.application_http_client(url,
                proxy_mode=provider.get("proxy_mode") or "inherit", timeout=5.0,
                source_options=SourceHttpOptions(sensitive_header_protection=gateway.get("credential_export") is not None),
                follow_redirects=not reject_redirects,
                **({"policy": network_policy} if network_policy is not None else {})) as client:
            max_retries = min(provider.get("request_max_retries") if provider.get("request_max_retries") is not None else 4, 100)
            for attempt in range(max_retries + 1):
                try:
                    response = await client.get(url, headers=headers)
                    response.raise_for_status()
                    break
                except (SourceTransportError, httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError, httpx.HTTPStatusError) as exc:
                    retryable = exc.retryable if isinstance(exc, SourceTransportError) else (
                        not isinstance(exc, httpx.HTTPStatusError) or 500 <= exc.response.status_code < 600)
                    if not retryable or attempt >= max_retries:
                        raise
                    retry_after = exc.response.headers.get("retry-after") if isinstance(exc, httpx.HTTPStatusError) else None
                    delay = (max(0.0, exc.retry_deadline - time.monotonic())
                        if isinstance(exc, SourceTransportError) and exc.retry_deadline is not None
                        else _native_retry_after_delay(retry_after))
                    if delay is None:
                        delay = int(200 * 2**attempt * random.uniform(0.9, 1.1)) / 1000
                    await asyncio.sleep(delay)
            models = _llm_provider_helpers.parse_native_model_catalog(response.json(), explicit=explicit)
            return models, response.headers.get("etag")
    except SourceTransportError as exc:
        if exc.variant == "Http":
            raise NativeModelsCatalogError(f"models catalog request failed (HTTP {exc.status_code})",
                status_code=exc.status_code) from None
        raise NativeModelsCatalogError("models catalog request failed") from None
    except httpx.HTTPStatusError as exc:
        # Explicit providers may echo secrets in URLs, headers or response bodies.
        raise NativeModelsCatalogError(f"models catalog request failed (HTTP {exc.response.status_code})",
            status_code=exc.response.status_code) from None
    except (httpx.HTTPError, json.JSONDecodeError) as exc:
        raise NativeModelsCatalogError("models catalog request failed" if isinstance(exc, httpx.HTTPError)
            else "failed to decode models response") from None


class NativeModelsCatalog:
    """Provider/auth-owned native catalog with fenced publication and four refresh modes."""

    @staticmethod
    def normalize_originator(originator: str | None) -> str | None:
        return originator if originator in _NATIVE_MODEL_CATALOG_ORIGINATORS else None

    def __init__(self, *, capture: Callable[[], tuple[dict[str, Any], dict[str, Any] | None, dict[str, Any]]],
                 refresh_auth: Callable[[], Awaitable[None]], cache: FileModelsCache | None = None,
                 client_version: str | None = None, originator: str | None = None, network_policy=None,
                 assert_current: Callable[[], None] | None = None, fallback_models: list[dict[str, Any]] | None = None):
        originator = self.normalize_originator(originator)
        def capture_for_catalog():
            provider, credential, auth = capture()
            if originator is not None:
                provider, auth = deepcopy(provider), deepcopy(auth)
                old_originator = next((value for name, value in (provider.get("headers") or {}).items()
                    if name.lower() == "originator"), None)
                provider["headers"] = {name: value for name, value in (provider.get("headers") or {}).items()
                    if name.lower() != "originator"}
                provider["headers"]["originator"] = originator
                # MiniCode auth resolution includes configured provider headers;
                # remove that duplicate so the cloned endpoint owns originator.
                auth["headers"] = {name: value for name, value in (auth.get("headers") or {}).items()
                    if name.lower() != "originator" or value != old_originator}
            return provider, credential, auth
        self.capture = capture_for_catalog
        self.refresh_auth = refresh_auth
        self.cache = get_models_cache(cache=cache, originator=originator)
        self.client_version = _resolve_client_version(client_version)
        self.originator = originator
        self.network_policy = network_policy
        self.assert_current = assert_current
        self.fallback_models = deepcopy(fallback_models)
        self.entry: ModelsCacheEntry | None = None
        self._lock = asyncio.Lock()
        self.last_status = "uninitialized"

    @staticmethod
    def discovery_disabled(provider: Mapping[str, Any], credential: Mapping[str, Any] | None) -> bool:
        explicit_key = provider.get("env_key") is not None or provider.get("experimental_bearer_token") is not None
        gateway_catalog = NativeModelsCatalog.supports_gateway_catalog(provider)
        uses_api_key = explicit_key or (_native_auth_mode(credential) in {"api_key", "apikey"}
            and (not gateway_catalog or provider.get("requires_openai_auth")))
        supports_api_key = provider.get("model_catalog_url") is not None or (
            provider["name"] == "OpenAI" and provider.get("base_url") is None)
        return bool(uses_api_key and provider.get("auth") is None
            and (not supports_api_key or not provider.get("api_key_model_discovery_enabled", True)))

    @staticmethod
    def supports_gateway_catalog(provider: Mapping[str, Any]) -> bool:
        if provider["name"] == "OpenAI" or provider.get("gateway_oauth") is None:
            return False
        base, catalog = provider.get("base_url"), provider.get("model_catalog_url")
        if not base or not catalog:
            return False
        def origin(value):
            parsed = urlsplit(value)
            if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username is not None:
                return None
            return (parsed.scheme, parsed.hostname, parsed.port or (443 if parsed.scheme == "https" else 80))
        try:
            return origin(base) is not None and origin(base) == origin(catalog)
        except ValueError:
            return False

    def _identity(self) -> str | None:
        try:
            provider, credential, auth = self.capture()
            return compute_native_models_cache_identity(provider, credential, auth)
        except (SettingsError, ValueError, RuntimeError):
            return None

    def selected_models(self) -> list[dict[str, Any]] | None:
        catalog = self.model_catalog()
        return None if catalog is None else [dict(entry.model) for entry in catalog]

    def model_catalog(self) -> list[CatalogModel] | None:
        """Source CatalogState keeps provider IDs beside the merged snapshot.

        Assign origins from the selected local state, not fields supplied by
        a provider. selected_models and ModelsCacheEntry keep their wire shape.
        """
        provider, credential, auth = self.capture()
        entry = self.entry
        if (not self.discovery_disabled(provider, credential) and entry is not None
                and entry.identity == compute_native_models_cache_identity(provider, credential, auth)):
            records = deepcopy(entry.native_models or [])
            provider_model_ids = {model["slug"] for model in records}
            if self.fallback_models is None or self._remote_only(provider, credential, records):
                return [CatalogModel(model, ModelOrigin.PROVIDER) for model in records]
            bundled = deepcopy(self.fallback_models)
            positions = {model["slug"]: index for index, model in enumerate(bundled)}
            for model in records:
                index = positions.get(model["slug"])
                if index is None:
                    bundled.append(model)
                else:
                    bundled[index] = model
            return [CatalogModel(model, ModelOrigin.PROVIDER if model["slug"] in provider_model_ids
                else ModelOrigin.BUNDLED) for model in bundled]
        # Explicit provider catalogs are authoritative, with no bundled/fuzzy fallback.
        fallback = [] if provider.get("model_catalog_url") is not None else deepcopy(self.fallback_models)
        return None if fallback is None else [CatalogModel(model, ModelOrigin.BUNDLED) for model in fallback]

    @staticmethod
    def _remote_only(provider, credential, records) -> bool:
        if provider.get("model_catalog_url") is not None:
            return True
        has_key = (provider.get("env_key") is not None or provider.get("experimental_bearer_token") is not None
            or _native_auth_mode(credential) in {"api_key", "apikey"})
        key_discovery = has_key and provider.get("auth") is None and (
            provider["name"] == "OpenAI" and provider.get("base_url") is None)
        return bool(any(model["visibility"] == "list" for model in records)
            and (key_discovery or _native_auth_mode(credential) in _NATIVE_BACKEND_AUTH_MODES))

    def uses_provider_order(self) -> bool:
        provider, credential, auth = self.capture()
        current = (self.entry is not None and not self.discovery_disabled(provider, credential)
            and self.entry.identity == compute_native_models_cache_identity(provider, credential, auth))
        backend_routes = (provider["name"] == "OpenAI" and (provider.get("base_url") is None
            or provider["base_url"].rstrip("/").endswith("/backend-api/codex")))
        return bool(current and (backend_routes or provider.get("model_catalog_url") is not None)
            and self._remote_only(provider, credential, self.entry.native_models or []))

    def load_cached(self, strategy: RefreshStrategy = RefreshStrategy.OFFLINE) -> bool:
        provider, credential, auth = self.capture()
        if self.discovery_disabled(provider, credential):
            self.last_status = "discovery_disabled"
            return False
        identity = compute_native_models_cache_identity(provider, credential, auth)
        if strategy is RefreshStrategy.IN_MEMORY:
            return self.entry is not None and self.entry.identity == identity
        if self.entry is not None and self.entry.identity == identity and self.entry.is_invalidated():
            # A rejected explicit catalog cannot reload a retained stale file.
            return False
        try:
            entry = self.cache.load(self.client_version, identity=identity)
        except ModelsCacheError:
            entry = None
        if entry is not None and entry.native_models is not None and self._identity() == identity:
            self.entry = entry
            self.last_status = "disk_hit"
            return True
        self.last_status = "offline_miss"
        return False

    async def refresh(self, strategy: RefreshStrategy = RefreshStrategy.ONLINE_IF_UNCACHED) -> None:
        async with self._lock if self.capture()[0].get("model_catalog_url") is not None else nullcontext():
            if self.assert_current is not None:
                self.assert_current()
            provider, credential, _auth = self.capture()
            if self.discovery_disabled(provider, credential):
                self.last_status = "discovery_disabled"
                return
            if strategy is RefreshStrategy.IN_MEMORY:
                return
            if strategy is RefreshStrategy.OFFLINE:
                self.load_cached(strategy)
                return
            if strategy is RefreshStrategy.ONLINE_IF_UNCACHED and self.load_cached(strategy):
                return
            should_refresh = (self.supports_gateway_catalog(provider) or _native_auth_mode(credential) in _NATIVE_BACKEND_AUTH_MODES
                or provider.get("auth") is not None or (_native_auth_mode(credential) in {"api_key", "apikey"}
                    or provider.get("env_key") is not None or provider.get("experimental_bearer_token") is not None))
            if not should_refresh:
                if strategy is RefreshStrategy.ONLINE_IF_UNCACHED:
                    self.load_cached(strategy)
                return
            request_identity = self._identity()
            try:
                models, etag, response_identity = await asyncio.wait_for(self._fetch(), timeout=5.0)
            except Exception as exc:
                access_denied = getattr(exc, "status_code", None) in {401, 403}
                rejected = bool(getattr(exc, "credentials_rejected", False))
                if (provider.get("model_catalog_url") is not None and (access_denied or rejected)
                        and request_identity is not None and request_identity == self._identity()):
                    self.entry = ModelsCacheEntry(fetched_at=INVALIDATED_FETCHED_AT, models=[],
                        client_version=self.client_version, identity=request_identity, native_models=[])
                    self.last_status = "invalidated"
                    try:
                        await to_thread_cancel_safe(self.cache.invalidate, self.client_version, request_identity)
                    except ModelsCacheError:
                        pass
                raise
            if response_identity != self._identity():
                self.last_status = "identity_changed"
                return
            if self.assert_current is not None:
                self.assert_current()
            entry = ModelsCacheEntry(fetched_at=_format_utc_timestamp(_utc_now()),
                models=[model["slug"] for model in models], native_models=models,
                model_metadata={model["slug"]: deepcopy(model) for model in models}, etag=etag,
                client_version=self.client_version, identity=response_identity)
            try:
                def store_current():
                    with getattr(self.cache, "_lock", nullcontext()):
                        if self.assert_current is not None:
                            self.assert_current()
                        if response_identity != self._identity():
                            return
                        self.cache.store(entry)
                await to_thread_cancel_safe(store_current)
            except ModelsCacheError:
                logger.warning("failed to write native models cache")
            if response_identity == self._identity():
                if self.assert_current is not None:
                    self.assert_current()
                self.entry = entry
                self.last_status = "fetched"

    async def _fetch(self):
        await self.refresh_auth()
        provider, credential, auth = self.capture()
        identity = compute_native_models_cache_identity(provider, credential, auth)
        resolved = native_models_resolved_base_url(provider, credential, auth)
        if (provider.get("base_url") is None and provider.get("model_catalog_url") is None
                and (_native_auth_mode(credential) in {"api_key", "apikey"}
                     or provider.get("env_key") is not None or provider.get("experimental_bearer_token") is not None)):
            resolved = "https://gov.chatgpt.com/backend-api/codex" if resolved == "https://gov.api.openai.com/v1" else "https://chatgpt.com/backend-api/codex"
        models, etag = await fetch_native_models_http({**provider, "resolved_base_url": resolved}, auth,
            client_version=self.client_version, network_policy=self.network_policy, originator=self.originator)
        return models, etag, identity

    async def refresh_if_new_etag(self, etag: str) -> None:
        async with self._lock if self.capture()[0].get("model_catalog_url") is not None else nullcontext():
            if (self.entry is not None and self.entry.identity == self._identity() and self.entry.etag == etag):
                await to_thread_cancel_safe(self.cache.refresh_ttl, self.client_version, self.entry.identity, etag)
                self.last_status = "etag_unchanged_renewed"
                return
        await self.refresh(RefreshStrategy.ONLINE)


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


def _matches_saved_endpoint(current: dict[str, Any], provider: str, base_url: str) -> bool:
    saved_provider = str(current.get("provider") or provider).strip().lower()
    saved = _effective_provider_endpoint(saved_provider, str(current.get("base_url") or ""))
    target = _effective_provider_endpoint(provider, base_url)
    return saved_provider == provider and _provider_key_scope(saved) == _provider_key_scope(target)


def _profile_for_discovery(profile_id: str, provider: str, incoming: Any) -> dict[str, Any] | None:
    # Resolve the address and credentials against a single settings snapshot.
    # A draft pointing elsewhere needs no access to the saved credential.
    from backend.config_helpers import _load_effective_settings_json

    settings = _load_effective_settings_json()
    profile = get_provider_profile_settings(profile_id, settings, resolve_credentials=False)
    if profile is None:
        return None
    base_url = _request_text_value(incoming, profile, "base_url", blank_is_value=True)
    if not _matches_saved_endpoint(profile, provider, base_url):
        return profile
    return get_provider_profile_settings(profile_id, settings)


def _discovery_headers(incoming: Any, current: dict[str, Any], same_endpoint: bool) -> dict[str, str]:
    headers = _request_headers(incoming, current)
    if same_endpoint or _request_field_was_set(incoming, "headers"):
        return headers
    from backend.llm.oss_providers import redact_sensitive_headers

    return redact_sensitive_headers(headers)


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
    merged = deepcopy(discovered)
    for name in models:
        entry = configured.get(name, {})
        if not isinstance(entry, Mapping):
            continue
        behavior = deepcopy({key: value for key, value in entry.items() if key in _BEHAVIOR_METADATA_KEYS})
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
    refresh_strategy: RefreshStrategy | str | None = None,
    originator: str | None = None,
    models_cache: FileModelsCache | None = None,
    client_version: str | None = None,
) -> dict[str, Any]:
    """Discover candidates for a provider draft without changing saved settings."""
    provider = _normalize_provider_value(request.provider)
    resolved_strategy = RefreshStrategy.parse(
        refresh_strategy
        if refresh_strategy is not None
        else getattr(request, "refresh_strategy", None),
        default=RefreshStrategy.ONLINE,
    )
    resolved_originator = (
        originator
        if originator is not None
        else getattr(request, "originator", None)
    )
    cache = get_models_cache(cache=models_cache, originator=resolved_originator)
    version = _resolve_client_version(client_version)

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
        discovered_gcp_meta: dict[str, dict[str, Any]] = {}
        source = "manual"
        source_message = ""
        cache_status = "bypassed"
        response_etag: str | None = None
        gcp_identity = compute_models_cache_identity(
            provider="gcp",
            base_url=base_url,
            wire_api="responses",
            api_key=str(merged.get("credentials_path") or merged.get("project_id") or ""),
            headers=headers,
            auth_header=False,
            originator=resolved_originator,
            extra_scope={"location": str(merged.get("location") or "")},
        )
        if not discovery_failure:
            if resolved_strategy in {RefreshStrategy.IN_MEMORY, RefreshStrategy.OFFLINE}:
                models, discovered_gcp_meta, cache_status, response_etag = await _fetch_models_with_cache(
                    strategy=resolved_strategy,
                    cache=cache,
                    identity=gcp_identity,
                    client_version=version,
                    default_wire_api="openai",
                    base_url=base_url,
                    api_key="",
                    proxy_mode=proxy_mode,
                    headers=headers,
                    auth_header=False,
                    callback=fetch_openai_models,
                    is_default_callback=fetch_openai_models is _fetch_openai_compatible_models,
                )
            else:
                if resolved_strategy is RefreshStrategy.ONLINE_IF_UNCACHED:
                    models, discovered_gcp_meta, cache_status, response_etag = await _fetch_models_with_cache(
                        strategy=RefreshStrategy.OFFLINE,
                        cache=cache,
                        identity=gcp_identity,
                        client_version=version,
                        default_wire_api="openai",
                        base_url=base_url,
                        api_key="",
                        proxy_mode=proxy_mode,
                        headers=headers,
                        auth_header=False,
                        callback=fetch_openai_models,
                        is_default_callback=fetch_openai_models is _fetch_openai_compatible_models,
                    )
                if not models:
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
                                models, discovered_gcp_meta, cache_status, response_etag = await _fetch_models_with_cache(
                                    strategy=RefreshStrategy.ONLINE,
                                    cache=cache,
                                    identity=gcp_identity,
                                    client_version=version,
                                    default_wire_api="openai",
                                    base_url=base_url,
                                    api_key=token,
                                    proxy_mode=proxy_mode,
                                    headers=headers,
                                    auth_header=False,
                                    callback=fetch_openai_models,
                                    is_default_callback=fetch_openai_models is _fetch_openai_compatible_models,
                                )
                            if not models:
                                discovery_failure = _model_discovery_failure("gcp", empty=True, has_api_key=bool(token))
                        except Exception as exc:
                            discovery_failure = _model_discovery_failure("gcp", exc=exc, has_api_key=bool(token))
        if models:
            source = "live"
            source_message = (
                "Loaded available models from cached Google Cloud Vertex AI catalog."
                if cache_status in {"in_memory_hit", "disk_hit"}
                else "Fetched available models from Google Cloud Vertex AI endpoint."
            )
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
            "refresh_strategy": resolved_strategy.value,
            "cache_status": cache_status,
            "etag": response_etag,
            "cache_identity": gcp_identity,
            **discovery_failure,
            **_selected_model_capability_payload(
                current,
                selected_model=selected_model,
                model_metadata=discovered_gcp_meta,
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
        cache_status = "bypassed"
        response_etag = None
        oss_identity = compute_models_cache_identity(
            provider=provider,
            base_url=base_url,
            wire_api=wire_api,
            api_key=api_key,
            headers=headers,
            auth_header=False,
            originator=resolved_originator,
        )
        if not discovery_failure:
            cached_oss: ModelsCacheEntry | None = None
            if resolved_strategy is RefreshStrategy.IN_MEMORY:
                cached_oss = _in_memory_get(cache.cache_path, oss_identity, version)
                cache_status = "in_memory_hit" if cached_oss is not None else "in_memory_miss"
            elif resolved_strategy in {RefreshStrategy.OFFLINE, RefreshStrategy.ONLINE_IF_UNCACHED}:
                mem = _in_memory_get(cache.cache_path, oss_identity, version)
                if mem is not None and mem.is_fresh(cache.cache_ttl_seconds):
                    cached_oss = mem
                    cache_status = "in_memory_hit"
                else:
                    try:
                        disk = await to_thread_cancel_safe(cache.load, version, identity=oss_identity)
                    except ModelsCacheError:
                        disk = None
                    if disk is not None:
                        _in_memory_put(cache.cache_path, disk)
                        cached_oss = disk
                        cache_status = "disk_hit"
                    elif resolved_strategy is RefreshStrategy.OFFLINE:
                        cache_status = "offline_miss"
            if cached_oss is not None:
                models = list(cached_oss.models)
                response_etag = cached_oss.etag
            elif resolved_strategy in {RefreshStrategy.ONLINE, RefreshStrategy.ONLINE_IF_UNCACHED}:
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
                    if models:
                        cache_status = "fetched"
                        oss_entry = ModelsCacheEntry(
                            fetched_at=_format_utc_timestamp(_utc_now()),
                            etag=None,
                            client_version=version,
                            identity=oss_identity,
                            models=list(models),
                            model_metadata={},
                        )
                        _in_memory_put(cache.cache_path, oss_entry)
                        try:
                            await to_thread_cancel_safe(cache.store, oss_entry)
                        except ModelsCacheError as cache_exc:
                            logger.warning("failed to write OSS models cache: %s", cache_exc)
                    else:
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
            "refresh_strategy": resolved_strategy.value,
            "cache_status": cache_status,
            "etag": response_etag,
            "cache_identity": oss_identity,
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

    matched_profile = None
    if raw_profile_mode != "create" and raw_profile_id:
        matched_profile = await to_thread_cancel_safe(
            _profile_for_discovery, raw_profile_id, provider, getattr(request, provider, None),
        )

    if provider == "anthropic":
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
        auth_header = _request_auth_header(request.anthropic, current)
        base_url = _request_text_value(request.anthropic, current, "base_url", blank_is_value=True)
        same_endpoint = _matches_saved_endpoint(current, provider, base_url)
        headers = _discovery_headers(request.anthropic, current, same_endpoint)
        discovery_failure: dict[str, Any] = {}
        if base_url:
            try:
                validate_provider_base_url(base_url, field_name="Base URL", mode=validation_mode)
            except SettingsError as exc:
                discovery_failure = _invalid_base_url_discovery_failure(str(exc))
        api_key = request.anthropic.api_key.strip()
        if (
            not api_key and not discovery_failure and raw_profile_mode != "create"
            and (matched_profile is None or same_endpoint)
        ):
            if matched_profile is not None and "api_key" in matched_profile:
                api_key = str(matched_profile.get("api_key") or "").strip()
            elif raw_profile_id:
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
        cache_status = "bypassed"
        response_etag = None
        anthropic_identity = compute_models_cache_identity(
            provider=provider_id,
            base_url=base_url or "https://api.anthropic.com",
            wire_api="anthropic",
            api_key=api_key,
            headers=headers,
            auth_header=auth_header,
            profile_id=raw_profile_id,
            originator=resolved_originator,
        )
        manual_models = _manual_models_from_payload(request.anthropic)
        if not discovery_failure and auth_header and not api_key.strip():
            discovery_failure = _model_discovery_failure(
                provider_id,
                missing_fields=["API key required by auth_header=true"],
                has_api_key=False,
            )
        elif not discovery_failure:
            try:
                models, discovered_model_metadata, cache_status, response_etag = await _fetch_models_with_cache(
                    strategy=resolved_strategy,
                    cache=cache,
                    identity=anthropic_identity,
                    client_version=version,
                    default_wire_api="anthropic",
                    base_url=base_url,
                    api_key=api_key,
                    proxy_mode=proxy_mode,
                    headers=headers,
                    auth_header=auth_header,
                    callback=fetch_anthropic_models,
                    is_default_callback=fetch_anthropic_models is _fetch_anthropic_models,
                )
                if not models and resolved_strategy in {RefreshStrategy.ONLINE, RefreshStrategy.ONLINE_IF_UNCACHED}:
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
            source_message = (
                "Loaded available models from cached Anthropic /models catalog."
                if cache_status in {"in_memory_hit", "disk_hit"}
                else (
                    "Revalidated Anthropic /models catalog via ETag (304 Not Modified)."
                    if cache_status == "revalidated_304"
                    else "Fetched available models from Anthropic /models."
                )
            )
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
            "refresh_strategy": resolved_strategy.value,
            "cache_status": cache_status,
            "etag": response_etag,
            "cache_identity": anthropic_identity,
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
    auth_header = _request_auth_header(incoming, current)
    base_url = _request_text_value(incoming, current, "base_url", blank_is_value=True)
    same_endpoint = _matches_saved_endpoint(current, provider, base_url)
    headers = _discovery_headers(incoming, current, same_endpoint)
    discovery_failure: dict[str, Any] = {}
    if base_url:
        try:
            validate_provider_base_url(base_url, field_name="Base URL", mode=validation_mode)
        except SettingsError as exc:
            discovery_failure = _invalid_base_url_discovery_failure(str(exc))
    api_key = incoming.api_key.strip()
    if (
        not api_key and not discovery_failure and raw_profile_mode != "create"
        and (matched_profile is None or same_endpoint)
    ):
        if matched_profile is not None and "api_key" in matched_profile:
            api_key = str(matched_profile.get("api_key") or "").strip()
        elif raw_profile_id:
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
    cache_status = "bypassed"
    response_etag = None
    provider_identity = compute_models_cache_identity(
        provider=provider_id,
        base_url=base_url,
        wire_api="anthropic" if custom_anthropic else wire_api,
        api_key=api_key,
        headers=headers,
        auth_header=auth_header,
        profile_id=raw_profile_id,
        originator=resolved_originator,
    )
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
            callback = fetch_anthropic_models if custom_anthropic else fetch_openai_models
            is_default_cb = (
                callback is _fetch_anthropic_models
                if custom_anthropic
                else callback is _fetch_openai_compatible_models
            )
            models, discovered_model_metadata, cache_status, response_etag = await _fetch_models_with_cache(
                strategy=resolved_strategy,
                cache=cache,
                identity=provider_identity,
                client_version=version,
                default_wire_api="anthropic" if custom_anthropic else "openai",
                base_url=base_url,
                api_key=api_key,
                proxy_mode=proxy_mode,
                headers=headers,
                auth_header=auth_header,
                callback=callback,
                is_default_callback=is_default_cb,
            )
            if not models and resolved_strategy in {RefreshStrategy.ONLINE, RefreshStrategy.ONLINE_IF_UNCACHED}:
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
        source_message = (
            "Loaded models from cached provider catalog."
            if cache_status in {"in_memory_hit", "disk_hit"}
            else (
                "Revalidated provider /models catalog via ETag (304 Not Modified)."
                if cache_status == "revalidated_304"
                else "Fetched models from the current provider /models endpoint."
            )
        )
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
        "refresh_strategy": resolved_strategy.value,
        "cache_status": cache_status,
        "etag": response_etag,
        "cache_identity": provider_identity,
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
