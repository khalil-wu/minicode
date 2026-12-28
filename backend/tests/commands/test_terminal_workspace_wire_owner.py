from __future__ import annotations

import copy
from types import SimpleNamespace

import pytest
import pytest_asyncio

from backend.services.terminal_service import (
    terminal_created_payload,
    terminal_killed_payload,
    terminal_list_payload,
    terminal_resized_payload,
    terminal_snapshot_payload,
)
from backend.ws.event_outbox import EventOutbox
from backend.ws.handler import (
    WORKSPACE_SCOPED_EVENT_TYPES,
    WebSocketSession,
    _requires_conversation_owner,
)
from backend.ws.handlers.terminal import _terminal_owned_by_conversation
from backend.ws.session_lifecycle import SessionLifecycle


@pytest_asyncio.fixture
async def terminal_transport(tmp_path):
    class Connection:
        def __init__(self):
            self.sent = []

        async def send_json(self, payload):
            self.sent.append(payload)

    connection = Connection()
    session = object.__new__(WebSocketSession)
    session.session_id = "terminal-owner-probe"
    session.ws_manager = None
    session.conversation_runtime = SimpleNamespace(active_conversation_id="")
    session.event_outbox = EventOutbox(
        session_id=session.session_id,
        websocket=connection,
        replay_root=tmp_path / "replay",
        replay_limit=100,
        cleanup_tasks=set(),
        has_active_run=lambda: False,
        requires_conversation_owner=_requires_conversation_owner,
        workspace_scoped_event_types=WORKSPACE_SCOPED_EVENT_TYPES,
    )
    try:
        yield session, connection
    finally:
        await session.event_outbox.drain_delivery()
        await session.event_outbox.drain_persistence()


def terminal_record(owner):
    return SimpleNamespace(
        session_id="term-owned", pid=123, shell="zsh", cwd="/workspace/subdir",
        _initial_cwd="/workspace/subdir", terminal_mode="pty",
        conversation_id=owner, is_alive=True, started_at=1,
        exit_code=None, exit_signal=None, exited_at=None,
        cleanup_pending=False, cleanup_reason=None,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["created", "list", "snapshot", "resized", "killed", "output", "exit"])
async def test_workspace_terminal_lifecycle_keeps_public_owner_and_root(terminal_transport, kind):
    session, connection = terminal_transport
    owner = "workspace:/workspace"
    record = terminal_record(owner)
    if kind in {"output", "exit"}:
        lifecycle = SessionLifecycle(session)
        if kind == "output":
            await lifecycle.on_terminal_output(record.session_id, "prompt", 0, 6, owner)
        else:
            await lifecycle.on_terminal_exit(record.session_id, 0, owner)
    else:
        payloads = {
            "created": lambda: terminal_created_payload(record),
            "list": lambda: terminal_list_payload([record], conversation_id=owner),
            "snapshot": lambda: terminal_snapshot_payload({
                "session_id": record.session_id, "conversation_id": owner,
                "output": "prompt", "truncated": False,
            }),
            "resized": lambda: terminal_resized_payload(
                session_id=record.session_id, cols=80, rows=24, applied=True, conversation_id=owner,
            ),
            "killed": lambda: terminal_killed_payload(record.session_id, conversation_id=owner),
        }
        payload = payloads[kind]()
        before = copy.deepcopy(payload)
        assert await session.send_payload(payload, log_context="terminal-owner")
        assert payload == before
    assert len(connection.sent) == 1
    received = connection.sent[0]
    assert received["conversation_id"] == ""
    assert received["workspace_root"] == "/workspace"
    assert record.conversation_id == owner
    if kind == "list":
        assert received["sessions"][0]["conversation_id"] == ""
        assert received["sessions"][0]["workspace_root"] == "/workspace"


@pytest.mark.asyncio
async def test_terminal_receipt_projects_both_owner_locations_after_binding(terminal_transport):
    session, connection = terminal_transport
    payload = {"type": "command.result", "command": "terminal.create", "level": "success",
               "message": "", "data": {"conversation_id": "workspace:/workspace", "session_id": "term-owned"}}
    before = copy.deepcopy(payload)
    with session.event_outbox.bind_client_command("create-id", "terminal.create", owner=("", "/workspace")):
        assert await session.send_payload(payload, log_context="terminal.create")
    received = connection.sent[0]
    assert received["conversation_id"] == received["data"]["conversation_id"] == ""
    assert received["workspace_root"] == received["data"]["workspace_root"] == "/workspace"
    assert payload == before


@pytest.mark.asyncio
async def test_late_output_keeps_captured_workspace_and_conversation_owners(terminal_transport):
    session, connection = terminal_transport
    session.conversation_runtime.active_conversation_id = "different-conversation"
    lifecycle = SessionLifecycle(session)
    await lifecycle.on_terminal_output("term-old", "late", 0, 4, "workspace:/old-workspace")
    await lifecycle.on_terminal_output("term-chat", "chat", 0, 4, "conversation-owner")
    assert connection.sent[0]["conversation_id"] == ""
    assert connection.sent[0]["workspace_root"] == "/old-workspace"
    assert connection.sent[1]["conversation_id"] == "conversation-owner"
    assert "workspace_root" not in connection.sent[1]


@pytest.mark.asyncio
async def test_missing_terminal_owner_and_nonterminal_payloads_remain_strict(terminal_transport):
    session, connection = terminal_transport
    assert not await session.send_payload({"type": "terminal.output", "session_id": "term", "data": "unowned"}, log_context="unowned")
    payload = {"type": "command.result", "command": "different.command", "level": "success",
               "message": "", "conversation_id": "workspace:/workspace"}
    assert await session.send_payload(payload, log_context="different.command")
    assert connection.sent[0]["conversation_id"] == "workspace:/workspace"


def test_terminal_manager_still_rejects_foreign_internal_owner():
    record = terminal_record("workspace:/workspace")
    session = SimpleNamespace(terminal_manager=SimpleNamespace(get_session=lambda session_id: record))
    assert _terminal_owned_by_conversation(session, "term-owned", "workspace:/workspace") is record
    assert _terminal_owned_by_conversation(session, "term-owned", "workspace:/foreign") is None
    assert _terminal_owned_by_conversation(session, "term-owned", "") is None
