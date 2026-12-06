"""Real Responses parser, continuation history, snapshot and input builder.

Synthetic SSE runs through an in-memory HTTP transport. No real model, full
Agent, disk checkpoint, AppServer resume or UI is exercised. The snapshot is
JSON round-tripped in memory; the native reasoning item is a positive control.
"""
import asyncio
from copy import deepcopy
import json
from pathlib import Path
import sys

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from backend.agent.context import ContextBuilder
from backend.agent.provider_follow_up import retain_provider_follow_up
from backend.agent.state import AgentState
from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
from backend.config import LLMSettings
from backend.llm.base import LLMMessage, StreamEventType
from backend.llm.openai_adapter import OpenAIAdapter


async def main():
    items = [
        {"type": "reasoning", "id": "reason-one", "encrypted_content": "opaque-reasoning", "summary": []},
        {"type": "message", "id": "message-one", "role": "assistant", "status": "completed", "phase": "commentary",
         "content": [{"type": "output_text", "text": "Intermediate.", "annotations": []}]},
    ]
    wire = {"type": "response.completed", "response": {"id": "response-one", "status": "completed",
        "end_turn": False, "output": items, "usage": {"input_tokens": 10, "output_tokens": 2}}}

    def respond(request):
        return httpx.Response(200, headers={"content-type": "text/event-stream"},
            text="data: " + json.dumps(wire) + "\n\n")

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(LLMSettings(provider="custom", model="native-model", api_key="fixture",
            base_url="https://fixture.invalid/v1", wire_api="responses", proxy_mode="direct"), http_client=client)
        try:
            events = [event async for event in adapter.stream_chat([LLMMessage(role="user", content="Hi")])]
            done = next(event for event in events if event.type == StreamEventType.DONE)
            assert done.end_turn is False and done.provider_items == items
            context = ContextBuilder()
            context.append_user("Hi")
            stream = StreamAttemptState()
            stream.end_turn = done.end_turn
            stream.response_phase = "commentary"
            stream.response_items = done.provider_items
            text = StreamTextState()
            text.record_visible_text("Intermediate.")
            list(retain_provider_follow_up(state=AgentState(user_message="Hi"), stream_state=stream,
                stream_text=text, context_builder=context))
            before = adapter._build_responses_input(context._history)
            snapshot = json.loads(json.dumps(context.export_snapshot()))
            restored = ContextBuilder()
            restored.load_snapshot(snapshot)
            after = adapter._build_responses_input(restored._history)
            # Import separately: an externally preserved native item is also filtered.
            import_control_snapshot = deepcopy(snapshot)
            import_control_snapshot["history"][-1]["provider_items"] = deepcopy(items)
            imported = ContextBuilder()
            imported.load_snapshot(import_control_snapshot)
            imported_items = imported._history[-1].provider_items
            assert [item for item in before if item.get("id")] == items
            assert snapshot["history"][-1]["provider_items"] == items[:1]
            assert [item for item in after if item.get("id")] == items[:1]
            assert imported_items == items[:1]
            assert any(item.get("role") == "assistant" and item.get("content") == "Intermediate." for item in after)
            print(json.dumps({"adapter_end_turn": done.end_turn, "adapter_native_items": done.provider_items,
                "wire_before_snapshot": before, "exported_provider_items": snapshot["history"][-1].get("provider_items"),
                "wire_after_snapshot_restore": after, "import_native_items_control": imported_items,
                "scope": "Real SSE adapter + continuation helper + ContextBuilder export/JSON/load + input builder; no full Agent/disk checkpoint/AppServer/UI",
                "external_network_requests": 0}, indent=2))
        finally:
            await adapter.aclose()


asyncio.run(main())
