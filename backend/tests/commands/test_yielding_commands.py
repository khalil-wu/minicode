from __future__ import annotations

import asyncio
import shlex
import sys

import pytest

from backend.artifact.store import ArtifactStore
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.sandbox import SandboxPolicy
from backend.tests.support.native_command_harness import configure_command_context, execute_command
from backend.terminal.manager import BackgroundCommandManager
from backend.terminal.task_output import read_task_output_chunk
from backend.tools.command_tool import RunCommandTool
from backend.tools.monitor_tool import MonitorTool


def python_command(code):
    if sys.platform == "win32":
        return "& '" + sys.executable.replace("'", "''") + "' -u -c '" + code.replace("'", "''") + "'"
    return shlex.quote(sys.executable) + " -u -c " + shlex.quote(code)


def setup_tools(tmp_path, manager, cancel_event=None, stream_callback=None):
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=tmp_path,
        conversation_id="conv_commands", session_id="command-tests", background_manager=manager,
        cancel_event=cancel_event, stream_callback=stream_callback)
    tool = RunCommandTool(ArtifactStore(storage_dir=str(tmp_path / "artifacts")), manager)
    configure_command_context(tool, context, sandbox_policy=SandboxPolicy.bypass())
    return tool, context


def test_yield_returns_same_process_then_monitor_waits_and_writes_stdin(tmp_path):
    async def scenario():
        started = []
        async def on_started(command): started.append(command.command_id)
        manager = BackgroundCommandManager(session_id="command-tests", on_started=on_started)
        tool, context = setup_tools(tmp_path, manager)
        try:
            result = await execute_command(tool, {"command": python_command("import sys; print('READY', flush=True); value=sys.stdin.readline(); print('ECHO:'+value.strip(), flush=True)"), "yield_time_ms": 0}, context)
            assert not result.is_error
            command_id = result.runtime_metadata["command_id"]
            command = manager.get_status(command_id, conversation_id=context.conversation_id)
            assert command.timeout_ms == 0
            assert command.status == "running"
            monitor = MonitorTool()
            ready = await monitor.execute({"command_id":command_id,"cursor":0,"yield_time_ms":10000}, context)
            assert "READY" in ready.content
            cursor = ready.runtime_metadata["next_cursor"]
            pid = command.pid
            echoed = await monitor.execute({"action":"write_stdin","command_id":command_id,"chars":"hello\n","cursor":cursor,"yield_time_ms":10000}, context)
            assert not echoed.is_error
            assert "ECHO:hello" in echoed.content
            raw, _, _, _ = manager.get_output_chunk(command_id, conversation_id=context.conversation_id, cursor=cursor, max_chars=1000)
            assert raw.splitlines() == ["ECHO:hello"]
            await manager.wait(command_id, conversation_id=context.conversation_id, wait_ms=10000)
            assert command.pid == pid
            assert command.status == "completed"
            assert started == [command_id]
        finally:
            await manager.shutdown()
    asyncio.run(scenario())


def test_short_managed_command_finishes_without_background_notifications(tmp_path):
    async def scenario():
        notifications = []
        async def notify(command): notifications.append(command.command_id)
        manager = BackgroundCommandManager(session_id="command-tests", on_started=notify, on_completed=notify)
        tool, context = setup_tools(tmp_path, manager)
        try:
            result = await execute_command(tool, {"command":python_command("print('short result')"),"yield_time_ms":10000},context)
            assert not result.is_error
            assert "short result" in result.content
            assert result.runtime_metadata["exit_code"] == 0
            assert manager.get_status(result.runtime_metadata["command_id"], conversation_id=context.conversation_id).stream_callback is None
            assert notifications == []
        finally:
            await manager.shutdown()
    asyncio.run(scenario())


def test_turn_cancel_during_initial_wait_preserves_the_owned_command_until_explicit_cancel(tmp_path):
    async def scenario():
        manager = BackgroundCommandManager(session_id="command-tests")
        ready, cancel = asyncio.Event(), asyncio.Event()
        def stream(text):
            if "READY" in text: ready.set()
        tool, context = setup_tools(tmp_path, manager, cancel, stream)
        task = asyncio.create_task(execute_command(tool, {"command":python_command("import time; print('READY', flush=True); time.sleep(30)"),"yield_time_ms":60000},context))
        try:
            await asyncio.wait_for(ready.wait(), timeout=10)
            cancel.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, timeout=10)
            commands = manager.list_commands(include_completed=True, conversation_id=context.conversation_id)
            assert len(commands) == 1
            assert commands[0]["status"] == "running"
            assert not commands[0]["cleanup_pending"]
            command_id = commands[0]["command_id"]
            assert await manager.cancel(command_id, conversation_id=context.conversation_id)
            stopped = manager.get_status(command_id, conversation_id=context.conversation_id)
            assert stopped.status == "cancelled" and not stopped.cleanup_pending
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            await manager.shutdown()
    asyncio.run(scenario())


def test_output_cursors_preserve_utf8_and_never_repeat_consumed_text(tmp_path):
    path = tmp_path / "utf8.output"
    original = "你好🌍\nnext line"
    path.write_bytes(original.encode("utf-8"))
    cursor = 0
    chunks = []
    while True:
        text, next_cursor, more = read_task_output_chunk(path, cursor, 1)
        assert next_cursor > cursor
        chunks.append(text)
        cursor = next_cursor
        if not more: break
    assert "".join(chunks) == original
    assert cursor == len(original.encode("utf-8"))
    assert read_task_output_chunk(path,cursor,100) == ("",cursor,False)
    with pytest.raises(ValueError): read_task_output_chunk(path,cursor+1,100)


def test_command_owner_is_checked_before_waiting(tmp_path):
    async def scenario():
        manager = BackgroundCommandManager(session_id="command-tests")
        tool, context = setup_tools(tmp_path, manager)
        try:
            result = await execute_command(tool, {"command":python_command("import time; time.sleep(30)"),"yield_time_ms":0},context)
            other = ToolExecutionContext(permission=PermissionContext(mode="bypass"), background_manager=manager, conversation_id="conv_other")
            inspected = await MonitorTool().execute({"command_id":result.runtime_metadata["command_id"],"yield_time_ms":1000,"cursor":0},other)
            assert inspected.is_error
        finally:
            await manager.shutdown()
    asyncio.run(scenario())


def test_explicit_process_timeout_is_independent_of_yield_wait(tmp_path):
    async def scenario():
        manager = BackgroundCommandManager(session_id="command-tests")
        tool, context = setup_tools(tmp_path, manager)
        assert tool.resolve_timeout({"timeout": 1, "yield_time_ms": 10000}) is None
        try:
            result = await execute_command(tool, {"command":python_command("import time; time.sleep(30)"),"yield_time_ms":0,"timeout":1},context)
            command_id = result.runtime_metadata["command_id"]
            command = await manager.wait(command_id,conversation_id=context.conversation_id,wait_ms=10000)
            assert command.status == "failed"
            assert command.timeout_ms == 1000
            assert command.lifecycle.error["kind"] == "timeout"
            assert not command.cleanup_pending
        finally:
            await manager.shutdown()
    asyncio.run(scenario())


def test_cancelled_monitor_wait_does_not_cancel_the_background_process(tmp_path):
    async def scenario():
        manager = BackgroundCommandManager(session_id="command-tests")
        tool, context = setup_tools(tmp_path, manager)
        try:
            launched = await execute_command(tool, {"command":python_command("import time; time.sleep(30)"),"yield_time_ms":0},context)
            command_id = launched.runtime_metadata["command_id"]
            waiting = asyncio.create_task(MonitorTool().execute({"command_id":command_id,"yield_time_ms":60000},context))
            await asyncio.sleep(0)
            waiting.cancel()
            with pytest.raises(asyncio.CancelledError): await waiting
            assert manager.get_status(command_id,conversation_id=context.conversation_id).status == "running"
        finally:
            await manager.shutdown()
    asyncio.run(scenario())


def test_session_scoped_command_failure_keeps_full_output_for_replay(tmp_path):
    async def scenario():
        manager = BackgroundCommandManager(session_id="headless-tests")
        tool, context = setup_tools(tmp_path, manager)
        context.conversation_id = ""
        try:
            launched = await execute_command(tool, {"command": python_command(
                "import sys; print('FAILURE_AT_START'); print('x' * 1500); print('FAILURE_AT_END'); sys.exit(7)"
            ), "yield_time_ms": 0}, context)
            command_id = launched.runtime_metadata["command_id"]
            await manager.wait(command_id, conversation_id=context.session_id, wait_ms=10000)
            monitor = MonitorTool()
            first = await monitor.execute({"command_id": command_id, "cursor": 0, "max_chars": 128}, context)
            assert not first.is_error and first.status == "success"
            assert first.runtime_metadata["process_status"] == "failed"
            assert first.runtime_metadata["exit_code"] == 7
            assert "FAILURE_AT_START" in first.content
            assert first.runtime_metadata["more_output"]
            replay = await monitor.execute({"command_id": command_id, "cursor": 0, "max_chars": 5000}, context)
            assert "FAILURE_AT_START" in replay.content and "FAILURE_AT_END" in replay.content
            assert not replay.runtime_metadata["more_output"]
            assert len(manager.list_commands(include_completed=True, conversation_id=context.session_id)) == 1
        finally:
            await manager.shutdown()
    asyncio.run(scenario())


@pytest.mark.parametrize("max_chars", [1, 2, 127, 128])
def test_head_tail_preview_preserves_utf8_and_replay_cursor(tmp_path, max_chars):
    from backend.terminal.task_output import read_task_output_preview
    path = tmp_path / "output.log"
    text = "BEGIN\n" + "中文🙂中间\n" * 1000 + "FAILURE_AT_END\n"
    path.write_bytes(text.encode("utf-8"))
    preview, cursor, more, end = read_task_output_preview(path, max_chars)
    assert more and end == len(text.encode("utf-8"))
    head_chars = max_chars // 2
    assert preview.startswith(text[:head_chars])
    assert preview.endswith(text[-(max_chars - head_chars):])
    assert cursor == len(text[:head_chars].encode("utf-8"))
    remaining, final_cursor, more = read_task_output_chunk(path, cursor, len(text))
    assert text[:head_chars] + remaining == text
    assert final_cursor == end and not more
    short = tmp_path / "short.log"
    short.write_text("好", encoding="utf-8")
    assert read_task_output_preview(short, max_chars) == ("好", 3, False, 3)


@pytest.mark.parametrize("managed", [True, False])
def test_command_output_budget_keeps_failure_summary_and_original_output(tmp_path, managed):
    async def scenario():
        manager = BackgroundCommandManager(session_id="output-budget") if managed else None
        tool, context = setup_tools(tmp_path, manager)
        code = "import sys; print('BEGIN_DIAGNOSTIC'); print('x' * 8000); print('FINAL_FAILURE'); sys.exit(7)"
        try:
            result = await execute_command(tool, {"command": python_command(code), "max_chars": 128}, context)
            view = result.content if managed else result.artifact_preview
            assert not result.is_error and result.status == "success"
            assert result.runtime_metadata["process_status"] == "failed"
            assert "BEGIN_DIAGNOSTIC" in view and "FINAL_FAILURE" in view
            assert "bytes omitted" in view
            if managed:
                assert result.runtime_metadata["exit_code"] == 7
                command_id = result.runtime_metadata["command_id"]
                full, cursor, more, _ = manager.get_output_chunk(command_id, conversation_id=context.conversation_id, cursor=0, max_chars=10000)
                assert "x" * 8000 in full and not more
                assert cursor == result.runtime_metadata["end_cursor"]
                assert result.runtime_metadata["next_cursor"] < cursor
            else:
                assert result.artifact_id
        finally:
            if manager is not None:
                await manager.shutdown()
    asyncio.run(scenario())


def test_preview_end_cursor_follows_new_output_without_replaying_old_output(tmp_path):
    async def scenario():
        manager = BackgroundCommandManager(session_id="preview-live")
        tool, context = setup_tools(tmp_path, manager)
        try:
            launched = await execute_command(tool, {"command": python_command(
                "print('BEGIN'); print('x' * 8000); print('OLD_END', flush=True); input(); print('NEW_OUTPUT', flush=True)"
            ), "yield_time_ms": 0, "max_chars": 100}, context)
            command_id = launched.runtime_metadata["command_id"]
            await manager.wait(command_id, conversation_id=context.conversation_id, cursor=0, wait_ms=10000)
            monitor = MonitorTool()
            preview = await monitor.execute({"command_id": command_id, "output_mode": "head_tail", "max_chars": 100}, context)
            assert "BEGIN" in preview.content and "OLD_END" in preview.content
            delta = await monitor.execute({"action": "write_stdin", "command_id": command_id,
                "chars": "continue\n", "cursor": preview.runtime_metadata["end_cursor"], "yield_time_ms": 10000}, context)
            assert "\nNEW_OUTPUT" in delta.content and "\nOLD_END" not in delta.content
        finally:
            await manager.shutdown()
    asyncio.run(scenario())


@pytest.mark.asyncio
@pytest.mark.parametrize("tool_mode", ["direct", "code_mode"])
async def test_canonical_shell_history_resumes_one_owned_process_with_native_source_output(tmp_path, monkeypatch, tool_mode):
    import json
    import re

    if sys.platform == "win32":
        from backend.sandbox.windows_native import _candidate_executables

        if not any(p.is_file() for p in _candidate_executables()):
            pytest.skip("Bundled Windows PTY runtime (codex.exe) has not been built")

    from backend.config import AgentSettings, AppConfig, LLMSettings, PermissionSettings
    from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent
    from backend.permissions.checker import PermissionChecker
    from backend.sdk import SDKSession

    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    # Match the actual codex-rs unified_exec.rs suite parser, rather than the
    # production renderer, so headers/optional fields are independently checked.
    native_output = re.compile(
        r"(?s)^(?:Chunk ID: (?P<chunk>[^\n]+)\n)?"
        r"Wall time: (?P<wall>-?\d+(?:\.\d+)?) seconds\n"
        r"(?:Process exited with code (?P<exit>-?\d+)\n)?"
        r"(?:Process running with session ID (?P<session>-?\d+)\n)?"
        r"(?:Original token count: (?P<tokens>\d+)\n)?Output:\n?(?P<output>.*)$"
    )
    code = (
        "import sys\nprint('READY_中文', flush=True)\n"
        "first = sys.stdin.readline()\nprint('FIRST:' + first.strip(), flush=True)\n"
        "second = sys.stdin.readline()\nprint('FINAL:' + second.strip(), flush=True)\n"
        "sys.exit(7)\n"
    )
    observed = []
    diagnostics = []
    handles = []

    class ShellModel(LLMAdapter):
        calls = 0

        def configured_tool_mode(self):
            return tool_mode

        async def simple_chat(self, messages, **kwargs):
            raise AssertionError("This process regression does not use an auxiliary model")

        async def stream_chat(self, messages, tools=None, metadata=None):
            self.calls += 1
            names = {item["function"]["name"] for item in tools or []}
            assert {"exec_command", "write_stdin"} <= names
            assert {"monitor", "run_command"}.isdisjoint(names)
            assert ("exec" in names) == (tool_mode == "code_mode")
            if self.calls == 1:
                call = ToolCallEvent("launch-native", "exec_command", {
                    "cmd": python_command(code), "workdir": str(tmp_path), "tty": True, "yield_time_ms": 500,
                })
            elif self.calls in {2, 3}:
                latest = next(message for message in reversed(messages) if message.role == "tool")
                diagnostics.append((latest.content, latest.native_tool_output))
                assert latest.native_tool_output == latest.content
                parsed = native_output.fullmatch(latest.content)
                assert parsed is not None, latest.content
                result = parsed.groupdict()
                observed.append(result)
                assert result["exit"] is None
                assert result["session"] is not None
                assert "monitor(" not in latest.content and "next_cursor:" not in latest.content
                handle = int(result["session"])
                handles.append(handle)
                if self.calls == 2:
                    assert result["output"].splitlines() == ["READY_中文"]
                    call = ToolCallEvent("write-first-native", "write_stdin", {
                        "session_id": handle, "chars": "hello\n", "yield_time_ms": 500,
                    })
                else:
                    assert result["output"].splitlines()[-1] == "FIRST:hello"
                    assert "READY_" not in result["output"]
                    assert handles[0] == handle
                    args = {"session_id": handle, "chars": "done\n", "yield_time_ms": 1000}
                    call = (ToolCallEvent("write-final-native", "write_stdin", args)
                        if tool_mode == "direct" else ToolCallEvent("write-final-code", "exec", {
                            "code": "text(await tools.write_stdin(" + json.dumps(args) + "));",
                            "yield_time_ms": 10000,
                        }))
            else:
                assert self.calls == 4
                latest = next(message for message in reversed(messages) if message.role == "tool")
                if tool_mode == "direct":
                    parsed = native_output.fullmatch(latest.content)
                    assert parsed is not None, latest.content
                    result = parsed.groupdict()
                    assert result["exit"] == "7" and result["session"] is None
                    assert result["output"].splitlines()[-1] == "FINAL:done"
                    assert "FIRST:" not in result["output"]
                else:
                    assert latest.name == "exec" and latest.code_mode_output is not None
                    body = "".join(item.get("text", "") for item in latest.code_mode_output)
                    start = body.index("{")
                    result = json.JSONDecoder().raw_decode(body[start:])[0]
                    assert result["exit_code"] == 7 and "session_id" not in result
                    assert result["output"].splitlines()[-1] == "FINAL:done"
                    assert "FIRST:" not in result["output"]
                    assert not any(message.name == "write_stdin" and message.tool_call_id != "write-first-native"
                        for message in messages if message.role == "tool")
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Observed the owned process exit.", phase="final_answer")
                yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")
                return
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[call])
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls")

    config = AppConfig(llm=LLMSettings(api_key="offline", tool_mode=tool_mode),
        agent=AgentSettings(code_mode_only=False, max_iterations=8),
        permissions=PermissionSettings(require_confirm=[], require_diff_review=[]))
    permission = PermissionChecker(config.permissions, tmp_path).build_context(mode="bypass", sandbox_mode="danger-full-access")
    model = ShellModel()
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    async with SDKSession(session_id="native-shell-session", llm=model, config=config,
        workspace_root=tmp_path, artifact_store=store, permission_context=permission,
        metadata={"source": "sdk", "conversation_id": "native-shell-owner"}) as session:
        events = [event async for event in session.query("Run and resume the exact process.")]
        assert model.calls == 4, (diagnostics, [(event.type, event.data) for event in events])
        commands = session._commands.list_commands(include_completed=True, conversation_id="native-shell-owner")
        assert len(commands) == 1
        command = session._commands.get_status(commands[0]["command_id"], conversation_id="native-shell-owner")
        assert command.unified_session_id == handles[0]
        assert command.exit_code == 7
        assert not command.cleanup_pending
        assert any(event.type == "done" and event.data.get("status") == "completed" for event in events), events
    assert not session._commands._processes
