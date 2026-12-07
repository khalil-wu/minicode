"""Session-owned code cells, receipts and volatile JSON values."""
from __future__ import annotations

import json
import asyncio
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from backend.agent.elicitation import ElicitationService

if TYPE_CHECKING:
    from backend.agent.code_execution import CodeCell, CodeExecutionRuntime


@dataclass
class CodeCellReceipt:
    id: str
    status: str
    error: str
    output: list[dict]
    discarded_calls: int
    output_segments: list[list[dict]] = field(default_factory=list)
    tool_name: str = "tool_exec"
    native_host_duration_ns: int | None = None


class CodeExecutionStore:
    def __init__(self):
        self.values: dict[str, Any] = {}
        self.receipts: dict[str, CodeCellReceipt] = {}
        self._sizes: dict[str, int] = {}
        self._bytes = 0
        self.cells: dict[str, CodeCell] = {}
        self.runtimes: set[CodeExecutionRuntime] = set()
        self.retirements: dict[CodeExecutionRuntime, asyncio.Task] = {}
        self._host_session = None
        self._native_host_session = None
        self.elicitations = ElicitationService()

    def _session(self):
        from backend.agent.code_host import CodeHostSession

        if self._host_session is None:
            self._host_session = CodeHostSession()
        return self._host_session

    async def prewarm(self) -> None:
        """Prepare the owned host session without creating or executing a cell."""
        await self._session().binding()

    def create_vm(self):
        return self._session().cell()

    def create_native_cell(self, *, invoke, notify, started=None):
        from backend.agent.native_code_host import NativeCodeHostSession

        if self._native_host_session is None:
            self._native_host_session = NativeCodeHostSession()
        return self._native_host_session.cell(invoke=invoke, notify=notify, started=started)

    def pending_tasks(self, llm: Any = None) -> set[asyncio.Task]:
        tasks = {cell.task for cell in self.cells.values()
                 if cell.task is not None and not cell.task.done() and (llm is None or cell.parent.llm is llm)}
        tasks.update(task for runtime, task in self.retirements.items()
                     if not task.done() and (llm is None or runtime.tool_context.llm is llm))
        for runtime in self.runtimes:
            if llm is None or runtime.tool_context.llm is llm or any(cell.parent.llm is llm for cell in runtime.cells.values()):
                tasks.update(runtime.pending_tasks())
        return tasks

    def live_tool_calls(self) -> dict[str, CodeCell]:
        """Project actual nested call ownership from its original turn."""
        live = {}
        for runtime in tuple(self.runtimes):
            for cell in tuple(runtime.cells.values()):
                for call_id in tuple(cell.pending_tools):
                    task = runtime.tool_context.cleanup_tasks_by_call.get(call_id)
                    if (cell.task is not None and not cell.task.done()) or (task is not None and not task.done()):
                        live[call_id] = cell
            for record in tuple(runtime.state.tool_calls):
                source = record.call_source
                if source.get("kind") != "code_mode":
                    continue
                cell = runtime.cells.get(source.get("cell_id"))
                task = runtime.tool_context.cleanup_tasks_by_call.get(record.tool_call_id)
                if cell is not None and task is not None and not task.done():
                    live[record.tool_call_id] = cell
        return live

    def retire(self, runtime: CodeExecutionRuntime, release: Callable[[], Awaitable[None]]) -> None:
        if runtime in self.retirements:
            return

        async def finish() -> None:
            results = []
            try:
                while pending := runtime.pending_tasks():
                    results.extend(await asyncio.gather(*(asyncio.shield(task) for task in pending), return_exceptions=True))
            finally:
                await release()
            while pending := runtime.pending_tasks():
                results.extend(await asyncio.gather(*(asyncio.shield(task) for task in pending), return_exceptions=True))
            errors = [result for result in results if isinstance(result, Exception)]
            if errors:
                raise ExceptionGroup("Background code cells did not settle", errors)

        task = asyncio.create_task(finish(), name="code-turn-environments")
        self.retirements[runtime] = task

        def settled(done: asyncio.Task) -> None:
            # Failed retirement stays owned and is surfaced by session close.
            if not done.cancelled() and done.exception() is None:
                self.retirements.pop(runtime, None)
                self.runtimes.discard(runtime)

        task.add_done_callback(settled)

    async def interrupt_active_cells(self) -> bool:
        """Cancel all active code cells owned by this conversation and settle finished retirements."""
        interrupted = False
        runtimes = tuple(self.runtimes)
        if runtimes:
            closed_results = await asyncio.gather(*(runtime.aclose() for runtime in runtimes))
            interrupted = any(closed_results)

        remaining_cells = [
            cell for cell in tuple(self.cells.values())
            if cell.task is not None and not cell.task.done()
        ]
        for cell in remaining_cells:
            interrupted = True
            cell.terminated = True
            cell.cancel.set()
            if not cell.task.cancelling():
                cell.task.cancel()
        if remaining_cells:
            await asyncio.gather(*(cell.task for cell in remaining_cells), return_exceptions=True)

        for runtime, task in list(self.retirements.items()):
            if runtime.pending_tasks():
                continue
            await asyncio.gather(asyncio.shield(task), return_exceptions=True)
            if task.done() and not task.cancelled() and task.exception() is None:
                self.retirements.pop(runtime, None)
                self.runtimes.discard(runtime)
        return interrupted

    async def aclose(self, *, release_host: bool = True) -> None:
        await asyncio.gather(*(runtime.aclose() for runtime in tuple(self.runtimes)))
        # A cell's bounded cancellation drain can finish before a concrete
        # tool's finally block. Closing the session must join those borrowers
        # without cancelling them a second time or releasing their host early.
        cleanup_errors: list[Exception] = []
        while pending := {task for runtime in self.runtimes for task in runtime.pending_tasks()}:
            results = await asyncio.gather(*(asyncio.shield(task) for task in pending), return_exceptions=True)
            cleanup_errors.extend(result for result in results if isinstance(result, Exception))
        if cleanup_errors:
            raise ExceptionGroup("Code tool cleanup failed", cleanup_errors)
        await asyncio.gather(*tuple(self.retirements.values()))
        self.runtimes.clear()
        if release_host:
            self.elicitations.reset_external()
        if release_host and self._host_session is not None:
            await self._host_session.aclose()
            self._host_session = None
        if release_host and self._native_host_session is not None:
            await self._native_host_session.aclose()
            self._native_host_session = None

    def put(self, key: str, value: Any) -> None:
        self.commit_writes({key: value})

    def commit_writes(self, writes: Mapping[str, Any]) -> None:
        """Atomically validate and publish a completed cell's store write set."""
        if not writes:
            return
        new_sizes: dict[str, int] = {}
        total = self._bytes
        for key, value in writes.items():
            size = len(json.dumps({key: value}, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
            previous = new_sizes.get(key, self._sizes.get(key, 0))
            total = total - previous + size
            new_sizes[key] = size
        if total > 8 * 1024 * 1024:
            raise ValueError("Code-mode store exceeded 8 MiB; store artifact references instead of complete datasets.")
        for key, value in writes.items():
            self.values[key] = value
            self._sizes[key] = new_sizes[key]
        self._bytes = total
