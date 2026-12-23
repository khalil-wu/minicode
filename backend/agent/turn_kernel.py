"""Turn-scoped lifecycle and input arbitration for the agent loop.

The provider loop remains responsible for model/tool sequencing.  This module
owns the state that must be consistent for the whole turn: the runtime record,
terminal projection, live permission refresh, runtime spans, and consumption
of user input promoted into the active turn.
"""

from __future__ import annotations

import inspect
import logging
import time
from copy import deepcopy
from dataclasses import dataclass
from typing import Any, Callable

from backend.agent.context import ContextBuilder
from backend.agent.agent_identity import coordination_agent_id
from backend.agent.message import AgentEvent
from backend.agent.checkpoint import (
    clear_checkpoints,
    context_snapshot_revision,
    save_run_checkpoint,
)
from backend.agent.runtime import (
    AgentRuntime,
    TerminalCommitError,
)
from backend.agent.runtime_records import AgentRunRecord, AgentRunStatus, epoch_ms
from backend.agent.run_context import RunContext
from backend.agent.runtime_spans import runtime_span
from backend.agent.state import AgentState, TerminalReason, TerminalStatus
from backend.agent.turn_input import TurnInput, TurnInputQueue
from backend.agent.turn_trace import turn_trace_pop
from backend.agent.provider_attempt import ProviderAttempt, provider_progress_id
from backend.agent.stream_sanitizer import scrub_thinking_tags
from backend.config import TokenBudget
from backend.permissions.context import PermissionContext, ToolExecutionContext


logger = logging.getLogger(__name__)


class PermissionContextRefreshError(RuntimeError):
    """The live policy could not be read or committed for this turn."""


def _set_terminal_reason(
    state: AgentState,
    reason: TerminalReason,
    *,
    status: TerminalStatus | None = None,
) -> TerminalReason:
    state.stopped_reason = reason
    if status is not None:
        state.terminal_status = status
    return reason


def _terminal_run_status(
    reason: str | None,
    status: TerminalStatus | None = None,
) -> AgentRunStatus:
    if status is not None:
        return status
    if reason == "completed":
        return "completed"
    if str(reason or "").startswith(("partial_", "recovered_")):
        return "partial"
    if reason == "interrupted":
        return "cancelled"
    if not str(reason or "").strip():
        return "partial"
    return "failed"


def _terminal_run_summary(
    reason: str | None,
    status: TerminalStatus | None = None,
) -> str:
    resolved_status = _terminal_run_status(reason, status)
    if reason == "completed":
        return "Final answer committed"
    if str(reason or "").startswith("partial_"):
        return "Partial answer committed after provider interruption"
    if str(reason or "").startswith("recovered_"):
        return "Recovered answer committed"
    if reason == "interrupted":
        return "Interrupted"
    if resolved_status == "partial":
        return f"Partial result retained: {reason or 'unknown'}"
    return f"Run ended: {reason or 'unknown'}"


def _terminal_run_error(
    reason: str | None,
    status: TerminalStatus | None = None,
) -> str:
    resolved_status = _terminal_run_status(reason, status)
    if resolved_status in {"completed", "partial"}:
        return ""
    if resolved_status == "cancelled":
        return "cancelled"
    return reason or "unknown"


@dataclass(frozen=True, slots=True)
class TurnBoundaryInput:
    content: str
    attachments: tuple[dict[str, Any], ...] | None
    consumed_steer: TurnInput | None
    has_new_input: bool


class TurnKernel:
    """Own one turn's runtime identity and safe-boundary control input."""

    def __init__(
        self,
        *,
        runtime: AgentRuntime,
        run_record: AgentRunRecord,
        metadata: dict[str, Any],
        emit_event: Any | None,
        initial_user_message: str,
        state: AgentState,
        run_context: RunContext | None = None,
    ) -> None:
        self.runtime = runtime
        self.run_record = run_record
        self.metadata = metadata
        self.emit_event = emit_event
        self.state = state
        self.run_context = run_context or RunContext()
        self._run_started_emitted = False
        self._run_completed_emitted = False
        self._suspended = False
        self._interrupted = False
        self._completion_event: AgentEvent | None = None
        self._terminal_commit_failure_event: AgentEvent | None = None
        self._tool_context: ToolExecutionContext | None = None
        turn_input_queue = self.run_context.turn_input_queue
        if turn_input_queue is None:
            turn_input_queue = TurnInputQueue()
            self.run_context.turn_input_queue = turn_input_queue
        self._turn_input_queue = turn_input_queue
        self._turn_input_queue.begin_turn(run_record.run_id)
        self.runtime.message_boards.bind_turn(run_record, metadata, self._turn_input_queue)
        self.run_context.publish_turn_started(str(metadata.get("turn_id") or run_record.run_id))
        self._next_user_message = initial_user_message
        self._next_user_attachments: tuple[dict[str, Any], ...] | None = None
        self._scheduled_steer: TurnInput | None = None
        self._provider_call_count = 0
        self._provider_attempt_count = 0
        self._checkpoint_save_attempted = False
        self._pending_checkpoint: dict[str, Any] | None = None

    @classmethod
    def create(
        cls,
        *,
        metadata: dict[str, Any],
        state: AgentState,
        budget: TokenBudget,
        task_id: str,
        session_id: str,
        emit_event: Any | None,
        initial_user_message: str,
        run_context: RunContext | None = None,
    ) -> "TurnKernel":
        owner_context = run_context or RunContext()
        runtime_value = owner_context.agent_runtime
        if not isinstance(runtime_value, AgentRuntime):
            raise RuntimeError(
                "RunContext does not own an AgentRuntime"
            )
        runtime = runtime_value
        run_record = runtime.start_run(
            conversation_id=str(
                getattr(state, "conversation_id", "")
                or metadata.get("conversation_id", "")
                or ""
            ),
            parent_run_id=str(metadata.get("parent_run_id", "") or ""),
            role=str(metadata.get("agent_role", "main") or "main"),
            task_id=task_id,
            session_id=session_id,
            budget=budget,
            run_id=str(metadata.get("run_id", "") or "") or None,
            mailbox_epoch=int(metadata.get("mailbox_epoch") or 0),
            ephemeral=metadata.get("ephemeral") is True,
        )
        # An explicitly supplied host turn remains authoritative. Otherwise
        # the issuing run owns the turn; a UI message is only its projection.
        metadata["run_id"] = run_record.run_id
        metadata.setdefault(
            "turn_id",
            run_record.run_id,
        )
        if session_id:
            metadata.setdefault("session_id", session_id)
            metadata.setdefault("minicode_session_id", session_id)
        if run_record.conversation_id:
            metadata["conversation_id"] = run_record.conversation_id
            state.conversation_id = run_record.conversation_id
        try:
            retained = owner_context.retained_query_terminal
            if retained is not None:
                kernel = retained.turn_ctx.turn_kernel
                if (
                    kernel is None or kernel.runtime is not runtime
                    or kernel.run_record.run_id != run_record.run_id
                    or kernel._run_completed_emitted or kernel._suspended
                ):
                    raise RuntimeError("Retained turn does not own this running query")
                # The strict runtime.start_run owner check above has already
                # admitted this continuation. Keep the task, mailbox binding,
                # provider counters and started fact; only sampling input changes.
                owner_context.retained_query_terminal = None
                kernel.run_record = run_record
                kernel.metadata = metadata
                kernel.state = state
                kernel.emit_event = emit_event
                kernel._next_user_message = initial_user_message
                kernel._next_user_attachments = None
                kernel._scheduled_steer = None
                kernel._tool_context = None
                kernel.accept_mailbox_for_current_turn()
                return kernel
            return cls(
                runtime=runtime,
                run_record=run_record,
                metadata=metadata,
                emit_event=emit_event,
                initial_user_message=initial_user_message,
                state=state,
                run_context=owner_context,
            )
        except Exception:
            # ``start_run`` has already crossed the durable running boundary.
            # If turn construction fails, close that run before propagating the
            # setup error; otherwise recovery sees an unexplained permanent
            # ``running`` record.
            try:
                runtime.commit_terminal(
                    run_record.run_id,
                    "failed",
                    summary="startup_failed",
                    terminal_reason="startup_failed",
                    error="startup_failed",
                )
            except Exception:
                logger.warning(
                    "Unable to abort run after TurnKernel construction failed",
                    exc_info=True,
                )
            raise

    @property
    def completion_emitted(self) -> bool:
        return self._run_completed_emitted

    @property
    def suspended(self) -> bool:
        return self._suspended

    @property
    def completion_event(self) -> AgentEvent | None:
        return self._completion_event

    @property
    def terminal_commit_failure_event(self) -> AgentEvent | None:
        """Return the explicit evidence for a failed durable terminal commit."""

        return self._terminal_commit_failure_event

    def _record_terminal_commit_failure(self, error: TerminalCommitError) -> AgentEvent:
        if self._terminal_commit_failure_event is not None:
            return self._terminal_commit_failure_event
        self.state.stopped_reason = "terminal_commit_failed"
        self.state.terminal_status = "failed"
        event = AgentEvent.error(
            "MiniCode could not durably commit the run terminal state.",
            recoverable=False,
            error_type="terminal_commit_failed",
            error_code=f"runtime.{error.failure_kind}",
        )
        event.data.update(
            {
                "run_id": self.run_record.run_id,
                "terminal_commit_failed": True,
                "failure_kind": error.failure_kind,
            }
        )
        self._terminal_commit_failure_event = event
        self.run_context.publish_turn_terminal({
            "status": "failed", "run_id": self.run_record.run_id,
            "reason": "terminal_commit_failed", "reply": self.state.reply,
            "error": str(error), "terminal_commit_failed": True,
        })
        return event

    @property
    def started(self) -> bool:
        return self._run_started_emitted

    def start_events(self) -> tuple[AgentEvent, ...]:
        if self._run_started_emitted:
            return ()
        self._run_started_emitted = True
        started = AgentEvent.agent_run_started(self.run_record)
        started.data["turn_id"] = str(self.metadata["turn_id"])
        return (started,)

    def complete_run_record(
        self,
        status: AgentRunStatus,
        *,
        summary: str = "",
        terminal_reason: str = "",
        error: str = "",
        terminal_intent_event_id: str = "",
    ) -> AgentEvent | None:
        if self._terminal_commit_failure_event is not None:
            return None
        normalized_status: TerminalStatus = (
            "cancelled"
            if status in {"cancelled", "interrupted"}
            else "partial"
            if status == "partial"
            else "failed"
            if status == "failed"
            else "completed"
        )
        self.state.terminal_status = normalized_status
        self._turn_input_queue.finish_turn(self.run_record.run_id)
        self.runtime.message_boards.unbind_turn(self.run_record)
        if self._run_completed_emitted:
            return None
        try:
            record = self.runtime.commit_terminal(
                self.run_record.run_id,
                status,
                summary=summary,
                terminal_reason=terminal_reason,
                error=error,
                terminal_intent_event_id=terminal_intent_event_id,
            )
        except TerminalCommitError as exc:
            return self._record_terminal_commit_failure(exc)
        self.run_record = record
        self._run_completed_emitted = True
        self._completion_event = AgentEvent.agent_run_completed(record or self.run_record)
        self.run_context.publish_turn_terminal({
            "status": normalized_status, "run_id": self.run_record.run_id,
            "turn_id": str(self.metadata.get("turn_id") or self.run_record.run_id),
            "assistant_message_id": str(self.metadata.get("assistant_message_id") or ""),
            "reply": self.state.reply, "reason": terminal_reason or normalized_status,
            "error": error or "",
        })
        return self._completion_event

    def defer_mailbox_preemption_enabled(self) -> bool:
        model_exec = getattr(self.run_context, "model_execution", None)
        cfg = getattr(model_exec, "config", None)
        flags = getattr(cfg, "feature_flags", None)
        if flags is not None and callable(getattr(flags, "enabled", None)):
            return bool(flags.enabled("defer_mailbox_preemption", False))
        return False

    def should_preempt_sampling_for_mailbox(self) -> bool:
        """Return False when Feature::DeferMailboxPreemption defers delivery to the next turn step."""
        if self.defer_mailbox_preemption_enabled():
            return False
        if not self._turn_input_queue.mailbox_deliverable(self.run_record.run_id):
            return False
        return bool(
            self.runtime.has_pending_agent_input(
                agent_id=coordination_agent_id(self.metadata),
                conversation_id=self.run_record.conversation_id,
                trigger_turn_only=False,
            )
        )

    def defer_mailbox_to_next_turn(self) -> bool:
        pending_trigger = self.runtime.has_pending_agent_input(
            agent_id=coordination_agent_id(self.metadata), conversation_id=self.run_record.conversation_id,
            trigger_turn_only=True,
        )
        return self._turn_input_queue.defer_mailbox_to_next_turn(
            self.run_record.run_id, has_trigger_turn_mail=pending_trigger,
        )

    def observe_completed_assistant_item(self, item: dict[str, Any]) -> bool:
        """Codex final/untagged completed messages defer late mailbox input."""
        if item.get("role") != "assistant" or item.get("phase") not in {None, "", "final_answer"}:
            return False
        text = "".join(str(part.get("text", "")) for part in item.get("content", [])
                       if part.get("type") == "output_text")
        if not scrub_thinking_tags(text).strip():
            return False
        return self.defer_mailbox_to_next_turn()

    def accept_mailbox_for_current_turn(self) -> bool:
        """Reopen mailbox delivery for this active turn when continuing sampling."""
        return self._turn_input_queue.accept_mailbox_delivery_for_current_turn(self.run_record.run_id)

    def accept_mailbox_after_tool_item(self) -> bool:
        """Mirror Codex's accepted tool receipt without opening a new epoch."""
        return self.accept_mailbox_for_current_turn()

    def has_pending_input(self) -> bool:
        """Return True when the active turn queue still holds queued user or board input."""
        return bool(
            self._turn_input_queue.pending_count() > 0
            or self._turn_input_queue.has_message_board_notifications()
        )

    def complete_for_terminal_reason(self, reason: str | None) -> AgentEvent | None:
        terminal_status = self.state.terminal_status
        return self.complete_run_record(
            _terminal_run_status(reason, terminal_status),
            summary=_terminal_run_summary(reason, terminal_status),
            terminal_reason=str(reason or ""),
            error=_terminal_run_error(reason, terminal_status),
        )

    def abort_startup(self, *, reason: str = "startup_failed") -> AgentEvent | None:
        """Close a run that failed before the provider loop became usable."""

        _set_terminal_reason(self.state, reason, status="failed")
        return self.complete_run_record(
            "failed",
            summary=reason,
            terminal_reason=reason,
            error=reason,
        )

    @property
    def interrupted(self) -> bool:
        return self._interrupted

    def interrupt(
        self,
        *,
        context_builder: ContextBuilder,
        stream_text: Any,
        scrub_text: Callable[[str], str],
    ) -> tuple[AgentEvent, ...]:
        """Commit the resumable history contract for a cancelled turn."""

        if self._interrupted or self._suspended or self._run_completed_emitted:
            return ()
        self._interrupted = True
        final_answer_committed = (
            self.state.terminal_status in {"completed", "partial"}
            and bool(self.state.reply.strip())
        )
        _set_terminal_reason(self.state, "interrupted", status="cancelled")
        native_interrupt = bool(
            self.run_context.app_server_message_phases
            and self.run_context.cancel_reason == "user_interrupted"
            and getattr(getattr(context_builder, "_llm", None), "responses_stream_transport", None)
        )
        if native_interrupt and not final_answer_committed:
            # Completed Responses messages can precede usage and the terminal
            # event. A committed tool may already have recorded the same item.
            closed = stream_text.closed_response_messages
            if closed:
                recorded = {
                    item.get("id") for msg in context_builder._history if msg.role == "assistant"
                    for item in msg.provider_items
                }
                missing = [item for item in closed if item.get("id") not in recorded]
                if missing:
                    context_builder.append_assistant("", provider_items=missing, answer_source="retained")
        cancelled_final_text = (
            scrub_text(stream_text.final_candidate_text)
            if not native_interrupt and stream_text.saw_final_answer_phase
            and stream_text.final_candidate_text.strip()
            else ""
        )
        if cancelled_final_text and not final_answer_committed:
            context_builder.append_assistant(cancelled_final_text, answer_source="partial")
            self.state.reply = cancelled_final_text
        events: list[AgentEvent] = []
        if stream_text.agent_message_started:
            # Only text the provider actually phased as the final answer is a
            # truncated answer. Unphased narration interrupted mid-flight is
            # process text, and marking it ``partial`` promoted it into the
            # persisted/copyable reply. cc, codex and pi all leave such text
            # classified as it was and record the interruption separately.
            interrupted_item = (
                stream_text.complete_active_agent_message(
                    cancelled_final_text,
                    source="partial",
                    status="partial",
                )
                if cancelled_final_text
                else stream_text.cancel_active_agent_message()
            )
            if interrupted_item is not None:
                if native_interrupt:
                    interrupted_item.data["finish_reason"] = "turn_interrupted"
                events.append(interrupted_item)
        try:
            context_builder.reconcile_dangling_tool_calls()
        except Exception as exc:
            # The cancelled trajectory is the resumption contract for the
            # next turn; a failed repair must be visible evidence, not a
            # debug-only footnote.
            logger.warning("Cancel-path tool trajectory reconcile failed: %s", exc)
            events.append(
                AgentEvent(
                    type="system_notice",
                    data={
                        "title": "Interrupt recovery incomplete",
                        "message": (
                            "Dangling tool calls could not be reconciled while "
                            "cancelling; the next request may be rejected by the "
                            "provider until the history is repaired."
                        ),
                        "severity": "error",
                        "cancel_recovery_failure": "tool_call_reconcile_failed",
                        "detail": str(exc),
                    },
                )
            )
        try:
            from backend.agent.turn_markers import interrupted_turn_history_marker

            snapshot = self.run_context.model_execution
            marker = interrupted_turn_history_marker(
                snapshot.config if snapshot is not None else None, version=self.run_context.multi_agent_version,
            )
            if marker is not None and self.run_context.cancel_reason != "replaced":
                generate_id = self.run_context.response_item_id_generator
                if generate_id is not None:
                    marker = {**marker, "content_metadata": {"model_item_id": generate_id("msg")}}
                context_builder.append_injected_response(marker)
        except Exception as exc:
            logger.warning("Cancel-path interruption marker append failed: %s", exc)
            events.append(
                AgentEvent(
                    type="system_notice",
                    data={
                        "title": "Interrupt marker not recorded",
                        "message": (
                            "The interruption marker could not be appended to "
                            "the conversation history."
                        ),
                        "severity": "error",
                        "cancel_recovery_failure": "interrupt_marker_append_failed",
                        "detail": str(exc),
                    },
                )
            )
        return tuple(events)

    def suspend(
        self,
        *,
        session_id: str,
        user_message: str,
        context_builder: ContextBuilder | None = None,
        stream_text: Any | None = None,
        reason: str = "session_shutdown",
    ) -> None:
        """Persist a resumable suspension checkpoint without emitting cancelled terminal state."""

        if self._suspended or self._run_completed_emitted:
            return
        self._suspended = True
        normalized_reason = str(reason or "session_shutdown").strip() or "session_shutdown"
        if stream_text is not None and getattr(stream_text, "agent_message_started", False):
            cancel_active = getattr(stream_text, "cancel_active_agent_message", None)
            if callable(cancel_active):
                cancel_active()
        if context_builder is not None:
            try:
                context_builder.reconcile_dangling_tool_calls()
            except Exception as exc:
                logger.warning("Suspend-path tool trajectory reconcile failed: %s", exc)
            if session_id and not self.run_record._ephemeral:
                self._save_checkpoint(
                    session_id=session_id,
                    user_message=user_message,
                    state=self.state,
                    context_builder=context_builder,
                    reason="suspended",
                )
        self._turn_input_queue.finish_turn(self.run_record.run_id)
        self.runtime.message_boards.unbind_turn(self.run_record)
        try:
            record = self.runtime.suspend_run(
                self.run_record.run_id,
                reason=normalized_reason,
            )
        except TerminalCommitError as exc:
            logger.warning("Runtime suspend bookkeeping failed for %s: %s", self.run_record.run_id, exc)
            return
        finally:
            try:
                self._flush_turn_critical_path_trace(session_id=session_id, state=self.state)
            except Exception as exc:
                logger.debug("Turn critical path export skipped on suspend: %s", exc)
        if record is not None:
            self.run_record = record

    @property
    def next_provider_call_count(self) -> int:
        return self._provider_call_count + 1

    def commit_provider_call(self, iteration_id: str) -> tuple[int, str]:
        self._provider_call_count += 1
        return (
            self._provider_call_count,
            f"{self.run_record.run_id}:{iteration_id}:provider:{self._provider_call_count}",
        )

    def bind_tool_context(self, tool_context: ToolExecutionContext) -> None:
        self._tool_context = tool_context
        if tool_context.run_context is not None:
            self.run_context = tool_context.run_context

    def refresh_live_permission_context(self) -> bool:
        tool_context = self._tool_context
        if tool_context is None:
            return False
        provider = self.run_context.permission_context_provider
        if not callable(provider):
            return False
        try:
            current = provider()
        except Exception as exc:
            raise PermissionContextRefreshError(
                "The active permission policy could not be refreshed."
            ) from exc
        if not isinstance(current, PermissionContext):
            raise PermissionContextRefreshError(
                "The live permission provider returned an invalid policy."
            )
        if current == tool_context.permission:
            return False
        committer = tool_context.permission_context_committer
        if not callable(committer):
            raise PermissionContextRefreshError(
                "The active permission policy changed, but this turn has no policy owner."
            )
        try:
            committer(current)
        except Exception as exc:
            raise PermissionContextRefreshError(
                "The active permission policy changed but could not be applied."
            ) from exc
        return True

    async def emit_runtime_span(
        self,
        event: str,
        *,
        span_id: str,
        iteration_id: str = "",
        phase: str = "",
        status: str = "running",
        label: str = "",
        summary: str = "",
        started_at: int | None = None,
        ended_at: int | None = None,
        duration_ms: int | None = None,
        ui_visible: bool = True,
        debug_only: bool = False,
        data: dict[str, Any] | None = None,
    ) -> None:
        if self.emit_event is None:
            return
        event_value = runtime_span(
            event,
            span_id=span_id,
            run_id=self.run_record.run_id,
            turn_id=str(
                self.metadata.get("turn_id")
                or self.metadata.get("assistant_message_id")
                or self.run_record.run_id
            ),
            iteration_id=iteration_id,
            phase=phase,
            status=status,
            label=label,
            summary=summary,
            started_at=started_at,
            ended_at=ended_at,
            duration_ms=duration_ms,
            agent_id=self.run_record.role,
            ui_visible=ui_visible,
            debug_only=debug_only,
            data=data,
            clamp_clock_skew=True,
        )
        await self.emit_event(event_value.type, dict(event_value.data))

    async def emit_provider_progress(
        self,
        message: str,
        *,
        iteration_id: str,
        progress_id: str = "",
        status: str = "running",
        phase: str = "model",
        detail: str = "",
        count: int | None = None,
        summary: str = "",
        retry_attempt: int | None = None,
        max_retries: int | None = None,
        retry_after_ms: int | None = None,
        error_message: str = "",
        provider_state: str | None = None,
        visibility: str = "debug",
    ) -> None:
        """Project provider liveness through the single typed UI event path."""
        if self.emit_event is None:
            return
        event = AgentEvent.progress(
            message,
            stage="status",
            status=status,
            id=progress_id or provider_progress_id(iteration_id),
            phase=phase,
            label="provider",
            summary=summary or message,
            detail=detail,
            visibility=visibility,
            count=count,
            retry_attempt=retry_attempt,
            max_retries=max_retries,
            retry_after_ms=retry_after_ms,
            error_message=error_message,
            provider_state=provider_state,
            operation_id=progress_id,
        )
        await self.emit_event(event.type, dict(event.data))

    async def start_provider_attempt(
        self,
        *,
        iteration_id: str,
        retry_index: int,
        started_at: int | None = None,
        total_attempts: int = 0,
        max_retries: int | None = None,
        progress_id: str = "",
    ) -> ProviderAttempt:
        resolved_max_retries = max(
            0,
            int(
                total_attempts
                if max_retries is None
                else max_retries
            ),
        )
        resolved_progress_id = progress_id or provider_progress_id(iteration_id)
        span_owner = str(self.run_record.run_id or "").strip()
        self._provider_attempt_count += 1
        resolved_span_id = (
            f"provider:{span_owner}:{iteration_id}:{self._provider_attempt_count}"
            if span_owner
            else f"provider:{iteration_id}:{self._provider_attempt_count}"
        )
        attempt = ProviderAttempt(
            iteration_id=iteration_id,
            retry_index=retry_index,
            span_id=resolved_span_id,
            started_at=started_at if started_at is not None else epoch_ms(),
            progress_id=resolved_progress_id,
            max_retries=resolved_max_retries,
        )
        self.metadata["provider_max_retries"] = resolved_max_retries
        # The initial request is not a retry.  It has no user-facing counter;
        # retry attempts are rendered by their retry ordinal (1/N … N/N).
        if attempt.retry_attempt > 0 and resolved_max_retries > 0:
            attempt_message = (
                f"正在重连（第 {attempt.retry_attempt}/{resolved_max_retries} 次）"
            )
            attempt_count: int | None = attempt.retry_attempt
        else:
            attempt_message = "正在连接提供商"
            attempt_count = None
        await self.emit_provider_progress(
            attempt_message,
            iteration_id=iteration_id,
            progress_id=resolved_progress_id,
            provider_state=(
                "reconnecting" if attempt.retry_attempt > 0 else "connecting"
            ),
            phase="model",
            count=attempt_count,
            detail="等待提供商首个响应事件",
            retry_attempt=attempt.retry_attempt,
            max_retries=resolved_max_retries,
        )
        await self.emit_runtime_span(
            "provider.request.started",
            span_id=attempt.span_id,
            iteration_id=iteration_id,
            phase="provider",
            status="running",
            label="provider",
            summary="Provider request started",
            started_at=attempt.started_at,
            ui_visible=False,
            data={
                "stream_attempt": attempt.attempt_number,
                "retry_attempt": attempt.retry_attempt,
                "max_retries": resolved_max_retries,
            },
        )
        return attempt

    async def observe_provider_first_event(
        self,
        attempt: ProviderAttempt,
        *,
        progress_origin_ms: int,
        observed_at: int | None = None,
    ) -> int | None:
        if attempt.first_byte_at is None:
            observed = observed_at if observed_at is not None else epoch_ms()
            if observed < attempt.started_at:
                monotonic_elapsed = max(0, int((time.monotonic() - attempt.started_monotonic) * 1000))
                observed = attempt.started_at + monotonic_elapsed
            attempt.first_byte_at = observed
        if attempt.first_event_reported:
            return None
        attempt.first_event_reported = True
        resolved_first_byte_at = max(attempt.started_at, attempt.first_byte_at)
        wait_ms = max(0, resolved_first_byte_at - progress_origin_ms)
        await self.emit_provider_progress(
            (
                "已连接，模型正在响应"
                if attempt.retry_attempt == 0
                else f"已连接，模型正在响应（重试 {attempt.retry_attempt}/{attempt.max_retries}）"
            ),
            iteration_id=attempt.iteration_id,
            progress_id=attempt.progress_id,
            provider_state="responding",
            status="running",
            phase="model",
            count=attempt.retry_attempt or None,
            detail=f"首个响应事件等待 {wait_ms}ms",
            summary="Provider connection established",
            retry_attempt=attempt.retry_attempt,
            max_retries=attempt.max_retries,
        )
        await self.emit_runtime_span(
            "provider.first_event",
            span_id=attempt.span_id,
            iteration_id=attempt.iteration_id,
            phase="provider",
            status="completed",
            label="provider",
            summary=f"First provider event after {wait_ms}ms",
            started_at=attempt.started_at,
            ended_at=resolved_first_byte_at,
            duration_ms=max(0, resolved_first_byte_at - attempt.started_at),
            ui_visible=False,
            data={
                "stream_attempt": attempt.attempt_number,
                "retry_attempt": attempt.retry_attempt,
                "max_retries": attempt.max_retries,
            },
        )
        return wait_ms

    async def close_provider_attempt(
        self,
        attempt: ProviderAttempt | None,
        *,
        status: str,
        summary: str,
        event: str | None = None,
        ended_at: int | None = None,
        data: dict[str, Any] | None = None,
        project_progress: bool = True,
    ) -> bool:
        if attempt is None or attempt.closed:
            return False
        attempt.closed = True
        resolved_ended_at = ended_at if ended_at is not None else epoch_ms()
        if resolved_ended_at < attempt.started_at:
            monotonic_elapsed = max(0, int((time.monotonic() - attempt.started_monotonic) * 1000))
            resolved_ended_at = attempt.started_at + monotonic_elapsed
        resolved_event = event or (
            "provider.request.completed"
            if status == "completed"
            else "provider.request.cancelled"
            if status in {"cancelled", "superseded"}
            else "provider.request.failed"
        )
        payload = {
            "stream_attempt": attempt.attempt_number,
            "retry_attempt": attempt.retry_attempt,
            "max_retries": attempt.max_retries,
            **dict(data or {}),
        }
        await self.emit_runtime_span(
            resolved_event,
            span_id=attempt.span_id,
            iteration_id=attempt.iteration_id,
            phase="provider",
            status=status,
            label="provider",
            summary=summary,
            started_at=attempt.started_at,
            ended_at=resolved_ended_at,
            duration_ms=max(0, resolved_ended_at - attempt.started_at),
            ui_visible=False,
            data=payload,
        )
        if project_progress:
            max_retries = max(
                0,
                int(
                    attempt.max_retries
                    or self.metadata.get("provider_max_retries")
                    or 0
                ),
            )
            retry_attempt = min(attempt.retry_attempt, max_retries)
            detail_parts: list[str] = []
            for key, label in (
                ("status_code", "HTTP"),
                ("provider_error_code", "code"),
                ("provider_error_schema_type", "type"),
                ("provider_error_type", "provider"),
                ("error_type", "error"),
            ):
                value = payload.get(key)
                if value not in (None, ""):
                    detail_parts.append(f"{label}={value}")
            if status == "completed":
                progress_status = "completed"
                provider_state = "completed"
                progress_message = (
                    "提供商响应完成"
                    if retry_attempt == 0
                    else f"提供商响应完成（重试 {retry_attempt}/{max_retries}）"
                )
            elif status in {"cancelled", "superseded", "interrupted"}:
                progress_status = "partial"
                provider_state = "interrupted"
                progress_message = "提供商请求已取消"
            else:
                progress_status = "failed"
                provider_state = "failed"
                progress_message = (
                    "提供商请求失败"
                    if retry_attempt == 0
                    else f"提供商请求失败（重试 {retry_attempt}/{max_retries} 后）"
                )
            await self.emit_provider_progress(
                progress_message,
                iteration_id=attempt.iteration_id,
                progress_id=attempt.progress_id,
                status=progress_status,
                phase="model",
                count=retry_attempt or None,
                detail=" · ".join(detail_parts),
                summary=summary,
                retry_attempt=retry_attempt,
                max_retries=max_retries,
                provider_state=provider_state,
                # Provider request lifecycle is internal. The user-facing turn
                # state is carried by normal model/tool/turn events instead.
                visibility="debug",
            )
        return True

    def pop_turn_steer(self) -> TurnInput | None:
        item = self._turn_input_queue.pop_steer()
        return item if isinstance(item, TurnInput) else None

    def steer_wake_event(self):
        return self._turn_input_queue.steer_wake_event()

    def schedule_user_input(
        self,
        content: str,
        attachments: tuple[dict[str, Any], ...] | None = None,
        *,
        steer: TurnInput | None = None,
    ) -> None:
        self._next_user_message = content
        self._next_user_attachments = attachments
        self._scheduled_steer = steer

    def discard_scheduled_user_input(self) -> None:
        """Drop bootstrap input when durable history already owns the turn."""
        self._next_user_message = ""
        self._next_user_attachments = None
        self._scheduled_steer = None

    async def accept_turn_steer(self, item: TurnInput) -> None:
        # Skill selections belong to one user message. A steered message owns
        # its exact selection and cannot inherit the prior message's skills.
        if item.selected_skills:
            self.state.prompt_context["selected_skills"] = [
                dict(skill) for skill in item.selected_skills
            ]
        else:
            self.state.prompt_context.pop("selected_skills", None)
        self.state.prompt_context.pop("skill_injections", None)
        if item.selected_plugins:
            from backend.services.plugin_settings_service import (
                connected_app_connectors_from_mcp_manager,
                resolve_enabled_plugin_mentions,
            )

            resolved = resolve_enabled_plugin_mentions(
                item.selected_plugins,
                connected_app_connectors=connected_app_connectors_from_mcp_manager(self.run_context.mcp_manager),
                connected_mcp_servers=self.run_context.connected_mcp_servers,
                workspace_root=self.state.workspace_root,
            )
            if resolved:
                existing_plugins = self.state.prompt_context.get("plugin_injections")
                merged_plugins = {
                    str(plugin.get("config_name") or "").casefold(): dict(plugin)
                    for plugin in existing_plugins or []
                    if isinstance(plugin, dict) and str(plugin.get("config_name") or "").strip()
                }
                for plugin in resolved:
                    merged_plugins[str(plugin.get("config_name") or "").casefold()] = dict(plugin)
                self.state.prompt_context["plugin_injections"] = list(merged_plugins.values())
        persist = self.run_context.persist_consumed_turn_input
        if callable(persist):
            try:
                result = persist(item)
                if inspect.isawaitable(result):
                    await result
            except Exception as exc:
                # The original command remains in the durable turn-input set.
                # Fail before scheduling it into model context so run cleanup
                # can restore it as a follow-up without duplicating a message
                # that the model already observed but history lost.
                raise RuntimeError(
                    "Failed to persist the steered user message before delivery"
                ) from exc
        self.schedule_user_input(item.content, item.attachments, steer=item)
        if item.original_command is not None and not any(
            existing is item.original_command
            for existing in self.run_context.staged_pending_turn_inputs
        ):
            self.run_context.staged_pending_turn_inputs.append(item.original_command)

    async def take_boundary_input(self, *, initial_turn_pending: bool) -> TurnBoundaryInput:
        if (
            not self._next_user_message
            and not self._next_user_attachments
            and self._scheduled_steer is None
            and not initial_turn_pending
        ):
            queued_steer = self.pop_turn_steer()
            if queued_steer is not None:
                await self.accept_turn_steer(queued_steer)
        content = self._next_user_message
        attachments = self._next_user_attachments
        consumed_steer = self._scheduled_steer
        self._next_user_message = ""
        self._next_user_attachments = None
        self._scheduled_steer = None
        return TurnBoundaryInput(
            content=content,
            attachments=attachments,
            consumed_steer=consumed_steer,
            has_new_input=bool(content.strip()) or bool(attachments) or bool(
                consumed_steer is not None
                and (consumed_steer.selected_skills or consumed_steer.selected_plugins)
            ) or (
                initial_turn_pending and bool(
                    self.state.attachments
                    or self.state.prompt_context.get("selected_skills")
                    or self.state.prompt_context.get("plugin_injections")
                    or self.state.prompt_context.get("agent_input_messages")
                    or self.state.prompt_context.get("app_turn_input")
                )
            ),
        )

    async def acknowledge_boundary_input(self, boundary_input: TurnBoundaryInput) -> None:
        item = boundary_input.consumed_steer
        if item is None:
            return
        if item.original_command is not None:
            self.run_context.staged_pending_turn_inputs = [
                existing
                for existing in self.run_context.staged_pending_turn_inputs
                if existing is not item.original_command
            ]
        acknowledge = self.run_context.acknowledge_consumed_turn_input
        if not callable(acknowledge):
            return
        result = acknowledge(item)
        if inspect.isawaitable(result):
            await result

    def _flush_turn_critical_path_trace(
        self,
        *,
        session_id: str,
        state: AgentState,
    ) -> None:
        conv_id = getattr(state, "conversation_id", "") or self.run_record.conversation_id or session_id
        if not conv_id:
            return
        trace = turn_trace_pop(f"turn[{conv_id}]")
        if trace is not None and trace._spans and isinstance(getattr(self, "runtime", None), AgentRuntime):
            turn_id = str(getattr(state, "turn_id", "") or getattr(self.run_record, "turn_id", "") or self.run_record.run_id or "")
            otlp_spans = [trace.root_span(), *trace._spans]
            self.runtime.record_turn_critical_path(
                conversation_id=conv_id,
                turn_id=turn_id,
                summary=trace,
                spans=otlp_spans,
            )

    def finalize_checkpoint(
        self,
        *,
        session_id: str,
        user_message: str,
        state: AgentState,
        context_builder: ContextBuilder,
        defer_completed_clear: bool = False,
        flush_trace: bool | None = None,
    ) -> str:
        status = self._finalize_checkpoint_state(
            session_id=session_id,
            user_message=user_message,
            state=state,
            context_builder=context_builder,
            defer_completed_clear=defer_completed_clear,
        )
        should_flush = (not defer_completed_clear) if flush_trace is None else bool(flush_trace)
        if should_flush:
            try:
                self._flush_turn_critical_path_trace(session_id=session_id, state=state)
            except Exception as exc:
                logger.debug("Turn critical path export skipped: %s", exc)
        return status

    def _finalize_checkpoint_state(
        self,
        *,
        session_id: str,
        user_message: str,
        state: AgentState,
        context_builder: ContextBuilder,
        defer_completed_clear: bool = False,
    ) -> str:
        if not session_id or self.run_record._ephemeral:
            self.metadata["checkpoint_status"] = "none"
            return "none"
        reason = state.stopped_reason
        terminal_status = state.terminal_status
        resolved_status = _terminal_run_status(reason, terminal_status)
        retain_completed = bool(self.metadata.get("retain_completed_checkpoint"))
        if resolved_status == "completed" and retain_completed:
            current_status = str(self.metadata.get("checkpoint_status") or "")
            if current_status in {"saved", "save_failed"}:
                return current_status
            return self._save_checkpoint(
                session_id=session_id,
                user_message=user_message,
                state=state,
                context_builder=context_builder,
                reason="idle",
            )
        if resolved_status != "completed":
            return self._save_checkpoint(
                session_id=session_id,
                user_message=user_message,
                state=state,
                context_builder=context_builder,
                reason=reason,
            )
        if defer_completed_clear:
            # A completed turn's checkpoint is cleared only after its terminal
            # commit lands: ``_finalize_query`` calls this again without the
            # deferral once the commit succeeds. A failed commit therefore leaves
            # the turn's mid-run checkpoints in place as the resume handle.
            self.metadata["checkpoint_status"] = "pending_clear"
            self.metadata.pop("checkpoint_error", None)
            return "pending_clear"
        self.metadata.pop("checkpoint_error", None)
        try:
            checkpoint_sessions = {session_id}
            origin = self.metadata.get("checkpoint_origin") or {}
            if source_session_id := origin.get("session_id"):
                checkpoint_sessions.add(source_session_id)
            for checkpoint_session in checkpoint_sessions:
                clear_checkpoints(
                    checkpoint_session,
                    base_dir=self.runtime.state_root,
                    conversation_id=state.conversation_id or self.run_record.conversation_id,
                )
            self.metadata["checkpoint_status"] = "cleared"
            self.metadata.pop("checkpoint_context_revision", None)
            self.metadata.pop("checkpoint_sequence", None)
            self.metadata.pop("checkpoint_schema_version", None)
            return "cleared"
        except Exception as exc:
            self.metadata["checkpoint_status"] = "clear_failed"
            self.metadata["checkpoint_error"] = type(exc).__name__
            logger.warning("Checkpoint clear failed: %s", exc)
            return "clear_failed"

    def _save_checkpoint(
        self,
        *,
        session_id: str,
        user_message: str,
        state: AgentState,
        context_builder: ContextBuilder,
        reason: str,
    ) -> str:
        """Persist one resumable checkpoint and report the durable outcome."""
        self._checkpoint_save_attempted = True
        self._pending_checkpoint = None
        pending: dict[str, Any] = {}
        self.metadata.pop("checkpoint_error", None)
        self.metadata.pop("checkpoint_context_revision", None)
        self.metadata.pop("checkpoint_sequence", None)
        self.metadata.pop("checkpoint_schema_version", None)
        try:
            # Resume must restore the same provider context, not an unsummarized
            # suffix that loses the original request and completed work.
            snapshot = context_builder.export_snapshot()
            from backend.agent.mailbox_delivery import checkpoint_parent_notification_deliveries

            deliveries = checkpoint_parent_notification_deliveries(
                state,
                history=context_builder._history,
                sampled_through=context_builder._sampled_through_timestamp_ms,
                run_id=self.run_record.run_id,
                conversation_id=str(state.conversation_id or ""),
                session_id=session_id,
            )
            if deliveries:
                snapshot["parent_notification_deliveries"] = deliveries
            else:
                # The builder may still retain the restored turn's receipt
                # after ordinary sampling has ACKed its mail. Capture the
                # current boundary, not that obsolete unsampled membership.
                snapshot.pop("parent_notification_deliveries", None)
            receipt: dict[str, Any] = {}
            context_revision = context_snapshot_revision(snapshot)
            checkpoint_origin = self.metadata.get("checkpoint_origin")
            resume_payload: dict[str, Any] = {
                "run_id": self.run_record.run_id,
                "conversation_id": str(getattr(state, "conversation_id", "") or ""),
                "role": self.run_record.role,
                **{
                    key: self.metadata[key]
                    for key in ("agent_mode", "agent_role", "query_source", "primary_file", "active_tab_path")
                    if key in self.metadata
                },
            }
            if plugins := state.prompt_context.get("plugin_injections"):
                resume_payload["selected_plugins"] = [
                    {"config_name": plugin["config_name"]} for plugin in plugins
                ]
            if isinstance(checkpoint_origin, dict) and checkpoint_origin:
                resume_payload["parent_checkpoint"] = dict(checkpoint_origin)
            save_run_checkpoint(
                receipt=receipt,
                pending=pending,
                base_dir=self.runtime.state_root,
                session_id=session_id,
                user_message=user_message,
                iterations=state.iterations,
                reply=state.reply,
                messages=snapshot.get("history", []),
                context_snapshot=snapshot,
                tool_calls=state.tool_calls,
                active_skills=state.active_skills,
                disabled_tools=state.disabled_tools,
                loaded_deferred_tools=state.loaded_deferred_tools,
                stopped_reason=reason,
                last_mutation_index=state._last_mutation_index,
                run_id=self.run_record.run_id,
                conversation_id=str(getattr(state, "conversation_id", "") or ""),
                resume_payload=resume_payload,
            )
            self.metadata["checkpoint_status"] = "saved"
            self.metadata["checkpoint_context_revision"] = str(
                receipt.get("context_revision") or context_revision
            )
            self.metadata["checkpoint_sequence"] = int(receipt.get("sequence") or 0)
            self.metadata["checkpoint_schema_version"] = int(
                receipt.get("schema_version") or 0
            )
            return "saved"
        except Exception as exc:
            # Keep the original writer's verified, serialized candidate. The
            # committed terminal intent can retain it when publication fails;
            # recovery must not reconstruct tool progress or receipts later.
            self._pending_checkpoint = pending or None
            self.metadata["checkpoint_status"] = "save_failed"
            self.metadata["checkpoint_error"] = type(exc).__name__
            logger.warning("Checkpoint save failed: %s", exc)
            return "save_failed"

    def pending_checkpoint_payload(self) -> dict[str, Any] | None:
        return deepcopy(self._pending_checkpoint)

    @property
    def checkpoint_save_attempted(self) -> bool:
        """Whether this kernel actually attempted persistence, independent of metadata."""
        return self._checkpoint_save_attempted

    def checkpoint_failure_event(self) -> AgentEvent | None:
        """Project a failed checkpoint cleanup without changing run authority."""
        status = str(self.metadata.get("checkpoint_status") or "none")
        if status not in {"save_failed", "clear_failed"}:
            return None
        operation = "save" if status == "save_failed" else "clear"
        return AgentEvent.error(
            (
                "MiniCode could not save a resumable checkpoint for this stopped turn."
                if operation == "save"
                else "MiniCode completed the turn, but could not clear its stale run checkpoint."
            ),
            recoverable=False,
            error_type="checkpoint",
            error_code=f"checkpoint.{status}",
        )

    def checkpoint_evidence(self) -> dict[str, Any]:
        """Return the public-safe receipt for this turn's resume boundary."""

        status = str(self.metadata.get("checkpoint_status") or "none")
        evidence: dict[str, Any] = {"status": status}
        revision = str(
            self.metadata.get("checkpoint_context_revision") or ""
        ).strip()
        if revision:
            evidence["context_revision"] = revision
        sequence = int(self.metadata.get("checkpoint_sequence") or 0)
        if sequence:
            evidence["sequence"] = sequence
        schema_version = int(
            self.metadata.get("checkpoint_schema_version") or 0
        )
        if schema_version:
            evidence["schema_version"] = schema_version
        error_type = str(self.metadata.get("checkpoint_error") or "").strip()
        if error_type:
            evidence["error_type"] = error_type
        return evidence
