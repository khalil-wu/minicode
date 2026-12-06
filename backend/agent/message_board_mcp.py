"""In-memory Streamable HTTP MCP backend for `ext/agent-message-board` (1:1 `codex-rs/ext/agent-message-board/src/mcp.rs`).

Activated when `Feature::AgentMessageBoardMcp` (`agent_message_board_mcp`) is enabled.
Publishes a shared session-scoped loopback Streamable HTTP MCP server named
`"codex_message_board"` protected by a per-server Bearer Authorization token,
with step-level `PendingMcpRefresh` signaling and `on_thread_stop` automatic cleanup.
"""
from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from enum import Enum
import hmac
import json
import secrets
from typing import Any

MCP_SERVER_NAME = "codex_message_board"
MCP_CONTRIBUTOR_ID = "agent_message_board_mcp"

MESSAGE_BOARD_MCP_TOOL_NAMES: tuple[str, ...] = (
    "post_message",
    "list_channels",
    "read_messages",
    "search_messages",
    "subscribe_channel",
    "unsubscribe_channel",
    "list_subscribed_channels",
    "upsert_channel",
    "read_message",
)


class BoardBackend(str, Enum):
    """Board exposure mode matching `codex-rs/ext/agent-message-board/src/backend.rs`."""

    NATIVE = "native"
    MCP = "mcp"


def resolve_board_backend(feature_enabled_mcp: bool) -> BoardBackend:
    return BoardBackend.MCP if bool(feature_enabled_mcp) else BoardBackend.NATIVE


BoardToolHandler = Callable[[str, str, Mapping[str, Any]], Awaitable[dict[str, Any]] | dict[str, Any]]


class InMemoryMessageBoardMcpServer:
    """Loopback Streamable HTTP MCP server bound to one agent session tree."""

    def __init__(self, tree_id: str) -> None:
        self.tree_id = str(tree_id)
        self._token = secrets.token_urlsafe(24)
        self._authorization = f"Bearer {self._token}"
        self._server: asyncio.AbstractServer | None = None
        self._port: int = 0
        self._bound_agents: dict[str, BoardToolHandler] = {}
        self._lock = asyncio.Lock()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self._port}/mcp"

    @property
    def authorization(self) -> str:
        return self._authorization

    async def start(self) -> None:
        async with self._lock:
            if self._server is not None:
                return
            self._server = await asyncio.start_server(self._handle_client, "127.0.0.1", 0)
            sock = self._server.sockets[0] if self._server.sockets else None
            self._port = int(sock.getsockname()[1]) if sock is not None else 0

    async def bind_agent(self, caller_id: str, handler: BoardToolHandler) -> None:
        self._bound_agents[str(caller_id)] = handler

    async def unbind_agent(self, caller_id: str) -> int:
        self._bound_agents.pop(str(caller_id), None)
        return len(self._bound_agents)

    async def aclose(self) -> None:
        async with self._lock:
            srv = self._server
            self._server = None
            self._bound_agents.clear()
        if srv is not None:
            srv.close()
            try:
                await srv.wait_closed()
            except Exception:
                pass

    async def _dispatch_jsonrpc(self, payload: Mapping[str, Any], caller_id: str) -> dict[str, Any] | None:
        req_id = payload.get("id")
        method = str(payload.get("method") or "").strip()
        params = payload.get("params") if isinstance(payload.get("params"), Mapping) else {}

        if method == "notifications/initialized":
            return None
        if method == "initialize":
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": "2025-03-26",
                    "serverInfo": {"name": MCP_SERVER_NAME, "version": "1.0.0"},
                    "capabilities": {"tools": {"listChanged": False}},
                },
            }
        if method == "tools/list":
            tools = [
                {
                    "name": name,
                    "description": f"Agent message board tool `{name}`",
                    "inputSchema": {"type": "object", "properties": {}, "additionalProperties": True},
                }
                for name in MESSAGE_BOARD_MCP_TOOL_NAMES
            ]
            return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": tools}}
        if method == "tools/call":
            tool_name = str(params.get("name") or "").strip()
            arguments = params.get("arguments") if isinstance(params.get("arguments"), Mapping) else {}
            if tool_name not in MESSAGE_BOARD_MCP_TOOL_NAMES:
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32602, "message": f"Unknown message board tool: {tool_name}"},
                }
            handler = self._bound_agents.get(caller_id) or next(iter(self._bound_agents.values()), None)
            if handler is None:
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32000, "message": "No active message board binding for caller"},
                }
            try:
                result = handler(caller_id, tool_name, arguments)
                if asyncio.iscoroutine(result) or isinstance(result, Awaitable):
                    result = await result
                text = json.dumps(result, ensure_ascii=False, default=str)
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": text}],
                        "structuredContent": result,
                        "isError": False,
                    },
                }
            except Exception as exc:
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": str(exc)}],
                        "isError": True,
                    },
                }
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }

    async def _handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10.0)
            lines = raw_head.decode("latin-1", errors="replace").split("\r\n")
            req_line = lines[0] if lines else ""
            parts = req_line.split(" ", 2)
            http_method = parts[0].upper() if parts else ""
            headers: dict[str, str] = {}
            for line in lines[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    headers[k.strip().lower()] = v.strip()

            auth = headers.get("authorization", "")
            if not hmac.compare_digest(auth, self._authorization):
                await self._write_http(writer, 401, "Unauthorized", {"error": "unauthorized"})
                return
            if http_method != "POST":
                await self._write_http(writer, 405, "Method Not Allowed", {"error": "method not allowed"})
                return

            content_length = int(headers.get("content-length") or "0")
            body = await asyncio.wait_for(reader.readexactly(content_length), timeout=10.0) if content_length > 0 else b"{}"
            try:
                payload = json.loads(body.decode("utf-8"))
            except Exception:
                await self._write_http(writer, 400, "Bad Request", {"error": "invalid json"})
                return
            caller_id = headers.get("x-codex-caller-id", "")
            response = await self._dispatch_jsonrpc(payload if isinstance(payload, Mapping) else {}, caller_id)
            if response is None:
                await self._write_http(writer, 202, "Accepted", None)
            else:
                await self._write_http(writer, 200, "OK", response)
        except Exception:
            try:
                await self._write_http(writer, 500, "Internal Server Error", {"error": "internal error"})
            except Exception:
                pass
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass

    @staticmethod
    async def _write_http(
        writer: asyncio.StreamWriter,
        status: int,
        reason: str,
        payload: Mapping[str, Any] | None,
    ) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else b""
        head = (
            f"HTTP/1.1 {status} {reason}\r\n"
            f"Content-Type: application/json\r\n"
            f"Content-Length: {len(raw)}\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("ascii")
        writer.write(head + raw)
        await writer.drain()


@dataclass
class _ThreadBinding:
    tree_id: str
    server: InMemoryMessageBoardMcpServer


class McpBoards:
    """Session-shared in-memory MCP launcher registry (`ext/agent-message-board/src/mcp.rs`)."""

    contributor_id = MCP_CONTRIBUTOR_ID

    def __init__(self) -> None:
        self._servers: dict[str, InMemoryMessageBoardMcpServer] = {}
        self._bindings: dict[str, _ThreadBinding] = {}
        self._pending_refresh: set[str] = set()

    async def open(
        self,
        *,
        tree_id: str,
        caller_id: str,
        handler: BoardToolHandler,
    ) -> InMemoryMessageBoardMcpServer:
        clean_tree = str(tree_id).strip()
        clean_caller = str(caller_id).strip()
        server = self._servers.get(clean_tree)
        if server is None:
            server = InMemoryMessageBoardMcpServer(clean_tree)
            await server.start()
            self._servers[clean_tree] = server
        await server.bind_agent(clean_caller, handler)
        self._bindings[clean_caller] = _ThreadBinding(tree_id=clean_tree, server=server)
        self._pending_refresh.add(clean_caller)
        return server

    def consume_pending_mcp_refresh(self, caller_id: str) -> bool:
        """TurnLifecycleContributor::refresh_catalog_for_step equivalent."""
        clean = str(caller_id).strip()
        if clean in self._pending_refresh:
            self._pending_refresh.discard(clean)
            return True
        return False

    def contribute(self, caller_id: str) -> list[dict[str, Any]]:
        """McpServerContributor::contribute returning `codex_message_board` StreamableHttp entry."""
        binding = self._bindings.get(str(caller_id).strip())
        if binding is None:
            return []
        server = binding.server
        return [
            {
                "name": MCP_SERVER_NAME,
                "config": {
                    "transport": {
                        "type": "streamable_http",
                        "url": server.url,
                        "http_headers": {
                            "Authorization": server.authorization,
                            "X-Codex-Caller-Id": str(caller_id).strip(),
                        },
                    },
                    "enabled": True,
                    "required": True,
                    "supports_parallel_tool_calls": False,
                    "default_tools_approval_mode": "approve",
                },
            }
        ]

    async def on_thread_stop(self, caller_id: str) -> None:
        """ThreadLifecycleContributor::on_thread_stop unbinding caller and closing idle server."""
        clean = str(caller_id).strip()
        self._pending_refresh.discard(clean)
        binding = self._bindings.pop(clean, None)
        if binding is None:
            return
        remaining = await binding.server.unbind_agent(clean)
        if remaining == 0 and self._servers.get(binding.tree_id) is binding.server:
            self._servers.pop(binding.tree_id, None)
            await binding.server.aclose()

    async def aclose(self) -> None:
        servers = list(self._servers.values())
        self._servers.clear()
        self._bindings.clear()
        self._pending_refresh.clear()
        for server in servers:
            await server.aclose()
