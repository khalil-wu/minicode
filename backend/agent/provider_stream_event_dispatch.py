"""Project one acquired provider event and return its stream-state transition."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator
from dataclasses import dataclass, replace
from typing import Any, Literal

from backend.agent.loop_process_events import model_process_text_event
from backend.agent.loop_runtime_helpers import epoch_ms
from backend.agent.message import MESSAGE_PHASES, AgentEvent
from backend.agent.provider_event_projection import (
    ProviderProjectionResult,
    project_non_text_provider_event,
)
from backend.agent.provider_stream_control import (
    ProviderSteerResult,
    apply_provider_chunk_steer,
)
from backend.agent.provider_text_projection import (
    ProviderTextProjectionResult,
    finish_provider_text_item,
    project_provider_text_chunk,
)
from backend.agent.run_events import public_provider_trace
from backend.agent.stream_attempt import ProviderTextItem
from backend.llm.base import StreamEvent, StreamEventType
from backend.tools.catalog import resolve_dynamic_tool_call

logger = logging.getLogger(__name__)


def resolve_event_tool_calls(event: StreamEvent, registry: Any, inactive_keys: frozenset[str]) -> StreamEvent:
    """Use the same tool identities for event projection and live execution."""
    if event.tool_call_start is not None:
        start = resolve_dynamic_tool_call(event.tool_call_start, registry, inactive_keys=inactive_keys)
        event = replace(event, tool_call_start=start)
    if event.tool_calls:
        calls = [resolve_dynamic_tool_call(call, registry, inactive_keys=inactive_keys) for call in event.tool_calls]
        event = replace(event, tool_calls=calls)
    return event


def _completed_empty_assistant_item(event: Any) -> dict[str, Any] | None:
    """Return an empty completed Responses assistant message for v2 item projection."""
    raw = getattr(event, "raw", None)
    if not isinstance(raw, dict) or raw.get("provider") != "openai_responses":
        return None
    provider_items = getattr(event, "provider_items", None)
    if not isinstance(provider_items, list):
        return None
    for item in provider_items:
        if not isinstance(item, dict) or item.get("type") != "message" or item.get("role") != "assistant":
            continue
        content = item.get("content")
        if isinstance(content, str):
            has_text = bool(content)
        elif isinstance(content, list):
            has_text = any(
                isinstance(part, dict)
                and (part.get("text") or part.get("refusal"))
                for part in content
            )
        else:
            has_text = False
        if not has_text:
            return item
    return None


@dataclass(slots=True)
class ProviderDispatchResult:
    action: Literal["continue", "break", "error"]
    usage: Any
    finish_reason: str
    response_phase: str
    awaiting_trailing_tool_done: bool
    visible_text_sanitizer: Any
    thinking_chars: int
    provider_stream_steered: bool = False


async def dispatch_provider_event(
    event: Any,
    *,
    llm: Any,
    provider_attempt: Any,
    iteration_id_value: str,
    state: Any,
    context_builder: Any,
    turn_kernel: Any,
    tool_context: Any,
    stream_iter: Any,
    stream_state: Any,
    stream_text: Any,
    tool_tracker: Any,
    tool_registry: Any,
    settings: Any,
    provider_completion: Any,
    prompt_cache_safe_params: dict[str, Any],
    tool_batch_count: int,
    iteration_limit: int,
    usage: Any,
    finish_reason: str,
    response_phase: str,
    awaiting_trailing_tool_done: bool,
    visible_text_sanitizer: Any,
    thinking_chars: int,
    close_stream: Any | None = None,
) -> AsyncIterator[AgentEvent | ProviderDispatchResult]:
    """Observe, project and transition one provider event."""

    if event.type == StreamEventType.TEXT_CHUNK and event.item_id and tool_context.run_context is not None:
        builder = tool_context.run_context.context_builder
        if builder is not None:
            builder.guardian_evidence.reserve_assistant_order(event.item_id)

    await turn_kernel.observe_provider_first_event(
        provider_attempt,
        progress_origin_ms=provider_attempt.started_at,
        observed_at=epoch_ms(),
    )
    raw_event = getattr(event, "raw", None)
    observed_calls = [*stream_state.tool_calls, *event.tool_calls]
    if event.tool_call_start is not None:
        observed_calls.append(event.tool_call_start)
    private_tool_names: set[str] = set()
    for tool in tool_registry.get_tools() if hasattr(tool_registry, "get_tools") else ():
        if getattr(tool, "private_model_only", False):
            private_tool_names.add(tool.name)
            leaf = getattr(tool, "model_tool_name", None)
            if isinstance(leaf, str) and leaf:
                private_tool_names.add(leaf)
    for call in observed_calls:
        tool = tool_registry.get_tool(call.name)
        if tool is not None and tool.private_model_only:
            stream_state.private_tool_call_ids.add(call.id)
            private_tool_names.add(call.name)
    if raw_event and isinstance(raw_event, dict):
        from backend.agent.provider_event_projection import bound_stream_event_data

        raw_event = public_provider_trace(
            raw_event,
            stream_state.private_tool_call_ids,
            private_tool_names=private_tool_names,
        )
        provider_name = type(llm).__name__.replace("Adapter", "").lower()
        yield AgentEvent.stream_event(
            provider=provider_name,
            event_type=(
                event.type.value if hasattr(event.type, "value") else str(event.type)
            ),
            data=bound_stream_event_data(dict(raw_event)),
            sdk_only=True,
        )
    if tool_context.cancel_event is not None and tool_context.cancel_event.is_set():
        raise asyncio.CancelledError

    if event.type == StreamEventType.ERROR:
        yield _result(
            action="error",
            usage=usage,
            finish_reason=finish_reason,
            response_phase=response_phase,
            awaiting_trailing_tool_done=awaiting_trailing_tool_done,
            visible_text_sanitizer=visible_text_sanitizer,
            thinking_chars=thinking_chars,
        )
        return

    if event.type == StreamEventType.RATE_LIMITS:
        context_builder.record_rate_limits(event.rate_limits)
        stream_state.rate_limits_updated = True
        yield _result(action="continue", usage=usage, finish_reason=finish_reason,
            response_phase=response_phase, awaiting_trailing_tool_done=awaiting_trailing_tool_done,
            visible_text_sanitizer=visible_text_sanitizer, thinking_chars=thinking_chars)
        return

    if event.type == StreamEventType.SERVER_REASONING_INCLUDED:
        stream_state.includes_reasoning = event.includes_reasoning
        yield _result(action="continue", usage=usage, finish_reason=finish_reason,
            response_phase=response_phase, awaiting_trailing_tool_done=awaiting_trailing_tool_done,
            visible_text_sanitizer=visible_text_sanitizer, thinking_chars=thinking_chars)
        return

    if event.type == StreamEventType.TEXT_CHUNK and (
        event.content or event.lifecycle in {"start", "end", "item_completed"}
    ):
        text_projection = None
        async for projected in project_provider_text_chunk(
            event,
            stream_state=stream_state,
            stream_text=stream_text,
            visible_text_sanitizer=visible_text_sanitizer,
            provider_raw_final_text=stream_state.raw_final_text,
            live_text_streaming=settings.live_text_streaming,
            awaiting_trailing_done=awaiting_trailing_tool_done,
            process_event_factory=model_process_text_event,
        ):
            if isinstance(projected, ProviderTextProjectionResult):
                text_projection = projected
            else:
                yield projected
        if event.lifecycle == "item_completed":
            if stream_state.responses_transport and stream_text.project_commentary_as_message:
                stream_text.closed_response_messages.extend(event.provider_items)
            async for projected in finish_provider_text_item(
                stream_state=stream_state, stream_text=stream_text,
                visible_text_sanitizer=visible_text_sanitizer,
                live_text_streaming=settings.live_text_streaming,
                awaiting_trailing_done=awaiting_trailing_tool_done,
                process_event_factory=model_process_text_event,
            ):
                yield projected
            mark_completed = getattr(stream_text, "mark_provider_item_completed", None)
            if callable(mark_completed):
                mark_completed(item_id=event.item_id)
            # Codex core/src/session/turn.rs:3198–3289,3528–3588 closes
            # the streamed item on OutputItemDone, before response usage.
            # The turn still requires a separate provider terminal event.
            if (
                stream_text.project_commentary_as_message
                and stream_text.agent_message_started
                and (not event.item_id or event.item_id == stream_text.active_agent_message_id)
                and (stream_text.active_agent_message_source == "commentary" or (
                    (event.raw or {}).get("provider") == "openai_responses" and event.provider_items
                ))
            ):
                source = stream_text.active_agent_message_source
                completed = stream_text.complete_active_agent_message(
                    stream_text.active_agent_message_text,
                    source="model_final" if source == "pending" else source,
                    status="completed",
                    provider_raw=stream_state.raw_final_text if source != "commentary" else None,
                    content_token_count=event.content_token_count,
                )
                if completed is not None:
                    yield completed
            empty_item = (
                _completed_empty_assistant_item(event)
                if stream_text.project_commentary_as_message else None
            )
            empty_item_id = str((empty_item or {}).get("id") or event.item_id or "").strip()
            if empty_item is not None and empty_item_id and empty_item_id not in stream_text.emitted_agent_messages:
                if stream_text.agent_message_started:
                    active_source = stream_text.active_agent_message_source or "model_final"
                    if active_source == "pending":
                        active_source = "model_final"
                    prior = stream_text.complete_active_agent_message(
                        stream_text.active_agent_message_text, source=active_source, status="completed",
                    )
                    if prior is not None:
                        yield prior
                phase = str(empty_item.get("phase") or event.phase or "").strip().lower()
                if phase not in MESSAGE_PHASES:
                    phase = ""
                source = {
                    "commentary": "commentary",
                    "partial_answer": "partial_answer",
                    "final_answer": "model_final",
                }.get(phase, "model_final")
                if phase == "final_answer":
                    stream_text.saw_final_answer_phase = True
                if phase:
                    stream_state.response_phase = phase
                started = stream_text.start_agent_message(
                    source=source,
                    item_id=empty_item_id,
                    text_item=ProviderTextItem(phase=phase),
                )
                if started is not None:
                    yield started
                completed = stream_text.complete_active_agent_message(
                    "",
                    source=source,
                    status="completed",
                    provider_raw={"message_phase": phase} if phase else None,
                    content_token_count=event.content_token_count,
                )
                if completed is not None:
                    yield completed
            if event.provider_items:
                turn_kernel.observe_completed_assistant_item(event.provider_items[0])
        steer_result = None
        async for steer_update in apply_provider_chunk_steer(
            steer_eligible=bool(
                # Codex session/mod.rs:4599 and session/turn.rs:1901. A
                # delta already in flight must honor the same step token as
                # the stream wait. Without it, consume steer after the round.
                getattr(tool_context, "step_preempt_event", None) is not None
                and stream_state.responses_transport != "websocket"
                and text_projection is not None and text_projection.steer_eligible
                and not stream_state.committed_tool_ids
            ),
            turn_kernel=turn_kernel,
            context_builder=context_builder,
            stream_text=stream_text,
            state=state,
            stream_state=stream_state,
            visible_text_sanitizer=visible_text_sanitizer,
            live_text_streaming=settings.live_text_streaming,
            tool_tracker=tool_tracker,
            stream_iter=stream_iter,
            provider_attempt=provider_attempt,
            close_stream=close_stream,
        ):
            if isinstance(steer_update, ProviderSteerResult):
                steer_result = steer_update
            else:
                yield steer_update
        if steer_result is None:
            raise RuntimeError("provider steer handler returned without a result")
        yield _result(
            action="break" if steer_result.steered else "continue",
            usage=usage,
            finish_reason=finish_reason,
            response_phase=response_phase,
            awaiting_trailing_tool_done=awaiting_trailing_tool_done,
            visible_text_sanitizer=visible_text_sanitizer,
            thinking_chars=thinking_chars,
            provider_stream_steered=steer_result.steered,
        )
        return

    if event.type in {
        StreamEventType.TRANSPORT_ACTIVITY,
        StreamEventType.THINKING_CHUNK,
        StreamEventType.IMAGE_CHUNK,
        StreamEventType.PROVIDER_ACTIVITY,
        StreamEventType.TOOL_CALL_START,
        StreamEventType.TOOL_CALL_DELTA,
        StreamEventType.TOOL_CALL,
    }:
        if event.type == StreamEventType.TOOL_CALL and event.tool_calls and (
            event.tool_calls_committed or event.tool_calls_final
        ):
            turn_kernel.accept_mailbox_after_tool_item()
        if event.type in {StreamEventType.TOOL_CALL_START, StreamEventType.TOOL_CALL_DELTA, StreamEventType.TOOL_CALL}:
            async for projected in finish_provider_text_item(
                stream_state=stream_state, stream_text=stream_text,
                visible_text_sanitizer=visible_text_sanitizer,
                live_text_streaming=settings.live_text_streaming,
                awaiting_trailing_done=awaiting_trailing_tool_done,
                process_event_factory=model_process_text_event,
            ):
                yield projected
        if event.type == StreamEventType.THINKING_CHUNK:
            owner = tool_context.run_context
            if (event.content.strip() and event.raw.get("provider_reasoning_type") == "reasoning_summary_text"
                    and owner is not None and not owner.is_subagent and owner.goal_accounting is not None
                    and owner.goal_accounting.conversation_id == tool_context.conversation_id):
                owner.goal_accounting.record_activity()
            previous_thinking_chars = thinking_chars
            thinking_chars += len(event.content or "")
            if thinking_chars > 8000 and previous_thinking_chars <= 8000:
                logger.info("Provider reasoning exceeded 8000 chars; continuing stream")
        projection_result = ProviderProjectionResult(False)
        async for projected in project_non_text_provider_event(
            event,
            stream_state=stream_state,
            stream_text=stream_text,
            live_text_streaming=settings.live_text_streaming,
            tool_tracker=tool_tracker,
            tool_registry=tool_registry,
            tool_context=tool_context,
            process_event_factory=model_process_text_event,
        ):
            if isinstance(projected, ProviderProjectionResult):
                projection_result = projected
            else:
                yield projected
        if projection_result.awaiting_trailing_done:
            awaiting_trailing_tool_done = True
        yield _result(
            action="continue",
            usage=usage,
            finish_reason=finish_reason,
            response_phase=response_phase,
            awaiting_trailing_tool_done=awaiting_trailing_tool_done,
            visible_text_sanitizer=visible_text_sanitizer,
            thinking_chars=thinking_chars,
        )
        return

    if event.type == StreamEventType.DONE:
        async for projected in finish_provider_text_item(
            stream_state=stream_state, stream_text=stream_text,
            visible_text_sanitizer=visible_text_sanitizer,
            live_text_streaming=settings.live_text_streaming,
            awaiting_trailing_done=awaiting_trailing_tool_done,
            process_event_factory=model_process_text_event,
            terminal_phase=str(event.phase or event.raw.get("response_message_phase") or "").strip().lower(),
        ):
            yield projected
        completion = await provider_completion.settle(
            event,
            stream_state=stream_state,
            provider_attempt=provider_attempt,
            prompt_cache_safe_params=prompt_cache_safe_params,
            iteration_id=iteration_id_value,
            iteration_limit=iteration_limit,
            tool_batch_count=tool_batch_count,
        )
        for completion_event in completion.events:
            yield completion_event
        # DONE is the provider protocol's terminal fence.  Continuing to poll
        # the iterator lets a malformed/custom adapter project late text,
        # retry, or tool frames after usage and the attempt have already been
        # committed.  Stop acquisition here; closing the owned iterator drops
        # any post-terminal frames without reopening the completed attempt.
        yield _result(
            action="break",
            usage=completion.usage,
            finish_reason=completion.finish_reason,
            response_phase=completion.response_phase,
            awaiting_trailing_tool_done=False,
            visible_text_sanitizer=visible_text_sanitizer,
            thinking_chars=thinking_chars,
        )
        return

    yield _result(
        action="continue",
        usage=usage,
        finish_reason=finish_reason,
        response_phase=response_phase,
        awaiting_trailing_tool_done=awaiting_trailing_tool_done,
        visible_text_sanitizer=visible_text_sanitizer,
        thinking_chars=thinking_chars,
    )


def _result(
    *,
    action: Literal["continue", "break", "error"],
    usage: Any,
    finish_reason: str,
    response_phase: str,
    awaiting_trailing_tool_done: bool,
    visible_text_sanitizer: Any,
    thinking_chars: int,
    provider_stream_steered: bool = False,
) -> ProviderDispatchResult:
    return ProviderDispatchResult(
        action=action,
        usage=usage,
        finish_reason=finish_reason,
        response_phase=response_phase,
        awaiting_trailing_tool_done=awaiting_trailing_tool_done,
        visible_text_sanitizer=visible_text_sanitizer,
        thinking_chars=thinking_chars,
        provider_stream_steered=provider_stream_steered,
    )
