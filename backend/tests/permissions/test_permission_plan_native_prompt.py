from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.codex_prompts import codex_collaboration_mode
from backend.agent.loop_session import populate_prompt_context
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings
from backend.permissions.context import PermissionContext
from backend.services.tool_registry_factory import build_tool_registry


PHANTOM_TOOLS = {"read_file", "edit_file", "write_file", "enter_plan_mode", "exit_plan_mode"}


@pytest.mark.parametrize("collaboration_mode", ["default", "plan"])
@pytest.mark.parametrize("plan_file_state", ["missing", "existing", "denied"])
def test_permission_plan_file_never_advertises_unregistered_tools(
    tmp_path: Path, collaboration_mode: str, plan_file_state: str
) -> None:
    plan_path = tmp_path / "plan.md"
    if plan_file_state == "existing":
        plan_path.write_text("Existing plan\n")
    constraints = {"plan_files": [str(plan_path)]}
    if plan_file_state == "denied":
        constraints["denylist"] = [str(tmp_path)]
    permission = PermissionContext(mode="plan", source="unit", filesystem_constraints=constraints)
    state = AgentState(user_message="Inspect the source")
    populate_prompt_context(
        state=state,
        metadata={"collaboration_mode": collaboration_mode},
        workspace_root=tmp_path,
        permission_context=permission,
    )
    assert state.prompt_context["plan_file_path"] == str(plan_path)
    assert state.prompt_context["plan_file_exists"] is (plan_file_state == "existing")
    assert state.prompt_context["plan_file_writable"] is (plan_file_state != "denied")

    config = AppConfig(llm=LLMSettings(api_key=""))
    registry = build_tool_registry(
        ArtifactStore(storage_dir=tmp_path / "artifacts"),
        workspace_root=tmp_path,
        config=config,
        mcp_manager=None,
    )
    assert not (PHANTOM_TOOLS & set(registry.list_tools()))
    context = ContextBuilder()

    async def render():
        await context.start_turn(state.user_message, state)
        return await context.build(state)

    messages = asyncio.run(render())
    developer = [message.content for message in messages if message.role == "developer"]
    assert developer[0].startswith("## Environment\n")
    assert developer[1:] == [codex_collaboration_mode(collaboration_mode)]
    user = next(message.content for message in messages if message.role == "user")
    assert 'permission_profile type="plan" source="unit"' in user
    assert 'file_system type="read_only" workspace_scope="project"' in user
    assert user.endswith(state.user_message)
    assert "<plan_mode>" not in user
    assert "Permission Plan Mode" not in user
    assert all(f"`{name}`" not in "\n\n".join(message.content for message in messages) for name in PHANTOM_TOOLS)
    assert plan_path.exists() is (plan_file_state == "existing")
    if plan_path.exists():
        assert plan_path.read_text() == "Existing plan\n"
