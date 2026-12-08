from __future__ import annotations

import asyncio
import json
from dataclasses import replace

import pytest

from backend.agent.final_tool_request import canonical_tool_request_digest
from backend.agent.state import AgentState
from backend.config import PermissionSettings
from backend.mcp.client import MCPToolDef
from backend.mcp.registry import MCPToolProxy
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.terminal.manager import BackgroundCommand, BackgroundCommandManager
from backend.tools.mcp_tools import GetMcpPromptTool
from backend.tools.monitor_tool import MonitorTool
from backend.tools.registry import ToolRegistry
from backend.tools.tool_search import ToolSearchTool
from backend.tools.toolsets import ToolsetPolicy


def test_monitor_real_owner_and_utf8_cursor_chain(tmp_path):
    async def run():
        path = tmp_path / "command.output"
        text = "开头\nlast\n"
        path.write_text(text, encoding="utf-8")
        manager = BackgroundCommandManager(session_id="tool-audit")
        command = BackgroundCommand(command_id="bg_audit", command="record-only", conversation_id="owner",
            output_path=str(path), output_bytes=len(text.encode("utf-8")), status="completed", exit_code=0)
        manager._commands[command.command_id] = command
        context = ToolExecutionContext(permission=PermissionContext(), conversation_id="owner", background_manager=manager)
        registry = ToolRegistry()
        registry.register(MonitorTool())
        first = await registry.execute("monitor", {"command_id": command.command_id, "cursor": 0, "max_chars": 3}, context=context)
        cursor = first.runtime_metadata["next_cursor"]
        assert cursor == len("开头\n".encode("utf-8"))
        second = await registry.execute("monitor", {"command_id": command.command_id, "cursor": cursor}, context=context)
        assert "last" in second.content and "开头" not in second.content
        for action in ("status", "cancel", "write_stdin"):
            result = await registry.execute("monitor", {"action": action, "command_id": command.command_id, "chars": "x"}, context=replace(context, conversation_id="other"))
            assert result.is_error
        assert command.status == "completed"
    asyncio.run(run())


def test_monitor_wait_cancellation_keeps_command_running():
    async def run():
        manager = BackgroundCommandManager(session_id="tool-audit")
        command = BackgroundCommand(command_id="bg_audit", command="record-only", conversation_id="owner")
        manager._commands[command.command_id] = command
        cancel_event = asyncio.Event()
        context = ToolExecutionContext(permission=PermissionContext(), conversation_id="owner", background_manager=manager, cancel_event=cancel_event)
        task = asyncio.create_task(MonitorTool().execute({"command_id": command.command_id, "yield_time_ms": 100}, context))
        await asyncio.sleep(0)
        cancel_event.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert command.status == "running"
    asyncio.run(run())


@pytest.mark.parametrize("args", [{"action": "write_stdin", "command_id": "bg_audit"}, {"action": "cancel"}, {"action": "status", "cursor": -1}, {"action": "unknown"}])
def test_monitor_schema_and_semantics_reject_before_execution(args):
    registry = ToolRegistry()
    registry.register(MonitorTool())
    result = asyncio.run(registry.execute("monitor", args))
    assert result.error_kind == "validation_error"


def test_tool_search_registry_and_permission_changes_refresh_activation(tmp_path):
    async def run():
        registry = ToolRegistry()
        tool = MCPToolProxy(
            "catalog", MCPToolDef("inspect_counter", "Inspect a counter", annotations={"readOnlyHint": True}), None,
        )
        registry.register(tool)
        search = ToolSearchTool(registry)
        registry.register(search)
        state = AgentState(user_message="audit")
        checker = PermissionChecker(PermissionSettings())
        context = ToolExecutionContext(permission=PermissionContext(), tool_registry=registry, permission_checker=checker, workspace_root=tmp_path,
            metadata={"_agent_state": state, "_toolset_policy": ToolsetPolicy(supports_search_tool=True)})
        result = await search.execute({"query": "inspect_counter"}, context)
        assert [tool["name"] for namespace in result.tool_search_output for tool in namespace["tools"]] == [tool.model_tool_name]
        assert state.loaded_deferred_tools == {tool.name}
        context.permission = replace(context.permission, tool_deny_rules=[tool.name])
        result = await search.execute({"query": "inspect_counter"}, context)
        assert result.tool_search_output == []
        context.permission = replace(context.permission, tool_deny_rules=[])
        registry.unregister(tool.name)
        result = await search.execute({"query": "inspect_counter"}, context)
        assert result.tool_search_output == []
    asyncio.run(run())


@pytest.mark.parametrize("value", [{"include": True}, 2, False, ["x"]])
def test_prompt_protocol_rejects_non_string_arguments_before_adapter(value):
    class Manager:
        def get_client(self, name):
            pytest.fail("invalid prompt input reached MCP adapter")
    registry = ToolRegistry()
    registry.register(GetMcpPromptTool(Manager()))
    result = asyncio.run(registry.execute("get_mcp_prompt", {"server": "docs", "name": "review", "arguments": {"options": value}}))
    assert result.error_kind == "validation_error"


@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_non_finite_sleep_input_is_rejected_at_existing_request_boundary(value):
    with pytest.raises(ValueError):
        canonical_tool_request_digest("sleep", {"seconds": value})
