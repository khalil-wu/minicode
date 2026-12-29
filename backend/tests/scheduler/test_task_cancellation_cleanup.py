from __future__ import annotations

import asyncio

import pytest

from backend.tasks import scheduler as scheduler_module
from backend.tasks.manager import TaskManager


@pytest.mark.asyncio
async def test_managed_task_retains_source_until_cancel_cleanup_finishes():
    manager = TaskManager(max_tasks=1)
    entered = asyncio.Event()
    release = asyncio.Event()
    managed = None

    async def source():
        manager.cancel(managed.id)
        try:
            await asyncio.Future()
        except asyncio.CancelledError:
            entered.set()
            await release.wait()

    managed = manager.create("fixture", source(), timeout=10)
    await entered.wait()
    await asyncio.sleep(0)
    assert managed.cleanup_pending
    assert not managed.source_task.done()
    assert not managed.is_terminal
    manager.prune()
    assert manager.get(managed.id) is managed
    release.set()
    await asyncio.gather(managed.source_task, managed.task, return_exceptions=True)
    await asyncio.sleep(0)
    assert not managed.cleanup_pending
    assert managed.is_terminal


@pytest.mark.asyncio
async def test_scheduler_cancel_before_worker_start_finalizes_receipt(tmp_path, monkeypatch):
    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", tmp_path / "schedule.json")
    scheduler = scheduler_module.TaskScheduler()
    task = scheduler.add_task("fixture", "unused", "* * * * *")
    run = scheduler.run_now(task.id)
    worker = scheduler._run_tasks[run.id]
    assert scheduler.cancel_run(run.id)
    await asyncio.gather(worker, return_exceptions=True)
    await asyncio.sleep(0)
    assert run.status == "cancelled"
    assert not run.cleanup_pending
    assert run.cleanup_completed_at
    assert run.id not in scheduler._run_tasks
