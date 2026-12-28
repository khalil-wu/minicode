from __future__ import annotations

import json
from contextlib import asynccontextmanager
from copy import deepcopy

import pytest

from backend.agent import tool_result_persistence as persistence
from backend.artifact.store import ArtifactStore
from backend.config import TokenBudget
from backend.llm.base import ToolCallEvent
from backend.terminal.manager import BackgroundCommandManager
from backend.tests.protocol.test_monitor_output_projection_chain import (
    ObservedContextBuilder,
    actual_script,
    command_for,
    execute_batch,
    model_receiver,
    output_for,
    send_actual_requests,
    setup_execution,
    wait_marker,
)
from backend.tools.command_support import command_wait_ms
from backend.tools.command_tool import RunCommandTool
from backend.tools.monitor_tool import MonitorTool


class ObservedWaitManager(BackgroundCommandManager):
    async def wait(self, command_id, **kwargs):
        self.waits.append(deepcopy(kwargs))
        return await super().wait(command_id, **kwargs)


@asynccontextmanager
async def native_chain(root, monkeypatch):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(root / "state"))
    monkeypatch.setattr(persistence, "TOOL_RESULT_DATA_DIR", root / "tool-results")
    manager = ObservedWaitManager(session_id="native-output-session")
    manager.waits = []
    store = ArtifactStore(storage_dir=root / "artifacts")
    try:
        async with model_receiver(root / "wire") as wire:
            _chat, responses, _requests, errors = wire
            builder = ObservedContextBuilder(
                llm=responses,
                workspace_root=root,
                token_budget=TokenBudget(total=200000, response_reserve=1000),
            )
            context, state, run, stdin, runner = setup_execution(
                root, manager, store, builder
            )
            yield manager, context, state, run, stdin, runner, builder, wire
            assert not errors
    finally:
        await manager.shutdown()
        await store.aclose()


def save_owner(root, label, manager, command):
    (root / f"{label}.owner.json").write_text(
        json.dumps(
            {
                "command": command.to_dict(),
                "session_id": command.unified_session_id,
                "session_mapping": dict(manager._session_id_to_command_id),
                "consumed_output_bytes": command.consumed_output_bytes,
                "original_tool_call_id": command.original_tool_call_id,
                "original_tool_args": command.original_tool_args,
                "output_closed": command.task_output._closed,
            },
            ensure_ascii=False,
            default=str,
            indent=2,
        )
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("requested,effective", [(0, 250), (60001, 30000), (2**64 - 1, 30000)])
async def test_native_exec_clamps_yield_without_repairing_frozen_input(
    tmp_path, monkeypatch, requested, effective
):
    async with native_chain(tmp_path, monkeypatch) as chain:
        manager, context, state, run, _stdin, runner, builder, wire = chain
        script = tmp_path / "delayed-output.py"
        script.write_text("import time\ntime.sleep(.1)\nprint('SOURCE_YIELD_DONE',flush=True)\n")
        call = ToolCallEvent(
            "source-yield",
            "exec_command",
            {"cmd": command_for(script), "login": False, "yield_time_ms": requested},
        )
        original = deepcopy(call.arguments)
        await execute_batch(tmp_path, runner, [call], "exec")
        producer = run.observed[-1][1]
        assert manager.waits[0]["wait_ms"] == effective
        assert "SOURCE_YIELD_DONE" in producer.content
        assert "session_id" not in producer.runtime_metadata["unified_exec_output"]
        command = manager.get_status(
            producer.runtime_metadata["command_id"], conversation_id=context.command_scope_id
        )
        assert command.original_tool_args == original and call.arguments == original
        assert manager.resolve_command_id(
            command.unified_session_id, conversation_id=context.command_scope_id
        ) is None
        save_owner(tmp_path, "completed", manager, command)
        chat, responses, requests, _errors = wire
        actual = await send_actual_requests(tmp_path, builder, state, chat, responses, requests)
        assert all(output_for(request, call.id) == producer.content for request in actual)


@pytest.mark.asyncio
@pytest.mark.parametrize("value", [-1, 1.0, True, "250", None, 2**64])
async def test_native_exec_rejects_non_u64_yield_before_launch(tmp_path, monkeypatch, value):
    async with native_chain(tmp_path, monkeypatch) as chain:
        manager, _context, _state, _run, _stdin, runner, _builder, _wire = chain
        marker = tmp_path / "must-not-launch"
        script = tmp_path / "invalid-yield.py"
        script.write_text(f"from pathlib import Path\nPath({str(marker)!r}).touch()\n")
        call = ToolCallEvent(
            "invalid-yield", "exec_command", {"cmd": command_for(script), "yield_time_ms": value}
        )
        await execute_batch(tmp_path, runner, [call], "invalid", expect_error=True)
        assert not marker.exists() and not manager._commands and not manager.waits


@pytest.mark.asyncio
async def test_native_session_survives_exit_until_collection_then_becomes_unknown(tmp_path, monkeypatch):
    async with native_chain(tmp_path, monkeypatch) as chain:
        manager, context, state, run, stdin, runner, builder, wire = chain
        script, payload, _markers = actual_script(tmp_path, "FINAL_COLLECTION", "short", mode="gated")
        start = ToolCallEvent(
            "original-exec", "exec_command",
            {"cmd": command_for(script), "login": False, "yield_time_ms": 250},
        )
        await execute_batch(tmp_path, runner, [start], "start")
        first = run.observed[-1][1]
        command_id = first.runtime_metadata["command_id"]
        session_id = first.runtime_metadata["unified_exec_output"]["session_id"]
        command = manager.get_status(command_id, conversation_id=context.command_scope_id)
        await wait_marker(manager, command_id, context.command_scope_id, "READY_FOR_OUTPUT")
        (tmp_path / "FINAL_COLLECTION.release").touch()
        await manager.wait(command_id, conversation_id=context.command_scope_id, wait_ms=10000)
        assert command.status == "completed"
        assert command.output_bytes > command.consumed_output_bytes
        assert manager.resolve_command_id(session_id, conversation_id=context.command_scope_id) == command_id
        save_owner(tmp_path, "exited-before-collection", manager, command)
        final = ToolCallEvent("final-poll", "write_stdin", {"session_id": session_id, "yield_time_ms": 0})
        await execute_batch(tmp_path, runner, [final], "final")
        collected = stdin.observed[-1][1]
        assert collected.runtime_metadata["code_mode_result"]["output"] == payload
        assert collected.runtime_metadata["unified_exec_output"]["exit_code"] == 0
        assert "session_id" not in collected.runtime_metadata["unified_exec_output"]
        assert manager.resolve_command_id(session_id, conversation_id=context.command_scope_id) is None
        assert manager.get_status(command_id, conversation_id=context.command_scope_id) is command
        hook = collected.runtime_metadata["terminal_hook"]
        assert hook["ready"] and hook["tool_use_id"] == start.id
        assert hook["tool_input"]["command"] == start.arguments["cmd"]
        assert hook["output"] == payload and hook["tool_cwd"] == str(tmp_path)
        save_owner(tmp_path, "collected-and-released", manager, command)
        stale = ToolCallEvent("stale-poll", "write_stdin", {"session_id": session_id})
        await execute_batch(tmp_path, runner, [stale], "stale", expect_error=True)
        error = stdin.observed[-1][1]
        assert error.content == f"write_stdin failed: Unknown process id {session_id}"
        chat, responses, requests, _errors = wire
        actual = await send_actual_requests(tmp_path, builder, state, chat, responses, requests)
        assert all(output_for(request, final.id) == collected.content for request in actual)
        assert all(output_for(request, stale.id) == error.content for request in actual)


@pytest.mark.asyncio
async def test_native_parallel_owner_release_rejects_stale_reused_session(tmp_path, monkeypatch):
    async with native_chain(tmp_path, monkeypatch) as chain:
        manager, context, state, run, stdin, runner, builder, wire = chain
        calls = []
        for label in ("FIRST_OWNER", "SECOND_OWNER"):
            script, _payload, _markers = actual_script(tmp_path, label, "short", mode="gated")
            calls.append(ToolCallEvent(
                label, "exec_command",
                {"cmd": command_for(script), "login": False, "yield_time_ms": 250},
            ))
        await execute_batch(tmp_path, runner, calls, "parallel-start")
        observed = dict(run.observed)
        first = manager.get_status(observed[calls[0].id].runtime_metadata["command_id"], conversation_id=context.command_scope_id)
        second = manager.get_status(observed[calls[1].id].runtime_metadata["command_id"], conversation_id=context.command_scope_id)
        first_sid, second_sid = first.unified_session_id, second.unified_session_id
        assert first_sid != second_sid
        await wait_marker(manager, first.command_id, context.command_scope_id, "READY_FOR_OUTPUT")
        await wait_marker(manager, second.command_id, context.command_scope_id, "READY_FOR_OUTPUT")
        foreign_root = tmp_path / "foreign"
        foreign_root.mkdir()
        foreign_builder = ObservedContextBuilder(llm=wire[1], workspace_root=foreign_root)
        _, _, _, foreign_stdin, foreign_runner = setup_execution(
            foreign_root, manager, runner.tool_ctx.artifact_store, foreign_builder,
            conversation_id="foreign-owner",
        )
        foreign = ToolCallEvent("foreign-poll", "write_stdin", {"session_id": first_sid})
        await execute_batch(foreign_root, foreign_runner, [foreign], "foreign", expect_error=True)
        assert foreign_stdin.observed[-1][1].content == f"write_stdin failed: Unknown process id {first_sid}"
        assert manager.refresh_unified_exec_session(first, conversation_id="foreign-owner") == "unknown"
        assert manager.resolve_unified_exec_command_id(first_sid, conversation_id=context.command_scope_id) == first.command_id
        opaque = ToolCallEvent("opaque-poll", "write_stdin", {"session_id": first.command_id})
        await execute_batch(tmp_path, runner, [opaque], "opaque", expect_error=True)
        assert manager.resolve_command_id(first.command_id, conversation_id=context.command_scope_id) == first.command_id
        (tmp_path / "FIRST_OWNER.release").touch()
        await manager.wait(first.command_id, conversation_id=context.command_scope_id, wait_ms=10000)
        assert manager.refresh_unified_exec_session(first, conversation_id=context.command_scope_id) == "alive"
        final = ToolCallEvent("first-final", "write_stdin", {"session_id": first_sid})
        await execute_batch(tmp_path, runner, [final], "first-final")
        collected = stdin.observed[-1][1]
        assert "FIRST_OWNER_003:" in collected.content and "SECOND_OWNER_" not in collected.content
        assert manager.resolve_unified_exec_command_id(first_sid, conversation_id=context.command_scope_id) is None
        assert manager.resolve_unified_exec_command_id(second_sid, conversation_id=context.command_scope_id) == second.command_id
        assert second.status == "running" and second.output_bytes == second.consumed_output_bytes
        # Source's stale-terminal fixture replaces the process under a numeric ID.
        # Use two actual process owners to prove the old capture cannot release it.
        manager._session_id_to_command_id.pop(second_sid)
        manager._session_id_to_command_id[first_sid] = second.command_id
        second.unified_session_id = first_sid
        assert manager.refresh_unified_exec_session(first, conversation_id=context.command_scope_id) == "unknown"
        assert manager.resolve_unified_exec_command_id(first_sid, conversation_id=context.command_scope_id) == second.command_id
        save_owner(tmp_path, "stale-capture-and-replacement", manager, second)
        (tmp_path / "SECOND_OWNER.release").touch()
        replacement_final = ToolCallEvent("replacement-final", "write_stdin", {"session_id": first_sid})
        await execute_batch(tmp_path, runner, [replacement_final], "replacement-final")
        replacement_output = stdin.observed[-1][1]
        assert "SECOND_OWNER_003:" in replacement_output.content and "FIRST_OWNER_" not in replacement_output.content
        assert replacement_output.runtime_metadata["terminal_hook"]["tool_use_id"] == calls[1].id
        assert manager.resolve_unified_exec_command_id(first_sid, conversation_id=context.command_scope_id) is None
        chat, responses, requests, _errors = wire
        actual = await send_actual_requests(tmp_path, builder, state, chat, responses, requests)
        assert all(output_for(request, final.id) == collected.content for request in actual)
        assert all(output_for(request, replacement_final.id) == replacement_output.content for request in actual)


@pytest.mark.asyncio
async def test_legacy_wait_and_completed_monitor_remain_compatible(tmp_path, monkeypatch):
    assert command_wait_ms(0) == 0 and command_wait_ms(60000) == 60000
    assert command_wait_ms(1.0) == 1
    async with native_chain(tmp_path, monkeypatch) as chain:
        manager, context, _state, _run, _stdin, runner, builder, _wire = chain
        legacy_store = ArtifactStore(storage_dir=tmp_path / "legacy-artifacts")
        legacy = RunCommandTool(legacy_store, manager)
        context.tool_registry.register(legacy)
        monitor = MonitorTool()
        context.tool_registry.register(monitor)
        script, payload, _markers = actual_script(tmp_path, "LEGACY_COMPLETED", "short")
        start = ToolCallEvent(
            "legacy-start", "run_command",
            {"command": command_for(script), "login": False, "yield_time_ms": 60000},
        )
        await execute_batch(tmp_path, runner, [start], "legacy-start")
        assert payload in builder.published_results[start.id].content
        command = next(iter(manager._commands.values()))
        assert manager.waits[0]["wait_ms"] == 60000
        assert manager.resolve_command_id(command.unified_session_id, conversation_id=context.command_scope_id) == command.command_id
        status = ToolCallEvent("legacy-status", "monitor", {"command_id": command.command_id})
        await execute_batch(tmp_path, runner, [status], "legacy-status")
        assert payload in builder.published_results[status.id].content
        await legacy_store.aclose()
