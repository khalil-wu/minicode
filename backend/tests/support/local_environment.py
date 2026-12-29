"""Shared setup for local environment settings and worktree lifecycle tests."""
from __future__ import annotations

import json
import os
import subprocess

import pytest

from backend.services import local_environment_settings as settings
from backend.workspace.local_environment_lifecycle import EnvironmentScriptResult


@pytest.fixture(autouse=True)
def isolated_local_environments(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "SELECTIONS_FILE", tmp_path / "selections.json")
    monkeypatch.setattr(settings, "SHELL_ENVIRONMENTS_FILE", tmp_path / "shell.json")
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", tmp_path / "trust.json")


def repository(path):
    path.mkdir()
    for args in [("init",), ("config", "user.email", "fixture@example.invalid"), ("config", "user.name", "Local environment fixture")]:
        subprocess.run(["git", *args], cwd=path, check=True, capture_output=True)
    (path / "tracked.txt").write_text("original\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=path, check=True, capture_output=True)
    subprocess.run(["git", "commit", "-m", "Initial fixture"], cwd=path, check=True, capture_output=True)
    from backend.workspace.trust import trust_created_task_directory
    trust_created_task_directory(path)
    return path


def configure(root, *, setup="setup-default", cleanup="cleanup-default"):
    document = settings.read_environment(root)
    environment = settings.LocalEnvironment.model_validate({"version": 2, "name": " Build ", "setup": {"script": setup,
        "win32": {"script": "setup-windows"}, "darwin": {"script": ""}}, "cleanup": {"script": cleanup},
        "actions": [{"name": "Run", "command": "echo actual action", "icon": "run"}], "custom": {"keep": True}})
    return settings.save_environment(root, document["config_path"], document["revision"], environment)


def captured_runner(calls, *, code=0):
    def run(command, cwd, variables, *, capture_directory):
        source = capture_directory / ("script.ps1" if os.name == "nt" else "script.sh")
        calls.append((source.read_text(encoding="utf-8-sig"), cwd, variables))
        if code == 0:
            before = {"PATH": "before-path", "DROP_ME": "old", "PWD": "before-cwd"}
            after = {"PATH": "after-path", "PROJECT_ENV": "exported", "PWD": str(cwd), **variables}
            for name, values in [("before.env", before), ("after.env", after)]:
                raw = json.dumps(values) if os.name == "nt" else "\0".join(f"{key}={value}" for key, value in values.items()) + "\0"
                (capture_directory / name).write_text(raw, encoding="utf-8")
        return EnvironmentScriptResult("actual script output\n", "actual stderr\n" if code else "", code)
    return run
