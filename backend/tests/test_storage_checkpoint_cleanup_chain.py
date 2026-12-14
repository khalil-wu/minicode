"""Isolated integration checks for Storage's deferred run-checkpoint cleanup."""
from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

from backend import runtime_paths
from backend.agent import checkpoint, runtime as agent_runtime
from backend.agent.checkpoint import load_latest_checkpoint, save_checkpoint
from backend.agent.swarm_store import FileSwarmStore
from backend.conversations.repository import ConversationRepository
from backend.services import storage_settings_service as storage
from backend.ws.handlers import conversation as conversation_handlers

NOW = datetime(2026, 12, 14, tzinfo=UTC)
OLD = datetime(2025, 1, 1, tzinfo=UTC)
TARGET = "audit-selected-conversation"
OTHER = "audit-unselected-conversation"


def _save_checkpoint(base_dir: Path, conversation_id: str, session_id: str) -> Path:
    return save_checkpoint(
        session_id=session_id,
        user_message=f"synthetic continuation for {conversation_id}",
        iterations=1,
        reply="partial synthetic reply",
        messages=[],
        tool_calls=[],
        active_skills=[],
        disabled_tools=set(),
        stopped_reason="interrupted",
        last_mutation_index=0,
        base_dir=base_dir,
        run_id=f"run-{conversation_id}",
        conversation_id=conversation_id,
    )


def _isolated_cleanup_session(monkeypatch, owner_tasks: set):
    """Supply inert peers while leaving checkpoint.py's disk operation real."""
    fake_runtime = SimpleNamespace(purge_conversation=lambda _cid, **_kwargs: {})
    monkeypatch.setattr(agent_runtime, "default_runtime_if_initialized", lambda: fake_runtime)
    monkeypatch.setattr(
        "backend.services.goal_attachment_service.cleanup_goal_attachments_for_conversation",
        lambda **_kwargs: 0,
    )

    no_op = lambda *_args, **_kwargs: 0
    session = SimpleNamespace(
        session_id="storage-checkpoint-audit-session",
        is_connected=True,
        ws_manager=SimpleNamespace(
            conversation_delete_cleanup_owner=lambda _cid: owner_tasks,
        ),
        cleanup_tasks=set(),
        _ui_agent_state_tasks={},
        _ui_agent_state_pending={},
        _ui_agent_state_cache={},
        _conversation_streams={},
        _interrupted_conversation_ids=set(),
        run_manager=SimpleNamespace(
            forget_conversation=no_op,
            durable_client_commands=None,
        ),
        conversation_runtime=SimpleNamespace(forget_code_store=no_op),
        checkpoint_manager=SimpleNamespace(delete_for_conversation=no_op),
        attachment_store=SimpleNamespace(delete_for_conversation=no_op),
        artifact_store=SimpleNamespace(delete_for_conversation=no_op),
        fork_registry=SimpleNamespace(delete_for_conversation_across_sessions=no_op),
        diagnostic_store=SimpleNamespace(delete_for_conversation=no_op),
        emit_command_result=AsyncMock(),
    )
    return session


def _run_gated_checkpoint_cleanup(monkeypatch, session, conversation_id: str):
    """Keep the production cleanup task pending long enough to inspect ownership."""
    real_to_thread_cancel_safe = conversation_handlers.to_thread_cancel_safe
    checkpoint_started = asyncio.Event()
    release_checkpoint = asyncio.Event()

    async def gated_to_thread_cancel_safe(func, *args, **kwargs):
        if func is checkpoint.clear_checkpoints_for_conversation:
            checkpoint_started.set()
            await release_checkpoint.wait()
        return await real_to_thread_cancel_safe(func, *args, **kwargs)

    async def run():
        counts, errors = await conversation_handlers._purge_conversation_runtime_state(
            session, conversation_id,
        )
        await asyncio.wait_for(checkpoint_started.wait(), timeout=5)
        tasks = tuple(session.ws_manager.conversation_delete_cleanup_owner(conversation_id))
        assert len(tasks) == 1
        task = tasks[0]
        assert not task.done()
        release_checkpoint.set()
        await asyncio.wait_for(task, timeout=10)
        # Let retain_cleanup_task's settled callback release the delete owner.
        await asyncio.sleep(0)
        return counts, errors, task

    # The retry must start with the real dispatcher, not a gate from a prior event loop.
    with monkeypatch.context() as patch:
        patch.setattr(conversation_handlers, "to_thread_cancel_safe", gated_to_thread_cancel_safe)
        return asyncio.run(run())


def test_deferred_cleanup_completes_across_sessions_and_preserves_unselected_chat(
    monkeypatch, tmp_path: Path,
) -> None:
    runtime_root = tmp_path / "agent-runtime"
    monkeypatch.setattr(runtime_paths, "agent_runtime_root", lambda: runtime_root)
    _save_checkpoint(runtime_root, TARGET, "session-selected-1")
    _save_checkpoint(runtime_root, TARGET, "session-selected-2")
    other_path = _save_checkpoint(runtime_root, OTHER, "session-selected-1")
    owner_tasks: set = set()
    session = _isolated_cleanup_session(monkeypatch, owner_tasks)

    counts, errors, task = _run_gated_checkpoint_cleanup(monkeypatch, session, TARGET)

    assert counts["run_checkpoints"] == 0
    assert counts["run_checkpoints_pending"] == 1  # immediate command snapshot, not completion
    assert errors == []
    assert task.done() and task.exception() is None
    assert owner_tasks == set()
    assert session.emit_command_result.await_count == 0
    assert load_latest_checkpoint(
        "session-selected-1", runtime_root, conversation_id=TARGET,
    ) is None
    assert load_latest_checkpoint(
        "session-selected-2", runtime_root, conversation_id=TARGET,
    ) is None
    retained = load_latest_checkpoint(
        "session-selected-1", runtime_root, conversation_id=OTHER,
    )
    assert retained is not None and retained.conversation_id == OTHER
    assert other_path.is_file()


def test_ambiguous_checkpoint_failure_is_reported_and_retried_after_repair(
    monkeypatch, tmp_path: Path,
) -> None:
    runtime_root = tmp_path / "agent-runtime"
    monkeypatch.setattr(runtime_paths, "agent_runtime_root", lambda: runtime_root)
    target_path = _save_checkpoint(runtime_root, TARGET, "session-shared")
    other_path = _save_checkpoint(runtime_root, OTHER, "session-shared")
    ambiguous = runtime_root / "checkpoints" / "session-shared" / "legacy-ambiguous.json"
    ambiguous.write_text('{"legacy_checkpoint":', encoding="utf-8")

    owner_tasks: set = set()
    session = _isolated_cleanup_session(monkeypatch, owner_tasks)
    counts, errors, failed_task = _run_gated_checkpoint_cleanup(monkeypatch, session, TARGET)

    assert counts["run_checkpoints_pending"] == 1
    assert errors == []  # async failure is surfaced by its own warning, not folded into this snapshot
    assert failed_task.done() and failed_task.exception() is None
    assert ambiguous.is_file()  # unknown ownership is retained, not guessed away
    warnings = [
        call for call in session.emit_command_result.await_args_list
        if call.args[:2] == (
            "conversation.delete",
            "Conversation deleted, but legacy run checkpoints could not be removed.",
        )
    ]
    assert len(warnings) == 1
    assert warnings[0].kwargs["level"] == "warning"
    assert warnings[0].kwargs["data"]["cleanup_errors"] == ["run_checkpoints"]
    assert other_path.is_file()

    # Repair only this synthetic ambiguous file to an explicitly different owner,
    # then model a caller retrying the same production cleanup path.
    ambiguous.write_text(json.dumps({"conversation_id": OTHER}), encoding="utf-8")
    if not target_path.is_file():
        target_path = _save_checkpoint(runtime_root, TARGET, "session-shared")
    counts, errors, recovered_task = _run_gated_checkpoint_cleanup(monkeypatch, session, TARGET)

    assert counts["run_checkpoints_pending"] == 1
    assert errors == []
    assert recovered_task.done() and recovered_task.exception() is None
    assert session.emit_command_result.await_count == 1
    assert owner_tasks == set()
    assert ambiguous.is_file()  # valid evidence for OTHER remains protected
    assert load_latest_checkpoint(
        "session-shared", runtime_root, conversation_id=TARGET,
    ) is None
    retained = load_latest_checkpoint(
        "session-shared", runtime_root, conversation_id=OTHER,
    )
    assert retained is not None and retained.conversation_id == OTHER
    assert other_path.is_file()


def test_concurrent_storage_review_change_skips_delete_and_preserves_both_checkpoints(
    monkeypatch, tmp_path: Path,
) -> None:
    runtime_root = tmp_path / "agent-runtime"
    monkeypatch.setattr(runtime_paths, "agent_runtime_root", lambda: runtime_root)
    repo = ConversationRepository(tmp_path / "conversations")
    chat = repo.create_conversation(title="Synthetic review target")
    selected_path = _save_checkpoint(runtime_root, chat.id, "review-selected")
    other_path = _save_checkpoint(runtime_root, OTHER, "review-selected")
    original_bytes = {path: path.read_bytes() for path in (selected_path, other_path)}
    repo._mutate_meta(
        chat.id,
        lambda record: (
            setattr(record, "updated_at", OLD.isoformat()),
            setattr(record, "archived", True),
        ),
        touch_updated_at=False,
    )
    store = FileSwarmStore(tmp_path / "swarm")
    review = storage.review_storage(
        repo, days=90, archived_only=True, store=store, now=NOW,
    )
    item = next(entry for entry in review["chats"] if entry["id"] == chat.id)
    original_changed = storage.storage_review_changed
    mutation_observed = []

    def concurrent_change_then_compare(repo_arg, conversation_id, snapshot, **kwargs):
        # This hook runs inside the production pre-delete review check, after
        # the initial conversation read and before stop/delete side effects.
        repo_arg.rename_conversation(conversation_id, "Changed concurrently; keep")
        mutation_observed.append(True)
        return original_changed(repo_arg, conversation_id, snapshot, **kwargs)

    monkeypatch.setattr(storage, "storage_records", lambda: store)
    monkeypatch.setattr(storage, "storage_review_changed", concurrent_change_then_compare)
    stop_run = AsyncMock()
    monkeypatch.setattr(conversation_handlers, "_stop_conversation_run", stop_run)
    session = SimpleNamespace(
        conversation_repo=repo,
        emit_command_result=AsyncMock(),
    )
    from backend.services.conversation_payload_service import parse_conversation_delete_request

    request = parse_conversation_delete_request({
        "conversation_id": chat.id,
        "storage_review": item["snapshot"],
    })
    asyncio.run(conversation_handlers._handle_conversation_delete_fenced(session, request))

    assert mutation_observed == [True]
    stop_run.assert_not_awaited()
    assert repo.get_conversation_summary(chat.id).title == "Changed concurrently; keep"
    receipt = session.emit_command_result.await_args
    assert receipt.args[0] == "conversation.delete"
    assert receipt.kwargs["level"] == "warning"
    assert receipt.kwargs["data"]["deleted"] is False
    assert receipt.kwargs["data"]["reason"] == "storage_review_changed"
    assert receipt.kwargs["data"]["conversation_id"] == chat.id
    assert {path: path.read_bytes() for path in original_bytes} == original_bytes
    assert load_latest_checkpoint(
        "review-selected", runtime_root, conversation_id=chat.id,
    ) is not None
    retained = load_latest_checkpoint(
        "review-selected", runtime_root, conversation_id=OTHER,
    )
    assert retained is not None and retained.conversation_id == OTHER
    assert other_path.is_file()
