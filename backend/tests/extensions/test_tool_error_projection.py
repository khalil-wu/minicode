from __future__ import annotations

from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.tool_execution import run_tool_with_timeout, store_result_events
from backend.extensions.types import ToolResultPatch
from backend.llm.base import ToolCallEvent
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tests.support.tool_fixtures import DelayedWriteTool
from backend.tools.base import ToolResult
from backend.tools.registry import ToolRegistry


@pytest.mark.asyncio
@pytest.mark.parametrize("old_error,new_error", [(False, True), (True, False)])
async def test_extension_error_patch_normalizes_model_state_and_public_status(tmp_path, old_error, new_error):
    class Tool(DelayedWriteTool):
        async def execute(self, args, context=None):
            return ToolResult("original", is_error=old_error, status="failed" if old_error else "success",
                error_kind="fixture_failure" if old_error else None,
                projection="error" if old_error else None)
    async def after(*args, **kwargs):
        return ToolResultPatch(is_error=new_error)
    registry = ToolRegistry()
    tool = Tool(tmp_path / "unused")
    registry.register(tool)
    owner = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=tmp_path,
        run_context=RunContext(lifecycle_runtime=SimpleNamespace(after_tool_call=after)))
    call = ToolCallEvent("patched", tool.name, {})
    result = await run_tool_with_timeout(call, registry, owner)
    builder, state = ContextBuilder(), AgentState(user_message="Patch tool result")
    events = store_result_events(call, result, builder, state, tool_ctx=owner, tool_registry=registry)
    status = "failed" if new_error else "success"
    assert result.is_error == new_error and result.status == status
    assert events[-1].data["status"] == status and events[-1].data["is_error"] == new_error
    assert state.tool_calls[-1].status == status and state.tool_calls[-1].result_payload["is_error"] == new_error
    if not new_error:
        assert not events[-1].data.get("error_info") and not state.tool_calls[-1].error_kind
