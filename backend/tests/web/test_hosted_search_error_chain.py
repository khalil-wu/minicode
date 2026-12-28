from __future__ import annotations

import asyncio
import json
from dataclasses import replace

import httpx
import pytest

from backend.config import LLMSettings
from backend.llm.base import LLMMessage, ToolCallEvent
from backend.llm.errors import classify_llm_error, llm_error_status_code
from backend.llm.openai_adapter import OpenAIAdapter, ResponsesStreamError
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.run_context import RunContext
from backend.tests.web.test_source_web_search_chain import config_and_model
from backend.tools.native_web_search import NativeWebSearchTool, source_web_search_details


def streamed_response(request, event):
    return httpx.Response(200, request=request, headers={"content-type": "text/event-stream"},
        content=("data: " + json.dumps(event) + "\n\ndata: [DONE]\n\n").encode())


def settings():
    return LLMSettings(api_key="fixture", provider="custom", model="gpt-6.1-sol", wire_api="responses",
        base_url="https://search.invalid/v1", supports_hosted_web_search=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("shape,code,status,kind", [
    ("error", "server_error", 503, "network"),
    ("top-level", "invalid_api_key", 401, "auth"),
    ("response.error", "insufficient_quota", 429, "billing"),
    ("response.failed", "model_not_found", 503, "model"),
])
async def test_side_responses_keeps_structured_fields_and_full_redacted_message(shape, code, status, kind, caplog):
    secret = "sk-fixture-only-secret"
    message = "Diagnostic context " * 40 + f"Bearer {secret}; Request ID req-complete-tail"
    error = {"message": message, "code": code, "type": "provider_failure", "status_code": status,
        "request_id": "req-complete-tail", "param": "tools"}
    if shape == "response.failed":
        event = {"type": shape, "response": {"status": "failed", "error": error}}
    elif shape == "top-level":
        event = {**error, "type": "error"}
    else:
        event = {"type": shape, "error": error}

    async def respond(request):
        return streamed_response(request, event)

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(settings(), http_client=client)
        try:
            with pytest.raises(ResponsesStreamError) as caught:
                await adapter.simple_chat([LLMMessage(role="user", content="Inspect the search error")])
        finally:
            await adapter.aclose()
    failure = caught.value
    assert failure.body["code"] == code
    assert failure.body["type"] == ("error" if shape == "top-level" else "provider_failure")
    assert failure.body["param"] == "tools"
    assert failure.request_id == "req-complete-tail"
    assert llm_error_status_code(failure) == status
    assert classify_llm_error(failure).provider_error_type == kind
    assert "Request ID req-complete-tail" in str(failure)
    assert len(str(failure)) > 700
    assert secret not in str(failure) + json.dumps(failure.body) + json.dumps(failure.raw) + caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize("http_status,code", [(429, "insufficient_quota"), (503, "model_not_found")])
async def test_native_search_keeps_source_error_text_without_auxiliary_fallback(http_status, code):
    requests = []
    config, definition = config_and_model(lite=True)
    config = replace(config, llm=replace(config.llm, request_max_retries=0))
    provider_error = {"code": code, "type": "provider_failure",
        "message": "Controlled rejection; diagnosis remains available.", "request_id": "req-search-visible"}

    def respond(request):
        requests.append(request)
        return httpx.Response(http_status, request=request, json={"error": provider_error})

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(config.llm, http_client=client)
        snapshot = ModelExecutionSnapshot(config=config, llm=adapter, provider=definition.provider,
            model=definition.id, model_info=definition)
        commands = {"search_query": [{"q": "Current news"}]}
        try:
            result = await NativeWebSearchTool().execute(commands, ToolExecutionContext(
                PermissionContext(mode="bypass"), model_execution=snapshot,
                run_context=RunContext(model_execution=snapshot)))
        finally:
            await adapter.aclose()
    assert len(requests) == 1 and requests[0].url.path == "/v1/alpha/search"
    assert json.loads(requests[0].content)["commands"] == commands
    assert result.is_error
    assert result.content.startswith(f"http {http_status} ") and "Some(" in result.content
    assert code in result.content and "req-search-visible" in result.content
    assert "/v1/alpha/search" not in result.content and "mozilla.org" not in result.content
    assert result.native_tool_output == result.content
    assert result.runtime_metadata == {"native_web_search": source_web_search_details(commands)}
    assert result.provider_error_type is None and result.error_kind is None


@pytest.mark.asyncio
async def test_native_server_error_has_no_auxiliary_retry_owner():
    requests = []
    turn_side_calls = []
    config, definition = config_and_model(lite=True)
    config = replace(config, llm=replace(config.llm, request_max_retries=0))

    def respond(request):
        requests.append(request)
        return httpx.Response(503, request=request, json={"error": {
            "code": "server_error", "message": "The provider could not complete this request.",
            "request_id": "req-first-attempt"}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(config.llm, http_client=client)
        snapshot = ModelExecutionSnapshot(config=config, llm=adapter, provider=definition.provider,
            model=definition.id, model_info=definition)
        try:
            result = await NativeWebSearchTool().execute({"search_query": [{"q": "Current news"}]},
                ToolExecutionContext(PermissionContext(mode="bypass"), model_execution=snapshot,
                    metadata={"_side_calls": turn_side_calls}, run_context=RunContext(model_execution=snapshot)))
        finally:
            await adapter.aclose()
    assert result.is_error and "req-first-attempt" in result.content
    assert result.content.startswith("http 503 Service Unavailable: Some(")
    assert len(requests) == 1 and turn_side_calls == []
    assert "tools" not in json.loads(requests[0].content)


@pytest.mark.asyncio
async def test_native_error_reaches_query_state_public_event_and_cold_journal(tmp_path):
    from backend.agent.execution_journal import ExecutionJournal
    from backend.api.models import ToolCallRecord as ApiToolCallRecord
    from backend.tests.code_execution.test_code_execution import ScriptModel, run_model

    requests = []
    secret = "sk-query-error-fixture-secret"
    config, definition = config_and_model(lite=True)
    config = replace(config, llm=replace(config.llm, request_max_retries=0))
    commands = {"search_query": [{"q": "current news"}]}

    def respond(request):
        requests.append(request)
        return httpx.Response(503, request=request, json={"error": {
            "code": "server_error", "type": "server_error",
            "message": "诊断上下文 " * 100 + f"Bearer {secret}; final evidence tail",
            "request_id": "req-native-attempt"}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(config.llm, http_client=client)
        model = ScriptModel("", first_call=ToolCallEvent("source-error", "web__run", commands))
        model._settings = config.llm
        model.standalone_web_search = adapter.standalone_web_search
        try:
            state, _builder, journal, events, _runtime = await run_model(tmp_path, model,
                model_info=definition, canonical_registry=True)
        finally:
            await adapter.aclose()

    assert len(requests) == 1 and requests[0].url.path == "/v1/alpha/search"
    record = next(item for item in state.tool_calls if item.tool_name == "web__run")
    assert record.status == "failed"
    source_output = record.tool_output
    assert len(source_output.encode()) <= 1024 and source_output.endswith("… [truncated]")
    assert "final evidence tail" not in source_output
    assert source_output.startswith("http 503 Service Unavailable: Some(")
    assert record.result_payload["native_web_search"] == source_web_search_details(commands)

    public = ApiToolCallRecord.from_internal(record).model_dump()
    event = next(item for item in events if item.type == "tool_result" and item.data.get("id") == record.tool_call_id)
    cold = ExecutionJournal(journal.agent_id, base_dir=journal.base_dir)
    persisted = next(item.payload for item in cold.read_events()
        if item.event_type == "tool_result" and item.payload.get("tool_call_id") == record.tool_call_id)
    assert event.data["summary"] == persisted["content"] == source_output
    assert event.data["native_web_search"] == persisted["native_web_search"] == source_web_search_details(commands)
    assert public["tool_output"] == source_output
    serialized = json.dumps([public, event.data, persisted], ensure_ascii=False)
    assert secret not in serialized
    assert "runtime_metadata" not in serialized


@pytest.mark.asyncio
@pytest.mark.parametrize("configured,expected", [(None, 5), (0, 1), (2, 3), (101, 101)])
async def test_native_search_transport_retries_use_source_default_cap_and_backoff(monkeypatch, configured, expected):
    config, _ = config_and_model(lite=True)
    config = replace(config, llm=replace(config.llm, request_max_retries=configured))
    requests, delays = [], []

    def respond(request):
        requests.append(request)
        # Source transport retries by HTTP status, independently of error-body classification.
        return httpx.Response(503, request=request, json={"error": {"code": "insufficient_quota"}})

    async def wait(delay):
        delays.append(delay)

    monkeypatch.setattr("backend.llm.openai_adapter.asyncio.sleep", wait)
    monkeypatch.setattr("random.uniform", lambda minimum, maximum: 1.0)
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(config.llm, http_client=client)
        try:
            with pytest.raises(httpx.HTTPStatusError, match="http 503 Service Unavailable"):
                await adapter.standalone_web_search({"model": "source", "commands": {}})
        finally:
            await adapter.aclose()
    assert len(requests) == expected
    assert delays == [min(2 ** 64 - 1, 200 * 2 ** attempt) / 1000 for attempt in range(expected - 1)]
    assert len({request.content for request in requests}) == 1
    assert all(request.url.path == "/v1/alpha/search" for request in requests)


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [400, 401, 403, 404, 429])
async def test_native_search_never_retries_source_non_server_http_errors(monkeypatch, status):
    config, _ = config_and_model(lite=True)
    config = replace(config, llm=replace(config.llm, request_max_retries=2))
    requests = []

    def respond(request):
        requests.append(request)
        return httpx.Response(status, request=request, text="controlled diagnostic", headers={"Retry-After": "0"})

    async def unexpected_wait(delay):
        pytest.fail(f"Source non-retryable HTTP status slept for {delay}")

    monkeypatch.setattr("backend.llm.openai_adapter.asyncio.sleep", unexpected_wait)
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(config.llm, http_client=client)
        try:
            with pytest.raises(httpx.HTTPStatusError) as caught:
                await adapter.standalone_web_search({"commands": {}})
        finally:
            await adapter.aclose()
    assert len(requests) == 1
    assert str(caught.value).endswith(': Some("controlled diagnostic")')


@pytest.mark.asyncio
@pytest.mark.parametrize("header,expected", [
    ("2", 2), (" 2 ", 2), ("0", 0), ("Thu, 01 Jan 1970 00:00:00 GMT", 0),
    ("Sun, 06 Nov 1994 08:49:37 GMT", 0), ("Sunday, 06-Nov-94 08:49:37 GMT", 0),
    ("Sun Nov  6 08:49:37 1994", 0), ("1.75", 0.2), ("-1", 0.2), ("+2", 0.2),
    ("1e3", 0.2), ("", 0.2), ("18446744073709551615", 0.2),
    ("18446744073709551616", 0.2), ("Sun, 07 Nov 1994 08:49:37 GMT", 0.2),
    ("Sun Nov 10 08:00:00 1000", 0.2), ("Thu, 01 Jan 1970 00:00:00 UTC", 0.2),
])
async def test_native_search_transport_retry_uses_only_source_header_deadlines(monkeypatch, header, expected):
    config, _ = config_and_model(lite=True)
    config = replace(config, llm=replace(config.llm, request_max_retries=1))
    requests, delays = [], []

    def respond(request):
        requests.append(request)
        return (httpx.Response(503, request=request, headers={"Retry-After": header},
            text="Please try again in 99 seconds") if len(requests) == 1 else
            httpx.Response(200, request=request, json={"output": "Completed"}))

    async def wait(delay):
        delays.append(delay)

    monkeypatch.setattr("backend.llm.openai_adapter.asyncio.sleep", wait)
    monkeypatch.setattr("random.uniform", lambda minimum, maximum: 1.0)
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(config.llm, http_client=client)
        try:
            response = await adapter.standalone_web_search({"commands": {}})
        finally:
            await adapter.aclose()
    assert response == {"output": "Completed"} and len(requests) == 2
    assert delays == [pytest.approx(expected, abs=0.05)]


@pytest.mark.asyncio
async def test_native_search_header_deadline_includes_actual_body_read_time(monkeypatch):
    config, _ = config_and_model(lite=True)
    config = replace(config, llm=replace(config.llm, request_max_retries=1))
    requests, delays = [], []

    class DelayedBody(httpx.AsyncByteStream):
        async def __aiter__(self):
            loop = asyncio.get_running_loop()
            ready = loop.create_future()
            loop.call_later(0.05, ready.set_result, None)
            await ready
            yield b"controlled body read delay"

    def respond(request):
        requests.append(request)
        return (httpx.Response(503, request=request, headers={"Retry-After": "1"}, stream=DelayedBody())
            if len(requests) == 1 else httpx.Response(200, request=request, json={"output": "Completed"}))

    async def wait(delay):
        delays.append(delay)

    monkeypatch.setattr("backend.llm.openai_adapter.asyncio.sleep", wait)
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(config.llm, http_client=client)
        try:
            result = await adapter.standalone_web_search({"commands": {}})
        finally:
            await adapter.aclose()
    assert result == {"output": "Completed"} and len(requests) == 2
    assert len(delays) == 1 and 0.0 < delays[0] < 0.96


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["timeout", "connect", "read"])
async def test_native_search_transport_failures_retry_then_keep_source_error_text(monkeypatch, kind):
    config, _ = config_and_model(lite=True)
    config = replace(config, llm=replace(config.llm, request_max_retries=1))
    requests, delays = [], []
    failure_type = {"timeout": httpx.ReadTimeout, "connect": httpx.ConnectError, "read": httpx.ReadError}[kind]

    def respond(request):
        requests.append(request)
        raise failure_type("controlled transport failure", request=request)

    async def wait(delay):
        delays.append(delay)

    monkeypatch.setattr("backend.llm.openai_adapter.asyncio.sleep", wait)
    monkeypatch.setattr("random.uniform", lambda minimum, maximum: 1.0)
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(config.llm, http_client=client)
        try:
            with pytest.raises((TimeoutError, RuntimeError)) as caught:
                await adapter.standalone_web_search({"commands": {}})
        finally:
            await adapter.aclose()
    assert len(requests) == 2 and delays == [0.2]
    assert str(caught.value) == {"timeout": "timeout", "connect": "connection failed: controlled transport failure",
        "read": "network error: controlled transport failure"}[kind]


@pytest.mark.asyncio
@pytest.mark.parametrize("body,expected", [(b"invalid \xff", "None"), (b'line\n\t\x00\x08\x1b"\\', 'Some("line\\n\\t\\0\\u{8}\\u{1b}\\"\\\\")')])
async def test_native_http_error_uses_source_utf8_option_and_debug_escaping(body, expected):
    config, _ = config_and_model(lite=True)
    config = replace(config, llm=replace(config.llm, request_max_retries=0))
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda request:
            httpx.Response(503, request=request, content=body))) as client:
        adapter = OpenAIAdapter(config.llm, http_client=client)
        try:
            with pytest.raises(httpx.HTTPStatusError) as caught:
                await adapter.standalone_web_search({"commands": {}})
        finally:
            await adapter.aclose()
    assert str(caught.value) == "http 503 Service Unavailable: " + expected


@pytest.mark.asyncio
async def test_native_invalid_success_json_is_a_source_decode_error_without_transport_retry():
    config, _ = config_and_model(lite=True)
    config = replace(config, llm=replace(config.llm, request_max_retries=2))
    requests = []

    def respond(request):
        requests.append(request)
        return httpx.Response(200, request=request, content=b"invalid json")

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(config.llm, http_client=client)
        try:
            with pytest.raises(ValueError, match="stream error: failed to decode search response"):
                await adapter.standalone_web_search({"commands": {}})
        finally:
            await adapter.aclose()
    assert len(requests) == 1
