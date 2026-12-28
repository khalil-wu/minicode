"""Codex thread-store/local/thread_history/realtime.rs paginates backwards across turn boundaries."""
from __future__ import annotations

import json

import pytest

from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_fork_lineage import _server, _turn
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env


@pytest.mark.asyncio
async def test_timeline_boundaries_stable_cursors_and_attached_history(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    method = "thread/timeline/list"
    async with _server(tmp_path) as rpc:
        tid = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        params = {"threadId": tid}
        assert (await rpc.rpc_raw(3, method, params))["error"]["code"] == -32601
        await _turn(rpc, 4, tid, "Timeline first")
        initial = (await rpc.rpc(5, method, params))["data"]
        assert [entry["type"] for entry in initial] == ["turnStarted", "item", "item", "turnCompleted"]
        terminal = (await rpc.wait_for_notification("turn/completed"))["params"]["turn"]
        assert initial[-1]["turnId"] == terminal["id"]
        for field in ("startedAt", "completedAt", "durationMs", "status", "error"):
            assert initial[-1][field] == terminal[field]
        assert initial[0]["startedAt"] == terminal["startedAt"]
        assert initial[1]["item"]["type"] == "userMessage"
        assert initial[2]["item"]["type"] == "agentMessage"
        for row in initial[1:3]:
            item = row["item"]
            assert item["completedAtMs"] >= item["startedAtMs"] > 0
        last = await rpc.rpc(6, method, {**params, "limit": 0})
        assert last["data"] == initial[-1:]
        cursor = last["nextCursor"]
        assert json.loads(cursor) == {"threadId": tid, "position": initial[-1]["position"], "kind": 3, "id": terminal["id"]}
        await _turn(rpc, 7, tid, "Timeline second")
        assert (await rpc.rpc(8, method, {**params, "cursor": cursor}))["data"] == initial[:-1]
        for i, raw in enumerate(("1", "bad", "", "{}", json.dumps({**json.loads(cursor), "position": -1}))):
            response = await rpc.rpc_raw(10 + i, method, {**params, "cursor": raw})
            assert response["error"] == {"code": -32600, "message": "invalid thread timeline cursor"}
        for i, limit in enumerate((-1, True, 2**32)):
            assert (await rpc.rpc_raw(16 + i, method, {**params, "limit": limit}))["error"]["code"] == -32600
        child = (await rpc.rpc(20, "thread/fork", {**params, "attachToSource": True}))["thread"]["id"]
        assert (await rpc.rpc(21, method, {"threadId": child}))["data"] == []
        cross = await rpc.rpc_raw(22, method, {"threadId": child, "cursor": cursor})
        assert cross["error"] == {"code": -32600, "message": "thread timeline cursor belongs to another thread"}
        await _turn(rpc, 23, child, "Attached timeline")
        visible = (await rpc.rpc(24, method, {"threadId": child}))["data"]
        assert len(visible) == 4 and "Timeline first" not in str(visible)
        assert visible[1]["item"]["content"][0]["text"] == "Attached timeline"
        full = await rpc.rpc(25, method, {**params, "limit": 500})
        assert len(full["data"]) == 8 and full["nextCursor"] is None

    async with _server(tmp_path) as rpc:
        assert (await rpc.rpc(30, method, {**params, "cursor": cursor}))["data"] == initial[:-1]
        assert (await rpc.rpc(31, method, {"threadId": child}))["data"] == visible
        older, seen, rows = None, set(), []
        for index in range(8):
            page = await rpc.rpc(32 + index, method, {**params, "limit": 1, "cursor": older})
            assert len(page["data"]) == 1
            older = page["nextCursor"]
            assert older not in seen
            seen.add(older)
            rows[:0] = page["data"]
        assert older is None and rows == full["data"]
        await rpc.rpc(40, "thread/archive", params)
        assert (await rpc.rpc_raw(41, method, params))["error"] == {
            "code": -32600, "message": f"thread {tid} is archived",
        }


@pytest.mark.asyncio
async def test_timeline_realtime_session_state_at_page_start_uses_persisted_boundaries(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    async with _server(tmp_path) as rpc:
        tid = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
    repository = ConversationRepository(tmp_path / "store")
    for n, kind in enumerate(("realtimeSessionStarted", "transcriptSegment", "realtimeSessionClosed")):
        item = {"id": f"voice-{n}", "realtimeSessionId": "voice-session", "type": kind}
        if kind == "transcriptSegment":
            item.update(role="user", text="A single voice input")
        repository.upsert_transcript_message(tid, {
            "id": item["id"], "role": item.get("role", "assistant"), "content": item.get("text", ""),
            "blocks": [{"type": "realtime", "item": item}],
        })
    async with _server(tmp_path) as rpc:
        await rpc.rpc(2, "thread/resume", {"threadId": tid})
        await _turn(rpc, 3, tid, "Ordinary input after voice")
        params = {"threadId": tid}
        method = "thread/timeline/list"
        latest = await rpc.rpc(4, method, {**params, "limit": 4})
        assert latest["activeRealtimeSessionAtPageStart"] is None
        assert [e["type"] for e in latest["data"]] == ["turnStarted", "item", "item", "turnCompleted"]
        voice = await rpc.rpc(5, method, {**params, "cursor": latest["nextCursor"], "limit": 2})
        assert voice["activeRealtimeSessionAtPageStart"] == "voice-session"
        assert [e["item"]["id"] for e in voice["data"]] == ["voice-1", "voice-2"]
        assert all(e["type"] == "realtime" and "turnId" not in e for e in voice["data"])
        first = await rpc.rpc(6, method, {**params, "cursor": voice["nextCursor"]})
        assert first["activeRealtimeSessionAtPageStart"] is None
        assert first["nextCursor"] is None
        assert [e["item"]["id"] for e in first["data"]] == ["voice-0"]
