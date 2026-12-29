from __future__ import annotations

import asyncio
import json

import httpx
import pytest

from backend.agent.first_byte_waiter import wait_for_provider_event
from backend.agent.turn_context_runtime import _coerce_extension_context_messages
from backend.config_helpers import LLMSettings
from backend.extensions.loader import ExtensionLoader
from backend.extensions.trust import ExtensionTrustPolicy
from backend.llm.anthropic_adapter import AnthropicAdapter
from backend.llm.base import LLMMessage, StreamEventType
from backend.llm.errors import retry_after_seconds
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.openai_errors import _is_stream_options_unsupported_error


def _terminal_response(event_type="response.completed"):
    response = {"id": "resp-audit", "status": "completed", "end_turn": True, "usage": {"input_tokens": 1, "output_tokens": 1}, "output": [
        {"type": "message", "id": "msg-audit", "role": "assistant", "status": "completed", "phase": "final_answer",
         "content": [{"type": "output_text", "text": "answer", "annotations": []}]},
    ]}
    if event_type == "response.incomplete":
        response.update(status="incomplete", incomplete_details={"reason": "interrupted"})
    return {"type": event_type, "response": response}


def _sse_response(frames):
    return httpx.Response(200, headers={"content-type": "text/event-stream"}, content="".join("data: " + json.dumps(frame) + "\n\n" for frame in frames) + "data: [DONE]\n\n")


@pytest.mark.asyncio
async def test_interrupted_responses_keeps_native_output_and_continuation_boundary():
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: _sse_response([_terminal_response("response.incomplete")]))) as client:
        adapter = OpenAIAdapter(LLMSettings(api_key="fixture", model="fixture", base_url="https://fixture.invalid/v1", wire_api="responses", proxy_mode="direct"), http_client=client)
        try:
            events = [event async for event in adapter.stream_chat([LLMMessage("user", "Continue")])]
        finally:
            await adapter.aclose()
    assert not any(event.type is StreamEventType.ERROR for event in events)
    done = events[-1]
    assert done.type is StreamEventType.DONE and done.end_turn is False
    assert done.raw["event_type"] == "response.incomplete"
    assert done.provider_items[0]["type"] == "message"
    assert "answer" in json.dumps(done.provider_items)


@pytest.mark.asyncio
async def test_registered_developer_update_reaches_all_provider_wires_and_chat_cache(tmp_path):
    marker = "REGISTERED_DEVELOPER_UNITS"

    def factory(api):
        def context(event, _context):
            event["messages"].append({"role": "developer", "content": marker})
            return {"messages": event["messages"]}
        api.on("context", context)

    loader = ExtensionLoader(cwd=tmp_path, trust_policy=ExtensionTrustPolicy(cwd=tmp_path, project_root=tmp_path), use_cache=False)
    loaded = await loader.load_factory(factory, extension_path="<audit-known-inline-factory>")
    assert not loaded.errors
    messages = _coerce_extension_context_messages(await loaded.runner.emit_context([
        LLMMessage("system", "Stable instructions " * 1000), LLMMessage("user", "Work", is_user_input=True),
    ]))
    try:
        for api in ("responses", "chat"):
            captured = []

            def reply(request):
                captured.append(json.loads(request.content))
                return _sse_response([_terminal_response()]) if api == "responses" else _sse_response([{"choices": [{"delta": {"content": "answer"}, "finish_reason": "stop"}]}])

            async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
                adapter = OpenAIAdapter(LLMSettings(provider="openai", api_key="fixture", model="gpt-5.6", base_url="https://api.openai.com/v1", wire_api=api, proxy_mode="direct"), http_client=client)
                try:
                    events = [event async for event in adapter.stream_chat(messages, metadata={"session_id": "audit-context"})]
                finally:
                    await adapter.aclose()
            assert events[-1].type is StreamEventType.DONE
            wire = captured[0]["input" if api == "responses" else "messages"]
            assert wire[-1]["role"] == "developer" and marker in json.dumps(wire[-1])
        system, anthropic_messages = AnthropicAdapter._convert_messages(messages)
        # Mid-history developer updates stay in trailing messages to preserve
        # Anthropic prompt-cache prefix invariance while still reaching the wire.
        assert marker not in system
        assert any(marker in json.dumps(item) for item in anthropic_messages)
    finally:
        await loaded.runner.shutdown("audit-complete")
        loader.clear_cache()


@pytest.mark.asyncio
async def test_chat_auxiliary_error_retains_authoritative_retry_after():
    reply = httpx.Response(429, headers={"Retry-After": "37"}, json={"error": {"message": "Rate limit", "type": "rate_limit_error"}})
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: reply)) as client:
        adapter = OpenAIAdapter(LLMSettings(api_key="fixture", model="fixture", base_url="https://fixture.invalid/v1", wire_api="chat", proxy_mode="direct"), http_client=client)
        try:
            with pytest.raises(RuntimeError) as error:
                await adapter._simple_chat_completions([LLMMessage("user", "Query")])
        finally:
            await adapter.aclose()
    assert retry_after_seconds(error.value, default=None) == 37
    assert error.value.status_code == 429


@pytest.mark.asyncio
async def test_anthropic_ping_advances_actual_provider_event_waiter():
    class PingStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'data: {"type":"message_start","message":{"id":"msg-audit","role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\n'
            for _ in range(4):
                await asyncio.sleep(0.02)
                yield b'data: {"type":"ping"}\n\n'
            yield b'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\ndata: {"type":"message_stop"}\n\n'

    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=PingStream()))) as client:
        adapter = AnthropicAdapter(api_key="fixture", model="fixture", base_url="https://fixture.invalid", proxy_mode="direct")
        adapter._http_client = client
        stream = adapter.stream_chat([LLMMessage("user", "Work")])
        owners = set()
        try:
            first = await wait_for_provider_event(stream, timeout_seconds=0.15, cancel_event=None, owner=owners)
            assert first.type is StreamEventType.USAGE
            pings = [await wait_for_provider_event(stream, timeout_seconds=0.06, cancel_event=None, owner=owners) for _ in range(4)]
            assert all(event.type is StreamEventType.TRANSPORT_ACTIVITY for event in pings)
            remaining = [event async for event in stream]
            assert remaining[-1].type is StreamEventType.DONE and not owners
        finally:
            await stream.aclose()
            await adapter.aclose()


def test_openai_compatibility_detects_unsupported_stream_usage_option() -> None:
    error = RuntimeError("400 unknown parameter: stream_options.include_usage")
    error.status_code = 400  # type: ignore[attr-defined]

    assert _is_stream_options_unsupported_error(error) is True
