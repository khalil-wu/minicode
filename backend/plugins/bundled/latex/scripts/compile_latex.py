#!/usr/bin/env python3
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from detect_tectonic import detect_tectonic
from detect_texlive import detect_texlive

ROOT_DIRECTIVE_RE = re.compile(r"^%\s*!TEX\s+root\s*=\s*(?P<root>.+?)\s*$")
PROGRAM_DIRECTIVE_RE = re.compile(
    r"^%\s*!TEX\s+program\s*=\s*(?P<program>.+?)\s*$",
    re.IGNORECASE,
)
INPUT_RE = re.compile(r"\\(?:input|include)\{(?P<path>[^}]+)\}")
PACKAGE_RE = re.compile(r"\\usepackage(?:\[[^\]]*\])?\{(?P<packages>[^}]+)\}")
COMPLEX_TECTONIC_PACKAGES = {
    "asymptote",
    "biblatex",
    "glossaries",
    "imakeidx",
    "luacode",
    "makeidx",
    "minted",
    "pythontex",
    "shellesc",
}
COMPLEX_TECTONIC_COMMANDS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\\(?:addbibresource|bibliography)\b"), "bibliography tooling"),
    (
        re.compile(r"\\(?:makeglossaries|makeindex|printglossary|printindex)\b"),
        "index or glossary tooling",
    ),
    (
        re.compile(r"\\(?:inputminted|tikzexternalize|write18)\b"),
        "shell escape or externalization",
    ),
)
MAX_PROJECT_FILES = 50
MAX_DIRECT_PASSES = 5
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


def read_tex(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def resolve_tex_root(tex_file: Path) -> Path:
    text = read_tex(tex_file)
    for line in text.splitlines()[:20]:
        match = ROOT_DIRECTIVE_RE.match(line)
        if match:
            root = match.group("root").strip()
            candidate = (tex_file.parent / root).resolve()
            if candidate.is_file():
                return candidate
    if "\\documentclass" in text:
        return tex_file.resolve()

    for candidate in sorted(tex_file.parent.glob("*.tex")):
        if candidate == tex_file:
            continue
        try:
            candidate_text = read_tex(candidate)
        except OSError:
            continue
        if "\\documentclass" in candidate_text:
            return candidate.resolve()
    return tex_file.resolve()


def _validate_safe_tex_name(path: Path) -> None:
    if path.name.startswith("-") or path.stem.startswith("-") or "\x00" in path.name:
        raise ValueError(f"Invalid LaTeX filename (must not start with '-'): {path.name}")


_SAFE_LATEX_ENV_KEYS = frozenset({
    "PATH",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "TZ",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "OSFONTDIR",
    "FONTCONFIG_PATH",
    "FONTCONFIG_FILE",
})
_SENSITIVE_ENV_FRAGMENTS = (
    "KEY",
    "TOKEN",
    "SECRET",
    "PASSWORD",
    "PASSWD",
    "CREDENTIAL",
    "AUTH",
    "COOKIE",
    "PRIVATE",
    "OPENAI",
    "ANTHROPIC",
    "GEMINI",
    "DEEPSEEK",
    "AWS_",
    "AZURE_",
    "GCP_",
    "GOOGLE_",
    "GITHUB_",
    "GITLAB_",
    "MINICODE_",
    "CODEX_",
    "LD_",
    "DYLD_",
    "BASH_ENV",
    "NODE_OPTIONS",
    "PYTHON",
)


def _sanitized_child_env(*, search_path: str | None = None) -> dict[str, str]:
    """Build a minimal sanitized child environment stripped of API keys, tokens, and loader hooks."""
    cleaned: dict[str, str] = {}
    for key, val in os.environ.items():
        upper = key.upper()
        if not (upper in _SAFE_LATEX_ENV_KEYS or upper.startswith("LC_")):
            continue
        if any(frag in upper for frag in _SENSITIVE_ENV_FRAGMENTS):
            continue
        cleaned[key] = val
    if search_path is not None:
        cleaned["PATH"] = search_path
    return cleaned


def referenced_tex_file(
    current_file: Path,
    raw_path: str,
    *,
    workspace_root: Path | None = None,
) -> Path | None:
    raw_path = raw_path.strip()
    if not raw_path or raw_path.startswith("|") or "\x00" in raw_path:
        return None
    candidate = (current_file.parent / raw_path).expanduser()
    if candidate.suffix == "":
        candidate = candidate.with_suffix(".tex")
    try:
        candidate = candidate.resolve()
    except OSError:
        return None
    if workspace_root is not None:
        resolved_root = workspace_root.resolve()
        if candidate != resolved_root and resolved_root not in candidate.parents:
            return None
    return candidate if candidate.is_file() else None


def project_tex_files(root_file: Path, *, workspace_root: Path | None = None) -> list[Path]:
    pending = [root_file.resolve()]
    seen: set[Path] = set()
    ordered: list[Path] = []

    while pending and len(ordered) < MAX_PROJECT_FILES:
        current = pending.pop()
        if current in seen:
            continue
        seen.add(current)
        ordered.append(current)

        try:
            text = read_tex(current)
        except OSError:
            continue
        for match in INPUT_RE.finditer(text):
            included = referenced_tex_file(current, match.group("path"), workspace_root=workspace_root)
            if included is not None and included not in seen:
                pending.append(included)

    return ordered


def package_names(text: str) -> set[str]:
    names: set[str] = set()
    for match in PACKAGE_RE.finditer(text):
        for name in match.group("packages").split(","):
            stripped = name.strip()
            if stripped:
                names.add(stripped)
    return names


def tectonic_suitability(root_file: Path, *, workspace_root: Path | None = None) -> dict[str, Any]:
    reasons: list[str] = []
    scanned_files = project_tex_files(root_file, workspace_root=workspace_root)

    for path in scanned_files:
        try:
            text = read_tex(path)
        except OSError as error:
            reasons.append(f"{path}: could not read file ({error})")
            continue

        for line in text.splitlines()[:20]:
            match = PROGRAM_DIRECTIVE_RE.match(line)
            if match:
                program = match.group("program").strip()
                if program and program.lower() != "tectonic":
                    reasons.append(f"{path}: TeX program directive asks for {program}")

        complex_packages = sorted(package_names(text) & COMPLEX_TECTONIC_PACKAGES)
        if complex_packages:
            reasons.append(f"{path}: package likely needs TeX Live ({', '.join(complex_packages)})")

        for pattern, reason in COMPLEX_TECTONIC_COMMANDS:
            if pattern.search(text):
                reasons.append(f"{path}: {reason}")

    return {
        "suitable": len(reasons) == 0,
        "reasons": reasons,
        "scannedFiles": [os.fspath(path) for path in scanned_files],
    }


def build_texlive_command(
    *,
    detection: dict[str, Any],
    engine: str,
    output_directory: Path | None,
    root_file: Path,
    use_relative_target: bool = False,
) -> list[str]:
    _validate_safe_tex_name(root_file)
    commands = detection["commands"]
    latexmk = commands["latexmk"]["path"]
    engine_path = commands[engine]["path"]
    target_arg = root_file.name if use_relative_target else os.fspath(root_file)
    if target_arg.startswith("-"):
        raise ValueError(f"Invalid LaTeX target argument: {target_arg}")
    if latexmk:
        engine_flag = {
            "pdflatex": "-pdf",
            "xelatex": "-xelatex",
            "lualatex": "-lualatex",
        }[engine]
        command = [
            latexmk,
            "-norc",
            engine_flag,
            "-interaction=nonstopmode",
            "-halt-on-error",
            "-file-line-error",
            "-no-shell-escape",
            "-recorder",
            "-synctex=1",
        ]
        if engine_path:
            engine_cmd = (
                f"{shlex.quote(engine_path)} -no-shell-escape -interaction=nonstopmode "
                f"-halt-on-error -file-line-error %O -- %S"
            )
            command.append(f"-{engine}={engine_cmd}")
        if output_directory is not None:
            command.append(f"-outdir={output_directory}")
        command.append(target_arg)
        return command

    if engine_path is None:
        raise RuntimeError(f"Neither latexmk nor {engine} is available.")

    command = [
        engine_path,
        "-no-shell-escape",
        "-interaction=nonstopmode",
        "-halt-on-error",
        "-file-line-error",
        "-recorder",
        "-synctex=1",
    ]
    if output_directory is not None:
        command.append(f"-output-directory={output_directory}")
    command.extend(["--", target_arg])
    return command


def build_tectonic_command(
    *,
    output_directory: Path | None,
    root_file: Path,
    tectonic_path: str,
) -> list[str]:
    _validate_safe_tex_name(root_file)
    return [
        tectonic_path,
        "-X",
        "compile",
        "--outdir",
        os.fspath(output_directory or root_file.parent),
        "--outfmt",
        "pdf",
        "--print",
        "--untrusted",
        "--",
        root_file.name,
    ]


def expected_pdf_path(root_file: Path, output_directory: Path | None) -> Path:
    directory = output_directory if output_directory is not None else root_file.parent
    return directory / f"{root_file.stem}.pdf"


def _hash_aux_files(directory: Path, stem: str) -> str:
    digest = hashlib.sha256()
    for suffix in _AUX_SUFFIXES:
        candidate = directory / f"{stem}{suffix}"
        if candidate.is_file() and not candidate.is_symlink():
            try:
                digest.update(suffix.encode("ascii"))
                digest.update(b"\0")
                digest.update(candidate.read_bytes())
                digest.update(b"\0")
            except OSError:
                continue
    return digest.hexdigest()


def _tex_log_needs_rerun(log: str) -> bool:
    lowered = (log or "").lower()
    return any(pattern in lowered for pattern in _RERUN_PATTERNS)


def _read_final_log(directory: Path, stem: str, fallback: str) -> str:
    log_path = directory / f"{stem}.log"
    if log_path.is_file() and not log_path.is_symlink():
        try:
            text = log_path.read_text(encoding="utf-8", errors="replace").strip()
            if text:
                return text
        except OSError:
            pass
    return fallback


def _build_texlive_env(
    *,
    detection: dict[str, Any],
    output_directory: Path | None,
    root_file: Path,
    workspace_root: Path | None = None,
    private_dir: Path | None = None,
) -> dict[str, str]:
    env = _sanitized_child_env(search_path=detection["searchPath"])
    env["openout_any"] = "p"
    env["openin_any"] = "p"
    env["shell_escape"] = "f"
    env["shell_escape_commands"] = ""
    effective_root = workspace_root.resolve() if workspace_root is not None else root_file.parent.resolve()
    env["TEXINPUTS"] = f"{root_file.parent}{os.pathsep}{effective_root}{os.pathsep}"
    env["BIBINPUTS"] = f"{root_file.parent}{os.pathsep}{effective_root}{os.pathsep}"
    env["BSTINPUTS"] = f"{root_file.parent}{os.pathsep}{effective_root}{os.pathsep}"
    if private_dir is not None:
        home = private_dir / "home"
        cache = private_dir / "tex-cache"
        home.mkdir(parents=True, exist_ok=True)
        cache.mkdir(parents=True, exist_ok=True)
        env.update(
            {
                "HOME": os.fspath(home),
                "USERPROFILE": os.fspath(home),
                "TEXMFHOME": os.fspath(home / "texmf"),
                "TEXMFCONFIG": os.fspath(home / "texmf-config"),
                "TEXMFVAR": os.fspath(cache),
                "TEXMFCACHE": os.fspath(cache),
                "TMPDIR": os.fspath(private_dir),
                "TMP": os.fspath(private_dir),
                "TEMP": os.fspath(private_dir),
            }
        )
    return env


def _run_subprocess_standalone(
    *,
    command: list[str],
    cwd: Path,
    env: dict[str, str],
    timeout_sec: float = 120.0,
) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            command,
            check=False,
            cwd=os.fspath(cwd),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_sec,
        )
    except subprocess.TimeoutExpired as exc:
        partial = exc.stdout if isinstance(exc.stdout, str) else (exc.stdout.decode("utf-8", errors="replace") if exc.stdout else "")
        return subprocess.CompletedProcess(
            command,
            124,
            f"{partial}\nLaTeX compilation timed out after {timeout_sec:g}s.".strip(),
            "",
        )
    except OSError as exc:
        return subprocess.CompletedProcess(
            command,
            127,
            f"LaTeX compiler execution failed: {exc}",
            "",
        )


def _run_subprocess_maybe_sandboxed(
    *,
    command: list[str],
    cwd: Path,
    env: dict[str, str],
    workspace_root: Path | None,
    writable_dirs: list[Path],
    executable: str,
    search_path: str = "",
) -> subprocess.CompletedProcess[str]:
    if workspace_root is not None:
        # Walk upwards to locate the MiniCode repo root containing `backend/workspace/latex_compiler.py`.
        script_path = Path(__file__).resolve()
        repo_root = next(
            (parent for parent in script_path.parents if (parent / "backend" / "workspace" / "latex_compiler.py").is_file()),
            script_path.parents[5] if len(script_path.parents) > 5 else script_path.parent,
        )
        if str(repo_root) not in sys.path:
            sys.path.insert(0, str(repo_root))
        try:
            import asyncio as _asyncio
            from dataclasses import replace
            from backend.sandbox import (
                FileSystemAccessMode,
                FileSystemPath,
                FileSystemSandboxEntry,
                FileSystemSandboxPolicy,
                PermissionProfile,
            )
            from backend.workspace.latex_compiler import (
                _build_latex_sandbox_policy,
                _run_sandboxed_latex_command,
            )
        except Exception as exc:
            return subprocess.CompletedProcess(
                command,
                1,
                f"LaTeX filesystem sandbox could not be initialized: {exc}",
                "",
            )

        primary_write = writable_dirs[0].resolve()
        policy = _build_latex_sandbox_policy(
            workspace_root=workspace_root,
            staging_path=primary_write,
            executable=executable,
            env=env,
            search_path=search_path or env.get("PATH", ""),
        )
        extra_entries = [
            FileSystemSandboxEntry(FileSystemPath.path(w.resolve()), FileSystemAccessMode.WRITE)
            for w in writable_dirs[1:]
            if w.resolve() != primary_write
        ]
        if extra_entries and policy.permission_profile is not None:
            merged_entries = (*policy.permission_profile.file_system.entries, *extra_entries)
            policy = replace(
                policy,
                permission_profile=PermissionProfile.managed(
                    FileSystemSandboxPolicy.restricted(merged_entries),
                    network=policy.permission_profile.network,
                ),
            )
        try:
            rc, out, err = _asyncio.run(
                _run_sandboxed_latex_command(
                    argv=command,
                    cwd=cwd,
                    policy=policy,
                    timeout_seconds=120.0,
                )
            )
        except Exception as exc:
            return subprocess.CompletedProcess(
                command,
                1,
                f"LaTeX filesystem sandbox execution failed: {exc}",
                "",
            )
        combined = "\n".join(part for part in (out, err) if part)
        return subprocess.CompletedProcess(command, rc, combined, "")
    return _run_subprocess_standalone(command=command, cwd=cwd, env=env)


def run_compile_attempt(
    *,
    command: list[str],
    compiler: str,
    cwd: Path,
    env: dict[str, str],
    pdf_path: Path,
    workspace_root: Path | None = None,
    writable_dirs: list[Path] | None = None,
    search_path: str = "",
) -> dict[str, Any]:
    completed = _run_subprocess_maybe_sandboxed(
        command=command,
        cwd=cwd,
        env=env,
        workspace_root=workspace_root,
        writable_dirs=list(writable_dirs or [pdf_path.parent]),
        executable=command[0],
        search_path=search_path,
    )
    return {
        "compiler": compiler,
        "command": command,
        "exitCode": completed.returncode,
        "pdfPath": os.fspath(pdf_path),
        "pdfExists": pdf_path.is_file(),
        "log": (completed.stdout or "")[-8000:],
    }


def skipped_attempt(*, compiler: str, reason: str) -> dict[str, Any]:
    return {
        "compiler": compiler,
        "skipped": True,
        "reason": reason,
    }


def attempt_succeeded(attempt: dict[str, Any]) -> bool:
    return attempt.get("exitCode") == 0 and attempt.get("pdfExists") is True


def add_texlive_attempt(
    *,
    attempts: list[dict[str, Any]],
    detection: dict[str, Any],
    engine: str,
    output_directory: Path | None,
    pdf_path: Path,
    root_file: Path,
    workspace_root: Path | None = None,
) -> dict[str, Any] | None:
    if detection["status"] == "missing":
        attempts.append(
            skipped_attempt(
                compiler="texlive",
                reason="No TeX Live or MacTeX installation detected. Run latex-doctor first.",
            )
        )
        return None

    try:
        command = build_texlive_command(
            detection=detection,
            engine=engine,
            output_directory=output_directory,
            root_file=root_file,
            use_relative_target=True,
        )
    except RuntimeError as error:
        attempts.append(skipped_attempt(compiler="texlive", reason=str(error)))
        return None

    out_dir = output_directory if output_directory is not None else root_file.parent
    used_latexmk = bool(detection["commands"]["latexmk"]["path"])
    with tempfile.TemporaryDirectory(prefix="minicode-plugin-latex-") as private_tmp:
        private_dir = Path(private_tmp).resolve()
        env = _build_texlive_env(
            detection=detection,
            output_directory=output_directory,
            root_file=root_file,
            workspace_root=workspace_root,
            private_dir=private_dir,
        )
        writable_dirs = [private_dir, out_dir]
        if used_latexmk:
            attempt = run_compile_attempt(
                command=command,
                compiler="texlive",
                cwd=root_file.parent,
                env=env,
                pdf_path=pdf_path,
                workspace_root=workspace_root,
                writable_dirs=writable_dirs,
                search_path=detection["searchPath"],
            )
            if attempt_succeeded(attempt):
                attempt["log"] = _read_final_log(out_dir, root_file.stem, attempt["log"])[-8000:]
        else:
            prev_aux_hash = ""
            bib_ran_for_aux = ""
            bibtex_path = shutil.which("bibtex", path=detection["searchPath"])
            biber_path = detection["commands"].get("biber", {}).get("path") or shutil.which("biber", path=detection["searchPath"])
            attempt = {}
            for pass_idx in range(1, MAX_DIRECT_PASSES + 1):
                attempt = run_compile_attempt(
                    command=command,
                    compiler="texlive",
                    cwd=root_file.parent,
                    env=env,
                    pdf_path=pdf_path,
                    workspace_root=workspace_root,
                    writable_dirs=writable_dirs,
                    search_path=detection["searchPath"],
                )
                attempt["passes"] = pass_idx
                if attempt["exitCode"] != 0:
                    break
                aux_hash = _hash_aux_files(out_dir, root_file.stem)
                pass_log = _read_final_log(out_dir, root_file.stem, attempt["log"])
                ran_bib = False
                bcf_path = out_dir / f"{root_file.stem}.bcf"
                aux_path = out_dir / f"{root_file.stem}.aux"
                if bcf_path.is_file() and biber_path and bib_ran_for_aux != aux_hash:
                    _run_subprocess_maybe_sandboxed(
                        command=[biber_path, "--", root_file.stem],
                        cwd=out_dir,
                        env=env,
                        workspace_root=workspace_root,
                        writable_dirs=writable_dirs,
                        executable=biber_path,
                        search_path=detection["searchPath"],
                    )
                    bib_ran_for_aux = aux_hash
                    ran_bib = True
                elif aux_path.is_file() and bibtex_path and bib_ran_for_aux != aux_hash:
                    try:
                        aux_text = aux_path.read_text(encoding="utf-8", errors="replace")
                    except OSError:
                        aux_text = ""
                    if "\\bibdata{" in aux_text:
                        _run_subprocess_maybe_sandboxed(
                            command=[bibtex_path, "--", root_file.stem],
                            cwd=out_dir,
                            env=env,
                            workspace_root=workspace_root,
                            writable_dirs=writable_dirs,
                            executable=bibtex_path,
                            search_path=detection["searchPath"],
                        )
                        bib_ran_for_aux = aux_hash
                        ran_bib = True
                if ran_bib:
                    prev_aux_hash = aux_hash
                    continue
                if not _tex_log_needs_rerun(pass_log) or (pass_idx > 1 and aux_hash == prev_aux_hash):
                    break
                prev_aux_hash = aux_hash
            if attempt and attempt_succeeded(attempt):
                attempt["log"] = _read_final_log(out_dir, root_file.stem, attempt["log"])[-8000:]
    attempts.append(attempt)
    return attempt if attempt_succeeded(attempt) else None


def add_tectonic_attempt(
    *,
    attempts: list[dict[str, Any]],
    detection: dict[str, Any],
    output_directory: Path | None,
    pdf_path: Path,
    root_file: Path,
    suitability: dict[str, Any],
    force: bool,
    workspace_root: Path | None = None,
) -> dict[str, Any] | None:
    tectonic_path = detection["path"]
    if tectonic_path is None:
        attempts.append(
            skipped_attempt(
                compiler="tectonic",
                reason="No bundled or PATH Tectonic executable was found.",
            )
        )
        return None

    if not force and not suitability["suitable"]:
        attempts.append(
            skipped_attempt(
                compiler="tectonic",
                reason="Project likely needs TeX Live: " + "; ".join(suitability["reasons"]),
            )
        )
        return None

    out_dir = output_directory if output_directory is not None else root_file.parent
    with tempfile.TemporaryDirectory(prefix="minicode-plugin-tectonic-") as private_tmp:
        private_dir = Path(private_tmp).resolve()
        tex_cache = private_dir / "tex-cache"
        tex_cache.mkdir(parents=True, exist_ok=True)
        tectonic_env = _sanitized_child_env()
        tectonic_env.update({
            "TECTONIC_UNTRUSTED_MODE": "1",
            "TECTONIC_CACHE_DIR": os.fspath(tex_cache),
            "XDG_CACHE_HOME": os.fspath(tex_cache),
            "TMPDIR": os.fspath(private_dir),
            "TMP": os.fspath(private_dir),
            "TEMP": os.fspath(private_dir),
        })
        attempt = run_compile_attempt(
            command=build_tectonic_command(
                output_directory=output_directory,
                root_file=root_file,
                tectonic_path=tectonic_path,
            ),
            compiler="tectonic",
            cwd=root_file.parent,
            env=tectonic_env,
            pdf_path=pdf_path,
            workspace_root=workspace_root,
            writable_dirs=[private_dir, out_dir],
        )
    attempts.append(attempt)
    return attempt if attempt_succeeded(attempt) else None


def print_human(result: dict[str, Any]) -> None:
    print(f"Root: {result['rootFile']}")
    compiler = result["compiler"] or "not compiled"
    print(f"Compiler: {compiler}")
    if result.get("command"):
        print(f"Command: {' '.join(result['command'])}")
    print(f"Exit code: {result['exitCode']}")
    print(f"PDF: {result['pdfPath'] if result['pdfExists'] else 'not created'}")

    print("\nAttempts:")
    for attempt in result["attempts"]:
        if attempt.get("skipped"):
            print(f"- {attempt['compiler']}: skipped ({attempt['reason']})")
        else:
            outcome = "passed" if attempt_succeeded(attempt) else "failed"
            print(f"- {attempt['compiler']}: {outcome} (exit {attempt['exitCode']})")

    if result["exitCode"] != 0 and result.get("log"):
        print(result["log"])


def main() -> int:
    parser = argparse.ArgumentParser(description="Compile a TeX file with LaTeX tooling.")
    parser.add_argument("tex_file", type=Path)
    parser.add_argument(
        "--compiler",
        choices=["auto", "tectonic", "texlive"],
        default="auto",
        help="Try Tectonic first for simple projects, with automatic fallback to TeX Live / latexmk.",
    )
    parser.add_argument(
        "--engine",
        choices=["pdflatex", "xelatex", "lualatex"],
        default=None,
        help="TeX Live engine to use when compiling through latexmk or a direct engine.",
    )
    parser.add_argument("--output-directory", type=Path)
    parser.add_argument(
        "--workspace-root",
        type=Path,
        default=None,
        help="Optional workspace containment root (defaults to current working directory when containing tex_file, or tex_file's directory).",
    )
    parser.add_argument("--json", action="store_true", help="Print machine-readable JSON.")
    args = parser.parse_args()
    # An explicit engine chooses TeX Live; auto selection is only for callers
    # that did not already select a compiler or engine.
    if args.engine is not None and args.compiler == "auto":
        args.compiler = "texlive"
    args.engine = args.engine or "pdflatex"

    tex_file = args.tex_file.expanduser().resolve()
    if not tex_file.is_file():
        raise SystemExit(f"TeX file not found: {tex_file}")

    if args.workspace_root is not None:
        workspace_root = args.workspace_root.expanduser().resolve()
        if not workspace_root.is_dir():
            raise SystemExit(f"Workspace root is not a directory: {workspace_root}")
        if tex_file != workspace_root and workspace_root not in tex_file.parents:
            raise SystemExit(f"TeX file is outside workspace root: {tex_file}")
    else:
        cwd_root = Path(os.getcwd()).expanduser().resolve()
        env_ws = (os.environ.get("MINICODE_WORKSPACE_ROOT") or "").strip()
        env_root = Path(env_ws).expanduser().resolve() if env_ws else None
        if env_root is not None and env_root.is_dir() and (tex_file == env_root or env_root in tex_file.parents):
            workspace_root = env_root
        elif cwd_root.is_dir() and (tex_file == cwd_root or cwd_root in tex_file.parents):
            workspace_root = cwd_root
        else:
            workspace_root = tex_file.parent.resolve()

    try:
        _validate_safe_tex_name(tex_file)
    except ValueError as exc:
        raise SystemExit(str(exc))

    root_file = resolve_tex_root(tex_file)
    if root_file != workspace_root and workspace_root not in root_file.parents:
        root_file = tex_file
    try:
        _validate_safe_tex_name(root_file)
    except ValueError as exc:
        raise SystemExit(str(exc))

    output_directory = (
        args.output_directory.expanduser().resolve() if args.output_directory else None
    )
    if output_directory is not None:
        if output_directory != workspace_root and workspace_root not in output_directory.parents:
            raise SystemExit(f"Output directory is outside workspace root: {output_directory}")
        output_directory.mkdir(parents=True, exist_ok=True)
    pdf_path = expected_pdf_path(root_file, output_directory)

    attempts: list[dict[str, Any]] = []
    selected_attempt: dict[str, Any] | None = None
    suitability = tectonic_suitability(root_file, workspace_root=workspace_root)
    tectonic_detection = detect_tectonic()
    texlive_detection = detect_texlive() if args.compiler in {"auto", "texlive"} else None

    # In auto mode: try Tectonic first for simple projects when available; fall back to
    # TeX Live / latexmk when Tectonic fails, is absent, or the project requires TeX Live.
    if args.compiler in {"auto", "tectonic"}:
        selected_attempt = add_tectonic_attempt(
            attempts=attempts,
            detection=tectonic_detection,
            output_directory=output_directory,
            pdf_path=pdf_path,
            root_file=root_file,
            suitability=suitability,
            force=args.compiler == "tectonic",
            workspace_root=workspace_root,
        )

    if selected_attempt is None and args.compiler in {"auto", "texlive"} and texlive_detection is not None:
        selected_attempt = add_texlive_attempt(
            attempts=attempts,
            detection=texlive_detection,
            engine=args.engine,
            output_directory=output_directory,
            pdf_path=pdf_path,
            root_file=root_file,
            workspace_root=workspace_root,
        )

    last_attempt = attempts[-1] if attempts else {}
    result = {
        "rootFile": os.fspath(root_file),
        "compiler": selected_attempt["compiler"] if selected_attempt else None,
        "command": selected_attempt.get("command") if selected_attempt else None,
        "exitCode": selected_attempt["exitCode"] if selected_attempt else 1,
        "pdfPath": os.fspath(pdf_path),
        "pdfExists": pdf_path.is_file(),
        "log": selected_attempt.get("log", "") if selected_attempt else last_attempt.get("log", ""),
        "attempts": attempts,
        "tectonic": tectonic_detection,
        "tectonicSuitability": suitability,
        "texliveDetection": texlive_detection,
    }

    if args.json:
        print(json.dumps(result, indent=2, sort_keys=True))
    else:
        print_human(result)

    return 0 if selected_attempt is not None else 1


if __name__ == "__main__":
    raise SystemExit(main())
