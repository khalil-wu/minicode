"""Closing a live tool-result stream settles its actual child tasks before returning."""
from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest


async def _exercise_close(workspace: Path):
    from backend.agent.context import ContextBuilder
    from backend.agent.run_context import RunContext
    from backend.agent.state import AgentState
    from backend.agent.tool_batch_execution import _flush_queue, execute_tool_batch
    from backend.agent.tool_batch_runner import ToolBatchRunner
    from backend.agent.tool_execution_gate import ToolExecutionGate
    from backend.agent.tool_transition import ToolTransitionController, project_tool_transition
    from backend.agent.tool_turn_runtime import execute_tool_turn
    from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
    from backend.agent.tool_stream_tracker import StreamingToolTracker
    from backend.config import PermissionSettings
    from backend.llm.base import ToolCallEvent
    from backend.permissions.checker import PermissionChecker
    from backend.permissions.context import ToolExecutionContext
    from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
    from backend.tools.registry import ToolRegistry

    class MemoryTool(BaseTool):
        permission = PermissionLevel.AUTO
        read_only = True

        def __init__(self, name, release=None):
            self.name = name
            self.release = release
            self.started = asyncio.Event()
            self.finished = asyncio.Event()
            self.cancelled = False
            self.success = False

        def get_schema(self):
            return ToolSchema(self.name, "Event-controlled memory audit fixture", {
                "type": "object", "properties": {},
            })

        async def execute(self, args, context=None):
            self.started.set()
            try:
                if self.release is not None:
                    await self.release.wait()
                self.success = True
                return ToolResult("memory fixture completed")
            except asyncio.CancelledError:
                self.cancelled = True
                raise
            finally:
                self.finished.set()

    async def scenario(mode, *, normal=False, cancel_while_waiting=False):
        release = asyncio.Event()
        first = MemoryTool("audit_first")
        second = MemoryTool("audit_second", release)
        registry = ToolRegistry()
        for tool in (first, second):
            registry.register(tool)
        checker = PermissionChecker(PermissionSettings(), workspace)
        permission = checker.build_context(mode="bypass")
        owner = RunContext(tool_execution_gate=ToolExecutionGate(limit=0, initial_completed=0))
        context = ToolExecutionContext(permission=permission, workspace_root=workspace, run_context=owner)
        builder = ContextBuilder(workspace_root=workspace)
        state = AgentState(user_message="memory-only audit", workspace_root=workspace)
        calls = [ToolCallEvent(id=key, name=tool.name, arguments={})
                 for key, tool in (("first", first), ("second", second))]
        if mode == "rejection":
            calls.append(ToolCallEvent(id="missing", name="audit_missing", arguments={}))
        kwargs = dict(ctx=builder, state=state, tool_registry=registry,
                      permission_checker=checker, approval_handler=None,
                      skill_manager=None, permission_context=permission, tool_ctx=context)
        tracker_cancelled = []
        if mode == "flush_queue":
            stream = _flush_queue(calls, **{key: value for key, value in kwargs.items() if key != "skill_manager"})
        elif mode == "execute_tool_batch":
            stream = execute_tool_batch(calls, **kwargs)
        elif mode in {"runner", "rejection"}:
            stream = ToolBatchRunner(**kwargs).run(calls)
        elif mode == "transition":
            controller = ToolTransitionController(
                ctx=builder, state=state, tool_registry=registry,
                permission_checker=checker, approval_handler=None, skill_manager=None,
                tool_context=context, refresh_permission=lambda: False,
                clear_stream_tracking=lambda: None, record_tool_call=lambda: None,
            )
            execution = controller.start(tool_calls=calls, content="", phase="commentary",
                                         provider_items=[], replace_tool_calls=lambda _: None)
            stream = project_tool_transition(execution, cancel_remaining=lambda: tracker_cancelled.append(True))
        elif mode == "tool_turn":
            stream = execute_tool_turn(
                pending_tool_calls=calls, provider_phase="commentary", provider_items=[],
                tool_batch_count=0, turn_start_tool_call_count=0, state=state,
                context_builder=builder, stream_state=StreamAttemptState(), stream_text=StreamTextState(),
                tool_tracker=StreamingToolTracker(), tool_registry=registry,
                permission_checker=checker, approval_handler=None, skill_manager=None,
                tool_context=context, turn_kernel=SimpleNamespace(refresh_live_permission_context=lambda: False),
                settings=SimpleNamespace(max_tool_calls=0),
                turn_budget_controller=SimpleNamespace(evaluate=lambda **_: None),
                budget_runtime=SimpleNamespace(local_tokens_used=lambda: 0, turn_cost_usd=lambda: 0, rollout_boundary=lambda **_: None),
                deadline_controller=SimpleNamespace(elapsed=lambda: 0), record_tool_call=lambda: None,
            )
        else:
            raise ValueError(mode)
        events = []
        observed = {}
        consumer = None
        try:
            async with asyncio.timeout(4):
                async for event in stream:
                    events.append({"type": event.type, "id": event.data.get("id")})
                    if event.type == "tool_result" and event.data.get("id") == "first":
                        assert second.started.is_set(), "Both actual tool tasks must have started"
                        if normal:
                            release.set()
                        else:
                            break
                if cancel_while_waiting:
                    consumer = asyncio.create_task(anext(stream))
                    await asyncio.sleep(0)
                    consumer.cancel()
                    await asyncio.gather(consumer, return_exceptions=True)
                await stream.aclose()
                observed = {
                    "mode": mode,
                    "normal_completion": normal,
                    "cancel_during_anext": cancel_while_waiting,
                    "events_before_close": events,
                    "after_close": {
                        "second_started": second.started.is_set(),
                        "second_finished": second.finished.is_set(),
                        "second_cancelled": second.cancelled,
                        "second_success": second.success,
                        "cleanup_owner_pending": len(context.pending_cleanup_tasks),
                        "cleanup_tasks_by_call_pending": sum(not task.done() for task in context.cleanup_tasks_by_call.values()),
                        "tracker_cancelled": bool(tracker_cancelled),
                    },
                }
                release.set()
                await second.finished.wait()
                observed["after_release"] = {
                    "second_cancelled": second.cancelled,
                    "second_success": second.success,
                }
        finally:
            release.set()
            await stream.aclose()
            if consumer is not None:
                await asyncio.gather(consumer, return_exceptions=True)
            await asyncio.gather(*context.cleanup_tasks_by_call.values(), return_exceptions=True)
            # Let Python's async-generator finalizers close orphaned forwarding
            # frames before the next independent case. No product timer changed.
            await asyncio.sleep(0.01)
        return observed

    results = [await scenario(mode) for mode in (
        "flush_queue", "execute_tool_batch", "runner", "transition", "rejection",
    )]
    results.append(await scenario("transition", normal=True))
    results.append(await scenario("transition", cancel_while_waiting=True))
    results.append(await scenario("tool_turn"))
    for result in results:
        observation = result["after_close"]
        assert observation["second_started"], result
        assert observation["second_finished"], result
        assert observation["cleanup_owner_pending"] == 0, result
        assert observation["cleanup_tasks_by_call_pending"] == 0, result
        if result["normal_completion"]:
            assert observation["second_success"], result
            assert not observation["second_cancelled"], result
        else:
            assert observation["second_cancelled"], result
            assert not observation["second_success"], result
    return results


@pytest.mark.asyncio
async def test_tool_result_close_settles_every_live_batch_wrapper_and_rejection_lane(tmp_path):
    observations = await _exercise_close(tmp_path)
    assert len(observations) == 8
