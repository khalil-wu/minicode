"""Schedule committed provider items through the existing tool executor."""

from __future__ import annotations

import asyncio
from contextlib import aclosing
from copy import deepcopy
from dataclasses import asdict
import time
from typing import Any

from backend.agent.loop_runtime_helpers import epoch_ms, is_max_output_finish_reason
from backend.agent.message import AgentEvent
from backend.agent.provider_stream_settlement import ProviderStreamResult
from backend.agent.runtime_spans import runtime_span_from_tool_context
from backend.agent.stream_sanitizer import scrub_thinking_tags
from backend.agent.tool_batch_execution import _parallel_tool_concurrency, batch_tool_calls
from backend.agent.tool_batch_runner import ToolBatchRunner
from backend.agent.tool_execution import tool_dispatch_scope
from backend.agent.tool_stream_tracker import StreamingToolStatus
from backend.agent.tool_transition import prepare_tool_transition
from backend.async_cleanup import to_thread_cancel_safe
from backend.llm.base import StreamEvent, StreamEventType
from backend.tools.base import ToolResult


class StreamingToolExecution:
    """One iteration's read/write admission gate and event forwarding scope."""

    def __init__(self, owner: Any, iteration_id: str) -> None:
        self.owner = owner
        self.iteration_id = iteration_id
        self.calls: dict[tuple[str, bool], Any] = {}
        self.history_message = None
        self.tasks: list[asyncio.Task] = []
        self._reads: dict[str, asyncio.Task] = {}
        self._write: asyncio.Task | None = None
        self._slots = asyncio.Semaphore(_parallel_tool_concurrency(1_000_000))
        self._events: asyncio.Queue = asyncio.Queue(maxsize=64)
        self._closing = False
        self._projecting = False
        self._journal_message = None
        self._tracker: Any | None = None
        self._dispatch_gate: asyncio.Event | None = None
        self._deferred_aborted = False
        self._pending_token_count = False
        maximum = owner.settings.max_tool_calls
        self._remaining = max(0, maximum - (len(owner.agent_state.tool_calls) - owner.turn_start_tool_call_count)) if maximum > 0 else None

    @property
    def started(self) -> bool:
        return bool(self.calls)

    def _committed_provider_items(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Persist only host tool calls that crossed this execution boundary."""
        retained = []
        for item in items:
            kind = item.get("type")
            if kind in {"function_call", "custom_tool_call"} or (
                kind == "tool_search_call" and item.get("execution", "client") == "client"
            ):
                call_id = str(item.get("call_id") or item.get("id") or "")
                if (call_id, kind == "tool_search_call") not in self.calls:
                    continue
            elif kind == "anthropic_message":
                item = {**item, "content": [
                    block for block in item["content"]
                    if block.get("type") != "tool_use" or (block.get("id"), False) in self.calls
                ]}
            retained.append(item)
        return retained

    async def submit(self, calls: list[Any], stream_state: Any, stream_text: Any, tracker: Any,
                     *, defer_dispatch: bool = False) -> None:
        for call in calls:
            key = (call.id, call.native_type == "tool_search_call")
            previous = self.calls.get(key)
            if previous is not None:
                if previous.name != call.name or previous.arguments != call.arguments:
                    raise ValueError(f"Provider changed committed tool call {call.id}")
                continue
            owner = self.owner
            prepared = prepare_tool_transition(state=owner.agent_state, tool_calls=[call], tool_registry=owner.tool_registry, tool_context=owner.tool_context).tool_calls[0]
            self.calls[key] = deepcopy(call)
            stream_state.committed_tool_ids.add(call.id)
            self._tracker = tracker
            self.history_message = owner.context_builder.append_assistant_tool_calls(
                [prepared], content=scrub_thinking_tags(stream_text.full_text), phase=stream_state.response_phase or "commentary",
                provider_items=self._committed_provider_items(stream_state.response_items), message=self.history_message,
            )
            if defer_dispatch and self._dispatch_gate is None:
                self._dispatch_gate = asyncio.Event()
            await self._record_provider_item()
            owner.chain.record_tool_call()
            concurrent = batch_tool_calls([prepared], owner.tool_registry)[0][0]
            dependencies = ([self._write] if self._write is not None else [])
            if not concurrent:
                dependencies.extend(self._reads.values())
            elif prepared.id in self._reads:
                # Cancellation and cleanup receipts are owned by the wire ID.
                # Never let two variants overwrite each other's live receipt.
                dependencies.append(self._reads[prepared.id])
            allowed = self._remaining is None or len(self.calls) <= self._remaining
            task = asyncio.create_task(self._run(prepared, dependencies, tracker, allowed, epoch_ms(), time.monotonic()), name=f"tool:{prepared.id}")
            self.tasks.append(task)
            if concurrent:
                self._reads[prepared.id] = task
            else:
                self._write = task
                self._reads.clear()

    async def submit_event(self, event: StreamEvent, stream_state: Any, stream_text: Any, tracker: Any,
                           *, defer_dispatch: bool = False) -> None:
        """Admit committed items after the provider event and model hooks settle."""
        if event.type == StreamEventType.TOOL_CALL and event.tool_calls_committed:
            await self.submit(event.tool_calls, stream_state, stream_text, tracker,
                              defer_dispatch=defer_dispatch)
        elif (
            event.type == StreamEventType.DONE
            and not is_max_output_finish_reason(event.finish_reason)
            and event.finish_reason not in {"pause_turn", "compaction"}
        ):
            if not self.started:
                # A terminal-only Responses batch can reuse a function ID for
                # native search. Dispatch via the same per-ID queue as streamed
                # items so the ordinary batch deduper cannot rename the wire ID.
                calls = stream_state.tool_calls
                search_ids = {call.id for call in calls if call.native_type == "tool_search_call"}
                if not any(call.id in search_ids and call.native_type != "tool_search_call" for call in calls):
                    return
            await self.submit(stream_state.tool_calls, stream_state, stream_text, tracker)

    def release_deferred(self) -> None:
        if self._dispatch_gate is not None:
            self._dispatch_gate.set()

    async def abort_deferred(self) -> None:
        if self._dispatch_gate is None or self._dispatch_gate.is_set() or self._deferred_aborted:
            return
        self._deferred_aborted = True
        if self.history_message is None:
            return
        journal = self.owner.tool_context.run_context.execution_journal
        for call in self.history_message.tool_calls:
            if self._tracker is not None:
                record = self._tracker.tracked_tools.get(call.id)
                if record is not None:
                    record.status = StreamingToolStatus.CANCELLED
            self.owner.context_builder.append_tool_result(
                call.id, call.name,
                ToolResult(content="aborted before dispatch", is_error=True, status="cancelled"),
            )
            if journal is not None:
                message = next(item for item in reversed(self.owner.context_builder._history)
                               if item.role == "tool" and item.tool_call_id == call.id)
                await to_thread_cancel_safe(journal.append_tool_use, {
                    "id": call.id, "name": call.name, "args": call.arguments,
                    "native_type": call.native_type, "native_namespace": call.native_namespace,
                    "native_name": call.native_name, "encrypted_function_args": call.encrypted_function_args,
                    "status": "cancelled", "arguments_complete": True,
                })
                await to_thread_cancel_safe(journal.append_tool_result, {
                    "id": call.id, "name": call.name, "status": "cancelled", "is_error": True,
                    "content": "aborted before dispatch", "model_content": message.content,
                }, tool_name=call.name)
            cancelled_event = AgentEvent.tool_result(
                id=call.id,
                summary="aborted before dispatch",
                is_error=True,
                status="cancelled",
                tool_name=call.name,
                display_summary="Not executed: aborted before dispatch",
                error_kind="deferred_tool_aborted",
                user_summary="该工具调用在派发前被中止。",
                developer_detail="The deferred tool call was aborted before dispatch.",
                recoverable=True,
                group_id=self.iteration_id,
                step_id=call.id,
                iteration_id=self.iteration_id,
                phase="tool",
            )
            if self._projecting:
                await self._publish(cancelled_event)
            elif not self._closing:
                acknowledged = asyncio.Event()
                acknowledged.set()
                self._events.put_nowait((cancelled_event, acknowledged))

    async def _publish(self, event: Any) -> None:
        if not self._closing:
            acknowledged = asyncio.Event()
            await self._events.put((event, acknowledged))
            # QueryJournalRecorder processes the event before the consumer
            # resumes us. Tool execution must not overtake durable tool_use.
            await acknowledged.wait()

    async def _record_provider_item(self) -> None:
        journal = self.owner.tool_context.run_context.execution_journal
        if journal is not None and self.history_message is not None:
            message = asdict(self.history_message)
            if message != self._journal_message:
                await to_thread_cancel_safe(journal.append_lifecycle, "provider_item_committed", {
                    "iteration_id": self.iteration_id, "message": message,
                })
                self._journal_message = message

    async def _run(self, call: Any, dependencies: list[asyncio.Task], tracker: Any, allowed: bool, ready_at: int, ready_monotonic: float | None = None) -> None:
        owner = self.owner
        if self._dispatch_gate is not None:
            await self._dispatch_gate.wait()
            ready_monotonic = time.monotonic()
        if ready_monotonic is None:
            ready_monotonic = time.monotonic()
        with tool_dispatch_scope(call, owner.tool_registry, owner.tool_context, started_at=ready_monotonic):
            await self._dispatch(call, dependencies, tracker, allowed, ready_at, ready_monotonic)

    async def _dispatch(self, call: Any, dependencies: list[asyncio.Task], tracker: Any, allowed: bool,
                        ready_at: int, ready_monotonic: float) -> None:
        owner = self.owner
        span_id = f"tool-dispatch:{self.iteration_id}:{call.id}"
        await self._publish(runtime_span_from_tool_context(
            "tool.queued", span_id=span_id, tool_ctx=owner.tool_context,
            iteration_id=self.iteration_id, tool_call_id=call.id, tool_name=call.name,
            started_at=ready_at, ui_visible=False,
        ))
        if dependencies:
            # Waiting for a predecessor does not own its cancellation. The
            # iteration scope cancels each running tool exactly once.
            await asyncio.gather(*(asyncio.shield(task) for task in dependencies))
        async with self._slots:
            if owner.tool_context.cancel_event is not None and owner.tool_context.cancel_event.is_set():
                raise asyncio.CancelledError
            owner.turn_kernel.refresh_live_permission_context()
            tracker.mark_yielded(call.id)
            started_at = epoch_ms()
            if started_at < ready_at:
                monotonic_wait = max(0, int((time.monotonic() - ready_monotonic) * 1000))
                ended_at = ready_at + monotonic_wait
            else:
                ended_at = started_at
            queue_wait_ms = max(0, ended_at - ready_at)
            await self._publish(runtime_span_from_tool_context(
                "tool.queued", span_id=span_id, tool_ctx=owner.tool_context,
                iteration_id=self.iteration_id, tool_call_id=call.id, tool_name=call.name,
                started_at=ready_at, ended_at=ended_at, duration_ms=queue_wait_ms,
                status="completed", ui_visible=False, data={"queue_wait_ms": queue_wait_ms},
            ))
            runner = ToolBatchRunner(
                ctx=owner.context_builder, state=owner.agent_state, tool_registry=owner.tool_registry,
                permission_checker=owner.permission_checker, approval_handler=owner.approval_handler,
                skill_manager=owner.skill_manager, permission_context=owner.tool_context.permission,
                tool_ctx=owner.tool_context,
            )
            async with aclosing(runner.run([call], prepared_tool_calls=[call], execution_limit=1 if allowed else 0)) as events:
                async for event in events:
                    await self._publish(event)

    async def _pump_provider(self, provider_events: Any):
        # Keep one task/context for the entire async generator. Provider
        # adapters bind ContextVars across yields and must close in that context.
        result = None
        async with aclosing(provider_events) as events:
            async for event in events:
                if isinstance(event, ProviderStreamResult):
                    result = event
                elif isinstance(event, AgentEvent) and event.type == "token_count" and self.started:
                    # session/turn.rs persists usage after pending tools drain,
                    # including tools that pause for user input or cancellation.
                    self._pending_token_count = True
                else:
                    await self._publish(event)
        return result

    async def project(self, provider_events: Any):
        """Forward tool progress while the provider is still producing its tail."""
        self._projecting = True
        provider = asyncio.create_task(self._pump_provider(provider_events))
        next_event = asyncio.create_task(self._events.get())
        result = None
        failure = None
        stopping = False
        try:
            while True:
                active = [task for task in self.tasks if not task.done()]
                if not stopping:
                    for task in [provider, *self.tasks]:
                        if task.done():
                            if task.cancelled():
                                failure = asyncio.CancelledError()
                                break
                            if task.exception() is not None:
                                failure = task.exception()
                                break
                    if provider.done() and failure is None:
                        result = provider.result()
                    if failure is not None or (result is not None and result.action == "terminate"):
                        stopping = True
                        for task in [provider, *active]:
                            if not task.done():
                                task.cancel()
                if provider.done() and not active:
                    if next_event.done():
                        event, acknowledged = next_event.result()
                        try:
                            yield event
                        finally:
                            acknowledged.set()
                    else:
                        next_event.cancel()
                        await asyncio.gather(next_event, return_exceptions=True)
                    while not self._events.empty():
                        event, acknowledged = self._events.get_nowait()
                        try:
                            yield event
                        finally:
                            acknowledged.set()
                    break
                waiters = {next_event, *active}
                if not provider.done():
                    waiters.add(provider)
                try:
                    done, _ = await asyncio.wait(waiters, return_when=asyncio.FIRST_COMPLETED)
                except asyncio.CancelledError as exc:
                    failure = exc
                    continue
                if next_event in done:
                    event, acknowledged = next_event.result()
                    try:
                        yield event
                    finally:
                        acknowledged.set()
                    next_event = asyncio.create_task(self._events.get())
            if self._pending_token_count:
                yield self.owner.context_builder.token_count_event()
                self._pending_token_count = False
            if failure is not None:
                raise failure
            if result is not None:
                if self.history_message is not None:
                    # OutputItemDone owns the replayable items. A later
                    # uncommitted delta must not become tool narration.
                    interrupted = result.interrupted_desktop_response
                    items = (result.recovery_error.provider_items if interrupted
                             else result.stream_state.response_items)
                    self.owner.context_builder.append_assistant_tool_calls(
                        [], content="" if interrupted else scrub_thinking_tags(result.stream_text.full_text),
                        phase=result.response_phase or "commentary",
                        provider_items=self._committed_provider_items(items), message=self.history_message,
                    )
                    await self._record_provider_item()
                if (not result.interrupted_desktop_response and result.stream_text.agent_message_started
                        and result.stream_text.active_agent_message_source == "commentary"):
                    completed = result.stream_text.complete_active_agent_message(
                        result.stream_text.active_agent_message_text, source="commentary",
                        status="partial" if result.action == "terminate" else "completed",
                    )
                    if completed is not None:
                        yield completed
                yield result
        finally:
            self._closing = True
            self._projecting = False
            while not self._events.empty():
                _ev, ack = self._events.get_nowait()
                ack.set()
            tasks = [*self.tasks, next_event, provider]
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            if self.history_message is not None:
                self.owner.context_builder.settle_streamed_tool_message(self.history_message)
