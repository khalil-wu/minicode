from __future__ import annotations

import json

import httpx
import pytest

from backend.agent.context import ContextBuilder
from backend.agent.turn_context_runtime import _coerce_extension_context_messages
from backend.app_server.turn_bridge import (
    build_turn_tool_output_message,
    response_item_to_llm_message_and_v2,
    validate_and_normalize_tool_output,
)
from backend.config import LLMSettings
from backend.llm.base import LLMMessage
from backend.llm.compaction_v2 import retained_input
from backend.llm.openai_adapter import OpenAIAdapter


@pytest.mark.asyncio
async def test_harness_retain_client_tool_outputs_end_to_end():
    def forbid_network(_request):
        raise AssertionError("network forbidden")

    async with httpx.AsyncClient(transport=httpx.MockTransport(forbid_network)) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                provider="custom",
                model="audit-retain",
                base_url="https://fixture.invalid/v1",
                api_key="fixture",
                wire_api="responses",
            ),
            http_client=client,
        )
        try:
            spec_on = validate_and_normalize_tool_output(
                {"name": "calendar_result", "output": "client evidence", "retain": True},
                has_non_empty_input=False,
            )
            msg_on = build_turn_tool_output_message(spec_on)
            assert msg_on.role == "tool"
            assert msg_on.tool_call_id is None
            assert msg_on.name == "calendar_result"
            assert msg_on.client_authored is True
            assert "retain" not in msg_on.provider_items[0]

            # AppServer retain=True enters V2 compaction selection when flag enabled, skipped when disabled.
            retained_on = retained_input(adapter, [msg_on], retain_client_tool_outputs=True)
            assert retained_on == [
                {"type": "function_call_output", "call_id": None, "name": "calendar_result", "output": "client evidence"}
            ]
            assert retained_input(adapter, [msg_on], retain_client_tool_outputs=False) == []

            # AppServer retain=False does NOT enter V2 compaction, yet survives repair/projection for the next turn.
            spec_off = validate_and_normalize_tool_output(
                {"name": "ephemeral_result", "output": "transient", "retain": False},
                has_non_empty_input=False,
            )
            msg_off = build_turn_tool_output_message(spec_off)
            assert msg_off.client_authored is False
            assert retained_input(adapter, [msg_off], retain_client_tool_outputs=True) == []

            # SDK tool-role named output with call_id=None survives reconcile, budget projection, extension validation, and snapshot round-trip.
            sdk_tool = LLMMessage(
                role="tool",
                content="sdk evidence",
                name="calendar_result",
                tool_call_id=None,
                client_authored=True,
            )
            builder = ContextBuilder(llm=adapter)
            builder._history_store.append(msg_on)
            builder._history_store.append(msg_off)
            builder._history_store.append(sdk_tool)
            assert builder.reconcile_dangling_tool_calls() == 0
            assert len(builder._history) == 3
            projected = builder._get_history_within_budget()
            assert len(projected) == 3
            assert len(_coerce_extension_context_messages([msg_on, msg_off, sdk_tool])) == 3

            # Wire projection emits valid standalone named function_call_output items.
            wire = adapter._build_responses_input(projected)
            assert [item["type"] for item in wire] == ["function_call_output"] * 3
            assert all(item["call_id"] is None and item["name"] for item in wire)

            # Snapshot round-trip preserves client_authored and provider_items.
            snap = json.loads(json.dumps(builder.export_snapshot()))
            restored = ContextBuilder(llm=adapter)
            restored.load_snapshot(snap)
            assert [m.client_authored for m in restored._history] == [True, False, True]
            assert len(retained_input(adapter, restored._history, retain_client_tool_outputs=True)) == 2

            # Negative control: real orphan with non-None call_id is still dropped/rejected.
            orphan = LLMMessage(role="tool", content="orphan", tool_call_id="missing-call", name="read_file")
            builder._history_store.append(orphan)
            builder.reconcile_dangling_tool_calls()
            assert len(builder._history) == 3
            with pytest.raises(ValueError, match="orphan tool result"):
                _coerce_extension_context_messages([orphan])

            # Developer client_authored injection also survives snapshot round-trip.
            dev_msg, _ = response_item_to_llm_message_and_v2(
                {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "client dev"}]}
            )
            assert dev_msg.client_authored is True
            assert len(retained_input(adapter, [dev_msg], retain_client_developer_messages=True)) == 1
        finally:
            await adapter.aclose()
