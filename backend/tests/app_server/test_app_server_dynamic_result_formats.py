"""Frozen native .174 Dynamic replies through the existing direct SDK path.

The five payloads and text outputs were observed from the signed owned native
0.174.0-alpha.17 package. Provenance is retained under
output/takeover-20261209/chain-audit/native-dynamic-result-runtime-01/.
These tests exercise MiniCode; they do not launch or emulate native app-server.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
import json
from types import SimpleNamespace

import httpx
import pytest

from backend.agent.runtime import AgentRuntime
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import _create_app_server_dynamic_tool, build_v2_tool_item
from backend.config import AgentSettings, AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.llm.openai_adapter import OpenAIAdapter
from backend.memory.settings import MemorySettings
from backend.sdk import SDKSession
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tools.base import CodeModeToolResult, CodeModeToolResultFormat
from backend.tools.registry import ToolRegistry


FROZEN_NATIVE_RESULTS = [
    pytest.param(
        {"success": True, "contentItems": [{"type": "inputText", "text": "Owned local dynamic response"}]},
        "Owned local dynamic response", id="legacy-content-items-01",
    ),
    pytest.param(
        {"success": True, "structuredContent": {"text": "Owned schema payload", "count": 2, "nested": {"ok": True}}},
        '{"text":"Owned schema payload","count":2,"nested":{"ok":true}}', id="structured-object-01",
    ),
    pytest.param(
        {"success": True, "structuredContent": [{"value": "Owned schema array"}, 7, None]},
        '[{"value":"Owned schema array"},7,null]', id="structured-array-01",
    ),
    pytest.param({"success": True, "structuredContent": None}, "null", id="structured-null-01"),
    pytest.param({"success": False, "errorMessage": "Owned schema failure detail"},
                 "Owned schema failure detail", id="error-message-01"),
]
SPEC = {"name": "audit_echo", "description": "Owned Dynamic audit fixture",
        "inputSchema": {"type": "object", "properties": {"input": {"type": "string"}}, "required": ["input"]}}
ARGUMENTS = {"input": "owned dynamic fixture"}
INVALID = "dynamic tool response was invalid"


def _frozen_code_mode_value(reply, text):
    """Expected values for these frozen fixtures, from .174 Dynamic/session source."""
    if text == INVALID:
        return text
    if "structuredContent" in reply:
        return {"content": [{"type": "text", "text": text}], "isError": not reply["success"],
            "structuredContent": deepcopy(reply["structuredContent"])}
    if "errorMessage" in reply:
        return {"content": [{"type": "text", "text": text}], "isError": True}
    return text


# Same owned 1x1 PNG / 1ms WAV used in the frozen native source review.
OWNED_IMAGE_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="
OWNED_AUDIO_URL = "data:audio/wav;base64,UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YRAAAAAAAAAAAAAAAAAAAAAAAAAA"
SOURCE_USER_FIELDS = {"runtime_metadata": {"owned": "user JSON"}, "hook_output": [1, None],
    "code_mode_result": {"keep": True}, "mcp_result": "user value"}
SOURCE_USER_TEXT = '{"runtime_metadata":{"owned":"user JSON"},"hook_output":[1,null],"code_mode_result":{"keep":true},"mcp_result":"user value"}'
SOURCE_ORDERED_ITEMS = [
    {"type": "inputText", "text": "owned A"}, {"type": "inputText", "text": " \t"},
    {"type": "inputImage", "imageUrl": OWNED_IMAGE_URL}, {"type": "inputText", "text": "owned B"},
    {"type": "inputAudio", "audioUrl": OWNED_AUDIO_URL},
]
SOURCE_ORDERED_NATIVE = [
    {"type": "input_text", "text": "owned A"}, {"type": "input_text", "text": " \t"},
    {"type": "input_image", "image_url": OWNED_IMAGE_URL, "detail": "high"},
    {"type": "input_text", "text": "owned B"}, {"type": "input_audio", "audio_url": OWNED_AUDIO_URL},
]
SOURCE_ORDERED_VALUE = "owned A\n" + OWNED_IMAGE_URL + "\nowned B\n" + OWNED_AUDIO_URL
SOURCE_EDGE_RESULTS = [
    pytest.param({"success": True, "contentItems": [{"type": "inputText", "text": " \t\n"}]},
        " \t\n", " \t\n", " \t\n", id="single-whitespace"),
    pytest.param({"success": True, "contentItems": []}, "", [], "", id="empty-content-items"),
    pytest.param({"success": True, "contentItems": SOURCE_ORDERED_ITEMS}, "owned A\nowned B",
        SOURCE_ORDERED_NATIVE, SOURCE_ORDERED_VALUE, id="ordered-text-image-audio"),
    pytest.param({"success": True, "structuredContent": SOURCE_USER_FIELDS}, SOURCE_USER_TEXT, SOURCE_USER_TEXT,
        {"content": [{"type": "text", "text": SOURCE_USER_TEXT}], "isError": False,
            "structuredContent": SOURCE_USER_FIELDS}, id="user-internal-field-names"),
]


async def execute_reply(reply):
    requests, notifications = [], []

    class RPC:
        def next_request_id(self):
            return "actual-direct-request"

        async def send_request(self, method, params, **kwargs):
            requests.append({"method": method, "params": deepcopy(params), **kwargs})
            return deepcopy(reply)

    async def notify(method, params):
        notifications.append({"method": method, "params": deepcopy(params)})

    tool = _create_app_server_dynamic_tool(
        SPEC, session=RPC(), thread_id="direct-thread", turn_id="direct-turn",
        active_turn=SimpleNamespace(cancel_event=asyncio.Event()), safe_notify=notify,
    )
    result = await tool.execute(ARGUMENTS, SimpleNamespace(tool_call_id="call-read"))
    return result, requests, notifications


@pytest.mark.asyncio
@pytest.mark.parametrize("reply,text", FROZEN_NATIVE_RESULTS)
async def test_frozen_native_dynamic_result_uses_existing_direct_carriers(reply, text):
    result, requests, notifications = await execute_reply(reply)
    assert result.content == result.native_tool_output == text
    assert result.is_error is (not reply["success"])
    assert result.status == ("success" if reply["success"] else "failed")
    assert result.mcp_result is None
    typed = result.runtime_metadata["code_mode_result"]
    assert isinstance(typed, CodeModeToolResult)
    expected = _frozen_code_mode_value(reply, text)
    assert typed.format is (CodeModeToolResultFormat.MCP_CALL_TOOL_RESULT if isinstance(expected, dict)
        else CodeModeToolResultFormat.JSON)
    assert typed.into_json() == expected
    items = [{"type": "inputText", "text": text}]
    assert result.runtime_metadata["dynamic_content_items"] == items
    assert result.runtime_metadata["dynamic_tool_identity"] == {"namespace": None, "tool": "audit_echo"}
    item = build_v2_tool_item("call-read", "audit_echo", ARGUMENTS,
        status="completed" if reply["success"] else "failed", output=result.content,
        is_error=result.is_error, dynamic_content_items=items,
        dynamic_namespace=None, dynamic_tool_name="audit_echo")
    assert item["contentItems"] == items and item["success"] is reply["success"]
    assert requests == [{"method": "item/tool/call", "params": {
        "threadId": "direct-thread", "turnId": "direct-turn", "callId": "call-read",
        "namespace": None, "tool": "audit_echo", "arguments": ARGUMENTS,
    }, "request_id": "actual-direct-request"}]
    assert notifications == [{"method": "serverRequest/resolved", "params": {
        "threadId": "direct-thread", "requestId": "actual-direct-request",
    }}]


@pytest.mark.asyncio
@pytest.mark.parametrize("reply,text,native,source_value", SOURCE_EDGE_RESULTS)
async def test_source_code_mode_edges_keep_canonical_native_and_private_owned_value(reply, text, native, source_value):
    # context.rs:647-658 keeps a single InputText unchanged; tool_output.rs:280-339
    # filters whitespace only within ContentItems, then joins text/image/audio in order.
    result, requests, notifications = await execute_reply(reply)
    assert result.content == text and result.native_tool_output == native
    assert not result.is_error and result.status == "success" and result.mcp_result is None
    typed = result.runtime_metadata["code_mode_result"]
    assert isinstance(typed, CodeModeToolResult)
    assert typed.format is (CodeModeToolResultFormat.MCP_CALL_TOOL_RESULT if isinstance(source_value, dict)
        else CodeModeToolResultFormat.JSON)
    assert typed.into_json() == source_value
    items = reply.get("contentItems", [{"type": "inputText", "text": text}])
    assert result.runtime_metadata["dynamic_content_items"] == items
    assert result.runtime_metadata["dynamic_tool_identity"] == {"namespace": None, "tool": "audit_echo"}
    item = build_v2_tool_item("call-read", "audit_echo", ARGUMENTS, status="completed",
        output=text, is_error=False, dynamic_content_items=items, dynamic_namespace=None, dynamic_tool_name="audit_echo")
    assert item["contentItems"] == items and item["aggregatedOutput"] == text and item["success"] is True
    assert len(requests) == 1 and requests[0]["method"] == "item/tool/call"
    assert requests[0]["params"] == {"threadId": "direct-thread", "turnId": "direct-turn", "callId": "call-read",
        "namespace": None, "tool": "audit_echo", "arguments": ARGUMENTS}
    assert "supportedResultFormat" not in requests[0]["params"]
    assert notifications == [{"method": "serverRequest/resolved", "params": {
        "threadId": "direct-thread", "requestId": "actual-direct-request"}}]
    if native == SOURCE_ORDERED_NATIVE:
        assert result.images == [{"media_type": "image/png", "data": OWNED_IMAGE_URL.split(",", 1)[1]}]
        assert result.audios == [{"media_type": "audio/wav", "data": OWNED_AUDIO_URL.split(",", 1)[1]}]
    else:
        assert result.images == result.audios == []


@pytest.mark.asyncio
@pytest.mark.parametrize("reply", [
    {"success": True, "contentItems": [], "structuredContent": None},
    {"success": True, "contentItems": [], "errorMessage": None},
    {"success": False, "contentItems": None, "structuredContent": {}},
    {"success": True, "_meta": {}},
    {"success": True, "structuredContent": {}, "errorMessage": "error"},
    {"success": False, "contentItems": [], "errorMessage": "error"},
    {"success": True, "errorMessage": "error"},
    {"success": False, "errorMessage": None},
    {"success": False, "errorMessage": 7},
    {"success": "false", "structuredContent": None},
    {"success": 1, "structuredContent": {}},
    {"structuredContent": {}},
    {"success": None, "contentItems": []},
])
async def test_dynamic_result_presence_bool_and_cardinality_follow_native_decoder(reply):
    result, _, _ = await execute_reply(reply)
    assert result.content == result.native_tool_output == INVALID
    assert result.is_error and result.status == "failed"
    assert result.runtime_metadata["dynamic_content_items"] == [{"type": "inputText", "text": INVALID}]
    assert result.mcp_result is None


@pytest.mark.asyncio
async def test_dynamic_advanced_union_ignores_snake_case_legacy_client_extension():
    # Native Reply's rename_all="camelCase" recognizes contentItems only.
    # The snake-case legacy adapter is not a second slot in the source union.
    result, _, _ = await execute_reply({"success": True, "structuredContent": None, "content_items": []})
    assert result.content == result.native_tool_output == "null"
    assert not result.is_error
    assert result.runtime_metadata["dynamic_content_items"] == [{"type": "inputText", "text": "null"}]


@pytest.mark.asyncio
@pytest.mark.parametrize("value,success,text", [
    ({}, False, "{}"), ([], True, "[]"), ("雪\n\"🌿", True, '"雪\\n\\\"🌿"'),
    (False, True, "false"), (0, True, "0"),
])
async def test_dynamic_structured_json_preserves_empty_scalar_error_and_extensions(value, success, text):
    result, _, _ = await execute_reply({"success": success, "structuredContent": value,
                                      "_meta": {"client": "extension"}, "futureField": True})
    assert result.content == result.native_tool_output == text
    assert result.is_error is (not success)
    assert result.runtime_metadata["dynamic_content_items"] == [{"type": "inputText", "text": text}]


@pytest.mark.asyncio
async def test_dynamic_legacy_alias_and_multimodal_normalization_remain_compatible():
    legacy = [
        {"type": "input_text", "text": "A"},
        {"type": "input_image", "image_url": "data:image/png;base64,AA=="},
        {"type": "input_text", "text": "B"},
        {"type": "input_audio", "audio_url": "data:audio/wav;base64,AA=="},
        {"type": "ignored-current-extension", "value": 1},
    ]
    result, _, _ = await execute_reply({"success": True, "contentItems": None, "content_items": legacy})
    assert result.content == "A\nB"
    assert result.runtime_metadata["dynamic_content_items"] == [
        {"type": "inputText", "text": "A"},
        {"type": "inputImage", "imageUrl": "data:image/png;base64,AA=="},
        {"type": "inputText", "text": "B"},
        {"type": "inputAudio", "audioUrl": "data:audio/wav;base64,AA=="},
    ]
    assert result.native_tool_output == [
        {"type": "input_text", "text": "A"},
        {"type": "input_image", "image_url": "data:image/png;base64,AA==", "detail": "high"},
        {"type": "input_text", "text": "B"},
        {"type": "input_audio", "audio_url": "data:audio/wav;base64,AA=="},
    ]


def _frozen_provider_frames(request_number):
    # Same call/arguments and final text as the owned native result fixtures.
    response_id = f"owned-native-dynamic-response-{request_number + 1}"
    if request_number == 1:
        item = {"type": "function_call", "id": "function-read", "call_id": "call-read",
                "name": "audit_echo", "arguments": json.dumps(ARGUMENTS), "status": "completed"}
        frames = [
            {"type": "response.output_item.added", "output_index": 0,
             "item": {**item, "arguments": "", "status": "in_progress"}},
            {"type": "response.function_call_arguments.delta", "item_id": item["id"],
             "output_index": 0, "delta": item["arguments"]},
            {"type": "response.function_call_arguments.done", "item_id": item["id"],
             "output_index": 0, "arguments": item["arguments"]},
            {"type": "response.output_item.done", "output_index": 0, "item": item},
        ]
    else:
        text = "Actual dynamic response accepted"
        item = {"type": "message", "id": "reply-3", "role": "assistant", "status": "completed",
                "phase": "final_answer", "content": [{"type": "output_text", "text": text, "annotations": []}]}
        frames = [
            {"type": "response.output_item.added", "output_index": 0,
             "item": {**item, "content": [], "status": "in_progress"}},
            {"type": "response.output_text.delta", "item_id": item["id"], "output_index": 0,
             "content_index": 0, "delta": text},
            {"type": "response.output_text.done", "item_id": item["id"], "output_index": 0,
             "content_index": 0, "text": text},
            {"type": "response.output_item.done", "output_index": 0, "item": item},
        ]
    frames.insert(0, {"type": "response.created", "response": {
        "id": response_id, "model": "gpt-5.5", "status": "in_progress", "output": [],
    }})
    frames.append({"type": "response.completed", "response": {
        "id": response_id, "model": "gpt-5.5", "status": "completed", "output": [item],
        "usage": {"input_tokens": request_number * 10, "output_tokens": 2,
                  "total_tokens": request_number * 10 + 2, "input_tokens_details": {"cached_tokens": 0}},
    }})
    return [{**frame, "sequence_number": index} for index, frame in enumerate(frames)]


async def _run_dynamic_turn(tmp_path, monkeypatch, reply, text, *, first_frames=None, user_retry=False):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repository = ConversationRepository(base_dir=tmp_path / "repository")
    runtime = AgentRuntime(metrics_file=tmp_path / "runtime/metrics.jsonl", enable_lease_heartbeat=False)
    monkeypatch.setattr("backend.agent.runtime.default_runtime", lambda: runtime)
    monkeypatch.setattr("backend.services.tool_registry_factory.build_tool_registry", lambda *_a, **_kw: ToolRegistry())
    notifications, dynamic_requests, sdk_events, http_requests, frames_seen = [], [], [], [], []
    receipt = {"completed": False, "reply": deepcopy(reply), "expectedText": text,
               "nativeRerun": False, "remoteRequests": False}

    class RPC:
        async def notify(self, method, params):
            notifications.append({"method": method, "params": deepcopy(params)})

        async def send_request(self, method, params, **kwargs):
            dynamic_requests.append({"method": method, "params": deepcopy(params), **kwargs})
            assert method == "item/tool/call" and params["tool"] == "audit_echo"
            assert params["arguments"] == ARGUMENTS
            return deepcopy(reply)

    query = SDKSession.query

    async def observed_query(owner, message, **kwargs):
        async for event in query(owner, message, **kwargs):
            sdk_events.append({"type": event.type, "data": deepcopy(event.data)})
            yield event

    monkeypatch.setattr(SDKSession, "query", observed_query)

    async def respond(request, _reader, writer):
        http_requests.append({"method": request.method, "path": request.path, "body": deepcopy(request.body)})
        assert request.method == "POST" and request.path == "/v1/responses"
        assert len(http_requests) <= 2
        frames = _frozen_provider_frames(len(http_requests))
        if len(http_requests) == 1 and first_frames is not None:
            frames = first_frames
        frames_seen.append(deepcopy(frames))
        await send_sse(writer, frames)

    async def history(service, thread_id):
        return {
            "read": await service.handle_thread_read({"threadId": thread_id, "includeTurns": True}, RPC()),
            "resume": await service.handle_thread_resume({"threadId": thread_id}, RPC()),
            "turns": await service.handle_thread_turns_list({"threadId": thread_id, "itemsView": "full"}, RPC()),
            "items": await service.handle_thread_items_list({"threadId": thread_id}, RPC()),
        }

    service, adapter, task = None, None, None
    try:
        async with http_endpoint(respond) as endpoint:
            settings = LLMSettings(provider="custom", model="gpt-5.5", api_key="owned-local-fixture",
                base_url=endpoint.url + "/v1", wire_api="responses", proxy_mode="direct", responses_websocket=False)
            config = AppConfig(llm=settings, agent=AgentSettings(code_mode_only=False, max_iterations=3),
                memories=MemorySettings(generate_memories=False, use_memories=False))
            monkeypatch.setattr("backend.config.load_config", lambda **_: config)
            async with httpx.AsyncClient(trust_env=False) as client:
                adapter = OpenAIAdapter(settings, http_client=client)
                service = AppServerService(repository=repository, default_workspace=workspace,
                    llm_factory=lambda *_a, **_kw: adapter)
                thread_id = (await service.handle_thread_start({"cwd": str(workspace), "approvalPolicy": "never",
                    "sandbox": "danger-full-access", "dynamicTools": [deepcopy(SPEC)]}, RPC()))["thread"]["id"]
                turn_id = (await service.handle_turn_start({"threadId": thread_id, "input": [
                    {"type": "text", "text": "Call registered audit_echo"},
                ]}, RPC()))["turn"]["id"]
                task = service._active_turns[(thread_id, turn_id)].task
                await asyncio.wait_for(task, 15)
                if user_retry:
                    assert len(http_requests) == 1
                    turn_id = (await service.handle_turn_start({"threadId": thread_id, "input": [
                        {"type": "text", "text": "Please retry the request."},
                    ]}, RPC()))["turn"]["id"]
                    task = service._active_turns[(thread_id, turn_id)].task
                    await asyncio.wait_for(task, 15)
                receipt["finalRaw"] = deepcopy(repository.get_conversation(thread_id).transcript)
                receipt["warmHistory"] = await history(service, thread_id)
                await service.shutdown()
                service = AppServerService(repository=ConversationRepository(base_dir=tmp_path / "repository"),
                    default_workspace=workspace, llm_factory=lambda *_a, **_kw: adapter)
                receipt["coldHistory"] = await history(service, thread_id)
                await service.shutdown()
                service = None
                await adapter.aclose()
                adapter = None
            receipt["completed"] = True
        receipt["endpointClosed"] = all(request.closed for request in endpoint.requests)
        receipt["fixtureErrors"] = [str(error) for error in endpoint.errors]
    finally:
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        if service is not None:
            await service.shutdown()
        if adapter is not None:
            await adapter.aclose()
        runtime.close(release_lease=True)
        receipt.update({"sdkEvents": sdk_events, "rpcNotifications": notifications,
            "dynamicRequests": dynamic_requests, "httpRequests": http_requests, "providerFrames": frames_seen})
        (tmp_path / "dynamic-result-receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2, default=str) + "\n")
    assert receipt["endpointClosed"] and receipt["fixtureErrors"] == []
    return receipt


@pytest.mark.asyncio
@pytest.mark.parametrize("reply,text", FROZEN_NATIVE_RESULTS)
async def test_frozen_dynamic_replies_reach_live_sdk_cold_history_and_actual_http_payload(
    tmp_path, monkeypatch, reply, text,
):
    receipt = await _run_dynamic_turn(tmp_path, monkeypatch, reply, text)
    sdk_events, notifications = receipt["sdkEvents"], receipt["rpcNotifications"]
    dynamic_requests, http_requests = receipt["dynamicRequests"], receipt["httpRequests"]
    results = [event["data"] for event in sdk_events if event["type"] == "tool_result"]
    assert len(results) == 1
    assert results[0]["dynamic_content_items"] == [{"type": "inputText", "text": text}]
    assert results[0]["is_error"] is (not reply["success"])
    completed = [event["params"]["item"] for event in notifications if event["method"] == "item/completed"
                 and event["params"]["item"]["type"] == "dynamicToolCall"]
    assert len(completed) == 1
    expected = completed[0]
    assert expected["contentItems"] == [{"type": "inputText", "text": text}]
    assert expected["success"] is reply["success"]
    assert expected["status"] == ("completed" if reply["success"] else "failed")
    assert len(dynamic_requests) == 1
    assert "supportedResultFormat" not in dynamic_requests[0]["params"]
    assert len(http_requests) == 2
    outputs = [item for item in http_requests[1]["body"]["input"]
               if item.get("type") == "function_call_output" and item.get("call_id") == "call-read"]
    assert len(outputs) == 1 and outputs[0]["output"] == text
    _assert_dynamic_history(receipt, [expected])


def _assert_dynamic_history(receipt, expected):
    for temperature in ("warmHistory", "coldHistory"):
        payload = receipt[temperature]
        consumers = {
            "read": [item for turn in payload["read"]["thread"]["turns"] for item in turn["items"]],
            "resume": [item for turn in payload["resume"]["thread"]["turns"] for item in turn["items"]],
            "turns": [item for turn in payload["turns"]["data"] for item in turn["items"]],
            "items": [entry["item"] for entry in payload["items"]["data"]],
        }
        for name, items in consumers.items():
            dynamic = [item for item in items if item["type"] == "dynamicToolCall"]
            assert dynamic == expected, (temperature, name, dynamic, expected)


@pytest.mark.asyncio
@pytest.mark.parametrize("last_frame,status,error_kind", [
    ("response.output_item.added", "failed", "incomplete_tool_stream"),
    ("response.function_call_arguments.done", "failed", "provider_retry_before_tool_execution"),
    ("response.output_item.added", "incomplete", "incomplete_tool_stream"),
])
async def test_cancelled_dynamic_preview_has_no_public_item_or_replay(
    tmp_path, monkeypatch, last_frame, status, error_kind,
):
    # Stop before OutputItemDone. A failed stream retries automatically,
    # whereas max_output_tokens waits for the user to start another turn.
    frames = []
    for frame in _frozen_provider_frames(1):
        frames.append(frame)
        if frame["type"] == last_frame:
            break
    assert frames[-1]["type"] == last_frame
    response = {**frames[0]["response"], "status": status}
    if status == "failed":
        response["error"] = {"code": "invalid_request_error", "message": "Owned early failure"}
    else:
        response["incomplete_details"] = {"reason": "max_output_tokens"}
    frames.append({"type": f"response.{status}", "response": response, "sequence_number": len(frames)})
    receipt = await _run_dynamic_turn(tmp_path, monkeypatch, None, None, first_frames=frames,
                                      user_retry=status == "incomplete")

    # The SDK still needs a cancellation to close the streaming preview in Chat.
    assert [(e["type"], e["data"]["status"], e["data"].get("error_kind")) for e in receipt["sdkEvents"]
            if e["type"] in ("tool_call", "tool_result") and e["data"]["id"] == "call-read"] == [
        ("tool_call", "pending", None), ("tool_result", "cancelled", error_kind),
    ]
    assert receipt["dynamicRequests"] == []
    notifications = receipt["rpcNotifications"]
    turns = [e["params"]["turn"] for e in notifications if e["method"] == "turn/completed"]
    if status == "incomplete":
        assert [t["status"] for t in turns] == ["failed", "completed"]
        assert turns[0]["error"]["message"] == "Incomplete response returned, reason: max_output_tokens"
        assert [e["params"]["willRetry"] for e in notifications if e["method"] == "error"] == [False]
        assert "Please retry the request." in json.dumps(receipt["httpRequests"][1]["body"]["input"])
    else:
        assert [t["status"] for t in turns] == ["completed"]
    assert not [e for e in notifications if e["params"].get("item", {}).get("type") == "dynamicToolCall"]
    assert not any(message.get("tool_calls") for message in receipt["finalRaw"])
    assert len(receipt["httpRequests"]) == 2
    assert not [item for item in receipt["httpRequests"][1]["body"]["input"] if item.get("call_id") == "call-read"]
    _assert_dynamic_history(receipt, [])
