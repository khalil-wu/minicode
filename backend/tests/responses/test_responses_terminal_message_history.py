"""Completed Responses messages remain ordinary assistant history."""

import json

import httpx
import pytest

from backend.config import LLMSettings
from backend.llm.base import LLMMessage, StreamEventType
from backend.llm.openai_adapter import OpenAIAdapter
from backend.tests.app_server.test_app_server_message_phase import _responses


@pytest.mark.asyncio
@pytest.mark.parametrize("end_turn", [None, True, False])
@pytest.mark.parametrize("terminal", ["full", "missing_empty", "omitted"])
async def test_completed_response_retains_all_assistant_messages_for_normal_followup(end_turn, terminal):
    messages = [
        ("visible-commentary", "commentary", "Work update."),
        ("empty-partial", "partial_answer", ""),
        ("visible-final", "final_answer", "Visible answer."),
    ]
    frames = _responses(messages)
    response = frames[-1]["response"]
    response["output"][1]["content"] = []
    if terminal == "missing_empty":
        del response["output"][1]
    elif terminal == "omitted":
        response["output"] = []
    if end_turn is not None:
        response["end_turn"] = end_turn
    body = "".join(f"data: {json.dumps(frame)}\n\n" for frame in frames) + "data: [DONE]\n\n"

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda _request: httpx.Response(
                200, headers={"content-type": "text/event-stream"}, content=body,
            )
        )
    ) as client:
        adapter = OpenAIAdapter(LLMSettings(
            api_key="fixture", provider="openai", base_url="https://fixture.invalid/v1",
            model="fixture-model", wire_api="responses",
        ), http_client=client)
        try:
            events = [event async for event in adapter.stream_chat([
                LLMMessage(role="user", content="Question.", is_user_input=True),
            ])]
            done = events[-1]
            assert done.type == StreamEventType.DONE
            assert done.end_turn is end_turn
            assert done.provider_items == [
                {"type": "message", "role": "assistant", "id": item_id,
                 "status": "completed",
                 "content": ([{"type": "output_text", "text": text}] if text else []),
                 "phase": phase}
                for item_id, phase, text in messages
            ]
            request_history = adapter._build_responses_input([
                LLMMessage(role="assistant", content="Visible answer.", provider_items=done.provider_items),
                LLMMessage(role="user", content="Continue.", is_user_input=True),
            ])
            assert [
                (item.get("id"), item.get("phase"), item.get("content"))
                for item in request_history if item.get("role") == "assistant"
            ] == [
                ("visible-commentary", "commentary", [{"type": "output_text", "text": "Work update."}]),
                ("empty-partial", "partial_answer", []),
                ("visible-final", "final_answer", [{"type": "output_text", "text": "Visible answer."}]),
            ]
        finally:
            await adapter.aclose()
