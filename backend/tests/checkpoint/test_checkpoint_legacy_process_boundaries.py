"""Causal OPEN boundaries for receiptless history and failed checkpoint writes.

These cases document current production consumers; they do not infer delivery
from repeated text or turn an older checkpoint into the newest run's state.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from copy import deepcopy
from dataclasses import asdict
import errno
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

import pytest

from backend.agent.checkpoint import get_checkpoint_dir, load_latest_run_checkpoint, save_run_checkpoint
from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import execution_journal_owner
from backend.agent.loop_session import AgentLoopSessionContext
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, LLMSettings, PermissionSettings, TokenBudget
from backend.llm.openai_adapter import OpenAIAdapter
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.services.checkpoint_service import prepare_run_checkpoint_resume
from backend.tests.harness import test_queryengine_process_mail_recovery as chain
from backend.tools.registry import ToolRegistry
from backend.tools.read_file import ReadFileTool

AFTER_PROVIDER_TEXT = "MIDDLE_ORDINARY_PROVIDER_PROGRESS_Original streamed answer."
TOOL_FILE_TEXT = "TOOL_PROGRESS_FROM_REAL_READ_Original file bytes."
TOOL_CALL_ID = "read-real-progress"
FAILURE_SESSION = "write-failure-session"


def _runtime(root):
    return AgentRuntime(metrics_file=root / "runtime/metrics.jsonl",
        swarm_store_dir=root / "runtime/swarm", enable_lease_heartbeat=False)


def _checkpoint_hashes(root):
    return {str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted((root / "checkpoints").glob("*/*.json"))}


def _make_receiptless_fixture(root):
    """Serialize the pre-receipt shape without changing canonical history.

    Keep the original producer file as evidence. Only the derived, newer
    checkpoint lacks the identity receipt; checksums/revisions use the real
    checkpoint writer rather than accepting hand-edited invalid bytes.
    """
    produced = json.loads((root / "producer/completed.json").read_text())
    state_root = Path(produced["state_root"])
    checkpoint = load_latest_run_checkpoint("producer-session", state_root,
        conversation_id=chain.CONVERSATION)
    assert checkpoint is not None
    original = deepcopy(checkpoint.context_snapshot)
    snapshot = deepcopy(original)
    receipt = snapshot.pop("parent_notification_deliveries")
    values = {key: value for key, value in asdict(checkpoint).items() if key in {
        "session_id", "user_message", "iterations", "reply", "tool_calls",
        "active_skills", "disabled_tools", "loaded_deferred_tools", "stopped_reason",
        "last_mutation_index", "run_id", "conversation_id", "resume_payload",
    }}
    before = _checkpoint_hashes(state_root)
    path = save_run_checkpoint(base_dir=state_root, messages=snapshot["history"],
        context_snapshot=snapshot, **values)
    legacy = load_latest_run_checkpoint("producer-session", state_root,
        conversation_id=chain.CONVERSATION)
    assert legacy.context_snapshot["history"] == original["history"]
    assert legacy.context_snapshot["sampled_through_timestamp_ms"] == original["sampled_through_timestamp_ms"]
    assert "parent_notification_deliveries" not in legacy.context_snapshot
    assert all(_checkpoint_hashes(state_root)[name] == digest for name, digest in before.items())
    chain._write(root / "receiptless-fixture.json", {
        "conversion": "Only remove delivery receipts; publish through save_run_checkpoint.",
        "source_run_id": checkpoint.run_id, "derived_path": str(path),
        "removed_receipt": receipt, "original_file_hashes": before,
        "file_hashes_after": _checkpoint_hashes(state_root),
        "original_context_revision": checkpoint.context_revision,
        "derived_context_revision": legacy.context_revision,
    })
    chain._write(root / "receiptless-checkpoint.json", asdict(legacy))


def _run_worker(root, phase):
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "PYTHONPATH": str(Path(__file__).resolve().parents[3]), "PYTHONUNBUFFERED": "1",
        "MINICODE_STATE_ROOT": str(root / "isolated-app-state"), "LANG": "en_US.UTF-8"}
    command = [sys.executable, str(Path(__file__).resolve()), "--process", str(root), phase]
    result = subprocess.run(command, cwd=Path(__file__).resolve().parents[3], env=env,
        capture_output=True, text=True, timeout=35)
    (root / f"{phase}.stdout").write_text(result.stdout)
    (root / f"{phase}.stderr").write_text(result.stderr)
    chain._write(root / f"{phase}.command.json", {"command": command, "returncode": result.returncode})
    assert result.returncode == 0, result.stdout + result.stderr


def _probe_resume(root, runtime, identity):
    latest = runtime.latest_main_run(chain.CONVERSATION)
    selected = prepare_run_checkpoint_resume(session_id="third-process-session",
        requested_conversation_id=chain.CONVERSATION, runtime=runtime)
    preserved = load_latest_run_checkpoint("producer-session", runtime.state_root,
        conversation_id=chain.CONVERSATION)
    current = load_latest_run_checkpoint(latest.session_id, runtime.state_root,
        conversation_id=chain.CONVERSATION)
    middle = json.loads((root / "failure-middle/completed.json").read_text())
    journal = runtime.execution_journal(middle["journal"]["agent_id"])
    journal_events = journal.read_events()
    intents = [event for event in journal_events
        if event.event_id == latest.terminal_intent_event_id]
    chain._write(root / "probe/completed.json", {**identity, "latest_run": asdict(latest),
        "selected": asdict(selected) if selected else None,
        "preserved_checkpoint": asdict(preserved) if preserved else None,
        "latest_owner_checkpoint": asdict(current) if current else None,
        "checkpoint_hashes": _checkpoint_hashes(runtime.state_root),
        "committed_terminal_intents": [asdict(event) for event in intents],
        "assistant_progress": [asdict(event) for event in journal_events
            if event.event_type == "progress" and event.payload.get("kind") == "assistant_message"],
        "notifications": runtime.list_parent_notifications(conversation_id=chain.CONVERSATION)})


@asynccontextmanager
async def _read_tool_receiver(root, *, request_observer):
    """The real OpenAIAdapter reads one wire tool call; the real registry runs it."""
    root.mkdir(parents=True)
    requests, errors, writers = [], [], set()

    async def receive(reader, writer):
        writers.add(writer)
        try:
            headers = await reader.readuntil(b"\r\n\r\n")
            length = next(int(line.split(b":", 1)[1]) for line in headers.split(b"\r\n")
                if line.lower().startswith(b"content-length:"))
            raw = await reader.readexactly(length)
            index = len(requests)
            (root / f"request-{index}.headers").write_bytes(headers)
            (root / f"request-{index}.body").write_bytes(raw)
            request = json.loads(raw)
            requests.append(request)
            assert headers.startswith(b"POST /v1/chat/completions ")
            await request_observer(index, request)
            call = {"index": 0, "id": TOOL_CALL_ID, "type": "function", "function": {
                "name": "read_file", "arguments": json.dumps({"file_path": "progress.txt"})}}
            chunks = [
                {"id": "tool-progress", "object": "chat.completion.chunk", "model": "local-fixture",
                    "choices": [{"index": 0, "delta": {"role": "assistant", "tool_calls": [call]}, "finish_reason": None}]},
                {"id": "tool-progress", "object": "chat.completion.chunk", "model": "local-fixture",
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                    "usage": {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120}},
            ]
            payload = ("".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks)
                + "data: [DONE]\n\n").encode()
            (root / f"response-{index}.body").write_bytes(payload)
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: "
                + str(len(payload)).encode() + b"\r\n\r\n" + payload)
            await writer.drain()
        except Exception as exc:
            errors.append(repr(exc))
        finally:
            writer.close()
            await writer.wait_closed()
            writers.discard(writer)

    server = await asyncio.start_server(receive, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    adapter = OpenAIAdapter(LLMSettings(provider="custom", api_key="local-fixture", model="local-fixture",
        base_url=f"http://127.0.0.1:{port}/v1", wire_api="chat", native_compaction=False, max_tokens=4096))
    try:
        yield adapter, requests, errors
    finally:
        await adapter.aclose()
        server.close()
        await server.wait_closed()
        for writer in list(writers):
            writer.close()
            await writer.wait_closed()


async def _query_write_failure(root, runtime, identity, *, stop_point):
    workspace = root / "workspace"
    query_task = asyncio.current_task()
    budget = TokenBudget(total=100_000, response_reserve=4096)
    resume = prepare_run_checkpoint_resume(session_id=FAILURE_SESSION,
        requested_conversation_id=chain.CONVERSATION, runtime=runtime)
    assert resume is not None
    original_hashes = _checkpoint_hashes(runtime.state_root)
    denied_dir = get_checkpoint_dir(FAILURE_SESSION, runtime.state_root)
    original_mode = stat.S_IMODE(denied_dir.stat().st_mode)
    denied_dir.chmod(0o500)
    session = None
    metadata = {}
    owner_context = None
    try:
        # A real OS denial exercises atomic_write_text and checkpoint locks;
        # no production function or QueryEngine runner is replaced.
        try:
            descriptor = os.open(denied_dir / "permission-probe", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except OSError as exc:
            assert exc.errno in {errno.EACCES, errno.EPERM}
            chain._write(root / "failure-middle/write-denial.json", {
                "path": str(denied_dir), "mode": oct(stat.S_IMODE(denied_dir.stat().st_mode)),
                "errno": exc.errno, "error_type": type(exc).__name__, "euid": os.geteuid()})
        else:
            os.close(descriptor)
            (denied_dir / "permission-probe").unlink()
            raise RuntimeError("This host did not enforce the isolated checkpoint directory's write denial")

        async def observe_request(index, request):
            nonlocal cancellation_recorded
            chain._write(root / "failure-middle" / f"request-{index}-before-response.json", {
                **identity, "metadata": chain._metadata_receipt(metadata),
                "wire_metadata": request.get("metadata", {}), "snapshot": builder.export_snapshot(),
                "prompt_context": chain._delivery_receipt(state),
                "notifications": runtime.list_parent_notifications(conversation_id=chain.CONVERSATION)})
            if stop_point == "second_request" and index == 1:
                cancellation_recorded = True
                chain._write(root / "failure-middle/cancellation-boundary.json", {
                    "event_type": "ordinary-http-request-1-before-response",
                    "metadata": chain._metadata_receipt(metadata), "snapshot": builder.export_snapshot(),
                    "reply": state.reply, "prompt_context": chain._delivery_receipt(state),
                    "notifications": runtime.list_parent_notifications(conversation_id=chain.CONVERSATION)})
                query_task.cancel()

        def observe_setup(**facts):
            nonlocal metadata, owner_context
            metadata, owner_context = facts["metadata"], facts["run_context"]
            return None

        receiver = (_read_tool_receiver(root / "failure-middle/wire", request_observer=observe_request)
            if stop_point in {"tool_result", "second_request"} else chain.chat_receiver(root / "failure-middle/wire",
                response_text=AFTER_PROVIDER_TEXT, request_observer=observe_request))
        async with receiver as (adapter, requests, errors):
            builder = ContextBuilder(llm=adapter, token_budget=budget,
                base_instructions="Process recovery fixture.")
            state = AgentState(user_message=resume.user_message, conversation_id=chain.CONVERSATION)
            artifacts = ArtifactStore(storage_dir=root / "artifacts")
            registry = ToolRegistry()
            if stop_point in {"tool_result", "second_request"}:
                (workspace / "progress.txt").write_text(TOOL_FILE_TEXT)
                registry.register(ReadFileTool(artifacts))
            session = AgentSession(llm=adapter, tool_registry=registry,
                artifact_store=artifacts,
                permission_checker=PermissionChecker(PermissionSettings(), workspace),
                agent_settings=AgentSettings(max_iterations=3), token_budget=budget, context_builder=builder,
                user_shell={"name": "zsh", "path": "/bin/zsh"})
            submission = QuerySubmission(user_message=resume.user_message, session=session, state=state,
                lifecycle_observer_factory=observe_setup,
                runtime=AgentLoopSessionContext(workspace_root=workspace, session_id=resume.session_id,
                    run_context=RunContext(agent_runtime=runtime, multi_agent_version="v2",
                        execution_journal=runtime.execution_journal(execution_journal_owner(
                            "conversation", "isolated-process-fixture", chain.CONVERSATION)),
                        user_shell={"name": "zsh", "path": "/bin/zsh"}),
                    permission_context=PermissionContext(mode="bypass"), metadata={
                        "conversation_id": chain.CONVERSATION, "resume_from_checkpoint": True,
                        "resume_checkpoint_run_id": resume.run_id,
                        "resume_checkpoint_session_id": resume.checkpoint_session_id}))
            cancellation_recorded = False
            try:
                async for event in QueryEngine().submit(submission):
                    with (root / "failure-middle/events.jsonl").open("a") as stream:
                        stream.write(json.dumps({"type": event.type, "data": event.data},
                            ensure_ascii=False, default=str) + "\n")
                    if not cancellation_recorded and event.type == stop_point:
                        cancellation_recorded = True
                        chain._write(root / "failure-middle/cancellation-boundary.json", {
                            "event_type": event.type, "metadata": chain._metadata_receipt(metadata),
                            "snapshot": builder.export_snapshot(), "reply": state.reply,
                            "prompt_context": chain._delivery_receipt(state),
                            "notifications": runtime.list_parent_notifications(conversation_id=chain.CONVERSATION)})
                        asyncio.current_task().cancel()
            except asyncio.CancelledError:
                assert cancellation_recorded
            assert cancellation_recorded
            latest = runtime.latest_main_run(chain.CONVERSATION)
            journal = owner_context.execution_journal
            assert journal is not None
            intents = [event for event in journal.read_events()
                if event.event_id == latest.terminal_intent_event_id]
            chain._write(root / "failure-middle/completed.json", {**identity,
                "resume_selection": asdict(resume), "run": asdict(latest),
                "metadata": chain._metadata_receipt(metadata), "snapshot": builder.export_snapshot(),
                "prompt_context": chain._delivery_receipt(state), "request_count": len(requests), "errors": errors,
                "checkpoint_hashes_before": original_hashes,
                "checkpoint_hashes_after": _checkpoint_hashes(runtime.state_root),
                "notifications": runtime.list_parent_notifications(conversation_id=chain.CONVERSATION),
                "committed_terminal_intents": [asdict(event) for event in intents],
                "journal": {"agent_id": journal.agent_id, "path": str(journal.path),
                    "base_dir": str(journal.path.parent.parent),
                    "sha256": hashlib.sha256(journal.path.read_bytes()).hexdigest()}})
            chain._store_receipts(root, runtime, "failure-middle")
    finally:
        denied_dir.chmod(original_mode)
        if session is not None:
            await session.aclose()


async def _process(root, phase):
    runtime = _runtime(root)
    identity = {"pid": os.getpid(), "ppid": os.getppid(), "phase": phase,
        "runtime_instance_id": runtime._runtime_instance_id, "runtime_owner_token": runtime._runtime_owner_token,
        "process_start_identity": runtime._runtime_process_start_identity,
        "executable": sys.executable, "cwd": str(Path.cwd()), "state_root": str(runtime.state_root)}
    try:
        if phase == "probe":
            _probe_resume(root, runtime, identity)
        else:
            chain._write(root / "failure-middle/process-start.json", identity)
            stop_point = {"failure-before-inference": "agent.run.started",
                "failure-after-provider-output": "agent_message.delta", "failure-after-tool-result": "tool_result",
                "failure-second-request": "second_request"}[phase]
            await _query_write_failure(root, runtime, identity, stop_point=stop_point)
    finally:
        await runtime.aclose(release_lease=True)


@pytest.mark.parametrize("new_independent_id", [False, True])
def test_receiptless_restart_keeps_identity_unknown_and_exposes_duplicate_wire(tmp_path, new_independent_id):
    chain._run_process(tmp_path, "producer")
    produced = json.loads((tmp_path / "producer/completed.json").read_text())
    _make_receiptless_fixture(tmp_path)
    phase = "recovery-new-id" if new_independent_id else "recovery"
    chain._run_process(tmp_path, phase)
    recovered = json.loads((tmp_path / phase / "completed.json").read_text())
    started = json.loads((tmp_path / phase / "at-run-start.json").read_text())
    boundary = json.loads((tmp_path / phase / "request-0-before-response.json").read_text())
    wire = json.dumps(json.loads((tmp_path / phase / "wire/request-0.body").read_text()), ensure_ascii=False)
    pending, = [item for item in produced["notifications"] if item["status"] == "delivered"]
    original_snapshot = json.loads((tmp_path / "receiptless-checkpoint.json").read_text())["context_snapshot"]
    assert produced["pid"] != recovered["pid"] and produced["runtime_owner_token"] != recovered["runtime_owner_token"]
    assert started["snapshot"]["history"] == original_snapshot["history"]
    assert started["prompt_context"] == {}
    assert boundary["snapshot"]["sampled_through_timestamp_ms"] == original_snapshot["sampled_through_timestamp_ms"]
    expected_ids = {pending["notification_id"]}
    if new_independent_id:
        new = json.loads((tmp_path / phase / "new-independent-notification.json").read_text())
        assert new["notification_id"] != pending["notification_id"] and new["payload"] == pending["payload"]
        expected_ids.add(new["notification_id"])
    assert set(boundary["prompt_context"]["delivered_parent_notification_ids"]) == expected_ids
    assert wire.count(chain.PENDING_BODY) == 1 + len(expected_ids)
    assert chain.SAMPLED_BODY not in wire and wire.count(chain.USER_INPUT) == 1
    assert all(item["status"] == "delivered" and item["acked_at_ms"] is None
        for item in boundary["notifications"] if item["notification_id"] in expected_ids)
    assert all(item["status"] == "acked" for item in recovered["notifications"] if item["notification_id"] in expected_ids)
    reinjected, = [item for item in boundary["notifications"] if item["notification_id"] == pending["notification_id"]]
    assert reinjected["attempts"] == 2
    assert recovered["request_count"] == 1 and recovered["errors"] == []


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0, reason="Requires an unprivileged POSIX write-permission boundary")
@pytest.mark.parametrize("stop_point", ["before_inference", "provider_output", "tool_result", "second_request"])
def test_real_eacces_preserves_old_checkpoint_but_latest_owner_blocks_cold_resume(tmp_path, stop_point):
    chain._run_process(tmp_path, "producer")
    produced = json.loads((tmp_path / "producer/completed.json").read_text())
    phase = {"before_inference": "failure-before-inference", "provider_output": "failure-after-provider-output",
        "tool_result": "failure-after-tool-result", "second_request": "failure-second-request"}[stop_point]
    _run_worker(tmp_path, phase)
    middle = json.loads((tmp_path / "failure-middle/completed.json").read_text())
    events = [json.loads(line) for line in (tmp_path / "failure-middle/events.jsonl").read_text().splitlines()]
    error, = [event for event in events if event["type"] == "error"
        and event["data"].get("error_code") == "checkpoint.save_failed"]
    assert error["data"]["recoverable"] is False
    assert middle["metadata"]["checkpoint_status"] == "save_failed"
    assert middle["metadata"]["checkpoint_error"] == "PermissionError"
    assert middle["run"]["status"] == "cancelled" and middle["run"]["session_id"] == FAILURE_SESSION
    expected_requests = 2 if stop_point == "second_request" else int(stop_point != "before_inference")
    assert middle["request_count"] == expected_requests and middle["errors"] == []
    assert middle["checkpoint_hashes_before"] == middle["checkpoint_hashes_after"]
    _run_worker(tmp_path, "probe")
    probe = json.loads((tmp_path / "probe/completed.json").read_text())
    assert len({produced["pid"], middle["pid"], probe["pid"]}) == 3
    assert probe["latest_run"]["run_id"] == middle["run"]["run_id"] != produced["run"]["run_id"]
    assert probe["selected"] is None and probe["latest_owner_checkpoint"] is None
    assert probe["preserved_checkpoint"]["run_id"] == produced["run"]["run_id"]
    assert probe["checkpoint_hashes"] == middle["checkpoint_hashes_before"]
    intent, = probe["committed_terminal_intents"]
    assert intent["event_id"] == probe["latest_run"]["terminal_intent_event_id"]
    assert intent["payload"]["checkpoint"]["status"] == "save_failed"
    assert intent["payload"]["run_id"] == middle["run"]["run_id"]
    if stop_point == "provider_output":
        progress, = [event for event in probe["assistant_progress"]
            if event["payload"].get("status") == "cancelled"]
        assert progress["payload"]["content"] == AFTER_PROVIDER_TEXT
        assert progress["payload"]["transcript_only"] is True
        assert AFTER_PROVIDER_TEXT not in json.dumps(probe["preserved_checkpoint"], ensure_ascii=False)
        pending, = [item for item in produced["notifications"] if item["status"] == "delivered"]
        final, = [item for item in probe["notifications"] if item["notification_id"] == pending["notification_id"]]
        assert final["status"] == "delivered" and final["acked_at_ms"] is None
    elif stop_point in {"tool_result", "second_request"}:
        result, = [event for event in events if event["type"] == "tool_result"]
        assert result["data"]["id"] == TOOL_CALL_ID and not result["data"]["is_error"]
        assert TOOL_FILE_TEXT in result["data"]["summary"]
        assert TOOL_FILE_TEXT in json.dumps(intent["payload"]["context_snapshot"], ensure_ascii=False)
        assert TOOL_FILE_TEXT not in json.dumps(probe["preserved_checkpoint"], ensure_ascii=False)
        pending, = [item for item in produced["notifications"] if item["status"] == "delivered"]
        final, = [item for item in probe["notifications"] if item["notification_id"] == pending["notification_id"]]
        if stop_point == "second_request":
            assert middle["snapshot"]["sampled_through_timestamp_ms"] > produced["snapshot"]["sampled_through_timestamp_ms"]
            assert final["status"] == "acked" and final["acked_at_ms"] is not None
        else:
            assert final["status"] == "delivered" and final["acked_at_ms"] is None
    else:
        assert middle["snapshot"]["history"] == produced["snapshot"]["history"]
        assert middle["snapshot"]["sampled_through_timestamp_ms"] == produced["snapshot"]["sampled_through_timestamp_ms"]


if __name__ == "__main__":
    assert sys.argv[1] == "--process"
    asyncio.run(_process(Path(sys.argv[2]), sys.argv[3]))
