from __future__ import annotations

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.llm.base import LLMMessage, ToolCallEvent, UsageInfo, estimate_llm_context_tokens


@pytest.mark.parametrize("text", ["x" * 80_000, "中文约束" * 10_000], ids=["ascii", "cjk"])
def test_history_admission_and_request_account_for_full_tool_arguments(text):
    builder = ContextBuilder()
    message = LLMMessage(role="assistant", content="", tool_calls=[
        ToolCallEvent(id="patch", name="apply_patch", arguments={"patch": text})])
    builder._history_store.append(message)
    expected = estimate_llm_context_tokens([message])
    assert expected >= len(text.encode("utf-8")) // 4
    assert builder._history_tokens_total == expected
    assert builder.get_budget_snapshot(AgentState(user_message=""), messages=[message])["used"] == expected


def test_actual_input_usage_adds_subsequent_items_and_resets_on_model_change():
    builder = ContextBuilder()
    original = LLMMessage(role="user", content="request")
    builder._history_store.append(original)
    builder.begin_provider_request([original], [])
    # Tools can commit while the response is still streaming, before usage arrives.
    result = LLMMessage(role="tool", content="new output " * 100, tool_call_id="read")
    builder._history_store.append(result)
    builder.record_actual_usage(UsageInfo(input_tokens=10_000))
    estimated_delta = estimate_llm_context_tokens([result])
    snapshot = builder.get_budget_snapshot(AgentState(user_message=""), messages=[original, result])
    assert snapshot["used"] == 10_000 + estimated_delta
    assert builder.token_usage >= 10_000 + estimated_delta
    builder.bind_llm(object())
    assert builder.get_budget_snapshot(AgentState(user_message=""), messages=[original, result])["used"] == estimate_llm_context_tokens([original, result])


def test_native_items_use_the_same_history_and_request_estimate():
    builder = ContextBuilder()
    message = LLMMessage(role="assistant", content="", provider_items=[
        {"type": "reasoning", "encrypted_content": "x" * 80_000}])
    builder._history_store.append(message)
    assert builder._history_tokens_total == estimate_llm_context_tokens([message])
    assert builder._history_tokens_total == 14838
