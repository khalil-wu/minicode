from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi import WebSocketDisconnect

from backend.conversations.repository import ConversationRepository
from backend.tests.ws.test_ws_recovered_command_owner_chain import _drain, _session
from backend.ws.command_dispatcher import SessionCommandDispatcher
from backend.ws.durable_user_queue import DurableUserMessageQueue


@pytest.mark.asyncio
async def test_first_input_owner_survives_admission_without_command_completion(tmp_path, monkeypatch):
    # Dispatch only admits inputs whose bound workspace is trusted; this fixture binds a raw temp dir.
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _root: True)
    queue_root = tmp_path / "queue"
    queue = DurableUserMessageQueue(session_id="recovered-session", root_dir=queue_root)
    repository = ConversationRepository(tmp_path / "conversations")
    first, sent = _session(tmp_path, queue)
    first.conversation_repo = repository

    def ensure_first():
        first.active_conversation_id = repository.create_conversation(workspace_root=str(tmp_path)).id

    first._ensure_active_conversation = ensure_first
    command = {"type": "user_message", "content": "inspect project", "client_command_id": "cmd_first",
               "user_message_id": "u-first", "assistant_message_id": "a-first"}
    messages = iter([json.dumps(command)])

    async def receive():
        try:
            return next(messages)
        except StopIteration:
            raise WebSocketDisconnect()

    first.ws = SimpleNamespace(receive_text=receive)
    dispatcher = SessionCommandDispatcher(first, root_dir=tmp_path / "receipts")
    def retain_without_dispatch(command_id, generation, *, command_type, command=None, recovered=False):
        assert command_id == 'cmd_first' and generation == 1 and command_type == 'user_message'

    dispatcher._schedule_durable_client_command = retain_without_dispatch
    try:
        with pytest.raises(WebSocketDisconnect):
            await dispatcher.run(1)
        pending = queue.pending_client_commands()
        assert first.active_conversation_id is None
        # The dispatcher mints the owner identity together with the durable input.
        owner = pending[0].data["conversation_id"]
        assert owner == pending[0].data["_implicit_new_conversation_id"]
        claimed = queue.claim_client_command("cmd_first")
        claimed.data["_client_queue_key"] = queue.path.stem
        async with first.conversation_lifecycle_lock():
            first.active_conversation_id = repository.create_conversation(conversation_id=owner, workspace_root=str(tmp_path)).id
            await dispatcher._bind_user_message_owner(claimed, first.active_conversation_id)
        assert claimed.data["conversation_id"] == owner == first.active_conversation_id
        assert sent[0]["type"] == "client.command.ack"
        repository.commit_turn_admission(owner,
            user_message={"id": "u-first", "role": "user", "content": "inspect project", "timestamp": 1},
            context_snapshot={"turn_admissions": {"u-first": {"client_command_id": "cmd_first", "run_id": "first-run"}}})
    finally:
        queue.close()

    # The process disappeared after the canonical admission, before its
    # command completion record. The cold dispatcher sees the same owner.
    recovered = DurableUserMessageQueue(session_id="recovered-session", root_dir=queue_root)
    second, _ = _session(tmp_path, recovered)
    second.conversation_repo = ConversationRepository(tmp_path / "conversations")
    dispatcher = SessionCommandDispatcher(second, root_dir=tmp_path / "receipts")
    replayed = []

    async def admission_only_model(received):
        replayed.append(received.data["conversation_id"])
        current = second.conversation_repo.get_conversation(received.data["conversation_id"])
        assert "u-first" in current.context_snapshot["turn_admissions"]
        assert [item["id"] for item in current.transcript] == ["u-first"]

    dispatcher._handle_command_inner = admission_only_model
    try:
        await dispatcher._replay_pending_client_commands(1)
        await _drain(dispatcher)
        assert replayed == [owner]
        assert len(second.conversation_repo.list_conversations()) == 1
        assert recovered.pending_client_commands() == []
    finally:
        await _drain(dispatcher)
        recovered.close()


@pytest.mark.asyncio
async def test_first_input_owner_waits_for_prior_selection_without_blocking_interrupt(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _root: True)
    queue = DurableUserMessageQueue(session_id="recovered-session", root_dir=tmp_path / "queue")
    session, _ = _session(tmp_path, queue)
    session.active_conversation_id = "conversation-a"
    dispatcher = SessionCommandDispatcher(session, root_dir=tmp_path / "receipts")
    switched = asyncio.Event()
    release = asyncio.Event()
    interrupted = asyncio.Event()
    admitted = []

    async def handle(command):
        if command.type == "conversation.switch":
            switched.set()
            await release.wait()
            session.active_conversation_id = "conversation-b"
        elif command.type == "interrupt":
            interrupted.set()
        elif command.type == "user_message":
            await dispatcher._bind_user_message_owner(command, session.active_conversation_id)
            admitted.append(command.data["conversation_id"])

    dispatcher._handle_command_inner = handle
    from backend.agent.message import UserCommand
    # Drive the switch through the real dispatcher entry so selection intent is admitted.
    switch = asyncio.create_task(dispatcher._dispatch_client_command(
        UserCommand(type="conversation.switch", data={"conversation_id": "conversation-b"}), session.connection_generation))
    await switched.wait()
    incoming = iter([
        json.dumps({"type": "user_message", "content": "inspect", "client_command_id": "cmd_unscoped"}),
        json.dumps({"type": "interrupt", "client_command_id": "cmd_interrupt"}),
    ])

    async def receive():
        try:
            return next(incoming)
        except StopIteration:
            raise WebSocketDisconnect()

    session.ws = SimpleNamespace(receive_text=receive)
    try:
        with pytest.raises(WebSocketDisconnect):
            await dispatcher.run(1)
        await asyncio.wait_for(interrupted.wait(), 1)
        assert admitted == []
        assert queue.has_client_command("cmd_unscoped")
        accepted_inputs = [*queue.pending_client_commands(), *queue._client_inflight.values()]
        pending_input = next(item for item in accepted_inputs if item.data["client_command_id"] == "cmd_unscoped")
        assert "conversation_id" not in pending_input.data
        release.set()
        await switch
        await _drain(dispatcher)
        assert admitted == ["conversation-b"]
    finally:
        release.set()
        await switch
        await _drain(dispatcher)
        queue.close()
