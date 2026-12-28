"""Codex thread_history.rs:732-822, 2598-2655 on the interactive desktop socket."""
from __future__ import annotations

import asyncio
import json

from fastapi.testclient import TestClient
import pytest

from backend.api import _state
from backend.conversations.repository import ConversationRepository
from backend.main import app
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_dynamic_rpc import _provider_tool_item
from backend.tests.app_server.test_app_server_message_phase import _isolate_settings_env, _write_phase_settings
from backend.tests.app_server.test_app_server_provider_permission_tool_chain import _provider_final
from backend.tests.support.websocket_fixture import live_websocket_workspace, live_websocket, receive_done, send_user, wait_idle
from backend.ws.stream_state import apply_stream_event, create_stream_state, get_stream_content_blocks
from tests.api.test_conversations import _receive_until_event


def test_sleep_replay_after_completion_preserves_order_and_fills_only_missing_time():
    stream = create_stream_state("thread", "message", "turn")
    streams = {"thread": stream}
    stream["content_blocks"] = [{"type": "thread_item", "item": value} for value in (None, [], {"type": "sleep"})]
    event = {"item": {"type": "sleep", "id": "s", "duration_ms": 10}, "turn_id": "turn", "message_id": "message"}
    apply_stream_event(streams, "thread", "item.completed", {**event, "completed_at_ms": 35})
    assert get_stream_content_blocks(stream)[-1]["item"]["startedAtMs"] is None
    for timestamp in (20, 25):
        apply_stream_event(streams, "thread", "item.started", {**event, "started_at_ms": timestamp})
    assert get_stream_content_blocks(stream)[3:] == [{"type": "thread_item", "item": {
        "id": "s", "type": "sleep", "durationMs": 10, "startedAtMs": 20, "completedAtMs": 35}}]


@pytest.mark.asyncio
@pytest.mark.parametrize("durations, interrupt", [((3,), False), ((3, 7), False), ((30000,), True), ((3, 30000), True)])
async def test_sleep_ws_reconnect_and_reopened_store_keep_completed_sleeps(
    live_websocket_workspace, tmp_path, monkeypatch, durations, interrupt,
):
    workspace = live_websocket_workspace
    store = tmp_path / "conversations"
    monkeypatch.setattr("backend.ws.handler.CONVERSATION_DATA_DIR", store)
    settings = _isolate_settings_env(monkeypatch, tmp_path)

    async def respond(request, _, writer):
        if request.index <= len(durations):
            frames = _provider_tool_item(request.index, {"type": "function_call", "id": f"fn{request.index}",
                "call_id": "sleep1", "status": "completed", "namespace": "clock", "name": "sleep",
                "arguments": json.dumps({"duration_ms": durations[request.index - 1]})})
        else:
            frames = _provider_final(f"resp{request.index}", "Done.")
        await send_sse(writer, frames)

    def run_turn():
        with TestClient(app) as client, live_websocket(client, "sleep-test") as ws:
            _receive_until_event(ws, "llm.model.updated")
            session = _state.ws_manager.get_session("sleep-test")
            conv = session.conversation_repo.create_conversation(title="Sleep test", workspace_root=str(workspace),
                memory_mode="none", permission_mode="bypass")
            session.active_conversation_id = conv.id
            if interrupt:
                ws.send_json({"type": "user_message", "conversation_id": conv.id, "user_message_id": "sleep-user",
                    "assistant_message_id": "sleep-answer", "client_command_id": "sleep-start", "content": "Sleep."})
                events = []
                for _ in range(200):
                    event = ws.receive_json()
                    events.append(event)
                    if event["type"] == "item.started" and event["item"].get("duration_ms") == durations[-1]:
                        break
                    assert event["type"] != "done"
                else:
                    pytest.fail("Missing sleep start")
                ws.send_json({"type": "interrupt", "conversation_id": conv.id, "turn_id": event["turn_id"],
                              "client_command_id": "sleep-stop"})
                events.extend(receive_done(ws, "sleep-answer"))
            else:
                events = send_user(ws, conv.id, user_id="sleep-user", answer_id="sleep-answer")
            wait_idle(client, session, conv.id)
            assert events[-1]["status"] == ("cancelled" if interrupt else "completed")
            return conv.id, [e for e in events if (e.get("item") or {}).get("type") == "sleep"]

    def resume_interrupted_turn(tid):
        _state.ws_manager.reset_for_tests()
        with TestClient(app) as client, live_websocket(client, "sleep-resume") as ws:
            _receive_until_event(ws, "llm.model.updated")
            ws.send_json({"type": "conversation.switch", "conversation_id": tid})
            _receive_until_event(ws, "conversation.switched", conversation_id=tid, is_hydrating=False, max_attempts=100)
            events = send_user(ws, tid, user_id="resume-user", answer_id="resume-answer", content="Continue after sleep.")
            wait_idle(client, _state.ws_manager.get_session("sleep-resume"), tid)
            assert events[-1]["status"] == "completed"

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config["features"]["sleep_tool"] = {"mode": "always_on"}
        settings.write_text(json.dumps(config))
        tid, events = await asyncio.to_thread(run_turn)
        assert len(endpoint.requests) == len(durations) + int(not interrupt)
        restored = ConversationRepository(store).get_conversation(tid).transcript[-1]
        if interrupt:
            await asyncio.to_thread(resume_interrupted_turn, tid)
            assert len(endpoint.requests) == len(durations) + 1
            # The desktop retains only completed sleep items. Responses still
            # needs one output for each call, even when the call ID repeats.
            inputs = endpoint.requests[-1].body["input"]
            replay = [item for item in inputs if item.get("call_id") == "sleep1"]
            assert [item["type"] for item in replay] == ["function_call", "function_call_output"] * len(durations)
            assert tuple(json.loads(item["arguments"])["duration_ms"] for item in replay[::2]) == durations
            outputs = [item["output"] for item in replay[1::2]]
            assert all(output.endswith("Sleep completed.") for output in outputs[:-1])
            assert outputs[-1].startswith("aborted by user after ")
            users = [json.dumps(item["content"]) for item in inputs if item.get("role") == "user"]
            assert sum("<turn_aborted>" in content for content in users[:-1]) == 1
            assert "Continue after sleep." in users[-1]

    previous_end = 0
    completed = durations[:-1] if interrupt else durations
    pairs = events[:-1] if interrupt else events
    for duration, start, end in zip(completed, pairs[::2], pairs[1::2], strict=True):
        assert (start["type"], end["type"]) == ("item.started", "item.completed")
        assert start["item"] == end["item"] == {"type": "sleep", "id": "sleep1", "duration_ms": duration}
        assert end["completed_at_ms"] >= start["started_at_ms"] == end["started_at_ms"] > 0
        assert start["started_at_ms"] >= previous_end
        previous_end = end["completed_at_ms"]
    if interrupt:
        assert events[-1]["type"] == "item.started"
        assert events[-1]["item"] == {"type": "sleep", "id": "sleep1", "duration_ms": durations[-1]}
        assert events[-1]["started_at_ms"] >= previous_end
    streams = {tid: create_stream_state(tid, "sleep-answer", events[0]["turn_id"])}
    persisted = []
    for index, event in enumerate(events):
        apply_stream_event(streams, tid, event["type"], event)
        expected = {"type": "thread_item", "item": {"id": "sleep1", "type": "sleep", "durationMs": durations[index // 2],
            "startedAtMs": events[0]["started_at_ms"], "completedAtMs": events[1]["completed_at_ms"] if index else None}}
        assert get_stream_content_blocks(streams[tid]) == [expected]
        if event["type"] == "item.completed":
            persisted = [expected]
    # rollout/src/policy.rs:215,231–245 keeps completed sleeps only. Stopping
    # a later sleep with the same ID must not change the earlier payload.
    assert [block for block in restored["blocks"] if block["type"] == "thread_item"] == persisted
    # The development tool trace remains distinct from the sleep lifecycle.
    assert any(t["id"] == "sleep1" and t["visibility"] == "debug" for t in restored["tool_calls"])
