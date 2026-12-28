from __future__ import annotations

import asyncio
import json
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from io import BytesIO
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, UploadFile

from backend.agent.message import AgentEvent, UserCommand
from backend.api import _state
from backend.api.routes_chat import delete_uploaded_attachment, upload_document
from backend.conversations.repository import ConversationRepository
from backend.services.general_maintenance import maintain_local_chats
from backend.skills.loader import SkillLoader
from backend.skills.manager import SkillManager
from backend.skills.runtime_roots import RuntimeSkillRoots
from backend.tests.conversations.test_conversation_window_follower import windows
from backend.tests.turns.test_cross_window_queue_ownership import _manager, _message
from backend.tests.ws.test_unconfigured_session_protocol import ProtocolSocket, protocol_environment
from backend.tests.ws.test_ws_cold_connection import _connection, _release_session
from backend.ws.manager import WebSocketManager


def test_shared_queue_edits_replace_stale_hot_text_and_survive_cold_restart(tmp_path):
    repo = ConversationRepository(tmp_path / "conversations")
    with _manager(repo, "first") as first, _manager(repo, "second") as second:
        original = _message("one")
        original.data["_model_runtime_handle"] = object()
        first.enqueue_user_message("conv_queueaudit", original)
        first.enqueue_user_message("conv_queueaudit", _message("two"))
        assert first.queued_user_messages("conv_queueaudit")[0] is original
        updated = second.update_queued_user_message("conv_queueaudit", "one", {"content": "新的用户正文", "attachments": [],
            "display_content": "修改后的正文", "context_refs": [{"kind": "skill", "name": "source", "path": "/actual/SKILL.md"}]})
        assert updated.data["assistant_message_id"] == "one"
        second.reorder_queued_user_messages("conv_queueaudit", ["two", "one"])
        first_queue = first.queued_user_messages("conv_queueaudit")
        assert [command.data["assistant_message_id"] for command in first_queue] == ["two", "one"]
        assert first_queue[1].data["content"] == "新的用户正文"
        assert first_queue[1] is not original
        assert first_queue[1].data["_submitted_content"] == "新的用户正文"
        assert original.data["content"] == "one"
    with _manager(repo, "cold") as cold:
        rows = cold.queued_user_message_snapshot("conv_queueaudit")
        assert [row["message_id"] for row in rows] == ["two", "one"]
        assert rows[1]["content"] == "新的用户正文"
        assert rows[1]["context_refs"][0]["path"] == "/actual/SKILL.md"


@pytest.mark.parametrize("ids", [[], ["one"], ["one", "one"], ["one", "foreign"]])
def test_reorder_requires_source_exact_set_without_mutating_queue(tmp_path, ids):
    repo = ConversationRepository(tmp_path / "conversations")
    with _manager(repo, "exact") as manager:
        for name in ("one", "two"):
            manager.enqueue_user_message("conv_queueaudit", _message(name))
        with pytest.raises(ValueError, match="every queued submission exactly once"):
            manager.reorder_queued_user_messages("conv_queueaudit", ids)
        assert [row["message_id"] for row in manager.queued_user_message_snapshot()] == ["one", "two"]


def test_claimed_input_cannot_be_edited_or_revived_by_stale_reorder(tmp_path):
    repo = ConversationRepository(tmp_path / "conversations")
    with _manager(repo, "first") as first, _manager(repo, "second") as second:
        first.enqueue_user_message("conv_queueaudit", _message("one"))
        first.enqueue_user_message("conv_queueaudit", _message("two"))
        second.queued_user_messages("conv_queueaudit")
        claimed = first.dequeue_user_message("conv_queueaudit")
        assert claimed.data["content"] == "one"
        assert second.update_queued_user_message("conv_queueaudit", "one", {"content": "too late"}) is None
        with pytest.raises(ValueError):
            second.reorder_queued_user_messages("conv_queueaudit", ["two", "one"])
        assert [row["message_id"] for row in second.queued_user_message_snapshot()] == ["two"]
        first.finish_user_message_dispatch("conv_queueaudit", claimed, succeeded=True)


def test_failed_edit_publish_keeps_last_durable_input_and_reports_the_io_error(tmp_path, monkeypatch):
    repo = ConversationRepository(tmp_path / "conversations")
    with _manager(repo, "writer") as manager:
        manager.enqueue_user_message("conv_queueaudit", _message("one"))
        write = manager.durable_queue._write_current_unlocked
        monkeypatch.setattr(manager.durable_queue, "_write_current_unlocked", lambda: (_ for _ in ()).throw(OSError("actual disk error")))
        with pytest.raises(OSError, match="actual disk error"):
            manager.update_queued_user_message("conv_queueaudit", "one", {"content": "not committed"})
        monkeypatch.setattr(manager.durable_queue, "_write_current_unlocked", write)
        assert manager.queued_user_message_snapshot()[0]["content"] == "one"


@pytest.mark.asyncio
async def test_real_window_dispatch_preserves_edit_owner_inputs_and_never_starts_a_new_run(windows):
    manager, owner, follower, conversation, other, start, drain = windows
    task = start()
    await follower.reemit_pending_state(conversation.id)
    owner.active_conversation_id = other.id
    for name in ("one", "two"):
        await follower.command_dispatcher._dispatch_client_command(UserCommand("user_message.queue.add", {
            "client_command_id": "add-" + name, "conversation_id": conversation.id,
            "message_id": "assistant-" + name, "user_message_id": "user-" + name, "content": "原始" + name,
            "display_content": "显示" + name, "attachments": [],
        }), follower.connection_generation)
    first = owner.run_manager.queued_user_messages(conversation.id)[0]
    assert first.data["_client_queue_key"] == follower.run_manager.durable_client_commands.path.stem
    original_acceptance_order = first.data["_guardian_acceptance_order"]
    owner.attachment_store.save(artifact_id="kept-file", content="真正的附件正文", metadata={
        "conversation_id": conversation.id, "workspace_root": conversation.workspace_root})
    await follower.command_dispatcher._dispatch_client_command(UserCommand("user_message.queue.update", {
        "client_command_id": "edit-one", "conversation_id": conversation.id, "message_id": "assistant-one",
        "content": "实际修改正文", "display_content": "实际可见正文",
        "attachments": [{"artifact_id": "kept-file", "file_name": "正文.txt", "size_bytes": 10}],
        "context_refs": [{"kind": "skill", "name": "selected-skill", "path": str(conversation.workspace_root) + "/SKILL.md"}],
        "quoted_message": {"id": "quote", "role": "assistant", "content": "保留引用"},
    }), follower.connection_generation)
    await follower.command_dispatcher._dispatch_client_command(UserCommand("user_message.queue.reorder", {
        "client_command_id": "reorder", "conversation_id": conversation.id, "message_ids": ["assistant-two", "assistant-one"],
    }), follower.connection_generation)
    await drain()
    rows = owner.run_manager.queued_user_message_snapshot(conversation.id)
    assert [row["message_id"] for row in rows] == ["assistant-two", "assistant-one"]
    assert rows[1]["content"] == "实际修改正文" and rows[1]["display_content"] == "实际可见正文"
    assert rows[1]["attachments"][0]["artifact_id"] == "kept-file"
    assert rows[1]["quoted_message"]["content"] == "保留引用"
    assert owner.run_manager.queued_user_messages(conversation.id)[1].data["_guardian_acceptance_order"] > original_acceptance_order
    assert owner.run_manager.running_task_for(conversation.id) is task and not follower.run_manager.run_tasks
    assert owner.active_conversation_id == other.id
    assert any(event.get("input", {}).get("content") == "实际修改正文" for event in follower.ws.sent if event["type"] == "user_message.queue.updated")
    assert any(event.get("client_command_id") == "edit-one" and event.get("level") == "success" for event in follower.ws.sent)
    assert not any(event.get("client_command_id") == "edit-one" for event in owner.ws.sent)


@pytest.mark.asyncio
async def test_queue_mutation_rejects_foreign_attachment_without_replacing_the_original(windows):
    _, owner, follower, conversation, other, start, drain = windows
    start()
    owner.run_manager.enqueue_user_message(conversation.id, UserCommand("user_message", {
        "assistant_message_id": "retained", "user_message_id": "retained-user", "content": "原始未修改正文"}))
    owner.attachment_store.save(artifact_id="foreign", content="other workspace bytes", metadata={
        "conversation_id": other.id, "workspace_root": other.workspace_root})
    await follower.command_dispatcher._dispatch_client_command(UserCommand("user_message.queue.update", {
        "client_command_id": "foreign-edit", "conversation_id": conversation.id, "message_id": "retained",
        "content": "forged", "attachments": [{"artifact_id": "foreign", "file_name": "private.txt"}],
    }), follower.connection_generation)
    await drain()
    assert owner.run_manager.queued_user_message_snapshot(conversation.id)[0]["content"] == "原始未修改正文"
    assert any(event.get("client_command_id") == "foreign-edit" and event.get("level") == "error" for event in follower.ws.sent)


@pytest.mark.asyncio
@pytest.mark.parametrize("preserve, other_reference, retained", [
    pytest.param(True, None, True, id="recoverable"),
    pytest.param(None, None, False, id="permanent"),
    pytest.param(False, None, False, id="explicit-permanent"),
    pytest.param("true", None, False, id="non-boolean"),
    pytest.param(None, "queue", True, id="shared-queue"),
    pytest.param(None, "history", True, id="shared-history"),
])
async def test_queue_cancel_preserves_uploads_for_restore_or_remaining_references(
    windows, tmp_path, monkeypatch, preserve, other_reference, retained,
):
    manager, owner, follower, conversation, other, start, drain = windows
    task = start()
    await follower.reemit_pending_state(conversation.id)
    owner.active_conversation_id = other.id
    monkeypatch.setattr(_state, "ws_manager", manager)
    scope = {"conversation_id": conversation.id, "workspace_root": conversation.workspace_root}
    body = "Attachment-only queue input"

    async def connected():
        return False

    upload = await upload_document(
        SimpleNamespace(is_disconnected=connected), follower.session_id, **scope,
        file=UploadFile(file=BytesIO(body.encode()), filename="queued-file.txt"),
    )
    original = {"message_id": "queued-answer", "user_message_id": "queued-user",
                "content": "", "attachments": [upload.attachment]}

    async def dispatch(command, receipt, **payload):
        assert await follower.command_dispatcher._dispatch_client_command(UserCommand(command, {
            "client_command_id": receipt, "conversation_id": conversation.id, **payload,
        }), follower.connection_generation)
        await drain()
        assert not any(event.get("client_command_id") == receipt for event in owner.ws.sent)
        return next(event for event in follower.ws.sent
                    if event["type"] == "command.result" and event.get("client_command_id") == receipt)

    def assert_attachment(session, expected):
        assert session.attachment_store.get(upload.artifact_id, **scope) == expected
        assert session.artifact_store.get(upload.artifact_id, **scope) == expected

    assert_attachment(owner, body)
    assert (await dispatch("user_message.queue.add", "add-original", **original))["level"] == "success"
    if other_reference == "queue":
        assert (await dispatch("user_message.queue.add", "add-other", **{
            **original, "message_id": "second-answer", "user_message_id": "second-user",
        }))["level"] == "success"
    elif other_reference == "history":
        owner.conversation_repo.append_transcript_message(conversation.id, {
            "id": "previous", "role": "user", "content": "Earlier input",
            "attachmentRefs": [{"artifactId": upload.artifact_id}],
        })

    result = await dispatch("user_message.queue.cancel", "cancel-original",
        message_id=original["message_id"], user_message_id=original["user_message_id"],
        **({} if preserve is None else {"preserve_attachments": preserve}))
    assert result["data"]["cancelled"] is True
    assert result["data"]["conversation_id"] == conversation.id
    assert not any(row["message_id"] == original["message_id"]
                   for row in owner.run_manager.queued_user_message_snapshot(conversation.id))
    assert_attachment(owner, body if retained else None)

    cold, _ = await WebSocketManager().connect(**_connection(tmp_path, session_id="cold-queue-window"))
    try:
        assert_attachment(cold, body if retained else None)
        result = await dispatch("user_message.queue.add", "restore-original", **original)
        assert result["level"] == ("success" if retained else "error")
        if not retained:
            assert "attachment is no longer available" in result["message"]
        rows = cold.run_manager.queued_user_message_snapshot(conversation.id)
        assert rows == owner.run_manager.queued_user_message_snapshot(conversation.id)
        restored = next((row for row in rows if row["message_id"] == original["message_id"]), None)
        if retained:
            assert restored["user_message_id"] == original["user_message_id"]
            assert restored["content"] == ""
            assert restored["attachments"][0]["artifact_id"] == upload.artifact_id
        else:
            assert restored is None
        assert owner.active_conversation_id == other.id
        assert owner.run_manager.running_task_for(conversation.id) is task
    finally:
        await _release_session(cold)


@pytest.mark.asyncio
@pytest.mark.parametrize("state, retained", [
    ("queued", True), ("claimed", True), ("steering", True), ("recoverable", True),
    ("cancelled", False), ("never-queued", False),
])
async def test_draft_maintenance_preserves_recoverable_queue_attachments(
    windows, tmp_path, monkeypatch, state, retained,
):
    manager, owner, follower, conversation, other, start, drain = windows
    task = start()
    await follower.reemit_pending_state(conversation.id)
    owner.active_conversation_id = other.id
    monkeypatch.setattr(_state, "ws_manager", manager)
    scope = {"conversation_id": conversation.id, "workspace_root": conversation.workspace_root}
    body = f"Actual bytes for a {state} upload"

    async def connected():
        return False

    upload = await upload_document(
        SimpleNamespace(is_disconnected=connected), follower.session_id, **scope,
        file=UploadFile(file=BytesIO(body.encode()), filename="aged.txt"),
    )
    original = {"message_id": "aged-answer", "user_message_id": "aged-user",
                "content": "", "attachments": [upload.attachment]}

    async def dispatch(command, receipt, **payload):
        assert await follower.command_dispatcher._dispatch_client_command(UserCommand(command, {
            "client_command_id": receipt, "conversation_id": conversation.id, **payload,
        }), follower.connection_generation)
        await drain()
        return next(event for event in follower.ws.sent
                    if event["type"] == "command.result" and event.get("client_command_id") == receipt)

    if state != "never-queued":
        assert (await dispatch("user_message.queue.add", "queue-aged", **original))["level"] == "success"
    if state in {"recoverable", "cancelled"}:
        assert (await dispatch("user_message.queue.cancel", "remove-aged",
            message_id=original["message_id"], user_message_id=original["user_message_id"],
            preserve_attachments=state == "recoverable"))["data"]["cancelled"] is True
    elif state == "claimed":
        assert owner.run_manager.dequeue_user_message(conversation.id).data["user_message_id"] == original["user_message_id"]
    elif state == "steering":
        promoted = owner.run_manager.pop_queued_user_message(conversation.id, original["message_id"], expected_turn_id="actual-turn")
        assert promoted.data["user_message_id"] == original["user_message_id"]

    for store in (owner.attachment_store, owner.artifact_store):
        assert store.get(upload.artifact_id, **scope) == (None if state == "cancelled" else body)

    if retained:
        # An unrelated window can discard a draft while this input is off the visible queue.
        result = await delete_uploaded_attachment(upload.artifact_id, follower.session_id, **scope)
        assert result["deleted"] is False and result["reason"] == "referenced_in_queue"
    if state in {"claimed", "steering"}:
        assert (await dispatch("user_message.queue.cancel", "late-cancel",
            message_id=original["message_id"], user_message_id=original["user_message_id"]))["level"] == "warning"

    future = datetime.now(UTC) + timedelta(hours=25)
    owner.artifact_store.save("short lived", source="tool", **scope)
    # The preview store has an independent timer, which can fire first.
    assert owner.artifact_store.cleanup_expired(now=future.timestamp()) == 1 + int(state == "never-queued")
    result = await maintain_local_chats(manager, auto_archive_after_days=0, compress_local_history=False,
        repository=owner.conversation_repo, now=future)
    assert result["pruned_draft_attachments"] == int(state == "never-queued")

    cold, _ = await WebSocketManager().connect(**_connection(tmp_path, session_id="cold-aged-window"))
    try:
        for store in (cold.attachment_store, cold.artifact_store):
            assert store.get(upload.artifact_id, **scope) == (body if retained else None)
        rows = cold.run_manager.queued_user_message_snapshot(conversation.id)
        assert [row["message_id"] for row in rows] == ([original["message_id"]] if state == "queued" else [])
        restored = original if not retained or state == "recoverable" else {
            **original, "message_id": "retry-answer", "user_message_id": "retry-user",
        }
        receipt = await dispatch("user_message.queue.add", "queue-aged-again", **restored)
        assert receipt["level"] == ("success" if retained else "error")
        if not retained:
            assert "attachment is no longer available" in receipt["message"]
        if state == "recoverable":
            # Restoring the same identity consumes its old undo reference.
            assert (await dispatch("user_message.queue.cancel", "permanent-after-restore",
                message_id=original["message_id"], user_message_id=original["user_message_id"]))["data"]["cancelled"] is True
            for store in (cold.attachment_store, cold.artifact_store):
                assert store.get(upload.artifact_id, **scope) is None
        assert owner.run_manager.running_task_for(conversation.id) is task
    finally:
        await _release_session(cold)


@pytest.mark.asyncio
@pytest.mark.parametrize("finalize", ["expired", "replaced", "abandoned"])
async def test_removed_queue_uploads_release_only_the_final_reference(windows, monkeypatch, finalize):
    manager, owner, follower, conversation, _, _, drain = windows
    monkeypatch.setattr(_state, "ws_manager", manager)
    scope = {"conversation_id": conversation.id, "workspace_root": conversation.workspace_root}

    async def connected():
        return False

    upload = await upload_document(SimpleNamespace(is_disconnected=connected), follower.session_id, **scope,
        file=UploadFile(file=BytesIO(b"body"), filename="shared.txt"))

    async def dispatch(command, receipt, **payload):
        await follower.command_dispatcher._dispatch_client_command(UserCommand(command, {
            "client_command_id": receipt, "conversation_id": conversation.id, **payload,
        }), follower.connection_generation)
        await drain()
        result = next(event for event in follower.ws.sent
                      if event["type"] == "command.result" and event.get("client_command_id") == receipt)
        outcome = "cancelled" if command == "user_message.queue.cancel" else "queued"
        assert result["data"][outcome] is True, result

    for name in ("first", "second"):
        identity = {"message_id": name, "user_message_id": "user-" + name}
        await dispatch("user_message.queue.add", "add-" + name, **identity, content="", attachments=[upload.attachment])
        await dispatch("user_message.queue.cancel", "remove-" + name, **identity, preserve_attachments=True)
    assert not owner.run_manager.queued_user_messages(conversation.id)

    async def discard(message_id):
        return await delete_uploaded_attachment(upload.artifact_id, follower.session_id, **scope, queued_message_id=message_id)

    assert (await discard("first"))["reason"] == "referenced_in_queue"
    assert (await discard("first"))["deleted"] is False
    if finalize == "expired":
        assert (await discard("second"))["deleted"] is True
    elif finalize == "replaced":
        await dispatch("user_message.queue.add", "replacement", message_id="new", user_message_id="new-user",
                       content="edited without attachment", attachments=[], replaces_message_id="second")
        assert (await discard(""))["deleted"] is True
    else:
        # A closed window may never send its finalize request.
        future = datetime.now(UTC) + timedelta(days=31)
        assert owner.attachment_store.prune_unreferenced_drafts(now=future.timestamp(), artifact_store=owner.artifact_store) == 1
    for store in (owner.attachment_store, owner.artifact_store):
        assert store.get(upload.artifact_id, **scope) is None


def test_cancel_must_remove_the_same_pending_input_and_publish_its_retained_files_once(tmp_path, monkeypatch):
    repo = ConversationRepository(tmp_path / "conversations")
    owner = "conv_queueaudit"
    with _manager(repo, "first") as first, _manager(repo, "second") as second:
        original = _message("selected")
        original.data.update(user_message_id="matching", attachments=[{"artifact_id": "doc", "file_name": "a.txt"}])
        first.enqueue_user_message(owner, original)
        assert not second.remove_queued_user_message(owner, "selected", user_message_id="stale", preserve_attachments=True)
        with monkeypatch.context() as patch:
            def fail_publish():
                raise OSError("queue could not commit")

            patch.setattr(second.durable_queue, "_write_current_unlocked", fail_publish)
            with pytest.raises(OSError, match="queue could not commit"):
                second.remove_queued_user_message(owner, "selected", user_message_id="matching", preserve_attachments=True)
        assert second.queued_user_messages(owner)[0].data["user_message_id"] == "matching"
        assert first.dequeue_user_message(owner) is original
        assert not second.remove_queued_user_message(owner, "selected", preserve_attachments=True)
        assert second.durable_queue.referenced_attachment_ids(owner) == {"doc"}
        first.finish_user_message_dispatch(owner, original, succeeded=True)
        assert second.durable_queue.referenced_attachment_ids(owner) == set()


@pytest.mark.asyncio
@pytest.mark.parametrize("lane, invalid", [
    ("queues", [{"type": "user_message", "data": None}]),
    ("turn_inputs", [{"type": "bad-command", "data": {}}]),
    ("inflight", {"type": "user_message", "data": {"attachments": [None]}}),
    ("inflight", {"type": "user_message", "data": {"attachments": [{"artifact_id": ["bad-id"]}]}}),
    ("queues", [{"type": "user_message", "data": {}, "host_scheduled_input": "invalid"}]),
    ("retained_uploads", {"removed-answer": {"ids": ["lost"], "removed_at": False}}),
    ("retained_uploads", {"removed-answer": {"ids": None, "removed_at": 1}}),
])
async def test_partial_queue_corruption_preserves_good_inputs_and_blocks_deletion(windows, monkeypatch, lane, invalid):
    manager, owner, follower, conversation, other, _, _ = windows
    monkeypatch.setattr(_state, "ws_manager", manager)
    scope = {"conversation_id": conversation.id, "workspace_root": conversation.workspace_root}

    async def connected():
        return False

    upload = await upload_document(SimpleNamespace(is_disconnected=connected), follower.session_id, **scope,
        file=UploadFile(file=BytesIO(b"protected"), filename="protected.txt"))
    good = _message("healthy")
    good.data.update(conversation_id=other.id)
    owner.run_manager.enqueue_user_message(other.id, good)
    path = owner.run_manager.durable_queue.path
    state = json.loads(path.read_text())
    state.setdefault(lane, {})[conversation.id] = invalid
    path.write_text(json.dumps(state))

    assert [row["content"] for row in follower.run_manager.queued_user_message_snapshot(other.id)] == ["healthy"]
    assert path.is_file() and not list(path.parent.glob("shared.json.corrupt-*"))
    assert follower.run_manager.durable_queue.load_error["reason"] == "invalid_input_records"
    next_good = _message("also-healthy")
    next_good.data.update(conversation_id=other.id)
    owner.run_manager.enqueue_user_message(other.id, next_good)
    assert [item.data["content"] for item in follower.run_manager.queued_user_messages(other.id)] == ["healthy", "also-healthy"]
    assert json.loads(path.read_text())["unreadable_inputs"] == [{lane: {conversation.id: invalid}}]
    future = (datetime.now(UTC) + timedelta(hours=25)).timestamp()
    with pytest.raises(ValueError, match="upload references"):
        owner.attachment_store.prune_unreferenced_drafts(now=future)
    with pytest.raises(ValueError, match="upload references"):
        owner.artifact_store.cleanup_expired(now=future)
    with pytest.raises(HTTPException) as error:
        await delete_uploaded_attachment(upload.artifact_id, follower.session_id, **scope)
    assert error.value.status_code == 503
    for store in (owner.attachment_store, owner.artifact_store):
        assert store.get(upload.artifact_id, **scope) == "protected"


@pytest.mark.asyncio
async def test_quarantined_shared_queue_is_not_an_empty_upload_reference_set(windows, monkeypatch):
    manager, owner, follower, conversation, _, _, _ = windows
    monkeypatch.setattr(_state, "ws_manager", manager)
    scope = {"conversation_id": conversation.id, "workspace_root": conversation.workspace_root}

    async def connected():
        return False

    upload = await upload_document(SimpleNamespace(is_disconnected=connected), follower.session_id, **scope,
        file=UploadFile(file=BytesIO(b"recoverable"), filename="recoverable.txt"))
    path = owner.run_manager.durable_queue.path
    path.write_text("{broken")
    future = (datetime.now(UTC) + timedelta(hours=25)).timestamp()
    with pytest.raises(json.JSONDecodeError):
        owner.attachment_store.prune_unreferenced_drafts(now=future)
    assert path.read_text() == "{broken"
    with pytest.raises(HTTPException) as error:
        await delete_uploaded_attachment(upload.artifact_id, follower.session_id, **scope)
    assert error.value.status_code == 503
    assert next(path.parent.glob("shared.json.corrupt-*")).read_text() == "{broken"
    with pytest.raises(ValueError, match="upload references"):
        owner.artifact_store.cleanup_expired(now=future)
    for store in (owner.attachment_store, owner.artifact_store):
        assert store.get(upload.artifact_id, **scope) == "recoverable"


@pytest.mark.asyncio
async def test_upload_delete_rechecks_transcript_at_queue_handoff(windows, monkeypatch):
    manager, owner, follower, conversation, _, _, _ = windows
    monkeypatch.setattr(_state, "ws_manager", manager)
    scope = {"conversation_id": conversation.id, "workspace_root": conversation.workspace_root}

    async def connected():
        return False

    upload = await upload_document(SimpleNamespace(is_disconnected=connected), follower.session_id, **scope,
        file=UploadFile(file=BytesIO(b"handoff"), filename="handoff.txt"))
    command = _message("original")
    command.data.update(attachments=[upload.attachment], conversation_id=conversation.id)
    owner.run_manager.enqueue_user_message(conversation.id, command)
    assert owner.run_manager.dequeue_user_message(conversation.id) is command
    guard = follower.run_manager.attachment_guard

    @contextmanager
    def finish_while_delete_is_waiting():
        owner.conversation_repo.append_transcript_message(conversation.id, {
            "id": "delivered", "role": "user", "content": "delivered",
            "attachmentRefs": [{"artifactId": upload.artifact_id}],
        })
        owner.run_manager.finish_user_message_dispatch(conversation.id, command, succeeded=True)
        with guard():
            yield

    monkeypatch.setattr(follower.run_manager, "attachment_guard", finish_while_delete_is_waiting)
    result = await delete_uploaded_attachment(upload.artifact_id, follower.session_id, **scope)
    assert result.get("reason") == "referenced_in_transcript"
    for store in (owner.attachment_store, owner.artifact_store):
        assert store.get(upload.artifact_id, **scope) == "handoff"


@pytest.mark.asyncio
async def test_extra_roots_are_global_user_scope_replaceable_watched_and_frozen_for_active_turns(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setattr(SkillLoader, "_search_dirs", lambda self: [("user", root) for root in self._extra_roots])
    notifications = asyncio.Queue()

    async def changed():
        await notifications.put(True)

    roots = RuntimeSkillRoots(changed, throttle_seconds=.05)
    first = SkillManager(SkillLoader(), runtime_roots=roots)
    second = SkillManager(SkillLoader(), runtime_roots=roots)
    root = tmp_path / "extra"
    file = root / "workflow" / "SKILL.md"
    file.parent.mkdir(parents=True)
    file.write_text("---\nname: extra-workflow\ndescription: original description\n---\nOriginal instructions", encoding="utf-8")
    try:
        await roots.set_extra_roots([str(root)])
        await asyncio.wait_for(notifications.get(), 3)
        assert first.list_all()[0]["source_level"] == "user"
        frozen = first.snapshot(None)
        assert second.get_meta("extra-workflow").description == "original description"
        file.write_text("---\nname: extra-workflow\ndescription: actual live edit\n---\nUpdated instructions", encoding="utf-8")
        await asyncio.wait_for(notifications.get(), 5)
        assert second.get_meta("extra-workflow").description == "actual live edit"
        assert frozen.get_meta("extra-workflow").description == "original description"
        missing = tmp_path / "missing"
        await roots.set_extra_roots([str(missing)])
        await asyncio.wait_for(notifications.get(), 3)
        assert first.list_all() == second.list_all() == []
        late = missing / "late" / "SKILL.md"
        late.parent.mkdir(parents=True)
        late.write_text("---\nname: late-created-skill\ndescription: Watched missing root\n---\nLate instructions", encoding="utf-8")
        await asyncio.wait_for(notifications.get(), 5)
        assert second.get_meta("late-created-skill") is not None
        await roots.set_extra_roots([])
        assert roots.roots == ()
        assert first.list_all() == []
        with pytest.raises(ValueError, match="absolute"):
            await roots.set_extra_roots(["relative/path"])
    finally:
        await roots.aclose()
    assert not roots._observer.is_alive()


@pytest.mark.asyncio
async def test_extra_roots_command_updates_both_real_session_catalogs_and_broadcasts_global_change(windows, tmp_path, monkeypatch):
    manager, owner, follower, _, _, _, drain = windows
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setattr(SkillLoader, "_search_dirs", lambda self: [("user", root) for root in self._extra_roots])

    async def changed():
        await manager.broadcast_event(AgentEvent("skills/changed", {}))

    roots = RuntimeSkillRoots(changed, throttle_seconds=.05)
    for session in (owner, follower):
        session.skill_manager = SkillManager(SkillLoader(), runtime_roots=roots)
    path = tmp_path / "runtime-skills" / "new" / "SKILL.md"
    path.parent.mkdir(parents=True)
    path.write_text("---\nname: runtime-command-skill\ndescription: Actual user runtime root\n---\nInstructions", encoding="utf-8")
    try:
        await follower.command_dispatcher._dispatch_client_command(UserCommand("skills/extraRoots/set", {
            "client_command_id": "extra-roots", "extraRoots": [str(path.parent.parent)]}), follower.connection_generation)
        await drain()
        assert owner.skill_manager.get_meta("runtime-command-skill") is not None
        assert follower.skill_manager.get_meta("runtime-command-skill") is not None
        assert all(any(event["type"] == "skills/changed" for event in session.ws.sent) for session in (owner, follower))
        assert any(event.get("client_command_id") == "extra-roots" and event.get("level") == "success" for event in follower.ws.sent)
    finally:
        await roots.aclose()


@pytest.mark.asyncio
async def test_application_websocket_entrypoint_carries_bootstrap_roots_to_new_and_reconnected_sessions(tmp_path, monkeypatch, protocol_environment):
    from backend import main
    monkeypatch.setattr(SkillLoader, "_search_dirs", lambda self: [("user", root) for root in self._extra_roots])
    skill = tmp_path / "app-shared-skills" / "workflow" / "SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("---\nname: actual-app-shared-root\ndescription: Original bootstrap owner\n---\nShared instructions", encoding="utf-8")
    sockets = [ProtocolSocket("app-shared-roots-first"), ProtocolSocket("app-shared-roots-second")]
    async with main.lifespan(main.app):
        tasks = [asyncio.create_task(main.websocket_endpoint(socket)) for socket in sockets]
        active = list(zip(sockets, tasks))
        try:
            for socket in sockets:
                await socket.until("llm.model.updated")
            manager = main._state.ws_manager
            first, second = [manager.get_session(socket.query_params["session_id"]) for socket in sockets]
            roots = main._state.bootstrap.runtime_skill_roots
            await sockets[0].command("skills/extraRoots/set", client_command_id="app-extra-roots", extraRoots=[str(skill.parent.parent)])
            result = await sockets[0].until("command.result", client_command_id="app-extra-roots")
            assert result["level"] == "success" and roots.roots == (skill.parent.parent.resolve(),)
            for session in (first, second):
                assert session.skill_manager.get_meta("actual-app-shared-root").source_level == "user"
            await sockets[0].finish(tasks[0])
            reconnect = ProtocolSocket(sockets[0].query_params["session_id"])
            reconnect_task = asyncio.create_task(main.websocket_endpoint(reconnect))
            active = [(sockets[1], tasks[1]), (reconnect, reconnect_task)]
            await reconnect.until("llm.model.updated")
            assert manager.get_session(reconnect.query_params["session_id"]) is first
            assert first.skill_manager.get_meta("actual-app-shared-root") is not None
            await reconnect.command("skills/extraRoots/set", client_command_id="replace-app-extra-roots", extraRoots=[])
            result = await reconnect.until("command.result", client_command_id="replace-app-extra-roots")
            assert result["level"] == "success" and roots.roots == ()
            assert first.skill_manager.list_all() == second.skill_manager.list_all() == []
        finally:
            for socket, task in active:
                await socket.finish(task)
