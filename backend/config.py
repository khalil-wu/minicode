"""MiniCode configuration projection over a MiniCode-style layer stack."""

from __future__ import annotations

import json
import logging
import math
import os
import re
import shlex
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from functools import wraps
from pathlib import Path
from typing import TYPE_CHECKING, Any, Mapping
from urllib.parse import urlsplit, urlunsplit

from backend.atomic_io import atomic_write_text, file_mutation_locks
from backend.application_network import ApplicationNetworkDenied, ApplicationNetworkPolicy, application_network_policy
from backend.config_requirements import normalize_string_array
from backend.feature_flags import FeatureFlags, coerce_feature_bool, load_feature_flags
from backend.llm.model_catalog import (
    resolve_custom_model_catalog_from_settings,
    responses_model_catalog_entry,
    scoped_custom_model_catalog,
)
from backend.llm.model_request_policy import ModelRequestPolicy
from backend.permissions.approval_policy import ApprovalPolicy
from backend.memory.settings import MemorySettings, memory_settings_from_config
from backend.llm.proxy_policy import normalize_provider_proxy_mode
from backend.llm.responses_metadata import BACKWARD_COMPATIBLE_RESERVED_METADATA_KEYS, RESERVED_METADATA_KEYS

from backend.config_helpers import (
    BUILTIN_PROVIDERS,
    _CONFIG_CWD_UNSET,
    ContextWindowResolution,
    DATA_ROOT,
    LLMSettings,
    MINICODE_CAPPED_DEFAULT_MAX_TOKENS,
    MODEL_CONTEXT_WINDOW_DEFAULT,
    PROJECT_ROOT,
    SETTINGS_FILE,
    STATE_ROOT,
    SettingsError,
    _RUNTIME_API_KEY_SCOPES,
    _RUNTIME_IMAGE_API_KEY_SCOPES,
    _SETTINGS_WRITE_LOCK,
    _coerce_int,
    _coerce_model_labels,
    _coerce_model_list,
    _coerce_model_metadata,
    _coerce_reasoning_effort_levels,
    _custom_provider_api_key,
    _get_llm_section,
    _global_provider_key_matches_base_url,
    _has_meaningful_provider_config,
    _history_identity,
    _history_profile_identity,
    _image_api_key_for_base_url,
    _image_scoped_vault_names,
    _is_api_key_replacement,
    _legacy_provider_key_scope,
    _llm_history,
    _load_effective_settings_json,
    _load_settings_json,
    _normalize_image_mode,
    _normalize_image_quality,
    _normalize_image_size,
    _normalize_openai_base_url,
    _normalize_prompt_cache_retention,
    _normalize_provider,
    _normalize_provider_profile_section,
    _normalize_proxy_mode,
    _normalize_wire_api,
    _normalized_provider_base_url,
    _profile_api_key,
    _profile_image_api_key,
    _profile_vault_names,
    _provider_api_key_for_base_url,
    _provider_display_name,
    _provider_id_for_history,
    _provider_image_fields,
    _provider_key_base_url_candidates,
    _provider_key_scope,
    _provider_proxy_mode,
    _provider_request_material,
    _reasoning_effort_projection,
    _responses_prompt_cache_retention_default,
    _scoped_vault_names,
    _select_custom_model,
    _sensitive_headers_vault_name,
    _serialized_settings_update,
    _vault_api_key,
    _vault_has_scoped_provider_keys,
    _write_settings_json,
    generate_provider_profile_id,
    get_active_provider_id,
    get_anthropic_settings,
    get_custom_settings,
    get_image_generation_settings,
    get_llm_provider,
    get_llm_settings_payload,
    get_openai_settings,
    get_provider_model_metadata,
    get_provider_profile_settings,
    get_provider_profiles,
    is_valid_provider_profile_id,
    legacy_provider_profile_id,
    load_config_layer_stack,
    load_llm_settings,
    normalize_custom_wire_api,
    resolve_context_window_details,
    resolve_legacy_custom_provider_id,
    validate_provider_base_url,
)
from backend.config_providers import (
    _clear_runtime_api_key,
    _clear_scoped_runtime_api_key,
    _clear_scoped_runtime_image_api_key,
    _commit_credential_changes,
    _credential_deletions,
    _next_image_settings,
    _next_model_metadata,
    _profile_vault_deletions,
    _serialize_stored_profile,
    _set_runtime_api_key,
    _set_runtime_image_api_key,
    _upsert_llm_history,
    get_available_models,
    get_models_source,
    save_llm_settings,
)
logger = logging.getLogger(__name__)

if TYPE_CHECKING:
    from backend.agent.token_budget_activation import TokenBudgetStartupConfig
    from backend.agent.context_window import ContextWindowConfig
    from backend.agent.policies import (
        StreamRetryPolicy,
    )
    from backend.config_layers import ConfigLayerStack

# ── 项目根目录（backend/ 的父目录）──────────────────────────────
# ── 自动加载 .env ─────────────────────────────────────────────
def _parse_env_assignment(line: str) -> tuple[str, str] | None:
    stripped = line.strip()
    if not stripped or stripped.startswith("#") or "=" not in stripped:
        return None
    if stripped.startswith("export "):
        stripped = stripped[7:].lstrip()
    key, raw_value = stripped.split("=", 1)
    key = key.strip()
    if not key:
        return None
    lexer = shlex.shlex(raw_value, posix=True)
    lexer.whitespace_split = False
    lexer.commenters = "#"
    try:
        parts = list(lexer)
    except ValueError:
        parts = [raw_value.strip()]
    value = os.path.expandvars("".join(parts).strip())
    return key, value


def _load_env_file(path: Path) -> None:
    if not path.exists():
        return
    with open(path, encoding="utf-8") as env_file:
        for line in env_file:
            parsed = _parse_env_assignment(line)
            if parsed is None:
                continue
            key, value = parsed
            os.environ.setdefault(key, value)


_load_env_file(PROJECT_ROOT / ".env")
_load_env_file(PROJECT_ROOT / "backend" / ".env")

# ── settings.json 路径 ─────────────────────────────────────────

# MiniCode's Messages API requires max_tokens and uses this capped default;
# OpenAI Responses/Chat APIs leave the field out when the user did not set it.


# MiniCode's default when a provider does not publish a context window.

# Published model capacities live separately from the common application default.

def resolve_context_window(model: str, *, custom_catalog: Mapping[str, Any] | None = None) -> int:
    """Backward-compatible numeric context-window resolver."""

    return resolve_context_window_details(model, custom_catalog=custom_catalog).tokens


@dataclass(frozen=True)
class TokenBudget:
    """Context accounting plus MiniCode's response reserve."""

    total: int = MODEL_CONTEXT_WINDOW_DEFAULT
    system_prompt: int = 2_000
    active_skills: int = 4_000
    memory_index: int = 1_000
    tool_schemas: int = 6_000
    agent_state: int = 2_000
    # None follows the window on model switches; explicit values stay explicit.
    response_reserve: int | None = None

    @property
    def reserved_response_tokens(self) -> int:
        """Leave 10% for output by default, capped at the large-window reserve."""
        if self.response_reserve is not None:
            return self.response_reserve
        return min(16_384, self.total // 10)

    @property
    def history_budget(self) -> int:
        """对话历史可用预算 = 总量 - 其他组件 - 响应预留。"""
        used = (
            self.system_prompt
            + self.active_skills
            + self.memory_index
            + self.tool_schemas
            + self.agent_state
            + self.reserved_response_tokens
        )
        return self.total - used


@dataclass(frozen=True)
class PermissionSettings:
    """工具权限配置。"""

    auto_allow: list[str] = field(
        default_factory=lambda: [
            "read_file",
            "list_files",
            "grep_files",
            "glob_files",
            "request_user_input",
            "read_artifact",
            "memory_list",
            "memory_read",
            "memory_search",
            "memory_add_ad_hoc_note",
            "tool_search",
            "go_to_definition",
            "find_references",
            "git_status",
            "git_diff",
            "web_search",
        ]
    )
    require_confirm: list[str] = field(
        default_factory=lambda: [
            "run_command",
            "terminal_*",
            "git_commit",
            "git_push",
            "git_stage_*",
            "git_unstage_*",
            "worktree_*",
            "web_fetch",
            "mcp__*",
        ]
    )
    require_diff_review: list[str] = field(
        default_factory=lambda: [
            "write_file",
            "edit_file",
            "apply_patch",
            "save_*",
        ]
    )
    always_deny: list[str] = field(default_factory=list)
    path_allowlist: list[str] = field(default_factory=lambda: ["."])
    path_denylist: list[str] = field(
        default_factory=lambda: [
            ".env",
            # Per-environment dotenv variants (.env.staging, .env.ci, …) carry
            # the same secrets as .env, which the bare pattern does not cover.
            ".env.*",
            # Conventional templates document variable names and are meant to be
            # committed, so they stay readable. Keep the exceptions exact.
            "!.env.example",
            "!.env.sample",
            "!.env.template",
            "!.env.dist",
            ".mcp.json",
            "settings.json",
            ".git/**",
            "*.key",
            "*.pem",
            "secrets/",
        ]
    )
    # Content-level rules in Tool(content) syntax, e.g. run_command(npm run:*), edit_file(src/**).
    # allow rules force AUTO (in non-plan modes); deny rules ALWAYS_DENY in every
    # mode (safety). Parsed by permissions.content_rules.
    content_allow_rules: list[str] = field(default_factory=list)
    content_ask_rules: list[str] = field(default_factory=list)
    content_deny_rules: list[str] = field(default_factory=list)
    # A host that constructs PermissionSettings supplies explicit policy.
    # Config loading records which approval lists came from builtin routing,
    # so granted path authority can skip that routing without skipping a user
    # or managed rule that happens to contain the same tool name.
    builtin_approval_routing: frozenset[str] = frozenset()
    approval_policy: ApprovalPolicy | None = None


@dataclass(frozen=True)
class AgentSettings:
    """Agent Loop 运行参数。"""

    # Optional host-owned limits. Zero follows MiniCode session behavior: the
    # agent loop itself does not invent task-size or cost thresholds.
    max_iterations: int = 0
    max_tool_calls: int = 0
    turn_error_budget: int = 0
    max_turn_tokens: int = 0
    max_turn_cost_usd: float = 0.0
    max_turn_seconds: float = 0.0
    compaction_keep_recent_tokens: int = 20_000
    agent_mode: str = "react"

    # Stream assistant text live (token-by-token) instead of buffering and
    # emitting once at turn end. When enabled, agent_message.delta events are
    # yielded during the provider's explicit final-answer phase and the
    # authoritative text arrives in item.completed. Set false for final-only
    # output.
    live_text_streaming: bool = True
    # MiniCode uses a five-minute HTTP/stream idle timeout by default.
    # MiniCode's 90s watchdog is opt-in behind MINICODE_ENABLE_STREAM_WATCHDOG.
    stream_timeout_seconds: float = 300.0
    first_byte_timeout_seconds: float = 0.0
    # Codex provider defaults: five stream retries, 200ms exponential base.
    stream_max_attempts: int = 5
    stream_retry_delay_seconds: float = 0.2
    stream_retryable_substrings: tuple[str, ...] = ()
    # A provider that cannot be reached is waited out rather than budgeted: the
    # request never left the client, so replaying it is always safe, and the
    # cause is normally the user's network returning. Only the connect phase is
    # unbounded; a request that fails mid-stream still spends stream_max_attempts.
    # Set false to fail such turns after the normal retry budget instead.
    stream_connection_retries_enabled: bool = True
    # Deprecated compatibility fields. Iteration budgets are explicit and are
    # never inferred from request text, tool signatures, or output heuristics.

    # Policy slots — None means the Loop_Core fills in the default implementation
    stream_retry_policy: "StreamRetryPolicy | None" = None
    # MiniCode's time-based microcompact contract.  It is intentionally
    # opt-in: when enabled, a main-thread request whose previous assistant
    # response is at least the configured cache TTL old clears stale,
    # compactable tool-result bodies while preserving their protocol shape.
    # These fields are appended after the original positional fields so older
    # integrations constructing AgentSettings positionally remain compatible.
    time_based_microcompact_enabled: bool = False
    time_based_microcompact_gap_threshold_minutes: int = 60
    time_based_microcompact_keep_recent: int = 5
    # MiniCode waits indefinitely for approvals and applies no timeout; a
    # numeric value here is an explicit opt-in for deployments that want one.
    approval_timeout_seconds: float | None = None
    # Expose only the code orchestration entry points to the model while
    # retaining ordinary tools for nested tool_exec calls.
    # None is an admitted source choice held by feature_flags. The bool default
    # remains the explicit legacy SDK/low-level AgentSettings() contract.
    code_mode_only: bool | None = True
    image_resize_notice: bool = False

@dataclass(frozen=True)
class RealtimeAudioConfig:
    """Machine-local realtime audio device preferences (`[audio]` / `RealtimeAudioToml`)."""

    microphone: str | None = None
    speaker: str | None = None
    microphone_channel: int | tuple[int, ...] | None = None

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if self.microphone is not None:
            payload["microphone"] = self.microphone
        if self.speaker is not None:
            payload["speaker"] = self.speaker
        if self.microphone_channel is not None:
            payload["microphone_channel"] = (
                list(self.microphone_channel)
                if isinstance(self.microphone_channel, tuple)
                else self.microphone_channel
            )
        return payload


@dataclass(frozen=True)
class UISettings:
    """UI appearance and behavior settings."""

    default_font_size: str = "base"  # xs, sm, base, md, lg
    default_code_font_size: str = "sm"
    default_sidebar_width: int = 280
    default_compact_mode: bool = False
    enable_animations: bool = True
    enable_sound_effects: bool = False


@dataclass
class AppConfig:
    """应用总配置。"""

    llm: LLMSettings = field(default_factory=LLMSettings)
    token_budget: TokenBudget = field(default_factory=TokenBudget)
    permissions: PermissionSettings = field(default_factory=PermissionSettings)
    agent: AgentSettings = field(default_factory=AgentSettings)
    ui: UISettings = field(default_factory=UISettings)
    feature_flags: FeatureFlags = field(default_factory=FeatureFlags)
    memories: MemorySettings = field(default_factory=MemorySettings)
    config_layer_stack: "ConfigLayerStack | None" = None
    model_request_policy: "ModelRequestPolicy | None" = None
    token_budget_startup_config: "TokenBudgetStartupConfig | None" = None
    context_window_config: "ContextWindowConfig | None" = None
    application_network_policy: ApplicationNetworkPolicy = field(default_factory=application_network_policy)
    mcp_optional_startup_grace_ms: int = 1000
    mcp_non_prefixed_tool_names: bool = False
    retain_client_developer_messages: bool = False
    guardian_denial_reconsideration: bool = False
    subagent_clear_inherited_context_window: bool = False
    mcp_lazy_startup: bool = False
    enable_shell_snapshot: bool = False
    enable_network_credential_masking: bool = False
    include_environment_context: bool = True
    include_environment_context_time: bool = True
    include_permissions_instructions: bool = True
    include_collaboration_mode_instructions: bool = True
    include_apps_instructions: bool = True
    update_plan_enabled: bool = True
    base_instructions: str | None = None
    developer_instructions: str | None = None
    notify: tuple[str, ...] = ()
    # W8RS1-14: 9 core model/reasoning/compaction/tool-budget keys (+ profile overrides)
    review_model: str | None = None
    plan_mode_reasoning_effort: str | None = None
    model_post_turn_compact_threshold_percent: int | None = None
    tool_output_token_limit: int | None = None
    thread_unload_delay_secs: int = 60
    responses_api_metadata: dict[str, str] = field(default_factory=dict)
    oss_provider: str | None = None
    client_search_provider: str | None = None
    # W8RS1-15: MCP OAuth callback/credentials & storage path policies
    mcp_oauth_credentials_store: str = "auto"
    mcp_oauth_callback_port: int | None = None
    mcp_oauth_callback_url: str | None = None
    sqlite_home: Path | None = None
    log_dir: Path | None = None
    allow_symlinked_codex_home: bool = False
    # W8RS1-16: Guardian / Browser Use / Computer Use fine-grained security policies
    auto_review: Any = None
    browser_use: Any = None
    computer_use: Any = None
    # W8RS1-17: Full [otel] configuration (11 fields)
    otel: Any = None
    # W8RS1-18: Plugin/marketplace metadata & 4 minor top-level config keys
    file_opener: str = "vscode"
    hide_agent_reasoning: bool = False
    show_raw_agent_reasoning: bool = False
    suppress_unstable_features_warning: bool = False
    plugin_configs: dict[str, Any] = field(default_factory=dict)
    marketplace_configs: dict[str, Any] = field(default_factory=dict)
    # W11RPC-11: Remaining ConfigToml top-level keys
    default_permissions: str | None = None
    active_permission_profile: dict[str, Any] | None = None
    model_catalog_json: Path | None = None
    custom_model_catalog: dict[str, Any] = field(default_factory=dict)
    openai_base_url: str | None = None
    audio: RealtimeAudioConfig = field(default_factory=RealtimeAudioConfig)
    check_for_update_on_startup: bool = True


def _configured_base_instructions(
    settings_data: Mapping[str, Any],
    *,
    cwd: Path | None | object = _CONFIG_CWD_UNSET,
) -> str | None:
    raw_file = settings_data.get("model_instructions_file")
    if raw_file is not None:
        if not isinstance(raw_file, str) or not raw_file.strip():
            raise SettingsError("model_instructions_file must be a non-empty file path string")
        candidate = Path(raw_file.strip()).expanduser()
        if not candidate.is_absolute():
            base_dir = cwd.expanduser().resolve() if isinstance(cwd, Path) else Path.cwd().resolve()
            candidate = (base_dir / candidate).resolve()
        try:
            contents = candidate.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            raise SettingsError(f"failed to read model instructions file {candidate}: {exc}") from exc
        trimmed = contents.strip()
        if not trimmed:
            raise SettingsError(f"model instructions file is empty: {candidate}")
        return trimmed
    raw_legacy = settings_data.get("instructions")
    if isinstance(raw_legacy, str) and raw_legacy.strip():
        return raw_legacy
    return None


def _configured_developer_instructions(settings_data: dict[str, Any]) -> str | None:
    raw = settings_data.get("developer_instructions")
    if not isinstance(raw, str):
        return None
    return raw


_VALID_PLAN_MODE_REASONING_EFFORTS = frozenset({"none", "minimal", "low", "medium", "high", "xhigh"})
_VALID_FILE_OPENERS = frozenset({"vscode", "vscode-insiders", "windsurf", "cursor", "none"})
_VALID_MCP_OAUTH_STORES = frozenset({"auto", "file", "keyring", "ephemeral"})
_AUDIO_TOML_KEYS = frozenset({"microphone", "speaker", "microphone_channel"})


def _configured_audio(settings_data: Mapping[str, Any]) -> RealtimeAudioConfig:
    raw = settings_data.get("audio")
    if raw is None:
        return RealtimeAudioConfig()
    if not isinstance(raw, Mapping):
        raise SettingsError("audio configuration section must be a table/object")
    unknown = sorted(set(str(k) for k in raw) - _AUDIO_TOML_KEYS)
    if unknown:
        raise SettingsError(f"audio contains unsupported key(s): {', '.join(unknown)}")
    microphone: str | None = None
    if "microphone" in raw and raw["microphone"] is not None:
        if not isinstance(raw["microphone"], str) or not raw["microphone"].strip():
            raise SettingsError("audio.microphone must be a non-empty string")
        microphone = raw["microphone"].strip()
    speaker: str | None = None
    if "speaker" in raw and raw["speaker"] is not None:
        if not isinstance(raw["speaker"], str) or not raw["speaker"].strip():
            raise SettingsError("audio.speaker must be a non-empty string")
        speaker = raw["speaker"].strip()
    channel: int | tuple[int, ...] | None = None
    if "microphone_channel" in raw and raw["microphone_channel"] is not None:
        raw_ch = raw["microphone_channel"]
        if isinstance(raw_ch, list):
            if not raw_ch:
                raise SettingsError("audio.microphone_channel list cannot be empty")
            channels: list[int] = []
            for item in raw_ch:
                if isinstance(item, bool) or not isinstance(item, int) or item < 1:
                    raise SettingsError("audio.microphone_channel entries must be positive 1-based integers")
                if item not in channels:
                    channels.append(item)
            channel = tuple(channels)
        elif isinstance(raw_ch, bool) or not isinstance(raw_ch, int) or raw_ch < 1:
            raise SettingsError("audio.microphone_channel must be a positive 1-based integer or list")
        else:
            channel = raw_ch
    return RealtimeAudioConfig(microphone=microphone, speaker=speaker, microphone_channel=channel)


def _configured_model_catalog_json(
    settings_data: Mapping[str, Any],
    *,
    cwd: Path | None | object = _CONFIG_CWD_UNSET,
) -> tuple[Path | None, dict[str, Any]]:
    base_dir = cwd.expanduser().resolve() if isinstance(cwd, Path) else STATE_ROOT.resolve()
    try:
        return resolve_custom_model_catalog_from_settings(settings_data, base_dir=base_dir)
    except ValueError as exc:
        raise SettingsError(str(exc)) from exc


def _configured_openai_base_url(settings_data: Mapping[str, Any]) -> str | None:
    if "openai_base_url" not in settings_data or settings_data.get("openai_base_url") is None:
        return None
    raw = settings_data.get("openai_base_url")
    if not isinstance(raw, str) or not raw.strip():
        raise SettingsError("openai_base_url must be a non-empty string")
    return _normalize_openai_base_url(raw.strip())


def _configured_optional_nonempty_str(settings_data: Mapping[str, Any], key: str) -> str | None:
    raw = settings_data.get(key)
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise SettingsError(f"{key} must be a string")
    cleaned = raw.strip()
    return cleaned or None


def _configured_plan_mode_reasoning_effort(settings_data: Mapping[str, Any]) -> str | None:
    raw = settings_data.get("plan_mode_reasoning_effort")
    if raw is None:
        return None
    if not isinstance(raw, str) or raw.strip().lower() not in _VALID_PLAN_MODE_REASONING_EFFORTS:
        raise SettingsError(
            "plan_mode_reasoning_effort must be one of: none, minimal, low, medium, high, xhigh"
        )
    return raw.strip().lower()


def _configured_optional_positive_int(settings_data: Mapping[str, Any], key: str) -> int | None:
    raw = settings_data.get(key)
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 1:
        raise SettingsError(f"{key} must be a positive integer")
    return raw


def _configured_post_turn_compact_percent(settings_data: Mapping[str, Any]) -> int | None:
    raw = settings_data.get("model_post_turn_compact_threshold_percent")
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int) or not (0 <= raw <= 100):
        raise SettingsError("model_post_turn_compact_threshold_percent must be an integer between 0 and 100")
    return raw


def _configured_thread_unload_delay_secs(settings_data: Mapping[str, Any]) -> int:
    raw = settings_data.get("thread_unload_delay_secs", 60)
    if raw is None:
        return 60
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 0:
        raise SettingsError("thread_unload_delay_secs must be a non-negative integer")
    return raw


def _configured_responses_api_metadata(settings_data: Mapping[str, Any]) -> dict[str, str]:
    raw = settings_data.get("responses_api_metadata")
    if raw is None:
        return {}
    if not isinstance(raw, Mapping):
        raise SettingsError("responses_api_metadata must be a table/object of string values")
    result: dict[str, str] = {}
    for k, v in raw.items():
        if len(result) >= 16:
            raise SettingsError("responses_api_metadata may contain at most 16 entries")
        if not isinstance(k, str) or not isinstance(v, str):
            raise SettingsError("responses_api_metadata entries must map strings to strings")
        if not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_.-]{0,63}", k):
            raise SettingsError("responses_api_metadata keys must be short ASCII identifiers")
        if k in RESERVED_METADATA_KEYS and k not in BACKWARD_COMPATIBLE_RESERVED_METADATA_KEYS:
            raise SettingsError("responses_api_metadata contains a reserved key")
        if len(v.encode("utf-8")) > 128:
            raise SettingsError("responses_api_metadata values may contain at most 128 bytes")
        result[k] = v
    return result


def _configured_client_search_provider(settings_data: Mapping[str, Any]) -> str | None:
    tools_cfg = settings_data.get("tools")
    if not isinstance(tools_cfg, Mapping):
        return None
    raw = tools_cfg.get("client_search_provider")
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise SettingsError("tools.client_search_provider must be a string")
    cleaned = raw.strip()
    return cleaned or None


def _configured_mcp_oauth_settings(
    settings_data: Mapping[str, Any],
) -> tuple[str, int | None, str | None]:
    raw_store = settings_data.get("mcp_oauth_credentials_store")
    if raw_store is None:
        store = "auto"
    elif isinstance(raw_store, str) and raw_store.strip().lower() in _VALID_MCP_OAUTH_STORES:
        store = raw_store.strip().lower()
    else:
        raise SettingsError(
            "mcp_oauth_credentials_store must be one of: auto, file, keyring, ephemeral"
        )
    raw_port = settings_data.get("mcp_oauth_callback_port")
    callback_port: int | None = None
    if raw_port is not None:
        if isinstance(raw_port, bool) or not isinstance(raw_port, int) or not (1 <= raw_port <= 65535):
            raise SettingsError("mcp_oauth_callback_port must be an integer between 1 and 65535")
        callback_port = raw_port
    raw_url = settings_data.get("mcp_oauth_callback_url")
    callback_url: str | None = None
    if raw_url is not None:
        if not isinstance(raw_url, str) or "\x00" in raw_url:
            raise SettingsError("mcp_oauth_callback_url must be a valid HTTP(S) URL string")
        cleaned = raw_url.strip()
        if cleaned:
            parsed = urlsplit(cleaned)
            if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
                raise SettingsError("mcp_oauth_callback_url must be a valid HTTP(S) URL")
            try:
                url_port = parsed.port
            except ValueError as exc:
                raise SettingsError(f"mcp_oauth_callback_url has invalid port: {exc}") from exc
            if url_port is not None and callback_port is not None and int(url_port) != callback_port:
                raise SettingsError(
                    f"mcp_oauth_callback_url port {url_port} conflicts with mcp_oauth_callback_port {callback_port}"
                )
            callback_url = cleaned
    return store, callback_port, callback_url


def _configured_optional_path(settings_data: Mapping[str, Any], key: str) -> Path | None:
    raw = settings_data.get(key)
    if raw is None:
        return None
    if not isinstance(raw, str) or not raw.strip():
        raise SettingsError(f"{key} must be a non-empty path string")
    return Path(raw.strip()).expanduser().resolve()


def _configured_file_opener(settings_data: Mapping[str, Any]) -> str:
    raw = settings_data.get("file_opener")
    if raw is None:
        return "vscode"
    if not isinstance(raw, str) or raw.strip().lower() not in _VALID_FILE_OPENERS:
        raise SettingsError(
            "file_opener must be one of: vscode, vscode-insiders, windsurf, cursor, none"
        )
    return raw.strip().lower()


def _configured_notify(settings_data: Mapping[str, Any]) -> tuple[str, ...]:
    raw = settings_data.get("notify")
    if raw is None:
        return ()
    if not isinstance(raw, (list, tuple)) or any(not isinstance(item, str) for item in raw):
        raise SettingsError("notify must be an array of command argument strings")
    argv = tuple(item for item in raw if item)
    return argv


def _scoped_vault_name(provider: str, base_url: str) -> str:
    scope = _provider_key_scope(base_url)
    if not scope:
        return ""
    prefix = {
        "anthropic": "ANTHROPIC_API_KEY",
        "custom": "CUSTOM_API_KEY",
        "openai": "OPENAI_API_KEY",
    }.get(provider, "OPENAI_API_KEY")
    return f"{prefix}_{scope}"


def _provider_api_key(provider: str) -> str:
    provider = _normalize_provider(provider)
    if provider == "anthropic":
        return _provider_api_key_for_base_url("anthropic", os.getenv("ANTHROPIC_BASE_URL", ""))
    if provider == "custom":
        return _custom_provider_api_key(os.getenv("CUSTOM_BASE_URL", ""))
    return _provider_api_key_for_base_url("openai", os.getenv("OPENAI_BASE_URL", ""))


def _merge_unique(values: list[str], required: list[str]) -> list[str]:
    merged: list[str] = []
    for value in [*values, *required]:
        item = str(value).strip()
        if item and item not in merged:
            merged.append(item)
    return merged


def _coerce_nonnegative_int(value: Any, default: int) -> int:
    if isinstance(value, bool):
        return max(0, int(default))
    try:
        return max(0, int(value))
    except (TypeError, ValueError, OverflowError):
        return max(0, int(default))


def _coerce_nonnegative_float(value: Any, default: float) -> float:
    if isinstance(value, bool):
        return max(0.0, float(default))
    try:
        parsed = float(value)
    except (TypeError, ValueError, OverflowError):
        return max(0.0, float(default))
    if not math.isfinite(parsed):
        return max(0.0, float(default))
    return max(0.0, parsed)


def _configured_string_list(
    value: Any,
    default: list[str],
    *,
    field_name: str,
) -> list[str]:
    """Read a user configuration array without silently stringifying bad data."""

    if value is None:
        return list(default)
    return normalize_string_array(
        value,
        field_name=field_name,
        source=SETTINGS_FILE,
    )


_SUPPORTED_AGENT_MODES = {"react", "auto"}


def _normalize_agent_mode(value: Any) -> str:
    mode = str(value or "react").strip().lower() or "react"
    return mode if mode in _SUPPORTED_AGENT_MODES else "react"


def provider_reasoning_effort_levels(
    provider: str,
    section: dict[str, Any] | None,
) -> tuple[str, ...]:
    """Return the selected model's provider-declared efforts in catalog order."""

    raw_provider = str(provider or "").strip().lower()
    if raw_provider not in BUILTIN_PROVIDERS and isinstance(section, dict) and section.get("provider"):
        normalized = _normalize_provider(str(section.get("provider") or "custom"))
    else:
        normalized = _normalize_provider(provider)
    data = section if isinstance(section, dict) else {}
    default_wire_api = (
        "anthropic"
        if normalized == "anthropic"
        else "responses"
        if normalized == "openai"
        else "chat"
    )
    wire_api = str(data.get("wire_api") or default_wire_api).strip().lower()
    if normalized != "anthropic":
        wire_api = normalize_custom_wire_api(
            str(data.get("base_url") or ""),
            wire_api,
            default_wire_api,
        )
    else:
        wire_api = _normalize_wire_api(wire_api, default_wire_api)
    from backend.llm.reasoning_effort import reasoning_effort_levels

    model = str(data.get("model") or "")
    declared = get_provider_model_metadata(data, model)["reasoning_effort_levels"]

    return reasoning_effort_levels(
        model,
        wire_api,
        declared,
    )


def active_provider_reasoning_effort_levels(
    payload: dict[str, Any] | None = None,
) -> tuple[str, ...]:
    settings_payload = payload if isinstance(payload, dict) else get_llm_settings_payload()
    active_id = str(settings_payload.get("active_provider_id") or settings_payload.get("provider") or get_llm_provider()).strip()
    profiles = settings_payload.get("provider_profiles")
    if isinstance(profiles, Mapping) and active_id in profiles and isinstance(profiles[active_id], Mapping):
        section = dict(profiles[active_id])
        return provider_reasoning_effort_levels(
            str(section.get("provider") or "custom"),
            section,
        )
    provider = str(settings_payload.get("provider") or get_llm_provider()).strip()
    section = settings_payload.get(_normalize_provider(provider))
    return provider_reasoning_effort_levels(
        provider,
        section if isinstance(section, dict) else None,
    )


def _update_settings_json(mutator: Callable[[dict[str, Any]], None], *, settings_file: Path | None = None) -> dict[str, Any]:
    """Apply one read-modify-write transaction to the user settings layer."""

    with _SETTINGS_WRITE_LOCK:
        target = settings_file if settings_file is not None else SETTINGS_FILE
        with file_mutation_locks([target]):
            target_args = {} if settings_file is None else {"settings_file": target}
            settings_data = _load_settings_json(**target_args)
            mutator(settings_data)
            _write_settings_json(settings_data, **target_args)
            return settings_data




def _history_entry_matches_delete(entry: dict[str, Any], target: dict[str, Any]) -> bool:
    entry_identity = _history_profile_identity(
        str(entry.get("provider") or ""),
        str(entry.get("base_url") or ""),
        str(entry.get("wire_api") or ""),
    )
    target_identity = _history_profile_identity(
        str(target.get("provider") or ""),
        str(target.get("base_url") or ""),
        str(target.get("wire_api") or ""),
    )
    return entry_identity == target_identity


def _history_replacement(
    settings_data: dict[str, Any],
    profiles: dict[str, dict[str, Any]],
    profile_id: str,
    payload: dict[str, Any],
) -> tuple[str, dict[str, Any]]:
    # Desktop 26.1218.51550 WX8l.k -> xAQI.I: validate the current owner and
    # replacement in the same transaction that removes the selected gateway.
    replacement_id = str(payload["replacement_profile_id"] or "").strip().lower()
    if not is_valid_provider_profile_id(profile_id) or profile_id not in profiles:
        raise SettingsError("Deleting the default provider requires its saved profile ID.")
    if (not is_valid_provider_profile_id(replacement_id) or replacement_id == profile_id
            or replacement_id not in profiles):
        raise SettingsError("Choose another saved provider profile as the replacement.")

    # Projection can synthesize cards from history or legacy slots. Only
    # writable saved profiles may participate in a destructive switch.
    target = profiles[profile_id]
    replacement = profiles[replacement_id]
    for entry in (target, replacement):
        if (not _has_meaningful_provider_config(entry)
                or _normalize_provider(str(entry.get("provider") or "custom")) not in {"custom", "openai", "anthropic"}):
            raise SettingsError("The saved provider profile is not available for this switch.")
    if get_active_provider_id(settings_data) != profile_id or get_active_provider_id() != profile_id:
        raise SettingsError("The default provider changed. Refresh settings before deleting it.")
    target_provider = _normalize_provider(str(target.get("provider") or "custom"))
    expected = _history_identity(target_provider, str(target.get("base_url") or ""), str(target.get("wire_api") or ""))
    supplied = _history_identity(
        target_provider, str(payload.get("base_url") or expected[1]), str(payload.get("wire_api") or expected[2]),
    )
    if (get_llm_provider(settings_data) != target_provider or supplied != expected
            or str(payload.get("provider") or target_provider).strip().lower() not in {profile_id, target_provider}
            or (payload.get("model") and str(payload["model"]).strip() != str(target.get("model") or "").strip())):
        raise SettingsError("The selected provider changed. Refresh settings before deleting it.")

    provider = _normalize_provider(str(replacement.get("provider") or "custom"))
    validate_provider_base_url(
        str(replacement.get("base_url") or ""), required=provider == "custom" and replacement.get("aws") is None,
    )
    model = replacement.get("model")
    if not isinstance(model, str) or not model.strip() or model.strip().startswith("__draft_model_"):
        raise SettingsError("Choose a replacement provider with a configured model.")
    if provider == "anthropic" and _normalize_wire_api(str(replacement.get("wire_api") or ""), "anthropic") != "anthropic":
        raise SettingsError("Invalid Anthropic replacement transport.")
    # Use the same normalized, credential-free slot as profile_mode=activate.
    section = _normalize_provider_profile_section(
        provider, replacement, profile_id=replacement_id, resolve_credentials=False,
    )
    return replacement_id, _serialize_stored_profile(provider, section)


@_serialized_settings_update
def delete_llm_provider_history(
    payload: dict[str, Any],
    *,
    after_publish: Callable[[], None] | None = None,
    revoked_endpoints: list[str] | None = None,
) -> dict[str, Any]:
    settings_data = _load_settings_json()
    llm_data = settings_data.setdefault("llm", {})
    raw_history = llm_data.get("provider_history", [])
    if not isinstance(raw_history, list):
        raw_history = []
    raw_profiles = llm_data.get("provider_profiles", {})
    profiles = (
        {
            str(pid).strip().lower(): dict(entry)
            for pid, entry in raw_profiles.items()
            if isinstance(entry, dict) and str(pid).strip()
        }
        if isinstance(raw_profiles, dict)
        else {}
    )

    profile_id = str(payload.get("profile_id") or "").strip().lower()
    replacement = None
    if "replacement_profile_id" in payload:
        try:
            replacement = _history_replacement(settings_data, profiles, profile_id, payload)
        except (TypeError, ValueError) as exc:
            raise SettingsError("Invalid saved provider configuration.") from exc
    raw_provider = str(payload.get("provider") or "custom").strip()
    if raw_provider.lower() in profiles:
        if not profile_id:
            profile_id = raw_provider.lower()
        if profile_id not in profiles:
            raise SettingsError("Saved provider configuration was not found.")
        provider = _normalize_provider(str(profiles[profile_id].get("provider") or "custom"))
    elif profile_id in profiles:
        provider = _normalize_provider(str(profiles[profile_id].get("provider") or raw_provider or "custom"))
    else:
        provider = _normalize_provider(raw_provider or "custom")

    base_url = str(payload.get("base_url") or "").strip()
    provider_id = str(payload.get("provider_id") or "").strip()
    model = str(payload.get("model") or "").strip()
    wire_api = str(
        payload.get("wire_api")
        or ("anthropic" if provider == "anthropic" else "responses" if provider == "openai" else "chat")
    ).strip()
    if not (profile_id or base_url or provider_id or model):
        raise SettingsError("Provider history deletion requires base_url, provider_id, or model.")

    target = {
        "provider": provider,
        "base_url": base_url,
        "wire_api": wire_api,
        "provider_id": provider_id,
        "model": model,
        "profile_id": profile_id,
    }
    target_profile = profiles.get(profile_id) if profile_id else None
    target_scope = _provider_key_scope(
        base_url or str((target_profile or {}).get("base_url") or "")
    )

    next_history: list[dict[str, Any]] = []
    removed_history: list[dict[str, Any]] = []
    # Older built-in history rows use the provider name as their ID. Every
    # other supplied ID must still identify a card under the settings lock.
    has_explicit_profile_target = bool(profile_id and profile_id != provider)
    if has_explicit_profile_target and target_profile is None and not any(
        isinstance(entry, dict) and str(entry.get("profile_id") or "").strip().lower() == profile_id
        for entry in raw_history
    ):
        # Legacy slots can have a projected ID before their first save. Never
        # downgrade a stale ID to an endpoint-wide delete of its siblings.
        target_profile = get_provider_profiles(settings_data, resolve_credentials=False).get(profile_id)
        if (target_profile is None or target_profile["provider"] != provider
                or _provider_key_scope(target_profile["base_url"]) != target_scope):
            raise SettingsError("Saved provider configuration was not found.")
    for entry in raw_history:
        if not isinstance(entry, dict):
            continue
        entry_pid = str(entry.get("profile_id") or "").strip().lower()
        if has_explicit_profile_target:
            matched = entry_pid == profile_id or (
                not entry_pid
                and target_profile is not None
                and _normalize_provider(str(entry.get("provider") or provider)) == provider
                and _provider_key_scope(str(entry.get("base_url") or "")) == target_scope
                and bool(target_scope)
            )
        else:
            matched = _history_entry_matches_delete(entry, target)
        if matched:
            removed_history.append(entry)
        else:
            next_history.append(entry)

    removed_profiles: dict[str, dict[str, Any]] = {}
    if has_explicit_profile_target and profile_id in profiles:
        removed_profiles[profile_id] = profiles.pop(profile_id)
    elif not has_explicit_profile_target:
        removed_pids = {
            str(entry.get("profile_id") or "").strip().lower()
            for entry in removed_history
            if str(entry.get("profile_id") or "").strip()
        }
        for pid in list(profiles):
            entry = profiles[pid]
            entry_provider = str(entry.get("provider") or "custom").strip().lower()
            entry_scope = _provider_key_scope(str(entry.get("base_url") or ""))
            if pid in removed_pids or (
                entry_provider == provider
                and (
                    (target_scope and entry_scope == target_scope)
                    or (not target_scope and model and str(entry.get("model") or "").strip() == model)
                )
            ):
                removed_profiles[pid] = profiles.pop(pid)

    removed_slots: list[dict[str, Any]] = []
    active_custom_id = str(llm_data.get("active_custom_provider_id") or "").strip().lower()
    raw_custom_slot = llm_data.get("custom")
    custom_slot_matches = (
        provider == "custom"
        and isinstance(raw_custom_slot, dict)
        and (
            (has_explicit_profile_target and active_custom_id == profile_id)
            or (
                bool(target_scope)
                and _provider_key_scope(str(raw_custom_slot.get("base_url") or "")) == target_scope
                and (not has_explicit_profile_target or not active_custom_id or active_custom_id in removed_profiles)
            )
        )
    )
    if (has_explicit_profile_target and active_custom_id == profile_id) or custom_slot_matches:
        if (
            not str(llm_data.get("legacy_custom_provider_id") or "").strip()
            and isinstance(raw_custom_slot, dict)
            and _has_meaningful_provider_config(raw_custom_slot)
        ):
            llm_data["legacy_custom_provider_id"] = (
                active_custom_id
                or profile_id
                or legacy_provider_profile_id("custom", str(raw_custom_slot.get("base_url") or ""))
            )
        llm_data["active_custom_provider_id"] = ""
        if isinstance(raw_custom_slot, dict):
            removed_slots.append({"provider": "custom", "profile_id": active_custom_id or profile_id, **raw_custom_slot})
        llm_data.pop("custom", None)

    active_builtin_profile = str(llm_data.get("active_provider_profile_id") or "").strip().lower()
    if active_builtin_profile and active_builtin_profile in removed_profiles:
        llm_data["active_provider_profile_id"] = ""
        llm_data.pop(provider, None)

    if str(llm_data.get("provider") or "").strip().lower() in removed_profiles:
        llm_data["provider"] = provider

    if not removed_history and not removed_profiles and not removed_slots:
        raise SettingsError("Saved provider configuration was not found.")

    llm_data["provider_history"] = next_history[:16]
    if profiles:
        llm_data["provider_profiles"] = profiles
    else:
        llm_data.pop("provider_profiles", None)

    if replacement is not None:
        # A directly selected profile can lack a legacy custom slot. Preserve
        # its identity so older conversations cannot drift to the last card.
        if provider == "custom" and not str(llm_data.get("legacy_custom_provider_id") or "").strip():
            llm_data["legacy_custom_provider_id"] = profile_id
        replacement_id, section = replacement
        next_provider = section["provider"]
        llm_data["provider"] = next_provider
        llm_data[next_provider] = section
        if next_provider == "custom":
            llm_data["active_custom_provider_id"] = replacement_id
            llm_data.pop("active_provider_profile_id", None)
        else:
            llm_data["active_provider_profile_id"] = replacement_id
        load_llm_settings(settings_data)
        _upsert_llm_history(settings_data, next_provider, section, profile_id=replacement_id)

    credential_changes: dict[str, Any] = {}
    scope_changes: list[Any] = []
    if bool(payload.get("clear_api_key", True)):
        retained_text_scopes: set[tuple[str, str]] = set()
        retained_image_scopes: set[tuple[str, str]] = set()

        def _record_retained(entry_map: Mapping[str, Any], default_provider: str) -> None:
            try:
                p = _normalize_provider(str(entry_map.get("provider") or default_provider))
            except SettingsError:
                return
            t_scope = _provider_key_scope(str(entry_map.get("base_url") or ""))
            if t_scope:
                retained_text_scopes.add((p, t_scope))
            i_url = str(entry_map.get("image_base_url") or "").strip()
            if i_url:
                retained_image_scopes.add((p, _provider_key_scope(i_url)))

        for entry in next_history:
            if isinstance(entry, dict):
                _record_retained(entry, provider)
        for entry in profiles.values():
            _record_retained(entry, provider)
        for slot_name in ("openai", "anthropic", "custom"):
            slot_val = llm_data.get(slot_name)
            if isinstance(slot_val, dict) and _has_meaningful_provider_config(slot_val):
                _record_retained(slot_val, slot_name)

        removed_records: list[tuple[str, str, str, str]] = []
        for entry in removed_history:
            removed_records.append((
                _normalize_provider(str(entry.get("provider") or provider)),
                str(entry.get("profile_id") or "").strip().lower(),
                str(entry.get("base_url") or base_url).strip(),
                str(entry.get("image_base_url") or "").strip(),
            ))
        for pid, entry in removed_profiles.items():
            removed_records.append((
                _normalize_provider(str(entry.get("provider") or provider)),
                pid,
                str(entry.get("base_url") or base_url).strip(),
                str(entry.get("image_base_url") or "").strip(),
            ))
        for entry in removed_slots:
            removed_records.append((
                _normalize_provider(str(entry.get("provider") or provider)),
                str(entry.get("profile_id") or "").strip().lower(),
                str(entry.get("base_url") or base_url).strip(),
                str(entry.get("image_base_url") or "").strip(),
            ))

        seen_text_deletions: set[tuple[str, str]] = set()
        seen_image_deletions: set[tuple[str, str]] = set()
        for entry_provider, entry_pid, entry_base_url, image_base_url in removed_records:
            if replacement is not None and entry_pid == profile_id:
                # A restarted process may only have vault entries. Look up the
                # removed card's exact keys, never a sibling on the same URL.
                names = list(_profile_vault_names(entry_pid, entry_base_url))
                if image_base_url:
                    names.extend(_profile_vault_names(entry_pid, image_base_url, image=True))
                header = _sensitive_headers_vault_name(entry_provider, entry_base_url, profile_id=entry_pid)
                for name in [*names, header]:
                    if name not in credential_changes and (os.getenv(name) is not None or _vault_api_key(name)):
                        credential_changes[name] = (None, "", "provider_auth" if name == header else "")
            elif is_valid_provider_profile_id(entry_pid):
                credential_changes.update(_profile_vault_deletions(entry_pid, entry_base_url, image=False))
                if image_base_url:
                    credential_changes.update(_profile_vault_deletions(entry_pid, image_base_url, image=True))
                header = _sensitive_headers_vault_name(entry_provider, entry_base_url, profile_id=entry_pid)
                if header not in credential_changes and _vault_api_key(header):
                    credential_changes[header] = (None, "", "provider_auth")

            text_key = (entry_provider, _provider_key_scope(entry_base_url))
            if text_key not in retained_text_scopes and text_key not in seen_text_deletions:
                seen_text_deletions.add(text_key)
                changes, scopes = _credential_deletions(entry_provider, entry_base_url)
                credential_changes.update(changes)
                scope_changes.extend(scopes)
                if revoked_endpoints is not None and (changes or is_valid_provider_profile_id(entry_pid)):
                    from backend.config_providers import _effective_provider_endpoint

                    endpoint = _effective_provider_endpoint(entry_provider, entry_base_url)
                    if endpoint and endpoint not in revoked_endpoints:
                        revoked_endpoints.append(endpoint)
            elif revoked_endpoints is not None and is_valid_provider_profile_id(entry_pid):
                from backend.config_providers import _effective_provider_endpoint

                endpoint = _effective_provider_endpoint(entry_provider, entry_base_url)
                if endpoint and endpoint not in revoked_endpoints:
                    revoked_endpoints.append(endpoint)

            if image_base_url:
                image_key = (entry_provider, _provider_key_scope(image_base_url))
                if image_key not in retained_image_scopes and image_key not in seen_image_deletions:
                    seen_image_deletions.add(image_key)
                    changes, scopes = _credential_deletions(entry_provider, image_base_url, image=True)
                    credential_changes.update(changes)
                    scope_changes.extend(scopes)
                    if revoked_endpoints is not None and changes and image_base_url not in revoked_endpoints:
                        revoked_endpoints.append(image_base_url)

    return _commit_credential_changes(credential_changes, scope_changes, settings_data, after_publish)


def resolve_provider_api_key_for_base_url(provider: str, base_url: str) -> str:
    normalized = _normalize_provider(provider)
    return _provider_api_key_for_base_url(normalized, base_url)


def resolve_provider_image_api_key_for_base_url(provider: str, base_url: str) -> str:
    """Resolve only the independent Images API key for one endpoint scope.

    Image credentials deliberately use a separate vault namespace from the
    text provider key.  Exposing this narrow resolver lets unsaved connection
    checks use an already stored image key without ever borrowing a key from a
    different provider profile or returning the secret to the frontend.
    """

    normalized = _normalize_provider(provider)
    return _image_api_key_for_base_url(normalized, base_url)


def get_config_requirements():
    return load_config_layer_stack().requirements


@_serialized_settings_update
def add_permission_content_rule(rule: str, *, deny: bool = False) -> list[str]:
    """Append a Tool(content) permission rule to settings.json and persist it.

    Used by the approval dialog's "always allow/deny this" action. Because the
    runtime PermissionChecker is rebuilt from ``load_config().permissions`` on
    each use, the saved rule takes effect on the next tool call. Returns the
    updated rule list.
    """
    rule = str(rule or "").strip()
    if not rule:
        return []
    # Never persist a broad shell-wrapper rule generated by a client.  The
    # content matcher is intentionally conservative, but rejecting it here
    # also protects older clients/runtimes that may not share that matcher.
    from backend.permissions.content_rules import (
        command_prefix_uses_unsafe_wrapper,
        parse_content_rule,
    )

    parsed_rule = parse_content_rule(rule)
    if parsed_rule is None:
        raise ValueError("Invalid permission content rule")
    if parsed_rule.tool_glob in {"run_command", "terminal_*"} and parsed_rule.content:
        command_prefix = parsed_rule.content.removesuffix(":*").strip()
        if command_prefix_uses_unsafe_wrapper(command_prefix):
            raise ValueError("Refusing a permanent permission rule for a shell or command wrapper")
    settings_data = _load_settings_json()
    perms = settings_data.setdefault("permissions", {})
    key = "content_deny_rules" if deny else "content_allow_rules"
    rules = [str(r) for r in perms.get(key, []) if str(r).strip()]
    if rule in rules:
        return rules  # already present — no write needed
    rules.append(rule)
    perms[key] = rules
    _write_settings_json(settings_data)
    return rules


def _resolve_bool_setting(
    settings_data: Mapping[str, Any],
    key: str,
    env_name: str,
    *,
    default: bool = False,
) -> bool:
    value = settings_data.get(key, default)
    if type(value) is not bool:
        raise SettingsError(f"{key} must be a boolean")
    raw_env = os.environ.get(env_name)
    if raw_env is not None:
        normalized = raw_env.strip().lower()
        if normalized in {"1", "true", "yes", "on"}:
            return True
        if normalized in {"0", "false", "no", "off"}:
            return False
    return value


def load_config(*, cwd: Path | None | object = _CONFIG_CWD_UNSET, resolve_credentials: bool = True) -> AppConfig:
    """Load effective config; metadata consumers leave credentials at execution."""
    network_policy = application_network_policy()
    config_layer_stack = load_config_layer_stack(cwd=cwd)
    settings_data = config_layer_stack.effective_config()
    mcp_grace = settings_data.get("mcp_optional_startup_grace_ms", 1000)
    if type(mcp_grace) is not int or not 0 <= mcp_grace <= (1 << 64) - 1:
        raise SettingsError("mcp_optional_startup_grace_ms must be a non-negative integer")
    mcp_non_prefixed = _resolve_bool_setting(
        settings_data, "mcp_non_prefixed_tool_names", "MINICODE_MCP_NON_PREFIXED_TOOL_NAMES"
    )
    retain_client_dev = _resolve_bool_setting(
        settings_data, "retain_client_developer_messages", "MINICODE_RETAIN_CLIENT_DEVELOPER_MESSAGES"
    )
    enable_req_compression = _resolve_bool_setting(
        settings_data, "enable_request_compression", "MINICODE_ENABLE_REQUEST_COMPRESSION"
    )
    guardian_denial_reconsideration = _resolve_bool_setting(
        settings_data, "guardian_denial_reconsideration", "MINICODE_GUARDIAN_DENIAL_RECONSIDERATION"
    )
    image_resize_notice = _resolve_bool_setting(
        settings_data, "image_resize_notice", "MINICODE_IMAGE_RESIZE_NOTICE"
    )
    subagent_clear_inherited_context_window = _resolve_bool_setting(
        settings_data,
        "subagent_clear_inherited_context_window",
        "MINICODE_SUBAGENT_CLEAR_INHERITED_CONTEXT_WINDOW",
    )
    mcp_lazy_startup = _resolve_bool_setting(
        settings_data, "mcp_lazy_startup", "MINICODE_MCP_LAZY_STARTUP"
    )
    enable_shell_snapshot = _resolve_bool_setting(
        settings_data, "enable_shell_snapshot", "MINICODE_ENABLE_SHELL_SNAPSHOT"
    )
    enable_network_credential_masking = _resolve_bool_setting(
        settings_data,
        "enable_network_credential_masking",
        "MINICODE_ENABLE_NETWORK_CREDENTIAL_MASKING",
    )
    include_environment_context = _resolve_bool_setting(
        settings_data,
        "include_environment_context",
        "MINICODE_INCLUDE_ENVIRONMENT_CONTEXT",
        default=True,
    )
    include_environment_context_time = _resolve_bool_setting(
        settings_data,
        "include_environment_context_time",
        "MINICODE_INCLUDE_ENVIRONMENT_CONTEXT_TIME",
        default=True,
    )
    include_permissions_instructions = _resolve_bool_setting(
        settings_data,
        "include_permissions_instructions",
        "MINICODE_INCLUDE_PERMISSIONS_INSTRUCTIONS",
        default=True,
    )
    include_collaboration_mode_instructions = _resolve_bool_setting(
        settings_data,
        "include_collaboration_mode_instructions",
        "MINICODE_INCLUDE_COLLABORATION_MODE_INSTRUCTIONS",
        default=True,
    )
    include_apps_instructions = _resolve_bool_setting(
        settings_data,
        "include_apps_instructions",
        "MINICODE_INCLUDE_APPS_INSTRUCTIONS",
        default=True,
    )
    update_plan_enabled = _resolve_bool_setting(
        settings_data,
        "update_plan_enabled",
        "MINICODE_UPDATE_PLAN_ENABLED",
        default=True,
    )
    review_model = _configured_optional_nonempty_str(settings_data, "review_model")
    plan_mode_reasoning_effort = _configured_plan_mode_reasoning_effort(settings_data)
    model_post_turn_compact_threshold_percent = _configured_post_turn_compact_percent(settings_data)
    tool_output_token_limit = _configured_optional_positive_int(settings_data, "tool_output_token_limit")
    thread_unload_delay_secs = _configured_thread_unload_delay_secs(settings_data)
    responses_api_metadata = _configured_responses_api_metadata(settings_data)
    oss_provider = _configured_optional_nonempty_str(settings_data, "oss_provider")
    client_search_provider = _configured_client_search_provider(settings_data)
    mcp_oauth_credentials_store, mcp_oauth_callback_port, mcp_oauth_callback_url = _configured_mcp_oauth_settings(
        settings_data
    )
    sqlite_home = _configured_optional_path(settings_data, "sqlite_home")
    log_dir = _configured_optional_path(settings_data, "log_dir")
    allow_symlinked_codex_home = _resolve_bool_setting(
        settings_data,
        "allow_symlinked_codex_home",
        "MINICODE_ALLOW_SYMLINKED_CODEX_HOME",
        default=False,
    )
    file_opener = _configured_file_opener(settings_data)
    hide_agent_reasoning = _resolve_bool_setting(
        settings_data, "hide_agent_reasoning", "MINICODE_HIDE_AGENT_REASONING", default=False
    )
    show_raw_agent_reasoning = _resolve_bool_setting(
        settings_data, "show_raw_agent_reasoning", "MINICODE_SHOW_RAW_AGENT_REASONING", default=False
    )
    suppress_unstable_features_warning = _resolve_bool_setting(
        settings_data,
        "suppress_unstable_features_warning",
        "MINICODE_SUPPRESS_UNSTABLE_FEATURES_WARNING",
        default=False,
    )
    check_for_update_on_startup = _resolve_bool_setting(
        settings_data,
        "check_for_update_on_startup",
        "MINICODE_CHECK_FOR_UPDATE_ON_STARTUP",
        default=True,
    )
    default_permissions = _configured_optional_nonempty_str(settings_data, "default_permissions")
    active_permission_profile = (
        dict(settings_data["active_permission_profile"])
        if isinstance(settings_data.get("active_permission_profile"), Mapping)
        else None
    )
    if default_permissions is not None and active_permission_profile is None:
        resolved_profile = config_layer_stack.resolve_permission_profile(default_permissions)
        if isinstance(resolved_profile, Mapping):
            active_permission_profile = {"id": default_permissions, **resolved_profile}
    model_catalog_json, custom_model_catalog = _configured_model_catalog_json(settings_data, cwd=cwd)
    openai_base_url = _configured_openai_base_url(settings_data)
    audio_cfg = _configured_audio(settings_data)
    from backend.agent.guardian.config import AutoReviewConfig
    from backend.agent.otlp_exporter import parse_otel_config
    from backend.plugins.policy import parse_marketplace_configs, parse_plugin_configs
    from backend.services.computer_use_settings import resolve_computer_use_policy
    from backend.tools.browser_approval import BrowserUsePolicyConfig, _merge_browser_policy

    try:
        auto_review_cfg = AutoReviewConfig.from_mapping(settings_data.get("auto_review"))
        browser_use_cfg = BrowserUsePolicyConfig.from_mapping(settings_data.get("browser_use"))
        req_raw = getattr(getattr(config_layer_stack, "requirements", None), "raw", None)
        if isinstance(req_raw, Mapping) and req_raw.get("browser_use") is not None:
            browser_use_cfg = _merge_browser_policy(
                browser_use_cfg,
                BrowserUsePolicyConfig.from_mapping(req_raw.get("browser_use")),
            )
        computer_use_cfg = resolve_computer_use_policy(config_layer_stack)
        otel_cfg = parse_otel_config(settings_data.get("otel"))
        plugin_configs = parse_plugin_configs(settings_data.get("plugins"))
        marketplace_configs = parse_marketplace_configs(settings_data.get("marketplaces"))
    except ValueError as exc:
        raise SettingsError(str(exc)) from exc
    feature_flags = load_feature_flags(
        config_layer_stack.effective_config(apply_requirements=False),
        requirements=config_layer_stack.requirements,
    )

    # LLM provider credentials and request headers are optional request material.
    # load_llm_settings raises only for contradictory provider configuration;
    # those errors must remain visible instead of being replaced with an empty
    # provider that silently changes the runtime boundary.
    llm_settings_data = settings_data
    resolve_provider = getattr(config_layer_stack, "resolve_configured_provider", None)
    layer_provider = resolve_provider() if callable(resolve_provider) else None
    if not layer_provider and oss_provider:
        raw_llm_tbl = settings_data.get("llm") if isinstance(settings_data.get("llm"), Mapping) else {}
        if not str(raw_llm_tbl.get("provider") or "").strip() and not str(settings_data.get("model_provider") or "").strip():
            layer_provider = oss_provider
    if layer_provider:
        raw_llm_tbl = settings_data.get("llm") if isinstance(settings_data.get("llm"), Mapping) else {}
        if str(raw_llm_tbl.get("provider") or "").strip() != layer_provider:
            llm_settings_data = dict(settings_data)
            llm_copy = dict(raw_llm_tbl)
            llm_copy["provider"] = layer_provider
            llm_settings_data["llm"] = llm_copy
    resolved_provider = get_llm_provider(llm_settings_data)
    resolved_cwd = cwd if isinstance(cwd, Path) else STATE_ROOT
    with scoped_custom_model_catalog(custom_model_catalog):
        if resolved_provider == "gcp" or resolved_provider in {"ollama", "lmstudio"} or resolved_provider.lower() not in BUILTIN_PROVIDERS:
            llm = load_llm_settings(llm_settings_data, resolve_credentials=resolve_credentials, cwd=resolved_cwd)
        else:
            llm = (load_llm_settings(llm_settings_data) if resolve_credentials
                   else load_llm_settings(llm_settings_data, resolve_credentials=False))
    if llm.enable_request_compression != enable_req_compression:
        llm = replace(llm, enable_request_compression=enable_req_compression)
    if responses_api_metadata:
        llm = replace(llm, responses_api_metadata=tuple(responses_api_metadata.items()))

    permissions = permission_settings_from_config(settings_data)
    if permissions.approval_policy is not None:
        config_layer_stack.requirements.ensure_approval_policy(permissions.approval_policy)

    # Agent 参数来自 settings.json
    raw_agent_data = settings_data.get("agent", {})
    agent_data = raw_agent_data if isinstance(raw_agent_data, Mapping) else {}
    if "fallback_providers" in agent_data:
        raise SettingsError(
            "agent.fallback_providers is no longer supported; MiniCode runs "
            "one explicitly selected provider per agent session"
        )
    raw_stream_retryable = agent_data.get(
        "stream_retryable_substrings",
        AgentSettings.stream_retryable_substrings,
    )
    if isinstance(raw_stream_retryable, str):
        raw_stream_retryable = [item.strip() for item in raw_stream_retryable.split(",")]
    elif not isinstance(raw_stream_retryable, (list, tuple, set)):
        raw_stream_retryable = []

    max_iterations = _coerce_nonnegative_int(agent_data.get("max_iterations"), AgentSettings.max_iterations)
    max_tool_calls = _coerce_nonnegative_int(agent_data.get("max_tool_calls"), AgentSettings.max_tool_calls)
    max_turn_tokens = _coerce_nonnegative_int(agent_data.get("max_turn_tokens"), AgentSettings.max_turn_tokens)
    max_turn_cost_usd = _coerce_nonnegative_float(agent_data.get("max_turn_cost_usd"), AgentSettings.max_turn_cost_usd)
    max_turn_seconds = _coerce_nonnegative_float(agent_data.get("max_turn_seconds"), AgentSettings.max_turn_seconds)
    agent = AgentSettings(
        max_iterations=max_iterations,
        max_tool_calls=max_tool_calls,
        turn_error_budget=_coerce_nonnegative_int(
            agent_data.get("turn_error_budget"), AgentSettings.turn_error_budget
        ),
        max_turn_tokens=max_turn_tokens,
        max_turn_cost_usd=max_turn_cost_usd,
        max_turn_seconds=max_turn_seconds,
        compaction_keep_recent_tokens=_coerce_nonnegative_int(
            agent_data.get("compaction_keep_recent_tokens"), 20_000
        ),
        time_based_microcompact_enabled=coerce_feature_bool(
            agent_data.get("time_based_microcompact_enabled"), False
        ),
        time_based_microcompact_gap_threshold_minutes=max(
            1,
            _coerce_nonnegative_int(
                agent_data.get(
                    "time_based_microcompact_gap_threshold_minutes",
                    agent_data.get("time_based_microcompact_gap_minutes"),
                ),
                60,
            ),
        ),
        time_based_microcompact_keep_recent=max(
            1,
            _coerce_nonnegative_int(
                agent_data.get("time_based_microcompact_keep_recent"), 5
            ),
        ),
        agent_mode=_normalize_agent_mode(agent_data.get("agent_mode", "react")),
        code_mode_only=None,
        live_text_streaming=coerce_feature_bool(agent_data.get("live_text_streaming", True), True),
        stream_timeout_seconds=_coerce_nonnegative_float(
            agent_data.get("stream_timeout_seconds"),
            (
                float(llm.stream_idle_timeout_ms) / 1000.0
                if llm.stream_idle_timeout_ms is not None and llm.stream_idle_timeout_ms > 0
                else AgentSettings.stream_timeout_seconds
            ),
        ),
        first_byte_timeout_seconds=_coerce_nonnegative_float(
            agent_data.get("first_byte_timeout_seconds"), AgentSettings.first_byte_timeout_seconds
        ),
        stream_max_attempts=_coerce_nonnegative_int(
            agent_data.get("stream_max_attempts"),
            (
                int(llm.stream_max_retries)
                if llm.stream_max_retries is not None
                else AgentSettings.stream_max_attempts
            ),
        ),
        stream_retry_delay_seconds=_coerce_nonnegative_float(
            agent_data.get("stream_retry_delay_seconds"), AgentSettings.stream_retry_delay_seconds
        ),
        stream_connection_retries_enabled=coerce_feature_bool(
            agent_data.get("stream_connection_retries_enabled", True), True
        ),
        stream_retryable_substrings=tuple(
            str(item).strip()
            for item in raw_stream_retryable
            if str(item).strip()
        ),
        approval_timeout_seconds=(
            max(1.0, _coerce_nonnegative_float(agent_data.get("approval_timeout_seconds"), 0.0))
            if agent_data.get("approval_timeout_seconds") is not None
            else None
        ),
        image_resize_notice=image_resize_notice,
    )

    # Token 预算
    raw_budget_data = settings_data.get("token_budget", {})
    budget_data = raw_budget_data if isinstance(raw_budget_data, Mapping) else {}
    # Provider metadata is resolved when LLMSettings is built.  Keep the
    # numeric fallback for older/manual settings while preserving its
    # unverified provenance on the LLM settings payload.
    default_total = int(getattr(llm, "context_window", 0) or 0)
    if default_total <= 0:
        default_total = resolve_context_window(
            getattr(llm, "model", ""),
            custom_catalog=custom_model_catalog,
        )
    total = _coerce_nonnegative_int(budget_data.get("total"), default_total)
    if total < 2:
        total = default_total
    response_reserve = (
        _coerce_nonnegative_int(budget_data["response_reserve"], 16_384)
        if budget_data.get("response_reserve") is not None else None
    )
    if response_reserve is not None and response_reserve >= total:
        response_reserve = max(1, total - 1)
    token_budget = TokenBudget(
        total=total,
        system_prompt=_coerce_nonnegative_int(budget_data.get("system_prompt"), TokenBudget.system_prompt),
        active_skills=_coerce_nonnegative_int(budget_data.get("active_skills"), TokenBudget.active_skills),
        memory_index=_coerce_nonnegative_int(budget_data.get("memory_index"), TokenBudget.memory_index),
        tool_schemas=_coerce_nonnegative_int(budget_data.get("tool_schemas"), TokenBudget.tool_schemas),
        agent_state=_coerce_nonnegative_int(budget_data.get("agent_state"), TokenBudget.agent_state),
        response_reserve=response_reserve,
    )

    if network_policy.managed:
        with network_policy.controller.lock:
            if network_policy.generation != network_policy.controller.revision:
                raise ApplicationNetworkDenied("revoked")
    return AppConfig(
        llm=llm,
        token_budget=token_budget,
        permissions=permissions,
        agent=agent,
        feature_flags=feature_flags,
        memories=memory_settings_from_config(settings_data, enabled=feature_flags.enabled("memories")),
        config_layer_stack=config_layer_stack,
        application_network_policy=network_policy,
        mcp_optional_startup_grace_ms=mcp_grace,
        mcp_non_prefixed_tool_names=mcp_non_prefixed,
        retain_client_developer_messages=retain_client_dev,
        guardian_denial_reconsideration=guardian_denial_reconsideration,
        subagent_clear_inherited_context_window=subagent_clear_inherited_context_window,
        mcp_lazy_startup=mcp_lazy_startup,
        enable_shell_snapshot=enable_shell_snapshot,
        enable_network_credential_masking=enable_network_credential_masking,
        include_environment_context=include_environment_context,
        include_environment_context_time=include_environment_context_time,
        include_permissions_instructions=include_permissions_instructions,
        include_collaboration_mode_instructions=include_collaboration_mode_instructions,
        include_apps_instructions=include_apps_instructions,
        update_plan_enabled=update_plan_enabled,
        base_instructions=_configured_base_instructions(settings_data, cwd=cwd),
        developer_instructions=_configured_developer_instructions(settings_data),
        notify=_configured_notify(settings_data),
        review_model=review_model,
        plan_mode_reasoning_effort=plan_mode_reasoning_effort,
        model_post_turn_compact_threshold_percent=model_post_turn_compact_threshold_percent,
        tool_output_token_limit=tool_output_token_limit,
        thread_unload_delay_secs=thread_unload_delay_secs,
        responses_api_metadata=responses_api_metadata,
        oss_provider=oss_provider,
        client_search_provider=client_search_provider,
        mcp_oauth_credentials_store=mcp_oauth_credentials_store,
        mcp_oauth_callback_port=mcp_oauth_callback_port,
        mcp_oauth_callback_url=mcp_oauth_callback_url,
        sqlite_home=sqlite_home,
        log_dir=log_dir,
        allow_symlinked_codex_home=allow_symlinked_codex_home,
        auto_review=auto_review_cfg,
        browser_use=browser_use_cfg,
        computer_use=computer_use_cfg,
        otel=otel_cfg,
        file_opener=file_opener,
        hide_agent_reasoning=hide_agent_reasoning,
        show_raw_agent_reasoning=show_raw_agent_reasoning,
        suppress_unstable_features_warning=suppress_unstable_features_warning,
        plugin_configs=plugin_configs,
        marketplace_configs=marketplace_configs,
        default_permissions=default_permissions,
        active_permission_profile=active_permission_profile,
        model_catalog_json=model_catalog_json,
        custom_model_catalog=custom_model_catalog,
        openai_base_url=openai_base_url,
        audio=audio_cfg,
        check_for_update_on_startup=check_for_update_on_startup,
    )


def permission_settings_from_config(settings_data: Mapping[str, Any]) -> PermissionSettings:
    """Project one immutable config snapshot into the permission checker model."""

    raw_perm_data = settings_data.get("permissions", {})
    perm_data = raw_perm_data if isinstance(raw_perm_data, Mapping) else {}
    default_permissions = PermissionSettings()
    return PermissionSettings(
        approval_policy=ApprovalPolicy.parse(settings_data["approval_policy"]) if "approval_policy" in settings_data else None,
        auto_allow=_configured_string_list(
            perm_data.get("auto_allow"),
            default_permissions.auto_allow,
            field_name="permissions.auto_allow",
        ),
        require_confirm=_configured_string_list(
            perm_data.get("require_confirm"),
            default_permissions.require_confirm,
            field_name="permissions.require_confirm",
        ),
        require_diff_review=_configured_string_list(
            perm_data.get("require_diff_review"),
            default_permissions.require_diff_review,
            field_name="permissions.require_diff_review",
        ),
        builtin_approval_routing=frozenset(
            name for name in ("require_confirm", "require_diff_review") if name not in perm_data
        ),
        always_deny=_configured_string_list(
            perm_data.get("always_deny"), [], field_name="permissions.always_deny"
        ),
        path_allowlist=_configured_string_list(
            perm_data.get("path_allowlist"),
            default_permissions.path_allowlist,
            field_name="permissions.path_allowlist",
        ),
        path_denylist=_merge_unique(
            _configured_string_list(
                perm_data.get("path_denylist"),
                default_permissions.path_denylist,
                field_name="permissions.path_denylist",
            ),
            default_permissions.path_denylist,
        ),
        content_allow_rules=_merge_unique(
            _configured_string_list(
                perm_data.get("content_allow_rules"),
                [],
                field_name="permissions.content_allow_rules",
            )
            + _configured_string_list(
                perm_data.get("allow"), [], field_name="permissions.allow"
            ),
            [],
        ),
        content_ask_rules=_merge_unique(
            _configured_string_list(
                perm_data.get("content_ask_rules"),
                [],
                field_name="permissions.content_ask_rules",
            )
            + _configured_string_list(
                perm_data.get("ask"), [], field_name="permissions.ask"
            ),
            [],
        ),
        content_deny_rules=_merge_unique(
            _configured_string_list(
                perm_data.get("content_deny_rules"),
                [],
                field_name="permissions.content_deny_rules",
            )
            + _configured_string_list(
                perm_data.get("deny"), [], field_name="permissions.deny"
            ),
            [],
        ),
    )
