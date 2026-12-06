"""Compare the actual local compile path with the reference desktop command builder.

Only owned fixtures are compiled. This is not a full Codex desktop/sandbox test.
"""
from __future__ import annotations

import asyncio
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

AUDIT_DIRECTORY = Path(__file__).resolve().parent
REPOSITORY = AUDIT_DIRECTORY.parents[2]
sys.path.insert(0, str(REPOSITORY))

from backend.runtime_env import sanitized_subprocess_env  # noqa: E402
from backend.workspace.latex_compiler import compile_latex_file  # noqa: E402


async def main() -> None:
    pdflatex = shutil.which("pdflatex")
    latexmk = shutil.which("latexmk")
    if not pdflatex or not latexmk:
        raise SystemExit("Existing pdflatex and latexmk are required.")
    os.environ["MINICODE_LATEX_COMPILER"] = pdflatex
    helper_path = Path("/Applications/ChatGPT.app/Contents/Resources/tectonic/compiler/compile_desktop.py")
    spec = importlib.util.spec_from_file_location("audit_reference_compile_desktop", helper_path)
    reference = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(reference)
    with tempfile.TemporaryDirectory(prefix="latex-multipass-fixture-", dir=AUDIT_DIRECTORY) as directory:
        fixture = Path(directory)
        workspace = fixture / "workspace"
        workspace.mkdir()
        source = workspace / "probe.tex"
        source.write_text(
            "\\documentclass{article}\n"
            "\\begin{document}\n"
            "See section \\ref{sec:target}.\n"
            "\\section{Target}\\label{sec:target}\n"
            "Owned audit fixture.\n"
            "\\end{document}\n",
            encoding="utf-8",
        )
        first = await compile_latex_file(workspace, "probe.tex", timeout_seconds=20)
        second = await compile_latex_file(workspace, "probe.tex", timeout_seconds=20)
        reference_output = fixture / "reference-output"
        reference_output.mkdir()
        command = reference.build_texlive_command(
            detection={"commands": {"latexmk": {"path": latexmk}, "pdflatex": {"path": pdflatex}}},
            engine="pdflatex", output_directory=reference_output,
            root_file=source, desktop_preview=True,
        )
        environment = sanitized_subprocess_env()
        environment["openout_any"] = "p"
        completed = subprocess.run(command, cwd=workspace, env=environment,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=30)
        reference_log_path = reference_output / "probe.log"
        reference_log = reference_log_path.read_text(errors="replace") if reference_log_path.exists() else ""
        reference_aux_path = reference_output / "probe.aux"
        reference_aux = reference_aux_path.read_text(errors="replace") if reference_aux_path.exists() else ""
        evidence = {
            "minicode_first_ok": first.get("ok"),
            "minicode_second_ok": second.get("ok"),
            "minicode_first_undefined_reference_warning": "undefined references" in first.get("log", ""),
            "minicode_second_undefined_reference_warning": "undefined references" in second.get("log", ""),
            "minicode_warning_lines": [line for line in first.get("log", "").splitlines()
                                       if "undefined" in line or "Rerun" in line],
            "reference_helper": str(helper_path),
            "reference_command_executable": command[0],
            "reference_exit_code": completed.returncode,
            "reference_pdf_exists": (reference_output / "probe.pdf").is_file(),
            "reference_final_log_undefined_reference_warning": "undefined references" in reference_log,
            "reference_label_resolved": r"\newlabel{sec:target}{{1}{1}" in reference_aux,
            "reference_label_lines": [line for line in reference_aux.splitlines() if r"\newlabel{sec:target}" in line],
            "reference_pass_lines": [line for line in completed.stdout.decode(errors="replace").splitlines()
                                     if "Run number" in line],
            "reference_validation_scope": "Actual packaged command builder plus real latexmk; no Electron UI, sandbox, or automatic compiler discovery execution",
            "fixture_policy": "Only self-authored source compiled; temporary directory removed",
        }
    (AUDIT_DIRECTORY / "latex-multipass-result.json").write_text(
        json.dumps(evidence, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(evidence, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
