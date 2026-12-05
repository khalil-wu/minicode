"""Exercise production shell patch interception without running a shell or writing a patch.

Run from the repository root with `.venv/bin/python <this file>`.
Only the final patch/shell execution boundaries are replaced by fail-safe stubs.
"""
import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from backend.agent.final_tool_request import canonical_tool_request_digest
from backend.permissions.exec_policy import ExecPolicyDecision, FrozenExecCommand
from backend.tools.apply_patch_parser import extract_intercepted_apply_patch
from backend.tools.base import ToolResult
from backend.tools.command_tool import ExecCommandTool, RunCommandTool


class NoExecutionMixin:
    interception_reached = False

    async def _execute_intercepted_apply_patch(self, **kwargs):
        self.interception_reached = True
        return ToolResult(content="probe interception reached; patch was not applied")

    async def _execute_foreground(self, *args, **kwargs):
        raise AssertionError("probe forbids shell execution")

    async def _execute_background(self, *args, **kwargs):
        raise AssertionError("probe forbids shell execution")


class ProbeExecCommand(NoExecutionMixin, ExecCommandTool):
    pass


class ProbeRunCommand(NoExecutionMixin, RunCommandTool):
    pass


async def main():
    command = "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: audit-no-write.txt\n+probe\n*** End Patch\nPATCH"
    assert extract_intercepted_apply_patch(command) is not None
    rows = []
    for tool, argument_name in [(ProbeExecCommand(artifact_store=None), "cmd"), (ProbeRunCommand(artifact_store=None), "command")]:
        args = {argument_name: command}
        frozen = FrozenExecCommand(
            tool_request_digest=canonical_tool_request_digest(tool.policy_identity, args),
            argv=("/bin/sh", "-c", command), policy_argv=("/bin/sh", "-c", command),
            cwd=Path("/workspace"), configured_shell=Path("/bin/sh"),
            approval_policy_json='"on-request"', profile_kind="restricted",
            managed_profile=True, full_disk_write=False, denied_reads=False,
            windows_sandbox_level="disabled", sandbox_permissions="use_default",
            prefix_rule=None, environment_id="local", shell_mode="normal",
            execution_digest="audit-probe", policy=SimpleNamespace(allow_unsandboxed_commands=True),
            additional_permissions_present=False,
        )
        decision = ExecPolicyDecision(command=frozen, kind="skip", reason=None,
            bypass_sandbox=False, proposed_amendment=None, parsed_commands=(), evidence_json="{}")
        context = SimpleNamespace(exec_policy_decision=decision, authorization_digest="audit-probe",
            metadata={}, run_context=None, model_execution=None, config=None)
        try:
            await tool.execute(args, context)
        except AttributeError as exc:
            rows.append({"tool": tool.name, "exception": type(exc).__name__, "message": str(exc),
                "frozen_command_has_resolved_profile": hasattr(frozen, "resolved_profile"),
                "interception_boundary_reached": tool.interception_reached,
                "shell_or_patch_execution": False})
        else:
            rows.append({"tool": tool.name, "interception_boundary_reached": tool.interception_reached,
                "shell_or_patch_execution": False, "error": "missing-field failure no longer reproduced"})
    print(json.dumps(rows, ensure_ascii=False, indent=2))


asyncio.run(main())
