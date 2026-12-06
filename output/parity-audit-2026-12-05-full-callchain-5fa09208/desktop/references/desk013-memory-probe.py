"""Exercise unchanged production policy/capture/checker/execute consumers in memory.

Run from the repository root with .venv/bin/python -B. No command is executed:
the process runner is replaced at its final boundary and subprocess creation
raises. Native absence, already-approved prefixes, and source text are fixtures.
Only worktree environment persistence is replaced with an identity function to
avoid reading user configuration unrelated to execution-policy classification.
"""
from __future__ import annotations

import asyncio
from dataclasses import replace
import hashlib
import json
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT))

from backend.agent.final_tool_request import FinalExecutableToolRequest
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.run_context import RunContext
from backend.config import AppConfig, LLMSettings, PermissionSettings
from backend.config_layers import ConfigLayerStack
from backend.config_requirements import ConfigRequirements
from backend.llm.base import ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.permissions.exec_policy import ExecPolicyOwner, ExecPolicySource
from backend.permissions.native_execpolicy import NativeExecPolicyRuntime
from backend.sandbox.policy import SandboxPolicy
from backend.tools.command_tool import RunCommandTool


class RunnerBoundaryReached(Exception):
    pass


async def scenario(label, command, *, approved=(), managed=None, sources=(),
                   approval_policy="on-request", allow_unsandboxed=True):
    runtime = NativeExecPolicyRuntime(Path(__file__).parent / "__desk013_missing_native__")
    assert not runtime.available
    requirements = ConfigRequirements(raw={"rules": managed} if managed else {})
    stack = ConfigLayerStack((), requirements)
    config = AppConfig(llm=LLMSettings(api_key="", provider="custom", model="audit-memory"),
                       config_layer_stack=stack)
    model = ModelExecutionSnapshot(config=config, llm=SimpleNamespace(),
                                   provider="custom", model="audit-memory", model_info=None)
    owner = ExecPolicyOwner(home=Path(__file__).parent / "__desk013_memory_home__",
                            stack=stack, runtime=runtime)
    # This is the same owner state produced after persist_approved_amendment,
    # injected directly so no durable rule file is created by the probe.
    owner._approved_prefixes = tuple(tuple(p) for p in approved)
    owner.sources = tuple(ExecPolicySource("memory.rules", s) for s in sources)
    run = RunContext(model_execution=model, exec_policy_owner=owner,
                     user_shell={"path": "/bin/sh", "type": "sh"})
    permission = PermissionContext(mode="confirm", approval_policy=approval_policy,
                                   workspace_root=ROOT, allow_unsandboxed_commands=allow_unsandboxed)
    checker = PermissionChecker(PermissionSettings(
        builtin_approval_routing=frozenset({"require_confirm", "require_diff_review"})), ROOT)
    context = ToolExecutionContext(permission=permission, run_context=run,
        model_execution=model, workspace_root=ROOT, permission_checker=checker,
        sandbox_policy=replace(SandboxPolicy.workspace_default(ROOT),
                               allow_unsandboxed_commands=allow_unsandboxed))
    tool = RunCommandTool(artifact_store=SimpleNamespace())
    args = {"command": command, "shell": "/bin/sh", "login": False}
    request = FinalExecutableToolRequest.freeze(
        ToolCallEvent(id=label, name=tool.name, arguments=args), policy_identity=tool.policy_identity)
    native = tool.capture_exec_policy(request, context, context.permission)
    final = request.with_exec_policy(native)
    context.permission = replace(context.permission, captured_exec_policy=native)
    context.exec_policy_decision = native
    context.authorization_digest = final.digest
    context.final_tool_request = final
    decision = checker.evaluate(tool.name, args, context=context.permission, tool=tool)
    output = {
        "case": label, "command": command, "native_available": runtime.available,
        "approval_policy": approval_policy, "approved_prefixes": approved,
        "requirements_rules": managed, "source_rules": sources,
        "native_kind": native.kind, "bypass_sandbox": native.bypass_sandbox,
        "parsed_commands": native.parsed_commands,
        "frozen_argv": native.command.argv,
        "permission_decision": decision.decision,
        "permission_level": decision.permission_level.value,
        "original_profile": native.command.policy.permission_profile.file_system.kind.value,
        "original_denied_reads": native.command.denied_reads,
        "approved_request_count": len(context.metadata.get("_approved_request_digests", ())),
        "runner_reached": False,
    }

    class CaptureRunner:
        async def run(self, raw, **kwargs):
            output.update(runner_reached=True, runner_command=raw, runner_argv=kwargs["argv"])
            raise RunnerBoundaryReached()

    def capture_runner(policy):
        output.update(runner_profile=policy.permission_profile.file_system.kind.value,
                      runner_disable_os_sandbox=policy.disable_os_sandbox,
                      runner_allow_network=policy.allow_network)
        return CaptureRunner()

    if decision.decision == "allow":
        with patch("backend.terminal.executor_runner.command_runner", capture_runner):
            try:
                result = await tool.execute(args, context)
            except RunnerBoundaryReached:
                pass
            else:
                output["execution_return"] = str(result)
    return output


async def main():
    forbid_printf = {"prefix_rules": [{"pattern": [{"token": "printf"}], "decision": "forbidden"}]}
    with patch("subprocess.Popen", side_effect=AssertionError("No subprocess is permitted by this probe")), \
         patch("backend.services.local_environment_settings.worktree_shell_policy", lambda policy, cwd: policy):
        rows = [
            await scenario("approved-simple-control", "echo ok", approved=[["echo"]]),
            await scenario("managed-forbidden-control", "printf second", approved=[["echo"]], managed=forbid_printf),
            await scenario("compound-managed-forbidden", "echo ok; printf second", approved=[["echo"]], managed=forbid_printf),
            await scenario("compound-unapproved-tail", "echo ok; printf second", approved=[["echo"]]),
            await scenario("source-forbidden-never", "printf second", approval_policy="never",
                           sources=['prefix_rule(pattern=["printf"], decision="forbidden")']),
            await scenario("managed-disallow-unsandboxed-control", "echo ok; printf second",
                           approved=[["echo"]], managed=forbid_printf, allow_unsandboxed=False),
        ]
    by_case = {row["case"]: row for row in rows}
    assert by_case["approved-simple-control"]["runner_reached"]
    assert by_case["managed-forbidden-control"]["native_kind"] == "forbidden"
    for label in ("compound-managed-forbidden", "compound-unapproved-tail"):
        result = by_case[label]
        assert result["permission_decision"] == "allow" and result["runner_reached"]
        assert result["runner_disable_os_sandbox"] and result["bypass_sandbox"]
        assert result["runner_argv"][-1] == "echo ok; printf second"
    assert by_case["source-forbidden-never"]["runner_reached"]
    assert not by_case["managed-disallow-unsandboxed-control"]["runner_reached"]
    files = ["backend/permissions/native_execpolicy.py", "backend/permissions/exec_policy.py",
             "backend/tools/command_tool.py", "backend/tools/command_support.py",
             "backend/permissions/checker.py", "backend/sandbox/policy.py"]
    print(json.dumps({"scope": "real production consumers; memory-only final runner capture; no actual command or native evaluator launched",
                      "reference": "Codex Rust expected behavior is source-reviewed, not dynamically executed here",
                      "sha256": {p: hashlib.sha256((ROOT/p).read_bytes()).hexdigest() for p in files},
                      "results": rows}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
