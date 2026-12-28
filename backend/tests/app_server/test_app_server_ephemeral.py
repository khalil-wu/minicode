"""Codex 37103d7f session/session.rs and thread_processor.rs ephemeral sessions."""
from __future__ import annotations

import asyncio
import copy
import json

import pytest

from backend.agent import runtime
from backend.conversations.repository import ConversationRepository, ConversationWriteConflict
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_fork_lineage import _server, _turn
from backend.tests.app_server.test_app_server_message_phase import _desktop_socket, _responses, _write_phase_settings
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env


def test_ephemeral_record_is_private_to_owner_and_keeps_write_conflicts(tmp_path, monkeypatch):
    repo = ConversationRepository(tmp_path)
    monkeypatch.setattr(repo, "_MAX_RECORD_CACHE", 1)
    record = repo.create_conversation(ephemeral=True, context_snapshot={"instructions": ["EPHEMERAL_DEVELOPER"]})
    tid = record.id
    assert record.memory_mode == "disabled"
    stale = copy.deepcopy(record)
    record.context_snapshot["instructions"].append("local")
    assert repo.get_conversation(tid) == stale
    repo.append_transcript_message(tid, {"role": "user", "id": "message", "content": "EPHEMERAL_QUESTION"})
    with pytest.raises(ConversationWriteConflict):
        repo.save_conversation(stale)
    persistent = repo.create_conversation()
    repo.create_conversation()
    current = repo.get_conversation(tid)
    assert current.transcript[0]["content"] == "EPHEMERAL_QUESTION"
    assert current.content_revision == current.revision == stale.revision + 1
    assert repo.get_conversation_summary(tid).revision == current.revision
    assert repo.get_projection_context(tid) == (current.revision, current.context_snapshot)
    assert repo.get_execution_context(tid).context_snapshot == current.context_snapshot
    assert repo.history_paths(tid) == () and repo.history_paths(persistent.id)
    assert ConversationRepository(tmp_path).get_conversation(tid) is None
    current.ephemeral = False
    with pytest.raises(ConversationWriteConflict):
        repo.save_conversation(current)
    persistent.ephemeral = True
    with pytest.raises(ConversationWriteConflict):
        repo.save_conversation(persistent)
    assert not repo.get_conversation(persistent.id).ephemeral
    assert repo.delete_conversation(tid)
    assert repo.get_conversation(tid) is None
    with pytest.raises(ConversationWriteConflict):
        repo.save_conversation(record)
    _assert_absent(tmp_path, tid, "EPHEMERAL_QUESTION", "EPHEMERAL_DEVELOPER")


def _assert_absent(root, *markers):
    for path in root.rglob("*"):
        if path.is_file() and not path.is_symlink():
            data = path.read_bytes()
            for marker in markers:
                assert marker not in path.name and marker.encode() not in data, path


@pytest.mark.asyncio
@pytest.mark.parametrize("fork", [False, True])
async def test_ephemeral_thread_reads_are_live_only(tmp_path, monkeypatch, fork):
    _isolate_settings_env(monkeypatch, tmp_path)
    calls = []
    async with _server(tmp_path, calls) as rpc:
        parent = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        await _turn(rpc, 3, parent, "Original persistent question")
        if fork:
            options = {"threadId": parent, "ephemeral": True}
            for n, (patch, message) in enumerate([
                ({}, "ephemeral paginated thread/fork requires `excludeTurns: true`"),
                ({"deferGoalContinuation": True}, "`deferGoalContinuation` cannot be combined with `ephemeral`"),
            ], 4):
                reply = await rpc.rpc_raw(n, "thread/fork", {**options, **patch})
                assert reply["error"] == {"code": -32600, "message": message}
            thread = (await rpc.rpc(6, "thread/fork", {**options, "excludeTurns": True}))["thread"]
            assert thread["forkedFromId"] == parent and thread["preview"] == "Original persistent question"
        else:
            thread = (await rpc.rpc(6, "thread/start", {"ephemeral": True, "cwd": str(tmp_path)}))["thread"]
        assert thread["ephemeral"] and not thread["turns"]
        tid = thread["id"]
        base = {"threadId": tid}
        await _turn(rpc, 7, tid, "First live question")
        await _turn(rpc, 8, tid, "Second live question")
        assert str(calls[-1]).count("First live question") == 1
        assert str(calls[-1]).count("Original persistent question") == int(fork)
        assert await rpc.rpc(9, "thread/unsubscribe", base) == {"status": "unsubscribed"}
        assert await rpc.rpc(10, "thread/unsubscribe", base) == {"status": "notSubscribed"}
        assert set((await rpc.rpc(11, "thread/loaded/list", {}))["data"]) == {parent, tid}
        live = await rpc.rpc(12, "thread/read", base)
        assert live["readState"] is None
        assert live["thread"]["preview"] == "" and live["thread"]["turns"] == []
        assert live["thread"]["forkedFromId"] is None and live["thread"]["path"] is None
        assert live["thread"]["status"] == {"type": "idle"}
        for index, (method, patch, message) in enumerate([
            ("thread/read", {"includeTurns": True}, "ephemeral threads do not support includeTurns"),
            ("thread/revert", {"beforeTurnId": "absent"}, "ephemeral threads do not support thread/revert"),
            ("thread/turns/list", {}, "ephemeral threads do not support thread/turns/list"),
            ("thread/resume", {}, f"no rollout found for thread id {tid}"),
            ("thread/fork", {"excludeTurns": True}, f"no rollout found for thread id {tid}"),
        ], 13):
            reply = await rpc.rpc_raw(index, method, {**base, **patch})
            assert reply["error"] == {"code": -32600, "message": message}
        for index, (method, patch) in enumerate([
            ("thread/items/list", {}), ("thread/items/read", {"turnId": "absent", "itemIds": ["x"]}),
            ("thread/timeline/list", {}), ("thread/searchOccurrences", {"searchTerm": "question"}),
        ], 18):
            reply = await rpc.rpc_raw(index, method, {**base, **patch})
            assert reply["error"] == {"code": -32601, "message": f"{method} is not supported yet"}
        assert [r["id"] for r in (await rpc.rpc(22, "thread/list", {}))["data"]] == [parent]
    async with _server(tmp_path) as rpc:
        for index, (method, patch, message) in enumerate([
            ("thread/read", {}, f"thread not loaded: {tid}"),
            ("thread/turns/list", {}, f"thread not loaded: {tid}"),
            ("thread/resume", {"initialTurnsPage": {}}, f"no rollout found for thread id {tid}"),
            ("turn/start", {"input": [{"type": "text", "text": "New"}]}, f"thread not found: {tid}"),
        ], 2):
            reply = await rpc.rpc_raw(index, method, {**base, **patch})
            assert reply["error"] == {"code": -32600, "message": message}
        original = await rpc.rpc(6, "thread/resume", {"threadId": parent})
        assert len(original["thread"]["turns"]) == 1
    _assert_absent(tmp_path / "store", tid, "First live question", "Second live question")


@pytest.mark.asyncio
async def test_ephemeral_thread_cannot_enter_persistent_backends(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    async with _server(tmp_path) as rpc:
        tid = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path), "ephemeral": True}))["thread"]["id"]
        await _turn(rpc, 3, tid, "Temporary conversation")
        base = {"threadId": tid}
        data = {"input": [{"type": "text", "text": "EPHEMERAL_QUEUED"}]}
        attachment = {"attachmentType": "example", "identityKey": "placeholder"}
        submission = {"queuedSubmissionId": "absent"}
        unsupported = "ephemeral thread does not support "
        queue = unsupported + f"queued submissions: {tid}"
        goal = unsupported + f"goals: {tid}"
        metadata = unsupported + f"metadata updates: {tid}"
        for index, (method, fields, message) in enumerate([
            ("thread/queue/add", data, "Invalid request: missing field `clientUserMessageId`"),
            ("thread/queue/add", {**data, "clientUserMessageId": "test"}, queue),
            ("thread/queue/list", {}, queue),
            ("thread/queue/update", {**data, **submission}, queue),
            ("thread/queue/delete", submission, queue),
            ("thread/queue/reorder", {"queuedSubmissionIds": []}, queue),
            ("thread/queue/start", {}, queue),
            ("thread/goal/set", {"objective": "Temporary goal", "status": "paused"}, goal),
            ("thread/goal/get", {}, goal),
            ("thread/goal/clear", {}, goal),
            ("thread/name/set", {"name": "Example"}, metadata),
            ("thread/metadata/update", {"gitInfo": {"branch": "example"}}, metadata),
            ("thread/memoryMode/set", {"mode": "enabled"}, metadata),
            ("thread/section/move", {"sectionId": None}, unsupported + f"section moves: {tid}"),
            ("thread/readState/update", {"operation": {"type": "read"}, "expectedRevision": "test"},
             "thread read state unavailable"),
            ("thread/archive", {}, f"no rollout found for thread id {tid}"),
            ("thread/unarchive", {}, f"no archived rollout found for thread id {tid}"),
            ("thread/delete", {}, f"thread is not persisted and cannot be deleted: {tid}"),
        ], 4):
            reply = await rpc.rpc_raw(index, method, {**base, **fields})
            assert reply.get("error") == {"code": -32600, "message": message}, (method, reply)
        for index, op in enumerate(("add", "remove"), 30):
            reply = await rpc.rpc_raw(index, "thread/attachment/" + op, {**base, **attachment, "payload": {}})
            assert reply["error"] == {"code": -32602, "message": f"thread not found: {tid}"}
        assert await rpc.rpc(32, "thread/attachment/list", base) == {"data": [], "nextCursor": None}
        assert (await rpc.rpc(33, "thread/loaded/list", {}))["data"] == [tid]
        assert (await rpc.rpc(34, "thread/read", base))["thread"]["name"] is None
        await _turn(rpc, 35, tid, "Still live")
        assert not any(e.get("method") in {"thread/queue/changed", "thread/deleted", "thread/archived",
            "thread/name/updated", "thread/section/changed", "thread/attachment/updated"} for e in rpc.transport.all_messages)
        parent = (await rpc.rpc(36, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        stored = {"threadId": parent, "input": [{"type": "text", "text": "Keep persistent follow-up"}]}
        await rpc.rpc(37, "thread/queue/add", {**stored, "clientUserMessageId": "durable"})
    async with _server(tmp_path) as rpc:
        page = await rpc.rpc(2, "thread/queue/list", {"threadId": parent})
        assert [row["input"] for row in page["data"]] == [stored["input"]]
    _assert_absent(tmp_path, tid, "EPHEMERAL_QUEUED")


@pytest.mark.asyncio
async def test_ephemeral_turns_keep_live_context_without_journal_or_runtime_files(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    state = tmp_path / "state"
    owner = runtime.AgentRuntime(metrics_file=state / "metrics.jsonl")
    monkeypatch.setattr(runtime, "_DEFAULT_RUNTIME", owner)

    async def respond(request, reader, writer):
        await send_sse(writer, _responses([("msg_fixture", "final_answer", "EPHEMERAL_ANSWER")]))

    try:
        async with http_endpoint(respond) as endpoint:
            _write_phase_settings(settings, workspace, endpoint)
            async with _desktop_socket(workspace, state / "store") as (rpc, receive, events):
                thread = await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", ephemeral=True,
                                   developerInstructions="EPHEMERAL_DIRECTIVE", approvalPolicy="never")
                tid = thread["thread"]["id"]
                for text in ("EPHEMERAL_QUESTION_ONE", "EPHEMERAL_QUESTION_TWO"):
                    turn = (await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": text}]))["turn"]["id"]
                    async with asyncio.timeout(20):
                        while not (done := [e["params"]["turn"] for e in events if e.get("method") == "turn/completed"
                                           and e["params"]["turn"]["id"] == turn]):
                            await receive()
                    assert done[0]["status"] == "completed", done
                    assert owner.get_run(turn).status == "completed"
                    assert owner.latest_main_run(tid) is None
                    _assert_absent(state, tid, turn, "EPHEMERAL_QUESTION", "EPHEMERAL_DIRECTIVE", "EPHEMERAL_ANSWER")
            assert len(endpoint.requests) == 2
            assert owner.get_run(turn) is None
            second = json.dumps(endpoint.requests[1].body["input"])
            for marker in ("EPHEMERAL_DIRECTIVE", "EPHEMERAL_QUESTION_ONE", "EPHEMERAL_ANSWER", "EPHEMERAL_QUESTION_TWO"):
                assert second.count(marker) == 1
    finally:
        await owner.aclose()
    _assert_absent(state, tid, "EPHEMERAL_QUESTION", "EPHEMERAL_DIRECTIVE", "EPHEMERAL_ANSWER")
