"""Bounded acquisition of the next provider stream event."""

from __future__ import annotations

import asyncio
from contextvars import Context
from dataclasses import dataclass
from typing import Any, Literal

from backend.agent.first_byte_waiter import ProviderSteerWake, wait_for_provider_event
from backend.agent.loop_preflight import PhaseDeadlineExceeded
from backend.agent.provider_stream_control import steer_wait_context
from backend.llm.base import StreamEventType


@dataclass(frozen=True, slots=True)
class ProviderWaitResult:
    action: Literal["event", "finish", "steer"]
    event: Any | None = None


async def wait_for_next_provider_event(
    *,
    stream_iter: Any,
    first_event: bool,
    settings: Any,
    budget_runtime: Any,
    tool_context: Any,
    stream_state: Any,
    pending_tool_calls: list[Any],
    awaiting_trailing_tool_done: bool,
    llm: Any,
    turn_kernel: Any,
    read_context: Context | None = None,
) -> ProviderWaitResult:
    """Finish with one bounded provider-stream acquisition result."""

    provider_wait_capped_by_phase_deadline = False
    stream_state.responses_transport = getattr(llm, "responses_stream_transport", None)

    configured_stream_timeout = getattr(settings, "stream_timeout_seconds", 0.0)
    timeout = (
        None
        if configured_stream_timeout in (None, 0, 0.0)
        else max(0.0, float(configured_stream_timeout))
    )
    try:
        if first_event:
            configured_first_byte_timeout = getattr(settings, "first_byte_timeout_seconds", 0.0)
            first_byte_timeout = (
                None
                if configured_first_byte_timeout in (None, 0, 0.0)
                else max(0.0, float(configured_first_byte_timeout))
            )
            if first_byte_timeout is not None:
                timeout = (
                    first_byte_timeout
                    if timeout is None
                    else min(timeout, first_byte_timeout)
                )
        timeout, provider_wait_capped_by_phase_deadline = (
            budget_runtime.bounded_provider_timeout(timeout)
        )
        with steer_wait_context(
            turn_kernel, stream_state, pending_tool_calls, awaiting_trailing_tool_done, first_event=first_event,
        ) as steer_event:
            event = await wait_for_provider_event(
                stream_iter,
                timeout_seconds=timeout,
                cancel_event=tool_context.cancel_event,
                owner=tool_context.pending_provider_tasks,
                read_context=read_context,
                steer_event=steer_event,
            )
    except PhaseDeadlineExceeded:
        raise
    except ProviderSteerWake:
        return ProviderWaitResult(action="steer")
    except StopAsyncIteration:
        return ProviderWaitResult(action="finish")
    except asyncio.TimeoutError:
        if provider_wait_capped_by_phase_deadline:
            raise PhaseDeadlineExceeded
        raise

    # A rejected WebSocket handshake may have fallen back to HTTP. A steer
    # queued during that handshake takes priority over the first header event
    # once the HTTP producer is open (Codex session/turn.rs:3382–3453).
    if first_event and event is not None and event.type == StreamEventType.RATE_LIMITS:
        stream_state.responses_transport = getattr(llm, "responses_stream_transport", None)
        if stream_state.responses_transport == "http":
            with steer_wait_context(
                turn_kernel, stream_state, pending_tool_calls, awaiting_trailing_tool_done, first_event=False,
            ) as steer:
                if steer is not None and steer.is_set():
                    return ProviderWaitResult(action="steer")
    return ProviderWaitResult(action="event", event=event)
