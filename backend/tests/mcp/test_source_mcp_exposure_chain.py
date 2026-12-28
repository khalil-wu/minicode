"""Source Agent Plugin namespace budgets through publication and real calls."""
from __future__ import annotations

import json
import sys
from dataclasses import replace

import pytest

from backend.agent.loop_session import AgentLoopSessionContext
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings, PermissionSettings
from backend.feature_flags import FeatureFlags
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.provider_contracts import ModelDefinition
from backend.mcp.codex_json_schema import mcp_tool_spec_bytes
from backend.mcp.manager import MCPServerConfig
from backend.mcp.registry import MCPToolProxy
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.services.tool_registry_factory import build_tool_registry
from backend.tests.mcp.test_agent_plugin_mcp_contract import isolated_plugins  # noqa: F401
from backend.tests.harness.test_harness_native_tool_protocol import completed
from backend.tests.plugins.test_source_agent_plugin_namespace import _installed_manager
from backend.tests.mcp.test_source_mcp_schema_chain import _peer, _text_payloads
from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint
from backend.tools.schema import code_mode_tool_name
from backend.tools.tool_search import DeferredToolCatalog, _loadable_tools
from backend.tools.toolsets import SESSION_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy

DESCRIPTION = "SOURCE_EXPOSURE_CHAIN"
NAMESPACE = "mcp__plugin_namespace_contract_local_worker"
SIZES = {
    "a00_single_over": 8001,
    "a01_single_below": 7999,
    **{f"a{index:02}_single_exact": 8000 for index in range(2, 8)},
    "a08_fill": 7501,
    "a09_total_over": 501,
    "a10_later_fit": 500,
    "a11_after_full": 500,
}
HIDDEN = {"a00_single_over", "a09_total_over", "a11_after_full"}
VISIBLE = set(SIZES) - HIDDEN


def _wire_spec(namespace, name, parameters, *, description=DESCRIPTION, namespace_description=""):
    return {"type": "namespace", "name": namespace, "description": namespace_description, "tools": [
        {"type": "function", "name": name, "description": description, "strict": False, "parameters": parameters}]}


def _bytes(value):
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode())


def _tool_with_spec_bytes(namespace, name, size):
    parameters = {"type": "object", "properties": {"": {"type": "string"}}}
    remaining = size - _bytes(_wire_spec(namespace, name, parameters))
    assert remaining >= 0
    # Multi-byte names test UTF-8 accounting without depending on float spellings.
    key = "界" * (remaining // 3) + "x" * (remaining % 3)
    parameters["properties"] = {key: {"type": "string"}}
    assert _bytes(_wire_spec(namespace, name, parameters)) == size
    return {"name": name, "description": DESCRIPTION, "inputSchema": parameters,
        "annotations": {"readOnlyHint": True}}


def _installed_tool_with_spec_bytes(namespace, name, size):
    # The real installed plugin adds this source provenance before measuring
    # the namespace. Keep every final 8000/64000 boundary assertion intact.
    suffix = ". This tool is part of plugin `namespace-contract`."
    return _tool_with_spec_bytes(namespace, name, size - len(suffix.encode()))


def _mcp_proxies(registry):
    return {tool._tool_def.name: tool for tool in registry.get_tools() if isinstance(tool, MCPToolProxy)}


@pytest.mark.parametrize("target", [7999, 8000, 8001])
def test_full_spec_bytes_include_discriminators_namespace_and_description(target):
    tool = _tool_with_spec_bytes(NAMESPACE, "boundary", target)
    assert mcp_tool_spec_bytes(NAMESPACE, "", "boundary", DESCRIPTION, tool["inputSchema"]) == target
    # The one-tool ResponsesApiTool fits even when the namespace spec does not.
    response_tool = {"name": "boundary", "description": DESCRIPTION, "strict": False, "parameters": tool["inputSchema"]}
    assert _bytes(response_tool) < 8000
    assert mcp_tool_spec_bytes(NAMESPACE, "界", "boundary", DESCRIPTION, tool["inputSchema"]) == target + 3


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["direct", "deferred", "code-mode"])
async def test_source_exposure_budget_real_http_search_code_mode_and_hidden_dispatch(tmp_path, isolated_plugins, route):
    definitions = [_installed_tool_with_spec_bytes(NAMESPACE, name, size) for name, size in reversed(SIZES.items())]
    call_log = tmp_path / "agent-calls.jsonl"
    peer = _peer(definitions, call_log).replace("'Source schema fixture'", "''")
    manager, _server = await _installed_manager(tmp_path, isolated_plugins, agent_plugin=True, peer_source=peer)
    legacy_log = tmp_path / "legacy-calls.jsonl"
    legacy_def = {"name": "legacy_over", "description": DESCRIPTION + " " + "x" * 10000,
        "inputSchema": {"type": "object", "properties": {}}, "annotations": {"readOnlyHint": True}}
    legacy_peer = tmp_path / "legacy-peer.py"
    legacy_peer.write_text(_peer([legacy_def], legacy_log))
    await manager.start_server(MCPServerConfig("legacy", command=sys.executable,
        args=["-I", "-S", "-u", str(legacy_peer)]))
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    adapter = session = None
    nested = route == "code-mode"
    search = route != "direct"
    mode = "code_mode_only" if nested else "direct"
    responses = []
    try:
        with RateEndpoint(root=tmp_path / "http", responses=responses) as endpoint:
            settings = LLMSettings(api_key="fixture", provider="openai", model="fixture-model", base_url=endpoint.url,
                wire_api="responses", proxy_mode="direct", responses_websocket=False,
                supports_custom_tools=True, supports_search_tool=search, tool_mode=mode)
            config = AppConfig(llm=settings, permissions=PermissionSettings(require_confirm=[]),
                feature_flags=FeatureFlags({"code_mode_tool_search": True}))
            registry = build_tool_registry(artifacts, workspace_root=tmp_path, config=config, mcp_manager=manager)
            proxies = _mcp_proxies(registry)
            assert set(proxies) == set(SIZES) | {"legacy_over"}  # Hidden stays registered.
            assert [tool._tool_def.name for tool in registry.get_tools() if getattr(tool, "_agent_plugin", False)] == sorted(SIZES)
            assert sum(SIZES[name] for name in VISIBLE) == 64000
            for name, size in SIZES.items():
                proxy = proxies[name]
                assert proxy.model_spec_bytes() == size
                assert (proxy.get_spec().exposure == "hidden") is (name in HIDDEN)
                assert proxy.is_concurrency_safe({}) is (name not in HIDDEN)
                assert proxy.model_schema().parameters == proxy.get_schema().parameters
            assert proxies["legacy_over"].model_spec_bytes() > 8000
            assert proxies["legacy_over"].get_spec().exposure != "hidden"
            visible_runtime = {proxies[name].name for name in VISIBLE | {"legacy_over"}}
            search_policy = ToolsetPolicy(supports_search_tool=True)
            entries = DeferredToolCatalog(registry, toolset_policy=search_policy).entries()
            assert {entry.name for entry in entries if entry.name in {p.name for p in proxies.values()}} == visible_runtime
            loaded = _loadable_tools(registry, entries, policy=search_policy, checker=None, permission=None)
            assert {tool["name"] for item in loaded for tool in item["tools"] if item["name"] == NAMESPACE} == VISIBLE
            strict = replace(search_policy, code_mode_enabled=True, code_mode_only=True, strict_third_party=True)
            assert all(not strict.is_available(proxies[name].get_spec()) for name in HIDDEN)

            hidden = proxies["a00_single_over"]
            hidden_key = next(iter(hidden.get_schema().parameters["properties"]))
            hidden_args = {hidden_key: "registered hidden dispatch"}
            call = {"type": "function_call", "id": "hidden-call", "call_id": "hidden-call",
                "name": hidden.model_tool_name, "namespace": hidden.model_namespace,
                "arguments": json.dumps(hidden_args), "status": "completed"}
            finished = completed([{"type": "message", "role": "assistant", "phase": "final_answer",
                "content": [{"type": "output_text", "text": "Done."}]}])
            if nested:
                public_visible = {code_mode_tool_name(proxies[name].model_schema().to_openai_tool()) for name in VISIBLE | {"legacy_over"}}
                public_hidden = code_mode_tool_name(hidden.model_schema().to_openai_tool())
                visible = proxies["a10_later_fit"]
                visible_public = code_mode_tool_name(visible.model_schema().to_openai_tool())
                script = ("text('EXPOSURE_DIRECTORY:'+JSON.stringify(ALL_TOOLS.filter(t=>t.description.includes('SOURCE_EXPOSURE_CHAIN')).map(t=>t.name)));"
                    "text('EXPOSURE_SEARCH:'+JSON.stringify((await tools.tool_search({query:'SOURCE_EXPOSURE_CHAIN',limit:30})).tools.map(t=>t.name)));"
                    f"text('HIDDEN_MEMBER:'+typeof tools[{json.dumps(public_hidden)}]);"
                    f"text(await tools[{json.dumps(visible_public)}]({{}}));")
                responses.extend([[completed([{"type": "custom_tool_call", "id": "exposure-code", "call_id": "exposure-code",
                    "name": "exec", "input": script, "status": "completed"}])], [completed([call])], [finished]])
            elif route == "deferred":
                responses.extend([[completed([{"type": "function_call", "id": "exposure-search", "call_id": "exposure-search",
                    "name": "tool_search", "arguments": '{"query":"SOURCE_EXPOSURE_CHAIN","limit":30}', "status": "completed"}])],
                    [completed([call])], [finished]])
            else:
                responses.extend([[completed([call])], [finished]])
            adapter = OpenAIAdapter(settings)
            session = AgentSession(llm=adapter, tool_registry=registry, artifact_store=artifacts,
                permission_checker=PermissionChecker(config.permissions, tmp_path), agent_settings=config.agent,
                token_budget=config.token_budget)
            admitted = ModelExecutionSnapshot(config=config, llm=adapter, provider="openai", model="fixture-model",
                model_info=ModelDefinition(provider="openai", id="fixture-model", name="Fixture", api="openai-responses",
                    base_url=endpoint.url, supports_custom_tools=True, supports_search_tool=search, tool_mode=mode))
            state = AgentState(user_message="Inspect SOURCE_EXPOSURE_CHAIN.", workspace_root=tmp_path, conversation_id="source-exposure")
            events = [event async for event in QueryEngine().submit(QuerySubmission(user_message=state.user_message,
                session=session, state=state, runtime=AgentLoopSessionContext(workspace_root=tmp_path,
                    permission_context=PermissionContext(mode="bypass"), session_id="source-exposure",
                    metadata={SESSION_TOOLSET_POLICY_METADATA_KEY: ToolsetPolicy.default()},
                    run_context=RunContext(mcp_manager=manager, model_execution=admitted))))]
            assert state.terminal_status == "completed", [(event.type, event.data) for event in events]
            calls = [json.loads(line) for line in call_log.read_text().splitlines()]
            hidden_calls = [item for item in calls if item["name"] == hidden.model_tool_name]
            assert len(hidden_calls) == 1 and hidden_calls[0]["arguments"] == hidden_args
            assert len(calls) == (2 if nested else 1)
            if nested:
                texts = list(_text_payloads(endpoint.requests[-1]["input"]))
                actual = json.loads(next(text.removeprefix("EXPOSURE_DIRECTORY:") for text in texts if text.startswith("EXPOSURE_DIRECTORY:")))
                found = json.loads(next(text.removeprefix("EXPOSURE_SEARCH:") for text in texts if text.startswith("EXPOSURE_SEARCH:")))
                assert set(actual) == set(found) == public_visible
                assert "HIDDEN_MEMBER:undefined" in texts
            else:
                wire = endpoint.requests[1 if search else 0]["tools"]
                agent_ns = next(item for item in wire if item.get("name") == NAMESPACE)
                assert {item["name"] for item in agent_ns["tools"]} == VISIBLE
                assert any(item.get("name") == proxies["legacy_over"].model_namespace for item in wire)
            (tmp_path / "result.json").write_text(json.dumps({"route": route, "terminal": state.terminal_status,
                "sizes": SIZES, "hidden": sorted(HIDDEN), "visible": sorted(VISIBLE), "charged_bytes": 64000,
                "requests": len(endpoint.requests), "stdio_calls": len(calls), "hidden_dispatch_calls": len(hidden_calls),
                "legacy_spec_bytes": proxies["legacy_over"].model_spec_bytes()}, indent=2))
    finally:
        if session is not None:
            await session.aclose()
        if adapter is not None:
            await adapter.aclose()
        await artifacts.aclose()
        await manager.stop_all()


@pytest.mark.asyncio
async def test_republication_and_server_removal_recompute_budget_without_mutating_forks(tmp_path, isolated_plugins):
    definitions = [_installed_tool_with_spec_bytes(NAMESPACE, name, size) for name, size in reversed(SIZES.items())]
    manager, server = await _installed_manager(tmp_path, isolated_plugins, agent_plugin=True,
        peer_source=_peer(definitions, tmp_path / "calls.jsonl").replace("'Source schema fixture'", "''"))
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    try:
        registry = build_tool_registry(artifacts, workspace_root=tmp_path,
            config=AppConfig(llm=LLMSettings(api_key="fixture")), mcp_manager=manager)
        bridge = registry.mcp_tool_registry
        old = registry.fork()
        old_proxies = _mcp_proxies(old)
        assert old_proxies["a11_after_full"].get_spec().exposure == "hidden"
        # Original catalog order differs from identity order, and reversing it
        # again must not change exposure or the independently frozen old fork.
        catalog = manager.get_all_tools()[server.name]
        bridge.register_server_tools(server.name, list(reversed(catalog)), manager.get_client(server.name))
        assert {name for name, tool in _mcp_proxies(registry).items() if tool.get_spec().exposure == "hidden"} == HIDDEN
        assert all(_mcp_proxies(registry)[name] is not old_proxies[name] for name in SIZES)

        # A second actual server becomes an Agent Plugin via the already-admitted
        # manifest format. It sorts later and cannot fit the first publication.
        other_peer = tmp_path / "other-peer.py"
        other_peer.write_text(_peer([{"name": "small", "description": DESCRIPTION,
            "inputSchema": {"type": "object", "properties": {}}, "annotations": {"readOnlyHint": True}}],
            tmp_path / "other-calls.jsonl"))
        other = replace(server, name="zz_agent", plugin_server_name="worker", command=sys.executable,
            args=["-I", "-S", "-u", str(other_peer)])
        await manager.start_server(other)
        bridge.register_server_tools(other.name, manager.get_all_tools()[other.name], manager.get_client(other.name))
        assert _mcp_proxies(registry)["small"].get_spec().exposure == "hidden"
        before_removal = registry.fork()
        bridge.unregister_server_tools(server.name)
        current = _mcp_proxies(registry)
        assert set(current) == {"small"}
        assert current["small"].get_spec().exposure == "deferred"
        assert current["small"].is_concurrency_safe({})
        assert _mcp_proxies(before_removal)["small"].get_spec().exposure == "hidden"
        assert old_proxies["a11_after_full"].get_spec().exposure == "hidden"
        # Removing any whole server is a new full calculation, not subtraction
        # from a stale running counter.
        bridge.register_server_tools(server.name, catalog, manager.get_client(server.name))
        assert _mcp_proxies(registry)["small"].get_spec().exposure == "hidden"
        bridge.unregister_server_tools(other.name)
        assert {name for name, tool in _mcp_proxies(registry).items() if tool.get_spec().exposure == "hidden"} == HIDDEN
        assert {name for name, tool in old_proxies.items() if tool.get_spec().exposure == "hidden"} == HIDDEN
        (tmp_path / "result.json").write_text(json.dumps({"reorder_preserved": True, "remove_recomputed": True,
            "readd_recomputed": True, "forks_preserved": True, "hidden": sorted(HIDDEN)}, indent=2))
    finally:
        await artifacts.aclose()
        await manager.stop_all()
