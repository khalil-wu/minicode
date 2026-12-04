"""CLI entrypoint for MiniCode's standalone Codex JSON-RPC 2.0 app-server."""
from __future__ import annotations

import argparse
import asyncio
import logging
import os
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from .protocol import (
    DEFAULT_MAX_FRAME_BYTES,
    MAX_UNFRAGMENTED_MESSAGE_BYTES_HEADER,
    JsonRpcSession,
    StdioJsonRpcTransport,
    WebSocketServerTransport,
    negotiate_websocket_compression,
    parse_max_unfragmented_message_bytes,
)
from .service import AppServerService

logger = logging.getLogger(__name__)


async def _run_stdio(
    workspace: Path | None,
    *,
    cloud_skills_snapshot: Path | None = None,
) -> None:
    service = AppServerService(
        default_workspace=workspace,
        cloud_skills_snapshot=cloud_skills_snapshot,
    )
    transport = StdioJsonRpcTransport()
    session = JsonRpcSession(transport, on_disconnect=service.shutdown)
    service.bind(session)
    await session.serve_forever()


async def _run_websocket(
    listen_url: str,
    workspace: Path | None,
    *,
    cloud_skills_snapshot: Path | None = None,
) -> None:
    from websockets.asyncio.server import serve

    parsed = urlsplit(listen_url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 8765
    service = AppServerService(
        default_workspace=workspace,
        cloud_skills_snapshot=cloud_skills_snapshot,
    )

    def _process_ws_response(connection: Any, request: Any, response: Any) -> Any:
        req_headers = getattr(request, "headers", None)
        mode, hdr_name, hdr_value = negotiate_websocket_compression(req_headers)
        max_frame_bytes = parse_max_unfragmented_message_bytes(
            req_headers,
            default=DEFAULT_MAX_FRAME_BYTES,
        )
        setattr(connection, "_codex_ws_compression", mode)
        setattr(connection, "_codex_ws_max_frame_bytes", max_frame_bytes)
        resp_headers = getattr(response, "headers", None)
        if resp_headers is not None:
            if mode == "zstd" and hdr_name and hdr_value:
                resp_headers[hdr_name] = hdr_value
            resp_headers[MAX_UNFRAGMENTED_MESSAGE_BYTES_HEADER] = str(max_frame_bytes)
        return response

    async def handle_client(connection: Any) -> None:
        compression = getattr(connection, "_codex_ws_compression", None)
        max_frame_bytes = getattr(connection, "_codex_ws_max_frame_bytes", DEFAULT_MAX_FRAME_BYTES)
        transport = WebSocketServerTransport(
            connection,
            compression=compression,
            max_frame_bytes=max_frame_bytes,
        )
        session: JsonRpcSession

        def _on_disconnect() -> None:
            service.unbind(session)

        session = JsonRpcSession(transport, on_disconnect=_on_disconnect)
        service.bind(session)
        await session.serve_forever()

    try:
        async with serve(
            handle_client,
            host,
            port,
            process_response=_process_ws_response,
        ):
            logger.info("MiniCode app-server listening on ws://%s:%s", host, port)
            await asyncio.Future()
    finally:
        await service.shutdown()


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Standalone Codex JSON-RPC 2.0 app-server")
    parser.add_argument(
        "--listen",
        default="stdio://",
        help="Transport URI: stdio:// (default) or ws://host:port",
    )
    parser.add_argument(
        "--workspace",
        type=Path,
        default=None,
        help="Default workspace directory for FS and thread operations",
    )
    parser.add_argument(
        "--cloud-skills-snapshot",
        type=Path,
        default=None,
        help="Path to an offline frozen Cloud skills JSON snapshot",
    )
    args = parser.parse_args(argv)
    if args.listen == "stdio://":
        asyncio.run(
            _run_stdio(
                args.workspace,
                cloud_skills_snapshot=args.cloud_skills_snapshot,
            )
        )
    elif args.listen.startswith("ws://"):
        if os.name == "nt" and hasattr(asyncio, "WindowsProactorEventLoopPolicy"):
            asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())
        asyncio.run(
            _run_websocket(
                args.listen,
                args.workspace,
                cloud_skills_snapshot=args.cloud_skills_snapshot,
            )
        )
    else:
        raise SystemExit(f"Unsupported --listen transport URI: {args.listen}")


if __name__ == "__main__":
    main()
