"""Settle provider stream state after event consumption has stopped."""

from __future__ import annotations

from collections.abc import AsyncIterator
import asyncio
from dataclasses import dataclass
from typing import Any, Literal

from backend.agent.message import AgentEvent
from backend.agent.provider_attempt import ProviderAttempt
from backend.agent.provider_stream_error_event import desktop_response_failure, parse_retry_after_seconds, provider_error_details
from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
from backend.agent.tool_stream_tracker import StreamingToolTracker
from backend.agent.stream_sanitizer import scrub_thinking_tags
from backend.llm.base import StreamEvent, StreamEventType, UsageInfo
from backend.agent.loop_runtime_helpers import epoch_ms
from backend.agent.provider_protocol import add_usage
from backend.agent.tool_events import abandoned_tool_announcement_events, cancelled_pending_tool_events
from backend.agent.loop_runtime_helpers import is_max_output_finish_reason


ProviderStreamAction = Literal["proceed", "retry", "terminate"]


async def settle_provider_eof(*, turn_kernel, provider_attempt, stream_state,
                              finish_reason, tool_tracker, iteration_id,
                              recovery_error=None) -> AsyncIterator[AgentEvent]:
    """Close normal acquisition before consumer-close cleanup claims it."""
    if recovery_error is not None:
        _, classification, details = provider_error_details(recovery_error)
        await turn_kernel.close_provider_attempt(
            provider_attempt,
            status="failed",
            summary="Provider stream failed after committed tools",
            data={
                **details,
                "error_type": classification.error_type,
                "provider_error_type": classification.provider_error_type,
                "error_message": recovery_error.content,
            },
            project_progress=False,
        )
    if provider_attempt is None or provider_attempt.closed:
        return
    await turn_kernel.close_provider_attempt(
        provider_attempt,
        status="completed" if stream_state.provider_done else "failed",
        summary="Provider stream completed" if stream_state.provider_done else "Provider stream ended without a terminal event",
        data={
            "finish_reason": finish_reason or "stream_exhausted",
            **({} if stream_state.provider_done else {"error_type": "provider_terminal_missing"}),
        },
    )
    if not stream_state.provider_done and not stream_state.committed_tool_ids:
        for abandoned in abandoned_tool_announcement_events(stream_state, iteration_id=iteration_id):
            yield abandoned
        for cancelled in cancelled_pending_tool_events(stream_state, tool_tracker,
            iteration_id=iteration_id, reason="provider_truncated"):
            yield cancelled
        tool_tracker.cancel_remaining()


@dataclass(frozen=True, slots=True)
class ProviderStreamResult:
    action: ProviderStreamAction
    stream_state: StreamAttemptState
    stream_text: StreamTextState
    tool_tracker: StreamingToolTracker
    turn_usage: UsageInfo
    usage: UsageInfo
    finish_reason: str
    response_phase: str
    thinking_chars: int
    recovery_error: StreamEvent | None = None
    provider_attempt: ProviderAttempt | None = None
    retry_after_deadline: float | None = None

    @property
    def interrupted_desktop_response(self) -> bool:
        return self.recovery_error is not None and desktop_response_failure(self.stream_text, self.recovery_error.raw)


@dataclass(frozen=True, slots=True)
class ProviderStreamSettlement:
    action: ProviderStreamAction
    turn_usage: UsageInfo
    finish_reason: str


async def settle_provider_stream(
    *,
    retry_budget_boundary: Any,
    budget_runtime: Any,
    turn_kernel: Any,
    provider_attempt: Any,
    finish_reason: str,
    provider_stream_steered: bool,
    rebuild_context_and_retry: bool,
    state: Any,
    pending_tool_calls: list[Any],
    provider_raw_done: dict[str, Any],
    provider_done: bool,
    visible_text_sanitizer: Any = None,
    stream_state: Any,
    stream_text: Any,
    context_builder: Any,
    usage: UsageInfo,
    turn_usage: UsageInfo,
) -> AsyncIterator[AgentEvent | ProviderStreamSettlement]:
    """Close lifecycle state after the request owner has settled usage."""

    missing_terminal = (
        not provider_done
        and retry_budget_boundary is None
        and not provider_stream_steered
        and not rebuild_context_and_retry
        # A timeout, provider error, or incomplete tool stream can end the
        # iterator without a provider DONE frame too.  Those paths already
        # committed a more specific terminal reason; do not overwrite it with
        # the secondary transport symptom.
        and not state.stopped_reason
        and not getattr(stream_state, "committed_tool_ids", ())
    )
    from backend.llm.capabilities import capabilities_for_adapter
    source_responses = capabilities_for_adapter(getattr(context_builder, "_llm", None)).wire_api == "responses"
    # codex-api/src/sse/responses.rs:474–540 maps interrupted to Completed
    # with end_turn=false. Other incomplete reasons remain spending-only.
    source_incomplete = (
        source_responses and provider_raw_done.get("event_type") == "response.incomplete"
        and finish_reason != "interrupted"
    )
    if provider_done and not source_incomplete and not provider_stream_steered and not rebuild_context_and_retry:
        # A completed response owns the latest context sample even when its
        # spending exhausts the turn budget. Rejected prompts and transport
        # failures still contribute to billing, but cannot replace this sample.
        sampled = context_builder.record_actual_usage(
            usage if provider_attempt.usage_reported else None,
            provider_raw=provider_raw_done,
            includes_reasoning=getattr(stream_state, "includes_reasoning", None),
            spending_already_recorded=getattr(stream_state, "token_usage_accounted", False),
        )
        if source_responses:
            yield context_builder.token_count_event()
        elif sampled is not None:
            yield AgentEvent.context_usage(used=sampled["used"], limit=sampled["limit"])
        elif getattr(stream_state, "rate_limits_updated", False):
            yield context_builder.token_count_event()
    elif getattr(stream_state, "rate_limits_updated", False) or (source_responses and getattr(stream_state, "token_usage_accounted", False)):
        yield context_builder.token_count_event()
    if retry_budget_boundary is not None:
        _, events = await budget_runtime.apply_boundary(retry_budget_boundary)
        for event in events:
            yield event
        action: ProviderStreamAction = "terminate"
    else:
        await turn_kernel.close_provider_attempt(
            provider_attempt,
            status="completed" if provider_done else "failed",
            summary=(
                "Provider stream completed"
                if provider_done
                else "Provider stream ended without a terminal event"
            ),
            data={
                "finish_reason": finish_reason or "stream_exhausted",
                **({} if provider_done else {"error_type": "provider_terminal_missing"}),
            },
        )
        if missing_terminal:
            # EOF is not a successful assistant turn.  Proceeding here lets
            # the recovery path treat text accumulated before EOF as a final
            # answer and, worse, can execute an unterminated tool batch.  Pi
            # and the provider adapters require an explicit terminal frame;
            # preserve that invariant at the shared stream boundary.
            state.stopped_reason = "provider_terminal_missing"
            state.terminal_status = "failed"
            mark_transition = getattr(state, "mark_transition", None)
            if callable(mark_transition):
                mark_transition("provider_terminal_missing")
            yield AgentEvent.error(
                "The provider stream ended before its terminal event. The response was not accepted.",
                recoverable=True,
                error_type="provider_protocol",
                error_code="provider_terminal_missing",
            )
            action = "terminate"
        else:
            action = "proceed"

    if provider_stream_steered:
        action = "retry"
    elif rebuild_context_and_retry:
        state.iterations = max(0, state.iterations - 1)
        action = "retry"
    elif state.stopped_reason:
        action = "terminate"

    if action == "proceed":
        # The provider accepted this prompt, so a later overflow in the same
        # user turn is a new condition that deserves its own compaction. A
        # retry that overflows again before any accepted response still stops.
        state.reactive_compaction_attempted = False
        if pending_tool_calls and not provider_raw_done:
            finish_reason = finish_reason or "tool_calls_no_done"
            stream_state.finish_reason = finish_reason
        from backend.memory.citations import parse_memory_citation

        memory_citation = parse_memory_citation(
            list(getattr(visible_text_sanitizer, "citations", []) or [])
        )
        if memory_citation is not None:
            provider_raw_done["memory_citation"] = memory_citation
            recorder = getattr(context_builder, "record_memory_citation_usage", None)
            if callable(recorder):
                await asyncio.to_thread(
                    recorder,
                    list(memory_citation.get("rollout_ids") or []),
                )
        stream_text.sanitize(scrub_thinking_tags)
    yield ProviderStreamSettlement(
        action=action,
        turn_usage=turn_usage,
        finish_reason=finish_reason,
    )


def record_provider_attempt_usage(*, llm, provider_attempt, stream_state, provider_raw_done,
                                  budget_runtime, turn_usage, chain, context_builder=None,
                                  raw=None, completed: bool | None = None) -> None:
    """Account for one provider attempt exactly once, including failed attempts."""
    if provider_attempt is None or provider_attempt.usage_settled:
        return
    from backend.llm.capabilities import capabilities_for_adapter
    from backend.llm.cost_tracker import CostTracker

    request_raw = raw if raw is not None else provider_raw_done
    summary = request_raw.get("request_summary") or provider_raw_done.get("request_summary") or {}
    capabilities = capabilities_for_adapter(llm)
    model_id = str(summary.get("model") or request_raw.get("model") or provider_raw_done.get("model") or capabilities.model or "")
    request_usage = stream_state.usage
    is_completed = bool(stream_state.provider_done) if completed is None else bool(completed)
    price_source = CostTracker.get_instance().record_usage_info(
        request_usage,
        model_id=model_id,
        provider=str(request_raw.get("provider") or capabilities.provider),
        session_id=budget_runtime.cost_session_id,
        elapsed_sec=max(0.0, (epoch_ms() - provider_attempt.started_at) / 1000),
        model_cost=getattr(llm, "_request_model_costs", {}).get(model_id),
        usage_reported=provider_attempt.usage_reported,
        completed=is_completed,
    )
    provider_attempt.usage_settled = True
    if provider_attempt.usage_reported and context_builder is not None:
        context_builder.record_spending_usage(request_usage)
        stream_state.token_usage_accounted = True
    request_raw["price_source"] = price_source
    request_raw.setdefault("model", model_id)
    if summary:
        request_raw.setdefault("request_summary", summary)
    if "usage" in provider_raw_done:
        request_raw.setdefault("usage", provider_raw_done["usage"])
    provider_raw_done["price_source"] = price_source
    add_usage(turn_usage, request_usage)
    budget_runtime.record_provider_usage_total(turn_usage)
    chain.record_usage(input_tokens=request_usage.input_tokens, output_tokens=request_usage.output_tokens)


async def complete_provider_response(*, retry_budget_boundary, budget_runtime, turn_kernel,
    provider_attempt, finish_reason, provider_stream_steered, rebuild_context_and_retry,
    state, pending_tool_calls, provider_raw_done, visible_text_sanitizer, stream_state,
    stream_text, context_builder, usage, turn_usage, tool_tracker, response_phase,
    thinking_chars, retry_state, stream_attempt, recovery_error=None,
    failure_received_at=None) -> AsyncIterator[AgentEvent | ProviderStreamResult]:
    """Own completed acquisition's usage, context and iteration result."""
    if stream_state.committed_tool_ids and not stream_state.provider_done and not provider_stream_steered and not state.stopped_reason:
        retry_state.request_attempt = stream_attempt
        if recovery_error is None:
            recovery_error = StreamEvent(type=StreamEventType.ERROR,
                content="stream closed before response.completed",
                raw={"error_type": "stream_error", "provider_error_code": "provider_terminal_missing"})
    parsed_retry_after = (
        parse_retry_after_seconds(recovery_error.raw)
        if recovery_error is not None
        else None
    )
    retry_after_deadline = (
        failure_received_at + parsed_retry_after
        if failure_received_at is not None and parsed_retry_after is not None
        else None
    )
    if stream_state.committed_tool_ids and not state.stopped_reason and is_max_output_finish_reason(finish_reason):
        retry_budget_boundary = budget_runtime.consume_retry("provider_stream_after_tools")
        if retry_budget_boundary is None:
            context_builder.append_user_context(
                "The provider response stopped after completed tool calls were accepted. Their results are retained. "
                "Continue from those results; do not repeat successful operations just to replay the interrupted response."
            )
    settlement = None
    async for update in settle_provider_stream(retry_budget_boundary=retry_budget_boundary,
        budget_runtime=budget_runtime, turn_kernel=turn_kernel, provider_attempt=provider_attempt,
        finish_reason=finish_reason, provider_stream_steered=provider_stream_steered,
        rebuild_context_and_retry=rebuild_context_and_retry, state=state,
        pending_tool_calls=pending_tool_calls, provider_raw_done=provider_raw_done,
        provider_done=stream_state.provider_done, visible_text_sanitizer=visible_text_sanitizer,
        stream_state=stream_state, stream_text=stream_text, context_builder=context_builder,
        usage=usage, turn_usage=turn_usage):
        if isinstance(update, ProviderStreamSettlement):
            settlement = update
        else:
            yield update
    if settlement is None:
        raise RuntimeError("provider stream settlement returned without a result")
    yield ProviderStreamResult(action=settlement.action, stream_state=stream_state,
        stream_text=stream_text, tool_tracker=tool_tracker, turn_usage=settlement.turn_usage,
        usage=usage, finish_reason=settlement.finish_reason, response_phase=response_phase,
        thinking_chars=thinking_chars, recovery_error=recovery_error, provider_attempt=provider_attempt,
        retry_after_deadline=retry_after_deadline)
