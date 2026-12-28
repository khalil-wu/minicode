"""Thread queue RPC behavior from codex-rs 37103d7f, thread_queue_processor.rs and ext/queue."""
from __future__ import annotations

import asyncio

import pytest

from backend.app_server.protocol import INVALID_REQUEST, METHOD_NOT_FOUND
from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_remote_control_user_verification import connected, service_factory
from backend.tests.app_server.test_app_server_fork_lineage import _server
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env


@pytest.mark.asyncio
async def test_queue_rpc_edits_survive_restart_and_start_only_after_resume(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    calls = []
    async with _server(tmp_path, calls) as rpc:
        tid = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        thread = {"threadId": tid}
        for index, alias in enumerate(("enqueue", "cancel", "clear"), 3):
            reply = await rpc.rpc_raw(index, f"thread/queue/{alias}", thread)
            assert reply["error"]["code"] == METHOD_NOT_FOUND
        ids = []
        for index, text in enumerate(("Discard", "Original"), 6):
            added = await rpc.rpc(index, "thread/queue/add", {
                **thread, "clientUserMessageId": f"client-{index}", "input": [{"type": "text", "text": text}],
                "responsesapiClientMetadata": {"source": "composer"},
            })
            ids.append(added["queuedSubmission"]["id"])
        target = {**thread, "queuedSubmissionId": ids[1]}
        edited = [{"type": "text", "text": "Edited question from queue"}]
        await rpc.rpc(8, "thread/queue/update", {**target, "input": edited})
        await rpc.rpc(9, "thread/queue/reorder", {**thread, "queuedSubmissionIds": ids[::-1]})
        assert [item["id"] for item in (await rpc.rpc(10, "thread/queue/list", thread))["data"]] == ids[::-1]
        assert await rpc.rpc(11, "thread/queue/delete", {**thread, "queuedSubmissionId": ids[0]}) == {"deleted": True}

    async with _server(tmp_path, calls) as rpc:
        reply = await rpc.rpc_raw(2, "thread/queue/start", target)
        assert reply.get("error") == {
            "code": INVALID_REQUEST, "message": "resume the thread before starting a queued message",
        }
        assert not calls
        assert not any(m.get("method") == "thread/queue/changed" for m in rpc.transport.all_messages)
        item, = (await rpc.rpc(3, "thread/queue/list", thread))["data"]
        assert item["id"] == ids[1] and item["clientUserMessageId"] == "client-7"
        assert item["input"] == edited and item["responsesapiClientMetadata"] == {"source": "composer"}
        await rpc.rpc(4, "thread/resume", thread)
        result = await rpc.rpc(5, "thread/queue/start", target)
        done = await rpc.wait_for_notification("turn/completed")
        assert done["params"]["turn"]["id"] == result["turn"]["id"]
        assert done["params"]["turn"]["status"] == "completed"
        assert len(calls) == 1 and str(calls[0]).count("Edited question from queue") == 1
        assert not (await rpc.rpc(6, "thread/queue/list", thread))["data"]
        missing = await rpc.rpc_raw(7, "thread/queue/start", target)
        assert missing["error"] == {"code": INVALID_REQUEST, "message": f"queued submission not found: {ids[1]}"}

    async with _server(tmp_path, calls) as rpc:
        assert not (await rpc.rpc(2, "thread/queue/list", thread))["data"]
        assert len(calls) == 1


@pytest.mark.asyncio
async def test_queue_methods_require_experimental_api_before_touching_storage(tmp_path, service_factory):
    service = service_factory(repository=ConversationRepository(tmp_path / "store"))
    thread = {"threadId": service.repository.create_conversation().id}
    submission = {"queuedSubmissionId": "q1"}
    data = {"input": [{"type": "text", "text": "queued"}]}
    async with connected(service, experimental=False) as client:
        for operation, fields in (
            ("add", {**data, "clientUserMessageId": "client-1"}), ("list", {}),
            ("update", {**submission, **data}), ("delete", submission),
            ("reorder", {"queuedSubmissionIds": []}), ("start", {}),
        ):
            method = f"thread/queue/{operation}"
            response = await client.request(method, {**thread, **fields})
            assert response.get("error") == {
                "code": INVALID_REQUEST, "message": f"{method} requires experimentalApi capability",
            }
        assert not service._queued_messages


@pytest.mark.asyncio
async def test_queue_read_waits_for_same_thread_edit_without_blocking_another_thread(tmp_path, service_factory, monkeypatch):
    service = service_factory(repository=ConversationRepository(tmp_path / "store"))
    thread = {"threadId": service.repository.create_conversation().id}
    other = {"threadId": service.repository.create_conversation().id}
    async with connected(service) as writer, connected(service) as reader:
        added = await writer.request("thread/queue/add", {
            **thread, "input": [{"type": "text", "text": "before"}], "clientUserMessageId": "client-1",
        })
        qid = added["result"]["queuedSubmission"]["id"]
        syncing, release = asyncio.Event(), asyncio.Event()
        sync = service._sync_thread_queue_to_shared_durable_async

        async def hold_sync(tid):
            syncing.set()
            await release.wait()
            await sync(tid)

        monkeypatch.setattr(service, "_sync_thread_queue_to_shared_durable_async", hold_sync)
        edited = [{"type": "text", "text": "after"}]
        reads = []
        read = reader.session._request_handlers["thread/queue/list"]

        async def record_read(params, session):
            reads.append(params["threadId"])
            return await read(params, session)

        monkeypatch.setitem(reader.session._request_handlers, "thread/queue/list", record_read)
        try:
            update = await writer.send("thread/queue/update", {**thread, "queuedSubmissionId": qid, "input": edited})
            await asyncio.wait_for(syncing.wait(), 5)
            pending = await reader.send("thread/queue/list", thread)
            assert (await reader.request("thread/queue/list", other))["result"]["data"] == []
            assert reads == [other["threadId"]]
        finally:
            release.set()
        assert (await writer.receive(update))["result"]["queuedSubmission"]["input"] == edited
        rows = (await reader.receive(pending))["result"]["data"]
        assert [row["input"] for row in rows] == [edited]
        assert not service._request_serialization_queues._queues
