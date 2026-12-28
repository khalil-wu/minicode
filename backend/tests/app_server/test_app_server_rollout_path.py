"""Real RPC ownership of the local transcript, including cold and ephemeral sessions."""

import asyncio
import re
from pathlib import Path

import pytest

from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_fork_lineage import _server, _turn
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env


@pytest.mark.asyncio
async def test_thread_rollout_path_materialization_and_lookup(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    async with _server(tmp_path) as rpc:
        started = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]
        tid = started["id"]
        base = {"threadId": tid}
        path = Path(started["path"])
        assert path.is_absolute() and not path.exists()
        event = await rpc.wait_for_notification("thread/started")
        assert event["params"]["thread"]["path"] == str(path)
        assert (await rpc.rpc(3, "thread/read", base))["thread"]["path"] == str(path)
        for i, (params, message) in enumerate([
            ({"conversationId": tid}, f"no rollout found for conversation id {tid}"),
            ({"rolloutPath": str(path)}, f"failed to resolve rollout path `{path}`: file does not exist"),
        ], 4):
            reply = await rpc.rpc_raw(i, "getConversationSummary", params)
            assert reply["error"] == {"code": -32600, "message": message}
        assert not path.exists()
        await _turn(rpc, 6, tid, "First stored question")
        await _turn(rpc, 7, tid, "A follow-up")
        assert path.is_file() and "First stored question" in path.read_text()
        await rpc.rpc(8, "thread/name/set", {**base, "name": "A different title"})
        by_id = (await rpc.rpc(9, "getConversationSummary", {"conversationId": tid}))["summary"]
        assert by_id["path"] == str(path) and by_id["preview"] == "First stored question"
        for key in ("timestamp", "updatedAt"):
            assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", by_id[key])
        by_path = (await rpc.rpc(10, "getConversationSummary", {"rolloutPath": str(path)}))["summary"]
        assert by_path == by_id
        assert (await rpc.rpc(11, "thread/resume", base))["thread"]["path"] == str(path)
        assert (await rpc.rpc(12, "thread/list", {}))["data"][0]["path"] == str(path)
        fork = (await rpc.rpc(13, "thread/fork", {**base, "excludeTurns": True}))["thread"]
        fork_path = Path(fork["path"])
        assert fork_path.is_file() and fork_path != path
        fork_summary = (await rpc.rpc(14, "getConversationSummary", {"rolloutPath": str(fork_path)}))["summary"]
        assert fork_summary["conversationId"] == fork["id"]
        assert fork_summary["preview"] == "First stored question"
        # The untagged v1 enum attempts RolloutPath before ThreadId.
        both = (await rpc.rpc(15, "getConversationSummary", {
            "rolloutPath": str(path), "conversationId": fork["id"],
        }))["summary"]
        assert both["conversationId"] == tid
        await _turn(rpc, 16, fork["id"], "Private follow-up")
        assert "Private follow-up" in fork_path.read_text() and "Private follow-up" not in path.read_text()

    async with _server(tmp_path) as rpc:
        for i, (thread_id, file) in enumerate(((tid, path), (fork["id"], fork_path))):
            by_path = (await rpc.rpc(2 + i * 3, "getConversationSummary", {"rolloutPath": str(file)}))["summary"]
            assert by_path["conversationId"] == thread_id
            assert by_path["path"] == str(file)
            for j, method in enumerate(("thread/read", "thread/resume")):
                assert (await rpc.rpc(3 + i * 3 + j, method, {"threadId": thread_id}))["thread"]["path"] == str(file)


@pytest.mark.asyncio
async def test_summary_rejects_ephemeral_foreign_and_forged_paths(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    async with _server(tmp_path) as rpc:
        live = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path), "ephemeral": True}))["thread"]
        assert live["path"] is None
        await _turn(rpc, 3, live["id"], "Transient question")
        reply = await rpc.rpc_raw(4, "getConversationSummary", {"conversationId": live["id"]})
        assert reply["error"] == {"code": -32600, "message": f"no rollout found for conversation id {live['id']}"}
        owner = (await rpc.rpc(5, "thread/start", {"cwd": str(tmp_path)}))["thread"]
        await _turn(rpc, 6, owner["id"], "Persistent question")
        path = Path(owner["path"])
        fake = tmp_path / (owner["id"] + ".jsonl")
        fake.write_text(path.read_text())
        link = tmp_path / "link.jsonl"
        link.symlink_to(path)
        for i, supplied in enumerate((fake, path.parent, link, tmp_path / "missing"), 7):
            reply = await rpc.rpc_raw(i, "getConversationSummary", {
                "conversationId": owner["id"], "rolloutPath": str(supplied),
            })
            assert reply["error"]["code"] == -32600
        reply = await rpc.rpc_raw(11, "getConversationSummary", {})
        assert reply["error"] == {"code": -32600, "message":
            "Invalid request: data did not match any variant of untagged enum GetConversationSummaryParams"}

    foreign = tmp_path / "foreign"
    foreign.mkdir()
    async with _server(foreign) as rpc:
        reply = await rpc.rpc_raw(2, "getConversationSummary", {"rolloutPath": str(path)})
        assert reply["error"]["code"] == -32600


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["paginated", "legacy"])
async def test_thread_source_is_distinct_from_session_source_across_fork_and_restart(tmp_path, monkeypatch, mode):
    _isolate_settings_env(monkeypatch, tmp_path)
    label = "feature:parity"
    async with _server(tmp_path) as rpc:
        started = (await rpc.rpc(2, "thread/start", {
            "cwd": str(tmp_path), "threadSource": label, "historyMode": mode,
        }))["thread"]
        event = await rpc.wait_for_notification("thread/started")
        parent = {"threadId": started["id"]}
        live = (await rpc.rpc(3, "thread/read", parent))["thread"]
        for thread in (started, event["params"]["thread"], live):
            assert (thread["source"], thread["threadSource"]) == ("vscode", label)
        await _turn(rpc, 4, started["id"], "Independent labels")
        for i, full in enumerate((True, False), 5):
            stored = (await rpc.rpc(i, "thread/read", {**parent, "includeTurns": full}))["thread"]
            assert stored["threadSource"] == (label if mode == "paginated" else None)
        unlabeled = (await rpc.rpc(7, "thread/fork", {**parent, "excludeTurns": True}))["thread"]
        child = (await rpc.rpc(8, "thread/fork", {
            **parent, "threadSource": "subagent", "excludeTurns": True, "shallow": True,
        }))["thread"]
        assert unlabeled["source"] == child["source"] == "vscode"
        assert unlabeled["threadSource"] is None
        assert child["threadSource"] == "subagent" and child["parentThreadId"] is None
        assert child["forkedFromId"] == started["id"]
        for i, kind in enumerate(("cli", "appServer", "subAgent", "unknown"), 9):
            assert (await rpc.rpc(i, "thread/list", {"sourceKinds": [kind]}))["data"] == []
        for params in ({}, {"sourceKinds": ["vscode"]}):
            page = await rpc.rpc(13, "thread/list", params)
            assert {row["id"] for row in page["data"]} == {x["id"] for x in (started, unlabeled, child)}
            assert all(row["source"] == "vscode" and row["threadSource"] is None for row in page["data"])
        assert (await rpc.rpc(14, "thread/resume", parent))["thread"]["threadSource"] == label

    async def recover(rpc, thread, expected, lookup):
        summary = (await rpc.rpc(2, "getConversationSummary", lookup))["summary"]
        assert summary["source"] == "vscode" and summary["conversationId"] == thread["id"]
        assert summary["path"] == thread["path"]
        params = {"threadId": thread["id"]}
        read = (await rpc.rpc(3, "thread/read", params))["thread"]
        assert read["threadSource"] == (expected if mode == "paginated" else None)
        resumed = (await rpc.rpc(4, "thread/resume", params))["thread"]
        assert (resumed["source"], resumed["threadSource"]) == ("vscode", expected)

    async with _server(tmp_path) as first, _server(tmp_path) as second:
        await asyncio.gather(
            recover(first, started, label, {"conversationId": started["id"]}),
            recover(second, child, "subagent", {"rolloutPath": child["path"]}),
        )


@pytest.mark.asyncio
async def test_verbatim_thread_source_values_and_invalid_types(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    async with _server(tmp_path) as rpc:
        parent = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]
        assert (parent["source"], parent["threadSource"]) == ("vscode", None)
        await _turn(rpc, 3, parent["id"], "Forkable")
        for method, base in (
            ("thread/start", {"cwd": str(tmp_path), "ephemeral": True}),
            ("thread/fork", {"threadId": parent["id"], "excludeTurns": True}),
        ):
            bad = await rpc.rpc_raw(4, method, {**base, "threadSource": 3})
            assert bad["error"] == {
                "code": -32600, "message": "Invalid request: invalid type: integer `3`, expected a string",
            }
            for request, value in enumerate(("cli", "  ", "", None), 5):
                thread = (await rpc.rpc(request, method, {**base, "threadSource": value}))["thread"]
                assert (thread["source"], thread["threadSource"]) == ("vscode", value)
                read = (await rpc.rpc(request + 10, "thread/read", {"threadId": thread["id"]}))["thread"]
                assert (read["source"], read["threadSource"]) == ("vscode", value)


@pytest.mark.asyncio
async def test_source_kinds_project_session_source_and_spawn_depth(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "store")

    def create(source, parent=""):
        return repo.create_conversation(
            title=source, workspace_root=str(tmp_path), execution_cwd=str(tmp_path),
            thread_source=source, parent_conversation_id=parent,
        )

    root = create("cli")
    first = create("subagent", root.id)
    second = create("subagent", first.id)
    review = create("review")
    mcp = create("mcp")
    async with _server(tmp_path) as rpc:
        page = await rpc.rpc(2, "thread/list", {"sourceKinds": ["cli", "subAgent", "appServer"]})
        sources = {row["id"]: row["source"] for row in page["data"]}
        assert sources[root.id] == "cli"
        assert sources[review.id] == {"subAgent": "review"}
        assert sources[mcp.id] == "appServer"
        for depth, (thread, parent) in enumerate(((first, root), (second, first)), 1):
            read = (await rpc.rpc(2 + depth, "thread/read", {"threadId": thread.id}))["thread"]
            assert read["parentThreadId"] == parent.id
            assert read["source"] == sources[thread.id] == {"subAgent": {"thread_spawn": {
                "parent_thread_id": parent.id, "depth": depth, "agent_path": None,
                "agent_nickname": None, "agent_role": None,
            }}}
        assert (await rpc.rpc(5, "thread/resume", {"threadId": mcp.id}))["thread"]["source"] == "appServer"
        await _turn(rpc, 6, mcp.id, "MCP client")
        summary = (await rpc.rpc(7, "getConversationSummary", {"conversationId": mcp.id}))["summary"]
        assert summary["source"] == "mcp"
