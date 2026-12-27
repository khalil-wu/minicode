"""Focused unit and real Seatbelt parity tests for Batch 23 W2.

Covers:
1. Offline Unix-socket policy (``codex-rs/sandboxing/src/seatbelt.rs:310-340``):
   - When ``enforce_managed_network=False`` and ``allow_network=False``:
     * ``allowUnixSockets`` emits scoped ``AF_UNIX`` rules +
       ``MACOS_SEATBELT_NETWORK_POLICY``, without IP outbound/inbound or
       ``MACOS_SEATBELT_TLS_TRUST_POLICY``.
     * ``dangerouslyAllowAllUnixSockets=True`` emits broad ``AF_UNIX`` rules +
       ``MACOS_SEATBELT_NETWORK_POLICY``, without IP or TLS trust policy.
     * Empty or relative-only ``allowUnixSockets`` emits no ``AF_UNIX`` and no
       ``MACOS_SEATBELT_NETWORK_POLICY``.
     * Stale ``loopbackPorts`` / ``allowLocalBinding`` are ignored when offline
       and ``enforce_managed_network=False``.
   - Real ``/usr/bin/sandbox-exec`` probes confirm allowed-dir ``AF_UNIX`` IPC
     works, disallowed-dir ``AF_UNIX`` bind/connect fails with EPERM/EACCES,
     loopback TCP outbound fails with EPERM/EACCES, ``TrustEvaluationAgent`` is
     denied, and daemon sockets stay denied under ``dangerouslyAllowAllUnixSockets``.
2. Full-network WITH Unix-socket allowlist
   (``codex-rs/sandboxing/src/seatbelt.rs:354-362``, prompt ref ``349-358``):
   - Real ``/usr/bin/sandbox-exec`` probe verifies TCP loopback works,
     ``network-outbound`` / ``network-inbound`` allowed, wildcard
     ``system-socket`` denied, allowed-dir ``AF_UNIX`` IPC works, and daemon
     socket direct path + symlink alias inside ``allowed_dir`` stay denied.
3. Linux (``bwrap`` / ``seccomp_bpf``) & Windows (``windows_native``) parity fixes:
   - ``_bubblewrap_command`` emits ``--unshare-net`` when
     ``enforce_managed_network=True`` even if ``allow_network=True``
     (``codex-rs/linux-sandbox/src/bwrap.rs:113-115, 359-361``).
   - ``seccomp_mode_for_policy`` returns ``"vm_socket_restricted"`` for
     narrowed ``ROOT:WRITE`` policies (``full_disk_write=False``,
     ``root_write_baseline=True``) matching
     ``codex-rs/linux-sandbox/src/seccomp.rs:63``, plus a classic-BPF VM check
     evaluating generated ``x86_64`` and ``aarch64`` bytecode against synthetic
     ``seccomp_data`` structs.
   - ``windows_native.prepare_command`` fails closed with ``ValueError`` when
     ``enforce_managed_network=True`` without ``network_proxy_restricting_sid``,
     and passes ``--network-proxy-restricting-sid <sid>`` when present.
"""
from __future__ import annotations

from contextlib import closing
from dataclasses import replace
import os
from pathlib import Path
import shlex
import socket
import struct
import subprocess
import sys
import tempfile
import threading
from unittest.mock import Mock

import pytest

from backend.sandbox import windows_native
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
    _bubblewrap_command,
    _macos_seatbelt_available,
    _seatbelt_profile,
)
from backend.sandbox.seatbelt_defaults import (
    MACOS_SEATBELT_NETWORK_POLICY,
    MACOS_SEATBELT_TLS_TRUST_POLICY,
)
from backend.sandbox.seccomp_bpf import (
    _AF_INET,
    _AF_INET6,
    _AF_UNIX,
    _AF_VSOCK,
    _AUDIT_ARCH_AARCH64,
    _AUDIT_ARCH_X86_64,
    _BPF_JMP_JEQ_K,
    _BPF_LD_W_ABS,
    _BPF_RET_K,
    _EPERM,
    _SECCOMP_RET_ALLOW,
    _SECCOMP_RET_ERRNO,
    _SECCOMP_RET_KILL_PROCESS,
    _SYSCALLS_AARCH64,
    _SYSCALLS_X86_64,
    build_linux_seccomp_bpf,
    seccomp_mode_for_policy,
)


def _python_read_entries() -> list[FileSystemSandboxEntry]:
    roots = dict.fromkeys(
        (
            Path(sys.prefix),
            Path(sys.prefix).resolve(),
            Path(sys.base_prefix),
            Path(sys.base_prefix).resolve(),
            Path(sys.executable).parent.parent,
            Path(sys.executable).resolve().parent.parent,
        )
    )
    return [
        FileSystemSandboxEntry(
            path=FileSystemPath.path(root),
            access=FileSystemAccessMode.READ,
        )
        for root in roots
    ]


def _restricted_policy(
    writable_dirs: tuple[Path, ...],
    *,
    allow_network: bool = False,
    include_minimal: bool = False,
    extra_entries: list[FileSystemSandboxEntry] | None = None,
    enforce_managed_network: bool = False,
    managed_network: dict | None = None,
):
    entries: list[FileSystemSandboxEntry] = []
    if include_minimal:
        entries.append(
            FileSystemSandboxEntry(
                path=FileSystemPath.special(FileSystemSpecialPath.MINIMAL),
                access=FileSystemAccessMode.READ,
            )
        )
    for d in writable_dirs:
        entries.append(
            FileSystemSandboxEntry(
                path=FileSystemPath.path(d),
                access=FileSystemAccessMode.WRITE,
            )
        )
    if extra_entries:
        entries.extend(extra_entries)
    cwd = writable_dirs[0] if writable_dirs else Path.cwd()
    policy = SandboxPolicy(
        workspace_root=cwd,
        workspace_roots=tuple(writable_dirs) or (cwd,),
        policy_cwd=cwd,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(tuple(entries)),
            network=(
                NetworkSandboxPolicy.ENABLED
                if allow_network
                else NetworkSandboxPolicy.RESTRICTED
            ),
        ),
        enforce_managed_network=enforce_managed_network,
        managed_network=managed_network,
    )
    return policy.resolve(cwd=cwd)


def _run_seatbelt_python(
    sbpl: str, script: str, *, cwd: Path | None = None
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [MACOS_SEATBELT_EXECUTABLE, "-p", sbpl, "--", sys.executable, "-c", script],
        cwd=str(cwd) if cwd is not None else None,
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )


def _eval_bpf(prog: bytes, arch: int, nr: int, arg0: int = 0) -> int:
    """Minimal classic BPF VM matching Linux seccomp_data layout."""
    assert len(prog) % 8 == 0 and len(prog) > 0
    insns = [struct.unpack_from("<HBBI", prog, offset) for offset in range(0, len(prog), 8)]
    seccomp_data = struct.pack("<IIQQQQQQ", nr, arch, 0, arg0, 0, 0, 0, 0)
    acc = 0
    pc = 0
    steps = 0
    while 0 <= pc < len(insns):
        steps += 1
        assert steps <= 512, "BPF loop guard tripped"
        code, jt, jf, k = insns[pc]
        if code == _BPF_LD_W_ABS:
            acc = struct.unpack_from("<I", seccomp_data, k)[0]
            pc += 1
        elif code == _BPF_JMP_JEQ_K:
            pc += 1 + (jt if acc == k else jf)
        elif code == _BPF_RET_K:
            return k
        else:
            raise AssertionError(f"unexpected BPF opcode {code:#x}")
    raise AssertionError("BPF fell off end")


# ---------------------------------------------------------------------------
# 1. Offline Unix-socket policy (seatbelt.rs:310-340)
# ---------------------------------------------------------------------------


def test_offline_unix_socket_policy_emission(tmp_path: Path) -> None:
    sock_dir = tmp_path / "sock"
    sock_dir.mkdir()
    resolved_sock = str(sock_dir.resolve())

    # Offline with scoped allowUnixSockets: emits AF_UNIX + network helper policy,
    # no IP rules and no TrustEvaluationAgent.
    offline_scoped = _seatbelt_profile(
        _restricted_policy(
            (tmp_path,),
            allow_network=False,
            enforce_managed_network=False,
            managed_network={
                "allowUnixSockets": [str(sock_dir)],
                # Stale proxy fields must NOT widen IP access when enforce_managed_network=False.
                "loopbackPorts": [43123],
                "allowLocalBinding": True,
            },
        ),
        daemon_socket_dirs=(),
    )
    assert "(allow system-socket (socket-domain AF_UNIX))" in offline_scoped
    assert f'(allow network-bind (local unix-socket (subpath "{resolved_sock}")))' in offline_scoped
    assert f'(allow network-outbound (remote unix-socket (subpath "{resolved_sock}")))' in offline_scoped
    assert "(allow network-inbound (local unix-socket" not in offline_scoped
    assert "(allow network-outbound)" not in offline_scoped
    assert "(allow network-inbound)" not in offline_scoped
    assert 'localhost:43123' not in offline_scoped
    assert '(allow network-bind (local ip "*:*"))' not in offline_scoped
    assert MACOS_SEATBELT_NETWORK_POLICY in offline_scoped
    assert MACOS_SEATBELT_TLS_TRUST_POLICY not in offline_scoped

    # Offline with dangerouslyAllowAllUnixSockets=True: broad AF_UNIX, no IP/TLS.
    offline_all = _seatbelt_profile(
        _restricted_policy(
            (tmp_path,),
            allow_network=False,
            enforce_managed_network=False,
            managed_network={"dangerouslyAllowAllUnixSockets": True},
        ),
        daemon_socket_dirs=(),
    )
    assert "(allow system-socket (socket-domain AF_UNIX))" in offline_all
    assert "(allow network-bind (local unix-socket))" in offline_all
    assert "(allow network-outbound (remote unix-socket))" in offline_all
    assert "(allow network-outbound)" not in offline_all
    assert "(allow network-inbound)" not in offline_all
    assert MACOS_SEATBELT_NETWORK_POLICY in offline_all
    assert MACOS_SEATBELT_TLS_TRUST_POLICY not in offline_all

    # Offline with empty or relative-only entries: emits neither AF_UNIX nor network helper policy.
    offline_invalid = _seatbelt_profile(
        _restricted_policy(
            (tmp_path,),
            allow_network=False,
            enforce_managed_network=False,
            managed_network={"allowUnixSockets": ["relative.sock", "", "   "]},
        ),
        daemon_socket_dirs=(),
    )
    assert "AF_UNIX" not in offline_invalid
    assert "unix-socket" not in offline_invalid
    assert MACOS_SEATBELT_NETWORK_POLICY not in offline_invalid
    assert MACOS_SEATBELT_TLS_TRUST_POLICY not in offline_invalid


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt test")
def test_real_seatbelt_offline_unix_socket_policy() -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    with (
        tempfile.TemporaryDirectory(prefix="b23-", dir=os.environ.get("TMPDIR") or None) as short_root,
        closing(socket.socket(socket.AF_INET, socket.SOCK_STREAM)) as tcp_srv,
    ):
        root = Path(short_root).resolve()
        allowed_dir = root / "ok"
        denied_dir = root / "no"
        daemon_dir = root / "dm"
        for d in (allowed_dir, denied_dir, daemon_dir):
            d.mkdir()
        allowed_sock = allowed_dir / "a.sock"
        denied_sock = denied_dir / "b.sock"
        daemon_sock = daemon_dir / "rpc.sock"
        host_denied_sock = denied_dir / "h.sock"

        tcp_srv.bind(("127.0.0.1", 0))
        tcp_srv.listen(1)
        tcp_port = tcp_srv.getsockname()[1]

        with (
            closing(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)) as host_srv,
            closing(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)) as daemon_srv,
        ):
            host_srv.bind(str(host_denied_sock))
            host_srv.listen(1)
            daemon_srv.bind(str(daemon_sock))
            daemon_srv.listen(1)

            # 1a. Offline + scoped allowUnixSockets=[allowed_dir]
            scoped_sbpl = _seatbelt_profile(
                _restricted_policy(
                    (allowed_dir, denied_dir),
                    allow_network=False,
                    include_minimal=True,
                    extra_entries=_python_read_entries(),
                    enforce_managed_network=False,
                    managed_network={"allowUnixSockets": [str(allowed_dir)]},
                ),
                daemon_socket_dirs=(daemon_dir,),
            )
            scoped_probe = f"""
import ctypes, errno, os, socket, threading

def expect_denied(fn, label):
    try:
        fn()
    except OSError as exc:
        assert exc.errno in (errno.EPERM, errno.EACCES), (label, exc)
    else:
        raise AssertionError(label + ' unexpectedly succeeded')

# Allowed dir AF_UNIX bind/listen/accept/connect works.
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind({str(allowed_sock)!r})
srv.listen(1)
got = []
t = threading.Thread(target=lambda: (c := srv.accept()[0], got.append(c.recv(8)), c.sendall(b'pong'), c.close()))
t.start()
cli = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
cli.connect({str(allowed_sock)!r})
cli.sendall(b'ping')
assert cli.recv(8) == b'pong'
cli.close()
t.join(timeout=5)
srv.close()
assert got == [b'ping']

# Disallowed dir (even though filesystem-writable) blocks AF_UNIX bind & connect.
expect_denied(lambda: socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).bind({str(denied_sock)!r}), 'bind denied_dir')
expect_denied(lambda: socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).connect({str(host_denied_sock)!r}), 'connect host_denied')

# Loopback TCP outbound is denied.
expect_denied(lambda: socket.create_connection(('127.0.0.1', {tcp_port}), timeout=2), 'tcp loopback')

# TrustEvaluationAgent is not granted for unix-socket-only offline policy.
lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
lib.sandbox_check.restype = ctypes.c_int
lib.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
no_report = ctypes.c_int.in_dll(lib, 'SANDBOX_CHECK_NO_REPORT').value
assert lib.sandbox_check(os.getpid(), b'mach-lookup', 2 | no_report, ctypes.c_char_p(b'com.apple.TrustEvaluationAgent')) == 1
print('OFFLINE_SCOPED_UNIX_OK')
"""
            res_scoped = _run_seatbelt_python(scoped_sbpl, scoped_probe, cwd=allowed_dir)
            if res_scoped.returncode != 0 and "sandbox_apply: Operation not permitted" in res_scoped.stderr:
                pytest.skip("nested Seatbelt unavailable")
            assert res_scoped.returncode == 0, f"{res_scoped.stdout}\n{res_scoped.stderr}"
            assert res_scoped.stdout.strip() == "OFFLINE_SCOPED_UNIX_OK"

            # 1b. Offline + dangerouslyAllowAllUnixSockets=True: both dirs work,
            # daemon socket stays denied, TCP loopback stays denied.
            all_sbpl = _seatbelt_profile(
                _restricted_policy(
                    (allowed_dir, denied_dir),
                    allow_network=False,
                    include_minimal=True,
                    extra_entries=_python_read_entries(),
                    enforce_managed_network=False,
                    managed_network={"dangerouslyAllowAllUnixSockets": True},
                ),
                daemon_socket_dirs=(daemon_dir,),
            )
            all_probe = f"""
import errno, socket, threading

def expect_denied(fn, label):
    try:
        fn()
    except OSError as exc:
        assert exc.errno in (errno.EPERM, errno.EACCES), (label, exc)
    else:
        raise AssertionError(label + ' unexpectedly succeeded')

c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
c.connect({str(host_denied_sock)!r})
c.close()

expect_denied(lambda: socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).connect({str(daemon_sock)!r}), 'daemon')
expect_denied(lambda: socket.create_connection(('127.0.0.1', {tcp_port}), timeout=2), 'tcp loopback')
print('OFFLINE_ALL_UNIX_OK')
"""
            # Accept the single probe connection on host_srv in a background thread.
            def _accept_once(srv: socket.socket) -> None:
                srv.settimeout(5)
                try:
                    conn, _ = srv.accept()
                except OSError:
                    return
                conn.close()

            accept_thread = threading.Thread(target=_accept_once, args=(host_srv,))
            accept_thread.start()
            res_all = _run_seatbelt_python(all_sbpl, all_probe, cwd=allowed_dir)
            accept_thread.join(timeout=5)
            assert res_all.returncode == 0, f"{res_all.stdout}\n{res_all.stderr}"
            assert res_all.stdout.strip() == "OFFLINE_ALL_UNIX_OK"


# ---------------------------------------------------------------------------
# 2. Full network WITH Unix-socket allowlist (seatbelt.rs:354-362)
# ---------------------------------------------------------------------------


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt test")
def test_real_seatbelt_full_network_with_unix_socket_allowlist() -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    with (
        tempfile.TemporaryDirectory(prefix="b23-", dir=os.environ.get("TMPDIR") or None) as short_root,
        closing(socket.socket(socket.AF_INET, socket.SOCK_STREAM)) as tcp_srv,
        closing(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)) as daemon_srv,
        closing(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)) as other_srv,
    ):
        root = Path(short_root).resolve()
        allowed_dir = root / "ok"
        other_dir = root / "ot"
        daemon_dir = root / "dm"
        for d in (allowed_dir, other_dir, daemon_dir):
            d.mkdir()
        allowed_sock = allowed_dir / "a.sock"
        daemon_sock = daemon_dir / "rpc.sock"
        daemon_alias = allowed_dir / "alias.sock"
        other_sock = other_dir / "o.sock"

        tcp_srv.bind(("127.0.0.1", 0))
        tcp_srv.listen(1)
        tcp_port = tcp_srv.getsockname()[1]

        daemon_srv.bind(str(daemon_sock))
        daemon_srv.listen(1)
        os.symlink(daemon_sock, daemon_alias)

        other_srv.bind(str(other_sock))
        other_srv.listen(1)

        tcp_received: list[bytes] = []

        def _tcp_echo() -> None:
            tcp_srv.settimeout(5)
            try:
                conn, _ = tcp_srv.accept()
            except OSError:
                return
            with conn:
                tcp_received.append(conn.recv(8))
                conn.sendall(b"ok")

        def _other_accept() -> None:
            other_srv.settimeout(5)
            try:
                conn, _ = other_srv.accept()
            except OSError:
                return
            conn.close()

        tcp_thread = threading.Thread(target=_tcp_echo)
        other_thread = threading.Thread(target=_other_accept)
        try:
            tcp_thread.start()
            other_thread.start()

            full_sbpl = _seatbelt_profile(
                _restricted_policy(
                    (allowed_dir, other_dir),
                    allow_network=True,
                    include_minimal=True,
                    extra_entries=_python_read_entries(),
                    enforce_managed_network=False,
                    managed_network={"allowUnixSockets": [str(allowed_dir)]},
                ),
                daemon_socket_dirs=(daemon_dir,),
            )
            assert "(allow network*)" not in full_sbpl
            assert "(allow network-outbound)" in full_sbpl
            assert "(allow network-inbound)" in full_sbpl
            assert "(allow system-socket (socket-domain AF_UNIX))" in full_sbpl
            assert f'(allow network-bind (local unix-socket (subpath "{allowed_dir}")))' in full_sbpl
            assert f'(allow network-outbound (remote unix-socket (subpath "{allowed_dir}")))' in full_sbpl

            probe = f"""
import ctypes, errno, os, socket, threading

lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
lib.sandbox_check.restype = ctypes.c_int
lib.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
no_report = ctypes.c_int.in_dll(lib, 'SANDBOX_CHECK_NO_REPORT').value
pid = os.getpid()
assert lib.sandbox_check(pid, b'network-outbound', no_report) == 0
assert lib.sandbox_check(pid, b'network-inbound', no_report) == 0
assert lib.sandbox_check(pid, b'system-socket', no_report) == 1

# Full network TCP loopback works.
with socket.create_connection(('127.0.0.1', {tcp_port}), timeout=5) as cli:
    cli.sendall(b'hi')
    assert cli.recv(8) == b'ok'

# Allowlisted AF_UNIX directory bind/listen/accept/connect works.
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind({str(allowed_sock)!r})
srv.listen(1)
got = []
t = threading.Thread(target=lambda: (c := srv.accept()[0], got.append(c.recv(8)), c.sendall(b'up'), c.close()))
t.start()
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as ucli:
    ucli.connect({str(allowed_sock)!r})
    ucli.sendall(b'go')
    assert ucli.recv(8) == b'up'
t.join(timeout=5)
srv.close()
assert got == [b'go']

# Daemon socket (direct path AND symlink alias inside allowlisted dir) stays denied.
for p in ({str(daemon_sock)!r}, {str(daemon_alias)!r}):
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as dcli:
            dcli.connect(p)
    except OSError as exc:
        assert exc.errno in (errno.EPERM, errno.EACCES), (p, exc)
    else:
        raise AssertionError('daemon socket unexpectedly reachable: ' + p)

# Observe whether full-network (allow network-outbound) also allows non-allowlisted AF_UNIX.
try:
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as ocli:
        ocli.connect({str(other_sock)!r})
    other_state = 'ALLOWED'
except OSError as exc:
    assert exc.errno in (errno.EPERM, errno.EACCES), exc
    other_state = 'DENIED'
print('FULL_NET_UNIX_OK:' + other_state)
"""
            res = _run_seatbelt_python(full_sbpl, probe, cwd=allowed_dir)
            if res.returncode != 0 and "sandbox_apply: Operation not permitted" in res.stderr:
                pytest.skip("nested Seatbelt unavailable")
            assert res.returncode == 0, f"{res.stdout}\n{res.stderr}"
            assert res.stdout.strip().startswith("FULL_NET_UNIX_OK:"), res.stdout
            print("PROBE_RESULT=" + res.stdout.strip())
            assert tcp_received == [b"hi"]
        finally:
            tcp_srv.close()
            other_srv.close()
            if tcp_thread.is_alive():
                tcp_thread.join(timeout=5)
            if other_thread.is_alive():
                other_thread.join(timeout=5)


# ---------------------------------------------------------------------------
# 3. Linux bwrap / seccomp_bpf and Windows windows_native parity fixes
# ---------------------------------------------------------------------------


def test_bwrap_unshares_net_when_managed_network_enforced_with_allow_network(
    tmp_path: Path,
) -> None:
    resolved_managed_allow = _restricted_policy(
        (tmp_path,),
        allow_network=True,
        enforce_managed_network=True,
        managed_network={},
    )
    argv = shlex.split(_bubblewrap_command("true", resolved_managed_allow, daemon_socket_dirs=()))
    assert "--unshare-net" in argv

    resolved_full_unmanaged = _restricted_policy(
        (tmp_path,),
        allow_network=True,
        enforce_managed_network=False,
    )
    argv_full = shlex.split(_bubblewrap_command("true", resolved_full_unmanaged, daemon_socket_dirs=()))
    assert "--unshare-net" not in argv_full


def test_seccomp_mode_uses_full_disk_write_and_bpf_executes_correctly(tmp_path: Path) -> None:
    # ROOT:WRITE narrowed by a read-only carveout: root_write_baseline=True, full_disk_write=False.
    narrowed = SandboxPolicy(
        workspace_root=tmp_path,
        workspace_roots=(tmp_path,),
        policy_cwd=tmp_path,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(
                (
                    FileSystemSandboxEntry(
                        path=FileSystemPath.special(FileSystemSpecialPath.ROOT),
                        access=FileSystemAccessMode.WRITE,
                    ),
                    FileSystemSandboxEntry(
                        path=FileSystemPath.path(tmp_path / "ro"),
                        access=FileSystemAccessMode.READ,
                    ),
                )
            ),
            network=NetworkSandboxPolicy.ENABLED,
        ),
    ).resolve(cwd=tmp_path)
    assert narrowed.root_write_baseline is True
    assert narrowed.full_disk_write is False
    assert seccomp_mode_for_policy(narrowed) == ("vm_socket_restricted", False)

    # Full disk write + full network -> no seccomp filter.
    unrestricted = SandboxPolicy(
        workspace_root=tmp_path,
        workspace_roots=(tmp_path,),
        policy_cwd=tmp_path,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(
                (
                    FileSystemSandboxEntry(
                        path=FileSystemPath.special(FileSystemSpecialPath.ROOT),
                        access=FileSystemAccessMode.WRITE,
                    ),
                )
            ),
            network=NetworkSandboxPolicy.ENABLED,
        ),
    ).resolve(cwd=tmp_path)
    assert unrestricted.full_disk_write is True
    assert seccomp_mode_for_policy(unrestricted) == (None, False)

    # Offline -> restricted; managed -> proxy_routed.
    offline = _restricted_policy((tmp_path,), allow_network=False)
    assert seccomp_mode_for_policy(offline) == ("restricted", False)
    managed = _restricted_policy(
        (tmp_path,),
        allow_network=True,
        enforce_managed_network=True,
        managed_network={"dangerouslyAllowAllUnixSockets": True},
    )
    assert seccomp_mode_for_policy(managed) == ("proxy_routed", True)

    deny_eperm = _SECCOMP_RET_ERRNO | _EPERM
    for arch_name, audit_arch, syscalls in (
        ("x86_64", _AUDIT_ARCH_X86_64, _SYSCALLS_X86_64),
        ("aarch64", _AUDIT_ARCH_AARCH64, _SYSCALLS_AARCH64),
    ):
        wrong_arch = _AUDIT_ARCH_AARCH64 if audit_arch == _AUDIT_ARCH_X86_64 else _AUDIT_ARCH_X86_64

        vm_bpf = build_linux_seccomp_bpf("vm_socket_restricted", arch=arch_name)
        assert vm_bpf is not None
        assert _eval_bpf(vm_bpf, wrong_arch, syscalls["socket"], _AF_INET) == _SECCOMP_RET_KILL_PROCESS
        assert _eval_bpf(vm_bpf, audit_arch, syscalls["socket"], _AF_VSOCK) == deny_eperm
        assert _eval_bpf(vm_bpf, audit_arch, syscalls["socketpair"], _AF_VSOCK) == deny_eperm
        assert _eval_bpf(vm_bpf, audit_arch, syscalls["socket"], _AF_INET) == _SECCOMP_RET_ALLOW
        assert _eval_bpf(vm_bpf, audit_arch, syscalls["socket"], _AF_UNIX) == _SECCOMP_RET_ALLOW
        assert _eval_bpf(vm_bpf, audit_arch, syscalls["io_uring_setup"]) == deny_eperm
        assert _eval_bpf(vm_bpf, audit_arch, syscalls["ptrace"]) == _SECCOMP_RET_ALLOW

        res_bpf = build_linux_seccomp_bpf("restricted", arch=arch_name)
        assert res_bpf is not None
        assert _eval_bpf(res_bpf, audit_arch, syscalls["socket"], _AF_UNIX) == _SECCOMP_RET_ALLOW
        assert _eval_bpf(res_bpf, audit_arch, syscalls["socket"], _AF_INET) == deny_eperm
        assert _eval_bpf(res_bpf, audit_arch, syscalls["socketpair"], _AF_UNIX) == _SECCOMP_RET_ALLOW
        assert _eval_bpf(res_bpf, audit_arch, syscalls["connect"]) == deny_eperm
        assert _eval_bpf(res_bpf, audit_arch, syscalls["ptrace"]) == deny_eperm
        assert _eval_bpf(res_bpf, audit_arch, syscalls["io_uring_enter"]) == deny_eperm

        proxy_no_unix = build_linux_seccomp_bpf("proxy_routed", allow_all_unix_sockets=False, arch=arch_name)
        assert proxy_no_unix is not None
        assert _eval_bpf(proxy_no_unix, audit_arch, syscalls["socket"], _AF_INET) == _SECCOMP_RET_ALLOW
        assert _eval_bpf(proxy_no_unix, audit_arch, syscalls["socket"], _AF_INET6) == _SECCOMP_RET_ALLOW
        assert _eval_bpf(proxy_no_unix, audit_arch, syscalls["socket"], _AF_UNIX) == deny_eperm
        assert _eval_bpf(proxy_no_unix, audit_arch, syscalls["socketpair"], _AF_UNIX) == _SECCOMP_RET_ALLOW

        proxy_with_unix = build_linux_seccomp_bpf("proxy_routed", allow_all_unix_sockets=True, arch=arch_name)
        assert proxy_with_unix is not None
        assert _eval_bpf(proxy_with_unix, audit_arch, syscalls["socket"], _AF_UNIX) == _SECCOMP_RET_ALLOW
        assert _eval_bpf(proxy_with_unix, audit_arch, syscalls["socket"], _AF_VSOCK) == deny_eperm


def test_windows_prepare_command_requires_restricting_sid_for_managed_network(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    runtime = windows_native.WindowsNativeRuntime(
        executable=tmp_path / "codex.exe",
        home=tmp_path / "home",
        offline_username="MCofflineO",
        online_username="MConlineN",
        owner_id="owner",
        user_sid="S-1-5-21-1",
        group="MiniCodeSandboxUsers-owner",
    )
    desktop = windows_native.PrivateDesktop("MiniCodeSandboxDesktop-test", 0, "MCofflineO")
    monkeypatch.setattr(windows_native.PrivateDesktop, "create", Mock(return_value=desktop))
    monkeypatch.setattr(windows_native, "STATE_ROOT", tmp_path / "state")

    missing_sid = replace(
        _restricted_policy((tmp_path,), enforce_managed_network=True, managed_network={}),
        network_proxy_restricting_sid=None,
    )
    with pytest.raises(ValueError, match="network_proxy_restricting_sid"):
        windows_native.prepare_command(
            "echo hi",
            cwd=tmp_path,
            resolved=missing_sid,
            env={},
            workspace_roots=(tmp_path,),
            deny_read_paths=(),
            deny_write_paths=(),
            runtime=runtime,
        )

    with_sid = replace(missing_sid, network_proxy_restricting_sid="S-1-5-99-1")
    args, _desktop, private_temp = windows_native.prepare_command(
        "echo hi",
        cwd=tmp_path,
        resolved=with_sid,
        env={},
        workspace_roots=(tmp_path,),
        deny_read_paths=(),
        deny_write_paths=(),
        runtime=runtime,
    )
    private_temp.rmdir()
    assert "--proxy-enforced" in args
    assert "--require-existing-sandbox" in args
    idx = args.index("--network-proxy-restricting-sid")
    assert args[idx + 1] == "S-1-5-99-1"
