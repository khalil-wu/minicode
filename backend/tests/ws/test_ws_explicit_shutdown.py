from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import threading
from types import SimpleNamespace

import pytest

from backend.tests.ws.test_ws_cold_connection import _connection
from backend.tests.ws.test_ws_connection_handoff import _create_conversation_frame, _delayed_socket
from backend.tests.ws.test_ws_session_retirement import _emit, _start_operation
from backend.ws.manager import WebSocketManager


@pytest.mark.asyncio
async def test_host_shutdown_closes_admission_before_real_cleanup_completion_can_recreate_a_watcher(tmp_path, monkeypatch):
    manager = WebSocketManager()
    session, _ = await manager.connect(**_connection(tmp_path))
    conversation = session.conversation_repo.create_conversation()
    watcher_entered = asyncio.Event()
    cleanup_entered = asyncio.Event()
    watch = manager._watch_execution_context

    async def entered_watch(context, event):
        watcher_entered.set()
        await watch(context, event)

    monkeypatch.setattr(manager, "_watch_execution_context", entered_watch)
    context = manager.load_conversation_execution(conversation.id, session)
    original = manager._execution_watch_tasks[context]
    await watcher_entered.wait()

    async def cleanup_after_watch():
        cleanup_entered.set()
        await original

    cleanup = asyncio.create_task(cleanup_after_watch())
    manager.track_execution_cleanup(conversation.id, session, cleanup)
    await cleanup_entered.wait()
    activity = manager.note_execution_activity
    closing_at_completion = []

    def observed_activity(identity):
        closing_at_completion.append(session.session_lifecycle.is_shutting_down)
        activity(identity)

    monkeypatch.setattr(manager, "note_execution_activity", observed_activity)
    assert await manager.shutdown_execution_host(session.session_id)
    assert closing_at_completion and all(closing_at_completion)
    assert cleanup.done()
    assert not manager._execution_watch_tasks
    assert not manager.execution_contexts.contexts()
    assert not manager.execution_contexts.retained_hosts()


@pytest.mark.asyncio
async def test_application_shutdown_records_its_actual_cleanup_cancellation_reason(tmp_path, caplog):
    caplog.set_level("INFO", logger="backend.ws.manager")
    manager = WebSocketManager()
    session, generation = await manager.connect(**_connection(tmp_path))
    manager.disconnect(session.session_id, connection_generation=generation)
    await asyncio.sleep(0)
    try:
        await manager.shutdown()
        assert "Cancelled disconnect cleanup task for session cold-session due to application_shutdown" in caplog.messages
        assert not any("reconnection" in message for message in caplog.messages)
        assert not manager._disconnect_tasks
    finally:
        await manager.shutdown(reason="test_cleanup")


@asynccontextmanager
async def _closing_session(tmp_path, monkeypatch, *, initiator="session", short_drain=False):
    manager = WebSocketManager()
    session, generation = await manager.connect(**_connection(tmp_path / "first"))
    await _emit(session, "old-1")
    await session.event_outbox.persistence_tail
    append_started = threading.Event()
    release = threading.Event()
    drain_started = asyncio.Event()
    drain_returned = asyncio.Event()
    append = session.event_outbox._store.append_many
    drain = session.event_outbox.drain_persistence
    pending = set()

    def held_append(payloads):
        append_started.set()
        assert release.wait(8)
        append(payloads)

    async def observed_drain():
        drain_started.set()
        await drain()
        drain_returned.set()

    monkeypatch.setattr(session.event_outbox._store, "append_many", held_append)
    monkeypatch.setattr(session.event_outbox, "drain_persistence", observed_drain)
    if short_drain:
        monkeypatch.setattr("backend.ws.event_outbox.CANCELLATION_DRAIN_TIMEOUT_SECONDS", 0.01)
    await _emit(session, "old-2")
    assert await asyncio.to_thread(append_started.wait, 2)
    timer = None
    if initiator == "grace":
        manager.disconnect("cold-session", connection_generation=generation)
        timer = manager._disconnect_tasks["cold-session"]
    request = asyncio.create_task(
        manager.shutdown()
        if initiator == "application"
        else manager.shutdown_session("cold-session", reason="extension_shutdown")
    )
    if initiator == "extension_owner":
        session._extension_requested_shutdown_task = request
        session.command_dispatcher.track_command_task(request)
    try:
        await asyncio.wait_for(drain_started.wait(), 2)
        if short_drain:
            await asyncio.wait_for(drain_returned.wait(), 2)
        yield SimpleNamespace(
            manager=manager, session=session, request=request,
            retirement=manager._disconnect_tasks.get("cold-session"),
            release=release, pending=pending, timer=timer,
        )
    finally:
        release.set()
        await asyncio.gather(request, *pending, return_exceptions=True)
        await manager.shutdown(reason="test_cleanup")


@pytest.mark.asyncio
@pytest.mark.parametrize("initiator", ["session", "application"])
@pytest.mark.parametrize("short_drain", [False, True])
@pytest.mark.parametrize("operation", ["reconnect", "shutdown", "session_shutdown"])
async def test_full_shutdown_keeps_writer_owned_through_new_operations(
    tmp_path, monkeypatch, initiator, short_drain, operation,
):
    async with _closing_session(
        tmp_path, monkeypatch, initiator=initiator, short_drain=short_drain,
    ) as context:
        assert context.manager.get_session("cold-session") is None
        assert context.retirement is not None and not context.retirement.done()
        assert not context.request.done()
        assert not context.session.event_outbox.persistence_tail.done()
        observer = _start_operation(context, tmp_path, operation)
        await asyncio.sleep(0)
        assert not observer.done()
        context.release.set()
        result = await asyncio.wait_for(observer, 2)
        await context.request
        if operation == "reconnect":
            session, generation = result
            assert session is not context.session
            assert generation == 1
            assert session.event_outbox.current_replay_seq == 2
            await _emit(session, "new-3")
            await session.event_outbox.persistence_tail
        events = context.session.event_outbox._store.load(limit=100)
        assert [event["seq"] for event in events] == (
            [1, 2, 3] if operation == "reconnect" else [1, 2]
        )
        assert [event["content"] for event in events] == (
            ["old-1", "old-2", "new-3"] if operation == "reconnect" else ["old-1", "old-2"]
        )
        assert context.session.llm.close_calls == 1
        assert context.session.artifact_store.flush_calls == 1
        assert context.session.artifact_store.shutdown_calls == 1
        assert context.session.artifact_store.clear_calls == 1
        assert len(context.session.ws.closed) == 1
        assert context.session.ws.closed[0]["code"] == 1000
        assert not context.manager._disconnect_tasks


@pytest.mark.asyncio
@pytest.mark.parametrize("initiator", ["session", "application"])
async def test_cancelling_shutdown_requester_preserves_full_resource_cleanup(
    tmp_path, monkeypatch, initiator,
):
    async with _closing_session(tmp_path, monkeypatch, initiator=initiator) as context:
        context.request.cancel()
        with pytest.raises(asyncio.CancelledError):
            await context.request
        assert context.retirement is context.manager._disconnect_tasks["cold-session"]
        assert context.retirement.cancelling() == 0
        observer = _start_operation(context, tmp_path, "reconnect")
        await asyncio.sleep(0)
        assert not observer.done()
        context.release.set()
        session, _generation = await asyncio.wait_for(observer, 2)
        assert session.event_outbox.current_replay_seq == 2
        assert context.session.artifact_store.flush_calls == 1
        assert context.session.artifact_store.shutdown_calls == 1
        assert len(context.session.ws.closed) == 1
        assert not context.manager._disconnect_tasks


@pytest.mark.asyncio
@pytest.mark.parametrize("initiator", ["grace", "extension_owner"])
async def test_existing_session_tasks_cannot_remove_explicit_shutdown_owner(
    tmp_path, monkeypatch, initiator,
):
    async with _closing_session(tmp_path, monkeypatch, initiator=initiator) as context:
        assert context.retirement is not None and not context.retirement.done()
        if initiator == "grace":
            await asyncio.gather(context.timer, return_exceptions=True)
            assert context.timer.done()
        else:
            assert context.request.cancelled()
        assert context.manager._disconnect_tasks["cold-session"] is context.retirement
        context.release.set()
        await asyncio.wait_for(context.retirement, 2)
        assert context.session.artifact_store.shutdown_calls == 1
        assert len(context.session.ws.closed) == 1
        assert not context.manager._disconnect_tasks


@pytest.mark.asyncio
@pytest.mark.parametrize("awaiting_frame", [False, True])
@pytest.mark.parametrize("frame_kind", ["durable_command", "ping", "invalid_json"])
async def test_closing_session_cannot_admit_more_transport_input(
    tmp_path, monkeypatch, awaiting_frame, frame_kind,
):
    connection = _connection(tmp_path / "first")
    websocket, incoming, awaiting_message, sent_ack = _delayed_socket()
    connection["websocket"] = websocket
    manager = WebSocketManager()
    session, generation = await manager.connect(**connection)
    reader = None
    if awaiting_frame:
        reader = asyncio.create_task(session.command_dispatcher.run(generation))
        await asyncio.wait_for(awaiting_message.wait(), 2)
    drain_started = asyncio.Event()
    release = asyncio.Event()
    drain = session.event_outbox.drain_persistence

    async def held_drain():
        drain_started.set()
        await release.wait()
        await drain()

    monkeypatch.setattr(session.event_outbox, "drain_persistence", held_drain)
    closing = asyncio.create_task(manager.shutdown_session("cold-session"))
    try:
        await asyncio.wait_for(drain_started.wait(), 2)
        if reader is None:
            reader = asyncio.create_task(session.command_dispatcher.run(generation))
        frame = _create_conversation_frame() if frame_kind == "durable_command" else {
            "type": "websocket.receive",
            "text": json.dumps({"type": "ping"}) if frame_kind == "ping" else "{bad json",
        }
        incoming.put_nowait(frame)
        await asyncio.wait_for(reader, 2)
        assert not session.command_dispatcher.command_tasks
        assert not session.command_dispatcher.recent_client_command_id_set
        assert not session.run_manager.durable_client_commands.has_client_command("old-input-command")
        assert session.conversation_repo.get_conversation("conv_old_input") is None
        assert not sent_ack.is_set()
        assert session.event_outbox.current_replay_seq == 0
    finally:
        release.set()
        if reader is not None and not reader.done():
            reader.cancel()
        await asyncio.gather(closing, *([reader] if reader is not None else []), return_exceptions=True)
