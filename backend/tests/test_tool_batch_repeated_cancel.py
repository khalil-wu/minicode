"""Cancellation during a non-streaming tool turn's cleanup retains its owner."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from contextlib import aclosing
from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.message import AgentEvent
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
from backend.agent.tool_execution_gate import ToolExecutionGate
from backend.agent.tool_stream_tracker import StreamingToolTracker
from backend.agent.tool_turn_runtime import execute_tool_turn
from backend.config import PermissionSettings
from backend.llm.base import ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import ToolExecutionContext
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.registry import ToolRegistry


class MemoryTool(BaseTool):
    permission = PermissionLevel.AUTO
    read_only = True

    def __init__(self, name: str, operation: Callable[[], Awaitable[ToolResult]]) -> None:
        self.name = name
        self.operation = operation

    def get_schema(self) -> ToolSchema:
        return ToolSchema(self.name, "Event-controlled tool", {"type": "object", "properties": {}})

    async def execute(self, args, context=None) -> ToolResult:
        return await self.operation()


@pytest.mark.asyncio
@pytest.mark.parametrize("consumer_exits_at_result", [False, True])
async def test_cancelling_during_parallel_batch_cleanup_keeps_the_call_receipt(
    tmp_path, consumer_exits_at_result,
):
    sibling_started = asyncio.Event()
    cleanup_started = asyncio.Event()
    cleanup_release = asyncio.Event()
    sibling_finished = asyncio.Event()
    first_result = asyncio.Event()

    async def finish_first() -> ToolResult:
        await sibling_started.wait()
        return ToolResult("Completed observation")

    async def wait_sibling() -> ToolResult:
        sibling_started.set()
        try:
            await asyncio.Future()
        except asyncio.CancelledError:
            cleanup_started.set()
            await cleanup_release.wait()
            raise
        finally:
            sibling_finished.set()

    registry = ToolRegistry()
    registry.register(MemoryTool("memory_first", finish_first))
    registry.register(MemoryTool("memory_sibling", wait_sibling))
    calls = [
        ToolCallEvent(id="first", name="memory_first", arguments={}),
        ToolCallEvent(id="sibling", name="memory_sibling", arguments={}),
    ]
    checker = PermissionChecker(PermissionSettings(), tmp_path)
    run = RunContext(tool_execution_gate=ToolExecutionGate(limit=0, initial_completed=0))
    context = ToolExecutionContext(
        permission=checker.build_context(mode="bypass"),
        workspace_root=tmp_path,
        run_context=run,
        pending_cleanup_tasks=run.lifecycle_cleanup_tasks,
    )
    state = AgentState(user_message="record completed tool observations", workspace_root=tmp_path)
    builder = ContextBuilder(workspace_root=tmp_path)
    tracker = StreamingToolTracker()
    tracker.add_tools(calls)

    async def consume() -> None:
        async with aclosing(execute_tool_turn(
            pending_tool_calls=calls,
            provider_phase="commentary",
            provider_items=[],
            tool_batch_count=0,
            turn_start_tool_call_count=0,
            state=state,
            context_builder=builder,
            stream_state=StreamAttemptState(),
            stream_text=StreamTextState(),
            tool_tracker=tracker,
            tool_registry=registry,
            permission_checker=checker,
            approval_handler=None,
            skill_manager=None,
            tool_context=context,
            turn_kernel=SimpleNamespace(refresh_live_permission_context=lambda: False),
            settings=SimpleNamespace(max_tool_calls=0),
            turn_budget_controller=SimpleNamespace(evaluate=lambda **_: None),
            budget_runtime=SimpleNamespace(
                local_tokens_used=lambda: 0, turn_cost_usd=lambda: 0, rollout_boundary=lambda **_: None,
            ),
            deadline_controller=SimpleNamespace(elapsed=lambda: 0),
            record_tool_call=lambda: None,
        )) as events:
            async for event in events:
                if isinstance(event, AgentEvent) and event.type == "tool_result" and event.data["id"] == "first":
                    first_result.set()
                    if consumer_exits_at_result:
                        break

    consumer = asyncio.create_task(consume())
    try:
        async with asyncio.timeout(5):
            await first_result.wait()
            if not consumer_exits_at_result:
                consumer.cancel()
            await cleanup_started.wait()
            assert consumer.cancel()
            with pytest.raises(asyncio.CancelledError):
                await consumer

            assert not sibling_finished.is_set()
            assert context.cleanup_tasks_by_call["sibling"] in run.lifecycle_cleanup_tasks
            receipt = context.cleanup_receipts.get("sibling")
            assert receipt is not None, (context.cleanup_receipts, tracker.status_snapshot())
            assert receipt["requested"] and receipt["timed_out"] and receipt["pending"] == 1
            assert tracker.status_snapshot() == ()
            assert [record.tool_call_id for record in state.tool_calls if record.status == "success"] == ["first"]
            history_results = [entry for entry in builder.export_snapshot()["history"] if entry["role"] == "tool"]
            assert len(history_results) == 1
            assert history_results[0]["tool_call_id"] == "first"
            assert "Completed observation" in history_results[0]["content"]
    finally:
        cleanup_release.set()
        if not consumer.done():
            consumer.cancel()
        await asyncio.gather(consumer, return_exceptions=True)
        async with asyncio.timeout(5):
            while pending := tuple(run.lifecycle_cleanup_tasks):
                await asyncio.gather(*pending, return_exceptions=True)

    assert sibling_finished.is_set()
    assert context.cleanup_receipts["sibling"]["completed"]
    assert context.cleanup_receipts["sibling"]["pending"] == 0
