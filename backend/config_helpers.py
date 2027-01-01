"""Shared configuration helpers and provider settings readers.

Extracted from ``backend/config.py`` so provider resolution, settings-file IO
and coercion helpers are reusable without importing the full config surface.
"""

from __future__ import annotations

from backend.atomic_io import (
    atomic_write_text,
    file_mutation_locks,
)
from backend.feature_flags import coerce_feature_bool
from backend.llm.model_catalog import (
    MODEL_CONTEXT_WINDOW_DEFAULT,
    custom_model_catalog_snapshot,
    is_custom_model_catalog_scoped,
    resolve_custom_model_catalog_from_settings,
    responses_model_catalog_entry,
    responses_model_catalog_exact,
    scoped_custom_model_catalog,
)
from backend.llm.proxy_policy import normalize_provider_proxy_mode
from backend.llm.provider_contracts import copy_model_info_metadata, normalize_model_limit, normalize_tool_mode
from collections.abc import Callable, Iterable
from contextvars import ContextVar
from dataclasses import dataclass, field
from functools import wraps
from pathlib import Path
from typing import (
    Any,
    Literal,
    Mapping,
    TYPE_CHECKING,
)
from urllib.parse import (
    urlsplit,
    urlunsplit,
)
import hashlib
import ipaddress
import json
import os
import re
import threading


# ── Runtime paths and settings file ─────────────────────────────

if TYPE_CHECKING:
    from backend.config_layers import ConfigLayerStack

PROJECT_ROOT = Path(__file__).resolve().parent.parent
# A source checkout keeps its state beside the repository; an installed wheel
# must not write below site-packages, so it owns state in ~/.minicode like the
# desktop and minicode-host entries do.
_SOURCE_CHECKOUT = (PROJECT_ROOT / "pyproject.toml").is_file() and (PROJECT_ROOT / "backend").is_dir()
_DEFAULT_STATE_ROOT = PROJECT_ROOT if _SOURCE_CHECKOUT else Path.home() / ".minicode"
STATE_ROOT = Path(os.environ.get("MINICODE_STATE_ROOT") or _DEFAULT_STATE_ROOT).expanduser().resolve()
DATA_ROOT = STATE_ROOT / "data"
SETTINGS_FILE = STATE_ROOT / "settings.json"
_SETTINGS_WRITE_LOCK = threading.RLock()

# MiniCode's Messages API requires max_tokens and uses this capped default;
# OpenAI Responses/Chat APIs leave the field out when the user did not set it.
MINICODE_CAPPED_DEFAULT_MAX_TOKENS = 8_000

class SettingsError(RuntimeError):
    """配置加载失败时抛出。"""


@dataclass(frozen=True)
class LLMSettings:
    """LLM 连接配置。"""

    api_key: str
    provider: str = "custom"
    base_url: str = ""
    model: str = ""
    small_fast_model: str = ""
    reasoning_effort: str = ""
    responses_reasoning_summary: str = "off"
    max_tokens: int | float = 0
    wire_api: str = "chat"
    proxy_mode: str = "inherit"
    prompt_cache_retention: str = ""
    reasoning_effort_levels: tuple[str, ...] = ()
    context_window: int | float = 0
    context_window_source: str = ""
    context_window_verified: bool = False
    max_context_window: int | float = 0
    max_context_window_source: str = ""
    max_context_window_verified: bool = False
    max_output_tokens: int | float = 0
    max_output_tokens_source: str = ""
    max_output_tokens_verified: bool = False
    default_reasoning_effort: str = ""
    default_reasoning_summary: str = ""
    supports_custom_tools: bool = False
    responses_websocket: bool = False
    native_compaction: bool | None = None
    enable_request_compression: bool = False
    comp_hash: str | None = None
    model_instructions: str = ""
    parallel_tool_calls: bool | None = None
    input_modalities: tuple[str, ...] = ()
    seed: int | None = None
    default_headers: tuple[tuple[str, str], ...] = ()
    auth_header: bool = False
    image_model: str = ""
    image_size: str = "1024x1024"
    image_quality: str = ""
    thinking_budget: int = 0
    tool_mode: str = ""
    supports_hosted_web_search: bool | None = None
    supports_experimental_context: bool = False
    model_messages: Mapping[str, Any] | None = None
    truncation_policy: Mapping[str, Any] | None = None
    supports_image_detail_original: bool = False
    supports_search_tool: bool = False
    aws: Mapping[str, Any] | None = field(default=None, repr=False)
    command_auth: Mapping[str, Any] | None = field(default=None, repr=False)
    gateway_oauth: Mapping[str, Any] | None = field(default=None, repr=False)
    query_params: tuple[tuple[str, str], ...] = ()
    env_http_headers: tuple[tuple[str, str], ...] = ()
    request_max_retries: int | None = None
    stream_max_retries: int | None = None
    stream_idle_timeout_ms: int | None = None
    websocket_connect_timeout_ms: int | None = None
    supports_standalone_web_search: bool = False
    env_key: str = ""
    env_key_instructions: str = ""
    responses_api_metadata: tuple[tuple[str, str], ...] = ()
    # ModelProviderInfo's runtime-only opt-in; serialized settings never read it.
    include_internal_metadata: bool = False
    # Configured ModelProviderInfo.name, independent of the provider ID and URL.
    provider_name: str | None = None

    def is_openai_provider(self) -> bool:
        name = self.provider_name
        if name is None:
            name = "OpenAI" if self.provider == "openai" else self.provider
        return name == "OpenAI"


@dataclass(frozen=True)
class ContextWindowResolution:
    tokens: int
    source: str
    verified: bool


def _serialized_settings_update(function: Callable[..., Any]) -> Callable[..., Any]:
    """Keep synchronous whole-settings updates from overwriting each other."""

    @wraps(function)
    def wrapped(*args: Any, **kwargs: Any) -> Any:
        with _SETTINGS_WRITE_LOCK:
            with file_mutation_locks([SETTINGS_FILE]):
                return function(*args, **kwargs)

    return wrapped


def resolve_context_window_details(
    model: str,
    *,
    provider_context_window: Any = 0,
    provider_max_context_window: Any = 0,
    custom_catalog: Mapping[str, Any] | None = None,
) -> ContextWindowResolution:
    """Resolve context size with MiniCode-style model-metadata precedence.

    Explicit host and provider settings take precedence over model defaults,
    bounded by the known maximum. Unknown models retain the application default.
    """

    model_id = str(model or "").strip()
    catalog_entry = responses_model_catalog_entry(model_id, custom_catalog=custom_catalog)
    try:
        provider_max_value = int(provider_max_context_window or 0)
    except (TypeError, ValueError):
        provider_max_value = 0
    published_max = (
        provider_max_value
        if provider_max_value > 0
        else catalog_entry.max_context_window
        if catalog_entry is not None
        else 0
    )

    override = os.environ.get("MINICODE_MAX_CONTEXT_TOKENS", "").strip()
    if override:
        try:
            value = int(override)
            if value > 0:
                if published_max > 0:
                    value = min(value, published_max)
                return ContextWindowResolution(value, "host_override", True)
        except ValueError:
            pass

    try:
        provider_value = int(provider_context_window or 0)
    except (TypeError, ValueError):
        provider_value = 0
    if provider_value > 0:
        if published_max > 0:
            provider_value = min(provider_value, published_max)
        return ContextWindowResolution(provider_value, "provider", True)

    if catalog_entry is not None:
        window = catalog_entry.context_window
        if published_max > 0:
            window = min(window, published_max)
        return ContextWindowResolution(window, "known_model", True)

    return ContextWindowResolution(
        min(MODEL_CONTEXT_WINDOW_DEFAULT, published_max) if published_max > 0 else MODEL_CONTEXT_WINDOW_DEFAULT,
        "fallback",
        False,
    )



BUILTIN_PROVIDERS = frozenset({"openai", "anthropic", "custom", "gcp", "ollama", "lmstudio"})
RESERVED_PROVIDER_IDS = frozenset({
    "openai",
    "anthropic",
    "custom",
    "custom_anthropic",
    "gcp",
    "bedrock",
    "ollama",
    "lmstudio",
    "default",
})
_PROVIDER_PROFILE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


def is_valid_provider_profile_id(value: str) -> bool:
    """判断字符串是否为合法的独立服务卡 profile_id（非空且不与内置/保留名称冲突）。"""
    cleaned = str(value or "").strip().lower()
    return bool(_PROVIDER_PROFILE_ID_RE.match(cleaned) and cleaned not in RESERVED_PROVIDER_IDS)


def _profile_slug_seed(display_name: str, base_url: str, base_provider: str) -> str:
    """根据显示名称或接口地址生成稳定、可读的小写 slug 种子。"""
    candidate_text = str(display_name or "").strip()
    if not candidate_text and str(base_url or "").strip():
        raw_url = str(base_url).strip()
        try:
            parsed = urlsplit(raw_url)
            path_segments = [
                seg for seg in parsed.path.split("/")
                if seg and seg.lower() != "v1"
            ]
            if path_segments:
                candidate_text = path_segments[0]
            elif parsed.hostname:
                candidate_text = (
                    f"{parsed.hostname}-{parsed.port}"
                    if parsed.port is not None
                    else parsed.hostname
                )
        except ValueError:
            candidate_text = raw_url
    if not candidate_text:
        candidate_text = str(base_provider or "custom").strip().lower() or "custom"
    slug = re.sub(r"[^a-z0-9_-]+", "-", candidate_text.lower()).strip("-_")
    if not slug or slug in RESERVED_PROVIDER_IDS:
        base_label = str(base_provider or "custom").strip().lower() or "custom"
        slug = f"{slug or base_label}-profile"
    slug = slug[:48].strip("-_")
    if not slug or slug in RESERVED_PROVIDER_IDS:
        base_label = str(base_provider or "custom").strip().lower() or "custom"
        slug = f"{base_label}-profile"
    return slug


def generate_provider_profile_id(
    existing_ids: Iterable[str],
    *,
    display_name: str = "",
    base_url: str = "",
    base_provider: str = "custom",
) -> str:
    """参照 Codex BE(existingKeys, name) 合同为新服务卡分配不冲突的稳定 ID。"""
    used = {str(item or "").strip().lower() for item in existing_ids if str(item or "").strip()}
    base_slug = _profile_slug_seed(display_name, base_url, base_provider)
    if base_slug not in used and is_valid_provider_profile_id(base_slug):
        return base_slug
    index = 2
    while True:
        candidate = f"{base_slug[:54].strip('-_') or 'profile'}-{index}"
        if candidate not in used and is_valid_provider_profile_id(candidate):
            return candidate
        index += 1


def legacy_provider_profile_id(base_provider: str, base_url: str) -> str:
    """为尚未携带 profile_id 的旧配置或旧历史卡片生成跨重启确定性 ID。"""
    normalized_provider = _normalize_provider(base_provider)
    normalized_url = _normalized_provider_base_url(base_url, collapse_root_v1=True)
    seed = f"{normalized_provider}::{normalized_url}"
    digest = hashlib.sha256(seed.encode("utf-8")).hexdigest()[:8]
    slug = _profile_slug_seed("", base_url, normalized_provider)[:32].strip("-_") or normalized_provider
    candidate = f"{slug}-{digest}"
    if is_valid_provider_profile_id(candidate):
        return candidate
    return f"profile-{digest}"


def _normalize_provider(provider: str) -> str:
    value = str(provider or "").strip().lower()
    if value in {"openai", "anthropic", "custom", "gcp", "ollama", "lmstudio"}:
        return value
    raise SettingsError(
        f"Unknown LLM provider '{str(provider or '').strip() or '<empty>'}'. "
        "Choose one of: openai, anthropic, custom, gcp, ollama, lmstudio."
    )


_RUNTIME_API_KEY_SCOPES: dict[str, str] = {}
_RUNTIME_IMAGE_API_KEY_SCOPES: dict[str, str] = {}


def _normalized_provider_base_url(
    base_url: str,
    *,
    collapse_root_v1: bool,
) -> str:
    """Return a stable credential identity without query/fragment noise.

    Only an origin root and its exact ``/v1`` path are equivalent.  Other
    paths remain part of the identity so an Anthropic bridge, a v2 endpoint,
    and an unrelated custom API on the same host cannot share credentials.
    """

    raw = str(base_url or "").strip()
    if not raw:
        return ""
    try:
        parsed = urlsplit(raw)
        scheme = parsed.scheme
        netloc = parsed.netloc
        path_value = parsed.path
    except ValueError:
        scheme = ""
        netloc = ""
        path_value = ""
    if scheme and netloc:
        path = path_value.rstrip("/")
        if collapse_root_v1 and path.lower() in {"", "/v1"}:
            path = ""
        return urlunsplit(
            (
                scheme.lower(),
                netloc.lower(),
                path,
                "",
                "",
            )
        )

    # Preserve compatibility for non-URL gateway identifiers while applying
    # the same query/fragment and trailing-slash normalization.
    identity = raw.split("#", 1)[0].split("?", 1)[0].rstrip("/")
    if collapse_root_v1 and identity.lower().endswith("/v1"):
        identity = identity[:-3].rstrip("/")
    return identity


def _provider_key_scope(base_url: str) -> str:
    identity = _normalized_provider_base_url(
        base_url,
        collapse_root_v1=True,
    )
    if not identity.strip(":/"):
        return ""
    import hashlib

    return hashlib.sha256(identity.encode("utf-8")).hexdigest()[:12].upper()


def _legacy_provider_key_scope(base_url: str) -> str:
    """Reproduce the pre-normalization scope for transparent migration."""

    raw = str(base_url or "").strip()
    try:
        parsed = urlsplit(raw)
        identity = f"{parsed.scheme.lower()}://{parsed.netloc.lower()}{parsed.path.rstrip('/')}"
    except ValueError:
        identity = raw.split("#", 1)[0].split("?", 1)[0].rstrip("/").lower()
    if not identity.strip(":/"):
        return ""
    import hashlib

    return hashlib.sha256(identity.encode("utf-8")).hexdigest()[:12].upper()


def _provider_key_base_url_candidates(base_url: str) -> tuple[str, ...]:
    """Return compatible root/``/v1`` spellings plus the legacy raw value."""

    raw = str(base_url or "").strip()
    if not raw:
        return ()
    exact = _normalized_provider_base_url(raw, collapse_root_v1=False)
    try:
        parsed = urlsplit(exact)
        scheme = parsed.scheme
        netloc = parsed.netloc
        path_lower = parsed.path.lower()
    except ValueError:
        scheme = ""
        netloc = ""
        path_lower = ""
    candidates: list[str] = []

    def append(value: str) -> None:
        normalized = str(value or "").strip()
        if normalized and normalized not in candidates:
            candidates.append(normalized)

    if scheme and netloc and path_lower in {"", "/v1"}:
        origin = urlunsplit((scheme, netloc, "", "", ""))
        append(origin)
        append(f"{origin}/v1")
    else:
        append(exact)
    append(raw)
    return tuple(candidates)



def _scoped_vault_names(provider: str, base_url: str) -> tuple[str, ...]:
    """Return normalized and legacy vault names for one endpoint family."""

    prefix = {
        "anthropic": "ANTHROPIC_API_KEY",
        "custom": "CUSTOM_API_KEY",
        "openai": "OPENAI_API_KEY",
        "ollama": "OLLAMA_API_KEY",
        "lmstudio": "LMSTUDIO_API_KEY",
    }.get(provider, "OPENAI_API_KEY")
    names: list[str] = []
    for candidate in _provider_key_base_url_candidates(base_url):
        for scope in (
            _provider_key_scope(candidate),
            _legacy_provider_key_scope(candidate),
        ):
            name = f"{prefix}_{scope}" if scope else ""
            if name and name not in names:
                names.append(name)
    return tuple(names)


def _image_scoped_vault_names(provider: str, base_url: str) -> tuple[str, ...]:
    """Return endpoint-scoped vault names for an optional Images API channel."""

    normalized_provider = _normalize_provider(provider).upper()
    prefix = f"MINICODE_{normalized_provider}_IMAGE_API_KEY"
    names: list[str] = []
    for candidate in _provider_key_base_url_candidates(base_url):
        for scope in (
            _provider_key_scope(candidate),
            _legacy_provider_key_scope(candidate),
        ):
            name = f"{prefix}_{scope}" if scope else ""
            if name and name not in names:
                names.append(name)
    return tuple(names)



def _image_api_key_for_base_url(provider: str, base_url: str) -> str:
    for name in _image_scoped_vault_names(provider, base_url):
        value = os.getenv(name, "").strip() or _vault_api_key(name).strip()
        if _is_api_key_replacement(value):
            return value
    return ""



def _vault_has_scoped_provider_keys(provider: str) -> bool:
    prefix = {
        "anthropic": "ANTHROPIC_API_KEY_",
        "custom": "CUSTOM_API_KEY_",
        "openai": "OPENAI_API_KEY_",
    }.get(provider, "OPENAI_API_KEY_")
    if any(
        str(name).startswith(prefix) and _is_api_key_replacement(value)
        for name, value in os.environ.items()
    ):
        return True
    from backend.vault import EnvVault

    return bool(EnvVault().list_names(prefix=prefix))


def _global_provider_key_matches_base_url(provider: str, base_url: str) -> bool:
    """Allow legacy global keys without letting one saved profile leak to another."""

    requested_scope = _provider_key_scope(base_url)
    if not requested_scope:
        return True
    runtime_scope = _RUNTIME_API_KEY_SCOPES.get(provider, "")
    if runtime_scope:
        return runtime_scope == requested_scope
    base_env = {
        "anthropic": "ANTHROPIC_BASE_URL",
        "custom": "CUSTOM_BASE_URL",
        "openai": "OPENAI_BASE_URL",
    }.get(provider, "OPENAI_BASE_URL")
    configured_base_url = os.getenv(base_env, "").strip()
    if configured_base_url:
        return _provider_key_scope(configured_base_url) == requested_scope
    # A vault containing endpoint-scoped records has already migrated to the
    # safe contract.  Its ambiguous global compatibility value must not be
    # applied to an endpoint that has no matching scoped credential.
    return not _vault_has_scoped_provider_keys(provider)



# One public receipt can describe the same profile in its active slot, cards
# and history. Never keep these reads beyond that single synchronous projection.
_public_settings_keys: ContextVar[dict[str, str] | None] = ContextVar("public_settings_keys", default=None)


def _vault_api_key(name: str) -> str:
    from backend.vault import EnvVault

    keys = _public_settings_keys.get()
    if keys is not None and name in keys:
        return keys[name]
    value = str(EnvVault().get(name) or "").strip()
    if keys is not None:
        keys[name] = value
    return value


def _provider_api_key_for_base_url(provider: str, base_url: str) -> str:
    provider = _normalize_provider(provider)
    if provider == "custom":
        return _custom_provider_api_key(base_url)

    env_name = {
        "anthropic": "ANTHROPIC_API_KEY",
        "openai": "OPENAI_API_KEY",
        "ollama": "OLLAMA_API_KEY",
        "lmstudio": "LMSTUDIO_API_KEY",
    }.get(provider, "OPENAI_API_KEY")
    for scoped_name in _scoped_vault_names(provider, base_url):
        scoped = os.getenv(scoped_name, "").strip() or _vault_api_key(scoped_name).strip()
        if _is_api_key_replacement(scoped):
            return scoped

    if provider in {"ollama", "lmstudio"}:
        saved = _vault_api_key(env_name).strip()
        if _is_api_key_replacement(saved):
            return saved
        return ""

    if _global_provider_key_matches_base_url(provider, base_url):
        direct = os.getenv(env_name, "").strip()
        if _is_api_key_replacement(direct):
            return direct

        saved = _vault_api_key(env_name).strip()
        if _is_api_key_replacement(saved):
            return saved
    return ""


def _profile_vault_names(
    profile_id: str,
    base_url: str,
    *,
    image: bool = False,
) -> tuple[str, ...]:
    """返回独立服务卡的专属凭据槽位名称（与同端点其他卡片隔离）。"""
    clean_id = str(profile_id or "").strip().lower()
    if not is_valid_provider_profile_id(clean_id):
        return ()
    scope = _provider_key_scope(base_url) or "__default__"
    digest = hashlib.sha256(f"{clean_id}::{scope}".encode("utf-8")).hexdigest()[:16].upper()
    prefix = "MINICODE_PROFILE_IMAGE_API_KEY" if image else "MINICODE_PROFILE_API_KEY"
    return (f"{prefix}_{digest}",)


def _profile_api_key(
    base_provider: str,
    base_url: str,
    *,
    profile_id: str = "",
) -> str:
    """优先读取服务卡专属凭据，未命中时透明回退至端点/兼容作用域凭据。"""
    for vault_name in _profile_vault_names(profile_id, base_url, image=False):
        value = os.getenv(vault_name, "").strip() or _vault_api_key(vault_name).strip()
        if _is_api_key_replacement(value):
            return value
    return _provider_api_key_for_base_url(base_provider, base_url)


def _profile_image_api_key(
    base_provider: str,
    image_base_url: str,
    *,
    profile_id: str = "",
) -> str:
    """优先读取服务卡专属图片 API 凭据，未命中时回退至端点作用域凭据。"""
    for vault_name in _profile_vault_names(profile_id, image_base_url, image=True):
        value = os.getenv(vault_name, "").strip() or _vault_api_key(vault_name).strip()
        if _is_api_key_replacement(value):
            return value
    return _image_api_key_for_base_url(base_provider, image_base_url)


def _custom_provider_api_key(base_url: str, *, allow_scoped: bool = True) -> str:
    if allow_scoped:
        for scoped_name in _scoped_vault_names("custom", base_url):
            scoped = os.getenv(scoped_name, "").strip() or _vault_api_key(scoped_name).strip()
            if _is_api_key_replacement(scoped):
                return scoped

    if _global_provider_key_matches_base_url("custom", base_url):
        direct = os.getenv("CUSTOM_API_KEY", "").strip()
        if _is_api_key_replacement(direct):
            return direct

        direct = _vault_api_key("CUSTOM_API_KEY").strip()
        if _is_api_key_replacement(direct):
            return direct

    return ""



def _coerce_int(value: Any, default: int) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default



def _coerce_model_list(value: Any) -> list[str]:
    if isinstance(value, list):
        items = value
    elif isinstance(value, str):
        items = value.split(",")
    else:
        items = []

    models: list[str] = []
    for item in items:
        candidate = str(item).strip()
        if candidate and candidate not in models:
            models.append(candidate)
    return models


def _coerce_reasoning_effort_levels(value: Any) -> list[str]:
    """Normalize only reasoning-effort shapes advertised by reference clients."""

    if isinstance(value, str):
        items: list[Any] = value.split(",")
    elif isinstance(value, (list, tuple)):
        items = list(value)
    else:
        items = []

    levels: list[str] = []
    for item in items:
        if isinstance(item, Mapping):
            raw_level = next(
                (
                    item.get(key)
                    for key in ("reasoning_effort", "reasoningEffort", "effort")
                    if item.get(key) is not None
                ),
                "",
            )
        else:
            raw_level = item
        normalized = str(raw_level or "").strip().lower()
        # Codex preserves model-advertised custom effort strings in addition
        # to its built-in levels. Trust the value only because it came from
        # this model's explicit provider metadata.
        if normalized and normalized not in levels:
            levels.append(normalized)
    return levels


def _coerce_model_metadata(value: Any) -> dict[str, dict[str, Any]]:
    """Retain ModelInfo and normalize the host's existing compatibility fields."""

    if not isinstance(value, Mapping):
        return {}
    result: dict[str, dict[str, Any]] = {}
    for raw_model_id, raw_metadata in value.items():
        model_id = str(raw_model_id or "").strip()
        if not model_id or not isinstance(raw_metadata, Mapping):
            continue
        metadata = copy_model_info_metadata(raw_metadata)
        context_window = normalize_model_limit(
            next(
                (
                    raw_metadata.get(key)
                    for key in (
                        "context_window",
                        "contextWindow",
                        "context_length",
                        "contextLength",
                        # Claude Code model capabilities use this exact field.
                        "max_input_tokens",
                    )
                    if raw_metadata.get(key) is not None
                ),
                0,
            ),
        )
        if context_window > 0:
            metadata["context_window"] = context_window
            if raw_metadata.get("context_window_manual") is True:
                metadata["context_window_manual"] = True
        max_context_window = normalize_model_limit(
            next(
                (
                    raw_metadata.get(key)
                    for key in ("max_context_window", "maxContextWindow")
                    if raw_metadata.get(key) is not None
                ),
                0,
            ),
        )
        if max_context_window > 0:
            metadata["max_context_window"] = max_context_window
        max_output_tokens = normalize_model_limit(
            next(
                (
                    raw_metadata.get(key)
                    for key in (
                        "max_output_tokens",
                        "maxOutputTokens",
                        "max_tokens",
                        "maxTokens",
                    )
                    if raw_metadata.get(key) is not None
                ),
                0,
            ),
        )
        if max_output_tokens > 0:
            metadata["max_output_tokens"] = max_output_tokens
        raw_levels = _coerce_reasoning_effort_levels(
            next(
                (
                    raw_metadata.get(key)
                    for key in (
                        "reasoning_effort_levels",
                        "supported_reasoning_efforts",
                        # Codex core ModelInfo serializes this snake_case field.
                        "supported_reasoning_levels",
                        # Codex app-server model/list serializes this camelCase field.
                        "supportedReasoningEfforts",
                    )
                    if raw_metadata.get(key) is not None
                ),
                [],
            )
        )
        if raw_levels:
            metadata["reasoning_effort_levels"] = raw_levels
        default_reasoning_effort = str(
            next(
                (
                    raw_metadata.get(key)
                    for key in (
                        "default_reasoning_effort",
                        "defaultReasoningEffort",
                        "default_reasoning_level",
                        "defaultReasoningLevel",
                    )
                    if raw_metadata.get(key) is not None
                ),
                "",
            )
            or ""
        ).strip().lower()
        if default_reasoning_effort:
            metadata["default_reasoning_effort"] = default_reasoning_effort
        default_reasoning_summary = str(
            next(
                (
                    raw_metadata.get(key)
                    for key in (
                        "default_reasoning_summary",
                        "defaultReasoningSummary",
                    )
                    if raw_metadata.get(key) is not None
                ),
                "",
            )
            or ""
        ).strip().lower()
        if default_reasoning_summary:
            metadata["default_reasoning_summary"] = default_reasoning_summary
        for key in ("supports_custom_tools", "supports_hosted_web_search", "responses_websocket", "native_compaction", "parallel_tool_calls", "supports_experimental_context", "supports_image_detail_original", "supports_search_tool"):
            if isinstance(raw_metadata.get(key), bool):
                metadata[key] = raw_metadata[key]
        if "supports_experimental_context" in raw_metadata and not isinstance(raw_metadata["supports_experimental_context"], bool):
            raise SettingsError(f"model_metadata.{model_id}.supports_experimental_context must be a boolean")
        if "supports_search_tool" in raw_metadata and not isinstance(raw_metadata["supports_search_tool"], bool):
            raise SettingsError(f"model_metadata.{model_id}.supports_search_tool must be a boolean")
        if "model_messages" in raw_metadata:
            from copy import deepcopy

            value = raw_metadata["model_messages"]
            if value is not None and not isinstance(value, Mapping):
                raise SettingsError(f"model_metadata.{model_id}.model_messages must be an object")
            metadata["model_messages"] = deepcopy(value)
        if "truncation_policy" in raw_metadata:
            from copy import deepcopy

            metadata["truncation_policy"] = deepcopy(raw_metadata["truncation_policy"])
        if "comp_hash" in raw_metadata:
            metadata["comp_hash"] = raw_metadata["comp_hash"]
        for key in ("native_compaction", "supports_hosted_web_search"):
            if key in raw_metadata and raw_metadata[key] is None:
                metadata[key] = None
        if isinstance(raw_metadata.get("model_instructions"), str):
            metadata["model_instructions"] = raw_metadata["model_instructions"].strip()
        if isinstance(raw_metadata.get("parallel_tool_calls"), bool):
            metadata["parallel_tool_calls"] = raw_metadata["parallel_tool_calls"]
        if "input_modalities" in raw_metadata:
            metadata["input"] = _coerce_model_list(raw_metadata["input_modalities"])
        elif "input" in raw_metadata:
            metadata["input"] = _coerce_model_list(raw_metadata["input"])
        if tool_mode := normalize_tool_mode(raw_metadata.get("tool_mode")):
            metadata["tool_mode"] = tool_mode
        if metadata:
            metadata["source"] = "provider"
            result[model_id] = metadata
    return result


def _coerce_model_labels(value: Any) -> dict[str, str]:
    """Normalize optional Composer labels without changing request model ids."""

    if not isinstance(value, Mapping):
        return {}
    result: dict[str, str] = {}
    for raw_model, raw_label in value.items():
        model = str(raw_model or "").strip()
        label = str(raw_label or "").strip()
        if model and label and model != label:
            result[model] = label
    return result


def get_declared_provider_model_metadata(
    section: Mapping[str, Any] | None,
    model: str,
) -> dict[str, Any]:
    """Resolve a declaration without replacing its native values with defaults."""
    data = section if isinstance(section, Mapping) else {}
    model_id = str(model or data.get("model") or "").strip()
    catalog = _coerce_model_metadata(data.get("model_metadata"))
    declared = catalog.get(model_id)
    if declared is None:
        declared = catalog.get(model_id.rsplit("/", 1)[-1])
    return dict(declared or {})


def get_provider_model_metadata(
    section: Mapping[str, Any] | None,
    model: str,
    *,
    custom_catalog: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Resolve one model's enforceable metadata and its provenance."""

    data = section if isinstance(section, Mapping) else {}
    model_id = str(model or data.get("model") or "").strip()
    declared = get_declared_provider_model_metadata(data, model_id)
    known = responses_model_catalog_entry(model_id, custom_catalog=custom_catalog)
    from backend.llm.source_context_metadata import source_context_metadata

    source_context = source_context_metadata(model_id.rsplit("/", 1)[-1])
    levels = _coerce_model_list(declared.get("reasoning_effort_levels"))
    declared_levels = "supported_reasoning_levels" in declared
    if not levels and not declared_levels and model_id == str(data.get("model") or "").strip():
        levels = _coerce_model_list(data.get("reasoning_effort_levels"))
    if not levels and not declared_levels and known is not None and responses_model_catalog_exact(model_id, custom_catalog=custom_catalog):
        levels = list(known.reasoning_effort_levels)
    declared_max_context = _coerce_int(declared.get("max_context_window"), 0)
    resolution = resolve_context_window_details(
        model_id,
        provider_context_window=declared.get("context_window", 0),
        provider_max_context_window=declared_max_context,
        custom_catalog=custom_catalog,
    )
    if declared_max_context > 0:
        max_context_window = declared_max_context
        max_context_window_source = "provider"
        max_context_window_verified = True
    elif known is not None:
        max_context_window = known.max_context_window
        max_context_window_source = "known_model"
        max_context_window_verified = True
    else:
        max_context_window = resolution.tokens
        max_context_window_source = resolution.source
        max_context_window_verified = resolution.verified
    max_output_tokens = _coerce_int(declared.get("max_output_tokens"), 0)
    default_reasoning_effort = str(
        declared.get("default_reasoning_effort")
        or (
            known.default_reasoning_effort
            if "default_reasoning_level" not in declared and known is not None and responses_model_catalog_exact(model_id, custom_catalog=custom_catalog)
            else ""
        )
    ).strip().lower()
    default_reasoning_summary = str(
        declared.get("default_reasoning_summary")
        or (known.default_reasoning_summary if known is not None else "")
    ).strip().lower()
    return {
        **copy_model_info_metadata(declared),
        "reasoning_effort_levels": levels,
        "default_reasoning_effort": default_reasoning_effort,
        "default_reasoning_summary": default_reasoning_summary,
        "supports_custom_tools": declared.get("supports_custom_tools", False),
        "supports_hosted_web_search": declared.get("supports_hosted_web_search"),
        "responses_websocket": declared.get("responses_websocket", False),
        "native_compaction": declared.get("native_compaction"),
        "comp_hash": declared.get("comp_hash", source_context.get("comp_hash")),
        "supports_experimental_context": declared.get("supports_experimental_context", source_context.get("supports_experimental_context", False)),
        "model_messages": declared.get("model_messages", source_context.get("model_messages")),
        "truncation_policy": declared.get("truncation_policy", source_context.get("truncation_policy")),
        "supports_image_detail_original": declared.get("supports_image_detail_original", source_context.get("supports_image_detail_original", False)),
        "supports_search_tool": declared.get("supports_search_tool", source_context.get("supports_search_tool", False)),
        "model_instructions": declared.get("model_instructions", ""),
        "parallel_tool_calls": declared.get("parallel_tool_calls"),
        "input_modalities": tuple(declared.get("input", ())),
        "tool_mode": normalize_tool_mode(declared.get("tool_mode")),
        "context_window": resolution.tokens,
        "context_window_source": resolution.source,
        "context_window_verified": resolution.verified,
        "max_context_window": max_context_window,
        "max_context_window_source": max_context_window_source,
        "max_context_window_verified": max_context_window_verified,
        "max_output_tokens": max_output_tokens,
        "max_output_tokens_source": "provider" if max_output_tokens > 0 else "",
        "max_output_tokens_verified": max_output_tokens > 0,
    }



def _normalize_wire_api(value: str, default: str) -> str:
    normalized = value.strip().lower()
    if not normalized:
        return default
    if normalized in {"responses", "chat", "anthropic"}:
        return normalized
    if normalized in {"anthropic_messages", "messages", "claude"}:
        return "anthropic"
    # An unrecognized wire API is a contract error, not a request for the
    # default one: silently returning `default` sends the user's requests over
    # a different protocol than they configured, and makes the fail-closed
    # guard in build_wire_adapter unreachable for real misconfiguration.
    raise SettingsError(
        f"Unknown wire API '{value.strip()}'. "
        "Choose one of: responses, chat, anthropic."
    )


def normalize_custom_wire_api(base_url: str, value: str, default: str = "chat") -> str:
    del base_url
    return _normalize_wire_api(value, default)


def _is_api_key_replacement(value: Any) -> bool:
    """Only a newly entered secret may replace the key stored in the vault."""
    text = str(value or "").strip()
    if not text or text in {"••••", "••••••••"}:
        return False
    # Compatibility with older settings payloads that returned shortened keys.
    if len(text) == 8 and text[3] == "…":
        return False
    return True



def _reasoning_effort_projection(
    *,
    model: str,
    wire_api: str,
    configured: str,
    levels: list[str],
    default_effort: str = "",
) -> dict[str, Any]:
    from backend.llm.reasoning_effort import normalize_reasoning_effort, reasoning_effort_wire_value, reasoning_effort_wire_map

    normalized_configured = str(configured or "").strip().lower()
    effective = normalize_reasoning_effort(
        model,
        wire_api,
        normalized_configured,
        levels,
        default_effort,
    )
    return {
        "configured_reasoning_effort": normalized_configured,
        "effective_reasoning_effort": effective,
        "wire_reasoning_effort": reasoning_effort_wire_value(model, effective, wire_api),
        "reasoning_effort_wire_map": reasoning_effort_wire_map(model, levels, wire_api),
        "reasoning_effort_supported": bool(levels),
    }


def _provider_model_settings(
    provider_id: str, model: str, wire_api: str, effort: str, model_metadata: Mapping[str, Any], declared_levels: Any,
) -> tuple[dict[str, Any], list[str], dict[str, Any]]:
    from backend.llm.reasoning_effort import reasoning_effort_levels

    # Resolving a profile projects model defaults back into its settings. Limit
    # all fallback lookups before those values can become explicit declarations.
    entries = custom_model_catalog_snapshot() if wire_api == "responses" else {}
    with scoped_custom_model_catalog(entries, provider_id=provider_id):
        metadata = get_provider_model_metadata({
            "model": model, "model_metadata": model_metadata, "reasoning_effort_levels": declared_levels,
        }, model)
        levels = list(reasoning_effort_levels(model, wire_api, metadata["reasoning_effort_levels"]))
        projection = _reasoning_effort_projection(model=model, wire_api=wire_api, configured=effort, levels=levels,
            default_effort=metadata["default_reasoning_effort"])
    return metadata, levels, projection


def _select_custom_model(model: str, available_models: list[str]) -> str:
    """Select a model without inferring its vendor from the wire protocol.

    Codex keeps the model slug and provider ``wire_api`` as independent
    configuration fields.  Anthropic-compatible gateways may expose non-Claude
    model ids, so a Messages transport must not synthesize a Claude model.
    """
    current = str(model or "").strip()
    if current:
        return current
    return next((str(item).strip() for item in available_models if str(item).strip()), "")


def _write_settings_json(data: dict[str, Any], *, settings_file: Path | None = None) -> None:
    with _SETTINGS_WRITE_LOCK:
        target = settings_file if settings_file is not None else SETTINGS_FILE
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with file_mutation_locks([target]):
            atomic_write_text(
                target,
                json.dumps(data, ensure_ascii=False, indent=2) + "\n",
                mode=0o600,
            )

def _get_llm_section(settings_data: dict[str, Any] | None = None) -> dict[str, Any]:
    raw = settings_data if settings_data is not None else _load_effective_settings_json()
    llm_data = raw.get("llm", {}) if isinstance(raw, dict) else {}
    return llm_data if isinstance(llm_data, dict) else {}


def _configured_provider_raw(settings_data: dict[str, Any] | None = None) -> str:
    raw_settings = settings_data if settings_data is not None else _load_effective_settings_json()
    llm_data = _get_llm_section(raw_settings)
    configured = llm_data.get("provider")
    if isinstance(configured, str) and configured.strip():
        return configured.strip()
    top_level = raw_settings.get("model_provider") if isinstance(raw_settings, Mapping) else None
    if isinstance(top_level, str) and top_level.strip():
        return top_level.strip()
    return ""


def get_llm_provider(settings_data: dict[str, Any] | None = None) -> str:
    raw_settings = settings_data if settings_data is not None else _load_effective_settings_json()
    configured = _configured_provider_raw(raw_settings)
    if configured:
        clean = configured.lower()
        if clean in BUILTIN_PROVIDERS:
            return clean
        profiles = get_provider_profiles(raw_settings, resolve_credentials=False)
        if clean in profiles:
            return str(profiles[clean].get("provider") or "custom")
        from backend.llm.oss_providers import lookup_configured_model_provider_entry

        matched = lookup_configured_model_provider_entry(configured, raw_settings)
        if matched is not None:
            return matched[0]
        return _normalize_provider(configured)
    raw_environment_provider = str(os.getenv("LLM_PROVIDER", "openai") or "").strip()
    if raw_environment_provider:
        clean_env = raw_environment_provider.lower()
        if clean_env in BUILTIN_PROVIDERS:
            return clean_env
        from backend.llm.oss_providers import lookup_configured_model_provider_entry

        matched = lookup_configured_model_provider_entry(raw_environment_provider, raw_settings)
        if matched is not None:
            return matched[0]
    return _normalize_provider(raw_environment_provider or "openai")


def _provider_display_name(provider_data: dict[str, Any]) -> str:
    for key in ("display_name", "name", "label"):
        value = str(provider_data.get(key) or "").strip()
        if value:
            return value
    return ""


def _normalize_prompt_cache_retention(value: Any, default: str = "") -> str:
    text = str(value if value is not None else default).strip().lower()
    if text in {"", "off", "none", "false", "0"}:
        return ""
    if text in {"24h", "in_memory"}:
        return text
    return default


def _normalize_image_mode(value: Any, default: str = "inherit") -> str:
    mode = str(value if value is not None else default).strip().lower()
    if mode in {"disabled", "inherit", "custom"}:
        return mode
    return default


def _normalize_proxy_mode(value: Any, default: str = "inherit") -> str:
    return normalize_provider_proxy_mode(value, default)


def _normalize_image_size(value: Any, default: str = "1024x1024") -> str:
    size = str(value if value is not None else default).strip().lower()
    if size in {"auto", "1024x1024", "1536x1024", "1024x1536"}:
        return size
    return default


def _normalize_image_quality(value: Any) -> str:
    quality = str(value or "").strip().lower()
    if quality in {"", "auto", "low", "medium", "high", "standard", "hd"}:
        return quality
    return ""


def _responses_prompt_cache_retention_default(enabled: bool, provider: str = "openai") -> str:
    if not enabled:
        return ""
    env_name = (
        "CUSTOM_PROMPT_CACHE_RETENTION"
        if _normalize_provider(provider) == "custom"
        else "OPENAI_PROMPT_CACHE_RETENTION"
    )
    return _normalize_prompt_cache_retention(os.getenv(env_name, ""), "")


def _history_profile_identity(
    provider: str,
    base_url: str,
    wire_api: str,
) -> tuple[str, str, str]:
    normalized_provider, normalized_base_url, _ = _history_identity(
        provider,
        base_url,
        wire_api,
    )
    # A provider card represents one configured endpoint.  Chat, Responses,
    # and Anthropic wire selection are transport details of that endpoint, not
    # separate saved credentials/profiles.
    return normalized_provider, normalized_base_url, ""


def _has_meaningful_provider_config(provider_data: Mapping[str, Any] | None) -> bool:
    if not isinstance(provider_data, Mapping):
        return False
    return bool(
        str(provider_data.get("base_url") or "").strip()
        or str(provider_data.get("model") or "").strip()
        or provider_data.get("aws") is not None
        or _coerce_model_list(provider_data.get("available_models"))
    )


def _normalize_provider_profile_section(
    base_provider: str,
    provider_data: Mapping[str, Any],
    *,
    profile_id: str,
    resolve_credentials: bool = True,
) -> dict[str, Any]:
    """将独立服务卡原始配置归一化为完整运行时配置，绝不读取全局环境变量回退。"""
    normalized_base = _normalize_provider(base_provider)
    if normalized_base == "gcp":
        normalized_base = "custom"
    raw_wire_default = (
        "anthropic"
        if normalized_base == "anthropic"
        else "responses"
        if normalized_base == "openai" or provider_data.get("aws") is not None
        else "chat"
    )
    base_url = str(provider_data.get("base_url") or "").strip()
    aws = provider_data.get("aws")
    if aws is not None:
        from backend.llm.bedrock import aws_settings, bedrock_base_url

        aws = aws_settings(aws)
        if not base_url:
            base_url = bedrock_base_url(aws)

    wire_api = (
        "anthropic"
        if normalized_base == "anthropic"
        else normalize_custom_wire_api(
            base_url,
            str(provider_data.get("wire_api") or raw_wire_default),
            raw_wire_default,
        )
    )
    normalized_base_url = (
        _normalize_openai_base_url(base_url)
        if base_url and wire_api != "anthropic"
        else base_url
    )
    api_key = (
        _profile_api_key(normalized_base, normalized_base_url or base_url, profile_id=profile_id)
        if resolve_credentials
        else ""
    )
    available_models = _coerce_model_list(provider_data.get("available_models"))
    raw_model = str(provider_data.get("model") or "").strip()
    model = (
        raw_model
        if normalized_base in {"openai", "anthropic"}
        else _select_custom_model(raw_model, available_models)
    )
    if model and model not in available_models:
        available_models.insert(0, model)

    default_max_tokens = (
        MINICODE_CAPPED_DEFAULT_MAX_TOKENS
        if (normalized_base == "anthropic" or wire_api == "anthropic")
        else 0
    )
    max_tokens = max(0, _coerce_int(provider_data.get("max_tokens", default_max_tokens), default_max_tokens))
    if (normalized_base == "anthropic" or wire_api == "anthropic") and max_tokens <= 0:
        max_tokens = MINICODE_CAPPED_DEFAULT_MAX_TOKENS

    thinking_budget = max(0, _coerce_int(provider_data.get("thinking_budget", 0), 0))
    models_source = str(provider_data.get("models_source") or "").strip()
    model_metadata = _coerce_model_metadata(provider_data.get("model_metadata"))
    model_labels = _coerce_model_labels(provider_data.get("model_labels"))
    reasoning_effort = str(provider_data.get("reasoning_effort") or "").strip().lower()
    resolved_metadata, reasoning_effort_levels, reasoning_projection = _provider_model_settings(
        profile_id, model, wire_api, reasoning_effort, model_metadata, provider_data.get("reasoning_effort_levels"),
    )
    if normalized_base == "anthropic":
        responses_reasoning_summary = "off"
        prompt_cache_retention = ""
    else:
        responses_reasoning_summary = str(
            provider_data.get("responses_reasoning_summary") or "off"
        ).strip()
        default_retention = _responses_prompt_cache_retention_default(
            wire_api == "responses",
            normalized_base,
        )
        prompt_cache_retention = (
            _normalize_prompt_cache_retention(
                provider_data.get("prompt_cache_retention", default_retention),
                default_retention,
            )
            if wire_api == "responses"
            else ""
        )

    request_material = _provider_request_material(
        {**provider_data, "aws": aws},
        provider=normalized_base,
        base_url=base_url,
        profile_id=profile_id,
        resolve_credentials=resolve_credentials,
    )
    image_mode = _normalize_image_mode(provider_data.get("image_mode", "inherit"))
    raw_image_base_url = str(provider_data.get("image_base_url") or "").strip()
    image_base_url = _normalize_openai_base_url(raw_image_base_url) if raw_image_base_url else ""
    image_key = (
        _profile_image_api_key(normalized_base, image_base_url, profile_id=profile_id)
        if resolve_credentials and image_base_url
        else ""
    )

    return {
        "profile_id": profile_id,
        "provider": normalized_base,
        "display_name": _provider_display_name(provider_data),
        "api_key": api_key,
        "has_api_key": bool(api_key),
        "base_url": normalized_base_url,
        "model": model,
        "small_fast_model": str(provider_data.get("small_fast_model") or "").strip(),
        "available_models": available_models,
        "models_source": models_source,
        "model_metadata": model_metadata,
        "model_labels": model_labels,
        "reasoning_effort": reasoning_effort,
        **reasoning_projection,
        "responses_reasoning_summary": responses_reasoning_summary,
        "max_tokens": max_tokens,
        "thinking_budget": thinking_budget,
        "wire_api": wire_api,
        "proxy_mode": _normalize_proxy_mode(provider_data.get("proxy_mode", "inherit")),
        "reasoning_effort_levels": reasoning_effort_levels,
        "prompt_cache_retention": prompt_cache_retention,
        "context_window": resolved_metadata["context_window"],
        "context_window_source": resolved_metadata["context_window_source"],
        "context_window_verified": resolved_metadata["context_window_verified"],
        "max_context_window": resolved_metadata["max_context_window"],
        "max_context_window_source": resolved_metadata["max_context_window_source"],
        "max_context_window_verified": resolved_metadata["max_context_window_verified"],
        "max_output_tokens": resolved_metadata["max_output_tokens"],
        "max_output_tokens_source": resolved_metadata["max_output_tokens_source"],
        "max_output_tokens_verified": resolved_metadata["max_output_tokens_verified"],
        "default_reasoning_effort": resolved_metadata["default_reasoning_effort"],
        "default_reasoning_summary": resolved_metadata["default_reasoning_summary"],
        **request_material,
        "image_mode": image_mode,
        "image_api_key": image_key,
        "has_image_api_key": bool(image_key),
        "image_base_url": image_base_url,
        "image_model": str(provider_data.get("image_model") or "").strip(),
        "image_size": _normalize_image_size(provider_data.get("image_size", "1024x1024")),
        "image_quality": _normalize_image_quality(provider_data.get("image_quality", "")),
    }


def _matching_profile_id_by_endpoint(
    profiles: Mapping[str, Mapping[str, Any]],
    *,
    base_provider: str,
    base_url: str,
    model: str = "",
) -> str:
    """仅在迁移无 profile_id 的遗留数据时匹配同类型同端点已有档案。"""
    scope = _provider_key_scope(base_url)
    for pid, entry in profiles.items():
        if str(entry.get("provider") or "") != base_provider:
            continue
        entry_url = str(entry.get("base_url") or "")
        entry_scope = _provider_key_scope(entry_url)
        if scope and entry_scope == scope:
            return pid
        if not scope and not entry_scope and model and str(entry.get("model") or "").strip() == model.strip():
            return pid
    return ""


def get_provider_profiles(
    settings_data: dict[str, Any] | None = None,
    *,
    resolve_credentials: bool = True,
    _credential_profile_id: str | None = None,
) -> dict[str, dict[str, Any]]:
    """读取全部独立服务卡档案，并按确定性 ID 无损兼容迁移旧 llm.custom 与 provider_history。"""
    llm_data = _get_llm_section(settings_data)
    profiles: dict[str, dict[str, Any]] = {}

    def resolve_for(pid: str) -> bool:
        # Legacy profile IDs depend on the complete registry. Resolving a
        # single card must not unlock every other card while deriving IDs.
        return resolve_credentials and (_credential_profile_id is None or pid == _credential_profile_id)

    raw_profiles = llm_data.get("provider_profiles")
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
            profiles[pid] = _normalize_provider_profile_section(
                base_provider,
                raw_entry,
                profile_id=pid,
                resolve_credentials=resolve_for(pid),
            )

    raw_custom = llm_data.get("custom")
    if isinstance(raw_custom, Mapping) and _has_meaningful_provider_config(raw_custom):
        custom_url = str(raw_custom.get("base_url") or "").strip()
        custom_model = str(raw_custom.get("model") or "").strip()
        active_custom_id = str(llm_data.get("active_custom_provider_id") or "").strip().lower()
        if is_valid_provider_profile_id(active_custom_id):
            if active_custom_id not in profiles:
                profiles[active_custom_id] = _normalize_provider_profile_section(
                    "custom",
                    raw_custom,
                    profile_id=active_custom_id,
                    resolve_credentials=resolve_for(active_custom_id),
                )
        else:
            existing_pid = _matching_profile_id_by_endpoint(
                profiles,
                base_provider="custom",
                base_url=custom_url,
                model=custom_model,
            )
            if not existing_pid:
                candidate = legacy_provider_profile_id("custom", custom_url)
                if candidate in profiles:
                    candidate = generate_provider_profile_id(
                        profiles.keys(),
                        display_name=_provider_display_name(raw_custom),
                        base_url=custom_url,
                        base_provider="custom",
                    )
                profiles[candidate] = _normalize_provider_profile_section(
                    "custom",
                    raw_custom,
                    profile_id=candidate,
                    resolve_credentials=resolve_for(candidate),
                )

    raw_history = llm_data.get("provider_history")
    if isinstance(raw_history, list):
        builtin_scopes = {}
        for builtin_name in ("openai", "anthropic"):
            raw_builtin = llm_data.get(builtin_name)
            if isinstance(raw_builtin, Mapping) and _has_meaningful_provider_config(raw_builtin):
                builtin_scopes[builtin_name] = _provider_key_scope(str(raw_builtin.get("base_url") or ""))
            else:
                builtin_scopes[builtin_name] = ""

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
                    profiles[entry_pid] = _normalize_provider_profile_section(
                        entry_provider,
                        raw_entry,
                        profile_id=entry_pid,
                        resolve_credentials=resolve_for(entry_pid),
                    )
                continue

            entry_url = str(raw_entry.get("base_url") or "").strip()
            entry_model = str(raw_entry.get("model") or "").strip()
            entry_scope = _provider_key_scope(entry_url)
            if entry_provider == "custom":
                existing_pid = _matching_profile_id_by_endpoint(
                    profiles,
                    base_provider="custom",
                    base_url=entry_url,
                    model=entry_model,
                )
                if not existing_pid:
                    candidate = legacy_provider_profile_id("custom", entry_url)
                    if candidate in profiles:
                        candidate = generate_provider_profile_id(
                            profiles.keys(),
                            display_name=_provider_display_name(raw_entry),
                            base_url=entry_url,
                            base_provider="custom",
                        )
                    profiles[candidate] = _normalize_provider_profile_section(
                        "custom",
                        raw_entry,
                        profile_id=candidate,
                        resolve_credentials=resolve_for(candidate),
                    )
            elif entry_scope and builtin_scopes.get(entry_provider) and entry_scope != builtin_scopes[entry_provider]:
                existing_pid = _matching_profile_id_by_endpoint(
                    profiles,
                    base_provider=entry_provider,
                    base_url=entry_url,
                    model=entry_model,
                )
                if not existing_pid:
                    candidate = legacy_provider_profile_id(entry_provider, entry_url)
                    if candidate in profiles:
                        candidate = generate_provider_profile_id(
                            profiles.keys(),
                            display_name=_provider_display_name(raw_entry),
                            base_url=entry_url,
                            base_provider=entry_provider,
                        )
                    profiles[candidate] = _normalize_provider_profile_section(
                        entry_provider,
                        raw_entry,
                        profile_id=candidate,
                        resolve_credentials=resolve_for(candidate),
                    )

    return profiles


def get_provider_profile_settings(
    profile_id: str,
    settings_data: dict[str, Any] | None = None,
    *,
    resolve_credentials: bool = True,
) -> dict[str, Any] | None:
    """精确按 profile_id 查找独立服务卡配置；找不到返回 None，不回退到其他服务卡。"""
    clean_id = str(profile_id or "").strip().lower()
    if not clean_id:
        return None
    profiles = get_provider_profiles(
        settings_data, resolve_credentials=resolve_credentials, _credential_profile_id=clean_id,
    )
    entry = profiles.get(clean_id)
    return dict(entry) if entry is not None else None


def get_active_provider_id(settings_data: dict[str, Any] | None = None) -> str:
    """返回新对话默认应使用的精确 provider 身份（优先具体 profile_id）。"""
    raw_settings = settings_data if settings_data is not None else _load_effective_settings_json()
    llm_data = _get_llm_section(raw_settings)
    profiles = get_provider_profiles(raw_settings, resolve_credentials=False)
    configured_raw = _configured_provider_raw(raw_settings)
    configured = configured_raw.lower()
    if configured and configured in profiles:
        return configured
    if configured and configured not in BUILTIN_PROVIDERS:
        from backend.llm.oss_providers import lookup_configured_model_provider_entry

        matched = lookup_configured_model_provider_entry(configured_raw, raw_settings)
        if matched is not None:
            return matched[0]
    base = get_llm_provider(raw_settings)
    if base == "custom":
        has_pointer = "active_custom_provider_id" in llm_data
        active_custom_id = str(llm_data.get("active_custom_provider_id") or "").strip().lower()
        if active_custom_id:
            return active_custom_id if active_custom_id in profiles else "custom"
        raw_custom = llm_data.get("custom")
        if has_pointer and not (isinstance(raw_custom, Mapping) and _has_meaningful_provider_config(raw_custom)):
            return "custom"
        if isinstance(raw_custom, Mapping) and _has_meaningful_provider_config(raw_custom):
            matched = _matching_profile_id_by_endpoint(
                profiles,
                base_provider="custom",
                base_url=str(raw_custom.get("base_url") or "").strip(),
                model=str(raw_custom.get("model") or "").strip(),
            )
            if matched:
                return matched
        return "custom"
    if base in {"openai", "anthropic"}:
        active_profile_id = str(llm_data.get("active_provider_profile_id") or "").strip().lower()
        if active_profile_id and active_profile_id in profiles and profiles[active_profile_id].get("provider") == base:
            return active_profile_id
        return base
    return base


def resolve_legacy_custom_provider_id(
    settings_data: dict[str, Any] | None,
    *,
    model: str = "",
) -> tuple[str | None, bool]:
    """解析升级前遗留 ``provider='custom'`` 对话应绑定到的唯一精确 profile_id。

    返回 ``(target_profile_id, legacy_deleted)``：
    - 若 ``legacy_custom_provider_id`` 已记录且仍存活，返回 ``(legacy_id, False)``；
    - 若 ``legacy_custom_provider_id`` 已记录但已被删除，返回 ``(None, True)``，绝不静默切到其他新建服务；
    - 若未记录且当前仅有唯一自定义卡片、同时默认指针正指向它（且模型匹配），返回 ``(only_id, False)``；
    - 其余情况返回 ``(None, False)``。
    """
    if not isinstance(settings_data, dict):
        return None, False
    llm_data = settings_data.get("llm")
    if not isinstance(llm_data, dict):
        return None, False
    profiles = get_provider_profiles(settings_data, resolve_credentials=False)
    legacy_id = str(llm_data.get("legacy_custom_provider_id") or "").strip().lower()
    if legacy_id:
        if legacy_id in profiles:
            return legacy_id, False
        return None, True

    custom_profiles = {
        pid: entry for pid, entry in profiles.items() if entry.get("provider") == "custom"
    }
    if len(custom_profiles) == 1:
        only_id, only_entry = next(iter(custom_profiles.items()))
        if get_active_provider_id(settings_data) == only_id:
            clean_model = str(model or "").strip()
            entry_model = str(only_entry.get("model") or "").strip()
            entry_models = _coerce_model_list(only_entry.get("available_models"))
            if not clean_model or clean_model == entry_model or clean_model in entry_models:
                return only_id, False
    return None, False


def _llm_history(
    settings_data: dict[str, Any] | None = None,
    *,
    include_api_keys: bool = False,
) -> list[dict[str, Any]]:
    llm_data = _get_llm_section(settings_data)
    raw_history = llm_data.get("provider_history", [])
    if not isinstance(raw_history, list):
        return []
    profiles = get_provider_profiles(settings_data, resolve_credentials=False)
    normalized_history: list[dict[str, Any]] = []
    for raw in raw_history:
        if not isinstance(raw, dict):
            continue
        provider = _normalize_provider(str(raw.get("provider") or ""))
        base_url = str(raw.get("base_url") or "").strip()
        model = str(raw.get("model") or "").strip()
        wire_api = _history_identity(provider, base_url, str(raw.get("wire_api") or ""))[2]
        raw_profile_id = str(raw.get("profile_id") or "").strip().lower()
        if is_valid_provider_profile_id(raw_profile_id):
            resolved_profile_id = raw_profile_id
        elif provider == "custom":
            resolved_profile_id = _matching_profile_id_by_endpoint(
                profiles,
                base_provider="custom",
                base_url=base_url,
                model=model,
            ) or (legacy_provider_profile_id("custom", base_url) if _has_meaningful_provider_config(raw) else "")
        elif provider in {"openai", "anthropic"}:
            resolved_profile_id = _matching_profile_id_by_endpoint(
                profiles,
                base_provider=provider,
                base_url=base_url,
                model=model,
            ) or provider
        else:
            resolved_profile_id = provider
        responses_defaults_enabled = wire_api == "responses"
        prompt_cache_retention_default = _responses_prompt_cache_retention_default(
            responses_defaults_enabled,
            provider,
        )
        available_models = _coerce_model_list(raw.get("available_models"))
        model_metadata = _coerce_model_metadata(raw.get("model_metadata"))
        reasoning_effort = str(raw.get("reasoning_effort") or "").strip().lower()
        resolved_metadata, _, reasoning_projection = _provider_model_settings(
            resolved_profile_id, model, wire_api, reasoning_effort, model_metadata, raw.get("reasoning_effort_levels"),
        )
        if provider == "anthropic":
            reasoning_projection = {
                "configured_reasoning_effort": "",
                "effective_reasoning_effort": "",
                "reasoning_effort_supported": False,
            }
        api_key = _profile_api_key(provider, base_url, profile_id=resolved_profile_id)
        request_material = _provider_request_material(
            raw,
            provider=provider,
            base_url=base_url,
            profile_id=resolved_profile_id,
            resolve_credentials=include_api_keys,
        )
        image_mode = _normalize_image_mode(raw.get("image_mode"))
        image_base_url = str(raw.get("image_base_url") or "").strip()
        image_key = _profile_image_api_key(provider, image_base_url, profile_id=resolved_profile_id)
        entry = {
            "provider": provider,
            "provider_id": _provider_id_for_history(provider, base_url, wire_api),
            "profile_id": resolved_profile_id,
            "_has_explicit_profile_id": is_valid_provider_profile_id(raw_profile_id),
            "aws": request_material["aws"],
            "display_name": _provider_display_name(raw),
            "base_url": base_url,
            "model": model,
            "small_fast_model": str(raw.get("small_fast_model") or "").strip(),
            "available_models": available_models,
            "models_source": str(raw.get("models_source") or "").strip(),
            "model_metadata": model_metadata,
            "model_labels": _coerce_model_labels(raw.get("model_labels")),
            "wire_api": wire_api,
            "proxy_mode": _normalize_proxy_mode(raw.get("proxy_mode")),
            "headers": dict(request_material["default_headers"]),
            "auth_header": request_material["auth_header"],
            "reasoning_effort": reasoning_effort,
            **reasoning_projection,
            "responses_reasoning_summary": str(raw.get("responses_reasoning_summary") or "off").strip(),
            "max_tokens": max(0, _coerce_int(raw.get("max_tokens", 0), 0)),
            "prompt_cache_retention": _normalize_prompt_cache_retention(
                raw.get("prompt_cache_retention", prompt_cache_retention_default),
                prompt_cache_retention_default,
            ),
            "reasoning_effort_levels": resolved_metadata["reasoning_effort_levels"],
            "context_window": resolved_metadata["context_window"],
            "context_window_source": resolved_metadata["context_window_source"],
            "context_window_verified": resolved_metadata["context_window_verified"],
            "max_context_window": resolved_metadata["max_context_window"],
            "max_context_window_source": resolved_metadata["max_context_window_source"],
            "max_context_window_verified": resolved_metadata["max_context_window_verified"],
            "max_output_tokens": resolved_metadata["max_output_tokens"],
            "max_output_tokens_source": resolved_metadata["max_output_tokens_source"],
            "max_output_tokens_verified": resolved_metadata["max_output_tokens_verified"],
            "default_reasoning_effort": resolved_metadata["default_reasoning_effort"],
            "default_reasoning_summary": resolved_metadata["default_reasoning_summary"],
            "thinking_budget": _coerce_int(raw.get("thinking_budget", 0), 0),
            "image_mode": image_mode,
            # Never trust the persisted visibility bit as proof that a secret
            # still exists. History cards must reflect the endpoint-scoped
            # image vault after deletion, rotation, or an endpoint change.
            "has_image_api_key": bool(image_key),
            "image_api_key": image_key if include_api_keys else "",
            "image_base_url": image_base_url,
            "image_model": str(raw.get("image_model") or "").strip(),
            "image_size": _normalize_image_size(raw.get("image_size")),
            "image_quality": _normalize_image_quality(raw.get("image_quality")),
            # Credential presence is derived from the endpoint-scoped vault,
            # never from a persisted display bit that can outlive the secret.
            "has_api_key": bool(api_key),
            "api_key": api_key if include_api_keys else "",
            "updated_at": float(raw.get("updated_at") or 0),
        }
        normalized_history.append(entry)
    normalized_history.sort(key=lambda item: float(item.get("updated_at") or 0), reverse=True)
    history: list[dict[str, Any]] = []
    seen: set[tuple[str, ...]] = set()
    for entry in normalized_history:
        has_explicit_pid = bool(entry.pop("_has_explicit_profile_id", False))
        if has_explicit_pid and entry.get("profile_id"):
            identity: tuple[str, ...] = ("profile", str(entry["profile_id"]))
        else:
            identity = (
                "endpoint",
                *_history_profile_identity(
                    str(entry.get("provider") or ""),
                    str(entry.get("base_url") or ""),
                    str(entry.get("wire_api") or ""),
                ),
            )
        if identity in seen:
            continue
        seen.add(identity)
        history.append(entry)
    return history[:16]


def _provider_id_for_history(provider: str, base_url: str, wire_api: str) -> str:
    del base_url
    if provider == "anthropic":
        return "anthropic"
    if provider == "custom" and wire_api == "anthropic":
        return "custom_anthropic"
    return provider



def _history_identity(provider: str, base_url: str, wire_api: str) -> tuple[str, str, str]:
    normalized_provider = _normalize_provider(provider)
    normalized_base_url = _normalized_provider_base_url(
        base_url,
        collapse_root_v1=True,
    )
    default_wire_api = (
        "anthropic"
        if normalized_provider == "anthropic"
        else "responses"
        if normalized_provider == "openai"
        else "chat"
    )
    raw_wire_api = str(wire_api or default_wire_api).strip()
    if normalized_provider == "custom":
        normalized_wire_api = normalize_custom_wire_api(normalized_base_url, raw_wire_api, "chat")
    elif normalized_provider == "openai":
        normalized_wire_api = normalize_custom_wire_api(
            normalized_base_url,
            raw_wire_api,
            "responses",
        )
    else:
        normalized_wire_api = "anthropic"
    return normalized_provider, normalized_base_url, normalized_wire_api



def _provider_image_fields(
    provider: str,
    provider_data: Mapping[str, Any],
    *,
    resolve_credentials: bool = True,
) -> dict[str, Any]:
    normalized = _normalize_provider(provider)
    env_prefix = normalized.upper()
    image_mode = _normalize_image_mode(
        provider_data.get("image_mode", os.getenv(f"{env_prefix}_IMAGE_MODE", "inherit")),
    )
    raw_base_url = str(
        provider_data.get("image_base_url")
        or os.getenv(f"{env_prefix}_IMAGE_BASE_URL", "")
    ).strip()
    image_base_url = _normalize_openai_base_url(raw_base_url) if raw_base_url else ""
    image_model = str(
        provider_data.get("image_model")
        or os.getenv(f"{env_prefix}_IMAGE_MODEL", "")
    ).strip()
    image_size = _normalize_image_size(
        provider_data.get("image_size", os.getenv(f"{env_prefix}_IMAGE_SIZE", "1024x1024")),
    )
    image_quality = _normalize_image_quality(
        provider_data.get("image_quality", os.getenv(f"{env_prefix}_IMAGE_QUALITY", "")),
    )
    independent_key = _image_api_key_for_base_url(normalized, image_base_url) if resolve_credentials else ""
    return {
        "image_mode": image_mode,
        "image_api_key": independent_key,
        # This flag describes only the separately stored Images API secret.
        # Inherit mode uses the ordinary provider ``has_api_key`` contract.
        "has_image_api_key": bool(independent_key),
        "image_base_url": image_base_url,
        "image_model": image_model,
        "image_size": image_size,
        "image_quality": image_quality,
    }


def _provider_proxy_mode(
    provider: str,
    provider_data: Mapping[str, Any],
) -> str:
    normalized = _normalize_provider(provider)
    env_name = f"{normalized.upper()}_PROXY_MODE"
    return _normalize_proxy_mode(
        provider_data.get("proxy_mode", os.getenv(env_name, "inherit")),
    )


def _effective_provider_endpoint(provider: str, base_url: str) -> str:
    endpoint = str(base_url or "").strip()
    if endpoint:
        return endpoint
    normalized = _normalize_provider(provider)
    if normalized == "openai":
        return "https://api.openai.com/v1"
    if normalized == "anthropic":
        return "https://api.anthropic.com"
    return ""


def _sensitive_headers_vault_name(
    provider: str,
    base_url: str,
    *,
    profile_id: str = "",
) -> str:
    """Return the EnvVault entry key storing sensitive custom headers for a provider/profile."""
    clean_provider = _normalize_provider(provider)
    clean_pid = str(profile_id or "").strip().lower()
    effective_url = _effective_provider_endpoint(clean_provider, base_url)
    scope = _provider_key_scope(effective_url) or "__default__"
    if is_valid_provider_profile_id(clean_pid):
        key_material = f"profile::{clean_pid}::{scope}"
    else:
        key_material = f"builtin::{clean_provider}::{scope}"
    digest = hashlib.sha256(key_material.encode("utf-8")).hexdigest()[:16].upper()
    return f"MINICODE_PROVIDER_HEADERS_{digest}"


def _split_sensitive_headers(
    headers: Mapping[str, Any] | Iterable[tuple[str, str]],
) -> tuple[dict[str, str], dict[str, str]]:
    """Split custom headers into ``(public_headers, sensitive_headers)``."""
    from backend.llm.oss_providers import _SENSITIVE_HEADER_NAMES

    public: dict[str, str] = {}
    sensitive: dict[str, str] = {}
    items = headers.items() if isinstance(headers, Mapping) else headers
    for raw_name, raw_value in items:
        name = str(raw_name).strip()
        if not name or raw_value is None:
            continue
        value = str(raw_value)
        if name.lower() in _SENSITIVE_HEADER_NAMES:
            sensitive[name] = value
        else:
            public[name] = value
    return public, sensitive


def _load_vaulted_sensitive_headers(
    provider: str,
    base_url: str,
    *,
    profile_id: str = "",
) -> dict[str, str]:
    try:
        from backend.vault import EnvVault

        vault_name = _sensitive_headers_vault_name(provider, base_url, profile_id=profile_id)
        raw = EnvVault().get(vault_name)
    except Exception:
        return {}
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    if not isinstance(parsed, Mapping):
        return {}
    return {
        str(k).strip(): str(v)
        for k, v in parsed.items()
        if str(k).strip() and v is not None
    }


def _provider_request_material(
    provider_data: Mapping[str, Any],
    *,
    provider: str = "",
    base_url: str = "",
    profile_id: str = "",
    resolve_credentials: bool = True,
) -> dict[str, Any]:
    """Project optional provider request material at the config boundary."""
    from backend.llm.oss_providers import _SENSITIVE_HEADER_NAMES

    raw_headers = provider_data.get("headers", provider_data.get("default_headers", {}))
    if not isinstance(raw_headers, Mapping):
        raise SettingsError("provider headers must be an object")
    headers_by_lower: dict[str, tuple[str, str]] = {}
    for raw_name, raw_value in raw_headers.items():
        name = str(raw_name).strip()
        value = str(raw_value)
        if (
            not name
            or any(character in name for character in ("\r", "\n", "\0"))
        ):
            raise SettingsError(
                "provider header names must be non-empty and single-line"
            )
        if any(character in value for character in ("\r", "\n", "\0")):
            raise SettingsError(f"provider header contains a control separator: {name}")
        if not resolve_credentials and name.lower() in _SENSITIVE_HEADER_NAMES:
            continue
        headers_by_lower[name.lower()] = (name, value)
    if resolve_credentials and provider and _public_settings_keys.get() is None:
        vaulted = _load_vaulted_sensitive_headers(
            provider,
            base_url or str(provider_data.get("base_url") or ""),
            profile_id=profile_id,
        )
        for v_name, v_val in vaulted.items():
            if (
                any(character in v_name for character in ("\r", "\n", "\0"))
                or any(character in v_val for character in ("\r", "\n", "\0"))
            ):
                continue
            headers_by_lower.setdefault(v_name.lower(), (v_name, v_val))
    return {
        "aws": dict(provider_data["aws"]) if provider_data.get("aws") is not None else None,
        "default_headers": tuple(headers_by_lower.values()),
        "auth_header": coerce_feature_bool(
            provider_data.get("auth_header", provider_data.get("authHeader")),
            False,
        ),
    }


def get_openai_settings(settings_data: dict[str, Any] | None = None, *, resolve_credentials: bool = True) -> dict[str, Any]:
    llm_data = _get_llm_section(settings_data)
    top_openai_base_url = (
        str(settings_data.get("openai_base_url") or "").strip()
        if isinstance(settings_data, Mapping)
        else ""
    )
    active_profile_id = str(llm_data.get("active_provider_profile_id") or "").strip().lower()
    raw_profiles = llm_data.get("provider_profiles")
    active_profile_raw = (
        raw_profiles.get(active_profile_id)
        if is_valid_provider_profile_id(active_profile_id) and isinstance(raw_profiles, Mapping)
        else None
    )
    if isinstance(active_profile_raw, Mapping) and str(active_profile_raw.get("provider") or "").strip().lower() == "openai":
        profile_section = dict(active_profile_raw)
        if top_openai_base_url and not str(profile_section.get("base_url") or "").strip():
            profile_section["base_url"] = top_openai_base_url
        return _normalize_provider_profile_section(
            "openai",
            profile_section,
            profile_id=active_profile_id,
            resolve_credentials=resolve_credentials,
        )
    raw = llm_data.get("openai", {})
    provider_data = raw if isinstance(raw, dict) else {}

    env_base_url = os.getenv("OPENAI_BASE_URL")
    base_url = str(
        provider_data.get("base_url")
        or top_openai_base_url
        or (env_base_url if env_base_url is not None else "https://api.openai.com/v1")
    ).strip()
    api_key = _provider_api_key_for_base_url("openai", base_url) if resolve_credentials else ""
    # A compatible gateway can expose arbitrary model IDs. Only inherit its
    # catalog when the saved endpoint matches or the environment names no endpoint.
    use_env_models = (
        not env_base_url
        or not env_base_url.strip()
        or _provider_key_scope(env_base_url) == _provider_key_scope(base_url)
    )
    model = str(provider_data.get("model") or (os.getenv("OPENAI_MODEL", "") if use_env_models else "")).strip()
    small_fast_model = str(
        provider_data.get("small_fast_model")
        or (os.getenv("OPENAI_SMALL_FAST_MODEL", "") if use_env_models else "")
        or os.getenv("MINICODE_SMALL_FAST_MODEL", "")
    ).strip()
    reasoning_effort = str(
        provider_data.get("reasoning_effort") or os.getenv("OPENAI_REASONING_EFFORT", "")
    ).strip()
    responses_reasoning_summary = str(
        provider_data.get("responses_reasoning_summary")
        or os.getenv("OPENAI_RESPONSES_REASONING_SUMMARY", "off")
    ).strip()
    wire_api = normalize_custom_wire_api(
        base_url,
        str(provider_data.get("wire_api") or os.getenv("OPENAI_WIRE_API", "responses")),
        "responses",
    )
    responses_defaults_enabled = wire_api == "responses"
    max_tokens = max(
        0,
        _coerce_int(provider_data.get("max_tokens", os.getenv("OPENAI_MAX_TOKENS", "0")), 0),
    )
    prompt_cache_retention = (
        _normalize_prompt_cache_retention(
            provider_data.get(
                "prompt_cache_retention",
                os.getenv("OPENAI_PROMPT_CACHE_RETENTION", ""),
            ),
            _responses_prompt_cache_retention_default(False),
        )
        if responses_defaults_enabled
        else ""
    )

    available_models = _coerce_model_list(provider_data.get("available_models"))
    if not available_models and use_env_models:
        available_models = _coerce_model_list(os.getenv("OPENAI_AVAILABLE_MODELS", ""))
    if model and model not in available_models:
        available_models.insert(0, model)
    models_source = str(provider_data.get("models_source") or "").strip()
    model_metadata = _coerce_model_metadata(provider_data.get("model_metadata"))
    model_labels = _coerce_model_labels(provider_data.get("model_labels"))
    resolved_metadata, reasoning_effort_levels, reasoning_projection = _provider_model_settings(
        "openai", model, wire_api, reasoning_effort, model_metadata, provider_data.get("reasoning_effort_levels"),
    )
    image_fields = _provider_image_fields(
        "openai",
        provider_data,
        resolve_credentials=resolve_credentials,
    )

    return {
        "display_name": _provider_display_name(provider_data),
        "api_key": api_key,
        "base_url": _normalize_openai_base_url(base_url),
        "model": model,
        "small_fast_model": small_fast_model,
        "available_models": available_models,
        "models_source": models_source,
        "model_metadata": model_metadata,
        "model_labels": model_labels,
        "reasoning_effort": reasoning_effort,
        **reasoning_projection,
        "responses_reasoning_summary": responses_reasoning_summary,
        "max_tokens": max_tokens,
        "wire_api": wire_api,
        "proxy_mode": _provider_proxy_mode("openai", provider_data),
        "prompt_cache_retention": prompt_cache_retention,
        "reasoning_effort_levels": reasoning_effort_levels,
        "context_window": resolved_metadata["context_window"],
        "context_window_source": resolved_metadata["context_window_source"],
        "context_window_verified": resolved_metadata["context_window_verified"],
        "max_context_window": resolved_metadata["max_context_window"],
        "max_context_window_source": resolved_metadata["max_context_window_source"],
        "max_context_window_verified": resolved_metadata["max_context_window_verified"],
        "max_output_tokens": resolved_metadata["max_output_tokens"],
        "max_output_tokens_source": resolved_metadata["max_output_tokens_source"],
        "max_output_tokens_verified": resolved_metadata["max_output_tokens_verified"],
        "default_reasoning_effort": resolved_metadata["default_reasoning_effort"],
        "default_reasoning_summary": resolved_metadata["default_reasoning_summary"],
        **_provider_request_material(
            provider_data,
            provider="openai",
            base_url=base_url,
            resolve_credentials=resolve_credentials,
        ),
        **image_fields,
    }


def get_anthropic_settings(settings_data: dict[str, Any] | None = None, *, resolve_credentials: bool = True) -> dict[str, Any]:
    llm_data = _get_llm_section(settings_data)
    active_profile_id = str(llm_data.get("active_provider_profile_id") or "").strip().lower()
    raw_profiles = llm_data.get("provider_profiles")
    active_profile_raw = (
        raw_profiles.get(active_profile_id)
        if is_valid_provider_profile_id(active_profile_id) and isinstance(raw_profiles, Mapping)
        else None
    )
    if isinstance(active_profile_raw, Mapping) and str(active_profile_raw.get("provider") or "").strip().lower() == "anthropic":
        return _normalize_provider_profile_section(
            "anthropic",
            active_profile_raw,
            profile_id=active_profile_id,
            resolve_credentials=resolve_credentials,
        )
    raw = llm_data.get("anthropic", {})
    provider_data = raw if isinstance(raw, dict) else {}

    base_url = str(provider_data.get("base_url") or os.getenv("ANTHROPIC_BASE_URL", "")).strip()
    api_key = _provider_api_key_for_base_url("anthropic", base_url) if resolve_credentials else ""
    model = str(
        provider_data.get("model") or os.getenv("ANTHROPIC_MODEL", "")
    ).strip()
    small_fast_model = str(
        provider_data.get("small_fast_model")
        or os.getenv("ANTHROPIC_SMALL_FAST_MODEL", "")
        or os.getenv("MINICODE_SMALL_FAST_MODEL", "")
    ).strip()
    max_tokens = _coerce_int(
        provider_data.get(
            "max_tokens",
            os.getenv("ANTHROPIC_MAX_TOKENS", str(MINICODE_CAPPED_DEFAULT_MAX_TOKENS)),
        ),
        MINICODE_CAPPED_DEFAULT_MAX_TOKENS,
    )
    if max_tokens <= 0:
        max_tokens = MINICODE_CAPPED_DEFAULT_MAX_TOKENS
    thinking_budget = max(
        0,
        _coerce_int(
            provider_data.get("thinking_budget", os.getenv("ANTHROPIC_THINKING_BUDGET", "0")),
            0,
        ),
    )

    available_models = _coerce_model_list(provider_data.get("available_models"))
    if not available_models:
        available_models = _coerce_model_list(os.getenv("ANTHROPIC_AVAILABLE_MODELS", ""))
    if model and model not in available_models:
        available_models.insert(0, model)
    models_source = str(provider_data.get("models_source") or "").strip()
    model_metadata = _coerce_model_metadata(provider_data.get("model_metadata"))
    model_labels = _coerce_model_labels(provider_data.get("model_labels"))
    reasoning_effort = str(
        provider_data.get("reasoning_effort") or os.getenv("ANTHROPIC_REASONING_EFFORT", "")
    ).strip().lower()
    resolved_metadata, reasoning_effort_levels, reasoning_projection = _provider_model_settings(
        "anthropic", model, "anthropic", reasoning_effort, model_metadata, provider_data.get("reasoning_effort_levels"),
    )
    image_fields = _provider_image_fields(
        "anthropic",
        provider_data,
        resolve_credentials=resolve_credentials,
    )

    return {
        "display_name": _provider_display_name(provider_data),
        "api_key": api_key,
        "base_url": base_url,
        "model": model,
        "small_fast_model": small_fast_model,
        "available_models": available_models,
        "models_source": models_source,
        "model_metadata": model_metadata,
        "model_labels": model_labels,
        "max_tokens": max_tokens,
        "thinking_budget": thinking_budget,
        "reasoning_effort": reasoning_effort,
        "reasoning_effort_levels": reasoning_effort_levels,
        "proxy_mode": _provider_proxy_mode("anthropic", provider_data),
        **reasoning_projection,
        "context_window": resolved_metadata["context_window"],
        "context_window_source": resolved_metadata["context_window_source"],
        "context_window_verified": resolved_metadata["context_window_verified"],
        "max_context_window": resolved_metadata["max_context_window"],
        "max_context_window_source": resolved_metadata["max_context_window_source"],
        "max_context_window_verified": resolved_metadata["max_context_window_verified"],
        "max_output_tokens": resolved_metadata["max_output_tokens"],
        "max_output_tokens_source": resolved_metadata["max_output_tokens_source"],
        "max_output_tokens_verified": resolved_metadata["max_output_tokens_verified"],
        "default_reasoning_effort": resolved_metadata["default_reasoning_effort"],
        "default_reasoning_summary": resolved_metadata["default_reasoning_summary"],
        **_provider_request_material(
            provider_data,
            provider="anthropic",
            base_url=base_url,
            resolve_credentials=resolve_credentials,
        ),
        **image_fields,
    }


def get_custom_settings(settings_data: dict[str, Any] | None = None, *, resolve_credentials: bool = True) -> dict[str, Any]:
    """Read the explicitly configured custom provider transport."""
    llm_data = _get_llm_section(settings_data)
    active_custom_id = str(llm_data.get("active_custom_provider_id") or "").strip().lower()
    raw_profiles = llm_data.get("provider_profiles")
    active_profile_raw = (
        raw_profiles.get(active_custom_id)
        if is_valid_provider_profile_id(active_custom_id) and isinstance(raw_profiles, Mapping)
        else None
    )
    raw = llm_data.get("custom", {})
    if isinstance(active_profile_raw, Mapping) and str(active_profile_raw.get("provider") or "custom").strip().lower() == "custom":
        provider_data: dict[str, Any] = dict(active_profile_raw)
        profile_id_for_key = active_custom_id
    else:
        provider_data = dict(raw) if isinstance(raw, dict) else {}
        custom_url = str(provider_data.get("base_url") or "").strip()
        profile_id_for_key = (
            legacy_provider_profile_id("custom", custom_url)
            if _has_meaningful_provider_config(provider_data)
            else ""
        )

    base_url = str(provider_data.get("base_url") or os.getenv("CUSTOM_BASE_URL", "")).strip()
    aws = provider_data.get("aws")
    if aws is not None:
        from backend.llm.bedrock import aws_settings, bedrock_base_url
        aws = aws_settings(aws)
        if not base_url:
            base_url = bedrock_base_url(aws)
    if resolve_credentials:
        api_key = ""
        for vault_name in _profile_vault_names(profile_id_for_key, base_url, image=False):
            candidate = os.getenv(vault_name, "").strip() or _vault_api_key(vault_name).strip()
            if _is_api_key_replacement(candidate):
                api_key = candidate
                break
        if not api_key:
            api_key = _custom_provider_api_key(base_url)
    else:
        api_key = ""
    model = str(provider_data.get("model") or os.getenv("CUSTOM_MODEL", "")).strip()
    small_fast_model = str(
        provider_data.get("small_fast_model")
        or os.getenv("CUSTOM_SMALL_FAST_MODEL", "")
        or os.getenv("MINICODE_SMALL_FAST_MODEL", "")
    ).strip()
    reasoning_effort = str(
        provider_data.get("reasoning_effort") or os.getenv("CUSTOM_REASONING_EFFORT", "")
    ).strip()
    wire_api = normalize_custom_wire_api(
        base_url,
        str(provider_data.get("wire_api") or os.getenv("CUSTOM_WIRE_API", "responses" if aws is not None else "chat")),
        "chat",
    )
    responses_reasoning_summary = str(
        provider_data.get("responses_reasoning_summary")
        or os.getenv("CUSTOM_RESPONSES_REASONING_SUMMARY", "off")
    ).strip()
    custom_default_max_tokens = (
        MINICODE_CAPPED_DEFAULT_MAX_TOKENS if wire_api == "anthropic" else 0
    )
    max_tokens = max(
        0,
        _coerce_int(
            provider_data.get(
                "max_tokens",
                os.getenv("CUSTOM_MAX_TOKENS", str(custom_default_max_tokens)),
            ),
            custom_default_max_tokens,
        ),
    )
    if wire_api == "anthropic" and max_tokens <= 0:
        max_tokens = MINICODE_CAPPED_DEFAULT_MAX_TOKENS
    responses_defaults_enabled = wire_api == "responses"
    custom_prompt_cache_retention_default = _responses_prompt_cache_retention_default(
        responses_defaults_enabled,
        "custom",
    )
    prompt_cache_retention = _normalize_prompt_cache_retention(
        provider_data.get(
            "prompt_cache_retention",
            custom_prompt_cache_retention_default,
        ),
        custom_prompt_cache_retention_default,
    )
    thinking_budget = _coerce_int(
        provider_data.get("thinking_budget", os.getenv("CUSTOM_THINKING_BUDGET", "0")),
        0,
    )

    available_models = _coerce_model_list(provider_data.get("available_models"))
    model = _select_custom_model(model, available_models)
    if model and model not in available_models:
        available_models.insert(0, model)
    models_source = str(provider_data.get("models_source") or "").strip()
    model_metadata = _coerce_model_metadata(provider_data.get("model_metadata"))
    model_labels = _coerce_model_labels(provider_data.get("model_labels"))
    resolved_metadata, reasoning_effort_levels, reasoning_projection = _provider_model_settings(
        "custom", model, wire_api, reasoning_effort, model_metadata, provider_data.get("reasoning_effort_levels"),
    )
    image_fields = _provider_image_fields(
        "custom",
        provider_data,
        resolve_credentials=resolve_credentials,
    )
    if resolve_credentials and profile_id_for_key and image_fields.get("image_base_url"):
        profile_img_key = _profile_image_api_key(
            "custom",
            str(image_fields["image_base_url"]),
            profile_id=profile_id_for_key,
        )
        image_fields["image_api_key"] = profile_img_key
        image_fields["has_image_api_key"] = bool(profile_img_key)

    return {
        "display_name": _provider_display_name(provider_data),
        "api_key": api_key,
        "base_url": (_normalize_openai_base_url(base_url) if base_url and wire_api != "anthropic" else base_url),
        "model": model,
        "small_fast_model": small_fast_model,
        "available_models": available_models,
        "models_source": models_source,
        "model_metadata": model_metadata,
        "model_labels": model_labels,
        "reasoning_effort": reasoning_effort,
        **reasoning_projection,
        "responses_reasoning_summary": responses_reasoning_summary,
        "max_tokens": max_tokens,
        "thinking_budget": thinking_budget,
        "wire_api": wire_api,
        "proxy_mode": _provider_proxy_mode("custom", provider_data),
        "reasoning_effort_levels": reasoning_effort_levels,
        "prompt_cache_retention": prompt_cache_retention,
        "context_window": resolved_metadata["context_window"],
        "context_window_source": resolved_metadata["context_window_source"],
        "context_window_verified": resolved_metadata["context_window_verified"],
        "max_context_window": resolved_metadata["max_context_window"],
        "max_context_window_source": resolved_metadata["max_context_window_source"],
        "max_context_window_verified": resolved_metadata["max_context_window_verified"],
        "max_output_tokens": resolved_metadata["max_output_tokens"],
        "max_output_tokens_source": resolved_metadata["max_output_tokens_source"],
        "max_output_tokens_verified": resolved_metadata["max_output_tokens_verified"],
        "default_reasoning_effort": resolved_metadata["default_reasoning_effort"],
        "default_reasoning_summary": resolved_metadata["default_reasoning_summary"],
        **_provider_request_material(
            provider_data,
            provider="custom",
            base_url=base_url,
            resolve_credentials=resolve_credentials,
        ),
        **image_fields,
    }



def get_image_generation_settings(
    provider: str | None = None,
    settings_data: dict[str, Any] | None = None,
    *,
    resolve_credentials: bool = True,
    model_override: str | None = None,
    api_key_override: str | None = None,
) -> dict[str, Any]:
    """Resolve image capability from the active Provider profile.

    New profiles use the Provider's own URL and key. The legacy ``custom``
    branch remains readable so existing settings keep working, but the UI no
    longer creates a second image endpoint.
    """

    if settings_data is None:
        settings_data = _load_effective_settings_json()
    raw_requested = str(provider or "").strip()
    target = raw_requested or get_active_provider_id(settings_data)
    target_lower = target.lower()
    if target_lower in BUILTIN_PROVIDERS:
        selected_provider = _normalize_provider(target_lower)
        if selected_provider == "gcp":
            section = {"image_mode": "disabled"}
            inherited_wire_api = "responses"
        elif selected_provider in {"ollama", "lmstudio"}:
            from backend.llm.oss_providers import get_configured_model_provider_settings

            oss_section = get_configured_model_provider_settings(
                selected_provider, settings_data, resolve_credentials=resolve_credentials
            )
            section = oss_section if oss_section is not None else {"image_mode": "disabled"}
            inherited_wire_api = str(section.get("wire_api") or "responses").strip().lower()
        elif selected_provider == "anthropic":
            section = get_anthropic_settings(settings_data, resolve_credentials=resolve_credentials)
            inherited_wire_api = "anthropic"
        elif selected_provider == "custom":
            section = get_custom_settings(settings_data, resolve_credentials=resolve_credentials)
            inherited_wire_api = str(section.get("wire_api") or "chat").strip().lower()
        else:
            section = get_openai_settings(settings_data, resolve_credentials=resolve_credentials)
            inherited_wire_api = str(section.get("wire_api") or "responses").strip().lower()
    else:
        profile = get_provider_profile_settings(
            target_lower,
            settings_data,
            resolve_credentials=resolve_credentials,
        )
        if profile is None:
            from backend.llm.oss_providers import get_configured_model_provider_settings

            mp_section = get_configured_model_provider_settings(
                target, settings_data, resolve_credentials=resolve_credentials
            )
            if mp_section is not None:
                selected_provider = mp_section["provider_id"]
                section = mp_section
                inherited_wire_api = str(section.get("wire_api") or "responses").strip().lower()
            else:
                selected_provider = _normalize_provider(target)
        else:
            selected_provider = profile["profile_id"]
            section = profile
            inherited_wire_api = (
                "anthropic"
                if profile.get("provider") == "anthropic"
                else str(profile.get("wire_api") or "chat").strip().lower()
            )

    mode = _normalize_image_mode(section.get("image_mode"))
    if api_key_override is not None:
        section = {**section, "api_key" if mode != "custom" else "image_api_key": api_key_override,
                   "auth_header": True, "default_headers": ()}
    configured_model = str(model_override if model_override is not None else section.get("image_model") or "").strip()
    primary_model = str(section.get("model") or "").strip()
    if not configured_model:
        from backend.llm.capabilities import is_gpt_image_model

        configured_model = primary_model if is_gpt_image_model(primary_model) else ""
        if not configured_model:
            for candidate in _coerce_model_list(section.get("available_models")):
                if is_gpt_image_model(candidate):
                    configured_model = candidate
                    break

    if mode == "disabled":
        return {
            "enabled": False,
            "mode": mode,
            "provider": selected_provider,
            "proxy_mode": _normalize_proxy_mode(section.get("proxy_mode")),
            "reason": "Image generation is disabled for this provider profile.",
            "base_url": "",
            "api_key": "",
            "model": configured_model,
            "size": str(section.get("image_size") or "1024x1024"),
            "quality": str(section.get("image_quality") or ""),
            "default_headers": tuple(section.get("default_headers") or ()),
            "auth_header": bool(section.get("auth_header", False)),
        }

    if mode == "custom":
        base_url = str(section.get("image_base_url") or "").strip()
        api_key = str(section.get("image_api_key") or "").strip()
        auth_header = bool(section.get("auth_header", False))
        reason = ""
        if not base_url:
            reason = "Independent image generation requires an image base URL."
        elif resolve_credentials and auth_header and not api_key:
            reason = "auth_header=true requires an image API key."
        elif not configured_model:
            reason = "Independent image generation requires an image model."
    else:
        base_url = str(section.get("base_url") or "").strip()
        api_key = str(section.get("api_key") or "").strip()
        auth_header = bool(section.get("auth_header", False))
        reason = ""
        if inherited_wire_api not in {"chat", "responses"}:
            reason = (
                "The current provider uses Anthropic Messages; configure an "
                "independent OpenAI-compatible image channel."
            )
        elif not base_url:
            reason = "Inherited image generation requires the provider base URL."
        elif resolve_credentials and auth_header and not api_key:
            reason = "auth_header=true requires the provider API key."
        elif not configured_model:
            reason = "Set an image model before using image generation."

    return {
        "enabled": not reason,
        "mode": mode,
        "provider": selected_provider,
        "proxy_mode": _normalize_proxy_mode(section.get("proxy_mode")),
        "reason": reason,
        "base_url": base_url,
        "api_key": api_key,
        "model": configured_model,
        "size": _normalize_image_size(section.get("image_size")),
        "quality": _normalize_image_quality(section.get("image_quality")),
        "default_headers": tuple(section.get("default_headers") or ()),
        "auth_header": auth_header,
    }



def _load_settings_json(*, settings_file: Path | None = None) -> dict:
    """Read the writable user layer without merging project or managed data."""
    target = settings_file if settings_file is not None else SETTINGS_FILE
    with file_mutation_locks([target]):
        if not target.exists():
            return {}
        with open(target, "r", encoding="utf-8") as f:
            value = json.load(f)
        if not isinstance(value, dict):
            raise SettingsError(f"{target} must contain a JSON object")
        return value


_CONFIG_CWD_UNSET = object()


def load_config_layer_stack(
    *,
    session_flags: Mapping[str, Any] | None = None,
    cwd: Path | None | object = _CONFIG_CWD_UNSET,
    requirements_path: Path | None = None,
    managed_settings_dir: Path | None = None,
    managed_settings_result: Any | None = None,
    remote_managed_settings: Mapping[str, Any] | None = None,
) -> "ConfigLayerStack":
    """Load config; omitted cwd follows the active workspace, None is projectless."""
    from backend.config_layers import ConfigLayer, ConfigLayerSource, load_config_layers_state
    from backend.config_requirements import RequirementSource, RequirementsLayerEntry
    from backend.managed_settings import (
        load_minicode_managed_settings,
        normalize_minicode_policy_requirements,
    )
    from backend.workspace.state import get_explicit_active_workspace_root

    workspace_root = (
        get_explicit_active_workspace_root()
        if cwd is _CONFIG_CWD_UNSET else cwd
    )
    requirements_override = str(os.environ.get("MINICODE_REQUIREMENTS_FILE") or "").strip()
    managed_dir_override = str(
        os.environ.get("MINICODE_MANAGED_SETTINGS_DIR") or ""
    ).strip()
    managed = managed_settings_result or load_minicode_managed_settings(
        managed_settings_dir
        or (Path(managed_dir_override) if managed_dir_override else None),
        remote_settings=remote_managed_settings,
    )
    policy_layers: list[ConfigLayer] = []
    managed_requirement_layers: list[RequirementsLayerEntry] = []
    if managed.configured:
        source_id = managed.source_kind or "minicode-policy"
        policy_layers.append(
            ConfigLayer(
                ConfigLayerSource(
                    "policy",
                    file=managed.source_location,
                    source_id=source_id,
                    name="MiniCode managed settings",
                ),
                managed.settings,
            )
        )
        normalized_requirements = normalize_minicode_policy_requirements(managed.settings)
        if normalized_requirements:
            managed_requirement_layers.append(
                RequirementsLayerEntry(
                    RequirementSource(
                        "enterprise_managed",
                        location=managed.source_location,
                        name="MiniCode managed settings",
                        source_id=source_id,
                    ),
                    normalized_requirements,
                    (
                        Path(managed.source_location.split(";", 1)[0]).parent
                        if managed.source_kind == "managed_files"
                        and managed.source_location
                        else None
                    ),
                )
            )
    return load_config_layers_state(
        state_root=STATE_ROOT,
        user_config_file=SETTINGS_FILE,
        cwd=workspace_root,
        session_flags=session_flags,
        requirements_path=(
            requirements_path
            or (Path(requirements_override) if requirements_override else None)
        ),
        policy_config_layers=policy_layers,
        enterprise_requirements_layers=managed_requirement_layers,
        startup_warnings=managed.validation_errors,
        managed_policy_errors=managed.validation_errors,
    )


def _load_effective_settings_json(
    *,
    session_flags: Mapping[str, Any] | None = None,
    cwd: Path | None | object = _CONFIG_CWD_UNSET,
) -> dict[str, Any]:
    stack = load_config_layer_stack(session_flags=session_flags, cwd=cwd)
    merged = stack.effective_config()
    layer_provider = stack.resolve_configured_provider()
    if layer_provider:
        raw_llm = merged.get("llm") if isinstance(merged.get("llm"), Mapping) else {}
        if str(raw_llm.get("provider") or "").strip() != layer_provider:
            llm_copy = dict(raw_llm)
            llm_copy["provider"] = layer_provider
            merged["llm"] = llm_copy
    return merged



def validate_provider_base_url(
    base_url: str,
    *,
    field_name: str = "Base URL",
    required: bool = False,
    mode: Literal["create", "edit"] = "edit",
) -> str:
    """Validate an HTTP(S) provider endpoint before saving or fetching models."""
    raw = str(base_url or "").strip()
    if not raw:
        if required:
            raise SettingsError(f"{field_name} is required.")
        return ""
    if any(ch.isspace() or ord(ch) < 32 for ch in raw):
        raise SettingsError(f"{field_name} must be a valid http:// or https:// URL with a host.")
    try:
        parts = urlsplit(raw)
        scheme = parts.scheme.lower()
        netloc = parts.netloc
        hostname = parts.hostname
        username = parts.username
        password = parts.password
    except ValueError as exc:
        raise SettingsError(f"{field_name} must be a valid http:// or https:// URL with a host.") from exc
    if scheme not in {"http", "https"} or not hostname or not netloc:
        raise SettingsError(f"{field_name} must be a valid http:// or https:// URL with a host.")
    if username is not None or password is not None or "@" in netloc:
        raise SettingsError(f"{field_name} must not contain embedded credentials (username or password).")
    if netloc.startswith("["):
        try:
            addr = ipaddress.ip_address(hostname.split("%", 1)[0])
        except ValueError as exc:
            raise SettingsError(f"{field_name} must be a valid http:// or https:// URL with a host.") from exc
        if addr.version != 6:
            raise SettingsError(f"{field_name} must be a valid http:// or https:// URL with a host.")
    try:
        _ = parts.port
    except ValueError as exc:
        raise SettingsError(f"{field_name} has an invalid port.") from exc
    before_fragment = raw.split("#", 1)[0]
    if mode == "create" and "?" in before_fragment:
        raise SettingsError(f"{field_name} must not contain query parameters (?) when creating a provider.")
    if parts.fragment or (mode == "create" and "#" in raw):
        raise SettingsError(f"{field_name} must not contain a URL fragment (#).")
    return raw


def _normalize_openai_base_url(base_url: str) -> str:
    """Normalize OpenAI-compatible gateway URLs to include a version path."""
    if not base_url:
        return base_url

    try:
        parts = urlsplit(base_url)
    except ValueError:
        return base_url
    path = parts.path.rstrip("/")
    if path:
        return urlunsplit((parts.scheme, parts.netloc, path, parts.query, parts.fragment))

    return urlunsplit((parts.scheme, parts.netloc, "/v1", parts.query, parts.fragment))


def _serialize_profile_payload(
    section: Mapping[str, Any],
    *,
    include_api_keys: bool,
) -> dict[str, Any]:
    """将单个独立服务卡或自定义段序列化为前端设置接口契约结构。"""
    from backend.llm.oss_providers import redact_sensitive_headers

    return {
        "profile_id": str(section.get("profile_id") or ""),
        "provider": str(section.get("provider") or "custom"),
        "aws": dict(section["aws"]) if section.get("aws") is not None else None,
        "display_name": str(section.get("display_name") or ""),
        "has_api_key": bool(section.get("api_key")),
        "api_key": str(section.get("api_key") or "") if include_api_keys else "",
        "headers": (
            dict(section.get("default_headers") or ())
            if include_api_keys
            else redact_sensitive_headers(section.get("default_headers") or ())
        ),
        "auth_header": bool(section.get("auth_header", False)),
        "base_url": str(section.get("base_url") or ""),
        "model": str(section.get("model") or ""),
        "small_fast_model": str(section.get("small_fast_model") or ""),
        "available_models": list(section.get("available_models") or ()),
        "models_source": str(section.get("models_source") or ""),
        "model_metadata": dict(section.get("model_metadata") or {}),
        "model_labels": dict(section.get("model_labels") or {}),
        "reasoning_effort": str(section.get("reasoning_effort") or ""),
        "configured_reasoning_effort": str(section.get("configured_reasoning_effort") or ""),
        "effective_reasoning_effort": str(section.get("effective_reasoning_effort") or ""),
        "reasoning_effort_supported": bool(section.get("reasoning_effort_supported", False)),
        "responses_reasoning_summary": str(section.get("responses_reasoning_summary") or "off"),
        "max_tokens": int(section.get("max_tokens") or 0),
        "thinking_budget": int(section.get("thinking_budget") or 0),
        "wire_api": str(section.get("wire_api") or "chat"),
        "proxy_mode": str(section.get("proxy_mode") or "inherit"),
        "prompt_cache_retention": str(section.get("prompt_cache_retention") or ""),
        "reasoning_effort_levels": list(section.get("reasoning_effort_levels") or ()),
        "context_window": int(section.get("context_window") or 0),
        "context_window_source": str(section.get("context_window_source") or ""),
        "context_window_verified": bool(section.get("context_window_verified", False)),
        "max_context_window": int(section.get("max_context_window") or 0),
        "max_context_window_source": str(section.get("max_context_window_source") or ""),
        "max_context_window_verified": bool(section.get("max_context_window_verified", False)),
        "max_output_tokens": int(section.get("max_output_tokens") or 0),
        "max_output_tokens_source": str(section.get("max_output_tokens_source") or ""),
        "max_output_tokens_verified": bool(section.get("max_output_tokens_verified", False)),
        "default_reasoning_effort": str(section.get("default_reasoning_effort") or ""),
        "default_reasoning_summary": str(section.get("default_reasoning_summary") or ""),
        "image_mode": str(section.get("image_mode") or "inherit"),
        "has_image_api_key": bool(section.get("has_image_api_key", False)),
        "image_api_key": str(section.get("image_api_key") or "") if include_api_keys else "",
        "image_base_url": str(section.get("image_base_url") or ""),
        "image_model": str(section.get("image_model") or ""),
        "image_size": str(section.get("image_size") or "1024x1024"),
        "image_quality": str(section.get("image_quality") or ""),
    }


def _replacement_profile_ids(
    active_id: str,
    active_provider: str,
    profiles: Mapping[str, Mapping[str, Any]],
    llm_data: Mapping[str, Any],
    *,
    from_disk: bool,
) -> list[str]:
    """Offer only alternatives backed by the same registry as _history_replacement."""

    def registry(llm: Mapping[str, Any]) -> dict[str, dict[str, Any]]:
        entries = llm.get("provider_profiles")
        if not isinstance(entries, dict):
            return {}
        return {
            str(pid).strip().lower(): entry for pid, entry in entries.items()
            if isinstance(entry, dict) and is_valid_provider_profile_id(pid)
        }

    saved = registry(llm_data)
    if active_id not in saved or len(saved) < 2:
        return []
    if from_disk:
        # The effective layer includes TOML, project and managed settings. A
        # write receipt already supplies the exact JSON snapshot being committed.
        writable = _load_settings_json()
        stored = registry(_get_llm_section(writable))
        if (active_id not in stored or get_active_provider_id(writable) != active_id
                or get_llm_provider(writable) != active_provider):
            return []
        saved = {pid: entry for pid, entry in stored.items() if saved.get(pid) == entry}

    supported = {"custom", "openai", "anthropic"}
    target = saved.get(active_id)
    if target is None or not _has_meaningful_provider_config(target):
        return []
    target_provider = str(target.get("provider") or "custom").strip().lower()
    if target_provider not in supported or target_provider != active_provider:
        return []

    eligible: list[str] = []
    for pid, entry in saved.items():
        if pid == active_id or pid not in profiles:
            continue
        section = profiles[pid]
        provider = str(entry.get("provider") or "custom").strip().lower()
        if provider not in supported or section["provider"] != provider:
            continue
        if section["auth_header"] and not section["has_api_key"]:
            continue
        # A display model can fall back to available_models, and Anthropic's
        # displayed transport is normalized even for an incompatible stored one.
        model = entry.get("model")
        if not isinstance(model, str) or not model.strip() or model.strip().startswith("__draft_model_"):
            continue
        try:
            validate_provider_base_url(
                str(entry.get("base_url") or ""), required=provider == "custom" and entry.get("aws") is None,
            )
            wire = str(entry.get("wire_api") or "")
            if provider == "anthropic" and _normalize_wire_api(wire, "anthropic") != "anthropic":
                continue
        except SettingsError:
            continue
        eligible.append(pid)
    return eligible


def get_llm_settings_payload(
    settings_data: dict[str, Any] | None = None,
    *,
    include_api_keys: bool = False,
) -> dict[str, Any]:
    keys: dict[str, str] = {}
    token = _public_settings_keys.set(None if include_api_keys else keys)
    try:
        payload = _build_llm_settings_payload(settings_data, include_api_keys=include_api_keys)
        if not include_api_keys:
            # Keep host-side authentication configuration out of both views
            # of a Bedrock profile, including its credential reference.
            for section in (*payload["provider_profiles"].values(), *payload["provider_history"]):
                aws = section.get("aws")
                if isinstance(aws, Mapping):
                    section["aws"] = {
                        key: aws[key] for key in ("endpoint", "region", "profile")
                        if isinstance(aws.get(key), str)
                    }
        return payload
    finally:
        keys.clear()
        _public_settings_keys.reset(token)


def _build_llm_settings_payload(
    settings_data: dict[str, Any] | None,
    *,
    include_api_keys: bool,
) -> dict[str, Any]:
    from_disk = settings_data is None
    if settings_data is None:
        settings_data = _load_effective_settings_json()
    llm_data = _get_llm_section(settings_data)
    openai = get_openai_settings(settings_data)
    anthropic = get_anthropic_settings(settings_data)
    custom = get_custom_settings(settings_data)
    provider = get_llm_provider(settings_data)
    profiles = get_provider_profiles(settings_data, resolve_credentials=True)
    active_provider_id = get_active_provider_id(settings_data)
    active_custom_id = str(llm_data.get("active_custom_provider_id") or "").strip().lower()
    if "active_custom_provider_id" not in llm_data:
        raw_custom = llm_data.get("custom")
        if isinstance(raw_custom, Mapping) and _has_meaningful_provider_config(raw_custom):
            active_custom_id = _matching_profile_id_by_endpoint(
                profiles,
                base_provider="custom",
                base_url=str(raw_custom.get("base_url") or "").strip(),
                model=str(raw_custom.get("model") or "").strip(),
            )
    elif active_custom_id not in profiles:
        active_custom_id = ""
    active_by_provider = {
        "anthropic": anthropic["model"],
        "custom": custom["model"],
        "openai": openai["model"],
    }
    from backend.llm.gcp import provider_config, GCP_MODELS, configured, vertex_base_url
    from backend.llm.oss_providers import (
        get_configured_model_provider_settings,
        redact_sensitive_headers,
    )

    gcp = provider_config(settings_data)
    active_by_provider["gcp"] = gcp.get("model", settings_data.get("model", ""))
    try:
        gcp_base_url = vertex_base_url(gcp) if configured(gcp) else ""
    except ValueError:
        gcp_base_url = str(gcp.get("base_url") or "").strip()
    ollama_section = get_configured_model_provider_settings(
        "ollama",
        settings_data,
        resolve_credentials=include_api_keys,
        check_stored_credentials=True,
    ) or {}
    lmstudio_section = get_configured_model_provider_settings(
        "lmstudio",
        settings_data,
        resolve_credentials=include_api_keys,
        check_stored_credentials=True,
    ) or {}
    active_by_provider["ollama"] = str(ollama_section.get("model") or "")
    active_by_provider["lmstudio"] = str(lmstudio_section.get("model") or "")
    if provider not in active_by_provider and active_provider_id not in profiles:
        mp_active = get_configured_model_provider_settings(provider, settings_data, resolve_credentials=False)
        if mp_active is not None:
            active_by_provider[provider] = str(mp_active.get("model") or "")

    return {
        "provider": provider,
        "active_provider_id": active_provider_id,
        "active_custom_provider_id": active_custom_id,
        "providers": ["openai", "anthropic", "custom", "gcp", "ollama", "lmstudio"],
        "gcp": {
            "display_name": str(gcp.get("display_name") or "Google Cloud Vertex AI"),
            "project_id": str(gcp.get("project_id") or ""),
            "location": str(gcp.get("location") or ""),
            "model": active_by_provider["gcp"],
            "available_models": list(gcp.get("available_models") or GCP_MODELS),
            "base_url": gcp_base_url,
            "wire_api": "responses",
            "models_source": str(gcp.get("models_source") or "bundled"),
            "has_api_key": configured(gcp),
            "auth_mode": str(gcp.get("auth_mode") or "adc"),
            "credentials_path": str(gcp.get("credentials_path") or ""),
            "reasoning_effort": str(gcp.get("reasoning_effort") or ""),
            "proxy_mode": str(gcp.get("proxy_mode") or "inherit"),
            "image_mode": "disabled",
        },
        "ollama": {
            "display_name": str(ollama_section.get("display_name") or "Ollama"),
            "model": active_by_provider["ollama"],
            "available_models": list(ollama_section.get("available_models") or []),
            "base_url": str(ollama_section.get("base_url") or ""),
            "wire_api": str(ollama_section.get("wire_api") or "responses"),
            "models_source": str(ollama_section.get("models_source") or "local"),
            "has_api_key": bool(ollama_section.get("has_api_key") or ollama_section.get("api_key")),
            "api_key": str(ollama_section.get("api_key") or "") if include_api_keys else "",
            "headers": (
                dict(ollama_section.get("default_headers") or ())
                if include_api_keys
                else redact_sensitive_headers(ollama_section.get("default_headers") or ())
            ),
            "proxy_mode": str(ollama_section.get("proxy_mode") or "inherit"),
            "reasoning_effort": str(ollama_section.get("reasoning_effort") or ""),
            "image_mode": "disabled",
        },
        "lmstudio": {
            "display_name": str(lmstudio_section.get("display_name") or "LM Studio"),
            "model": active_by_provider["lmstudio"],
            "available_models": list(lmstudio_section.get("available_models") or []),
            "base_url": str(lmstudio_section.get("base_url") or ""),
            "wire_api": str(lmstudio_section.get("wire_api") or "responses"),
            "models_source": str(lmstudio_section.get("models_source") or "local"),
            "has_api_key": bool(lmstudio_section.get("has_api_key") or lmstudio_section.get("api_key")),
            "api_key": str(lmstudio_section.get("api_key") or "") if include_api_keys else "",
            "headers": (
                dict(lmstudio_section.get("default_headers") or ())
                if include_api_keys
                else redact_sensitive_headers(lmstudio_section.get("default_headers") or ())
            ),
            "proxy_mode": str(lmstudio_section.get("proxy_mode") or "inherit"),
            "reasoning_effort": str(lmstudio_section.get("reasoning_effort") or ""),
            "image_mode": "disabled",
        },
        "openai": {
            "display_name": openai["display_name"],
            "has_api_key": bool(openai["api_key"]),
            "api_key": openai["api_key"] if include_api_keys else "",
            "headers": (
                dict(openai["default_headers"])
                if include_api_keys
                else redact_sensitive_headers(openai["default_headers"])
            ),
            "auth_header": openai["auth_header"],
            "base_url": openai["base_url"],
            "model": openai["model"],
            "small_fast_model": openai["small_fast_model"],
            "available_models": openai["available_models"],
            "models_source": openai.get("models_source", ""),
            "model_metadata": openai.get("model_metadata", {}),
            "model_labels": openai.get("model_labels", {}),
            "reasoning_effort": openai["reasoning_effort"],
            "configured_reasoning_effort": openai["configured_reasoning_effort"],
            "effective_reasoning_effort": openai["effective_reasoning_effort"],
            "reasoning_effort_supported": openai["reasoning_effort_supported"],
            "responses_reasoning_summary": openai["responses_reasoning_summary"],
            "max_tokens": openai["max_tokens"],
            "wire_api": openai["wire_api"],
            "proxy_mode": openai["proxy_mode"],
            "prompt_cache_retention": openai["prompt_cache_retention"],
            "reasoning_effort_levels": openai["reasoning_effort_levels"],
            "context_window": openai["context_window"],
            "context_window_source": openai["context_window_source"],
            "context_window_verified": openai["context_window_verified"],
            "max_context_window": openai["max_context_window"],
            "max_context_window_source": openai["max_context_window_source"],
            "max_context_window_verified": openai["max_context_window_verified"],
            "max_output_tokens": openai["max_output_tokens"],
            "max_output_tokens_source": openai["max_output_tokens_source"],
            "max_output_tokens_verified": openai["max_output_tokens_verified"],
            "default_reasoning_effort": openai["default_reasoning_effort"],
            "default_reasoning_summary": openai["default_reasoning_summary"],
            "image_mode": openai["image_mode"],
            "has_image_api_key": bool(openai["has_image_api_key"]),
            "image_api_key": openai.get("image_api_key", "") if include_api_keys else "",
            "image_base_url": openai["image_base_url"],
            "image_model": openai["image_model"],
            "image_size": openai["image_size"],
            "image_quality": openai["image_quality"],
        },
        "anthropic": {
            "display_name": anthropic["display_name"],
            "has_api_key": bool(anthropic["api_key"]),
            "api_key": anthropic["api_key"] if include_api_keys else "",
            "headers": (
                dict(anthropic["default_headers"])
                if include_api_keys
                else redact_sensitive_headers(anthropic["default_headers"])
            ),
            "auth_header": anthropic["auth_header"],
            "base_url": anthropic["base_url"],
            "model": anthropic["model"],
            "small_fast_model": anthropic["small_fast_model"],
            "available_models": anthropic["available_models"],
            "models_source": anthropic.get("models_source", ""),
            "model_metadata": anthropic.get("model_metadata", {}),
            "model_labels": anthropic.get("model_labels", {}),
            "max_tokens": anthropic["max_tokens"],
            "thinking_budget": anthropic["thinking_budget"],
            "proxy_mode": anthropic["proxy_mode"],
            "configured_reasoning_effort": "",
            "effective_reasoning_effort": "",
            "reasoning_effort_supported": False,
            "context_window": anthropic["context_window"],
            "context_window_source": anthropic["context_window_source"],
            "context_window_verified": anthropic["context_window_verified"],
            "max_context_window": anthropic["max_context_window"],
            "max_context_window_source": anthropic["max_context_window_source"],
            "max_context_window_verified": anthropic["max_context_window_verified"],
            "max_output_tokens": anthropic["max_output_tokens"],
            "max_output_tokens_source": anthropic["max_output_tokens_source"],
            "max_output_tokens_verified": anthropic["max_output_tokens_verified"],
            "default_reasoning_effort": anthropic["default_reasoning_effort"],
            "default_reasoning_summary": anthropic["default_reasoning_summary"],
            "image_mode": anthropic["image_mode"],
            "has_image_api_key": bool(anthropic["has_image_api_key"]),
            "image_api_key": anthropic.get("image_api_key", "") if include_api_keys else "",
            "image_base_url": anthropic["image_base_url"],
            "image_model": anthropic["image_model"],
            "image_size": anthropic["image_size"],
            "image_quality": anthropic["image_quality"],
        },
        "custom": {
            "display_name": custom["display_name"],
            "has_api_key": bool(custom["api_key"]),
            "api_key": custom["api_key"] if include_api_keys else "",
            "headers": (
                dict(custom["default_headers"])
                if include_api_keys
                else redact_sensitive_headers(custom["default_headers"])
            ),
            "auth_header": custom["auth_header"],
            "base_url": custom["base_url"],
            "model": custom["model"],
            "small_fast_model": custom["small_fast_model"],
            "available_models": custom["available_models"],
            "models_source": custom.get("models_source", ""),
            "model_metadata": custom.get("model_metadata", {}),
            "model_labels": custom.get("model_labels", {}),
            "reasoning_effort": custom["reasoning_effort"],
            "configured_reasoning_effort": custom["configured_reasoning_effort"],
            "effective_reasoning_effort": custom["effective_reasoning_effort"],
            "reasoning_effort_supported": custom["reasoning_effort_supported"],
            "responses_reasoning_summary": custom["responses_reasoning_summary"],
            "max_tokens": custom["max_tokens"],
            "thinking_budget": custom["thinking_budget"],
            "wire_api": custom["wire_api"],
            "proxy_mode": custom["proxy_mode"],
            "prompt_cache_retention": custom["prompt_cache_retention"],
            "reasoning_effort_levels": custom["reasoning_effort_levels"],
            "context_window": custom["context_window"],
            "context_window_source": custom["context_window_source"],
            "context_window_verified": custom["context_window_verified"],
            "max_context_window": custom["max_context_window"],
            "max_context_window_source": custom["max_context_window_source"],
            "max_context_window_verified": custom["max_context_window_verified"],
            "max_output_tokens": custom["max_output_tokens"],
            "max_output_tokens_source": custom["max_output_tokens_source"],
            "max_output_tokens_verified": custom["max_output_tokens_verified"],
            "default_reasoning_effort": custom["default_reasoning_effort"],
            "default_reasoning_summary": custom["default_reasoning_summary"],
            "image_mode": custom["image_mode"],
            "has_image_api_key": bool(custom["has_image_api_key"]),
            "image_api_key": custom.get("image_api_key", "") if include_api_keys else "",
            "image_base_url": custom["image_base_url"],
            "image_model": custom["image_model"],
            "image_size": custom["image_size"],
            "image_quality": custom["image_quality"],
        },
        "provider_profiles": {
            pid: _serialize_profile_payload(section, include_api_keys=include_api_keys)
            for pid, section in profiles.items()
        },
        "replacement_profile_ids": _replacement_profile_ids(
            active_provider_id, provider, profiles, llm_data, from_disk=from_disk,
        ),
        "provider_history": _llm_history(settings_data, include_api_keys=include_api_keys),
        "active_model": (
            str(profiles[active_provider_id].get("model") or "")
            if active_provider_id in profiles
            else active_by_provider.get(provider, openai["model"])
        ),
    }


def _apply_model_provider_overrides(
    llm: LLMSettings,
    provider_id: str,
    settings_data: Mapping[str, Any] | None,
    *,
    resolve_credentials: bool = True,
    cwd: Path | None = None,
) -> LLMSettings:
    """Apply Codex `[model_providers.<id>]` transport/auth/capability overrides onto `LLMSettings`."""
    from dataclasses import replace as _dc_replace
    from backend.llm.oss_providers import (
        extract_model_provider_overrides,
        resolve_provider_headers,
        validate_required_env_key,
    )

    if provider_id == "openai":
        llm = _dc_replace(llm, provider_name="OpenAI")
    overrides = extract_model_provider_overrides(provider_id, settings_data, cwd=cwd)
    if not overrides:
        return llm
    updates: dict[str, Any] = {}
    if "name" in overrides:
        updates["provider_name"] = overrides["name"]
    if "base_url" in overrides:
        updates["base_url"] = overrides["base_url"]
    if "wire_api" in overrides:
        updates["wire_api"] = overrides["wire_api"]
    if "command_auth" in overrides:
        if provider_id.strip().lower() == "gcp" and isinstance(llm.command_auth, Mapping):
            # gcp_command_config already incorporates model_providers.gcp.auth and credential_file.
            pass
        else:
            updates["command_auth"] = overrides["command_auth"]
    if "aws" in overrides:
        updates["aws"] = overrides["aws"]
    if "gateway_oauth" in overrides:
        updates["gateway_oauth"] = overrides["gateway_oauth"]
    if "env_key" in overrides:
        updates["env_key"] = overrides["env_key"]
    if "env_key_instructions" in overrides:
        updates["env_key_instructions"] = overrides["env_key_instructions"]
    if resolve_credentials:
        effective_command_auth = updates.get("command_auth", llm.command_auth)
        effective_aws = updates.get("aws", llm.aws)
        if "env_key" in overrides:
            resolved_key = os.environ.get(overrides["env_key"], "")
            validate_required_env_key(
                provider_id,
                env_key=overrides["env_key"],
                env_key_instructions=overrides.get("env_key_instructions"),
                api_key=resolved_key,
                command_auth=effective_command_auth,
                aws=effective_aws,
                env_key_present=True,
            )
            updates["api_key"] = resolved_key
        elif "experimental_bearer_token" in overrides:
            updates["api_key"] = overrides["experimental_bearer_token"]
    if "http_headers" in overrides or "env_http_headers" in overrides:
        updates["default_headers"] = resolve_provider_headers(
            overrides.get("http_headers"),
            overrides.get("env_http_headers"),
            base_headers=tuple(llm.default_headers),
            resolve_env_headers=resolve_credentials,
        )
    if "env_http_headers" in overrides:
        updates["env_http_headers"] = tuple(overrides["env_http_headers"])
    if "query_params" in overrides:
        updates["query_params"] = tuple(overrides["query_params"])
    for key in (
        "request_max_retries",
        "stream_max_retries",
        "stream_idle_timeout_ms",
        "websocket_connect_timeout_ms",
        "supports_standalone_web_search",
    ):
        if key in overrides:
            updates[key] = overrides[key]
    if "supports_websockets" in overrides:
        updates["responses_websocket"] = bool(overrides["supports_websockets"])
    if "external_web_access" in overrides:
        updates["supports_hosted_web_search"] = bool(overrides["external_web_access"])
    elif overrides.get("supports_standalone_web_search") and llm.supports_hosted_web_search is None:
        updates["supports_hosted_web_search"] = True
    return _dc_replace(llm, **updates) if updates else llm


def _build_llm_settings_from_section(
    section: Mapping[str, Any],
    *,
    provider_label: str,
    settings_data: dict[str, Any],
    resolve_credentials: bool,
) -> LLMSettings:
    """将已归一化的 provider 段或独立档案构造为运行时 LLMSettings。"""
    model_id = str(section.get("model") or "").strip()
    model_metadata = get_provider_model_metadata(section, model_id)
    from backend.llm.capabilities import is_gpt_image_model

    base_provider = str(section.get("provider") or provider_label).strip().lower()
    raw_wire_api = "anthropic" if base_provider == "anthropic" else str(section.get("wire_api") or "chat").strip().lower()
    image_config = (
        get_image_generation_settings(provider_label, settings_data, resolve_credentials=resolve_credentials)
        if base_provider != "anthropic" and is_gpt_image_model(model_id)
        else None
    )
    if resolve_credentials and section.get("auth_header") and not section.get("api_key"):
        raise SettingsError(
            f"auth_header=true requires an API key for the selected provider '{provider_label}'"
        )
    if image_config is not None and not image_config["enabled"]:
        raise SettingsError(str(image_config["reason"]))
    supports_websockets = (
        bool(section["responses_websocket"])
        if "responses_websocket" in section and section.get("responses_websocket") is not None
        else (
            bool(section["supports_websockets"])
            if "supports_websockets" in section and section.get("supports_websockets") is not None
            else model_metadata["responses_websocket"]
        )
    )
    supports_hosted_web_search = (
        section.get("supports_hosted_web_search")
        if section.get("supports_hosted_web_search") is not None
        else model_metadata["supports_hosted_web_search"]
    )
    result = LLMSettings(
        api_key=str(image_config["api_key"] if image_config else section["api_key"]),
        aws=section.get("aws"),
        command_auth=section.get("command_auth"),
        provider=provider_label,
        provider_name=section.get("provider_name"),
        base_url=str(image_config["base_url"] if image_config else section["base_url"]),
        model=model_id,
        small_fast_model=str(section.get("small_fast_model") or ""),
        reasoning_effort=str(section.get("reasoning_effort") or ""),
        responses_reasoning_summary=str(section.get("responses_reasoning_summary") or "off"),
        max_tokens=section.get("max_tokens", 0),
        thinking_budget=int(section.get("thinking_budget") or 0),
        wire_api="chat" if image_config else raw_wire_api,
        proxy_mode=str(section.get("proxy_mode") or "inherit"),
        prompt_cache_retention=str(section.get("prompt_cache_retention") or ""),
        reasoning_effort_levels=tuple(section.get("reasoning_effort_levels") or ()),
        context_window=section["context_window"],
        context_window_source=section["context_window_source"],
        context_window_verified=section["context_window_verified"],
        max_context_window=section["max_context_window"],
        max_context_window_source=section["max_context_window_source"],
        max_context_window_verified=section["max_context_window_verified"],
        max_output_tokens=section["max_output_tokens"],
        max_output_tokens_source=section["max_output_tokens_source"],
        max_output_tokens_verified=section["max_output_tokens_verified"],
        default_reasoning_effort=section["default_reasoning_effort"],
        default_reasoning_summary=section["default_reasoning_summary"],
        supports_custom_tools=model_metadata["supports_custom_tools"],
        supports_experimental_context=model_metadata["supports_experimental_context"],
        model_messages=model_metadata["model_messages"],
        truncation_policy=model_metadata["truncation_policy"],
        supports_image_detail_original=model_metadata["supports_image_detail_original"],
        supports_search_tool=model_metadata["supports_search_tool"],
        supports_hosted_web_search=supports_hosted_web_search,
        responses_websocket=supports_websockets,
        native_compaction=model_metadata["native_compaction"],
        comp_hash=model_metadata["comp_hash"],
        model_instructions=model_metadata["model_instructions"],
        parallel_tool_calls=model_metadata["parallel_tool_calls"],
        input_modalities=model_metadata["input_modalities"],
        tool_mode=model_metadata["tool_mode"],
        default_headers=tuple(section["default_headers"]),
        auth_header=bool(section["auth_header"]),
        image_model=str(image_config["model"] if image_config else ""),
        image_size=str(image_config["size"] if image_config else section["image_size"]),
        image_quality=str(image_config["quality"] if image_config else section["image_quality"]),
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
    return _apply_model_provider_overrides(
        result,
        provider_label,
        settings_data,
        resolve_credentials=resolve_credentials,
    )


def load_llm_settings(settings_data: dict[str, Any] | None = None, *, resolve_credentials: bool = True, cwd: Path | None = None) -> LLMSettings:
    """从环境变量与 settings.json 加载 LLM 配置。"""
    if settings_data is None:
        settings_data = _load_effective_settings_json()
    from backend.llm.oss_providers import configured_model_providers_map
    configured_model_providers_map(settings_data)
    if not is_custom_model_catalog_scoped():
        base_dir = cwd.expanduser().resolve() if isinstance(cwd, Path) else STATE_ROOT.resolve()
        try:
            _, scoped_entries = resolve_custom_model_catalog_from_settings(settings_data, base_dir=base_dir)
        except ValueError as exc:
            raise SettingsError(str(exc)) from exc
        with scoped_custom_model_catalog(scoped_entries):
            return load_llm_settings(settings_data, resolve_credentials=resolve_credentials, cwd=cwd)
    configured_raw = _configured_provider_raw(settings_data)
    configured_lower = configured_raw.lower()
    if configured_lower and configured_lower not in BUILTIN_PROVIDERS:
        profile = get_provider_profile_settings(
            configured_lower,
            settings_data,
            resolve_credentials=resolve_credentials,
        )
        if profile is not None:
            return _build_llm_settings_from_section(
                profile,
                provider_label=profile["profile_id"],
                settings_data=settings_data,
                resolve_credentials=resolve_credentials,
            )
    active_provider = get_llm_provider(settings_data)

    if active_provider == "gcp":
        from backend.llm.gcp import llm_settings
        return _apply_model_provider_overrides(
            llm_settings(settings_data, cwd=cwd if cwd is not None else STATE_ROOT),
            "gcp",
            settings_data,
            resolve_credentials=resolve_credentials,
            cwd=cwd,
        )

    if active_provider in {"ollama", "lmstudio"} or active_provider.lower() not in BUILTIN_PROVIDERS:
        from backend.llm.oss_providers import (
            get_configured_model_provider_settings,
            validate_required_env_key,
        )

        mp_section = get_configured_model_provider_settings(
            active_provider,
            settings_data,
            resolve_credentials=resolve_credentials,
            cwd=cwd,
        )
        if mp_section is not None:
            if resolve_credentials:
                validate_required_env_key(
                    mp_section["provider_id"],
                    env_key=str(mp_section.get("env_key") or ""),
                    env_key_instructions=str(mp_section.get("env_key_instructions") or ""),
                    api_key=str(mp_section.get("api_key") or ""),
                    command_auth=mp_section.get("command_auth"),
                    aws=mp_section.get("aws"),
                )
            return _build_llm_settings_from_section(
                mp_section,
                provider_label=mp_section["provider_id"],
                settings_data=settings_data,
                resolve_credentials=resolve_credentials,
            )

    if active_provider == "anthropic":
        anthropic = get_anthropic_settings(settings_data, resolve_credentials=resolve_credentials)
        model_metadata = get_provider_model_metadata(anthropic, anthropic["model"])
        if resolve_credentials and anthropic["auth_header"] and not anthropic["api_key"]:
            raise SettingsError(
                "auth_header=true requires an API key for the selected Anthropic provider"
            )
        return _apply_model_provider_overrides(LLMSettings(
            api_key=anthropic["api_key"],
            aws=anthropic["aws"],
            provider="anthropic",
            base_url=anthropic["base_url"],
            model=anthropic["model"],
            small_fast_model=anthropic["small_fast_model"],
            reasoning_effort="",
            responses_reasoning_summary="",
            max_tokens=anthropic["max_tokens"],
            thinking_budget=anthropic["thinking_budget"],
            wire_api="anthropic",
            proxy_mode=anthropic["proxy_mode"],
            prompt_cache_retention="",
            reasoning_effort_levels=(),
            context_window=anthropic["context_window"],
            context_window_source=anthropic["context_window_source"],
            context_window_verified=anthropic["context_window_verified"],
            max_context_window=anthropic["max_context_window"],
            max_context_window_source=anthropic["max_context_window_source"],
            max_context_window_verified=anthropic["max_context_window_verified"],
            max_output_tokens=anthropic["max_output_tokens"],
            max_output_tokens_source=anthropic["max_output_tokens_source"],
            max_output_tokens_verified=anthropic["max_output_tokens_verified"],
            default_reasoning_effort=anthropic["default_reasoning_effort"],
            default_reasoning_summary=anthropic["default_reasoning_summary"],
            supports_custom_tools=model_metadata["supports_custom_tools"],
            supports_experimental_context=model_metadata["supports_experimental_context"],
            model_messages=model_metadata["model_messages"],
            truncation_policy=model_metadata["truncation_policy"],
            supports_image_detail_original=model_metadata["supports_image_detail_original"],
            supports_search_tool=model_metadata["supports_search_tool"],
            supports_hosted_web_search=model_metadata["supports_hosted_web_search"],
            responses_websocket=model_metadata["responses_websocket"],
            native_compaction=model_metadata["native_compaction"],
            comp_hash=model_metadata["comp_hash"],
            model_instructions=model_metadata["model_instructions"],
            parallel_tool_calls=model_metadata["parallel_tool_calls"],
            input_modalities=model_metadata["input_modalities"],
            tool_mode=model_metadata["tool_mode"],
            default_headers=tuple(anthropic["default_headers"]),
            auth_header=bool(anthropic["auth_header"]),
        ), "anthropic", settings_data, resolve_credentials=resolve_credentials, cwd=cwd)

    if active_provider == "custom":
        custom = get_custom_settings(settings_data, resolve_credentials=resolve_credentials)
        model_metadata = get_provider_model_metadata(custom, custom["model"])
        from backend.llm.capabilities import is_gpt_image_model

        image_config = (
            get_image_generation_settings("custom", settings_data, resolve_credentials=resolve_credentials)
            if is_gpt_image_model(str(custom.get("model") or ""))
            else None
        )
        if resolve_credentials and custom["auth_header"] and not custom["api_key"]:
            raise SettingsError(
                "auth_header=true requires an API key for the selected custom provider"
            )
        if image_config is not None and not image_config["enabled"]:
            raise SettingsError(str(image_config["reason"]))
        return _apply_model_provider_overrides(LLMSettings(
            api_key=str(image_config["api_key"] if image_config else custom["api_key"]),
            aws=custom["aws"],
            provider="custom",
            base_url=str(image_config["base_url"] if image_config else custom["base_url"]),
            model=str(custom["model"]),
            small_fast_model=custom["small_fast_model"],
            reasoning_effort=custom["reasoning_effort"],
            responses_reasoning_summary=custom["responses_reasoning_summary"],
            max_tokens=custom["max_tokens"],
            thinking_budget=custom["thinking_budget"],
            wire_api="chat" if image_config else custom["wire_api"],
            proxy_mode=custom["proxy_mode"],
            prompt_cache_retention=custom["prompt_cache_retention"],
            reasoning_effort_levels=tuple(custom.get("reasoning_effort_levels") or ()),
            context_window=custom["context_window"],
            context_window_source=custom["context_window_source"],
            context_window_verified=custom["context_window_verified"],
            max_context_window=custom["max_context_window"],
            max_context_window_source=custom["max_context_window_source"],
            max_context_window_verified=custom["max_context_window_verified"],
            max_output_tokens=custom["max_output_tokens"],
            max_output_tokens_source=custom["max_output_tokens_source"],
            max_output_tokens_verified=custom["max_output_tokens_verified"],
            default_reasoning_effort=custom["default_reasoning_effort"],
            default_reasoning_summary=custom["default_reasoning_summary"],
            supports_custom_tools=model_metadata["supports_custom_tools"],
            supports_experimental_context=model_metadata["supports_experimental_context"],
            model_messages=model_metadata["model_messages"],
            truncation_policy=model_metadata["truncation_policy"],
            supports_image_detail_original=model_metadata["supports_image_detail_original"],
            supports_search_tool=model_metadata["supports_search_tool"],
            supports_hosted_web_search=model_metadata["supports_hosted_web_search"],
            responses_websocket=model_metadata["responses_websocket"],
            native_compaction=model_metadata["native_compaction"],
            comp_hash=model_metadata["comp_hash"],
            model_instructions=model_metadata["model_instructions"],
            parallel_tool_calls=model_metadata["parallel_tool_calls"],
            input_modalities=model_metadata["input_modalities"],
            tool_mode=model_metadata["tool_mode"],
            default_headers=tuple(custom["default_headers"]),
            auth_header=bool(custom["auth_header"]),
            image_model=str(image_config["model"] if image_config else ""),
            image_size=str(image_config["size"] if image_config else custom["image_size"]),
            image_quality=str(image_config["quality"] if image_config else custom["image_quality"]),
        ), "custom", settings_data, resolve_credentials=resolve_credentials, cwd=cwd)

    openai = get_openai_settings(settings_data, resolve_credentials=resolve_credentials)
    model_metadata = get_provider_model_metadata(openai, openai["model"])
    from backend.llm.capabilities import is_gpt_image_model

    image_config = (
        get_image_generation_settings("openai", settings_data, resolve_credentials=resolve_credentials)
        if is_gpt_image_model(str(openai.get("model") or ""))
        else None
    )
    if resolve_credentials and openai["auth_header"] and not openai["api_key"]:
        raise SettingsError(
            "auth_header=true requires an API key for the selected OpenAI provider"
        )
    if image_config is not None and not image_config["enabled"]:
        raise SettingsError(str(image_config["reason"]))
    return _apply_model_provider_overrides(LLMSettings(
        api_key=str(image_config["api_key"] if image_config else openai["api_key"]),
        aws=openai["aws"],
        provider="openai",
        base_url=str(image_config["base_url"] if image_config else openai["base_url"]),
        model=str(openai["model"]),
        small_fast_model=openai["small_fast_model"],
        reasoning_effort=openai["reasoning_effort"],
        responses_reasoning_summary=openai["responses_reasoning_summary"],
        max_tokens=openai["max_tokens"],
        wire_api=openai["wire_api"],
        proxy_mode=openai["proxy_mode"],
        prompt_cache_retention=openai["prompt_cache_retention"],
        reasoning_effort_levels=tuple(openai.get("reasoning_effort_levels") or ()),
        context_window=openai["context_window"],
        context_window_source=openai["context_window_source"],
        context_window_verified=openai["context_window_verified"],
        max_context_window=openai["max_context_window"],
        max_context_window_source=openai["max_context_window_source"],
        max_context_window_verified=openai["max_context_window_verified"],
        max_output_tokens=openai["max_output_tokens"],
        max_output_tokens_source=openai["max_output_tokens_source"],
        max_output_tokens_verified=openai["max_output_tokens_verified"],
        default_reasoning_effort=openai["default_reasoning_effort"],
        default_reasoning_summary=openai["default_reasoning_summary"],
        supports_custom_tools=model_metadata["supports_custom_tools"],
        supports_experimental_context=model_metadata["supports_experimental_context"],
        model_messages=model_metadata["model_messages"],
        truncation_policy=model_metadata["truncation_policy"],
        supports_image_detail_original=model_metadata["supports_image_detail_original"],
        supports_search_tool=model_metadata["supports_search_tool"],
        supports_hosted_web_search=model_metadata["supports_hosted_web_search"],
        responses_websocket=model_metadata["responses_websocket"],
        native_compaction=model_metadata["native_compaction"],
        comp_hash=model_metadata["comp_hash"],
        model_instructions=model_metadata["model_instructions"],
        parallel_tool_calls=model_metadata["parallel_tool_calls"],
        input_modalities=model_metadata["input_modalities"],
        tool_mode=model_metadata["tool_mode"],
        default_headers=tuple(openai["default_headers"]),
        auth_header=bool(openai["auth_header"]),
        image_model=str(image_config["model"] if image_config else ""),
        image_size=str(image_config["size"] if image_config else openai["image_size"]),
        image_quality=str(image_config["quality"] if image_config else openai["image_quality"]),
    ), "openai", settings_data, resolve_credentials=resolve_credentials, cwd=cwd)


