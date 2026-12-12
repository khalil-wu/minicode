"""Source agents_md admission: only an explicit untrusted project excludes docs."""
from __future__ import annotations

from dataclasses import replace
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.environment_selection import (
    EnvironmentConfig,
    EnvironmentConfigState,
    TurnEnvironmentRequest,
    TurnEnvironmentSelection,
)
from backend.agent.run_context import RunContext
from backend.agent.tool_execution import ToolExecutionContext
from backend.config_layers import ConfigLayerStack, load_config_layers_state
from backend.permissions.context import PermissionContext
from backend.sandbox.policy import PermissionProfile
from backend.workspace.executor_paths import ExecutorPath
from backend.workspace.executor_service import ExecutorRpcError


SENTINEL = "INSTRUCTION_ADMISSION_WORKSPACE_RULE"


def _load_stack(tmp_path: Path, *, trust: str | None = None,
                trust_resolver=None, max_bytes: int = 1024):
    workspace = tmp_path / "workspace"
    (workspace / ".git").mkdir(parents=True, exist_ok=True)
    (workspace / "AGENTS.md").write_text(SENTINEL, encoding="utf-8")
    project_config = workspace / ".minicode" / "config.toml"
    project_config.parent.mkdir(exist_ok=True)
    project_config.write_text("[agent]\nmax_iterations = 177\n", encoding="utf-8")
    state_root = tmp_path / "user-state"
    state_root.mkdir(exist_ok=True)
    settings = {"agent": {"max_iterations": 4}, "project_doc_max_bytes": max_bytes}
    if trust is not None:
        settings["projects"] = {str(workspace): {"trust_level": trust}}
    user_file = state_root / "settings.json"
    user_file.write_text(json.dumps(settings), encoding="utf-8")
    return workspace, load_config_layers_state(
        state_root=state_root, user_config_file=user_file, cwd=workspace,
        packaged_defaults_path=tmp_path / "no-packaged.toml",
        system_config_path=tmp_path / "no-system.toml",
        requirements_path=tmp_path / "no-requirements.toml",
        trust_resolver=trust_resolver,
    )


def _snapshot(workspace: Path):
    class LocalFilesystem:
        async def get_metadata(self, uri: str, sandbox=None):
            path = Path(ExecutorPath.parse(uri).native)
            if not path.exists():
                raise ExecutorRpcError(-32004, "No such file or directory")
            return {"isFile": path.is_file(), "isDirectory": path.is_dir()}

        async def read_file(self, uri: str, sandbox=None):
            return Path(ExecutorPath.parse(uri).native).read_bytes()

    cwd = workspace.as_uri()
    request = TurnEnvironmentRequest("local", cwd, (cwd,), EnvironmentConfigState.ready(
        EnvironmentConfig(PermissionProfile.disabled(), (cwd,), sandbox_mode="danger-full-access")))
    environment = SimpleNamespace(
        selection=TurnEnvironmentSelection.from_request(request),
        permission_scope=SimpleNamespace(platform_os=None, has_full_disk_read_access=lambda: True),
        environment=SimpleNamespace(filesystem=LocalFilesystem()),
    )
    return SimpleNamespace(turn_environments=lambda: (environment,))


def _environment_context(workspace: Path):
    context = ContextBuilder(workspace_root=workspace)
    context.bind_tool_context(ToolExecutionContext(workspace_root=workspace,
        permission=PermissionContext(), run_context=RunContext(turn_environments=_snapshot(workspace))))
    return context


@pytest.mark.asyncio
@pytest.mark.parametrize("trust,project_trusted,instructions_allowed", [
    (None, False, True), ("trusted", True, True), ("untrusted", False, False),
])
async def test_default_trust_admission_reads_real_agents_without_enabling_project_config(
    tmp_path: Path, trust, project_trusted, instructions_allowed,
):
    workspace, stack = _load_stack(tmp_path, trust=trust)
    assert stack.project_trusted is project_trusted
    project = next(layer for layer in stack.layers if layer.source.kind == "project")
    assert project.is_disabled is not project_trusted
    assert stack.effective_config()["agent"]["max_iterations"] == (177 if project_trusted else 4)

    context = _environment_context(workspace)
    context.configure_project_instructions(stack.project_instruction_config())
    await context._ensure_environment_project_instructions()
    assert context._environment_project_doc_text.count(SENTINEL) == int(instructions_allowed)

    host_context = ContextBuilder(workspace_root=workspace)
    host_context.configure_project_instructions(stack.project_instruction_config())
    assert host_context._get_project_guidelines(workspace).count(SENTINEL) == int(instructions_allowed)


@pytest.mark.asyncio
async def test_explicit_untrusted_revokes_docs_on_the_same_environment_snapshot(tmp_path: Path):
    workspace, unknown = _load_stack(tmp_path)
    _, untrusted = _load_stack(tmp_path, trust="untrusted")
    context = _environment_context(workspace)
    for stack, expected in ((unknown, 1), (untrusted, 0), (unknown, 1)):
        assert stack.project_trusted is False
        context.configure_project_instructions(stack.project_instruction_config())
        await context._ensure_environment_project_instructions()
        assert context._environment_project_doc_text.count(SENTINEL) == expected


@pytest.mark.asyncio
async def test_zero_project_doc_budget_still_excludes_unknown_project_docs(tmp_path: Path):
    workspace, stack = _load_stack(tmp_path, max_bytes=0)
    context = _environment_context(workspace)
    context.configure_project_instructions(stack.project_instruction_config())
    await context._ensure_environment_project_instructions()
    assert context._environment_project_doc_text == ""
    host_context = ContextBuilder(workspace_root=workspace)
    host_context.configure_project_instructions(stack.project_instruction_config())
    assert SENTINEL not in host_context._get_project_guidelines(workspace)


@pytest.mark.parametrize("trusted", [False, True])
def test_explicit_boolean_resolver_keeps_its_instruction_admission_contract(tmp_path: Path, trusted):
    workspace, stack = _load_stack(tmp_path, trust_resolver=lambda _path: trusted)
    assert stack.project_trusted is trusted
    assert stack.project_instruction_config()["project_trusted"] is trusted
    context = ContextBuilder(workspace_root=workspace)
    context.configure_project_instructions(stack.project_instruction_config())
    assert context._get_project_guidelines(workspace).count(SENTINEL) == int(trusted)


@pytest.mark.parametrize("trusted", [False, True])
def test_manually_constructed_stack_keeps_boolean_instruction_admission(trusted):
    stack = ConfigLayerStack((), project_trusted=trusted)
    assert stack.project_instruction_config()["project_trusted"] is trusted


def test_instruction_admission_participates_in_config_snapshot_fingerprint():
    legacy = ConfigLayerStack((), project_trusted=False)
    unknown = replace(legacy, project_instructions_allowed=True)
    untrusted = replace(legacy, project_instructions_allowed=False)
    assert unknown.project_trusted is untrusted.project_trusted is False
    assert unknown.effective_config() == untrusted.effective_config()
    assert unknown.fingerprint != untrusted.fingerprint
    assert unknown.project_instruction_config()["project_trusted"] is True
    assert untrusted.project_instruction_config()["project_trusted"] is False
