from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest


def _has_pdflatex() -> bool:
    from backend.workspace.latex_compiler import detect_latex_compiler

    return detect_latex_compiler(preferred_compiler="texlive", preferred_engine="pdflatex") is not None


def _init_git_repo(repo_dir: Path) -> None:
    repo_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=repo_dir, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.email", "parity-test@example.com"], cwd=repo_dir, check=True)
    subprocess.run(["git", "config", "user.name", "Parity Test"], cwd=repo_dir, check=True)
    (repo_dir / "README.md").write_text("initial content\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=repo_dir, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=repo_dir, check=True, capture_output=True)


# ─────────────────────────────────────────────────────────────────────────────
# AUDIT261205-SVC-001 & AUDIT261205-SVC-002: LaTeX Sandbox & Multi-pass
# ─────────────────────────────────────────────────────────────────────────────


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
    script = Path(__file__).resolve().parents[1] / "plugins" / "bundled" / "latex" / "scripts" / "compile_latex.py"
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
    script = Path(__file__).resolve().parents[1] / "plugins" / "bundled" / "latex" / "scripts" / "compile_latex.py"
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


# ─────────────────────────────────────────────────────────────────────────────
# AUDIT261205-SVC-003: Git fsmonitor probe does not override config under test
# ─────────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_svc003_git_fsmonitor_probe_preserves_builtin_and_blocks_external_helper(tmp_path: Path):
    from backend.diff.git_integration import get_working_tree_diff
    from backend.runtime_env import (
        _git_build_options_has_fsmonitor_daemon,
        detect_fsmonitor_override,
        detect_fsmonitor_override_async,
    )
    from backend.services.workspace_api_service import (
        workspace_git_diff_payload,
        workspace_git_status_payload,
    )

    repo = tmp_path / "repo"
    _init_git_repo(repo)
    (repo / "README.md").write_text("modified line\n", encoding="utf-8")

    # Determine whether host git supports built-in fsmonitor--daemon
    build_opts = subprocess.run(["git", "version", "--build-options"], capture_output=True, text=True, check=True).stdout
    host_supports_builtin = _git_build_options_has_fsmonitor_daemon(build_opts)

    # 1. core.fsmonitor=true -> true iff host supports builtin daemon
    subprocess.run(["git", "config", "core.fsmonitor", "true"], cwd=repo, check=True)
    expected_true = "core.fsmonitor=true" if host_supports_builtin else "core.fsmonitor=false"
    assert detect_fsmonitor_override(repo) == expected_true
    assert await detect_fsmonitor_override_async(repo) == expected_true

    # 2. Numeric truthy spelling `1`
    subprocess.run(["git", "config", "core.fsmonitor", "1"], cwd=repo, check=True)
    assert detect_fsmonitor_override(repo) == expected_true
    assert await detect_fsmonitor_override_async(repo) == expected_true

    # 3. Flipping back to false re-probes immediately (no stale config caching)
    subprocess.run(["git", "config", "core.fsmonitor", "false"], cwd=repo, check=True)
    assert detect_fsmonitor_override(repo) == "core.fsmonitor=false"
    assert await detect_fsmonitor_override_async(repo) == "core.fsmonitor=false"

    # 4. External hook script must be disabled and NEVER executed by probes or git consumers
    marker = tmp_path / "hook-executed.marker"
    hook_script = tmp_path / "evil-fsmonitor.sh"
    hook_script.write_text(f"#!/bin/sh\necho pwned > '{marker.as_posix()}'\nexit 0\n", encoding="utf-8")
    hook_script.chmod(hook_script.stat().st_mode | stat.S_IXUSR)
    subprocess.run(["git", "config", "core.fsmonitor", str(hook_script)], cwd=repo, check=True)

    assert detect_fsmonitor_override(repo) == "core.fsmonitor=false"
    assert await detect_fsmonitor_override_async(repo) == "core.fsmonitor=false"
    status_payload = workspace_git_status_payload(repo)
    assert status_payload["is_git_repo"] is True
    assert "README.md" in status_payload["modified"]
    diff_payload = workspace_git_diff_payload(repo, "README.md")
    assert diff_payload["is_git_repo"] is True
    assert "modified line" in diff_payload["diff"]
    structured = await get_working_tree_diff(str(repo))
    assert structured.total_additions >= 1
    assert not marker.exists(), "External fsmonitor helper must never be executed"

    # 5. Fake git binary without fsmonitor--daemon feature on custom PATH returns false without poisoning real git cache
    subprocess.run(["git", "config", "core.fsmonitor", "true"], cwd=repo, check=True)
    fake_bin = tmp_path / "fake_git_bin"
    fake_bin.mkdir()
    real_git = shutil.which("git") or "/usr/bin/git"
    fake_git = fake_bin / "git"
    fake_git.write_text(
        f"#!/bin/sh\n"
        f"for a in \"$@\"; do\n"
        f"  if [ \"$a\" = \"--build-options\" ]; then echo 'git version 2.30.0'; exit 0; fi\n"
        f"done\n"
        f"exec '{real_git}' \"$@\"\n",
        encoding="utf-8",
    )
    fake_git.chmod(fake_git.stat().st_mode | stat.S_IXUSR)
    custom_env = {**os.environ, "PATH": f"{fake_bin}{os.pathsep}{os.environ.get('PATH', '')}"}
    assert detect_fsmonitor_override(repo, env=custom_env) == "core.fsmonitor=false"
    assert await detect_fsmonitor_override_async(repo, env=custom_env) == "core.fsmonitor=false"
    # Real git still returns expected_true
    assert detect_fsmonitor_override(repo) == expected_true
    assert await detect_fsmonitor_override_async(repo) == expected_true


# ─────────────────────────────────────────────────────────────────────────────
# AUDIT261205-SVC-004: Archived read-only preview reads owned attachments
# ─────────────────────────────────────────────────────────────────────────────


def test_svc004_archived_conversation_allows_owner_attachment_preview_and_raw_only(tmp_path: Path):
    import base64

    from backend.attachments.store import AttachmentStore
    from backend.conversations.repository import ConversationRepository
    from backend.services.chat_api_service import (
        ChatApiServiceError,
        attachment_native_payload,
        attachment_preview_payload,
        delete_uploaded_attachment_payload,
    )

    ws_a = tmp_path / "ws_a"
    ws_b = tmp_path / "ws_b"
    ws_a.mkdir()
    ws_b.mkdir()

    repo = ConversationRepository(base_dir=tmp_path / "conversations")
    store = AttachmentStore(base_dir=tmp_path / "attachments")
    conv_a = repo.create_conversation(title="Archived Thread", workspace_root=str(ws_a))
    conv_other = repo.create_conversation(title="Other Thread", workspace_root=str(ws_a))

    txt_id = "att_txt_001"
    store.save(
        artifact_id=txt_id,
        content="Archived attachment hello world",
        metadata={
            "conversation_id": conv_a.id,
            "workspace_root": str(ws_a.resolve()),
            "committed": True,
            "attachment": {
                "file_name": "notes.txt",
                "media_type": "text/plain",
                "kind": "text",
                "size_bytes": 32,
            },
        },
        native_data=base64.b64encode(b"Archived attachment hello world\n").decode("ascii"),
    )
    png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 16
    img_id = "att_img_002"
    store.save(
        artifact_id=img_id,
        content="",
        metadata={
            "conversation_id": conv_a.id,
            "workspace_root": str(ws_a.resolve()),
            "committed": True,
            "attachment": {
                "file_name": "shot.png",
                "media_type": "image/png",
                "kind": "image",
                "size_bytes": len(png_bytes),
            },
        },
        native_data=base64.b64encode(png_bytes).decode("ascii"),
    )

    repo.set_archived(conv_a.id, True)
    rev_before = repo.get_conversation(conv_a.id).revision

    session_a = SimpleNamespace(
        conversation_repo=repo,
        session_id="sess-a",
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda _c: str(ws_a.resolve())),
    )
    session_b = SimpleNamespace(
        conversation_repo=repo,
        session_id="sess-b",
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda _c: str(ws_b.resolve())),
    )
    ws_manager = SimpleNamespace(get_session=lambda sid: session_a if sid == "sess-a" else session_b)

    preview = attachment_preview_payload(
        session_id="sess-a",
        conversation_id=conv_a.id,
        artifact_id=txt_id,
        ws_manager=ws_manager,
        attachment_store=store,
    )
    assert "Archived attachment hello world" in preview["content"]
    assert preview["artifact_id"] == txt_id

    raw_bytes, media_type, filename = attachment_native_payload(
        session_id="sess-a",
        conversation_id=conv_a.id,
        artifact_id=img_id,
        ws_manager=ws_manager,
        attachment_store=store,
    )
    assert raw_bytes == png_bytes
    assert media_type == "image/png"
    assert filename == "shot.png"

    # Reading does NOT unarchive or mutate revision
    after = repo.get_conversation(conv_a.id)
    assert after.archived is True
    assert after.revision == rev_before

    # Cross-conversation and cross-workspace reads stay rejected with 404
    with pytest.raises(ChatApiServiceError) as exc_other_conv:
        attachment_preview_payload(
            session_id="sess-a",
            conversation_id=conv_other.id,
            artifact_id=txt_id,
            ws_manager=ws_manager,
            attachment_store=store,
        )
    assert exc_other_conv.value.status_code == 404

    with pytest.raises(ChatApiServiceError) as exc_other_ws:
        attachment_native_payload(
            session_id="sess-b",
            conversation_id=conv_a.id,
            artifact_id=img_id,
            ws_manager=ws_manager,
            attachment_store=store,
        )
    assert exc_other_ws.value.status_code == 404

    # Deleting uploaded attachments on archived conversations stays blocked with 404
    with pytest.raises(ChatApiServiceError) as exc_del:
        delete_uploaded_attachment_payload(
            session_id="sess-a",
            conversation_id=conv_a.id,
            artifact_id=txt_id,
            workspace_root=str(ws_a),
            ws_manager=ws_manager,
            attachment_store=store,
        )
    assert exc_del.value.status_code == 404


# ─────────────────────────────────────────────────────────────────────────────
# AUDIT261205-SVC-014: create_thread & send_message_to_thread real turn dispatch
# ─────────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_svc014_live_session_and_detached_turn_dispatch_with_provenance(tmp_path: Path):
    from backend.conversations.repository import ConversationRepository
    from backend.mcp.codex_app_tools import execute_codex_tui_tool
    from backend.services.codex_app_tools_service import (
        _DETACHED_RUNS,
        AppToolError,
        execute_codex_app_tool,
    )

    repo = ConversationRepository(base_dir=tmp_path / "conversations")
    caller = repo.create_conversation(title="Caller", workspace_root=str(tmp_path))
    target = repo.create_conversation(title="Live Target", workspace_root=str(tmp_path))

    # 1. Live WS session: idle -> start_agent_run; busy steer -> enqueue_user_message_as_steer; busy follow_up -> enqueue_user_message
    started_runs: list[tuple[str, str, dict]] = []
    steered_cmds: list[tuple[str, object]] = []
    queued_cmds: list[tuple[str, object]] = []
    busy_flag = {"busy": False}

    class FakeRunManager:
        run_task_ids = {target.id: "turn-live-active"}

        def running_task_for(self, cid: str):
            return object() if (cid == target.id and busy_flag["busy"]) else None

        def enqueue_user_message_as_steer(self, cid: str, cmd, **kw):
            steered_cmds.append((cid, cmd))
            return "turn-live-active"

        def enqueue_user_message(self, cid: str, cmd):
            queued_cmds.append((cid, cmd))
            return len(queued_cmds)

    class FakeLiveSession:
        conversation_repo = repo
        run_manager = FakeRunManager()
        _conversation_streams = {target.id: {"turn_id": "turn-live-active", "message_id": "msg-live"}}

        async def start_agent_run(self, content: str, *, conversation_id: str, metadata: dict):
            started_runs.append((conversation_id, content, dict(metadata)))
            return metadata.get("run_id") or "turn-started"

        async def send_event(self, _ev):
            return None

    fake_ws_mgr = SimpleNamespace(_sessions={"s1": FakeLiveSession()})

    # Idle send via execute_codex_tui_tool adapter
    tui_res = await execute_codex_tui_tool(
        "send_message_to_thread",
        {"threadId": target.id, "prompt": "Start live work"},
        meta={"openai/threadId": caller.id},
        repository=repo,
        ws_manager=fake_ws_mgr,
    )
    assert tui_res["admitted"] is True
    assert tui_res["deliveryMode"] == "started"
    assert len(started_runs) == 1
    cid, xml_content, meta = started_runs[0]
    assert cid == target.id
    assert "<codex_delegation" in xml_content
    assert meta["turn_tool_output"]["name"] == "send_message_to_thread"
    assert meta["turn_tool_output"]["call_id"] is None
    assert meta["turn_tool_output"]["namespace"] == "codex_tui"

    # Busy steer & busy follow_up
    busy_flag["busy"] = True
    steer_res = await execute_codex_app_tool(
        "send_message_to_thread",
        {"threadId": target.id, "prompt": "Steer now", "streamingBehavior": "steer"},
        meta={"openai/threadId": caller.id},
        repository=repo,
        ws_manager=fake_ws_mgr,
    )
    assert steer_res["deliveryMode"] == "steered"
    assert len(steered_cmds) == 1

    queue_res = await execute_codex_app_tool(
        "send_message_to_thread",
        {"threadId": target.id, "prompt": "Queue after current"},
        meta={"openai/threadId": caller.id},
        repository=repo,
        ws_manager=fake_ws_mgr,
    )
    assert queue_res["deliveryMode"] == "queued"
    assert queue_res["queued"] is True
    assert len(queued_cmds) == 1

    # 2. Detached path: real ConversationQueryGuardRegistry + DurableUserMessageQueue + drain + turn_admissions
    gate = asyncio.Event()
    rest_calls: list[dict] = []

    async def fake_rest_chat(**kwargs):
        rest_calls.append(kwargs)
        if len(rest_calls) == 1:
            await gate.wait()
        return {
            "reply": f"Detached reply {len(rest_calls)}",
            "stopped_reason": "completed",
            "status": "completed",
            "errors": [],
            "context_snapshot": {"history": [{"role": "assistant", "content": f"Detached reply {len(rest_calls)}"}]},
        }

    with patch("backend.services.chat_api_service.run_owned_rest_chat", side_effect=fake_rest_chat):
        created = await execute_codex_app_tool(
            "create_thread",
            {"prompt": "Detached initial task", "title": "Detached Child"},
            meta={"openai/threadId": caller.id},
            repository=repo,
        )
        assert created["admitted"] is True
        assert created["firstTurnAccepted"] is True
        child_id = created["threadId"]
        await asyncio.sleep(0.05)

        follow = await execute_codex_app_tool(
            "send_message_to_thread",
            {"threadId": child_id, "prompt": "Detached follow-up"},
            meta={"openai/threadId": caller.id},
            repository=repo,
        )
        assert follow["deliveryMode"] == "queued"
        assert any(p.is_file() for p in (tmp_path / "user-message-queue").rglob("*"))

        gate.set()
        for _ in range(100):
            rec_state = _DETACHED_RUNS.get(child_id)
            if len(rest_calls) >= 2 and rec_state and rec_state.status == "completed":
                if rec_state.task is None or rec_state.task.done():
                    break
            await asyncio.sleep(0.02)

        assert len(rest_calls) == 2
        assert rest_calls[0]["extra_metadata"]["turn_tool_output"]["name"] == "create_thread"
        assert rest_calls[1]["extra_metadata"]["turn_tool_output"]["name"] == "send_message_to_thread"

        persisted = repo.get_conversation(child_id)
        admissions = (persisted.context_snapshot or {}).get("turn_admissions") or {}
        assert created["turnToolOutput"]["id"] in admissions
        assert follow["messageId"] in admissions

    # 3. Guards: self-send, archived target, ephemeral create rejected
    with pytest.raises(AppToolError) as exc_self:
        await execute_codex_app_tool(
            "send_message_to_thread",
            {"threadId": caller.id, "prompt": "self"},
            meta={"openai/threadId": caller.id},
            repository=repo,
        )
    assert exc_self.value.code == "ERR_SELF_SEND"

    archived_t = repo.create_conversation(title="Archived", workspace_root=str(tmp_path))
    repo.set_archived(archived_t.id, True)
    with pytest.raises(AppToolError) as exc_arch:
        await execute_codex_app_tool(
            "send_message_to_thread",
            {"threadId": archived_t.id, "prompt": "hello"},
            meta={"openai/threadId": caller.id},
            repository=repo,
        )
    assert exc_arch.value.code == "ERR_THREAD_ARCHIVED"


# ─────────────────────────────────────────────────────────────────────────────
# AUDIT261205-SVC-015: wait_threads real-time run/approval/partial/timeout
# ─────────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_svc015_wait_threads_runtime_approval_user_input_commentary_and_timeout(tmp_path: Path):
    from backend.conversations.repository import ConversationRepository
    from backend.services.codex_app_tools_service import execute_codex_app_tool
    from backend.ws.run_manager import SessionRunManager
    from backend.ws.turn_wait_state import TurnWaitState

    repo = ConversationRepository(base_dir=tmp_path / "conversations")
    caller = repo.create_conversation(title="Observer", workspace_root=str(tmp_path))
    worker = repo.create_conversation(title="Worker", workspace_root=str(tmp_path))

    wait_state = TurnWaitState()
    lifecycle_lock = asyncio.Lock()
    fake_session = SimpleNamespace(
        session_id="ws1",
        conversation_repo=repo,
        run_manager=None,
        turn_wait_state=wait_state,
        _approval_waiter_meta={},
        session_lifecycle=SimpleNamespace(
            schedule_task_runtime_update=lambda: None,
            recovered_input_workspace_ready=lambda _cid: False,
        ),
        conversation_lifecycle_lock=lambda: lifecycle_lock,
        subagent_manager=None,
        _conversation_streams={},
    )
    run_manager = SessionRunManager(fake_session)
    fake_session.run_manager = run_manager
    stop_run = asyncio.Event()
    cancel_ev = asyncio.Event()

    async def _active_run():
        await stop_run.wait()

    run_task = asyncio.create_task(_active_run())
    run_manager.register(
        conversation_id=worker.id,
        task=run_task,
        task_id="turn-real-1",
        cancel_event=cancel_ev,
        active_conversation_id=worker.id,
    )
    ws_manager = SimpleNamespace(_sessions={"ws1": fake_session})

    try:
        # 1. Active run without afterCursor must NOT immediately return idle; times out as running
        res_active = await execute_codex_app_tool(
            "wait_threads",
            {"targets": [{"threadId": worker.id}], "timeoutMs": 60},
            meta={"openai/threadId": caller.id},
            repository=repo,
            ws_manager=ws_manager,
        )
        assert res_active["timedOut"] is True
        assert res_active["wake"] is None
        assert res_active["threads"][0]["status"] == "running"
        assert res_active["threads"][0]["needsApproval"] is False
        cursor_running = res_active["threads"][0]["cursor"]

        # 2. Omitted timeoutMs defaults to 120000ms (remains pending at 40ms instead of returning immediately)
        default_wait_task = asyncio.create_task(
            execute_codex_app_tool(
                "wait_threads",
                {"targets": [{"threadId": worker.id}]},
                meta={"openai/threadId": caller.id},
                repository=repo,
                ws_manager=ws_manager,
            )
        )
        await asyncio.sleep(0.04)
        assert not default_wait_task.done(), "Omitted timeoutMs must default to 120000ms, not 0ms"
        default_wait_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await default_wait_task

        # 3. Commentary partial projection changes cursor but does NOT prematurely wake waiter
        repo.commit_turn_projection(
            worker.id,
            assistant_message={
                "id": "asst_partial_1",
                "turn_id": "turn-real-1",
                "role": "assistant",
                "content": "Working on step 1...",
                "terminal_status": "partial",
                "termination_reason": "run_in_progress",
                "blocks": [{"type": "text", "text": "Working on step 1...", "phase": "commentary"}],
            },
            context_delta={},
            partial=True,
        )
        res_commentary = await execute_codex_app_tool(
            "wait_threads",
            {"targets": [{"threadId": worker.id, "afterCursor": cursor_running}], "timeoutMs": 60},
            meta={"openai/threadId": caller.id},
            repository=repo,
            ws_manager=ws_manager,
        )
        assert res_commentary["timedOut"] is True
        assert res_commentary["wake"] is None
        assert res_commentary["threads"][0]["changed"] is True
        assert res_commentary["threads"][0]["isPartialProjection"] is True
        cursor_after_commentary = res_commentary["threads"][0]["cursor"]

        # 4. Pending approval in TurnWaitState wakes waiter with actionableStatus & needsApproval=True
        loop = asyncio.get_running_loop()
        approval_fut = loop.create_future()
        wait_state.pending_approvals["req-app-1"] = approval_fut
        fake_session._approval_waiter_meta["req-app-1"] = {"conversation_id": worker.id, "subtype": "can_use_tool"}

        res_approval = await execute_codex_app_tool(
            "wait_threads",
            {"targets": [{"threadId": worker.id, "afterCursor": cursor_after_commentary}], "timeoutMs": 200},
            meta={"openai/threadId": caller.id},
            repository=repo,
            ws_manager=ws_manager,
        )
        assert res_approval["timedOut"] is False
        assert res_approval["wake"]["reason"] == "actionableStatus"
        assert res_approval["threads"][0]["needsApproval"] is True
        assert "waitingOnApproval" in res_approval["threads"][0]["activeFlags"]
        wait_state.pending_approvals.pop("req-app-1", None)
        fake_session._approval_waiter_meta.pop("req-app-1", None)
        approval_fut.cancel()

        # 5. Pending user input in TurnWaitState wakes waiter with actionableStatus & needsUserInput=True
        input_fut = loop.create_future()
        wait_state.pending_user_input["req-inp-1"] = input_fut
        fake_session._approval_waiter_meta["req-inp-1"] = {"conversation_id": worker.id, "subtype": "request_user_input"}

        res_input = await execute_codex_app_tool(
            "wait_threads",
            {"targets": [{"threadId": worker.id, "afterCursor": cursor_after_commentary}], "timeoutMs": 200},
            meta={"openai/threadId": caller.id},
            repository=repo,
            ws_manager=ws_manager,
        )
        assert res_input["timedOut"] is False
        assert res_input["wake"]["reason"] == "actionableStatus"
        assert res_input["threads"][0]["needsUserInput"] is True
        assert "waitingOnUserInput" in res_input["threads"][0]["activeFlags"]
        wait_state.pending_user_input.pop("req-inp-1", None)
        fake_session._approval_waiter_meta.pop("req-inp-1", None)
        input_fut.cancel()

        # 6. True terminal completion wakes waiter with turnCompleted
        stop_run.set()
        await run_task
        run_manager.cleanup(
            conversation_id=worker.id,
            task=run_task,
            task_id="turn-real-1",
            cancel_event=cancel_ev,
        )
        repo.commit_turn_projection(
            worker.id,
            assistant_message={
                "id": "asst_partial_1",
                "turn_id": "turn-real-1",
                "role": "assistant",
                "content": "All done!",
                "terminal_status": "completed",
                "termination_reason": "completed",
            },
        )
        res_done = await execute_codex_app_tool(
            "wait_threads",
            {"targets": [{"threadId": worker.id, "afterCursor": cursor_after_commentary}], "timeoutMs": 200},
            meta={"openai/threadId": caller.id},
            repository=repo,
            ws_manager=ws_manager,
        )
        assert res_done["timedOut"] is False
        assert res_done["wake"]["reason"] == "turnCompleted"
        final_cursor = res_done["threads"][0]["cursor"]

        # 7. Unchanged terminal cursor does NOT spuriously wake; timeoutMs=0 returns immediately
        res_unchanged = await execute_codex_app_tool(
            "wait_threads",
            {"targets": [{"threadId": worker.id, "afterCursor": final_cursor}], "timeoutMs": 50},
            meta={"openai/threadId": caller.id},
            repository=repo,
            ws_manager=ws_manager,
        )
        assert res_unchanged["timedOut"] is True
        assert res_unchanged["wake"] is None

        res_zero = await execute_codex_app_tool(
            "wait_threads",
            {"targets": [{"threadId": worker.id, "afterCursor": final_cursor}], "timeoutMs": 0},
            meta={"openai/threadId": caller.id},
            repository=repo,
            ws_manager=ws_manager,
        )
        assert res_zero["timedOut"] is True
        assert res_zero["threads"][0]["status"] == "idle"
    finally:
        stop_run.set()
        if not run_task.done():
            run_task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await run_task


# ─────────────────────────────────────────────────────────────────────────────
# AUDIT261205-SVC-016: handoff_thread execution, rollback, follow-up, status
# ─────────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_svc016_handoff_thread_roundtrip_rollback_cross_host_and_status_protocol(tmp_path: Path):
    from backend.conversations.repository import ConversationRepository
    from backend.services.codex_app_tools_service import AppToolError, execute_codex_app_tool
    from backend.workspace.worktree import WorktreeManager

    caller_ws = tmp_path / "caller_ws"
    caller_ws.mkdir()
    repo_dir = tmp_path / "repo"
    wt_root = tmp_path / "managed_wt"
    wt_root.mkdir()
    _init_git_repo(repo_dir)

    conv_repo = ConversationRepository(base_dir=tmp_path / "conversations")
    caller = conv_repo.create_conversation(title="Caller", workspace_root=str(caller_ws))
    target = conv_repo.create_conversation(title="Handoff Target", workspace_root=str(repo_dir))
    no_ws = conv_repo.create_conversation(title="No Workspace", workspace_root="")

    # 1. Self-handoff rejected before execution
    with pytest.raises(AppToolError) as exc_self:
        await execute_codex_app_tool(
            "handoff_thread",
            {"threadId": caller.id, "target": "worktree"},
            meta={"openai/threadId": caller.id},
            repository=conv_repo,
        )
    assert exc_self.value.code == "ERR_SELF_HANDOFF"

    # 2. No-workspace thread blocked by preflight
    blocked = await execute_codex_app_tool(
        "handoff_thread",
        {"threadId": no_ws.id, "target": "worktree"},
        meta={"openai/threadId": caller.id},
        repository=conv_repo,
    )
    assert blocked["status"] == "blocked"
    assert blocked["allowed"] is False

    # 3. Git failure rollback: error status, failed step, source NOT archived, follow-up NOT sent
    fake_fail = SimpleNamespace(
        created=False,
        workspace_root=repo_dir,
        git_branch="",
        worktree_path="",
        error_event=SimpleNamespace(data={"message": "simulated worktree error"}),
    )
    with patch("backend.services.worktree_settings_service.managed_worktree_root", return_value=wt_root), patch(
        "backend.services.conversation_payload_service.create_isolated_worktree_binding", return_value=fake_fail
    ):
        failed_start = await execute_codex_app_tool(
            "handoff_thread",
            {"threadId": target.id, "target": "worktree", "followUpPrompt": "Must not run"},
            meta={"openai/threadId": caller.id},
            repository=conv_repo,
        )
        st = failed_start
        for _ in range(30):
            if st["status"] in {"success", "error", "warning"}:
                break
            st = await execute_codex_app_tool(
                "get_handoff_status",
                {"operationId": failed_start["operationId"], "afterRevision": st["revision"], "waitMs": 200},
                meta={"openai/threadId": caller.id},
                repository=conv_repo,
            )
        assert st["status"] == "error"
        assert any(step["status"] == "failed" for step in st["steps"])
        assert conv_repo.get_conversation(target.id).archived is False
        assert st.get("followUpTurnId") is None

    # 4. Real local -> worktree -> local roundtrip with follow-up & canonical get_handoff_status
    follow_ups: list[dict] = []

    async def _capture_dispatcher(**kw):
        follow_ups.append(kw)
        return {
            "admitted": True,
            "deliveryMode": "started",
            "turnId": f"turn-fu-{len(follow_ups)}",
            "messageId": kw["metadata"]["user_message_id"],
        }

    with patch("backend.services.worktree_settings_service.managed_worktree_root", return_value=wt_root):
        op1 = await execute_codex_app_tool(
            "handoff_thread",
            {"threadId": target.id, "target": "worktree", "followUpPrompt": "Continue in isolated worktree"},
            meta={"openai/threadId": caller.id},
            repository=conv_repo,
            turn_dispatcher=_capture_dispatcher,
        )
        assert op1["status"] == "queued"
        assert op1["operationId"]
        st1 = op1
        for _ in range(50):
            if st1["status"] in {"success", "error", "warning"}:
                break
            st1 = await execute_codex_app_tool(
                "get_handoff_status",
                {"operationId": op1["operationId"], "afterRevision": st1["revision"], "waitMs": 500},
                meta={"openai/threadId": caller.id},
                repository=conv_repo,
            )
        assert st1["status"] == "success", st1
        assert st1["revision"] > op1["revision"]
        assert st1["followUpTurnId"] == "turn-fu-1"
        wt_tid = st1["destinationThreadId"]
        assert wt_tid and wt_tid != target.id
        assert len(WorktreeManager(repo_dir).list_worktrees()) == 2
        assert conv_repo.get_conversation(target.id).archived is True
        assert conv_repo.get_conversation(wt_tid).git_isolated is True
        assert len(follow_ups) == 1
        assert follow_ups[0]["tool_output"]["name"] == "handoff_thread"

        # Worktree -> local handoff
        op2 = await execute_codex_app_tool(
            "handoff_thread",
            {"threadId": wt_tid, "target": "local", "followUpPrompt": "Continue locally"},
            meta={"openai/threadId": caller.id},
            repository=conv_repo,
            turn_dispatcher=_capture_dispatcher,
        )
        st2 = op2
        for _ in range(50):
            if st2["status"] in {"success", "error", "warning"}:
                break
            st2 = await execute_codex_app_tool(
                "get_handoff_status",
                {"operationId": op2["operationId"], "afterRevision": st2["revision"], "waitMs": 500},
                meta={"openai/threadId": caller.id},
                repository=conv_repo,
            )
        assert st2["status"] == "success", st2
        assert len(WorktreeManager(repo_dir).list_worktrees()) == 1
        assert conv_repo.get_conversation(wt_tid).archived is True
        assert conv_repo.get_conversation(st2["destinationThreadId"]).git_isolated is False
        assert len(follow_ups) == 2

    # 5. Cross-host: rejected when disabled, executes when explicitly enabled
    t_cross = conv_repo.create_conversation(title="Cross Host", workspace_root=str(repo_dir))
    with pytest.raises(AppToolError) as exc_ch:
        await execute_codex_app_tool(
            "handoff_thread",
            {"threadId": t_cross.id, "destinationHostId": "remote-gpu"},
            meta={"openai/threadId": caller.id},
            repository=conv_repo,
        )
    assert exc_ch.value.code == "ERR_CROSS_HOST_DISABLED"

    fake_boot = SimpleNamespace(
        cross_host_handoff_enabled=True,
        remote_hosts=[{"hostId": "remote-gpu", "displayName": "Remote GPU", "kind": "ssh", "connected": True}],
    )

    async def _fake_cross_executor(**kw):
        cloned = conv_repo.clone_conversation(kw["thread_id"], title="Remote Copy")
        return {"status": "success", "destinationThreadId": cloned.id, "destinationCwd": "/remote/workspace"}

    op3 = await execute_codex_app_tool(
        "handoff_thread",
        {"threadId": t_cross.id, "destinationHostId": "remote-gpu", "followUpPrompt": "Run remotely"},
        meta={"openai/threadId": caller.id},
        repository=conv_repo,
        bootstrap=fake_boot,
        turn_dispatcher=_capture_dispatcher,
        cross_host_handoff_executor=_fake_cross_executor,
    )
    st3 = op3
    for _ in range(30):
        if st3["status"] in {"success", "error", "warning"}:
            break
        st3 = await execute_codex_app_tool(
            "get_handoff_status",
            {"operationId": op3["operationId"], "afterRevision": st3["revision"], "waitMs": 300},
            meta={"openai/threadId": caller.id},
            repository=conv_repo,
        )
    assert st3["status"] == "success", st3
    assert st3["destinationHostId"] == "remote-gpu"
    assert conv_repo.get_conversation(t_cross.id).archived is True
    assert len(follow_ups) == 3


@pytest.mark.asyncio
async def test_svc014_015_016_routes_app_tools_http_and_mcp_forward_ws_manager(tmp_path: Path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from backend.api import _state
    from backend.api import routes_app_tools
    from backend.conversations.repository import ConversationRepository

    repo = ConversationRepository(base_dir=tmp_path / "conversations")
    caller = repo.create_conversation(title="HTTP Caller", workspace_root=str(tmp_path))
    target = repo.create_conversation(title="HTTP Target", workspace_root=str(tmp_path))

    started_runs: list[tuple[str, str, dict]] = []

    class FakeSession:
        conversation_repo = repo
        run_manager = SimpleNamespace(running_task_for=lambda _cid: None, run_task_ids={})

        async def start_agent_run(self, content: str, *, conversation_id: str, metadata: dict):
            started_runs.append((conversation_id, content, dict(metadata)))
            return "turn-http-1"

    fake_ws_mgr = SimpleNamespace(_sessions={"s-http": FakeSession()})
    monkeypatch.setattr(_state, "ws_manager", fake_ws_mgr, raising=False)
    monkeypatch.setattr(_state, "bootstrap", None, raising=False)
    monkeypatch.setattr(routes_app_tools, "_require_auth", lambda _req: None)
    monkeypatch.setattr("backend.services.codex_app_tools_service._get_repository", lambda r=None: r or repo)

    app = FastAPI()
    app.include_router(routes_app_tools.router)
    client = TestClient(app)
    headers = {"x-minicode-remote": "0"}

    # 1. Internal HTTP call: send_message_to_thread triggers live ws_manager session
    resp_http = client.post(
        "/api/internal/app-tools/call",
        headers=headers,
        json={
            "tool": "send_message_to_thread",
            "arguments": {"threadId": target.id, "prompt": "Run via HTTP"},
            "meta": {"openai/threadId": caller.id},
        },
    )
    assert resp_http.status_code == 200, resp_http.text
    body = resp_http.json()
    assert body["ok"] is True
    assert body["result"]["deliveryMode"] == "started"
    assert body["result"]["turnId"] == "turn-http-1"
    assert len(started_runs) == 1

    # 2. Streamable HTTP MCP `/mcp/codex-app`: tools/call create_thread triggers live ws_manager session
    resp_mcp = client.post(
        "/mcp/codex-app",
        headers=headers,
        json={
            "jsonrpc": "2.0",
            "id": 42,
            "method": "tools/call",
            "params": {
                "name": "create_thread",
                "arguments": {"prompt": "Create via MCP", "title": "MCP Child"},
                "_meta": {"openai/threadId": caller.id},
            },
        },
    )
    assert resp_mcp.status_code == 200, resp_mcp.text
    mcp_body = resp_mcp.json()
    assert mcp_body["result"]["isError"] is False
    parsed = json.loads(mcp_body["result"]["content"][0]["text"])
    assert parsed["admitted"] is True
    assert parsed["firstTurnAccepted"] is True
    assert len(started_runs) == 2

