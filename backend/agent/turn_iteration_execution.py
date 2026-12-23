"""Execute the provider/recovery/decision half of one Agent iteration."""

from __future__ import annotations

import asyncio
from contextlib import aclosing
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any, Literal, TYPE_CHECKING

from backend.agent.final_answer_orchestrator import (
    FinalAnswerOutcome,
    orchestrate_final_answer,
)
from backend.agent.message import AgentEvent
from backend.agent.provider_follow_up import retain_provider_follow_up
from backend.agent.provider_response_recovery import (
    PostStreamRecoveryResult,
    recover_provider_response,
)
from backend.agent.provider_stream_runtime import (
    ProviderStreamResult,
    stream_provider_response,
)
from backend.agent.policies.stream_retry import StreamRetryState
from backend.agent.provider_attempt import provider_progress_id
from backend.agent.provider_stream_error_event import ProviderErrorEventResult, handle_provider_error_event
from backend.agent.stream_attempt import StreamTextState
from backend.agent.streaming_tool_execution import StreamingToolExecution
from backend.agent.stream_sanitizer import scrub_thinking_tags
from backend.agent.terminal_projection import TurnTerminalProjection
from backend.agent.swarm_store import MAILBOX_MESSAGE_LEASE_MS
from backend.agent.tool_turn_runtime import ToolTurnResult, execute_tool_turn
from backend.agent.turn_recovery_runtime import (
    degrade_and_finish,
    recover_withheld_error,
)
from backend.agent.token_budget_runtime import settle_context_window



if TYPE_CHECKING:
    from backend.agent.answer_committer import AnswerCommitter
    from backend.agent.context import ContextBuilder
    from backend.agent.error_withholding import ErrorWithholdingController
    from backend.agent.policies.stream_retry import StreamRetryPolicy
    from backend.agent.provider_completion import ProviderCompletionCoordinator
    from backend.agent.query_chain import QueryChainTracking
    from backend.agent.runtime import AgentRuntime
    from backend.agent.runtime_records import AgentRunRecord
    from backend.agent.state import AgentState
    from backend.agent.turn_budget import TurnBudgetController, TurnDeadlineController
    from backend.agent.turn_budget_runtime import TurnBudgetRuntime
    from backend.agent.turn_kernel import TurnKernel
    from backend.config import AgentSettings
    from backend.llm.base import LLMAdapter, LLMMessage, UsageInfo
    from backend.permissions.checker import PermissionChecker
    from backend.permissions.context import PermissionContext, ToolExecutionContext
    from backend.skills.manager import SkillManager
    from backend.tools.registry import ToolRegistry

@dataclass(slots=True)
class IterationExecutionState:
    turn_usage: UsageInfo
    tool_batch_count: int
    degraded_reason: str
    stream_text: StreamTextState


@dataclass(slots=True)
class IterationExecutionResult:
    action: Literal["retry", "terminate"]
    state: IterationExecutionState
    stream_text: StreamTextState


class TurnIterationExecutor:
    """Compose the already-isolated provider, recovery, answer and tool runtimes.

    The outer loop owns turn lifetime.  This object owns one admitted model
    iteration and returns only the state needed by the next iteration.
    """

    async def settle_context(self, *, needs_follow_up, tool_schemas):
        async for event in settle_context_window(self.context_builder, self.agent_state, needs_follow_up=needs_follow_up):
            yield event
        tool_context = getattr(self, "tool_context", None)
        turn_kernel = getattr(self, "turn_kernel", None)
        request_metadata = getattr(self, "llm_request_metadata", None)
        cancel_event = getattr(tool_context, "cancel_event", None)
        if not needs_follow_up:
            from backend.services.context_budget import run_post_turn_compaction

            async for event in run_post_turn_compaction(
                self.context_builder,
                self.agent_state,
                tool_schemas,
                request_metadata=request_metadata,
                turn_kernel=turn_kernel,
                cancel_event=cancel_event,
            ):
                yield event
        owner = self.context_builder._async_compaction
        if owner is not None and tool_context is not None:
            budget_runtime = getattr(self, "budget_runtime", None)
            owner.maybe_start(
                self.context_builder,
                self.agent_state,
                execution=tool_context.model_execution,
                tools=tool_schemas,
                metadata=request_metadata,
                run_context=tool_context.run_context,
                rollout_budget=budget_runtime.rollout_budget if budget_runtime is not None else None,
                phase="post_turn",
            )

    def __init__(
        self,
        *,
        llm: LLMAdapter,
        llm_request_metadata: dict[str, Any],
        provider_completion: ProviderCompletionCoordinator,
        state: AgentState,
        context_builder: ContextBuilder,
        turn_kernel: TurnKernel,
        budget_runtime: TurnBudgetRuntime,
        settings: AgentSettings,
        tool_registry: ToolRegistry,
        permission_checker: PermissionChecker,
        effective_permission_context: PermissionContext,
        tool_context: ToolExecutionContext,
        turn_start_tool_call_count: int,
        turn_started_at: float,
        stream_retry_policy: StreamRetryPolicy,
        error_controller: ErrorWithholdingController,
        user_message: str,
        chain: QueryChainTracking,
        approval_handler: Any,
        skill_manager: SkillManager | None,
        runtime: AgentRuntime,
        run_record: AgentRunRecord,
        metadata: dict[str, Any],
        deadline_controller: TurnDeadlineController,
        answer_committer: AnswerCommitter,
        emit_event: Any,
        turn_budget_controller: TurnBudgetController,
    ) -> None:
        self.llm = llm
        self.llm_request_metadata = llm_request_metadata
        self.provider_completion = provider_completion
        self.agent_state = state
        self.context_builder = context_builder
        self.turn_kernel = turn_kernel
        self.budget_runtime = budget_runtime
        self.settings = settings
        self.tool_registry = tool_registry
        self.permission_checker = permission_checker
        self.effective_permission_context = effective_permission_context
        self.tool_context = tool_context
        self.turn_start_tool_call_count = turn_start_tool_call_count
        self.turn_started_at = turn_started_at
        self.stream_retry_policy = stream_retry_policy
        self.stream_retry_state = StreamRetryState()
        self.error_controller = error_controller
        self.user_message = user_message
        self.chain = chain
        self.approval_handler = approval_handler
        self.skill_manager = skill_manager
        self.runtime = runtime
        self.run_record = run_record
        self.metadata = metadata
        self.deadline_controller = deadline_controller
        self.answer_committer = answer_committer
        self.emit_event = emit_event
        self.turn_budget_controller = turn_budget_controller

    def _ack_consumed_parent_notifications(
        self, *, sampled_messages: list[LLMMessage] | None = None
    ) -> None:
        prompt_context = (
            self.agent_state.prompt_context
            if isinstance(self.agent_state.prompt_context, dict)
            else {}
        )
        raw_ids = prompt_context.get("delivered_parent_notification_ids", [])
        notification_ids = [
            str(value or "").strip() for value in raw_ids if str(value or "").strip()
        ]
        ack = getattr(self.runtime, "ack_parent_notification", None)
        if not notification_ids or not callable(ack):
            return
        evidence = prompt_context.get("delivered_parent_notification_evidence")
        present: set[str] | None = None
        if sampled_messages is not None and isinstance(evidence, dict) and evidence:
            from backend.agent.mailbox_delivery import collect_message_delivery_fingerprints

            present = collect_message_delivery_fingerprints(sampled_messages)
        parent_run_id = str(getattr(self.run_record, "run_id", "") or "")
        conversation_id = str(getattr(self.run_record, "conversation_id", "") or "")
        for notification_id in notification_ids:
            if present is not None and notification_id in evidence and evidence[notification_id] not in present:
                # Dropped before regular sampling: do not falsely acknowledge.
                evidence.pop(notification_id, None)
                continue
            ack(
                notification_id,
                parent_run_id=parent_run_id,
                conversation_id=conversation_id,
            )
            if isinstance(evidence, dict):
                evidence.pop(notification_id, None)
        prompt_context.pop("delivered_parent_notification_ids", None)
        if isinstance(evidence, dict) and not evidence:
            prompt_context.pop("delivered_parent_notification_evidence", None)
        self.agent_state.prompt_context = prompt_context

    def _ack_consumed_swarm_messages(
        self, *, sampled_messages: list[LLMMessage] | None = None
    ) -> None:
        prompt_context = (
            self.agent_state.prompt_context
            if isinstance(self.agent_state.prompt_context, dict)
            else {}
        )
        claims = prompt_context.get("delivered_swarm_message_claims")
        ack = getattr(self.runtime, "ack_swarm_message_claims", None)
        if not isinstance(claims, list) or not claims or not callable(ack):
            return
        evidence = prompt_context.get("delivered_swarm_claim_evidence")
        sampled_claims = claims
        unsampled_claims: list[Any] = []
        if sampled_messages is not None and isinstance(evidence, dict) and evidence:
            from backend.agent.mailbox_delivery import collect_message_delivery_fingerprints

            present = collect_message_delivery_fingerprints(sampled_messages)
            sampled_claims = []
            for claim in claims:
                token = str(getattr(claim, "claim_token", "") or "")
                if token in evidence and evidence[token] not in present:
                    unsampled_claims.append(claim)
                    evidence.pop(token, None)
                else:
                    sampled_claims.append(claim)
        if unsampled_claims:
            release = getattr(self.runtime, "release_swarm_message_claims", None)
            if callable(release):
                release(unsampled_claims)
        if not sampled_claims:
            prompt_context.pop("delivered_swarm_message_claims", None)
            if isinstance(evidence, dict) and not evidence:
                prompt_context.pop("delivered_swarm_claim_evidence", None)
            self.agent_state.prompt_context = prompt_context
            return
        acked = int(ack(sampled_claims) or 0)
        if acked == len(sampled_claims):
            if isinstance(evidence, dict):
                for claim in sampled_claims:
                    evidence.pop(str(getattr(claim, "claim_token", "") or ""), None)
                if not evidence:
                    prompt_context.pop("delivered_swarm_claim_evidence", None)
            prompt_context.pop("delivered_swarm_message_claims", None)
            self.agent_state.prompt_context = prompt_context
            return
        self.agent_state.mark_transition(
            "subagent_mailbox_ack_fenced",
            claimed=len(sampled_claims),
            acked=acked,
        )

    async def _ack_consumed_parent_notifications_async(
        self, *, sampled_messages: list[LLMMessage] | None = None
    ) -> None:
        from backend.async_cleanup import to_thread_cancel_safe

        await to_thread_cancel_safe(
            self._ack_consumed_parent_notifications,
            sampled_messages=sampled_messages,
        )

    async def _renew_swarm_claims_once_async(self) -> None:
        from backend.async_cleanup import to_thread_cancel_safe

        prompt_context = (
            self.agent_state.prompt_context
            if isinstance(self.agent_state.prompt_context, dict)
            else {}
        )
        claims = prompt_context.get("delivered_swarm_message_claims")
        renew = getattr(self.runtime, "renew_swarm_message_claims", None)
        if not isinstance(claims, list) or not claims or not callable(renew):
            return
        await to_thread_cancel_safe(renew, claims, lease_ms=MAILBOX_MESSAGE_LEASE_MS)

    async def _ack_consumed_swarm_messages_async(
        self, *, sampled_messages: list[LLMMessage] | None = None
    ) -> None:
        from backend.async_cleanup import to_thread_cancel_safe

        await to_thread_cancel_safe(
            self._ack_consumed_swarm_messages,
            sampled_messages=sampled_messages,
        )

    async def _renew_swarm_message_claims(self, stop: asyncio.Event) -> None:
        """Keep claimed mailbox input fenced for the whole provider request."""
        from backend.async_cleanup import to_thread_cancel_safe

        prompt_context = (
            self.agent_state.prompt_context
            if isinstance(self.agent_state.prompt_context, dict)
            else {}
        )
        claims = prompt_context.get("delivered_swarm_message_claims")
        renew = getattr(self.runtime, "renew_swarm_message_claims", None)
        if not isinstance(claims, list) or not claims or not callable(renew):
            return
        lease_ms = MAILBOX_MESSAGE_LEASE_MS
        heartbeat_seconds = lease_ms / 3 / 1000
        while True:
            try:
                await asyncio.wait_for(stop.wait(), timeout=heartbeat_seconds)
                return
            except asyncio.TimeoutError:
                renewed = int(
                    (await to_thread_cancel_safe(renew, claims, lease_ms=lease_ms)) or 0
                )
                if renewed != len(claims):
                    self.agent_state.mark_transition(
                        "subagent_mailbox_lease_fenced",
                        claimed=len(claims),
                        renewed=renewed,
                    )
                    return

    async def execute(
        self,
        *,
        messages: list[LLMMessage],
        tool_schemas: list[dict[str, Any]],
        prompt_cache_safe_params: dict[str, Any],
        iteration_id: str,
        execution_state: IterationExecutionState,
    ) -> AsyncIterator[AgentEvent | TurnTerminalProjection | IterationExecutionResult]:
        stream_text = StreamTextState(
            iteration_id=iteration_id,
            project_commentary_as_message=self.tool_context.run_context.app_server_message_phases,
        )
        execution_state.stream_text = stream_text
        streaming_tools = StreamingToolExecution(self, iteration_id)
        provider_stream_result = None
        lease_stop = asyncio.Event()
        lease_task = asyncio.create_task(
            self._renew_swarm_message_claims(lease_stop),
            name=f"mailbox-claim-heartbeat-{iteration_id}",
        )
        try:
            async with aclosing(streaming_tools.project(stream_provider_response(
                llm=self.llm,
                messages=messages,
                tool_schemas=tool_schemas,
                llm_request_metadata=self.llm_request_metadata,
                prompt_cache_safe_params=prompt_cache_safe_params,
                provider_completion=self.provider_completion,
                state=self.agent_state,
                context_builder=self.context_builder,
                turn_kernel=self.turn_kernel,
                budget_runtime=self.budget_runtime,
                turn_usage=execution_state.turn_usage,
                settings=self.settings,
                tool_registry=self.tool_registry,
                tool_context=self.tool_context,
                iteration_limit=self.turn_budget_controller.max_iterations,
                tool_batch_count=execution_state.tool_batch_count,
                iteration_id_value=iteration_id,
                stream_retry_policy=self.stream_retry_policy,
                error_controller=self.error_controller,
                chain=self.chain,
                stream_text=stream_text,
                degrade_and_finish=degrade_and_finish,
                recover_withheld_error=recover_withheld_error,
                tool_stream=streaming_tools,
                retry_state=self.stream_retry_state,
            ))) as owned_events:
                async for update in owned_events:
                    if isinstance(update, ProviderStreamResult):
                        provider_stream_result = update
                    else:
                        yield update
        finally:
            lease_stop.set()
            lease_task.cancel()
            await asyncio.gather(lease_task, return_exceptions=True)
        if provider_stream_result is None:
            raise RuntimeError("provider stream runtime returned without a result")

        execution_state.turn_usage = provider_stream_result.turn_usage
        self.llm = self.tool_context.llm
        stream_state = provider_stream_result.stream_state
        stream_text = provider_stream_result.stream_text
        execution_state.stream_text = stream_text
        if provider_stream_result.recovery_error is not None:
            # StreamingToolExecution has drained and journaled every committed
            # call, proving the provider consumed the request and emitted tool
            # calls whose results are retained. Ack consumed mailbox/outbox
            # input now so retries do not re-deliver already-processed messages.
            if getattr(stream_state, "committed_tool_ids", None):
                await self._ack_consumed_swarm_messages_async()
                await self._ack_consumed_parent_notifications_async()
            recovery = None
            async for update in handle_provider_error_event(
                provider_stream_result.recovery_error, state=self.agent_state,
                context_builder=self.context_builder, turn_kernel=self.turn_kernel,
                provider_attempt=provider_stream_result.provider_attempt, stream_state=stream_state,
                stream_text=stream_text, pending_tool_calls=stream_state.tool_calls,
                usage=provider_stream_result.usage, turn_usage=execution_state.turn_usage,
                stream_retry_policy=self.stream_retry_policy, stream_attempt=self.stream_retry_state.request_attempt,
                stream_recovery_attempted=False, budget_runtime=self.budget_runtime,
                error_controller=self.error_controller, iteration_id_value=iteration_id,
                cancel_event=self.tool_context.cancel_event, degrade_and_finish=degrade_and_finish,
                recover_withheld_error=recover_withheld_error, max_retries=self.settings.stream_max_attempts,
                query_source=str(self.llm_request_metadata.get("query_source") or "user"),
                retry_state=self.stream_retry_state, progress_id=provider_progress_id(iteration_id, self.run_record.run_id),
                switch_transport=getattr(self.llm, "try_fallback_transport", lambda: False), retained_tools=True,
                connection_retries_enabled=False,
                retry_after_deadline=provider_stream_result.retry_after_deadline,
            ):
                if isinstance(update, ProviderErrorEventResult):
                    recovery = update
                else:
                    yield update
            if recovery is None:
                raise RuntimeError("Committed response recovery returned without a result")
            if recovery.action != "retry":
                yield IterationExecutionResult(action="terminate", state=execution_state, stream_text=stream_text)
                return
            self.stream_retry_state.request_attempt = recovery.stream_attempt
            if not provider_stream_result.interrupted_desktop_response:
                self.context_builder.append_user_context(
                    "The provider response stopped after completed tool calls were accepted. Their results are retained. "
                    "Continue from those results; do not repeat successful operations just to replay the interrupted response."
                )
            # Re-enter the outer iteration loop to rebuild context and retry;
            # never fall through into normal response recovery/finalization.
            yield IterationExecutionResult(action="retry", state=execution_state, stream_text=stream_text)
            return
        else:
            self.stream_retry_state = StreamRetryState()
        if provider_stream_result.action != "proceed":
            # Only ack when the provider actually succeeded ("proceed"); failed
            # terminations and retries must keep unconsumed outbox/mailbox items
            # replayable. Refresh the mailbox lease before entering retry backoff.
            if provider_stream_result.action == "retry":
                await self._renew_swarm_claims_once_async()
            yield IterationExecutionResult(
                action=provider_stream_result.action,
                state=execution_state,
                stream_text=stream_text,
            )
            return
        mark_sampled = getattr(self.context_builder, "mark_regular_inference_sampled", None)
        if callable(mark_sampled):
            mark_sampled(messages)
        await self._ack_consumed_swarm_messages_async(sampled_messages=messages)
        await self._ack_consumed_parent_notifications_async(sampled_messages=messages)

        if stream_state.end_turn is False and not stream_state.tool_calls:
            for event in retain_provider_follow_up(state=self.agent_state, stream_state=stream_state,
                stream_text=stream_text, context_builder=self.context_builder, turn_kernel=self.turn_kernel):
                yield event
            async for event in self.settle_context(needs_follow_up=True, tool_schemas=tool_schemas):
                yield event
            yield IterationExecutionResult(action="retry", state=execution_state, stream_text=stream_text)
            return

        post_stream_result = None
        async with aclosing(recover_provider_response(
            state=self.agent_state,
            stream_state=stream_state,
            stream_text=stream_text,
            tool_tracker=provider_stream_result.tool_tracker,
            context_builder=self.context_builder,
            budget_runtime=self.budget_runtime,
            turn_usage=execution_state.turn_usage,
            finish_reason=provider_stream_result.finish_reason,
            scrub_text=scrub_thinking_tags,
            tool_batch_count=execution_state.tool_batch_count,
            degraded_reason=execution_state.degraded_reason,
        )) as owned_events:
            async for update in owned_events:
                if isinstance(update, PostStreamRecoveryResult):
                    post_stream_result = update
                else:
                    yield update
        if post_stream_result is None:
            raise RuntimeError("post-stream recovery returned without a result")
        execution_state.tool_batch_count = post_stream_result.tool_batch_count
        execution_state.degraded_reason = post_stream_result.degraded_reason
        if post_stream_result.action != "proceed":
            yield IterationExecutionResult(
                action=post_stream_result.action,
                state=execution_state,
                stream_text=stream_text,
            )
            return

        pending_tool_calls = stream_state.tool_calls
        if not pending_tool_calls:
            side_calls = self.metadata.get("_side_calls")
            if isinstance(side_calls, list) and side_calls:
                stream_state.raw_done["side_calls"] = [
                    dict(item) for item in side_calls if isinstance(item, dict)
                ]
            final_answer_outcome = None
            async with aclosing(orchestrate_final_answer(
                user_message=self.user_message,
                state=self.agent_state,
                context_builder=self.context_builder,
                stream_text=stream_text,
                turn_kernel=self.turn_kernel,
                turn_usage=execution_state.turn_usage,
                provider_phase=provider_stream_result.response_phase,
                provider_items=stream_state.response_items,
                runtime=self.runtime,
                run_record=self.run_record,
                answer_committer=self.answer_committer,
                finish_reason=provider_stream_result.finish_reason,
                provider_raw_final_text=stream_state.raw_final_text,
                provider_raw_done=stream_state.raw_done,
                degraded_reason=execution_state.degraded_reason,
                has_non_text_result=stream_state.has_non_text_result,
                budget_runtime=self.budget_runtime,
                tool_context=self.tool_context,
            )) as owned_events:
                async for update in owned_events:
                    if isinstance(update, FinalAnswerOutcome):
                        final_answer_outcome = update
                    else:
                        yield update
            if final_answer_outcome is None:
                raise RuntimeError(
                    "final-answer orchestrator returned without an outcome"
                )
            execution_state.degraded_reason = final_answer_outcome.degraded_reason
            async for event in self.settle_context(
                tool_schemas=tool_schemas,
                needs_follow_up=final_answer_outcome.action == "retry",
            ):
                yield event
            yield IterationExecutionResult(
                action=(
                    "retry" if final_answer_outcome.action == "retry" else "terminate"
                ),
                state=execution_state,
                stream_text=stream_text,
            )
            return

        tool_turn_result = None
        async with aclosing(execute_tool_turn(
            pending_tool_calls=pending_tool_calls,
            provider_phase=provider_stream_result.response_phase,
            provider_items=stream_state.response_items,
            tool_batch_count=execution_state.tool_batch_count,
            turn_start_tool_call_count=self.turn_start_tool_call_count,
            state=self.agent_state,
            context_builder=self.context_builder,
            stream_state=stream_state,
            stream_text=stream_text,
            tool_tracker=provider_stream_result.tool_tracker,
            tool_registry=self.tool_registry,
            permission_checker=self.permission_checker,
            approval_handler=self.approval_handler,
            skill_manager=self.skill_manager,
            tool_context=self.tool_context,
            turn_kernel=self.turn_kernel,
            settings=self.settings,
            turn_budget_controller=self.turn_budget_controller,
            budget_runtime=self.budget_runtime,
            deadline_controller=self.deadline_controller,
            record_tool_call=self.chain.record_tool_call,
            streamed_execution=streaming_tools if streaming_tools.started else None,
        )) as owned_events:
            async for update in owned_events:
                if isinstance(update, ToolTurnResult):
                    tool_turn_result = update
                else:
                    yield update
        if tool_turn_result is None:
            raise RuntimeError("tool turn runtime returned without a result")
        execution_state.tool_batch_count = tool_turn_result.tool_batch_count
        if tool_turn_result.action != "terminate":
            async for event in self.settle_context(needs_follow_up=True, tool_schemas=tool_schemas):
                yield event
        yield IterationExecutionResult(
            action=("terminate" if tool_turn_result.action == "terminate" else "retry"),
            state=execution_state,
            stream_text=stream_text,
        )
