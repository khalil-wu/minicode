"""Probe production notification conversion and V2 compaction with a local HTTP fixture.

No external network or actual mailbox ACK. The final production ACK helper uses
an in-memory receiver to show which delivered IDs it would acknowledge after
the ordinary inference's success branch; regular inference is not simulated.
"""
import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from backend.agent.context import ContextBuilder
from backend.agent.mailbox_delivery import _parent_notification_model_input
from backend.agent.state import AgentState
from backend.agent.turn_iteration_execution import TurnIterationExecutor
from backend.config import LLMSettings
from backend.llm.base import LLMTurnContext
from backend.llm.openai_adapter import OpenAIAdapter


async def main():
    requests = []

    def local_compaction_response(request):
        requests.append(json.loads(request.content))
        events = [
            {"type": "response.output_item.done", "item": {"type": "compaction", "id": "cmp-audit", "encrypted_content": "opaque-audit-summary"}},
            {"type": "response.completed", "response": {"id": "compact-response", "status": "completed", "usage": {"input_tokens": 120, "output_tokens": 15}}},
        ]
        return httpx.Response(200, headers={"content-type": "text/event-stream"},
            content="".join("data: " + json.dumps(value) + "\n\n" for value in events).encode())

    async with httpx.AsyncClient(transport=httpx.MockTransport(local_compaction_response)) as client:
        adapter = OpenAIAdapter(LLMSettings(provider="custom", model="audit-v2",
            base_url="https://fixture.invalid/v1", api_key="fixture", wire_api="responses", max_tokens=1024), http_client=client)
        try:
            adapter.configure_remote_compaction("v2")
            builder = ContextBuilder(llm=adapter)
            builder.bind_llm_turn_context(LLMTurnContext())
            state = AgentState(user_message="Parent task")
            await builder.start_turn("Parent task", state)
            notification = {"kind": "subagent_completed", "payload": {
                "source_spawn_version": "v2", "author_agent_path": "/root/child",
                "recipient_agent_path": "/root", "status": "completed",
                "content": "Unsampled child evidence UNIQUE-472", "error": ""}}
            model_input = _parent_notification_model_input(notification, SimpleNamespace())
            builder.append_agent_input_messages([model_input])
            state.prompt_context["delivered_parent_notification_ids"] = ["audit-notification"]
            await builder.compact(restore_state=state)
            after = adapter._build_responses_input(builder._history)
            remaining_delivery_ids = list(state.prompt_context["delivered_parent_notification_ids"])
            acked = []
            executor = object.__new__(TurnIterationExecutor)
            executor.agent_state = state
            executor.run_record = SimpleNamespace(run_id="audit-run", conversation_id="audit-conversation")
            executor.runtime = SimpleNamespace(ack_parent_notification=lambda notification_id, **kwargs: acked.append(notification_id))
            executor._ack_consumed_parent_notifications()
            print(json.dumps({
                "mock_compaction_requests": len(requests),
                "compaction_request_agent_messages": [x for x in requests[0]["input"] if x.get("type") == "agent_message"],
                "next_regular_request_agent_messages": [x for x in after if x.get("type") == "agent_message"],
                "next_regular_request_items": after,
                "delivery_ids_after_compaction": remaining_delivery_ids,
                "ack_helper_recorded": acked,
                "external_network_requests": 0,
                "real_outbox_acknowledgements": 0,
                "scope": "Real notification conversion and ContextBuilder.compact with MockTransport; production ACK helper with in-memory receiver; no regular inference/database/outbox execution",
            }, ensure_ascii=False, indent=2))
        finally:
            await adapter.aclose()


asyncio.run(main())
