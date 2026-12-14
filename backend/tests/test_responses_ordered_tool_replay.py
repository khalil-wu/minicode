"""Codex 37103d7f core/src/context_manager/history.rs keeps model item order in for_prompt."""

from copy import deepcopy
import json

import httpx
import pytest

from backend.agent.context import ContextBuilder
from backend.config import LLMSettings
from backend.llm.base import LLMMessage, StreamEventType, ToolCallEvent
from backend.llm.openai_adapter import OpenAIAdapter
from backend.tests.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.test_committed_tool_scheduling import WorkTool, run_case
from backend.tests.test_responses_websocket import function_call, terminal


@pytest.mark.asyncio
async def test_tool_then_reasoning_keeps_provider_order_on_next_request_and_snapshot_restore(tmp_path):
    output = [function_call(), {"type": "reasoning", "id": "after-call", "summary": [],
                                "encrypted_content": "opaque-fixture"}]

    async def respond(request, _reader, writer):
        assert (request.method, request.path) == ("POST", "/v1/responses")
        if request.index == 1:
            frames = [{"type": "response.output_item.done", "output_index": index, "item": item}
                      for index, item in enumerate(output)]
            await send_sse(writer, [*frames, terminal("first", output=output)])
        else:
            await send_sse(writer, [terminal(f"response-{request.index}")])

    async with http_endpoint(respond) as endpoint, httpx.AsyncClient(trust_env=False) as client:
        settings = LLMSettings(api_key="fixture", provider="openai", model="fixture-model",
                               base_url=endpoint.url + "/v1", wire_api="responses", proxy_mode="direct")
        tool = WorkTool("inspect")
        adapter = OpenAIAdapter(settings, http_client=client)
        try:
            state, context, _ = await run_case(tmp_path, adapter, [tool])
            assert state.terminal_status == "completed", state.stopped_reason
            assert tool.executions == 1
            snapshot = json.loads(json.dumps(context.export_snapshot()))
            assistant = next(entry for entry in snapshot["history"] if entry.get("tool_calls"))
            assert assistant["provider_items"] == output
        finally:
            await adapter.aclose()

        adapter = OpenAIAdapter(settings, http_client=client)
        try:
            restored = ContextBuilder(llm=adapter, workspace_root=tmp_path)
            restored.load_snapshot(snapshot)
            events = [event async for event in adapter.stream_chat([
                *restored._history, LLMMessage(role="user", content="Continue.", is_user_input=True),
            ])]
            assert events[-1].type == StreamEventType.DONE
        finally:
            await adapter.aclose()

    assert len(endpoint.requests) == 3
    for request in endpoint.requests[1:]:
        replay = [item for item in request.body["input"] if item.get("type") in
                  {"function_call", "reasoning", "function_call_output"}]
        assert replay[:-1] == output
        assert replay[-1]["type"] == "function_call_output"
        assert replay[-1]["call_id"] == "call-1"
        assert "inspect finished" in replay[-1]["output"]


@pytest.mark.asyncio
async def test_interleaved_native_items_and_legacy_preamble_keep_their_positions():
    adapter = OpenAIAdapter(LLMSettings(api_key="fixture", provider="openai", model="fixture-model",
                                        base_url="https://fixture.invalid/v1", wire_api="responses"))
    try:
        reasoning = {"type": "reasoning", "id": "reason", "encrypted_content": "opaque-fixture"}
        call = function_call()
        message = {"type": "message", "role": "assistant", "id": "update", "phase": "commentary",
                   "content": [{"type": "output_text", "text": "Checking."}]}
        search = {"type": "tool_search_call", "id": "lookup", "call_id": "call-2",
                  "execution": "client", "arguments": {"query": "inspect"}}
        items = [call, message, search, reasoning]
        original = deepcopy(items)
        assistant = LLMMessage(role="assistant", content="Checking.", provider_items=items,
                               tool_calls=[ToolCallEvent(id="call-1", name="inspect", arguments={})])
        assert adapter._build_responses_input([assistant]) == [call, message, search, {**reasoning, "summary": []}]
        assert items == original

        legacy = LLMMessage(role="assistant", content="Checking.", phase="commentary",
                            provider_items=[reasoning, call])
        assert adapter._build_responses_input([legacy]) == [
            {**reasoning, "summary": []}, {key: value for key, value in message.items() if key != "id"}, call,
        ]
        assert "summary" not in reasoning
    finally:
        await adapter.aclose()
