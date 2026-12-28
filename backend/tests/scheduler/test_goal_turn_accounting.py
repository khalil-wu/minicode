"""Goal audits use real handler outcomes and the current goal's usage epoch."""
from __future__ import annotations

import asyncio

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.message import AgentEvent
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.tool_execution import run_tool, store_result
from backend.conversations.repository import ConversationRepository
from backend.extensions import ExtensionLoader
from backend.llm.base import ToolCallEvent, UsageInfo
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services.conversation_goal_service import normalize_goal_request, prepare_goal_action
from backend.services.goal_runtime import GoalTurnAccounting, GoalWallClockAccounting, new_goal
from backend.tools.base import BaseTool, ToolCallBlocked, ToolCallCompleted, ToolCallFailed, ToolResult, ToolSchema
from backend.tools.code_execution import ToolExecTool
from backend.tools.registry import ToolRegistry


class _OutcomeTool(BaseTool):
    description = "Read the fixture's actual outcome."
    read_only = True

    def __init__(self, name="probe", *, raises=False):
        self.name = name
        self.raises = raises
        self.executions = 0

    def get_schema(self):
        return ToolSchema(self.name, self.description, {"type": "object", "properties": {}, "additionalProperties": False})

    async def execute(self, args, context=None):
        self.executions += 1
        if self.raises:
            raise RuntimeError("Actual fixture handler error")
        return ToolResult("Actual fixture result")


@pytest.fixture
def ledger(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.services.goal_runtime.monotonic", lambda: 100.0)
    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation()
    repository.update_goal(conversation.id, new_goal("Finish with actual progress", token_budget=1000))
    return repository, conversation.id, GoalWallClockAccounting()


def _turn(repository, conversation_id, wall_clock, *, automatic=False):
    accounting = GoalTurnAccounting(repository, conversation_id, wall_clock=wall_clock, automatic=automatic)
    context = ToolExecutionContext(permission=PermissionContext(), conversation_id=conversation_id,
        run_context=RunContext(conversation_repository=repository, goal_accounting=accounting))
    return accounting, context


async def _exec_parser_error(registry, context):
    # The real default exec handler parses this pragma before invoking JS.
    # A parser Err is distinct from a script's normal failed-cell result.
    context.run_context.code_execution = object()
    result = await registry.execute("tool_exec", {"code": "// @exec: {"}, context=context)
    assert result.tool_call_outcome == ToolCallFailed(handler_executed=True)
    assert result.is_error
    return result


@pytest.mark.asyncio
async def test_exec_handler_failures_count_once_per_turn_and_text_does_not_reset_them(ledger):
    repository, conversation_id, wall_clock = ledger
    registry = ToolRegistry()
    registry.register(ToolExecTool())
    for expected in (1, 2, 3):
        accounting, context = _turn(repository, conversation_id, wall_clock)
        await _exec_parser_error(registry, context)
        await _exec_parser_error(registry, context)
        goal = accounting.finish(status="completed")
        assert goal["_execution_failures"] == expected
        assert goal["status"] == ("blocked" if expected == 3 else "active")
        assert accounting.finish(status="completed") is None
        if expected < 3:
            text_turn, _context = _turn(repository, conversation_id, wall_clock)
            text_turn.record_item(AgentEvent.agent_message_completed("Actual explanatory text").data["item"])
            assert text_turn.finish(status="completed")["_execution_failures"] == expected


@pytest.mark.parametrize("case", ["validation", "missing", "identity_block", "returned_error", "other_handler", "same_name_handler", "cancelled"])
@pytest.mark.asyncio
async def test_non_exec_unavailability_outcomes_preserve_audit_without_counting_failures(ledger, case):
    repository, conversation_id, wall_clock = ledger
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "_execution_failures": 2, "_empty_turns": 2})
    registry = ToolRegistry()
    registry.register(_OutcomeTool("tool_exec", raises=True) if case == "same_name_handler" else ToolExecTool())
    registry.register(_OutcomeTool("other", raises=True))
    for _ in range(3):
        accounting, context = _turn(repository, conversation_id, wall_clock, automatic=True)
        if case == "cancelled":
            context.cancel_event = asyncio.Event()
            context.cancel_event.set()
            with pytest.raises(asyncio.CancelledError):
                await registry.execute("tool_exec", {"code": "text(1)"}, context=context)
        else:
            name = {"missing": "missing", "other_handler": "other"}.get(case, "tool_exec")
            args = {} if case in {"missing", "other_handler", "same_name_handler"} else {"code": "" if case == "validation" else "text(1)"}
            result = await registry.execute(name, args, context=context,
                expected_policy_identity="different-policy" if case == "identity_block" else "")
            expected = ToolCallCompleted(False) if case == "returned_error" else ToolCallBlocked() if case == "identity_block" else ToolCallFailed(case in {"other_handler", "same_name_handler"})
            assert result.tool_call_outcome == expected
        assert accounting.has_activity
        assert not accounting.failed_execution
        assert not accounting.successful_tool
        accounting.record_item(AgentEvent.agent_message_completed("").data["item"])
        goal = accounting.finish(status="cancelled" if case == "cancelled" else "completed", reason="interrupted" if case == "cancelled" else "")
        assert goal["status"] == "active"
        assert goal["_execution_failures"] == 2
        assert goal["_empty_turns"] == 0


@pytest.mark.asyncio
async def test_success_resets_immediately_and_post_tool_use_cannot_undo_it(ledger):
    repository, conversation_id, wall_clock = ledger
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "_execution_failures": 2})
    accounting, context = _turn(repository, conversation_id, wall_clock)
    observed = []
    def factory(api):
        def after(event, _context):
            observed.append(repository.get_conversation_summary(conversation_id).goal["_execution_failures"])
            return {"content": "Actual post-tool rejection", "is_error": True}
        api.on("tool_result", after)
    context.run_context.lifecycle_runtime = (await ExtensionLoader(cwd=".").load_factory(factory)).runner
    registry = ToolRegistry()
    registry.register(_OutcomeTool())
    registry.register(ToolExecTool())
    result = await run_tool(ToolCallEvent("probe-call", "probe", {}), registry, context)
    assert observed == [0]
    assert result.is_error
    assert result.tool_call_outcome == ToolCallCompleted(True)
    await _exec_parser_error(registry, context)
    assert accounting.failed_execution and accounting.successful_tool
    assert accounting.finish(status="completed")["_execution_failures"] == 0


@pytest.mark.asyncio
async def test_pre_tool_use_block_has_a_real_output_activity_without_running_handler(ledger):
    repository, conversation_id, wall_clock = ledger
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "_execution_failures": 2, "_empty_turns": 2})
    accounting, context = _turn(repository, conversation_id, wall_clock, automatic=True)
    def factory(api):
        api.on("tool_call", lambda _event, _context: {"block": True, "reason": "Actual pre-tool policy block"})
    context.run_context.lifecycle_runtime = (await ExtensionLoader(cwd=".").load_factory(factory)).runner
    registry = ToolRegistry()
    tool = _OutcomeTool()
    registry.register(tool)
    call = ToolCallEvent("pre-block", "probe", {})
    result = await run_tool(call, registry, context)
    assert result.is_error and tool.executions == 0
    assert result.tool_call_outcome is None
    builder = ContextBuilder()
    builder.append_user("Explicit goal")
    builder.append_assistant_tool_calls([call])
    output = store_result(call, result, builder, AgentState(user_message="Explicit goal"), tool_ctx=context, tool_registry=registry)
    assert output.type == "tool_result"
    accounting.record_item(AgentEvent.agent_message_completed("").data["item"])
    goal = accounting.finish(status="completed")
    assert goal["status"] == "active" and goal["_empty_turns"] == 0 and goal["_execution_failures"] == 2


@pytest.mark.asyncio
async def test_cancelling_a_started_exec_drains_the_handler_without_an_execution_failure(ledger):
    repository, conversation_id, wall_clock = ledger
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "_execution_failures": 2})
    accounting, context = _turn(repository, conversation_id, wall_clock, automatic=True)
    started, stopped, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    class Runtime:
        async def execute(self, _code, _context, *, yield_time_ms, max_output_tokens=10000, tool_name="tool_exec"):
            started.set()
            try:
                await release.wait()
            finally:
                stopped.set()
    context.run_context.code_execution = Runtime()
    context.cancel_event = asyncio.Event()
    context.tool_call_id = "actual-running-exec"
    registry = ToolRegistry()
    registry.register(ToolExecTool())
    pending = asyncio.create_task(registry.execute("tool_exec", {"code": "text(1)"}, context=context))
    await asyncio.wait_for(started.wait(), 5)
    context.cancel_event.set()
    with pytest.raises(asyncio.CancelledError):
        await pending
    assert stopped.is_set() and context.cleanup_receipts[context.tool_call_id]["completed"]
    assert accounting.has_activity and not accounting.failed_execution
    goal = accounting.finish(status="cancelled", reason="interrupted")
    assert goal["status"] == "active" and goal["_execution_failures"] == 2


@pytest.mark.asyncio
async def test_real_javascript_script_failure_is_a_normal_failed_output(tmp_path):
    from backend.tests.code_execution.test_code_execution import ScriptModel, run_model

    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation()
    repository.update_goal(conversation.id, {**new_goal("Run the explicit script"), "_execution_failures": 2})
    accounting = GoalTurnAccounting(repository, conversation.id, wall_clock=GoalWallClockAccounting())
    model = ScriptModel('throw new Error("actual-script-failure");')
    _state, _builder, _journal, events, _owner = await run_model(tmp_path, model, goal_accounting=accounting)
    report = model.reports[-1]
    assert report["status"] == "failed" and "actual-script-failure" in report["error"]
    output = next(event for event in events if event.type == "tool_result" and event.data["id"] == model.parent_id)
    assert output.data["is_error"]
    assert accounting.has_activity and not accounting.failed_execution and not accounting.successful_tool
    assert accounting.finish(status="completed")["_execution_failures"] == 2


@pytest.mark.asyncio
async def test_descendant_usage_is_charged_but_its_tool_outcomes_do_not_modify_root_audits(ledger):
    repository, conversation_id, wall_clock = ledger
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "_execution_failures": 2, "_empty_turns": 2})
    accounting, context = _turn(repository, conversation_id, wall_clock)
    context.run_context.is_subagent = True
    registry = ToolRegistry()
    registry.register(ToolExecTool())
    registry.register(_OutcomeTool())
    await _exec_parser_error(registry, context)
    assert (await registry.execute("probe", {}, context=context)).tool_call_outcome == ToolCallCompleted(True)
    assert not accounting.has_activity and not accounting.failed_execution and not accounting.successful_tool
    root, child = UsageInfo(), UsageInfo()
    accounting.register_usage("root", root)
    accounting.register_usage("child", child)
    root.output_tokens, child.output_tokens = 5, 7
    goal = accounting.account()
    assert goal["tokens_used"] == 12 and goal["_execution_failures"] == 2 and goal["_empty_turns"] == 2


@pytest.mark.parametrize("item, active", [
    ({"type": "agent_message", "text": "Actual text", "phase": "commentary"}, True),
    ({"type": "agent_message", "text": "", "questions": [{"question": "Actual question"}]}, True),
    ({"type": "reasoning", "summary_text": ["Actual reasoning summary"]}, True),
    ({"type": "reasoning", "summary_text": ["   "], "content": ["opaque provider reasoning"]}, False),
    ({"type": "file_change", "status": "failed"}, True),
])
def test_empty_audit_uses_actual_items_and_nonempty_reasoning_summaries(ledger, item, active):
    repository, conversation_id, wall_clock = ledger
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "_empty_turns": 2})
    accounting, _context = _turn(repository, conversation_id, wall_clock, automatic=True)
    accounting.record_item(item)
    accounting.record_item(AgentEvent.agent_message_completed("").data["item"])
    goal = accounting.finish(status="completed")
    assert goal["status"] == ("active" if active else "blocked")
    assert goal["_empty_turns"] == (0 if active else 3)


def test_a_turn_without_a_completed_final_item_does_not_fabricate_an_empty_response(ledger):
    repository, conversation_id, wall_clock = ledger
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "_empty_turns": 2})
    accounting, _context = _turn(repository, conversation_id, wall_clock, automatic=True)
    goal = accounting.finish(status="completed")
    assert goal["status"] == "active" and goal["_empty_turns"] == 0


def test_admitted_budget_limited_turn_accounts_usage_without_charging_the_idle_interval(ledger, monkeypatch):
    repository, conversation_id, wall_clock = ledger
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "status": "budget_limited",
        "token_budget": 10, "tokens_used": 15, "time_used_seconds": 7,
        "_continuation_pending": False})
    accounting, _context = _turn(repository, conversation_id, wall_clock)
    root, child = UsageInfo(), UsageInfo()
    accounting.register_usage("root", root)
    accounting.register_usage("child", child)
    revision = repository.get_conversation_summary(conversation_id).revision
    assert accounting.account()["time_used_seconds"] == 7
    assert repository.get_conversation_summary(conversation_id).revision == revision
    root.output_tokens, child.output_tokens = 3, 2
    monkeypatch.setattr("backend.services.goal_runtime.monotonic", lambda: 103.9)
    goal = accounting.account()
    assert goal["status"] == "budget_limited" and goal["tokens_used"] == 20
    assert goal["time_used_seconds"] == 10 and not goal["_continuation_pending"]
    finished = accounting.finish(status="partial", reason="goal_budget_exhausted")
    assert finished["tokens_used"] == 20 and finished["time_used_seconds"] == 10
    assert not accounting.goal_id


def test_budget_limited_turn_charges_tail_root_and_child_usage_without_revision_churn(ledger):
    repository, conversation_id, wall_clock = ledger
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "token_budget": 10})
    accounting, _context = _turn(repository, conversation_id, wall_clock)
    root, child = UsageInfo(), UsageInfo()
    accounting.register_usage("root", root)
    accounting.register_usage("child", child)
    root.input_tokens, root.cache_read_input_tokens, root.output_tokens = 100, 95, 2
    child.output_tokens = 3
    assert accounting.account()["status"] == "budget_limited"
    revision = repository.get_conversation_summary(conversation_id).revision
    assert accounting.account()["tokens_used"] == 10
    assert repository.get_conversation_summary(conversation_id).revision == revision
    root.output_tokens += 4
    child.output_tokens += 6
    assert accounting.account()["tokens_used"] == 20
    assert accounting.goal_id
    goal = accounting.finish(status="partial", reason="goal_budget_exhausted")
    assert goal["status"] == "budget_limited" and goal["tokens_used"] == 20
    assert not accounting.goal_id
    root.output_tokens += 50
    child.output_tokens += 50
    assert accounting.account() is None
    assert repository.get_conversation_summary(conversation_id).goal["tokens_used"] == 20


def _external(repository, conversation_id, accounting, data):
    request = normalize_goal_request(data)
    accounting.prepare_external_update()
    previous = repository.get_conversation_summary(conversation_id).goal
    action = prepare_goal_action(request, conversation_id=conversation_id, current_goal=previous,
        source="frontend.ui", execution_failure_goal_id=accounting.execution_failure_goal_id)
    record = repository.update_goal(conversation_id, action.next_goal)
    accounting.apply_external_update(record.goal, previous)
    return record.goal


@pytest.mark.asyncio
async def test_same_epoch_edits_preserve_usage_and_execution_audit_but_pause_resume_resets_them(ledger):
    repository, conversation_id, wall_clock = ledger
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "_execution_failures": 2})
    accounting, context = _turn(repository, conversation_id, wall_clock, automatic=True)
    registry = ToolRegistry()
    registry.register(ToolExecTool())
    usage = UsageInfo(input_tokens=100)
    accounting.register_usage("root", usage)
    await _exec_parser_error(registry, context)
    usage.output_tokens = 5
    edited = _external(repository, conversation_id, accounting, {"text": "Revised actual objective", "status": "active"})
    assert edited["tokens_used"] == 5 and edited["_execution_failures"] == 2
    assert accounting.failed_execution and not accounting.automatic
    assert len(accounting.take_steering()) == 1
    usage.output_tokens = 9
    assert accounting.account()["tokens_used"] == 9
    paused = _external(repository, conversation_id, accounting, {"action": "pause"})
    assert paused["_execution_failures"] == 0 and not accounting.goal_id and not accounting.failed_execution
    usage.output_tokens = 40
    assert accounting.account() is None
    resumed = _external(repository, conversation_id, accounting, {"action": "resume"})
    assert resumed["_execution_failures"] == 0 and accounting.goal_id == resumed["id"]
    usage.output_tokens = 43
    assert accounting.account()["tokens_used"] == 12


def test_external_budget_cutoff_clears_owner_only_when_progress_was_actually_flushed(ledger):
    repository, conversation_id, wall_clock = ledger
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "token_budget": 10, "_execution_failures": 2})
    accounting, _context = _turn(repository, conversation_id, wall_clock)
    usage = UsageInfo()
    accounting.register_usage("root", usage)
    usage.output_tokens = 10
    exhausted = accounting.prepare_external_update()
    assert exhausted["status"] == "budget_limited" and exhausted["tokens_used"] == 10
    assert not accounting.goal_id and accounting.execution_failure_goal_id == exhausted["id"]

    repository.update_goal(conversation_id, {**exhausted, "status": "active", "token_budget": 20})
    accounting, _context = _turn(repository, conversation_id, wall_clock)
    accounting.register_usage("root", usage)
    exhausted_again = _external(repository, conversation_id, accounting, {"token_budget": 10})
    assert exhausted_again["status"] == "budget_limited" and accounting.goal_id == exhausted_again["id"]
    assert exhausted_again["_execution_failures"] == 2
    assert accounting.prepare_external_update()["status"] == "budget_limited" and accounting.goal_id
    usage.output_tokens += 3
    assert accounting.account()["tokens_used"] == 13


@pytest.mark.parametrize("flush_before_raise", [False, True])
def test_raising_an_inflight_budget_preserves_its_execution_epoch(ledger, flush_before_raise):
    repository, conversation_id, wall_clock = ledger
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "token_budget": 10, "_execution_failures": 2})
    accounting, _context = _turn(repository, conversation_id, wall_clock)
    usage = UsageInfo()
    accounting.register_usage("root", usage)
    usage.output_tokens = 10
    if flush_before_raise:
        accounting.prepare_external_update()
        assert not accounting.goal_id
    else:
        accounting.account()
        assert accounting.goal_id
    previous_audit = accounting.execution_failure_goal_id
    raised = _external(repository, conversation_id, accounting, {"token_budget": 20, "status": "active"})
    assert raised["status"] == "active" and raised["_execution_failures"] == 2
    assert accounting.execution_failure_goal_id == previous_audit == raised["id"]
    usage.output_tokens += 4
    assert accounting.account()["tokens_used"] == 14


@pytest.mark.parametrize("reason,status", [("usage_limit", "usage_limited"), ("api_error", "budget_limited")])
def test_budget_stop_keeps_native_usage_limit_precedence(ledger, reason, status):
    repository, conversation_id, wall_clock = ledger
    repository.mutate_goal(conversation_id, lambda goal: {**goal, "token_budget": 10})
    accounting, _context = _turn(repository, conversation_id, wall_clock)
    usage = UsageInfo()
    accounting.register_usage("root", usage)
    usage.output_tokens = 10
    accounting.account()
    usage.output_tokens += 3
    goal = accounting.finish(status="failed", reason=reason)
    assert goal["status"] == status and goal["tokens_used"] == 13
    assert not goal["_continuation_pending"] and not accounting.goal_id


def test_replaced_epoch_resets_baseline_and_never_steers_from_the_previous_objective(ledger):
    repository, conversation_id, wall_clock = ledger
    accounting, _context = _turn(repository, conversation_id, wall_clock)
    usage = UsageInfo()
    accounting.register_usage("root", usage)
    usage.output_tokens = 10
    previous = accounting.account()
    replacement = new_goal("A different actual epoch")
    repository.update_goal(conversation_id, replacement)
    accounting.apply_external_update(replacement, previous)
    assert accounting.goal_id == replacement["id"] and accounting.take_steering() == []
    usage.output_tokens = 14
    assert accounting.account()["tokens_used"] == 4
    other = {**new_goal("An already limited different epoch"), "status": "budget_limited"}
    repository.update_goal(conversation_id, other)
    accounting.apply_external_update(other, replacement)
    assert not accounting.goal_id
    usage.output_tokens = 30
    assert accounting.account() is None
    assert repository.get_conversation_summary(conversation_id).goal["tokens_used"] == 0
