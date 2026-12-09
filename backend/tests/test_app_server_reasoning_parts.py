"""Provider part indices survive SDK, app-server streaming and cold history."""
from __future__ import annotations

import asyncio
from copy import deepcopy
from uuid import uuid4

import pytest

from backend.agent.message import AgentEvent
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import ActiveTurn, run_thread_turn
from backend.config import AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.conversations.public_projection import project_public_transcript
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType
from backend.tools.registry import ToolRegistry


class _PartsLLM(LLMAdapter):
    def __init__(self, kind: str, indices: tuple[int, ...]) -> None:
        self.model = "reasoning-parts-fixture"
        self.provider = "custom"
        self.kind = kind
        self.indices = indices
        self.request_count = 0
        self.after_reasoning = None

    async def stream_chat(self, messages, tools=None, **kwargs):
        self.request_count += 1
        for index, delta in zip(self.indices, ("first ", "second ", "part", "part")):
            yield StreamEvent(
                type=StreamEventType.THINKING_CHUNK,
                content=delta,
                raw={"provider_reasoning_type": self.kind},
                item_id="reasoning-owner",
                content_index=index,
                content_kind="thinking",
                lifecycle="delta",
            )
        if self.after_reasoning is not None:
            await self.after_reasoning()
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


def _reasoning_items(payload):
    return [
        item
        for turn in payload["thread"]["turns"]
        for item in turn["items"]
        if item["type"] == "reasoning"
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("kind,field,indices,expected", [
    ("reasoning_summary_text", "summary", (0, 1, 0, 1), ["first part", "second part"]),
    ("reasoning_content", "content", (0, 1, 0, 1), ["first part", "second part"]),
    ("reasoning_summary_text", "summary", (2, 0, 2, 0), ["second part", "", "first part"]),
    ("reasoning_content", "content", (2, 0, 2, 0), ["second part", "", "first part"]),
])
async def test_provider_reasoning_parts_match_stream_completed_and_cold_history(
    tmp_path, monkeypatch, kind, field, indices, expected,
):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "repository"
    adapter = _PartsLLM(kind, indices)
    config = AppConfig(llm=LLMSettings(api_key="", model=adapter.model, provider="custom"))
    monkeypatch.setattr("backend.config.load_config", lambda **_: config)
    # Reasoning runs through the real SDK and provider event projector. Only
    # unrelated tool registration and the provider input are controlled.
    monkeypatch.setattr("backend.services.tool_registry_factory.build_tool_registry", lambda *_, **__: ToolRegistry())
    repository = ConversationRepository(base_dir=store)
    service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda *_args, **_kwargs: adapter)
    rpc = _RPC()
    try:
        tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
        turn_id = f"turn-{uuid4().hex}"
        active = ActiveTurn(tid, turn_id, asyncio.Event())
        expected_item = {"id": "reasoning-owner", "type": "reasoning", "summary": [], "content": []}
        expected_item[field] = expected
        partial_items = []

        async def inspect_open_item():
            await active.flush_persistence()
            read = await service.handle_thread_read({"threadId": tid, "includeTurns": True}, rpc)
            partial_items.extend(_reasoning_items(read))

        adapter.after_reasoning = inspect_open_item
        await run_thread_turn(session=rpc, service=service, thread_id=tid, turn_id=turn_id,
            params={"input": [{"type": "text", "text": "Check reasoning parts"}]},
            active_turn=active)
        assert adapter.request_count == 1, rpc.events
        assert partial_items == [expected_item]
        method = "item/reasoning/summaryTextDelta" if field == "summary" else "item/reasoning/textDelta"
        index_field = "summaryIndex" if field == "summary" else "contentIndex"
        deltas = [params for event_method, params in rpc.events if event_method == method]
        assert [delta[index_field] for delta in deltas] == list(indices)
        assert [delta["delta"] for delta in deltas] == ["first ", "second ", "part", "part"]
        assert all(delta["itemId"] == "reasoning-owner" and delta["threadId"] == tid and delta["turnId"] == turn_id for delta in deltas)
        completed = [params["item"] for method, params in rpc.events if method == "item/completed" and params["item"]["type"] == "reasoning"]
        assert len(completed) == 1
        assert {key: completed[0][key] for key in expected_item} == expected_item
        if field == "summary":
            parts = [params["summaryIndex"] for method, params in rpc.events if method == "item/reasoning/summaryPartAdded"]
            assert parts == list(range(len(expected)))
        read = await service.handle_thread_read({"threadId": tid, "includeTurns": True}, rpc)
        assert _reasoning_items(read) == [expected_item]
    finally:
        await service.shutdown()

    # New owners read the disk record, so memory-only agreement cannot pass.
    reopened = AppServerService(repository=ConversationRepository(base_dir=store), default_workspace=workspace, llm_factory=lambda *_args, **_kwargs: adapter)
    try:
        read = await reopened.handle_thread_read({"threadId": tid, "includeTurns": True}, _RPC())
        assert _reasoning_items(read) == [expected_item]
        resumed = await reopened.handle_thread_resume({"threadId": tid}, _RPC())
        assert _reasoning_items(resumed) == [expected_item]
    finally:
        await reopened.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("block_order", [
    ("reason-before", "call-one", "reason-after"),
    ("call-one", "reason-after"),
    ("reason-before", "call-one", "reason-after", "call-two", "reason-last"),
])
async def test_interleaved_typed_reasoning_keeps_persisted_block_order_across_history_consumers(
    tmp_path, block_order,
):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "repository"
    repository = ConversationRepository(base_dir=store)
    service = AppServerService(repository=repository, default_workspace=workspace)
    rpc = _RPC()
    turn_id = "turn-interleaved"
    tid = ""
    try:
        tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
        repository.upsert_transcript_message(tid, {"id": "user", "role": "user", "content": "Inspect order",
            "turn_id": turn_id, "startedAtMs": 1_700_000_001_000})

        async def assert_history(owner, expected_ids, expected_reasoning, status):
            read = await owner.handle_thread_read({"threadId": tid, "includeTurns": True}, _RPC())
            resumed = await owner.handle_thread_resume({"threadId": tid}, _RPC())
            listed = await owner.handle_thread_turns_list({"threadId": tid, "itemsView": "full"}, _RPC())
            expected_items = read["thread"]["turns"][0]["items"]
            for turns in (read["thread"]["turns"], resumed["thread"]["turns"], listed["data"]):
                assert len(turns) == 1
                assert turns[0]["status"] == status
                assert [item["id"] for item in turns[0]["items"]] == expected_ids
                assert turns[0]["items"] == expected_items
            assert _reasoning_items(read) == expected_reasoning
            for item in expected_items:
                if item["id"].startswith("call-"):
                    assert item["aggregatedOutput"] == f"Canonical {item['id']}"

            # Exercise the entries consumer and opaque cursor, not just the
            # turn array: each item must retain its own payload and timestamps.
            entries = []
            cursor = None
            while True:
                params = {"threadId": tid, "turnId": turn_id, "limit": 2}
                if cursor is not None:
                    params["cursor"] = cursor
                page = await owner.handle_thread_items_list(params, _RPC())
                entries.extend(page["data"])
                cursor = page["nextCursor"]
                if cursor is None:
                    break
            assert [entry["item"] for entry in entries] == expected_items
            for entry in entries:
                if entry["item"]["id"].startswith("call-"):
                    assert (entry["startedAtMs"], entry["completedAtMs"]) == (1_700_000_002_000, 1_700_000_003_000)
            reverse = await owner.handle_thread_items_list(
                {"threadId": tid, "turnId": turn_id, "sortDirection": "desc"}, _RPC())
            assert [entry["item"]["id"] for entry in reverse["data"]] == expected_ids[::-1]
            anchored = await owner.handle_thread_items_list({"threadId": tid, "turnId": turn_id,
                "cursor": {"type": "item", "itemId": "call-one"}}, _RPC())
            assert [entry["item"]["id"] for entry in anchored["data"]] == expected_ids[expected_ids.index("call-one") + 1:]

        # Both snapshots use the production repository upsert/sanitizer. This
        # contract covers explicit stored chronology; it does not fabricate
        # stream events or claim that the writer supports arbitrary interleaving.
        for terminal in ("partial", "completed"):
            expected_reasoning = [{"id": item_id, "type": "reasoning", "summary": [f"{item_id} {terminal}"],
                "content": ["", f"Content {terminal}"]} for item_id in block_order if item_id.startswith("reason-")]
            reasoning_by_id = {item["id"]: item for item in expected_reasoning}
            canonical_calls = [{"id": item_id, "name": "run_command", "args": {"command": f"echo {item_id}"},
                "status": "completed", "summary": f"Canonical {item_id}", "startedAtMs": 1_700_000_002_000,
                "completedAtMs": 1_700_000_003_000} for item_id in reversed(block_order) if item_id.startswith("call-")]
            blocks = [{"type": "thread_item", "item": deepcopy(reasoning_by_id[item_id])}
                if item_id.startswith("reason-") else {"type": "tool_call", "record": {
                    "id": item_id, "name": "run_command", "args": {"command": "wrong duplicate"},
                    "status": "failed", "summary": "Wrong duplicate"}} for item_id in block_order]
            # Existing stable-ID rules keep the first block position and the
            # top-level canonical tool record when duplicate copies occur later.
            blocks.extend([{"type": "tool_call", "record": deepcopy(blocks[block_order.index("call-one")]["record"])},
                {"type": "thread_item", "item": {"id": expected_reasoning[0]["id"], "type": "reasoning",
                    "summary": ["Wrong duplicate"], "content": []}}])
            repository.upsert_transcript_message(tid, {"id": "assistant", "role": "assistant",
                "content": "Accepted answer" if terminal == "completed" else "", "turn_id": turn_id,
                "terminal_status": terminal, "startedAtMs": 1_700_000_001_500,
                "completedAtMs": 1_700_000_004_000 if terminal == "completed" else None,
                "tool_calls": canonical_calls, "blocks": blocks})
            expected_ids = ["user", *block_order, *(["assistant"] if terminal == "completed" else [])]
            active_key = (tid, turn_id)
            if terminal == "partial":
                service._active_turns[active_key] = ActiveTurn(tid, turn_id, asyncio.Event())
            else:
                service._active_turns.pop(active_key, None)
            await assert_history(service, expected_ids, expected_reasoning,
                "inProgress" if terminal == "partial" else "completed")
            cold = AppServerService(repository=ConversationRepository(base_dir=store), default_workspace=workspace)
            try:
                await assert_history(cold, expected_ids, expected_reasoning,
                    "interrupted" if terminal == "partial" else "completed")
            finally:
                await cold.shutdown()
    finally:
        service._active_turns.pop((tid, turn_id), None)
        await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["content_index", "summary_index"])
@pytest.mark.parametrize("index", [-1, True, 9_007_199_254_740_992])
async def test_invalid_sdk_reasoning_index_does_not_mutate_or_fail_the_turn(tmp_path, monkeypatch, field, index):
    class SDK:
        async def query(self, prompt, **kwargs):
            # A custom SDK event bypasses the ordinary thinking_chunk factory,
            # whose non-negative safe-integer contract must still hold here.
            yield AgentEvent(type="thinking_delta", data={
                "content": "Rejected part", "item_id": "invalid-reasoning", field: index,
                "provider_reasoning_type": "reasoning_summary_text" if field == "summary_index" else "reasoning_content",
            })
            yield AgentEvent.agent_message_delta("Accepted answer", item_id="reply")
            yield AgentEvent.done(status="completed")

        async def aclose(self):
            pass

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repository = ConversationRepository(base_dir=tmp_path / "repository")
    config = AppConfig(llm=LLMSettings(api_key=""))
    monkeypatch.setattr("backend.config.load_config", lambda **_: config)
    monkeypatch.setattr("backend.sdk.create_session", lambda **_: SDK())
    monkeypatch.setattr("backend.services.tool_registry_factory.build_tool_registry", lambda *_, **__: ToolRegistry())
    service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda *_args, **_kwargs: object())
    rpc = _RPC()
    try:
        tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
        turn_id = f"turn-{uuid4().hex}"
        await run_thread_turn(session=rpc, service=service, thread_id=tid, turn_id=turn_id,
            params={"input": [{"type": "text", "text": "Check invalid part"}]},
            active_turn=ActiveTurn(tid, turn_id, asyncio.Event()))
        assert not [method for method, _ in rpc.events if method.startswith("item/reasoning/")]
        completed = [params["turn"] for method, params in rpc.events if method == "turn/completed"]
        assert len(completed) == 1
        assert completed[0]["status"] == "completed"
        assert not [item for item in completed[0]["items"] if item["type"] == "reasoning"]
        read = await service.handle_thread_read({"threadId": tid, "includeTurns": True}, rpc)
        assert _reasoning_items(read) == []
        assert repository.get_conversation(tid).transcript[-1]["content"] == "Accepted answer"
    finally:
        await service.shutdown()


def test_typed_reasoning_projection_preserves_duplicate_and_empty_parts():
    item = {"id": "reasoning-owner", "type": "reasoning", "summary": ["same", "", "same"],
        "content": ["", "content", "content"], "unregistered_metadata": {"value": "omit"}}
    projected = project_public_transcript([{"id": "assistant", "role": "assistant", "content": "",
        "blocks": [{"type": "thread_item", "item": item}]}])
    assert projected[0]["blocks"] == [{"type": "thread_item", "item": {
        key: item[key] for key in ("id", "type", "summary", "content")
    }}]


def test_typed_reasoning_projection_preserves_a_valid_sparse_part_beyond_the_generic_json_limit():
    parts = [""] * 4_096 + ["Last native part"]
    item = {"id": "reasoning-owner", "type": "reasoning", "summary": parts, "content": []}
    projected = project_public_transcript([{"id": "assistant", "role": "assistant", "content": "",
        "blocks": [{"type": "thread_item", "item": item}]}])
    assert projected[0]["blocks"] == [{"type": "thread_item", "item": item}]


@pytest.mark.asyncio
@pytest.mark.parametrize("typed", [False, True])
async def test_typed_reasoning_suppresses_only_legacy_duplicates(tmp_path, typed):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "repository"
    repository = ConversationRepository(base_dir=store)
    service = AppServerService(repository=repository, default_workspace=workspace)
    rpc = _RPC()
    try:
        tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
        blocks = [{"type": "thinking", "content": "Legacy reasoning"}]
        expected = {"id": "assistant_reason_0", "type": "reasoning", "summary": [], "content": ["Legacy reasoning"]}
        if typed:
            expected = {"id": "reasoning-owner", "type": "reasoning", "summary": ["Canonical summary"], "content": ["Canonical content"]}
            blocks.append({"type": "thread_item", "item": expected})
        repository.upsert_transcript_message(tid, {"id": "assistant", "role": "assistant", "content": "Accepted answer",
            "thinking": "Legacy reasoning", "blocks": blocks})
    finally:
        await service.shutdown()
    reopened = AppServerService(repository=ConversationRepository(base_dir=store), default_workspace=workspace)
    try:
        read = await reopened.handle_thread_read({"threadId": tid, "includeTurns": True}, _RPC())
        assert _reasoning_items(read) == [expected]
    finally:
        await reopened.shutdown()
