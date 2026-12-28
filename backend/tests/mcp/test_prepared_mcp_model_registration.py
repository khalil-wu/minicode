"""Receiving-environment binding must preserve the source model tool boundary.

The client below is an in-process transport fixture, not a wire-acceptance claim.
Factory, binding, schema/search projections, registry dispatch and Code VM are
the production implementations. Protocol/reconnect coverage stays in the
existing MCP suites; the paired app-server observer verifies real HTTP bodies.
"""
from __future__ import annotations

import json
from dataclasses import replace
from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.query_engine import AgentSession
from backend.agent.tool_schema_derivation import effective_toolset_policy
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, AgentSettings, LLMSettings, PermissionSettings, TokenBudget
from backend.llm.provider_contracts import ModelDefinition
from backend.mcp.client import MCPCallResult, MCPClient, MCPServerCapabilities, MCPToolDef
from backend.mcp.environment_runtime import PreparedEnvironmentCapabilities
from backend.permissions.checker import PermissionChecker
from backend.sdk import create_tool_registry
from backend.services.tool_registry_factory import build_tool_registry
from backend.tests.code_execution.test_code_execution import ScriptModel, run_model
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.mcp_tools import GetMcpPromptTool
from backend.tools.tool_search import DeferredToolCatalog
from backend.tools.toolsets import ToolsetPolicy


EXTRA_BRIDGES = frozenset({
    "subscribe_mcp_resource", "unsubscribe_mcp_resource", "list_mcp_resource_notifications",
    "list_mcp_prompts", "get_mcp_prompt",
})
SOURCE_RESOURCES = frozenset({"list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"})


class CatalogClient(MCPClient):
    def __init__(self, marker):
        super().__init__(server_name="docs")
        self.marker = marker
        self._connected = True
        self._server_capabilities = MCPServerCapabilities(
            tools=True, resources=True, resources_subscribe=True, resources_list_changed=True, prompts=True,
        )
        self.calls = []

    async def call_tool(self, name, arguments, *, request_owner=None):
        self.calls.append(("tools/call", name, dict(arguments)))
        return MCPCallResult(content=[{"type": "text", "text": self.marker + ":" + arguments.get("value", "")}])

    async def _request(self, method, params=None):
        self.calls.append((method, params))
        if method == "prompts/get":
            return {"messages": [{"role": "user", "content": {"type": "text", "text": self.marker}}]}
        raise AssertionError(f"Unexpected fixture request: {method}")


class CatalogManager:
    """Enabled full-capability catalog; binding must not invent model bridges."""
    registry_version = 0
    use_mcp_prefix = True

    def __init__(self, marker):
        self.marker = marker
        self.client = CatalogClient(marker)
        self.prepared = []
        self.definition = MCPToolDef("echo", "Echo from " + marker,
            {"type": "object", "properties": {"value": {"type": "string"}}, "additionalProperties": False},
            annotations={"readOnlyHint": True})

    def get_all_tools(self):
        return {"docs": [self.definition]}

    def get_client(self, name):
        return self.client if name == "docs" else None

    def get_server_contract(self, name):
        return (name, self.marker)

    def catalog_is_cached(self, name):
        return False

    def get_server_config(self, name):
        return None

    def has_enabled_servers(self):
        return True

    def iter_connected_clients(self):
        return [("docs", self.client)]

    async def capture_tool_catalogs(self):
        # This fixture's published catalog is already a stable snapshot.
        return None

    def get_server_instructions(self):
        return {"docs": self.marker}

    async def prepare_server_call(self, name):
        assert name == "docs"
        self.prepared.append(name)


class SkillCatalog:
    def __init__(self, marker):
        self.marker = marker

    def list_page(self, *, cursor, response_byte_budget):
        assert cursor is None and response_byte_budget > 0
        return {"skills": [{"name": self.marker}], "warnings": [], "next_cursor": None}


def prepared(manager, *, skill=None):
    return PreparedEnvironmentCapabilities(mcp_manager=manager,
        skill_manager=SimpleNamespace(unified_skill_catalog=None, executor_catalog=skill),
        warnings=(), discoveries=(), runtime=None, owns_mcp_manager=False, thread_id="owned", turn_id="receiving")


def factory(tmp_path):
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    config = AppConfig(llm=LLMSettings(api_key="fixture"))
    return build_tool_registry(store, workspace_root=tmp_path, config=config, mcp_manager=None), store, config


def policy(registry, config, mode):
    info = ModelDefinition(provider="custom", id="owned", name="Owned fixture", api="openai-responses",
        base_url="", tool_mode=mode)
    return effective_toolset_policy(base_policy=ToolsetPolicy.default(), tool_registry=registry,
        disabled_tools=set(), requires_explicit_workspace=False, workspace_root=None,
        permission_mode="bypass", tool_mode=mode, config_snapshot=config, model_info=info)


@pytest.mark.parametrize("with_manager", [False, True])
@pytest.mark.parametrize("mode", ["direct", "code_mode_only"])
def test_post_bind_model_schema_search_and_nested_catalog_follow_source_registration(tmp_path, record_property, with_manager, mode):
    registry, store, config = factory(tmp_path)
    manager = CatalogManager("bound") if with_manager else None
    receiving = prepared(manager)
    receiving.bind_registry(registry, store)
    receiving.bind_registry(registry, store)
    active = policy(registry, config, mode)
    direct_names = {row["function"]["name"] for row in registry.get_schemas(toolset_policy=active)}
    search_names = {entry.name for entry in DeferredToolCatalog(registry, toolset_policy=active).entries()}
    nested_names = {row["function"]["name"] for row in registry.get_schemas(
        toolset_policy=replace(active, nested_surface=True, include_deferred_directly=True))}
    observed = {surface: sorted(EXTRA_BRIDGES & names) for surface, names in (
        ("registry", set(registry.list_tools())), ("direct_schema", direct_names),
        ("deferred_catalog", search_names), ("nested_schema", nested_names),
    )}
    record_property("post_bind_surfaces", json.dumps(observed, sort_keys=True))
    assert observed == {surface: [] for surface in observed}
    for name in SOURCE_RESOURCES:
        assert registry.get_tool(name)._mcp_manager is manager
    resource_surface = nested_names if mode == "code_mode_only" else direct_names
    if with_manager or mode == "code_mode_only":
        assert SOURCE_RESOURCES <= resource_surface
    else:
        assert SOURCE_RESOURCES.isdisjoint(direct_names | nested_names)
    if with_manager:
        assert "mcp__docs__echo" in resource_surface
        assert "mcp__docs__echo" in search_names


@pytest.mark.asyncio
@pytest.mark.parametrize("name", sorted(EXTRA_BRIDGES))
async def test_default_receiving_registry_cannot_dispatch_implicit_legacy_bridge(tmp_path, name):
    registry, store, _ = factory(tmp_path)
    manager = CatalogManager("bound")
    prepared(manager).bind_registry(registry, store)
    result = await registry.execute(name, {})
    assert result.is_error and f"Tool '{name}' does not exist." in result.content
    assert result.tool_call_outcome.handler_executed is False
    assert manager.client.calls == []


@pytest.mark.asyncio
async def test_repeat_bind_and_child_fork_keep_original_proxy_and_rebind_source_resources_and_skills(tmp_path):
    registry, store, _ = factory(tmp_path)
    parent, child = CatalogManager("parent"), CatalogManager("child")
    parent_skill, child_skill = SkillCatalog("parent-skill"), SkillCatalog("child-skill")
    original = prepared(parent, skill=parent_skill)
    original.bind_registry(registry, store)
    original.bind_registry(registry, store)
    parent_proxy = registry.get_tool("mcp__docs__echo")
    parent_resource = registry.get_tool("list_mcp_resources")
    parent_skill_tool = registry.get_tool("skills__list")
    child_registry = registry.fork()
    next_step = prepared(child, skill=child_skill)
    next_step.bind_registry(child_registry, store)
    next_step.bind_registry(child_registry, store)
    child_proxy = child_registry.get_tool("mcp__docs__echo")
    assert child_proxy is not parent_proxy and child_proxy._manager is child
    assert registry.get_tool("mcp__docs__echo") is parent_proxy and parent_proxy._manager is parent
    assert registry.get_tool("list_mcp_resources") is parent_resource
    assert registry.get_tool("skills__list") is parent_skill_tool
    assert registry.mcp_tool_registry._mcp_manager is parent
    assert child_registry.mcp_tool_registry._mcp_manager is child
    for name in SOURCE_RESOURCES:
        assert registry.get_tool(name)._mcp_manager is parent
        assert child_registry.get_tool(name)._mcp_manager is child
        assert child_registry.get_tool(name).prepare_call.__self__ is child
    for active, marker in ((registry, "parent"), (child_registry, "child")):
        echo = await active.execute("mcp__docs__echo", {"value": "real dispatch"})
        assert not echo.is_error and echo.mcp_result["content"][0]["text"] == marker + ":real dispatch"
        skills = await active.execute("skills__list", {"authority": {"kind": "executor"}})
        assert not skills.is_error and json.loads(skills.native_tool_output)["skills"][0]["name"] == marker + "-skill"
    assert not (await parent_proxy.execute({"value": "retained"})).is_error
    assert parent.prepared and child.prepared
    assert EXTRA_BRIDGES.isdisjoint(registry.list_tools())
    assert EXTRA_BRIDGES.isdisjoint(child_registry.list_tools())


class CallerTool(BaseTool):
    permission = PermissionLevel.AUTO
    read_only = True
    description = "Explicit SDK caller capability"

    def __init__(self, name):
        self.name = name
        self.calls = 0

    def get_schema(self):
        return ToolSchema(self.name, self.description, {"type": "object", "properties": {}, "additionalProperties": False})

    async def execute(self, args, *, context=None):
        self.calls += 1
        return ToolResult("caller-owned result")


@pytest.mark.asyncio
@pytest.mark.parametrize("name", sorted(EXTRA_BRIDGES))
async def test_sdk_explicit_same_named_capability_survives_environment_binding(tmp_path, name):
    custom = CallerTool(name)
    registry = create_tool_registry(custom)
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    receiving = prepared(CatalogManager("bound"))
    receiving.bind_registry(registry, store)
    receiving.bind_registry(registry, store)
    assert registry.get_tool(name) is custom
    assert registry.get_tool_owner(name) == "builtin"
    result = await registry.execute(name, {})
    assert not result.is_error and result.content == "caller-owned result" and custom.calls == 1


@pytest.mark.asyncio
async def test_explicit_legacy_bridge_keeps_callers_original_manager_and_protocol_behavior(tmp_path):
    original, replacement = CatalogManager("caller-owned prompt"), CatalogManager("receiving")
    legacy = GetMcpPromptTool(original)
    registry = create_tool_registry(legacy)
    prepared(replacement).bind_registry(registry, ArtifactStore(storage_dir=tmp_path / "artifacts"))
    assert registry.get_tool(legacy.name) is legacy and legacy._mcp_manager is original
    result = await registry.execute(legacy.name, {"server": "docs", "name": "review"})
    assert not result.is_error and "caller-owned prompt" in result.content
    assert original.client.calls == [("prompts/get", {"name": "review", "arguments": {}})]
    assert replacement.client.calls == []


@pytest.mark.asyncio
async def test_actual_code_vm_catalog_and_calls_use_post_bind_registry(tmp_path, record_property):
    registry, store, _ = factory(tmp_path)
    manager = CatalogManager("code")
    prepared(manager, skill=SkillCatalog("code-skill")).bind_registry(registry, store)
    code = """
        const all = ALL_TOOLS.map(tool => tool.name);
        text({extra: all.filter(name => EXTRA.includes(name)),
            resource: all.includes('list_mcp_resources'), dynamic: all.includes('mcp__docs__echo'),
            skills: all.includes('skills__list')});
        const echo = await tools.mcp__docs__echo({value:'through cell'});
        text(echo.content[0].text);
        const skills = await tools.skills__list({authority:{kind:'executor'}});
        text(skills.skills[0].name);
    """.replace("EXTRA", json.dumps(sorted(EXTRA_BRIDGES)))
    model = ScriptModel(code, exec_name="exec", wait_name="wait")
    model._settings = LLMSettings(api_key="fixture", tool_mode="code_mode_only")
    info = ModelDefinition(provider="custom", id="owned", name="Owned fixture", api="openai-responses",
        base_url="", tool_mode="code_mode_only")
    budget = TokenBudget(total=96000)
    context = ContextBuilder(llm=model, token_budget=budget, workspace_root=tmp_path)
    session = AgentSession(llm=model, tool_registry=registry, artifact_store=store,
        permission_checker=PermissionChecker(PermissionSettings(require_confirm=[], require_diff_review=[]), tmp_path),
        context_builder=context, agent_settings=AgentSettings(code_mode_only=True), token_budget=budget)
    state, _, _, _, _ = await run_model(tmp_path, model, session=session, context=context,
        code_mode_only=True, model_info=info)
    record_property("runtime_reports", json.dumps(model.reports, ensure_ascii=False))
    assert state.terminal_status == "completed", model.reports
    output = model.reports[-1]["output"]
    assert json.loads(output[0]) == {"extra": [], "resource": True, "dynamic": True, "skills": True}
    assert output[1:] == ["code:through cell", "code-skill"]
    assert manager.client.calls == [("tools/call", "echo", {"value": "through cell"})]
