from __future__ import annotations

from dataclasses import replace
import json
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from backend.agent.context import ContextBuilder
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.provider_protocol import build_provider_attempt_metadata
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.tool_execution import _authorize_final_tool_request, _bind_final_tool_request, run_tool_with_timeout, toolset_policy_guard_reason
from backend.agent.tool_schema_derivation import effective_toolset_policy
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.config_requirements import ConfigRequirements
from backend.feature_flags import FeatureFlags
from backend.llm.base import LLMMessage, ToolCallEvent
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.provider_contracts import ModelDefinition
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.sandbox import SandboxPolicy
from backend.services.tool_registry_factory import build_tool_registry
from backend.tests.code_execution.test_code_execution import ScriptModel, run_model
from backend.tools.native_web_search import NativeWebSearchTool, recent_search_input
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy
from backend.version import __version__


def config_and_model(*, standalone=False, lite=False, mode="cached", provider="openai", declared=True, literature=False):
    settings = LLMSettings(provider=provider, model="source-search-model", base_url="https://source.invalid/v1",
        api_key="active-provider-key", wire_api="responses", supports_hosted_web_search=declared,
        default_headers=(("X-Active-Provider", "retained"),), query_params=(("source", "fixture"),))
    config = AppConfig(llm=settings, feature_flags=FeatureFlags({"standalone_web_search": standalone}),
        config_layer_stack=ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file="search.json"),
            {"web_search": mode, "tools": {"web_search": {"filters": {"allowed_domains": ["source.test"]},
                "context_size": "low", "location": {"country": "US"}}}}),)))
    model = ModelDefinition(provider=provider, id=settings.model, name="Source search", api="openai-responses",
        base_url=settings.base_url, input=("text", "image"), truncation_policy={"mode": "tokens", "limit": 1200},
        extra={"use_responses_lite": lite, "experimental_supported_tools": ["literature_search_query"] if literature else []})
    return config, model


def make_policy(registry, config, model, mode="direct", *, permission_mode="confirm"):
    return effective_toolset_policy(base_policy=ToolsetPolicy.default(), tool_registry=registry,
        disabled_tools=set(), requires_explicit_workspace=False, workspace_root=None, permission_mode=permission_mode,
        config_snapshot=config, model_name=model.id, model_info=model, tool_mode=mode)


@pytest.mark.asyncio
@pytest.mark.parametrize("allowed", [None, [], ["cached"], ["indexed"], ["live"]])
@pytest.mark.parametrize("permission_mode", ["confirm", "bypass"])
@pytest.mark.parametrize("standalone", [False, True])
async def test_disabled_managed_search_is_omitted_from_actual_tools_and_responses_payload(tmp_path, allowed, permission_mode, standalone):
    config, model = config_and_model(mode="disabled", standalone=standalone)
    requirements = ConfigRequirements(raw={} if allowed is None else {"allowed_web_search_modes": list(allowed)})
    config = replace(config, config_layer_stack=replace(config.config_layer_stack, requirements=requirements))
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), config=config,
        workspace_root=tmp_path, mcp_manager=None)
    active = make_policy(registry, config, model, permission_mode=permission_mode)
    view = registry.get_schema_view("web__run", toolset_policy=active)
    assert view.schema_available is False
    assert view.code_mode_available is False
    assert active.hosted_web_search_tool is None
    context = ToolExecutionContext(permission=PermissionContext(mode=permission_mode), tool_registry=registry,
        metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: active})
    assert toolset_policy_guard_reason(ToolCallEvent(id="guard", name="web__run", arguments={}), registry, context)
    adapter = OpenAIAdapter(config.llm)
    snapshot = ModelExecutionSnapshot(config=config, llm=adapter, provider=model.provider, model=model.id, model_info=model)
    owner = RunContext(model_execution=snapshot, active_tool_registry=registry, toolset_policy=active)
    metadata = build_provider_attempt_metadata({}, context_builder=ContextBuilder(), run_context=owner, run_record=SimpleNamespace())
    try:
        payload, _, _ = adapter._responses_request_payload([LLMMessage(role="user", content="Answer")],
            registry.get_schemas(toolset_policy=active), metadata)
        assert all(tool.get("type") != "web_search" and tool.get("name") != "web__run" for tool in payload["tools"])
    finally:
        await adapter.aclose()


@pytest.mark.parametrize("mode", ["direct", "code_mode", "code_mode_only"])
@pytest.mark.parametrize("standalone,lite,search_mode,provider,declared,expected,hosted", [
    (False, False, "cached", "openai", True, False, True),
    (True, False, "live", "openai", True, True, False),
    (False, True, "cached", "openai", True, True, False),
    (True, False, "disabled", "openai", True, False, False),
    (True, False, "cached", "openai", False, False, False),
    (True, False, "cached", "custom", True, False, True),
])
def test_factory_source_exposure_and_hosted_search_are_mutually_exclusive(tmp_path, mode,
        standalone, lite, search_mode, provider, declared, expected, hosted):
    config, model = config_and_model(standalone=standalone, lite=lite, mode=search_mode, provider=provider, declared=declared)
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), config=config,
        workspace_root=tmp_path, mcp_manager=None)
    assert "web_search" not in registry.list_tools()
    active = make_policy(registry, config, model, mode)
    view = registry.get_schema_view("web__run", toolset_policy=active)
    assert view.schema_available is expected
    assert view.code_mode_available is (expected and mode != "direct")
    assert bool(active.hosted_web_search_tool) is hosted
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), tool_registry=registry,
        metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: active})
    reason = toolset_policy_guard_reason(ToolCallEvent(id="guard", name="web__run", arguments={}), registry, context)
    assert bool(reason) is (not expected)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["cached", "indexed", "live", "disabled"])
async def test_main_responses_payload_receives_source_hosted_search_from_actual_step_policy(tmp_path, mode):
    config, model = config_and_model(mode=mode)
    adapter = OpenAIAdapter(config.llm)
    snapshot = ModelExecutionSnapshot(config=config, llm=adapter, provider=model.provider, model=model.id, model_info=model)
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), config=config,
        workspace_root=tmp_path, mcp_manager=None)
    active = make_policy(registry, config, model)
    owner = RunContext(model_execution=snapshot, active_tool_registry=registry, toolset_policy=active)
    metadata = build_provider_attempt_metadata({}, context_builder=ContextBuilder(), run_context=owner,
        run_record=SimpleNamespace())
    try:
        payload, _, _ = adapter._responses_request_payload([LLMMessage(role="user", content="Research")],
            registry.get_schemas(toolset_policy=active), metadata)
        searches = [tool for tool in payload["tools"] if tool.get("type") == "web_search"]
        assert len(searches) == int(mode != "disabled")
        if searches:
            assert searches[0] == {"type": "web_search", "external_web_access": mode != "cached",
                **({"indexed_web_access": True} if mode == "indexed" else {}),
                "filters": {"allowed_domains": ["source.test"]}, "search_context_size": "low",
                "user_location": {"type": "approximate", "country": "US"}}
        assert payload["tool_choice"] == "auto"
        assert "web_search" not in json.dumps(payload.get("instructions", ""))
    finally:
        await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("targeted", [False, True])
async def test_real_authorized_native_search_uses_current_provider_route_history_settings_and_model_output(tmp_path, targeted):
    requests = []
    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={"output": "Native source result", "results": {"source": "retained"}})
    config, model = config_and_model(standalone=True, mode="indexed", literature=True)
    config = replace(config, llm=replace(config.llm, reasoning_effort="off",
        responses_api_metadata=(("origin", "configured"), ("misalignment_override", "invalid"))))
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    adapter = OpenAIAdapter(config.llm, http_client=client)
    snapshot = ModelExecutionSnapshot(config=config, llm=adapter, provider=model.provider, model=model.id, model_info=model)
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), config=config,
        workspace_root=tmp_path, mcp_manager=None)
    active = make_policy(registry, config, model)
    builder = ContextBuilder()
    builder._history = [LLMMessage(role="user", content="old", is_user_input=True),
        LLMMessage(role="user", content="previous user", is_user_input=True),
        LLMMessage(role="assistant", content="previous assistant"),
        LLMMessage(role="user", content="environment", content_kind="environment_context"),
        LLMMessage(role="user", content="current user", is_user_input=True),
        LLMMessage(role="assistant", content="current commentary")]
    owner = RunContext(model_execution=snapshot, active_tool_registry=registry, toolset_policy=active,
        context_builder=builder, responses_session_id="source-session")
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass", workspace_root=tmp_path),
        workspace_root=tmp_path, conversation_id="source-conversation", tool_call_id="native-search",
        sandbox_policy=SandboxPolicy.bypass(), tool_registry=registry, model_execution=snapshot,
        run_context=owner, permission_checker=PermissionChecker(config.permissions, tmp_path),
        metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: active, "_source_responses_metadata": {"turn_id": "source-turn", "request_kind": "turn"}})
    override = '{"review_target":{"id":"approved"}}' if targeted else '{"timestamp":1750000000}'
    source = context.metadata["_source_responses_metadata"]
    source.update(origin="client", misalignment_override=override, model="client", reasoning_effort="client",
        agent_name="/root", root_turn_id="root", parent_turn_id="parent", window_id="window", installation_id="installation",
        tool_namespaces_info={"private": {}}, mcp_request_meta="search context", codex_version="client")
    original = dict(source)
    args = {"literature_search_query": [{"q": "source query", "domains": ["primary.test"]}], "response_length": "short"}
    try:
        call = ToolCallEvent(id=context.tool_call_id, name="web__run", arguments=args)
        authorization = await _authorize_final_tool_request(call, tool_registry=registry,
            permission_checker=context.permission_checker, permission_context=context.permission, tool_ctx=context)
        assert not authorization.error and authorization.permission_decision.decision == "allow"
        _bind_final_tool_request(call, authorization.request)
        result = await run_tool_with_timeout(call, registry, context)
        assert not result.is_error, result.content
        assert result.native_tool_output == [{"type": "input_text", "text": "Native source result"}]
        assert result.runtime_metadata["code_mode_result"] == "Native source result"
        assert result.external_context
        assert len(requests) == 1
        request = requests[0]
        assert str(request.url) == "https://source.invalid/v1/alpha/search?source=fixture"
        assert request.headers["authorization"] == "Bearer active-provider-key"
        assert request.headers["x-active-provider"] == "retained"
        assert json.loads(request.headers["x-codex-turn-metadata"]) == {"turn_id": "source-turn", "origin": "configured",
            "model": model.id, "codex_version": __version__, "mcp_request_meta": "search context",
            **({} if targeted else {"misalignment_override": override})}
        assert context.metadata["_source_responses_metadata"] == original
        payload = json.loads(request.content)
        assert payload["id"] == "source-session" and payload["model"] == model.id
        assert payload["commands"] == args and payload["max_output_tokens"] == 1200
        assert payload["settings"]["external_web_access"] == "indexed"
        assert [item["content"][0]["text"] for item in payload["input"]] == ["previous user", "previous assistant", "current user"]
        assert "instructions" not in payload and "tools" not in payload
    finally:
        await adapter.aclose()
        await client.aclose()


def test_source_history_tail_has_shared_assistant_budget_and_excludes_context_and_current_commentary():
    messages = [LLMMessage(role="user", content="previous", is_user_input=True),
        LLMMessage(role="assistant", content="start" + "x" * 5000 + "end"),
        LLMMessage(role="assistant", content="outside exhausted budget"),
        LLMMessage(role="user", content="current", is_user_input=True),
        LLMMessage(role="assistant", content="current commentary")]
    result = recent_search_input(messages)
    assert len(result) == 3
    assert "tokens truncated" in result[1]["content"][0]["text"]
    assert result[-1]["content"][0]["text"] == "current"


@pytest.mark.asyncio
async def test_actual_code_mode_calls_source_namespace_without_auxiliary_model(tmp_path):
    config, definition = config_and_model(lite=True)
    requests = []
    client = httpx.AsyncClient(transport=httpx.MockTransport(lambda request: (
        requests.append(request), httpx.Response(200, json={"output": "source nested result"}))[1]))
    adapter = OpenAIAdapter(config.llm, http_client=client)
    model = ScriptModel('const r = await tools.web.run({search_query:[{q:"native query"}]}); text(r);')
    model._settings = config.llm
    model.standalone_web_search = adapter.standalone_web_search
    try:
        state, _, _, _, _ = await run_model(tmp_path, model, [NativeWebSearchTool()], model_info=definition)
        assert state.terminal_status == "completed", model.reports
        assert len(requests) == 1 and requests[0].url.path == "/v1/alpha/search"
        assert model.reports[-1]["output"] == ["source nested result"]
        assert "tools.web_search(" not in json.dumps(model.visible_tool_descriptions)
    finally:
        await adapter.aclose()
        await client.aclose()
