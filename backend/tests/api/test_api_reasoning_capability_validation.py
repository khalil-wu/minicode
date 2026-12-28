"""Final-wire regressions: selections are not capability declarations."""
from types import SimpleNamespace
import json

import httpx
import pytest

from backend.config import LLMSettings, get_provider_model_metadata
from backend.config_helpers import _reasoning_effort_projection
from backend.llm.anthropic_adapter import AnthropicAdapter
from backend.llm.base import LLMMessage, StreamEvent, StreamEventType
from backend.llm.model_catalog import responses_model_catalog_entry
from backend.llm.model_selection import model_thinking_levels
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.provider_contracts import ReasoningPolicy
from backend.llm.reasoning_effort import normalize_reasoning_effort, reasoning_effort_wire_map


@pytest.mark.asyncio
@pytest.mark.parametrize("effort", ["bogus", "ultra", "xhigh", "minimal"])
@pytest.mark.parametrize("policy", [False, True])
async def test_messages_does_not_turn_a_selection_into_capabilities(effort, policy):
    adapter = AnthropicAdapter("fixture", model="claude-opus-4-6", reasoning_effort=effort)
    if policy:
        adapter.apply_reasoning_policy(ReasoningPolicy(level=effort, wire_level=effort))
    captured = []

    async def stream(payload, **_kwargs):
        captured.append(payload)
        yield StreamEvent(type=StreamEventType.DONE, finish_reason="end_turn")

    adapter._stream_messages = stream
    _ = [event async for event in adapter.stream_chat([LLMMessage(role="user", content="hi")])]
    assert "output_config" not in captured[0]
    assert effort not in adapter.supported_reasoning_efforts()
    model = SimpleNamespace(reasoning=True, api="anthropic-messages", reasoning_effort_levels=())
    assert effort not in model_thinking_levels(model, configured_reasoning_effort=effort)
    await adapter.aclose()


@pytest.mark.asyncio
async def test_messages_preserves_an_explicit_custom_effort_declaration():
    adapter = AnthropicAdapter("fixture", model="custom-model", reasoning_effort="custom-depth",
                               reasoning_effort_levels=("high", "custom-depth"))
    captured = []

    async def stream(payload, **_kwargs):
        captured.append(payload)
        yield StreamEvent(type=StreamEventType.DONE, finish_reason="end_turn")

    adapter._stream_messages = stream
    _ = [event async for event in adapter.stream_chat([LLMMessage(role="user", content="hi")])]
    assert captured[0]["output_config"]["effort"] == "custom-depth"
    model = SimpleNamespace(reasoning=True, api="anthropic-messages",
                            reasoning_effort_levels=("high", "custom-depth"))
    assert "custom-depth" in model_thinking_levels(model)
    await adapter.aclose()


@pytest.mark.parametrize("wire_api", ["chat", "anthropic", "responses"])
def test_declared_default_is_validated_before_protocol_fallback(wire_api):
    projection = _reasoning_effort_projection(model="custom-model", wire_api=wire_api,
        configured="", levels=["high", "custom-depth"], default_effort="custom-depth")
    assert projection["effective_reasoning_effort"] == "custom-depth"
    assert normalize_reasoning_effort("custom-model", wire_api, "", ("high",), "bogus") == ""
    assert normalize_reasoning_effort("custom-model", wire_api, "", (), "custom-depth") == ""


@pytest.mark.asyncio
@pytest.mark.parametrize("wire_api", ["chat", "responses"])
@pytest.mark.parametrize("case", ["lookalike", "undeclared", "bogus", "declared-default", "sol-ultra"])
async def test_openai_final_payload_uses_exact_capabilities(wire_api, case):
    model, effort, levels, default, expected = {
        "lookalike": ("gpt-6.1-sol-custom", "high", (), "", None),
        "undeclared": ("unknown-model", "max", (), "", None),
        "bogus": ("gpt-6.1-sol", "bogus", (), "", None),
        "declared-default": ("custom-model", "", ("custom-depth",), "custom-depth", "custom-depth"),
        "sol-ultra": ("gpt-6.1-sol", "ultra", ("low", "medium", "high", "xhigh", "max", "ultra"), "low", "xhigh"),
    }[case]
    requests = []

    async def respond(request):
        requests.append(json.loads(request.content))
        if wire_api == "responses":
            event = {"type": "response.completed", "response": {"id": "fixture", "status": "completed",
                     "model": model, "output": []}}
        else:
            event = {"id": "fixture", "object": "chat.completion.chunk", "model": model,
                     "choices": [{"index": 0, "delta": {"content": "Done"}, "finish_reason": "stop"}]}
        return httpx.Response(200, headers={"content-type": "text/event-stream"},
                              content=("data: " + json.dumps(event) + "\n\ndata: [DONE]\n\n").encode())

    settings = LLMSettings(api_key="fixture", base_url="https://example.test/v1", model=model,
                              wire_api=wire_api, reasoning_effort=effort,
                              reasoning_effort_levels=levels, default_reasoning_effort=default)
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(settings, http_client=client)
        events = [event async for event in adapter.stream_chat([LLMMessage(role="user", content="hi")])]
        await adapter.aclose()
    assert len(requests) == 1
    assert not any(event.type == StreamEventType.ERROR for event in events)
    actual = requests[0].get("reasoning", {}).get("effort") if wire_api == "responses" else requests[0].get("reasoning_effort")
    assert actual == expected


def test_lookalike_does_not_inherit_default_or_ultra_mapping_but_keeps_context_matching():
    model = "gpt-6.1-sol-custom"
    metadata = get_provider_model_metadata({}, model)
    assert metadata["reasoning_effort_levels"] == []
    assert metadata["default_reasoning_effort"] == ""
    assert reasoning_effort_wire_map(model) == {}
    assert responses_model_catalog_entry(model).context_window == responses_model_catalog_entry("gpt-6.1-sol").context_window
    assert reasoning_effort_wire_map("openai/gpt-6.1-sol") == {"ultra": "xhigh"}
    assert reasoning_effort_wire_map("global.openai.gpt-6.1-sol") == {"ultra": "xhigh"}
    assert normalize_reasoning_effort("global.openai.gpt-6.1-sol", "responses", "") == "low"
    assert normalize_reasoning_effort("gpt-6.1-sol", "responses", "", (), "bogus") == "low"


@pytest.mark.asyncio
@pytest.mark.parametrize("wire_api", ["responses", "chat"])
@pytest.mark.parametrize("entry_mode", ["policy_off", "cold_off"])
async def test_openai_explicit_off_does_not_reactivate_declared_default(wire_api, entry_mode):
    from backend.llm.capabilities import capabilities_from_openai_settings
    from backend.llm.model_selection import apply_model_thinking_level
    from backend.llm.provider_contracts import ModelDefinition

    requests = []

    async def respond(request):
        requests.append(json.loads(request.content))
        if wire_api == "responses":
            event = {
                "type": "response.completed",
                "response": {
                    "id": "fixture",
                    "status": "completed",
                    "model": "custom-model",
                    "output": [
                        {
                            "type": "message",
                            "id": "msg",
                            "role": "assistant",
                            "status": "completed",
                            "content": [{"type": "output_text", "text": "Done", "annotations": []}],
                        }
                    ],
                },
            }
        else:
            event = {
                "id": "fixture",
                "object": "chat.completion.chunk",
                "model": "custom-model",
                "choices": [{"index": 0, "delta": {"content": "Done"}, "finish_reason": "stop"}],
            }
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=("data: " + json.dumps(event) + "\n\ndata: [DONE]\n\n").encode(),
        )

    model_def = ModelDefinition(
        provider="custom",
        id="custom-model",
        name="Custom Model",
        api="openai-responses" if wire_api == "responses" else "openai-completions",
        base_url="https://example.test/v1",
        reasoning=True,
        reasoning_effort_levels=("off", "low", "high"),
        default_reasoning_effort="low",
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        settings = LLMSettings(
            api_key="fixture",
            provider="custom",
            base_url="https://example.test/v1",
            model="custom-model",
            wire_api=wire_api,
            reasoning_effort="low" if entry_mode == "policy_off" else "off",
            reasoning_effort_levels=("off", "low", "high"),
            default_reasoning_effort="low",
        )
        caps = capabilities_from_openai_settings(
            LLMSettings(
                api_key="fixture",
                provider="custom",
                base_url="https://example.test/v1",
                model="custom-model",
                wire_api=wire_api,
                reasoning_effort="off",
                reasoning_effort_levels=("off", "low", "high"),
                default_reasoning_effort="low",
            ),
            provider="custom",
        )
        assert caps.effective_reasoning_effort == "off"
        assert caps.wire_reasoning_effort == ""

        adapter = OpenAIAdapter(settings, http_client=client)
        if entry_mode == "policy_off":
            apply_model_thinking_level(adapter, model_def, "off")
        try:
            _ = [event async for event in adapter.stream_chat([LLMMessage(role="user", content="stream off")])]
            assert await adapter.simple_chat([LLMMessage(role="user", content="simple off")]) == "Done"
            apply_model_thinking_level(adapter, model_def, "high")
            _ = [event async for event in adapter.stream_chat([LLMMessage(role="user", content="stream high")])]
        finally:
            await adapter.aclose()

        # Model explicitly supporting "none" maps off -> "none"; unset still uses default "low".
        none_model = ModelDefinition(
            provider="custom",
            id="custom-model",
            name="Custom Model",
            api=model_def.api,
            base_url="https://example.test/v1",
            reasoning=True,
            reasoning_effort_levels=("off", "none", "low", "high"),
            default_reasoning_effort="low",
        )
        none_adapter = OpenAIAdapter(
            LLMSettings(
                api_key="fixture",
                provider="custom",
                base_url="https://example.test/v1",
                model="custom-model",
                wire_api=wire_api,
                reasoning_effort="",
                reasoning_effort_levels=("off", "none", "low", "high"),
                default_reasoning_effort="low",
            ),
            http_client=client,
        )
        try:
            _ = [event async for event in none_adapter.stream_chat([LLMMessage(role="user", content="unset default")])]
            apply_model_thinking_level(none_adapter, none_model, "off")
            _ = [event async for event in none_adapter.stream_chat([LLMMessage(role="user", content="explicit none")])]
        finally:
            await none_adapter.aclose()

    def effort_of(payload):
        return payload.get("reasoning", {}).get("effort") if wire_api == "responses" else payload.get("reasoning_effort")

    assert len(requests) == 5
    assert effort_of(requests[0]) is None
    assert effort_of(requests[1]) is None
    assert effort_of(requests[2]) == "high"
    assert effort_of(requests[3]) == "low"
    assert effort_of(requests[4]) == "none"
