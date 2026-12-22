"""Native typed text survives the existing transcript and restoration chain."""
from __future__ import annotations

import asyncio
import inspect
from copy import deepcopy
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest

from backend.app_server.service import AppServerService, _synthesize_clean_snapshot_from_transcript
from backend.app_server.turn_bridge import (
    ActiveTurn, _parse_turn_input, _retained_text_input, build_restored_context_builder, run_thread_turn,
)
from backend.config import AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType
from backend.memory.settings import MemorySettings
from backend.tools.registry import ToolRegistry


def _items():
    # Exact njnN.p output from installed 26.1201.41126, including UTF-8 offsets.
    return [
        {"type": "text", "text": "核对😀 https://example.test/release\n保留末尾", "text_elements": [
            {"byteRange": {"start": 11, "end": 39}, "placeholder":
             "[release note](chatgpt-library-file://asset?asUrl=1&sourceUrl=https%3A%2F%2Fexample.test%2Frelease)"}]},
        {"type": "text", "text": "第二段 &amp; 🧭", "text_elements": []},
        {"type": "text", "text": "", "text_elements": []},
    ]


class _LLM(LLMAdapter):
    model = "typed-text-fixture"
    provider = "custom"

    def __init__(self):
        self.requests = []
        self.on_request = None

    async def stream_chat(self, messages, tools=None, **kwargs):
        self.requests.append(deepcopy(messages))
        if self.on_request is not None:
            result = self.on_request()
            if inspect.isawaitable(result):
                await result
        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Accepted answer")
        yield StreamEvent(type=StreamEventType.DONE)

    async def simple_chat(self, messages, **kwargs):
        return "Accepted answer"

    def count_tokens(self, text):
        return max(1, len(text) // 4)


class _RPC:
    def __init__(self):
        self.events = []

    async def notify(self, method, params):
        self.events.append((method, deepcopy(params)))


def _users(payload):
    return [item for turn in payload["thread"]["turns"] for item in turn["items"] if item["type"] == "userMessage"]


def _configure(monkeypatch, adapter):
    config = AppConfig(llm=LLMSettings(provider="custom", model=adapter.model, api_key=""),
                       memories=MemorySettings(generate_memories=False, use_memories=False))
    monkeypatch.setattr("backend.config.load_config", lambda **_: config)
    monkeypatch.setattr("backend.services.tool_registry_factory.build_tool_registry", lambda *_args, **_kwargs: ToolRegistry())
    return config


def test_retained_text_preserves_empty_items_and_byte_spans_without_mutating_input():
    items = _items()
    original = deepcopy(items)
    retained = _retained_text_input(items)
    assert retained == original
    retained[0]["text_elements"][0]["byteRange"]["start"] = 0
    assert items == original
    assert _retained_text_input([{"type": "text", "text": "first"}, {"type": "text", "text": ""}]) == [
        {"type": "text", "text": "first", "text_elements": []}, {"type": "text", "text": "", "text_elements": []}]


@pytest.mark.parametrize("raw", ["Legacy string", [{"type": "text", "text": "Legacy text"}],
    [{"type": "text", "text": "Legacy text", "text_elements": []}],
    [{"type": "text", "text": "caption"}, {"type": "image", "url": "https://example.test/image.png"}],
    [{"type": "text", "text": "skill caption"}, {"type": "skill", "name": "owned", "path": "/owned/SKILL.md"}],
])
def test_retained_text_keeps_legacy_string_media_and_skill_paths(raw):
    assert _retained_text_input(raw) is None


@pytest.mark.asyncio
async def test_typed_text_survives_sdk_cold_read_resume_rollback_and_snapshot_fallback(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "repository"
    adapter = _LLM()
    config = _configure(monkeypatch, adapter)
    repository = ConversationRepository(base_dir=store)
    service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda *_args, **_kwargs: adapter)
    rpc = _RPC()
    items = _items()
    original = deepcopy(items)
    prompt = "核对😀 https://example.test/release\n保留末尾\n\n第二段 &amp; 🧭"
    try:
        tid = (await service.handle_thread_start({"cwd": str(workspace), "title": "New chat"}, rpc))["thread"]["id"]
        turn = f"turn-{uuid4().hex}"
        active = ActiveTurn(tid, turn, asyncio.Event())
        await run_thread_turn(session=rpc, service=service, thread_id=tid, turn_id=turn,
            params={"input": items}, active_turn=active)
        assert items == original
        assert active.initial_input_state["input"] == original
        assert active.initial_input_state["prompt"] == prompt
        record = repository.get_conversation(tid)
        user = next(row for row in record.transcript if row["role"] == "user")
        assert user["content"] == original
        assert user["display_content"] == prompt
        assert record.title == "核对😀 https://example.test/release 保留末尾 第二段 &amp; 🧭"[:48]
        assert _users(await service.handle_thread_read({"threadId": tid, "includeTurns": True}, rpc))[0]["content"] == original
        # Both transcript fallback consumers keep provider-visible text, never Python list repr.
        stripped = SimpleNamespace(id=tid, transcript=record.transcript, context_snapshot={})
        restored = build_restored_context_builder(stripped, llm=adapter, workspace_root=workspace, config=config)
        assert [message.content for message in restored._history if message.role == "user"] == [prompt]
        synthesized = _synthesize_clean_snapshot_from_transcript(record.transcript, cwd=workspace)
        assert [row["content"] for row in synthesized["history"] if row["role"] == "user"] == [prompt]
    finally:
        await service.shutdown()

    cold_repository = ConversationRepository(base_dir=store)
    cold = AppServerService(repository=cold_repository, default_workspace=workspace, llm_factory=lambda *_args, **_kwargs: adapter)
    try:
        assert _users(await cold.handle_thread_read({"threadId": tid, "includeTurns": True}, _RPC()))[0]["content"] == original
        assert _users(await cold.handle_thread_resume({"threadId": tid}, _RPC()))[0]["content"] == original
        followup = f"turn-{uuid4().hex}"
        await run_thread_turn(session=_RPC(), service=cold, thread_id=tid, turn_id=followup,
            params={"input": [{"type": "text", "text": "Owned followup"}]},
            active_turn=ActiveTurn(tid, followup, asyncio.Event()))
        # Force the actual rollback path to use its existing transcript synthesis fallback.
        cold_repository.save_context_snapshot(tid, {})
        rollback = await cold.handle_thread_rollback({"threadId": tid, "numTurns": 1}, _RPC())
        assert len(_users(rollback)) == 1
        assert _users(rollback)[0]["content"] == original
        kept = cold_repository.get_conversation(tid)
        assert [row["content"] for row in kept.context_snapshot["history"] if row["role"] == "user"] == [prompt]
        assert kept.transcript[0]["content"] == original
    finally:
        await cold.shutdown()


@pytest.mark.asyncio
async def test_suspension_and_unclaimed_recovery_keep_typed_text_in_existing_pending_input(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    adapter = _LLM()
    _configure(monkeypatch, adapter)
    repository = ConversationRepository(base_dir=tmp_path / "repository")
    service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda *_args, **_kwargs: adapter)
    items = _items()
    prompt = _parse_turn_input(items)[0]
    try:
        tid = (await service.handle_thread_start({"cwd": str(workspace)}, _RPC()))["thread"]["id"]
        turn = f"turn-{uuid4().hex}"
        active = ActiveTurn(tid, turn, asyncio.Event())
        adapter.on_request = lambda: setattr(active, "suspended", True)
        await run_thread_turn(session=_RPC(), service=service, thread_id=tid, turn_id=turn,
            params={"input": items}, active_turn=active)
        suspended = repository.get_conversation(tid).context_snapshot["app_server_suspended_turn"]
        assert suspended["pending_initial_input"]["input"] == items
        assert suspended["pending_initial_input"]["prompt"] == prompt
        assert next(row for row in repository.get_conversation(tid).transcript if row["role"] == "user")["content"] == items
        # Exercise the existing unclaimed recovery branch on a separate owned chat.
        adapter.on_request = None
        recovery_tid = (await service.handle_thread_start({"cwd": str(workspace)}, _RPC()))["thread"]["id"]
        recovery_turn = f"turn-{uuid4().hex}"
        pending = deepcopy(suspended["pending_initial_input"])
        pending.update({"already_recorded": False, "transcript_recorded": False})
        recovered_active = ActiveTurn(recovery_tid, recovery_turn, asyncio.Event())
        await run_thread_turn(session=_RPC(), service=service, thread_id=recovery_tid, turn_id=recovery_turn,
            params={"_recovery_turn": True, "_recovery_state": {"pending_initial_input": pending}},
            active_turn=recovered_active)
        recovered = repository.get_conversation(recovery_tid)
        assert next(row for row in recovered.transcript if row["role"] == "user")["content"] == items
        assert recovered_active.initial_input_state["input"] == items
        assert recovered_active.initial_input_state["prompt"] == prompt
    finally:
        await service.shutdown()


@pytest.mark.asyncio
async def test_typed_steer_keeps_original_items_through_existing_queue_and_transcript(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    adapter = _LLM()
    _configure(monkeypatch, adapter)
    repository = ConversationRepository(base_dir=tmp_path / "repository")
    service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda *_args, **_kwargs: adapter)
    rpc = _RPC()
    items = _items()
    try:
        tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
        turn = f"turn-{uuid4().hex}"
        active = ActiveTurn(tid, turn, asyncio.Event(), cwd=workspace)
        service._active_turns[(tid, turn)] = active

        async def enqueue_once():
            adapter.on_request = None
            await service.handle_turn_steer({"threadId": tid, "expectedTurnId": turn,
                "input": items, "clientUserMessageId": "owned-typed-steer"}, rpc)

        adapter.on_request = enqueue_once
        await run_thread_turn(session=rpc, service=service, thread_id=tid, turn_id=turn,
            params={"input": [{"type": "text", "text": "Initial plain input"}]}, active_turn=active)
        record = repository.get_conversation(tid)
        steered = [row for row in record.transcript if row.get("client_user_message_id") == "owned-typed-steer"]
        assert len(steered) == 1
        assert UUID(steered[0]["id"]).version == 7
        assert steered[0]["content"] == items
        assert steered[0]["display_content"] == _parse_turn_input(items)[0]
        read = await service.handle_thread_read({"threadId": tid, "includeTurns": True}, rpc)
        item = next(item for item in _users(read) if item["clientId"] == "owned-typed-steer")
        assert item["id"] == steered[0]["id"] and item["content"] == items
    finally:
        service._active_turns.clear()
        await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("interrupt_after_query", [False, True], ids=["outer-consumer", "interruption-drain"])
async def test_typed_steer_after_sdk_query_survives_outer_consumer_or_interruption_drain(
    tmp_path, monkeypatch, record_property, interrupt_after_query,
):
    import json

    from backend.agent.query_engine import QueryEngine
    from backend.sdk import SDKSession

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "repository"
    adapter = _LLM()
    _configure(monkeypatch, adapter)
    repository = ConversationRepository(base_dir=store)
    service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda *_args, **_kwargs: adapter)
    rpc = _RPC()
    items = _items()
    original = deepcopy(items)
    prompt = _parse_turn_input(items)[0]
    message_id = "owned-typed-interruption-drain" if interrupt_after_query else "owned-typed-outer-consumer"
    queries = []
    consumed = []
    drained = []
    appended = []
    setup_errors = []
    real_query = SDKSession.query
    real_append = repository.append_transcript_message
    real_setup = QueryEngine._setup_query

    try:
        tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
        turn = f"turn-{uuid4().hex}"
        active = ActiveTurn(tid, turn, asyncio.Event(), cwd=workspace)
        service._active_turns[(tid, turn)] = active
        real_pop = active.turn_input_queue.pop_steer
        real_drain = active.turn_input_queue.seal_and_drain_commands

        def observe_pop():
            item = real_pop()
            if item is not None:
                consumed.append((inspect.currentframe().f_back.f_code.co_name, deepcopy(item.original_command.data)))
            return item

        def observe_drain():
            commands = real_drain()
            drained.extend(deepcopy(command.data) for command in commands)
            return commands

        def observe_append(conversation_id, message):
            if message.get("client_user_message_id") == message_id:
                appended.append(deepcopy(message))
            return real_append(conversation_id, message)

        def observe_setup(engine, submission):
            try:
                return real_setup(engine, submission)
            except Exception as error:
                setup_errors.append(str(error.__cause__ or error))
                raise

        async def query_then_enqueue(sdk, message, **overrides):
            # Timing control only: exhaust the real SDK and QueryEngine before
            # enqueueing through the production service. No synthetic events.
            queries.append(message)
            async for event in real_query(sdk, message, **overrides):
                yield event
            if len(queries) == 1:
                assert sdk._active_query is False
                assert len(adapter.requests) == 1
                response = await service.handle_turn_steer({"threadId": tid, "expectedTurnId": turn,
                    "input": items, "clientUserMessageId": message_id}, rpc)
                assert response == {"turnId": turn}
                queued = active.turn_input_queue.snapshot()
                assert len(queued) == 1
                assert queued[0].original_command.data["input"] == original
                if interrupt_after_query:
                    active.cancel_event.set()

        monkeypatch.setattr(active.turn_input_queue, "pop_steer", observe_pop)
        monkeypatch.setattr(active.turn_input_queue, "seal_and_drain_commands", observe_drain)
        monkeypatch.setattr(repository, "append_transcript_message", observe_append)
        monkeypatch.setattr(QueryEngine, "_setup_query", observe_setup)
        monkeypatch.setattr(SDKSession, "query", query_then_enqueue)
        await run_thread_turn(session=rpc, service=service, thread_id=tid, turn_id=turn,
            params={"input": [{"type": "text", "text": "Initial plain input"}]}, active_turn=active)

        rows = [row for row in repository.get_conversation(tid).transcript if row.get("client_user_message_id") == message_id]
        cold = ConversationRepository(base_dir=store).get_conversation(tid)
        read = await service.handle_thread_read({"threadId": tid, "includeTurns": True}, rpc)
        terminal = [params["turn"] for method, params in rpc.events if method == "turn/completed"]
        record_property("branchEvidence", json.dumps({"queries": queries,
            "providerRequests": len(adapter.requests), "consumed": consumed, "drained": drained,
            "appended": appended, "persistedRows": rows,
            "coldRows": [row for row in cold.transcript if row.get("client_user_message_id") == message_id],
            "readItems": [item for item in _users(read) if item["clientId"] == message_id],
            "terminalStatuses": [turn["status"] for turn in terminal], "setupErrors": setup_errors}, ensure_ascii=False))
        assert items == original
        assert len(rows) == 1
        assert rows[0]["content"] == original
        assert rows[0]["display_content"] == prompt
        # The existing public projection omits pending_input_preserved, so
        # prove that branch at the real append call and retained text on disk.
        assert len(appended) == 1
        assert appended[0].get("pending_input_preserved", False) is interrupt_after_query
        assert next(row for row in cold.transcript if row["id"] == rows[0]["id"]) == rows[0]
        item = next(item for item in _users(read) if item["clientId"] == message_id)
        assert item["id"] == rows[0]["id"] and item["content"] == original
        if interrupt_after_query:
            assert item["id"] == message_id  # unconsumed input retains its durable queue identity
        else:
            assert UUID(item["id"]).version == 7

        if interrupt_after_query:
            assert queries == ["Initial plain input"]
            assert len(adapter.requests) == 1
            assert consumed == []
            assert len(drained) == 1 and drained[0]["input"] == original
            expected_status = "interrupted"
        else:
            assert queries == ["Initial plain input", prompt]
            assert len(adapter.requests) == 2, setup_errors
            assert len(consumed) == 1 and consumed[0][0] == "run_thread_turn"
            assert consumed[0][1]["input"] == original
            assert drained == []
            expected_status = "completed"
        assert len(terminal) == 1 and terminal[0]["status"] == expected_status
    finally:
        service._active_turns.clear()
        await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("pre_cancelled", [False, True])
async def test_suspend_service_fallback_keeps_typed_unclaimed_input_after_task_cancel(tmp_path, monkeypatch, pre_cancelled):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    adapter = _LLM()
    _configure(monkeypatch, adapter)
    store = tmp_path / "repository"
    repository = ConversationRepository(base_dir=store)
    service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda *_args, **_kwargs: adapter)
    rpc = _RPC()
    started = asyncio.Event()
    blocked = asyncio.Event()
    items = _items()
    flushes = []

    async def owned_task_without_turn_finalizer():
        started.set()
        await blocked.wait()

    try:
        tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
        turn = f"turn-{uuid4().hex}"
        active = ActiveTurn(tid, turn, asyncio.Event(), cwd=workspace)
        active.initial_input_state = {"input": deepcopy(items), "prompt": _parse_turn_input(items)[0],
            "already_recorded": False, "transcript_recorded": False, "cwd": str(workspace)}

        async def flush_existing_snapshot():
            flushes.append(True)
            repository.save_context_snapshot(tid, {})

        active.flush_persistence = flush_existing_snapshot
        active.task = asyncio.create_task(owned_task_without_turn_finalizer())
        service._active_turns[(tid, turn)] = active
        await started.wait()
        if pre_cancelled:
            active.cancel_event.set()
        result = await service.suspend_turn_and_shutdown(tid, session=rpc, graceful_timeout=0.1)
        assert result == {"status": "suspended", "turnId": turn}
        assert active.task.cancelled()
        assert flushes == [True]
        pending = repository.get_conversation(tid).context_snapshot["app_server_suspended_turn"]["pending_initial_input"]
        assert pending["input"] == items
        assert pending["prompt"] == _parse_turn_input(items)[0]
        assert pending["already_recorded"] is False
        assert pending["transcript_recorded"] is False
        cold = ConversationRepository(base_dir=store).get_conversation(tid)
        assert cold.context_snapshot["app_server_suspended_turn"]["pending_initial_input"] == pending
        assert [method for method, _ in rpc.events if method == "thread/shutdownComplete"] == ["thread/shutdownComplete"]
    finally:
        if 'active' in locals() and active.task is not None and not active.task.done():
            active.task.cancel()
            await asyncio.gather(active.task, return_exceptions=True)
        service._active_turns.clear()
        await service.shutdown()


@pytest.mark.asyncio
async def test_suspend_pre_cancel_flush_failure_preserves_running_typed_input(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    adapter = _LLM()
    _configure(monkeypatch, adapter)
    repository = ConversationRepository(base_dir=tmp_path / "repository")
    service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda *_args, **_kwargs: adapter)
    rpc = _RPC()
    started = asyncio.Event()
    blocked = asyncio.Event()

    async def owned_task():
        started.set()
        await blocked.wait()

    try:
        tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
        turn = f"turn-{uuid4().hex}"
        active = ActiveTurn(tid, turn, asyncio.Event(), cwd=workspace)
        active.initial_input_state = {"input": _items(), "prompt": _parse_turn_input(_items())[0]}

        async def failed_flush():
            raise OSError("Owned flush failure")

        active.flush_persistence = failed_flush
        active.task = asyncio.create_task(owned_task())
        service._active_turns[(tid, turn)] = active
        await started.wait()
        with pytest.raises(OSError, match="Owned flush failure"):
            await service.suspend_turn_and_shutdown(tid, session=rpc, graceful_timeout=0.1)
        assert active.suspended is False
        assert active.cancel_event.is_set() is False
        assert active.task.done() is False
        assert active.initial_input_state["input"] == _items()
        assert "app_server_suspended_turn" not in repository.get_conversation(tid).context_snapshot
        assert not any(method == "thread/shutdownComplete" for method, _ in rpc.events)
    finally:
        if 'active' in locals() and active.task is not None:
            active.task.cancel()
            await asyncio.gather(active.task, return_exceptions=True)
        service._active_turns.clear()
        await service.shutdown()
