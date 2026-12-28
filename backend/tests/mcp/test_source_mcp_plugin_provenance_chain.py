"""Pinned plugin attribution through captured inventory, MCP and real HTTP."""
from __future__ import annotations

import json
import sys

import pytest

from backend.agent.loop_session import AgentLoopSessionContext
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings, PermissionSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.feature_flags import FeatureFlags
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.provider_contracts import ModelDefinition
from backend.mcp.client import MCPToolDef
from backend.mcp.codex_apps import add_plugin_provenance_to_description
from backend.mcp.manager import MCPServerConfig
from backend.mcp.registry import MCPToolProxy
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.services.tool_registry_factory import build_tool_registry
from backend.tests.harness.test_harness_native_tool_protocol import completed
from backend.tests.mcp.test_source_mcp_schema_chain import _peer, _text_payloads
from backend.tests.plugins.test_source_plugin_runtime_prompt_chain import fixture_catalog
from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint
from backend.tools.base import validate_tool_input
from backend.tools.schema import code_mode_tool_name
from backend.tools.source_code_mode import runtime_tool_description
from backend.tools.tool_search import DeferredToolCatalog
from backend.tools.toolsets import SESSION_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy

RAW = {"type": "object", "properties": {"value": {"type": "integer", "minimum": 7}},
    "required": ["value"], "additionalProperties": False}
DESCRIPTION = "  Deliver source payload  "
PRIMARY = "ZuluSource provenance"
SECONDARY = "AlphaSource provenance"


@pytest.mark.parametrize("description,names,expected", [
    (" Search ", [], " Search "),
    ("  ", ["Alpha"], "This tool is part of plugin `Alpha`."),
    (" Search ", ["Alpha"], "Search. This tool is part of plugin `Alpha`."),
    ("Search!", ["Alpha", "Beta"], "Search! This tool is part of plugins `Alpha`, `Beta`."),
    ("Search?", ["Alpha"], "Search? This tool is part of plugin `Alpha`."),
    ("Search。", ["Alpha"], "Search。. This tool is part of plugin `Alpha`."),
    ("Search", ["a" * 993], "Search. This tool is part of plugin `" + "a" * 993 + "`."),
    ("Search", ["a" * 994], "Search. This tool is part of 1 plugin."),
    ("Search", ["界" * 1024], "Search. This tool is part of 1 plugin."),
])
def test_literal_source_provenance_and_whole_name_byte_boundaries(description, names, expected):
    assert add_plugin_provenance_to_description(description, names) == expected


@pytest.mark.parametrize("separator", ["\x1c", "\x1d", "\x1e", "\x1f"])
def test_source_trim_keeps_non_whitespace_ascii_separators(separator):
    description = separator + "Search" + separator
    assert add_plugin_provenance_to_description(description, ["Alpha"]) == (
        description + ". This tool is part of plugin `Alpha`.")


def test_bounded_note_retains_complete_names_for_source_search():
    names = [f"{index:03}" + "界" * 61 for index in range(512)]
    description = add_plugin_provenance_to_description("Search.", names)
    note = description.removeprefix("Search. ")
    assert len(note.encode()) <= 1024
    assert note.startswith("This tool is part of plugins `" + names[0] + "`")
    shown = note.count("`") // 2
    assert 0 < shown < len(names)
    assert note.endswith(f", and {512 - shown} more.")


async def _source_manager(tmp_path, monkeypatch):
    root, manifest, value, _launch, stack, _skills, manager = fixture_catalog(tmp_path, monkeypatch)
    ordinary_log = tmp_path / "ordinary-calls.jsonl"
    ordinary = tmp_path / "ordinary-peer.py"
    ordinary.write_text(_peer([{"name": "inspect", "description": DESCRIPTION, "inputSchema": RAW,
        "annotations": {"readOnlyHint": True}}], ordinary_log))
    value["interface"]["displayName"] = PRIMARY
    value["mcpServers"] = {"lookup": {"transport": "stdio", "command": sys.executable,
        "args": ["-I", "-S", "-u", str(ordinary)]}}
    manifest.write_text(json.dumps(value))
    secondary = root.parent / "alpha/.codex-plugin/plugin.json"
    secondary.parent.mkdir(parents=True)
    secondary.write_text(json.dumps({"name": "alpha", "version": "1.0.0",
        "interface": {"displayName": SECONDARY}, "apps": {"apps": {"Docs App": {"id": "docs-app"}}}}))
    configured = stack.effective_config()
    configured["plugins"]["alpha@local"] = {"enabled": True}
    stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"), configured),))
    apps_log = tmp_path / "apps-calls.jsonl"
    apps = tmp_path / "apps-peer.py"
    apps.write_text(_peer([{"name": "Docs.send", "description": DESCRIPTION, "inputSchema": RAW,
        "_meta": {"connector_id": "docs-app", "connector_name": "Docs"},
        "annotations": {"readOnlyHint": True}}], apps_log))
    (tmp_path / "mcp.json").write_text(json.dumps({"servers": {"codex_apps": {
        "transport": "stdio", "command": sys.executable, "args": ["-I", "-S", "-u", str(apps)]}}}))
    configs = manager.load_config(config_stack=stack)
    assert {plugin["id"] for plugin in manager._loaded_plugin_inventory} == {"alpha@local", "docs@local"}
    for config in configs:
        if config.name == "codex_apps" or config.plugin_id == "docs@local":
            await manager.start_server(config)
    return manager, {"codex_apps": apps_log, "plugin:docs@local:lookup": ordinary_log}


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["direct", "deferred", "code-mode"])
async def test_native_membership_to_stdio_query_http_search_and_code_mode(tmp_path, monkeypatch, route):
    manager, logs = await _source_manager(tmp_path, monkeypatch)
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    adapter = session = None
    nested = route == "code-mode"
    search = route != "direct"
    mode = "code_mode_only" if nested else "direct"
    responses = []
    expected = {
        "codex_apps": "Deliver source payload. This tool is part of plugins `AlphaSource provenance`, `ZuluSource provenance`.",
        "plugin:docs@local:lookup": "Deliver source payload. This tool is part of plugin `ZuluSource provenance`.",
    }
    try:
        with RateEndpoint(root=tmp_path / "http", responses=responses) as endpoint:
            settings = LLMSettings(api_key="fixture", provider="openai", model="fixture-model", base_url=endpoint.url,
                wire_api="responses", proxy_mode="direct", responses_websocket=False,
                supports_custom_tools=True, supports_search_tool=search, tool_mode=mode)
            config = AppConfig(llm=settings, permissions=PermissionSettings(require_confirm=[]),
                feature_flags=FeatureFlags({"code_mode_tool_search": True}))
            registry = build_tool_registry(artifacts, workspace_root=tmp_path, config=config, mcp_manager=manager)
            proxies = [tool for tool in registry.get_tools() if isinstance(tool, MCPToolProxy)]
            assert {tool.server_name for tool in proxies} == set(expected)
            for tool in proxies:
                assert tool.description == expected[tool.server_name]
                assert tool.model_schema().description == expected[tool.server_name]
                assert tool.approval_snapshot()["tool_description"] == expected[tool.server_name]
                assert tool.get_execution_schema().parameters == RAW
                assert validate_tool_input(tool, {"value": 6}) == "value: 6 is less than the minimum of 7"
                assert not validate_tool_input(tool, {"value": 8})
                assert tool._tool_def.description == DESCRIPTION
                names = (SECONDARY, PRIMARY) if tool.server_name == "codex_apps" else (PRIMARY,)
                assert tool.plugin_display_names == names
                assert tool.search_hint.endswith(" ".join([*names, "value"]))
            # A disk edit after capture must not leak into this admitted projection.
            for path in (tmp_path / "plugins").rglob("plugin.json"):
                payload = json.loads(path.read_text())
                payload["interface"]["displayName"] = "CHANGED_ON_DISK"
                path.write_text(json.dumps(payload))
            for tool in proxies:
                assert tool.description == expected[tool.server_name]
                current = MCPToolProxy(tool.server_name, tool._tool_def, manager, manager=manager)
                assert current.description == tool.description
            final = completed([{"type": "message", "role": "assistant", "phase": "final_answer",
                "content": [{"type": "output_text", "text": "Done."}]}])
            calls = [{"type": "function_call", "id": f"provenance-{index}", "call_id": f"provenance-{index}",
                "name": tool.model_tool_name, "namespace": tool.model_namespace,
                "arguments": '{"value":8}', "status": "completed"} for index, tool in enumerate(proxies)]
            if nested:
                code = "const found=await tools.tool_search({query:'provenance'});text({search:found.tools.map(t=>t.name)});"
                for tool in proxies:
                    schema = tool.model_schema().to_openai_tool()
                    name = code_mode_tool_name(schema)
                    rendered = runtime_tool_description(schema, ToolsetPolicy(supports_search_tool=True))
                    code += f"text({{name:{json.dumps(name)},source:ALL_TOOLS.find(t=>t.name==={json.dumps(name)}).description==={json.dumps(rendered)}}});"
                    code += f"text(await tools[{json.dumps(name)}]({{value:8}}));"
                responses.extend([[completed([{"type": "custom_tool_call", "id": "provenance-code",
                    "call_id": "provenance-code", "name": "exec", "input": code, "status": "completed"}])], [final]])
            elif search:
                responses.extend([[completed([{"type": "function_call", "id": "provenance-search",
                    "call_id": "provenance-search", "name": "tool_search", "arguments": '{"query":"provenance"}',
                    "status": "completed"}])], [completed(calls)], [final]])
            else:
                responses.extend([[completed(calls)], [final]])
            adapter = OpenAIAdapter(settings)
            session = AgentSession(llm=adapter, tool_registry=registry, artifact_store=artifacts,
                permission_checker=PermissionChecker(config.permissions, tmp_path), agent_settings=config.agent,
                token_budget=config.token_budget)
            execution = ModelExecutionSnapshot(config=config, llm=adapter, provider="openai", model="fixture-model",
                model_info=ModelDefinition(provider="openai", id="fixture-model", name="Fixture", api="openai-responses",
                    base_url=endpoint.url, supports_custom_tools=True, supports_search_tool=search, tool_mode=mode))
            state = AgentState(user_message="Inspect provenance and call both tools with value 8.",
                workspace_root=tmp_path, conversation_id="source-provenance")
            events = [event async for event in QueryEngine().submit(QuerySubmission(user_message=state.user_message,
                session=session, state=state, runtime=AgentLoopSessionContext(workspace_root=tmp_path,
                    permission_context=PermissionContext(mode="bypass"), session_id="source-provenance",
                    metadata={SESSION_TOOLSET_POLICY_METADATA_KEY: ToolsetPolicy.default()},
                    run_context=RunContext(mcp_manager=manager, model_execution=execution))))]
            assert state.terminal_status == "completed", [(event.type, event.data) for event in events]
            wire = endpoint.requests[1 if search else 0]["tools"]
            if nested:
                payloads = list(_text_payloads(endpoint.requests[-1]["input"]))
                assert all(any(json.dumps({"name": code_mode_tool_name(tool.model_schema().to_openai_tool()),
                    "source": True}, separators=(",", ":")) in text for text in payloads) for tool in proxies)
            else:
                for tool in proxies:
                    namespace = next(item for item in wire if item.get("name") == tool.model_namespace)
                    leaf = next(item for item in namespace["tools"] if item["name"] == tool.model_tool_name)
                    assert leaf["description"] == expected[tool.server_name]
            raw_calls = {server: [json.loads(line) for line in path.read_text().splitlines()]
                for server, path in logs.items()}
            assert all(len(calls) == 1 and calls[0]["arguments"] == {"value": 8} for calls in raw_calls.values())
            assert raw_calls["codex_apps"][0]["name"] == "Docs.send"
            assert raw_calls["plugin:docs@local:lookup"][0]["name"] == "inspect"
            (tmp_path / "provenance-result.json").write_text(json.dumps({"route": route,
                "http_requests": len(endpoint.requests), "stdio_calls": raw_calls,
                "plugin_names": {tool.server_name: tool.plugin_display_names for tool in proxies},
                "descriptions": expected, "raw_execution_preserved": True, "disk_edit_isolated": True}, indent=2))
    finally:
        if session is not None:
            await session.aclose()
        if adapter is not None:
            await adapter.aclose()
        await artifacts.aclose()
        await manager.stop_all()


@pytest.mark.asyncio
async def test_connector_membership_precedence_and_retained_owner(tmp_path, monkeypatch):
    manager, _logs = await _source_manager(tmp_path, monkeypatch)
    try:
        config = manager.get_server_config("codex_apps")
        config.plugin_id = "docs@local"
        base = MCPToolDef("send", DESCRIPTION, RAW)
        missing = MCPToolProxy("codex_apps", base, manager, manager=manager)
        assert missing.plugin_display_names == (PRIMARY,)
        known = MCPToolProxy("codex_apps", MCPToolDef("send", DESCRIPTION, RAW,
            meta={"connector_id": "docs-app"}), manager, manager=manager)
        assert known.plugin_display_names == (SECONDARY, PRIMARY)
        unknown = MCPToolProxy("codex_apps", MCPToolDef("send", DESCRIPTION, RAW,
            meta={"connector_id": "unknown"}), manager, manager=manager)
        assert unknown.plugin_display_names == () and unknown.description == DESCRIPTION
        manager._loaded_plugin_inventory = tuple({**plugin, "displayName": "Updated source"}
            for plugin in manager._loaded_plugin_inventory)
        fresh = MCPToolProxy("codex_apps", base, manager, manager=manager)
        assert fresh.plugin_display_names == ("Updated source",)
        assert missing.plugin_display_names == (PRIMARY,) and known.plugin_display_names == (SECONDARY, PRIMARY)
        plain = MCPServerConfig("plain", plugin_id="docs@local")
        manager._servers["plain"] = type(manager._servers["codex_apps"])(config=plain)
        ordinary = MCPToolProxy("plain", MCPToolDef("send", DESCRIPTION, RAW,
            meta={"connector_id": "docs-app"}), manager, manager=manager)
        assert ordinary.plugin_display_names == ("Updated source",)
    finally:
        await manager.stop_all()


@pytest.mark.asyncio
async def test_elided_note_keeps_full_source_members_searchable(tmp_path, monkeypatch):
    manager, _logs = await _source_manager(tmp_path, monkeypatch)
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    try:
        raw = manager.get_all_tools()["codex_apps"][0]
        old = MCPToolProxy("codex_apps", raw, manager, manager=manager)
        for index, path in enumerate(sorted((tmp_path / "plugins").rglob("plugin.json"))):
            payload = json.loads(path.read_text())
            payload["interface"]["displayName"] = f"UNSHOWN_PLUGIN_SOURCE_MEMBER_{index} " + "界" * 350
            path.write_text(json.dumps(payload))
        manager._capture_host_plugin_inventory(manager._last_config_stack)
        registry = build_tool_registry(artifacts, workspace_root=tmp_path,
            config=AppConfig(llm=LLMSettings(api_key="fixture")), mcp_manager=manager)
        current = next(tool for tool in registry.get_tools() if isinstance(tool, MCPToolProxy)
            and tool.server_name == "codex_apps")
        assert current.description == "Deliver source payload. This tool is part of 2 plugins."
        assert len(current.plugin_display_names) == 2
        assert all(len(name.encode()) > 1024 for name in current.plugin_display_names)
        assert "UNSHOWN_PLUGIN_SOURCE_MEMBER" not in current.model_schema().description
        assert all(name in current.search_hint for name in current.plugin_display_names)
        found = DeferredToolCatalog(registry, toolset_policy=ToolsetPolicy(supports_search_tool=True)).search(
            "UNSHOWN_PLUGIN_SOURCE_MEMBER_0", 3)
        assert current.name in {entry.name for entry in found}
        assert old.plugin_display_names == (SECONDARY, PRIMARY)
        assert "UNSHOWN_PLUGIN_SOURCE_MEMBER" not in old.search_hint
    finally:
        await artifacts.aclose()
        await manager.stop_all()
