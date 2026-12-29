from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from backend.agent.async_compaction import AsyncCompaction
from backend.agent.context import CompactionNoopError, ContextBuilder
from backend.agent.context_window import ContextWindowConfig
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.turn_input import TurnInputQueue
from backend.agent.turn_iteration_execution import TurnIterationExecutor
from backend.config import LLMSettings, TokenBudget
from backend.feature_flags import FeatureFlags
from backend.llm.base import LLMMessage, UsageInfo
from backend.llm.openai_adapter import OpenAIAdapter
from backend.services.context_budget import manage_context_budget


def test_compaction_noop_does_not_poison_across_turn_failure_counter(monkeypatch):
    ctx = ContextBuilder(token_budget=TokenBudget(total=1000))
    ctx.configure_context_window(ContextWindowConfig(
        model_context_window=1000, model_auto_compact_token_limit=900,
    ))
    # The model window still applies when the optional token-budget tool
    # surface is disabled. Exercise that real normal-compaction owner.
    ctx.configure_context_window(None)
    ctx.record_actual_usage(UsageInfo(input_tokens=950))
    compact = AsyncMock(side_effect=CompactionNoopError())
    monkeypatch.setattr(ctx, "compact", compact)
    async def run():
        for _ in range(4):
            state = AgentState(user_message="continue")
            assert ctx.context_window_status(state)["token_limit_reached"]
            events = [event async for event in manage_context_budget(ctx, state, TokenBudget(total=1000), [])]
            assert [event.type for event in events] == ["item.started", "item.completed"]
            assert all(event.data["item"]["type"] == "context_compaction" for event in events)
            assert state.stopped_reason is None
    asyncio.run(run())
    assert compact.await_count == 4 and ctx.consecutive_autocompact_failures == 0


@pytest.mark.asyncio
async def test_w8rs1_14_post_turn_compaction_threshold_consumer_and_guards():
    requests = []

    def local_compaction_response(request):
        requests.append(json.loads(request.content))
        events = [
            {"type": "response.output_item.done", "item": {"type": "compaction", "id": "cmp-pt", "encrypted_content": "opaque-pt"}},
            {"type": "response.completed", "response": {"id": "resp-pt", "status": "completed",
                "output": [{"type": "compaction", "id": "cmp-pt", "encrypted_content": "opaque-pt"}],
                "usage": {"input_tokens": 90, "output_tokens": 10}}},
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
                model="audit-post-turn",
                base_url="https://fixture.invalid/v1",
                api_key="fixture",
                wire_api="responses",
            ),
            http_client=client,
        )
        adapter.configure_remote_compaction("v2")
        try:
            def make_ctx(threshold_percent: int, usage_tokens: int, *, token_budget: bool = False):
                ctx = ContextBuilder(llm=adapter)
                ctx._model_context_window_config = ContextWindowConfig.from_settings({
                    "model_context_window": 1000,
                    "model_post_turn_compact_threshold_percent": threshold_percent,
                })
                ctx._context_window_model_info = SimpleNamespace(
                    context_window=1000,
                    max_context_window=1000,
                    effective_context_window_percent=95,
                    auto_compact_token_limit=None,
                    model_messages={},
                    extra={},
                )
                if token_budget:
                    ctx._context_window_token_budget_enabled = True
                ctx._history = [
                    LLMMessage(role="user", content="task", is_user_input=True),
                    LLMMessage(role="assistant", content="completed answer"),
                ]
                ctx._context_window_state.last_response_total_tokens = usage_tokens
                ctx._context_window_state.last_usage_history_count = len(ctx._history)
                return ctx

            # 1) Threshold reached (600 >= 50% of 950), regular limit NOT reached (600 < 950), async OFF -> compacts!
            ctx = make_ctx(50, 600)
            state = AgentState(user_message="task")
            executor = object.__new__(TurnIterationExecutor)
            executor.context_builder = ctx
            executor.agent_state = state
            assert ctx.context_window_status()["turn_end_compaction_threshold_reached"] is True
            assert ctx.context_window_status()["token_limit_reached"] is False
            events = [ev.type async for ev in executor.settle_context(needs_follow_up=False, tool_schemas=[])]
            assert "context_compacted" in events
            assert ctx._compaction_count == 1
            assert state.stopped_reason is None

            # 2) Below threshold (300 < 475) -> no compaction.
            ctx_low = make_ctx(50, 300)
            executor_low = object.__new__(TurnIterationExecutor)
            executor_low.context_builder = ctx_low
            executor_low.agent_state = AgentState(user_message="task")
            assert [ev.type async for ev in executor_low.settle_context(needs_follow_up=False, tool_schemas=[])] == []
            assert ctx_low._compaction_count == 0

            # 3) Disabled threshold (0) -> no compaction.
            ctx_off = make_ctx(0, 600)
            executor_off = object.__new__(TurnIterationExecutor)
            executor_off.context_builder = ctx_off
            executor_off.agent_state = AgentState(user_message="task")
            assert [ev.type async for ev in executor_off.settle_context(needs_follow_up=False, tool_schemas=[])] == []
            assert ctx_off._compaction_count == 0

            # 4) Pending input in turn_kernel -> no compaction.
            ctx_pending = make_ctx(50, 600)
            q = TurnInputQueue()
            q.begin_turn("run-1")
            q.enqueue_command(SimpleNamespace(data={"content": "follow-up steer"}))
            assert q.pending_count() == 1
            executor_pending = object.__new__(TurnIterationExecutor)
            executor_pending.context_builder = ctx_pending
            executor_pending.agent_state = AgentState(user_message="task")
            executor_pending.turn_kernel = SimpleNamespace(has_pending_input=lambda: q.pending_count() > 0)
            assert [ev.type async for ev in executor_pending.settle_context(needs_follow_up=False, tool_schemas=[])] == []
            assert ctx_pending._compaction_count == 0

            # 5) Cancelled -> no compaction.
            ctx_cancel = make_ctx(50, 600)
            cancel_ev = asyncio.Event()
            cancel_ev.set()
            executor_cancel = object.__new__(TurnIterationExecutor)
            executor_cancel.context_builder = ctx_cancel
            executor_cancel.agent_state = AgentState(user_message="task")
            executor_cancel.tool_context = SimpleNamespace(cancel_event=cancel_ev)
            assert [ev.type async for ev in executor_cancel.settle_context(needs_follow_up=False, tool_schemas=[])] == []
            assert ctx_cancel._compaction_count == 0

            # 6) needs_follow_up=True -> no post-turn compaction.
            ctx_follow = make_ctx(50, 600)
            executor_follow = object.__new__(TurnIterationExecutor)
            executor_follow.context_builder = ctx_follow
            executor_follow.agent_state = AgentState(user_message="task")
            assert [ev.type async for ev in executor_follow.settle_context(needs_follow_up=True, tool_schemas=[])] == []
            assert ctx_follow._compaction_count == 0

            # 7) Compaction failure preserves the completed answer (does NOT set stopped_reason).
            ctx_fail = make_ctx(50, 600)
            fail_state = AgentState(user_message="task")
            async def boom(**_kw):
                raise RuntimeError("transient post-turn error")
            ctx_fail.compact = boom
            executor_fail = object.__new__(TurnIterationExecutor)
            executor_fail.context_builder = ctx_fail
            executor_fail.agent_state = fail_state
            fail_events = [ev async for ev in executor_fail.settle_context(needs_follow_up=False, tool_schemas=[])]
            assert any(ev.type == "item.completed" and ev.data["item"]["status"] == "failed" for ev in fail_events)
            assert fail_state.stopped_reason is None

            # 8) AsyncCompaction.maybe_start skips post_turn launch when foreground turn-end threshold is reached.
            ctx_async = make_ctx(50, 600)
            owner = AsyncCompaction()
            execution = SimpleNamespace(
                llm=adapter,
                model_info=ctx_async._context_window_model_info,
                config=SimpleNamespace(
                    feature_flags=FeatureFlags({"async_compaction": True}),
                    config_layer_stack=None,
                ),
            )
            owner.maybe_start(
                ctx_async,
                AgentState(user_message="task"),
                execution=execution,
                tools=[],
                metadata={},
                run_context=RunContext(),
                rollout_budget=SimpleNamespace(record_usage_total=lambda *_a: None),
                phase="post_turn",
            )
            assert owner.current is None
        finally:
            await adapter.aclose()
