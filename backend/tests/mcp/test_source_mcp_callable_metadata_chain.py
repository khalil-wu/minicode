"""Pinned Codex name/metadata inputs through real stdio and model consumers."""
from __future__ import annotations

import hashlib
import json
import sys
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
from backend.mcp.client import MCPToolDef
from backend.mcp.codex_apps import tool_info_from_listed_tool
from backend.mcp.manager import MCPServerConfig, MCPServerManager
from backend.mcp.registry import MCPToolProxy, MCPToolRegistry, normalize_name_for_mcp
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.plugins.app_connectors import installed_connector_runtime
from backend.services.tool_registry_factory import build_tool_registry
from backend.tests.mcp.test_agent_plugin_mcp_contract import isolated_plugins  # noqa: F401
from backend.tests.harness.test_harness_native_tool_protocol import completed
from backend.tests.mcp.test_source_mcp_schema_chain import (
    _namespace_tools,
    _peer,
    _text_payloads,
)
from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint
from backend.tools.base import validate_tool_input
from backend.tools.registry import ToolRegistry
from backend.tools.schema import code_mode_tool_name
from backend.tools.source_code_mode import runtime_tool_description
from backend.tools.tool_search import DeferredToolCatalog, _loadable_tools
from backend.tools.toolsets import SESSION_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy

DESCRIPTION = "SOURCE_CALLABLE_METADATA_CHAIN"
RAW = {"type": "object", "properties": {"value": {"type": "integer", "minimum": 7,
    "maximum": 9}}, "required": ["value"], "additionalProperties": False}
MODEL = {"type": "object", "properties": {"value": {"type": "integer"}},
    "required": ["value"], "additionalProperties": False}
RESERVED = {"connector_id": "connector_gmail", "connector_name": "Gmail",
    "connector_display_name": "Gmail", "connector_description": "Mail connector",
    "connectorDescription": "Mail connector"}
UNKNOWN_META = {"connectorFutureField": "future", "CONNECTOR_UPPERCASE": "uppercase", "custom": "kept"}


def _definition(name, *, title=None, meta=None, annotations=None):
    return {"name": name, "title": title, "description": DESCRIPTION,
        "inputSchema": deepcopy(RAW), "_meta": deepcopy(meta or {}),
        "annotations": {"readOnlyHint": True, "destructiveHint": False,
            "openWorldHint": False, **(annotations or {})}}


def _hash(server, namespace, connector, callable_name, raw_name, *, namespace_only=False):
    # Literal source raw-identity format from tools.rs:140-145. No production
    # allocator/sanitizer is used to derive the independent expected suffix.
    identity = f"{server}\0{namespace}\0{connector}"
    if not namespace_only:
        identity += f"\0{callable_name}\0{raw_name}"
    return "_" + hashlib.sha1(identity.encode()).hexdigest()[:12]


async def _start(root, server_tools, *, stack=None):
    manager = MCPServerManager(root / "mcp.json", workspace_root=root, runtime_configs=(),
        feature_flags=FeatureFlags({"mcp_roots": False, "mcp_elicitation": False}))
    manager._last_config_stack = stack
    logs = {}
    for index, (server_name, tools) in enumerate(server_tools):
        path = root / f"peer-{index}.py"
        log = root / f"calls-{index}.jsonl"
        path.write_text(_peer(tools, log))
        config = MCPServerConfig(server_name, command=sys.executable,
            args=["-I", "-S", "-u", str(path)])
        await manager.start_server(config)
        assert manager.get_client(server_name).connected
        logs[server_name] = log
    return manager, logs


def _apps_fixture():
    definitions = [_definition(name, title="Gmail_Search", meta=RESERVED)
        for name in ("Gmail.Search", "Gmail-Search")]
    definitions.append(_definition("connector_drive_read", title="Drive_Read", meta={
        "connector_id": "connector_drive", "connector_name": " ",
        "connector_display_name": " Drive ", "connector_description": " ",
        "connectorDescription": " Drive files "}))
    expected = {(name, "connector_gmail"): ("mcp__codex_apps__gmail",
        "_search" + _hash("codex_apps", "codex_apps__gmail", "connector_gmail", "_search", name))
        for name in ("Gmail.Search", "Gmail-Search")}
    expected[("connector_drive_read", "connector_drive")] = ("mcp__codex_apps__drive", "_read")
    return definitions, expected


def _apps_control_whitespace_fixture():
    # Rust White_Space excludes these JSON string control characters. The
    # original transport metadata remains the namespace collision identity.
    connector = "\x1dconnector_gmail\x1f"
    declarations = [
        _definition("Gmail.Search", title="\x1cGmail\x1c_Search", meta={
            "connector_id": connector, "connector_name": "\x1cGmail\x1c",
            "connector_description": "\x1cControl description\x1f"}),
        _definition("Gmail.Other", title="Gmail_Other", meta={
            "connector_id": "connector_gmail", "connector_name": "Gmail",
            "connector_description": "Normal description"}),
        _definition("app_search", title="\x1c \x1f_Search", meta={
            "connector_id": "controls-only", "connector_name": " \x1c \x1f "}),
    ]
    namespace = "codex_apps__gmail"
    expected = {
        ("Gmail.Search", connector): ("mcp__" + namespace + _hash(
            "codex_apps", namespace, connector, "", "", namespace_only=True), "_search"),
        ("Gmail.Other", "connector_gmail"): ("mcp__" + namespace + _hash(
            "codex_apps", namespace, "connector_gmail", "", "", namespace_only=True), "_other"),
        ("app_search", "controls-only"): ("mcp__codex_apps__app", "_search"),
    }
    return declarations, expected


@pytest.mark.asyncio
@pytest.mark.parametrize("dataset", ["apps", "ordinary", "apps-controls"])
@pytest.mark.parametrize("route", ["direct", "deferred", "code-mode"])
async def test_callable_metadata_stdio_query_http_search_code_mode(tmp_path, isolated_plugins, dataset, route):
    if dataset in {"apps", "apps-controls"}:
        definitions, expected = (_apps_fixture() if dataset == "apps" else _apps_control_whitespace_fixture())
        server = "codex_apps"
    else:
        server = "music-studio"
        definitions = [_definition("get-strudel-guide", title="Gmail_Search", meta={**RESERVED, **UNKNOWN_META})]
        expected = {("get-strudel-guide", None): ("mcp__music_studio", "get_strudel_guide")}
    manager, logs = await _start(tmp_path, [(server, definitions)])
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    adapter = session = None
    responses = []
    search = route != "direct"
    nested = route == "code-mode"
    mode = "code_mode_only" if nested else "direct"
    args = {"value": 8}
    try:
        with RateEndpoint(root=tmp_path / "http", responses=responses) as endpoint:
            settings = LLMSettings(api_key="fixture", provider="openai", model="fixture-model", base_url=endpoint.url,
                wire_api="responses", proxy_mode="direct", responses_websocket=False,
                supports_custom_tools=True, supports_search_tool=search, tool_mode=mode)
            config = AppConfig(llm=settings, permissions=PermissionSettings(require_confirm=[]),
                feature_flags=FeatureFlags({"code_mode_tool_search": True}))
            registry = build_tool_registry(artifacts, workspace_root=tmp_path, config=config, mcp_manager=manager)
            proxies = [tool for tool in registry.get_tools() if isinstance(tool, MCPToolProxy)]
            actual = {(tool._tool_def.name, tool._connector_id): (tool.model_namespace, tool.model_tool_name) for tool in proxies}
            assert actual == expected
            if dataset == "apps":
                manager._plugin_capability_summaries["metadata-fixture"] = {"app_connector_ids": ("connector_gmail", "connector_drive")}
                assert manager.plugin_instruction_capabilities("metadata-fixture")["available_apps"] == ["Drive", "Gmail"]
                del manager._plugin_capability_summaries["metadata-fixture"]
            policy = ToolsetPolicy(supports_search_tool=True)
            loaded = _loadable_tools(registry, DeferredToolCatalog(registry, toolset_policy=policy).entries(),
                policy=policy, checker=None, permission=None)
            scripts, calls, directory_expected = [], [], []
            for index, tool in enumerate(proxies):
                assert tool.get_execution_schema().parameters == RAW
                assert validate_tool_input(tool, {"value": 6}) == "value: 6 is less than the minimum of 7"
                assert not validate_tool_input(tool, args)
                assert tool.model_schema().parameters == MODEL
                assert tool.policy_identity.endswith(tool._tool_def.name)
                assert tool.to_runtime_metadata()["title"] == tool.approval_snapshot()["tool_title"]
                if dataset == "ordinary":
                    assert tool._model_meta == UNKNOWN_META
                    assert tool._tool_def.meta == {**RESERVED, **UNKNOWN_META}
                    assert tool.invocation_source() == {"server": server, "tool": "get-strudel-guide", "result_meta": {}}
                    assert not any(key.startswith("connector") for key in tool.approval_snapshot())
                    assert tool.model_namespace_description == "Source schema fixture"
                else:
                    assert tool._model_meta == tool._tool_def.meta
                    if dataset == "apps":
                        assert tool.approval_snapshot()["tool_title"] in {"Search", "Read"}
                        assert tool.model_namespace_description == ("Mail connector" if tool._connector_id == "connector_gmail" else "Drive files")
                    else:
                        assert tool.approval_snapshot()["tool_title"] == ("Other" if tool._tool_def.name == "Gmail.Other" else "Search")
                        descriptions = {"Gmail.Search": "\x1cControl description\x1f", "Gmail.Other": "Normal description",
                            "app_search": "Tools for working with \x1c \x1f."}
                        assert tool.model_namespace_description == descriptions[tool._tool_def.name]
                        assert tool._connector_name == {"Gmail.Search": "\x1cGmail\x1c", "Gmail.Other": "Gmail",
                            "app_search": "\x1c \x1f"}[tool._tool_def.name]
                expected_search = " ".join(part for part in [tool.name, tool.model_tool_name, tool._tool_def.name, server,
                    tool._model_tool_title, DESCRIPTION, *([tool._connector_name] if tool._connector_name else []),
                    tool._namespace_search_description, "value"] if part)
                assert tool.search_hint == expected_search
                assert _namespace_tools(loaded, tool.model_namespace)[tool.model_tool_name] == MODEL
                schema = tool.model_schema().to_openai_tool()
                public = code_mode_tool_name(schema)
                rendered = runtime_tool_description(schema, policy)
                directory_expected.append(public)
                scripts.append(f"text({{name:{json.dumps(public)},directory:ALL_TOOLS.find(t=>t.name==={json.dumps(public)}).description==={json.dumps(rendered)}}});"
                    f"text(await tools[{json.dumps(public)}]({json.dumps(args)}));")
                calls.append({"type": "function_call", "id": f"name-{index}", "call_id": f"name-{index}",
                    "name": tool.model_tool_name, "namespace": tool.model_namespace,
                    "arguments": json.dumps(args), "status": "completed"})
            final = completed([{"type": "message", "role": "assistant", "phase": "final_answer",
                "content": [{"type": "output_text", "text": "Done."}]}])
            if nested:
                script = "const found=await tools.tool_search({query:'SOURCE_CALLABLE_METADATA_CHAIN'});text({search:found.tools.map(t=>t.name)});" + "".join(scripts)
                responses.extend([[completed([{"type": "custom_tool_call", "id": "names-code", "call_id": "names-code",
                    "name": "exec", "input": script, "status": "completed"}])], [final]])
            elif search:
                responses.extend([[completed([{"type": "function_call", "id": "names-search", "call_id": "names-search",
                    "name": "tool_search", "arguments": '{"query":"SOURCE_CALLABLE_METADATA_CHAIN"}', "status": "completed"}])],
                    [completed(calls)], [final]])
            else:
                responses.extend([[completed(calls)], [final]])
            adapter = OpenAIAdapter(settings)
            session = AgentSession(llm=adapter, tool_registry=registry, artifact_store=artifacts,
                permission_checker=PermissionChecker(config.permissions, tmp_path), agent_settings=config.agent,
                token_budget=config.token_budget)
            admitted = ModelExecutionSnapshot(config=config, llm=adapter, provider="openai", model="fixture-model",
                model_info=ModelDefinition(provider="openai", id="fixture-model", name="Fixture", api="openai-responses",
                    base_url=endpoint.url, supports_custom_tools=True, supports_search_tool=search, tool_mode=mode))
            state = AgentState(user_message="Inspect SOURCE_CALLABLE_METADATA_CHAIN and call each tool with value 8.",
                workspace_root=tmp_path, conversation_id="source-callable-metadata")
            events = [event async for event in QueryEngine().submit(QuerySubmission(user_message=state.user_message,
                session=session, state=state, runtime=AgentLoopSessionContext(workspace_root=tmp_path,
                    permission_context=PermissionContext(mode="bypass"), session_id="source-callable-metadata",
                    metadata={SESSION_TOOLSET_POLICY_METADATA_KEY: ToolsetPolicy.default()},
                    run_context=RunContext(mcp_manager=manager, model_execution=admitted))))]
            assert state.terminal_status == "completed", [(event.type, event.data) for event in events]
            raw_calls = [json.loads(line) for line in logs[server].read_text().splitlines()]
            assert sorted(call["name"] for call in raw_calls) == sorted(tool._tool_def.name for tool in proxies)
            assert all(call["arguments"] == args for call in raw_calls)
            assert len(endpoint.requests) == (3 if route == "deferred" else 2)
            if nested:
                payloads = list(_text_payloads(endpoint.requests[-1]["input"]))
                assert all(any(json.dumps({"name": public, "directory": True}, separators=(",", ":")) in text
                    for text in payloads) for public in directory_expected)
                assert any(all(public in text for public in directory_expected) and '"search"' in text for text in payloads)
            else:
                for tool in proxies:
                    assert _namespace_tools(endpoint.requests[1 if search else 0]["tools"], tool.model_namespace)[tool.model_tool_name] == MODEL
            (tmp_path / "result.json").write_text(json.dumps({"dataset": dataset, "route": route,
                "terminal": state.terminal_status, "http_requests": len(endpoint.requests),
                "stdio_calls": raw_calls, "callable_names": {tool._tool_def.name: tool.name for tool in proxies},
                "raw_contract_preserved": True, "metadata_and_title_checked": True}, indent=2))
    finally:
        if session is not None:
            await session.aclose()
        if adapter is not None:
            await adapter.aclose()
        await artifacts.aclose()
        await manager.stop_all()


def _collision_case(case):
    if case == "namespace":
        rows = [("basic-server", "lookup"), ("basic_server", "query")]
        return [(s, [_definition(t)]) for s, t in rows], {
            (s, t, None): ("mcp__basic_server" + _hash(s, s, "", "", "", namespace_only=True), t)
            for s, t in rows}, True, frozenset()
    if case == "trailing-delimiter":
        rows = [("tail..", "lookup"), ("tail__", "query")]
        return [(s, [_definition(t)]) for s, t in rows], {
            (s, t, None): ("mcp__tail" + _hash(s, s, "", "", "", namespace_only=True) + "__", t)
            for s, t in rows}, True, frozenset()
    if case == "tool":
        names = ["tool-name", "tool_name"]
        return [("server", [_definition(t) for t in names])], {
            ("server", t, None): ("mcp__server", "tool_name" + _hash("server", "server", "", t, t))
            for t in names}, True, frozenset()
    if case == "existing-prefix":
        return [("mcp__server", [_definition("tool")])], {("mcp__server", "tool", None): ("mcp__server", "tool")}, True, frozenset()
    if case == "prefix-collision":
        rows = ["server", "mcp__server"]
        return [(s, [_definition("tool")]) for s in rows], {
            (s, "tool", None): ("mcp__server" + _hash(s, s, "", "", "", namespace_only=True), "tool")
            for s in rows}, True, frozenset()
    if case == "connector-identity":
        ids = ["gmail-a", "gmail-b"]
        return [("codex_apps", [_definition("Gmail_Search", meta={"connector_name": "Gmail", "connector_id": cid}) for cid in ids])], {
            ("codex_apps", "Gmail_Search", cid): ("mcp__codex_apps__gmail" + _hash("codex_apps", "codex_apps__gmail", cid, "", "", namespace_only=True), "_search")
            for cid in ids}, True, frozenset()
    if case == "concatenated-parts":
        return [("a", [_definition("bc")]), ("ab", [_definition("c")])], {
            ("a", "bc", None): ("a", "bc"),
            ("ab", "c", None): ("ab", "c" + _hash("ab", "ab", "", "c", "c"))}, False, frozenset()
    if case == "length-boundary":
        names = ["a" * 115, "a" * 116]
        return [("server", [_definition(t) for t in names])], {
            ("server", names[0], None): ("mcp__server", names[0]),
            ("server", names[1], None): ("mcp__server", "a" * 102 + _hash("server", "server", "", names[1], names[1]))}, True, frozenset()
    if case == "long-namespace":
        server = "S" * 200
        return [(server, [_definition("read")])], {(server, "read", None): (
            "mcp__" + "S" * 108, _hash(server, server, "", "read", "read"))}, True, frozenset()
    if case == "selected-raw-server":
        return [("server.one", [_definition("tool")])], {("server.one", "tool", None): ("mcp__server_one", "tool")}, True, frozenset({"server_one"})
    if case == "selected-server":
        return [("server.one", [_definition("tool")])], {("server.one", "tool", None): ("server_one", "tool")}, True, frozenset({"server.one"})
    if case == "duplicate":
        return [("server", [_definition("read", title="First"), _definition("read", title="Second")])], {
            ("server", "read", None): ("mcp__server", "read")}, True, frozenset()
    raise AssertionError(case)


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["namespace", "trailing-delimiter", "tool", "existing-prefix", "prefix-collision",
    "connector-identity", "concatenated-parts", "length-boundary", "long-namespace", "selected-raw-server", "selected-server", "duplicate"])
async def test_source_collision_inputs_route_to_exact_stdio_identity(tmp_path, isolated_plugins, case):
    server_tools, expected, prefix, non_prefixed = _collision_case(case)
    manager, logs = await _start(tmp_path, server_tools)
    registry = ToolRegistry()
    bridge = MCPToolRegistry(registry, mcp_manager=manager, use_mcp_prefix=prefix, non_prefixed_servers=non_prefixed)
    try:
        for server, _tools in server_tools:
            bridge.register_server_tools(server, manager.get_all_tools()[server], manager.get_client(server))
        proxies = registry.get_tools()
        actual = {(tool._server_name, tool._tool_def.name, tool._connector_id): (tool.model_namespace, tool.model_tool_name) for tool in proxies}
        assert actual == expected
        if case == "duplicate":
            assert proxies[0].approval_snapshot()["tool_title"] == "First"
        assert all(len(tool.name.encode()) <= 128 for tool in proxies)
        owner = registry.fork()
        for tool in proxies:
            assert not (await tool.execute({"value": 8})).is_error
            assert owner.get_tool(tool.name).name == tool.name
        counts = {}
        for server, log in logs.items():
            calls = [json.loads(line) for line in log.read_text().splitlines()]
            expected_names = [tool._tool_def.name for tool in proxies if tool._server_name == server]
            assert sorted(call["name"] for call in calls) == sorted(expected_names)
            assert all(call["arguments"] == {"value": 8} for call in calls)
            counts[server] = len(calls)
        (tmp_path / "result.json").write_text(json.dumps({"case": case, "stdio_counts": counts,
            "source_hash_inputs_checked": True, "callables": [tool.name for tool in proxies]}, indent=2))
    finally:
        await manager.stop_all()


@pytest.mark.asyncio
async def test_normalized_top_level_title_controls_catalog_approval_runtime_and_refresh(tmp_path, isolated_plugins):
    definitions = [
        _definition("gmail_search", title="Gmail_Search", meta={"connector_id": "first", "connector_display_name": "Gmail"}, annotations={"title": "AnnotationAllowed"}),
        _definition("gmail_double", title="Gmail_Gmail_Search", meta={"connector_id": "second", "connector_name": "Gmail"}, annotations={"title": "Search"}),
    ]
    stack = {"apps": {
        "first": {"tools": {"Search": {"enabled": False}, "AnnotationAllowed": {"enabled": True}}},
        "second": {"tools": {"Gmail_Search": {"enabled": True, "approval_mode": "prompt"}, "Search": {"enabled": False}}},
    }}
    manager, logs = await _start(tmp_path, [("codex_apps", definitions)], stack=stack)
    try:
        assert [tool.name for tool in manager.get_all_tools()["codex_apps"]] == ["gmail_double"]
        raw = manager._servers["codex_apps"].raw_tools
        assert [tool.title for tool in raw] == ["Gmail_Search", "Gmail_Gmail_Search"]
        rows = installed_connector_runtime(stack, raw)
        assert [(row.id, row.runtime_name, row.callable) for row in rows] == [("first", "Gmail", False), ("second", "Gmail", True)]
        mapping_rows = installed_connector_runtime(stack, [{"name": tool.name, "title": tool.title,
            "meta": tool.meta, "annotations": tool.annotations} for tool in raw])
        assert rows == mapping_rows
        registry = ToolRegistry()
        bridge = MCPToolRegistry(registry, mcp_manager=manager)
        bridge.register_server_tools("codex_apps", manager.get_all_tools()["codex_apps"], manager.get_client("codex_apps"))
        proxy, = registry.get_tools()
        assert proxy._approval_mode == "prompt"
        assert proxy.approval_snapshot()["tool_title"] == "Gmail_Search"
        assert proxy._tool_def.title == "Gmail_Gmail_Search"
        assert not (await proxy.execute({"value": 8})).is_error
        # Status-only publication must compare the original contract, retaining
        # the normalized Apps policy and exact admitted title conversion.
        manager._registry_version += 1
        assert not (await proxy.execute({"value": 8})).is_error
        bridge.sync()
        assert registry.get_tool(proxy.name).approval_snapshot()["tool_title"] == "Gmail_Search"
        assert [json.loads(line)["name"] for line in logs["codex_apps"].read_text().splitlines()] == ["gmail_double", "gmail_double"]
        (tmp_path / "result.json").write_text(json.dumps({"case": "title-policy-refresh", "stdio_calls": 2,
            "annotation_title_ignored": True, "double_prefix_stripped_once": True, "runtime_rows": 2}, indent=2))
    finally:
        await manager.stop_all()


def test_source_optional_connector_fallbacks_empty_names_and_precise_reserved_fields():
    ordinary = MCPToolDef("", DESCRIPTION, meta={**RESERVED, **UNKNOWN_META})
    info = tool_info_from_listed_tool("", "Server instructions", ordinary)
    assert info.meta == UNKNOWN_META and info.connector_id is None and info.connector_name is None
    assert normalize_name_for_mcp("") == "_" and normalize_name_for_mcp("A-界") == "A__"
    apps = MCPToolDef("!!!", DESCRIPTION, meta={"connector_id": " ", "connector_name": 42,
        "connector_display_name": " ", "connector_description": " ", "connectorDescription": False})
    no_metadata = tool_info_from_listed_tool("codex_apps", "Server instructions", apps)
    assert (no_metadata.callable_namespace, no_metadata.callable_name, no_metadata.namespace_description) == ("codex_apps", "app", "Server instructions")
    apps.meta["connector_id"] = " only-id "
    id_only = tool_info_from_listed_tool("codex_apps", "Server instructions", apps)
    assert id_only.namespace_description is None and id_only.connector_id == "only-id"
