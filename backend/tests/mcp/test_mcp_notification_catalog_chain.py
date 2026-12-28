"""Notification capture through shared owners, the official SDK and query sampling."""
from __future__ import annotations

import asyncio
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
from backend.config import AppConfig, AgentSettings, LLMSettings, PermissionSettings, TokenBudget
from backend.feature_flags import FeatureFlags
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent
from backend.llm.provider_contracts import ModelDefinition
from backend.mcp.client import MCPClient
from backend.mcp.connections import MCPToolCatalog
from backend.mcp.manager import MCPServerConfig, MCPServerManager, ServerStatus
from backend.mcp.registry import MCPToolProxy, MCPToolRegistry
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.tests.mcp.test_mcp_startup_owner_chain import GatePeer, definition, owners, server
from backend.tools.registry import ToolRegistry
from backend.tools.tool_search import ToolSearchTool


def notification_flags(enabled):
    return FeatureFlags({"mcp_roots": False, "mcp_elicitation": False,
        "mcp_tool_list_changed": enabled})


def test_notification_default_gate_excludes_apps_and_keeps_companion_discovery(tmp_path):
    from backend.mcp.cua_repl import SOURCE_PREFIX as CUA_SOURCE
    from backend.mcp.node_repl import SOURCE_PREFIX as NODE_SOURCE

    manager = MCPServerManager(tmp_path / "mcp.json", workspace_root=None)
    assert FeatureFlags().enabled("mcp_tool_list_changed") is False
    for source in ("user", "plugin:example", "executor"):
        assert not manager._tool_list_notifications_enabled(MCPServerConfig("ordinary", source=source))
    for source in (NODE_SOURCE, CUA_SOURCE):
        assert manager._tool_list_notifications_enabled(MCPServerConfig("companion", source=source))
    manager._feature_flags = notification_flags(True)
    assert manager._tool_list_notifications_enabled(MCPServerConfig("ordinary"))
    assert not manager._tool_list_notifications_enabled(MCPServerConfig("codex_apps"))


@pytest.mark.asyncio
async def test_shared_off_and_on_views_publish_one_stable_catalog_without_mutating_old_bindings(tmp_path, monkeypatch):
    async with owners(tmp_path, monkeypatch) as host:
        config, peer = server(tmp_path), GatePeer(ready=True)
        host.plans[config.name].append(peer)
        off, on = host.manager(config, grace=0), host.manager(config, grace=0)
        off._feature_flags, on._feature_flags = notification_flags(False), notification_flags(True)
        await off.start_all()
        await on.start_all()
        connection = on._connection_view(config.name).connection
        assert off._connection_view(config.name).connection is connection
        assert peer.starts == peer.lists == 1
        registry = ToolRegistry()
        bridge = MCPToolRegistry(registry, mcp_manager=off)
        bridge.register_server_tools(config.name, off.get_all_tools()[config.name], peer)
        frozen_registry = registry.fork()
        old = frozen_registry.get_tool("mcp__gate__inspect")
        before = deepcopy(old.get_schema().parameters)
        peer.listed.clear()
        peer.list_release = asyncio.Event()
        peer.tools = [definition(read=False, required=("value",))]
        await connection.notify_tools_changed(config.name)
        assert on._tool_refresh_tasks == off._tool_refresh_tasks == {}
        await off.capture_tool_catalogs()
        assert peer.lists == 1 and peer._read_only_tools == {"inspect"}
        capture = asyncio.create_task(on.capture_tool_catalogs())
        await peer.listed.wait()
        concurrent_capture = asyncio.create_task(on.capture_tool_catalogs())
        await asyncio.sleep(0)
        assert peer.lists == 2 and peer._read_only_tools == {"inspect"}
        assert off.get_all_tools()[config.name][0].annotations["readOnlyHint"] is True
        assert old.get_schema().parameters == before
        peer.list_release.set()
        await asyncio.gather(capture, concurrent_capture)
        assert peer.lists == 2 and connection.tool_catalog.revision == 1
        assert peer._read_only_tools == set()
        assert off.get_all_tools()[config.name][0].input_schema["required"] == ["value"]
        bridge.sync()
        current = registry.get_tool(old.name)
        assert current is not old and current.read_only is False
        assert frozen_registry.get_tool(old.name) is old
        assert old.get_schema().parameters == before and old.read_only is True
        assert (await old.execute({"value": "stale"})).is_error
        assert peer.calls == []
        assert connection.catalog_cache.get().tools[0].input_schema["required"] == ["value"]


@pytest.mark.asyncio
async def test_waiting_capture_uses_its_deadline_without_overwriting_the_fetch_owner_cooldown():
    peer = GatePeer(ready=True)
    await peer.connect()
    initial = await peer.list_tools()
    catalog = MCPToolCatalog(peer)
    catalog.initialize(initial, peer.instructions)
    catalog.notify_tools_changed(invalidate_cache=True)
    peer.listed.clear()
    peer.list_release = asyncio.Event()
    fetch = asyncio.create_task(catalog.refresh_after_notifications(1.0))
    try:
        await peer.listed.wait()
        retry_after = catalog.retry_after
        with pytest.raises(TimeoutError):
            await catalog.refresh_after_notifications(0.02)
        assert catalog.retry_after == retry_after and catalog.last_error is None
        assert peer.lists == 2 and not fetch.done()
        peer.list_release.set()
        await fetch
        assert catalog.notifications_current() and catalog.retry_after is None
        assert not catalog._refresh_waiters
    finally:
        fetch.cancel()
        await asyncio.gather(fetch, return_exceptions=True)
        await peer.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True], ids=["deadline", "cancellation"])
async def test_two_round_refresh_keeps_one_deadline_and_the_native_cancellation_bound(monkeypatch, cancel):
    client = MCPClient("bounded-catalog")
    client._connected = True
    initial = [definition()]
    client.publish_tools(initial)
    catalog = MCPToolCatalog(client)
    catalog.initialize(initial, "initial instructions")
    catalog.notify_tools_changed(invalidate_cache=True)
    second = asyncio.Event()
    calls = []

    async def listing(*, publish=True):
        assert publish is False
        calls.append(len(calls) + 1)
        if len(calls) == 1:
            await asyncio.sleep(0.03)
            catalog.notify_tools_changed(invalidate_cache=True)
            return [definition(read=False)]
        second.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(client, "list_tools", listing)
    started = asyncio.get_running_loop().time()
    refresh = asyncio.create_task(catalog.refresh_after_notifications(0.08))
    await second.wait()
    retry_after = catalog.retry_after
    if cancel:
        refresh.cancel()
        with pytest.raises(asyncio.CancelledError):
            await refresh
        assert catalog.retry_after <= retry_after
        assert 4.9 < catalog.retry_after - asyncio.get_running_loop().time() <= 5.0
        assert isinstance(catalog.last_error, asyncio.CancelledError)
    else:
        with pytest.raises(TimeoutError):
            await refresh
        assert asyncio.get_running_loop().time() - started < 0.13
        assert 4.9 < catalog.retry_after - asyncio.get_running_loop().time() <= 5.0
        assert isinstance(catalog.last_error, TimeoutError)
    assert calls == [1, 2] and catalog.revision == 0
    assert catalog.current_result.tools == tuple(initial)
    assert client._read_only_tools == {"inspect"}
    assert not catalog.notifications_current() and not catalog._refresh_waiters
    await catalog.refresh_after_notifications(0.1)
    assert calls == [1, 2]


CATALOG_PEER_SOURCE = r'''import json
import sys

generation = 0
page_requests = 0
mode = "stable"
pending_call = None

def send(payload):
    print(json.dumps({"jsonrpc": "2.0", **payload}), flush=True)

def changed():
    send({"method": "notifications/tools/list_changed"})

def tool(name, at):
    return {"name": name, "description": "catalog generation " + str(at),
        "inputSchema": {"type": "object", "properties": {
            "action": {"type": "string"}, "value": {"type": "string"}},
            "required": ["value"] if name == "fresh_tool" else []},
        "annotations": {"readOnlyHint": name != "fresh_tool"}}

def result(request_id, name, at):
    send({"id": request_id, "result": {"content": [{"type": "text",
        "text": json.dumps({"name": name, "generation": at, "page_requests": page_requests})}]}})

for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request:
        continue
    method = request["method"]
    if method == "initialize":
        send({"id": request["id"], "result": {
            "protocolVersion": request["params"]["protocolVersion"],
            "capabilities": {"tools": {"listChanged": True}, "resources": {}},
            "serverInfo": {"name": "notification-paged-peer", "version": "1"}}})
    elif method == "tools/list":
        page_requests += 1
        cursor = request.get("params", {}).get("cursor")
        if cursor is None:
            if mode == "fail":
                mode = "stable"
                send({"id": request["id"], "error": {"code": -32603,
                    "message": "real paged catalog error"}})
                continue
            at = generation
            if mode in ("churn_once", "churn"):
                generation += 1
                changed()
                if mode == "churn_once":
                    mode = "stable"
            send({"id": request["id"], "result": {
                "tools": [tool("inspect" if at == 0 else "fresh_tool", at)],
                "nextCursor": str(at)}})
        else:
            send({"id": request["id"], "result": {"tools": [tool("status", int(cursor))]}})
    elif method == "tools/call":
        name = request["params"]["name"]
        args = request["params"].get("arguments", {})
        at = generation
        if name not in ("inspect" if generation == 0 else "fresh_tool", "status"):
            send({"id": request["id"], "error": {"code": -32602, "message": "tool unavailable"}})
            continue
        action = args.get("action")
        if action in ("change", "churn_once", "churn", "fail", "hold"):
            generation += 1
            mode = action if action in ("churn_once", "churn", "fail") else "stable"
            changed()
        if action == "hold":
            pending_call = (request["id"], name, at)
        else:
            result(request["id"], name, generation)
    elif method == "resources/list":
        send({"id": request["id"], "result": {"resources": [{
            "uri": "catalog://healthy", "name": "healthy resource"}]}})
    elif method == "resources/templates/list":
        send({"id": request["id"], "result": {"resourceTemplates": [{
            "uriTemplate": "catalog://healthy/{id}", "name": "healthy template"}]}})
    elif method == "ping":
        if pending_call is not None:
            result(*pending_call)
            pending_call = None
        send({"id": request["id"], "result": {}})
'''


async def paged_manager(tmp_path):
    peer = tmp_path / "paged_peer.py"
    peer.write_text(CATALOG_PEER_SOURCE, encoding="utf-8")
    manager = MCPServerManager(tmp_path / "mcp.json", workspace_root=tmp_path,
        feature_flags=notification_flags(True))
    config = MCPServerConfig("notification", command=sys.executable,
        args=["-u", str(peer)], startup_timeout_sec=2, default_tools_approval_mode="approve")
    await manager.start_server(config)
    assert manager._servers[config.name].status == ServerStatus.CONNECTED
    return manager, manager.get_client(config.name)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode,refresh_pages", [("churn", 4), ("fail", 1)])
async def test_real_sdk_failed_paged_capture_retains_tools_resources_and_templates(tmp_path, caplog, mode, refresh_pages):
    manager, client = await paged_manager(tmp_path)
    try:
        initial = deepcopy(manager.get_all_tools()["notification"])
        before = json.loads((await client.call_tool("status", {})).text)["page_requests"]
        await client.call_tool("status", {"action": mode})
        assert manager._tool_refresh_tasks == {}
        await manager.capture_tool_catalogs()
        after = json.loads((await client.call_tool("status", {})).text)["page_requests"]
        assert after - before == refresh_pages
        assert manager.get_all_tools()["notification"] == initial
        assert client._read_only_tools == {"inspect", "status"}
        assert client.connected and manager.get_client("notification") is client
        assert manager._servers["notification"].status == ServerStatus.CONNECTED
        assert (await client.list_all_resource_items())[0]["uri"] == "catalog://healthy"
        assert (await client.list_all_resource_items(templates=True))[0]["uriTemplate"] == "catalog://healthy/{id}"
        await manager.capture_tool_catalogs()
        assert json.loads((await client.call_tool("status", {})).text)["page_requests"] == after
        catalog = manager._standalone_tool_catalogs["notification"]
        assert catalog.revision == 0 and not catalog.notifications_current()
        diagnostic = "MCP tool list changed during catalog refresh" if mode == "churn" else "real paged catalog error"
        assert diagnostic in str(catalog.last_error) and diagnostic in caplog.text
    finally:
        await manager.stop_all()
    assert client._lifecycle_task is None


@pytest.mark.asyncio
async def test_real_sdk_already_admitted_call_finishes_after_catalog_publication(tmp_path):
    manager, client = await paged_manager(tmp_path)
    catalog = manager._standalone_tool_catalogs["notification"]
    started = asyncio.Event()
    on_changed = client._on_tools_changed

    async def changed(name):
        await on_changed(name)
        started.set()

    client._on_tools_changed = changed
    old = MCPToolProxy("notification", manager.get_all_tools()["notification"][0], client, manager=manager)
    call = asyncio.create_task(old.execute({"action": "hold"}))
    try:
        async with asyncio.timeout(3):
            await started.wait()
            assert not call.done() and client._read_only_tools == {"inspect", "status"}
            await manager.capture_tool_catalogs()
            assert catalog.revision == 1 and client._read_only_tools == {"status"}
            assert not call.done()
            assert (await old.execute({})).is_error
            await client._session.send_ping()
            result = await call
        assert not result.is_error
        assert '"generation": 0' in result.content and '"name": "inspect"' in result.content
        assert old._tool_def.name == "inspect" and old.read_only is True
    finally:
        call.cancel()
        await asyncio.gather(call, return_exceptions=True)
        await manager.stop_all()


@pytest.mark.asyncio
async def test_real_sdk_notification_is_awaited_before_the_next_query_sampler_and_discovery(tmp_path):
    manager, client = await paged_manager(tmp_path)
    registry = ToolRegistry()
    bridge = MCPToolRegistry(registry, mcp_manager=manager)
    bridge.register_server_tools("notification", manager.get_all_tools()["notification"], client)
    registry.register(ToolSearchTool(registry))

    class RecordingSampler(LLMAdapter):
        def __init__(self):
            self._settings = LLMSettings(api_key="", tool_mode="direct", supports_search_tool=True)
            self.schemas = []
            self.observations = []

        async def simple_chat(self, messages, *, max_tokens=None):
            raise AssertionError("This test has no auxiliary model request")

        async def stream_chat(self, messages, tools=None, metadata=None):
            schema = {item["function"]["name"]: item["function"] for item in tools}
            self.schemas.append(deepcopy(schema))
            self.observations.append([{"name": tool.name, "read_only": tool.read_only,
                "approval_mode": tool._approval_mode, "cached": tool._from_cached_catalog}
                for tool in run.active_tool_registry.get_tools() if isinstance(tool, MCPToolProxy)])
            step = len(self.schemas)
            if step == 1:
                call = ToolCallEvent(id="initial-discovery", name="tool_search", arguments={"query": "catalog generation 0"})
            elif step == 2:
                assert "mcp__notification__inspect" in schema
                call = ToolCallEvent(id="change-catalog", name="mcp__notification__status", arguments={"action": "churn_once"})
            elif step == 3:
                assert "mcp__notification__inspect" not in schema
                assert manager.get_all_tools()["notification"][0].description == "catalog generation 2"
                call = ToolCallEvent(id="fresh-discovery", name="tool_search", arguments={"query": "catalog generation 2"})
            elif step == 4:
                assert schema["mcp__notification__fresh_tool"]["parameters"]["required"] == ["value"]
                call = ToolCallEvent(id="fresh-call", name="mcp__notification__fresh_tool", arguments={"value": "sampled"})
            else:
                assert '"generation": 2' in messages[-1].content
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="The refreshed operation completed.", phase="final_answer")
                yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")
                return
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[call])
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls")

    model = RecordingSampler()
    settings = AgentSettings(max_iterations=6, max_turn_seconds=10, stream_max_attempts=0, code_mode_only=False)
    permissions = PermissionSettings(require_confirm=[], require_diff_review=[])
    budget = TokenBudget(total=96000)
    session = AgentSession(llm=model, tool_registry=registry,
        artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"), owns_artifact_store=True,
        permission_checker=PermissionChecker(permissions, tmp_path),
        agent_settings=settings, token_budget=budget)
    state = AgentState(user_message="Use the catalog operation", conversation_id="notification-sampling", workspace_root=tmp_path)
    model_info = ModelDefinition(provider="custom", id="recording-sampler", name="Recording sampler",
        api="openai-responses", base_url="", supports_search_tool=True)
    execution = ModelExecutionSnapshot(config=AppConfig(llm=model._settings, agent=settings,
        permissions=permissions, token_budget=budget, feature_flags=notification_flags(True)),
        llm=model, provider=model_info.provider, model=model_info.id, model_info=model_info)
    run = RunContext(mcp_manager=manager, model_execution=execution)
    try:
        async with asyncio.timeout(10):
            events = [event async for event in QueryEngine().submit(QuerySubmission(
                user_message=state.user_message, session=session, state=state,
                runtime=AgentLoopSessionContext(workspace_root=tmp_path,
                    permission_context=PermissionContext(mode="bypass"), run_context=run)))]
        assert state.terminal_status == "completed", (
            model.observations,
            [(event.type, event.data.get("summary")) for event in events if event.type in {"error", "tool_result"}])
        assert len(model.schemas) == 5
        results = [event for event in events if event.type == "tool_result"]
        assert [event.data["id"] for event in results] == ["initial-discovery", "change-catalog", "fresh-discovery", "fresh-call"]
        assert all(not event.data["is_error"] for event in results)
        assert "mcp__notification__inspect" not in state.loaded_deferred_tools
        assert client._read_only_tools == {"status"}
        assert json.loads((await client.call_tool("status", {})).text)["page_requests"] == 6
    finally:
        await session.aclose()
        await manager.stop_all()
