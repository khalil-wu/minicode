"""Preserve CDP navigation failures through the tool registry."""
import asyncio
import json

import websockets

from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.browser_control_tool import BrowserControlTool
from backend.tools.browser_support import BROWSER_OPERATION_SECONDS
from backend.tools.registry import ToolRegistry


def context():
    return ToolExecutionContext(
        permission=PermissionContext(mode="bypass", conversation_id="euler-owner-A"),
        session_id="euler-session-A", conversation_id="euler-owner-A",
    )


def test_navigation_error_survives_real_http_and_cdp_wire():
    async def verify():
        wire_calls = []
        wire_closed = asyncio.Event()

        async def cdp(ws, *unused):
            try:
                async for raw in ws:
                    message = json.loads(raw)
                    wire_calls.append(message["method"])
                    result = {"errorText": "net::ERR_CONNECTION_REFUSED"} if message["method"] == "Page.navigate" else {}
                    await ws.send(json.dumps({"id": message["id"], "result": result}))
            finally:
                wire_closed.set()

        async with websockets.serve(cdp, "127.0.0.1", 0) as ws_server:
            ws_port = ws_server.sockets[0].getsockname()[1]
            targets = [{"id": "fixture-page", "type": "page", "title": "Fixture", "url": "about:blank",
                        "webSocketDebuggerUrl": f"ws://127.0.0.1:{ws_port}/page"}]

            async def http(reader, writer):
                await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), .5)
                body = json.dumps(targets).encode()
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: "
                             + str(len(body)).encode() + b"\r\n\r\n" + body)
                await writer.drain()
                writer.close()
                await writer.wait_closed()

            server = await asyncio.start_server(http, "127.0.0.1", 0)
            async with server:
                port = server.sockets[0].getsockname()[1]
                owner = context()
                # One explicit fixture-owned preview origin admits only this
                # deterministic navigation intent; there is no real browser.
                owner.metadata["preview_origin"] = "http://127.0.0.1:9876"
                registry = ToolRegistry()
                registry.register(BrowserControlTool())
                # Let the actual browser operation own its 30-second budget;
                # the test timeout also allows its real socket cleanup.
                result = await asyncio.wait_for(registry.execute("browser_control", {
                    "action": "navigate", "url": "http://127.0.0.1:9876/",
                    "cdp_endpoint": f"http://127.0.0.1:{port}", "target_id": "fixture-page", "wait_ms": 5000,
                }, context=owner), BROWSER_OPERATION_SECONDS + 5)
                await asyncio.wait_for(wire_closed.wait(), .5)
            assert result.is_error
            assert result.content == "Error: net::ERR_CONNECTION_REFUSED"
            assert result.display_summary != "Browser navigated"
            assert wire_calls == ["Page.enable", "Page.navigate"]

    asyncio.run(verify())
