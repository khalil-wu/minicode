"""Focused unit and real Seatbelt parity tests for Batch 20 W2.

Covers:
1. PTY rule deduplication between ``MACOS_READ_ONLY_PLATFORM_DEFAULTS`` and
   ``MACOS_SEATBELT_PTY_POLICY`` in ``backend/sandbox/seatbelt_defaults.py``
   while preserving exact ``:minimal`` effective policy semantics (retaining
   unconditional ``/dev/ttys[0-9]+`` read/write from upstream
   ``seatbelt_read_only_platform_defaults.sbpl:176`` while removing the
   strictly redundant ``/dev/ptmx`` read/write and ``/dev/ttys[0-9]+`` ioctl
   rules from lines 177-178).
2. Upstream ``require-all``/``require-not`` access policy model in
   ``backend/sandbox/runner.py`` (``codex-rs/sandboxing/src/seatbelt.rs:475-577``)
   so an unreadable parent directory (or read-only subpath) does not override
   a narrower child ``READ``/``WRITE`` grant, verified under real
   ``/usr/bin/sandbox-exec`` including deeper grandchildren, protected
   metadata, symlinked unreadable grandchildren, and ``SandboxRunner``.
3. ``backend/agent/code_host.py`` native C/Rust extension loading under real
   ``/usr/bin/sandbox-exec`` with the tightened ``file-map-executable``
   allowlist (stdlib C extensions and compiled ``.so``/``.dylib`` modules
   present in ``/Volumes/D/MiniCode/.venv``; ``numpy`` is not installed in
   ``.venv``), plus a direct ``file-map-executable`` negative control.
"""
from __future__ import annotations

import os
from pathlib import Path
import pty
import shlex
import shutil
import subprocess
import sys

import pytest

from backend.agent import code_host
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
    SandboxRunner,
    _macos_seatbelt_available,
    _seatbelt_policy_supported,
    _seatbelt_profile,
)
from backend.sandbox.seatbelt_defaults import (
    MACOS_READ_ONLY_PLATFORM_DEFAULTS,
    MACOS_SEATBELT_PTY_POLICY,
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
    entries: tuple[FileSystemSandboxEntry, ...],
    *,
    include_minimal: bool = False,
    root_read: bool = False,
) -> SandboxPolicy:
    all_entries = list(entries)
    if include_minimal:
        all_entries.insert(
            0,
            FileSystemSandboxEntry(
                FileSystemPath.special(FileSystemSpecialPath.MINIMAL),
                FileSystemAccessMode.READ,
            ),
        )
    if root_read:
        all_entries.insert(
            0,
            FileSystemSandboxEntry(
                FileSystemPath.special(FileSystemSpecialPath.ROOT),
                FileSystemAccessMode.READ,
            ),
        )
    return SandboxPolicy(
        workspace_root=workspace,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(tuple(all_entries)),
            network=NetworkSandboxPolicy.RESTRICTED,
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
# 1. PTY rule deduplication preserving exact effective semantics
# ---------------------------------------------------------------------------


def test_pty_rules_deduplicated_in_platform_defaults_preserving_semantics(
    tmp_path: Path,
) -> None:
    # Strictly redundant rules already covered by MACOS_SEATBELT_PTY_POLICY are removed.
    assert '(allow file-read* file-write* (literal "/dev/ptmx"))' not in MACOS_READ_ONLY_PLATFORM_DEFAULTS
    assert '(allow file-ioctl (regex "^/dev/ttys[0-9]+$"))' not in MACOS_READ_ONLY_PLATFORM_DEFAULTS
    # Unconditional :minimal slave tty read/write is NOT redundant with the
    # extension-scoped rule in MACOS_SEATBELT_PTY_POLICY and is intentionally retained.
    assert '(allow file-read* file-write* (regex "^/dev/ttys[0-9]+$"))' in MACOS_READ_ONLY_PLATFORM_DEFAULTS

    # Upstream verbatim parity for MACOS_SEATBELT_PTY_POLICY.
    upstream_base = Path(
        "/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/sandboxing/src/seatbelt_base_policy.sbpl"
    )
    if upstream_base.is_file():
        lines = upstream_base.read_bytes().decode("utf-8").replace("\r\n", "\n").split("\n")
        assert MACOS_SEATBELT_PTY_POLICY == "\n".join(lines[106:116]) + "\n"

    # Both consumers emit MACOS_SEATBELT_PTY_POLICY before MACOS_READ_ONLY_PLATFORM_DEFAULTS.
    sbpl = _seatbelt_profile(
        _restricted_policy(
            tmp_path,
            (FileSystemSandboxEntry(FileSystemPath.path(tmp_path), FileSystemAccessMode.WRITE),),
            include_minimal=True,
        ),
        daemon_socket_dirs=(),
    )
    assert sbpl.index(MACOS_SEATBELT_PTY_POLICY) < sbpl.index(MACOS_READ_ONLY_PLATFORM_DEFAULTS)
    assert sbpl.count('(literal "/dev/ptmx")') == 1
    assert sbpl.count('(allow file-ioctl (regex') == 1

    worker_path = Path(code_host.__file__).with_name("code_host_worker.py")
    ch_sbpl = code_host._build_macos_worker_seatbelt_profile(worker_path)
    assert ch_sbpl.index(MACOS_SEATBELT_PTY_POLICY) < ch_sbpl.index(MACOS_READ_ONLY_PLATFORM_DEFAULTS)
    assert ch_sbpl.count('(literal "/dev/ptmx")') == 1
    assert ch_sbpl.count('(allow file-ioctl (regex') == 1


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_real_seatbelt_pty_dedup_preserves_minimal_and_root_read_semantics(
    tmp_path: Path,
) -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    master_fd, slave_fd = pty.openpty()
    try:
        slave_name = os.ttyname(slave_fd)
        ws = tmp_path / "ws"
        ws.mkdir()

        minimal_sbpl = _seatbelt_profile(
            _restricted_policy(
                ws,
                (
                    *_python_read_entries(),
                    FileSystemSandboxEntry(FileSystemPath.path(ws), FileSystemAccessMode.WRITE),
                ),
                include_minimal=True,
            ),
            daemon_socket_dirs=(),
        )
        root_sbpl = _seatbelt_profile(
            _restricted_policy(
                ws,
                (
                    *_python_read_entries(),
                    FileSystemSandboxEntry(FileSystemPath.path(ws), FileSystemAccessMode.WRITE),
                ),
                root_read=True,
            ),
            daemon_socket_dirs=(),
        )

        def make_probe(*, expect_slave_write: bool) -> str:
            return f"""
import errno, fcntl, os, struct, termios
# /dev/ptmx remains openable/writable/ioctl-able via MACOS_SEATBELT_PTY_POLICY.
ptmx_fd = os.open("/dev/ptmx", os.O_RDWR | os.O_NOCTTY)
try:
    assert ptmx_fd >= 0
finally:
    os.close(ptmx_fd)

tty = {slave_name!r}
try:
    wfd = os.open(tty, os.O_WRONLY | os.O_NOCTTY)
except PermissionError as exc:
    assert not {expect_slave_write!r}, f"expected slave tty write allowed under :minimal, got {{exc!r}}"
    assert exc.errno == errno.EPERM
else:
    try:
        assert {expect_slave_write!r}, "expected slave tty write denied without pty extension"
    finally:
        os.close(wfd)

rfd = os.open(tty, os.O_RDONLY | os.O_NOCTTY)
try:
    winsz = fcntl.ioctl(rfd, termios.TIOCGWINSZ, struct.pack("HHHH", 0, 0, 0, 0))
    assert len(winsz) == 8
finally:
    os.close(rfd)
print("PTY_OK")
"""

        res_min = _run_seatbelt_python(minimal_sbpl, make_probe(expect_slave_write=True))
        assert res_min.returncode == 0, f"{res_min.stdout}\n{res_min.stderr}"
        assert res_min.stdout.strip() == "PTY_OK"

        res_root = _run_seatbelt_python(root_sbpl, make_probe(expect_slave_write=False))
        assert res_root.returncode == 0, f"{res_root.stdout}\n{res_root.stderr}"
        assert res_root.stdout.strip() == "PTY_OK"
    finally:
        os.close(master_fd)
        os.close(slave_fd)


# ---------------------------------------------------------------------------
# 2. Upstream require-all / require-not nested access policy model
# ---------------------------------------------------------------------------


def test_seatbelt_policy_supported_and_profile_shape_for_nested_reopen(
    tmp_path: Path,
) -> None:
    ws = tmp_path / "ws"
    parent = ws / "parent"
    child = parent / "child"
    secret = child / "secret"
    secret.mkdir(parents=True)

    # DENY parent + WRITE child + DENY grandchild
    nested_deny_policy = _restricted_policy(
        ws,
        (
            FileSystemSandboxEntry(FileSystemPath.path(ws), FileSystemAccessMode.WRITE),
            FileSystemSandboxEntry(FileSystemPath.path(parent), FileSystemAccessMode.DENY),
            FileSystemSandboxEntry(FileSystemPath.path(child), FileSystemAccessMode.WRITE),
            FileSystemSandboxEntry(FileSystemPath.path(secret), FileSystemAccessMode.DENY),
        ),
    )
    resolved = nested_deny_policy.resolve(cwd=ws)
    assert _seatbelt_policy_supported(resolved) is True
    from backend.sandbox.runner import _normalize_top_level_system_alias

    parent_lit = _normalize_top_level_system_alias(parent)
    child_lit = _normalize_top_level_system_alias(child)
    secret_lit = _normalize_top_level_system_alias(secret)
    sbpl = _seatbelt_profile(nested_deny_policy, daemon_socket_dirs=())
    assert "(allow file-write*\n(require-all " in sbpl
    assert f'(require-not (literal "{parent_lit}"))' in sbpl
    assert f'(require-not (subpath "{parent_lit}"))' in sbpl
    assert f'(require-not (literal "{secret_lit}"))' in sbpl
    assert f'(require-not (subpath "{secret_lit}"))' in sbpl
    # Depth-ordered: parent deny precedes child reopen, grandchild deny follows child reopen.
    idx_deny_parent = sbpl.index(f'(deny file-read* file-read-metadata (literal "{parent_lit}")')
    idx_allow_child = sbpl.index(f'(allow file-read* file-read-metadata\n(require-all (literal "{child_lit}")')
    idx_deny_secret = sbpl.index(f'(deny file-read* file-read-metadata (literal "{secret_lit}")')
    assert idx_deny_parent < idx_allow_child < idx_deny_secret

    # Nested symlink writable root stays rejected.
    ws_link = tmp_path / "ws_link"
    ws_link.symlink_to(ws)
    link_policy = _restricted_policy(
        ws_link,
        (FileSystemSandboxEntry(FileSystemPath.path(ws_link), FileSystemAccessMode.WRITE),),
    )
    assert _seatbelt_policy_supported(link_policy.resolve(cwd=ws)) is False

    # Standard policy without nested reopen keeps existing flat Phase 2 deny form.
    ro = ws / "ro"
    ro.mkdir()
    standard_policy = _restricted_policy(
        ws,
        (
            FileSystemSandboxEntry(FileSystemPath.path(ws), FileSystemAccessMode.WRITE),
            FileSystemSandboxEntry(FileSystemPath.path(ro), FileSystemAccessMode.READ),
        ),
    )
    std_sbpl = _seatbelt_profile(standard_policy, daemon_socket_dirs=())
    ro_lit = _normalize_top_level_system_alias(ro)
    assert f'(deny file-write* (literal "{ro_lit}") (subpath "{ro_lit}"))' in std_sbpl


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
@pytest.mark.parametrize("root_read", [False, True])
def test_real_seatbelt_unreadable_parent_does_not_override_narrower_child_write(
    tmp_path: Path, root_read: bool
) -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    ws = tmp_path / "ws"
    parent = ws / "parent"
    child = parent / "child"
    secret = child / "secret"
    real_link_secret = ws / "real_link_secret"
    link_secret = child / "link_secret"
    secret.mkdir(parents=True)
    real_link_secret.mkdir(parents=True)
    link_secret.symlink_to(real_link_secret)

    (ws / "top.txt").write_text("TOP", encoding="utf-8")
    (parent / "p.txt").write_text("PARENT", encoding="utf-8")
    (child / "c.txt").write_text("CHILD", encoding="utf-8")
    (secret / "s.txt").write_text("SECRET", encoding="utf-8")
    (real_link_secret / "tok.txt").write_text("TOKEN", encoding="utf-8")

    policy = _restricted_policy(
        ws,
        (
            *_python_read_entries(),
            FileSystemSandboxEntry(FileSystemPath.path(ws), FileSystemAccessMode.WRITE),
            FileSystemSandboxEntry(FileSystemPath.path(parent), FileSystemAccessMode.DENY),
            FileSystemSandboxEntry(FileSystemPath.path(child), FileSystemAccessMode.WRITE),
            FileSystemSandboxEntry(FileSystemPath.path(secret), FileSystemAccessMode.DENY),
            FileSystemSandboxEntry(FileSystemPath.path(link_secret), FileSystemAccessMode.DENY),
        ),
        include_minimal=not root_read,
        root_read=root_read,
    )
    sbpl = _seatbelt_profile(policy, daemon_socket_dirs=())

    probe = f"""
import os
from pathlib import Path

ws = Path({str(ws)!r})
parent = Path({str(parent)!r})
child = Path({str(child)!r})
secret = Path({str(secret)!r})
link_secret = Path({str(link_secret)!r})
real_link_secret = Path({str(real_link_secret)!r})

# Workspace outside denied parent remains readable and writable.
assert (ws / "top.txt").read_text(encoding="utf-8") == "TOP"
(ws / "top_new.txt").write_text("ok", encoding="utf-8")

# Denied parent blocks stat, listdir, read, and write.
for fn in (
    lambda: os.stat(parent),
    lambda: os.listdir(parent),
    lambda: (parent / "p.txt").read_text(encoding="utf-8"),
    lambda: (parent / "p_new.txt").write_text("bad", encoding="utf-8"),
):
    try:
        fn()
        raise SystemExit("UNEXPECTED_PARENT_ALLOW")
    except PermissionError:
        pass

# Narrower child WRITE grant survives: stat, listdir, read, and write succeed.
assert os.stat(child).st_mode > 0
assert "c.txt" in os.listdir(child)
assert (child / "c.txt").read_text(encoding="utf-8") == "CHILD"
(child / "c_new.txt").write_text("allowed", encoding="utf-8")

# Deeper unreadable grandchild and symlinked unreadable grandchild stay denied on both paths.
for denied_dir, denied_file in (
    (secret, secret / "s.txt"),
    (link_secret, link_secret / "tok.txt"),
    (real_link_secret, real_link_secret / "tok.txt"),
):
    for fn in (
        lambda d=denied_dir: os.stat(d),
        lambda f=denied_file: f.read_text(encoding="utf-8"),
        lambda d=denied_dir: (d / "bad.txt").write_text("bad", encoding="utf-8"),
    ):
        try:
            fn()
            raise SystemExit(f"UNEXPECTED_GRANDCHILD_ALLOW:{{denied_dir}}")
        except PermissionError:
            pass

# Renaming the child anchor directory is blocked to preserve grandchild carveouts.
try:
    os.rename(child, parent / "child_moved")
    raise SystemExit("UNEXPECTED_CHILD_RENAME")
except PermissionError:
    pass

print("NESTED_DENY_WRITE_OK")
"""
    res = _run_seatbelt_python(sbpl, probe)
    assert res.returncode == 0, f"{res.stdout}\n{res.stderr}"
    assert res.stdout.strip() == "NESTED_DENY_WRITE_OK"


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_real_seatbelt_write_ro_write_ro_and_deny_read_write_precedence(
    tmp_path: Path,
) -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    ws = tmp_path / "ws"
    ro = ws / "ro"
    w_child = ro / "w_child"
    ro2 = w_child / "ro2"
    ro2.mkdir(parents=True)
    (ws / ".git").mkdir()
    (ws / "root.txt").write_text("R", encoding="utf-8")
    (ro / "ro.txt").write_text("RO", encoding="utf-8")
    (w_child / "wc.txt").write_text("WC", encoding="utf-8")
    (ro2 / "ro2.txt").write_text("RO2", encoding="utf-8")

    # 1. WRITE -> READ -> WRITE -> READ (pure require-all/require-not write policy)
    wr_policy = _restricted_policy(
        ws,
        (
            *_python_read_entries(),
            FileSystemSandboxEntry(FileSystemPath.path(ws), FileSystemAccessMode.WRITE),
            FileSystemSandboxEntry(FileSystemPath.path(ro), FileSystemAccessMode.READ),
            FileSystemSandboxEntry(FileSystemPath.path(w_child), FileSystemAccessMode.WRITE),
            FileSystemSandboxEntry(FileSystemPath.path(ro2), FileSystemAccessMode.READ),
        ),
        include_minimal=True,
    )
    wr_sbpl = _seatbelt_profile(wr_policy, daemon_socket_dirs=())
    write_section = wr_sbpl.split("(allow file-write*", 1)[1].split("(deny mach-lookup", 1)[0]
    assert "(deny file-write*" not in write_section

    wr_probe = f"""
from pathlib import Path
ws = Path({str(ws)!r})
ro = Path({str(ro)!r})
wc = Path({str(w_child)!r})
ro2 = Path({str(ro2)!r})

(ws / "root_new.txt").write_text("ok", encoding="utf-8")
assert (ro / "ro.txt").read_text(encoding="utf-8") == "RO"
(wc / "wc_new.txt").write_text("ok", encoding="utf-8")
assert (ro2 / "ro2.txt").read_text(encoding="utf-8") == "RO2"

for bad in (ro / "ro_new.txt", ro2 / "ro2_new.txt", ws / ".git" / "config"):
    try:
        bad.write_text("bad", encoding="utf-8")
        raise SystemExit(f"UNEXPECTED_WRITE:{{bad}}")
    except PermissionError:
        pass
print("WRWR_OK")
"""
    res1 = _run_seatbelt_python(wr_sbpl, wr_probe)
    assert res1.returncode == 0, f"{res1.stdout}\n{res1.stderr}"
    assert res1.stdout.strip() == "WRWR_OK"

    # 2. DENY parent -> READ ro_child -> WRITE w_grandchild
    drw_parent = tmp_path / "drw"
    drw_ro = drw_parent / "ro_child"
    drw_w = drw_ro / "w_grandchild"
    drw_w.mkdir(parents=True)
    (drw_parent / "p.txt").write_text("P", encoding="utf-8")
    (drw_ro / "r.txt").write_text("R", encoding="utf-8")
    (drw_w / "w.txt").write_text("W", encoding="utf-8")

    drw_policy = _restricted_policy(
        drw_parent,
        (
            *_python_read_entries(),
            FileSystemSandboxEntry(FileSystemPath.path(drw_parent), FileSystemAccessMode.DENY),
            FileSystemSandboxEntry(FileSystemPath.path(drw_ro), FileSystemAccessMode.READ),
            FileSystemSandboxEntry(FileSystemPath.path(drw_w), FileSystemAccessMode.WRITE),
        ),
        include_minimal=True,
    )
    drw_sbpl = _seatbelt_profile(drw_policy, daemon_socket_dirs=())
    drw_probe = f"""
import os
from pathlib import Path
p = Path({str(drw_parent)!r})
r = Path({str(drw_ro)!r})
w = Path({str(drw_w)!r})

for fn in (
    lambda: os.stat(p),
    lambda: (p / "p.txt").read_text(encoding="utf-8"),
    lambda: (p / "bad.txt").write_text("bad", encoding="utf-8"),
    lambda: (r / "bad.txt").write_text("bad", encoding="utf-8"),
):
    try:
        fn()
        raise SystemExit("UNEXPECTED_DRW_ALLOW")
    except PermissionError:
        pass

assert (r / "r.txt").read_text(encoding="utf-8") == "R"
assert (w / "w.txt").read_text(encoding="utf-8") == "W"
(w / "w_new.txt").write_text("ok", encoding="utf-8")
print("DRW_OK")
"""
    res2 = _run_seatbelt_python(drw_sbpl, drw_probe)
    assert res2.returncode == 0, f"{res2.stdout}\n{res2.stderr}"
    assert res2.stdout.strip() == "DRW_OK"

    # 3. End-to-end SandboxRunner capability() + prepare_command() accepts & enforces nested reopen.
    runner_policy = _restricted_policy(
        drw_parent,
        (
            *_python_read_entries(),
            FileSystemSandboxEntry(FileSystemPath.path(drw_parent), FileSystemAccessMode.DENY),
            FileSystemSandboxEntry(FileSystemPath.path(drw_w), FileSystemAccessMode.WRITE),
        ),
        include_minimal=True,
    )
    sr = SandboxRunner(runner_policy)
    cap = sr.capability(cwd=drw_w)
    assert cap.available is True
    assert cap.backend == "seatbelt"
    cmd = shlex.join(
        [
            sys.executable,
            "-I",
            "-c",
            (
                f"from pathlib import Path; "
                f"Path({str(drw_w / 'runner.txt')!r}).write_text('ok', encoding='utf-8'); "
                f"print('RUNNER_OK')"
            ),
        ]
    )
    wrapped, cap2 = sr.prepare_command(cmd, cwd=drw_w)
    assert cap2.backend == "seatbelt"
    proc = subprocess.run(wrapped, cwd=drw_w, capture_output=True, text=True, check=False, timeout=20)
    assert proc.returncode == 0, f"{proc.stdout}\n{proc.stderr}"
    assert proc.stdout.strip() == "RUNNER_OK"
    assert (drw_w / "runner.txt").read_text(encoding="utf-8") == "ok"


# ---------------------------------------------------------------------------
# 3. code_host.py native C/Rust extension loading under tightened profile
# ---------------------------------------------------------------------------


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_code_host_loads_stdlib_and_venv_native_extensions_and_blocks_outside_dlopen(
    tmp_path: Path,
) -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    worker_path = Path(code_host.__file__).with_name("code_host_worker.py")
    profile = code_host._build_macos_worker_seatbelt_profile(worker_path)

    # Copy a real compiled .so outside read_roots to test file-map-executable directly.
    src_so = Path(
        "/Volumes/D/MiniCode/.venv/lib/python3.12/site-packages/regex/_regex.cpython-312-darwin.so"
    )
    if not src_so.is_file():
        pytest.skip(f"missing fixture extension: {src_so}")
    outside_dir = tmp_path / "outside_ext"
    outside_dir.mkdir()
    outside_so = outside_dir / "outside_copy.so"
    shutil.copy2(src_so, outside_so)

    # Grant file-read* ONLY (without file-map-executable) so the denial isolates
    # the tightened file-map-executable allowlist specifically.
    read_only_outside_profile = (
        profile
        + f'\n(allow file-read* (literal "{outside_dir}") (subpath "{outside_dir}"))\n'
    )

    # 1. Exact unmodified code_host profile loads all 31 stdlib + .venv native
    #    extensions (including PIL._imaging bundled .dylibs) and blocks outside dlopen.
    probe_exact = f"""
import ctypes, importlib, io

stdlib_exts = [
    "_json", "_hashlib", "_ssl", "_sqlite3", "zlib", "_ctypes",
    "math", "array", "_socket", "pyexpat", "_decimal", "_lzma", "_bz2", "_pickle",
]
venv_exts = [
    "pydantic_core._pydantic_core",
    "cryptography.hazmat.bindings._rust",
    "PIL._imaging",
    "regex._regex",
    "yaml._yaml",
    "zstandard.backend_c",
    "_cffi_backend",
    "psutil._psutil_osx",
    "uvloop.loop",
    "tree_sitter._binding",
    "tree_sitter_javascript._binding",
    "httptools.parser.parser",
    "jiter.jiter",
    "rpds.rpds",
    "websockets.speedups",
    "_watchdog_fsevents",
    "py_mini_racer",
]
for name in stdlib_exts + venv_exts:
    importlib.import_module(name)

# Exercise PIL._imaging + bundled .dylibs (libpng/zlib).
from PIL import Image
buf = io.BytesIO()
Image.new("RGB", (4, 4), (10, 20, 30)).save(buf, format="PNG")
assert buf.tell() > 0

try:
    ctypes.CDLL({str(outside_so)!r})
    raise SystemExit("UNEXPECTED_OUTSIDE_DLOPEN")
except OSError as exc:
    assert "not permitted" in str(exc).lower() or "blocked" in str(exc).lower(), str(exc)

print(f"CODE_HOST_EXTS_OK:{{len(stdlib_exts) + len(venv_exts)}}")
"""
    res = _run_seatbelt_python(profile, probe_exact)
    assert res.returncode == 0, f"{res.stdout}\n{res.stderr}"
    assert res.stdout.strip() == "CODE_HOST_EXTS_OK:31"

    # 2. Verify mmap(PROT_READ | PROT_EXEC) succeeds on a real .venv extension
    #    inside read_roots, and verify explicit (deny file-map-executable) blocks
    #    both dlopen and mmap(PROT_READ | PROT_EXEC) even when file-read* is granted.
    src_mmap_probe = f"""
import mmap
with open({str(src_so)!r}, "rb") as fh:
    m = mmap.mmap(fh.fileno(), 4096, prot=mmap.PROT_READ | mmap.PROT_EXEC)
    m.close()
print("SRC_MMAP_RX=ALLOW")
"""
    res_src = _run_seatbelt_python(profile, src_mmap_probe)
    assert res_src.returncode == 0, f"{res_src.stdout}\n{res_src.stderr}"
    assert res_src.stdout.strip() == "SRC_MMAP_RX=ALLOW"

    deny_exec_probe = f"""
import ctypes, errno, mmap
with open({str(outside_so)!r}, "rb") as fh:
    assert len(fh.read(4)) == 4
    try:
        m = mmap.mmap(fh.fileno(), 4096, prot=mmap.PROT_READ | mmap.PROT_EXEC)
    except PermissionError as exc:
        assert exc.errno == errno.EPERM
    else:
        m.close()
        raise SystemExit("UNEXPECTED_MMAP_RX_ALLOW")
try:
    ctypes.CDLL({str(outside_so)!r})
    raise SystemExit("UNEXPECTED_OUTSIDE_DLOPEN_WITH_DENY_MAP_EXEC")
except OSError:
    pass
print("DENY_MAP_EXEC_OK")
"""
    res_deny_exec = _run_seatbelt_python(
        read_only_outside_profile + f'\n(deny file-map-executable (subpath "{outside_dir}"))\n',
        deny_exec_probe,
    )
    assert res_deny_exec.returncode == 0, f"{res_deny_exec.stdout}\n{res_deny_exec.stderr}"
    assert res_deny_exec.stdout.strip() == "DENY_MAP_EXEC_OK"
