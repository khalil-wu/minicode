"""Client-retention production helper probes; no network or disk persistence.

AppServer developer conversion, context projection/reconciliation and snapshot
round trip use production methods. The toolOutput carrier is constructed from
turn_bridge.py:4091-4103, explicitly not a full turn/start handler execution.
"""
import asyncio
import json
import sys
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from backend.agent.context import ContextBuilder
from backend.agent.turn_context_runtime import _coerce_extension_context_messages
from backend.app_server.turn_bridge import response_item_to_llm_message_and_v2, validate_and_normalize_tool_output
from backend.config import LLMSettings
from backend.llm.base import LLMMessage
from backend.llm.compaction_v2 import retained_input
from backend.llm.openai_adapter import OpenAIAdapter


def forbid_network(request):
    raise AssertionError("probe forbids network")


async def main():
    async with httpx.AsyncClient(transport=httpx.MockTransport(forbid_network)) as client:
        adapter = OpenAIAdapter(LLMSettings(provider="custom", model="audit-no-network",
            base_url="https://fixture.invalid/v1", api_key="fixture", wire_api="responses"), http_client=client)
        try:
            spec = validate_and_normalize_tool_output({"name": "calendar_result",
                "output": "client evidence", "retain": True}, has_non_empty_input=False)
            tool_carrier = LLMMessage(role="user", content="<function_call_output>client evidence</function_call_output>",
                name=spec["name"], provider_items=[{"type": "function_call_output", "call_id": spec["call_id"],
                    "name": spec["name"], "output": spec["output"], "retain": True}],
                is_user_input=False, content_kind="turn.tool_output", content_metadata={"retain": True})
            injected, _ = response_item_to_llm_message_and_v2({"type": "message", "role": "developer",
                "content": [{"type": "input_text", "text": "injected client note"}]})
            sdk_tool = LLMMessage(role="tool", content="client evidence", name="calendar_result", client_authored=True)
            builder = ContextBuilder(llm=adapter)
            builder._history = [sdk_tool]
            sdk_direct = retained_input(adapter, [sdk_tool])
            projected = builder._get_history_within_budget()
            builder.reconcile_dangling_tool_calls()
            try:
                _coerce_extension_context_messages([sdk_tool])
            except ValueError as exc:
                extension_error = str(exc)
            else:
                extension_error = None
            original = ContextBuilder(llm=adapter)
            original._history = [LLMMessage(role="user", content="task", is_user_input=True),
                LLMMessage(role="developer", content="client note", client_authored=True, content_kind="client.note")]
            snapshot = original.export_snapshot()
            restored = ContextBuilder(llm=adapter)
            restored.load_snapshot(snapshot)
            print(json.dumps({
                "app_server_tool_output": {"scope": "production validator + synthetic carrier matching actual constructor; not full turn/start",
                    "normalized_retain": spec["retain"], "client_authored_field": tool_carrier.client_authored,
                    "retained": retained_input(adapter, [tool_carrier])},
                "app_server_developer": {"scope": "production response_item_to_llm_message_and_v2",
                    "metadata": injected.content_metadata, "client_authored_field": injected.client_authored,
                    "retained": retained_input(adapter, [injected], retain_client_developer_messages=True)},
                "sdk_named_tool": {"direct_retention": sdk_direct, "projection_count": len(projected),
                    "history_count_after_reconcile": len(builder._history), "extension_error": extension_error},
                "developer_snapshot": {"before_flags": [m.client_authored for m in original._history],
                    "serialized_history": snapshot["history"], "after_flags": [m.client_authored for m in restored._history],
                    "retained_before": retained_input(adapter, original._history, retain_client_developer_messages=True),
                    "retained_after": retained_input(adapter, restored._history, retain_client_developer_messages=True)},
                "network_requests": 0, "filesystem_persistence_operations": 0,
            }, ensure_ascii=False, indent=2))
        finally:
            await adapter.aclose()


asyncio.run(main())
