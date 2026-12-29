from __future__ import annotations

import asyncio
import time
from typing import Any

import pytest

from backend.agent.tool_execution import run_tool_with_timeout
from backend.llm.base import ToolCallEvent
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tasks.manager import TaskManager
from backend.tests.support.tool_fixtures import DelayedWriteTool
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.registry import ToolRegistry


def test_tool_timeout_returns_at_cleanup_deadline_and_retains_resistant_task(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class ResistantTool(BaseTool):
        name = "release_alignment_resistant"
        permission = PermissionLevel.AUTO
        timeout_seconds = 0.001

        def __init__(self, release: asyncio.Event, finished: asyncio.Event) -> None:
            self.release = release
            self.finished = finished

        def get_schema(self) -> ToolSchema:
            return ToolSchema(
                name=self.name,
                description="Ignore cancellation until explicitly released",
                parameters={"type": "object", "properties": {}},
            )

        async def execute(self, _args: dict[str, Any], **_kwargs: Any) -> ToolResult:
            try:
                while not self.release.is_set():
                    try:
                        await self.release.wait()
                    except asyncio.CancelledError:
                        continue
                return ToolResult(content="released")
            finally:
                self.finished.set()

    async def scenario() -> tuple[ToolResult, bool, float, bool, bool, dict[str, Any]]:
        release = asyncio.Event()
        finished = asyncio.Event()
        registry = ToolRegistry()
        registry.register(ResistantTool(release, finished))
        context = ToolExecutionContext(permission=PermissionContext(mode="bypass"))

        async def release_later() -> None:
            await asyncio.sleep(0.05)
            release.set()

        releaser = asyncio.create_task(release_later())
        started = time.monotonic()
        result = await run_tool_with_timeout(
            ToolCallEvent(id="resistant", name="release_alignment_resistant", arguments={}),
            registry,
            context,
        )
        elapsed = time.monotonic() - started
        retained_while_running = len(context.pending_cleanup_tasks) == 1
        receipt_at_return = dict(result.cleanup_receipt)
        await releaser
        await asyncio.wait_for(finished.wait(), timeout=1.0)
        # Two yields: the resistant task settles first, and its retention
        # done-callback runs on the following loop iteration.
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        return (
            result,
            finished.is_set(),
            elapsed,
            retained_while_running,
            bool(context.pending_cleanup_tasks),
            receipt_at_return,
        )

    monkeypatch.setattr(
        "backend.agent.tool_execution.CANCELLATION_DRAIN_TIMEOUT_SECONDS",
        0.001,
    )
    (
        result,
        finished,
        elapsed,
        retained_while_running,
        retained_after_settlement,
        receipt_at_return,
    ) = asyncio.run(scenario())

    assert result.status == "timeout"
    assert finished is True
    assert elapsed < 0.04
    assert retained_while_running is True
    assert retained_after_settlement is False
    assert receipt_at_return["pending"] == 1
    assert receipt_at_return["completed"] is False
    assert receipt_at_return["timed_out"] is True
    assert receipt_at_return["retry_safe"] is False
    assert receipt_at_return["manual_recovery_required"] is True
    assert result.cleanup_receipt["pending"] == 0
    assert result.cleanup_receipt["completed"] is True
    assert result.cleanup_receipt["timed_out"] is True
    assert result.cleanup_receipt["cleanup_completed_after_deadline"] is True


@pytest.mark.asyncio
@pytest.mark.parametrize("managed", [False, True])
async def test_tool_timeout_cancels_real_write_before_cleanup_is_reported(tmp_path, managed, monkeypatch):
    marker = tmp_path / "late.txt"
    tool = DelayedWriteTool(marker)
    registry = ToolRegistry()
    registry.register(tool)
    manager = TaskManager() if managed else None
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"),
        workspace_root=tmp_path, conversation_id="release-timeout", task_manager=manager,
        cancel_event=asyncio.Event())
    wait = asyncio.wait

    async def wait_after_source_entry(tasks, *, timeout=None, return_when=asyncio.ALL_COMPLETED):
        if timeout == tool.timeout_seconds:
            # This case proves cancellation inside execute, not the speed of
            # cold schema/hook setup before the source coroutine is scheduled.
            source_entry = asyncio.create_task(tool.entered.wait())
            try:
                await wait(set(tasks) | {source_entry}, return_when=asyncio.FIRST_COMPLETED)
                assert tool.entered.is_set(), "Source did not enter execution"
            finally:
                source_entry.cancel()
                await asyncio.gather(source_entry, return_exceptions=True)
        return await wait(tasks, timeout=timeout, return_when=return_when)

    monkeypatch.setattr("backend.agent.tool_execution.asyncio.wait", wait_after_source_entry)
    try:
        result = await run_tool_with_timeout(ToolCallEvent("write", tool.name, {}), registry, context)
        assert result.status == "timeout"
        assert result.cleanup_receipt["completed"] and result.cleanup_receipt["pending"] == 0
        assert tool.cancelled.is_set()
        await asyncio.sleep(.17)
        assert not marker.exists()
        if manager:
            assert all(item.status == "cancelled" for item in manager.list())
    finally:
        if manager:
            await manager.cancel_all_and_wait()


@pytest.mark.asyncio
async def test_managed_timeout_retains_cancellation_resistant_source_until_real_settlement(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.agent.tool_execution.CANCELLATION_DRAIN_TIMEOUT_SECONDS", .01)
    monkeypatch.setattr("backend.tools.registry.CANCELLATION_DRAIN_TIMEOUT_SECONDS", .01)
    entered, cancelled, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    class Tool(DelayedWriteTool):
        async def execute(self, args, context=None):
            entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                await release.wait()
                self.marker.write_text("actual late mutation", encoding="utf-8")
                return ToolResult("late result", status="success")
    manager, registry = TaskManager(), ToolRegistry()
    tool = Tool(tmp_path / "late.txt")
    registry.register(tool)
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"),
        workspace_root=tmp_path, task_manager=manager, cancel_event=asyncio.Event())
    wait = asyncio.wait

    async def wait_after_source_entry(tasks, *, timeout=None, return_when=asyncio.ALL_COMPLETED):
        if timeout == tool.timeout_seconds:
            # Exercise cancellation of an executing source, independently of
            # cold schema/hook setup before the source coroutine is scheduled.
            source_entry = asyncio.create_task(entered.wait())
            try:
                await wait(set(tasks) | {source_entry}, return_when=asyncio.FIRST_COMPLETED)
                assert entered.is_set(), "Managed source did not enter execution"
            finally:
                source_entry.cancel()
                await asyncio.gather(source_entry, return_exceptions=True)
        return await wait(tasks, timeout=timeout, return_when=return_when)

    monkeypatch.setattr("backend.agent.tool_execution.asyncio.wait", wait_after_source_entry)
    try:
        result = await run_tool_with_timeout(ToolCallEvent("resistant", tool.name, {}), registry, context)
        await asyncio.wait_for(cancelled.wait(), 1)
        assert cancelled.is_set()
        assert result.status == "timeout" and result.cleanup_receipt["pending"] > 0
        assert not result.cleanup_receipt["completed"]
        assert context.pending_cleanup_tasks and not tool.marker.exists()
        release.set()
        await asyncio.wait(context.pending_cleanup_tasks)
        await asyncio.sleep(0)
        assert tool.marker.read_text(encoding="utf-8") == "actual late mutation"
        assert result.status == "timeout"
    finally:
        release.set()
        await manager.cancel_all_and_wait()
