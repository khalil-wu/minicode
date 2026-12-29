from __future__ import annotations

import asyncio
import json
import sys
import time
from contextlib import asynccontextmanager

import pytest

from backend.llm.base import ToolCallEvent
from backend.permissions.environment_command import EnvironmentCommandPolicy
from backend.permissions.grants import PermissionGrantResponse
from backend.sandbox.policy import AdditionalPermissionProfile, NetworkPermissions
from backend.sandbox.runner import SandboxRunner
from backend.terminal.executor_runner import ExecutorCommandRunner
from backend.tests.executor.test_executor_tool_admission import executor_host as executor_host  # noqa: PLC0414
from backend.tests.protocol.test_monitor_output_projection_chain import (
    actual_script,
    command_for,
    execute_batch,
    output_for,
    send_actual_requests,
    wait_marker,
)
from backend.tests.commands.test_native_unified_exec_session_lifecycle import native_chain


@asynccontextmanager
async def pool_chain(root, monkeypatch):
    async with native_chain(root, monkeypatch) as chain:
        manager = chain[0]
        completions = []

        async def completed(command):
            completions.append(command.to_dict())

        manager._on_completed = completed
        yield chain, completions
        (root / "completion-owner-events.json").write_text(json.dumps(completions, indent=2, default=str))


async def start_owned(root, chain, prefix, count, *, complete=False, first_tty=False):
    manager, context, _state, run, _stdin, runner, _builder, _wire = chain
    calls = []
    for index in range(count):
        label = f"{prefix}_{index:03d}"
        mode = "complete" if complete else "interactive" if first_tty and index == 0 else "gated"
        script, _payload, _markers = actual_script(root, label, "short", mode=mode)
        calls.append(ToolCallEvent(
            label, "exec_command",
            {"cmd": command_for(script), "login": False, "yield_time_ms": 10000 if complete else 250,
             **({"tty": True} if first_tty and index == 0 else {})},
        ))
    await execute_batch(root, runner, calls, prefix)
    observed = dict(run.observed)
    commands = [manager._commands[observed[call.id].runtime_metadata["command_id"]] for call in calls]
    for command in commands:
        if complete:
            assert command.status == "completed"
            assert manager.resolve_unified_exec_command_id(command.unified_session_id, conversation_id=context.command_scope_id) is None
        else:
            await wait_marker(manager, command.command_id, context.command_scope_id,
                              "READY_FOR_INPUT" if command.tty else "READY_FOR_OUTPUT")
            assert manager.resolve_unified_exec_command_id(command.unified_session_id, conversation_id=context.command_scope_id) == command.command_id
    return calls, commands


def save_pool(root, label, manager):
    (root / f"{label}.pool.json").write_text(json.dumps({
        "session_mapping": dict(manager._session_id_to_command_id),
        "records": [command.to_dict() for command in manager._commands.values()],
        "locks": {key: lock.locked() for key, lock in manager._stdin_locks.items()},
    }, indent=2, default=str))


async def finish_gated(root, chain, commands, label):
    manager, context, _state, _run, stdin, runner, _builder, _wire = chain
    calls = []
    for command in commands:
        if manager.resolve_unified_exec_command_id(command.unified_session_id, conversation_id=context.command_scope_id) is None:
            continue
        assert not command.tty
        script_label = command.original_tool_call_id
        (root / f"{script_label}.release").touch()
        calls.append(ToolCallEvent(f"{label}-{script_label}", "write_stdin", {"session_id": command.unified_session_id}))
    await execute_batch(root, runner, calls, label)
    outputs = dict(stdin.observed)
    for call in calls:
        assert "session_id" not in outputs[call.id].runtime_metadata["unified_exec_output"]
        assert outputs[call.id].runtime_metadata["unified_exec_output"]["exit_code"] == 0
    return calls


async def assert_wire(root, chain, calls):
    _manager, _context, state, _run, _stdin, _runner, builder, wire = chain
    chat, responses, requests, _errors = wire
    actual = await send_actual_requests(root, builder, state, chat, responses, requests)
    for call in calls:
        native = builder.published_results[call.id].content
        assert all(output_for(request, call.id) == native for request in actual)


@pytest.mark.asyncio
async def test_native_pool_ignores_retained_completion_records_and_preserves_owners(tmp_path, monkeypatch):
    async with pool_chain(tmp_path, monkeypatch) as (chain, completions):
        manager, context, _state, run, _stdin, _runner, _builder, _wire = chain
        live_calls, live = await start_owned(tmp_path, chain, "EARLY_LIVE", 56)
        retired_calls, retired = await start_owned(tmp_path, chain, "RETAINED", 8, complete=True)
        assert len(manager._commands) == 64 and len(manager._session_id_to_command_id) == 56
        save_pool(tmp_path, "before-next-native", manager)
        extra_calls, extra = await start_owned(tmp_path, chain, "NEXT_NATIVE", 1)
        assert all(manager._commands.get(command.command_id) is command and command.status == "running" for command in live)
        assert all(manager._commands.get(command.command_id) is command for command in retired)
        assert len(manager._commands) == 65 and len(manager._session_id_to_command_id) == 57
        assert not completions
        observed = dict(run.observed)
        for call in retired_calls:
            hook = observed[call.id].runtime_metadata["terminal_hook"]
            assert hook["ready"] and hook["tool_use_id"] == call.id
            assert hook["tool_input"]["command"] == call.arguments["cmd"]
        save_pool(tmp_path, "retained-owners-outside-native-pool", manager)
        final = await finish_gated(tmp_path, chain, live + extra, "final")
        assert not manager._session_id_to_command_id
        assert {item["item_id"] for item in completions} == {call.id for call in live_calls + extra_calls}
        assert len(manager.list_commands(include_completed=True, conversation_id=context.command_scope_id)) == 65
        await assert_wire(tmp_path, chain, retired_calls + final)


@pytest.mark.asyncio
async def test_actual_soft64_pool_protects_stdin_mru_and_prunes_oldest_live_owner(tmp_path, monkeypatch):
    async with pool_chain(tmp_path, monkeypatch) as (chain, completions):
        manager, context, _state, run, stdin, runner, _builder, _wire = chain
        calls, commands = await start_owned(tmp_path, chain, "SOFT64", 64, first_tty=True)
        assert len(manager._session_id_to_command_id) == 64
        assert all(command.status == "running" for command in commands)
        failed = ToolCallEvent("failed-spawn", "exec_command", {
            "cmd": "printf must-not-run", "workdir": str(tmp_path / "missing-working-directory"), "login": False, "yield_time_ms": 250,
        })
        await execute_batch(tmp_path, runner, [failed], "failed-spawn", expect_error=True)
        assert len(manager._session_id_to_command_id) == 64
        assert all(command.status == "running" for command in commands)
        touch = ToolCallEvent("touch-original-terminal", "write_stdin", {
            "session_id": commands[0].unified_session_id, "chars": "emit\n", "yield_time_ms": 250,
        })
        await execute_batch(tmp_path, runner, [touch], "touch-mru")
        assert "SOFT64_000_003:" in stdin.observed[-1][1].content
        assert commands[0]._native_last_used_at > max(command._native_last_used_at for command in commands[1:])
        save_pool(tmp_path, "soft64-before-pruning", manager)
        extra_calls, extra = await start_owned(tmp_path, chain, "SOFT64_EXTRA", 1)
        pruned = commands[1]
        assert manager.resolve_unified_exec_command_id(pruned.unified_session_id, conversation_id=context.command_scope_id) is None
        assert manager._commands.get(pruned.command_id) is pruned and pruned.status == "cancelled"
        assert manager.resolve_unified_exec_command_id(commands[0].unified_session_id, conversation_id=context.command_scope_id) == commands[0].command_id
        assert all(command.status == "running" for command in commands[2:])
        assert len(manager._session_id_to_command_id) == 64
        assert len(manager._commands) == 66
        cancelled_events = [item for item in completions if item["status"] == "cancelled"]
        assert len(cancelled_events) == 1 and cancelled_events[0]["item_id"] == calls[1].id
        save_pool(tmp_path, "soft64-after-pruning", manager)
        stale = ToolCallEvent("pruned-native-poll", "write_stdin", {"session_id": pruned.unified_session_id})
        await execute_batch(tmp_path, runner, [stale], "pruned-poll", expect_error=True)
        assert stdin.observed[-1][1].content == f"write_stdin failed: Unknown process id {pruned.unified_session_id}"
        finish_tty = ToolCallEvent("finish-protected-terminal", "write_stdin", {
            "session_id": commands[0].unified_session_id, "chars": "next\nfinish\n", "yield_time_ms": 10000,
        })
        await execute_batch(tmp_path, runner, [finish_tty], "finish-protected")
        final = await finish_gated(tmp_path, chain, commands[2:] + extra, "final")
        assert not manager._session_id_to_command_id
        assert dict(run.observed)[extra_calls[0].id].runtime_metadata["command_id"] == extra[0].command_id
        await assert_wire(tmp_path, chain, [failed, touch, stale, finish_tty] + final)


@pytest.mark.asyncio
async def test_native_pool_prefers_unprotected_exited_owner_without_dropping_ui_record(tmp_path, monkeypatch):
    async with pool_chain(tmp_path, monkeypatch) as (chain, completions):
        manager, context, _state, _run, stdin, runner, _builder, _wire = chain
        calls, commands = await start_owned(tmp_path, chain, "EXITED_PREFERRED", 64)
        exited = commands[1]
        (tmp_path / f"{calls[1].id}.release").touch()
        # Observe the actual process task; do not touch its last-used timestamp.
        await asyncio.wait_for(asyncio.shield(manager._tasks[exited.command_id]), 10)
        assert exited.status == "completed"
        assert exited.output_bytes > exited.consumed_output_bytes
        assert manager.resolve_unified_exec_command_id(exited.unified_session_id, conversation_id=context.command_scope_id) == exited.command_id
        save_pool(tmp_path, "exited-before-insertion", manager)
        _extra_calls, extra = await start_owned(tmp_path, chain, "AFTER_EXITED", 1)
        assert commands[0].status == "running"
        assert manager.resolve_unified_exec_command_id(exited.unified_session_id, conversation_id=context.command_scope_id) is None
        assert manager._commands.get(exited.command_id) is exited
        assert len(manager._session_id_to_command_id) == 64
        assert not [item for item in completions if item["status"] == "cancelled"]
        stale = ToolCallEvent("pruned-exited-poll", "write_stdin", {"session_id": exited.unified_session_id})
        await execute_batch(tmp_path, runner, [stale], "pruned-exited", expect_error=True)
        assert stdin.observed[-1][1].content == f"write_stdin failed: Unknown process id {exited.unified_session_id}"
        save_pool(tmp_path, "exited-owner-retained-outside-pool", manager)
        final = await finish_gated(tmp_path, chain, commands + extra, "final")
        await assert_wire(tmp_path, chain, [stale] + final)


@pytest.mark.asyncio
async def test_native_pool_recency_is_not_changed_by_ui_or_hook_owner_reads(tmp_path, monkeypatch):
    async with pool_chain(tmp_path, monkeypatch) as (chain, _completions):
        manager, context, _state, _run, _stdin, _runner, _builder, _wire = chain
        _calls, commands = await start_owned(tmp_path, chain, "UI_READ", 64)
        oldest = commands[0]
        assert manager.get_status(oldest.command_id, conversation_id=context.command_scope_id) is oldest
        snapshot = manager.get_output_snapshot(oldest.command_id, conversation_id=context.command_scope_id, max_chars=1000)
        assert snapshot is not None and "READY_FOR_OUTPUT" in snapshot[0]
        assert not manager.terminal_hook_payload(oldest.command_id, conversation_id=context.command_scope_id, output=snapshot[0])["ready"]
        assert oldest.last_accessed_at > max(command.last_accessed_at for command in commands[1:])
        save_pool(tmp_path, "ui-owner-read-before-capacity", manager)
        _extra_calls, extra = await start_owned(tmp_path, chain, "AFTER_UI_READ", 1)
        assert oldest.status == "cancelled"
        assert manager._commands.get(oldest.command_id) is oldest
        assert all(command.status == "running" for command in commands[1:] + extra)
        final = await finish_gated(tmp_path, chain, commands + extra, "final")
        await assert_wire(tmp_path, chain, final)


@pytest.mark.asyncio
async def test_actual_soft64_pool_keeps_live_owners_when_exited_publication_is_locked(tmp_path, monkeypatch):
    async with pool_chain(tmp_path, monkeypatch) as (chain, completions):
        manager, context, _state, _run, _stdin, _runner, _builder, _wire = chain
        calls, commands = await start_owned(tmp_path, chain, "LOCKED64", 64)
        publishing, release_publication = asyncio.Event(), asyncio.Event()
        original_callback = manager._on_completed

        async def publish(command):
            await original_callback(command)
            if command is commands[0]:
                publishing.set()
                await release_publication.wait()

        manager._on_completed = publish
        (tmp_path / f"{calls[0].id}.release").touch()
        try:
            await asyncio.wait_for(publishing.wait(), 10)
            assert commands[0].status == "completed"
            assert manager._stdin_locks[commands[0].command_id].locked()
            save_pool(tmp_path, "locked-exited-soft64", manager)
            _extra_calls, extra = await start_owned(tmp_path, chain, "LOCKED64_EXTRA", 1)
            assert len(manager._session_id_to_command_id) == 65
            assert all(command.status == "running" for command in commands[1:] + extra)
            assert manager.resolve_unified_exec_command_id(commands[0].unified_session_id, conversation_id=context.command_scope_id) == commands[0].command_id
            assert not [item for item in completions if item["status"] == "cancelled"]
            save_pool(tmp_path, "soft65-during-terminal-publication", manager)
        finally:
            release_publication.set()
        await asyncio.wait_for(asyncio.shield(manager._tasks[commands[0].command_id]), 10)
        final = await finish_gated(tmp_path, chain, commands + extra, "final")
        assert not manager._session_id_to_command_id
        await assert_wire(tmp_path, chain, final)


@pytest.mark.asyncio
async def test_native_queued_stdin_rechecks_retired_process_store_owner_before_write(tmp_path, monkeypatch):
    async with pool_chain(tmp_path, monkeypatch) as (chain, _completions):
        manager, context, _state, _run, stdin, runner, _builder, _wire = chain
        _calls, commands = await start_owned(tmp_path, chain, "QUEUED_OWNER", 1, first_tty=True)
        command = commands[0]
        last_used = command._native_last_used_at
        lock = manager._stdin_locks[command.command_id]
        await lock.acquire()
        queued = ToolCallEvent("queued-native-write", "write_stdin", {
            "session_id": command.unified_session_id, "chars": "emit\n", "yield_time_ms": 250,
        })
        task = asyncio.create_task(execute_batch(tmp_path, runner, [queued], "queued-write", expect_error=True))

        async def pending():
            while not lock._waiters:
                await asyncio.sleep(.01)

        try:
            await asyncio.wait_for(pending(), 10)
            # Source release_process removes the ProcessStore entry while
            # previously captured terminal ownership remains referenced.
            manager._session_id_to_command_id.pop(command.unified_session_id)
            save_pool(tmp_path, "queued-capture-after-store-release", manager)
        finally:
            lock.release()
        await asyncio.wait_for(task, 10)
        assert stdin.observed[-1][1].content == f"write_stdin failed: Unknown process id {command.unified_session_id}"
        assert command._native_last_used_at == last_used
        assert command.status == "running" and "QUEUED_OWNER_000_003:" not in command.output
        assert manager.get_status(command.command_id, conversation_id=context.command_scope_id) is command
        assert await manager.cancel(command.command_id, conversation_id=context.command_scope_id)
        save_pool(tmp_path, "retired-queued-write-rejected", manager)
        await assert_wire(tmp_path, chain, [queued])


@pytest.mark.asyncio
async def test_native_stdin_rechecks_process_store_after_approval_without_refreshing_rejected_owner(tmp_path, monkeypatch):
    async with pool_chain(tmp_path, monkeypatch) as (chain, _completions):
        manager, context, _state, _run, stdin, runner, _builder, _wire = chain
        _calls, commands = await start_owned(tmp_path, chain, "REVIEW_OWNER", 1, first_tty=True)
        command = commands[0]
        last_used = command._native_last_used_at
        reviewed = []

        async def approve(action, tool_context, args):
            assert manager._stdin_locks[command.command_id].locked()
            assert command._native_last_used_at == last_used
            assert action.id == command.original_tool_call_id
            reviewed.append(action.to_payload())
            # This is the source fixture's approval-time ProcessStore removal.
            manager._session_id_to_command_id.pop(command.unified_session_id)

        monkeypatch.setattr(stdin, "_approve_terminal_input", approve)
        call = ToolCallEvent("reviewed-native-write", "write_stdin", {
            "session_id": command.unified_session_id, "chars": "emit\n", "yield_time_ms": 250,
        })
        lock = manager._stdin_locks[command.command_id]
        await lock.acquire()
        task = asyncio.create_task(execute_batch(tmp_path, runner, [call], "reviewed-write", expect_error=True))

        async def pending():
            while not lock._waiters:
                await asyncio.sleep(.01)

        try:
            await asyncio.wait_for(pending(), 10)
            # Source's queued stdin fixture enables strict review after admission.
            context.permission_grants.record(PermissionGrantResponse(
                AdditionalPermissionProfile(network=NetworkPermissions(enabled=True)),
                strict_auto_review=True,
            ), "local", context.turn_id)
        finally:
            lock.release()
        await asyncio.wait_for(task, 10)
        assert len(reviewed) == 1, [result.content for _, result in stdin.observed]
        (tmp_path / "actual-retained-stdin-approval.json").write_text(json.dumps(reviewed, indent=2))
        assert stdin.observed[-1][1].content == f"write_stdin failed: Unknown process id {command.unified_session_id}"
        assert command._native_last_used_at == last_used
        assert command.status == "running" and "REVIEW_OWNER_000_003:" not in command.output
        assert await manager.cancel(command.command_id, conversation_id=context.command_scope_id)
        save_pool(tmp_path, "approval-time-owner-removal", manager)
        await assert_wire(tmp_path, chain, [call])


@pytest.mark.asyncio
async def test_native_uncollected_exit_survives_legacy_ttl_cleanup_until_collection(tmp_path, monkeypatch):
    async with pool_chain(tmp_path, monkeypatch) as (chain, _completions):
        manager, context, _state, _run, _stdin, runner, _builder, _wire = chain
        calls, commands = await start_owned(tmp_path, chain, "TTL_NATIVE", 1)
        native = commands[0]
        (tmp_path / f"{calls[0].id}.release").touch()
        await asyncio.wait_for(asyncio.shield(manager._tasks[native.command_id]), 10)
        assert native.status == "completed" and native.output_bytes > native.consumed_output_bytes
        legacy_script = tmp_path / "ttl-legacy.py"
        legacy_script.write_text("print('LEGACY_TTL_COMPLETED', flush=True)\n")
        legacy = await manager.run_background(command_for(legacy_script), argv=[sys.executable, "-u", str(legacy_script)],
            conversation_id=context.command_scope_id, sandbox_policy=native.sandbox_policy)
        await asyncio.wait_for(asyncio.shield(manager._tasks[legacy.command_id]), 10)
        assert legacy.status == "completed" and not legacy.native_unified_exec
        native.completed_at -= 1801
        legacy.completed_at -= 1801
        save_pool(tmp_path, "ttl-before-legacy-admission", manager)
        next_legacy = await manager.run_background(command_for(legacy_script), argv=[sys.executable, "-u", str(legacy_script)],
            conversation_id=context.command_scope_id, sandbox_policy=native.sandbox_policy)
        await asyncio.wait_for(asyncio.shield(manager._tasks[next_legacy.command_id]), 10)
        save_pool(tmp_path, "ttl-after-legacy-admission", manager)
        assert legacy.command_id not in manager._commands and not legacy.task_output.path.exists()
        assert manager._commands.get(native.command_id) is native
        assert manager.resolve_unified_exec_command_id(native.unified_session_id, conversation_id=context.command_scope_id) == native.command_id
        assert native.task_output.path.exists()
        final = ToolCallEvent("ttl-native-final", "write_stdin", {"session_id": native.unified_session_id})
        await execute_batch(tmp_path, runner, [final], "ttl-final")
        assert manager.resolve_unified_exec_command_id(native.unified_session_id, conversation_id=context.command_scope_id) is None
        await assert_wire(tmp_path, chain, [final])
        manager._cleanup_completed()
        assert native.command_id not in manager._commands and not native.task_output.path.exists()


@pytest.mark.asyncio
async def test_native_initial_recency_follows_output_ready_after_reordered_real_spawn(tmp_path, monkeypatch):
    async with pool_chain(tmp_path, monkeypatch) as (chain, _completions):
        manager, _context, _state, _run, _stdin, runner, _builder, _wire = chain
        first_waiting, second_ready = asyncio.Event(), asyncio.Event()
        phases, stored = {}, {}
        original_ready = SandboxRunner._await_sandbox_ready
        original_store = manager._store_unified_exec_process

        async def output_ready(sandbox, process):
            await original_ready(sandbox, process)
            command = next(item for item in manager._commands.values() if manager._processes.get(item.command_id) is process)
            label = command.original_tool_call_id
            if label == "READY_EARLY":
                first_waiting.set()
                await second_ready.wait()
            else:
                assert label == "READY_LATER"
                await first_waiting.wait()
            phases[label] = time.monotonic()
            if label == "READY_LATER":
                second_ready.set()

        async def store(command, process, **kwargs):
            entered = time.monotonic()
            await original_store(command, process, **kwargs)
            stored[command.original_tool_call_id] = {
                "source_phase_completed": command.original_tool_call_id in phases,
                "entered_at": entered, "last_used": command._native_last_used_at,
                "provided_started_at": kwargs.get("started_at"),
            }

        monkeypatch.setattr(SandboxRunner, "_await_sandbox_ready", output_ready)
        monkeypatch.setattr(manager, "_store_unified_exec_process", store)
        calls = []
        for label in ("READY_EARLY", "READY_LATER"):
            script, _payload, _markers = actual_script(tmp_path, label, "short", mode="gated")
            calls.append(ToolCallEvent(label, "exec_command", {"cmd": command_for(script), "login": False, "yield_time_ms": 250}))
        first = asyncio.create_task(execute_batch(tmp_path, runner, calls[:1], "ready-early"))
        try:
            await asyncio.wait_for(first_waiting.wait(), 10)
            await execute_batch(tmp_path, runner, calls[1:], "ready-later")
            await asyncio.wait_for(first, 10)
        finally:
            second_ready.set()
            if not first.done():
                await asyncio.wait_for(first, 10)
        commands = [next(item for item in manager._commands.values() if item.original_tool_call_id == call.id) for call in calls]
        (tmp_path / "actual-output-ready-recency.json").write_text(json.dumps({"phase_ready": phases, "stored": stored}, indent=2))
        assert all(item["source_phase_completed"] for item in stored.values())
        assert all(item["provided_started_at"] == item["last_used"] and item["provided_started_at"] <= item["entered_at"] for item in stored.values())
        assert commands[0]._native_last_used_at > commands[1]._native_last_used_at
        final = await finish_gated(tmp_path, chain, commands, "final")
        await assert_wire(tmp_path, chain, final)


@pytest.mark.asyncio
async def test_native_new_process_drains_and_starts_while_pruned_owner_cleanup_waits(tmp_path, monkeypatch):
    async with pool_chain(tmp_path, monkeypatch) as (chain, _completions):
        manager, _context, _state, _run, _stdin, runner, _builder, _wire = chain
        _calls, commands = await start_owned(tmp_path, chain, "DRAIN64", 64)
        entered, release_cleanup = asyncio.Event(), asyncio.Event()
        original_cancel = manager._cancel_unscoped

        async def delayed_cancel(command_id):
            assert command_id == commands[0].command_id
            entered.set()
            await release_cleanup.wait()
            return await original_cancel(command_id)

        monkeypatch.setattr(manager, "_cancel_unscoped", delayed_cancel)
        script = tmp_path / "DRAIN_EXTRA.py"
        written, release = tmp_path / "DRAIN_EXTRA.written", tmp_path / "DRAIN_EXTRA.release"
        script.write_text("import pathlib,sys,time\n" +
            "sys.stdout.write('DRAIN_NATIVE:' + 'x' * (512 * 1024) + ':DRAIN_END\\n');sys.stdout.flush()\n" +
            f"pathlib.Path({str(written)!r}).touch()\n" +
            f"while not pathlib.Path({str(release)!r}).exists(): time.sleep(.01)\n")
        call = ToolCallEvent("DRAIN_EXTRA", "exec_command", {"cmd": command_for(script), "login": False, "yield_time_ms": 250})
        task = asyncio.create_task(execute_batch(tmp_path, runner, [call], "drain-extra"))
        try:
            await asyncio.wait_for(entered.wait(), 10)
            extra = next(item for item in manager._commands.values() if item.original_tool_call_id == call.id)
            deadline = time.monotonic() + 2
            while (not written.exists() or extra.output_bytes < 512 * 1024) and time.monotonic() < deadline:
                await asyncio.sleep(.01)
            before_release = {"writer_completed": written.exists(), "startup_ready": extra.startup_ready.is_set(),
                "output_bytes": extra.output_bytes, "stored": extra._native_process_stored,
                "old_owner_running": commands[0].status == "running"}
            (tmp_path / "actual-new-watcher-before-old-cleanup.json").write_text(json.dumps(before_release, indent=2))
            save_pool(tmp_path, "new-output-during-old-owner-cleanup", manager)
        finally:
            release_cleanup.set()
            monkeypatch.setattr(manager, "_cancel_unscoped", original_cancel)
        await asyncio.wait_for(task, 10)
        assert before_release["old_owner_running"]
        assert before_release["writer_completed"] and before_release["startup_ready"]
        assert before_release["output_bytes"] >= 512 * 1024
        final = await finish_gated(tmp_path, chain, commands[1:] + [extra], "final")
        await assert_wire(tmp_path, chain, [call] + final)


@pytest.mark.asyncio
@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
async def test_actual_executor_output_ready_hook_follows_started_events_and_live_pump(executor_host, tmp_path):
    attachment = executor_host.environments.primary()
    policy = EnvironmentCommandPolicy(attachment.permission_scope, attachment, attachment.config.shell_environment_policy, {}, 15, True)
    runner = ExecutorCommandRunner(policy)
    entered, release = asyncio.Event(), asyncio.Event()
    phases, output = [], []

    async def process_ready(_process):
        phases.append("process-ready")

    async def process_started(_pid):
        phases.append("process-started")

    async def executor_started(_process_id):
        phases.append("executor-started")

    async def output_ready(_process):
        assert runner.pump is not None
        phases.append("output-ready")
        entered.set()
        await release.wait()

    async def consume(text, _stream):
        output.append(text)

    script = tmp_path / "actual-executor-output-ready.py"
    written = tmp_path / "actual-executor-output-ready.written"
    script.write_text("import pathlib,sys\n" +
        "sys.stdout.write('EXECUTOR_NATIVE:' + 'x' * (512 * 1024) + ':EXECUTOR_END\\n');sys.stdout.flush()\n" +
        f"pathlib.Path({str(written)!r}).touch()\n")
    task = asyncio.create_task(runner.run("actual output-ready phase", cwd=attachment.selection.cwd,
        argv=[sys.executable, "-u", str(script)], stream_callback=consume,
        process_ready_callback=process_ready, process_started_callback=process_started,
        executor_started_callback=executor_started, process_output_ready_callback=output_ready))
    try:
        await asyncio.wait_for(entered.wait(), 10)
        deadline = time.monotonic() + 2
        while (not written.exists() or sum(map(len, output)) < 512 * 1024) and time.monotonic() < deadline:
            await asyncio.sleep(.01)
        observed = {"phases": phases, "writer_completed": written.exists(), "delivered_chars": sum(map(len, output)),
            "callback_waiting": not release.is_set(), "pump_installed": runner.pump is not None}
        (tmp_path / "actual-executor-output-ready-phase.json").write_text(json.dumps(observed, indent=2))
        assert phases == ["process-ready", "process-started", "executor-started", "output-ready"]
        assert observed["writer_completed"] and observed["delivered_chars"] >= 512 * 1024
    finally:
        release.set()
        result = await asyncio.wait_for(task, 10)
    assert result.exit_code == 0 and not result.cleanup_pending
    assert "".join(output).startswith("EXECUTOR_NATIVE:") and "".join(output).endswith(":EXECUTOR_END\n")
    assert result.stdout.endswith(":EXECUTOR_END") and result.stdout_total_bytes == len("".join(output))
