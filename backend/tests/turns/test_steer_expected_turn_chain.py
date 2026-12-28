"""Captured turn identity survives transport delay and queued-message controls."""
from __future__ import annotations

import asyncio
import json
from typing import Any
from unittest.mock import AsyncMock, Mock

import pytest

from backend.agent.message import UserCommand
from backend.agent.conversation_query_guard import conversation_query_guards
from backend.agent.run_context import RunContext
from backend.agent.turn_input import ScheduledInputCommand, TurnInputQueue
from backend.tests.conversations.test_conversation_window_follower import windows
from backend.ws.stream_state import create_stream_state


def queued(owner, conversation, name="queued"):
    command = UserCommand("user_message", {"conversation_id": conversation.id, "content": "Original queued input",
        "assistant_message_id": name, "user_message_id": name + "-user", "client_command_id": name + "-input",
        "_client_queue_key": owner.run_manager.durable_client_commands.path.stem})
    owner.run_manager.enqueue_user_message(conversation.id, command)
    return command


async def next_turn(owner, conversation, old_task):
    cancel = owner.run_manager.cancel_events[conversation.id]
    old_task.cancel()
    await asyncio.gather(old_task, return_exceptions=True)
    owner._cleanup_agent_run(conversation_id=conversation.id, task=old_task, task_id="actual-task", cancel_event=cancel)
    task = asyncio.create_task(asyncio.Event().wait())
    owner._register_agent_run(conversation_id=conversation.id, task=task, task_id="next-task", cancel_event=asyncio.Event())
    owner._conversation_streams[conversation.id] = create_stream_state(conversation.id, "next-assistant", "next-turn")
    owner.run_manager.turn_input_queue(conversation.id).begin_turn("next-turn")
    return task


@pytest.mark.asyncio
@pytest.mark.parametrize("entry", ["direct", "queued"])
@pytest.mark.parametrize("expected,reason", [
    ("actual-turn", "active_turn_not_steerable"),
    ("different-turn", "steer_target_mismatch"),
    ("", "steer_target_required"),
])
async def test_review_steer_preserves_inputs_and_expected_turn_precedence(windows, entry, expected, reason):
    _, owner, _, conversation, _, start, drain = windows
    task = start()
    queue = owner.run_manager.turn_input_queue(conversation.id)
    context = RunContext(turn_kind="review", turn_input_queue=queue)
    context.prepare_turn_owner(task)
    owner._register_agent_run(conversation_id=conversation.id, task=task,
        task_id="actual-task", cancel_event=owner.run_manager.cancel_events[conversation.id], run_context=context)
    original = queued(owner, conversation)
    owner.run_manager.set_user_queue_paused(conversation.id, "stopped")
    before = owner.run_manager.durable_queue.path.read_bytes()
    data = {"client_command_id": "review-steer", "conversation_id": conversation.id, "expected_turn_id": expected}
    if entry == "direct":
        data.update(content="Retain this review draft", user_message_id="review-draft-user",
            assistant_message_id="review-draft-answer", streaming_behavior="steer")
        command = "user_message"
    else:
        data["message_id"] = "queued"
        command = "user_message.queue.steer"
    await owner.command_dispatcher._dispatch_client_command(UserCommand(command, data), owner.connection_generation)
    await drain()
    result = next(item for item in owner.ws.sent
        if item["type"] == "command.result" and item.get("client_command_id") == "review-steer")
    assert result["level"] == "error" and result["data"]["reason"] == reason
    assert result["data"]["admitted"] is result["data"]["queued"] is False
    assert result["data"]["expected_turn_id"] == expected and result["data"]["active_turn_id"] == "actual-turn"
    if reason == "active_turn_not_steerable":
        assert result["data"]["turn_kind"] == "review"
    assert owner.run_manager.context_for(conversation.id) is context
    assert owner.run_manager.running_task_for(conversation.id) is task
    assert not context.turn_terminal_receipt.done()
    assert queue.snapshot() == ()
    assert owner.run_manager.queued_user_messages(conversation.id) == [original]
    assert owner.run_manager.durable_queue.path.read_bytes() == before
    assert owner.run_manager.user_queue_paused(conversation.id)
    assert not owner.run_manager._durable_turn_inputs.get(conversation.id)
    assert not any(item["type"] == "user_message.queue.updated" and item.get("status") == "dequeued" for item in owner.ws.sent)


@pytest.mark.asyncio
@pytest.mark.parametrize("expected,reason", [("actual-turn", "steer_target_mismatch"), ("", "steer_target_required")])
async def test_delayed_direct_steer_cannot_target_the_newer_turn(windows, expected, reason):
    _, owner, _, conversation, _, start, drain = windows
    task = await next_turn(owner, conversation, start())
    await owner.command_dispatcher._dispatch_client_command(UserCommand("user_message", {
        "client_command_id": "late-steer", "conversation_id": conversation.id, "content": "Retain this draft",
        "user_message_id": "late-user", "assistant_message_id": "late-assistant",
        "streaming_behavior": "steer", "expected_turn_id": expected}), owner.connection_generation)
    await drain()
    result = next(item for item in owner.ws.sent if item["type"] == "command.result" and item.get("client_command_id") == "late-steer")
    assert result["level"] == "error" and result["data"]["reason"] == reason
    assert result["data"]["admitted"] is result["data"]["queued"] is False
    assert owner.run_manager.running_task_for(conversation.id) is task
    assert owner.run_manager.turn_input_queue(conversation.id).snapshot() == ()
    assert owner.run_manager.queued_user_messages(conversation.id) == []
    assert not any(item["type"] == "done" and item.get("message_id") == "next-assistant" for item in owner.ws.sent)


@pytest.mark.asyncio
async def test_valid_direct_steer_keeps_atomic_completion_when_secondary_log_fails(windows, monkeypatch):
    _, owner, _, conversation, _, start, drain = windows
    start()
    data = {"client_command_id": "valid-steer", "conversation_id": conversation.id, "content": "One redirect",
        "user_message_id": "redirect-user", "assistant_message_id": "redirect-assistant",
        "streaming_behavior": "steer", "expected_turn_id": "actual-turn"}
    dispatcher = owner.command_dispatcher
    assert owner.run_manager.durable_client_commands.persist_client_command(UserCommand("user_message", dict(data)))
    reject_approvals = AsyncMock(wraps=owner._reject_pending_approvals)
    monkeypatch.setattr(owner, "_reject_pending_approvals", reject_approvals)

    def fail_completion_record(command, **options):
        raise OSError("completion record write failed")

    with monkeypatch.context() as patch:
        patch.setattr(dispatcher, "_mark_client_command_seen", fail_completion_record)
        with pytest.raises(OSError, match="completion record write failed"):
            await dispatcher._run_durable_client_command("valid-steer", owner.connection_generation)
    assert dispatcher._client_command_seen(UserCommand("user_message", dict(data)))
    assert len(owner.run_manager.turn_input_queue(conversation.id).snapshot()) == 1
    await dispatcher._run_durable_client_command("valid-steer", owner.connection_generation)
    await drain()
    items = owner.run_manager.turn_input_queue(conversation.id).snapshot()
    assert len(items) == 1
    assert items[0].original_command.data["expected_turn_id"] == "actual-turn"
    assert owner.run_manager.queued_user_messages(conversation.id) == []
    assert dispatcher._client_command_seen(UserCommand("user_message", dict(data)))
    assert not owner.run_manager.durable_client_commands.has_client_command("valid-steer")
    assert reject_approvals.await_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["agent_mode", "permission_mode", "workspace_root"])
async def test_steer_cannot_silently_become_follow_up_when_execution_settings_change(windows, field, tmp_path):
    _, owner, _, conversation, _, start, drain = windows
    task = start()
    owner._conversation_streams[conversation.id]["agent_mode"] = "build"
    different_workspace = tmp_path / "different-workspace"
    different_workspace.mkdir()
    values = {"agent_mode": "plan", "permission_mode": "bypass", "workspace_root": str(different_workspace)}
    await owner.command_dispatcher._dispatch_client_command(UserCommand("user_message", {
        "client_command_id": "changed-" + field, "conversation_id": conversation.id, "content": "Keep this input",
        "user_message_id": "changed-user", "assistant_message_id": "changed-assistant",
        "streaming_behavior": "steer", "expected_turn_id": "actual-turn", field: values[field]}), owner.connection_generation)
    await drain()
    result = next(item for item in owner.ws.sent if item["type"] == "command.result" and item.get("client_command_id") == "changed-" + field)
    assert result["level"] == "error"
    assert result["data"]["reason"] == "steer_configuration_mismatch" and result["data"]["field"] == field
    assert result["data"]["admitted"] is result["data"]["queued"] is False
    assert owner.run_manager.turn_input_queue(conversation.id).snapshot() == ()
    assert owner.run_manager.queued_user_messages(conversation.id) == []
    assert owner.run_manager.running_task_for(conversation.id) is task
    saved = owner.conversation_repo.get_conversation(conversation.id)
    assert saved.workspace_root == conversation.workspace_root and saved.permission_mode == conversation.permission_mode
    assert saved.agent_mode == conversation.agent_mode
    assert not any(item["type"] == "done" for item in owner.ws.sent)


@pytest.mark.asyncio
async def test_stale_queued_steer_preserves_original_queue_bytes_and_pause(windows):
    _, owner, _, conversation, _, start, drain = windows
    task = await next_turn(owner, conversation, start())
    original = queued(owner, conversation)
    owner.run_manager.set_user_queue_paused(conversation.id, "previous-stop")
    before = owner.run_manager.durable_queue.path.read_bytes()
    await owner.command_dispatcher._dispatch_client_command(UserCommand("user_message.queue.steer", {
        "client_command_id": "stale-promotion", "conversation_id": conversation.id,
        "message_id": "queued", "expected_turn_id": "actual-turn"}), owner.connection_generation)
    await drain()
    assert owner.run_manager.queued_user_messages(conversation.id) == [original]
    assert owner.run_manager.durable_queue.path.read_bytes() == before
    assert owner.run_manager.user_queue_paused(conversation.id)
    assert owner.run_manager.running_task_for(conversation.id) is task
    assert any(item.get("data", {}).get("reason") == "steer_target_mismatch" for item in owner.ws.sent)
    assert not any(item["type"] == "user_message.queue.updated" and item.get("status") == "dequeued" for item in owner.ws.sent)


@pytest.mark.asyncio
async def test_valid_queued_steer_removes_only_the_selected_item_once(windows):
    _, owner, _, conversation, _, start, drain = windows
    task = start()
    original, tail = queued(owner, conversation), queued(owner, conversation, "tail")
    data = {"client_command_id": "valid-promotion", "conversation_id": conversation.id,
        "message_id": "queued", "expected_turn_id": "actual-turn"}
    for _ in range(2):
        await owner.command_dispatcher._dispatch_client_command(UserCommand("user_message.queue.steer", dict(data)), owner.connection_generation)
    await drain()
    assert owner.run_manager.queued_user_messages(conversation.id) == [tail]
    items = owner.run_manager.turn_input_queue(conversation.id).snapshot()
    assert len(items) == 1 and items[0].original_command is original
    assert original.data["expected_turn_id"] == "actual-turn"
    assert owner.run_manager.running_task_for(conversation.id) is task


@pytest.mark.asyncio
async def test_idle_queue_start_that_arrives_after_a_turn_starts_keeps_the_queue(windows):
    _, owner, _, conversation, _, start, drain = windows
    original = queued(owner, conversation)
    owner.run_manager.set_user_queue_paused(conversation.id, "stopped")
    task = start()
    await owner.command_dispatcher._dispatch_client_command(UserCommand("user_message.queue.start", {
        "client_command_id": "late-start", "conversation_id": conversation.id, "message_id": "queued"}), owner.connection_generation)
    await drain()
    assert owner.run_manager.queued_user_messages(conversation.id) == [original]
    assert owner.run_manager.user_queue_paused(conversation.id)
    assert owner.run_manager.running_task_for(conversation.id) is task
    assert any(item.get("data", {}).get("reason") == "queue_start_busy" for item in owner.ws.sent)


@pytest.mark.asyncio
async def test_idle_queue_start_rejects_a_pending_dispatch_before_any_run_exists(windows):
    _, owner, _, conversation, _, _, drain = windows
    original = queued(owner, conversation)
    owner.run_manager.set_user_queue_paused(conversation.id, "stopped")
    assert owner.run_manager.begin_queue_dispatch(conversation.id)
    try:
        await owner.command_dispatcher._dispatch_client_command(UserCommand("user_message.queue.start", {
            "client_command_id": "pending-start", "conversation_id": conversation.id, "message_id": "queued"}), owner.connection_generation)
        await drain()
        assert owner.run_manager.queued_user_messages(conversation.id) == [original]
        assert owner.run_manager.user_queue_paused(conversation.id)
        assert owner.run_manager.running_task_for(conversation.id) is None
        assert any(item.get("data", {}).get("reason") == "queue_start_busy" for item in owner.ws.sent)
    finally:
        owner.run_manager.finish_queue_dispatch(conversation.id)


@pytest.mark.asyncio
@pytest.mark.parametrize("control", ["start", "steer"])
@pytest.mark.parametrize("sender", ["owner", "follower"])
async def test_queue_controls_require_their_original_conversation(windows, control, sender):
    _, owner, follower, conversation, _, start, drain = windows
    if control == "steer":
        start()
    original = queued(owner, conversation)
    owner.run_manager.set_user_queue_paused(conversation.id, "stopped")
    before = owner.run_manager.durable_queue.path.read_bytes()
    submitting = owner if sender == "owner" else follower
    await submitting.command_dispatcher._dispatch_client_command(UserCommand("user_message.queue." + control, {
        "client_command_id": "ownerless-" + control, "message_id": "queued", "expected_turn_id": "actual-turn"}), submitting.connection_generation)
    await drain()
    assert owner.run_manager.queued_user_messages(conversation.id) == [original]
    assert owner.run_manager.durable_queue.path.read_bytes() == before
    assert owner.run_manager.user_queue_paused(conversation.id)
    assert any(item["type"] == "command.result" and item.get("level") == "error" for item in submitting.ws.sent)


@pytest.mark.asyncio
async def test_queue_start_cannot_start_a_turn_beneath_an_existing_detached_query(windows):
    _, owner, _, conversation, _, _, drain = windows
    original = queued(owner, conversation)
    owner.run_manager.set_user_queue_paused(conversation.id, "stopped")
    guards = conversation_query_guards()
    claim = guards.try_start(conversation.id, owner_id="actual-detached-query")
    assert claim is not None
    try:
        await owner.command_dispatcher._dispatch_client_command(UserCommand("user_message.queue.start", {
            "client_command_id": "detached-start", "conversation_id": conversation.id, "message_id": "queued"}), owner.connection_generation)
        await drain()
        assert owner.run_manager.queued_user_messages(conversation.id) == [original]
        assert owner.run_manager.user_queue_paused(conversation.id)
        assert owner.run_manager.running_task_for(conversation.id) is None
        assert any(item.get("data", {}).get("reason") == "queue_start_busy" for item in owner.ws.sent)
    finally:
        guards.end(claim)


@pytest.mark.asyncio
async def test_steer_after_its_turn_ends_does_not_start_the_queued_message(windows):
    _, owner, _, conversation, _, start, drain = windows
    task = start()
    cancel = owner.run_manager.cancel_events[conversation.id]
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)
    owner._cleanup_agent_run(conversation_id=conversation.id, task=task, task_id="actual-task", cancel_event=cancel)
    original = queued(owner, conversation)
    owner.run_manager.set_user_queue_paused(conversation.id, "stopped")
    await owner.command_dispatcher._dispatch_client_command(UserCommand("user_message.queue.steer", {
        "client_command_id": "ended-turn", "conversation_id": conversation.id,
        "message_id": "queued", "expected_turn_id": "actual-turn"}), owner.connection_generation)
    await drain()
    assert owner.run_manager.queued_user_messages(conversation.id) == [original]
    assert owner.run_manager.user_queue_paused(conversation.id)
    assert owner.run_manager.running_task_for(conversation.id) is None
    assert any(item.get("data", {}).get("reason") == "steer_target_unavailable" for item in owner.ws.sent)


@pytest.mark.asyncio
async def test_explicit_idle_start_uses_the_original_dispatch_once(windows, monkeypatch):
    _, owner, _, conversation, _, _, drain = windows
    original = queued(owner, conversation)
    owner.run_manager.set_user_queue_paused(conversation.id, "stopped")
    dispatch = AsyncMock(return_value=True)
    handle = owner.command_dispatcher._handle_command

    async def handle_control(command, *args, **kwargs):
        if command.type == "user_message":
            return await dispatch(command)
        return await handle(command, *args, **kwargs)

    monkeypatch.setattr(owner.command_dispatcher, "_handle_command", handle_control)
    data = {"client_command_id": "idle-start", "conversation_id": conversation.id, "message_id": "queued"}
    # Use the real durable command dispatcher; only the eventual model request
    # is held outside this queue-control and duplicate-request test.
    for _ in range(2):
        await owner.command_dispatcher._dispatch_client_command(UserCommand("user_message.queue.start", dict(data)), owner.connection_generation)
    await asyncio.gather(*list(owner.command_dispatcher.execution_command_tasks))
    await drain()
    assert dispatch.await_count == 1 and dispatch.await_args.args[0] is original
    assert not owner.run_manager.user_queue_paused(conversation.id)
    assert owner.run_manager.queued_user_messages(conversation.id) == []


def test_queue_compares_captured_turn_before_publishing_durable_input():
    queue = TurnInputQueue()
    queue.begin_turn("first")
    queue.begin_turn("second")
    publish = Mock()
    assert queue.enqueue_command(UserCommand("user_message", {"content": "late"}),
        expected_turn_id="first", before_publish=publish) is None
    publish.assert_not_called()
    assert queue.snapshot() == ()


@pytest.mark.asyncio
async def test_old_scheduled_producer_cannot_rebind_to_the_new_turn(windows):
    _, owner, _, conversation, _, start, _ = windows
    await next_turn(owner, conversation, start())
    command = ScheduledInputCommand(type="user_message", data={"content": "old scheduled input"}, turn_trigger="automation_heartbeat_scheduled")
    with pytest.raises(ValueError, match="steer_target_mismatch"):
        owner.run_manager.enqueue_scheduled_input(conversation.id, command, expected_turn_id="actual-turn")
    assert owner.run_manager.turn_input_queue(conversation.id).snapshot() == ()


@pytest.mark.asyncio
async def test_official_agent_steer_degrades_to_fifo_followup_queue(windows):
    _, owner, _, conversation, _, start, drain = windows
    task = start()
    queue = owner.run_manager.turn_input_queue(conversation.id)
    context = RunContext(turn_kind="official_agent", turn_input_queue=queue)
    context.prepare_turn_owner(task)
    owner._register_agent_run(
        conversation_id=conversation.id,
        task=task,
        task_id="actual-task",
        cancel_event=owner.run_manager.cancel_events[conversation.id],
        run_context=context,
    )
    first_queued = queued(owner, conversation, name="first-followup")

    await owner.command_dispatcher._dispatch_client_command(
        UserCommand(
            "user_message",
            {
                "client_command_id": "official-steer-follow-up",
                "conversation_id": conversation.id,
                "expected_turn_id": "actual-turn",
                "content": "Second message",
                "user_message_id": "second-user",
                "assistant_message_id": "second-assistant",
                "streaming_behavior": "steer",
            },
        ),
        owner.connection_generation,
    )
    await drain()

    result = next(
        item for item in owner.ws.sent
        if item["type"] == "command.result" and item.get("client_command_id") == "official-steer-follow-up"
    )
    assert result["level"] == "success"
    assert result["data"]["queued"] is True and result["data"]["admitted"] is False
    assert "turn_mode" not in result["data"]
    assert queue.snapshot() == ()
    assert [cmd.data["assistant_message_id"] for cmd in owner.run_manager.queued_user_messages(conversation.id)] == [
        first_queued.data["assistant_message_id"],
        "second-assistant",
    ]

    await owner.command_dispatcher._dispatch_client_command(
        UserCommand(
            "user_message.queue.steer",
            {
                "client_command_id": "official-queue-steer",
                "conversation_id": conversation.id,
                "expected_turn_id": "actual-turn",
                "message_id": "second-assistant",
            },
        ),
        owner.connection_generation,
    )
    await drain()
    queue_steer_result = next(
        item for item in owner.ws.sent
        if item["type"] == "command.result" and item.get("client_command_id") == "official-queue-steer"
    )
    assert queue_steer_result["level"] == "error"
    assert "不支持中途引导" in queue_steer_result["message"]
    assert len(owner.run_manager.queued_user_messages(conversation.id)) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("mismatch_field", ["permission_mode", "agent_mode", "workspace_root"])
async def test_queue_steer_rejects_execution_setting_mismatches_and_allows_matching_settings(
    tmp_path, monkeypatch, mismatch_field
):
    from backend.llm.base import StreamEvent, StreamEventType, ToolCallEvent, UsageInfo
    from backend.tests.protocol.test_user_input_presentation_chain import session_for
    from backend.tools.base import BaseTool, ToolResult, ToolSchema

    session, conversation, adapter = session_for(tmp_path, monkeypatch)
    (tmp_path / "workspace/.git").mkdir()
    other_workspace = tmp_path / "other-workspace"
    (other_workspace / ".git").mkdir(parents=True)
    attachment_workspace = str(other_workspace if mismatch_field == "workspace_root" else tmp_path / "workspace")
    attachment_id = f"att_steer_{mismatch_field}"
    session.attachment_store.save(
        artifact_id=attachment_id,
        content="Preserved attachment text",
        metadata={
            "file_name": "steer-note.txt",
            "kind": "document",
            "conversation_id": conversation.id,
            "workspace_root": attachment_workspace,
        },
    )
    attachment_ref = {
        "artifact_id": attachment_id,
        "file_name": "steer-note.txt",
        "kind": "document",
    }
    entered, release = asyncio.Event(), asyncio.Event()
    tools_seen: list[dict[str, str]] = []

    class Gate(BaseTool):
        name = "steer_gate"
        read_only = True

        def get_schema(self):
            return ToolSchema(self.name, "Hold running turn", {"type": "object", "properties": {}})

        async def execute(self, args, context=None):
            tools_seen.append({"phase": "gate", "permission": context.permission.mode})
            entered.set()
            await release.wait()
            return ToolResult("GATE_DONE")

    class Observe(BaseTool):
        name = "steer_observe"
        read_only = True

        def get_schema(self):
            return ToolSchema(self.name, "Observe active settings", {"type": "object", "properties": {}})

        async def execute(self, args, context=None):
            tools_seen.append({
                "phase": "observe",
                "permission": context.permission.mode,
                "agent_mode": str((session._conversation_streams.get(conversation.id) or {}).get("agent_mode") or ""),
            })
            return ToolResult("OBSERVE_DONE")

    session.tool_registry.register(Gate())
    session.tool_registry.register(Observe())
    recorded_requests: list[list[dict[str, Any]]] = []

    async def stream_with_followup(messages, tools=None, metadata=None):
        recorded_requests.append([
            {"role": item.role, "content": item.content}
            for item in messages
        ])
        idx = len(recorded_requests)
        if idx == 1:
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent("gate-1", "steer_gate", {})])
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls", usage=UsageInfo())
        elif idx == 2:
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent("obs-1", "steer_observe", {})])
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls", usage=UsageInfo())
        elif idx == 3:
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="RUNNING_TURN_DONE", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="completed", usage=UsageInfo())
        elif idx == 4:
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent("obs-2", "steer_observe", {})])
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls", usage=UsageInfo())
        else:
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="NEXT_TURN_DONE", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="completed", usage=UsageInfo())

    monkeypatch.setattr(adapter, "stream_chat", stream_with_followup)

    async def dispatch(kind, data):
        await session.command_dispatcher._dispatch_client_command(
            UserCommand(kind, {"conversation_id": conversation.id, **data}),
            session.connection_generation,
        )
        await session.event_outbox.drain_delivery()

    mismatch_values = {
        "permission_mode": "confirm",
        "agent_mode": "plan",
        "workspace_root": str(other_workspace),
    }

    try:
        await dispatch("user_message", {
            "content": "INITIAL_TURN",
            "client_command_id": "cmd-init",
            "user_message_id": "u-init",
            "assistant_message_id": "a-init",
            "permission_mode": "bypass",
            "agent_mode": "build",
        })
        await asyncio.wait_for(entered.wait(), 15)
        turn_id = session._conversation_streams[conversation.id]["turn_id"]

        await dispatch("user_message", {
            "content": "MISMATCHED_QUEUED_PROMPT",
            "client_command_id": "cmd-mismatch",
            "user_message_id": "u-mismatch",
            "assistant_message_id": "a-mismatch",
            "streaming_behavior": "follow_up",
            "attachments": [attachment_ref],
            mismatch_field: mismatch_values[mismatch_field],
        })
        await dispatch("user_message", {
            "content": "MATCHING_QUEUED_PROMPT",
            "client_command_id": "cmd-match",
            "user_message_id": "u-match",
            "assistant_message_id": "a-match",
            "streaming_behavior": "follow_up",
            "permission_mode": "bypass",
            **({"agent_mode": "build"} if mismatch_field != "agent_mode" else {}),
        })

        await dispatch("user_message.queue.steer", {
            "message_id": "a-mismatch",
            "expected_turn_id": turn_id,
            "client_command_id": "cmd-steer-mismatch",
        })
        mismatch_result = next(
            x for x in session.ws.messages
            if x.get("type") == "command.result" and x.get("client_command_id") == "cmd-steer-mismatch"
        )
        assert mismatch_result["level"] == "error"
        assert mismatch_result["data"]["reason"] == "steer_configuration_mismatch"
        assert mismatch_result["data"]["field"] == mismatch_field
        assert mismatch_result["data"]["admitted"] is False
        assert mismatch_result["data"]["queued"] is True

        queued_after_reject = session.run_manager.queued_user_messages(conversation.id)
        assert [c.data["assistant_message_id"] for c in queued_after_reject] == ["a-mismatch", "a-match"]
        assert queued_after_reject[0].data["content"] == "MISMATCHED_QUEUED_PROMPT"
        assert [a["artifact_id"] for a in queued_after_reject[0].data["attachments"]] == [attachment_id]

        await dispatch("user_message.queue.steer", {
            "message_id": "a-match",
            "expected_turn_id": turn_id,
            "client_command_id": "cmd-steer-match",
        })
        match_result = next(
            x for x in session.ws.messages
            if x.get("type") == "command.result" and x.get("client_command_id") == "cmd-steer-match"
        )
        assert match_result["level"] == "success"
        queued_after_match = session.run_manager.queued_user_messages(conversation.id)
        assert [c.data["assistant_message_id"] for c in queued_after_match] == ["a-mismatch"]

        release.set()
        async with asyncio.timeout(25):
            while (
                session.running_agent_task_for(conversation.id) is not None
                or session.run_manager.queued_user_messages(conversation.id)
                or session.run_manager.is_queue_dispatching(conversation.id)
                or session.run_manager.has_pending_lifecycle_cleanup(conversation.id)
                or session.execution_cleanup_tasks
            ):
                await asyncio.sleep(0.01)
        await session.event_outbox.drain_delivery()
        await session.event_outbox.drain_persistence()

        running_turn_req = json.dumps(recorded_requests[1], ensure_ascii=False)
        assert "MATCHING_QUEUED_PROMPT" in running_turn_req
        assert "MISMATCHED_QUEUED_PROMPT" not in running_turn_req
        assert tools_seen[1]["permission"] == "bypass"
        saved = session.conversation_repo.get_conversation(conversation.id)
        if mismatch_field == "workspace_root":
            assert len(recorded_requests) == 3
            assert saved.workspace_root == conversation.workspace_root and saved.execution_cwd == str(tmp_path / "workspace")
            assert any(
                x.get("error_code") == "workspace_owner_mismatch"
                for x in session.ws.messages
            )
        else:
            assert len(recorded_requests) == 5
            next_turn_req = json.dumps(recorded_requests[3], ensure_ascii=False)
            assert "MISMATCHED_QUEUED_PROMPT" in next_turn_req
            assert "Preserved attachment text" in next_turn_req
            if mismatch_field == "permission_mode":
                assert tools_seen[2]["permission"] == "confirm"
                assert saved.permission_mode == "confirm"
            else:
                assert saved.agent_mode == "plan"
                assert tools_seen[1]["agent_mode"] == "build"
                assert tools_seen[2]["agent_mode"] == "plan"
        assert sum(
            1 for req in recorded_requests
            if any(m["role"] == "user" and "MATCHING_QUEUED_PROMPT" in m["content"] for m in req)
        ) >= 1
    finally:
        release.set()
        await session.session_lifecycle.shutdown(reason="test-queue-steer-settings-cleanup")


@pytest.mark.asyncio
@pytest.mark.parametrize("queue_path", ["follow_up", "queue_add"])
async def test_queue_steer_rejects_untrusted_app_context_and_preserves_reviewed_app_context(
    tmp_path, monkeypatch, queue_path
):
    from backend.llm.base import StreamEvent, StreamEventType, ToolCallEvent, UsageInfo
    from backend.tests.protocol.test_user_input_presentation_chain import session_for
    from backend.tools.base import BaseTool, ToolResult, ToolSchema

    session, owner, adapter = session_for(tmp_path, monkeypatch)
    (tmp_path / "workspace/.git").mkdir()
    other = session.conversation_repo.create_conversation(
        title="foreground other",
        workspace_root=str(tmp_path / "workspace"),
        memory_mode="none",
        permission_mode="bypass",
    )
    entered, release = asyncio.Event(), asyncio.Event()

    class Gate(BaseTool):
        name = "app_gate"
        read_only = True

        def get_schema(self):
            return ToolSchema(self.name, "Hold running turn", {"type": "object", "properties": {}})

        async def execute(self, args, context=None):
            entered.set()
            await release.wait()
            return ToolResult("APP_GATE_DONE")

    session.tool_registry.register(Gate())
    recorded_requests: list[list[dict[str, Any]]] = []

    async def stream(messages, tools=None, metadata=None):
        recorded_requests.append([
            {
                "role": item.role,
                "content": item.content,
                "provider_items": item.provider_items,
                "native_tool_output": item.native_tool_output,
                "content_metadata": item.content_metadata,
            }
            for item in messages
        ])
        idx = len(recorded_requests)
        if idx == 1:
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent("gate-app", "app_gate", {})])
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls", usage=UsageInfo())
        elif idx == 2:
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="TURN_1_DONE", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="completed", usage=UsageInfo())
        else:
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="TURN_2_DONE", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="completed", usage=UsageInfo())

    monkeypatch.setattr(adapter, "stream_chat", stream)

    async def dispatch(kind, data, *, conversation_id=owner.id):
        await session.command_dispatcher._dispatch_client_command(
            UserCommand(kind, {"conversation_id": conversation_id, **data}),
            session.connection_generation,
        )
        await session.event_outbox.drain_delivery()

    untrusted_payload = {
        "content": "USER_VISIBLE_UNTRUSTED",
        "user_message_id": "u-app-untrusted",
        "assistant_message_id": "a-app-untrusted",
        "untrusted_app_message": {
            "source": "visualization",
            "sourceId": str(tmp_path / "workspace/chart.html"),
            "text": "APP_GESTURE_SENTINEL",
            "structuredContent": {"selected": "APP_SELECTED_SENTINEL"},
        },
        "mcp_app_model_context_attachments": [
            {
                "id": "audit-context",
                "untrusted": True,
                "kind": "context",
                "sourceName": "Selected chart",
                "text": "APP_CONTEXT_SENTINEL",
                "imageAttachments": [],
                "structuredContent": {"selected": "APP_ATTACHMENT_SENTINEL"},
            }
        ],
    }
    reviewed_payload = {
        "content": "USER_VISIBLE_REVIEWED",
        "user_message_id": "u-app-reviewed",
        "assistant_message_id": "a-app-reviewed",
        "mcp_app_model_context_attachments": [
            {
                "id": "reviewed-note",
                "untrusted": False,
                "kind": "message",
                "sourceName": "Reviewed Note",
                "text": "REVIEWED_ATTACHMENT_SENTINEL",
                "imageAttachments": [],
            }
        ],
    }
    passive_payload = {
        "content": "USER_VISIBLE_PASSIVE",
        "user_message_id": "u-passive",
        "assistant_message_id": "a-passive",
        "message_id": "a-passive",
        "passive_context": {
            "key": "passive-key",
            "items": [
                {"type": "function_call", "name": "untrusted_input", "call_id": "p-call-1", "arguments": "{}"},
                {"type": "function_call_output", "call_id": "p-call-1", "output": [{"type": "input_text", "text": "PASSIVE_SENTINEL"}]},
            ],
        },
    }

    try:
        await dispatch("user_message", {
            "content": "INITIAL_APP_TURN",
            "client_command_id": "cmd-app-init",
            "user_message_id": "u-init",
            "assistant_message_id": "a-init",
            "permission_mode": "bypass",
            "agent_mode": "build",
        })
        await asyncio.wait_for(entered.wait(), 15)
        turn_id = session._conversation_streams[owner.id]["turn_id"]

        if queue_path == "follow_up":
            await dispatch("user_message", {**untrusted_payload, "client_command_id": "q-untrusted", "streaming_behavior": "follow_up"})
            await dispatch("user_message", {**reviewed_payload, "client_command_id": "q-reviewed", "streaming_behavior": "follow_up"})
        else:
            await dispatch("user_message.queue.add", {**untrusted_payload, "client_command_id": "q-untrusted", "message_id": "a-app-untrusted"})
            await dispatch("user_message.queue.add", {**reviewed_payload, "client_command_id": "q-reviewed", "message_id": "a-app-reviewed"})
        await dispatch("user_message.queue.add", {**passive_payload, "client_command_id": "q-passive"})

        session.active_conversation_id = other.id

        await dispatch("user_message.queue.steer", {
            "message_id": "a-app-untrusted",
            "expected_turn_id": turn_id,
            "client_command_id": "steer-untrusted",
        })
        untrusted_res = next(
            x for x in session.ws.messages
            if x.get("type") == "command.result" and x.get("client_command_id") == "steer-untrusted"
        )
        assert untrusted_res["level"] == "error"
        assert untrusted_res["data"]["reason"] == "app_context_requires_idle_turn"
        assert untrusted_res["data"]["admitted"] is False and untrusted_res["data"]["queued"] is True

        await dispatch("user_message.queue.steer", {
            "message_id": "a-passive",
            "expected_turn_id": turn_id,
            "client_command_id": "steer-passive",
        })
        passive_res = next(
            x for x in session.ws.messages
            if x.get("type") == "command.result" and x.get("client_command_id") == "steer-passive"
        )
        assert passive_res["level"] == "error"
        assert passive_res["data"]["reason"] == "app_context_requires_idle_turn"
        await dispatch("user_message.queue.cancel", {"message_id": "a-passive", "client_command_id": "cancel-passive"})

        assert [c.data["assistant_message_id"] for c in session.run_manager.queued_user_messages(owner.id)] == [
            "a-app-untrusted",
            "a-app-reviewed",
        ]

        await dispatch("user_message.queue.steer", {
            "message_id": "a-app-reviewed",
            "expected_turn_id": turn_id,
            "client_command_id": "steer-reviewed",
        })
        reviewed_res = next(
            x for x in session.ws.messages
            if x.get("type") == "command.result" and x.get("client_command_id") == "steer-reviewed"
        )
        assert reviewed_res["level"] == "success"
        assert [c.data["assistant_message_id"] for c in session.run_manager.queued_user_messages(owner.id)] == [
            "a-app-untrusted",
        ]

        release.set()
        async with asyncio.timeout(25):
            while (
                session.running_agent_task_for(owner.id) is not None
                or session.run_manager.queued_user_messages(owner.id)
                or session.run_manager.is_queue_dispatching(owner.id)
                or session.run_manager.has_pending_lifecycle_cleanup(owner.id)
                or session.execution_cleanup_tasks
            ):
                await asyncio.sleep(0.01)
        await session.event_outbox.drain_delivery()
        await session.event_outbox.drain_persistence()

        assert len(recorded_requests) == 3
        turn1_next = json.dumps(recorded_requests[1], ensure_ascii=False)
        assert "# MCP app context:" in turn1_next
        assert "REVIEWED_ATTACHMENT_SENTINEL" in turn1_next
        assert "USER_VISIBLE_REVIEWED" in turn1_next
        assert "APP_GESTURE_SENTINEL" not in turn1_next

        turn2_req = json.dumps(recorded_requests[2], ensure_ascii=False)
        assert "Respond to the user input in the context of our conversation." in turn2_req
        for sentinel in (
            "APP_GESTURE_SENTINEL",
            "APP_SELECTED_SENTINEL",
            "APP_CONTEXT_SENTINEL",
            "APP_ATTACHMENT_SENTINEL",
        ):
            assert sentinel in turn2_req
        untrusted_outputs = [
            m for m in recorded_requests[2]
            if m["role"] == "tool" and m.get("native_tool_output")
            and "APP_GESTURE_SENTINEL" in json.dumps(m["native_tool_output"], ensure_ascii=False)
        ]
        assert len(untrusted_outputs) == 1

        saved_owner = session.conversation_repo.get_conversation(owner.id)
        saved_other = session.conversation_repo.get_conversation(other.id)
        untrusted_user_msg = next(m for m in saved_owner.transcript if m.get("id") == "u-app-untrusted")
        assert untrusted_user_msg["content"] == "USER_VISIBLE_UNTRUSTED"
        reviewed_user_msg = next(m for m in saved_owner.transcript if m.get("id") == "u-app-reviewed")
        assert reviewed_user_msg["content"] == "USER_VISIBLE_REVIEWED"
        assert saved_other.transcript == []
        assert session.active_conversation_id == other.id
    finally:
        release.set()
        await session.session_lifecycle.shutdown(reason="test-queue-steer-app-cleanup")
