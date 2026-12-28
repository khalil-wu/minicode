import asyncio
import json
import time
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from backend.agent.message import UserCommand
from backend.agent.run_context import RunContext
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.conversations.repository import ConversationRepository
from backend.feature_flags import FeatureFlags
from backend.llm.base import UsageInfo
from backend.services.goal_runtime import GoalTurnAccounting, new_goal
from backend.tests.protocol.test_user_input_presentation_chain import session_for


def goal_session(tmp_path, monkeypatch, *, maximum=None):
    session, conversation, adapter = session_for(tmp_path, monkeypatch)
    config = replace(session.config, feature_flags=FeatureFlags({"goals": True}),
        config_layer_stack=ConfigLayerStack((ConfigLayer(
            ConfigLayerSource("user", file=str(tmp_path / "config.toml")),
            {"goals": {"max_goal_token_budget": maximum}}),)))
    monkeypatch.setattr("backend.config.load_config", lambda **kwargs: config)
    return session, conversation, adapter


def occupy_turn(session, conversation_id, *, accounting=None):
    thread = session.execution_contexts.thread_runtime(session.conversation_repo.store_instance_id(), conversation_id)
    context = RunContext(conversation_repository=session.conversation_repo, goal_accounting=accounting,
        environment_thread_runtime=thread)
    task = asyncio.create_task(asyncio.Event().wait())
    session.run_manager.register(conversation_id=conversation_id, task=task, task_id="goal-external-turn",
        cancel_event=asyncio.Event(), active_conversation_id=conversation_id, run_context=context)
    return context


async def dispatch_goal(session, conversation_id, payload):
    command_id = f"goal-external-{len(session.ws.messages)}"
    with session.event_outbox.bind_client_command(command_id, "conversation.goal.set",
            owner=(conversation_id, "")), session.event_outbox.capture_command_results(include_data=True) as scope:
        await session.command_dispatcher._handle_command(UserCommand("conversation.goal.set", {
            "conversation_id": conversation_id, "source": "frontend.goal", **payload,
        }))
    await session.event_outbox.drain_delivery()
    await session.event_outbox.drain_persistence()
    receipt = next(row for row in reversed(session.ws.messages)
        if row.get("type") == "command.result" and row.get("client_command_id") == command_id)
    assert scope.results[-1]["level"] == receipt["level"]
    return receipt


def assert_committed_projection(session, conversation_id, receipt):
    record = session.conversation_repo.get_conversation(conversation_id)
    event = next(row for row in reversed(session.ws.messages)
        if row.get("type") == "goal.updated" and row["conversation_id"] == conversation_id)
    assert event["goal"] == receipt["data"]["goal"] == record.goal
    assert event["revision"] == receipt["data"]["revision"] == record.revision
    assert event["updated_at"] == record.updated_at
    return record, event


@pytest.mark.asyncio
@pytest.mark.parametrize("maximum,payload", [
    (500, {"text": "中" * 4001}), (500, {"text": "Valid goal", "token_budget": 0}),
    (500, {"text": "Valid goal", "token_budget": -1}), (500, {"text": "Valid goal", "token_budget": True}),
    (500, {"text": "Valid goal", "token_budget": "12"}), (500, {"text": "Valid goal", "token_budget": 1.5}),
    (500, {"text": "Valid goal", "token_budget": 501}), (500, {"text": "Valid goal", "token_budget": 1 << 63}),
    (0, {"text": "Valid goal", "token_budget": None}),
])
async def test_rejected_goal_request_does_not_construct_accounting_charge_or_record_intent(tmp_path, monkeypatch, maximum, payload):
    session, conversation, adapter = goal_session(tmp_path, monkeypatch, maximum=maximum)
    original = {**new_goal("Retained active goal", token_budget=100), "tokens_used": 25,
        "time_used_seconds": 30}
    session.conversation_repo.update_goal(conversation.id, original)
    context = occupy_turn(session, conversation.id)
    before = session.conversation_repo.get_conversation(conversation.id)
    try:
        receipt = await dispatch_goal(session, conversation.id, payload)
        assert receipt["level"] == "error"
        after = session.conversation_repo.get_conversation(conversation.id)
        assert after.goal == before.goal and after.revision == before.revision
        assert after.context_snapshot == before.context_snapshot
        assert context.goal_accounting is None
        assert not any(row.get("type") == "goal.updated" for row in session.ws.messages)
        assert adapter.requests == []
    finally:
        await session.session_lifecycle.shutdown(reason="goal_external_audit")


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["active", "paused", "blocked", "usage_limited", "budget_limited", "complete"])
async def test_objective_only_api_preserves_latest_epoch_budget_usage_and_status(tmp_path, monkeypatch, status):
    session, conversation, _ = goal_session(tmp_path, monkeypatch, maximum=500)
    original = {**new_goal("Original objective", token_budget=100), "status": status,
        "tokens_used": 100, "time_used_seconds": 30, "_empty_turns": 3, "_execution_failures": 2}
    session.conversation_repo.update_goal(conversation.id, original)
    occupy_turn(session, conversation.id)
    try:
        receipt = await dispatch_goal(session, conversation.id, {"text": "  Revised objective  "})
        assert receipt["level"] != "error"
        record, _ = assert_committed_projection(session, conversation.id, receipt)
        assert record.goal["text"] == "Revised objective" and record.goal["status"] == status
        for field in ("id", "created_at", "token_budget", "tokens_used", "time_used_seconds"):
            assert record.goal[field] == original[field]
        assert record.goal["_empty_turns"] == 0
        assert record.goal["_continuation_pending"] is (status == "active")
        history = record.context_snapshot["history"]
        assert 'User set the goal: "Revised objective"' in history[-1]["content"]
        assert "User set goal status" not in history[-1]["content"]
        assert history[-1]["input_origin"] == "user"
        assert history[-1]["accepted_input"]["kind"] == "user.goal"
        assert "is_user_input" not in history[-1]
        assert record.transcript == []
    finally:
        await session.session_lifecycle.shutdown(reason="goal_external_audit")


@pytest.mark.asyncio
@pytest.mark.parametrize("before_status,tokens,payload,expected_status,expected_budget", [
    ("complete", 100, {"text": "Resume completed objective", "status": "active"}, "budget_limited", 100),
    ("budget_limited", 100, {"status": "complete"}, "complete", 100),
    ("budget_limited", 100, {"status": "paused"}, "budget_limited", 100),
    ("budget_limited", 100, {"status": "blocked"}, "budget_limited", 100),
    ("active", 60, {"token_budget": 50}, "budget_limited", 50),
    ("budget_limited", 100, {"token_budget": 200}, "budget_limited", 200),
    ("budget_limited", 100, {"token_budget": 200, "status": "active"}, "active", 200),
    ("paused", 40, {"token_budget": None}, "paused", 500),
])
async def test_explicit_status_and_budget_follow_native_partial_update_rules(tmp_path, monkeypatch,
        before_status, tokens, payload, expected_status, expected_budget):
    session, conversation, _ = goal_session(tmp_path, monkeypatch, maximum=500)
    original = {**new_goal("Explicit user objective", token_budget=100), "status": before_status, "tokens_used": tokens}
    session.conversation_repo.update_goal(conversation.id, original)
    occupy_turn(session, conversation.id)
    try:
        receipt = await dispatch_goal(session, conversation.id, payload)
        assert receipt["level"] != "error"
        record, _ = assert_committed_projection(session, conversation.id, receipt)
        assert record.goal["status"] == expected_status and record.goal["token_budget"] == expected_budget
        assert record.goal["id"] == original["id"] and record.goal["tokens_used"] == tokens
        if "status" in payload:
            assert "User set goal status" in record.context_snapshot["history"][-1]["content"]
        else:
            assert record.context_snapshot.get("history", []) == []
    finally:
        await session.session_lifecycle.shutdown(reason="goal_external_audit")


@pytest.mark.asyncio
@pytest.mark.parametrize("maximum,budget_fields,expected_budget", [(500, {}, 500), (500, {"token_budget": None}, 500),
    (None, {"token_budget": None}, None)])
async def test_new_goal_uses_configured_maximum_or_unbounded_null(tmp_path, monkeypatch, maximum, budget_fields, expected_budget):
    session, conversation, _ = goal_session(tmp_path, monkeypatch, maximum=maximum)
    occupy_turn(session, conversation.id)
    try:
        receipt = await dispatch_goal(session, conversation.id, {"text": "中" * 4000, **budget_fields})
        record, _ = assert_committed_projection(session, conversation.id, receipt)
        assert record.goal["status"] == "active" and record.goal["token_budget"] == expected_budget
        assert record.goal["tokens_used"] == record.goal["time_used_seconds"] == 0
        assert len(record.goal["text"]) == 4000 and record.goal["id"]
    finally:
        await session.session_lifecycle.shutdown(reason="goal_external_audit")


@pytest.mark.asyncio
@pytest.mark.parametrize("cutoff_in_prepare", [True, False], ids=["flushed-cutoff", "retained-usage-owner"])
async def test_budget_resume_preserves_execution_audit_and_actual_usage_owner(tmp_path, monkeypatch, cutoff_in_prepare):
    session, conversation, _ = goal_session(tmp_path, monkeypatch)
    initial_time = time.monotonic()
    clock = [initial_time]
    monkeypatch.setattr("backend.services.goal_runtime.monotonic", lambda: clock[0])
    original = {**new_goal("Resume the running goal", token_budget=100), "tokens_used": 95,
        "_execution_failures": 2}
    session.conversation_repo.update_goal(conversation.id, original)
    thread = session.execution_contexts.thread_runtime(session.conversation_repo.store_instance_id(), conversation.id)
    accounting = GoalTurnAccounting(session.conversation_repo, conversation.id, wall_clock=thread.goal_wall_clock)
    usage = UsageInfo(output_tokens=10)
    accounting.register_usage("root", usage)
    usage.output_tokens = 15
    occupy_turn(session, conversation.id, accounting=accounting)
    clock[0] += 0.5
    if not cutoff_in_prepare:
        assert accounting.account()["status"] == "budget_limited"
        assert accounting.goal_id == original["id"]
    try:
        receipt = await dispatch_goal(session, conversation.id, {"status": "active", "token_budget": 200})
        record, event = assert_committed_projection(session, conversation.id, receipt)
        assert record.goal["id"] == original["id"] and record.goal["status"] == "active"
        assert record.goal["tokens_used"] == 100 and record.goal["time_used_seconds"] == 0
        assert record.goal["_execution_failures"] == 2
        assert accounting.execution_failure_goal_id == accounting.goal_id == original["id"]
        assert "_accounted_at" not in record.goal
        clock[0] += 0.5
        usage.output_tokens = 17
        progress = accounting.account()
        assert progress["tokens_used"] == 102
        assert progress["time_used_seconds"] == (0 if cutoff_in_prepare else 1)
        assert progress["_execution_failures"] == 2
        (tmp_path / "goal-budget-resume-evidence.json").write_text(json.dumps({"cutoff_in_prepare": cutoff_in_prepare,
            "goal_event": event, "command_receipt": receipt, "committed_goal": record.goal,
            "progress_after_resume": progress, "usage_owner": accounting.goal_id,
            "execution_failure_owner": accounting.execution_failure_goal_id}, indent=2) + "\n")
    finally:
        await session.session_lifecycle.shutdown(reason="goal_external_audit")


@pytest.mark.asyncio
async def test_partial_goal_write_preserves_usage_and_status_committed_after_user_intent(tmp_path, monkeypatch):
    session, conversation, _ = goal_session(tmp_path, monkeypatch)
    original = {**new_goal("Original objective", token_budget=100), "tokens_used": 20, "_execution_failures": 2}
    session.conversation_repo.update_goal(conversation.id, original)
    thread = session.execution_contexts.thread_runtime(session.conversation_repo.store_instance_id(), conversation.id)
    accounting = GoalTurnAccounting(session.conversation_repo, conversation.id, wall_clock=thread.goal_wall_clock)
    usage = UsageInfo(output_tokens=10)
    accounting.register_usage("root", usage)
    usage.output_tokens = 15
    occupy_turn(session, conversation.id, accounting=accounting)
    peer = ConversationRepository(tmp_path / "conversations")
    append = session.conversation_repo.append_user_goal_update
    def interleave(*args, **kwargs):
        recorded = append(*args, **kwargs)
        peer.mutate_goal(conversation.id, lambda goal: {**goal, "tokens_used": 73,
            "time_used_seconds": 42, "token_budget": 200, "status": "blocked"})
        return recorded
    monkeypatch.setattr(session.conversation_repo, "append_user_goal_update", interleave)
    try:
        receipt = await dispatch_goal(session, conversation.id, {"text": "Revised concurrent objective"})
        record, event = assert_committed_projection(session, conversation.id, receipt)
        assert record.goal["id"] == original["id"] and record.goal["text"] == "Revised concurrent objective"
        assert record.goal["tokens_used"] == 73 and record.goal["time_used_seconds"] == 42
        assert record.goal["token_budget"] == 200 and record.goal["status"] == "blocked"
        assert accounting.goal_id == "" and accounting.take_steering() == []
        assert len(accounting.take_user_updates()) == 1
        (tmp_path / "goal-chain-evidence.json").write_text(json.dumps({"goal_event": event,
            "command_receipt": receipt, "committed_goal": record.goal, "revision": record.revision}, indent=2) + "\n")
    finally:
        await session.session_lifecycle.shutdown(reason="goal_external_audit")


@pytest.mark.asyncio
async def test_owner_replacement_rejects_partial_write_but_keeps_durable_user_instruction(tmp_path, monkeypatch):
    session, conversation, _ = goal_session(tmp_path, monkeypatch)
    original = {**new_goal("Existing goal"), "status": "paused"}
    session.conversation_repo.update_goal(conversation.id, original)
    peer = ConversationRepository(tmp_path / "conversations")
    replacement = {**new_goal("Actual concurrent replacement"), "status": "paused", "tokens_used": 41}
    append = session.conversation_repo.append_user_goal_update
    def interleave(*args, **kwargs):
        recorded = append(*args, **kwargs)
        peer.update_goal(conversation.id, replacement)
        return recorded
    monkeypatch.setattr(session.conversation_repo, "append_user_goal_update", interleave)
    try:
        receipt = await dispatch_goal(session, conversation.id, {"text": "Requested user edit", "status": "active"})
        assert receipt["level"] == "error" and "no goal exists" in receipt["message"]
        record = session.conversation_repo.get_conversation(conversation.id)
        assert record.goal == replacement
        assert 'User set the goal: "Requested user edit"' in record.context_snapshot["history"][-1]["content"]
        assert 'User set goal status: "active"' in record.context_snapshot["history"][-1]["content"]
        assert not any(row.get("type") == "goal.updated" for row in session.ws.messages)
    finally:
        await session.session_lifecycle.shutdown(reason="goal_external_audit")


@pytest.mark.asyncio
async def test_goal_write_failure_keeps_recorded_intent_and_reports_actual_error(tmp_path, monkeypatch):
    session, conversation, _ = goal_session(tmp_path, monkeypatch)
    original = {**new_goal("Existing goal"), "status": "paused"}
    session.conversation_repo.update_goal(conversation.id, original)
    def fail(*args, **kwargs):
        raise OSError("Actual goal write failure")
    monkeypatch.setattr(session.conversation_repo, "mutate_goal", fail)
    try:
        receipt = await dispatch_goal(session, conversation.id, {"text": "Durable user edit"})
        assert receipt["level"] == "error" and receipt["message"] == "Actual goal write failure"
        assert receipt["command"] == "goal"
        record = session.conversation_repo.get_conversation(conversation.id)
        assert record.goal == original
        assert 'User set the goal: "Durable user edit"' in record.context_snapshot["history"][-1]["content"]
        assert not any(row.get("type") == "goal.updated" for row in session.ws.messages)
    finally:
        await session.session_lifecycle.shutdown(reason="goal_external_audit")


@pytest.mark.asyncio
async def test_objective_only_paused_goal_does_not_admit_an_automatic_turn(tmp_path, monkeypatch):
    session, conversation, adapter = goal_session(tmp_path, monkeypatch)
    original = {**new_goal("Paused user goal"), "status": "paused"}
    session.conversation_repo.update_goal(conversation.id, original)
    start = AsyncMock()
    monkeypatch.setattr(session, "start_agent_run", start)
    try:
        receipt = await dispatch_goal(session, conversation.id, {"text": "Edited paused objective"})
        record, _ = assert_committed_projection(session, conversation.id, receipt)
        assert record.goal["status"] == "paused" and record.goal["_continuation_pending"] is False
        start.assert_not_awaited()
        assert adapter.requests == [] and not session.run_manager.is_queue_dispatching(conversation.id)
    finally:
        await session.session_lifecycle.shutdown(reason="goal_external_audit")


def test_goal_repository_no_op_and_expected_owner_conflict_do_not_create_a_revision(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation()
    before = repository.update_goal(conversation.id, new_goal("Account only actual progress"))
    unchanged = repository.mutate_goal(conversation.id, lambda goal: goal)
    assert unchanged.goal == before.goal and unchanged.revision == before.revision
    mutation = lambda goal: pytest.fail("A replaced owner must not invoke the old mutation")
    assert repository.mutate_goal(conversation.id, mutation, expected_goal_id="replaced") is None
    after = repository.get_conversation(conversation.id)
    assert after.goal == before.goal and after.revision == before.revision
