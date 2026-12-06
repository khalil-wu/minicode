"""Audit-only probe: compile an owned TeX fixture that reads an owned canary.

Run from the repository root with `.venv/bin/python -B <this file>`.
Only this audit directory is used for fixtures and persistent evidence.
No real user document or secret is opened by the fixture.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile

AUDIT_DIRECTORY = Path(__file__).resolve().parent
REPOSITORY = AUDIT_DIRECTORY.parents[2]
sys.path.insert(0, str(REPOSITORY))

from backend.workspace.latex_compiler import compile_latex_file  # noqa: E402


async def main() -> None:
    executable = shutil.which("pdflatex")
    if executable is None:
        raise SystemExit("The probe requires an existing pdflatex installation.")
    os.environ["MINICODE_LATEX_COMPILER"] = executable
    marker = "MINICODEAUDITOWNEDCANARY20261205"
    with tempfile.TemporaryDirectory(prefix="latex-read-fixture-", dir=AUDIT_DIRECTORY) as directory:
        fixture = Path(directory)
        workspace = fixture / "workspace"
        workspace.mkdir()
        outside_file = fixture / "outside-workspace-canary.txt"
        outside_file.write_text(marker + "\n", encoding="utf-8")
        source = (
            "\\documentclass{article}\n"
            "\\begin{document}\n"
            "\\newread\\auditreader\n"
            f"\\openin\\auditreader={outside_file}\n"
            "\\read\\auditreader to \\auditline\n"
            "\\closein\\auditreader\n"
            "\\typeout{AUDIT-OWNED-READ:\\auditline}\n"
            "Owned audit fixture.\n"
            "\\end{document}\n"
        )
        (workspace / "probe.tex").write_text(source, encoding="utf-8")
        result = await compile_latex_file(workspace, "probe.tex", timeout_seconds=20)
        lines = [line for line in result.get("log", "").splitlines() if "AUDIT-OWNED-READ:" in line]
        evidence = {
            "probe": "actual compile_latex_file, existing real pdflatex, owned file outside supplied workspace",
            "source_sha256": hashlib.sha256((REPOSITORY / "backend/workspace/latex_compiler.py").read_bytes()).hexdigest(),
            "compiler": result.get("compiler"),
            "compiler_executable": executable,
            "ok": result.get("ok"),
            "outside_workspace_canary_read": any(marker in line for line in lines),
            "canary_log_lines": lines,
            "error": result.get("error"),
            "reference_verification": "source inspection only; Codex app sandbox was not executed by this probe",
            "fixture_policy": "canary and document both authored by auditor under audit directory; temporary files removed on completion",
        }
    evidence_path = AUDIT_DIRECTORY / "latex-host-read-result.json"
    evidence_path.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(evidence, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
