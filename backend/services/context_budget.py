from __future__ import annotations

import logging
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any
from uuid import uuid4

from backend.agent.context import CompactionNoopError, ContextBuilder
from backend.agent.compaction import CompactionPhase
from backend.agent.context_ledger import ContextLedger
from backend.agent.message import AgentEvent
from backend.agent.state import AgentState
from backend.config import TokenBudget
from backend.llm.base import LLMMessage
from backend.hooks.manager import HookEvent
from backend.agent.context_compaction_hooks import (
    context_compaction_hook_events, run_context_compaction_hook, stop_context_compaction,
)

logger = logging.getLogger(__name__)


def build_context_budget_snapshot(session: Any, builder: ContextBuilder) -> dict[str, Any]:
    """Build the same authoritative budget projection for every compact path."""
    state = session.last_agent_state
    if state is None:
        state = AgentState(user_message="")
    tool_schemas = session.tool_registry.get_schemas(
        permission_checker=session.permission_checker,
        permission_context=session.permission_context,
    )
    return builder.get_budget_snapshot(state=state, tool_schemas=tool_schemas)

async def manage_context_budget(
    ctx: ContextBuilder,
    state: AgentState,
    budget: TokenBudget,
    tool_schemas: list[dict[str, Any]],
    *,
    messages: list[LLMMessage] | None = None,
    request_metadata: dict[str, Any] | None = None,
    phase: CompactionPhase = "mid_turn",
    before_compact: Callable[[], Awaitable[int]] | None = None,
) -> AsyncIterator[AgentEvent]:
    """Run automatic compaction at the active model's window boundary.

    A bounded circuit breaker stops repeated failed compactions after three
    consecutive attempts.
    After 3 consecutive compaction failures we stop auto-compacting and let
    the turn terminate with a budget_exceeded error so the user can /clear.
    Without this guard a context that cannot be reduced below the threshold
    will loop indefinitely, burning API calls.
    """
    if ctx.auto_compaction_disabled:
        return
    request_args = {"messages": messages} if messages is not None else {}
    if ctx.token_budget_enabled:
        if ctx.needs_compaction(state, tool_schemas=tool_schemas, **request_args):
            from backend.agent.token_budget_runtime import run_context_window_compaction
            async for event in run_context_window_compaction(ctx, state):
                yield event
        return
    status = ctx.context_window_status(state, tool_schemas=tool_schemas, **request_args)
    prepared = (ctx._async_compaction is not None
        and ctx._async_compaction.ready(ctx, ctx._async_compaction_execution))
    if not prepared and not status["token_limit_reached"]:
        return

    # Consecutive-failure circuit breaker: three failed attempts open it.
    MAX_CONSECUTIVE_FAILURES = 3
    if ctx.consecutive_autocompact_failures >= MAX_CONSECUTIVE_FAILURES:
        logger.warning(
            "Auto-compact circuit breaker: %d consecutive failures; "
            "stopping auto-compaction. Use /clear to reset.",
            ctx.consecutive_autocompact_failures,
        )
        state.stopped_reason = "budget_exceeded"
        yield AgentEvent.error(
            message=(
                "上下文持续超出窗口，自动压缩已停止。请使用 /clear 清除对话后继续。"
            ),
            recoverable=True,
            error_type="budget",
            error_code="autocompact_circuit_open",
        )
        return

    # Include durable child results in the foreground summary only after
    # checking the settled window. A prepared candidate owns a frozen prefix.
    if before_compact is not None and not prepared:
        await before_compact()
    async for event in _run_normal_compaction(
        ctx,
        state,
        tool_schemas,
        request_metadata=request_metadata,
        phase=phase,
    ):
        yield event


async def run_post_turn_compaction(
    ctx: ContextBuilder,
    state: AgentState,
    tool_schemas: list[dict[str, Any]],
    *,
    request_metadata: dict[str, Any] | None = None,
    turn_kernel: Any = None,
    cancel_event: Any = None,
) -> AsyncIterator[AgentEvent]:
    """Consume ``model_post_turn_compact_threshold_percent`` after a completed answer.

    Mirrors ``codex-rs/core/src/session/turn.rs:866-912``:
    - Applies only to summarizing compaction (TokenBudget keeps its rollover policy).
    - Requires a positive ``model_post_turn_compact_threshold_percent``, no pending
      follow-up input, and no cancellation.
    - Runs foreground compaction or adopts a ready async candidate when the turn-end
      threshold is reached (or a ready candidate exists).
    - Preserves the already-completed answer if post-turn compaction fails.
    """
    if ctx.token_budget_enabled or ctx.auto_compaction_disabled:
        return
    if getattr(ctx._model_context_window_config, "model_post_turn_compact_threshold_percent", 0) <= 0:
        return
    if cancel_event is not None and callable(getattr(cancel_event, "is_set", None)) and cancel_event.is_set():
        return
    if getattr(state, "stopped_reason", None):
        return
    if turn_kernel is not None:
        has_pending = getattr(turn_kernel, "has_pending_input", None)
        if callable(has_pending):
            if has_pending():
                return
        else:
            queue = getattr(turn_kernel, "_turn_input_queue", None)
            if queue is not None and (
                (callable(getattr(queue, "pending_count", None)) and queue.pending_count() > 0)
                or (
                    callable(getattr(queue, "has_message_board_notifications", None))
                    and queue.has_message_board_notifications()
                )
            ):
                return
    status = ctx.context_window_status(state, tool_schemas=tool_schemas)
    foreground_due = bool(status.get("turn_end_compaction_threshold_reached"))
    ready_candidate = (
        ctx._async_compaction is not None
        and ctx._async_compaction.ready(ctx, ctx._async_compaction_execution)
    )
    if not foreground_due and not ready_candidate:
        return
    MAX_CONSECUTIVE_FAILURES = 3
    if ctx.consecutive_autocompact_failures >= MAX_CONSECUTIVE_FAILURES:
        logger.warning(
            "Post-turn auto-compact skipped: circuit breaker open (%d consecutive failures); preserving completed turn.",
            ctx.consecutive_autocompact_failures,
        )
        return
    async for event in _run_normal_compaction(
        ctx,
        state,
        tool_schemas,
        request_metadata=request_metadata,
        preserve_completed_turn=True,
    ):
        yield event


async def _run_normal_compaction(
    ctx: ContextBuilder,
    state: AgentState,
    tool_schemas: list[dict[str, Any]],
    *,
    request_metadata: dict[str, Any] | None = None,
    preserve_completed_turn: bool = False,
    phase: CompactionPhase = "mid_turn",
) -> AsyncIterator[AgentEvent]:
    before_ledger = context_ledger_snapshot(ctx)
    pre_compact_result = await run_context_compaction_hook(ctx, HookEvent.PRE_COMPACT, trigger="auto")
    for event in context_compaction_hook_events(pre_compact_result):
        yield event
    if pre_compact_result is not None and pre_compact_result.prevent_continuation:
        stop_context_compaction(state)
        return
    compaction_id = f"compact_{uuid4().hex[:8]}"
    started_at = int(time.time() * 1_000)
    yield AgentEvent(
        "item.started",
        {
            "item": {
                "id": compaction_id,
                "type": "context_compaction",
                "source": "automatic",
                "status": "in_progress",
                "started_at": started_at,
            }
        },
    )
    try:
        summary = await ctx.compact(
            focus=None,
            restore_state=state,
            tool_schemas=tool_schemas,
            request_metadata=request_metadata,
            phase="post_turn" if preserve_completed_turn else phase,
        )
    except CompactionNoopError as exc:
        # No eligible history was removed and no summarizer request failed.
        logger.info("Automatic compaction made no change: %s", exc)
        yield AgentEvent(
            "item.completed",
            {
                "item": {
                    "id": compaction_id,
                    "type": "context_compaction",
                    "source": "automatic",
                    "status": "completed",
                    "started_at": started_at,
                    "finished_at": int(time.time() * 1_000),
                }
            },
        )
        return
    except Exception as exc:
        logger.warning(
            "Post-turn compaction failed; preserving the completed turn: %s"
            if preserve_completed_turn
            else "Compaction failed: %s",
            exc,
        )
        # Feed the circuit breaker in manage_context_budget.
        ctx.record_autocompact_failure()
        if phase == "pre_turn":
            # session/turn.rs::run_pre_sampling_compact terminates with the
            # provider failure. There is no completed compaction or budget
            # retry to persist. Input admission publishes this error last.
            from backend.agent.turn_kernel import _set_terminal_reason
            from backend.llm.errors import sanitize_llm_error_message

            _set_terminal_reason(state, "api_error", status="failed")
            detail = sanitize_llm_error_message(exc, include_provider_details=False)
            if getattr(ctx._llm, "remote_compaction_v2", False):
                detail = f"Error running remote compact task: {detail}"
            yield AgentEvent.error(detail, recoverable=False)
            return
        if not preserve_completed_turn:
            state.stopped_reason = "budget_exceeded"
        yield AgentEvent(
            "item.completed",
            {
                "item": {
                    "id": compaction_id,
                    "type": "context_compaction",
                    "source": "automatic",
                    "status": "failed",
                    "started_at": started_at,
                    "finished_at": int(time.time() * 1_000),
                }
            },
        )
        if not preserve_completed_turn:
            yield AgentEvent.error(
                message="上下文压缩失败。请重试或使用 /clear。",
                recoverable=True,
                error_type="budget",
            )
        else:
            err_code = str(getattr(exc, "code", "") or getattr(exc, "error_code", "") or "").lower()
            err_text = str(exc).lower()
            if "usage_limit" in err_code or "usage_limit_exceeded" in err_text or "usage limit" in err_text:
                yield AgentEvent.error(
                    message=str(exc) or "Usage limit exceeded during post-turn compaction.",
                    recoverable=False,
                    error_type="rate_limit",
                    error_code="usage_limit_exceeded",
                )
        return
    # Successful compaction resets the breaker.
    ctx.reset_autocompact_failures()
    logger.info("Compaction done: %s", summary[:80] if summary else "(empty)")
    yield build_context_compacted_event(
        summary,
        before_ledger,
        context_ledger_snapshot(ctx),
        compaction_item_id=compaction_id,
        source="automatic",
    )
    yield AgentEvent(
        "item.completed",
        {
            "item": {
                "id": compaction_id,
                "type": "context_compaction",
                "source": "automatic",
                "status": "completed",
                "started_at": started_at,
                "finished_at": int(time.time() * 1_000),
            }
        },
    )
    post_compact_result = await run_context_compaction_hook(ctx, HookEvent.POST_COMPACT, trigger="auto")
    for event in context_compaction_hook_events(post_compact_result):
        yield event
    if post_compact_result is not None and post_compact_result.prevent_continuation:
        stop_context_compaction(state)
        return
    if ctx.needs_compaction(state, tool_schemas=tool_schemas):
        # The local estimate can still sit above the trigger after a successful
        # compaction (tool schemas are over-counted by roughly a tenth), while
        # the provider accepts the same prompt. The provider is the only
        # authority on fit: send the request and let a real prompt-too-long
        # response drive the reactive recovery instead of failing the turn on
        # arithmetic.
        logger.info(
            "Context estimate still above the compaction trigger after compaction; "
            "proceeding and letting the provider decide"
        )


def context_ledger_snapshot(ctx: ContextBuilder) -> ContextLedger:
    return ctx.context_ledger()


def build_context_compacted_event(
    summary: str,
    before_ledger: ContextLedger,
    after_ledger: ContextLedger,
    *,
    compaction_item_id: str | None = None,
    source: str | None = None,
) -> AgentEvent:
    def boundary_tokens(ledger: ContextLedger) -> int:
        """Use provider usage when known, otherwise the post-change estimate.

        Compaction invalidates the previous provider-observed prompt size, so a
        freshly compacted ledger intentionally reports ``actual_tokens == 0``
        until the next model request. The boundary still needs a useful
        before/after value rather than displaying zero for every compaction.
        """

        actual = int(ledger.get("actual_tokens", 0) or 0)
        if actual > 0:
            return actual
        return max(0, int(ledger.get("estimated_tokens", 0) or 0))

    retained_categories = [
        str(entry.get("category"))
        for entry in after_ledger.get("entries", [])
        if isinstance(entry, dict)
        and entry.get("category")
        and any(
            int(entry.get(key, 0) or 0) > 0
            for key in ("estimated_tokens", "item_count", "source_count")
        )
    ]
    event = AgentEvent.context_compacted(
        summary=summary,
        before_tokens=boundary_tokens(before_ledger),
        after_tokens=boundary_tokens(after_ledger),
        retained_categories=retained_categories,
        ledger=after_ledger,
    )
    if compaction_item_id:
        event.data["compaction_item_id"] = compaction_item_id
    if source:
        event.data["source"] = source
    return event
