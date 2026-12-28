"""Source web exposure follows the active model, never retired search credentials."""
from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from types import SimpleNamespace

import httpx
import pytest

from backend.agent.tool_execution import toolset_policy_guard_reason
from backend.agent.tool_schema_derivation import effective_toolset_policy
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, AgentSettings, LLMSettings
from backend.feature_flags import FeatureFlags
from backend.llm.base import ToolCallEvent
from backend.llm.openai_adapter import OpenAIAdapter
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services.tool_registry_factory import build_tool_registry
from backend.tests.code_execution.test_code_execution import ScriptModel, run_model
from backend.tests.web.test_source_web_search_chain import config_and_model
from backend.tools.tool_search import ToolSearchTool
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy


def policy(registry, config, definition=None, *, mode="direct"):
    return effective_toolset_policy(
        base_policy=ToolsetPolicy.default(), tool_registry=registry, disabled_tools=set(),
        requires_explicit_workspace=False, workspace_root=None, permission_mode="bypass",
        tool_mode=mode, config_snapshot=config, model_name=config.llm.model, model_info=definition,
    )


@pytest.fixture
def search_case(tmp_path):
    config, definition = config_and_model(provider="custom", declared=False)
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"),
        config=config, workspace_root=tmp_path, mcp_manager=None)
    return registry.get_tool("web__run"), registry, config, definition


@pytest.mark.parametrize("mode", ["direct", "code_mode", "code_mode_only"])
def test_unconfigured_search_is_absent_from_schema_nested_directory_discovery_and_guard(search_case, mode):
    search, registry, config, definition = search_case
    active = policy(registry, config, definition, mode=mode)
    schemas = registry.get_schemas(toolset_policy=active)
    assert "web__run" not in {item["function"]["name"] for item in schemas}
    assert "tools.web__run(" not in json.dumps(schemas)
    view = registry.get_schema_view("web__run", toolset_policy=active)
    assert view.exposure == "hidden" and not view.code_mode_available
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), tool_registry=registry,
        metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: active})
    found = asyncio.run(ToolSearchTool(registry).execute({"query": "web__run"}, context))
    assert found.tool_search_output == []
    reason = toolset_policy_guard_reason(
        ToolCallEvent(id="fabricated-search", name="web__run", arguments={"search_query": [{"q": "weather"}]}),
        registry, context)
    assert reason and "web__run" in reason
    assert registry.get_tool("web__run") is search
    assert registry.get_tool("web_search") is None

    available_config, available_definition = config_and_model(lite=True)
    available = policy(registry, available_config, available_definition, mode=mode)
    restored = registry.get_schema_view("web__run", toolset_policy=available)
    assert restored.schema_available
    assert restored.code_mode_available is (mode != "direct")
    assert not active.is_available(registry.get_tool_spec("web__run"))
    assert available.hosted_web_search_tool is None


@pytest.mark.parametrize("mode", ["direct", "code_mode", "code_mode_only"])
def test_retired_tavily_credential_cannot_add_a_tool_or_change_native_source_policy(search_case, monkeypatch, mode):
    _, registry, config, definition = search_case
    before = policy(registry, config, definition, mode=mode)
    monkeypatch.setenv("TAVILY_API_KEY", "fixture-retired-search-key")
    after = policy(registry, config, definition, mode=mode)
    assert registry.get_tool("web_search") is None
    assert not before.is_available(registry.get_tool_spec("web__run"))
    assert not after.is_available(registry.get_tool_spec("web__run"))
    assert after.hosted_web_search_tool is None
    assert registry.get_schemas(toolset_policy=before) == registry.get_schemas(toolset_policy=after)


@pytest.mark.parametrize("mode", ["direct", "code_mode", "code_mode_only"])
def test_warm_search_schema_and_fork_follow_source_snapshot_transitions(search_case, mode):
    _, registry, _, _ = search_case
    hosted_config, hosted_definition = config_and_model()
    native_config, native_definition = config_and_model(lite=True)
    disabled_config, disabled_definition = config_and_model(lite=True, mode="disabled")
    for target in (registry, registry.fork()):
        hosted = policy(target, hosted_config, hosted_definition, mode=mode)
        native = policy(target, native_config, native_definition, mode=mode)
        disabled = policy(target, disabled_config, disabled_definition, mode=mode)
        assert not target.get_schema_view("web__run", toolset_policy=hosted).schema_available
        assert hosted.hosted_web_search_tool["type"] == "web_search"
        assert target.get_schema_view("web__run", toolset_policy=native).schema_available
        assert native.hosted_web_search_tool is None
        assert not target.get_schema_view("web__run", toolset_policy=disabled).schema_available
        assert disabled.hosted_web_search_tool is None
        assert not target.get_schema_view("web__run", toolset_policy=hosted).schema_available
        assert "web_search" not in target.list_tools()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["direct", "code_mode_only"])
async def test_native_source_executes_from_issuing_model_in_direct_and_code_modes(tmp_path, mode):
    config, definition = config_and_model(lite=True)
    definition = replace(definition, tool_mode=mode)
    config = replace(config, llm=replace(config.llm, tool_mode=mode))
    requests = []
    commands = {"search_query": [{"q": "Current news"}]}
    client = httpx.AsyncClient(transport=httpx.MockTransport(lambda request: (
        requests.append(request), httpx.Response(200, json={"output": "Observed source"}))[1]))
    adapter = OpenAIAdapter(config.llm, http_client=client)
    model = ScriptModel('text(await tools.web__run({search_query:[{q:"Current news"}]}));',
        exec_name="exec", wait_name="wait",
        first_call=ToolCallEvent("direct-search", "web__run", commands) if mode == "direct" else None)
    model._settings = config.llm
    model.standalone_web_search = adapter.standalone_web_search
    try:
        state, _, _, events, _ = await run_model(tmp_path, model, model_info=definition, canonical_registry=True)
    finally:
        await adapter.aclose()
        await client.aclose()
    assert state.terminal_status == "completed", model.reports
    assert len(requests) == 1 and requests[0].url.path == "/v1/alpha/search"
    assert requests[0].headers["authorization"] == "Bearer active-provider-key"
    assert json.loads(requests[0].content)["commands"] == commands
    names = model.visible_tool_names[0]
    assert "web_search" not in names and "tool_exec" not in names
    assert ("web__run" in names) is (mode == "direct")
    assert ("exec" in names) is (mode == "code_mode_only")
    results = [event.data for event in events if event.type == "tool_result" and "native_web_search" in event.data]
    assert len(results) == 1 and results[0]["status"] == "success"
    assert results[0]["provider"] == "openai"


@pytest.mark.parametrize("wire,url,declared,hosted", [
    ("responses", "https://api.openai.com/v1", None, True),
    ("responses", "https://gateway.invalid/v1", None, False),
    ("responses", "https://gateway.invalid/v1", True, True),
    ("chat", "https://api.openai.com/v1", True, False),
    ("anthropic", "https://api.anthropic.com", None, False),
])
def test_idle_catalog_uses_captured_wire_contract_without_instantiating_a_model(search_case, wire, url, declared, hosted):
    from backend.ws.handler import WebSocketSession

    _, registry, _, _ = search_case
    settings = LLMSettings(api_key="fixture", provider="custom", model="selected", tool_mode="direct",
        wire_api=wire, base_url=url, supports_hosted_web_search=declared)
    session = SimpleNamespace(
        run_manager=SimpleNamespace(context_for=lambda _: None), active_conversation_id="conversation",
        _extension_runtime_states={}, _model_runtime_for_conversation=lambda _: None,
        provider="custom", selected_model="selected",
        config=AppConfig(llm=settings, agent=AgentSettings(code_mode_only=False)),
        session_lifecycle=SimpleNamespace(current_workspace_root=lambda: None),
        permission_context=PermissionContext(mode="bypass"),
        _llm_selection_payload=lambda: pytest.fail("source policy attempted a retired search selection"),
    )
    active = WebSocketSession.runtime_toolset_policy(session, registry)
    assert not active.is_available(registry.get_tool_spec("web__run"))
    assert bool(active.hosted_web_search_tool) is hosted
    assert registry.get_tool("web_search") is None


@pytest.mark.asyncio
async def test_each_provider_step_uses_its_actual_model_and_restores_search_when_switching(search_case, tmp_path, monkeypatch):
    from backend.tests.models.test_model_execution_ownership import Model, execute, setup

    search, _, _, _ = search_case
    fixture = None
    parent_snapshot = None
    parent_policy = None
    selections = []

    async def behavior(model, messages):
        nonlocal parent_policy
        selections.append(model._settings.model)
        active = fixture.owner.toolset_policy
        if len(selections) == 1:
            assert "web__run" not in model.tool_names[-1]
            parent_policy = active
            child_settings = replace(model._settings, model="model-b", supports_standalone_web_search=True,
                supports_hosted_web_search=True)
            child = Model(child_settings, behavior)
            fixture.owner.model_execution = replace(parent_snapshot, model="model-b", llm=child,
                model_info=parent_snapshot.model_runtime.get_model("custom", "model-b"),
                config=replace(parent_snapshot.config, llm=child_settings))
            return ToolCallEvent(id="model-switch", name="inspect_model", arguments={})
        if len(selections) == 2:
            assert "web__run" in model.tool_names[-1]
            assert active.is_available(fixture.session.tool_registry.get_tool_spec("web__run"))
            assert not parent_policy.is_available(fixture.session.tool_registry.get_tool_spec("web__run"))
            assert active.hosted_web_search_tool is None
            fixture.owner.model_execution = parent_snapshot
            return ToolCallEvent(id="model-return", name="inspect_model", arguments={})
        assert "web__run" not in model.tool_names[-1]
        return None

    fixture = setup(tmp_path, monkeypatch, behavior, extra_tools=[search])
    settings = replace(fixture.config.llm, wire_api="responses", supports_hosted_web_search=False)
    config = replace(fixture.config, llm=settings,
        feature_flags=FeatureFlags({"step_model_switching": True, "standalone_web_search": True}))
    fixture.owner.model_execution.llm._settings = settings
    fixture.owner.model_execution = replace(fixture.owner.model_execution, config=config)
    parent_snapshot = fixture.owner.model_execution
    await execute(fixture, tmp_path)
    assert selections == ["model-a", "model-b", "model-a"]
    assert "web__run" not in fixture.owner.session_toolset_policy.disabled_tools
    assert fixture.session.tool_registry.get_tool("web__run") is search
