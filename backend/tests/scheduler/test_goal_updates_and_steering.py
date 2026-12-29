import asyncio
import json

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.config import AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.llm.base import UsageInfo
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services.conversation_goal_service import (
    GoalRequestError,
    normalize_goal_request,
    prepare_goal_action,
)
from backend.services.goal_runtime import GoalTurnAccounting, GoalWallClockAccounting, new_goal
from backend.tools.goal_tools import GoalTool


def test_goal_refusal_preserves_full_current_goal_and_boundary_accepts():
    current = {"id": "goal-real", "text": "existing target", "status": "paused"}
    with pytest.raises(GoalRequestError, match="4000-character"):
        normalize_goal_request({"text": "中" * 4001})
    assert current == {"id": "goal-real", "text": "existing target", "status": "paused"}
    accepted = prepare_goal_action(normalize_goal_request({"text": "中" * 4000}),
        conversation_id="audit", current_goal=current, source="frontend.ui")
    assert accepted.should_update
    assert accepted.next_goal["text"] == "中" * 4000
    assert accepted.next_goal["id"] == current["id"] and accepted.next_goal["status"] == "paused"


def test_goal_tools_preserve_non_cached_root_and_child_usage_when_completed_after_budget_stop(tmp_path):
    async def run():
        repository = ConversationRepository(tmp_path / "conversations")
        conversation = repository.create_conversation()
        config = AppConfig(llm=LLMSettings(api_key="offline"))
        accounting = GoalTurnAccounting(repository, conversation.id, wall_clock=GoalWallClockAccounting())
        owner = RunContext(conversation_repository=repository, goal_accounting=accounting)
        context = ToolExecutionContext(permission=PermissionContext(), conversation_id=conversation.id, run_context=owner)
        create = GoalTool("create_goal", config)
        accepted = await create.execute({"objective": "Finish the actual change", "token_budget": 80}, context)
        assert json.loads(accepted.content)["goal"]["status"] == "active"
        assert not repository.get_conversation(conversation.id).context_snapshot.get("guardian_evidence")
        rejected = await create.execute({"objective": "Smaller replacement"}, context)
        assert rejected.is_error
        root, child = UsageInfo(), UsageInfo()
        accounting.register_usage("root", root)
        accounting.register_usage("child", child)
        root.input_tokens, root.cache_read_input_tokens, root.output_tokens = 100, 80, 20
        child.input_tokens, child.output_tokens = 30, 20
        goal = accounting.account()
        assert goal["tokens_used"] == 90
        assert goal["status"] == "budget_limited"
        assert accounting.account()["tokens_used"] == 90
        reply = await GoalTool("update_goal", config).execute({"status": "complete"}, context)
        assert json.loads(reply.content)["goal"]["status"] == "complete"
        assert isinstance(json.loads(reply.content)["completion_budget_report"], str)
        assert "Goal achieved." in json.loads(reply.content)["completion_budget_report"]
        assert not accounting.goal_id
        assert json.loads(reply.content)["remaining_tokens"] == 0
        restored = ConversationRepository(tmp_path / "conversations").get_conversation(conversation.id)
        assert restored.goal["text"] == "Finish the actual change"
        assert restored.goal["tokens_used"] == 90
    asyncio.run(run())


def test_goal_empty_audit_requires_three_actual_empty_final_items(tmp_path):
    from backend.agent.message import AgentEvent

    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation()
    repository.update_goal(conversation.id, new_goal("Goal with a real blocker"))
    for turn in range(3):
        accounting = GoalTurnAccounting(repository, conversation.id, wall_clock=GoalWallClockAccounting(), automatic=True)
        accounting.record_item(AgentEvent.agent_message_completed("").data["item"])
        goal = accounting.finish(status="completed")
        assert goal["status"] == ("blocked" if turn == 2 else "active")
        assert goal["_execution_failures"] == 0


def test_goal_continuation_is_developer_steering_and_not_human_input():
    async def run():
        context = ContextBuilder()
        message = await context.start_turn("Continue the user-provided goal", AgentState(user_message="Continue the goal"), input_role="developer")
        assert message.role == "developer"
        assert message.is_user_input is False
        assert message.accepted_input == {}
    asyncio.run(run())


def test_goal_external_edit_steers_current_context_and_pause_stops_goal_work_without_cancelling_turn(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation()
    original = new_goal("Original objective", token_budget=100)
    repository.update_goal(conversation.id, original)
    accounting = GoalTurnAccounting(repository, conversation.id, wall_clock=GoalWallClockAccounting())
    usage = UsageInfo(input_tokens=20)
    accounting.register_usage("root", usage)
    usage.output_tokens = 5
    current = accounting.account()
    updated = prepare_goal_action(normalize_goal_request({"text": "Use <module A> & keep drafts", "status": "active"}), conversation_id=conversation.id, current_goal=current, source="frontend.ui")
    record = repository.update_goal(conversation.id, updated.next_goal)
    accounting.apply_external_update(record.goal, current)
    context = ContextBuilder()
    for prompt in accounting.take_steering():
        context.append_developer_context(prompt)
    assert accounting.take_steering() == []
    snapshot = context.export_snapshot()
    message = snapshot["history"][-1]
    assert message["role"] == "developer"
    assert "Use &lt;module A&gt; &amp; keep drafts" in message["content"]
    assert not message.get("is_user_input", False)
    assert not message.get("accepted_input")
    usage.output_tokens = 9
    assert accounting.account()["tokens_used"] == 9
    current = repository.get_conversation(conversation.id).goal
    paused = prepare_goal_action(normalize_goal_request({"action": "pause"}), conversation_id=conversation.id, current_goal=current, source="frontend.ui")
    repository.update_goal(conversation.id, paused.next_goal)
    accounting.apply_external_update(paused.next_goal, current)
    usage.output_tokens = 40
    assert accounting.account() is None
    assert not repository.get_conversation(conversation.id).goal["_continuation_pending"]
    resumed = prepare_goal_action(normalize_goal_request({"action": "resume"}), conversation_id=conversation.id, current_goal=paused.next_goal, source="frontend.ui")
    repository.update_goal(conversation.id, resumed.next_goal)
    accounting.apply_external_update(resumed.next_goal, paused.next_goal)
    usage.output_tokens = 43
    assert accounting.account()["tokens_used"] == 12


def test_external_goal_pause_preserves_exhausted_budget():
    goal = {**new_goal("Finish only with evidence", token_budget=10), "tokens_used": 10, "status": "budget_limited"}
    action = prepare_goal_action(normalize_goal_request({"action": "pause"}), conversation_id="chat", current_goal=goal, source="frontend.ui")
    assert action.next_goal["status"] == "budget_limited"
    assert action.next_goal["_continuation_pending"] is False


def test_external_goal_provenance_is_durable_without_splitting_running_tool_results(tmp_path):
    from backend.agent.guardian.retained import GuardianEvidenceOwner
    from backend.llm.base import ToolCallEvent
    from backend.llm.responses_input import admitted_response_items
    from backend.tools.base import ToolResult

    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation()
    context = ContextBuilder()
    context.append_assistant_tool_calls([ToolCallEvent(id="read-1", name="read_file", arguments={"path": "feature.py"})])
    before = context.export_snapshot()
    saved, message = repository.append_user_goal_update(conversation.id,
        objective="Update feature.py and preserve drafts", context_builder=context)
    assert saved.goal == {} and saved.transcript == []
    assert context.history_length == len(before["history"])
    assert saved.context_snapshot["history"] == before["history"]
    retained = GuardianEvidenceOwner.from_checkpoint(saved.context_snapshot["guardian_evidence"])
    assert retained.retained.user_messages[-1].value.complete
    assert "Update feature.py and preserve drafts" in retained.retained.user_messages[-1].value.text
    assert context.guardian_evidence.retained.user_messages[-1].value == retained.retained.user_messages[-1].value
    context.append_tool_result("read-1", "read_file", ToolResult(content="actual file content"))
    context.append_recorded_user_goal_update(message)
    assert [item["role"] for item in context.export_snapshot()["history"]] == ["assistant", "tool", "user"]
    assert message.is_user_input is False and message.accepted_input["kind"] == "user.goal"
    projected = admitted_response_items(message, {"role": "user", "content": message.content})
    assert projected[0]["internal_chat_message_metadata_passthrough"]["content_item_kinds"] == ["user.goal"]
    assert projected[0]["id"] == message.accepted_input["model_item_id"]
    assert context.latest_admitted_turn_id() is None
    count = context.history_length
    context.append_recorded_user_goal_update(message)
    assert context.history_length == count


def test_goal_objective_evidence_limit_omits_the_whole_objective_and_survives_reload(tmp_path):
    from backend.llm.responses_input import admitted_response_items

    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation()
    objective = "Preserve all restrictions: " + "中" * 300
    saved, message = repository.append_user_goal_update(conversation.id, objective=objective)
    assert objective not in message.content
    assert message.accepted_input["kind"] == "user.goal.omitted"
    projected = admitted_response_items(message, {"role": "user", "content": message.content})
    assert projected[0]["internal_chat_message_metadata_passthrough"]["content_item_kinds"] == ["user.goal.omitted"]
    restored = ContextBuilder()
    restored.load_snapshot(saved.context_snapshot)
    assert restored.export_snapshot()["history"][-1]["accepted_input"]["kind"] == "user.goal.omitted"
    assert not restored.guardian_evidence.retained.user_messages[-1].value.complete
    assert restored.guardian_evidence.root_projection()[1] is False


def test_failed_goal_instruction_persistence_leaves_live_authorization_unchanged(tmp_path, monkeypatch):
    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation()
    context = ContextBuilder()
    before = context.export_snapshot()
    def fail(_record):
        raise OSError("Actual storage write failure")
    monkeypatch.setattr(repository, "_commit_record", fail)
    with pytest.raises(OSError, match="Actual storage write failure"):
        repository.append_user_goal_update(conversation.id, objective="Authorize actual goal work", context_builder=context)
    assert context.export_snapshot() == before
