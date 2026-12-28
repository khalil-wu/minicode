"""Codex 37103d7f responses_retry.rs and responses_websocket.rs on real sockets."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import socket
from types import SimpleNamespace
from uuid import UUID

import pytest
import uvicorn
from starlette.applications import Starlette
from starlette.responses import Response
from starlette.routing import Route, WebSocketRoute
from websockets.asyncio.server import serve

from backend.tests.app_server.test_app_server_additional_context import _install_prompt_hook
from backend.tests.app_server.test_app_server_message_phase import (
    _desktop_socket, _messages, _responses, _write_phase_settings,
)
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
from backend.tests.app_server.test_app_server_provider_permission_tool_chain import (
    _permission_socket, _provider_final, _provider_function_call,
)


def _write_websocket_settings(settings, workspace, port):
    _write_phase_settings(settings, workspace, SimpleNamespace(url=f"http://127.0.0.1:{port}"))
    config = json.loads(settings.read_text())
    config["model_providers"]["phase_fixture"]["supports_websockets"] = True
    config["agent"]["stream_max_attempts"] = 2
    settings.write_text(json.dumps(config))


async def _run_turn(rpc, receive, tid, text="Begin sampling.", **params):
    result = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": text}], **params)
    while (end := await receive()).get("method") != "turn/completed":
        pass
    assert end["params"]["turn"]["id"] == result["turn"]["id"]
    return end["params"]["turn"]


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["ready", "rejected", "unload"])
async def test_idle_thread_prewarm_before_user_input_and_warm_resume(tmp_path, monkeypatch, outcome):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    started, release = asyncio.Event(), asyncio.Event()
    requests, sockets = [], []

    async def respond(socket):
        sockets.append(socket)
        async for raw in socket:
            body = json.loads(raw)
            requests.append(body)
            if body.get("generate") is False:
                started.set()
                if outcome == "unload":
                    await socket.wait_closed()
                    return
                await release.wait()
                if outcome == "rejected":
                    await socket.send(json.dumps({"type": "response.failed", "response": {
                        "id": "warmup", "status": "failed", "error": {"code": "server_error", "message": "rejected"},
                    }}))
                else:
                    await socket.send(json.dumps({"type": "response.completed", "response": {
                        "id": "warmup", "status": "completed", "output": [],
                    }}))
                continue
            for frame in _provider_final("real", "Done."):
                await socket.send(json.dumps(frame))

    async with serve(respond, "127.0.0.1", 0) as server:
        _write_websocket_settings(settings, workspace, server.sockets[0].getsockname()[1])
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            try:
                await asyncio.wait_for(started.wait(), 5)
                assert len(requests) == len(sockets) == 1 and requests[0]["generate"] is False
                assert not any(e.get("method") in {"turn/started", "turn/completed", "thread/tokenUsage/updated"}
                               for e in events)
                if outcome == "unload":
                    await rpc("thread/archive", threadId=tid)
                    await asyncio.wait_for(sockets[0].wait_closed(), 3)
                    return
                assert (await rpc("thread/resume", threadId=tid))["thread"]["turns"] == []
                await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "First question."}])
                # tasks/regular.rs emits turn/started before consuming the
                # pending prefix. The provider must not hold up that event.
                async with asyncio.timeout(3):
                    while not any(e.get("method") == "turn/started" for e in events):
                        await receive()
                assert len(requests) == 1
            finally:
                release.set()
            while (done := await receive()).get("method") != "turn/completed":
                pass
            assert done["params"]["turn"]["status"] == "completed"
            warmup, actual = requests
            assert "generate" not in actual and "First question." in str(actual["input"])
            assert actual.get("previous_response_id") == ("warmup" if outcome == "ready" else None)
            assert len(sockets) == (1 if outcome == "ready" else 2)
            assert not [e for e in events if e.get("method") in {"error", "warning"}]
        await asyncio.wait_for(asyncio.gather(*(socket.wait_closed() for socket in sockets)), 3)


@pytest.mark.asyncio
@pytest.mark.parametrize("hook", [None, "completed", "blocked"])
async def test_interrupt_pending_prewarm_records_only_admitted_input(tmp_path, monkeypatch, hook):
    # tasks/regular.rs::run consumes initial input even on Cancelled. No
    # generation or initial world-state injection belongs to that first turn.
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    (workspace / "AGENTS.md").write_text("Project instructions after interruption.")
    started = asyncio.Event()
    requests, sockets = [], []

    async def respond(socket):
        sockets.append(socket)
        async for raw in socket:
            body = json.loads(raw)
            requests.append(body)
            if body.get("generate") is False:
                started.set()
                await socket.wait_closed()
                return
            for frame in _provider_final("real", "Done."):
                await socket.send(json.dumps(frame))

    accepted = hook != "blocked"
    prompt = "First prompt." if accepted else "blocked first prompt."
    async with serve(respond, "127.0.0.1", 0) as server:
        _write_websocket_settings(settings, workspace, server.sockets[0].getsockname()[1])
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            if hook:
                await _install_prompt_hook(settings, workspace, rpc, inspect_transcript=True)
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            await asyncio.wait_for(started.wait(), 5)
            first = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": prompt}],
                clientUserMessageId="client-first", additionalContext={
                    "guide": {"kind": "application", "value": "Private guidance."},
                    "external": {"kind": "untrusted", "value": "Private external text."},
                })
            while not any(e.get("method") == "turn/started" for e in events):
                await receive()
            await rpc("turn/interrupt", threadId=tid, turnId=first["turn"]["id"])
            while not any(e.get("method") == "turn/completed" for e in events):
                await receive()
            await asyncio.wait_for(sockets[0].wait_closed(), 3)
            assert len(requests) == 1
            observed = [e for e in events if (e.get("method") or "").startswith(("turn/", "hook/", "item/"))]
            assert [e["method"] for e in observed] == ["turn/started",
                *(["hook/started", "hook/completed"] if hook else []),
                *(["item/started", "item/completed"] if accepted else []), "turn/completed"]
            if hook:
                assert observed[2]["params"]["run"]["status"] == hook
            assert observed[-1]["params"]["turn"]["status"] == "interrupted"
            [saved] = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"]
            assert saved["status"] == "interrupted" and saved["id"] == first["turn"]["id"]
            assert saved["items"] == ([observed[-2]["params"]["item"]] if accepted else [])
            if accepted:
                assert saved["items"][0]["clientId"] == "client-first"
            assert (await _run_turn(rpc, receive, tid, "Next prompt."))["status"] == "completed"
            if hook:
                before, after = [json.loads(line) for line in (workspace / "submit.events").read_text().splitlines()]
                assert before["path"] == after["path"] and before["rows"]
                assert prompt not in str(before) and "Private guidance." not in str(before)
                assert (prompt in str(after)) is accepted and ("Private guidance." in str(after)) is accepted
                assert "<turn_aborted>" in str(after) and "Next prompt." not in str(after)
            warmup, actual = requests
            assert warmup["generate"] is False and len(sockets) == 2
            assert "generate" not in actual and "previous_response_id" not in actual
            items = actual["input"]
            expected = ["Private external text.", "Private guidance.", prompt]
            if not accepted:
                assert all(value not in str(items) for value in expected)
                expected = []
            expected += ["<turn_aborted>", "Project instructions after interruption.", "Next prompt."]
            for value in expected:
                assert str(items).count(value) == 1
            assert [value for item in items for value in expected if value in str(item)] == expected
            for item in items[1:len(expected) - 1]:
                assert UUID(item["id"][4:]).version == 7
        async with _desktop_socket(workspace, store) as (rpc, _, _events):
            await rpc("thread/resume", threadId=tid)
            assert (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"][0] == saved


@pytest.mark.asyncio
async def test_thread_warmup_only_sends_base_instructions_even_on_cold_resume(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    (workspace / "AGENTS.md").write_text("PRIVATE_PROJECT_RULE")
    base = "Keep trailing whitespace.  \r\n"
    received = []

    async def respond(socket):
        async for raw in socket:
            body = json.loads(raw)
            received.append(body)
            if body.get("generate") is False:
                await socket.send(json.dumps({"type": "response.completed", "response": {
                    "id": "warmup", "status": "completed", "output": [],
                }}))
                continue
            for frame in _provider_final(f"resp_{len(received)}", "Private answer."):
                await socket.send(json.dumps(frame))

    async with serve(respond, "127.0.0.1", 0) as server:
        _write_websocket_settings(settings, workspace, server.sockets[0].getsockname()[1])
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             baseInstructions=base, developerInstructions="PRIVATE_DEVELOPER"))["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid, "Private question."))["status"] == "completed"
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            await rpc("thread/resume", threadId=tid)
            assert (await _run_turn(rpc, receive, tid, "Continue."))["status"] == "completed"
        first, generation, cold, resumed = received
        for warm, actual in ((first, generation), (cold, resumed)):
            assert warm["generate"] is False and warm["tools"] == actual["tools"]
            assert warm["client_metadata"]["turn_id"] == ""
            metadata = json.loads(warm["client_metadata"]["x-codex-turn-metadata"])
            assert metadata["request_kind"] == "prewarm" and metadata["turn_id"] == ""
            [item] = warm["input"]
            assert item["role"] == "developer" and item["content"] == [{"type": "input_text", "text": base}]
            assert actual["previous_response_id"] == "warmup" and actual["client_metadata"]["turn_id"]
            assert all(text in str(actual["input"]) for text in ("PRIVATE_DEVELOPER", "PRIVATE_PROJECT_RULE", "Private question."))
        assert "Private answer." in str(resumed["input"]) and "Continue." in str(resumed["input"])


@pytest.mark.asyncio
@pytest.mark.parametrize("with_commentary", [True, False])
async def test_tool_results_and_closed_items_survive_disconnect_without_extra_user_input(
    tmp_path, monkeypatch, with_commentary,
):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "store"
    spec = {"name": "audit_echo", "description": "Echo the fixture input", "inputSchema": {
        "type": "object", "properties": {"input": {"type": "string"}}, "required": ["input"],
    }}
    requests, warmups = [], []

    async def respond(ws):
        async for raw in ws:
            body = json.loads(raw)
            if body.get("generate") is False:
                warmups.append(body)
                await ws.send(json.dumps({"type": "response.completed", "response": {
                    "id": "warmup", "status": "completed", "output": [],
                }}))
                continue
            requests.append(body)
            n = len(requests)
            if n > 2:
                for frame in _provider_final(f"resp_{n}", "Recovered."):
                    await ws.send(json.dumps(frame))
                continue
            call = _provider_function_call(f"resp_{n}", f"fc_{n}", f"call_{n}", "audit_echo", {"input": str(n)})
            frames = [call[0]]
            if with_commentary:
                frames += _responses([(f"comment_{n}", "commentary", f"Before tool {n}.")])[1:-1]
            frames.extend({**e, "output_index": int(with_commentary)} for e in call[1:-1])
            delta = _responses([(f"draft_{n}", "commentary", "Unfinished draft.")])
            frames.extend({**e, "output_index": int(with_commentary) + 1} for e in delta[1:-2])
            for index, frame in enumerate(frames):
                await ws.send(json.dumps({**frame, "sequence_number": index}))
            await ws.close()
            return

    async with serve(respond, "127.0.0.1", 0) as server:
        _write_websocket_settings(settings, workspace, server.sockets[0].getsockname()[1])
        async with _permission_socket(workspace, store) as (rpc, receive, answer, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             dynamicTools=[spec]))["thread"]["id"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Check the tool results."}])
            calls = []
            while (entry := await receive()).get("method") != "turn/completed":
                if entry.get("method") == "item/tool/call":
                    assert type(entry["id"]) is int and entry["id"] == len(calls)
                    calls.append(entry["params"]["callId"])
                    await answer(entry, {"success": True, "contentItems": [
                        {"type": "inputText", "text": f"Result {entry['params']['arguments']['input']}"},
                    ]})
            assert entry["params"]["turn"]["status"] == "completed"
            assert calls == ["call_1", "call_2"] and len(requests) == 3
            errors = [e["params"]["error"]["message"] for e in events if e.get("method") == "error"]
            assert errors == ["Reconnecting... 2/2"]
            expected_items = []
            output_ids = []
            for n, request in enumerate(requests[1:], 1):
                if with_commentary:
                    expected_items.append(("message", f"comment_{n}", None))
                items = request["input"]
                output_id = items[-1]["id"]
                assert output_id.startswith("fco_") and UUID(output_id[4:]).version == 7
                assert output_id not in output_ids
                output_ids.append(output_id)
                expected_items += [("function_call", f"fc_{n}", f"call_{n}"), ("function_call_output", output_id, f"call_{n}")]
                begin = next(i for i, obj in enumerate(items) if "Check the tool results." in str(obj))
                assert [(i["type"], i.get("id"), i.get("call_id")) for i in items[begin + 1:]] == expected_items
                assert items[-1]["output"] == f"Result {n}"
        async with _desktop_socket(workspace, store) as (rpc, receive, _events):
            [turn] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert [i["id"] for i in turn["items"] if i["type"] == "dynamicToolCall"] == calls
            assert [i["id"] for i in turn["items"] if i["type"] == "agentMessage"] == (
                ["comment_1", "comment_2", "resp_3-final"] if with_commentary else ["resp_3-final"])
            assert (await _run_turn(rpc, receive, tid, "Continue after restart."))["status"] == "completed"
            assert len(requests) == 4 and len(warmups) == 2
            assert requests[-1]["previous_response_id"] == "warmup"
            outputs = [i for i in warmups[-1]["input"] + requests[-1]["input"] if i["type"] == "function_call_output"]
            assert outputs == [{"type": "function_call_output", "id": key, "call_id": call, "output": f"Result {n}"}
                               for n, (key, call) in enumerate(zip(output_ids, calls, strict=True), 1)]


@pytest.mark.asyncio
@pytest.mark.parametrize("failures,closed,reset", [(1, False, False), (2, True, False), (2, True, True)])
async def test_reconnect_keeps_only_finished_websocket_messages(tmp_path, monkeypatch, failures, closed, reset):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "store"
    requests = []
    answers = [(f"msg_{n}", "final_answer", f"WebSocket answer {n}.") for n in range(1, failures + 2)]

    async def respond(socket):
        async for raw in socket:
            body = json.loads(raw)
            if body.get("generate") is False:
                await socket.send(json.dumps({"type": "response.completed", "response": {
                    "id": "warmup", "status": "completed", "output": [],
                }}))
                continue
            requests.append(body)
            index = len(requests)
            frames = _responses([answers[index - 1]])
            frames[-1]["response"]["usage"] = {"input_tokens": 20, "output_tokens": 3, "total_tokens": 23}
            if index <= failures:
                frames.pop()
                if not closed:
                    assert frames.pop()["type"] == "response.output_item.done"
            for frame in frames:
                await socket.send(json.dumps(frame))
            if index <= failures:
                if reset:
                    socket.transport.close()
                else:
                    await socket.close()
                return

    async with serve(respond, "127.0.0.1", 0) as server:
        _write_websocket_settings(settings, workspace, server.sockets[0].getsockname()[1])
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            turn = await _run_turn(rpc, receive, tid)
            assert turn["status"] == "completed"
            assert len(requests) == failures + 1
            for index, request in enumerate(requests[1:], 1):
                assert "previous_response_id" not in request
                items = [item for item in request["input"] if item.get("role") == "assistant"]
                assert [(i["id"], i["phase"], i["content"][0]["text"]) for i in items] == (answers[:index] if closed else [])
            errors = [e["params"] for e in events if e.get("method") == "error"]
            reason = ("WebSocket protocol error: Connection reset without closing handshake" if reset else
                      "websocket closed by server before response.completed")
            assert errors == ([] if failures == 1 else [{
                "threadId": tid, "turnId": turn["id"], "willRetry": True,
                "error": {"message": "Reconnecting... 2/2", "misalignment": None,
                          "codexErrorInfo": {"responseStreamDisconnected": {"httpStatusCode": None}},
                          "additionalDetails": f"stream disconnected before completion: {reason}"},
            }])
            expected = answers if closed else answers[-1:]
            assert _messages(e["params"]["item"] for e in events if e.get("method") == "item/completed") == expected
            [usage] = [e["params"]["tokenUsage"] for e in events if e.get("method") == "thread/tokenUsage/updated"]
            assert usage["last"] == usage["total"] and usage["last"]["totalTokens"] == 23
        async with _desktop_socket(workspace, store) as (rpc, _, _events):
            [turn] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert _messages(turn["items"]) == expected


@asynccontextmanager
async def _fallback_server(settings, workspace, *, sse_failures, compact_retries=None,
                           first_usage=None, pause_compact=None):
    requests = []

    def generate(kind, body):
        requests.append((kind, body))
        index = len(requests)
        if compact_retries is not None:
            from backend.tests.app_server.test_app_server_message_phase import _compaction_response

            if body["input"][-1].get("type") != "compaction_trigger":
                answer = _provider_final(f"resp_{index}", "Done.")
                if first_usage is not None and index == 1:
                    answer[-1]["response"]["usage"] = {
                        "input_tokens": first_usage, "output_tokens": 8, "total_tokens": first_usage + 8}
                return answer
            frames = _compaction_response()
            if kind == "ws" or sum(k == "sse" for k, _ in requests) <= sse_failures:
                return frames[:-1]
            return frames
        frames = _responses([(f"msg_{index}", "final_answer", f"Message {index}.")])
        for frame in frames:
            if "response" in frame:
                frame["response"]["id"] = f"resp_{index}"
        frames[-1]["response"]["usage"] = {"input_tokens": 20, "output_tokens": 3, "total_tokens": 23}
        return frames[:-1] if index <= 3 + sse_failures else frames

    async def websocket(ws):
        await ws.accept()
        body = await ws.receive_json()
        if body.get("generate") is False:
            await ws.send_json({"type": "response.completed", "response": {
                "id": "warmup", "status": "completed", "output": [],
            }})
            body = await ws.receive_json()
        for frame in generate("ws", body):
            await ws.send_json(frame)
        await ws.close()

    async def http(request):
        frames = generate("sse", await request.json())
        if pause_compact and not pause_compact[0].is_set():
            pause_compact[0].set()
            await asyncio.wait_for(pause_compact[1].wait(), 8)
        return Response("".join(f"data: {json.dumps(f)}\n\n" for f in frames), media_type="text/event-stream")

    app = Starlette(routes=[Route("/v1/responses", http, methods=["POST"]), WebSocketRoute("/v1/responses", websocket)])
    server = uvicorn.Server(uvicorn.Config(app, lifespan="off", log_level="error"))
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        _write_websocket_settings(settings, workspace, listener.getsockname()[1])
        if compact_retries is not None:
            config = json.loads(settings.read_text())
            config["model_providers"]["phase_fixture"].update(
                capabilities={"remote_compaction": "v2"}, stream_max_retries=compact_retries)
            if first_usage is not None:
                config.update(model_context_window=100_000, model_auto_compact_token_limit=80_000)
            settings.write_text(json.dumps(config))
        task = asyncio.create_task(server.serve(sockets=[listener]))
        try:
            async with asyncio.timeout(5):
                while not server.started:
                    await asyncio.sleep(.01)
            yield requests
        finally:
            server.should_exit = True
            await asyncio.wait_for(task, 5)


@pytest.mark.asyncio
@pytest.mark.parametrize("limit,sse_failures", [(0, 0), (2, 1), (5, 3)])
async def test_v2_compact_exhaustion_restarts_the_http_retry_budget_once(tmp_path, monkeypatch, limit, sse_failures):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    retries = min(limit, 2)
    async with _fallback_server(settings, workspace, sse_failures=sse_failures, compact_retries=limit) as requests:
        async with _desktop_socket(workspace, tmp_path / "store") as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid))["status"] == "completed"
            mark = len(events)
            await rpc("thread/compact/start", threadId=tid)
            while (end := await receive()).get("method") != "turn/completed":
                pass
            turn = end["params"]["turn"]
            success = sse_failures <= retries
            assert turn["status"] == ("completed" if success else "failed")
            assert [kind for kind, _ in requests[1:]] == ["ws"] * (1 + retries) + ["sse"] * min(sse_failures + 1, retries + 1)
            compact = [body for _, body in requests[1:]]
            assert all(body["input"][-1] == {"type": "compaction_trigger"} for body in compact)
            assert all(body["input"] == compact[0]["input"] and "previous_response_id" not in body for body in compact)
            assert all(body["client_metadata"]["turn_id"] == turn["id"] for body in compact)
            notices = [e for e in events[mark:] if e.get("method") in {"error", "warning"}]
            assert [e["method"] for e in notices] == ["error"] * int(retries == 2) + ["warning"] + ["error"] * sse_failures
            disconnected = "stream disconnected before completion: websocket closed by server before response.completed"
            if retries == 2:
                assert notices.pop(0)["params"] == {
                    "threadId": tid, "turnId": turn["id"], "willRetry": True,
                    "error": {"message": "Reconnecting... 2/2", "misalignment": None,
                              "codexErrorInfo": {"responseStreamDisconnected": {"httpStatusCode": None}},
                              "additionalDetails": disconnected},
                }
            assert notices.pop(0)["params"] == {"threadId": tid,
                "message": f"Falling back from WebSockets to HTTPS transport. {disconnected}"}
            for n, entry in enumerate(notices[:retries], 1):
                assert entry["params"]["willRetry"] is True
                assert entry["params"]["error"]["message"] == f"Reconnecting... {n}/{retries}"
                assert entry["params"]["error"]["additionalDetails"] == (
                    "stream disconnected before completion: stream closed before response.completed")
            if not success:
                assert notices[-1]["params"]["willRetry"] is False
                assert notices[-1]["params"]["error"] == turn["error"]
            assert (await _run_turn(rpc, receive, tid, "After compaction."))["status"] == "completed"
            assert requests[-1][0] == "sse"
            assert ("fixture-window" in str(requests[-1][1]["input"])) == success
            if success:
                before = len(requests)
                await rpc("thread/compact/start", threadId=tid)
                while (end := await receive()).get("method") != "turn/completed":
                    pass
                assert end["params"]["turn"]["status"] == "completed"
                [(kind, body)] = requests[before:]
                assert kind == "sse" and body["input"][-1] == {"type": "compaction_trigger"}
                assert json.loads(body["client_metadata"]["x-codex-turn-metadata"])["window_number"] == 1


@pytest.mark.asyncio
async def test_pre_turn_v2_compaction_retry_stays_on_the_sampling_turn(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    async with _fallback_server(settings, workspace, sse_failures=1, compact_retries=2, first_usage=84_215) as requests:
        async with _desktop_socket(workspace, tmp_path / "store") as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid))["status"] == "completed"
            mark = len(events)
            final = await _run_turn(rpc, receive, tid, "Continue after compaction.",
                additionalContext={"src": {"kind": "untrusted", "value": "Only on second turn"}})
            assert final["status"] == "completed" and final["error"] is None
            assert [kind for kind, _ in requests] == ["ws"] * 4 + ["sse"] * 3
            assert all(body["client_metadata"]["turn_id"] == final["id"] for _, body in requests[1:])
            assert all(body["parallel_tool_calls"] is True for _, body in requests)
            for _, body in requests[1:-1]:
                assert json.loads(body["client_metadata"]["x-codex-turn-metadata"])["compaction"]["phase"] == "pre_turn"
                assert "Continue after compaction." not in str(body["input"])
                assert "Only on second turn" not in str(body["input"])
            assert "fixture-window" in str(requests[-1][1]["input"])
            assert str(requests[-1][1]["input"]).count("Continue after compaction.") == 1
            assert str(requests[-1][1]["input"]).count("Only on second turn") == 1
            assert [e["params"]["item"]["type"] for e in events[mark:] if e.get("method") == "item/completed"] == [
                "contextCompaction", "userMessage", "agentMessage"]
            saved = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"][-1]
            assert [item["type"] for item in saved["items"]] == ["contextCompaction", "userMessage", "agentMessage"]
            notices = [e for e in events[mark:] if e.get("method") in {"error", "warning"}]
            assert [e["method"] for e in notices] == ["error", "warning", "error"]
            assert all(e["params"]["threadId"] == tid for e in notices)
            assert all(e["params"]["turnId"] == final["id"] and e["params"]["willRetry"] for e in notices[::2])


@pytest.mark.asyncio
async def test_pre_turn_limit_excludes_incoming_items(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    async with _fallback_server(settings, workspace, sse_failures=0, compact_retries=0, first_usage=79_991) as requests:
        async with _desktop_socket(workspace, tmp_path / "store") as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid))["status"] == "completed"
            assert (await _run_turn(rpc, receive, tid, "A new prompt much larger than a token."))["status"] == "completed"
            assert [kind for kind, _ in requests] == ["ws", "ws"]
            assert all(json.loads(b["client_metadata"]["x-codex-turn-metadata"])["window_number"] == 0 for _, b in requests)
            assert not any(e.get("params", {}).get("item", {}).get("type") == "contextCompaction" for e in events)


@pytest.mark.asyncio
@pytest.mark.parametrize("interrupt", [False, True])
async def test_pre_turn_compaction_preserves_unclaimed_input_on_failure_or_interrupt(tmp_path, monkeypatch, interrupt):
    from backend.agent import turn_iteration_runtime
    from backend.agent.context import ContextBuilder

    # run_hooks_and_record_inputs preserves the accepted prompt on failure.
    # It must not start skill/MCP activation or inject new world state.
    activations, sampling_inputs = [], []
    activate, start_turn = turn_iteration_runtime.activate_turn_skills, ContextBuilder.start_turn

    def observed_activation(manager, text, *args, **kwargs):
        activations.append(text)
        return activate(manager, text, *args, **kwargs)

    async def observed_start(builder, text, *args, **kwargs):
        sampling_inputs.append(text)
        return await start_turn(builder, text, *args, **kwargs)

    monkeypatch.setattr(turn_iteration_runtime, "activate_turn_skills", observed_activation)
    monkeypatch.setattr(ContextBuilder, "start_turn", observed_start)
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    ready, release = asyncio.Event(), asyncio.Event()
    async with _fallback_server(settings, workspace, sse_failures=1, compact_retries=0, first_usage=84_215,
                                pause_compact=(ready, release)) as requests:
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid))["status"] == "completed"
            mark = len(events)
            start = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Pending message."}],
                              clientUserMessageId="pending-id",
                              additionalContext={"src": {"kind": "untrusted", "value": "Pending text."}})
            turn_id = start["turn"]["id"]
            try:
                await asyncio.wait_for(ready.wait(), 5)
                active = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"][-1]
                [user] = active["items"]
                assert active["id"] == turn_id and active["status"] == "inProgress"
                assert user["type"] == "userMessage" and user["clientId"] == "pending-id"
                assert not any(e.get("method") == "item/completed" for e in events[mark:])
                if interrupt:
                    await rpc("turn/interrupt", threadId=tid, turnId=turn_id)
                else:
                    release.set()
                while not any(e.get("method") == "turn/completed" for e in events[mark:]):
                    await receive()
                [end] = [e for e in events[mark:] if e.get("method") == "turn/completed"]
            finally:
                release.set()
            turn = end["params"]["turn"]
            assert turn["id"] == turn_id and turn["status"] == ("interrupted" if interrupt else "failed")
            assert [k for k, _ in requests] == ["ws", "ws", "sse"]
            assert not any("Pending message." in str(body) or "Pending text." in str(body) for _, body in requests)
            observed = [e for e in events[mark:] if e.get("method") in {"item/started", "item/completed", "error"}]
            assert [e["method"] for e in observed] == ["item/started", "item/started", "item/completed"] + (
                [] if interrupt else ["error"])
            assert observed[0]["params"]["item"]["type"] == "contextCompaction"
            assert observed[2]["params"]["item"] == user
            if not interrupt:
                assert not observed[-1]["params"]["willRetry"] and observed[-1]["params"]["error"] == turn["error"]
                assert turn["error"]["message"].startswith("Error running remote compact task")
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            saved = (await rpc("thread/resume", threadId=tid))["thread"]["turns"][-1]
            assert saved["items"] == [user] and saved["id"] == turn_id and saved["status"] == turn["status"]
            assert (await _run_turn(rpc, receive, tid, "Another attempt."))["status"] == "completed"
            assert activations == sampling_inputs == ["Begin sampling.", "Another attempt."]
            assert [k for k, _ in requests[3:]] == ["ws", "sse", "sse"]
            for _, body in requests[3:]:
                assert str(body["input"]).count("Pending message.") == str(body["input"]).count("Pending text.") == 1
                assert ("Another attempt." in str(body["input"])) == (body is requests[-1][1])


@pytest.mark.asyncio
@pytest.mark.parametrize("sse_failures", [0, 1, 3])
async def test_websocket_exhaustion_warns_once_and_restarts_sse_retry_budget(tmp_path, monkeypatch, sse_failures):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    async with _fallback_server(settings, workspace, sse_failures=sse_failures) as requests:
        async with _desktop_socket(workspace, tmp_path / "store") as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            turn = await _run_turn(rpc, receive, tid)
            assert turn["status"] == ("failed" if sse_failures == 3 else "completed")
            assert [kind for kind, _ in requests] == ["ws"] * 3 + ["sse"] * min(sse_failures + 1, 3)
            for index, (_, body) in enumerate(requests):
                assert [i["id"] for i in body["input"] if i.get("role") == "assistant"] == [
                    f"msg_{n + 1}" for n in range(index)]
            notices = [e for e in events if e.get("method") in {"error", "warning"}]
            assert [e["method"] for e in notices] == ["error", "warning"] + ["error"] * sse_failures
            assert notices[0]["params"]["error"]["message"] == "Reconnecting... 2/2"
            assert notices[1]["params"] == {"threadId": tid, "message": (
                "Falling back from WebSockets to HTTPS transport. stream disconnected before completion: "
                "websocket closed by server before response.completed")}
            for n, entry in enumerate(notices[2:4], 1):
                assert entry["params"]["willRetry"] is True
                assert entry["params"]["error"]["message"] == f"Reconnecting... {n}/2"
            if sse_failures == 3:
                assert notices[-1]["params"]["willRetry"] is False
                assert notices[-1]["params"]["error"] == turn["error"]
            assert sum(e.get("method") == "thread/tokenUsage/updated" for e in events) == int(sse_failures < 3)


@pytest.mark.asyncio
async def test_fallback_survives_another_turn_only_in_the_same_loaded_thread(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "store"
    async with _fallback_server(settings, workspace, sse_failures=0) as requests:
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid))["status"] == "completed"
            assert (await _run_turn(rpc, receive, tid, "Next prompt."))["status"] == "completed"
            assert [kind for kind, _ in requests] == ["ws", "ws", "ws", "sse", "sse"]
            assert [i["id"] for i in requests[-1][1]["input"] if i.get("role") == "assistant"] == [
                "msg_1", "msg_2", "msg_3", "msg_4"]
            assert sum(e.get("method") == "warning" for e in events) == 1
            other = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            assert (await _run_turn(rpc, receive, other))["status"] == "completed"
            assert requests[-1][0] == "ws"
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            await rpc("thread/resume", threadId=tid)
            assert (await _run_turn(rpc, receive, tid, "After restart."))["status"] == "completed"
            assert requests[-1][0] == "ws"


@pytest.mark.asyncio
@pytest.mark.parametrize("release", ["archive", "delete", "unsubscribe", "revert", "shutdown"])
async def test_completed_socket_reused_between_turns_and_released_on_unload(tmp_path, monkeypatch, release):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    sockets, requests = [], []

    async def respond(ws):
        sockets.append(ws)
        async for raw in ws:
            body = json.loads(raw)
            requests.append(body)
            if body.get("generate") is False:
                await ws.send(json.dumps({"type": "response.completed", "response": {
                    "id": "warmup", "status": "completed", "output": [],
                }}))
                continue
            await ws.send(json.dumps({"type": "response.metadata", "headers": {"x-codex-turn-state": "route"}}))
            for frame in _responses([(f"msg_{len(requests)}", "final_answer", "Done.")]):
                if "response" in frame:
                    frame["response"]["id"] = f"resp_{len(requests)}"
                await ws.send(json.dumps(frame))

    async with serve(respond, "127.0.0.1", 0) as server:
        _write_websocket_settings(settings, workspace, server.sockets[0].getsockname()[1])
        if release == "unsubscribe":
            settings.write_text(json.dumps({**json.loads(settings.read_text()), "thread_unload_delay_secs": 0}))
        async with _desktop_socket(workspace, tmp_path / "store") as (rpc, receive, _):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid))["status"] == "completed"
            second = await _run_turn(rpc, receive, tid, "Next prompt.")
            assert second["status"] == "completed"
            assert len(sockets) == 1 and sockets[0].close_code is None
            assert [body.get("previous_response_id") for body in requests] == [None, "warmup", "resp_2"]
            assert "x-codex-turn-state" not in requests[-1]["client_metadata"]
            assert "Next prompt." in str(requests[-1]["input"]) and "Begin sampling." not in str(requests[-1]["input"])
            if release != "shutdown":
                options = {"beforeTurnId": second["id"]} if release == "revert" else {}
                await rpc(f"thread/{release}", threadId=tid, **options)
                await asyncio.wait_for(sockets[0].wait_closed(), 2)
        await asyncio.wait_for(sockets[0].wait_closed(), 2)
