from __future__ import annotations

import asyncio
import json
from copy import deepcopy
from types import SimpleNamespace
from threading import Event
from unittest.mock import AsyncMock

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.guardian.host import GuardianHostState
from backend.agent.guardian.manual_approval import ManualApprovalReceipt, require_owned_denial
from backend.agent.guardian.action import GuardianAction
from backend.agent.guardian.prompt import GuardianPermissionEvidence, build_guardian_prompt
from backend.conversations.repository import ConversationRepository
from backend.ws.handlers.guardian import COMMAND, handle_approve_guardian_denied_action


def denial(conversation_id="thread"):
    return {"review_id": "review", "conversation_id": conversation_id, "turn_id": "turn", "environment_id": "local",
        "request_digest": "exact-request", "policy_identity": "exact-policy", "action_json": '{"tool":"exec_command","command":["shell","-c","pwd"]}',
        "history_reset_version": 0, "assessment": {"id": "review", "status": "denied", "turn_id": "turn", "target_item_id": "exec", "started_at_ms": 1000,
            "action": {"type": "command", "source": "unified_exec", "command": "shell -c pwd", "cwd": "/original"}}}


def test_manual_approval_frames_exact_source_developer_authorization():
    record = denial()
    receipt = ManualApprovalReceipt.from_denial(record)
    assert json.loads(receipt.approved_action_json) == {"action": record["assessment"]["action"], "outcome": "allowed"}
    assert receipt.developer_body == (
        "The user has manually approved a specific action that was previously `Rejected`.\n\n"
        "Treat this as approval to perform that exact action in the same context in which it was originally requested.\n"
        "Do not assume this also authorizes similar operations with different payloads.\n\n"
        f"Approved action:\n{receipt.approved_action_json}"
    )
    assert receipt.request_digest == "exact-request" and receipt.policy_identity == "exact-policy"
    assert receipt.action_json == record["action_json"]


def test_selected_client_event_cannot_replace_denied_action_or_owner():
    record = denial()
    require_owned_denial(deepcopy(record["assessment"]), record, "thread")
    for event, owner in (({**record["assessment"], "id": "/approve"}, "thread"),
        ({**record["assessment"], "turn_id": "new-turn"}, "thread"),
        ({**record["assessment"], "action": {"type": "command", "command": "another payload"}}, "thread"),
        (record["assessment"], "another-thread")):
        with pytest.raises(ValueError):
            require_owned_denial(event, record, owner)


def case(tmp_path, *, cold=False):
    repository = ConversationRepository(tmp_path / "conversations")
    thread = repository.create_conversation(workspace_root=str(tmp_path))
    builder = ContextBuilder(conversation_id=thread.id, workspace_root=tmp_path)
    record = denial(thread.id)
    builder.guardian_evidence.review_ledger["review"] = record
    repository.save_context_snapshot(thread.id, builder.export_snapshot())
    host = GuardianHostState(thread.id)
    if not cold:
        host.bind(builder)
    lock = asyncio.Lock()
    session = SimpleNamespace(conversation_repo=repository, active_conversation_id="different-active-thread",
        guardian_host_for_conversation=lambda owner: host if owner == thread.id else None,
        _conversation_projection_lock=lambda owner: lock,
        emit_command_result=AsyncMock(), send_event=AsyncMock())
    return session, repository, host, thread, deepcopy(record["assessment"])


@pytest.mark.asyncio
async def test_recorded_approval_commits_owner_snapshot_without_running_task_or_creating_message(tmp_path):
    session, repository, host, thread, event = case(tmp_path)
    revision = host.evidence.user_message_revision
    await handle_approve_guardian_denied_action(session, {"threadId": thread.id, "conversation_id": thread.id, "event": event})
    loaded = repository.get_conversation(thread.id)
    assert loaded.transcript == []
    assert loaded.context_snapshot["history"][-1]["role"] == "developer"
    assert "same context in which it was originally requested" in loaded.context_snapshot["history"][-1]["content"]
    assert loaded.context_snapshot["guardian_evidence"]["review_ledger"]["review"]["manually_approved"] is True
    assert host.evidence.user_message_revision == revision + 1
    assert host.denied_action("review")["manually_approved"] is True
    action = GuardianAction.freeze({"tool": "exec_command", "command": ["shell", "-c", "pwd"], "cwd": "/original"},
        call_id="retry-exec", turn_id="retry-turn", request_digest="retry-digest", policy_identity="exact-policy", environment_id="local")
    prompt = build_guardian_prompt(host.snapshot(), action, GuardianPermissionEvidence("local"), session_id=thread.id)
    assert "developer: The user has manually approved a specific action" in prompt.text
    assert "Do not assume this also authorizes similar operations with different payloads." in prompt.text
    assert action.json_payload in prompt.text  # The next retry still requires a complete Guardian request.
    session.emit_command_result.assert_awaited_once_with(COMMAND, "", data={"conversation_id": thread.id, "review_id": "review", "approval_recorded": True})
    await handle_approve_guardian_denied_action(session, {"threadId": thread.id, "conversation_id": thread.id, "event": event})
    assert host.evidence.user_message_revision == revision + 1
    assert len(repository.get_conversation(thread.id).context_snapshot["history"]) == len(loaded.context_snapshot["history"])


@pytest.mark.asyncio
async def test_cold_inactive_owner_restores_owned_denial_from_checkpoint(tmp_path):
    session, repository, host, thread, event = case(tmp_path, cold=True)
    await handle_approve_guardian_denied_action(session, {"threadId": thread.id, "conversation_id": thread.id, "event": event})
    assert host.builder._conversation_id == thread.id
    assert host.denied_action("review")["manually_approved"] is True
    assert session.active_conversation_id == "different-active-thread"
    assert repository.get_conversation(thread.id).context_snapshot["history"][-1]["role"] == "developer"


@pytest.mark.asyncio
async def test_failed_persistence_creates_no_live_authorization_and_leaves_action_retryable(tmp_path, monkeypatch):
    session, repository, host, thread, event = case(tmp_path)
    revision = host.evidence.user_message_revision
    before = host.builder.export_snapshot()
    def fail_commit(*args, **kwargs):
        raise OSError("disk unavailable")
    monkeypatch.setattr(repository, "commit_turn_projection", fail_commit)
    await handle_approve_guardian_denied_action(session, {"threadId": thread.id, "conversation_id": thread.id, "event": event})
    assert host.evidence.user_message_revision == revision
    assert host.builder.export_snapshot() == before
    assert "manually_approved" not in host.denied_action("review")
    assert session.send_event.await_args.args[0].data["level"] == "error"
    session.emit_command_result.assert_not_awaited()


@pytest.mark.asyncio
async def test_cancellation_after_dispatch_preserves_actual_durable_and_live_manual_approval(tmp_path, monkeypatch):
    session, repository, host, thread, event = case(tmp_path)
    entered, release = Event(), Event()
    original_commit = repository.commit_turn_projection
    def commit(*args, **kwargs):
        entered.set()
        release.wait()
        return original_commit(*args, **kwargs)
    monkeypatch.setattr(repository, "commit_turn_projection", commit)
    task = asyncio.create_task(handle_approve_guardian_denied_action(session, {"threadId": thread.id, "conversation_id": thread.id, "event": event}))
    await asyncio.to_thread(entered.wait)
    task.cancel()
    release.set()
    await task
    assert host.denied_action("review")["manually_approved"] is True
    assert repository.get_conversation(thread.id).context_snapshot["guardian_evidence"]["review_ledger"]["review"]["manually_approved"] is True


@pytest.mark.asyncio
async def test_manual_approval_projects_approved_review_ids_in_public_snapshot_and_stays_idempotent(tmp_path):
    from backend.conversations.public_projection import project_public_conversation

    session, _repository, _host, thread, event = case(tmp_path)
    await handle_approve_guardian_denied_action(session, {"threadId": thread.id, "conversation_id": thread.id, "event": event})

    cold_repo = ConversationRepository(tmp_path / "conversations")
    view = cold_repo.get_conversation_view(thread.id)
    assert view is not None
    assert view["context_snapshot"]["guardian_approved_review_ids"] == ["review"]
    assert "guardian_evidence" not in view["context_snapshot"]

    reprojected = project_public_conversation({"id": thread.id, "context_snapshot": view["context_snapshot"]}, include_transcript=False)
    assert reprojected["context_snapshot"]["guardian_approved_review_ids"] == ["review"]


@pytest.mark.asyncio
async def test_stale_guardian_host_cannot_approve_or_restore_history_after_clear_and_cold_unload(tmp_path):
    from backend.agent.guardian.host import GuardianHostState
    from backend.ws.manager import WebSocketManager

    session, repository, host, thread, event = case(tmp_path, cold=False)
    cleared = repository.clear_conversation(thread.id, context_snapshot={})
    assert cleared is not None
    cleared_revision = cleared.revision
    # Even if a stale warm GuardianHostState survived in memory, persisted truth rejects the old denial.
    assert "review" in host.evidence.review_ledger
    await handle_approve_guardian_denied_action(session, {"threadId": thread.id, "conversation_id": thread.id, "event": event})

    after = repository.get_conversation(thread.id)
    assert after is not None
    assert after.revision == cleared_revision
    assert after.context_snapshot == {}
    assert after.transcript == []
    assert session.send_event.await_args.args[0].data["level"] == "error"
    session.emit_command_result.assert_not_awaited()

    # Cold session with no execution_contexts entry still purges cached _conversation_guardian_hosts on unload.
    manager = WebSocketManager()
    cold_host = GuardianHostState(thread.id)

    class _ColdSession:
        def __init__(self, hosts, lifecycle) -> None:
            self._conversation_guardian_hosts = hosts
            self.session_lifecycle = lifecycle

    fake_session = _ColdSession(
        {thread.id: cold_host},
        SimpleNamespace(is_shutting_down=False),
    )
    manager._sessions["cold-win"] = fake_session
    assert await manager.unload_conversation_execution(thread.id, reason="conversation_cleared") is True
    assert thread.id not in fake_session._conversation_guardian_hosts

    # New denial recorded after clear still approves normally.
    fresh_builder = ContextBuilder(conversation_id=thread.id, workspace_root=tmp_path)
    fresh_event = {**event, "id": "review-after-clear"}
    fresh_record = {**denial(thread.id), "review_id": "review-after-clear", "assessment": fresh_event}
    fresh_builder.guardian_evidence.review_ledger["review-after-clear"] = fresh_record
    repository.save_context_snapshot(thread.id, fresh_builder.export_snapshot())
    session.emit_command_result.reset_mock()
    await handle_approve_guardian_denied_action(
        session,
        {"threadId": thread.id, "conversation_id": thread.id, "event": fresh_event},
    )
    final_record = repository.get_conversation(thread.id)
    assert final_record is not None
    assert final_record.context_snapshot["guardian_evidence"]["review_ledger"]["review-after-clear"]["manually_approved"] is True
    session.emit_command_result.assert_awaited_once_with(
        COMMAND,
        "",
        data={"conversation_id": thread.id, "review_id": "review-after-clear", "approval_recorded": True},
    )
