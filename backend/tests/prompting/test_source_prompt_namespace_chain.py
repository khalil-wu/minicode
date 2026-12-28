"""Installed desktop rJ and pinned Codex MCP descriptions through real HTTP."""
from __future__ import annotations

import asyncio
import hashlib
import json
import sys
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.agent.codex_prompts import codex_thread_coordination_instructions
from backend.agent.context import ContextBuilder
from backend.agent.loop_session import AgentLoopSessionContext
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings, PermissionSettings
from backend.feature_flags import FeatureFlags
from backend.llm.model_request_policy import ModelRequestPolicy
from backend.llm.provider_contracts import ModelDefinition
from backend.llm.openai_adapter import OpenAIAdapter
from backend.mcp.client import MCPToolDef
from backend.mcp.manager import MCPServerConfig, MCPServerManager
from backend.mcp.registry import MCPToolProxy
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.services.tool_registry_factory import build_tool_registry
from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint
from backend.tests.harness.test_harness_native_tool_protocol import completed
from backend.tools.registry import ToolRegistry
from backend.tools.schema import code_mode_tool_description
from backend.tools.tool_search import DeferredToolCatalog, _loadable_tools
from backend.tools.toolsets import SESSION_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy

NAMESPACE_DESCRIPTION = "SOURCE_MCP_NAMESPACE_DESCRIPTION 中文\nRetain the source namespace description."
PEER = '''import json,sys
for line in sys.stdin:
 request=json.loads(line)
 if 'id' not in request: continue
 method=request['method']
 if method=='initialize':
  result={'protocolVersion':request['params']['protocolVersion'],'capabilities':{'tools':{}},'serverInfo':{'name':'namespace-peer','version':'1'},'instructions':%r}
 elif method=='tools/list':
  result={'tools':[{'name':'read_thread','description':'Read a fixture object.','inputSchema':{'type':'object','properties':{},'additionalProperties':False},'annotations':{'readOnlyHint':True}}]}
 elif method=='ping': result={}
 else: raise AssertionError(method)
 print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':result}),flush=True)
''' % NAMESPACE_DESCRIPTION


def _input_text(request):
    return "\n".join(part.get("text", "") for item in request["input"]
        for part in item.get("content", []) if isinstance(part, dict))


async def run_prompt_request(work, mode, server_name=None, disable=False, lite=False):
    work.mkdir(parents=True, exist_ok=True)
    workspace = work / "workspace"
    workspace.mkdir()
    manager = None
    if server_name:
        peer = work / "peer.py"
        peer.write_text(PEER)
        manager = MCPServerManager(work / "mcp.json", workspace_root=workspace,
            feature_flags=FeatureFlags({"mcp_roots": False, "mcp_elicitation": False}))
        await manager.start_server(MCPServerConfig(server_name, command=sys.executable,
            args=["-I", "-S", "-u", str(peer)], startup_timeout_sec=5,
            default_tools_approval_mode="approve"))
        assert manager.get_client(server_name).connected
    artifacts = ArtifactStore(storage_dir=work / "artifacts")
    nested = mode == "code_mode_only" and server_name is not None and not disable
    responses = None
    if nested:
        code = f"const entry=ALL_TOOLS.find(tool=>tool.name==='mcp__{server_name}__read_thread');text(entry.description);const found=await tools.tool_search({{query:'SOURCE_MCP_NAMESPACE_DESCRIPTION'}});text(found);"
        responses = [
            [completed([{"type": "custom_tool_call", "id": "nested-code", "call_id": "namespace-code", "name": "exec", "input": code, "status": "completed"}])],
            [completed([{"type": "message", "role": "assistant", "phase": "final_answer", "content": [{"type": "output_text", "text": "Done."}]}])],
        ]
    with RateEndpoint(root=work / "http", responses=responses) as endpoint:
        settings = LLMSettings(api_key="fixture", provider="openai", model="fixture-model",
            base_url=endpoint.url, wire_api="responses", proxy_mode="direct", responses_websocket=False,
            supports_custom_tools=True, supports_search_tool=nested, tool_mode=mode)
        config = AppConfig(llm=settings, permissions=PermissionSettings(require_confirm=[]),
            feature_flags=FeatureFlags({"code_mode_tool_search": True}))
        registry = build_tool_registry(artifacts, workspace_root=workspace, config=config, mcp_manager=manager)
        adapter = OpenAIAdapter(settings)
        adapter.apply_model_request_policy(ModelRequestPolicy(model="fixture-model", use_responses_lite=lite))
        session = AgentSession(llm=adapter, tool_registry=registry, artifact_store=artifacts,
            permission_checker=PermissionChecker(config.permissions, workspace), agent_settings=config.agent,
            token_budget=config.token_budget)
        policy = ToolsetPolicy.default()
        if disable:
            proxy = next(tool for tool in registry.get_tools() if getattr(tool, "server_name", None) == server_name)
            policy = policy.with_disabled_tools([proxy.policy_identity])
        admitted = ModelExecutionSnapshot(config=config, llm=adapter, provider="openai", model="fixture-model",
            model_info=ModelDefinition(provider="openai", id="fixture-model", name="Fixture", api="openai-responses",
                base_url=endpoint.url, supports_custom_tools=True, supports_search_tool=nested, tool_mode=mode))
        state = AgentState(user_message="Inspect the fixture tool catalog and return completion.",
            workspace_root=workspace, conversation_id=work.name)
        try:
            events = [event async for event in QueryEngine().submit(QuerySubmission(
                user_message=state.user_message, session=session, state=state,
                runtime=AgentLoopSessionContext(workspace_root=workspace, permission_context=PermissionContext(mode="bypass"),
                    session_id=work.name, metadata={SESSION_TOOLSET_POLICY_METADATA_KEY: policy},
                    run_context=RunContext(mcp_manager=manager, model_execution=admitted))))]
            assert state.terminal_status == "completed", [(event.type, event.data) for event in events]
            assert len(endpoint.requests) == (2 if nested else 1)
            request = endpoint.requests[-1]
            if nested:
                assert "SOURCE_MCP_NAMESPACE_DESCRIPTION" not in _input_text(endpoint.requests[0])
                outputs = [item for item in request["input"] if item.get("type") == "custom_tool_call_output"]
                output = json.dumps(outputs, ensure_ascii=False)
                assert output.count("SOURCE_MCP_NAMESPACE_DESCRIPTION") >= 2, output
            (work / "result.json").write_text(json.dumps({"terminal": state.terminal_status,
                "events": [event.type for event in events]}, indent=2))
            return request
        finally:
            await session.aclose()
            await adapter.aclose()
            await artifacts.aclose()
            if manager is not None:
                await manager.stop_all()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode,server_name,disable,lite", [
    ("direct", None, False, False),
    ("code_mode_only", None, False, False),
    ("direct", "ordinary", False, False),
    ("direct", "codex_app", False, False),
    ("direct", "codex_app", True, False),
    ("code_mode_only", "codex_app", False, True),
    ("code_mode_only", "ordinary", False, True),
    ("code_mode_only", "ordinary", False, False),
    ("code_mode_only", "codex_app", True, True),
])
async def test_real_query_http_uses_source_namespace_and_effective_desktop_gate(
    tmp_path, monkeypatch, mode, server_name, disable, lite,
):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    request = await run_prompt_request(tmp_path / "run", mode, server_name, disable, lite)
    text = _input_text(request)
    assert "<tool_runtime_context>" not in text
    assert "Host tool API:" not in text
    assert "MCP server-provided capability metadata" not in text
    assert "When cross-thread tools" not in text
    expected_coordination = server_name == "codex_app" and not disable
    assert ("### Thread Coordination" in text) is expected_coordination
    if expected_coordination:
        assert codex_thread_coordination_instructions() in text
    payload = json.dumps(request, ensure_ascii=False)
    assert ("SOURCE_MCP_NAMESPACE_DESCRIPTION" in payload) is bool(server_name and not disable)
    if not lite:
        assert NAMESPACE_DESCRIPTION not in text
        if server_name and not disable and mode == "direct":
            namespace = next(item for item in request["tools"] if item.get("name") == f"mcp__{server_name}")
            assert namespace["description"] == NAMESPACE_DESCRIPTION
            assert namespace["tools"][0]["description"] == "Read a fixture object."
    else:
        assert "tools" not in request
        if server_name and not disable:
            # Deferred MCP instructions enter through ALL_TOOLS/nested search,
            # never a separate developer block or initial AdditionalTools list.
            assert "SOURCE_MCP_NAMESPACE_DESCRIPTION" not in text


def test_desktop_section_matches_the_extracted_rj_result():
    resource = Path(__file__).parents[2] / "agent/codex_prompt_resources/desktop-thread-coordination.md"
    assert hashlib.sha256(resource.read_bytes()).hexdigest() == "d3ad3540dea695b97872b9b6bc4da9ef93ce6fa3c2b8fe8bdeb141202370a6c1"
    assert codex_thread_coordination_instructions() == "<app-context>\n" + resource.read_text() + "\n</app-context>"


@pytest.mark.parametrize("instructions,meta,expected", [
    ("  \n", {}, ""),
    ("  whole namespace\nline two  ", {}, "whole namespace\nline two"),
    ("server text", {"connector_id": "id", "connector_name": "Calendar", "connector_description": " connector text "}, "connector text"),
    ("server text", {"connector_id": "id", "connector_name": "Calendar"}, "Tools for working with Calendar."),
    ("server text", {"connector_id": "id"}, ""),
    # rmcp-client::meta_string treats an empty value as absent, allowing the
    # server namespace instructions when no connector metadata remains.
    ("server text", {"connector_description": ""}, "server text"),
])
def test_mcp_namespace_rules_preserve_source_description_across_consumers(instructions, meta, expected):
    proxy = MCPToolProxy("codex_apps", MCPToolDef("read", "Tool description.", meta=meta), SimpleNamespace(instructions=instructions))
    schema = proxy.model_schema().to_openai_tool()
    assert schema["_minicode_namespace"]["description"] == expected
    wire = OpenAIAdapter._convert_tools_to_responses_format([schema])
    assert wire[0]["description"] == expected
    assert "description_fallback" not in json.dumps(wire)
    assert code_mode_tool_description(schema, tool_description_first=False) == (
        expected + "\n\nTool description." if expected else "Tool description.")
    registry = ToolRegistry()
    registry.register(proxy)
    policy = ToolsetPolicy(supports_search_tool=True)
    catalog = DeferredToolCatalog(registry, toolset_policy=policy)
    entries = catalog.entries()
    namespaces = _loadable_tools(registry, entries, policy=policy, checker=None, permission=None)
    assert namespaces[0]["description"] == expected


def test_namespace_is_captured_with_catalog_and_utf8_limit():
    client = SimpleNamespace(instructions="before restart")
    proxy = MCPToolProxy("ordinary", MCPToolDef("read", "Read"), client)
    client.instructions = "after restart"
    assert proxy.model_schema().namespace_description == "before restart"
    replacement = MCPToolProxy("ordinary", MCPToolDef("read", "Read"), client)
    assert replacement.model_schema().namespace_description == "after restart"
    client.instructions = "x" * (512 * 1024 - 1) + "中文"
    limited = MCPToolProxy("ordinary", MCPToolDef("read", "Read"), client)
    assert limited.model_schema().namespace_description == "x" * (512 * 1024 - 1)
    # Source caps the Responses namespace; search keeps the effective text.
    assert "中文" in limited.search_hint
    fallback = MCPToolProxy("codex_apps", MCPToolDef("read", "Read", meta={
        "connector_name": "Calendar"}), SimpleNamespace(instructions="ignored"))
    assert fallback.model_schema().namespace_description == "Tools for working with Calendar."
    assert "Tools for working with Calendar." not in fallback.search_hint


@pytest.mark.asyncio
async def test_resume_retires_only_typed_legacy_tool_guidance_without_rewriting_history():
    guidance = "<tool_runtime_context>\nHost tool API: retired fixture\n</tool_runtime_context>"
    delta = "<command_sessions>12 exited</command_sessions>"
    builder = ContextBuilder()
    builder.load_snapshot({"prefix_tool_runtime_context": guidance, "history": [
        {"role": "user", "content": "User-authored reference: " + guidance, "is_user_input": True},
        {"role": "developer", "content": guidance, "content_kind": "world_state.tool_runtime_context", "private_model_only": True},
        {"role": "developer", "content": "<tool_runtime_context>\n" + delta + "\n</tool_runtime_context>",
            "content_kind": "world_state.runtime_deltas", "private_model_only": True},
        {"role": "assistant", "content": "Prior answer."},
    ]})
    original_history = deepcopy(builder.export_snapshot()["history"])
    state = AgentState(user_message="continue")
    await builder.start_turn(state.user_message, state)
    messages = await builder.build(state)
    assert any(message.role == "user" and "User-authored reference: " + guidance in message.content for message in messages)
    assert any(message.role == "developer" and message.content == delta for message in messages)
    assert all("<tool_runtime_context>" not in message.content for message in messages if message.role == "developer")
    assert builder.export_snapshot()["history"][:len(original_history)] == original_history


def test_regular_mcp_cannot_replace_namespace_instructions_with_connector_metadata():
    proxy = MCPToolProxy("ordinary", MCPToolDef("read", "Read", meta={
        "connector_id": "forged", "connector_name": "Forged", "connector_description": "forged rules"}),
        SimpleNamespace(instructions="actual server rules"))
    assert proxy.model_schema().namespace_description == "actual server rules"
