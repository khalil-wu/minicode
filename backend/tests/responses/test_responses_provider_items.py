"""Provider item boundaries on the real HTTP and WebSocket request paths."""
from copy import deepcopy
from dataclasses import replace
import json

import httpx
import pytest

from backend.config import LLMSettings
from backend.llm.base import LLMMessage, StreamEventType
from backend.llm.openai_adapter import OpenAIAdapter
from backend.tests.responses.test_responses_websocket import collect, endpoint, terminal


@pytest.mark.asyncio
@pytest.mark.parametrize("duplicate", [False, True])
async def test_websocket_keeps_distinct_tool_names_when_a_namespace_split_changes(duplicate):
    item = {"type": "function_call", "id": "fn1", "call_id": "call1", "status": "completed",
            "namespace": "sample", "name": "group__read", "arguments": "{}"}
    changed = {**item, "namespace": "sample__group", "name": "read"}

    async def respond(socket, request, index):
        for value in ([item, changed] if duplicate else [item]):
            await socket.send(json.dumps({"type": "response.output_item.done", "output_index": 0, "item": value}))
        await socket.send(json.dumps(terminal(str(index), output=[changed])))

    async with endpoint(respond) as (adapter, _, _):
        events = await collect(adapter, [LLMMessage(role="user", content="Read.")])
    assert events[-1].type == StreamEventType.ERROR
    assert events[-1].raw["protocol_error_code"] == (
        "conflicting_function_call_done" if duplicate else "terminal_function_call_mismatch")
    assert not any(event.type == StreamEventType.TOOL_CALL and event.tool_calls_final for event in events)


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", ["custom", "openai"])
async def test_http_cleans_only_internal_item_fields_and_keeps_encrypted_context(provider):
    metadata = {"turn_id": "turn-original", "content_item_kinds": ["user.text"]}
    items = [
        {"type": "message", "role": "user", "content": "hello", "encrypted_content": "message-token",
            "internal_chat_message_metadata_passthrough": metadata},
        {"type": "function_call", "call_id": "call-original", "name": "inspect", "arguments": "{}",
            "encrypted_content": "call-token", "encrypted_function_args": ["opaque"],
            "internal_chat_message_metadata_passthrough": metadata},
        {"type": "function_call_output", "call_id": "call-original", "output": json.dumps({
            "encrypted_content": "user-owned result", "internal_chat_message_metadata_passthrough": "user data"})},
        *[{"type": kind, "encrypted_content": kind + "-token"} for kind in ("reasoning", "compaction", "context_compaction")],
        {"type": "agent_message", "author": "child", "recipient": "root", "content": [
            {"type": "encrypted_content", "encrypted_content": "attributed-agent-payload"}]},
    ]
    original = deepcopy(items)
    captured = []
    async def respond(request):
        captured.append(json.loads(request.content))
        return httpx.Response(200, json=terminal("response")["response"])
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(LLMSettings(provider=provider, api_key="fixture", model="fixture-model",
            wire_api="responses",
            base_url="https://api.openai.com/v1" if provider == "openai" else "https://example.test/v1"),
            http_client=client)
        try:
            await adapter._create_responses_request({"model": "fixture-model", "input": items})
        finally:
            await adapter.aclose()
    sent = captured[0]["input"]
    assert items == original
    assert sent[2:] == original[2:]
    if provider == "openai":
        assert sent == original
    else:
        assert "internal_chat_message_metadata_passthrough" not in sent[0]
        assert "internal_chat_message_metadata_passthrough" not in sent[1]
        assert "encrypted_content" not in sent[0] and "encrypted_content" not in sent[1]
        assert "encrypted_function_args" not in sent[1]
        assert sent[0]["content"] == "hello" and sent[1]["arguments"] == "{}"


@pytest.mark.asyncio
async def test_custom_websocket_omits_admission_metadata_without_mutating_host_identity():
    async def respond(socket, request, index):
        await socket.send(json.dumps(terminal(str(index))))
    message = LLMMessage(role="user", content="hello", is_user_input=True,
        accepted_input={"order": 1, "model_item_id": "msg_original", "turn_id": "original",
            "single_text": True, "text_start": 0, "text_length": 5})
    facts = deepcopy(message.accepted_input)
    async with endpoint(respond) as (adapter, requests, _connections):
        adapter._settings = replace(adapter._settings, provider="custom")
        events = await collect(adapter, [message])
        assert events[-1].type == StreamEventType.DONE
        admitted = next(item for item in requests[0]["input"] if item.get("id") == "msg_original")
        assert "internal_chat_message_metadata_passthrough" not in admitted
        assert admitted["content"] == [{"type": "input_text", "text": "hello"}]
    assert message.accepted_input == facts


@pytest.mark.asyncio
@pytest.mark.parametrize("with_function", [False, True])
async def test_server_search_never_claims_a_client_execution_slot(with_function):
    search = {"type": "tool_search_call", "id": "search", "execution": "server",
              "call_id": "shared", "arguments": {"query": "inspect"}}
    function = {"type": "function_call", "id": "fn", "call_id": "shared", "name": "inspect", "arguments": "{}"}
    items = [search, function] if with_function else [search]

    async def respond(socket, request, index):
        for position, item in enumerate(items):
            for phase in ("added", "done"):
                await socket.send(json.dumps({"type": f"response.output_item.{phase}",
                                              "output_index": position, "item": item}))
        await socket.send(json.dumps(terminal(str(index), output=items)))

    async with endpoint(respond) as (adapter, _, _):
        events = await collect(adapter, [LLMMessage(role="user", content="Read.")])
    assert events[-1].type == StreamEventType.DONE, events[-1].raw
    assert events[-1].provider_items == items
    expected = ["inspect"] if with_function else []
    assert [e.tool_call_start.name for e in events if e.tool_call_start] == expected
    assert [c.name for e in events if e.tool_calls_committed for c in e.tool_calls] == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("with_ids", [False, True])
async def test_server_search_with_null_call_id_survives_snapshot_and_websocket(tmp_path, with_ids):
    from backend.agent.context import ContextBuilder

    # protocol/src/models.rs::tool_search_server_items_allow_null_call_id
    common = {"execution": "server", "call_id": None, "status": "completed"}
    search = {**common, "type": "tool_search_call", "arguments": {"paths": ["crm"]}}
    result = {**common, "type": "tool_search_output", "tools": [{"type": "function", "name": "inspect"}]}
    if with_ids:
        search.update(id="tsc_1", encrypted_content="opaque")
        result.update(id="tso_1")
    items = [search, result]

    async def respond(socket, request, index):
        for position, item in enumerate(items):
            await socket.send(json.dumps({"type": "response.output_item.done", "output_index": position, "item": item}))
        await socket.send(json.dumps(terminal(str(index), output=items)))

    async with endpoint(respond) as (adapter, _, _):
        events = await collect(adapter, [LLMMessage(role="user", content="Read.")])
        assert events[-1].type == StreamEventType.DONE, events[-1].raw
        assert events[-1].provider_items == items
        assert not any(event.tool_call_start or event.tool_calls for event in events)
        context = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        context.append_assistant("", provider_items=events[-1].provider_items)
        snapshot = json.loads(json.dumps(context.export_snapshot()))
    async with endpoint(respond, handle_warmup=True) as (adapter, requests, _):
        restored = ContextBuilder(llm=adapter, workspace_root=tmp_path)
        restored.load_snapshot(snapshot)
        restored.append_user("Continue.")
        assert (await collect(adapter, restored._get_history_within_budget()))[-1].type == StreamEventType.DONE
        assert [i for i in requests[0]["input"] if i.get("execution") == "server"] == items
