from __future__ import annotations

import asyncio
import os
import sys

import pytest

from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, PermissionSettings, TokenBudget
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.terminal.manager import BackgroundCommandManager
from backend.terminal.task_persistence import process_identity_matches
from backend.tools.agent_tools import TaskTool
from backend.tools.command_tool import RunCommandTool
from backend.tools.registry import ToolRegistry


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel_child", [False, True])
async def test_child_private_commands_remain_owned_until_child_thread_closes(tmp_path, monkeypatch, cancel_child):
    captures = []
    class Manager(BackgroundCommandManager):
        async def shutdown(self):
            captures.extend(self._commands.values())
            await super().shutdown()
    class Model(LLMAdapter):
        def __init__(self):
            self.calls, self.waiting = 0, asyncio.Event()
        async def simple_chat(self, messages, **kwargs):
            return "Done"
        async def stream_chat(self, messages, tools=None, metadata=None):
            self.calls += 1
            if self.calls == 1:
                command = f'"{sys.executable}" -c "import time; print(123, flush=True); time.sleep(8)"'
                if os.name == "nt":
                    command = "& " + command
                yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent("command", "run_command", {
                    "command": command, "run_in_background": True, "yield_time_ms": 1000})], tool_calls_committed=True)
                yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls")
            else:
                self.waiting.set()
                if cancel_child:
                    await asyncio.Event().wait()
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Watcher started.", phase="final_answer")
                yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")
    monkeypatch.setattr("backend.agent.query_engine.BackgroundCommandManager", Manager)
    model, registry = Model(), ToolRegistry()
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    runtime = AgentRuntime(metrics_file=tmp_path / "runtime/metrics.jsonl", swarm_store_dir=tmp_path / "runtime/swarm", enable_lease_heartbeat=False)
    runtime.start_run(run_id="parent", conversation_id="child-command", session_id="parent-session")
    checker = PermissionChecker(PermissionSettings(
        builtin_approval_routing=frozenset({"require_confirm", "require_diff_review"})), tmp_path)
    task_tool = TaskTool(llm_provider=model, tool_registry_provider=registry, artifact_store=artifacts,
        permission_checker_provider=checker, agent_settings_provider=AgentSettings(max_iterations=4, code_mode_only=False),
        token_budget_provider=TokenBudget())
    registry.register(RunCommandTool(artifacts))
    registry.register(task_tool)
    owner = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=tmp_path,
        session_id="parent-session", conversation_id="child-command", task_id="parent-task", metadata={"run_id": "parent"},
        run_context=RunContext(agent_runtime=runtime), tool_registry=registry, permission_checker=checker)
    job = asyncio.create_task(task_tool.execute({"description": "Start watcher", "prompt": "Run watcher and finish."}, context=owner))
    try:
        await asyncio.wait_for(model.waiting.wait(), 8)
        if cancel_child:
            job.cancel()
        await asyncio.gather(job, return_exceptions=True)
        child = next(iter(runtime._subagents))
        thread = runtime.subagent_session(child)
        assert thread is not None and not thread.closed
        commands = list(thread.command_manager(child)._commands.values())
        assert commands and not captures
        assert all(process_identity_matches(command.pid, command.process_start_time) for command in commands)
        assert await runtime.close_subagent_session(child, reason="fixture_thread_closed")
        assert runtime.subagent_session(child) is None
        assert captures
        assert all(command.pid is not None for command in captures)
        assert all(command.status == "cancelled" and not command.cleanup_pending for command in captures)
        assert all(process_identity_matches(command.pid, command.process_start_time) is False for command in captures)
        facts = [event.payload for event in runtime.execution_journal(child).read_events() if event.event_type == "cleanup"]
        assert any(fact.get("reason") == "child_session_closed" and fact.get("status") == "cancelled" for fact in facts)
    finally:
        if not job.done():
            job.cancel()
        await asyncio.gather(job, return_exceptions=True)
        runtime.close(release_lease=True)
        artifacts.shutdown()
