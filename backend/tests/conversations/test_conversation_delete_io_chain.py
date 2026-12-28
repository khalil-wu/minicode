from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.conversations.repository import ConversationRepository
from backend.ws.handlers import conversation as conversation_handlers
from backend.ws.manager import WebSocketManager


@pytest.mark.parametrize("blocked_stage", ["summary", "delete"])
@pytest.mark.parametrize("shutdown", [False, True])
def test_delete_disk_io_keeps_event_loop_and_new_conversation_owner_available(monkeypatch, tmp_path, blocked_stage, shutdown):
    async def run() -> None:
        repository = ConversationRepository(tmp_path / "conversations")
        target = repository.create_conversation(title="Delete this chat")
        other = repository.create_conversation(title="Keep the workspace draft",
            context_snapshot={"scratch": "Unchanged other conversation"})
        manager = WebSocketManager()
        blocked = asyncio.Event()
        release = threading.Event()
        loop = asyncio.get_running_loop()
        loop_thread = threading.get_ident()
        disk_method = repository.get_conversation_summary if blocked_stage == "summary" else repository.delete_conversation

        def blocked_disk(conversation_id, **kwargs):
            assert threading.get_ident() != loop_thread
            loop.call_soon_threadsafe(blocked.set)
            if not release.wait(timeout=2):
                raise AssertionError("The event loop failed to release its blocked disk worker")
            return disk_method(conversation_id, **kwargs)

        monkeypatch.setattr(repository, "get_conversation_summary" if blocked_stage == "summary" else "delete_conversation", blocked_disk)
        session = SimpleNamespace(
            session_id="delete-io-owner", active_conversation_id=target.id, is_connected=True,
            conversation_repo=repository, ws_manager=manager, cleanup_tasks=set(),
            background_manager=SimpleNamespace(destroy_for_conversation=AsyncMock()),
            terminal_manager=SimpleNamespace(destroy_sessions_for_conversation=AsyncMock()),
            emit_command_result=AsyncMock(), send_conversation_list=AsyncMock(),
        )
        activate = AsyncMock()
        monkeypatch.setattr(conversation_handlers, "_stop_conversation_run", AsyncMock(return_value=True))
        monkeypatch.setattr(conversation_handlers, "_purge_conversation_replay_state", AsyncMock(return_value=({}, [])))
        monkeypatch.setattr(conversation_handlers, "_purge_conversation_runtime_state", AsyncMock(return_value=({}, [])))
        monkeypatch.setattr(conversation_handlers, "_schedule_long_term_memory_forgetting", lambda *args: None)
        monkeypatch.setattr(conversation_handlers, "_activate_conversation_or_blank", activate)
        monkeypatch.setattr("backend.tasks.scheduler.get_global_scheduler", lambda: SimpleNamespace(destroy_for_conversation=AsyncMock()))
        monkeypatch.setattr("backend.preview.launcher.stop_preview_launches_for_conversation", AsyncMock())

        await conversation_handlers.handle_conversation_delete(session, {"conversation_id": target.id})
        tasks = tuple(manager._conversation_delete_tasks)
        try:
            await asyncio.wait_for(blocked.wait(), timeout=1)
            assert manager.conversation_delete_fence(target.id)
            # The native disk operation stays blocked while the renderer's
            # owner changes. Delete completion must preserve that choice.
            session.active_conversation_id = other.id
            await asyncio.sleep(0)
            assert all(not task.done() for task in tasks)
            if shutdown:
                # Exercise the actual manager shutdown cancellation before
                # and during disk mutation, then let the worker settle.
                draining = asyncio.create_task(manager._drain_conversation_delete_tasks())
                await asyncio.sleep(0)
                assert tasks[0].cancelling()
                assert manager.conversation_delete_fence(target.id)
        finally:
            release.set()
            await asyncio.gather(*tasks, return_exceptions=True)
        if shutdown:
            await draining
        assert session.active_conversation_id == other.id
        activate.assert_not_awaited()
        if shutdown and blocked_stage == "summary":
            assert tasks[0].cancelled()
            session.emit_command_result.assert_not_awaited()
            assert repository.get_conversation(target.id) is not None
        else:
            assert tasks[0].result() is None
            session.emit_command_result.assert_awaited_once()
            assert session.emit_command_result.await_args.kwargs["level"] == "success"
            assert session.emit_command_result.await_args.kwargs["data"]["deleted"] is True
            assert repository.get_conversation(target.id) is None
        assert manager.conversation_delete_fence(target.id) is None
        assert repository.get_conversation(other.id).context_snapshot["scratch"] == "Unchanged other conversation"

    asyncio.run(run())


@pytest.mark.parametrize("preserve_message_board", [False, True])
def test_delete_hands_cleanup_to_runtime_published_after_cold_probe(monkeypatch, tmp_path, preserve_message_board):
    from backend.agent import runtime as runtime_module

    async def run() -> None:
        runtime = runtime_module.AgentRuntime(
            metrics_file=tmp_path / "metrics.jsonl", swarm_store_dir=tmp_path / "swarm",
            enable_lease_heartbeat=False,
        )
        target = runtime.start_run(conversation_id="delete-publication-target", run_id="target-run")
        other = runtime.start_run(conversation_id="keep-publication-other", run_id="other-run")
        runtime.complete_run(target.run_id)
        runtime.complete_run(other.run_id)
        published = []
        cold_purge = runtime_module.purge_persisted_conversation_runtime

        def publish_before_cold_purge(conversation_id, **kwargs):
            published.append(runtime)
            return cold_purge(conversation_id, **kwargs)

        monkeypatch.setattr(runtime_module, "default_runtime_if_initialized", lambda: published[0] if published else None)
        monkeypatch.setattr(runtime_module, "purge_persisted_conversation_runtime", publish_before_cold_purge)
        monkeypatch.setattr("backend.agent.checkpoint.clear_checkpoints_for_conversation", lambda _: 0)
        monkeypatch.setattr("backend.services.goal_attachment_service.cleanup_goal_attachments_for_conversation", lambda **_: 0)
        empty_store = SimpleNamespace(delete_for_conversation=lambda _: 0)
        session = SimpleNamespace(
            ws_manager=None, cleanup_tasks=set(), run_manager=SimpleNamespace(forget_conversation=lambda _: None),
            conversation_runtime=SimpleNamespace(forget_code_store=lambda _: 0),
            checkpoint_manager=empty_store, attachment_store=empty_store, artifact_store=empty_store,
            diagnostic_store=empty_store,
            fork_registry=SimpleNamespace(delete_for_conversation_across_sessions=lambda _: 0),
            is_connected=False,
        )
        try:
            counts, errors = await conversation_handlers._purge_conversation_runtime_state(
                session, target.conversation_id, preserve_message_board=preserve_message_board,
            )
            await asyncio.gather(*session.cleanup_tasks)
            assert published == [runtime]
            assert errors == []
            assert counts["agent_runs"] == 1
            assert runtime.get_run(target.run_id) is None
            assert runtime.get_run(other.run_id) is not None
            assert runtime._swarm_store.get_agent_run(target.run_id) is None
            assert runtime._swarm_store.get_agent_run(other.run_id) is not None
        finally:
            runtime.close(release_lease=True)

    asyncio.run(run())


@pytest.mark.asyncio
async def test_delete_restores_removed_checkout_when_the_manifest_fails(tmp_path, monkeypatch):
    from backend.services.conversation_payload_service import parse_conversation_delete_request

    repo = ConversationRepository(tmp_path / "conversations")
    target = repo.create_conversation(title="Keep workspace")
    owner = SimpleNamespace(active_conversation_id=target.id, session_lifecycle=SimpleNamespace(
        clear_workspace_runtime=lambda: None), switch_workspace_for_conversation=AsyncMock())
    session = SimpleNamespace(ws_manager=None, cleanup_tasks=set(), conversation_repo=repo, emit_command_result=AsyncMock())
    cleanup = {"removed": True, "head": "old-head", "snapshot_id": "saved-checkout", "path": str(tmp_path / "workspace")}
    restore = AsyncMock(return_value={"restored": True, "errors": []})
    monkeypatch.setattr(conversation_handlers, "_cleanup_conversation_worktree", AsyncMock(return_value=cleanup))
    monkeypatch.setattr(conversation_handlers, "_restore_removed_conversation_worktree", restore)

    def fail_delete(*args, **kwargs):
        raise OSError("disk unavailable")

    monkeypatch.setattr(repo, "delete_conversation", fail_delete)
    request = parse_conversation_delete_request({"conversation_id": target.id, "cleanup_worktree": True})
    with repo.conversation_lifecycle(target.id) as lock:
        await conversation_handlers._commit_conversation_delete(session, request, target, [owner], lock, None, None)
    restore.assert_awaited_once_with(session, target, cleanup)
    owner.switch_workspace_for_conversation.assert_awaited_once_with(target, announce=False)
    receipt = session.emit_command_result.await_args.kwargs
    assert receipt["level"] == "error" and receipt["data"]["deleted"] is False
    assert receipt["data"]["rollback_completed"] and receipt["data"]["snapshot_id"] == "saved-checkout"
    assert ConversationRepository(tmp_path / "conversations").get_conversation(target.id).title == "Keep workspace"
