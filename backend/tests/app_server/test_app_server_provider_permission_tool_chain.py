"""Real v2 WS/provider fixture for the request_permissions source contract.

Source: Codex 37103d7f01e82162472c6fba7b4088d5a1303321,
codex-rs/app-server/tests/suite/v2/request_permissions.rs::request_permissions_round_trip
and codex-rs/core/src/tools/spec_plan.rs:1410-1411 (feature-gated registration).
This exercises the registered provider tool, v2 client approval request, the
resolved notification, provider-visible tool result, and cold conversation history.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
from pathlib import Path

import pytest
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve

from backend.app_server.__main__ import (
    WebsocketAuthPolicy, build_ws_process_request, build_ws_process_response,
)
from backend.app_server.protocol import JsonRpcSession, WebSocketServerTransport
from backend.app_server.service import AppServerService
from backend.agent.execution_journal import execution_journal_owner
from backend.agent.runtime import AgentRuntime
from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse


def _provider_function_call(response_id: str, item_id: str, call_id: str, name: str, arguments: dict):
    encoded = json.dumps(arguments, ensure_ascii=False)
    item = {
        "type": "function_call",
        "id": item_id,
        "call_id": call_id,
        "name": name,
        "arguments": encoded,
        "status": "completed",
    }
    events = [
        {"type": "response.created", "response": {"id": response_id, "status": "in_progress", "output": []}},
        {"type": "response.output_item.added", "output_index": 0,
         "item": {**item, "arguments": "", "status": "in_progress"}},
        {"type": "response.function_call_arguments.delta", "item_id": item_id,
         "output_index": 0, "delta": encoded},
        {"type": "response.function_call_arguments.done", "item_id": item_id,
         "output_index": 0, "arguments": encoded},
        {"type": "response.output_item.done", "output_index": 0, "item": item},
        {"type": "response.completed", "response": {
            "id": response_id, "status": "completed", "output": [item],
            "usage": {"input_tokens": 17, "output_tokens": 3},
        }},
    ]
    return [{**event, "sequence_number": index} for index, event in enumerate(events)]


def _provider_final(response_id: str, text: str):
    item = {
        "type": "message", "id": f"{response_id}-final", "role": "assistant",
        "status": "completed", "phase": "final_answer",
        "content": [{"type": "output_text", "text": text}],
    }
    events = [
        {"type": "response.created", "response": {"id": response_id, "status": "in_progress", "output": []}},
        {"type": "response.output_item.added", "output_index": 0,
         "item": {**item, "content": [], "status": "in_progress"}},
        {"type": "response.output_text.delta", "output_index": 0,
         "item_id": item["id"], "content_index": 0, "delta": text},
        {"type": "response.output_text.done", "output_index": 0,
         "item_id": item["id"], "content_index": 0, "text": text},
        {"type": "response.output_item.done", "output_index": 0, "item": item},
        {"type": "response.completed", "response": {
            "id": response_id, "status": "completed", "output": [item],
            "usage": {"input_tokens": 23, "output_tokens": 4},
        }},
    ]
    return [{**event, "sequence_number": index} for index, event in enumerate(events)]


@asynccontextmanager
async def _permission_server(workspace: Path, store: Path):
    service = AppServerService(repository=ConversationRepository(store), default_workspace=workspace)

    async def handle(connection):
        session = JsonRpcSession(WebSocketServerTransport(connection), on_disconnect=lambda: service.unbind(session))
        service.bind(session)
        await session.serve_forever()

    @asynccontextmanager
    async def connect_client():
        async with connect(f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}", proxy=None) as socket:
            events = []

            async def receive():
                event = json.loads(await asyncio.wait_for(socket.recv(), 15))
                events.append(event)
                return event

            async def rpc(method, **params):
                request_id = len(events) + 1
                await socket.send(json.dumps({"jsonrpc": "2.0", "id": request_id,
                                              "method": method, "params": params}))
                while (reply := await receive()).get("id") != request_id or "method" in reply:
                    pass
                assert "error" not in reply, reply.get("error")
                return reply["result"]

            async def reply_to_request(request, result=None, *, error=None):
                payload = {"result": result} if error is None else {"error": error}
                await socket.send(json.dumps({"jsonrpc": "2.0", "id": request["id"], **payload}))

            await rpc("initialize", clientInfo={"name": "permission-fixture", "version": "1"},
                      capabilities={"experimentalApi": True})
            await socket.send(json.dumps({"jsonrpc": "2.0", "method": "initialized", "params": {}}))
            yield rpc, receive, reply_to_request, events

    try:
        async with serve(handle, "127.0.0.1", 0,
                         process_request=build_ws_process_request(service, WebsocketAuthPolicy()),
                         process_response=build_ws_process_response()) as server:
            yield connect_client
    finally:
        await service.shutdown()


@asynccontextmanager
async def _permission_socket(workspace: Path, store: Path):
    async with _permission_server(workspace, store) as connect_client, connect_client() as client:
        yield client


def _items(payload):
    return [item for turn in payload["thread"].get("turns", []) for item in turn.get("items", [])]


@pytest.mark.asyncio
async def test_registered_permission_tool_round_trips_over_websocket_and_provider_fixture(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    requested_root = tmp_path / "isolated-extra-write"
    requested_root.mkdir()
    repository_path = tmp_path / "repository"
    final_text = "Permission approval round trip completed."
    follow_up_text = "Recovered permission history completed."
    runtime = AgentRuntime(metrics_file=tmp_path / "runtime" / "metrics.jsonl", enable_lease_heartbeat=False)
    monkeypatch.setattr("backend.agent.runtime.default_runtime", lambda: runtime)
    requests_seen = []

    async def respond(request, _reader, writer):
        assert request.method == "POST" and request.path == "/v1/responses"
        assert "authorization" not in request.headers
        requests_seen.append(request.body or {})
        if request.index == 1:
            await send_sse(writer, _provider_function_call(
                "permission-response-1", "permission-function-1", "permission-call-1", "request_permissions",
                {"reason": "Write the isolated fixture output", "permissions": {
                    "file_system": {"write": [str(requested_root)]},
                }},
            ))
        elif request.index == 2:
            await send_sse(writer, _provider_final("permission-response-2", final_text))
        elif request.index == 3:
            await send_sse(writer, _provider_final("permission-response-3", follow_up_text))
        else:
            raise AssertionError(f"unexpected provider request #{request.index}")

    try:
        async with http_endpoint(respond) as endpoint:
            settings.write_text(json.dumps({
                "projects": {str(workspace): {"trust_level": "trusted"}},
                "features": {"hooks": False, "memories": False, "request_permissions_tool": True},
                "agent": {"code_mode_only": False, "max_iterations": 4, "live_text_streaming": True},
                "model": "gpt-5.4", "model_provider": "permission_fixture",
                "model_providers": {"permission_fixture": {
                    "name": "Permission fixture", "base_url": endpoint.url + "/v1",
                    "wire_api": "responses", "requires_openai_auth": False,
                    "supports_websockets": False,
                }},
            }))
            async with _permission_socket(workspace, repository_path) as (rpc, receive, reply_to_request, events):
                started = await rpc("thread/start", cwd=str(workspace), modelProvider="permission_fixture",
                                    approvalPolicy="on-request", sandbox="workspace-write")
                thread_id = started["thread"]["id"]
                result = await rpc("turn/start", threadId=thread_id,
                                   input=[{"type": "text", "text": "Request the isolated write grant."}])
                turn_id = result["turn"]["id"]
                cursor = 0
                permission_request = None
                resolved = []
                completed_turn = None
                async with asyncio.timeout(30):
                    while completed_turn is None:
                        while cursor < len(events):
                            event = events[cursor]
                            cursor += 1
                            if event.get("method") == "item/permissions/requestApproval":
                                assert permission_request is None, "only the expected permission request is allowed"
                                permission_request = event
                                assert type(event["id"]) is int and event["id"] == 0
                                params = event["params"]
                                assert params["threadId"] == thread_id
                                assert params["turnId"] == turn_id
                                assert params["itemId"] == "permission-call-1"
                                assert params["reason"] == "Write the isolated fixture output"
                                assert requested_root.as_uri() in params["permissions"]["file_system"]["write"]
                                await reply_to_request(event, {
                                    "permissions": {"file_system": {"write": [requested_root.as_uri()]}},
                                    "scope": "turn",
                                })
                            elif event.get("method") == "serverRequest/resolved":
                                resolved.append(event.get("params", {}))
                            elif (event.get("method") == "turn/completed"
                                  and event.get("params", {}).get("turn", {}).get("id") == turn_id):
                                completed_turn = event["params"]["turn"]
                        if completed_turn is None:
                            await receive()

                assert completed_turn["status"] == "completed", {
                    "turn": completed_turn, "providerRequestCount": len(requests_seen), "events": events,
                }
                assert permission_request is not None
                assert len(requests_seen) == 2
                first_tools = requests_seen[0].get("tools", [])
                first_names = {tool.get("name") for tool in first_tools if isinstance(tool, dict)}
                assert "request_permissions" in first_names, first_names
                provider_results = [item for item in requests_seen[1].get("input", [])
                                    if isinstance(item, dict) and item.get("type") == "function_call_output"]
                assert [item.get("call_id") for item in provider_results] == ["permission-call-1"]
                permission_output = provider_results[0]
                permission_result = json.loads(permission_output["output"])
                assert permission_result["scope"] == "turn"
                assert permission_result["permissions"]["file_system"]["write"] == [requested_root.as_uri()]
                assert resolved == [{"threadId": thread_id, "requestId": permission_request["id"]}]
                assert completed_turn["status"] == "completed"
                approval_event_index = events.index(permission_request)
                resolved_event_index = next(index for index, event in enumerate(events)
                                            if event.get("method") == "serverRequest/resolved"
                                            and event.get("params", {}).get("requestId") == permission_request["id"])
                completion_event_index = next(index for index, event in enumerate(events)
                                              if event.get("method") == "turn/completed"
                                              and event.get("params", {}).get("turn", {}).get("id") == turn_id)
                assert approval_event_index < resolved_event_index < completion_event_index
                warm = await rpc("thread/read", threadId=thread_id, includeTurns=True)

            async with _permission_socket(workspace, repository_path) as (rpc, receive, _reply, events):
                resumed = await rpc("thread/resume", threadId=thread_id)
                cold = await rpc("thread/read", threadId=thread_id, includeTurns=True)
                follow_up = await rpc("turn/start", threadId=thread_id,
                                      input=[{"type": "text", "text": "Continue from recovered permission history."}])
                follow_up_turn_id = follow_up["turn"]["id"]
                async with asyncio.timeout(30):
                    while not any(event.get("method") == "turn/completed"
                                  and event.get("params", {}).get("turn", {}).get("id") == follow_up_turn_id
                                  for event in events):
                        await receive()
                finished = next(event["params"]["turn"] for event in events
                                if event.get("method") == "turn/completed"
                                and event["params"]["turn"]["id"] == follow_up_turn_id)
                assert finished["status"] == "completed"
                assert [(item["id"], item.get("phase"), item["text"]) for item in finished["items"]
                        if item["type"] == "agentMessage"] == [
                    ("permission-response-3-final", "final_answer", follow_up_text),
                ]
                assert not any(event.get("method") == "item/permissions/requestApproval" for event in events)
            warm_items = _items(warm)
            cold_items = _items(cold)
            resumed_items = _items(resumed)
            for restored_items in (warm_items, cold_items, resumed_items):
                assert [(item["id"], item.get("phase"), item["text"]) for item in restored_items
                        if item["type"] == "agentMessage"] == [
                    ("permission-response-2-final", "final_answer", final_text),
                ]
            assert len(requests_seen) == 3
            recovered_input = requests_seen[2].get("input", [])
            replay = [item for item in recovered_input
                      if item.get("call_id") == "permission-call-1" or item.get("role") == "assistant"]
            assert [item["type"] for item in replay] == ["function_call", "function_call_output", "message"]
            assert replay[0]["name"] == "request_permissions"
            assert json.loads(replay[1]["output"]) == permission_result
            assert (replay[2]["id"], replay[2]["phase"]) == ("permission-response-2-final", "final_answer")
            assert [part.get("text") for part in replay[2]["content"]] == [final_text]

            journal_owner = execution_journal_owner(
                "conversation", ConversationRepository(repository_path).store_instance_id(), thread_id,
            )
            journal = runtime.execution_journal(journal_owner)
            rows = [json.loads(line) for line in journal.path.read_text(encoding="utf-8").splitlines() if line]
            tool_rows = [row for row in rows if row.get("event_type") == "tool_use"]
            assert [(row["payload"]["tool_call"]["id"], row["payload"]["tool_call"]["name"]) for row in tool_rows] == [
                ("permission-call-1", "request_permissions"),
            ]
            result_rows = [row["payload"] for row in rows if row.get("event_type") == "tool_result"]
            assert [(row["tool_call_id"], row["status"], row["is_error"]) for row in result_rows] == [
                ("permission-call-1", "success", False),
            ]
            assert json.loads(result_rows[0]["model_content"]) == permission_result
    finally:
        runtime.close(release_lease=True)
