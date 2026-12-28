"""Exact terminal-intent retry, including real independent-process EACCES.

The WS transport/admission fixture delegates to the production resume handler,
prepare service and QueryEngine. Its local HTTP peer records the real adapter
request; it is not native desktop interaction or a pixel-parity assertion.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
from dataclasses import asdict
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
    MAX_CHECKPOINT_BYTES, _compute_checksum, context_snapshot_revision, get_checkpoint_dir,
    load_latest_run_checkpoint, save_run_checkpoint,
)
from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import execution_journal_owner
from backend.agent.loop_session import AgentLoopSessionContext
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState, ToolCallRecord
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, PermissionSettings, TokenBudget
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.services.checkpoint_service import CheckpointServiceError, prepare_run_checkpoint_resume
from backend.tests.checkpoint import test_checkpoint_legacy_process_boundaries as legacy
from backend.tests.harness import test_queryengine_process_mail_recovery as chain
from backend.tools.registry import ToolRegistry
from backend.ws.handlers.misc import handle_agent_resume

STORE_ID = "isolated-process-fixture"
RECOVERY_SESSION = "ws-latest-progress-recovery"
DRAFT = "UNSUBMITTED_COMPOSER_DRAFT: do not replace the original run input."


def _fixture_boundary(root, variant="valid", *, earlier_same_run=False, large_context=False):
    """Use original writer bytes for rejection fixtures, then withhold publication."""
    runtime = legacy._runtime(root)
    builder = ContextBuilder()
    builder.append_user(chain.USER_INPUT)
    if large_context:
        builder.append_assistant("CANONICAL_LARGE_CONTEXT " + "原始上下文\r\n" * 150_000 + " EXACT_SUFFIX")
    snapshot = builder.export_snapshot()
    save_run_checkpoint(base_dir=runtime.state_root, session_id="previous-session",
        run_id="previous-run", conversation_id=chain.CONVERSATION,
        user_message=chain.USER_INPUT, iterations=0, reply="", messages=[],
        context_snapshot=snapshot, tool_calls=[], active_skills=[],
        disabled_tools=set(), stopped_reason="interrupted", last_mutation_index=0)
    source = runtime.start_run(conversation_id=chain.CONVERSATION,
        session_id=legacy.FAILURE_SESSION, role="main", budget=TokenBudget())
    pending = {}
    path = save_run_checkpoint(base_dir=runtime.state_root, pending=pending,
        session_id=source.session_id, run_id=source.run_id, conversation_id=chain.CONVERSATION,
        user_message=chain.USER_INPUT, iterations=4, reply="captured reply " * 5000,
        messages=snapshot["history"], context_snapshot=snapshot,
        tool_calls=[ToolCallRecord(tool_name="read_file", tool_output="exact original tool result",
            tool_call_id=legacy.TOOL_CALL_ID)], active_skills=["read-skill"],
        disabled_tools={"disabled-tool"}, loaded_deferred_tools={"deferred-tool"},
        stopped_reason="interrupted", last_mutation_index=3,
        resume_payload={"run_id": source.run_id, "conversation_id": chain.CONVERSATION, "role": "main"})
    original = deepcopy(pending)
    path.unlink()
    if earlier_same_run:
        save_run_checkpoint(base_dir=runtime.state_root, session_id=source.session_id,
            run_id=source.run_id, conversation_id=chain.CONVERSATION,
            user_message=chain.USER_INPUT, iterations=1, reply="old progress",
            messages=snapshot["history"], context_snapshot=snapshot, tool_calls=[],
            active_skills=[], disabled_tools=set(), stopped_reason="interrupted",
            last_mutation_index=0)
    journal = runtime.execution_journal(execution_journal_owner("conversation", STORE_ID, chain.CONVERSATION))
    payload = {"run_id": source.run_id, "conversation_id": chain.CONVERSATION,
        "session_id": source.session_id, "status": "cancelled", "reason": "interrupted",
        "checkpoint": {"status": "save_failed", "error_type": "PermissionError"},
        "context_snapshot": deepcopy(pending["context_snapshot"]), "pending_checkpoint": pending}
    if variant.startswith("foreign-candidate-"):
        field = variant.removeprefix("foreign-candidate-")
        pending[field] = "foreign-owner"
    elif variant == "foreign-provenance":
        pending["resume_payload"]["run_id"] = "foreign-run"
    elif variant == "bad-checksum":
        pending["checksum"] = "0" * 64
    elif variant == "bad-revision":
        pending["context_revision"] = "0" * 64
    elif variant == "bad-nested-revision":
        pending["context_snapshot"]["context_revision"] = "0" * 64
    elif variant == "legacy-schema":
        pending["schema_version"] = 9
    elif variant == "unsupported-schema":
        pending["schema_version"] = 999
    elif variant == "unsupported-context-schema":
        pending["context_snapshot"]["context_schema_version"] = 999
        pending["context_revision"] = context_snapshot_revision(pending["context_snapshot"])
        pending["context_snapshot"]["context_revision"] = pending["context_revision"]
        payload["context_snapshot"] = deepcopy(pending["context_snapshot"])
    elif variant in {"bool-context-schema", "string-context-schema"}:
        pending["context_snapshot"]["context_schema_version"] = True if variant == "bool-context-schema" else "4"
        pending["context_revision"] = context_snapshot_revision(pending["context_snapshot"])
        pending["context_snapshot"]["context_revision"] = pending["context_revision"]
        payload["context_snapshot"] = deepcopy(pending["context_snapshot"])
    elif variant == "zero-sequence":
        pending["sequence"] = 0
    elif variant == "unknown-field":
        pending["unrecognized_state"] = "do not accept"
    elif variant == "foreign-intent-run":
        payload["run_id"] = "foreign-run"
    elif variant == "foreign-intent-conversation":
        payload["conversation_id"] = "foreign-conversation"
    elif variant == "foreign-intent-session":
        payload["session_id"] = "foreign-session"
    elif variant == "terminal-status-mismatch":
        payload["status"] = "failed"
    elif variant == "terminal-reason-mismatch":
        payload["reason"] = "api_error"
    elif variant == "not-failed-checkpoint":
        payload["checkpoint"]["status"] = "saved"
    elif variant == "different-terminal-context":
        payload["context_snapshot"]["history"].append({"role": "user", "content": "new uncaptured input"})
    elif variant in {"old-journal", "uncommitted-intent"}:
        payload.pop("pending_checkpoint")
    if variant != "bad-checksum":
        pending["checksum"] = _compute_checksum(pending)
    event = journal.append_lifecycle("terminal_intent", payload)
    if variant == "uncommitted-intent":
        journal.append_lifecycle("terminal_intent", {**payload, "pending_checkpoint": original})
    if variant != "running-source":
        runtime.commit_terminal(source.run_id, "cancelled", terminal_reason="interrupted",
            terminal_intent_event_id=("missing-intent" if variant == "missing-intent" else event.event_id))
    if variant == "corrupt-journal":
        with journal.path.open("a") as stream:
            stream.write("{broken-record}\n")
    hashes = legacy._checkpoint_hashes(runtime.state_root)
    if variant == "no-journal":
        journal = None
    elif variant == "wrong-journal":
        journal = runtime.execution_journal(execution_journal_owner("conversation", "foreign-store", chain.CONVERSATION))
    return runtime, journal, original, hashes


def _prepare(runtime, journal):
    return prepare_run_checkpoint_resume(session_id=RECOVERY_SESSION,
        requested_conversation_id=chain.CONVERSATION, runtime=runtime, execution_journal=journal)


@pytest.mark.parametrize(("earlier_same_run", "large_context"), [(False, False), (True, False), (False, True)])
def test_retry_uses_original_captured_envelope_without_bounding_twice(tmp_path, earlier_same_run, large_context):
    runtime, journal, captured, hashes = _fixture_boundary(tmp_path,
        earlier_same_run=earlier_same_run, large_context=large_context)
    try:
        result = _prepare(runtime, journal)
        restored = load_latest_run_checkpoint(legacy.FAILURE_SESSION, runtime.state_root,
            conversation_id=chain.CONVERSATION)
        assert result.run_id == captured["run_id"] and result.checkpoint_session_id == captured["session_id"]
        raw = max(get_checkpoint_dir(legacy.FAILURE_SESSION, runtime.state_root).glob("*.json"),
            key=lambda item: json.loads(item.read_text())["sequence"])
        published = json.loads(raw.read_text())
        for key in set(captured) - {"timestamp", "sequence", "checksum"}:
            assert published[key] == captured[key], key
        assert restored.tool_calls == captured["tool_calls"] and restored.iterations == 4
        assert restored.last_mutation_index == 3
        if large_context:
            assert len(json.dumps(captured["context_snapshot"], ensure_ascii=False).encode()) > MAX_CHECKPOINT_BYTES
            assert restored.context_snapshot["history"][-1]["content"].endswith(" EXACT_SUFFIX")
        assert all(legacy._checkpoint_hashes(runtime.state_root)[name] == digest for name, digest in hashes.items())
        after_first_retry = legacy._checkpoint_hashes(runtime.state_root)
        assert _prepare(runtime, journal).run_id == result.run_id
        assert legacy._checkpoint_hashes(runtime.state_root) == after_first_retry
    finally:
        asyncio.run(runtime.aclose(release_lease=True))


@pytest.mark.parametrize("variant", ["no-journal", "wrong-journal", "missing-intent", "old-journal",
    "uncommitted-intent", "running-source"])
def test_absent_authority_never_falls_back_or_selects_a_later_intent(tmp_path, variant):
    runtime, journal, _, hashes = _fixture_boundary(tmp_path, variant)
    try:
        assert _prepare(runtime, journal) is None
        assert legacy._checkpoint_hashes(runtime.state_root) == hashes
    finally:
        asyncio.run(runtime.aclose(release_lease=True))


@pytest.mark.parametrize("variant", ["foreign-candidate-run_id", "foreign-candidate-conversation_id",
    "foreign-candidate-session_id", "foreign-provenance", "foreign-intent-run",
    "foreign-intent-conversation", "foreign-intent-session", "terminal-status-mismatch",
    "terminal-reason-mismatch", "not-failed-checkpoint", "bad-checksum", "bad-revision",
    "bad-nested-revision", "legacy-schema", "unsupported-schema", "unsupported-context-schema",
    "bool-context-schema", "string-context-schema",
    "zero-sequence", "unknown-field", "different-terminal-context", "corrupt-journal"])
def test_invalid_checkpoint_or_committed_binding_is_rejected_without_publication(tmp_path, variant):
    runtime, journal, _, hashes = _fixture_boundary(tmp_path, variant)
    try:
        with pytest.raises(CheckpointServiceError, match="Cannot resume"):
            _prepare(runtime, journal)
        assert legacy._checkpoint_hashes(runtime.state_root) == hashes
    finally:
        asyncio.run(runtime.aclose(release_lease=True))


async def _recover_process(root, *, still_denied=False):
    import backend.agent.runtime as runtime_module

    runtime = legacy._runtime(root)
    runtime_module._DEFAULT_RUNTIME = runtime
    phase = "recovery-denied" if still_denied else "recovery-ws"
    identity = {"pid": os.getpid(), "phase": phase, "runtime_instance_id": runtime._runtime_instance_id,
        "runtime_owner_token": runtime._runtime_owner_token,
        "process_start_identity": runtime._runtime_process_start_identity, "state_root": str(runtime.state_root)}
    workspace = root / "workspace"
    draft_path = workspace / "isolated-unsent-draft-canary.txt"
    draft_path.write_text(DRAFT)
    draft_before = draft_path.read_bytes()
    before_hashes = legacy._checkpoint_hashes(runtime.state_root)
    source = runtime.latest_main_run(chain.CONVERSATION)
    journal = runtime.execution_journal(execution_journal_owner("conversation", STORE_ID, chain.CONVERSATION))
    intent = journal.get_event(source.terminal_intent_event_id)
    assert intent is not None and intent.payload.get("pending_checkpoint")
    chain._write(root / phase / "committed-terminal-intent.json", asdict(intent))
    submitted, payloads, command_results, tasks = [], [], [], []
    budget = TokenBudget(total=100_000, response_reserve=4096)
    denied_dir = get_checkpoint_dir(source.session_id, runtime.state_root)
    original_mode = stat.S_IMODE(denied_dir.stat().st_mode)
    if still_denied:
        denied_dir.chmod(0o500)
    agent_session = None
    metadata = {}
    try:
        async def observe_request(index, request):
            chain._write(root / phase / f"request-{index}-before-response.json", {**identity,
                "metadata": chain._metadata_receipt(metadata), "wire_metadata": request.get("metadata", {}),
                "snapshot": builder.export_snapshot(), "prompt_context": chain._delivery_receipt(state),
                "tool_calls": [asdict(record) for record in state.tool_calls],
                "iterations": state.iterations,
                "notifications": runtime.list_parent_notifications(conversation_id=chain.CONVERSATION)})

        async with chain.chat_receiver(root / phase / "wire", response_text="RECOVERED_AFTER_WRITE_PERMISSION_RETURNED",
                request_observer=observe_request) as (adapter, requests, errors):
            builder = ContextBuilder(llm=adapter, token_budget=budget, base_instructions="Process recovery fixture.")
            state = AgentState(user_message=chain.USER_INPUT, conversation_id=chain.CONVERSATION)
            agent_session = AgentSession(llm=adapter, tool_registry=ToolRegistry(),
                artifact_store=ArtifactStore(storage_dir=root / "artifacts"),
                permission_checker=PermissionChecker(PermissionSettings(), workspace),
                agent_settings=AgentSettings(max_iterations=3), token_budget=budget, context_builder=builder,
                user_shell={"name": "zsh", "path": "/bin/zsh"})

            def observe_setup(**facts):
                nonlocal metadata
                metadata = facts["metadata"]

            async def run_query(user_message, accepted_metadata):
                submission = QuerySubmission(user_message=user_message, session=agent_session, state=state,
                    lifecycle_observer_factory=observe_setup,
                    runtime=AgentLoopSessionContext(workspace_root=workspace, session_id=RECOVERY_SESSION,
                        run_context=RunContext(agent_runtime=runtime, multi_agent_version="v2", execution_journal=journal,
                            user_shell={"name": "zsh", "path": "/bin/zsh"}),
                        permission_context=PermissionContext(mode="bypass"), metadata=accepted_metadata))
                async for event in QueryEngine().submit(submission):
                    with (root / phase / "events.jsonl").open("a") as stream:
                        stream.write(json.dumps({"type": event.type, "data": event.data}, ensure_ascii=False, default=str) + "\n")
                    if event.type == "agent.run.started":
                        chain._write(root / phase / "at-run-start.json", {
                            "metadata": chain._metadata_receipt(metadata), "snapshot": builder.export_snapshot(),
                            "tool_calls": [asdict(record) for record in state.tool_calls], "iterations": state.iterations,
                            "prompt_context": chain._delivery_receipt(state),
                            "notifications": runtime.list_parent_notifications(conversation_id=chain.CONVERSATION)})

            async def start_agent_run(user_message, *, conversation_id, metadata):
                assert conversation_id == chain.CONVERSATION
                restored = load_latest_run_checkpoint(source.session_id, runtime.state_root, conversation_id=conversation_id)
                assert restored is not None and restored.run_id == source.run_id
                submitted.append({"user_message": user_message, "metadata": deepcopy(metadata)})
                chain._write(root / phase / "published-before-admission.json", asdict(restored))
                chain._write(root / phase / "checkpoint-hashes-before-admission.json", legacy._checkpoint_hashes(runtime.state_root))
                tasks.append(asyncio.create_task(run_query(user_message, metadata)))
                return "admitted-recovery-task"

            async def send_payload(payload, **_):
                payloads.append(deepcopy(payload))
                return True

            async def emit_command_result(command, message, **kwargs):
                command_results.append({"command": command, "message": message, **kwargs})

            repository = SimpleNamespace(store_instance_id=lambda: STORE_ID,
                get_conversation_summary=lambda _: SimpleNamespace(id=chain.CONVERSATION,
                    workspace_root=str(workspace), worktree_path="", execution_cwd=""))
            ws_session = SimpleNamespace(session_id=RECOVERY_SESSION, active_conversation_id=chain.CONVERSATION,
                conversation_repo=repository, resolve_requested_workspace=lambda _: workspace,
                session_lifecycle=SimpleNamespace(workspace_root=workspace, current_workspace_root=lambda: workspace),
                start_agent_run=start_agent_run, send_payload=send_payload, emit_command_result=emit_command_result,
                composer_draft=DRAFT)
            handled = await handle_agent_resume(ws_session, {"type": "agent.resume", "request_id": "resume-exact-intent",
                "conversation_id": chain.CONVERSATION, "journal_owner": "UNTRUSTED_CLIENT_OWNER_MUST_BE_IGNORED"})
            assert handled is True
            for task in tasks:
                await task
            chain._write(root / phase / "completed.json", {**identity, "source_run": asdict(source),
                "latest_run": asdict(runtime.latest_main_run(chain.CONVERSATION)), "payloads": payloads,
                "command_results": command_results, "submitted": submitted,
                "request_count": len(requests), "errors": errors, "snapshot": builder.export_snapshot(),
                "metadata": chain._metadata_receipt(metadata), "notifications": runtime.list_parent_notifications(conversation_id=chain.CONVERSATION),
                "checkpoint_hashes_before": before_hashes, "checkpoint_hashes_after": legacy._checkpoint_hashes(runtime.state_root),
                "draft_canary_preserved": draft_path.read_bytes() == draft_before and ws_session.composer_draft == DRAFT})
    finally:
        denied_dir.chmod(original_mode)
        if agent_session is not None:
            await agent_session.aclose()
        runtime_module._DEFAULT_RUNTIME = None
        await runtime.aclose(release_lease=True)


def _run_recovery_worker(root, *, still_denied=False):
    phase = "recovery-denied" if still_denied else "recovery-ws"
    command = [sys.executable, str(Path(__file__).resolve()), "--process", str(root), phase]
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "PYTHONPATH": str(Path(__file__).resolve().parents[3]),
        "PYTHONUNBUFFERED": "1", "MINICODE_STATE_ROOT": str(root / "isolated-app-state"), "LANG": "en_US.UTF-8"}
    result = subprocess.run(command, cwd=Path(__file__).resolve().parents[3], env=env,
        capture_output=True, text=True, timeout=40)
    (root / f"{phase}.stdout").write_text(result.stdout)
    (root / f"{phase}.stderr").write_text(result.stderr)
    chain._write(root / f"{phase}.command.json", {"command": command, "returncode": result.returncode})
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0, reason="Requires an unprivileged POSIX permission boundary")
@pytest.mark.parametrize("failure_phase", ["failure-before-inference", "failure-after-provider-output",
    "failure-after-tool-result", "failure-second-request"])
def test_real_eacces_retry_resumes_latest_progress_through_ws_and_first_http(tmp_path, failure_phase):
    chain._run_process(tmp_path, "producer")
    legacy._run_worker(tmp_path, failure_phase)
    _run_recovery_worker(tmp_path)
    produced = json.loads((tmp_path / "producer/completed.json").read_text())
    failed = json.loads((tmp_path / "failure-middle/completed.json").read_text())
    recovered = json.loads((tmp_path / "recovery-ws/completed.json").read_text())
    started = json.loads((tmp_path / "recovery-ws/at-run-start.json").read_text())
    boundary = json.loads((tmp_path / "recovery-ws/request-0-before-response.json").read_text())
    published = json.loads((tmp_path / "recovery-ws/published-before-admission.json").read_text())
    hashes = json.loads((tmp_path / "recovery-ws/checkpoint-hashes-before-admission.json").read_text())
    intent, = failed["committed_terminal_intents"]
    captured = intent["payload"]["pending_checkpoint"]
    assert len({produced["pid"], failed["pid"], recovered["pid"]}) == 3
    assert recovered["source_run"]["run_id"] == failed["run"]["run_id"] != produced["run"]["run_id"]
    assert recovered["payloads"][-1]["resumed"] is True and recovered["command_results"] == []
    assert recovered["payloads"][-1]["checkpoint_run_id"] == failed["run"]["run_id"]
    assert recovered["submitted"] == [{"user_message": captured["user_message"], "metadata": {
        "resume_from_checkpoint": True, "resume_checkpoint_run_id": failed["run"]["run_id"],
        "resume_checkpoint_session_id": legacy.FAILURE_SESSION, "conversation_id": chain.CONVERSATION}}]
    for key in ("tool_calls", "iterations", "reply", "active_skills", "disabled_tools",
            "loaded_deferred_tools", "last_mutation_index", "context_snapshot", "context_revision"):
        assert published[key] == captured[key], key
    assert started["snapshot"]["history"] == captured["context_snapshot"]["history"]
    assert started["tool_calls"] == captured["tool_calls"] and started["iterations"] == captured["iterations"]
    assert started["metadata"]["checkpoint_origin"]["run_id"] == failed["run"]["run_id"]
    assert all(hashes[name] == digest for name, digest in failed["checkpoint_hashes_before"].items())
    assert recovered["request_count"] == 1 and recovered["errors"] == [] and recovered["draft_canary_preserved"]
    wire = json.dumps(json.loads((tmp_path / "recovery-ws/wire/request-0.body").read_text()), ensure_ascii=False)
    assert DRAFT not in wire and legacy.AFTER_PROVIDER_TEXT not in wire
    assert wire.count(chain.USER_INPUT) == 1 and chain.SAMPLED_BODY not in wire
    assert boundary["wire_metadata"]["run_id"] == recovered["latest_run"]["run_id"] != failed["run"]["run_id"]
    sampled = captured["context_snapshot"].get("sampled_through_timestamp_ms", 0)
    assert boundary["snapshot"].get("sampled_through_timestamp_ms", 0) == sampled
    pending, = [item for item in produced["notifications"] if item["status"] == "delivered"]
    at_request, = [item for item in boundary["notifications"] if item["notification_id"] == pending["notification_id"]]
    if failure_phase == "failure-second-request":
        assert at_request["status"] == "acked" and at_request["acked_at_ms"] is not None
    else:
        assert at_request["status"] == "delivered" and at_request["acked_at_ms"] is None
    assert at_request["attempts"] == 1 and wire.count(chain.PENDING_BODY) == 1
    final, = [item for item in recovered["notifications"] if item["notification_id"] == pending["notification_id"]]
    assert final["status"] == "acked" and final["attempts"] == 1
    if failure_phase in {"failure-after-tool-result", "failure-second-request"}:
        assert legacy.TOOL_FILE_TEXT in wire
        assert any(record["tool_call_id"] == legacy.TOOL_CALL_ID for record in started["tool_calls"])
    assert recovered["latest_run"]["status"] == "completed"


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0, reason="Requires an unprivileged POSIX permission boundary")
def test_still_unwritable_ws_retry_preserves_checkpoint_bytes_and_never_admits(tmp_path):
    chain._run_process(tmp_path, "producer")
    legacy._run_worker(tmp_path, "failure-after-tool-result")
    _run_recovery_worker(tmp_path, still_denied=True)
    failed = json.loads((tmp_path / "failure-middle/completed.json").read_text())
    result = json.loads((tmp_path / "recovery-denied/completed.json").read_text())
    assert result["checkpoint_hashes_before"] == result["checkpoint_hashes_after"] == failed["checkpoint_hashes_before"]
    assert result["payloads"] == [] and result["submitted"] == [] and result["request_count"] == 0
    error, = result["command_results"]
    assert error["command"] == "agent.resume" and error["level"] == "error" and "retry failed" in error["message"]
    assert result["latest_run"]["run_id"] == failed["run"]["run_id"] and result["draft_canary_preserved"]


if __name__ == "__main__":
    assert sys.argv[1] == "--process"
    asyncio.run(_recover_process(Path(sys.argv[2]), still_denied=sys.argv[3] == "recovery-denied"))
