"""Focused unit and real-probe parity tests for Batch 27 W2.

Covers:
1. ``backend/network/credential_broker.py``
   (``codex-rs/network-proxy/src/proxy.rs:729-769,846-860``):
   - Validates ``socks_proxy_url`` even when ``proxy_url`` is empty (fail closed).
   - Propagates ``ALL_PROXY``/``FTP_PROXY`` for valid SOCKS-only config.
   - Propagates macOS ``GIT_SSH_COMMAND`` proxy wrapper with exact upstream
     format, preserving non-Codex user wrappers, refreshing stale Codex
     wrappers, rejecting unsafe hostnames, and skipping non-SOCKS5 / non-macOS.
2. ``backend/network/policy.py``
   (``codex-rs/network-proxy/src/config.rs:25-182``):
   - Native ``active_permission_profile["network"]`` and ``permissions["network"]``
     paths normalize mixed legacy/camel aliases so nothing leaks past
     ``deny_unknown_fields``.
   - Enforces ``None < Allow < Deny`` precedence across mixed-case /
     trailing-dot host variants and ``deny`` > ``allow`` across ``unix_sockets`` /
     ``unixSockets`` / ``allowUnixSockets``.
   - Fails closed on conflicting boolean aliases (``all()`` for grant flags,
     ``any()`` for ``managed_allowed_domains_only``), preserves canonical
     snake_case precedence over aliases, and does not force ``enabled=True``
     on native profile paths.
   - Real ``minicode-network`` binary round-trip via ``NativeNetworkRuntime``.
3. ``backend/sandbox/runner.py``
   (``codex-rs/sandboxing/src/seatbelt.rs:172-186,265-302``,
   ``codex-rs/network-proxy/src/config.rs:113-116,302-316``,
   ``codex-rs/network-proxy/src/runtime.rs:1022-1028``):
   - ``dangerouslyAllowAllUnixSockets=True`` without ``deny`` entries matches
     upstream ``seatbelt.rs:280-289`` verbatim.
   - ``dangerouslyAllowAllUnixSockets=True`` with explicit ``unix_sockets`` /
     ``unixSockets`` ``deny`` paths emits per-path ``(deny network-bind ...)``
     and ``(deny network-outbound ...)`` after allow-all (including symlink
     target resolution), skipping relative/NUL entries.
   - Real ``/usr/bin/sandbox-exec`` probe confirming allowed AF_UNIX IPC
     succeeds while explicitly denied socket connect (direct + symlink alias)
     and bind fail with ``EPERM``/``EACCES``.
"""
from __future__ import annotations

import errno
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
from types import SimpleNamespace

import pytest

from backend.network.credential_broker import (
    CODEX_PROXY_GIT_SSH_COMMAND_MARKER,
    CredentialBroker,
    GIT_SSH_COMMAND_ENV_KEY,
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
    _macos_seatbelt_available,
    _seatbelt_profile,
)


def _stack(effective: dict, *, constraints: dict | None = None):
    return SimpleNamespace(
        effective_config=lambda: effective,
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
# 1. backend/network/credential_broker.py
# ---------------------------------------------------------------------------


def test_prepare_masked_process_env_validates_socks_url_when_proxy_url_empty():
    broker = CredentialBroker([])
    for bad_socks in (
        "not-a-url",
        "ftp://127.0.0.1:21",
        "socks5://127.0.0.1:0",
        "socks5://127.0.0.1:70000",
        "socks5h://",
        "   ",
    ):
        with pytest.raises(ValueError, match="Invalid SOCKS proxy"):
            prepare_masked_process_env({}, broker=broker, proxy_url="", socks_proxy_url=bad_socks)

    # Unsafe shell metacharacters in SOCKS5 hostname fail closed on macOS.
    if sys.platform == "darwin":
        for unsafe_socks in (
            "socks5h://evil'host:1080",
            "socks5h://evil;id:1080",
            "socks5h://evil$x:1080",
        ):
            with pytest.raises(ValueError, match="Invalid SOCKS proxy endpoint hostname"):
                prepare_masked_process_env(
                    {},
                    broker=broker,
                    proxy_url="http://127.0.0.1:31901",
                    socks_proxy_url=unsafe_socks,
                )


def test_prepare_masked_process_env_socks_only_sets_all_ftp_and_no_http(monkeypatch):
    monkeypatch.setattr(sys, "platform", "darwin")
    broker = CredentialBroker([])
    env = prepare_masked_process_env(
        {},
        broker=broker,
        proxy_url="",
        socks_proxy_url="socks5h://127.0.0.1:31902",
    )
    assert "HTTP_PROXY" not in env
    assert "HTTPS_PROXY" not in env
    for key in ("ALL_PROXY", "all_proxy", "FTP_PROXY", "ftp_proxy"):
        assert env[key] == "socks5h://127.0.0.1:31902"
    expected = (
        f"{CODEX_PROXY_GIT_SSH_COMMAND_MARKER}"
        "ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:31902 %h %p'"
    )
    assert env[GIT_SSH_COMMAND_ENV_KEY] == expected


def test_prepare_masked_process_env_macos_git_ssh_command_lifecycle(monkeypatch):
    broker = CredentialBroker([])
    monkeypatch.setattr(sys, "platform", "darwin")

    # 1. Injects wrapper when missing (IPv4 + IPv6 + default port 1080).
    res_v4 = prepare_masked_process_env(
        {},
        broker=broker,
        proxy_url="http://127.0.0.1:31901",
        socks_proxy_url="socks5h://127.0.0.1:31902",
    )
    assert (
        res_v4[GIT_SSH_COMMAND_ENV_KEY]
        == "CODEX_PROXY_GIT_SSH_COMMAND=1 ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:31902 %h %p'"
    )

    res_v6 = prepare_masked_process_env(
        {},
        broker=broker,
        proxy_url="http://127.0.0.1:31901",
        socks_proxy_url="socks5h://[::1]:31905",
    )
    assert (
        res_v6[GIT_SSH_COMMAND_ENV_KEY]
        == "CODEX_PROXY_GIT_SSH_COMMAND=1 ssh -o ProxyCommand='nc -X 5 -x [::1]:31905 %h %p'"
    )

    res_default = prepare_masked_process_env(
        {},
        broker=broker,
        proxy_url="http://127.0.0.1:31901",
        socks_proxy_url="socks5://127.0.0.1",
    )
    assert (
        res_default[GIT_SSH_COMMAND_ENV_KEY]
        == "CODEX_PROXY_GIT_SSH_COMMAND=1 ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:1080 %h %p'"
    )

    # 2. Refreshes stale Codex wrapper pointing at old port.
    stale = "CODEX_PROXY_GIT_SSH_COMMAND=1 ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:11111 %h %p'"
    res_refresh = prepare_masked_process_env(
        {GIT_SSH_COMMAND_ENV_KEY: stale},
        broker=broker,
        proxy_url="http://127.0.0.1:31901",
        socks_proxy_url="socks5h://127.0.0.1:44444",
    )
    assert (
        res_refresh[GIT_SSH_COMMAND_ENV_KEY]
        == "CODEX_PROXY_GIT_SSH_COMMAND=1 ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:44444 %h %p'"
    )

    # 3. Preserves non-Codex user wrappers (Secretive/Teleport/custom config/empty).
    for user_cmd in ("ssh -F /custom/ssh_config", "tsh ssh", ""):
        res_keep = prepare_masked_process_env(
            {GIT_SSH_COMMAND_ENV_KEY: user_cmd},
            broker=broker,
            proxy_url="http://127.0.0.1:31901",
            socks_proxy_url="socks5h://127.0.0.1:44444",
        )
        assert res_keep[GIT_SSH_COMMAND_ENV_KEY] == user_cmd

    # 4. Skips injection for HTTP / SOCKS4 / missing socks_proxy_url.
    for non_socks5 in ("", "http://127.0.0.1:31901", "socks4://127.0.0.1:1080"):
        res_skip = prepare_masked_process_env(
            {},
            broker=broker,
            proxy_url="http://127.0.0.1:31901",
            socks_proxy_url=non_socks5,
        )
        assert GIT_SSH_COMMAND_ENV_KEY not in res_skip

    # 5. Skips injection on non-macOS platforms.
    monkeypatch.setattr(sys, "platform", "linux")
    res_linux = prepare_masked_process_env(
        {},
        broker=broker,
        proxy_url="http://127.0.0.1:31901",
        socks_proxy_url="socks5h://127.0.0.1:31902",
    )
    assert GIT_SSH_COMMAND_ENV_KEY not in res_linux


# ---------------------------------------------------------------------------
# 2. backend/network/policy.py
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("path_kind", ["active_permission_profile", "permissions"])
def test_capture_thread_network_policy_normalizes_native_paths(path_kind):
    network_cfg = {
        "domains": {"API.Example.com.": "deny", "Docs.Example.com": "allow"},
        "allowedDomains": ["api.example.com", "cdn.example.com"],
        "allowed_domains": ["docs.example.com."],
        "deniedDomains": ["docs.example.com"],
        "denied_domains": ["BLOCK.example.com."],
        "unixSockets": {"/run/denied.sock": "deny", "/run/u1.sock": "allow"},
        "unix_sockets": {"/run/u2.sock": "allow"},
        "allowUnixSockets": ["/run/denied.sock", "/run/u3.sock"],
        "allowLocalBinding": False,
        "allow_local_binding": True,
        "allowAllUnixSockets": False,
        "dangerouslyAllowAllUnixSockets": True,
        "dangerouslyAllowNonLoopbackProxy": False,
        "dangerously_allow_non_loopback_proxy": True,
        "allowUpstreamProxy": False,
        "allow_upstream_proxy": True,
        "enableSocks5": False,
        "enable_socks5": True,
        "enableSocks5Udp": False,
        "enable_socks5_udp": True,
        "proxyUrl": "http://127.0.0.1:9999",
        "proxy_url": "http://127.0.0.1:31901",
        "socksUrl": "socks5://127.0.0.1:31902",
        "managedAllowedDomainsOnly": True,
        "strict_allowlist": False,
    }
    if path_kind == "active_permission_profile":
        effective = {"active_permission_profile": {"id": "custom", "network": network_cfg}}
    else:
        effective = {"permissions": {"network": network_cfg}}

    draft = capture_thread_network_policy(_stack(effective))
    ctrl = draft.controller
    assert ctrl is not None
    # Native path must not force enabled=True when omitted.
    assert "enabled" not in ctrl
    # No legacy/camel alias leaks past deny_unknown_fields.
    for forbidden in (
        "allowedDomains",
        "allowed_domains",
        "deniedDomains",
        "denied_domains",
        "unixSockets",
        "allowUnixSockets",
        "allow_unix_sockets",
        "allowLocalBinding",
        "allowAllUnixSockets",
        "dangerouslyAllowAllUnixSockets",
        "dangerouslyAllowNonLoopbackProxy",
        "allowUpstreamProxy",
        "enableSocks5",
        "enableSocks5Udp",
        "proxyUrl",
        "socksUrl",
        "managedAllowedDomainsOnly",
        "strict_allowlist",
    ):
        assert forbidden not in ctrl

    # None < Allow < Deny with host normalization.
    assert ctrl["domains"] == {
        "api.example.com": "deny",
        "docs.example.com": "deny",
        "cdn.example.com": "allow",
        "block.example.com": "deny",
    }
    assert ctrl["unix_sockets"] == {
        "/run/denied.sock": "deny",
        "/run/u1.sock": "allow",
        "/run/u2.sock": "allow",
        "/run/u3.sock": "allow",
    }
    # Fail-closed boolean conflict resolution.
    assert ctrl["allow_local_binding"] is False
    assert ctrl["dangerously_allow_all_unix_sockets"] is False
    assert ctrl["dangerously_allow_non_loopback_proxy"] is False
    assert ctrl["allow_upstream_proxy"] is False
    assert ctrl["enable_socks5"] is False
    assert ctrl["enable_socks5_udp"] is False
    # Canonical snake_case wins over alias regardless of insertion order.
    assert ctrl["proxy_url"] == "http://127.0.0.1:31901"
    assert ctrl["socks_url"] == "socks5://127.0.0.1:31902"
    # managed_allowed_domains_only fails closed to True via any().
    assert draft.requirements == {"managed_allowed_domains_only": True}


def test_capture_thread_network_policy_clean_native_dict_unchanged():
    native_ctrl = {
        "enabled": True,
        "proxy_url": "http://127.0.0.1:31901",
        "socks_url": "socks5://127.0.0.1:31902",
        "domains": {},
        "allow_local_binding": False,
        "allow_upstream_proxy": False,
    }
    draft = capture_thread_network_policy(_stack({"permissions": {"network": native_ctrl}}))
    assert draft.controller == native_ctrl
    assert draft.requirements is None


def test_capture_thread_network_policy_native_path_roundtrips_with_binary(tmp_path):
    native = NativeNetworkRuntime()
    if not native.is_available():
        pytest.skip("minicode-network binary unavailable")
    sock_allow = str(tmp_path / "ok.sock")
    sock_deny = str(tmp_path / "no.sock")
    draft = capture_thread_network_policy(
        _stack(
            {
                "active_permission_profile": {
                    "id": "p1",
                    "network": {
                        "enabled": True,
                        "domains": {"API.Example.com.": "allow"},
                        "deniedDomains": ["api.example.com"],
                        "allowedDomains": ["docs.example.com"],
                        "unixSockets": {sock_deny: "deny"},
                        "allowUnixSockets": [sock_allow, sock_deny],
                        "httpProxyPort": 31921,
                        "socksProxyPort": 31922,
                        "managedAllowedDomainsOnly": True,
                    },
                }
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
    eff = inspected["effectivePolicy"]
    # managedAllowedDomainsOnly=True strips controller-only allows while keeping denies.
    assert eff["managedAllowedDomainsOnly"] is True
    assert eff["domains"]["api.example.com"] == "deny"
    assert "docs.example.com" not in eff["domains"]
    assert eff["unixSockets"] == {sock_allow: "allow", sock_deny: "deny"}

    # Without managedAllowedDomainsOnly=True, allow + deny both round-trip cleanly.
    draft_open = capture_thread_network_policy(
        _stack(
            {
                "active_permission_profile": {
                    "id": "p2",
                    "network": {
                        "enabled": True,
                        "domains": {"API.Example.com.": "allow"},
                        "deniedDomains": ["api.example.com"],
                        "allowedDomains": ["docs.example.com"],
                        "unixSockets": {sock_deny: "deny"},
                        "allowUnixSockets": [sock_allow, sock_deny],
                        "httpProxyPort": 31921,
                        "socksProxyPort": 31922,
                    },
                }
            }
        )
    )
    inspected_open = native.inspect_sync(
        {
            "controller": draft_open.controller,
            "requirements": draft_open.requirements,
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
    assert inspected_open["enabled"] is True
    eff_open = inspected_open["effectivePolicy"]
    assert eff_open["domains"]["api.example.com"] == "deny"
    assert eff_open["domains"]["docs.example.com"] == "allow"
    assert eff_open["unixSockets"] == {sock_allow: "allow", sock_deny: "deny"}


# ---------------------------------------------------------------------------
# 3. backend/sandbox/runner.py
# ---------------------------------------------------------------------------


def test_seatbelt_allow_all_unix_sockets_emits_explicit_deny_literals(tmp_path):
    # Without deny entries: exact upstream seatbelt.rs:280-289 output.
    clean = _seatbelt_profile(
        _restricted_policy(
            (tmp_path,),
            allow_network=False,
            enforce_managed_network=True,
            managed_network={"dangerouslyAllowAllUnixSockets": True},
        ),
        daemon_socket_dirs=(),
    )
    assert "(allow system-socket (socket-domain AF_UNIX))" in clean
    assert "(allow network-bind (local unix-socket))" in clean
    assert "(allow network-outbound (remote unix-socket))" in clean
    assert "(deny network-bind (local unix-socket" not in clean
    assert "(deny network-outbound (remote unix-socket" not in clean

    # With explicit deny entries (including symlink alias and invalid relative path).
    real_dir = tmp_path / "real"
    real_dir.mkdir()
    alias_dir = tmp_path / "alias"
    alias_dir.symlink_to(real_dir)
    denied_sock_alias = alias_dir / "secret.sock"
    denied_sock_real = real_dir / "secret.sock"

    with_deny = _seatbelt_profile(
        _restricted_policy(
            (tmp_path,),
            allow_network=False,
            enforce_managed_network=True,
            managed_network={
                "dangerouslyAllowAllUnixSockets": True,
                "unix_sockets": {
                    str(denied_sock_alias): "deny",
                    "relative.sock": "deny",
                },
            },
        ),
        daemon_socket_dirs=(),
    )
    allow_out_idx = with_deny.index("(allow network-outbound (remote unix-socket))")
    for expected_path in (denied_sock_alias, denied_sock_real.resolve()):
        bind_rule = f'(deny network-bind (local unix-socket (literal "{expected_path}")))'
        out_rule = f'(deny network-outbound (remote unix-socket (literal "{expected_path}")))'
        assert with_deny.index(bind_rule) > allow_out_idx
        assert with_deny.index(out_rule) > allow_out_idx
    assert "relative.sock" not in with_deny


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt probe")
def test_seatbelt_allow_all_unix_sockets_explicit_deny_real_probe(tmp_path):
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    # Keep paths short for macOS 104-byte AF_UNIX sun_path limit.
    base_dir = Path(os.environ.get("TMPDIR", str(tmp_path))) / "b27s"
    base_dir.mkdir(parents=True, exist_ok=True)
    real_dir = base_dir / "r"
    real_dir.mkdir(exist_ok=True)
    alias_dir = base_dir / "a"
    if not alias_dir.exists() and not alias_dir.is_symlink():
        alias_dir.symlink_to(real_dir)

    allowed_sock = real_dir / "ok.s"
    denied_sock = real_dir / "no.s"
    denied_alias_sock = alias_dir / "no.s"
    denied_bind_sock = real_dir / "nb.s"
    allowed_bind_sock = real_dir / "ob.s"
    for p in (allowed_sock, denied_sock, denied_bind_sock, allowed_bind_sock):
        p.unlink(missing_ok=True)

    servers: list[socket.socket] = []
    stop_event = threading.Event()

    def _serve(sock: socket.socket) -> None:
        sock.settimeout(0.2)
        while not stop_event.is_set():
            try:
                conn, _ = sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with conn:
                conn.sendall(b"ok")

    threads: list[threading.Thread] = []
    try:
        for sock_path in (allowed_sock, denied_sock):
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(str(sock_path))
            srv.listen(4)
            servers.append(srv)
            t = threading.Thread(target=_serve, args=(srv,), daemon=True)
            t.start()
            threads.append(t)

        sbpl = _seatbelt_profile(
            _restricted_policy(
                (base_dir,),
                allow_network=False,
                enforce_managed_network=True,
                managed_network={
                    "dangerouslyAllowAllUnixSockets": True,
                    "unix_sockets": {
                        str(denied_alias_sock): "deny",
                        str(denied_bind_sock): "deny",
                    },
                },
            ),
            daemon_socket_dirs=(),
        )
        probe_script = (
            "import errno, os, socket, sys\n"
            f"ok_s = {str(allowed_sock)!r}\n"
            f"no_s = {str(denied_sock)!r}\n"
            f"no_a = {str(denied_alias_sock)!r}\n"
            f"no_b = {str(denied_bind_sock)!r}\n"
            f"ok_b = {str(allowed_bind_sock)!r}\n"
            "with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as c:\n"
            "    c.connect(ok_s)\n"
            "    assert c.recv(2) == b'ok'\n"
            "with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as b:\n"
            "    b.bind(ok_b)\n"
            "os.unlink(ok_b)\n"
            "for target in (no_s, no_a):\n"
            "    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as c:\n"
            "        try:\n"
            "            c.connect(target)\n"
            "            raise AssertionError(f'connect unexpectedly allowed: {target}')\n"
            "        except PermissionError as exc:\n"
            "            assert exc.errno in (errno.EPERM, errno.EACCES)\n"
            "with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as b:\n"
            "    try:\n"
            "        b.bind(no_b)\n"
            "        raise AssertionError('bind unexpectedly allowed')\n"
            "    except PermissionError as exc:\n"
            "        assert exc.errno in (errno.EPERM, errno.EACCES)\n"
            "print('PASS')\n"
        )
        res = subprocess.run(
            [MACOS_SEATBELT_EXECUTABLE, "-p", sbpl, sys.executable, "-c", probe_script],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert res.returncode == 0, f"stdout={res.stdout!r} stderr={res.stderr!r}"
        assert res.stdout.strip() == "PASS"
    finally:
        stop_event.set()
        for srv in servers:
            srv.close()
        for t in threads:
            t.join(timeout=2)
        for p in (allowed_sock, denied_sock, denied_bind_sock, allowed_bind_sock):
            p.unlink(missing_ok=True)
        if alias_dir.is_symlink():
            alias_dir.unlink()
        for d in (real_dir, base_dir):
            try:
                d.rmdir()
            except OSError:
                pass
