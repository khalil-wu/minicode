"""Actual admission, retry and edit projection of raw app InputItems."""
from __future__ import annotations

from copy import deepcopy

from fastapi.testclient import TestClient

from backend.api import _state
from backend.main import app
from backend.tests.tools.test_untrusted_app_input import raw_attachment
from backend.tests.preview.test_visualization_passive_context_websocket import (
    live_context_probe, live_websocket, passive_items, receive_done, send_user, wait_idle,
)
from tests.api.test_conversations import _receive_until_event


PNG_DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
IMAGE = f"data:image/png;base64,{PNG_DATA}"


def newest_user_input(probe):
    return next(message for message in reversed(probe.messages[-1]) if message.is_user_input)


def test_real_retry_failure_preserves_saved_app_input_and_successful_edit_keeps_reviewed_images(live_context_probe, monkeypatch, caplog):
    probe = live_context_probe
    prompt = "Read selected chart 图📈"
    changed = "Explain a different chart selection 图📈"
    reviewed = raw_attachment({"selection": "图"}, untrusted=False, kind="message")
    reviewed.update(text="Reviewed chart labels", imageAttachments=[{"src": IMAGE}])
    with TestClient(app) as client:
        with live_websocket(client, "actual-raw-app-retry") as websocket:
            _receive_until_event(websocket, "llm.model.updated")
            session = _state.ws_manager.get_session("actual-raw-app-retry")
            conversation = session.conversation_repo.create_conversation(title="App input retry", workspace_root=str(probe.root),
                memory_mode="none", permission_mode="bypass")
            session.active_conversation_id = conversation.id
            first = send_user(websocket, conversation.id, user_id="original-user", answer_id="original-answer",
                content=prompt, untrusted_app_message={"source": "visualization", "sourceId": str(probe.root / "chart.html"),
                    "text": prompt, "imageUrls": [IMAGE]}, mcp_app_model_context_attachments=[reviewed])
            assert first[-1]["status"] == "completed", first
            wait_idle(client, session, conversation.id)
            before = session.conversation_repo.get_conversation(conversation.id)
            original_items = deepcopy(newest_user_input(probe).content_metadata["turn_input_items"])
            original_pairs = deepcopy([message.provider_items for message in passive_items(probe.messages[-1])])
            original_images = deepcopy(newest_user_input(probe).images)
            assert original_items[1:] == [{"type": "image", "url": IMAGE}]
            assert original_images == [{"media_type": "image/png", "data": PNG_DATA, "detail": "original"}]
            assert before.context_snapshot["turn_admissions"]["original-user"]["history_start"] >= 2
            journal = probe.journals[-1]
            before_failure_sequence = journal.read_events()[-1].seq
            commit = session.conversation_repo.commit_turn_admission
            with monkeypatch.context() as fault:
                def reject_candidate(*args, **kwargs):
                    if kwargs.get("rewind_projection") is not None:
                        raise OSError("controlled raw app retry admission failure")
                    return commit(*args, **kwargs)
                fault.setattr(session.conversation_repo, "commit_turn_admission", reject_candidate)
                failed = send_user(websocket, conversation.id, user_id="failed-user", answer_id="failed-answer",
                    content=prompt, retry_from_message_id="original-user")
                assert failed[-1]["status"] == "failed", failed
                wait_idle(client, session, conversation.id)
                receipt = _receive_until_event(websocket, "command.result", max_attempts=100)
                assert receipt["client_command_id"] == "command:failed-answer"
                assert receipt["level"] == "error" and receipt["data"]["admitted"] is False
            after_failure = session.conversation_repo.get_conversation(conversation.id)
            assert after_failure.transcript == before.transcript
            for key in ("history", "turn_admissions", "turn_context_items", "reference_context_item"):
                assert after_failure.context_snapshot[key] == before.context_snapshot[key]
            assert len(probe.messages) == 1
            errors = [event for event in failed if event.get("type") == "error"]
            assert len(errors) == 1 and errors[0]["error_code"] == "agent_loop.runtime_error"
            assert errors[0]["error_type"] == "agent_loop" and errors[0]["recoverable"] is False
            assert any(record.exc_info and isinstance(record.exc_info[1], OSError)
                and str(record.exc_info[1]) == "controlled raw app retry admission failure" for record in caplog.records)
            completed_events = [event for event in failed if event.get("type") == "agent.run.completed"]
            assert len(completed_events) == 1 and completed_events[0]["status"] == "failed"
            assert any(event.event_type == "terminal" and event.payload["status"] == "failed"
                for event in journal.read_events_since(before_failure_sequence))

            unchanged = send_user(websocket, conversation.id, user_id="retry-user", answer_id="retry-answer",
                content=prompt, retry_from_message_id="original-user")
            assert unchanged[-1]["status"] == "completed", unchanged
            wait_idle(client, session, conversation.id)
            assert newest_user_input(probe).content_metadata["turn_input_items"] == original_items
            assert newest_user_input(probe).images == original_images
            assert [message.provider_items for message in passive_items(probe.messages[-1])] == original_pairs
            saved = session.conversation_repo.get_conversation(conversation.id)
            assert [message["id"] for message in saved.transcript] == ["retry-user", "retry-answer"]
            assert saved.transcript[0]["content"] == prompt
            assert saved.context_snapshot["reference_context_item"]["turn_id"] != before.context_snapshot["reference_context_item"]["turn_id"]

            # Codex Desktop IhIa.aU: editing an App-initiated message (`untrusted_app_message`)
            # does not replay App-initiated `turn_input_items`, while passive context stays intact.
            edited = send_user(websocket, conversation.id, user_id="edited-user", answer_id="edited-answer",
                content=changed, retry_from_message_id="retry-user", turn_trigger="edit_user_message")
            assert edited[-1]["status"] == "completed", edited
            wait_idle(client, session, conversation.id)
            assert "turn_input_items" not in (newest_user_input(probe).content_metadata or {})
            assert changed in newest_user_input(probe).content
            assert newest_user_input(probe).images == []
            assert [message.provider_items for message in passive_items(probe.messages[-1])] == original_pairs
            saved = session.conversation_repo.get_conversation(conversation.id)
            assert saved.transcript[0]["content"] == changed
            assert not {"untrusted_app_message", "mcp_app_model_context_attachments", "_app_turn_input", "turn_input_items"} & saved.transcript[0].keys()

            again = send_user(websocket, conversation.id, user_id="again-user", answer_id="again-answer",
                content=changed, retry_from_message_id="edited-user")
            assert again[-1]["status"] == "completed", again
            wait_idle(client, session, conversation.id)
            assert "turn_input_items" not in (newest_user_input(probe).content_metadata or {})
            assert changed in newest_user_input(probe).content
            assert newest_user_input(probe).images == []
            assert [message.provider_items for message in passive_items(probe.messages[-1])] == original_pairs
            assert len(probe.messages) == 4

            # Non-App-initiated turn with reviewed app attachments preserves reviewed images on edit.
            reviewed_conv = session.conversation_repo.create_conversation(
                title="Reviewed app edit", workspace_root=str(probe.root),
                memory_mode="none", permission_mode="bypass",
            )
            session.active_conversation_id = reviewed_conv.id
            reviewed_first = send_user(
                websocket, reviewed_conv.id, user_id="rev-user", answer_id="rev-answer",
                content=prompt, mcp_app_model_context_attachments=[reviewed],
            )
            assert reviewed_first[-1]["status"] == "completed", reviewed_first
            wait_idle(client, session, reviewed_conv.id)
            rev_original_items = deepcopy(newest_user_input(probe).content_metadata["turn_input_items"])
            rev_original_images = deepcopy(newest_user_input(probe).images)
            assert rev_original_images == original_images
            reviewed_edited = send_user(
                websocket, reviewed_conv.id, user_id="rev-edited-user", answer_id="rev-edited-answer",
                content=changed, retry_from_message_id="rev-user", turn_trigger="edit_user_message",
            )
            assert reviewed_edited[-1]["status"] == "completed", reviewed_edited
            wait_idle(client, session, reviewed_conv.id)
            rev_edited_items = deepcopy(newest_user_input(probe).content_metadata["turn_input_items"])
            assert rev_edited_items[0]["type"] == "text"
            assert changed in rev_edited_items[0]["text"]
            assert rev_edited_items[1:] == rev_original_items[1:]
            assert newest_user_input(probe).images == rev_original_images
