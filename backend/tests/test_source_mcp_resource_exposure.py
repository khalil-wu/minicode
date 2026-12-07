from __future__ import annotations

from dataclasses import replace

import pytest

from backend.agent.tool_execution import toolset_policy_guard_reason
from backend.agent.tool_schema_derivation import effective_toolset_policy
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings
from backend.llm.base import ToolCallEvent
from backend.mcp.manager import MCPServerConfig, MCPServerManager, MCPServerState
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services.tool_registry_factory import build_tool_registry
from backend.tools.tool_search import DeferredToolCatalog
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY


RESOURCE_TOOLS = {"list_mcp_resources", "read_mcp_resource", "list_mcp_resource_templates"}


@pytest.mark.parametrize("server_state", ["absent", "empty", "disabled", "enabled"])
@pytest.mark.parametrize("mode", ["direct", "code_mode", "code_mode_only"])
def test_source_resource_gate_covers_receiving_schema_discovery_and_execution(tmp_path, server_state, mode):
    manager = None
    if server_state != "absent":
        manager = MCPServerManager(config_path=tmp_path / "mcp.json", workspace_root=tmp_path,
            runtime_configs=())
        if server_state != "empty":
            declared = MCPServerConfig(name="docs", command="unused", enabled=server_state == "enabled")
            manager._servers[declared.name] = MCPServerState(config=declared)
    config = AppConfig(llm=LLMSettings(api_key=""))
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"),
        workspace_root=tmp_path, config=config, mcp_manager=manager)
    assert RESOURCE_TOOLS <= set(registry.list_tools())
    policy = effective_toolset_policy(base_policy=None, tool_registry=registry, disabled_tools=set(),
        requires_explicit_workspace=False, workspace_root=tmp_path, permission_mode="bypass",
        tool_mode=mode, config_snapshot=config)
    available = server_state == "enabled" or mode == "code_mode_only"
    for nested in (False, True):
        receiving = replace(policy, nested_surface=nested)
        context = ToolExecutionContext(permission=PermissionContext(mode="bypass"),
            metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: receiving})
        schemas = {item["function"]["name"] for item in registry.get_schemas(toolset_policy=receiving)}
        for name in RESOURCE_TOOLS:
            view = registry.get_schema_view(name, toolset_policy=receiving)
            assert view.schema_available is available
            assert view.code_mode_available is (available and mode != "direct")
            assert (name in schemas) is (available and (mode == "code_mode" or mode == "direct" and not nested
                or mode == "code_mode_only" and nested))
            call = ToolCallEvent(id="resource-gate", name=name, arguments={})
            assert bool(toolset_policy_guard_reason(call, registry, context)) is (not available)
        if not available:
            names = {entry.name for entry in DeferredToolCatalog(registry, toolset_policy=receiving).search(
                "MCP resources server read templates", 100, nested=nested)}
            assert not RESOURCE_TOOLS & names
