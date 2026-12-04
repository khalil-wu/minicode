"""An isolated V8 context with cancellable execution and no host I/O bindings."""
from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from functools import cache

from backend.async_cleanup import to_thread_cancel_safe


@cache
def _bootstrap() -> str:
    return Path(__file__).with_suffix(".js").read_text(encoding="utf-8")


@cache
def _runtime():
    from py_mini_racer import MiniRacer, init_mini_racer

    init_mini_racer(ignore_duplicate_init=True)
    _bootstrap()
    return MiniRacer


DEFAULT_MAX_EXECUTION_SECONDS = 10.0
DEFAULT_MAX_HEAP_SIZE_BYTES = 128 * 1024 * 1024


class CodeVM:
    def __init__(
        self,
        *,
        max_execution_seconds: float | None = None,
        max_heap_size_bytes: int | None = None,
    ):
        execution_limit = (
            DEFAULT_MAX_EXECUTION_SECONDS
            if max_execution_seconds is None
            else float(max_execution_seconds)
        )
        heap_limit = (
            DEFAULT_MAX_HEAP_SIZE_BYTES
            if max_heap_size_bytes is None
            else int(max_heap_size_bytes)
        )
        if execution_limit <= 0:
            raise ValueError("max_execution_seconds must be positive")
        if heap_limit <= 0:
            raise ValueError("max_heap_size_bytes must be positive")
        self.context = None
        self.control = None
        self.max_execution_seconds = execution_limit
        self.max_heap_size_bytes = heap_limit
        self.execution_seconds = 0.0
        self._closed = False

    async def step(self, operation: str = "", payload=None) -> dict:
        if self._closed:
            raise RuntimeError("Code cell has closed")
        remaining = self.max_execution_seconds - self.execution_seconds
        if remaining <= 0.0:
            raise TimeoutError(
                f"Code cell exceeded cumulative execution time limit ({self.max_execution_seconds:.3f}s)"
            )
        if self.context is None:
            runtime = await to_thread_cancel_safe(_runtime)
            # MiniRacer captures this loop for its native callbacks. Only the
            # library/file loading crosses the worker boundary.
            self.context = runtime()
            self.context.set_hard_memory_limit(self.max_heap_size_bytes)
        started = time.monotonic()
        timed_out = False
        try:
            async with asyncio.timeout(remaining):
                if self.control is None:
                    self.control = (await self.context.eval_cancelable(_bootstrap())).cancelable()
                if operation:
                    await self.control(operation, json.dumps(payload, ensure_ascii=False))
                packet = json.loads(await self.control("drain", ""))
        except TimeoutError:
            timed_out = True
            raise
        finally:
            self.execution_seconds += time.monotonic() - started
            if timed_out:
                self.execution_seconds = max(self.execution_seconds, self.max_execution_seconds)
        # V8 performs microtask checkpoints on its execution thread. A drain
        # request follows that checkpoint; Python never busy-polls JS jobs.
        packet["more_jobs"] = False
        return packet

    def close(self):
        self._closed = True
        self.control = None
        if self.context is not None:
            self.context.close()
            self.context = None
