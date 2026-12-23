"""Control-plane transitions that interrupt or replace a provider stream."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from contextlib import ExitStack, contextmanager, suppress
from contextvars import Context
from dataclasses import dataclass
from typing import Any

from backend.agent.loop_process_events import model_process_text_event
from backend.agent.loop_runtime_helpers import epoch_ms
from backend.agent.message import AgentEvent
from backend.agent.response_utils import append_assistant_history
from backend.agent.stream_sanitizer import ThinkingStreamSanitizer, scrub_thinking_tags
from backend.agent.provider_text_projection import finish_provider_text_item
from backend.agent.tool_events import abandoned_tool_announcement_events, cancelled_pending_tool_events


async def intercept_response_capture(capture: Any, stream: Any, read_context: Context) -> None:
    """Hold upstream capture until its owner cancels the provider request.

    This precedes event dispatch and streaming tool execution. EOF recovery
    and normal completion must never run while capture owns the stream.
    """
    if capture is not None:
        await asyncio.create_task(capture.intercept(stream), context=read_context)


@dataclass(frozen=True, slots=True)
class ProviderSteerResult:
    steered: bool


@dataclass(frozen=True, slots=True)
class ProviderRetryReset:
    usage: Any
    visible_text_sanitizer: ThinkingStreamSanitizer


async def wait_for_provider_retry(
    sleep: Callable[[float, asyncio.Event | None], Awaitable[None]],
    seconds: float, cancel_event: asyncio.Event | None, turn_kernel: Any, stream_state: Any,
) -> bool:
    """Return to input admission if steering supersedes a Responses retry.

    Codex session/turn.rs:2296-2338 keeps the original step preempt token
    across a failed drain. Explicit cancellation still wins a simultaneous wake.
    """
    if not getattr(stream_state, "responses_transport", None) or stream_state.committed_tool_ids:
        await sleep(seconds, cancel_event)
        return False
    with turn_kernel.steer_wake_event() as steer:
        if steer is None:
            await sleep(seconds, cancel_event)
            return False
        if not steer.is_set():
            timer = asyncio.create_task(sleep(seconds, cancel_event))
            wake = asyncio.create_task(steer.wait())
            try:
                done, _ = await asyncio.wait((timer, wake), return_when=asyncio.FIRST_COMPLETED)
                if timer in done:
                    timer.result()
            finally:
                timer.cancel()
                wake.cancel()
                await asyncio.gather(timer, wake, return_exceptions=True)
        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError
        return steer.is_set()


async def apply_provider_chunk_steer(
    *,
    steer_eligible: bool,
    turn_kernel: Any,
    context_builder: Any,
    stream_text: Any,
    stream_state: Any,
    visible_text_sanitizer: Any,
    live_text_streaming: bool,
    state: Any,
    tool_tracker: Any,
    stream_iter: Any,
    provider_attempt: Any,
    close_stream: Any | None = None,
) -> AsyncIterator[AgentEvent | ProviderSteerResult]:
    """Apply a queued steer only at a text projection safe boundary."""

    if not steer_eligible:
        yield ProviderSteerResult(False)
        return
    if callable(getattr(turn_kernel, "defer_mailbox_preemption_enabled", None)) and turn_kernel.defer_mailbox_preemption_enabled():
        if bool(getattr(stream_state, "committed_tool_ids", None)):
            yield ProviderSteerResult(False)
            return
    chunk_steer = turn_kernel.pop_turn_steer()
    if chunk_steer is None:
        yield ProviderSteerResult(False)
        return

    async for projected in finish_provider_text_item(
        stream_state=stream_state, stream_text=stream_text,
        visible_text_sanitizer=visible_text_sanitizer,
        live_text_streaming=live_text_streaming, awaiting_trailing_done=False,
        process_event_factory=model_process_text_event,
    ):
        yield projected

    native = stream_state.responses_transport == "http" and stream_text.project_commentary_as_message
    process_event = stream_text.flush_pending_process_text(
        None,
        source="commentary",
        event_factory=model_process_text_event,
    )
    if process_event is not None:
        yield process_event
    completed = stream_text.cancel_active_agent_message()
    if completed is not None:
        if native:
            completed.data["finish_reason"] = "user_steer"
        yield completed
    # OutputItemDone is the history boundary for Responses. A delta may
    # already have been rendered when polling the HTTP body was stopped.
    if native:
        if stream_text.closed_response_messages:
            append_assistant_history(context_builder, "", provider_items=stream_text.closed_response_messages,
                                     answer_source="retained")
    elif partial_text := scrub_thinking_tags(stream_text.full_text).strip():
        append_assistant_history(
            context_builder,
            partial_text,
            phase=(
                "final_answer" if stream_text.saw_final_answer_phase else "commentary"
            ),
            answer_source="retained",
        )
    await turn_kernel.accept_turn_steer(chunk_steer)
    state.mark_transition(
        "user_steer_provider_chunk",
        message_id=chunk_steer.message_id,
        user_message_id=chunk_steer.user_message_id,
        target_message_id=chunk_steer.target_message_id,
    )
    tool_tracker.cancel_remaining()
    close_stream = close_stream or getattr(stream_iter, "aclose", None)
    if callable(close_stream):
        with suppress(Exception):
            await close_stream()
    await turn_kernel.close_provider_attempt(
        provider_attempt,
        status="interrupted",
        summary="Provider stream redirected by user steer",
        event="provider.request.interrupted",
        ended_at=epoch_ms(),
        data={"reason": "user_steer"},
    )
    stream_text.reset_for_retry()
    yield ProviderSteerResult(True)


@contextmanager
def steer_wait_context(
    turn_kernel: Any,
    stream_state: Any,
    pending_tool_calls: Any,
    awaiting_trailing_tool_done: bool,
    *, first_event: bool,
) -> Iterator[asyncio.Event | None]:
    """Codex session/turn.rs:3260-3398 opens the stream before observing steer.

    HTTP publishes the rate-limit headers before polling the body. A WebSocket
    must keep reading through completion so the next request can continue it.
    Explicit turn cancellation still owns a separate watcher in both cases.
    """
    with ExitStack() as wait_stack:
        if (
            stream_state.responses_transport != "websocket"
            and not (first_event and stream_state.responses_transport == "http")
            and not stream_state.committed_tool_ids
            and not pending_tool_calls
            and not awaiting_trailing_tool_done
            and callable(getattr(turn_kernel, "steer_wake_event", None))
        ):
            yield wait_stack.enter_context(turn_kernel.steer_wake_event())
        else:
            yield None


async def handle_provider_wait_steer(
    *,
    turn_kernel: Any,
    context_builder: Any,
    stream_text: Any,
    stream_state: Any,
    visible_text_sanitizer: Any,
    live_text_streaming: bool,
    state: Any,
    tool_tracker: Any,
    stream_iter: Any,
    provider_attempt: Any,
    close_stream: Any,
    model_hooks: Any,
    usage: Any,
) -> AsyncIterator[AgentEvent | ProviderSteerResult]:
    """Apply a queued steer on provider wait wake and settle hooks if steered."""
    steer_result = None
    async for steer_update in apply_provider_chunk_steer(
        steer_eligible=True,
        turn_kernel=turn_kernel,
        context_builder=context_builder,
        stream_text=stream_text,
        stream_state=stream_state,
        visible_text_sanitizer=visible_text_sanitizer,
        live_text_streaming=live_text_streaming,
        state=state,
        tool_tracker=tool_tracker,
        stream_iter=stream_iter,
        provider_attempt=provider_attempt,
        close_stream=close_stream,
    ):
        if isinstance(steer_update, ProviderSteerResult):
            steer_result = steer_update
        else:
            yield steer_update
    if steer_result is not None and steer_result.steered:
        for hook_event in await model_hooks.settle(
            "cancelled", usage=usage, reported=provider_attempt.usage_reported
        ):
            yield hook_event
        yield ProviderSteerResult(True)
    else:
        yield ProviderSteerResult(False)


async def handle_provider_wait_finish(
    *,
    model_hooks: Any,
    usage: Any,
    provider_attempt: Any,
    tool_stream: Any,
    stream_state: Any,
    stream_text: Any,
    visible_text_sanitizer: Any,
    live_text_streaming: bool,
    awaiting_trailing_tool_done: bool,
) -> AsyncIterator[AgentEvent]:
    """Settle model hooks and flush pending text when provider wait ends abruptly."""
    for hook_event in await model_hooks.settle(
        "failed",
        error="Provider stream ended before its terminal event",
        usage=usage,
        reported=provider_attempt.usage_reported,
        tool_stream=tool_stream,
    ):
        yield hook_event
    async for projected in finish_provider_text_item(
        stream_state=stream_state,
        stream_text=stream_text,
        visible_text_sanitizer=visible_text_sanitizer,
        live_text_streaming=live_text_streaming,
        awaiting_trailing_done=awaiting_trailing_tool_done,
        process_event_factory=model_process_text_event,
    ):
        yield projected


async def reset_for_provider_retry(
    *,
    stream_text: Any,
    stream_state: Any,
    tool_tracker: Any,
    retained_response: bool = False,
) -> AsyncIterator[AgentEvent | ProviderRetryReset]:
    """Discard speculative output before replaying on the same provider."""

    # A retry replaces the uncommitted attempt, including text items already
    # closed by a provider phase change. None of these items owns a tool effect.
    stream_text.cancel_active_agent_message()
    for item_id in (() if retained_response else stream_text.emitted_agent_messages):
        yield AgentEvent.agent_message_completed(
            "", item_id=item_id, source="cancelled", status="cancelled",
        )
    if stream_text.process_text_last_emitted:
        retracted = model_process_text_event(
            stream_text.process_text_last_emitted, [],
            iteration_id=stream_text.iteration_id,
            source=stream_text.process_text_source, status="retracted",
        )
        if retracted is not None:
            yield retracted
    # reset_provider_payload() forgets the announced tool blocks, so settle
    # them first or the discarded attempt's pending cards never close.
    for abandoned in abandoned_tool_announcement_events(
        stream_state,
        iteration_id=str(getattr(stream_text, "iteration_id", "") or ""),
    ):
        yield abandoned
    for cancelled in cancelled_pending_tool_events(
        stream_state, tool_tracker,
        iteration_id=str(getattr(stream_text, "iteration_id", "") or ""),
        reason="provider_retry",
    ):
        yield cancelled
    tool_tracker.cancel_remaining()
    stream_text.reset_for_provider_retry()
    stream_state.reset_provider_payload()
    yield ProviderRetryReset(
        usage=stream_state.usage,
        visible_text_sanitizer=ThinkingStreamSanitizer(),
    )
