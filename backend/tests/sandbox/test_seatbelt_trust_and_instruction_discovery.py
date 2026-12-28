"""Focused parity tests for Batch 16 Seatbelt and instruction discovery fixes.

Covers:
1. macOS Seatbelt preferences IPC gating
   (``codex-rs/sandboxing/src/seatbelt.rs:1011-1013``,
    ``codex-rs/sandboxing/src/seatbelt_preferences_policy.sbpl:1-8``).
2. macOS Seatbelt managed-network TLS trust service, safe AF_SYSTEM network
   policy, local binding ``*:*``, and explicit XPC service deny
   (``codex-rs/sandboxing/src/seatbelt.rs:21-22,314-334,1020``,
    ``codex-rs/sandboxing/src/seatbelt_network_policy.sbpl:1-31``).
3. ``instruction_discovery`` symlink deduplication and Rust ``str::trim``
   semantics (``codex-rs/core/src/agents_md.rs:171``).
"""
from __future__ import annotations

from dataclasses import replace
from pathlib import Path
import subprocess
import sys

import pytest

from backend.agent.instruction_discovery import (
    clear_guideline_cache,
    load_project_guideline_bundle,
)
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
    _macos_seatbelt_available,
    _seatbelt_profile,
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


def _restricted_read_policy(
    workspace: Path, *, allow_network: bool = False, include_minimal: bool = False
) -> SandboxPolicy:
    entries = [
        FileSystemSandboxEntry(
            FileSystemPath.path(workspace), FileSystemAccessMode.WRITE
        )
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


def _full_read_policy(workspace: Path) -> SandboxPolicy:
    return SandboxPolicy(
        workspace_root=workspace,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(
                (
                    FileSystemSandboxEntry(
                        FileSystemPath.special(FileSystemSpecialPath.ROOT),
                        FileSystemAccessMode.READ,
                    ),
                    FileSystemSandboxEntry(
                        FileSystemPath.path(workspace), FileSystemAccessMode.WRITE
                    ),
                )
            ),
            network=NetworkSandboxPolicy.RESTRICTED,
        ),
    )


def test_seatbelt_preferences_policy_gated_on_full_disk_read(tmp_path: Path) -> None:
    restricted_profile = _seatbelt_profile(
        _restricted_read_policy(tmp_path), daemon_socket_dirs=()
    )
    assert "com.apple.cfprefsd.agent" not in restricted_profile
    assert "com.apple.cfprefsd.daemon" not in restricted_profile
    assert "apple.cfprefs." not in restricted_profile
    assert "(allow user-preference-read)" not in restricted_profile
    assert '(deny mach-lookup (xpc-service-name-prefix ""))' in restricted_profile

    full_read_policy = _full_read_policy(tmp_path)
    full_read_profile = _seatbelt_profile(full_read_policy, daemon_socket_dirs=())
    assert '(ipc-posix-name-prefix "apple.cfprefs.")' in full_read_profile
    assert '(global-name "com.apple.cfprefsd.daemon")' in full_read_profile
    assert '(global-name "com.apple.cfprefsd.agent")' in full_read_profile
    assert '(local-name "com.apple.cfprefsd.agent")' in full_read_profile
    assert "(allow user-preference-read)" in full_read_profile
    assert '(deny mach-lookup (xpc-service-name-prefix ""))' in full_read_profile


def test_seatbelt_tls_trust_and_network_policy_follow_network_mode(tmp_path: Path) -> None:
    sock_dir = tmp_path / "sock"
    sock_dir.mkdir()

    # Network disabled: neither TrustEvaluationAgent nor AF_SYSTEM network policy.
    disabled = _seatbelt_profile(_restricted_read_policy(tmp_path), daemon_socket_dirs=())
    assert "com.apple.TrustEvaluationAgent" not in disabled
    assert "(socket-domain AF_SYSTEM)" not in disabled

    # Managed unix-socket-only: no TrustEvaluationAgent, yes network policy.
    unix_only = _seatbelt_profile(
        replace(
            _restricted_read_policy(tmp_path),
            enforce_managed_network=True,
            managed_network={"allowUnixSockets": [str(sock_dir)]},
        ),
        daemon_socket_dirs=(),
    )
    assert "com.apple.TrustEvaluationAgent" not in unix_only
    assert "(socket-domain AF_SYSTEM)" in unix_only
    assert '(global-name "com.apple.networkd")' in unix_only
    assert '(global-name "com.apple.ocspd")' in unix_only

    # Managed proxy port: yes TrustEvaluationAgent.
    proxy_profile = _seatbelt_profile(
        replace(
            _restricted_read_policy(tmp_path),
            enforce_managed_network=True,
            managed_network={"loopbackPorts": [31901]},
        ),
        daemon_socket_dirs=(),
    )
    assert '(global-name "com.apple.TrustEvaluationAgent")' in proxy_profile
    assert '(allow network-outbound (remote ip "localhost:31901"))' in proxy_profile
    assert "(socket-domain AF_SYSTEM)" in proxy_profile

    # Managed allowLocalBinding: binds "*:*" while keeping IP traffic on localhost.
    local_bind = _seatbelt_profile(
        replace(
            _restricted_read_policy(tmp_path),
            enforce_managed_network=True,
            managed_network={"allowLocalBinding": True},
        ),
        daemon_socket_dirs=(),
    )
    assert '(allow network-bind (local ip "*:*"))' in local_bind
    assert '(allow network-inbound (local ip "localhost:*"))' in local_bind
    assert '(allow network-outbound (remote ip "localhost:*"))' in local_bind
    assert '(global-name "com.apple.TrustEvaluationAgent")' in local_bind

    # Full network enabled: outbound/inbound (not network*), TrustEvaluationAgent, and network policy.
    full_net = _seatbelt_profile(
        _restricted_read_policy(tmp_path, allow_network=True), daemon_socket_dirs=()
    )
    assert "(allow network*)" not in full_net
    assert "(allow network-outbound)" in full_net
    assert "(allow network-inbound)" in full_net
    assert '(global-name "com.apple.TrustEvaluationAgent")' in full_net
    assert "(socket-domain AF_SYSTEM)" in full_net


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
@pytest.mark.parametrize(
    ("name", "full_read", "managed_network", "expect_trust", "expect_cfprefs"),
    [
        ("restricted-disabled", False, None, False, False),
        ("restricted-unix-only", False, "unix", False, False),
        ("restricted-proxy", False, {"loopbackPorts": [31901]}, True, False),
        ("full-read-disabled", True, None, False, True),
    ],
)
def test_seatbelt_real_sandbox_check_trust_and_cfprefs(
    tmp_path: Path,
    name: str,
    full_read: bool,
    managed_network: object,
    expect_trust: bool,
    expect_cfprefs: bool,
) -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    sock_dir = tmp_path / "sock"
    sock_dir.mkdir()
    if full_read:
        base = _full_read_policy(tmp_path)
    else:
        base = _restricted_read_policy(
            tmp_path, include_minimal=True
        ).with_additional_permissions(
            AdditionalPermissionProfile(
                file_system=FileSystemPermissions(entries=_python_read_entries())
            )
        )
    if managed_network == "unix":
        policy = replace(
            base,
            enforce_managed_network=True,
            managed_network={"allowUnixSockets": [str(sock_dir)]},
        )
    elif isinstance(managed_network, dict):
        policy = replace(
            base,
            enforce_managed_network=True,
            managed_network=managed_network,
        )
    else:
        policy = base

    profile = _seatbelt_profile(policy, daemon_socket_dirs=())
    probe = (
        "import ctypes, os, sys\n"
        "lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib')\n"
        "lib.sandbox_check.restype = ctypes.c_int\n"
        "lib.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]\n"
        "no_report = ctypes.c_int.in_dll(lib, 'SANDBOX_CHECK_NO_REPORT').value\n"
        "filter_global = 2\n"
        "pid = os.getpid()\n"
        "def allowed(svc):\n"
        "    rc = lib.sandbox_check(pid, b'mach-lookup', filter_global | no_report, ctypes.c_char_p(svc))\n"
        "    assert rc >= 0, f'sandbox_check failed: {rc}'\n"
        "    return rc == 0\n"
        "trust = allowed(b'com.apple.TrustEvaluationAgent')\n"
        "cfprefs = allowed(b'com.apple.cfprefsd.agent')\n"
        f"assert trust is {expect_trust!r}, f'trust={{trust}} expected={expect_trust}'\n"
        f"assert cfprefs is {expect_cfprefs!r}, f'cfprefs={{cfprefs}} expected={expect_cfprefs}'\n"
        "print('CHECK_OK')\n"
    )
    proc = subprocess.run(
        [MACOS_SEATBELT_EXECUTABLE, "-p", profile, sys.executable, "-I", "-c", probe],
        cwd=str(tmp_path),
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    if proc.returncode != 0 and "sandbox_apply: Operation not permitted" in proc.stderr:
        pytest.skip("nested Seatbelt unavailable")
    assert proc.returncode == 0, f"{name}: stdout={proc.stdout!r} stderr={proc.stderr!r}"
    assert "CHECK_OK" in proc.stdout


def test_instruction_discovery_deduplicates_symlink_workspace_and_specs(tmp_path: Path) -> None:
    clear_guideline_cache()
    try:
        real_ws = tmp_path / "real_ws"
        (real_ws / ".git").mkdir(parents=True)
        (real_ws / "AGENTS.md").write_text("UNIQUE_GUIDANCE", encoding="utf-8")
        link_ws = tmp_path / "link_ws"
        link_ws.symlink_to(real_ws)

        bundle = load_project_guideline_bundle(
            workspace_dir=link_ws,
            additional_directories=[real_ws],
            include_user_instructions=False,
        )
        project_blocks = [b for b in bundle.blocks if b.source_kind == "project_instruction"]
        assert len(project_blocks) == 1
        assert bundle.rendered_markdown.count("UNIQUE_GUIDANCE") == 1
    finally:
        clear_guideline_cache()


def test_instruction_discovery_uses_rust_trim_semantics(tmp_path: Path) -> None:
    clear_guideline_cache()
    try:
        ws_keep = tmp_path / "ws_keep"
        ws_keep.mkdir()
        (ws_keep / ".git").mkdir()
        (ws_keep / "AGENTS.md").write_text("\x1c", encoding="utf-8")

        bundle_keep = load_project_guideline_bundle(
            workspace_dir=ws_keep, include_user_instructions=False
        )
        assert len([b for b in bundle_keep.blocks if b.source_kind == "project_instruction"]) == 1

        ws_trim = tmp_path / "ws_trim"
        ws_trim.mkdir()
        (ws_trim / ".git").mkdir()
        (ws_trim / "AGENTS.md").write_text("\x85", encoding="utf-8")

        bundle_trim = load_project_guideline_bundle(
            workspace_dir=ws_trim, include_user_instructions=False
        )
        assert len([b for b in bundle_trim.blocks if b.source_kind == "project_instruction"]) == 0
    finally:
        clear_guideline_cache()
