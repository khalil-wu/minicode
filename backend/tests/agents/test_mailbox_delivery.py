from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from typing import get_args

import httpx
import pytest

from backend.agent import runtime as runtime_module
from backend.agent.answer_acceptance import apply_stop_hook_policy
from backend.agent.context import ContextBuilder
from backend.agent.mailbox_delivery import (
    _parent_notification_model_input,
    inject_parent_notifications,
    inject_subagent_mailbox_updates,
)
from backend.agent.provider_follow_up import retain_provider_follow_up
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.runtime_records import SwarmMessageRecord
from backend.agent.state import AgentState
from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
from backend.agent.turn_input import TurnInputQueue
from backend.agent.turn_iteration_execution import TurnIterationExecutor
from backend.agent.turn_kernel import TurnKernel
from backend.config import LLMSettings
from backend.hooks.manager import HookResult
from backend.llm.base import LLMTurnContext
from backend.llm.openai_adapter import OpenAIAdapter
from backend.ws.events import ServerEventType
from backend.ws.run_manager import SessionRunManager


@pytest.mark.asyncio
async def test_new_parent_notification_is_rescheduled_after_an_inflight_wake(monkeypatch):
    manager = SessionRunManager(SimpleNamespace(session_id=""))
    first_started = asyncio.Event()
    release_first = asyncio.Event()
    second_started = asyncio.Event()
    attempted = []

    async def dispatch(conversation_id):
        generation = manager._notification_request_generation[conversation_id]
        attempted.append(generation)
        if len(attempted) == 1:
            first_started.set()
            await release_first.wait()
        manager._notification_attempt_generation[conversation_id] = generation
        if len(attempted) == 2:
            second_started.set()

    monkeypatch.setattr(manager, "_dispatch_parent_notification_wake", dispatch)
    manager._watched_notification_conversations.add("parent")
    try:
        manager._request_parent_notification_wake_on_loop("parent")
        await asyncio.wait_for(first_started.wait(), 1)
        manager._request_parent_notification_wake_on_loop("parent")
        release_first.set()
        await asyncio.wait_for(second_started.wait(), 1)
        assert attempted == [1, 2]
    finally:
        await manager.shutdown_notification_wakes()


@pytest.mark.asyncio
async def test_pending_mailbox_scheduler_retains_child_session_until_it_settles(monkeypatch):
    monkeypatch.setattr(runtime_module, "CANCELLATION_DRAIN_TIMEOUT_SECONDS", 0.01)
    runtime = object.__new__(AgentRuntime)
    runtime._subagent_mailbox_suspended = set()
    runtime._subagent_mailbox_resumers = {}
    release = asyncio.Event()
    started = asyncio.Event()

    async def scheduling():
        started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            await release.wait()

    task = asyncio.create_task(scheduling())
    runtime._subagent_mailbox_turns = {"child": (task, asyncio.get_running_loop().create_future())}
    await started.wait()
    try:
        assert not await runtime.close_subagent_session("child")
        assert runtime._subagent_mailbox_turns["child"][0] is task
        assert not task.done()
    finally:
        release.set()
        await task


def test_mailbox_event_is_part_of_the_server_protocol() -> None:
    assert "subagent.mailbox" in get_args(ServerEventType)


@pytest.mark.asyncio
async def test_core007_unsampled_mail_retained_after_summary_and_verified_before_ack():
    requests = []

    def local_compaction_response(request):
        requests.append(json.loads(request.content))
        events = [
            {
                "type": "response.output_item.done",
                "item": {"type": "compaction", "id": f"cmp-{len(requests)}", "encrypted_content": f"opaque-{len(requests)}"},
            },
            {
                "type": "response.completed",
                "response": {"id": f"resp-{len(requests)}", "status": "completed", "usage": {"input_tokens": 120, "output_tokens": 15}},
            },
        ]
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content="".join("data: " + json.dumps(v) + "\n\n" for v in events).encode(),
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(local_compaction_response)) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                provider="custom",
                model="audit-v2",
                base_url="https://fixture.invalid/v1",
                api_key="fixture",
                wire_api="responses",
                max_tokens=1024,
            ),
            http_client=client,
        )
        try:
            adapter.configure_remote_compaction("v2")
            builder = ContextBuilder(llm=adapter)
            builder.bind_llm_turn_context(LLMTurnContext())
            state = AgentState(user_message="Parent task")
            await builder.start_turn("Parent task", state)

            # Inject an earlier notification and mark it as sampled by regular inference.
            old_notif = {
                "notification_id": "notif-old",
                "kind": "subagent_completed",
                "status": "pending",
                "payload": {
                    "source_spawn_version": "v2",
                    "author_agent_path": "/root/old_child",
                    "recipient_agent_path": "/root",
                    "status": "completed",
                    "content": "Already sampled old child evidence",
                    "error": "",
                },
            }
            old_input = _parent_notification_model_input(old_notif, SimpleNamespace())
            builder.append_agent_input_messages([old_input])
            builder.mark_regular_inference_sampled(list(builder._history))

            # Now inject a new unsampled FINAL_ANSWER via production inject_parent_notifications.
            new_notif = {
                "notification_id": "notif-new",
                "kind": "subagent_completed",
                "status": "pending",
                "payload": {
                    "source_spawn_version": "v2",
                    "author_agent_path": "/root/child",
                    "recipient_agent_path": "/root",
                    "status": "completed",
                    "content": "Unsampled child evidence UNIQUE-472",
                    "error": "",
                },
            }
            acked = []
            runtime = SimpleNamespace(
                list_parent_notifications=lambda **_kw: [new_notif],
                list_swarm_messages=lambda **_kw: [],
                ack_parent_notification=lambda nid, **_kw: acked.append(nid),
                mark_parent_notification_delivered=lambda *_a, **_kw: None,
                mark_parent_notification_failed=lambda *_a, **_kw: None,
            )
            queue = TurnInputQueue()
            queue.begin_turn("audit-run")
            run_ctx = RunContext(turn_input_queue=queue, agent_runtime=runtime)
            injected = await inject_parent_notifications(
                ctx=builder,
                state=state,
                metadata={"run_id": "audit-run"},
                runtime=runtime,
                run_context=run_ctx,
                parent_run_id="audit-run",
                conversation_id="audit-conv",
            )
            assert injected == 1

            # Pre-turn V2 compaction runs before regular inference.
            await builder.compact(restore_state=state)
            after_first = adapter._build_responses_input(builder._history)
            types = [item.get("type") for item in after_first]
            assert "compaction" in types and "agent_message" in types
            # Compaction checkpoint MUST precede pending unsampled mail.
            assert types.index("compaction") < types.index("agent_message")
            agent_texts = [
                item["content"][0]["text"] for item in after_first if item.get("type") == "agent_message"
            ]
            assert any("UNIQUE-472" in t for t in agent_texts)
            assert not any("Already sampled old child" in t for t in agent_texts)
            assert state.prompt_context["delivered_parent_notification_ids"] == ["notif-new"]

            # A second compaction before regular inference STILL keeps the unsampled mail after summary.
            await builder.compact(restore_state=state)
            after_second = adapter._build_responses_input(builder._history)
            types2 = [item.get("type") for item in after_second]
            assert types2.index("compaction") < types2.index("agent_message")
            assert any("UNIQUE-472" in item["content"][0]["text"] for item in after_second if item.get("type") == "agent_message")

            # Regular inference succeeds with the compacted history -> ACK confirms notif-new and advances sampled_through.
            sampled_msgs = list(builder._history)
            builder.mark_regular_inference_sampled(sampled_msgs)
            executor = object.__new__(TurnIterationExecutor)
            executor.agent_state = state
            executor.run_record = SimpleNamespace(run_id="audit-run", conversation_id="audit-conv")
            executor.runtime = runtime
            executor._ack_consumed_parent_notifications(sampled_messages=sampled_msgs)
            assert acked == ["notif-new"]

            # After regular sampling, subsequent compaction filters out the now-sampled FINAL_ANSWER.
            await builder.compact(restore_state=state)
            after_sampled = adapter._build_responses_input(builder._history)
            assert [item for item in after_sampled if item.get("type") == "agent_message"] == []

            # Oversized (>10,000 tokens) unsampled mail is NOT retained and MUST NOT be falsely ACKed.
            huge_notif = {
                "notification_id": "notif-huge",
                "kind": "subagent_completed",
                "status": "pending",
                "payload": {
                    "source_spawn_version": "v2",
                    "author_agent_path": "/root/big",
                    "recipient_agent_path": "/root",
                    "status": "completed",
                    "content": "X" * 50_000,
                    "error": "",
                },
            }
            acked.clear()
            runtime_huge = SimpleNamespace(
                list_parent_notifications=lambda **_kw: [huge_notif],
                list_swarm_messages=lambda **_kw: [],
                ack_parent_notification=lambda nid, **_kw: acked.append(nid),
                mark_parent_notification_delivered=lambda *_a, **_kw: None,
                mark_parent_notification_failed=lambda *_a, **_kw: None,
            )
            await inject_parent_notifications(
                ctx=builder,
                state=state,
                metadata={"run_id": "audit-run"},
                runtime=runtime_huge,
                run_context=run_ctx,
                parent_run_id="audit-run",
                conversation_id="audit-conv",
            )
            await builder.compact(restore_state=state)
            after_huge = adapter._build_responses_input(builder._history)
            assert [item for item in after_huge if item.get("type") == "agent_message"] == []
            assert "delivered_parent_notification_ids" not in state.prompt_context
            executor.runtime = runtime_huge
            executor._ack_consumed_parent_notifications(sampled_messages=list(builder._history))
            assert acked == []
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["stop_hook", "end_turn_false"])
async def test_core011_continuation_reopens_mailbox_delivery_for_current_turn(kind):
    class BlockingHook:
        def has_hooks(self, _event):
            return True

        async def run_stop(self, *_args, **_kwargs):
            return HookResult(blocked=True, feedback="Check one more thing.")

    queue = TurnInputQueue()
    queue.begin_turn("audit-run")
    mail = SwarmMessageRecord(
        message_id="mail-1",
        sender_id="child",
        recipient_id="parent",
        content="Queued child result.",
        seq=1,
        delivery_mode="queue_only",
    )
    runtime = SimpleNamespace(
        has_pending_agent_input=lambda **_kw: False,
        list_swarm_messages=lambda **_kw: [mail],
    )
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
    item = {
        "type": "message",
        "id": "answer",
        "role": "assistant",
        "phase": "final_answer",
        "content": [{"type": "output_text", "text": "Candidate answer."}],
    }
    assert kernel.observe_completed_assistant_item(item) is True
    assert queue.mailbox_phase.value == "next_turn"

    if kind == "stop_hook":
        context.bind_hook_manager(BlockingHook())
        decision = await apply_stop_hook_policy(
            user_message="Hi",
            candidate_text="Candidate answer.",
            state=state,
            context_builder=context,
            stream_text=text,
            provider_phase="final_answer",
            provider_items=[item],
            turn_kernel=kernel,
        )
        assert decision.action == "retry"
    else:
        stream = StreamAttemptState()
        stream.end_turn = False
        stream.response_phase = "final_answer"
        stream.response_items = [item]
        list(
            retain_provider_follow_up(
                state=state,
                stream_state=stream,
                stream_text=text,
                context_builder=context,
                turn_kernel=kernel,
            )
        )

    assert queue.mailbox_phase.value == "current_turn"
    injected = await inject_subagent_mailbox_updates(
        ctx=context,
        state=state,
        metadata=kernel.metadata,
        conversation_id="audit-conv",
        run_context=owner,
    )
    assert injected == 1
    assert any("Queued child result." in m.content for m in context._history)

    # Sealed queue or wrong turn_id must NEVER be reopened.
    queue.seal_and_drain_commands()
    assert kernel.accept_mailbox_for_current_turn() is False
    assert queue.mailbox_phase.value == "sealed"
