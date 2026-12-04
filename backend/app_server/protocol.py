"""Cross-platform JSON-RPC 2.0 transport and connection RPC gate for Codex app-server."""
from __future__ import annotations

import asyncio
from contextvars import ContextVar
from dataclasses import dataclass
import inspect
import json
import logging
import sys
import threading
import time
from typing import Any, Awaitable, BinaryIO, Callable, Protocol

logger = logging.getLogger(__name__)
_AFTER_RESPONSE_HOOKS: ContextVar[list[Callable[[], Awaitable[None] | None]] | None] = ContextVar(
    "_after_response_hooks",
    default=None,
)
_CURRENT_REQUEST_ID: ContextVar[str | int | None] = ContextVar(
    "_current_request_id",
    default=None,
)


def current_request_id() -> str | int | None:
    """Return the active JSON-RPC request id for the currently executing handler."""
    return _CURRENT_REQUEST_ID.get()

PARSE_ERROR = -32700
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603


class JsonRpcError(Exception):
    """Structured JSON-RPC 2.0 error returned to callers."""

    def __init__(self, code: int, message: str, data: Any = None) -> None:
        super().__init__(message)
        self.code = int(code)
        self.message = str(message)
        self.data = data

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.data is not None:
            payload["data"] = self.data
        return payload


class JsonRpcTransport(Protocol):
    async def read_message(self) -> str | None:
        """Read the next raw UTF-8 JSON message, or None on clean EOF."""

    async def write_message(self, text: str) -> None:
        """Send one raw UTF-8 JSON message."""

    async def close(self) -> None:
        """Release underlying transport handles."""


class StdioJsonRpcTransport:
    """Thread-fed NDJSON stdio transport compatible with Linux, macOS, and Windows."""

    def __init__(
        self,
        stdin: BinaryIO | None = None,
        stdout: BinaryIO | None = None,
    ) -> None:
        self._stdin = stdin or sys.stdin.buffer
        self._stdout = stdout or sys.stdout.buffer
        self._write_lock = threading.Lock()
        self._queue: asyncio.Queue[str | None] | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._reader_thread: threading.Thread | None = None
        self._closed = False

    def _ensure_started(self) -> None:
        if self._reader_thread is not None:
            return
        self._loop = asyncio.get_running_loop()
        self._queue = asyncio.Queue(maxsize=4096)

        def _read_loop() -> None:
            assert self._loop is not None and self._queue is not None
            try:
                while not self._closed:
                    raw = self._stdin.readline()
                    if not raw:
                        break
                    text = raw.decode("utf-8", errors="replace").strip()
                    if not text:
                        continue
                    if not self._loop.is_closed():
                        self._loop.call_soon_threadsafe(self._queue.put_nowait, text)
            except Exception as exc:
                logger.debug("Stdio app-server reader terminated: %s", exc)
            finally:
                if self._loop is not None and not self._loop.is_closed():
                    self._loop.call_soon_threadsafe(self._queue.put_nowait, None)

        self._reader_thread = threading.Thread(
            target=_read_loop,
            name="app-server-stdio-reader",
            daemon=True,
        )
        self._reader_thread.start()

    async def read_message(self) -> str | None:
        self._ensure_started()
        assert self._queue is not None
        return await self._queue.get()

    async def write_message(self, text: str) -> None:
        if self._closed:
            return
        encoded = (text.rstrip("\r\n") + "\n").encode("utf-8")
        with self._write_lock:
            self._stdout.write(encoded)
            self._stdout.flush()

    async def close(self) -> None:
        self._closed = True


class FastAPIWebSocketTransport:
    """JSON-RPC transport over a FastAPI/Starlette WebSocket."""

    def __init__(self, websocket: Any) -> None:
        self._websocket = websocket
        self._write_lock = asyncio.Lock()
        self._closed = False

    async def read_message(self) -> str | None:
        if self._closed:
            return None
        try:
            text = await self._websocket.receive_text()
            return str(text)
        except Exception:
            return None

    async def write_message(self, text: str) -> None:
        if self._closed:
            return
        async with self._write_lock:
            await self._websocket.send_text(text)

    async def close(self) -> None:
        self._closed = True


class WebSocketServerTransport:
    """JSON-RPC transport over a `websockets` server connection."""

    def __init__(self, connection: Any) -> None:
        self._connection = connection
        self._write_lock = asyncio.Lock()
        self._closed = False

    async def read_message(self) -> str | None:
        if self._closed:
            return None
        try:
            frame = await self._connection.recv()
        except Exception:
            return None
        if isinstance(frame, bytes):
            return frame.decode("utf-8", errors="replace")
        return str(frame)

    async def write_message(self, text: str) -> None:
        if self._closed:
            return
        async with self._write_lock:
            await self._connection.send(text)

    async def close(self) -> None:
        self._closed = True
        try:
            await self._connection.close()
        except Exception:
            pass


RequestHandler = Callable[[dict[str, Any], "JsonRpcSession"], Awaitable[Any] | Any]
NotificationHandler = Callable[[dict[str, Any], "JsonRpcSession"], Awaitable[None] | None]


@dataclass
class _ConnectionGate:
    initialize_started: bool = False
    initialized_complete: bool = False


class JsonRpcSession:
    """Bidirectional JSON-RPC 2.0 session with Codex initialize/initialized gating."""

    def __init__(
        self,
        transport: JsonRpcTransport,
        *,
        on_disconnect: Callable[[], Awaitable[None] | None] | None = None,
    ) -> None:
        self._transport = transport
        self._on_disconnect = on_disconnect
        self._request_handlers: dict[str, RequestHandler] = {}
        self._notification_handlers: dict[str, NotificationHandler] = {}
        self._pending_outbound: dict[str, asyncio.Future[Any]] = {}
        self._inbound_tasks: set[asyncio.Task[None]] = set()
        self._gate = _ConnectionGate()
        self._counter = 0
        self._closed = False

    def register_request(self, method: str, handler: RequestHandler) -> None:
        self._request_handlers[method] = handler

    def register_notification(self, method: str, handler: NotificationHandler) -> None:
        self._notification_handlers[method] = handler

    def mark_initialize_completed(self) -> None:
        self._gate.initialize_started = True

    def mark_initialized_notification(self) -> None:
        if self._gate.initialize_started:
            self._gate.initialized_complete = True

    def after_response(self, callback: Callable[[], Awaitable[None] | None]) -> None:
        """Schedule a callback to run immediately after the active RPC response is sent."""
        hooks = _AFTER_RESPONSE_HOOKS.get()
        if hooks is not None:
            hooks.append(callback)
        else:
            task = asyncio.create_task(self._run_after_callback(callback))
            self._inbound_tasks.add(task)
            task.add_done_callback(self._inbound_tasks.discard)

    @staticmethod
    async def _run_after_callback(callback: Callable[[], Awaitable[None] | None]) -> None:
        res = callback()
        if inspect.isawaitable(res):
            await res

    async def notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        if self._closed:
            return
        payload = {
            "jsonrpc": "2.0",
            "method": method,
            "params": params or {},
            "emittedAtMs": int(time.time() * 1000),
        }
        await self._transport.write_message(json.dumps(payload, ensure_ascii=False))

    def next_request_id(self) -> str:
        """Allocate the next outbound JSON-RPC server request id."""
        self._counter += 1
        return f"srv_{self._counter}"

    async def send_request(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float | None = 300.0,
        request_id: str | None = None,
    ) -> Any:
        """Issue a bidirectional server request (e.g. approval/user input) and await client reply."""
        if self._closed:
            raise RuntimeError("JSON-RPC session is closed")
        req_id = request_id if request_id is not None else self.next_request_id()
        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._pending_outbound[req_id] = future
        payload = {"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}}
        try:
            await self._transport.write_message(json.dumps(payload, ensure_ascii=False))
            return await asyncio.wait_for(future, timeout=timeout)
        finally:
            self._pending_outbound.pop(req_id, None)
            if not future.done():
                future.cancel()

    async def _send_response(
        self,
        request_id: Any,
        *,
        result: Any = None,
        error: JsonRpcError | None = None,
    ) -> None:
        payload: dict[str, Any] = {"jsonrpc": "2.0", "id": request_id}
        if error is not None:
            payload["error"] = error.to_dict()
        else:
            payload["result"] = {} if result is None else result
        await self._transport.write_message(json.dumps(payload, ensure_ascii=False))

    def _resolve_outbound_response(self, message: dict[str, Any]) -> None:
        key = str(message.get("id"))
        future = self._pending_outbound.pop(key, None)
        if future is None or future.done():
            return
        err = message.get("error")
        if isinstance(err, dict):
            future.set_exception(
                JsonRpcError(
                    int(err.get("code", INTERNAL_ERROR)),
                    str(err.get("message") or "Client returned error"),
                    err.get("data"),
                )
            )
            return
        future.set_result(message.get("result", {}))

    async def _dispatch_request(self, message: dict[str, Any]) -> None:
        req_id = message["id"]
        method = str(message.get("method") or "")
        params = message.get("params")
        if params is None:
            params = {}
        if not isinstance(params, dict):
            await self._send_response(
                req_id,
                error=JsonRpcError(INVALID_PARAMS, "Request params must be a JSON object"),
            )
            return

        if method == "initialize":
            if self._gate.initialize_started:
                await self._send_response(
                    req_id,
                    error=JsonRpcError(INVALID_REQUEST, "Already initialized"),
                )
                return
        elif method == "initialized":
            if not self._gate.initialize_started:
                await self._send_response(
                    req_id,
                    error=JsonRpcError(INVALID_REQUEST, "Not initialized"),
                )
                return
            self._gate.initialized_complete = True
            await self._send_response(req_id, result={})
            return
        elif not self._gate.initialized_complete:
            await self._send_response(
                req_id,
                error=JsonRpcError(INVALID_REQUEST, "Not initialized"),
            )
            return

        handler = self._request_handlers.get(method)
        if handler is None:
            await self._send_response(
                req_id,
                error=JsonRpcError(METHOD_NOT_FOUND, f"Method not found: {method}"),
            )
            return

        hooks: list[Callable[[], Awaitable[None] | None]] = []
        token = _AFTER_RESPONSE_HOOKS.set(hooks)
        req_id_token = _CURRENT_REQUEST_ID.set(req_id)
        try:
            outcome = handler(params, self)
            if inspect.isawaitable(outcome):
                outcome = await outcome
            if method == "initialize":
                self.mark_initialize_completed()
            await self._send_response(req_id, result=outcome)
            for callback in hooks:
                try:
                    await self._run_after_callback(callback)
                except Exception:
                    logger.exception("Error in after-response hook for %s", method)
        except JsonRpcError as exc:
            await self._send_response(req_id, error=exc)
        except ValueError as exc:
            await self._send_response(req_id, error=JsonRpcError(INVALID_PARAMS, str(exc)))
        except Exception as exc:
            logger.exception("Unhandled error executing app-server method %s", method)
            await self._send_response(req_id, error=JsonRpcError(INTERNAL_ERROR, str(exc)))
        finally:
            _CURRENT_REQUEST_ID.reset(req_id_token)
            _AFTER_RESPONSE_HOOKS.reset(token)

    async def _dispatch_notification(self, message: dict[str, Any]) -> None:
        method = str(message.get("method") or "")
        params = message.get("params") or {}
        if not isinstance(params, dict):
            return
        if method == "initialized":
            self.mark_initialized_notification()
        handler = self._notification_handlers.get(method)
        if handler is None:
            return
        try:
            outcome = handler(params, self)
            if inspect.isawaitable(outcome):
                await outcome
        except Exception:
            logger.exception("Error handling notification %s", method)

    async def serve_forever(self) -> None:
        """Process inbound JSON-RPC messages until EOF or close."""
        try:
            while not self._closed:
                raw = await self._transport.read_message()
                if raw is None:
                    break
                try:
                    message = json.loads(raw)
                except ValueError:
                    await self._send_response(
                        None,
                        error=JsonRpcError(PARSE_ERROR, "Invalid JSON payload"),
                    )
                    continue
                if not isinstance(message, dict):
                    await self._send_response(
                        None,
                        error=JsonRpcError(INVALID_REQUEST, "JSON-RPC message must be an object"),
                    )
                    continue
                if "id" in message and "method" not in message:
                    self._resolve_outbound_response(message)
                    continue
                if "id" in message and "method" in message:
                    task = asyncio.create_task(self._dispatch_request(message))
                    self._inbound_tasks.add(task)
                    task.add_done_callback(self._inbound_tasks.discard)
                    continue
                if "method" in message:
                    task = asyncio.create_task(self._dispatch_notification(message))
                    self._inbound_tasks.add(task)
                    task.add_done_callback(self._inbound_tasks.discard)
                    continue
                await self._send_response(
                    None,
                    error=JsonRpcError(INVALID_REQUEST, "Invalid JSON-RPC request"),
                )
        finally:
            await self.close()

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        for fut in list(self._pending_outbound.values()):
            if not fut.done():
                fut.set_exception(JsonRpcError(INTERNAL_ERROR, "Session closed"))
        self._pending_outbound.clear()
        for task in list(self._inbound_tasks):
            if not task.done():
                task.cancel()
        if self._inbound_tasks:
            await asyncio.gather(*self._inbound_tasks, return_exceptions=True)
        if self._on_disconnect is not None:
            res = self._on_disconnect()
            if inspect.isawaitable(res):
                await res
        await self._transport.close()
