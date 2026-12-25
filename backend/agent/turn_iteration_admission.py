"""Admit one Agent iteration and prepare its provider request.

This is the boundary between turn orchestration and provider I/O.  It owns the
work that must happen exactly once before a provider attempt: phase transition,
budget admission, pacing, mutable tool-schema refresh, context budgeting,
mailbox delivery, context rendering, and the model-phase timeline events.
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import aclosing
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any, Literal

from backend.agent.loop_runtime_helpers import iteration_id
from backend.agent.mailbox_delivery import (
    inject_parent_notifications,
    inject_subagent_mailbox_updates,
)
from backend.agent.message import AgentEvent
from backend.agent.terminal_projection import TurnTerminalProjection
from backend.agent.tool_schema_derivation import TurnToolSchemaDerivation
from backend.agent.turn_budget import TurnBudgetController
from backend.agent.turn_context_runtime import prepare_turn_context
from backend.agent.turn_kernel import _set_terminal_reason
from backend.agent.loop_preflight import PhaseDeadlineExceeded, await_preflight
from backend.llm.base import LLMMessage
from backend.services.context_budget import manage_context_budget


logger = logging.getLogger(__name__)


@dataclass(slots=True)
class IterationAdmissionResult:
    action: Literal["proceed", "retry", "terminate"]
    tool_schema_state: TurnToolSchemaDerivation | None
    initial_turn_pending: bool
    tool_schemas: list[dict[str, Any]] | None = None
    messages: list[LLMMessage] | None = None
    prompt_cache_safe_params: dict[str, Any] | None = None
    iteration_id: str = ""


class TurnIterationAdmission:
    """Own the complete pre-provider boundary for each loop iteration."""

    def __init__(
        self,
        *,
        context: Any,
        state: Any,
        llm: Any,
        iteration_runtime: Any,
        deadline_controller: Any,
        turn_budget_controller: TurnBudgetController,
        budget_runtime: Any,
        turn_start_tool_call_count: int,
        chain: Any,
        tool_context: Any,
        token_budget: Any,
        metadata: dict[str, Any],
        external_metadata: dict[str, Any] | None,
        emit_event: Any,
        runtime: Any,
        run_record: Any,
        llm_request_metadata: dict[str, Any],
        turn_kernel: Any,
    ) -> None:
        self.context = context
        self.state = state
        self.llm = llm
        self.iteration_runtime = iteration_runtime
        self.deadline_controller = deadline_controller
        self.turn_budget_controller = turn_budget_controller
        self.budget_runtime = budget_runtime
        self.turn_start_tool_call_count = turn_start_tool_call_count
        self.chain = chain
        self.tool_context = tool_context
        self.token_budget = token_budget
        self.metadata = metadata
        self.external_metadata = external_metadata
        self.emit_event = emit_event
        self.runtime = runtime
        self.run_record = run_record
        self.llm_request_metadata = llm_request_metadata
        self.turn_kernel = turn_kernel

    async def admit(
        self,
        *,
        previous_tool_schema_state: TurnToolSchemaDerivation | None,
        initial_turn_pending: bool,
        pending_turn_context: list[str],
    ) -> AsyncIterator[AgentEvent | TurnTerminalProjection | IterationAdmissionResult]:
        """Keep every admission await inside the existing turn lifetime."""
        from backend.agent.turn_trace import turn_trace_shared

        turn_trace_shared(
            f"turn[{getattr(self.tool_context, 'conversation_id', '') or ''}]",
        ).mark("iteration.admit.enter")
        updates = self._admit(
            previous_tool_schema_state=previous_tool_schema_state,
            initial_turn_pending=initial_turn_pending,
            pending_turn_context=pending_turn_context,
        )
        task = None
        owner = self.tool_context.run_context
        try:
            while True:
                try:
                    task = asyncio.ensure_future(anext(updates))
                    update = await await_preflight(
                        task,
                        deadline=self.budget_runtime.active_phase_deadline(),
                        cancel_event=self.tool_context.cancel_event,
                        run_context=owner,
                        llm=self.llm,
                    )
                except StopAsyncIteration:
                    return
                except PhaseDeadlineExceeded:
                    _, events = await self.budget_runtime.apply_boundary(
                        self.budget_runtime.phase_deadline_boundary(),
                    )
                    for event in events:
                        yield event
                    yield self._result(
                        action="terminate",
                        tool_schema_state=previous_tool_schema_state,
                        initial_turn_pending=initial_turn_pending,
                    )
                    return
                yield update
        finally:
            if task is not None and not task.done():
                async def close_after_admission() -> None:
                    while not task.done():
                        try:
                            await asyncio.wait({task})
                        except asyncio.CancelledError:
                            # Python cancellation cannot revoke anext's generator ownership.
                            continue
                    await updates.aclose()

                close_task = asyncio.create_task(close_after_admission())
                owner.retain_lifecycle_task(
                    close_task, label="agent admission generator close", llm=self.llm,
                )
            else:
                await updates.aclose()

    async def _admit(
        self,
        *,
        previous_tool_schema_state: TurnToolSchemaDerivation | None,
        initial_turn_pending: bool,
        pending_turn_context: list[str],
    ) -> AsyncIterator[AgentEvent | TurnTerminalProjection | IterationAdmissionResult]:
        """Yield admission events and finish with exactly one result sentinel."""

        turn_elapsed_seconds = self.deadline_controller.elapsed()
        budget_boundary = self.turn_budget_controller.evaluate(
            elapsed_seconds=turn_elapsed_seconds,
            iterations=self.state.work_iterations,
            tool_calls=len(self.state.tool_calls) - self.turn_start_tool_call_count,
            tokens=self.budget_runtime.local_tokens_used(),
            cost_usd=self.budget_runtime.turn_cost_usd(),
        )
        if budget_boundary is None:
            budget_boundary = self.budget_runtime.rollout_boundary()
        if budget_boundary is not None:
            logger.warning("%s: %s", budget_boundary.label, budget_boundary.detail)
            _, budget_events = await self.budget_runtime.apply_boundary(budget_boundary)
            for event in budget_events:
                yield event
            yield self._result(
                action="terminate",
                tool_schema_state=previous_tool_schema_state,
                initial_turn_pending=initial_turn_pending,
            )
            return

        depth = self.chain.next_iteration()
        logger.info("%s Iteration %d", self.chain.to_log_context(), depth)
        # session/turn.rs::run_pre_sampling_compact checks the settled
        # window before admitting the new input or its context changes.
        step = None
        pre_turn = initial_turn_pending and self.state.iterations == 0
        if pre_turn and self.context.history_length and not self.context.auto_compaction_disabled:
            step = await self.iteration_runtime.prepare_step(
                previous_tool_schema_state=previous_tool_schema_state, initial_turn_pending=True)
            # Pending model and feature changes can switch TokenBudget on or
            # off while the step is being captured. It owns its own rollover.
            if not self.context.token_budget_enabled and not self.state.stopped_reason:
                for event in step.events:
                    yield event
                step.events.clear()
                try:
                    async with aclosing(manage_context_budget(
                        self.context, self.state, self.token_budget, step.tool_schemas,
                        request_metadata=self.llm_request_metadata, phase="pre_turn",
                        before_compact=self._inject_parent_notifications,
                    )) as budget_events:
                        async for event in budget_events:
                            if event.type == "error":
                                # Publish failures after the original input is recorded.
                                step.events.append(event)
                            else:
                                yield event
                except (asyncio.CancelledError, GeneratorExit):
                    # Cancellation can close this generator at a yielded event,
                    # including context_compacted. Persist the unclaimed input
                    # before TurnKernel writes the abort marker and checkpoint.
                    if self.tool_context.run_context.cancel_reason in {"", "user_interrupted"}:
                        await self.iteration_runtime.prepare(previous_tool_schema_state=previous_tool_schema_state,
                            initial_turn_pending=True, pending_turn_context=pending_turn_context, step=step,
                            preserve_only=True)
                    raise
        iteration_preparation = await self.iteration_runtime.prepare(
            previous_tool_schema_state=previous_tool_schema_state,
            initial_turn_pending=initial_turn_pending,
            pending_turn_context=pending_turn_context,
            step=step,
            preserve_only=step is not None and bool(self.state.stopped_reason),
        )
        self.llm = self.iteration_runtime.llm
        # The transport snapshot was built before prepare admitted this input.
        # Apply the new extras only after the submission hook accepted it.
        if "responsesapi_client_metadata" in self.metadata and "_source_responses_metadata" in self.metadata:
            self.llm_request_metadata["_source_responses_metadata"] = dict(self.metadata["_source_responses_metadata"])
        snapshot = self.tool_context.model_execution
        if (review := getattr(snapshot, "responses_auto_review_enabled", None)) is not None:
            # Native extensions read the issuing step's tool context. Leave
            # the original turn template intact for automatic compaction.
            from backend.llm.responses_metadata import responses_review_metadata

            source = self.metadata.get("_source_responses_metadata")
            if source:
                self.tool_context.metadata["_source_responses_metadata"] = {
                    **source, **responses_review_metadata(snapshot.model_info, review)}
        owner = self.iteration_runtime.agent_session
        active_budget = snapshot.config.token_budget if snapshot is not None else getattr(owner, "token_budget", None)
        if active_budget is not None:
            self.token_budget = active_budget
        # core/src/session/turn.rs defers pending input until after the first
        # sampling step when a turn starts with an explicit prompt.
        drain_pending = not initial_turn_pending
        initial_turn_pending = False
        tool_schema_state = iteration_preparation.tool_schema_state
        tool_schemas = iteration_preparation.tool_schemas
        for event in iteration_preparation.events:
            yield event
        if iteration_preparation.terminal:
            logger.error(
                "Provider capability check failed run_id=%s",
                self.run_record.run_id,
            )
            _set_terminal_reason(self.state, "provider_capability", status="failed")
            yield self._result(
                action="terminate",
                tool_schema_state=tool_schema_state,
                initial_turn_pending=initial_turn_pending,
            )
            return
        if self.state.stopped_reason and self.state.stopped_reason != "budget_exceeded":
            # Preparation already settled the turn (a hook blocked the admitted
            # steer); mailbox delivery, context assembly and compaction belong
            # to a turn that will make another provider call.
            yield self._result(
                action="terminate",
                tool_schema_state=tool_schema_state,
                initial_turn_pending=initial_turn_pending,
            )
            return

        if self.runtime is not None:
            self.tool_context.metadata["_agent_wait_cursor"] = self.runtime.agent_activity_cursor()
        input_queue = self.tool_context.run_context.turn_input_queue
        if drain_pending:
            for item in input_queue.take_response_items():
                self.context.append_injected_response(item)
        for notice in input_queue.take_message_board_notifications():
            self.context.append_message_board_notification(notice)
        self._maybe_inject_rollout_budget_reminder()
        await inject_subagent_mailbox_updates(
            ctx=self.context,
            state=self.state,
            metadata=self.metadata,
            conversation_id=self.run_record.conversation_id,
            emit_event=self.emit_event,
            run_context=self.tool_context.run_context,
        )
        # Include late arrivals and replay omissions. Surviving deliveries
        # are fenced by their notification IDs until sampling succeeds.
        await self._inject_parent_notifications()

        run_context = self.tool_context.run_context
        if run_context.goal_accounting is not None and not run_context.is_subagent:
            for message in run_context.goal_accounting.take_user_updates():
                self.context.append_recorded_user_goal_update(message)
            for content in run_context.goal_accounting.take_steering():
                self.context.append_developer_context(content)

        prepared_context = await prepare_turn_context(
            context=self.context,
            state=self.state,
            llm=self.llm,
            tool_schemas=tool_schemas,
            request_metadata=self.llm_request_metadata,
            metadata=self.metadata,
            external_metadata=self.external_metadata,
            tool_context=self.tool_context,
            turn_kernel=self.turn_kernel,
            run_id=self.run_record.run_id,
        )
        for warning_event in self._instruction_warning_events():
            yield warning_event

        # Later steps and token-budget rollover inspect the prepared request.
        compacted = False
        if not pre_turn or self.context.token_budget_enabled:
            async with aclosing(manage_context_budget(
                self.context, self.state, self.token_budget, tool_schemas,
                messages=prepared_context.messages,
                request_metadata=self.llm_request_metadata,
                phase="pre_turn" if self.state.iterations == 0 else "mid_turn",
            )) as budget_events:
                async for event in budget_events:
                    compacted = compacted or event.type == "context_compacted"
                    yield event
        if compacted and not self.state.stopped_reason:
            prepared_context = await prepare_turn_context(
                context=self.context,
                state=self.state,
                llm=self.llm,
                tool_schemas=tool_schemas,
                request_metadata=self.llm_request_metadata,
                metadata=self.metadata,
                external_metadata=self.external_metadata,
                tool_context=self.tool_context,
                turn_kernel=self.turn_kernel,
                run_id=self.run_record.run_id,
            )
            for warning_event in self._instruction_warning_events():
                yield warning_event

        if self.state.stopped_reason:
            if self.state.stopped_reason == "budget_exceeded":
                _, budget_events = await self.budget_runtime.apply_boundary(
                    TurnBudgetController.context_exhausted(),
                )
                for event in budget_events:
                    yield event
            yield self._result(
                action="terminate",
                tool_schema_state=tool_schema_state,
                initial_turn_pending=initial_turn_pending,
            )
            return


        self.context.begin_provider_request(prepared_context.messages, tool_schemas)
        if self.context._async_compaction is not None:
            self.context._async_compaction.maybe_start(self.context, self.state,
                execution=self.tool_context.model_execution, tools=tool_schemas,
                metadata=self.llm_request_metadata, run_context=self.tool_context.run_context,
                rollout_budget=self.budget_runtime.rollout_budget, phase="pre_turn", messages=prepared_context.messages)
        self.state.iterations += 1
        current_iteration_id = iteration_id(self.state)
        model_phase = "execute"
        model_phase_summary = "Model deciding next action"
        self.runtime.update_phase(
            self.run_record.run_id,
            model_phase,
            summary=model_phase_summary,
        )
        yield self._result(
            action="proceed",
            tool_schema_state=tool_schema_state,
            initial_turn_pending=initial_turn_pending,
            tool_schemas=tool_schemas,
            messages=prepared_context.messages,
            prompt_cache_safe_params=prepared_context.prompt_cache_safe_params,
            iteration_id_value=current_iteration_id,
        )

    async def _inject_parent_notifications(self) -> int:
        return await inject_parent_notifications(
            ctx=self.context,
            state=self.state,
            metadata=self.metadata,
            runtime=self.runtime,
            run_context=self.tool_context.run_context,
            parent_run_id=self.run_record.run_id,
            conversation_id=(
                self.run_record.conversation_id
                or str(self.metadata.get("conversation_id") or "")
            ),
            emit_event=self.emit_event,
        )

    def _instruction_warning_events(self) -> tuple[AgentEvent, ...]:
        take_warnings = getattr(self.context, "take_pending_instruction_warnings", None)
        if not callable(take_warnings):
            return ()
        warnings = tuple(take_warnings() or ())
        if not warnings:
            return ()
        conversation_id = str(
            getattr(self.run_record, "conversation_id", "")
            or self.metadata.get("conversation_id")
            or ""
        )
        return tuple(
            AgentEvent(
                type="system_notice",
                data={
                    "conversation_id": conversation_id,
                    "content": warning,
                    "message": warning,
                    "level": "warning",
                    "data": {"kind": "project_instructions_budget_warning"},
                },
            )
            for warning in warnings
        )

    def _maybe_inject_rollout_budget_reminder(self) -> None:
        from backend.agent.rollout_budget import (
            ROLLOUT_BUDGET_CONTENT_KIND,
            render_rollout_budget_reminder,
        )

        rollout_budget = getattr(self.budget_runtime, "rollout_budget", None)
        if rollout_budget is None:
            return
        thread_id = str(
            getattr(self.run_record, "conversation_id", "")
            or self.metadata.get("conversation_id")
            or getattr(self.tool_context, "conversation_id", "")
            or ""
        ).strip()
        if not thread_id:
            return
        compaction_gen = getattr(self.context, "compaction_count", None)
        if compaction_gen is None:
            compaction_gen = getattr(self.context, "_compaction_count", 0)
        window_id = str(
            self.metadata.get("_rollout_window_id")
            or f"window:{int(compaction_gen or 0)}"
        )
        reminder = rollout_budget.pending_reminder(thread_id, window_id)
        if reminder is None:
            return
        self.context.append_developer_context(
            render_rollout_budget_reminder(reminder.remaining_tokens),
            content_kind=ROLLOUT_BUDGET_CONTENT_KIND,
        )
        rollout_budget.mark_reminder_delivered(thread_id, window_id, reminder)

    @staticmethod
    def _result(
        *,
        action: Literal["proceed", "retry", "terminate"],
        tool_schema_state: TurnToolSchemaDerivation | None,
        initial_turn_pending: bool,
        tool_schemas: list[dict[str, Any]] | None = None,
        messages: list[LLMMessage] | None = None,
        prompt_cache_safe_params: dict[str, Any] | None = None,
        iteration_id_value: str = "",
    ) -> IterationAdmissionResult:
        return IterationAdmissionResult(
            action=action,
            tool_schema_state=tool_schema_state,
            initial_turn_pending=initial_turn_pending,
            tool_schemas=tool_schemas,
            messages=messages,
            prompt_cache_safe_params=prompt_cache_safe_params,
            iteration_id=iteration_id_value,
        )
