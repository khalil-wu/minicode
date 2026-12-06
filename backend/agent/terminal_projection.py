"""Typed internal terminal intent projected only by the outer agent loop."""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from typing import Any, Callable

from backend.atomic_io import await_task_despite_cancellation

logger = logging.getLogger(__name__)

from backend.agent.message import AgentEvent
from backend.agent.run_context import is_turn_suspension_cancel
from backend.agent.turn_kernel import PermissionContextRefreshError, _set_terminal_reason
from backend.llm.base import UsageInfo
from backend.llm.native_compaction import NativeContextCompatibilityError
from backend.sandbox.runner import SandboxUnavailableError


def _snapshot_usage(usage: UsageInfo) -> UsageInfo:
    return UsageInfo(
        input_tokens=usage.input_tokens,
        output_tokens=usage.output_tokens,
        cache_creation_input_tokens=usage.cache_creation_input_tokens,
        cache_read_input_tokens=usage.cache_read_input_tokens,
        cache_deleted_input_tokens=usage.cache_deleted_input_tokens,
        reasoning_output_tokens=usage.reasoning_output_tokens,
        input_includes_cache_read=usage.input_includes_cache_read,
        input_includes_cache_write=usage.input_includes_cache_write,
        ordinary_input_tokens=usage.ordinary_input_tokens,
        prompt_cache_total_tokens=usage.prompt_cache_total_tokens,
        cost_usd=usage.cost_usd,
    )


@dataclass(frozen=True, slots=True)
class TurnTerminalProjection:
    """Terminal evidence awaiting checkpoint finalization and durable commit."""

    usage: UsageInfo
    status: str
    reason: str = ""
    provider_raw: dict[str, Any] | None = None

    @classmethod
    def from_usage(
        cls,
        usage: UsageInfo,
        *,
        status: str,
        reason: str = "",
        provider_raw: dict[str, Any] | None = None,
    ) -> "TurnTerminalProjection":
        return cls(
            usage=_snapshot_usage(usage),
            status=str(status or "completed"),
            reason=str(reason or ""),
            provider_raw=(dict(provider_raw) if provider_raw else None),
        )

    def to_event(
        self,
        *,
        status: str,
        reason: str,
        checkpoint: dict[str, Any] | None = None,
    ) -> AgentEvent:
        usage = self.usage
        event = AgentEvent.done(
            input_tokens=usage.input_tokens,
            output_tokens=usage.output_tokens,
            cache_creation_input_tokens=usage.cache_creation_input_tokens,
            cache_read_input_tokens=usage.cache_read_input_tokens,
            cache_deleted_input_tokens=usage.cache_deleted_input_tokens,
            reasoning_output_tokens=usage.reasoning_output_tokens,
            cost_usd=usage.cost_usd,
            input_includes_cache_read=usage.input_includes_cache_read,
            input_includes_cache_write=usage.input_includes_cache_write,
            ordinary_input_tokens=usage.normalized_ordinary_input_tokens,
            prompt_cache_total_tokens=usage.normalized_prompt_cache_total_tokens,
            provider_raw=self.provider_raw,
            status=status,
            reason=reason,
        )
        if checkpoint is not None:
            event.data["checkpoint"] = dict(checkpoint)
        return event


def terminal_done_event(
    turn_ctx: Any,
    *,
    status: str,
    reason: str = "",
) -> AgentEvent:
    """Build a terminal done event that preserves settled usage or marks it unreported."""
    turn_usage = getattr(
        getattr(getattr(turn_ctx, "run_context", None), "llm_turn_context", None),
        "usage",
        None,
    )
    has_settled_usage = turn_usage is not None and (
        turn_usage.input_tokens > 0
        or turn_usage.output_tokens > 0
        or turn_usage.cache_read_input_tokens > 0
        or turn_usage.cache_creation_input_tokens > 0
        or turn_usage.cache_deleted_input_tokens > 0
        or turn_usage.reasoning_output_tokens > 0
        or getattr(turn_usage, "normalized_ordinary_input_tokens", 0) > 0
        or getattr(turn_usage, "normalized_prompt_cache_total_tokens", 0) > 0
        or turn_usage.cost_usd is not None
    )
    if has_settled_usage:
        return TurnTerminalProjection.from_usage(
            turn_usage,
            status=status,
            reason=reason,
        ).to_event(status=status, reason=reason)
    return AgentEvent.done(
        status=status,
        reason=reason,
        usage_reported=False,
    )


def terminal_failure_event(exc: Exception) -> tuple[str, AgentEvent]:
    """Project an execution failure without changing its terminal authority."""
    recoverable = isinstance(exc, (PermissionContextRefreshError, SandboxUnavailableError, NativeContextCompatibilityError))
    if isinstance(exc, SandboxUnavailableError):
        reason, error_type, error_code = "sandbox_unavailable", "permission", "sandbox.unavailable"
        message = "当前任务要求的命令沙箱不可用。请配置满足当前策略的隔离后端后重试；权限未被降级，已有执行结果请查看记录。"
    elif isinstance(exc, NativeContextCompatibilityError):
        reason, error_type, error_code = "provider_capability", "provider_capability", exc.code
        message = str(exc)
    elif isinstance(exc, PermissionContextRefreshError):
        reason, error_type, error_code = "runtime_error", "permission", "permission_context_refresh_failed"
        message = str(exc)
    else:
        reason, error_type, error_code = "runtime_error", "agent_loop", "agent_loop.runtime_error"
        message = "MiniCode agent loop failed unexpectedly."
    return reason, AgentEvent.error(message, recoverable=recoverable, error_type=error_type, error_code=error_code)


def terminal_status_and_reason(
    *,
    state: Any,
    terminal_projection: TurnTerminalProjection | None,
) -> tuple[str, str]:
    """Resolve the one public terminal status/reason pair for a turn."""
    status = str(
        state.terminal_status
        or (
            terminal_projection.status
            if terminal_projection is not None
            else "completed"
        )
    )
    reason = str(
        state.stopped_reason
        or (
            terminal_projection.reason
            if terminal_projection is not None
            else ""
        )
    )
    return status, "" if reason == "completed" else reason


async def finish_loop_resources(state: Any, run_context: Any) -> None:
    """Release the loop's code resources after its terminal boundary settles."""
    if run_context is None:
        return
    terminal_status = getattr(state, "terminal_status", "") if state is not None else ""
    stopped_reason = getattr(state, "stopped_reason", "") if state is not None else ""
    if terminal_status != "completed" and (
        stopped_reason in {"user_interrupted", "interrupted", "user_regenerated"}
        or getattr(run_context, "cancel_reason", "") in {"user_interrupted", "user_regenerated"}
    ) and getattr(run_context, "code_store", None) is not None:
        await await_task_despite_cancellation(asyncio.ensure_future(run_context.code_store.interrupt_active_cells()))
    if getattr(run_context, "code_execution", None) is not None:
        if terminal_status == "completed":
            run_context.code_execution.finish_turn()
        else:
            await await_task_despite_cancellation(asyncio.ensure_future(run_context.code_execution.aclose()))


async def terminal_boundary_events(
    *,
    turn_kernel: Any,
    session_id: str,
    user_message: str,
    state: Any,
    context_builder: Any,
    usage: UsageInfo,
    terminal_projection: TurnTerminalProjection | None,
    status: str,
    reason: str,
) -> list[AgentEvent]:
    """Finalize checkpoint evidence and build the one loop terminal boundary."""
    from backend.async_cleanup import to_thread_cancel_safe

    code_execution = turn_kernel.run_context.code_execution
    code_store = getattr(turn_kernel.run_context, "code_store", None)
    is_user_interrupt = status == "cancelled" and (
        reason in {"user_interrupted", "interrupted", "user_regenerated"}
        or getattr(turn_kernel.run_context, "cancel_reason", "") in {"user_interrupted", "user_regenerated"}
    )
    if is_user_interrupt and code_store is not None:
        await await_task_despite_cancellation(asyncio.ensure_future(code_store.interrupt_active_cells()))
    if code_execution is not None and status != "completed":
        try:
            await await_task_despite_cancellation(asyncio.ensure_future(code_execution.aclose()))
        except Exception:
            logger.warning("Failed while closing code execution runtime at terminal boundary", exc_info=True)

    checkpoint_status = await to_thread_cancel_safe(turn_kernel.finalize_checkpoint,
        session_id=session_id,
        user_message=user_message,
        state=state,
        context_builder=context_builder,
        defer_completed_clear=True,
        flush_trace=(status != "completed"),
    )
    if status == "completed" and checkpoint_status == "save_failed":
        # Only a completed turn borrows the retained-checkpoint failure as its
        # terminal authority, as query_terminal does. A turn that already
        # failed, timed out, ran out of budget or was cancelled keeps its own
        # status and reason; the save failure stays durable evidence in the
        # checkpoint payload below.
        downgraded_reply = bool(str(getattr(state, "reply", "") or "").strip())
        status = "partial" if downgraded_reply else "failed"
        reason = "checkpoint_save_failed"
        _set_terminal_reason(state, reason, status=status)
        turn_kernel._flush_turn_critical_path_trace(session_id=session_id, state=state)
    checkpoint = turn_kernel.checkpoint_evidence()
    events: list[AgentEvent] = []
    events.append(
        AgentEvent(
            type="agent.terminal.intent",
            data={"status": status, "reason": reason, "checkpoint": checkpoint},
        )
    )
    projection = terminal_projection or TurnTerminalProjection.from_usage(
        usage,
        status=status,
        reason=reason,
    )
    events.append(
        projection.to_event(
            status=status,
            reason=reason,
            checkpoint=checkpoint,
        )
    )
    return events


async def close_terminal_boundary(
    *,
    turn_kernel: Any,
    run_context: Any,
    session_id: str,
    user_message: str,
    state: Any,
    context_builder: Any,
    stream_text: Any,
    scrub_text: Callable[[str], str],
) -> None:
    """Persist the resumable boundary when the query consumer closes."""
    if turn_kernel.completion_emitted or turn_kernel.suspended:
        return
    from backend.async_cleanup import to_thread_cancel_safe

    if is_turn_suspension_cancel(run_context):
        await to_thread_cancel_safe(
            turn_kernel.suspend,
            session_id=session_id,
            user_message=user_message,
            context_builder=context_builder,
            stream_text=stream_text,
            reason=str(getattr(run_context, "cancel_reason", "") or "").strip() or "session_shutdown",
        )
        turn_kernel._flush_turn_critical_path_trace(session_id=session_id, state=state)
        return

    # Closing a query iterator is also an interruption. Resource cleanup alone
    # leaves unmatched tool calls in the next prompt.
    turn_kernel.interrupt(
        context_builder=context_builder,
        stream_text=stream_text,
        scrub_text=scrub_text,
    )
    await to_thread_cancel_safe(
        turn_kernel.finalize_checkpoint,
        session_id=session_id,
        user_message=user_message,
        state=state,
        context_builder=context_builder,
    )


async def settle_loop_cancellation(
    *,
    turn_kernel: Any,
    run_context: Any,
    session_id: str,
    user_message: str,
    context_builder: Any,
    stream_text: Any,
    scrub_text: Callable[[str], str],
) -> tuple[bool, list[AgentEvent]]:
    """Suspend or interrupt an active turn on cancellation; returns ``(suspended, events)``."""
    if is_turn_suspension_cancel(run_context):
        from backend.async_cleanup import to_thread_cancel_safe

        await to_thread_cancel_safe(
            turn_kernel.suspend,
            session_id=session_id,
            user_message=user_message,
            context_builder=context_builder,
            stream_text=stream_text,
            reason=str(getattr(run_context, "cancel_reason", "") or "").strip() or "session_shutdown",
        )
        return True, []
    events = list(
        turn_kernel.interrupt(
            context_builder=context_builder,
            stream_text=stream_text,
            scrub_text=scrub_text,
        )
    )
    return False, events


async def settle_loop_failure(
    exc: Exception,
    *,
    turn_kernel: Any,
    session_id: str,
    user_message: str,
    state: Any,
    context_builder: Any,
    usage: UsageInfo,
    terminal_projection: TurnTerminalProjection | None,
) -> list[AgentEvent]:
    """Log an unhandled loop failure and emit canonical terminal failure events."""
    reason, failure_event = terminal_failure_event(exc)
    if failure_event.data["recoverable"]:
        logger.warning("Stopping turn after execution authority or provider context failure: %s", exc)
    else:
        logger.exception("Unhandled MiniCode agent-loop failure")
    if turn_kernel.completion_emitted:
        return []
    _set_terminal_reason(state, reason, status="failed")
    boundary = await terminal_boundary_events(
        turn_kernel=turn_kernel,
        session_id=session_id,
        user_message=user_message,
        state=state,
        context_builder=context_builder,
        usage=usage,
        terminal_projection=terminal_projection,
        status="failed",
        reason=reason,
    )
    return [failure_event, *boundary]
