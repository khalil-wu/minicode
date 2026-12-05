"""Audit the real fsmonitor detectors against an owned temporary Git repository.

The reference query uses the exact relevant argv from Codex's Rust probe runner;
this script does not claim to execute the compiled Rust implementation or UI.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

AUDIT_DIRECTORY = Path(__file__).resolve().parent
REPOSITORY = AUDIT_DIRECTORY.parents[2]
sys.path.insert(0, str(REPOSITORY))

from backend.runtime_env import (  # noqa: E402
    detect_fsmonitor_override,
    detect_fsmonitor_override_async,
    sanitized_git_env,
)


async def main() -> None:
    git = shutil.which("git")
    if not git:
        raise SystemExit("An existing Git installation is required.")
    with tempfile.TemporaryDirectory(prefix="fsmonitor-fixture-", dir=AUDIT_DIRECTORY) as directory:
        repository = Path(directory)
        environment = sanitized_git_env(repository)
        environment.update({"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})

        def run(*args: str) -> str:
            return subprocess.check_output(
                [git, *args], cwd=repository, env=environment,
                stdin=subprocess.DEVNULL, stderr=subprocess.PIPE,
                timeout=10, text=True,
            )

        run("init", "-q")
        run("config", "core.fsmonitor", "true")
        reference_value = run("-c", "safe.bareRepository=explicit", "config", "--null", "--get", "core.fsmonitor")
        supports_daemon = "feature: fsmonitor--daemon" in run("version", "--build-options").splitlines()
        synchronous = detect_fsmonitor_override(repository, env=environment)
        asynchronous = await detect_fsmonitor_override_async(repository, env=environment)
        run("config", "core.fsmonitor", "false")
        disabled = detect_fsmonitor_override(repository, env=environment)
        evidence = {
            "source_sha256": hashlib.sha256((REPOSITORY / "backend/runtime_env.py").read_bytes()).hexdigest(),
            "git_executable": git,
            "git_supports_builtin_fsmonitor": supports_daemon,
            "reference_metadata_query_value": reference_value,
            "reference_policy_expected_override": "core.fsmonitor=true" if reference_value == "true\0" and supports_daemon else "core.fsmonitor=false",
            "minicode_synchronous_override_when_enabled": synchronous,
            "minicode_asynchronous_override_when_enabled": asynchronous,
            "minicode_synchronous_override_when_disabled": disabled,
            "validation_scope": "Actual production Python functions and installed Git; reference Rust argv and policy inspected, no compiled Rust or Electron UI run",
            "fixture_policy": "Only an owned temporary Git repository was initialized/configured; removed on completion; no daemon or hook started",
        }
    (AUDIT_DIRECTORY / "fsmonitor-result.json").write_text(json.dumps(evidence, indent=2) + "\n")
    print(json.dumps(evidence, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
