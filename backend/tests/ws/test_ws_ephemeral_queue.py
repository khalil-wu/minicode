"""Live commands follow normal admission, but only saved owners recover after exit."""
import asyncio
import json

import pytest
import pytest_asyncio

from backend.agent.message import UserCommand
from backend.tests.commands.test_client_command_admission import command
from backend.tests.permissions.test_control_decision_receipts import session
from backend.ws.durable_user_queue import DurableUserMessageQueue
from backend.ws.run_manager import SessionRunManager


@pytest_asyncio.fixture
async def live(session, monkeypatch):
    from backend.ws import durable_user_queue

    writes = []
    write = durable_user_queue.atomic_write_text

    def capture(path, body, **options):
        writes.append(body)
        return write(path, body, **options)

    monkeypatch.setattr(durable_user_queue, "atomic_write_text", capture)
    session.run_manager = SessionRunManager(session)
    session._notification_hook_tasks = set()
    temporary = session.conversation_repo.create_conversation(ephemeral=True)
    try:
        yield session, temporary.id, writes
    finally:
        await asyncio.gather(*tuple(session._notification_hook_tasks))
        await session.run_manager.shutdown_notification_wakes()
        session.run_manager.close_durable_queue()


def assert_private(writes, owner):
    for body in writes:
        assert owner not in body and "private-" not in body, body


@pytest.mark.asyncio
async def test_temporary_ack_duplicate_backlog_and_ordinary_recovery(live, monkeypatch):
    current, owner, writes = live
    dispatch = current.command_dispatcher
    queue = current.run_manager.durable_client_commands
    entered, release = asyncio.Queue(), asyncio.Event()

    async def hold(cmd, generation):
        entered.put_nowait(cmd)
        await release.wait()
        return True

    async def submit(cmd):
        await current.ws.inbound.put(json.dumps({"type": cmd.type, **cmd.data}))
        ack = asyncio.create_task(current.ws.acks.get())
        try:
            await asyncio.wait({running, ack}, timeout=3, return_when=asyncio.FIRST_COMPLETED)
            if running.done():
                await running
            assert ack.done(), current.ws.sent
            return ack.result()
        finally:
            ack.cancel()

    monkeypatch.setattr(dispatch, "_dispatch_client_command", hold)
    running = asyncio.create_task(dispatch.run(current.connection_generation))
    try:
        original = command("private-input", owner, "private-text")
        ack = await submit(original)
        assert not ack.get("duplicate") and ack.get("accepted", True)
        claimed = await asyncio.wait_for(entered.get(), 3)
        assert claimed.data["content"] == "private-text" and claimed.data["conversation_id"] == owner
        assert queue.has_client_command("private-input")
        assert_private(writes, owner)
        dispatch._max_command_tasks = 0
        assert (await submit(command("private-input", content="different owner")))["duplicate"]
        assert (await submit(command("private-blocked", owner)))["reason"] == "command.backlog"
        assert entered.empty()
        dispatch._max_command_tasks = 10
        current.conversation_runtime.active_conversation_id = owner
        saved = command("ordinary")
        saved.data["ephemeral"] = True
        assert not (await submit(saved)).get("duplicate")
        assert (await asyncio.wait_for(entered.get(), 3)).data["conversation_id"] == "conv_receipts"
        assert "Original input" in queue.path.read_text()
        assert_private(writes, owner)
        release.set()
        await asyncio.wait_for(asyncio.gather(*tuple(dispatch._command_tasks | dispatch._execution_command_tasks)), 5)
        assert (await submit(original))["duplicate"] and entered.empty()
        assert_private(writes, owner)
        assert "private-input" not in dispatch.client_command_store.load_ids(limit=100)
        cold = DurableUserMessageQueue(session_id=current.session_id, root_dir=queue.path.parent)
        try:
            assert cold.is_client_command_completed("ordinary")
            assert not cold.is_client_command_completed("private-input")
        finally:
            cold.close()
    finally:
        release.set()
        running.cancel()
        await asyncio.gather(running, *tuple(dispatch._command_tasks | dispatch._execution_command_tasks), return_exceptions=True)


@pytest.mark.asyncio
async def test_temporary_pending_retry_stop_and_result_receipts_are_live_only(live):
    current, owner, writes = live
    dispatch = current.command_dispatcher
    client = current.run_manager.durable_client_commands
    shared = current.run_manager.durable_queue

    def admit(cmd):
        return dispatch._admit_client_command(cmd, accept_new=True, known_completed=False,
            input_scope=dispatch._user_message_input_scope(cmd) if cmd.type == "user_message" else None)

    create = UserCommand("conversation.create", {"client_command_id": "private-create", "ephemeral": True,
        "activate": False, "initial_prompt": "private-title", "conversation_id": "conv_pending"})
    assert admit(create).status == "accepted"
    assert client.claim_client_command("private-create").data["initial_prompt"] == "private-title"
    assert client.release_client_command("private-create")
    assert admit(create).status == "pending"
    assert client.claim_client_command("private-create")
    event = {"type": "command.result", "client_command_id": "private-create", "event_id": "event",
             "data": {"conversation_id": owner, "message": "private-result"}}
    client.archive_client_results("private-create", [event])
    assert client.complete_client_command("private-create")
    assert client.pending_client_results()[0][0]["events"] == [event]
    assert client.acknowledge_client_result("private-create", "event")
    assert client.pending_client_results() == ([], [])
    original = command("private-stop", owner, "private-original")
    assert admit(original).status == "accepted"
    claimed = client.claim_client_command("private-stop")
    dispatch._persist_user_admission_stop(claimed, conversation_id=owner, message_id="private-stop-assistant")
    assert not client.has_client_command("private-stop")
    assert shared.paused_user_queues()[owner] == "private-stop-assistant"
    retry = admit(command("private-stop"))
    assert retry.status == "cancelled" and retry.cancellation["command"]["data"]["content"] == "private-original"
    assert_private(writes, owner)


@pytest.mark.asyncio
async def test_temporary_queued_steer_and_inflight_never_replace_saved_inputs(live):
    current, owner, writes = live
    manager = current.run_manager
    shared = manager.durable_queue
    ordinary = command("ordinary-followup")
    private = command("private-followup", owner, "private-content")
    for item in (ordinary, private):
        item.data["_client_queue_key"] = manager.durable_client_commands.path.stem
        assert manager.add_queued_user_message(item.data["conversation_id"], item) == 1
    assert set(shared.pending_user_message_snapshot()) == {"conv_receipts", owner}
    assert_private(writes, owner)
    assert shared.claim_user_message(owner).data["content"] == "private-content"
    assert shared.settle_user_message(owner, private, succeeded=False)
    assert shared.promote_queued_user_message(owner, "private-followup-assistant")
    assert shared.pending_user_messages(owner) == []
    assert shared.pending_user_messages("conv_receipts")[0].data["content"] == ordinary.data["content"]
    assert_private(writes, owner)
    cold = DurableUserMessageQueue(session_id="shared", root_dir=shared.path.parent, shared_inputs=True)
    try:
        assert set(cold.pending_user_message_snapshot()) == {"conv_receipts"}
        assert not cold.has_client_command("private-followup")
    finally:
        cold.close()


@pytest.mark.asyncio
async def test_mixed_queue_retry_and_reconnect_retain_order_and_only_replay_live_results_in_process(live):
    current, owner, writes = live
    dispatch = current.command_dispatcher
    client = current.run_manager.durable_client_commands
    current.conversation_runtime.active_conversation_id = owner
    saved = command("first")
    private = command("private-retry", content="private-new")
    del private.data["conversation_id"]
    for cmd in (saved, private, command("last")):
        accepted = dispatch._admit_client_command(cmd, accept_new=True, known_completed=False,
            input_scope=dispatch._user_message_input_scope(cmd))
        assert accepted.status == "accepted"
    assert [item.data["client_command_id"] for item in client.pending_client_commands()] == ["first", "private-retry", "last"]
    assert client.claim_client_command("private-retry").data["conversation_id"] == owner
    assert client.release_client_command("private-retry")
    assert client.pending_client_commands()[0].data["client_command_id"] == "private-retry"
    assert client.claim_client_command("private-retry")
    events = [{"type": "command.result", "client_command_id": "private-retry", "event_id": str(i),
               "conversation_id": owner, "command": "user_message", "level": "error", "message": "private-failure"}
              for i in (1, 2)]
    client.archive_client_results("private-retry", events)
    assert client.complete_client_command("private-retry")
    assert client.acknowledge_client_result("private-retry", "1")
    cold = DurableUserMessageQueue(session_id=current.session_id, root_dir=client.path.parent)
    try:
        assert [item.data["client_command_id"] for item in cold.pending_client_commands()] == ["first", "last"]
        assert cold.pending_client_results() == ([], [])
    finally:
        cold.close()
    await dispatch._replay_pending_client_results(current.connection_generation)
    assert [event["event_id"] for event in current.ws.sent if event["type"] == "command.result"] == ["2"]
    assert client.pending_client_results() == ([], [])
    assert client.claim_client_command("first")
    client.archive_client_results("first", [{"type": "command.result", "event_id": "other",
        "client_command_id": "first", "data": {"conversation_id": owner, "message": "private-result"}}])
    assert client.complete_client_command("first")
    assert client.pending_client_results()[0][0]["events"][0]["data"]["conversation_id"] == owner
    assert_private(writes, owner)
