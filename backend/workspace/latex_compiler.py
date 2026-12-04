"""Workspace LaTeX / Tectonic compilation to PDF with structured diagnostics."""
from __future__ import annotations

import asyncio
import os
from pathlib import Path
import re
import shutil
import tempfile
from typing import Any

from backend.runtime_env import sanitized_subprocess_env
from backend.subprocesses import communicate, spawn_exec, terminate_process_tree

_COMPILER_ORDER = ("tectonic", "xelatex", "pdflatex")
_DIAG_FILE_LINE_RE = re.compile(r"^([^\s:][^:]*\.(?:tex|sty|cls|bib)):(\d+):\s*(.+)$")
_DIAG_LINE_PREFIX_RE = re.compile(r"^l\.(\d+)\s*(.*)$")


def detect_latex_compiler() -> tuple[str, str] | None:
    """Detect the preferred installed LaTeX compiler (`tectonic`, `xelatex`, or `pdflatex`)."""
    configured = os.environ.get("MINICODE_LATEX_COMPILER", "").strip()
    if configured:
        cfg_path = Path(configured).expanduser()
        resolved_path: Path | None = None
        if cfg_path.is_file() and os.access(cfg_path, os.X_OK):
            resolved_path = cfg_path
        else:
            found = shutil.which(configured)
            if found:
                resolved_path = Path(found)
        if resolved_path is not None:
            lowered = resolved_path.name.lower()
            kind = next((c for c in _COMPILER_ORDER if c in lowered), "tectonic")
            return kind, str(resolved_path)
    for name in _COMPILER_ORDER:
        resolved = shutil.which(name)
        if resolved:
            return name, resolved
    return None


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


async def compile_latex_file(
    workspace_root: Path,
    relative_path: str,
    *,
    timeout_seconds: float = 60.0,
) -> dict[str, Any]:
    """Compile a workspace `.tex` file to a sibling `.pdf` using Tectonic/XeLaTeX/pdfLaTeX."""
    root = Path(workspace_root).resolve()
    raw_rel = str(relative_path or "").strip().replace("\\", "/")
    if not raw_rel:
        raise ValueError("path is required")
    target = (root / raw_rel).resolve()
    if target != root and root not in target.parents:
        raise ValueError("Path is outside workspace root.")
    if target.suffix.lower() != ".tex":
        raise ValueError("Only .tex files are supported.")
    if not target.is_file():
        raise ValueError(f"LaTeX source file not found: {raw_rel}")

    detected = detect_latex_compiler()
    if detected is None:
        return {
            "ok": False,
            "compiler": None,
            "pdf_path": None,
            "relative_pdf_path": None,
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
    with tempfile.TemporaryDirectory(prefix="minicode-latex-") as staging_dir:
        staging_path = Path(staging_dir)
        env = sanitized_subprocess_env()
        if kind == "tectonic":
            # Match Codex Desktop early-bootstrap @1752189: untrusted mode + isolated output dir.
            args = [
                "-X",
                "compile",
                "--outdir",
                str(staging_path),
                "--outfmt",
                "pdf",
                "--print",
                "--untrusted",
                str(target),
            ]
            env["TECTONIC_UNTRUSTED_MODE"] = "1"
        else:
            # Harden XeLaTeX/pdfLaTeX: disable shell-escape (both unrestricted and restricted)
            # and restrict \openout writes strictly to the isolated output directory.
            args = [
                "-no-shell-escape",
                "-interaction=nonstopmode",
                "-halt-on-error",
                "-file-line-error",
                "-output-directory",
                str(staging_path),
                str(target),
            ]
            env["openout_any"] = "p"
            env["shell_escape"] = "f"
            env["shell_escape_commands"] = ""

        process = await spawn_exec(
            executable,
            *args,
            cwd=str(source_dir),
            env=env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout_bytes, stderr_bytes = await communicate(process, timeout=timeout_seconds)
        except Exception as exc:
            await terminate_process_tree(process)
            return {
                "ok": False,
                "compiler": kind,
                "pdf_path": None,
                "relative_pdf_path": None,
                "diagnostics": [],
                "log": "",
                "error": f"LaTeX 编译中断或超时: {exc}",
            }

        stdout_text = stdout_bytes.decode("utf-8", errors="replace")
        stderr_text = stderr_bytes.decode("utf-8", errors="replace")
        combined_log = "\n".join(part for part in (stdout_text.strip(), stderr_text.strip()) if part)
        diagnostics = parse_latex_diagnostics(combined_log)

        staged_pdf = staging_path / f"{target.stem}.pdf"
        produced_pdf = False
        if process.returncode == 0:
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

        if process.returncode != 0 or not produced_pdf:
            first_diag = diagnostics[0]["message"] if diagnostics else ""
            return {
                "ok": False,
                "compiler": kind,
                "pdf_path": None,
                "relative_pdf_path": None,
                "diagnostics": diagnostics,
                "log": combined_log,
                "error": first_diag or f"LaTeX 编译失败（退出码 {process.returncode}）。",
            }

    return {
        "ok": True,
        "compiler": kind,
        "pdf_path": str(pdf_target),
        "relative_pdf_path": str(pdf_target.relative_to(root)).replace("\\", "/"),
        "diagnostics": diagnostics,
        "log": combined_log,
        "error": None,
    }
