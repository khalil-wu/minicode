"""Production write_stdin helper probe using a synthetic command entirely in memory.

No shell or file operations. Canonical entry-point parsing and its 5s minimum wait
are excluded: call its actual _write_stdin helper with wait_ms=0, cursor=None.
"""
import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from backend.terminal.manager import BackgroundCommand, BackgroundCommandManager
from backend.tools.monitor_tool import WriteStdinTool


async def main():
    manager = BackgroundCommandManager(session_id="audit-memory-only")
    command = BackgroundCommand(command_id="audit-command", command="synthetic-no-process",
        cwd="/workspace", conversation_id="audit-owner", output="phase A\n",
        output_bytes=8, output_chars=8, unified_session_id=1001)
    manager._commands[command.command_id] = command
    manager._session_id_to_command_id[1001] = command.command_id
    context = SimpleNamespace(cancel_event=None, run_context=None)
    outputs = []
    for addition in ("", "", "phase B\n"):
        if addition:
            command.append_live_output(addition)
            command.output_bytes += len(addition.encode())
            command.output_chars += len(addition)
        result = await WriteStdinTool()._write_stdin(manager, command.command_id, "",
            conversation_id="audit-owner", close_stdin=False, context=context,
            approval_args={"session_id": 1001, "chars": "", "max_output_tokens": 10000},
            wait_ms=0, cursor=None)
        outputs.append(result.runtime_metadata["unified_exec_output"])
    print(json.dumps({"production_helper_outputs": outputs,
        "reference_expected_outputs": ["phase A\n", "", "phase B\n"],
        "processes_started": 0, "files_written": 0,
        "scope": "Production _write_stdin and BackgroundCommandManager; in-memory synthetic running command; skip canonical 5s wait"}, indent=2))


asyncio.run(main())
