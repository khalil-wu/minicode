"""Turn-owned ordering and admission shared by direct and composed tool calls."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field


@dataclass
class _ToolLease:
    parallel: bool
    acquired: bool = True
    alive: bool = True
    nested: asyncio.Lock = field(default_factory=asyncio.Lock)

    @property
    def read_only(self) -> bool:
        return self.parallel


class ToolExecutionGate:
    def __init__(self, *, limit: int, initial_completed: int):
        self.limit = limit
        self.initial_completed = initial_completed
        self.inflight: set[str] = set()
        self._condition = asyncio.Condition()
        self._readers = 0
        self._writer = False
        self._waiting_writers = 0
        self._lease = ContextVar("tool_execution_lease", default=None)

    def admit(self, call_id: str, completed: int) -> bool:
        if call_id in self.inflight:
            return True
        if self.limit and completed - self.initial_completed + len(self.inflight) >= self.limit:
            return False
        self.inflight.add(call_id)
        return True

    def complete(self, call_id: str) -> None:
        self.inflight.discard(call_id)

    async def _acquire(self, parallel: bool):
        async with self._condition:
            if parallel:
                await self._condition.wait_for(lambda: not self._writer and not self._waiting_writers)
                self._readers += 1
            else:
                self._waiting_writers += 1
                try:
                    await self._condition.wait_for(lambda: not self._writer and not self._readers)
                    self._writer = True
                finally:
                    self._waiting_writers -= 1
                    self._condition.notify_all()

    async def _release(self, parallel: bool):
        async with self._condition:
            if parallel:
                self._readers -= 1
            else:
                self._writer = False
            self._condition.notify_all()

    @asynccontextmanager
    async def hold(self, *, parallel: bool | None = None, read_only: bool | None = None):
        allow_parallel = bool(parallel) if parallel is not None else bool(read_only)
        await self._acquire(allow_parallel)
        lease = _ToolLease(allow_parallel)
        token = self._lease.set(lease)
        try:
            yield
        finally:
            lease.alive = False
            self._lease.reset(token)
            if lease.acquired:
                await self._release(allow_parallel)

    @asynccontextmanager
    async def suspend(self):
        """Let an extension await a nested canonical call, then resume its body.

        Holding the enclosing writer while awaiting another writer deadlocks.
        Nested commands serialize per enclosing call and acquire their own
        normal gate slot; the enclosing body reacquires before it continues.
        """
        lease = self._lease.get()
        if lease is None:
            yield
            return
        async with lease.nested:
            if not lease.alive:
                raise asyncio.CancelledError
            token = self._lease.set(None)
            try:
                await self._release(lease.parallel)
                lease.acquired = False
                try:
                    yield
                finally:
                    if lease.alive and not asyncio.current_task().cancelling():
                        await self._acquire(lease.parallel)
                        lease.acquired = True
            finally:
                self._lease.reset(token)
