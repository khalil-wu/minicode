from __future__ import annotations

from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from backend.agent.run_context import RunContext
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools import agent_tools, subagent_support
from backend.tools.base import ToolResult
from backend.tools.subagent_context import AgentExecutionProfile


def test_write_scopes_canonicalize_and_rebase_without_widening(tmp_path):
    root = tmp_path / "repo"
    child = root / "src"
    child.mkdir(parents=True)
    narrow = subagent_support._narrowed_subagent_scope_metadata
    with pytest.raises(ValueError, match="intersect"):
        narrow({"write_scope": ["src"]}, {"write_scope": ["src/../outside.py"]}, workspace_root=root)
    result = narrow({"write_scope": ["src"], "read_only": True}, {"read_only": False}, workspace_root=root, child_workspace_root=child)
    assert result == {"read_only": True, "write_scope": ["."]}
    isolated = narrow({"write_scope": ["src"]}, {"write_scope": ["src/a.py"]}, workspace_root=root, child_workspace_root=tmp_path / "isolated", isolated=True)
    assert isolated["write_scope"] == ["src/a.py"]
    external = tmp_path / "shared"
    inherited = narrow({"write_scope": [str(external)]}, {}, workspace_root=root, child_workspace_root=child)
    assert (child / inherited["write_scope"][0]).resolve() == external


def test_parallel_scope_overlap_uses_cwd_and_root_paths(tmp_path):
    scopes = subagent_support._exclusive_parallel_task_scopes
    assert scopes([{"description": "root", "write_scope": ["."]}, {"description": "src", "write_scope": ["src"]}], tmp_path) == []
    assert scopes([{"description": "one", "write_scope": ["src/a.py"]}, {"description": "two", "cwd": str(tmp_path / "src"), "write_scope": ["a.py"]}], tmp_path) == []
    assert scopes([{"description": "one", "isolation": "worktree", "write_scope": ["."]}, {"description": "two", "write_scope": ["."]}], tmp_path) == ["one", "two"]


class CaptureTaskTool(agent_tools.TaskTool):
    async def _run_parallel_subtasks(self, tasks, context, *, nickname_candidates):
        return ToolResult(content="dispatched", status="dispatched")

    async def _start_background_subtasks(self, *, tasks, context):
        return ToolResult(content="dispatched", status="dispatched")


@pytest.mark.asyncio
async def test_parallel_tasks_obey_workspace_and_parent_profile_admission(tmp_path, monkeypatch):
    root = tmp_path / "workspace"
    root.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    tool = CaptureTaskTool(llm_provider=object(), tool_registry_provider=object(), artifact_store=object(), permission_checker_provider=object())
    context = ToolExecutionContext(permission=PermissionContext(mode="auto"), workspace_root=root, run_context=RunContext())
    monkeypatch.setattr(agent_tools, "_resolve_subagent_llm", AsyncMock(return_value=None))
    tasks = [{"description": "outside", "prompt": "Read", "agent_type": "explore", "cwd": str(outside)}, {"description": "inside", "prompt": "Read", "agent_type": "explore"}]
    assert (await tool.execute(tasks[0], context)).is_error
    assert (await tool.execute({"parallel_tasks": tasks}, context)).is_error
    context = replace(context, metadata={"_agent_execution_profile": AgentExecutionProfile(role="teammate", delivery="persistent", delegation="foreground")})
    tasks[0].pop("cwd")
    result = await tool.execute({"parallel_tasks": tasks, "run_in_background": True}, context)
    assert result.is_error
    assert result.status != "dispatched"
