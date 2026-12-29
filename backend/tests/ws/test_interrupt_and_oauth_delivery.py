from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.agent.message import AgentEvent, UserCommand
from backend.ws.command_dispatcher import SessionCommandDispatcher
from backend.ws.handler import WebSocketSession
from backend.ws.handlers.interrupt import handle_interrupt_command
from backend.ws.turn_wait_state import TurnWaitState


class _FakeRegistry:
    def __init__(self, handlers: dict[str, Any]) -> None:
        self._handlers = handlers

    async def dispatch(self, name: str, payload: dict[str, Any]) -> bool:
        handler = self._handlers.get(name)
        if handler is None:
            return False
        return bool(await handler(payload))


def _make_ws_session(tmp_path: Path) -> tuple[WebSocketSession, list[AgentEvent]]:
    events: list[AgentEvent] = []
    session = WebSocketSession.__new__(WebSocketSession)
    session.session_id = "w7-batch4"
    session.ws_manager = None
    session.conversation_runtime = SimpleNamespace(active_conversation_id="conv-1")
    session._extension_shutdown_requested = False
    session._conversation_streams = {
        "conv-1": {"turn_id": "turn-1", "message_id": "msg-1", "terminal_fenced": False},
    }
    session.turn_wait_state = TurnWaitState()
    receipt = asyncio.get_running_loop().create_future()
    session.run_manager = SimpleNamespace(
        run_task_ids={"conv-1": "task-1"},
        run_tasks={},
        durable_client_commands=None,
        context_for=lambda cid: SimpleNamespace(turn_terminal_receipt=receipt) if cid == "conv-1" else None,
        cancel_mcp_startup=lambda _cid: asyncio.sleep(0),
    )

    async def _send_event(event: AgentEvent) -> None:
        events.append(event)

    session.send_event = _send_event  # type: ignore[method-assign]
    session.command_registry = _FakeRegistry({
        "interrupt": lambda data: handle_interrupt_command(session, data, reply_to="interrupt"),
    })
    session.command_dispatcher = SessionCommandDispatcher(session, root_dir=tmp_path)
    return session, events


@pytest.mark.asyncio
async def test_late_interrupt_not_coalesced_after_turn_terminal_receipt_done(tmp_path: Path) -> None:
    session, _events = _make_ws_session(tmp_path)
    dispatcher = session.command_dispatcher
    key = ("conv-1", "turn-1", "msg-1", "task-1")
    existing_group = dispatcher._interrupt_groups.setdefault(key, dispatcher._interrupt_groups.get(key) or __import__("collections").deque())
    # Mark terminal receipt done before terminal_fenced flips.
    session.run_manager.context_for("conv-1").turn_terminal_receipt.set_result(None)

    late_cmd = UserCommand("interrupt", {
        "conversation_id": "conv-1",
        "turn_id": "turn-1",
        "message_id": "msg-1",
        "task_id": "task-1",
    })
    assert dispatcher._enqueue_scoped_interrupt(late_cmd, "stop-late", 1) is False
    assert len(existing_group) == 0


@pytest.mark.asyncio
async def test_provider_oauth_response_rejects_foreign_conversation_when_expected_empty(tmp_path: Path) -> None:
    session, events = _make_ws_session(tmp_path)
    fut = asyncio.get_running_loop().create_future()
    session.turn_wait_state.provider_oauth_pending["oauth-1"] = fut
    session.turn_wait_state.pending_approval_payloads["oauth-1"] = {
        "type": "control_request",
        "request_id": "oauth-1",
        "conversation_id": "",
    }

    await session.command_dispatcher._handle_control_response(UserCommand(
        type="control_response",
        data={
            "request_id": "oauth-1",
            "conversation_id": "conv-foreign",
            "response": {"subtype": "success", "response": {"answer": "code"}},
        },
    ))
    assert not fut.done()
    assert len(events) == 1
    assert events[0].type == "command.result"
    assert events[0].data["level"] == "error"


@pytest.mark.asyncio
async def test_stale_interrupt_dispatch_emits_only_error_result(tmp_path: Path) -> None:
    session, events = _make_ws_session(tmp_path)
    await session.command_dispatcher._handle_command_inner(UserCommand(
        type="interrupt",
        data={
            "conversation_id": "conv-1",
            "turn_id": "turn-stale",
        },
    ))
    assert len(events) == 1
    assert events[0].type == "command.result"
    assert events[0].data["level"] == "error"
    assert "expected active turn id turn-stale but found turn-1" in events[0].data["message"]
