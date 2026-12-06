"""Task-scoped MCP event stream manager (1:1 `codex-rs/ext/mcp/src/stream_manager.rs`).

Each `(thread_id, subscription_id)` runs an independent worker with a monotonic
`stream_attempt_id`, bounded update queue (`EVENT_UPDATE_CAPACITY = 64`),
90-second activation timeout waiting for `"notifications/events/active"`,
graceful completion on `"notifications/events/terminated"`, immediate abort on
server removal / access change, and non-blocking cancellation even when the
update queue is full.
"""
from __future__ import annotations

import asyncio
import copy
import logging
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Mapping

logger = logging.getLogger(__name__)

EVENT_UPDATE_CAPACITY = 64
ACTIVATION_TIMEOUT_SECONDS = 90.0
MAX_EVENT_STREAMS_PER_CONNECTION = 64

EVENT_STREAM_REQUEST_METHOD = "events/stream"
EVENT_ACTIVE_NOTIFICATION = "notifications/events/active"
EVENT_TERMINATED_NOTIFICATION = "notifications/events/terminated"


@dataclass(frozen=True)
class McpEventNotification:
    method: str
    params: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class McpEventStreamNotificationUpdate:
    thread_id: str
    subscription_id: str
    stream_attempt_id: int
    notification: McpEventNotification


@dataclass(frozen=True)
class McpEventStreamEndedUpdate:
    thread_id: str
    subscription_id: str
    stream_attempt_id: int
    error: Exception | None = None


McpEventStreamUpdate = McpEventStreamNotificationUpdate | McpEventStreamEndedUpdate


class McpEventStream:
    """Single open MCP event stream delivering raw lifecycle/event notifications."""

    def __init__(
        self,
        *,
        recv_fn: Callable[[], Awaitable[McpEventNotification | None]] | None = None,
        close_fn: Callable[[], Awaitable[None] | None] | None = None,
        queue: asyncio.Queue[McpEventNotification | None] | None = None,
    ) -> None:
        self._recv_fn = recv_fn
        self._close_fn = close_fn
        self._queue: asyncio.Queue[McpEventNotification | BaseException | None] = (
            queue if queue is not None else asyncio.Queue()
        )
        self._closed = False

    def push_notification(self, method: str, params: Mapping[str, Any] | None = None) -> None:
        """Deliver an inbound MCP notification into a queue-backed stream."""
        if self._closed:
            return
        self._queue.put_nowait(
            McpEventNotification(
                method=str(method),
                params=copy.deepcopy(dict(params)) if isinstance(params, Mapping) else {},
            )
        )

    def push_error(self, error: BaseException) -> None:
        """Signal a terminal transport/protocol error on a queue-backed stream."""
        if self._closed:
            return
        self._queue.put_nowait(error)

    def push_eof(self) -> None:
        """Signal clean end-of-stream for a queue-backed stream."""
        if self._closed:
            return
        self._queue.put_nowait(None)

    async def recv(self) -> McpEventNotification | None:
        if self._closed:
            return None
        if self._recv_fn is not None:
            return await self._recv_fn()
        item = await self._queue.get()
        if isinstance(item, BaseException):
            raise item
        return item

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._close_fn is not None:
            res = self._close_fn()
            if asyncio.iscoroutine(res) or hasattr(res, "__await__"):
                await res


class McpEventStreamOpener:
    """Opens one MCP event stream and watches server removal / access changes."""

    def __init__(
        self,
        open_fn: Callable[
            [str, Any, dict[str, Any] | None],
            Awaitable[McpEventStream],
        ],
        *,
        server_name: str = "",
        access_change_event: asyncio.Event | None = None,
        server_removed_event: asyncio.Event | None = None,
    ) -> None:
        self._open_fn = open_fn
        self.server_name = server_name
        self.access_change_event = access_change_event or asyncio.Event()
        self.server_removed_event = server_removed_event or asyncio.Event()

    def trigger_access_change(self) -> None:
        self.access_change_event.set()

    def trigger_server_removed(self) -> None:
        self.server_removed_event.set()

    async def wait_for_access_change(self) -> None:
        if self.access_change_event.is_set() or self.server_removed_event.is_set():
            return
        t1 = asyncio.create_task(self.access_change_event.wait())
        t2 = asyncio.create_task(self.server_removed_event.wait())
        try:
            await asyncio.wait({t1, t2}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for t in (t1, t2):
                if not t.done():
                    t.cancel()
            await asyncio.gather(t1, t2, return_exceptions=True)

    async def open(
        self,
        event_name: str,
        arguments: Any,
        request_meta: dict[str, Any] | None = None,
    ) -> McpEventStream:
        if self.access_change_event.is_set() or self.server_removed_event.is_set():
            raise RuntimeError("event subscription access changed")
        open_task = asyncio.create_task(self._open_fn(event_name, arguments, request_meta))
        change_task = asyncio.create_task(self.wait_for_access_change())
        try:
            done, _ = await asyncio.wait(
                {open_task, change_task},
                return_when=asyncio.FIRST_COMPLETED,
            )
            if change_task in done and not open_task.done():
                open_task.cancel()
                await asyncio.gather(open_task, return_exceptions=True)
                raise RuntimeError("event subscription access changed")
            return open_task.result()
        finally:
            for t in (open_task, change_task):
                if not t.done():
                    t.cancel()
            await asyncio.gather(open_task, change_task, return_exceptions=True)


@dataclass
class _ManagedEventStream:
    thread_id: str
    subscription_id: str
    stream_attempt_id: int
    server_name: str
    owner_tag: Any
    opener: McpEventStreamOpener
    active: bool = False
    worker: asyncio.Task[None] | None = None
    live_stream: McpEventStream | None = None


class McpEventStreamManager:
    """Tracks MCP event streams by `(thread_id, subscription_id)` (Codex parity)."""

    def __init__(self, *, update_capacity: int = EVENT_UPDATE_CAPACITY) -> None:
        self._streams: dict[tuple[str, str], _ManagedEventStream] = {}
        self._next_stream_attempt_id = 1
        self._updates: asyncio.Queue[McpEventStreamUpdate] = asyncio.Queue(
            maxsize=max(1, int(update_capacity))
        )
        self._updates_closed = asyncio.Event()
        self._shutdown = False

    @property
    def updates(self) -> asyncio.Queue[McpEventStreamUpdate]:
        return self._updates

    def close_updates(self) -> None:
        """Signal that the update consumer has stopped; running workers abort."""
        self._updates_closed.set()

    def _prune_finished(self) -> None:
        for key in [k for k, s in self._streams.items() if s.worker is not None and s.worker.done()]:
            self._streams.pop(key, None)

    def active_count_for_owner(self, owner_tag: Any) -> int:
        self._prune_finished()
        return sum(1 for s in self._streams.values() if s.owner_tag == owner_tag)

    def has_subscription(self, subscription_id: str) -> bool:
        self._prune_finished()
        return any(s.subscription_id == subscription_id for s in self._streams.values())

    def get_stream_entry(self, subscription_id: str) -> _ManagedEventStream | None:
        self._prune_finished()
        for entry in self._streams.values():
            if entry.subscription_id == subscription_id:
                return entry
        return None

    def dispatch_server_notification(
        self,
        server_name: str,
        method: str,
        params: Mapping[str, Any] | None = None,
    ) -> int:
        """Route an MCP server notification into active queue-backed streams for `server_name`."""
        self._prune_finished()
        delivered = 0
        target_sub = (
            str(params.get("subscriptionId") or params.get("subscription_id") or "").strip()
            if isinstance(params, Mapping)
            else ""
        )
        for entry in list(self._streams.values()):
            if entry.server_name != server_name:
                continue
            if target_sub and entry.subscription_id != target_sub:
                continue
            if entry.live_stream is not None:
                entry.live_stream.push_notification(method, params)
                delivered += 1
        return delivered

    async def start(
        self,
        thread_id: str,
        subscription_id: str,
        opener: McpEventStreamOpener,
        event_name: str,
        arguments: Any,
        request_meta: dict[str, Any] | None = None,
        *,
        activation_timeout: float = ACTIVATION_TIMEOUT_SECONDS,
        server_name: str = "",
        owner_tag: Any = None,
    ) -> int:
        """Open a stream and return its `stream_attempt_id` once `"notifications/events/active"` arrives."""
        if self._shutdown:
            raise RuntimeError("MCP event stream manager is shut down")
        self._prune_finished()

        key = (thread_id, subscription_id)
        existing = self._streams.get(key)
        if existing is not None:
            if existing.active:
                return existing.stream_attempt_id
            raise RuntimeError("MCP event subscription is already starting or finishing")

        stream_attempt_id = self._next_stream_attempt_id
        self._next_stream_attempt_id += 1

        loop = asyncio.get_running_loop()
        ready_future: asyncio.Future[int] = loop.create_future()
        managed = _ManagedEventStream(
            thread_id=thread_id,
            subscription_id=subscription_id,
            stream_attempt_id=stream_attempt_id,
            server_name=server_name or opener.server_name,
            owner_tag=owner_tag,
            opener=opener,
        )

        deadline = loop.time() + max(0.001, float(activation_timeout))

        async def _remaining_timeout() -> float:
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise TimeoutError("MCP event stream activation timed out")
            return remaining

        async def _put_update(item: McpEventStreamUpdate, *, bounded_by_deadline: bool) -> None:
            put_task = asyncio.create_task(self._updates.put(item))
            closed_task = asyncio.create_task(self._updates_closed.wait())
            try:
                timeout = await _remaining_timeout() if bounded_by_deadline else None
                done, _ = await asyncio.wait(
                    {put_task, closed_task},
                    timeout=timeout,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if not done:
                    raise TimeoutError("MCP event stream activation timed out")
                if closed_task in done and not put_task.done():
                    raise RuntimeError("MCP event stream receiver was dropped")
                put_task.result()
            finally:
                for t in (put_task, closed_task):
                    if not t.done():
                        t.cancel()
                await asyncio.gather(put_task, closed_task, return_exceptions=True)

        async def _forward() -> None:
            stream = await asyncio.wait_for(
                opener.open(event_name, arguments, request_meta),
                timeout=await _remaining_timeout(),
            )
            managed.live_stream = stream
            try:
                while True:
                    if not ready_future.done():
                        notification = await asyncio.wait_for(
                            stream.recv(),
                            timeout=await _remaining_timeout(),
                        )
                    else:
                        notification = await stream.recv()
                    if notification is None:
                        return

                    activates = notification.method == EVENT_ACTIVE_NOTIFICATION
                    terminates = notification.method == EVENT_TERMINATED_NOTIFICATION
                    if activates:
                        managed.active = True
                        if not ready_future.done():
                            ready_future.set_result(stream_attempt_id)

                    await _put_update(
                        McpEventStreamNotificationUpdate(
                            thread_id=thread_id,
                            subscription_id=subscription_id,
                            stream_attempt_id=stream_attempt_id,
                            notification=notification,
                        ),
                        bounded_by_deadline=not ready_future.done(),
                    )
                    if terminates:
                        return
            finally:
                managed.live_stream = None
                try:
                    await stream.close()
                except Exception:
                    logger.debug("Ignoring error closing MCP event stream %s", subscription_id, exc_info=True)

        async def _worker() -> None:
            result_error: Exception | None = None
            cancelled = False
            forward_task = asyncio.create_task(_forward())
            access_task = asyncio.create_task(opener.wait_for_access_change())
            closed_task = asyncio.create_task(self._updates_closed.wait())
            try:
                done, _ = await asyncio.wait(
                    {forward_task, access_task, closed_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if access_task in done and not forward_task.done():
                    result_error = RuntimeError("MCP event stream access changed")
                elif closed_task in done and not forward_task.done():
                    result_error = RuntimeError("MCP event stream receiver was dropped")
                elif forward_task in done:
                    try:
                        forward_task.result()
                    except TimeoutError:
                        result_error = TimeoutError("MCP event stream activation timed out")
                    except Exception as exc:
                        result_error = exc
            except asyncio.CancelledError:
                cancelled = True
                raise
            finally:
                for t in (forward_task, access_task, closed_task):
                    if not t.done():
                        t.cancel()
                await asyncio.gather(forward_task, access_task, closed_task, return_exceptions=True)
                managed.active = False
                if self._streams.get(key) is managed:
                    self._streams.pop(key, None)
                if not ready_future.done():
                    if result_error is not None:
                        ready_future.set_exception(result_error)
                    else:
                        ready_future.set_exception(
                            RuntimeError("MCP event stream ended before becoming active")
                        )
                # Explicit cancellation aborts without waiting for queue capacity (stream_manager.rs:60-61).
                if not cancelled and not self._updates_closed.is_set():
                    try:
                        put_end = asyncio.create_task(
                            self._updates.put(
                                McpEventStreamEndedUpdate(
                                    thread_id=thread_id,
                                    subscription_id=subscription_id,
                                    stream_attempt_id=stream_attempt_id,
                                    error=result_error,
                                )
                            )
                        )
                        end_closed = asyncio.create_task(self._updates_closed.wait())
                        try:
                            await asyncio.wait(
                                {put_end, end_closed},
                                return_when=asyncio.FIRST_COMPLETED,
                            )
                        finally:
                            for t in (put_end, end_closed):
                                if not t.done():
                                    t.cancel()
                            await asyncio.gather(put_end, end_closed, return_exceptions=True)
                    except asyncio.CancelledError:
                        pass

        managed.worker = asyncio.create_task(
            _worker(),
            name=f"mcp-event-stream-{subscription_id}-{stream_attempt_id}",
        )
        self._streams[key] = managed
        return await ready_future

    async def _abort_entries(self, entries: list[_ManagedEventStream]) -> int:
        for entry in entries:
            entry.opener.trigger_server_removed()
            if entry.worker is not None and not entry.worker.done():
                entry.worker.cancel()
        tasks = [entry.worker for entry in entries if entry.worker is not None]
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        return len(entries)

    async def cancel(self, thread_id: str, subscription_id: str) -> bool:
        """Cancel one subscription immediately without waiting on output queue capacity."""
        entry = self._streams.pop((thread_id, subscription_id), None)
        if entry is None:
            return False
        await self._abort_entries([entry])
        return True

    async def cancel_by_subscription_id(self, subscription_id: str) -> bool:
        """Cancel all entries matching `subscription_id` across threads."""
        matches = [
            self._streams.pop(key)
            for key in [k for k, v in self._streams.items() if v.subscription_id == subscription_id]
        ]
        if not matches:
            return False
        await self._abort_entries(matches)
        return True

    async def cancel_server(self, server_name: str) -> int:
        """Terminate all active event streams belonging to a removed/disconnected MCP server."""
        matches = [
            self._streams.pop(key)
            for key in [k for k, v in self._streams.items() if v.server_name == server_name]
        ]
        if not matches:
            return 0
        return await self._abort_entries(matches)

    async def cancel_thread(self, thread_id: str) -> int:
        matches = [
            self._streams.pop(key)
            for key in [k for k, v in self._streams.items() if v.thread_id == thread_id]
        ]
        if not matches:
            return 0
        return await self._abort_entries(matches)

    async def cancel_owner(self, owner_tag: Any) -> int:
        matches = [
            self._streams.pop(key)
            for key in [k for k, v in self._streams.items() if v.owner_tag == owner_tag]
        ]
        if not matches:
            return 0
        return await self._abort_entries(matches)

    async def shutdown(self) -> None:
        """Permanently reject new starts and abort/drain all active workers."""
        self._shutdown = True
        self._updates_closed.set()
        entries = list(self._streams.values())
        self._streams.clear()
        await self._abort_entries(entries)


def create_client_event_stream_opener(
    client: Any,
    *,
    server_name: str,
    access_change_event: asyncio.Event | None = None,
    server_removed_event: asyncio.Event | None = None,
) -> McpEventStreamOpener:
    """Build an `McpEventStreamOpener` for a live `MCPClient` (or test double).

    Uses the real MCP `events/stream` request or dedicated client `open_event_stream`
    hook — never falls back to `subscribe_resource`.
    """

    async def _open(
        event_name: str,
        arguments: Any,
        request_meta: dict[str, Any] | None,
    ) -> McpEventStream:
        # 1. Explicit native event-stream opener on client (real or test client)
        open_hook = getattr(client, "open_event_stream", None)
        if callable(open_hook):
            opened = open_hook(event_name, arguments, request_meta)
            if asyncio.iscoroutine(opened) or hasattr(opened, "__await__"):
                opened = await opened
            if isinstance(opened, McpEventStream):
                return opened
            if hasattr(opened, "recv"):
                close_hook = getattr(opened, "close", None) or getattr(opened, "aclose", None)
                return McpEventStream(recv_fn=opened.recv, close_fn=close_hook)

        # 2. Live MCPClient JSON-RPC `events/stream` request + notification queue
        queue: asyncio.Queue[McpEventNotification | BaseException | None] = asyncio.Queue()
        request_task: asyncio.Task[Any] | None = None
        params: dict[str, Any] = {
            "name": event_name,
            "arguments": copy.deepcopy(arguments) if arguments is not None else {},
        }
        if isinstance(request_meta, Mapping):
            params["_meta"] = copy.deepcopy(dict(request_meta))

        send_event_req = getattr(client, "send_event_stream_request", None)
        if callable(send_event_req):
            async def _drive_request() -> None:
                try:
                    res = await send_event_req(params)
                    if isinstance(res, Mapping) and res.get("method"):
                        queue.put_nowait(
                            McpEventNotification(
                                method=str(res["method"]),
                                params=dict(res.get("params") or {})
                                if isinstance(res.get("params"), Mapping)
                                else {},
                            )
                        )
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    logger.debug(
                        "[MCP:%s] events/stream request ended with error: %s",
                        server_name,
                        exc,
                    )
                    queue.put_nowait(exc)

            request_task = asyncio.create_task(_drive_request())
        else:
            # Check raw MCP session custom request capability (`events/stream`)
            raw_session = getattr(client, "_session", None)
            if raw_session is not None and callable(getattr(raw_session, "send_request", None)):
                async def _drive_session_request() -> None:
                    try:
                        from mcp import types as mcp_types

                        class _RawEventsStreamRequest(mcp_types.Request):
                            method: str = EVENT_STREAM_REQUEST_METHOD
                            params: dict[str, Any] | None = None

                        req = mcp_types.ClientRequest(_RawEventsStreamRequest(params=params))
                        await raw_session.send_request(req, mcp_types.EmptyResult)
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:
                        logger.debug(
                            "[MCP:%s] raw events/stream request terminated: %s",
                            server_name,
                            exc,
                        )
                        queue.put_nowait(exc)

                request_task = asyncio.create_task(_drive_session_request())

        async def _close() -> None:
            if request_task is not None and not request_task.done():
                request_task.cancel()
                await asyncio.gather(request_task, return_exceptions=True)
            queue.put_nowait(None)

        return McpEventStream(queue=queue, close_fn=_close)

    return McpEventStreamOpener(
        _open,
        server_name=server_name,
        access_change_event=access_change_event,
        server_removed_event=server_removed_event,
    )
