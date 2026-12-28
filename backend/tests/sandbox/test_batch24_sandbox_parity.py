"""Batch 24 W2 parity tests for Linux bwrap/seccomp/linux_native and Windows sandboxes.

Each test targets concrete gaps against upstream Codex sources:
- codex-rs/linux-sandbox/src/bwrap.rs:228-384, 479-484, 1071-1075
- codex-rs/linux-sandbox/src/seccomp.rs:107-128
- codex-rs/sandboxing/src/windows.rs:66-76, 106, 115-121, 146-151, 224, 249-254, 285-296, 344-350, 367-405
- codex-rs/protocol/src/permissions.rs:638
- codex-rs/protocol/src/models.rs:304-328
"""

from __future__ import annotations

import json
import shlex
import struct
import sys
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock

import pytest

from backend.sandbox import SandboxPolicy, SandboxRunner, linux_native, windows_native
from backend.sandbox.mount_targets import BubblewrapMountTargets
from backend.sandbox.policy import (
    FileSystemAccessMode,
    FileSystemPath,
    FileSystemSandboxEntry,
    FileSystemSandboxPolicy,
    FileSystemSpecialPath,
    NetworkSandboxPolicy,
    PermissionProfile,
    WritableRoot,
)
from backend.sandbox.runner import (
    SandboxCapability,
    SandboxUnavailableError,
    _bubblewrap_command,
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
    _OFF_ARCH,
    _OFF_ARG0_LO,
    _OFF_NR,
    _SECCOMP_RET_ALLOW,
    _SECCOMP_RET_ERRNO,
    _SECCOMP_RET_KILL_PROCESS,
    _SYSCALLS_AARCH64,
    _SYSCALLS_X86_64,
    build_linux_seccomp_bpf,
    seccomp_mode_for_policy,
)


def _eval_bpf(program: bytes, arch: int, syscall_nr: int, arg0: int = 0) -> int:
    """Minimal pure-Python classic BPF VM for seccomp_data evaluation."""
    insns = [
        struct.unpack_from("<HBBI", program, offset)
        for offset in range(0, len(program), 8)
    ]
    data = struct.pack("<IIQQQQQQ", syscall_nr, arch, 0, arg0, 0, 0, 0, 0)
    pc = 0
    acc = 0
    for _ in range(1024):
        code, jt, jf, k = insns[pc]
        if code == _BPF_LD_W_ABS:
            if k in (_OFF_NR, _OFF_ARCH, _OFF_ARG0_LO):
                acc = struct.unpack_from("<I", data, k)[0]
            else:
                raise AssertionError(f"unexpected BPF load offset {k}")
            pc += 1
        elif code == _BPF_JMP_JEQ_K:
            pc += 1 + (jt if acc == k else jf)
        elif code == _BPF_RET_K:
            return k
        else:
            raise AssertionError(f"unexpected BPF opcode {code:#x}")
    raise AssertionError("BPF program exceeded step budget")


def _restricted_policy(
    workspace_roots: tuple[Path, ...],
    *,
    allow_network: bool = False,
    enforce_managed_network: bool = False,
    managed_network: dict | None = None,
    root_read: bool = True,
    include_minimal: bool = True,
    extra_entries: tuple[FileSystemSandboxEntry, ...] = (),
):
    entries: list[FileSystemSandboxEntry] = []
    if root_read:
        entries.append(
            FileSystemSandboxEntry(
                path=FileSystemPath.special(FileSystemSpecialPath.ROOT),
                access=FileSystemAccessMode.READ,
            )
        )
    if include_minimal:
        entries.append(
            FileSystemSandboxEntry(
                path=FileSystemPath.special(FileSystemSpecialPath.MINIMAL),
                access=FileSystemAccessMode.READ,
            )
        )
    for root in workspace_roots:
        entries.append(
            FileSystemSandboxEntry(
                path=FileSystemPath.path(root),
                access=FileSystemAccessMode.WRITE,
            )
        )
    entries.extend(extra_entries)
    resolved = SandboxPolicy(
        workspace_root=workspace_roots[0],
        workspace_roots=workspace_roots,
        policy_cwd=workspace_roots[0],
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(entries),
            network=(
                NetworkSandboxPolicy.ENABLED
                if allow_network
                else NetworkSandboxPolicy.RESTRICTED
            ),
        ),
        enforce_managed_network=enforce_managed_network,
        managed_network=managed_network,
    ).resolve(cwd=workspace_roots[0])
    return replace(
        resolved,
        enforce_managed_network=enforce_managed_network,
        managed_network=managed_network,
    )


def _full_write_policy(
    workspace_root: Path,
    *,
    allow_network: bool = False,
    enforce_managed_network: bool = False,
    extra_entries: tuple[FileSystemSandboxEntry, ...] = (),
):
    entries = (
        FileSystemSandboxEntry(
            path=FileSystemPath.special(FileSystemSpecialPath.ROOT),
            access=FileSystemAccessMode.WRITE,
        ),
        *extra_entries,
    )
    resolved = SandboxPolicy(
        workspace_root=workspace_root,
        workspace_roots=(workspace_root,),
        policy_cwd=workspace_root,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(entries),
            network=(
                NetworkSandboxPolicy.ENABLED
                if allow_network
                else NetworkSandboxPolicy.RESTRICTED
            ),
        ),
        enforce_managed_network=enforce_managed_network,
    ).resolve(cwd=workspace_root)
    return replace(resolved, enforce_managed_network=enforce_managed_network)


def _fake_windows_runtime(tmp_path: Path) -> windows_native.WindowsNativeRuntime:
    return windows_native.WindowsNativeRuntime(
        executable=tmp_path / "codex.exe",
        home=tmp_path / "home",
        offline_username="MCofflineO",
        online_username="MConlineN",
        owner_id="owner",
        user_sid="S-1-5-21-1",
        group="MiniCodeSandboxUsers-owner",
    )


# ---------------------------------------------------------------------------
# 1. Linux bubblewrap flags (bwrap.rs)
# ---------------------------------------------------------------------------


def test_bwrap_omits_unshare_uts_and_hardcoded_home(tmp_path: Path) -> None:
    resolved = _restricted_policy((tmp_path,), allow_network=False)
    argv = shlex.split(_bubblewrap_command("echo ok", resolved, daemon_socket_dirs=()))
    assert "--unshare-uts" not in argv
    assert "--setenv" not in argv
    assert "--unshare-user" in argv
    assert "--unshare-pid" in argv
    assert "--unshare-ipc" in argv
    assert "--unshare-net" in argv
    assert ["--proc", "/proc"] in [argv[i : i + 2] for i in range(len(argv) - 1)]

    custom_home = tmp_path / "custom-home"
    argv_home = shlex.split(
        _bubblewrap_command("echo ok", resolved, daemon_socket_dirs=(), home_dir=custom_home)
    )
    idx = argv_home.index("--setenv")
    assert argv_home[idx : idx + 3] == ["--setenv", "HOME", str(custom_home)]


def test_bwrap_mount_proc_false_and_wsl_proc_mask_and_inherit_pid(tmp_path: Path) -> None:
    resolved = _restricted_policy(
        (tmp_path,),
        allow_network=False,
        root_read=False,
        include_minimal=True,
    )
    pairs = lambda argv: [argv[i : i + 2] for i in range(len(argv) - 1)]

    argv_no_proc = shlex.split(
        _bubblewrap_command(
            "true",
            resolved,
            daemon_socket_dirs=(),
            mount_proc=False,
            mask_wsl_interop=False,
            mask_wslg_distro=False,
        )
    )
    assert ["--proc", "/proc"] not in pairs(argv_no_proc)
    assert ["--tmpfs", "/proc"] not in pairs(argv_no_proc)

    argv_wsl_interop = shlex.split(
        _bubblewrap_command(
            "true",
            resolved,
            daemon_socket_dirs=(),
            mount_proc=False,
            mask_wsl_interop=True,
            mask_wslg_distro=False,
        )
    )
    assert ["--proc", "/proc"] not in pairs(argv_wsl_interop)
    assert ["--tmpfs", "/run/WSL"] in pairs(argv_wsl_interop)
    assert ["--tmpfs", "/proc"] in pairs(argv_wsl_interop)

    argv_wslg = shlex.split(
        _bubblewrap_command(
            "true",
            resolved,
            daemon_socket_dirs=(),
            mount_proc=False,
            mask_wsl_interop=False,
            mask_wslg_distro=True,
        )
    )
    assert ["--tmpfs", "/proc"] in pairs(argv_wslg)

    argv_inherit_pid = shlex.split(
        _bubblewrap_command(
            "true",
            resolved,
            daemon_socket_dirs=(),
            mount_proc=False,
            inherit_pid_namespace=True,
            mask_wsl_interop=False,
            mask_wslg_distro=False,
        )
    )
    assert "--unshare-pid" not in argv_inherit_pid
    if Path("/proc").exists():
        assert ["--ro-bind", "/proc", "/proc"] in [
            argv_inherit_pid[i : i + 3] for i in range(len(argv_inherit_pid) - 2)
        ]


def test_bwrap_emits_chdir_only_for_symlinked_command_cwd(tmp_path: Path) -> None:
    real_dir = tmp_path / "real-ws"
    real_dir.mkdir()
    link_dir = tmp_path / "link-ws"
    link_dir.symlink_to(real_dir)
    resolved = _restricted_policy((real_dir,), allow_network=False)

    argv_link = shlex.split(
        _bubblewrap_command("pwd", resolved, daemon_socket_dirs=(), command_cwd=link_dir)
    )
    idx = argv_link.index("--chdir")
    assert argv_link[idx + 1] == str(real_dir.resolve(strict=True))

    argv_real = shlex.split(
        _bubblewrap_command(
            "pwd",
            resolved,
            daemon_socket_dirs=(),
            command_cwd=real_dir.resolve(strict=True),
        )
    )
    assert "--chdir" not in argv_real


def test_bwrap_full_disk_write_isolated_net_uses_full_filesystem_flags(tmp_path: Path) -> None:
    full_offline = _full_write_policy(tmp_path, allow_network=False)
    assert full_offline.full_disk_write is True
    argv = shlex.split(
        _bubblewrap_command("true", full_offline, daemon_socket_dirs=(), seccomp_fd=17)
    )
    assert argv == [
        "bwrap",
        "--new-session",
        "--die-with-parent",
        "--bind", "/", "/",
        "--dev", "/dev",
        "--bind-try", "/dev/shm", "/dev/shm",
        "--unshare-user",
        "--unshare-ipc",
        "--unshare-pid",
        "--unshare-net",
        "--proc", "/proc",
        "--seccomp", "17",
        "--cap-drop", "ALL",
        "--", "sh", "-c", "true",
    ]
    assert "--ro-bind" not in argv
    assert "--unshare-uts" not in argv
    assert "--setenv" not in argv

    # Respect mount_proc=False and inherit_pid_namespace=True.
    argv_min = shlex.split(
        _bubblewrap_command(
            "true",
            full_offline,
            daemon_socket_dirs=(),
            mount_proc=False,
            inherit_pid_namespace=True,
        )
    )
    assert "--proc" not in argv_min
    assert "--unshare-pid" not in argv_min
    assert "--unshare-net" in argv_min

    # Unreadable globs prevent the full-filesystem fast path.
    full_with_glob = _full_write_policy(
        tmp_path,
        allow_network=False,
        extra_entries=(
            FileSystemSandboxEntry(
                path=FileSystemPath.glob(str(tmp_path / "**" / ".env")),
                access=FileSystemAccessMode.DENY,
            ),
        ),
    )
    assert full_with_glob.full_disk_write is False
    argv_glob = shlex.split(_bubblewrap_command("true", full_with_glob, daemon_socket_dirs=()))
    assert ["--ro-bind", "/", "/"] in [argv_glob[i : i + 3] for i in range(len(argv_glob) - 2)]


# ---------------------------------------------------------------------------
# 2. seccomp_bpf proxy_routing_active fallback & BPF VM (seccomp.rs)
# ---------------------------------------------------------------------------


def test_seccomp_falls_back_to_restricted_when_proxy_routing_inactive(tmp_path: Path) -> None:
    managed = _restricted_policy(
        (tmp_path,),
        allow_network=True,
        enforce_managed_network=True,
        managed_network={"dangerouslyAllowAllUnixSockets": True},
    )
    assert seccomp_mode_for_policy(managed, proxy_routing_active=True) == ("proxy_routed", True)
    assert seccomp_mode_for_policy(managed, proxy_routing_active=False) == ("restricted", True)

    offline_managed = _restricted_policy(
        (tmp_path,),
        allow_network=False,
        enforce_managed_network=True,
        managed_network={},
    )
    assert seccomp_mode_for_policy(offline_managed, proxy_routing_active=False) == ("restricted", False)
    assert seccomp_mode_for_policy(offline_managed, proxy_routing_active=True) == ("proxy_routed", False)

    # Pure-Python bwrap fallback must pass proxy_routing_active=False.
    policy = SandboxPolicy(
        workspace_root=tmp_path,
        workspace_roots=(tmp_path,),
        policy_cwd=tmp_path,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(
                (
                    FileSystemSandboxEntry(
                        path=FileSystemPath.special(FileSystemSpecialPath.ROOT),
                        access=FileSystemAccessMode.READ,
                    ),
                    FileSystemSandboxEntry(
                        path=FileSystemPath.path(tmp_path),
                        access=FileSystemAccessMode.WRITE,
                    ),
                )
            ),
            network=NetworkSandboxPolicy.ENABLED,
        ),
        enforce_managed_network=True,
        managed_network={},
    )
    runner = SandboxRunner(policy)
    captured_bpf: list[bytes] = []
    fake_targets = Mock(spec=BubblewrapMountTargets)
    fake_targets.masks = {}
    fake_targets.registry_root = tmp_path / "reg"
    fake_targets.seccomp_descriptor.side_effect = lambda b: (captured_bpf.append(b) or 42)
    cap = SandboxCapability(
        available=True,
        backend="bubblewrap",
        filesystem_isolated=True,
        network_isolated=True,
        deny_read_isolated=True,
        protected_paths_isolated=True,
    )
    try:
        from unittest.mock import patch

        with (
            patch("backend.sandbox.runner.sys.platform", "linux"),
            patch.object(runner, "_prepare_bubblewrap_mount_targets", side_effect=lambda _r: setattr(runner, "_bubblewrap_mount_targets", fake_targets) or None),
        ):
            wrapped = runner._wrap_command("true", cap, cwd=tmp_path)
        assert isinstance(wrapped, str)
        wrapped_argv = shlex.split(wrapped)
        seccomp_idx = wrapped_argv.index("--seccomp")
        assert wrapped_argv[seccomp_idx + 1] == "42"
        assert len(captured_bpf) == 1
        # Confirm installed filter is "restricted" (denies AF_INET & connect, allows AF_UNIX).
        deny_eperm = _SECCOMP_RET_ERRNO | _EPERM
        for arch_name, audit_arch, syscalls in (
            ("x86_64", _AUDIT_ARCH_X86_64, _SYSCALLS_X86_64),
            ("aarch64", _AUDIT_ARCH_AARCH64, _SYSCALLS_AARCH64),
        ):
            expected_bpf = build_linux_seccomp_bpf("restricted", arch=arch_name)
            assert expected_bpf is not None
            assert _eval_bpf(expected_bpf, audit_arch, syscalls["socket"], _AF_INET) == deny_eperm
            assert _eval_bpf(expected_bpf, audit_arch, syscalls["socket"], _AF_INET6) == deny_eperm
            assert _eval_bpf(expected_bpf, audit_arch, syscalls["socket"], _AF_UNIX) == _SECCOMP_RET_ALLOW
            assert _eval_bpf(expected_bpf, audit_arch, syscalls["connect"]) == deny_eperm
            assert _eval_bpf(expected_bpf, audit_arch, syscalls["socket"], _AF_VSOCK) == deny_eperm
            assert _eval_bpf(expected_bpf, audit_arch, syscalls["ptrace"]) == deny_eperm
            assert _eval_bpf(expected_bpf, audit_arch, syscalls["io_uring_setup"]) == deny_eperm
            wrong_arch = _AUDIT_ARCH_AARCH64 if audit_arch == _AUDIT_ARCH_X86_64 else _AUDIT_ARCH_X86_64
            assert _eval_bpf(expected_bpf, wrong_arch, syscalls["socket"], _AF_UNIX) == _SECCOMP_RET_KILL_PROCESS
        # Also verify the actual captured bytes match the host architecture if supported.
        import platform as _plat

        machine = _plat.machine().lower()
        if machine in {"x86_64", "amd64"}:
            audit_arch, syscalls = _AUDIT_ARCH_X86_64, _SYSCALLS_X86_64
        elif machine in {"aarch64", "arm64"}:
            audit_arch, syscalls = _AUDIT_ARCH_AARCH64, _SYSCALLS_AARCH64
        else:
            audit_arch = None
        if audit_arch is not None:
            assert _eval_bpf(captured_bpf[0], audit_arch, syscalls["socket"], _AF_INET) == deny_eperm
            assert _eval_bpf(captured_bpf[0], audit_arch, syscalls["connect"]) == deny_eperm
            assert _eval_bpf(captured_bpf[0], audit_arch, syscalls["socket"], _AF_UNIX) == _SECCOMP_RET_ALLOW
    finally:
        runner._bubblewrap_mount_targets = None


# ---------------------------------------------------------------------------
# 3. Windows elevated & restricted-token parity (windows.rs)
# ---------------------------------------------------------------------------


def test_windows_elevated_read_roots_override_and_platform_defaults(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ws = tmp_path / "ws"
    extra_ro = tmp_path / "ro"
    secret = tmp_path / "secret"
    for p in (ws, extra_ro, secret):
        p.mkdir()

    runtime = _fake_windows_runtime(tmp_path)
    desktop = windows_native.PrivateDesktop("MiniCodeSandboxDesktop-test", 0, "MCofflineO")
    monkeypatch.setattr(windows_native.PrivateDesktop, "create", Mock(return_value=desktop))
    monkeypatch.setattr(windows_native, "STATE_ROOT", tmp_path / "state")

    # Split read policy without :root -> emits --read-roots-json & --read-roots-include-platform-defaults.
    split_resolved = _restricted_policy(
        (ws,),
        root_read=False,
        include_minimal=True,
        extra_entries=(
            FileSystemSandboxEntry(FileSystemPath.path(extra_ro), FileSystemAccessMode.READ),
            FileSystemSandboxEntry(FileSystemPath.path(secret), FileSystemAccessMode.DENY),
        ),
    )
    read_roots, include_defaults = windows_native.resolve_windows_elevated_read_roots(
        split_resolved, ws
    )
    assert read_roots is not None
    assert str(extra_ro.resolve()) in read_roots
    assert str(ws.resolve()) in read_roots
    assert str(secret.resolve()) not in read_roots
    assert include_defaults is True

    args, _desk, private_temp = windows_native.prepare_command(
        "echo hi",
        cwd=ws,
        resolved=split_resolved,
        env={},
        workspace_roots=(ws,),
        deny_read_paths=(secret,),
        deny_write_paths=(),
        runtime=runtime,
    )
    assert "--read-roots-include-platform-defaults" in args
    rr_idx = args.index("--read-roots-json")
    assert json.loads(args[rr_idx + 1]) == read_roots
    scope_with_defaults = windows_native.command_launcher_env(args, private_temp)
    private_temp.rmdir()

    # Without include_platform_defaults -> omits flag, changes policy scope digest.
    no_defaults_resolved = _restricted_policy(
        (ws,),
        root_read=False,
        include_minimal=False,
        extra_entries=(
            FileSystemSandboxEntry(FileSystemPath.path(extra_ro), FileSystemAccessMode.READ),
        ),
    )
    args_no_def, _desk, private_temp_2 = windows_native.prepare_command(
        "echo hi",
        cwd=ws,
        resolved=no_defaults_resolved,
        env={},
        workspace_roots=(ws,),
        deny_read_paths=(),
        deny_write_paths=(),
        runtime=runtime,
    )
    assert "--read-roots-include-platform-defaults" not in args_no_def
    assert "--read-roots-json" in args_no_def
    scope_without_defaults = windows_native.command_launcher_env(args_no_def, private_temp_2)
    private_temp_2.rmdir()
    assert scope_with_defaults != scope_without_defaults

    # Root read + deny carveout still has root read access -> omits --read-roots-json.
    root_with_deny = _restricted_policy(
        (ws,),
        root_read=True,
        extra_entries=(
            FileSystemSandboxEntry(FileSystemPath.path(secret), FileSystemAccessMode.DENY),
        ),
    )
    assert windows_native.windows_policy_has_root_read_access(root_with_deny, ws) is True
    assert windows_native.resolve_windows_elevated_read_roots(root_with_deny, ws) == (None, False)
    args_root, _desk, private_temp_3 = windows_native.prepare_command(
        "echo hi",
        cwd=ws,
        resolved=root_with_deny,
        env={},
        workspace_roots=(ws,),
        deny_read_paths=(secret,),
        deny_write_paths=(),
        runtime=runtime,
    )
    private_temp_3.rmdir()
    assert "--read-roots-json" not in args_root
    assert "--read-roots-include-platform-defaults" not in args_root


def test_windows_remove_skip_missing_path_entries(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    skip_existing = ws / "skip-existing"
    skip_existing.write_text("keep", encoding="utf-8")
    shared_path = ws / "shared"
    shared_path.write_text("keep", encoding="utf-8")

    fs_policy = FileSystemSandboxPolicy.restricted(
        (
            FileSystemSandboxEntry(
                FileSystemPath.special(FileSystemSpecialPath.ROOT),
                FileSystemAccessMode.READ,
            ),
            FileSystemSandboxEntry(
                FileSystemPath.path(ws),
                FileSystemAccessMode.WRITE,
            ),
            FileSystemSandboxEntry(
                FileSystemPath.path(skip_existing),
                FileSystemAccessMode.READ,
                missing_path_behavior="skip",
            ),
            FileSystemSandboxEntry(
                FileSystemPath.path(shared_path),
                FileSystemAccessMode.READ,
                missing_path_behavior="skip",
            ),
            FileSystemSandboxEntry(
                FileSystemPath.path(shared_path),
                FileSystemAccessMode.READ,
            ),
        )
    )
    stripped_fs = fs_policy.remove_skip_missing_path_entries()
    assert all(e.missing_path_behavior != "skip" for e in stripped_fs.entries)
    assert any(
        e.path.kind == "path" and Path(e.path.value) == shared_path
        for e in stripped_fs.entries
    )

    resolved = SandboxPolicy(
        workspace_root=ws,
        workspace_roots=(ws,),
        policy_cwd=ws,
        permission_profile=PermissionProfile.managed(
            fs_policy, network=NetworkSandboxPolicy.RESTRICTED
        ),
    ).resolve(cwd=ws)

    runtime = _fake_windows_runtime(tmp_path)
    desktop = windows_native.PrivateDesktop("MiniCodeSandboxDesktop-test", 0, "MCofflineO")
    monkeypatch.setattr(windows_native.PrivateDesktop, "create", Mock(return_value=desktop))
    monkeypatch.setattr(windows_native, "STATE_ROOT", tmp_path / "state")

    args, _desk, private_temp = windows_native.prepare_command(
        "echo hi",
        cwd=ws,
        resolved=resolved,
        env={},
        workspace_roots=(ws,),
        deny_read_paths=(skip_existing,),
        deny_write_paths=(skip_existing, shared_path),
        runtime=runtime,
    )
    private_temp.rmdir()
    profile = json.loads(args[args.index("--permission-profile") + 1])
    entry_paths = {
        item["path"]["path"]
        for item in profile["file_system"]["entries"]
        if item["path"]["type"] == "path"
    }
    assert str(skip_existing.resolve()) not in entry_paths
    assert str(shared_path.resolve()) in entry_paths
    assert "--deny-read-paths-json" not in args
    dw_idx = args.index("--deny-write-paths-json")
    deny_write = json.loads(args[dw_idx + 1])
    assert str(skip_existing.resolve()) not in deny_write
    assert str(shared_path.resolve()) in deny_write


def test_windows_reopened_writable_descendant_rejected_in_both_modes(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ws = tmp_path / "ws"
    ro_parent = ws / "ro"
    reopened = ro_parent / "reopen"
    sibling = tmp_path / "other"
    for p in (ws, ro_parent, reopened, sibling):
        p.mkdir(parents=True)

    assert not windows_native.has_reopened_writable_descendant(
        [
            WritableRoot(root=ws, read_only_subpaths=(ro_parent,)),
            WritableRoot(root=sibling),
        ]
    )
    assert windows_native.has_reopened_writable_descendant(
        [
            WritableRoot(root=ws, read_only_subpaths=(ro_parent,)),
            WritableRoot(root=reopened),
        ]
    )

    reopened_resolved = _restricted_policy(
        (ws,),
        extra_entries=(
            FileSystemSandboxEntry(FileSystemPath.path(ro_parent), FileSystemAccessMode.READ),
            FileSystemSandboxEntry(FileSystemPath.path(reopened), FileSystemAccessMode.WRITE),
        ),
    )
    runtime = _fake_windows_runtime(tmp_path)
    monkeypatch.setattr(
        windows_native.PrivateDesktop,
        "create",
        Mock(side_effect=AssertionError("should reject before creating desktop")),
    )
    with pytest.raises(ValueError, match="reopen writable descendants"):
        windows_native.prepare_command(
            "echo hi",
            cwd=ws,
            resolved=reopened_resolved,
            env={},
            workspace_roots=(ws,),
            deny_read_paths=(),
            deny_write_paths=(),
            runtime=runtime,
        )

    policy = SandboxPolicy(
        workspace_root=ws,
        workspace_roots=(ws,),
        policy_cwd=ws,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(
                (
                    FileSystemSandboxEntry(
                        FileSystemPath.special(FileSystemSpecialPath.ROOT),
                        FileSystemAccessMode.READ,
                    ),
                    FileSystemSandboxEntry(FileSystemPath.path(ws), FileSystemAccessMode.WRITE),
                    FileSystemSandboxEntry(FileSystemPath.path(ro_parent), FileSystemAccessMode.READ),
                    FileSystemSandboxEntry(FileSystemPath.path(reopened), FileSystemAccessMode.WRITE),
                )
            ),
            network=NetworkSandboxPolicy.RESTRICTED,
        ),
    )
    runner = SandboxRunner(policy)
    cap_rt = SandboxCapability(
        available=True,
        backend="windows-restricted-token",
        filesystem_isolated=True,
        network_isolated=True,
        deny_read_isolated=False,
        protected_paths_isolated=False,
        windows_runtime=runtime,
    )
    with pytest.raises(SandboxUnavailableError, match="reopen writable descendants"):
        runner._wrap_command("echo hi", cap_rt, cwd=ws)


def test_windows_restricted_token_omits_platform_defaults_and_rejects_full_disk_write(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    runtime = _fake_windows_runtime(tmp_path)

    # Normal restricted-token request omits readRootsIncludePlatformDefaults.
    policy_ok = SandboxPolicy(
        workspace_root=tmp_path,
        workspace_roots=(tmp_path,),
        policy_cwd=tmp_path,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(
                (
                    FileSystemSandboxEntry(
                        FileSystemPath.special(FileSystemSpecialPath.ROOT),
                        FileSystemAccessMode.READ,
                    ),
                    FileSystemSandboxEntry(
                        FileSystemPath.special(FileSystemSpecialPath.MINIMAL),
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
        windows_sandbox_selection="restricted-token",
    )
    runner_ok = SandboxRunner(policy_ok)
    cap_rt = SandboxCapability(
        available=True,
        backend="windows-restricted-token",
        filesystem_isolated=True,
        network_isolated=True,
        deny_read_isolated=False,
        protected_paths_isolated=False,
        windows_runtime=runtime,
    )
    wrapped = runner_ok._wrap_command("echo ok", cap_rt, cwd=tmp_path)
    assert isinstance(wrapped, list)
    payload = json.loads(wrapped[2])
    assert "readRootsIncludePlatformDefaults" not in payload

    # full_disk_write rejected by restricted-token in both capability() and _wrap_command.
    policy_full_write = SandboxPolicy(
        workspace_root=tmp_path,
        workspace_roots=(tmp_path,),
        policy_cwd=tmp_path,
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
        windows_sandbox_selection="restricted-token",
    )
    runner_fw = SandboxRunner(policy_full_write)
    with pytest.raises(SandboxUnavailableError, match="full_disk_write"):
        runner_fw._wrap_command("echo no", cap_rt, cwd=tmp_path)

    monkeypatch.setattr("backend.sandbox.runner.sys.platform", "win32")
    monkeypatch.setattr(windows_native, "discover_restricted_runtime", lambda: (runtime, ""))
    detected = runner_fw.capability(cwd=tmp_path)
    assert detected.available is False
    assert detected.backend == "windows-restricted-token"
    assert "full_disk_write" in detected.reason

    # Non-managed DISABLED/EXTERNAL profiles rejected by restricted-token.
    for non_managed in (PermissionProfile.disabled(), PermissionProfile.external()):
        assert (
            windows_native.permission_profile_supports_windows_restricted_token_sandbox(
                SandboxPolicy(
                    workspace_root=tmp_path,
                    workspace_roots=(tmp_path,),
                    policy_cwd=tmp_path,
                    permission_profile=non_managed,
                    windows_sandbox_selection="restricted-token",
                ).resolve(cwd=tmp_path)
            )
            is False
        )

    # Elevated capability() accepts split read (no :root read baseline) when runtime exists.
    monkeypatch.setattr(windows_native, "discover_runtime", lambda: (runtime, ""))
    policy_split = SandboxPolicy(
        workspace_root=tmp_path,
        workspace_roots=(tmp_path,),
        policy_cwd=tmp_path,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(
                (
                    FileSystemSandboxEntry(
                        FileSystemPath.special(FileSystemSpecialPath.MINIMAL),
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
        windows_sandbox_selection="elevated",
    )
    detected_elevated = SandboxRunner(policy_split).capability(cwd=tmp_path)
    assert detected_elevated.available is True
    assert detected_elevated.backend == "windows-elevated-wfp"


# ---------------------------------------------------------------------------
# 4. linux_native.permission_profile unrestricted vs restricted audit
# ---------------------------------------------------------------------------


def test_linux_native_permission_profile_unrestricted_vs_restricted(tmp_path: Path) -> None:
    unrestricted = SandboxPolicy(
        workspace_root=tmp_path,
        workspace_roots=(tmp_path,),
        policy_cwd=tmp_path,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.unrestricted(),
            network=NetworkSandboxPolicy.ENABLED,
        ),
    ).resolve(cwd=tmp_path)
    assert linux_native.permission_profile(unrestricted)["file_system"] == {"type": "unrestricted"}

    bypass = SandboxPolicy.bypass().resolve(cwd=tmp_path)
    assert linux_native.permission_profile(bypass)["file_system"] == {"type": "unrestricted"}

    explicit_root_write = _full_write_policy(tmp_path, allow_network=True)
    assert linux_native.permission_profile(explicit_root_write)["file_system"] == {
        "type": "restricted",
        "entries": [{"path": {"type": "special", "value": {"kind": "root"}}, "access": "write"}],
    }

    narrowed = _full_write_policy(
        tmp_path,
        allow_network=True,
        extra_entries=(
            FileSystemSandboxEntry(FileSystemPath.path(tmp_path / "ro"), FileSystemAccessMode.READ),
        ),
    )
    assert linux_native.permission_profile(narrowed)["file_system"]["type"] == "restricted"
