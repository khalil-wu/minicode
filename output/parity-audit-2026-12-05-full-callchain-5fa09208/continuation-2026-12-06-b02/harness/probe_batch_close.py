"""Audit real tool batch close ownership without models, subprocesses or user data.

Run from repository root: .venv/bin/python <this file>
The only tool bodies are event-controlled memory fixtures. Scheduling, registry,
authorization, gate, result projection and the tested wrappers are production.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT))


async def run_cases(workspace: Path):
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
        kwargs = dict(ctx=builder, state=state, tool_registry=registry,
                      permission_checker=checker, approval_handler=None,
                      skill_manager=None, permission_context=permission, tool_ctx=context)
        tracker_cancelled = []
        if mode == "flush_queue":
            stream = _flush_queue(calls, **{key: value for key, value in kwargs.items() if key != "skill_manager"})
        elif mode == "execute_tool_batch":
            stream = execute_tool_batch(calls, **kwargs)
        elif mode == "runner":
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
        "flush_queue", "execute_tool_batch", "runner", "transition",
    )]
    results.append(await scenario("transition", normal=True))
    results.append(await scenario("transition", cancel_while_waiting=True))
    results.append(await scenario("tool_turn"))
    assert results[0]["after_close"]["second_finished"]
    assert results[0]["after_close"]["second_cancelled"]
    for result in results[1:4]:
        assert result["after_close"]["second_started"]
        assert not result["after_close"]["second_finished"]
        assert not result["after_close"]["second_cancelled"]
        assert result["after_close"]["cleanup_owner_pending"] == 0
        assert result["after_close"]["cleanup_tasks_by_call_pending"] == 1
    assert results[3]["after_close"]["tracker_cancelled"]
    assert results[4]["after_close"]["second_finished"]
    assert results[4]["after_close"]["second_success"]
    assert results[5]["after_close"]["second_finished"]
    assert results[5]["after_close"]["second_cancelled"]
    assert not results[6]["after_close"]["second_finished"]
    assert not results[6]["after_close"]["second_cancelled"]
    assert results[6]["after_release"]["second_success"]
    return results


def main():
    with tempfile.TemporaryDirectory(prefix="minicode-b02-batch-close-") as temporary:
        os.environ["MINICODE_STATE_ROOT"] = temporary
        cases = asyncio.run(run_cases(Path(temporary)))
    paths = [
        "backend/agent/tool_batch_runner.py", "backend/agent/tool_batch_execution.py",
        "backend/agent/tool_transition.py", "backend/agent/tool_execution_gate.py",
        "backend/agent/tool_turn_runtime.py", "backend/agent/tool_execution.py", "backend/tools/registry.py",
    ]
    result = {
        "status": "seven expected observations confirmed",
        "boundary": "Real production batch/registry/permission/gate/transition. Event-controlled memory tool bodies. No model, network, shell, user files, WS/RPC, full QueryEngine turn or real OS process.",
        "source_sha256": {path: hashlib.sha256((ROOT / path).read_bytes()).hexdigest() for path in paths},
        "cases": cases,
    }
    target = Path(__file__).with_suffix(".json")
    target.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
