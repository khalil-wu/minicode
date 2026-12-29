from __future__ import annotations

import json
import sys
from types import SimpleNamespace
from typing import Any

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.tool_batch_runner import ToolBatchRunner
from backend.agent.tool_execution import _tool_hook_cwd
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings, PermissionSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.hooks.manager import HookManager
from backend.llm.base import ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.permissions.exec_policy import ExecPolicyOwner
from backend.terminal.manager import BackgroundCommand, BackgroundCommandManager
from backend.tools.base import PermissionLevel, ToolResult
from backend.tools.command_tool import ExecCommandTool, RunCommandTool
from backend.tools.registry import ToolRegistry


@pytest.mark.asyncio
async def test_hooks01_real_local_shell_cwd_reaches_pre_permission_post_and_bg_hooks_not_remote(tmp_path):
    workspace = tmp_path / "ws"
    subdir = workspace / "nested_sub"
    subdir.mkdir(parents=True)
    log_path = tmp_path / "hook_events.jsonl"
    hook_script = tmp_path / "capture_hook.py"
    hook_script.write_text(
        "import json, os, sys\n"
        "payload = json.loads(sys.stdin.read() or '{}')\n"
        "record = {\n"
        "  'event': payload.get('hook_event_name'),\n"
        "  'cwd': payload.get('cwd'),\n"
        "  'proc_cwd': os.getcwd(),\n"
        "  'tool_name': payload.get('tool_name'),\n"
        "  'tool_input': payload.get('tool_input'),\n"
        "}\n"
        f"with open({str(log_path)!r}, 'a', encoding='utf-8') as f:\n"
        "  f.write(json.dumps(record) + '\\n')\n"
        "print('{}')\n",
        encoding="utf-8",
    )
    cmd = f"{sys.executable} {hook_script}"
    hook_mgr = HookManager.from_settings(
        {
            "hooks": {
                "PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": cmd}]}],
                "PermissionRequest": [{"matcher": "Bash", "hooks": [{"type": "command", "command": cmd}]}],
                "PostToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": cmd}]}],
            }
        },
        workspace_root=workspace,
    )

    artifact_store = ArtifactStore(storage_dir=tmp_path / "artifacts")

    class _StubExecCommand(ExecCommandTool):
        permission = PermissionLevel.CONFIRM

        async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
            return ToolResult(
                "ok\n",
                runtime_metadata={"command_completed": True, "command_exit_code": 0, "hook_output": "ok\n"},
            )

    class _StubRunCommand(RunCommandTool):
        permission = PermissionLevel.CONFIRM

        async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
            return ToolResult(
                "ok\n",
                runtime_metadata={"command_completed": True, "command_exit_code": 0, "hook_output": "ok\n"},
            )

    registry = ToolRegistry()
    registry.register(_StubExecCommand(artifact_store))
    registry.register(_StubRunCommand(artifact_store))
    ep_home = tmp_path / "ep_hooks"
    ep_rules = ep_home / "rules"
    ep_rules.mkdir(parents=True)
    (ep_rules / "default.rules").write_text('prefix_rule(pattern=["pwd"], decision="prompt")\n', encoding="utf-8")
    ep_stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(ep_home / "settings.json")), {}),))
    ep_owner = ExecPolicyOwner(home=ep_home, stack=ep_stack)
    default_me = SimpleNamespace(
        config=AppConfig(llm=LLMSettings(api_key="test-key"), config_layer_stack=ep_stack),
        model="gpt-5",
        model_info=None,
    )
    ctx_builder = ContextBuilder(conversation_id="conv_hooks", workspace_root=workspace)
    run_ctx = RunContext(
        context_builder=ctx_builder,
        hook_manager=hook_mgr,
        model_execution=default_me,
        exec_policy_owner=ep_owner,
    )
    perm_ctx = PermissionContext(mode="default", approval_policy="untrusted", workspace_root=workspace)
    tool_ctx = ToolExecutionContext(
        permission=perm_ctx,
        workspace_root=workspace,
        tool_registry=registry,
        run_context=run_ctx,
        model_execution=default_me,
    )

    async def _approve(_req_id: str, *_args, **_kwargs):
        return {"action": "approve"}

    runner = ToolBatchRunner(
        ctx=ctx_builder,
        state=AgentState(user_message="test"),
        tool_registry=registry,
        permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
        approval_handler=_approve,
        skill_manager=None,
        permission_context=perm_ctx,
        tool_ctx=tool_ctx,
    )

    # 1) Canonical exec_command with relative workdir
    async for _ in runner.run([
        ToolCallEvent(id="hk_exec", name="exec_command", arguments={"cmd": "pwd", "workdir": "nested_sub"})
    ]):
        pass
    # 2) Legacy run_command with absolute cwd
    async for _ in runner.run([
        ToolCallEvent(id="hk_run", name="run_command", arguments={"command": "pwd", "cwd": str(subdir)})
    ]):
        pass

    records = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    expected_cwd = str(subdir.resolve())
    expected_proc_cwd = str(workspace.resolve())
    assert len(records) == 6  # (PreToolUse, PermissionRequest, PostToolUse) x 2
    assert [r["event"] for r in records] == [
        "PreToolUse",
        "PermissionRequest",
        "PostToolUse",
        "PreToolUse",
        "PermissionRequest",
        "PostToolUse",
    ]
    for rec in records:
        assert rec["cwd"] == expected_cwd
        assert rec["proc_cwd"] == expected_proc_cwd
        assert rec["tool_name"] == "Bash"
        assert rec["tool_input"] == {"command": "pwd"}

    # 3) Background terminal completion preserves local tool_cwd, drops remote tool_cwd
    bg_mgr = BackgroundCommandManager()
    local_cmd = BackgroundCommand(
        command_id="bg_local",
        command="echo bg",
        cwd=str(subdir),
        status="completed",
        conversation_id="conv_hooks",
        original_tool_call_id="orig_exec",
        command_completed=True,
        output="bg-out\n",
        environment_id="local",
        executor_remote=False,
    )
    bg_mgr._commands["bg_local"] = local_cmd
    local_payload = bg_mgr.terminal_hook_payload("bg_local", conversation_id="conv_hooks", output="bg-out\n")
    assert local_payload is not None and local_payload["ready"] is True
    assert local_payload["tool_cwd"] == str(subdir)

    remote_cmd = BackgroundCommand(
        command_id="bg_remote",
        command="echo bg",
        cwd="/remote/container/path",
        status="completed",
        conversation_id="conv_hooks",
        original_tool_call_id="orig_remote",
        command_completed=True,
        output="remote-out\n",
        environment_id="env_remote_ssh",
        executor_remote=True,
    )
    bg_mgr._commands["bg_remote"] = remote_cmd
    remote_payload = bg_mgr.terminal_hook_payload("bg_remote", conversation_id="conv_hooks", output="remote-out\n")
    assert remote_payload is not None and remote_payload["tool_cwd"] is None

    # 4) Remote turn environment boundary keeps host cwd (returns None from _tool_hook_cwd)
    fake_remote_env = SimpleNamespace(is_remote=True, selection=SimpleNamespace(environment_id="env_remote"))
    remote_ctx = ToolExecutionContext(
        permission=perm_ctx,
        workspace_root=workspace,
        turn_environment=fake_remote_env,
        run_context=run_ctx,
    )
    assert _tool_hook_cwd(
        ToolCallEvent(id="rem1", name="exec_command", arguments={"cmd": "pwd", "workdir": "/remote/dir"}),
        remote_ctx,
    ) is None
