"""37103d7f thread_history.rs:368–423, segment_paging.rs:85–181 and v2/thread.rs."""
from __future__ import annotations

import json

import pytest

from backend.app_server.service import AppServerService, _encode_pagination_cursor
from backend.conversations.repository import ConversationRepository
from backend.tests.test_app_server_fork_lineage import _server, _turn
from backend.tests.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env


@pytest.mark.asyncio
async def test_summary_pages_select_first_user_and_last_answer_with_full_payload(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "store")
    listing = "thread/turns/list"
    async with _server(tmp_path) as rpc:
        tid = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        base = {"threadId": tid}
        for number, phases in enumerate((
            ("final_answer", "partial_answer", "commentary", "final_answer"),
            ("commentary", None, "partial_answer"),
            ("commentary", "partial_answer"),
            ("final_answer", None, "commentary"),
        )):
            turn_id = f"turn-{number}"
            for j in range(2):
                repo.append_transcript_message(tid, {"id": f"user-{number}-{j}", "turn_id": turn_id,
                    "role": "user", "content": f"prompt {number} {j} " + "问" * 630})
            repo.append_transcript_message(tid, {
                "id": f"assistant-{number}", "turn_id": turn_id, "role": "assistant", "content": "",
                "terminal_status": ("completed", "failed", "interrupted", "completed")[number],
                "blocks": [{"type": "text", "itemId": f"answer-{number}-{i}", "providerRaw": {"message_phase": phase},
                    "source": "model_final" if phase in (None, "final_answer") else phase,
                    "content": f"answer {i} " + "答" * 640, "status": "completed", "startedAtMs": 1700000000000,
                    "completedAtMs": 1700000000001} for i, phase in enumerate(phases)],
            })
        full = (await rpc.rpc(3, listing, {**base, "sortDirection": "asc", "itemsView": "full"}))["data"]
        assert [len(t["items"]) for t in full] == [6, 5, 4, 5]
        assert [t["status"] for t in full] == ["completed", "failed", "interrupted", "completed"]
        assert all(t["itemsView"] == "full" for t in full)
        expected = [{**turn, "itemsView": "summary", "items": [turn["items"][i] for i in keep]}
                    for turn, keep in zip(full, ((0, 5), (0, 3), (0,), (0, 2)), strict=True)]
        assert len(expected[0]["items"][1]["text"]) > 640
        summary = await rpc.rpc(4, listing, base)
        assert summary["data"] == expected[::-1]
        assert (await rpc.rpc(5, listing, {**base, "sortOrder": "asc"})) == summary
        assert (await rpc.rpc(6, "thread/read", {**base, "includeTurns": True}))["thread"]["turns"] == full
        latest = await rpc.rpc(7, listing, {**base, "limit": 2})
        assert latest["data"] == expected[3:1:-1]
        token = json.loads(latest["nextCursor"])
        assert token == {"requestedThreadId": tid, "rolloutOrdinal": token["rolloutOrdinal"],
                         "scope": {"kind": "turns"}, "includeAnchor": False}
        assert token["rolloutOrdinal"] > 0
        older = await rpc.rpc(8, listing, {**base, "cursor": latest["nextCursor"]})
        assert older["data"] == expected[1::-1] and older["nextCursor"] is None
        old = _encode_pagination_cursor({"v": 1, "kind": "turns", **base, "turnId": "turn-2", "includeAnchor": False})
        assert await rpc.rpc(9, listing, {**base, "cursor": old}) == older
        reverse = await rpc.rpc(10, listing, {**base, "cursor": older["backwardsCursor"],
                                             "sortDirection": "asc", "itemsView": "notLoaded"})
        assert reverse["data"] == [{**t, "items": [], "itemsView": "notLoaded"} for t in full[1:]]
        for n, patch in enumerate(({"rolloutOrdinal": 0}, {"scope": {"kind": "itemsByCreatedAtOrdinal"}}), 11):
            cursor = json.dumps({**token, **patch})
            error = await rpc.rpc_raw(n, listing, {**base, "cursor": cursor})
            reason = "position outside thread lineage" if n == 11 else cursor
            assert error["error"] == {"code": -32600, "message": f"invalid cursor: {reason}"}
    async with _server(tmp_path) as rpc:
        params = {**base, "initialTurnsPage": {"cursor": "ignored", "limit": 2}, "excludeTurns": True}
        resume = await rpc.rpc(2, "thread/resume", params)
        assert resume["initialTurnsPage"] == latest and resume["thread"]["turns"] == []
        assert resume["turnsBackwardsCursor"] == latest["backwardsCursor"]
        resumed = await rpc.rpc(3, "thread/resume", base)
        assert resumed["initialTurnsPage"] is None and resumed["thread"]["turns"] == full
        assert (await rpc.rpc(4, listing, {**base, "cursor": latest["nextCursor"]})) == older
        search = await rpc.rpc(5, "thread/searchOccurrences", {**base, "searchTerm": "prompt 1 0"})
        assert search["data"][0]["turnCursor"] == older["backwardsCursor"]
        await rpc.rpc(6, "thread/revert", {**base, "beforeTurnId": "turn-2"})
    async with _server(tmp_path) as rpc:
        await rpc.rpc(2, "thread/resume", base)
        await _turn(rpc, 3, tid, "New turn after cut")
        stale = await rpc.rpc_raw(4, listing, {**base, "cursor": latest["nextCursor"]})
        assert stale["error"] == {"code": -32600, "message": "invalid cursor: position outside thread lineage"}
        kept = await rpc.rpc(5, listing, {**base, "cursor": older["backwardsCursor"], "sortDirection": "asc"})
        assert len(kept["data"]) == 2 and kept["data"][0] == expected[1]
        await rpc.rpc(6, "thread/revert", {**base, "beforeTurnId": "turn-0"})
        assert await rpc.rpc(7, listing, {**base, "cursor": latest["nextCursor"]}) == {
            "data": [], "nextCursor": None, "backwardsCursor": None}


@pytest.mark.asyncio
@pytest.mark.parametrize("experimental", [True, False])
async def test_turn_pages_validate_before_history_and_experimental_access(tmp_path, monkeypatch, experimental):
    _isolate_settings_env(monkeypatch, tmp_path)
    service = AppServerService(repository=ConversationRepository(tmp_path / "store"), default_workspace=tmp_path)
    rpc = _RpcHarness(service)
    try:
        await rpc.rpc(1, "initialize", {"clientInfo": {"name": "turns", "version": "1"},
            "capabilities": {"experimentalApi": experimental}})
        await rpc.rpc(2, "initialized", {})
        tid, eph = [(await rpc.rpc(i, "thread/start", {"cwd": str(tmp_path), "ephemeral": value}))["thread"]["id"]
                    for i, value in ((3, False), (4, True))]
        listing, resume = "thread/turns/list", "thread/resume"
        invalid_view = "Invalid request: unknown variant `brief`, expected one of `notLoaded`, `summary`, `full`"
        unknown = "00000000-0000-4000-8000-000000000123"
        for n, (method, patch, message) in enumerate([
            (listing, {}, f"thread {tid} is not materialized yet; thread/turns/list is unavailable before first user message"),
            (listing, {"threadId": eph}, "ephemeral threads do not support thread/turns/list"),
            (listing, {"threadId": unknown, "cursor": "bogus"}, f"thread not loaded: {unknown}"),
            (listing, {"itemsView": "brief"}, invalid_view),
            (listing, {"sortDirection": "ASC"}, "Invalid request: unknown variant `ASC`, expected `asc` or `desc`"),
            (listing, {"cursor": {}}, "Invalid request: invalid type: map, expected a string"),
            (listing, {"limit": -1}, "Invalid request: invalid value: integer `-1`, expected u32"),
            (resume, {"initialTurnsPage": {"itemsView": "brief"}}, invalid_view),
            (resume, {"excludeTurns": None}, "Invalid request: invalid type: null, expected a boolean"),
        ], 5):
            result = await rpc.rpc_raw(n, method, {"threadId": tid, **patch})
            assert result["error"] == {"code": -32600, "message": message}
        if not experimental:
            for n, (method, patch, field) in enumerate([
                (resume, {"initialTurnsPage": {}}, "thread/resume.initialTurnsPage"),
                ("thread/searchOccurrences", {"searchTerm": "test"}, "thread/searchOccurrences"),
            ], 20):
                result = await rpc.rpc_raw(n, method, {"threadId": tid, **patch})
                assert result["error"] == {"code": -32600, "message": f"{field} requires experimentalApi capability"}
    finally:
        await rpc.close()
        await service.shutdown()
