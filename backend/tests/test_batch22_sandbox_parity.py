"""Focused unit and real Seatbelt parity tests for Batch 22 W2.

Covers:
1. Exact upstream Mach-lookup parity across ``seatbelt_base_policy.sbpl``,
   ``seatbelt_read_only_platform_defaults.sbpl``,
   ``seatbelt_network_policy.sbpl``, and ``seatbelt_preferences_policy.sbpl``:
   - ``MACOS_MACH_LOOKUP_DEFAULTS`` contains only the 2 base services
     (``PowerManagement.control``, ``system.opendirectoryd.libinfo``).
   - ``MACOS_READ_ONLY_PLATFORM_DEFAULTS`` contains the 19 non-base services
     from ``seatbelt_read_only_platform_defaults.sbpl:115-131,145-146``
     (including offline ``:minimal`` services ``com.apple.bsd.dirhelper``,
     ``com.apple.system.opendirectoryd.membership``, ``com.apple.trustd.agent``).
   - The 8 non-upstream services removed from ``MACOS_MACH_LOOKUP_DEFAULTS``
     stay absent from all defaults constants.
   - Real ``sandbox_check`` confirms the 19 ``ro`` services are allowed when
     ``include_minimal=True`` and denied when ``include_minimal=False``.
2. Full-network emission (``seatbelt.rs:349-358``): emits
   ``(allow network-outbound)`` + ``(allow network-inbound)`` (+ optional
   ``unix_socket_policy``) instead of ``(allow network*)``, keeping wildcard
   ``system-socket`` denied under real ``sandbox-exec`` while TCP/UDP and
   Unix-socket IPC succeed.
3. Managed network: removes ``(allow network-inbound (local unix-socket ...))``
   while real Unix-socket bind/listen/accept/connect succeeds, and omits
   ``MACOS_SEATBELT_NETWORK_POLICY`` when no ports, local binding, or Unix
   sockets are configured (fail closed).
4. ``root_write_baseline`` emits ``(allow file-write* (regex #"^/"))`` instead
   of ``(allow file-write*)`` (``seatbelt.rs:895-898``), verified with real
   file writes and ``sandbox_check``.
5. ``policy.py:1186-1202`` attaches workspace metadata protections when
   ``ROOT:WRITE`` is active with narrowing rules and no explicit
   ``workspace_root:WRITE`` entry (while respecting explicit metadata subpath
   reopens and skipping non-writable workspace roots or ``full_disk_write``).
"""
from __future__ import annotations

from dataclasses import replace
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

import pytest

from backend.sandbox.policy import (
    DEFAULT_PROTECTED_METADATA_NAMES,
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
from backend.sandbox.seatbelt_defaults import (
    MACOS_MACH_LOOKUP_DEFAULTS,
    MACOS_READ_ONLY_PLATFORM_DEFAULTS,
    MACOS_SEATBELT_NETWORK_POLICY,
    MACOS_SEATBELT_PREFERENCES_POLICY,
)

_UPSTREAM_SANDBOXING_DIR = Path(
    "/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/sandboxing/src"
)

_OFFLINE_MINIMAL_MACH_SERVICES = (
    "com.apple.bsd.dirhelper",
    "com.apple.system.opendirectoryd.membership",
    "com.apple.trustd.agent",
)

_NON_UPSTREAM_MACH_SERVICES = (
    "com.apple.CoreServices.coreservicesd",
    "com.apple.DiskArbitration.diskarbitrationd",
    "com.apple.FSEvents",
    "com.apple.audio.systemsoundserver",
    "com.apple.coreservices.launchservicesd",
    "com.apple.distributed_notifications@Uv3",
    "com.apple.lsd.mapdb",
    "com.apple.securityd.xpc",
)

_BASE_MACH_SERVICES = (
    "com.apple.PowerManagement.control",
    "com.apple.system.opendirectoryd.libinfo",
)

_RO_ONLY_MACH_SERVICES = (
    "com.apple.analyticsd",
    "com.apple.analyticsd.messagetracer",
    "com.apple.appsleep",
    "com.apple.audio.AudioComponentRegistrar",
    "com.apple.audio.audiohald",
    "com.apple.bsd.dirhelper",
    "com.apple.diagnosticd",
    "com.apple.dt.automationmode.reader",
    "com.apple.espd",
    "com.apple.logd",
    "com.apple.logd.events",
    "com.apple.secinitd",
    "com.apple.system.DirectoryService.libinfo_v1",
    "com.apple.system.logger",
    "com.apple.system.notification_center",
    "com.apple.system.opendirectoryd.membership",
    "com.apple.trustd",
    "com.apple.trustd.agent",
    "com.apple.xpc.activity.unmanaged",
)

_MACH_PAT = r'\((?:global|local)-name\s+"([^"]+)"\)'


def _python_read_entries() -> tuple[FileSystemSandboxEntry, ...]:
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
    return tuple(
        FileSystemSandboxEntry(FileSystemPath.path(root), FileSystemAccessMode.READ)
        for root in roots
    )


def _restricted_policy(
    workspace: Path,
    *,
    allow_network: bool = False,
    include_minimal: bool = False,
    extra_entries: tuple[FileSystemSandboxEntry, ...] = (),
) -> SandboxPolicy:
    entries = [
        FileSystemSandboxEntry(FileSystemPath.path(workspace), FileSystemAccessMode.WRITE),
        *extra_entries,
    ]
    if include_minimal:
        entries.insert(
            0,
            FileSystemSandboxEntry(
                FileSystemPath.special(FileSystemSpecialPath.MINIMAL),
                FileSystemAccessMode.READ,
            ),
        )
    return SandboxPolicy(
        workspace_root=workspace,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(tuple(entries)),
            network=(
                NetworkSandboxPolicy.ENABLED
                if allow_network
                else NetworkSandboxPolicy.RESTRICTED
            ),
        ),
    )


def _run_seatbelt_python(profile: str, code: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [MACOS_SEATBELT_EXECUTABLE, "-p", profile, "--", sys.executable, "-I", "-c", code],
        capture_output=True,
        text=True,
        check=False,
        timeout=20,
    )


# ---------------------------------------------------------------------------
# 1. Exact upstream Mach-lookup split & gating behind include_platform_defaults
# ---------------------------------------------------------------------------


def test_mach_lookup_constants_match_base_and_ro_platform_defaults() -> None:
    base_svcs = set(re.findall(_MACH_PAT, MACOS_MACH_LOOKUP_DEFAULTS))
    ro_svcs = set(re.findall(_MACH_PAT, MACOS_READ_ONLY_PLATFORM_DEFAULTS))

    assert base_svcs == set(_BASE_MACH_SERVICES)
    assert ro_svcs == set(_RO_ONLY_MACH_SERVICES)
    assert base_svcs.isdisjoint(ro_svcs)
    for svc in _OFFLINE_MINIMAL_MACH_SERVICES:
        assert svc in ro_svcs
        assert svc not in base_svcs
    all_svcs = (
        base_svcs
        | ro_svcs
        | set(re.findall(_MACH_PAT, MACOS_SEATBELT_NETWORK_POLICY))
        | set(re.findall(_MACH_PAT, MACOS_SEATBELT_PREFERENCES_POLICY))
    )
    for extra in _NON_UPSTREAM_MACH_SERVICES:
        assert extra not in all_svcs

    if _UPSTREAM_SANDBOXING_DIR.is_dir():
        up_base = set(
            re.findall(
                _MACH_PAT,
                (_UPSTREAM_SANDBOXING_DIR / "seatbelt_base_policy.sbpl").read_text(encoding="utf-8"),
            )
        )
        up_ro = set(
            re.findall(
                _MACH_PAT,
                (_UPSTREAM_SANDBOXING_DIR / "seatbelt_read_only_platform_defaults.sbpl").read_text(
                    encoding="utf-8"
                ),
            )
        )
        assert base_svcs == up_base
        assert ro_svcs == (up_ro - up_base)
        assert (base_svcs | ro_svcs) == (up_base | up_ro)


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
@pytest.mark.parametrize("include_minimal", [False, True])
def test_real_seatbelt_gates_ro_mach_services_on_include_platform_defaults(
    tmp_path: Path, include_minimal: bool
) -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    if include_minimal:
        policy = _restricted_policy(
            tmp_path,
            include_minimal=True,
            extra_entries=_python_read_entries(),
        )
    else:
        # ROOT:READ keeps include_platform_defaults=False (no
        # MACOS_READ_ONLY_PLATFORM_DEFAULTS) while letting Python load cleanly.
        policy = SandboxPolicy(
            workspace_root=tmp_path,
            permission_profile=PermissionProfile.managed(
                FileSystemSandboxPolicy.restricted(
                    (
                        FileSystemSandboxEntry(
                            FileSystemPath.special(FileSystemSpecialPath.ROOT),
                            FileSystemAccessMode.READ,
                        ),
                        FileSystemSandboxEntry(
                            FileSystemPath.path(tmp_path),
                            FileSystemAccessMode.WRITE,
                        ),
                    )
                ),
                network=NetworkSandboxPolicy.RESTRICTED,
            ),
        )
        assert policy.resolve(cwd=tmp_path).include_platform_defaults is False
    sbpl = _seatbelt_profile(policy, daemon_socket_dirs=())
    probe = f"""
import ctypes, os
lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
lib.sandbox_check.restype = ctypes.c_int
lib.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
no_report = ctypes.c_int.in_dll(lib, 'SANDBOX_CHECK_NO_REPORT').value
pid = os.getpid()
def allowed(svc):
    rc = lib.sandbox_check(pid, b'mach-lookup', 2 | no_report, ctypes.c_char_p(svc.encode('ascii')))
    assert rc >= 0, f'sandbox_check failed for {{svc}}: {{rc}}'
    return rc == 0

for svc in {_BASE_MACH_SERVICES!r}:
    assert allowed(svc) is True, f'base service denied: {{svc}}'
for svc in {_RO_ONLY_MACH_SERVICES!r}:
    assert allowed(svc) is {include_minimal!r}, f'ro service {{svc}} expected {include_minimal}'
for svc in {_NON_UPSTREAM_MACH_SERVICES!r}:
    assert allowed(svc) is False, f'non-upstream service allowed: {{svc}}'
print('MACH_GATING_OK')
"""
    res = _run_seatbelt_python(sbpl, probe)
    if res.returncode != 0 and "sandbox_apply: Operation not permitted" in res.stderr:
        pytest.skip("nested Seatbelt unavailable")
    assert res.returncode == 0, f"{res.stdout}\n{res.stderr}"
    assert res.stdout.strip() == "MACH_GATING_OK"


# ---------------------------------------------------------------------------
# 2 & 3. Full-network outbound/inbound + managed network fail-closed/unix
# ---------------------------------------------------------------------------


def test_full_and_managed_network_emission(tmp_path: Path) -> None:
    sock_dir = tmp_path / "sock"
    sock_dir.mkdir()
    resolved_sock = str(sock_dir.resolve())

    # Full network without unix sockets: outbound + inbound, no network*.
    full_plain = _seatbelt_profile(
        _restricted_policy(tmp_path, allow_network=True), daemon_socket_dirs=()
    )
    assert "(allow network*)" not in full_plain
    assert "(allow network-outbound)" in full_plain
    assert "(allow network-inbound)" in full_plain
    assert MACOS_SEATBELT_NETWORK_POLICY in full_plain

    # Full network with unix socket allowlist: also emits unix_socket_policy.
    full_with_sock = _seatbelt_profile(
        replace(
            _restricted_policy(tmp_path, allow_network=True),
            managed_network={"allowUnixSockets": [str(sock_dir)]},
        ),
        daemon_socket_dirs=(),
    )
    assert "(allow network*)" not in full_with_sock
    assert "(allow network-outbound)" in full_with_sock
    assert "(allow network-inbound)" in full_with_sock
    assert "(allow system-socket (socket-domain AF_UNIX))" in full_with_sock
    assert f'(allow network-bind (local unix-socket (subpath "{resolved_sock}")))' in full_with_sock
    assert f'(allow network-outbound (remote unix-socket (subpath "{resolved_sock}")))' in full_with_sock
    assert "(allow network-inbound (local unix-socket" not in full_with_sock

    # Managed network with NO ports / local binding / unix sockets: fail closed
    # (skip MACOS_SEATBELT_NETWORK_POLICY and TrustEvaluationAgent).
    empty_managed = _seatbelt_profile(
        replace(
            _restricted_policy(tmp_path),
            enforce_managed_network=True,
            managed_network={},
        ),
        daemon_socket_dirs=(),
    )
    assert MACOS_SEATBELT_NETWORK_POLICY not in empty_managed
    assert "com.apple.TrustEvaluationAgent" not in empty_managed
    assert "(socket-domain AF_SYSTEM)" not in empty_managed
    assert "com.apple.SecurityServer" not in empty_managed

    # Managed network with unix socket only: NO network-inbound on unix socket.
    unix_managed = _seatbelt_profile(
        replace(
            _restricted_policy(tmp_path),
            enforce_managed_network=True,
            managed_network={"allowUnixSockets": [str(sock_dir)]},
        ),
        daemon_socket_dirs=(),
    )
    assert "(allow network-inbound (local unix-socket" not in unix_managed
    assert "(allow network-bind (local unix-socket" in unix_managed
    assert "(allow network-outbound (remote unix-socket" in unix_managed
    assert MACOS_SEATBELT_NETWORK_POLICY in unix_managed


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_real_seatbelt_full_network_and_managed_unix_and_empty_fail_closed(
    tmp_path: Path,
) -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    # Full network: TCP loopback bind+connect+accept works, wildcard system-socket denied.
    full_sbpl = _seatbelt_profile(
        _restricted_policy(
            tmp_path,
            allow_network=True,
            include_minimal=True,
            extra_entries=_python_read_entries(),
        ),
        daemon_socket_dirs=(),
    )
    full_probe = """
import ctypes, os, socket, threading
lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
lib.sandbox_check.restype = ctypes.c_int
lib.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
no_report = ctypes.c_int.in_dll(lib, 'SANDBOX_CHECK_NO_REPORT').value
pid = os.getpid()
assert lib.sandbox_check(pid, b'network-outbound', no_report) == 0
assert lib.sandbox_check(pid, b'network-inbound', no_report) == 0
assert lib.sandbox_check(pid, b'system-socket', no_report) == 1

srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.bind(('127.0.0.1', 0))
srv.listen(1)
port = srv.getsockname()[1]
got = []
t = threading.Thread(target=lambda: (c := srv.accept()[0], got.append(c.recv(8)), c.sendall(b'ok'), c.close()))
t.start()
cli = socket.create_connection(('127.0.0.1', port), timeout=5)
cli.sendall(b'hi')
assert cli.recv(8) == b'ok'
cli.close()
t.join(timeout=5)
srv.close()
assert got == [b'hi']
print('FULL_NET_OK')
"""
    res_full = _run_seatbelt_python(full_sbpl, full_probe)
    if res_full.returncode != 0 and "sandbox_apply: Operation not permitted" in res_full.stderr:
        pytest.skip("nested Seatbelt unavailable")
    assert res_full.returncode == 0, f"{res_full.stdout}\n{res_full.stderr}"
    assert res_full.stdout.strip() == "FULL_NET_OK"

    with tempfile.TemporaryDirectory(prefix="b22-", dir=os.environ.get("TMPDIR") or None) as short_dir:
        sock_dir = Path(short_dir)
        sock_path = sock_dir / "i.sock"

        # Managed unix-socket-only WITHOUT network-inbound: bind/listen/accept/connect works.
        unix_sbpl = _seatbelt_profile(
            replace(
                _restricted_policy(
                    sock_dir,
                    include_minimal=True,
                    extra_entries=_python_read_entries(),
                ),
                enforce_managed_network=True,
                managed_network={"allowUnixSockets": [str(sock_dir)]},
            ),
            daemon_socket_dirs=(),
        )
        unix_probe = f"""
import socket, threading
p = {str(sock_path)!r}
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(p)
srv.listen(1)
got = []
t = threading.Thread(target=lambda: (c := srv.accept()[0], got.append(c.recv(8)), c.sendall(b'pong'), c.close()))
t.start()
cli = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
cli.connect(p)
cli.sendall(b'ping')
assert cli.recv(8) == b'pong'
cli.close()
t.join(timeout=5)
srv.close()
assert got == [b'ping']
print('UNIX_NO_INBOUND_OK')
"""
        res_unix = _run_seatbelt_python(unix_sbpl, unix_probe)
        assert res_unix.returncode == 0, f"{res_unix.stdout}\n{res_unix.stderr}"
        assert res_unix.stdout.strip() == "UNIX_NO_INBOUND_OK"

    # Managed empty config: network helper Mach services and AF_SYSTEM stay denied.
    empty_sbpl = _seatbelt_profile(
        replace(
            _restricted_policy(
                tmp_path,
                include_minimal=True,
                extra_entries=_python_read_entries(),
            ),
            enforce_managed_network=True,
            managed_network={},
        ),
        daemon_socket_dirs=(),
    )
    empty_probe = """
import ctypes, os
lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
lib.sandbox_check.restype = ctypes.c_int
lib.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
no_report = ctypes.c_int.in_dll(lib, 'SANDBOX_CHECK_NO_REPORT').value
pid = os.getpid()
for svc in (
    b'com.apple.SecurityServer',
    b'com.apple.networkd',
    b'com.apple.ocspd',
    b'com.apple.SystemConfiguration.DNSConfiguration',
    b'com.apple.SystemConfiguration.configd',
    b'com.apple.TrustEvaluationAgent',
):
    assert lib.sandbox_check(pid, b'mach-lookup', 2 | no_report, ctypes.c_char_p(svc)) == 1, svc
assert lib.sandbox_check(pid, b'system-socket', no_report) == 1
print('EMPTY_MANAGED_FAIL_CLOSED_OK')
"""
    res_empty = _run_seatbelt_python(empty_sbpl, empty_probe)
    assert res_empty.returncode == 0, f"{res_empty.stdout}\n{res_empty.stderr}"
    assert res_empty.stdout.strip() == "EMPTY_MANAGED_FAIL_CLOSED_OK"


# ---------------------------------------------------------------------------
# 4. root_write_baseline emits (allow file-write* (regex #"^/"))
# ---------------------------------------------------------------------------


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_root_write_baseline_uses_regex_root_rule(tmp_path: Path) -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    policy = SandboxPolicy(
        workspace_root=tmp_path,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(
                (
                    FileSystemSandboxEntry(
                        FileSystemPath.special(FileSystemSpecialPath.ROOT),
                        FileSystemAccessMode.WRITE,
                    ),
                )
            ),
            network=NetworkSandboxPolicy.RESTRICTED,
        ),
    )
    sbpl = _seatbelt_profile(policy, daemon_socket_dirs=())
    assert r'(allow file-write* (regex #"^/"))' in sbpl
    assert "\n(allow file-write*)\n" not in sbpl

    target = tmp_path / "rw.txt"
    probe = f"""
import ctypes, os
from pathlib import Path
p = Path({str(target)!r})
p.write_text('OK', encoding='utf-8')
assert p.read_text(encoding='utf-8') == 'OK'
lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
lib.sandbox_check.restype = ctypes.c_int
lib.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
no_report = ctypes.c_int.in_dll(lib, 'SANDBOX_CHECK_NO_REPORT').value
pid = os.getpid()
# Regex-scoped rule denies unfiltered file-write* while allowing existing / paths.
assert lib.sandbox_check(pid, b'file-write*', no_report) == 1
assert lib.sandbox_check(pid, b'file-write-data', 1 | no_report, ctypes.c_char_p(str(p).encode())) == 0
p.unlink()
print('ROOT_WRITE_REGEX_OK')
"""
    res = _run_seatbelt_python(sbpl, probe)
    if res.returncode != 0 and "sandbox_apply: Operation not permitted" in res.stderr:
        pytest.skip("nested Seatbelt unavailable")
    assert res.returncode == 0, f"{res.stdout}\n{res.stderr}"
    assert res.stdout.strip() == "ROOT_WRITE_REGEX_OK"


# ---------------------------------------------------------------------------
# 5. policy.py ROOT:WRITE protects workspace_root metadata without explicit entry
# ---------------------------------------------------------------------------


def test_policy_root_write_without_explicit_ws_entry_protects_workspace_metadata(
    tmp_path: Path,
) -> None:
    ws = tmp_path / "ws"
    (ws / ".git").mkdir(parents=True)
    other_deny = tmp_path / "other_deny"
    other_deny.mkdir()

    # Case A: ROOT:WRITE + other_deny:DENY (no explicit ws:WRITE entry).
    policy = SandboxPolicy(
        workspace_root=ws,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(
                (
                    FileSystemSandboxEntry(
                        FileSystemPath.special(FileSystemSpecialPath.ROOT),
                        FileSystemAccessMode.WRITE,
                    ),
                    FileSystemSandboxEntry(
                        FileSystemPath.path(other_deny),
                        FileSystemAccessMode.DENY,
                    ),
                )
            ),
            network=NetworkSandboxPolicy.RESTRICTED,
        ),
    )
    resolved = policy.resolve(cwd=ws)
    assert resolved.root_write_baseline is True
    assert resolved.full_disk_write is False
    root_wr = resolved.writable_roots[0]
    assert root_wr.root == Path("/")
    for name in DEFAULT_PROTECTED_METADATA_NAMES:
        assert (ws / name) in root_wr.read_only_subpaths

    # Case B: full_disk_write=True (pure ROOT:WRITE) stays unrestricted.
    pure_root = SandboxPolicy(
        workspace_root=ws,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(
                (
                    FileSystemSandboxEntry(
                        FileSystemPath.special(FileSystemSpecialPath.ROOT),
                        FileSystemAccessMode.WRITE,
                    ),
                )
            ),
            network=NetworkSandboxPolicy.RESTRICTED,
        ),
    ).resolve(cwd=ws)
    assert pure_root.full_disk_write is True
    assert pure_root.writable_roots[0].read_only_subpaths == ()

    # Case C: explicit ws/.git:WRITE exempts .git while protecting .agents/.codex.
    exempt_git = SandboxPolicy(
        workspace_root=ws,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(
                (
                    FileSystemSandboxEntry(
                        FileSystemPath.special(FileSystemSpecialPath.ROOT),
                        FileSystemAccessMode.WRITE,
                    ),
                    FileSystemSandboxEntry(
                        FileSystemPath.path(other_deny),
                        FileSystemAccessMode.DENY,
                    ),
                    FileSystemSandboxEntry(
                        FileSystemPath.path(ws / ".git"),
                        FileSystemAccessMode.WRITE,
                    ),
                )
            ),
            network=NetworkSandboxPolicy.RESTRICTED,
        ),
    ).resolve(cwd=ws)
    ro_set = set(exempt_git.writable_roots[0].read_only_subpaths)
    assert (ws / ".git") not in ro_set
    assert (ws / ".agents") in ro_set
    assert (ws / ".codex") in ro_set

    # Case D: workspace inside DENY parent without explicit reopen stays skipped.
    denied_ws = other_deny / "ws_inside"
    inside_resolved = SandboxPolicy(
        workspace_root=denied_ws,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(
                (
                    FileSystemSandboxEntry(
                        FileSystemPath.special(FileSystemSpecialPath.ROOT),
                        FileSystemAccessMode.WRITE,
                    ),
                    FileSystemSandboxEntry(
                        FileSystemPath.path(other_deny),
                        FileSystemAccessMode.DENY,
                    ),
                )
            ),
            network=NetworkSandboxPolicy.RESTRICTED,
        ),
    ).resolve(cwd=denied_ws)
    assert all(
        (denied_ws / name) not in inside_resolved.writable_roots[0].read_only_subpaths
        for name in DEFAULT_PROTECTED_METADATA_NAMES
    )


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_real_seatbelt_root_write_no_explicit_ws_entry_protects_metadata(
    tmp_path: Path,
) -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    ws = tmp_path / "ws"
    (ws / ".git").mkdir(parents=True)
    (ws / ".git" / "config").write_text("[core]\n", encoding="utf-8")
    other_deny = tmp_path / "secret_dir"
    other_deny.mkdir()
    (other_deny / "secret.txt").write_text("S", encoding="utf-8")

    policy = SandboxPolicy(
        workspace_root=ws,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(
                (
                    FileSystemSandboxEntry(
                        FileSystemPath.special(FileSystemSpecialPath.ROOT),
                        FileSystemAccessMode.WRITE,
                    ),
                    FileSystemSandboxEntry(
                        FileSystemPath.path(other_deny),
                        FileSystemAccessMode.DENY,
                    ),
                )
            ),
            network=NetworkSandboxPolicy.RESTRICTED,
        ),
    )
    sbpl = _seatbelt_profile(policy, daemon_socket_dirs=())
    probe = f"""
import os
from pathlib import Path
ws = Path({str(ws)!r})
secret = Path({str(other_deny)!r})
(ws / 'ok.txt').write_text('OK', encoding='utf-8')
assert (ws / '.git' / 'config').read_text(encoding='utf-8') == '[core]\\n'
for fn in (
    lambda: os.stat(secret),
    lambda: (ws / '.git' / 'config').write_text('HACK', encoding='utf-8'),
    lambda: (ws / '.codex').mkdir(),
):
    try:
        fn()
        raise SystemExit('UNEXPECTED_ALLOW')
    except PermissionError:
        pass
print('ROOT_WRITE_WS_META_OK')
"""
    res = _run_seatbelt_python(sbpl, probe)
    if res.returncode != 0 and "sandbox_apply: Operation not permitted" in res.stderr:
        pytest.skip("nested Seatbelt unavailable")
    assert res.returncode == 0, f"{res.stdout}\n{res.stderr}"
    assert res.stdout.strip() == "ROOT_WRITE_WS_META_OK"
