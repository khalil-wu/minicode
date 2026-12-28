"""Exercise host task completion through the real SDK, journal and runtime."""
from __future__ import annotations

import asyncio
import json
import threading
from contextlib import aclosing
from copy import deepcopy
from types import SimpleNamespace
from uuid import uuid4

import pytest

from backend.agent.query_engine import QueryEngine
from backend.agent.query_terminal import QueryTerminalTransaction
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime, TerminalCommitError
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import ActiveTurn, run_thread_turn
from backend.config import AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType
from backend.llm.openai_adapter import OpenAIAdapter
from backend.memory.settings import MemorySettings
from backend.sdk import SDKSession
from backend.tools.registry import ToolRegistry
from tests.fixtures.fake_provider_server import FakeProviderHandler, FakeProviderServer, STATE


class Provider(LLMAdapter):
    model = "host-continuation-fixture"
    provider = "custom"

    def __init__(self):
        self.requests = []
        self.closed = 0
        self.outcome = "completed"

    async def stream_chat(self, messages, tools=None, **kwargs):
        self.requests.append(deepcopy(messages))
        try:
            if self.outcome == "failed":
                yield StreamEvent(type=StreamEventType.ERROR, content="controlled nonretryable failure",
                    raw={"status_code": 400, "provider_error_type": "invalid_request_error"})
                return
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Accepted answer", phase="final_answer")
            if self.outcome == "blocked":
                await asyncio.Event().wait()
            yield StreamEvent(type=StreamEventType.DONE)
        finally:
            self.closed += 1

    async def simple_chat(self, messages, **kwargs):
        return "Accepted answer"


def _config(adapter):
    return AppConfig(llm=LLMSettings(provider="custom", model=adapter.model, api_key=""),
        memories=MemorySettings(generate_memories=False, use_memories=False))


class RPC:
    def __init__(self):
        self.events = []

    async def notify(self, method, params):
        self.events.append((method, deepcopy(params)))


@pytest.fixture
def host_case(tmp_path, monkeypatch):
    provider = Provider()
    config = _config(provider)
    monkeypatch.setattr("backend.config.load_config", lambda **_: config)
    monkeypatch.setattr("backend.services.tool_registry_factory.build_tool_registry", lambda *_args, **_kwargs: ToolRegistry())
    runtime = AgentRuntime(metrics_file=tmp_path / "metrics.jsonl", swarm_store_dir=tmp_path / "swarm",
        enable_lease_heartbeat=False)
    monkeypatch.setattr("backend.agent.runtime.default_runtime", lambda: runtime)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repository = ConversationRepository(base_dir=tmp_path / "repository")
    service = AppServerService(repository=repository, default_workspace=workspace,
        llm_factory=lambda *_args, **_kwargs: provider)
    contexts = []
    setup = QueryEngine._setup_query

    def observe_setup(engine, submission):
        context = setup(engine, submission)
        contexts.append(context)
        return context

    monkeypatch.setattr(QueryEngine, "_setup_query", observe_setup)
    yield SimpleNamespace(provider=provider, config=config, runtime=runtime, workspace=workspace,
        repository=repository, service=service, rpc=RPC(), contexts=contexts,
        metrics=tmp_path / "metrics.jsonl")
    runtime.close(release_lease=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["completed", "response_item", "cancelled", "suspended", "host_failed"])
async def test_host_retains_running_task_until_admission_closes(host_case, monkeypatch, record_property, outcome):
    case = host_case
    service, rpc = case.service, case.rpc
    tid = (await service.handle_thread_start({"cwd": str(case.workspace)}, rpc))["thread"]["id"]
    turn = f"turn-{uuid4().hex}"
    active = ActiveTurn(tid, turn, asyncio.Event(), cwd=case.workspace)
    service._active_turns[(tid, turn)] = active
    query_events = []
    epochs = []
    queries = []
    commits = []
    retained_terminals = []
    real_query = SDKSession.query
    real_commit = case.runtime.commit_terminal

    def observe_commit(*args, **kwargs):
        commits.append((args, deepcopy(kwargs), active.accepting_steer, active.finalizing))
        return real_commit(*args, **kwargs)

    async def query_then_steer(sdk, message, **overrides):
        queries.append(message)
        async for event in real_query(sdk, message, **overrides):
            query_events.append(event)
            yield event
        epochs.append(active.turn_input_queue.turn_epoch)
        context = case.contexts[-1]
        assert case.runtime.get_run(turn).status == "running"
        assert context.turn_kernel.completion_emitted is False
        assert active.run_context.retained_query_terminal is not None
        retained_terminals.append(active.run_context.retained_query_terminal)
        assert not commits
        if len(queries) == 1:
            with pytest.raises(RuntimeError, match="host still accepts input"):
                await active.run_context.retained_query_terminal.finish_retained(status="completed")
            if outcome == "completed":
                assert await service.handle_turn_steer({"threadId": tid, "expectedTurnId": turn,
                    "input": [{"type": "text", "text": "accepted after sampling"}]}, rpc) == {"turnId": turn}
            elif outcome == "response_item":
                assert active.turn_input_queue.inject_response_item({
                    "role": "user", "content": "result after sampling", "content_kind": "shell.user_command",
                }, expected_turn_id=turn)
            elif outcome == "cancelled":
                active.cancel_event.set()
            elif outcome == "suspended":
                active.suspended = True
            else:
                raise RuntimeError("controlled host consumer failure after sampling")

    monkeypatch.setattr(case.runtime, "commit_terminal", observe_commit)
    monkeypatch.setattr(SDKSession, "query", query_then_steer)
    try:
        await run_thread_turn(session=rpc, service=service, thread_id=tid, turn_id=turn,
            params={"input": [{"type": "text", "text": "initial input"}]}, active_turn=active)
        assert not active.accepting_steer and active.finalizing
        assert active.completed_event.is_set() and active.turn_input_queue.sealed
        assert active.run_context.retained_query_terminal is None
        await retained_terminals[-1].finish_retained(status="suspended" if outcome == "suspended" else "completed")
        assert not [task for task in active.run_context.lifecycle_cleanup_tasks if not task.done()]
        assert case.provider.closed == len(queries)
        assert len({id(ctx.turn_kernel) for ctx in case.contexts}) == 1
        assert len(set(epochs)) == 1
        assert len([event for event in query_events if event.type == "agent.run.started"]) == 1
        assert not [event for event in query_events if event.type == "agent.run.completed"]
        journal = active.run_context.execution_journal.read_events()
        lifecycle = [event.payload.get("lifecycle") for event in journal if event.event_type == "system"]
        metrics = [json.loads(row) for row in case.metrics.read_text().splitlines()]
        host_terminal = [params["turn"] for method, params in rpc.events if method == "turn/completed"]
        assert lifecycle.count("turn_started") == 1
        assert lifecycle.count("provider_claimed") == len(queries)
        assert len([row for row in metrics if row["event"] == "run_started"]) == 1
        if outcome == "suspended":
            assert commits == [] and host_terminal == []
            assert len([row for row in metrics if row["event"] == "run_suspended"]) == 1
            assert not [row for row in metrics if row["event"] == "run_completed"]
            assert not [event for event in journal if event.event_type == "terminal"]
            persisted = case.repository.get_conversation(tid)
            assert persisted.context_snapshot["app_server_suspended_turn"]["turn_id"] == turn
            assert case.runtime.get_run(turn).status == "interrupted"
        else:
            if outcome == "response_item":
                assert queries == ["initial input", ""] and len(case.provider.requests) == 2
                assert [m.content for m in case.provider.requests[-1] if m.content_kind == "shell.user_command"] == [
                    "result after sampling",
                ]
                persisted = case.repository.get_conversation(tid)
                assert [m["content"] for m in persisted.transcript if m["role"] == "user"] == ["initial input"]
            expected = {"completed": "completed", "response_item": "completed", "cancelled": "interrupted", "host_failed": "failed"}[outcome]
            assert len(commits) == 1 and commits[0][2:] == (False, True)
            assert len([row for row in metrics if row["event"] == "run_completed"]) == 1
            assert len([event for event in journal if event.event_type == "terminal"]) == 1
            assert len(host_terminal) == 1 and host_terminal[0]["status"] == expected
            assert case.runtime.get_run(turn).status == ("cancelled" if outcome == "cancelled" else expected)
            assert case.runtime._registry.get(turn, kind="run").sealed
        record_property("hostContinuationEvidence", json.dumps({"outcome": outcome, "queries": queries,
            "kernelIdentities": [id(ctx.turn_kernel) for ctx in case.contexts], "epochs": epochs,
            "queryEvents": [event.type for event in query_events], "journalLifecycles": lifecycle,
            "hostTerminal": host_terminal, "runtimeStatus": case.runtime.get_run(turn).status,
            "runtimeMetrics": metrics, "providerRequests": len(case.provider.requests)}, ensure_ascii=False))
    finally:
        service._active_turns.clear()
        await service.shutdown()


@pytest.mark.asyncio
async def test_continuation_provider_failure_seals_same_run_once(host_case, monkeypatch):
    case = host_case
    tid = (await case.service.handle_thread_start({"cwd": str(case.workspace)}, case.rpc))["thread"]["id"]
    turn = f"turn-{uuid4().hex}"
    active = ActiveTurn(tid, turn, asyncio.Event(), cwd=case.workspace)
    case.service._active_turns[(tid, turn)] = active
    real_query = SDKSession.query
    queries, events = [], []

    async def query_then_failure(sdk, message, **overrides):
        queries.append(message)
        async for event in real_query(sdk, message, **overrides):
            events.append(event)
            yield event
        if len(queries) == 1:
            assert case.runtime.get_run(turn).status == "running"
            await case.service.handle_turn_steer({"threadId": tid, "expectedTurnId": turn,
                "input": [{"type": "text", "text": "continuation that fails"}]}, case.rpc)
            case.provider.outcome = "failed"

    monkeypatch.setattr(SDKSession, "query", query_then_failure)
    try:
        await run_thread_turn(session=case.rpc, service=case.service, thread_id=tid, turn_id=turn,
            params={"input": [{"type": "text", "text": "initial input"}]}, active_turn=active)
        assert queries == ["initial input", "continuation that fails"]
        assert len(case.provider.requests) == case.provider.closed == 2
        assert len({id(ctx.turn_kernel) for ctx in case.contexts}) == 1
        assert len([event for event in events if event.type == "agent.run.started"]) == 1
        assert len([event for event in events if event.type == "agent.run.completed"]) == 1
        assert case.runtime.get_run(turn).status == "failed"
        assert case.runtime._registry.get(turn, kind="run").sealed
        assert active.run_context.retained_query_terminal is None
        assert [params["turn"]["status"] for method, params in case.rpc.events if method == "turn/completed"] == ["failed"]
    finally:
        case.service._active_turns.clear()
        await case.service.shutdown()


@pytest.mark.asyncio
async def test_retained_suspension_recovers_from_cold_repository(host_case, monkeypatch, record_property):
    case = host_case
    tid = (await case.service.handle_thread_start({"cwd": str(case.workspace)}, case.rpc))["thread"]["id"]
    turn = f"turn-{uuid4().hex}"
    active = ActiveTurn(tid, turn, asyncio.Event(), cwd=case.workspace)
    real_query = SDKSession.query

    async def query_then_suspend(sdk, message, **overrides):
        async for event in real_query(sdk, message, **overrides):
            yield event
        assert active.run_context.retained_query_terminal is not None
        active.suspended = True

    monkeypatch.setattr(SDKSession, "query", query_then_suspend)
    cold = None
    try:
        await run_thread_turn(session=case.rpc, service=case.service, thread_id=tid, turn_id=turn,
            params={"input": [{"type": "text", "text": "owned initial input"}]}, active_turn=active)
        assert case.runtime.get_run(turn).status == "interrupted"
        await case.service.shutdown()
        monkeypatch.setattr(SDKSession, "query", real_query)
        cold_repository = ConversationRepository(base_dir=case.repository._base_dir)
        suspended = cold_repository.get_conversation(tid).context_snapshot["app_server_suspended_turn"]
        assert suspended["turn_id"] == turn
        cold = AppServerService(repository=cold_repository, default_workspace=case.workspace,
            llm_factory=lambda *_args, **_kwargs: case.provider)
        cold_rpc = RPC()
        response = await cold.recover_turn(tid, session=cold_rpc)
        assert response["status"] == "started" and response["turnId"] == turn
        recovered_active = cold._active_turns[(tid, turn)]
        await asyncio.wait_for(recovered_active.task, timeout=10)
        assert recovered_active.run_id != turn
        assert case.runtime.get_run(recovered_active.run_id).status == "completed"
        recovered = ConversationRepository(base_dir=case.repository._base_dir).get_conversation(tid)
        assert "app_server_suspended_turn" not in recovered.context_snapshot
        assert [row["content"] for row in recovered.transcript if row["role"] == "user"] == ["owned initial input"]
        assert len(case.provider.requests) == 2
        assert [params["turn"]["id"] for method, params in cold_rpc.events if method == "turn/completed"] == [turn]
        record_property("coldRecoveryEvidence", json.dumps({"turnId": turn, "suspended": suspended,
            "recoveredRunId": recovered_active.run_id, "providerRequests": len(case.provider.requests),
            "transcript": recovered.transcript}, ensure_ascii=False))
    finally:
        await case.service.shutdown()
        if cold is not None:
            await cold.shutdown()


@pytest.mark.asyncio
async def test_after_task_claim_steer_rejects_then_ordinary_start_runs(host_case, monkeypatch):
    from backend.app_server.protocol import INVALID_REQUEST, JsonRpcError

    case = host_case
    service, rpc = case.service, case.rpc
    tid = (await service.handle_thread_start({"cwd": str(case.workspace)}, rpc))["thread"]["id"]
    turn = f"turn-{uuid4().hex}"
    active = ActiveTurn(tid, turn, asyncio.Event(), cwd=case.workspace)
    service._active_turns[(tid, turn)] = active
    finish = QueryTerminalTransaction.finish_retained
    rejected = []

    async def observe_finish(terminal, **kwargs):
        assert active.finalizing and not active.accepting_steer
        assert case.runtime.get_run(turn).status == "running"
        with pytest.raises(JsonRpcError) as caught:
            await service.handle_turn_steer({"threadId": tid, "expectedTurnId": turn,
                "input": [{"type": "text", "text": "after task claim"}]}, rpc)
        rejected.append((caught.value.code, caught.value.message))
        assert rejected[-1] == (INVALID_REQUEST, "no active turn to steer")
        return await finish(terminal, **kwargs)

    monkeypatch.setattr(QueryTerminalTransaction, "finish_retained", observe_finish)
    try:
        await run_thread_turn(session=rpc, service=service, thread_id=tid, turn_id=turn,
            params={"input": [{"type": "text", "text": "initial input"}]}, active_turn=active)
        assert rejected == [(INVALID_REQUEST, "no active turn to steer")]
        service._active_turns.pop((tid, turn))
        monkeypatch.setattr(QueryTerminalTransaction, "finish_retained", finish)
        response = await service.handle_turn_start({"threadId": tid,
            "input": [{"type": "text", "text": "ordinary followup"}]}, rpc)
        next_turn = response["turn"]["id"]
        next_active = service._active_turns[(tid, next_turn)]
        await asyncio.wait_for(next_active.task, timeout=10)
        assert next_turn != turn
        assert case.runtime.get_run(turn).status == case.runtime.get_run(next_turn).status == "completed"
        assert len(case.provider.requests) == 2
        assert [params["turn"]["id"] for method, params in rpc.events if method == "turn/completed"] == [turn, next_turn]
    finally:
        service._active_turns.clear()
        await service.shutdown()


@pytest.mark.asyncio
async def test_retained_terminal_commits_strict_guardian_abort_for_its_own_turn(host_case, monkeypatch):
    case = host_case
    service, rpc = case.service, case.rpc
    tid = (await service.handle_thread_start({"cwd": str(case.workspace)}, rpc))["thread"]["id"]
    turn = f"turn-{uuid4().hex}"
    active = ActiveTurn(tid, turn, asyncio.Event(), cwd=case.workspace)
    service._active_turns[(tid, turn)] = active
    real_query = SDKSession.query
    message = "Automatic approval review rejected too many approval requests for this turn."
    raw_error = {"message": message, "codex_error_info": "too_many_denials"}
    public_error = {"message": message, "codexErrorInfo": "tooManyDenials", "additionalDetails": None, "misalignment": None}

    async def interrupt_after_sampling(sdk, prompt, **overrides):
        async for event in real_query(sdk, prompt, **overrides):
            yield event
        assert active.run_context.retained_query_terminal is not None
        assert case.runtime.get_run(turn).status == "running"
        active.run_context.cancel_reason = "guardian_denials"
        active.run_context.turn_abort_error = {"turn_id": turn, **raw_error}
        active.cancel_event.set()

    monkeypatch.setattr(SDKSession, "query", interrupt_after_sampling)
    try:
        await run_thread_turn(session=rpc, service=service, thread_id=tid, turn_id=turn,
            params={"input": [{"type": "text", "text": "initial input"}]}, active_turn=active)
        terminal, = [event.payload for event in active.run_context.execution_journal.read_events()
            if event.event_type == "terminal"]
        assert (terminal["run_id"], terminal["status"], terminal["reason"], terminal["error"]) == (
            turn, "cancelled", "guardian_denials", raw_error,
        )
        run = case.runtime.get_run(turn)
        assert (run.status, run.terminal_reason, run.error) == ("cancelled", "guardian_denials", message)
        assert active.completed_event.is_set() and active.run_context.retained_query_terminal is None
        service._active_turns.pop((tid, turn))

        warm = await service.handle_thread_read({"threadId": tid, "includeTurns": True}, rpc)
        assert warm["readState"]["firstUnread"] == {"type": "turn", "turnId": turn}
        monkeypatch.setattr(SDKSession, "query", real_query)
        response = await service.handle_turn_start({"threadId": tid,
            "input": [{"type": "text", "text": "ordinary followup"}]}, rpc)
        next_turn = response["turn"]["id"]
        next_active = service._active_turns[(tid, next_turn)]
        await asyncio.wait_for(next_active.task, timeout=10)
        assert next_active.run_context.turn_abort_error is None
        assert case.runtime.get_run(next_turn).status == "completed"
        assert not [params for method, params in rpc.events if method == "error"]
        expected = [(turn, "interrupted", public_error), (next_turn, "completed", None)]
        assert [(item["id"], item["status"], item["error"]) for item in
            (params["turn"] for method, params in rpc.events if method == "turn/completed")] == expected

        cold_service = AppServerService(repository=ConversationRepository(case.repository._base_dir),
            default_workspace=case.workspace)
        try:
            cold = await cold_service.handle_thread_read({"threadId": tid, "includeTurns": True}, rpc)
        finally:
            await cold_service.shutdown()
        assert cold["readState"]["firstUnread"] == warm["readState"]["firstUnread"]
        assert [(item["id"], item["status"], item["error"]) for item in cold["thread"]["turns"]] == expected
    finally:
        service._active_turns.clear()
        await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["completed", "failed", "cancelled", "consumer_closed"])
async def test_standalone_sdk_keeps_canonical_terminal_and_provider_cleanup(host_case, outcome):
    case = host_case
    case.provider.outcome = "failed" if outcome == "failed" else "blocked" if outcome in {"cancelled", "consumer_closed"} else "completed"
    owner = RunContext(agent_runtime=case.runtime)
    events = []
    sdk = SDKSession(session_id="standalone", metadata={"conversation_id": "standalone-chat"},
        llm=case.provider, config=case.config, tool_registry=ToolRegistry(), run_context=owner,
        workspace_root=case.workspace)
    async def drive():
        async with aclosing(sdk.query("standalone input")) as stream:
            async for event in stream:
                events.append(event)
                if event.type == "agent_message.delta" and outcome == "consumer_closed":
                    break
                if event.type == "agent_message.delta" and outcome == "cancelled":
                    owner.cancel_event.set()
    try:
        if outcome == "cancelled":
            with pytest.raises(asyncio.CancelledError):
                await drive()
        else:
            await drive()
        run = case.runtime.get_run(events[0].data["run_id"])
        assert run.status == ("cancelled" if outcome in {"cancelled", "consumer_closed"} else outcome)
        assert owner.retained_query_terminal is None
        assert case.provider.closed == 1
        assert sdk._active_query is False
        assert case.runtime._registry.get(run.run_id, kind="run").sealed
        metrics = [json.loads(row) for row in case.metrics.read_text().splitlines()]
        assert len([row for row in metrics if row["event"] == "run_completed"]) == 1
        if outcome != "consumer_closed":
            assert len([event for event in events if event.type == "agent.run.completed"]) == 1
            assert len([event for event in events if event.type == "done"]) == 1
    finally:
        await sdk.aclose()
        await case.service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["runtime_cas", "journal"])
async def test_retained_terminal_keeps_commit_failure_evidence(host_case, monkeypatch, failure):
    case = host_case
    tid = (await case.service.handle_thread_start({"cwd": str(case.workspace)}, case.rpc))["thread"]["id"]
    turn = f"turn-{uuid4().hex}"
    active = ActiveTurn(tid, turn, asyncio.Event(), cwd=case.workspace)
    real_query = SDKSession.query

    async def inject_after_query(sdk, message, **overrides):
        async for event in real_query(sdk, message, **overrides):
            yield event
        terminal = active.run_context.retained_query_terminal
        assert terminal is not None and case.runtime.get_run(turn).status == "running"
        if failure == "runtime_cas":
            def reject_commit(run_id, *args, **kwargs):
                raise TerminalCommitError(run_id, "cas_rejected", "controlled terminal CAS rejected")
            monkeypatch.setattr(case.runtime, "commit_terminal", reject_commit)
        else:
            def reject_intent(*args, **kwargs):
                raise OSError("controlled terminal journal failure")
            monkeypatch.setattr(type(terminal.journal), "record_terminal_intent", reject_intent)

    monkeypatch.setattr(SDKSession, "query", inject_after_query)
    try:
        await run_thread_turn(session=case.rpc, service=case.service, thread_id=tid, turn_id=turn,
            params={"input": [{"type": "text", "text": "initial input"}]}, active_turn=active)
        terminal = [params["turn"] for method, params in case.rpc.events if method == "turn/completed"]
        errors = [params["error"] for method, params in case.rpc.events if method == "error"]
        assert len(terminal) == 1 and terminal[0]["status"] == "failed"
        expected_code = "runtime.cas_rejected" if failure == "runtime_cas" else "runtime.terminal_journal_failed"
        assert any(error.get("additionalDetails") == f"code={expected_code}" for error in errors), errors
        if failure == "runtime_cas":
            assert case.runtime.get_run(turn).status == "running"
            assert not case.runtime._registry.get(turn, kind="run").sealed
        else:
            assert case.runtime.get_run(turn).status == "completed"
        assert active.completed_event.is_set() and active.run_context.retained_query_terminal is None
    finally:
        await case.service.shutdown()


@pytest.mark.asyncio
async def test_host_continuation_uses_real_loopback_http_sse(host_case, monkeypatch, record_property):
    case = host_case
    STATE.reset()
    server = FakeProviderServer(("127.0.0.1", 0), FakeProviderHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    adapter = OpenAIAdapter(LLMSettings(provider="openai", model="gpt-5.5-audit", api_key="loopback-fake-key",
        base_url=f"http://127.0.0.1:{server.server_address[1]}/v1", wire_api="responses", proxy_mode="direct"))
    case.service.llm_factory = lambda *_args, **_kwargs: adapter
    real_query = SDKSession.query
    queries = []
    tid = (await case.service.handle_thread_start({"cwd": str(case.workspace)}, case.rpc))["thread"]["id"]
    turn = f"turn-{uuid4().hex}"
    active = ActiveTurn(tid, turn, asyncio.Event(), cwd=case.workspace)
    case.service._active_turns[(tid, turn)] = active

    async def query_then_steer(sdk, message, **overrides):
        queries.append(message)
        async for event in real_query(sdk, message, **overrides):
            yield event
        if len(queries) == 1:
            assert STATE.snapshot()["requests"]["/v1/responses"] == 1
            assert case.runtime.get_run(turn).status == "running"
            await case.service.handle_turn_steer({"threadId": tid, "expectedTurnId": turn,
                "input": [{"type": "text", "text": "localhost continuation"}]}, case.rpc)

    monkeypatch.setattr(SDKSession, "query", query_then_steer)
    try:
        await run_thread_turn(session=case.rpc, service=case.service, thread_id=tid, turn_id=turn,
            params={"input": [{"type": "text", "text": "localhost initial"}]}, active_turn=active)
        assert queries == ["localhost initial", "localhost continuation"]
        state = STATE.snapshot()
        assert state["requests"]["/v1/responses"] == 2 and state["active"] == 0
        assert len({id(ctx.turn_kernel) for ctx in case.contexts}) == 1
        assert case.runtime.get_run(turn).status == "completed"
        assert [params["turn"]["status"] for method, params in case.rpc.events if method == "turn/completed"] == ["completed"]
        record_property("loopbackHTTPSEvidence", json.dumps({"queries": queries, "providerState": state,
            "kernelIdentities": [id(ctx.turn_kernel) for ctx in case.contexts],
            "runtimeStatus": case.runtime.get_run(turn).status}, ensure_ascii=False))
    finally:
        case.service._active_turns.clear()
        await case.service.shutdown()
        await adapter.aclose()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
