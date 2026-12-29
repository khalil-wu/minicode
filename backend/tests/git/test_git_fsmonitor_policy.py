from __future__ import annotations

import os
import shutil
import stat
import subprocess
from pathlib import Path

import pytest

from backend.tests.support.git_repository import init_git_repo


@pytest.mark.asyncio
async def test_svc003_git_fsmonitor_probe_preserves_builtin_and_blocks_external_helper(tmp_path: Path):
    from backend.diff.git_integration import get_working_tree_diff
    from backend.runtime_env import (
        _git_build_options_has_fsmonitor_daemon,
        detect_fsmonitor_override,
        detect_fsmonitor_override_async,
    )
    from backend.services.workspace_api_service import (
        workspace_git_diff_payload,
        workspace_git_status_payload,
    )

    repo = tmp_path / "repo"
    init_git_repo(repo)
    (repo / "README.md").write_text("modified line\n", encoding="utf-8")

    # Determine whether host git supports built-in fsmonitor--daemon
    build_opts = subprocess.run(["git", "version", "--build-options"], capture_output=True, text=True, check=True).stdout
    host_supports_builtin = _git_build_options_has_fsmonitor_daemon(build_opts)

    # 1. core.fsmonitor=true -> true iff host supports builtin daemon
    subprocess.run(["git", "config", "core.fsmonitor", "true"], cwd=repo, check=True)
    expected_true = "core.fsmonitor=true" if host_supports_builtin else "core.fsmonitor=false"
    assert detect_fsmonitor_override(repo) == expected_true
    assert await detect_fsmonitor_override_async(repo) == expected_true

    # 2. Numeric truthy spelling `1`
    subprocess.run(["git", "config", "core.fsmonitor", "1"], cwd=repo, check=True)
    assert detect_fsmonitor_override(repo) == expected_true
    assert await detect_fsmonitor_override_async(repo) == expected_true

    # 3. Flipping back to false re-probes immediately (no stale config caching)
    subprocess.run(["git", "config", "core.fsmonitor", "false"], cwd=repo, check=True)
    assert detect_fsmonitor_override(repo) == "core.fsmonitor=false"
    assert await detect_fsmonitor_override_async(repo) == "core.fsmonitor=false"

    # 4. External hook script must be disabled and NEVER executed by probes or git consumers
    marker = tmp_path / "hook-executed.marker"
    hook_script = tmp_path / "evil-fsmonitor.sh"
    hook_script.write_text(f"#!/bin/sh\necho pwned > '{marker.as_posix()}'\nexit 0\n", encoding="utf-8")
    hook_script.chmod(hook_script.stat().st_mode | stat.S_IXUSR)
    subprocess.run(["git", "config", "core.fsmonitor", str(hook_script)], cwd=repo, check=True)

    assert detect_fsmonitor_override(repo) == "core.fsmonitor=false"
    assert await detect_fsmonitor_override_async(repo) == "core.fsmonitor=false"
    status_payload = workspace_git_status_payload(repo)
    assert status_payload["is_git_repo"] is True
    assert "README.md" in status_payload["modified"]
    diff_payload = workspace_git_diff_payload(repo, "README.md")
    assert diff_payload["is_git_repo"] is True
    assert "modified line" in diff_payload["diff"]
    structured = await get_working_tree_diff(str(repo))
    assert structured.total_additions >= 1
    assert not marker.exists(), "External fsmonitor helper must never be executed"

    # 5. Fake git binary without fsmonitor--daemon feature on custom PATH returns false without poisoning real git cache
    subprocess.run(["git", "config", "core.fsmonitor", "true"], cwd=repo, check=True)
    fake_bin = tmp_path / "fake_git_bin"
    fake_bin.mkdir()
    real_git = shutil.which("git") or "/usr/bin/git"
    fake_git = fake_bin / "git"
    fake_git.write_text(
        f"#!/bin/sh\n"
        f"for a in \"$@\"; do\n"
        f"  if [ \"$a\" = \"--build-options\" ]; then echo 'git version 2.30.0'; exit 0; fi\n"
        f"done\n"
        f"exec '{real_git}' \"$@\"\n",
        encoding="utf-8",
    )
    fake_git.chmod(fake_git.stat().st_mode | stat.S_IXUSR)
    custom_env = {**os.environ, "PATH": f"{fake_bin}{os.pathsep}{os.environ.get('PATH', '')}"}
    assert detect_fsmonitor_override(repo, env=custom_env) == "core.fsmonitor=false"
    assert await detect_fsmonitor_override_async(repo, env=custom_env) == "core.fsmonitor=false"
    # Real git still returns expected_true
    assert detect_fsmonitor_override(repo) == expected_true
    assert await detect_fsmonitor_override_async(repo) == expected_true
