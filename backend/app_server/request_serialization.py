"""Service-owned FIFO serialization for canonical remote-control resources."""
from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass, field
from typing import Any
from weakref import WeakSet


REMOTE_SERIALIZATION_SCOPES = {
    "remoteControl/enable": ("remote-control", False),
    "remoteControl/disable": ("remote-control", False),
    "remoteControl/status/read": ("remote-control", True),
    "remoteControl/pairing/start": ("remote-control-pairing", False),
    "remoteControl/pairing/status": ("remote-control-pairing", True),
    "remoteControl/client/list": ("remote-control-clients", True),
    "remoteControl/client/revoke": ("remote-control-clients", False),
}


class RequestSerializationClosed(Exception):
    """A queued request lost admission before its handler started."""


@dataclass
class _Waiter:
    connection: Any
    shared_read: bool
    future: asyncio.Future["RequestSerializationLease"]


@dataclass
class _Queue:
    waiting: deque[_Waiter] = field(default_factory=deque)
    readers: int = 0
    writer: bool = False


class RequestSerializationLease:
    def __init__(self, owner: "RequestSerializationQueues", key: str, shared_read: bool):
        self._owner = owner
        self._key = key
        self._shared_read = shared_read
        self._released = False

    def release(self) -> None:
        if not self._released:
            self._released = True
            self._owner._release(self._key, self._shared_read)


class RequestSerializationQueues:
    """Consecutive reads share a resource; a waiting writer prevents overtaking."""

    def __init__(self) -> None:
        self._queues: dict[str, _Queue] = {}
        self._closed_connections: WeakSet[Any] = WeakSet()
        self._closed = False

    async def acquire(self, connection: Any, key: str, shared_read: bool) -> RequestSerializationLease:
        if self._closed or connection in self._closed_connections:
            raise RequestSerializationClosed()
        future = asyncio.get_running_loop().create_future()
        waiter = _Waiter(connection, shared_read, future)
        queue = self._queues.setdefault(key, _Queue())
        queue.waiting.append(waiter)
        self._pump(key)
        try:
            return await future
        except asyncio.CancelledError:
            if future.done() and not future.cancelled() and future.exception() is None:
                future.result().release()
            else:
                try:
                    queue.waiting.remove(waiter)
                except ValueError:
                    pass
                self._pump(key)
            raise

    def _pump(self, key: str) -> None:
        queue = self._queues.get(key)
        if queue is None or queue.writer:
            return
        while queue.waiting:
            waiter = queue.waiting[0]
            if waiter.future.done():
                queue.waiting.popleft()
                continue
            if queue.readers and not waiter.shared_read:
                return
            queue.waiting.popleft()
            if waiter.shared_read:
                queue.readers += 1
            else:
                queue.writer = True
            waiter.future.set_result(RequestSerializationLease(self, key, waiter.shared_read))
            if not waiter.shared_read:
                return
        if not queue.readers and not queue.writer:
            self._queues.pop(key, None)

    def _release(self, key: str, shared_read: bool) -> None:
        queue = self._queues.get(key)
        if queue is None:
            return
        if shared_read:
            queue.readers -= 1
        else:
            queue.writer = False
        self._pump(key)

    def discard_connection(self, connection: Any) -> None:
        self._closed_connections.add(connection)
        for key, queue in tuple(self._queues.items()):
            retained = deque()
            for waiter in queue.waiting:
                if waiter.connection is connection:
                    if not waiter.future.done():
                        waiter.future.set_exception(RequestSerializationClosed())
                else:
                    retained.append(waiter)
            queue.waiting = retained
            self._pump(key)

    def close(self) -> None:
        self._closed = True
        for key, queue in tuple(self._queues.items()):
            for waiter in queue.waiting:
                if not waiter.future.done():
                    waiter.future.set_exception(RequestSerializationClosed())
            queue.waiting.clear()
            self._pump(key)
