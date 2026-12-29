from __future__ import annotations

import asyncio
from pathlib import Path

from backend.mcp.oauth import create_loopback_callback


def test_oauth_callback_is_bound_to_server_specific_route() -> None:
    async def scenario() -> None:
        callback = await create_loopback_callback(
            server_url="https://mcp.example.test/mcp",
        )
        try:
            port = callback.server.sockets[0].getsockname()[1]
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.write(
                b"GET /callback?code=wrong&state=wrong HTTP/1.1\r\n"
                b"Host: 127.0.0.1\r\nConnection: close\r\n\r\n"
            )
            await writer.drain()
            invalid_response = await reader.read()
            writer.close()
            await writer.wait_closed()
            assert b"400 Bad Request" in invalid_response
            assert not callback.future.done()

            callback_path = Path(callback.redirect_uri).name
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            request = (
                f"GET /callback/{callback_path}?code=good&state=verified HTTP/1.1\r\n"
                "Host: 127.0.0.1\r\nConnection: close\r\n\r\n"
            ).encode("ascii")
            writer.write(request)
            await writer.drain()
            valid_response = await reader.read()
            writer.close()
            await writer.wait_closed()
            assert b"200 OK" in valid_response
            assert await callback.callback() == ("good", "verified")
        finally:
            await callback.close()

    asyncio.run(scenario())
