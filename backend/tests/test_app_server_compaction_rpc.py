"""Manual compaction admission, replacement and history through the real RPC session."""
from __future__ import annotations

import asyncio

import pytest

from backend.agent.codex_prompts import CODEX_SUMMARIZATION_PROMPT
from backend.agent.conversation_query_guard import conversation_query_guards
from backend.app_server.protocol import INTERNAL_ERROR, INVALID_REQUEST
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.llm.base import StreamEvent, StreamEventType
from backend.tests.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
from backend.tests.test_app_server_remote_control_user_verification import QueueTransport, connected
from backend.tests.test_app_server_wave43_parity import _ScriptedLLM, _Step


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["replace", "interrupt", "failure", "shutdown"])
async def test_manual_compaction_owns_its_turn_and_commits_only_on_success(tmp_path, monkeypatch, action):
    _isolate_settings_env(monkeypatch, tmp_path)
    waiting = asyncio.Event()
    release = asyncio.Event()

    class PausedModel(_ScriptedLLM):
        async def stream_chat(self, messages, **kwargs):
            assert messages[-1].content == CODEX_SUMMARIZATION_PROMPT
            if not waiting.is_set():
                waiting.set()
                try:
                    await release.wait()
                except asyncio.CancelledError:
                    # Even an adapter that ignores cancellation cannot overwrite the replacement.
                    pass
                if action == "failure":
                    yield StreamEvent(type=StreamEventType.ERROR, content="fixture provider rejected compaction",
                                      raw={"provider_error_type": "bad_request", "status_code": 400})
                    return
            async for event in super().stream_chat(messages, **kwargs):
                yield event

    model = PausedModel([_Step(content="Discarded"), _Step(content="Replacement")])
    repo_path = tmp_path / "repository"
    service = AppServerService(
        repository=ConversationRepository(repo_path), default_workspace=tmp_path, llm_factory=lambda _: model,
    )
    transport = QueueTransport()
    try:
        async with asyncio.timeout(15), connected(service, transport=transport) as client:
            thread = (await client.request("thread/start", {"cwd": str(tmp_path)}))["result"]["thread"]
            tid = thread["id"]
            for invalid, reason in [("bad-id", "invalid thread id"),
                                    ("67e55044-10b1-426f-9247-bb680e5fe0c8", "thread not found")]:
                rejected = await client.request("thread/compact/start", {"threadId": invalid})
                assert rejected["error"]["code"] == INVALID_REQUEST
                assert reason in rejected["error"]["message"]
            transport.block_id = "blocked"
            await client.send("thread/compact/start", {"threadId": tid}, request_id="blocked")
            await transport.write_entered.wait()
            assert not waiting.is_set()
            assert not service._active_turn_ids_for(tid)
            assert conversation_query_guards().active_claim(tid) is None
            transport.write_release.set()
            assert (await client.receive("blocked"))["result"] == {}
            await waiting.wait()
            [active] = service._all_active_turns_for(tid)
            assert active.task_kind == "compact" and not active.accepting_steer
            assert conversation_query_guards().active_claim(tid) is not None
            assert await service.suspend_turn_and_shutdown(tid) == {"status": "unsupportedTask"}
            rejected = await client.request("turn/start", {"threadId": tid, "input": "Not steerable"})
            assert rejected["error"]["code"] == INTERNAL_ERROR
            assert "ActiveTurnNotSteerable { turn_kind: Compact }" in rejected["error"]["message"]
            if action == "replace":
                assert (await client.request("thread/compact/start", {"threadId": tid}))["result"] == {}
            elif action == "interrupt":
                assert (await client.request("turn/interrupt", {"threadId": tid, "turnId": active.turn_id}))["result"] == {}
            elif action == "shutdown":
                await service.shutdown()
            else:
                release.set()
            await active.completed_event.wait()
            statuses = ["failed" if action == "failure" else "interrupted"]
            if action == "replace":
                statuses.append("completed")
            if action != "shutdown":
                def terminals():
                    return [e["params"]["turn"] for e in client.notifications if e.get("method") == "turn/completed"]

                while len(terminals()) < len(statuses):
                    client.notifications.append(await transport.outgoing.get())
                assert [t["status"] for t in terminals()] == statuses
                assert all(t["itemsView"] == "notLoaded" and t["items"] == [] for t in terminals())
                assert terminals()[0]["id"] == active.turn_id
                completed = [e for e in client.notifications if e.get("method") == "item/completed"]
                assert len(completed) == (1 if action == "replace" else 0)
                if action == "failure":
                    errors = [e["params"] for e in client.notifications if e.get("method") == "error"]
                    assert len(errors) == 1 and not errors[0]["willRetry"]
                    assert errors[0]["error"] == terminals()[0]["error"]
                    assert "fixture provider rejected" in errors[0]["error"]["message"]
            assert not service._active_turn_ids_for(tid)
            assert conversation_query_guards().active_claim(tid) is None
        cold = ConversationRepository(repo_path)
        record = cold.get_conversation(tid)
        assert record.transcript[0]["terminal_status"] == statuses[0]
        assert record.transcript[0]["excludeFromContext"] is True
        assert "Discarded" not in str(record.context_snapshot)
        assert "Discarded" not in str(record.compaction_summary)
        if action == "replace":
            assert record.compaction_summary == "Replacement"
            assert record.transcript[-1]["turn_id"] != active.turn_id
        reopened = AppServerService(repository=cold, default_workspace=tmp_path)
        try:
            async with connected(reopened) as reader:
                restored = await reader.request("thread/resume", {"threadId": tid})
                turns = restored["result"]["thread"]["turns"]
                assert [t["status"] for t in turns] == statuses
                assert turns[0]["items"] == [] and turns[0]["id"] == active.turn_id
                if action == "replace":
                    assert [item["type"] for item in turns[1]["items"]] == ["contextCompaction"]
                if action == "failure":
                    assert "fixture provider rejected" in turns[0]["error"]["message"]
        finally:
            await reopened.shutdown()
    finally:
        release.set()
        if action != "shutdown" or not service._draining:
            await service.shutdown()
