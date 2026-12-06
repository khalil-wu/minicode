"""Source-visible Responses costs across capture, history, admission and replay."""
from __future__ import annotations

from copy import deepcopy
import json

import httpx
import pytest
import pytest_asyncio

from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.config import LLMSettings
from backend.llm.base import (
    LLMMessage,
    ToolCallEvent,
    estimate_llm_context_tokens,
    estimate_llm_message_tokens,
    estimate_responses_item_tokens,
)
from backend.llm.native_compaction import NATIVE_COMPACTION_TYPE
from backend.llm.openai_adapter import (
    OpenAIAdapter,
    _responses_provider_items_from_response,
    _responses_tool_calls_from_provider_items,
)


@pytest_asyncio.fixture
async def adapter():
    def reject_request(request):
        raise AssertionError(f"Estimate/replay regression made a request: {request.url}")

    async with httpx.AsyncClient(transport=httpx.MockTransport(reject_request)) as client:
        value = OpenAIAdapter(LLMSettings(api_key="fixture", provider="openai",
            base_url="https://fixture.invalid/v1", model="alpha", wire_api="responses",
            native_compaction=True), http_client=client)
        try:
            yield value
        finally:
            await value.aclose()


def assert_history_request_and_wire(adapter, message, expected_tokens, expected_wire):
    original = deepcopy(message.provider_items)
    original_bytes = json.dumps(original, ensure_ascii=False).encode("utf-8")
    builder = ContextBuilder(llm=adapter)
    builder._history_store.append(message)
    assert estimate_llm_message_tokens(message) == expected_tokens
    assert estimate_llm_context_tokens([message]) == expected_tokens
    assert builder._history_tokens_total == expected_tokens
    assert builder.get_budget_snapshot(AgentState(user_message=""), messages=[message])["used"] == expected_tokens
    builder.begin_provider_request([message], [])
    assert builder._request_prompt_estimate == expected_tokens
    assert adapter._build_responses_input([message]) == expected_wire
    if message.role == "tool" or message.provider_items:
        assert builder._window_item_tokens(message) == expected_tokens
    assert message.provider_items == original
    assert json.dumps(message.provider_items, ensure_ascii=False).encode("utf-8") == original_bytes


def captured_function():
    arguments = json.dumps({"command": 'printf "%s\\n" "' + "line\\value\n" * 400 + '"'},
        ensure_ascii=False, separators=(",", ":"))
    return _responses_provider_items_from_response({"output": [{
        "type": "function_call", "id": "call-item-fixture", "call_id": "call-fixture",
        "name": "run_command", "arguments": arguments, "status": "completed",
    }]})


@pytest.mark.asyncio
@pytest.mark.parametrize("semantic_duplicate", [False, True])
async def test_captured_function_counts_raw_arguments_once(adapter, semantic_duplicate):
    items = captured_function()
    calls = _responses_tool_calls_from_provider_items(items) if semantic_duplicate else []
    message = LLMMessage("assistant", tool_calls=calls, provider_items=items)
    # history.rs counts name + default namespace + raw arguments, with no JSON envelope.
    assert_history_request_and_wire(adapter, message, 1314, items)


@pytest.mark.asyncio
async def test_semantic_function_without_provider_items_uses_same_source_cost(adapter):
    items = captured_function()
    calls = _responses_tool_calls_from_provider_items(items)
    message = LLMMessage("assistant", tool_calls=calls)
    wire = [{"type": "function_call", "call_id": "call-fixture",
        "name": "run_command", "arguments": items[0]["arguments"]}]
    assert_history_request_and_wire(adapter, message, 1314, wire)


@pytest.mark.asyncio
@pytest.mark.parametrize("text,expected", [
    ('Line "quoted" \\ value\n' * 300, 1650),
    ('中文 "引号" \\ 路径\n' * 100, 625),
], ids=["escaped-ascii", "visible-utf8"])
async def test_authoritative_message_replaces_scalar_text(adapter, text, expected):
    response = {"output": [{"type": "message", "id": "message-fixture", "role": "assistant",
        "status": "completed", "phase": "final_answer",
        "content": [{"type": "output_text", "text": text, "annotations": []}]}]}
    original = deepcopy(response)
    items = _responses_provider_items_from_response(response, include_messages=True)
    message = LLMMessage("assistant", text, provider_items=items)
    assert_history_request_and_wire(adapter, message, expected, items)
    assert estimate_llm_message_tokens(message, content="a second scalar projection" * 1000) == expected
    assert response == original


@pytest.mark.asyncio
@pytest.mark.parametrize("item,expected", [
    ({"type": "reasoning", "id": "encrypted-reasoning", "encrypted_content": "A" * 12000,
        "summary": []}, 2088),
    ({"type": "reasoning", "id": "plaintext-reasoning", "summary": [
        {"type": "summary_text", "text": "public reasoning summary " * 300}]}, 0),
], ids=["encrypted-envelope", "plaintext-summary"])
async def test_captured_reasoning_uses_source_replay_cost(adapter, item, expected):
    items = _responses_provider_items_from_response({"output": [item]})
    assert_history_request_and_wire(adapter, LLMMessage("assistant", provider_items=items), expected, items)


@pytest.mark.asyncio
@pytest.mark.parametrize("retained_text", [False, True])
async def test_native_window_counts_returned_items_and_ignores_carrier(adapter, retained_text):
    items = []
    if retained_text:
        items.append({"type": "message", "id": "retained-message", "role": "assistant",
            "content": [{"type": "output_text", "text": 'Line "quoted" \\ value\n' * 300,
                "annotations": []}]})
    items.append({"type": "compaction", "id": "compaction-fixture", "encrypted_content": "A" * 120000})
    window = {"type": NATIVE_COMPACTION_TYPE, "origin": adapter.native_context_origin,
        "model": "carrier model name " * 1000, "response_id": "response-fixture", "output": items}
    message = LLMMessage("assistant", "carrier text " * 1000,
        provider_items=[window, {"type": "reasoning", "encrypted_content": "A" * 12000}],
        tool_calls=[ToolCallEvent("carrier-call", "run_command", {"command": "carrier command"})],
        images=[{"media_type": "image/png", "data": "opaque-image"}],
        documents=[{"media_type": "application/pdf", "data": "opaque-document", "file_name": "carrier.pdf"}])
    expected = 11650 if retained_text else 10000
    assert_history_request_and_wire(adapter, message, expected, items)
    assert estimate_llm_message_tokens(message, content="overridden carrier text" * 1000) == expected


@pytest.mark.asyncio
async def test_function_id_fallback_suppresses_semantic_duplicate(adapter):
    # An id-only saved item uses the wire fallback; canonical response capture requires call_id.
    item = {"type": "function_call", "id": "saved-call", "name": "run", "arguments": '{"a":"中文"}'}
    message = LLMMessage("assistant", provider_items=[item],
        tool_calls=[ToolCallEvent("saved-call", "run", {"a": "中文"})])
    assert_history_request_and_wire(adapter, message, 7, [item])


@pytest.mark.asyncio
@pytest.mark.parametrize("has_authoritative_items", [False, True])
async def test_unmatched_semantic_call_remains_in_estimate_and_wire(adapter, has_authoritative_items):
    items = captured_function() if has_authoritative_items else []
    unmatched = ToolCallEvent("second-call", "mcp__run", {"b": "中文", "a": "x"},
        native_name="run", native_namespace="mcp")
    original_arguments = deepcopy(unmatched.arguments)
    calls = [*_responses_tool_calls_from_provider_items(items), unmatched]
    message = LLMMessage("assistant", provider_items=items, tool_calls=calls)
    second_wire = {"type": "function_call", "call_id": "second-call",
        "name": "run", "namespace": "mcp", "arguments": '{"a":"x","b":"中文"}'}
    # The second call has 28 visible UTF-8 bytes, including its native name and namespace.
    expected = 1321 if has_authoritative_items else 7
    assert_history_request_and_wire(adapter, message, expected, [*items, second_wire])
    assert unmatched.arguments == original_arguments


@pytest.mark.asyncio
@pytest.mark.parametrize("has_authoritative_items", [False, True])
async def test_tool_search_counts_arguments_json_once(adapter, has_authoritative_items):
    item = {"type": "tool_search_call", "id": "search-item", "call_id": "search-call",
        "execution": "client", "status": "completed",
        "arguments": {"query": '中文 "x" \\ path\n' * 1000}}
    items = _responses_provider_items_from_response({"output": [item]})
    message = LLMMessage("assistant", provider_items=items if has_authoritative_items else [],
        tool_calls=_responses_tool_calls_from_provider_items(items))
    # Tool-search JSON is visible; its outer ResponseItem and semantic duplicate are not.
    wire = items if has_authoritative_items else [{"type": "tool_search_call", "call_id": "search-call",
        "execution": "client", "arguments": item["arguments"]}]
    assert_history_request_and_wire(adapter, message, 5503, wire)


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["native_tool_output", "history_notes_output", "code_mode_output", "mcp_output"])
async def test_native_tool_body_estimate_includes_actual_wire_call_id(adapter, field):
    body = [{"type": "input_text", "text": '中文 "x" \\ path\n' * 100}]
    original = deepcopy(body)
    message = LLMMessage("tool", "UI carrier preview " * 1000, name="mcp__fixture__run",
        tool_call_id="call-中文", **{field: body})
    # Source counts 1,800 visible body bytes + 11 call-id bytes; no display or tool-name envelope.
    wire = [{"type": "function_call_output", "call_id": "call-中文", "output": body}]
    assert_history_request_and_wire(adapter, message, 453, wire)
    assert getattr(message, field) == original


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [None, "completed", "error"])
async def test_plain_tool_estimate_uses_unwrapped_body_and_wire_call_id(adapter, status):
    content = "out" if status is None else (
        f'<function_call_result status="{status}" call_id="call">\nout\n</function_call_result>')
    message = LLMMessage("tool", content, name="read", tool_call_id="call")
    wire = {"type": "function_call_output", "call_id": "call", "output": "out"}
    if status is not None:
        wire["status"] = "completed" if status == "completed" else "incomplete"
    # XML status framing is removed by the actual request projection: 3 output + 4 ID bytes.
    assert_history_request_and_wire(adapter, message, 2, [wire])
    assert message.content == content


@pytest.mark.asyncio
@pytest.mark.parametrize("data_size", [4000, 400000])
async def test_plain_tool_image_uses_source_image_cost_after_status_projection(adapter, data_size):
    content = '<function_call_result status="completed" call_id="call">\nout\n</function_call_result>'
    images = [{"media_type": "image/png", "data": "A" * data_size}]
    message = LLMMessage("tool", content, name="image", tool_call_id="call", images=images)
    original = deepcopy(images)
    wire = {"type": "function_call_output", "call_id": "call", "status": "completed", "output": [
        {"type": "input_text", "text": "out"},
        {"type": "input_image", "image_url": "data:image/png;base64," + "A" * data_size, "detail": "high"}]}
    # Source counts 7,373 image bytes + 3 text bytes + 4 call-id bytes, regardless of base64 size.
    assert_history_request_and_wire(adapter, message, 1845, [wire])
    assert message.content == content and message.images == original


@pytest.mark.asyncio
async def test_tool_search_output_counts_only_tools_json(adapter):
    tools = [{"type": "function", "name": "read", "parameters": {"type": "object"}}]
    original = deepcopy(tools)
    call_id = "carrier-call-id-中文" * 1000
    message = LLMMessage("tool", "UI carrier preview " * 1000, tool_call_id=call_id, tool_search_output=tools)
    wire = [{"type": "tool_search_output", "call_id": call_id, "status": "completed",
        "execution": "client", "tools": tools}]
    # The tools JSON has 66 visible bytes; tool-search output does not charge its call-id.
    assert_history_request_and_wire(adapter, message, 17, wire)
    assert message.tool_search_output == original


@pytest.mark.asyncio
@pytest.mark.parametrize("role,origin", [("assistant", ""), ("user", "agent")])
async def test_attributed_agent_input_counts_author_and_recipient_once(adapter, role, origin):
    text = "中文 \\ path\n" * 100
    item = {"type": "agent_message", "id": "agent-input", "author": "/root/worker",
        "recipient": "/root", "content": [{"type": "input_text", "text": text}],
        "internal_chat_message_metadata_passthrough": {"turn_id": "original-turn"}}
    message = LLMMessage(role, text, input_origin=origin, provider_items=[item])
    if origin == "agent":
        message.images = [{"media_type": "image/png", "data": "ignored-carrier-image"}]
        message.documents = [{"media_type": "application/pdf", "data": "ignored-carrier-document"}]
    # 1,400 text bytes plus 17 author/recipient bytes, independent of item metadata.
    assert_history_request_and_wire(adapter, message, 355, [item])


@pytest.mark.parametrize("kind,length,expected", [
    ("reasoning", 866, 0), ("reasoning", 867, 0),
    ("reasoning", 872, 1), ("reasoning", 874, 2),
    ("compaction", 12, 1), ("compaction", 13, 2),
    ("context_compaction", 12000, 1000),
])
def test_encrypted_reasoning_and_compaction_have_distinct_rounding(kind, length, expected):
    item = {"type": kind, "id": "ignored-id", "encrypted_content": "A" * length}
    assert estimate_responses_item_tokens(item) == expected


@pytest.mark.parametrize("item,expected", [
    ({"type": "agent_message", "author": "a", "recipient": "b", "content": [
        {"type": "input_text", "text": "x"},
        {"type": "encrypted_content", "encrypted_content": "A" * 12000}]}, 1689),
    ({"type": "function_call_output", "call_id": "call", "name": "run", "namespace": "functions", "output": [
        {"type": "input_text", "text": "x"},
        {"type": "encrypted_content", "encrypted_content": "A" * 12000}]}, 1692),
    ({"type": "custom_tool_call_output", "call_id": "call", "name": "run", "output": [
        {"type": "input_text", "text": "x"},
        {"type": "encrypted_content", "encrypted_content": "A" * 12000}]}, 1690),
], ids=["agent", "function-output", "custom-output"])
def test_encrypted_output_uses_nine_sixteenths_visible_bytes(item, expected):
    original = deepcopy(item)
    assert estimate_responses_item_tokens(item) == expected
    assert item == original
