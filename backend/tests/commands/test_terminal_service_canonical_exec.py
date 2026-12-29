from __future__ import annotations

import pytest

from backend.artifact.store import ArtifactStore
from backend.config import permission_settings_from_config
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import ToolExecutionContext
from backend.services.terminal_service import run_terminal_exec_command
from backend.tools.base import BaseTool, ToolResult, ToolSchema


@pytest.mark.asyncio
@pytest.mark.parametrize("approved", [False, True])
async def test_default_factory_terminal_exec_runs_real_shell_only_after_exact_approval(tmp_path, approved):
    from backend.config import AppConfig, LLMSettings, PermissionSettings
    from backend.agent.model_execution import ModelExecutionSnapshot
    from backend.sandbox import SandboxPolicy
    from backend.services.tool_registry_factory import build_tool_registry
    from backend.terminal.manager import BackgroundCommandManager
    from backend.tests.commands.test_yielding_commands import python_command

    config = AppConfig(llm=LLMSettings(api_key="offline"),
        permissions=PermissionSettings(auto_allow=[], require_confirm=["exec_command"], require_diff_review=[]))
    checker = PermissionChecker(config.permissions, tmp_path)
    context = _context(tmp_path, checker)
    context.sandbox_policy = SandboxPolicy.bypass()
    context.model_execution = ModelExecutionSnapshot(config=config, llm=None, provider=config.llm.provider, model=config.llm.model)
    context.background_manager = BackgroundCommandManager(session_id="terminal-test")
    registry = build_tool_registry(context.artifact_store, config=config, workspace_root=tmp_path, mcp_manager=None)
    tool = registry.get_tool("exec_command")
    assert "run_command" not in registry.list_tools()
    requested = []
    events = []
    async def approve(call_id):
        requested.append(call_id)
        assert any(event.type == "approval_request" and event.data["tool_call_id"] == call_id for event in events)
        approval = next(event.data for event in events if event.type == "approval_request")
        assert approval["tool_name"] == "exec_command" and approval["args"]["workdir"] == str(tmp_path)
        return {"action": "approve"}
    command = python_command(
        "from pathlib import Path; import sys; "
        "Path('terminal-marker').write_text('canonical', encoding='utf-8'); "
        "print('terminal native'); sys.exit(7)"
    )
    try:
        payload = await run_terminal_exec_command(command, str(tmp_path), tool=tool, context=context,
            conversation_id="conversation-test", approval_handler=approve if approved else None, event_handler=events.append)
        if approved:
            assert payload["exit_code"] == 7, payload
            assert "terminal native" in payload["output"], payload
            assert (tmp_path / "terminal-marker").read_text() == "canonical"
            assert len(requested) == 1
        else:
            assert not (tmp_path / "terminal-marker").exists()
            assert payload["exit_code"] == -1 and "requires approval" in payload["output"]
    finally:
        await context.background_manager.shutdown()
        await context.artifact_store.aclose()


class _RecordingCommandTool(BaseTool):
    name = "run_command"

    def __init__(self) -> None:
        self.executed: list[dict[str, object]] = []

    def model_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description="Run a command",
            parameters={
                "type": "object",
                "properties": {
                    "command": {"type": "string"},
                    "cwd": {"type": "string"},
                },
                "required": ["command"],
            },
        )

    def get_schema(self) -> ToolSchema:
        return self.model_schema()

    async def execute(self, args, context=None) -> ToolResult:
        self.executed.append(dict(args))
        return ToolResult(content="Exit code: 0\ncanonical output")


def _context(tmp_path, checker: PermissionChecker) -> ToolExecutionContext:
    return ToolExecutionContext(
        permission=checker.build_context(mode="confirm", source="test"),
        session_id="terminal-test",
        conversation_id="conversation-test",
        workspace_root=tmp_path,
        permission_checker=checker,
        artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
    )


@pytest.mark.asyncio
async def test_terminal_exec_uses_canonical_batch_after_exact_approval(tmp_path) -> None:
    checker = PermissionChecker(permission_settings_from_config({}), tmp_path)
    tool = _RecordingCommandTool()

    async def approve(_tool_call_id: str) -> dict[str, str]:
        return {"action": "approve"}

    payload = await run_terminal_exec_command(
        "npm test",
        str(tmp_path),
        tool=tool,
        context=_context(tmp_path, checker),
        conversation_id="conversation-test",
        approval_handler=approve,
    )

    assert tool.executed == [{"command": "npm test", "cwd": str(tmp_path)}]
    assert payload["exit_code"] == 0
    assert "canonical output" in payload["output"]


@pytest.mark.asyncio
async def test_terminal_exec_fails_closed_without_canonical_approval(tmp_path) -> None:
    checker = PermissionChecker(permission_settings_from_config({}), tmp_path)
    tool = _RecordingCommandTool()

    payload = await run_terminal_exec_command(
        "npm test",
        str(tmp_path),
        tool=tool,
        context=_context(tmp_path, checker),
        conversation_id="conversation-test",
    )

    assert tool.executed == []
    assert payload["exit_code"] == -1
    assert "requires approval" in payload["output"]


@pytest.mark.asyncio
async def test_terminal_exec_does_not_invent_exit_zero_for_a_yielded_process(tmp_path) -> None:
    class YieldedCommand(_RecordingCommandTool):
        async def execute(self, args, context=None):
            return ToolResult(content="Background command bg_live (running)\nnext_cursor: 0")
    checker = PermissionChecker(permission_settings_from_config({}), tmp_path)
    context = _context(tmp_path, checker)
    context.permission = checker.build_context(mode="bypass", source="test")
    payload = await run_terminal_exec_command("long build", str(tmp_path), tool=YieldedCommand(), context=context, conversation_id="conversation-test")
    assert "exit_code" not in payload
    assert "bg_live" in payload["output"]


@pytest.mark.asyncio
@pytest.mark.parametrize("raw_exit,status", [(None, "pending"), (True, "pending"), ("0", "pending"), (0, "success"), (7, "failed")])
async def test_terminal_transcript_and_command_result_preserve_known_and_unknown_exit(tmp_path, monkeypatch, raw_exit, status):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from backend.conversations.repository import ConversationRepository
    from backend.services.workspace_service import resolve_requested_workspace, resolve_workspace_cwd
    from backend.tools.command_tool import ExecCommandTool
    from backend.tools.registry import ToolRegistry
    from backend.ws.handlers.terminal import handle_terminal_exec

    repo = ConversationRepository(tmp_path / "conversations")
    conversation = repo.create_conversation(title="Shell exit evidence", workspace_root=str(tmp_path))
    checker = PermissionChecker(permission_settings_from_config({}), tmp_path)
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    registry = ToolRegistry()
    registry.register(ExecCommandTool(store))
    output = "Wall time: 0.1000 seconds\nOutput:\nactual shell output"
    payload = {"type": "terminal.output", "command": "build", "output": output, "conversation_id": conversation.id}
    if raw_exit is not None:
        payload["exit_code"] = raw_exit
    execute = AsyncMock(return_value=payload)
    monkeypatch.setattr("backend.services.terminal_service.run_terminal_exec_command", execute)
    session = SimpleNamespace(
        session_id="shell-exit-session", active_conversation_id=conversation.id,
        conversation_repo=repo, tool_registry=registry, permission_checker=checker,
        artifact_store=store, background_manager=None, terminal_manager=None,
        session_lifecycle=SimpleNamespace(workspace_root=tmp_path, current_workspace_root=lambda: tmp_path),
        resolve_requested_workspace=lambda requested: resolve_requested_workspace(tmp_path, requested),
        resolve_workspace_cwd=lambda cwd: resolve_workspace_cwd(tmp_path, cwd),
        permission_context_for_conversation=lambda conversation, source: checker.build_context(mode="bypass", source=source),
        approval_handler=None, send_payload=AsyncMock(), emit_command_result=AsyncMock(),
        running_agent_task_for=lambda _conversation_id: None,
    )
    try:
        assert await handle_terminal_exec(session, {"command": "build", "cwd": str(tmp_path),
            "conversation_id": conversation.id, "record_transcript": True})
        assert execute.await_count == 1
        restored = repo.get_conversation(conversation.id)
        assert len(restored.transcript) == 2
        message = restored.transcript[-1]
        record, = message["tool_calls"]
        data = session.emit_command_result.await_args.kwargs["data"]
        expected_args = {"cmd": "build", "workdir": str(tmp_path)}
        assert record["name"] == data["tool_name"] == "exec_command"
        assert record["args"] == data["tool_args"] == expected_args
        assert record["status"] == data["status"] == status
        assert record["summary"] == data["output"] == output
        assert data["conversation_id"] == conversation.id
        assert record["isError"] is (status == "failed")
        assert data["recorded_in_transcript"] is True
        if status == "pending":
            assert "exitCode" not in record and "exit_code" not in data
            assert "completedAtMs" not in record and "completedAtMs" not in message
        else:
            assert record["exitCode"] == data["exit_code"] == raw_exit
            assert record["completedAtMs"] >= record["startedAtMs"]
    finally:
        await store.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("same_owner", [False, True])
async def test_terminal_transcript_projects_only_the_actual_owned_live_command_receipt(tmp_path, monkeypatch, same_owner):
    import sys
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    if sys.platform == "win32":
        from backend.sandbox.windows_native import _candidate_executables

        if not any(p.is_file() for p in _candidate_executables()):
            pytest.skip("Bundled Windows PTY runtime (codex.exe) has not been built")

    from backend.agent.message import AgentEvent
    from backend.conversations.repository import ConversationRepository
    from backend.permissions.context import PermissionContext
    from backend.sandbox import SandboxPolicy
    from backend.services.terminal_service import terminal_output_payload
    from backend.services.workspace_service import resolve_requested_workspace
    from backend.terminal.manager import BackgroundCommandManager
    from backend.tests.support.native_command_harness import configure_command_context, execute_command
    from backend.tests.commands.test_yielding_commands import python_command
    from backend.tools.command_tool import ExecCommandTool
    from backend.tools.registry import ToolRegistry
    from backend.ws.handlers.terminal import handle_terminal_exec

    repo = ConversationRepository(tmp_path / "conversations")
    conversation = repo.create_conversation(title="Live shell receipt", workspace_root=str(tmp_path))
    manager = BackgroundCommandManager(session_id="terminal-receipt")
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    tool = ExecCommandTool(store, manager)
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=tmp_path,
        session_id="terminal-receipt", conversation_id=conversation.id if same_owner else "other-owner", background_manager=manager)
    configure_command_context(tool, context, sandbox_policy=SandboxPolicy.bypass())
    command = python_command("import sys; print('LIVE_RECEIPT', flush=True); sys.stdin.readline()")
    try:
        result = await execute_command(tool, {"cmd": command, "tty": True, "yield_time_ms": 250}, context)
        assert not result.is_error, result.content
        command_id = result.runtime_metadata["command_id"]
        session_id = result.runtime_metadata["session_id"]
        assert session_id is not None
        payload = terminal_output_payload(command, result.content, None, conversation_id=conversation.id)

        async def return_real_result(*args, **kwargs):
            await kwargs["event_handler"](AgentEvent(type="tool_result", data={"command_id": command_id}))
            return payload

        monkeypatch.setattr("backend.services.terminal_service.run_terminal_exec_command", return_real_result)
        checker = context.permission_checker
        registry = ToolRegistry()
        registry.register(tool)
        session = SimpleNamespace(session_id="terminal-receipt", active_conversation_id=conversation.id,
            conversation_repo=repo, tool_registry=registry, permission_checker=checker,
            artifact_store=store, background_manager=manager, terminal_manager=None,
            session_lifecycle=SimpleNamespace(workspace_root=tmp_path, current_workspace_root=lambda: tmp_path),
            resolve_requested_workspace=lambda requested: resolve_requested_workspace(tmp_path, requested),
            permission_context_for_conversation=lambda conversation, source: checker.build_context(mode="bypass", source=source),
            approval_handler=None, send_payload=AsyncMock(), emit_command_result=AsyncMock(),
            running_agent_task_for=lambda _conversation_id: None)
        assert await handle_terminal_exec(session, {"command": command, "cwd": str(tmp_path),
            "conversation_id": conversation.id, "record_transcript": True})
        data = session.emit_command_result.await_args.kwargs["data"]
        restored = repo.get_conversation(conversation.id)
        record, = restored.transcript[-1]["tool_calls"]
        assert data["status"] == record["status"] == "pending"
        assert "exit_code" not in data and "exitCode" not in record
        if same_owner:
            assert data["command_id"] == record["commandId"] == command_id
            assert data["session_id"] == session_id
            assert record["processId"] == str(session_id)
        else:
            assert "command_id" not in data and "session_id" not in data
            assert "commandId" not in record and "processId" not in record
    finally:
        await manager.shutdown()
        await store.aclose()
