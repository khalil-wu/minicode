"""The Codex exec-server JSON-RPC dialect (no jsonrpc field)."""
from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from typing import Any

from .errors import ExecutorClosed, ExecutorDisconnected, ExecutorProtocolError, ExecutorRpcError
from .transport import MAX_MESSAGE_BYTES, TransportCloseReceipt

MAX_IN_FLIGHT_CALLS = 1024
MAX_IN_FLIGHT_SERVER_CALLS = 256
MAX_JSON_NODES = 256 * 1024
STREAM_NOTIFICATION_METHODS = {"process/output", "process/exited", "process/closed", "http/request/bodyDelta"}
NETWORK_POLICY_REQUEST_METHOD = "network/policyRequest"
NETWORK_POLICY_DENIAL_REASON = "not_allowed"
FS_WATCH_MISSING_METHOD = "fs/watchMissing"
FS_MISSING_CHANGED_METHOD = "fs/missingChanged"
logger = logging.getLogger(__name__)
_AFTER_INBOUND_RESPONSE: ContextVar[list[Callable[[], Awaitable[None]]] | None] = ContextVar(
    "executor_rpc_after_inbound_response",
    default=None,
)


def defer_after_inbound_response(callback: Callable[[], Awaitable[None]]) -> bool:
    """Queue a post-send action for the active inbound RPC handler, if any."""
    callbacks = _AFTER_INBOUND_RESPONSE.get()
    if callbacks is None:
        return False
    callbacks.append(callback)
    return True


def _reject_duplicate_json_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj: dict[str, Any] = {}
    for key, value in pairs:
        if key in obj:
            raise ExecutorProtocolError(f"exec-server JSON-RPC object contains duplicate key: {key!r}")
        obj[key] = value
    return obj


def _is_valid_inbound_request_id(value: Any, *, integer_only: bool = False) -> bool:
    if type(value) is int:
        return value >= 0
    if not integer_only and isinstance(value, str):
        return bool(value) and len(value) <= 256
    return False


class RpcConnection:
    def __init__(self, transport, *, on_notification: Callable[[str, dict], None],
                 on_disconnect: Callable[[RpcConnection, Exception], None],
                 inbound_request: Callable[[str, Any], Awaitable[Any]] | None = None,
                 require_integer_inbound_ids: bool = False):
        self.transport = transport
        self.on_notification = on_notification
        self.on_disconnect = on_disconnect
        self.inbound_request = inbound_request
        self.require_integer_inbound_ids = require_integer_inbound_ids
        self.pending: dict[int, asyncio.Future] = {}
        self.cleanup_request_ids: set[int] = set()
        self.next_id = 1
        self.send_lock = asyncio.Lock()
        self.failure: Exception | None = None
        self.closed = False
        self.inbound_tasks: set[asyncio.Task] = set()
        self.active_inbound_ids: set[int | str] = set()
        self._watch_id = 0
        self._missing_watch_future: asyncio.Future[None] | None = None
        self.reader = asyncio.create_task(self._read(), name="executor-rpc-reader")
        self.close_task: asyncio.Task[TransportCloseReceipt] | None = None

    @property
    def connected(self) -> bool:
        return not self.closed and self.failure is None

    async def send(self, message: dict) -> None:
        async with self.send_lock:
            if not self.connected:
                raise self.failure or ExecutorClosed("exec-server connection is closed")
            await self.transport.send(json.dumps(message, ensure_ascii=False, allow_nan=False, separators=(",", ":")))

    async def request(self, method: str, params: Any, *, cleanup: bool = False) -> Any:
        if len(self.pending) >= MAX_IN_FLIGHT_CALLS + int(cleanup):
            raise ExecutorProtocolError("exec-server in-flight request limit reached")
        request_id = self.next_id
        self.next_id += 1
        future = asyncio.get_running_loop().create_future()
        self.pending[request_id] = future
        if cleanup:
            self.cleanup_request_ids.add(request_id)
        try:
            await self.send({"id": request_id, "method": method, "params": params})
            return await future
        finally:
            self.pending.pop(request_id, None)
            self.cleanup_request_ids.discard(request_id)
            if not future.done():
                future.cancel()

    async def notify(self, method: str, params: Any) -> None:
        await self.send({"method": method, "params": params})

    async def watch_missing(
        self,
        missing: list[str],
        present: str | None = None,
    ) -> asyncio.Future[None] | None:
        """Install one connection-scoped `fs/watchMissing` watcher (Codex `rpc.rs:554-580`)."""
        loop = asyncio.get_running_loop()
        future: asyncio.Future[None] = loop.create_future()
        previous = self._missing_watch_future
        if previous is not None and not previous.done():
            previous.cancel()
        self._watch_id += 1
        watch_id = self._watch_id
        self._missing_watch_future = future
        response = await self.request(
            FS_WATCH_MISSING_METHOD,
            {"watchId": watch_id, "missing": list(missing), "present": present},
        )
        if not isinstance(response, dict) or not isinstance(response.get("watching"), bool):
            if self._missing_watch_future is future:
                self._missing_watch_future = None
            raise ExecutorProtocolError("fs/watchMissing returned an invalid response")
        if response["watching"]:
            return future
        if self._missing_watch_future is future:
            self._missing_watch_future = None
        return None

    def _clear_missing_watch(self) -> None:
        future = self._missing_watch_future
        self._missing_watch_future = None
        if future is not None and not future.done():
            future.cancel()

    def abort_pending(self, reason: Exception) -> None:
        # Retire ordinary waiters before host teardown. The reader/transport
        # remains available for the original resource cleanup requests.
        for request_id, future in tuple(self.pending.items()):
            if request_id not in self.cleanup_request_ids and not future.done():
                future.set_exception(reason)

    async def _handle_request(self, message: dict) -> None:
        request_id = message["id"]
        after_send: list[Callable[[], Awaitable[None]]] = []
        token = _AFTER_INBOUND_RESPONSE.set(after_send)
        try:
            try:
                if self.inbound_request is None:
                    raise ExecutorRpcError(-32601, f"method not found: {message['method']}")
                result = await self.inbound_request(message["method"], message.get("params"))
            except ExecutorRpcError as error:
                response = {"id": request_id, "error": {"code": error.code, "message": str(error), "data": error.data}}
            except asyncio.CancelledError:
                if not self.connected:
                    logger.debug("Executor inbound request cancelled after connection closed: id=%r method=%s",
                        request_id, message["method"], exc_info=True)
                    raise
                logger.warning("Executor inbound request cancelled: id=%r method=%s", request_id, message["method"], exc_info=True)
                response = {"id": request_id, "error": {"code": -32603,
                    "message": "Executor inbound request was cancelled", "data": None}}
            except Exception as error:
                # Source rpc.rs::internal_error terminates the original request;
                # keep the Python cause and owner in the log as well as the wire.
                logger.exception("Executor inbound handler failed: id=%r method=%s", request_id, message["method"])
                response = {"id": request_id, "error": {"code": -32603, "message": str(error), "data": None}}
            else:
                response = {"id": request_id, "result": result}
            try:
                if self.connected:
                    await self.send(response)
            finally:
                while after_send:
                    await after_send.pop(0)()
        finally:
            _AFTER_INBOUND_RESPONSE.reset(token)
            self.active_inbound_ids.discard(request_id)

    def _inbound_finished(self, task: asyncio.Task) -> None:
        self.inbound_tasks.discard(task)
        if not task.cancelled() and (error := task.exception()) is not None:
            logger.error("Executor inbound response failed: owner=%s", task.get_name(),
                exc_info=(type(error), error, error.__traceback__))

    async def _read(self) -> None:
        try:
            while True:
                raw = await self.transport.recv()
                size = len(raw.encode("utf-8"))
                if size > MAX_MESSAGE_BYTES:
                    raise ExecutorProtocolError("exec-server message exceeds 64 MiB")
                message = json.loads(raw, object_pairs_hook=_reject_duplicate_json_keys)
                if not isinstance(message, dict):
                    raise ExecutorProtocolError("exec-server JSON-RPC message must be an object")
                nodes, stack = 0, [message]
                while stack:
                    item = stack.pop()
                    nodes += 1
                    if nodes > MAX_JSON_NODES:
                        raise ExecutorProtocolError("exec-server JSON-RPC message exceeds 262144 JSON values")
                    if isinstance(item, dict):
                        stack.extend(item.values())
                    elif isinstance(item, list):
                        stack.extend(item)
                if "method" in message:
                    method = message["method"]
                    if not isinstance(method, str) or not method:
                        raise ExecutorProtocolError("exec-server JSON-RPC method must be a non-empty string")
                    limit = 2 * 1024 * 1024 if method in STREAM_NOTIFICATION_METHODS and "id" not in message else 8192
                    if size > limit:
                        raise ExecutorProtocolError("exec-server inbound request/notification exceeds Source limit")
                    if "id" in message:
                        request_id = message["id"]
                        if not _is_valid_inbound_request_id(request_id, integer_only=self.require_integer_inbound_ids):
                            raise ExecutorProtocolError("exec-server sent an invalid request ID")
                        if request_id in self.active_inbound_ids:
                            raise ExecutorProtocolError("exec-server reused an in-flight request ID")
                        if len(self.inbound_tasks) >= MAX_IN_FLIGHT_SERVER_CALLS:
                            if method == NETWORK_POLICY_REQUEST_METHOD:
                                await self.send({
                                    "id": request_id,
                                    "result": {"decision": {"type": "deny", "reason": NETWORK_POLICY_DENIAL_REASON}},
                                })
                            else:
                                await self.send({
                                    "id": request_id,
                                    "error": {
                                        "code": -32001,
                                        "message": "exec-server inbound request concurrency limit reached",
                                        "data": None,
                                    },
                                })
                            continue
                        self.active_inbound_ids.add(request_id)
                        task = asyncio.create_task(self._handle_request(message),
                            name=f"executor-inbound-request:{method}:{request_id}")
                        self.inbound_tasks.add(task)
                        task.add_done_callback(self._inbound_finished)
                    else:
                        if method == FS_MISSING_CHANGED_METHOD:
                            params = message.get("params")
                            watch_id = params.get("watchId") if isinstance(params, dict) else None
                            if (
                                self._missing_watch_future is not None
                                and not self._missing_watch_future.done()
                                and (not isinstance(watch_id, int) or isinstance(watch_id, bool) or watch_id == self._watch_id)
                            ):
                                future = self._missing_watch_future
                                self._missing_watch_future = None
                                future.set_result(None)
                            continue
                        self.on_notification(method, message.get("params", {}))
                else:
                    future = self.pending.get(message["id"])
                    if future is None or future.done():
                        continue
                    if "error" in message:
                        error = message["error"]
                        future.set_exception(ExecutorRpcError(error["code"], error["message"], error.get("data")))
                    else:
                        future.set_result(message["result"])
        except asyncio.CancelledError:
            raise
        except Exception as error:
            failure = error if isinstance(error, ExecutorProtocolError) else (
                ExecutorProtocolError(str(error)) if isinstance(error, (ValueError, KeyError, TypeError, UnicodeError))
                else ExecutorDisconnected(str(error))
            )
            self.failure = failure
            self._clear_missing_watch()
            for future in tuple(self.pending.values()):
                if not future.done():
                    future.set_exception(failure)
            self.on_disconnect(self, failure)

    async def _close(self) -> TransportCloseReceipt:
        self.closed = True
        self._clear_missing_watch()
        failure = ExecutorClosed("exec-server connection closed by owner")
        for future in tuple(self.pending.values()):
            if not future.done():
                future.set_exception(failure)
        for task in self.inbound_tasks:
            task.cancel()
        await asyncio.gather(*self.inbound_tasks, return_exceptions=True)
        self.active_inbound_ids.clear()
        receipt = await self.transport.close()
        self.reader.cancel()
        await asyncio.gather(self.reader, return_exceptions=True)
        return receipt

    async def close(self) -> TransportCloseReceipt:
        if self.close_task is None:
            self.close_task = asyncio.create_task(self._close(), name="executor-rpc-close")
        return await asyncio.shield(self.close_task)
