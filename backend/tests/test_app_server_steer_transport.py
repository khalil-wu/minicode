"""Responses steer follows Codex 097a2c3a core/src/session/turn.rs:3260-3453."""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from backend.tests.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.test_app_server_message_phase import (
    _desktop_socket, _isolate_settings_env, _responses, _write_phase_settings,
)


def _configure(settings, workspace, endpoint, *, websocket):
    _write_phase_settings(settings, workspace, endpoint)
    config = json.loads(settings.read_text())
    config["model"] = "gpt-5.5"
    config["model_providers"]["phase_fixture"]["supports_websockets"] = websocket
    config["features"]["instant_interrupt"] = True
    settings.write_text(json.dumps(config))


def _frames(index):
    frames = _responses([(f"answer-{index}", "final_answer", f"Answer {index}.")])
    for frame in frames:
        if "response" in frame:
            frame["response"].update(id=f"resp-{index}", model="gpt-5.5")
    frames[-1]["response"]["usage"] = {"input_tokens": 15, "output_tokens": 3, "total_tokens": 18}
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


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True])
async def test_retry_wait_releases_its_watchers_and_prioritizes_explicit_interrupt(cancel):
    from backend.agent.provider_stream_control import wait_for_provider_retry
    from backend.agent.stream_attempt import StreamAttemptState
    from backend.agent.turn_input import TurnInputQueue
    from backend.tests.test_turn_input_queue import _command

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
