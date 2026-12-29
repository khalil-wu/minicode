from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.runtime_env import ShellEnvironmentPolicy
from backend.services import local_environment_settings as settings
from backend.tests.support.local_environment import captured_runner, configure, repository
from backend.tests.support.local_environment import isolated_local_environments  # noqa: F401
from backend.workspace.local_environment_lifecycle import (
    EnvironmentScriptError, execute_environment_script, run_worktree_environment,
)
from backend.workspace.worktree import WorktreeManager


def test_creation_copies_the_selected_config_runs_in_the_new_worktree_and_captures_exports(tmp_path):
    root = repository(tmp_path / "repo")
    saved = configure(root)
    original = Path(saved["config_path"]).read_text(encoding="utf-8")
    calls = []
    manager = WorktreeManager(root, environment_runner=captured_runner(calls))
    target = root / ".minicode" / "worktrees" / "source-environment"
    assert manager.create_worktree(target, branch="env-create", new_branch=True)
    assert calls[0][0] == ("setup-windows" if sys.platform == "win32" else "setup-default")
    assert calls[0][1] == target
    assert calls[0][2] == {"CODEX_SOURCE_TREE_PATH": str(root), "CODEX_WORKTREE_PATH": str(target)}
    copied = target / ".minicode" / "environments" / "environment.toml"
    assert settings.selected_config(root, target) == copied
    assert copied.read_text(encoding="utf-8") == original
    policy = settings.worktree_shell_policy(ShellEnvironmentPolicy(), target / "child")
    assert policy.set_values == {"PATH": "after-path", "PROJECT_ENV": "exported"}
    assert policy.exclude == ("DROP_ME",)
    assert manager.remove_worktree(target, force=True)
    assert calls[-1][0] == "cleanup-default" and calls[-1][1] == target and calls[-1][2] == {}
    assert Path(saved["config_path"]).read_text(encoding="utf-8") == original
    count = len(calls)
    assert manager.create_worktree(target, branch="env-rollback", new_branch=True, run_environment=False)
    assert manager.remove_worktree(target, force=True, run_environment=False)
    assert len(calls) == count


def test_failed_setup_keeps_real_error_and_the_owned_worktree(tmp_path):
    root = repository(tmp_path / "repo")
    configure(root)
    calls = []
    target = root / ".minicode" / "worktrees" / "failed-environment"
    manager = WorktreeManager(root, environment_runner=captured_runner(calls, code=7))
    with pytest.raises(EnvironmentScriptError, match="actual stderr"):
        manager.create_worktree(target, branch="env-failed", new_branch=True)
    assert target.exists()
    assert settings.selected_config(root, target).is_file()


def test_project_subdirectory_setup_uses_the_new_project_root_not_the_source_tree(tmp_path):
    root = repository(tmp_path / "repo")
    project = root / "web"
    project.mkdir()
    configure(project)
    from backend.workspace.trust import trust_created_task_directory
    trust_created_task_directory(project)
    target = root / ".minicode" / "worktrees" / "nested-project"
    manager = WorktreeManager(root)
    assert manager.create_worktree(target, branch="env-nested", new_branch=True, run_environment=False)
    calls = []
    run_worktree_environment(project, target, "setup", runner=captured_runner(calls))
    assert calls[0][1] == target / "web"
    assert calls[0][2] == {"CODEX_SOURCE_TREE_PATH": str(project), "CODEX_WORKTREE_PATH": str(target / "web")}
    assert settings.selected_config(root, target) == target / "web" / ".minicode" / "environments" / "environment.toml"


def test_setup_shell_delta_reaches_both_local_execution_consumers_and_explicit_values_win(tmp_path, monkeypatch):
    from backend.agent.environment_runtime import resolve_environment_config
    from backend.agent.environment_selection import ThreadEnvironmentConfigDraft
    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
    from backend.permissions.context import PermissionContext
    from backend.sandbox.policy import PermissionProfile, SandboxPolicy
    from backend.tools.command_support import _workspace_sandbox_policy

    target = tmp_path / "worktree"
    target.mkdir()
    settings.store_worktree_shell_environment(target, {"set": {"VIRTUAL_ENV": "owned-venv", "PATH": "exported-path"}, "exclude": ["REMOVED_BY_SETUP"]})
    base = ShellEnvironmentPolicy(set_values={"PATH": "explicit-path"})
    snapshot = SandboxPolicy(workspace_root=target, shell_environment_policy=base)
    policy = _workspace_sandbox_policy(target, SimpleNamespace(sandbox_policy=snapshot), timeout=10, env_overrides={"APP_ENV": "command-value"})
    assert policy.shell_environment_policy.set_values == {"VIRTUAL_ENV": "owned-venv", "PATH": "explicit-path"}
    assert policy.env_overrides["APP_ENV"] == "command-value"
    fallback = _workspace_sandbox_policy(target, None, timeout=10)
    assert fallback.shell_environment_policy.set_values["VIRTUAL_ENV"] == "owned-venv"
    capture = AsyncMock(return_value=PermissionProfile.disabled())
    monkeypatch.setattr("backend.agent.environment_runtime.capture_environment_permission_profile", capture)
    stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(tmp_path / "settings.json")), {"sandbox_mode": "workspace-write"}),))
    draft = ThreadEnvironmentConfigDraft(PermissionContext(), stack, sandbox_mode="workspace-write", shell_environment_policy=base)
    config = asyncio.run(resolve_environment_config(SimpleNamespace(environment_id="local", cwd=target.as_uri()), draft,
        SimpleNamespace(filesystem=object()), {"platformOs": "windows" if os.name == "nt" else "linux"}))
    assert config.shell_environment_policy.set_values["VIRTUAL_ENV"] == "owned-venv"
    remote = asyncio.run(resolve_environment_config(SimpleNamespace(environment_id="remote", cwd="file:///remote/project"), draft,
        SimpleNamespace(filesystem=object()), {"platformOs": "linux"}))
    assert "VIRTUAL_ENV" not in remote.shell_environment_policy.set_values


def test_read_only_owner_does_not_launch_a_lifecycle_shell(tmp_path, monkeypatch):
    from backend.permissions.context import PermissionContext, ToolExecutionContext
    from backend.sandbox.policy import sandbox_policy_from_config_snapshot
    root = tmp_path / "workspace"
    root.mkdir()
    policy = sandbox_policy_from_config_snapshot(root, sandbox_mode="read-only")
    context = ToolExecutionContext(permission=PermissionContext(), workspace_root=root, sandbox_policy=policy)
    monkeypatch.setattr("backend.sandbox.runner.SandboxRunner", lambda *_: pytest.fail("Readonly owner launched a script"))
    with pytest.raises(PermissionError, match="write permission"):
        asyncio.run(execute_environment_script("never executed", root, {}, context=context))
