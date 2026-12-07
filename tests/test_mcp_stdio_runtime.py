import asyncio
import json
import sys
from contextlib import asynccontextmanager
from pathlib import Path

import pytest

from backend.mcp.client import MCPClient
from backend.feature_flags import FeatureFlags
from backend.mcp.manager import MCPServerConfig, MCPServerManager, ServerStatus
from backend.services.mcp_service import list_mcp_inventory


def test_stdio_mcp_delegates_transport_and_session_lifecycle_to_official_sdk(monkeypatch) -> None:
    from mcp import types

    captured: dict[str, object] = {}

    @asynccontextmanager
    async def fake_stdio_client(parameters, **transport_kwargs):
        captured["transport_kwargs"] = transport_kwargs
        captured["parameters"] = parameters
        yield object(), object()

    class _FakeSession:
        def __init__(self, read_stream, write_stream, **kwargs):
            captured["streams"] = (read_stream, write_stream)
            captured["session_kwargs"] = kwargs

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_exc):
            assert captured["server_requests_cancelled"] == "mcp_elicitation_connection_closed"
            captured["session_closed"] = True

        async def cancel_all_server_requests(self, *, reason="mcp_elicitation_connection_closed"):
            captured["server_requests_cancelled"] = reason

        async def initialize(self):
            return types.InitializeResult(
                protocolVersion=types.LATEST_PROTOCOL_VERSION,
                capabilities=types.ServerCapabilities(tools=types.ToolsCapability()),
                serverInfo=types.Implementation(name="fake", version="1.0"),
            )

    async def run() -> None:
        client = MCPClient(
            "official-sdk-runtime-test",
            command="python",
            args=["server.py"],
            startup_timeout=1.0,
            request_timeout=1.0,
            tool_timeout=1.0,
        )
        await client.connect()
        assert client.connected
        assert client.server_capabilities.tools
        await client.close()

    monkeypatch.setattr("backend.mcp.client.bounded_local_stdio_client", fake_stdio_client)
    monkeypatch.setattr("backend.mcp.client._LifecycleClientSession", _FakeSession)
    asyncio.run(run())

    parameters = captured["parameters"]
    assert parameters.command
    assert parameters.args == ["server.py"]
    assert captured["transport_kwargs"]["max_line_bytes"] > 0
    assert captured["transport_kwargs"]["sandbox_executable"].command == parameters.command
    assert captured["session_closed"] is True


@pytest.mark.parametrize("failure_phase", ["session", "transport"])
def test_original_mcp_close_error_is_not_a_successful_transport_acknowledgement(monkeypatch, failure_phase):
    from mcp import types

    original = RuntimeError("original " + failure_phase + " close diagnostic")
    close_order: list[str] = []

    @asynccontextmanager
    async def controlled_transport(_parameters, **_transport_kwargs):
        yield object(), object()
        if failure_phase == "transport":
            raise original

    class ControlledSession:
        def __init__(self, *_streams, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_exc):
            assert close_order == ["cancel_server_requests"]
            close_order.append("session_exit")
            if failure_phase == "session":
                raise original

        async def cancel_all_server_requests(self, *, reason="mcp_elicitation_connection_closed"):
            assert reason == "mcp_elicitation_connection_closed"
            close_order.append("cancel_server_requests")

        async def initialize(self):
            return types.InitializeResult(protocolVersion=types.LATEST_PROTOCOL_VERSION,
                capabilities=types.ServerCapabilities(tools=types.ToolsCapability()),
                serverInfo=types.Implementation(name="controlled-close-boundary", version="1.0"))

    async def run():
        client = MCPClient("actual-close-owner", command="controlled-fixture", startup_timeout=1)
        await client.connect()
        assert client.connected
        with pytest.raises(RuntimeError, match="original " + failure_phase + " close diagnostic") as raised:
            await client.close()
        assert raised.value is original
        assert close_order == ["cancel_server_requests", "session_exit"]
        assert client._lifecycle_task.done() and client._lifecycle_task.exception() is original
        assert client._cleanup_completed_at is None
        assert client._lifecycle_task is not None and client._close_event is not None

    monkeypatch.setattr("backend.mcp.client.bounded_local_stdio_client", controlled_transport)
    monkeypatch.setattr("backend.mcp.client._LifecycleClientSession", ControlledSession)
    asyncio.run(run())


def test_stdio_mcp_reports_immediate_process_exit() -> None:
    async def run() -> None:
        client = MCPClient(
            "immediate-exit-test",
            command="python",
            args=["-c", "raise SystemExit(7)"],
            startup_timeout=1.0,
            request_timeout=1.0,
            tool_timeout=1.0,
        )
        try:
            await client.connect()
        finally:
            await client.close()

    with pytest.raises(ConnectionError) as exc_info:
        asyncio.run(run())

    assert "immediate-exit-test" in str(exc_info.value)
    assert "connection failed" in str(exc_info.value)


def test_stdio_mcp_notifies_immediately_when_server_exits_after_catalog(
    tmp_path: Path,
) -> None:
    server = tmp_path / "exit_after_catalog.py"
    server.write_text(
        """
import json
import sys

for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    if method == "initialize":
        result = {
            "protocolVersion": message["params"]["protocolVersion"],
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "exit-after-catalog", "version": "1.0"},
        }
    elif method == "tools/list":
        result = {"tools": []}
    else:
        continue
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}) + "\\n")
    sys.stdout.flush()
    if method == "tools/list":
        break
""".strip(),
        encoding="utf-8",
    )

    async def run() -> None:
        disconnected = asyncio.Event()

        async def on_disconnect(_server_name: str) -> None:
            disconnected.set()

        client = MCPClient(
            "exit-after-catalog",
            command=sys.executable,
            args=[str(server)],
            on_disconnect=on_disconnect,
            startup_timeout=2.0,
            request_timeout=2.0,
            tool_timeout=2.0,
        )
        await client.connect()
        assert await client.list_tools() == []
        await asyncio.wait_for(disconnected.wait(), timeout=2.0)
        assert client.connected is False
        assert await client.close() is True

    asyncio.run(run())


def test_stdio_catalog_notifications_survive_startup_refresh_and_catalog_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog
) -> None:
    async def run() -> None:
        notices = [asyncio.Event(), asyncio.Event(), asyncio.Event()]
        notifications: list[str] = []
        statuses: list[ServerStatus] = []

        async def on_status(name, status):
            statuses.append(status)

        manager = MCPServerManager(
            tmp_path / ".mcp.json", workspace_root=None, on_status_change=on_status,
            feature_flags=FeatureFlags({"mcp_tool_list_changed": True}),
        )
        create_client = manager._create_client

        def instrument_client(config, **kwargs):
            client = create_client(config, **kwargs)
            on_changed = client._on_tools_changed

            async def record_notification(name):
                await on_changed(name)
                notifications.append(name)
                if len(notifications) <= len(notices):
                    notices[len(notifications) - 1].set()

            client._on_tools_changed = record_notification
            return client

        monkeypatch.setattr(manager, "_create_client", instrument_client)
        config = MCPServerConfig(
            name="catalog-fixture",
            command=sys.executable,
            args=[str(Path(__file__).parent / "fixtures" / "mcp_catalog_server.py")],
            startup_timeout_sec=3,
        )
        startup = asyncio.create_task(manager.start_server(config))
        client = None
        capture = None
        try:
            async with asyncio.timeout(15):
                await notices[0].wait()
                state = manager._servers[config.name]
                client = state.client
                assert state.status == ServerStatus.STARTING
                await client._session.send_ping()
                await startup
                assert [tool.name for tool in state.tools] == ["startup_stale"]
                assert len(notifications) == 1 and manager._tool_refresh_tasks == {}
                restore_failure = {"operation": "resource_restore", "message": "resource unavailable"}
                state.operation_failures["resource_restore"] = restore_failure
                capture = asyncio.create_task(manager.capture_tool_catalogs())
                await notices[1].wait()
                assert state.status == ServerStatus.CONNECTED
                assert [tool.name for tool in state.tools] == ["startup_stale"]
                await client._session.send_ping()
                await capture
                await notices[2].wait()
                catalog = manager._standalone_tool_catalogs[config.name]
                assert catalog.last_error is not None
                assert [tool.name for tool in state.tools] == ["startup_stale"]
                assert state.status == ServerStatus.CONNECTED and client.connected
                assert state.operation_failures == {"resource_restore": restore_failure}
                await manager.capture_tool_catalogs()
                assert [tool.name for tool in state.tools] == ["startup_stale"]
                await asyncio.sleep(5.01)
                await manager.capture_tool_catalogs()

            assert notifications == [config.name] * 3
            assert ServerStatus.ERROR not in statuses
            assert state.status == ServerStatus.CONNECTED
            assert state.last_error == ""
            assert state.operation_failures == {"resource_restore": restore_failure}
            assert state.client is client
            assert client.connected
            assert [(tool.name, tool.description) for tool in state.tools] == [
                ("fresh_tool", "catalog request 4")
            ]
            assert manager._tool_refresh_tasks == {}
            assert manager._pending_tool_refreshes == {}
            assert catalog.last_error is None and catalog.notifications_current()
            assert "tool catalog refresh failed; retaining the previous catalog" in caplog.text
        finally:
            if capture is not None and not capture.done():
                capture.cancel()
                await asyncio.gather(capture, return_exceptions=True)
            if not startup.done():
                startup.cancel()
            await asyncio.gather(startup, return_exceptions=True)
            assert await manager.stop_server(config.name)
        assert client is not None and client._lifecycle_task is None
        assert manager._servers[config.name].status == ServerStatus.OFFLINE

    asyncio.run(run())


def _contract_config(mode: str) -> MCPServerConfig:
    return MCPServerConfig(
        name="contract-fixture",
        command=sys.executable,
        args=[str(Path(__file__).parent / "fixtures" / "mcp_contract_server.py"), mode],
        startup_timeout_sec=3,
    )


def test_stdio_resources_and_prompts_work_without_tools_capability(tmp_path: Path) -> None:
    async def run() -> None:
        manager = MCPServerManager(tmp_path / ".mcp.json", workspace_root=None)
        config = _contract_config("inventory-only")
        try:
            await manager.start_server(config)
            state = manager._servers[config.name]
            assert state.status == ServerStatus.CONNECTED
            assert state.tools == []
            client = manager.get_client(config.name)
            assert client is not None
            assert not client.server_capabilities.tools
            assert client.server_capabilities.resources
            assert client.server_capabilities.prompts

            inventory = await list_mcp_inventory(manager, config.name, cleanup_tasks=set())
            assert [resource["uri"] for resource in inventory["resources"]] == ["fixture://guide"]
            assert [prompt["name"] for prompt in inventory["prompts"]] == ["review"]
            assert await client.read_resource("fixture://guide") == [
                {"uri": "fixture://guide", "text": "RESOURCE_MARKER"},
            ]
            assert await client.get_prompt("review") == "user: PROMPT_MARKER"
        finally:
            assert await manager.stop_server(config.name)

    asyncio.run(run())


def test_stdio_invalid_tool_result_preserves_live_client_and_stop_ownership(tmp_path: Path) -> None:
    async def run() -> None:
        manager = MCPServerManager(tmp_path / ".mcp.json", workspace_root=None)
        config = _contract_config("tools")
        client = None
        try:
            await manager.start_server(config)
            client = manager.get_client(config.name)
            assert client is not None
            lifecycle = client._lifecycle_task

            invalid = await client.call_tool("inspect", {"behavior": "invalid"})
            assert not invalid.is_error
            assert invalid.structured_content == {"count": "invalid"}
            assert invalid.content == [{"type": "text", "text": "TOOL_MARKER"}]
            assert invalid.wire_result["structuredContent"] == {"count": "invalid"}
            await client._session.send_ping()
            assert manager._servers[config.name].status == ServerStatus.CONNECTED
            assert manager.get_client(config.name) is client
            assert client.connected
            assert client._lifecycle_task is lifecycle and not lifecycle.done()

            valid = await client.call_tool("inspect", {"behavior": "valid"})
            assert not valid.is_error
            assert valid.text == "TOOL_MARKER"
        finally:
            try:
                assert await manager.stop_server(config.name)
                if client is not None:
                    assert client._lifecycle_task is None
            finally:
                if client is not None:
                    await client.close()
        assert lifecycle.done()
        assert client._lifecycle_task is None
        assert manager._servers[config.name].status == ServerStatus.OFFLINE

    asyncio.run(run())


def test_stdio_actual_transport_exit_still_notifies_manager_after_tool_call(tmp_path: Path) -> None:
    async def run() -> None:
        disconnected = asyncio.Event()

        async def on_status(name, status):
            if status == ServerStatus.ERROR:
                disconnected.set()

        manager = MCPServerManager(
            tmp_path / ".mcp.json", workspace_root=None, on_status_change=on_status
        )
        config = _contract_config("tools")
        client = None
        try:
            await manager.start_server(config)
            client = manager.get_client(config.name)
            assert client is not None
            lifecycle = client._lifecycle_task
            async with asyncio.timeout(5):
                result = await client.call_tool("inspect", {"behavior": "exit"})
                assert result.is_error
                await disconnected.wait()
                await lifecycle
            state = manager._servers[config.name]
            assert state.status == ServerStatus.ERROR
            assert state.last_error == "MCP stdio transport closed"
            assert state.client is client
            assert not client.connected
            assert manager._reconnect_tasks == {}
            assert await manager.stop_server(config.name)
            assert state.client is None
        finally:
            assert await manager.stop_server(config.name)
            if client is not None:
                await client.close()

    asyncio.run(run())
