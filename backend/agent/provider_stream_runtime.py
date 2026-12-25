"""Provider streaming lifetime."""

from __future__ import annotations

import asyncio
from contextvars import copy_context
from dataclasses import replace
from functools import partial
from time import monotonic
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

from backend.agent.provider_stream_control import ProviderSteerResult, handle_provider_wait_finish, handle_provider_wait_steer, intercept_response_capture, steer_wait_context
from backend.agent.first_byte_waiter import ProviderStreamFailure
from backend.agent.loop_preflight import PhaseDeadlineExceeded
from backend.agent.model_execution import refresh_request_auth, provider_auth_refresh_allowed
from backend.agent.loop_runtime_helpers import epoch_ms
from backend.agent.message import AgentEvent
from backend.agent.model_request_hooks import ModelRequestHooks
from backend.agent.provider_stream_event_dispatch import ProviderDispatchResult, dispatch_provider_event
from backend.agent.provider_stream_error_event import ProviderErrorBranchResult, desktop_response_failure, run_provider_error_branch
from backend.agent.provider_stream_wait import ProviderWaitResult, wait_for_next_provider_event
from backend.agent.provider_stream_settlement import ProviderStreamResult, record_provider_attempt_usage, settle_provider_eof, complete_provider_response
from backend.agent.provider_stream_failures import ProviderExceptionBranchResult, run_stream_exception_branch, close_provider_stream, finalize_provider_stream_attempt, build_timeout_recovery_error
from backend.agent.provider_attempt import provider_progress_id
from backend.agent.provider_protocol import build_provider_attempt_metadata
from backend.agent.provider_stream_transport import ProviderTransportFailureResult, handle_provider_transport_failure
from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
from backend.agent.policies.stream_retry import StreamRetryState, capture_connection_retry_enabled
from backend.agent.stream_sanitizer import ThinkingStreamSanitizer
from backend.agent.terminal_projection import TurnTerminalProjection
from backend.agent.turn_trace import turn_trace_shared
from backend.agent.tool_stream_tracker import StreamingToolTracker
from backend.llm.base import StreamEvent, StreamEventType, UsageInfo, safe_stream_chat_with_request_metadata
from backend.tools.catalog import resolve_dynamic_tool_call
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY


Degrade = Callable[..., AsyncIterator[AgentEvent | TurnTerminalProjection]]
ErrorRecovery = Callable[..., Awaitable[bool]]


async def stream_provider_response(
    *, llm: Any, messages: list[Any], tool_schemas: list[dict[str, Any]], llm_request_metadata: dict[str, Any], prompt_cache_safe_params: dict[str, Any],
    provider_completion: Any, state: Any, context_builder: Any, turn_kernel: Any, budget_runtime: Any, turn_usage: UsageInfo, settings: Any, tool_registry: Any,
    tool_context: Any, iteration_limit: int, tool_batch_count: int, iteration_id_value: str, stream_retry_policy: Any, error_controller: Any, chain: Any,
    stream_text: StreamTextState, degrade_and_finish: Degrade, recover_withheld_error: ErrorRecovery, tool_stream: Any | None = None, retry_state: StreamRetryState | None = None,
) -> AsyncIterator[AgentEvent | TurnTerminalProjection | ProviderStreamResult]:
    """Consume one provider response, including bounded retries and recovery."""

    stream_state = StreamAttemptState()
    step_policy = (getattr(tool_context, "metadata", None) or {}).get(ACTIVE_TOOLSET_POLICY_METADATA_KEY)
    inactive_keys = getattr(step_policy, "inactive_registry_keys", frozenset())
    stream_state.private_tool_call_ids.update(m.tool_call_id for m in messages if m.private_model_only and m.tool_call_id)
    pending_tool_calls = stream_state.tool_calls
    usage = stream_state.usage
    finish_reason = ""
    provider_raw_done = stream_state.raw_done
    retry_state = retry_state if retry_state is not None else StreamRetryState()
    stream_attempt = retry_state.request_attempt
    max_retries = max(0, settings.stream_max_attempts)
    provider_progress_key = provider_progress_id(iteration_id_value, turn_kernel.run_record.run_id)
    recovery_error = None
    failure_received_at = None
    query_source = str(llm_request_metadata.get("query_source") or "user").strip()
    connection_retries_enabled = capture_connection_retry_enabled(settings, llm=llm, tool_context=tool_context, request_metadata=llm_request_metadata)
    stream_recovery_attempted = False
    retry_budget_boundary = None
    rebuild_context_and_retry = False
    provider_response_phase = ""
    provider_stream_steered = False
    awaiting_trailing_tool_done = False
    tool_tracker = StreamingToolTracker()
    thinking_chars = 0
    provider_attempt = None
    stream_iter: Any | None = None
    stream_read_context = None
    request_completed = False
    model_hooks = ModelRequestHooks.for_turn(context_builder, tool_context)
    trace = turn_trace_shared(f"turn[{getattr(tool_context, 'conversation_id', '') or ''}]")
    end_llm_span: Callable[[], None] | None = None

    def settle_attempt_usage(raw: dict[str, Any] | None = None, *, completed: bool | None = None) -> None:
        # Codex responses.rs:436–492 only records completed/incomplete usage.
        # Keep failed request diagnostics in the independent cost ledger.
        record_provider_attempt_usage(
            llm=llm, provider_attempt=provider_attempt, stream_state=stream_state,
            context_builder=None if desktop_response_failure(stream_text, raw) else context_builder,
            provider_raw_done=provider_raw_done, budget_runtime=budget_runtime, turn_usage=turn_usage,
            chain=chain, raw=raw, completed=(request_completed if completed is None else bool(completed)),
        )

    async def _close_stream() -> None:
        nonlocal stream_iter
        stream = stream_iter
        stream_iter = None
        await close_provider_stream(stream, read_context=stream_read_context)

    try:
        while True:
            should_retry = False
            request_completed = False
            thinking_chars = 0
            visible_text_sanitizer = ThinkingStreamSanitizer()
            budget_runtime.ensure_started()
            attempt_span_id, end_llm_span = trace.start_llm_attempt(iteration_id_value, stream_attempt, llm)
            trace.mark("attempt.dispatch")
            provider_attempt = await turn_kernel.start_provider_attempt(
                iteration_id=iteration_id_value, retry_index=stream_attempt, started_at=epoch_ms(), max_retries=max_retries, progress_id=provider_progress_key,
            )
            trace.mark("attempt.ready")
            for hook_event in await model_hooks.begin():
                yield hook_event
            trace.mark("hooks.begin")
            request_metadata = build_provider_attempt_metadata(
                llm_request_metadata, context_builder=context_builder, run_context=tool_context.run_context, run_record=turn_kernel.run_record,
            )
            if getattr(llm, "responses_stream_transport", None) == "websocket":
                # Only the live request can drain its own response. The queue
                # remains owned by input admission until settlement finishes.
                request_metadata["_responses_steer_wake"] = turn_kernel.steer_wake_event
            request_metadata.setdefault("traceparent", trace.traceparent(attempt_span_id))
            trace.mark("request.dispatch")
            stream_iter = safe_stream_chat_with_request_metadata(llm, messages, tools=tool_schemas, metadata=request_metadata).__aiter__()
            stream_read_context = copy_context()
            await intercept_response_capture(tool_context.run_context.response_capture, stream_iter, stream_read_context)
            first_event = True
            stream_first_event_seen = False
            while True:
                wait_result = None
                # A rejected WebSocket handshake may switch the same attempt to SSE.
                stream_state.responses_transport = getattr(llm, "responses_stream_transport", None)
                try:
                    with steer_wait_context(turn_kernel, stream_state, pending_tool_calls, awaiting_trailing_tool_done,
                                            first_event=first_event) as wait_steer_event:
                        async for wait_update in wait_for_next_provider_event(
                            stream_iter=stream_iter, first_event=first_event, settings=settings, budget_runtime=budget_runtime, tool_context=tool_context,
                            stream_state=stream_state, pending_tool_calls=pending_tool_calls, awaiting_trailing_tool_done=awaiting_trailing_tool_done,
                            read_context=stream_read_context, **({"steer_event": wait_steer_event} if wait_steer_event is not None else {}),
                        ):
                            if isinstance(wait_update, ProviderWaitResult):
                                wait_result = wait_update
                            else:
                                if not stream_first_event_seen:
                                    stream_first_event_seen = True
                                    trace.mark("provider.first_event")
                                yield wait_update
                except PhaseDeadlineExceeded:
                    raise
                except (asyncio.TimeoutError, ProviderStreamFailure) as failure:
                    settle_attempt_usage()
                    cause = failure.cause if isinstance(failure, ProviderStreamFailure) else failure
                    for hook_event in await model_hooks.settle("failed", error=str(cause) or "Provider request timed out", usage=usage, reported=provider_attempt.usage_reported, tool_stream=tool_stream):
                        yield hook_event
                    if stream_state.committed_tool_ids:
                        recovery_error, failure_received_at = build_timeout_recovery_error(cause), monotonic()
                        break
                    transport_result = None
                    async for transport_update in handle_provider_transport_failure(
                        failure, settings=settings, stream_text=stream_text, pending_tool_calls=pending_tool_calls, stream_state=stream_state, stream_retry_policy=stream_retry_policy,
                        stream_attempt=stream_attempt, turn_kernel=turn_kernel, provider_attempt=provider_attempt, budget_runtime=budget_runtime, iteration_id_value=iteration_id_value,
                        stream_iter=stream_iter, cancel_event=tool_context.cancel_event, tool_tracker=tool_tracker, state=state, context_builder=context_builder,
                        turn_usage=turn_usage, usage=usage, degrade_and_finish=degrade_and_finish, query_source=query_source, retry_state=retry_state,
                        progress_id=provider_progress_key, max_retries=max_retries, close_stream=_close_stream, switch_transport=getattr(llm, "try_fallback_transport", lambda: False),
                        connection_retries_enabled=connection_retries_enabled,
                    ):
                        if isinstance(transport_update, ProviderTransportFailureResult): transport_result = transport_update
                        else: yield transport_update
                    if transport_result is None: raise RuntimeError("provider transport handler returned without a result")
                    usage = transport_result.usage
                    stream_attempt = transport_result.stream_attempt
                    retry_budget_boundary = transport_result.retry_budget_boundary
                    if transport_result.action == "retry":
                        finish_reason = provider_response_phase = ""
                        awaiting_trailing_tool_done = False
                        should_retry = True
                    elif transport_result.action == "rebuild_context":
                        rebuild_context_and_retry = True
                    break
                if wait_result is None:
                    if should_retry or retry_budget_boundary is not None or state.stopped_reason: break
                    raise RuntimeError("provider wait returned without a result")
                if first_event and wait_result.event is not None and wait_result.event.type == StreamEventType.RATE_LIMITS:
                    # The HTTP producer is now open. A steer queued during the
                    # handshake wins before even the first header event is
                    # consumed (session/turn.rs:3382–3453), including WS fallback.
                    stream_state.responses_transport = getattr(llm, "responses_stream_transport", None)
                    if stream_state.responses_transport == "http":
                        with steer_wait_context(turn_kernel, stream_state, pending_tool_calls,
                                                awaiting_trailing_tool_done, first_event=False) as steer:
                            if steer is not None and steer.is_set():
                                wait_result = ProviderWaitResult(action="steer")
                if wait_result.finish_reason: finish_reason = wait_result.finish_reason
                if wait_result.response_phase: provider_response_phase = wait_result.response_phase
                if wait_result.action == "steer":
                    steer_result = None
                    async for steer_update in handle_provider_wait_steer(
                        turn_kernel=turn_kernel, context_builder=context_builder, stream_text=stream_text, stream_state=stream_state, visible_text_sanitizer=visible_text_sanitizer,
                        live_text_streaming=settings.live_text_streaming, state=state, tool_tracker=tool_tracker, stream_iter=stream_iter, provider_attempt=provider_attempt,
                        close_stream=_close_stream, model_hooks=model_hooks, usage=usage,
                    ):
                        if isinstance(steer_update, ProviderSteerResult): steer_result = steer_update
                        else: yield steer_update
                    if steer_result is not None and steer_result.steered:
                        provider_stream_steered = True
                        break
                    continue
                if wait_result.action == "finish":
                    async for projected in handle_provider_wait_finish(
                        model_hooks=model_hooks, usage=usage, provider_attempt=provider_attempt, tool_stream=tool_stream, stream_state=stream_state, stream_text=stream_text,
                        visible_text_sanitizer=visible_text_sanitizer, live_text_streaming=settings.live_text_streaming, awaiting_trailing_tool_done=awaiting_trailing_tool_done,
                    ):
                        yield projected
                    break
                event = wait_result.event
                if event is None: raise RuntimeError("provider wait produced an empty event")
                if event.tool_call_start is not None:
                    event = replace(event, tool_call_start=resolve_dynamic_tool_call(
                        event.tool_call_start, tool_registry, inactive_keys=inactive_keys))
                if event.tool_calls:
                    event = replace(event, tool_calls=[resolve_dynamic_tool_call(
                        call, tool_registry, inactive_keys=inactive_keys) for call in event.tool_calls])
                if event.usage is not None:
                    usage = event.usage
                    stream_state.usage = usage
                    provider_attempt.usage_reported = True
                if event.type == StreamEventType.USAGE: provider_raw_done.update(event.raw)
                if event.type == StreamEventType.DONE: request_completed = True
                if event.type in {StreamEventType.DONE, StreamEventType.ERROR}:
                    settle_attempt_usage(event.raw, completed=(event.type == StreamEventType.DONE))
                auth_retry = provider_auth_refresh_allowed(tool_context, stream_state)
                first_event = False
                dispatch_result = None
                async for dispatch_update in dispatch_provider_event(
                    event, llm=llm, provider_attempt=provider_attempt, iteration_id_value=iteration_id_value, state=state, context_builder=context_builder, turn_kernel=turn_kernel,
                    tool_context=tool_context, stream_iter=stream_iter, stream_state=stream_state, stream_text=stream_text, tool_tracker=tool_tracker, tool_registry=tool_registry,
                    settings=settings, provider_completion=provider_completion, prompt_cache_safe_params=prompt_cache_safe_params, tool_batch_count=tool_batch_count,
                    iteration_limit=iteration_limit, usage=usage, finish_reason=finish_reason, response_phase=provider_response_phase,
                    awaiting_trailing_tool_done=awaiting_trailing_tool_done, visible_text_sanitizer=visible_text_sanitizer, thinking_chars=thinking_chars, close_stream=_close_stream,
                ):
                    if isinstance(dispatch_update, ProviderDispatchResult): dispatch_result = dispatch_update
                    else: yield dispatch_update
                if dispatch_result is None: raise RuntimeError("provider event dispatcher returned without a result")
                if event.type in {StreamEventType.DONE, StreamEventType.ERROR}:
                    for hook_event in await model_hooks.settle(
                        "completed" if event.type == StreamEventType.DONE else "failed",
                        error=None if event.type == StreamEventType.DONE else str(event.content or "Provider request failed"),
                        usage=usage, reported=provider_attempt.usage_reported, tool_stream=tool_stream,
                    ):
                        yield hook_event
                if tool_stream is not None:
                    await tool_stream.submit_event(event, stream_state, stream_text, tool_tracker, defer_dispatch=model_hooks.defer_tool_dispatch)
                usage = dispatch_result.usage
                finish_reason = dispatch_result.finish_reason
                provider_response_phase = dispatch_result.response_phase
                awaiting_trailing_tool_done = dispatch_result.awaiting_trailing_tool_done
                visible_text_sanitizer = dispatch_result.visible_text_sanitizer
                thinking_chars = dispatch_result.thinking_chars
                if dispatch_result.provider_stream_steered: provider_stream_steered = True
                if dispatch_result.action == "break":
                    if provider_stream_steered:
                        for hook_event in await model_hooks.settle("cancelled", usage=usage, reported=provider_attempt.usage_reported): yield hook_event
                    break
                if dispatch_result.action == "error":
                    if stream_state.committed_tool_ids:
                        recovery_error = event
                        failure_received_at = monotonic()
                        break
                    error_branch = None
                    async for error_update in run_provider_error_branch(
                        event, llm=llm, tool_context=tool_context, state=state, context_builder=context_builder, turn_kernel=turn_kernel, provider_attempt=provider_attempt,
                        stream_state=stream_state, stream_text=stream_text, pending_tool_calls=pending_tool_calls, usage=usage, turn_usage=turn_usage,
                        stream_retry_policy=stream_retry_policy, stream_attempt=stream_attempt, stream_recovery_attempted=stream_recovery_attempted, budget_runtime=budget_runtime,
                        error_controller=error_controller, iteration_id_value=iteration_id_value, max_retries=max_retries, degrade_and_finish=degrade_and_finish,
                        recover_withheld_error=recover_withheld_error, query_source=query_source, retry_state=retry_state, progress_id=provider_progress_key,
                        tool_tracker=tool_tracker, close_stream=_close_stream,
                        refresh_auth=partial(refresh_request_auth, tool_context, context_builder, budget_runtime) if auth_retry else None,
                        connection_retries_enabled=connection_retries_enabled,
                    ):
                        if isinstance(error_update, ProviderErrorBranchResult): error_branch = error_update
                        else: yield error_update
                    if error_branch is None: raise RuntimeError("provider error branch returned without a result")
                    if error_branch.action == "terminal": break
                    usage = error_branch.usage
                    if error_branch.llm is not None: llm = error_branch.llm
                    stream_attempt = error_branch.stream_attempt
                    retry_budget_boundary = error_branch.retry_budget_boundary
                    stream_recovery_attempted = error_branch.stream_recovery_attempted
                    if error_branch.action == "retry":
                        if error_branch.injected_messages:
                            messages = [*messages, *error_branch.injected_messages]
                        finish_reason = provider_response_phase = ""
                        awaiting_trailing_tool_done = False
                        should_retry = True
                    elif error_branch.action == "rebuild_context":
                        rebuild_context_and_retry = True
                    break

            end_llm_span()
            await _close_stream()
            if should_retry and not rebuild_context_and_retry: continue
            break

    except (asyncio.CancelledError, Exception) as exc:
        exception_result = None
        async for u in run_stream_exception_branch(
            exc, request_completed=request_completed, model_hooks=model_hooks, tool_stream=tool_stream, settle_attempt_usage=settle_attempt_usage,
            stream_state=stream_state, stream_text=stream_text, visible_text_sanitizer=visible_text_sanitizer, settings=settings,
            awaiting_trailing_tool_done=awaiting_trailing_tool_done, close_stream=_close_stream, tool_tracker=tool_tracker,
            iteration_id_value=iteration_id_value, turn_kernel=turn_kernel, provider_attempt=provider_attempt, budget_runtime=budget_runtime,
            state=state, context_builder=context_builder, turn_usage=turn_usage, usage=usage, pending_tool_calls=pending_tool_calls,
            degrade_and_finish=degrade_and_finish,
        ):
            if isinstance(u, ProviderExceptionBranchResult): exception_result = u
            else: yield u
        if exception_result is None: raise RuntimeError("provider exception branch returned without a result")
        if isinstance(exc, asyncio.CancelledError): raise
        retry_budget_boundary = exception_result.retry_budget_boundary
    else:
        settle_attempt_usage()
        async for event in settle_provider_eof(turn_kernel=turn_kernel, provider_attempt=provider_attempt, stream_state=stream_state, finish_reason=finish_reason, tool_tracker=tool_tracker, iteration_id=iteration_id_value, recovery_error=recovery_error):
            yield event
    finally:
        await finalize_provider_stream_attempt(end_llm_span=end_llm_span, model_hooks=model_hooks, request_completed=request_completed, usage=usage, provider_attempt=provider_attempt, tool_stream=tool_stream, settle_attempt_usage=settle_attempt_usage, close_stream=_close_stream, turn_kernel=turn_kernel)

    async for update in complete_provider_response(
        retry_budget_boundary=retry_budget_boundary, budget_runtime=budget_runtime, turn_kernel=turn_kernel, provider_attempt=provider_attempt, finish_reason=finish_reason,
        provider_stream_steered=provider_stream_steered, rebuild_context_and_retry=rebuild_context_and_retry, state=state, pending_tool_calls=pending_tool_calls,
        provider_raw_done=provider_raw_done, visible_text_sanitizer=visible_text_sanitizer, stream_state=stream_state, stream_text=stream_text,
        context_builder=context_builder, usage=usage, turn_usage=turn_usage, tool_tracker=tool_tracker, response_phase=provider_response_phase,
        thinking_chars=thinking_chars, recovery_error=recovery_error, retry_state=retry_state, stream_attempt=stream_attempt, failure_received_at=failure_received_at,
    ):
        yield update
