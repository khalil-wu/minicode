from __future__ import annotations

import asyncio
from pathlib import Path

from backend.agent.codex_prompts import codex_collaboration_mode
from backend.agent.context import ContextBuilder
from backend.agent.loop_session import populate_prompt_context
from backend.agent.state import AgentState
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.plan_tool import UpdatePlanTool


def test_agent_mode_plan_uses_codex_conversational_instructions_without_changing_permissions(tmp_path: Path) -> None:
    permission = PermissionContext(mode="bypass", workspace_root=tmp_path)
    state = AgentState(user_message="Plan a feature")
    populate_prompt_context(state=state, metadata={"agent_mode": "plan"}, workspace_root=tmp_path, permission_context=permission)
    builder = ContextBuilder()
    asyncio.run(builder.start_turn(state.user_message, state))
    messages = asyncio.run(builder.build(state))
    [mode] = [message for message in messages if message.content_kind == "collaboration_mode.instructions"]
    assert mode.role == "developer"
    instruction = mode.content
    assert instruction == codex_collaboration_mode("plan")
    assert "# Plan Mode (Conversational)" in instruction
    assert "<proposed_plan>" in instruction
    assert "Tests, builds, or checks" in instruction
    assert "must not perform **mutating** actions" in instruction
    assert "request_user_input" in instruction
    assert "ask_user" not in instruction
    assert "exit_plan_mode" not in instruction and "Plan file" not in instruction
    assert permission.mode == "bypass"
    assert state.prompt_context["environment"]["permission"]["file_system_type"] == "unrestricted"
    assert "# Plan Mode (Conversational)" not in messages[-1].content


def test_build_mode_explicitly_ends_conversational_plan_and_leaves_permission_plan_separate(tmp_path: Path) -> None:
    state = AgentState(user_message="Implement")
    builder = ContextBuilder()
    populate_prompt_context(state=state, metadata={"agent_mode": "build"}, workspace_root=tmp_path, permission_context=PermissionContext(mode="auto"))
    default = builder._build_collaboration_mode_block(state)
    assert "# Collaboration Mode: Default" in default
    assert "previous instructions for other modes" in default
    assert "request_user_input" in default
    populate_prompt_context(state=state, metadata={"agent_mode": "build"}, workspace_root=tmp_path,
                          permission_context=PermissionContext(mode="plan", filesystem_constraints={"plan_files":[str(tmp_path / "plan.md")]}))
    legacy = builder._build_collaboration_mode_block(state)
    assert "# Collaboration Mode: Default" in legacy
    assert "exit_plan_mode" not in legacy
    assert state.prompt_context["collaboration_mode"] == "default"
    assert state.prompt_context["environment"]["permission"]["mode"] == "plan"
    assert state.prompt_context["plan_file_path"] == str(tmp_path / "plan.md")


def test_update_plan_returns_a_real_error_in_conversational_plan_without_mutating_turn_checklist() -> None:
    emitted = []
    async def emit(name, data):
        emitted.append((name, data))
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), metadata={"agent_mode":"plan"}, emit_event=emit)
    result = asyncio.run(UpdatePlanTool().execute({"plan":[{"step":"Implement", "status":"in_progress"}]}, context))
    assert result.is_error
    assert "TODO/checklist" in result.content
    assert emitted == []
    context.metadata["agent_mode"] = "build"
    result = asyncio.run(UpdatePlanTool().execute({"plan":[{"step":"Implement", "status":"in_progress"}]}, context))
    assert not result.is_error
    assert emitted[0][0] == "turn.plan.updated"


def test_permission_plan_serializes_owner_path_writability_and_clears_on_exit(tmp_path: Path) -> None:
    plan_a = (tmp_path / "plans" / "owner-a.md").resolve()
    permission_plan = PermissionContext(
        mode="plan",
        workspace_root=tmp_path,
        filesystem_constraints={"plan_files": [str(plan_a)]},
    )
    state = AgentState(user_message="Create a plan")
    populate_prompt_context(state=state, metadata={"agent_mode": "build"}, workspace_root=tmp_path, permission_context=permission_plan)
    builder = ContextBuilder()
    asyncio.run(builder.start_turn(state.user_message, state))
    first_messages = asyncio.run(builder.build(state))
    first_user_text = next(m.content for m in reversed(first_messages) if m.role == "user")
    assert "<plan_mode>" not in first_user_text
    assert "exit_plan_mode" not in first_user_text
    assert state.prompt_context["plan_file_path"] == str(plan_a)
    assert state.prompt_context["plan_file_exists"] is False
    assert state.prompt_context["plan_file_writable"] is True
    assert any("# Collaboration Mode: Default" in str(m.content) for m in first_messages if m.role == "developer")

    # The permission owner keeps the actual grant without advertising phantom tools.
    blocked_permission = PermissionContext(
        mode="plan",
        workspace_root=tmp_path,
        filesystem_constraints={"plan_files": [str(plan_a)], "denylist": [str(plan_a)]},
    )
    populate_prompt_context(state=state, metadata={"agent_mode": "build"}, workspace_root=tmp_path, permission_context=blocked_permission)
    blocked_messages = asyncio.run(builder.build(state))
    blocked_text = next(m.content for m in reversed(blocked_messages) if m.role == "user")
    assert state.prompt_context["plan_file_writable"] is False
    assert "exit_plan_mode" not in blocked_text

    # Leaving permission plan clears the old owner path and does not leak it to build or conversational plan.
    populate_prompt_context(state=state, metadata={"agent_mode": "build"}, workspace_root=tmp_path, permission_context=PermissionContext(mode="confirm", workspace_root=tmp_path))
    exited_messages = asyncio.run(builder.build(state))
    exited_text = next(m.content for m in reversed(exited_messages) if m.role == "user")
    assert "<plan_mode>" not in exited_text
    assert str(plan_a) not in exited_text
    assert all(key not in state.prompt_context for key in ("plan_file_path", "plan_file_exists", "plan_file_writable"))

    conv_state = AgentState(user_message="Conversational plan only")
    populate_prompt_context(state=conv_state, metadata={"agent_mode": "plan"}, workspace_root=tmp_path, permission_context=PermissionContext(mode="confirm", workspace_root=tmp_path))
    conv_builder = ContextBuilder()
    asyncio.run(conv_builder.start_turn(conv_state.user_message, conv_state))
    conv_messages = asyncio.run(conv_builder.build(conv_state))
    assert not any("<plan_mode>" in str(m.content) for m in conv_messages)
