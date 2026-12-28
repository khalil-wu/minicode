"""Codex app-server-host.js handleArchivedThreadSideEffects → deleteArchivedHeartbeats."""

from __future__ import annotations

import asyncio
import threading
from unittest.mock import AsyncMock

import pytest

from backend.agent.message import UserCommand
from backend.tasks import scheduler as scheduler_module
from backend.tasks.scheduler import ScheduledTaskRun, TaskScheduler
from backend.tests.app_server.test_app_server_thread_list import _make_service, _RpcHarness
from backend.tests.context.test_context_fork_activation_chain import _connected_fork_session
from backend.tests.desktop.test_header_archive_home_chain import _archive
from backend.tests.ws.test_ws_cold_connection import _release_session
from backend.ws.handlers import conversation as handlers


@pytest.fixture
def scheduler(tmp_path, monkeypatch):
    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", tmp_path / "scheduled_tasks.json")
    host = TaskScheduler()
    monkeypatch.setattr(scheduler_module, "_GLOBAL_SCHEDULER", host)
    monkeypatch.setattr(handlers, "_schedule_long_term_memory_forgetting", lambda *_: None)
    return host


def _add(host, tid, root, **kwargs):
    return host.add_task("Schedule", "Check", "0 * * * *", workspace_root=str(root), conversation_id=tid, **kwargs)


@pytest.mark.asyncio
async def test_archive_dispatch_only_retires_target_heartbeats_after_commit_and_undo_keeps_history(
    tmp_path, monkeypatch, scheduler,
):
    session, connection, target = await _connected_fork_session(tmp_path, monkeypatch)
    repository = session.conversation_repo
    try:
        sibling = repository.create_conversation(title="Other", workspace_root=target.workspace_root)
        active = _add(scheduler, target.id, target.workspace_root)
        paused = _add(scheduler, target.id, tmp_path / "other-owner")
        assert scheduler.toggle_task(paused.id, False)
        cron = _add(scheduler, target.id, target.workspace_root, kind="cron")
        unrelated = _add(scheduler, sibling.id, target.workspace_root)
        kept = {task.id: task.to_dict() for task in (cron, unrelated)}
        history = ScheduledTaskRun(task_id=active.id, conversation_id=target.id, status="completed",
            result_summary="Keep my summary", workspace_root=active.workspace_root)
        scheduler._runs[history.id] = history
        scheduler._save()
        updates = []

        async def changed():
            updates.append((repository.get_conversation_summary(target.id).archived, scheduler.list_tasks()))

        scheduler.set_on_change(changed)
        assert await session.command_dispatcher._dispatch_client_command(_archive(target), session.connection_generation)
        await session.event_outbox.drain_delivery()
        result = next(msg for msg in connection["websocket"].sent if msg.get("command") == "conversation.archive")
        assert result["level"] == "success" and result["data"]["archived"]
        assert repository.get_conversation(target.id).transcript == target.transcript
        assert updates and all(archived for archived, _ in updates)
        assert {row["id"] for row in updates[-1][1]} == set(kept)
        assert active.deleted_at and paused.deleted_at
        assert not active.enabled and active.next_run_at is None
        assert target.id not in scheduler._delete_fenced_conversations
        undo = UserCommand("conversation.unarchive", {"conversation_id": target.id, "client_command_id": "undo-archive"})
        assert await session.command_dispatcher._dispatch_client_command(undo, session.connection_generation)
        assert not repository.get_conversation_summary(target.id).archived
        for host in (scheduler, TaskScheduler()):
            assert {row["id"] for row in host.list_tasks()} == set(kept)
            assert {tid: host._tasks[tid].to_dict() for tid in kept} == kept
            assert host.list_runs(task_id=active.id) == [history.to_dict()]
            assert host.run_now(active.id) is None and host.retry_run(history.id) is None
            assert not host.toggle_task(paused.id, True)
    finally:
        await _release_session(session)


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["native-denied", "mcp", "missing", "cancelled"])
async def test_uncommitted_ws_archive_preserves_definitions_and_releases_admission(tmp_path, monkeypatch, scheduler, failure):
    session, connection, target = await _connected_fork_session(tmp_path, monkeypatch)
    try:
        task = _add(scheduler, target.id, target.workspace_root)
        cron = _add(scheduler, target.id, target.workspace_root, kind="cron")
        before = [task.to_dict(), cron.to_dict()]
        if failure == "native-denied":
            monkeypatch.setattr(handlers, "_request_conversation_resource_cleanup", AsyncMock(return_value={"action": "deny"}))
        elif failure == "mcp":
            monkeypatch.setattr(handlers, "_close_conversation_mcp_apps", AsyncMock(return_value=False))
        elif failure == "missing":
            monkeypatch.setattr(session.conversation_repo, "set_archived", lambda *_: None)
        else:
            monkeypatch.setattr(handlers, "_close_conversation_mcp_apps", AsyncMock(side_effect=asyncio.CancelledError))
        command = handlers.handle_conversation_archive(session, {
            "conversation_id": target.id, "client_resource_cleanup": failure == "native-denied",
        })
        if failure == "cancelled":
            with pytest.raises(asyncio.CancelledError):
                await command
        else:
            await command
            await session.event_outbox.drain_delivery()
            result = next(msg for msg in connection["websocket"].sent if msg.get("command") == "conversation.archive")
            assert result["level"] == "error"
        assert not session.conversation_repo.get_conversation_summary(target.id).archived
        assert target.id not in scheduler._delete_fenced_conversations
        for host in (scheduler, TaskScheduler()):
            assert [host._tasks[item.id].to_dict() for item in (task, cron)] == before
    finally:
        await _release_session(session)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["local", "other-store", "persistence-error"])
async def test_thread_archive_rpc_respects_scheduler_store_and_commit(tmp_path, monkeypatch, scheduler, mode):
    root = tmp_path / "remote" if mode == "other-store" else tmp_path
    root.mkdir(exist_ok=True)
    service, repo = _make_service(root)
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        tid = (await rpc.rpc("thread/start", {"cwd": str(root)}))["thread"]["id"]
        task = _add(scheduler, tid, tmp_path)
        original = task.to_dict()
        if mode == "persistence-error":
            def rejected(*args):
                raise OSError("conversation storage failed")
            monkeypatch.setattr(repo, "set_archived", rejected)
            assert "error" in await rpc.rpc_raw("thread/archive", {"threadId": tid})
        else:
            await rpc.rpc("thread/archive", {"threadId": tid})
            assert repo.get_conversation_summary(tid).archived
            await rpc.rpc("thread/unarchive", {"threadId": tid})
        assert not repo.get_conversation_summary(tid).archived
        assert tid not in scheduler._delete_fenced_conversations
        for host in (scheduler, TaskScheduler()):
            if mode == "local":
                assert host.list_tasks() == []
            else:
                assert host._tasks[task.id].to_dict() == original
    finally:
        await rpc.close()


@pytest.mark.asyncio
async def test_cancellation_during_successful_persist_retires_schedules_before_releasing_fence(tmp_path, monkeypatch, scheduler):
    session, _, target = await _connected_fork_session(tmp_path, monkeypatch)
    task = _add(scheduler, target.id, target.workspace_root)
    persist = session.conversation_repo.set_archived
    entered, finish = threading.Event(), threading.Event()

    def held_commit(*args):
        entered.set()
        assert finish.wait(5)
        return persist(*args)

    monkeypatch.setattr(session.conversation_repo, "set_archived", held_commit)
    request = asyncio.create_task(handlers.handle_conversation_archive(session, {"conversation_id": target.id}))
    try:
        assert await asyncio.to_thread(entered.wait, 5)
        assert task.enabled and task.deleted_at is None
        assert scheduler.run_now(task.id) is None
        request.cancel()
        finish.set()
        with pytest.raises(asyncio.CancelledError):
            await request
        assert session.conversation_repo.get_conversation_summary(target.id).archived
        assert TaskScheduler().list_tasks() == []
        assert target.id not in scheduler._delete_fenced_conversations
    finally:
        finish.set()
        await asyncio.gather(request, return_exceptions=True)
        await _release_session(session)


@pytest.mark.asyncio
async def test_archive_drains_target_writer_before_commit_and_keeps_other_workers(tmp_path, monkeypatch, scheduler):
    session, _, target = await _connected_fork_session(tmp_path, monkeypatch)
    sibling = session.conversation_repo.create_conversation(workspace_root=target.workspace_root,
        model_selection={"model": "fixture-model"})
    active = _add(scheduler, target.id, target.workspace_root)
    other = _add(scheduler, sibling.id, target.workspace_root)
    running = set()
    ready, finish = asyncio.Event(), asyncio.Event()

    async def on_fire(task, _run):
        running.add(task.id)
        if len(running) == 2:
            ready.set()
        try:
            await finish.wait()
        finally:
            running.remove(task.id)

    scheduler._on_fire = on_fire
    persist = session.conversation_repo.set_archived

    def checked_commit(*args):
        assert running == {other.id}
        assert active.deleted_at is None and active.enabled
        return persist(*args)

    monkeypatch.setattr(session.conversation_repo, "set_archived", checked_commit)
    try:
        local = scheduler.run_now(active.id)
        kept = scheduler.run_now(other.id)
        await asyncio.wait_for(ready.wait(), 5)
        assert await handlers.handle_conversation_archive(session, {"conversation_id": target.id})
        assert active.deleted_at and local.status == "cancelled" and not local.cleanup_pending
        assert running == {other.id} and kept.status == "running"
        finish.set()
        await scheduler._run_tasks[kept.id]
        restored = TaskScheduler()
        assert restored._runs[kept.id].status == "completed"
        assert restored._runs[local.id].status == "cancelled"
        assert [row["id"] for row in restored.list_tasks()] == [other.id]
    finally:
        finish.set()
        await scheduler.stop()
        await _release_session(session)


@pytest.mark.asyncio
async def test_failed_heartbeat_store_does_not_undo_archive_or_hide_unpersisted_change(tmp_path, monkeypatch, scheduler, caplog):
    session, connection, target = await _connected_fork_session(tmp_path, monkeypatch)
    try:
        broken = _add(scheduler, target.id, tmp_path / "read-only")
        healthy = _add(scheduler, target.id, target.workspace_root)
        original = broken.to_dict()
        write = scheduler._write_state_file

        def write_project(path, tasks, runs):
            if path == scheduler_module._project_schedule_file(broken.workspace_root):
                raise OSError("read only project")
            write(path, tasks, runs)

        monkeypatch.setattr(scheduler, "_write_state_file", write_project)
        assert await session.command_dispatcher._dispatch_client_command(_archive(target), session.connection_generation)
        await session.event_outbox.drain_delivery()
        result = next(msg for msg in connection["websocket"].sent if msg.get("command") == "conversation.archive")
        assert result["level"] == "success" and session.conversation_repo.get_conversation_summary(target.id).archived
        assert "Failed to delete archived heartbeats" in caplog.text
        for host in (scheduler, TaskScheduler()):
            assert host._tasks[broken.id].to_dict() == original
            assert host._tasks[healthy.id].deleted_at
    finally:
        await _release_session(session)


@pytest.mark.asyncio
async def test_overlapping_admission_fences_keep_other_claim_and_block_new_definitions(tmp_path, scheduler):
    task = _add(scheduler, "owner", tmp_path)
    await scheduler.suspend_for_conversation("owner")
    await scheduler.suspend_for_conversation("owner")
    scheduler.end_conversation_delete("owner")
    assert scheduler.run_now(task.id) is None
    with pytest.raises(ValueError, match="archived or deleted"):
        await asyncio.to_thread(_add, scheduler, "owner", tmp_path)
    scheduler.end_conversation_delete("owner")
    assert "owner" not in scheduler._delete_fenced_conversations
    assert _add(scheduler, "owner", tmp_path).enabled


@pytest.mark.asyncio
async def test_pending_heartbeat_cannot_replay_after_archive_and_restore(tmp_path, monkeypatch, scheduler):
    session, _, target = await _connected_fork_session(tmp_path, monkeypatch)
    try:
        task = _add(scheduler, target.id, target.workspace_root, recurring=False)
        orphan = ScheduledTaskRun(task_id=task.id, workspace_root=task.workspace_root, conversation_id=target.id)
        task.last_run_id = orphan.id
        scheduler._runs[orphan.id] = orphan
        scheduler._save()
        assert await handlers.handle_conversation_archive(session, {"conversation_id": target.id})
        assert await handlers.handle_conversation_unarchive(session, {"conversation_id": target.id})
        restored = TaskScheduler()
        assert restored._reconcile_orphaned_runs() == []
        assert restored.retry_run(orphan.id) is None
        assert TaskScheduler()._runs[orphan.id].status == "cancelled"
    finally:
        await _release_session(session)


@pytest.mark.asyncio
async def test_concurrent_edit_and_archive_preserve_both_changes_in_one_project(tmp_path, monkeypatch, scheduler):
    session, _, target = await _connected_fork_session(tmp_path, monkeypatch)
    task = _add(scheduler, target.id, target.workspace_root)
    other = _add(scheduler, "other", target.workspace_root)
    write = scheduler._write_state_file
    retire = scheduler._delete_archived_heartbeats
    writing, retiring, release = threading.Event(), threading.Event(), threading.Event()

    def held_write(path, tasks, runs):
        if not writing.is_set():
            writing.set()
            assert release.wait(5)
        write(path, tasks, runs)

    def retire_after_commit(tid):
        retiring.set()
        return retire(tid)

    monkeypatch.setattr(scheduler, "_write_state_file", held_write)
    monkeypatch.setattr(scheduler, "_delete_archived_heartbeats", retire_after_commit)
    edit = asyncio.create_task(asyncio.to_thread(scheduler.toggle_task, other.id, False))
    archive = None
    try:
        assert await asyncio.to_thread(writing.wait, 5)
        archive = asyncio.create_task(handlers.handle_conversation_archive(session, {"conversation_id": target.id}))
        assert await asyncio.to_thread(retiring.wait, 5)
        release.set()
        assert await edit and await archive
        for host in (scheduler, TaskScheduler()):
            assert host._tasks[task.id].deleted_at
            assert not host._tasks[other.id].enabled and not host._tasks[other.id].deleted_at
    finally:
        release.set()
        await asyncio.gather(edit, *([archive] if archive is not None else []), return_exceptions=True)
        await _release_session(session)
