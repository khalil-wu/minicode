from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from copy import deepcopy
from dataclasses import replace
import json
from pathlib import Path
import socket
from uuid import NAMESPACE_OID, uuid5

from fastapi import FastAPI, Request, WebSocket
from fastapi.responses import Response
import pytest
import uvicorn

from backend.config import LLMSettings
from backend.llm.base import LLMMessage, SideQueryOptions, StreamEventType
from backend.llm.model_request_policy import ModelRequestPolicy
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.provider_contracts import ModelDefinition, ProviderAdapterSpec
from backend.tests.tools.test_committed_tool_scheduling import WorkTool, run_case
from backend.tests.responses.test_responses_websocket import collect, endpoint, function_call, terminal
from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint


def enable_lite(adapter):
    adapter.apply_model_request_policy(ModelRequestPolicy(
        model=adapter._settings.model, use_responses_lite=True))


def adapter_for(server):
    adapter = OpenAIAdapter(LLMSettings(api_key="fixture", provider="openai",
        model="fixture-model", base_url=server.url, wire_api="responses",
        proxy_mode="direct", responses_websocket=False, supports_custom_tools=True))
    enable_lite(adapter)
    return adapter


def save_wire(path, **values):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(values, ensure_ascii=False, indent=2))


def function(name, *, namespace=None, freeform=False):
    tool = {"type": "function", "function": {"name": name, "description": name,
        "parameters": {"type": "object", "properties": {}}}}
    if namespace:
        tool["_minicode_namespace"] = {"name": namespace, "tool_name": name,
            "description": "Existing default tools" if namespace == "functions" else "Editing tools"}
    if freeform:
        tool["_minicode_freeform"] = {"input_field": "code", "description": "Run code",
            "format": {"type": "grammar", "syntax": "lark", "definition": "start: /.+/"}}
    return tool


@pytest.mark.asyncio
async def test_http_source_tool_order_ids_images_and_retry_request_copy(tmp_path):
    # Mirrors tools/src/tool_spec_tests.rs's mixed builtin/default/explicit
    # namespace golden case, exercised through the actual HTTP serializer.
    tools = [function("tool_search"), function("lookup_order"),
        function("edit", namespace="editor"), function("exec", freeform=True),
        function("existing", namespace="functions"), function("last")]
    user = LLMMessage(role="user", content="inspect image",
        images=[{"media_type": "image/png", "data": "XYZ", "detail": "original"}])
    image_output = LLMMessage(role="tool", name="inspect", tool_call_id="call-image",
        mcp_output=[{"type": "input_text", "text": "image output"},
            {"type": "input_image", "image_url": "data:image/png;base64,ABC", "detail": "high"}])
    attribution = LLMMessage(role="developer", content="runtime context", content_kind="runtime",
        content_metadata={"type": "input_image", "detail": "original", "owner": "attribution"})
    messages = [LLMMessage(role="system", content="基础 instructions 😀"), user,
        image_output, attribution]
    before = deepcopy(messages)
    with RateEndpoint(root=tmp_path / "http") as server:
        adapter = adapter_for(server)
        try:
            await collect(adapter, messages, tools=tools, owner="stable-thread")
            await collect(adapter, messages, tools=tools, owner="stable-thread")
            await collect(adapter, [replace(messages[0], content="changed instructions"), *messages[1:]],
                tools=tools, owner="stable-thread")
            await collect(adapter, messages, tools=tools, owner="other-thread")
            first, retry, changed, other = server.requests
            assert first == retry
            assert messages == before
            assert "tools" not in first and "instructions" not in first
            additional, base = first["input"][:2]
            definitions = additional["tools"]
            assert [tool["type"] for tool in definitions] == ["tool_search", "namespace", "namespace"]
            assert definitions[1]["name"] == "functions"
            assert definitions[1]["description"] == "Existing default tools"
            assert [(tool["type"], tool["name"]) for tool in definitions[1]["tools"]] == [
                ("function", "lookup_order"), ("custom", "exec"),
                ("function", "existing"), ("function", "last")]
            assert definitions[2]["name"] == "editor"
            namespace = uuid5(NAMESPACE_OID, "stable-thread")
            canonical = json.dumps(definitions, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
            assert additional["id"] == "at_" + str(uuid5(namespace, canonical))
            assert base["id"] == "msg_" + str(uuid5(namespace, "基础 instructions 😀"))
            assert base["role"] == additional["role"] == "developer"
            assert base["internal_chat_message_metadata_passthrough"] == {
                "content_item_kinds": ["model.base_instructions"]}
            assert changed["input"][0]["id"] == additional["id"]
            assert changed["input"][1]["id"] != base["id"]
            assert other["input"][0]["id"] != additional["id"]
            assert other["input"][1]["id"] != base["id"]
            assert first["parallel_tool_calls"] is False
            assert first["reasoning"]["context"] == "all_turns"
            assert "reasoning.encrypted_content" in first["include"]
            images = [block for item in first["input"] for block in (
                item.get("content", []) if item.get("role") else item.get("output", []))
                if isinstance(block, dict) and block.get("type") == "input_image"]
            assert len(images) == 2 and all("detail" not in block for block in images)
            assert first["input"][-1]["internal_chat_message_metadata_passthrough"][
                "content_item_metadata"][0]["detail"] == "original"
            headers = (tmp_path / "http" / "request-0.headers").read_text().lower()
            assert "x-openai-internal-codex-responses-lite: true" in headers
            assert "ws_request_header_x_openai_internal_codex_responses_lite" not in first["client_metadata"]
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("native_flag", [False, True])
async def test_native_model_flag_has_priority_over_stale_policy_on_actual_http(tmp_path, native_flag):
    with RateEndpoint(root=tmp_path / "http") as server:
        adapter = adapter_for(server)
        definition = ModelDefinition(provider="openai", id="fixture-model", name="Native",
            api="openai-responses", base_url=server.url, extra={"use_responses_lite": native_flag})
        adapter.provider_adapter_spec = ProviderAdapterSpec(provider_id="openai", model_id="fixture-model",
            api="openai-responses", api_key="fixture", base_url=server.url,
            headers={}, auth_header=True, max_tokens=0, model=definition)
        adapter.apply_model_request_policy(ModelRequestPolicy(model="fixture-model", use_responses_lite=not native_flag))
        try:
            await collect(adapter, [LLMMessage(role="system", content="native base"),
                LLMMessage(role="user", content="go")], tools=[function("inspect")])
            [request] = server.requests
            assert ("tools" not in request) == native_flag
            assert "instructions" not in request
            assert (request.get("reasoning", {}).get("context") == "all_turns") == native_flag
            headers = (tmp_path / "http" / "request-0.headers").read_text().lower()
            assert ("x-openai-internal-codex-responses-lite: true" in headers) == native_flag
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
async def test_lite_without_tools_or_instructions_adds_no_empty_prefix(tmp_path):
    with RateEndpoint(root=tmp_path / "http") as server:
        adapter = adapter_for(server)
        try:
            await collect(adapter, [LLMMessage(role="user", content="only user")])
            [request] = server.requests
            assert len(request["input"]) == 1
            assert request["input"][0]["role"] == "user"
            assert "tools" not in request and "instructions" not in request
            assert request["reasoning"]["context"] == "all_turns"
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
async def test_websocket_real_tool_result_reuse_keeps_transport_marker(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    handshakes = []
    def handshake(socket, request):
        handshakes.append(dict(request.headers))
    async def respond(socket, request, index):
        await socket.send(json.dumps(terminal(str(index), output=[function_call()] if index == 1 else None)))
    async with endpoint(respond, process_request=handshake, handle_warmup=True) as (adapter, requests, connections):
        enable_lite(adapter)
        tool = WorkTool("inspect")
        state, _, events = await run_case(tmp_path, adapter, [tool])
        assert state.terminal_status == "completed", state.stopped_reason
        assert tool.executions == 1 and len(connections) == 1 and len(requests) == 2
        assert requests[0]["input"][0]["type"] == "additional_tools"
        assert requests[1]["previous_response_id"] == "1"
        assert len(requests[1]["input"]) == 1
        assert requests[1]["input"][0]["type"] == "function_call_output"
        assert all(request["client_metadata"][
            "ws_request_header_x_openai_internal_codex_responses_lite"] == "true" for request in requests)
        assert handshakes[0]["x-openai-internal-codex-responses-lite"] == "true"
        assert any(event.type == "token_count" for event in events)
        save_wire(tmp_path / "wire" / "websocket.json", handshakes=handshakes, requests=requests)


@pytest.mark.asyncio
@pytest.mark.parametrize("warmup", ["connect", "prompt"])
async def test_lite_preconnect_and_prewarm_share_real_socket_and_headers(tmp_path, warmup):
    handshakes, frames = [], []
    def handshake(socket, request):
        handshakes.append(dict(request.headers))
    async def respond(socket, request, index):
        frames.append(deepcopy(request))
        await socket.send(json.dumps(terminal(str(index), output=[] if request.get("generate") is False else None)))
    async with endpoint(respond, process_request=handshake) as (adapter, requests, connections):
        enable_lite(adapter)
        messages = [LLMMessage(role="system", content="stable base"), LLMMessage(role="user", content="first")]
        metadata = {"thread_id": "thread", "turn_id": "turn"}
        task = (adapter.schedule_session_preconnect(metadata) if warmup == "connect" else
            adapter.schedule_session_prewarm(messages, [function("inspect")], metadata))
        assert task is not None
        await task
        events = [event async for event in adapter.stream_chat(messages, [function("inspect")], metadata=metadata)]
        assert events[-1].type == StreamEventType.DONE
        assert len(connections) == 1
        assert handshakes[0]["x-openai-internal-codex-responses-lite"] == "true"
        if warmup == "prompt":
            assert frames[0]["generate"] is False
            assert frames[0]["input"][0]["type"] == "additional_tools"
            assert frames[0]["client_metadata"]["ws_request_header_x_openai_internal_codex_responses_lite"] == "true"
        save_wire(tmp_path / "wire" / "warmup.json", handshakes=handshakes, requests=requests)


@pytest.mark.asyncio
async def test_simple_side_call_lite_uses_its_exact_model_and_separate_socket(tmp_path):
    async def respond(socket, request, index):
        await socket.send(json.dumps(terminal(str(index))))
    async with endpoint(respond) as (adapter, requests, connections):
        enable_lite(adapter)
        messages = [LLMMessage(role="system", content="side base"), LLMMessage(role="user", content="side")]
        await collect(adapter, messages, owner="main")
        options = SideQueryOptions(operation="fixture", session_id="side-session", thread_id="side-thread")
        assert await adapter.side_query(messages, options=options) == "Finished."
        assert len(connections) == 2
        assert requests[1]["client_metadata"]["thread_id"] == "side-thread"
        assert "instructions" not in requests[1]
        assert requests[1]["input"][0]["id"] != requests[0]["input"][0]["id"]
        assert await adapter.side_query(messages, options=replace(options, model_override="other-model")) == "Finished."
        assert requests[2]["model"] == "other-model"
        assert "instructions" not in requests[2] and "tools" in requests[2]
        assert requests[2]["input"][0]["role"] == "developer"
        assert "ws_request_header_x_openai_internal_codex_responses_lite" not in requests[2]["client_metadata"]
        assert "previous_response_id" not in requests[1] and "previous_response_id" not in requests[2]
        save_wire(tmp_path / "wire" / "side.json", requests=requests)


@asynccontextmanager
async def disconnecting_endpoint(root: Path):
    # A single real origin accepts both WS and HTTP; no mocked network fallback.
    app = FastAPI()
    http_requests, ws_requests, warmups, headers = [], [], [], []
    @app.websocket("/v1/responses")
    async def websocket_endpoint(ws: WebSocket):
        await ws.accept()
        headers.append(dict(ws.headers))
        while True:
            frame = await ws.receive_json()
            if frame.get("generate") is False:
                warmups.append(frame)
                await ws.send_json(terminal("prewarm", output=[]))
                continue
            ws_requests.append(frame)
            await ws.close(code=1011)
            return
    @app.post("/v1/responses")
    async def http_endpoint(request: Request):
        http_requests.append(await request.json())
        headers.append(dict(request.headers))
        return Response("data: " + json.dumps(terminal("http-recovered")) + "\n\n",
            media_type="text/event-stream")
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    port = listener.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off"))
    task = asyncio.create_task(server.serve(sockets=[listener]))
    try:
        async with asyncio.timeout(5):
            while not server.started:
                await asyncio.sleep(0.005)
        adapter = OpenAIAdapter(LLMSettings(api_key="fixture", provider="openai", model="fixture-model",
            base_url=f"http://127.0.0.1:{port}/v1", wire_api="responses", proxy_mode="direct", responses_websocket=True))
        enable_lite(adapter)
        try:
            yield adapter, http_requests, ws_requests, headers
        finally:
            await adapter.aclose()
    finally:
        server.should_exit = True
        await asyncio.wait_for(task, 5)
        listener.close()
        save_wire(root / "fallback.json", http_requests=http_requests, ws_requests=ws_requests,
            warmups=warmups, headers=headers)


@pytest.mark.asyncio
async def test_exhausted_lite_ws_retries_reach_real_http_without_ws_only_metadata(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    async with disconnecting_endpoint(tmp_path / "wire") as (adapter, http, ws, headers):
        state, _, events = await run_case(tmp_path, adapter, [], stream_max_attempts=2)
        assert state.terminal_status == "completed", state.stopped_reason
        assert len(http) == 1 and len(ws) == 3
        assert adapter._responses_websocket.http_only
        assert all(header["x-openai-internal-codex-responses-lite"] == "true" for header in headers)
        [request] = http
        assert "ws_request_header_x_openai_internal_codex_responses_lite" not in request["client_metadata"]
        assert all(frame["client_metadata"]["ws_request_header_x_openai_internal_codex_responses_lite"] == "true" for frame in ws)
        # The accepted prewarm owns the first incremental prefix; reconnects
        # and HTTP fallback reconstruct the complete input after it fails.
        assert all(frame["input"] == request["input"] for frame in ws[1:])
        assert "instructions" not in request and "tools" not in request
        assert request["reasoning"]["context"] == "all_turns"
        assert not any(event.type == "error" for event in events)
