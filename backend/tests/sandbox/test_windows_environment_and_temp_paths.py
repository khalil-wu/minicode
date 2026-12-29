"""Batch 25 W2 parity tests for Windows TEMP/TMP, Linux WSLg path validation, and Seatbelt gates.

Each test targets concrete parity gaps against upstream Codex sources:
- codex-rs/sandboxing/src/windows.rs:236-242
- codex-rs/windows-sandbox-rs/src/resolved_permissions.rs:179-209
- codex-rs/windows-sandbox-rs/src/process.rs:68-82
- codex-rs/linux-sandbox/src/wslg.rs:34-46
- codex-rs/linux-sandbox/src/bwrap.rs:235-250, 310-326
- codex-rs/sandboxing/src/seatbelt.rs:1011-1029
- codex-rs/protocol/src/permissions.rs:905-945
"""

from __future__ import annotations

import json
import os
import shlex
import socket
import subprocess
import sys
import tempfile
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock

import pytest

from backend.sandbox import SandboxPolicy, windows_native
from backend.sandbox.policy import (
    FileSystemAccessMode,
    FileSystemPath,
    FileSystemSandboxEntry,
    FileSystemSandboxPolicy,
    FileSystemSpecialPath,
    NetworkSandboxPolicy,
    PermissionProfile,
)
from backend.sandbox.runner import (
    SandboxUnavailableError,
    _bubblewrap_command,
    _macos_seatbelt_available,
    _seatbelt_profile,
    ensure_supported_wslg_path,
)


def _fake_windows_runtime(root: Path) -> windows_native.WindowsNativeRuntime:
    exe = root / "codex.exe"
    exe.write_bytes(b"")
    home = root / "win-home"
    home.mkdir(parents=True, exist_ok=True)
    return windows_native.WindowsNativeRuntime(
        executable=exe,
        home=home,
        offline_username="MCofflineO",
        online_username="MConlineN",
        owner_id="owner-b25",
        user_sid="S-1-5-21-1-2-3-1000",
        group="MiniCodeSandboxUsers-b25",
    )


def _workspace_write_resolved(ws: Path, *, extra_entries: tuple[FileSystemSandboxEntry, ...] = ()):
    fs = FileSystemSandboxPolicy.restricted(
        (
            FileSystemSandboxEntry(
                FileSystemPath.special(FileSystemSpecialPath.ROOT),
                FileSystemAccessMode.READ,
            ),
            FileSystemSandboxEntry(
                FileSystemPath.special(FileSystemSpecialPath.TMPDIR),
                FileSystemAccessMode.WRITE,
            ),
            FileSystemSandboxEntry(
                FileSystemPath.special(FileSystemSpecialPath.SLASH_TMP),
                FileSystemAccessMode.WRITE,
            ),
            FileSystemSandboxEntry(
                FileSystemPath.path(ws),
                FileSystemAccessMode.WRITE,
            ),
            *extra_entries,
        )
    )
    return SandboxPolicy(
        workspace_root=ws,
        workspace_roots=(ws,),
        policy_cwd=ws,
        permission_profile=PermissionProfile.managed(
            fs, network=NetworkSandboxPolicy.RESTRICTED
        ),
    ).resolve(cwd=ws)


# ---------------------------------------------------------------------------
# Task 1: Windows child-env TEMP/TMP resolution
# ---------------------------------------------------------------------------


def test_windows_ordered_env_entries_sorts_and_deduplicates_case_insensitively() -> None:
    env = {
        "temp": r"C:\lower-temp",
        "Temp": r"C:\mixed-temp",
        "TEMP": r"C:\UPPER-TEMP",
        "tmp": r"C:\lower-tmp",
        "TMP": r"C:\UPPER-TMP",
        "Alpha": "1",
        "alpha": "2",
    }
    ordered = windows_native.ordered_env_entries(env)
    assert ordered == [
        ("Alpha", "1"),
        ("TEMP", r"C:\UPPER-TEMP"),
        ("TMP", r"C:\UPPER-TMP"),
    ]


def test_windows_resolve_workload_temp_paths_expands_tmpdir_and_drops_slash_tmp(
    tmp_path: Path,
) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    host_temp = Path(tempfile.gettempdir()).resolve()
    resolved = _workspace_write_resolved(ws)

    # 1. Mocked Windows absolute TEMP/TMP (with competing lowercase spellings).
    updated = windows_native.resolve_workload_temp_paths(
        resolved,
        {
            "temp": r"C:\ignored-lower",
            "TEMP": r"C:\Workload\Temp",
            "TMP": r"D:\Workload\Tmp",
        },
        cwd=ws,
    )
    entry_pairs = [
        (e.path.kind, str(e.path.value), e.access) for e in updated.entries
    ]
    assert ("special", FileSystemSpecialPath.TMPDIR.value, FileSystemAccessMode.WRITE) not in [
        (k, getattr(e.path.value, "value", e.path.value), e.access)
        for e, k in ((e, e.path.kind) for e in updated.entries)
    ]
    assert all(
        not (e.path.kind == "special" and e.path.value is FileSystemSpecialPath.SLASH_TMP)
        for e in updated.entries
    )
    assert ("path", r"C:\Workload\Temp", FileSystemAccessMode.WRITE) in entry_pairs
    assert ("path", r"D:\Workload\Tmp", FileSystemAccessMode.WRITE) in entry_pairs
    assert ("path", r"C:\ignored-lower", FileSystemAccessMode.WRITE) not in entry_pairs
    writable_strs = {str(wr.root) for wr in updated.writable_roots}
    assert r"C:\Workload\Temp" in writable_strs
    assert r"D:\Workload\Tmp" in writable_strs
    assert str(host_temp) not in writable_strs
    assert "/tmp" not in writable_strs
    assert "/private/tmp" not in writable_strs

    # 2. Empty or relative TEMP/TMP never falls back to host TEMP/TMP.
    empty_resolved = windows_native.resolve_workload_temp_paths(
        resolved,
        {"TEMP": r"relative\temp", "TMP": ""},
        cwd=ws,
    )
    assert all(
        not (e.path.kind == "special" and e.path.value in {FileSystemSpecialPath.TMPDIR, FileSystemSpecialPath.SLASH_TMP})
        for e in empty_resolved.entries
    )
    assert {wr.root for wr in empty_resolved.writable_roots} == {ws.resolve()}


def test_windows_resolve_workload_temp_paths_preserves_access_skip_and_explicit_host_temp(
    tmp_path: Path,
) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    deny_dir = tmp_path / "deny-temp"
    deny_dir.mkdir()
    missing_skip = tmp_path / "missing-skip-temp"
    host_temp = Path(tempfile.gettempdir()).resolve()

    fs = FileSystemSandboxPolicy.restricted(
        (
            FileSystemSandboxEntry(
                FileSystemPath.special(FileSystemSpecialPath.ROOT),
                FileSystemAccessMode.WRITE,
            ),
            FileSystemSandboxEntry(
                FileSystemPath.special(FileSystemSpecialPath.TMPDIR),
                FileSystemAccessMode.DENY,
            ),
            FileSystemSandboxEntry(
                FileSystemPath.special(FileSystemSpecialPath.TMPDIR),
                FileSystemAccessMode.READ,
                missing_path_behavior="skip",
            ),
            FileSystemSandboxEntry(
                FileSystemPath.path(host_temp),
                FileSystemAccessMode.READ,
            ),
        )
    )
    resolved = SandboxPolicy(
        workspace_root=ws,
        workspace_roots=(ws,),
        policy_cwd=ws,
        permission_profile=PermissionProfile.managed(
            fs, network=NetworkSandboxPolicy.RESTRICTED
        ),
    ).resolve(cwd=ws)

    updated = windows_native.resolve_workload_temp_paths(
        resolved,
        {"TEMP": str(deny_dir), "TMP": str(missing_skip)},
        cwd=ws,
    )
    # Access & missing_path_behavior are preserved on expanded entries.
    assert any(
        e.path.kind == "path"
        and Path(e.path.value) == deny_dir
        and e.access is FileSystemAccessMode.DENY
        and e.missing_path_behavior != "skip"
        for e in updated.entries
    )
    assert any(
        e.path.kind == "path"
        and Path(e.path.value) == missing_skip
        and e.access is FileSystemAccessMode.READ
        and e.missing_path_behavior == "skip"
        for e in updated.entries
    )
    assert deny_dir.resolve() in updated.unreadable_roots
    assert missing_skip.resolve() not in updated.readable_roots
    assert not updated.full_disk_read
    assert not updated.full_disk_write
    # Explicit non-special entry for host temp is retained.
    assert host_temp in updated.readable_roots


def test_windows_prepare_command_normalizes_child_temp_and_keeps_scope_stable(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    runtime = _fake_windows_runtime(tmp_path)
    desktop = windows_native.PrivateDesktop("MiniCodeSandboxDesktop-test", 0, "MCofflineO")
    monkeypatch.setattr(windows_native.PrivateDesktop, "create", Mock(return_value=desktop))
    monkeypatch.setattr(windows_native, "STATE_ROOT", tmp_path / "state")

    resolved = _workspace_write_resolved(ws)
    host_temp = Path(tempfile.gettempdir()).resolve()

    args1, _d1, pt1 = windows_native.prepare_command(
        "echo 1",
        cwd=ws,
        resolved=resolved,
        env={"temp": r"C:\stale-lower", "tmp": r"C:\stale-tmp", "KEEP": "yes"},
        workspace_roots=(ws,),
        deny_read_paths=(),
        deny_write_paths=(),
        runtime=runtime,
    )
    scope1 = windows_native.command_launcher_env(args1, pt1)
    pt1.rmdir()

    args2, _d2, pt2 = windows_native.prepare_command(
        "echo 1",
        cwd=ws,
        resolved=resolved,
        env={"TEMP": r"C:\other-stale", "KEEP": "yes"},
        workspace_roots=(ws,),
        deny_read_paths=(),
        deny_write_paths=(),
        runtime=runtime,
    )
    scope2 = windows_native.command_launcher_env(args2, pt2)
    pt2.rmdir()

    child_env = json.loads(args1[args1.index("--env-json") + 1])
    assert child_env["TEMP"] == str(pt1)
    assert child_env["TMP"] == str(pt1)
    assert "temp" not in child_env
    assert "tmp" not in child_env
    assert child_env["KEEP"] == "yes"

    profile1 = json.loads(args1[args1.index("--permission-profile") + 1])
    fs_entries = profile1["file_system"]["entries"]
    assert all(
        item["path"]["type"] != "special"
        or item["path"]["value"]["kind"] not in {"tmpdir", "slash_tmp"}
        for item in fs_entries
    )
    entry_paths = {
        item["path"]["path"] for item in fs_entries if item["path"]["type"] == "path"
    }
    assert str(pt1.resolve()) in entry_paths
    assert str(host_temp) not in entry_paths

    write_roots = json.loads(args1[args1.index("--write-roots-json") + 1])
    assert write_roots == [str(ws.resolve()), str(pt1.resolve())]
    assert scope1 == scope2


# ---------------------------------------------------------------------------
# Task 2: Linux bwrap wslg::ensure_supported_path
# ---------------------------------------------------------------------------


def test_ensure_supported_wslg_path_matches_upstream(tmp_path: Path) -> None:
    alias = tmp_path / "mnt" / "wslg" / "distro"
    child = alias / "home" / "dev"
    child.mkdir(parents=True)
    sibling = tmp_path / "mnt" / "wslg" / "distro-other"
    sibling.mkdir(parents=True)
    link_to_child = tmp_path / "link-into-wslg"
    link_to_child.symlink_to(child)
    dangling_to_alias = tmp_path / "dangling-wslg"
    dangling_to_alias.symlink_to(alias / "missing")

    # Literal alias and descendant rejected with upstream message.
    for bad in (alias, child, link_to_child):
        with pytest.raises(SandboxUnavailableError) as exc_info:
            ensure_supported_wslg_path(bad, alias=alias)
        msg = str(exc_info.value)
        assert f"restricted sandboxes do not support paths under {alias}: {bad}" in msg
        assert "use the corresponding path under the primary filesystem root instead" in msg

    # Sibling prefix, ordinary paths, and dangling symlink (canonicalize fails) accepted.
    ensure_supported_wslg_path(sibling, alias=alias)
    ensure_supported_wslg_path(tmp_path / "ordinary", alias=alias)
    ensure_supported_wslg_path(dangling_to_alias, alias=alias)


def test_bwrap_rejects_wslg_grants_cwds_and_executables(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import backend.sandbox.runner as runner_mod

    ws = tmp_path / "ws"
    ws.mkdir()
    alias = tmp_path / "mnt" / "wslg" / "distro"
    alias_sub = alias / "proj"
    alias_sub.mkdir(parents=True)
    link_ws = tmp_path / "link-ws"
    link_ws.symlink_to(alias_sub)
    monkeypatch.setattr(runner_mod, "WSLG_DISTRO_ROOT", str(alias))

    def _managed_policy(extra_entries: tuple[FileSystemSandboxEntry, ...] = (), *, allow_net: bool = False):
        fs = FileSystemSandboxPolicy.restricted(
            (
                FileSystemSandboxEntry(
                    FileSystemPath.special(FileSystemSpecialPath.ROOT),
                    FileSystemAccessMode.READ,
                ),
                FileSystemSandboxEntry(
                    FileSystemPath.path(ws),
                    FileSystemAccessMode.WRITE,
                ),
                *extra_entries,
            )
        )
        return SandboxPolicy(
            workspace_root=ws,
            workspace_roots=(ws,),
            policy_cwd=ws,
            permission_profile=PermissionProfile.managed(
                fs,
                network=NetworkSandboxPolicy.ENABLED if allow_net else NetworkSandboxPolicy.RESTRICTED,
            ),
        ).resolve(cwd=ws)

    # 1. Explicit readable grant under WSLg rejected.
    with pytest.raises(SandboxUnavailableError, match="restricted sandboxes do not support paths under"):
        _bubblewrap_command(
            "echo ok",
            _managed_policy((FileSystemSandboxEntry(FileSystemPath.path(alias_sub), FileSystemAccessMode.READ),)),
            daemon_socket_dirs=(),
            mask_wslg_distro=True,
        )

    # 2. Symlink grant resolving under WSLg rejected.
    with pytest.raises(SandboxUnavailableError, match="restricted sandboxes do not support paths under"):
        _bubblewrap_command(
            "echo ok",
            _managed_policy((FileSystemSandboxEntry(FileSystemPath.path(link_ws), FileSystemAccessMode.WRITE),)),
            daemon_socket_dirs=(),
            mask_wslg_distro=True,
        )

    # 3. sandbox_policy_cwd and command_cwd under WSLg rejected.
    with pytest.raises(SandboxUnavailableError, match="restricted sandboxes do not support paths under"):
        _bubblewrap_command(
            "echo ok",
            _managed_policy(),
            daemon_socket_dirs=(),
            mask_wslg_distro=True,
            sandbox_policy_cwd=alias_sub,
        )
    with pytest.raises(SandboxUnavailableError, match="restricted sandboxes do not support paths under"):
        _bubblewrap_command(
            "echo ok",
            _managed_policy(),
            daemon_socket_dirs=(),
            mask_wslg_distro=True,
            command_cwd=link_ws,
        )

    # 4. Executable containing '/' (explicit or shell token) under WSLg rejected.
    with pytest.raises(SandboxUnavailableError, match="restricted sandboxes do not support paths under"):
        _bubblewrap_command(
            f"{alias_sub}/bin/tool arg",
            _managed_policy(),
            daemon_socket_dirs=(),
            mask_wslg_distro=True,
            command_cwd=ws,
        )
    with pytest.raises(SandboxUnavailableError, match="restricted sandboxes do not support paths under"):
        _bubblewrap_command(
            "ignored",
            _managed_policy(),
            daemon_socket_dirs=(),
            mask_wslg_distro=True,
            command_cwd=alias,
            executable="./proj/tool",
        )

    # 5. DENY entry under WSLg is allowed (upstream only validates readable roots).
    ok_cmd = _bubblewrap_command(
        "echo ok",
        _managed_policy((FileSystemSandboxEntry(FileSystemPath.path(alias_sub), FileSystemAccessMode.DENY),)),
        daemon_socket_dirs=(),
        mask_wslg_distro=True,
        command_cwd=ws,
    )
    argv = shlex.split(ok_cmd)
    assert "--tmpfs" in argv and str(alias) in argv

    # 6. mask_wslg_distro=False does not run WSLg rejection.
    bypass_cmd = _bubblewrap_command(
        f"{alias_sub}/bin/tool",
        _managed_policy(),
        daemon_socket_dirs=(),
        mask_wslg_distro=False,
        command_cwd=ws,
    )
    assert str(alias) not in shlex.split(bypass_cmd)

    # 7. full_disk_write + full_network preserves ready_path control handshake.
    ready = tmp_path / "ready"
    ready.write_text("", encoding="utf-8")
    full_fs = FileSystemSandboxPolicy.restricted(
        (FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.ROOT), FileSystemAccessMode.WRITE),)
    )
    full_net = SandboxPolicy(
        workspace_root=ws,
        workspace_roots=(ws,),
        policy_cwd=ws,
        permission_profile=PermissionProfile.managed(full_fs, network=NetworkSandboxPolicy.ENABLED),
    ).resolve(cwd=ws)
    full_argv = shlex.split(
        _bubblewrap_command("echo full", full_net, ready_path=ready, daemon_socket_dirs=(), mask_wslg_distro=False)
    )
    assert "/dev/minicode-control-ready" in full_argv
    assert "--unshare-net" not in full_argv


# ---------------------------------------------------------------------------
# Task 3: Seatbelt preferences/daemon/fcntl/ancestor parity + real sandbox-exec
# ---------------------------------------------------------------------------


def test_seatbelt_gates_prefs_daemon_fcntl_and_ancestors_on_full_disk_flags(
    tmp_path: Path,
) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    secret = ws / "secret"
    secret.mkdir()
    daemon_dir = tmp_path / "daemon-sock"
    daemon_dir.mkdir()

    # ROOT:READ + DENY secret -> root_read_baseline=True, full_disk_read=False.
    read_narrowed_fs = FileSystemSandboxPolicy.restricted(
        (
            FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.ROOT), FileSystemAccessMode.READ),
            FileSystemSandboxEntry(FileSystemPath.path(secret), FileSystemAccessMode.DENY),
        )
    )
    read_narrowed = SandboxPolicy(
        workspace_root=ws,
        workspace_roots=(ws,),
        policy_cwd=ws,
        permission_profile=PermissionProfile.managed(read_narrowed_fs, network=NetworkSandboxPolicy.RESTRICTED),
    ).resolve(cwd=ws)
    assert read_narrowed.root_read_baseline is True
    assert read_narrowed.full_disk_read is False
    read_sbpl = _seatbelt_profile(read_narrowed, daemon_socket_dirs=(daemon_dir,))
    assert "(allow user-preference-read)" not in read_sbpl
    assert "com.apple.cfprefsd.agent" not in read_sbpl
    assert "com.apple.cfprefsd.daemon" not in read_sbpl

    # ROOT:WRITE + DENY secret -> root_write_baseline=True, full_disk_write=False.
    write_narrowed_fs = FileSystemSandboxPolicy.restricted(
        (
            FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.ROOT), FileSystemAccessMode.WRITE),
            FileSystemSandboxEntry(FileSystemPath.path(secret), FileSystemAccessMode.DENY),
        )
    )
    write_narrowed = SandboxPolicy(
        workspace_root=ws,
        workspace_roots=(ws,),
        policy_cwd=ws,
        permission_profile=PermissionProfile.managed(write_narrowed_fs, network=NetworkSandboxPolicy.RESTRICTED),
    ).resolve(cwd=ws)
    assert write_narrowed.root_write_baseline is True
    assert write_narrowed.full_disk_write is False
    write_sbpl = _seatbelt_profile(write_narrowed, daemon_socket_dirs=(daemon_dir,))
    from backend.sandbox.runner import _normalize_top_level_system_alias

    daemon_dir_lit = _normalize_top_level_system_alias(daemon_dir)
    assert "(deny system-fcntl (fcntl-command 80 110))" in write_sbpl
    assert f'(literal "{daemon_dir_lit}")' in write_sbpl
    assert f'(subpath "{daemon_dir_lit}")' in write_sbpl
    assert "(allow user-preference-read)" not in write_sbpl

    # Even when writable_roots is empty under root_write_baseline=True, ancestors
    # of unreadable_roots still receive file-write-unlink protection.
    empty_wr = replace(write_narrowed, writable_roots=())
    empty_wr_sbpl = _seatbelt_profile(empty_wr, daemon_socket_dirs=(daemon_dir,))
    ws_resolved = _normalize_top_level_system_alias(ws.resolve())
    assert (
        f'(deny file-write-unlink (require-all (vnode-type DIRECTORY) (literal "{ws_resolved}")))'
        in empty_wr_sbpl
    )

    # Unrestricted ROOT:WRITE without denies omits daemon/fcntl denies and allows prefs.
    full_fs = FileSystemSandboxPolicy.restricted(
        (FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.ROOT), FileSystemAccessMode.WRITE),)
    )
    full_resolved = SandboxPolicy(
        workspace_root=ws,
        workspace_roots=(ws,),
        policy_cwd=ws,
        permission_profile=PermissionProfile.managed(full_fs, network=NetworkSandboxPolicy.ENABLED),
    ).resolve(cwd=ws)
    assert full_resolved.full_disk_read is True
    assert full_resolved.full_disk_write is True
    full_sbpl = _seatbelt_profile(full_resolved, daemon_socket_dirs=(daemon_dir,))
    assert "(allow user-preference-read)" in full_sbpl
    assert "(deny system-fcntl (fcntl-command 80 110))" not in full_sbpl
    assert str(daemon_dir) not in full_sbpl


@pytest.mark.skipif(
    sys.platform != "darwin" or not _macos_seatbelt_available(),
    reason="requires macOS /usr/bin/sandbox-exec",
)
def test_seatbelt_real_probe_narrowed_root_write_and_read_gates() -> None:
    with tempfile.TemporaryDirectory(prefix="b25-", dir=os.environ.get("TMPDIR") or None) as short_root:
        base = Path(short_root).resolve()
        ws = base / "ws"
        secret = ws / "secret"
        daemon_dir = base / "ds"
        for directory in (ws, secret, daemon_dir):
            directory.mkdir(parents=True)
        secret_file = secret / "flag.txt"
        secret_file.write_text("top-secret", encoding="utf-8")
        allowed_file = ws / "ok.txt"
        sock_path = daemon_dir / "rpc.sock"
        moved_ws = base / "ws-moved"

        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            srv.bind(str(sock_path))
            srv.listen(1)

            # 1. ROOT:WRITE + DENY secret + allow_all_unix_sockets:
            #    - allowed write succeeds
            #    - secret read/write fails
            #    - renaming ws (ancestor of secret) fails
            #    - connecting to daemon socket fails
            write_fs = FileSystemSandboxPolicy.restricted(
                (
                    FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.ROOT), FileSystemAccessMode.WRITE),
                    FileSystemSandboxEntry(FileSystemPath.path(secret), FileSystemAccessMode.DENY),
                )
            )
            write_resolved = SandboxPolicy(
                workspace_root=ws,
                workspace_roots=(ws,),
                policy_cwd=ws,
                permission_profile=PermissionProfile.managed(
                    write_fs, network=NetworkSandboxPolicy.ENABLED
                ),
            ).resolve(cwd=ws)
            write_resolved = replace(
                write_resolved,
                managed_network={"dangerouslyAllowAllUnixSockets": True},
            )
            write_sbpl = _seatbelt_profile(write_resolved, daemon_socket_dirs=(daemon_dir,))
            probe_write = (
                "import os, socket, sys\n"
                f"open({str(allowed_file)!r}, 'w').write('ok')\n"
                "def denied(fn):\n"
                "    try:\n"
                "        fn()\n"
                "        return False\n"
                "    except OSError:\n"
                "        return True\n"
                f"secret_read = denied(lambda: open({str(secret_file)!r}).read())\n"
                f"rename_ws = denied(lambda: os.rename({str(ws)!r}, {str(moved_ws)!r}))\n"
                "def connect_daemon():\n"
                "    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)\n"
                "    try:\n"
                f"        s.connect({str(sock_path)!r})\n"
                "    finally:\n"
                "        s.close()\n"
                "daemon_sock = denied(connect_daemon)\n"
                "print(f'{secret_read},{rename_ws},{daemon_sock}')\n"
            )
            proc = subprocess.run(
                ["/usr/bin/sandbox-exec", "-p", write_sbpl, sys.executable, "-c", probe_write],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            assert proc.returncode == 0, f"stderr={proc.stderr!r}"
            assert proc.stdout.strip() == "True,True,True", proc.stdout
            assert allowed_file.read_text(encoding="utf-8") == "ok"
            assert ws.is_dir() and not moved_ws.exists()
        finally:
            srv.close()

        # 2. ROOT:READ + DENY secret blocks cfprefsd Mach lookup; unrestricted ROOT:READ allows it.
        mach_probe = (
            "import ctypes, ctypes.util\n"
            "lib = ctypes.CDLL(ctypes.util.find_library('System'))\n"
            "bs_port = ctypes.c_uint.in_dll(lib, 'bootstrap_port')\n"
            "lib.bootstrap_look_up.argtypes = [ctypes.c_uint, ctypes.c_char_p, ctypes.POINTER(ctypes.c_uint)]\n"
            "lib.bootstrap_look_up.restype = ctypes.c_int\n"
            "out = ctypes.c_uint(0)\n"
            "rc = lib.bootstrap_look_up(bs_port.value, b'com.apple.cfprefsd.agent', ctypes.byref(out))\n"
            "print(rc)\n"
        )
        read_narrowed_fs = FileSystemSandboxPolicy.restricted(
            (
                FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.ROOT), FileSystemAccessMode.READ),
                FileSystemSandboxEntry(FileSystemPath.path(secret), FileSystemAccessMode.DENY),
            )
        )
        read_narrowed = SandboxPolicy(
            workspace_root=ws,
            workspace_roots=(ws,),
            policy_cwd=ws,
            permission_profile=PermissionProfile.managed(
                read_narrowed_fs, network=NetworkSandboxPolicy.RESTRICTED
            ),
        ).resolve(cwd=ws)
        narrowed_sbpl = _seatbelt_profile(read_narrowed, daemon_socket_dirs=(daemon_dir,))
        p_narrowed = subprocess.run(
            ["/usr/bin/sandbox-exec", "-p", narrowed_sbpl, sys.executable, "-c", mach_probe],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert p_narrowed.returncode == 0, f"stderr={p_narrowed.stderr!r}"
        assert int(p_narrowed.stdout.strip()) != 0, "cfprefsd lookup must be denied when full_disk_read is False"

        full_read_fs = FileSystemSandboxPolicy.restricted(
            (FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.ROOT), FileSystemAccessMode.READ),)
        )
        full_read = SandboxPolicy(
            workspace_root=ws,
            workspace_roots=(ws,),
            policy_cwd=ws,
            permission_profile=PermissionProfile.managed(
                full_read_fs, network=NetworkSandboxPolicy.RESTRICTED
            ),
        ).resolve(cwd=ws)
        full_read_sbpl = _seatbelt_profile(full_read, daemon_socket_dirs=(daemon_dir,))
        p_full = subprocess.run(
            ["/usr/bin/sandbox-exec", "-p", full_read_sbpl, sys.executable, "-c", mach_probe],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert p_full.returncode == 0, f"stderr={p_full.stderr!r}"
        assert int(p_full.stdout.strip()) == 0, "cfprefsd lookup must be allowed when full_disk_read is True"
