"""Integration regressions for accepted input ownership and explicit Stop."""
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import Mock
import asyncio

import pytest
import pytest_asyncio

from backend.agent.message import UserCommand
from backend.agent.conversation_query_guard import conversation_query_guards
from backend.conversations.repository import ConversationRepository
from backend.ws.command_dispatcher import SessionCommandDispatcher
from backend.ws.durable_user_queue import DurableUserMessageQueue
from backend.ws.handler import WebSocketSession
from backend.ws.handlers.interrupt import handle_interrupt_command
from backend.ws.handlers.user_message_queue import handle_user_message_queue_start
from backend.ws.run_manager import SessionRunManager
from backend.ws.session_lifecycle import SessionLifecycle
from backend.ws.approval_runtime import SessionApprovalRuntimeMixin
from backend.ws.permission_runtime import SessionPermissionRuntimeMixin


async def _noop(*args, **kwargs):
    pass


@pytest.mark.asyncio
async def test_interrupt_receipt_waits_for_the_owned_handler(session):
    from backend.ws.handlers import HANDLERS

    entered, released = asyncio.Event(), asyncio.Event()

    async def dispatch(kind, payload):
        assert kind == "interrupt" and payload["message_id"] == "assistant-owned"
        return await HANDLERS[kind](session, payload)

    async def cancel(**kwargs):
        assert kwargs == {"conversation_id": "conv_stop_owner", "reason": "user_interrupted"}
        entered.set()
        await released.wait()
        return True

    session._conversation_streams["conv_stop_owner"] = {"message_id": "assistant-owned"}
    session.cancel_agent_runs = cancel
    session.command_registry = SimpleNamespace(dispatch=dispatch)
    command = UserCommand(type="interrupt", data={"conversation_id": "conv_stop_owner", "message_id": "assistant-owned"})
    pending = asyncio.create_task(session.command_dispatcher._handle_command_inner(command))
    await entered.wait()
    assert not any(event.type == "command.result" for event in session.events)
    released.set()
    await pending
    assert session.events[-1].type == "command.result"
    assert session.events[-1].data["command"] == "interrupt"
    assert session.events[-1].data["level"] == "success" and len(session.events) == 1


@pytest_asyncio.fixture
async def session(tmp_path):
    events = []
    started = []
    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation(conversation_id="conv_stop_owner", memory_mode="disabled")
    assert conversation.id == "conv_stop_owner"

    async def send_event(event):
        events.append(event)

    async def start(content, **kwargs):
        started.append(content)

    lock = asyncio.Lock()
    value = SimpleNamespace(
        session_id="stop-audit", active_conversation_id="conv_stop_owner", _conversation_streams={},
        window_instance_id="", window_owner_id="", _window_binding_token="",
        _extension_shutdown_requested=False, connection_generation=1, ws_manager=None,
        conversation_repo=repository,
        session_lifecycle=SimpleNamespace(
            is_shutting_down=False, schedule_task_runtime_update=lambda: None,
            workspace_root_for_conversation=lambda conv=None: None,
        ),
        event_outbox=SimpleNamespace(
            bind_connection_generation=lambda generation: nullcontext(),
            bind_client_command=lambda *args, **kwargs: nullcontext(),
        ),
        conversation_lifecycle_lock=lambda: lock,
        cancel_pending_approvals=_noop, cleanup_tasks=set(), _cleanup_tasks=set(), execution_cleanup_tasks=set(),
        task_manager=SimpleNamespace(cancel=lambda task_id: None),
        # These scheduling tests replace the runner before provider setup.
        # The scheduler still captures one immutable request for its owner.
        capture_agent_run_request=Mock(return_value=object()),
        start_agent_run=start, send_event=send_event, git_branch_for=lambda path: "",
        events=events, started=started,
    )
    value.session_lifecycle = SessionLifecycle(value)
    value.session_lifecycle.workspace_root_for_conversation = lambda conv=None: None
    value.session_lifecycle.schedule_task_runtime_update = lambda: None
    value.guardian_host_for_conversation = lambda owner, **kwargs: SessionApprovalRuntimeMixin.guardian_host_for_conversation(value, owner, **kwargs)
    value.emit_command_result = SessionPermissionRuntimeMixin.emit_command_result.__get__(value)
    manager = value.run_manager = SessionRunManager(value)
    manager._notification_wakes_closed = True
    value.command_dispatcher = SessionCommandDispatcher(value, root_dir=tmp_path / "commands")
    value.running_agent_task_for = lambda cid: manager.run_tasks.get(cid)
    value.cancel_agent_runs = lambda **kwargs: manager.cancel(**kwargs)
    value.schedule_next_queued_user_message = lambda cid: WebSocketSession.schedule_next_queued_user_message(value, cid)
    value._register_agent_run = lambda **kwargs: WebSocketSession._register_agent_run(value, **kwargs)
    value._cleanup_agent_run = lambda **kwargs: WebSocketSession._cleanup_agent_run(value, **kwargs)
    yield value
    await manager.cancel(reason="test_fixture_shutdown")
    await manager.shutdown_notification_wakes()
    while value.execution_cleanup_tasks | value.cleanup_tasks | value._cleanup_tasks:
        await asyncio.gather(*(value.execution_cleanup_tasks | value.cleanup_tasks | value._cleanup_tasks))
    manager.close_durable_queue()


def _command(content="work", message_id="assistant_input", **data):
    return UserCommand(type="user_message", data={
        "conversation_id": "conv_stop_owner", "content": content,
        "assistant_message_id": message_id, "client_command_id": f"client_{message_id}",
        "_client_queue_key": "stop-audit",
        **data,
    })


@pytest.mark.asyncio
async def test_stop_during_workspace_admission_is_durable(session, tmp_path, monkeypatch):
    entered = asyncio.Event()

    class BlockingWorkspace:
        async def initialize(self):
            entered.set()
            await asyncio.Event().wait()

    monkeypatch.setattr("backend.services.workspace_service.create_workspace_context", lambda path: BlockingWorkspace())
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda path: True)
    command = _command(workspace_root=str(tmp_path))
    durable = session.run_manager.durable_client_commands
    assert durable.persist_client_command(command)
    dispatch = asyncio.create_task(session.command_dispatcher._run_durable_client_command("client_assistant_input", 1))
    await asyncio.wait_for(entered.wait(), 3)
    await handle_interrupt_command(session, {"conversation_id": "conv_stop_owner", "message_id": "assistant_input"})
    await asyncio.wait_for(dispatch, 5)
    assert session.started == []
    assert [(event.data["status"], event.data["message_id"]) for event in session.events if event.type == "done"] == [("cancelled", "assistant_input")]
    assert not durable.has_client_command("client_assistant_input")
    assert session.command_dispatcher._client_command_seen(command)
    assert durable.cancelled_client_command("client_assistant_input")["command"]["data"]["content"] == "work"


@pytest.mark.asyncio
async def test_repeated_pending_stop_does_not_cancel_terminal_delivery(session, tmp_path, monkeypatch):
    entered = asyncio.Event()
    terminal_entered = asyncio.Event()
    terminal_release = asyncio.Event()

    class BlockingWorkspace:
        async def initialize(self):
            entered.set()
            await asyncio.Event().wait()

    original_send = session.send_event

    async def send(event):
        if event.type == "done":
            terminal_entered.set()
            await terminal_release.wait()
        await original_send(event)

    monkeypatch.setattr("backend.services.workspace_service.create_workspace_context", lambda path: BlockingWorkspace())
    session.send_event = send
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda path: True)
    command = _command(workspace_root=str(tmp_path))
    session.run_manager.durable_client_commands.persist_client_command(command)
    dispatch = asyncio.create_task(session.command_dispatcher._run_durable_client_command("client_assistant_input", 1))
    await asyncio.wait_for(entered.wait(), 3)
    request = {"conversation_id": "conv_stop_owner", "message_id": "assistant_input"}
    first = asyncio.create_task(handle_interrupt_command(session, request))
    await asyncio.wait_for(terminal_entered.wait(), 3)
    second = asyncio.create_task(handle_interrupt_command(session, request))
    await asyncio.sleep(0)
    terminal_release.set()
    await asyncio.wait_for(asyncio.gather(dispatch, first, second), 5)
    assert len([event for event in session.events if event.type == "done"]) == 1
    assert not session.run_manager.durable_client_commands.has_client_command("client_assistant_input")


@pytest.mark.asyncio
async def test_stop_before_runner_first_step_delivers_terminal_and_consumes_command(session):
    runner_entered = []
    stops = []

    async def runner(*args, **kwargs):
        runner_entered.append(True)
        await asyncio.Event().wait()

    async def stop():
        context = session.run_manager.context_for("conv_stop_owner")
        assert context.start_request is session.capture_agent_run_request.return_value
        assert context.turn_owner_task is session.running_agent_task_for("conv_stop_owner")
        assert conversation_query_guards().owns(context.reserved_query_claim)
        await handle_interrupt_command(session, {"conversation_id": "conv_stop_owner", "message_id": "assistant_input"})

    def create(kind, coro):
        stops.append(asyncio.create_task(stop()))
        return SimpleNamespace(id="task_input", task=asyncio.create_task(coro))

    session._run_agent = runner
    session.task_manager.create = create
    session.start_agent_run = lambda *args, **kwargs: WebSocketSession.start_agent_run(session, *args, **kwargs)
    command = _command()
    durable = session.run_manager.durable_client_commands
    assert durable.persist_client_command(command)
    await session.command_dispatcher._run_durable_client_command("client_assistant_input", 1)
    await asyncio.gather(*stops)
    session.capture_agent_run_request.assert_called_once()
    assert session.capture_agent_run_request.call_args.args == ("conv_stop_owner",)
    await asyncio.gather(*session.execution_cleanup_tasks)
    assert conversation_query_guards().active_claim("conv_stop_owner") is None
    assert runner_entered == []
    assert [(event.type, event.data.get("status")) for event in session.events if event.type == "done"] == [("done", "cancelled")]
    assert session._conversation_streams == {}
    assert not durable.has_client_command("client_assistant_input")
    assert session.command_dispatcher._client_command_seen(command)
    cancellation = durable.cancelled_client_command("client_assistant_input")
    assert cancellation["reason"] == "user_interrupted"
    assert cancellation["command"]["data"]["content"] == "work"
    assert cancellation["command"]["data"]["user_message_id"]
    assert cancellation["client_queue_key"] == durable.path.stem
    cold = DurableUserMessageQueue(session_id=session.session_id, root_dir=durable.path.parent)
    try:
        assert cold.cancelled_client_command("client_assistant_input") == cancellation
        assert cold.pending_client_commands() == []
        assert cold.claim_client_command("client_assistant_input") is None
        assert cold.persist_client_command(command)
        assert cold.pending_client_commands() == []
    finally:
        cold.close()
    await session.command_dispatcher._run_durable_client_command("client_assistant_input", 1)
    assert runner_entered == []
    assert session.events[-1].type == "command.result"
    assert session.events[-1].data["data"] == {
        "admitted": False, "cancelled": True, "reason": "user_interrupted",
        "conversation_id": "conv_stop_owner", "user_message_id": cancellation["command"]["data"]["user_message_id"],
        "assistant_message_id": "assistant_input",
    }


@pytest.mark.asyncio
async def test_stop_retains_queue_without_automatic_dispatch(session):
    active = asyncio.create_task(asyncio.Event().wait())
    await asyncio.sleep(0)
    cancel_event = asyncio.Event()
    manager = session.run_manager
    manager.run_tasks["conv_stop_owner"] = active
    manager.run_task_ids["conv_stop_owner"] = "active"
    manager.cancel_events["conv_stop_owner"] = cancel_event
    manager.enqueue_user_message("conv_stop_owner", _command("older queued", "older"))
    session._conversation_streams["conv_stop_owner"] = {"message_id": "active_assistant"}
    await handle_interrupt_command(session, {"conversation_id": "conv_stop_owner", "message_id": "active_assistant"})
    session._cleanup_agent_run(conversation_id="conv_stop_owner", task=active, task_id="active", cancel_event=cancel_event)
    await asyncio.sleep(0)
    assert active.cancelled()
    assert session.started == []
    assert manager.queued_user_message_snapshot("conv_stop_owner")[0]["paused"] is True
    assert manager.dequeue_user_message("conv_stop_owner") is None


def test_paused_queue_survives_new_owner_and_stale_save(tmp_path):
    first = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path)
    second = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path)
    try:
        older = _command("old", "old")
        first.save({"conv_stop_owner": [older]}, {})
        old_snapshot = second.load()[0]
        first.set_user_queue_paused("conv_stop_owner", "stopped-first")
        second.save(old_snapshot, {})
        assert second.claim_user_message("conv_stop_owner") is None
        fresh = _command("explicit new", "new", _queue_explicit_send=second.paused_user_queues()["conv_stop_owner"])
        second.save({"conv_stop_owner": [older, fresh]}, {})
        claimed = second.claim_user_message("conv_stop_owner")
        assert claimed.data["content"] == "explicit new"
        second.settle_user_message("conv_stop_owner", claimed, succeeded=True)
        assert first.claim_user_message("conv_stop_owner") is None
        first.set_user_queue_paused("conv_stop_owner", "")
        assert first.claim_user_message("conv_stop_owner").data["content"] == "old"
    finally:
        first.close()
        second.close()


def test_repeated_old_stop_preserves_new_consent_and_new_turn_stop_pauses_it(tmp_path):
    store = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path)
    try:
        store.set_user_queue_paused("conv_stop_owner", "stopped-A")
        fresh = _command(_queue_explicit_send=store.paused_user_queues()["conv_stop_owner"])
        store.save({"conv_stop_owner": [fresh]}, {})
        store.set_user_queue_paused("conv_stop_owner", "stopped-A")
        claimed = store.claim_user_message("conv_stop_owner")
        assert claimed is not None
        assert store.settle_user_message("conv_stop_owner", claimed, succeeded=False)
        store.set_user_queue_paused("conv_stop_owner", "stopped-B")
        assert store.claim_user_message("conv_stop_owner") is None
    finally:
        store.close()


@pytest.mark.asyncio
async def test_interrupt_message_fence_preserves_new_input_on_duplicate_stop(session):
    manager = session.run_manager
    active = asyncio.create_task(asyncio.Event().wait())
    await asyncio.sleep(0)
    manager.run_tasks["conv_stop_owner"] = active
    manager.run_task_ids["conv_stop_owner"] = "task-A"
    manager.cancel_events["conv_stop_owner"] = asyncio.Event()
    session._conversation_streams["conv_stop_owner"] = {"message_id": "A"}
    await handle_interrupt_command(session, {"conversation_id": "conv_stop_owner", "message_id": "A"})
    await session.command_dispatcher._handle_command_inner(_command("fresh", "fresh"))
    await handle_interrupt_command(session, {"conversation_id": "conv_stop_owner", "message_id": "A"})
    fresh = manager.dequeue_user_message("conv_stop_owner")
    assert fresh is not None and fresh.data["content"] == "fresh"
    manager.finish_user_message_dispatch("conv_stop_owner", fresh, succeeded=True)

    next_run = asyncio.create_task(asyncio.Event().wait())
    await asyncio.sleep(0)
    manager.run_tasks["conv_stop_owner"] = next_run
    manager.run_task_ids["conv_stop_owner"] = "task-B"
    manager.cancel_events["conv_stop_owner"] = asyncio.Event()
    session._conversation_streams["conv_stop_owner"] = {"message_id": "B"}
    await session.command_dispatcher._handle_command_inner(_command("queued while B runs", "C"))
    await handle_interrupt_command(session, {"conversation_id": "conv_stop_owner", "message_id": "B"})
    assert manager.dequeue_user_message("conv_stop_owner") is None
    assert manager.queued_user_message_snapshot("conv_stop_owner")[0]["paused"] is True


@pytest.mark.asyncio
@pytest.mark.parametrize("terminal_fenced", [False, True])
async def test_late_stop_after_terminal_does_not_pause_followups(session, terminal_fenced):
    manager = session.run_manager
    manager.enqueue_user_message("conv_stop_owner", _command("follow up", "queued"))
    session._conversation_streams["conv_stop_owner"] = {"message_id": "done", "terminal_fenced": terminal_fenced}
    await handle_interrupt_command(session, {"conversation_id": "conv_stop_owner", "message_id": "done"},
                                   reply_to="interrupt")
    assert [event.data["level"] for event in session.events if event.type == "command.result"] == ["error"]
    assert not manager.user_queue_paused("conv_stop_owner")
    assert manager.dequeue_user_message("conv_stop_owner") is not None


@pytest.mark.asyncio
async def test_new_input_does_not_resume_old_queue_but_explicit_queue_send_does(session):
    manager = session.run_manager
    manager.enqueue_user_message("conv_stop_owner", _command("old", "old"))
    manager.set_user_queue_paused("conv_stop_owner", "stopped-first")
    await session.command_dispatcher._handle_command_inner(_command("new", "new"))
    assert session.started == ["new"]
    assert manager.user_queue_paused("conv_stop_owner")
    assert manager.dequeue_user_message("conv_stop_owner") is None
    await handle_user_message_queue_start(session, {"conversation_id": "conv_stop_owner", "message_id": "old"})
    await asyncio.gather(*list(session.command_dispatcher.execution_command_tasks))
    assert session.started == ["new", "old"]
    assert not manager.user_queue_paused("conv_stop_owner")


@pytest.mark.asyncio
async def test_empty_historical_pause_does_not_pause_future_queue(session):
    session.run_manager.set_user_queue_paused("conv_stop_owner", "stopped-first")
    await session.command_dispatcher._handle_command_inner(_command())
    assert session.started == ["work"]
    assert not session.run_manager.user_queue_paused("conv_stop_owner")
