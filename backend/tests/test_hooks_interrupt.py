"""Interrupt is a bounded terminal observer, independent of Stop/model control."""
from __future__ import annotations

import asyncio
import json
import shlex
import sys
import time
from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.event_envelope import EventEnvelope
from backend.agent.execution_journal import execution_journal_owner
from backend.agent.lifecycle_observer import LifecycleObserverOwner
from backend.agent.message import AgentEvent
from backend.agent.query_engine import QueryEngine
from backend.agent.query_journal import QueryJournalRecorder
from backend.agent.query_terminal import QueryTerminalTransaction
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.agent.turn_kernel import TurnKernel
from backend.hooks.discovery import snapshot_from_settings
from backend.hooks.dispatcher import HookExecution
from backend.hooks.manager import HookEvent, HookManager, _HookEntry
from backend.hooks.reducer import execution_succeeded_for_once, reduce_hook_executions
from backend.hooks.runners import HookExecutionError, HookExecutionResult, _entry_timeout_seconds
from backend.permissions.context import PermissionContext, ToolExecutionContext


def _settings(*handlers, event="interrupt", matcher="does-not-match"):
    return {"hooks": {event: [{"matcher": matcher, "hooks": list(handlers)}]}}


def _bound_manager(tmp_path, handlers, *, cancelled=True, emit_event=None):
    manager = HookManager.from_settings(_settings(*handlers), workspace_root=tmp_path)
    manager.scope_id = "thread"
    run = RunContext(hook_manager=manager, cancel_reason="user_interrupted")
    cancel_event = asyncio.Event()
    if cancelled:
        cancel_event.set()
    context = ToolExecutionContext(
        permission=PermissionContext(approval_policy="never"), run_context=run,
        session_id="window", conversation_id="thread", turn_id="turn",
        metadata={"run_id": "run"}, cancel_event=cancel_event,
        deadline_monotonic=time.monotonic() - 1, workspace_root=tmp_path,
        emit_event=emit_event,
    )
    manager.bind_runtime(llm=None, tool_registry=None, tool_context=context)
    return manager, run, context


def test_interrupt_discovery_has_short_timeout_no_matcher_and_sync_mcp():
    snapshot = snapshot_from_settings(_settings(
        {"type": "command", "command": "observe"},
        {"type": "command", "command": "bounded", "timeout": 99},
        {"type": "mcp_tool", "server": "docs", "tool": "inspect", "input": {}, "async": True},
        {"type": "prompt", "prompt": "not supported"},
    ), workspace_root=None)
    manager = HookManager.from_snapshot(snapshot)
    entries = manager.hooks[HookEvent.INTERRUPT]
    assert len(entries) == 3
    assert [_entry_timeout_seconds(entry, HookEvent.INTERRUPT) for entry in entries] == [1, 3, 1]
    assert entries[2].run_async is False
    assert len(manager.preview(HookEvent.INTERRUPT, match_target="anything")) == 3
    assert any("Clamping interrupt hook timeout" in warning for warning in snapshot.warnings)
    assert any("handler type is not supported by Codex" in warning for warning in snapshot.warnings)
    session_end = snapshot_from_settings(_settings(
        {"type": "mcp_tool", "server": "docs", "tool": "inspect", "input": {}}, event="session_end",
    ), workspace_root=None)
    assert not session_end.entries
    assert any("SessionEnd MCP hooks are not supported" in warning for warning in session_end.warnings)


@pytest.mark.parametrize("stdout,exit_code,valid,message", [
    ("", 0, True, ""),
    ('{"systemMessage":"Observer warning"}', 0, True, "Observer warning"),
    ('{"systemMessage":null}', 0, True, ""),
    ('{"system_message":"wrong spelling"}', 0, False, ""),
    ('{"systemMessage":3}', 0, False, ""),
    ('{"continue":false,"additional_context":"resume","decision":"block"}', 0, False, ""),
    ("plain diagnostic", 0, False, ""),
    ('{"systemMessage":"must not apply"}', 2, False, ""),
])
def test_interrupt_output_is_strict_and_never_controls_continuation(stdout, exit_code, valid, message):
    entry = _HookEntry(matcher=None, entry_id="observer", source="user")
    execution = HookExecution(entry=entry, stdout=stdout, stderr="", exit_code=exit_code,
        configured_order=0, completion_order=0, duration_ms=1)
    result = reduce_hook_executions(HookEvent.INTERRUPT, [execution], expected_event_name="interrupt")
    assert result.failed is not valid
    assert result.system_message == message
    assert not result.blocked and not result.prevent_continuation and not result.retry
    assert result.additional_context == result.custom_instructions == ""
    assert result.feedback is None
    assert result.permission_decision == "" and result.updated_input is None
    assert result.run_summaries[0]["stdout"] == stdout
    assert execution_succeeded_for_once(HookEvent.INTERRUPT, execution, expected_event_name="interrupt") is valid


@pytest.mark.asyncio
async def test_real_interrupt_command_receives_source_input_after_turn_was_cancelled(tmp_path):
    capture = tmp_path / "input.json"
    script = tmp_path / "observer.py"
    script.write_text(
        "import json, pathlib, sys\n"
        f"pathlib.Path({str(capture)!r}).write_text(sys.stdin.read(), encoding='utf-8')\n"
        "print(json.dumps({'systemMessage': 'Observed interruption'}))\n",
        encoding="utf-8",
    )
    if sys.platform == "win32":
        quote = lambda value: "'" + str(value).replace("'", "''") + "'"
        command, shell = f"& {quote(sys.executable)} {quote(script)}", "powershell"
    else:
        command, shell = f"{shlex.quote(sys.executable)} {shlex.quote(str(script))}", "bash"
    manager, _run, original = _bound_manager(tmp_path, [{
        "type": "command", "command": command, "shell": shell, "timeout": 3,
    }])
    result = await manager.run_interrupt(turn_id="turn", model="active-model", permission_mode="bypassPermissions")
    assert not result.failed and result.system_message == "Observed interruption"
    assert json.loads(capture.read_text(encoding="utf-8")) == {
        "session_id": "thread", "turn_id": "turn", "transcript_path": None,
        "cwd": str(tmp_path), "hook_event_name": "Interrupt", "model": "active-model",
        "permission_mode": "bypassPermissions",
    }
    assert original.cancel_event.is_set() and original.deadline_monotonic < time.monotonic()


@pytest.mark.asyncio
@pytest.mark.parametrize("output", [
    '{"systemMessage":"warning"}',
    '{"system_message":"must not reach next model","additional_context":"never inject"}',
])
async def test_configured_async_interrupt_does_not_delay_terminal_or_feed_next_model(tmp_path, monkeypatch, output):
    emitted, started, release = [], asyncio.Event(), asyncio.Event()

    async def emit(event_type, data):
        emitted.append((event_type, data))

    async def execute(_entry, *, runtime, **_kwargs):
        assert runtime.tool_context.cancel_event is None
        assert runtime.tool_context.deadline_monotonic is None
        started.set()
        await release.wait()
        return HookExecutionResult(output, "", 0)

    monkeypatch.setattr("backend.hooks.runners._execute_command", execute)
    manager, _run, _context = _bound_manager(tmp_path, [{
        "type": "command", "command": "observer", "async": True, "async_rewake": True,
    }], emit_event=emit)
    result = await asyncio.wait_for(manager.run_interrupt(
        turn_id="turn", model="model", permission_mode="default",
    ), 1)
    await started.wait()
    assert not result.failed and manager.pending_async_hooks == 1
    assert not release.is_set() and not emitted
    release.set()
    await manager.drain_async_hooks()
    assert manager.take_async_context() == ()
    assert len(emitted) == 1 and emitted[0][0] == "agent.item"
    assert emitted[0][1]["status"] == ("completed" if "systemMessage" in output else "failed")


@pytest.fixture
def terminal_owner(tmp_path):
    runtime = AgentRuntime(metrics_file=tmp_path / "metrics.jsonl", swarm_store_dir=tmp_path / "swarm",
        enable_lease_heartbeat=False)
    record = runtime.start_run(run_id="interrupt-run", conversation_id="thread", session_id="window")
    manager, run, tool_context = _bound_manager(tmp_path, [{
        "type": "mcp_tool", "server": "docs", "tool": "observe",
        "input": {"path": "${transcript_path}", "model": "${model}", "permission": "${permission_mode}"},
    }])
    run.agent_runtime = runtime
    run.active_model_execution = SimpleNamespace(model="last-step-model")
    state, builder = AgentState(user_message="request"), ContextBuilder()
    metadata = {"run_id": record.run_id, "turn_id": "turn", "conversation_id": "thread", "assistant_message_id": "answer"}
    kernel = TurnKernel(runtime=runtime, run_record=record, metadata=metadata,
        emit_event=None, initial_user_message=state.user_message, state=state, run_context=run)
    journal = runtime.execution_journal(execution_journal_owner("conversation", "interrupt-test", "thread"))
    recorder = QueryJournalRecorder(journal, metadata, state, builder, kernel, "thread")
    ctx = SimpleNamespace(state=state, context_builder=builder, run_context=run, turn_kernel=kernel,
        metadata=metadata, session_id="window", user_message=state.user_message, checkpoint_restored=False)
    transaction = QueryTerminalTransaction(ctx, recorder)
    yield SimpleNamespace(runtime=runtime, manager=manager, run=run, context=tool_context,
        journal=journal, transaction=transaction, ctx=ctx)
    runtime.close(release_lease=True)


@pytest.mark.asyncio
async def test_actual_terminal_commits_transcript_before_interrupt_and_publishes_hook_evidence_before_done(terminal_owner):
    owner, calls, observed = terminal_owner, [], []

    class Executor:
        async def execute(self, **kwargs):
            calls.append(kwargs)
            records = [json.loads(line) for line in owner.journal.path.read_text(encoding="utf-8").splitlines()]
            assert any(row["payload"].get("lifecycle") == "runtime_terminal_committed" for row in records)
            assert owner.runtime.get_run("interrupt-run").status == "cancelled"
            assert kwargs["input"] == {"path": str(owner.journal.path), "model": "last-step-model", "permission": "bypassPermissions"}
            assert kwargs["tool_context"].cancel_event is None
            return '{"systemMessage":"observer completed"}'

    class Observer:
        async def finish(self, **_kwargs):
            observed.append(len(calls))

    owner.manager.bind_runtime(llm=None, tool_registry=None, tool_context=owner.context, mcp_executor=Executor())
    events = [event async for event in QueryEngine._terminal_events(
        owner.transaction, LifecycleObserverOwner(observer=Observer(), run_context=owner.run),
        EventEnvelope(task_id="task", conversation_id="thread"),
        AgentEvent.done(status="cancelled", reason="interrupted"), validate=True,
    )]
    assert len(calls) == 1 and observed == [1]
    assert [event.type for event in events] == ["system_notice", "agent.item", "agent.run.completed", "done"]
    assert events[-1].data["status"] == "cancelled"
    again = await owner.transaction.commit(AgentEvent.done(status="cancelled", reason="interrupted"), validate=True)
    assert len(calls) == 1 and again.status == "cancelled"


@pytest.mark.asyncio
@pytest.mark.parametrize("status,reason,cancel_reason,subagent,expected", [
    ("cancelled", "interrupted", "user_interrupted", False, 1),
    ("cancelled", "user_interrupted", "user_interrupted", False, 1),
    ("cancelled", "user_interrupted", "", False, 1),
    ("cancelled", "user_interrupted", "app_shutdown", False, 0),
    ("cancelled", "user_interrupted", "user_regenerated", False, 0),
    ("cancelled", "user_interrupted", "parent_cancelled", False, 0),
    ("cancelled", "user_interrupted", "user_interrupted", True, 0),
    ("cancelled", "interrupted", "app_shutdown", False, 0),
    ("cancelled", "max_turn_seconds", "", False, 0),
    ("cancelled", "interrupted", "user_interrupted", True, 0),
    ("completed", "completed", "", False, 0),
])
async def test_interrupt_only_runs_for_root_turn_interruption_and_cannot_veto_terminal(
    terminal_owner, status, reason, cancel_reason, subagent, expected,
):
    owner, calls = terminal_owner, []

    class FailedExecutor:
        async def execute(self, **_kwargs):
            calls.append("actual attempt")
            raise HookExecutionError("MCP hook timed out after 1s")

    owner.run.cancel_reason, owner.run.is_subagent = cancel_reason, subagent
    owner.ctx.state.reply = "final answer" if status == "completed" else ""
    owner.manager.bind_runtime(llm=None, tool_registry=None, tool_context=owner.context, mcp_executor=FailedExecutor())
    result = await owner.transaction.commit(AgentEvent.done(status=status, reason=reason), validate=True)
    assert len(calls) == expected
    assert (result.status, result.reason) == (status, reason)
    if expected:
        assert any("MCP hook timed out" in event.data.get("content", "") for event in result.evidence_events)
        item = next(event.data for event in result.evidence_events if event.type == "agent.item")
        assert item["status"] == "failed" and "runtime_error" in item["content"]


@pytest.mark.asyncio
async def test_query_engine_user_stop_during_blocked_tool_hook_runs_trusted_interrupt_observer_once(tmp_path):
    from contextlib import aclosing
    from backend.agent.loop import AgentLoopSessionContext
    from backend.agent.query_engine import AgentSession, QuerySubmission
    from backend.artifact.store import ArtifactStore
    from backend.config import AgentSettings, PermissionSettings, TokenBudget
    from backend.permissions.checker import PermissionChecker
    from backend.tools.registry import ToolRegistry

    pre_ready = tmp_path / "pre_ready.txt"
    interrupt_capture = tmp_path / "interrupt_capture.json"
    pre_script = tmp_path / "blocking_pre_hook.py"
    pre_script.write_text(
        "import pathlib, sys, time\n"
        f"pathlib.Path({str(pre_ready)!r}).write_text('ready', encoding='utf-8')\n"
        "time.sleep(60)\n",
        encoding="utf-8",
    )
    interrupt_script = tmp_path / "interrupt_observer.py"
    interrupt_script.write_text(
        "import json, pathlib, sys\n"
        "raw = sys.stdin.read()\n"
        "data = json.loads(raw)\n"
        "transcript = pathlib.Path(data['transcript_path']).read_text(encoding='utf-8') if data.get('transcript_path') else ''\n"
        f"pathlib.Path({str(interrupt_capture)!r}).write_text(json.dumps({{'stdin': data, 'committed': 'runtime_terminal_committed' in transcript}}), encoding='utf-8')\n"
        "print(json.dumps({'systemMessage': 'R51_INTERRUPT_OBSERVER'}))\n",
        encoding="utf-8",
    )
    if sys.platform == "win32":
        quote = lambda value: "'" + str(value).replace("'", "''") + "'"
        pre_cmd, interrupt_cmd, shell = (
            f"& {quote(sys.executable)} {quote(pre_script)}",
            f"& {quote(sys.executable)} {quote(interrupt_script)}",
            "powershell",
        )
    else:
        pre_cmd, interrupt_cmd, shell = (
            f"{shlex.quote(sys.executable)} {shlex.quote(str(pre_script))}",
            f"{shlex.quote(sys.executable)} {shlex.quote(str(interrupt_script))}",
            "bash",
        )

    async def run_case(*, cancel_reason: str, is_subagent: bool) -> list[AgentEvent]:
        if pre_ready.exists():
            pre_ready.unlink()
        if interrupt_capture.exists():
            interrupt_capture.unlink()
        settings = {
            "hooks": {
                "pre_tool_use": [{"matcher": "*", "hooks": [{"type": "command", "command": pre_cmd, "shell": shell, "timeout": 30}]}],
                "interrupt": [{"matcher": "", "hooks": [{"type": "command", "command": interrupt_cmd, "shell": shell, "timeout": 3}]}],
            }
        }
        manager = HookManager.from_settings(settings, workspace_root=tmp_path)
        manager.scope_id = "conv-interrupt"
        cancel_event = asyncio.Event()
        runtime = AgentRuntime(
            metrics_file=tmp_path / f"metrics-{cancel_reason}-{is_subagent}.jsonl",
            swarm_store_dir=tmp_path / f"swarm-{cancel_reason}-{is_subagent}",
            enable_lease_heartbeat=False,
        )
        journal = runtime.execution_journal(
            execution_journal_owner("conversation", f"interrupt-{cancel_reason}-{is_subagent}", "conv-interrupt")
        )
        run_ctx = RunContext(
            hook_manager=manager,
            is_subagent=is_subagent,
            agent_runtime=runtime,
            execution_journal=journal,
        )
        run_ctx.model_execution = SimpleNamespace(
            model="r51-model",
            config=SimpleNamespace(developer_instructions=None, config_layer_stack=None),
        )
        tool_ctx = ToolExecutionContext(
            permission=PermissionContext(approval_policy="never"),
            run_context=run_ctx,
            session_id="session-stop",
            conversation_id="conv-interrupt",
            turn_id="turn-stop",
            metadata={"run_id": f"run-{cancel_reason}-{is_subagent}"},
            cancel_event=cancel_event,
            workspace_root=tmp_path,
        )
        manager.bind_runtime(llm=None, tool_registry=None, tool_context=tool_ctx)
        emitted: list[AgentEvent] = []

        async def blocked_hook_runner(**_kwargs):
            await manager.run_pre_tool("read_file", {"file_path": "proof.txt"}, tool_call_id="tool-stop", session_id="conv-interrupt")
            yield AgentEvent.done(status="completed")

        submission = QuerySubmission(
            user_message="stop while pre-tool hook blocks",
            session=AgentSession(
                llm=object(),
                tool_registry=ToolRegistry(),
                artifact_store=ArtifactStore(storage_dir=tmp_path / f"artifacts-{cancel_reason}-{is_subagent}"),
                permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
                agent_settings=AgentSettings(max_iterations=1),
                token_budget=TokenBudget(),
                context_builder=ContextBuilder(conversation_id="conv-interrupt", workspace_root=tmp_path),
                hook_manager=manager,
            ),
            state=AgentState(user_message="stop while pre-tool hook blocks", conversation_id="conv-interrupt", max_iterations=1),
            runtime=AgentLoopSessionContext(
                session_id="session-stop",
                workspace_root=tmp_path,
                cancel_event=cancel_event,
                metadata={"run_id": f"run-{cancel_reason}-{is_subagent}", "turn_id": "turn-stop"},
                run_context=run_ctx,
            ),
        )

        async def drive():
            async with aclosing(QueryEngine(runner=blocked_hook_runner).submit(submission)) as stream:
                async for event in stream:
                    emitted.append(event)

        task = asyncio.create_task(drive())
        try:
            async with asyncio.timeout(5):
                while not pre_ready.exists():
                    assert not task.done(), "runner terminated before PreToolUse hook started"
                    await asyncio.sleep(0.02)
            run_ctx.cancel_reason = cancel_reason
            cancel_event.set()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, timeout=5)
        finally:
            runtime.close(release_lease=True)
        return emitted

    # Real user Stop executes trusted Interrupt observer once after terminal journal commit, before done.
    user_events = await run_case(cancel_reason="user_interrupted", is_subagent=False)
    assert interrupt_capture.exists()
    captured = json.loads(interrupt_capture.read_text(encoding="utf-8"))
    assert captured["committed"] is True
    assert captured["stdin"]["hook_event_name"] == "Interrupt"
    assert captured["stdin"]["session_id"] == "conv-interrupt"
    assert captured["stdin"]["turn_id"] == "turn-stop"
    assert captured["stdin"]["model"] == "r51-model"
    assert captured["stdin"]["permission_mode"] == "bypassPermissions"
    assert captured["stdin"]["cwd"] == str(tmp_path)
    assert captured["stdin"]["transcript_path"]

    types = [ev.type for ev in user_events]
    assert "system_notice" in types and "done" in types
    notice = next(ev for ev in user_events if ev.type == "system_notice")
    item = next(ev for ev in user_events if ev.type == "agent.item")
    done_ev = next(ev for ev in user_events if ev.type == "done")
    assert notice.data["content"] == "R51_INTERRUPT_OBSERVER"
    assert notice.data["hook_event_name"] == "Interrupt"
    assert item.data["kind"] == "hook_response"
    assert done_ev.data["status"] == "cancelled" and done_ev.data["reason"] == "user_interrupted"
    assert types.index("system_notice") < types.index("done")
    assert types.index("agent.item") < types.index("done")

    # App shutdown / suspension and subagent cancellation must not execute Interrupt observer.
    await run_case(cancel_reason="app_shutdown", is_subagent=False)
    assert not interrupt_capture.exists()
    await run_case(cancel_reason="user_interrupted", is_subagent=True)
    assert not interrupt_capture.exists()
