"""Goal handlers preserve the native read, accounting-mode and release boundaries."""
from __future__ import annotations

import json

import pytest

from backend.agent.run_context import RunContext
from backend.config import AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.llm.base import UsageInfo
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services.goal_runtime import GoalTurnAccounting, new_goal
from backend.tools.goal_tools import GoalTool
from backend.tools.registry import ToolRegistry
from backend.ws.execution_context import ConversationThreadRuntime


def tool_owner(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.services.goal_runtime.monotonic", lambda: 100.0)
    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation()
    repository.update_goal(conversation.id, {**new_goal("Actual saved objective", token_budget=10),
        "tokens_used": 4, "time_used_seconds": 7})
    thread = ConversationThreadRuntime(repository.store_instance_id(), conversation.id)
    accounting = GoalTurnAccounting(repository, conversation.id, wall_clock=thread.goal_wall_clock)
    usage = UsageInfo()
    accounting.register_usage("actual-root-run", usage)
    events = []

    async def emit(kind, payload):
        events.append((kind, payload))

    context = ToolExecutionContext(permission=PermissionContext(), conversation_id=conversation.id,
        run_context=RunContext(conversation_repository=repository, goal_accounting=accounting,
            environment_thread_runtime=thread), emit_event=emit)
    registry = ToolRegistry()
    config = AppConfig(llm=LLMSettings(api_key="offline"))
    for name in ("get_goal", "create_goal", "update_goal"):
        registry.register(GoalTool(name, config))
    return repository, conversation.id, accounting, usage, events, context, registry


@pytest.mark.asyncio
@pytest.mark.parametrize("initial_status", ["active", "paused", "blocked", "usage_limited", "budget_limited", "complete"])
@pytest.mark.parametrize("requested_status", ["complete", "paused", "blocked"])
async def test_update_goal_accounts_the_requested_source_mode_and_releases_the_turn(
    tmp_path, monkeypatch, initial_status, requested_status,
):
    repository, conversation_id, accounting, usage, events, context, registry = tool_owner(tmp_path, monkeypatch)
    initial_tokens = 10 if initial_status == "budget_limited" else 4
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "status": initial_status, "tokens_used": initial_tokens})
    usage.output_tokens = 2
    monkeypatch.setattr("backend.services.goal_runtime.monotonic", lambda: 102.7)
    result = await registry.execute("update_goal", {"status": requested_status}, context=context)
    assert not result.is_error
    response = json.loads(result.content)
    record = repository.get_conversation_summary(conversation_id)
    accounted_statuses = {"active", "budget_limited", "complete"} if requested_status == "complete" else {
        "active", "paused", "blocked", "usage_limited", "budget_limited"}
    charged = initial_status in accounted_statuses
    expected_tokens = initial_tokens + (2 if charged else 0)
    expected_status = "budget_limited" if initial_status == "budget_limited" and requested_status != "complete" else requested_status
    assert record.goal["status"] == expected_status
    assert record.goal["tokens_used"] == response["goal"]["tokens_used"] == expected_tokens
    assert record.goal["time_used_seconds"] == 7 + (2 if charged else 0)
    assert not record.goal["_continuation_pending"] and not accounting.goal_id
    assert len(events) == 1 and events[0][0] == "goal.updated"
    assert events[0][1]["goal"] == record.goal and events[0][1]["revision"] == record.revision
    if requested_status == "complete":
        assert isinstance(response["completion_budget_report"], str)
        assert "Goal achieved." in response["completion_budget_report"]
    usage.output_tokens += 50
    monkeypatch.setattr("backend.services.goal_runtime.monotonic", lambda: 140.0)
    assert accounting.account() is None
    assert repository.get_conversation_summary(conversation_id).goal == record.goal


@pytest.mark.asyncio
@pytest.mark.parametrize("requested_status", ["paused", "blocked"])
async def test_stopped_mode_budget_crossing_keeps_the_native_budget_terminal(tmp_path, monkeypatch, requested_status):
    repository, conversation_id, accounting, usage, events, context, registry = tool_owner(tmp_path, monkeypatch)
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "status": "usage_limited", "tokens_used": 9})
    usage.output_tokens = 2
    result = await registry.execute("update_goal", {"status": requested_status}, context=context)
    assert not result.is_error
    goal = repository.get_conversation_summary(conversation_id).goal
    assert goal["status"] == "budget_limited" and goal["tokens_used"] == 11
    assert not accounting.goal_id and not goal["_continuation_pending"]


@pytest.mark.asyncio
async def test_get_goal_returns_the_saved_snapshot_without_a_handler_mutation(tmp_path, monkeypatch):
    repository, conversation_id, accounting, usage, events, context, registry = tool_owner(tmp_path, monkeypatch)
    before = repository.get_conversation_summary(conversation_id)
    usage.output_tokens = 2
    monkeypatch.setattr("backend.services.goal_runtime.monotonic", lambda: 103.9)
    result = await registry.execute("get_goal", {}, context=context)
    response = json.loads(result.content)
    assert response["goal"]["tokens_used"] == 4 and response["goal"]["time_used_seconds"] == 7
    after = repository.get_conversation_summary(conversation_id)
    assert after.goal == before.goal and after.revision == before.revision and events == []
    assert accounting.account()["tokens_used"] == 6
    assert repository.get_conversation_summary(conversation_id).goal["time_used_seconds"] == 10


@pytest.mark.asyncio
async def test_rejected_create_does_not_charge_the_previous_goal_inside_the_handler(tmp_path, monkeypatch):
    repository, conversation_id, accounting, usage, events, context, registry = tool_owner(tmp_path, monkeypatch)
    before = repository.get_conversation_summary(conversation_id)
    usage.output_tokens = 2
    monkeypatch.setattr("backend.services.goal_runtime.monotonic", lambda: 103.9)
    result = await registry.execute("create_goal", {"objective": "Another objective"}, context=context)
    assert result.is_error and "unfinished goal" in result.content.lower()
    after = repository.get_conversation_summary(conversation_id)
    assert after.goal == before.goal and after.revision == before.revision and events == []
