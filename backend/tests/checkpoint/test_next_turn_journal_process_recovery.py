"""Real WS ordinary next turns after a denied checkpoint and process exit.

The observers delegate to production entry points unchanged.  The only failure
injection is a real POSIX write denial followed by process exit after the actual
runtime terminal CAS, before the WS host can publish its terminal projection.
"""
from __future__ import annotations

import asyncio
from contextlib import aclosing, asynccontextmanager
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
import time
from unittest.mock import AsyncMock

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

import pytest

from backend.agent.checkpoint import get_checkpoint_dir, load_latest_run_checkpoint
from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import execution_journal_owner
from backend.agent.runtime import AgentRuntime, default_runtime
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, AppConfig, LLMSettings, TokenBudget, permission_settings_from_config
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.conversations.repository import ConversationRepository
from backend.llm.openai_adapter import OpenAIAdapter
from backend.permissions.checker import PermissionChecker
from backend.tests.protocol.test_user_input_presentation_chain import Socket
from backend.tools.read_file import ReadFileTool
from backend.tools.registry import ToolRegistry
from backend.ws.handler import WebSocketSession

CONVERSATION = "conv_owned_next_turn_20261211"
OLD_TOOL = "OLD_CHECKPOINT_TOOL_BYTES"
LATEST_TOOL = "LATEST_JOURNAL_TOOL_BYTES_真实读取进度"
PENDING_BODY = "OWNED_PENDING_CHILD_🧪 Keep the exact unsampled notification identity."
SAMPLED_BODY = "OWNED_ALREADY_SAMPLED_CHILD"
FINAL_ANSWER = "ORDINARY_NEXT_TURN_FINAL"
CRASH_EXIT = 86


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, default=str) + "\n")


def checkpoint_hashes(runtime):
    return {str(path.relative_to(runtime.state_root)): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted((runtime.state_root / "checkpoints").glob("*/*.json"))}


def metadata_receipt(metadata):
    return {key: value for key, value in metadata.items()
        if key in {"run_id", "turn_id", "session_id", "conversation_id", "conversation_store_id",
            "user_message_id", "assistant_message_id", "resume_from_checkpoint", "checkpoint_origin",
            "checkpoint_status", "checkpoint_error", "checkpoint_sequence", "checkpoint_context_revision",
            "_query_engine_recovery_prepared", "_query_engine_recovery_restored"}}


def delivery_receipt(state):
    return {key: state.prompt_context[key] for key in (
        "delivered_parent_notification_ids", "delivered_parent_notification_evidence")
        if key in state.prompt_context}


@asynccontextmanager
async def receiver(root, observer, *, tools):
    """Use the real OpenAIAdapter and actual HTTP/SSE bytes in both directions."""
    root.mkdir(parents=True)
    requests, errors, writers = [], [], set()

    async def receive(reader, writer):
        writers.add(writer)
        try:
            headers = await reader.readuntil(b"\r\n\r\n")
            length = next(int(row.split(b":", 1)[1]) for row in headers.split(b"\r\n")
                if row.lower().startswith(b"content-length:"))
            raw = await reader.readexactly(length)
            index = len(requests)
            (root / f"request-{index}.headers").write_bytes(headers)
            (root / f"request-{index}.body").write_bytes(raw)
            request = json.loads(raw)
            requests.append(request)
            assert headers.startswith(b"POST /v1/chat/completions ")
            await observer(index, request)
            if tools:
                delta = {"role": "assistant", "tool_calls": [{"index": 0,
                    "id": "actual-read-progress", "type": "function", "function": {
                        "name": "read_file", "arguments": json.dumps({"file_path": "progress.txt"})}}]}
            else:
                delta = {"role": "assistant", "content": FINAL_ANSWER}
            chunks = [{"id": f"owned-{index}", "object": "chat.completion.chunk", "model": "local-fixture",
                "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
                {"id": f"owned-{index}", "object": "chat.completion.chunk", "model": "local-fixture",
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if tools else "stop"}],
                    "usage": {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120}}]
            body = ("".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks)
                + "data: [DONE]\n\n").encode()
            (root / f"response-{index}.body").write_bytes(body)
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: "
                + str(len(body)).encode() + b"\r\n\r\n" + body)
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
        for writer in tuple(writers):
            writer.close()
            await writer.wait_closed()


async def process(root, phase, stop_point, new_identity, receipt_mode="valid"):
    monkeypatch = pytest.MonkeyPatch()
    monkeypatch.chdir(root)
    workspace = root / "workspace"
    workspace.mkdir(exist_ok=True)
    runtime = default_runtime()
    identity = {"pid": os.getpid(), "ppid": os.getppid(), "phase": phase,
        "state_root": str(runtime.state_root), "runtime_instance_id": runtime._runtime_instance_id,
        "runtime_owner_token": runtime._runtime_owner_token,
        "process_start_identity": runtime._runtime_process_start_identity,
        "executable": sys.executable, "cwd": str(Path.cwd())}
    write(root / phase / "process-start.json", identity)
    active = {}
    session = None
    run_task = None
    chain_events = []

    def record_chain(kind, payload):
        chain_events.append({"kind": kind, "at_ns": time.time_ns(), **deepcopy(payload)})
        write(root / phase / "call-chain.json", chain_events)

    def snapshot_state():
        submission = active.get("submission")
        return {"metadata": metadata_receipt(active.get("metadata", submission.runtime.metadata)) if submission else {},
            "snapshot": submission.session.context_builder.export_snapshot() if submission else {},
            "prompt_context": delivery_receipt(submission.state) if submission else {},
            "notifications": runtime.list_parent_notifications(conversation_id=CONVERSATION)}

    async def observe_request(index, request):
        write(root / phase / f"request-{index}-before-response.json", {**identity, **snapshot_state(),
            "wire_metadata": request.get("metadata", {}), "request_index": index})
        record_chain("ordinary_provider_http", {"request_index": index,
            "metadata": snapshot_state()["metadata"]})
        if phase == "failure" and index == 0:
            # Admission has really committed before this first provider call.
            # Deny later host projections so only the owned terminal journal
            # can carry the newly executed tool into the next process.
            record = session.conversation_repo.get_conversation(CONVERSATION)
            assert "failure-user" in record.context_snapshot["turn_admissions"]
            base = root / "conversations"
            directories = [base, *sorted(path for path in base.rglob("*") if path.is_dir())]
            modes = {str(path): stat.S_IMODE(path.stat().st_mode) for path in directories}
            write(root / phase / "projection-denial.json", {"modes": modes,
                "admission": record.context_snapshot["turn_admissions"]["failure-user"]})
            for path in directories:
                path.chmod(0o500)
            try:
                fd = os.open(base / "permission-probe", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            except OSError as exc:
                assert exc.errno in {errno.EACCES, errno.EPERM}
            else:
                os.close(fd)
                raise RuntimeError("Host did not enforce isolated conversation projection denial")
        if phase in {"warmup", "failure"} and index == 1:
            if phase == "warmup" or stop_point == "second_request":
                write(root / phase / "cancellation-boundary.json", {
                    "boundary": "ordinary_http_request_1_before_response", **snapshot_state()})
                run_task.cancel()

    async with receiver(root / phase / "wire", observe_request,
            tools=phase in {"warmup", "failure"}) as (adapter, requests, errors):
        artifacts = ArtifactStore(storage_dir=root / "artifacts")
        registry = ToolRegistry()
        registry.register(ReadFileTool(artifacts))
        config = AppConfig(llm=adapter._settings,
            agent=AgentSettings(code_mode_only=False, max_iterations=3),
            token_budget=TokenBudget(total=100_000, response_reserve=4096),
            permissions=permission_settings_from_config({}),
            config_layer_stack=ConfigLayerStack((ConfigLayer(
                ConfigLayerSource("user", file=str(root / "config.toml")), {}),)))
        monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _root: True)
        session = WebSocketSession(session_id=f"owned-{phase}", websocket=Socket(), llm=adapter,
            artifact_store=artifacts, tool_registry=registry,
            permission_checker=PermissionChecker(config.permissions, workspace_root=workspace),
            config=config, mcp_manager=None)
        session.conversation_repo = ConversationRepository(root / "conversations")
        repository = session.conversation_repo
        conversation = (repository.create_conversation(conversation_id=CONVERSATION,
            title="Owned recovery", execution_cwd=str(workspace)) if phase == "warmup"
            else repository.get_conversation(CONVERSATION))
        assert conversation is not None
        session.active_conversation_id = CONVERSATION
        monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda **kwargs: config)
        monkeypatch.setattr("backend.ws.agent_runner._get_or_create_session_llm", lambda *args, **kwargs: adapter)
        monkeypatch.setattr(session, "_ensure_lifecycle_runtime", AsyncMock(return_value=None))
        monkeypatch.setattr(session, "_build_conversation_tool_registry", lambda *args, **kwargs: registry)
        monkeypatch.setattr(session, "_model_runtime_for_conversation", lambda _: None)
        session._resolve_llm_provider = lambda *args: "custom"
        session._resolve_available_models = lambda *args: [adapter._settings.model]
        session._resolve_models_source = lambda *args: "fixture"
        owner = execution_journal_owner("conversation", repository.store_instance_id(), CONVERSATION)
        journal = runtime.execution_journal(owner)
        write(root / phase / "repository-before.json", asdict(conversation))
        write(root / phase / "binding.json", {**identity, "conversation_store_id": repository.store_instance_id(),
            "conversation_id": CONVERSATION, "journal_owner": owner,
            "checkpoint_hashes": checkpoint_hashes(runtime),
            "pending_projection_before": journal.unprojected_terminal_projections()})

        if phase == "next-turn" and new_identity:
            original, = [item for item in runtime.list_parent_notifications(conversation_id=CONVERSATION)
                if PENDING_BODY in json.dumps(item, ensure_ascii=False)]
            new = runtime.parent_outbox(parent_run_id=original["parent_run_id"], conversation_id=CONVERSATION).enqueue(
                subagent_id=original["subagent_id"], session_id=original["session_id"], payload=original["payload"],
                mailbox_epoch=original["mailbox_epoch"], notification_id=original["notification_id"] + "-new",
                idempotency_key=original["idempotency_key"] + "-independent-new-event")
            write(root / phase / "independent-notification.json", new.to_dict())

        import backend.ws.agent_runner as ws_runner
        replay = ws_runner._replay_pending_conversation_projections

        async def observe_replay(repo, owned_journal, **kwargs):
            await replay(repo, owned_journal, **kwargs)
            record_chain("journal_replay_to_repository", {
                "conversation_store_id": repo.store_instance_id(), "journal_owner": owner,
                "snapshot": repo.get_conversation(CONVERSATION).context_snapshot,
                "committed": [asdict(event) for event in owned_journal.read_events()
                    if event.payload.get("lifecycle") == "conversation_projection_committed"]})
            if phase == "next-turn" and receipt_mode != "valid":
                record = repo.get_conversation(CONVERSATION)
                snapshot = deepcopy(record.context_snapshot)
                receipt = snapshot["parent_notification_deliveries"]
                if receipt_mode == "missing":
                    snapshot.pop("parent_notification_deliveries")
                elif receipt_mode == "invalid_fingerprint":
                    receipt["deliveries"][0]["fingerprint"] = "agent:unproved-fingerprint"
                elif receipt_mode == "invalid_count":
                    receipt["delivery_count"] += 1
                elif receipt_mode == "foreign_session":
                    receipt["session_id"] = "unowned-session"
                elif receipt_mode in {"foreign_conversation", "foreign_role"}:
                    foreign = runtime.start_run(
                        conversation_id="conv_foreign_receipt_20261211" if receipt_mode == "foreign_conversation" else CONVERSATION,
                        role="subagent" if receipt_mode == "foreign_role" else "main",
                        session_id="foreign-receipt-session", run_id="foreign-receipt-owner")
                    receipt["run_id"], receipt["session_id"] = foreign.run_id, foreign.session_id
                else:
                    raise AssertionError(receipt_mode)
                repo.commit_turn_projection(CONVERSATION, assistant_message=None,
                    context_snapshot=snapshot, expected_revision=record.revision)
                record_chain("test_receipt_corruption", {"mode": receipt_mode,
                    "snapshot": repo.get_conversation(CONVERSATION).context_snapshot})

        monkeypatch.setattr(ws_runner, "_replay_pending_conversation_projections", observe_replay)
        get_context = ConversationRepository.get_execution_context

        def observe_context(repo, conversation_id, **kwargs):
            result = get_context(repo, conversation_id, **kwargs)
            if repo is repository and conversation_id == CONVERSATION:
                record_chain("get_execution_context", {"prepare_resume": kwargs.get("prepare_resume", False),
                    "snapshot": result.context_snapshot if result else None})
            return result

        monkeypatch.setattr(ConversationRepository, "get_execution_context", observe_context)
        load_snapshot = ContextBuilder.load_snapshot

        def observe_load(builder, snapshot, **kwargs):
            result = load_snapshot(builder, snapshot, **kwargs)
            if getattr(builder, "_conversation_id", None) == CONVERSATION:
                record_chain("load_snapshot", {"snapshot": snapshot,
                    "loaded_snapshot": builder.export_snapshot()})
            return result

        monkeypatch.setattr(ContextBuilder, "load_snapshot", observe_load)
        submit = session.query_engine.submit
        assert session.query_engine._runner is None

        async def observe_submit(submission):
            active["submission"] = submission
            lifecycle_observer = submission.lifecycle_observer_factory or submission.session.lifecycle_observer_factory

            def observe_setup(**facts):
                active["metadata"] = facts["metadata"]
                return lifecycle_observer(**facts) if lifecycle_observer else None

            submission.lifecycle_observer_factory = observe_setup
            record_chain("default_QueryEngine_submit", {
                "metadata": metadata_receipt(submission.runtime.metadata),
                "default_runner": session.query_engine._runner is None})
            async with aclosing(submit(submission)) as events:
                async for event in events:
                    with (root / phase / "events.jsonl").open("a") as stream:
                        stream.write(json.dumps({"type": event.type, "data": event.data},
                            ensure_ascii=False, default=str) + "\n")
                    if event.type == "agent.run.started":
                        write(root / phase / "at-run-start.json", snapshot_state())
                    if event.type == "agent.run.started" and phase in {"warmup", "failure"}:
                        child_id = f"owned-{phase}-child"
                        child = runtime.start_subagent(subagent_id=child_id,
                            parent_run_id=event.data["run_id"], agent_type="default",
                            agent_path_segment=child_id, resume_config={"source_spawn_version": "v2"}, background=True)
                        content = SAMPLED_BODY if phase == "warmup" else PENDING_BODY
                        assert runtime.store_subagent_result(child_id, status="completed", content=content,
                            agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch) is not None
                        runtime.complete_subagent(child_id, agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch)
                    yield event
                    if phase == "failure" and stop_point == "tool_result" and event.type == "tool_result":
                        write(root / phase / "cancellation-boundary.json", {
                            "boundary": "actual_read_file_tool_result", "event": event.data, **snapshot_state()})
                        asyncio.current_task().cancel()

        monkeypatch.setattr(session.query_engine, "submit", observe_submit)
        if phase in {"warmup", "failure"}:
            (workspace / "progress.txt").write_text(OLD_TOOL if phase == "warmup" else LATEST_TOOL)

        if phase == "failure":
            denied = get_checkpoint_dir(session.session_id, runtime.state_root)
            denied.chmod(0o500)
            try:
                fd = os.open(denied / "permission-probe", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            except OSError as exc:
                assert exc.errno in {errno.EACCES, errno.EPERM}
                write(root / phase / "write-denial.json", {"path": str(denied), "euid": os.geteuid(),
                    "mode": oct(stat.S_IMODE(denied.stat().st_mode)), "errno": exc.errno})
            else:
                os.close(fd)
                (denied / "permission-probe").unlink()
                denied.chmod(0o755)
                raise RuntimeError("Host did not enforce isolated checkpoint write denial")
            commit_terminal = AgentRuntime.commit_terminal

            def crash_after_commit(owned_runtime, run_id, *args, **kwargs):
                result = commit_terminal(owned_runtime, run_id, *args, **kwargs)
                if result.role == "main" and result.conversation_id == CONVERSATION:
                    intent = journal.get_event(result.terminal_intent_event_id)
                    write(root / phase / "terminal-committed-before-process-exit.json", {
                        **identity, **snapshot_state(), "run": asdict(result),
                        "checkpoint_hashes": checkpoint_hashes(runtime),
                        "terminal_intent": asdict(intent) if intent else None,
                        "repository": asdict(repository.get_conversation(CONVERSATION)),
                        "unprojected_terminal_projections": journal.unprojected_terminal_projections()})
                    os._exit(CRASH_EXIT)
                return result

            monkeypatch.setattr(AgentRuntime, "commit_terminal", crash_after_commit)

        text = f"{phase.upper()}_USER_IDENTITY Continue the owned conversation and preserve exact tool evidence."
        metadata = {"user_message_id": f"{phase}-user", "assistant_message_id": f"{phase}-answer",
            "client_command_id": f"{phase}-command", "permission_mode": "bypass"}
        run_task = asyncio.create_task(session._run_agent(text, conversation_id=CONVERSATION, metadata=metadata))
        try:
            await asyncio.wait_for(run_task, 30)
        except asyncio.CancelledError:
            if phase != "warmup":
                raise
        if phase == "failure":
            raise AssertionError("Did not reach the real terminal CAS crash boundary")
        await asyncio.gather(*tuple(session.execution_cleanup_tasks))
        await session.event_outbox.drain_delivery()
        checkpoint = load_latest_run_checkpoint(session.session_id, runtime.state_root,
            conversation_id=CONVERSATION)
        write(root / phase / "completed.json", {**identity, **snapshot_state(),
            "request_count": len(requests), "errors": errors,
            "run": asdict(runtime.latest_main_run(CONVERSATION)),
            "repository": asdict(repository.get_conversation(CONVERSATION)),
            "checkpoint": asdict(checkpoint) if checkpoint else None,
            "checkpoint_hashes": checkpoint_hashes(runtime),
            "journal_events": [asdict(event) for event in journal.read_events()],
            "ws_events": session.ws.messages})
        await session.session_lifecycle.shutdown(reason="owned-next-turn-process-test")
    await runtime.aclose(release_lease=True)
    monkeypatch.undo()


def run_process(root, phase, stop_point, new_identity, receipt_mode="valid"):
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "PYTHONPATH": str(Path(__file__).resolve().parents[3]), "PYTHONUNBUFFERED": "1",
        "MINICODE_STATE_ROOT": str(root / "isolated-app-state"),
        "MINICODE_DISABLE_SYSTEM_PROXY": "1", "LANG": "en_US.UTF-8"}
    command = [sys.executable, str(Path(__file__).resolve()), "--process", str(root), phase,
        stop_point, "new-id" if new_identity else "same-id", receipt_mode]
    try:
        result = subprocess.run(command, cwd=root, env=env, capture_output=True, text=True, timeout=40)
        (root / f"{phase}.stdout").write_text(result.stdout)
        (root / f"{phase}.stderr").write_text(result.stderr)
        write(root / f"{phase}.command.json", {"command": command, "returncode": result.returncode})
    finally:
        if phase == "failure":
            denial_path = root / phase / "write-denial.json"
            if denial_path.exists():
                denied = Path(json.loads(denial_path.read_text())["path"])
                denied.chmod(0o755)
            projection_path = root / phase / "projection-denial.json"
            if projection_path.exists():
                for path, mode in json.loads(projection_path.read_text())["modes"].items():
                    Path(path).chmod(mode)
    if phase == "failure":
        assert result.returncode == CRASH_EXIT, result.stdout + result.stderr
    else:
        assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0,
    reason="Requires an unprivileged POSIX write-permission boundary")
@pytest.mark.parametrize("stop_point", ["tool_result", "second_request"])
@pytest.mark.parametrize("new_identity", [False, True])
def test_owned_ordinary_next_turn_recovers_latest_journal_after_real_eacces(tmp_path, stop_point, new_identity):
    run_process(tmp_path, "warmup", stop_point, new_identity)
    before = json.loads((tmp_path / "warmup/completed.json").read_text())
    assert before["checkpoint"] is not None
    run_process(tmp_path, "failure", stop_point, new_identity)
    failed = json.loads((tmp_path / "failure/terminal-committed-before-process-exit.json").read_text())
    denied = json.loads((tmp_path / "failure/write-denial.json").read_text())
    assert denied["errno"] in {errno.EACCES, errno.EPERM}
    assert failed["metadata"]["checkpoint_status"] == "save_failed"
    assert failed["checkpoint_hashes"] == before["checkpoint_hashes"]
    assert LATEST_TOOL not in json.dumps(failed["repository"]["context_snapshot"], ensure_ascii=False)
    assert LATEST_TOOL in json.dumps(failed["terminal_intent"]["payload"]["context_snapshot"], ensure_ascii=False)
    assert failed["unprojected_terminal_projections"]
    assert failed["terminal_intent"]["payload"]["source_user_message_ids"] == ["failure-user"]
    run_process(tmp_path, "next-turn", stop_point, new_identity)
    after = json.loads((tmp_path / "next-turn/completed.json").read_text())
    started = json.loads((tmp_path / "next-turn/at-run-start.json").read_text())
    boundary = json.loads((tmp_path / "next-turn/request-0-before-response.json").read_text())
    wire = json.dumps(json.loads((tmp_path / "next-turn/wire/request-0.body").read_text()), ensure_ascii=False)
    chain = json.loads((tmp_path / "next-turn/call-chain.json").read_text())
    facts = {"stop_point": stop_point, "new_identity": new_identity,
        "wire_latest_tool_count": wire.count(LATEST_TOOL), "wire_pending_count": wire.count(PENDING_BODY),
        "before_failure": before["notifications"], "after_failure": failed["notifications"],
        "before_next_response": boundary["notifications"], "after_next_turn": after["notifications"],
        "metadata": boundary["metadata"], "prompt_context": boundary["prompt_context"],
        "call_chain": [item["kind"] for item in chain]}
    write(tmp_path / "observed-chain.json", facts)
    assert len({before["pid"], failed["pid"], after["pid"]}) == 3
    assert after["request_count"] == 1 and after["errors"] == []
    assert LATEST_TOOL in wire
    assert boundary["metadata"].get("resume_from_checkpoint") is not True
    replayed = next(item for item in chain if item["kind"] == "journal_replay_to_repository")
    assert LATEST_TOOL in json.dumps(replayed["snapshot"], ensure_ascii=False)
    assert any(item.get("payload", {}).get("recovered") and item["payload"].get("applied")
        for item in replayed["committed"])
    assert [item for item in after["repository"]["transcript"] if item.get("id") == "failure-user"]
    assert "failure-user" in after["repository"]["context_snapshot"]["turn_admissions"]
    assert wire.count(PENDING_BODY) == 1 + int(new_identity)
    original, = [item for item in failed["notifications"] if PENDING_BODY in json.dumps(item, ensure_ascii=False)]
    original_id = original["notification_id"]
    before_response = {item["notification_id"]: item for item in boundary["notifications"]}
    final = {item["notification_id"]: item for item in after["notifications"]}
    assert original["attempts"] == before_response[original_id]["attempts"] == final[original_id]["attempts"] == 1
    if stop_point == "tool_result":
        receipt = failed["terminal_intent"]["payload"]["context_snapshot"]["parent_notification_deliveries"]
        assert receipt["deliveries"][0]["notification_id"] == original_id
        assert "parent_notification_deliveries" not in failed["repository"]["context_snapshot"]
        assert started["prompt_context"]["delivered_parent_notification_ids"] == [original_id]
        assert before_response[original_id]["status"] == "delivered"
        assert before_response[original_id]["acked_at_ms"] is None
        assert boundary["snapshot"]["sampled_through_timestamp_ms"] == failed["snapshot"]["sampled_through_timestamp_ms"]
    else:
        assert "parent_notification_deliveries" not in failed["terminal_intent"]["payload"]["context_snapshot"]
        assert started["prompt_context"] == {}
        assert before_response[original_id]["acked_at_ms"] == original["acked_at_ms"]
    if new_identity:
        independent = before_response[original_id + "-new"]
        assert independent["status"] == "delivered" and independent["acked_at_ms"] is None
        assert independent["attempts"] == final[original_id + "-new"]["attempts"] == 1
        assert final[original_id + "-new"]["status"] == "acked"
    assert final[original_id]["status"] == "acked"
    assert after["snapshot"]["sampled_through_timestamp_ms"] > boundary["snapshot"]["sampled_through_timestamp_ms"]
    assert "parent_notification_deliveries" not in after["repository"]["context_snapshot"]
    kinds = [item["kind"] for item in chain]
    assert kinds.index("journal_replay_to_repository") < kinds.index("get_execution_context") < kinds.index("load_snapshot")
    assert kinds.index("load_snapshot") < kinds.index("default_QueryEngine_submit") < kinds.index("ordinary_provider_http")


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0,
    reason="Requires an unprivileged POSIX write-permission boundary")
@pytest.mark.parametrize("receipt_mode", ["missing", "invalid_fingerprint", "invalid_count",
    "foreign_session", "foreign_conversation", "foreign_role"])
def test_ordinary_next_turn_rejects_unproved_receipts_before_normal_delivery(tmp_path, receipt_mode):
    run_process(tmp_path, "warmup", "tool_result", False)
    run_process(tmp_path, "failure", "tool_result", False)
    run_process(tmp_path, "next-turn", "tool_result", False, receipt_mode)
    failed = json.loads((tmp_path / "failure/terminal-committed-before-process-exit.json").read_text())
    started = json.loads((tmp_path / "next-turn/at-run-start.json").read_text())
    boundary = json.loads((tmp_path / "next-turn/request-0-before-response.json").read_text())
    after = json.loads((tmp_path / "next-turn/completed.json").read_text())
    wire = json.dumps(json.loads((tmp_path / "next-turn/wire/request-0.body").read_text()), ensure_ascii=False)
    original, = [item for item in failed["notifications"] if PENDING_BODY in json.dumps(item, ensure_ascii=False)]
    original_id = original["notification_id"]
    assert started["prompt_context"] == {}
    assert wire.count(PENDING_BODY) == 2
    before, = [item for item in boundary["notifications"] if item["notification_id"] == original_id]
    final, = [item for item in after["notifications"] if item["notification_id"] == original_id]
    assert before["status"] == "delivered" and before["acked_at_ms"] is None and before["attempts"] == 2
    assert final["status"] == "acked" and final["attempts"] == 2
    assert LATEST_TOOL in wire and after["request_count"] == 1 and after["errors"] == []
    assert after["snapshot"]["sampled_through_timestamp_ms"] > boundary["snapshot"]["sampled_through_timestamp_ms"]
    write(tmp_path / "rejected-receipt.json", {"mode": receipt_mode,
        "at_run_start": started["prompt_context"], "wire_pending_count": wire.count(PENDING_BODY),
        "before_response": before, "after_sampling": final})


if __name__ == "__main__":
    assert sys.argv[1] == "--process"
    asyncio.run(process(Path(sys.argv[2]), sys.argv[3], sys.argv[4], sys.argv[5] == "new-id", sys.argv[6]))
