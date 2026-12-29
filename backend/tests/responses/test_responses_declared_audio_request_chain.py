"""Owned actual Responses requests for declared audio admission and disk replay.

Source: OpenAI Codex 097a2c3a077df104c771fd85e4707ed8030b0579,
context_manager/normalize.rs:394-433, history.rs:873-887,1320-1334,
context-fragments/annotated_content.rs and context/unsupported_media.rs.
The five-part reply and model identities are copied from frozen actual original
native receipts recorded in output/takeover-20261209/chain-audit/
audio-public-original-native-review-01/. The other side model is identity-only;
this local adapter has no declaration owner for it. No Audio model is invented.
Existing SDK scene, serializers, HTTP fixture and persistence are reused.
"""
from __future__ import annotations

from copy import deepcopy
import hashlib
import json

import httpx
import pytest

from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.config import AgentSettings, AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.llm.base import LLMMessage, LLMTurnContext, SideQueryOptions, StreamEventType, ToolCallEvent
from backend.llm.openai_adapter import OpenAIAdapter
from backend.memory.settings import MemorySettings
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_dynamic_result_formats import (
    ARGUMENTS, OWNED_AUDIO_URL, OWNED_IMAGE_URL, _frozen_provider_frames,
)
from backend.tests.tools.test_dynamic_success_observer_ownership import _actual_scene, _process_alive


MAIN_MODEL = "gpt-5.5"
OTHER_MODEL = "gpt-6.2-sol"
DECLARED_INPUT = ("text", "image")
UNSUPPORTED_AUDIO = "audio content omitted because you do not support audio input"
PROCESSING_ERROR = "audio content omitted because it could not be processed"
# Same unsupported input as the dynamic tool media test in app_server/test_dynamic_tool_media.py.
INVALID_AUDIO_URL = "https://example.invalid/sound.wav"
ORIGINAL_REPLY = {"success": True, "contentItems": [
    {"type": "inputText", "text": " A "},
    {"type": "inputImage", "imageUrl": OWNED_IMAGE_URL},
    {"type": "inputText", "text": " \n "},
    {"type": "inputText", "text": " B\n"},
    {"type": "inputAudio", "audioUrl": OWNED_AUDIO_URL},
]}
# Existing current actual target aggregation/Hook text for this original reply.
EXPECTED_PLAIN_TEXT = " A \n B\n"
CURRENT_NATIVE = [
    {"type": "input_text", "text": " A "},
    {"type": "input_image", "image_url": OWNED_IMAGE_URL, "detail": "high"},
    {"type": "input_text", "text": " \n "},
    {"type": "input_text", "text": " B\n"},
    {"type": "input_audio", "audio_url": OWNED_AUDIO_URL},
]
ORIGINAL_NATIVE_STRING = " A \n" + OWNED_IMAGE_URL + "\n B\n\n" + OWNED_AUDIO_URL
ROUTES = ("main", "side-same", "side-other", "side-small")


def _json_hash(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def _owned_completion_frames(wire_model):
    # Existing event/content/usage fixture; only response model metadata echoes
    # the owned actual request. This does not infer model input capabilities.
    frames = deepcopy(_frozen_provider_frames(2))
    responses = [frame["response"] for frame in frames if isinstance(frame.get("response"), dict)]
    assert len(responses) == 2
    for response in responses:
        response["model"] = wire_model
    return frames


def _tool_outputs(items):
    return [deepcopy(item) for item in items
        if item.get("type") == "function_call_output" and item.get("call_id") == "call-read"]


def _tool_carriers(messages):
    return [{"role": message.role, "tool_call_id": message.tool_call_id,
        **{name: deepcopy(getattr(message, name)) for name in (
            "native_tool_output", "code_mode_output", "mcp_output", "history_notes_output")}}
        for message in messages if message.role == "tool"]


def _canonical_public(receipt, reply, text):
    completed = [entry["params"]["item"] for entry in receipt["notifications"]
        if entry["method"] == "item/completed"
        and entry["params"]["item"].get("type") == "dynamicToolCall"
        and entry["params"]["item"].get("tool") == "audit_echo"]
    assert len(completed) == 1
    item = completed[0]
    assert item["contentItems"] == reply["contentItems"]
    assert item["aggregatedOutput"] == text
    assert item["success"] is True and item["status"] == "completed"
    assert item["contentItems"][4]["audioUrl"] == OWNED_AUDIO_URL
    rows = []
    for temperature in ("warmHistory", "coldHistory"):
        history = receipt[temperature]
        consumers = {
            "read": [entry for turn in history["read"]["thread"]["turns"] for entry in turn["items"]],
            "resume": [entry for turn in history["resume"]["thread"]["turns"] for entry in turn["items"]],
            "turns": [entry for turn in history["turns"]["data"] for entry in turn["items"]],
            "items": [entry["item"] for entry in history["items"]["data"]],
        }
        for endpoint, values in consumers.items():
            target = [value for value in values
                if value.get("type") == "dynamicToolCall" and value.get("tool") == "audit_echo"]
            assert target == completed
            rows.append({"temperature": temperature, "endpoint": endpoint,
                "targetFullItemEqualsOwnLive": True})
    assert len(rows) == 8
    return rows


def _execution_owners(receipt, plain_text, source_value):
    assert receipt["completed"] and receipt["queryIdentityUnchangedThroughTeardown"]
    assert receipt["endpointClosed"] and receipt["httpClientClosed"]
    assert receipt["fixtureErrors"] == receipt["loopErrors"] == []
    assert len(receipt["sdkResourcesAfterTurn"]) == 1
    assert all(receipt["sdkResourcesAfterTurn"][0].values())
    assert all(not child["aliveAfterAwaitedCommand"] for child in receipt["hookCommandProcesses"])
    assert len(receipt["nativeHostResources"]) == (1 if receipt["surface"] == "native-exec-json" else 0)
    for host in receipt["nativeHostResources"]:
        assert host["returncode"] == 0 and host["closed"] and host["readerDone"] and host["stderrDone"]
        assert host["pendingCount"] == host["initialCount"] == host["delegateSessionCount"] == host["sessionCount"] == 0
        assert not _process_alive(host["pid"])
    assert len(receipt["dynamicRequests"]) == 1
    request = receipt["dynamicRequests"][0]
    assert request["method"] == "item/tool/call"
    assert request["params"]["arguments"] == ARGUMENTS
    assert request["params"]["namespace"] is None and request["params"]["tool"] == "audit_echo"
    assert "supportedResultFormat" not in request["params"]
    assert len(receipt["httpRequests"]) == 2
    assert receipt["warmHistory"] == receipt["coldHistory"]
    assert len(receipt["hooks"]) == 1
    hook = receipt["hooks"][0]
    assert hook["hook_event_name"] == "PostToolUse" and hook["tool_input"] == ARGUMENTS
    assert hook["tool_response"] == plain_text
    if receipt["surface"] == "direct":
        assert receipt["delegateResponses"] == []
    else:
        assert len(receipt["delegateResponses"]) == 1
        envelope = receipt["delegateResponses"][0]["result"]["value"]
        assert set(envelope) == {"type", "result"} and envelope["type"] == "tool/result"
        assert envelope["result"] == source_value
        blocks = _tool_outputs(receipt["httpRequests"][1]["body"]["input"])[0]["output"]
        assert json.loads(blocks[1]["text"]) == {"observedType": "string", "returned": source_value}
        assert blocks[2]["text"] == source_value
        assert json.loads(blocks[3]["text"]) == {str(index): character for index, character in enumerate(source_value)}


async def _request_route(adapter, messages, route, *, thread_id, temperature):
    if route == "main":
        events = [event async for event in adapter.stream_chat(messages, tools=[], metadata={
            "session_id": thread_id, "thread_id": thread_id, "turn_id": "owned-replay-" + temperature,
        })]
        assert any(event.type is StreamEventType.DONE for event in events)
        assert not any(event.type is StreamEventType.ERROR for event in events)
        return {"route": route, "wireModel": MAIN_MODEL, "done": True}
    model = MAIN_MODEL if route == "side-same" else OTHER_MODEL
    turn = LLMTurnContext(cost_session_id=thread_id)
    options = SideQueryOptions(operation="audio_request_owner", thread_id=thread_id,
        turn_id="owned-replay-" + temperature, max_retries=0,
        model_override=None if route == "side-small" else model,
        use_small_fast_model=route == "side-small", enable_prompt_cache=False)
    result = await adapter.side_query(messages, options=options, turn_context=turn)
    assert result == "Actual dynamic response accepted"
    assert len(turn.side_call_records) == 1
    record = turn.side_call_records[0]
    assert record["status"] == "completed" and record["model"] == model
    assert record["attempts"] == 1 and record["retry_count"] == 0
    assert len(record["requests"]) == 1 and record["requests"][0]["model"] == model
    return {"route": route, "wireModel": model, "sideRecord": deepcopy(record), "done": True}


async def _disk_replay_requests(tmp_path, monkeypatch, receipt, modalities, native):
    thread_id = receipt["warmHistory"]["read"]["thread"]["id"]
    store = tmp_path / "repository"
    warm = ConversationRepository(base_dir=store)
    prime = warm.get_conversation(thread_id)
    assert prime is not None and prime.context_snapshot == receipt["contextSnapshot"]
    assert thread_id in warm._record_cache
    canonical_snapshot_hash = _json_hash(prime.context_snapshot)
    paths = warm.history_paths(thread_id)
    assert paths and all(path.is_file() for path in paths)
    disk_before = {str(path): hashlib.sha256(path.read_bytes()).hexdigest() for path in paths}
    requests, rows = [], []
    current_owner = None

    async def respond(request, reader, writer):
        assert current_owner is not None
        assert request.method == "POST" and request.path == "/v1/responses"
        requests.append({**deepcopy(current_owner), "method": request.method,
            "path": request.path, "body": deepcopy(request.body)})
        frames = _owned_completion_frames(request.body["model"])
        requests[-1]["responseModels"] = [frame["response"]["model"]
            for frame in frames if isinstance(frame.get("response"), dict)]
        requests[-1]["responseFramesCanonicalSHA256"] = _json_hash(frames)
        await send_sse(writer, frames)

    endpoint = client = None
    try:
        async with http_endpoint(respond) as endpoint:
            async with httpx.AsyncClient(trust_env=False) as client:
                for temperature in ("warm", "cold"):
                    repository = warm if temperature == "warm" else ConversationRepository(base_dir=store)
                    cache_had_record = thread_id in repository._record_cache
                    assert cache_had_record is (temperature == "warm")
                    record = repository.get_conversation(thread_id)
                    assert record is not None and _json_hash(record.context_snapshot) == canonical_snapshot_hash
                    settings = LLMSettings(provider="custom", model=MAIN_MODEL, api_key="owned-local-fixture",
                        base_url=endpoint.url + "/v1", wire_api="responses", proxy_mode="direct",
                        responses_websocket=False, input_modalities=modalities, small_fast_model=OTHER_MODEL)
                    adapter = OpenAIAdapter(settings, http_client=client)
                    try:
                        config = AppConfig(llm=settings, agent=AgentSettings(),
                            memories=MemorySettings(generate_memories=False, use_memories=False))
                        with monkeypatch.context() as scoped:
                            scoped.setattr("backend.config.load_config", lambda **kwargs: config)
                            builder = ContextBuilder(llm=adapter, conversation_id=thread_id,
                                workspace_root=tmp_path / "workspace", include_skill_instructions=False)
                            builder.load_snapshot(deepcopy(record.context_snapshot))
                            state = AgentState(user_message="Replay the owned source result", conversation_id=thread_id,
                                workspace_root=tmp_path / "workspace")
                            canonical_before = _tool_carriers(builder._history)
                            messages = await builder.build(state, allow_time_based_microcompact=False)
                            assert _tool_carriers(builder._history) == canonical_before
                            request_carriers = _tool_carriers(messages)
                            expected = deepcopy(native)
                            for route in ROUTES:
                                wire_model = MAIN_MODEL if route in {"main", "side-same"} else OTHER_MODEL
                                current_owner = {"temperature": temperature, "route": route, "threadId": thread_id,
                                    "wireModel": wire_model, "inputModalities": list(modalities),
                                    "adapterDeclarationApplies": bool(modalities) and wire_model == MAIN_MODEL}
                                count = len(requests)
                                route_record = await _request_route(adapter, messages, route,
                                    thread_id=thread_id, temperature=temperature)
                                assert len(requests) == count + 1
                                body = requests[-1]["body"]
                                assert body["model"] == wire_model
                                assert requests[-1]["responseModels"] == [wire_model, wire_model]
                                if receipt["surface"] == "direct":
                                    projected = deepcopy(expected)
                                    if modalities and wire_model == MAIN_MODEL:
                                        projected[4] = {"type": "input_text", "text": UNSUPPORTED_AUDIO}
                                    assert _tool_outputs(body["input"]) == [{
                                        "type": "function_call_output", "call_id": "call-read", "output": projected}]
                                else:
                                    assert _tool_outputs(body["input"]) == _tool_outputs(
                                        receipt["httpRequests"][1]["body"]["input"])
                                assert _tool_carriers(messages) == request_carriers
                                assert _tool_carriers(builder._history) == canonical_before
                                rows.append({**deepcopy(current_owner), **route_record,
                                    "cacheHadRecordBeforeLoad": cache_had_record,
                                    "canonicalSnapshotHash": canonical_snapshot_hash,
                                    "fullContextBuildExecuted": True, "canonicalToolCarriersUnchanged": True})
                        assert _json_hash(repository.get_conversation(thread_id).context_snapshot) == canonical_snapshot_hash
                    finally:
                        await adapter.aclose()
        assert len(requests) == len(rows) == 8
        assert endpoint.errors == [] and all(request.closed for request in endpoint.requests)
        assert client.is_closed
        assert {str(path): hashlib.sha256(path.read_bytes()).hexdigest() for path in paths} == disk_before
    finally:
        payload = {"scope": "Actual repository warm cache/cold disk hydration, complete ContextBuilder.build and adapter socket requests; not a resumed SDK turn",
            "requests": requests, "rows": rows, "canonicalSnapshotHash": canonical_snapshot_hash,
            "historyFileHashesBefore": disk_before,
            "historyFileHashesAfter": {str(path): hashlib.sha256(path.read_bytes()).hexdigest() for path in paths},
            "endpointClosed": endpoint is not None and all(request.closed for request in endpoint.requests),
            "fixtureErrors": [repr(error) for error in endpoint.errors] if endpoint else [],
            "httpClientClosed": client is not None and client.is_closed}
        (tmp_path / "request-owner-replay-receipt.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    return payload


async def _run_scene_and_replays(tmp_path, monkeypatch, modalities, surface):
    fixture_settings = []
    constructor = _actual_scene.__globals__["LLMSettings"]

    def settings_for_declared_profile(*args, **kwargs):
        assert "input_modalities" not in kwargs
        settings = constructor(*args, **kwargs, input_modalities=modalities)
        fixture_settings.append({"model": settings.model, "input_modalities": list(settings.input_modalities)})
        return settings

    with monkeypatch.context() as scoped:
        scoped.setitem(_actual_scene.__globals__, "LLMSettings", settings_for_declared_profile)
        receipt = await _actual_scene(tmp_path, scoped, deepcopy(ORIGINAL_REPLY), EXPECTED_PLAIN_TEXT, surface)
    assert fixture_settings == [{"model": MAIN_MODEL, "input_modalities": list(modalities)}]
    _execution_owners(receipt, EXPECTED_PLAIN_TEXT, ORIGINAL_NATIVE_STRING)
    public = _canonical_public(receipt, ORIGINAL_REPLY, EXPECTED_PLAIN_TEXT)
    outputs = _tool_outputs(receipt["httpRequests"][1]["body"]["input"])
    assert receipt["restoredProviderToolOutputs"] == outputs
    assert all(request["body"]["model"] == MAIN_MODEL for request in receipt["httpRequests"])
    if surface == "direct":
        expected = deepcopy(CURRENT_NATIVE)
        if modalities:
            expected[4] = {"type": "input_text", "text": UNSUPPORTED_AUDIO}
        assert outputs == [{"type": "function_call_output", "call_id": "call-read", "output": expected}]
    else:
        assert not any(part.get("type") == "input_audio" for output in outputs for part in output["output"])
    replay = await _disk_replay_requests(tmp_path, monkeypatch, receipt, modalities, CURRENT_NATIVE)
    result = {"surface": surface, "inputModalities": list(modalities), "fixtureSettings": fixture_settings,
        "publicTargetComparisons": public, "requestsAfterOriginalSDKScene": len(replay["requests"]),
        "existingSDKSceneSourceUnmodified": True, "ordinaryNativeStringPreserved": surface == "native-exec-json",
        "actualMainAndSideWireIdentityObserved": True}
    (tmp_path / "declared-audio-acceptance.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    return result


@pytest.mark.asyncio
@pytest.mark.parametrize("modalities", [DECLARED_INPUT, ()], ids=["declared-text-image", "unknown"])
@pytest.mark.parametrize("surface", ["direct", "native-exec-json"])
async def test_actual_sdk_profiles_preserve_public_values_and_replay_request_owners(tmp_path, monkeypatch, modalities, surface):
    await _run_scene_and_replays(tmp_path, monkeypatch, modalities, surface)


async def _single_wire_request(tmp_path, modalities, route, *, carrier, raw_output):
    canonical = deepcopy(raw_output)
    messages = [LLMMessage(role="assistant", tool_calls=[ToolCallEvent("call-read", "audit_echo", ARGUMENTS)]),
        LLMMessage(role="tool", name="audit_echo", tool_call_id="call-read", **{carrier: deepcopy(raw_output)})]
    before = deepcopy(messages)
    requests = []

    async def respond(request, reader, writer):
        assert request.method == "POST" and request.path == "/v1/responses"
        requests.append({"method": request.method, "path": request.path, "body": deepcopy(request.body)})
        frames = _owned_completion_frames(request.body["model"])
        requests[-1]["responseModels"] = [frame["response"]["model"]
            for frame in frames if isinstance(frame.get("response"), dict)]
        requests[-1]["responseFramesCanonicalSHA256"] = _json_hash(frames)
        await send_sse(writer, frames)

    endpoint = client = None
    try:
        async with http_endpoint(respond) as endpoint:
            async with httpx.AsyncClient(trust_env=False) as client:
                adapter = OpenAIAdapter(LLMSettings(provider="custom", model=MAIN_MODEL, api_key="owned-local-fixture",
                    base_url=endpoint.url + "/v1", wire_api="responses", proxy_mode="direct", responses_websocket=False,
                    input_modalities=modalities, small_fast_model=OTHER_MODEL), http_client=client)
                try:
                    record = await _request_route(adapter, messages, route, thread_id="owned-format-owner", temperature="single")
                finally:
                    await adapter.aclose()
        assert len(requests) == 1 and requests[0]["body"]["model"] == record["wireModel"]
        assert requests[0]["responseModels"] == [record["wireModel"], record["wireModel"]]
        assert messages == before and getattr(messages[1], carrier) == canonical
        assert endpoint.errors == [] and all(request.closed for request in endpoint.requests) and client.is_closed
    finally:
        payload = {"route": route, "inputModalities": list(modalities), "carrier": carrier,
            "canonicalOutput": canonical, "requests": requests,
            "endpointClosed": endpoint is not None and all(request.closed for request in endpoint.requests),
            "fixtureErrors": [repr(error) for error in endpoint.errors] if endpoint else [],
            "httpClientClosed": client is not None and client.is_closed}
        (tmp_path / "single-request-receipt.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    return requests[0]["body"]


@pytest.mark.asyncio
@pytest.mark.parametrize("modalities", [DECLARED_INPUT, ()], ids=["declared-text-image", "unknown"])
@pytest.mark.parametrize("carrier", ["native_tool_output", "code_mode_output", "mcp_output", "history_notes_output"])
async def test_declared_audio_clone_precedes_existing_format_preparation(tmp_path, modalities, carrier):
    raw = [
        {"type": "input_text", "text": " A "},
        {"type": "input_audio", "audio_url": INVALID_AUDIO_URL},
        {"type": "input_text", "text": " \n "},
        {"type": "input_audio", "audio_url": OWNED_AUDIO_URL},
        {"type": "input_text", "text": " B\n"},
    ]
    body = await _single_wire_request(tmp_path, modalities, "main", carrier=carrier, raw_output=raw)
    expected = deepcopy(raw)
    expected[1] = {"type": "input_text", "text": UNSUPPORTED_AUDIO if modalities else PROCESSING_ERROR}
    if modalities:
        expected[3] = {"type": "input_text", "text": UNSUPPORTED_AUDIO}
    assert _tool_outputs(body["input"]) == [{"type": "function_call_output", "call_id": "call-read", "output": expected}]
    # The mcp_output fixture tests its existing request carrier only, after
    # admission. It does not establish actual MCP producer format equivalence.


@pytest.mark.asyncio
@pytest.mark.parametrize("modalities", [DECLARED_INPUT, ()], ids=["declared-text-image", "unknown"])
@pytest.mark.parametrize("route", ROUTES)
async def test_ordinary_native_string_is_not_typed_audio_admission(tmp_path, modalities, route):
    body = await _single_wire_request(tmp_path, modalities, route,
        carrier="native_tool_output", raw_output=ORIGINAL_NATIVE_STRING)
    assert _tool_outputs(body["input"]) == [{
        "type": "function_call_output", "call_id": "call-read", "output": ORIGINAL_NATIVE_STRING}]
