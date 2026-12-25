"""Real desktop Dynamic RPC and Responses replay from Codex 097a2c3a and 37103d7f."""
from __future__ import annotations

import json
from uuid import UUID

import pytest

from backend.tests.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.test_app_server_dynamic_result_formats import ARGUMENTS, FROZEN_NATIVE_RESULTS, INVALID, SPEC
from backend.tests.test_app_server_message_phase import _isolate_settings_env, _write_phase_settings
from backend.tests.test_app_server_provider_permission_tool_chain import (
    _permission_socket, _provider_final, _provider_function_call,
)


@pytest.mark.asyncio
async def test_rejoining_during_a_tool_call_keeps_the_live_and_durable_catalog(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()

    async def respond(request, _, writer):
        frames = (_provider_function_call("resp1", "fc_echo", "call_echo", SPEC["name"], ARGUMENTS)
                  if request.index == 1 else _provider_final(f"resp{request.index}", "Done."))
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _permission_socket(workspace, store) as (rpc, receive, answer, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             dynamicTools=[SPEC]))["thread"]["id"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Call the tool."}])
            while (call := await receive()).get("method") != "item/tool/call":
                assert call.get("method") != "turn/completed"
            assert call["params"]["tool"] == SPEC["name"]
            await rpc("thread/resume", threadId=tid, dynamicTools=[])
            await answer(call, {"success": True, "contentItems": [{"type": "inputText", "text": "Received."}]})
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            [completed] = [e["params"]["item"] for e in events if e.get("method") == "item/completed"
                           and e["params"]["item"]["type"] == "dynamicToolCall"]
            assert completed["success"] and completed["tool"] == SPEC["name"]
        async with _permission_socket(workspace, store) as (rpc, receive, _, events):
            [saved] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert [item for item in saved["items"] if item["type"] == "dynamicToolCall"] == [completed]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Continue."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            assert not any(e.get("method") == "item/tool/call" for e in events)
    initial, live, restored = [r.body for r in endpoint.requests]
    assert any(t.get("name") == SPEC["name"] for t in initial["tools"])
    assert initial["tools"] == live["tools"] == restored["tools"]
    for request in (live, restored):
        [output] = [item for item in request["input"] if item.get("type") == "function_call_output"]
        assert output["call_id"] == "call_echo" and output["output"] == "Received."


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["resume", "fork", "supplied"])
async def test_only_thread_start_accepts_a_dynamic_catalog(tmp_path, monkeypatch, operation):
    from backend.conversations.repository import ConversationRepository
    from backend.tests.test_app_server_message_phase import _desktop_socket
    from backend.tests.test_app_server_websocket_retry import _run_turn

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    override = {**SPEC, "name": "foreign_echo"}

    async def respond(request, _, writer):
        await send_sse(writer, _provider_final(f"resp{request.index}", "Done."))

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            source = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                                dynamicTools=[{**SPEC, "type": "function"}]))["thread"]["id"]
            assert (await _run_turn(rpc, receive, source))["status"] == "completed"
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            method, options = "thread/resume", {"threadId": source}
            if operation == "fork":
                method = "thread/fork"
            elif operation == "supplied":
                options = {"threadId": "", "history": [{"type": "message", "role": "user",
                           "content": [{"type": "input_text", "text": "Supplied."}]}],
                           "cwd": str(workspace), "modelProvider": "phase_fixture"}
            target = (await rpc(method, **options, dynamicTools=[override]))["thread"]["id"]
            assert (source == target) == (operation == "resume")
            assert (await _run_turn(rpc, receive, target))["status"] == "completed"
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            assert (await rpc("thread/resume", threadId=target, dynamicTools="unknown"))["thread"]["id"] == target
            assert (await _run_turn(rpc, receive, target, "Reopen."))["status"] == "completed"

    initial, first, reopened = [r.body for r in endpoint.requests]
    assert any(t.get("name") == SPEC["name"] for t in initial["tools"])
    for body in (first, reopened):
        names = [t.get("name") for t in body["tools"]]
        assert override["name"] not in names and names.count(SPEC["name"]) == int(operation != "supplied")
    repository = ConversationRepository(store)
    assert repository.get_conversation(source).context_snapshot["app_server_dynamic_tools"] == [SPEC]
    assert repository.get_conversation(target).context_snapshot.get("app_server_dynamic_tools", []) == (
        [] if operation == "supplied" else [SPEC])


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


@pytest.mark.asyncio
@pytest.mark.parametrize("scenario", ["waiting", "disconnected", "sibling", "later_sibling"])
async def test_interrupted_dynamic_request_retains_cancellation_and_ignores_late_result(tmp_path, monkeypatch, scenario):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    reason = "dynamic tool call was cancelled before receiving a response"
    with_sibling = scenario in {"sibling", "later_sibling"}

    async def respond(request, _, writer):
        if request.index == 1:
            frames = _provider_function_call("resp1", "fc_echo", "call_echo", SPEC["name"], ARGUMENTS)
            if scenario == "disconnected":
                frames.pop()
            if with_sibling:
                sibling = _provider_function_call("resp1", "fc_sibling", "call_sibling", SPEC["name"], {"input": "sibling"})
                first, second = (sibling, frames) if scenario == "sibling" else (frames, sibling)
                frames[-1]["response"]["output"] = [first[-2]["item"], second[-2]["item"]]
                frames[1:-1] = first[1:-1] + [{**e, "output_index": 1} for e in second[1:-1]]
                frames = [{**e, "sequence_number": i} for i, e in enumerate(frames)]
        else:
            frames = _provider_final(f"resp{request.index}", "Ready.")
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _permission_socket(workspace, store) as (rpc, receive, answer, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             dynamicTools=[SPEC]))["thread"]["id"]
            turn = (await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Start a call."}]))["turn"]
            call = None
            sibling_done = not with_sibling
            while not call or not sibling_done:
                entry = await receive()
                if entry.get("method") == "item/tool/call":
                    if entry["params"]["callId"] == "call_sibling":
                        await answer(entry, {"success": True, "contentItems": [{"type": "inputText", "text": "OK"}]})
                    else:
                        call = entry
                elif entry.get("method") == "item/completed" and entry["params"]["item"]["id"] == "call_sibling":
                    sibling_done = True
            await rpc("turn/interrupt", threadId=tid, turnId=turn["id"])
            while not (ends := [event for event in events if event.get("method") == "turn/completed"]):
                await receive()
            [end] = ends
            assert end["params"]["turn"]["status"] == "interrupted"
            [closed] = [event for event in events if event.get("method") == "item/completed"
                        and event["params"]["item"]["id"] == "call_echo"]
            tool = closed["params"]["item"]
            assert events.index(closed) < events.index(end)
            assert tool["status"] == "failed" and tool["success"] is False and tool["contentItems"] == []
            assert len(endpoint.requests) == 1
            await answer(call, {"success": True, "contentItems": [{"type": "inputText", "text": "LATE_RESULT"}]})
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Continue."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            assert sum(event.get("method") == "item/tool/call" for event in events) == 1 + int(with_sibling)
            assert "LATE_RESULT" not in json.dumps(events)
        async with _permission_socket(workspace, store) as (rpc, receive, _, events):
            resumed = await rpc("thread/resume", threadId=tid)
            assert [i for t in resumed["thread"]["turns"] for i in t["items"] if i["id"] == "call_echo"] == [tool]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "After restart."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            assert not any(event.get("method") == "item/tool/call" for event in events)
        assert len(endpoint.requests) == 3
        ids = []
        for request in endpoint.requests[1:]:
            items = request.body["input"]
            assert "LATE_RESULT" not in json.dumps(items)
            [call, output] = [item for item in items if item.get("call_id") == "call_echo"]
            assert call["type"] == "function_call" and output["type"] == "function_call_output"
            assert output["output"] == reason
            assert output["id"].startswith("fco_") and UUID(output["id"][4:]).version == 7
            if with_sibling:
                outputs = [item for item in items if item.get("type") == "function_call_output"]
                assert [item["call_id"] for item in outputs] == [item["call_id"] for item in items if item.get("type") == "function_call"]
                assert outputs[0 if scenario == "sibling" else 1]["output"] == "OK"
            [marker] = [item for item in items if "<turn_aborted>" in str(item)]
            assert items.index(call) < items.index(output) < items.index(marker)
            assert marker["id"].startswith("msg_") and UUID(marker["id"][4:]).version == 7
            ids.append((output["id"], marker["id"]))
        assert ids[0] == ids[1]
