"""Elapsed goal usage follows the real loaded thread, independently of wall time."""
from __future__ import annotations

import asyncio
import time
from dataclasses import replace
from unittest.mock import Mock

import pytest

from backend.conversations.repository import ConversationRepository
from backend.agent.run_context import RunContext
from backend.feature_flags import FeatureFlags
from backend.llm.base import UsageInfo
from backend.services.goal_runtime import GoalTurnAccounting, new_goal
from backend.tests.conversations.test_conversation_window_follower import windows
from backend.tests.scheduler.test_goal_external_mutation_chain import dispatch_goal, goal_session
from backend.tests.protocol.test_user_input_presentation_chain import session_for
from backend.ws.execution_context import ConversationThreadRuntime


@pytest.fixture
def elapsed_clock(monkeypatch):
    now = [100.0]
    monkeypatch.setattr("backend.services.goal_runtime.monotonic", lambda: now[0])
    return now


def saved_thread(tmp_path):
    repository = ConversationRepository(tmp_path / "goal-conversations")
    conversation = repository.create_conversation()
    record = repository.update_goal(conversation.id, new_goal("Finish the explicit local goal"))
    thread = ConversationThreadRuntime(repository.store_instance_id(), conversation.id)
    thread.goal_wall_clock.restore(record.goal)
    return repository, conversation.id, thread


def test_fractional_elapsed_survives_turn_changes_and_loaded_idle_time(tmp_path, elapsed_clock):
    repository, conversation_id, thread = saved_thread(tmp_path)
    wall_clock = thread.goal_wall_clock
    elapsed_clock[0] = 100.65
    first = GoalTurnAccounting(repository, conversation_id, wall_clock=wall_clock)
    revision = repository.get_conversation_summary(conversation_id).revision
    assert first.account()["time_used_seconds"] == 0
    assert repository.get_conversation_summary(conversation_id).revision == revision
    first.finish(status="completed")
    elapsed_clock[0] = 101.2
    assert wall_clock.account_idle(repository, conversation_id).goal["time_used_seconds"] == 1
    second = GoalTurnAccounting(repository, conversation_id, wall_clock=wall_clock)
    elapsed_clock[0] = 101.95
    assert second.account()["time_used_seconds"] == 1
    elapsed_clock[0] = 102.15
    assert second.account()["time_used_seconds"] == 2


def test_loaded_legacy_goal_ignores_offline_wall_time_and_clock_changes(tmp_path, elapsed_clock, monkeypatch):
    repository, conversation_id, thread = saved_thread(tmp_path)
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "time_used_seconds": 7,
        "_accounted_at": -100_000.0})
    elapsed_clock[0] = 1000.0
    restored = ConversationThreadRuntime(repository.store_instance_id(), conversation_id)
    restored.goal_wall_clock.restore(repository.get_conversation_summary(conversation_id).goal)
    turn = GoalTurnAccounting(repository, conversation_id, wall_clock=restored.goal_wall_clock)
    elapsed_clock[0] = 1002.8
    monkeypatch.setattr(time, "time", lambda: -1_000_000.0)
    assert turn.account()["time_used_seconds"] == 9
    elapsed_clock[0] = 1003.2
    monkeypatch.setattr(time, "time", lambda: 1_000_000.0)
    assert turn.account()["time_used_seconds"] == 10
    assert "_accounted_at" not in new_goal("Another actual epoch")
    assert thread.goal_wall_clock is not restored.goal_wall_clock


def test_failed_persistence_keeps_elapsed_and_token_usage_for_the_retry(tmp_path, elapsed_clock, monkeypatch):
    repository, conversation_id, thread = saved_thread(tmp_path)
    turn = GoalTurnAccounting(repository, conversation_id, wall_clock=thread.goal_wall_clock)
    usage = UsageInfo()
    turn.register_usage("actual-turn", usage)
    usage.output_tokens = 4
    elapsed_clock[0] = 103.75
    mutate = repository.mutate_goal
    monkeypatch.setattr(repository, "mutate_goal", Mock(side_effect=OSError("Actual goal storage failure")))
    with pytest.raises(OSError, match="Actual goal storage failure"):
        turn.account()
    saved = repository.get_conversation_summary(conversation_id).goal
    assert saved["time_used_seconds"] == saved["tokens_used"] == 0
    monkeypatch.setattr(repository, "mutate_goal", mutate)
    elapsed_clock[0] = 104.25
    retried = turn.account()
    assert retried["time_used_seconds"] == retried["tokens_used"] == 4
    elapsed_clock[0] = 104.9
    assert turn.account()["time_used_seconds"] == 4
    elapsed_clock[0] = 105.1
    assert turn.account()["time_used_seconds"] == 5


def test_old_turn_cannot_charge_or_stop_a_replacement_epoch(tmp_path, elapsed_clock):
    repository, conversation_id, thread = saved_thread(tmp_path)
    first = GoalTurnAccounting(repository, conversation_id, wall_clock=thread.goal_wall_clock)
    first.finish(status="completed")
    elapsed_clock[0] = 101.5
    replacement = new_goal("The replacement actual epoch")
    repository.update_goal(conversation_id, replacement)
    second = GoalTurnAccounting(repository, conversation_id, wall_clock=thread.goal_wall_clock)
    assert first.account() is None
    assert thread.goal_wall_clock.goal_id == second.goal_id == replacement["id"]
    elapsed_clock[0] = 102.7
    goal = second.account()
    assert goal["id"] == replacement["id"] and goal["time_used_seconds"] == 1


def test_budget_limited_clock_keeps_the_running_tail_and_stops_at_cutoff(tmp_path, elapsed_clock):
    repository, conversation_id, thread = saved_thread(tmp_path)
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "token_budget": 4})
    turn = GoalTurnAccounting(repository, conversation_id, wall_clock=thread.goal_wall_clock)
    usage = UsageInfo()
    turn.register_usage("actual-inflight-turn", usage)
    elapsed_clock[0] = 100.65
    usage.output_tokens = 4
    assert turn.account()["status"] == "budget_limited"
    elapsed_clock[0] = 102.05
    usage.output_tokens = 6
    tail = turn.account()
    assert tail["time_used_seconds"] == 2 and tail["tokens_used"] == 6
    turn.finish(status="partial", reason="goal_budget_exhausted")
    elapsed_clock[0] = 110.0
    assert thread.goal_wall_clock.account_idle(repository, conversation_id) is None
    admitted = GoalTurnAccounting(repository, conversation_id, wall_clock=thread.goal_wall_clock)
    elapsed_clock[0] = 111.9
    assert admitted.account()["time_used_seconds"] == 3


@pytest.mark.asyncio
async def test_inline_turn_releases_its_caller_but_retains_real_background_cleanup(tmp_path, monkeypatch):
    session, conversation, adapter = session_for(tmp_path, monkeypatch)
    run = RunContext()
    release = asyncio.Event()
    original_stream = adapter.stream_chat
    background_tasks = []
    caller = asyncio.current_task()

    async def stream(*args, **kwargs):
        assert caller in run.environment_thread_runtime.pending_tasks()
        task = asyncio.create_task(release.wait(), name="actual-turn-background-cleanup")
        background_tasks.append(task)
        run.retain_lifecycle_task(task, label="actual-background-cleanup")
        async for event in original_stream(*args, **kwargs):
            yield event

    monkeypatch.setattr(adapter, "stream_chat", stream)
    try:
        await session._run_agent("The actual inline turn", conversation_id=conversation.id, run_context=run,
            metadata={"user_message_id": "inline-owner-user", "assistant_message_id": "inline-owner-answer"})
        assert adapter.requests
        thread = run.environment_thread_runtime
        assert caller not in thread.pending_tasks()
        assert background_tasks[0] in thread.pending_tasks()
        closing = asyncio.create_task(thread.close_environments())
        await asyncio.sleep(0)
        assert not closing.done()
        release.set()
        await closing
        assert background_tasks[0].done() and not thread.pending_tasks()
    finally:
        release.set()
        await session.session_lifecycle.shutdown(reason="inline-turn-owner")
    assert session.execution_contexts.thread_runtimes() == ()


@pytest.mark.asyncio
async def test_idle_goal_commands_flush_then_freeze_and_resume_the_same_epoch(tmp_path, elapsed_clock, monkeypatch):
    session, conversation, _ = goal_session(tmp_path, monkeypatch)
    schedule = Mock()
    monkeypatch.setattr(session, "schedule_next_queued_user_message", schedule)
    try:
        created = await dispatch_goal(session, conversation.id, {"text": "The actual idle goal"})
        goal_id = created["data"]["goal"]["id"]
        assert session.run_manager.context_for(conversation.id) is None
        elapsed_clock[0] = 102.65
        paused = await dispatch_goal(session, conversation.id, {"action": "pause"})
        assert paused["data"]["goal"]["time_used_seconds"] == 2
        elapsed_clock[0] = 200.0
        resumed = await dispatch_goal(session, conversation.id, {"action": "resume"})
        assert resumed["data"]["goal"]["id"] == goal_id
        assert resumed["data"]["goal"]["time_used_seconds"] == 2
        elapsed_clock[0] = 200.75
        await dispatch_goal(session, conversation.id, {"text": "The revised same epoch"})
        elapsed_clock[0] = 201.2
        shown = await dispatch_goal(session, conversation.id, {"action": "show"})
        assert shown["data"]["goal"]["time_used_seconds"] == 3
        elapsed_clock[0] = 202.35
        completed = await dispatch_goal(session, conversation.id, {"status": "complete"})
        assert completed["data"]["goal"]["time_used_seconds"] == 4
        elapsed_clock[0] = 400.0
        shown = await dispatch_goal(session, conversation.id, {"action": "show"})
        assert shown["data"]["goal"]["time_used_seconds"] == 4
        cleared = await dispatch_goal(session, conversation.id, {"action": "clear"})
        assert cleared["data"]["goal"] == {}
        created = await dispatch_goal(session, conversation.id, {"text": "A new actual goal"})
        assert created["data"]["goal"]["id"] != goal_id
        assert created["data"]["goal"]["time_used_seconds"] == 0
        assert session.run_manager.context_for(conversation.id) is None and schedule.called
    finally:
        await session.session_lifecycle.shutdown(reason="goal_clock_chain")
    assert session.execution_contexts.thread_runtimes() == ()


@pytest.mark.asyncio
async def test_actual_manager_sessions_share_loaded_clock_and_resume_without_downtime(windows, elapsed_clock):
    manager, owner, follower, conversation, _, _, _ = windows
    owner.config = replace(owner.config, feature_flags=FeatureFlags({"goals": True}))
    owner.conversation_repo.update_goal(conversation.id, {**new_goal("The loaded shared goal"), "time_used_seconds": 7})
    assert owner.execution_contexts is follower.execution_contexts is manager.execution_contexts
    context = manager.execution_contexts.load(conversation.id, owner, has_subscribers=True,
        is_active=False, now=asyncio.get_running_loop().time())
    first_clock = context.thread_runtime.goal_wall_clock
    elapsed_clock[0] = 101.8
    assert first_clock.account_idle(follower.conversation_repo, conversation.id).goal["time_used_seconds"] == 8
    assert await manager.unload_conversation_execution(conversation.id, reason="goal_clock_reload")
    assert not first_clock.goal_id
    elapsed_clock[0] = 500.0
    resumed = manager.execution_contexts.load(conversation.id, owner, has_subscribers=True,
        is_active=False, now=asyncio.get_running_loop().time())
    assert resumed.thread_runtime.goal_wall_clock is not first_clock
    elapsed_clock[0] = 501.2
    assert resumed.thread_runtime.goal_wall_clock.account_idle(owner.conversation_repo, conversation.id).goal["time_used_seconds"] == 9
