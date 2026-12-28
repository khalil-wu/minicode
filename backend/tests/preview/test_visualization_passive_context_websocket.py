"""Real WebSocket, QueryEngine and bootstrap consumers of passive context."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from copy import deepcopy
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from backend.agent.context import ContextBuilder
from backend.api import _state
from backend.conversations.visualization_state import VisualizationStateStore
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType
from backend.main import app
from backend.skills.loader import SkillLoader
from backend.tests.preview.test_visualization_passive_context import context_pair, projected_outputs
from backend.tests.tools.test_untrusted_app_input import raw_attachment
from tests.api.test_conversations import _receive_until_event


@pytest.fixture
def live_context_probe(tmp_path, monkeypatch):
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
    messages, prepared, journals = [], [], []
    control = {"wait": None}

    class CapturedReplies(LLMAdapter):
        async def stream_chat(self, input_messages, tools=None, metadata=None):
            messages.append(deepcopy(input_messages))
            if control["wait"] is not None:
                await control["wait"].wait()
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Read the actual state.", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop", end_turn=True)

        async def simple_chat(self, input_messages, *, max_tokens=None):
            return "Actual state task"

    factory = lambda config, model_override=None, **kwargs: CapturedReplies()
    monkeypatch.setattr("backend.main._create_session_llm", factory)
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", factory)
    inject = ContextBuilder.inject_passive_context

    async def observe_prepared_context(builder, context, state):
        await inject(builder, context, state)
        snapshot = builder._execution_environment_snapshot()
        prepared.append({
            "system": builder._prepared_prompt_parts.render_system(),
            "project_instructions": builder._prepared_prompt_parts.render_user_instructions(),
            "skills": builder._prepared_prompt_parts.render_skill_instructions(),
            "executor_instructions_ready": snapshot is not None and builder._prepared_environment_snapshot is snapshot,
        })
        journals.append(builder._tool_execution_context.run_context.execution_journal)

    monkeypatch.setattr(ContextBuilder, "inject_passive_context", observe_prepared_context)
    return SimpleNamespace(root=root, messages=messages, prepared=prepared, journals=journals, control=control)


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


def receiving_runtime(session, conversation_id):
    return session.ws_manager.execution_contexts.thread_runtime_for(session.conversation_repo.store_instance_id(), conversation_id)


def passive_items(messages):
    return [message for message in messages if message.content_kind == "visualization.passive_context"]


def test_actual_bootstrap_injects_before_user_admission_dedups_and_resets_after_restore(live_context_probe):
    probe = live_context_probe
    with TestClient(app) as client:
        with live_websocket(client, "actual-passive-context") as websocket:
            _receive_until_event(websocket, "llm.model.updated")
            session = _state.ws_manager.get_session("actual-passive-context")
            conversation = session.conversation_repo.create_conversation(title="Saved state", workspace_root=str(probe.root),
                memory_mode="none", permission_mode="bypass")
            session.active_conversation_id = conversation.id
            first = send_user(websocket, conversation.id, user_id="first-user", answer_id="first-answer", context=context_pair())
            assert first[-1]["status"] == "completed", first
            wait_idle(client, session, conversation.id)
            assert len(probe.messages) == len(probe.prepared) == 1
            assert probe.prepared[0]["executor_instructions_ready"]
            assert "PROJECT_CONTEXT_BOUNDARY" in probe.prepared[0]["project_instructions"]
            assert "CAPTURED_SKILL_BOUNDARY" in probe.prepared[0]["skills"]
            projected = probe.messages[0]
            injected = passive_items(projected)
            admitted = next(message for message in projected if message.is_user_input)
            project_instructions = next(message for message in projected
                if message.role == "user" and not message.is_user_input
                and "PROJECT_CONTEXT_BOUNDARY" in message.content)
            assert len(injected) == 2 and projected.index(injected[-1]) < projected.index(admitted)
            assert projected.index(project_instructions) < projected.index(injected[0])
            assert any("CAPTURED_SKILL_BOUNDARY" in message.content for message in projected
                if message.role in {"system", "developer"})
            assert all(message.private_model_only for message in injected)
            assert receiving_runtime(session, conversation.id).last_injected_passive_context_key == "actual-key"
            assert not any(event.get("name") == "untrusted_input" for event in first if event.get("type") in {"tool_call", "tool_result"})
            saved = session.conversation_repo.get_conversation(conversation.id)
            assert [message["id"] for message in saved.transcript] == ["first-user", "first-answer"]
            assert "passive_context" not in str(saved.transcript)
            second = send_user(websocket, conversation.id, user_id="second-user", answer_id="second-answer", context=context_pair())
            assert second[-1]["status"] == "completed", second
            wait_idle(client, session, conversation.id)
            assert len(probe.prepared) == 1 and len(passive_items(probe.messages[-1])) == 2
            websocket.send_json({"type": "session.restore", "last_conversation_id": conversation.id})
            restored = _receive_until_event(websocket, "session.restored", max_attempts=100)
            assert restored["active_conversation_id"] == conversation.id
            hydrated = _receive_until_event(websocket, "conversation.switched", max_attempts=100)
            if hydrated["is_hydrating"]:
                hydrated = _receive_until_event(websocket, "conversation.switched", max_attempts=100)
            assert hydrated["conversation_id"] == conversation.id and not hydrated["is_hydrating"]
            assert receiving_runtime(session, conversation.id).last_injected_passive_context_key is None
            third = send_user(websocket, conversation.id, user_id="third-user", answer_id="third-answer",
                context=context_pair(call_id="visualization_state_after_restore"))
            assert third[-1]["status"] == "completed", third
            wait_idle(client, session, conversation.id)
            assert len(probe.prepared) == 2 and len(passive_items(probe.messages[-1])) == 4


def test_actual_queued_dispatch_reads_the_current_runtime_host_state_and_keeps_public_queue_private(live_context_probe):
    probe = live_context_probe
    with TestClient(app) as client:
        with live_websocket(client, "actual-queued-context") as websocket:
            _receive_until_event(websocket, "llm.model.updated")
            session = _state.ws_manager.get_session("actual-queued-context")
            conversation = session.conversation_repo.create_conversation(title="Queued state", workspace_root=str(probe.root),
                memory_mode="none", permission_mode="bypass")
            session.active_conversation_id = conversation.id
            store = VisualizationStateStore(session.conversation_repo)
            path = str(probe.root / "chart.html")
            store.save("actual-runtime-host", conversation.id, path, {"modelContent": "old-runtime-state"})
            store.save("local", conversation.id, path, {"modelContent": "different-local-state"})
            websocket.send_json({"type": "user_message.queue.add", "client_command_id": "add:queued-state",
                "conversation_id": conversation.id, "message_id": "queued-answer", "user_message_id": "queued-user",
                "content": "Read the latest state", "execution_host_id": "actual-runtime-host", "passive_context": context_pair("stale-renderer-key")})
            queued_events = []
            for _ in range(100):
                event = websocket.receive_json()
                queued_events.append(event)
                if event.get("type") == "command.result" and event.get("client_command_id") == "add:queued-state":
                    assert event["level"] == "success", queued_events
                    break
            else:
                raise AssertionError(queued_events)
            public = next(event["input"] for event in queued_events if event.get("type") == "user_message.queue.updated")
            assert "passive_context" not in public and "execution_host_id" not in public
            pending = session.run_manager.queued_user_messages(conversation.id)
            assert pending[0].data["execution_host_id"] == "actual-runtime-host"
            assert pending[0].data["passive_context"]["key"] == "stale-renderer-key"
            assert store.save("actual-runtime-host", conversation.id, path, {"modelContent": "current-runtime-state",
                "privateContent": "PRIVATE_CURRENT_STATE"}) == {"ok": True}
            websocket.send_json({"type": "user_message.queue.start", "client_command_id": "start:queued-state",
                "conversation_id": conversation.id, "message_id": "queued-answer"})
            events = receive_done(websocket, "queued-answer")
            assert events[-1]["status"] == "completed", events
            wait_idle(client, session, conversation.id)
            injected = passive_items(probe.messages[-1])
            assert len(injected) == 2
            output = next(message.native_tool_output for message in injected if message.role == "tool")
            assert projected_outputs({"items": [{"type": "function_call_output", "output": output}]}) == [
                {"path": path, "state": "current-runtime-state"}]
            assert "PRIVATE_CURRENT_STATE" not in str(probe.messages[-1])
            assert receiving_runtime(session, conversation.id).last_injected_passive_context_key != "stale-renderer-key"
            saved = session.conversation_repo.get_conversation(conversation.id)
            assert [message["id"] for message in saved.transcript] == ["queued-user", "queued-answer"]


def test_actual_regeneration_keeps_original_history_on_failed_admission_then_commits_the_new_key(live_context_probe, monkeypatch):
    probe = live_context_probe
    with TestClient(app) as client:
        with live_websocket(client, "actual-regenerated-context") as websocket:
            _receive_until_event(websocket, "llm.model.updated")
            session = _state.ws_manager.get_session("actual-regenerated-context")
            conversation = session.conversation_repo.create_conversation(title="Regeneration", workspace_root=str(probe.root),
                memory_mode="none", permission_mode="bypass")
            session.active_conversation_id = conversation.id
            first = send_user(websocket, conversation.id, user_id="original-user", answer_id="original-answer", context=context_pair("old-key"))
            assert first[-1]["status"] == "completed", first
            wait_idle(client, session, conversation.id)
            before = session.conversation_repo.get_conversation(conversation.id)
            runtime = receiving_runtime(session, conversation.id)
            old_count = runtime.passive_context_compaction_count
            before_failure_sequence = probe.journals[-1].read_events()[-1].seq
            commit = session.conversation_repo.commit_turn_admission
            with monkeypatch.context() as fault:
                def fail_regeneration(*args, **kwargs):
                    if kwargs.get("rewind_projection") is not None:
                        raise OSError("controlled regeneration admission failure")
                    return commit(*args, **kwargs)
                fault.setattr(session.conversation_repo, "commit_turn_admission", fail_regeneration)
                failed = send_user(websocket, conversation.id, user_id="failed-retry-user", answer_id="failed-retry-answer",
                    context=context_pair("new-key", "visualization_state_regenerated"), retry_from_message_id="original-user")
                assert failed[-1]["status"] == "failed", failed
                wait_idle(client, session, conversation.id)
                refusal = _receive_until_event(websocket, "command.result", max_attempts=100)
                assert refusal["client_command_id"] == "command:failed-retry-answer"
                assert refusal["level"] == "error" and refusal["data"]["admitted"] is False
                failed.append(refusal)
            assert len(probe.messages) == 1
            assert any(event.get("type") == "error" for event in failed)
            completed_events = [event for event in failed if event.get("type") == "agent.run.completed"]
            assert len(completed_events) == 1 and completed_events[0]["status"] == "failed"
            journal = probe.journals[-1].read_events_since(before_failure_sequence)
            assert any(event.event_type == "terminal" and event.payload["status"] == "failed" for event in journal)
            assert any(event.payload.get("lifecycle") == "error" for event in journal)
            assert not any(event.payload.get("lifecycle") == "conversation_projection_pending" for event in journal)
            after_failure = session.conversation_repo.get_conversation(conversation.id)
            assert after_failure.transcript == before.transcript
            assert after_failure.context_snapshot["history"] == before.context_snapshot["history"]
            assert runtime.last_injected_passive_context_key == "old-key" and runtime.passive_context_compaction_count == old_count
            completed = send_user(websocket, conversation.id, user_id="retry-user", answer_id="retry-answer",
                context=context_pair("new-key", "visualization_state_regenerated"), retry_from_message_id="original-user")
            assert completed[-1]["status"] == "completed", completed
            wait_idle(client, session, conversation.id)
            assert runtime.last_injected_passive_context_key == "new-key"
            saved = session.conversation_repo.get_conversation(conversation.id)
            assert len(saved.transcript) == 2
            assert saved.transcript[-1]["id"] == "retry-answer"
            new_calls = [item for item in saved.context_snapshot["history"]
                if item.get("provider_items", [{}])[0].get("call_id") == "visualization_state_regenerated"]
            assert len(new_calls) == 1


def test_actual_queued_raw_app_input_dedups_the_attachment_and_commits_an_empty_m_key(live_context_probe):
    probe = live_context_probe
    with TestClient(app) as client:
        with live_websocket(client, "actual-app-attachment-context") as websocket:
            _receive_until_event(websocket, "llm.model.updated")
            session = _state.ws_manager.get_session("actual-app-attachment-context")
            conversation = session.conversation_repo.create_conversation(title="Selected chart", workspace_root=str(probe.root),
                memory_mode="none", permission_mode="bypass")
            session.active_conversation_id = conversation.id
            path = str(probe.root / "chart.html")
            value = {"selection": [{"label": "图📈", "value": 2}]}
            store = VisualizationStateStore(session.conversation_repo)
            assert store.save("actual-window-host", conversation.id, path, value, interaction=True) == {"ok": True}
            assert store.save("local", conversation.id, path, {"selection": "other-host"}, interaction=True) == {"ok": True}
            attachment = raw_attachment(value)
            attachment["id"] = path
            raw_message = {"source": "visualization", "sourceId": path, "text": "Read selected chart",
                "structuredContent": {"gesture": "selection"}}
            websocket.send_json({"type": "user_message.queue.add", "client_command_id": "add:raw-app",
                "conversation_id": conversation.id, "message_id": "raw-app-answer", "user_message_id": "raw-app-user",
                "content": "Read selected chart", "execution_host_id": "actual-window-host",
                "untrusted_app_message": raw_message, "mcp_app_model_context_attachments": [attachment]})
            queued = []
            for _ in range(100):
                event = websocket.receive_json()
                queued.append(event)
                if event.get("type") == "command.result" and event.get("client_command_id") == "add:raw-app":
                    assert event["level"] == "success", queued
                    break
            else:
                raise AssertionError(queued)
            public = next(event["input"] for event in queued if event.get("type") == "user_message.queue.updated")
            assert public["content"] == "Read selected chart"
            assert not {"untrusted_app_message", "mcp_app_model_context_attachments", "passive_context", "execution_host_id"} & public.keys()
            pending = session.run_manager.queued_user_messages(conversation.id)[0]
            assert pending.data["untrusted_app_message"] == raw_message
            assert pending.data["mcp_app_model_context_attachments"][0]["id"] == path
            websocket.send_json({"type": "user_message.queue.start", "client_command_id": "start:raw-app",
                "conversation_id": conversation.id, "message_id": "raw-app-answer"})
            events = receive_done(websocket, "raw-app-answer")
            assert events[-1]["status"] == "completed", events
            wait_idle(client, session, conversation.id)
            projected = probe.messages[-1]
            injected = passive_items(projected)
            assert len(injected) == 2
            output = injected[-1].native_tool_output
            assert [json.loads(part["text"])["kind"] for part in output] == ["model_context", "message"]
            assert json.loads(output[0]["text"])["structuredContent"] == value
            assert json.loads(output[1]["text"])["sourceId"] == path
            admitted = next(message for message in projected if message.is_user_input)
            assert projected.index(injected[-1]) < projected.index(admitted)
            assert admitted.content.rstrip().endswith("Respond to the user input in the context of our conversation.")
            assert "codex-untrusted-app-input:" in admitted.content_metadata["turn_input_items"][0]["text_elements"][0]["placeholder"]
            assert receiving_runtime(session, conversation.id).last_injected_passive_context_key is not None
            saved = session.conversation_repo.get_conversation(conversation.id)
            assert saved.transcript[0]["content"] == "Read selected chart"
            assert not {"untrusted_app_message", "mcp_app_model_context_attachments", "_app_turn_input"} & saved.transcript[0].keys()
            assert "untrusted_input" not in str(saved.transcript)


def test_actual_app_context_cannot_steer_a_running_turn(live_context_probe):
    probe = live_context_probe
    release = asyncio.Event()
    probe.control["wait"] = release
    with TestClient(app) as client:
        with live_websocket(client, "actual-app-steer-boundary") as websocket:
            _receive_until_event(websocket, "llm.model.updated")
            session = _state.ws_manager.get_session("actual-app-steer-boundary")
            conversation = session.conversation_repo.create_conversation(title="Running chart task", workspace_root=str(probe.root),
                memory_mode="none", permission_mode="bypass")
            session.active_conversation_id = conversation.id
            try:
                websocket.send_json({"type": "user_message", "client_command_id": "start:held-task",
                    "conversation_id": conversation.id, "user_message_id": "held-user", "assistant_message_id": "held-answer",
                    "content": "Read the original chart"})
                for _ in range(100):
                    event = websocket.receive_json()
                    if event.get("type") == "command.result" and event.get("client_command_id") == "start:held-task":
                        assert event["level"] == "success", event
                        break
                else:
                    raise AssertionError("The held task was not admitted")
                active_turn_id = session._conversation_streams[conversation.id]["turn_id"]
                websocket.send_json({"type": "user_message", "client_command_id": "steer:raw-app",
                    "conversation_id": conversation.id, "user_message_id": "steer-app-user", "assistant_message_id": "steer-app-answer",
                    "content": "Edit the chart", "streaming_behavior": "steer", "expected_turn_id": active_turn_id,
                    "untrusted_app_message": {"source": "visualization", "sourceId": str(probe.root / "chart.html"),
                        "text": "Edit the chart"}})
                for _ in range(100):
                    event = websocket.receive_json()
                    if event.get("type") == "command.result" and event.get("client_command_id") == "steer:raw-app":
                        assert event["level"] == "error", event
                        assert event["message"] == "App context must wait until the current turn finishes"
                        assert event["data"]["reason"] == "app_context_requires_idle_turn"
                        assert event["data"]["admitted"] is False and event["data"]["queued"] is False
                        break
                else:
                    raise AssertionError("The raw app steer was not rejected")
                assert session.run_manager.queued_user_messages(conversation.id) == []
                assert receiving_runtime(session, conversation.id).last_injected_passive_context_key is None
            finally:
                client.portal.call(release.set)
            events = receive_done(websocket, "held-answer")
            assert events[-1]["status"] == "completed", events
            wait_idle(client, session, conversation.id)
            assert len(probe.messages) == 1 and not passive_items(probe.messages[0])
            saved = session.conversation_repo.get_conversation(conversation.id)
            assert [message["id"] for message in saved.transcript] == ["held-user", "held-answer"]


def test_svc011_and_svc013_ordinary_ws_submit_reads_saved_widget_and_variant_state_dedups_and_updates(live_context_probe):
    probe = live_context_probe
    with TestClient(app) as client:
        with live_websocket(client, "ordinary-saved-viz-context") as websocket:
            _receive_until_event(websocket, "llm.model.updated")
            session = _state.ws_manager.get_session("ordinary-saved-viz-context")
            conversation = session.conversation_repo.create_conversation(
                title="Saved widget and variants",
                workspace_root=str(probe.root),
                memory_mode="none",
                permission_mode="bypass",
            )
            session.active_conversation_id = conversation.id
            store = VisualizationStateStore(session.conversation_repo)
            path = str(probe.root / "chart.html")
            assert store.save(
                "local",
                conversation.id,
                path,
                {"modelContent": {"color": "blue"}, "privateContent": "SECRET_WIDGET_VALUE"},
            ) == {"ok": True}
            assert store.save(
                "local",
                conversation.id,
                path,
                {"edits": [], "selectedVariants": [{"carousel": 0, "label": "Palette", "variant": "warm"}]},
                interaction=True,
            ) == {"ok": True}
            # Another host's state on the same thread must remain isolated.
            assert store.save(
                "other-host",
                conversation.id,
                path,
                {"modelContent": {"color": "red"}},
            ) == {"ok": True}

            # 1. Ordinary idle user_message WITHOUT explicit passive_context must read & inject saved state + variants.
            first = send_user(websocket, conversation.id, user_id="ord-u1", answer_id="ord-a1")
            assert first[-1]["status"] == "completed", first
            wait_idle(client, session, conversation.id)
            assert len(probe.messages) == 1
            injected_first = passive_items(probe.messages[-1])
            assert len(injected_first) == 4  # 2 pairs: state + interaction
            admitted = next(message for message in probe.messages[-1] if message.is_user_input)
            assert probe.messages[-1].index(injected_first[-1]) < probe.messages[-1].index(admitted)
            outputs = [
                json.loads(part["text"])
                for message in injected_first
                if message.role == "tool"
                for part in message.native_tool_output
            ]
            assert {"path": path, "state": {"color": "blue"}} in outputs
            assert {
                "path": path,
                "interaction": {
                    "edits": [],
                    "selectedVariants": [{"carousel": 0, "label": "Palette", "variant": "warm"}],
                },
            } in outputs
            assert "SECRET_WIDGET_VALUE" not in str(probe.messages[-1])
            assert "red" not in str(outputs)
            first_key = receiving_runtime(session, conversation.id).last_injected_passive_context_key
            assert first_key is not None

            # 2. Second ordinary submit with unchanged state deduplicates by key (no duplicate injection).
            second = send_user(websocket, conversation.id, user_id="ord-u2", answer_id="ord-a2")
            assert second[-1]["status"] == "completed", second
            wait_idle(client, session, conversation.id)
            assert len(probe.prepared) == 1
            assert len(passive_items(probe.messages[-1])) == 4
            assert receiving_runtime(session, conversation.id).last_injected_passive_context_key == first_key

            # 3. Updating selectedVariants changes key and re-injects latest interaction context.
            assert store.save(
                "local",
                conversation.id,
                path,
                {"edits": [], "selectedVariants": [{"carousel": 0, "label": "Palette", "variant": "cool"}]},
                interaction=True,
            ) == {"ok": True}
            third = send_user(websocket, conversation.id, user_id="ord-u3", answer_id="ord-a3")
            assert third[-1]["status"] == "completed", third
            wait_idle(client, session, conversation.id)
            assert len(probe.prepared) == 2
            injected_third = passive_items(probe.messages[-1])
            assert len(injected_third) == 8
            latest_outputs = [
                json.loads(part["text"])
                for message in injected_third[-4:]
                if message.role == "tool"
                for part in message.native_tool_output
            ]
            assert {
                "path": path,
                "interaction": {
                    "edits": [],
                    "selectedVariants": [{"carousel": 0, "label": "Palette", "variant": "cool"}],
                },
            } in latest_outputs
            assert receiving_runtime(session, conversation.id).last_injected_passive_context_key != first_key
