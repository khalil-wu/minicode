from __future__ import annotations

import asyncio
import shlex
import sys
from types import SimpleNamespace

import pytest

from backend.artifact.store import ArtifactStore
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.sandbox.policy import SandboxPolicy
from backend.terminal.manager import BackgroundCommand, BackgroundCommandManager
from backend.tests.support.native_command_harness import configure_command_context, execute_command
from backend.tools.command_tool import ExecCommandTool
from backend.tools.monitor_tool import MonitorTool, WriteStdinTool


def _py_cmd(code: str) -> str:
    if sys.platform == "win32":
        return "& '" + sys.executable.replace("'", "''") + "' -u -c '" + code.replace("'", "''") + "'"
    return shlex.quote(sys.executable) + " -u -c " + shlex.quote(code)


@pytest.mark.asyncio
async def test_core_006_write_stdin_in_memory_consumes_incrementally_and_keeps_transcript():
    manager = BackgroundCommandManager(session_id="core006-memory")
    command = BackgroundCommand(
        command_id="cmd-mem",
        command="synthetic",
        cwd="/workspace",
        conversation_id="owner",
        output="phase A\n",
        output_bytes=8,
        output_chars=8,
        unified_session_id=1001,
    )
    manager._commands[command.command_id] = command
    manager._session_id_to_command_id[1001] = command.command_id
    context = SimpleNamespace(cancel_event=None, run_context=None)

    outputs: list[str] = []
    for addition in ("", "", "phase B\n"):
        if addition:
            command.append_live_output(addition)
            command.output_bytes += len(addition.encode("utf-8"))
            command.output_chars += len(addition)
        res = await WriteStdinTool()._write_stdin(
            manager,
            command.command_id,
            "",
            conversation_id="owner",
            close_stdin=False,
            context=context,
            approval_args={"session_id": 1001, "chars": "", "max_output_tokens": 10000},
            wait_ms=0,
            cursor=None,
        )
        outputs.append(res.runtime_metadata["unified_exec_output"]["output"])

    assert outputs == ["phase A\n", "", "phase B\n"]
    # Full transcript remains intact for UI/diagnostics.
    full_snapshot = manager.get_output_snapshot(command.command_id, conversation_id="owner", max_chars=1000)
    assert full_snapshot is not None
    assert full_snapshot[0] == "phase A\nphase B\n"


@pytest.mark.asyncio
async def test_core_006_real_process_exec_and_write_stdin_consume_once_and_preserve_utf8(tmp_path):
    manager = BackgroundCommandManager(session_id="core006-real")
    context = ToolExecutionContext(
        permission=PermissionContext(mode="bypass"),
        workspace_root=tmp_path,
        conversation_id="conv-core006",
        session_id="core006-real",
        background_manager=manager,
    )
    exec_tool = ExecCommandTool(ArtifactStore(storage_dir=str(tmp_path / "artifacts")), manager)
    configure_command_context(exec_tool, context, sandbox_policy=SandboxPolicy.bypass())
    write_tool = WriteStdinTool()
    try:
        code = (
            "import sys, time\n"
            "print('PHASE_A_中文', flush=True)\n"
            "line = sys.stdin.readline()\n"
            "print('PHASE_B_🌍:' + line.strip(), flush=True)\n"
            "print('EXIT_TAIL', flush=True)\n"
        )
        first = await execute_command(exec_tool, {"cmd": _py_cmd(code), "tty": True, "yield_time_ms": 600}, context)
        assert not first.is_error
        command_id = first.runtime_metadata["command_id"]
        session_id = first.runtime_metadata["session_id"]
        assert session_id is not None
        assert "PHASE_A_中文" in first.runtime_metadata["unified_exec_output"]["output"]

        # Immediate empty poll with no new output must return empty output (not repeat PHASE_A).
        empty_poll = await write_tool._write_stdin(
            manager,
            command_id,
            "",
            conversation_id=context.conversation_id,
            close_stdin=False,
            context=context,
            approval_args={"session_id": session_id, "chars": "", "max_output_tokens": 10000},
            wait_ms=0,
            cursor=None,
        )
        assert empty_poll.runtime_metadata["unified_exec_output"]["output"] == ""

        # Write stdin to trigger PHASE_B + exit tail.
        second = await write_tool._write_stdin(
            manager,
            command_id,
            "ping\n",
            conversation_id=context.conversation_id,
            close_stdin=False,
            context=context,
            approval_args={"session_id": session_id, "chars": "ping\n", "max_output_tokens": 10000},
            wait_ms=3000,
            cursor=None,
        )
        second_out = second.runtime_metadata["unified_exec_output"]["output"]
        assert "PHASE_A_中文" not in second_out
        assert "PHASE_B_🌍:ping" in second_out
        assert "EXIT_TAIL" in second_out

        # The native terminal receipt reclaims its public process id on exit.
        after_exit = await write_tool._write_stdin(
            manager,
            command_id,
            "",
            conversation_id=context.conversation_id,
            close_stdin=False,
            context=context,
            approval_args={"session_id": session_id, "chars": "", "max_output_tokens": 10000},
            wait_ms=0,
            cursor=None,
        )
        assert after_exit.is_error
        assert after_exit.native_tool_output == f"write_stdin failed: Unknown process id {session_id}"

        # Independent full transcript via monitor(cursor=0) still has everything.
        transcript = await MonitorTool().execute({"command_id": command_id, "cursor": 0, "max_chars": 10000}, context)
        assert "PHASE_A_中文" in transcript.content
        assert "PHASE_B_🌍:ping" in transcript.content
        assert "EXIT_TAIL" in transcript.content
    finally:
        await manager.shutdown()


@pytest.mark.asyncio
async def test_core_006_concurrent_polls_and_split_utf8_bytes_consume_each_byte_once(tmp_path):
    manager = BackgroundCommandManager(session_id="core006-utf8")
    out_file = tmp_path / "stream.output"
    # Write complete ASCII + first 2 bytes of 3-byte UTF-8 '中' (0xE4 0xB8 0xAD) while running.
    out_file.write_bytes(b"hello-" + b"\xe4\xb8")
    command = BackgroundCommand(
        command_id="cmd-utf8",
        command="synthetic",
        cwd=str(tmp_path),
        conversation_id="owner",
        status="running",
        output_path=str(out_file),
        output_bytes=8,
        output_chars=7,
        unified_session_id=1002,
    )
    manager._commands[command.command_id] = command
    manager._session_id_to_command_id[1002] = command.command_id
    context = SimpleNamespace(cancel_event=None, run_context=None)
    tool = WriteStdinTool()

    # Concurrent polls on the same terminal: only ONE gets "hello-", the other gets "".
    r1, r2 = await asyncio.gather(
        tool._write_stdin(
            manager, command.command_id, "", conversation_id="owner", close_stdin=False,
            context=context, approval_args={"session_id": 1002, "chars": ""}, wait_ms=0, cursor=None,
        ),
        tool._write_stdin(
            manager, command.command_id, "", conversation_id="owner", close_stdin=False,
            context=context, approval_args={"session_id": 1002, "chars": ""}, wait_ms=0, cursor=None,
        ),
    )
    got = sorted([r1.runtime_metadata["unified_exec_output"]["output"], r2.runtime_metadata["unified_exec_output"]["output"]])
    assert got == ["", "hello-"]

    # Completing the final UTF-8 byte produces clean '中' without replacement characters.
    with out_file.open("ab") as fh:
        fh.write(b"\xad\n")
    command.output_bytes = out_file.stat().st_size
    r3 = await tool._write_stdin(
        manager, command.command_id, "", conversation_id="owner", close_stdin=False,
        context=context, approval_args={"session_id": 1002, "chars": ""}, wait_ms=0, cursor=None,
    )
    assert r3.runtime_metadata["unified_exec_output"]["output"] == "中\n"

    # This collector retains the delta and records its later projection budget.
    big_delta = "X" * 1000
    with out_file.open("ab") as fh:
        fh.write(big_delta.encode("utf-8"))
    command.output_bytes = out_file.stat().st_size
    r4 = await tool._write_stdin(
        manager, command.command_id, "", conversation_id="owner", close_stdin=False,
        context=context, approval_args={"session_id": 1002, "chars": "", "max_output_tokens": 10}, wait_ms=0, cursor=None,
    )
    u4 = r4.runtime_metadata["unified_exec_output"]
    assert u4["output"] == big_delta
    assert u4["original_token_count"] == 250
    assert r4.runtime_metadata["unified_exec_max_output_tokens"] == 10
