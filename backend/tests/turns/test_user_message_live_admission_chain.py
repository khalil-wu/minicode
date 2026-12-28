from __future__ import annotations

import asyncio

import pytest

from backend.agent.message import UserCommand
from backend.conversations.public_projection import project_public_transcript_message
from backend.conversations.repository import ConversationRepository
from backend.tests.turns.test_cross_window_queue_ownership import _manager
from backend.tests.protocol.test_user_input_presentation_chain import session_for
from backend.ws.utils import normalize_user_input_metadata


@pytest.mark.asyncio
@pytest.mark.parametrize("origin", ["ordinary", "external_queue"])
async def test_real_turn_publishes_committed_user_lifecycle_before_receipt(tmp_path, monkeypatch, origin):
    monkeypatch.chdir(tmp_path)
    session, conversation, adapter = session_for(tmp_path, monkeypatch)
    source = session.conversation_repo.create_conversation(title="Actual source thread")
    display = "来自另一段聊天的真实输入" if origin == "external_queue" else "An ordinary admitted input"
    content = (f"<codex_delegation><source_thread_id>{source.id}</source_thread_id>"
        f"<input>{display}</input></codex_delegation>" if origin == "external_queue" else display)
    packet = {"conversation_id": conversation.id, "content": content,
        "display_content": display, "attachments": [], "permission_mode": "bypass",
        "user_message_id": f"{origin}-user", "assistant_message_id": f"{origin}-assistant",
        "client_command_id": f"{origin}-command",
        **({"metadata": {"source": "codex_delegation", "source_thread_id": source.id}}
           if origin == "external_queue" else {})}
    try:
        if origin == "external_queue":
            # A different queue owner writes the input. The receiver has no
            # local composer submission and starts the actual shared dispatch.
            with _manager(session.conversation_repo, "external-source-window") as writer:
                packet["_client_queue_key"] = writer.durable_client_commands.path.stem
                writer.enqueue_user_message(conversation.id, UserCommand("user_message", packet))
                session.schedule_next_queued_user_message(conversation.id)
                tasks = tuple(session.command_dispatcher.execution_command_tasks)
                assert tasks
                await asyncio.wait_for(asyncio.gather(*tasks), 30)
            assert not session.run_manager.queued_user_messages(conversation.id)
        else:
            await asyncio.wait_for(session._run_agent(content, conversation_id=conversation.id,
                metadata={**normalize_user_input_metadata(packet),
                    "user_message_id": packet["user_message_id"],
                    "assistant_message_id": packet["assistant_message_id"],
                    "client_command_id": packet["client_command_id"]}), 25)
        await session.event_outbox.drain_delivery()
        saved = ConversationRepository(tmp_path / "conversations").get_conversation(conversation.id)
        user = next(message for message in saved.transcript if message["id"] == packet["user_message_id"])
        events = session.ws.messages
        lifecycle = [event for event in events if event["type"] in {"item.started", "item.completed"}
            and event.get("item", {}).get("type") == "user_message"]
        assert [event["type"] for event in lifecycle] == ["item.started", "item.completed"]
        assert lifecycle[0]["item"] == lifecycle[1]["item"] == {
            "type": "user_message", "id": user["id"], "message": project_public_transcript_message(user)}
        assert all(event["conversation_id"] == conversation.id
            and event["message_id"] == packet["assistant_message_id"] for event in lifecycle)
        started = next(event for event in events if event["type"] == "agent.run.started")
        receipt = next(event for event in events if event["type"] == "command.result"
            and event.get("command") == "user_message" and event.get("data", {}).get("admitted"))
        assert started["turn_id"] == lifecycle[0]["turn_id"] == lifecycle[1]["turn_id"]
        assert events.index(started) < events.index(lifecycle[0]) < events.index(lifecycle[1]) < events.index(receipt)
        assert user["content"] == content and user["display_content"] == display
        if origin == "external_queue":
            assert user["metadata"] == packet["metadata"]
        answer = next(message for message in saved.transcript if message["id"] == packet["assistant_message_id"])
        assert not any(block["type"] == "user_input" for block in answer["blocks"])
        assert len(adapter.requests) == 1
        assert any(message.role == "user" and isinstance(message.content, str)
            and content in message.content for message in adapter.requests[0])
    finally:
        await session.session_lifecycle.shutdown(reason="live-user-admission-test")
