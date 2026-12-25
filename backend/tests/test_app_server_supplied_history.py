"""Codex 37103d7f thread_processor.rs::resume_thread_from_history over the desktop RPC."""
from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.tests.test_app_server_fork_lineage import _server, _turn
from backend.tests.test_app_server_message_phase import _desktop_socket, _isolate_settings_env
from backend.tests.test_app_server_prompt_and_shell_lifecycle import _PromptCapturingLLM, _RpcHarness
from backend.tests.test_app_server_responses_metadata import _responses_socket, _turn_metadata
from backend.tests.test_app_server_websocket_retry import _run_turn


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
