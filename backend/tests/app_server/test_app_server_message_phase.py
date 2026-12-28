"""Codex 37103d7f core/src/event_mapping.rs and v2/item.rs preserve assistant message phases."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path

import pytest
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve

from backend.app_server.__main__ import WebsocketAuthPolicy, build_ws_process_request, build_ws_process_response
from backend.app_server.protocol import JsonRpcSession, WebSocketServerTransport
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env


def _compaction_response():
    item = {"type": "compaction", "id": "fixture_compaction", "encrypted_content": "fixture-window"}
    response = {"id": "compact_fixture", "status": "completed", "output": [item],
                "usage": {"input_tokens": 41, "output_tokens": 7}}
    events = [
        {"type": "response.created", "response": {"id": response["id"], "status": "in_progress", "output": []}},
        {"type": "response.output_item.done", "output_index": 0, "item": item},
        {"type": "response.completed", "response": response},
    ]
    return [{**event, "sequence_number": index} for index, event in enumerate(events)]


def _responses(messages):
    response = {"id": "resp_fixture", "model": "gpt-5.4", "status": "in_progress", "output": []}
    events = [{"type": "response.created", "response": response}]
    output = []
    for index, (item_id, phase, text) in enumerate(messages):
        item = {"type": "message", "role": "assistant", "id": item_id, "status": "in_progress", "content": []}
        if phase:
            item["phase"] = phase
        events.append({"type": "response.output_item.added", "output_index": index, "item": item})
        for delta in ((text[:5], text[5:]) if text else ()):
            events.append({"type": "response.output_text.delta", "output_index": index,
                           "item_id": item_id, "content_index": 0, "delta": delta})
        output.append({**item, "status": "completed", "content": [{"type": "output_text", "text": text}]})
        events.append({"type": "response.output_item.done", "output_index": index, "item": output[-1]})
    events.append({"type": "response.completed", "response": {**response, "status": "completed", "output": output}})
    return [{**event, "sequence_number": index} for index, event in enumerate(events)]


@asynccontextmanager
async def _desktop_socket(workspace, store, *, mcp_apps=None, service=None):
    if service is None:
        service = AppServerService(repository=ConversationRepository(store), default_workspace=workspace, mcp_apps=mcp_apps)

    async def handle(connection):
        session = JsonRpcSession(WebSocketServerTransport(connection), on_disconnect=lambda: service.unbind(session))
        service.bind(session)
        await session.serve_forever()

    try:
        async with serve(handle, "127.0.0.1", 0,
                         process_request=build_ws_process_request(service, WebsocketAuthPolicy()),
                         process_response=build_ws_process_response()) as server:
            async with connect(f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}", proxy=None) as socket:
                events = []

                async def receive():
                    message = json.loads(await asyncio.wait_for(socket.recv(), 15))
                    events.append(message)
                    return message

                async def rpc(method, **params):
                    request_id = len(events) + 1
                    await socket.send(json.dumps({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}))
                    while (reply := await receive()).get("id") != request_id:
                        pass
                    assert "error" not in reply, reply.get("error")
                    return reply["result"]

                await rpc("initialize", clientInfo={"name": "fixture", "version": "1"}, capabilities={"experimentalApi": True})
                await socket.send(json.dumps({"jsonrpc": "2.0", "method": "initialized", "params": {}}))
                yield rpc, receive, events
    finally:
        await service.shutdown()


def _messages(items):
    return [(item["id"], item.get("phase"), item["text"]) for item in items if item["type"] == "agentMessage"]


def _write_phase_settings(settings, workspace, endpoint):
    settings.write_text(json.dumps({
        "projects": {str(workspace): {"trust_level": "trusted"}}, "features": {"hooks": False, "memories": False},
        "agent": {"code_mode_only": False, "max_iterations": 3, "live_text_streaming": True},
        "model": "gpt-5.4", "model_provider": "phase_fixture",
        "model_providers": {"phase_fixture": {"name": "Phase fixture", "base_url": endpoint.url + "/v1",
            "wire_api": "responses", "requires_openai_auth": False, "supports_websockets": False}},
    }))


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["final_answer", None])
async def test_output_item_done_precedes_response_usage_and_turn_completion(tmp_path, monkeypatch, phase):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    release = asyncio.Event()
    message = ("reply", phase, "Ready before response.completed")

    async def respond(request, reader, writer):
        assert request.path == "/v1/responses"
        frames = _responses([message])
        frames[-1]["response"]["usage"] = {"input_tokens": 20, "output_tokens": 3, "total_tokens": 23}
        writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n")
        for frame in frames:
            if frame["type"] == "response.completed":
                await release.wait()
            writer.write(("data: " + json.dumps(frame) + "\n\n").encode())
            await writer.drain()

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, tmp_path / "store") as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Check the item boundary."}])

            def completed():
                return _messages(e["params"]["item"] for e in events if e.get("method") == "item/completed")

            try:
                async with asyncio.timeout(5):
                    while not completed():
                        await receive()
                assert completed() == [message]
                assert not any(e.get("method") in {"thread/tokenUsage/updated", "account/rateLimits/updated", "turn/completed"}
                               for e in events)
            finally:
                release.set()
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            assert completed() == [message]
            updates = [e for e in events if e.get("method") in {"thread/tokenUsage/updated", "account/rateLimits/updated"}]
            assert [e["method"] for e in updates] == ["thread/tokenUsage/updated", "account/rateLimits/updated"]
            assert updates[0]["params"]["tokenUsage"]["last"]["totalTokens"] == 23
            saved = await rpc("thread/read", threadId=tid, includeTurns=True)
            assert _messages(saved["thread"]["turns"][0]["items"]) == [message]
        assert len(endpoint.requests) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("closed", [True, False])
async def test_incomplete_response_keeps_only_closed_items_and_waits_for_user_retry(tmp_path, monkeypatch, closed):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "store"
    first = ("first", "final_answer", "Partial answer received before truncation.")
    retry = ("second", "final_answer", "Retried by the user.")

    async def respond(request, reader, writer):
        frames = _responses([first if request.index == 1 else retry])
        terminal = frames[-1]
        terminal["response"]["usage"] = {"input_tokens": 20, "output_tokens": 3, "total_tokens": 23}
        if request.index == 1:
            terminal["type"] = "response.incomplete"
            terminal["response"].update(status="incomplete", incomplete_details={"reason": "max_output_tokens"})
            if not closed:
                assert frames.pop(-2)["type"] == "response.output_item.done"
                terminal["response"]["output"][0]["status"] = "incomplete"
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Initial question."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert len(endpoint.requests) == 1
            turn = end["params"]["turn"]
            assert turn["status"] == "failed"
            assert turn["error"] == {
                "message": "Incomplete response returned, reason: max_output_tokens",
                "codexErrorInfo": "other", "additionalDetails": None, "misalignment": None,
            }
            expected = [first] if closed else []
            assert _messages(e["params"]["item"] for e in events if e.get("method") == "item/completed") == expected
            updates = [e for e in events if e.get("method") in {"thread/tokenUsage/updated", "error", "thread/status/changed"}]
            active, usage, failed, error = updates
            assert active["params"]["status"]["type"] == "active"
            assert usage["params"]["tokenUsage"]["last"]["totalTokens"] == 0
            assert usage["params"]["tokenUsage"]["total"]["totalTokens"] == 23
            assert failed["params"]["status"] == {"type": "systemError"}
            assert error["params"]["error"] == turn["error"] and error["params"]["willRetry"] is False
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            cold = await rpc("thread/resume", threadId=tid)
            assert _messages(cold["thread"]["turns"][0]["items"]) == expected
            assert cold["thread"]["turns"][0]["status"] == "failed"
            assert cold["thread"]["turns"][0]["error"] == turn["error"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Please try again."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            assert _messages(e["params"]["item"] for e in events if e.get("method") == "item/completed") == [retry]
            assert len(endpoint.requests) == 2
            request = json.dumps(endpoint.requests[1].body["input"])
            assert request.count(first[2]) == int(closed)
            assert request.count("Please try again.") == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("termination,closed", [("response.failed", True), ("eof", True), ("eof", False)])
async def test_responses_retry_retains_closed_messages_and_only_counts_completed_usage(
    tmp_path, monkeypatch, termination, closed,
):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "store"
    first = ("before-error", "final_answer", "Initial stream text.")
    second = ("after-error", "final_answer", "Second attempt text.")
    follow_up = ("after-restart", "final_answer", "Acknowledged.")
    usage = {"input_tokens": 20, "output_tokens": 3, "total_tokens": 23}

    async def respond(request, reader, writer):
        frames = _responses([[first, second, follow_up][request.index - 1]])
        frames[-1]["response"]["usage"] = usage
        if request.index == 1:
            if not closed:
                assert frames.pop(-2)["type"] == "response.output_item.done"
            if termination == "eof":
                frames[-1]["type"] = "response.in_progress"
                frames[-1]["response"]["status"] = "in_progress"
            else:
                frames[-1]["type"] = "response.failed"
                frames[-1]["response"].update(status="failed", error={
                    "message": "Fixture stream failure", "type": "server_error", "code": "server_error",
                })
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            start = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Begin sampling."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed" and end["params"]["turn"]["error"] is None
            assert len(endpoint.requests) == 2
            assert json.dumps(endpoint.requests[1].body["input"]).count(first[2]) == int(closed)
            expected = [first, second] if closed else [second]
            assert _messages(e["params"]["item"] for e in events if e.get("method") == "item/completed") == expected
            signals = [e for e in events if e.get("method") in {
                "thread/tokenUsage/updated", "account/rateLimits/updated", "error", "thread/status/changed",
            }]
            assert [e["method"] for e in signals] == [
                "thread/status/changed", "account/rateLimits/updated", "error", "thread/tokenUsage/updated",
                "account/rateLimits/updated", "thread/status/changed",
            ]
            detail = "stream closed before response.completed" if termination == "eof" else "Fixture stream failure"
            assert signals[2]["params"] == {
                "threadId": tid, "turnId": start["turn"]["id"], "willRetry": True,
                "error": {"message": "Reconnecting... 1/5", "misalignment": None,
                          "codexErrorInfo": {"responseStreamDisconnected": {"httpStatusCode": None}},
                          "additionalDetails": f"stream disconnected before completion: {detail}"},
            }
            sample = signals[3]["params"]["tokenUsage"]
            assert sample["total"] == sample["last"] and sample["total"]["totalTokens"] == 23
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            [turn] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert turn["status"] == "completed" and turn["error"] is None
            assert _messages(turn["items"]) == expected
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Next question."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed" and len(endpoint.requests) == 3
            sent = json.dumps(endpoint.requests[2].body["input"])
            assert sent.count(first[2]) == int(closed) and sent.count(second[2]) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("closed", [True, False])
async def test_exhausted_stream_retry_keeps_completed_items_without_synthesizing_partial_answer(
    tmp_path, monkeypatch, closed,
):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "store"
    answers = [(f"answer-{n}", "final_answer", f"Attempt {n} text.") for n in (1, 2, 3)]
    expected = answers[:2] if closed else answers[:1]

    async def respond(request, reader, writer):
        frames = _responses([answers[request.index - 1]])
        if request.index < 3:
            frames.pop()
            if request.index == 2 and not closed:
                assert frames.pop()["type"] == "response.output_item.done"
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config["agent"]["stream_max_attempts"] = 1
        settings.write_text(json.dumps(config))
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Begin sampling."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert len(endpoint.requests) == 2
            signals = [e for e in events if e.get("method") in {
                "thread/tokenUsage/updated", "account/rateLimits/updated", "error", "thread/status/changed",
            }]
            assert [e["method"] for e in signals] == [
                "thread/status/changed", "account/rateLimits/updated", "error", "account/rateLimits/updated",
                "thread/status/changed", "error",
            ]
            assert signals[2]["params"]["willRetry"] is True
            assert signals[2]["params"]["error"]["message"] == "Reconnecting... 1/1"
            assert signals[4]["params"]["status"] == {"type": "systemError"}
            assert signals[5]["params"]["willRetry"] is False
            error = {"message": "stream disconnected before completion: stream closed before response.completed",
                     "codexErrorInfo": "other", "additionalDetails": None, "misalignment": None}
            assert signals[5]["params"]["error"] == end["params"]["turn"]["error"] == error
            assert end["params"]["turn"]["status"] == "failed"
            assert _messages(e["params"]["item"] for e in events if e.get("method") == "item/completed") == expected
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            [turn] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert turn["status"] == "failed" and turn["error"] == error
            assert _messages(turn["items"]) == expected
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Manual retry."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed" and len(endpoint.requests) == 3
            sent = [item for item in endpoint.requests[2].body["input"] if item.get("role") == "assistant"]
            assert [(i["id"], i["phase"], i["content"][0]["text"]) for i in sent] == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("progress_phase,answer_phase", [
    ("commentary", "final_answer"),
    ("partial_answer", "final_answer"),
    ("commentary", None),
    ("final_answer", "final_answer"),
])
async def test_responses_message_phase_through_socket_and_cold_history(tmp_path, monkeypatch, progress_phase, answer_phase):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "repository"
    messages = [("msg_progress", progress_phase, "Inspecting fixture."), ("msg_final", answer_phase, "Fixture checked.")]

    async def respond(request, reader, writer):
        assert (request.method, request.path) == ("POST", "/v1/responses")
        await send_sse(writer, _responses(messages))

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            result = await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", approvalPolicy="never")
            tid = result["thread"]["id"]
            started = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Check fixture."}])
            turn_id = started["turn"]["id"]
            async with asyncio.timeout(20):
                while not any(e.get("method") == "turn/completed" for e in events):
                    await receive()
            turn = next(e["params"]["turn"] for e in events if e.get("method") == "turn/completed")
            assert turn["id"] == turn_id and turn["status"] == "completed", turn
            assert started["turn"] == {
                "id": turn_id, "rootTurnId": turn_id, "status": "inProgress", "items": [],
                "itemsView": "notLoaded", "error": None, "startedAt": None, "completedAt": None, "durationMs": None,
            }
            [begin] = [e["params"]["turn"] for e in events if e.get("method") == "turn/started"]
            assert begin["startedAt"] == turn["startedAt"] > 0
            assert begin == {**started["turn"], "startedAt": turn["startedAt"]}
            assert turn["itemsView"] == "summary"
            assert _messages(turn["items"]) == messages[-1:]
            assert turn["items"] == [e["params"]["item"] for e in events if e.get("method") == "item/completed"
                                     and e["params"]["item"]["id"] == "msg_final"]
            live = {method: _messages(e["params"]["item"] for e in events if e.get("method") == method)
                    for method in ("item/started", "item/completed")}
            deltas = [(e["params"]["itemId"], e["params"]["delta"]) for e in events
                      if e.get("method") == "item/agentMessage/delta"]
            warm = await rpc("thread/read", threadId=tid, includeTurns=True)
            summary = await rpc("thread/turns/list", threadId=tid)
            exact = await rpc("thread/items/read", threadId=tid, turnId=turn_id,
                              itemIds=["msg_progress", "msg_final"])
        async with _desktop_socket(workspace, store) as (rpc, _, _):
            resumed = await rpc("thread/resume", threadId=tid, initialTurnsPage={})
            assert resumed["initialTurnsPage"] == summary
            assert summary["data"] == [{**turn, "items": [warm["thread"]["turns"][0]["items"][0], *turn["items"]]}]
            items = await rpc("thread/items/list", threadId=tid)
            turns = await rpc("thread/turns/list", threadId=tid, itemsView="full")
            timeline = await rpc("thread/timeline/list", threadId=tid)
            cold_exact = await rpc("thread/items/read", threadId=tid, turnId=turn_id,
                                   itemIds=["msg_progress", "msg_final"])
        assert len(endpoint.requests) == 1
        assert endpoint.requests[0].body["model"] == "gpt-5.4"
        history = {"item/completed": live["item/completed"],
                   "thread/read": _messages(warm["thread"]["turns"][0]["items"]),
                   "thread/resume": _messages(resumed["thread"]["turns"][0]["items"]),
                   "thread/items/list": _messages(row["item"] for row in items["data"]),
                   "thread/items/read": _messages(row["item"] for row in exact["data"]),
                   "cold thread/items/read": _messages(row["item"] for row in cold_exact["data"])}
        print(json.dumps({"thread": tid, "turn": turn_id, "provider": endpoint.url, "live": live, "deltas": deltas,
                          "history": history, "stored": ConversationRepository(store).get_conversation(tid).transcript[-1]}))
        assert live["item/started"] == [(item_id, phase, "") for item_id, phase, _ in messages]
        assert live["item/completed"] == messages
        for item_id, _, text in messages:
            assert "".join(delta for owner, delta in deltas if owner == item_id) == text
        for method, actual in history.items():
            assert actual == messages, method
        # thread_history.rs:732–781 ties timing to each item ID across pages.
        completed = [e["params"]["item"] for e in events if e.get("method") == "item/completed"
                     and e["params"]["item"]["type"] == "agentMessage"]
        assert all(0 < item["startedAtMs"] <= item["completedAtMs"] for item in completed)
        for method, page in {
            "thread/read": warm["thread"]["turns"][0]["items"],
            "thread/resume": resumed["thread"]["turns"][0]["items"],
            "thread/turns/list": turns["data"][0]["items"],
            "thread/timeline/list": [row["item"] for row in timeline["data"] if row["type"] == "item"],
            "thread/items/list": [row["item"] for row in items["data"]],
            "thread/items/read": [row["item"] for row in exact["data"]],
            "cold thread/items/read": [row["item"] for row in cold_exact["data"]],
        }.items():
            assert [item for item in page if item["type"] == "agentMessage"] == completed, method
        for row in items["data"]:
            assert row["turnId"] == turn_id
            for field in ("startedAtMs", "completedAtMs"):
                assert row[field] == row["item"][field]
        assert exact == cold_exact == {"data": [row for row in items["data"] if row["item"]["type"] == "agentMessage"]}
        stored = ConversationRepository(store).get_conversation(tid).transcript[-1]
        assert stored["content"] == messages[-1][2]
        assert stored["timestamp"] == completed[0]["startedAtMs"]


def test_incomplete_and_async_text_blocks_do_not_borrow_assistant_row_times():
    from backend.app_server.service import _transcript_to_turns_with_entries
    from backend.conversations.public_projection import project_public_transcript_message

    question = {"id": "continue", "question": "Proceed?"}
    message = project_public_transcript_message({
        "role": "assistant", "id": "carrier", "turn_id": "turn", "timestamp": 1700000000000,
        "completed_at": 1700000000200, "terminal_status": "interrupted", "content": "",
        "blocks": [
            {"type": "text", "itemId": "async", "delivery": "async", "questions": [question],
             "content": "Proceed?", "startedAtMs": None, "completedAtMs": 1700000000050},
            {"type": "text", "itemId": "partial", "content": "Partial", "status": "partial",
             "startedAtMs": 1700000000100, "completedAtMs": None},
            {"type": "text", "itemId": "legacy", "content": "Legacy", "status": "partial",
             "startedAtMs": -1, "completedAtMs": 0},
        ],
    })
    [turn], entries = _transcript_to_turns_with_entries([message])
    assert turn["items"] == [row["item"] for row in entries]
    assert turn["items"][0]["questions"] == [question] and turn["items"][0]["delivery"] == "async"
    for row, (start, end) in zip(entries, [(None, 1700000000050), (1700000000100, None), (None, None)], strict=True):
        assert row["startedAtMs"] == row["item"]["startedAtMs"] == start
        assert row["completedAtMs"] == row["item"]["completedAtMs"] == end


@pytest.mark.asyncio
async def test_message_phase_compaction_cold_resume_and_followup_request(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "repository"
    first_messages = [("compact_progress", "commentary", "Before compaction."),
                      ("compact_final", "final_answer", "Answer before compaction.")]
    followup_messages = [("compact_followup", "final_answer", "Answer after compaction.")]
    compact_request = asyncio.Event()
    release_compact = asyncio.Event()

    async def respond(request, reader, writer):
        assert (request.method, request.path) == ("POST", "/v1/responses")
        body = request.body or {}
        if any(isinstance(item, dict) and item.get("type") == "compaction_trigger"
               for item in body.get("input", [])):
            compact_request.set()
            await asyncio.wait_for(release_compact.wait(), timeout=10)
            await send_sse(writer, _compaction_response())
            return
        if "fixture-window" in json.dumps(body.get("input", []), ensure_ascii=False):
            await send_sse(writer, _responses(followup_messages))
            return
        await send_sse(writer, _responses(first_messages))

    from backend.agent.execution_journal import execution_journal_owner
    from backend.agent.runtime import AgentRuntime

    runtime = AgentRuntime(metrics_file=tmp_path / "runtime" / "metrics.jsonl", enable_lease_heartbeat=False)
    monkeypatch.setattr("backend.agent.runtime.default_runtime", lambda: runtime)
    try:
        async with http_endpoint(respond) as endpoint:
            settings.write_text(json.dumps({
                "projects": {str(workspace): {"trust_level": "trusted"}},
                "features": {"hooks": False, "memories": False},
                "agent": {"code_mode_only": False, "max_iterations": 3, "live_text_streaming": True},
                "model": "gpt-5.4", "model_provider": "phase_fixture",
                "model_providers": {"phase_fixture": {
                    "name": "Phase fixture", "base_url": endpoint.url + "/v1",
                    "wire_api": "responses", "requires_openai_auth": False, "supports_websockets": False,
                    "capabilities": {"remote_compaction": "v2"},
                }},
            }))
            async with _desktop_socket(workspace, store) as (rpc, receive, events):
                started = await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                                    approvalPolicy="never")
                tid = started["thread"]["id"]
                first = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Compact this fixture."}])
                first_turn_id = first["turn"]["id"]
                async with asyncio.timeout(20):
                    while not any(e.get("method") == "turn/completed" and
                                   e.get("params", {}).get("turn", {}).get("id") == first_turn_id
                                   for e in events):
                        await receive()
                before_compact = await rpc("thread/read", threadId=tid, includeTurns=True)
                exact_before_compact = await rpc("thread/items/read", threadId=tid, turnId=first_turn_id,
                                                 itemIds=["compact_progress", "compact_final"])
                before = len(events)
                pending = asyncio.create_task(rpc("thread/compact/start", threadId=tid, cwd=str(workspace)))
                try:
                    async with asyncio.timeout(8):
                        await compact_request.wait()
                        compacted = await pending
                    assert compacted == {}
                    assert events[before]["result"] == {}
                    assert not any(e.get("method") == "turn/completed" for e in events[before:])
                finally:
                    release_compact.set()
                    await asyncio.gather(pending, return_exceptions=True)
                async with asyncio.timeout(20):
                    while not any(e.get("method") == "turn/completed" for e in events[before:]):
                        await receive()
                compact_turns = [e["params"]["turn"] for e in events[before:]
                                 if e.get("method") in {"turn/started", "turn/completed"}]
                assert [t["status"] for t in compact_turns] == ["inProgress", "completed"]
                assert all(t["itemsView"] == "notLoaded" and t["items"] == [] for t in compact_turns)
                assert compact_turns[0]["id"] == compact_turns[1]["id"]
                compact_events = [
                    {
                        "method": event.get("method"),
                        "type": event.get("params", {}).get("item", {}).get("type"),
                        "itemId": event.get("params", {}).get("item", {}).get("id"),
                        "turnId": event.get("params", {}).get("turn", {}).get("id")
                        or event.get("params", {}).get("turnId"),
                        "status": event.get("params", {}).get("turn", {}).get("status"),
                    }
                    for event in events
                    if event.get("method") in {"item/started", "item/completed", "thread/compacted", "turn/completed"}
                    and (str(event.get("params", {}).get("turn", {}).get("id") or "").startswith("compact_")
                         or str(event.get("params", {}).get("turnId") or "").startswith("compact_"))
                ]
                after_compact = await rpc("thread/read", threadId=tid, includeTurns=True)

            async with _desktop_socket(workspace, store) as (rpc, receive, events):
                resumed = await rpc("thread/resume", threadId=tid)
                cold_items = await rpc("thread/items/list", threadId=tid)
                cold_exact = await rpc("thread/items/read", threadId=tid, turnId=first_turn_id,
                                       itemIds=["compact_progress", "compact_final"])
                followup = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Continue after compaction."}])
                followup_turn_id = followup["turn"]["id"]
                async with asyncio.timeout(20):
                    while not any(e.get("method") == "turn/completed" and
                                   e.get("params", {}).get("turn", {}).get("id") == followup_turn_id
                                   for e in events):
                        await receive()
                followup_read = await rpc("thread/read", threadId=tid, includeTurns=True)

        def history_messages(payload):
            return _messages(item for turn in payload["thread"]["turns"] for item in turn["items"])

        journal_owner = execution_journal_owner(
            "conversation", ConversationRepository(store).store_instance_id(), tid,
        )
        journal = runtime.execution_journal(journal_owner)
        journal_rows = [json.loads(line) for line in journal.path.read_text().splitlines() if line]
        journal_messages = [
            {
                "itemId": row["payload"].get("item_id"),
                "source": row["payload"].get("source"),
                "phase": row["payload"].get("phase"),
                "status": row["payload"].get("status"),
                "content": row["payload"].get("content"),
            }
            for row in journal_rows
            if row.get("event_type") == "progress" and row.get("payload", {}).get("kind") == "assistant_message"
            and row["payload"].get("item_id") in {"compact_progress", "compact_final"}
        ]
        request_summaries = []
        for request in endpoint.requests:
            input_items = request.body.get("input", []) if isinstance(request.body, dict) else []
            request_summaries.append({
                "index": request.index,
                "path": request.path,
                "hasCompactionTrigger": any(isinstance(item, dict) and item.get("type") == "compaction_trigger"
                                             for item in input_items),
                "inputTypes": [item.get("type") for item in input_items if isinstance(item, dict)],
                "assistantItems": [
                    {"id": item.get("id"), "phase": item.get("phase"),
                     "contentTypes": [part.get("type") for part in item.get("content", []) if isinstance(part, dict)]}
                    for item in input_items
                    if isinstance(item, dict) and item.get("type") == "message" and item.get("role") == "assistant"
                ],
                "containsBeforeAnswer": "Answer before compaction." in json.dumps(input_items, ensure_ascii=False),
                "containsCompactionWindow": "fixture-window" in json.dumps(input_items, ensure_ascii=False),
            })
        receipt = {
            "threadId": tid,
            "firstTurnId": first_turn_id,
            "compaction": compacted,
            "compactionEvents": compact_events,
            "providerRequests": request_summaries,
            "beforeCompact": history_messages(before_compact),
            "afterCompact": history_messages(after_compact),
            "coldResume": history_messages(resumed),
            "coldItems": _messages(row["item"] for row in cold_items["data"]),
            "itemsReadBeforeCompact": _messages(row["item"] for row in exact_before_compact["data"]),
            "coldItemsRead": _messages(row["item"] for row in cold_exact["data"]),
            "followup": history_messages(followup_read),
            "journalMessages": journal_messages,
        }
        receipt_path = os.environ.get("MINICODE_HARNESS_RECEIPT")
        if receipt_path:
            path = Path(receipt_path)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps(receipt, ensure_ascii=False))

        assert len(endpoint.requests) == 3, request_summaries
        assert request_summaries[0]["hasCompactionTrigger"] is False
        assert request_summaries[1]["hasCompactionTrigger"] is True
        assert request_summaries[1]["assistantItems"] == [
            {"id": item_id, "phase": phase, "contentTypes": ["output_text"]}
            for item_id, phase, _ in first_messages
        ]
        assert request_summaries[1]["containsBeforeAnswer"] is True
        assert request_summaries[2]["hasCompactionTrigger"] is False
        assert request_summaries[2]["containsCompactionWindow"] is True
        assert request_summaries[2]["containsBeforeAnswer"] is False
        assert request_summaries[2]["assistantItems"] == []
        assert [event["method"] for event in compact_events] == [
            "item/started", "item/completed", "thread/compacted", "turn/completed",
        ]
        assert compact_events[0]["itemId"] == compact_events[1]["itemId"]
        assert compact_events[0]["itemId"] != compact_turns[0]["id"]
        assert {e["turnId"] for e in compact_events} == {compact_turns[0]["id"]}
        assert any(event["method"] == "item/started" and event["type"] == "contextCompaction"
                   for event in compact_events), compact_events
        assert any(event["method"] == "item/completed" and event["type"] == "contextCompaction"
                   for event in compact_events), compact_events
        assert any(event["method"] == "thread/compacted" for event in compact_events), compact_events
        assert any(event["method"] == "turn/completed" and event["status"] == "completed"
                   for event in compact_events), compact_events
        assert history_messages(before_compact) == first_messages
        assert _messages(row["item"] for row in exact_before_compact["data"]) == first_messages
        assert history_messages(after_compact) == first_messages
        assert history_messages(resumed) == first_messages
        assert history_messages(followup_read)[-1:] == followup_messages
        assert _messages(row["item"] for row in cold_items["data"]) == first_messages
        assert _messages(row["item"] for row in cold_exact["data"]) == first_messages
        assert [message for message in journal_messages if message["status"] == "completed"] == [
            {"itemId": "compact_progress", "source": "commentary", "phase": "commentary",
             "status": "completed", "content": "Before compaction."},
            {"itemId": "compact_final", "source": "model_final", "phase": "final_answer",
             "status": "completed", "content": "Answer before compaction."},
        ]
    finally:
        runtime.close(release_lease=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("fallback", [False, True], ids=["intact-snapshot", "transcript-fallback"])
async def test_completed_empty_provider_message_survives_live_and_cold_v2_history(tmp_path, monkeypatch, fallback):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "repository"
    messages = [
        ("msg_empty_commentary", "commentary", ""),
        ("msg_visible_final", "final_answer", "Visible answer."),
    ]
    recovered_input = []

    async def respond(request, reader, writer):
        assert (request.method, request.path) == ("POST", "/v1/responses")
        if request.index == 1:
            await send_sse(writer, _responses(messages))
            return
        assert request.index == 2, request.index
        recovered_input.extend(request.body.get("input", []))
        await send_sse(writer, _responses([("msg_followup", "final_answer", "Recovered answer.")]))

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            started = await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                                approvalPolicy="never")
            thread_id = started["thread"]["id"]
            turn = await rpc("turn/start", threadId=thread_id,
                             input=[{"type": "text", "text": "Preserve the empty provider item."}])
            turn_id = turn["turn"]["id"]
            async with asyncio.timeout(20):
                while not any(event.get("method") == "turn/completed"
                              and event.get("params", {}).get("turn", {}).get("id") == turn_id
                              for event in events):
                    await receive()
            live_items = [
                (event["method"], event["params"].get("item", {}).get("id"),
                 event["params"].get("item", {}).get("phase"))
                for event in events
                if event.get("method") in {"item/started", "item/completed"}
                and event.get("params", {}).get("item", {}).get("type") == "agentMessage"
            ]
            warm = await rpc("thread/read", threadId=thread_id, includeTurns=True)
        # Exercise the production transcript fallback used when a restored
        # checkpoint has no usable history, without altering persisted transcript.
        repository = ConversationRepository(store)
        record = repository.get_conversation(thread_id)
        assert record is not None
        assert record.context_snapshot["history"]
        if fallback:
            repository.save_context_snapshot(thread_id, {**record.context_snapshot, "history": []})
        restored_record = repository.get_conversation(thread_id)
        assert restored_record is not None
        fallback_snapshot_history_empty = restored_record.context_snapshot["history"] == []
        assert fallback_snapshot_history_empty is fallback
        async with _desktop_socket(workspace, store) as (rpc, _receive, _events):
            resumed = await rpc("thread/resume", threadId=thread_id)
            cold = await rpc("thread/read", threadId=thread_id, includeTurns=True)
            listed = await rpc("thread/items/list", threadId=thread_id)
            follow_up = await rpc(
                "turn/start", threadId=thread_id,
                input=[{"type": "text", "text": "Continue after cold history recovery."}],
            )
            follow_up_turn_id = follow_up["turn"]["id"]
            async with asyncio.timeout(20):
                while not any(
                    event.get("method") == "turn/completed"
                    and event.get("params", {}).get("turn", {}).get("id") == follow_up_turn_id
                    for event in _events
                ):
                    await _receive()
            follow_up_completed = next(
                event["params"]["turn"]
                for event in _events
                if event.get("method") == "turn/completed"
                and event.get("params", {}).get("turn", {}).get("id") == follow_up_turn_id
            )

    def history_messages(payload):
        return _messages(item for item_turn in payload["thread"]["turns"] for item in item_turn["items"])

    expected = messages
    cold_listed = _messages(row["item"] for row in listed["data"])
    stored = ConversationRepository(store).get_conversation(thread_id).transcript
    replayed_assistant_items = [
        item for item in recovered_input
        if isinstance(item, dict) and item.get("type") == "message" and item.get("role") == "assistant"
    ]
    stored_blocks = [block for message in stored if message.get("role") == "assistant"
                     for block in message.get("blocks", []) if block.get("type") == "text"]
    receipt = {
        "threadId": thread_id,
        "turnId": turn_id,
        "followUpTurnId": follow_up_turn_id,
        "fallbackSnapshotHistoryEmpty": fallback_snapshot_history_empty,
        "providerRequestCount": len(endpoint.requests),
        "liveItems": live_items,
        "warmHistory": history_messages(warm),
        "resumedHistory": history_messages(resumed),
        "coldHistory": history_messages(cold),
        "coldItemsList": cold_listed,
        "followUpStatus": follow_up_completed.get("status"),
        "followUpProviderAssistantItems": replayed_assistant_items,
        "storedBlocks": stored_blocks,
    }
    assert len(endpoint.requests) == 2
    assert [(item["id"], item.get("phase")) for item in replayed_assistant_items] == [
        (item_id, phase) for item_id, phase, _ in messages
    ]
    assert any(
        item.get("type") == "message"
        and item.get("role") == "assistant"
        and item.get("id") == "msg_empty_commentary"
        and item.get("phase") == "commentary"
        and item.get("content") == ([] if fallback else [{"type": "output_text", "text": ""}])
        for item in replayed_assistant_items
    ), replayed_assistant_items
    assert any(
        item.get("type") == "message"
        and any(part.get("text") == "Visible answer."
                for part in item.get("content", []) if isinstance(part, dict))
        and item.get("id") == "msg_visible_final"
        and item.get("phase") == "final_answer"
        for item in replayed_assistant_items
    ), replayed_assistant_items
    assert live_items == [
        ("item/started", "msg_empty_commentary", "commentary"),
        ("item/completed", "msg_empty_commentary", "commentary"),
        ("item/started", "msg_visible_final", "final_answer"),
        ("item/completed", "msg_visible_final", "final_answer"),
    ]
    assert history_messages(warm) == expected
    assert history_messages(resumed) == expected
    assert history_messages(cold) == expected
    assert cold_listed == expected
    assert follow_up_completed.get("status") == "completed", follow_up_completed
    assert any(block.get("itemId") == "msg_empty_commentary" and block.get("content") == ""
               for block in stored_blocks)
    receipt_path = os.environ.get("MINICODE_EMPTY_HISTORY_RECEIPT")
    if receipt_path:
        path = Path(receipt_path)
        if not fallback:
            path = path.with_stem(path.stem + "-intact")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(receipt, ensure_ascii=False))


@pytest.mark.asyncio
async def test_empty_final_fails_without_losing_the_completed_provider_item(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "repository"
    empty_final = [("empty-final", "final_answer", "")]
    frames = _responses(empty_final)
    frames[-1]["response"]["output"][0]["content"] = []

    async def respond(request, _reader, writer):
        assert (request.method, request.path) == ("POST", "/v1/responses")
        assert request.index in (1, 2)
        await send_sse(writer, frames if request.index == 1 else _responses([("next", "final_answer", "Next answer.")]))

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        for first in (True, False):
            async with _desktop_socket(workspace, store) as (rpc, receive, events):
                if first:
                    thread = await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", approvalPolicy="never")
                    thread_id = thread["thread"]["id"]
                else:
                    resumed = await rpc("thread/resume", threadId=thread_id)
                    assert _messages(resumed["thread"]["turns"][0]["items"]) == empty_final
                result = await rpc("turn/start", threadId=thread_id, input=[{"type": "text", "text": "Continue."}])
                turn_id = result["turn"]["id"]
                async with asyncio.timeout(20):
                    while not (completed := [event["params"]["turn"] for event in events
                                             if event.get("method") == "turn/completed"
                                             and event["params"]["turn"]["id"] == turn_id]):
                        await receive()
                assert completed[0]["status"] == ("failed" if first else "completed")
                if first:
                    assert completed[0]["itemsView"] == "notLoaded" and completed[0]["items"] == []
                    assert _messages(e["params"]["item"] for e in events if e.get("method") == "item/completed") == empty_final
                    warm = await rpc("thread/read", threadId=thread_id, includeTurns=True)
                    assert _messages(warm["thread"]["turns"][0]["items"]) == empty_final
                    assert not any(event.get("method") == "item/agentMessage/delta" for event in events)
                    assert ConversationRepository(store).get_conversation(thread_id).transcript[-1]["content"] == ""
        assert len(endpoint.requests) == 2
        assert [item for item in endpoint.requests[1].body["input"] if item.get("role") == "assistant"] == [
            {"id": "empty-final", "type": "message", "role": "assistant", "phase": "final_answer",
             "status": "completed", "content": []},
        ]
