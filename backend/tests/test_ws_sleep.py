"""Codex thread_history.rs:732-822, 2598-2655 on the interactive desktop socket."""
from __future__ import annotations

import asyncio
import json

from fastapi.testclient import TestClient
import pytest

from backend.api import _state
from backend.conversations.repository import ConversationRepository
from backend.main import app
from backend.tests.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.test_app_server_dynamic_rpc import _provider_tool_item
from backend.tests.test_app_server_message_phase import _isolate_settings_env, _write_phase_settings
from backend.tests.test_app_server_provider_permission_tool_chain import _provider_final
from backend.tests.websocket_fixture import live_websocket_workspace, live_websocket, send_user, wait_idle
from backend.ws.stream_state import apply_stream_event, create_stream_state, get_stream_content_blocks
from tests.test_conversations import _receive_until_event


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
@pytest.mark.parametrize("durations", [(3,), (3, 7)])
async def test_sleep_ws_reconnect_and_reopened_store_share_the_runtime_item(
    live_websocket_workspace, tmp_path, monkeypatch, durations,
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
            events = send_user(ws, conv.id, user_id="sleep-user", answer_id="sleep-answer")
            wait_idle(client, session, conv.id)
            assert events[-1]["status"] == "completed"
            return conv.id, [e for e in events if (e.get("item") or {}).get("type") == "sleep"]

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config["features"]["sleep_tool"] = {"mode": "always_on"}
        settings.write_text(json.dumps(config))
        tid, events = await asyncio.to_thread(run_turn)

    previous_end = 0
    for duration, start, end in zip(durations, events[::2], events[1::2], strict=True):
        assert (start["type"], end["type"]) == ("item.started", "item.completed")
        assert start["item"] == end["item"] == {"type": "sleep", "id": "sleep1", "duration_ms": duration}
        assert end["completed_at_ms"] >= start["started_at_ms"] == end["started_at_ms"] > 0
        assert start["started_at_ms"] >= previous_end
        previous_end = end["completed_at_ms"]
    streams = {tid: create_stream_state(tid, "sleep-answer", events[0]["turn_id"])}
    for index, event in enumerate(events):
        apply_stream_event(streams, tid, event["type"], event)
        expected = {"type": "thread_item", "item": {"id": "sleep1", "type": "sleep", "durationMs": durations[index // 2],
            "startedAtMs": events[0]["started_at_ms"], "completedAtMs": events[1]["completed_at_ms"] if index else None}}
        assert get_stream_content_blocks(streams[tid]) == [expected]
    restored = ConversationRepository(store).get_conversation(tid).transcript[-1]
    assert [block for block in restored["blocks"] if block["type"] == "thread_item"] == [expected]
    # The development tool trace remains distinct from the sleep lifecycle.
    assert any(t["id"] == "sleep1" and t["visibility"] == "debug" for t in restored["tool_calls"])
