"""One current permission projection per synchronous provider preparation."""
from __future__ import annotations

from collections import Counter
from contextvars import ContextVar
from dataclasses import replace
from unittest.mock import Mock

import pytest

from backend.agent.tool_schema_derivation import derive_turn_tool_schema_state
from backend.agent.turn_iteration_runtime import TurnIterationRuntime
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings, PermissionSettings
from backend.config_layers import ConfigLayerStack
from backend.llm.base import ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.services.tool_registry_factory import build_tool_registry
from backend.tools.base import BaseTool, ToolSchema
from backend.tools.code_execution import ToolExecTool
from backend.tools.contracts import ToolSpec
from backend.tools.registry import ToolRegistry
from backend.tools.toolsets import ToolsetPolicy


def prepare_schemas(registry, checker, permission, policy, *, previous=None):
    decisions = {}
    schemas = registry.get_schemas(permission_checker=checker, permission_context=permission,
        toolset_policy=policy, permission_decisions=decisions)
    return derive_turn_tool_schema_state(base_tool_schemas=schemas, mcp_instructions={},
        tool_registry=registry, permission_checker=checker, permission_context=permission,
        toolset_policy=policy, previous=previous, permission_decisions=decisions)


def test_sibling_runs_reuse_schema_generation_without_sharing_mutable_payloads(tmp_path):
    calls = []

    class ReadTool(BaseTool):
        name = "owned_read"
        read_only = True

        def __init__(self, field):
            self.field = field

        def get_schema(self):
            calls.append(self.field)
            return ToolSchema(self.name, "Read owned data", {"type": "object",
                "properties": {self.field: {"type": "string"}}, "required": [self.field]})

        async def execute(self, args, context=None):
            raise AssertionError("Schema lookup does not execute tools")

    registry = ToolRegistry()
    registry.register(ReadTool("original"))
    first, second = registry.fork(), registry.fork()
    original = first.get_schemas()
    first_count = len(calls)
    original[0]["function"]["parameters"]["required"].append("first-run-only")
    reused = second.get_schemas()
    # The current tool spec is still inspected for capability/revision facts;
    # building, postprocessing and canonicalizing its payload are reused.
    assert len(calls) - first_count < first_count
    assert reused[0]["function"]["parameters"]["required"] == ["original"]
    replacement = ReadTool("updated")
    second.register(replacement, replace=True)
    changed = second.get_schemas()
    assert changed[0]["function"]["parameters"]["required"] == ["updated"]
    assert first.get_schemas() is original
    third = registry.fork()
    assert third.get_schemas()[0]["function"]["parameters"]["required"] == ["original"]
    permission = PermissionContext(mode="confirm", tool_deny_rules=["owned_read"])
    assert third.get_schemas(permission_checker=PermissionChecker(PermissionSettings(), tmp_path), permission_context=permission) == []


@pytest.mark.parametrize("code_mode_only", [False, True])
def test_real_tool_surface_shares_decisions_without_changing_provider_contract(tmp_path, monkeypatch, code_mode_only):
    config = AppConfig(llm=LLMSettings(api_key=""), config_layer_stack=ConfigLayerStack(()))
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    registry = build_tool_registry(artifacts, workspace_root=tmp_path, config=config, mcp_manager=None)
    checker = PermissionChecker(config.permissions, tmp_path)
    permission = checker.build_context(mode="confirm")
    policy = ToolsetPolicy(code_mode_only=code_mode_only, supports_search_tool=True)
    try:
        schemas = registry.get_schemas(permission_checker=checker, permission_context=permission, toolset_policy=policy)
        reference = derive_turn_tool_schema_state(base_tool_schemas=schemas, mcp_instructions={}, tool_registry=registry,
            permission_checker=checker, permission_context=permission, toolset_policy=policy)
        evaluate = Mock(wraps=checker.evaluate)
        monkeypatch.setattr(checker, "evaluate", evaluate)
        actual = prepare_schemas(registry.fork(), checker, permission, policy)
        counts = Counter(call.args[0] for call in evaluate.call_args_list)
        assert actual == reference
        assert "exec_command" in counts
        assert "read_file" not in counts
        assert {schema["function"]["name"] for schema in actual.tool_schemas} <= counts.keys()
        assert set(counts.values()) == {1}
    finally:
        artifacts.shutdown()


def test_new_preparation_observes_owner_policy_and_replacement_generation(tmp_path):
    class OwnedTool(BaseTool):
        name = "owned_read"
        read_only = True

        def __init__(self, argument):
            self.argument = argument

        def get_schema(self):
            return ToolSchema(self.name, "Read owned data", {"type": "object",
                "properties": {self.argument: {"type": "string"}}, "required": [self.argument]})

        def is_capability_available(self, context=None):
            return context is not None and context.workspace_root == tmp_path / "owner-a"

        async def execute(self, args, context=None):
            raise AssertionError("Schema preparation does not execute tools")

    registry = ToolRegistry()
    registry.register(ToolExecTool())
    registry.register(OwnedTool("original"))
    checker = PermissionChecker(PermissionSettings(), tmp_path)
    permission = PermissionContext(mode="confirm", workspace_root=tmp_path / "owner-a")
    policy = ToolsetPolicy(code_mode_only=True)

    def description(state):
        return next(schema["function"]["description"] for schema in state.tool_schemas
            if schema["function"]["name"] == "tool_exec")

    first = prepare_schemas(registry, checker, permission, policy)
    assert "owned_read({ original: string" in description(first)
    other_owner = prepare_schemas(registry, checker, replace(permission, workspace_root=tmp_path / "owner-b"), policy, previous=first)
    assert "owned_read(" not in description(other_owner)
    checker._settings.always_deny.append("owned_read")
    denied = prepare_schemas(registry, checker, permission, policy, previous=other_owner)
    assert "owned_read(" not in description(denied)
    checker._settings.always_deny.clear()
    registry.register(OwnedTool("replacement"), replace=True)
    replacement = prepare_schemas(registry, checker, permission, policy, previous=denied)
    assert "owned_read({ replacement: string" in description(replacement)
    assert "owned_read({ original: string" in description(first)


@pytest.mark.parametrize("strict", [False, True])
def test_one_schema_construction_captures_tool_definitions_and_the_next_observes_changes(monkeypatch, strict):
    class ClientTool(BaseTool):
        name = "client_echo"
        description = "Read client data"
        exposure = "direct_model_only"
        read_only = True
        third_party = True

        def get_spec(self):
            return ToolSpec(self.name, exposure=self.exposure)

        def get_schema(self):
            return ToolSchema(self.name, self.description, {"type": "object", "properties": {}})

        async def execute(self, args, context=None):
            raise AssertionError("Schema preparation does not execute tools")

    registry = ToolRegistry()
    client = ClientTool()
    registry.register(ToolExecTool())
    registry.register(client)
    spec = Mock(wraps=registry.get_tool_spec)
    monkeypatch.setattr(registry, "get_tool_spec", spec)
    policy = ToolsetPolicy(code_mode_only=True, strict_third_party=strict,
        enabled_tools=frozenset({client.name}), supports_search_tool=True)
    first = registry.get_schemas(toolset_policy=policy)
    assert (client.name in {item["function"]["name"] for item in first}) is (not strict)
    assert Counter(call.args[0] for call in spec.call_args_list) == {"tool_exec": 1, client.name: 1}
    client.exposure = "hidden"
    spec.reset_mock()
    hidden = registry.get_schemas(toolset_policy=policy)
    assert client.name not in str(hidden)
    assert Counter(call.args[0] for call in spec.call_args_list) == {"tool_exec": 1, client.name: 1}
    client.exposure = "core"
    restored = registry.get_schemas(toolset_policy=replace(policy, nested_surface=True))
    assert {item["function"]["name"] for item in restored} == {client.name}


def test_search_description_uses_the_receiving_registry_and_invalidates_only_when_sources_change(monkeypatch):
    from backend.mcp.client import MCPToolDef
    from backend.mcp.registry import MCPToolProxy
    from backend.tools.tool_search import ToolSearchTool

    root = ToolRegistry()
    root.register(ToolExecTool())
    root.register(ToolSearchTool(root))
    receiving = root.fork()
    receiving.register(MCPToolProxy("first", MCPToolDef("echo", "First echo"), None))
    spec = Mock(wraps=receiving.get_tool_spec)
    monkeypatch.setattr(receiving, "get_tool_spec", spec)
    policy = ToolsetPolicy(code_mode_only=True, strict_third_party=True, supports_search_tool=True)

    def prompt():
        schemas = receiving.get_schemas(toolset_policy=policy)
        return next(item["function"]["description"] for item in schemas if item["function"]["name"] == "tool_exec")

    first = prompt()
    assert "- first\n" in first and "First echo" not in first
    assert set(Counter(call.args[0] for call in spec.call_args_list).values()) == {1}
    receiving.register(MCPToolProxy("second", MCPToolDef("echo", "Second echo"), None))
    second = prompt()
    assert "- first\n" in second and "- second\n" in second
    receiving.unregister("mcp__first__echo")
    third = prompt()
    assert "- first\n" not in third and "- second\n" in third
    assert "- second\n" not in root.get_schemas(toolset_policy=policy)[0]["function"]["description"]


@pytest.mark.asyncio
async def test_query_preparation_reuses_only_current_decisions_when_model_surface_changes(tmp_path, monkeypatch):
    from backend.tests.models.test_model_execution_ownership import execute, setup

    active_counts = ContextVar("schema_preparation_counts", default=None)
    preparations = []
    original_prepare = TurnIterationRuntime.prepare
    original_evaluate = PermissionChecker.evaluate

    async def counted_prepare(self, **kwargs):
        counts = Counter()
        token = active_counts.set(counts)
        try:
            result = await original_prepare(self, **kwargs)
            preparations.append(counts)
            return result
        finally:
            active_counts.reset(token)

    def counted_evaluate(self, name, *args, **kwargs):
        if (counts := active_counts.get()) is not None:
            counts[name] += 1
        return original_evaluate(self, name, *args, **kwargs)

    monkeypatch.setattr(TurnIterationRuntime, "prepare", counted_prepare)
    monkeypatch.setattr(PermissionChecker, "evaluate", counted_evaluate)
    fixture = None

    async def behavior(model, messages):
        if model.model_id() == "model-a":
            assert "inspect_model" in model.tool_names[-1] and "tool_exec" not in model.tool_names[-1]
            assert await fixture.runner.actions["set_model"]({"provider": "custom", "id": "model-b"})
            return ToolCallEvent(id="first-model-read", name="inspect_model", arguments={})
        assert "tool_exec" in model.tool_names[-1] and "inspect_model" not in model.tool_names[-1]
        return None

    fixture = setup(tmp_path, monkeypatch, behavior, tool_modes={"model-a": "direct", "model-b": "code_mode_only"})
    await execute(fixture, tmp_path)
    assert len(preparations) == 2
    assert [counts["inspect_model"] for counts in preparations] == [1, 1]
    assert all(max(counts.values()) == 1 for counts in preparations)
    assert fixture.inspector.observations == [("model-a", "model-a", "low", 96000)]
