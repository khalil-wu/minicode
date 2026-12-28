from __future__ import annotations

import asyncio
from copy import deepcopy
from datetime import UTC, datetime
import json

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import ExecutionJournal, execution_journal_owner, turn_input_consumption_id, turn_user_prompt_id
from backend.agent.message import UserCommand
from backend.agent.runtime import default_runtime
from backend.conversations.public_projection import project_public_transcript_message
from backend.llm.base import LLMMessage
from backend.tests.protocol.test_user_input_presentation_chain import session_for
from backend.ws.utils import normalize_user_input_metadata


@pytest.mark.asyncio
@pytest.mark.parametrize("publication", ["database_only", "prompt_published", "consumed"])
@pytest.mark.parametrize("steered", [False, True])
async def test_real_replay_uses_the_committed_user_and_admission_owner(tmp_path, monkeypatch, publication, steered):
    monkeypatch.chdir(tmp_path)
    session, conversation, adapter = session_for(tmp_path, monkeypatch)
    runtime = default_runtime()
    prior = runtime.start_run(conversation_id=conversation.id, session_id=session.session_id)
    source = session.conversation_repo.create_conversation(title="Source before recovery")
    content = (f"<codex_delegation><source_thread_id>{source.id}</source_thread_id>"
        "<input>保留来源 &amp; 恢复输入</input></codex_delegation>")
    origin = session.run_manager.durable_client_commands.path.stem
    packet = {"conversation_id": conversation.id, "content": content,
        "display_content": "保留来源 & 恢复输入", "attachments": [], "permission_mode": "bypass",
        "metadata": {"source": "codex_delegation", "source_thread_id": source.id},
        "client_command_id": "restored-command", "user_message_id": "restored-user",
        "assistant_message_id": "restored-answer", "_client_queue_key": origin}
    user = {"id": packet["user_message_id"], "role": "user", "content": content,
        "display_content": packet["display_content"], "metadata": packet["metadata"],
        "attachments": [], "timestamp": datetime.now(UTC).isoformat(),
        **({"steered": True, "steer_target_message_id": "prior-physical-answer"} if steered else {})}
    context = ContextBuilder(conversation_id=conversation.id)
    context._history_store.append(LLMMessage(role="user", content=content, is_user_input=True))
    snapshot = context.export_snapshot()
    snapshot["turn_admissions"] = {user["id"]: {
        "history_start": 0, "history_end": 1, "run_id": prior.run_id,
        "client_command_id": packet["client_command_id"], "client_queue_key": origin,
        "assistant_message_id": packet["assistant_message_id"],
    }}
    prior_assistant = {"id": user["steer_target_message_id"], "role": "assistant", "content": "",
        "turn_id": prior.run_id, "terminal_status": "partial",
        "blocks": [{"type": "user_input", "userMessageId": user["id"]}]} if steered else None
    session.conversation_repo.commit_turn_admission(conversation.id, user_message=user,
        context_snapshot=snapshot, expected_revision=conversation.revision, assistant_message=prior_assistant)
    journal = runtime.execution_journal(execution_journal_owner(
        "conversation", session.conversation_repo.store_instance_id(), conversation.id))
    prompt_id = turn_user_prompt_id(session.conversation_repo.store_instance_id(), conversation.id, user["id"])
    prompt = {"content": content, "provider_content": content, "conversation_id": conversation.id,
        "user_message_id": user["id"], "client_command_id": packet["client_command_id"],
        "client_queue_key": origin, "assistant_message_id": packet["assistant_message_id"],
        "attachments": [], "display_content": packet["display_content"], "metadata": packet["metadata"],
        "context_snapshot": deepcopy(snapshot), "user_message": project_public_transcript_message(user)}
    if publication != "database_only":
        journal.append_once("user_prompt", prompt, event_id=prompt_id)
    if publication == "consumed":
        journal.append_once("system", {"lifecycle": "turn_input_consumed", "conversation_id": conversation.id,
            "user_message_id": user["id"], "client_command_id": packet["client_command_id"],
            "client_queue_key": origin, "assistant_message_id": packet["assistant_message_id"], "run_id": prior.run_id},
            event_id=turn_input_consumption_id(user["id"], packet["client_command_id"]))
    runtime.commit_terminal(prior.run_id, "interrupted", terminal_reason="runtime_interrupted")
    try:
        await asyncio.wait_for(session.command_dispatcher._dispatch_client_command(
            UserCommand("user_message", packet), session.connection_generation), 30)
        await asyncio.gather(*tuple(session.execution_cleanup_tasks))
        await session.event_outbox.drain_delivery()
        saved = session.conversation_repo.get_conversation(conversation.id)
        events = session.ws.messages
        (tmp_path / "observed-restored-events.json").write_text(json.dumps({
            "publication": publication, "steered": steered,
            "before_user": user, "after_users": [row for row in saved.transcript if row["role"] == "user"],
            "after_assistants": [row for row in saved.transcript if row["role"] == "assistant"],
            "events": events, "model_requests": len(adapter.requests),
            "after_admission": saved.context_snapshot["turn_admissions"][user["id"]],
        }, ensure_ascii=False, indent=2) + "\n")
        assert [row for row in saved.transcript if row["role"] == "user"] == [user]
        if steered:
            assert next(row for row in saved.transcript if row["id"] == user["steer_target_message_id"]) == (
                project_public_transcript_message(prior_assistant))
        items = [event for event in events if event["type"] in {"item.started", "item.completed"}
            and event.get("item", {}).get("type") == "user_message"]
        if publication == "consumed":
            assert items == [] and not adapter.requests
            assert any(event["type"] == "command.result" and event.get("data", {}).get("consumed") for event in events)
            return
        assert [event["type"] for event in items] == ["item.started", "item.completed"]
        assert all(event["item"]["message"] == project_public_transcript_message(user) for event in items)
        started = next(event for event in events if event["type"] == "agent.run.started")
        assert events.index(started) < events.index(items[0]) < events.index(items[1])
        assert len(adapter.requests) == 1
        assert sum(message.role == "user" and isinstance(message.content, str) and content in message.content
            for message in adapter.requests[0]) == 1
        assert any(event["type"] == "done" and event.get("status") == "completed" for event in events)
        assert any(row["id"] == packet["assistant_message_id"] and row["terminal_status"] == "completed" for row in saved.transcript)
        answer = next(row for row in saved.transcript if row["id"] == packet["assistant_message_id"])
        assert [block for block in answer["blocks"] if block["type"] == "user_input"] == (
            [{"type": "user_input", "userMessageId": user["id"]}] if steered else [])
        assert all(event["message_id"] == packet["assistant_message_id"] for event in items)
        if steered:
            assert all(event["item"]["message"]["steer_target_message_id"] == user["steer_target_message_id"] for event in items)
            assert all(event["message_id"] != user["steer_target_message_id"] for event in items)
        recorded_prompt = journal.get_event(prompt_id)
        assert recorded_prompt is not None and recorded_prompt.payload == prompt
        consumed = journal.get_event(turn_input_consumption_id(user["id"], packet["client_command_id"]))
        assert consumed is not None and consumed.payload["run_id"] == started["run_id"]
        assert saved.context_snapshot["turn_admissions"][user["id"]]["run_id"] == started["run_id"]
        receipts = [event for event in events if event["type"] == "command.result"
            and event.get("data", {}).get("admitted")]
        assert len(receipts) == 1
        assert events.index(items[1]) < events.index(receipts[0])
        assert receipts[0]["data"]["run_id"] == started["run_id"]
        published_count = len(events)
        await asyncio.wait_for(session.command_dispatcher._dispatch_client_command(
            UserCommand("user_message", deepcopy(packet)), session.connection_generation), 30)
        await session.event_outbox.drain_delivery()
        repeated = events[published_count:]
        assert len(adapter.requests) == 1
        assert not any(event["type"] in {"agent.run.started", "item.started", "item.completed"} for event in repeated)
        receipt = next(event for event in repeated if event["type"] == "command.result"
            and event.get("data", {}).get("consumed"))
        assert receipt["data"]["run_id"] == started["run_id"]
        assert session.conversation_repo.get_conversation(conversation.id).transcript == saved.transcript
        (tmp_path / "observed-repeated-events.json").write_text(json.dumps({
            "publication": publication, "steered": steered, "events": repeated, "model_requests": len(adapter.requests),
        }, ensure_ascii=False, indent=2) + "\n")
    finally:
        await session.session_lifecycle.shutdown(reason="restored-admission-test")


@pytest.mark.asyncio
async def test_replay_after_real_admission_publication_failure_preserves_accepted_model_window(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    session, conversation, adapter = session_for(tmp_path, monkeypatch)
    source = session.conversation_repo.create_conversation(title="Actual recovery source")
    content = (f"<codex_delegation><source_thread_id>{source.id}</source_thread_id>"
        "<input>继续真正已提交的输入</input></codex_delegation>")
    packet = {"conversation_id": conversation.id, "content": content,
        "display_content": "继续真正已提交的输入", "attachments": [], "permission_mode": "bypass",
        "client_command_id": "publication-command", "user_message_id": "publication-user",
        "assistant_message_id": "publication-answer",
        "_client_queue_key": session.run_manager.durable_client_commands.path.stem}
    append = ExecutionJournal.append_once_many

    def interrupt_publication(journal, entries):
        if any(kind == "user_prompt" for kind, _payload, _event_id in entries):
            raise OSError("publication interrupted after the actual admission commit")
        return append(journal, entries)

    try:
        with monkeypatch.context() as interrupted:
            interrupted.setattr(ExecutionJournal, "append_once_many", interrupt_publication)
            await asyncio.wait_for(session._run_agent(content, conversation_id=conversation.id,
                metadata={**normalize_user_input_metadata(packet),
                    **{key: packet[key] for key in (
                        "client_command_id", "user_message_id", "assistant_message_id", "_client_queue_key")}}), 30)
        await session.event_outbox.drain_delivery()
        before = session.conversation_repo.get_conversation(conversation.id)
        user = next(row for row in before.transcript if row["id"] == packet["user_message_id"])
        boundary = before.context_snapshot["turn_admissions"][user["id"]]
        accepted = before.context_snapshot["history"][boundary["history_end"] - 1]
        assert accepted["accepted_input"]["message_id"] == user["id"]
        assert accepted["is_user_input"] is True
        assert user["metadata"] == {"source": "codex_delegation", "source_thread_id": source.id}
        assert not adapter.requests
        journal = default_runtime().execution_journal(execution_journal_owner(
            "conversation", session.conversation_repo.store_instance_id(), conversation.id))
        prompt_id = turn_user_prompt_id(session.conversation_repo.store_instance_id(), conversation.id, user["id"])
        assert journal.get_event(prompt_id) is None
        assert journal.get_event(turn_input_consumption_id(user["id"], packet["client_command_id"])) is None
        recovery_start = len(session.ws.messages)
        await asyncio.wait_for(session.command_dispatcher._dispatch_client_command(
            UserCommand("user_message", deepcopy(packet)), session.connection_generation), 30)
        await asyncio.gather(*tuple(session.execution_cleanup_tasks))
        await session.event_outbox.drain_delivery()
        saved = session.conversation_repo.get_conversation(conversation.id)
        recovered = session.ws.messages[recovery_start:]
        assert [row for row in saved.transcript if row["role"] == "user"] == [user]
        assert len(adapter.requests) == 1
        users = [message for message in adapter.requests[0] if message.is_user_input]
        assert len(users) == 1
        assert users[0].content == accepted["content"]
        assert users[0].accepted_input == accepted["accepted_input"]
        assert any(event["type"] == "done" and event.get("status") == "completed" for event in recovered)
        started = next(event for event in recovered if event["type"] == "agent.run.started")
        assert started["run_id"] != boundary["run_id"]
        assert saved.context_snapshot["turn_admissions"][user["id"]]["run_id"] == started["run_id"]
        prompt = journal.get_event(prompt_id)
        assert prompt.payload["provider_content"] == content
        assert prompt.payload["user_message"] == project_public_transcript_message(user)
        assert prompt.payload["context_snapshot"] == before.context_snapshot
        (tmp_path / "observed-real-publication-recovery.json").write_text(json.dumps({
            "before_user": user, "accepted_input": accepted, "before_admission": boundary,
            "after_admission": saved.context_snapshot["turn_admissions"][user["id"]],
            "events": recovered, "model_requests": len(adapter.requests),
        }, ensure_ascii=False, indent=2) + "\n")
    finally:
        await session.session_lifecycle.shutdown(reason="publication-recovery-test")
