"""One query event stream for model output and acknowledged nested tool facts."""
from __future__ import annotations

import asyncio
from collections import deque
from collections.abc import AsyncIterator
from contextlib import aclosing
from dataclasses import asdict, dataclass

from backend.agent.message import AgentEvent
from backend.agent.query_journal import QueryJournalRecorder
from backend.agent.run_context import RunContext
from backend.agent.run_events import mark_model_only_tool_event
from backend.async_cleanup import to_thread_cancel_safe

_CALLBACK_DRAIN_TIMEOUT_SECONDS = 2.5


async def publish_tool_event(run_context, event, source):
    event.data["call_source"] = asdict(source)
    item = event.data.get("item", {})
    async_user_message = event.type in {"item.started", "item.completed"} and item.get("type") == "agent_message" and item.get("delivery") == "async"
    if event.type in {"done", "error", "agent.run.started", "agent.run.completed", "agent.terminal.intent",
                      "item.started", "item.completed", "agent_message.delta", "text_chunk", "thinking", "thinking_delta",
                      "context_usage", "context_compacted"} and not async_user_message:
        if run_context.execution_journal is not None:
            await to_thread_cancel_safe(run_context.execution_journal.append_lifecycle,
                "nested_tool_event", {"event_type": event.type, **event.data})
        return
    await run_context.publish_nested_event(event)


@dataclass
class _QueuedEvent:
    event: AgentEvent
    acknowledged: asyncio.Future[None]
    delivered: bool = False


@dataclass
class CallbackCompleted:
    result: AgentEvent | None


class NestedToolEvents:
    def __init__(self, journal: QueryJournalRecorder, *, run_context: RunContext, llm=None, background_emit=None):
        self.journal = journal
        self.run_context = run_context
        self.llm = llm
        self.background_emit = background_emit
        self._main_items: deque[_QueuedEvent | BaseException | None] = deque()
        self._nested_items: deque[_QueuedEvent] = deque()
        self._stream_wakeup = asyncio.Event()
        self._nested_wakeup = asyncio.Event()
        self._closed = False
        self._streaming = False

    def _retained_code_cell(self, event: AgentEvent) -> bool:
        source = event.data.get("call_source") or {}
        store = self.run_context.code_store
        call_id = str(event.data.get("tool_call_id") or event.data.get("id") or event.data.get("step_id") or "")
        cell = store.live_tool_calls().get(call_id) if store is not None else None
        return (source.get("kind") == "code_mode" and cell is not None
                and cell.parent.run_context is self.run_context and source.get("cell_id") == cell.id
                and source.get("parent_call_id") == cell.parent.tool_call_id)

    async def _publish_background(self, event: AgentEvent) -> None:
        if not self._retained_code_cell(event):
            raise asyncio.CancelledError
        if self.background_emit is not None:
            await self.background_emit(event.type, event.data)

    def _enqueue_main(self, item: _QueuedEvent | BaseException | None) -> None:
        self._main_items.append(item)
        self._stream_wakeup.set()

    def _enqueue_nested(self, item: _QueuedEvent) -> None:
        self._nested_items.append(item)
        self._nested_wakeup.set()
        self._stream_wakeup.set()

    async def _publish_main(self, event: AgentEvent) -> None:
        mark_model_only_tool_event(event, self.run_context.active_tool_registry)
        await self.journal.record_event_async(event)
        if self._closed:
            await self._publish_background(event)
            return
        pending = _QueuedEvent(event, asyncio.get_running_loop().create_future())
        self._enqueue_main(pending)
        await pending.acknowledged
        if self._closed and not pending.delivered:
            await self._publish_background(event)

    async def publish(self, event: AgentEvent) -> None:
        # Recording stays available during cleanup, after the consumer closes.
        # A tool must not overtake its durable claim even if its UI is slow.
        mark_model_only_tool_event(event, self.run_context.active_tool_registry)
        await self.journal.record_event_async(event)
        if self._closed:
            await self._publish_background(event)
            return
        pending = _QueuedEvent(event, asyncio.get_running_loop().create_future())
        self._enqueue_nested(pending)
        await pending.acknowledged
        if self._closed and not pending.delivered:
            await self._publish_background(event)

    async def run_callback(self, callback):
        """Serve nested calls while the triggering observer is still awaiting.

        This keeps approvals and execution claims observable before the
        callback finishes, with the same acknowledgement contract as model
        tools. It also prevents an observer from waiting on its own consumer.
        Reads strictly from the isolated nested-event queue so main runner
        events and the stream EOF sentinel can never be stolen or misclassified.
        """
        task = asyncio.ensure_future(callback)
        try:
            while not task.done():
                if self._nested_items:
                    queued = self._nested_items.popleft()
                    if not self._nested_items:
                        self._nested_wakeup.clear()
                    try:
                        queued.delivered = True
                        yield queued.event
                    except BaseException:
                        task.cancel()
                        raise
                    finally:
                        if not queued.acknowledged.done():
                            queued.acknowledged.set_result(None)
                    continue
                if self._closed:
                    raise asyncio.CancelledError
                self._nested_wakeup.clear()
                if self._nested_items:
                    continue
                waiter = asyncio.create_task(self._nested_wakeup.wait())
                try:
                    await asyncio.wait({task, waiter}, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    waiter.cancel()
                    await asyncio.gather(waiter, return_exceptions=True)
            yield CallbackCompleted(task.result())
        finally:
            if not task.done():
                if not self._streaming:
                    self.close()
                await self.run_context.drain_lifecycle_task(
                    task, timeout=_CALLBACK_DRAIN_TIMEOUT_SECONDS,
                    label="query lifecycle callback", llm=self.llm,
                )

    def _drain_queue_on_close(self, items: deque) -> None:
        while items:
            queued = items.popleft()
            if isinstance(queued, _QueuedEvent) and not queued.acknowledged.done():
                if self._retained_code_cell(queued.event):
                    queued.acknowledged.set_result(None)
                else:
                    queued.acknowledged.cancel()

    def close(self) -> None:
        self._closed = True
        self._drain_queue_on_close(self._nested_items)
        self._drain_queue_on_close(self._main_items)
        self._nested_wakeup.set()
        self._stream_wakeup.set()

    async def stream(self, runner: AsyncIterator[AgentEvent]) -> AsyncIterator[AgentEvent]:
        async def produce():
            try:
                # The generator is entered, resumed and closed in one task so
                # provider/extension ContextVars never cross task ownership.
                async with aclosing(runner):
                    async for event in runner:
                        await self._publish_main(event)
            except BaseException as error:
                self._enqueue_main(error)
            finally:
                self._enqueue_main(None)

        self._streaming = True
        producer = asyncio.create_task(produce(), name="query-tool-events")
        try:
            while True:
                if self._nested_items:
                    queued = self._nested_items.popleft()
                    if not self._nested_items:
                        self._nested_wakeup.clear()
                    try:
                        queued.delivered = True
                        yield queued.event
                    finally:
                        if not queued.acknowledged.done():
                            queued.acknowledged.set_result(None)
                    continue
                if self._main_items:
                    queued = self._main_items.popleft()
                    if queued is None:
                        while self._nested_items:
                            nested = self._nested_items.popleft()
                            try:
                                nested.delivered = True
                                yield nested.event
                            finally:
                                if not nested.acknowledged.done():
                                    nested.acknowledged.set_result(None)
                        break
                    if isinstance(queued, BaseException):
                        raise queued
                    try:
                        queued.delivered = True
                        yield queued.event
                    finally:
                        if not queued.acknowledged.done():
                            queued.acknowledged.set_result(None)
                    continue
                self._stream_wakeup.clear()
                if self._nested_items or self._main_items:
                    continue
                await self._stream_wakeup.wait()
        finally:
            self._streaming = False
            self.close()
            await self.run_context.drain_lifecycle_task(
                producer, timeout=_CALLBACK_DRAIN_TIMEOUT_SECONDS,
                label="query tool event producer", llm=self.llm,
            )
