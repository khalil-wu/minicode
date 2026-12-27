"""In-memory Streamable HTTP MCP backend for `ext/agent-message-board` (1:1 `codex-rs/ext/agent-message-board/src/mcp.rs`).

Activated when `Feature::AgentMessageBoardMcp` (`agent_message_board_mcp`) is enabled.
Publishes a shared session-scoped loopback Streamable HTTP MCP server named
`"codex_message_board"` protected by a per-server Bearer Authorization token,
with step-level `PendingMcpRefresh` signaling and `on_thread_stop` automatic cleanup.

Reference sources:
- `codex-rs/ext/agent-message-board/src/mcp.rs`
- `codex-rs/ext/agent-message-board/src/backend.rs`
- `codex-rs/message-board-mcp/src/http.rs`
- `codex-rs/message-board-mcp/src/lib.rs`
- `codex-rs/message-board-mcp/src/local.rs`
- `codex-rs/message-board/src/tools/selection.rs`
"""
from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Mapping
from copy import deepcopy
from dataclasses import dataclass
from enum import Enum
import hmac
import json
import secrets
from typing import Any
import weakref

MCP_SERVER_NAME = "codex_message_board"
MCP_SERVER_INFO_NAME = "codex-message-board"
MCP_CONTRIBUTOR_ID = "agent_message_board_mcp"
MCP_ENDPOINT_PATH = "/mcp"
MAX_HTTP_REQUEST_BYTES = 4 * 1024 * 1024

# Exact `MessageBoardTool::DISCUSSION` order from
# `codex-rs/message-board/src/tools/selection.rs:33-65`.
MESSAGE_BOARD_MCP_TOOL_NAMES: tuple[str, ...] = (
    "create_channel",
    "get_channels",
    "list_threads",
    "search_posts",
    "read_thread",
    "read_post",
    "subscribe",
    "unsubscribe",
    "post",
)


class BoardBackend(str, Enum):
    """Board exposure mode matching `codex-rs/ext/agent-message-board/src/backend.rs`."""

    NATIVE = "native"
    MCP = "mcp"


def resolve_board_backend(feature_enabled_mcp: bool) -> BoardBackend:
    return BoardBackend.MCP if bool(feature_enabled_mcp) else BoardBackend.NATIVE


BoardToolHandler = Callable[[str, str, Mapping[str, Any]], Awaitable[dict[str, Any]] | dict[str, Any]]


def build_message_board_mcp_tools() -> list[dict[str, Any]]:
    """Build `tools/list` entries matching `MessageBoardTool::DISCUSSION` specs."""
    from backend.tools.agent_message_board_tools import _DEFINITIONS, _FIELDS

    tools: list[dict[str, Any]] = []
    for name in MESSAGE_BOARD_MCP_TOOL_NAMES:
        description, field_names, required = _DEFINITIONS[name]
        tools.append(
            {
                "name": name,
                "description": description,
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        field_name: deepcopy(_FIELDS.get(field_name, {"type": "string"}))
                        for field_name in field_names
                    },
                    "required": list(required),
                    "additionalProperties": False,
                },
            }
        )
    return tools


class InMemoryMessageBoardMcpServer:
    """Loopback Streamable HTTP MCP server bound to one agent session tree."""

    def __init__(self, tree_id: str, *, token: str | None = None) -> None:
        self.tree_id = str(tree_id)
        resolved_token = secrets.token_urlsafe(24) if token is None else str(token)
        if not resolved_token.strip():
            raise ValueError("MCP bearer token must not be empty")
        self._token = resolved_token
        self._authorization = f"Bearer {self._token}"
        self._server: asyncio.AbstractServer | None = None
        self._port: int = 0
        self._bound_agents: dict[str, BoardToolHandler] = {}
        self._in_flight: set[asyncio.Task[Any]] = set()
        self._idle_tasks: dict[asyncio.Task[Any], asyncio.StreamWriter] = {}
        self._closing: bool = False
        self._lock = asyncio.Lock()

    def __repr__(self) -> str:
        # Match `codex-rs/message-board-mcp/src/local.rs:28`: exclude credentials.
        return f"<InMemoryMessageBoardMcpServer tree_id={self.tree_id!r} url={self.url!r} closing={self._closing}>"

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self._port}{MCP_ENDPOINT_PATH}"

    @property
    def authorization(self) -> str:
        return self._authorization

    @property
    def is_running(self) -> bool:
        return self._server is not None and not self._closing

    async def start(self) -> None:
        async with self._lock:
            if self._server is not None:
                return
            self._closing = False
            self._server = await asyncio.start_server(self._handle_client, "127.0.0.1", 0)
            sock = self._server.sockets[0] if self._server.sockets else None
            self._port = int(sock.getsockname()[1]) if sock is not None else 0

    async def bind_agent(self, caller_id: str, handler: BoardToolHandler) -> None:
        clean = str(caller_id).strip()
        if not clean:
            raise ValueError("caller_id must not be empty")
        self._bound_agents[clean] = handler

    async def unbind_agent(self, caller_id: str) -> int:
        self._bound_agents.pop(str(caller_id).strip(), None)
        return len(self._bound_agents)

    async def aclose(self) -> None:
        async with self._lock:
            self._closing = True
            srv = self._server
            self._server = None
        if srv is not None:
            srv.close()
        # Abort idle keep-alive/half-open connections that have not yet dispatched
        # a tool call so Python 3.12's `srv.wait_closed()` never stalls waiting on
        # read timeouts, while already-dispatched calls drain to completion
        # (`codex-rs/message-board-mcp/src/http.rs:95-100`).
        current_task = asyncio.current_task()
        while True:
            for idle_task, writer in list(self._idle_tasks.items()):
                if idle_task is not current_task and not idle_task.done():
                    idle_task.cancel()
                transport = writer.transport
                if transport is not None:
                    try:
                        transport.abort()
                    except Exception:
                        pass
            in_flight = [t for t in self._in_flight if t is not current_task and not t.done()]
            if not in_flight:
                break
            await asyncio.gather(*in_flight, return_exceptions=True)
        if srv is not None:
            try:
                await srv.wait_closed()
            except Exception:
                pass
        async with self._lock:
            self._bound_agents.clear()
            self._idle_tasks.clear()
            self._in_flight.clear()

    def _resolve_caller(
        self,
        params: Mapping[str, Any],
        header_caller_id: str,
    ) -> tuple[str | None, dict[str, Any] | None]:
        """Resolve authoritative caller identity without cross-agent fallback.

        Matches `codex-rs/message-board-mcp/src/http.rs:116-121, 146-153` and
        `codex-rs/message-board-mcp/src/local.rs:124-136`.
        """
        meta = params.get("_meta") if isinstance(params.get("_meta"), Mapping) else None
        meta_thread = ""
        meta_session = ""
        if meta is not None:
            raw_thread = meta.get("threadId")
            raw_session = meta.get("sessionId")
            if raw_thread is not None:
                meta_thread = str(raw_thread).strip()
            if raw_session is not None:
                meta_session = str(raw_session).strip()
        clean_header = header_caller_id.strip()

        if meta_session and meta_session != self.tree_id:
            return None, {"code": -32602, "message": "Unknown board session"}
        if clean_header and meta_thread and clean_header != meta_thread:
            return None, {"code": -32602, "message": "Caller identity mismatch"}
        caller_id = meta_thread or clean_header
        if not caller_id:
            return None, {
                "code": -32602,
                "message": "Calls require threadId and sessionId metadata",
            }
        return caller_id, None

    async def _dispatch_jsonrpc(
        self,
        payload: Mapping[str, Any],
        caller_id: str,
    ) -> dict[str, Any] | None:
        req_id = payload.get("id")
        method = str(payload.get("method") or "").strip()
        raw_params = payload.get("params")
        params = raw_params if isinstance(raw_params, Mapping) else {}

        if method == "notifications/initialized" or (
            method.startswith("notifications/") and "id" not in payload
        ):
            return None
        if method == "ping":
            return {"jsonrpc": "2.0", "id": req_id, "result": {}}
        if method == "initialize":
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": "2025-03-26",
                    "serverInfo": {"name": MCP_SERVER_INFO_NAME, "version": "1.0.0"},
                    "capabilities": {"tools": {"listChanged": False}},
                },
            }
        if method == "tools/list":
            # Match `codex-rs/message-board-mcp/src/lib.rs:159-165`.
            if params.get("cursor") is not None:
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {
                        "code": -32602,
                        "message": "Message-board tools do not use pagination cursors",
                    },
                }
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"tools": build_message_board_mcp_tools()},
            }
        if method == "tools/call":
            if self._closing:
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {
                        "code": -32000,
                        "message": "Message-board server is shutting down",
                    },
                }
            tool_name = str(params.get("name") or "").strip()
            arguments = params.get("arguments") if isinstance(params.get("arguments"), Mapping) else {}
            if tool_name not in MESSAGE_BOARD_MCP_TOOL_NAMES:
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32602, "message": "Unknown message-board tool"},
                }
            resolved_caller, identity_error = self._resolve_caller(params, caller_id)
            if identity_error is not None:
                return {"jsonrpc": "2.0", "id": req_id, "error": identity_error}
            handler = self._bound_agents.get(resolved_caller or "")
            if handler is None:
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32602, "message": "Unknown board session"},
                }
            try:
                result = handler(resolved_caller or "", tool_name, arguments)
                if asyncio.iscoroutine(result) or isinstance(result, Awaitable):
                    result = await result
                text = json.dumps(result, ensure_ascii=False, default=str)
                # Match `codex-rs/message-board-mcp/src/lib.rs:130-136`:
                # legacy MCP `structuredContent` must be a JSON object.
                response_result: dict[str, Any] = {
                    "content": [{"type": "text", "text": text}],
                    "isError": False,
                }
                if isinstance(result, Mapping):
                    response_result["structuredContent"] = dict(result)
                return {"jsonrpc": "2.0", "id": req_id, "result": response_result}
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
        task = asyncio.current_task()
        if task is not None:
            self._in_flight.add(task)
            self._idle_tasks[task] = writer
        try:
            if self._closing:
                await self._write_http(
                    writer,
                    503,
                    "Service Unavailable",
                    {"error": "server shutting down"},
                )
                return
            raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10.0)
            lines = raw_head.decode("latin-1", errors="replace").split("\r\n")
            req_line = lines[0] if lines else ""
            parts = req_line.split(" ", 2)
            http_method = parts[0].upper() if parts else ""
            raw_path = parts[1] if len(parts) > 1 else ""
            path = raw_path.split("?", 1)[0]
            headers: dict[str, str] = {}
            for line in lines[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    headers[k.strip().lower()] = v.strip()

            auth = headers.get("authorization", "")
            if not hmac.compare_digest(auth, self._authorization):
                await self._write_http(writer, 401, "Unauthorized", {"error": "unauthorized"})
                return
            if path != MCP_ENDPOINT_PATH:
                await self._write_http(writer, 404, "Not Found", {"error": "not found"})
                return
            if http_method != "POST":
                await self._write_http(writer, 405, "Method Not Allowed", {"error": "method not allowed"})
                return
            if headers.get("transfer-encoding"):
                await self._write_http(
                    writer,
                    501,
                    "Not Implemented",
                    {"error": "transfer-encoding not supported"},
                )
                return

            raw_content_length = headers.get("content-length")
            if raw_content_length is None or not raw_content_length.strip():
                content_length = 0
            else:
                try:
                    content_length = int(raw_content_length.strip())
                except ValueError:
                    await self._write_http(
                        writer, 400, "Bad Request", {"error": "invalid content-length"}
                    )
                    return
            if content_length < 0:
                await self._write_http(
                    writer, 400, "Bad Request", {"error": "invalid content-length"}
                )
                return
            if content_length > MAX_HTTP_REQUEST_BYTES:
                await self._write_http(
                    writer, 413, "Payload Too Large", {"error": "request body too large"}
                )
                return

            body = (
                await asyncio.wait_for(reader.readexactly(content_length), timeout=10.0)
                if content_length > 0
                else b"{}"
            )
            try:
                payload = json.loads(body.decode("utf-8"))
            except Exception:
                await self._write_http(writer, 400, "Bad Request", {"error": "invalid json"})
                return
            if not isinstance(payload, Mapping):
                await self._write_http(
                    writer,
                    400,
                    "Bad Request",
                    {
                        "jsonrpc": "2.0",
                        "id": None,
                        "error": {"code": -32600, "message": "Invalid Request"},
                    },
                )
                return
            caller_id = headers.get("x-codex-caller-id", "")
            if task is not None:
                self._idle_tasks.pop(task, None)
            response = await self._dispatch_jsonrpc(payload, caller_id)
            if response is None:
                await self._write_http(writer, 202, "Accepted", None)
            else:
                await self._write_http(writer, 200, "OK", response)
        except asyncio.CancelledError:
            raise
        except Exception:
            try:
                await self._write_http(writer, 500, "Internal Server Error", {"error": "internal error"})
            except Exception:
                pass
        finally:
            if task is not None:
                self._idle_tasks.pop(task, None)
                self._in_flight.discard(task)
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
        self._manager_refs: weakref.WeakSet[object] = weakref.WeakSet()
        self._lock = asyncio.Lock()

    def retain_manager(self, owner: object) -> None:
        """Idempotently record a manager holding an active binding on this registry."""
        self._manager_refs.add(owner)

    def release_manager(self, owner: object) -> int:
        """Drop a manager reference and return the remaining active reference count."""
        self._manager_refs.discard(owner)
        return len(self._manager_refs)

    @property
    def manager_ref_count(self) -> int:
        return len(self._manager_refs)

    @property
    def binding_count(self) -> int:
        return len(self._bindings)

    @property
    def is_empty(self) -> bool:
        return not self._bindings and not self._servers

    def has_bindings_for_tree(self, tree_id: str) -> bool:
        clean_tree = str(tree_id).strip()
        return any(binding.tree_id == clean_tree for binding in self._bindings.values())

    async def open(
        self,
        *,
        tree_id: str,
        caller_id: str,
        handler: BoardToolHandler,
    ) -> InMemoryMessageBoardMcpServer:
        clean_tree = str(tree_id).strip()
        clean_caller = str(caller_id).strip()
        if not clean_tree:
            raise ValueError("tree_id must not be empty")
        if not clean_caller:
            raise ValueError("caller_id must not be empty")
        stale_server: InMemoryMessageBoardMcpServer | None = None
        async with self._lock:
            existing = self._bindings.get(clean_caller)
            if existing is not None and existing.tree_id != clean_tree:
                remaining = await existing.server.unbind_agent(clean_caller)
                if remaining == 0 and self._servers.get(existing.tree_id) is existing.server:
                    self._servers.pop(existing.tree_id, None)
                    stale_server = existing.server
            server = self._servers.get(clean_tree)
            created = False
            if server is None or not server.is_running:
                server = InMemoryMessageBoardMcpServer(clean_tree)
                try:
                    await server.start()
                    self._servers[clean_tree] = server
                    created = True
                except BaseException:
                    await server.aclose()
                    if stale_server is not None:
                        await stale_server.aclose()
                    raise
            try:
                await server.bind_agent(clean_caller, handler)
            except BaseException:
                if created and self._servers.get(clean_tree) is server:
                    self._servers.pop(clean_tree, None)
                    await server.aclose()
                if stale_server is not None:
                    await stale_server.aclose()
                raise
            self._bindings[clean_caller] = _ThreadBinding(tree_id=clean_tree, server=server)
            self._pending_refresh.add(clean_caller)
        if stale_server is not None:
            await stale_server.aclose()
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
        clean = str(caller_id).strip()
        binding = self._bindings.get(clean)
        if binding is None or not binding.server.is_running:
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
                            "X-Codex-Caller-Id": clean,
                        },
                    },
                    "enabled": True,
                    "required": True,
                    "supports_parallel_tool_calls": False,
                    "default_tools_approval_mode": "approve",
                },
            }
        ]

    def as_server_contributor(self, caller_id: str) -> Callable[[], list[dict[str, Any]]]:
        """Return a zero-arg contributor callback suitable for `MCPServerManager`."""
        clean = str(caller_id).strip()
        return lambda: self.contribute(clean)

    async def on_thread_stop(self, caller_id: str) -> None:
        """ThreadLifecycleContributor::on_thread_stop unbinding caller and closing idle server."""
        clean = str(caller_id).strip()
        server_to_close: InMemoryMessageBoardMcpServer | None = None
        async with self._lock:
            self._pending_refresh.discard(clean)
            binding = self._bindings.pop(clean, None)
            if binding is None:
                return
            remaining = await binding.server.unbind_agent(clean)
            if remaining == 0 and self._servers.get(binding.tree_id) is binding.server:
                self._servers.pop(binding.tree_id, None)
                server_to_close = binding.server
        if server_to_close is not None:
            await server_to_close.aclose()

    @property
    def active_server_count(self) -> int:
        return len(self._servers)

    @property
    def bound_caller_ids(self) -> tuple[str, ...]:
        return tuple(self._bindings.keys())

    def is_bound(self, caller_id: str) -> bool:
        return str(caller_id).strip() in self._bindings

    async def aclose(self) -> None:
        async with self._lock:
            servers = list(self._servers.values())
            self._servers.clear()
            self._bindings.clear()
            self._pending_refresh.clear()
        if not servers:
            return
        results = await asyncio.gather(*(server.aclose() for server in servers), return_exceptions=True)
        for result in results:
            if isinstance(result, BaseException):
                raise result
