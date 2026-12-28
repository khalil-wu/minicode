from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import time

import pytest

import backend.terminal.manager as terminal_manager_module

from backend.artifact.store import ArtifactStore
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tests.support.native_command_harness import configure_command_context, execute_command
from backend.sandbox import SandboxCapability, SandboxPolicy, SandboxRunner
from backend.terminal.manager import BackgroundCommand, BackgroundCommandManager
from backend.terminal.task_persistence import (
    cleanup_orphaned_tasks,
    cleanup_orphaned_tasks_for_conversation,
    get_process_start_time,
    get_tasks_dir,
    load_task,
    reconcile_persisted_task,
    save_task,
)
from backend.tools.command_tool import RunCommandTool
from backend.tools.monitor_tool import MonitorTool
from backend.tools.read_file import ReadFileTool


@pytest.mark.asyncio
async def test_background_command_emits_started_before_completed_with_owner() -> None:
    events: list[tuple[str, BackgroundCommand]] = []
    completed = asyncio.Event()

    async def on_started(command: BackgroundCommand) -> None:
        events.append(("started", command))

    async def on_completed(command: BackgroundCommand) -> None:
        events.append(("completed", command))
        completed.set()

    manager = BackgroundCommandManager(
        on_started=on_started,
        on_completed=on_completed,
        session_id="session-background-ready",
    )
    command = await manager.run_background(
        "echo minicode-background-ready",
        conversation_id="conv-owned",
        timeout_ms=10_000,
        sandbox_policy=SandboxPolicy.bypass(timeout=10),
    )

    await asyncio.wait_for(completed.wait(), timeout=10)

    assert [event for event, _ in events] == ["started", "completed"]
    assert command.conversation_id == "conv-owned"
    assert command.status == "completed"
    assert command.exit_code == 0
    lifecycle = command.to_dict()
    assert lifecycle["run_id"] == command.command_id
    assert lifecycle["task_id"] == command.command_id
    assert lifecycle["kind"] == "background_command"
    assert lifecycle["phase"] == "completed"
    assert lifecycle["seq"] >= 2
    assert lifecycle["completed_at_ms"] is not None
    assert lifecycle["result"]["exit_code"] == 0


@pytest.mark.asyncio
async def test_background_command_completion_invalidates_workspace_read_cache(tmp_path) -> None:
    target = tmp_path / "generated.txt"
    target.write_text("before\n", encoding="utf-8")
    context = ToolExecutionContext(
        permission=PermissionContext(mode="bypass"),
        workspace_root=tmp_path,
        conversation_id="conv-background-cache",
        metadata={"_read_file_hashes": {}},
    )
    reader = ReadFileTool(ArtifactStore(storage_dir=tmp_path / "artifacts"))
    cached = await reader.execute({"file_path": "generated.txt"}, context)
    assert "before" in cached.content

    manager = BackgroundCommandManager(session_id="session-background-cache")
    script = (
        "from pathlib import Path; "
        f"Path(r'{target}').write_text('after\\n', encoding='utf-8')"
    )
    command_text = subprocess.list2cmdline([sys.executable, "-c", script])
    completed = asyncio.Event()

    async def on_completed(_command: BackgroundCommand) -> None:
        completed.set()

    manager._on_completed = on_completed
    await manager.run_background(
        command_text,
        conversation_id="conv-background-cache",
        cwd=str(tmp_path),
        sandbox_policy=SandboxPolicy.bypass(timeout=10),
    )
    await asyncio.wait_for(completed.wait(), timeout=10)

    fresh = await reader.execute({"file_path": "generated.txt"}, context)
    assert "after" in fresh.content
    assert "before" not in fresh.content


@pytest.mark.asyncio
async def test_background_command_cancellation_emits_terminal_update() -> None:
    started = asyncio.Event()
    completed = asyncio.Event()
    terminal_statuses: list[str] = []

    async def on_started(_command: BackgroundCommand) -> None:
        started.set()

    async def on_completed(command: BackgroundCommand) -> None:
        terminal_statuses.append(command.status)
        completed.set()

    manager = BackgroundCommandManager(
        on_started=on_started,
        on_completed=on_completed,
        session_id="session-background-cancelled",
    )
    long_command = "ping 127.0.0.1 -n 20 > nul" if os.name == "nt" else "sleep 20"
    command = await manager.run_background(
        long_command,
        conversation_id="conv-cancelled",
        timeout_ms=30_000,
        sandbox_policy=SandboxPolicy.bypass(timeout=30),
    )
    await asyncio.wait_for(started.wait(), timeout=5)

    assert await manager.cancel(command.command_id, conversation_id="conv-cancelled") is True
    await asyncio.wait_for(completed.wait(), timeout=10)

    assert terminal_statuses == ["cancelled"]


@pytest.mark.asyncio
async def test_background_command_stdin_uses_owned_sandbox_process() -> None:
    started = asyncio.Event()
    completed = asyncio.Event()

    async def on_started(_command: BackgroundCommand) -> None:
        started.set()

    async def on_completed(_command: BackgroundCommand) -> None:
        completed.set()

    manager = BackgroundCommandManager(
        on_started=on_started,
        on_completed=on_completed,
        session_id="session-background-stdin",
    )
    script = "import sys; value = sys.stdin.readline(); print('received:' + value, flush=True)"
    command = await manager.run_background(
        subprocess.list2cmdline([sys.executable, "-u", "-c", script]),
        conversation_id="conv-background-stdin",
        timeout_ms=10_000,
        sandbox_policy=SandboxPolicy.bypass(timeout=10),
    )
    await asyncio.wait_for(started.wait(), timeout=5)

    written = await manager.write_stdin(
        command.command_id,
        "hello\n",
        conversation_id="conv-background-stdin",
        close_stdin=True,
    )
    await asyncio.wait_for(completed.wait(), timeout=10)

    assert written == 6
    assert command.status == "completed"
    assert command.exit_code == 0
    assert "received:hello" in command.output
    with pytest.raises(KeyError):
        await manager.write_stdin(
            command.command_id,
            "late",
            conversation_id="conv-other",
        )


@pytest.mark.asyncio
async def test_background_start_fails_before_task_when_owner_persistence_fails(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager = BackgroundCommandManager(session_id="session-owner-admission")
    executed = False

    async def should_not_execute(_command: BackgroundCommand) -> None:
        nonlocal executed
        executed = True

    def reject_owner(*_args, **_kwargs):
        raise OSError("durable owner unavailable")

    monkeypatch.setattr(manager, "_execute", should_not_execute)
    monkeypatch.setattr("backend.terminal.task_persistence.save_task", reject_owner)

    with pytest.raises(RuntimeError, match="owner could not be persisted"):
        await manager.run_background(
            "echo must-not-start",
            cwd=str(tmp_path),
            conversation_id="conv-owner-admission",
            sandbox_policy=SandboxPolicy.bypass(timeout=10),
        )

    await asyncio.sleep(0)
    assert executed is False
    assert manager._tasks == {}
    assert manager._commands == {}


@pytest.mark.asyncio
async def test_cancellation_timeout_retains_owner_across_destroy_and_shutdown(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager = BackgroundCommandManager(session_id="session-pending-cleanup")
    release = asyncio.Event()
    task_started = asyncio.Event()
    cancellation_observed = asyncio.Event()

    async def cancellation_resistant() -> None:
        task_started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancellation_observed.set()
            await release.wait()

    command = BackgroundCommand(
        command_id="bg_pending_cleanup",
        command="long-running command",
        cwd=str(tmp_path),
        status="running",
        conversation_id="conv-pending-cleanup",
    )
    task = asyncio.create_task(cancellation_resistant())
    manager._commands[command.command_id] = command
    manager._tasks[command.command_id] = task
    monkeypatch.setattr(
        terminal_manager_module,
        "CANCELLATION_DRAIN_TIMEOUT_SECONDS",
        0.01,
    )
    await asyncio.wait_for(task_started.wait(), timeout=1)

    try:
        assert await manager.cancel(
            command.command_id,
            conversation_id=command.conversation_id,
        ) is True
        await asyncio.wait_for(cancellation_observed.wait(), timeout=1)
        assert command.status == "running"
        assert command.cleanup_pending is True
        assert command.command_id in manager._tasks
        assert command.command_id in manager._commands

        # Unproven cleanup is signalled by raising, matching the sibling
        # teardown APIs (destroy_sessions_for_conversation,
        # _stop_preview_processes). A short return count was invisible to
        # conversation.delete, which discards the count, so it deleted the
        # conversation and worktree past a process that may still be alive.
        with pytest.raises(RuntimeError, match="could not be proven stopped"):
            await manager.destroy_for_conversation(command.conversation_id)
        assert command.command_id in manager._tasks
        assert command.command_id in manager._commands

        await manager.shutdown()
        assert command.command_id in manager._tasks
        assert command.command_id in manager._commands
    finally:
        release.set()
        await asyncio.wait_for(task, timeout=1)


@pytest.mark.asyncio
async def test_background_command_exposes_live_output_until_cancelled(tmp_path) -> None:
    started = asyncio.Event()

    async def on_started(_command: BackgroundCommand) -> None:
        started.set()

    manager = BackgroundCommandManager(
        on_started=on_started,
        session_id="session-background-output",
    )
    script = "import time; print('server-ready', flush=True); time.sleep(60)"
    command_text = subprocess.list2cmdline([sys.executable, "-u", "-c", script])
    command = await manager.run_background(
        command_text,
        conversation_id="conv-live-output",
        cwd=str(tmp_path),
        timeout_ms=0,
        sandbox_policy=SandboxPolicy.bypass(timeout=0),
    )

    try:
        await asyncio.wait_for(started.wait(), timeout=5)
        deadline = time.monotonic() + 5
        while "server-ready" not in command.output and time.monotonic() < deadline:
            await asyncio.sleep(0.05)

        snapshot = await MonitorTool().execute(
            {"command_id": command.command_id},
            context=ToolExecutionContext(
                permission=PermissionContext(mode="bypass"),
                background_manager=manager,
                conversation_id="conv-live-output",
            ),
        )

        assert command.status == "running"
        assert "server-ready" in command.output
        assert f"Background command {command.command_id} (running)" in snapshot.content
        assert "server-ready" in snapshot.content
    finally:
        await manager.cancel(command.command_id, conversation_id="conv-live-output")


@pytest.mark.asyncio
async def test_run_command_background_handoff_ignores_foreground_timeout(tmp_path) -> None:
    captured: dict[str, object] = {}

    class _Manager:
        async def run_background(self, **kwargs):
            captured.update(kwargs)
            return BackgroundCommand(
                command_id="bg_test",
                command=str(kwargs["command"]),
                cwd=str(kwargs["cwd"]),
            )

    manager = _Manager()
    tool = RunCommandTool(ArtifactStore(storage_dir=tmp_path / "artifacts"))
    context = ToolExecutionContext(
        permission=PermissionContext(mode="bypass"),
        workspace_root=tmp_path,
        background_manager=manager,
        conversation_id="conv-background-handoff",
    )

    configure_command_context(tool, context, sandbox_policy=SandboxPolicy.bypass())
    result = await execute_command(tool,
        {
            "command": "npm run dev",
            "cwd": str(tmp_path),
            "timeout": 1,
            "run_in_background": True,
        },
        context=context,
    )

    assert tool.resolve_timeout({"timeout": 1, "run_in_background": True}) is None
    assert captured["timeout_ms"] == 0
    assert captured["sandbox_policy"].timeout == 0
    assert captured["conversation_id"] == "conv-background-handoff"
    assert result.status == "success"
    assert result.display_summary == "Started in background: Run"
    assert "monitor(action='status', command_id='bg_test')" in result.content
    assert "monitor(action='cancel', command_id='bg_test')" in result.content
    assert "process-name matching" in result.content


@pytest.mark.asyncio
async def test_agent_background_command_fails_closed_when_sandbox_is_unavailable(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager = BackgroundCommandManager(session_id="session-sandbox-unavailable")
    monkeypatch.setattr(
        SandboxRunner,
        "capability",
        lambda self, **_kwargs: SandboxCapability(
            available=False,
            backend="unavailable",
            filesystem_isolated=False,
            network_isolated=False,
            reason="test sandbox unavailable",
        ),
    )

    with pytest.raises(RuntimeError, match="Sandbox unavailable"):
        await manager.run_background(
            "echo must-not-run",
            cwd=str(tmp_path),
            conversation_id="conv-sandbox-unavailable",
            sandbox_policy=SandboxPolicy.workspace_default(tmp_path),
        )

    assert manager.list_commands(
        include_completed=True,
        conversation_id="conv-sandbox-unavailable",
    ) == []


@pytest.mark.asyncio
async def test_background_command_requires_explicit_sandbox_policy() -> None:
    manager = BackgroundCommandManager(session_id="session-explicit-sandbox")

    with pytest.raises(RuntimeError, match="explicit sandbox policy"):
        await manager.run_background(
            "echo must-not-run",
            conversation_id="conv-explicit-sandbox",
        )

    assert manager.list_commands(
        include_completed=True,
        conversation_id="conv-explicit-sandbox",
    ) == []


@pytest.mark.asyncio
async def test_background_command_requires_conversation_owner() -> None:
    manager = BackgroundCommandManager()

    with pytest.raises(RuntimeError, match="conversation owner"):
        await manager.run_background(
            "echo must-not-run",
        sandbox_policy=SandboxPolicy.bypass(timeout=10),
        )


def test_background_command_queries_are_isolated_by_conversation_owner() -> None:
    manager = BackgroundCommandManager()
    first = BackgroundCommand(
        command_id="bg_first",
        command="npm run dev",
        conversation_id="conv-first",
    )
    second = BackgroundCommand(
        command_id="bg_second",
        command="pytest",
        conversation_id="conv-second",
    )
    manager._commands = {first.command_id: first, second.command_id: second}

    assert manager.get_status(first.command_id, conversation_id="conv-first") is first
    assert manager.get_status(first.command_id, conversation_id="conv-second") is None
    assert [item["command_id"] for item in manager.list_commands(
        include_completed=True,
        conversation_id="conv-second",
    )] == [second.command_id]


def test_background_recovery_fences_dead_owner_and_terminates_detached_child(tmp_path) -> None:
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        save_task(
            session_id="owner-crash",
            task_id="long-task",
            command="long task",
            description="long task",
            cwd=str(tmp_path),
            pid=child.pid,
            process_start_time=get_process_start_time(child.pid),
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
            started_at=time.time(),
            timeout_ms=60_000,
            base_dir=tmp_path,
        )

        orphaned = cleanup_orphaned_tasks("owner-crash", base_dir=tmp_path)

        assert [task.task_id for task in orphaned] == ["long-task"]
        child.wait(timeout=10)
        persisted = load_task("owner-crash", "long-task", base_dir=tmp_path)
        assert persisted is not None
        assert persisted.status == "interrupted"
        assert persisted.cleanup_pending is False
        assert persisted.cleanup_reason == "background_owner_exited"
        assert persisted.cleanup_requested_at is not None
        assert persisted.cleanup_completed_at is not None
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=10)


def test_background_recovery_marks_legacy_live_child_uncertain_instead_of_running(tmp_path) -> None:
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        task_dir = get_tasks_dir("legacy-owner", base_dir=tmp_path)
        (task_dir / "legacy-live.json").write_text(
            json.dumps({
                "task_id": "legacy-live",
                "command": "legacy task",
                "description": "legacy task",
                "cwd": str(tmp_path),
                "pid": child.pid,
                "started_at": time.time(),
                "timeout_ms": 60_000,
                "status": "running",
            }),
            encoding="utf-8",
        )

        orphaned = cleanup_orphaned_tasks("legacy-owner", base_dir=tmp_path)

        assert [task.task_id for task in orphaned] == ["legacy-live"]
        assert orphaned[0].status == "interrupted"
        assert orphaned[0].cleanup_pending is True
        assert orphaned[0].cleanup_reason == "legacy_process_identity_unavailable"
        assert child.poll() is None
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=10)


def test_background_recovery_does_not_kill_reused_pid_identity(tmp_path) -> None:
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        actual_start = get_process_start_time(child.pid)
        save_task(
            session_id="pid-reuse",
            task_id="stale-task",
            command="stale task",
            description="stale task",
            cwd=str(tmp_path),
            pid=child.pid,
            process_start_time=(actual_start or 0.0) - 10.0,
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
            started_at=time.time(),
            timeout_ms=60_000,
            base_dir=tmp_path,
        )

        orphaned = cleanup_orphaned_tasks("pid-reuse", base_dir=tmp_path)

        assert [task.task_id for task in orphaned] == ["stale-task"]
        assert child.poll() is None
        persisted = load_task("pid-reuse", "stale-task", base_dir=tmp_path)
        assert persisted is not None
        assert persisted.cleanup_pending is False
    finally:
        child.kill()
        child.wait(timeout=10)


def test_background_recovery_returns_the_committed_terminal_record(tmp_path) -> None:
    save_task(
        session_id="committed-recovery",
        task_id="dead-task",
        command="python worker.py",
        description="worker",
        cwd=str(tmp_path),
        pid=2_147_483_647,
        process_start_time=1.0,
        owner_pid=2_147_483_646,
        owner_start_time=1.0,
        started_at=10.0,
        timeout_ms=60_000,
        status="running",
        conversation_id="conversation-1",
        owner_task_id="turn-1",
        parent_run_id="run-1",
        base_dir=tmp_path,
    )

    recovered = cleanup_orphaned_tasks("committed-recovery", base_dir=tmp_path)

    assert len(recovered) == 1
    record = recovered[0]
    assert record.status == "interrupted"
    assert record.cleanup_pending is False
    assert record.cleanup_reason == "background_owner_exited"
    assert record.cleanup_completed_at is not None
    assert record.conversation_id == "conversation-1"


def test_background_task_directory_honors_runtime_state_root(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path))

    tasks_dir = get_tasks_dir("desktop-session")

    assert tasks_dir == tmp_path / "data" / "agent-runtime" / "background_tasks" / "desktop-session"


@pytest.mark.parametrize("unsafe_id", ["../escape", "..\\escape", "C:\\escape", ".."])
def test_background_task_storage_rejects_path_like_ids(tmp_path, unsafe_id: str) -> None:
    with pytest.raises(ValueError):
        get_tasks_dir(unsafe_id, base_dir=tmp_path)
    with pytest.raises(ValueError):
        load_task("safe-session", unsafe_id, base_dir=tmp_path)



def test_cleanup_orphaned_tasks_for_conversation_scans_across_sessions_safely(tmp_path) -> None:
    target_dead = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    other_conv_child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    live_owner_child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    reused_pid_child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        save_task(
            session_id="prior-session",
            task_id="bg-target-dead",
            command="sleep 60",
            description="target dead orphan",
            cwd=str(tmp_path),
            pid=target_dead.pid,
            process_start_time=get_process_start_time(target_dead.pid),
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
            started_at=time.time(),
            timeout_ms=60_000,
            conversation_id="conv-a",
            base_dir=tmp_path,
        )
        save_task(
            session_id="prior-session",
            task_id="bg-other-conv",
            command="sleep 60",
            description="other conversation",
            cwd=str(tmp_path),
            pid=other_conv_child.pid,
            process_start_time=get_process_start_time(other_conv_child.pid),
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
            started_at=time.time(),
            timeout_ms=60_000,
            conversation_id="conv-b",
            base_dir=tmp_path,
        )
        save_task(
            session_id="live-session",
            task_id="bg-live-owner",
            command="sleep 60",
            description="live owner",
            cwd=str(tmp_path),
            pid=live_owner_child.pid,
            process_start_time=get_process_start_time(live_owner_child.pid),
            started_at=time.time(),
            timeout_ms=60_000,
            conversation_id="conv-a",
            base_dir=tmp_path,
        )
        actual_reused_start = get_process_start_time(reused_pid_child.pid)
        save_task(
            session_id="stale-session",
            task_id="bg-pid-reuse",
            command="sleep 60",
            description="pid reused",
            cwd=str(tmp_path),
            pid=reused_pid_child.pid,
            process_start_time=(actual_reused_start or 0.0) - 10.0,
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
            started_at=time.time(),
            timeout_ms=60_000,
            conversation_id="conv-a",
            base_dir=tmp_path,
        )

        recovered = cleanup_orphaned_tasks_for_conversation("conv-a", base_dir=tmp_path)
        assert {item.task_id for item in recovered} == {"bg-target-dead", "bg-pid-reuse"}
        target_dead.wait(timeout=10)
        assert other_conv_child.poll() is None
        assert live_owner_child.poll() is None
        assert reused_pid_child.poll() is None

        persisted_target = load_task("prior-session", "bg-target-dead", base_dir=tmp_path)
        assert persisted_target is not None
        assert persisted_target.status == "interrupted"
        assert persisted_target.cleanup_pending is False
    finally:
        for proc in (target_dead, other_conv_child, live_owner_child, reused_pid_child):
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=10)


def test_reconcile_persisted_task_reports_cleanup_stopped_pending_foreign_live_and_idempotency(
    tmp_path,
    monkeypatch,
) -> None:
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    foreign_child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        save_task(
            session_id="dead-session",
            task_id="bg-stop-target",
            command="sleep 60",
            description="stop target",
            cwd=str(tmp_path),
            pid=child.pid,
            process_start_time=get_process_start_time(child.pid),
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
            started_at=time.time(),
            timeout_ms=60_000,
            conversation_id="conv-a",
            base_dir=tmp_path,
        )
        # First pass simulates a failed reaper leaving cleanup_pending=True so stop returns (task, False, False).
        monkeypatch.setattr("backend.terminal.task_persistence._terminate_owned_process", lambda _task: False)
        pending_task, stopped_first, foreign_first = reconcile_persisted_task(
            "dead-session",
            "bg-stop-target",
            base_dir=tmp_path,
        )
        assert pending_task is not None and pending_task.cleanup_pending is True
        assert stopped_first is False and foreign_first is False
        assert child.poll() is None

        # Retry after transient failure finishes terminating the child and clears cleanup_pending.
        monkeypatch.undo()
        done_task, stopped_retry, foreign_retry = reconcile_persisted_task(
            "dead-session",
            "bg-stop-target",
            base_dir=tmp_path,
        )
        assert done_task is not None and done_task.cleanup_pending is False
        assert stopped_retry is True and foreign_retry is False
        child.wait(timeout=10)

        # Third pass on completed terminal state is idempotent (stopped=False).
        idempotent_task, stopped_third, foreign_third = reconcile_persisted_task(
            "dead-session",
            "bg-stop-target",
            base_dir=tmp_path,
        )
        assert idempotent_task is not None and stopped_third is False and foreign_third is False

        # Foreign live owner is never terminated and reports foreign_live_owner=True.
        save_task(
            session_id="live-foreign-session",
            task_id="bg-live-foreign",
            command="sleep 60",
            description="live foreign",
            cwd=str(tmp_path),
            pid=foreign_child.pid,
            process_start_time=get_process_start_time(foreign_child.pid),
            started_at=time.time(),
            timeout_ms=60_000,
            conversation_id="conv-a",
            base_dir=tmp_path,
        )
        live_task, stopped_live, foreign_live = reconcile_persisted_task(
            "live-foreign-session",
            "bg-live-foreign",
            base_dir=tmp_path,
        )
        assert live_task is not None and stopped_live is False and foreign_live is True
        assert foreign_child.poll() is None
    finally:
        for proc in (child, foreign_child):
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=10)


@pytest.mark.skipif(os.name == "nt", reason="POSIX process group ownership recovery")
def test_background_recovery_reaps_exited_leader_same_pgid_descendants_and_fences_legacy_or_reused_pgid(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import signal
    from backend.terminal.task_persistence import (
        child_is_live,
        get_process_group_id,
        get_process_session_id,
        is_process_alive,
    )

    desc_script = tmp_path / "_descendant_worker.py"
    desc_script.write_text(
        "\n".join(
            [
                "import pathlib, signal, sys, time",
                "ready_path = pathlib.Path(sys.argv[1])",
                "if sys.argv[2] == '1':",
                "    signal.signal(signal.SIGTERM, signal.SIG_IGN)",
                "ready_path.write_text('ready\\n', encoding='utf-8')",
                "time.sleep(60)",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    spawner_script = tmp_path / "_spawner_worker.py"
    spawner_script.write_text(
        "\n".join(
            [
                "import os, pathlib, subprocess, sys, time",
                "desc_script, ready_path, child_ready_path, release_path, ignore_term = (",
                "    sys.argv[1],",
                "    pathlib.Path(sys.argv[2]),",
                "    pathlib.Path(sys.argv[3]),",
                "    pathlib.Path(sys.argv[4]),",
                "    sys.argv[5],",
                ")",
                "child = subprocess.Popen([sys.executable, desc_script, str(child_ready_path), ignore_term])",
                "deadline = time.monotonic() + 5.0",
                "while not child_ready_path.exists() and time.monotonic() < deadline:",
                "    time.sleep(0.01)",
                "ready_path.write_text(f'{os.getpid()},{child.pid}\\n', encoding='utf-8')",
                "while not release_path.exists() and time.monotonic() < deadline:",
                "    time.sleep(0.01)",
                "os._exit(0)",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    spawned_procs: list[subprocess.Popen] = []
    tracked_pids: list[int] = []

    def spawn_exited_leader_pair(name: str, *, ignore_term: bool) -> tuple[int, float, int, int | None, int | None, int]:
        ready_file = tmp_path / f"{name}.ready"
        child_ready_file = tmp_path / f"{name}.child_ready"
        release_file = tmp_path / f"{name}.release"
        proc = subprocess.Popen(
            [
                sys.executable,
                str(spawner_script),
                str(desc_script),
                str(ready_file),
                str(child_ready_file),
                str(release_file),
                "1" if ignore_term else "0",
            ],
            start_new_session=True,
        )
        spawned_procs.append(proc)
        deadline = time.monotonic() + 5.0
        while not ready_file.exists() or not ready_file.read_text(encoding="utf-8").endswith("\n"):
            if time.monotonic() >= deadline:
                raise TimeoutError(f"Spawner {name} did not become ready")
            time.sleep(0.01)
        leader_pid_str, child_pid_str = ready_file.read_text(encoding="utf-8").strip().split(",")
        leader_pid = int(leader_pid_str)
        child_pid = int(child_pid_str)
        tracked_pids.extend([leader_pid, child_pid])
        leader_start = get_process_start_time(leader_pid)
        assert leader_start is not None
        pgid = get_process_group_id(leader_pid)
        psid = get_process_session_id(leader_pid, expected_pgid=pgid)
        assert pgid == leader_pid and psid == leader_pid
        return leader_pid, leader_start, child_pid, pgid, psid, id(release_file)

    def wait_pid_gone(pid: int, timeout: float = 5.0) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if is_process_alive(pid) is False:
                return True
            time.sleep(0.02)
        return is_process_alive(pid) is False

    try:
        # 1. Leader exits normally via os._exit(0), leaving SIGTERM-ignoring child in same PGID; conv-b stays isolated.
        lead_a, start_a, child_a, pgid_a, sid_a, _ = spawn_exited_leader_pair("a", ignore_term=True)
        lead_b, start_b, child_b, pgid_b, sid_b, _ = spawn_exited_leader_pair("b", ignore_term=False)
        save_task(
            session_id="sess-pgid-a",
            task_id="bg-exited-leader-a",
            command="leader exit group test",
            description="group a",
            cwd=str(tmp_path),
            pid=lead_a,
            process_start_time=start_a,
            process_group_id=pgid_a,
            process_session_id=sid_a,
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
            started_at=time.time(),
            timeout_ms=60_000,
            conversation_id="conv-a",
            base_dir=tmp_path,
        )
        save_task(
            session_id="sess-pgid-b",
            task_id="bg-exited-leader-b",
            command="leader exit group b",
            description="group b",
            cwd=str(tmp_path),
            pid=lead_b,
            process_start_time=start_b,
            process_group_id=pgid_b,
            process_session_id=sid_b,
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
            started_at=time.time(),
            timeout_ms=60_000,
            conversation_id="conv-b",
            base_dir=tmp_path,
        )
        (tmp_path / "a.release").write_text("go", encoding="utf-8")
        (tmp_path / "b.release").write_text("go", encoding="utf-8")
        spawned_procs[0].wait(timeout=5)
        spawned_procs[1].wait(timeout=5)
        assert is_process_alive(lead_a) is False and is_process_alive(child_a) is True
        assert is_process_alive(lead_b) is False and is_process_alive(child_b) is True

        pre_state_a = load_task("sess-pgid-a", "bg-exited-leader-a", base_dir=tmp_path)
        assert pre_state_a is not None and child_is_live(pre_state_a) is True

        recovered_a = cleanup_orphaned_tasks_for_conversation("conv-a", base_dir=tmp_path)
        assert len(recovered_a) == 1
        assert recovered_a[0].task_id == "bg-exited-leader-a"
        assert recovered_a[0].status == "interrupted"
        assert recovered_a[0].cleanup_pending is False
        assert recovered_a[0].cleanup_completed_at is not None
        assert wait_pid_gone(child_a) is True
        assert is_process_alive(child_b) is True

        # Idempotent subsequent reconcile reports stopped=False.
        idempotent_task, stopped_again, foreign_again = reconcile_persisted_task(
            "sess-pgid-a",
            "bg-exited-leader-a",
            base_dir=tmp_path,
        )
        assert idempotent_task is not None and stopped_again is False and foreign_again is False

        # 2. Failed initial reap keeps cleanup_pending=True; retry reconcile kills descendant and completes.
        lead_r, start_r, child_r, pgid_r, sid_r, _ = spawn_exited_leader_pair("retry", ignore_term=False)
        save_task(
            session_id="sess-pgid-retry",
            task_id="bg-exited-retry",
            command="retry group",
            description="retry group",
            cwd=str(tmp_path),
            pid=lead_r,
            process_start_time=start_r,
            process_group_id=pgid_r,
            process_session_id=sid_r,
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
            started_at=time.time(),
            timeout_ms=60_000,
            conversation_id="conv-retry",
            base_dir=tmp_path,
        )
        (tmp_path / "retry.release").write_text("go", encoding="utf-8")
        spawned_procs[2].wait(timeout=5)
        monkeypatch.setattr("backend.terminal.task_persistence._terminate_owned_process", lambda _task: False)
        first_retry = cleanup_orphaned_tasks_for_conversation("conv-retry", base_dir=tmp_path)
        assert len(first_retry) == 1 and first_retry[0].cleanup_pending is True
        assert first_retry[0].cleanup_completed_at is None
        assert is_process_alive(child_r) is True

        monkeypatch.undo()
        done_retry, stopped_retry, foreign_retry = reconcile_persisted_task(
            "sess-pgid-retry",
            "bg-exited-retry",
            base_dir=tmp_path,
        )
        assert done_retry is not None and done_retry.cleanup_pending is False
        assert done_retry.cleanup_completed_at is not None
        assert stopped_retry is True and foreign_retry is False
        assert wait_pid_gone(child_r) is True
        again_retry, stopped_retry_2, _ = reconcile_persisted_task(
            "sess-pgid-retry",
            "bg-exited-retry",
            base_dir=tmp_path,
        )
        assert again_retry is not None and stopped_retry_2 is False

        # 3. Record missing persisted process_group_id must NOT blindly kill descendants and stays cleanup_pending=True.
        lead_leg, start_leg, child_leg, _, _, _ = spawn_exited_leader_pair("legacy", ignore_term=False)
        save_task(
            session_id="sess-legacy-pgid",
            task_id="bg-legacy-no-pgid",
            command="legacy without pgid",
            description="legacy",
            cwd=str(tmp_path),
            pid=lead_leg,
            process_start_time=start_leg,
            process_group_id=None,
            process_session_id=None,
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
            started_at=time.time(),
            timeout_ms=60_000,
            conversation_id="conv-legacy",
            base_dir=tmp_path,
        )
        (tmp_path / "legacy.release").write_text("go", encoding="utf-8")
        spawned_procs[3].wait(timeout=5)
        recovered_leg = cleanup_orphaned_tasks_for_conversation("conv-legacy", base_dir=tmp_path)
        assert len(recovered_leg) == 1
        assert recovered_leg[0].cleanup_pending is True
        assert recovered_leg[0].cleanup_reason == "legacy_process_group_identity_unavailable"
        assert recovered_leg[0].cleanup_completed_at is None
        assert is_process_alive(child_leg) is True

        # 4. Reused PID/PGID fence: unrelated new session-leader process group with mismatched start_time is untouched.
        reused_ready = tmp_path / "reused.ready"
        reused_child_ready = tmp_path / "reused.child_ready"
        reused_script = tmp_path / "_reused_worker.py"
        reused_script.write_text(
            "\n".join(
                [
                    "import os, pathlib, subprocess, sys, time",
                    "desc_script, ready_path, child_ready_path = (",
                    "    sys.argv[1],",
                    "    pathlib.Path(sys.argv[2]),",
                    "    pathlib.Path(sys.argv[3]),",
                    ")",
                    "c = subprocess.Popen([sys.executable, desc_script, str(child_ready_path), '0'])",
                    "d = time.monotonic() + 5.0",
                    "while not child_ready_path.exists() and time.monotonic() < d:",
                    "    time.sleep(0.01)",
                    "ready_path.write_text(f'{os.getpid()},{c.pid}\\n', encoding='utf-8')",
                    "time.sleep(60)",
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        reused_proc = subprocess.Popen(
            [sys.executable, str(reused_script), str(desc_script), str(reused_ready), str(reused_child_ready)],
            start_new_session=True,
        )
        spawned_procs.append(reused_proc)
        deadline = time.monotonic() + 5.0
        while not reused_ready.exists() or not reused_ready.read_text(encoding="utf-8").endswith("\n"):
            if time.monotonic() >= deadline:
                raise TimeoutError("Reused PGID process did not start")
            time.sleep(0.01)
        reused_lead_pid, reused_child_pid = map(int, reused_ready.read_text(encoding="utf-8").strip().split(","))
        tracked_pids.extend([reused_lead_pid, reused_child_pid])
        reused_actual_start = get_process_start_time(reused_lead_pid)
        assert reused_actual_start is not None
        save_task(
            session_id="sess-reused-pgid",
            task_id="bg-reused-pgid",
            command="stale reused pgid",
            description="reused pgid",
            cwd=str(tmp_path),
            pid=reused_lead_pid,
            process_start_time=reused_actual_start - 25.0,
            process_group_id=reused_lead_pid,
            process_session_id=reused_lead_pid,
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
            started_at=time.time(),
            timeout_ms=60_000,
            conversation_id="conv-reuse",
            base_dir=tmp_path,
        )
        recovered_reuse = cleanup_orphaned_tasks_for_conversation("conv-reuse", base_dir=tmp_path)
        assert len(recovered_reuse) == 1
        assert recovered_reuse[0].status == "interrupted"
        assert recovered_reuse[0].cleanup_pending is False
        assert is_process_alive(reused_lead_pid) is True
        assert is_process_alive(reused_child_pid) is True
    finally:
        for rel_name in ("a.release", "b.release", "retry.release", "legacy.release"):
            (tmp_path / rel_name).write_text("go", encoding="utf-8")
        for pid in tracked_pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
        for proc in spawned_procs:
            if proc.poll() is None:
                proc.kill()
            try:
                proc.wait(timeout=5)
            except Exception:
                pass


def test_cleanup_orphaned_tasks_for_conversation_scales_without_rescanning_settled_history(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json
    from dataclasses import asdict
    from backend.runtime_paths import agent_runtime_root
    import backend.terminal.task_persistence as task_persistence
    from backend.terminal.task_persistence import PersistedTaskState, is_process_alive

    tasks_root = agent_runtime_root(tmp_path) / "background_tasks"
    tasks_root.mkdir(parents=True)
    # Seed 1000 settled history files across 20 external session folders (50 each).
    for bucket in range(20):
        folder = tasks_root / f"r41-history-{bucket:05d}"
        folder.mkdir()
        for idx in range(50):
            global_idx = bucket * 50 + idx
            record = PersistedTaskState(
                task_id=f"fixture-{global_idx}",
                command="echo settled",
                description="settled",
                cwd=str(tmp_path),
                pid=None,
                started_at=10.0,
                timeout_ms=1000,
                status="interrupted",
                conversation_id=f"unrelated-history-{global_idx % 20}",
                owner_pid=None,
                owner_start_time=None,
                process_start_time=None,
                cleanup_pending=False,
                cleanup_reason="background_owner_exited",
                cleanup_requested_at=11.0,
                cleanup_completed_at=12.0,
            )
            (folder / f"fixture-{global_idx}.json").write_text(
                json.dumps(asdict(record)),
                encoding="utf-8",
            )

    orphan_a = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    orphan_b = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    foreign_live = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    late_orphan = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        save_task(
            session_id="sess-orphan-a",
            task_id="bg-orphan-a",
            command="sleep 60",
            description="target orphan",
            cwd=str(tmp_path),
            pid=orphan_a.pid,
            process_start_time=get_process_start_time(orphan_a.pid),
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
            started_at=time.time(),
            timeout_ms=60_000,
            conversation_id="conv-a",
            base_dir=tmp_path,
        )
        save_task(
            session_id="sess-orphan-b",
            task_id="bg-orphan-b",
            command="sleep 60",
            description="other conv orphan",
            cwd=str(tmp_path),
            pid=orphan_b.pid,
            process_start_time=get_process_start_time(orphan_b.pid),
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
            started_at=time.time(),
            timeout_ms=60_000,
            conversation_id="conv-b",
            base_dir=tmp_path,
        )
        save_task(
            session_id="sess-foreign-live",
            task_id="bg-foreign-live",
            command="sleep 60",
            description="foreign live owner",
            cwd=str(tmp_path),
            pid=foreign_live.pid,
            process_start_time=get_process_start_time(foreign_live.pid),
            started_at=time.time(),
            timeout_ms=60_000,
            conversation_id="conv-a",
            base_dir=tmp_path,
        )

        # First run builds index over existing unindexed directories and reaps conv-a's orphan.
        first_recovered = cleanup_orphaned_tasks_for_conversation("conv-a", base_dir=tmp_path)
        assert [item.task_id for item in first_recovered] == ["bg-orphan-a"]
        orphan_a.wait(timeout=10)
        assert orphan_b.poll() is None
        assert foreign_live.poll() is None

        # Subsequent switches across conversations must NOT rescan or load any of the settled history files.
        scanned_dirs: list[str] = []
        loaded_pairs: list[tuple[str, str]] = []
        real_scan = task_persistence._scan_session_active_tasks
        real_load = task_persistence.load_task

        def spy_scan(session_dir):
            scanned_dirs.append(session_dir.name)
            return real_scan(session_dir)

        def spy_load(session_id: str, task_id: str, base_dir=None):
            loaded_pairs.append((session_id, task_id))
            return real_load(session_id, task_id, base_dir=base_dir)

        monkeypatch.setattr(task_persistence, "_scan_session_active_tasks", spy_scan)
        monkeypatch.setattr(task_persistence, "load_task", spy_load)

        assert cleanup_orphaned_tasks_for_conversation("conv-other", base_dir=tmp_path) == []
        # conv-a still has only foreign_live (owned by current alive process -> reconcile skipped after 1 load check or zero scan)
        scanned_dirs.clear()
        loaded_pairs.clear()
        assert cleanup_orphaned_tasks_for_conversation("conv-other", base_dir=tmp_path) == []
        assert scanned_dirs == []
        assert loaded_pairs == []

        # Switching to conv-a never scans any of the 20 settled history directories.
        assert cleanup_orphaned_tasks_for_conversation("conv-a", base_dir=tmp_path) == []
        assert scanned_dirs == []
        assert loaded_pairs == [("sess-foreign-live", "bg-foreign-live")]

        # Directly dropping a new orphan file bypassing save_task changes only that directory's mtime_ns;
        # next recovery self-heals by scanning ONLY that 1 changed directory.
        scanned_dirs.clear()
        loaded_pairs.clear()
        target_bucket = tasks_root / "r41-history-00000"
        prev_mtime = target_bucket.stat().st_mtime_ns
        late_record = PersistedTaskState(
            task_id="bg-late-orphan",
            command="sleep 60",
            description="late orphan",
            cwd=str(tmp_path),
            pid=late_orphan.pid,
            process_start_time=get_process_start_time(late_orphan.pid),
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
            started_at=time.time(),
            timeout_ms=60_000,
            status="running",
            conversation_id="conv-a",
        )
        (target_bucket / "bg-late-orphan.json").write_text(
            json.dumps(asdict(late_record)),
            encoding="utf-8",
        )
        if target_bucket.stat().st_mtime_ns == prev_mtime:
            now_ns = time.time_ns()
            os.utime(target_bucket, ns=(now_ns, max(now_ns, prev_mtime + 1_000_000)))

        late_recovered = cleanup_orphaned_tasks_for_conversation("conv-a", base_dir=tmp_path)
        assert [item.task_id for item in late_recovered] == ["bg-late-orphan"]
        assert scanned_dirs == ["r41-history-00000"]
        assert is_process_alive(late_orphan.pid) is False
        assert orphan_b.poll() is None
    finally:
        for proc in (orphan_a, orphan_b, foreign_live, late_orphan):
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=10)
