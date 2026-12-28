from __future__ import annotations

import asyncio
import json
from copy import deepcopy
from dataclasses import replace

import httpx
import pytest

from backend.agent.context import ContextBuilder
from backend.config import LLMSettings
from backend.config_helpers import _apply_model_provider_overrides
from backend.llm.base import LLMMessage, SideQueryOptions, StreamEventType
from backend.llm.openai_adapter import (
    OpenAIAdapter,
    _responses_client_metadata,
    _responses_include_internal_metadata,
)
from backend.tests.compaction.test_manual_compaction_model_lifetime import CompactEndpoint
from backend.tests.compaction.test_native_compaction_v2 import events, response
from backend.tests.responses.test_responses_websocket import endpoint, terminal


def source_metadata(attribution=None):
    return {"session_id": "source-session", "thread_id": "source-thread", "turn_id": "source-turn",
        "window_id": "source-window", "request_kind": "turn", "parent_turn_id": "parent-turn",
        "tool_namespaces_info": {"mcp": {"functions": {"inspect": {"description": "source tool"}}}},
        "mcp_attribution": attribution if attribution is not None else {"status": "attributed", "server": "source-mcp"}}


def assert_wire(body, headers, source, expected):
    client = body["client_metadata"]
    assert ("mcp_attribution" in client) is expected
    if expected:
        assert json.loads(client["mcp_attribution"]) == source["mcp_attribution"]
    canonical = json.loads(client["x-codex-turn-metadata"])
    assert "mcp_attribution" not in canonical and canonical["tool_namespaces_info"] == source["tool_namespaces_info"]
    if headers is not None:
        assert "mcp_attribution" not in headers
        header = json.loads(headers["x-codex-turn-metadata"])
        assert "mcp_attribution" not in header and "tool_namespaces_info" not in header


@pytest.mark.parametrize("destination,expected", [
    ("https://api.openai.com/v1/responses", True),
    ("https://API.OPENAI.COM/v1/responses", True),
    ("https://chatgpt.com/backend-api/codex/responses", True),
    ("https://foo.chatgpt.com/responses", True),
    ("https://chat.openai.com/responses", True),
    ("https://chatgpt-staging.com/responses", True),
    ("https://api.chatgpt-staging.com/responses", True),
    ("http://api.openai.com/v1/responses", False),
    ("http://chatgpt.com/responses", False),
    ("https://api.openai.com.evil.example/responses", False),
    ("https://evilchatgpt.com/responses", False),
    ("https://chatgpt.com.evil.example/responses", False),
    ("https://foo.chat.openai.com/responses", False),
    ("https://api.openai.com@evil.example/responses", False),
    ("https://custom.invalid/responses?host=api.openai.com", False),
    ("https://api.openai.com./responses", False),
    ("https://[broken/responses", False),
])
def test_source_destination_gate_uses_https_and_the_exact_host_rules(destination, expected):
    settings = LLMSettings(api_key="fixture", provider="custom")
    assert _responses_include_internal_metadata(settings, destination) is expected
    assert _responses_include_internal_metadata(replace(settings, include_internal_metadata=True), destination)
    assert _responses_include_internal_metadata(replace(settings, provider="openai"), destination)


def test_serialized_provider_entry_cannot_enable_runtime_internal_metadata():
    settings = LLMSettings(api_key="fixture", provider="fixture", base_url="https://custom.invalid/v1")
    data = {"model_providers": {"fixture": {"name": "Fixture", "include_internal_metadata": True, "supports_websockets": True}}}
    before = deepcopy(data)
    resolved = _apply_model_provider_overrides(settings, "fixture", data, resolve_credentials=False)
    assert resolved.responses_websocket and not resolved.include_internal_metadata
    assert not _responses_include_internal_metadata(resolved, resolved.base_url)
    assert data == before


def test_source_turn_blob_requires_request_kind_even_when_attribution_is_admitted():
    source = source_metadata()
    source.pop("request_kind")
    client = _responses_client_metadata({"_source_responses_metadata": source}, include_internal=True)
    assert client["turn_id"] == "source-turn"
    assert json.loads(client["mcp_attribution"]) == source["mcp_attribution"]
    assert "x-codex-turn-metadata" not in client


@pytest.mark.parametrize("value,reason", [
    ({"text": "a" * (16 * 1024 - 11)}, None),
    ({"text": "a" * (16 * 1024 - 10)}, "payload_too_large"),
    ({"text": "汉" * 5500}, "payload_too_large"),
    ({"invalid": {1, 2}}, "serialization_failed"),
    ({"invalid": "\ud800"}, "serialization_failed"),
])
def test_source_attribution_bound_counts_utf8_and_falls_back_without_touching_input(value, reason):
    source = source_metadata(value)
    before = deepcopy(source)
    metadata = {"_source_responses_metadata": source}
    denied = _responses_client_metadata(metadata)
    assert "mcp_attribution" not in denied
    assert "mcp_attribution" not in json.loads(denied["x-codex-turn-metadata"])
    admitted = _responses_client_metadata(metadata, include_internal=True)
    if reason is None:
        assert json.loads(admitted["mcp_attribution"]) == value
        assert len(admitted["mcp_attribution"].encode("utf-8")) == 16 * 1024
    else:
        assert json.loads(admitted["mcp_attribution"]) == {"status": "attribution_error", "error_reason": reason}
    assert source == before


@pytest.mark.parametrize("provider,runtime,destination,expected", [
    ("custom", False, "https://custom.invalid/v1", False),
    ("custom", False, "https://api.openai.com/v1", True),
    ("custom", False, "https://foo.chatgpt.com/backend-api/codex", True),
    ("custom", False, "http://chatgpt.com/v1", False),
    ("custom", True, "http://custom.invalid/v1", True),
    ("openai", False, "http://custom.invalid/v1", True),
])
def test_actual_responses_http_request_projects_provider_gate(provider, runtime, destination, expected):
    async def scenario():
        requests = []
        def send(request):
            requests.append((json.loads(request.content), dict(request.headers)))
            return response([terminal("source-response")])
        source = source_metadata()
        original = deepcopy(source)
        async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as client:
            adapter = OpenAIAdapter(LLMSettings(api_key="fixture", provider=provider, model="fixture-model",
                wire_api="responses", base_url=destination, responses_websocket=False,
                include_internal_metadata=runtime), http_client=client)
            try:
                collected = [event async for event in adapter.stream_chat([LLMMessage(role="user", content="inspect")],
                    metadata={"_source_responses_metadata": source})]
                assert collected[-1].type == StreamEventType.DONE
                [(body, headers)] = requests
                assert_wire(body, headers, source, expected)
                assert source == original
            finally:
                await adapter.aclose()
    asyncio.run(scenario())


@pytest.mark.parametrize("runtime", [False, True])
def test_actual_websocket_body_keeps_attribution_out_of_handshake_and_turn_blob(runtime):
    async def scenario():
        handshakes = []
        def handshake(_socket, request):
            handshakes.append(dict(request.headers))
        async def respond(socket, _request, _index):
            await socket.send(json.dumps(terminal("source-response")))
        source = source_metadata()
        async with endpoint(respond, process_request=handshake) as (adapter, requests, _connections):
            adapter._settings = replace(adapter._settings, provider="custom", include_internal_metadata=runtime)
            collected = [event async for event in adapter.stream_chat([LLMMessage(role="user", content="inspect")],
                metadata={"thread_id": "source-thread", "turn_id": "source-turn", "_source_responses_metadata": source})]
            assert collected[-1].type == StreamEventType.DONE
            assert len(requests) == len(handshakes) == 1
            assert_wire(requests[0], handshakes[0], source, runtime)
    asyncio.run(scenario())


@pytest.mark.parametrize("runtime", [False, True])
def test_actual_local_compaction_socket_request_uses_the_same_provider_gate(runtime):
    async def scenario(server):
        adapter = OpenAIAdapter(LLMSettings(api_key="fixture", provider="custom", model="fixture-model",
            wire_api="responses", base_url=server.url, responses_websocket=False, native_compaction=False,
            include_internal_metadata=runtime))
        source = source_metadata()
        builder = ContextBuilder(llm=adapter, conversation_id="source-thread", base_instructions="Source base")
        builder.append_user("Retain the original request")
        builder.append_assistant("Settled work")
        try:
            await builder.compact(manual=True, request_metadata={"_source_responses_metadata": source})
            [(path, body)] = server.requests
            assert path == "/v1/responses" and body["tools"] == []
            # Compact drains the finalized tool inventory as in compact.rs.
            client = body["client_metadata"]
            assert ("mcp_attribution" in client) is runtime
            canonical = json.loads(client["x-codex-turn-metadata"])
            assert canonical["request_kind"] == "compaction" and "mcp_attribution" not in canonical
            assert "tool_namespaces_info" not in canonical
        finally:
            await adapter.aclose()
    with CompactEndpoint() as server:
        asyncio.run(scenario(server))


@pytest.mark.parametrize("runtime", [False, True])
def test_v2_compaction_and_standalone_side_query_share_the_source_metadata_projection(runtime):
    async def scenario():
        requests = []
        def send(request):
            body = json.loads(request.content)
            requests.append((body, dict(request.headers)))
            return response(events() if body["input"][-1].get("type") == "compaction_trigger"
                else [terminal("source-side-response")])
        source = source_metadata()
        original = deepcopy(source)
        async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as client:
            adapter = OpenAIAdapter(LLMSettings(api_key="fixture", provider="custom", model="fixture-model",
                wire_api="responses", base_url="http://custom.invalid/v1", responses_websocket=False,
                include_internal_metadata=runtime), http_client=client)
            adapter.configure_remote_compaction("v2")
            try:
                await adapter.compact_context_v2([LLMMessage(role="user", content="inspect")], tools=[],
                    metadata={"_source_responses_metadata": source})
                text = await adapter.side_query([LLMMessage(role="user", content="inspect")],
                    options=SideQueryOptions(operation="source-inspect", source_responses_metadata=source,
                        source_window_id="side-window", source_subagent_header="memory_consolidation"))
                assert text == "Finished." and len(requests) == 2
                for body, headers in requests:
                    assert_wire(body, headers, source, runtime)
                assert requests[1][0]["client_metadata"]["parent_turn_id"] == "parent-turn"
                assert requests[1][1]["x-codex-window-id"] == "side-window"
                assert source == original
            finally:
                await adapter.aclose()
    asyncio.run(scenario())
