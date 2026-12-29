from __future__ import annotations

from types import SimpleNamespace

import pytest

from backend.agent.loop_session import collect_mcp_instructions, mcp_registry_version
from backend.agent.tool_schema_derivation import derive_turn_tool_schema_state
from backend.mcp.client import MCPToolDef
from backend.mcp.registry import MCPToolProxy
from backend.tools.code_execution import ExecTool, WaitTool
from backend.tools.registry import ToolRegistry
from backend.tools.tool_search import ToolSearchTool
from backend.tools.toolsets import ToolsetPolicy


class _BrokenMCPManager:
    def get_server_instructions(self) -> dict[str, str]:
        raise RuntimeError("instruction read failed")

    @property
    def registry_version(self) -> int:
        raise RuntimeError("registry read failed")


def test_mcp_instruction_failures_are_not_replaced_with_empty_context() -> None:
    with pytest.raises(RuntimeError, match="instruction read failed"):
        collect_mcp_instructions(_BrokenMCPManager())


def test_mcp_registry_failures_are_not_replaced_with_generation_zero() -> None:
    with pytest.raises(RuntimeError, match="registry read failed"):
        mcp_registry_version(_BrokenMCPManager())


def test_code_mode_guidance_uses_reachable_mcp_server_instructions():
    registry = ToolRegistry()
    for tool in (ExecTool(), WaitTool(), ToolSearchTool(registry),
        MCPToolProxy("allowed", MCPToolDef("read", "Read", annotations={"readOnlyHint": True}), SimpleNamespace(instructions="ACTUAL_SERVER_INSTRUCTIONS")),
        MCPToolProxy("denied", MCPToolDef("write", "Write"), SimpleNamespace(instructions="HIDDEN_SERVER_INSTRUCTIONS"))):
        registry.register(tool)
    policy = ToolsetPolicy(code_mode_only=True).with_disabled_tools({"mcp__denied__write"})
    schemas = registry.get_schemas(toolset_policy=policy)
    derived = derive_turn_tool_schema_state(base_tool_schemas=schemas, mcp_instructions={
        "allowed": "ACTUAL_SERVER_INSTRUCTIONS", "denied": "HIDDEN_SERVER_INSTRUCTIONS"},
        tool_registry=registry, toolset_policy=policy)
    assert not any(schema["function"]["name"].startswith("mcp__") for schema in schemas)
    from backend.tools.tool_search import DeferredToolCatalog, _loadable_tools
    entries = DeferredToolCatalog(registry, toolset_policy=policy).entries()
    loaded = _loadable_tools(registry, entries, policy=policy, checker=None, permission=None)
    assert "ACTUAL_SERVER_INSTRUCTIONS" in str(loaded)
    assert "HIDDEN_SERVER_INSTRUCTIONS" not in str(loaded)
    # Source defers MCP descriptions to ALL_TOOLS/search in Code Mode.
    assert "ACTUAL_SERVER_INSTRUCTIONS" not in str(schemas)
    assert derived.tool_schemas == schemas
