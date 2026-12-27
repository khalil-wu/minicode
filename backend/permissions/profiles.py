from __future__ import annotations

import copy
from collections.abc import Callable, Mapping
from pathlib import Path
import shutil
import sys
import time
from threading import Lock
from typing import Any, Literal

PermissionProductProfile = Literal["confirm", "plan", "auto", "bypass"]
WorkspaceScope = Literal["computer", "project", "worktree"]
SandboxOsStatus = Literal["enforced", "app_layer", "disabled"]
SandboxNetworkStatus = Literal["restricted", "approval_required", "enabled"]

_FLAT_PERMISSION_NON_PROFILE_KEYS = frozenset(
    {
        "allow",
        "ask",
        "deny",
        "auto_allow",
        "require_confirm",
        "require_diff_review",
        "always_deny",
        "path_allowlist",
        "path_denylist",
        "content_allow_rules",
        "content_ask_rules",
        "content_deny_rules",
        "network",
        "filesystem",
        "profiles",
        "approval_policy",
        "sandbox_mode",
        "mode",
        "workspace_roots",
        "description",
        "extends",
    }
)
_MITM_ROOT_FIELDS = frozenset({"version", "hooks", "actions"})
_MITM_ACTION_FIELDS = frozenset(
    {"body_secret_substitution", "aws_sigv4", "strip_request_headers", "inject_request_headers"}
)
_MITM_INJECTED_HEADER_FIELDS = frozenset(
    {"placeholder", "name", "secret_env_var", "secret_file", "prefix"}
)
_MITM_HOOK_FIELDS = frozenset(
    {"schemes", "ports", "host", "methods", "path_prefixes", "query", "headers", "body", "action"}
)


BUILT_IN_PERMISSION_PROFILE_READ_ONLY = ":read-only"
BUILT_IN_PERMISSION_PROFILE_WORKSPACE = ":workspace"
BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS = ":danger-full-access"

BUILT_IN_PERMISSION_PROFILE_DEFS: dict[str, dict[str, Any]] = {
    BUILT_IN_PERMISSION_PROFILE_READ_ONLY: {
        "sandbox_mode": "read-only",
        "filesystem": {"write": False},
    },
    BUILT_IN_PERMISSION_PROFILE_WORKSPACE: {
        "sandbox_mode": "workspace-write",
        "filesystem": {"write": True},
    },
    BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS: {
        "sandbox_mode": "danger-full-access",
        "filesystem": {"write": True, "full_access": True},
    },
}


class PermissionProfileResolutionError(ValueError):
    """Error raised when resolving `permissions.<id>.extends` or `network.mitm`."""


def _normalize_network_host(pattern: str) -> str:
    return str(pattern or "").strip().lower().rstrip(".")


def _deep_merge_toml_dicts(parent: dict[str, Any], child: Mapping[str, Any]) -> dict[str, Any]:
    merged = copy.deepcopy(parent)
    for key, value in child.items():
        if isinstance(merged.get(key), dict) and isinstance(value, Mapping):
            merged[key] = _deep_merge_toml_dicts(merged[key], value)
        else:
            merged[key] = copy.deepcopy(value)
    return merged


def extract_named_permission_profiles(permissions: Mapping[str, Any] | None) -> dict[str, dict[str, Any]]:
    """Extract `[permissions.<id>]` profile tables (plus legacy `permissions.profiles.<id>`)."""
    if not isinstance(permissions, Mapping):
        return {}
    profiles: dict[str, dict[str, Any]] = {}
    nested = permissions.get("profiles")
    if isinstance(nested, Mapping):
        for raw_name, raw_profile in nested.items():
            name = str(raw_name).strip()
            if name and isinstance(raw_profile, Mapping):
                profiles[name] = copy.deepcopy(dict(raw_profile))
    for raw_name, raw_profile in permissions.items():
        name = str(raw_name).strip()
        if not name or name in _FLAT_PERMISSION_NON_PROFILE_KEYS:
            continue
        if isinstance(raw_profile, Mapping):
            profiles[name] = copy.deepcopy(dict(raw_profile))
    return profiles


def _merge_permission_profile_dicts(
    parent: Mapping[str, Any],
    child: Mapping[str, Any],
) -> dict[str, Any]:
    """Merge parent and child permission profiles matching Codex `permissions_toml.rs:158-207`."""
    parent_copy = copy.deepcopy(dict(parent))
    child_copy = copy.deepcopy(dict(child))
    # Description and inheritance metadata belong to the selected profile declaration.
    parent_copy.pop("description", None)
    parent_copy.pop("extends", None)

    parent_net = parent_copy.get("network")
    child_net = child_copy.get("network")
    if (
        isinstance(parent_net, dict)
        and isinstance(parent_net.get("domains"), dict)
        and isinstance(child_net, dict)
        and isinstance(child_net.get("domains"), dict)
    ):
        parent_net["domains"] = {
            _normalize_network_host(k): v for k, v in parent_net["domains"].items()
        }
        child_net["domains"] = {
            _normalize_network_host(k): v for k, v in child_net["domains"].items()
        }
    return _deep_merge_toml_dicts(parent_copy, child_copy)


def resolve_permission_profile_toml(
    profiles: Mapping[str, Mapping[str, Any]],
    profile_name: str,
    *,
    parent_profile: Callable[[str], Mapping[str, Any] | None] | None = None,
) -> dict[str, Any]:
    """Resolve `profile_name` and all of its `extends` ancestors with cycle detection.

    Matches `codex-rs/config/src/permissions_toml.rs:40-108` 1:1.
    """
    profile_names: list[str] = []
    chain: list[dict[str, Any]] = []
    next_name = str(profile_name or "").strip()
    referenced_by: str | None = None

    while True:
        if next_name in profile_names:
            cycle_start = profile_names.index(next_name)
            cycle = [*profile_names[cycle_start:], next_name]
            raise PermissionProfileResolutionError(
                f"permissions profile inheritance cycle detected: {' -> '.join(cycle)}"
            )
        raw_profile = profiles.get(next_name)
        if raw_profile is None and next_name in BUILT_IN_PERMISSION_PROFILE_DEFS:
            raw_profile = BUILT_IN_PERMISSION_PROFILE_DEFS[next_name]
        if raw_profile is None and parent_profile is not None:
            raw_profile = parent_profile(next_name)
        if not isinstance(raw_profile, Mapping):
            if referenced_by is None:
                raise PermissionProfileResolutionError(
                    f"default_permissions refers to undefined profile `{next_name}`"
                )
            if next_name.startswith(":"):
                raise PermissionProfileResolutionError(
                    f"permissions profile `{referenced_by}` cannot extend unsupported built-in profile `{next_name}`"
                )
            raise PermissionProfileResolutionError(
                f"permissions profile `{referenced_by}` extends undefined profile `{next_name}`"
            )
        profile = copy.deepcopy(dict(raw_profile))
        raw_extends = profile.get("extends")
        if raw_extends is not None:
            if not isinstance(raw_extends, str) or not raw_extends.strip():
                raise PermissionProfileResolutionError(
                    f"permissions profile `{next_name}` has an invalid `extends` value"
                )
            parent_name: str | None = raw_extends.strip()
            profile["extends"] = parent_name
        else:
            parent_name = None

        profile_names.append(next_name)
        if parent_name is not None:
            chain.append(profile)
            referenced_by = next_name
            next_name = parent_name
            continue

        resolved = profile
        for child in reversed(chain):
            resolved = _merge_permission_profile_dicts(resolved, child)
        return resolved


def parse_and_validate_network_mitm(raw_mitm: Mapping[str, Any]) -> dict[str, Any]:
    """Validate and normalize `NetworkMitmToml` matching Codex `permissions_toml.rs:350-536`."""
    if not isinstance(raw_mitm, Mapping):
        raise PermissionProfileResolutionError("network.mitm must be a table")
    unknown_root = sorted(set(str(k) for k in raw_mitm) - _MITM_ROOT_FIELDS)
    if unknown_root:
        raise PermissionProfileResolutionError(
            f"network.mitm contains unknown fields: {', '.join(unknown_root)}"
        )

    version = raw_mitm.get("version")
    if version is not None:
        if isinstance(version, bool) or not isinstance(version, int) or version != 2:
            raise PermissionProfileResolutionError(f"unsupported network.mitm.version {version}")

    normalized_actions: dict[str, dict[str, Any]] = {}
    raw_actions = raw_mitm.get("actions")
    if raw_actions is not None:
        if not isinstance(raw_actions, Mapping):
            raise PermissionProfileResolutionError("network.mitm.actions must be a table")
        for raw_name, raw_action in raw_actions.items():
            action_name = str(raw_name)
            if not isinstance(raw_action, Mapping):
                raise PermissionProfileResolutionError(
                    f"network.mitm.actions.{action_name} must be a table"
                )
            unknown_action = sorted(set(str(k) for k in raw_action) - _MITM_ACTION_FIELDS)
            if unknown_action:
                raise PermissionProfileResolutionError(
                    f"network.mitm.actions.{action_name} contains unknown fields: {', '.join(unknown_action)}"
                )
            body_sub = raw_action.get("body_secret_substitution")
            aws_sigv4 = raw_action.get("aws_sigv4")
            strip_headers = raw_action.get("strip_request_headers", [])
            inject_headers = raw_action.get("inject_request_headers", [])
            if not isinstance(strip_headers, list) or any(not isinstance(h, str) for h in strip_headers):
                raise PermissionProfileResolutionError(
                    f"network.mitm.actions.{action_name}.strip_request_headers must be a list of strings"
                )
            if not isinstance(inject_headers, list):
                raise PermissionProfileResolutionError(
                    f"network.mitm.actions.{action_name}.inject_request_headers must be a list"
                )
            parsed_injects: list[dict[str, Any]] = []
            uses_placeholder = False
            for header in inject_headers:
                if not isinstance(header, Mapping):
                    raise PermissionProfileResolutionError(
                        f"network.mitm.actions.{action_name}.inject_request_headers entries must be tables"
                    )
                unknown_hdr = sorted(set(str(k) for k in header) - _MITM_INJECTED_HEADER_FIELDS)
                if unknown_hdr:
                    raise PermissionProfileResolutionError(
                        f"network.mitm.actions.{action_name}.inject_request_headers contains unknown fields: {', '.join(unknown_hdr)}"
                    )
                name = header.get("name")
                if not isinstance(name, str) or not name.strip():
                    raise PermissionProfileResolutionError(
                        f"network.mitm.actions.{action_name}.inject_request_headers requires non-empty `name`"
                    )
                placeholder = header.get("placeholder")
                if placeholder is not None:
                    if not isinstance(placeholder, str):
                        raise PermissionProfileResolutionError(
                            f"network.mitm.actions.{action_name}.inject_request_headers.placeholder must be a string"
                        )
                    uses_placeholder = True
                parsed_injects.append(
                    {
                        "placeholder": placeholder,
                        "name": name,
                        "secret_env_var": header.get("secret_env_var"),
                        "secret_file": header.get("secret_file"),
                        "prefix": header.get("prefix"),
                    }
                )
            if version is None and (
                uses_placeholder or aws_sigv4 is not None or body_sub is not None
            ):
                raise PermissionProfileResolutionError(
                    "scoped MITM actions require network.mitm.version = 2"
                )
            if (
                body_sub is None
                and aws_sigv4 is None
                and not strip_headers
                and not parsed_injects
            ):
                raise PermissionProfileResolutionError(
                    f"network.mitm.actions.{action_name} must define at least one operation"
                )
            normalized_actions[action_name] = {
                "body_secret_substitution": copy.deepcopy(body_sub),
                "aws_sigv4": copy.deepcopy(aws_sigv4),
                "strip_request_headers": list(strip_headers),
                "inject_request_headers": parsed_injects,
            }

    normalized_hooks: dict[str, dict[str, Any]] = {}
    raw_hooks = raw_mitm.get("hooks")
    if raw_hooks is not None:
        if not isinstance(raw_hooks, Mapping):
            raise PermissionProfileResolutionError("network.mitm.hooks must be a table")
        for raw_name, raw_hook in raw_hooks.items():
            hook_name = str(raw_name)
            if not isinstance(raw_hook, Mapping):
                raise PermissionProfileResolutionError(
                    f"network.mitm.hooks.{hook_name} must be a table"
                )
            unknown_hook = sorted(set(str(k) for k in raw_hook) - _MITM_HOOK_FIELDS)
            if unknown_hook:
                raise PermissionProfileResolutionError(
                    f"network.mitm.hooks.{hook_name} contains unknown fields: {', '.join(unknown_hook)}"
                )
            schemes = list(raw_hook.get("schemes", []))
            ports = list(raw_hook.get("ports", []))
            host = raw_hook.get("host")
            methods = raw_hook.get("methods")
            path_prefixes = raw_hook.get("path_prefixes")
            query = raw_hook.get("query", {})
            headers = raw_hook.get("headers", {})
            body = raw_hook.get("body")
            action_names = raw_hook.get("action")
            if not isinstance(host, str) or not host.strip():
                raise PermissionProfileResolutionError(
                    f"network.mitm.hooks.{hook_name}.host must be a non-empty string"
                )
            if not isinstance(methods, list) or any(not isinstance(m, str) for m in methods):
                raise PermissionProfileResolutionError(
                    f"network.mitm.hooks.{hook_name}.methods must be a list of strings"
                )
            if not isinstance(path_prefixes, list) or any(not isinstance(p, str) for p in path_prefixes):
                raise PermissionProfileResolutionError(
                    f"network.mitm.hooks.{hook_name}.path_prefixes must be a list of strings"
                )
            if any(not isinstance(s, str) for s in schemes):
                raise PermissionProfileResolutionError(
                    f"network.mitm.hooks.{hook_name}.schemes must be a list of strings"
                )
            if any(isinstance(p, bool) or not isinstance(p, int) or not 0 <= p <= 65535 for p in ports):
                raise PermissionProfileResolutionError(
                    f"network.mitm.hooks.{hook_name}.ports must contain u16 integers"
                )
            if not isinstance(action_names, list) or any(not isinstance(a, str) for a in action_names):
                raise PermissionProfileResolutionError(
                    f"network.mitm.hooks.{hook_name}.action must be a list of action names"
                )
            if not action_names:
                raise PermissionProfileResolutionError(
                    f"network.mitm.hooks.{hook_name}.action must not be empty"
                )
            if version is None and (schemes or ports):
                raise PermissionProfileResolutionError(
                    "scoped MITM hooks require network.mitm.version = 2"
                )
            signing_count = sum(
                1
                for name in action_names
                if normalized_actions.get(name, {}).get("aws_sigv4") is not None
            )
            if signing_count > 1:
                raise PermissionProfileResolutionError(
                    f"network.mitm.hooks.{hook_name} must select at most one AWS signing action"
                )
            sub_count = sum(
                1
                for name in action_names
                if normalized_actions.get(name, {}).get("body_secret_substitution") is not None
            )
            if sub_count > 1:
                raise PermissionProfileResolutionError(
                    f"network.mitm.hooks.{hook_name} must select at most one body substitution action"
                )
            normalized_hooks[hook_name] = {
                "schemes": schemes,
                "ports": ports,
                "host": host,
                "methods": list(methods),
                "path_prefixes": list(path_prefixes),
                "query": copy.deepcopy(dict(query)) if isinstance(query, Mapping) else {},
                "headers": copy.deepcopy(dict(headers)) if isinstance(headers, Mapping) else {},
                "body": copy.deepcopy(body),
                "action": list(action_names),
            }

    return {
        **({"version": version} if version is not None else {}),
        "hooks": normalized_hooks,
        "actions": normalized_actions,
    }


def compile_network_mitm_hooks(raw_mitm: Mapping[str, Any]) -> list[dict[str, Any]]:
    """Compile validated `NetworkMitmToml` to Codex `MitmHookConfig` runtime hooks."""
    parsed = parse_and_validate_network_mitm(raw_mitm)
    actions_by_name = parsed["actions"]
    runtime_hooks: list[dict[str, Any]] = []
    for hook in parsed["hooks"].values():
        selected_body_sub = None
        selected_aws_sigv4 = None
        strip_headers: list[str] = []
        inject_headers: list[dict[str, Any]] = []
        for action_name in hook["action"]:
            action = actions_by_name.get(action_name)
            if action is None:
                continue
            if action["body_secret_substitution"] is not None:
                selected_body_sub = copy.deepcopy(action["body_secret_substitution"])
            if action["aws_sigv4"] is not None:
                selected_aws_sigv4 = copy.deepcopy(action["aws_sigv4"])
            strip_headers.extend(action["strip_request_headers"])
            inject_headers.extend(copy.deepcopy(action["inject_request_headers"]))
        runtime_hooks.append(
            {
                "host": hook["host"],
                "matcher": {
                    "schemes": list(hook["schemes"]),
                    "ports": list(hook["ports"]),
                    "methods": list(hook["methods"]),
                    "path_prefixes": list(hook["path_prefixes"]),
                    "query": copy.deepcopy(hook["query"]),
                    "headers": copy.deepcopy(hook["headers"]),
                    "body": copy.deepcopy(hook["body"]),
                },
                "actions": {
                    "body_secret_substitution": selected_body_sub,
                    "aws_sigv4": selected_aws_sigv4,
                    "strip_request_headers": strip_headers,
                    "inject_request_headers": inject_headers,
                },
            }
        )
    return runtime_hooks


def apply_network_toml_mitm(network_cfg: Mapping[str, Any]) -> dict[str, Any]:
    """Normalize `network.mitm` into `mitm_hooks` and `mitm` flag matching `permissions_toml.rs:588-591` and `standalone.rs:95-96`."""
    out = copy.deepcopy(dict(network_cfg))
    is_limited = str(out.get("mode") or "").strip().lower() == "limited"
    raw_mitm = out.get("mitm")
    if isinstance(raw_mitm, Mapping):
        hooks = compile_network_mitm_hooks(raw_mitm)
        out["mitm_hooks"] = hooks
        out["mitm"] = is_limited or bool(hooks)
    elif "mitm_hooks" in out and isinstance(out["mitm_hooks"], list):
        existing_mitm = out.get("mitm") if isinstance(out.get("mitm"), bool) else False
        out["mitm"] = existing_mitm or is_limited or bool(out["mitm_hooks"])
    elif is_limited:
        out["mitm"] = True
    return out

_native_sandbox_cache: dict[str, bool] = {}
_native_sandbox_cache_lock = Lock()


def permission_profile_for_mode(mode: str | None) -> PermissionProductProfile:
    normalized = str(mode or "").strip().lower()
    if normalized == "bypass":
        return "bypass"
    if normalized in {"confirm", "plan"}:
        return normalized
    if normalized == "auto":
        return "auto"
    raise ValueError(f"Unsupported permission mode: {mode!r}")


def workspace_scope_for(
    *,
    workspace_root: object | None,
    worktree_path: object | None = None,
) -> WorkspaceScope:
    if str(worktree_path or "").strip():
        return "worktree"
    if str(workspace_root or "").strip():
        return "project"
    return "computer"


def refresh_native_os_sandbox(platform_name: str | None = None, *, workspace_root: Path | None = None) -> bool:
    """Probe the effective sandbox off the request path and cache the result."""

    platform_value = platform_name or sys.platform
    available = False
    if platform_value != sys.platform:
        if platform_value == "darwin":
            available = shutil.which("sandbox-exec") is not None
        elif platform_value.startswith("linux"):
            available = shutil.which("bwrap") is not None
    else:
        try:
            from backend.permissions.context import PermissionContext
            from backend.sandbox.policy import sandbox_policy_for_permission_context
            from backend.sandbox.runner import SandboxRunner

            workspace = (workspace_root or Path.cwd()).resolve()
            policy = sandbox_policy_for_permission_context(workspace, PermissionContext(mode="confirm"))
            capability = SandboxRunner(policy).capability()
            available = bool(capability.available and capability.filesystem_isolated)
        except Exception:
            available = False
    with _native_sandbox_cache_lock:
        _native_sandbox_cache[platform_value] = available
    return available


def _has_native_os_sandbox(platform_name: str) -> bool:
    """Return a cached capability without blocking a WebSocket/API snapshot."""

    with _native_sandbox_cache_lock:
        cached = _native_sandbox_cache.get(platform_name)
    if cached is not None:
        return cached
    if platform_name != sys.platform:
        if platform_name == "darwin":
            return shutil.which("sandbox-exec") is not None
        if platform_name.startswith("linux"):
            return shutil.which("bwrap") is not None
        return False
    # Current-host probes can invoke Docker/Podman. Until startup prewarming
    # finishes, report the conservative app-layer state instead of blocking a
    # session snapshot or claiming an unverified security boundary.
    return False


def sandbox_status_for(
    profile: PermissionProductProfile | str,
    *,
    platform_name: str | None = None,
    sandbox_mode: str | None = None,
    allow_network: bool | None = None,
) -> dict[str, SandboxOsStatus | SandboxNetworkStatus]:
    normalized = permission_profile_for_mode(profile)
    normalized_sandbox = str(sandbox_mode or "").strip().lower()
    if normalized == "bypass" or normalized_sandbox == "danger-full-access":
        network: SandboxNetworkStatus = "restricted" if allow_network is False else "enabled"
        return {"os": "disabled", "network": network}

    platform_value = platform_name or sys.platform
    os_status: SandboxOsStatus = (
        "enforced" if _has_native_os_sandbox(platform_value) else "app_layer"
    )
    if allow_network is True:
        network = "enabled"
    elif allow_network is False or normalized == "plan" or normalized_sandbox in {"read-only", "external-sandbox"}:
        network = "restricted"
    else:
        network = "approval_required"
    return {"os": os_status, "network": network}


def sandbox_capability_for_context(
    workspace_root: str | Path,
    permission_context: Any,
    *,
    update_native_cache: bool = False,
) -> dict[str, Any]:
    """Project the same MiniCode policy used for commands into diagnostics.

    This is deliberately a probe result, not a product-profile guess.  Full
    bypass is reported as no MiniCode sandbox requested; external sandbox is
    reported as externally managed and unknown to this process.
    """

    from backend.sandbox.policy import sandbox_policy_for_permission_context
    from backend.sandbox.runner import SandboxRunner

    workspace = Path(workspace_root).expanduser().resolve()
    policy = sandbox_policy_for_permission_context(workspace, permission_context)
    resolved = policy.resolve(cwd=workspace)
    requested_filesystem = resolved.enforcement.value == "managed"
    requested_network = not resolved.allow_network
    requested_deny_read = bool(resolved.has_denied_read_restrictions)
    requested_protected = bool(policy.protect_workspace_metadata)
    capability = SandboxRunner(policy).capability(cwd=workspace)
    if update_native_cache:
        with _native_sandbox_cache_lock:
            _native_sandbox_cache[sys.platform] = bool(
                capability.available and capability.filesystem_isolated
            )
    if resolved.enforcement.value == "disabled":
        backend_available: bool | None = None
        enforcement = "disabled"
        isolated = {"filesystem": False, "network": False, "deny_read": False, "protected_paths": False}
        fail_closed = False
        unavailable_action = "none"
    elif resolved.enforcement.value == "external":
        backend_available = None
        enforcement = "external"
        isolated = {"filesystem": None, "network": None, "deny_read": None, "protected_paths": None}
        fail_closed = True
        unavailable_action = "external_backend"
    else:
        backend_available = bool(capability.available)
        enforcement = "managed"
        isolated = {
            "filesystem": bool(capability.filesystem_isolated),
            "network": bool(capability.network_isolated),
            "deny_read": bool(capability.deny_read_isolated),
            "protected_paths": bool(capability.protected_paths_isolated),
        }
        # An unavailable backend rejects this command; a separately authorized
        # escalation constructs another policy before execution.
        if capability.available:
            fail_closed = False
            unavailable_action = "enforce_policy"
        elif policy.preflight_required:
            fail_closed = True
            unavailable_action = "reject_turn"
        else:
            fail_closed = True
            unavailable_action = "reject_command"
    return {
        "policy_configured": True,
        "probe_status": "ready",
        "enforcement": enforcement,
        "requested": {
            "filesystem": requested_filesystem,
            "network": requested_network,
            "deny_read": requested_deny_read,
            "protected_paths": requested_protected,
        },
        "backend_available": backend_available,
        "backend": capability.backend,
        "filesystem_isolated": isolated["filesystem"],
        "network_isolated": isolated["network"],
        "deny_read_isolated": isolated["deny_read"],
        "protected_paths_isolated": isolated["protected_paths"],
        "fail_closed": fail_closed,
        "unavailable_action": unavailable_action,
        "reason": capability.reason,
        "policy_limitations": list(getattr(policy, "policy_limitations", ()) or ()),
        "probed_at": time.time(),
    }


def _inferred_profile_sandbox_mode(profile_id: str, resolved: Mapping[str, Any]) -> str:
    if profile_id == BUILT_IN_PERMISSION_PROFILE_READ_ONLY:
        return "read-only"
    if profile_id == BUILT_IN_PERMISSION_PROFILE_WORKSPACE:
        return "workspace-write"
    if profile_id == BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS:
        return "danger-full-access"
    raw_sandbox = str(resolved.get("sandbox_mode") or "").strip().lower().replace("_", "-")
    if raw_sandbox in {"read-only", "workspace-write", "danger-full-access", "external-sandbox"}:
        return raw_sandbox
    raw_mode = str(resolved.get("mode") or "").strip().lower().replace("_", "-")
    if raw_mode in {"plan", "read-only"}:
        return "read-only"
    if raw_mode in {"bypass", "danger-full-access", "full-access"}:
        return "danger-full-access"
    fs = resolved.get("filesystem")
    if isinstance(fs, Mapping):
        if fs.get("full_access") is True:
            return "danger-full-access"
        if fs.get("write") is False and not fs.get("writable_roots"):
            return "read-only"
    return "workspace-write"


def _has_managed_deny_read(requirements_raw: Mapping[str, Any]) -> bool:
    fs = requirements_raw.get("filesystem")
    if isinstance(fs, Mapping):
        deny_read = fs.get("deny_read")
        if isinstance(deny_read, (list, tuple)) and len(deny_read) > 0:
            return True
    return False


def build_permission_profile_catalog(stack: Any) -> list[dict[str, Any]]:
    """Build Codex App-Server v2 `PermissionProfileSummary` catalog from config stack.

    Mirrors ``codex-rs/core/src/config/permission_profile_catalog.rs``:
    - includes built-ins ``:read-only``, ``:workspace``, ``:danger-full-access``;
    - appends sorted user-defined ``[permissions.<id>]`` profiles (plus any
      managed profiles declared in requirements);
    - evaluates ``allowed`` against ``allowed_permission_profiles``,
      ``allowed_sandbox_modes``, and managed ``filesystem.deny_read`` constraints.
    """
    effective = stack.effective_config() if stack is not None else {}
    requirements = getattr(stack, "requirements", None)
    requirements_raw = (
        dict(getattr(requirements, "raw", {}) or {})
        if requirements is not None and isinstance(getattr(requirements, "raw", None), Mapping)
        else {}
    )
    named = extract_named_permission_profiles(effective.get("permissions"))
    managed_profiles = extract_named_permission_profiles(requirements_raw.get("permissions"))
    merged_named = {**named, **managed_profiles}

    allowed_ids_raw = requirements_raw.get("allowed_permission_profiles")
    allowed_ids = (
        {str(item).strip() for item in allowed_ids_raw if isinstance(item, str) and item.strip()}
        if isinstance(allowed_ids_raw, (list, tuple))
        else None
    )
    allowed_sandbox_raw = requirements_raw.get("allowed_sandbox_modes")
    allowed_sandboxes = (
        {str(item).strip().lower().replace("_", "-") for item in allowed_sandbox_raw if isinstance(item, str) and item.strip()}
        if isinstance(allowed_sandbox_raw, (list, tuple))
        else None
    )
    has_deny_read = _has_managed_deny_read(requirements_raw)

    ordered_entries: list[tuple[str, str | None]] = [
        (BUILT_IN_PERMISSION_PROFILE_READ_ONLY, None),
        (BUILT_IN_PERMISSION_PROFILE_WORKSPACE, None),
        (BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS, None),
    ]
    for profile_id in sorted(merged_named):
        if profile_id in BUILT_IN_PERMISSION_PROFILE_DEFS:
            continue
        raw_desc = merged_named[profile_id].get("description")
        description = raw_desc if isinstance(raw_desc, str) else None
        ordered_entries.append((profile_id, description))

    catalog: list[dict[str, Any]] = []
    for profile_id, description in ordered_entries:
        try:
            resolved = resolve_permission_profile_toml(merged_named, profile_id)
            if isinstance(resolved.get("network"), Mapping):
                apply_network_toml_mitm(resolved["network"])
        except PermissionProfileResolutionError:
            catalog.append(
                {
                    "id": profile_id,
                    "description": description,
                    "allowed": False,
                }
            )
            continue

        sandbox_mode = _inferred_profile_sandbox_mode(profile_id, resolved)
        allowed = True
        if allowed_ids is not None and profile_id not in allowed_ids:
            allowed = False
        if allowed and allowed_sandboxes is not None and sandbox_mode not in allowed_sandboxes:
            allowed = False
        if allowed and has_deny_read and sandbox_mode in {"danger-full-access", "external-sandbox"}:
            allowed = False
        catalog.append(
            {
                "id": profile_id,
                "description": description,
                "allowed": allowed,
            }
        )
    return catalog
