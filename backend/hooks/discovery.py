from __future__ import annotations

import copy
import json
import logging
import math
import re
import sys
from pathlib import Path
from typing import Any, Iterable, Mapping

from backend.atomic_io import canonical_file_path_key
from backend.hooks.models import (
    CODEX_HOOK_EVENTS,
    HookDefinition,
    HookEvent,
    HookLoadError,
    HookLoadWarning,
    HookSnapshot,
    HookSource,
    HookTrustStatus,
    normalized_hook_hash,
)
from backend.hooks.policy import event_policy
from backend.hooks.value_utils import coerce_bool as _coerce_bool

logger = logging.getLogger(__name__)

_EVENT_KEYS = frozenset(event.value for event in HookEvent)
_PASCAL_EVENT_KEYS = {"".join(part.title() for part in event.value.split("_")): event.value for event in HookEvent}
_CODEX_EVENT_KEYS = {"".join(part.title() for part in event.value.split("_")): event.value for event in CODEX_HOOK_EVENTS}
_CODEX_EVENT_VALUES = frozenset(_CODEX_EVENT_KEYS.values())
_TRUSTED_HOOK_STATE_LAYER_KINDS = frozenset({"user", "session_flags"})
_PLUGIN_TEMPLATE_RE = re.compile(
    r"\$\{(MINICODE_PLUGIN_ROOT|MINICODE_PLUGIN_DATA|PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|PLUGIN_DATA|CLAUDE_PLUGIN_DATA)\}"
)


def _expand_plugin_template(text: str, env: Mapping[str, str]) -> str:
    if not text or "${" not in text or not env:
        return text

    def _replace(match: re.Match[str]) -> str:
        replacement = env.get(match.group(1))
        return replacement if replacement else match.group(0)

    return _PLUGIN_TEMPLATE_RE.sub(_replace, text)


def _plugin_relative_source_path(source_path: str, plugin_root: str) -> str:
    raw_source = str(source_path or "").strip()
    if not raw_source:
        return "hooks.json"
    if plugin_root:
        try:
            rel = Path(raw_source).expanduser().resolve().relative_to(Path(plugin_root).expanduser().resolve())
            return rel.as_posix()
        except Exception:
            pass
    name = Path(raw_source).name
    return name or "hooks.json"


def discover_hook_snapshot(
    *,
    config_stack: Any,
    workspace_root: Path | None,
    workspace_trusted: bool,
    plugin_sources: Iterable[Mapping[str, Any]] | None = None,
    verify_plugin_content: bool = False,
) -> HookSnapshot:
    """Build one immutable, source-aware hook registry for a turn.

    Discovery follows lowest-precedence-first registry ordering. The resulting
    snapshot is the only configuration object consumed for this turn.
    """

    # codex-rs/hooks/src/engine/discovery.rs collects hook-load diagnostics.
    # Config startup diagnostics retain their config owner and are not hook
    # failures merely because a configuration layer was skipped.
    warnings: list[str] = []
    errors: list[HookLoadError] = []
    warning_records: list[HookLoadWarning] = []
    resolved_workspace_root = str(Path(workspace_root).resolve()) if workspace_root is not None else ""
    effective = config_stack.effective_config()
    requirements = config_stack.requirements
    managed_disable_all = requirements.disable_all_hooks is True
    effective_disable_all = _effective_bool(
        requirement_value=None,
        effective=effective,
        key="disable_all_hooks",
    )
    managed_only = _effective_bool(
        requirement_value=requirements.allow_managed_hooks_only,
        effective=effective,
        key="allow_managed_hooks_only",
    )
    plugin_only = requirements.restricts_customization_to_plugins("hooks")
    # A user/project disable_all_hooks setting is a customization gate, not an
    # enterprise kill switch. Managed/policy hooks remain executable; model it
    # as managed-only. Only the managed requirement can disable the registry.
    disable_all = managed_disable_all
    if not disable_all and effective_disable_all:
        managed_only = True
    allowed_urls = _effective_string_tuple(
        requirements.allowed_http_hook_urls,
        effective.get("allowed_http_hook_urls"),
    )
    allowed_env_vars = _effective_string_tuple(
        requirements.http_hook_allowed_env_vars,
        effective.get("http_hook_allowed_env_vars"),
    )

    disabled_reason = ""
    if disable_all:
        disabled_reason = "Hooks are disabled by the effective disable_all_hooks policy."
    if workspace_root is not None and not workspace_trusted:
        untrusted_warning = (
            f"{resolved_workspace_root} is not trusted; project hooks are disabled "
            "for the untrusted workspace."
        )
        warnings.append(untrusted_warning)
        warning_records.append(
            HookLoadWarning(
                message=untrusted_warning,
                source=HookSource.PROJECT,
                cwd=resolved_workspace_root,
            )
        )

    states = _hook_states(config_stack)
    entries: list[HookDefinition] = []
    display_order = 0

    managed_hooks = requirements.value_for("hooks")
    managed_source = requirements.source_for("hooks")
    if isinstance(managed_hooks, Mapping):
        source_path = str(getattr(managed_source, "location", "") or "<managed-requirements>/requirements.toml")
        display_order = _append_source(
            entries,
            warnings,
            warning_records=warning_records,
            hook_map=managed_hooks,
            source_path=source_path,
            source=HookSource.MANAGED_REQUIREMENTS,
            is_managed=True,
            trust_unlisted=False,
            states=states,
            display_order=display_order,
        )

    managed_hooks_location = str(getattr(managed_source, "location", "") or "")
    visited_hook_folders: set[str] = set()
    for layer in config_stack.get_layers():
        source, is_managed = _layer_source(layer.source)
        if not workspace_trusted and source == HookSource.PROJECT:
            continue
        if managed_only and not is_managed:
            continue
        if plugin_only and source != HookSource.PLUGIN and not is_managed:
            continue
        source_path = _layer_source_path(layer.source)
        layer_cwd = (
            _project_root_for_path(source_path, workspace_root)
            if source == HookSource.PROJECT
            else ""
        )
        layer_hooks = layer.config.get("hooks") if isinstance(layer.config, Mapping) else None
        duplicate_managed_projection = (
            is_managed
            and source_path
            and managed_hooks_location
            and source_path in managed_hooks_location.split("; ")
            and isinstance(managed_hooks, Mapping)
            and layer_hooks == managed_hooks
        )
        if isinstance(layer_hooks, Mapping) and not duplicate_managed_projection:
            display_order = _append_source(
                entries,
                warnings,
                warning_records=warning_records,
                hook_map=layer_hooks,
                source_path=source_path,
                source=source,
                is_managed=is_managed,
                trust_unlisted=False,
                states=states,
                display_order=display_order,
                cwd=layer_cwd,
            )

        folder = _layer_hook_folder(layer.source)
        if folder is None:
            continue
        folder_key = canonical_file_path_key(folder)
        if folder_key in visited_hook_folders:
            continue
        visited_hook_folders.add(folder_key)
        hook_file = folder / "hooks.json"
        hook_file_cwd = (
            _project_root_for_path(str(hook_file.resolve()), workspace_root)
            if source == HookSource.PROJECT
            else ""
        )
        payload = _read_json_object(
            hook_file,
            warnings,
            errors=errors,
            source=source,
            is_managed=is_managed,
            cwd=hook_file_cwd,
        )
        hook_map = payload.get("hooks") if isinstance(payload, Mapping) else None
        if isinstance(hook_map, Mapping):
            display_order = _append_source(
                entries,
                warnings,
                warning_records=warning_records,
                hook_map=hook_map,
                source_path=str(hook_file.resolve()),
                source=source,
                is_managed=is_managed,
                trust_unlisted=False,
                states=states,
                display_order=display_order,
                cwd=hook_file_cwd,
            )

    if plugin_sources is None:
        try:
            from backend.services.plugin_settings_service import (
                load_enabled_plugin_hook_sources,
            )

            plugin_sources = load_enabled_plugin_hook_sources(config_stack=config_stack)
        except Exception as exc:
            plugin_warning = f"Failed to discover plugin hooks: {exc}"
            warnings.append(plugin_warning)
            warning_records.append(
                HookLoadWarning(message=plugin_warning, source=HookSource.PLUGIN)
            )
            plugin_sources = ()
    plugin_content_hashes: dict[str, tuple[str | None, str | None]] = {}
    for raw_source in plugin_sources:
        plugin_managed = bool(raw_source.get("managed"))
        # The managed-only gate excludes plugin hooks even when plugin
        # enablement was policy-managed. Managed
        # state is not the same as a hook declaration originating in policy.
        if managed_only:
            continue
        hook_map = raw_source.get("hooks")
        if not isinstance(hook_map, Mapping):
            continue
        plugin_root = str(raw_source.get("plugin_root") or "")
        plugin_data_root = str(raw_source.get("plugin_data_root") or "")
        plugin_id = str(raw_source.get("plugin_id") or "")
        source_path = str(raw_source.get("source_path") or "<plugin>/hooks.json")
        scanned_content_hash: str | None = None
        if verify_plugin_content and plugin_root and not plugin_managed:
            if plugin_root not in plugin_content_hashes:
                from backend.hooks.plugin_trust import plugin_content_hash

                try:
                    plugin_content_hashes[plugin_root] = (
                        plugin_content_hash(Path(plugin_root).expanduser().resolve()),
                        None,
                    )
                except Exception as exc:
                    plugin_content_hashes[plugin_root] = (None, str(exc))
            scanned_content_hash, scan_err = plugin_content_hashes[plugin_root]
            if scan_err is not None:
                msg = f"Skipping plugin hooks in {source_path}: failed to fingerprint plugin contents: {scan_err}"
                warnings.append(msg)
                warning_records.append(
                    HookLoadWarning(
                        message=msg,
                        source=HookSource.PLUGIN,
                        source_path=source_path,
                        plugin_id=plugin_id,
                    )
                )
                errors.append(
                    HookLoadError(
                        path=source_path,
                        message=f"failed to fingerprint plugin contents: {scan_err}",
                        source=HookSource.PLUGIN,
                        plugin_id=plugin_id,
                    )
                )
                continue
        env = {
            "MINICODE_PLUGIN_ROOT": plugin_root,
            "MINICODE_PLUGIN_DATA": plugin_data_root,
            "PLUGIN_ROOT": plugin_root,
            "CLAUDE_PLUGIN_ROOT": plugin_root,
            "PLUGIN_DATA": plugin_data_root,
            "CLAUDE_PLUGIN_DATA": plugin_data_root,
        }
        display_order = _append_source(
            entries,
            warnings,
            warning_records=warning_records,
            hook_map=hook_map,
            source_path=source_path,
            source=HookSource.PLUGIN,
            is_managed=plugin_managed,
            trust_unlisted=False,
            states=states,
            display_order=display_order,
            plugin_id=plugin_id,
            plugin_root=plugin_root,
            plugin_data_root=plugin_data_root,
            env=env,
            config_stack=config_stack,
            plugin_content_hash_value=scanned_content_hash,
        )

    return HookSnapshot(
        entries=tuple(entries),
        warnings=tuple(dict.fromkeys(warnings)),
        errors=tuple(dict.fromkeys(errors)),
        warning_records=tuple(dict.fromkeys(warning_records)),
        config_fingerprint=str(getattr(config_stack, "fingerprint", "") or ""),
        workspace_trusted=workspace_trusted,
        disabled_reason=disabled_reason,
        allowed_http_hook_urls=allowed_urls,
        http_hook_allowed_env_vars=allowed_env_vars,
    )


def snapshot_from_settings(
    settings: Mapping[str, Any],
    *,
    workspace_root: Path | None,
    source_path: str = "<settings>",
) -> HookSnapshot:
    """Build a snapshot for callers that already own one settings object."""

    warnings: list[str] = []
    entries: list[HookDefinition] = []
    disabled = _coerce_bool(settings.get("disable_all_hooks"), False)
    hook_map = settings.get("hooks")
    if isinstance(hook_map, Mapping) and not disabled:
        _append_source(
            entries,
            warnings,
            hook_map=hook_map,
            source_path=source_path,
            source=HookSource.USER,
            is_managed=False,
            trust_unlisted=True,
            states={},
            display_order=0,
        )
    return HookSnapshot(
        entries=tuple(entries),
        warnings=tuple(warnings),
        workspace_trusted=True,
        disabled_reason="Hooks are disabled by disable_all_hooks." if disabled else "",
        allowed_http_hook_urls=_string_tuple_or_none(settings.get("allowed_http_hook_urls")),
        http_hook_allowed_env_vars=_string_tuple_or_none(settings.get("http_hook_allowed_env_vars")),
    )


def _append_source(
    entries: list[HookDefinition],
    warnings: list[str],
    *,
    warning_records: list[HookLoadWarning] | None = None,
    hook_map: Mapping[str, Any],
    source_path: str,
    source: HookSource,
    is_managed: bool,
    trust_unlisted: bool = False,
    states: Mapping[str, Mapping[str, Any]],
    display_order: int,
    plugin_id: str = "",
    plugin_root: str = "",
    plugin_data_root: str = "",
    env: Mapping[str, str] | None = None,
    cwd: str = "",
    config_stack: Any | None = None,
    plugin_content_hash_value: str | None = None,
) -> int:
    def _record_warning(msg: str) -> None:
        warnings.append(msg)
        if warning_records is not None:
            warning_records.append(
                HookLoadWarning(
                    message=msg,
                    source=source,
                    source_path=source_path,
                    is_managed=is_managed,
                    plugin_id=plugin_id,
                    cwd=cwd,
                )
            )

    for raw_event_name, raw_groups in hook_map.items():
        if str(raw_event_name) == "state":
            continue
        event = _PASCAL_EVENT_KEYS.get(str(raw_event_name), str(raw_event_name))
        if event not in _EVENT_KEYS:
            _record_warning(f"Skipping unknown hook event {raw_event_name!r} in {source_path}")
            continue
        if not isinstance(raw_groups, list):
            _record_warning(
                f"Skipping malformed hook event {raw_event_name!r} in {source_path}: expected a list of matcher groups"
            )
            continue
        for group_index, raw_group in enumerate(raw_groups):
            if not isinstance(raw_group, Mapping):
                _record_warning(
                    f"Skipping malformed {event} hook matcher group at index {group_index} in {source_path}"
                )
                continue
            matcher = _optional_text(raw_group.get("matcher"))
            handlers = raw_group.get("hooks")
            if not isinstance(handlers, list):
                _record_warning(
                    f"Skipping malformed {event} hook group at index {group_index} in {source_path}: expected a 'hooks' list"
                )
                continue
            for handler_index, raw_handler in enumerate(handlers):
                if not isinstance(raw_handler, Mapping):
                    _record_warning(
                        f"Skipping malformed {event} hook handler at index {group_index}:{handler_index} in {source_path}"
                    )
                    continue
                before_warnings = len(warnings)
                definition = _definition_from_handler(
                    raw_handler,
                    event=event,
                    matcher=matcher,
                    source_path=source_path,
                    source=source,
                    is_managed=is_managed,
                    trust_unlisted=trust_unlisted,
                    states=states,
                    group_index=group_index,
                    handler_index=handler_index,
                    display_order=display_order,
                    plugin_id=plugin_id,
                    plugin_root=plugin_root,
                    plugin_data_root=plugin_data_root,
                    env=env or {},
                    warnings=warnings,
                    config_stack=config_stack,
                    plugin_content_hash_value=plugin_content_hash_value,
                )
                if warning_records is not None:
                    for msg in warnings[before_warnings:]:
                        warning_records.append(
                            HookLoadWarning(
                                message=msg,
                                source=source,
                                source_path=source_path,
                                is_managed=is_managed,
                                plugin_id=plugin_id,
                                cwd=cwd,
                            )
                        )
                if definition is not None:
                    entries.append(definition)
                    display_order += 1
    return display_order


def _definition_from_handler(
    raw_handler: Mapping[str, Any],
    *,
    event: str,
    matcher: str | None,
    source_path: str,
    source: HookSource,
    is_managed: bool,
    trust_unlisted: bool = False,
    states: Mapping[str, Mapping[str, Any]],
    group_index: int,
    handler_index: int,
    display_order: int,
    plugin_id: str,
    plugin_root: str,
    plugin_data_root: str,
    env: Mapping[str, str],
    warnings: list[str],
    config_stack: Any | None = None,
    plugin_content_hash_value: str | None = None,
) -> HookDefinition | None:
    handler_type = str(raw_handler.get("type") or "command").strip().lower()
    if handler_type not in {"command", "prompt", "agent", "http", "mcp_tool"}:
        warnings.append(f"Skipping unsupported {handler_type!r} hook in {source_path}")
        return None
    if event in _CODEX_EVENT_VALUES and handler_type in {"prompt", "agent", "http"}:
        warnings.append(f"Skipping {handler_type} {event} hook in {source_path}: handler type is not supported by Codex")
        return None
    command = str(raw_handler.get("command") or "").strip()
    if sys.platform == "win32":
        windows_command = raw_handler.get("commandWindows", raw_handler.get("command_windows"))
        if windows_command is not None:
            command = str(windows_command).strip()
    prompt = str(raw_handler.get("prompt") or "").strip()
    url = str(raw_handler.get("url") or "").strip()
    server = str(raw_handler.get("server") or "").strip()
    tool = str(raw_handler.get("tool") or "").strip()
    mcp_input = raw_handler.get("input", {})
    if handler_type == "mcp_tool" and (not server or not tool or not isinstance(mcp_input, Mapping)):
        warnings.append(f"Skipping MCP tool hook in {source_path}: server, tool and object input are required")
        return None
    if handler_type == "mcp_tool" and event == "session_end":
        warnings.append(f"Skipping MCP tool SessionEnd hook in {source_path}: SessionEnd MCP hooks are not supported")
        return None
    if event == "interrupt" and handler_type not in {"command", "mcp_tool"}:
        warnings.append(f"Skipping {handler_type} Interrupt hook in {source_path}: Interrupt supports command and MCP tool hooks")
        return None
    if handler_type == "command" and not command:
        warnings.append(f"Skipping empty command hook in {source_path}")
        return None
    if handler_type in {"prompt", "agent"} and not prompt:
        warnings.append(f"Skipping empty {handler_type} hook in {source_path}")
        return None
    if handler_type == "http" and not url:
        warnings.append(f"Skipping empty HTTP hook URL in {source_path}")
        return None
    if handler_type == "http" and not event_policy(event).http_allowed:
        warnings.append(f"Skipping HTTP {event} hook in {source_path}: event does not support HTTP hooks")
        return None

    policy = event_policy(event)
    timeout = _positive_float(raw_handler.get("timeout"))
    if (
        timeout is not None
        and policy.max_timeout_seconds is not None
        and timeout > policy.max_timeout_seconds
    ):
        warnings.append(
            f"Clamping {event} hook timeout to {policy.max_timeout_seconds:g}s in {source_path}"
        )
        timeout = policy.max_timeout_seconds
    async_rewake = event not in _CODEX_EVENT_VALUES and handler_type != "mcp_tool" and _coerce_bool(raw_handler.get("async_rewake"), False)
    run_async = handler_type == "command" and (
        _coerce_bool(raw_handler.get("async"), False) or async_rewake
    )
    if event == "session_end" and run_async:
        warnings.append(f"Running async SessionEnd hook synchronously in {source_path}")
        run_async = False

    normalized = copy.deepcopy(dict(raw_handler))
    normalized["type"] = handler_type
    if handler_type == "command":
        normalized["command"] = command
        normalized.pop("commandWindows", None)
        normalized.pop("command_windows", None)
        if source == HookSource.PLUGIN:
            command = _expand_plugin_template(command, env)
    current_hash = normalized_hook_hash(event=event, matcher=matcher, handler=normalized)
    legacy_key = f"{source_path}:{event}:{group_index}:{handler_index}"
    if source == HookSource.PLUGIN and plugin_id:
        rel_source = _plugin_relative_source_path(source_path, plugin_root)
        key = f"plugin:{plugin_id}:{rel_source}:{event}:{group_index}:{handler_index}"
        state = states.get(key) or states.get(legacy_key, {})
    else:
        key = legacy_key
        state = states.get(key, {})
    if source == HookSource.PLUGIN and plugin_id:
        from backend.plugins.bundled_hooks import is_allowlisted_bundled_cleanup_hook

        builtin = is_allowlisted_bundled_cleanup_hook(
            plugin_id=plugin_id,
            event=event,
            matcher=matcher,
            handler=normalized,
            app_connector_id=None,
        )
    else:
        builtin = False
    enabled = is_managed or builtin or state.get("enabled") is not False
    raw_trusted_hash = str(state.get("trusted_hash") or "")
    trusted_content_hash = str(state.get("trusted_content_hash") or "")
    if "/" in raw_trusted_hash:
        decl_part, content_part = raw_trusted_hash.split("/", 1)
        trusted_hash = decl_part
        if not trusted_content_hash and content_part:
            trusted_content_hash = content_part
    else:
        trusted_hash = raw_trusted_hash

    plugin_trust: Any | None = None
    if (
        source == HookSource.PLUGIN
        and not is_managed
        and not builtin
        and plugin_root
        and plugin_id
        and trusted_hash
    ):
        from backend.hooks.plugin_trust import PluginHookTrust, legacy_trust_path

        plugin_trust = PluginHookTrust(
            root=Path(plugin_root).expanduser().resolve(),
            declaration_hash=current_hash,
            trusted_hash=trusted_hash,
            trusted_content_hash=trusted_content_hash or None,
            legacy_path=legacy_trust_path(config_stack, plugin_id),
        )

    if is_managed:
        trust_status = HookTrustStatus.MANAGED
    elif builtin:
        trust_status = HookTrustStatus.TRUSTED
    elif plugin_content_hash_value is not None and plugin_trust is not None:
        try:
            trust_status = (
                HookTrustStatus.TRUSTED
                if plugin_trust.matches_hash(plugin_content_hash_value)
                else HookTrustStatus.MODIFIED
            )
        except Exception as exc:
            warnings.append(
                f"Skipping plugin hook in {source_path}: failed to migrate hook trust: {exc}"
            )
            return None
    elif trusted_hash and trusted_hash == current_hash:
        trust_status = HookTrustStatus.TRUSTED
    elif trusted_hash:
        trust_status = HookTrustStatus.MODIFIED
    elif trust_unlisted:
        trust_status = HookTrustStatus.TRUSTED
    else:
        trust_status = HookTrustStatus.UNTRUSTED

    raw_headers = raw_handler.get("headers")
    headers = (
        {str(name): str(value) for name, value in raw_headers.items()}
        if isinstance(raw_headers, Mapping)
        else {}
    )
    allowed_env = _string_tuple(raw_handler.get("allowed_env_vars"))
    additional_limit = _nonnegative_int(
        raw_handler.get("additionalContextLimit")
    )
    if additional_limit is not None and not policy.additional_context:
        warnings.append(
            f"Ignoring additional_context_limit for {event} hook in {source_path}"
        )
        additional_limit = None
    return HookDefinition(
        key=key,
        event=event,
        handler_type=handler_type,
        matcher=matcher,
        source_path=source_path,
        source=source,
        display_order=display_order,
        command=command,
        prompt=prompt,
        url=url,
        server=server,
        tool=tool,
        input=copy.deepcopy(dict(mcp_input)) if handler_type == "mcp_tool" else {},
        headers=headers,
        allowed_env_vars=allowed_env,
        env=env,
        timeout_seconds=timeout,
        run_async=run_async,
        async_rewake=async_rewake,
        once=_coerce_bool(raw_handler.get("once"), False),
        condition=str(raw_handler.get("if") or "").strip(),
        model=str(raw_handler.get("model") or "").strip(),
        shell=str(raw_handler.get("shell") or "").strip().lower(),
        status_message=str(raw_handler.get("statusMessage") or raw_handler.get("status_message") or "").strip(),
        additional_context_limit=additional_limit,
        plugin_id=plugin_id,
        plugin_root=plugin_root,
        plugin_data_root=plugin_data_root,
        is_managed=is_managed,
        builtin=builtin,
        enabled=enabled,
        current_hash=current_hash,
        trusted_hash=trusted_hash,
        trusted_content_hash=trusted_content_hash,
        trust_status=trust_status,
        plugin_trust=plugin_trust,
    )


def _hook_states(config_stack: Any) -> dict[str, Mapping[str, Any]]:
    states: dict[str, dict[str, Any]] = {}
    for layer in config_stack.get_layers():
        kind = str(getattr(layer.source, "kind", "") or "")
        if kind not in _TRUSTED_HOOK_STATE_LAYER_KINDS:
            continue
        hooks = layer.config.get("hooks") if isinstance(layer.config, Mapping) else None
        raw_states = hooks.get("state") if isinstance(hooks, Mapping) else None
        if not isinstance(raw_states, Mapping):
            continue
        for key, value in raw_states.items():
            if not isinstance(value, Mapping):
                continue
            merged = states.setdefault(str(key), {})
            if "enabled" in value and value.get("enabled") is not None:
                merged["enabled"] = value.get("enabled")
            if value.get("trusted_hash"):
                merged["trusted_hash"] = value.get("trusted_hash")
                if value.get("trusted_content_hash"):
                    merged["trusted_content_hash"] = value.get("trusted_content_hash")
                else:
                    merged.pop("trusted_content_hash", None)
            elif value.get("trusted_content_hash"):
                merged["trusted_content_hash"] = value.get("trusted_content_hash")
    return states


def _layer_source(source: Any) -> tuple[HookSource, bool]:
    kind = str(getattr(source, "kind", "unknown") or "unknown")
    mapping = {
        "system": HookSource.SYSTEM,
        "user": HookSource.USER,
        "project": HookSource.PROJECT,
        "policy": HookSource.POLICY,
        "mdm": HookSource.MDM,
        "enterprise_managed": HookSource.ENTERPRISE_MANAGED,
        "session_flags": HookSource.SESSION_FLAGS,
        "legacy_managed_config_file": HookSource.LEGACY_MANAGED_CONFIG_FILE,
        "legacy_managed_config_mdm": HookSource.LEGACY_MANAGED_CONFIG_MDM,
    }
    hook_source = mapping.get(kind, HookSource.UNKNOWN)
    return hook_source, kind in {
        "system",
        "policy",
        "mdm",
        "enterprise_managed",
        "legacy_managed_config_file",
        "legacy_managed_config_mdm",
    }


def _layer_source_path(source: Any) -> str:
    file_path = str(getattr(source, "file", "") or "")
    if file_path:
        return file_path
    project_folder = str(getattr(source, "project_config_folder", "") or "")
    if project_folder:
        return str(Path(project_folder) / "config.toml")
    source_id = str(getattr(source, "source_id", "") or "")
    return f"<{getattr(source, 'kind', 'unknown')}:{source_id}>/config.toml"


def _layer_hook_folder(source: Any) -> Path | None:
    project_folder = str(getattr(source, "project_config_folder", "") or "")
    if project_folder:
        return Path(project_folder)
    kind = str(getattr(source, "kind", "") or "")
    file_path = str(getattr(source, "file", "") or "")
    if not file_path or "; " in file_path:
        return None
    candidate = Path(file_path)
    name = candidate.name.casefold()
    if name == "config.toml" or (
        kind == "user" and (name == "settings.json" or name.endswith(".config.toml"))
    ):
        return candidate.parent
    return None


def _project_root_for_path(source_path: str, workspace_root: Path | None) -> str:
    if source_path and not source_path.startswith("<"):
        candidate = Path(source_path)
        parent = candidate.parent
        if parent.name.casefold() in {".minicode", ".codex"}:
            return str(parent.parent)
        return str(parent)
    if workspace_root is not None:
        return str(Path(workspace_root).resolve())
    return ""


def _read_json_object(
    path: Path,
    warnings: list[str],
    *,
    errors: list[HookLoadError] | None = None,
    source: HookSource = HookSource.UNKNOWN,
    is_managed: bool = False,
    plugin_id: str = "",
    cwd: str = "",
) -> Mapping[str, Any]:
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {}
    except (OSError, UnicodeDecodeError) as exc:
        warnings.append(f"Failed to read hook settings {path}: {exc}")
        if errors is not None:
            errors.append(
                HookLoadError(
                    path=str(path.resolve()),
                    message=f"Failed to read hook settings: {exc}",
                    source=source,
                    is_managed=is_managed,
                    plugin_id=plugin_id,
                    cwd=cwd,
                )
            )
        return {}
    try:
        value = json.loads(raw)
    except json.JSONDecodeError as exc:
        warnings.append(f"Failed to parse hook settings {path}: {exc}")
        if errors is not None:
            errors.append(
                HookLoadError(
                    path=str(path.resolve()),
                    message=f"Failed to parse hook settings: {exc}",
                    source=source,
                    is_managed=is_managed,
                    plugin_id=plugin_id,
                    cwd=cwd,
                )
            )
        return {}
    if not isinstance(value, Mapping):
        warnings.append(f"Hook settings {path} must contain a JSON object")
        if errors is not None:
            errors.append(
                HookLoadError(
                    path=str(path.resolve()),
                    message="Hook settings must contain a JSON object",
                    source=source,
                    is_managed=is_managed,
                    plugin_id=plugin_id,
                    cwd=cwd,
                )
            )
        return {}
    return value


def _effective_bool(
    *,
    requirement_value: bool | None,
    effective: Mapping[str, Any],
    key: str,
) -> bool:
    if requirement_value is not None:
        return requirement_value
    return _coerce_bool(effective.get(key), False)


def _effective_string_tuple(
    requirement_value: tuple[str, ...] | None,
    effective_value: Any,
) -> tuple[str, ...] | None:
    if requirement_value is not None:
        return requirement_value
    return _string_tuple_or_none(effective_value)


def _string_tuple_or_none(value: Any) -> tuple[str, ...] | None:
    if value is None:
        return None
    return _string_tuple(value)


def _string_tuple(value: Any) -> tuple[str, ...]:
    if not isinstance(value, (list, tuple)):
        return ()
    return tuple(str(item) for item in value if isinstance(item, str) and item)


def _optional_text(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value)
    return text if text else None


def _positive_float(value: Any) -> float | None:
    if value in (None, "") or isinstance(value, bool):
        return None
    try:
        parsed = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return parsed if math.isfinite(parsed) and parsed > 0 else None


def _nonnegative_int(value: Any) -> int | None:
    if value in (None, "") or isinstance(value, bool):
        return None
    try:
        parsed = int(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return parsed if parsed >= 0 else None
