"""Explicit ordinary schema budgets preserve admitted execution and real calls."""
from __future__ import annotations

import json
import sys
from copy import deepcopy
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
from backend.mcp.manager import MCPServerManager
from backend.mcp.registry import MCPToolProxy
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services.tool_registry_factory import build_tool_registry
from backend.tests.mcp.test_agent_plugin_mcp_contract import isolated_plugins  # noqa: F401
from backend.tests.harness.test_harness_native_tool_protocol import completed
from backend.tests.plugins.test_source_agent_plugin_namespace import _installed_manager
from backend.tests.mcp.test_source_mcp_schema_chain import (
    _namespace_tools,
    _peer,
    _text_payloads,
)
from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint
from backend.tools.base import validate_tool_input
from backend.tools.schema import code_mode_tool_name
from backend.tools.source_code_mode import (
    render_tool_declaration,
    runtime_tool_description,
)
from backend.tools.tool_search import DeferredToolCatalog, _loadable_tools
from backend.tools.toolsets import SESSION_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy

DESCRIPTION = "SOURCE_EXPLICIT_SCHEMA_BUDGET"
FIELD_DESCRIPTION = "EXPLICIT_BUDGET_PRESERVES_COMMENT " + "界" * 6000
RAW = {"type": "object", "properties": {"value": {"type": "integer", "minimum": 7,
    "maximum": 9, "description": FIELD_DESCRIPTION}}, "required": ["value"],
    "additionalProperties": False, "examples": [{"value": 8}]}
SMALL_MODEL = {"type": "object", "properties": {"value": {"type": "integer"}},
    "required": ["value"], "additionalProperties": False}
LARGE_MODEL = deepcopy(SMALL_MODEL)
LARGE_MODEL["properties"]["value"]["description"] = FIELD_DESCRIPTION


async def _manager(work, isolated_plugins, *, agent_plugin, budget, raw_schema=RAW):
    definition = {"name": "bounded", "description": DESCRIPTION,
        "inputSchema": deepcopy(raw_schema), "annotations": {"readOnlyHint": True}}
    log = work / "stdio-calls.jsonl"
    peer = _peer([definition], log)
    if agent_plugin:
        manager, server = await _installed_manager(work, isolated_plugins, agent_plugin=True,
            peer_source=peer)
        # create_tool_spec's Agent branch ignores even an admitted non-None
        # config budget; the manifest format remains the source of that branch.
        await manager.stop_server(server.name)
        server = replace(server, tool_input_schema_max_bytes=budget)
    else:
        peer_path = work / "peer.py"
        peer_path.write_text(peer)
        config_path = work / "mcp.json"
        entry = {"transport": "stdio", "command": sys.executable, "args": ["-I", "-S", "-u", str(peer_path)]}
        if budget is not None:
            entry["tool_input_schema_max_bytes"] = budget
        config_path.write_text(json.dumps({"servers": {"ordinary": entry}}))
        manager = MCPServerManager(config_path, workspace_root=work, runtime_configs=(),
            feature_flags=FeatureFlags({"mcp_roots": False, "mcp_elicitation": False}))
        server, = manager._load_local_configs()
        assert server.config_path == str(config_path)
        assert server.tool_input_schema_max_bytes == budget
    await manager.start_server(server)
    assert manager.get_client(server.name).connected
    return manager, server, log


@pytest.mark.asyncio
@pytest.mark.parametrize("agent_plugin,budget", [(False, None), (False, 512), (False, 30000), (True, 30000)],
    ids=["ordinary-default", "ordinary-small", "ordinary-large", "agent-ignores-explicit"])
@pytest.mark.parametrize("route", ["direct", "deferred", "code-mode"])
async def test_explicit_budget_config_catalog_raw_contract_http_search_and_code_mode(
    tmp_path, isolated_plugins, agent_plugin, budget, route,
):
    manager, server, call_log = await _manager(tmp_path, isolated_plugins,
        agent_plugin=agent_plugin, budget=budget)
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    adapter = session = None
    nested = route == "code-mode"
    search = route != "direct"
    mode = "code_mode_only" if nested else "direct"
    expected = LARGE_MODEL if not agent_plugin and budget == 30000 else SMALL_MODEL
    expected_budget = None if agent_plugin else budget
    responses = []
    args = {"value": 8}
    try:
        with RateEndpoint(root=tmp_path / "http", responses=responses) as endpoint:
            settings = LLMSettings(api_key="fixture", provider="openai", model="fixture-model", base_url=endpoint.url,
                wire_api="responses", proxy_mode="direct", responses_websocket=False,
                supports_custom_tools=True, supports_search_tool=search, tool_mode=mode)
            config = AppConfig(llm=settings, permissions=PermissionSettings(require_confirm=[]),
                feature_flags=FeatureFlags({"code_mode_tool_search": True}))
            registry = build_tool_registry(artifacts, workspace_root=tmp_path, config=config, mcp_manager=manager)
            proxy, = [tool for tool in registry.get_tools() if isinstance(tool, MCPToolProxy)]
            assert manager.get_all_tools()[server.name][0].input_schema == RAW
            assert proxy.get_schema().parameters == proxy.get_execution_schema().parameters == RAW
            assert validate_tool_input(proxy, {"value": 6}) == "value: 6 is less than the minimum of 7"
            assert not validate_tool_input(proxy, dict(args))
            projected = proxy.model_schema()
            assert projected.parameters == expected
            assert projected.mcp_input_schema_max_bytes == expected_budget
            assert projected.with_description("Changed description").mcp_input_schema_max_bytes == expected_budget
            expected_description = DESCRIPTION + (". This tool is part of plugin `namespace-contract`." if agent_plugin else "")
            assert proxy.approval_snapshot()["tool_description"] == expected_description
            # A mutation to the source object cannot alter this admitted
            # projection's cache or its private rendering metadata.
            server.tool_input_schema_max_bytes = 1
            assert proxy.model_schema().parameters == expected
            assert proxy.model_schema().mcp_input_schema_max_bytes == expected_budget
            server.tool_input_schema_max_bytes = budget
            projected.parameters.clear()
            assert proxy.model_schema().parameters == expected
            schema = proxy.model_schema().to_openai_tool()
            public_name = code_mode_tool_name(schema)
            policy = ToolsetPolicy(supports_search_tool=True)
            loaded = _loadable_tools(registry, DeferredToolCatalog(registry, toolset_policy=policy).entries(),
                policy=policy, checker=None, permission=None)
            assert _namespace_tools(loaded, proxy.model_namespace) == {"bounded": expected}
            assert "mcp_input_schema_max_bytes" not in json.dumps(loaded)
            rendered = runtime_tool_description(schema, policy)
            if expected is LARGE_MODEL:
                assert FIELD_DESCRIPTION in rendered and "value: number;" in rendered
                unbudgeted = deepcopy(schema)
                unbudgeted["_minicode_namespace"].pop("mcp_input_schema_max_bytes")
                assert "args: unknown" in render_tool_declaration(unbudgeted)
            else:
                assert "EXPLICIT_BUDGET_PRESERVES_COMMENT" not in rendered
                assert "args: { value: number; }" in rendered
            call = {"type": "function_call", "id": "budget-call", "call_id": "budget-call",
                "name": proxy.model_tool_name, "namespace": proxy.model_namespace,
                "arguments": json.dumps(args), "status": "completed"}
            final = completed([{"type": "message", "role": "assistant", "phase": "final_answer",
                "content": [{"type": "output_text", "text": "Done."}]}])
            if nested:
                script = (f"const directory=ALL_TOOLS.find(t=>t.name==={json.dumps(public_name)}).description;"
                    "const found=await tools.tool_search({query:'SOURCE_EXPLICIT_SCHEMA_BUDGET'});"
                    f"text('BUDGET_EVIDENCE:'+JSON.stringify({{directoryMatchesExpected:directory==={json.dumps(rendered)},"
                    "directoryMatchesSearch:directory===found.tools[0].description,"
                    "descriptionCharacters:directory.length}));"
                    f"text(await tools[{json.dumps(public_name)}]({json.dumps(args)}));")
                responses.extend([[completed([{"type": "custom_tool_call", "id": "budget-code", "call_id": "budget-code",
                    "name": "exec", "input": script, "status": "completed"}])], [final]])
            elif search:
                responses.extend([[completed([{"type": "function_call", "id": "budget-search", "call_id": "budget-search",
                    "name": "tool_search", "arguments": '{"query":"SOURCE_EXPLICIT_SCHEMA_BUDGET"}', "status": "completed"}])],
                    [completed([call])], [final]])
            else:
                responses.extend([[completed([call])], [final]])
            adapter = OpenAIAdapter(settings)
            session = AgentSession(llm=adapter, tool_registry=registry, artifact_store=artifacts,
                permission_checker=PermissionChecker(config.permissions, tmp_path), agent_settings=config.agent,
                token_budget=config.token_budget)
            admitted = ModelExecutionSnapshot(config=config, llm=adapter, provider="openai", model="fixture-model",
                model_info=ModelDefinition(provider="openai", id="fixture-model", name="Fixture", api="openai-responses",
                    base_url=endpoint.url, supports_custom_tools=True, supports_search_tool=search, tool_mode=mode))
            state = AgentState(user_message="Inspect SOURCE_EXPLICIT_SCHEMA_BUDGET and call bounded with value 8.",
                workspace_root=tmp_path, conversation_id="source-explicit-budget")
            events = [event async for event in QueryEngine().submit(QuerySubmission(user_message=state.user_message,
                session=session, state=state, runtime=AgentLoopSessionContext(workspace_root=tmp_path,
                    permission_context=PermissionContext(mode="bypass"), session_id="source-explicit-budget",
                    metadata={SESSION_TOOLSET_POLICY_METADATA_KEY: ToolsetPolicy.default()},
                    run_context=RunContext(mcp_manager=manager, model_execution=admitted))))]
            assert state.terminal_status == "completed", [(event.type, event.data) for event in events]
            calls = [json.loads(line) for line in call_log.read_text().splitlines()]
            assert len(calls) == 1 and calls[0]["arguments"] == args and calls[0]["name"] == "bounded"
            assert len(endpoint.requests) == (3 if route == "deferred" else 2)
            assert all("mcp_input_schema_max_bytes" not in json.dumps(request["tools"]) for request in endpoint.requests)
            if nested:
                texts = list(_text_payloads(endpoint.requests[-1]["input"]))
                evidence = json.loads(next(text.removeprefix("BUDGET_EVIDENCE:") for text in texts if text.startswith("BUDGET_EVIDENCE:")))
                assert evidence == {"directoryMatchesExpected": True, "directoryMatchesSearch": True,
                    "descriptionCharacters": len(rendered)}
                (tmp_path / "code-mode-evidence.json").write_text(json.dumps(evidence, indent=2))
            else:
                assert _namespace_tools(endpoint.requests[1 if search else 0]["tools"], proxy.model_namespace) == {"bounded": expected}
            assert proxy.get_execution_schema().parameters == RAW
            (tmp_path / "result.json").write_text(json.dumps({"route": route, "agent_plugin": agent_plugin,
                "configured_budget": budget, "admitted_model_budget": expected_budget,
                "terminal": state.terminal_status, "requests": len(endpoint.requests), "stdio_calls": len(calls),
                "raw_contract_preserved": True, "model_description_retained": expected is LARGE_MODEL,
                "code_mode_description_bytes": len(rendered.encode())}, indent=2))
    finally:
        if session is not None:
            await session.aclose()
        if adapter is not None:
            await adapter.aclose()
        await artifacts.aclose()
        await manager.stop_all()


@pytest.mark.asyncio
@pytest.mark.parametrize("size", [511, 512, 513])
async def test_explicit_budget_utf8_boundary_uses_normalized_schema_size(tmp_path, isolated_plugins, size):
    raw = deepcopy(SMALL_MODEL)
    raw["properties"]["value"]["description"] = ""
    remaining = size - len(json.dumps(raw, ensure_ascii=False, separators=(",", ":")).encode())
    raw["properties"]["value"]["description"] = "界" * (remaining // 3) + "x" * (remaining % 3)
    # Independent compact JSON oracle: source compaction stops at <= the
    # threshold and strips the description only when it is strictly larger.
    assert len(json.dumps(raw, ensure_ascii=False, separators=(",", ":")).encode()) == size
    manager, server, _log = await _manager(tmp_path, isolated_plugins,
        agent_plugin=False, budget=512, raw_schema=raw)
    try:
        tool, = manager.get_all_tools()[server.name]
        proxy = MCPToolProxy(server.name, tool, manager, manager=manager)
        assert tool.input_schema == proxy.get_execution_schema().parameters == raw
        assert proxy.model_schema().parameters == (raw if size <= 512 else SMALL_MODEL)
        (tmp_path / "result.json").write_text(json.dumps({"configured_budget": 512,
            "normalized_schema_bytes": size, "model_description_retained": size <= 512,
            "raw_contract_preserved": True}, indent=2))
    finally:
        await manager.stop_all()


@pytest.mark.asyncio
async def test_explicit_budget_is_best_effort_for_irreducible_schema(tmp_path, isolated_plugins):
    key = "界" * 240
    raw = {"type": "object", "properties": {key: {"type": "string"}}, "required": [key],
        "additionalProperties": False}
    manager, server, _log = await _manager(tmp_path, isolated_plugins,
        agent_plugin=False, budget=512, raw_schema=raw)
    try:
        tool, = manager.get_all_tools()[server.name]
        proxy = MCPToolProxy(server.name, tool, manager, manager=manager)
        assert len(json.dumps(raw, ensure_ascii=False, separators=(",", ":")).encode()) > 512
        assert proxy.model_schema().parameters == proxy.get_execution_schema().parameters == raw
        assert proxy.get_spec().exposure != "hidden"
        assert not validate_tool_input(proxy, {key: "irreducible schema still accepts its original argument"})
        (tmp_path / "result.json").write_text(json.dumps({"configured_budget": 512,
            "best_effort_preserves_irreducible_model_schema": True, "raw_contract_preserved": True,
            "hidden": False}, indent=2))
    finally:
        await manager.stop_all()


@pytest.mark.asyncio
async def test_budget_reconfiguration_keeps_admitted_fork_and_raw_catalog(tmp_path, isolated_plugins):
    manager, server, call_log = await _manager(tmp_path, isolated_plugins, agent_plugin=False, budget=30000)
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    try:
        registry = build_tool_registry(artifacts, workspace_root=tmp_path,
            config=AppConfig(llm=LLMSettings(api_key="fixture")), mcp_manager=manager)
        old = registry.fork()
        old_proxy, = [tool for tool in old.get_tools() if isinstance(tool, MCPToolProxy)]
        assert old_proxy.model_schema().parameters == LARGE_MODEL
        client = manager.get_client(server.name)
        changed = replace(server, tool_input_schema_max_bytes=512)
        await manager.start_server(changed)
        # codex-mcp/server.rs excludes publication metadata from live
        # connection identity, so only the handler/model projection changes.
        assert manager.get_client(server.name) is client and client.connected
        registry.mcp_tool_registry.sync()
        current, = [tool for tool in registry.get_tools() if isinstance(tool, MCPToolProxy)]
        assert current is not old_proxy
        assert current.model_schema().parameters == SMALL_MODEL
        assert current.model_schema().mcp_input_schema_max_bytes == 512
        assert old_proxy.model_schema().parameters == LARGE_MODEL
        assert old_proxy.model_schema().mcp_input_schema_max_bytes == 30000
        assert current.get_execution_schema().parameters == old_proxy.get_execution_schema().parameters == RAW
        assert manager.get_all_tools()[server.name][0].input_schema == RAW
        for owner, tool in [(old, old_proxy), (registry, current)]:
            context = ToolExecutionContext(permission=PermissionContext(mode="bypass"),
                workspace_root=tmp_path, artifact_store=artifacts, tool_registry=owner,
                run_context=RunContext(mcp_manager=manager))
            result = await owner.execute(tool.name, {"value": 8}, context=context)
            assert not result.is_error, result.content
        calls = [json.loads(line) for line in call_log.read_text().splitlines()]
        assert len(calls) == 2 and all(item["arguments"] == {"value": 8} for item in calls)
        (tmp_path / "result.json").write_text(json.dumps({"raw_contract_preserved": True,
            "old_model_budget": 30000, "new_model_budget": 512, "old_fork_preserved": True,
            "live_client_preserved": True, "stdio_calls": len(calls)}, indent=2))
    finally:
        await artifacts.aclose()
        await manager.stop_all()
