from __future__ import annotations

import json

import httpx
import pytest

from backend.agent.context import ContextBuilder, _sanitize_provider_items
from backend.agent.provider_follow_up import retain_provider_follow_up
from backend.agent.state import AgentState
from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
from backend.config import LLMSettings
from backend.llm.base import LLMMessage, StreamEventType
from backend.llm.openai_adapter import OpenAIAdapter


@pytest.mark.asyncio
async def test_core012_native_responses_messages_survive_snapshot_export_and_import():
    items = [
        {"type": "reasoning", "id": "reason-one", "encrypted_content": "opaque-reasoning", "summary": []},
        {
            "type": "message",
            "id": "message-one",
            "role": "assistant",
            "status": "completed",
            "phase": "commentary",
            "encrypted_content": "opaque-msg-blob",
            "content": [
                {"type": "output_text", "text": "Intermediate.", "annotations": [{"type": "url_citation", "url": "https://example.invalid"}]},
            ],
        },
        {
            "type": "message",
            "id": "message-two",
            "role": "assistant",
            "status": "completed",
            "content": [{"type": "output_text", "text": "Second chunk.", "annotations": []}],
        },
    ]
    wire = {
        "type": "response.completed",
        "response": {
            "id": "response-one",
            "status": "completed",
            "end_turn": False,
            "output": items,
            "usage": {"input_tokens": 10, "output_tokens": 4},
        },
    }

    def respond(_request):
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="data: " + json.dumps(wire) + "\n\n",
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                provider="custom",
                model="native-model",
                api_key="fixture",
                base_url="https://fixture.invalid/v1",
                wire_api="responses",
                proxy_mode="direct",
            ),
            http_client=client,
        )
        try:
            events = [ev async for ev in adapter.stream_chat([LLMMessage(role="user", content="Hi")])]
            done = next(ev for ev in events if ev.type == StreamEventType.DONE)
            assert done.end_turn is False and done.provider_items == items

            context = ContextBuilder()
            context.append_user("Hi")
            stream = StreamAttemptState()
            stream.end_turn = done.end_turn
            stream.response_phase = "commentary"
            stream.response_items = done.provider_items
            text = StreamTextState()
            text.record_visible_text("Intermediate.Second chunk.")
            list(retain_provider_follow_up(state=AgentState(user_message="Hi"), stream_state=stream, stream_text=text, context_builder=context))

            before = adapter._build_responses_input(context._history)
            snapshot = json.loads(json.dumps(context.export_snapshot()))
            assert snapshot["history"][-1]["provider_items"] == items

            restored = ContextBuilder()
            restored.load_snapshot(snapshot)
            assert restored._history[-1].provider_items == items
            after = adapter._build_responses_input(restored._history)
            assert after == before

            # Invalid/malformed message items are still rejected.
            bad_items = [
                {"type": "message", "role": "", "content": []},
                {"type": "message", "role": "assistant", "content": ["not-a-dict"]},
                {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": object()}]},
            ]
            assert _sanitize_provider_items(bad_items) == []
        finally:
            await adapter.aclose()
