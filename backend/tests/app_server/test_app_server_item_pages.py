"""37103d7f thread_processor.rs:3733–3860, thread_history/segment_paging.rs:235–382."""
from __future__ import annotations

import json

import pytest

from backend.app_server.service import AppServerService, _encode_pagination_cursor
from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_fork_lineage import _server
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env


@pytest.mark.asyncio
async def test_item_pages_use_creation_order_across_filters_and_resume(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "store")
    method = "thread/items/list"
    async with _server(tmp_path) as rpc:
        tid = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        base = {"threadId": tid}
        for number in range(3):
            repo.append_transcript_message(tid, {
                "id": f"carrier-{number}", "turn_id": f"turn-{number}", "role": "assistant", "content": "",
                "blocks": [{"type": "text", "itemId": f"item-{number}-{i}", "content": str(i), "status": "completed",
                            "startedAtMs": 1700000000000, "completedAtMs": 1700000000001} for i in range(37)],
            })
        first = await rpc.rpc(3, method, base)
        assert len(first["data"]) == 25
        large = await rpc.rpc(4, method, {**base, "limit": 200})
        assert len(large["data"]) == 100 and large["data"][:25] == first["data"]
        last = await rpc.rpc(5, method, {**base, "cursor": large["nextCursor"]})
        assert len(last["data"]) == 11 and last["nextCursor"] is None
        all_rows = large["data"] + last["data"]
        assert [x["item"]["id"] for x in all_rows] == [f"item-{n}-{i}" for n in range(3) for i in range(37)]
        scoped = {**base, "turnId": "turn-0", "limit": 3}
        anchor = {"type": "item", "itemId": "item-0-10"}
        after = await rpc.rpc(6, method, {**scoped, "cursor": anchor})
        assert after["data"] == all_rows[11:14]
        for key, ordinal in (("nextCursor", 13), ("backwardsCursor", 11)):
            token = json.loads(after[key])
            assert token == {"requestedThreadId": tid, "rolloutOrdinal": ordinal,
                             "includeAnchor": key == "backwardsCursor", "scope": {"kind": "itemsByCreatedAtOrdinal"}}
        assert (await rpc.rpc(7, method, {**scoped, "cursor": anchor, "sortDirection": "desc"}))["data"] == all_rows[9:6:-1]
        assert (await rpc.rpc(8, method, {**scoped, "anchor": anchor}))["data"] == all_rows[:3]
        assert (await rpc.rpc(9, method, {**base, "turnId": "turn-1", "cursor": after["nextCursor"]}))["data"] == all_rows[37:62]
        assert (await rpc.rpc(10, method, {**base, "turnId": "turn-0 "}))["data"] == []
        assert (await rpc.rpc(11, method, {**base, "turnId": ""}))["data"] == []
        unknown = await rpc.rpc_raw(12, method, {**scoped, "cursor": {**anchor, "itemId": "unknown"}})
        assert unknown["error"] == {"code": -32602,
            "message": "cursor.itemId does not identify an item in the requested history scope"}
        read = await rpc.rpc(13, "thread/items/read", {**scoped,
            "itemIds": ["item-0-11", "item-0-1", "item-0-11", "", " item-0-4", "item-1-0"]})
        assert read == {"data": [all_rows[1], all_rows[11]]}
        legacy = _encode_pagination_cursor({"v": 1, "kind": "items", "threadId": tid, "turnIdFilter": "turn-0",
            "turnId": "turn-0", "itemId": "item-0-13", "includeAnchor": False})
        assert (await rpc.rpc(14, method, {**scoped, "cursor": legacy}))["data"] == all_rows[14:17]
        token = json.loads(after["nextCursor"])
        for n, patch in enumerate(({"rolloutOrdinal": -1}, {"includeAnchor": 1}, {"scope": {"kind": "turns"}}), 15):
            cursor = json.dumps({**token, **patch})
            failed = await rpc.rpc_raw(n, method, {**scoped, "cursor": cursor})
            assert failed["error"] == {"code": -32600, "message": f"invalid cursor: {cursor}"}
    async with _server(tmp_path) as rpc:
        resumed = await rpc.rpc(2, "thread/resume", base)
        assert (await rpc.rpc(3, method, {**base, "cursor": resumed["itemsBackwardsCursor"]}))["data"] == all_rows[-1:]
        reverse = await rpc.rpc(4, method, {**base, "cursor": after["backwardsCursor"], "sortDirection": "desc"})
        assert reverse["data"] == all_rows[11::-1]
        assert (await rpc.rpc(5, method, {**scoped, "cursor": after["nextCursor"]}))["data"] == all_rows[14:17]
        cut = await rpc.rpc(6, "thread/revert", {**base, "beforeTurnId": "turn-1"})
        assert (await rpc.rpc(7, method, {**base, "cursor": cut["itemsBackwardsCursor"]}))["data"] == all_rows[36:37]
        await rpc.rpc(8, "thread/revert", {**base, "beforeTurnId": "turn-0"})
    async with _server(tmp_path) as rpc:
        assert (await rpc.rpc(2, method, base))["data"] == []
        assert (await rpc.rpc(3, "thread/items/read", {**scoped, "itemIds": ["item-0-1"]}))["data"] == []
        assert (await rpc.rpc(4, "thread/timeline/list", base))["data"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("experimental", [True, False])
async def test_item_request_shape_capability_and_history_admission(tmp_path, monkeypatch, experimental):
    _isolate_settings_env(monkeypatch, tmp_path)
    service = AppServerService(repository=ConversationRepository(tmp_path / "store"), default_workspace=tmp_path)
    rpc = _RpcHarness(service)
    try:
        await rpc.rpc(1, "initialize", {"clientInfo": {"name": "items", "version": "1"},
            "capabilities": {"experimentalApi": experimental}})
        await rpc.rpc(2, "initialized", {})
        tid = (await rpc.rpc(3, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        base = {"threadId": tid, "turnId": "not-yet-created"}
        listing, exact = "thread/items/list", "thread/items/read"
        off = "thread/items/read requires experimentalApi capability"
        for n, (method, patch, code, message) in enumerate([
            (listing, {}, -32601, "thread/items/list is not supported yet"),
            (listing, {"threadId": "00000000-0000-4000-8000-000000000123"}, -32601, "thread/items/list is not supported yet"),
            (listing, {"limit": -1}, -32600, "Invalid request: invalid value: integer `-1`, expected u32"),
            (listing, {"deferOutput": {"mcpToolCall": None}}, -32600, "Invalid request: invalid type: null, expected a boolean"),
            (exact, {"itemIds": [1]}, -32600, "Invalid request: invalid type: integer `1`, expected a string"),
            (exact, {"itemIds": []}, -32600, "itemIds must contain 1 to 100 IDs" if experimental else off),
            (exact, {"itemIds": ["x"] * 101}, -32600, "itemIds must contain 1 to 100 IDs" if experimental else off),
            (exact, {"itemIds": ["x"] * 100}, -32601 if experimental else -32600,
                "thread/items/read is not supported yet" if experimental else off),
        ], 4):
            response = await rpc.rpc_raw(n, method, {**base, **patch})
            assert response["error"] == {"code": code, "message": message}
        for n, field in enumerate(("commandExecution", "mcpToolCall"), 20):
            response = await rpc.rpc_raw(n, listing, {"threadId": tid, "deferOutput": {field: True}})
            assert response["error"] == ({"code": -32601, "message": "thread/items/list is not supported yet"} if experimental
                else {"code": -32600, "message": f"thread/items/list.deferOutput.{field} requires experimentalApi capability"})
    finally:
        await rpc.close()
        await service.shutdown()
