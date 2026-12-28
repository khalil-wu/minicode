import asyncio

import pytest

from backend.llm.anthropic_adapter import AnthropicAdapter
from backend.llm.base import (
    LLMMessage, LLMSideCallContext, SideQueryOptions, StreamEvent, StreamEventType,
)
from backend.llm.provider_contracts import ReasoningPolicy


def capture_request(adapter, *, options=None):
    captured = []

    async def stream(payload, **_kwargs):
        captured.append(payload)
        yield StreamEvent(type=StreamEventType.DONE, finish_reason="end_turn")

    adapter._stream_messages = stream

    async def collect():
        context = LLMSideCallContext(options=options, record={}) if options else None
        async for _ in adapter._stream_chat_with_context(
            [LLMMessage(role="user", content="hello")], context=context,
        ):
            pass

    asyncio.run(collect())
    return captured[0]


@pytest.mark.parametrize("selection", ["constructor", "session"])
def test_explicit_off_disables_provider_default_thinking(selection):
    adapter = AnthropicAdapter(
        "fixture", model="glm-5.3-flash", max_tokens=2000,
        thinking_budget=1234, reasoning_effort="off" if selection == "constructor" else "high",
    )
    if selection == "session":
        adapter.apply_reasoning_policy(ReasoningPolicy(level="off"))
    payload = capture_request(adapter)
    assert adapter.current_reasoning_effort() == "off"
    assert payload["thinking"] == {"type": "disabled"}
    assert "output_config" not in payload
    assert "extra_headers" not in payload


def test_unset_keeps_provider_default():
    adapter = AnthropicAdapter("fixture", model="glm-5.3-flash")
    assert "thinking" not in capture_request(adapter)


def test_high_can_be_restored_after_off():
    adapter = AnthropicAdapter(
        "fixture", model="glm-5.3-flash", max_tokens=2000,
        thinking_budget=1234, reasoning_effort="off",
    )
    adapter.apply_reasoning_policy(ReasoningPolicy(level="high", wire_level="high"))
    payload = capture_request(adapter)
    assert payload["thinking"] == {"type": "enabled", "budget_tokens": 1234}
    assert payload["output_config"]["effort"] == "high"


@pytest.mark.parametrize("small_model", [False, True])
def test_side_query_disables_thinking_without_changing_model(small_model):
    adapter = AnthropicAdapter(
        "fixture", model="claude-opus-4-6", small_fast_model="claude-sonnet-4-6",
        max_tokens=2000, thinking_budget=1234, reasoning_effort="high",
    )
    payload = capture_request(adapter, options=SideQueryOptions(
        operation="probe", disable_reasoning=True, use_small_fast_model=small_model,
    ))
    assert payload["thinking"] == {"type": "disabled"}
    assert "output_config" not in payload
    assert payload["model"] == ("claude-sonnet-4-6" if small_model else "claude-opus-4-6")


@pytest.mark.parametrize("declared_levels", [("low", "high"), ("low", "medium", "high")])
def test_multilevel_anthropic_model_accepts_off_without_losing_levels(declared_levels):
    from backend.llm.model_selection import apply_model_thinking_level, model_thinking_levels
    from backend.llm.provider_contracts import ModelDefinition

    model = ModelDefinition(
        provider="anthropic",
        id="multi-claude",
        name="Multi Claude",
        api="anthropic-messages",
        base_url="https://api.anthropic.com",
        reasoning=True,
        reasoning_effort_levels=declared_levels,
        default_reasoning_effort="high",
    )
    adapter = AnthropicAdapter(
        "fixture",
        model="multi-claude",
        max_tokens=2000,
        thinking_budget=1234,
        reasoning_effort="high",
        reasoning_effort_levels=declared_levels,
    )
    assert model_thinking_levels(model, adapter) == ("off", *declared_levels)
    apply_model_thinking_level(adapter, model, "off")
    off_payload = capture_request(adapter)
    assert off_payload["thinking"] == {"type": "disabled"}
    assert "output_config" not in off_payload

    apply_model_thinking_level(adapter, model, "high")
    high_payload = capture_request(adapter)
    assert high_payload["thinking"] == {"type": "enabled", "budget_tokens": 1234}
    assert high_payload["output_config"] == {"effort": "high"}


@pytest.mark.asyncio
@pytest.mark.parametrize("case", [
    "declared-only", "declared-budget", "restored-budget", "adaptive", "undeclared",
    "off", "disabled-side", "small-model", "declared-format", "forced-format",
    "forced-budget", "forced-adaptive",
])
async def test_explicit_effort_reaches_real_messages_transport_with_independent_thinking(case):
    import json
    import httpx
    from backend.tests.providers.test_provider_envelope_boundaries import _anthropic_sse

    declared = ("high", "custom-depth")
    effort = "custom-depth"
    budget = None
    model = "custom-model"
    expected_effort = effort
    expected_thinking = None
    side_options = None
    schema = {"type": "object", "properties": {"answer": {"type": "string"}}, "additionalProperties": False}
    if case in {"declared-budget", "restored-budget", "small-model"}:
        budget = 1234
        effort = expected_effort = "high"
        expected_thinking = {"type": "enabled", "budget_tokens": budget}
    if case == "restored-budget":
        model = "glm-5.3-flash"
        declared = ()
    elif case == "adaptive":
        model = "claude-opus-4-7"
        effort = expected_effort = "high"
        expected_thinking = {"type": "adaptive"}
    elif case == "undeclared":
        declared = ()
        expected_effort = None
    elif case == "off":
        expected_effort = None
        expected_thinking = {"type": "disabled"}
    elif case == "disabled-side":
        side_options = SideQueryOptions(operation="probe", disable_reasoning=True)
        expected_effort = None
        expected_thinking = {"type": "disabled"}
    elif case == "small-model":
        side_options = SideQueryOptions(operation="probe", use_small_fast_model=True)
        expected_effort = None
    elif case in {"declared-format", "forced-format", "forced-budget", "forced-adaptive"}:
        side_options = SideQueryOptions(operation="probe", output_schema=schema,
            hosted_web_search=case != "declared-format")
        if case != "declared-format":
            expected_effort = None
        if case == "forced-budget":
            budget = 1234
            effort = "high"
        elif case == "forced-adaptive":
            model = "claude-opus-4-7"
            effort = "high"
    adapter = AnthropicAdapter("fixture", model=model, small_fast_model="side-custom-model",
        max_tokens=2000, thinking_budget=budget,
        reasoning_effort="off" if case == "restored-budget" else effort,
        reasoning_effort_levels=declared, base_url="https://provider.test/v1",
        supports_hosted_web_search=True)
    if case == "restored-budget":
        adapter.apply_reasoning_policy(ReasoningPolicy(level="high", wire_level="high"))
    elif case == "off":
        adapter.apply_reasoning_policy(ReasoningPolicy(level="off"))
    requests = []
    async def respond(request):
        requests.append(json.loads(request.content))
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=_anthropic_sse(False))
    adapter._http_client = httpx.AsyncClient(transport=httpx.MockTransport(respond))
    context = LLMSideCallContext(options=side_options, record={}) if side_options is not None else None
    try:
        events = [event async for event in adapter._stream_chat_with_context(
            [LLMMessage(role="user", content="A provider request")], context=context)]
        assert len(requests) == 1
        assert not any(event.type == StreamEventType.ERROR for event in events)
        assert any(event.type == StreamEventType.DONE and event.finish_reason == "end_turn" for event in events)
        payload = requests[0]
        assert payload["model"] == ("side-custom-model" if case == "small-model" else model)
        assert payload.get("thinking") == expected_thinking
        assert payload.get("output_config", {}).get("effort") == expected_effort
        if case in {"declared-format", "forced-format", "forced-budget", "forced-adaptive"}:
            assert payload["output_config"]["format"] == {"type": "json_schema", "schema": schema}
        if case in {"forced-format", "forced-budget", "forced-adaptive"}:
            assert payload["tool_choice"] == {"type": "tool", "name": "web_search"}
    finally:
        await adapter.aclose()
