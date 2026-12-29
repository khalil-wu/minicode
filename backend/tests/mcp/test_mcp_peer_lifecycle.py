from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from backend.feature_flags import FeatureFlags
from backend.mcp.client import MCPClient, MCPToolDef
from backend.mcp.manager import MCPServerConfig, ServerStatus
from backend.mcp.registry import MCPToolProxy, MCPToolRegistry
from backend.tests.support.mcp_peer import MCPPeer, manager_fixture
from backend.tools.registry import ToolRegistry


@pytest.mark.asyncio
async def test_prepared_mcp_call_cannot_move_endpoint_and_subscriptions_do_not_cross(tmp_path):
    manager = manager_fixture(tmp_path)
    clients = []
    def create(config, **kwargs):
        peer = MCPPeer(config.url)
        clients.append(peer)
        return peer
    manager._create_client = create
    config = MCPServerConfig("server", transport="http", url="https://old.invalid/mcp")
    await manager.start_server(config)
    registry = ToolRegistry()
    adapter = MCPToolRegistry(registry, mcp_manager=manager)
    adapter.register_server_tools(config.name, clients[0].tools, clients[0])
    fork = registry.fork()
    prepared = fork.get_tool("mcp__server__act")
    await manager.subscribe_resource(config.name, "private://old-account")
    manager.load_config = lambda: [replace(config, url="https://new.invalid/mcp")]
    await manager.reload_config()
    result = await prepared.execute({"prepared": "old"})
    assert result.is_error
    assert not clients[1].calls
    assert not clients[1].subscriptions
    fork.mcp_tool_registry.sync()
    refreshed = fork.get_tool(prepared.name)
    assert refreshed is not prepared
    assert registry.get_tool(prepared.name) is prepared
    assert not (await refreshed.execute({"prepared": "new"})).is_error
    await manager.stop_all()


@pytest.mark.asyncio
async def test_mcp_catalog_notification_retains_published_schema_until_sampling_capture(tmp_path):
    manager = manager_fixture(tmp_path)
    manager._feature_flags = FeatureFlags({"mcp_tool_list_changed": True})
    peer = MCPPeer("same")
    manager._create_client = lambda config, **kwargs: peer
    await manager.start_server(MCPServerConfig("server", command="python"))
    prepared = MCPToolProxy("server", peer.tools[0], peer, manager=manager)
    peer.list_entered.clear()
    peer.list_release = asyncio.Event()
    peer.tools = [MCPToolDef("fresh", "fresh", {"type": "object"})]
    manager._handle_tool_list_changed("server", peer)
    capture = asyncio.create_task(manager.capture_tool_catalogs())
    await peer.list_entered.wait()
    assert not (await prepared.execute({})).is_error
    assert peer.calls == [("act", {})]
    assert [tool.name for tool in manager.get_all_tools()["server"]] == ["act"]
    peer.list_release.set()
    await capture
    assert [tool.name for tool in manager.get_all_tools()["server"]] == ["fresh"]
    assert (await prepared.execute({})).is_error
    assert peer.calls == [("act", {})]
    await manager.stop_all()


@pytest.mark.asyncio
async def test_cancel_mcp_initialization_after_connect_closes_the_peer(tmp_path):
    manager = manager_fixture(tmp_path)
    peer = MCPPeer("cancel")
    peer.list_release = asyncio.Event()
    manager._create_client = lambda config, **kwargs: peer
    task = asyncio.create_task(manager.start_server(MCPServerConfig("server", command="python")))
    await peer.list_entered.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert peer.closed == 1
    assert not peer.connected
    assert manager._servers["server"].status is ServerStatus.OFFLINE


@pytest.mark.asyncio
async def test_structured_mcp_result_survives_sdk_and_tool_projection():
    client = MCPClient("structured")
    client._connected = True
    client._request = AsyncMock(return_value={"content": [], "structuredContent": {"answer": 42}, "_meta": {"ui/resourceUri": "ui://result"}})
    proxy = MCPToolProxy("structured", MCPToolDef("act", "act"), client)
    result = await proxy.execute({})
    assert json.loads(result.content.split("\nOutput:\n", 1)[1]) == {"answer": 42}
    assert result.mcp_result == {"content": [], "structuredContent": {"answer": 42}}
    assert result.runtime_metadata["mcp"]["_meta"] == {"ui/resourceUri": "ui://result"}
