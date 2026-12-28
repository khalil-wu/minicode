"""Codex 37103d7f thread_processor.rs::resume_thread_from_history over the desktop RPC."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_fork_lineage import _server, _turn
from backend.tests.app_server.test_app_server_message_phase import _desktop_socket, _isolate_settings_env
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _PromptCapturingLLM, _RpcHarness
from backend.tests.app_server.test_app_server_responses_metadata import _responses_socket, _turn_metadata
from backend.tests.app_server.test_app_server_websocket_retry import _run_turn


def _history(question="Supplied question."):
    return [
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": question}]},
        {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Supplied answer."}],
         "phase": "final_answer"},
    ]


@pytest.mark.asyncio
async def test_supplied_history_runs_in_a_fresh_session_and_both_threads_survive_restart(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    async with _responses_socket(settings, workspace) as bodies:
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            parent = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            assert (await _run_turn(rpc, receive, parent, "Parent question."))["status"] == "completed"
            source = (await rpc("thread/fork", threadId=parent, excludeTurns=True,
                                threadSource="source-label", shallow=True, sandbox="read-only"))["thread"]
            sid = source["id"]
            assert (await _run_turn(rpc, receive, sid, "Source question."))["status"] == "completed"
        before = ConversationRepository(store).get_conversation(sid)
        old_journal = Path(source["path"]).read_bytes()
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            fresh = await rpc("thread/resume", threadId=sid, history=_history(), cwd=str(workspace),
                              threadSource="ignored", excludeTurns=True, initialTurnsPage={"limit": 4},
                              approvalPolicy="never", sandbox="workspace-write", modelProvider="phase_fixture")
            row = fresh["thread"]
            tid = row["id"]
            assert tid == row["sessionId"] and tid not in (sid, parent)
            assert all(row[k] is None for k in ("threadSource", "forkedFromId", "parentThreadId", "attachedToThreadId"))
            assert row["historyMode"] == "paginated" and row["preview"] == "Supplied question."
            assert row["turns"] == [] and fresh["initialTurnsPage"] == {"data": [], "nextCursor": None, "backwardsCursor": None}
            assert fresh["approvalPolicy"] == "never" and fresh["sandbox"]["type"] == "workspaceWrite"
            assert not any(e.get("method") == "thread/started" for e in events)
            assert (await rpc("thread/loaded/list"))["data"] == [tid]
            assert row["path"] != source["path"] and Path(row["path"]).is_file()
            assert (await rpc("getConversationSummary", conversationId=tid))["summary"]["preview"] == ""
            observed = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]
            assert observed["preview"] == "" and observed["turns"] == []
            assert (await _run_turn(rpc, receive, tid, "New question."))["status"] == "completed"
        assert ConversationRepository(store).get_conversation(sid) == before
        assert Path(source["path"]).read_bytes() == old_journal
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            restored = (await rpc("thread/resume", threadId=tid))["thread"]
            assert restored["id"] == tid and restored["preview"] == "New question."
            assert restored["forkedFromId"] is None and len(restored["turns"]) == 1
            assert (await _run_turn(rpc, receive, tid, "Resume import."))["status"] == "completed"
            original = (await rpc("thread/resume", threadId=sid))["thread"]
            assert original["id"] == sid and original["forkedFromId"] == parent
            assert original["threadSource"] == "source-label" and len(original["turns"]) == 2
            assert (await _run_turn(rpc, receive, sid, "Resume source."))["status"] == "completed"
    assert len(bodies) == 10
    for i, body in enumerate(bodies[4:], 4):
        active = tid if i < 8 else sid
        meta = _turn_metadata(body, active, None if active == tid else "source-label", prewarm=i % 2 == 0)
        assert body["prompt_cache_key"] == active
        assert meta["history_initialization"] == ("supplied_history" if i < 6 else "cold_resume")
        assert meta.get("forked_from_thread_id") == (parent if active == sid else None)
    for actual in (bodies[5], bodies[7]):
        content = str(actual["input"])
        assert "Parent question." not in content and "Source question." not in content
        assert content.count("Supplied question.") == content.count("Supplied answer.") == 1
        assert content.index("Supplied question.") < content.index("Supplied answer.") < content.index("New question.")
    original = str(bodies[9]["input"])
    assert "Parent question." in original and "Source question." in original
    assert "Supplied question." not in original and "New question." not in original


@pytest.mark.asyncio
async def test_failed_history_resume_does_not_write_or_load_the_source(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    async with _server(tmp_path) as rpc:
        tid = (await rpc.rpc(2, "thread/start", {}))["thread"]["id"]
        await _turn(rpc, 3, tid, "Source.")
        for i, history in enumerate(([], _history()), 4):
            reply = await rpc.rpc_raw(i, "thread/resume", {"threadId": tid, "history": history})
            assert reply["error"] == {"code": -32600, "message": f"cannot resume thread {tid} with history while it is already running"}
    store = tmp_path / "store"
    original = ConversationRepository(store).get_conversation(tid)
    async with _server(tmp_path) as rpc:
        for i, (value, expected) in enumerate((
            ([], "history must not be empty"),
            ({}, "Invalid request: invalid type: map, expected a sequence"),
            ([{}], "Invalid request: missing field `type`"),
            (["bad"], 'Invalid request: invalid type: string "bad", expected internally tagged enum ResponseItem'),
            ([{"type": "message"}], "Invalid request: missing field `role`"),
            ([{"type": "message", "role": "user"}], "Invalid request: missing field `content`"),
            ([{"type": "message", "role": "user", "content": "plain"}], 'Invalid request: invalid type: string "plain", expected a sequence'),
            ([{"type": "function_call"}], "Invalid request: missing field `name`"),
            ([{"type": "function_call_output"}], "Invalid request: missing field `output`"),
            ([{"type": "custom_tool_call"}], "Invalid request: missing field `call_id`"),
            ([{"type": "custom_tool_call_output"}], "Invalid request: missing field `call_id`"),
            ([{"type": "reasoning"}], "Invalid request: missing field `summary`"),
        ), 2):
            reply = await rpc.rpc_raw(i, "thread/resume", {"threadId": tid, "history": value})
            assert reply["error"] == {"code": -32600, "message": expected}
        invalid = await rpc.rpc_raw(20, "thread/resume", {"threadId": tid, "history": _history(), "modelProvider": "missing"})
        assert invalid["error"]["code"] == -32600
        assert (await rpc.rpc(21, "thread/loaded/list", {}))["data"] == []
        assert not any(e.get("method") in ("thread/started", "turn/started") for e in rpc.transport.all_messages)
    repo = ConversationRepository(store)
    assert [row.id for row in repo.list_conversations()] == [tid]
    assert repo.get_conversation(tid) == original


@pytest.mark.asyncio
@pytest.mark.parametrize("target", ["", "not-a-valid-thread-id"])
async def test_concurrent_supplied_histories_ignore_an_unused_target(tmp_path, monkeypatch, target):
    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "store")
    service = AppServerService(repository=repo, default_workspace=tmp_path, llm_factory=lambda _: _PromptCapturingLLM([]))
    clients = [_RpcHarness(service) for _ in range(2)]
    try:
        await asyncio.gather(*(rpc.init() for rpc in clients))
        rows = await asyncio.gather(*(rpc.rpc(2, "thread/resume", {"threadId": target, "history": _history(text),
            "modelProvider": "openai", "model": "gpt-5.4"}) for rpc, text in zip(clients, ("One", "Two"))))
        assert len({r["thread"]["id"] for r in rows}) == 2
        for row, text in zip(rows, ("One", "Two"), strict=True):
            assert row["thread"]["preview"] == text and row["thread"]["turns"] == []
            record = repo.get_conversation(row["thread"]["id"])
            assert not record.parent_conversation_id and record.context_snapshot["history"][0]["content"] == text
    finally:
        await asyncio.gather(*(rpc.close() for rpc in clients))
        await service.shutdown()


@pytest.mark.asyncio
async def test_history_is_decoded_then_gated_before_accessing_thread_state(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "store")
    service = AppServerService(repository=repo, default_workspace=tmp_path, llm_factory=lambda _: _PromptCapturingLLM([]))
    rpc = _RpcHarness(service)
    try:
        await rpc.rpc(1, "initialize", {"clientInfo": {"name": "fixture", "version": "1"},
                                       "capabilities": {"experimentalApi": False}})
        await rpc.rpc(2, "initialized", {})
        tid = (await rpc.rpc(3, "thread/start", {}))["thread"]["id"]
        gate = "thread/resume.history requires experimentalApi capability"
        for index, (history, options, reason) in enumerate((
            (_history(), {}, gate), ([], {}, gate), (_history(), {"initialTurnsPage": {}}, gate),
            ([{}], {}, "Invalid request: missing field `type`"),
            ("invalid", {}, 'Invalid request: invalid type: string "invalid", expected a sequence'),
            ([{"type": "message", "role": "user", "content": [{"type": "input_image"}]}], {},
             "Invalid request: data did not match any variant of untagged enum ImageReference"),
            ([{"type": "message", "role": "user", "content": [{"type": "input_text"}]}], {},
             "Invalid request: missing field `text`"),
        ), 4):
            reply = await rpc.rpc_raw(index, "thread/resume", {"threadId": tid, "history": history, **options})
            assert reply["error"] == {"code": -32600, "message": reason}
        assert (await rpc.rpc(20, "thread/resume", {"threadId": tid, "history": None}))["thread"]["id"] == tid
        assert [row.id for row in repo.list_conversations()] == [tid]
    finally:
        await rpc.close()
        await service.shutdown()


@pytest.mark.asyncio
async def test_supplied_history_preserves_ordered_user_and_tool_content_across_restart(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    items = [
        {"type": "message", "role": "developer", "id": "msg_developer",
         "content": [{"type": "input_text", "text": "From developer."}]},
        {"type": "message", "role": "user", "id": "msg_frozen_user", "content": [
            {"type": "input_text", "text": "First part."},
            {"type": "input_image", "file_id": "file-local-fixture"},
            {"type": "input_text", "text": "After the picture."},
        ]},
        {"type": "function_call", "name": "fixture_local", "id": "fc_example", "arguments": "{}", "call_id": "example"},
        {"type": "function_call_output", "id": "fco_example", "call_id": "example", "output": [
            {"type": "input_text", "text": "From a supplied tool."},
            {"type": "input_image", "file_id": "file-tool-fixture"},
        ]},
    ]
    async with _responses_socket(settings, workspace) as requests:
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            unknown = {"type": "unknown", "role": "user", "content": "Not a user message."}
            supplied = await rpc("thread/resume", threadId="", history=[*items, unknown], cwd=str(workspace),
                                 modelProvider="phase_fixture")
            assert supplied["thread"]["preview"] == "First part.After the picture."
            tid = supplied["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid, "Continue here."))["status"] == "completed"
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            restored = await rpc("thread/resume", threadId=tid)
            assert "file-tool-fixture" not in str(restored["thread"]["turns"])
            assert (await _run_turn(rpc, receive, tid, "After restart."))["status"] == "completed"
    warmup, initial, cold, resumed = requests
    for body in (warmup, cold):
        assert "file-local-fixture" not in str(body["input"])
    for body in (initial, resumed):
        assert "Not a user message." not in str(body["input"])
        ids = {item["id"] for item in items}
        original = [item for item in body["input"] if item.get("id") in ids]
        assert original == items
        assert str(body["input"]).count("First part.") == str(body["input"]).count("From a supplied tool.") == 1


@pytest.mark.asyncio
async def test_history_retention_charges_native_items_once_and_bounds_compacted_text():
    from backend.agent.compaction import retain_user_inputs
    from backend.agent.context import ContextBuilder
    from backend.app_server.service import _decode_resume_history_items, _supplied_history_preview
    from backend.llm.base import estimate_llm_message_tokens, estimate_responses_item_tokens
    from backend.llm.compaction_v2 import retained_input
    from backend.llm.openai_adapter import OpenAIAdapter
    from backend.tests.compaction.test_native_compaction_v2 import settings

    media = {"type": "input_image", "file_id": "file-local-fixture"}
    image = {"type": "message", "role": "user", "content": [media]}
    rich = {"type": "message", "role": "user", "content": [
        {"type": "input_text", "text": "Long history. " * 200}, media,
    ]}
    assert _supplied_history_preview([image]) == "[Image]"
    assert _supplied_history_preview([{**image, "content": [{"type": "input_audio", "file_id": "f"}]}]) == "[Audio]"
    assert _supplied_history_preview(_history("Context ## My request for Codex:  actual request  ")) == "actual request"
    messages = ContextBuilder.deserialize_snapshot_history(_decode_resume_history_items([image, rich]))
    assert estimate_llm_message_tokens(messages[1]) == estimate_responses_item_tokens(rich)
    adapter = OpenAIAdapter(settings())
    try:
        assert retained_input(adapter, messages) == [image, rich]
        [bounded] = retain_user_inputs(messages, 100)
        [item] = adapter._build_responses_input([bounded])
        assert item["content"] == [{"type": "input_text", "text": bounded.content}]
        assert "tokens truncated" in bounded.content and "file-local-fixture" not in str(item)
        assert adapter._build_responses_input(messages) == [image, rich]
    finally:
        await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("config, requested, expected", [
    ({}, None, "v1"),
    ({}, "v2", "v2"),
    ({"agents": {"enabled": False}}, "v2", "disabled"),
    ({"features": {"multi_agent_v2": True}}, "v1", "v2"),
], ids=["unversioned-history", "explicit", "disabled", "v2-feature"])
async def test_supplied_history_selects_version_before_its_first_turn(tmp_path, monkeypatch, config, requested, expected):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    settings.write_text(json.dumps(config))
    repo = ConversationRepository(tmp_path / "store")
    source = repo.create_conversation(workspace_root=str(tmp_path), context_snapshot={"multi_agent_version": "v2"})
    params = {"threadId": source.id, "history": _history()}
    if requested is not None:
        params["multiAgentVersion"] = requested
    async with _server(tmp_path) as rpc:
        tid = (await rpc.rpc(2, "thread/resume", params))["thread"]["id"]
        assert tid != source.id and repo.get_conversation(tid).context_snapshot["multi_agent_version"] == expected
        assert source.id not in (await rpc.rpc(3, "thread/loaded/list", {}))["data"]
    settings.write_text("{}")
    async with _server(tmp_path) as rpc:
        await rpc.rpc(2, "thread/resume", {"threadId": tid})
        await _turn(rpc, 3, tid, "Continue imported history.")
    assert repo.get_conversation(tid).context_snapshot["reference_context_item"]["multi_agent_version"] == expected
