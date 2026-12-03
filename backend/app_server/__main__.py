"""CLI entrypoint for MiniCode's standalone Codex JSON-RPC 2.0 app-server."""
from __future__ import annotations

import argparse
import asyncio
import logging
import os
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from .protocol import JsonRpcSession, StdioJsonRpcTransport, WebSocketServerTransport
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

    async def handle_client(connection: Any) -> None:
        transport = WebSocketServerTransport(connection)
        session: JsonRpcSession

        def _on_disconnect() -> None:
            service.unbind(session)

        session = JsonRpcSession(transport, on_disconnect=_on_disconnect)
        service.bind(session)
        await session.serve_forever()

    try:
        async with serve(handle_client, host, port):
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
