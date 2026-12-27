"""Batch 7 harness parity regression tests verified against codex-rs.

Citations:
1. `exec_command` `sandbox_permissions: null` defaults to `use_default`, and
   `justification` without explicit `sandbox_permissions` is rejected:
   - codex-rs/core/src/tools/handlers/unified_exec.rs:80
   - codex-rs/core/src/tools/handlers/mod.rs:99-110 (resolve_sandbox_permissions)
2. `ExecCommandTool.execute` fallback `unified_exec_output` path honors explicit
   `max_output_tokens` while leaving intercepted `apply_patch` output untruncated:
   - codex-rs/core/src/tools/handlers/shell_spec.rs:58
   - codex-rs/core/src/tools/handlers/unified_exec/exec_command.rs:199-216
3. `request_permissions` accepts `environmentId` alias, rejects duplicate
   `environment_id` + `environmentId`, treats explicit `null` as primary
   environment, and returns structured error when `permissions` is missing/invalid:
   - codex-rs/core/src/tools/handlers/request_permissions.rs:48-52
   - codex-rs/core/src/tools/handlers/request_permissions.rs:78-82
   - codex-rs/core/src/tools/handlers/request_permissions.rs:171-183
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.artifact.store import ArtifactStore
from backend.feature_flags import FeatureFlags
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.base import ToolResult
from backend.tools.command_support import approx_token_count
from backend.tools.command_tool import ExecCommandTool, RunCommandTool
from backend.tools.request_permissions import RequestPermissionsTool


def _capture_context(tmp_path: Path, *, approval_policy: str = "never") -> ToolExecutionContext:
    exec_policy_owner = SimpleNamespace(
        allow_login_shell=False,
        command_requirement=lambda capture, model=None, environment_requirements=None: capture,
    )
    run_context = SimpleNamespace(
        agent_runtime=None,
        conversation_repository=None,
        exec_policy_owner=exec_policy_owner,
        network_step=None,
        user_shell={"path": "/bin/sh", "type": "sh"},
        capture_user_shell=lambda: {"path": "/bin/sh", "type": "sh"},
    )
    model_execution = SimpleNamespace(
        config=SimpleNamespace(feature_flags=FeatureFlags({"exec_permission_approvals": False}))
    )
    permission = PermissionContext(
        mode="confirm",
        workspace_root=tmp_path,
        approval_policy=approval_policy,
    )
    return ToolExecutionContext(
        permission,
        workspace_root=tmp_path,
        conversation_id="conv",
        session_id="sess",
        turn_id="turn",
        tool_call_id="call-1",
        environment_id="local",
        run_context=run_context,
        model_execution=model_execution,
    )


def test_exec_command_sandbox_permissions_null_and_justification_parity(tmp_path: Path):
    tool = ExecCommandTool(ArtifactStore(storage_dir=tmp_path / "artifacts"))
    ctx = _capture_context(tmp_path, approval_policy="never")

    # Explicit JSON null maps to `use_default` (must NOT trigger escalation rejection).
    captured = tool.capture_exec_policy(
        SimpleNamespace(
            argument_values=lambda: {"cmd": "echo hi", "sandbox_permissions": None},
            arguments_digest="req-1",
            digest="req-1",
        ),
        ctx,
        ctx.permission,
    )
    assert captured.sandbox_permissions == "use_default"

    # `justification` without explicit `sandbox_permissions` is rejected verbatim.
    for args in (
        {"cmd": "echo hi", "justification": "Need access"},
        {"cmd": "echo hi", "sandbox_permissions": None, "justification": "Need access"},
    ):
        with pytest.raises(ValueError, match="justification.*requires an explicit.*sandbox_permissions"):
            tool.capture_exec_policy(
                SimpleNamespace(
                    argument_values=lambda a=args: a,
                    arguments_digest="req-2",
                    digest="req-2",
                ),
                ctx,
                ctx.permission,
            )


def test_exec_command_fallback_honors_max_output_tokens_and_preserves_intercepted_patch(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    long_output = "\n".join(f"line-{i:04d} " + ("x" * 20) for i in range(200))

    async def fake_super_execute(self, args, context=None):
        if args.get("cmd") == "patch":
            return ToolResult(
                content=long_output,
                runtime_metadata={"intercepted_apply_patch": True},
            )
        return ToolResult(
            content=long_output,
            runtime_metadata={
                "unified_exec_output": {
                    "chunk_id": "chk-1",
                    "wall_time_seconds": 0.01,
                    "exit_code": 0,
                    "output": long_output,
                }
            },
        )

    monkeypatch.setattr(RunCommandTool, "execute", fake_super_execute)
    tool = ExecCommandTool(ArtifactStore(storage_dir=tmp_path / "artifacts"))

    res = asyncio.run(tool.execute({"cmd": "echo big", "max_output_tokens": 50}, None))
    unified = res.runtime_metadata["unified_exec_output"]
    assert "tokens truncated" in unified["output"]
    assert unified["original_token_count"] == approx_token_count(long_output)

    patch_res = asyncio.run(tool.execute({"cmd": "patch", "max_output_tokens": 50}, None))
    patch_unified = patch_res.runtime_metadata["unified_exec_output"]
    assert patch_unified["output"] == long_output
    assert "original_token_count" not in patch_unified


def test_request_permissions_environment_id_alias_null_and_duplicate_parity(tmp_path: Path):
    tool = RequestPermissionsTool()
    ctx = ToolExecutionContext(
        PermissionContext(mode="confirm", workspace_root=tmp_path, approval_policy="never"),
        workspace_root=tmp_path,
        conversation_id="chat",
        session_id="session",
        turn_id="turn",
        tool_call_id="perm-call",
        environment_id="local",
    )

    # Explicit null falls back to primary environment (returns empty grant under approval_policy=never).
    res = asyncio.run(
        tool.execute(
            {"environment_id": None, "permissions": {"network": {"enabled": True}}},
            ctx,
        )
    )
    assert res.is_error is False
    assert json.loads(res.content) == {"permissions": {"network": None, "file_system": None}, "scope": "turn"}

    # camelCase alias `environmentId` accepted when matching primary environment.
    res = asyncio.run(
        tool.execute(
            {"environmentId": "local", "permissions": {"network": {"enabled": True}}},
            ctx,
        )
    )
    assert res.is_error is False

    # camelCase alias `environmentId` rejected when pointing to unknown environment.
    res = asyncio.run(
        tool.execute(
            {"environmentId": "remote", "permissions": {"network": {"enabled": True}}},
            ctx,
        )
    )
    assert res.is_error is True
    assert "Unknown environment id: remote" in res.content

    # Duplicate snake_case + camelCase rejected verbatim.
    res = asyncio.run(
        tool.execute(
            {
                "environment_id": "local",
                "environmentId": "local",
                "permissions": {"network": {"enabled": True}},
            },
            ctx,
        )
    )
    assert res.is_error is True
    assert "duplicate field `environment_id`" in res.content

    # Missing or non-object `permissions` returns structured error instead of KeyError/TypeError.
    for bad_args in ({}, {"permissions": None}, {"permissions": []}):
        res = asyncio.run(tool.execute(bad_args, ctx))
        assert res.is_error is True
        assert "permissions object" in res.content
