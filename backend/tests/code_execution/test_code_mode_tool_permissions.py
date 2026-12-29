from __future__ import annotations

import asyncio
import json
from dataclasses import replace

import pytest

from backend.agent.code_execution import CodeExecutionRuntime
from backend.agent.code_execution_store import CodeExecutionStore
from backend.agent.context import ContextBuilder
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.tool_execution_gate import ToolExecutionGate
from backend.agent.turn_kernel import TurnKernel
from backend.config import PermissionSettings
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tests.support.tool_fixtures import MarkerTool
from backend.tools.code_execution import ToolExecTool
from backend.tools.registry import ToolRegistry
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy


@pytest.mark.asyncio
@pytest.mark.parametrize("chunked", [False, True])
async def test_code_cell_refreshes_permission_after_wait_and_between_chunks(tmp_path, chunked):
    live = {"permission": PermissionContext(mode="bypass", workspace_root=tmp_path)}
    writes = 0

    def after_write():
        nonlocal writes
        writes += 1
        if writes == 10:
            live["permission"] = PermissionContext(mode="plan", workspace_root=tmp_path)

    registry = ToolRegistry()
    registry.register(MarkerTool(after_write))
    checker = PermissionChecker(PermissionSettings(), workspace_root=tmp_path)
    state = AgentState("audit", workspace_root=tmp_path, conversation_id="audit")
    owner = RunContext(code_store=CodeExecutionStore(), tool_execution_gate=ToolExecutionGate(limit=0, initial_completed=0))

    async def publish(event):
        pass

    owner.publish_nested_event = publish
    owner.permission_context_provider = lambda: live["permission"]
    context = ToolExecutionContext(
        permission=live["permission"], run_context=owner, workspace_root=tmp_path,
        permission_checker=checker, tool_registry=registry, conversation_id="audit",
        tool_call_id="execute-audit", metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: ToolsetPolicy.default()},
    )

    def commit(permission):
        context.permission = permission
        return permission, None

    context.permission_context_committer = commit
    kernel = object.__new__(TurnKernel)
    kernel._tool_context = context
    kernel.run_context = owner
    runtime = CodeExecutionRuntime(context=ContextBuilder(), state=state, tool_context=context,
        permission_checker=checker, skill_manager=None, turn_kernel=kernel)
    owner.code_execution = runtime
    code = (
        'await Promise.all(Array.from({length: 11}, (_, i) => tools.marker_write({file_path: "marker-" + i}))); text("done");'
        if chunked else
        'await new Promise(resolve => setTimeout(resolve, 30)); text(await tools.marker_write({file_path: "marker"}));'
    )
    try:
        result = await runtime.execute(code, context, yield_time_ms=0)
        cell_id = json.loads(result.content)["cell_id"]
        if not chunked:
            live["permission"] = PermissionContext(mode="plan", workspace_root=tmp_path)
        await asyncio.wait_for(asyncio.shield(runtime.cells[cell_id].task), timeout=5)
        report = json.loads((await runtime.wait(cell_id, yield_time_ms=0)).content)
        assert report["status"] == "completed", report
        assert writes == (10 if chunked else 0)
        assert state.tool_calls[-1].status == "blocked"
        assert not (tmp_path / ("marker-10" if chunked else "marker")).exists()
    finally:
        await runtime.aclose()


def test_code_mode_directory_uses_callable_javascript_access_for_mcp_names():
    tool = MarkerTool()
    tool.name = "mcp__server-with-dash__read-content"
    registry = ToolRegistry()
    registry.register(tool)
    registry.register(ToolExecTool())
    schemas = registry.get_schemas(toolset_policy=replace(
        ToolsetPolicy.default(), include_deferred_directly=True, code_mode_only=True,
    ))
    description = next(item["function"]["description"] for item in schemas if item["function"]["name"] == "tool_exec")
    assert "tools.mcp__server_with_dash__read_content(" in description
    assert "tools.mcp__server-with-dash__read-content(" not in description
