from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path

import pytest

from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.tests.test_app_server_prompt_and_shell_lifecycle import _PromptCapturingLLM, _RpcHarness, _isolate_settings_env


@asynccontextmanager
async def _server(tmp_path: Path, calls=None):
    service = AppServerService(
        repository=ConversationRepository(tmp_path / "store"),
        default_workspace=tmp_path,
        llm_factory=lambda _: _PromptCapturingLLM(calls if calls is not None else []),
    )
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        yield rpc
    finally:
        await rpc.close()
        await service.shutdown()


async def _turn(rpc: _RpcHarness, request: int, thread_id: str, text: str) -> None:
    mark = len(rpc.transport.all_messages)
    await rpc.rpc(request, "turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": text}]})
    result = await rpc.wait_for_notification("turn/completed", after_index=mark)
    assert result["params"]["turn"]["status"] == "completed"


@pytest.mark.asyncio
async def test_fork_lineage_and_independent_names_survive_restart(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    async with _server(tmp_path) as rpc:
        source = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]
        tid = source["id"]
        await _turn(rpc, 3, tid, "Original question")
        unnamed = (await rpc.rpc(4, "thread/fork", {"threadId": tid}))["thread"]
        assert unnamed["name"] is None
        assert len(unnamed["turns"]) == 1
        await rpc.rpc(5, "thread/name/set", {"threadId": tid, "name": "Research notes"})
        child = (await rpc.rpc(6, "thread/fork", {"threadId": tid}))["thread"]
        assert child["name"] == "Research notes"
        attached = (await rpc.rpc(7, "thread/fork", {
            "threadId": tid, "attachToSource": True, "excludeTurns": True,
        }))["thread"]
        assert attached["attachedToThreadId"] == attached["forkedFromId"] == tid
        assert attached["turns"] == []
        await rpc.rpc(8, "thread/name/set", {"threadId": child["id"], "name": "Separate branch"})
        nested = (await rpc.rpc(9, "thread/fork", {"threadId": child["id"], "excludeTurns": True}))["thread"]
        assert nested["name"] == "Separate branch"
        assert nested["forkedFromId"] == child["id"]
        assert nested["turns"] == []
        await rpc.wait_for_notification("thread/started", predicate=lambda m: m["params"]["thread"]["id"] == nested["id"])
        messages = rpc.transport.all_messages
        events = [(i, m["params"]["thread"]) for i, m in enumerate(messages) if m.get("method") == "thread/started"]
        expected = [(2, source), (4, unnamed), (6, child), (9, nested)]
        assert len(events) == len(expected)
        for (index, event), (request, thread) in zip(events, expected, strict=True):
            assert any(msg.get("id") == request for msg in messages[:index])
            assert event == {**thread, "turns": []}

    async with _server(tmp_path) as rpc:
        expected = {
            tid: (None, "Research notes"),
            unnamed["id"]: (tid, None),
            child["id"]: (tid, "Separate branch"),
            attached["id"]: (tid, "Research notes"),
            nested["id"]: (child["id"], "Separate branch"),
        }
        for req, (thread_id, (parent, name)) in enumerate(expected.items(), 10):
            record = (await rpc.rpc(req, "thread/read", {"threadId": thread_id}))["thread"]
            assert record["sessionId"] == record["id"] == thread_id
            assert record["forkedFromId"] == parent
            assert record["parentThreadId"] is None
            assert record["attachedToThreadId"] == (tid if thread_id == attached["id"] else None)
            assert record["name"] == name
            assert record["ephemeral"] is False
            assert record["turns"] == []
        page = (await rpc.rpc(15, "thread/list", {}))["data"]
        assert {row["id"] for row in page} == set(expected) - {attached["id"]}
        for row in page:
            assert row["name"] == expected[row["id"]][1]
            assert row["sessionId"] == row["id"]
            assert row["forkedFromId"] is None
            assert row["turns"] == []
        resumed = (await rpc.rpc(16, "thread/resume", {"threadId": child["id"]}))["thread"]
        assert resumed["forkedFromId"] == tid
        assert resumed["name"] == "Separate branch"
        assert len(resumed["turns"]) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("shallow", [False, True])
async def test_attached_history_is_context_only_across_pages_forks_and_restarts(tmp_path, monkeypatch, shallow):
    _isolate_settings_env(monkeypatch, tmp_path)
    calls = []
    async with _server(tmp_path, calls) as rpc:
        tid = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        await _turn(rpc, 3, tid, "Parent question about orchards")
        parent = (await rpc.rpc(4, "thread/read", {"threadId": tid, "includeTurns": True}))["thread"]
        prior = parent["turns"][0]
        for request, flag in enumerate(("ephemeral", "deferGoalContinuation"), 5):
            result = await rpc.rpc_raw(request, "thread/fork", {"threadId": tid, "attachToSource": True, flag: True})
            assert result["error"] == {
                "code": -32600, "message": "attachToSource cannot be combined with ephemeral or deferGoalContinuation",
            }
        attached = await rpc.rpc(7, "thread/fork", {"threadId": tid, "attachToSource": True, "shallow": shallow})
        child = attached["thread"]["id"]
        assert attached["thread"]["preview"] == parent["preview"]
        assert attached["thread"]["turns"] == []
        assert "turnsBackwardsCursor" not in attached and "itemsBackwardsCursor" not in attached
        empty = await rpc.rpc(11, "thread/resume", {"threadId": child})
        assert empty["turnsBackwardsCursor"] is empty["itemsBackwardsCursor"] is None
        await _turn(rpc, 8, child, "Child question about peaches")
        assert str(calls[-1]).count("Parent question about orchards") == 1
        branch = (await rpc.rpc(9, "thread/fork", {"threadId": child, "shallow": shallow}))["thread"]
        assert branch["attachedToThreadId"] is None
        assert len(branch["turns"]) == 1
        visible_id = branch["turns"][0]["id"]
        nested = (await rpc.rpc(10, "thread/fork", {"threadId": child, "attachToSource": True}))["thread"]
        assert nested["turns"] == []

    async with _server(tmp_path, calls) as rpc:
        for start, thread_id in [(20, child), (40, branch["id"])]:
            params = {"threadId": thread_id}
            for index, (method, cutoff) in enumerate([("thread/fork", "lastTurnId"), ("thread/revert", "beforeTurnId")]):
                reply = await rpc.rpc_raw(start + index, method, {**params, cutoff: prior["id"]})
                assert reply["error"] == {"code": -32600, "message": f"turn not found: {prior['id']}"}
            read = await rpc.rpc(start + 2, "thread/read", {**params, "includeTurns": True})
            resume = await rpc.rpc(start + 3, "thread/resume", {**params, "initialTurnsPage": {"limit": 5}})
            turns = await rpc.rpc(start + 4, "thread/turns/list", params)
            for page in (read["thread"]["turns"], resume["thread"]["turns"], resume["initialTurnsPage"]["data"], turns["data"]):
                assert [turn["id"] for turn in page] == [visible_id]
            for index, method in enumerate(("thread/items/list", "thread/timeline/list")):
                rows = (await rpc.rpc(start + 5 + index, method, params))["data"]
                assert {row["turnId"] for row in rows} == {visible_id}
            lookup = {**params, "turnId": prior["id"]}
            assert (await rpc.rpc(start + 7, "thread/items/list", lookup))["data"] == []
            exact = await rpc.rpc(start + 8, "thread/items/read", {**lookup, "itemIds": [prior["items"][0]["id"]]})
            assert exact["data"] == []
            hidden = await rpc.rpc(start + 9, "thread/searchOccurrences", {**params, "searchTerm": "orchards"})
            assert hidden["data"] == []
            match = await rpc.rpc(start + 10, "thread/searchOccurrences", {**params, "searchTerm": "peaches"})
            assert [row["turnId"] for row in match["data"]] == [visible_id]
        await _turn(rpc, 60, child, "After restart")
        assert str(calls[-1]).count("Parent question about orchards") == 1
        assert str(calls[-1]).count("Child question about peaches") == 1
        reverted = await rpc.rpc(61, "thread/revert", {"threadId": child, "beforeTurnId": visible_id})
        assert reverted["turnsBackwardsCursor"] is reverted["itemsBackwardsCursor"] is None
        remaining = await rpc.rpc(62, "thread/read", {"threadId": child, "includeTurns": True})
        assert remaining["thread"]["turns"] == []
        await _turn(rpc, 63, child, "After revert")
        assert str(calls[-1]).count("Parent question about orchards") == 1
        assert "Child question about peaches" not in str(calls[-1])
        assert "After restart" not in str(calls[-1])
