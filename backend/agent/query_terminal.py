"""Canonical terminal transaction for one QueryEngine turn."""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from backend.async_cleanup import to_thread_cancel_safe
from backend.atomic_io import await_task_despite_cancellation

from backend.agent.message import AgentEvent
from backend.agent.terminal_projection import terminal_done_event
from backend.agent.query_journal import (
    QueryJournalRecorder,
    terminal_commit_failed,
    terminal_journal_failure_event,
)
from backend.agent.runtime_records import AgentRunStatus
from backend.agent.terminal_validation import validate_terminal_outcome

if TYPE_CHECKING:
    from backend.agent.query_engine import QueryTurnContext


logger = logging.getLogger(__name__)

_USABLE_PARTIAL_REASONS = frozenset(
    {
        "max_iterations",
        "max_tool_calls",
        "max_turn_seconds",
        "max_turn_tokens",
        "max_turn_cost_usd",
        "budget_exceeded",
        "goal_budget_exhausted",
        "incomplete_tool_stream",
    }
)


@dataclass(frozen=True, slots=True)
class QueryTerminalResult:
    status: str
    reason: str
    terminal_event: AgentEvent
    completion_event: AgentEvent | None
    evidence_events: tuple[AgentEvent, ...] = ()


@dataclass(slots=True)
class QueryTerminalTransaction:
    """Validate, durably commit, and project one terminal outcome exactly once."""

    turn_ctx: QueryTurnContext
    journal: QueryJournalRecorder
    observed_tool_statuses: list[str] = field(default_factory=list)
    observed_visible_result: bool = False
    _result: QueryTerminalResult | None = None
    _retained_result: QueryTerminalResult | None = None
    _suspended: bool = False
    _suspend_reason: str = ""
    _interrupt_hooks_ran: bool = False

    @property
    def finalized(self) -> bool:
        return self._result is not None or self._retained_result is not None or self._suspended

    async def finish_retained(
        self, *, status: str, reason: str = "", error: dict | None = None,
    ) -> QueryTerminalResult | None:
        """Finish the retained transaction after its host closes input admission."""
        retained = self._retained_result
        if retained is None:
            return self._result
        owner = self.turn_ctx.run_context
        if owner.retain_completed_query is not None and owner.retain_completed_query(self):
            raise RuntimeError("Cannot finish a turn while its host still accepts input")
        self._retained_result = None
        if owner.retained_query_terminal is self:
            owner.retained_query_terminal = None
        if status == "suspended":
            await self.suspend(reason=reason or "session_shutdown")
            return None
        event = retained.terminal_event
        if status != retained.status:
            self._apply_status(event, status, reason or status)
        if error is not None:
            event.data["error"] = error
        return await self.commit(event, validate=False)

    @property
    def suspended(self) -> bool:
        return self._suspended

    def observe_runner_event(self, event: AgentEvent) -> None:
        if event.type == "tool_result":
            self.observed_tool_statuses.append(
                str(
                    event.data.get("status")
                    or ("failed" if event.data.get("is_error") else "success")
                )
            )
            return
        if event.type == "image_chunk":
            self.observed_visible_result = True
            return
        if event.type != "item.completed":
            return
        item = event.data.get("item")
        if isinstance(item, dict):
            visible_text = item.get("text")
            source = str(item.get("source") or "")
        else:
            visible_text = event.data.get("text")
            source = ""
        if source == "model_final" and str(visible_text or "").strip():
            self.observed_visible_result = True

    def accept_done(self, event: AgentEvent) -> AgentEvent:
        status = str(event.data.get("status") or "completed")
        if status in {"completed", "partial", "cancelled", "failed"}:
            self.turn_ctx.state.terminal_status = status
        return event

    def default_terminal(self) -> AgentEvent:
        state = self.turn_ctx.state
        reason = state.stopped_reason
        has_usable_result = bool(state.reply.strip())
        status = (
            state.terminal_status
            if state.terminal_status is not None
            else "cancelled"
            if reason == "interrupted"
            else "partial"
            if (
                reason in _USABLE_PARTIAL_REASONS and has_usable_result
                or str(reason or "").startswith(("partial_", "recovered_"))
            )
            else "completed"
            if reason in {None, "completed"}
            else "failed"
        )
        return terminal_done_event(self.turn_ctx, status=status, reason=str(reason or ""))

    async def suspend(self, *, reason: str) -> None:
        if self.finalized:
            return
        await await_task_despite_cancellation(
            asyncio.create_task(self._suspend(reason=reason))
        )

    async def _suspend(self, *, reason: str) -> None:
        if self.finalized:
            return
        self._suspended = True
        normalized_reason = str(reason or "session_shutdown").strip() or "session_shutdown"
        self._suspend_reason = normalized_reason
        try:
            await self.journal.flush_progress()
        except Exception as exc:
            logger.warning(
                "Execution journal could not flush progress while suspending run %s: %s",
                str(self.turn_ctx.metadata.get("run_id") or ""),
                exc,
            )
        turn_kernel = self.turn_ctx.turn_kernel
        if turn_kernel is not None:
            await to_thread_cancel_safe(
                turn_kernel.suspend,
                session_id=self.turn_ctx.session_id,
                user_message=self.turn_ctx.user_message,
                context_builder=self.turn_ctx.context_builder,
                reason=normalized_reason,
            )

    async def commit(
        self, terminal_event: AgentEvent, *, validate: bool,
    ) -> QueryTerminalResult:
        # Once terminal publication starts, finish the durable commit transaction
        # atomically. External Interrupt hooks run AFTER durable commit settles
        # so they remain cancellable on shutdown and cannot leave self._result=None.
        result = await await_task_despite_cancellation(
            asyncio.create_task(self._commit(terminal_event, validate=validate))
        )
        if (
            not self._suspended
            and not self._interrupt_hooks_ran
            and result.status == "cancelled"
            and result.reason in {"interrupted", "user_interrupted"}
            and self.turn_ctx.run_context.cancel_reason in {"", "user_interrupted"}
        ):
            self._interrupt_hooks_ran = True
            from backend.hooks.interrupt import interrupt_hook_events

            hook_events: list[AgentEvent] = []
            try:
                hook_events = list(
                    await interrupt_hook_events(
                        self.turn_ctx,
                        transcript_path=str(self.journal.journal.path) if self.journal.journal is not None else "",
                    )
                )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning(
                    "Interrupt hook execution failed after terminal commit for run %s: %s",
                    str(self.turn_ctx.metadata.get("run_id") or ""),
                    exc,
                )
            if hook_events:
                recorded_evidence = list(result.evidence_events)
                for hook_event in hook_events:
                    recorded_evidence.append(hook_event)
                    err_event = await to_thread_cancel_safe(
                        self.record_post_commit_event, hook_event
                    )
                    if err_event is not None:
                        recorded_evidence.append(err_event)
                result = QueryTerminalResult(
                    status=result.status,
                    reason=result.reason,
                    terminal_event=result.terminal_event,
                    completion_event=result.completion_event,
                    evidence_events=tuple(recorded_evidence),
                )
                self._result = result
        return result

    async def _commit(
        self,
        terminal_event: AgentEvent,
        *,
        validate: bool,
    ) -> QueryTerminalResult:
        if self._result is not None:
            return self._result
        if self._suspended:
            reason = self._suspend_reason or "session_shutdown"
            suspended_event = terminal_done_event(
                self.turn_ctx,
                status="cancelled",
                reason=reason,
            )
            self._result = QueryTerminalResult(
                status="cancelled",
                reason=reason,
                terminal_event=suspended_event,
                completion_event=None,
                evidence_events=(),
            )
            return self._result

        evidence_events: list[AgentEvent] = []
        journal_errors: list[BaseException] = []
        status = str(terminal_event.data.get("status") or "completed")
        reason = str(terminal_event.data.get("reason") or "")
        abort_error = self.turn_ctx.run_context.turn_abort_error
        abort_message = ""
        if status == "cancelled" and abort_error is not None and abort_error["turn_id"] == str(
            self.turn_ctx.metadata.get("turn_id") or self.turn_ctx.metadata.get("run_id") or ""
        ):
            reason = "guardian_denials"
            abort_message = abort_error["message"]
            terminal_event.data["error"] = {"message": abort_message,
                "codex_error_info": abort_error["codex_error_info"]}
            self._apply_status(terminal_event, status, reason)
        accounting = self.turn_ctx.run_context.goal_accounting
        # A bound goal owns completed-turn audits and continuation. Preserve the
        # real terminal so its stop lifecycle can count actual empty responses.
        if validate and not (accounting is not None and accounting.goal_id):
            validation = validate_terminal_outcome(
                status=status,
                reason=reason,
                reply=(
                    self.turn_ctx.state.reply
                    or ("observed" if self.observed_visible_result else "")
                ),
                tool_statuses=(
                    [str(record.status or "") for record in self.turn_ctx.state.tool_calls]
                    or self.observed_tool_statuses
                ),
                has_non_text_result=(
                    self.observed_visible_result
                    and not bool(self.turn_ctx.state.reply.strip())
                ),
            )
            if validation.changed:
                status = validation.status
                reason = validation.reason
                self._apply_status(terminal_event, status, reason)
                evidence_events.append(
                    AgentEvent.error(
                        validation.message,
                        recoverable=validation.recoverable,
                        error_type="missing_final_answer",
                        error_code="agent.missing_final_answer",
                    )
                )

        if status in {"completed", "partial", "cancelled", "failed"}:
            self.turn_ctx.state.terminal_status = status
        if (
            reason in _USABLE_PARTIAL_REASONS
            and self.turn_ctx.state.reply.strip()
            and status != "cancelled"
        ):
            status = "partial"
            self._apply_status(terminal_event, status, reason)

        retain = self.turn_ctx.run_context.retain_completed_query
        if status == "completed" and retain is not None and retain(self):
            # This is a sampling/query result, not the host's task completion.
            # Retain the same canonical transaction and running TurnKernel so
            # late accepted input can continue without reopening a sealed run.
            try:
                await self.journal.flush_progress()
            except Exception as exc:
                journal_errors.append(exc)
                logger.error("Could not flush the completed query before retaining its host turn", exc_info=True)
            else:
                self._retained_result = QueryTerminalResult(
                    status=status, reason=reason, terminal_event=terminal_event,
                    completion_event=None, evidence_events=tuple(evidence_events),
                )
                self.turn_ctx.run_context.retained_query_terminal = self
                return self._retained_result

        status, reason = await self._finalize_retained_checkpoint(
            terminal_event,
            status=status,
            reason=reason,
        )
        turn_kernel = self.turn_ctx.turn_kernel
        if (
            status != "completed"
            and self.turn_ctx.checkpoint_restored
            and turn_kernel is not None
            and not turn_kernel.checkpoint_save_attempted
        ):
            # A restored query can stop before its runner enters the loop's
            # checkpoint finalizer. Preserve the exact restored trajectory for
            # this new run before its terminal record becomes the resume owner.
            # These are owned setup/kernel facts, not caller metadata claims.
            self.turn_ctx.state.stopped_reason = reason or status
            await to_thread_cancel_safe(turn_kernel.finalize_checkpoint,
                session_id=self.turn_ctx.session_id,
                user_message=self.turn_ctx.user_message,
                state=self.turn_ctx.state,
                context_builder=self.turn_ctx.context_builder,
            )

        terminal_event.data.update(self.turn_ctx.run_context.lifecycle_cleanup_evidence())
        try:
            await self.journal.flush_progress()
            await to_thread_cancel_safe(self.journal.record_terminal_intent, terminal_event)
        except Exception as exc:
            journal_errors.append(exc)
            logger.error(
                "Execution journal could not record terminal intent for run %s: %s",
                str(self.turn_ctx.metadata.get("run_id") or ""),
                exc,
                exc_info=True,
            )

        completion_event = await to_thread_cancel_safe(
            self._commit_runtime,
            status=status,
            reason=reason,
            error_message=abort_message,
            terminal_intent_event_id=(
                self.journal.terminal_intent_event_id
                if self.turn_ctx.turn_kernel is not None and not journal_errors
                else ""
            ),
        )
        commit_failed = terminal_commit_failed(completion_event)
        terminal_event.data.pop("duration_ms", None)
        if completion_event is not None and completion_event.type == "agent.run.completed":
            duration_ms = completion_event.data.get("duration_ms")
            if duration_ms is not None:
                terminal_event.data["duration_ms"] = duration_ms

        try:
            if completion_event is not None:
                await to_thread_cancel_safe(self.journal.record_event, completion_event)
            await to_thread_cancel_safe(self.journal.record_terminal, terminal_event)
        except Exception as exc:
            journal_errors.append(exc)
            logger.error(
                "Execution journal could not record the terminal for run %s: %s",
                str(self.turn_ctx.metadata.get("run_id") or ""),
                exc,
                exc_info=True,
            )

        if not commit_failed and not journal_errors:
            await self._finalize_completed_checkpoint(status)
        elif self.turn_ctx.turn_kernel is not None:
            try:
                self.turn_ctx.turn_kernel._flush_turn_critical_path_trace(
                    session_id=self.turn_ctx.session_id,
                    state=self.turn_ctx.state,
                )
            except Exception:
                pass

        if journal_errors:
            evidence_events.append(terminal_journal_failure_event(journal_errors[0]))

        if commit_failed:
            preserved_error = terminal_event.data.get("error")
            preserved_cleanup = self.turn_ctx.run_context.lifecycle_cleanup_evidence()
            status = "failed"
            reason = "terminal_commit_failed"
            self.turn_ctx.state.terminal_status = status
            self.turn_ctx.state.stopped_reason = reason
            terminal_event = terminal_done_event(self.turn_ctx, status=status, reason=reason)
            if preserved_error is not None:
                terminal_event.data["error"] = preserved_error
            terminal_event.data.update(preserved_cleanup)

        if self.turn_ctx.turn_kernel is not None:
            checkpoint_error = self.turn_ctx.turn_kernel.checkpoint_failure_event()
            if checkpoint_error is not None:
                evidence_events.append(checkpoint_error)
            terminal_event.data["checkpoint"] = (
                self.turn_ctx.turn_kernel.checkpoint_evidence()
            )

        self._result = QueryTerminalResult(
            status=status,
            reason=reason,
            terminal_event=terminal_event,
            completion_event=completion_event,
            evidence_events=tuple(evidence_events),
        )
        return self._result

    def lifecycle_cleanup_event(self, terminal_event: AgentEvent) -> AgentEvent | None:
        owner = self.turn_ctx.run_context
        evidence = owner.lifecycle_cleanup_evidence()
        terminal_event.data.update(evidence)
        if not evidence["lifecycle_cleanup_receipts"] and not evidence["lifecycle_cleanup_pending_count"]:
            return None
        return AgentEvent(type="agent.lifecycle.cleanup", data={
            "run_id": str(self.turn_ctx.metadata.get("run_id") or ""),
            "conversation_id": self.journal.conversation_id,
            **evidence,
        })

    def record_post_commit_event(self, event: AgentEvent) -> AgentEvent | None:
        try:
            self.journal.record_event(event)
        except Exception as exc:
            logger.error(
                "Execution journal could not record post-terminal evidence for run %s: %s",
                str(self.turn_ctx.metadata.get("run_id") or ""),
                exc,
                exc_info=True,
            )
            return terminal_journal_failure_event(exc)
        return None

    async def _finalize_retained_checkpoint(
        self,
        terminal_event: AgentEvent,
        *,
        status: str,
        reason: str,
    ) -> tuple[str, str]:
        turn_kernel = self.turn_ctx.turn_kernel
        if (
            status != "completed"
            or turn_kernel is None
            or not bool(self.turn_ctx.metadata.get("retain_completed_checkpoint"))
        ):
            return status, reason
        checkpoint_status = str(
            turn_kernel.checkpoint_evidence().get("status") or "none"
        )
        if checkpoint_status != "save_failed":
            checkpoint_status = await to_thread_cancel_safe(turn_kernel.finalize_checkpoint,
                session_id=self.turn_ctx.session_id,
                user_message=self.turn_ctx.user_message,
                state=self.turn_ctx.state,
                context_builder=self.turn_ctx.context_builder,
            )
        if checkpoint_status != "save_failed":
            return status, reason
        status = "partial" if self.turn_ctx.state.reply.strip() else "failed"
        reason = "checkpoint_save_failed"
        self.turn_ctx.state.mark_transition("checkpoint_save_failed")
        self._apply_status(terminal_event, status, reason)
        return status, reason

    def _commit_runtime(self, *, status: str, reason: str, terminal_intent_event_id: str,
        error_message: str) -> AgentEvent | None:
        turn_kernel = self.turn_ctx.turn_kernel
        if turn_kernel is None:
            return None
        run_status: AgentRunStatus = (
            "cancelled"
            if status == "cancelled"
            else "failed"
            if status == "failed"
            else "partial"
            if status == "partial"
            else "completed"
        )
        self.turn_ctx.state.terminal_status = run_status
        event = turn_kernel.complete_run_record(
            run_status,
            summary=reason,
            terminal_reason=reason,
            error=error_message or (reason if run_status == "failed" else ""),
            terminal_intent_event_id=terminal_intent_event_id,
        )
        return event or turn_kernel.completion_event

    async def _finalize_completed_checkpoint(self, status: str) -> None:
        turn_kernel = self.turn_ctx.turn_kernel
        if (
            status != "completed"
            or turn_kernel is None
            or bool(self.turn_ctx.metadata.get("retain_completed_checkpoint"))
        ):
            return
        await to_thread_cancel_safe(turn_kernel.finalize_checkpoint,
            session_id=self.turn_ctx.session_id,
            user_message=self.turn_ctx.user_message,
            state=self.turn_ctx.state,
            context_builder=self.turn_ctx.context_builder,
        )

    def _apply_status(
        self,
        terminal_event: AgentEvent,
        status: str,
        reason: str,
    ) -> None:
        self.turn_ctx.state.terminal_status = status
        self.turn_ctx.state.stopped_reason = reason
        terminal_event.data["status"] = status
        terminal_event.data["reason"] = reason


__all__ = ["QueryTerminalResult", "QueryTerminalTransaction"]
