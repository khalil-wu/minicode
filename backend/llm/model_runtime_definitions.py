"""Model runtime definitions and validation helpers.

Extracted from ``backend/llm/model_runtime.py`` so provider registration
rules, canonical-field validation and the small attribute-mapping helpers are
independent of the ModelRuntime class that orchestrates them.
"""

from __future__ import annotations
from copy import deepcopy

import inspect
import json
import math
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from collections.abc import Mapping, Sequence
from pathlib import Path
from functools import lru_cache
from typing import Any, Callable

from backend.config import (
    MINICODE_CAPPED_DEFAULT_MAX_TOKENS,
    MODEL_CONTEXT_WINDOW_DEFAULT,
    STATE_ROOT,
    get_provider_model_metadata,
)
from backend.config_helpers import get_declared_provider_model_metadata
from backend.llm.model_catalog import custom_model_catalog_snapshot, scoped_custom_model_catalog
from backend.llm.model_selection import REASONING_LEVEL_ORDER
from backend.llm.reasoning_effort import reasoning_effort_wire_map
from backend.llm.provider_models import ProviderModelsStorage
from backend.llm.provider_contracts import (
    ModelDefinition,
    ModelOrigin,
    MAX_SAFE_INTEGER,
    ProviderRegistrationError,
    TokenNumber,
    UnsupportedProviderCapabilityError,
    copy_model_info_metadata,
    normalize_tool_mode,
)


_SUPPORTED_APIS = {
    "anthropic-messages": "anthropic-messages",
    "openai-responses": "openai-responses",
    "openai-completions": "openai-completions",
}
_COMMAND_RESULT_CACHE: dict[str, tuple[str, float]] = {}
_COMMAND_RESULT_LOCK = threading.RLock()
_COMMAND_RESULT_TTL_SECONDS = 300.0
_MAX_COMMAND_RESULT_CACHE_ENTRIES = 256
_MAX_CONFIG_COMMAND_OUTPUT_BYTES = 64 * 1024
_ENV_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_ENV_PREFIX = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
DEFAULT_CONTEXT_WINDOW = MODEL_CONTEXT_WINDOW_DEFAULT
DEFAULT_MAX_OUTPUT_TOKENS = 16_384
SUPPORTED_REASONING_LEVELS = REASONING_LEVEL_ORDER
_EXTENSION_OVERRIDE_UNSET = object()
_DEFAULT_MODELS_CONFIG_FILE = STATE_ROOT / ".minicode" / "models.json"
_MAX_MODELS_CONFIG_BYTES = 4 * 1024 * 1024
_MODEL_COST_RATE_KEYS = ("input", "output", "cacheRead", "cacheWrite")
_MODEL_COST_TIER_KEYS = frozenset({"inputTokensAbove", *_MODEL_COST_RATE_KEYS})
class _AttributeMapping(dict[str, Any]):
    """Mapping that also mirrors JavaScript-style property access in tests/bridges."""

    def __getattr__(self, name: str) -> Any:
        try:
            return self[name]
        except KeyError as exc:
            raise AttributeError(name) from exc


class _ProviderAuthContext(_AttributeMapping):
    """MiniCode provider auth context backed by the process environment."""

    def __init__(self, explicit_env: Mapping[str, Any] | None = None) -> None:
        self._explicit_env = {
            str(key): str(value)
            for key, value in (explicit_env or {}).items()
            if isinstance(key, str) and isinstance(value, str)
        }
        super().__init__(env=self.env, file_exists=self.file_exists)

    async def env(self, name: str) -> str | None:
        clean_name = str(name or "")
        if clean_name in self._explicit_env:
            explicit = self._explicit_env[clean_name]
            if explicit.strip():
                return explicit
        value = os.getenv(clean_name)
        if value is None:
            return None
        rendered = str(value)
        return rendered if rendered.strip() else None

    async def file_exists(self, path: str) -> bool:
        try:
            return Path(str(path or "")).expanduser().exists()
        except (OSError, RuntimeError, ValueError):
            return False

class _ProviderModelsStore(_AttributeMapping):
    """Provider-scoped view over MiniCode's persistent model catalog."""

    def __init__(self, backend: Any, provider_id: str, *, assert_current: Callable[[], None], mutation_lock: Any) -> None:
        self._backend = backend
        self._provider_id = provider_id
        self._assert_current = assert_current
        self._mutation_lock = mutation_lock
        super().__init__(read=self.read, write=self.write, delete=self.delete)

    async def read(self) -> dict[str, Any] | None:
        read = getattr(self._backend, "read", None)
        if not callable(read):
            raise ProviderRegistrationError(
                "refresh_models store backend does not expose read"
            )
        entry = read(self._provider_id)
        if inspect.isawaitable(entry):
            entry = await entry
        return dict(entry) if isinstance(entry, Mapping) else None

    async def write(self, entry: Any) -> None:
        if not isinstance(entry, Mapping):
            raise ProviderRegistrationError(
                "refresh_models store.write requires an object"
            )
        write = getattr(self._backend, "write", None)
        if not callable(write):
            raise ProviderRegistrationError(
                "refresh_models store backend does not expose write"
            )
        self._assert_current()
        if isinstance(self._backend, ProviderModelsStorage):
            result = write(self._provider_id, dict(entry), assert_current=self._assert_current, mutation_lock=self._mutation_lock)
        else:
            result = write(self._provider_id, dict(entry))
        if inspect.isawaitable(result):
            await result

    async def delete(self) -> None:
        delete = getattr(self._backend, "delete", None)
        if not callable(delete):
            raise ProviderRegistrationError(
                "refresh_models store backend does not expose delete"
            )
        self._assert_current()
        if isinstance(self._backend, ProviderModelsStorage):
            result = delete(self._provider_id, assert_current=self._assert_current, mutation_lock=self._mutation_lock)
        else:
            result = delete(self._provider_id)
        if inspect.isawaitable(result):
            await result


def _as_mapping(value: Any, *, description: str) -> dict[str, Any]:
    if isinstance(value, Mapping):
        return dict(value)
    try:
        from dataclasses import asdict, is_dataclass

        if is_dataclass(value):
            result = asdict(value)
            if isinstance(result, dict):
                return result
    except (TypeError, ValueError):
        pass
    if hasattr(value, "__dict__"):
        return {
            str(key): item
            for key, item in vars(value).items()
            if not str(key).startswith("_")
        }
    raise ProviderRegistrationError(f"{description} must be an object")


_MODEL_KNOWN_KEYS = frozenset(
    {
        "provider",
        "id",
        "name",
        "api",
        "baseUrl",
        "base_url",
        "reasoning",
        "thinkingLevelMap",
        "thinking_level_map",
        "input",
        "cost",
        "contextWindow",
        "context_window",
        "maxContextWindow",
        "max_context_window",
        "maxTokens",
        "max_tokens",
        "headers",
        "supports_custom_tools",
        "supports_hosted_web_search",
        "responses_websocket",
        "native_compaction",
        "comp_hash",
        "model_instructions",
        "parallel_tool_calls",
        "tool_mode",
        "supports_experimental_context",
        "truncation_policy", "supports_image_detail_original",
        "supports_search_tool",
    }
)


def _extension_model_extra(model: Mapping[str, Any]) -> dict[str, Any]:
    if model.get("model_messages") is not None and not isinstance(model["model_messages"], Mapping):
        raise ProviderRegistrationError("model_messages must be an object")
    extra = {
        str(key): value for key, value in model.items()
        if str(key) not in _MODEL_KNOWN_KEYS
        and str(key) not in {"source_model_metadata", "used_fallback_model_metadata"}
    }
    extra.update(copy_model_info_metadata(model))
    return extra


def _declared_model_reasoning(
    model: Mapping[str, Any], model_id: str, defaults: ModelDefinition | None = None,
) -> dict[str, Any]:
    """Adapt declared native reasoning fields through the settings resolver."""
    metadata = get_declared_provider_model_metadata({"model_metadata": {model_id: model}}, model_id)
    fields = {
        "reasoning_effort_levels": ("reasoning_effort_levels", "supported_reasoning_efforts",
                                    "supported_reasoning_levels", "supportedReasoningEfforts"),
        "default_reasoning_effort": ("default_reasoning_effort", "defaultReasoningEffort",
                                     "default_reasoning_level", "defaultReasoningLevel"),
        "default_reasoning_summary": ("default_reasoning_summary", "defaultReasoningSummary"),
    }
    result: dict[str, Any] = {}
    for key, names in fields.items():
        if any(name in model for name in names):
            value = metadata.get(key)
            result[key] = tuple(value or ()) if key == "reasoning_effort_levels" else value or ""
        else:
            result[key] = getattr(defaults, key, () if key == "reasoning_effort_levels" else "")
    return result


def _clean_text(value: Any) -> str:
    return str(value or "").strip()


def _reject_noncanonical_fields(
    value: Mapping[str, Any],
    aliases: Mapping[str, str],
    *,
    source: str,
) -> None:
    for alias, canonical in aliases.items():
        if alias in value:
            raise ProviderRegistrationError(
                f"{source}.{alias} is not supported; use {canonical}"
            )


def _merge_headers(
    base: Mapping[str, Any] | None,
    override: Mapping[str, Any] | None,
) -> dict[str, str]:
    """Merge HTTP headers case-insensitively with the override winning."""

    merged: dict[str, str] = {
        str(key): str(value)
        for key, value in (base or {}).items()
    }
    for raw_name, raw_value in (override or {}).items():
        name = str(raw_name)
        folded = name.casefold()
        for existing in tuple(merged):
            if existing.casefold() == folded:
                merged.pop(existing, None)
        merged[name] = str(raw_value)
    return merged


def _provider_member(value: Any, *names: str) -> Any:
    """Read one provider member from a mapping or Python object."""

    if isinstance(value, Mapping):
        for name in names:
            if name in value:
                return value[name]
        return None
    for name in names:
        if hasattr(value, name):
            return getattr(value, name)
    return None


def _merge_model_cost(
    base: Mapping[str, Any] | None,
    override: Mapping[str, Any] | None,
) -> dict[str, Any]:
    """Apply the exact Pi model override cost fields, including tier replacement."""

    merged = dict(base or {})
    if override is None:
        return merged
    for key in ("input", "output", "cacheRead", "cacheWrite", "tiers"):
        if key in override and override[key] is not None:
            merged[key] = override[key]
    return merged


def _strip_json_comments(value: str) -> str:
    """Strip Pi models.json comments/trailing commas without touching strings."""

    if value.startswith("\ufeff"):
        # JSON.parse accepts source text after the host strips a UTF-8 BOM.
        # Preserve character offsets for diagnostics by replacing it with
        # whitespace rather than shortening the input.
        value = " " + value[1:]
    output: list[str] = []
    index = 0
    in_string = False
    escaped = False
    while index < len(value):
        character = value[index]
        if in_string:
            output.append(character)
            if escaped:
                escaped = False
            elif character == "\\":
                escaped = True
            elif character == '"':
                in_string = False
            index += 1
            continue
        if character == '"':
            in_string = True
            output.append(character)
            index += 1
            continue
        if character == "/" and index + 1 < len(value):
            marker = value[index + 1]
            if marker == "/":
                output.extend("  ")
                index += 2
                while index < len(value) and value[index] not in "\r\n":
                    output.append(" ")
                    index += 1
                continue
            if marker == "*":
                output.extend("  ")
                index += 2
                terminated = False
                while index < len(value):
                    if index + 1 < len(value) and value[index : index + 2] == "*/":
                        output.extend("  ")
                        index += 2
                        terminated = True
                        break
                    output.append(value[index] if value[index] in "\r\n" else " ")
                    index += 1
                if not terminated:
                    raise ValueError("unterminated block comment in models.json")
                continue
        output.append(character)
        index += 1
    stripped = "".join(output)

    # Pi's models.json loader also accepts trailing commas. Replace only a
    # comma whose next non-whitespace token closes an array/object; preserving
    # character positions keeps JSON parser diagnostics useful.
    normalized = list(stripped)
    index = 0
    in_string = False
    escaped = False
    while index < len(normalized):
        character = normalized[index]
        if in_string:
            if escaped:
                escaped = False
            elif character == "\\":
                escaped = True
            elif character == '"':
                in_string = False
            index += 1
            continue
        if character == '"':
            in_string = True
            index += 1
            continue
        if character == ",":
            lookahead = index + 1
            while lookahead < len(normalized) and normalized[lookahead].isspace():
                lookahead += 1
            if lookahead < len(normalized) and normalized[lookahead] in "}]":
                normalized[index] = " "
        index += 1
    return "".join(normalized)


def _reject_duplicate_json_keys(
    pairs: list[tuple[str, Any]],
) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, item in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON object key: {key}")
        result[key] = item
    return result


def _validated_header_pair(
    name: Any,
    value: Any,
    *,
    source: str,
) -> tuple[str, str]:
    if not isinstance(name, str) or not name.strip():
        raise ProviderRegistrationError(
            f"{source} header names must be non-empty strings"
        )
    if not isinstance(value, str):
        raise ProviderRegistrationError(f"{source} header values must be strings")
    if any(character in name or character in value for character in ("\r", "\n", "\0")):
        raise ProviderRegistrationError(
            f"{source} headers must not contain control separators"
        )
    return name, value


def _declared_positive_integer(value: Any, *, field: str) -> int:
    """Validate an optional Pi numeric declaration without lossy coercion."""

    if value is None:
        return 0
    if isinstance(value, bool):
        raise ProviderRegistrationError(f"{field} must be a positive integer")
    if isinstance(value, int):
        parsed = value
    elif isinstance(value, float) and math.isfinite(value) and value.is_integer():
        parsed = int(value)
    else:
        raise ProviderRegistrationError(f"{field} must be a positive integer")
    if parsed <= 0 or parsed > MAX_SAFE_INTEGER:
        raise ProviderRegistrationError(
            f"{field} must be between 1 and {MAX_SAFE_INTEGER}"
        )
    return parsed


def _declared_finite_number(
    value: Any,
    *,
    field: str,
) -> TokenNumber | None:
    """Validate an optional Pi model limit without lossy coercion."""

    if value is None:
        return None
    return _declared_positive_integer(value, field=field)


def _declared_boolean(value: Any, *, field: str, default: bool = False) -> bool:
    if value is None:
        return default
    if not isinstance(value, bool):
        raise ProviderRegistrationError(f"{field} must be a boolean")
    return value


def _declared_optional_boolean(value: Any, *, field: str) -> bool | None:
    return None if value is None else _declared_boolean(value, field=field)


def _nonnegative_finite_number(value: Any, *, field: str) -> float:
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not math.isfinite(float(value))
        or value < 0
    ):
        raise ProviderRegistrationError(f"{field} must be a nonnegative finite number")
    return float(value)


def _validate_thinking_level_map(value: Any, *, field: str) -> None:
    if value is None:
        return
    if not isinstance(value, Mapping):
        raise ProviderRegistrationError(f"{field} must be an object")
    for raw_level, mapped in value.items():
        level = _clean_text(raw_level)
        # TypeBox objects keep additional properties unless explicitly closed.
        # Pi therefore validates the seven declared levels but preserves any
        # extension-owned keys untouched.
        if level in SUPPORTED_REASONING_LEVELS and (
            mapped is not None and not isinstance(mapped, str)
        ):
            raise ProviderRegistrationError(
                f"{field} contains an invalid thinking-level entry"
            )


def _validate_model_input(value: Any, *, field: str) -> None:
    if value is None:
        return
    if not isinstance(value, Sequence) or isinstance(
        value,
        (str, bytes, bytearray),
    ):
        raise ProviderRegistrationError(f"{field} must be an array")
    if any(item not in {"text", "image"} for item in value):
        raise ProviderRegistrationError(
            f"{field} may contain only 'text' and 'image'"
        )


def _validate_model_cost(
    value: Any,
    *,
    field: str,
    partial: bool,
) -> None:
    if value is None:
        return
    if not isinstance(value, Mapping):
        raise ProviderRegistrationError(f"{field} must be an object")
    if not partial:
        missing = [key for key in _MODEL_COST_RATE_KEYS if key not in value]
        if missing:
            raise ProviderRegistrationError(
                f"{field} is missing required field(s): {', '.join(missing)}"
            )
    for key in _MODEL_COST_RATE_KEYS:
        if key in value:
            _nonnegative_finite_number(value[key], field=f"{field}.{key}")
    if "tiers" not in value:
        return
    tiers = value["tiers"]
    if not isinstance(tiers, Sequence) or isinstance(
        tiers,
        (str, bytes, bytearray),
    ):
        raise ProviderRegistrationError(f"{field}.tiers must be an array")
    for index, raw_tier in enumerate(tiers):
        if not isinstance(raw_tier, Mapping):
            raise ProviderRegistrationError(
                f"{field}.tiers[{index}] must be an object"
            )
        missing_tier = [
            key for key in _MODEL_COST_TIER_KEYS if key not in raw_tier
        ]
        if missing_tier:
            raise ProviderRegistrationError(
                f"{field}.tiers[{index}] is missing required field(s): "
                f"{', '.join(sorted(missing_tier))}"
            )
        for key in _MODEL_COST_TIER_KEYS:
            _nonnegative_finite_number(raw_tier[key], field=f"{field}.tiers[{index}].{key}")


def _normalize_api(value: Any) -> str:
    raw = _clean_text(value).lower()
    if not raw:
        return ""
    resolved = _SUPPORTED_APIS.get(raw)
    if resolved is None:
        raise UnsupportedProviderCapabilityError(
            f"Unsupported provider api '{raw}'. MiniCode currently maps only "
            "anthropic-messages, openai-responses, and openai-completions."
        )
    return resolved


def _parse_template(value: str) -> list[tuple[str, str]]:
    parts: list[tuple[str, str]] = []
    literal: list[str] = []

    def flush() -> None:
        if literal:
            parts.append(("literal", "".join(literal)))
            literal.clear()

    index = 0
    while index < len(value):
        if value[index] != "$":
            literal.append(value[index])
            index += 1
            continue
        if index + 1 >= len(value):
            literal.append("$")
            index += 1
            continue
        next_char = value[index + 1]
        if next_char in {"$", "!"}:
            literal.append(next_char)
            index += 2
            continue
        if next_char == "{":
            end = value.find("}", index + 2)
            if end < 0:
                literal.append("$")
                index += 1
                continue
            name = value[index + 2 : end]
            if _ENV_NAME.fullmatch(name):
                flush()
                parts.append(("env", name))
            else:
                literal.append(value[index : end + 1])
            index = end + 1
            continue
        match = _ENV_PREFIX.match(value, index + 1)
        if match is not None:
            flush()
            parts.append(("env", match.group(0)))
            index = match.end()
            continue
        literal.append("$")
        index += 1
    flush()
    return parts


def _execute_config_command(command_config: str, *, use_cache: bool) -> str | None:
    if use_cache:
        now = time.monotonic()
        with _COMMAND_RESULT_LOCK:
            cached = _COMMAND_RESULT_CACHE.get(command_config)
            if cached is not None:
                cached_value, expires_at = cached
                if now < expires_at:
                    return cached_value
                _COMMAND_RESULT_CACHE.pop(command_config, None)
    command = command_config[1:]
    result: str | None = None
    if command.strip():
        kwargs: dict[str, Any] = {
            "text": True,
            "timeout": 10,
            "check": False,
            "stderr": subprocess.DEVNULL,
        }
        if os.name == "nt":
            kwargs["creationflags"] = int(
                getattr(subprocess, "CREATE_NO_WINDOW", 0)
            )
        executable: str | None = None
        use_stdin = False
        if os.name == "nt":
            candidates = [
                Path(root) / "Git" / "bin" / "bash.exe"
                for root in (
                    os.getenv("ProgramFiles", ""),
                    os.getenv("ProgramFiles(x86)", ""),
                )
                if root
            ]
            executable = next(
                (str(path) for path in candidates if path.is_file()),
                None,
            ) or shutil.which("bash.exe") or shutil.which("bash")
            if executable:
                normalized = executable.replace("/", "\\").casefold()
                use_stdin = bool(
                    re.match(
                        r"^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$",
                        normalized,
                    )
                )
        else:
            executable = (
                "/bin/bash"
                if Path("/bin/bash").is_file()
                else shutil.which("bash") or shutil.which("sh")
            )
        try:
            with tempfile.TemporaryFile(mode="w+b") as output_file:
                if executable:
                    completed = subprocess.run(
                        [executable, "-s" if use_stdin else "-c", *(() if use_stdin else (command,))],
                        input=command if use_stdin else None,
                        stdout=output_file,
                        shell=False,
                        **kwargs,
                    )
                else:
                    # ``!command`` is a provider configuration primitive, not a
                    # request to let the platform choose an arbitrary shell.  A
                    # missing Bash executable must fail closed; falling back to
                    # ``shell=True`` would silently change both the interpreter
                    # and the command-injection boundary on Windows.
                    completed = None
                if completed is not None and completed.returncode == 0:
                    output_file.seek(0)
                    raw_output = output_file.read(
                        _MAX_CONFIG_COMMAND_OUTPUT_BYTES + 1
                    )
                    if len(raw_output) <= _MAX_CONFIG_COMMAND_OUTPUT_BYTES:
                        output = raw_output.decode(
                            "utf-8",
                            errors="replace",
                        ).strip()
                        result = output or None
        except (OSError, subprocess.SubprocessError):
            result = None
    if use_cache and result is not None:
        now = time.monotonic()
        with _COMMAND_RESULT_LOCK:
            expired = [k for k, (_, exp) in _COMMAND_RESULT_CACHE.items() if now >= exp]
            for k in expired:
                _COMMAND_RESULT_CACHE.pop(k, None)
            if (
                command_config not in _COMMAND_RESULT_CACHE
                and len(_COMMAND_RESULT_CACHE) >= _MAX_COMMAND_RESULT_CACHE_ENTRIES
            ):
                oldest_key = next(iter(_COMMAND_RESULT_CACHE), None)
                if oldest_key is not None:
                    _COMMAND_RESULT_CACHE.pop(oldest_key, None)
            _COMMAND_RESULT_CACHE[command_config] = (
                result,
                now + _COMMAND_RESULT_TTL_SECONDS,
            )
    return result


def resolve_config_value(
    value: Any,
    *,
    description: str,
    use_command_cache: bool = False,
    environment: Mapping[str, Any] | None = None,
) -> str:
    """Port Pi's env/template/``!command`` provider value resolution."""

    raw = str(value if value is not None else "")
    if raw.startswith("!"):
        resolved = _execute_config_command(raw, use_cache=use_command_cache)
        if resolved is None:
            raise ProviderRegistrationError(
                f"Failed to resolve {description} from configured shell command"
            )
        return resolved
    output: list[str] = []
    missing: list[str] = []
    for kind, item in _parse_template(raw):
        if kind == "literal":
            output.append(item)
            continue
        explicit = environment.get(item) if isinstance(environment, Mapping) else None
        env_value = explicit if explicit is not None else os.getenv(item)
        if not env_value:
            missing.append(item)
        else:
            output.append(env_value)
    if missing:
        noun = "variable" if len(missing) == 1 else "variables"
        raise ProviderRegistrationError(
            f"Failed to resolve {description} from environment {noun}: "
            f"{', '.join(dict.fromkeys(missing))}"
        )
    return "".join(output)


def clear_api_key_cache() -> None:
    with _COMMAND_RESULT_LOCK:
        _COMMAND_RESULT_CACHE.clear()


def _config_value_is_configured(
    value: str,
    environment: Mapping[str, Any] | None = None,
) -> bool:
    if value.startswith("!"):
        return bool(value[1:].strip())
    return all(
        kind != "env"
        or bool(
            environment.get(item)
            if isinstance(environment, Mapping) and item in environment
            else os.getenv(item)
        )
        for kind, item in _parse_template(value)
    )


def _config_value_env_names(value: Any) -> tuple[str, ...]:
    return tuple(
        dict.fromkeys(
            item
            for kind, item in _parse_template(str(value if value is not None else ""))
            if kind == "env"
        )
    )


def _resolved_config_environment(
    values: Sequence[Any],
    explicit: Mapping[str, Any] | None = None,
) -> dict[str, str]:
    environment: dict[str, str] = {}
    for value in values:
        for name in _config_value_env_names(value):
            explicit_value = explicit.get(name) if isinstance(explicit, Mapping) else None
            resolved = explicit_value if explicit_value is not None else os.getenv(name)
            if resolved:
                environment[name] = resolved
    return environment


def _signal_is_aborted(signal: Any) -> bool:
    if signal is None:
        return False
    aborted = getattr(signal, "aborted", False)
    if callable(aborted):
        aborted = aborted()
    if bool(aborted):
        return True
    is_set = getattr(signal, "is_set", None)
    return bool(is_set()) if callable(is_set) else False


def _call_with_optional_signal(callback: Any, value: Any, signal: Any) -> Any:
    """Invoke a provider callback that may or may not accept an abort signal.

    The documented contract is ``callback(value)``; the signal is an optional
    second positional argument. Signature inspection picks the arity, because
    calling with two arguments and retrying on ``TypeError`` would run a
    callback's side effects twice whenever the callback itself raised it.
    """

    try:
        parameters = list(inspect.signature(callback).parameters.values())
    except (TypeError, ValueError):
        return callback(value)
    positional = [
        parameter
        for parameter in parameters
        if parameter.kind
        in {inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD}
    ]
    accepts_signal = len(positional) >= 2 or any(
        parameter.kind == inspect.Parameter.VAR_POSITIONAL for parameter in parameters
    )
    return callback(value, signal) if accepts_signal else callback(value)


def _minicode_network_allowed() -> bool:
    value = os.environ.get("MINICODE_OFFLINE")
    if value is None:
        return True
    return str(value).strip().lower() in {"", "0", "false", "no", "off"}

# ─────────────────────────────────────────────
# Pure provider/auth/model helpers extracted from ModelRuntime
# ─────────────────────────────────────────────
def _oauth_config(extension: Mapping[str, Any]) -> Mapping[str, Any] | Any | None:
    value = extension.get("oauth")
    if value is not None:
        return value
    auth = extension.get("auth")
    if isinstance(auth, Mapping):
        return auth.get("oauth")
    return getattr(auth, "oauth", None) if auth is not None else None



def _api_key_config(extension: Mapping[str, Any]) -> Mapping[str, Any] | Any | None:
    auth = extension.get("auth")
    if isinstance(auth, Mapping):
        value = auth.get("api_key")
        if value is not None:
            return value
    elif auth is not None:
        value = getattr(auth, "api_key", None)
        if value is not None:
            return value
    return None



def _oauth_method(provider: Any, name: str) -> Any | None:
    if isinstance(provider, Mapping):
        return provider.get(name)
    return getattr(provider, name, None)



def _provider_credential_payload(
    credentials: Mapping[str, Any] | None,
) -> dict[str, Any] | None:
    if not isinstance(credentials, Mapping):
        return None
    # Older MiniCode generations persisted the derived request auth beside
    # the canonical Pi credential.  It is not part of Credential and must
    # never be passed into extension callbacks or re-published by a refresh.
    return {
        key: value
        for key, value in credentials.items()
        if key != "_minicode_auth"
    }



def _normalize_oauth_credentials(
    provider_id: str,
    credentials: Any,
) -> dict[str, Any]:
    if not isinstance(credentials, Mapping):
        raise ProviderRegistrationError("OAuth login must return a credentials object")
    payload = dict(credentials)
    for field_name in ("access", "refresh"):
        value = payload.get(field_name)
        if not isinstance(value, str) or not value:
            raise ProviderRegistrationError(
                f'Provider "{provider_id}" OAuth credentials require a non-empty {field_name} token'
            )
    expires = payload.get("expires")
    if (
        isinstance(expires, bool)
        or not isinstance(expires, (int, float))
        or not math.isfinite(float(expires))
        or float(expires) < 0
    ):
        raise ProviderRegistrationError(
            f'Provider "{provider_id}" OAuth credentials require a finite expires timestamp'
        )
    payload["type"] = "oauth"
    return payload



def _normalize_api_key_credential(
    provider_id: str,
    credential: Any,
) -> dict[str, Any]:
    if not isinstance(credential, Mapping):
        raise ProviderRegistrationError(
            "API-key login must return a credential object"
        )
    credential_type = credential.get("type")
    if credential_type != "api_key":
        raise ProviderRegistrationError(
            f'Provider "{provider_id}" API-key login must return type="api_key"'
        )
    payload: dict[str, Any] = {"type": "api_key"}
    if "key" in credential:
        key = credential.get("key")
        if not isinstance(key, str):
            raise ProviderRegistrationError(
                f'Provider "{provider_id}" API-key credential key must be a string'
            )
        payload["key"] = key
    if "env" in credential:
        payload["env"] = _normalize_provider_env(
            credential.get("env"),
            source=f'Provider "{provider_id}" API-key credential',
        )
    return payload



def _normalize_model_auth(
    value: Any,
    *,
    source: str,
    allow_empty: bool = False,
) -> dict[str, Any]:
    if not isinstance(value, Mapping):
        raise ProviderRegistrationError(f"{source} must return an auth object")
    _reject_noncanonical_fields(
        value,
        {"apiKey": "api_key", "baseUrl": "base_url"},
        source=source,
    )
    auth: dict[str, Any] = {}
    api_key = value.get("api_key")
    if api_key is not None:
        if not isinstance(api_key, str):
            raise ProviderRegistrationError(f"{source} api_key must be a string")
        if api_key:
            auth["api_key"] = api_key
    base_url = value.get("base_url")
    if base_url is not None:
        if not isinstance(base_url, str) or not base_url.strip():
            raise ProviderRegistrationError(f"{source} base_url must be a non-empty string")
        auth["base_url"] = base_url.strip()
    raw_headers = value.get("headers")
    if raw_headers is not None:
        if not isinstance(raw_headers, Mapping):
            raise ProviderRegistrationError(f"{source} headers must be an object")
        headers: dict[str, str] = {}
        for key, header_value in raw_headers.items():
            name, rendered = _validated_header_pair(
                key,
                header_value,
                source=source,
            )
            headers[name] = rendered
        if headers:
            auth["headers"] = headers
    if not allow_empty and not auth.get("api_key") and not auth.get("headers"):
        raise ProviderRegistrationError(f"{source} returned no usable request authentication")
    return auth



def _normalize_provider_env(value: Any, *, source: str) -> dict[str, str]:
    if value is None:
        return {}
    if not isinstance(value, Mapping):
        raise ProviderRegistrationError(f"{source} env must be an object")
    environment: dict[str, str] = {}
    for key, item in value.items():
        if not isinstance(key, str) or not key.strip():
            raise ProviderRegistrationError(
                f"{source} env names must be non-empty strings"
            )
        if not isinstance(item, str):
            raise ProviderRegistrationError(f"{source} env values must be strings")
        if any(character in key or character in item for character in ("\r", "\n", "\0")):
            raise ProviderRegistrationError(
                f"{source} env values must not contain control separators"
            )
        environment[key] = item
    return environment



def _normalize_auth_check(value: Any) -> dict[str, Any] | None:
    if value is None:
        return None
    if not isinstance(value, Mapping):
        raise ProviderRegistrationError("API-key check must return an auth check object")
    auth_type = str(value.get("type") or "")
    if auth_type != "api_key":
        raise ProviderRegistrationError("API-key check type must be 'api_key'")
    source = value.get("source")
    return {
        "type": "api_key",
        **({"source": str(source)} if isinstance(source, str) and source else {}),
    }



def _base_model(
    provider_id: str,
    model_id: str,
    *,
    api: str,
    base_url: str,
    max_tokens: int,
    settings: Mapping[str, Any],
    origin: ModelOrigin = ModelOrigin.SYNTHETIC,
) -> ModelDefinition:
    from backend.llm.model_metadata import source_guardian_model_metadata, source_model_metadata_source

    declared = get_declared_provider_model_metadata(settings, model_id)
    # A prefix match can supply context limits, never instructions or tools.
    entries = custom_model_catalog_snapshot() if api == "openai-responses" else {}
    with scoped_custom_model_catalog(entries, provider_id=provider_id) as catalog:
        custom = catalog.get(model_id.lower())
        if custom is not None and custom.native_model_info is not None and not declared:
            record = custom.native_model_info
            if record["slug"] == model_id:
                return _native_catalog_model(provider_id, record,
                    {**settings, "base_url": base_url, "max_tokens": max_tokens}, origin=ModelOrigin.EXPLICIT_CONFIG)
        metadata = get_provider_model_metadata(settings, model_id)
        wire_map = reasoning_effort_wire_map(model_id) if api != "anthropic-messages" else {}
    extra = {
        **source_guardian_model_metadata(model_id),
        **({"model_messages": metadata["model_messages"]} if metadata["model_messages"] is not None else {}),
        **copy_model_info_metadata(declared),
    }
    if custom is not None and custom.native_model_info is None:
        if (custom.persistent_instructions is not None and extra.get("model_messages") is not None
                and "persistent_instructions" not in (declared.get("model_messages") or {})):
            extra["model_messages"] = {**extra["model_messages"], "persistent_instructions": custom.persistent_instructions}
        if custom.experimental_supported_tools is not None and "experimental_supported_tools" not in declared:
            extra["experimental_supported_tools"] = list(custom.experimental_supported_tools)
    try:
        configured_thinking_budget = int(settings.get("thinking_budget") or 0)
    except (TypeError, ValueError):
        configured_thinking_budget = 0
    return ModelDefinition(
        provider=provider_id,
        id=model_id,
        name=str(declared.get("display_name", model_id)),
        api=api,
        base_url=base_url,
        # Anthropic exposes extended thinking through a token budget, not
        # OpenAI's reasoning-effort enum.  Pi marks the model as reasoning
        # capable and lets the provider clamp levels; MiniCode's concrete
        # adapter can faithfully support only off/high for one configured
        # budget, so advertise capability without inventing intermediate
        # budget mappings.
        reasoning=(
            bool(configured_thinking_budget > 0 or settings.get("reasoning_effort") or metadata["reasoning_effort_levels"])
            if api == "anthropic-messages"
            else bool(metadata["reasoning_effort_levels"])
        ),
        input=tuple(metadata["input_modalities"]),
        cost={},
        context_window=int(metadata["context_window"]),
        context_window_source=str(metadata["context_window_source"]),
        context_window_verified=bool(metadata["context_window_verified"]),
        max_context_window=int(metadata["max_context_window"]),
        max_context_window_source=str(metadata["max_context_window_source"]),
        max_context_window_verified=bool(metadata["max_context_window_verified"]),
        max_tokens=(
            max(
                1,
                int(
                    max_tokens
                    or MINICODE_CAPPED_DEFAULT_MAX_TOKENS
                ),
            )
            if api == "anthropic-messages"
            else max(0, int(max_tokens or 0))
        ),
        max_output_tokens=int(metadata["max_output_tokens"]),
        max_output_tokens_source=str(metadata["max_output_tokens_source"]),
        max_output_tokens_verified=bool(metadata["max_output_tokens_verified"]),
        reasoning_effort_levels=tuple(metadata["reasoning_effort_levels"]),
        thinking_level_map=wire_map or None,
        default_reasoning_effort=str(metadata["default_reasoning_effort"]),
        default_reasoning_summary=str(metadata["default_reasoning_summary"]),
        supports_custom_tools=metadata["supports_custom_tools"],
        supports_experimental_context=metadata["supports_experimental_context"],
        truncation_policy=metadata["truncation_policy"],
        supports_image_detail_original=metadata["supports_image_detail_original"],
        supports_search_tool=metadata["supports_search_tool"],
        extra=extra,
        source_model_metadata=source_model_metadata_source(model_id),
        origin=origin,
        supports_hosted_web_search=metadata["supports_hosted_web_search"],
        responses_websocket=metadata["responses_websocket"],
        native_compaction=metadata["native_compaction"],
        comp_hash=metadata["comp_hash"],
        model_instructions=metadata["model_instructions"],
        parallel_tool_calls=metadata["parallel_tool_calls"],
        tool_mode=metadata["tool_mode"],
    )



def _safe_non_negative_int(value: Any, default: int = 0) -> int:
    if isinstance(value, bool) or value is None:
        return default
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return parsed if parsed >= 0 else default


@lru_cache(maxsize=1)
def _native_bundled_model_catalog() -> list[dict[str, Any]]:
    from backend.services.llm_provider_helpers import parse_native_model_catalog

    path = Path(__file__).with_name("source_models_catalog.json")
    return parse_native_model_catalog(json.loads(path.read_text(encoding="utf-8")), explicit=False)


def _native_fallback_model_info(slug: str) -> dict[str, Any]:
    from backend.services.llm_provider_helpers import parse_native_model_catalog

    # models-manager/model_info.rs::model_info_from_slug uses its local prompt;
    # this existing resource has identical UTF-8 text to that native prompt.md.
    prompt = Path(__file__).parents[1] / "agent" / "codex_prompt_resources" / "prompt.md"
    return parse_native_model_catalog({"models": [{"slug": slug, "display_name": slug,
        "description": None, "default_reasoning_level": None, "supported_reasoning_levels": [],
        "shell_type": "unified_exec", "visibility": "none", "supported_in_api": True, "priority": 99,
        "model_messages": {"instructions_template": prompt.read_text(encoding="utf-8")},
        "include_apps_usage_instructions": False, "support_verbosity": False,
        "truncation_policy": {"mode": "bytes", "limit": 10_000}, "context_window": 272_000,
        "max_context_window": 272_000, "experimental_supported_tools": []}]}, explicit=False)[0]


def _native_catalog_model(provider_id: str, record: Mapping[str, Any], provider: Mapping[str, Any], *,
                          origin: ModelOrigin | None = None) -> ModelDefinition:
    """Adapt a validated ModelInfo without borrowing a same-slug bundled descriptor."""
    levels = tuple(value["effort"] for value in record["supported_reasoning_levels"])
    return ModelDefinition(provider=provider_id, id=record["slug"], name=record["display_name"],
        api="openai-responses", base_url=provider.get("base_url") or "",
        reasoning=bool(levels), input=tuple(record["input_modalities"]),
        context_window=record.get("context_window") or 0,
        context_window_source="provider_model_info", context_window_verified=record.get("context_window") is not None,
        max_context_window=record.get("max_context_window") or 0,
        max_context_window_source="provider_model_info", max_context_window_verified=record.get("max_context_window") is not None,
        max_tokens=provider.get("max_tokens") or 0,
        reasoning_effort_levels=levels, default_reasoning_effort=record.get("default_reasoning_level") or "",
        default_reasoning_summary=record["default_reasoning_summary"],
        supports_custom_tools=True, extra=copy_model_info_metadata(record),
        supports_experimental_context=record["supports_experimental_context"],
        truncation_policy=record["truncation_policy"],
        supports_image_detail_original=record["supports_image_detail_original"],
        supports_search_tool=record["supports_search_tool"],
        responses_websocket=bool(provider.get("supports_websockets")),
        comp_hash=record.get("comp_hash"), tool_mode=record.get("tool_mode") or "",
        origin=ModelOrigin.SYNTHETIC if origin is None else origin)


def _build_base_provider_definition(
    provider_id: str,
    settings: Mapping[str, Any],
    *,
    base_provider: str | None = None,
) -> dict[str, Any]:
    """将一条设置段或独立档案构造成 ModelRuntime 基础提供商定义。"""
    resolved_base = _clean_text(base_provider or provider_id).lower() or provider_id
    raw_wire = _clean_text(settings.get("wire_api")).lower()
    if resolved_base == "anthropic" or raw_wire == "anthropic":
        api = "anthropic-messages"
    elif raw_wire == "responses":
        api = "openai-responses"
    else:
        api = "openai-completions"
    models = [
        _clean_text(item)
        for item in settings.get("available_models", [])
        if _clean_text(item)
    ]
    configured_model = _clean_text(settings.get("model"))
    if configured_model and configured_model not in models:
        models.insert(0, configured_model)
    if api == "openai-responses":
        # StaticModelsManager publishes every configured ModelInfo so a later
        # step can select a different model from the same captured catalog.
        for entry in custom_model_catalog_snapshot().values():
            record = entry.native_model_info
            if record is not None and entry.belongs_to(provider_id) and record["slug"] not in models:
                models.append(record["slug"])
    max_tokens = _safe_non_negative_int(settings.get("max_tokens"), 0)
    thinking_budget = _safe_non_negative_int(settings.get("thinking_budget"), 0)
    definition = {
        "aws": deepcopy(settings.get("aws")),
        "name": _clean_text(settings.get("display_name")) or provider_id,
        "api_key": str(settings.get("api_key") or ""),
        "base_url": _clean_text(settings.get("base_url")),
        "api": api,
        "headers": dict(settings.get("default_headers") or ()),
        "auth_header": bool(settings.get("auth_header", False)),
        "proxy_mode": _clean_text(settings.get("proxy_mode")) or "inherit",
        "models": tuple(
            _base_model(
                provider_id,
                model,
                api=api,
                base_url=_clean_text(settings.get("base_url")),
                max_tokens=max_tokens,
                settings=settings,
                origin=ModelOrigin.EXPLICIT_CONFIG,
            )
            for model in models
        ),
        "small_fast_model": _clean_text(settings.get("small_fast_model")),
        "reasoning_effort": _clean_text(settings.get("reasoning_effort")),
        "responses_reasoning_summary": _clean_text(
            settings.get("responses_reasoning_summary")
        )
        or "off",
        "thinking_budget": thinking_budget if thinking_budget > 0 else None,
        "prompt_cache_retention": _clean_text(
            settings.get("prompt_cache_retention")
        ),
        "model": configured_model,
        "model_metadata": dict(settings.get("model_metadata") or {}),
        "reasoning_effort_levels": tuple(
            _clean_text(item)
            for item in settings.get("reasoning_effort_levels", ())
            if _clean_text(item)
        ),
    }
    if base_provider is not None or settings.get("profile_id"):
        definition["base_provider"] = resolved_base
        definition["profile_id"] = _clean_text(settings.get("profile_id")) or provider_id
        if _clean_text(settings.get("models_source")):
            definition["models_source"] = _clean_text(settings.get("models_source"))
    return definition


def _load_base_providers(
    *,
    openai: Mapping[str, Any],
    anthropic: Mapping[str, Any],
    custom: Mapping[str, Any],
    profiles: Mapping[str, Mapping[str, Any]] | None = None,
) -> dict[str, dict[str, Any]]:
    definitions: dict[str, dict[str, Any]] = {}
    for provider_id, settings in (
        ("openai", openai),
        ("anthropic", anthropic),
        ("custom", custom),
    ):
        definitions[provider_id] = _build_base_provider_definition(
            provider_id,
            settings,
        )
    if isinstance(profiles, Mapping):
        for raw_pid, profile_settings in profiles.items():
            pid = _clean_text(raw_pid).lower()
            if not pid or pid in definitions or not isinstance(profile_settings, Mapping):
                continue
            definitions[pid] = _build_base_provider_definition(
                pid,
                profile_settings,
                base_provider=str(profile_settings.get("provider") or "custom"),
            )
    return definitions



def _matching_model_definition(
    values: Any,
    model_id: str,
) -> Mapping[str, Any] | None:
    if not isinstance(values, Sequence) or isinstance(
        values,
        (str, bytes, bytearray),
    ):
        return None
    for raw_value in values:
        try:
            value = _as_mapping(raw_value, description="provider model")
        except ProviderRegistrationError:
            continue
        if _clean_text(value.get("id")) == model_id:
            return value
    return None
