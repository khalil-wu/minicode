"""Focused unit and real Seatbelt parity tests for Batch 21 W2.

Covers:
1. ``backend/sandbox/runner.py`` nested-reopen edge case when
   ``root_write_baseline=True && has_nested_reopen=True``:
   - deduplicates the ``Path("/")`` write component (previously emitted twice,
     allowing the second ``Path("/")`` rule to bypass narrower writable roots'
     ``read_only_subpaths`` and ``protected_metadata_names``), and
   - excludes ``protected_metadata_names`` from the ``Path("/")`` write
     component even when the metadata path does not exist yet, while still
     allowing explicitly reopened subpaths (e.g. ``ws/.git/hooks: WRITE``).
2. ``backend/agent/code_host.py`` explicit ``(deny file-map-executable)``
   before system framework and ``read_roots`` allowlists so a readable
   ``.so``/``.dylib`` outside ``read_roots`` cannot be loaded via
   ``ctypes.CDLL`` / ``dlopen`` while all 31 stdlib and ``.venv`` native
   extensions continue to load under real ``/usr/bin/sandbox-exec``.
3. Upstream ``codex-rs/sandboxing/src`` sysctl / IPC / network / preferences
   mach-lookup parity invariants (skipped if the local upstream snapshot is
   absent).
"""
from __future__ import annotations

from pathlib import Path
import re
import shutil
import subprocess
import sys

import pytest

from backend.agent import code_host
from backend.sandbox.policy import (
    DEFAULT_PROTECTED_METADATA_NAMES,
    FileSystemAccessMode,
    FileSystemPath,
    FileSystemSandboxEntry,
    FileSystemSandboxPolicy,
    FileSystemSpecialPath,
    NetworkSandboxPolicy,
    PermissionProfile,
    ResolvedSandboxPolicy,
    SandboxEnforcement,
    SandboxPolicy,
    WritableRoot,
)
from backend.sandbox.runner import (
    MACOS_SEATBELT_EXECUTABLE,
    _macos_seatbelt_available,
    _seatbelt_policy_supported,
    _seatbelt_profile,
)
from backend.sandbox.seatbelt_defaults import (
    MACOS_SEATBELT_NETWORK_POLICY,
    MACOS_SEATBELT_PREFERENCES_POLICY,
)

_UPSTREAM_SANDBOXING_DIR = Path(
    "/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/sandboxing/src"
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


def _root_write_policy(
    workspace: Path,
    entries: tuple[FileSystemSandboxEntry, ...],
) -> SandboxPolicy:
    all_entries = (
        FileSystemSandboxEntry(
            FileSystemPath.special(FileSystemSpecialPath.ROOT),
            FileSystemAccessMode.WRITE,
        ),
        *entries,
    )
    return SandboxPolicy(
        workspace_root=workspace,
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(all_entries),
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


def _write_section(sbpl: str) -> str:
    return sbpl.split("(allow file-write*", 1)[1].split("\n)", 1)[0]


# ---------------------------------------------------------------------------
# 1. root_write_baseline=True && has_nested_reopen=True metadata exclusion
# ---------------------------------------------------------------------------


def test_root_write_nested_reopen_deduplicates_root_and_excludes_metadata(
    tmp_path: Path,
) -> None:
    parent = tmp_path / "parent"
    child = parent / "child"
    (child / ".git").mkdir(parents=True)

    policy = _root_write_policy(
        child,
        (
            FileSystemSandboxEntry(FileSystemPath.path(parent), FileSystemAccessMode.DENY),
            FileSystemSandboxEntry(FileSystemPath.path(child), FileSystemAccessMode.WRITE),
        ),
    )
    resolved = policy.resolve(cwd=child)
    assert resolved.root_write_baseline is True
    assert _seatbelt_policy_supported(resolved) is True

    from backend.sandbox.runner import _normalize_top_level_system_alias

    parent_lit = _normalize_top_level_system_alias(parent)
    child_lit = _normalize_top_level_system_alias(child)
    sbpl = _seatbelt_profile(policy, daemon_socket_dirs=())
    ws_block = _write_section(sbpl)
    # Exactly one Path("/") component so narrower writable roots' exclusions
    # cannot be bypassed by a duplicate root rule.
    assert ws_block.count('(subpath "/")') == 1
    assert f'(require-not (literal "{parent_lit}"))' in ws_block
    assert f'(require-not (subpath "{parent_lit}"))' in ws_block
    # Both existing (.git) and not-yet-existing protected metadata names are
    # excluded from the Path("/") component itself.
    root_comp = ws_block.split('(subpath "/")', 1)[1].split(f'(literal "{child_lit}")', 1)[0]
    for name in DEFAULT_PROTECTED_METADATA_NAMES:
        meta = child_lit / name
        assert f'(require-not (literal "{meta}"))' in root_comp
        assert f'(require-not (subpath "{meta}"))' in root_comp

    # Direct ResolvedSandboxPolicy with protected_metadata_names on Path("/").
    direct = ResolvedSandboxPolicy(
        enforcement=SandboxEnforcement.MANAGED,
        network=NetworkSandboxPolicy.RESTRICTED,
        root_access=FileSystemAccessMode.WRITE,
        full_disk_read=False,
        full_disk_write=False,
        include_platform_defaults=False,
        readable_roots=(),
        writable_roots=(
            WritableRoot(root=Path("/"), protected_metadata_names=(".git",)),
            WritableRoot(root=child, protected_metadata_names=(".git",)),
        ),
        unreadable_roots=(parent,),
    )
    direct_ws = _write_section(_seatbelt_profile(direct, daemon_socket_dirs=()))
    assert direct_ws.count('(subpath "/")') == 1
    assert r'(require-not (regex #"^/\.git(/.*)?$"))' in direct_ws
    assert f'(require-not (literal "{child_lit / ".git"}"))' in direct_ws
    assert f'(require-not (subpath "{child_lit / ".git"}"))' in direct_ws


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_real_seatbelt_root_write_nested_reopen_protects_workspace_metadata(
    tmp_path: Path,
) -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    # Case A: ROOT:WRITE, parent:DENY, ws(=parent/child):WRITE
    # Tests existing ws/.git AND not-yet-existing ws/.codex, plus sibling write.
    parent_a = tmp_path / "case_a_parent"
    ws_a = parent_a / "ws"
    (ws_a / ".git").mkdir(parents=True)
    (ws_a / ".git" / "config").write_text("[core]\n", encoding="utf-8")
    (parent_a / "secret.txt").write_text("SECRET", encoding="utf-8")
    sibling_a = tmp_path / "case_a_sibling"
    sibling_a.mkdir()

    policy_a = _root_write_policy(
        ws_a,
        (
            *_python_read_entries(),
            FileSystemSandboxEntry(FileSystemPath.path(parent_a), FileSystemAccessMode.DENY),
            FileSystemSandboxEntry(FileSystemPath.path(ws_a), FileSystemAccessMode.WRITE),
        ),
    )
    sbpl_a = _seatbelt_profile(policy_a, daemon_socket_dirs=())
    probe_a = f"""
import os
from pathlib import Path

parent = Path({str(parent_a)!r})
ws = Path({str(ws_a)!r})
sibling = Path({str(sibling_a)!r})

# Allowed writes: inside ws and outside denied parent.
(ws / "ok.txt").write_text("OK", encoding="utf-8")
(sibling / "sib.txt").write_text("SIB", encoding="utf-8")
assert (ws / ".git" / "config").read_text(encoding="utf-8") == "[core]\\n"

# Denied parent blocks stat, read, and write.
for fn in (
    lambda: os.stat(parent),
    lambda: (parent / "secret.txt").read_text(encoding="utf-8"),
    lambda: (parent / "bad.txt").write_text("BAD", encoding="utf-8"),
):
    try:
        fn()
        raise SystemExit("UNEXPECTED_PARENT_ALLOW")
    except PermissionError:
        pass

# Existing .git and non-existent .codex remain write-protected.
for fn in (
    lambda: (ws / ".git" / "config").write_text("HACK", encoding="utf-8"),
    lambda: (ws / ".git" / "new_hook").write_text("HACK", encoding="utf-8"),
    lambda: (ws / ".codex").mkdir(),
):
    try:
        fn()
        raise SystemExit("UNEXPECTED_METADATA_WRITE_A")
    except PermissionError:
        pass

print("CASE_A_OK")
"""
    res_a = _run_seatbelt_python(sbpl_a, probe_a)
    assert res_a.returncode == 0, f"{res_a.stdout}\n{res_a.stderr}"
    assert res_a.stdout.strip() == "CASE_A_OK"

    # Case B: ROOT:WRITE, ro_parent:READ, ws(=ro_parent/ws):WRITE, ws/.git/hooks:WRITE
    # Verifies explicit metadata subpath reopen survives while ws/.git/config stays denied.
    ro_b = tmp_path / "case_b_ro"
    ws_b = ro_b / "ws"
    hooks_b = ws_b / ".git" / "hooks"
    hooks_b.mkdir(parents=True)
    (ro_b / "ro.txt").write_text("RO", encoding="utf-8")
    (ws_b / ".git" / "config").write_text("[core]\n", encoding="utf-8")

    policy_b = _root_write_policy(
        ws_b,
        (
            *_python_read_entries(),
            FileSystemSandboxEntry(FileSystemPath.path(ro_b), FileSystemAccessMode.READ),
            FileSystemSandboxEntry(FileSystemPath.path(ws_b), FileSystemAccessMode.WRITE),
            FileSystemSandboxEntry(FileSystemPath.path(hooks_b), FileSystemAccessMode.WRITE),
        ),
    )
    sbpl_b = _seatbelt_profile(policy_b, daemon_socket_dirs=())
    probe_b = f"""
from pathlib import Path
ro = Path({str(ro_b)!r})
ws = Path({str(ws_b)!r})
hooks = Path({str(hooks_b)!r})

assert (ro / "ro.txt").read_text(encoding="utf-8") == "RO"
(ws / "ok.txt").write_text("OK", encoding="utf-8")
(hooks / "pre-commit").write_text("#!/bin/sh\\n", encoding="utf-8")

for bad in (ro / "bad.txt", ws / ".git" / "config"):
    try:
        bad.write_text("BAD", encoding="utf-8")
        raise SystemExit(f"UNEXPECTED_WRITE_B:{{bad}}")
    except PermissionError:
        pass
print("CASE_B_OK")
"""
    res_b = _run_seatbelt_python(sbpl_b, probe_b)
    assert res_b.returncode == 0, f"{res_b.stdout}\n{res_b.stderr}"
    assert res_b.stdout.strip() == "CASE_B_OK"

    # Case C: Sibling workspace with existing .git + separate nested deny/write tree
    # (specifically catches the prior duplicate Path("/") bypass bug).
    ws_c = tmp_path / "case_c_ws"
    (ws_c / ".git").mkdir(parents=True)
    (ws_c / ".git" / "config").write_text("[core]\n", encoding="utf-8")
    parent_c = tmp_path / "case_c_parent"
    child_c = parent_c / "child"
    child_c.mkdir(parents=True)
    (parent_c / "p.txt").write_text("P", encoding="utf-8")

    policy_c = _root_write_policy(
        ws_c,
        (
            *_python_read_entries(),
            FileSystemSandboxEntry(FileSystemPath.path(ws_c), FileSystemAccessMode.WRITE),
            FileSystemSandboxEntry(FileSystemPath.path(parent_c), FileSystemAccessMode.DENY),
            FileSystemSandboxEntry(FileSystemPath.path(child_c), FileSystemAccessMode.WRITE),
        ),
    )
    sbpl_c = _seatbelt_profile(policy_c, daemon_socket_dirs=())
    probe_c = f"""
import os
from pathlib import Path
ws = Path({str(ws_c)!r})
parent = Path({str(parent_c)!r})
child = Path({str(child_c)!r})

(ws / "ok.txt").write_text("OK", encoding="utf-8")
(child / "c.txt").write_text("C", encoding="utf-8")

for fn in (
    lambda: os.stat(parent),
    lambda: (parent / "p.txt").read_text(encoding="utf-8"),
    lambda: (ws / ".git" / "config").write_text("HACK", encoding="utf-8"),
    lambda: (ws / ".agents").mkdir(),
):
    try:
        fn()
        raise SystemExit("UNEXPECTED_BYPASS_C")
    except PermissionError:
        pass
print("CASE_C_OK")
"""
    res_c = _run_seatbelt_python(sbpl_c, probe_c)
    assert res_c.returncode == 0, f"{res_c.stdout}\n{res_c.stderr}"
    assert res_c.stdout.strip() == "CASE_C_OK"


# ---------------------------------------------------------------------------
# 2. code_host.py explicit (deny file-map-executable) outside read_roots
# ---------------------------------------------------------------------------


def test_code_host_profile_emits_explicit_deny_file_map_executable() -> None:
    worker_path = Path(code_host.__file__).with_name("code_host_worker.py")
    profile = code_host._build_macos_worker_seatbelt_profile(worker_path)
    deny_default_idx = profile.index("(deny default)")
    deny_exec_idx = profile.index("(deny file-map-executable)")
    first_allow_exec_idx = profile.index("(allow file-map-executable")
    assert deny_default_idx < deny_exec_idx < first_allow_exec_idx


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
def test_code_host_explicit_deny_file_map_executable_blocks_outside_so_and_dylib(
    tmp_path: Path,
) -> None:
    if not _macos_seatbelt_available():
        pytest.skip("sandbox-exec unavailable")

    src_so = Path(
        "/Volumes/D/MiniCode/.venv/lib/python3.12/site-packages/regex/_regex.cpython-312-darwin.so"
    )
    if not src_so.is_file():
        pytest.skip(f"missing fixture extension: {src_so}")
    pil_dylibs = sorted(
        Path("/Volumes/D/MiniCode/.venv/lib/python3.12/site-packages/PIL/.dylibs").glob("*.dylib")
    )
    if not pil_dylibs:
        pytest.skip("missing PIL bundled dylibs")

    outside_dir = tmp_path / "outside_exec"
    outside_dir.mkdir()
    outside_so = outside_dir / "copy.so"
    outside_dylib = outside_dir / "copy.dylib"
    shutil.copy2(src_so, outside_so)
    shutil.copy2(pil_dylibs[0], outside_dylib)

    worker_path = Path(code_host.__file__).with_name("code_host_worker.py")
    base_profile = code_host._build_macos_worker_seatbelt_profile(worker_path)
    # Explicitly grant file-read* on outside_dir ONLY (no file-map-executable).
    # Without explicit (deny file-map-executable), dyld on this macOS host
    # still allowed ctypes.CDLL() on both files.
    read_only_outside_profile = (
        base_profile
        + f'\n(allow file-read* (literal "{outside_dir}") (subpath "{outside_dir}"))\n'
    )

    probe = f"""
import ctypes, errno, importlib, io, mmap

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

# Exercise PIL._imaging bundled dylibs and system /usr/lib dylib.
from PIL import Image
buf = io.BytesIO()
Image.new("RGB", (4, 4), (10, 20, 30)).save(buf, format="PNG")
assert buf.tell() > 0
ctypes.CDLL("/usr/lib/libz.dylib")

# src_so inside read_roots still permits mmap(PROT_READ | PROT_EXEC).
with open({str(src_so)!r}, "rb") as fh:
    m = mmap.mmap(fh.fileno(), 4096, prot=mmap.PROT_READ | mmap.PROT_EXEC)
    m.close()

# Readable .so and .dylib outside read_roots stay readable, but mmap RX and dlopen are blocked.
for target in ({str(outside_so)!r}, {str(outside_dylib)!r}):
    with open(target, "rb") as fh:
        assert len(fh.read(4)) == 4
        try:
            m = mmap.mmap(fh.fileno(), 4096, prot=mmap.PROT_READ | mmap.PROT_EXEC)
        except PermissionError as exc:
            assert exc.errno == errno.EPERM
        else:
            m.close()
            raise SystemExit(f"UNEXPECTED_MMAP_RX:{{target}}")
    try:
        ctypes.CDLL(target)
        raise SystemExit(f"UNEXPECTED_DLOPEN:{{target}}")
    except OSError as exc:
        assert "sandbox blocked mmap" in str(exc).lower(), str(exc)

print(f"CODE_HOST_B21_OK:{{len(stdlib_exts) + len(venv_exts)}}")
"""
    res = _run_seatbelt_python(read_only_outside_profile, probe)
    assert res.returncode == 0, f"{res.stdout}\n{res.stderr}"
    assert res.stdout.strip() == "CODE_HOST_B21_OK:31"


# ---------------------------------------------------------------------------
# 3. Upstream codex-rs IPC / sysctl / network mach-lookup invariants
# ---------------------------------------------------------------------------


@pytest.mark.skipif(
    not _UPSTREAM_SANDBOXING_DIR.is_dir(),
    reason="upstream codex-rs snapshot not present",
)
def test_upstream_sysctl_ipc_network_and_preferences_mach_parity() -> None:
    defaults_text = (
        Path(__file__).resolve().parents[2] / "sandbox" / "seatbelt_defaults.py"
    ).read_text(encoding="utf-8")
    up_all = "".join(
        (_UPSTREAM_SANDBOXING_DIR / name).read_text(encoding="utf-8")
        for name in (
            "seatbelt_base_policy.sbpl",
            "seatbelt_read_only_platform_defaults.sbpl",
            "seatbelt_network_policy.sbpl",
            "seatbelt_preferences_policy.sbpl",
        )
    )
    for pat in (
        r'\(sysctl-name\s+"([^"]+)"\)',
        r'\(sysctl-name-prefix\s+"([^"]+)"\)',
        r'\(ipc-posix-name\s+"([^"]+)"\)',
        r'\(ipc-posix-name-prefix\s+"([^"]+)"\)',
        r'\(ipc-posix-name-regex\s+#"([^"]+)"\)',
    ):
        assert set(re.findall(pat, defaults_text)) == set(re.findall(pat, up_all))

    mach_pat = r'\((?:global|local)-name\s+"([^"]+)"\)'
    up_net = (_UPSTREAM_SANDBOXING_DIR / "seatbelt_network_policy.sbpl").read_text(
        encoding="utf-8"
    )
    up_prefs = (_UPSTREAM_SANDBOXING_DIR / "seatbelt_preferences_policy.sbpl").read_text(
        encoding="utf-8"
    )
    assert set(re.findall(mach_pat, MACOS_SEATBELT_NETWORK_POLICY)) == set(
        re.findall(mach_pat, up_net)
    )
    assert set(re.findall(mach_pat, MACOS_SEATBELT_PREFERENCES_POLICY)) == set(
        re.findall(mach_pat, up_prefs)
    )
