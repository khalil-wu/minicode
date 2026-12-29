from __future__ import annotations

import importlib.util
import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

import pytest


def _has_pdflatex() -> bool:
    from backend.workspace.latex_compiler import detect_latex_compiler

    return detect_latex_compiler(preferred_compiler="texlive", preferred_engine="pdflatex") is not None


@pytest.mark.asyncio
@pytest.mark.skipif(not _has_pdflatex(), reason="Host pdflatex not installed")
async def test_svc001_latex_sandbox_blocks_outside_reads_and_allows_workspace_inputs(tmp_path: Path, monkeypatch):
    from backend.workspace.latex_compiler import compile_latex_file

    monkeypatch.setenv("MINICODE_LATEX_COMPILER", "pdflatex")

    workspace = tmp_path / "workspace"
    sub = workspace / "sections"
    sub.mkdir(parents=True)
    outside_canary = tmp_path / "outside-secret-canary.txt"
    canary_token = "MINICODE_SVC001_SECRET_CANARY_TOKEN_987654"
    outside_canary.write_text(f"{canary_token}\n", encoding="utf-8")

    # 1. Legitimate in-workspace \input from root and from subdirectory (../shared.tex inside workspace)
    (workspace / "shared.tex").write_text("Shared workspace text.\n", encoding="utf-8")
    (sub / "legit.tex").write_text(
        "\\documentclass{article}\n"
        "\\begin{document}\n"
        "\\input{../shared}\n"
        "\\end{document}\n",
        encoding="utf-8",
    )
    legit_res = await compile_latex_file(workspace, "sections/legit.tex")
    assert legit_res["ok"] is True, legit_res
    assert (sub / "legit.pdf").is_file()

    # 2. Outside canary via \openin from workspace root
    (workspace / "leak_openin.tex").write_text(
        "\\documentclass{article}\n"
        "\\begin{document}\n"
        f"\\newread\\f\\openin\\f={outside_canary.as_posix()}\n"
        "\\read\\f to \\line\\closein\\f\n"
        "\\typeout{LEAK:\\line}\n"
        "\\end{document}\n",
        encoding="utf-8",
    )
    res_openin = await compile_latex_file(workspace, "leak_openin.tex")
    assert canary_token not in str(res_openin.get("log") or "")
    assert canary_token not in str(res_openin.get("error") or "")

    # 3. Relative traversal ../../outside-secret-canary.txt from subdirectory (tests OS sandbox without openin_any=p)
    (sub / "leak_rel.tex").write_text(
        "\\documentclass{article}\n"
        "\\begin{document}\n"
        "\\input{../../outside-secret-canary.txt}\n"
        "\\end{document}\n",
        encoding="utf-8",
    )
    res_rel = await compile_latex_file(workspace, "sections/leak_rel.tex")
    assert res_rel["ok"] is False, res_rel
    assert canary_token not in str(res_rel.get("log") or "")

    # 4. /etc/passwd via \input from subdirectory (tests explicit OS sandbox deny rule)
    if Path("/etc/passwd").exists():
        (sub / "leak_passwd.tex").write_text(
            "\\documentclass{article}\n"
            "\\begin{document}\n"
            "\\input{/etc/passwd}\n"
            "\\end{document}\n",
            encoding="utf-8",
        )
        res_passwd = await compile_latex_file(workspace, "sections/leak_passwd.tex")
        assert res_passwd["ok"] is False, res_passwd
        assert "root:" not in str(res_passwd.get("log") or "")


@pytest.mark.asyncio
async def test_svc001_latex_compiler_fails_closed_when_sandbox_unavailable(tmp_path: Path, monkeypatch):
    from backend.sandbox.runner import SandboxCapability
    from backend.workspace import latex_compiler

    workspace = tmp_path / "ws"
    workspace.mkdir()
    (workspace / "paper.tex").write_text("\\documentclass{article}\\begin{document}Hi\\end{document}\n", encoding="utf-8")

    monkeypatch.setattr(latex_compiler, "detect_latex_compiler", lambda **_: ("pdflatex", "/usr/bin/pdflatex"))
    fake_cap = SandboxCapability(
        backend="none",
        available=False,
        filesystem_isolated=False,
        network_isolated=False,
        reason="sandbox disabled",
    )
    monkeypatch.setattr("backend.workspace.latex_compiler.SandboxRunner.capability", lambda self, cwd=None: fake_cap)

    result = await latex_compiler.compile_latex_file(workspace, "paper.tex")
    assert result["ok"] is False
    assert result["pdf_path"] is None
    assert "沙箱" in str(result.get("error") or "")


@pytest.mark.skipif(not _has_pdflatex(), reason="Host pdflatex not installed")
def test_svc001_bundled_compile_latex_script_enforces_sandbox(tmp_path: Path):
    workspace = tmp_path / "ws"
    sub = workspace / "sub"
    sub.mkdir(parents=True)
    outside_canary = tmp_path / "bundled-canary.txt"
    token = "BUNDLED_SANDBOX_CANARY_777"
    outside_canary.write_text(f"{token}\n", encoding="utf-8")

    evil = sub / "evil.tex"
    evil.write_text(
        "\\documentclass{article}\n"
        "\\begin{document}\n"
        f"\\newread\\f\\openin\\f={outside_canary.as_posix()}\n"
        "\\read\\f to \\line\\closein\\f\n"
        "\\typeout{LEAK:\\line}\n"
        "\\end{document}\n",
        encoding="utf-8",
    )
    script = Path(__file__).resolve().parents[2] / "plugins" / "bundled" / "latex" / "scripts" / "compile_latex.py"
    out_dir = workspace / "out"
    proc = subprocess.run(
        [sys.executable, str(script), str(evil), "--workspace-root", str(workspace), "--engine", "pdflatex", "--output-dir", str(out_dir), "--json"],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    log_text = (out_dir / "evil.log").read_text(encoding="utf-8", errors="replace") if (out_dir / "evil.log").exists() else ""
    assert token not in (proc.stdout + proc.stderr + log_text)


@pytest.mark.skipif(sys.platform == "win32" or not _has_pdflatex(), reason="Host POSIX TeX tools required")
def test_bundled_bibliography_pass_keeps_workspace_sandbox(tmp_path: Path):
    script = Path(__file__).resolve().parents[2] / "plugins" / "bundled" / "latex" / "scripts" / "compile_latex.py"
    spec = importlib.util.spec_from_file_location("bundled_compile_latex", script)
    assert spec is not None and spec.loader is not None
    compiler = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(compiler)
    detection = compiler.detect_texlive()
    bibtex = shutil.which("bibtex", path=detection["searchPath"])
    if not bibtex:
        pytest.skip("Host bibtex not installed")
    detection["commands"]["latexmk"]["path"] = None
    workspace = tmp_path / "workspace"
    out_dir = workspace / "out"
    out_dir.mkdir(parents=True)
    tools_dir = tmp_path / "tools"
    tools_dir.mkdir()
    private_dir = tmp_path / "private"
    private_dir.mkdir()
    canary = private_dir / "outside-secret.txt"
    canary.write_text("BIBLIOGRAPHY_OUTSIDE_CANARY", encoding="utf-8")
    probe = out_dir / "sandbox-probe"
    wrapper = tools_dir / "bibtex"
    wrapper.write_text(
        "#!/bin/sh\n"
        f"if /bin/cat {shlex.quote(str(canary))} > {shlex.quote(str(probe))} 2>/dev/null; "
        f"then :; else echo denied > {shlex.quote(str(probe))}; fi\n"
        f'exec {shlex.quote(bibtex)} "$@"\n',
        encoding="utf-8",
    )
    wrapper.chmod(0o755)
    detection["searchPath"] = str(tools_dir) + os.pathsep + detection["searchPath"]
    tex = workspace / "paper.tex"
    tex.write_text(
        "\\documentclass{article}\n"
        "\\begin{document}\\cite{sample}\\bibliographystyle{plain}"
        "\\bibliography{refs}\\end{document}\n", encoding="utf-8",
    )
    (workspace / "refs.bib").write_text(
        "@book{sample,author={Example Author},title={Actual Bibliography},year={2026}}\n",
        encoding="utf-8",
    )
    result = compiler.add_texlive_attempt(
        attempts=[], detection=detection, engine="pdflatex", output_directory=out_dir,
        pdf_path=out_dir / "paper.pdf", root_file=tex, workspace_root=workspace,
    )
    assert result is not None, "The real bibliography document must compile successfully"
    assert result["passes"] >= 2
    assert (out_dir / "paper.pdf").is_file()
    assert "Actual Bibliography" in (out_dir / "paper.bbl").read_text(encoding="utf-8")
    assert probe.read_text(encoding="utf-8").strip() == "denied"


@pytest.mark.asyncio
@pytest.mark.skipif(not _has_pdflatex(), reason="Host pdflatex not installed")
async def test_svc002_latex_multipass_resolves_cross_references_and_rejects_stale_pdf(tmp_path: Path, monkeypatch):
    from backend.services.codex_app_tools_service import execute_codex_app_tool
    from backend.workspace import latex_compiler

    monkeypatch.setenv("MINICODE_LATEX_COMPILER", "pdflatex")
    workspace = tmp_path / "ws"
    workspace.mkdir()
    tex = workspace / "refs.tex"
    tex.write_text(
        "\\documentclass{article}\n"
        "\\begin{document}\n"
        "Forward ref to Section~\\ref{sec:target}.\n"
        "\\section{Intro}\\label{sec:intro}\n"
        "\\section{Target}\\label{sec:target}\n"
        "\\end{document}\n",
        encoding="utf-8",
    )

    # 1. Default multi-pass (latexmk when installed)
    res_default = await latex_compiler.compile_latex_file(workspace, "refs.tex")
    assert res_default["ok"] is True, res_default
    assert res_default["passes"] >= 2, res_default
    assert res_default["unresolved_references"] is False, res_default
    assert "There were undefined references" not in res_default["log"]
    assert (workspace / "refs.pdf").is_file()

    # 2. Direct multi-pass fallback when latexmk is hidden
    orig_detect_sibling = latex_compiler._detect_sibling_tool

    def _hide_latexmk(executable: str, tool_name: str, *, search_path: str):
        if tool_name == "latexmk":
            return None
        return orig_detect_sibling(executable, tool_name, search_path=search_path)

    monkeypatch.setattr(latex_compiler, "_detect_sibling_tool", _hide_latexmk)
    res_direct = await latex_compiler.compile_latex_file(workspace, "refs.tex")
    assert res_direct["ok"] is True, res_direct
    assert res_direct["runner"] == "direct-multipass", res_direct
    assert res_direct["passes"] >= 2, res_direct
    assert res_direct["unresolved_references"] is False, res_direct
    assert "There were undefined references" not in res_direct["log"]

    # 3. App-tool entry (`compile_latex_document`) uses the same multi-pass sandboxed compiler
    from backend.workspace import trust
    monkeypatch.setattr(trust, "TRUSTED_WORKSPACES_FILE", tmp_path / "trusted-workspaces.json")
    trust.trust_created_task_directory(workspace)
    app_res = await execute_codex_app_tool(
        "compile_latex_document",
        {"filePath": "refs.tex", "workspaceRoot": str(workspace)},
    )
    assert app_res["ok"] is True, app_res
    assert app_res["passes"] >= 2, app_res
    assert app_res["unresolved_references"] is False, app_res

    # 4. Stale PDF must NOT be reported as success when a later edit fails compilation
    tex.write_text("\\documentclass{article}\\begin{document}\\undefinedcmd\\end{document}\n", encoding="utf-8")
    res_fail = await latex_compiler.compile_latex_file(workspace, "refs.tex")
    assert res_fail["ok"] is False
    assert res_fail["pdf_path"] is None
