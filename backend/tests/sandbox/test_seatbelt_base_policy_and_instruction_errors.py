"""Focused unit and real Seatbelt parity tests for Batch 18 W2.

Covers:
1. ``backend/agent/code_host.py`` using ``MACOS_SEATBELT_SYSCTL_READ_ALLOWLIST``
   instead of unrestricted ``(allow sysctl-read)``.
2. Remaining ``seatbelt_base_policy.sbpl`` rules in ``backend/sandbox/runner.py``
   and ``backend/sandbox/seatbelt_defaults.py``:
   - ``sysctl-write kern.grade_cputype`` (lines 79-82)
   - PyTorch/libomp ``ipc-posix-shm`` (lines 97-101)
   - ``com.apple.sandbox.pty`` extension-scoped ``/dev/ttys`` rule (lines 107-116)
3. ``MacosSeatbeltProfile.FILE_SYSTEM_HELPER`` omitting process defaults such as
   ``/Applications`` (``codex-rs/sandboxing/src/seatbelt.rs:34-39,841-845,1014-1016``).
4. ``unreadable_roots`` crossing nested symlinks emitting dual logical + resolved
   deny rules instead of rejecting (only writable roots reject nested symlinks;
   ``codex-rs/sandboxing/src/seatbelt.rs:422-442,528-557,892-960``).
5. ``backend/agent/instruction_discovery.py``:
   - ``FindUpErrorPolicy::Ignore`` on root marker probes (``agents_md.rs:219-227``)
   - non-ENOENT metadata/read error bubbling (``agents_md.rs:152-156,254-262``)
   - ``format_environment_labeled_instructions`` / ``GuidelineBundle.environment_labeled_text``
     (``agents_md.rs:413-463``) without changing single-env ``rendered_markdown``.
"""
from __future__ import annotations

import os
from pathlib import Path
import pty
import subprocess
import sys
import tempfile

import pytest

from backend.agent import code_host
from backend.agent.instruction_discovery import (
    AGENTS_MD_SEPARATOR,
    clear_guideline_cache,
    format_environment_labeled_instructions,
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
    MacosSeatbeltProfile,
    SandboxUnavailableError,
    _macos_seatbelt_available,
    _macos_tiocsti_ioctl_command,
    _seatbelt_profile,
)
from backend.sandbox.seatbelt_defaults import (
    MACOS_SEATBELT_LIBOMP_SHM_POLICY,
    MACOS_SEATBELT_PTY_POLICY,
    MACOS_SEATBELT_SYSCTL_READ_ALLOWLIST,
    MACOS_SEATBELT_SYSCTL_WRITE_ALLOWLIST,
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
            network=NetworkSandboxPolicy.RESTRICTED,
        ),
    )


def test_code_host_uses_seatbelt_sysctl_read_allowlist() -> None:
    worker_path = Path(code_host.__file__).with_name("code_host_worker.py")
    profile = code_host._build_macos_worker_seatbelt_profile(worker_path)
    assert "(allow sysctl-read)\n" not in profile
    assert MACOS_SEATBELT_SYSCTL_READ_ALLOWLIST in profile


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_code_host_real_seatbelt_enforces_sysctl_allowlist() -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    worker_path = Path(code_host.__file__).with_name("code_host_worker.py")
    profile = code_host._build_macos_worker_seatbelt_profile(worker_path)
    probe = (
        "import ctypes\n"
        "lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)\n"
        "def sysctl_by_name(name):\n"
        "    size = ctypes.c_size_t(0)\n"
        "    ctypes.set_errno(0)\n"
        "    rc = lib.sysctlbyname(name, None, ctypes.byref(size), None, 0)\n"
        "    return rc, ctypes.get_errno()\n"
        "for ok in (b'hw.ncpu', b'kern.osrelease', b'kern.sysv.semmns'):\n"
        "    rc, err = sysctl_by_name(ok)\n"
        "    assert rc == 0, f'expected allowed sysctl {ok!r}, rc={rc} errno={err}'\n"
        "rc_denied, err_denied = sysctl_by_name(b'kern.bootsessionuuid')\n"
        "assert rc_denied != 0 and err_denied == 1, f'expected EPERM, got rc={rc_denied} errno={err_denied}'\n"
        "print('CODE_HOST_SYSCTL_OK')\n"
    )
    proc = subprocess.run(
        [MACOS_SEATBELT_EXECUTABLE, "-p", profile, sys.executable, "-I", "-c", probe],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    if proc.returncode != 0 and "sandbox_apply: Operation not permitted" in proc.stderr:
        pytest.skip("nested Seatbelt unavailable")
    assert proc.returncode == 0, f"stdout={proc.stdout!r} stderr={proc.stderr!r}"
    assert "CODE_HOST_SYSCTL_OK" in proc.stdout


def test_seatbelt_base_policy_constants_match_upstream_verbatim(tmp_path: Path) -> None:
    upstream_sbpl = Path(
        "/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/sandboxing/src/seatbelt_base_policy.sbpl"
    )
    if upstream_sbpl.is_file():
        lines = upstream_sbpl.read_bytes().decode("utf-8").replace("\r\n", "\n").split("\n")
        assert MACOS_SEATBELT_SYSCTL_WRITE_ALLOWLIST == "\n".join(lines[78:82]) + "\n"
        assert MACOS_SEATBELT_LIBOMP_SHM_POLICY == "\n".join(lines[96:101]) + "\n"
        assert MACOS_SEATBELT_PTY_POLICY == "\n".join(lines[106:116]) + "\n"

    for variant in (MacosSeatbeltProfile.PROCESS, MacosSeatbeltProfile.FILE_SYSTEM_HELPER):
        profile = _seatbelt_profile(_restricted_policy(tmp_path), daemon_socket_dirs=(), profile=variant)
        assert MACOS_SEATBELT_SYSCTL_WRITE_ALLOWLIST in profile
        assert MACOS_SEATBELT_LIBOMP_SHM_POLICY in profile
        assert MACOS_SEATBELT_PTY_POLICY in profile


def test_seatbelt_filesystem_helper_profile_excludes_applications_and_tiocsti(tmp_path: Path) -> None:
    apps_rule = '(allow file-read* (subpath "/Applications"))'
    tiocsti_rule = f"(deny file-ioctl (ioctl-command {_macos_tiocsti_ioctl_command()}))"

    minimal_process = _seatbelt_profile(
        _restricted_policy(tmp_path, include_minimal=True),
        daemon_socket_dirs=(),
        profile=MacosSeatbeltProfile.PROCESS,
    )
    assert apps_rule in minimal_process
    assert tiocsti_rule not in minimal_process

    no_minimal_process = _seatbelt_profile(
        _restricted_policy(tmp_path, include_minimal=False),
        daemon_socket_dirs=(),
        profile=MacosSeatbeltProfile.PROCESS,
    )
    assert apps_rule not in no_minimal_process

    helper = _seatbelt_profile(
        _restricted_policy(tmp_path, include_minimal=True),
        daemon_socket_dirs=(),
        profile=MacosSeatbeltProfile.FILE_SYSTEM_HELPER,
    )
    assert apps_rule not in helper
    assert tiocsti_rule not in helper


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_seatbelt_real_base_policy_sysctl_write_libomp_shm_and_pty_extension() -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    master_fd, slave_fd = pty.openpty()
    try:
        slave_name = os.ttyname(slave_fd)
        with tempfile.TemporaryDirectory(prefix="b18b-", dir=os.environ.get("TMPDIR") or None) as short_root:
            ws = Path(short_root)
            # root_read_baseline=True omits MACOS_READ_ONLY_PLATFORM_DEFAULTS so
            # slave-tty write requires the com.apple.sandbox.pty extension while
            # ioctl stays allowed via MACOS_SEATBELT_PTY_POLICY.
            policy = SandboxPolicy(
                workspace_root=ws,
                permission_profile=PermissionProfile.managed(
                    FileSystemSandboxPolicy.restricted(
                        (
                            FileSystemSandboxEntry(
                                FileSystemPath.special(FileSystemSpecialPath.ROOT),
                                FileSystemAccessMode.READ,
                            ),
                            FileSystemSandboxEntry(
                                FileSystemPath.path(ws),
                                FileSystemAccessMode.WRITE,
                            ),
                        )
                    ),
                    network=NetworkSandboxPolicy.RESTRICTED,
                ),
            )
            profile = _seatbelt_profile(policy, daemon_socket_dirs=())
            assert '(allow file-read* file-write* (regex "^/dev/ttys[0-9]+$"))' not in profile
            probe = (
                "import ctypes, errno, fcntl, os, struct, termios\n"
                "lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)\n"
                "lib.shm_open.restype = ctypes.c_int\n"
                "lib.shm_open.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_uint16]\n"
                "lib.shm_unlink.restype = ctypes.c_int\n"
                "lib.shm_unlink.argtypes = [ctypes.c_char_p]\n"
                # 1. sysctl-write: kern.grade_cputype allowed, kern.hostname denied with EPERM.
                "in_buf = (ctypes.c_int * 2)(0x0100000c, 0)\n"
                "out_val = ctypes.c_int(0)\n"
                "out_len = ctypes.c_size_t(ctypes.sizeof(out_val))\n"
                "ctypes.set_errno(0)\n"
                "rc_g = lib.sysctlbyname(b'kern.grade_cputype', ctypes.byref(out_val), ctypes.byref(out_len), ctypes.byref(in_buf), ctypes.sizeof(in_buf))\n"
                "assert rc_g == 0, f'kern.grade_cputype failed: rc={rc_g} errno={ctypes.get_errno()}'\n"
                "new_host = b'blocked-host'\n"
                "ctypes.set_errno(0)\n"
                "rc_h = lib.sysctlbyname(b'kern.hostname', None, None, new_host, len(new_host))\n"
                "assert rc_h != 0 and ctypes.get_errno() == errno.EPERM, f'kern.hostname write unexpectedly allowed: rc={rc_h} errno={ctypes.get_errno()}'\n"
                # 2. PyTorch/libomp ipc-posix-shm: matching name allowed, unrelated name denied.
                "ctypes.set_errno(0)\n"
                "fd = lib.shm_open(b'/__KMP_REGISTERED_LIB_12345', os.O_CREAT | os.O_RDWR, 0o600)\n"
                "assert fd >= 0, f'libomp shm_open failed: errno={ctypes.get_errno()}'\n"
                "os.close(fd)\n"
                "assert lib.shm_unlink(b'/__KMP_REGISTERED_LIB_12345') == 0, f'libomp shm_unlink failed: errno={ctypes.get_errno()}'\n"
                "ctypes.set_errno(0)\n"
                "fd_bad = lib.shm_open(b'/unrelated_shm_b18', os.O_CREAT | os.O_RDWR, 0o600)\n"
                "assert fd_bad < 0 and ctypes.get_errno() == errno.EPERM, f'unrelated shm_open unexpectedly allowed: fd={fd_bad} errno={ctypes.get_errno()}'\n"
                # 3. Slave tty without com.apple.sandbox.pty extension: write denied, ioctl allowed.
                f"tty = {slave_name!r}\n"
                "try:\n"
                "    fd_w = os.open(tty, os.O_WRONLY | os.O_NOCTTY)\n"
                "except OSError as exc:\n"
                "    assert exc.errno == errno.EPERM, f'expected EPERM on tty O_WRONLY, got {exc!r}'\n"
                "else:\n"
                "    os.close(fd_w)\n"
                "    raise AssertionError('tty O_WRONLY unexpectedly allowed without pty extension')\n"
                "fd_r = os.open(tty, os.O_RDONLY | os.O_NOCTTY)\n"
                "try:\n"
                "    winsz = fcntl.ioctl(fd_r, termios.TIOCGWINSZ, struct.pack('HHHH', 0, 0, 0, 0))\n"
                "    assert len(winsz) == 8\n"
                "finally:\n"
                "    os.close(fd_r)\n"
                "print('BASE_POLICY_OK')\n"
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
            assert "BASE_POLICY_OK" in proc.stdout
    finally:
        os.close(master_fd)
        os.close(slave_fd)


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_seatbelt_real_filesystem_helper_denies_applications_while_process_allows() -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    with tempfile.TemporaryDirectory(prefix="b18h-", dir=os.environ.get("TMPDIR") or None) as short_root:
        ws = Path(short_root)
        policy = _restricted_policy(ws, include_minimal=True).with_additional_permissions(
            AdditionalPermissionProfile(
                file_system=FileSystemPermissions(entries=_python_read_entries())
            )
        )
        process_profile = _seatbelt_profile(
            policy, daemon_socket_dirs=(), profile=MacosSeatbeltProfile.PROCESS
        )
        helper_profile = _seatbelt_profile(
            policy, daemon_socket_dirs=(), profile=MacosSeatbeltProfile.FILE_SYSTEM_HELPER
        )
        list_apps = "import os; os.listdir('/Applications'); print('APPS_OK')"

        proc_ok = subprocess.run(
            [MACOS_SEATBELT_EXECUTABLE, "-p", process_profile, sys.executable, "-I", "-c", list_apps],
            cwd=short_root,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if proc_ok.returncode != 0 and "sandbox_apply: Operation not permitted" in proc_ok.stderr:
            pytest.skip("nested Seatbelt unavailable")
        assert proc_ok.returncode == 0, f"stdout={proc_ok.stdout!r} stderr={proc_ok.stderr!r}"
        assert "APPS_OK" in proc_ok.stdout

        helper_denied = subprocess.run(
            [MACOS_SEATBELT_EXECUTABLE, "-p", helper_profile, sys.executable, "-I", "-c", list_apps],
            cwd=short_root,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert helper_denied.returncode != 0
        assert "PermissionError" in helper_denied.stderr


def test_seatbelt_unreadable_root_nested_symlink_emits_dual_denies(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    sub = ws / "sub"
    real_secret = ws / "real_secret"
    sub.mkdir(parents=True)
    real_secret.mkdir()
    link_secret = sub / "link_secret"
    link_secret.symlink_to(real_secret)

    policy = _restricted_policy(
        ws,
        extra_entries=(
            FileSystemSandboxEntry(FileSystemPath.path(link_secret), FileSystemAccessMode.DENY),
        ),
    )
    from backend.sandbox.runner import _normalize_top_level_system_alias

    profile = _seatbelt_profile(policy, daemon_socket_dirs=())
    logical = str(_normalize_top_level_system_alias(link_secret))
    resolved = str(_normalize_top_level_system_alias(real_secret.resolve()))
    assert (
        f'(deny file-read* file-read-metadata file-write* (literal "{logical}") (subpath "{logical}"))'
        in profile
    )
    assert (
        f'(deny file-read* file-read-metadata file-write* (literal "{resolved}") (subpath "{resolved}"))'
        in profile
    )
    assert (
        f'(deny file-write-unlink (require-all (vnode-type DIRECTORY) (literal "{_normalize_top_level_system_alias(sub)}")))'
        in profile
    )

    ws_link = tmp_path / "ws_link"
    ws_link.symlink_to(ws)
    with pytest.raises(SandboxUnavailableError, match="nested symlink"):
        _seatbelt_profile(_restricted_policy(ws_link), daemon_socket_dirs=())


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_seatbelt_real_unreadable_root_nested_symlink_blocks_read_write_and_rename() -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    with tempfile.TemporaryDirectory(prefix="b18u-", dir=os.environ.get("TMPDIR") or None) as short_root:
        ws = Path(short_root)
        real_secret = ws / "real_secret"
        real_secret.mkdir()
        (real_secret / "tok.txt").write_text("secret", encoding="utf-8")
        sub = ws / "sub"
        sub.mkdir()
        link_secret = sub / "link_secret"
        link_secret.symlink_to(real_secret)
        (ws / "ok.txt").write_text("public", encoding="utf-8")

        policy = _restricted_policy(
            ws,
            include_minimal=True,
            extra_entries=(
                FileSystemSandboxEntry(FileSystemPath.path(link_secret), FileSystemAccessMode.DENY),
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
            "assert (ws / 'ok.txt').read_text(encoding='utf-8') == 'public'\n"
            "(ws / 'new.txt').write_text('allowed', encoding='utf-8')\n"
            "for target in [ws / 'sub' / 'link_secret' / 'tok.txt', ws / 'real_secret' / 'tok.txt']:\n"
            "    try:\n"
            "        target.read_text(encoding='utf-8')\n"
            "    except PermissionError:\n"
            "        pass\n"
            "    else:\n"
            "        raise AssertionError(f'read unexpectedly allowed: {target}')\n"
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
            "    raise AssertionError('rename of unreadable symlink parent unexpectedly allowed')\n"
            "print('UNREADABLE_SYMLINK_OK')\n"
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
        assert "UNREADABLE_SYMLINK_OK" in proc.stdout
        assert (real_secret / "tok.txt").read_text(encoding="utf-8") == "secret"


def test_instruction_discovery_ignores_marker_errors_and_bubbles_candidate_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    clear_guideline_cache()
    try:
        root = tmp_path / "repo"
        nested = root / "nested"
        nested.mkdir(parents=True)
        (root / ".git").mkdir()
        (root / "AGENTS.md").write_text("root doc", encoding="utf-8")
        (nested / "AGENTS.md").write_text("cwd doc", encoding="utf-8")

        orig_exists = Path.exists

        def fail_marker_exists(path: Path) -> bool:
            if path == root / ".git":
                raise PermissionError(13, "marker denied", str(path))
            return orig_exists(path)

        monkeypatch.setattr(Path, "exists", fail_marker_exists)
        bundle = load_project_guideline_bundle(nested, include_user_instructions=False)
        assert bundle.rendered_markdown == "cwd doc"

        monkeypatch.setattr(Path, "exists", orig_exists)
        clear_guideline_cache()

        orig_stat = Path.stat

        def fail_candidate_stat(path: Path, *args, **kwargs):
            if path == nested / "AGENTS.override.md":
                raise PermissionError(13, "metadata denied", str(path))
            return orig_stat(path, *args, **kwargs)

        monkeypatch.setattr(Path, "stat", fail_candidate_stat)
        with pytest.raises(PermissionError, match="metadata denied"):
            load_project_guideline_bundle(nested, include_user_instructions=False)

        monkeypatch.setattr(Path, "stat", orig_stat)
        clear_guideline_cache()

        orig_read_bytes = Path.read_bytes

        def fail_read_bytes(path: Path) -> bytes:
            if path == nested / "AGENTS.md":
                raise PermissionError(13, "read denied", str(path))
            return orig_read_bytes(path)

        monkeypatch.setattr(Path, "read_bytes", fail_read_bytes)
        with pytest.raises(PermissionError, match="read denied"):
            load_project_guideline_bundle(nested, include_user_instructions=False)
    finally:
        clear_guideline_cache()


def test_instruction_discovery_environment_labeled_text_matches_upstream(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    clear_guideline_cache()
    try:
        rendered = format_environment_labeled_instructions(
            [
                ("primary", "/repo/primary/nested", "primary root doc"),
                ("primary", "/repo/primary/nested", "primary nested doc"),
                ("secondary", "/repo/secondary", "secondary doc"),
            ],
            user_instructions="global instructions",
        )
        expected = (
            "global instructions\n\n"
            "for `primary` with root /repo/primary/nested\n\n"
            "primary root doc\n\n"
            "primary nested doc\n\n"
            "for `secondary` with root /repo/secondary\n\n"
            "secondary doc"
        )
        assert rendered == expected

        user_home = tmp_path / "home"
        user_home.mkdir()
        (user_home / "AGENTS.md").write_text("global instructions", encoding="utf-8")
        repo = tmp_path / "repo"
        (repo / ".git").mkdir(parents=True)
        (repo / "AGENTS.md").write_text("project doc", encoding="utf-8")
        monkeypatch.setattr(
            "backend.agent.instruction_discovery.get_minicode_config_home_dir",
            lambda: user_home,
        )

        bundle = load_project_guideline_bundle(repo, include_user_instructions=True)
        # Single-environment rendered_markdown stays unchanged with AGENTS_MD_SEPARATOR.
        assert bundle.rendered_markdown == f"global instructions{AGENTS_MD_SEPARATOR}project doc"
        # Explicit labeled rendering matches upstream environment_labeled_text.
        assert bundle.environment_labeled_text(environment_id="primary", cwd=repo) == (
            f"global instructions\n\nfor `primary` with root {repo}\n\nproject doc"
        )
    finally:
        clear_guideline_cache()
