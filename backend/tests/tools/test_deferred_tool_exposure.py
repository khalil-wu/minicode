import asyncio
import json
from dataclasses import replace
from types import SimpleNamespace

import httpx
import pytest

from backend.agent.state import AgentState
from backend.agent.tool_execution import run_tool
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings, PermissionSettings, TokenBudget
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.agent.context import ContextBuilder
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.llm.base import ToolCallEvent
from backend.llm.openai_adapter import OpenAIAdapter, _responses_function_call_output_item
from backend.llm.provider_contracts import ModelDefinition
from backend.mcp.client import MCPCallResult, MCPToolDef
from backend.mcp.registry import MCPToolProxy
from backend.services.tool_registry_factory import build_tool_registry
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.contracts import ToolSpec
from backend.tools.code_execution import ToolExecTool, ToolWaitTool
from backend.tools.registry import ToolRegistry
from backend.tools.subagent_context import (
    build_agent_execution_profile,
    build_subagent_permission_context,
)
from backend.tools.tool_search import DeferredToolCatalog, ToolSearchTool
from backend.tools.toolsets import ToolAvailabilityFilter, ToolsetPolicy
from backend.agent.tool_schema_derivation import derive_turn_tool_schema_state, effective_toolset_policy, requested_tool_mode
from backend.tests.code_execution.test_code_execution import run_model
from backend.tests.harness.test_harness_native_tool_protocol import ResponsesEndpoint, completed


SEARCH_POLICY = ToolsetPolicy(supports_search_tool=True)


@pytest.fixture
def enabled_utility_config():
    return AppConfig(llm=LLMSettings(api_key="fixture"), config_layer_stack=ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"),
        {"features": {"sleep_tool": {"mode": "always_on"}}, "tools": {"update_plan": {"enabled": True}}}),)))


def register_deferred_counter(registry):
    tool = MCPToolProxy("catalog", MCPToolDef("inspect_counter", "Inspect counter contents",
        annotations={"readOnlyHint": True}), None)
    registry.register(tool)
    return tool


def search_names(result):
    assert json.loads(result.content) == result.tool_search_output
    return {tool["name"] for namespace in result.tool_search_output for tool in namespace["tools"]}


@pytest.mark.parametrize("terminal_only", [False, True])
def test_native_search_namespace_call_and_journal_recovery_use_the_actual_responses_chain(tmp_path, terminal_only):
    async def scenario():
        calls = []

        async def invoke(name, arguments, *, request_owner):
            calls.append((name, arguments, request_owner))
            return MCPCallResult(content=[{"type": "text", "text": "Inspected counter: 7"}])

        tool = MCPToolProxy("catalog", MCPToolDef("inspect_counter", "Inspect a counter", annotations={"readOnlyHint": True}),
            SimpleNamespace(connected=True, call_tool=invoke))
        search = {"type": "tool_search_call", "id": "native-discovery", "call_id": "search-owned",
            "execution": "client", "status": "completed", "arguments": {"query": "inspect counter", "limit": 1}}
        search_events = [completed([search])] if terminal_only else [
            {"type": "response.output_item.added", "output_index": 0, "item": {**search, "status": "in_progress", "arguments": {}}},
            {"type": "response.output_item.done", "output_index": 0, "item": search},
            completed([search]),
        ]
        invoke_item = {"type": "function_call", "id": "mcp-invoke", "call_id": "invoke-owned", "status": "completed",
            "namespace": tool.model_namespace, "name": tool.model_tool_name, "arguments": "{}"}
        endpoint = ResponsesEndpoint([search_events, [completed([invoke_item])], [completed([
            {"type": "message", "id": "final", "role": "assistant", "phase": "final_answer",
                "content": [{"type": "output_text", "text": "The counter was inspected."}]},
        ])]])
        settings = LLMSettings(api_key="fixture", model="fixture", base_url="https://fixture.invalid/v1", wire_api="responses",
            tool_mode="direct", supports_search_tool=True, max_tokens=1024)
        selected = ModelDefinition(provider=settings.provider, id=settings.model, name="Search-capable Responses fixture",
            api="openai-responses", base_url=settings.base_url, tool_mode="direct", supports_search_tool=True)
        async with httpx.AsyncClient(transport=httpx.MockTransport(endpoint)) as client:
            adapter = OpenAIAdapter(settings, http_client=client)
            state, builder, journal, events, owner = await run_model(tmp_path, adapter, [tool], model_info=selected)
            assert state.terminal_status == "completed", state.stopped_reason
            assert owner.model_execution.model_info is selected
            assert [(name, args) for name, args, _ in calls] == [("inspect_counter", {})]
            assert calls[0][2]["conversation_id"] == "code-conv"
            first_tools = endpoint.requests[0]["tools"]
            assert any(item["type"] == "tool_search" and item["execution"] == "client" for item in first_tools)
            assert not any(item.get("name") == tool.name for item in first_tools)
            searched = next(item for item in endpoint.requests[1]["input"] if item.get("type") == "tool_search_output")
            assert searched["call_id"] == "search-owned"
            assert searched["execution"] == "client"
            assert searched["status"] == "completed"
            [namespace] = searched["tools"]
            assert namespace["type"] == "namespace" and namespace["name"] == tool.model_namespace
            assert namespace["tools"][0]["name"] == tool.model_tool_name
            assert namespace["tools"][0]["defer_loading"] is True
            assert sum(event.type == "tool_call" and event.data.get("name") == "tool_search" and event.data.get("status") != "pending"
                for event in events) == 1
            assert sum(record.tool_name == "tool_search" for record in state.tool_calls) == 1
            assert sum(event.type == "tool_result" and event.data.get("id") == "search-owned" for event in events) == 1
            recorded = next(item for item in endpoint.requests[2]["input"] if item.get("call_id") == "invoke-owned" and item.get("type") == "function_call")
            assert recorded["namespace"] == tool.model_namespace and recorded["name"] == tool.model_tool_name
            assert any(item.get("call_id") == "invoke-owned" and "Inspected counter: 7" in str(item.get("output"))
                for item in endpoint.requests[2]["input"] if item.get("type") == "function_call_output")
            snapshot = builder.export_snapshot()
            snapshot["history"] = journal.reconstruct_history()
            cold = ContextBuilder(llm=adapter, token_budget=TokenBudget(total=96000), workspace_root=tmp_path)
            cold.load_snapshot(snapshot)
            restored = next(message for message in cold._history if message.name == "tool_search")
            assert _responses_function_call_output_item(restored) == searched
            call = next(call for message in cold._history if message.tool_calls for call in message.tool_calls if call.id == "invoke-owned")
            assert call.native_namespace == tool.model_namespace and call.native_name == tool.model_tool_name
            assert "tool_search_output" not in json.dumps([event.data for event in events if event.type == "tool_result"])
    asyncio.run(scenario())


def test_model_without_search_capability_receives_mcp_schema_on_first_call():
    registry = ToolRegistry()
    registry.register(ToolSearchTool(registry))
    tool = MCPToolProxy("catalog", MCPToolDef("inspect_counter", "Inspect a counter", annotations={"readOnlyHint": True}), None)
    registry.register(tool)
    assert {schema["function"]["name"] for schema in registry.get_schemas()} == {tool.name}
    assert {schema["function"]["name"] for schema in registry.get_schemas(toolset_policy=SEARCH_POLICY)} == {"tool_search"}


def test_thread_dynamic_search_uses_projected_schema_and_does_not_promote_tools():
    from backend.app_server.turn_bridge import _dynamic_tool_declaration

    registry = ToolRegistry()
    declaration = _dynamic_tool_declaration({"namespace": "records", "namespaceDescription": " Collection ",
        "name": "list_items", "description": "Find records", "deferLoading": True,
        "inputSchema": {"properties": {"filters": {"type": "array", "items": {"anyOf": [
            {"type": "string", "description": "zebraline"}, {"type": "number", "description": "redhorse"},
        ]}}, "ignored": {"description": "discarded"}}}})
    tool = declaration()
    registry.register(tool)
    state = AgentState(user_message="find tools")
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), tool_registry=registry,
        metadata={"_agent_state": state, "_toolset_policy": SEARCH_POLICY})
    search = ToolSearchTool(registry)
    for term in ("collection", "filters", "zebraline", "redhorse"):
        assert search_names(asyncio.run(search.execute({"query": term}, context=context))) == {"list_items"}
    for term in ("extension", "discarded"):
        assert search_names(asyncio.run(search.execute({"query": term}, context=context))) == set()
    assert not state.loaded_deferred_tools
    spec = registry.get_tool_spec(tool.name)
    assert not replace(SEARCH_POLICY, enabled_tools=frozenset({tool.name})).is_directly_visible(spec)
    assert replace(SEARCH_POLICY, direct_only_tool_namespaces=frozenset({"records"})).is_directly_visible(spec)
    assert replace(SEARCH_POLICY, nested_surface=True).is_directly_visible(spec)


def test_catalog_reuses_stems_only_while_building_each_index(monkeypatch):
    from backend.tools import source_search_tokenizer as tokenizer

    registry = ToolRegistry()
    for name in ("first", "second", "third"):
        registry.register(MCPToolProxy("catalog", MCPToolDef(name,
            "Inspect repositories and running runners. Inspect café, Café, 北京.", annotations={"readOnlyHint": True}), None))
    expected = {view.name: tokenizer.tokenize(view.catalog_text)
                for view in registry.build_schema_views(toolset_policy=SEARCH_POLICY, materialize_schema=False)}
    real = tokenizer._STEMMER
    calls = []

    class RecordingStemmer:
        def stemWords(self, words):
            calls.extend(words)
            return real.stemWords(words)

    monkeypatch.setattr(tokenizer, "_STEMMER", RecordingStemmer())
    for _ in range(2):
        calls.clear()
        catalog = DeferredToolCatalog(registry, toolset_policy=SEARCH_POLICY)
        assert {entry.name: entry.tokens for entry in catalog.entries()} == expected
        assert calls.count("inspect") == 1
        assert calls.count("cafe") == 1
        assert len(calls) == len(set(calls))
        calls.clear()
        assert len(catalog.entries()) == 3
        assert not calls


def test_catalog_repeated_terms_keep_bm25_weights_and_stable_ties():
    def view(name, text, nested=True):
        return SimpleNamespace(name=name, catalog_text=text, short_description=text, exposure="deferred",
            schema_available=True, runtime_metadata={}, code_mode_available=nested)

    views = [
        view("first", "inspect inspect budget", nested=False),
        view("second", "inspect budget budget"),
        view("third", "inspect budget budget"),
    ]
    catalog = DeferredToolCatalog(SimpleNamespace(build_schema_views=lambda **_: views))

    def names(query, limit=8, nested=False):
        return [entry.name for entry in catalog.search(query, limit, nested=nested)]

    assert names("inspect budget") == ["first", "second", "third"]
    assert names("budget inspect budget") == ["second", "third", "first"]
    assert names("inspect inspect budget unknown") == ["first", "second", "third"]
    assert names("inspect", limit=1, nested=True) == ["second"]
    assert names("the a") == names("unknown") == []
    assert names("budget") == ["second", "third", "first"]


def test_search_default_and_explicit_limits_use_source_native_definitions():
    registry = ToolRegistry()
    for index in range(24):
        registry.register(MCPToolProxy("catalog", MCPToolDef(f"inspect_counter_{index}", "Inspect a counter", annotations={"readOnlyHint": True}), None))
    search = ToolSearchTool(registry)
    default = asyncio.run(search.execute({"query": "inspect counter"}))
    [namespace] = default.tool_search_output
    assert len(namespace["tools"]) == 8
    expanded = asyncio.run(search.execute({"query": "inspect counter", "limit": 24}))
    assert len(expanded.tool_search_output[0]["tools"]) == 24
    assert all(tool["defer_loading"] is True for tool in expanded.tool_search_output[0]["tools"])


@pytest.mark.parametrize("limit", [0, -1, True, 1.5])
def test_search_rejects_invalid_source_limits_without_catalog_side_effects(limit):
    registry = ToolRegistry()
    state = AgentState(user_message="find tools")
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), tool_registry=registry,
        metadata={"_agent_state": state, "_toolset_policy": SEARCH_POLICY})
    result = asyncio.run(ToolSearchTool(registry).execute({"query": "inspect", "limit": limit}, context=context))
    assert result.is_error
    assert result.tool_search_output is None
    assert "limit" in result.content
    assert state.loaded_deferred_tools == set()


def test_search_capable_registry_defers_optional_tools_behind_bridge(tmp_path, enabled_utility_config) -> None:
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), config=enabled_utility_config)
    optional_tool = register_deferred_counter(registry)
    direct_names = {schema["function"]["name"] for schema in registry.get_schemas(toolset_policy=SEARCH_POLICY)}
    deferred_names = {entry.name for entry in DeferredToolCatalog(registry, toolset_policy=SEARCH_POLICY).entries()}
    core_names = {"tool_search", "exec_command", "write_stdin", "apply_patch", "request_user_input",
        "update_plan", "clock__sleep", "list_mcp_resources", "read_mcp_resource", "list_mcp_resource_templates"}
    assert core_names <= direct_names
    assert core_names.isdisjoint(deferred_names)
    assert optional_tool.name in deferred_names
    assert optional_tool.name not in direct_names


def test_default_schema_budget_never_hides_core_execution_entrypoints(tmp_path) -> None:
    """The provider's real default schema budget must retain core capabilities."""
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"))

    names = {
        schema["function"]["name"]
        for schema in registry.get_schemas()
    }

    assert {"exec", "wait", "exec_command", "write_stdin", "apply_patch", "request_user_input"} <= names
    assert {"task", "run_command", "monitor", "tool_exec", "tool_wait"}.isdisjoint(names)


def test_code_mode_catalog_lists_nested_tools_without_disabled_capabilities(tmp_path) -> None:
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"))
    policy = ToolsetPolicy(code_mode_only=True, disabled_tools=frozenset({"exec_command"}))
    schemas = registry.get_schemas(toolset_policy=policy)
    names = {schema["function"]["name"] for schema in schemas}
    execution = next(schema for schema in schemas if schema["function"]["name"] == "exec")

    assert "apply_patch" not in names
    assert "declare const tools: { apply_patch(input: string):" in execution["function"]["description"]
    assert "declare const tools: { exec_command(args:" not in execution["function"]["description"]
    assert "declare const tools: { apply_patch(input: string):" in execution["_minicode_freeform"]["description"]


def test_model_tool_modes_choose_distinct_direct_surfaces(tmp_path) -> None:
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"))
    observed = {}
    for mode in ("direct", "code_mode", "code_mode_only"):
        policy = effective_toolset_policy(
            base_policy=ToolsetPolicy.default(), tool_registry=registry,
            disabled_tools=set(), requires_explicit_workspace=False,
            workspace_root=tmp_path, permission_mode="bypass", tool_mode=mode,
        )
        observed[mode] = {schema["function"]["name"] for schema in registry.get_schemas(toolset_policy=policy)}

    assert "exec_command" in observed["direct"] and {"exec", "wait"}.isdisjoint(observed["direct"])
    assert {"exec_command", "exec", "wait"} <= observed["code_mode"]
    assert "exec_command" not in observed["code_mode_only"] and {"exec", "wait"} <= observed["code_mode_only"]
    assert all({"task", "run_command", "monitor", "tool_exec", "tool_wait"}.isdisjoint(names)
        for names in observed.values())


def test_empty_model_tool_mode_uses_explicit_adapter_setting() -> None:
    from types import SimpleNamespace

    llm = SimpleNamespace(configured_tool_mode=lambda: "direct")
    snapshot = SimpleNamespace(
        model_info=SimpleNamespace(tool_mode=""),
        config=SimpleNamespace(llm=SimpleNamespace(tool_mode="direct")),
    )
    assert requested_tool_mode(default_code_mode_only=True, model_execution=snapshot, llm=llm) == "direct"
    assert "Searches over deferred tool metadata with BM25" in ToolSearchTool().model_description()
    assert "select:" not in ToolSearchTool().model_description()


def test_per_tool_exposure_separates_direct_nested_and_deferred_surfaces() -> None:
    class SurfaceTool(BaseTool):
        read_only = True

        def __init__(self, name, exposure):
            self.name = name
            self.exposure = exposure

        def get_spec(self):
            return ToolSpec(name=self.name, exposure=self.exposure)

        def get_schema(self):
            return ToolSchema(self.name, self.name, {"type": "object", "properties": {}})

        async def execute(self, args, context=None):
            return ToolResult(self.name)

    registry = ToolRegistry()
    for tool in (
        ToolExecTool(), ToolWaitTool(), ToolSearchTool(registry),
        SurfaceTool("model_only", "direct_model_only"),
        SurfaceTool("nested_only", "code_mode_only"),
        SurfaceTool("deferred_model", "deferred_model_only"),
    ):
        registry.register(tool)

    model_policy = ToolsetPolicy(code_mode_only=True, supports_search_tool=True)
    direct = {schema["function"]["name"] for schema in registry.get_schemas(toolset_policy=model_policy)}
    assert "model_only" in direct
    assert "nested_only" not in direct
    assert "deferred_model" not in direct
    nested_policy = replace(model_policy, nested_surface=True, code_mode_only=False)
    nested = {schema["function"]["name"] for schema in registry.get_schemas(toolset_policy=nested_policy)}
    assert "nested_only" in nested
    assert "model_only" not in nested
    assert "deferred_model" not in nested
    assert "deferred_model" in {entry.name for entry in DeferredToolCatalog(registry, toolset_policy=model_policy).entries()}
    state = AgentState(user_message="Find the deferred tool")
    context = ToolExecutionContext(
        permission=PermissionContext(mode="bypass"),
        metadata={"_agent_state": state, "_toolset_policy": model_policy},
        tool_registry=registry,
    )
    discovered = asyncio.run(ToolSearchTool(registry).execute({"query": "deferred_model"}, context=context))
    assert search_names(discovered) == {"deferred_model"}
    assert state.loaded_deferred_tools == {"deferred_model"}
    activated = replace(model_policy, enabled_tools=frozenset({"deferred_model"}))
    assert "deferred_model" in {schema["function"]["name"] for schema in registry.get_schemas(toolset_policy=activated)}


def test_schema_postprocess_preserves_common_task_words(tmp_path, enabled_utility_config) -> None:
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), config=enabled_utility_config)
    descriptions = {
        schema["function"]["name"]: schema["function"].get("description", "")
        for schema in registry.get_schemas(toolset_policy=SEARCH_POLICY)
    }

    assert "tool_search" in descriptions

    assert "Updates the task plan" in descriptions["update_plan"]
    deferred_names = {entry.name for entry in DeferredToolCatalog(registry, toolset_policy=SEARCH_POLICY).entries()}
    assert {"update_plan", "todo_write"}.isdisjoint(deferred_names)
def test_tool_search_returns_namespaces_and_activates_optional_tools(tmp_path) -> None:
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"))
    optional_tool = register_deferred_counter(registry)
    state = AgentState(user_message="activate tools")
    context = ToolExecutionContext(
        permission=PermissionContext(),
        metadata={"_agent_state": state, "_toolset_policy": SEARCH_POLICY},
    )

    search_result = asyncio.run(
        ToolSearchTool(registry).execute(
            {"query": "inspect_counter", "limit": 1},
            context=context,
        )
    )
    selected_names = search_names(search_result)

    assert selected_names == {"inspect_counter"}
    assert state.loaded_deferred_tools == {optional_tool.name}

    active_policy = ToolsetPolicy.from_iterables(
        enabled_tools=[registry.get_tool_spec(name).policy_identity for name in state.loaded_deferred_tools],
        supports_search_tool=True,
    )
    direct_names = {
        schema["function"]["name"]
        for schema in registry.get_schemas(toolset_policy=active_policy)
    }
    deferred_names = {
        entry.name
        for entry in DeferredToolCatalog(
            registry,
            toolset_policy=active_policy,
        ).entries()
    }
    assert optional_tool.name in direct_names
    # Source retains loaded definitions in the searchable catalog.
    assert optional_tool.name in deferred_names

    repeated = asyncio.run(
        ToolSearchTool(registry).execute(
            {"query": "inspect_counter", "limit": 1},
            context=context,
        )
    )
    assert search_names(repeated) == selected_names
    assert state.loaded_deferred_tools == {optional_tool.name}


def test_deferred_keyword_search_returns_source_namespace_definitions(tmp_path) -> None:
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"))
    optional_tool = register_deferred_counter(registry)

    schema_result = asyncio.run(
        ToolSearchTool(registry).execute({"query": "inspect counter contents", "limit": 1})
    )
    assert search_names(schema_result) == {"inspect_counter"}
    namespace = schema_result.tool_search_output[0]
    assert namespace["type"] == "namespace" and namespace["name"] == optional_tool.model_namespace
    assert namespace["tools"][0]["type"] == "function"
    assert namespace["tools"][0]["defer_loading"] is True


def test_tool_search_does_not_return_core_tools(tmp_path) -> None:
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"))
    state = AgentState(user_message="select an already visible tool")
    context = ToolExecutionContext(
        permission=PermissionContext(),
        metadata={"_agent_state": state, "_toolset_policy": SEARCH_POLICY},
    )

    result = asyncio.run(
        ToolSearchTool(registry).execute(
            {"query": "apply_patch"},
            context=context,
        )
    )
    assert "apply_patch" not in search_names(result)
    assert "apply_patch" not in state.loaded_deferred_tools
    assert state.loaded_deferred_tools == search_names(result)


def test_no_workspace_policy_is_shared_by_schema_catalog_and_tool_search(tmp_path) -> None:
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"))
    policy = effective_toolset_policy(
        base_policy=ToolsetPolicy.default(),
        tool_registry=registry,
        disabled_tools=set(),
        requires_explicit_workspace=True,
        workspace_root=None,
        permission_mode="confirm",
        supports_search_tool=True,
    )
    direct_names = {
        schema["function"]["name"]
        for schema in registry.get_schemas(toolset_policy=policy)
    }
    deferred_names = {
        entry.name
        for entry in DeferredToolCatalog(registry, toolset_policy=policy).entries()
    }
    state = AgentState(user_message="inspect code")
    context = ToolExecutionContext(
        permission=PermissionContext(),
        metadata={"_agent_state": state, "_toolset_policy": policy},
    )
    result = asyncio.run(
        ToolSearchTool(registry).execute(
            {"query": "read_file grep_files list_files run_command"},
            context=context,
        )
    )

    workspace_tools = {"read_file", "grep_files", "list_files", "run_command"}
    assert workspace_tools.isdisjoint(direct_names)
    assert workspace_tools.isdisjoint(deferred_names)
    assert workspace_tools.isdisjoint(search_names(result))
    assert "request_user_input" in direct_names


def test_registered_deferred_tool_executes_without_changing_discovery_state() -> None:
    class DeferredCounterTool(BaseTool):
        name = "deferred_counter"
        permission = PermissionLevel.AUTO
        calls = 0

        def get_spec(self) -> ToolSpec:
            return ToolSpec(
                name=self.name,
                capability="test.deferred",
                toolset="optional",
                exposure="deferred",
            )

        def get_schema(self) -> ToolSchema:
            return ToolSchema(
                name=self.name,
                description="Count executions",
                parameters={"type": "object", "properties": {}},
            )

        async def execute(self, args, context=None) -> ToolResult:
            self.calls += 1
            return ToolResult(content="executed")

    tool = DeferredCounterTool()
    registry = ToolRegistry()
    registry.register(tool)
    tc = ToolCallEvent(id="call-deferred", name=tool.name, arguments={})

    assert tool.name not in {
        schema["function"]["name"] for schema in registry.get_schemas(toolset_policy=SEARCH_POLICY)
    }
    deferred = asyncio.run(
        run_tool(
            tc,
            registry,
            ToolExecutionContext(
                permission=PermissionContext(mode="bypass"),
                metadata={"_toolset_policy": SEARCH_POLICY},
            ),
        )
    )
    assert deferred.is_error is False
    assert deferred.content == "executed"
    assert tool.calls == 1
    assert tool.name not in {
        schema["function"]["name"] for schema in registry.get_schemas(toolset_policy=SEARCH_POLICY)
    }

    active = asyncio.run(
        run_tool(
            tc,
            registry,
            ToolExecutionContext(
                permission=PermissionContext(mode="bypass"),
                metadata={
                    "_toolset_policy": ToolsetPolicy.from_iterables(
                        enabled_tools={tool.name},
                        supports_search_tool=True,
                    )
                },
            ),
        )
    )
    assert active.is_error is False
    assert active.content == "executed"
    assert tool.calls == 2


def test_availability_filter_mapping_treats_strings_as_single_values() -> None:
    clause = ToolAvailabilityFilter.from_mapping(
        {
            "tools": "read_file",
            "toolsets": ["mcp"],
            "capabilities": "workspace.read",
        }
    )

    assert clause.tools == {"read_file"}
    assert clause.toolsets == {"mcp"}
    assert clause.capabilities == {"workspace.read"}

    try:
        ToolAvailabilityFilter.from_mapping({"tools": 42})
    except ValueError as exc:
        assert "must be a string or list" in str(exc)
    else:  # pragma: no cover - explicit fail-closed contract
        raise AssertionError("invalid availability filter must fail closed")


def test_source_guidance_has_no_synthetic_available_tools_directory(tmp_path) -> None:
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"))

    state = derive_turn_tool_schema_state(
        base_tool_schemas=registry.get_schemas(toolset_policy=SEARCH_POLICY),
        mcp_instructions={}, tool_registry=registry, toolset_policy=SEARCH_POLICY,
    )
    assert all("available-deferred-tools" not in str(schema) for schema in state.tool_schemas)



def test_deferred_catalog_respects_its_scope_without_prompt_directory(tmp_path) -> None:
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"))

    default_names = {entry.name for entry in DeferredToolCatalog(registry, toolset_policy=SEARCH_POLICY).entries()}
    coordination_names = {entry.name for entry in DeferredToolCatalog(registry, toolset_policy=SEARCH_POLICY, scope="coordination").entries()}
    assert {"task_create", "reply"}.isdisjoint(default_names)
    assert {"send_message", "task_create", "reply"}.isdisjoint(coordination_names)


def test_tool_search_model_schema_stays_minimal(tmp_path) -> None:
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"))
    schema = ToolSearchTool(registry).model_schema()

    assert set(schema.parameters["properties"].keys()) == {"query", "limit"}
    assert schema.parameters["required"] == ["query"]
    assert schema.parameters["additionalProperties"] is False
    assert "Defaults to 8" in schema.parameters["properties"]["limit"]["description"]


def test_should_defer_hint_moves_core_spec_out_of_direct_schema() -> None:
    class OptionalCoreTool(BaseTool):
        name = "optional_core_tool"
        description = "Optional core-shaped tool"
        should_defer = True

        def get_spec(self) -> ToolSpec:
            return ToolSpec(name=self.name, exposure="core", toolset="core")

        def get_schema(self) -> ToolSchema:
            return ToolSchema(
                name=self.name,
                description=self.description,
                parameters={"type": "object", "properties": {}},
            )

        async def execute(self, args, context=None):
            return ToolResult(content="ok")

    registry = ToolRegistry()
    registry.register(OptionalCoreTool())

    view = registry.get_schema_view("optional_core_tool", toolset_policy=SEARCH_POLICY)

    assert view is not None
    assert view.exposure == "deferred"
    assert view.direct is False
    assert registry.get_schemas(toolset_policy=SEARCH_POLICY) == []
    assert [entry.name for entry in DeferredToolCatalog(registry, toolset_policy=SEARCH_POLICY).entries()] == [
        "optional_core_tool"
    ]


class _DeferredFakeTool(BaseTool):
    description = "Deferred fake tool"
    read_only = True
    should_defer = True

    def __init__(self, name: str) -> None:
        self.name = name
        self.calls = 0

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={"type": "object", "properties": {}},
        )

    async def execute(self, args, context=None) -> ToolResult:
        self.calls += 1
        return ToolResult(content=f"{self.name} ok")


def test_subagent_deferred_catalog_filters_denied_parent_tools() -> None:
    registry = ToolRegistry()
    registry.register(_DeferredFakeTool("request_user_input"))
    registry.register(_DeferredFakeTool("update_plan"))
    registry.register(_DeferredFakeTool("optional_lookup"))
    sub_permission = build_subagent_permission_context(
        "implement",
        ToolExecutionContext(permission=PermissionContext(mode="bypass", tool_deny_rules=["update_plan"])),
    )
    checker = PermissionChecker(PermissionSettings())
    context = ToolExecutionContext(
        permission=sub_permission,
        permission_checker=checker,
        metadata={
            "_agent_execution_profile": build_agent_execution_profile(
                background=False,
            ),
            "_session_toolset_policy": SEARCH_POLICY,
        },
    )

    entries = {
        entry.name
        for entry in DeferredToolCatalog(
            registry,
            permission_checker=checker,
            permission_context=sub_permission,
        ).entries()
    }
    search_result = asyncio.run(
        ToolSearchTool(registry).execute({"query": "request_user_input update_plan optional_lookup"}, context=context)
    )
    assert "optional_lookup" in entries
    assert "request_user_input" not in entries
    assert "update_plan" in sub_permission.tool_deny_rules
    assert "update_plan" not in entries
    assert search_names(search_result) == {"optional_lookup"}


def test_enabled_toolsets_is_a_whitelist_that_can_exclude_by_omission(tmp_path, enabled_utility_config) -> None:
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), config=enabled_utility_config)
    specs = [registry.get_tool_spec(name) for name in registry.list_tools()]
    default_visible = {spec.name for spec in specs if ToolsetPolicy.default().is_directly_visible(spec)}
    assert {"exec_command", "send_input", "update_plan", "apply_patch"} <= default_visible

    core_only = ToolsetPolicy.from_iterables(enabled_toolsets=["core"])
    core_visible = {spec.name for spec in specs if core_only.is_directly_visible(spec)}
    assert {"apply_patch", "view_image"} <= core_visible
    assert core_visible.isdisjoint({"exec_command", "send_input", "update_plan"})

    with_agent = ToolsetPolicy.from_iterables(enabled_toolsets=["core", "agent"])
    assert "send_input" in {spec.name for spec in specs if with_agent.is_directly_visible(spec)}


def test_active_tool_selection_cannot_widen_session_ceiling() -> None:
    """Pi-style active selection is an intersection, never a capability grant."""

    read = ToolSpec(name="read_file", toolset="core", exposure="core")
    write = ToolSpec(name="write_file", toolset="core", exposure="core")
    optional = ToolSpec(
        name="preview_server",
        toolset="preview",
        exposure="deferred",
    )

    ceiling = ToolsetPolicy.from_iterables(
        enabled_toolsets=(),
        enabled_tools=["read_file"],
        disabled_tools=["write_file"],
    )
    selected = ceiling.with_active_tool_selection(
        ["read_file", "write_file", "preview_server"]
    )

    assert selected.is_available(read)
    assert selected.is_directly_visible(read)
    assert not selected.is_available(write)
    # The active list must not re-open a name outside the parent's exact
    # whitelist, even though it is present in the UI selection.
    assert not selected.is_available(optional)
    assert not selected.is_directly_visible(optional)


def test_active_tool_selection_makes_selected_deferred_tool_direct() -> None:
    optional = ToolSpec(
        name="preview_server",
        toolset="preview",
        exposure="deferred",
    )

    selected = ToolsetPolicy.default().with_active_tool_selection(
        ["preview_server"]
    )

    assert selected.is_available(optional)
    assert selected.is_directly_visible(optional)


def test_registry_rejects_a_selection_naming_unknown_tools_or_toolsets(tmp_path) -> None:
    """An unresolvable whitelist silently shrank the surface; it must raise."""
    import pytest

    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"))

    with pytest.raises(ValueError, match="totally-bogus"):
        registry.get_schemas(
            toolset_policy=ToolsetPolicy.from_iterables(enabled_toolsets=["totally-bogus"])
        )
    with pytest.raises(ValueError, match="nope_not_a_tool"):
        registry.get_schemas(
            toolset_policy=ToolsetPolicy.from_iterables(enabled_tools=["nope_not_a_tool"])
        )
    # Attenuating directions stay tolerant: removing a capability that is not
    # installed is already satisfied, and safety profiles name optional groups.
    registry.get_schemas(
        toolset_policy=ToolsetPolicy.from_iterables(
            disabled_toolsets=["not-installed"], disabled_tools=["not_installed"]
        )
    )


def test_runtime_review_same_object_replacement_refreshes_only_visible_schemas():
    from backend.tools.base import BaseTool, ToolSchema
    from backend.tools.registry import ToolRegistry
    from backend.tools.toolsets import ToolsetPolicy

    class RevisedDirectTool(BaseTool):
        name = "runtime_review_direct"
        description = "original description"
        field = "old_arg"
        def get_schema(self):
            return ToolSchema(name=self.name, description=self.description, parameters={
                "type": "object", "properties": {self.field: {"type": "string"}},
                "required": [self.field],
            })
        async def execute(self, args, context=None):
            raise AssertionError("schema-only verification must not execute")

    class DeferredTool(RevisedDirectTool):
        name = "runtime_review_deferred"
        should_defer = True

    registry = ToolRegistry()
    direct = RevisedDirectTool()
    deferred = DeferredTool()
    registry.register(direct)
    registry.register(deferred)
    default_schemas = registry.get_schemas(toolset_policy=SEARCH_POLICY)
    assert default_schemas[0]["function"]["parameters"]["required"] == ["old_arg"]
    deferred.field = "changed_deferred_arg"
    registry.register(deferred, replace=True)
    assert registry.get_schemas(toolset_policy=SEARCH_POLICY) is default_schemas
    fork = registry.fork()
    assert fork.get_schemas(toolset_policy=SEARCH_POLICY) == default_schemas
    direct.field = "new_arg"
    direct.description = "updated description"
    registry.register(direct, replace=True)
    refreshed = registry.get_schemas(toolset_policy=SEARCH_POLICY)
    assert refreshed[0]["function"]["parameters"]["required"] == ["new_arg"]
    assert refreshed[0]["function"]["description"] == "updated description"
    assert default_schemas[0]["function"]["parameters"]["required"] == ["old_arg"]
    fork.register(direct, replace=True)
    assert fork.get_schemas(toolset_policy=SEARCH_POLICY)[0]["function"]["parameters"]["required"] == ["new_arg"]
    activated = ToolsetPolicy.from_iterables(enabled_tools=[deferred.name], supports_search_tool=True)
    visible_deferred = registry.get_schemas(toolset_policy=activated)
    deferred.field = "another_deferred_arg"
    registry.register(deferred, replace=True)
    changed = registry.get_schemas(toolset_policy=activated)
    before = next(s for s in visible_deferred if s["function"]["name"] == deferred.name)
    after = next(s for s in changed if s["function"]["name"] == deferred.name)
    assert before["function"]["parameters"]["required"] == ["changed_deferred_arg"]
    assert after["function"]["parameters"]["required"] == ["another_deferred_arg"]


def test_tool_search_indexes_connector_name_and_lists_connector_display_source():
    zircon = MCPToolProxy(
        "codex_apps",
        MCPToolDef(
            name="fetch_item",
            description="Read an existing item.",
            input_schema={"type": "object", "properties": {"location": {"type": "string"}}},
            annotations={"readOnlyHint": True},
            meta={"connector_id": "audit-zircon", "connector_name": "Zircon"},
        ),
        None,
    )
    plain = MCPToolProxy(
        "custom_srv",
        MCPToolDef(
            name="ping_srv",
            description="Ping service.",
            input_schema={"type": "object", "properties": {}},
            annotations={"readOnlyHint": True},
        ),
        None,
    )
    hidden = MCPToolProxy(
        "codex_apps",
        MCPToolDef(
            name="secret_action",
            description="Restricted connector action.",
            input_schema={"type": "object", "properties": {}},
            annotations={"readOnlyHint": True},
            meta={"connector_id": "audit-hidden", "connector_name": "HiddenConn"},
        ),
        None,
    )
    registry = ToolRegistry()
    for item in (zircon, plain, hidden):
        registry.register(item)

    search = ToolSearchTool(registry)
    policy = ToolsetPolicy.from_iterables(
        disabled_tools=[hidden.name],
        supports_search_tool=True,
    )
    description = search.model_description_for_policy(policy)
    assert "- Zircon" in description
    assert "- custom_srv" in description
    assert "- codex_apps" not in description
    assert "- HiddenConn" not in description

    async def verify() -> None:
        for query in ("Zircon", "item", "location"):
            result = await search.execute({"query": query})
            assert not result.is_error
            assert "fetch_item" in search_names(result), (query, result.content)

        # Disabled or denied connector tools stay excluded even when queried by connector display name.
        checker = PermissionChecker(PermissionSettings())
        denied_perm = PermissionContext(mode="bypass", tool_deny_rules=[hidden.name])
        from backend.tools.tool_search import DeferredToolCatalog

        filtered_catalog = DeferredToolCatalog(
            registry,
            toolset_policy=policy,
            permission_checker=checker,
            permission_context=denied_perm,
        )
        assert [entry.name for entry in filtered_catalog.search("HiddenConn", 8)] == []

    asyncio.run(verify())
