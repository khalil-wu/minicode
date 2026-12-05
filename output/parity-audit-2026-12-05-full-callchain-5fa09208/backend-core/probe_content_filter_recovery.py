"""Actual Responses SSE adapter and recovery helpers with a local fixture.

No actual model or safety decision is requested: the in-memory transport emits
the content_filter protocol reason for the innocuous input 'Say hello'. This
checks handling of that typed event, not any real provider's refusal behavior.
"""
import asyncio
import json
import sys
from dataclasses import asdict
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from backend.agent.context import ContextBuilder
from backend.agent.error_withholding import ErrorWithholdingController
from backend.agent.policies.stream_retry import DefaultStreamRetryPolicy
from backend.agent.provider_stream_error_event import provider_error_details
from backend.agent.state import AgentState
from backend.agent.turn_recovery_runtime import recover_withheld_error
from backend.config import AgentSettings, LLMSettings
from backend.llm.base import LLMMessage, StreamEventType
from backend.llm.openai_adapter import OpenAIAdapter


async def main():
    requests = []

    def fixture_response(request):
        requests.append(json.loads(request.content))
        wire = {"type": "response.incomplete", "response": {
            "id": "fixture-content-filter", "status": "incomplete", "model": "gpt-6.1-sol",
            "incomplete_details": {"reason": "content_filter"}, "output": []}}
        body = "data: " + json.dumps(wire) + "\n\ndata: [DONE]\n\n"
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=body.encode())

    async with httpx.AsyncClient(transport=httpx.MockTransport(fixture_response)) as client:
        adapter = OpenAIAdapter(LLMSettings(provider="custom", model="gpt-6.1-sol",
            base_url="https://fixture.invalid/v1", api_key="fixture", wire_api="responses", proxy_mode="direct"), http_client=client)
        try:
            user = LLMMessage(role="user", content="Say hello", is_user_input=True)
            events = [event async for event in adapter.stream_chat([user])]
            error = next(event for event in events if event.type == StreamEventType.ERROR)
            classification_input, classification, details = provider_error_details(error)
            retry = DefaultStreamRetryPolicy(AgentSettings()).decide_retry(classification_input, 0)
            context = ContextBuilder(llm=adapter)
            context._history = [user]
            recovery = await recover_withheld_error(error_controller=ErrorWithholdingController(),
                classification=classification, error_content=error.content,
                state=AgentState(user_message="Say hello"), ctx=context)
            assert classification.fatal and not retry.should_retry and not recovery
            assert not any(m.role == "developer" for m in context._history)
            print(json.dumps({
                "mock_http_requests": len(requests),
                "wire_reason": "content_filter",
                "adapter_error": {"content": error.content, "raw": error.raw},
                "production_classification": asdict(classification),
                "ordinary_retry_decision": asdict(retry),
                "production_withheld_recovery": recovery,
                "history_after_recovery": [{"role": m.role, "content": m.content} for m in context._history],
                "external_network_requests": 0,
                "scope": "Real Responses stream_chat via MockTransport, provider_error_details, retry policy and withheld recovery; no complete Agent turn",
            }, indent=2))
        finally:
            await adapter.aclose()


asyncio.run(main())
