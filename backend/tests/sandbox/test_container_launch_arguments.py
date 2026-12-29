from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest


def _container_runner(workspace: Path):
    from backend.sandbox.policy import (
        FileSystemAccessMode, FileSystemSandboxEntry, FileSystemSandboxPolicy, FileSystemPath,
        PermissionProfile, SandboxPolicy,
    )
    from backend.sandbox.runner import SandboxCapability, SandboxRunner

    policy = SandboxPolicy(workspace_root=workspace, permission_profile=PermissionProfile.managed(
        FileSystemSandboxPolicy.restricted([
            FileSystemSandboxEntry(FileSystemPath.path(workspace), FileSystemAccessMode.READ)])))
    runner = SandboxRunner(policy)
    runner.capability = lambda **_kwargs: SandboxCapability(True, "docker", True, True)
    runner._build_env = lambda: {}
    return runner, policy


@pytest.mark.asyncio
@pytest.mark.parametrize("argv", [
    ["clangd", "--background-index"],
    ["git", "--no-optional-locks", "status", "--porcelain"],
    ["node", "server.js", "--stdio"],
])
async def test_container_launch_preserves_a_programs_own_argv(tmp_path, monkeypatch, argv):
    runner, _policy = _container_runner(tmp_path)
    captured = {}

    async def capture(*args, **_kwargs):
        image_index = args.index("audit-image")
        captured["container_argv"] = list(args[image_index + 1:])
        return SimpleNamespace(stdin=None, stdout=None, stderr=None, returncode=None)

    monkeypatch.setattr("backend.sandbox.runner._container_runtime", lambda: ("docker", "audit-image", ""))
    monkeypatch.setattr("backend.sandbox.runner.spawn_exec", capture)
    await runner.spawn_interactive(argv, cwd=tmp_path)
    assert captured["container_argv"] == argv


def test_container_launch_writes_the_readiness_receipt_without_touching_argv(tmp_path, monkeypatch):
    runner, policy = _container_runner(tmp_path)
    monkeypatch.setattr("backend.sandbox.runner._container_runtime", lambda: ("docker", "audit-image", ""))
    resolved = policy.resolve(cwd=tmp_path)
    runner._prepare_synthetic_mount_targets(resolved)
    ready = tmp_path / "ready-receipt"
    ready.write_text("", encoding="utf-8")
    runner._sandbox_ready_file = ready
    try:
        args = runner._container_command("clangd --background-index", "docker", cwd=tmp_path,
            resolved=resolved, argv=["clangd", "--background-index"], tty=False)
    finally:
        runner._cleanup_sandbox_setup_state()
    tail = args[args.index("audit-image") + 1:]
    assert tail == ["/bin/sh", "-lc", 'printf ready > /minicode-control-ready; exec "$0" "$@"',
                    "clangd", "--background-index"]
