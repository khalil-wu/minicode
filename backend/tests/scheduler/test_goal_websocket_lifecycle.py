import asyncio
import os
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.agent.message import AgentEvent
from backend.agent.query_engine import QueryEngine
from backend.agent.run_context import RunContext
from backend.agent.runtime import default_runtime
from backend.config import AppConfig, LLMSettings
from backend.feature_flags import FeatureFlags
from backend.services.goal_runtime import GoalTurnAccounting, new_goal
from backend.tests.agents.test_agent_runner_done_fallback import _Session, _NoopLLM, _admit_runner_turn, _run_session_scenario
from backend.ws.event_outbox import EventOutbox
from backend.ws.handler import WebSocketSession


class _Socket:
    def __init__(self, events):
        self.events = events

    async def send_json(self, payload):
        self.events.append(payload)


class _PayloadSession(_Session):
    # Keep the production method and its required keyword-only log_context;
    # actual outbox validation and persistence run behind the recording socket.
    send_payload = WebSocketSession.send_payload
    emit_command_result = WebSocketSession.emit_command_result

    def refresh_llm_selection(self):
        return False

    def __init__(self, tmp_path, events, runner_events=None):
        super().__init__(tmp_path, events, runner_events=runner_events)
        self.event_outbox = EventOutbox(session_id=self.session_id, websocket=_Socket(events),
            replay_root=Path(os.environ["MINICODE_STATE_ROOT"]) / "goal-ws-replay", replay_limit=200,
            cleanup_tasks=self.cleanup_tasks, has_active_run=lambda: False,
            requires_conversation_owner=lambda kind, payload: kind in {"goal.updated", "conversation.summary.updated"},
            workspace_scoped_event_types=())


def configure_runner(monkeypatch):
    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda cwd=None, **kwargs: AppConfig(llm=LLMSettings(api_key="offline")))
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr("backend.ws.agent_runner.get_available_models", lambda provider="openai": ["gpt-test"])
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda config, model_override=None, **kwargs: _NoopLLM())


async def drain(session):
    await session.event_outbox.drain_delivery()
    await session.event_outbox.drain_persistence()


@pytest.mark.parametrize("status,goal_status", [("completed", "active"), ("failed", "blocked")])
def test_terminal_goal_delivery_uses_latest_revision_and_preserves_projection_receipt(tmp_path, monkeypatch, status, goal_status):
    configure_runner(monkeypatch)
    events = []
    session = _PayloadSession(tmp_path, events)
    repository = session.conversation_repo
    repository.update_goal(session.active_conversation_id, new_goal("Explicit user goal"))
    thread = session.execution_contexts.thread_runtime(repository.store_instance_id(), session.active_conversation_id)
    accounting = GoalTurnAccounting(repository, session.active_conversation_id, wall_clock=thread.goal_wall_clock)
    owner = RunContext(conversation_repository=repository, goal_accounting=accounting)

    async def runner(**kwargs):
        await _admit_runner_turn(kwargs)
        yield AgentEvent.agent_message_completed("Actual retained progress", source="model_final")
        yield AgentEvent.done(status=status, reason="completed" if status == "completed" else "api_error")
    session.query_engine = QueryEngine(runner=runner)

    async def scenario():
        await session._run_agent_locked("Continue the explicit goal", conversation_id=session.active_conversation_id,
            metadata={"agent_runtime": default_runtime(), "assistant_message_id": "assistant-goal", "user_message_id": "user-goal"},
            run_context=owner)
        await drain(session)
    _run_session_scenario(session, scenario())
    current = repository.get_conversation(session.active_conversation_id)
    goal_event = next(event for event in events if event["type"] == "goal.updated" and event["source"] == "turn_completed")
    summary_event = next(event for event in events if event["type"] == "conversation.summary.updated")
    assert goal_event["revision"] == summary_event["revision"] == current.revision == accounting.revision
    assert summary_event["updated_at"] == current.updated_at
    assert goal_event["goal"]["status"] == current.goal["status"] == goal_status
    assert current.transcript[-1]["content"] == "Actual retained progress"
    assert not any(event.get("error_code") == "conversation.persistence_failed" for event in events)
    commits = [event for event in owner.execution_journal.read_events()
        if event.payload.get("lifecycle") == "conversation_projection_committed"]
    assert commits and commits[-1].payload["conversation_revision"] < current.revision


@pytest.mark.parametrize("cancelled", [False, True])
def test_goal_setup_failure_and_cancel_publish_with_the_actual_session_sender(tmp_path, monkeypatch, cancelled):
    events = []
    session = _PayloadSession(tmp_path, events)
    session.conversation_repo.update_goal(session.active_conversation_id, new_goal("Explicit setup goal"))
    async def stopped(*args, **kwargs):
        if cancelled:
            raise asyncio.CancelledError
        raise RuntimeError("Actual pre-admission setup failure")
    monkeypatch.setattr(session, "_run_agent_locked", stopped)

    async def scenario():
        if cancelled:
            with pytest.raises(asyncio.CancelledError):
                await session._run_agent("Continue", conversation_id=session.active_conversation_id)
        else:
            await session._run_agent("Continue", conversation_id=session.active_conversation_id)
        await drain(session)
    _run_session_scenario(session, scenario())
    current = session.conversation_repo.get_conversation(session.active_conversation_id)
    update = next(event for event in events if event["type"] == "goal.updated")
    assert update["source"] == ("turn_cancelled" if cancelled else "startup_error")
    assert update["revision"] == current.revision
    assert update["goal"] == current.goal
    assert current.goal["_continuation_pending"] is False
    assert current.goal["_execution_failures"] == 0
    assert current.goal["status"] == ("active" if cancelled else "blocked")


@pytest.mark.parametrize("activity,goal_status", [("question", "active"), ("summary", "active"),
    ("process_text", "active"), ("raw_reasoning", "blocked"), ("transport", "blocked"), ("empty", "blocked"),
    ("no_final_item", "active")])
def test_automatic_goal_audit_uses_actual_items_and_summary_events(tmp_path, monkeypatch, activity, goal_status):
    from backend.agent.loop_process_events import model_process_text_event

    configure_runner(monkeypatch)
    events = []
    session = _PayloadSession(tmp_path, events)
    repository = session.conversation_repo
    repository.update_goal(session.active_conversation_id, {**new_goal("Explicit automatic goal"), "_empty_turns": 2})
    thread = session.execution_contexts.thread_runtime(repository.store_instance_id(), session.active_conversation_id)
    accounting = GoalTurnAccounting(repository, session.active_conversation_id, wall_clock=thread.goal_wall_clock, automatic=True)
    owner = RunContext(conversation_repository=repository, goal_accounting=accounting)

    async def runner(**kwargs):
        await _admit_runner_turn(kwargs)
        if activity == "question":
            yield AgentEvent(type="item.completed", data={"item": {"id": "actual-question", "type": "agent_message",
                "text": "", "source": "async", "status": "completed", "questions": [{"title": "Actual question"}]}})
        elif activity in {"summary", "raw_reasoning"}:
            yield AgentEvent.thinking_chunk("Actual reasoning", source="provider",
                provider_reasoning_type="reasoning_summary_text" if activity == "summary" else "reasoning_content")
        elif activity == "process_text":
            yield model_process_text_event("Actual completed commentary", [], iteration_id="actual-iteration", source="commentary")
        elif activity == "transport":
            yield AgentEvent.stream_event(provider="fixture", event_type="transport_activity", data={"received": True}, sdk_only=True)
        if activity != "no_final_item":
            yield AgentEvent.agent_message_completed("", source="model_final")
        yield AgentEvent.done(status="completed", reason="completed")
    session.query_engine = QueryEngine(runner=runner)

    async def scenario():
        await session._run_agent_locked("Continue the explicit goal", conversation_id=session.active_conversation_id,
            metadata={"agent_runtime": default_runtime(), "assistant_message_id": "assistant-goal", "user_message_id": "user-goal"},
            run_context=owner)
        await drain(session)
    _run_session_scenario(session, scenario())
    current = repository.get_conversation_summary(session.active_conversation_id)
    updated = next(event for event in events if event["type"] == "goal.updated" and event["source"] == "turn_completed")
    assert updated["goal"]["status"] == current.goal["status"] == goal_status
    assert current.goal["_empty_turns"] == (0 if goal_status == "active" else 3)
    assert current.goal["_execution_failures"] == 0
    assert next(event for event in events if event["type"] == "done")["status"] == "completed"
    assert next(event for event in events if event["type"] == "agent.run.completed")["status"] == "completed"
    assert not any(event.get("error_type") == "missing_final_answer" for event in events)


@pytest.mark.parametrize("status,reason,goal_status,empty_turns", [
    ("failed", "api_error", "blocked", 0), ("cancelled", "user_interrupted", "blocked", 3),
])
def test_goal_audit_preserves_actual_provider_failure_and_cancelled_terminal(tmp_path, monkeypatch, status, reason, goal_status, empty_turns):
    configure_runner(monkeypatch)
    events = []
    session = _PayloadSession(tmp_path, events)
    repository = session.conversation_repo
    repository.update_goal(session.active_conversation_id, {**new_goal("Explicit interrupted goal"), "_empty_turns": 2})
    thread = session.execution_contexts.thread_runtime(repository.store_instance_id(), session.active_conversation_id)
    accounting = GoalTurnAccounting(repository, session.active_conversation_id, wall_clock=thread.goal_wall_clock, automatic=True)
    owner = RunContext(conversation_repository=repository, goal_accounting=accounting)

    async def runner(**kwargs):
        await _admit_runner_turn(kwargs)
        yield AgentEvent.agent_message_completed("", source="model_final")
        if status == "cancelled":
            raise asyncio.CancelledError
        yield AgentEvent.error("Actual provider terminal error", recoverable=True, error_type="api_error")
        yield AgentEvent.done(status=status, reason=reason)
    session.query_engine = QueryEngine(runner=runner)

    async def scenario():
        await session._run_agent_locked("Continue the explicit goal", conversation_id=session.active_conversation_id,
            metadata={"agent_runtime": default_runtime(), "assistant_message_id": "assistant-goal", "user_message_id": "user-goal"},
            run_context=owner)
        await drain(session)
    _run_session_scenario(session, scenario())
    current = repository.get_conversation(session.active_conversation_id)
    terminal = next(event for event in events if event["type"] == "done")
    assert terminal["status"] == current.transcript[-1]["terminal_status"] == status
    assert current.transcript[-1]["termination_reason"] == reason
    assert current.goal["status"] == goal_status and current.goal["_empty_turns"] == empty_turns
    assert current.goal["_execution_failures"] == 0
    assert not any(event.get("error_type") == "missing_final_answer" for event in events)
    if status == "failed":
        assert any(event.get("error_type") == "api_error" and event.get("message") == "Actual provider terminal error" for event in events)


def test_goal_delivery_failure_cannot_reclassify_a_committed_terminal_as_a_projection_failure(tmp_path, monkeypatch):
    configure_runner(monkeypatch)
    events = []
    session = _PayloadSession(tmp_path, events)
    session.conversation_repo.update_goal(session.active_conversation_id, new_goal("Explicit goal with transport failure"))
    thread = session.execution_contexts.thread_runtime(session.conversation_repo.store_instance_id(), session.active_conversation_id)
    accounting = GoalTurnAccounting(session.conversation_repo, session.active_conversation_id, wall_clock=thread.goal_wall_clock)
    owner = RunContext(conversation_repository=session.conversation_repo, goal_accounting=accounting)
    original = session.event_outbox.send_payload
    async def send(payload, *, connection_generation=None, log_context, envelope=True, wait_for_delivery=True):
        if payload["type"] == "goal.updated":
            raise OSError("Actual goal transport failure")
        return await original(payload, connection_generation=connection_generation, log_context=log_context,
            envelope=envelope, wait_for_delivery=wait_for_delivery)
    monkeypatch.setattr(session.event_outbox, "send_payload", send)

    async def scenario():
        with pytest.raises(OSError, match="Actual goal transport failure"):
            await session._run_agent_locked("Continue", conversation_id=session.active_conversation_id,
                metadata={"agent_runtime": default_runtime(), "assistant_message_id": "assistant-goal", "user_message_id": "user-goal"},
                run_context=owner)
        await drain(session)
    _run_session_scenario(session, scenario())
    current = session.conversation_repo.get_conversation(session.active_conversation_id)
    assert current.transcript[-1]["terminal_status"] == "completed"
    assert accounting.finished
    assert any(event.payload.get("lifecycle") == "conversation_projection_committed" for event in owner.execution_journal.read_events())
    assert not any(event.get("error_code") == "conversation.persistence_failed" for event in events)


def test_disabled_goal_queue_preserves_pending_saved_state_and_does_not_start_a_turn(tmp_path, monkeypatch):
    events = []
    session = _PayloadSession(tmp_path, events)
    conversation_id = session.active_conversation_id
    session.conversation_repo.update_goal(conversation_id, new_goal("Retain the pending goal"))
    before = session.conversation_repo.get_conversation(conversation_id)
    off = replace(session.config, feature_flags=FeatureFlags({"goals": False}))
    monkeypatch.setattr("backend.config.load_config", lambda **kwargs: off)
    owner = SimpleNamespace(ws_manager=None, run_manager=session.run_manager, conversation_repo=session.conversation_repo,
        running_agent_task_for=lambda _: None, start_agent_run=AsyncMock(),
        session_lifecycle=SimpleNamespace(is_shutting_down=False, workspace_root_for_conversation=lambda record: Path(record.workspace_root),
                                          recovered_input_workspace_ready=lambda conversation_id: True))
    WebSocketSession.schedule_next_queued_user_message(owner, conversation_id)
    assert not session.run_manager.is_queue_dispatching(conversation_id)
    owner.start_agent_run.assert_not_called()
    after = session.conversation_repo.get_conversation(conversation_id)
    assert after.goal == before.goal and after.revision == before.revision


def test_disabled_goal_rejects_automatic_admission_without_rewriting_accounting(tmp_path, monkeypatch):
    events = []
    session = _PayloadSession(tmp_path, events)
    conversation_id = session.active_conversation_id
    session.conversation_repo.update_goal(conversation_id, new_goal("Retain this automatic goal"))
    before = session.conversation_repo.get_conversation(conversation_id)
    off = replace(session.config, feature_flags=FeatureFlags({"goals": False}))
    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda **kwargs: off)
    enter = AsyncMock()
    monkeypatch.setattr(session, "_run_agent_locked", enter)
    owner = RunContext()
    _run_session_scenario(session, session._run_agent("Must not run", conversation_id=conversation_id,
        metadata={"_goal_continuation": before.goal["id"]}, run_context=owner))
    enter.assert_not_awaited()
    after = session.conversation_repo.get_conversation(conversation_id)
    assert owner.goal_accounting is None and after.goal == before.goal and after.revision == before.revision


def test_disabled_goals_are_not_injected_or_charged_during_an_ordinary_user_turn(tmp_path, monkeypatch):
    configure_runner(monkeypatch)
    events, observed = [], []
    session = _PayloadSession(tmp_path, events)
    conversation_id = session.active_conversation_id
    session.conversation_repo.update_goal(conversation_id, new_goal("Old goal must remain stored but inactive"))
    before = session.conversation_repo.get_conversation(conversation_id).goal
    off = replace(session.config, feature_flags=FeatureFlags({"goals": False}))
    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda **kwargs: off)
    async def runner(**kwargs):
        await _admit_runner_turn(kwargs)
        observed.append((kwargs["state"].task_summary, kwargs["run_context"].goal_accounting))
        yield AgentEvent.agent_message_completed("Actual ordinary reply", source="model_final")
        yield AgentEvent.done()
    session.query_engine = QueryEngine(runner=runner)
    owner = RunContext()
    async def scenario():
        await session._run_agent("A new ordinary user request", conversation_id=conversation_id,
            metadata={"assistant_message_id": "ordinary-answer", "user_message_id": "ordinary-user"}, run_context=owner)
        await drain(session)
    _run_session_scenario(session, scenario())
    assert observed and all(not summary and accounting is None for summary, accounting in observed)
    assert session.conversation_repo.get_conversation(conversation_id).goal == before
    assert not any(event.get("type") == "goal.updated" for event in events)


def test_archived_conversation_rejects_goal_activation_and_residual_continuation(tmp_path, monkeypatch):
    from backend.ws.handlers.conversation import handle_conversation_goal_set

    configure_runner(monkeypatch)
    events = []
    session = _PayloadSession(tmp_path, events)
    conversation_id = session.active_conversation_id
    run_calls = 0

    async def runner(**kwargs):
        nonlocal run_calls
        run_calls += 1
        await _admit_runner_turn(kwargs)
        yield AgentEvent.agent_message_completed("Should not run while archived", source="model_final")
        yield AgentEvent.done()

    session.query_engine = QueryEngine(runner=runner)
    session.conversation_repo.set_archived(conversation_id, True)
    before = session.conversation_repo.get_conversation(conversation_id)

    async def scenario():
        # 1. Updating / activating a goal on an archived conversation is rejected.
        events.clear()
        await handle_conversation_goal_set(
            session,
            {"conversation_id": conversation_id, "text": "Wake archived chat", "status": "active"},
        )
        await drain(session)
        goal_err = next(e for e in events if e.get("type") == "command.result" and e.get("command") == "goal")
        assert goal_err["level"] == "error" and goal_err["data"]["reason"] == "conversation_archived"
        current = session.conversation_repo.get_conversation(conversation_id)
        assert current.goal == before.goal and current.revision == before.revision
        assert run_calls == 0

        # 2. Show on archived conversation returns snapshot without writes or run admission.
        events.clear()
        await handle_conversation_goal_set(session, {"conversation_id": conversation_id, "action": "show"})
        await drain(session)
        show_res = next(e for e in events if e.get("type") == "command.result" and e.get("command") == "goal")
        assert show_res["level"] == "info"
        assert session.conversation_repo.get_conversation(conversation_id).revision == before.revision
        assert run_calls == 0

        # 3. Residual active+_continuation_pending goal cannot auto-dispatch or spin on archived conversation.
        session.conversation_repo.update_goal(conversation_id, new_goal("Residual goal"))
        WebSocketSession.schedule_next_queued_user_message(session, conversation_id)
        await asyncio.sleep(0.05)
        assert not session.run_manager.is_queue_dispatching(conversation_id)
        assert run_calls == 0

        # 4. Direct start_agent_run refuses archived conversations cleanly.
        with pytest.raises(RuntimeError, match="Archived conversations cannot start agent runs"):
            await WebSocketSession.start_agent_run(session, "Direct run", conversation_id=conversation_id)
        assert run_calls == 0

        # 5. Unarchiving restores goal updates and permits continuation scheduling again.
        from unittest.mock import AsyncMock

        session.conversation_repo.set_archived(conversation_id, False)
        events.clear()
        scheduled = []
        session.schedule_next_queued_user_message = lambda cid: scheduled.append(cid)
        session.send_conversation_list = AsyncMock(return_value=True)
        await handle_conversation_goal_set(
            session,
            {"conversation_id": conversation_id, "text": "Resumed after unarchive", "status": "active"},
        )
        await drain(session)
        ok_res = next(e for e in events if e.get("type") == "command.result" and e.get("command") == "goal")
        assert ok_res["level"] == "info"
        resumed = session.conversation_repo.get_conversation(conversation_id)
        assert resumed.archived is False
        assert resumed.goal["text"] == "Resumed after unarchive"
        assert resumed.goal["status"] == "active"
        assert resumed.goal["_continuation_pending"] is True
        assert scheduled == [conversation_id]

    _run_session_scenario(session, scenario())


def test_goal_attachments_and_long_objective_materialization_permissions_and_cold_restart(tmp_path: Path, monkeypatch):
    import base64
    from fastapi.testclient import TestClient

    from backend.api import _state
    from backend.attachments.store import AttachmentStore
    from backend.conversations.repository import ConversationRepository
    from backend.main import app
    from backend.permissions.checker import PermissionChecker
    from backend.permissions.context import PermissionContext
    from backend.config import PermissionSettings
    from backend.services.conversation_goal_service import GoalRequestError, normalize_goal_request
    from backend.services.goal_runtime import continuation_prompt
    from backend.tools.read_file import ReadFileTool
    from backend.tools.view_image import ViewImageTool

    goal_dir = tmp_path / "attachments"
    monkeypatch.setattr("backend.services.goal_attachment_service.GOAL_ATTACHMENT_DATA_DIR", goal_dir)

    repo = ConversationRepository(tmp_path / "conversations")
    conv_ws = repo.create_conversation(conversation_id="conv-goal-ws", workspace_root=str(tmp_path))
    conv_other = repo.create_conversation(conversation_id="conv-goal-other", workspace_root=str(tmp_path))
    conv_projectless = repo.create_conversation(conversation_id="conv-goal-noproject", workspace_root="")

    store = AttachmentStore(base_dir=tmp_path / "store")
    from io import BytesIO
    from PIL import Image

    buf = BytesIO()
    Image.new("RGB", (2, 2), color=(255, 0, 0)).save(buf, format="PNG")
    png_bytes = buf.getvalue()
    png_b64 = base64.b64encode(png_bytes).decode("ascii")
    store.save(
        artifact_id="att-png-1",
        content="",
        metadata={
            "conversation_id": conv_ws.id,
            "workspace_root": str(tmp_path),
            "attachment": {"file_name": "diagram.png", "media_type": "image/png", "kind": "image"},
        },
        native_data=png_b64,
    )
    store.save(
        artifact_id="att-paste-1",
        content="Pasted long context body\nLine 2",
        metadata={
            "conversation_id": conv_ws.id,
            "workspace_root": str(tmp_path),
            "attachment": {"file_name": "pasted-1.txt", "media_type": "text/plain", "kind": "document"},
        },
    )
    store.save(
        artifact_id="att-projectless-png",
        content="",
        metadata={
            "conversation_id": conv_projectless.id,
            "workspace_root": "",
            "attachment": {"file_name": "noproj.png", "media_type": "image/png", "kind": "image"},
        },
        native_data=png_b64,
    )

    fake_session = SimpleNamespace(
        session_id="sess-goal-test",
        conversation_repo=repo,
        attachment_store=store,
        session_lifecycle=SimpleNamespace(
            workspace_root_for_conversation=lambda record: getattr(record, "workspace_root", "") or "",
        ),
    )
    monkeypatch.setattr(_state.ws_manager, "get_session", lambda sid: fake_session if sid == "sess-goal-test" else None)

    client = TestClient(app)

    # 1. Exactly 4000 Unicode chars (including surrogate-pair emoji) stays inline with no dir created.
    inline_emoji = "😀" * 4000
    res_inline = client.post("/api/goal-attachments/materialize", json={
        "session_id": "sess-goal-test",
        "conversation_id": conv_ws.id,
        "objective": inline_emoji,
        "image_attachments": [],
        "pasted_text_attachments": [],
    })
    assert res_inline.status_code == 200
    assert res_inline.json() == {"objective": inline_emoji, "attachment_directory": None}

    # 2. Backend protocol still enforces 4000-char ceiling for raw unmaterialized strings.
    with pytest.raises(GoalRequestError, match="4000-character"):
        normalize_goal_request({"action": "set", "text": "中" * 4001})

    # 3. 4001 Unicode chars + PNG + pasted text materializes directory, files, and resolves back.
    long_text = "😀" * 4001
    res_mat = client.post("/api/goal-attachments/materialize", json={
        "session_id": "sess-goal-test",
        "conversation_id": conv_ws.id,
        "objective": long_text,
        "image_attachments": [{"artifact_id": "att-png-1", "filename": "diagram.png", "media_type": "image/png"}],
        "pasted_text_attachments": [{"artifact_id": "att-paste-1", "filename": "pasted-1.txt"}],
    })
    assert res_mat.status_code == 200
    mat_data = res_mat.json()
    att_dir = Path(mat_data["attachment_directory"])
    assert att_dir.is_dir()
    assert len(mat_data["objective"]) <= 4000
    assert mat_data["objective"].startswith("Read the Codex goal objective file at ")

    image_file = att_dir / "image-1.png"
    paste_file = att_dir / "pasted-text-1.txt"
    obj_file = att_dir / "goal-objective.md"
    assert image_file.read_bytes() == png_bytes
    assert paste_file.read_text(encoding="utf-8") == "Pasted long context body\nLine 2"
    obj_content = obj_file.read_text(encoding="utf-8")
    assert long_text in obj_content
    assert f"- [Image #1]: {image_file}" in obj_content
    assert f"- pasted text file: {paste_file}. Read this file before continuing." in obj_content

    res_resolve = client.post("/api/goal-attachments/resolve", json={
        "session_id": "sess-goal-test",
        "conversation_id": conv_ws.id,
        "objective": mat_data["objective"],
    })
    assert res_resolve.status_code == 200
    assert res_resolve.json()["materialized"] is True
    assert res_resolve.json()["objective"] == obj_content

    # Cross-conversation resolve must be rejected.
    res_cross = client.post("/api/goal-attachments/resolve", json={
        "session_id": "sess-goal-test",
        "conversation_id": conv_other.id,
        "objective": mat_data["objective"],
    })
    assert res_cross.status_code == 403

    # Continuation prompt on automatic restart keeps referenced image / objective paths.
    prompt = continuation_prompt(new_goal(mat_data["objective"]))
    assert mat_data["objective"] in prompt

    # 4. Tools & PermissionChecker allow owner read (confirm mode) and block other owner & manifest.
    checker = PermissionChecker(PermissionSettings(), workspace_root=tmp_path)
    owner_ctx = SimpleNamespace(
        conversation_id=conv_ws.id,
        workspace_root=tmp_path,
        metadata={},
        permission=PermissionContext(mode="confirm", workspace_root=tmp_path),
        model_capabilities={"supports_image_inputs": True},
    )
    other_ctx = SimpleNamespace(
        conversation_id=conv_other.id,
        workspace_root=tmp_path,
        metadata={},
        permission=PermissionContext(mode="confirm", workspace_root=tmp_path),
        model_capabilities={"supports_image_inputs": True},
    )
    assert checker.validate_file_operation(str(image_file), "read", context=owner_ctx.permission)[0] is False  # PermissionContext lacks conv id unless bound
    owner_perm = PermissionContext(mode="confirm", conversation_id=conv_ws.id, workspace_root=tmp_path)
    other_perm = PermissionContext(mode="confirm", conversation_id=conv_other.id, workspace_root=tmp_path)
    owner_ctx.permission = owner_perm
    other_ctx.permission = other_perm
    assert checker.validate_file_operation(str(image_file), "read", context=owner_perm) == (True, "")
    assert checker.validate_file_operation(str(obj_file), "read", context=owner_perm) == (True, "")
    assert checker.validate_file_operation(str(att_dir / ".goal-owner.json"), "read", context=owner_perm)[0] is False
    assert checker.validate_file_operation(str(image_file), "read", context=other_perm)[0] is False

    from backend.artifact.store import ArtifactStore

    read_tool = ReadFileTool(ArtifactStore(storage_dir=tmp_path / "reader-artifacts"))
    view_tool = ViewImageTool()

    async def verify_tools():
        ok_md = await read_tool.execute({"file_path": str(obj_file)}, owner_ctx)
        assert not ok_md.is_error and long_text in ok_md.content
        ok_img = await view_tool.execute({"path": str(image_file)}, owner_ctx)
        assert not ok_img.is_error and ok_img.images
        denied_img = await view_tool.execute({"path": str(image_file)}, other_ctx)
        assert denied_img.is_error
        denied_manifest = await read_tool.execute({"file_path": str(att_dir / ".goal-owner.json")}, owner_ctx)
        assert denied_manifest.is_error

        # Projectless conversation also materializes and can view its own goal image.
        res_np = client.post("/api/goal-attachments/materialize", json={
            "session_id": "sess-goal-test",
            "conversation_id": conv_projectless.id,
            "objective": "No workspace goal",
            "image_attachments": [{"artifact_id": "att-projectless-png", "filename": "noproj.png"}],
            "pasted_text_attachments": [],
        })
        assert res_np.status_code == 200
        np_dir = Path(res_np.json()["attachment_directory"])
        np_ctx = SimpleNamespace(
            conversation_id=conv_projectless.id,
            workspace_root=None,
            metadata={},
            permission=PermissionContext(mode="confirm", conversation_id=conv_projectless.id, workspace_root=None),
            model_capabilities={"supports_image_inputs": True},
        )
        ok_np_img = await view_tool.execute({"path": str(np_dir / "image-1.png")}, np_ctx)
        assert not ok_np_img.is_error and ok_np_img.images

    asyncio.run(verify_tools())

    # 5. Cleanup blocks wrong owner and succeeds for true owner.
    wrong_clean = client.post("/api/goal-attachments/cleanup", json={
        "session_id": "sess-goal-test",
        "conversation_id": conv_other.id,
        "attachment_directory": str(att_dir),
    })
    assert wrong_clean.status_code == 200 and wrong_clean.json()["removed"] is False and att_dir.exists()

    ok_clean = client.post("/api/goal-attachments/cleanup", json={
        "session_id": "sess-goal-test",
        "conversation_id": conv_ws.id,
        "attachment_directory": str(att_dir),
    })
    assert ok_clean.status_code == 200 and ok_clean.json()["removed"] is True and not att_dir.exists()


def test_slash_goal_materializes_attachments_and_cleans_up_on_rejection(tmp_path: Path, monkeypatch):
    import base64
    from backend.attachments.store import AttachmentStore
    from backend.commands.slash_commands import _handle_goal
    from backend.ws.handlers.conversation import handle_conversation_goal_set

    goal_dir = tmp_path / "goal_att"
    monkeypatch.setattr("backend.services.goal_attachment_service.GOAL_ATTACHMENT_DATA_DIR", goal_dir)

    configure_runner(monkeypatch)
    events = []
    session = _PayloadSession(tmp_path, events)
    session.config = replace(session.config, feature_flags=FeatureFlags(flags={"goals": True}))
    monkeypatch.setattr("backend.config.load_config", lambda **_kwargs: session.config)
    conversation = session.conversation_repo.create_conversation(title="Slash goal", workspace_root=str(tmp_path))
    session.active_conversation_id = conversation.id

    store = AttachmentStore(base_dir=tmp_path / "att_store")
    from io import BytesIO
    from PIL import Image

    buf = BytesIO()
    Image.new("RGB", (2, 2), color=(0, 255, 0)).save(buf, format="PNG")
    png_b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    store.save(
        artifact_id="slash-img-1",
        content="",
        metadata={
            "conversation_id": conversation.id,
            "workspace_root": str(tmp_path),
            "attachment": {"file_name": "shot.png", "media_type": "image/png", "kind": "image"},
        },
        native_data=png_b64,
    )
    session.attachment_store = store
    session.session_lifecycle.workspace_root_for_conversation = lambda record: str(tmp_path)

    async def _dispatch(cmd_type: str, data: dict):
        if cmd_type == "conversation.goal.set":
            return await handle_conversation_goal_set(session, data)
        return False

    session.command_registry = SimpleNamespace(dispatch=_dispatch)

    async def scenario():
        await _handle_goal(
            session,
            "Fix issue in screenshot",
            [{"artifact_id": "slash-img-1", "file_name": "shot.png", "kind": "image", "media_type": "image/png"}],
        )
        saved = session.conversation_repo.get_conversation(conversation.id)
        assert "Referenced image files:" in saved.goal["text"]
        assert "image-1.png" in saved.goal["text"]
        created_dirs = [p for p in goal_dir.iterdir() if p.is_dir()]
        assert len(created_dirs) == 1

        # If goal mutation fails afterwards (archived), new dir must be cleaned up.
        session.conversation_repo.set_archived(conversation.id, True)
        await _handle_goal(
            session,
            "Should clean up",
            [{"artifact_id": "slash-img-1", "file_name": "shot.png", "kind": "image", "media_type": "image/png"}],
        )
        assert len([p for p in goal_dir.iterdir() if p.is_dir()]) == 1

    _run_session_scenario(session, scenario())


@pytest.mark.parametrize(
    ("persisted_mode", "metadata", "permission_mode", "expect_accounting"),
    [
        # Persisted plan mode: must NOT create goal accounting or deduct token budget.
        ("plan", {}, "confirm", False),
        # Persisted build mode with explicit plan turn metadata: must NOT charge goal.
        ("build", {"agent_mode": "plan"}, "confirm", False),
        # Queued dispatch in persisted plan mode: must NOT charge goal.
        ("plan", {"_queued_user_message_dispatch": True}, "confirm", False),
        # Queued dispatch with explicit plan mode: must NOT charge goal.
        ("build", {"_queued_user_message_dispatch": True, "agent_mode": "plan"}, "confirm", False),
        # Explicit collaboration_mode=plan: must NOT charge goal.
        ("build", {"collaboration_mode": "plan"}, "confirm", False),
        # Persisted build mode positive control: MUST charge goal and stop on budget exhaustion.
        ("build", {}, "confirm", True),
        # Explicit build override on persisted plan thread: MUST charge goal.
        ("plan", {"agent_mode": "build"}, "confirm", True),
        # Legacy read-only permission_mode="plan" with build agent_mode: MUST still charge goal.
        ("build", {}, "plan", True),
    ],
)
def test_svc012_ws_plan_turn_skips_goal_token_accounting_and_budget_cutoff(
    tmp_path, monkeypatch, persisted_mode, metadata, permission_mode, expect_accounting,
):
    from backend.agent.loop_session import populate_prompt_context
    from backend.agent.state import AgentState
    from backend.llm.base import UsageInfo
    from backend.permissions.context import PermissionContext

    configure_runner(monkeypatch)
    monkeypatch.setattr("backend.services.goal_runtime.monotonic", lambda: 100.0)
    events = []
    session = _PayloadSession(tmp_path, events)
    session.config = replace(session.config, feature_flags=FeatureFlags({"goals": True}))
    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **kwargs: AppConfig(llm=LLMSettings(api_key="offline"), feature_flags=FeatureFlags({"goals": True})),
    )
    conversation_id = session.active_conversation_id
    session.conversation_repo.update_agent_mode(conversation_id, persisted_mode)
    session.conversation_repo.update_permission_mode(conversation_id, permission_mode)
    session.conversation_repo.update_goal(conversation_id, new_goal("Explicit budget goal", token_budget=50))
    observed = {}

    async def fake_locked(user_message, *, metadata, run_context, **kwargs):
        metadata.setdefault("agent_mode", run_context.start_request.agent_mode)
        metadata["run_id"] = "svc012-admitted-turn"
        state = AgentState(user_message=user_message)
        populate_prompt_context(
            state=state,
            metadata=metadata,
            workspace_root=None,
            permission_context=PermissionContext(mode=permission_mode),
            run_context=run_context,
        )
        usage = UsageInfo()
        accounting = run_context.goal_accounting
        if accounting is not None:
            accounting.register_usage(metadata["run_id"], usage)
        usage.input_tokens = 20
        usage.output_tokens = 40
        if accounting is not None:
            goal = accounting.account()
            if goal is not None and goal.get("status") == "budget_limited":
                state.stopped_reason = "goal_budget_exhausted"
            accounting.finish(status="partial" if state.stopped_reason else "completed", reason=state.stopped_reason or "")
        observed["collaboration_mode"] = state.prompt_context["collaboration_mode"]
        observed["accounting_created"] = accounting is not None
        observed["stopped_reason"] = state.stopped_reason

    monkeypatch.setattr(session, "_run_agent_locked", fake_locked)

    async def scenario():
        run_ctx = RunContext()
        await session._run_agent(
            "Plan next step",
            conversation_id=conversation_id,
            metadata=dict(metadata),
            run_context=run_ctx,
        )
        await drain(session)

    _run_session_scenario(session, scenario())
    goal = session.conversation_repo.get_conversation_summary(conversation_id).goal
    assert observed["accounting_created"] is expect_accounting
    assert observed["collaboration_mode"] == ("default" if expect_accounting else "plan")
    if expect_accounting:
        assert goal["tokens_used"] == 60
        assert goal["status"] == "budget_limited"
        assert observed["stopped_reason"] == "goal_budget_exhausted"
    else:
        assert goal["tokens_used"] == 0
        assert goal["status"] == "active"
        assert observed["stopped_reason"] is None


def test_svc012_mid_plan_goal_commands_do_not_attach_accounting_and_plan_continuation_clears_pending(
    tmp_path, monkeypatch,
):
    from backend.ws.handlers.conversation import handle_conversation_goal_set

    configure_runner(monkeypatch)
    monkeypatch.setattr("backend.services.goal_runtime.monotonic", lambda: 100.0)
    events = []
    session = _PayloadSession(tmp_path, events)
    session.config = replace(session.config, feature_flags=FeatureFlags({"goals": True}))
    monkeypatch.setattr(
        "backend.config.load_config",
        lambda cwd=None, **kwargs: AppConfig(llm=LLMSettings(api_key="offline"), feature_flags=FeatureFlags({"goals": True})),
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **kwargs: AppConfig(llm=LLMSettings(api_key="offline"), feature_flags=FeatureFlags({"goals": True})),
    )
    conversation_id = session.active_conversation_id
    session.conversation_repo.update_agent_mode(conversation_id, "plan")
    created_goal = new_goal("Plan-safe active goal", token_budget=50)
    session.conversation_repo.update_goal(conversation_id, created_goal)
    session.schedule_next_queued_user_message = lambda _cid: None

    async def scenario():
        # Simulate an active Plan run in run_manager with goal_accounting=None.
        plan_run_ctx = RunContext(
            start_request=session.capture_agent_run_request(conversation_id, config=session.config),
            goal_accounting=None,
        )
        session._conversation_streams = {conversation_id: {"agent_mode": "plan"}}
        monkeypatch.setattr(session.run_manager, "context_for", lambda cid: plan_run_ctx if cid == conversation_id else None)

        assert await handle_conversation_goal_set(session, {"conversation_id": conversation_id, "action": "show"})
        assert plan_run_ctx.goal_accounting is None

        assert await handle_conversation_goal_set(
            session,
            {"conversation_id": conversation_id, "text": "Updated during plan", "token_budget": 100},
        )
        assert plan_run_ctx.goal_accounting is None
        thread_runtime = session.execution_contexts.thread_runtime(
            session.conversation_repo.store_instance_id(), conversation_id
        )
        assert thread_runtime.goal_wall_clock.goal_id == ""

        # Automatic goal continuation must clear _continuation_pending and not run in Plan mode.
        locked_calls = []
        async def fail_if_called(*args, **kwargs):
            locked_calls.append(True)
        monkeypatch.setattr(session, "_run_agent_locked", fail_if_called)
        current_goal = session.conversation_repo.get_conversation_summary(conversation_id).goal
        session.conversation_repo.mutate_goal(conversation_id, lambda g: {**g, "_continuation_pending": True})
        await session._run_agent(
            "Auto continue",
            conversation_id=conversation_id,
            metadata={"_goal_continuation": current_goal["id"]},
            run_context=RunContext(),
        )
        assert locked_calls == []
        after = session.conversation_repo.get_conversation_summary(conversation_id).goal
        assert after["_continuation_pending"] is False
        await drain(session)

    _run_session_scenario(session, scenario())
