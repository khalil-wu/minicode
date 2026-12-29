from __future__ import annotations

import asyncio
from threading import Event
from types import SimpleNamespace

import pytest

from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.worktree_tools import CreateWorktreeTool, RemoveWorktreeTool


@pytest.mark.asyncio
@pytest.mark.parametrize("tool_type", [CreateWorktreeTool, RemoveWorktreeTool])
async def test_worktree_cancellation_retains_worker_until_mutation_finishes(tmp_path, monkeypatch, tool_type):
    started, release = Event(), Event()
    target = tmp_path / ".minicode" / "worktrees" / "audit"

    def mutate(**kwargs):
        started.set()
        assert release.wait(3)
        (tmp_path / "settled").write_text("done", encoding="utf-8")
        return True

    def safe_remove(**kwargs):
        mutate(**kwargs)
        return SimpleNamespace(removed=True, snapshot=None, error=None)

    manager = SimpleNamespace(repo_root=tmp_path, create_worktree=mutate, remove_worktree=mutate, safe_remove_worktree=safe_remove)

    async def resolve(context):
        return manager

    monkeypatch.setattr("backend.tools.worktree_tools._resolve_worktree_manager", resolve)
    context = ToolExecutionContext(PermissionContext(mode="bypass"), workspace_root=tmp_path)
    task = asyncio.create_task(tool_type().execute({"path": str(target)}, context))
    try:
        assert await asyncio.to_thread(started.wait, 3)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
    assert task.cancelled()
    assert (tmp_path / "settled").read_text(encoding="utf-8") == "done"
