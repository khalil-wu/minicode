"""CLI entrypoint for MiniCode's standalone Codex JSON-RPC 2.0 app-server."""
from __future__ import annotations

import argparse
import asyncio
import base64
from dataclasses import dataclass
import hashlib
import hmac
import ipaddress
import json
import logging
import os
from pathlib import Path
import time
from typing import Any
from urllib.parse import unquote, urlsplit

from .protocol import (
    DEFAULT_MAX_FRAME_BYTES,
    MAX_DECOMPRESSED_MESSAGE_SIZE,
    MAX_UNFRAGMENTED_MESSAGE_BYTES_HEADER,
    JsonRpcSession,
    StdioJsonRpcTransport,
    WebSocketServerTransport,
    negotiate_websocket_compression,
    parse_max_unfragmented_message_bytes,
)
from .service import AppServerService

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class WebsocketAuthPolicy:
    """Authentication policy for standalone App-Server WebSocket listeners."""

    mode: str = "none"  # "none" | "capability-token" | "signed-bearer-token"
    capability_token: str = ""
    signing_secret: str = ""


def is_loopback_host(host: str) -> bool:
    cleaned = str(host or "").strip().strip("[]").lower()
    if cleaned in {"localhost", "127.0.0.1", "::1"}:
        return True
    try:
        return ipaddress.ip_address(cleaned).is_loopback
    except ValueError:
        return False


def _verify_signed_bearer_token(token: str, secret: str) -> bool:
    """Verify HS256 JWT (`header.payload.signature`) with optional `exp`/`nbf` checks."""
    if not secret:
        return False
    parts = token.split(".")
    if len(parts) != 3:
        return False
    header_b64, payload_b64, sig_b64 = parts

    def _b64url_decode(segment: str) -> bytes:
        padding = "=" * (-len(segment) % 4)
        return base64.urlsafe_b64decode(segment + padding)

    try:
        header = json.loads(_b64url_decode(header_b64).decode("utf-8"))
        payload = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
        supplied_sig = _b64url_decode(sig_b64)
    except Exception:
        return False
    if not isinstance(header, dict) or not isinstance(payload, dict):
        return False
    if str(header.get("alg") or "").upper() != "HS256":
        return False
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    expected_sig = hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
    if not hmac.compare_digest(supplied_sig, expected_sig):
        return False
    now = time.time()
    exp = payload.get("exp")
    if exp is not None:
        if isinstance(exp, bool) or not isinstance(exp, (int, float)) or now >= float(exp):
            return False
    nbf = payload.get("nbf")
    if nbf is not None:
        if isinstance(nbf, bool) or not isinstance(nbf, (int, float)) or now < float(nbf):
            return False
    return True


def authorize_ws_upgrade(headers: Any, auth_policy: WebsocketAuthPolicy) -> tuple[bool, str]:
    """Validate Authorization header against the configured WebSocket auth policy."""
    mode = str(auth_policy.mode or "none").strip().lower()
    if mode == "none":
        return True, ""
    getter = getattr(headers, "get", None)
    raw_auth = str(getter("Authorization") or "") if callable(getter) else ""
    if not raw_auth.startswith("Bearer "):
        return False, "Missing or invalid Bearer Authorization header"
    token = raw_auth[len("Bearer ") :].strip()
    if not token:
        return False, "Empty Bearer token"
    if mode == "capability-token":
        if not auth_policy.capability_token:
            return False, "Capability token auth is misconfigured"
        if hmac.compare_digest(token, auth_policy.capability_token):
            return True, ""
        return False, "Invalid capability token"
    if mode == "signed-bearer-token":
        if _verify_signed_bearer_token(token, auth_policy.signing_secret):
            return True, ""
        return False, "Invalid or expired signed bearer token"
    return False, f"Unsupported WebSocket auth mode: {mode}"


def build_ws_process_request(
    service: AppServerService,
    auth_policy: WebsocketAuthPolicy,
) -> Any:
    """Create a `websockets` `process_request` hook enforcing CSWSH, health probes, and auth."""
    from websockets.datastructures import Headers
    from websockets.http11 import Response

    def _http_response(status: int, reason: str, body: str) -> Response:
        return Response(
            status,
            reason,
            Headers({"Content-Type": "text/plain; charset=utf-8"}),
            body.encode("utf-8"),
        )

    def _process_request(_connection: Any, request: Any) -> Response | None:
        headers = getattr(request, "headers", None)
        path = str(getattr(request, "path", "") or "").split("?", 1)[0]
        # 1. Codex CSWSH defense (`websocket.rs:99-113`): unconditionally reject Origin header.
        if headers is not None and headers.get("Origin") is not None:
            logger.warning("Rejecting app-server WebSocket request with Origin header on %s", path)
            return _http_response(403, "Forbidden", "Origin header is not allowed\n")
        # 2. Health & readiness endpoints (`websocket.rs:181-182`).
        if path == "/healthz":
            return _http_response(200, "OK", "ok\n")
        if path == "/readyz":
            if getattr(service, "is_draining", False):
                return _http_response(503, "Service Unavailable", "draining\n")
            return _http_response(200, "OK", "ok\n")
        # 3. Authentication enforcement (`websocket.rs:121-128`).
        allowed, reason = authorize_ws_upgrade(headers, auth_policy)
        if not allowed:
            logger.warning("Rejecting unauthorized app-server WebSocket client: %s", reason)
            return _http_response(401, "Unauthorized", f"{reason}\n")
        return None

    return _process_request


def build_ws_process_response() -> Any:
    """Create a `websockets` `process_response` hook negotiating Zstd & max frame size."""

    def _process_response(connection: Any, request: Any, response: Any) -> Any:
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

    return _process_response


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
    auth_policy: WebsocketAuthPolicy | None = None,
) -> None:
    from websockets.asyncio.server import serve

    policy = auth_policy or WebsocketAuthPolicy()
    parsed = urlsplit(listen_url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 8765
    # Codex parity (`websocket.rs:167-174`): refuse unauthenticated non-loopback listeners.
    if not is_loopback_host(host) and policy.mode == "none":
        raise ValueError(
            f"refusing to start non-loopback websocket listener {host}:{port} without auth; "
            "configure `--ws-auth capability-token` or `--ws-auth signed-bearer-token`"
        )
    service = AppServerService(
        default_workspace=workspace,
        cloud_skills_snapshot=cloud_skills_snapshot,
    )

    async def handle_client(connection: Any) -> None:
        compression = getattr(connection, "_codex_ws_compression", None)
        max_frame_bytes = getattr(connection, "_codex_ws_max_frame_bytes", DEFAULT_MAX_FRAME_BYTES)
        transport = WebSocketServerTransport(
            connection,
            compression=compression,
            max_frame_bytes=max_frame_bytes,
            max_decompressed_bytes=MAX_DECOMPRESSED_MESSAGE_SIZE,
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
            max_size=MAX_DECOMPRESSED_MESSAGE_SIZE,
            process_request=build_ws_process_request(service, policy),
            process_response=build_ws_process_response(),
        ):
            logger.info("MiniCode app-server listening on ws://%s:%s", host, port)
            await asyncio.Future()
    finally:
        await service.shutdown()


async def _run_unix_socket(
    listen_url: str,
    workspace: Path | None,
    *,
    cloud_skills_snapshot: Path | None = None,
    auth_policy: WebsocketAuthPolicy | None = None,
) -> None:
    """Serve App-Server WebSocket JSON-RPC over a private Unix domain socket (`unix://`)."""
    if os.name == "nt":
        raise ValueError("unix:// transport is not supported on Windows")
    from websockets.asyncio.server import unix_serve

    parsed = urlsplit(listen_url)
    socket_path_str = unquote(parsed.path or "")
    if parsed.netloc:
        socket_path_str = f"/{parsed.netloc}{socket_path_str}"
    if not socket_path_str:
        raise ValueError(f"Invalid unix:// socket path: {listen_url}")
    socket_path = Path(socket_path_str).expanduser()
    socket_path.parent.mkdir(parents=True, exist_ok=True)
    if socket_path.exists():
        raise FileExistsError(f"Unix socket path already exists: {socket_path}")

    policy = auth_policy or WebsocketAuthPolicy()
    service = AppServerService(
        default_workspace=workspace,
        cloud_skills_snapshot=cloud_skills_snapshot,
    )

    async def handle_client(connection: Any) -> None:
        compression = getattr(connection, "_codex_ws_compression", None)
        max_frame_bytes = getattr(connection, "_codex_ws_max_frame_bytes", DEFAULT_MAX_FRAME_BYTES)
        transport = WebSocketServerTransport(
            connection,
            compression=compression,
            max_frame_bytes=max_frame_bytes,
            max_decompressed_bytes=MAX_DECOMPRESSED_MESSAGE_SIZE,
        )
        session: JsonRpcSession

        def _on_disconnect() -> None:
            service.unbind(session)

        session = JsonRpcSession(transport, on_disconnect=_on_disconnect)
        service.bind(session)
        await session.serve_forever()

    created_socket = False
    try:
        async with unix_serve(
            handle_client,
            path=str(socket_path),
            max_size=MAX_DECOMPRESSED_MESSAGE_SIZE,
            process_request=build_ws_process_request(service, policy),
            process_response=build_ws_process_response(),
        ):
            created_socket = True
            try:
                os.chmod(socket_path, 0o600)
            except OSError:
                pass
            logger.info("MiniCode app-server listening on unix://%s", socket_path)
            await asyncio.Future()
    finally:
        await service.shutdown()
        if created_socket:
            try:
                import stat as _stat

                st = socket_path.lstat()
                if _stat.S_ISSOCK(st.st_mode):
                    socket_path.unlink(missing_ok=True)
            except OSError:
                pass


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Standalone Codex JSON-RPC 2.0 app-server")
    parser.add_argument(
        "--listen",
        default="stdio://",
        help="Transport URI: stdio:// (default), ws://host:port, or unix:///path/to.sock",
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
    parser.add_argument(
        "--ws-auth",
        choices=("none", "capability-token", "signed-bearer-token"),
        default="none",
        help="WebSocket authentication mode (required for non-loopback ws:// listeners)",
    )
    parser.add_argument(
        "--ws-auth-token",
        default=None,
        help="Capability token for --ws-auth capability-token (or CODEX_WS_AUTH_TOKEN env)",
    )
    parser.add_argument(
        "--ws-auth-secret",
        default=None,
        help="HMAC-SHA256 secret for --ws-auth signed-bearer-token (or CODEX_WS_AUTH_SECRET env)",
    )
    args = parser.parse_args(argv)
    auth_policy = WebsocketAuthPolicy(
        mode=args.ws_auth,
        capability_token=str(
            args.ws_auth_token if args.ws_auth_token is not None else os.environ.get("CODEX_WS_AUTH_TOKEN", "")
        ),
        signing_secret=str(
            args.ws_auth_secret if args.ws_auth_secret is not None else os.environ.get("CODEX_WS_AUTH_SECRET", "")
        ),
    )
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
                auth_policy=auth_policy,
            )
        )
    elif args.listen.startswith("unix://"):
        asyncio.run(
            _run_unix_socket(
                args.listen,
                args.workspace,
                cloud_skills_snapshot=args.cloud_skills_snapshot,
                auth_policy=auth_policy,
            )
        )
    else:
        raise SystemExit(f"Unsupported --listen transport URI: {args.listen}")


if __name__ == "__main__":
    main()
