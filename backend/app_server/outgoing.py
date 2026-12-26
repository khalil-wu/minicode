"""Bounded service-owned outbound admission and per-connection writers."""
from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass
from itertools import count
from typing import Any, Awaitable, Callable


CHANNEL_CAPACITY = 128


class OutgoingClosed(Exception):
    """The outbound receiver or connection writer is closed."""


@dataclass
class _Envelope:
    connection: Any
    text: str
    write_complete: asyncio.Future[None] | None = None


@dataclass
class _PendingToolCall:
    thread_id: str
    text: str
    reply: asyncio.Future[Any]
    recipients: set[Any]


@dataclass
class _Connection:
    transport: Any
    disconnectable: bool
    on_disconnect: Callable[[], Awaitable[None]]
    queue: asyncio.Queue[_Envelope]
    task: asyncio.Task[None] | None = None
    closed: bool = False


def _finish(envelope: _Envelope, error: Exception | None = None) -> None:
    future = envelope.write_complete
    if future is not None and not future.done():
        if error is None:
            future.set_result(None)
        else:
            future.set_exception(error)


class OutgoingPermit:
    def __init__(self, owner: "OutgoingMessageQueue"):
        self._owner = owner
        self._used = False

    def send(self, connection: Any, text: str, *, wait_for_write: bool = False) -> asyncio.Future[None] | None:
        """Synchronous commit: nothing can suspend between the guard and handoff."""
        if self._used:
            raise RuntimeError("Outgoing permit was already consumed")
        self._used = True
        if self._owner.closed:
            self._owner._release_capacity()
            raise OutgoingClosed()
        self._owner._ensure_running()
        complete = asyncio.get_running_loop().create_future() if wait_for_write else None
        if complete is not None:
            # Retrieve errors even if the waiting request is cancelled after commit.
            complete.add_done_callback(lambda future: None if future.cancelled() else future.exception())
        self._owner._queue.put_nowait(_Envelope(connection, text, complete))
        return complete

    def release(self) -> None:
        if not self._used:
            self._used = True
            self._owner._release_capacity()


class OutgoingMessageQueue:
    """Reserve central capacity first; route committed messages in FIFO order."""

    def __init__(self) -> None:
        # outgoing_message.rs owns one sequence across all connection writers.
        self.server_request_ids = count()
        self._tool_calls: dict[str | int, _PendingToolCall] = {}
        self._available = CHANNEL_CAPACITY
        self._waiters: deque[asyncio.Future[OutgoingPermit]] = deque()
        self._queue: asyncio.Queue[_Envelope] = asyncio.Queue()
        self._connections: dict[Any, _Connection] = {}
        self._router: asyncio.Task[None] | None = None
        self._router_tasks: set[asyncio.Task[None]] = set()
        self._writer_tasks: set[asyncio.Task[None]] = set()
        self._disconnect_tasks: set[asyncio.Task[None]] = set()
        self.closed = False

    @property
    def available_capacity(self) -> int:
        return self._available

    def bind(self, connection: Any, transport: Any, *, disconnectable: bool, on_disconnect: Callable[[], Awaitable[None]]) -> None:
        if self.closed:
            raise OutgoingClosed()
        if connection not in self._connections:
            self._connections[connection] = _Connection(transport, disconnectable, on_disconnect, asyncio.Queue(CHANNEL_CAPACITY))

    def _ensure_running(self) -> None:
        if self._router is None:
            self._router = asyncio.create_task(self._route())
            self._router_tasks.add(self._router)
            self._router.add_done_callback(self._router_tasks.discard)
        for connection, state in self._connections.items():
            if state.task is None:
                state.task = asyncio.create_task(self._write(connection, state))
                self._writer_tasks.add(state.task)
                state.task.add_done_callback(self._writer_tasks.discard)

    async def reserve(self) -> OutgoingPermit:
        if self.closed:
            raise OutgoingClosed()
        self._ensure_running()
        if self._available:
            self._available -= 1
            return OutgoingPermit(self)
        future = asyncio.get_running_loop().create_future()
        self._waiters.append(future)
        try:
            return await future
        except asyncio.CancelledError:
            if future.done() and not future.cancelled() and future.exception() is None:
                future.result().release()
            else:
                try:
                    self._waiters.remove(future)
                except ValueError:
                    pass
            raise

    def _release_capacity(self) -> None:
        self._available += 1
        if self.closed:
            return
        while self._waiters:
            future = self._waiters.popleft()
            if future.done():
                continue
            self._available -= 1
            future.set_result(OutgoingPermit(self))
            break

    async def request_tool(
        self, connection: Any, request_id: str | int, thread_id: str, text: str, timeout: float | None,
    ) -> Any:
        # A desktop request belongs to the turn, even if the originating
        # connection closes while the client is still handling it.
        permit = await self.reserve()
        try:
            if connection not in self._connections or self.closed:
                raise OutgoingClosed()
            if request_id in self._tool_calls:
                raise ValueError("Server request ID already pending")
            reply = asyncio.get_running_loop().create_future()
            permit.send(connection, text)
            self._tool_calls[request_id] = _PendingToolCall(thread_id, text, reply, {connection})
        finally:
            permit.release()
        try:
            return await asyncio.wait_for(reply, timeout=timeout)
        finally:
            self._tool_calls.pop(request_id, None)
            if not reply.done():
                reply.cancel()

    def tool_reply(self, connection: Any, request_id: str | int) -> asyncio.Future[Any] | None:
        call = self._tool_calls.get(request_id)
        return call.reply if call and connection in call.recipients else None

    def replay_tool_calls(self, connection: Any, thread_id: str) -> Callable[[], Awaitable[None]] | None:
        # Capture only requests already dispatched at the resume boundary.
        pending = [call for call in self._tool_calls.values() if call.thread_id == thread_id]
        if not pending:
            return None

        async def replay() -> None:
            for call in pending:
                permit = await self.reserve()
                try:
                    if connection not in self._connections:
                        return
                    # Cancellation or a reply may win while the writer is full.
                    if not call.reply.done():
                        permit.send(connection, call.text)
                        call.recipients.add(connection)
                finally:
                    permit.release()

        return replay

    def detach(self, connection: Any, *, request_disconnect: bool = False) -> tuple[asyncio.Task[None], ...]:
        state = self._connections.pop(connection, None)
        if state is None:
            return ()
        tasks = (state.task,) if state.task is not None else ()
        state.closed = True
        for call in self._tool_calls.values():
            call.recipients.discard(connection)
        while not state.queue.empty():
            _finish(state.queue.get_nowait(), OutgoingClosed())
        if state.task is not None and state.task is not asyncio.current_task():
            state.task.cancel()
        if not self._connections:
            if self._router is not None:
                tasks += (self._router,)
                if self._router is not asyncio.current_task():
                    self._router.cancel()
                self._router = None
            while not self._queue.empty():
                envelope = self._queue.get_nowait()
                self._release_capacity()
                _finish(envelope, OutgoingClosed())
        if request_disconnect and not self.closed:
            task = asyncio.create_task(state.on_disconnect())
            self._disconnect_tasks.add(task)
            task.add_done_callback(self._disconnect_tasks.discard)
        return tasks

    async def detach_and_drain(self, connection: Any) -> None:
        current = asyncio.current_task()
        tasks = self.detach(connection)
        if tasks:
            await asyncio.gather(*(task for task in tasks if task is not current), return_exceptions=True)

    async def _route(self) -> None:
        envelope = None
        try:
            while True:
                envelope = await self._queue.get()
                self._release_capacity()
                state = self._connections.get(envelope.connection)
                if state is None:
                    _finish(envelope, OutgoingClosed())
                elif state.disconnectable:
                    try:
                        state.queue.put_nowait(envelope)
                    except asyncio.QueueFull:
                        _finish(envelope, OutgoingClosed())
                        self.detach(envelope.connection, request_disconnect=True)
                else:
                    await state.queue.put(envelope)
                    if state.closed:
                        while not state.queue.empty():
                            _finish(state.queue.get_nowait(), OutgoingClosed())
                envelope = None
                if not self._connections and self._queue.empty():
                    return
        finally:
            if envelope is not None:
                _finish(envelope, OutgoingClosed())
            if self._router is asyncio.current_task():
                self._router = None

    async def _write(self, connection: Any, state: _Connection) -> None:
        envelope = None
        try:
            while True:
                envelope = await state.queue.get()
                await state.transport.write_message(envelope.text)
                _finish(envelope)
                envelope = None
        except asyncio.CancelledError:
            raise
        except Exception:
            self.detach(connection, request_disconnect=True)
        finally:
            if envelope is not None:
                _finish(envelope, OutgoingClosed())

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        for call in self._tool_calls.values():
            call.reply.cancel()
        self._tool_calls.clear()
        while self._waiters:
            future = self._waiters.popleft()
            if not future.done():
                future.set_exception(OutgoingClosed())
        while not self._queue.empty():
            envelope = self._queue.get_nowait()
            self._release_capacity()
            _finish(envelope, OutgoingClosed())
        for connection in tuple(self._connections):
            self.detach(connection)
        if self._router is not None:
            self._router.cancel()

    async def aclose(self) -> None:
        tasks = tuple(self._writer_tasks) + tuple(self._disconnect_tasks) + tuple(self._router_tasks)
        self.close()
        current = asyncio.current_task()
        if tasks:
            await asyncio.gather(*(task for task in tasks if task is not current), return_exceptions=True)
