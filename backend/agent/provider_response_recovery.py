"""Post-stream terminal handling before final answer or tool execution."""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass
from functools import partial
from typing import Any, Literal

from backend.agent.loop_preflight import run_stop_failure_hook
from backend.agent.loop_runtime_helpers import is_max_output_finish_reason
from backend.agent.loop_process_events import model_process_text_event
from backend.agent.max_output_recovery import recover_max_output
from backend.agent.message import AgentEvent
from backend.agent.provider_protocol import usage_terminal_projection
from backend.agent.response_utils import append_assistant_history
from backend.agent.turn_kernel import _set_terminal_reason
from backend.agent.terminal_projection import TurnTerminalProjection
from backend.agent.tool_events import abandoned_tool_announcement_events, cancelled_pending_tool_events


PostStreamAction = Literal["proceed", "retry", "terminate"]


@dataclass(frozen=True, slots=True)
class PostStreamRecoveryResult:
    action: PostStreamAction
    tool_batch_count: int
    degraded_reason: str


_PROVIDER_CONTINUATION_RECOVERY_LIMIT = 8
_PROVIDER_CONTINUATION_ERROR = (
    "The provider repeatedly stopped for a managed continuation and the "
    "bounded recovery limit was exhausted."
)


async def recover_provider_response(
    *,
    state: Any,
    stream_state: Any,
    stream_text: Any,
    tool_tracker: Any,
    context_builder: Any,
    budget_runtime: Any,
    turn_usage: Any,
    finish_reason: str,
    scrub_text: Any,
    tool_batch_count: int,
    degraded_reason: str,
) -> AsyncIterator[AgentEvent | TurnTerminalProjection | PostStreamRecoveryResult]:
    pending_tool_calls = stream_state.tool_calls
    normalized_finish_reason = str(finish_reason or "").strip().lower()

    if getattr(stream_state, "committed_tool_ids", ()):
        # Closed provider items have already crossed the execution boundary.
        # Retain them on truncation/error and discard only the uncommitted tail.
        stream_state.replace_tool_calls([call for call in pending_tool_calls if call.id in stream_state.committed_tool_ids])
        for abandoned in abandoned_tool_announcement_events(stream_state, iteration_id=stream_text.iteration_id):
            yield abandoned
        yield PostStreamRecoveryResult("proceed", tool_batch_count, degraded_reason)
        return

    # A truncated or cut stream can leave an announced tool block with no
    # arguments. Nothing else will ever close it, so settle it here before any
    # branch decides to retry, terminate or proceed.
    for abandoned in abandoned_tool_announcement_events(
        stream_state,
        iteration_id=str(getattr(stream_text, "iteration_id", "") or ""),
    ):
        yield abandoned

    if normalized_finish_reason in {"pause_turn", "compaction"}:
        for cancelled in cancelled_pending_tool_events(
            stream_state, tool_tracker, iteration_id=stream_text.iteration_id,
            reason="provider_retry",
        ):
            yield cancelled
        # Anthropic requires the complete assistant content to be submitted
        # back unchanged. A visible-text-only continuation would lose hosted
        # server tool/result blocks and thinking signatures, so fail closed if
        # the adapter did not retain the native assistant item.
        replay_items = [
            dict(item)
            for item in stream_state.response_items
            if isinstance(item, dict)
            and str(item.get("type") or "") == "anthropic_message"
            and isinstance(item.get("content"), list)
        ]
        if not replay_items:
            tool_tracker.cancel_remaining()
            yield AgentEvent.error(
                message=(
                    f"The provider returned stop_reason={normalized_finish_reason} "
                    "without a replayable "
                    "assistant content item; the turn was not continued."
                ),
                recoverable=True,
                error_type="provider_protocol",
                error_code=(f"{normalized_finish_reason}_missing_provider_state"),
            )
            _set_terminal_reason(state, "provider_protocol", status="failed")
            yield usage_terminal_projection(
                turn_usage,
                status="failed",
                reason=f"{normalized_finish_reason}_missing_provider_state",
            )
            yield PostStreamRecoveryResult(
                "terminate", tool_batch_count, degraded_reason
            )
            return

        tool_tracker.cancel_remaining()
        recovery_count = int(
            getattr(state, "provider_continuation_recovery_count", 0) or 0
        )
        if recovery_count < _PROVIDER_CONTINUATION_RECOVERY_LIMIT:
            retry_reason = f"provider_{normalized_finish_reason}"
            boundary = budget_runtime.consume_retry(retry_reason)
            if boundary is None:
                intermediate_text = stream_text.pending_recovery_text(scrub_text)
                if intermediate_text.strip():
                    completed = stream_text.complete_active_agent_message(
                        intermediate_text,
                        source="commentary",
                        status="completed",
                        finish_reason=normalized_finish_reason,
                    )
                    if completed is not None:
                        yield completed
                    else:
                        process_event = model_process_text_event(
                            intermediate_text,
                            [],
                            iteration_id=stream_text.iteration_id,
                            source="provider_continuation",
                            status="completed",
                        )
                        if process_event is not None:
                            yield process_event
                elif getattr(stream_text, "agent_message_started", False):
                    completed = stream_text.complete_active_agent_message(
                        intermediate_text,
                        source=getattr(stream_text, "active_agent_message_source", "") or "commentary",
                        status="completed",
                        finish_reason=normalized_finish_reason,
                    )
                    if completed is not None:
                        yield completed
                append_assistant_history(
                    context_builder,
                    intermediate_text,
                    phase="commentary",
                    provider_items=replay_items,
                    answer_source="retained",
                )
                state.provider_continuation_recovery_count = recovery_count + 1
                state.mark_transition(
                    retry_reason,
                    attempt=state.provider_continuation_recovery_count,
                )
                stream_text.reset_for_retry()
                stream_text.saw_final_answer_phase = False
                yield PostStreamRecoveryResult(
                    "retry", tool_batch_count, degraded_reason
                )
                return

        if getattr(stream_text, "agent_message_started", False):
            completed = stream_text.complete_active_agent_message(
                getattr(stream_text, "active_agent_message_text", ""),
                source=getattr(stream_text, "active_agent_message_source", "") or "partial",
                status="partial",
                finish_reason=normalized_finish_reason,
            )
            if completed is not None:
                yield completed
        await run_stop_failure_hook(
            normalized_finish_reason,
            error_details=_PROVIDER_CONTINUATION_ERROR,
            last_assistant_message=stream_text.pending_recovery_text(scrub_text),
            hook_manager=context_builder.hook_manager,
        )
        yield AgentEvent.error(
            message=_PROVIDER_CONTINUATION_ERROR,
            recoverable=True,
            error_type="provider_continuation",
        )
        _set_terminal_reason(state, "provider_continuation", status="failed")
        yield usage_terminal_projection(
            turn_usage,
            status="failed",
            reason="provider_continuation",
        )
        yield PostStreamRecoveryResult("terminate", tool_batch_count, degraded_reason)
        return

    # Pi treats every tool call in an output-truncated assistant message as
    # potentially incomplete, even if a provider emitted a syntactically final
    # tool block before the terminal frame. Never commit or project such calls.
    # Claude Code's bounded continuation path then asks the provider to resume,
    # allowing it to re-issue any intended call with complete arguments.
    if is_max_output_finish_reason(finish_reason):
        for cancelled in cancelled_pending_tool_events(
            stream_state, tool_tracker, iteration_id=stream_text.iteration_id,
            reason="provider_truncated",
        ):
            yield cancelled
        if (getattr(stream_text, "project_commentary_as_message", False)
                and stream_state.raw_done.get("event_type") == "response.incomplete"):
            # Codex codex-api/src/sse/responses.rs:451–492 and core/src/session/
            # turn.rs:3145–3170 charge reported spending and fail this turn.
            # Earlier OutputItemDone messages remain part of the next input.
            tool_tracker.cancel_remaining()
            closed = [item for item in stream_state.response_items
                      if item.get("type") == "message" and item.get("role") == "assistant"]
            if closed:
                append_assistant_history(context_builder, "", provider_items=closed, answer_source="retained")
            message = f"Incomplete response returned, reason: {finish_reason}"
            await run_stop_failure_hook(
                normalized_finish_reason, error_details=message,
                last_assistant_message=stream_text.accepted_answer_text(scrub_text),
                hook_manager=context_builder.hook_manager,
            )
            _set_terminal_reason(state, "max_output", status="failed")
            yield AgentEvent.error(message, recoverable=False, error_type="max_output",
                                   provider_error_type="response_incomplete")
            yield usage_terminal_projection(turn_usage, status="failed", reason="max_output")
            yield PostStreamRecoveryResult("terminate", tool_batch_count, degraded_reason)
            return
        # Non-desktop continuation already replays the accumulated visible
        # text. Do not repeat the same messages from the Responses adapter.
        replay_items = stream_state.response_items
        if stream_state.raw_done.get("event_type") == "response.incomplete":
            replay_items = [item for item in replay_items if item.get("type") != "message"]
        recovery = await recover_max_output(
            state=state,
            stream_text=stream_text,
            tool_tracker=tool_tracker,
            context_builder=context_builder,
            budget_runtime=budget_runtime,
            provider_items=replay_items,
            turn_usage=turn_usage,
            finish_reason=finish_reason,
            scrub_text=scrub_text,
            run_stop_failure_hook=partial(
                run_stop_failure_hook,
                hook_manager=context_builder.hook_manager,
            ),
            provider_raw_done=stream_state.raw_done,
        )
        for event in recovery.events:
            yield event
        yield PostStreamRecoveryResult(
            recovery.action, tool_batch_count, degraded_reason
        )
        return

    if stream_state.saw_partial_tool_call and (
        not pending_tool_calls or not stream_state.final_tool_batch_received
    ):
        for cancelled in cancelled_pending_tool_events(
            stream_state, tool_tracker, iteration_id=stream_text.iteration_id,
            reason="provider_truncated",
        ):
            yield cancelled
        tool_tracker.cancel_remaining()
        yield AgentEvent.error(
            message="The provider stream ended before the tool arguments were complete.",
            recoverable=True,
            error_type="incomplete_tool_stream",
        )
        _set_terminal_reason(state, "incomplete_tool_stream", status="failed")
        yield PostStreamRecoveryResult("terminate", tool_batch_count, degraded_reason)
        return

    # The native tool blocks own execution. Assistant text remains an answer
    # even when it contains tool names or example invocation syntax.
    yield PostStreamRecoveryResult("proceed", tool_batch_count, degraded_reason)
