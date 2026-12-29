"""Check the explicit CI test lists against Git before installing dependencies."""

from __future__ import annotations

import json
import os
from pathlib import Path
import shlex
import subprocess

ROOT = Path(__file__).resolve().parents[2]


def test_paths() -> dict[str, list[str]]:
    windows = ".github/windows-harness.txt"
    suites = {windows: (ROOT / windows).read_text(encoding="utf-8").splitlines()}
    desktop = json.loads((ROOT / "desktop/package.json").read_bytes())["scripts"]
    for name in (
        "test:unit", "test:e2e", "test:e2e:deep-link", "test:e2e:visualization",
        "test:webview", "test:packaged",
        "test:source-access-inputs", "test:source-access-inputs:native",
    ):
        suites[f"desktop/package.json {name}"] = [
            f"desktop/{arg}" for arg in shlex.split(desktop[name]) if arg.endswith(".test.js")
        ]
    return suites


def main() -> int:
    index = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT)
    tracked = set(os.fsdecode(index).split("\0"))
    failures = []
    suites = test_paths()
    for suite, paths in suites.items():
        if not paths:
            failures.append(f"{suite} has no explicit test files")
        if len(set(paths)) != len(paths):
            failures.append(f"{suite} lists a test file more than once")
        for path in paths:
            if path not in tracked or not (ROOT / path).is_file():
                failures.append(f"{suite} references a missing or untracked test: {path!r}")
        print(f"{suite}: {len(paths)} test files")
    registered = {path for name, paths in suites.items() if name.startswith("desktop/") for path in paths}
    for path in sorted(tracked - registered):
        if path.startswith("desktop/tests/") and path.endswith(".test.js"):
            failures.append(f"No desktop/package.json test command includes {path!r}")
    for failure in failures:
        print(f"[FAIL] {failure}")
    return int(bool(failures))


if __name__ == "__main__":
    raise SystemExit(main())
