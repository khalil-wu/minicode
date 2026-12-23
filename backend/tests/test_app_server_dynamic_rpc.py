"""Real desktop Dynamic RPC and Responses replay from Codex 097a2c3a and 37103d7f."""
from __future__ import annotations

import json

import pytest

from backend.tests.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.test_app_server_dynamic_result_formats import ARGUMENTS, FROZEN_NATIVE_RESULTS, INVALID, SPEC
from backend.tests.test_app_server_message_phase import _isolate_settings_env, _write_phase_settings
from backend.tests.test_app_server_provider_permission_tool_chain import (
    _permission_socket, _provider_final, _provider_function_call,
)


@pytest.mark.asyncio
@pytest.mark.parametrize("reply,text", [
    *FROZEN_NATIVE_RESULTS,
    pytest.param("rpc-error", "dynamic tool request failed", id="rpc-error"),
    pytest.param(None, INVALID, id="null-reply"),
    pytest.param({"success": True, "errorMessage": "private"}, INVALID, id="invalid-structured"),
    pytest.param({"success": True, "contentItems": None}, INVALID, id="null-items"),
    pytest.param({"success": True, "contentItems": [{"type": "unknown"}]}, INVALID, id="unknown-item"),
    pytest.param({"success": True, "contentItems": [{"type": "inputText", "text": 123}]}, INVALID, id="number"),
    pytest.param({"success": True, "contentItems": [{"type": "inputImage", "imageUrl": "HtTPs://example.invalid/"}]},
                 "remote image URLs are not supported; use an inline data URL instead", id="remote-image"),
    pytest.param({"success": True, "contentItems": [{"type": "inputAudio", "audioUrl": "file:///invalid"}]},
                 "audio URLs must use an inline data URL", id="non-inline-audio"),
])
async def test_desktop_dynamic_request_and_result_follow_native_contract(tmp_path, monkeypatch, reply, text):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "store"

    async def respond(request, _, writer):
        frames = (_provider_function_call("resp1", "fc_echo", "call_echo", SPEC["name"], ARGUMENTS)
                  if request.index == 1 else _provider_final(f"resp{request.index}", "Done."))
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _permission_socket(workspace, store) as (rpc, receive, answer, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             dynamicTools=[SPEC]))["thread"]["id"]
            turn = (await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Call the tool."}]))["turn"]
            while (entry := await receive()).get("method") != "turn/completed":
                if entry.get("method") == "item/tool/call":
                    if reply == "rpc-error":
                        await answer(entry, error={"code": -32603, "message": "private failure"})
                    else:
                        await answer(entry, reply)
            assert entry["params"]["turn"]["status"] == "completed"
            [call] = [e for e in events if e.get("method") == "item/tool/call"]
            assert call["id"] == 0
            assert call["params"] == {"threadId": tid, "turnId": turn["id"], "callId": "call_echo", "namespace": None,
                                      "tool": SPEC["name"], "arguments": ARGUMENTS, "supportedResultFormat": "structuredContent"}
            assert not any(e.get("method") == "serverRequest/resolved" for e in events)
            [start, finish] = [e for e in events if e.get("params", {}).get("item", {}).get("type") == "dynamicToolCall"]
            assert events.index(start) < events.index(call) < events.index(finish)
            assert finish["params"]["contentTokenCount"] is None
            item = finish["params"]["item"]
            assert "aggregatedOutput" not in item
            assert item["contentItems"] == [{"type": "inputText", "text": text}]
            success = isinstance(reply, dict) and reply.get("success") is True and (
                "structuredContent" in reply or reply.get("contentItems") == [{"type": "inputText", "text": text}])
            assert item["success"] is success and item["status"] == ("completed" if success else "failed")
            assert len(endpoint.requests) == 2
            [output] = [i for i in endpoint.requests[-1].body["input"] if i.get("type") == "function_call_output"]
            assert output["call_id"] == "call_echo" and output["output"] == text and output["id"].startswith("fco_")
            assert "private failure" not in json.dumps(events)
        async with _permission_socket(workspace, store) as (rpc, receive, _, events):
            [stored] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert [i for i in stored["items"] if i["type"] == "dynamicToolCall"] == [item]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Read the result."}])
            while (entry := await receive()).get("method") != "turn/completed":
                pass
            assert entry["params"]["turn"]["status"] == "completed"
            assert not any(e.get("method") == "item/tool/call" for e in events)
            assert len(endpoint.requests) == 3
            assert [i for i in endpoint.requests[-1].body["input"] if i.get("type") == "function_call_output"] == [output]
