"""Attributed chat input through actual admission, restore and durable queues."""
from __future__ import annotations

import asyncio
from copy import deepcopy
import json
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

from backend.agent.execution_journal import ExecutionJournal
from backend.agent.message import UserCommand
from backend.api import _state
from backend.config import LLMSettings
from backend.conversations.message_sources import CodexDelegation, parse_codex_delegation
from backend.conversations.public_projection import project_public_transcript_message
from backend.conversations.repository import ConversationRepository
from backend.main import app
from backend.llm.openai_adapter import OpenAIAdapter
from backend.tests.turns.test_cross_window_queue_ownership import _manager
from backend.tests.support.websocket_fixture import (
    live_websocket_workspace,
    live_websocket,
    receive_done,
    send_user,
    wait_idle,
)
from backend.ws.utils import project_public_user_input
from tests.api.test_conversations import _receive_until_event


def _wrapper(source_thread_id: str, text: str) -> str:
    return ("<codex_delegation>\n"
        f"<source_thread_id>{source_thread_id}</source_thread_id>\n"
        f"<input>{text}</input>\n</codex_delegation>")


def _source(source_thread_id: str) -> dict[str, str]:
    return {"source": "codex_delegation", "source_thread_id": source_thread_id}


@pytest.fixture
def source_websocket_probe(live_websocket_workspace, monkeypatch):
    requests, clients, journals = [], [], []

    def transport(request):
        body = json.loads(request.content)
        serial = len(requests) + 1
        item = {"id": f"source-wire-message-{serial}", "type": "message", "role": "assistant",
            "phase": "final_answer", "status": "completed",
            "content": [{"type": "output_text", "text": "Read the actual source input.", "annotations": []}]}
        response = {"id": f"source-wire-response-{serial}", "object": "response", "status": "completed",
            "output": [item], "usage": {"input_tokens": 10, "output_tokens": 6, "total_tokens": 16}}
        if not body.get("stream"):
            return httpx.Response(200, json=response)
        requests.append(body)
        frames = [{"type": "response.created", "response": {**response, "status": "in_progress", "output": []}},
            {"type": "response.output_item.added", "output_index": 0,
                "item": {**item, "status": "in_progress", "content": []}},
            {"type": "response.output_text.delta", "item_id": item["id"], "output_index": 0,
                "content_index": 0, "delta": item["content"][0]["text"]},
            {"type": "response.output_item.done", "output_index": 0, "item": item},
            {"type": "response.completed", "response": response}]
        return httpx.Response(200, headers={"content-type": "text/event-stream"},
            content="".join("data: " + json.dumps(frame) + "\n\n" for frame in frames).encode())

    def factory(config, model_override=None, **kwargs):
        client = httpx.AsyncClient(transport=httpx.MockTransport(transport))
        clients.append(client)
        return OpenAIAdapter(LLMSettings(api_key="source-wire-fixture", provider="openai",
            base_url="https://api.openai.com/v1", model="gpt-5.4", wire_api="responses"), http_client=client)

    append = ExecutionJournal.append_once_many

    def observe_user_admission(journal, entries):
        events = append(journal, entries)
        if any(kind == "user_prompt" for kind, _, _ in entries):
            journals.append(journal)
        return events

    monkeypatch.setattr("backend.main._create_session_llm", factory)
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", factory)
    monkeypatch.setattr(ExecutionJournal, "append_once_many", observe_user_admission)
    yield SimpleNamespace(root=live_websocket_workspace, requests=requests, journals=journals)

    async def close_clients():
        for client in clients:
            await client.aclose()
    asyncio.run(close_clients())


def _accepted_wire_input(request):
    return [item for item in request["input"] if item.get("type") == "message" and item.get("role") == "user"
        and item.get("internal_chat_message_metadata_passthrough", {}).get("turn_id")]


@pytest.mark.parametrize(("text", "decoded"), [
    ("实际消息", "实际消息"),
    ("  第一行\n第二行  ", "第一行\n第二行"),
    ("&lt;node&gt; &amp; &amp;lt; &quot; &#65;", '<node> & &lt; &quot; &#65;'),
    ("", ""),
])
def test_native_ordinary_delegation_decodes_only_its_three_entities(text, decoded):
    raw = " \n" + _wrapper(" source&amp;id ", text) + "\n "
    assert parse_codex_delegation(raw) == CodexDelegation("source&id", decoded)


@pytest.mark.parametrize("raw", [
    "ordinary chat input",
    _wrapper("source-id", "<unescaped>input</unescaped>"),
    _wrapper("source-id", "escaped &lt;input&gt;") + " trailing user text",
    _wrapper("source-id", '<codex_delegation_content version="2">'
        '<task>unsupported version</task></codex_delegation_content>'),
])
def test_unattributed_or_unsupported_input_keeps_its_original_text(raw):
    assert parse_codex_delegation(raw) is None
    assert project_public_user_input({"content": raw}) == {"content": raw}


def test_orbit_and_v1_delegation_envelopes_parse_cleanly():
    with_orbit = (
        "<codex_delegation><source_thread_id>source-id</source_thread_id>"
        "<source_orbit_id>orbit-id</source_orbit_id><input>task</input></codex_delegation>"
    )
    assert parse_codex_delegation(with_orbit) == CodexDelegation("source-id", "task", source_orbit_id="orbit-id")

    with_v1 = _wrapper(
        "source-id",
        '<codex_delegation_content version="1"><source_orbit_id>orbit-id</source_orbit_id><task>task</task></codex_delegation_content>',
    )
    assert parse_codex_delegation(with_v1) == CodexDelegation(
        "source-id",
        "task",
        source_orbit_id="orbit-id",
        content_version="1",
    )


def test_public_projection_derives_the_source_from_raw_input_and_is_idempotent():
    raw = _wrapper("actual-source-id", "第一行\n&lt;second&gt; &amp; third")
    original = {"id": "user-id", "role": "user", "content": raw,
        "display_content": "stale display", "metadata": _source("invented-source-id")}
    before = deepcopy(original)
    projected = project_public_transcript_message(original)
    assert projected["content"] == raw
    assert projected["display_content"] == "第一行\n<second> & third"
    assert projected["metadata"] == _source("actual-source-id")
    assert project_public_transcript_message(projected) == projected
    assert original == before


@pytest.mark.parametrize("role", ["user", "assistant"])
def test_metadata_alone_never_creates_a_chat_origin(role):
    projected = project_public_transcript_message({"id": "message", "role": role,
        "content": "ordinary input", "metadata": _source("invented-source-id")})
    assert "metadata" not in projected
    assert "display_content" not in projected
    assert project_public_user_input({"content": "ordinary input",
        "metadata": _source("invented-source-id")}) == {"content": "ordinary input"}


def test_assistant_and_host_scheduled_input_keep_their_actual_owners():
    raw = _wrapper("source-id", "delegated input")
    assistant = project_public_transcript_message({"id": "answer", "role": "assistant", "content": raw})
    assert assistant["content"] == raw and "metadata" not in assistant and "display_content" not in assistant
    scheduled = project_public_transcript_message({"id": "scheduled", "role": "user", "content": raw,
        "display_content": "Scheduled task", "metadata": {"source": "scheduled_task", "scheduled_task_id": "actual-task"}})
    assert scheduled["content"] == raw and scheduled["display_content"] == "Scheduled task"
    assert scheduled["metadata"] == {"source": "scheduled_task", "scheduled_task_id": "actual-task"}


def test_public_queue_and_turn_input_snapshots_keep_the_source_after_cold_restart(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    source = repository.create_conversation(title="Source chat")
    receiver = repository.create_conversation(title="Receiving chat")
    raw = _wrapper(source.id, "queued &lt;input&gt;")
    command = UserCommand("user_message", {"conversation_id": receiver.id,
        "assistant_message_id": "queued-answer", "user_message_id": "queued-user", "content": raw,
        "context_refs": [{"kind": "url", "name": "actual reference", "path": "https://example.com/actual"}]})
    with _manager(repository, "delegation-first") as first:
        first.enqueue_user_message(receiver.id, command)
        row = first.queued_user_message_snapshot(receiver.id)[0]
        assert row["content"] == raw and row["display_content"] == "queued <input>"
        assert row["metadata"] == _source(source.id)
        assert row["attachments"] == []
        assert row["context_refs"] == command.data["context_refs"]
        assert command.data["content"] == raw and "metadata" not in command.data
        steer_command = UserCommand("user_message", {**command.data,
            "assistant_message_id": "steer-answer", "user_message_id": "steer-user"})
        queue = first.turn_input_queue(receiver.id)
        assert queue.enqueue_command(steer_command, target_message_id="running-answer") is not None
        pending = first.pending_turn_input_snapshot()[0]
        assert pending["content"] == raw and pending["display_content"] == "queued <input>"
        assert pending["metadata"] == _source(source.id) and pending["target_message_id"] == "running-answer"
        assert queue.snapshot()[0].content == raw
    with _manager(repository, "delegation-cold") as cold:
        row = cold.queued_user_message_snapshot(receiver.id)[0]
        assert row["metadata"] == _source(source.id) and row["display_content"] == "queued <input>"
        assert cold.queued_user_messages(receiver.id)[0].data["content"] == raw
        assert "metadata" not in cold.queued_user_messages(receiver.id)[0].data
    assert repository.get_conversation(source.id).transcript == []
    assert repository.get_conversation(receiver.id).transcript == []


def test_editing_a_delegated_queue_entry_replaces_the_public_body_and_source_after_restart(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    source = repository.create_conversation(title="Source chat")
    receiver = repository.create_conversation(title="Receiving chat")
    command = UserCommand("user_message", {"conversation_id": receiver.id,
        "assistant_message_id": "edited-answer", "user_message_id": "edited-user",
        "content": _wrapper(source.id, "old delegated input")})
    with _manager(repository, "delegation-edit") as first:
        first.enqueue_user_message(receiver.id, command)
        original = first.queued_user_message_snapshot(receiver.id)[0]
        assert original["metadata"] == _source(source.id)
        assert original["display_content"] == "old delegated input"
        edited = first.update_queued_user_message(receiver.id, "edited-answer", {
            "content": "Edited ordinary input", "attachments": [],
        })
        assert edited.data["content"] == "Edited ordinary input"
        row = first.queued_user_message_snapshot(receiver.id)[0]
        assert row["content"] == "Edited ordinary input" and row["attachments"] == []
        assert row["message_id"] == "edited-answer" and row["user_message_id"] == "edited-user"
        assert "metadata" not in row and "display_content" not in row
    with _manager(repository, "delegation-edited-cold") as cold:
        row = cold.queued_user_message_snapshot(receiver.id)[0]
        assert row["content"] == "Edited ordinary input"
        assert "metadata" not in row and "display_content" not in row
    assert repository.get_conversation(source.id).transcript == []
    assert repository.get_conversation(receiver.id).transcript == []


def _admission(events, answer_id):
    return next(event for event in events if event.get("type") == "command.result"
        and event.get("client_command_id") == f"command:{answer_id}" and event.get("command") == "user_message")


def _actual_chats(session, root):
    source = session.conversation_repo.create_conversation(title="Source chat", workspace_root=str(root),
        memory_mode="none", permission_mode="bypass")
    receiver = session.conversation_repo.create_conversation(title="Receiving chat", workspace_root=str(root),
        memory_mode="none", permission_mode="bypass")
    session.active_conversation_id = receiver.id
    return source, receiver


def test_actual_websocket_admission_restore_and_regeneration_preserve_raw_source_input(source_websocket_probe):
    probe = source_websocket_probe
    with TestClient(app) as client:
        with live_websocket(client, "actual-delegation-source") as websocket:
            _receive_until_event(websocket, "llm.model.updated")
            session = _state.ws_manager.get_session("actual-delegation-source")
            source, receiver = _actual_chats(session, probe.root)
            raw = _wrapper(source.id, "第一行\n&lt;actual&gt; &amp; message")
            first = send_user(websocket, receiver.id, user_id="source-user", answer_id="source-answer", content=raw,
                metadata=_source("invented-source-id"))
            assert first[-1]["status"] == "completed", first
            wait_idle(client, session, receiver.id)
            receipt = _admission(first, "source-answer")
            assert receipt["level"] == "success" and receipt["data"]["admitted"]
            assert receipt["data"]["input"] == {"content": raw,
                "display_content": "第一行\n<actual> & message", "metadata": _source(source.id)}
            accepted = _accepted_wire_input(probe.requests[0])
            assert len(accepted) == 1 and accepted[0]["content"] == [{"type": "input_text", "text": raw}]
            assert accepted[0]["internal_chat_message_metadata_passthrough"]["turn_id"] == first[-1]["turn_id"]
            assert "invented-source-id" not in json.dumps(probe.requests[0])
            saved = session.conversation_repo.get_conversation(receiver.id)
            user = saved.transcript[0]
            assert user["content"] == raw and user["display_content"] == "第一行\n<actual> & message"
            assert user["metadata"] == _source(source.id)
            journal = probe.journals[-1].read_events()
            prompt = next(event.payload for event in journal if event.event_type == "user_prompt"
                and event.payload["user_message_id"] == "source-user")
            assert prompt["content"] == prompt["provider_content"] == raw
            assert prompt["user_message"]["content"] == raw and prompt["user_message"]["metadata"] == _source(source.id)
            websocket.send_json({"type": "session.restore", "last_conversation_id": receiver.id})
            restored = _receive_until_event(websocket, "session.restored", max_attempts=100)
            assert restored["active_conversation_id"] == receiver.id
            hydrated = _receive_until_event(websocket, "conversation.switched", max_attempts=100)
            if hydrated["is_hydrating"]:
                hydrated = _receive_until_event(websocket, "conversation.switched", max_attempts=100)
            recovered_user = hydrated["conversation"]["transcript"][0]
            assert recovered_user["content"] == raw and recovered_user["metadata"] == _source(source.id)
            assert recovered_user["display_content"] == "第一行\n<actual> & message"
            regenerated = send_user(websocket, receiver.id, user_id="source-retry-user", answer_id="source-retry-answer",
                content=raw, retry_from_message_id="source-user")
            assert regenerated[-1]["status"] == "completed", regenerated
            wait_idle(client, session, receiver.id)
            assert _admission(regenerated, "source-retry-answer")["data"]["input"]["metadata"] == _source(source.id)
            accepted = _accepted_wire_input(probe.requests[-1])
            assert len(accepted) == 1 and accepted[0]["content"] == [{"type": "input_text", "text": raw}]
            assert accepted[0]["internal_chat_message_metadata_passthrough"]["turn_id"] == regenerated[-1]["turn_id"]
            assert accepted[0]["id"] != _accepted_wire_input(probe.requests[0])[0]["id"]
            saved = session.conversation_repo.get_conversation(receiver.id)
            assert len(saved.transcript) == 2 and saved.transcript[-1]["id"] == "source-retry-answer"
            assert saved.transcript[0]["content"] == raw and saved.transcript[0]["metadata"] == _source(source.id)
            assert session.conversation_repo.get_conversation(source.id).transcript == []


def test_actual_queue_events_runtime_snapshot_and_dispatch_share_the_source(source_websocket_probe):
    probe = source_websocket_probe
    with TestClient(app) as client:
        with live_websocket(client, "actual-queued-delegation-source") as websocket:
            _receive_until_event(websocket, "llm.model.updated")
            session = _state.ws_manager.get_session("actual-queued-delegation-source")
            source, receiver = _actual_chats(session, probe.root)
            raw = _wrapper(source.id, "queued &lt;source&gt;")
            websocket.send_json({"type": "user_message.queue.add", "client_command_id": "add:delegation-source",
                "conversation_id": receiver.id, "message_id": "source-queued-answer", "user_message_id": "source-queued-user",
                "content": raw, "metadata": _source("invented-source-id")})
            queued = []
            for _ in range(100):
                event = websocket.receive_json()
                queued.append(event)
                if event.get("type") == "command.result" and event.get("client_command_id") == "add:delegation-source":
                    assert event["level"] == "success", queued
                    break
            else:
                raise AssertionError(queued)
            public = next(event["input"] for event in queued if event.get("type") == "user_message.queue.updated")
            assert public["content"] == raw and public["display_content"] == "queued <source>"
            assert public["metadata"] == _source(source.id)
            runtime = session.runtime_snapshot()
            row = next(row for row in runtime["queued_user_messages"] if row["conversation_id"] == receiver.id)
            assert row["content"] == raw and row["metadata"] == _source(source.id)
            command = session.run_manager.queued_user_messages(receiver.id)[0]
            assert command.data["content"] == raw and "metadata" not in command.data
            websocket.send_json({"type": "user_message.queue.start", "client_command_id": "start:delegation-source",
                "conversation_id": receiver.id, "message_id": "source-queued-answer"})
            completed = receive_done(websocket, "source-queued-answer")
            assert completed[-1]["status"] == "completed", completed
            wait_idle(client, session, receiver.id)
            accepted = _accepted_wire_input(probe.requests[-1])
            assert len(accepted) == 1 and accepted[0]["content"] == [{"type": "input_text", "text": raw}]
            assert accepted[0]["internal_chat_message_metadata_passthrough"]["turn_id"] == completed[-1]["turn_id"]
            assert "invented-source-id" not in json.dumps(probe.requests[-1])
            saved = session.conversation_repo.get_conversation(receiver.id)
            assert saved.transcript[0]["content"] == raw and saved.transcript[0]["metadata"] == _source(source.id)
            assert not session.run_manager.queued_user_message_snapshot(receiver.id)
            assert session.conversation_repo.get_conversation(source.id).transcript == []
