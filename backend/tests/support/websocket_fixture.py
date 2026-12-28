"""Trusted workspace and real WebSocket support shared by admission tests."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
import json

import pytest

from backend.skills.loader import SkillLoader


@pytest.fixture
def live_websocket_workspace(tmp_path, monkeypatch):
    monkeypatch.setenv("OPENAI_MODEL", "gpt-5.4")
    monkeypatch.setenv("OPENAI_AVAILABLE_MODELS", "gpt-5.4")
    monkeypatch.setattr("backend.main.CONVERSATION_DATA_DIR", tmp_path / "conversations", raising=False)
    root = tmp_path / "project"
    root.mkdir()
    trust_file = tmp_path / "trusted_workspaces.json"
    trust_file.write_text(json.dumps({"roots": [str(root)]}), encoding="utf-8")
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", trust_file)
    (root / "AGENTS.md").write_text("PROJECT_CONTEXT_BOUNDARY: inspect actual saved state.\n", encoding="utf-8")
    skill = root / "skills" / "state-reader" / "SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("---\nname: state-reader\ndescription: CAPTURED_SKILL_BOUNDARY\n---\nInspect the actual state.\n", encoding="utf-8")
    monkeypatch.setattr(SkillLoader, "_search_dirs", lambda self: [("user", root / "skills")])
    return root


@contextmanager
def live_websocket(client, session_id):
    with client.websocket_connect(f"/ws?session_id={session_id}") as websocket:
        async def receive_with_deadline():
            async with asyncio.timeout(20):
                return await websocket._send_rx.receive()
        websocket.receive = lambda: websocket.portal.call(receive_with_deadline)
        yield websocket


def receive_done(websocket, message_id):
    events = []
    for _ in range(200):
        event = websocket.receive_json()
        events.append(event)
        if event.get("type") == "done" and event.get("message_id") == message_id:
            return events
        if event.get("type") == "command.result" and event.get("level") == "error":
            raise AssertionError(events)
    raise AssertionError(f"No terminal event for {message_id}: {events}")


def send_user(websocket, conversation_id, *, user_id, answer_id, context=None, **fields):
    websocket.send_json({"type": "user_message", "conversation_id": conversation_id,
        "user_message_id": user_id, "assistant_message_id": answer_id,
        "client_command_id": f"command:{answer_id}", "content": "Inspect the saved chart state",
        **({"passive_context": context} if context is not None else {}), **fields})
    return receive_done(websocket, answer_id)


def wait_idle(client, session, conversation_id):
    async def drain():
        running = session.running_agent_task_for(conversation_id)
        if running is not None:
            await asyncio.wait_for(asyncio.shield(running), 20)
    client.portal.call(drain)
