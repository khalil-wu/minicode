from __future__ import annotations

from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from backend.agents import loader
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.agent_control_plane import AgentControlPlane
from backend.tools.subagent_context import AgentExecutionProfile, _child_denied_tools


def test_agent_editor_preserves_policy_frontmatter(tmp_path, monkeypatch):
    source = tmp_path / "agent.md"
    original = loader.AgentDefinition(name="fixture", description="fixture", prompt="Inspect", source="project", source_path=source, base_dir=tmp_path, permission_mode="plan", background=True, has_output_schema=True)
    source.write_text(loader._render_agent_markdown(original), encoding="utf-8")
    monkeypatch.setattr(loader, "discover_agent_definitions", lambda *_: [original])
    from backend.workspace.trust import trust_created_task_directory

    trust_created_task_directory(tmp_path)
    loader.save_custom_agent("fixture", description="updated", prompt="New prompt", workspace_root=tmp_path, source="project", source_path=source)
    loaded = loader._parse_agent_file(source)
    assert (loaded.permission_mode, loaded.background, loaded.has_output_schema) == ("plan", True, True)
    assert loaded.prompt == "New prompt"


@pytest.mark.asyncio
async def test_agent_control_interrupt_forwards_reason_and_lifecycle_tools_follow_profile(tmp_path):
    target = SimpleNamespace(subagent_id="child", record={"status": "running"})
    cancel = Mock(return_value="cancelled")
    fake_runtime = SimpleNamespace(cancel_subagent_task=cancel, state_root=tmp_path)
    control = AgentControlPlane(
        ToolExecutionContext(permission=PermissionContext(), metadata={"run_id": "root"}),
        runtime=fake_runtime,
    )
    outcome = control.interrupt(target, reason="User changed scope")
    assert outcome.interrupt_status == "cancelled"
    assert outcome.previous_status == "running"
    cancel.assert_called_once_with("child", reason="User changed scope")
    profile = AgentExecutionProfile(agent_lifecycle=True)
    denied = _child_denied_tools(execution_profile=profile)
    assert not {"task_status", "task_stop"} & denied
    assert {"task_status", "task_stop"} <= _child_denied_tools(execution_profile=replace(profile, agent_lifecycle=False))
