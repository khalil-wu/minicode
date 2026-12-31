"""Feature projection from the effective config layer stack."""

from __future__ import annotations

import logging
import os
import re
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, Mapping, MutableMapping

if TYPE_CHECKING:
    from backend.config_requirements import ConfigRequirements

logger = logging.getLogger(__name__)

ExperimentalFeatureStage = Literal[
    "beta",
    "underDevelopment",
    "stable",
    "deprecated",
    "removed",
]


@dataclass(frozen=True)
class FeatureSpec:
    """Metadata and default state for a single feature flag (aligned with `codex-rs/features`)."""

    key: str
    stage: ExperimentalFeatureStage
    default_enabled: bool
    display_name: str | None = None
    description: str | None = None
    announcement: str | None = None


def _spec(
    key: str,
    stage: ExperimentalFeatureStage,
    default_enabled: bool,
    *,
    display_name: str | None = None,
    description: str | None = None,
    announcement: str | None = None,
) -> FeatureSpec:
    if stage != "beta":
        return FeatureSpec(key=key, stage=stage, default_enabled=default_enabled)
    return FeatureSpec(
        key=key,
        stage=stage,
        default_enabled=default_enabled,
        display_name=display_name,
        description=description,
        announcement=announcement,
    )


FEATURE_SPECS: dict[str, FeatureSpec] = {
    spec.key: spec
    for spec in (
        # --- Core execution & shell ---
        _spec("shell_tool", "stable", True),
        _spec("unified_exec", "stable", True),
        _spec("unified_exec_tty", "stable", True),
        _spec("shell_snapshot", "stable", True),
        _spec("shell_snapshot_v2", "underDevelopment", False),
        _spec("untrusted_as_tool_output", "stable", True),
        _spec("executed_tool_call_metadata", "underDevelopment", False),
        _spec("cwd_relative_turn_diffs", "underDevelopment", False),
        _spec("apply_patch_streaming_events", "underDevelopment", False),
        _spec("instant_interrupt", "underDevelopment", True),
        _spec("interrupt_on_cancel", "underDevelopment", False),
        _spec("command_sessions_world_state", "underDevelopment", False),
        _spec("powershell_shell_version", "underDevelopment", False),
        _spec(
            "login_shell_package_path",
            "beta",
            False,
            display_name="Bundled tools in login shells",
            description="Keep bundled tools such as ripgrep available when login shell startup resets PATH.",
            announcement="",
        ),
        # --- Code Mode & tool surfaces ---
        _spec("code_mode", "underDevelopment", False),
        _spec("code_mode_only", "underDevelopment", False),
        _spec("code_mode_host", "stable", True),
        _spec("code_mode_host_grpc", "stable", True),
        _spec("code_mode_host_output_truncation", "stable", True),
        _spec("code_mode_interrupt", "stable", True),
        _spec("code_mode_prewarm", "underDevelopment", False),
        _spec("code_mode_tool_description_first", "underDevelopment", False),
        _spec("code_mode_only_strict_3p_tools", "underDevelopment", False),
        _spec("code_mode_tool_search", "underDevelopment", False),
        _spec("deferred_tool_world_state", "stable", True),
        _spec("incremental_tools", "stable", True),
        _spec("incremental_exec_tools", "underDevelopment", False),
        _spec("prediction_preserve_parent_tools", "stable", True),
        _spec("non_prefixed_mcp_tool_names", "underDevelopment", False),
        _spec("model_catalog_in_context", "underDevelopment", False),
        _spec("deferred_executor", "underDevelopment", False),
        _spec("stable_environment_tools", "underDevelopment", False),
        _spec("multi_env_copy_file", "underDevelopment", False),
        _spec("view_image", "stable", True),
        _spec("image_generation", "stable", True),
        _spec("image_generation_animation", "underDevelopment", False),
        _spec("standalone_web_search", "underDevelopment", False),
        _spec("unified_image_budget", "stable", True),
        _spec("content_item_kinds", "stable", True),
        _spec("retain_client_tool_outputs", "stable", True),
        _spec("compaction_image_budget", "stable", True),
        _spec("async_compaction", "underDevelopment", False),
        _spec("token_budget", "underDevelopment", False),
        # --- Memories, goals, clock & multi-agent ---
        _spec("memories", "stable", False),
        _spec("multi_agent", "stable", True),
        _spec("multi_agent_v2", "stable", False),
        _spec("multi_agent_v2_dynamic_tools", "underDevelopment", False),
        _spec("subagent_thread_environments", "underDevelopment", False),
        _spec("subagent_default_context_limits", "underDevelopment", False),
        _spec("defer_mailbox_preemption", "underDevelopment", False),
        _spec("wake_on_agent_messages", "underDevelopment", False),
        _spec("goals", "stable", True),
        _spec("sleep_tool", "stable", True),
        _spec("current_time_reminder", "underDevelopment", False),
        _spec("nonfatal_clock_read_errors", "underDevelopment", False),
        _spec("send_message_to_user_async", "underDevelopment", False),
        _spec("realtime_conversation", "stable", True),
        _spec(
            "default_mode_request_user_input",
            "beta",
            False,
            display_name="Request user input",
            description="Allow Codex to ask questions outside plan mode. Changes apply to new chats only.",
            announcement="",
        ),
        _spec("request_permissions_tool", "underDevelopment", False),
        _spec("exec_permission_approvals", "underDevelopment", False),
        _spec("fast_mode", "stable", True),
        _spec("ultrafast_mode", "stable", True),
        _spec("reasoning_effort_override", "stable", True),
        _spec("step_model_switching", "underDevelopment", False),
        # --- Guardian & auto-review ---
        _spec("guardian_approval", "stable", True),
        _spec("guardian_reuse_parent_compaction", "stable", True),
        _spec("guardian_include_additional_context", "stable", True),
        _spec("guardian_denial_reconsideration", "underDevelopment", False),
        _spec("guardianv2", "underDevelopment", False),
        _spec("guardianv2_decisions_comparison", "underDevelopment", False),
        _spec("guardianv3", "underDevelopment", False),
        _spec("agent_message_board", "underDevelopment", False),
        _spec("agent_message_board_mcp", "underDevelopment", False),
        _spec("web_search_indexed_default", "underDevelopment", False),
        _spec("guardian_root_handoff_context", "underDevelopment", False),
        _spec("guardian_enhanced_node_repl_transcripts", "underDevelopment", False),
        _spec("guardian_node_repl_transcript_images", "underDevelopment", False),
        _spec("guardian_conversation_history_tools", "underDevelopment", False),
        _spec("guardian_native_multi_agent_history", "underDevelopment", False),
        _spec("guardian_recorded_items", "underDevelopment", False),
        # --- Desktop in-app, browser & power ---
        _spec("browser_use", "stable", True),
        _spec("browser_use_full_cdp_access", "stable", True),
        _spec("browser_use_external", "stable", True),
        _spec("in_app_browser", "stable", True),
        _spec("browser_annotation_api", "stable", True),
        _spec("in_app_chat", "stable", True),
        _spec("in_app_dictation", "stable", True),
        _spec("in_app_voice", "stable", True),
        _spec("in_app_local_automation", "stable", True),
        _spec("in_app_updates", "stable", True),
        _spec(
            "prevent_idle_sleep",
            "beta",
            False,
            display_name="Prevent sleep while running",
            description="Keep your computer awake while Codex is running a thread.",
            announcement="NEW: Prevent sleep while running is now available in /experimental.",
        ),
        # --- Network, security, MCP, skills, plugins & wizards ---
        _spec("write_stdin_approval", "stable", True),
        _spec("cli_daybreak", "stable", True),
        _spec("api_key_cyber_access_programs", "stable", True),
        _spec("unbounded_connection_retries", "stable", True),
        _spec("computer_use", "stable", True),
        _spec("remote_plugin", "stable", True),
        _spec("plugin_sharing", "stable", True),
        _spec(
            "network_proxy",
            "beta",
            False,
            display_name="Network proxy",
            description="Apply network proxy restrictions to sandboxed sessions that already have network access.",
            announcement="NEW: Network proxy can now be enabled from /experimental. Restart Codex after enabling it.",
        ),
        _spec(
            "respect_system_proxy",
            "beta",
            False,
            display_name="System proxy",
            description="Use macOS or Windows system proxy settings for Codex requests.",
            announcement="",
        ),
        _spec("system_proxy_fallback", "stable", True),
        _spec("credential_masking", "underDevelopment", False),
        _spec("hooks", "stable", True),
        _spec("plugins", "stable", True),
        _spec("recommended_plugins", "stable", False),
        _spec("apps", "stable", True),
        _spec("apps_early_resource_discovery", "underDevelopment", False),
        _spec("tool_suggest", "stable", True),
        _spec("skill_mcp_dependency_install", "stable", True),
        _spec("skill_search", "stable", True),
        _spec("mentions_v2", "stable", True),
        _spec("omit_skill_descriptions", "underDevelopment", False),
        _spec("skill_catalog_deltas", "underDevelopment", False),
        _spec("skip_host_skill_discovery", "underDevelopment", False),
        _spec("executor_capability_discovery_v2", "underDevelopment", False),
        _spec("mcp_oauth_refresh_coordination", "stable", True),
        _spec("mcp_connection_sharing", "stable", True),
        _spec("mcp_lazy_stdio_startup", "underDevelopment", False),
        _spec("enable_mcp_apps", "underDevelopment", False),
        _spec("tool_call_mcp_elicitation", "stable", True),
        _spec("auth_elicitation", "stable", True),
        _spec("bedrock_setup_wizard", "stable", True),
        _spec("gcp_setup_wizard", "stable", False),
        _spec("workspace_dependencies", "stable", True),
        _spec("omit_app_server_notification_media", "underDevelopment", False),
        _spec("app_server_websocket_compression", "underDevelopment", False),
        _spec("external_agent_memory_import", "underDevelopment", False),
        _spec("local_thread_store_compression", "underDevelopment", False),
        # --- Existing MiniCode runtime flags (defaults preserved) ---
        _spec("reactive_compact", "stable", True),
        _spec("capacity_error_retries", "stable", True),
        # Codex gates guided diagnostics on a Statsig gate; the local harness
        # exposes the same on/off switch through runtime capabilities.
        _spec("guided_diagnostics", "stable", True),
        _spec("plugin_lifecycle_api", "stable", True),
        _spec("plugin_skills", "stable", True),
        _spec("sdk_query", "stable", True),
        _spec("mcp_roots", "stable", True),
        _spec("mcp_elicitation", "stable", True),
        _spec("mcp_websocket_transport", "stable", True),
        _spec("mcp_streamable_http_transport", "stable", True),
        _spec("mcp_tool_list_changed", "underDevelopment", False),
        _spec("global_search", "stable", True),
        _spec("agent_editor", "stable", True),
    )
}

DEFAULT_FEATURE_FLAGS: dict[str, bool] = {
    key: spec.default_enabled for key, spec in FEATURE_SPECS.items()
}

_TRUE_VALUES = {"1", "true", "yes", "on", "enabled"}
_FALSE_VALUES = {"0", "false", "no", "off", "disabled"}
_ENV_PREFIX = "MINICODE_FEATURE_"


# Legacy feature key aliases aligned with `codex-rs/features/src/legacy.rs`.
_FEATURE_KEY_ALIASES: dict[str, str] = {
    "deferred_executor_wait_for_env": "deferred_executor",
    "experimental_use_unified_exec_tool": "unified_exec",
    "connectors": "apps",
    "request_permissions": "exec_permission_approvals",
    "imagegenext": "image_generation",
    "collab": "multi_agent",
    "memory_tool": "memories",
    "codex_hooks": "hooks",
}


def normalize_feature_name(name: str) -> str:
    normalized = re.sub(r"[^a-zA-Z0-9]+", "_", str(name or "").strip()).strip("_")
    lowered = normalized.lower()
    return _FEATURE_KEY_ALIASES.get(lowered, lowered)


def feature_env_name(name: str) -> str:
    return f"{_ENV_PREFIX}{normalize_feature_name(name).upper()}"


def coerce_feature_bool(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and not isinstance(value, bool):
        return value != 0
    if value is None:
        return default
    text = str(value).strip().lower()
    if text in _TRUE_VALUES:
        return True
    if text in _FALSE_VALUES:
        return False
    return default


@dataclass(frozen=True)
class FeatureFlags:
    flags: Mapping[str, bool] = field(default_factory=lambda: dict(DEFAULT_FEATURE_FLAGS))

    def enabled(self, name: str, default: bool | None = None) -> bool:
        key = normalize_feature_name(name)
        fallback = DEFAULT_FEATURE_FLAGS.get(key, False) if default is None else default
        return bool(self.flags.get(key, fallback))


@dataclass(frozen=True)
class ToolRegistryFeatureConfig:
    """Codex `[features.tool_registry]` sub-configuration."""

    error_on_tool_collisions: bool = False
    turn_metadata_includes_tool_info: bool = False


@dataclass(frozen=True)
class CodeModeHostFeatureConfig:
    """Codex `[features.code_mode_host]` sub-configuration."""

    enabled: bool = True
    disable_in_process_fallback: bool = False


@dataclass(frozen=True)
class NonPrefixedMcpToolNamesConfig:
    """Codex `[features.non_prefixed_mcp_tool_names]` sub-configuration."""

    enabled: bool = False
    server_names: tuple[str, ...] = ()


@dataclass(frozen=True)
class CodeModeFeatureConfig:
    """Codex `[features.code_mode]` sub-configuration."""

    enabled: bool | None = None
    default_exec_yield_time_ms: int | None = None
    experimental_show_cell_overhead: bool = False
    tool_input_schema_max_bytes: int | None = None
    excluded_tool_namespaces: tuple[str, ...] = ()
    direct_only_tool_namespaces: tuple[str, ...] = ()


@dataclass(frozen=True)
class CurrentTimeReminderConfig:
    """Codex `[features.current_time_reminder]` sub-configuration."""

    enabled: bool = False
    clock_source: str = "system"  # "system" | "external"
    reminder_interval_seconds: int | None = None
    delivery_mode: str = "any_inference"  # "any_inference" | "after_user_or_tool_output"
    sleep_tool: bool | None = None


def _settings_flags(settings_data: Mapping[str, Any] | None) -> Mapping[str, Any]:
    if not isinstance(settings_data, Mapping):
        return {}
    features = settings_data.get("features", {})
    return features if isinstance(features, Mapping) else {}


def _normalize_legacy_top_level_feature_toggles(target: MutableMapping[str, Any]) -> None:
    """Migrate top-level/profile legacy toggles (`codex-rs/features/src/legacy.rs`)."""
    if "experimental_use_unified_exec_tool" not in target:
        return
    raw_legacy = target.pop("experimental_use_unified_exec_tool")
    if not isinstance(raw_legacy, bool):
        return
    logger.info(
        "legacy feature toggle `experimental_use_unified_exec_tool` detected; prefer `[features].unified_exec`"
    )
    features = dict(target.get("features", {})) if isinstance(target.get("features"), Mapping) else {}
    if "unified_exec" not in features:
        features["unified_exec"] = raw_legacy
    target["features"] = features


def _normalize_legacy_agent_code_mode(target: MutableMapping[str, Any]) -> None:
    agent = target.get("agent")
    if not isinstance(agent, Mapping) or "code_mode_only" not in agent:
        return
    features = dict(_settings_flags(target))
    # A layer's canonical pair is one selection. Do not complete it from an
    # unrelated legacy default; lower layers still merge in their usual order.
    if "code_mode" in features or "code_mode_only" in features:
        return
    features.update(code_mode=True, code_mode_only=coerce_feature_bool(agent["code_mode_only"], True))
    target["features"] = features


def normalize_feature_config(config: MutableMapping[str, Any]) -> None:
    """Resolve feature aliases within one layer before precedence merging."""
    if "feature_flags" in config:
        flags = dict(config.pop("feature_flags"))
        flags.update(config.get("features", {}))
        config["features"] = flags
    _normalize_legacy_top_level_feature_toggles(config)
    _normalize_legacy_agent_code_mode(config)
    raw_profiles = config.get("profiles")
    if isinstance(raw_profiles, MutableMapping):
        for profile_cfg in raw_profiles.values():
            if isinstance(profile_cfg, MutableMapping):
                _normalize_legacy_top_level_feature_toggles(profile_cfg)
                _normalize_legacy_agent_code_mode(profile_cfg)


def normalize_code_mode_features(
    flags: Mapping[str, bool], *, requirements: ConfigRequirements | None = None,
) -> dict[str, bool]:
    """Configured dependency, then managed pins/dependency/validation, as source."""
    resolved = dict(flags)
    if resolved.get("code_mode_only", False):
        resolved["code_mode"] = True
    pins = {name: (normalize_feature_name(name), bool(value))
        for name, value in (requirements.feature_requirements.items() if requirements is not None else ())
        if normalize_feature_name(name) in {"code_mode", "code_mode_only"}}
    resolved.update(value for value in pins.values())
    if resolved.get("code_mode_only", False):
        resolved["code_mode"] = True
    for raw_name, (name, _required) in pins.items():
        requirements.ensure_feature_value(raw_name, resolved.get(name, False))
    return resolved


def write_feature_values(config: MutableMapping[str, Any], updates: Mapping[str, bool | None]) -> None:
    """Author canonical keys and retire only the edited aliases."""
    features = dict(config.get("features", {}))
    legacy = config.get("feature_flags")
    for name, value in updates.items():
        if value is None:
            features.pop(name, None)
        else:
            features[name] = value
        if legacy is not None:
            legacy.pop(name, None)
    if features:
        config["features"] = features
    else:
        config.pop("features", None)
    if legacy is not None and not legacy:
        del config["feature_flags"]


def _validate_unknown_fields(table_name: str, raw: Mapping[str, Any], allowed: frozenset[str]) -> None:
    unknown = sorted(str(k) for k in raw.keys() if str(k) not in allowed)
    if unknown:
        raise ValueError(f"features.{table_name} contains unknown fields: {', '.join(unknown)}")


def _parse_string_list(table_name: str, field_name: str, raw: Any) -> tuple[str, ...]:
    if raw is None:
        return ()
    if not isinstance(raw, (list, tuple)):
        raise ValueError(f"features.{table_name}.{field_name} must be a list of strings")
    result: list[str] = []
    for item in raw:
        if not isinstance(item, str) or not item.strip():
            raise ValueError(f"features.{table_name}.{field_name} entries must be non-empty strings")
        cleaned = item.strip()
        if cleaned not in result:
            result.append(cleaned)
    return tuple(result)


def _validate_feature_subtable(name: str, raw_value: Mapping[str, Any]) -> None:
    if name == "async_compaction":
        threshold = raw_value.get("model_async_compact_threshold_percent", 65)
        if type(threshold) is not int or not 1 <= threshold <= 100:
            raise ValueError("features.async_compaction.model_async_compact_threshold_percent must be between 1 and 100")
    elif name == "tool_registry":
        _validate_unknown_fields(
            "tool_registry",
            raw_value,
            frozenset({"enabled", "error_on_tool_collisions", "turn_metadata_includes_tool_info"}),
        )
        for field_name in ("error_on_tool_collisions", "turn_metadata_includes_tool_info"):
            if field_name in raw_value and raw_value[field_name] is not None and not isinstance(raw_value[field_name], bool):
                raise ValueError(f"features.tool_registry.{field_name} must be a boolean")
    elif name == "code_mode_host":
        _validate_unknown_fields(
            "code_mode_host",
            raw_value,
            frozenset({"enabled", "disable_in_process_fallback"}),
        )
        if "disable_in_process_fallback" in raw_value and raw_value["disable_in_process_fallback"] is not None:
            if not isinstance(raw_value["disable_in_process_fallback"], bool):
                raise ValueError("features.code_mode_host.disable_in_process_fallback must be a boolean")
    elif name == "non_prefixed_mcp_tool_names":
        _validate_unknown_fields(
            "non_prefixed_mcp_tool_names",
            raw_value,
            frozenset({"enabled", "server_names"}),
        )
        if "server_names" in raw_value:
            _parse_string_list("non_prefixed_mcp_tool_names", "server_names", raw_value.get("server_names"))
    elif name == "code_mode":
        _validate_unknown_fields(
            "code_mode",
            raw_value,
            frozenset({
                "enabled",
                "default_exec_yield_time_ms",
                "experimental_show_cell_overhead",
                "tool_input_schema_max_bytes",
                "excluded_tool_namespaces",
                "direct_only_tool_namespaces",
            }),
        )
        raw_yield = raw_value.get("default_exec_yield_time_ms")
        if raw_yield is not None and (isinstance(raw_yield, bool) or not isinstance(raw_yield, int) or raw_yield < 0):
            raise ValueError("features.code_mode.default_exec_yield_time_ms must be a non-negative integer")
        raw_max_bytes = raw_value.get("tool_input_schema_max_bytes")
        if raw_max_bytes is not None and (isinstance(raw_max_bytes, bool) or not isinstance(raw_max_bytes, int) or raw_max_bytes < 1):
            raise ValueError("features.code_mode.tool_input_schema_max_bytes must be a positive integer")
        if "excluded_tool_namespaces" in raw_value:
            _parse_string_list("code_mode", "excluded_tool_namespaces", raw_value.get("excluded_tool_namespaces"))
        if "direct_only_tool_namespaces" in raw_value:
            _parse_string_list("code_mode", "direct_only_tool_namespaces", raw_value.get("direct_only_tool_namespaces"))


def load_feature_flags(
    settings_data: Mapping[str, Any] | None = None,
    *,
    managed_requirements: Mapping[str, bool] | None = None,
    requirements: ConfigRequirements | None = None,
) -> FeatureFlags:
    if settings_data is None:
        from backend.config import _load_effective_settings_json

        settings_data = _load_effective_settings_json()

    flags: dict[str, bool] = dict(DEFAULT_FEATURE_FLAGS)

    if isinstance(settings_data, Mapping) and isinstance(
        settings_data.get("experimental_use_unified_exec_tool"), bool
    ):
        flags["unified_exec"] = settings_data["experimental_use_unified_exec_tool"]

    for raw_name, raw_value in _settings_flags(settings_data).items():
        name = normalize_feature_name(str(raw_name))
        if not name:
            continue
        if isinstance(raw_value, Mapping):
            _validate_feature_subtable(name, raw_value)
            value = raw_value.get("enabled")
            if value is None and name == "non_prefixed_mcp_tool_names" and raw_value.get("server_names"):
                value = True
        else:
            value = raw_value
        flags[name] = coerce_feature_bool(value, flags.get(name, False))

    for env_name, raw_value in os.environ.items():
        if not env_name.startswith(_ENV_PREFIX):
            continue
        name = normalize_feature_name(env_name[len(_ENV_PREFIX):])
        if not name:
            continue
        flags[name] = coerce_feature_bool(raw_value, flags.get(name, False))

    if requirements is None:
        if managed_requirements is None:
            from backend.config import get_config_requirements

            requirements = get_config_requirements()
        else:
            from backend.config_requirements import ConfigRequirements

            requirements = ConfigRequirements(raw={"features": managed_requirements})
    managed_requirements = requirements.feature_requirements
    # Source's removed shell backend can no longer be selected by a user
    # opt-out. Only a managed requirement may disable resumable execution.
    flags["unified_exec"] = True
    for raw_name, required in managed_requirements.items():
        name = normalize_feature_name(str(raw_name))
        if name and name not in {"code_mode", "code_mode_only"}:
            flags[name] = bool(required)

    return FeatureFlags(flags=normalize_code_mode_features(flags, requirements=requirements))


def load_tool_registry_feature_config(
    settings_data: Mapping[str, Any] | None = None,
) -> ToolRegistryFeatureConfig:
    if settings_data is None:
        from backend.config import _load_effective_settings_json

        settings_data = _load_effective_settings_json()
    raw_entry = _settings_flags(settings_data).get("tool_registry")
    if not isinstance(raw_entry, Mapping):
        return ToolRegistryFeatureConfig()
    _validate_feature_subtable("tool_registry", raw_entry)
    return ToolRegistryFeatureConfig(
        error_on_tool_collisions=bool(raw_entry.get("error_on_tool_collisions", False)),
        turn_metadata_includes_tool_info=bool(raw_entry.get("turn_metadata_includes_tool_info", False)),
    )


def load_code_mode_host_feature_config(
    settings_data: Mapping[str, Any] | None = None,
    *,
    managed_requirements: Mapping[str, bool] | None = None,
) -> CodeModeHostFeatureConfig:
    if settings_data is None:
        from backend.config import _load_effective_settings_json

        settings_data = _load_effective_settings_json()
    flags = load_feature_flags(settings_data, managed_requirements=managed_requirements)
    raw_entry = _settings_flags(settings_data).get("code_mode_host")
    disable_fallback = False
    if isinstance(raw_entry, Mapping):
        _validate_feature_subtable("code_mode_host", raw_entry)
        disable_fallback = bool(raw_entry.get("disable_in_process_fallback", False))
    return CodeModeHostFeatureConfig(
        enabled=flags.enabled("code_mode_host"),
        disable_in_process_fallback=disable_fallback,
    )


def load_non_prefixed_mcp_tool_names_config(
    settings_data: Mapping[str, Any] | None = None,
    *,
    managed_requirements: Mapping[str, bool] | None = None,
) -> NonPrefixedMcpToolNamesConfig:
    if settings_data is None:
        from backend.config import _load_effective_settings_json

        settings_data = _load_effective_settings_json()
    flags = load_feature_flags(settings_data, managed_requirements=managed_requirements)
    enabled = flags.enabled("non_prefixed_mcp_tool_names")
    raw_entry = _settings_flags(settings_data).get("non_prefixed_mcp_tool_names")
    server_names: tuple[str, ...] = ()
    if isinstance(raw_entry, Mapping):
        _validate_feature_subtable("non_prefixed_mcp_tool_names", raw_entry)
        server_names = _parse_string_list(
            "non_prefixed_mcp_tool_names",
            "server_names",
            raw_entry.get("server_names"),
        )
    return NonPrefixedMcpToolNamesConfig(enabled=enabled, server_names=server_names)


def load_code_mode_feature_config(
    settings_data: Mapping[str, Any] | None = None,
) -> CodeModeFeatureConfig:
    if settings_data is None:
        from backend.config import _load_effective_settings_json

        settings_data = _load_effective_settings_json()
    raw_entry = _settings_flags(settings_data).get("code_mode")
    if isinstance(raw_entry, bool):
        return CodeModeFeatureConfig(enabled=raw_entry)
    if not isinstance(raw_entry, Mapping):
        return CodeModeFeatureConfig()
    _validate_feature_subtable("code_mode", raw_entry)
    return CodeModeFeatureConfig(
        enabled=coerce_feature_bool(raw_entry["enabled"]) if "enabled" in raw_entry and raw_entry["enabled"] is not None else None,
        default_exec_yield_time_ms=raw_entry.get("default_exec_yield_time_ms"),
        experimental_show_cell_overhead=bool(raw_entry.get("experimental_show_cell_overhead", False)),
        tool_input_schema_max_bytes=raw_entry.get("tool_input_schema_max_bytes"),
        excluded_tool_namespaces=_parse_string_list("code_mode", "excluded_tool_namespaces", raw_entry.get("excluded_tool_namespaces")),
        direct_only_tool_namespaces=_parse_string_list("code_mode", "direct_only_tool_namespaces", raw_entry.get("direct_only_tool_namespaces")),
    )


def load_current_time_reminder_config(
    settings_data: Mapping[str, Any] | None = None,
    *,
    managed_requirements: Mapping[str, bool] | None = None,
) -> CurrentTimeReminderConfig:
    if settings_data is None:
        from backend.config import _load_effective_settings_json

        settings_data = _load_effective_settings_json()
    flags = load_feature_flags(settings_data, managed_requirements=managed_requirements)
    enabled = flags.enabled("current_time_reminder")
    raw_features = _settings_flags(settings_data)
    raw_entry = raw_features.get("current_time_reminder")
    clock_source = "system"
    reminder_interval_seconds: int | None = None
    delivery_mode = "any_inference"
    sleep_tool: bool | None = None
    if isinstance(raw_entry, Mapping):
        _validate_unknown_fields(
            "current_time_reminder",
            raw_entry,
            frozenset({"enabled", "clock_source", "reminder_interval_seconds", "delivery_mode", "sleep_tool"}),
        )
        raw_source = str(raw_entry.get("clock_source") or "").strip().lower()
        if raw_source in {"external", "client"}:
            clock_source = "external"
        elif raw_source == "system":
            clock_source = "system"
        elif raw_source:
            raise ValueError(f"features.current_time_reminder.clock_source must be 'system' or 'external', got {raw_source!r}")
        raw_interval = raw_entry.get("reminder_interval_seconds")
        if raw_interval is not None:
            if isinstance(raw_interval, bool) or not isinstance(raw_interval, int) or raw_interval < 0:
                raise ValueError("features.current_time_reminder.reminder_interval_seconds must be a non-negative integer")
            reminder_interval_seconds = raw_interval
        raw_delivery = str(raw_entry.get("delivery_mode") or "").strip().lower()
        if raw_delivery in {"any_inference", "after_user_or_tool_output"}:
            delivery_mode = raw_delivery
        elif raw_delivery:
            raise ValueError(f"Invalid features.current_time_reminder.delivery_mode: {raw_delivery!r}")
        if "sleep_tool" in raw_entry and raw_entry["sleep_tool"] is not None:
            sleep_tool = coerce_feature_bool(raw_entry["sleep_tool"], False)
    env_source = str(os.environ.get("MINICODE_CURRENT_TIME_CLOCK_SOURCE") or "").strip().lower()
    if env_source in {"external", "client"}:
        clock_source = "external"
    elif env_source == "system":
        clock_source = "system"
    return CurrentTimeReminderConfig(
        enabled=enabled,
        clock_source=clock_source,
        reminder_interval_seconds=reminder_interval_seconds,
        delivery_mode=delivery_mode,
        sleep_tool=sleep_tool,
    )


def experimental_feature_list_entries(
    settings_data: Mapping[str, Any] | None = None,
    *,
    managed_requirements: Mapping[str, bool] | None = None,
) -> list[dict[str, Any]]:
    """Build App-Server v2 `ExperimentalFeature` records aligned with `codex-rs/app-server`."""
    feature_flags = load_feature_flags(
        settings_data,
        managed_requirements=managed_requirements,
    )
    entries: list[dict[str, Any]] = []
    for name in sorted(FEATURE_SPECS):
        spec = FEATURE_SPECS[name]
        entries.append(
            {
                "name": spec.key,
                "stage": spec.stage,
                "displayName": spec.display_name if spec.stage == "beta" else None,
                "description": spec.description if spec.stage == "beta" else None,
                "announcement": spec.announcement if spec.stage == "beta" else None,
                "enabled": feature_flags.enabled(spec.key),
                "defaultEnabled": spec.default_enabled,
            }
        )
    return entries


def feature_enabled(name: str, default: bool | None = None) -> bool:
    return load_feature_flags().enabled(name, default)


def feature_flags_payload(
    settings_data: Mapping[str, Any] | None = None,
    *,
    managed_requirements: Mapping[str, bool] | None = None,
) -> dict[str, dict[str, Any]]:
    feature_flags = load_feature_flags(
        settings_data,
        managed_requirements=managed_requirements,
    )
    names = sorted(feature_flags.flags.keys())
    return {
        name: {
            "enabled": feature_flags.enabled(name),
        }
        for name in names
    }
