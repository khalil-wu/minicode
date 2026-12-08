"""Built-in local OSS providers (Ollama, LM Studio) and Codex `[model_providers.*]` support.

Mirrors Codex `model-provider-info`, `ollama`, and `lmstudio` crates:
Native Option strings and bearer precedence follow OpenAI Codex commit
37103d7f01e82162472c6fba7b4088d5a1303321, model-provider-info/src/lib.rs,
model-provider/src/auth.rs, and protocol/src/error.rs (Apache-2.0; license:
backend/agent/guardian/resources/LICENSE).

- Built-in local OSS providers `ollama` (default port 11434) and `lmstudio` (default port 1234),
  honoring `CODEX_OSS_PORT` and `CODEX_OSS_BASE_URL` overrides and defaulting to `wire_api="responses"`.
- Full `[model_providers.<id>]` configuration contract (`base_url`, `env_key`,
  `env_key_instructions`, `experimental_bearer_token`, `auth`, `aws`, `wire_api`,
  `capabilities`, `query_params`, `http_headers`, `env_http_headers`,
  `request_max_retries`, `stream_max_retries`, `stream_idle_timeout_ms`,
  `websocket_connect_timeout_ms`, `supports_websockets`,
  `supports_standalone_web_search`).
- Async `OllamaClient` (health probe, model discovery, version gate `>= 0.13.4` or dev `0.0.0`,
  NDJSON streaming pull with HTTP-200 embedded error detection) and `LMStudioClient`
  (health probe, model discovery, `/responses` preload, `lms` binary discovery and download).
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import os
import re
import shutil
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from copy import deepcopy
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import httpx

from backend.application_network import application_http_client, application_network_policy
from backend.llm.command_auth import CommandBearerAuth, command_auth_config

logger = logging.getLogger(__name__)

DEFAULT_LMSTUDIO_PORT: int = 1234
DEFAULT_OLLAMA_PORT: int = 11434

LMSTUDIO_OSS_PROVIDER_ID: str = "lmstudio"
OLLAMA_OSS_PROVIDER_ID: str = "ollama"
OSS_PROVIDER_IDS: frozenset[str] = frozenset({OLLAMA_OSS_PROVIDER_ID, LMSTUDIO_OSS_PROVIDER_ID})

DEFAULT_OSS_MODEL: str = "gpt-oss:20b"
OLLAMA_MIN_RESPONSES_VERSION: tuple[int, int, int] = (0, 13, 4)

DEFAULT_REQUEST_MAX_RETRIES: int = 4
MAX_REQUEST_MAX_RETRIES: int = 100
DEFAULT_STREAM_MAX_RETRIES: int = 5
MAX_STREAM_MAX_RETRIES: int = 100
DEFAULT_STREAM_IDLE_TIMEOUT_MS: int = 300_000
DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS: int = 15_000

OLLAMA_CONNECTION_ERROR: str = (
    "No running Ollama server detected. Start it with: `ollama serve` (after installing). "
    "Install instructions: https://github.com/ollama/ollama?tab=readme-ov-file#ollama"
)
LMSTUDIO_CONNECTION_ERROR: str = (
    "LM Studio is not responding. Install from https://lmstudio.ai/download "
    "and run 'lms server start'."
)
OSS_CONNECTION_TIMEOUT_SECONDS: float = 5.0

_SEMVER_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)")


_MAX_OSS_MODEL_NAME_CHARS: int = 256


def _validate_oss_model_name(model: str) -> str:
    """Validate a local OSS model identifier before passing it to CLI/HTTP endpoints."""
    cleaned = str(model or "").strip()
    if not cleaned:
        raise ValueError("Model name must not be empty.")
    if len(cleaned) > _MAX_OSS_MODEL_NAME_CHARS:
        raise ValueError(f"Model name exceeds {_MAX_OSS_MODEL_NAME_CHARS} characters.")
    if cleaned.startswith("-"):
        raise ValueError("Model name must not start with '-'.")
    if any(ch.isspace() or ord(ch) < 32 or ch == "\x7f" for ch in cleaned):
        raise ValueError("Model name must not contain whitespace or control characters.")
    return cleaned


def is_oss_provider(provider_id: str) -> bool:
    return str(provider_id or "").strip().lower() in OSS_PROVIDER_IDS


def resolve_oss_base_url(provider_id: str, configured_base_url: str | None = None) -> str:
    """Resolve base URL for built-in OSS providers mirroring `create_oss_provider`."""
    explicit = str(configured_base_url or "").strip()
    if explicit:
        return explicit
    env_base_url = str(os.environ.get("CODEX_OSS_BASE_URL") or "").strip()
    if env_base_url:
        return env_base_url
    clean_id = str(provider_id or "").strip().lower()
    default_port = DEFAULT_LMSTUDIO_PORT if clean_id == LMSTUDIO_OSS_PROVIDER_ID else DEFAULT_OLLAMA_PORT
    port = default_port
    raw_port = str(os.environ.get("CODEX_OSS_PORT") or "").strip()
    if raw_port:
        try:
            parsed_port = int(raw_port)
            if 1 <= parsed_port <= 65535:
                port = parsed_port
        except ValueError:
            pass
    return f"http://localhost:{port}/v1"


def is_openai_compatible_base_url(base_url: str) -> bool:
    """Return True when `base_url` points at an OpenAI-compatible `.../v1` root."""
    return str(base_url or "").strip().rstrip("/").endswith("/v1")


def base_url_to_host_root(base_url: str) -> str:
    """Convert an OpenAI-compatible base URL into the native Ollama host root."""
    trimmed = str(base_url or "").strip().rstrip("/")
    if trimmed.endswith("/v1"):
        return trimmed[:-3].rstrip("/")
    return trimmed


def parse_ollama_version(raw: str) -> tuple[int, int, int] | None:
    """Parse an Ollama version string into `(major, minor, patch)` or `None`."""
    cleaned = str(raw or "").strip()
    if not cleaned:
        return None
    match = _SEMVER_RE.match(cleaned)
    if match is None:
        return None
    return (int(match.group(1)), int(match.group(2)), int(match.group(3)))


def ollama_supports_responses(version: tuple[int, int, int]) -> bool:
    """Return True for dev builds (`0.0.0`) or Ollama `>= 0.13.4`."""
    return version == (0, 0, 0) or version >= OLLAMA_MIN_RESPONSES_VERSION


def _coerce_optional_bounded_int(value: Any, *, maximum: int | None = None, minimum: int = 0) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    if parsed < minimum:
        return minimum
    if maximum is not None and parsed > maximum:
        return maximum
    return parsed


def _coerce_string_pairs(raw: Any) -> tuple[tuple[str, str], ...]:
    if isinstance(raw, Mapping):
        pairs: list[tuple[str, str]] = []
        for key, value in raw.items():
            clean_key = str(key or "").strip()
            if clean_key and value is not None:
                pairs.append((clean_key, str(value)))
        return tuple(pairs)
    if isinstance(raw, (list, tuple)):
        pairs = []
        for item in raw:
            if isinstance(item, (list, tuple)) and len(item) == 2:
                clean_key = str(item[0] or "").strip()
                if clean_key and item[1] is not None:
                    pairs.append((clean_key, str(item[1])))
        return tuple(pairs)
    return ()


_SENSITIVE_HEADER_NAMES: frozenset[str] = frozenset({
    "authorization",
    "proxy-authorization",
    "x-api-key",
    "api-key",
    "x-auth-token",
    "cookie",
})


def redact_sensitive_headers(headers: Any) -> dict[str, str]:
    """Return a copy of static headers excluding secret-bearing authorization headers."""
    result: dict[str, str] = {}
    for key, value in _coerce_string_pairs(headers):
        if key.lower() in _SENSITIVE_HEADER_NAMES:
            continue
        result[key] = value
    return result


def resolve_provider_headers(
    http_headers: Any = None,
    env_http_headers: Any = None,
    *,
    base_headers: tuple[tuple[str, str], ...] = (),
    resolve_env_headers: bool = True,
) -> tuple[tuple[str, str], ...]:
    """Build effective request headers mirroring Codex `ModelProviderInfo::build_header_map`.

    When `resolve_env_headers` is False (redacted/metadata snapshots), environment-backed
    headers are NOT expanded so secrets never leak into settings or health payloads.
    """
    ordered: dict[str, tuple[str, str]] = {}
    for key, value in base_headers:
        clean_key = str(key or "").strip()
        if clean_key:
            ordered[clean_key.lower()] = (clean_key, str(value))
    for key, value in _coerce_string_pairs(http_headers):
        ordered[key.lower()] = (key, value)
    if resolve_env_headers:
        for header_name, env_var in _coerce_string_pairs(env_http_headers):
            env_name = str(env_var or "").strip()
            if not env_name:
                continue
            env_value = os.environ.get(env_name, "")
            if env_value.strip():
                ordered[header_name.lower()] = (header_name, env_value)
    return tuple(ordered.values())


def validate_model_provider_conflicts(
    provider_id: str,
    entry: Mapping[str, Any],
) -> None:
    """Enforce Codex `ModelProviderInfo::validate` fail-closed auth/transport conflict rules."""
    from backend.config_helpers import SettingsError

    label = str(provider_id or "").strip() or "provider"
    raw_aws = entry.get("aws")
    raw_auth = entry.get("auth")
    has_aws = raw_aws is not None
    has_auth = raw_auth is not None
    has_env_key = entry.get("env_key") is not None
    has_bearer = entry.get("experimental_bearer_token") is not None
    requires_openai_auth = bool(entry.get("requires_openai_auth", False))
    supports_websockets = bool(entry.get("supports_websockets", False))

    if has_aws:
        if supports_websockets:
            raise SettingsError(
                f"Provider '{label}': aws cannot be combined with supports_websockets"
            )
        conflicts: list[str] = []
        if has_env_key:
            conflicts.append("env_key")
        if has_bearer:
            conflicts.append("experimental_bearer_token")
        if has_auth:
            conflicts.append("auth")
        if requires_openai_auth:
            conflicts.append("requires_openai_auth")
        if conflicts:
            raise SettingsError(
                f"Provider '{label}': aws cannot be combined with {', '.join(conflicts)}"
            )
        if isinstance(raw_aws, Mapping):
            if raw_aws.get("credential_export") is not None and raw_aws.get("profile") is not None:
                raise SettingsError(
                    f"Provider '{label}': aws.credential_export cannot be combined with aws.profile"
                )
            auth_refresh = raw_aws.get("auth_refresh")
            if isinstance(auth_refresh, Mapping):
                refresh_cmd = str(auth_refresh.get("command") or "").strip()
                if not refresh_cmd:
                    raise SettingsError(
                        f"Provider '{label}': aws.auth_refresh.command must not be empty"
                    )
                if refresh_cmd != "aws":
                    raise SettingsError(
                        f"Provider '{label}': aws.auth_refresh.command must be `aws`"
                    )

    if has_auth:
        if isinstance(raw_auth, Mapping):
            auth_cmd = str(raw_auth.get("command") or "").strip()
            if not auth_cmd:
                raise SettingsError(
                    f"Provider '{label}': auth.command must not be empty"
                )
        conflicts = []
        if has_env_key:
            conflicts.append("env_key")
        if has_bearer:
            conflicts.append("experimental_bearer_token")
        if requires_openai_auth:
            conflicts.append("requires_openai_auth")
        if conflicts:
            raise SettingsError(
                f"Provider '{label}': auth cannot be combined with {', '.join(conflicts)}"
            )


def validate_required_env_key(
    provider_id: str,
    *,
    env_key: str,
    env_key_instructions: str | None = None,
    api_key: str = "",
    command_auth: Mapping[str, Any] | None = None,
    aws: Mapping[str, Any] | None = None,
    env_key_present: bool = False,
) -> None:
    """Fail with Codex-aligned env_key + env_key_instructions error when a declared env_key is unset."""
    # Legacy settings use an empty string for absent Option values. Native
    # table consumers carry is_some explicitly, including Some("").
    if not env_key_present and not str(env_key or "").strip():
        return
    if str(api_key or "").strip() or (not env_key_present and (command_auth is not None or aws is not None)):
        return
    from backend.config_helpers import SettingsError

    if env_key_present:
        # protocol/error.rs::EnvVarError preserves Some("") as a final space.
        message = f"Missing environment variable: `{env_key}`."
        if env_key_instructions is not None:
            message = f"{message} {env_key_instructions}"
    else:
        instructions = str(env_key_instructions or "")
        message = f"Missing environment variable: `{env_key}` for provider '{provider_id}'."
        if instructions:
            message = f"{message} {instructions}"
    raise SettingsError(message)


def normalize_model_provider_wire_api(raw: Any, *, default: str = "responses") -> str:
    value = str(raw or "").strip().lower()
    if value in {"responses", "openai-responses"}:
        return "responses"
    if value in {"chat", "chat_completions", "openai-completions", "completions"}:
        return "chat"
    if value in {"anthropic", "anthropic-messages", "messages"}:
        return "anthropic"
    return default


_NATIVE_PROVIDER_OPTION_FIELDS = frozenset({
    "base_url", "model_catalog_url", "env_key", "env_key_instructions",
    "experimental_bearer_token", "auth", "gateway_oauth", "aws", "project_id",
    "location", "credential_file", "capabilities", "query_params", "http_headers",
    "env_http_headers", "request_max_retries", "stream_max_retries",
    "stream_idle_timeout_ms", "websocket_connect_timeout_ms",
})
_NATIVE_PROVIDER_BOOL_FIELDS = frozenset({
    "requires_openai_auth", "supports_websockets", "supports_standalone_web_search",
})
_NATIVE_CLOUD_PROVIDER_IDS = frozenset({"amazon-bedrock", "amazon-bedrock-runtime", "gcp"})


def _validate_native_provider_types(key: str, entry: Mapping[str, Any]) -> None:
    """ModelProviderInfo's serde producer rejects malformed inactive entries too."""
    from backend.config_helpers import SettingsError

    def fail(field: str, expected: str):
        raise SettingsError(f"model_providers.{key}.{field} must be {expected}")

    def string_fields(value: Mapping[str, Any], fields, prefix: str = "", *, required=()):
        for name in fields:
            if name in required and name not in value:
                fail(prefix + name, "a string")
            allowed = (str, Path) if name == "credential_file" else (str,)
            if value.get(name) is not None and not isinstance(value[name], allowed):
                fail(prefix + name, "a string")

    def unsigned(value: Mapping[str, Any], names, prefix: str = "", *, nonzero=(), optional=True):
        for name in names:
            if name not in value or (optional and value[name] is None):
                continue
            item = value[name]
            if type(item) is not int or not (int(name in nonzero) <= item <= (1 << 64) - 1):
                fail(prefix + name, "an unsigned 64-bit integer" + (" greater than zero" if name in nonzero else ""))

    def command(value, prefix: str, *, auth=False):
        if not isinstance(value, Mapping):
            fail(prefix[:-1], "an object")
        if not isinstance(value.get("command"), str):
            fail(prefix + "command", "a string")
        if "args" in value and (not isinstance(value["args"], list)
                or any(not isinstance(item, str) for item in value["args"])):
            fail(prefix + "args", "an array of strings")
        unsigned(value, ("timeout_ms", "refresh_interval_ms") if auth else ("timeout_ms",),
            prefix, nonzero=("timeout_ms",), optional=False)
        if auth and "cwd" in value and (not isinstance(value["cwd"], (str, Path))
                or not Path(value["cwd"]).is_absolute()):
            fail(prefix + "cwd", "an absolute path")

    if "name" in entry and not isinstance(entry["name"], str):
        fail("name", "a string")
    string_fields(entry, ("base_url", "model_catalog_url", "env_key", "env_key_instructions",
        "experimental_bearer_token", "project_id", "location", "credential_file"))
    for name in _NATIVE_PROVIDER_BOOL_FIELDS:
        if name in entry and type(entry[name]) is not bool:
            fail(name, "a boolean")
    unsigned(entry, ("request_max_retries", "stream_max_retries", "stream_idle_timeout_ms",
        "websocket_connect_timeout_ms"))
    for name in ("query_params", "http_headers", "env_http_headers"):
        value = entry.get(name)
        if value is not None and (not isinstance(value, Mapping)
                or any(not isinstance(k, str) or not isinstance(v, str) for k, v in value.items())):
            fail(name, "an object of string values")
    capabilities = entry.get("capabilities")
    if capabilities is not None:
        if not isinstance(capabilities, Mapping):
            fail("capabilities", "an object")
        for name in ("cyber_access_programs", "external_web_access"):
            if capabilities.get(name) is not None and type(capabilities[name]) is not bool:
                fail("capabilities." + name, "a boolean")
        if capabilities.get("remote_compaction") is not None and capabilities["remote_compaction"] not in ("unsupported", "v2"):
            fail("capabilities.remote_compaction", "`unsupported` or `v2`")
    if entry.get("auth") is not None:
        command(entry["auth"], "auth.", auth=True)
    aws = entry.get("aws")
    if aws is not None:
        if not isinstance(aws, Mapping):
            fail("aws", "an object")
        string_fields(aws, ("profile", "region"), "aws.")
        for name in ("credential_export", "auth_refresh"):
            if aws.get(name) is not None:
                command(aws[name], "aws." + name + ".")
    if entry.get("gateway_oauth") is not None and not isinstance(entry["gateway_oauth"], Mapping):
        fail("gateway_oauth", "an object")


def _nondefault_native_provider_fields(entry: Mapping[str, Any], *, allowed: frozenset[str]) -> set[str]:
    # ModelProviderInfo derives Default and ignores unknown serde fields. An
    # explicitly present empty Option map is Some({}), not the default None.
    fields = {key for key in _NATIVE_PROVIDER_OPTION_FIELDS - allowed if entry.get(key) is not None}
    fields.update(key for key in _NATIVE_PROVIDER_BOOL_FIELDS - allowed if entry.get(key, False) is not False)
    if "name" not in allowed and entry.get("name", "") != "":
        fields.add("name")
    return fields


def validate_configured_model_providers(providers: Mapping[str, Mapping[str, Any]]) -> None:
    """ConfigToml's raw provider producer, before any built-in merge (37103d7f)."""
    from backend.config_helpers import SettingsError

    # WireApi deserialization precedes validate_reserved_model_provider_ids.
    for key, entry in providers.items():
        _validate_native_provider_types(key, entry)
        if "wire_api" in entry and entry["wire_api"] != "responses":
            if entry["wire_api"] == "chat":
                raise SettingsError('`wire_api = "chat"` is no longer supported.\n'
                    'How to fix: set `wire_api = "responses"` in your provider config.\n'
                    'More info: https://github.com/openai/codex/discussions/7782')
            raise SettingsError(f"model_providers.{key}: wire_api must be `responses`")
    reserved = sorted(key for key, entry in providers.items()
        if key in OSS_PROVIDER_IDS or (key == "openai" and _nondefault_native_provider_fields(
            entry, allowed=frozenset({"model_catalog_url"}))))
    if reserved:
        names = ", ".join(f"`{key}`" for key in reserved)
        raise SettingsError(f"model_providers contains reserved built-in provider IDs: {names}. "
            "Built-in providers cannot be overridden. Rename your custom provider (for example, `openai-custom`).")
    for key, entry in providers.items():
        if key in {"amazon-bedrock", "amazon-bedrock-runtime"}:
            if _nondefault_native_provider_fields(entry,
                    allowed=frozenset({"base_url", "auth", "http_headers", "aws"})):
                raise SettingsError(f"model_providers.{key} only supports changing `base_url`, `auth`, "
                    "`http_headers`, `aws.profile`, `aws.region`, `aws.credential_export`, and `aws.auth_refresh`; "
                    "other non-default provider fields are not supported")
        elif entry.get("aws") is not None:
            raise SettingsError(f"model_providers.{key}: provider aws is only supported for "
                "`amazon-bedrock` or `amazon-bedrock-runtime`")
        if key not in _NATIVE_CLOUD_PROVIDER_IDS and key != "openai":
            name = entry.get("name", "")
            if not isinstance(name, str) or not name.strip():
                raise SettingsError(f"model_providers.{key}: provider name must not be empty")
        if key == "gcp":
            credential_file = entry.get("credential_file")
            if credential_file is not None and (not isinstance(credential_file, (str, Path))
                    or not Path(credential_file).is_absolute()):
                raise SettingsError("model_providers.gcp: provider credential_file must be an absolute path")
            if _nondefault_native_provider_fields(entry, allowed=frozenset({
                    "base_url", "auth", "http_headers", "project_id", "location", "credential_file"})):
                raise SettingsError("model_providers.gcp only supports changing `base_url`, `auth`, `http_headers`, "
                    "`project_id`, `location`, and `credential_file`; other non-default provider fields are not supported")
        validate_model_provider_conflicts(key, entry)


def configured_model_providers_map(settings_data: Mapping[str, Any] | None) -> dict[str, Mapping[str, Any]]:
    """Return a clean mapping of `[model_providers.<id>]` tables from effective config."""
    if not isinstance(settings_data, Mapping):
        return {}
    raw = settings_data.get("model_providers")
    if not isinstance(raw, Mapping):
        return {}
    result: dict[str, Mapping[str, Any]] = {}
    for key, entry in raw.items():
        clean_key = str(key or "").strip()
        if clean_key and isinstance(entry, Mapping):
            result[clean_key] = entry
    validate_configured_model_providers(result)
    return result


def lookup_configured_model_provider_entry(
    provider_id: str,
    settings_data: Mapping[str, Any] | None,
) -> tuple[str, Mapping[str, Any]] | None:
    """Find a `[model_providers.<id>]` entry matching exact key first, then lowercase."""
    clean_id = str(provider_id or "").strip()
    if not clean_id:
        return None
    providers = configured_model_providers_map(settings_data)
    if clean_id in providers:
        return clean_id, providers[clean_id]
    lowered = clean_id.lower()
    for key, entry in providers.items():
        if key.lower() == lowered:
            return key, entry
    return None


def extract_model_provider_overrides(
    provider_id: str,
    settings_data: Mapping[str, Any] | None,
    *,
    cwd: Path | None = None,
) -> dict[str, Any]:
    """Extract Codex `[model_providers.<id>]` transport/auth/capability overrides for any provider."""
    matched = lookup_configured_model_provider_entry(provider_id, settings_data)
    if matched is None:
        return {}
    key, entry = matched
    validate_model_provider_conflicts(key, entry)
    if key == "openai":
        # merge_configured_model_providers retains the built-in provider.
        # Its only configurable field is catalog routing, never inference or auth.
        catalog_url = entry.get("model_catalog_url")
        if catalog_url is None:
            return {}
        try:
            url = urlsplit(catalog_url)
            host = url.hostname or ""
            allowed = (isinstance(catalog_url, str) and not any(c.isspace() for c in catalog_url)
                and url.scheme == "https" and "@" not in url.netloc
                and (host in {"chatgpt.com", "chat.openai.com", "chatgpt-staging.com"}
                    or host.endswith((".chatgpt.com", ".chatgpt-staging.com"))))
        except (TypeError, ValueError, AttributeError):
            allowed = False
        if not allowed:
            raise ValueError("model_providers.openai.model_catalog_url must use an allowed ChatGPT host. "
                "If you need to use a 3rd party host, configure a custom model_provider")
        return {"model_catalog_url": catalog_url}
    raw_http_headers = entry.get("http_headers") if "http_headers" in entry else entry.get("headers")
    raw_env_headers = entry.get("env_http_headers")
    raw_query_params = entry.get("query_params")
    capabilities = entry.get("capabilities") if isinstance(entry.get("capabilities"), Mapping) else {}
    supports_websockets = entry.get("supports_websockets")
    supports_standalone_web_search = entry.get("supports_standalone_web_search")
    external_web_access = capabilities.get("external_web_access") if isinstance(capabilities, Mapping) else None
    remote_compaction = capabilities.get("remote_compaction") if isinstance(capabilities, Mapping) else None

    overrides: dict[str, Any] = {}
    if entry.get("model_catalog_url") is not None:
        overrides["model_catalog_url"] = entry["model_catalog_url"]
    if entry.get("gateway_oauth") is not None:
        overrides["gateway_oauth"] = dict(entry["gateway_oauth"])
    overrides["requires_openai_auth"] = bool(entry.get("requires_openai_auth", False))
    if isinstance(entry.get("name"), str):
        overrides["name"] = entry["name"]
    if entry.get("base_url") is not None:
        overrides["base_url"] = entry["base_url"]
    if "wire_api" in entry and str(entry.get("wire_api") or "").strip():
        overrides["wire_api"] = normalize_model_provider_wire_api(entry.get("wire_api"), default="responses")
    for field in ("env_key", "env_key_instructions", "experimental_bearer_token"):
        if entry.get(field) is not None:
            overrides[field] = entry[field]
    if entry.get("auth") is not None:
        from backend.config_helpers import STATE_ROOT

        resolved_cwd = cwd if isinstance(cwd, Path) else STATE_ROOT
        overrides["command_auth"] = command_auth_config(entry.get("auth"), cwd=resolved_cwd)
    if isinstance(entry.get("aws"), Mapping):
        overrides["aws"] = dict(entry.get("aws"))
    if raw_http_headers is not None:
        overrides["http_headers"] = _coerce_string_pairs(raw_http_headers)
    if raw_env_headers is not None:
        overrides["env_http_headers"] = _coerce_string_pairs(raw_env_headers)
    if raw_query_params is not None:
        overrides["query_params"] = _coerce_string_pairs(raw_query_params)
    req_retries = _coerce_optional_bounded_int(entry.get("request_max_retries"), maximum=MAX_REQUEST_MAX_RETRIES, minimum=0)
    if req_retries is not None:
        overrides["request_max_retries"] = req_retries
    stream_retries = _coerce_optional_bounded_int(entry.get("stream_max_retries"), maximum=MAX_STREAM_MAX_RETRIES, minimum=0)
    if stream_retries is not None:
        overrides["stream_max_retries"] = stream_retries
    idle_ms = _coerce_optional_bounded_int(entry.get("stream_idle_timeout_ms"), minimum=1)
    if idle_ms is not None:
        overrides["stream_idle_timeout_ms"] = idle_ms
    ws_ms = _coerce_optional_bounded_int(entry.get("websocket_connect_timeout_ms"), minimum=1)
    if ws_ms is not None:
        overrides["websocket_connect_timeout_ms"] = ws_ms
    if isinstance(supports_websockets, bool):
        overrides["supports_websockets"] = supports_websockets
    if isinstance(supports_standalone_web_search, bool):
        overrides["supports_standalone_web_search"] = supports_standalone_web_search
    if isinstance(external_web_access, bool):
        overrides["external_web_access"] = external_web_access
    if remote_compaction is not None:
        overrides["remote_compaction"] = remote_compaction
    return overrides


def _resolve_env_or_vault_key(env_key: str) -> str:
    clean = str(env_key or "").strip()
    if not clean:
        return ""
    env_val = os.environ.get(clean, "").strip()
    if env_val:
        return env_val
    try:
        from backend.vault import EnvVault

        vault_val = str(EnvVault().get(clean) or "").strip()
        if vault_val:
            return vault_val
    except Exception:
        pass
    return ""


def _has_env_or_vault_key(env_key: str) -> bool:
    return bool(_resolve_env_or_vault_key(env_key))


def get_configured_model_provider_settings(
    provider_id: str,
    settings_data: Mapping[str, Any] | None = None,
    *,
    resolve_credentials: bool = True,
    check_stored_credentials: bool = False,
    cwd: Path | None = None,
) -> dict[str, Any] | None:
    """Resolve normalized provider settings for built-in OSS (`ollama`/`lmstudio`) or custom `[model_providers.<id>]`."""
    from backend.config_helpers import (
        STATE_ROOT,
        _coerce_int,
        _coerce_model_labels,
        _coerce_model_list,
        _coerce_model_metadata,
        _get_llm_section,
        _load_effective_settings_json,
        _normalize_proxy_mode,
        _profile_api_key,
        resolve_context_window_details,
    )

    if settings_data is None:
        settings_data = _load_effective_settings_json()
    clean_id = str(provider_id or "").strip()
    if not clean_id:
        return None
    lowered = clean_id.lower()
    builtin_oss = lowered in OSS_PROVIDER_IDS

    if clean_id == "openai":
        # Do not expose configured inference/auth fields through the generic resolver.
        extract_model_provider_overrides(clean_id, settings_data, cwd=cwd)
        return None

    matched = lookup_configured_model_provider_entry(clean_id, settings_data)
    llm_section = _get_llm_section(dict(settings_data) if isinstance(settings_data, Mapping) else {})
    llm_provider_entry = llm_section.get(lowered)
    if not isinstance(llm_provider_entry, Mapping):
        llm_provider_entry = {}

    if not builtin_oss and matched is None:
        return None

    canonical_id = lowered if builtin_oss else matched[0]
    mp_entry: Mapping[str, Any] = matched[1] if matched is not None else {}
    # Merge llm.<id> base with [model_providers.<id>] taking precedence (matching gcp.py)
    merged: dict[str, Any] = {**dict(llm_provider_entry), **dict(mp_entry)}
    validate_model_provider_conflicts(canonical_id, merged)

    default_name = (
        "Ollama"
        if lowered == OLLAMA_OSS_PROVIDER_ID
        else "LM Studio"
        if lowered == LMSTUDIO_OSS_PROVIDER_ID
        else canonical_id
    )
    display_name = str(merged.get("name") or merged.get("display_name") or default_name).strip() or default_name

    if mp_entry.get("base_url") is not None:
        base_url = mp_entry["base_url"]
    elif builtin_oss:
        base_url = resolve_oss_base_url(lowered, str(merged.get("base_url") or "").strip() or None)
    else:
        base_url = str(merged.get("base_url") or "").strip()

    wire_api = normalize_model_provider_wire_api(merged.get("wire_api"), default="responses")
    native_env_key = mp_entry.get("env_key")
    native_bearer = mp_entry.get("experimental_bearer_token")
    env_key = native_env_key if native_env_key is not None else str(merged.get("env_key") or "").strip()
    env_key_instructions = (mp_entry["env_key_instructions"] if mp_entry.get("env_key_instructions") is not None
        else str(merged.get("env_key_instructions") or "").strip())
    experimental_bearer = (native_bearer if native_bearer is not None
        else str(merged.get("experimental_bearer_token") or "").strip())
    explicit_inline_key = str(merged.get("api_key") or "").strip() if isinstance(merged.get("api_key"), str) else ""

    raw_auth = merged.get("auth")
    command_auth: dict[str, Any] | None = None
    if raw_auth is not None:
        resolved_cwd = cwd if isinstance(cwd, Path) else STATE_ROOT
        command_auth = command_auth_config(raw_auth, cwd=resolved_cwd)

    raw_aws = merged.get("aws")
    aws_cfg = dict(raw_aws) if isinstance(raw_aws, Mapping) else None

    stored_oss_key = (
        _profile_api_key(lowered, base_url, profile_id=lowered)
        if (resolve_credentials or check_stored_credentials) and builtin_oss and base_url
        and native_env_key is None and native_bearer is None
        else ""
    )
    api_key = ""
    if resolve_credentials:
        # ModelProviderInfo::api_key filters only for emptiness; its env name
        # and returned value remain literal. An unavailable Some env key is an
        # error before bearer_auth_for_provider considers its second branch.
        if native_env_key is not None:
            api_key = os.environ.get(native_env_key, "")
            validate_required_env_key(canonical_id, env_key=native_env_key,
                env_key_instructions=mp_entry.get("env_key_instructions"), api_key=api_key, env_key_present=True)
        elif native_bearer is not None:
            api_key = native_bearer
        else:
            if env_key:
                api_key = _resolve_env_or_vault_key(env_key)
            if not api_key and experimental_bearer:
                api_key = experimental_bearer
            if not api_key and explicit_inline_key:
                api_key = explicit_inline_key
            if not api_key and stored_oss_key:
                api_key = stored_oss_key
        has_api_key = bool(api_key or native_bearer is not None or command_auth is not None)
    else:
        # Strict redaction & catalog-read invariant: NEVER place secrets into
        # `api_key` when resolve_credentials=False, and NEVER consult vault
        # credentials unless the caller explicitly requests credential-presence
        # status (e.g. settings UI payload).
        if native_env_key is not None:
            has_api_key = bool(os.environ.get(native_env_key, "").strip())
        elif native_bearer is not None:
            has_api_key = True
        else:
            has_env_key = (
                bool(env_key and _has_env_or_vault_key(env_key))
                if check_stored_credentials
                else bool(env_key and os.environ.get(env_key, "").strip())
            )
            has_api_key = bool(
                has_env_key
                or experimental_bearer
                or explicit_inline_key
                or stored_oss_key
                or command_auth is not None
            )
    has_experimental_bearer_token = native_bearer is not None or bool(experimental_bearer)
    has_explicit_mp_auth = bool(
        native_env_key is not None
        or env_key
        or has_experimental_bearer_token
        or command_auth is not None
        or aws_cfg is not None
    )

    raw_http_headers = merged.get("http_headers") if "http_headers" in merged else merged.get("headers")
    raw_env_http_headers = merged.get("env_http_headers")
    default_headers = resolve_provider_headers(
        raw_http_headers,
        raw_env_http_headers,
        resolve_env_headers=resolve_credentials,
    )
    env_http_headers = _coerce_string_pairs(raw_env_http_headers)
    query_params = _coerce_string_pairs(merged.get("query_params"))

    request_max_retries = _coerce_optional_bounded_int(
        merged.get("request_max_retries"), maximum=MAX_REQUEST_MAX_RETRIES, minimum=0
    )
    stream_max_retries = _coerce_optional_bounded_int(
        merged.get("stream_max_retries"), maximum=MAX_STREAM_MAX_RETRIES, minimum=0
    )
    stream_idle_timeout_ms = _coerce_optional_bounded_int(merged.get("stream_idle_timeout_ms"), minimum=1)
    websocket_connect_timeout_ms = _coerce_optional_bounded_int(
        merged.get("websocket_connect_timeout_ms"), minimum=1
    )

    capabilities = merged.get("capabilities") if isinstance(merged.get("capabilities"), Mapping) else {}
    supports_websockets = bool(merged.get("supports_websockets", False))
    supports_standalone_web_search = bool(merged.get("supports_standalone_web_search", False))
    external_web_access = capabilities.get("external_web_access")
    supports_hosted_web_search: bool | None = (
        bool(external_web_access)
        if isinstance(external_web_access, bool)
        else (True if supports_standalone_web_search else None)
    )

    raw_llm_for_hint = settings_data.get("llm") if isinstance(settings_data, Mapping) else None
    active_hint = str(
        (raw_llm_for_hint.get("provider") if isinstance(raw_llm_for_hint, Mapping) else "")
        or (settings_data.get("model_provider") if isinstance(settings_data, Mapping) else "")
        or ""
    ).strip().lower()
    top_level_model = (
        str(settings_data.get("model") or "").strip()
        if isinstance(settings_data, Mapping) and (not active_hint or active_hint in {lowered, canonical_id.lower()})
        else ""
    )
    model = str(merged.get("model") or top_level_model or "").strip()
    small_fast_model = str(merged.get("small_fast_model") or "").strip()
    available_models = _coerce_model_list(merged.get("available_models"))
    if builtin_oss and not model and not available_models:
        model = DEFAULT_OSS_MODEL
        available_models = [DEFAULT_OSS_MODEL]
    elif model and model not in available_models:
        available_models = [model, *available_models]
    model_metadata = _coerce_model_metadata(merged.get("model_metadata"))
    model_labels = _coerce_model_labels(merged.get("model_labels"))
    context_info = resolve_context_window_details(
        model,
        provider_context_window=merged.get("context_window", 0),
        provider_max_context_window=merged.get("max_context_window", 0),
    )

    return {
        "provider": canonical_id,
        "provider_id": canonical_id,
        "provider_name": merged["name"] if isinstance(merged.get("name"), str) else default_name,
        "model_catalog_url": mp_entry.get("model_catalog_url"),
        "gateway_oauth": deepcopy(mp_entry.get("gateway_oauth")),
        "display_name": display_name,
        "api_key": api_key,
        "has_api_key": has_api_key,
        "has_experimental_bearer_token": has_experimental_bearer_token,
        "has_explicit_mp_auth": has_explicit_mp_auth,
        "aws": aws_cfg,
        "command_auth": command_auth,
        "env_key": env_key,
        "env_key_instructions": env_key_instructions,
        "base_url": base_url,
        "model": model,
        "small_fast_model": small_fast_model,
        "available_models": available_models,
        "dynamic_models_allowed": True,
        "models_source": str(merged.get("models_source") or ("local" if builtin_oss else "")).strip(),
        "model_metadata": model_metadata,
        "model_labels": model_labels,
        "reasoning_effort": str(merged.get("reasoning_effort") or "").strip(),
        "configured_reasoning_effort": str(merged.get("reasoning_effort") or "").strip(),
        "effective_reasoning_effort": str(merged.get("reasoning_effort") or "").strip(),
        "reasoning_effort_supported": False,
        "responses_reasoning_summary": str(merged.get("responses_reasoning_summary") or "off").strip() or "off",
        "max_tokens": _coerce_int(merged.get("max_tokens"), 0),
        "thinking_budget": _coerce_int(merged.get("thinking_budget"), 0),
        "wire_api": wire_api,
        "proxy_mode": _normalize_proxy_mode(merged.get("proxy_mode"), default="inherit"),
        "prompt_cache_retention": str(merged.get("prompt_cache_retention") or "").strip(),
        "reasoning_effort_levels": (),
        "context_window": context_info.tokens,
        "context_window_source": context_info.source,
        "context_window_verified": context_info.verified,
        "max_context_window": _coerce_int(merged.get("max_context_window"), 0),
        "max_context_window_source": str(merged.get("max_context_window_source") or ""),
        "max_context_window_verified": bool(merged.get("max_context_window_verified", False)),
        "max_output_tokens": _coerce_int(merged.get("max_output_tokens"), 0),
        "max_output_tokens_source": str(merged.get("max_output_tokens_source") or ""),
        "max_output_tokens_verified": bool(merged.get("max_output_tokens_verified", False)),
        "default_reasoning_effort": str(merged.get("default_reasoning_effort") or ""),
        "default_reasoning_summary": str(merged.get("default_reasoning_summary") or ""),
        "default_headers": default_headers,
        "env_http_headers": env_http_headers,
        "query_params": query_params,
        "request_max_retries": request_max_retries,
        "stream_max_retries": stream_max_retries,
        "stream_idle_timeout_ms": stream_idle_timeout_ms,
        "websocket_connect_timeout_ms": websocket_connect_timeout_ms,
        "responses_websocket": supports_websockets,
        "supports_websockets": supports_websockets,
        "supports_standalone_web_search": supports_standalone_web_search,
        "supports_hosted_web_search": supports_hosted_web_search,
        "capabilities": dict(capabilities) if isinstance(capabilities, Mapping) else {},
        "auth_header": bool(merged.get("auth_header", False)),
        "image_mode": str(merged.get("image_mode") or "disabled").strip().lower(),
        "has_image_api_key": False,
        "image_api_key": "",
        "image_base_url": "",
        "image_model": "",
        "image_size": "1024x1024",
        "image_quality": "",
        "requires_openai_auth": bool(merged.get("requires_openai_auth", False)),
    }


def configured_model_provider_definitions(
    settings_data: Mapping[str, Any] | None = None,
    *,
    existing_ids: frozenset[str] = frozenset(),
) -> dict[str, dict[str, Any]]:
    """Build ModelRuntime base provider definitions for `ollama`, `lmstudio`, and custom `[model_providers.*]`."""
    from backend.llm.model_runtime_definitions import _build_base_provider_definition

    definitions: dict[str, dict[str, Any]] = {}
    candidates: list[str] = [OLLAMA_OSS_PROVIDER_ID, LMSTUDIO_OSS_PROVIDER_ID]
    for key in configured_model_providers_map(settings_data):
        if key.lower() not in {"openai", "anthropic", "custom", "gcp", OLLAMA_OSS_PROVIDER_ID, LMSTUDIO_OSS_PROVIDER_ID}:
            candidates.append(key)

    for provider_id in candidates:
        if provider_id in existing_ids or provider_id.lower() in existing_ids:
            continue
        section = get_configured_model_provider_settings(
            provider_id,
            settings_data,
            resolve_credentials=False,
        )
        if section is None:
            continue
        definition = _build_base_provider_definition(provider_id, section)
        definition["name"] = section["provider_name"]
        definition["model_catalog_url"] = section.get("model_catalog_url")
        definition["gateway_oauth"] = section.get("gateway_oauth")
        definition["requires_openai_auth"] = section["requires_openai_auth"]
        definition["query_params"] = dict(section["query_params"])
        definition["env_http_headers"] = dict(section["env_http_headers"])
        definition["request_max_retries"] = section["request_max_retries"]
        definition["stream_max_retries"] = section["stream_max_retries"]
        definition["stream_idle_timeout_ms"] = section["stream_idle_timeout_ms"]
        definition["websocket_connect_timeout_ms"] = section["websocket_connect_timeout_ms"]
        definition["supports_websockets"] = section["supports_websockets"]
        definition["supports_standalone_web_search"] = section["supports_standalone_web_search"]
        definition["supports_hosted_web_search"] = section["supports_hosted_web_search"]
        definition["env_key"] = section["env_key"]
        definition["env_key_instructions"] = section["env_key_instructions"]
        definition["has_experimental_bearer_token"] = bool(section.get("has_experimental_bearer_token", False))
        definition["has_explicit_mp_auth"] = bool(section.get("has_explicit_mp_auth", False))
        definition["dynamic_models_allowed"] = True
        if section["command_auth"] is not None:
            definition["command_auth"] = section["command_auth"]
        if section["aws"] is not None:
            definition["aws"] = section["aws"]
        definitions[provider_id] = definition
    return definitions


def resolve_configured_model_provider_credentials(
    provider_id: str,
    settings_data: Mapping[str, Any] | None = None,
    *,
    cwd: Path | None = None,
) -> dict[str, Any] | None:
    """Resolve execution-time credentials/headers for `ollama`/`lmstudio`/custom or overridden `[model_providers.*]`."""
    section = get_configured_model_provider_settings(
        provider_id,
        settings_data,
        resolve_credentials=True,
        cwd=cwd,
    )
    if section is not None:
        validate_required_env_key(
            section["provider_id"],
            env_key=section["env_key"],
            env_key_instructions=section["env_key_instructions"],
            api_key=section["api_key"],
            command_auth=section["command_auth"],
            aws=section["aws"],
        )
        return {
            "api_key": section["api_key"],
            "headers": dict(section["default_headers"]),
            "command_auth": section["command_auth"],
            "aws": section["aws"],
            "env_key": section["env_key"],
            "env_key_instructions": section["env_key_instructions"],
        }
    if provider_id == "openai":
        return None
    overrides = extract_model_provider_overrides(provider_id, settings_data, cwd=cwd)
    if not overrides:
        return None
    env_key = str(overrides.get("env_key") or "")
    env_key_instructions = str(overrides.get("env_key_instructions") or "")
    api_key = ""
    if "env_key" in overrides:
        api_key = os.environ.get(env_key, "")
    elif "experimental_bearer_token" in overrides:
        api_key = overrides["experimental_bearer_token"]
    validate_required_env_key(
        provider_id,
        env_key=env_key,
        env_key_instructions=overrides.get("env_key_instructions"),
        api_key=api_key,
        command_auth=overrides.get("command_auth"),
        aws=overrides.get("aws"),
        env_key_present="env_key" in overrides,
    )
    headers = dict(
        resolve_provider_headers(
            overrides.get("http_headers"),
            overrides.get("env_http_headers"),
            resolve_env_headers=True,
        )
    )
    return {
        "api_key": api_key,
        "headers": headers,
        "command_auth": overrides.get("command_auth"),
        "aws": overrides.get("aws"),
        "env_key": env_key,
        "env_key_instructions": env_key_instructions,
    }


def _is_loopback_url(url: str) -> bool:
    host = (urlsplit(str(url or "").strip()).hostname or "").strip().lower().strip("[]").rstrip(".")
    if not host:
        return False
    if host in {"localhost", "127.0.0.1", "::1"} or host.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(host.split("%", 1)[0]).is_loopback
    except ValueError:
        return False


def _build_oss_http_client(
    base_url: str,
    *,
    timeout: float,
    network_policy: Any = None,
    proxy_mode: str | None = None,
    headers: Mapping[str, str] | None = None,
    api_key: str = "",
    command_auth: Mapping[str, Any] | None = None,
) -> httpx.AsyncClient:
    """Create a policy-governed HTTP client for OSS probes/downloads without proxy-leaking loopback."""
    resolved_policy = network_policy if network_policy is not None else application_network_policy()
    effective_proxy_mode = (
        str(proxy_mode).strip().lower()
        if proxy_mode is not None and str(proxy_mode).strip()
        else ("direct" if _is_loopback_url(base_url) else "inherit")
    )
    effective_headers: dict[str, str] = {
        str(k): str(v) for k, v in (headers or {}).items() if str(k).strip()
    }
    clean_key = str(api_key or "").strip()
    if clean_key and not any(k.lower() == "authorization" for k in effective_headers):
        effective_headers["Authorization"] = f"Bearer {clean_key}"
    http_options: dict[str, Any] = {
        "timeout": httpx.Timeout(connect=timeout, read=60.0, write=10.0, pool=timeout),
    }
    if effective_headers:
        http_options["headers"] = effective_headers
    if command_auth is not None:
        http_options["auth"] = CommandBearerAuth(dict(command_auth), network_policy=resolved_policy)
    return application_http_client(
        base_url,
        policy=resolved_policy,
        proxy_mode=effective_proxy_mode,
        **http_options,
    )


# ══════════════════════════════════════════════════════════════════════════════
# Local OSS Clients (1:1 port of codex-rs/ollama & codex-rs/lmstudio)
# ══════════════════════════════════════════════════════════════════════════════


class OllamaClient:
    """Async client for interacting with a local Ollama instance."""

    def __init__(
        self,
        base_url: str,
        *,
        http_client: httpx.AsyncClient | None = None,
        timeout: float = OSS_CONNECTION_TIMEOUT_SECONDS,
        network_policy: Any = None,
        proxy_mode: str | None = None,
        headers: Mapping[str, str] | None = None,
        api_key: str = "",
        command_auth: Mapping[str, Any] | None = None,
    ) -> None:
        self.base_url = str(base_url or "").strip() or resolve_oss_base_url(OLLAMA_OSS_PROVIDER_ID)
        self.uses_openai_compat = is_openai_compatible_base_url(self.base_url)
        self.host_root = base_url_to_host_root(self.base_url)
        self._owns_client = http_client is None
        self._client = (
            http_client
            if http_client is not None
            else _build_oss_http_client(
                self.base_url,
                timeout=timeout,
                network_policy=network_policy,
                proxy_mode=proxy_mode,
                headers=headers,
                api_key=api_key,
                command_auth=command_auth,
            )
        )

    @classmethod
    async def try_from_settings(
        cls,
        settings_data: Mapping[str, Any] | None = None,
        *,
        http_client: httpx.AsyncClient | None = None,
        network_policy: Any = None,
    ) -> "OllamaClient":
        section = get_configured_model_provider_settings(
            OLLAMA_OSS_PROVIDER_ID, settings_data, resolve_credentials=True
        )
        base_url = section["base_url"] if section else resolve_oss_base_url(OLLAMA_OSS_PROVIDER_ID)
        client = cls(
            base_url,
            http_client=http_client,
            network_policy=network_policy,
            proxy_mode=(section.get("proxy_mode") if section and section.get("proxy_mode") == "direct" else None),
            headers=dict(section.get("default_headers") or ()) if section else None,
            api_key=str(section.get("api_key") or "") if section else "",
            command_auth=section.get("command_auth") if section else None,
        )
        try:
            await client.probe_server()
        except Exception:
            await client.aclose()
            raise
        return client

    async def aclose(self) -> None:
        if self._owns_client:
            await self._client.aclose()

    async def __aenter__(self) -> "OllamaClient":
        return self

    async def __aexit__(self, *_exc: object) -> None:
        await self.aclose()

    async def probe_server(self) -> None:
        """Verify local Ollama server reachability via `/v1/models` or `/api/tags`."""
        url = (
            f"{self.host_root}/v1/models"
            if self.uses_openai_compat
            else f"{self.host_root}/api/tags"
        )
        try:
            resp = await self._client.get(url)
        except httpx.HTTPError as exc:
            logger.warning("Failed to connect to Ollama server at %s: %s", self.host_root, exc)
            raise ConnectionError(OLLAMA_CONNECTION_ERROR) from exc
        if not resp.is_success:
            logger.warning("Failed to probe Ollama server at %s: HTTP %s", self.host_root, resp.status_code)
            raise ConnectionError(OLLAMA_CONNECTION_ERROR)

    async def fetch_models(self) -> list[str]:
        """Return installed model names from `/api/tags`."""
        resp = await self._client.get(f"{self.host_root}/api/tags")
        if not resp.is_success:
            return []
        payload = resp.json()
        models = payload.get("models") if isinstance(payload, Mapping) else None
        if not isinstance(models, list):
            return []
        return [
            str(entry["name"])
            for entry in models
            if isinstance(entry, Mapping) and isinstance(entry.get("name"), str) and entry["name"].strip()
        ]

    async def fetch_version(self) -> tuple[int, int, int] | None:
        """Query `/api/version` and parse `(major, minor, patch)`, or `None` when unavailable."""
        resp = await self._client.get(f"{self.host_root}/api/version")
        if not resp.is_success:
            return None
        payload = resp.json()
        raw_version = payload.get("version") if isinstance(payload, Mapping) else None
        if not isinstance(raw_version, str):
            return None
        parsed = parse_ollama_version(raw_version)
        if parsed is None:
            logger.warning("Failed to parse Ollama version `%s`", raw_version)
        return parsed

    async def ensure_responses_supported(self) -> None:
        """Verify running Ollama supports the Responses API (`>= 0.13.4` or dev `0.0.0`)."""
        version = await self.fetch_version()
        if version is None or ollama_supports_responses(version):
            return
        min_ver = ".".join(str(part) for part in OLLAMA_MIN_RESPONSES_VERSION)
        cur_ver = ".".join(str(part) for part in version)
        raise RuntimeError(f"Ollama {cur_ver} is too old. Codex requires Ollama {min_ver} or newer.")

    async def pull_model_stream(self, model: str) -> AsyncIterator[dict[str, Any]]:
        """Stream NDJSON pull progress from `/api/pull`, surfacing embedded HTTP-200 errors."""
        url = f"{self.host_root}/api/pull"
        async with self._client.stream("POST", url, json={"model": model, "stream": True}) as resp:
            if not resp.is_success:
                raise RuntimeError(f"failed to start pull: HTTP {resp.status_code}")
            async for raw_line in resp.aiter_lines():
                text = raw_line.strip()
                if not text:
                    continue
                try:
                    value = json.loads(text)
                except json.JSONDecodeError:
                    continue
                if not isinstance(value, Mapping):
                    continue
                error_msg = value.get("error")
                if isinstance(error_msg, str) and error_msg:
                    yield {"type": "error", "error": error_msg}
                    return
                status = value.get("status")
                digest = value.get("digest")
                total = value.get("total")
                completed = value.get("completed")
                if isinstance(digest, str) and (isinstance(total, int) or isinstance(completed, int)):
                    yield {
                        "type": "progress",
                        "digest": digest,
                        "total": int(total) if isinstance(total, int) else None,
                        "completed": int(completed) if isinstance(completed, int) else None,
                        "status": str(status or ""),
                    }
                elif isinstance(status, str) and status:
                    yield {"type": "status", "status": status}
                if status == "success":
                    yield {"type": "success"}
                    return

    async def pull_model(
        self,
        model: str,
        *,
        on_event: Callable[[dict[str, Any]], Awaitable[None] | None] | None = None,
    ) -> None:
        """Pull `model`, raising on HTTP-200 embedded error payloads or premature EOF."""
        clean_model = _validate_oss_model_name(model)
        async def _notify(event: dict[str, Any]) -> None:
            if on_event is None:
                return
            result = on_event(event)
            if asyncio.iscoroutine(result) or isinstance(result, Awaitable):
                await result

        await _notify({"type": "status", "status": f"Pulling model {clean_model}..."})
        async for event in self.pull_model_stream(clean_model):
            await _notify(event)
            event_type = event.get("type")
            if event_type == "success":
                return
            if event_type == "error":
                raise RuntimeError(f"Pull failed: {event.get('error')}")
        raise RuntimeError("Pull stream ended unexpectedly without success.")


class LMStudioClient:
    """Async client for interacting with a local LM Studio server."""

    def __init__(
        self,
        base_url: str,
        *,
        http_client: httpx.AsyncClient | None = None,
        timeout: float = OSS_CONNECTION_TIMEOUT_SECONDS,
        network_policy: Any = None,
        proxy_mode: str | None = None,
        headers: Mapping[str, str] | None = None,
        api_key: str = "",
        command_auth: Mapping[str, Any] | None = None,
    ) -> None:
        self.base_url = (str(base_url or "").strip() or resolve_oss_base_url(LMSTUDIO_OSS_PROVIDER_ID)).rstrip("/")
        self._owns_client = http_client is None
        self._client = (
            http_client
            if http_client is not None
            else _build_oss_http_client(
                self.base_url,
                timeout=timeout,
                network_policy=network_policy,
                proxy_mode=proxy_mode,
                headers=headers,
                api_key=api_key,
                command_auth=command_auth,
            )
        )

    @classmethod
    async def try_from_settings(
        cls,
        settings_data: Mapping[str, Any] | None = None,
        *,
        http_client: httpx.AsyncClient | None = None,
        network_policy: Any = None,
    ) -> "LMStudioClient":
        section = get_configured_model_provider_settings(
            LMSTUDIO_OSS_PROVIDER_ID, settings_data, resolve_credentials=True
        )
        base_url = section["base_url"] if section else resolve_oss_base_url(LMSTUDIO_OSS_PROVIDER_ID)
        client = cls(
            base_url,
            http_client=http_client,
            network_policy=network_policy,
            proxy_mode=(section.get("proxy_mode") if section and section.get("proxy_mode") == "direct" else None),
            headers=dict(section.get("default_headers") or ()) if section else None,
            api_key=str(section.get("api_key") or "") if section else "",
            command_auth=section.get("command_auth") if section else None,
        )
        try:
            await client.check_server()
        except Exception:
            await client.aclose()
            raise
        return client

    async def aclose(self) -> None:
        if self._owns_client:
            await self._client.aclose()

    async def __aenter__(self) -> "LMStudioClient":
        return self

    async def __aexit__(self, *_exc: object) -> None:
        await self.aclose()

    async def check_server(self) -> None:
        """Verify LM Studio `/models` endpoint is reachable."""
        url = f"{self.base_url}/models"
        try:
            resp = await self._client.get(url)
        except httpx.HTTPError as exc:
            raise ConnectionError(LMSTUDIO_CONNECTION_ERROR) from exc
        if not resp.is_success:
            raise ConnectionError(f"Server returned error: {resp.status_code} {LMSTUDIO_CONNECTION_ERROR}")

    async def fetch_models(self) -> list[str]:
        """Return model IDs advertised by LM Studio `/models`."""
        resp = await self._client.get(f"{self.base_url}/models")
        if not resp.is_success:
            raise RuntimeError(f"Failed to fetch models: {resp.status_code}")
        payload = resp.json()
        data = payload.get("data") if isinstance(payload, Mapping) else None
        if not isinstance(data, list):
            raise ValueError("No 'data' array in response")
        return [
            str(entry["id"])
            for entry in data
            if isinstance(entry, Mapping) and isinstance(entry.get("id"), str) and entry["id"].strip()
        ]

    async def load_model(self, model: str) -> None:
        """Preload a model into LM Studio via a 1-token `/responses` call."""
        resp = await self._client.post(
            f"{self.base_url}/responses",
            headers={"Content-Type": "application/json"},
            json={"model": model, "input": "", "max_output_tokens": 1},
        )
        if not resp.is_success:
            raise RuntimeError(f"Failed to load model: {resp.status_code}")

    @staticmethod
    def find_lms(home_dir: str | Path | None = None) -> str:
        """Locate the `lms` CLI in PATH or `~/.lmstudio/bin/lms`."""
        in_path = shutil.which("lms")
        if in_path:
            return in_path
        home = Path(home_dir) if home_dir is not None else Path.home()
        executable = "lms.exe" if os.name == "nt" else "lms"
        fallback = home / ".lmstudio" / "bin" / executable
        if fallback.exists():
            return str(fallback)
        raise FileNotFoundError(
            "LM Studio not found. Please install LM Studio from https://lmstudio.ai/"
        )

    async def download_model(self, model: str, *, home_dir: str | Path | None = None) -> None:
        """Download a model via `lms get --yes <model>` after validating model identifier."""
        clean_model = _validate_oss_model_name(model)
        lms = self.find_lms(home_dir=home_dir)
        proc = await asyncio.create_subprocess_exec(
            lms,
            "get",
            "--yes",
            clean_model,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        _stdout, stderr = await proc.communicate()
        if proc.returncode != 0:
            detail = stderr.decode("utf-8", errors="replace").strip()
            raise RuntimeError(
                f"Model download failed with exit code: {proc.returncode}"
                + (f" ({detail})" if detail else "")
            )


async def ensure_local_oss_model_ready(
    provider_id: str,
    model: str = "",
    settings_data: Mapping[str, Any] | None = None,
    *,
    pull_if_missing: bool = False,
    preload: bool = False,
    on_event: Callable[[dict[str, Any]], Awaitable[None] | None] | None = None,
    network_policy: Any = None,
    http_client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Probe local OSS runtime, verify version/models, and optionally pull/load the selected model."""
    clean_provider = str(provider_id or "").strip().lower()
    if clean_provider not in OSS_PROVIDER_IDS:
        raise ValueError(f"Unsupported local OSS provider: '{provider_id}'")
    section = get_configured_model_provider_settings(
        clean_provider, settings_data, resolve_credentials=True
    )
    raw_target_model = str(model or (section.get("model") if section else "") or DEFAULT_OSS_MODEL).strip()
    target_model = _validate_oss_model_name(raw_target_model) if raw_target_model else ""
    if clean_provider == OLLAMA_OSS_PROVIDER_ID:
        client = await OllamaClient.try_from_settings(
            settings_data,
            http_client=http_client,
            network_policy=network_policy,
        )
        async with client:
            version = await client.fetch_version()
            if version is not None and not ollama_supports_responses(version):
                min_ver = ".".join(str(part) for part in OLLAMA_MIN_RESPONSES_VERSION)
                cur_ver = ".".join(str(part) for part in version)
                raise RuntimeError(
                    f"Ollama {cur_ver} is too old. Codex requires Ollama {min_ver} or newer."
                )
            installed = await client.fetch_models()
            pulled = False
            if target_model and target_model not in installed and pull_if_missing:
                await client.pull_model(target_model, on_event=on_event)
                pulled = True
                installed = await client.fetch_models()
            return {
                "provider": OLLAMA_OSS_PROVIDER_ID,
                "base_url": client.base_url,
                "version": ".".join(str(part) for part in version) if version is not None else None,
                "model": target_model,
                "installed_models": installed,
                "ready": bool(not target_model or target_model in installed or pulled),
                "pulled": pulled,
            }
    client = await LMStudioClient.try_from_settings(
        settings_data,
        http_client=http_client,
        network_policy=network_policy,
    )
    async with client:
        installed = await client.fetch_models()
        downloaded = False
        loaded = False
        if target_model and target_model not in installed and pull_if_missing:
            await client.download_model(target_model)
            downloaded = True
            installed = await client.fetch_models()
        if target_model and (preload or downloaded):
            await client.load_model(target_model)
            loaded = True
        return {
            "provider": LMSTUDIO_OSS_PROVIDER_ID,
            "base_url": client.base_url,
            "model": target_model,
            "installed_models": installed,
            "ready": bool(not target_model or target_model in installed or loaded),
            "downloaded": downloaded,
            "loaded": loaded,
        }
