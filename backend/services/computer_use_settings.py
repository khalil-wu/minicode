"""Provider-aware settings for the current window's actual CUA selection."""
from __future__ import annotations

from collections.abc import Mapping
from dataclasses import asdict, dataclass, field, replace
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from typing import Any

from fastapi import HTTPException

from backend.mcp.cua_approval_store import NativeAppApprovalStore, native_approval_home
from backend.mcp.cua_repl import CuaRuntime, is_configured_cua
from backend.owner_scope import canonical_workspace_root
from backend.services.computer_use_controls import computer_use_plugin_controls

_VALID_CUA_ACCESS_POLICIES = frozenset({"allow", "deny", "ask", "prompt"})


def _normalize_cua_access(raw: Any, *, field_name: str) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str) or raw.strip().lower() not in _VALID_CUA_ACCESS_POLICIES:
        raise ValueError(f"{field_name} must be one of: allow, deny, ask, prompt")
    norm = raw.strip().lower()
    return "ask" if norm == "prompt" else norm


@dataclass(frozen=True)
class ComputerUsePolicyConfig:
    """1:1 Codex `ComputerUseConfigToml` (codex-rs/config/src/computer_use.rs:7-36)."""

    default_app_access: str | None = None
    macos_bundle_ids: dict[str, str] = field(default_factory=dict)
    windows_aumids: dict[str, str] = field(default_factory=dict)
    windows_exes: tuple[dict[str, str | None], ...] = ()

    @classmethod
    def from_mapping(cls, raw: Any) -> "ComputerUsePolicyConfig":
        if raw is None:
            return cls()
        if not isinstance(raw, Mapping):
            raise ValueError("computer_use must be a table/object")
        allowed = {"default_app_access", "macos", "windows"}
        unknown = sorted(str(k) for k in raw if k not in allowed)
        if unknown:
            raise ValueError(f"computer_use has unknown field(s): {', '.join(unknown)}")
        default_app_access = _normalize_cua_access(
            raw.get("default_app_access"), field_name="computer_use.default_app_access"
        )
        macos_bundle_ids: dict[str, str] = {}
        macos_raw = raw.get("macos")
        if macos_raw is not None:
            if not isinstance(macos_raw, Mapping):
                raise ValueError("computer_use.macos must be a table/object")
            bundles = macos_raw.get("bundle_ids")
            if bundles is not None:
                if not isinstance(bundles, Mapping):
                    raise ValueError("computer_use.macos.bundle_ids must be a table/object")
                for bid, act in bundles.items():
                    norm = _normalize_cua_access(act, field_name=f"computer_use.macos.bundle_ids.{bid}")
                    if norm is not None:
                        macos_bundle_ids[str(bid).strip()] = norm
        windows_aumids: dict[str, str] = {}
        windows_exes: list[dict[str, str | None]] = []
        win_raw = raw.get("windows")
        if win_raw is not None:
            if not isinstance(win_raw, Mapping):
                raise ValueError("computer_use.windows must be a table/object")
            aumids = win_raw.get("aumids")
            if aumids is not None:
                if not isinstance(aumids, Mapping):
                    raise ValueError("computer_use.windows.aumids must be a table/object")
                for aid, act in aumids.items():
                    norm = _normalize_cua_access(act, field_name=f"computer_use.windows.aumids.{aid}")
                    if norm is not None:
                        windows_aumids[str(aid).strip()] = norm
            exes = win_raw.get("exes")
            if exes is not None:
                if not isinstance(exes, list):
                    raise ValueError("computer_use.windows.exes must be an array")
                for idx, entry in enumerate(exes):
                    if not isinstance(entry, Mapping):
                        raise ValueError(f"computer_use.windows.exes[{idx}] must be a table/object")
                    norm = _normalize_cua_access(entry.get("access"), field_name=f"computer_use.windows.exes[{idx}].access")
                    if norm is None:
                        raise ValueError(f"computer_use.windows.exes[{idx}].access is required")
                    windows_exes.append(
                        {
                            "publisher_name": str(entry.get("publisher_name") or ""),
                            "product_name": str(entry.get("product_name") or ""),
                            "binary_name": str(entry.get("binary_name")) if entry.get("binary_name") is not None else None,
                            "access": norm,
                        }
                    )
        return cls(
            default_app_access=default_app_access,
            macos_bundle_ids=macos_bundle_ids,
            windows_aumids=windows_aumids,
            windows_exes=tuple(windows_exes),
        )


def resolve_computer_use_policy(config_or_stack: Any = None) -> ComputerUsePolicyConfig:
    """Resolve effective `ComputerUsePolicyConfig` (including managed requirements deny-wins)."""
    if isinstance(config_or_stack, ComputerUsePolicyConfig):
        return config_or_stack
    if isinstance(config_or_stack, Mapping):
        return ComputerUsePolicyConfig.from_mapping(config_or_stack.get("computer_use"))
    direct = getattr(config_or_stack, "computer_use", None)
    if isinstance(direct, ComputerUsePolicyConfig):
        return direct
    stack = getattr(config_or_stack, "config_layer_stack", config_or_stack)
    if stack is None:
        try:
            from backend.config import load_config_layer_stack

            stack = load_config_layer_stack(cwd=None)
        except Exception:
            return ComputerUsePolicyConfig()
    effective = stack.effective_config() if callable(getattr(stack, "effective_config", None)) else {}
    base = ComputerUsePolicyConfig.from_mapping(effective.get("computer_use") if isinstance(effective, Mapping) else None)
    req_raw = getattr(getattr(stack, "requirements", None), "raw", None)
    if isinstance(req_raw, Mapping) and req_raw.get("computer_use") is not None:
        managed = ComputerUsePolicyConfig.from_mapping(req_raw.get("computer_use"))
        default_access = (
            "deny"
            if managed.default_app_access == "deny" or base.default_app_access == "deny"
            else managed.default_app_access or base.default_app_access
        )
        return ComputerUsePolicyConfig(
            default_app_access=default_access,
            macos_bundle_ids={**base.macos_bundle_ids, **managed.macos_bundle_ids},
            windows_aumids={**base.windows_aumids, **managed.windows_aumids},
            windows_exes=(*base.windows_exes, *managed.windows_exes),
        )
    return base


def evaluate_computer_use_app_access(
    app_identity: Mapping[str, Any],
    policy: ComputerUsePolicyConfig,
) -> str | None:
    """Evaluate `[computer_use]` policy for one target app -> 'allow' | 'deny' | 'ask' | None."""
    bundle_id = str(app_identity.get("bundle_id") or "").strip()
    if bundle_id and bundle_id in policy.macos_bundle_ids:
        return policy.macos_bundle_ids[bundle_id]
    aumid = str(app_identity.get("aumid") or "").strip()
    if aumid and aumid in policy.windows_aumids:
        return policy.windows_aumids[aumid]
    pub = str(app_identity.get("publisher_name") or "").strip()
    prod = str(app_identity.get("product_name") or "").strip()
    binary = str(app_identity.get("binary_name") or "").strip()
    for exe in policy.windows_exes:
        if exe["publisher_name"] == pub and exe["product_name"] == prod:
            if exe["binary_name"] is None or exe["binary_name"] == binary:
                return exe["access"]
    return policy.default_app_access


def capture_ws_session_state(manager, session_id: str) -> dict:
    """Snapshot event-loop-owned session & thread runtime state safely on the loop."""
    session = manager.get_session(session_id)
    if session is None:
        raise HTTPException(404, "The original settings session is no longer connected")
    active = session.active_conversation_id or None
    root = session.session_lifecycle.workspace_root_for_conversation()
    mcp = session._mcp_manager_for_workspace(root)
    receiving_ids: set[str] = set()
    receiving_known = active is None
    if active:
        thread = manager.execution_contexts.thread_runtime_for(session.conversation_repo.store_instance_id(), active)
        if thread is not None:
            if thread.thread_environments is not None:
                receiving_ids.update(selection.environment_id for selection in thread.thread_environments.selections())
                receiving_known = bool(receiving_ids)
            pool = thread.cua_repl_companions
            companion = pool.instances.get(pool.active_key) if pool is not None else None
            if companion is not None:
                receiving_ids.add(companion.config.environment_id)
                receiving_known = True
    return {
        "session_id": session_id,
        "active": active,
        "root": root,
        "mcp": mcp,
        "receiving_ids": tuple(sorted(receiving_ids)),
        "receiving_known": receiving_known,
    }


def _selection(manager, session_id, conversation_id, workspace_root, *, session_state: dict | None = None):
    state = session_state if session_state is not None else capture_ws_session_state(manager, session_id)
    active = state["active"]
    root = state["root"]
    if (conversation_id or None) != active or canonical_workspace_root(workspace_root) != canonical_workspace_root(root):
        raise HTTPException(409, "The settings conversation or workspace has changed")
    owner = {"session_id": session_id, "conversation_id": active, "workspace_root": str(root) if root else None}
    mcp = state["mcp"]
    try:
        configs = [config for config in mcp.load_config() if is_configured_cua(config)] if mcp is not None else []
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    if len(configs) > 1:
        raise HTTPException(422, "The receiving settings scope has more than one selected CUA provider")
    selected = configs[0] if configs else None
    receiving_ids = state["receiving_ids"]
    receiving_known = state["receiving_known"]
    controls, revision = [], None
    if (receiving_known and all(identity == "local" for identity in receiving_ids)
            and (os.name == "nt" or sys.platform == "darwin")
            and (selected is None or selected.environment_id == "local")):
        from backend.mcp.cua_selection import _BUNDLED_SYSTEM_CUA_SOURCES

        # The hidden system bundle reserves cua_repl even before the user opts
        # in. Keep the receiver and its selection token, but let the visible
        # plugin own the install/toggle row (desktop 401470, e2/e8).
        system_default = (
            selected is not None and not selected.enabled and not selected.disabled_reason
            and selected.source in _BUNDLED_SYSTEM_CUA_SOURCES
            and selected.source == f"plugin:{selected.plugin_id}"
            and selected.plugin_server_name == "cua_repl"
        )
        controls, revision, installed, stack = computer_use_plugin_controls(
            owner["workspace_root"], selected.plugin_id if selected else None,
            disabled_bundle_manager=mcp if system_default else None,
        )
        if selected is None and installed is not None and mcp is not None:
            from backend.mcp.cua_repl import plugin_cua_declaration
            try:
                declared = plugin_cua_declaration(mcp, installed, config_stack=stack)
                if declared is not None:
                    selected = replace(declared, enabled=declared.enabled and installed["enabled"])
            except ValueError as error:
                raise HTTPException(422, str(error)) from error
    selection_id = hashlib.sha256(json.dumps([owner, asdict(selected) if selected else None,
        receiving_ids, receiving_known, revision], sort_keys=True).encode()).hexdigest() if selected or controls else None
    return owner, selected, selection_id, receiving_ids, receiving_known, controls


def _payload(owner, selected, selection_id, receiving_ids, receiving_known):
    cua_policy = resolve_computer_use_policy()
    payload = {"owner": owner, "provider_id": None, "selection_id": selection_id, "navigation_visible": False,
        "available": False, "status": "not_configured", "reason": None,
        "default_app_access": cua_policy.default_app_access,
        "capabilities": {"persistent_approvals": False, "revoke_app_approval": False, "persist_modes": [],
            "sound_mode": False, "locked_use": False}, "approved_apps": None, "controls": []}
    if selected is None:
        return payload
    provider = selected.env.get("MINICODE_CUA_PROVIDER", "installed-source")
    payload["provider_id"] = provider
    if not selected.enabled:
        denied = bool(selected.disabled_reason)
        return {**payload, "navigation_visible": denied, "status": "policy_denied" if denied else "disabled",
            "reason": selected.disabled_reason or "The selected Computer Use provider is disabled"}
    if not receiving_known:
        return {**payload, "status": "unsupported", "reason": "The original receiving environment is not captured for this conversation"}
    if selected.environment_id != "local" or any(identity != "local" for identity in receiving_ids):
        return {**payload, "status": "unsupported", "reason": "Persistent app settings cannot manage a remote or mixed receiving store"}
    if provider == "installed-source":
        if os.name != "nt":
            return {**payload, "status": "unsupported", "reason": "The selected installed Computer Use provider requires a Windows receiving host"}
        try:
            CuaRuntime.selected(selected)
        except (ValueError, OSError) as error:
            return {**payload, "status": "unavailable", "reason": str(error)}
        # Never infer an arbitrary installed helper's store format from the
        # current desktop UI version, and never touch the user's Codex home.
        return {**payload, "available": True, "status": "ready",
            "reason": "Persistent app approval management is unsupported for this selected installed runtime contract"}
    from backend.mcp.native_cua_runtime import MACOS_PROVIDER, receiving_implementation
    receiving_os = "windows" if os.name == "nt" else "macos" if sys.platform == "darwin" else sys.platform
    try:
        implementation = receiving_implementation(provider, receiving_os)
    except ValueError as error:
        return {**payload, "status": "unsupported", "reason": str(error)}
    command = selected.command
    if not command or not (Path(command).is_file() or shutil.which(command)):
        return {**payload, "status": "unavailable", "reason": "The selected Computer Use Node executable is unavailable"}
    if implementation == MACOS_PROVIDER:
        from backend.mcp.native_cua_macos import probe_native_macos
        try:
            probe_native_macos()
        except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
            return {**payload, "status": "unavailable", "reason": str(error)}
    store = NativeAppApprovalStore(native_approval_home())
    return {**payload, "navigation_visible": True, "available": True, "status": "ready",
        "capabilities": {**payload["capabilities"], "persistent_approvals": True, "revoke_app_approval": True,
            "persist_modes": ["session", "always"]},
        "approved_apps": [{key: app[key] for key in ("app_id", "display_name", "icon_data_url")} for app in store.list_apps()]}


def messages_available(receiving_known, receiving_ids) -> bool:
    return sys.platform == "darwin" and receiving_known and all(identity == "local" for identity in receiving_ids)


def _settings_snapshot(manager, *, session_id, conversation_id=None, workspace_root=None, session_state: dict | None = None):
    owner, selected, identity, receiving_ids, receiving_known, controls = _selection(
        manager, session_id, conversation_id, workspace_root, session_state=session_state,
    )
    payload = _payload(owner, selected, identity, receiving_ids, receiving_known)
    payload["controls"] = controls
    if messages_available(receiving_known, receiving_ids) and (selected is None or selected.environment_id == "local"):
        payload["messages_available"] = True
    if controls or payload.get("messages_available"):
        payload["navigation_visible"] = True
    return payload


def get_computer_use_settings(
    manager,
    *,
    session_id,
    conversation_id=None,
    workspace_root=None,
    session_state: dict | None = None,
    verify_session_state: dict | None = None,
):
    payload = _settings_snapshot(
        manager,
        session_id=session_id,
        conversation_id=conversation_id,
        workspace_root=workspace_root,
        session_state=session_state,
    )
    # Re-check selection identity only (avoid re-running OS probes & store scans).
    _, _, latest_selection_id, _, _, _ = _selection(
        manager,
        session_id,
        conversation_id,
        workspace_root,
        session_state=verify_session_state,
    )
    if latest_selection_id != payload["selection_id"]:
        raise HTTPException(409, "The selected Computer Use provider has changed")
    return payload


def remove_computer_use_app_approval(
    manager,
    *,
    session_id,
    conversation_id,
    workspace_root,
    provider_id,
    selection_id,
    app_id,
    session_state: dict | None = None,
    verify_session_state: dict | None = None,
):
    current = _settings_snapshot(
        manager,
        session_id=session_id,
        conversation_id=conversation_id,
        workspace_root=workspace_root,
        session_state=session_state,
    )
    if current["selection_id"] != selection_id or current["provider_id"] != provider_id:
        raise HTTPException(409, "The selected Computer Use provider has changed")
    if not current["capabilities"]["revoke_app_approval"]:
        raise HTTPException(503, current["reason"] or "This provider cannot revoke persistent app approvals")
    store = NativeAppApprovalStore(native_approval_home())
    remaining = store.remove(app_id)
    # Re-verify selection identity after revocation without repeating macOS binary probe.
    _, _, latest_selection_id, _, _, _ = _selection(
        manager,
        session_id,
        conversation_id,
        workspace_root,
        session_state=verify_session_state,
    )
    if latest_selection_id != current["selection_id"]:
        raise HTTPException(409, "The selected Computer Use provider has changed")
    current["approved_apps"] = [
        {key: app[key] for key in ("app_id", "display_name", "icon_data_url")}
        for app in remaining
    ]
    return current


def selected_computer_use_plugin_control(
    manager,
    *,
    session_id,
    conversation_id,
    workspace_root,
    provider_id,
    selection_id,
    control_id,
    action,
    session_state: dict | None = None,
):
    current = get_computer_use_settings(
        manager,
        session_id=session_id,
        conversation_id=conversation_id,
        workspace_root=workspace_root,
        session_state=session_state,
        verify_session_state=session_state,
    )
    if current["selection_id"] != selection_id or current["provider_id"] != provider_id:
        raise HTTPException(409, "The selected Computer Use provider or plugin has changed")
    control = next((item for item in current["controls"] if item["id"] == control_id), None)
    if control is None:
        raise HTTPException(409, "The original Computer Use plugin is no longer available")
    capability = "can_install" if action == "install" else "can_toggle"
    if not control[capability]:
        raise HTTPException(409, "The original Computer Use plugin does not allow this action")
    return control
