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
    from backend.services.tool_registry_factory import build_tool_registry
    from backend.terminal.manager import BackgroundCommandManager

    config = AppConfig(llm=LLMSettings(api_key="offline"),
        permissions=PermissionSettings(auto_allow=[], require_confirm=["exec_command"], require_diff_review=[]))
    checker = PermissionChecker(config.permissions, tmp_path)
    context = _context(tmp_path, checker)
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
    command = "printf canonical > terminal-marker\nprintf 'terminal native\\n'\nexit 7"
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
