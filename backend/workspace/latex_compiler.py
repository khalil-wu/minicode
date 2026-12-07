"""Workspace LaTeX / Tectonic compilation to PDF with OS sandbox & multi-pass support."""
from __future__ import annotations

import asyncio
import glob
import gzip
import hashlib
import io
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any
import uuid

from backend.runtime_env import sanitized_subprocess_env
from backend.sandbox import (
    FileSystemAccessMode,
    FileSystemPath,
    FileSystemSandboxEntry,
    FileSystemSandboxPolicy,
    FileSystemSpecialPath,
    NetworkSandboxPolicy,
    PermissionProfile,
    SandboxPolicy,
    SandboxRunner,
    SandboxUnavailableError,
)
from backend.subprocesses import communicate, terminate_process_tree

_COMPILER_ORDER = ("tectonic", "xelatex", "pdflatex", "lualatex")
_TEXLIVE_ENGINES = frozenset({"pdflatex", "xelatex", "lualatex"})
_DIAG_FILE_LINE_RE = re.compile(r"^([^\s:][^:]*\.(?:tex|sty|cls|bib)):(\d+):\s*(.+)$")
_DIAG_LINE_PREFIX_RE = re.compile(r"^l\.(\d+)\s*(.*)$")
_LATEXMK_RUN_RE = re.compile(r"Run number (\d+) of rule\b")
_RERUN_PATTERNS = (
    "rerun to get cross-references right",
    "rerun to get outlines right",
    "rerun to get citations correct",
    "rerun to get the",
    "label(s) may have changed",
    "there were undefined references",
    "there were undefined citations",
    "table widths have changed",
    "please (re)run bibtex",
    "please (re)run biber",
    "rerun latex",
)
_AUX_SUFFIXES = (".aux", ".toc", ".lof", ".lot", ".out", ".bbl", ".bcf", ".nav", ".snm", ".idx", ".ind")
MAX_DIRECT_PASSES = 5
_SYNCTEX_BOX_RE = re.compile(
    r"^([\[\(vh])(\d+),(\d+)(?:,\d+)?:(-?\d+),(-?\d+):(-?\d+),(-?\d+),(-?\d+)\s*$"
)
_SYNCTEX_POINT_RE = re.compile(
    r"^([xkg\$])(\d+),(\d+)(?:,\d+)?:(-?\d+),(-?\d+)(?::(-?\d+))?\s*$"
)
_SYNCTEX_MAX_ENTRIES_PER_PAGE = 4000
_SYNCTEX_MAX_TOTAL_ENTRIES = 40000
_SYNCTEX_MAX_RAW_BYTES = 16 * 1024 * 1024
_SYNCTEX_SP_TO_PDF_PT = (72.0 / 72.27) / 65536.0

_KPSEWHICH_TREES_CACHE: dict[str, tuple[Path, ...]] = {}


def _known_tex_bin_dirs() -> list[str]:
    candidates: list[str] = ["/Library/TeX/texbin"]
    candidates.extend(sorted(glob.glob("/usr/local/texlive/*/bin/*"), reverse=True))
    home = Path.home()
    for cache_root in (
        home / ".cache" / "minicode-runtimes" / "minicode-texlive",
        home / ".cache" / "codex-runtimes" / "codex-texlive",
    ):
        candidates.extend(sorted(glob.glob(os.fspath(cache_root / "*" / "bin" / "*")), reverse=True))
    seen: set[str] = set()
    existing: list[str] = []
    for raw in candidates:
        norm = os.path.normpath(os.path.expanduser(raw))
        if norm not in seen and os.path.isdir(norm):
            seen.add(norm)
            existing.append(norm)
    return existing


def _tex_search_path(extra_dirs: list[str] | None = None) -> str:
    parts: list[str] = [*(extra_dirs or [])]
    current = os.environ.get("PATH", "")
    if current:
        parts.extend(current.split(os.pathsep))
    parts.extend(_known_tex_bin_dirs())
    seen: set[str] = set()
    deduped: list[str] = []
    for entry in parts:
        norm = os.path.normpath(os.path.expanduser(entry)) if entry else ""
        if norm and norm not in seen:
            seen.add(norm)
            deduped.append(norm)
    return os.pathsep.join(deduped)


def detect_latex_compiler(
    *,
    preferred_compiler: str | None = None,
    preferred_engine: str | None = None,
) -> tuple[str, str] | None:
    """Detect the preferred installed LaTeX compiler (`tectonic`, `xelatex`, `pdflatex`, `lualatex`)."""
    search_path = _tex_search_path()
    pref_comp = str(preferred_compiler or "").strip().lower()
    pref_eng = str(preferred_engine or "").strip().lower()

    if pref_comp == "tectonic":
        for env_key in ("MINICODE_TECTONIC_PATH", "CODEX_TECTONIC_PATH"):
            raw = os.environ.get(env_key, "").strip()
            if raw:
                p = Path(raw).expanduser()
                if p.is_file() and os.access(p, os.X_OK):
                    return "tectonic", str(p)
        resolved = shutil.which("tectonic", path=search_path)
        return ("tectonic", resolved) if resolved else None

    if pref_comp == "texlive" or pref_eng in _TEXLIVE_ENGINES:
        order = (pref_eng,) if pref_eng in _TEXLIVE_ENGINES else ("pdflatex", "xelatex", "lualatex")
        configured = os.environ.get("MINICODE_LATEX_COMPILER", "").strip()
        if configured and pref_eng not in _TEXLIVE_ENGINES:
            cfg_path = Path(configured).expanduser()
            resolved_path: Path | None = None
            if cfg_path.is_file() and os.access(cfg_path, os.X_OK):
                resolved_path = cfg_path
            else:
                found = shutil.which(configured, path=search_path)
                if found:
                    resolved_path = Path(found)
            if resolved_path is not None:
                lowered = resolved_path.name.lower()
                kind = next((c for c in ("xelatex", "pdflatex", "lualatex") if c in lowered), "")
                if kind:
                    return kind, str(resolved_path)
        for name in order:
            resolved = shutil.which(name, path=search_path)
            if resolved:
                return name, resolved
        return None

    configured = os.environ.get("MINICODE_LATEX_COMPILER", "").strip()
    if configured:
        cfg_path = Path(configured).expanduser()
        resolved_path = None
        if cfg_path.is_file() and os.access(cfg_path, os.X_OK):
            resolved_path = cfg_path
        else:
            found = shutil.which(configured, path=search_path)
            if found:
                resolved_path = Path(found)
        if resolved_path is not None:
            lowered = resolved_path.name.lower()
            kind = next((c for c in _COMPILER_ORDER if c in lowered), "tectonic")
            return kind, str(resolved_path)
    for name in _COMPILER_ORDER:
        resolved = shutil.which(name, path=search_path)
        if resolved:
            return name, resolved
    return None


def _detect_sibling_tool(executable: str, tool_name: str, *, search_path: str) -> str | None:
    exec_path = Path(executable)
    # If the configured executable does not exist on disk (e.g., mocked in unit tests),
    # do not silently substitute a real host tool like latexmk.
    if not exec_path.exists():
        return None
    for parent in dict.fromkeys((exec_path.parent, exec_path.resolve().parent)):
        candidate = parent / tool_name
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    found = shutil.which(tool_name, path=search_path)
    return str(found) if found else None


def parse_latex_diagnostics(log: str) -> list[dict[str, Any]]:
    """Extract concise file/line/message diagnostics from TeX compiler logs."""
    diagnostics: list[dict[str, Any]] = []
    seen: set[tuple[int | None, str]] = set()
    lines = (log or "").splitlines()
    for idx, raw in enumerate(lines):
        line = raw.strip()
        if not line:
            continue
        file_match = _DIAG_FILE_LINE_RE.match(line)
        if file_match:
            lineno = int(file_match.group(2))
            msg = file_match.group(3).strip()
            key = (lineno, msg)
            if key not in seen:
                seen.add(key)
                diagnostics.append({"file": file_match.group(1), "line": lineno, "message": msg, "severity": "error"})
        elif line.startswith("! "):
            msg = line[2:].strip()
            lineno = None
            if idx + 1 < len(lines):
                next_match = _DIAG_LINE_PREFIX_RE.match(lines[idx + 1].strip())
                if next_match:
                    lineno = int(next_match.group(1))
            key = (lineno, msg)
            if key not in seen:
                seen.add(key)
                diagnostics.append({"file": None, "line": lineno, "message": msg, "severity": "error"})
        elif line.lower().startswith("error:"):
            msg = line[6:].strip() or line
            key = (None, msg)
            if key not in seen:
                seen.add(key)
                diagnostics.append({"file": None, "line": None, "message": msg, "severity": "error"})
        if len(diagnostics) >= 50:
            break
    return diagnostics


def _has_unresolved_references(log: str) -> bool:
    lowered = (log or "").lower()
    return (
        "there were undefined references" in lowered
        or "there were undefined citations" in lowered
        or "rerun to get cross-references right" in lowered
        or "rerun to get citations correct" in lowered
    )


def _tex_log_needs_rerun(log: str) -> bool:
    lowered = (log or "").lower()
    return any(pattern in lowered for pattern in _RERUN_PATTERNS)


def _hash_aux_files(staging_path: Path, stem: str) -> str:
    digest = hashlib.sha256()
    for suffix in _AUX_SUFFIXES:
        candidate = staging_path / f"{stem}{suffix}"
        if candidate.is_file() and not candidate.is_symlink():
            try:
                digest.update(suffix.encode("ascii"))
                digest.update(b"\0")
                digest.update(candidate.read_bytes())
                digest.update(b"\0")
            except OSError:
                continue
    return digest.hexdigest()


def _is_safe_compiler_read_dir(candidate: Path, *, home_dir: Path, workspace_root: Path) -> bool:
    try:
        resolved = candidate.expanduser().resolve()
    except OSError:
        return False
    if not resolved.is_dir():
        return False
    # Never expose $HOME, filesystem root, /Users, /home, or shared temp directories.
    if resolved == home_dir or resolved in home_dir.parents:
        return False
    forbidden_roots = {
        Path("/"),
        Path("/Users"),
        Path("/home"),
        Path("/tmp"),
        Path("/private"),
        Path("/private/tmp"),
        Path("/var"),
        Path("/private/var"),
        Path("/var/tmp"),
        Path("/private/var/tmp"),
        Path("/var/folders"),
        Path("/private/var/folders"),
        Path("/Volumes"),
        Path(tempfile.gettempdir()).resolve(),
    }
    if resolved in forbidden_roots:
        return False
    # Never expose an ancestor directory outside the workspace (e.g. tmp_path parent).
    if workspace_root != resolved and resolved in workspace_root.parents:
        return False
    return True


def _tex_tree_root_for_bin(bin_dir: Path) -> Path:
    parent = bin_dir.parent
    if bin_dir.name == "bin":
        return parent
    if parent.name == "bin":
        return parent.parent
    return bin_dir


def _discover_kpsewhich_trees(kpsewhich_path: str | None, *, search_path: str) -> tuple[Path, ...]:
    if not kpsewhich_path or not Path(kpsewhich_path).is_file():
        return ()
    cached = _KPSEWHICH_TREES_CACHE.get(kpsewhich_path)
    if cached is not None:
        return cached
    env = sanitized_subprocess_env()
    env["PATH"] = search_path
    trees: list[Path] = []
    for var_name in ("TEXMFROOT", "TEXMFDIST", "TEXMFMAIN"):
        try:
            completed = subprocess.run(
                [kpsewhich_path, f"-var-value={var_name}"],
                env=env,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            continue
        if completed.returncode == 0:
            raw = (completed.stdout or "").strip().splitlines()
            if raw:
                candidate = Path(raw[-1].strip()).expanduser()
                if candidate.is_dir():
                    trees.append(candidate.resolve())
    result = tuple(dict.fromkeys(trees))
    _KPSEWHICH_TREES_CACHE[kpsewhich_path] = result
    return result


def _collect_latex_sandbox_read_paths(
    *,
    executable: str,
    workspace_root: Path,
    search_path: str,
    extra_tools: tuple[str | None, ...] = (),
) -> tuple[list[Path], list[Path]]:
    """Return `(read_dirs, read_files)` required for compiler execution without exposing host files."""
    home_dir = Path.home().resolve()
    raw_dirs: list[Path] = []
    raw_files: list[Path] = []

    def _add_tool(tool_path: str | None) -> None:
        if not tool_path:
            return
        p = Path(tool_path).expanduser()
        if not p.exists():
            return
        resolved = p.resolve()
        # Always allow the specific executable file itself (supports hermetic test binaries in tmp).
        if resolved.is_file():
            raw_files.append(resolved)
        if p.is_symlink():
            raw_files.append(p)
        for candidate_dir in (p.parent, resolved.parent, _tex_tree_root_for_bin(resolved.parent)):
            if _is_safe_compiler_read_dir(candidate_dir, home_dir=home_dir, workspace_root=workspace_root):
                raw_dirs.append(candidate_dir.resolve())

    _add_tool(executable)
    for tool in extra_tools:
        _add_tool(tool)
    for tool_name in ("latexmk", "pdflatex", "xelatex", "lualatex", "kpsewhich", "bibtex", "biber", "perl"):
        _add_tool(shutil.which(tool_name, path=search_path))

    kpsewhich = shutil.which("kpsewhich", path=search_path)
    for tree in _discover_kpsewhich_trees(kpsewhich, search_path=search_path):
        if _is_safe_compiler_read_dir(tree, home_dir=home_dir, workspace_root=workspace_root):
            raw_dirs.append(tree)

    standard_candidates: list[Path] = [
        Path("/usr/local/texlive"),
        Path("/Library/TeX"),
        Path("/Library/TeX/texbin"),
        Path(home_dir / ".cache" / "minicode-runtimes" / "minicode-texlive"),
        Path(home_dir / ".cache" / "codex-runtimes" / "codex-texlive"),
    ]
    if sys.platform == "darwin":
        standard_candidates.extend(
            [
                Path("/System/Library/Perl"),
                Path("/opt/homebrew/opt"),
                Path("/opt/homebrew/Cellar"),
            ]
        )
    for std_dir in standard_candidates:
        if _is_safe_compiler_read_dir(std_dir, home_dir=home_dir, workspace_root=workspace_root):
            raw_dirs.append(std_dir.resolve())

    dedup_dirs = list(dict.fromkeys(raw_dirs))
    dedup_files = [
        f for f in dict.fromkeys(raw_files)
        if not any(f == d or d in f.parents for d in dedup_dirs)
    ]
    return dedup_dirs, dedup_files


def _build_latex_sandbox_policy(
    *,
    workspace_root: Path,
    staging_path: Path,
    executable: str,
    env: dict[str, str],
    search_path: str,
    extra_tools: tuple[str | None, ...] = (),
) -> SandboxPolicy:
    """Build a Codex-parity restricted filesystem sandbox policy for LaTeX compilation."""
    root = workspace_root.resolve()
    staging = staging_path.resolve()
    read_dirs, read_files = _collect_latex_sandbox_read_paths(
        executable=executable,
        workspace_root=root,
        search_path=search_path,
        extra_tools=extra_tools,
    )
    entries: list[FileSystemSandboxEntry] = [
        FileSystemSandboxEntry(
            FileSystemPath.special(
                FileSystemSpecialPath.ROOT if sys.platform == "win32" else FileSystemSpecialPath.MINIMAL
            ),
            FileSystemAccessMode.READ,
        ),
        FileSystemSandboxEntry(FileSystemPath.path(root), FileSystemAccessMode.READ),
        FileSystemSandboxEntry(FileSystemPath.path(staging), FileSystemAccessMode.WRITE),
    ]
    for read_dir in read_dirs:
        entries.append(FileSystemSandboxEntry(FileSystemPath.path(read_dir), FileSystemAccessMode.READ))
    for read_file in read_files:
        entries.append(FileSystemSandboxEntry(FileSystemPath.path(read_file), FileSystemAccessMode.READ))

    if sys.platform != "win32":
        # Explicitly deny sensitive host account files that minimal POSIX defaults may allow
        # so TeX primitives like \input{/etc/passwd} or \openin=/etc/passwd can never read them.
        deny_candidates = (
            "/etc/passwd",
            "/private/etc/passwd",
            "/etc/master.passwd",
            "/private/etc/master.passwd",
            "/etc/shadow",
            "/private/etc/shadow",
        )
        seen_denies: set[Path] = set()
        for raw_deny in deny_candidates:
            p = Path(raw_deny)
            try:
                resolved_deny = p.resolve()
            except OSError:
                continue
            if resolved_deny.exists() and resolved_deny not in seen_denies:
                seen_denies.add(resolved_deny)
                entries.append(
                    FileSystemSandboxEntry(FileSystemPath.path(resolved_deny), FileSystemAccessMode.DENY)
                )

    profile = PermissionProfile.managed(
        FileSystemSandboxPolicy.restricted(entries),
        network=NetworkSandboxPolicy.RESTRICTED,
    )
    return SandboxPolicy(
        workspace_root=root,
        permission_profile=profile,
        captured_env=dict(env),
        protect_workspace_metadata=False,
    )


async def _run_sandboxed_latex_command(
    *,
    argv: list[str],
    cwd: Path,
    policy: SandboxPolicy,
    timeout_seconds: float,
) -> tuple[int, str, str]:
    runner = SandboxRunner(policy)
    capability = runner.capability(cwd=cwd)
    if not capability.available or not capability.filesystem_isolated:
        raise SandboxUnavailableError(
            capability.reason or f"LaTeX sandbox backend '{capability.backend}' cannot isolate filesystem access"
        )
    process = await runner.spawn_interactive(
        argv,
        cwd=cwd,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout_bytes, stderr_bytes = await communicate(process, timeout=timeout_seconds)
    except asyncio.CancelledError:
        await runner.terminate(process)
        raise
    except Exception:
        await runner.terminate(process)
        raise
    finally:
        await runner.cleanup()
    rc = process.returncode if process.returncode is not None else 1
    return (
        rc,
        stdout_bytes.decode("utf-8", errors="replace"),
        stderr_bytes.decode("utf-8", errors="replace"),
    )


def _read_final_tex_log(staging_path: Path, stem: str, fallback: str) -> str:
    log_file = staging_path / f"{stem}.log"
    if log_file.is_file() and not log_file.is_symlink():
        try:
            text = log_file.read_text(encoding="utf-8", errors="replace").strip()
            if text:
                return text
        except OSError:
            pass
    return fallback


def _resolve_synctex_workspace_path(
    raw_path: str,
    *,
    workspace_root: Path,
    source_dir: Path,
) -> str | None:
    cleaned = str(raw_path or "").strip()
    if not cleaned:
        return None
    # Normalize `/./` segments emitted by TeX engines before resolving.
    normalized = cleaned.replace("\\", "/")
    candidate_paths: list[Path] = []
    p = Path(normalized)
    if p.is_absolute():
        candidate_paths.append(p)
    else:
        candidate_paths.append(source_dir / p)
        candidate_paths.append(workspace_root / p)
    for base_candidate in list(candidate_paths):
        if base_candidate.suffix == "":
            candidate_paths.append(base_candidate.with_suffix(".tex"))

    for cand in candidate_paths:
        try:
            resolved = cand.resolve()
        except OSError:
            continue
        if resolved != workspace_root and workspace_root not in resolved.parents:
            continue
        if resolved.is_file():
            try:
                return str(resolved.relative_to(workspace_root)).replace("\\", "/")
            except ValueError:
                continue
    return None


_SYNCTEX_MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024  # 64 MiB strict ceiling
_SYNCTEX_DECOMPRESS_CHUNK_BYTES = 64 * 1024


def _decompress_synctex_bounded(raw_bytes: bytes, *, max_bytes: int = _SYNCTEX_MAX_DECOMPRESSED_BYTES) -> bytes | None:
    """Stream-decompress gzip SyncTeX payload with a strict byte ceiling before loading into memory."""
    buf = bytearray()
    try:
        with gzip.GzipFile(fileobj=io.BytesIO(raw_bytes), mode="rb") as gz:
            while True:
                remaining = max_bytes - len(buf)
                chunk = gz.read(min(_SYNCTEX_DECOMPRESS_CHUNK_BYTES, remaining + 1))
                if not chunk:
                    break
                buf.extend(chunk)
                if len(buf) > max_bytes:
                    return None
    except (OSError, EOFError, ValueError):
        return None
    return bytes(buf)


def parse_synctex_bytes(
    raw_bytes: bytes,
    *,
    workspace_root: Path,
    source_dir: Path,
    main_relative_path: str,
) -> dict[str, Any] | None:
    """Parse SyncTeX (.synctex / .synctex.gz) bytes into a compact workspace-scoped source map."""
    if not raw_bytes or len(raw_bytes) > _SYNCTEX_MAX_RAW_BYTES:
        return None
    payload = raw_bytes
    if raw_bytes[:2] == b"\x1f\x8b":
        decompressed = _decompress_synctex_bounded(raw_bytes, max_bytes=_SYNCTEX_MAX_DECOMPRESSED_BYTES)
        if decompressed is None:
            return None
        payload = decompressed
    text = payload.decode("utf-8", errors="replace")

    root = workspace_root.resolve()
    src_dir = source_dir.resolve()
    files: list[str] = []
    file_to_index: dict[str, int] = {}
    tag_to_file_index: dict[int, int] = {}

    def register_file(rel_path: str) -> int:
        existing = file_to_index.get(rel_path)
        if existing is not None:
            return existing
        idx = len(files)
        files.append(rel_path)
        file_to_index[rel_path] = idx
        return idx

    unit = 1.0
    magnification = 1000.0
    x_offset = 0.0
    y_offset = 0.0
    current_page: int | None = None
    pages: dict[str, list[dict[str, Any]]] = {}
    seen_per_page: dict[str, set[tuple[int, int, int, int, int, int]]] = {}
    total_entries = 0

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("Input:"):
            parts = line.split(":", 2)
            if len(parts) == 3:
                try:
                    tag = int(parts[1])
                except ValueError:
                    continue
                rel = _resolve_synctex_workspace_path(parts[2], workspace_root=root, source_dir=src_dir)
                if rel is not None:
                    tag_to_file_index[tag] = register_file(rel)
            continue
        if line.startswith("Unit:"):
            try:
                parsed_unit = float(line.split(":", 1)[1].strip())
                if parsed_unit > 0:
                    unit = parsed_unit
            except ValueError:
                pass
            continue
        if line.startswith("Magnification:"):
            try:
                parsed_mag = float(line.split(":", 1)[1].strip())
                if parsed_mag > 0:
                    magnification = parsed_mag
            except ValueError:
                pass
            continue
        if line.startswith("X Offset:"):
            try:
                x_offset = float(line.split(":", 1)[1].strip())
            except ValueError:
                pass
            continue
        if line.startswith("Y Offset:"):
            try:
                y_offset = float(line.split(":", 1)[1].strip())
            except ValueError:
                pass
            continue
        if line.startswith("{"):
            try:
                page_num = int(line[1:])
                if page_num > 0:
                    current_page = page_num
            except ValueError:
                pass
            continue
        if line.startswith("}"):
            current_page = None
            continue
        if current_page is None or total_entries >= _SYNCTEX_MAX_TOTAL_ENTRIES:
            continue

        scale = unit * (magnification / 1000.0) * _SYNCTEX_SP_TO_PDF_PT
        box_match = _SYNCTEX_BOX_RE.match(line)
        if box_match:
            tag = int(box_match.group(2))
            src_line = int(box_match.group(3))
            if src_line <= 0 or tag not in tag_to_file_index:
                continue
            h_val = float(box_match.group(4))
            v_val = float(box_match.group(5))
            w_val = float(box_match.group(6))
            height_val = float(box_match.group(7))
            depth_val = float(box_match.group(8))
            x_pt = round((h_val + x_offset) * scale, 2)
            y_pt = round((v_val - height_val + y_offset) * scale, 2)
            w_pt = round(max(1.0, abs(w_val) * scale), 2)
            h_pt = round(max(6.0, abs(height_val + depth_val) * scale), 2)
            file_idx = tag_to_file_index[tag]
        else:
            point_match = _SYNCTEX_POINT_RE.match(line)
            if not point_match:
                continue
            tag = int(point_match.group(2))
            src_line = int(point_match.group(3))
            if src_line <= 0 or tag not in tag_to_file_index:
                continue
            h_val = float(point_match.group(4))
            v_val = float(point_match.group(5))
            w_val = float(point_match.group(6)) if point_match.group(6) is not None else 0.0
            x_pt = round((h_val + x_offset) * scale, 2)
            y_pt = round((v_val + y_offset) * scale - 10.0, 2)
            w_pt = round(max(6.0, abs(w_val) * scale), 2)
            h_pt = 12.0
            file_idx = tag_to_file_index[tag]

        page_key = str(current_page)
        page_entries = pages.setdefault(page_key, [])
        if len(page_entries) >= _SYNCTEX_MAX_ENTRIES_PER_PAGE:
            continue
        dedup_set = seen_per_page.setdefault(page_key, set())
        dedup_key = (file_idx, src_line, int(round(x_pt)), int(round(y_pt)), int(round(w_pt)), int(round(h_pt)))
        if dedup_key in dedup_set:
            continue
        dedup_set.add(dedup_key)
        page_entries.append({
            "file": file_idx,
            "line": src_line,
            "x": x_pt,
            "y": y_pt,
            "w": w_pt,
            "h": h_pt,
        })
        total_entries += 1

    if total_entries == 0:
        return None

    return {
        "version": 1,
        "root": "",
        "main_file": main_relative_path,
        "files": files,
        "pages": pages,
    }


def _extract_synctex_source_map(
    staging_path: Path,
    source_dir: Path,
    stem: str,
    *,
    workspace_root: Path,
    main_relative_path: str,
) -> dict[str, Any] | None:
    candidates = (
        staging_path / f"{stem}.synctex.gz",
        staging_path / f"{stem}.synctex",
        source_dir / f"{stem}.synctex.gz",
        source_dir / f"{stem}.synctex",
    )
    for cand in candidates:
        if not cand.is_file() or cand.is_symlink():
            continue
        try:
            with cand.open("rb") as fh:
                raw = fh.read(_SYNCTEX_MAX_RAW_BYTES + 1)
        except OSError:
            continue
        if len(raw) > _SYNCTEX_MAX_RAW_BYTES:
            continue
        parsed = parse_synctex_bytes(
            raw,
            workspace_root=workspace_root,
            source_dir=source_dir,
            main_relative_path=main_relative_path,
        )
        if parsed is not None:
            return parsed
    return None


async def compile_latex_file(
    workspace_root: Path,
    relative_path: str,
    *,
    timeout_seconds: float = 60.0,
    compiler: str | None = None,
    engine: str | None = None,
) -> dict[str, Any]:
    """Compile a workspace `.tex` file to a sibling `.pdf` inside an OS filesystem sandbox."""
    root = Path(workspace_root).resolve()
    raw_rel = str(relative_path or "").strip().replace("\\", "/")
    if not raw_rel:
        raise ValueError("path is required")
    target = (root / raw_rel).resolve()
    if target != root and root not in target.parents:
        raise ValueError("Path is outside workspace root.")
    if target.suffix.lower() != ".tex":
        raise ValueError("Only .tex files are supported.")
    if target.name.startswith("-") or target.stem.startswith("-") or "\x00" in target.name:
        raise ValueError("Invalid LaTeX filename: filenames starting with '-' are not allowed.")
    if not target.is_file():
        raise ValueError(f"LaTeX source file not found: {raw_rel}")

    compile_id = uuid.uuid4().hex
    main_relative_path = str(target.relative_to(root)).replace("\\", "/")
    if compiler is None and engine is None:
        detected = detect_latex_compiler()
    else:
        detected = detect_latex_compiler(preferred_compiler=compiler, preferred_engine=engine)
    if detected is None:
        return {
            "ok": False,
            "compile_id": compile_id,
            "compiler": None,
            "pdf_path": None,
            "relative_pdf_path": None,
            "source_map": None,
            "diagnostics": [],
            "log": "",
            "error": "未检测到 Tectonic / XeLaTeX / pdfLaTeX 编译器，请先安装 tectonic 或 TeX Live。",
        }

    pdf_target = target.with_suffix(".pdf")
    if pdf_target.is_symlink():
        raise ValueError("Refusing to overwrite symlinked PDF output.")
    pre_mtime = pdf_target.stat().st_mtime_ns if pdf_target.is_file() else None

    kind, executable = detected
    source_dir = target.parent
    exec_parent = str(Path(executable).parent)
    search_path = _tex_search_path([exec_parent])

    with tempfile.TemporaryDirectory(prefix="minicode-latex-") as staging_dir:
        staging_path = Path(staging_dir).resolve()
        tex_home = staging_path / "home"
        tex_cache = staging_path / "tex-cache"
        tex_home.mkdir(exist_ok=True)
        tex_cache.mkdir(exist_ok=True)

        env = sanitized_subprocess_env()
        env["PATH"] = search_path
        env["TMPDIR"] = str(staging_path)
        env["TMP"] = str(staging_path)
        env["TEMP"] = str(staging_path)

        latexmk_path: str | None = None
        bibtex_path: str | None = None
        biber_path: str | None = None
        if kind == "tectonic":
            env["TECTONIC_UNTRUSTED_MODE"] = "1"
            env["TECTONIC_CACHE_DIR"] = str(tex_cache)
            env["XDG_CACHE_HOME"] = str(tex_cache)
        else:
            # Harden XeLaTeX/pdfLaTeX/LuaLaTeX inside the OS sandbox:
            # disable shell-escape, restrict writes to staging dir, isolate TeX caches,
            # and apply paranoid openin when compiling from workspace root.
            env.update(
                {
                    "HOME": str(tex_home),
                    "USERPROFILE": str(tex_home),
                    "TEXMFHOME": str(tex_home / "texmf"),
                    "TEXMFCONFIG": str(tex_home / "texmf-config"),
                    "TEXMFVAR": str(tex_cache),
                    "TEXMFCACHE": str(tex_cache),
                    "openout_any": "p",
                    "openin_any": "p",
                    "shell_escape": "f",
                    "shell_escape_commands": "",
                    "TEXINPUTS": f"{source_dir}{os.pathsep}{root}{os.pathsep}",
                    "BIBINPUTS": f"{source_dir}{os.pathsep}{root}{os.pathsep}",
                    "BSTINPUTS": f"{source_dir}{os.pathsep}{root}{os.pathsep}",
                }
            )
            latexmk_path = _detect_sibling_tool(executable, "latexmk", search_path=search_path)
            bibtex_path = _detect_sibling_tool(executable, "bibtex", search_path=search_path)
            biber_path = _detect_sibling_tool(executable, "biber", search_path=search_path)

        policy = _build_latex_sandbox_policy(
            workspace_root=root,
            staging_path=staging_path,
            executable=executable,
            env=env,
            search_path=search_path,
            extra_tools=(latexmk_path, bibtex_path, biber_path),
        )

        deadline = time.monotonic() + max(0.1, float(timeout_seconds))
        returncode = 1
        combined_log = ""
        passes = 1
        runner_mode = kind

        try:
            if kind == "tectonic":
                argv = [
                    executable,
                    "-X",
                    "compile",
                    "--outdir",
                    str(staging_path),
                    "--outfmt",
                    "pdf",
                    "--synctex",
                    "--print",
                    "--untrusted",
                    "--",
                    target.name,
                ]
                returncode, stdout_text, stderr_text = await _run_sandboxed_latex_command(
                    argv=argv,
                    cwd=source_dir,
                    policy=policy,
                    timeout_seconds=max(0.1, deadline - time.monotonic()),
                )
                combined_log = "\n".join(part for part in (stdout_text.strip(), stderr_text.strip()) if part)
            elif latexmk_path is not None:
                runner_mode = "latexmk"
                engine_flag = {
                    "pdflatex": "-pdf",
                    "xelatex": "-xelatex",
                    "lualatex": "-lualatex",
                }[kind]
                engine_cmd = (
                    f"{shlex.quote(executable)} -no-shell-escape -interaction=nonstopmode "
                    f"-halt-on-error -file-line-error -synctex=1 %O -- %S"
                )
                argv = [
                    latexmk_path,
                    "-norc",
                    engine_flag,
                    f"-{kind}={engine_cmd}",
                    "-interaction=nonstopmode",
                    "-halt-on-error",
                    "-file-line-error",
                    "-no-shell-escape",
                    "-recorder",
                    "-synctex=1",
                    f"-outdir={staging_path}",
                    target.name,
                ]
                returncode, stdout_text, stderr_text = await _run_sandboxed_latex_command(
                    argv=argv,
                    cwd=source_dir,
                    policy=policy,
                    timeout_seconds=max(0.1, deadline - time.monotonic()),
                )
                raw_output = "\n".join(part for part in (stdout_text.strip(), stderr_text.strip()) if part)
                run_numbers = [int(m.group(1)) for m in _LATEXMK_RUN_RE.finditer(raw_output)]
                passes = max(run_numbers) if run_numbers else 1
                combined_log = (
                    _read_final_tex_log(staging_path, target.stem, raw_output)
                    if returncode == 0
                    else raw_output
                )
            else:
                runner_mode = "direct-multipass"
                prev_aux_hash = ""
                bib_ran_for_aux = ""
                passes = 0
                last_output = ""
                for pass_idx in range(1, MAX_DIRECT_PASSES + 1):
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError("LaTeX compilation timed out across multi-pass execution")
                    argv = [
                        executable,
                        "-no-shell-escape",
                        "-interaction=nonstopmode",
                        "-halt-on-error",
                        "-file-line-error",
                        "-synctex=1",
                        "-output-directory",
                        str(staging_path),
                        "--",
                        target.name,
                    ]
                    returncode, stdout_text, stderr_text = await _run_sandboxed_latex_command(
                        argv=argv,
                        cwd=source_dir,
                        policy=policy,
                        timeout_seconds=remaining,
                    )
                    passes = pass_idx
                    last_output = "\n".join(part for part in (stdout_text.strip(), stderr_text.strip()) if part)
                    if returncode != 0:
                        break

                    aux_hash = _hash_aux_files(staging_path, target.stem)
                    pass_log = _read_final_tex_log(staging_path, target.stem, last_output)
                    ran_bib = False

                    bcf_path = staging_path / f"{target.stem}.bcf"
                    aux_path = staging_path / f"{target.stem}.aux"
                    if bcf_path.is_file() and biber_path and bib_ran_for_aux != aux_hash:
                        bib_remaining = deadline - time.monotonic()
                        if bib_remaining > 0:
                            await _run_sandboxed_latex_command(
                                argv=[biber_path, "--", target.stem],
                                cwd=staging_path,
                                policy=policy,
                                timeout_seconds=bib_remaining,
                            )
                            bib_ran_for_aux = aux_hash
                            ran_bib = True
                    elif aux_path.is_file() and bibtex_path and bib_ran_for_aux != aux_hash:
                        try:
                            aux_text = aux_path.read_text(encoding="utf-8", errors="replace")
                        except OSError:
                            aux_text = ""
                        if "\\bibdata{" in aux_text:
                            bib_remaining = deadline - time.monotonic()
                            if bib_remaining > 0:
                                await _run_sandboxed_latex_command(
                                    argv=[bibtex_path, "--", target.stem],
                                    cwd=staging_path,
                                    policy=policy,
                                    timeout_seconds=bib_remaining,
                                )
                                bib_ran_for_aux = aux_hash
                                ran_bib = True

                    needs_rerun = _tex_log_needs_rerun(pass_log)
                    if ran_bib:
                        prev_aux_hash = aux_hash
                        continue
                    if not needs_rerun:
                        break
                    if pass_idx > 1 and aux_hash == prev_aux_hash:
                        break
                    prev_aux_hash = aux_hash

                combined_log = (
                    _read_final_tex_log(staging_path, target.stem, last_output)
                    if returncode == 0
                    else last_output
                )
        except asyncio.CancelledError:
            raise
        except SandboxUnavailableError as exc:
            return {
                "ok": False,
                "compile_id": compile_id,
                "compiler": kind,
                "pdf_path": None,
                "relative_pdf_path": None,
                "source_map": None,
                "diagnostics": [],
                "log": "",
                "error": f"LaTeX 编译沙箱不可用: {exc}",
            }
        except Exception as exc:
            return {
                "ok": False,
                "compile_id": compile_id,
                "compiler": kind,
                "pdf_path": None,
                "relative_pdf_path": None,
                "source_map": None,
                "diagnostics": [],
                "log": "",
                "error": f"LaTeX 编译中断或超时: {exc}",
            }

        diagnostics = parse_latex_diagnostics(combined_log)

        staged_pdf = staging_path / f"{target.stem}.pdf"
        produced_pdf = False
        source_map: dict[str, Any] | None = None
        if returncode == 0:
            if staged_pdf.is_symlink():
                raise ValueError("Refusing to copy symlinked PDF output.")
            if staged_pdf.is_file():
                if pdf_target.is_symlink():
                    raise ValueError("Refusing to overwrite symlinked PDF output.")
                tmp_fd, tmp_name = tempfile.mkstemp(
                    prefix=f".{target.stem}.",
                    suffix=".pdf.tmp",
                    dir=str(source_dir),
                )
                tmp_pdf = Path(tmp_name)
                try:
                    with os.fdopen(tmp_fd, "wb") as out_fh, staged_pdf.open("rb") as in_fh:
                        shutil.copyfileobj(in_fh, out_fh)
                    if pdf_target.is_symlink():
                        raise ValueError("Refusing to overwrite symlinked PDF output.")
                    os.replace(tmp_pdf, pdf_target)
                except Exception:
                    try:
                        tmp_pdf.unlink(missing_ok=True)
                    except OSError:
                        pass
                    raise
                produced_pdf = True
            elif not pdf_target.is_symlink() and pdf_target.is_file() and pdf_target.stat().st_mtime_ns != pre_mtime:
                produced_pdf = True

            if produced_pdf:
                source_map = _extract_synctex_source_map(
                    staging_path,
                    source_dir,
                    target.stem,
                    workspace_root=root,
                    main_relative_path=main_relative_path,
                )

        if returncode != 0 or not produced_pdf:
            first_diag = diagnostics[0]["message"] if diagnostics else ""
            return {
                "ok": False,
                "compile_id": compile_id,
                "compiler": kind,
                "runner": runner_mode,
                "passes": passes,
                "pdf_path": None,
                "relative_pdf_path": None,
                "source_map": None,
                "diagnostics": diagnostics,
                "log": combined_log,
                "error": first_diag or f"LaTeX 编译失败（退出码 {returncode}）。",
            }

    return {
        "ok": True,
        "compile_id": compile_id,
        "compiler": kind,
        "runner": runner_mode,
        "passes": passes,
        "unresolved_references": _has_unresolved_references(combined_log),
        "pdf_path": str(pdf_target),
        "relative_pdf_path": str(pdf_target.relative_to(root)).replace("\\", "/"),
        "source_map": source_map,
        "diagnostics": diagnostics,
        "log": combined_log,
        "error": None,
    }
