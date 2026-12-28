from __future__ import annotations

from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from backend.api import _state
from backend.main import app
from tests.api.test_conversations import _install_noop_llm, _receive_until_event


@pytest.mark.parametrize("outcome", ["pending", "error", "complete"])
def test_interrupt_reports_tree_cleanup_outcome_to_its_client(tmp_path, monkeypatch, outcome):
    _install_noop_llm(monkeypatch)
    monkeypatch.setattr("backend.main.CONVERSATION_DATA_DIR", tmp_path, raising=False)
    monkeypatch.setattr("backend.ws.handler.CONVERSATION_DATA_DIR", tmp_path, raising=False)
    stop_children = AsyncMock(return_value=outcome == "complete")
    if outcome == "error":
        stop_children.side_effect = OSError("child writer could not close")

    with TestClient(app) as client:
        session_id = f"tree-cleanup-receipt-{outcome}"
        command_id = f"stop-with-cleanup-receipt-{outcome}"
        with client.websocket_connect(f"/ws?session_id={session_id}") as websocket:
            _receive_until_event(websocket, "llm.model.updated")
            session = _state.ws_manager.get_session(session_id)
            from backend.agent.runtime import default_runtime

            monkeypatch.setattr(default_runtime(), "stop_subagent_tasks_for_task", stop_children)
            owner = session.conversation_repo.create_conversation(title="Stop cleanup owner")
            session.active_conversation_id = owner.id
            session._conversation_streams[owner.id] = {
                "turn_id": "turn-being-stopped", "message_id": "message-being-stopped",
                "terminal_fenced": False,
            }
            session.run_manager.run_task_ids[owner.id] = "task-being-stopped"
            requested = []
            cancel_task = session.task_manager.cancel

            def record_cancel(task_id):
                requested.append(task_id)
                return cancel_task(task_id)

            monkeypatch.setattr(session.task_manager, "cancel", record_cancel)
            try:
                websocket.send_json({
                    "type": "interrupt", "conversation_id": owner.id,
                    "turn_id": "turn-being-stopped", "message_id": "message-being-stopped",
                    "client_command_id": command_id,
                })
                receipt = _receive_until_event(websocket, "command.result")
                assert receipt["command"] == "interrupt"
                assert receipt["client_command_id"] == command_id
                assert receipt["level"] == ("success" if outcome == "complete" else "error")
                stop_children.assert_awaited_once_with("task-being-stopped", reason="user_interrupted")
                assert requested == ["task-being-stopped"]
                if outcome != "complete":
                    assert "Stop encountered errors while settling execution" in receipt["message"]
            finally:
                session.run_manager.run_task_ids.pop(owner.id)
