from __future__ import annotations

import asyncio
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.memory import generation
from backend.memory.file_memory import FileMemory
from backend.memory.job_store import MemoryJobStore
from backend.memory.local_backend import LocalMemoryBackend
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.memory_tools import MemoryAddAdHocNoteTool
from backend.tools.registry import ToolRegistry


def test_phase2_exhausted_retry_budget_stops_until_new_input(tmp_path: Path) -> None:
    store = MemoryJobStore(tmp_path / "jobs.sqlite3")
    for now in (100, 103):
        claim = store.claim_phase2(worker_id="worker", lease_seconds=10, retry_limit=2,
                                  success_cooldown_seconds=0, now=now)
        assert claim is not None
        assert store.fail_phase2(claim, "fixture failure", retry_delay_seconds=1, now=now + 1)
    assert store.claim_phase2(worker_id="worker", lease_seconds=10, retry_limit=2,
                              success_cooldown_seconds=0, now=106) is None
    store.enqueue_phase2(now=107)
    assert store.claim_phase2(worker_id="worker", lease_seconds=10, retry_limit=2,
                              success_cooldown_seconds=0, now=108) is not None


def test_cancelled_memory_worker_remains_owned_until_actual_write_settles(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario() -> None:
        memory = FileMemory(tmp_path / "memories")
        tool = MemoryAddAdHocNoteTool(memory)
        registry = ToolRegistry()
        registry.register(tool)
        context = ToolExecutionContext(
            permission=PermissionContext(), conversation_id="finite-memory-owner",
            tool_call_id="finite-memory-call",
            cancel_event=asyncio.Event(),
        )
        entered = threading.Event()
        release = threading.Event()
        finished = threading.Event()
        actual_add = LocalMemoryBackend.add_ad_hoc_note

        def blocked_write(backend, **kwargs):
            entered.set()
            try:
                if not release.wait(3):
                    raise RuntimeError("finite memory worker barrier timed out")
                return actual_add(backend, **kwargs)
            finally:
                finished.set()

        monkeypatch.setattr(LocalMemoryBackend, "add_ad_hoc_note", blocked_write)
        monkeypatch.setattr("backend.tools.registry.CANCELLATION_DRAIN_TIMEOUT_SECONDS", 0.02)
        filename = "2026-09-30T18-00-00-finite-cancel.md"
        target = memory.memory_dir / "extensions" / "ad_hoc" / "notes" / filename
        task = asyncio.create_task(registry.execute(
            tool.name, {"filename": filename, "note": "FINITE OWNED MEMORY NOTE"}, context=context,
        ))
        try:
            assert await asyncio.to_thread(entered.wait, 3)
            context.cancel_event.set()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert not finished.is_set()
            assert not target.exists()
            owned_task, = context.pending_cleanup_tasks
            assert context.cleanup_tasks_by_call[context.tool_call_id] is owned_task
            assert any(receipt["pending"] == 1 for receipt in context.cleanup_receipts.values())
            # A second cancel cannot abandon the underlying blocking writer.
            owned_task.cancel()
            await asyncio.sleep(0)
            assert not owned_task.done()
            assert owned_task in context.pending_cleanup_tasks
        finally:
            release.set()
            await asyncio.gather(task, *context.pending_cleanup_tasks, return_exceptions=True)
            assert await asyncio.to_thread(finished.wait, 3)
        assert target.read_text(encoding="utf-8") == "FINITE OWNED MEMORY NOTE"
        assert context.pending_cleanup_tasks == set()

    asyncio.run(scenario())


def test_memory_normal_completion_returns_after_actual_append(tmp_path: Path) -> None:
    memory = FileMemory(tmp_path / "memories")
    filename = "2026-09-30T18-00-00-finite-normal.md"
    result = asyncio.run(MemoryAddAdHocNoteTool(memory).execute(
        {"filename": filename, "note": "FINITE NORMAL MEMORY NOTE"},
    ))
    assert not result.is_error
    assert result.content == "{}"
    target = memory.memory_dir / "extensions" / "ad_hoc" / "notes" / filename
    assert target.read_text(encoding="utf-8") == "FINITE NORMAL MEMORY NOTE"


def test_new_memory_input_keeps_running_owner_and_queues_next_revision(tmp_path):
    store = MemoryJobStore(tmp_path / "memory.sqlite3")
    store.enqueue_phase2(now=100)
    args = {"lease_seconds": 60, "retry_limit": 3, "success_cooldown_seconds": 0}
    first = store.claim_phase2(worker_id="one", now=100, **args)
    store.enqueue_phase2(now=101)
    assert store.owns_phase2(first)
    assert store.claim_phase2(worker_id="two", now=101, **args) is None
    assert store.complete_phase2(first, [], now=102)
    second = store.claim_phase2(worker_id="two", now=103, **args)
    assert second.input_revision > first.input_revision
    assert not store.owns_phase2(first)
    assert store.complete_phase2(second, [], now=104)


@pytest.mark.asyncio
async def test_phase2_lease_loss_cancels_the_actual_writer(monkeypatch):
    coordinator = object.__new__(generation.MemoryGenerationCoordinator)
    coordinator.store = SimpleNamespace(heartbeat_phase2=lambda *args, **kwargs: False)
    monkeypatch.setattr(generation, "PHASE2_HEARTBEAT_SECONDS", 0)
    entered = asyncio.Event()

    async def writer():
        entered.set()
        await asyncio.Future()

    owner = asyncio.create_task(writer())
    await entered.wait()
    await coordinator._heartbeat_phase2(object(), owner)
    with pytest.raises(asyncio.CancelledError):
        await owner
