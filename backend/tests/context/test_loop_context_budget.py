import asyncio
from types import SimpleNamespace

import pytest

from backend.agent.state import AgentState
from backend.agent.context import ContextBuilder
from backend.config import TokenBudget
from backend.services.context_budget import build_context_budget_snapshot, manage_context_budget
from backend.hooks.manager import HookEvent, HookResult
from backend.hooks.models import HookContext
from backend.tests.context.test_codex_context_window import WindowModel


async def _collect(ctx, state, budget):
    return [
        event
        async for event in manage_context_budget(ctx, state, budget, tool_schemas=[])
    ]


def test_context_budget_snapshot_does_not_hide_tool_schema_failure() -> None:
    class _Registry:
        def get_schemas(self, **_kwargs):
            raise RuntimeError("tool schema discovery failed")

    session = SimpleNamespace(
        last_agent_state=None,
        tool_registry=_Registry(),
        permission_checker=None,
        permission_context=None,
    )

    with pytest.raises(RuntimeError, match="tool schema discovery failed"):
        build_context_budget_snapshot(session, object())


class _BudgetCtx(ContextBuilder):
    """Control compaction results while using the declared model window rules."""

    def __init__(self, *, token_usage: int, after_compact_usage: int | None = None,
                 model_window: int = 1000) -> None:
        self._fixture_usage = token_usage
        super().__init__(llm=WindowModel([], window=model_window), token_budget=TokenBudget(total=model_window))
        self.after_compact_usage = after_compact_usage
        self.compact_calls = 0

    @property
    def token_usage(self):
        return self._fixture_usage

    @token_usage.setter
    def token_usage(self, value):
        self._fixture_usage = value
        self._invalidate_context_window_usage()

    def get_budget_snapshot(self, state=None, *, tool_schemas=None, messages=None):
        return {"used": self.token_usage, "total": self._budget.total, "breakdown": {}}

    async def compact(self, *args, **kwargs):
        self.compact_calls += 1
        if self.after_compact_usage is not None:
            self.token_usage = self.after_compact_usage
        return "normal summary"

    def context_ledger(self):
        return {
            "estimated_tokens": self.token_usage,
            "actual_tokens": self.token_usage,
            "compaction_count": self.compact_calls,
            "entries": [{
                "category": "history",
                "label": "History",
                "estimated_tokens": self.token_usage,
                "item_count": 1,
                "source_count": 0,
                "sources": [],
            }],
        }


@pytest.mark.parametrize("reserve", [0, 150, 500])
def test_manage_context_budget_stays_below_source_limit_independently_of_response_reserve(reserve) -> None:
    ctx = _BudgetCtx(token_usage=899)
    state = AgentState(user_message="continue")

    events = asyncio.run(_collect(ctx, state, TokenBudget(total=1000, response_reserve=reserve)))

    assert events == []
    assert ctx.compact_calls == 0


def test_ordinary_compaction_uses_one_exact_cold_request_measurement_without_a_warning():
    from unittest.mock import Mock
    from backend.llm.base import LLMMessage

    budget = TokenBudget(total=200_000)
    context = ContextBuilder(llm=WindowModel([], window=200_000), token_budget=budget)
    context.get_budget_snapshot = Mock(wraps=context.get_budget_snapshot)
    messages = [LLMMessage(role="user", content="x" * (170_000 * 4))]
    state = AgentState(user_message="continue")
    async def collect():
        return [event async for event in manage_context_budget(context, state, budget, [], messages=messages)]
    events = asyncio.run(collect())
    assert events == []
    context.get_budget_snapshot.assert_called_once()
    assert context.get_budget_snapshot.call_args.kwargs["messages"] is messages


def test_manage_context_budget_lets_the_provider_decide_when_the_estimate_stays_high() -> None:
    """A compaction that leaves the local estimate above the trigger is not a failure.

    The estimate over-counts tool schemas; the provider accepted prompts the
    estimate rejected. The turn proceeds and a real prompt-too-long response
    drives reactive recovery instead.
    """

    ctx = _BudgetCtx(token_usage=950, after_compact_usage=930)
    state = AgentState(user_message="continue")

    events = asyncio.run(_collect(ctx, state, TokenBudget(total=1000)))

    assert [event.type for event in events] == ["item.started", "context_compacted", "item.completed"]
    compacted = next(event for event in events if event.type == "context_compacted")
    assert compacted.data["before_tokens"] == 950
    assert compacted.data["after_tokens"] == 930
    assert compacted.data["retained_categories"] == ["history"]
    assert state.stopped_reason is None
    assert ctx.compact_calls == 1


def test_manage_context_budget_emits_one_compaction_at_the_inclusive_source_limit() -> None:
    ctx = _BudgetCtx(token_usage=900, after_compact_usage=500)
    state = AgentState(user_message="continue")

    events = asyncio.run(_collect(ctx, state, TokenBudget(total=1000)))

    assert [event.type for event in events] == ["item.started", "context_compacted", "item.completed"]
    assert ctx.compact_calls == 1


def test_autocompact_failure_counter_is_owned_by_context_across_turn_states() -> None:
    class _FailingCtx(_BudgetCtx):
        async def compact(self, *args, **kwargs):
            self.compact_calls += 1
            raise RuntimeError("cannot compact")

    ctx = _FailingCtx(token_usage=900)
    for _ in range(3):
        events = asyncio.run(
            _collect(ctx, AgentState(user_message="continue"), TokenBudget(total=1000))
        )
        assert events[-1].type == "error"

    assert ctx.consecutive_autocompact_failures == 3
    fourth = asyncio.run(
        _collect(ctx, AgentState(user_message="continue"), TokenBudget(total=1000))
    )
    assert fourth[0].data["error_code"] == "autocompact_circuit_open"
    assert ctx.compact_calls == 3


def test_compaction_boundary_uses_estimate_until_post_compaction_actual_is_known() -> None:
    class _EstimatedAfterCompactCtx(_BudgetCtx):
        def context_ledger(self):
            ledger = super().context_ledger()
            ledger["actual_tokens"] = self.token_usage if self.compact_calls == 0 else 0
            return ledger

    ctx = _EstimatedAfterCompactCtx(token_usage=900, after_compact_usage=500)
    state = AgentState(user_message="continue")

    events = asyncio.run(_collect(ctx, state, TokenBudget(total=1000)))

    compacted = next(event for event in events if event.type == "context_compacted")
    assert compacted.data["before_tokens"] == 900
    assert compacted.data["after_tokens"] == 500
    assert compacted.data["ledger"]["actual_tokens"] == 0


def test_pre_compact_blocked_is_reported_without_vetoing_compaction() -> None:
    """cc's PreCompact exit-code-2 never vetoes compaction (hooks.ts); the
    message is recorded and the context is compacted anyway."""

    class _HookManager:
        def has_hooks(self, event):
            return event == HookEvent.PRE_COMPACT

        async def run_pre_compact(self, **_kwargs):
            return HookResult(blocked=True, message="keep the original context")

    ctx = _BudgetCtx(token_usage=900, after_compact_usage=500)
    ctx.bind_hook_manager(_HookManager())
    state = AgentState(user_message="continue")

    events = asyncio.run(_collect(ctx, state, TokenBudget(total=1000)))

    assert ctx.compact_calls == 1
    assert "pre_compact_blocked" not in [event.data.get("error_code") for event in events]
    assert state.stopped_reason != "budget_exceeded"


def test_compact_hook_messages_are_visible_without_becoming_model_instructions() -> None:
    class _HookAwareCtx(_BudgetCtx):
        def __init__(self):
            super().__init__(token_usage=900, after_compact_usage=500)
            self.user_context: list[str] = []
            self.system_notes: list[str] = []

        def append_user_context(self, content: str) -> None:
            self.user_context.append(content)

        def append_system_note(self, content: str) -> None:
            self.system_notes.append(content)

    class _HookManager:
        def has_hooks(self, event):
            return event in {HookEvent.PRE_COMPACT, HookEvent.POST_COMPACT}

        async def run_pre_compact(self, **_kwargs):
            return HookResult(custom_instructions="retain the API contract")

        async def run_post_compact(self, **_kwargs):
            return HookResult(
                additional_contexts=(HookContext("post-compact context"),),
                system_message="post-compact system note",
            )

    ctx = _HookAwareCtx()
    ctx.bind_hook_manager(_HookManager())
    state = AgentState(user_message="continue")
    compact_focus: list[str] = []

    async def compact(*args, **kwargs):
        del args
        compact_focus.append(str(kwargs.get("focus") or ""))
        ctx.compact_calls += 1
        ctx.token_usage = 500
        return "summary"

    ctx.compact = compact
    events = asyncio.run(_collect(ctx, state, TokenBudget(total=1000)))

    assert [event.type for event in events] == ["item.started", "context_compacted", "item.completed", "system_notice"]
    assert compact_focus == [""]
    assert ctx.user_context == [] and ctx.system_notes == []
    assert events[-1].type == "system_notice" and events[-1].data["content"] == "post-compact system note"


@pytest.mark.parametrize("used", [163_616, 170_000, 179_999])
def test_ordinary_context_stays_silent_below_the_actual_model_limit(used) -> None:
    budget = TokenBudget(total=200_000)
    ctx = _BudgetCtx(token_usage=used, model_window=200_000)
    state = AgentState(user_message="continue")

    first = asyncio.run(_collect(ctx, state, budget))
    assert first == []
    assert ctx.compact_calls == 0
    assert asyncio.run(_collect(ctx, state, budget)) == []


def test_ordinary_context_follows_changed_estimates_without_a_warning_band() -> None:
    budget = TokenBudget(total=200_000)
    ctx = _BudgetCtx(token_usage=100_000, model_window=200_000)
    state = AgentState(user_message="continue")

    for used in (100_000, 170_000, 100_000, 179_999):
        ctx.token_usage = used
        assert asyncio.run(_collect(ctx, state, budget)) == []
    assert ctx.compact_calls == 0


@pytest.mark.parametrize("window", [16_000, 24_000])
def test_small_declared_model_window_compacts_at_ninety_percent_without_a_warning(window) -> None:
    budget = TokenBudget(total=window)
    ctx = _BudgetCtx(token_usage=window // 2, model_window=window, after_compact_usage=window // 4)
    state = AgentState(user_message="continue")
    assert asyncio.run(_collect(ctx, state, budget)) == []
    ctx.token_usage = window * 84 // 100
    assert asyncio.run(_collect(ctx, state, budget)) == []
    ctx.token_usage = window * 9 // 10
    assert [event.type for event in asyncio.run(_collect(ctx, state, budget))] == ["item.started", "context_compacted", "item.completed"]
    assert ctx.compact_calls == 1
