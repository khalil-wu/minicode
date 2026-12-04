"""Feature projection from the effective config layer stack."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from typing import Any, Mapping, MutableMapping


DEFAULT_FEATURE_FLAGS: dict[str, bool] = {
    "shell_tool": True,
    "unified_exec": True,
    "code_mode_prewarm": False,
    "code_mode_tool_description_first": False,
    "code_mode_only_strict_3p_tools": False,
    "model_catalog_in_context": False,
    "compaction_image_budget": True,
    "async_compaction": False,
    "memories": False,
    "multi_agent": True,
    "deferred_executor": False,
    "goals": True,
    "sleep_tool": True,
    "current_time_reminder": False,
    "send_message_to_user_async": False,
    "realtime_conversation": True,
    "stable_environment_tools": False,
    "powershell_shell_version": False,
    "view_image": True,
    "content_item_kinds": True,
    "skill_mcp_dependency_install": True,
    "default_mode_request_user_input": False,
    "token_budget": False,
    "request_permissions_tool": False,
    "exec_permission_approvals": False,
    "guardian_reuse_parent_compaction": True,
    "guardian_approval": True,
    "guardianv2": False,
    "guardianv2_decisions_comparison": False,
    "step_model_switching": False,
    "guardian_root_handoff_context": False,
    "guardian_enhanced_node_repl_transcripts": False,
    "guardian_node_repl_transcript_images": False,
    "guardian_conversation_history_tools": False,
    # Existing behaviour defaults remain unchanged.
    "reactive_compact": True,
    "plugin_lifecycle_api": True,
    "plugins": True,
    "apps": True,
    "tool_suggest": True,
    "plugin_skills": True,
    "sdk_query": True,
    "mcp_roots": True,
    "mcp_elicitation": True,
    "mcp_websocket_transport": True,
    "mcp_streamable_http_transport": True,
    "mcp_tool_list_changed": False,
    "global_search": True,
    "agent_editor": True,
    "agent_trace_export_v1": False,
}

_TRUE_VALUES = {"1", "true", "yes", "on", "enabled"}
_FALSE_VALUES = {"0", "false", "no", "off", "disabled"}
_ENV_PREFIX = "MINICODE_FEATURE_"


_FEATURE_KEY_ALIASES: dict[str, str] = {
    "deferred_executor_wait_for_env": "deferred_executor",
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


def _settings_flags(settings_data: Mapping[str, Any] | None) -> Mapping[str, Any]:
    if not isinstance(settings_data, Mapping):
        return {}
    features = settings_data.get("features", {})
    return features if isinstance(features, Mapping) else {}


def normalize_feature_config(config: MutableMapping[str, Any]) -> None:
    """Resolve the existing alias within one layer before precedence merging."""
    if "feature_flags" in config:
        flags = dict(config.pop("feature_flags"))
        flags.update(config.get("features", {}))
        config["features"] = flags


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


def load_feature_flags(
    settings_data: Mapping[str, Any] | None = None,
    *,
    managed_requirements: Mapping[str, bool] | None = None,
) -> FeatureFlags:
    if settings_data is None:
        from backend.config import _load_effective_settings_json

        settings_data = _load_effective_settings_json()

    flags: dict[str, bool] = dict(DEFAULT_FEATURE_FLAGS)

    for raw_name, raw_value in _settings_flags(settings_data).items():
        name = normalize_feature_name(str(raw_name))
        if not name:
            continue
        value = raw_value.get("enabled") if isinstance(raw_value, Mapping) else raw_value
        if name == "async_compaction" and isinstance(raw_value, Mapping):
            threshold = raw_value.get("model_async_compact_threshold_percent", 65)
            if type(threshold) is not int or not 1 <= threshold <= 100:
                raise ValueError("features.async_compaction.model_async_compact_threshold_percent must be between 1 and 100")
        flags[name] = coerce_feature_bool(value, flags.get(name, False))

    for env_name, raw_value in os.environ.items():
        if not env_name.startswith(_ENV_PREFIX):
            continue
        name = normalize_feature_name(env_name[len(_ENV_PREFIX):])
        if not name:
            continue
        flags[name] = coerce_feature_bool(raw_value, flags.get(name, False))

    if managed_requirements is None:
        from backend.config import get_config_requirements

        managed_requirements = get_config_requirements().feature_requirements
    # Source's removed shell backend can no longer be selected by a user
    # opt-out. Only a managed requirement may disable resumable execution.
    flags["unified_exec"] = True
    for raw_name, required in managed_requirements.items():
        name = normalize_feature_name(str(raw_name))
        if name:
            flags[name] = bool(required)

    return FeatureFlags(flags=flags)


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
