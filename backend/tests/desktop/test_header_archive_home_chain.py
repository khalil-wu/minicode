from __future__ import annotations

import asyncio
import copy
from unittest.mock import AsyncMock, Mock

import pytest

from backend.agent.message import UserCommand
from backend.services.conversation_payload_service import parse_conversation_archive_request
from backend.tests.context.test_context_fork_activation_chain import _connected_fork_session
from backend.tests.ws.test_ws_cold_connection import _release_session
from backend.ws.payload_contracts import validate_session_projection_payload


def _archive(parent, **overrides):
    return UserCommand("conversation.archive", {
        "conversation_id": parent.id, "client_command_id": "header-archive-home",
        "archive_navigation": "home", **overrides,
    })


def _isolate_archive_work(monkeypatch):
    from backend.tasks import scheduler
    from backend.ws.handlers import conversation
    host = Mock(spec=scheduler.TaskScheduler)
    host.suspend_for_conversation = AsyncMock(return_value=True)
    host._delete_archived_heartbeats.return_value = 0
    monkeypatch.setattr(scheduler, "get_global_scheduler", lambda: host)
    monkeypatch.setattr(conversation, "_schedule_long_term_memory_forgetting", lambda *_args: None)
    return host.suspend_for_conversation


@pytest.mark.asyncio
async def test_actual_source_header_archive_publishes_blank_owner_instead_of_selecting_another_chat(tmp_path, monkeypatch):
    session, connection, parent = await _connected_fork_session(tmp_path, monkeypatch)
    _isolate_archive_work(monkeypatch)
    other = session.conversation_repo.create_conversation(title="Existing other chat", workspace_root=parent.workspace_root)
    original = copy.deepcopy(parent.context_snapshot)
    session.attachment_store.save(artifact_id="archived-upload", content="Original uploaded content",
        metadata={"conversation_id": parent.id, "workspace_root": parent.workspace_root})
    artifact = session.artifact_store.save("Original tool result", "read_file", conversation_id=parent.id, workspace_root=parent.workspace_root)
    try:
        assert await session.command_dispatcher._dispatch_client_command(_archive(parent), session.connection_generation) is True
        events = connection["websocket"].sent
        projections = [event for event in events if event.get("type") == "conversation.switched"]
        assert len(projections) == 1
        blank = projections[0]
        assert blank["conversation_id"] is None and blank["conversation"] is None
        assert blank["session"]["active_conversation_id"] is None
        assert blank["archive_navigation"] == "home" and blank["client_command_id"] == "header-archive-home"
        assert session.active_conversation_id is None and session.session_lifecycle.workspace_root is None
        assert session.context_builder.history_length == 0
        result = next(event for event in events if event.get("type") == "command.result" and event.get("command") == "conversation.archive")
        inventory = next(event for event in events if event.get("type") == "conversation.list")
        assert inventory["archive_navigation"] == "home" and inventory["client_command_id"] == "header-archive-home"
        assert inventory["active_conversation_id"] is None
        assert blank["seq"] < inventory["seq"] < result["seq"]
        assert result["level"] == "success" and result["conversation_id"] == parent.id
        assert result["data"]["archived"] is True and result["data"]["home_activated"] is True
        assert result["data"]["superseded"] is False
        archived = session.conversation_repo.get_conversation(parent.id)
        assert archived.archived is True and archived.context_snapshot == original and archived.transcript == parent.transcript
        assert session.conversation_repo.get_conversation(other.id).archived is False
        assert session.attachment_store.get("archived-upload", conversation_id=parent.id, workspace_root=parent.workspace_root) == "Original uploaded content"
        assert session.artifact_store.get(artifact, conversation_id=parent.id, workspace_root=parent.workspace_root) == "Original tool result"
        assert (tmp_path / "source-workspace" / "source.txt").read_text(encoding="utf-8") == "Preserved source content"
    finally:
        await _release_session(session)


@pytest.mark.asyncio
@pytest.mark.parametrize("later_kind", ["conversation.switch", "conversation.create"])
async def test_later_navigation_wins_while_original_header_archive_finishes(tmp_path, monkeypatch, later_kind):
    session, connection, parent = await _connected_fork_session(tmp_path, monkeypatch)
    pause = _isolate_archive_work(monkeypatch)
    entered, release = asyncio.Event(), asyncio.Event()

    async def held_pause(conversation_id):
        assert conversation_id == parent.id
        entered.set()
        await release.wait()
        return True

    pause.side_effect = held_pause
    selected = session.conversation_repo.create_conversation(title="Later existing selection", workspace_root=parent.workspace_root)
    first = asyncio.create_task(session.command_dispatcher._dispatch_client_command(_archive(parent), session.connection_generation))
    second = None
    try:
        await asyncio.wait_for(entered.wait(), 5)
        later_data = {"client_command_id": "later-header-navigation", "conversation_id": selected.id}
        if later_kind == "conversation.create":
            later_data.update(conversation_id="conv_later_header", workspace_root=parent.workspace_root, activate=True, title="Later created task")
        second = asyncio.create_task(session.command_dispatcher._dispatch_client_command(UserCommand(later_kind, later_data), session.connection_generation))
        await asyncio.sleep(0)
        release.set()
        assert all(await asyncio.gather(first, second))
        await session.conversation_runtime.wait_for_hydration(later_data["conversation_id"])
        await session.event_outbox.drain_delivery()
        events = connection["websocket"].sent
        pages = [event for event in events if event.get("type") == "conversation.switched"]
        assert pages and all(event.get("client_command_id") == "later-header-navigation" for event in pages)
        assert pages[-1]["conversation_id"] == session.active_conversation_id == later_data["conversation_id"]
        result = next(event for event in events if event.get("type") == "command.result" and event.get("client_command_id") == "header-archive-home")
        assert result["level"] == "success" and result["data"]["archived"] is True
        assert result["data"]["superseded"] is True and result["data"]["home_activated"] is False
        assert session.conversation_repo.get_conversation(parent.id).archived is True
        assert not any(event.get("archive_navigation") == "home" for event in pages)
    finally:
        release.set()
        await asyncio.gather(first, *([second] if second is not None else []), return_exceptions=True)
        await _release_session(session)


@pytest.mark.asyncio
async def test_sidebar_archive_without_header_flag_keeps_existing_fallback_behavior(tmp_path, monkeypatch):
    session, connection, parent = await _connected_fork_session(tmp_path, monkeypatch)
    _isolate_archive_work(monkeypatch)
    fallback = session.conversation_repo.create_conversation(title="Existing fallback", workspace_root=parent.workspace_root)
    try:
        command = _archive(parent)
        command.data.pop("archive_navigation")
        assert await session.command_dispatcher._dispatch_client_command(command, session.connection_generation) is True
        await session.conversation_runtime.wait_for_hydration(fallback.id)
        await session.event_outbox.drain_delivery()
        assert session.active_conversation_id == fallback.id
        assert session.conversation_repo.get_conversation(parent.id).archived is True
        assert all("archive_navigation" not in event for event in connection["websocket"].sent)
    finally:
        await _release_session(session)


@pytest.mark.asyncio
async def test_header_archive_cleanup_refusal_does_not_publish_home_or_claim_success(tmp_path, monkeypatch):
    from backend.ws.handlers import conversation
    session, connection, parent = await _connected_fork_session(tmp_path, monkeypatch)
    _isolate_archive_work(monkeypatch)
    monkeypatch.setattr(conversation, "_stop_conversation_run", AsyncMock(return_value=False))
    try:
        assert await session.command_dispatcher._dispatch_client_command(_archive(parent), session.connection_generation) is True
        events = connection["websocket"].sent
        result = next(event for event in events if event.get("type") == "command.result")
        assert result["level"] == "error" and result["data"]["reason"] == "run_still_active"
        assert session.conversation_repo.get_conversation(parent.id).archived is False
        assert session.active_conversation_id == parent.id
        assert not any(event.get("type") == "conversation.switched" for event in events)
    finally:
        await _release_session(session)


def test_explicit_canonical_blank_is_valid_but_missing_switch_owner_stays_invalid():
    validate_session_projection_payload({"type": "conversation.switched", "conversation_id": None, "conversation": None, "is_hydrating": False})
    with pytest.raises(ValueError, match="requires an owner"):
        validate_session_projection_payload({"type": "conversation.switched"})


def test_only_header_archive_home_admits_foreground_navigation_receipt(tmp_path):
    from types import SimpleNamespace
    from backend.ws.session_lifecycle import SessionLifecycle
    lifecycle = SessionLifecycle(SimpleNamespace(active_conversation_id="original"))
    previous = lifecycle.admit_foreground_navigation(UserCommand("conversation.switch", {"conversation_id": "target", "client_command_id": "previous"}))
    assert lifecycle.admit_foreground_navigation(UserCommand("conversation.archive", {"conversation_id": "original"})) is None
    with lifecycle.bind_foreground_navigation(previous):
        assert lifecycle.foreground_navigation_is_current()
    header = lifecycle.admit_foreground_navigation(UserCommand("conversation.archive", {"conversation_id": "original", "archive_navigation": "home", "client_command_id": "header"}))
    assert header.target_conversation_id is None
    with lifecycle.bind_foreground_navigation(previous):
        assert lifecycle.foreground_navigation_is_current() is False
    assert parse_conversation_archive_request({"conversation_id": " original ", "archive_navigation": "home"}).conversation_id == "original"
    with pytest.raises(ValueError, match="archive_navigation"):
        parse_conversation_archive_request({"archive_navigation": "unrelated"})


@pytest.mark.asyncio
async def test_client_owned_cleanup_control_response_resolves_local_waiter_when_execution_host_differs(tmp_path, monkeypatch):
    from backend.ws.handlers.conversation import _request_conversation_resource_cleanup

    client_session, client_conn, conv_a = await _connected_fork_session(tmp_path / "client", monkeypatch)
    host_session, host_conn, _ = await _connected_fork_session(tmp_path / "host", monkeypatch)
    # Use distinct sessions so execution_session_for_conversation(conv_a.id) returns host_session.
    host_session.conversation_repo = client_session.conversation_repo
    other_conv = client_session.conversation_repo.create_conversation(title="Other conv B", workspace_root=conv_a.workspace_root)

    host_forwarded_commands: list[UserCommand] = []
    original_host_exec = host_session.command_dispatcher._execute_forwarded_command

    async def spy_host_exec(cmd: UserCommand) -> None:
        host_forwarded_commands.append(cmd)
        await original_host_exec(cmd)

    host_session.command_dispatcher._execute_forwarded_command = spy_host_exec

    class _ManagerProxy:
        def __init__(self, wrapped):
            self._wrapped = wrapped

        def __getattr__(self, name):
            return getattr(self._wrapped, name)

        def execution_session_for_conversation(self, conversation_id: str):
            if conversation_id == conv_a.id:
                return host_session
            return None

    client_session.ws_manager = _ManagerProxy(client_session.ws_manager)

    try:
        # 1. Cleanup request owned by client_session while conv_a execution host is detached/separate host_session.
        cleanup_task = asyncio.create_task(
            _request_conversation_resource_cleanup(client_session, conv_a, operation="archive")
        )
        for _ in range(50):
            if any(pid.startswith("conversation-cleanup-") for pid in client_session.turn_wait_state.pending_approval_payloads):
                break
            await asyncio.sleep(0.01)
        cleanup_id = next(
            pid for pid in client_session.turn_wait_state.pending_approval_payloads
            if pid.startswith("conversation-cleanup-")
        )
        assert cleanup_id not in host_session.turn_wait_state.pending_approval_payloads

        # Control 1: forged cross-conversation response on client_session is still rejected locally by owner check.
        await client_session.command_dispatcher._handle_command_inner(
            UserCommand(
                "control_response",
                {"request_id": cleanup_id, "conversation_id": other_conv.id, "response": {"subtype": "success", "response": {"action": "allow"}}},
            )
        )
        assert not cleanup_task.done()
        assert host_forwarded_commands == []
        cross_err = next(e for e in reversed(client_conn["websocket"].sent) if e.get("type") == "command.result")
        assert cross_err["level"] == "error" and "pending conversation" in cross_err["message"]

        # Valid cleanup response on client_session resolves client_session waiter directly without forwarding to host_session.
        await client_session.command_dispatcher._handle_command_inner(
            UserCommand(
                "control_response",
                {"request_id": cleanup_id, "conversation_id": conv_a.id, "response": {"subtype": "success", "response": {"action": "allow"}}},
            )
        )
        cleanup_result = await asyncio.wait_for(cleanup_task, 5)
        assert cleanup_result["action"] == "approve"
        assert host_forwarded_commands == []
        client_ok = next(e for e in reversed(client_conn["websocket"].sent) if e.get("type") == "command.result")
        assert client_ok["level"] == "success"

        # Control 2: duplicate/stale response after cleanup_id was consumed is rejected (forwards and fails stale).
        client_conn["websocket"].sent.clear()
        await client_session.command_dispatcher._handle_command_inner(
            UserCommand(
                "control_response",
                {"request_id": cleanup_id, "conversation_id": conv_a.id, "response": {"subtype": "success", "response": {"action": "allow"}}},
            )
        )
        assert len(host_forwarded_commands) == 1
        stale_err = next(
            e for e in (host_conn["websocket"].sent + client_conn["websocket"].sent)
            if e.get("type") == "command.result" and e.get("command") == "control_response" and e.get("level") == "error"
        )
        assert "stale" in stale_err["message"].lower()

        # Control 3: normal tool approval owned by execution host_session still forwards from client_session -> host_session.
        tool_req_id = "tool-exec-approval-1"
        host_session.turn_wait_state.pending_approval_payloads[tool_req_id] = {
            "type": "control_request",
            "request_id": tool_req_id,
            "conversation_id": conv_a.id,
            "request": {"subtype": "exec_approval", "command": "echo hi", "available_decisions": ["approved", "abort"]},
        }
        tool_waiter = asyncio.create_task(host_session.approval_handler(tool_req_id))
        await asyncio.sleep(0)
        await client_session.command_dispatcher._handle_command_inner(
            UserCommand(
                "control_response",
                {"request_id": tool_req_id, "conversation_id": conv_a.id, "response": {"subtype": "success", "response": {"action": "allow"}}},
            )
        )
        tool_decision = await asyncio.wait_for(tool_waiter, 5)
        assert tool_decision["action"] == "approve"
        assert len(host_forwarded_commands) == 2
        assert host_forwarded_commands[-1].data["request_id"] == tool_req_id
    finally:
        await _release_session(client_session)
        await _release_session(host_session)
