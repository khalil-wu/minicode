"""Timeout and cancellation policy for the official MCP session transport."""

import asyncio

import pytest

from mcp import types
from mcp.shared.exceptions import McpError

from backend.mcp.client import MCPClient, MCPTransport
from backend.async_cleanup import CleanupReceipt


def test_read_only_tool_timeout_is_not_retried() -> None:
    class _Session:
        def __init__(self) -> None:
            self.calls = 0

        async def send_request(self, *_args, **_kwargs):
            self.calls += 1
            raise McpError(types.ErrorData(code=408, message="Timed out waiting for response"))

    session = _Session()
    client = MCPClient(
        "remote",
        transport=MCPTransport.HTTP,
        url="https://mcp.example/mcp",
    )
    client._connected = True
    client._session = session
    client._read_only_tools.add("search")

    result = asyncio.run(client.call_tool("search", {"query": "official SDK"}))

    assert result.is_error
    assert result.text == "Tool call timed out"
    assert session.calls == 1


def test_mutating_tool_timeout_is_not_retried() -> None:
    class _Session:
        def __init__(self) -> None:
            self.calls = 0

        async def send_request(self, *_args, **_kwargs):
            self.calls += 1
            raise McpError(types.ErrorData(code=408, message="Timed out waiting for response"))

    session = _Session()
    client = MCPClient(
        "remote",
        transport=MCPTransport.HTTP,
        url="https://mcp.example/mcp",
    )
    client._connected = True
    client._session = session

    result = asyncio.run(client.call_tool("delete", {}))

    assert result.is_error
    assert result.text == "Tool call timed out"
    assert session.calls == 1


def test_tool_call_cancellation_propagates_to_the_sdk_request() -> None:
    started = asyncio.Event()
    cancelled = asyncio.Event()

    class _Session:
        async def send_request(self, *_args, **_kwargs):
            started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise

    async def scenario() -> None:
        client = MCPClient(
            "remote",
            transport=MCPTransport.HTTP,
            url="https://mcp.example/mcp",
        )
        client._connected = True
        client._session = _Session()
        cancel_event = asyncio.Event()
        task = asyncio.create_task(client.call_tool(
            "search",
            {"query": "cancel"},
            request_owner={"cancel_event": cancel_event},
        ))
        await started.wait()
        cancel_event.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert cancelled.is_set()

    asyncio.run(scenario())


def test_close_drains_active_sdk_tool_calls_before_transport_close() -> None:
    started = asyncio.Event()
    cancelled = asyncio.Event()

    class _Session:
        async def send_request(self, *_args, **_kwargs):
            started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise

    async def scenario() -> None:
        client = MCPClient(
            "remote",
            transport=MCPTransport.HTTP,
            url="https://mcp.example/mcp",
        )
        client._connected = True
        client._session = _Session()
        call = asyncio.create_task(client.call_tool("wait", {}))
        await started.wait()

        assert await client.close()
        assert cancelled.is_set()
        with pytest.raises(asyncio.CancelledError):
            await call

    asyncio.run(scenario())


def test_close_exposes_pending_cleanup_when_request_misses_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def pending_receipt(*_args, **_kwargs) -> CleanupReceipt:
        return CleanupReceipt(
            requested=True,
            acknowledged=False,
            completed=False,
            timed_out=True,
            pending=1,
        )

    async def scenario() -> None:
        client = MCPClient(
            "remote",
            transport=MCPTransport.HTTP,
            url="https://mcp.example/mcp",
        )
        client._connected = True
        pending = asyncio.create_task(asyncio.Event().wait())
        client._active_request_tasks.add(pending)
        monkeypatch.setattr(
            "backend.mcp.client.cancel_and_drain_receipt",
            pending_receipt,
        )

        assert await client.close() is False
        assert client.cleanup_status["pending"] is True
        assert client.cleanup_status["reason"] == "active_requests_pending"
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)

    asyncio.run(scenario())


class _LoopbackHttpMcpPeer:
    """Real loopback Streamable HTTP MCP ASGI server for 404 session-expiry tests."""

    def __init__(self) -> None:
        from fastapi import FastAPI, Request
        from fastapi.responses import JSONResponse, Response

        self.app = FastAPI()
        self.sessions: dict[str, dict[str, object]] = {}
        self.deleted_sessions: list[str] = []
        self.initialize_count = 0
        self.next_session_seq = 0
        self.fail_next_initialize_404 = False
        self.reject_subscribe_once = False
        self.reinit_delay = 0.0
        self.reinit_entered = asyncio.Event()
        self.requests: list[dict[str, object]] = []

        @self.app.api_route("/mcp", methods=["GET", "POST", "DELETE"])
        async def handle(request: Request) -> Response:
            sid = request.headers.get("mcp-session-id", "")
            if request.method == "DELETE":
                if sid in self.sessions:
                    self.sessions[sid]["deleted"] = True
                self.deleted_sessions.append(sid)
                self.requests.append({"method": "DELETE", "sid": sid})
                return Response(status_code=200)
            if request.method == "GET":
                if sid not in self.sessions or self.sessions[sid]["deleted"]:
                    return Response(status_code=404)
                return Response(status_code=202)
            body = await request.json()
            rpc_method = body.get("method")
            rid = body.get("id")
            params = body.get("params") or {}
            if rpc_method == "initialize":
                self.initialize_count += 1
                if self.reinit_delay > 0 and self.initialize_count > 1:
                    self.reinit_entered.set()
                    await asyncio.sleep(self.reinit_delay)
                if self.fail_next_initialize_404:
                    self.fail_next_initialize_404 = False
                    self.requests.append({"method": "initialize", "sid": "", "status": 404})
                    return Response(status_code=404)
                self.next_session_seq += 1
                sid = f"sess-{self.next_session_seq}"
                self.sessions[sid] = {"deleted": False, "subscriptions": set()}
            self.requests.append({"method": rpc_method, "sid": sid, "rid": rid, "params": params})
            if sid not in self.sessions or self.sessions[sid]["deleted"]:
                return Response(status_code=404)
            if rid is None:
                return Response(status_code=202)
            if rpc_method == "initialize":
                result = {
                    "protocolVersion": params.get("protocolVersion", "2025-06-18"),
                    "serverInfo": {"name": "loopback-http-mcp", "version": "1.0"},
                    "capabilities": {"tools": {}, "resources": {"subscribe": True}},
                }
                return JSONResponse(
                    {"jsonrpc": "2.0", "id": rid, "result": result},
                    headers={"Mcp-Session-Id": sid},
                )
            if rpc_method == "tools/list":
                result = {
                    "tools": [
                        {
                            "name": name,
                            "description": name,
                            "inputSchema": {"type": "object", "properties": {}},
                        }
                        for name in (
                            "echo",
                            "rpc_error",
                            "fake_200_terminated",
                            "tool_is_error",
                            "auth_401",
                        )
                    ]
                }
                return JSONResponse({"jsonrpc": "2.0", "id": rid, "result": result})
            if rpc_method == "resources/subscribe":
                if self.reject_subscribe_once:
                    self.reject_subscribe_once = False
                    return JSONResponse(
                        {"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": "subscribe refused"}}
                    )
                self.sessions[sid]["subscriptions"].add(params["uri"])
                return JSONResponse({"jsonrpc": "2.0", "id": rid, "result": {}})
            if rpc_method == "resources/read":
                uri = params["uri"]
                return JSONResponse(
                    {
                        "jsonrpc": "2.0",
                        "id": rid,
                        "result": {"contents": [{"uri": uri, "mimeType": "text/plain", "text": f"read:{uri}:{sid}"}]},
                    }
                )
            if rpc_method == "tools/call":
                name = params.get("name")
                args = params.get("arguments") or {}
                if name == "echo":
                    return JSONResponse(
                        {
                            "jsonrpc": "2.0",
                            "id": rid,
                            "result": {"content": [{"type": "text", "text": f"echo:{args.get('x', '')}:{sid}"}], "isError": False},
                        }
                    )
                if name == "rpc_error":
                    return JSONResponse(
                        {"jsonrpc": "2.0", "id": rid, "error": {"code": -32602, "message": "Invalid tool params"}}
                    )
                if name == "fake_200_terminated":
                    return JSONResponse(
                        {"jsonrpc": "2.0", "id": rid, "error": {"code": 32600, "message": "Session terminated"}}
                    )
                if name == "tool_is_error":
                    return JSONResponse(
                        {
                            "jsonrpc": "2.0",
                            "id": rid,
                            "result": {"content": [{"type": "text", "text": "tool business error"}], "isError": True},
                        }
                    )
                if name == "auth_401":
                    return Response(status_code=401)
            return JSONResponse({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "Method not found"}})

    def expire_session(self, sid: str) -> None:
        self.sessions[sid]["deleted"] = True


async def _start_loopback_peer():
    import socket
    import uvicorn

    peer = _LoopbackHttpMcpPeer()
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    sock.listen(128)
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(peer.app, host="127.0.0.1", port=port, log_level="warning"))
    task = asyncio.create_task(server.serve(sockets=[sock]))
    while not server.started:
        await asyncio.sleep(0.01)

    async def stop() -> None:
        server.should_exit = True
        await asyncio.gather(task, return_exceptions=True)
        sock.close()

    return peer, f"http://127.0.0.1:{port}/mcp", stop


def test_http_session_expiry_real_404_recovers_concurrent_calls_and_resources_with_single_reinit() -> None:
    async def scenario() -> None:
        peer, url, stop = await _start_loopback_peer()
        client_a = MCPClient("srv", transport=MCPTransport.HTTP, url=url, startup_timeout=5.0, tool_timeout=5.0)
        client_b = MCPClient("srv", transport=MCPTransport.HTTP, url=url, startup_timeout=5.0, tool_timeout=5.0)
        try:
            await client_a.connect()
            await client_b.connect()
            sid_a1 = client_a.http_session_id
            sid_b1 = client_b.http_session_id
            assert sid_a1 and sid_b1 and sid_a1 != sid_b1
            assert peer.initialize_count == 2

            assert await client_a.subscribe_resource("audit://res/1") is True
            assert (await client_a.call_tool("echo", {"x": "warm"})).text == f"echo:warm:{sid_a1}"

            # Expire only chat A's HTTP session on the peer; chat B remains valid.
            peer.expire_session(sid_a1)

            res1, res2, read_res = await asyncio.gather(
                client_a.call_tool("echo", {"x": "c1"}),
                client_a.call_tool("echo", {"x": "c2"}),
                client_a.read_resource("audit://res/1"),
            )
            sid_a2 = client_a.http_session_id
            assert sid_a2 and sid_a2 != sid_a1
            # Single-flight re-init across all 3 concurrent expired requests!
            assert peer.initialize_count == 3
            assert not res1.is_error and res1.text == f"echo:c1:{sid_a2}"
            assert not res2.is_error and res2.text == f"echo:c2:{sid_a2}"
            assert read_res[0]["text"] == f"read:audit://res/1:{sid_a2}"
            assert client_a.list_resource_subscriptions() == ["audit://res/1"]

            # Next normal turn keeps using sid_a2 without re-initializing.
            assert (await client_a.call_tool("echo", {"x": "next"})).text == f"echo:next:{sid_a2}"
            assert peer.initialize_count == 3

            # Chat B is untouched and still uses sid_b1.
            assert client_b.http_session_id == sid_b1
            assert (await client_b.call_tool("echo", {"x": "b"})).text == f"echo:b:{sid_b1}"

            # If restoring a subscription fails after recovery, do not falsely report subscribed.
            peer.expire_session(sid_a2)
            peer.reject_subscribe_once = True
            after_refuse = await client_a.call_tool("echo", {"x": "after-sub-fail"})
            sid_a3 = client_a.http_session_id
            assert sid_a3 and sid_a3 != sid_a2
            assert not after_refuse.is_error and after_refuse.text == f"echo:after-sub-fail:{sid_a3}"
            assert client_a.list_resource_subscriptions() == []
            assert "audit://res/1" in client_a._subscription_restore_errors
        finally:
            await client_a.close()
            await client_b.close()
            await stop()

    asyncio.run(scenario())


def test_http_non_expiry_errors_and_unsessioned_404_never_trigger_reinit() -> None:
    async def scenario() -> None:
        peer, url, stop = await _start_loopback_peer()
        client = MCPClient("srv", transport=MCPTransport.HTTP, url=url, startup_timeout=5.0, tool_timeout=5.0)
        unsessioned = MCPClient("srv", transport=MCPTransport.HTTP, url=url, startup_timeout=2.0, tool_timeout=2.0)
        try:
            await client.connect()
            sid1 = client.http_session_id
            assert peer.initialize_count == 1

            rpc_err = await client.call_tool("rpc_error", {})
            assert rpc_err.is_error and "-32602" in rpc_err.text
            fake_200 = await client.call_tool("fake_200_terminated", {})
            assert fake_200.is_error and "Session terminated" in fake_200.text
            is_err = await client.call_tool("tool_is_error", {})
            assert is_err.is_error and is_err.text == "tool business error"
            assert peer.initialize_count == 1
            assert client.http_session_id == sid1

            # HTTP 401 terminates the transport cleanly and must NOT trigger session-expiry reinit.
            auth_err = await client.call_tool("auth_401", {})
            assert auth_err.is_error
            assert peer.initialize_count == 1

            # 404 without an established Mcp-Session-Id (initial handshake 404) must fail instead of looping.
            peer.fail_next_initialize_404 = True
            with pytest.raises(Exception):
                await unsessioned.connect()
            assert peer.initialize_count == 2
        finally:
            await client.close()
            await unsessioned.close()
            await stop()

    asyncio.run(scenario())


def test_http_session_expiry_respects_timeout_budget_and_cancellation() -> None:
    async def scenario() -> None:
        peer, url, stop = await _start_loopback_peer()
        client = MCPClient("srv", transport=MCPTransport.HTTP, url=url, startup_timeout=5.0, tool_timeout=0.25)
        client2 = MCPClient("srv", transport=MCPTransport.HTTP, url=url, startup_timeout=5.0, tool_timeout=5.0)
        try:
            await client.connect()
            sid1 = client.http_session_id
            peer.expire_session(sid1)
            peer.reinit_delay = 0.6
            timed_out = await client.call_tool("echo", {"x": "timeout"})
            assert timed_out.is_error
            assert timed_out.text == "Tool call timed out"

            # Separate connected client tests explicit cancel_event cancellation mid-recovery.
            peer.reinit_delay = 0.0
            await client2.connect()
            sid2 = client2.http_session_id
            assert sid2
            peer.reinit_entered.clear()
            peer.reinit_delay = 1.0
            peer.expire_session(sid2)
            cancel_event = asyncio.Event()
            task = asyncio.create_task(
                client2.call_tool("echo", {"x": "cancel"}, request_owner={"cancel_event": cancel_event})
            )
            await asyncio.wait_for(peer.reinit_entered.wait(), 2.0)
            cancel_event.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 2.0)
        finally:
            await client.close()
            await client2.close()
            await stop()

    asyncio.run(scenario())


def test_http_recovery_through_manager_handles_sibling_trio_and_blocks_dispatched_side_effect_replay(tmp_path) -> None:
    import json
    import socket
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse, Response
    import uvicorn
    from backend.mcp.manager import MCPServerConfig, MCPServerManager, ServerStatus
    from backend.tools.mcp_tools import ReadMcpResourceTool

    class _SiblingPeer:
        def __init__(self) -> None:
            self.app = FastAPI()
            self.sessions: dict[str, dict] = {}
            self.next_seq = 0
            self.initialize_count = 0
            self.mutating_exec_count = 0
            self.slow_404_entered = asyncio.Event()
            self.release_slow_404 = asyncio.Event()
            self.mutating_entered = asyncio.Event()
            self.release_drop = asyncio.Event()

            @self.app.get("/mcp")
            async def sse_get(request: Request):
                sid = request.headers.get("mcp-session-id", "")
                if sid not in self.sessions or self.sessions[sid]["deleted"]:
                    return Response(status_code=404)
                return Response(status_code=405)

            @self.app.delete("/mcp")
            async def sse_delete(request: Request):
                sid = request.headers.get("mcp-session-id", "")
                if sid in self.sessions:
                    self.sessions[sid]["deleted"] = True
                return Response(status_code=200)

            @self.app.post("/mcp")
            async def rpc_post(request: Request):
                sid = request.headers.get("mcp-session-id", "")
                body = await request.json()
                method = body.get("method")
                rid = body.get("id")
                params = body.get("params") or {}
                if method == "initialize":
                    self.initialize_count += 1
                    self.next_seq += 1
                    sid = f"trio-{self.next_seq}"
                    self.sessions[sid] = {"deleted": False}
                if sid not in self.sessions:
                    return Response(status_code=404)
                if self.sessions[sid]["deleted"]:
                    if method == "tools/call" and params.get("name") == "fast_delayed_404":
                        self.slow_404_entered.set()
                        await self.release_slow_404.wait()
                    return Response(status_code=404)
                if rid is None:
                    return Response(status_code=202)
                if method == "initialize":
                    return JSONResponse(
                        {"jsonrpc": "2.0", "id": rid, "result": {
                            "protocolVersion": params.get("protocolVersion", "2025-06-18"),
                            "serverInfo": {"name": "trio-peer", "version": "1.0"},
                            "capabilities": {"tools": {}, "resources": {}},
                        }},
                        headers={"Mcp-Session-Id": sid},
                    )
                if method == "tools/list":
                    return JSONResponse({"jsonrpc": "2.0", "id": rid, "result": {"tools": [
                        {"name": n, "description": n, "inputSchema": {"type": "object", "properties": {}}}
                        for n in ("slow", "fast_delayed_404", "mutating_drop")
                    ]}})
                if method == "resources/read":
                    uri = params["uri"]
                    return JSONResponse({"jsonrpc": "2.0", "id": rid, "result": {
                        "contents": [{"uri": uri, "mimeType": "text/plain", "text": f"res:{uri}:{sid}"}],
                    }})
                if method == "tools/call":
                    name = params.get("name")
                    if name in {"slow", "fast_delayed_404"}:
                        return JSONResponse({"jsonrpc": "2.0", "id": rid, "result": {
                            "content": [{"type": "text", "text": f"{name}:{sid}"}], "isError": False,
                        }})
                    if name == "mutating_drop":
                        self.mutating_exec_count += 1
                        self.mutating_entered.set()
                        await self.release_drop.wait()
                        return Response(status_code=500)
                return JSONResponse({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "not found"}})

    async def scenario() -> None:
        peer = _SiblingPeer()
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.bind(("127.0.0.1", 0))
        sock.listen(128)
        port = sock.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(peer.app, host="127.0.0.1", port=port, log_level="warning"))
        srv_task = asyncio.create_task(server.serve(sockets=[sock]))
        while not server.started:
            await asyncio.sleep(0.01)

        url = f"http://127.0.0.1:{port}/mcp"
        cfg = MCPServerConfig("trio", source="user", transport="http", url=url, tool_timeout_sec=5.0)
        cfg_path = tmp_path / "mcp.json"
        cfg_path.write_text(json.dumps({"servers": {"trio": {"transport": "http", "url": url}}}), encoding="utf-8")
        manager = MCPServerManager(
            config_path=cfg_path,
            workspace_root=tmp_path,
            runtime_configs=(cfg,),
            managed_settings_dir=tmp_path / "managed",
            requirements_path=tmp_path / "requirements.toml",
        )
        try:
            await manager.start_server(cfg)
            assert manager._servers["trio"].status is ServerStatus.CONNECTED
            client = manager.get_client("trio")
            assert client is not None
            sid1 = client.http_session_id
            assert sid1 == "trio-1"

            # Trigger session expiry with slow getting immediate 404, fast_delayed_404 holding 404 briefly,
            # and ReadMcpResourceTool entering via manager.prepare_server_call + get_client mid-recovery.
            peer.sessions[sid1]["deleted"] = True
            read_tool = ReadMcpResourceTool(manager)
            read_tool.prepare_call = manager.prepare_server_call

            async def run_fast_and_read():
                fast_task = asyncio.create_task(client.call_tool("fast_delayed_404", {}))
                await asyncio.wait_for(peer.slow_404_entered.wait(), 3.0)
                slow_task = asyncio.create_task(client.call_tool("slow", {}))
                await asyncio.sleep(0.05)
                peer.release_slow_404.set()
                read_task = asyncio.create_task(read_tool.execute({"server": "trio", "uri": "trio://item/1"}))
                return await asyncio.gather(slow_task, fast_task, read_task)

            slow_res, fast_res, read_res = await run_fast_and_read()
            sid2 = client.http_session_id
            assert sid2 and sid2 != sid1
            assert peer.initialize_count == 2
            assert not slow_res.is_error and slow_res.text == f"slow:{sid2}"
            assert not fast_res.is_error and fast_res.text == f"fast_delayed_404:{sid2}"
            assert not read_res.is_error and f"res:trio://item/1:{sid2}" in read_res.content

            # Dispatched mutating request that never received 404 must NOT replay if sibling triggers 404 recovery.
            mut_task = asyncio.create_task(client.call_tool("mutating_drop", {}))
            await asyncio.wait_for(peer.mutating_entered.wait(), 3.0)
            peer.sessions[sid2]["deleted"] = True
            sibling_res = await client.call_tool("slow", {})
            peer.release_drop.set()
            mut_res = await mut_task
            assert not sibling_res.is_error
            assert mut_res.is_error
            assert peer.mutating_exec_count == 1
        finally:
            peer.release_slow_404.set()
            peer.release_drop.set()
            await manager.stop_all()
            server.should_exit = True
            await asyncio.gather(srv_task, return_exceptions=True)
            sock.close()

    asyncio.run(scenario())


def test_http_500_through_manager_delivers_tool_error_without_user_cancel_or_replay(tmp_path) -> None:
    import json
    import socket
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse, Response
    import uvicorn
    from backend.environments import EnvironmentManager
    from backend.workspace.executor_local import LocalExecutionEnvironmentBackend
    from backend.mcp.connections import MCPConnectionPool
    from backend.mcp.environment_runtime import MCPEnvironmentRuntime
    from backend.mcp.manager import MCPServerConfig, MCPServerManager, ServerStatus
    from backend.mcp.registry import MCPToolRegistry
    from backend.permissions.context import PermissionContext, ToolExecutionContext
    from backend.tools.registry import ToolRegistry

    class _Http500Peer:
        def __init__(self) -> None:
            self.app = FastAPI()
            self.sessions: dict[str, dict] = {}
            self.next_seq = 0
            self.effects: list[dict[str, str]] = []
            self.slow_entered = asyncio.Event()

            @self.app.get("/mcp")
            async def sse_get(request: Request):
                sid = request.headers.get("mcp-session-id", "")
                if sid not in self.sessions or self.sessions[sid]["deleted"]:
                    return Response(status_code=404)
                return Response(status_code=405)

            @self.app.delete("/mcp")
            async def sse_delete(request: Request):
                sid = request.headers.get("mcp-session-id", "")
                if sid in self.sessions:
                    self.sessions[sid]["deleted"] = True
                return Response(status_code=200)

            @self.app.post("/mcp")
            async def rpc_post(request: Request):
                sid = request.headers.get("mcp-session-id", "")
                body = await request.json()
                method = body.get("method")
                rid = body.get("id")
                params = body.get("params") or {}
                if method == "initialize":
                    self.next_seq += 1
                    sid = f"http500-sess-{self.next_seq}"
                    self.sessions[sid] = {"deleted": False}
                if sid not in self.sessions or self.sessions[sid]["deleted"]:
                    return Response(status_code=404)
                if rid is None:
                    return Response(status_code=202)
                if method == "initialize":
                    return JSONResponse(
                        {"jsonrpc": "2.0", "id": rid, "result": {
                            "protocolVersion": params.get("protocolVersion", "2025-06-18"),
                            "serverInfo": {"name": "http500-peer", "version": "1.0"},
                            "capabilities": {"tools": {}},
                        }},
                        headers={"Mcp-Session-Id": sid},
                    )
                if method == "tools/list":
                    return JSONResponse({"jsonrpc": "2.0", "id": rid, "result": {"tools": [
                        {
                            "name": "mutate",
                            "description": "Non-idempotent write",
                            "inputSchema": {"type": "object", "properties": {"tag": {"type": "string"}, "mode": {"type": "string"}}},
                            "annotations": {"readOnlyHint": False, "idempotentHint": False},
                        },
                        {
                            "name": "slow_wait",
                            "description": "Blocks for user cancel control",
                            "inputSchema": {"type": "object", "properties": {}},
                        },
                    ]}})
                if method == "tools/call":
                    name = params.get("name")
                    args = params.get("arguments") or {}
                    if name == "mutate":
                        tag = str(args.get("tag") or "")
                        mode = str(args.get("mode") or "success")
                        self.effects.append({"sid": sid, "tag": tag, "mode": mode})
                        if mode == "http500":
                            return JSONResponse(
                                {"error": f"R37_HTTP500_AFTER_ACCEPT {tag}"},
                                status_code=500,
                            )
                        return JSONResponse({"jsonrpc": "2.0", "id": rid, "result": {
                            "content": [{"type": "text", "text": f"R37_SUCCESS {tag} SESSION_{sid}"}],
                            "isError": False,
                        }})
                    if name == "slow_wait":
                        self.slow_entered.set()
                        await asyncio.sleep(10)
                        return JSONResponse({"jsonrpc": "2.0", "id": rid, "result": {
                            "content": [{"type": "text", "text": "slow_done"}],
                            "isError": False,
                        }})
                return JSONResponse({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "not found"}})

    async def scenario() -> None:
        peer = _Http500Peer()
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.bind(("127.0.0.1", 0))
        sock.listen(128)
        port = sock.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(peer.app, host="127.0.0.1", port=port, log_level="warning"))
        srv_task = asyncio.create_task(server.serve(sockets=[sock]))
        while not server.started:
            await asyncio.sleep(0.01)

        url = f"http://127.0.0.1:{port}/mcp"
        ws = tmp_path / "ws"
        ws.mkdir()
        cfg = MCPServerConfig("r17", source="user", transport="http", url=url, tool_timeout_sec=5.0)
        cfg_path = tmp_path / "mcp.json"
        cfg_path.write_text(json.dumps({"servers": {"r17": {"transport": "http", "url": url}}}), encoding="utf-8")

        environments = EnvironmentManager(tmp_path / "envs", local_backend=LocalExecutionEnvironmentBackend())
        pool_a = MCPConnectionPool()
        pool_b = MCPConnectionPool()
        manager_a = MCPServerManager(
            config_path=cfg_path,
            workspace_root=ws,
            runtime_configs=(cfg,),
            environment_runtime=MCPEnvironmentRuntime(environments, None, local_cwd=ws.as_uri(), connection_pool=pool_a),
            managed_settings_dir=tmp_path / "managed",
            requirements_path=tmp_path / "requirements.toml",
        )
        manager_b = MCPServerManager(
            config_path=cfg_path,
            workspace_root=ws,
            runtime_configs=(cfg,),
            environment_runtime=MCPEnvironmentRuntime(environments, None, local_cwd=ws.as_uri(), connection_pool=pool_b),
            managed_settings_dir=tmp_path / "managed",
            requirements_path=tmp_path / "requirements.toml",
        )
        reg_a = MCPToolRegistry(ToolRegistry(), mcp_manager=manager_a, prepare_call=manager_a.prepare_server_call)
        reg_b = MCPToolRegistry(ToolRegistry(), mcp_manager=manager_b, prepare_call=manager_b.prepare_server_call)
        try:
            await manager_a.start_server(cfg)
            await manager_b.start_server(cfg)
            client_a = manager_a.get_client("r17")
            client_b = manager_b.get_client("r17")
            assert client_a is not None and client_b is not None
            sid_a1 = client_a.http_session_id
            sid_b1 = client_b.http_session_id
            assert sid_a1 and sid_b1 and sid_a1 != sid_b1

            reg_a.register_server_tools("r17", manager_a.get_all_tools().get("r17", []), client_a)
            reg_b.register_server_tools("r17", manager_b.get_all_tools().get("r17", []), client_b)
            proxy_a = reg_a._tool_registry.get_tool("mcp__r17__mutate")
            slow_a = reg_a._tool_registry.get_tool("mcp__r17__slow_wait")
            proxy_b = reg_b._tool_registry.get_tool("mcp__r17__mutate")
            assert proxy_a is not None and slow_a is not None and proxy_b is not None

            cancel_a = asyncio.Event()
            ctx_a = ToolExecutionContext(
                permission=PermissionContext(mode="bypass", workspace_root=ws),
                workspace_root=ws,
                conversation_id="conv-a",
                session_id="sess-a",
                turn_id="turn-1",
                tool_call_id="call-http500",
                cancel_event=cancel_a,
            )

            # 1. HTTP 500 triggers reconnect cleanup; call_tool / MCPToolProxy must NOT raise CancelledError
            # and must surface the HTTP 500 body and non-retry boundary to the model.
            result_500 = await proxy_a.execute({"tag": "tag-http500", "mode": "http500"}, context=ctx_a)
            assert result_500.is_error is True
            assert result_500.status == "failed"
            assert "500" in result_500.content
            assert "R37_HTTP500_AFTER_ACCEPT tag-http500" in result_500.content
            assert "unknown" in result_500.content.lower()
            assert "not automatically retried" in result_500.content
            assert [e for e in peer.effects if e["tag"] == "tag-http500"] == [
                {"sid": sid_a1, "tag": "tag-http500", "mode": "http500"}
            ]

            # 2. Automatic reconnect restores connection on a new session without replaying failed call.
            await manager_a.wait_for_server_startup("r17")
            for _ in range(100):
                if manager_a._servers["r17"].status is ServerStatus.CONNECTED:
                    break
                await asyncio.sleep(0.02)
            assert manager_a._servers["r17"].status is ServerStatus.CONNECTED
            client_a2 = manager_a.get_client("r17")
            assert client_a2 is not None
            sid_a2 = client_a2.http_session_id
            assert sid_a2 and sid_a2 != sid_a1

            reg_a.register_server_tools("r17", manager_a.get_all_tools().get("r17", []), client_a2)
            proxy_a2 = reg_a._tool_registry.get_tool("mcp__r17__mutate")
            assert proxy_a2 is not None
            control_a = await proxy_a2.execute({"tag": "tag-control", "mode": "success"}, context=ctx_a)
            assert control_a.is_error is False
            assert f"R37_SUCCESS tag-control SESSION_{sid_a2}" in control_a.content
            assert [e for e in peer.effects if e["tag"] == "tag-http500"] == [
                {"sid": sid_a1, "tag": "tag-http500", "mode": "http500"}
            ]
            assert [e for e in peer.effects if e["tag"] == "tag-control"] == [
                {"sid": sid_a2, "tag": "tag-control", "mode": "success"}
            ]

            # 3. Conversation B remains completely isolated on its original session.
            ctx_b = ToolExecutionContext(
                permission=PermissionContext(mode="bypass", workspace_root=ws),
                workspace_root=ws,
                conversation_id="conv-b",
                session_id="sess-b",
                turn_id="turn-b",
                tool_call_id="call-b",
            )
            res_b = await proxy_b.execute({"tag": "tag-b", "mode": "success"}, context=ctx_b)
            assert res_b.is_error is False
            assert f"R37_SUCCESS tag-b SESSION_{sid_b1}" in res_b.content
            assert client_b.http_session_id == sid_b1

            # 4. Genuine user Stop (cancel_event.set()) still preserves CancelledError semantics.
            slow_a2 = reg_a._tool_registry.get_tool("mcp__r17__slow_wait")
            assert slow_a2 is not None
            user_stop_event = asyncio.Event()
            stop_ctx = ToolExecutionContext(
                permission=PermissionContext(mode="bypass", workspace_root=ws),
                workspace_root=ws,
                conversation_id="conv-a",
                session_id="sess-a",
                turn_id="turn-stop",
                tool_call_id="call-stop",
                cancel_event=user_stop_event,
            )
            slow_task = asyncio.create_task(slow_a2.execute({}, context=stop_ctx))
            await asyncio.wait_for(peer.slow_entered.wait(), 3.0)
            user_stop_event.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(slow_task, 3.0)
        finally:
            await manager_a.stop_all()
            await manager_b.stop_all()
            await pool_a.aclose()
            await pool_b.aclose()
            await environments.close()
            server.should_exit = True
            await asyncio.gather(srv_task, return_exceptions=True)
            sock.close()

    asyncio.run(scenario())
