"""Codex 37103d7f responses_retry.rs and responses_websocket.rs on real sockets."""
from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from websockets.asyncio.server import serve

from backend.tests.test_app_server_message_phase import (
    _desktop_socket, _messages, _responses, _write_phase_settings,
)
from backend.tests.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env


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
        endpoint = SimpleNamespace(url=f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}")
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config["model_providers"]["phase_fixture"]["supports_websockets"] = True
        config["agent"]["stream_max_attempts"] = 2
        settings.write_text(json.dumps(config))
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            result = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Begin sampling."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            assert len(requests) == failures + 1
            for index, request in enumerate(requests[1:], 1):
                assert "previous_response_id" not in request
                items = [item for item in request["input"] if item.get("role") == "assistant"]
                assert [(i["id"], i["phase"], i["content"][0]["text"]) for i in items] == (answers[:index] if closed else [])
            errors = [e["params"] for e in events if e.get("method") == "error"]
            reason = ("WebSocket protocol error: Connection reset without closing handshake" if reset else
                      "websocket closed by server before response.completed")
            assert errors == ([] if failures == 1 else [{
                "threadId": tid, "turnId": result["turn"]["id"], "willRetry": True,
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
