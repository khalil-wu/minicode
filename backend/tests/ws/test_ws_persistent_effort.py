"""Codex 37103d7f, protocol/src/openai_models/reasoning_effort.rs and core/src/client.rs."""
from __future__ import annotations

import asyncio
from dataclasses import replace
import json
import re

from fastapi.testclient import TestClient
import pytest

from backend.api import _state
from backend.conversations.repository import ConversationRepository
from backend.llm.model_selection import clamp_model_thinking_level, model_thinking_levels
from backend.llm.provider_contracts import ModelDefinition
from backend.llm.reasoning_effort import reasoning_effort_wire_map, reasoning_effort_wire_value
from backend.main import app
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_dynamic_rpc import _provider_tool_item
from backend.tests.app_server.test_app_server_message_phase import _isolate_settings_env, _write_phase_settings
from backend.tests.app_server.test_app_server_provider_permission_tool_chain import _provider_final
from backend.tests.support.websocket_fixture import live_websocket, live_websocket_workspace, receive_done, send_user, wait_idle
from tests.api.test_conversations import _receive_until_event


def test_persistent_alias_does_not_admit_a_model_or_replace_ordinary_effort():
    local = ModelDefinition(provider="phase_fixture", id="sleep-local", name="Local", api="openai-responses",
        base_url="http://127.0.0.1:1", reasoning=True, thinking_level_map={"ultra": "medium"},
        reasoning_effort_levels=("low", "medium", "ultra", "persistent"))
    levels = model_thinking_levels(local)
    assert levels == local.reasoning_effort_levels
    assert clamp_model_thinking_level("high", levels) == "ultra"
    assert reasoning_effort_wire_map(local.id, levels, "chat") == {}
    assert reasoning_effort_wire_value(local.id, "persistent", "chat") == "persistent"
    assert reasoning_effort_wire_value(local.id, "persistent", local.api) == "disabled"
    assert reasoning_effort_wire_map(local.id, ("low", "medium")) == {}
    assert "persistent" not in model_thinking_levels(replace(local, reasoning_effort_levels=("medium",)))
    assert "persistent" not in model_thinking_levels(replace(local, thinking_level_map={"persistent": None}))
    assert "persistent" not in model_thinking_levels(replace(local, reasoning=False))


@pytest.mark.asyncio
async def test_desktop_retains_requested_effort_but_sends_resolved_responses_value(
    live_websocket_workspace, tmp_path, monkeypatch,
):
    workspace = live_websocket_workspace
    store = tmp_path / "conversations"
    monkeypatch.setattr("backend.ws.handler.CONVERSATION_DATA_DIR", store)
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    catalog = tmp_path / "models.json"
    levels = ["low", "medium", "persistent"]
    catalog.write_text(json.dumps({"models": [{
        "slug": "sleep-local", "context_window": 128000, "max_context_window": 128000,
        "supported_reasoning_levels": levels, "default_reasoning_level": "medium",
    }]}))

    async def respond(request, _, writer):
        await send_sse(writer, _provider_final(f"resp-{request.index}", "Done."))

    def run():
        with TestClient(app) as client, live_websocket(client, "effort-test") as ws:
            _receive_until_event(ws, "llm.model.updated")
            session = _state.ws_manager.get_session("effort-test")
            conv = session.conversation_repo.create_conversation(
                title="Effort test", workspace_root=str(workspace), memory_mode="none",
            )
            session.active_conversation_id = conv.id
            selections = []
            for i, effort in enumerate(("persistent", "low", "persistent")):
                ws.send_json({"type": "llm.config.set", "provider": "phase_fixture", "conversation_id": conv.id,
                    "reasoning_effort": effort, "source": "frontend.footer", "client_command_id": f"config-{i}"})
                selected = _receive_until_event(ws, "llm.model.updated", reasoning_effort=effort)
                _receive_until_event(ws, "command.result", client_command_id=f"config-{i}")
                events = send_user(ws, conv.id, user_id=f"user-{i}", answer_id=f"answer-{i}")
                wait_idle(client, session, conv.id)
                assert events[-1]["status"] == "completed"
                assert session.conversation_repo.get_conversation_summary(conv.id).model_selection["reasoning_effort"] == effort
                starts = [e for e in events if e["type"] == "agent.run.started" and e.get("role") == "main"]
                assert [e.get("requested_reasoning_effort") for e in starts] == [effort]
                selections.append(selected)
            return conv.id, selections

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config.update(model="sleep-local", model_catalog_json=str(catalog))
        settings.write_text(json.dumps(config))
        conversation_id, selections = await asyncio.to_thread(run)

    assert ConversationRepository(store).get_conversation_summary(conversation_id).model_selection["reasoning_effort"] == "persistent"
    wire = ["disabled", "low", "disabled"]
    assert [request.body["reasoning"]["effort"] for request in endpoint.requests] == wire
    assert [event["wire_reasoning_effort"] for event in selections] == wire
    for event in selections:
        assert event["reasoning_effort_levels"] == levels
        assert event["reasoning_effort_wire_map"] == {"persistent": "disabled"}


@pytest.mark.asyncio
@pytest.mark.parametrize("interrupt", [False, True])
async def test_desktop_steer_wakes_sleep_and_user_stop_retains_aborted_output(
    live_websocket_workspace, tmp_path, monkeypatch, interrupt,
):
    workspace = live_websocket_workspace
    store = tmp_path / "conversations"
    monkeypatch.setattr("backend.ws.handler.CONVERSATION_DATA_DIR", store)
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    catalog = tmp_path / "models.json"
    catalog.write_text(json.dumps({"models": [{"slug": "sleep-local", "supported_reasoning_levels": ["low", "persistent"]}]}))

    async def respond(request, _, writer):
        if request.index == 1:
            frames = _provider_tool_item(1, {"type": "function_call", "id": "fn1", "call_id": "sleep1",
                "status": "completed", "namespace": "clock", "name": "sleep", "arguments": '{"duration_ms":30000}'})
        else:
            frames = _provider_final(f"resp-{request.index}", "Done.")
        await send_sse(writer, frames)

    def run():
        with TestClient(app) as client, live_websocket(client, "sleep-test") as ws:
            _receive_until_event(ws, "llm.model.updated")
            session = _state.ws_manager.get_session("sleep-test")
            conv = session.conversation_repo.create_conversation(
                title="Sleep", workspace_root=str(workspace), memory_mode="none", permission_mode="bypass")
            session.active_conversation_id = conv.id
            ws.send_json({"type": "llm.config.set", "provider": "phase_fixture", "conversation_id": conv.id,
                "reasoning_effort": "persistent", "source": "frontend.footer", "client_command_id": "config"})
            _receive_until_event(ws, "command.result", client_command_id="config")
            ws.send_json({"type": "user_message", "conversation_id": conv.id, "content": "Begin.",
                "user_message_id": "user", "assistant_message_id": "answer", "client_command_id": "initial"})
            started = _receive_until_event(ws, "item.started", tool_call_id="sleep1", max_attempts=200)
            assert started["item"] == {"type": "sleep", "id": "sleep1", "duration_ms": 30000}
            if interrupt:
                ws.send_json({"type": "interrupt", "conversation_id": conv.id, "client_command_id": "stop",
                    "turn_id": started["turn_id"]})
            else:
                ws.send_json({"type": "user_message", "conversation_id": conv.id, "content": "Continue.",
                    "user_message_id": "steer-user", "assistant_message_id": "steer-answer", "client_command_id": "steer",
                    "streaming_behavior": "steer", "expected_turn_id": started["turn_id"]})
            events = receive_done(ws, "answer")
            wait_idle(client, session, conv.id)
            assert events[-1]["turn_id"] == started["turn_id"]
            assert events[-1]["status"] == ("cancelled" if interrupt else "completed")
            items = [e["item"] for e in events if e["type"] == "item.completed"]
            assert [i["type"] for i in items] == ([] if interrupt else ["sleep", "user_message", "agent_message"])
            restored = ConversationRepository(store).get_conversation(conv.id)
            [result] = [m for m in restored.context_snapshot["history"] if m.get("tool_call_id") == "sleep1"]
            continued = send_user(ws, conv.id, user_id="later", answer_id="next", content="After stop or wake.")
            wait_idle(client, session, conv.id)
            assert continued[-1]["status"] == "completed"
            return result["content"]

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config.update(model="sleep-local", model_catalog_json=str(catalog))
        config["features"]["sleep_tool"] = {"mode": "always_on"}
        settings.write_text(json.dumps(config))
        saved_output = await asyncio.to_thread(run)
    assert len(endpoint.requests) == (2 if interrupt else 3)
    for request in endpoint.requests[1:]:
        assert request.body["reasoning"]["effort"] == "disabled"
        [result] = [i for i in request.body["input"] if i["type"] == "function_call_output"]
        assert result["call_id"] == "sleep1" and result["output"] == saved_output
        if interrupt:
            assert re.fullmatch(r"aborted by user after [0-9]+[.][0-9]s", saved_output)
        else:
            assert saved_output.endswith(" seconds\nSleep interrupted by new input.")
            assert sum(part.get("text") == "Continue." for item in request.body["input"]
                if item.get("role") == "user" for part in item["content"]) == 1
