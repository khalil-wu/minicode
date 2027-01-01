"""Official turns use the real scheduler, receipts and cross-window approvals.

Only the external native process is substituted; session, dispatcher, outbox,
conversation persistence and control ownership are the production objects.
"""
from __future__ import annotations

import asyncio
import threading

import pytest

from backend.agent.message import AgentEvent, UserCommand
from backend.official_agents.session_store import OfficialSessionStore
from backend.tests.official_agents.test_official_agent_conversation import official_session
from backend.tests.ws.test_ws_cold_connection import _connection


async def finish_run(host, conversation_id):
    task = host.run_manager.run_tasks.get(conversation_id)
    if task is not None:
        await asyncio.wait_for(asyncio.shield(task), 10)
    async with asyncio.timeout(5):
        while conversation_id in host.run_manager.run_tasks:
            await asyncio.sleep(.01)
    for peer in host.ws_manager.iter_sessions():
        await peer.event_outbox.drain_delivery()
        await peer.event_outbox.drain_persistence()


async def follower_for(host, tmp_path, conversation_id):
    connection = _connection(tmp_path / "follower", "official-follower")
    follower, _ = await host.ws_manager.connect(**connection)
    follower.active_conversation_id = conversation_id
    return follower, connection["websocket"]


@pytest.mark.asyncio
async def test_background_completion_broadcasts_unread_and_survives_reopen(tmp_path, monkeypatch):
    async with official_session(tmp_path, monkeypatch) as (host, socket, _, _, conversation_id):
        follower, follower_socket = await follower_for(host, tmp_path, conversation_id)
        ready, release = asyncio.Event(), asyncio.Event()

        async def driver(spec, *, emit, **kwargs):
            ready.set()
            await release.wait()
            await emit(AgentEvent.agent_message_started(item_id="official-answer"))
            await emit(AgentEvent.agent_message_completed("Background answer", item_id="official-answer"))
            return {"status": "completed"}

        monkeypatch.setattr("backend.official_agents.session_runner.run_official_turn", driver)
        await host.start_agent_run("Background question", conversation_id=conversation_id,
            metadata={"user_message_id": "background-input", "assistant_message_id": "background-answer"})
        await asyncio.wait_for(ready.wait(), 5)
        other = host.conversation_repo.create_conversation()
        host.active_conversation_id = follower.active_conversation_id = other.id
        release.set()
        await finish_run(host, conversation_id)

        fresh = type(host.conversation_repo)(host.conversation_repo.storage_root)
        record = fresh.get_conversation(conversation_id)
        message = record.transcript[-1]
        assert message["content"] == "Background answer"
        assert message["completed_at"] > 0
        assert message["metadata"]["completion_notification"]["should_mark_unread"] is True
        assert record.has_unread_turn is True
        assert record.read_state["firstUnread"] == {"type": "turn", "turnId": message["turn_id"]}
        for target in (socket, follower_socket):
            summaries = [event for event in target.sent if event.get("type") == "conversation.summary.updated"
                and event.get("conversation_id") == conversation_id]
            receipts = [event for event in target.sent if event.get("type") == "thread/readState/changed"
                and event.get("conversation_id") == conversation_id]
            assert summaries[-1]["title"] == "Background question"
            assert summaries[-1]["has_unread_turn"] is True
            assert summaries[-1]["memory_mode"] == "enabled"
            assert summaries[-1]["memory_polluted"] is False
            assert summaries[-1]["memory_pollution_sources"] == []
            assert "Background question" in summaries[-1]["summary"]
            assert "Background answer" in summaries[-1]["summary"]
            assert receipts[-1]["readState"] == record.read_state
        assert len([event for event in socket.sent if event.get("type") == "done"
            and event.get("conversation_id") == conversation_id]) == 1


@pytest.mark.asyncio
async def test_failed_official_turn_restores_the_actual_failure_after_reopen(tmp_path, monkeypatch):
    async with official_session(tmp_path, monkeypatch) as (host, socket, _, _, conversation_id):
        async def driver(spec, **kwargs):
            raise RuntimeError("Native account has expired; sign in again")

        monkeypatch.setattr("backend.official_agents.session_runner.run_official_turn", driver)
        await host.start_agent_run("Check account", conversation_id=conversation_id)
        await finish_run(host, conversation_id)
        fresh = type(host.conversation_repo)(host.conversation_repo.storage_root)
        message = fresh.get_conversation(conversation_id).transcript[-1]
        assert message["terminal_status"] == "failed"
        visible_error = next(event["message"] for event in socket.sent
            if event.get("type") == "error" and event.get("conversation_id") == conversation_id)
        assert visible_error
        assert message["failure_message"] == visible_error
        assert message["failure_recoverable"] is True


@pytest.mark.asyncio
@pytest.mark.parametrize("wrong_id", ["foreign-thread", " ", None])
async def test_codex_resume_rejects_wrong_thread_before_saving_or_sending(tmp_path, wrong_id):
    from unittest.mock import AsyncMock

    from backend.official_agents.codex_runtime import run_codex
    from backend.official_agents.transport import AgentProtocolError
    from backend.tests.official_agents.test_official_agent_transport import peer

    spec = peer(tmp_path, """
for line in sys.stdin:
    request = json.loads(line)
    method = request["method"]
    if method == "turn/start":
        open("sent", "w").close()
    if "id" in request:
        result = {"thread": {"id": %r}} if method == "thread/resume" else {}
        print(json.dumps({"id": request["id"], "result": result}), flush=True)
""" % wrong_id)
    save = AsyncMock()
    async with asyncio.timeout(5):
        with pytest.raises(AgentProtocolError, match="mismatched Codex thread"):
            await run_codex({**spec, "ephemeral_process": True}, prompt="private", session_id="original",
                            model="model-fixture", emit=AsyncMock(), approve=AsyncMock(), save_session=save)
    save.assert_not_awaited()
    assert not (tmp_path / "sent").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("reply", [{"stopReason": "end_turn", "sessionId": "foreign"}, {}])
async def test_antigravity_handoff_requires_confirmation_from_the_new_session(tmp_path, reply):
    from unittest.mock import AsyncMock

    from backend.official_agents.acp_runtime import run_acp
    from backend.official_agents.transport import AgentProtocolError
    from backend.tests.official_agents.test_official_agent_transport import peer

    spec = peer(tmp_path, """
for line in sys.stdin:
    request = json.loads(line)
    method = request["method"]
    result = {}
    if method == "session/new":
        result = {"sessionId": "replacement"}
    elif method == "session/prompt":
        assert request["params"]["sessionId"] == "replacement"
        result = %r
    if "id" in request:
        print(json.dumps({"id": request["id"], "result": result}), flush=True)
""" % reply, provider="antigravity")
    spec["history"] = [{"role": "user", "content": "retained"}]
    async with asyncio.timeout(5):
        with pytest.raises(AgentProtocolError, match="did not confirm the history handoff"):
            await run_acp(spec, prompt="retained", session_id="", model="",
                          emit=AsyncMock(), approve=AsyncMock(), save_session=AsyncMock())


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["rejected", "cancelled"])
async def test_failed_native_handoff_keeps_history_for_next_input(tmp_path, monkeypatch, outcome):
    from backend.official_agents.transport import AgentProtocolError

    async with official_session(tmp_path, monkeypatch) as (host, _, _, _, parent_id):
        repo = host.conversation_repo
        store = OfficialSessionStore(repo)
        calls, in_flight = [], []

        async def driver(spec, *, prompt, session_id, emit, save_session, **kwargs):
            calls.append((session_id, prompt))
            await save_session(f"native-{len(calls)}")
            in_flight.append(store.get(host.active_conversation_id)["native_session_id"])
            if len(calls) == 2:
                if outcome == "cancelled":
                    raise asyncio.CancelledError
                raise AgentProtocolError("Native prompt rejected")
            await emit(AgentEvent.agent_message_completed(f"Reply {len(calls)}", item_id="answer"))
            return {"status": "completed"}

        async def turn(thread, number):
            await host.start_agent_run(f"Input {number}", conversation_id=thread,
                metadata={"user_message_id": f"user-{number}", "assistant_message_id": f"answer-{number}"})
            await finish_run(host, thread)

        monkeypatch.setattr("backend.official_agents.session_runner.run_official_turn", driver)
        await turn(parent_id, 1)
        child = repo.clone_conversation(parent_id)
        host.active_conversation_id = child.id
        await turn(child.id, 2)
        reopened = OfficialSessionStore(type(repo)(repo.storage_root))
        assert reopened.get(child.id)["native_session_id"] == ""
        assert reopened.get(parent_id)["native_session_id"] == "native-1"
        await turn(child.id, 3)
        assert in_flight == ["native-1", "", ""]
        assert [session_id for session_id, _ in calls] == ["", "", ""]
        assert "Input 1" in calls[2][1] and "Reply 1" in calls[2][1] and "Input 3" in calls[2][1]
        assert reopened.get(child.id)["native_session_id"] == "native-3"
        assert reopened.get(parent_id)["native_session_id"] == "native-1"


@pytest.mark.asyncio
async def test_official_recall_retains_account_but_never_resumes_discarded_turns(tmp_path, monkeypatch):
    from backend.conversations.repository import ConversationWriteConflict
    from backend.official_agents.compaction_owner import (
        CompactionOwnerError,
        official_compaction_binding,
        run_official_compaction,
    )

    async with official_session(tmp_path, monkeypatch) as (host, _, _, _, conversation_id):
        calls = []
        repo = host.conversation_repo
        store = OfficialSessionStore(repo)

        async def driver(spec, *, prompt, session_id, emit, save_session, **kwargs):
            calls.append((session_id, prompt, spec["history"]))
            await save_session(f"native-recall-{len(calls)}")
            await emit(AgentEvent.agent_message_completed(f"Reply {len(calls)}", item_id="answer"))
            return {"status": "completed"}

        async def turn(number):
            await host.start_agent_run(f"Input {number}", conversation_id=conversation_id,
                metadata={"user_message_id": f"user-{number}", "assistant_message_id": f"answer-{number}"})
            await finish_run(host, conversation_id)

        monkeypatch.setattr("backend.official_agents.session_runner.run_official_turn", driver)
        await turn(1)
        stale = host.conversation_runtime.prepare_retry_from_message(
            conversation=repo.get_conversation(conversation_id), retry_from_message_id="user-1")
        await turn(2)
        before = store.get(conversation_id)
        assert before["native_session_id"] == "native-recall-2"
        with pytest.raises(ConversationWriteConflict):
            repo.commit_rewind_projection(conversation_id, **stale)
        assert store.get(conversation_id) == before

        command = UserCommand("conversation.truncate", {"client_command_id": "official-recall",
            "conversation_id": conversation_id, "truncate_before_message_id": "user-2",
            "retained_message_ids": ["user-1", "answer-1"]})
        await host.command_dispatcher._dispatch_client_command(command, host.connection_generation)
        reopened = type(repo)(repo.storage_root)
        retained = reopened.get_conversation(conversation_id)
        assert [item["id"] for item in retained.transcript] == ["user-1", "answer-1"]
        binding = await official_compaction_binding(reopened, conversation_id)
        assert binding == {**before, "native_session_id": ""}
        with pytest.raises(CompactionOwnerError, match="official_managed"):
            await run_official_compaction(retained, binding, focus="")

        await turn(3)
        assert [sid for sid, _, _ in calls] == ["", "native-recall-1", ""]
        _, prompt, history = calls[-1]
        assert [entry["content"] for entry in history] == ["Input 1", "Reply 1"]
        assert "Input 3" in prompt and "Input 2" not in prompt and "Reply 2" not in prompt
        assert store.get(conversation_id) == {**before, "native_session_id": "native-recall-3"}


@pytest.mark.asyncio
async def test_retry_dispatch_rewinds_transcript_and_uses_a_new_native_session(tmp_path, monkeypatch):
    async with official_session(tmp_path, monkeypatch) as (host, socket, _, _, conversation_id):
        calls = []

        async def driver(spec, *, prompt, session_id, emit, save_session, **kwargs):
            calls.append({"spec": spec, "prompt": prompt, "session_id": session_id})
            await save_session(f"native-session-{len(calls)}")
            await emit(AgentEvent.agent_message_completed(f"Answer {len(calls)}", item_id="answer"))
            return {"status": "completed"}

        monkeypatch.setattr("backend.official_agents.session_runner.run_official_turn", driver)
        for number in (1, 2):
            await host.start_agent_run(f"Question {number}", conversation_id=conversation_id,
                metadata={"user_message_id": f"input-{number}", "assistant_message_id": f"answer-{number}"})
            await finish_run(host, conversation_id)
        # Cancellation or transport failure can happen before the native
        # driver is registered. Its old session must already be invalid.
        admission = host.conversation_repo.commit_turn_admission
        at_admission = []

        def capture_admission(*args, **kwargs):
            result = admission(*args, **kwargs)
            at_admission.append(OfficialSessionStore(host.conversation_repo).get(conversation_id)["native_session_id"])
            return result

        monkeypatch.setattr(host.conversation_repo, "commit_turn_admission", capture_admission)
        command = UserCommand("user_message", {"client_command_id": "official-retry",
            "conversation_id": conversation_id, "retry_from_message_id": "input-2",
            "content": "Revised question", "user_message_id": "retry-input", "assistant_message_id": "retry-answer"})
        await asyncio.create_task(host.command_dispatcher._dispatch_client_command(command, host.connection_generation))
        await finish_run(host, conversation_id)

        assert at_admission == [""]
        assert len(calls) == 3
        assert calls[1]["session_id"] == "native-session-1"
        assert calls[2]["session_id"] == ""
        retained_context = str(calls[2]["spec"].get("history", [])) + calls[2]["prompt"]
        assert "Question 1" in retained_context and "Answer 1" in retained_context
        assert "Question 2" not in retained_context and "Answer 2" not in retained_context
        assert "Revised question" in calls[2]["prompt"]
        fresh = type(host.conversation_repo)(host.conversation_repo.storage_root)
        messages = fresh.get_conversation(conversation_id).transcript
        assert [message["id"] for message in messages] == ["input-1", "answer-1", "retry-input", "retry-answer"]
        assert OfficialSessionStore(fresh).get(conversation_id)["native_session_id"] == "native-session-3"
        receipt = next(event for event in socket.sent if event.get("type") == "command.result"
            and event.get("client_command_id") == "official-retry" and event.get("data", {}).get("admitted"))
        assert receipt["data"]["retry_from_message_id"] == "input-2"


@pytest.mark.asyncio
async def test_remembered_permission_cannot_follow_an_official_account_rebind(tmp_path, monkeypatch):
    from backend.api import routes_official_conversations as routes

    async with official_session(tmp_path, monkeypatch) as (host, socket, service, first, conversation_id):
        responses = []
        prompts = []

        async def driver(spec, *, approve, emit, **kwargs):
            responses.append(await approve("sample", {"operation": "read", "target": "fixture"}))
            await emit(AgentEvent.agent_message_completed("Done", item_id="answer"))
            return {"status": "completed"}

        async def turn(stage, *, remember=False):
            before = len(responses)
            start = len(socket.sent)
            await host.start_agent_run(f"Request {stage}", conversation_id=conversation_id,
                metadata={"assistant_message_id": f"answer-{stage}", "user_message_id": f"input-{stage}"})
            async with asyncio.timeout(5):
                while not host.turn_wait_state.pending_approvals and len(responses) == before:
                    await asyncio.sleep(.01)
            if host.turn_wait_state.pending_approvals:
                request_id = next(iter(host.turn_wait_state.pending_approvals))
                pending = host.turn_wait_state.pending_approval_payloads[request_id]
                prompts.append((stage, host._pending_request_digest(pending)))
                if len(prompts) > 1:
                    assert not host._resolve_pending_approval(request_id, {
                        "action": "approve", "request_digest": prompts[0][1],
                    })
                response = UserCommand("control_response", {"client_command_id": f"choice-{stage}",
                    "request_id": request_id, "conversation_id": conversation_id,
                    "turn_id": pending["turn_id"], "message_id": f"answer-{stage}",
                    "response": {"subtype": "success", "response": {
                        "action": "approve" if remember else "reject",
                        "remember_for_session": remember, "request_digest": prompts[-1][1],
                    }}})
                await host.command_dispatcher._dispatch_client_command(response, host.connection_generation)
            await finish_run(host, conversation_id)
            assert len(responses) == before + 1 and not host.turn_wait_state.pending_approvals
            events = socket.sent[start:]
            requests = [e["request_id"] for e in events if e["type"] == "control_request"]
            notices = [e for e in events if e["type"] == "approval.cancelled" and e["reason"] == "session_approved"]
            assert len(requests) == 1
            if responses[-1].get("session_approved"):
                assert [(e["conversation_id"], e["request_ids"]) for e in notices] == [(conversation_id, requests)]
            else:
                assert not notices

        monkeypatch.setattr("backend.official_agents.session_runner.run_official_turn", driver)
        await turn("first", remember=True)
        await turn("same")
        assert responses[1].get("session_approved") is True
        await service.update(first, {"enabled": False})
        await service.update(first, {"enabled": True})
        await turn("reenabled", remember=True)
        assert not responses[-1].get("session_approved")
        await turn("same-again")
        assert responses[-1].get("session_approved") is True
        # Identical tool input, session, project, model and provider. Only the
        # connection changes, through the production account switch endpoint.
        other = await service.create({"provider": "codex", "binary_path": service.get_connection_config(first)["binary_path"]})
        second = other["connection"]["id"]
        assert second != first
        await service.start(second, "refresh")
        await service._tasks[second]
        rebound = await routes.rebind_official_conversation(conversation_id,
            routes.OfficialConversationBinding(connection_id=second, model="model-fixture"), session_id=host.session_id)
        assert rebound["binding"]["connection_id"] == second
        await turn("other")
        assert [reply["action"] for reply in responses] == ["approve"] * 4 + ["reject"]
        assert [stage for stage, _ in prompts] == ["first", "reenabled", "other"]
        assert len({digest for _, digest in prompts if digest}) == 3


@pytest.mark.asyncio
async def test_follower_approval_resolves_only_the_original_official_run(tmp_path, monkeypatch):
    async with official_session(tmp_path, monkeypatch) as (host, socket, _, _, conversation_id):
        follower, follower_socket = await follower_for(host, tmp_path, conversation_id)
        responses = []

        async def driver(spec, *, approve, emit, **kwargs):
            responses.append(await approve("shell", {"command": "printf approval-fixture"}))
            await emit(AgentEvent.agent_message_completed("Approved", item_id="answer"))
            return {"status": "completed"}

        monkeypatch.setattr("backend.official_agents.session_runner.run_official_turn", driver)
        await host.start_agent_run("Approval question", conversation_id=conversation_id,
            metadata={"assistant_message_id": "approval-answer"})
        async with asyncio.timeout(5):
            while not host.turn_wait_state.pending_approvals:
                await asyncio.sleep(.01)
        request_id = next(iter(host.turn_wait_state.pending_approvals))
        pending = host.turn_wait_state.pending_approval_payloads[request_id]
        assert pending["conversation_id"] == conversation_id
        assert pending["message_id"] == "approval-answer"
        await follower.reemit_pending_state(conversation_id)
        other = host.conversation_repo.create_conversation()
        host.active_conversation_id = other.id
        command = UserCommand("control_response", {"client_command_id": "follower-official-approval",
            "request_id": request_id, "conversation_id": conversation_id,
            "turn_id": pending["turn_id"], "message_id": "approval-answer",
            "response": {"subtype": "success", "response": {"action": "approve"}}})
        await follower.command_dispatcher._dispatch_client_command(command, follower.connection_generation)
        await finish_run(host, conversation_id)

        assert responses[0]["action"] == "approve"
        assert responses[0]["conversation_id"] == conversation_id
        assert responses[0]["turn_id"] == pending["turn_id"]
        assert host.active_conversation_id == other.id
        assert not host.turn_wait_state.pending_approvals
        assert not follower.turn_wait_state.pending_approvals
        assert any(event.get("type") == "control_request" for event in follower_socket.sent)
        assert any(event.get("client_command_id") == "follower-official-approval"
            and event.get("level") == "success" for event in follower_socket.sent)
        assert not any(event.get("client_command_id") == "follower-official-approval" for event in socket.sent)
        assert host.conversation_repo.get_conversation(conversation_id).transcript[-1]["content"] == "Approved"


@pytest.mark.asyncio
async def test_disable_during_session_preparation_never_starts_driver(tmp_path, monkeypatch):
 async with official_session(tmp_path, monkeypatch) as (host,socket,service,cid,conversation_id):
  reached=threading.Event(); released=threading.Event(); started=[]
  original=OfficialSessionStore.update
  def paused(self, conversation, **changes):
   if changes.get('native_session_id')=='':
    reached.set(); released.wait(5)
   return original(self,conversation,**changes)
  monkeypatch.setattr(OfficialSessionStore,'update',paused)
  async def driver(spec,**kwargs):
   started.append(service.get_connection_config(cid)['enabled'])
   await kwargs['emit'](AgentEvent.agent_message_completed('native started',item_id='answer'))
   return {'status':'completed'}
  monkeypatch.setattr('backend.official_agents.session_runner.run_official_turn',driver)
  await host.start_agent_run('race fixture',conversation_id=conversation_id)
  async with asyncio.timeout(5):
   while not reached.is_set():await asyncio.sleep(.01)
  await service.update(cid,{'enabled':False})
  released.set()
  await finish_run(host,conversation_id)
  assert started == []


@pytest.mark.asyncio
async def test_official_turn_emits_schema_complete_summary_plan_diff_thinking_and_skips_empty_read_state(tmp_path, monkeypatch):
    async with official_session(tmp_path, monkeypatch) as (host, socket, _, _, conversation_id):
        async def driver(spec, *, emit, **kwargs):
            await emit(AgentEvent.thinking_chunk(
                "Plan step 1",
                item_id="reason-1",
                source="provider",
                provider_reasoning_type="reasoning_summary_text",
            ))
            await emit(AgentEvent("agent_message.delta", {"item_id": "empty-msg", "delta": ""}))
            await emit(AgentEvent.thinking_chunk("", item_id="empty-think", lifecycle="end"))
            await emit(AgentEvent.tool_call("cmd-1", "commandExecution", {"command": "ls"}, activity_kind="commandExecution"))
            res = AgentEvent.tool_result("cmd-1", "ok", tool_name="commandExecution", activity_kind="commandExecution", duration_ms=12)
            res.data["exit_code"] = 0
            await emit(res)
            await emit(AgentEvent.turn_plan_updated(
                thread_id="",
                turn_id="",
                plan=[{"step": "Verify", "status": "in_progress"}],
                explanation="Testing",
            ))
            await emit(AgentEvent.turn_diff_updated(
                thread_id="",
                turn_id="",
                diff="diff --git a/a.py b/a.py\n",
                revision=1,
            ))
            await emit(AgentEvent("context_usage", {"used": 1200, "limit": 200000}))
            await emit(AgentEvent.agent_message_completed("Final verified answer", item_id="ans-1"))
            return {"status": "completed", "usage": {"input_tokens": 100, "output_tokens": 20}}

        monkeypatch.setattr("backend.official_agents.session_runner.run_official_turn", driver)
        await host.start_agent_run("Verify protocol", conversation_id=conversation_id,
            metadata={"user_message_id": "proto-u1", "assistant_message_id": "proto-a1"})
        await finish_run(host, conversation_id)

        summary_events = [e for e in socket.sent if e.get("type") == "conversation.summary.updated" and e.get("conversation_id") == conversation_id]
        assert summary_events
        latest_summary = summary_events[-1]
        assert latest_summary["memory_mode"] in {"enabled", "disabled", "polluted"}
        assert isinstance(latest_summary["memory_polluted"], bool)
        assert isinstance(latest_summary["memory_pollution_sources"], list)
        assert latest_summary["title"] == "Verify protocol"
        assert "Final verified answer" in latest_summary["summary"]
        assert latest_summary["updated_at"]

        # thread/readState/changed must only be emitted with a non-empty readState.
        receipts = [e for e in socket.sent if e.get("type") == "thread/readState/changed" and e.get("conversation_id") == conversation_id]
        assert all(isinstance(r.get("readState"), dict) and bool(r.get("readState")) for r in receipts)

        plan_ev = next(e for e in socket.sent if e.get("type") == "turn.plan.updated")
        assert plan_ev["thread_id"] == conversation_id
        diff_ev = next(e for e in socket.sent if e.get("type") == "turn.diff.updated")
        assert diff_ev["thread_id"] == conversation_id

        # Wire envelope rejects empty-string task_id/turn_id/event_id; ensure none are emitted empty.
        assert all(("task_id" not in e) or (isinstance(e["task_id"], str) and bool(e["task_id"].strip())) for e in socket.sent)
        run_started = next(e for e in socket.sent if e.get("type") == "agent.run.started")
        assert isinstance(run_started.get("task_id"), str) and bool(run_started["task_id"].strip())
        run_completed = next(e for e in socket.sent if e.get("type") == "agent.run.completed")
        assert run_completed.get("task_id") == run_started["task_id"]

        fresh = type(host.conversation_repo)(host.conversation_repo.storage_root)
        record = fresh.get_conversation(conversation_id)
        stored_msg = record.transcript[-1]
        assert stored_msg["metadata"]["turn_diff"]["thread_id"] == conversation_id
        assert stored_msg["metadata"]["turn_diff"]["message_id"] == "proto-a1"
        thinking_blocks = [b for b in stored_msg["blocks"] if b.get("type") == "thinking"]
        assert thinking_blocks[0]["source"] == "provider"
        assert thinking_blocks[0]["provider_reasoning_type"] == "reasoning_summary_text"


def test_official_runtime_normalizers_enforce_ws_contracts():
    from backend.official_agents.codex_runtime import _codex_retry_progress_event, _normalize_plan_status, _sanitize_command_actions
    from backend.official_agents.sdk_runtime import _agent_event
    from backend.official_agents.session_runner import _normalize_user_input_questions

    assert _normalize_plan_status("inProgress") == "in_progress"
    assert _normalize_plan_status("completed") == "completed"
    assert _normalize_plan_status("unknown") == "pending"

    retry_ev = _codex_retry_progress_event("t1", 1, {"error": {"message": "Reconnecting... 6/5"}})
    assert retry_ev.data["retry_attempt"] == 6
    assert retry_ev.data["max_retries"] == 6

    actions = _sanitize_command_actions([
        {"type": "read", "command": "cat a.py", "name": "a.py", "path": "a.py"},
        {"type": "read", "command": "bad", "name": "x", "path": ""},
        {"type": "futureType", "command": "noop"},
    ])
    assert actions == [{"type": "read", "command": "cat a.py", "name": "a.py", "path": "a.py"}]

    questions = _normalize_user_input_questions([
        {"question": "Pick one?", "header": None, "options": [{"label": "Yes"}, {"label": ""}]},
        {"question": "   "},
        "invalid",
    ])
    assert questions == [{"id": "q_1", "header": "", "question": "Pick one?", "options": [{"label": "Yes", "description": ""}]}]

    assert _agent_event({"kind": "text_delta", "id": "m1", "text": ""}) is None
    assert _agent_event({"kind": "thinking", "id": "th1", "lifecycle": "delta", "text": ""}) is None
    assert _agent_event({"kind": "tool_output", "id": "t1", "text": ""}) is None
    end_ev = _agent_event({"kind": "tool_end", "id": "t1", "text": "done", "status": "completed"})
    assert end_ev is not None and end_ev.data["status"] == "success"

