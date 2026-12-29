from __future__ import annotations

from types import SimpleNamespace

from backend.agent.tool_schema_derivation import derive_turn_tool_schema_state
from backend.config import AgentSettings, AppConfig, LLMSettings
from backend.mcp.client import MCPToolDef
from backend.mcp.registry import MCPToolProxy
from backend.permissions.context import PermissionContext
from backend.tests.code_execution.test_code_execution import FixtureTool
from backend.tools.base import ToolSchema
from backend.tools.code_execution import ToolExecTool
from backend.tools.contracts import ToolSpec
from backend.tools.registry import ToolRegistry
from backend.tools.tool_search import ToolSearchTool
from backend.tools.toolsets import ToolsetPolicy
from backend.ws.handler import WebSocketSession


def test_unchanged_tool_contract_reuses_derivation_and_changes_invalidate(monkeypatch):
    from copy import deepcopy
    from unittest.mock import Mock
    import backend.agent.tool_schema_derivation as module
    from backend.permissions.context import PermissionContext
    from backend.tools.toolsets import ToolsetPolicy

    registry = ToolRegistry()
    registry.register(ToolSearchTool(registry))
    registry.register(MCPToolProxy("demo", MCPToolDef("old", "old"), None))
    build = Mock(wraps=registry.get_schema_view)
    monkeypatch.setattr(registry, "get_schema_view", build)
    schemas = registry.get_schemas()
    build.reset_mock()
    first = derive_turn_tool_schema_state(base_tool_schemas=schemas, mcp_instructions={}, tool_registry=registry)
    same = derive_turn_tool_schema_state(base_tool_schemas=deepcopy(schemas), mcp_instructions={}, tool_registry=registry, previous=first)
    assert same is first
    assert build.call_count == 0
    fork = registry.fork()
    same_after_fork = derive_turn_tool_schema_state(
        base_tool_schemas=fork.get_schemas(), mcp_instructions={}, tool_registry=fork, previous=first,
    )
    assert same_after_fork is first
    assert build.call_count == 0
    mcp_changed = derive_turn_tool_schema_state(
        base_tool_schemas=fork.get_schemas(), mcp_instructions={}, tool_registry=fork,
        mcp_registry_version=1, previous=first,
    )
    assert mcp_changed is not first
    changed = deepcopy(schemas)
    changed[0]["function"]["description"] += " updated contract"
    updated = derive_turn_tool_schema_state(base_tool_schemas=changed, mcp_instructions={}, tool_registry=registry, previous=first)
    assert updated is not first
    assert "updated contract" in updated.tool_schemas[0]["function"]["description"]
    mode = derive_turn_tool_schema_state(base_tool_schemas=schemas, mcp_instructions={}, tool_registry=registry,
                                         permission_context=PermissionContext(mode="plan"), previous=first)
    assert mode is not first
    policy = derive_turn_tool_schema_state(base_tool_schemas=schemas, mcp_instructions={}, tool_registry=registry,
                                           toolset_policy=ToolsetPolicy(include_deferred_directly=True), previous=first)
    assert policy is not first


def test_instructions_and_deferred_catalog_are_rederived():
    schema = {"type": "function", "function": {"name": "mcp__demo__act", "description": "act", "parameters": {"type": "object"}}}
    first = derive_turn_tool_schema_state(base_tool_schemas=[schema], mcp_instructions={"demo": "old instructions"})
    second = derive_turn_tool_schema_state(base_tool_schemas=[schema], mcp_instructions={"demo": "new instructions"}, previous=first)
    assert second is not first
    assert second.derivation_key != first.derivation_key
    registry = ToolRegistry()
    registry.register(ToolSearchTool(registry))
    old = MCPToolProxy("demo", MCPToolDef("old", "old"), None)
    registry.register(old)
    first = derive_turn_tool_schema_state(base_tool_schemas=registry.get_schemas(), mcp_instructions={}, tool_registry=registry)
    registry.unregister(old.name)
    new = MCPToolProxy("demo", MCPToolDef("new", "new"), None)
    registry.register(new)
    second = derive_turn_tool_schema_state(base_tool_schemas=registry.get_schemas(), mcp_instructions={}, tool_registry=registry, previous=first)
    assert new.name in second.tool_names
    assert old.name not in second.tool_names
    assert all("available-deferred-tools" not in str(item) for item in second.tool_schemas)


def test_capability_snapshot_materializes_direct_schema_once():
    class Counted(FixtureTool):
        schema_reads = 0

        def get_spec(self):
            return ToolSpec(name=self.name)

        def get_schema(self):
            self.schema_reads += 1
            return ToolSchema(self.name, "Rows", {"type": "object", "properties": {}})

    registry = ToolRegistry()
    tool = Counted()
    registry.register(tool)
    snapshot = registry.build_snapshot()
    assert snapshot["summary"]["direct_tools"] == 1
    assert tool.schema_reads == 1
    registry.build_snapshot()
    assert tool.schema_reads == 1


def test_runtime_projection_uses_admitted_policy_and_hides_unbound_workspace_tools():
    session = WebSocketSession.__new__(WebSocketSession)
    session.conversation_runtime = SimpleNamespace(active_conversation_id=None)
    session.active_conversation_id = None
    session.run_manager = SimpleNamespace(context_for=lambda _: None)
    session._extension_runtime_states = {}
    session.config = AppConfig(llm=LLMSettings(api_key="fixture"), agent=AgentSettings(code_mode_only=True))
    session.selected_model = session.config.llm.model
    session.provider = session.config.llm.provider
    session.permission_context = PermissionContext(mode="confirm")
    session.session_lifecycle = SimpleNamespace(current_workspace_root=lambda: None)
    session.llm = SimpleNamespace(configured_tool_mode=lambda: "")
    registry = ToolRegistry()
    registry.register(ToolExecTool())
    registry.register(FixtureTool("read_file"))
    idle = session.runtime_toolset_policy(registry)
    assert idle.code_mode_only
    assert not idle.is_available(registry.get_tool_spec("read_file"))
    admitted = ToolsetPolicy(disabled_tools=frozenset({"read_file"}))
    session.run_manager = SimpleNamespace(context_for=lambda _: SimpleNamespace(toolset_policy=admitted))
    assert session.runtime_toolset_policy(registry) is admitted
