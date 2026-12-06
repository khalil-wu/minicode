"""Small answer-acceptance policies with explicit loop actions."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

from backend.agent.answer_recovery import _retain_completed_answer
from backend.agent.message import AgentEvent
from backend.agent.provider_protocol import usage_terminal_projection
from backend.agent.response_utils import (
    append_assistant_history,
    provider_items_for_final_answer,
)
from backend.agent.terminal_projection import TurnTerminalProjection
from backend.hooks.manager import HookEvent


AcceptanceAction = Literal["accept", "retry", "terminate"]


@dataclass(frozen=True, slots=True)
class AcceptanceResult:
    action: AcceptanceAction
    events: tuple[AgentEvent | TurnTerminalProjection, ...] = ()


async def apply_stop_hook_policy(
    *,
    user_message: str,
    candidate_text: str,
    state: Any,
    context_builder: Any,
    stream_text: Any,
    provider_phase: str,
    provider_items: list[dict[str, Any]],
    memory_consolidation: bool = False,
    turn_usage: Any = None,
    turn_kernel: Any = None,
) -> AcceptanceResult:
    hook_manager = context_builder.hook_manager
    if memory_consolidation and hook_manager is not None:
        hook_manager = hook_manager.for_memory_consolidation()
    prompt_context = (
        state.prompt_context if isinstance(state.prompt_context, dict) else {}
    )
    subagent_id = str(prompt_context.get("subagent_id") or "").strip()
    agent_type = str(prompt_context.get("subagent") or "").strip()
    hook_event = HookEvent.SUBAGENT_STOP if subagent_id else HookEvent.STOP
    if not hook_manager or not hook_manager.has_hooks(hook_event):
        return AcceptanceResult("accept")
    if subagent_id:
        prompt_context.pop("subagent_stop_prevented_continuation", None)
        hook_result = await hook_manager.run_subagent_stop(
            subagent_id=subagent_id,
            agent_type=agent_type,
            status="completed",
            summary=candidate_text,
            stop_hook_active=state.stop_hook_feedback_count > 0,
        )
    else:
        hook_result = await hook_manager.run_stop(
            user_message,
            candidate_text,
            tool_results=state.tool_calls,
            stop_hook_active=state.stop_hook_feedback_count > 0,
        )
    from backend.agent.loop_hook_projection import hook_feedback_events

    notice_events = (
        (AgentEvent(type="system_notice", data={"content": hook_result.system_message}),)
        if hook_result.system_message
        else ()
    ) + tuple(
        hook_feedback_events(
            (hook_result,),
            default_event_name="SubagentStop" if subagent_id else "Stop",
        )
    )
    if memory_consolidation and (hook_result.blocked or hook_result.prevent_continuation):
        from backend.agent.turn_kernel import _set_terminal_reason

        _set_terminal_reason(state, "blocked", status="failed")
        terminal_events: list[AgentEvent | TurnTerminalProjection] = [
            *notice_events,
            AgentEvent.error(
                "Memory consolidation was rejected by a Stop hook.",
                recoverable=False,
                error_type="hook",
                error_code="memory_consolidation.stop_hook_rejected",
            ),
        ]
        if turn_usage is not None:
            terminal_events.append(usage_terminal_projection(turn_usage, status="failed"))
        return AcceptanceResult("terminate", tuple(terminal_events))
    # CC's common `continue:false` means the Stop hook explicitly prevents
    # another model continuation. The candidate answer is accepted as the
    # terminal response; it is not fed back as another retry prompt.
    if hook_result.prevent_continuation:
        if subagent_id:
            prompt_context["subagent_stop_prevented_continuation"] = True
        return AcceptanceResult("accept", notice_events)
    if not hook_result.blocked:
        return AcceptanceResult("accept", notice_events)
    feedback = str(hook_result.feedback or "").strip() or str(hook_result.message or "").strip()
    if not feedback:
        notice_events += (AgentEvent(type="system_notice", data={
            "content": f"{hook_event.value} hook 的继续指令为空，已忽略本次阻止。",
            "level": "warning",
        }),)
        return AcceptanceResult("accept", notice_events)

    # A blocking Stop hook starts another model turn in Codex/Claude Code. Keep
    # the live assistant item sealed and retained (matching history) instead of
    # cancelling it in the UI while keeping it in model history.
    state.stop_hook_feedback_count += 1
    state.mark_transition(
        "stop_hook_feedback",
        attempt=state.stop_hook_feedback_count,
    )
    if callable(getattr(stream_text, "start_agent_message", None)) and callable(
        getattr(stream_text, "complete_active_agent_message", None)
    ):
        retained_events = tuple(
            _retain_completed_answer(
                context_builder=context_builder,
                stream_text=stream_text,
                candidate_text=candidate_text,
                provider_phase=provider_phase,
                provider_items=provider_items,
            )
        )
        events = notice_events + retained_events
    else:
        completed = stream_text.cancel_active_agent_message()
        events = notice_events + ((completed,) if completed is not None else ())
        append_assistant_history(
            context_builder,
            candidate_text,
            phase=provider_phase or "final_answer",
            provider_items=provider_items_for_final_answer(provider_items),
            answer_source="retained",
        )
    context_builder.append_user(feedback)
    stream_text.reset_for_retry()
    if turn_kernel is not None:
        reopen = getattr(turn_kernel, "accept_mailbox_for_current_turn", None) or getattr(
            turn_kernel, "accept_mailbox_after_tool_item", None
        )
        if callable(reopen):
            reopen()
    return AcceptanceResult("retry", events)
