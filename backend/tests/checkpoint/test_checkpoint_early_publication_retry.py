"""Retain the original writer candidate before directory/lock materialization.

Independent producer, failed-turn and recovery processes use the production
QueryEngine, checkpoint/journal writers, WS handler and real local HTTP peer.
The WS transport/repository/admission shells remain fixtures, not native UI.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
from dataclasses import asdict
import errno
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
from types import SimpleNamespace

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

import pytest

from backend.agent.checkpoint import (
    load_latest_run_checkpoint, save_run_checkpoint, validate_run_checkpoint_payload,
)
from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import execution_journal_owner
from backend.agent.loop_session import AgentLoopSessionContext
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, PermissionSettings, TokenBudget
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.services.checkpoint_service import prepare_run_checkpoint_resume
from backend.tests.checkpoint import test_checkpoint_latest_progress_retry as latest
from backend.tests.checkpoint import test_checkpoint_legacy_process_boundaries as legacy
from backend.tests.harness import test_queryengine_process_mail_recovery as chain
from backend.tools.read_file import ReadFileTool
from backend.tools.registry import ToolRegistry
from backend.ws.handlers.misc import handle_agent_resume

POSIX_BOUNDARY = pytest.mark.skipif(
    os.name == "nt" or os.geteuid() == 0,
    reason="Requires an unprivileged POSIX directory/lock permission boundary",
)


def _deny_checkpoint_parent(state_root: Path, boundary: str) -> tuple[Path, int]:
    parent = state_root / "checkpoints"
    parent.mkdir(parents=True, exist_ok=True)
    session_dir = parent / legacy.FAILURE_SESSION
    lock = parent / f".{legacy.FAILURE_SESSION}.checkpoints.lock"
    assert not session_dir.exists() and not lock.exists()
    if boundary == "lock":
        session_dir.mkdir()
    original_mode = stat.S_IMODE(parent.stat().st_mode)
    parent.chmod(0o500)
    return parent, original_mode


@POSIX_BOUNDARY
@pytest.mark.parametrize("boundary", ["mkdir", "lock"])
def test_early_io_error_retains_verified_candidate_and_allocates_only_when_published(tmp_path, boundary):
    builder = ContextBuilder()
    builder.append_user(chain.USER_INPUT)
    builder.append_assistant("Canonical original history " + "原字节\r\n" * 1000)
    snapshot = builder.export_snapshot()
    parent, original_mode = _deny_checkpoint_parent(tmp_path, boundary)
    pending, receipt = {}, {}
    kwargs = dict(base_dir=tmp_path, session_id=legacy.FAILURE_SESSION,
        run_id="early-original-run", conversation_id=chain.CONVERSATION,
        user_message=chain.USER_INPUT, iterations=4, reply="Original auxiliary reply " * 5000,
        messages=snapshot["history"], context_snapshot=snapshot, tool_calls=[],
        active_skills=["original-skill"], disabled_tools={"disabled-tool"},
        stopped_reason="interrupted", last_mutation_index=3,
        resume_payload={"run_id": "early-original-run", "conversation_id": chain.CONVERSATION, "role": "main"})
    try:
        with pytest.raises(PermissionError) as error:
            save_run_checkpoint(**kwargs, pending=pending, receipt=receipt)
        assert error.value.errno in {errno.EACCES, errno.EPERM}
        assert pending, "The existing writer must freeze its candidate before the first filesystem operation"
        retained = validate_run_checkpoint_payload(pending)
        assert retained.context_snapshot["history"] == snapshot["history"]
        assert retained.run_id == kwargs["run_id"] and receipt == {}
        assert list(parent.glob("*/*.json")) == []
    finally:
        parent.chmod(original_mode)

    captured = deepcopy(pending)
    # A newer real sequence can exist by the time permission returns. This
    # proves retained envelope coordinates are never used as publication authority.
    for _ in range(2):
        save_run_checkpoint(**kwargs)
    snapshot["history"][0]["content"] = "LATE_MUTATION_MUST_NOT_REPLACE_CAPTURED_USER_INPUT"
    path = save_run_checkpoint(**kwargs, retry_payload=captured, receipt=receipt)
    published = json.loads(path.read_text())
    assert published["sequence"] == 3 and receipt["sequence"] == 3
    for key in set(captured) - {"timestamp", "sequence", "checksum"}:
        assert published[key] == captured[key], key
    assert published["context_snapshot"]["history"][0]["content"] == chain.USER_INPUT


async def _failed_process(root: Path, boundary: str):
    runtime = legacy._runtime(root)
    parent = None
    session = None
    identity = {"pid": os.getpid(), "phase": f"failure-{boundary}",
        "runtime_instance_id": runtime._runtime_instance_id,
        "runtime_owner_token": runtime._runtime_owner_token,
        "process_start_identity": runtime._runtime_process_start_identity}
    phase = root / "failure-middle"
    try:
        resume = prepare_run_checkpoint_resume(session_id=legacy.FAILURE_SESSION,
            requested_conversation_id=chain.CONVERSATION, runtime=runtime)
        assert resume is not None
        hashes_before = legacy._checkpoint_hashes(runtime.state_root)
        parent, original_mode = _deny_checkpoint_parent(runtime.state_root, boundary)
        expected = (parent / legacy.FAILURE_SESSION if boundary == "mkdir"
            else parent / f".{legacy.FAILURE_SESSION}.checkpoints.lock")
        chain._write(phase / "permission-boundary.json", {"boundary": boundary,
            "expected_error_path": str(expected), "parent": str(parent),
            "mode": oct(stat.S_IMODE(parent.stat().st_mode)), "euid": os.geteuid()})
        workspace = root / "workspace"
        (workspace / "progress.txt").write_text(legacy.TOOL_FILE_TEXT)
        budget = TokenBudget(total=100_000, response_reserve=4096)
        metadata, owner_context = {}, None
        journal = runtime.execution_journal(execution_journal_owner(
            "conversation", latest.STORE_ID, chain.CONVERSATION))

        async def observe_request(index, request):
            chain._write(phase / f"request-{index}-before-response.json", {**identity,
                "snapshot": builder.export_snapshot(), "wire_metadata": request.get("metadata", {})})

        def observe_setup(**facts):
            nonlocal metadata, owner_context
            metadata, owner_context = facts["metadata"], facts["run_context"]

        async with legacy._read_tool_receiver(phase / "wire", request_observer=observe_request) as (adapter, requests, errors):
            builder = ContextBuilder(llm=adapter, token_budget=budget, base_instructions="Process recovery fixture.")
            state = AgentState(user_message=resume.user_message, conversation_id=chain.CONVERSATION)
            artifacts = ArtifactStore(storage_dir=root / "artifacts")
            registry = ToolRegistry()
            registry.register(ReadFileTool(artifacts))
            session = AgentSession(llm=adapter, tool_registry=registry, artifact_store=artifacts,
                permission_checker=PermissionChecker(PermissionSettings(), workspace),
                agent_settings=AgentSettings(max_iterations=3), token_budget=budget, context_builder=builder,
                user_shell={"name": "zsh", "path": "/bin/zsh"})
            submission = QuerySubmission(user_message=resume.user_message, session=session, state=state,
                lifecycle_observer_factory=observe_setup, runtime=AgentLoopSessionContext(
                    workspace_root=workspace, session_id=resume.session_id,
                    run_context=RunContext(agent_runtime=runtime, multi_agent_version="v2",
                        execution_journal=journal, user_shell={"name": "zsh", "path": "/bin/zsh"}),
                    permission_context=PermissionContext(mode="bypass"), metadata={
                        "conversation_id": chain.CONVERSATION, "resume_from_checkpoint": True,
                        "resume_checkpoint_run_id": resume.run_id,
                        "resume_checkpoint_session_id": resume.checkpoint_session_id}))
            cancelled = False
            try:
                async for event in QueryEngine().submit(submission):
                    with (phase / "events.jsonl").open("a") as stream:
                        stream.write(json.dumps({"type": event.type, "data": event.data}, ensure_ascii=False, default=str) + "\n")
                    if event.type == "tool_result" and not cancelled:
                        cancelled = True
                        chain._write(phase / "cancellation-boundary.json", {"snapshot": builder.export_snapshot(),
                            "tool_calls": [asdict(record) for record in state.tool_calls], "iterations": state.iterations})
                        asyncio.current_task().cancel()
            except asyncio.CancelledError:
                assert cancelled
            assert cancelled
            source = runtime.latest_main_run(chain.CONVERSATION)
            event = owner_context.execution_journal.get_event(source.terminal_intent_event_id)
            chain._write(phase / "completed.json", {**identity, "run": asdict(source),
                "metadata": chain._metadata_receipt(metadata), "snapshot": builder.export_snapshot(),
                "committed_terminal_intents": [asdict(event)], "request_count": len(requests), "errors": errors,
                "checkpoint_hashes_before": hashes_before,
                "checkpoint_hashes_after": legacy._checkpoint_hashes(runtime.state_root)})
    finally:
        if parent is not None:
            parent.chmod(original_mode)
        if session is not None:
            await session.aclose()
        await runtime.aclose(release_lease=True)


async def _denied_process(root: Path, boundary: str):
    import backend.agent.runtime as runtime_module

    runtime = legacy._runtime(root)
    runtime_module._DEFAULT_RUNTIME = runtime
    parent = runtime.state_root / "checkpoints"
    original_mode = stat.S_IMODE(parent.stat().st_mode)
    parent.chmod(0o500)
    submitted, payloads, command_results = [], [], []
    workspace = root / "workspace"
    before = legacy._checkpoint_hashes(runtime.state_root)
    try:
        async with chain.chat_receiver(root / "recovery-denied/wire") as (_adapter, requests, errors):
            async def start_agent_run(user_message, **kwargs):
                submitted.append({"user_message": user_message, **kwargs})
                return "unexpected-admission"

            async def send_payload(payload, **_):
                payloads.append(deepcopy(payload))
                return True

            async def emit_command_result(command, message, **kwargs):
                command_results.append({"command": command, "message": message, **kwargs})

            repository = SimpleNamespace(store_instance_id=lambda: latest.STORE_ID,
                get_conversation_summary=lambda _: SimpleNamespace(id=chain.CONVERSATION,
                    workspace_root=str(workspace), worktree_path="", execution_cwd=""))
            session = SimpleNamespace(session_id=latest.RECOVERY_SESSION, active_conversation_id=chain.CONVERSATION,
                conversation_repo=repository, resolve_requested_workspace=lambda _: workspace,
                session_lifecycle=SimpleNamespace(workspace_root=workspace, current_workspace_root=lambda: workspace),
                start_agent_run=start_agent_run, send_payload=send_payload, emit_command_result=emit_command_result)
            assert await handle_agent_resume(session, {"type": "agent.resume", "conversation_id": chain.CONVERSATION})
            chain._write(root / "recovery-denied/completed.json", {"pid": os.getpid(), "boundary": boundary,
                "submitted": submitted, "payloads": payloads, "command_results": command_results,
                "request_count": len(requests), "errors": errors, "checkpoint_hashes_before": before,
                "checkpoint_hashes_after": legacy._checkpoint_hashes(runtime.state_root)})
    finally:
        parent.chmod(original_mode)
        runtime_module._DEFAULT_RUNTIME = None
        await runtime.aclose(release_lease=True)


def _run_worker(root, phase):
    command = [sys.executable, str(Path(__file__).resolve()), "--process", str(root), phase]
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "PYTHONPATH": str(Path(__file__).resolve().parents[3]), "PYTHONUNBUFFERED": "1",
        "MINICODE_STATE_ROOT": str(root / "isolated-app-state"), "LANG": "en_US.UTF-8"}
    result = subprocess.run(command, cwd=Path(__file__).resolve().parents[3], env=env,
        capture_output=True, text=True, timeout=40)
    (root / f"{phase}.stdout").write_text(result.stdout)
    (root / f"{phase}.stderr").write_text(result.stderr)
    chain._write(root / f"{phase}.command.json", {"command": command, "returncode": result.returncode})
    assert result.returncode == 0, result.stdout + result.stderr


@POSIX_BOUNDARY
@pytest.mark.parametrize("boundary", ["mkdir", "lock"])
def test_independent_process_early_failure_retries_latest_tool_progress_and_first_http(tmp_path, boundary):
    chain._run_process(tmp_path, "producer")
    _run_worker(tmp_path, f"failure-{boundary}")
    latest._run_recovery_worker(tmp_path)
    produced = json.loads((tmp_path / "producer/completed.json").read_text())
    failed = json.loads((tmp_path / "failure-middle/completed.json").read_text())
    recovered = json.loads((tmp_path / "recovery-ws/completed.json").read_text())
    started = json.loads((tmp_path / "recovery-ws/at-run-start.json").read_text())
    published = json.loads((tmp_path / "recovery-ws/published-before-admission.json").read_text())
    captured = failed["committed_terminal_intents"][0]["payload"]["pending_checkpoint"]
    denied_path = json.loads((tmp_path / "failure-middle/permission-boundary.json").read_text())["expected_error_path"]
    failure_stderr = (tmp_path / f"failure-{boundary}.stderr").read_text()
    assert "[Errno 13] Permission denied" in failure_stderr and denied_path in failure_stderr
    assert len({produced["pid"], failed["pid"], recovered["pid"]}) == 3
    assert failed["run"]["status"] == "cancelled"
    assert failed["metadata"]["checkpoint_status"] == "save_failed"
    assert failed["metadata"]["checkpoint_error"] == "PermissionError"
    assert failed["checkpoint_hashes_before"] == failed["checkpoint_hashes_after"]
    assert started["snapshot"]["history"] == captured["context_snapshot"]["history"]
    assert started["tool_calls"] == captured["tool_calls"] and started["iterations"] == captured["iterations"]
    for key in set(captured) - {"timestamp", "sequence", "checksum"}:
        assert published[key] == captured[key], key
    assert recovered["request_count"] == 1 and recovered["errors"] == []
    assert recovered["payloads"][-1]["checkpoint_run_id"] == failed["run"]["run_id"]
    assert recovered["payloads"][-1]["resumed"] is True and recovered["latest_run"]["status"] == "completed"
    wire = json.dumps(json.loads((tmp_path / "recovery-ws/wire/request-0.body").read_text()), ensure_ascii=False)
    assert legacy.TOOL_FILE_TEXT in wire and wire.count(chain.USER_INPUT) == 1
    assert latest.DRAFT not in wire and recovered["draft_canary_preserved"]


@POSIX_BOUNDARY
@pytest.mark.parametrize("boundary", ["mkdir", "lock"])
def test_still_denied_early_boundary_emits_error_without_admission_or_http(tmp_path, boundary):
    chain._run_process(tmp_path, "producer")
    _run_worker(tmp_path, f"failure-{boundary}")
    _run_worker(tmp_path, f"denied-{boundary}")
    failed = json.loads((tmp_path / "failure-middle/completed.json").read_text())
    denied = json.loads((tmp_path / "recovery-denied/completed.json").read_text())
    assert failed["committed_terminal_intents"][0]["payload"]["pending_checkpoint"]
    denied_path = json.loads((tmp_path / "failure-middle/permission-boundary.json").read_text())["expected_error_path"]
    failure_stderr = (tmp_path / f"failure-{boundary}.stderr").read_text()
    assert "[Errno 13] Permission denied" in failure_stderr and denied_path in failure_stderr
    assert denied["checkpoint_hashes_before"] == denied["checkpoint_hashes_after"] == failed["checkpoint_hashes_before"]
    assert denied["submitted"] == [] and denied["payloads"] == [] and denied["request_count"] == 0
    error, = denied["command_results"]
    assert error["command"] == "agent.resume" and error["level"] == "error"
    assert "Permission denied" in error["message"]


if __name__ == "__main__":
    assert sys.argv[1] == "--process"
    phase, boundary = sys.argv[3].split("-", 1)
    asyncio.run((_failed_process if phase == "failure" else _denied_process)(Path(sys.argv[2]), boundary))
