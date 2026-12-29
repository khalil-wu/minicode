"""Focused parity tests for Batch 17 macOS Seatbelt fixes.

Covers:
1. Removal of DNS/TLS/opendirectory Mach services from unconditional
   ``MACOS_MACH_LOOKUP_DEFAULTS`` (kept solely in
   ``codex-rs/sandboxing/src/seatbelt_network_policy.sbpl:13-27``).
2. Verbatim ``sysctl-read`` allowlist replacing unrestricted
   ``(allow sysctl-read)``
   (``codex-rs/sandboxing/src/seatbelt_base_policy.sbpl:23-77``).
3. ``TIOCSTI`` ioctl deny for ``MacosSeatbeltProfile.PROCESS_WITH_INHERITED_TERMINAL``
   (``codex-rs/sandboxing/src/seatbelt.rs:1032-1037``).
4. Dual logical + resolved ``file-write*`` deny rules (and protected ancestors)
   for symlinked ``read_only_subpaths`` while continuing to reject symlinked
   writable roots (``codex-rs/sandboxing/src/seatbelt.rs:422-442,536-557,865-875``).
"""
from __future__ import annotations

import os
from pathlib import Path
import pty
import subprocess
import sys
import tempfile

import pytest

from backend.sandbox.policy import (
    AdditionalPermissionProfile,
    FileSystemAccessMode,
    FileSystemPath,
    FileSystemPermissions,
    FileSystemSandboxEntry,
    FileSystemSandboxPolicy,
    FileSystemSpecialPath,
    NetworkSandboxPolicy,
    PermissionProfile,
    SandboxPolicy,
)
from backend.sandbox.runner import (
    MACOS_SEATBELT_EXECUTABLE,
    MacosSeatbeltProfile,
    SandboxUnavailableError,
    _macos_seatbelt_available,
    _macos_tiocsti_ioctl_command,
    _seatbelt_profile,
)
from backend.sandbox.seatbelt_defaults import (
    MACOS_MACH_LOOKUP_DEFAULTS,
    MACOS_SEATBELT_NETWORK_POLICY,
    MACOS_SEATBELT_SYSCTL_READ_ALLOWLIST,
)

_NETWORK_ONLY_MACH_SERVICES = (
    "com.apple.SecurityServer",
    "com.apple.SystemConfiguration.DNSConfiguration",
    "com.apple.SystemConfiguration.configd",
    "com.apple.bsd.dirhelper",
    "com.apple.system.opendirectoryd.membership",
    "com.apple.trustd.agent",
)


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


def test_mach_lookup_defaults_exclude_network_services_and_keep_them_in_network_policy() -> None:
    for svc in _NETWORK_ONLY_MACH_SERVICES:
        assert f'(global-name "{svc}")' not in MACOS_MACH_LOOKUP_DEFAULTS
        assert f'(global-name "{svc}")' in MACOS_SEATBELT_NETWORK_POLICY


def test_sysctl_read_allowlist_matches_upstream_and_replaces_wildcard(tmp_path: Path) -> None:
    profile = _seatbelt_profile(_restricted_policy(tmp_path), daemon_socket_dirs=())
    assert "(allow sysctl-read)\n" not in profile
    assert MACOS_SEATBELT_SYSCTL_READ_ALLOWLIST in profile

    upstream_sbpl = Path(
        "/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/sandboxing/src/seatbelt_base_policy.sbpl"
    )
    if upstream_sbpl.is_file():
        lines = (
            upstream_sbpl.read_bytes()
            .decode("utf-8")
            .replace("\r\n", "\n")
            .split("\n")
        )
        # 1-indexed lines 23..77 inclusive.
        expected = "\n".join(lines[22:77]) + "\n"
        assert MACOS_SEATBELT_SYSCTL_READ_ALLOWLIST == expected


def test_tiocsti_deny_emitted_only_for_inherited_terminal_profile(tmp_path: Path) -> None:
    cmd = _macos_tiocsti_ioctl_command()
    assert cmd == 0x80017472  # macOS libc::TIOCSTI

    default_profile = _seatbelt_profile(_restricted_policy(tmp_path), daemon_socket_dirs=())
    assert f"(deny file-ioctl (ioctl-command {cmd}))" not in default_profile

    inherited_profile = _seatbelt_profile(
        _restricted_policy(tmp_path),
        daemon_socket_dirs=(),
        profile=MacosSeatbeltProfile.PROCESS_WITH_INHERITED_TERMINAL,
    )
    deny_line = f"(deny file-ioctl (ioctl-command {cmd}))"
    assert inherited_profile.rstrip().endswith(deny_line)


def test_symlinked_read_only_subpaths_emit_dual_denies_while_writable_root_symlink_rejected(
    tmp_path: Path,
) -> None:
    ws = tmp_path / "ws"
    sub = ws / "sub"
    real_ro = ws / "real_ro"
    real_ro.mkdir(parents=True)
    sub.mkdir(parents=True)
    link_ro = sub / "link_ro"
    link_ro.symlink_to(real_ro)

    policy = _restricted_policy(
        ws,
        extra_entries=(
            FileSystemSandboxEntry(FileSystemPath.path(link_ro), FileSystemAccessMode.READ),
        ),
    )
    from backend.sandbox.runner import _normalize_top_level_system_alias

    profile = _seatbelt_profile(policy, daemon_socket_dirs=())
    logical_ro = str(_normalize_top_level_system_alias(link_ro))
    resolved_ro = str(_normalize_top_level_system_alias(real_ro.resolve()))
    assert f'(deny file-write* (literal "{logical_ro}") (subpath "{logical_ro}"))' in profile
    assert f'(deny file-write* (literal "{resolved_ro}") (subpath "{resolved_ro}"))' in profile
    assert (
        f'(deny file-write-unlink (require-all (vnode-type DIRECTORY) (literal "{_normalize_top_level_system_alias(sub)}")))'
        in profile
    )

    ws_link = tmp_path / "ws_link"
    ws_link.symlink_to(ws)
    with pytest.raises(SandboxUnavailableError, match="nested symlink"):
        _seatbelt_profile(_restricted_policy(ws_link), daemon_socket_dirs=())


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
@pytest.mark.parametrize("allow_network", [False, True])
def test_seatbelt_real_sandbox_check_network_mach_services_and_sysctl(allow_network: bool) -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    with tempfile.TemporaryDirectory(prefix="b17-", dir=os.environ.get("TMPDIR") or None) as short_root:
        short_base = Path(short_root)
        policy = _restricted_policy(
            short_base, allow_network=allow_network, include_minimal=True
        ).with_additional_permissions(
            AdditionalPermissionProfile(
                file_system=FileSystemPermissions(entries=_python_read_entries())
            )
        )
        profile = _seatbelt_profile(policy, daemon_socket_dirs=())

        probe = (
            "import ctypes, os, sys\n"
            "lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)\n"
            "lib.sandbox_check.restype = ctypes.c_int\n"
            "lib.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]\n"
            "no_report = ctypes.c_int.in_dll(lib, 'SANDBOX_CHECK_NO_REPORT').value\n"
            "pid = os.getpid()\n"
            "def mach_allowed(svc):\n"
            "    rc = lib.sandbox_check(pid, b'mach-lookup', 2 | no_report, ctypes.c_char_p(svc))\n"
            "    assert rc >= 0, f'mach sandbox_check failed for {svc}: {rc}'\n"
            "    return rc == 0\n"
            # Under :minimal (include_minimal=True), upstream
            # seatbelt_read_only_platform_defaults.sbpl:118,128,130 grants
            # dirhelper, opendirectoryd.membership, and trustd.agent offline,
            # while the remaining 3 network services stay gated on network access.
            "minimal_offline = ('com.apple.bsd.dirhelper', 'com.apple.system.opendirectoryd.membership', 'com.apple.trustd.agent')\n"
            f"for svc in {_NETWORK_ONLY_MACH_SERVICES!r}:\n"
            "    got = mach_allowed(svc.encode('ascii'))\n"
            f"    expected = True if ({allow_network!r} or svc in minimal_offline) else False\n"
            "    assert got is expected, f'{svc} got={got} expected={expected}'\n"
            # sysctl-read: allowed entry succeeds, non-allowlisted entry fails with EPERM.
            "def sysctl_by_name(name):\n"
            "    size = ctypes.c_size_t(0)\n"
            "    ctypes.set_errno(0)\n"
            "    rc = lib.sysctlbyname(name, None, ctypes.byref(size), None, 0)\n"
            "    return rc, ctypes.get_errno()\n"
            "for allowed_name in (b'hw.ncpu', b'kern.osrelease', b'kern.sysv.semmns'):\n"
            "    rc, err = sysctl_by_name(allowed_name)\n"
            "    assert rc == 0, f'expected allowed sysctl {allowed_name!r}, rc={rc} errno={err}'\n"
            "rc_denied, err_denied = sysctl_by_name(b'kern.bootsessionuuid')\n"
            "assert rc_denied != 0 and err_denied == 1, f'expected EPERM on kern.bootsessionuuid, got rc={rc_denied} errno={err_denied}'\n"
            "print('MACH_AND_SYSCTL_OK')\n"
        )
        proc = subprocess.run(
            [MACOS_SEATBELT_EXECUTABLE, "-p", profile, sys.executable, "-I", "-c", probe],
            cwd=short_root,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if proc.returncode != 0 and "sandbox_apply: Operation not permitted" in proc.stderr:
            pytest.skip("nested Seatbelt unavailable")
        assert proc.returncode == 0, f"stdout={proc.stdout!r} stderr={proc.stderr!r}"
        assert "MACH_AND_SYSCTL_OK" in proc.stdout


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_seatbelt_real_tiocsti_denied_for_inherited_terminal() -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    master_fd, slave_fd = pty.openpty()
    try:
        slave_name = os.ttyname(slave_fd)
        with tempfile.TemporaryDirectory(prefix="b17t-", dir=os.environ.get("TMPDIR") or None) as short_root:
            short_base = Path(short_root)
            policy = _restricted_policy(short_base, include_minimal=True).with_additional_permissions(
                AdditionalPermissionProfile(
                    file_system=FileSystemPermissions(entries=_python_read_entries())
                )
            )
            profile = _seatbelt_profile(
                policy,
                daemon_socket_dirs=(),
                profile=MacosSeatbeltProfile.PROCESS_WITH_INHERITED_TERMINAL,
            )
            probe = (
                "import errno, fcntl, os, struct, sys, termios\n"
                f"fd = os.open({slave_name!r}, os.O_RDWR | os.O_NOCTTY)\n"
                "try:\n"
                "    winsz = fcntl.ioctl(fd, termios.TIOCGWINSZ, struct.pack('HHHH', 0, 0, 0, 0))\n"
                "    assert len(winsz) == 8\n"
                "    try:\n"
                "        fcntl.ioctl(fd, termios.TIOCSTI, b'x')\n"
                "    except OSError as exc:\n"
                "        assert exc.errno == errno.EPERM, f'expected EPERM, got {exc!r}'\n"
                "        print('TIOCSTI_DENIED')\n"
                "    else:\n"
                "        sys.exit('TIOCSTI_UNEXPECTEDLY_ALLOWED')\n"
                "finally:\n"
                "    os.close(fd)\n"
            )
            proc = subprocess.run(
                [MACOS_SEATBELT_EXECUTABLE, "-p", profile, sys.executable, "-I", "-c", probe],
                cwd=short_root,
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            if proc.returncode != 0 and "sandbox_apply: Operation not permitted" in proc.stderr:
                pytest.skip("nested Seatbelt unavailable")
            assert proc.returncode == 0, f"stdout={proc.stdout!r} stderr={proc.stderr!r}"
            assert "TIOCSTI_DENIED" in proc.stdout
    finally:
        os.close(master_fd)
        os.close(slave_fd)


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_seatbelt_real_symlinked_read_only_subpaths_block_writes_and_parent_rename() -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    with tempfile.TemporaryDirectory(prefix="b17s-", dir=os.environ.get("TMPDIR") or None) as short_root:
        ws = Path(short_root)
        real_ro = ws / "real_ro"
        real_ro.mkdir()
        (real_ro / "secret.txt").write_text("protected", encoding="utf-8")
        sub = ws / "sub"
        sub.mkdir()
        link_ro = sub / "link_ro"
        link_ro.symlink_to(real_ro)

        real_file = ws / "real_file.txt"
        real_file.write_text("protected-file", encoding="utf-8")
        link_file = sub / "link_file.txt"
        link_file.symlink_to(real_file)

        policy = _restricted_policy(
            ws,
            include_minimal=True,
            extra_entries=(
                FileSystemSandboxEntry(FileSystemPath.path(link_ro), FileSystemAccessMode.READ),
                FileSystemSandboxEntry(FileSystemPath.path(link_file), FileSystemAccessMode.READ),
            ),
        ).with_additional_permissions(
            AdditionalPermissionProfile(
                file_system=FileSystemPermissions(entries=_python_read_entries())
            )
        )
        profile = _seatbelt_profile(policy, daemon_socket_dirs=())
        probe = (
            "from pathlib import Path\n"
            f"ws = Path({str(ws)!r})\n"
            "(ws / 'allowed.txt').write_text('ok', encoding='utf-8')\n"
            "for target in [\n"
            "    ws / 'sub' / 'link_ro' / 'secret.txt',\n"
            "    ws / 'real_ro' / 'secret.txt',\n"
            "    ws / 'sub' / 'link_file.txt',\n"
            "    ws / 'real_file.txt',\n"
            "]:\n"
            "    try:\n"
            "        target.write_text('tampered', encoding='utf-8')\n"
            "    except PermissionError:\n"
            "        pass\n"
            "    else:\n"
            "        raise AssertionError(f'write unexpectedly allowed: {target}')\n"
            "try:\n"
            "    (ws / 'sub').rename(ws / 'sub_moved')\n"
            "except PermissionError:\n"
            "    pass\n"
            "else:\n"
            "    raise AssertionError('rename of protected symlink parent unexpectedly allowed')\n"
            "print('SYMLINK_RO_OK')\n"
        )
        proc = subprocess.run(
            [MACOS_SEATBELT_EXECUTABLE, "-p", profile, sys.executable, "-I", "-c", probe],
            cwd=short_root,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if proc.returncode != 0 and "sandbox_apply: Operation not permitted" in proc.stderr:
            pytest.skip("nested Seatbelt unavailable")
        assert proc.returncode == 0, f"stdout={proc.stdout!r} stderr={proc.stderr!r}"
        assert "SYMLINK_RO_OK" in proc.stdout
        assert (ws / "allowed.txt").read_text(encoding="utf-8") == "ok"
        assert (real_ro / "secret.txt").read_text(encoding="utf-8") == "protected"
        assert real_file.read_text(encoding="utf-8") == "protected-file"
