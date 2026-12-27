"""Focused unit and real-probe parity tests for Batch 26 W2.

Covers managed-network proxy policy propagation across:
1. ``backend/network/policy.py`` (``codex-rs/network-proxy/src/config.rs:25-182``):
   - Legacy camelCase + snake_case alias translation into Source's
     ``deny_unknown_fields`` schema.
   - ``None < Allow < Deny`` precedence merging for ``domains`` and explicit
     ``deny`` precedence for ``unix_sockets``.
   - Fail-closed conflict resolution for boolean flags and strict validation
     of ``httpProxyPort`` / ``socksProxyPort``.
   - Real ``minicode-network`` binary round-trip via ``NativeNetworkRuntime.inspect_sync``.
2. ``backend/network/credential_broker.py`` (``codex-rs/network-proxy/src/proxy.rs:609-880``):
   - ``_extract_policy_allowed_hosts`` enforces ``deny`` over ``allow``.
   - ``prepare_masked_process_env`` propagates ``HTTP_PROXY``/``HTTPS_PROXY``/
     ``ALL_PROXY``/``NO_PROXY``/``WS_PROXY``/``WSS_PROXY``/``FTP_PROXY`` and
     tool + lowercase variants, separates SOCKS ``ALL_PROXY`` from HTTP
     ``HTTP_PROXY``, honors ``allow_local_binding`` for ``NO_PROXY``, and
     fails closed on missing (when required) or malformed proxy endpoints.
3. ``backend/sandbox/runner.py`` (``codex-rs/sandboxing/src/seatbelt.rs:60-110, 195-362``
   and ``codex-rs/sandboxing/src/manager.rs:367-373``):
   - Extracts loopback ports from ``proxy_url``/``socks_url``/``httpProxyPort``/
     ``socksProxyPort`` (including IPv6 ``[::1]`` and scheme defaults).
   - Fails closed when proxy config is present with invalid/non-loopback
     endpoints even when ``allow_network=True, enforce_managed_network=False``.
   - Merges ``unix_sockets`` map with ``deny`` overriding ``allow`` (including
     symlink-canonicalized aliases) and fails closed on conflicting bool aliases.
   - Defense-in-depth rejection of ``enforce_managed_network=True`` on
     ``windows-restricted-token``.
   - Real ``/usr/bin/sandbox-exec`` probes confirming proxy-URL loopback port
     enforcement and fail-closed blocking for invalid proxy endpoints.
4. ``backend/sandbox/windows_native.py`` (``codex-rs/network-proxy/src/proxy.rs:640-680``):
   - ``scrub_offline_proxy_env`` strips all managed proxy env keys and case variants.
"""
from __future__ import annotations

from contextlib import closing
from dataclasses import replace
import os
from pathlib import Path
import socket
import subprocess
import sys
from types import SimpleNamespace

import pytest

from backend.network.credential_broker import (
    CredentialBroker,
    CredentialRule,
    _extract_policy_allowed_hosts,
    prepare_masked_process_env,
)
from backend.network.native import NativeNetworkRuntime
from backend.network.policy import capture_thread_network_policy
from backend.sandbox.policy import (
    FileSystemAccessMode,
    FileSystemPath,
    FileSystemSandboxEntry,
    FileSystemSandboxPolicy,
    FileSystemSpecialPath,
    NetworkSandboxPolicy,
    PermissionProfile,
    SandboxPolicy,
)
from backend.sandbox.runner import (
    MACOS_SEATBELT_EXECUTABLE,
    MACOS_SEATBELT_NETWORK_POLICY,
    MACOS_SEATBELT_TLS_TRUST_POLICY,
    SandboxCapability,
    SandboxRunner,
    SandboxUnavailableError,
    _macos_seatbelt_available,
    _seatbelt_profile,
)
from backend.sandbox.windows_native import (
    WindowsNativeRuntime,
    scrub_offline_proxy_env,
)


def _fake_stack(network_cfg: dict, *, constraints: dict | None = None, enabled: bool = True):
    return SimpleNamespace(
        effective_config=lambda: {"sandbox": {"enabled": enabled, "network": network_cfg}},
        requirements=SimpleNamespace(network_constraints=constraints or {}),
    )


def _restricted_policy(
    writable_roots: tuple[Path, ...],
    *,
    allow_network: bool = False,
    enforce_managed_network: bool = False,
    managed_network: dict | None = None,
):
    entries = [
        FileSystemSandboxEntry(
            path=FileSystemPath.special(FileSystemSpecialPath.ROOT),
            access=FileSystemAccessMode.READ,
        ),
        *(
            FileSystemSandboxEntry(
                path=FileSystemPath.path(root),
                access=FileSystemAccessMode.WRITE,
            )
            for root in writable_roots
        ),
    ]
    return SandboxPolicy(
        permission_profile=PermissionProfile.managed(
            file_system=FileSystemSandboxPolicy.restricted(entries),
            network=NetworkSandboxPolicy.ENABLED if allow_network else NetworkSandboxPolicy.RESTRICTED,
        ),
        workspace_roots=writable_roots,
        enforce_managed_network=enforce_managed_network,
        managed_network=managed_network,
    ).resolve(cwd=writable_roots[0])


# ---------------------------------------------------------------------------
# 1. backend/network/policy.py
# ---------------------------------------------------------------------------


def test_capture_thread_network_policy_translates_aliases_and_precedence():
    stack = _fake_stack(
        {
            "domains": {"api.example.com": "deny", "docs.example.com": "allow"},
            "allowed_domains": ["api.example.com", "pkg.example.com"],
            "allowedDomains": ["cdn.example.com"],
            "denied_domains": ["docs.example.com"],
            "deniedDomains": ["evil.example.com"],
            "unix_sockets": {"/run/denied.sock": "deny"},
            "allow_unix_sockets": ["/run/denied.sock", "/run/ok.sock"],
            "allowUnixSockets": ["/run/ok2.sock"],
            "allowLocalBinding": False,
            "allow_local_binding": True,  # conflict -> fail closed (False)
            "allowAllUnixSockets": False,
            "dangerouslyAllowAllUnixSockets": True,  # conflict -> fail closed (False)
            "dangerouslyAllowNonLoopbackProxy": False,
            "allowManagedDomainsOnly": None,
            "strict_allowlist": True,
            "http_proxy_port": 31901,
            "socks_proxy_port": 31902,
        }
    )
    draft = capture_thread_network_policy(stack)
    ctrl = draft.controller
    assert ctrl is not None
    # No unknown fields leak into Source's deny_unknown_fields schema.
    for forbidden in (
        "allowed_domains",
        "allowedDomains",
        "denied_domains",
        "deniedDomains",
        "allow_unix_sockets",
        "allowUnixSockets",
        "allowLocalBinding",
        "allowAllUnixSockets",
        "dangerouslyAllowAllUnixSockets",
        "dangerouslyAllowNonLoopbackProxy",
        "strict_allowlist",
        "allowManagedDomainsOnly",
        "http_proxy_port",
        "socks_proxy_port",
    ):
        assert forbidden not in ctrl
    assert ctrl["enabled"] is True
    # Deny strictly beats allow.
    assert ctrl["domains"] == {
        "api.example.com": "deny",
        "docs.example.com": "deny",
        "pkg.example.com": "allow",
        "cdn.example.com": "allow",
        "evil.example.com": "deny",
    }
    assert ctrl["unix_sockets"] == {
        "/run/denied.sock": "deny",
        "/run/ok.sock": "allow",
        "/run/ok2.sock": "allow",
    }
    assert ctrl["allow_local_binding"] is False
    assert ctrl["dangerously_allow_all_unix_sockets"] is False
    assert ctrl["dangerously_allow_non_loopback_proxy"] is False
    assert ctrl["proxy_url"] == "http://127.0.0.1:31901"
    assert ctrl["socks_url"] == "socks5://127.0.0.1:31902"
    assert draft.requirements == {"managed_allowed_domains_only": True}


def test_capture_thread_network_policy_handles_none_lists_and_rejects_bad_ports():
    draft = capture_thread_network_policy(
        _fake_stack(
            {
                "allowedDomains": None,
                "deniedDomains": None,
                "allowUnixSockets": None,
                "httpProxyPort": None,
                "socksProxyPort": None,
            }
        )
    )
    assert draft.controller == {"enabled": True, "domains": {}, "unix_sockets": {}}

    for bad_port in (0, -1, 65536, True, False, "31901"):
        with pytest.raises(ValueError, match="Invalid managed network proxy port"):
            capture_thread_network_policy(_fake_stack({"httpProxyPort": bad_port}))
        with pytest.raises(ValueError, match="Invalid managed network proxy port"):
            capture_thread_network_policy(_fake_stack({"socks_proxy_port": bad_port}))


def test_capture_thread_network_policy_roundtrips_with_native_runtime(tmp_path):
    native = NativeNetworkRuntime()
    if not native.is_available():
        pytest.skip("minicode-network binary unavailable")
    sock_path = str(tmp_path / "allowed.sock")
    denied_sock = str(tmp_path / "denied.sock")
    draft = capture_thread_network_policy(
        _fake_stack(
            {
                "allowed_domains": ["api.example.com", "blocked.example.com"],
                "denied_domains": ["blocked.example.com"],
                "unix_sockets": {denied_sock: "deny"},
                "allow_unix_sockets": [sock_path, denied_sock],
                "allow_local_binding": True,
                "http_proxy_port": 31911,
                "socks_proxy_port": 31912,
            }
        )
    )
    inspected = native.inspect_sync(
        {
            "controller": draft.controller,
            "requirements": draft.requirements,
            "environmentPolicy": None,
            "permissionProfile": {
                "type": "managed",
                "file_system": {"type": "restricted", "entries": []},
                "network": "restricted",
            },
            "platformOs": "macos" if sys.platform == "darwin" else sys.platform,
            "windowsSandbox": "elevated",
            "execPolicySources": [],
        }
    )
    assert inspected["enabled"] is True
    effective = inspected["effectivePolicy"]
    assert effective["allowLocalBinding"] is True
    assert effective["domains"]["api.example.com"] == "allow"
    assert effective["domains"]["blocked.example.com"] == "deny"
    assert effective["unixSockets"] == {sock_path: "allow", denied_sock: "deny"}


# ---------------------------------------------------------------------------
# 2. backend/network/credential_broker.py
# ---------------------------------------------------------------------------


def test_extract_policy_allowed_hosts_enforces_deny_over_allow():
    config = SimpleNamespace(
        application_network_policy=SimpleNamespace(
            controller=SimpleNamespace(
                destination_policy=SimpleNamespace(
                    allowed_hosts=("API.OpenAI.com", "blocked.example.com"),
                    denied_hosts=("BLOCKED.example.com",),
                )
            )
        ),
        config_layer_stack=SimpleNamespace(
            requirements=SimpleNamespace(
                application_network_policy=None,
                network_constraints={
                    "domains": {"api.openai.com": "allow"},
                    "denied_domains": ["api.openai.com"],
                },
            )
        ),
    )
    assert _extract_policy_allowed_hosts(config) == ()

    config_partial = SimpleNamespace(
        application_network_policy=SimpleNamespace(
            allowed_domains=("api.openai.com", "api.github.com"),
            denied_domains=("api.github.com",),
        ),
        config_layer_stack=None,
    )
    assert _extract_policy_allowed_hosts(config_partial) == ("api.openai.com",)


def test_prepare_masked_process_env_propagates_all_proxy_variants_and_allow_local_binding(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "internal.local")
    broker = CredentialBroker(
        [CredentialRule("OPENAI_API_KEY", "sk-real-secret-value", ("api.openai.com",))]
    )
    base_env = {
        "OPENAI_API_KEY": "sk-real-secret-value",
        "ALL_PROXY": "http://stale-proxy.invalid:9999",
        "all_proxy": "http://stale-proxy.invalid:9999",
        "YARN_NO_PROXY": "stale.local",
        "NO_PROXY": "stale.local",
        "no_proxy": "stale.local",
    }

    restricted = prepare_masked_process_env(
        base_env,
        broker=broker,
        proxy_url="http://127.0.0.1:31901",
        socks_proxy_url="socks5h://127.0.0.1:31902",
        allow_local_binding=False,
        require_proxy=True,
    )
    assert restricted["OPENAI_API_KEY"].startswith("minicode_cred_")
    for key in (
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "http_proxy",
        "https_proxy",
        "WS_PROXY",
        "WSS_PROXY",
        "ws_proxy",
        "wss_proxy",
        "YARN_HTTP_PROXY",
        "YARN_HTTPS_PROXY",
        "NPM_CONFIG_HTTP_PROXY",
        "NPM_CONFIG_HTTPS_PROXY",
        "NPM_CONFIG_PROXY",
        "npm_config_http_proxy",
        "npm_config_https_proxy",
        "npm_config_proxy",
        "BUNDLE_HTTP_PROXY",
        "BUNDLE_HTTPS_PROXY",
        "PIP_PROXY",
        "DOCKER_HTTP_PROXY",
        "DOCKER_HTTPS_PROXY",
    ):
        assert restricted[key] == "http://127.0.0.1:31901", key
    # SOCKS URL applies only to ALL_PROXY / FTP_PROXY variants.
    for key in ("ALL_PROXY", "all_proxy", "FTP_PROXY", "ftp_proxy"):
        assert restricted[key] == "socks5h://127.0.0.1:31902", key
    for key in ("NO_PROXY", "no_proxy", "NPM_CONFIG_NOPROXY", "npm_config_noproxy", "YARN_NO_PROXY", "BUNDLE_NO_PROXY"):
        assert restricted[key] == "", key
    assert restricted["CODEX_NETWORK_ALLOW_LOCAL_BINDING"] == "0"
    assert restricted["ELECTRON_GET_USE_PROXY"] == "true"
    assert restricted["NODE_USE_ENV_PROXY"] == "1"

    local_ok = prepare_masked_process_env(
        base_env,
        broker=broker,
        proxy_url="http://127.0.0.1:31901",
        allow_local_binding=True,
    )
    assert local_ok["ALL_PROXY"] == "http://127.0.0.1:31901"
    assert local_ok["all_proxy"] == "http://127.0.0.1:31901"
    assert "127.0.0.1" in local_ok["NO_PROXY"]
    assert "localhost" in local_ok["no_proxy"]
    assert "127.0.0.1" in local_ok["YARN_NO_PROXY"]
    assert local_ok["CODEX_NETWORK_ALLOW_LOCAL_BINDING"] == "1"


def test_prepare_masked_process_env_fails_closed_on_missing_or_invalid_endpoints():
    broker = CredentialBroker([])
    with pytest.raises(ValueError, match="missing"):
        prepare_masked_process_env({}, broker=broker, proxy_url="", require_proxy=True)
    for bad_url in (
        "not-a-url",
        "ftp://127.0.0.1:21",
        "http://",
        "http://127.0.0.1:0",
        "http://127.0.0.1:99999",
        "http://127.0.0.1:abc",
    ):
        with pytest.raises(ValueError, match="Invalid HTTP proxy"):
            prepare_masked_process_env({}, broker=broker, proxy_url=bad_url)
    for bad_socks in ("ftp://127.0.0.1:21", "socks5://127.0.0.1:0", "socks5://127.0.0.1:70000"):
        with pytest.raises(ValueError, match="Invalid SOCKS proxy"):
            prepare_masked_process_env(
                {},
                broker=broker,
                proxy_url="http://127.0.0.1:31901",
                socks_proxy_url=bad_socks,
            )


# ---------------------------------------------------------------------------
# 3. backend/sandbox/runner.py (Seatbelt + Windows defense-in-depth)
# ---------------------------------------------------------------------------


def test_seatbelt_managed_proxy_url_extraction_and_fail_closed(tmp_path):
    # Extracts ports from proxy_url (IPv4 + IPv6) and socks_url (default port 1080)
    # and enters restricted branch even when allow_network=True, enforce_managed_network=False.
    profile = _seatbelt_profile(
        _restricted_policy(
            (tmp_path,),
            allow_network=True,
            enforce_managed_network=False,
            managed_network={
                "proxy_url": "http://127.0.0.1:31901",
                "proxyUrl": "http://[::1]:31902",
                "socks_url": "socks5h://LOCALHOST",
                "httpProxyPort": 31903,
            },
        ),
        daemon_socket_dirs=(),
    )
    assert "(allow network-outbound)" not in profile
    assert "(allow network-inbound)" not in profile
    for port in (31901, 31902, 1080, 31903):
        assert f'(allow network-outbound (remote ip "localhost:{port}"))' in profile
    assert MACOS_SEATBELT_NETWORK_POLICY in profile
    assert MACOS_SEATBELT_TLS_TRUST_POLICY in profile

    # Invalid / non-loopback proxy endpoints fail closed (even with allow_network=True).
    for bad_cfg in (
        {"proxy_url": "http://example.com:8080"},
        {"proxy_url": "http://127.0.0.1:0"},
        {"proxy_url": "http://127.0.0.1:99999"},
        {"proxy_url": "not-a-valid-url"},
        {"loopbackPorts": []},
    ):
        closed = _seatbelt_profile(
            _restricted_policy(
                (tmp_path,),
                allow_network=True,
                enforce_managed_network=False,
                managed_network=bad_cfg,
            ),
            daemon_socket_dirs=(),
        )
        assert "(allow network-outbound)" not in closed
        assert "(allow network-inbound)" not in closed
        assert '(allow network-outbound (remote ip "localhost:' not in closed
        assert MACOS_SEATBELT_NETWORK_POLICY not in closed
        assert MACOS_SEATBELT_TLS_TRUST_POLICY not in closed


def test_seatbelt_unix_socket_map_deny_overrides_allow_and_bool_conflicts_fail_closed(tmp_path):
    allowed_dir = tmp_path / "allowed"
    denied_dir = tmp_path / "denied"
    allowed_dir.mkdir()
    denied_dir.mkdir()
    denied_alias = tmp_path / "denied-alias"
    denied_alias.symlink_to(denied_dir)

    profile = _seatbelt_profile(
        _restricted_policy(
            (tmp_path,),
            allow_network=False,
            enforce_managed_network=True,
            managed_network={
                "unix_sockets": {
                    str(allowed_dir): "allow",
                    str(denied_dir): "deny",
                },
                "allowUnixSockets": [str(denied_alias)],
                "allowLocalBinding": False,
                "allow_local_binding": True,
                "dangerouslyAllowAllUnixSockets": False,
                "allowAllUnixSockets": True,
            },
        ),
        daemon_socket_dirs=(),
    )
    resolved_allowed = allowed_dir.resolve()
    resolved_denied = denied_dir.resolve()
    assert f'(allow network-outbound (remote unix-socket (subpath "{resolved_allowed}")))' in profile
    assert f'(subpath "{resolved_denied}")' not in profile
    assert '(allow network-bind (local ip "*:*"))' not in profile
    assert "(allow network-outbound (remote unix-socket))" not in profile


def test_windows_restricted_token_rejects_enforce_managed_network(tmp_path):
    policy = SandboxPolicy(
        workspace_roots=(tmp_path,),
        enforce_managed_network=True,
        managed_network={"loopbackPorts": [31901]},
    )
    runner = SandboxRunner(policy)
    capability = SandboxCapability(
        available=True,
        backend="windows-restricted-token",
        filesystem_isolated=True,
        network_isolated=True,
        windows_runtime=WindowsNativeRuntime(
            executable=tmp_path / "sandbox.exe",
            home=tmp_path / "home",
            offline_username="offline",
            online_username="online",
            owner_id="owner",
            user_sid="S-1-5-21-1",
            group="group",
        ),
    )
    with pytest.raises(SandboxUnavailableError, match="elevated Windows sandbox backend"):
        runner._wrap_command("echo hi", capability, cwd=tmp_path)


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt probe")
def test_seatbelt_real_probe_proxy_url_restricts_and_invalid_endpoint_fails_closed(tmp_path):
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    with closing(socket.socket(socket.AF_INET, socket.SOCK_STREAM)) as allowed_srv, closing(
        socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    ) as blocked_srv:
        allowed_srv.bind(("127.0.0.1", 0))
        allowed_srv.listen(4)
        blocked_srv.bind(("127.0.0.1", 0))
        blocked_srv.listen(4)
        allowed_port = allowed_srv.getsockname()[1]
        blocked_port = blocked_srv.getsockname()[1]

        restricted_profile = _seatbelt_profile(
            _restricted_policy(
                (tmp_path,),
                allow_network=True,
                enforce_managed_network=False,
                managed_network={"proxy_url": f"http://127.0.0.1:{allowed_port}"},
            )
        )
        probe_script = (
            "import errno, socket, sys\n"
            f"p_ok, p_no = {allowed_port}, {blocked_port}\n"
            "s1 = socket.create_connection(('127.0.0.1', p_ok), timeout=1)\n"
            "s1.close()\n"
            "try:\n"
            "    s2 = socket.create_connection(('127.0.0.1', p_no), timeout=1)\n"
            "    s2.close()\n"
            "    sys.exit('unexpectedly connected to blocked port')\n"
            "except OSError as e:\n"
            "    assert e.errno in (errno.EPERM, errno.EACCES), f'unexpected errno: {e}'\n"
            "print('OK')\n"
        )
        res = subprocess.run(
            [MACOS_SEATBELT_EXECUTABLE, "-p", restricted_profile, "--", sys.executable, "-c", probe_script],
            capture_output=True,
            text=True,
            timeout=10,
            env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
        )
        if res.returncode != 0 and "sandbox_apply: Operation not permitted" in res.stderr:
            pytest.skip("nested sandbox-exec disallowed in this environment")
        assert res.returncode == 0, f"stdout={res.stdout!r} stderr={res.stderr!r}"
        assert "OK" in res.stdout

        closed_profile = _seatbelt_profile(
            _restricted_policy(
                (tmp_path,),
                allow_network=True,
                enforce_managed_network=False,
                managed_network={"proxy_url": "http://example.com:8080"},
            )
        )
        closed_script = (
            "import errno, socket, sys\n"
            "try:\n"
            f"    s = socket.create_connection(('127.0.0.1', {allowed_port}), timeout=1)\n"
            "    s.close()\n"
            "    sys.exit('unexpectedly connected under fail-closed profile')\n"
            "except OSError as e:\n"
            "    assert e.errno in (errno.EPERM, errno.EACCES), f'unexpected errno: {e}'\n"
            "print('CLOSED')\n"
        )
        res_closed = subprocess.run(
            [MACOS_SEATBELT_EXECUTABLE, "-p", closed_profile, "--", sys.executable, "-c", closed_script],
            capture_output=True,
            text=True,
            timeout=10,
            env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
        )
        assert res_closed.returncode == 0, f"stdout={res_closed.stdout!r} stderr={res_closed.stderr!r}"
        assert "CLOSED" in res_closed.stdout


# ---------------------------------------------------------------------------
# 4. backend/sandbox/windows_native.py
# ---------------------------------------------------------------------------


def test_scrub_offline_proxy_env_strips_all_upstream_keys_and_case_variants():
    env = {
        "PATH": "C:\\Windows\\System32",
        "KEEP_ME": "1",
        "HTTP_PROXY": "http://127.0.0.1:8080",
        "http_proxy": "http://127.0.0.1:8080",
        "Https_Proxy": "http://127.0.0.1:8080",
        "ALL_PROXY": "socks5h://127.0.0.1:1080",
        "all_proxy": "socks5h://127.0.0.1:1080",
        "NO_PROXY": "localhost",
        "no_proxy": "localhost",
        "ws_proxy": "http://127.0.0.1:8080",
        "WSS_PROXY": "http://127.0.0.1:8080",
        "ftp_proxy": "http://127.0.0.1:8080",
        "YARN_HTTP_PROXY": "http://127.0.0.1:8080",
        "YARN_HTTPS_PROXY": "http://127.0.0.1:8080",
        "YARN_NO_PROXY": "localhost",
        "npm_config_http_proxy": "http://127.0.0.1:8080",
        "NPM_CONFIG_HTTPS_PROXY": "http://127.0.0.1:8080",
        "npm_config_proxy": "http://127.0.0.1:8080",
        "npm_config_noproxy": "localhost",
        "BUNDLE_HTTP_PROXY": "http://127.0.0.1:8080",
        "BUNDLE_HTTPS_PROXY": "http://127.0.0.1:8080",
        "BUNDLE_NO_PROXY": "localhost",
        "PIP_PROXY": "http://127.0.0.1:8080",
        "DOCKER_HTTP_PROXY": "http://127.0.0.1:8080",
        "DOCKER_HTTPS_PROXY": "http://127.0.0.1:8080",
        "CODEX_NETWORK_PROXY_ACTIVE": "1",
        "CODEX_NETWORK_ALLOW_LOCAL_BINDING": "1",
        "ELECTRON_GET_USE_PROXY": "true",
        "NODE_USE_ENV_PROXY": "1",
        "CODEX_WINDOWS_SANDBOX_PROXY_PORTS": "3128,1080",
        "MINICODE_WINDOWS_SANDBOX_PROXY_PORTS": "3128,1080",
    }
    cleaned = scrub_offline_proxy_env(env)
    assert cleaned == {"PATH": "C:\\Windows\\System32", "KEEP_ME": "1"}
