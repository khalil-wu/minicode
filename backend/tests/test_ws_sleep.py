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


@pytest.mark.asyncio
async def test_sleep_ws_reconnect_and_reopened_store_share_the_runtime_item(live_websocket_workspace, tmp_path, monkeypatch):
    workspace = live_websocket_workspace
    store = tmp_path / "conversations"
    monkeypatch.setattr("backend.ws.handler.CONVERSATION_DATA_DIR", store)
    settings = _isolate_settings_env(monkeypatch, tmp_path)

    async def respond(request, _, writer):
        if request.index == 1:
            frames = _provider_tool_item(1, {"type": "function_call", "id": "fn1", "call_id": "sleep1",
                "status": "completed", "namespace": "clock", "name": "sleep", "arguments": '{"duration_ms":3}'})
        else:
            frames = _provider_final("resp2", "Done.")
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
        tid, (start, end) = await asyncio.to_thread(run_turn)

    assert (start["type"], end["type"]) == ("item.started", "item.completed")
    assert start["item"] == end["item"] == {"type": "sleep", "id": "sleep1", "duration_ms": 3}
    assert end["completed_at_ms"] >= start["started_at_ms"] == end["started_at_ms"] > 0
    streams = {tid: create_stream_state(tid, "sleep-answer", start["turn_id"])}
    for event in (start, end):
        apply_stream_event(streams, tid, event["type"], event)
        expected = {"type": "thread_item", "item": {"id": "sleep1", "type": "sleep", "durationMs": 3,
            "startedAtMs": start["started_at_ms"], "completedAtMs": event.get("completed_at_ms")}}
        assert get_stream_content_blocks(streams[tid]) == [expected]
    restored = ConversationRepository(store).get_conversation(tid).transcript[-1]
    assert [block for block in restored["blocks"] if block["type"] == "thread_item"] == [expected]
    # The development tool trace remains distinct from the sleep lifecycle.
    assert any(t["id"] == "sleep1" and t["visibility"] == "debug" for t in restored["tool_calls"])
