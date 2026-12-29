from __future__ import annotations

import asyncio
import json

import pytest

from backend.agent.provider_stream_error_event import provider_error_details
from backend.llm.anthropic_adapter import AnthropicAdapter
from backend.llm.base import LLMMessage, LLMSideCallContext, SideQueryOptions, StreamEvent, StreamEventType
from backend.llm.errors import classify_llm_error


@pytest.mark.parametrize("requested", [None, 64, 1])
def test_anthropic_preserves_real_output_budget_when_estimate_exhausts_window(requested):
    adapter = AnthropicAdapter("fixture", model="claude-sonnet-4-5", context_window=50, max_tokens=8000, thinking_budget=1024)
    captured = []
    async def upstream(payload, **kwargs):
        captured.append(payload)
        yield StreamEvent(type=StreamEventType.DONE, finish_reason="end_turn")
    adapter._stream_messages = upstream
    async def run():
        options = SideQueryOptions(operation="owned-side", max_tokens=requested, disable_reasoning=True) if requested is not None else None
        context = LLMSideCallContext(options=options, record={}) if options else None
        async for _ in adapter._stream_chat_with_context([LLMMessage(role="user", content="long input " * 400)], context=context):
            pass
    asyncio.run(run())
    assert captured[0]["max_tokens"] == (8000 if requested is None else requested)
    if requested is None:
        assert captured[0]["thinking"] == {"type": "enabled", "budget_tokens": 1024}


@pytest.mark.parametrize("code", ["usage_limit_reached", "workspace_owner_usage_limit_reached", "workspace_member_usage_limit_reached"])
def test_usage_exhaustion_stays_terminal_through_raw_and_stream_wire(code):
    payload = json.dumps({"error": {"code": code, "type": "rate_limit_error", "message": "Limit reached"}})
    assert classify_llm_error(payload).fatal and not classify_llm_error(payload).retryable
    event = StreamEvent(type=StreamEventType.ERROR, content="Limit reached", raw={
        "status_code": 429, "error_type": "api", "provider_error_type": "rate_limit", "provider_error_code": code,
    })
    _, classification, details = provider_error_details(event)
    assert classification.fatal and not classification.retryable
    assert classification.provider_error_type == "billing" and details["provider_error_code"] == code
    failure = RuntimeError("Limit reached")
    failure.status_code = 429
    failure.provider_error_code = code
    assert classify_llm_error(failure).fatal and not classify_llm_error(failure).retryable


def test_transient_429_retains_retry_semantics():
    event = StreamEvent(type=StreamEventType.ERROR, content="Please retry later", raw={"status_code": 429, "provider_error_type": "rate_limit"})
    _, classification, _ = provider_error_details(event)
    assert classification.retryable and not classification.fatal
