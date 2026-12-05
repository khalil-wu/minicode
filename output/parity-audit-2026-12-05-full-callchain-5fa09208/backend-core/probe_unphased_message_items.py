"""Real SSE adapter + production text/answer projection; no full Agent turn.

The adapter receives two distinct, completed message items. The probe routes
TEXT_CHUNK/item_completed and DONE through the same production text helpers as
dispatch_provider_event. It does not execute tools, hooks, persistence or UI.
"""
import asyncio
import json
import sys
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from backend.agent.answer_commit_projection import build_answer_commit_projection
from backend.agent.loop_process_events import model_process_text_event
from backend.agent.message import AgentEvent
from backend.agent.provider_text_projection import project_provider_text_chunk, finish_provider_text_item
from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
from backend.agent.stream_sanitizer import ThinkingStreamSanitizer
from backend.config import LLMSettings
from backend.llm.base import LLMMessage, StreamEventType
from backend.llm.openai_adapter import OpenAIAdapter


async def scenario(phase):
    wire = []
    completed_items = []
    for index, (item_id, text) in enumerate([("message-A", "First answer."), ("message-B", "Second answer.")]):
        fields = {"phase": phase} if phase else {}
        completed = {"id": item_id, "type": "message", "role": "assistant", "status": "completed",
            "content": [{"type": "output_text", "text": text, "annotations": []}], **fields}
        completed_items.append(completed)
        wire.extend([
            {"type": "response.output_item.added", "output_index": index,
                "item": {**completed, "status": "in_progress", "content": []}},
            {"type": "response.output_text.delta", "output_index": index, "content_index": 0,
                "item_id": item_id, "delta": text},
            {"type": "response.output_item.done", "output_index": index, "item": completed},
        ])
    wire.append({"type": "response.completed", "response": {"id": "response-fixture",
        "model": "gpt-6.1-sol", "status": "completed", "output": completed_items}})
    def local_response(request):
        body = "".join("data: " + json.dumps(event) + "\n\n" for event in wire) + "data: [DONE]\n\n"
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=body.encode())
    async with httpx.AsyncClient(transport=httpx.MockTransport(local_response)) as client:
        adapter = OpenAIAdapter(LLMSettings(provider="custom", model="gpt-6.1-sol", api_key="fixture",
            base_url="https://fixture.invalid/v1", wire_api="responses", proxy_mode="direct"), http_client=client)
        try:
            events = [event async for event in adapter.stream_chat([LLMMessage(role="user", content="Say hello")])]
        finally:
            await adapter.aclose()
    stream = StreamAttemptState()
    text = StreamTextState(iteration_id="audit-iteration")
    sanitizer = ThinkingStreamSanitizer()
    projected = []
    common = dict(stream_state=stream, stream_text=text, visible_text_sanitizer=sanitizer,
        live_text_streaming=True, awaiting_trailing_done=False, process_event_factory=model_process_text_event)
    for event in events:
        if event.type == StreamEventType.TEXT_CHUNK:
            projected.extend([x async for x in project_provider_text_chunk(event,
                provider_raw_final_text=stream.raw_final_text, **common) if isinstance(x, AgentEvent)])
            if event.lifecycle == "item_completed":
                projected.extend([x async for x in finish_provider_text_item(**common)])
        elif event.type == StreamEventType.DONE:
            projected.extend([x async for x in finish_provider_text_item(**common)])
    if not text.saw_final_answer_phase:
        text.accept_unphased_answer()
    candidate = text.final_candidate_text
    projection = build_answer_commit_projection(stream_text=text, final_text=candidate,
        finish_reason="completed", provider_raw={}, degraded_reason="")
    projected.extend(projection.text_events)
    return {
        "phase": phase or "absent",
        "adapter_completed_message_ids": [e.item_id for e in events if e.lifecycle == "item_completed"],
        "public_started_ids": [e.data["item"]["id"] for e in projected if e.type == "item.started"],
        "public_completed_items": [{"id": e.data["item"]["id"], "text": e.data["item"].get("text")}
            for e in projected if e.type == "item.completed"],
        "selected_final_answer": candidate,
    }


async def main():
    absent = await scenario("")
    explicit = await scenario("final_answer")
    assert absent["adapter_completed_message_ids"] == explicit["adapter_completed_message_ids"] == ["message-A", "message-B"]
    assert absent["public_started_ids"] == ["message-A"]
    assert absent["selected_final_answer"] == "First answer.Second answer."
    assert explicit["public_started_ids"] == ["message-A", "message-B"]
    assert explicit["selected_final_answer"] == "Second answer."
    print(json.dumps({"unphased": absent, "explicit_final_phase_control": explicit,
        "external_network_requests": 0, "scope": "Actual adapter + text/answer helpers; no full Agent/UI/persistence"}, indent=2))


asyncio.run(main())
