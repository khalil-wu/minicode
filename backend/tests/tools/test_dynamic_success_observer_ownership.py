"""Actual successful Dynamic hook ownership through the unchanged SDK and host.

Source: OpenAI Codex 097a2c3a077df104c771fd85e4707ed8030b0579,
core/tools/handlers/dynamic.rs:171–284 and registry.rs:1059–1088,1251–1285.
The provider/RPC peers and command outputs are owned local fixtures. Tests keep
SDKSession.query, production registry, HookManager and native serializers intact.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
import json
import os
import shlex
import sys
from types import SimpleNamespace

import httpx
import pytest

from backend import sdk as sdk_module
from backend.agent.context import ContextBuilder
from backend.agent.native_code_host import NativeHostConnection
from backend.agent.runtime import AgentRuntime
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import _create_app_server_dynamic_tool, _decode_dynamic_tool_result
from backend.config import AgentSettings, AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.hooks.manager import HookManager
from backend.llm.openai_adapter import OpenAIAdapter
from backend.memory.settings import MemorySettings
from backend.sdk import SDKSession
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_dynamic_result_formats import (
    ARGUMENTS, FROZEN_NATIVE_RESULTS, INVALID, OWNED_AUDIO_URL, SOURCE_EDGE_RESULTS,
    SOURCE_ORDERED_NATIVE, SPEC, _frozen_code_mode_value, _frozen_provider_frames,
)
from backend.tools.base import CodeModeToolResult, CodeModeToolResultFormat


STRUCTURED_SUCCESS = FROZEN_NATIVE_RESULTS[1:4]
SURFACES = ["direct", "native-exec-json"]


def _outputs(items):
    return [deepcopy(item) for item in items if item.get("type") == "function_call_output"]


def _process_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


async def _actual_scene(tmp_path, monkeypatch, reply, text, surface):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    hook_path = tmp_path / "hook-command.jsonl"
    hook_script = tmp_path / "record_hook.py"
    hook_script.write_text(
        "import json,os,sys\nfrom pathlib import Path\n"
        "value=json.load(sys.stdin)\n"
        "with Path(sys.argv[1]).open('a') as out:\n"
        " out.write(json.dumps({'pid':os.getpid(),'input':value},ensure_ascii=False)+'\\n')\n"
    )
    command = " ".join(shlex.quote(value) for value in [sys.executable, "-B", str(hook_script), str(hook_path)])
    hooks = HookManager.from_settings({"hooks": {
        event: [{"matcher": "audit_echo", "hooks": [{"type": "command", "command": command}]}]
        for event in ["PostToolUse", "PostToolUseFailure"]
    }}, workspace_root=workspace)
    notifications, requests, http_requests, delegates, owners, connections, loop_errors = [], [], [], [], [], [], []
    query = SDKSession.query
    original_create = sdk_module.create_session
    manager_module = __import__("backend.hooks.manager", fromlist=["load_hook_manager_for_workspace"])
    original_loader = manager_module.load_hook_manager_for_workspace
    native_module = __import__("backend.agent.native_code_host", fromlist=["encode_frame"])
    original_encoder = native_module.encode_frame
    original_connection_init = NativeHostConnection.__init__
    runtime = AgentRuntime(metrics_file=tmp_path / "metrics.jsonl", swarm_store_dir=tmp_path / "swarm", enable_lease_heartbeat=False)
    loop = asyncio.get_running_loop()
    original_loop_handler = loop.get_exception_handler()

    def created(*args, **kwargs):
        owner = original_create(*args, **kwargs)
        owners.append(owner)
        return owner

    def load_hooks(path, **kwargs):
        return hooks if workspace.resolve() == __import__("pathlib").Path(path).resolve() else original_loader(path, **kwargs)

    def encode(message):
        frame = original_encoder(message)
        if message.get("type") == "delegate/response":
            delegates.append(deepcopy(message))
        return frame

    def connected(owner, *args, **kwargs):
        original_connection_init(owner, *args, **kwargs)
        connections.append(owner)

    def loop_error(active_loop, context):
        loop_errors.append({"message": context.get("message"), "exception": repr(context.get("exception"))})
        if original_loop_handler:
            original_loop_handler(active_loop, context)
        else:
            active_loop.default_exception_handler(context)

    loop.set_exception_handler(loop_error)
    monkeypatch.setattr("backend.agent.runtime.default_runtime", lambda: runtime)
    monkeypatch.setattr(sdk_module, "create_session", created)
    monkeypatch.setattr(manager_module, "load_hook_manager_for_workspace", load_hooks)
    monkeypatch.setattr(native_module, "encode_frame", encode)
    monkeypatch.setattr(NativeHostConnection, "__init__", connected)

    class RPC:
        async def notify(self, method, params):
            notifications.append({"method": method, "params": deepcopy(params)})

        async def send_request(self, method, params, **kwargs):
            requests.append({"method": method, "params": deepcopy(params), **kwargs})
            assert method == "item/tool/call" and params["tool"] == "audit_echo"
            assert params["arguments"] == ARGUMENTS
            return deepcopy(reply)

    async def history(service, thread):
        return {
            "read": await service.handle_thread_read({"threadId": thread, "includeTurns": True}, RPC()),
            "resume": await service.handle_thread_resume({"threadId": thread}, RPC()),
            "turns": await service.handle_thread_turns_list({"threadId": thread, "itemsView": "full"}, RPC()),
            "items": await service.handle_thread_items_list({"threadId": thread}, RPC()),
        }

    code = ("const returned = await tools.audit_echo(" + json.dumps(ARGUMENTS) + ");"
            "text({observedType:typeof returned,returned});text(returned);text({...returned});")

    async def respond(request, reader, writer):
        http_requests.append({"method": request.method, "path": request.path, "body": deepcopy(request.body)})
        assert request.method == "POST" and request.path == "/v1/responses" and len(http_requests) <= 2
        frames = _frozen_provider_frames(len(http_requests))
        if surface == "native-exec-json" and len(http_requests) == 1:
            arguments = json.dumps({"code": code})
            for frame in frames:
                for item in ([frame["item"]] if "item" in frame else frame.get("response", {}).get("output", [])):
                    if item.get("type") == "function_call":
                        item.update(name="exec", arguments=arguments if item["status"] == "completed" else "")
                if frame["type"] == "response.function_call_arguments.delta":
                    frame["delta"] = arguments
                if frame["type"] == "response.function_call_arguments.done":
                    frame["arguments"] = arguments
        await send_sse(writer, frames)

    receipt = {"surface": surface, "reply": deepcopy(reply), "expectedPlainText": text,
        "queryNeverSubstituted": True, "remoteProviderRequests": False,
        "dynamicRPCPeer": "owned fixture", "registryFactory": "unchanged production build_tool_registry",
        "hookConsumer": "unchanged HookManager command"}
    service = adapter = task = endpoint = client = None
    try:
        async with http_endpoint(respond) as endpoint:
            settings = LLMSettings(provider="custom", model="gpt-5.5", api_key="owned-local-fixture",
                base_url=endpoint.url + "/v1", wire_api="responses", proxy_mode="direct", responses_websocket=False)
            config = AppConfig(llm=settings, agent=AgentSettings(code_mode_only=surface == "native-exec-json", max_iterations=3),
                memories=MemorySettings(generate_memories=False, use_memories=False))
            monkeypatch.setattr("backend.config.load_config", lambda **kwargs: config)
            async with httpx.AsyncClient(trust_env=False) as client:
                adapter = OpenAIAdapter(settings, http_client=client)
                service = AppServerService(repository=ConversationRepository(base_dir=tmp_path / "repository"),
                    default_workspace=workspace, llm_factory=lambda *args, **kwargs: adapter)
                thread = (await service.handle_thread_start({"cwd": str(workspace), "approvalPolicy": "never",
                    "sandbox": "danger-full-access", "dynamicTools": [deepcopy(SPEC)]}, RPC()))["thread"]["id"]
                turn = (await service.handle_turn_start({"threadId": thread, "input": [
                    {"type": "text", "text": "Observe the owned Dynamic fixture result through " + surface},
                ]}, RPC()))["turn"]["id"]
                task = service._active_turns[(thread, turn)].task
                await asyncio.wait_for(task, 25)
                receipt["rawTranscript"] = deepcopy(service.repository.get_conversation(thread).transcript)
                receipt["warmHistory"] = await history(service, thread)
                receipt["contextSnapshot"] = deepcopy(service.repository.get_conversation(thread).context_snapshot)
                await service.shutdown()
                service = AppServerService(repository=ConversationRepository(base_dir=tmp_path / "repository"),
                    default_workspace=workspace, llm_factory=lambda *args, **kwargs: adapter)
                # codex-rs protocol/v2/thread_data.rs: a stored, unloaded thread
                # has no direct-input capability until it is resumed.
                before_resume = await service.handle_thread_read({"threadId": thread, "includeTurns": True}, RPC())
                warm = receipt["warmHistory"]["read"]
                assert warm["thread"]["canAcceptDirectInput"] is True
                assert before_resume == {**warm, "thread": {
                    **warm["thread"], "status": {"type": "notLoaded"}, "environments": None,
                    "canAcceptDirectInput": None,
                }}
                receipt["beforeResume"] = before_resume
                resumed = await service.handle_thread_resume({"threadId": thread}, RPC())
                assert resumed["thread"]["canAcceptDirectInput"] is True
                receipt["coldHistory"] = await history(service, thread)
                assert receipt["coldHistory"]["read"]["thread"]["canAcceptDirectInput"] is True
                await service.shutdown()
                service = None
                builder = ContextBuilder(llm=adapter, conversation_id=thread,
                    workspace_root=workspace, include_skill_instructions=False)
                builder.load_snapshot(deepcopy(receipt["contextSnapshot"]))
                receipt["restoredProviderToolOutputs"] = _outputs(adapter._build_responses_input(builder._history))
                await adapter.aclose()
                adapter = None
        receipt["completed"] = True
    finally:
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        if service is not None:
            await service.shutdown()
        if adapter is not None:
            await adapter.aclose()
        runtime.close(release_lease=True)
        await asyncio.sleep(0)
        hook_records = [json.loads(line) for line in hook_path.read_text().splitlines()] if hook_path.exists() else []
        receipt.update({"notifications": notifications, "dynamicRequests": requests,
            "httpRequests": http_requests, "delegateResponses": delegates,
            "hooks": [record["input"] for record in hook_records],
            "hookCommandProcesses": [{"pid": record["pid"], "aliveAfterAwaitedCommand": _process_alive(record["pid"])} for record in hook_records],
            "sdkResourcesAfterTurn": [{"closed": owner._closed,
                "queryTaskReleased": owner._active_query_task is None,
                "queryStreamReleased": owner._active_query_stream is None,
                "codeStoresCleared": owner._code_stores == {}} for owner in owners],
            "nativeHostResources": [{"pid": connection.process.pid, "returncode": connection.process.returncode,
                "closed": connection.closed.is_set(), "readerDone": connection._reader.done(),
                "stderrDone": connection._stderr_task.done(), "pendingCount": len(connection._pending),
                "initialCount": len(connection._initial), "delegateSessionCount": len(connection._delegate_sessions),
                "sessionCount": len(connection.sessions)} for connection in connections],
            "endpointClosed": endpoint is not None and all(request.closed for request in endpoint.requests),
            "fixtureErrors": [repr(error) for error in endpoint.errors] if endpoint else [],
            "httpClientClosed": client is not None and client.is_closed,
            "queryIdentityUnchangedThroughTeardown": SDKSession.query is query,
            "loopErrors": loop_errors})
        loop.set_exception_handler(original_loop_handler)
        (tmp_path / "observer-receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
    return receipt


def _assert_preserved(receipt):
    assert receipt["completed"] and receipt["queryIdentityUnchangedThroughTeardown"]
    assert receipt["endpointClosed"] and receipt["httpClientClosed"]
    assert receipt["fixtureErrors"] == receipt["loopErrors"] == []
    assert len(receipt["sdkResourcesAfterTurn"]) == 1
    assert all(receipt["sdkResourcesAfterTurn"][0].values())
    assert all(not child["aliveAfterAwaitedCommand"] for child in receipt["hookCommandProcesses"])
    for child in receipt["nativeHostResources"]:
        assert child["returncode"] == 0 and child["closed"] and child["readerDone"] and child["stderrDone"]
        assert child["pendingCount"] == child["initialCount"] == child["delegateSessionCount"] == child["sessionCount"] == 0
    assert len(receipt["nativeHostResources"]) == (1 if receipt["surface"] == "native-exec-json" else 0)
    assert len(receipt["dynamicRequests"]) == 1 and "supportedResultFormat" not in receipt["dynamicRequests"][0]["params"]
    assert len(receipt["httpRequests"]) == 2
    outputs = _outputs(receipt["httpRequests"][1]["body"]["input"])
    assert receipt["restoredProviderToolOutputs"] == outputs
    assert receipt["warmHistory"] == receipt["coldHistory"]
    completed = [entry["params"]["item"] for entry in receipt["notifications"] if entry["method"] == "item/completed"
        and entry["params"]["item"].get("type") == "dynamicToolCall" and entry["params"]["item"].get("tool") == "audit_echo"]
    assert len(completed) == 1
    item = completed[0]
    text = receipt["expectedPlainText"]
    assert item["contentItems"] == [{"type": "inputText", "text": text}]
    assert item["aggregatedOutput"] == text
    if receipt["surface"] == "direct":
        assert outputs == [{"type": "function_call_output", "call_id": "call-read", "output": text}]
    else:
        assert len(receipt["delegateResponses"]) == 1
        value = receipt["delegateResponses"][0]["result"]["value"]["result"]
        source_expected = _frozen_code_mode_value(receipt["reply"], text)
        assert value == source_expected
        assert (value["content"][0]["text"] if isinstance(value, dict) else value) == text
        envelope = receipt["delegateResponses"][0]["result"]["value"]
        assert set(envelope) == {"type", "result"} and envelope["type"] == "tool/result"
        assert value == source_expected  # Exact public source value excludes private carriers.
        blocks = outputs[0]["output"]
        observed = json.loads(blocks[1]["text"])
        assert observed == {"observedType": "object" if isinstance(source_expected, dict) else "string", "returned": value}
        if isinstance(source_expected, dict):
            assert json.loads(blocks[2]["text"]) == json.loads(blocks[3]["text"]) == value
        else:
            assert blocks[2]["text"] == value
            assert json.loads(blocks[3]["text"]) == {str(index): character for index, character in enumerate(value)}
    for history in [receipt["warmHistory"], receipt["coldHistory"]]:
        consumers = [
            [entry for turn in history["read"]["thread"]["turns"] for entry in turn["items"]],
            [entry for turn in history["resume"]["thread"]["turns"] for entry in turn["items"]],
            [entry for turn in history["turns"]["data"] for entry in turn["items"]],
            [entry["item"] for entry in history["items"]["data"]],
        ]
        for consumer in consumers:
            assert [entry for entry in consumer if entry.get("type") == "dynamicToolCall" and entry.get("tool") == "audit_echo"] == [item]


@pytest.mark.asyncio
@pytest.mark.parametrize("surface", SURFACES)
@pytest.mark.parametrize("reply,text", STRUCTURED_SUCCESS)
async def test_successful_structured_hook_keeps_original_value_and_direct_consumers(tmp_path, monkeypatch, reply, text, surface):
    receipt = await _actual_scene(tmp_path, monkeypatch, reply, text, surface)
    _assert_preserved(receipt)
    assert len(receipt["hooks"]) == 1
    hook = receipt["hooks"][0]
    assert hook["hook_event_name"] == "PostToolUse"
    assert hook["tool_response"] == {
        "content": [{"type": "text", "text": text}], "isError": False,
        "structuredContent": reply["structuredContent"],
    }
    assert "structuredContent" in hook["tool_response"]


@pytest.mark.asyncio
@pytest.mark.parametrize("surface", SURFACES)
@pytest.mark.parametrize("reply,text", [
    pytest.param({"success": False, "structuredContent": {"owned": True}}, '{"owned":true}', id="structured-false"),
    pytest.param({"success": False, "structuredContent": None}, "null", id="null-false"),
    pytest.param({"success": True, "contentItems": [], "structuredContent": None}, INVALID, id="invalid-union"),
    FROZEN_NATIVE_RESULTS[4],
])
async def test_non_success_keeps_failure_hook_text_and_never_calls_success_hook(tmp_path, monkeypatch, reply, text, surface):
    receipt = await _actual_scene(tmp_path, monkeypatch, reply, text, surface)
    _assert_preserved(receipt)
    assert len(receipt["hooks"]) == 1
    failure = receipt["hooks"][0]
    assert failure["event"] == "post_tool_use_failure" and failure["error"] == text
    assert "tool_response" not in failure


@pytest.mark.asyncio
@pytest.mark.parametrize("surface", SURFACES)
async def test_legacy_hook_and_existing_nested_value_remain_plain(tmp_path, monkeypatch, surface):
    reply, text = FROZEN_NATIVE_RESULTS[0].values
    receipt = await _actual_scene(tmp_path, monkeypatch, reply, text, surface)
    _assert_preserved(receipt)
    assert len(receipt["hooks"]) == 1
    assert receipt["hooks"][0]["tool_response"] == text


@pytest.mark.asyncio
@pytest.mark.parametrize("surface", SURFACES)
@pytest.mark.parametrize("reply,text,native,source_value", SOURCE_EDGE_RESULTS)
async def test_source_edges_use_actual_consumers_and_record_independent_audio_gap(
    tmp_path, monkeypatch, reply, text, native, source_value, surface,
):
    receipt = await _actual_scene(tmp_path, monkeypatch, reply, text, surface)
    outputs = _outputs(receipt["httpRequests"][1]["body"]["input"])
    completed = [entry["params"]["item"] for entry in receipt["notifications"] if entry["method"] == "item/completed"
        and entry["params"]["item"].get("type") == "dynamicToolCall" and entry["params"]["item"].get("tool") == "audit_echo"]
    public = []
    for temperature in ["warmHistory", "coldHistory"]:
        history = receipt[temperature]
        consumers = {
            "read": [entry for turn in history["read"]["thread"]["turns"] for entry in turn["items"]],
            "resume": [entry for turn in history["resume"]["thread"]["turns"] for entry in turn["items"]],
            "turns": [entry for turn in history["turns"]["data"] for entry in turn["items"]],
            "items": [entry["item"] for entry in history["items"]["data"]],
        }
        for name, entries in consumers.items():
            values = [entry for entry in entries if entry.get("type") == "dynamicToolCall" and entry.get("tool") == "audit_echo"]
            public.append({"temperature": temperature, "consumer": name, "items": values, "equalToLive": values == completed})
    audio_gap = native == SOURCE_ORDERED_NATIVE
    acceptance = {"sourceExpectedValue": source_value, "actualSnapshotEqualsActualNextRequest":
        receipt["restoredProviderToolOutputs"] == outputs, "publicConsumers": public,
        "audioPublicEquality": "equal",
        "audioPlaybackAndArtifactSelection": "untested; owned 1ms fixture only" if audio_gap else "not present"}
    (tmp_path / "source-edge-acceptance.json").write_text(json.dumps(acceptance, indent=2) + "\n")

    assert receipt["completed"] and receipt["queryIdentityUnchangedThroughTeardown"]
    assert receipt["endpointClosed"] and receipt["httpClientClosed"]
    assert receipt["fixtureErrors"] == receipt["loopErrors"] == []
    assert len(receipt["sdkResourcesAfterTurn"]) == 1 and all(receipt["sdkResourcesAfterTurn"][0].values())
    assert all(not child["aliveAfterAwaitedCommand"] for child in receipt["hookCommandProcesses"])
    assert len(receipt["nativeHostResources"]) == (1 if surface == "native-exec-json" else 0)
    for child in receipt["nativeHostResources"]:
        assert child["returncode"] == 0 and child["closed"] and child["readerDone"] and child["stderrDone"]
        assert child["pendingCount"] == child["initialCount"] == child["delegateSessionCount"] == child["sessionCount"] == 0
        assert not _process_alive(child["pid"])
    assert len(receipt["dynamicRequests"]) == 1
    request = receipt["dynamicRequests"][0]
    assert request["method"] == "item/tool/call" and request["params"]["arguments"] == ARGUMENTS
    assert request["params"]["namespace"] is None and request["params"]["tool"] == "audit_echo"
    assert "supportedResultFormat" not in request["params"]
    assert len(receipt["httpRequests"]) == 2 and acceptance["actualSnapshotEqualsActualNextRequest"]
    assert receipt["warmHistory"] == receipt["coldHistory"]
    assert len(completed) == 1
    item = completed[0]
    expected_items = reply.get("contentItems", [{"type": "inputText", "text": text}])
    assert item["contentItems"] == expected_items and item["aggregatedOutput"] == text
    assert item["success"] is True and item["status"] == "completed"
    assert len(receipt["hooks"]) == 1
    hook = receipt["hooks"][0]
    assert hook["hook_event_name"] == "PostToolUse" and hook["tool_input"] == ARGUMENTS
    assert hook["tool_response"] == (source_value if isinstance(source_value, dict) else text)
    if surface == "direct":
        assert receipt["delegateResponses"] == []
        assert outputs == [{"type": "function_call_output", "call_id": "call-read", "output": native}]
    else:
        assert len(receipt["delegateResponses"]) == 1 and len(outputs) == 1
        envelope = receipt["delegateResponses"][0]["result"]["value"]
        assert set(envelope) == {"type", "result"} and envelope["type"] == "tool/result"
        assert envelope["result"] == source_value
        blocks = outputs[0]["output"]
        assert json.loads(blocks[1]["text"]) == {
            "observedType": "object" if isinstance(source_value, dict) else "string", "returned": source_value}
        if isinstance(source_value, dict):
            assert json.loads(blocks[2]["text"]) == json.loads(blocks[3]["text"]) == source_value
        elif source_value == "":
            # Original .168 output-truncation/src/lib.rs:337 removes empty
            # InputText emitted by text(""); text({...returned}) still emits {}.
            assert len(blocks) == 3 and json.loads(blocks[2]["text"]) == {}
        else:
            assert blocks[2]["text"] == source_value
            assert json.loads(blocks[3]["text"]) == {str(index): character for index, character in enumerate(source_value)}
    assert len(public) == 8
    if audio_gap:
        # Source paginated history preserves the WAV URL and the complete
        # canonical Dynamic item through every warm/cold public consumer.
        assert item["contentItems"][4]["audioUrl"] == OWNED_AUDIO_URL
        assert all(entry["equalToLive"] is True and entry["items"] == [item] for entry in public)
    else:
        assert all(entry["equalToLive"] is True and entry["items"] == [item] for entry in public)


@pytest.mark.asyncio
async def test_selected_observer_owns_rpc_json_and_cannot_change_model_media_carriers():
    class SingleReadReply(dict):
        reads = 0

        def __getitem__(self, name):
            if name == "structuredContent":
                self.reads += 1
                assert self.reads == 1, "structured result must be selected only once"
            return super().__getitem__(name)

    value = {"nested": {"values": [1, None, True]}}
    reply = SingleReadReply(success=True, structuredContent=value, content_items=[{"ignored": "client extension"}])

    class RPC:
        async def send_request(self, *args, **kwargs):
            return reply

    async def notify(*args):
        pass

    tool = _create_app_server_dynamic_tool(SPEC, session=RPC(), thread_id="owned-thread", turn_id="owned-turn",
        active_turn=SimpleNamespace(cancel_event=asyncio.Event()), safe_notify=notify)
    result = await tool.execute(ARGUMENTS, SimpleNamespace(tool_call_id="owned-call"))
    text = '{"nested":{"values":[1,null,true]}}'
    assert result.content == result.native_tool_output == text and reply.reads == 1
    observer = result.runtime_metadata["hook_output"]
    value["nested"]["values"].append("changed RPC input")
    assert observer["structuredContent"] == {"nested": {"values": [1, None, True]}}
    observer["content"][0]["text"] = "changed observer fallback"
    observer["structuredContent"]["nested"]["values"].append("changed observer JSON")
    assert result.runtime_metadata["dynamic_content_items"] == [{"type": "inputText", "text": text}]
    assert result.content == result.native_tool_output == text
    assert result.images == result.audios == [] and result.artifact_id is None and result.mcp_result is None
    typed = result.runtime_metadata["code_mode_result"]
    assert isinstance(typed, CodeModeToolResult) and typed.format is CodeModeToolResultFormat.MCP_CALL_TOOL_RESULT
    assert typed.into_json() == {"content": [{"type": "text", "text": text}], "isError": False,
        "structuredContent": {"nested": {"values": [1, None, True]}}}


def test_selected_failure_variant_preserves_json_null_error_and_invalid_fallback():
    failed_null = _decode_dynamic_tool_result({"success": False, "structuredContent": None})
    assert failed_null.observer_result == {"content": [{"type": "text", "text": "null"}], "isError": True, "structuredContent": None}
    error = _decode_dynamic_tool_result({"success": False, "errorMessage": "original error"})
    assert error.observer_result == {"content": [{"type": "text", "text": "original error"}], "isError": True}
    invalid = _decode_dynamic_tool_result({"success": True, "structuredContent": None, "contentItems": []})
    assert invalid.observer_result is None and not invalid.success
    assert invalid.content_items == [{"type": "inputText", "text": INVALID}]
