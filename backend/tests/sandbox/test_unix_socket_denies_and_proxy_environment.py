"""Focused unit and real-probe parity tests for Batch 28 W2.

Covers:
1. ``backend/sandbox/runner.py`` (Seatbelt last-match-wins semantics):
   - In restricted (non-``AllowAll``) unix-socket mode, when an allowed parent
     directory (``subpath``) contains a child socket explicitly marked ``deny``
     in ``unix_sockets``, emits explicit per-path
     ``(deny network-bind (local unix-socket (literal ...)))`` and
     ``(deny network-outbound (remote unix-socket (literal ...)))`` after the
     allow rules (including symlink-alias parent and symlink-child cases), while
     omitting unrelated or prefix-collision sibling paths.
   - Real ``/usr/bin/sandbox-exec`` probe confirming allowed child connect/bind
     succeed while denied child connect (direct + symlink alias) and bind fail
     with ``EPERM``/``EACCES`` and sibling outside ``subpath`` is denied.
2. ``backend/network/credential_broker.py``
   (``codex-rs/network-proxy/src/proxy.rs:846-883``,
   ``codex-rs/network-proxy/src/certs.rs:274-286,381-392``):
   - With ``mask_inherited=True``, checks inherited ``os.environ["GIT_SSH_COMMAND"]``
     to preserve host non-Codex SSH wrappers (including ``""``) while refreshing
     stale Codex fallback wrappers; explicit ``env`` overrides inherited values;
     ``mask_inherited=False`` ignores host ``os.environ``.
   - ``_CUSTOM_CA_ENV_KEYS`` matches all 11 upstream keys (including
     ``CODEX_CA_CERTIFICATE``).
   - MITM CA ``ca_startup_env_values`` replaces startup/empty/matching values
     with the managed bundle path while preserving distinct non-empty
     command-scoped overrides, plus ``_EphemeralProxyCA.startup_env_values``.
3. ``backend/network/policy.py``
   (``codex-rs/network-proxy/src/config.rs:113-182``):
   - ``_CANONICAL_NETWORK_PROXY_CONFIG_KEYS`` matches the 18 deserializable
     fields of ``NetworkProxyConfig`` (excluding ``#[serde(skip)]`` fields).
   - Unknown keys fail fast in Python with ``ValueError`` across all three
     ``capture_thread_network_policy`` paths, while valid canonical keys and
     legacy aliases round-trip cleanly with the native ``minicode-network`` binary.
   - Symlink-resolved unix-socket ``deny`` vs ``allow`` conflict handling
     end-to-end from ``capture_thread_network_policy`` into ``_seatbelt_profile``.
"""
from __future__ import annotations

import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
from types import SimpleNamespace

import pytest

from backend.network.credential_broker import (
    CredentialBroker,
    GIT_SSH_COMMAND_ENV_KEY,
    _CUSTOM_CA_ENV_KEYS,
    _EphemeralProxyCA,
    prepare_masked_process_env,
)
from backend.network.native import ExecutorRpcError, NativeNetworkRuntime
from backend.network.policy import (
    _CANONICAL_NETWORK_PROXY_CONFIG_KEYS,
    capture_thread_network_policy,
)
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
# 1. backend/sandbox/runner.py
# ---------------------------------------------------------------------------


def test_seatbelt_restricted_unix_sockets_emits_child_deny_literals_after_subpath(tmp_path):
    parent = tmp_path / "dir"
    parent.mkdir()
    sibling_prefix = tmp_path / "dir2"
    sibling_prefix.mkdir()
    unrelated = tmp_path / "other"
    unrelated.mkdir()
    alias_parent = tmp_path / "alias"
    alias_parent.symlink_to(parent)

    direct_denied = parent / "secret.sock"
    alias_denied = alias_parent / "via_alias.sock"
    resolved_alias_denied = parent.resolve() / "via_alias.sock"
    escaping_link = parent / "escape.sock"
    escaping_target = unrelated / "target.sock"
    escaping_link.symlink_to(escaping_target)
    sibling_denied = sibling_prefix / "sibling.sock"
    unrelated_denied = unrelated / "other.sock"

    sbpl = _seatbelt_profile(
        _restricted_policy(
            (tmp_path,),
            allow_network=False,
            enforce_managed_network=True,
            managed_network={
                "unix_sockets": {
                    str(parent): "allow",
                    str(direct_denied): "deny",
                    str(alias_denied): "deny",
                    str(escaping_link): "deny",
                    str(sibling_denied): "deny",
                    str(unrelated_denied): "deny",
                    "relative.sock": "deny",
                    str(parent / "bad\x00.sock"): "deny",
                },
            },
        ),
        daemon_socket_dirs=(),
    )
    resolved_parent = parent.resolve()
    allow_bind = f'(allow network-bind (local unix-socket (subpath "{resolved_parent}")))'
    allow_out = f'(allow network-outbound (remote unix-socket (subpath "{resolved_parent}")))'
    assert allow_bind in sbpl
    assert allow_out in sbpl
    assert "(allow network-outbound (remote unix-socket))" not in sbpl
    after_allow = sbpl.index(allow_out)

    for expected_path in (
        direct_denied.resolve(),
        alias_denied,
        resolved_alias_denied,
        escaping_link,
        escaping_target.resolve(),
    ):
        bind_deny = f'(deny network-bind (local unix-socket (literal "{expected_path}")))'
        out_deny = f'(deny network-outbound (remote unix-socket (literal "{expected_path}")))'
        assert sbpl.index(bind_deny) > after_allow, bind_deny
        assert sbpl.index(out_deny) > after_allow, out_deny

    # Unrelated and prefix-collision sibling paths must not emit spurious denies.
    assert str(sibling_denied) not in sbpl
    assert str(unrelated_denied) not in sbpl
    assert "relative.sock" not in sbpl


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt probe")
def test_seatbelt_restricted_unix_sockets_child_deny_real_probe(tmp_path):
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    # Keep paths short for macOS 104-byte AF_UNIX sun_path limit.
    base_dir = Path(os.environ.get("TMPDIR", str(tmp_path))) / "b28s"
    base_dir.mkdir(parents=True, exist_ok=True)
    real_dir = base_dir / "r"
    real_dir.mkdir(exist_ok=True)
    sibling_dir = base_dir / "r2"
    sibling_dir.mkdir(exist_ok=True)
    alias_dir = base_dir / "a"
    if not alias_dir.exists() and not alias_dir.is_symlink():
        alias_dir.symlink_to(real_dir)

    allowed_sock = real_dir / "ok.s"
    denied_sock = real_dir / "no.s"
    denied_alias_sock = alias_dir / "no.s"
    denied_bind_sock = real_dir / "nb.s"
    allowed_bind_sock = real_dir / "ob.s"
    sibling_sock = sibling_dir / "s.s"
    for p in (allowed_sock, denied_sock, denied_bind_sock, allowed_bind_sock, sibling_sock):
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
        for sock_path in (allowed_sock, denied_sock, sibling_sock):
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
                    "unix_sockets": {
                        str(real_dir): "allow",
                        str(denied_alias_sock): "deny",
                        str(denied_bind_sock): "deny",
                    },
                },
            ),
            daemon_socket_dirs=(),
        )
        assert "(allow network-outbound (remote unix-socket))" not in sbpl
        probe_script = (
            "import errno, os, socket\n"
            f"ok_s = {str(allowed_sock)!r}\n"
            f"no_s = {str(denied_sock)!r}\n"
            f"no_a = {str(denied_alias_sock)!r}\n"
            f"no_b = {str(denied_bind_sock)!r}\n"
            f"ok_b = {str(allowed_bind_sock)!r}\n"
            f"sib_s = {str(sibling_sock)!r}\n"
            "with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as c:\n"
            "    c.connect(ok_s)\n"
            "    assert c.recv(2) == b'ok'\n"
            "with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as b:\n"
            "    b.bind(ok_b)\n"
            "os.unlink(ok_b)\n"
            "for target in (no_s, no_a, sib_s):\n"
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
        for p in (allowed_sock, denied_sock, denied_bind_sock, allowed_bind_sock, sibling_sock):
            p.unlink(missing_ok=True)
        if alias_dir.is_symlink():
            alias_dir.unlink()
        for d in (sibling_dir, real_dir, base_dir):
            try:
                d.rmdir()
            except OSError:
                pass


# ---------------------------------------------------------------------------
# 2. backend/network/credential_broker.py
# ---------------------------------------------------------------------------


def test_prepare_masked_process_env_git_ssh_command_with_mask_inherited(monkeypatch):
    broker = CredentialBroker([])
    monkeypatch.setattr(sys, "platform", "darwin")

    # 1. Host non-Codex wrapper preserved when mask_inherited=True (including empty string).
    for host_cmd in ("tsh ssh", "ssh -F /custom/config", ""):
        monkeypatch.setenv(GIT_SSH_COMMAND_ENV_KEY, host_cmd)
        res = prepare_masked_process_env(
            {},
            broker=broker,
            proxy_url="http://127.0.0.1:31901",
            socks_proxy_url="socks5h://127.0.0.1:31902",
            mask_inherited=True,
        )
        assert res[GIT_SSH_COMMAND_ENV_KEY] == host_cmd

    # 2. Host stale Codex wrapper refreshed when mask_inherited=True.
    stale = "CODEX_PROXY_GIT_SSH_COMMAND=1 ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:11111 %h %p'"
    monkeypatch.setenv(GIT_SSH_COMMAND_ENV_KEY, stale)
    res_refresh = prepare_masked_process_env(
        {},
        broker=broker,
        proxy_url="http://127.0.0.1:31901",
        socks_proxy_url="socks5h://127.0.0.1:44444",
        mask_inherited=True,
    )
    assert (
        res_refresh[GIT_SSH_COMMAND_ENV_KEY]
        == "CODEX_PROXY_GIT_SSH_COMMAND=1 ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:44444 %h %p'"
    )

    # 3. Explicit env value overrides host os.environ even with mask_inherited=True.
    monkeypatch.setenv(GIT_SSH_COMMAND_ENV_KEY, stale)
    res_explicit = prepare_masked_process_env(
        {GIT_SSH_COMMAND_ENV_KEY: "ssh -o BatchMode=yes"},
        broker=broker,
        proxy_url="http://127.0.0.1:31901",
        socks_proxy_url="socks5h://127.0.0.1:44444",
        mask_inherited=True,
    )
    assert res_explicit[GIT_SSH_COMMAND_ENV_KEY] == "ssh -o BatchMode=yes"

    # 4. mask_inherited=False does not inspect host os.environ.
    monkeypatch.setenv(GIT_SSH_COMMAND_ENV_KEY, "tsh ssh")
    res_no_inherit = prepare_masked_process_env(
        {},
        broker=broker,
        proxy_url="http://127.0.0.1:31901",
        socks_proxy_url="socks5h://127.0.0.1:31902",
        mask_inherited=False,
    )
    assert (
        res_no_inherit[GIT_SSH_COMMAND_ENV_KEY]
        == "CODEX_PROXY_GIT_SSH_COMMAND=1 ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:31902 %h %p'"
    )

    # 5. Absent from both env and os.environ -> injects wrapper.
    monkeypatch.delenv(GIT_SSH_COMMAND_ENV_KEY, raising=False)
    res_inject = prepare_masked_process_env(
        {},
        broker=broker,
        proxy_url="http://127.0.0.1:31901",
        socks_proxy_url="socks5h://127.0.0.1:31902",
        mask_inherited=True,
    )
    assert (
        res_inject[GIT_SSH_COMMAND_ENV_KEY]
        == "CODEX_PROXY_GIT_SSH_COMMAND=1 ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:31902 %h %p'"
    )


def test_prepare_masked_process_env_mitm_ca_startup_env_values_preservation(monkeypatch):
    # Exact 11 keys from codex-rs/network-proxy/src/certs.rs:274-286.
    assert set(_CUSTOM_CA_ENV_KEYS) == {
        "CODEX_CA_CERTIFICATE",
        "SSL_CERT_FILE",
        "REQUESTS_CA_BUNDLE",
        "CURL_CA_BUNDLE",
        "NODE_EXTRA_CA_CERTS",
        "GIT_SSL_CAINFO",
        "CARGO_HTTP_CAINFO",
        "PIP_CERT",
        "BUNDLE_SSL_CA_CERT",
        "npm_config_cafile",
        "NPM_CONFIG_CAFILE",
    }

    broker = CredentialBroker([])
    managed = "/managed/mitm-bundle.pem"

    # Explicit ca_startup_env_values: startup match/empty/managed replaced; distinct override kept.
    monkeypatch.setenv("NODE_EXTRA_CA_CERTS", "/cmd/override-node.pem")
    res = prepare_masked_process_env(
        {
            "SSL_CERT_FILE": "/startup/corp.pem",
            "CODEX_CA_CERTIFICATE": "/cmd/custom-codex.pem",
            "CURL_CA_BUNDLE": "",
            "PIP_CERT": managed,
            "NODE_EXTRA_CA_CERTS": "/cmd/override-node.pem",
        },
        broker=broker,
        proxy_url="http://127.0.0.1:31901",
        ca_cert_path=managed,
        ca_startup_env_values={"SSL_CERT_FILE": "/startup/corp.pem"},
        mask_inherited=True,
    )
    assert res["SSL_CERT_FILE"] == managed
    assert res["CURL_CA_BUNDLE"] == managed
    assert res["PIP_CERT"] == managed
    assert res["REQUESTS_CA_BUNDLE"] == managed
    assert res["CODEX_CA_CERTIFICATE"] == "/cmd/custom-codex.pem"
    # Explicit ca_startup_env_values={} prevents os.environ fallback even with mask_inherited=True.
    assert res["NODE_EXTRA_CA_CERTS"] == "/cmd/override-node.pem"

    # Without explicit ca_startup_env_values: mask_inherited=True uses os.environ snapshot.
    monkeypatch.setenv("SSL_CERT_FILE", "/host/startup.pem")
    res_inherit = prepare_masked_process_env(
        {
            "SSL_CERT_FILE": "/host/startup.pem",
            "CURL_CA_BUNDLE": "/cmd/override-curl.pem",
        },
        broker=broker,
        proxy_url="http://127.0.0.1:31901",
        ca_cert_path=managed,
        mask_inherited=True,
    )
    assert res_inherit["SSL_CERT_FILE"] == managed
    assert res_inherit["CURL_CA_BUNDLE"] == "/cmd/override-curl.pem"

    # Without explicit ca_startup_env_values and mask_inherited=False: preserves non-empty overrides.
    res_no_inherit = prepare_masked_process_env(
        {"SSL_CERT_FILE": "/host/startup.pem"},
        broker=broker,
        proxy_url="http://127.0.0.1:31901",
        ca_cert_path=managed,
        mask_inherited=False,
    )
    assert res_no_inherit["SSL_CERT_FILE"] == "/host/startup.pem"

    # _EphemeralProxyCA snapshots startup CA env keys at construction time.
    monkeypatch.setenv("CODEX_CA_CERTIFICATE", "/startup/codex-ca.pem")
    monkeypatch.delenv("GIT_SSL_CAINFO", raising=False)
    ca = _EphemeralProxyCA()
    try:
        snapshot = ca.startup_env_values
        assert snapshot["CODEX_CA_CERTIFICATE"] == "/startup/codex-ca.pem"
        assert "GIT_SSL_CAINFO" not in snapshot
        assert os.path.isfile(ca.ca_bundle_path)
    finally:
        ca.close()


# ---------------------------------------------------------------------------
# 3. backend/network/policy.py
# ---------------------------------------------------------------------------


def test_canonical_network_proxy_config_keys_match_upstream():
    # Exact 18 deserializable fields of codex-rs/network-proxy/src/config.rs:132-182.
    assert _CANONICAL_NETWORK_PROXY_CONFIG_KEYS == {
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


@pytest.mark.parametrize("path_kind", ["active_permission_profile", "permissions", "legacy"])
@pytest.mark.parametrize(
    "bad_key",
    [
        "totally_unknown_field",
        "review_domains",
        "credential_broker_enabled_mitm",
        "credential_broker_openai_host",
        "credential_broker_context",
    ],
)
def test_capture_thread_network_policy_rejects_unknown_and_skipped_keys(path_kind, bad_key):
    cfg = {"enabled": True, bad_key: "x"}
    if path_kind == "active_permission_profile":
        effective = {"active_permission_profile": {"id": "p", "network": cfg}}
    elif path_kind == "permissions":
        effective = {"permissions": {"network": cfg}}
    else:
        effective = {"sandbox": {"enabled": True, "network": cfg}}

    with pytest.raises(ValueError, match=bad_key):
        capture_thread_network_policy(_stack(effective))


def test_network_proxy_config_allowlist_matches_native_binary():
    native = NativeNetworkRuntime()
    if not native.is_available():
        pytest.skip("minicode-network binary unavailable")

    base_input = {
        "requirements": None,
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
    # Confirm native binary rejects #[serde(skip)] field review_domains via deny_unknown_fields.
    with pytest.raises(ExecutorRpcError, match="unknown field"):
        native.inspect_sync({**base_input, "controller": {"enabled": True, "review_domains": []}})

    # Confirm all 18 canonical fields pass both Python allowlist and native
    # deny_unknown_fields validation (mode="full" avoids apply_network_toml_mitm
    # forcing mitm=True when mitm_hooks is present with mode="limited").
    draft = capture_thread_network_policy(
        _stack(
            {
                "permissions": {
                    "network": {
                        "enabled": True,
                        "proxy_url": "http://127.0.0.1:31931",
                        "enable_socks5": True,
                        "socks_url": "socks5://127.0.0.1:31932",
                        "enable_socks5_udp": False,
                        "allow_upstream_proxy": False,
                        "dangerously_allow_non_loopback_proxy": False,
                        "dangerously_allow_all_unix_sockets": False,
                        "mode": "full",
                        "domains": {"example.invalid": "allow"},
                        "unix_sockets": {},
                        "allow_local_binding": False,
                        "mitm": False,
                        "mitm_ca": None,
                        "credential_broker": False,
                        "credential_providers": {},
                        "dangerously_allow_plaintext_credential_injection": False,
                        "mitm_hooks": [],
                    }
                }
            }
        )
    )
    inspected = native.inspect_sync({**base_input, "controller": draft.controller})
    assert inspected["enabled"] is True


def test_symlink_resolved_unix_socket_deny_vs_allow_conflict(tmp_path):
    real_dir = tmp_path / "real"
    real_dir.mkdir()
    alias_dir = tmp_path / "alias"
    alias_dir.symlink_to(real_dir)

    real_sock = real_dir / "shared.sock"
    alias_sock = alias_dir / "shared.sock"
    ok_sock = real_dir / "allowed.sock"

    # Case 1: alias allowed, real target denied.
    draft_1 = capture_thread_network_policy(
        _stack(
            {
                "permissions": {
                    "network": {
                        "enabled": True,
                        "unix_sockets": {
                            str(alias_sock): "allow",
                            str(real_sock): "deny",
                            str(ok_sock): "allow",
                        },
                    }
                }
            }
        )
    )
    assert draft_1.controller is not None
    # policy.py preserves raw keys for executor-side resolution (config.rs:113-116).
    assert draft_1.controller["unix_sockets"][str(alias_sock)] == "allow"
    assert draft_1.controller["unix_sockets"][str(real_sock)] == "deny"

    sbpl_1 = _seatbelt_profile(
        _restricted_policy(
            (tmp_path,),
            allow_network=False,
            enforce_managed_network=True,
            managed_network=draft_1.controller,
        ),
        daemon_socket_dirs=(),
    )
    assert f'(subpath "{real_sock.resolve()}")' not in sbpl_1
    assert f'(subpath "{alias_sock}")' not in sbpl_1
    assert f'(allow network-outbound (remote unix-socket (subpath "{ok_sock.resolve()}")))' in sbpl_1

    # Case 2: real target allowed, alias denied (plus exact-path duplicate allow/deny).
    draft_2 = capture_thread_network_policy(
        _stack(
            {
                "permissions": {
                    "network": {
                        "enabled": True,
                        "unix_sockets": {
                            str(real_sock): "allow",
                            str(alias_sock): "deny",
                        },
                        "allowUnixSockets": [str(alias_sock), str(ok_sock)],
                    }
                }
            }
        )
    )
    assert draft_2.controller is not None
    assert draft_2.controller["unix_sockets"][str(alias_sock)] == "deny"
    assert draft_2.controller["unix_sockets"][str(real_sock)] == "allow"

    sbpl_2 = _seatbelt_profile(
        _restricted_policy(
            (tmp_path,),
            allow_network=False,
            enforce_managed_network=True,
            managed_network=draft_2.controller,
        ),
        daemon_socket_dirs=(),
    )
    assert f'(subpath "{real_sock.resolve()}")' not in sbpl_2
    assert f'(subpath "{alias_sock}")' not in sbpl_2
    assert f'(allow network-outbound (remote unix-socket (subpath "{ok_sock.resolve()}")))' in sbpl_2
