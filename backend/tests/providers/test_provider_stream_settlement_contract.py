from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.message import AgentEvent
from backend.agent.provider_stream_settlement import (
    ProviderStreamSettlement,
    settle_provider_stream,
)
from backend.llm.base import UsageInfo
from backend.agent.provider_attempt import ProviderAttempt
from backend.config import LLMSettings, TokenBudget


class _Kernel:
    def __init__(self) -> None:
        self.closed: list[dict[str, object]] = []

    async def close_provider_attempt(self, _attempt, **kwargs) -> None:
        self.closed.append(kwargs)


class _Budget:
    def record_provider_usage_total(self, _usage) -> None:
        return None


def _settle(*, provider_done: bool):
    kernel = _Kernel()

    async def collect():
        updates = [
            item
            async for item in settle_provider_stream(
                retry_budget_boundary=None,
                budget_runtime=_Budget(),
                turn_kernel=kernel,
                provider_attempt=ProviderAttempt("test-iteration", 0, "test-span", 0),
                finish_reason="stop" if provider_done else "",
                provider_stream_steered=False,
                rebuild_context_and_retry=False,
                state=SimpleNamespace(stopped_reason=""),
                pending_tool_calls=[],
                provider_raw_done={} if not provider_done else {"response_id": "r1"},
                provider_done=provider_done,
                visible_text_sanitizer=None,
                stream_state=SimpleNamespace(finish_reason=""),
                stream_text=SimpleNamespace(sanitize=lambda _scrub: None),
                context_builder=SimpleNamespace(record_actual_usage=lambda *_args, **_kwargs: None),
                usage=UsageInfo(),
                turn_usage=UsageInfo(),
            )
        ]
        return updates, kernel.closed

    return asyncio.run(collect())


def test_eof_without_provider_done_closes_attempt_as_failed() -> None:
    updates, closed = _settle(provider_done=False)

    assert closed[0]["status"] == "failed"
    assert closed[0]["data"] == {
        "finish_reason": "stream_exhausted",
        "error_type": "provider_terminal_missing",
    }
    assert isinstance(updates[-1], ProviderStreamSettlement)
    settlement = updates[-1]
    assert settlement.action == "terminate"
    errors = [item for item in updates if getattr(item, "type", "") == "error"]
    assert len(errors) == 1
    assert errors[0].data["error_code"] == "provider_terminal_missing"


def test_provider_done_closes_attempt_as_completed() -> None:
    _, closed = _settle(provider_done=True)

    assert closed[0]["status"] == "completed"
    assert closed[0]["data"] == {"finish_reason": "stop"}


@pytest.mark.parametrize(
    "done,reported,stopped,steered,rebuild,boundary,accepted",
    [
        (True, True, "", False, False, False, True),
        (True, True, "token_budget", False, False, False, True),
        (True, True, "", False, False, True, True),
        (False, True, "", False, False, False, False),
        (True, False, "", False, False, False, False),
        (True, True, "", True, False, False, False),
        (True, True, "", False, True, False, False),
    ],
)
def test_context_sample_survives_budget_stop_and_excludes_rejected_responses(
    done, reported, stopped, steered, rebuild, boundary, accepted,
) -> None:
    builder = ContextBuilder(
        llm=SimpleNamespace(_settings=LLMSettings(api_key="", provider="custom", model="fixture", wire_api="responses")),
        token_budget=TokenBudget(total=50_000),
    )
    builder.record_actual_usage(UsageInfo(input_tokens=100, output_tokens=10))
    builder.append_user("Continue the accepted context")
    builder.begin_provider_request(list(builder._history), [])
    observed_before_stop = []

    async def apply_boundary(_boundary):
        observed_before_stop.append(builder.export_snapshot()["context_sampling_usage"]["used"])
        return None, [AgentEvent(type="budget_update", data={"reason": "token_budget"})]

    async def collect():
        return [item async for item in settle_provider_stream(
            retry_budget_boundary=object() if boundary else None,
            budget_runtime=SimpleNamespace(apply_boundary=apply_boundary),
            turn_kernel=_Kernel(),
            provider_attempt=ProviderAttempt("iteration", 0, "span", 0, usage_reported=reported),
            finish_reason="stop" if done else "",
            provider_stream_steered=steered,
            rebuild_context_and_retry=rebuild,
            state=SimpleNamespace(stopped_reason=stopped, iterations=1),
            pending_tool_calls=[], provider_raw_done={}, provider_done=done,
            stream_state=SimpleNamespace(finish_reason=""),
            stream_text=SimpleNamespace(sanitize=lambda _scrub: None),
            context_builder=builder,
            usage=UsageInfo(input_tokens=12_000, output_tokens=150), turn_usage=UsageInfo(),
        )]

    updates = asyncio.run(collect())
    counts = [item.data["info"] for item in updates if isinstance(item, AgentEvent) and item.type == "token_count"]
    assert [count["last_token_usage"]["total_tokens"] for count in counts] == (
        [12_150 if accepted else 110] if done and not steered and not rebuild else [])
    assert all(count["model_context_window"] is None for count in counts)
    assert builder.export_snapshot()["context_sampling_usage"]["used"] == (12_150 if accepted else 110)
    if boundary:
        assert observed_before_stop == [12_150]
        assert [item.type for item in updates if isinstance(item, AgentEvent)] == ["token_count", "budget_update"]
        assert updates[-1].action == "terminate"
    elif stopped:
        assert updates[-1].action == "terminate"
