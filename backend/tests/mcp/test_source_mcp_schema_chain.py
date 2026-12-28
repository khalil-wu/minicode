"""Real plugin manifest → stdio catalog → source schema → HTTP/Code Mode."""
from __future__ import annotations

import json
from copy import deepcopy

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
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.services.tool_registry_factory import build_tool_registry
from backend.tests.mcp.test_agent_plugin_mcp_contract import isolated_plugins  # noqa: F401
from backend.tests.harness.test_harness_native_tool_protocol import completed
from backend.tests.plugins.test_source_agent_plugin_namespace import _installed_manager
from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint
from backend.tools.schema import code_mode_tool_name
from backend.tools.source_code_mode import runtime_tool_description
from backend.tools.tool_search import DeferredToolCatalog, _loadable_tools
from backend.tools.toolsets import SESSION_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy


def _fixtures():
    normalized = {"type": "object", "description": "Keep normalized description", "properties": {
        "nullable": {"type": ["string", "null"]},
        "count": {"type": "integer", "minimum": 1},
        "tag": {"const": "source"},
        "node": {"$ref": "#/$defs/Node"},
    }, "$defs": {
        "Node": {"type": "object", "properties": {"name": {"type": "string"}}},
        "Unused": {"type": "object", "properties": {f"unused_{i}": {"type": "string"} for i in range(1000)}},
    }, "examples": [{"payload": "metadata-is-not-in-the-source-subset" * 1000}]}
    expected = {"type": "object", "description": "Keep normalized description", "properties": {
        "nullable": {"type": ["string", "null"]}, "count": {"type": "integer"},
        "tag": {"type": "string", "enum": ["source"]}, "node": {"$ref": "#/$defs/Node"},
    }, "$defs": {"Node": {"type": "object", "properties": {"name": {"type": "string"}}}}}
    large = {"type": "object", "properties": {f"field_{i:03}": {"type": "string"} for i in range(1024)},
        "additionalProperties": False}
    definitions = [
        {"name": "normalized", "description": "SOURCE_SCHEMA_CHAIN normalized schema", "inputSchema": normalized},
        {"name": "large", "description": "SOURCE_SCHEMA_CHAIN large schema", "inputSchema": large},
        # Draft 4 tuple schemas pass JSON Schema validation but cannot be
        # represented by source types.rs's Option<Box<JsonSchema>> items.
        {"name": "unsupported", "description": "SOURCE_SCHEMA_CHAIN invalid subset", "inputSchema": {
            "$schema": "http://json-schema.org/draft-04/schema#", "type": "object",
            "properties": {"tuple": {"type": "array", "items": [{"type": "string"}]}}}},
    ]
    for tool in definitions:
        tool["annotations"] = {"readOnlyHint": True}
    return definitions, {"normalized": expected, "large": large}


def _peer(definitions, call_log):
    return f'''import json,sys
tools={definitions!r}
for line in sys.stdin:
 request=json.loads(line)
 if 'id' not in request: continue
 method=request['method']
 if method=='initialize':
  result={{'protocolVersion':request['params']['protocolVersion'],'capabilities':{{'tools':{{}}}},'serverInfo':{{'name':'schema-peer','version':'1'}},'instructions':'Source schema fixture'}}
 elif method=='tools/list': result={{'tools':tools}}
 elif method=='tools/call':
  with open({str(call_log)!r},'a') as log: log.write(json.dumps(request['params'])+'\\n')
  result={{'content':[{{'type':'text','text':json.dumps(request['params']['arguments'])}}],'isError':False}}
 elif method=='ping': result={{}}
 else: raise AssertionError(method)
 print(json.dumps({{'jsonrpc':'2.0','id':request['id'],'result':result}}),flush=True)
'''


def _namespace_tools(items, namespace):
    entry = next(item for item in items if item.get("name") == namespace)
    return {tool["name"]: tool["parameters"] for tool in entry["tools"]}


def _text_payloads(value):
    if isinstance(value, dict):
        for key, child in value.items():
            if key == "text" and isinstance(child, str):
                yield child
            else:
                yield from _text_payloads(child)
    elif isinstance(value, list):
        for child in value:
            yield from _text_payloads(child)


@pytest.mark.asyncio
@pytest.mark.parametrize("agent_plugin", [True, False], ids=["agent-plugin", "legacy"])
@pytest.mark.parametrize("route", ["direct", "deferred", "code-mode"])
async def test_source_schema_reaches_real_http_search_and_stdio_execution(tmp_path, isolated_plugins, agent_plugin, route):
    definitions, expected = _fixtures()
    original = deepcopy(definitions)
    call_log = tmp_path / "stdio-calls.jsonl"
    manager, server = await _installed_manager(tmp_path, isolated_plugins, agent_plugin=agent_plugin,
        peer_source=_peer(definitions, call_log))
    if agent_plugin:
        expected["large"] = {"type": "object", "properties": {}, "additionalProperties": True}
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    adapter = session = None
    nested = route == "code-mode"
    search = route != "direct"
    mode = "code_mode_only" if nested else "direct"
    args = {"field_000": "kept by original execution schema"}
    finished = completed([{"type": "message", "role": "assistant", "phase": "final_answer",
        "content": [{"type": "output_text", "text": "Done."}]}])
    endpoint_responses = []
    try:
        with RateEndpoint(root=tmp_path / "http", responses=endpoint_responses) as endpoint:
            settings = LLMSettings(api_key="fixture", provider="openai", model="fixture-model", base_url=endpoint.url,
                wire_api="responses", proxy_mode="direct", responses_websocket=False,
                supports_custom_tools=True, supports_search_tool=search, tool_mode=mode)
            config = AppConfig(llm=settings, permissions=PermissionSettings(require_confirm=[]),
                feature_flags=FeatureFlags({"code_mode_tool_search": True}))
            registry = build_tool_registry(artifacts, workspace_root=tmp_path, config=config, mcp_manager=manager)
            proxies = {tool._tool_def.name: tool for tool in registry.get_tools()
                if getattr(tool, "server_name", None) == server.name}
            assert set(proxies) == {"normalized", "large"}  # only the invalid subset is skipped
            assert manager.get_client(server.name).connected
            assert len(manager.get_all_tools()[server.name]) == 3
            namespace = proxies["large"].model_namespace
            for name, proxy in proxies.items():
                raw = next(item["inputSchema"] for item in original if item["name"] == name)
                assert proxy.get_schema().parameters == raw
                assert proxy.model_schema().parameters == expected[name]
                projected = proxy.model_schema()
                projected.parameters.clear()
                assert proxy.model_schema().parameters == expected[name]
            search_policy = ToolsetPolicy(supports_search_tool=True)
            catalog = DeferredToolCatalog(registry, toolset_policy=search_policy)
            loaded = _loadable_tools(registry, catalog.entries(), policy=search_policy, checker=None, permission=None)
            assert _namespace_tools(loaded, namespace) == expected
            (tmp_path / "deferred-tools.json").write_text(json.dumps(loaded, ensure_ascii=False, indent=2))

            call = {"type": "function_call", "id": "schema-call", "call_id": "schema-call",
                "name": "large", "namespace": namespace, "arguments": json.dumps(args), "status": "completed"}
            responses = [[completed([call])], [finished]]
            if nested:
                public = {name: code_mode_tool_name(proxy.model_schema().to_openai_tool()) for name, proxy in proxies.items()}
                script = (f"const names={json.dumps(list(public.values()))};"
                    "text('SCHEMA_DIRECTORY:'+JSON.stringify(ALL_TOOLS.filter(t=>names.includes(t.name))));"
                    "text('SCHEMA_SEARCH:'+JSON.stringify(await tools.tool_search({query:'SOURCE_SCHEMA_CHAIN'})));"
                    f"text(await tools[{json.dumps(public['large'])}]({json.dumps(args)}));")
                responses[0] = [completed([{"type": "custom_tool_call", "id": "schema-code", "call_id": "schema-code",
                    "name": "exec", "input": script, "status": "completed"}])]
            elif route == "deferred":
                responses.insert(0, [completed([{"type": "function_call", "id": "schema-search", "call_id": "schema-search",
                    "name": "tool_search", "arguments": '{"query":"SOURCE_SCHEMA_CHAIN"}', "status": "completed"}])])
            # The endpoint uses the owned response list when each request arrives.
            endpoint_responses.extend(responses)
            adapter = OpenAIAdapter(settings)
            session = AgentSession(llm=adapter, tool_registry=registry, artifact_store=artifacts,
                permission_checker=PermissionChecker(config.permissions, tmp_path), agent_settings=config.agent,
                token_budget=config.token_budget)
            admitted = ModelExecutionSnapshot(config=config, llm=adapter, provider="openai", model="fixture-model",
                model_info=ModelDefinition(provider="openai", id="fixture-model", name="Fixture", api="openai-responses",
                    base_url=endpoint.url, supports_custom_tools=True, supports_search_tool=search, tool_mode=mode))
            state = AgentState(user_message="Inspect SOURCE_SCHEMA_CHAIN and call the large fixture tool.",
                workspace_root=tmp_path, conversation_id="source-schema")
            events = [event async for event in QueryEngine().submit(QuerySubmission(user_message=state.user_message,
                session=session, state=state, runtime=AgentLoopSessionContext(workspace_root=tmp_path,
                    permission_context=PermissionContext(mode="bypass"), session_id="source-schema",
                    metadata={SESSION_TOOLSET_POLICY_METADATA_KEY: ToolsetPolicy.default()},
                    run_context=RunContext(mcp_manager=manager, model_execution=admitted))))]
            assert state.terminal_status == "completed", [(event.type, event.data) for event in events]
            assert len(endpoint.requests) == (3 if route == "deferred" else 2)
            calls = [json.loads(line) for line in call_log.read_text().splitlines()]
            assert len(calls) == 1 and calls[0]["name"] == "large" and calls[0]["arguments"] == args
            if nested:
                text_items = list(_text_payloads(endpoint.requests[-1]["input"]))
                directory_text = next(text for text in text_items if text.startswith("SCHEMA_DIRECTORY:"))
                directory = json.loads(directory_text.removeprefix("SCHEMA_DIRECTORY:"))
                search_text = next(text for text in text_items if text.startswith("SCHEMA_SEARCH:"))
                search_result = json.loads(search_text.removeprefix("SCHEMA_SEARCH:"))
                actual_descriptions = {item["name"]: item["description"] for item in directory}
                search_descriptions = {item["name"]: item["description"] for item in search_result["tools"]}
                assert actual_descriptions == search_descriptions
                for name, proxy in proxies.items():
                    assert actual_descriptions[public[name]] == runtime_tool_description(
                        proxy.model_schema().to_openai_tool(), search_policy)
                assert "unused_999" not in directory_text and "metadata-is-not-in-the-source-subset" not in directory_text
                normalized_description = actual_descriptions[public["normalized"]]
                assert 'count?: number; node?: { name?: string; }; nullable?: string | null; tag?: "source";' in normalized_description
                large_description = actual_descriptions[public["large"]]
                assert ("args: { [key: string]: unknown; }" if agent_plugin else "args: unknown") in large_description
                (tmp_path / "code-mode-tools.json").write_text(json.dumps(directory, ensure_ascii=False, indent=2))
            else:
                request = endpoint.requests[1 if route == "deferred" else 0]
                assert _namespace_tools(request["tools"], namespace) == expected
                if route == "deferred":
                    assert all(item.get("name") != namespace for item in endpoint.requests[0]["tools"])
            assert definitions == original
            (tmp_path / "result.json").write_text(json.dumps({"agent_plugin": agent_plugin, "route": route,
                "terminal": state.terminal_status, "requests": len(endpoint.requests), "stdio_calls": calls,
                "registered_tools": sorted(proxies), "normalized_parameters": expected,
                "legacy_large_property_count": len(expected["large"]["properties"]),
                "raw_catalog_property_count": len(proxies["large"].get_schema().parameters["properties"])},
                ensure_ascii=False, indent=2))
    finally:
        if session is not None:
            await session.aclose()
        if adapter is not None:
            await adapter.aclose()
        await artifacts.aclose()
        await manager.stop_all()
