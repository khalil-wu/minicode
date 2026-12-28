"""Responses steer follows Codex 097a2c3a core/src/session/turn.rs:3260-3453."""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_message_phase import (
    _desktop_socket, _isolate_settings_env, _responses, _write_phase_settings,
)


def _configure(settings, workspace, endpoint, *, websocket, model="gpt-5.5"):
    _write_phase_settings(settings, workspace, endpoint)
    config = json.loads(settings.read_text())
    config["model"] = model
    config["model_providers"]["phase_fixture"]["supports_websockets"] = websocket
    config["features"]["instant_interrupt"] = True
    settings.write_text(json.dumps(config))


def _frames(index):
    frames = _responses([(f"answer-{index}", "final_answer", f"Answer {index}.")])
    for frame in frames:
        if "response" in frame:
            frame["response"].update(id=f"resp-{index}", model="gpt-5.5")
    frames[-1]["response"]["usage"] = {"input_tokens": 15, "output_tokens": 3, "total_tokens": 18}
    # Some gateways echo an estimate before the stream has settled.
    frames[0]["response"]["usage"] = {"input_tokens": 70, "output_tokens": 4, "total_tokens": 74}
    return frames


async def _start(rpc, workspace):
    tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
    turn = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "First."}],
                     additionalContext={"src": {"kind": "untrusted", "value": "CLIENT_PRIVATE_first"}})
    return tid, turn["turn"]["id"]


async def _follow(rpc, tid, turn_id, method="turn/steer"):
    params = {"expectedTurnId": turn_id} if method == "turn/steer" else {}
    reply = await rpc(method, threadId=tid, input=[{"type": "text", "text": "Second."}],
                      additionalContext={"src": {"kind": "untrusted", "value": "CLIENT_PRIVATE_second"}}, **params)
    assert (reply["turnId"] if method == "turn/steer" else reply["turn"]["id"]) == turn_id


async def _finish(rpc, receive, events, tid, turn_id):
    while (end := await receive()).get("method") != "turn/completed":
        pass
    assert end["params"]["turn"]["id"] == turn_id
    assert end["params"]["turn"]["status"] == "completed"
    [warm] = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"]
    assert "CLIENT_PRIVATE" not in json.dumps(events)
    assert warm["items"] == [evt["params"]["item"] for evt in events if evt.get("method") == "item/completed"]
    return warm


@pytest.mark.asyncio
@pytest.mark.parametrize("method,stop,disconnect", [
    ("turn/steer", 0, False), ("turn/steer", 3, False), ("turn/start", 3, False),
    ("turn/steer", 0, True), ("turn/steer", 3, True), ("turn/steer", 5, True),
])
async def test_websocket_drains_reply_before_incremental_steer_and_cold_resume(tmp_path, monkeypatch, method, stop, disconnect):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    waiting, release = asyncio.Event(), asyncio.Event()
    requests, warmups = [], []

    async def respond(socket):
        try:
            async for payload in socket:
                body = json.loads(payload)
                if body.get("generate") is False:
                    warmups.append(body)
                    await socket.send(json.dumps({"type": "response.completed", "response": {
                        "id": "warmup", "status": "completed", "output": []}}))
                    continue
                requests.append((socket, body))
                frames = _frames(len(requests))
                if len(requests) == 1:
                    for frame in frames[:stop]:
                        await socket.send(json.dumps(frame))
                    frames = frames[stop:]
                    waiting.set()
                    await asyncio.wait_for(release.wait(), 10)
                    if disconnect:
                        await socket.close()
                        return
                for frame in frames:
                    await socket.send(json.dumps(frame))
        except ConnectionClosed:
            pass

    async with serve(respond, "127.0.0.1", 0) as provider:
        endpoint = SimpleNamespace(url=f"http://127.0.0.1:{provider.sockets[0].getsockname()[1]}")
        _configure(settings, workspace, endpoint, websocket=True)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid, turn_id = await _start(rpc, workspace)
            try:
                await asyncio.wait_for(waiting.wait(), 8)
                if stop:
                    while not any(evt.get("method") == "item/agentMessage/delta" for evt in events):
                        await receive()
                if stop == 5:
                    while not any(evt.get("method") == "item/completed" and
                                  evt["params"]["item"]["id"] == "answer-1" for evt in events):
                        await receive()
                await _follow(rpc, tid, turn_id, method)
            finally:
                release.set()
            warm = await _finish(rpc, receive, events, tid, turn_id)
            keep = not disconnect or stop == 5
            assert [item.get("text") for item in warm["items"]] == [None, *(["Answer 1."] if keep else []), None, "Answer 2."]
            assert [e["params"]["tokenUsage"]["last"]["totalTokens"] for e in events
                    if e.get("method") == "thread/tokenUsage/updated"] == ([18] if disconnect else [18, 18])
        (first_socket, first), (second_socket, second) = requests
        prefix = warmups[-1]["input"] if first.get("previous_response_id") == "warmup" else []
        assert json.dumps(prefix + first["input"]).count("CLIENT_PRIVATE_first") == 1
        if disconnect:
            assert first_socket is not second_socket and "previous_response_id" not in second
            assert json.dumps(second["input"]).count("CLIENT_PRIVATE_first") == 1
            assert [i["id"] for i in second["input"] if i.get("role") == "assistant"] == (["answer-1"] if keep else [])
        else:
            assert first_socket is second_socket and second["previous_response_id"] == "resp-1"
            assert "CLIENT_PRIVATE_first" not in json.dumps(second["input"])
        assert [item["output"] for item in second["input"] if item.get("name") == "src"] == (
            ["CLIENT_PRIVATE_first", "CLIENT_PRIVATE_second"] if disconnect else ["CLIENT_PRIVATE_second"])
        assert second["input"][-1]["content"][0]["text"] == "Second."
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            [cold] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert cold == warm


@pytest.mark.asyncio
@pytest.mark.parametrize("fallback", [False, True])
async def test_http_steer_waits_for_headers_then_interrupts_body_even_after_ws_fallback(tmp_path, monkeypatch, fallback):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    waiting, release_headers, advanced = asyncio.Event(), asyncio.Event(), asyncio.Event()
    posts, upgrades = [], []

    async def respond(request, reader, writer):
        if request.method == "GET":
            upgrades.append(request)
            writer.write(b"HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return
        posts.append(request)
        if len(posts) == 1:
            waiting.set()
            await asyncio.wait_for(release_headers.wait(), 10)
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n")
            await writer.drain()
            await reader.read()
        else:
            advanced.set()
            await send_sse(writer, _frames(2))

    async with http_endpoint(respond) as endpoint:
        _configure(settings, workspace, endpoint, websocket=fallback)
        async with _desktop_socket(workspace, tmp_path / "store") as (rpc, receive, events):
            tid, turn_id = await _start(rpc, workspace)
            try:
                await asyncio.wait_for(waiting.wait(), 8)
                await _follow(rpc, tid, turn_id)
                with pytest.raises(asyncio.TimeoutError):
                    await asyncio.wait_for(advanced.wait(), .25)
            finally:
                release_headers.set()
            await asyncio.wait_for(advanced.wait(), 5)
            warm = await _finish(rpc, receive, events, tid, turn_id)
            assert [item.get("text") for item in warm["items"]] == [None, None, "Answer 2."]
            assert len(posts) == 2 and bool(upgrades) == fallback
            assert sum(event.get("method") == "account/rateLimits/updated" for event in events) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True])
async def test_retry_wait_releases_its_watchers_and_prioritizes_explicit_interrupt(cancel):
    from backend.agent.provider_stream_control import wait_for_provider_retry
    from backend.agent.stream_attempt import StreamAttemptState
    from backend.agent.turn_input import TurnInputQueue
    from backend.tests.turns.test_turn_input_queue import _command

    queue, interrupt, started, stopped = TurnInputQueue(), asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def delay(seconds, cancel_event):
        try:
            started.set()
            await asyncio.sleep(seconds)
        finally:
            stopped.set()

    waiter = asyncio.create_task(wait_for_provider_retry(
        delay, 60, interrupt, queue, StreamAttemptState(responses_transport="websocket")))
    await asyncio.wait_for(started.wait(), 2)
    assert queue.enqueue_command(_command("pending", "Follow up.")) is not None
    if cancel:
        interrupt.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(waiter, 2)
    else:
        assert await asyncio.wait_for(waiter, 2)
    assert queue.pending_count() == 1
    assert stopped.is_set() and not queue._steer_waiters


@pytest.mark.asyncio
@pytest.mark.parametrize("closed", [False, True])
async def test_http_steer_only_replays_completed_messages(tmp_path, monkeypatch, closed):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    cancelled = asyncio.Event()

    async def respond(request, reader, writer):
        if request.index == 1:
            frames = _frames(1)
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n")
            for frame in frames[:5 if closed else 3]:
                writer.write(("data: " + json.dumps(frame) + "\n\n").encode())
            await writer.drain()
            await reader.read()
            cancelled.set()
        else:
            await send_sse(writer, _frames(request.index))

    async with http_endpoint(respond) as endpoint:
        _configure(settings, workspace, endpoint, websocket=False)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid, turn_id = await _start(rpc, workspace)
            while not any(evt.get("method") == "item/agentMessage/delta" for evt in events):
                await receive()
            if closed:
                while not any(evt.get("method") == "item/completed" and
                              evt["params"]["item"]["id"] == "answer-1" for evt in events):
                    await receive()
            await _follow(rpc, tid, turn_id)
            await asyncio.wait_for(cancelled.wait(), 5)
            warm = await _finish(rpc, receive, events, tid, turn_id)
            assert [item.get("text") for item in warm["items"]] == [None, *(["Answer 1."] if closed else []), None, "Answer 2."]
            assert len(endpoint.requests) == 2
            items = endpoint.requests[1].body["input"]
            assert [item["id"] for item in items if item.get("role") == "assistant"] == (["answer-1"] if closed else [])
            assert [event["params"]["tokenUsage"]["last"]["totalTokens"] for event in events
                    if event.get("method") == "thread/tokenUsage/updated"] == [18]
            assert sum(event.get("method") == "account/rateLimits/updated" for event in events) == 2
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            [cold] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert cold == warm


@pytest.mark.asyncio
@pytest.mark.parametrize("stop", [0, 3, 5])
async def test_explicit_interrupt_wins_over_pending_websocket_steer_after_admission(tmp_path, monkeypatch, stop):
    from backend.conversations.repository import ConversationRepository

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    waiting, cancelled = asyncio.Event(), asyncio.Event()
    requests = []

    async def respond(socket):
        async for payload in socket:
            body = json.loads(payload)
            if body.get("generate") is False:
                await socket.send(json.dumps({"type": "response.completed", "response": {
                    "id": "warmup", "status": "completed", "output": []}}))
                continue
            requests.append(body)
            for frame in _frames(1)[:stop]:
                await socket.send(json.dumps(frame))
            waiting.set()
            await socket.wait_closed()
            cancelled.set()
            return

    async with serve(respond, "127.0.0.1", 0) as provider:
        endpoint = SimpleNamespace(url=f"http://127.0.0.1:{provider.sockets[0].getsockname()[1]}")
        _configure(settings, workspace, endpoint, websocket=True)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid, turn_id = await _start(rpc, workspace)
            await asyncio.wait_for(waiting.wait(), 8)
            if stop:
                while not any(evt.get("method") == "item/agentMessage/delta" for evt in events):
                    await receive()
            if stop == 5:
                while not any(evt.get("method") == "item/completed" and
                              evt["params"]["item"]["id"] == "answer-1" for evt in events):
                    await receive()
            await _follow(rpc, tid, turn_id)
            assert await asyncio.wait_for(rpc("turn/interrupt", threadId=tid, turnId=turn_id), 5) == {}
            await asyncio.wait_for(cancelled.wait(), 3)
            assert len(requests) == 1
            [terminal] = [e["params"]["turn"] for e in events if e.get("method") == "turn/completed"]
            assert terminal["id"] == turn_id and terminal["status"] == "interrupted"
            [warm] = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"]
            assert [item.get("text") for item in warm["items"]] == ([None, "Answer 1."] if stop == 5 else [None])
            assert not any(e.get("method") == "thread/tokenUsage/updated" for e in events)
            assert sum(e.get("method") == "thread/readState/changed" for e in events) == int(stop == 5)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            [cold] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert cold == warm
        snapshot = ConversationRepository(store).get_conversation(tid).context_snapshot
        assert "CLIENT_PRIVATE_first" in json.dumps(snapshot["history"])
        assert "CLIENT_PRIVATE_second" not in json.dumps(snapshot["history"])
        assert "Second." not in json.dumps(snapshot["history"])
        assert snapshot["history"][-1]["content_kind"] == "generic.turn_aborted"
        assistants = [item for item in snapshot["history"] if item.get("role") == "assistant"]
        assert len(assistants) == int(stop == 5)
        if assistants:
            assert assistants[0]["provider_items"][0]["id"] == "answer-1"


@pytest.mark.asyncio
@pytest.mark.parametrize("stop,acknowledge,terminal", [
    (0, False, "normal"), (1, True, "normal"), (3, False, "normal"), (5, False, "normal"),
    (3, False, "empty"), (3, True, "terminal_only"), (3, False, "interrupted"),
    (3, False, "partial"), (5, False, "interrupted"), (7, False, "commentary"),
])
async def test_lite_steer_waits_for_created_and_drains_once_without_requiring_ack(
    tmp_path, monkeypatch, stop, acknowledge, terminal,
):
    from backend.conversations.repository import ConversationRepository

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    waiting, send_created = asyncio.Event(), asyncio.Event()
    drained, finish = asyncio.Event(), asyncio.Event()
    requests, interrupts = [], []

    async def respond(socket):
        try:
            async for payload in socket:
                body = json.loads(payload)
                if body.get("generate") is False:
                    await socket.send(json.dumps({"type": "response.completed", "response": {
                        "id": "warmup", "status": "completed", "output": []}}))
                    continue
                if body["type"] == "response.interrupt":
                    interrupts.append(body)
                    continue
                requests.append((socket, body))
                frames = _frames(len(requests))
                if len(requests) == 1 and terminal == "commentary":
                    frames = _responses([("prior-1", "commentary", "Progress."),
                                         ("answer-1", "final_answer", "Answer 1.")])
                    frames[-1]["response"]["usage"] = _frames(1)[-1]["response"]["usage"]
                for frame in frames:
                    if "response" in frame:
                        frame["response"].update(model="gpt-6-astra", id=f"resp-{len(requests)}")
                if len(requests) == 1:
                    for frame in frames[:stop]:
                        await socket.send(json.dumps(frame))
                    waiting.set()
                    if not stop:
                        await asyncio.wait_for(send_created.wait(), 5)
                        await socket.send(json.dumps(frames[0]))
                    frames = frames[max(1, stop):]
                    try:
                        interrupts.append(json.loads(await asyncio.wait_for(socket.recv(), 2)))
                    except asyncio.TimeoutError:
                        pass
                    if acknowledge and interrupts:
                        await socket.send(json.dumps({"type": "response.interrupt.accepted", "response_id": "resp-1"}))
                    if terminal != "normal":
                        frames = frames[-1:]
                        response = frames[0]["response"]
                        if terminal in {"interrupted", "partial"}:
                            frames[0]["type"] = "response.incomplete"
                            response.update(status="incomplete", incomplete_details={"reason": "interrupted"})
                        if terminal == "partial":
                            response["output"][0]["status"] = "incomplete"
                        elif terminal != "terminal_only":
                            response["output"] = []
                    drained.set()
                    await asyncio.wait_for(finish.wait(), 5)
                for frame in frames:
                    await socket.send(json.dumps(frame))
        except ConnectionClosed:
            pass

    async with serve(respond, "127.0.0.1", 0) as provider:
        endpoint = SimpleNamespace(url=f"http://127.0.0.1:{provider.sockets[0].getsockname()[1]}")
        _configure(settings, workspace, endpoint, websocket=True, model="gpt-6-astra")
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid, turn_id = await _start(rpc, workspace)
            try:
                await asyncio.wait_for(waiting.wait(), 8)
                if stop >= 3:
                    while not any(event.get("method") == "item/agentMessage/delta" and
                                  event["params"]["itemId"] == "answer-1" for event in events):
                        await receive()
                if stop == 5:
                    while not any(evt.get("method") == "item/completed" and
                                  evt["params"]["item"]["id"] == "answer-1" for evt in events):
                        await receive()
                await _follow(rpc, tid, turn_id)
                send_created.set()
                await asyncio.wait_for(drained.wait(), 4)
                assert interrupts == [{"type": "response.interrupt", "response_id": "resp-1",
                                       "mode": "discard_partial_items"}]
                assert len(requests) == 1
            finally:
                send_created.set()
                finish.set()
            warm = await _finish(rpc, receive, events, tid, turn_id)
            retained = (["Answer 1."] if terminal == "normal" or stop == 5 else
                        ["Progress."] if terminal == "commentary" else [])
            assert [item.get("text") for item in warm["items"]] == [None, *retained, None, "Answer 2."]
            assert [e["params"]["tokenUsage"]["last"]["totalTokens"] for e in events
                    if e.get("method") == "thread/tokenUsage/updated"] == [18, 18]
        (socket1, first), (socket2, next_request) = requests
        assert len(interrupts) == 1
        assert socket1 is socket2 and next_request["previous_response_id"] == "resp-1"
        for request in (first, next_request):
            assert request["client_metadata"]["ws_request_header_x_openai_internal_codex_responses_lite"] == "true"
            assert "_responses_steer_wake" not in json.dumps(request)
        assert next_request["input"][-1]["content"][0]["text"] == "Second."
        assert not any(item.get("role") == "assistant" for item in next_request["input"])
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            [cold] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert cold == warm
        snapshot = ConversationRepository(store).get_conversation(tid).context_snapshot
        replies = [m for m in snapshot["history"] if m["role"] == "assistant"]
        assert len(replies) == 1 + len(retained)
        prior_ids = (["prior-1"] if terminal == "commentary" else ["answer-1"]) if retained else []
        assert [item["id"] for m in replies for item in m["provider_items"]] == [*prior_ids, "answer-2"]
        assert all(m["content"] != "Answe" for m in replies)
