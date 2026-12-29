from __future__ import annotations

import asyncio
from dataclasses import replace

import pytest

from backend.artifact.store import ArtifactStore
from backend.config import PermissionSettings
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.tests.code_execution.test_code_execution import FixtureTool, ScriptModel, run_model
from backend.tools.agent_tools import TaskTool
from backend.tools.base import ToolResult
from backend.tools.code_execution import ToolExecTool, ToolWaitTool
from backend.tools.contracts import ToolSpec
from backend.tools.registry import ToolRegistry
from backend.tools.subagent_context import build_agent_execution_profile, subagent_toolset_policy
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, SESSION_TOOLSET_POLICY_METADATA_KEY


def test_nested_delegation_inherits_session_ceiling_not_code_cell_routing(tmp_path):
    class InspectParent(FixtureTool):
        async def execute(self, args, context=None):
            self.session_policy = context.metadata[SESSION_TOOLSET_POLICY_METADATA_KEY]
            self.cell_policy = context.metadata[ACTIVE_TOOLSET_POLICY_METADATA_KEY]
            return ToolResult("captured")

    async def scenario():
        tool = InspectParent("inspect_parent")
        model = ScriptModel('text((await tools.inspect_parent({})).content);')
        state, _, _, _, _ = await run_model(tmp_path, model, [tool], code_mode_only=True)
        assert state.terminal_status == "completed", model.reports
        assert tool.session_policy.is_available(ToolSpec(name="tool_exec"))
        assert not tool.cell_policy.is_available(ToolSpec(name="tool_exec"))
        assert tool.session_policy.availability_filters == ()
    asyncio.run(scenario())


def test_readonly_delegations_and_parent_reads_share_reader_admission(tmp_path):
    class ParallelDelegate(TaskTool):
        async def execute(self, args, context=None):
            self.entered += 1
            if self.entered == 2:
                self.ready.set()
            await self.ready.wait()
            return ToolResult(args["description"])

    async def scenario():
        task = ParallelDelegate(artifact_store=ArtifactStore(storage_dir=tmp_path / "delegate-artifacts"))
        task.entered, task.ready = 0, asyncio.Event()
        model = ScriptModel('const results = await Promise.all([tools.task({description:"left",prompt:"read",agent_type:"explore"}), tools.task({description:"right",prompt:"read",read_only:true}), tools.read_file({})]); text(results.map(result => result.content));')
        state, _, _, _, _ = await run_model(tmp_path, model, [task, FixtureTool("read_file", count=0)], code_mode_only=True)
        assert state.terminal_status == "completed", model.reports
        assert task.entered == 2
        assert "left" in model.reports[-1]["output"][0]
        task._artifact_store.shutdown()
    asyncio.run(scenario())


@pytest.mark.parametrize("profile", [build_agent_execution_profile(background=True), build_agent_execution_profile(team_mode=True)])
def test_background_and_teammate_code_mode_keep_leaf_permissions(profile, tmp_path):
    registry = ToolRegistry()
    for tool in (ToolExecTool(), ToolWaitTool(), FixtureTool("read_file", count=1), FixtureTool("write_file", effect=True)):
        registry.register(tool)
    policy = replace(subagent_toolset_policy(execution_profile=profile), code_mode_only=True)
    checker = PermissionChecker(PermissionSettings(), tmp_path)
    permission = PermissionContext(mode="plan")
    schemas = registry.get_schemas(toolset_policy=policy, permission_checker=checker, permission_context=permission)
    assert {"tool_exec", "tool_wait"} <= {item["function"]["name"] for item in schemas}
    directory = next(item["function"]["description"] for item in schemas if item["function"]["name"] == "tool_exec")
    assert "read_file(" in directory
    assert "write_file(" not in directory
