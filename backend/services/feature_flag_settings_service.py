from __future__ import annotations

import os
from collections.abc import Awaitable, Callable, Mapping
from pathlib import Path
from typing import Any

from backend.config import (
    _load_settings_json,
    _update_settings_json,
    get_config_requirements,
    load_config,
)
from backend.config_requirements import RequirementViolation
from backend.config_layers import ConfigLayer, ConfigLayerSource
from backend.application_network import reload_application_config
from backend.feature_flags import (
    DEFAULT_FEATURE_FLAGS,
    FEATURE_SPECS,
    coerce_feature_bool,
    feature_env_name,
    feature_flags_payload,
    normalize_feature_name,
    write_feature_values,
)
from backend.hooks.runtime import ConfigChangeHookBlocked, raise_if_config_change_blocked

ConfigChangeHook = Callable[..., Awaitable[Any]]


class FeatureFlagSettingsError(ValueError):
    def __init__(self, message: str, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.status_code = status_code


_EXPOSED_DESKTOP_FEATURE_FLAGS = frozenset({
    "shell_tool",
    "code_mode_prewarm",
    "code_mode_tool_description_first",
    "code_mode_only_strict_3p_tools",
    "model_catalog_in_context",
    "compaction_image_budget",
    "async_compaction",
    "deferred_executor",
    "realtime_conversation",
    "powershell_shell_version",
    "view_image",
    "default_mode_request_user_input",
    "token_budget",
    "request_permissions_tool",
    "exec_permission_approvals",
    "reactive_compact",
    "plugin_lifecycle_api",
    "plugins",
    "apps",
    "tool_suggest",
    "plugin_skills",
    "sdk_query",
    "mcp_roots",
    "mcp_elicitation",
    "mcp_websocket_transport",
    "mcp_streamable_http_transport",
    "mcp_tool_list_changed",
    "global_search",
    "agent_editor",
    "interrupt_on_cancel",
    "prevent_idle_sleep",
    "login_shell_package_path",
    "network_proxy",
    "respect_system_proxy",
})


def get_feature_flag_settings() -> dict[str, Any]:
    settings_data = ConfigLayer(ConfigLayerSource("user"), _load_settings_json()).config
    requirements = get_config_requirements()
    managed = requirements.feature_requirements
    overrides = _settings_overrides(settings_data)
    # The effective values must come from the same startup layer stack the
    # runtime resolves; a user-file-only projection missed profile-v2 layers.
    from backend.config import load_config_layer_stack

    stack = load_config_layer_stack(cwd=None)
    effective = feature_flags_payload(stack.effective_config(),
        managed_requirements=managed)
    flags: list[dict[str, Any]] = []
    for name in sorted(DEFAULT_FEATURE_FLAGS):
        # Source internal Stable/UnderDevelopment flags have no display_name.
        # Their real config values stay available in `effective`; they do not
        # create new desktop switches when a runtime capability is added.
        if name not in _EXPOSED_DESKTOP_FEATURE_FLAGS:
            continue
        env_name = feature_env_name(name)
        effective_item = effective.get(name, {})
        source = _resolve_feature_source(
            name,
            stack=stack,
            managed=managed,
            overrides=overrides,
            env_name=env_name,
        )
        spec = FEATURE_SPECS.get(name)
        flags.append({
            "name": name,
            "stage": spec.stage if spec is not None else None,
            "displayName": spec.display_name if spec is not None and spec.stage == "beta" else None,
            "description": spec.description if spec is not None and spec.stage == "beta" else None,
            "announcement": spec.announcement if spec is not None and spec.stage == "beta" else None,
            "default": DEFAULT_FEATURE_FLAGS[name],
            "enabled": bool(effective_item.get("enabled", DEFAULT_FEATURE_FLAGS[name])),
            "source": source,
            "override": overrides.get(name),
            "env_var": env_name,
            "env_override": coerce_feature_bool(os.environ[env_name], DEFAULT_FEATURE_FLAGS[name])
            if env_name in os.environ
            else None,
            "managed_value": bool(managed[name]) if name in managed else None,
            "managed_source": (
                requirements.source_for("features").to_payload()
                if name in managed and requirements.source_for("features") is not None
                else None
            ),
        })

    return {
        "flags": flags,
        "overrides": overrides,
        "effective": effective,
    }


async def update_feature_flag_settings(
    updates: Mapping[str, bool | None],
    *,
    settings_file: Path,
    config_change_hook: ConfigChangeHook,
) -> dict[str, Any]:
    requirements = get_config_requirements()
    normalized_updates: dict[str, bool | None] = {}
    for raw_name, value in updates.items():
        name = normalize_feature_name(str(raw_name))
        if name not in DEFAULT_FEATURE_FLAGS:
            raise FeatureFlagSettingsError(f"Unknown feature flag: {raw_name}", status_code=400)
        if value is not None and not isinstance(value, bool):
            raise FeatureFlagSettingsError(f"Feature flag '{name}' must be true, false, or null", status_code=400)
        if value is not None:
            try:
                requirements.ensure_feature_value(name, value)
            except RequirementViolation as exc:
                raise FeatureFlagSettingsError(str(exc), status_code=409) from exc
            if name == "unified_exec" and value is False and requirements.feature_requirements.get("unified_exec") is not False:
                raise FeatureFlagSettingsError(
                    "Feature flag 'unified_exec' is stable and cannot be disabled by user settings.",
                    status_code=409,
                )
        else:
            fallback_value = DEFAULT_FEATURE_FLAGS[name]
            try:
                requirements.ensure_feature_value(name, fallback_value)
            except RequirementViolation as exc:
                raise FeatureFlagSettingsError(str(exc), status_code=409) from exc
        normalized_updates[name] = value

    # Gate the live settings mutation before writing the user layer.  Managed
    # policy paths are normalized by the hook bridge to ``policy_settings``
    # and therefore remain audit-only.
    hook_result = await config_change_hook(
        source="feature_flags",
        file_path=str(settings_file),
    )
    try:
        raise_if_config_change_blocked(
            hook_result,
            source="feature_flags",
            file_path=str(settings_file),
        )
    except ConfigChangeHookBlocked as exc:
        raise FeatureFlagSettingsError(str(exc), status_code=409) from exc

    def apply_updates(settings_data: dict[str, Any]) -> None:
        write_feature_values(settings_data, normalized_updates)

    _update_settings_json(apply_updates)
    return {
        **get_feature_flag_settings(),
        "_config": reload_application_config(load_config),
    }


def _resolve_feature_source(
    name: str,
    *,
    stack: Any,
    managed: Mapping[str, Any],
    overrides: Mapping[str, bool],
    env_name: str,
) -> str:
    if name in managed:
        return "managed"
    if env_name in os.environ:
        return "env"
    layers = getattr(stack, "layers", ()) if stack is not None else ()
    for layer in reversed(layers):
        if getattr(layer, "disabled_reason", None):
            continue
        layer_cfg = getattr(layer, "config", None)
        if not isinstance(layer_cfg, Mapping):
            continue
        if name not in _settings_overrides(layer_cfg):
            continue
        layer_source = getattr(layer, "source", None)
        kind = str(getattr(layer_source, "kind", "") or "")
        profile = str(getattr(layer_source, "profile", "") or "")
        layer_file = str(getattr(layer_source, "file", "") or "")
        if kind in {"mdm", "enterprise_managed", "legacy_managed_config_file", "legacy_managed_config_mdm", "policy"}:
            return "managed"
        if profile:
            return "profile"
        if kind == "user":
            if not layer_file or Path(layer_file).name == "settings.json":
                return "settings"
            return "config"
        return kind or "config"
    if name in overrides:
        return "settings"
    return "default"


def _settings_overrides(settings_data: Mapping[str, Any]) -> dict[str, bool]:
    from backend.feature_flags import _settings_flags
    raw = _settings_flags(settings_data)
    overrides: dict[str, bool] = {}
    for raw_name, raw_value in raw.items():
        name = normalize_feature_name(str(raw_name))
        if name in DEFAULT_FEATURE_FLAGS:
            value = raw_value.get("enabled") if isinstance(raw_value, Mapping) else raw_value
            overrides[name] = coerce_feature_bool(value, DEFAULT_FEATURE_FLAGS[name])
    return dict(sorted(overrides.items()))
