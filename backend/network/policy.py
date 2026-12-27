"""Captured thread config translated once to Source network-policy inputs."""
from __future__ import annotations

from collections.abc import Mapping
from copy import deepcopy
from dataclasses import dataclass, field
from typing import Any

from backend.permissions.environment_scope import executor_permission_profile


@dataclass(frozen=True)
class ThreadNetworkPolicyDraft:
    controller: dict[str, Any] | None
    requirements: dict[str, Any] | None

    def __post_init__(self):
        object.__setattr__(self, "controller", deepcopy(self.controller))
        object.__setattr__(self, "requirements", deepcopy(self.requirements))


_DOMAIN_PRECEDENCE = {"none": 0, "allow": 1, "deny": 2}
_SOCKET_PRECEDENCE = {"allow": 1, "deny": 2}


def _merge_domain_permission(target: dict[str, str], pattern: str, permission: str) -> None:
    """Apply `None < Allow < Deny` precedence (codex-rs/network-proxy/src/config.rs:25-33)."""
    norm_pattern = str(pattern or "").strip().lower().rstrip(".") or pattern
    norm_perm = str(permission or "").strip().lower()
    if norm_perm not in _DOMAIN_PRECEDENCE:
        target[norm_pattern] = permission
        return
    existing = target.get(norm_pattern)
    if existing is None or str(existing).strip().lower() not in _DOMAIN_PRECEDENCE:
        target[norm_pattern] = norm_perm
    elif _DOMAIN_PRECEDENCE[norm_perm] > _DOMAIN_PRECEDENCE[str(existing).strip().lower()]:
        target[norm_pattern] = norm_perm


def _merge_socket_permission(target: dict[str, str], path: str, permission: str) -> None:
    """Merge Unix-socket entries so explicit `deny` overrides `allow`."""
    norm_perm = str(permission or "").strip().lower()
    if norm_perm not in _SOCKET_PRECEDENCE:
        target[path] = permission
        return
    existing = target.get(path)
    if existing is None or str(existing).strip().lower() not in _SOCKET_PRECEDENCE:
        target[path] = norm_perm
    elif _SOCKET_PRECEDENCE[norm_perm] > _SOCKET_PRECEDENCE[str(existing).strip().lower()]:
        target[path] = norm_perm


def _validated_proxy_port(value: Any, field_name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not (1 <= value <= 65535):
        raise ValueError(f"Invalid managed network proxy port for {field_name}: {value!r}")
    return value


# Deserializable fields of NetworkProxyConfig (codex-rs/network-proxy/src/config.rs:132-182).
# Fields annotated #[serde(skip)] (review_domains, credential_broker_enabled_mitm,
# credential_broker_openai_host, credential_broker_context) are intentionally excluded
# to match #[serde(deny_unknown_fields)].
_CANONICAL_NETWORK_PROXY_CONFIG_KEYS: frozenset[str] = frozenset(
    {
        "enabled",
        "proxy_url",
        "enable_socks5",
        "socks_url",
        "enable_socks5_udp",
        "allow_upstream_proxy",
        "dangerously_allow_non_loopback_proxy",
        "dangerously_allow_all_unix_sockets",
        "mode",
        "domains",
        "unix_sockets",
        "allow_local_binding",
        "mitm",
        "mitm_ca",
        "credential_broker",
        "credential_providers",
        "dangerously_allow_plaintext_credential_injection",
        "mitm_hooks",
    }
)
_LEGACY_NETWORK_ALIASES: dict[str, str] = {
    "allowUnixSockets": "unix_sockets",
    "allow_unix_sockets": "unix_sockets",
    "unixSockets": "unix_sockets",
    "allowAllUnixSockets": "dangerously_allow_all_unix_sockets",
    "allow_all_unix_sockets": "dangerously_allow_all_unix_sockets",
    "dangerouslyAllowAllUnixSockets": "dangerously_allow_all_unix_sockets",
    "dangerouslyAllowNonLoopbackProxy": "dangerously_allow_non_loopback_proxy",
    "allowLocalBinding": "allow_local_binding",
    "allowUpstreamProxy": "allow_upstream_proxy",
    "enableSocks5": "enable_socks5",
    "enableSocks5Udp": "enable_socks5_udp",
    "proxyUrl": "proxy_url",
    "socksUrl": "socks_url",
}
_CONSUMED_NETWORK_KEYS: frozenset[str] = frozenset(
    {
        "allowedDomains",
        "allowed_domains",
        "deniedDomains",
        "denied_domains",
        "allowUnixSockets",
        "allow_unix_sockets",
        "unixSockets",
        "unix_sockets",
        "domains",
        "strictAllowlist",
        "strict_allowlist",
        "allowManagedDomainsOnly",
        "managed_allowed_domains_only",
        "managedAllowedDomainsOnly",
        "httpProxyPort",
        "http_proxy_port",
        "socksProxyPort",
        "socks_proxy_port",
    }
)
_BOOL_FAIL_CLOSED_FALSE_ALIASES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("allow_local_binding", ("allowLocalBinding", "allow_local_binding")),
    (
        "dangerously_allow_all_unix_sockets",
        (
            "allowAllUnixSockets",
            "allow_all_unix_sockets",
            "dangerouslyAllowAllUnixSockets",
            "dangerously_allow_all_unix_sockets",
        ),
    ),
    (
        "dangerously_allow_non_loopback_proxy",
        ("dangerouslyAllowNonLoopbackProxy", "dangerously_allow_non_loopback_proxy"),
    ),
    ("allow_upstream_proxy", ("allowUpstreamProxy", "allow_upstream_proxy")),
    ("enable_socks5", ("enableSocks5", "enable_socks5")),
    ("enable_socks5_udp", ("enableSocks5Udp", "enable_socks5_udp")),
)
_MANAGED_ONLY_ALIAS_KEYS: tuple[str, ...] = (
    "allowManagedDomainsOnly",
    "managed_allowed_domains_only",
    "managedAllowedDomainsOnly",
    "strictAllowlist",
    "strict_allowlist",
)


def _normalize_network_controller_config(
    raw: Mapping[str, Any],
    requirements: dict[str, Any] | None,
    *,
    default_enabled: bool | None,
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """Translate legacy/camel aliases into Source's typed schema (`config.rs:25-182`).

    Guarantees alias keys cannot leak past `#[serde(deny_unknown_fields)]`,
    enforces `None < Allow < Deny` domain precedence (with host normalization)
    and `deny` > `allow` Unix-socket precedence, and fails closed on conflicting
    boolean aliases.
    """
    unknown_keys = sorted(
        (
            key
            for key in raw
            if key not in _CONSUMED_NETWORK_KEYS
            and _LEGACY_NETWORK_ALIASES.get(key, key) not in _CANONICAL_NETWORK_PROXY_CONFIG_KEYS
        ),
        key=str,
    )
    if unknown_keys:
        raise ValueError(
            "Unknown network proxy config key(s): "
            + ", ".join(repr(key) for key in unknown_keys)
        )

    controller: dict[str, Any] = {}
    for key, value in raw.items():
        if key in _CONSUMED_NETWORK_KEYS:
            continue
        target_key = _LEGACY_NETWORK_ALIASES.get(key, key)
        if target_key in controller and key != target_key:
            # Prefer canonical snake_case key when both alias and canonical exist.
            continue
        controller[target_key] = deepcopy(value)

    # Fail closed if conflicting alias keys disagree on boolean grants.
    for target_key, source_keys in _BOOL_FAIL_CLOSED_FALSE_ALIASES:
        bool_values = [
            raw[k]
            for k in source_keys
            if k in raw and isinstance(raw[k], bool)
        ]
        if bool_values:
            controller[target_key] = all(bool_values)

    # Merge domains preserving `None < Allow < Deny` precedence.
    has_domains = any(
        k in raw for k in ("domains", "allowedDomains", "allowed_domains", "deniedDomains", "denied_domains")
    )
    if has_domains:
        domains: dict[str, str] = {}
        existing_domains = raw.get("domains")
        if isinstance(existing_domains, Mapping):
            for name, perm in existing_domains.items():
                _merge_domain_permission(domains, name, perm)
        for key in ("allowedDomains", "allowed_domains"):
            for name in raw.get(key) or ():
                _merge_domain_permission(domains, name, "allow")
        for key in ("deniedDomains", "denied_domains"):
            for name in raw.get(key) or ():
                _merge_domain_permission(domains, name, "deny")
        controller["domains"] = domains

    # Merge unix_sockets preserving explicit `deny` over `allow`.
    has_unix_sockets = any(
        k in raw for k in ("unix_sockets", "unixSockets", "allowUnixSockets", "allow_unix_sockets")
    )
    if has_unix_sockets:
        unix_sockets: dict[str, str] = {}
        for map_key in ("unix_sockets", "unixSockets"):
            existing_sockets = raw.get(map_key)
            if isinstance(existing_sockets, Mapping):
                for name, perm in existing_sockets.items():
                    _merge_socket_permission(unix_sockets, name, perm)
        for key in ("allowUnixSockets", "allow_unix_sockets"):
            for name in raw.get(key) or ():
                _merge_socket_permission(unix_sockets, name, "allow")
        controller["unix_sockets"] = unix_sockets

    for field_names, prefix, target in (
        (("httpProxyPort", "http_proxy_port"), "http", "proxy_url"),
        (("socksProxyPort", "socks_proxy_port"), "socks5", "socks_url"),
    ):
        for field_name in field_names:
            if field_name in raw and raw[field_name] is not None:
                port = _validated_proxy_port(raw[field_name], field_name)
                controller[target] = f"{prefix}://127.0.0.1:{port}"
                break

    managed_bools = [
        raw[k]
        for k in _MANAGED_ONLY_ALIAS_KEYS
        if k in raw and isinstance(raw[k], bool)
    ]
    if managed_bools:
        # True (`managed_allowed_domains_only`) is more restrictive -> fail closed via any().
        requirements = dict(requirements or {})
        requirements["managed_allowed_domains_only"] = any(managed_bools)
    else:
        for key in _MANAGED_ONLY_ALIAS_KEYS:
            if key in raw and raw[key] is not None:
                requirements = dict(requirements or {})
                requirements["managed_allowed_domains_only"] = raw[key]
                break

    if default_enabled is not None:
        controller.setdefault("enabled", default_enabled)
    return controller, requirements


def capture_thread_network_policy(stack) -> ThreadNetworkPolicyDraft:
    from backend.permissions.profiles import apply_network_toml_mitm

    effective = stack.effective_config()
    permissions = effective.get("permissions", {})
    requirements = deepcopy(dict(stack.requirements.network_constraints)) or None
    active_profile = effective.get("active_permission_profile")
    if isinstance(active_profile, dict) and isinstance(active_profile.get("network"), dict):
        controller, requirements = _normalize_network_controller_config(
            apply_network_toml_mitm(active_profile["network"]),
            requirements,
            default_enabled=None,
        )
        return ThreadNetworkPolicyDraft(controller, requirements)
    if isinstance(permissions, dict) and isinstance(permissions.get("network"), dict):
        controller, requirements = _normalize_network_controller_config(
            apply_network_toml_mitm(permissions["network"]),
            requirements,
            default_enabled=None,
        )
        return ThreadNetworkPolicyDraft(controller, requirements)
    sandbox = effective.get("sandbox", {})
    legacy = sandbox.get("network")
    if not sandbox.get("enabled", False) or not legacy:
        return ThreadNetworkPolicyDraft(None, requirements)
    controller, requirements = _normalize_network_controller_config(
        apply_network_toml_mitm(legacy),
        requirements,
        default_enabled=True,
    )
    return ThreadNetworkPolicyDraft(controller, requirements)


@dataclass(frozen=True)
class NetworkExecutionPolicy:
    environment_id: str
    runtime: Any = field(repr=False, compare=False)
    source_input: dict[str, Any]
    effective_policy: dict[str, Any]
    remote_launch: dict[str, Any]

    def __post_init__(self):
        for name in ("source_input", "effective_policy", "remote_launch"):
            object.__setattr__(self, name, deepcopy(getattr(self, name)))

    def identity(self) -> dict[str, Any]:
        from backend.network.native import SOURCE_COMMIT

        return {"source_commit": SOURCE_COMMIT, "environment_id": self.environment_id, "source_input": deepcopy(self.source_input),
            "effective_policy": deepcopy(self.effective_policy), "proxy": deepcopy(self.remote_launch["proxy"])}

    def remote_config(self, *, environment_id: str, execution_id: str) -> dict[str, Any]:
        result = deepcopy(self.remote_launch)
        result.update(environmentId=environment_id, executionId=execution_id)
        return result

    def for_scope(self, scope) -> NetworkExecutionPolicy | None:
        captured = {**deepcopy(self.source_input), "permissionProfile": executor_permission_profile(scope.permission_profile),
            "platformOs": scope.platform_os, "windowsSandbox": scope.windows_sandbox_level}
        if captured == self.source_input:
            return self
        result = self.runtime.inspect_sync(captured)
        return NetworkExecutionPolicy(self.environment_id, self.runtime, captured, result["effectivePolicy"], result["remoteLaunch"]) if result["enabled"] else None

    async def prepare_local(self, env: dict[str, str], *, environment_id: str, execution_id: str,
            attribution_token: str, decider=None, observer=None):
        return await self.runtime.prepare_local(self.source_input, env, environment_id=environment_id,
            execution_id=execution_id, attribution_token=attribution_token, decider=decider, observer=observer)

    async def prepare_remote(self, *, environment_id: str, execution_id: str, attribution_token: str, decider=None,
            observer=None):
        return await self.runtime.prepare_remote(self.source_input, environment_id=environment_id,
            execution_id=execution_id, attribution_token=attribution_token, decider=decider, observer=observer)


def policy_input(draft, environment, *, exec_policy_sources=()) -> dict[str, Any]:
    return {"controller": deepcopy(draft.controller), "requirements": deepcopy(draft.requirements),
        "environmentPolicy": deepcopy(environment.config.network_policy),
        "permissionProfile": executor_permission_profile(environment.config.permission_profile),
        "platformOs": environment.peer_info.get("platformOs"),
        "windowsSandbox": environment.permission_scope.windows_sandbox_level,
        "execPolicySources": [source.payload() for source in exec_policy_sources]}
