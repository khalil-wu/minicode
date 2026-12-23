"""Handle provider ERROR events without conflating them with runtime failures."""

from __future__ import annotations

import asyncio
import logging
import math
from time import monotonic
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Literal

from backend.agent.loop_recovery import (
    is_recoverable_content_filter_incomplete,
    record_content_filter_guidance,
)
from backend.agent.loop_runtime_helpers import (
    plan_stream_retry,
    sleep_or_cancel,
    terminal_reason_from_error_type,
)
from backend.agent.policies.stream_retry import plan_connection_retry
from backend.agent.message import AgentEvent
from backend.agent.progress import provider_failure_detail_progress, provider_stream_error_progress
from backend.agent.loop_preflight import PhaseDeadlineExceeded, await_preflight
from backend.agent.provider_attempt import provider_progress_id
from backend.agent.provider_stream_control import (
    ProviderRetryReset,
    reset_for_provider_retry,
    wait_for_provider_retry,
)
from backend.agent.recovery_controller import RecoveryProfile
from backend.agent.response_utils import append_assistant_history
from backend.agent.stream_sanitizer import scrub_thinking_tags
from backend.agent.terminal_projection import TurnTerminalProjection
from backend.agent.turn_kernel import _set_terminal_reason
from backend.llm.errors import (
    LLMErrorClassification,
    LLMErrorType,
    ProviderErrorType,
    RESPONSES_CONTENT_FILTER_INCOMPLETE_CODE,
    classify_llm_error,
)
from backend.secret_redaction import redact_secrets


logger = logging.getLogger(__name__)

Degrade = Callable[..., AsyncIterator[AgentEvent | TurnTerminalProjection]]
ErrorRecovery = Callable[..., Awaitable[bool]]


_CAPACITY_ERROR_TYPES = frozenset(
    {
        ProviderErrorType.BUSY.value,
        ProviderErrorType.POLICY_CAPACITY_UNAVAILABLE.value,
    }
)
_NON_SAMPLING_QUERY_SOURCES = frozenset(
    {
        "compaction",
        "compact",
        "remote_compaction_v2",
    }
)


def parse_retry_after_seconds(raw: Any, *, require_header: bool = False) -> float | None:
    if not isinstance(raw, dict):
        return None
    if require_header:
        source = str(raw.get("retry_after_source") or "").strip().lower()
        if source and source not in {"header", "direct"}:
            return None
    value = raw.get("retry_after_seconds")
    if value is None or isinstance(value, bool):
        return None
    try:
        seconds = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(seconds):
        return None
    return max(0.0, seconds)


@dataclass(frozen=True, slots=True)
class ProviderErrorEventResult:
    action: Literal["retry", "rebuild_context", "finish"]
    stream_attempt: int
    retry_budget_boundary: Any | None
    stream_recovery_attempted: bool
    injected_messages: tuple[Any, ...] = ()


def desktop_response_failure(stream_text: Any, raw: dict[str, Any] | None) -> bool:
    return bool(
        getattr(stream_text, "project_commentary_as_message", False) and raw
        and raw.get("provider") == "openai_responses"
        and raw.get("event_type") in {"response.failed", "eof_without_terminal", "websocket_closed"}
    )


def provider_error_details(event: Any):
    """Classify the complete provider error envelope at one protocol boundary."""
    raw = getattr(event, "raw", {}) or {}
    classification_parts = [str(getattr(event, "content", "") or "")]
    provider_error_type = str(raw.get("provider_error_type") or "").strip()
    if provider_error_type:
        classification_parts.append(
            f"provider_error_type={provider_error_type}"
        )
    status_code = raw.get("status_code")
    if status_code is not None:
        classification_parts.append(f"status={status_code}")
    provider_error_code = str(raw.get("provider_error_code") or "").strip()
    if provider_error_code:
        classification_parts.append(
            f"provider_error_code={provider_error_code}"
        )
    provider_error_schema_type = str(
        raw.get("provider_error_schema_type") or ""
    ).strip()
    if provider_error_schema_type:
        classification_parts.append(
            f"provider_error_schema_type={provider_error_schema_type}"
        )
    classification_input = " ".join(classification_parts)
    classification = classify_llm_error(classification_input)
    wire_provider_error_type = str(raw.get("provider_error_type") or "").strip()
    wire_error_type = str(raw.get("error_type") or "").strip()
    usage_exhausted = any(value.casefold() in {
        "usage_limit_reached", "workspace_owner_usage_limit_reached", "workspace_member_usage_limit_reached",
    } for value in (provider_error_code, provider_error_schema_type))
    if wire_provider_error_type and not usage_exhausted:
        try:
            provider_kind = ProviderErrorType(wire_provider_error_type)
        except ValueError:
            provider_kind = None
        # A gateway 5xx page often reads as "blocked"; the status is the
        # stronger evidence and keeps the failure retryable. Structured kinds
        # (model, auth, billing, media, prompt size) still win over the status.
        text_derived = provider_kind in {ProviderErrorType.BLOCKED, ProviderErrorType.UNKNOWN}
        server_status = isinstance(status_code, int) and 500 <= status_code <= 599
        if provider_kind is not None and not (text_derived and server_status):
            if (
                provider_kind is ProviderErrorType.CONTENT_FILTER
                and is_recoverable_content_filter_incomplete(
                    classification,
                    str(getattr(event, "content", "") or ""),
                    raw,
                )
            ):
                wire_signal = f"provider_error_code={RESPONSES_CONTENT_FILTER_INCOMPLETE_CODE}"
            else:
                wire_signal = (
                    "media size"
                    if provider_kind is ProviderErrorType.MEDIA_SIZE
                    else "prompt too long"
                    if provider_kind is ProviderErrorType.PROMPT_TOO_LONG
                    else f"provider_error_type={provider_kind.value}"
                )
            wire_classification = classify_llm_error(wire_signal)
            try:
                error_kind = LLMErrorType(wire_error_type)
            except ValueError:
                error_kind = wire_classification.error_type
            classification = LLMErrorClassification(
                fatal=wire_classification.fatal,
                retryable=wire_classification.retryable,
                error_type=error_kind,
                provider_error_type=provider_kind,
            )
    provider_failure_data = {
        "error_type": classification.error_type,
        "provider_error_type": classification.provider_error_type,
        **({"protocol_error_code": raw["protocol_error_code"]} if raw.get("protocol_error_code") else {}),
        **({"provider_event_type": redact_secrets(str(raw["event_type"]))[:128]} if raw.get("event_type") else {}),
        **({"status_code": status_code} if status_code is not None else {}),
        **({"provider_error_code": provider_error_code} if provider_error_code else {}),
        **({"provider_error_message": raw["provider_error_message"]} if raw.get("provider_error_message") else {}),
        **(
            {"provider_error_schema_type": provider_error_schema_type}
            if provider_error_schema_type
            else {}
        ),
    }
    return classification_input, classification, provider_failure_data


async def handle_provider_error_event(
    event: Any,
    *,
    state: Any,
    context_builder: Any,
    turn_kernel: Any,
    provider_attempt: Any,
    stream_state: Any,
    stream_text: Any,
    pending_tool_calls: list[Any],
    usage: Any,
    turn_usage: Any,
    stream_retry_policy: Any,
    stream_attempt: int,
    stream_recovery_attempted: bool,
    budget_runtime: Any,
    error_controller: Any,
    iteration_id_value: str,
    cancel_event: Any,
    degrade_and_finish: Degrade,
    recover_withheld_error: ErrorRecovery,
    total_attempts: int = 0,
    max_retries: int | None = None,
    query_source: str | None = None,
    retry_state: Any | None = None,
    progress_id: str = "",
    close_stream: Callable[[], Awaitable[None]] | None = None,
    switch_transport: Callable[[], bool] | None = None,
    refresh_auth: Callable[[], Awaitable[bool]] | None = None,
    connection_retries_enabled: bool = True,
    retained_tools: bool = False,
    retry_after_deadline: float | None = None,
) -> AsyncIterator[AgentEvent | TurnTerminalProjection | ProviderErrorEventResult]:
    """Resolve a provider-declared stream error through the bounded ladder."""

    classification_input, classification, provider_failure_data = provider_error_details(event)
    raw = getattr(event, "raw", {}) or {}
    diagnostic = redact_secrets(str(provider_failure_data.get("provider_error_message") or event.content))
    terminal_diagnostic = (f"HTTP {raw['status_code']}: {diagnostic}"
        if raw.get("status_code") is not None and provider_failure_data.get("provider_error_message") else diagnostic)
    is_capacity_error = classification.provider_error_type in _CAPACITY_ERROR_TYPES
    server_delay = parse_retry_after_seconds(raw, require_header=is_capacity_error)
    if retry_after_deadline is not None and (not is_capacity_error or server_delay is not None):
        server_delay = max(0.0, retry_after_deadline - monotonic())
    recoverable_content_filter = is_recoverable_content_filter_incomplete(
        classification,
        str(getattr(event, "content", "") or ""),
        raw,
    )
    sampling_request = (
        str(query_source or "user").strip().lower() not in _NON_SAMPLING_QUERY_SOURCES
    )
    incomplete_tool_stream = stream_state.incomplete_tool_stream
    if (
        raw.get("status_code") == 401 and refresh_auth is not None
        and not retry_state.auth_recovery_attempted
        and not stream_state.saw_visible_output
        and not stream_state.saw_provider_activity
        and not stream_state.committed_tool_ids
        and not stream_state.has_non_text_result
        and stream_attempt < (max_retries if max_retries is not None else total_attempts)
    ):
        retry_state.auth_recovery_attempted = True
        boundary = budget_runtime.consume_retry("provider_auth_refresh")
        if boundary is not None:
            await turn_kernel.close_provider_attempt(
                provider_attempt, status="failed", summary="Provider auth recovery budget exhausted",
                data=provider_failure_data,
            )
            yield ProviderErrorEventResult("finish", stream_attempt, boundary, stream_recovery_attempted)
            return
        await turn_kernel.close_provider_attempt(
            provider_attempt, status="failed", summary="Provider rejected request credentials",
            data=provider_failure_data, project_progress=False,
        )
        if close_stream is not None:
            await close_stream()
        provider_label = str(
            provider_failure_data.get("provider")
            or raw.get("provider")
            or "provider"
        ).strip() or "provider"
        yield AgentEvent(
            type="auth_recovery.started",
            data={
                "provider": provider_label,
                "message": f"Refreshing {provider_label} authentication credentials...",
            },
        )
        if await refresh_auth():
            yield AgentEvent(
                type="auth_recovery.completed",
                data={
                    "provider": provider_label,
                    "message": f"Refreshed {provider_label} authentication credentials.",
                },
            )
            yield AgentEvent.progress(
                "认证已刷新，正在重试请求。", stage="status", status="running",
                phase="recover", label="provider", provider_state="reconnecting",
                id=progress_id or provider_progress_id(iteration_id_value),
                retry_attempt=stream_attempt + 1, max_retries=max_retries,
            )
            yield ProviderErrorEventResult("retry", stream_attempt + 1, None, stream_recovery_attempted)
            return
    if (
        (not stream_state.committed_tool_ids or retained_tools)
        and not stream_state.has_non_text_result
        and not classification.fatal
        and classification.error_type not in {"prompt_too_long", "media_size"}
    ):
        injected_messages: tuple[Any, ...] = ()
        if recoverable_content_filter and sampling_request:
            # Prefer external web quarantine when the latest tool batch is raw
            # web evidence; otherwise match Codex `responses_retry.rs:68-83`
            # and record bounded safety guidance before checking retry budget.
            quarantine = getattr(context_builder, "quarantine_latest_external_web_results", None)
            if (
                not retained_tools
                and not stream_recovery_attempted
                and callable(quarantine)
                and quarantine() > 0
            ):
                mark_transition = getattr(state, "mark_transition", None)
                if callable(mark_transition):
                    mark_transition("content_filter_web_quarantine")
                retry_boundary = budget_runtime.consume_retry("error_withholding_recovery")
                if retry_boundary is not None:
                    logger.warning("%s", retry_boundary.detail)
                    await turn_kernel.close_provider_attempt(
                        provider_attempt,
                        status="failed",
                        summary="Provider recovery budget exhausted",
                        data=provider_failure_data,
                    )
                    yield ProviderErrorEventResult(
                        action="finish",
                        stream_attempt=stream_attempt,
                        retry_budget_boundary=retry_boundary,
                        stream_recovery_attempted=stream_recovery_attempted,
                    )
                    return
                await turn_kernel.close_provider_attempt(
                    provider_attempt,
                    status="failed",
                    summary="Provider request will be rebuilt for recovery",
                    data=provider_failure_data,
                    project_progress=False,
                )
                yield ProviderErrorEventResult(
                    action="rebuild_context",
                    stream_attempt=stream_attempt,
                    retry_budget_boundary=None,
                    stream_recovery_attempted=True,
                )
                return
            guidance_message = record_content_filter_guidance(state, context_builder)
            if guidance_message is not None:
                injected_messages = (guidance_message,)
        # Adapters convert transport exceptions into ERROR events, so the
        # connect-phase verdict arrives as a flag on the event rather than as
        # an exception type. Nothing reached the provider: wait for the
        # network on its own schedule instead of spending the request budget.
        connection_retry = bool(
            raw.get("connect_phase")
            and retry_state is not None
            and connection_retries_enabled
            and not stream_state.saw_provider_activity
        )
        if connection_retry:
            new_attempt = stream_attempt
            retry_delay = plan_connection_retry(retry_state)
        else:
            new_attempt, retry_delay = plan_stream_retry(
                stream_retry_policy,
                classification_input,
                stream_attempt,
                query_source=query_source,
                retry_state=retry_state,
            )
        if is_capacity_error and server_delay is None:
            retry_delay = None
        retry_limit = max_retries if max_retries is not None else total_attempts
        switched_transport = bool(
            not connection_retry and retry_delay is None and not classification.fatal
            and classification.retryable and stream_attempt >= retry_limit
            and (not is_capacity_error or server_delay is not None)
            and switch_transport is not None and switch_transport()
        )
        if switched_transport:
            new_attempt = 0
            retry_delay = server_delay if server_delay is not None else 0.0
        disconnect_detail = ""
        if (
            desktop_response_failure(stream_text, raw)
            and (retry_delay is not None or (
                classification.provider_error_type == ProviderErrorType.NETWORK and stream_attempt >= retry_limit
            ))
        ):
            # OutputItemDone has already reached the client. Keep the same
            # native messages for the immediate retry and for later turns.
            closed = [item for item in event.provider_items
                      if item.get("type") == "message" and item.get("role") == "assistant"]
            if closed and not retained_tools:
                append_assistant_history(context_builder, "", provider_items=closed, answer_source="retained")
                injected_messages = (context_builder._history[-1], *injected_messages)
            # A release build hides the first WebSocket reconnect. Discard
            # the uncommitted item even when there will be no public error.
            cancelled = stream_text.cancel_active_agent_message()
            if cancelled is not None:
                cancelled.data["finish_reason"] = "provider_retry"
                yield cancelled
            # Committed calls already drained their TokenCount along with
            # the tool results before entering this retry path.
            if not retained_tools and stream_state.rate_limits_updated:
                stream_state.rate_limits_updated = False
                yield context_builder.token_count_event()
            reason = ("stream closed before response.completed"
                      if raw["event_type"] == "eof_without_terminal" else diagnostic)
            disconnect_detail = f"stream disconnected before completion: {reason}"
            if retry_delay is None:
                # responses_retry.rs:169–176 returns the original error. Do
                # not turn the last attempt's incomplete delta into an answer.
                await turn_kernel.close_provider_attempt(
                    provider_attempt, status="failed", summary="Provider stream retries exhausted",
                    data=provider_failure_data,
                )
                async for update in degrade_and_finish(
                    state=state, ctx=context_builder, usage=turn_usage, stream_text=stream_text,
                    full_text="", pending_tool_calls=pending_tool_calls,
                    profile=RecoveryProfile.stream_interrupted(
                        failed_stopped_reason="api_error", error_message=disconnect_detail,
                        error_type="api", provider_error_type="response_disconnected", recoverable=False,
                    ),
                ):
                    yield update
                yield ProviderErrorEventResult("finish", stream_attempt, None, stream_recovery_attempted)
                return
        if retry_delay is not None:
            if switched_transport:
                yield AgentEvent.progress(
                    "WebSocket 重试已耗尽，改用 HTTPS 继续。",
                    stage="status", status="running", phase="recover", label="provider",
                    provider_state="reconnecting", id=progress_id or provider_progress_id(iteration_id_value),
                )
            if not connection_retry and server_delay is not None:
                retry_delay = server_delay
            await turn_kernel.close_provider_attempt(
                provider_attempt,
                status="failed",
                summary="Provider stream returned an error; retrying",
                data=provider_failure_data,
                project_progress=False,
            )
            effective_max_retries = max(
                0,
                int(
                    max_retries
                    if max_retries is not None
                    else total_attempts
                ),
            )
            if disconnect_detail:
                # core/src/responses_retry.rs:142–161 hides the first WS
                # reconnect in release builds, but announces each SSE retry.
                transport = (raw.get("request_summary") or {}).get("transport") or {}
                websocket = transport.get("mode") == "websocket"
                if not switched_transport and not connection_retry and (new_attempt > 1 or not websocket):
                    notification = AgentEvent.error(
                        f"Reconnecting... {new_attempt}/{effective_max_retries}",
                        error_type="response_stream_disconnected", recoverable=True,
                    )
                    notification.data["additional_details"] = disconnect_detail
                    yield notification
            retry_marker = (
                f"net{retry_state.connection_retries}"
                if connection_retry
                else str(new_attempt)
            )
            span_data = {
                "stream_attempt": new_attempt,
                "retry_attempt": None if connection_retry else new_attempt,
                "max_retries": None if connection_retry else effective_max_retries,
                "provider_error_type": classification.provider_error_type,
                "error_type": classification.error_type,
            }
            if connection_retry:
                span_data["connection_retry"] = True
                span_data["connection_retries"] = retry_state.connection_retries
            emit_runtime_span = getattr(turn_kernel, "emit_runtime_span", None)
            if emit_runtime_span is not None:
                await emit_runtime_span(
                    "recovery.retry.started",
                    span_id=(
                        f"recovery:{provider_attempt.span_id}:{retry_marker}"
                        if getattr(provider_attempt, "span_id", "")
                        else f"recovery:{iteration_id_value}:{retry_marker}"
                    ),
                    iteration_id=iteration_id_value,
                    phase="recovery",
                    status="running",
                    label="recovery",
                    summary=(
                        "Model transport unreachable; waiting for network"
                        if connection_retry
                        else "Model stream interrupted; retrying"
                    ),
                    data=span_data,
                )
            if connection_retry:
                yield provider_stream_error_progress(
                    "正在重连，等待网络恢复",
                    attempt=provider_attempt,
                    progress_id=progress_id or provider_progress_id(iteration_id_value),
                    detail=f"{diagnostic} · {retry_delay:.1f} 秒后重试",
                    retry_after_ms=max(0, int(round(retry_delay * 1000))),
                    error_message=diagnostic,
                    status_code=provider_failure_data.get("status_code"),
                    provider_error_code=provider_failure_data.get("provider_error_code", ""),
                )
            elif not switched_transport:
                attempt_label = (
                    f"第 {new_attempt}/{effective_max_retries} 次"
                    if effective_max_retries > 0
                    else f"第 {new_attempt} 次"
                )
                yield provider_stream_error_progress(
                    f"连接失败，正在重连（{attempt_label}）",
                    attempt=provider_attempt,
                    progress_id=progress_id or provider_progress_id(iteration_id_value),
                    detail=f"{diagnostic} · {retry_delay:.1f} 秒后重试",
                    retry_attempt=new_attempt,
                    max_retries=effective_max_retries,
                    retry_after_ms=max(0, int(round(retry_delay * 1000))),
                    error_message=diagnostic,
                    status_code=provider_failure_data.get("status_code"),
                    provider_error_code=provider_failure_data.get("provider_error_code", ""),
                )
            if classification.provider_error_type == "rate_limit":
                yield AgentEvent.rate_limit(
                    provider=str(raw.get("provider") or ""),
                    retry_after_seconds=retry_delay,
                    message="Provider rate limit reached; retrying after the requested delay.",
                )
            if close_stream is not None:
                await close_stream()
            # The retry policy/provider owns the delay. Do not add a local
            # random jitter layer: it makes the advertised Retry-After value
            # false and stacks a MiniCode-specific policy on top of provider
            # SDK behavior.
            wait_seconds, deadline_capped = budget_runtime.bounded_provider_timeout(retry_delay)
            if await wait_for_provider_retry(sleep_or_cancel, wait_seconds, cancel_event, turn_kernel, stream_state):
                yield ProviderErrorEventResult("rebuild_context", stream_attempt, None, stream_recovery_attempted)
                return
            if deadline_capped:
                raise PhaseDeadlineExceeded
            if switched_transport and getattr(stream_text, "project_commentary_as_message", False):
                # responses_retry.rs:120–139 waits out Retry-After before
                # reporting a transport switch. It is not another retry.
                message = f"Falling back from WebSockets to HTTPS transport. {disconnect_detail or terminal_diagnostic}"
                yield AgentEvent(type="system_notice", data={
                    "level": "warning", "message": message, "content": message,
                })
            yield ProviderErrorEventResult(
                action="retry",
                stream_attempt=new_attempt,
                retry_budget_boundary=None,
                stream_recovery_attempted=stream_recovery_attempted,
                injected_messages=injected_messages,
            )
            return

    if retained_tools:
        # The stream owner already drained and journaled these tools. A final
        # provider error must not replay their effects or become a final answer.
        _set_terminal_reason(state, terminal_reason_from_error_type(classification.error_type), status="failed")
        if provider_failure_data.get("provider_error_message"):
            yield provider_failure_detail_progress(str(provider_failure_data["provider_error_message"]),
                attempt=provider_attempt, progress_id=progress_id)
        yield AgentEvent.error(terminal_diagnostic, recoverable=not classification.fatal, error_type=classification.error_type,
            provider_error_type=classification.provider_error_type,
            error_code=str(raw.get("protocol_error_code") or raw.get("provider_error_code") or ""))
        yield ProviderErrorEventResult("finish", stream_attempt, None, stream_recovery_attempted)
        return

    if (
        not stream_recovery_attempted
        and not incomplete_tool_stream
        and not recoverable_content_filter
    ):
        recovered = await await_preflight(recover_withheld_error(
            error_controller=error_controller,
            classification=classification,
            error_content=event.content,
            state=state,
            ctx=context_builder,
        ), deadline=budget_runtime.active_phase_deadline(), cancel_event=cancel_event,
            run_context=turn_kernel.run_context, llm=context_builder._llm)
        if recovered:
            retry_boundary = budget_runtime.consume_retry(
                "error_withholding_recovery"
            )
            if retry_boundary is not None:
                logger.warning("%s", retry_boundary.detail)
                await turn_kernel.close_provider_attempt(
                    provider_attempt,
                    status="failed",
                    summary="Provider recovery budget exhausted",
                    data=provider_failure_data,
                )
                yield ProviderErrorEventResult(
                    action="finish",
                    stream_attempt=stream_attempt,
                    retry_budget_boundary=retry_boundary,
                    stream_recovery_attempted=stream_recovery_attempted,
                )
                return
            await turn_kernel.close_provider_attempt(
                provider_attempt,
                status="failed",
                summary="Provider request will be rebuilt for recovery",
                data=provider_failure_data,
                project_progress=False,
            )
            yield AgentEvent.progress(
                "正在调整请求上下文后重试",
                stage="status",
                status="running",
                id=progress_id or provider_progress_id(iteration_id_value),
                phase="recover",
                label="provider",
                detail=classification_input[:400],
                summary="Provider error recovery is rebuilding model context",
                retry_attempt=max(0, int(stream_attempt)),
                max_retries=max(
                    0,
                    int(max_retries if max_retries is not None else total_attempts),
                ),
                error_message=classification_input[:400],
                operation_id=progress_id,
                provider_state="reconnecting",
                visibility="debug",
            )
            yield ProviderErrorEventResult(
                action="rebuild_context",
                stream_attempt=stream_attempt,
                retry_budget_boundary=None,
                stream_recovery_attempted=True,
            )
            return

    await turn_kernel.close_provider_attempt(
        provider_attempt,
        status="failed",
        summary="Provider stream returned an error",
        data=provider_failure_data,
    )
    if provider_failure_data.get("provider_error_message"):
        yield provider_failure_detail_progress(str(provider_failure_data["provider_error_message"]),
            attempt=provider_attempt, progress_id=progress_id or provider_progress_id(iteration_id_value))
    async for recovery_event in degrade_and_finish(
        state=state,
        ctx=context_builder,
        usage=turn_usage,
        stream_text=stream_text,
        full_text=stream_text.pending_recovery_text(scrub_thinking_tags),
        pending_tool_calls=pending_tool_calls,
        profile=RecoveryProfile.stream_interrupted(
            failed_stopped_reason=(
                "incomplete_tool_stream"
                if incomplete_tool_stream
                else terminal_reason_from_error_type(classification.error_type)
                if classification.fatal
                else "api_error"
            ),
            error_message=(
                "模型开始生成工具调用，但工具参数流没有完整结束。请重试本轮请求。"
                if incomplete_tool_stream
                else terminal_diagnostic
            ),
            error_type=(
                "incomplete_tool_stream"
                if incomplete_tool_stream
                else classification.error_type
            ),
            recoverable=True if incomplete_tool_stream else not classification.fatal,
            provider_error_type=classification.provider_error_type,
            saw_partial_tool_call=stream_state.saw_partial_tool_call,
            error_code=str(raw.get("protocol_error_code") or raw.get("provider_error_code") or ""),
        ),
    ):
        yield recovery_event
    yield ProviderErrorEventResult(
        action="finish",
        stream_attempt=stream_attempt,
        retry_budget_boundary=None,
        stream_recovery_attempted=stream_recovery_attempted,
    )


@dataclass(frozen=True)
class ProviderErrorBranchResult:
    """How the caller continues after an error-action provider dispatch."""

    action: str
    stream_attempt: int
    retry_budget_boundary: Any
    stream_recovery_attempted: bool
    usage: Any
    llm: Any = None
    injected_messages: tuple[Any, ...] = ()


async def run_provider_error_branch(
    event: Any,
    *,
    llm: Any,
    tool_context: Any,
    state: Any,
    context_builder: Any,
    turn_kernel: Any,
    provider_attempt: Any,
    stream_state: Any,
    stream_text: Any,
    pending_tool_calls: Any,
    usage: Any,
    turn_usage: Any,
    stream_retry_policy: Any,
    stream_attempt: int,
    stream_recovery_attempted: bool,
    budget_runtime: Any,
    error_controller: Any,
    iteration_id_value: str,
    max_retries: int,
    degrade_and_finish: Any,
    recover_withheld_error: Any,
    query_source: str,
    retry_state: Any,
    progress_id: str,
    close_stream: Any,
    tool_tracker: Any,
    refresh_auth: Any,
    connection_retries_enabled: bool,
) -> AsyncIterator[Any]:
    """Run the error-action retry ladder and report how the caller continues."""
    error_result = None
    async for error_update in handle_provider_error_event(
        event, state=state, context_builder=context_builder, turn_kernel=turn_kernel,
        provider_attempt=provider_attempt, stream_state=stream_state, stream_text=stream_text,
        pending_tool_calls=pending_tool_calls, usage=usage, turn_usage=turn_usage,
        stream_retry_policy=stream_retry_policy, stream_attempt=stream_attempt,
        stream_recovery_attempted=stream_recovery_attempted, budget_runtime=budget_runtime,
        error_controller=error_controller, iteration_id_value=iteration_id_value, max_retries=max_retries,
        cancel_event=tool_context.cancel_event, degrade_and_finish=degrade_and_finish,
        recover_withheld_error=recover_withheld_error, query_source=query_source, retry_state=retry_state,
        progress_id=progress_id, close_stream=close_stream,
        switch_transport=getattr(llm, "try_fallback_transport", lambda: False),
        refresh_auth=refresh_auth,
        connection_retries_enabled=connection_retries_enabled,
    ):
        if isinstance(error_update, ProviderErrorEventResult):
            error_result = error_update
        else:
            yield error_update
    if error_result is None:
        raise RuntimeError("provider error handler returned without a result")
    stream_attempt = error_result.stream_attempt
    retry_budget_boundary = error_result.retry_budget_boundary
    stream_recovery_attempted = error_result.stream_recovery_attempted
    if error_result.action == "retry":
        llm = getattr(tool_context, "llm", llm)
        retry_reset = None
        async for reset_update in reset_for_provider_retry(
            stream_text=stream_text,
            stream_state=stream_state,
            tool_tracker=tool_tracker,
            retained_response=desktop_response_failure(stream_text, event.raw),
        ):
            if isinstance(reset_update, ProviderRetryReset):
                retry_reset = reset_update
            else:
                yield reset_update
        if retry_reset is None:
            raise RuntimeError("provider retry reset returned without a result")
        usage = retry_reset.usage
    yield ProviderErrorBranchResult(action=error_result.action, stream_attempt=stream_attempt,
        retry_budget_boundary=retry_budget_boundary,
        stream_recovery_attempted=stream_recovery_attempted, usage=usage, llm=llm,
        injected_messages=error_result.injected_messages)
    return

