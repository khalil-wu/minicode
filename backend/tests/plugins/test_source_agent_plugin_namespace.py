"""Manifest format reaches admitted MCP descriptions and actual provider requests."""
from __future__ import annotations

import json
import sys
from dataclasses import replace
from pathlib import Path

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
from backend.mcp.manager import MCPServerManager, _mcp_server_identity, _same_connection_config
from backend.mcp.registry import MCPToolProxy
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.services.tool_registry_factory import build_tool_registry
from backend.tests.mcp.test_agent_plugin_mcp_contract import isolated_plugins, write_plugin, write_mcp
from backend.tests.harness.test_harness_native_tool_protocol import completed
from backend.tests.prompting.test_source_prompt_namespace_chain import PEER
from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint
from backend.tools.schema import code_mode_tool_description, code_mode_tool_name
from backend.tools.tool_search import DeferredToolCatalog, _loadable_tools
from backend.tools.toolsets import SESSION_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy

# The final CJK character straddles the byte boundary; its prefix must not leak.
DESCRIPTION = "SOURCE_AGENT_PLUGIN_NAMESPACE " + "x" * 969 + "中文TAIL_MUST_BE_EXCLUDED"
EXPECTED = "SOURCE_AGENT_PLUGIN_NAMESPACE " + "x" * 969
assert len(EXPECTED.encode()) == 999
TOOL_EXPECTED = "  SOURCE_AGENT_PLUGIN_TOOL ".ljust(999, "y")
TOOL_DESCRIPTION = TOOL_EXPECTED + "中文TOOL_TAIL_SEARCH_ONLY"


async def _installed_manager(work: Path, isolated_plugins, *, agent_plugin: bool, description=DESCRIPTION,
    tool_description="Read a fixture object.", peer_source=PEER):
    stack, install = isolated_plugins
    root = write_plugin(work, "namespace-contract", legacy=not agent_plugin)
    peer = root / "peer.py"
    peer.write_text(peer_source.replace(repr("SOURCE_MCP_NAMESPACE_DESCRIPTION 中文\nRetain the source namespace description."), repr(description))
        .replace(repr("Read a fixture object."), repr(tool_description)))
    if agent_plugin:
        write_mcp(root, {"worker": {"type": "stdio", "command": "python",
            "args": ["-I", "-S", "-u", "${PLUGIN_ROOT}/peer.py"]}})
    else:
        manifest = root / ".minicode-plugin/plugin.json"
        payload = json.loads(manifest.read_text())
        payload["mcp_servers"] = {"worker": {"transport": "stdio", "command": sys.executable,
            "args": ["-I", "-S", "-u", str(peer)]}}
        manifest.write_text(json.dumps(payload))
    await install(root)
    manager = MCPServerManager(work / "absent.json", workspace_root=work, runtime_configs=(),
        feature_flags=FeatureFlags({"mcp_roots": False, "mcp_elicitation": False}))
    server, = manager._load_plugin_configs(config_stack=stack())
    assert server.agent_plugin is agent_plugin
    await manager.start_server(server)
    assert manager.get_client(server.name).connected
    return manager, server


@pytest.mark.asyncio
@pytest.mark.parametrize("agent_plugin,mode", [(True, "direct"), (True, "code_mode_only"), (False, "direct")])
async def test_manifest_to_stdio_catalog_search_code_mode_and_real_http(tmp_path, isolated_plugins, agent_plugin, mode):
    manager, server = await _installed_manager(tmp_path, isolated_plugins, agent_plugin=agent_plugin,
        tool_description=TOOL_DESCRIPTION)
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    expected = EXPECTED if agent_plugin else DESCRIPTION
    # rmcp_client.rs annotates the trimmed description before the later
    # Agent Plugin 1,000-byte limit. Removing its two leading spaces lets
    # the first complete CJK character fit exactly at that boundary.
    annotated_tool = TOOL_DESCRIPTION.strip() + ". This tool is part of plugin `namespace-contract`."
    expected_tool = TOOL_EXPECTED.lstrip() + "中" if agent_plugin else annotated_tool
    nested = mode == "code_mode_only"
    adapter = session = None
    try:
        proxy = MCPToolProxy(server.name, manager.get_all_tools()[server.name][0], manager, manager=manager)
        assert proxy.model_schema().namespace_description == expected
        assert proxy.model_schema().description == expected_tool
        assert proxy.model_description() == expected_tool
        # Source search keeps the complete original tool description, while
        # the model-facing tool definition has the Agent Plugin byte limit.
        assert "TOOL_TAIL_SEARCH_ONLY" in proxy.search_hint
        assert proxy.approval_snapshot()["tool_description"] == annotated_tool
        assert manager.get_all_tools()[server.name][0].description == TOOL_DESCRIPTION
        schema = proxy.model_schema().to_openai_tool()
        assert code_mode_tool_description(schema, tool_description_first=False).startswith(expected + "\n\n")
        # Namespace format is an admitted contract component, not inferred from
        # a plugin-like name or accepted from tool metadata on a plain server.
        changed = replace(server, agent_plugin=not agent_plugin)
        assert _mcp_server_identity(server) != _mcp_server_identity(changed)
        assert not _same_connection_config(server, changed)
        server.agent_plugin = not agent_plugin
        assert proxy.model_schema().namespace_description == expected
        assert proxy.model_schema().description == expected_tool
        server.agent_plugin = agent_plugin
        responses = None
        if nested:
            script = f"const t=ALL_TOOLS.find(t=>t.name==={json.dumps(code_mode_tool_name(schema))});text(t.description);text(await tools.tool_search({{query:'TOOL_TAIL_SEARCH_ONLY'}}));"
            responses = [[completed([{"type": "custom_tool_call", "id": "namespace-code", "call_id": "namespace-code",
                "name": "exec", "input": script, "status": "completed"}])],
                [completed([{"type": "message", "role": "assistant", "phase": "final_answer",
                    "content": [{"type": "output_text", "text": "Done."}]}])]]
        with RateEndpoint(root=tmp_path / "http", responses=responses) as endpoint:
            settings = LLMSettings(api_key="fixture", provider="openai", model="fixture-model", base_url=endpoint.url,
                wire_api="responses", proxy_mode="direct", responses_websocket=False,
                supports_custom_tools=True, supports_search_tool=nested, tool_mode=mode)
            config = AppConfig(llm=settings, permissions=PermissionSettings(require_confirm=[]),
                feature_flags=FeatureFlags({"code_mode_tool_search": True}))
            registry = build_tool_registry(artifacts, workspace_root=tmp_path, config=config, mcp_manager=manager)
            policy = ToolsetPolicy.default()
            search_policy = ToolsetPolicy(supports_search_tool=True)
            catalog = DeferredToolCatalog(registry, toolset_policy=search_policy)
            namespaces = _loadable_tools(registry, catalog.entries(), policy=search_policy, checker=None, permission=None)
            namespace = next(item for item in namespaces if item["name"] == proxy.model_namespace)
            assert namespace["description"] == expected
            assert namespace["tools"][0]["description"] == expected_tool
            assert ("TAIL_MUST_BE_EXCLUDED" not in proxy.search_hint) is agent_plugin
            adapter = OpenAIAdapter(settings)
            session = AgentSession(llm=adapter, tool_registry=registry, artifact_store=artifacts,
                permission_checker=PermissionChecker(config.permissions, tmp_path), agent_settings=config.agent,
                token_budget=config.token_budget)
            admitted = ModelExecutionSnapshot(config=config, llm=adapter, provider="openai", model="fixture-model",
                model_info=ModelDefinition(provider="openai", id="fixture-model", name="Fixture", api="openai-responses",
                    base_url=endpoint.url, supports_custom_tools=True, supports_search_tool=nested, tool_mode=mode))
            state = AgentState(user_message="Inspect the tool catalog.", workspace_root=tmp_path, conversation_id="namespace-format")
            events = [event async for event in QueryEngine().submit(QuerySubmission(user_message=state.user_message,
                session=session, state=state, runtime=AgentLoopSessionContext(workspace_root=tmp_path,
                    permission_context=PermissionContext(mode="bypass"), session_id="namespace-format",
                    metadata={SESSION_TOOLSET_POLICY_METADATA_KEY: policy},
                    run_context=RunContext(mcp_manager=manager, model_execution=admitted))))]
            assert state.terminal_status == "completed", [(event.type, event.data) for event in events]
            assert len(endpoint.requests) == (2 if nested else 1)
            if nested:
                outputs = [item for item in endpoint.requests[-1]["input"] if item.get("type") == "custom_tool_call_output"]
                output = json.dumps(outputs, ensure_ascii=False)
                assert output.count(EXPECTED) >= 2
                assert output.count(expected_tool) >= 2
                assert "TAIL_MUST_BE_EXCLUDED" not in output
                assert "TOOL_TAIL_SEARCH_ONLY" not in output
            else:
                wire = next(item for item in endpoint.requests[-1]["tools"] if item.get("name") == proxy.model_namespace)
                assert wire["description"] == expected
                assert wire["tools"][0]["description"] == expected_tool
            (tmp_path / "result.json").write_text(json.dumps({"agent_plugin": agent_plugin, "mode": mode,
                "namespace": proxy.model_namespace, "expected": expected, "expected_tool": expected_tool,
                "request_count": len(endpoint.requests),
                "terminal": state.terminal_status}, indent=2))
    finally:
        if session is not None:
            await session.aclose()
        if adapter is not None:
            await adapter.aclose()
        await artifacts.aclose()
        await manager.stop_all()


@pytest.mark.asyncio
async def test_agent_plugin_namespace_caps_before_trim_at_utf8_boundary(tmp_path, isolated_plugins):
    manager, server = await _installed_manager(tmp_path, isolated_plugins, agent_plugin=True,
        description=" " * 999 + "中must-not-survive-trim")
    try:
        proxy = MCPToolProxy(server.name, manager.get_all_tools()[server.name][0], manager, manager=manager)
        assert proxy.model_schema().namespace_description == ""
        assert "must-not-survive-trim" not in proxy.search_hint
    finally:
        await manager.stop_all()
