from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.agent.final_tool_request import FinalExecutableToolRequest
from backend.artifact.store import ArtifactStore
from backend.llm.base import ToolCallEvent
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.permissions.environment_command import EnvironmentCommandPolicy
from backend.permissions.environment_scope import EnvironmentPermissionScope
from backend.permissions.exec_policy import ExecPolicyDecision, FrozenExecCommand
from backend.runtime_env import ShellEnvironmentPolicy
from backend.sandbox.policy import FileSystemSandboxPolicy, PermissionProfile, SandboxPolicy
from backend.tools.apply_patch_parser import extract_intercepted_apply_patch
from backend.tools.command_tool import ExecCommandTool, RunCommandTool


@pytest.mark.asyncio
@pytest.mark.parametrize("tool_cls,arg_name", [(ExecCommandTool, "cmd"), (RunCommandTool, "command")])
async def test_tools_10_shell_apply_patch_reaches_patch_execution_without_shell(tmp_path, tool_cls, arg_name):
    patch_cmd = (
        "apply_patch <<'PATCH'\n"
        "*** Begin Patch\n"
        "*** Add File: created.txt\n"
        "+hello from intercepted patch\n"
        "*** End Patch\n"
        "PATCH"
    )
    assert extract_intercepted_apply_patch(patch_cmd) is not None

    class NoShellTool(tool_cls):
        async def _execute_foreground(self, *args, **kwargs):
            raise AssertionError("shell foreground must never run for intercepted apply_patch")

        async def _execute_background(self, *args, **kwargs):
            raise AssertionError("shell background must never run for intercepted apply_patch")

    tool = NoShellTool(ArtifactStore(storage_dir=str(tmp_path / "artifacts")))
    args = {arg_name: patch_cmd}
    request = FinalExecutableToolRequest.freeze(ToolCallEvent(id="call-patch", name=tool.name, arguments=args))
    permission = PermissionContext(mode="auto", workspace_root=tmp_path)
    policy = SandboxPolicy.workspace_default(tmp_path)
    frozen = FrozenExecCommand.capture(
        request,
        argv=("/bin/sh", "-c", patch_cmd),
        policy_argv=("/bin/sh", "-c", patch_cmd),
        cwd=tmp_path,
        configured_shell=Path("/bin/sh"),
        permission=permission,
        profile=policy.permission_profile,
        resolved_profile=policy.resolve(cwd=tmp_path),
        windows_sandbox_level="disabled",
        sandbox_permissions="use_default",
        prefix_rule=None,
        environment_id="local",
        policy=policy,
        additional_permissions_present=False,
    )
    assert not hasattr(frozen, "resolved_profile")
    decision = ExecPolicyDecision(
        command=frozen,
        kind="skip",
        reason=None,
        bypass_sandbox=False,
        proposed_amendment=None,
        parsed_commands=(),
        evidence_json="{}",
    )
    context = ToolExecutionContext(
        permission=permission,
        workspace_root=tmp_path,
        exec_policy_decision=decision,
        authorization_digest=frozen.execution_digest,
    )

    result = await tool.execute(args, context)
    assert not result.is_error, result.content
    assert (tmp_path / "created.txt").read_text(encoding="utf-8") == "hello from intercepted patch\n"
    if tool_cls is ExecCommandTool:
        assert "unified_exec_output" in result.runtime_metadata
        assert "created.txt" in result.runtime_metadata["unified_exec_output"]["output"]


@pytest.mark.asyncio
async def test_tools_10_shell_apply_patch_enforces_sandbox_and_cancel(tmp_path):
    outside = tmp_path.parent / f"outside-{tmp_path.name}.txt"
    patch_cmd = (
        "apply_patch <<'PATCH'\n"
        "*** Begin Patch\n"
        f"*** Add File: {outside}\n"
        "+should be blocked\n"
        "*** End Patch\n"
        "PATCH"
    )
    tool = ExecCommandTool(ArtifactStore(storage_dir=str(tmp_path / "artifacts")))
    args = {"cmd": patch_cmd}
    request = FinalExecutableToolRequest.freeze(ToolCallEvent(id="call-blocked", name="exec_command", arguments=args))
    permission = PermissionContext(mode="auto", workspace_root=tmp_path)
    policy = SandboxPolicy.workspace_default(tmp_path)
    frozen = FrozenExecCommand.capture(
        request,
        argv=("/bin/sh", "-c", patch_cmd),
        policy_argv=("/bin/sh", "-c", patch_cmd),
        cwd=tmp_path,
        configured_shell=Path("/bin/sh"),
        permission=permission,
        profile=policy.permission_profile,
        resolved_profile=policy.resolve(cwd=tmp_path),
        windows_sandbox_level="disabled",
        sandbox_permissions="use_default",
        prefix_rule=None,
        environment_id="local",
        policy=policy,
        additional_permissions_present=False,
    )
    decision = ExecPolicyDecision(frozen, "skip", None, False, None, (), "{}")

    # 1. Blocked by managed sandbox writability (outside workspace_root).
    context = ToolExecutionContext(
        permission=permission,
        workspace_root=tmp_path,
        exec_policy_decision=decision,
        authorization_digest=frozen.execution_digest,
    )
    blocked = await tool.execute(args, context)
    assert blocked.is_error
    assert "not writable" in blocked.content or "outside" in blocked.content.lower()
    assert not outside.exists()

    # 2. Cancelled before execution raises CancelledError without writing.
    cancel_event = asyncio.Event()
    cancel_event.set()
    cancel_ctx = ToolExecutionContext(
        permission=permission,
        workspace_root=tmp_path,
        exec_policy_decision=decision,
        authorization_digest=frozen.execution_digest,
        cancel_event=cancel_event,
    )
    with pytest.raises(asyncio.CancelledError):
        await tool.execute(args, cancel_ctx)
    assert not outside.exists()


@pytest.mark.asyncio
async def test_tools_10_shell_apply_patch_remote_environment_scope_enforced(tmp_path):
    patch_cmd = (
        "apply_patch <<'PATCH'\n"
        "*** Begin Patch\n"
        "*** Add File: /etc/denied.txt\n"
        "+denied\n"
        "*** End Patch\n"
        "PATCH"
    )
    ro_profile = PermissionProfile.managed(FileSystemSandboxPolicy.restricted(()))
    scope = EnvironmentPermissionScope(
        environment_id="remote-1",
        permission_profile=ro_profile,
        cwd_uri="file:///repo",
        workspace_root_uris=("file:///repo",),
        platform_os="linux",
    )
    env_policy = EnvironmentCommandPolicy(
        scope=scope,
        attachment=SimpleNamespace(is_remote=True),
        shell_environment_policy=ShellEnvironmentPolicy(),
        env_overrides={},
        timeout=None,
        allow_unsandboxed_commands=False,
    )
    tool = ExecCommandTool(ArtifactStore(storage_dir=str(tmp_path / "artifacts")))
    args = {"cmd": patch_cmd}
    request = FinalExecutableToolRequest.freeze(ToolCallEvent(id="call-rem", name="exec_command", arguments=args))
    permission = PermissionContext(mode="auto", workspace_root=tmp_path, environment_scope=scope)
    frozen = FrozenExecCommand.capture(
        request,
        argv=("/bin/sh", "-c", patch_cmd),
        policy_argv=("/bin/sh", "-c", patch_cmd),
        cwd=scope.resolve_path("file:///repo"),
        configured_shell="/bin/sh",
        permission=permission,
        profile=ro_profile,
        resolved_profile=None,
        environment_scope=scope,
        windows_sandbox_level="disabled",
        sandbox_permissions="use_default",
        prefix_rule=None,
        environment_id="remote-1",
        policy=env_policy,
        additional_permissions_present=False,
    )
    decision = ExecPolicyDecision(frozen, "skip", None, False, None, (), "{}")
    context = ToolExecutionContext(
        permission=permission,
        workspace_root=tmp_path,
        exec_policy_decision=decision,
        authorization_digest=frozen.execution_digest,
    )
    res = await tool.execute(args, context)
    assert res.is_error
    assert "not writable" in res.content
