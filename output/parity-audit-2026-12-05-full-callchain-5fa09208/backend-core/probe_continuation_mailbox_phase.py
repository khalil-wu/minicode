"""Production continuation/queue/injection helpers with in-memory boundaries.

No Agent run, subprocess hook, provider call or database. The hook returns a
synthetic blocking HookResult; the mailbox source is an in-memory record list.
TurnKernel construction is skipped to avoid durable startup; its actual
observer/reopen methods, real queue, continuation helpers and injector run.
"""
import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from backend.agent.answer_acceptance import apply_stop_hook_policy
from backend.agent.context import ContextBuilder
from backend.agent.mailbox_delivery import inject_subagent_mailbox_updates
from backend.agent.provider_follow_up import retain_provider_follow_up
from backend.agent.run_context import RunContext
from backend.agent.runtime_records import SwarmMessageRecord
from backend.agent.state import AgentState
from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
from backend.agent.turn_input import TurnInputQueue
from backend.agent.turn_kernel import TurnKernel
from backend.hooks.manager import HookResult


class HookFixture:
    def has_hooks(self, event):
        return True

    async def run_stop(self, *args, **kwargs):
        return HookResult(blocked=True, feedback="Check one more thing.")


async def scenario(kind):
    queue = TurnInputQueue()
    queue.begin_turn("audit-run")
    reads = []
    mail = SwarmMessageRecord(message_id="mail", sender_id="child", recipient_id="parent",
        content="Queued child result.", seq=1, delivery_mode="queue_only")

    def list_messages(**kwargs):
        reads.append(kwargs)
        return [mail]

    runtime = SimpleNamespace(has_pending_agent_input=lambda **kwargs: False,
        list_swarm_messages=list_messages)
    owner = RunContext(turn_input_queue=queue, agent_runtime=runtime)
    kernel = TurnKernel.__new__(TurnKernel)
    kernel._turn_input_queue = queue
    kernel.runtime = runtime
    kernel.metadata = {"run_id": "audit-run"}
    kernel.run_record = SimpleNamespace(run_id="audit-run", conversation_id="audit-conv")
    context = ContextBuilder()
    state = AgentState(user_message="Hi")
    text = StreamTextState()
    text.record_visible_text("Candidate answer.")
    text.append_final_text("Candidate answer.", item_id="answer")
    text.saw_final_answer_phase = True
    item = {"type": "message", "id": "answer", "role": "assistant", "phase": "final_answer",
        "content": [{"type": "output_text", "text": "Candidate answer."}]}
    kernel.observe_completed_assistant_item(item)
    if kind == "stop_hook":
        context.bind_hook_manager(HookFixture())
        decision = await apply_stop_hook_policy(user_message="Hi", candidate_text="Candidate answer.",
            state=state, context_builder=context, stream_text=text,
            provider_phase="final_answer", provider_items=[item])
        action = decision.action
    else:
        stream = StreamAttemptState()
        stream.end_turn = False
        stream.response_phase = "final_answer"
        stream.response_items = [item]
        list(retain_provider_follow_up(state=state, stream_state=stream,
            stream_text=text, context_builder=context))
        action = "executor retries after retain_provider_follow_up (source; executor not run)"
    phase = queue.mailbox_phase.value
    before = await inject_subagent_mailbox_updates(ctx=context, state=state, metadata=kernel.metadata,
        conversation_id="audit-conv", run_context=owner)
    reads_before = len(reads)
    history_before = any("Queued child result." in message.content for message in context._history)
    kernel.accept_mailbox_after_tool_item()
    after = await inject_subagent_mailbox_updates(ctx=context, state=state, metadata=kernel.metadata,
        conversation_id="audit-conv", run_context=owner)
    assert phase == "next_turn" and before == 0 and reads_before == 0 and not history_before
    assert after == 1
    return {"case": kind, "action": action, "phase_after_continuation": phase,
        "mail_injected": before, "mailbox_fetches": reads_before,
        "history_contains_child_result_before_control": history_before,
        "explicit_reopen_control_injected": after,
        "history_contains_child_result_after_control": any(
            "Queued child result." in message.content for message in context._history)}


async def main():
    rows = [await scenario("stop_hook"), await scenario("end_turn_false")]
    print(json.dumps({"cases": rows,
        "scope": "Production observer/queue/continuation/injector with synthetic HookResult and memory mailbox; no full Agent, database, provider, hook subprocess or actual tool",
        "external_network_requests": 0}, indent=2))


asyncio.run(main())
