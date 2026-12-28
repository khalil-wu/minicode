"""Focused unit and Seatbelt-enforcement tests for Batch 15 sandbox parity fixes.

Covers:
1. ``SandboxPolicy.with_additional_permissions`` vs
   ``codex-rs/sandboxing/src/policy_transforms.rs:568-642``:
   - ``MANAGED`` + ``UNRESTRICTED`` filesystem must stay ``UNRESTRICTED`` (never
     silently downgrade to ``RESTRICTED``).
   - ``EXTERNAL`` keeps ``file_system.kind == EXTERNAL`` while still applying
     grant-only ``network=ENABLED``.
   - ``MANAGED`` + ``RESTRICTED`` with empty ``additional.file_system.entries``
     preserves ``glob_scan_max_depth`` untouched.
   - Grant-only network merge never downgrades ``ENABLED`` to ``RESTRICTED``.
2. macOS Seatbelt managed-network unix-socket rules vs
   ``codex-rs/sandboxing/src/seatbelt.rs:212-224,278-302``:
   - Emits ``(allow system-socket (socket-domain AF_UNIX))`` when unix sockets
     are allowed (both ``dangerouslyAllowAllUnixSockets`` and ``allowUnixSockets``).
   - Ignores relative ``allowUnixSockets`` entries.
   - Canonicalizes symlinks and uses ``(subpath ...)`` so sockets beneath
     approved directories are permitted.
   - Verified with real ``/usr/bin/sandbox-exec`` when available on macOS.
"""
from __future__ import annotations

from dataclasses import replace
import os
from pathlib import Path
import socket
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
    FileSystemSandboxKind,
    FileSystemSandboxPolicy,
    NetworkPermissions,
    NetworkSandboxPolicy,
    PermissionProfile,
    SandboxEnforcement,
    SandboxPolicy,
)
from backend.sandbox.runner import MACOS_SEATBELT_EXECUTABLE, _macos_seatbelt_available, _seatbelt_profile


def test_with_additional_permissions_preserves_managed_unrestricted_filesystem(tmp_path: Path) -> None:
    base = SandboxPolicy(
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.unrestricted(),
            network=NetworkSandboxPolicy.RESTRICTED,
        ),
        workspace_root=tmp_path,
    )
    extra = AdditionalPermissionProfile(
        file_system=FileSystemPermissions(
            entries=(FileSystemSandboxEntry(FileSystemPath.path(tmp_path / "sub"), FileSystemAccessMode.WRITE),),
        ),
        network=NetworkPermissions(enabled=True),
    )
    effective = base.with_additional_permissions(extra)
    assert effective.permission_profile is not None
    assert effective.permission_profile.enforcement is SandboxEnforcement.MANAGED
    assert effective.permission_profile.file_system.kind is FileSystemSandboxKind.UNRESTRICTED
    assert effective.permission_profile.network is NetworkSandboxPolicy.ENABLED


def test_with_additional_permissions_external_keeps_fs_and_applies_grant_only_network(tmp_path: Path) -> None:
    base = SandboxPolicy(
        permission_profile=PermissionProfile.external(network=NetworkSandboxPolicy.RESTRICTED),
        workspace_root=tmp_path,
    )
    fs_only = base.with_additional_permissions(
        AdditionalPermissionProfile(
            file_system=FileSystemPermissions(
                entries=(FileSystemSandboxEntry(FileSystemPath.path(tmp_path / "extra"), FileSystemAccessMode.WRITE),),
            )
        )
    )
    assert fs_only is base
    assert fs_only.permission_profile is not None
    assert fs_only.permission_profile.enforcement is SandboxEnforcement.EXTERNAL
    assert fs_only.permission_profile.file_system.kind is FileSystemSandboxKind.EXTERNAL
    assert fs_only.permission_profile.network is NetworkSandboxPolicy.RESTRICTED

    net_granted = base.with_additional_permissions(
        AdditionalPermissionProfile(
            file_system=FileSystemPermissions(
                entries=(FileSystemSandboxEntry(FileSystemPath.path(tmp_path / "extra"), FileSystemAccessMode.WRITE),),
            ),
            network=NetworkPermissions(enabled=True),
        )
    )
    assert net_granted.permission_profile is not None
    assert net_granted.permission_profile.enforcement is SandboxEnforcement.EXTERNAL
    assert net_granted.permission_profile.file_system.kind is FileSystemSandboxKind.EXTERNAL
    assert net_granted.permission_profile.network is NetworkSandboxPolicy.ENABLED

    # Grant-only: enabled=False must never downgrade an already-enabled network.
    still_enabled = net_granted.with_additional_permissions(
        AdditionalPermissionProfile(network=NetworkPermissions(enabled=False))
    )
    assert still_enabled.permission_profile is not None
    assert still_enabled.permission_profile.network is NetworkSandboxPolicy.ENABLED


def test_with_additional_permissions_empty_fs_entries_keeps_glob_depth(tmp_path: Path) -> None:
    base = SandboxPolicy(
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(
                (FileSystemSandboxEntry(FileSystemPath.path(tmp_path), FileSystemAccessMode.WRITE),),
                glob_scan_max_depth=3,
            ),
            network=NetworkSandboxPolicy.RESTRICTED,
        ),
        workspace_root=tmp_path,
    )
    effective = base.with_additional_permissions(
        AdditionalPermissionProfile(
            file_system=FileSystemPermissions(entries=(), glob_scan_max_depth=9),
            network=NetworkPermissions(enabled=True),
        )
    )
    assert effective.permission_profile is not None
    assert effective.permission_profile.file_system.kind is FileSystemSandboxKind.RESTRICTED
    assert effective.permission_profile.file_system.glob_scan_max_depth == 3
    assert effective.permission_profile.network is NetworkSandboxPolicy.ENABLED


def test_with_additional_permissions_disabled_stays_unchanged(tmp_path: Path) -> None:
    base = SandboxPolicy.bypass()
    effective = base.with_additional_permissions(
        AdditionalPermissionProfile(
            file_system=FileSystemPermissions(
                entries=(FileSystemSandboxEntry(FileSystemPath.path(tmp_path), FileSystemAccessMode.WRITE),),
            ),
            network=NetworkPermissions(enabled=False),
        )
    )
    assert effective is base


def test_seatbelt_managed_network_unix_socket_rules(tmp_path: Path) -> None:
    real_dir = tmp_path / "real_sock_dir"
    real_dir.mkdir()
    link_dir = tmp_path / "link_sock_dir"
    link_dir.symlink_to(real_dir)

    allow_all_policy = replace(
        SandboxPolicy.workspace_default(tmp_path),
        enforce_managed_network=True,
        managed_network={"dangerouslyAllowAllUnixSockets": True},
    )
    allow_all_profile = _seatbelt_profile(allow_all_policy, daemon_socket_dirs=())
    assert "(allow system-socket (socket-domain AF_UNIX))" in allow_all_profile
    assert "(allow network-outbound (remote unix-socket))" in allow_all_profile
    assert "(allow network-bind (local unix-socket))" in allow_all_profile
    assert "(allow network-inbound (local unix-socket))" not in allow_all_profile

    allowlist_policy = replace(
        SandboxPolicy.workspace_default(tmp_path),
        enforce_managed_network=True,
        managed_network={
            "allowUnixSockets": [
                "relative/ignored.sock",
                str(link_dir),
                str(real_dir),
                "bad\x00path",
            ]
        },
    )
    allowlist_profile = _seatbelt_profile(allowlist_policy, daemon_socket_dirs=())
    resolved_dir = str(real_dir.resolve())
    assert "(allow system-socket (socket-domain AF_UNIX))" in allowlist_profile
    assert f'(allow network-outbound (remote unix-socket (subpath "{resolved_dir}")))' in allowlist_profile
    assert f'(allow network-bind (local unix-socket (subpath "{resolved_dir}")))' in allowlist_profile
    assert f'(allow network-inbound (local unix-socket (subpath "{resolved_dir}")))' not in allowlist_profile
    assert "relative/ignored.sock" not in allowlist_profile
    assert "path-literal" not in allowlist_profile
    # Upstream seatbelt.rs:283-302 emits network-bind + network-outbound (2 rules).
    assert allowlist_profile.count(f'(subpath "{resolved_dir}")') == 2

    only_relative_policy = replace(
        SandboxPolicy.workspace_default(tmp_path),
        enforce_managed_network=True,
        managed_network={"allowUnixSockets": ["relative/only.sock"]},
    )
    only_relative_profile = _seatbelt_profile(only_relative_policy, daemon_socket_dirs=())
    assert "(allow system-socket (socket-domain AF_UNIX))" not in only_relative_profile


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_seatbelt_real_unix_socket_connect_under_allowlist(tmp_path: Path) -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    with tempfile.TemporaryDirectory(prefix="sb-", dir=os.environ.get("TMPDIR") or None) as short_root:
        short_base = Path(short_root)
        sock_dir = short_base / "ok"
        sock_dir.mkdir()
        sock_path = sock_dir / "s.sock"
        denied_dir = short_base / "no"
        denied_dir.mkdir()
        denied_sock = denied_dir / "d.sock"

        server_ok = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server_denied = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            server_ok.bind(str(sock_path))
            server_ok.listen(1)
            server_denied.bind(str(denied_sock))
            server_denied.listen(1)

            py_roots = list(
                dict.fromkeys(
                    (
                        Path(sys.prefix),
                        Path(sys.prefix).resolve(),
                        Path(sys.base_prefix),
                        Path(sys.base_prefix).resolve(),
                        Path(sys.executable).parent.parent,
                        Path(sys.executable).resolve().parent.parent,
                    )
                )
            )
            policy = replace(
                SandboxPolicy.workspace_default(short_base),
                enforce_managed_network=True,
                managed_network={"allowUnixSockets": [str(sock_dir)]},
            ).with_additional_permissions(
                AdditionalPermissionProfile(
                    file_system=FileSystemPermissions(
                        entries=tuple(
                            FileSystemSandboxEntry(FileSystemPath.path(root), FileSystemAccessMode.READ)
                            for root in py_roots
                        )
                    )
                )
            )
            profile = _seatbelt_profile(policy, daemon_socket_dirs=())
            probe = (
                "import socket, sys\n"
                f"s1 = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s1.connect({str(sock_path)!r}); s1.close()\n"
                "try:\n"
                f"    s2 = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s2.connect({str(denied_sock)!r}); s2.close()\n"
                "except PermissionError:\n"
                "    print('OK_DENIED')\n"
                "else:\n"
                "    sys.exit('UNEXPECTED_ALLOW')\n"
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
            assert "OK_DENIED" in proc.stdout
        finally:
            server_ok.close()
            server_denied.close()
