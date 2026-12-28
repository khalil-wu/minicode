"""Regeneration rewrites the transcript, so it must not run while another
owner (a scheduled task, a REST run, or another window) holds the conversation.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
import pytest_asyncio

from backend.agent.context import ContextBuilder
from backend.agent.conversation_query_guard import conversation_query_guards
from backend.agent.message import UserCommand
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings, PermissionSettings
from backend.conversations.repository import ConversationRepository
from backend.llm.base import LLMAdapter
from backend.permissions.checker import PermissionChecker
from backend.tools.registry import ToolRegistry
from backend.workspace.trust import trust_created_task_directory
from backend.ws.handler import WebSocketSession


class _Provider(LLMAdapter):
    async def stream_chat(self, messages, tools=None):
        if False:
            yield

    async def simple_chat(self, messages):
        return ""


@pytest_asyncio.fixture
async def session(tmp_path, monkeypatch):
    trust_created_task_directory(tmp_path)
    owner = WebSocketSession(
        session_id="regen-session", websocket=SimpleNamespace(), llm=_Provider(),
        artifact_store=ArtifactStore(storage_dir=str(tmp_path / "artifacts")), tool_registry=ToolRegistry(),
        permission_checker=PermissionChecker(PermissionSettings(), tmp_path), config=AppConfig(llm=LLMSettings(api_key="fixture")),
    )
    owner.conversation_repo = ConversationRepository(tmp_path / "conversations")
    conversation = owner.conversation_repo.create_conversation(
        title="Owner", workspace_root=str(tmp_path), permission_mode="confirm",
        transcript=[
            {"id": "u1", "role": "user", "content": "first"},
            {"id": "a1", "role": "assistant", "content": "answer"},
        ],
    )
    context = ContextBuilder(llm=owner.llm, conversation_id=conversation.id)
    admitted = await context.start_turn("first", AgentState(user_message="first"))
    context.record_admitted_user_input(admitted, text="first", turn_id="turn-first",
        message_id="u1", acceptance_order=1)
    context.record_turn_admission("u1", {"history_start": 0, "history_end": context.history_length})
    context.append_assistant("answer", phase="final_answer")
    owner.conversation_repo.commit_turn_admission(conversation.id,
        user_message={"id": "u1", "role": "user", "content": "first"},
        context_snapshot=context.export_snapshot(), expected_revision=conversation.revision)
    owner.active_conversation_id = conversation.id
    owner.set_permission_context_mode("confirm", source="fixture")
    monkeypatch.setattr(owner, "send_event", AsyncMock())
    monkeypatch.setattr(owner, "start_agent_run", AsyncMock())
    monkeypatch.setattr(owner.session_lifecycle, "workspace_root_for_conversation", lambda _c: tmp_path)
    monkeypatch.setattr(owner.run_manager, "watch_conversation_notifications", lambda _id: None)
    cancel_agent_runs = owner.cancel_agent_runs
    yield owner, conversation.id
    monkeypatch.setattr(owner, "cancel_agent_runs", cancel_agent_runs)
    await owner.session_lifecycle.shutdown(reason="regeneration-fence-test")


def _regenerate(owner, conversation_id):
    return owner.command_dispatcher._handle_command(UserCommand(
        type="user_message",
        data={
            "content": "redo", "conversation_id": conversation_id,
            "retry_from_message_id": "u1",
            "assistant_message_id": "a2", "user_message_id": "u2",
            "client_command_id": "retry-command",
        },
    ))


@pytest.mark.asyncio
async def test_regenerate_is_blocked_by_a_foreign_query_claim(session, monkeypatch):
    owner, conversation_id = session
    prepare = Mock(return_value={"user_message": {"id": "u1"}})
    monkeypatch.setattr(owner, "_prepare_retry_from_message", prepare)

    claim = conversation_query_guards().try_start(conversation_id, owner_id="scheduler:test")
    owner.run_manager.enqueue_user_message(conversation_id, UserCommand("user_message", {
        "content": "accepted follow-up", "conversation_id": conversation_id, "assistant_message_id": "queued-answer",
    }))
    assert claim is not None
    try:
        await _regenerate(owner, conversation_id)
    finally:
        assert conversation_query_guards().end(claim) is True

    prepare.assert_not_called()
    owner.start_agent_run.assert_not_awaited()
    transcript = owner.conversation_repo.get_conversation(conversation_id).transcript
    assert [message["id"] for message in transcript] == ["u1", "a1"]
    errors = [
        call.args[0]
        for call in owner.send_event.await_args_list
        if getattr(call.args[0], "type", "") == "command.result"
    ]
    assert any(event.data.get("client_command_id") == "retry-command" and event.data.get("data", {}).get("admitted") is False for event in errors)
    assert len(owner.run_manager.queued_user_messages(conversation_id)) == 1


@pytest.mark.asyncio
async def test_regenerate_rewinds_when_no_other_owner_holds_the_conversation(session, monkeypatch):
    owner, conversation_id = session
    prepare = Mock(return_value={"user_message": {"id": "u1"}})
    monkeypatch.setattr(owner, "_prepare_retry_from_message", prepare)

    await _regenerate(owner, conversation_id)

    prepare.assert_called_once()



def _retry_command(conversation_id, *, turn_trigger=None, content="redo", retry_id="u1"):
    packet = {
        "type": "user_message", "content": content, "conversation_id": conversation_id,
        "retry_from_message_id": retry_id, "assistant_message_id": "a2", "user_message_id": "u2",
        "client_command_id": "retry-command",
    }
    if turn_trigger is not None:
        packet["turn_trigger"] = turn_trigger
    return UserCommand.from_ws_message(packet)


def _refusal(owner):
    results = [
        call.args[0].data
        for call in owner.send_event.await_args_list
        if call.args[0].type == "command.result"
        and call.args[0].data.get("client_command_id") == "retry-command"
        and call.args[0].data.get("data", {}).get("admitted") is False
    ]
    assert len(results) == 1
    return results[0]


def _register_current_run(owner, conversation_id, task):
    task_id = "task-current"
    claim = conversation_query_guards().try_start(conversation_id,
        owner_id=f"ws:{owner.session_id}:{task_id}")
    assert claim is not None
    cancel_event = asyncio.Event()
    owner.run_manager.register(conversation_id=conversation_id, task=task, task_id=task_id,
        cancel_event=cancel_event, active_conversation_id=owner.active_conversation_id)
    return claim, cancel_event


@pytest.mark.asyncio
@pytest.mark.parametrize(("turn_trigger", "content", "is_edit"), [
    ("edit_user_message", "redo", True),
    ("edit_user_message", "first", True),
    (None, "redo", False),
    ("automation", "redo", False),
])
async def test_native_edit_refuses_its_own_running_owner_while_regeneration_can_cancel_it(
    session, monkeypatch, turn_trigger, content, is_edit,
):
    owner, conversation_id = session
    query_guards = conversation_query_guards()
    prepare = Mock(return_value={"user_message": {"id": "u1"}})
    monkeypatch.setattr(owner, "_prepare_retry_from_message", prepare)
    monkeypatch.setattr(owner, "schedule_next_queued_user_message", Mock())
    monkeypatch.setattr(owner.session_lifecycle, "schedule_task_runtime_update", lambda: None)
    running_task = asyncio.create_task(asyncio.Event().wait())
    claim, cancel_event = _register_current_run(owner, conversation_id, running_task)
    owner.run_manager.enqueue_user_message(conversation_id, UserCommand("user_message", {
        "content": "accepted follow-up", "conversation_id": conversation_id, "assistant_message_id": "queued-answer",
    }))
    before = owner.conversation_repo.get_conversation(conversation_id)
    original_transcript = deepcopy(before.transcript)
    original_snapshot = deepcopy(before.context_snapshot)

    async def cancel_owned_run(*, conversation_id, reason):
        assert reason == "user_regenerated"
        cancel_event.set()
        running_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await running_task
        owner.run_manager.cleanup(conversation_id=conversation_id, task=running_task,
            task_id="task-current", cancel_event=cancel_event)
        assert query_guards.end(claim) is True

    cancel = AsyncMock(side_effect=cancel_owned_run)
    monkeypatch.setattr(owner, "cancel_agent_runs", cancel)
    command = _retry_command(conversation_id, turn_trigger=turn_trigger, content=content)
    assert type(command) is UserCommand
    try:
        await owner.command_dispatcher._handle_command(command)
        if is_edit:
            cancel.assert_not_awaited()
            prepare.assert_not_called()
            owner.start_agent_run.assert_not_awaited()
            assert _refusal(owner)["message"] == "Cannot edit a message while a turn is in progress."
            assert query_guards.active_claim(conversation_id) == claim
            assert owner.running_agent_task_for(conversation_id) is running_task
            assert running_task.done() is False and cancel_event.is_set() is False
        else:
            cancel.assert_awaited_once_with(conversation_id=conversation_id, reason="user_regenerated")
            prepare.assert_called_once()
            owner.start_agent_run.assert_awaited_once()
            metadata = owner.start_agent_run.await_args.kwargs["metadata"]
            assert "_source_responses_metadata" not in metadata
            assert "_host_scheduled_input" not in metadata
        after = owner.conversation_repo.get_conversation(conversation_id)
        assert after.transcript == original_transcript and after.context_snapshot == original_snapshot
        assert len(owner.run_manager.queued_user_messages(conversation_id)) == 1
        assert query_guards.has_transition(conversation_id) is False
    finally:
        running_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await running_task
        owner.run_manager.cleanup(conversation_id=conversation_id, task=running_task,
            task_id="task-current", cancel_event=cancel_event)
        query_guards.end(claim)


@pytest.mark.asyncio
async def test_native_edit_rechecks_busy_after_awaited_command_owner_binding(session, monkeypatch):
    owner, conversation_id = session
    query_guards = conversation_query_guards()
    entered_binding = asyncio.Event()
    resume_binding = asyncio.Event()
    bind_owner = owner.command_dispatcher._bind_user_message_owner
    prepare = Mock()
    cancel = AsyncMock()
    monkeypatch.setattr(owner, "_prepare_retry_from_message", prepare)
    monkeypatch.setattr(owner, "cancel_agent_runs", cancel)
    monkeypatch.setattr(owner.session_lifecycle, "schedule_task_runtime_update", lambda: None)

    async def delayed_binding(command, target):
        await bind_owner(command, target)
        entered_binding.set()
        await resume_binding.wait()

    monkeypatch.setattr(owner.command_dispatcher, "_bind_user_message_owner", delayed_binding)
    submission = asyncio.create_task(owner.command_dispatcher._handle_command(
        _retry_command(conversation_id, turn_trigger="edit_user_message")))
    try:
        await asyncio.wait_for(entered_binding.wait(), 1)
        assert query_guards.active_claim(conversation_id) is None
        running_task = asyncio.create_task(asyncio.Event().wait())
        claim, cancel_event = _register_current_run(owner, conversation_id, running_task)
        try:
            resume_binding.set()
            await asyncio.wait_for(submission, 1)
            assert _refusal(owner)["message"] == "Cannot edit a message while a turn is in progress."
            cancel.assert_not_awaited()
            prepare.assert_not_called()
            owner.start_agent_run.assert_not_awaited()
            assert query_guards.active_claim(conversation_id) == claim
            assert query_guards.has_transition(conversation_id) is False
            assert running_task.done() is False and cancel_event.is_set() is False
        finally:
            running_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await running_task
            owner.run_manager.cleanup(conversation_id=conversation_id, task=running_task,
                task_id="task-current", cancel_event=cancel_event)
            assert query_guards.end(claim) is True
    finally:
        resume_binding.set()
        if not submission.done():
            submission.cancel()
        await asyncio.gather(submission, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("turn_trigger", ["edit_user_message", None])
async def test_edit_checks_newest_admitted_user_after_reserving_transition(session, monkeypatch, turn_trigger):
    owner, conversation_id = session
    query_guards = conversation_query_guards()
    reserve_transition = query_guards.try_transition
    prepare = Mock(return_value={"user_message": {"id": "u1"}})
    cancel = AsyncMock()
    monkeypatch.setattr(owner, "_prepare_retry_from_message", prepare)
    monkeypatch.setattr(owner, "cancel_agent_runs", cancel)

    def admit_newer_before_reservation(target, **kwargs):
        competing_claim = query_guards.try_start(target, owner_id="rest:completed-during-edit")
        assert competing_claim is not None
        try:
            current = owner.conversation_repo.get_conversation(target)
            owner.conversation_repo.commit_turn_admission(target,
                user_message={"id": "u-later", "role": "user", "content": "newer admitted input"},
                context_snapshot=current.context_snapshot, expected_revision=current.revision)
        finally:
            assert query_guards.end(competing_claim) is True
        return reserve_transition(target, **kwargs)

    monkeypatch.setattr(query_guards, "try_transition", admit_newer_before_reservation)
    await owner.command_dispatcher._handle_command(_retry_command(conversation_id, turn_trigger=turn_trigger))

    if turn_trigger == "edit_user_message":
        assert _refusal(owner)["message"] == "Only the most recent message can be edited."
        prepare.assert_not_called()
        owner.start_agent_run.assert_not_awaited()
    else:
        prepare.assert_called_once()
        assert prepare.call_args.kwargs["conversation"].transcript[-1]["id"] == "u-later"
        owner.start_agent_run.assert_awaited_once()
    cancel.assert_not_awaited()
    assert [message["id"] for message in owner.conversation_repo.get_conversation(conversation_id).transcript] == [
        "u1", "a1", "u-later",
    ]
    assert query_guards.has_transition(conversation_id) is False
    replacement = query_guards.try_start(conversation_id, owner_id="after-refusal")
    assert replacement is not None
    assert query_guards.end(replacement) is True


@pytest.mark.asyncio
@pytest.mark.parametrize("content", ["redo", "first"])
async def test_idle_native_edit_hands_off_transition_and_preserves_responses_trigger(session, monkeypatch, tmp_path, content):
    from backend.agent.provider_protocol import build_llm_request_metadata, build_provider_attempt_metadata
    from backend.agent.run_context import RunContext
    from backend.agent.runtime_records import AgentRunRecord
    from backend.llm.openai_adapter import _responses_client_metadata

    owner, conversation_id = session
    query_guards = conversation_query_guards()
    prepare = Mock(return_value={"user_message": {"id": "u1"}})
    cancel = AsyncMock()
    monkeypatch.setattr(owner, "_prepare_retry_from_message", prepare)
    monkeypatch.setattr(owner, "cancel_agent_runs", cancel)
    claims = []

    async def start_replacement(*args, **kwargs):
        assert args == (content,)
        assert query_guards.try_start(conversation_id, owner_id="rest:must-wait") is None
        transition = kwargs["metadata"].pop("_conversation_transition")
        claims.append(query_guards.handoff(transition, owner_id=f"ws:{owner.session_id}:edited-run"))

    monkeypatch.setattr(owner, "start_agent_run", AsyncMock(side_effect=start_replacement))
    try:
        await owner.command_dispatcher._handle_command(_retry_command(conversation_id,
            turn_trigger="edit_user_message", content=content))
        prepare.assert_called_once()
        cancel.assert_not_awaited()
        owner.start_agent_run.assert_awaited_once()
        assert len(claims) == 1 and query_guards.active_claim(conversation_id) == claims[0]
        assert query_guards.has_transition(conversation_id) is False
        metadata = owner.start_agent_run.await_args.kwargs["metadata"]
        assert metadata["_source_responses_metadata"] == {"turn_trigger": "edit_user_message"}
        assert "_host_scheduled_input" not in metadata
        assert metadata.get("input_origin", "user") == "user"
        request = build_llm_request_metadata(metadata=metadata, session_id=owner.session_id, task_id="edited-run",
            workspace_root=tmp_path, run_id="run-edit", conversation_id=conversation_id)
        context = ContextBuilder(llm=owner.llm, conversation_id=conversation_id)
        context.load_snapshot(owner.conversation_repo.get_conversation(conversation_id).context_snapshot)
        request = build_provider_attempt_metadata(request, context_builder=context,
            run_context=RunContext(responses_session_id=conversation_id),
            run_record=AgentRunRecord(run_id="run-edit", agent_path="/root"))
        client_metadata = _responses_client_metadata(request)
        assert "turn_trigger" not in client_metadata
        assert json.loads(client_metadata["x-codex-turn-metadata"])["turn_trigger"] == "edit_user_message"
        assert [message["id"] for message in owner.conversation_repo.get_conversation(conversation_id).transcript] == ["u1", "a1"]
    finally:
        for claim in claims:
            assert query_guards.end(claim) is True


@pytest.mark.asyncio
@pytest.mark.parametrize(("missing_conversation", "retry_id", "expected"), [
    (True, "u1", "Conversation state not found."),
    (False, "unknown-user", "Turn not found for edit."),
])
async def test_native_edit_rejects_missing_native_state_with_readable_errors(session, monkeypatch, missing_conversation, retry_id, expected):
    owner, conversation_id = session
    prepare = Mock()
    cancel = AsyncMock()
    monkeypatch.setattr(owner, "_prepare_retry_from_message", prepare)
    monkeypatch.setattr(owner, "cancel_agent_runs", cancel)
    target = "conv_missing_conversation" if missing_conversation else conversation_id
    await owner.command_dispatcher._handle_command(_retry_command(target,
        turn_trigger="edit_user_message", retry_id=retry_id))
    assert _refusal(owner)["message"] == expected
    prepare.assert_not_called()
    cancel.assert_not_awaited()
    owner.start_agent_run.assert_not_awaited()
    assert conversation_query_guards().has_transition(conversation_id) is False
