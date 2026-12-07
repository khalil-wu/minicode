from __future__ import annotations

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
from backend.tests.test_source_web_search_chain import config_and_model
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
    assert str(http_status) in result.content and "/v1/alpha/search" in result.content
    assert code not in result.content and "req-search-visible" not in result.content
    assert result.native_tool_output == result.content
    assert result.runtime_metadata == {"native_web_search": source_web_search_details(commands)}
    assert result.provider_error_type is None and result.error_kind is None


@pytest.mark.asyncio
async def test_native_server_error_has_no_auxiliary_retry_owner():
    requests = []
    turn_side_calls = []
    config, definition = config_and_model(lite=True)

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
    assert result.is_error and "503 Service Unavailable" in result.content
    assert len(requests) == 1 and turn_side_calls == []
    assert "tools" not in json.loads(requests[0].content)


@pytest.mark.asyncio
async def test_native_error_reaches_query_state_public_event_and_cold_journal(tmp_path):
    from backend.agent.execution_journal import ExecutionJournal
    from backend.api.models import ToolCallRecord as ApiToolCallRecord
    from backend.tests.test_code_execution import ScriptModel, run_model

    requests = []
    secret = "sk-query-error-fixture-secret"
    config, definition = config_and_model(lite=True)
    config = replace(config, llm=replace(config.llm,
        query_params=(("diagnostic", "x" * 1500 + "-final-evidence-tail"),)))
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
    assert "final-evidence-tail" not in source_output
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
