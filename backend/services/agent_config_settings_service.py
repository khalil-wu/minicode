"""Agent settings projected from, and written to, their actual config layer."""
from __future__ import annotations

from collections.abc import Mapping, MutableMapping
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
import re
from typing import Any

import tomlkit

from backend import config_helpers
from backend.atomic_io import atomic_write_text, file_mutation_locks
from backend.config import _update_settings_json, load_config_layer_stack
from backend.config_layers import ConfigLayer, ConfigLayerStack, _deep_merge, _sanitize_project_config, merge_user_config_documents
from backend.hooks.runtime import raise_if_config_change_blocked, run_config_change_hook


AGENT_FIELDS = ("approval_policy", "sandbox_mode", "web_search", "network_access", "model_verbosity", "model_reasoning_summary", "service_tier")
MANAGED_SOURCES = frozenset({"mdm", "enterprise_managed", "session_flags", "legacy_managed_config_file", "legacy_managed_config_mdm", "policy"})
_DEFAULTS = {"approval_policy": "on-request", "sandbox_mode": "workspace-write", "web_search": "cached", "network_access": False,
             "model_verbosity": None, "model_reasoning_summary": "auto", "service_tier": None}


def _values(config: Mapping[str, Any]) -> dict[str, Any]:
    values = {key: deepcopy(config[key]) for key in AGENT_FIELDS if key != "network_access" and key in config}
    network = config.get("sandbox_workspace_write")
    if isinstance(network, Mapping) and "network_access" in network:
        values["network_access"] = network["network_access"]
    return values


def _scope_layers(stack: ConfigLayerStack) -> dict[str, ConfigLayer]:
    layers = stack.get_layers(include_disabled=True)
    user_layers = [layer for layer in layers if layer.source.kind == "user"]
    user = user_layers[-1]
    if not user.source.profile and len(user_layers) > 1:
        merged_user: dict[str, Any] = {}
        for item in user_layers:
            if not item.source.profile:
                _deep_merge(merged_user, item.config)
        user = ConfigLayer(user.source, merged_user)
    managed = next((layer for layer in reversed(layers) if layer.source.kind in MANAGED_SOURCES), None)
    projects = {f"project:{_scope_workspace(layer)}": layer for layer in layers if layer.source.kind == "project"}
    return {**projects, "user": user, **({"managed": managed} if managed is not None else {})}


def _scope_workspace(layer: ConfigLayer) -> str | None:
    return str(Path(layer.source.project_config_folder).parent) if layer.source.kind == "project" else None


def _scope_path(layer: ConfigLayer) -> str | None:
    if layer.source.kind == "project":
        return str(Path(layer.source.project_config_folder) / "config.toml")
    file = layer.source.file
    merged_files = layer.source.kind in MANAGED_SOURCES and layer.source.source_id == "managed_files" and "; " in file
    return file if file and not merged_files and Path(file).is_absolute() else None


def _origins(stack: ConfigLayerStack) -> dict[str, dict[str, Any]]:
    origins = stack.origins()
    result = {}
    for field in AGENT_FIELDS:
        key = "sandbox_workspace_write.network_access" if field == "network_access" else field
        origin = origins.get(key)
        if origin is not None:
            result[field] = origin.to_payload()
    return result


class AgentConfigWriteError(ValueError):
    """Structured config write failure preserving ValueError compatibility."""

    def __init__(self, message: str, *, code: str, path: str | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.path = path


def _split_toml_table_path(header_body: str) -> list[str]:
    """Split a TOML table header body like `mcp_servers."my-srv".env` into unquoted segments."""
    segments: list[str] = []
    current: list[str] = []
    quote: str | None = None
    escaped = False
    for ch in header_body:
        if quote is not None:
            if escaped:
                current.append(ch)
                escaped = False
            elif ch == "\\" and quote == '"':
                escaped = True
            elif ch == quote:
                quote = None
            else:
                current.append(ch)
        else:
            if ch in {'"', "'"}:
                quote = ch
            elif ch == ".":
                segment = "".join(current).strip()
                if segment:
                    segments.append(segment)
                current = []
            else:
                current.append(ch)
    tail = "".join(current).strip()
    if tail:
        segments.append(tail)
    return segments


def _split_toml_lhs_key_path(line: str) -> list[str] | None:
    """Return unquoted key segments on the left-hand side of a TOML assignment line."""
    stripped = line.lstrip()
    if not stripped or stripped.startswith(("#", "[")):
        return None
    lhs_chars: list[str] = []
    quote: str | None = None
    escaped = False
    found_eq = False
    for ch in stripped:
        if quote is not None:
            lhs_chars.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\" and quote == '"':
                escaped = True
            elif ch == quote:
                quote = None
        else:
            if ch in {'"', "'"}:
                quote = ch
                lhs_chars.append(ch)
            elif ch == "=":
                found_eq = True
                break
            elif ch == "#":
                return None
            else:
                lhs_chars.append(ch)
    if not found_eq:
        return None
    segments = _split_toml_table_path("".join(lhs_chars))
    return segments or None


def _extract_toml_header_segments(line: str) -> list[str] | None:
    stripped = line.strip()
    if not stripped.startswith("["):
        return None
    is_array_table = stripped.startswith("[[")
    open_len = 2 if is_array_table else 1
    close_token = "]]" if is_array_table else "]"
    quote: str | None = None
    escaped = False
    end_idx = -1
    idx = open_len
    while idx < len(stripped):
        ch = stripped[idx]
        if quote is not None:
            if escaped:
                escaped = False
            elif ch == "\\" and quote == '"':
                escaped = True
            elif ch == quote:
                quote = None
        else:
            if ch in {'"', "'"}:
                quote = ch
            elif stripped.startswith(close_token, idx):
                end_idx = idx
                break
        idx += 1
    if end_idx < 0:
        return None
    return _split_toml_table_path(stripped[open_len:end_idx])


def _locate_key_in_file(path_str: str | None, key_ref: str | None) -> tuple[int, int] | None:
    if not path_str or not key_ref:
        return None
    try:
        path = Path(path_str)
        if not path.is_file():
            return None
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return None
    parts = _split_toml_table_path(str(key_ref))
    if not parts:
        return None
    leaf = parts[-1]
    is_json = path.suffix.lower() == ".json"
    if is_json:
        key_pat = re.compile(rf'"{re.escape(leaf)}"\s*:')
        for idx, line in enumerate(lines, start=1):
            m = key_pat.search(line)
            if m is not None:
                return idx, m.start() + 1
        return None
    current_table: list[str] = []
    table_header_match: tuple[int, int] | None = None
    for idx, line in enumerate(lines, start=1):
        col = len(line) - len(line.lstrip()) + 1
        header_segments = _extract_toml_header_segments(line)
        if header_segments is not None:
            current_table = header_segments
            if header_segments == parts and table_header_match is None:
                table_header_match = (idx, col)
            continue
        lhs_segments = _split_toml_lhs_key_path(line)
        if lhs_segments is None:
            continue
        full_path = current_table + lhs_segments
        if full_path == parts:
            return idx, col
    return table_header_match


def _build_diagnostics(payload: Mapping[str, Any]) -> list[dict[str, Any]]:
    diagnostics: list[dict[str, Any]] = []
    seen_messages: set[str] = set()

    def _append(
        *,
        summary: str,
        details: str = "",
        path: str | None = None,
        key: str | None = None,
        code: str = "config_warning",
        severity: str = "warning",
        line: int | None = None,
        column: int | None = None,
    ) -> None:
        clean_path = str(path).strip() if path else None
        if clean_path and not Path(clean_path).is_absolute():
            clean_path = None
        if line is None and clean_path and key:
            loc = _locate_key_in_file(clean_path, key)
            if loc is not None:
                line, column = loc
        diag_range = (
            {
                "start": {"line": line, "column": column or 1},
                "end": {"line": line, "column": column or 1},
            }
            if line is not None
            else None
        )
        message = summary or details
        if message:
            seen_messages.add(message)
        diagnostics.append(
            {
                "path": clean_path,
                "line": line,
                "column": column,
                "range": diag_range,
                "summary": summary,
                "details": details,
                "message": message,
                "code": code,
                "severity": severity,
                **({"key": key} if key else {}),
            }
        )

    for item in payload.get("config_warnings", ()) or ():
        if not isinstance(item, Mapping):
            continue
        _append(
            summary=str(item.get("summary") or "").strip(),
            details=str(item.get("details") or "").strip(),
            path=item.get("path"),
            key=item.get("key"),
            code=str(item.get("kind") or "config_warning").strip() or "config_warning",
            severity="warning",
            line=item.get("line"),
            column=item.get("column"),
        )
    for item in payload.get("deprecation_notices", ()) or ():
        if not isinstance(item, Mapping):
            continue
        _append(
            summary=str(item.get("summary") or "").strip(),
            details=str(item.get("details") or "").strip(),
            path=item.get("path"),
            key=item.get("key"),
            code="deprecated_key",
            severity="warning",
            line=item.get("line"),
            column=item.get("column"),
        )
    for raw_error in payload.get("managed_policy_errors", ()) or ():
        msg = str(raw_error or "").strip()
        if msg and msg not in seen_messages:
            _append(summary=msg, code="managed_policy_error", severity="error")
    for raw_warning in payload.get("startup_warnings", ()) or ():
        msg = str(raw_warning or "").strip()
        if msg and msg not in seen_messages:
            _append(summary=msg, code="startup_warning", severity="warning")
    return diagnostics


def _permission_profiles_payload(stack: ConfigLayerStack) -> list[dict[str, Any]]:
    """User-defined `[permissions.<id>]` profiles for the Config (agent) page."""
    from backend.permissions.profiles import (
        build_permission_profile_catalog,
        extract_named_permission_profiles,
        resolve_permission_profile_toml,
    )

    raw_effective = stack.effective_config()
    named = extract_named_permission_profiles(raw_effective.get("permissions"))
    profiles: list[dict[str, Any]] = []
    for entry in build_permission_profile_catalog(stack):
        profile_id = str(entry.get("id") or "")
        if not profile_id or profile_id.startswith(":") or profile_id not in named:
            continue
        rules: dict[str, Any] = {}
        try:
            resolved = resolve_permission_profile_toml(named, profile_id)
            if isinstance(resolved, Mapping):
                rules = {key: deepcopy(resolved[key]) for key in ("filesystem", "network") if key in resolved}
        except Exception:
            rules = {}
        profiles.append({**entry, "rules": rules})
    return profiles



def _experimental_features_payload() -> list[dict[str, Any]]:
    """Beta-stage feature flags for the Config page's Experimental features section."""
    from backend.services.feature_flag_settings_service import get_feature_flag_settings

    try:
        payload = get_feature_flag_settings()
    except Exception:
        return []
    return [flag for flag in payload.get("flags", []) if flag.get("stage") == "beta"]


def _settings_payload(stack: ConfigLayerStack, workspace_root: str | None = None) -> dict[str, Any]:
    scopes = _scope_layers(stack)
    raw_effective_config = stack.effective_config()
    effective = {**_DEFAULTS, **_values(raw_effective_config)}
    requirements = {key: deepcopy(stack.requirements.value_for(key)) for key in (
        "allowed_approval_policies", "allowed_sandbox_modes", "allowed_web_search_modes", "allow_appshots",
    ) if stack.requirements.value_for(key) is not None}
    default = f"project:{Path(workspace_root).resolve()}" if workspace_root else "user"
    stack_payload = stack.to_payload()
    return {"path": scopes["user"].source.file, **effective, "effective": effective,
            "default_scope_id": default if default in scopes else next(iter(scopes)),
            "scopes": [{"id": key, "kind": "project" if layer.source.kind == "project" else key,
                        "path": _scope_path(layer), "workspace_root": _scope_workspace(layer), "version": layer.version,
                        "disabled_reason": layer.disabled_reason, "values": _values(layer.config),
                        "readonly": key == "managed", "source": layer.source.to_payload()}
                       for key, layer in scopes.items()],
            "origins": _origins(stack), "requirements": requirements,
            "permission_profiles": _permission_profiles_payload(stack),
            "default_permission_profile": raw_effective_config.get("default_permissions"),
            "experimental_features": _experimental_features_payload(),
            "warnings": stack_payload["startup_warnings"],
            "diagnostics": _build_diagnostics(stack_payload)}


def agent_config_settings(workspace_root: str | None = None) -> dict[str, Any]:
    return _settings_payload(load_config_layer_stack(cwd=Path(workspace_root) if workspace_root else None), workspace_root)


def agent_config_target(workspace_root: str | None = None, scope_id: str = "user") -> dict[str, str]:
    stack = load_config_layer_stack(cwd=Path(workspace_root) if workspace_root else None)
    layer = _scope_layers(stack).get(scope_id)
    if layer is None:
        raise ValueError("Configuration scope is no longer available.")
    path = _scope_path(layer)
    if path is None:
        raise ValueError("This configuration source has no individual file to open.")
    return {"path": str(Path(path).resolve()), "workspace_root": _scope_workspace(layer) or ""}


_FIELD_CHOICES = {
    "sandbox_mode": frozenset({"read-only", "workspace-write", "danger-full-access"}),
    "web_search": frozenset({"disabled", "cached", "indexed", "live"}),
    "model_verbosity": frozenset({"low", "medium", "high"}),
    "model_reasoning_summary": frozenset({"auto", "concise", "detailed", "none"}),
}


def _apply_updates(document: MutableMapping[str, Any], updates: dict[str, Any], *, file_path: str | None = None) -> None:
    for key, value in updates.items():
        if key == "network_access":
            table = document.get("sandbox_workspace_write")
            if value is None:
                if isinstance(table, MutableMapping):
                    table.pop("network_access", None)
            else:
                if table is None:
                    document["sandbox_workspace_write"] = {}
                    table = document["sandbox_workspace_write"]
                elif not isinstance(table, MutableMapping):
                    raise AgentConfigWriteError(
                        "sandbox_workspace_write must be a table/object. Edit config.toml directly to change network access.",
                        code="inline_sandbox_table",
                        path=file_path,
                    )
                try:
                    table["network_access"] = value
                except (TypeError, ValueError) as exc:
                    raise AgentConfigWriteError(
                        "This project uses an inline sandbox table. Edit config.toml directly to change network access.",
                        code="inline_sandbox_table",
                        path=file_path,
                    ) from exc
        elif value is None:
            document.pop(key, None)
        else:
            document[key] = value


def _validate_updates(updates: Mapping[str, Any]) -> None:
    for key, value in updates.items():
        if key not in AGENT_FIELDS:
            raise ValueError(f"Unsupported agent configuration field: {key}")
        if value is None:
            continue
        if key == "network_access":
            if not isinstance(value, bool):
                raise ValueError("network_access must be a boolean.")
            continue
        if key == "service_tier":
            # Catalog IDs are provider-defined and case-sensitive. The selected
            # model determines availability when projecting and sending a turn.
            if not isinstance(value, str) or not value or value.strip() != value or not value.isprintable():
                raise ValueError("service_tier must be a non-empty catalog ID.")
            continue
        allowed_values = _FIELD_CHOICES.get(key)
        if allowed_values is not None and (not isinstance(value, str) or value not in allowed_values):
            raise ValueError(f"{key} has unsupported value {value!r}.")


def _validate_requirements(stack: ConfigLayerStack, updates: dict[str, Any]) -> None:
    if updates.get("approval_policy") is not None:
        stack.requirements.ensure_approval_policy(updates["approval_policy"])
    for key, restriction in (("sandbox_mode", "allowed_sandbox_modes"), ("web_search", "allowed_web_search_modes")):
        if key == "web_search" and updates.get(key) == "disabled":
            continue
        allowed = stack.requirements.value_for(restriction)
        if updates.get(key) is not None and allowed is not None and updates[key] not in allowed:
            raise ValueError(f"{key} is restricted by administrator policy.")


def _write_layer(stack: ConfigLayerStack, layer: ConfigLayer, updates: dict[str, Any], expected_version: str | None) -> str:
    path = Path(_scope_path(layer))

    def document_layer(raw: Mapping[str, Any]) -> ConfigLayer:
        config = (merge_user_config_documents(config_helpers.STATE_ROOT, raw)
                  if layer.source.kind == "user" and not layer.source.profile else deepcopy(dict(raw)))
        if layer.source.kind == "project":
            _sanitize_project_config(config)
        return ConfigLayer(layer.source, config)

    def apply(document: MutableMapping[str, Any], raw: Mapping[str, Any]) -> None:
        if expected_version is not None and document_layer(raw).version != expected_version:
            raise ValueError("Configuration changed since it was read; reload before saving.")
        resets = [key for key, value in updates.items() if value is None]
        if resets:
            candidate = deepcopy(dict(raw))
            _apply_updates(candidate, updates)
            changed_layer = document_layer(candidate)
            changed_stack = replace(
                stack,
                layers=tuple(changed_layer if item.source == layer.source else item for item in stack.layers),
            )
            effective = {**_DEFAULTS, **_values(changed_stack.effective_config())}
            _validate_requirements(changed_stack, {key: effective[key] for key in resets})
        _apply_updates(document, updates, file_path=str(path))

    if layer.source.kind == "user" and not layer.source.profile:
        document = _update_settings_json(lambda document: apply(document, document), settings_file=path)
        return document_layer(document).version
    else:
        with file_mutation_locks([path]):
            document = tomlkit.parse(path.read_text(encoding="utf-8") if path.exists() else "")
            apply(document, document.unwrap())
            path.parent.mkdir(parents=True, exist_ok=True)
            atomic_write_text(path, tomlkit.dumps(document))
            return document_layer(document.unwrap()).version


async def update_agent_config_settings(updates: dict[str, Any], workspace_root: str | None = None, *,
                                       scope_id: str = "user", expected_version: str | None = None) -> dict[str, Any]:
    stack = load_config_layer_stack(cwd=Path(workspace_root) if workspace_root else None)
    layer = _scope_layers(stack).get(scope_id)
    if layer is None:
        raise ValueError("Configuration scope is no longer available.")
    if scope_id == "managed":
        raise ValueError("Administrator configuration is read-only.")
    if layer.is_disabled:
        raise ValueError(layer.disabled_reason)
    _validate_updates(updates)
    origins = _origins(stack)
    for field in updates:
        origin = origins.get(field)
        if origin is not None and origin["source"]["type"] in MANAGED_SOURCES:
            raise ValueError(f"{field} is managed by administrator policy.")
    _validate_requirements(stack, updates)
    path = _scope_path(layer)
    change_source = "project_settings" if layer.source.kind == "project" else "user_settings"
    result = await run_config_change_hook(source=change_source, file_path=path)
    raise_if_config_change_blocked(result, source=change_source, file_path=path)
    written_version = _write_layer(stack, layer, updates, expected_version)
    after_stack = load_config_layer_stack(cwd=Path(workspace_root) if workspace_root else None)
    after = _settings_payload(after_stack, workspace_root)
    origins = after_stack.origins()
    precedence = {item.source: index for index, item in enumerate(after_stack.get_layers())}
    fields = {}
    for key, requested in updates.items():
        effective = after["effective"][key]
        origin = after["origins"].get(key)
        field_path = "sandbox_workspace_write.network_access" if key == "network_access" else key
        overridden = origin is not None and precedence[origins[field_path].source] > precedence[layer.source] and requested != effective
        fields[key] = {"requested_value": requested, "effective_value": effective,
                       **({"overriding_source": origin} if overridden else {})}
    after["write"] = {"status": "overridden" if any("overriding_source" in field for field in fields.values()) else "applied",
                      "path": path, "version": written_version, "fields": fields}
    return after
