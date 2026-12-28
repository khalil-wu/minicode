from __future__ import annotations

from contextlib import asynccontextmanager
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.app_server.protocol import INVALID_REQUEST
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import ThreadModelResources
from backend.conversations.repository import ConversationRepository
from backend.services.codex_app_tools_service import execute_codex_app_tool
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_message_phase import _desktop_socket, _responses, _write_phase_settings
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _PromptCapturingLLM, _RpcHarness, _isolate_settings_env


@asynccontextmanager
async def _server(tmp_path: Path, calls=None, *, service=None):
    service = service or AppServerService(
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


@pytest.mark.asyncio
@pytest.mark.parametrize("warm", [False, True], ids=["cold-source", "loaded-source"])
@pytest.mark.parametrize(("storage", "source_version", "explicit"), [
    ("top", "v2", None),
    ("top", "v1", None),
    ("top", None, None),
    ("reference", "v2", None),
    ("turn_context", "v2", None),
    ("turn_context", "v1", None),
    ("turn_context", "v2", "v1"),
], ids=["top-v2", "top-v1", "unset", "reference-v2", "context-v2", "context-v1", "override-v1"])
@pytest.mark.parametrize("cutoff", [None, "lastTurnId", "beforeTurnId"], ids=["full", "after", "before"])
async def test_spawned_fork_keeps_compaction_admission_after_reopen(
    tmp_path, monkeypatch, warm, storage, source_version, explicit, cutoff,
):
    """37103d7f thread_processor.rs:5632–5645,5704–5717,2596–2612."""
    _isolate_settings_env(monkeypatch, tmp_path)
    captures = 0
    stop_message = "Fixture stopped before accessing a model"

    async def stop_at_capture(*_args):
        nonlocal captures
        captures += 1
        raise RuntimeError(stop_message)

    monkeypatch.setattr(ThreadModelResources, "capture", stop_at_capture)
    repo = ConversationRepository(tmp_path / "store")
    parent = repo.create_conversation(workspace_root=str(tmp_path))
    turn_ids = ["first-turn", "last-turn"]
    transcript = [
        {"id": f"{role}-{tid}", "role": role, "content": f"{role} {tid}", "turn_id": tid,
         **({"terminal_status": "completed"} if role == "assistant" else {})}
        for tid in turn_ids for role in ("user", "assistant")
    ]
    snapshot = {"history": [{"role": row["role"], "content": row["content"],
                             "is_user_input": row["role"] == "user"} for row in transcript]}
    if source_version is not None:
        older = "v2" if source_version == "v1" else "v1"
        older_context = {"turn_id": turn_ids[0], "multi_agent_version": older}
        source_context = {"turn_id": turn_ids[1], "multi_agent_version": source_version}
        if storage == "top":
            version_key = "multiAgentVersion" if cutoff == "beforeTurnId" else "multi_agent_version"
            snapshot[version_key] = source_version
            snapshot["turn_context_items"] = [{"history_end": 4, "context": older_context}]
        elif storage == "reference":
            snapshot["reference_context_item"] = source_context
        else:
            snapshot["reference_context_item"] = older_context
            snapshot["turn_context_items"] = [
                {"history_end": 2, "context": older_context},
                {"history_end": 3, "context": source_context},
                {"history_end": 4, "context": {"turn_id": turn_ids[1], "multi_agent_version": " "}},
            ]
    source = repo.create_conversation(
        workspace_root=str(tmp_path), execution_cwd=str(tmp_path),
        parent_conversation_id=parent.id, thread_source="subAgentThreadSpawn",
        transcript=transcript, context_snapshot=snapshot,
    )
    source_before = repo.get_conversation(source.id).to_dict()
    version = explicit or source_version or "v1"
    can_accept = version != "v2"
    expected_turns = turn_ids if cutoff is None else turn_ids[:1]

    async def check_compaction(rpc, req_id, child_id):
        count = captures
        mark = len(rpc.transport.all_messages)
        reply = await rpc.rpc_raw(req_id, "thread/compact/start", {"threadId": child_id})
        if version == "v2":
            assert reply.get("error") == {
                "code": INVALID_REQUEST,
                "message": "direct app-server input is not allowed for multi-agent v2 sub-agents",
            }
            assert captures == count
            return []
        assert reply.get("result") == {}
        terminal = await rpc.wait_for_notification(
            "turn/completed", after_index=mark, predicate=lambda msg: msg["params"]["threadId"] == child_id,
        )
        turn = terminal["params"]["turn"]
        assert turn["status"] == "failed"
        assert stop_message in turn["error"]["message"]
        assert captures == count + 1
        return [turn["id"]]

    async with _server(tmp_path) as rpc:
        if warm:
            loaded = (await rpc.rpc(2, "thread/resume", {"threadId": source.id}))["thread"]
            assert loaded["canAcceptDirectInput"] is (source_version != "v2")
        assert (source.id in (await rpc.rpc(3, "thread/loaded/list", {}))["data"]) is warm
        params = {"threadId": source.id}
        if cutoff is not None:
            params[cutoff] = turn_ids[0 if cutoff == "lastTurnId" else 1]
        if explicit is not None:
            params["multiAgentVersion"] = explicit
        child = (await rpc.rpc(4, "thread/fork", params))["thread"]
        assert child["forkedFromId"] == source.id
        assert [turn["id"] for turn in child["turns"]] == expected_turns
        assert child["canAcceptDirectInput"] is can_accept
        compact_turns = await check_compaction(rpc, 5, child["id"])

    async with _server(tmp_path) as rpc:
        params = {"threadId": child["id"]}
        unloaded = (await rpc.rpc(6, "thread/read", params))["thread"]
        assert unloaded["status"] == {"type": "notLoaded"}
        resumed = (await rpc.rpc(7, "thread/resume", params))["thread"]
        assert [turn["id"] for turn in resumed["turns"]] == expected_turns + compact_turns
        await check_compaction(rpc, 8, child["id"])
        assert resumed["canAcceptDirectInput"] is can_accept

    reopened_repo = ConversationRepository(tmp_path / "store")
    stored = reopened_repo.get_conversation(child["id"]).context_snapshot
    assert stored["multi_agent_version"] == version
    assert reopened_repo.get_conversation(source.id).to_dict() == source_before


@pytest.mark.asyncio
async def test_spawned_thread_keeps_v1_after_successful_compaction_and_turn(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "store")
    source = repo.create_conversation(
        workspace_root=str(tmp_path), execution_cwd=str(tmp_path), thread_source="subAgentThreadSpawn",
        parent_conversation_id=repo.create_conversation(workspace_root=str(tmp_path)).id,
        context_snapshot={
            "history": [{"role": "user", "content": "Source question", "is_user_input": True},
                        {"role": "assistant", "content": "Source answer"}],
            "reference_context_item": {"multi_agent_version": "v1"},
        },
    )
    calls = []
    async with _server(tmp_path, calls) as rpc:
        # Admit with only persisted context available. The compacted snapshot
        # must recover the same version even without a subsequent input turn.
        assert await rpc.rpc(2, "thread/compact/start", {"threadId": source.id}) == {}
        compacted = await rpc.wait_for_notification("turn/completed")
        assert compacted["params"]["turn"]["status"] == "completed", compacted
    snapshot = repo.get_conversation(source.id).context_snapshot
    assert snapshot["multi_agent_version"] == "v1"
    assert len(calls) == 1

    async with _server(tmp_path, calls) as rpc:
        restored = (await rpc.rpc(3, "thread/resume", {"threadId": source.id}))["thread"]
        assert restored["canAcceptDirectInput"] is True
        await _turn(rpc, 4, source.id, "After compaction")
    snapshot = repo.get_conversation(source.id).context_snapshot
    assert snapshot["multi_agent_version"] == "v1"
    assert snapshot["reference_context_item"]["multi_agent_version"] == "v1"
    assert len(calls) == 2

    async with _server(tmp_path) as rpc:
        restored = (await rpc.rpc(5, "thread/resume", {"threadId": source.id}))["thread"]
        assert restored["canAcceptDirectInput"] is True


@pytest.mark.asyncio
async def test_app_tool_fork_recovers_turn_context_version_and_uses_current_locked_snapshot(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "store")
    version = {"multi_agent_version": "v2"}
    source = repo.create_conversation(
        workspace_root=str(tmp_path), execution_cwd=str(tmp_path), thread_source="subAgentThreadSpawn",
        parent_conversation_id=repo.create_conversation(workspace_root=str(tmp_path)).id,
        context_snapshot={"turn_context_items": [{"history_end": 0, "context": version}]},
    )
    real_clone = repo.clone_conversation
    new_history = [{"role": "user", "content": "Committed after source lookup", "is_user_input": True}]

    def clone_after_progress(*args, **kwargs):
        repo.patch_context_snapshot(source.id, {"history": new_history})
        return real_clone(*args, **kwargs)

    monkeypatch.setattr(repo, "clone_conversation", clone_after_progress)
    result = await execute_codex_app_tool("fork_thread", {"threadId": source.id}, repository=repo)
    tid = result["threadId"]
    snapshot = repo.get_conversation(tid).context_snapshot
    assert snapshot["history"] == new_history
    assert snapshot["multi_agent_version"] == "v2"
    assert "multi_agent_version" not in repo.get_conversation(source.id).context_snapshot

    async with _server(tmp_path, []) as rpc:
        restored = (await rpc.rpc(2, "thread/resume", {"threadId": tid}))["thread"]
        assert restored["canAcceptDirectInput"] is False


@pytest.mark.asyncio
@pytest.mark.parametrize("settings_data, stored_version, live_version, requested, expected", [
    ({}, "v2", "disabled", None, "disabled"),
    ({}, "v1", "v2", None, "v1"),
    ({}, None, "v2", None, "v2"),
    ({}, "v2", "disabled", "v1", "v1"),
    ({"agents": {"enabled": False}}, "v2", "v1", "v2", "disabled"),
    ({"features": {"multi_agent_v2": True}, "agents": {"enabled": False}}, "v1", "disabled", "v1", "v2"),
], ids=["inherited-disabled", "persisted", "inherited-v2", "rpc-override", "config-disabled", "config-v2"])
async def test_history_version_precedence_across_fork_and_resume(
    tmp_path, monkeypatch, settings_data, stored_version, live_version, requested, expected,
):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    settings.write_text(json.dumps(settings_data))
    repo = ConversationRepository(tmp_path / "store")
    history = {"multi_agent_version": stored_version} if stored_version else {}
    transcript = [
        {"id": "old-user", "role": "user", "content": "Original question", "turn_id": "old-turn"},
        {"id": "old-answer", "role": "assistant", "content": "Original answer", "turn_id": "old-turn",
         "terminal_status": "completed"},
    ]
    source = repo.create_conversation(workspace_root=str(tmp_path), transcript=transcript, context_snapshot=history)
    before = repo.get_conversation(source.id).to_dict()
    params = {"threadId": source.id}
    if requested is not None:
        params["multiAgentVersion"] = requested
    service = AppServerService(repository=repo, default_workspace=tmp_path)
    async with _server(tmp_path, service=service) as rpc:
        store_id = service._store_id()
        owner = service.thread_runtime(store_id, source.id)
        owner.multi_agent_version = live_version
        for index, payload in enumerate((params, {**params, "beforeTurnId": "old-turn"}), 2):
            fork = (await rpc.rpc(index, "thread/fork", payload))["thread"]
            assert repo.get_conversation(fork["id"]).context_snapshot["multi_agent_version"] == expected
            assert service.thread_runtime(store_id, fork["id"]).multi_agent_version == expected
        if requested is None:
            tool_fork = await execute_codex_app_tool(
                "fork_thread", {"threadId": source.id}, repository=repo,
                bootstrap=SimpleNamespace(app_server=service),
            )
            assert repo.get_conversation(tool_fork["threadId"]).context_snapshot["multi_agent_version"] == expected
        assert repo.get_conversation(source.id).to_dict() == before
        assert source.id not in (await rpc.rpc(4, "thread/loaded/list", {}))["data"]
        await rpc.rpc(5, "thread/resume", params)
        assert owner.multi_agent_version == expected


def test_plain_copy_does_not_assign_a_version_to_unversioned_history(tmp_path):
    repo = ConversationRepository(tmp_path / "store")
    source = repo.create_conversation(workspace_root=str(tmp_path), context_snapshot={"marker": 42})
    assert repo.clone_conversation(source.id).context_snapshot == {"marker": 42}


@pytest.mark.asyncio
@pytest.mark.parametrize("restart", [False, True], ids=["live", "cold-resume"])
async def test_revert_first_turn_keeps_model_selected_agent_tools(tmp_path, monkeypatch, restart):
    """Codex 37103d7f app-server/tests/suite/v2/thread_revert.rs:145–235."""
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()

    async def respond(request, _, writer):
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Done.")]))

    async def turn(client, tid, message):
        rpc, receive, _ = client
        await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": message}])
        while (event := await receive()).get("method") != "turn/completed":
            pass
        result = event["params"]["turn"]
        assert result["status"] == "completed", result
        return result["id"]

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config["model"] = "gpt-5.6-terra"
        config["features"]["multi_agent_v2"] = False
        settings.write_text(json.dumps(config))
        async with _desktop_socket(workspace, store) as client:
            tid = (await client[0]("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            first = await turn(client, tid, "Original question")
            await client[0]("thread/revert", threadId=tid, beforeTurnId=first)
            reverted = ConversationRepository(store).get_conversation(tid)
            assert not reverted.transcript and not reverted.context_snapshot.get("history")
            if not restart:
                await turn(client, tid, "Edited question")
        if restart:
            async with _desktop_socket(workspace, store) as client:
                await client[0]("thread/resume", threadId=tid, excludeTurns=True)
                await turn(client, tid, "Edited question")

    def namespaces(body):
        tools = list(body.get("tools", []))
        for item in body["input"]:
            if item.get("type") == "additional_tools":
                tools.extend(item["tools"])
        return [t["name"] for t in tools if t.get("name") in ("collaboration", "multi_agent_v1")]

    assert [namespaces(req.body) for req in endpoint.requests] == [["collaboration"], ["collaboration"]]
    assert reverted.context_snapshot["multi_agent_version"] == "v2"
    assert "Original question" not in json.dumps(endpoint.requests[-1].body["input"])


@asynccontextmanager
async def _completed_v2_child(tmp_path, monkeypatch):
    from backend.agent import runtime as agents
    from backend.tests.app_server.test_app_server_dynamic_rpc import _provider_tool_item

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    monkeypatch.setattr(agents, "_DEFAULT_RUNTIME", None)
    delegation = "Private task for the child only."
    followup = "Continue the worker."

    async def respond(request, _, writer):
        if request.index == 1:
            frames = _provider_tool_item(1, {
                "type": "function_call", "id": "spawn", "call_id": "call_spawn", "status": "completed",
                "namespace": "collaboration", "name": "spawn_agent",
                "arguments": json.dumps({"task_name": "worker", "message": delegation, "fork_turns": "none",
                                         "reasoning_effort": "low"}),
            })
        elif followup in json.dumps(request.body["input"]) and "call_continue" not in json.dumps(request.body["input"]):
            frames = _provider_tool_item(request.index, {
                "type": "function_call", "id": "continue", "call_id": "call_continue", "status": "completed",
                "namespace": "collaboration", "name": "followup_task",
                "arguments": json.dumps({"target": "worker", "message": "Private continuation."}),
            })
        else:
            reply = "Continuation finished." if "Private continuation." in json.dumps(request.body["input"]) else "Task finished."
            frames = _responses([(f"answer-{request.index}", "final_answer", reply)])
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config["model"] = "gpt-5.6-terra"
        settings.write_text(json.dumps(config))
        server = AppServerService(repository=ConversationRepository(store), default_workspace=workspace)
        try:
            async with _server(tmp_path, service=server) as rpc:
                parent = (await rpc.rpc(2, "thread/start", {
                    "cwd": str(workspace), "modelProvider": "phase_fixture", "historyMode": "legacy",
                    "sandbox": "read-only", "approvalPolicy": "never",
                }))["thread"]["id"]
                await _turn(rpc, 3, parent, "Delegate one task.")
                runtime = agents.default_runtime_if_initialized()
                [row] = runtime.list_runs(conversation_id=parent, include_subagents=True)["subagents"]
                tid = row["subagent_id"]
                await runtime.wait_for_subagent_execution(tid)
                child = runtime.get_subagent(tid)
                assert child.status == "completed" and child.resume_config["source_spawn_version"] == "v2"
        finally:
            if runtime := agents.default_runtime_if_initialized():
                await runtime.aclose(release_lease=True)
        assert agents.default_runtime_if_initialized() is None
        path = agents.SWARM_DIR.parent / "sidechains" / tid / "events.jsonl"
        try:
            yield parent, child, path, endpoint, delegation, followup
        finally:
            if runtime := agents.default_runtime_if_initialized():
                await runtime.aclose(release_lease=True)


@pytest.mark.asyncio
async def test_read_real_v2_child_after_restart_without_loading_owner(tmp_path, monkeypatch):
    """Codex 37103d7f multi_agent_v2_developer_instructions.rs:534–858."""
    from backend.agent import runtime as agents

    async with _completed_v2_child(tmp_path, monkeypatch) as (parent, child, path, _, delegation, _):
        tid = child.subagent_id
        workspace, store = tmp_path / "workspace", tmp_path / "store"
        before = path.read_bytes()
        async with _server(tmp_path) as rpc:
            response = await rpc.rpc(4, "thread/read", {"threadId": tid, "includeTurns": True})
            thread = response["thread"]
            assert thread["id"] == tid and thread["path"] == str(path)
            assert thread["source"] == {"subAgent": {"thread_spawn": {
                "parent_thread_id": parent, "depth": 1, "agent_path": "/root/worker",
                "agent_nickname": child.nickname, "agent_role": None,
            }}}
            assert thread["parentThreadId"] == parent and thread["forkedFromId"] is None
            assert thread["canAcceptDirectInput"] is None and thread["status"] == {"type": "notLoaded"}
            assert thread["historyMode"] == "paginated" and thread["cwd"] == str(workspace)
            assert delegation not in json.dumps(response)
            [turn] = thread["turns"]
            assert turn["status"] == "completed"
            assert [(item["type"], item["text"]) for item in turn["items"]] == [("agentMessage", "Task finished.")]
            assert not (await rpc.rpc(5, "thread/read", {"threadId": tid}))["thread"]["turns"]
            assert not (await rpc.rpc(6, "thread/loaded/list", {}))["data"]
            page = await rpc.rpc(7, "thread/turns/list", {"threadId": tid, "itemsView": "full"})
            assert page["data"] == [turn]
            lookup = {"threadId": tid, "turnId": turn["id"]}
            items = (await rpc.rpc(8, "thread/items/list", lookup))["data"]
            assert [entry["item"] for entry in items] == turn["items"]
            exact = await rpc.rpc(9, "thread/items/read", {**lookup, "itemIds": [items[0]["item"]["id"]]})
            assert exact["data"] == items
            assert agents.default_runtime_if_initialized() is None
            assert [row.id for row in ConversationRepository(store).list_conversations()] == [parent]
            with pytest.raises(ValueError):
                ConversationRepository(store).get_conversation(tid)
        assert before == path.read_bytes()
        async with _server(tmp_path / "other") as rpc:
            foreign = await rpc.rpc_raw(10, "thread/read", {"threadId": tid, "includeTurns": True})
            assert foreign["error"] == {"code": INVALID_REQUEST, "message": f"thread not loaded: {tid}"}
        async with _server(tmp_path) as rpc:
            original = path.with_suffix(".saved")
            path.rename(original)
            try:
                path.symlink_to(original)
                link = await rpc.rpc_raw(11, "thread/read", {"threadId": tid, "includeTurns": True})
                assert link["error"]["code"] == INVALID_REQUEST
                path.unlink()
                # Reading must not repair a crashed writer's uncommitted tail.
                path.write_bytes(before + b'{"seq":')
                incomplete = await rpc.rpc_raw(12, "thread/read", {"threadId": tid, "includeTurns": True})
                assert incomplete["error"]["code"] == INVALID_REQUEST
                assert path.read_bytes() == before + b'{"seq":'
                assert not list(path.parent.glob("*.incomplete-*"))
            finally:
                original.replace(path)


@pytest.mark.asyncio
async def test_resume_real_v2_child_through_parent_then_follow_up(tmp_path, monkeypatch):
    """Codex 37103d7f multi_agent_v2_developer_instructions.rs:692–929."""
    from backend.agent import runtime as agents

    async with _completed_v2_child(tmp_path, monkeypatch) as (parent, child, path, endpoint, _, followup):
        tid = child.subagent_id
        workspace, store = tmp_path / "workspace", tmp_path / "store"
        before = path.read_bytes()
        requests_before = len(endpoint.requests)
        ignore = {"sandbox": "danger-full-access", "approvalPolicy": "on-request", "multiAgentVersion": "v1",
                  "developerInstructions": "Do not use these instructions.", "modelProvider": "another_provider",
                  "model": "unavailable", "reasoningEffort": "high", "cwd": str(tmp_path), "recoverTurn": True,
                  "excludeTurns": True, "initialTurnsPage": {"limit": 1}}
        server = AppServerService(repository=ConversationRepository(store), default_workspace=workspace)
        async with _server(tmp_path, service=server) as rpc:
            by_path = {"threadId": "00000000-0000-0000-0000-000000000000", "path": str(path)}
            for request, lookup in enumerate(({"threadId": tid}, by_path, {"threadId": "", "path": str(path)}), 10):
                reply = await rpc.rpc_raw(request, "thread/resume", {**lookup, **ignore})
                assert reply["error"] == {"code": INVALID_REQUEST, "message": (
                    "cannot resume an unloaded multi-agent v2 sub-agent through its parent; "
                    "resume the parent first, or use thread/read to inspect it"
                )}
            assert not (await rpc.rpc(13, "thread/loaded/list", {}))["data"]
            await rpc.rpc(14, "thread/resume", {"threadId": parent, "excludeTurns": True})
            assert (await rpc.rpc(15, "thread/loaded/list", {}))["data"] == [parent]
            stale = await rpc.rpc_raw(24, "thread/resume", {"threadId": tid, "path": str(path.with_suffix(".old"))})
            assert stale["error"]["code"] == INVALID_REQUEST and "stale path" in stale["error"]["message"]
            resumed = await rpc.rpc(16, "thread/resume", {**by_path, **ignore})
            thread = resumed["thread"]
            assert thread["id"] == tid and thread["parentThreadId"] == parent and thread["path"] == str(path)
            assert thread["status"] == {"type": "idle"} and thread["canAcceptDirectInput"] is False
            assert thread["turns"] == [] and len(resumed["initialTurnsPage"]["data"]) == 1
            assert resumed["modelProvider"] == "phase_fixture" and resumed["model"] == "gpt-5.6-terra"
            assert resumed["reasoningEffort"] == "low" and resumed["cwd"] == str(workspace)
            assert resumed["approvalPolicy"] == "never" and resumed["sandbox"]["type"] == "readOnly"
            assert (await rpc.rpc(17, "thread/unsubscribe", {"threadId": tid}))["status"] == "unsubscribed"
            assert tid in (await rpc.rpc(18, "thread/loaded/list", {}))["data"]
            assert (await rpc.rpc(25, "thread/loaded/list", {"cursor": tid}))["data"] == []
            assert await rpc.rpc(19, "thread/resume", {"threadId": tid, **ignore}) == resumed
            for request, method in enumerate(("turn/start", "thread/compact/start"), 20):
                params = {"threadId": tid}
                if method == "turn/start":
                    params["input"] = [{"type": "text", "text": "Forbidden direct child input"}]
                reply = await rpc.rpc_raw(request, method, params)
                assert reply["error"] == {"code": INVALID_REQUEST, "message": (
                    "direct app-server input is not allowed for multi-agent v2 sub-agents"
                )}
            assert path.read_bytes() == before and len(endpoint.requests) == requests_before
            assert agents.default_runtime_if_initialized() is None
            await _turn(rpc, 22, parent, followup)
            runtime = agents.default_runtime_if_initialized()
            await runtime.wait_for_subagent_execution(tid)
            record = (await rpc.rpc(23, "thread/read", {"threadId": tid, "includeTurns": True}))["thread"]
            assert record["status"] == {"type": "idle"} and record["canAcceptDirectInput"] is False
            assert [turn["items"][0]["text"] for turn in record["turns"]] == ["Task finished.", "Continuation finished."]
            assert "Private continuation." not in json.dumps(record)
            assert ignore["developerInstructions"] not in json.dumps([req.body for req in endpoint.requests])


@pytest.mark.asyncio
@pytest.mark.parametrize("loaded", [False, True], ids=["stored-context", "live-override"])
async def test_revert_resolves_version_before_discarding_its_only_context(tmp_path, monkeypatch, loaded):
    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "store")
    source = repo.create_conversation(
        workspace_root=str(tmp_path),
        transcript=[{"id": "q", "turn_id": "first", "role": "user", "content": "Original"},
                    {"id": "a", "turn_id": "first", "role": "assistant", "content": "Done", "terminal_status": "completed"}],
        context_snapshot={"turn_context_items": [{"history_end": 2, "context": {"multi_agent_version": "v2"}}]},
    )
    service = AppServerService(repository=repo, default_workspace=tmp_path)
    async with _server(tmp_path, service=service) as rpc:
        if loaded:
            await rpc.rpc(2, "thread/resume", {"threadId": source.id, "multiAgentVersion": "v1"})
        await rpc.rpc(3, "thread/revert", {"threadId": source.id, "beforeTurnId": "first"})
        snapshot = repo.get_conversation(source.id).context_snapshot
        assert not snapshot.get("turn_context_items")
        assert snapshot["multi_agent_version"] == ("v1" if loaded else "v2")
        assert (source.id in (await rpc.rpc(4, "thread/loaded/list", {}))["data"]) is loaded
        if loaded:
            assert service.thread_runtime(service._store_id(), source.id).multi_agent_version == "v1"
