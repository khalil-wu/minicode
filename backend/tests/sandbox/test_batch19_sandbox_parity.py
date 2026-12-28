"""Focused unit and real Seatbelt parity tests for Batch 19 W2.

Covers:
1. ``iokit-open RootDomainUserClient`` moved into the base policy
   (``codex-rs/sandboxing/src/seatbelt_base_policy.sbpl:84-87``) and
   deduplicated from ``MACOS_READ_ONLY_PLATFORM_DEFAULTS`` so
   ``root_read_baseline=True`` and ``include_minimal=False`` profiles match
   upstream.
2. Process scratch access roots (``/private/tmp`` and ``/private/var/tmp``)
   modeled from ``codex-rs/sandboxing/src/seatbelt_scratch.rs:15-80`` and
   ``seatbelt.rs:841-858`` for ``PROCESS`` and
   ``PROCESS_WITH_INHERITED_TERMINAL`` only (omitted for
   ``FILE_SYSTEM_HELPER`` and when ``include_platform_defaults`` is false),
   constrained by explicit read-only / unreadable roots, protected project
   metadata, and protected metadata names without widening real user dirs.
3. ``backend/agent/code_host.py`` reusing
   ``MACOS_SEATBELT_SYSCTL_WRITE_ALLOWLIST``,
   ``MACOS_SEATBELT_LIBOMP_SHM_POLICY``, ``MACOS_SEATBELT_PTY_POLICY``, and
   ``MACOS_SEATBELT_IOKIT_ROOT_DOMAIN_POLICY``, while removing unrestricted
   ``(allow dynamic-code-generation)`` and ``(allow file-read-metadata)`` and
   scoping ``file-map-executable`` to ``read_roots``.
"""
from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys

import pytest

from backend.agent import code_host
from backend.sandbox import runner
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
    MacosSeatbeltProfile,
    _macos_seatbelt_available,
    _seatbelt_profile,
)
from backend.sandbox.seatbelt_defaults import (
    MACOS_READ_ONLY_PLATFORM_DEFAULTS,
    MACOS_SEATBELT_IOKIT_ROOT_DOMAIN_POLICY,
    MACOS_SEATBELT_LIBOMP_SHM_POLICY,
    MACOS_SEATBELT_PTY_POLICY,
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
    root_read: bool = False,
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
    if root_read:
        entries.insert(
            0,
            FileSystemSandboxEntry(
                FileSystemPath.special(FileSystemSpecialPath.ROOT),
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


def _run_seatbelt_python(profile: str, code: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [MACOS_SEATBELT_EXECUTABLE, "-p", profile, "--", sys.executable, "-I", "-c", code],
        capture_output=True,
        text=True,
        check=False,
        timeout=15,
    )


# ---------------------------------------------------------------------------
# 1. RootDomainUserClient base policy parity
# ---------------------------------------------------------------------------


def test_root_domain_user_client_in_base_policy_and_deduplicated() -> None:
    assert 'RootDomainUserClient' in MACOS_SEATBELT_IOKIT_ROOT_DOMAIN_POLICY
    assert 'RootDomainUserClient' not in MACOS_READ_ONLY_PLATFORM_DEFAULTS


@pytest.mark.parametrize(
    ("include_minimal", "root_read"),
    [
        (False, False),
        (True, False),
        (False, True),
        (True, True),
    ],
)
@pytest.mark.parametrize(
    "variant",
    [
        MacosSeatbeltProfile.PROCESS,
        MacosSeatbeltProfile.PROCESS_WITH_INHERITED_TERMINAL,
        MacosSeatbeltProfile.FILE_SYSTEM_HELPER,
    ],
)
def test_root_domain_user_client_emitted_once_for_all_profiles(
    tmp_path: Path,
    include_minimal: bool,
    root_read: bool,
    variant: MacosSeatbeltProfile,
) -> None:
    policy = _restricted_policy(
        tmp_path, include_minimal=include_minimal, root_read=root_read
    )
    sbpl = _seatbelt_profile(policy, daemon_socket_dirs=(), profile=variant)
    assert MACOS_SEATBELT_IOKIT_ROOT_DOMAIN_POLICY in sbpl
    assert sbpl.count('RootDomainUserClient') == 1


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_real_seatbelt_root_domain_user_client_allowed_with_root_read_baseline(
    tmp_path: Path,
) -> None:
    assert _macos_seatbelt_available()
    policy = _restricted_policy(
        tmp_path, root_read=True, extra_entries=_python_read_entries()
    )
    sbpl = _seatbelt_profile(policy, daemon_socket_dirs=())
    probe = r"""
import ctypes, ctypes.util
iokit = ctypes.CDLL("/System/Library/Frameworks/IOKit.framework/IOKit")
mach = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
iokit.IOServiceMatching.argtypes = [ctypes.c_char_p]
iokit.IOServiceMatching.restype = ctypes.c_void_p
iokit.IOServiceGetMatchingService.argtypes = [ctypes.c_uint, ctypes.c_void_p]
iokit.IOServiceGetMatchingService.restype = ctypes.c_uint
iokit.IOServiceOpen.argtypes = [ctypes.c_uint, ctypes.c_uint, ctypes.c_uint, ctypes.POINTER(ctypes.c_uint)]
iokit.IOServiceOpen.restype = ctypes.c_int
iokit.IOServiceClose.argtypes = [ctypes.c_uint]
iokit.IOObjectRelease.argtypes = [ctypes.c_uint]
mach.mach_task_self.restype = ctypes.c_uint
service = iokit.IOServiceGetMatchingService(0, iokit.IOServiceMatching(b"IOPMrootDomain"))
assert service != 0, "IOPMrootDomain service not found"
conn = ctypes.c_uint(0)
kr = iokit.IOServiceOpen(service, mach.mach_task_self(), 0, ctypes.byref(conn))
if kr == 0:
    iokit.IOServiceClose(conn.value)
iokit.IOObjectRelease(service)
print(f"kr={kr}")
"""
    allowed = _run_seatbelt_python(sbpl, probe)
    assert allowed.returncode == 0, allowed.stderr
    assert allowed.stdout.strip() == "kr=0"

    stripped = sbpl.replace(MACOS_SEATBELT_IOKIT_ROOT_DOMAIN_POLICY, "")
    denied = _run_seatbelt_python(stripped, probe)
    assert denied.returncode == 0, denied.stderr
    assert denied.stdout.strip() != "kr=0"


# ---------------------------------------------------------------------------
# 2. seatbelt_scratch.rs parity
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "variant",
    [
        MacosSeatbeltProfile.PROCESS,
        MacosSeatbeltProfile.PROCESS_WITH_INHERITED_TERMINAL,
    ],
)
def test_scratch_roots_included_for_process_profiles_with_minimal(
    tmp_path: Path, variant: MacosSeatbeltProfile
) -> None:
    policy = _restricted_policy(tmp_path, include_minimal=True)
    sbpl = _seatbelt_profile(policy, daemon_socket_dirs=(), profile=variant)
    for scratch in ("/private/tmp", "/private/var/tmp"):
        assert f'(allow file-read* (subpath "{scratch}"))' in sbpl
        assert f'(allow file-write* (require-all (subpath "{scratch}")' in sbpl
        assert (
            f'(deny file-write-unlink (require-all (vnode-type DIRECTORY) (literal "{scratch}")))'
            in sbpl
        )
    for name in DEFAULT_PROTECTED_METADATA_NAMES:
        escaped = name.replace(".", r"\.")
        assert rf'(require-not (regex #"^/private/tmp/{escaped}(/.*)?$"))' in sbpl
        assert rf'(require-not (regex #"^/private/var/tmp/{escaped}(/.*)?$"))' in sbpl


def test_scratch_roots_omitted_for_file_system_helper_and_without_minimal(
    tmp_path: Path,
) -> None:
    helper_sbpl = _seatbelt_profile(
        _restricted_policy(tmp_path, include_minimal=True),
        daemon_socket_dirs=(),
        profile=MacosSeatbeltProfile.FILE_SYSTEM_HELPER,
    )
    no_minimal_sbpl = _seatbelt_profile(
        _restricted_policy(tmp_path, include_minimal=False),
        daemon_socket_dirs=(),
        profile=MacosSeatbeltProfile.PROCESS,
    )
    for sbpl in (helper_sbpl, no_minimal_sbpl):
        assert '(subpath "/private/tmp")' not in sbpl
        assert '(subpath "/private/var/tmp")' not in sbpl


def test_scratch_roots_respect_explicit_read_only_deny_and_metadata_opt_in(
    tmp_path: Path,
) -> None:
    policy = _restricted_policy(
        tmp_path,
        include_minimal=True,
        extra_entries=(
            FileSystemSandboxEntry(
                FileSystemPath.path("/private/tmp/ro-dir"), FileSystemAccessMode.READ
            ),
            FileSystemSandboxEntry(
                FileSystemPath.path("/private/tmp/secret-dir"), FileSystemAccessMode.DENY
            ),
            FileSystemSandboxEntry(
                FileSystemPath.path("/private/tmp/.codex"), FileSystemAccessMode.WRITE
            ),
        ),
    )
    sbpl = _seatbelt_profile(policy, daemon_socket_dirs=())
    assert '(require-not (literal "/private/tmp/ro-dir")) (require-not (subpath "/private/tmp/ro-dir"))' in sbpl
    assert '(require-not (literal "/private/tmp/secret-dir")) (require-not (subpath "/private/tmp/secret-dir"))' in sbpl
    assert r'(require-not (regex #"^/private/tmp/\.git(/.*)?$"))' in sbpl
    # Explicit write to /private/tmp/.codex opts it out of scratch metadata protection.
    assert r'(require-not (regex #"^/private/tmp/\.codex(/.*)?$"))' not in sbpl
    # /private/var/tmp still keeps .codex protected.
    assert r'(require-not (regex #"^/private/var/tmp/\.codex(/.*)?$"))' in sbpl


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_real_seatbelt_default_scratch_profiles_compile_and_enforce_denies(
    tmp_path: Path,
) -> None:
    assert _macos_seatbelt_available()
    ws = tmp_path / "ws"
    ws.mkdir()

    # Probe denied paths only — never write anything into real /private/tmp or /private/var/tmp.
    process_sbpl = _seatbelt_profile(
        _restricted_policy(
            ws,
            include_minimal=True,
            extra_entries=(
                *_python_read_entries(),
                FileSystemSandboxEntry(
                    FileSystemPath.path("/private/tmp/b19-ro"), FileSystemAccessMode.READ
                ),
                FileSystemSandboxEntry(
                    FileSystemPath.path("/private/tmp/b19-secret"), FileSystemAccessMode.DENY
                ),
            ),
        ),
        daemon_socket_dirs=(),
        profile=MacosSeatbeltProfile.PROCESS,
    )
    helper_sbpl = _seatbelt_profile(
        _restricted_policy(ws, include_minimal=True, extra_entries=_python_read_entries()),
        daemon_socket_dirs=(),
        profile=MacosSeatbeltProfile.FILE_SYSTEM_HELPER,
    )
    ro_tmp_sbpl = _seatbelt_profile(
        _restricted_policy(
            ws,
            include_minimal=True,
            extra_entries=(
                *_python_read_entries(),
                FileSystemSandboxEntry(
                    FileSystemPath.path("/private/tmp"), FileSystemAccessMode.READ
                ),
            ),
        ),
        daemon_socket_dirs=(),
        profile=MacosSeatbeltProfile.PROCESS,
    )

    deny_probe = r"""
import errno, os, sys
for target in sys.argv[1:]:
    try:
        fd = os.open(target, os.O_CREAT | os.O_WRONLY, 0o600)
        os.close(fd)
        raise SystemExit(f"UNEXPECTED_ALLOW:{target}")
    except PermissionError as exc:
        if exc.errno not in (errno.EPERM, errno.EACCES):
            raise
print("DENIES_OK")
"""
    for sbpl, targets in (
        (
            process_sbpl,
            [
                "/private/tmp/.git",
                "/private/tmp/.codex",
                "/private/var/tmp/.git",
                "/private/tmp/b19-ro",
                "/private/tmp/b19-secret",
            ],
        ),
        (
            helper_sbpl,
            [
                "/private/tmp/b19-helper-probe",
                "/private/var/tmp/b19-helper-probe",
            ],
        ),
        (
            ro_tmp_sbpl,
            [
                "/private/tmp/b19-ro-tmp-probe",
            ],
        ),
    ):
        res = subprocess.run(
            [MACOS_SEATBELT_EXECUTABLE, "-p", sbpl, "--", sys.executable, "-I", "-c", deny_probe, *targets],
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )
        assert res.returncode == 0, f"{res.stdout}\n{res.stderr}"
        assert res.stdout.strip() == "DENIES_OK"


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_real_seatbelt_scratch_allow_and_exclusions_on_d_volume(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify real kernel allow + deny semantics without writing to real /tmp."""
    assert _macos_seatbelt_available()
    ws = tmp_path / "ws"
    scratch = tmp_path / "scratch"
    ro_dir = scratch / "ro"
    secret_dir = scratch / "secret"
    nested_ws = scratch / "nested-ws"
    ws.mkdir()
    scratch.mkdir()
    ro_dir.mkdir()
    secret_dir.mkdir()
    nested_ws.mkdir()
    (ro_dir / "existing.txt").write_text("ro", encoding="utf-8")
    (secret_dir / "hidden.txt").write_text("secret", encoding="utf-8")

    monkeypatch.setattr(runner, "_MACOS_SEATBELT_SCRATCH_PATHS", (scratch,))

    # 1. Process profile with :minimal grants scratch read/write except ro, secret, and metadata.
    process_sbpl = _seatbelt_profile(
        _restricted_policy(
            ws,
            include_minimal=True,
            extra_entries=(
                *_python_read_entries(),
                FileSystemSandboxEntry(FileSystemPath.path(ro_dir), FileSystemAccessMode.READ),
                FileSystemSandboxEntry(FileSystemPath.path(secret_dir), FileSystemAccessMode.DENY),
                FileSystemSandboxEntry(
                    FileSystemPath.path(scratch / ".codex"), FileSystemAccessMode.WRITE
                ),
            ),
        ),
        daemon_socket_dirs=(),
        profile=MacosSeatbeltProfile.PROCESS,
    )
    proc_probe = f"""
import os
from pathlib import Path
s = Path({str(scratch)!r})
# Allowed normal scratch file + similar prefix (.github != .git)
(s / "ok.txt").write_text("ok", encoding="utf-8")
assert (s / "ok.txt").read_text(encoding="utf-8") == "ok"
(s / ".github").write_text("gh", encoding="utf-8")
# Explicit metadata write opt-in (.codex)
(s / ".codex").write_text("opt-in", encoding="utf-8")
# Protected metadata (.git) denied
for denied_w in (s / ".git", s / "ro" / "new.txt", s / "secret" / "new.txt"):
    try:
        denied_w.write_text("bad", encoding="utf-8")
        raise SystemExit(f"UNEXPECTED_WRITE:{{denied_w}}")
    except PermissionError:
        pass
# Read-only dir remains readable; secret dir remains unreadable
assert (s / "ro" / "existing.txt").read_text(encoding="utf-8") == "ro"
try:
    (s / "secret" / "hidden.txt").read_text(encoding="utf-8")
    raise SystemExit("UNEXPECTED_SECRET_READ")
except PermissionError:
    pass
# Scratch root anchor cannot be renamed
try:
    os.rename(str(s), str(s.parent / "scratch-moved"))
    raise SystemExit("UNEXPECTED_RENAME")
except PermissionError:
    pass
print("SCRATCH_PROCESS_OK")
"""
    res = _run_seatbelt_python(process_sbpl, proc_probe)
    assert res.returncode == 0, f"{res.stdout}\n{res.stderr}"
    assert res.stdout.strip() == "SCRATCH_PROCESS_OK"

    # 2. Explicit READ at scratch root disables implicit scratch write while
    # preserving an explicit narrower writable root inside scratch.
    ro_scratch_sbpl = _seatbelt_profile(
        _restricted_policy(
            ws,
            include_minimal=True,
            extra_entries=(
                *_python_read_entries(),
                FileSystemSandboxEntry(FileSystemPath.path(scratch), FileSystemAccessMode.READ),
                FileSystemSandboxEntry(FileSystemPath.path(nested_ws), FileSystemAccessMode.WRITE),
            ),
        ),
        daemon_socket_dirs=(),
        profile=MacosSeatbeltProfile.PROCESS_WITH_INHERITED_TERMINAL,
    )
    narrow_probe = f"""
from pathlib import Path
s = Path({str(scratch)!r})
n = Path({str(nested_ws)!r})
(n / "allowed.txt").write_text("yes", encoding="utf-8")
assert (n / "allowed.txt").read_text(encoding="utf-8") == "yes"
try:
    (s / "blocked.txt").write_text("no", encoding="utf-8")
    raise SystemExit("UNEXPECTED_SCRATCH_WRITE")
except PermissionError:
    pass
print("SCRATCH_NARROW_OK")
"""
    res2 = _run_seatbelt_python(ro_scratch_sbpl, narrow_probe)
    assert res2.returncode == 0, f"{res2.stdout}\n{res2.stderr}"
    assert res2.stdout.strip() == "SCRATCH_NARROW_OK"

    # 3. FILE_SYSTEM_HELPER omits scratch write completely.
    helper_sbpl = _seatbelt_profile(
        _restricted_policy(ws, include_minimal=True, extra_entries=_python_read_entries()),
        daemon_socket_dirs=(),
        profile=MacosSeatbeltProfile.FILE_SYSTEM_HELPER,
    )
    helper_probe = f"""
from pathlib import Path
s = Path({str(scratch)!r})
try:
    (s / "helper-blocked.txt").write_text("no", encoding="utf-8")
    raise SystemExit("UNEXPECTED_HELPER_WRITE")
except PermissionError:
    pass
print("SCRATCH_HELPER_OK")
"""
    res3 = _run_seatbelt_python(helper_sbpl, helper_probe)
    assert res3.returncode == 0, f"{res3.stdout}\n{res3.stderr}"
    assert res3.stdout.strip() == "SCRATCH_HELPER_OK"


# ---------------------------------------------------------------------------
# 3. code_host.py base policy reuse & tightening
# ---------------------------------------------------------------------------


def test_code_host_reuses_base_policy_constants_and_tightens_grants() -> None:
    worker_path = Path(code_host.__file__).with_name("code_host_worker.py")
    profile = code_host._build_macos_worker_seatbelt_profile(worker_path)

    assert MACOS_SEATBELT_SYSCTL_WRITE_ALLOWLIST in profile
    assert MACOS_SEATBELT_LIBOMP_SHM_POLICY in profile
    assert MACOS_SEATBELT_PTY_POLICY in profile
    assert MACOS_SEATBELT_IOKIT_ROOT_DOMAIN_POLICY in profile
    assert profile.count("RootDomainUserClient") == 1

    # Unrestricted grants removed.
    assert "(allow dynamic-code-generation)" not in profile
    assert "(allow file-map-executable)\n" not in profile
    assert "(allow file-read-metadata)\n" not in profile
    # file-map-executable is scoped to read_roots subpaths.
    assert "(allow file-map-executable (subpath " in profile


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_code_host_real_seatbelt_blocks_metadata_outside_roots_and_enforces_shm_policy(
    tmp_path: Path,
) -> None:
    worker_path = Path(code_host.__file__).with_name("code_host_worker.py")
    profile = code_host._build_macos_worker_seatbelt_profile(worker_path)

    outside = tmp_path / "outside-secret.txt"
    outside.write_text("x", encoding="utf-8")

    probe = f"""
import ctypes, errno, os
# Metadata outside read_roots is denied.
try:
    os.stat({str(outside)!r})
    raise SystemExit("UNEXPECTED_OUTSIDE_STAT")
except PermissionError:
    pass
# Non-libomp POSIX SHM name is denied; libomp pattern is allowed and immediately unlinked.
libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
libc.shm_open.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_uint]
libc.shm_open.restype = ctypes.c_int
libc.shm_unlink.argtypes = [ctypes.c_char_p]
libc.shm_unlink.restype = ctypes.c_int
libc.close.argtypes = [ctypes.c_int]
denied_name = b"/__MINICODE_DENIED_SHM_B19"
fd = libc.shm_open(denied_name, os.O_CREAT | os.O_RDWR, 0o600)
if fd >= 0:
    libc.close(fd)
    libc.shm_unlink(denied_name)
    raise SystemExit("UNEXPECTED_SHM_ALLOW")
err = ctypes.get_errno()
allowed_name = b"/__KMP_REGISTERED_LIB_99919"
fd2 = libc.shm_open(allowed_name, os.O_CREAT | os.O_RDWR, 0o600)
try:
    assert fd2 >= 0, f"expected libomp shm_open allowed, got fd={{fd2}}"
finally:
    if fd2 >= 0:
        libc.close(fd2)
    libc.shm_unlink(allowed_name)
print("CODE_HOST_SEATBELT_OK")
"""
    res = _run_seatbelt_python(profile, probe)
    assert res.returncode == 0, f"{res.stdout}\n{res.stderr}"
    assert res.stdout.strip() == "CODE_HOST_SEATBELT_OK"


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
@pytest.mark.asyncio
async def test_code_host_v8_runs_full_js_under_tightened_seatbelt() -> None:
    session = code_host.CodeHostSession()
    cell = session.cell()
    try:
        js = (
            "const add = new Function('a', 'b', 'return a + b');"
            "const ev = eval('let s=0; for (let i=0;i<100000;i++) s+=(i&3); s;');"
            "const re = /(a+)+b/.test('aaaaab');"
            "text(JSON.stringify({sum: add(20, 22), ev, re}));"
        )
        result = await cell.step("start", {"code": js, "tools": [], "storage": {}})
        assert result["done"] is True
        assert result["error"] == ""
        assert result["output"] == [{"kind": "text", "text": '{"sum":42,"ev":150000,"re":true}'}]
    finally:
        await cell.aclose()
        await session.aclose()
