"""Check MiniCode's Git index without installing packages or fetching submodules."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from collections.abc import Iterable
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PYTHON_TESTS = ("tests/", "backend/tests/")
TEST_ROOTS = (*PYTHON_TESTS, "desktop/tests/", "frontend/tests/")
FOLDER_RULES = (
    ((*PYTHON_TESTS, "scripts/"), "snake_case", re.compile(r"[a-z0-9]+(?:_[a-z0-9]+)*")),
    (("frontend/src/", "frontend/tests/", "desktop/tests/"), "kebab-case", re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")),
)


def git(*args: str) -> bytes:
    return subprocess.check_output(["git", "--no-optional-locks", *args], cwd=ROOT)


def layout_errors(paths: Iterable[str]) -> list[str]:
    errors = []
    test_files: dict[str, str] = {}
    for path in paths:
        if re.match(r"frontend/src[._-]?v\d+/", path, re.IGNORECASE):
            errors.append(f"Keep frontend source under frontend/src/: {path!r}")
        if path.startswith(("desktop/fixtures/", "desktop/test-fixtures/")):
            errors.append(f"Keep desktop test data under desktop/tests/fixtures/: {path!r}")
        for roots, style, pattern in FOLDER_RULES:
            if not path.startswith(roots):
                continue
            for folder in path.split("/")[:-1]:
                if folder in {"fixtures", "vendor", "assets"}:
                    break  # Preserve upstream and sample paths verbatim.
                if not pattern.fullmatch(folder):
                    errors.append(f"Use {style} for folder {folder!r} in {path!r}")
                    break
        if "/fixtures/" in path and path.startswith(TEST_ROOTS):
            continue
        name = path.rsplit("/", 1)[-1]
        if path.startswith("scripts/") and name.endswith(".py"):
            if not re.fullmatch(r"[a-z_][a-z0-9_]*\.py", name):
                errors.append(f"Use snake_case for Python scripts: {path!r}")
        if path.startswith(PYTHON_TESTS) and name.endswith(".py"):
            if not name.startswith(("test_", "test-")) and not name.endswith("_test.py"):
                continue
            if not re.fullmatch(r"test_[a-z0-9_]+\.py", name):
                errors.append(f"Use test_<behavior>.py for Python tests: {path!r}")
            previous = test_files.setdefault(name, path)
            if previous != path:
                errors.append(f"Give these tests distinct names: {previous!r} and {path!r}")
        for folder, suffix in (("desktop/tests/", ".test.js"), ("frontend/tests/e2e/", ".spec.ts")):
            if path.startswith(folder) and name.endswith(suffix):
                if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", name.removesuffix(suffix)):
                    errors.append(f"Use kebab-case for test scenarios: {path!r}")
    return errors


def main() -> int:
    # Limit the check to repository rules. A contributor's global excludes and
    # .git/info/exclude must not change which files pass CI.
    ignored = git("ls-files", "--cached", "--ignored", "--exclude-per-directory=.gitignore", "-z")
    paths = os.fsdecode(git("ls-files", "--cached", "-z")).split("\0")
    errors = layout_errors(paths)
    for path in ignored.split(b"\0"):
        if path:
            errors.append(f"Tracked path matches .gitignore: {os.fsdecode(path)!r}")

    # A clean checkout may not have downloaded the VS Code sources yet.
    # Verify the staged gitlink and declaration, not the local directory.
    entry = git("ls-files", "--stage", "-z", "--", "vendor/vscode")
    link = re.fullmatch(rb"160000 ([0-9a-f]+) 0\tvendor/vscode\0", entry)
    if not link:
        errors.append("Keep vendor/vscode as a pinned Git submodule.")
    try:
        source = json.loads(git("show", ":desktop/vscode-workbench-source.json"))
        config = ("config", "--blob", ":.gitmodules", "--get")
        path = git(*config, "submodule.vendor/vscode.path").strip()
        url = git(*config, "submodule.vendor/vscode.url").strip()
        if not isinstance(source, dict):
            errors.append("Expected a JSON object in desktop/vscode-workbench-source.json.")
        else:
            if path != b"vendor/vscode" or not url or url.decode() != source.get("repository"):
                errors.append("Match .gitmodules to the VS Code source path and repository.")
            if link and link[1].decode() != source.get("commit"):
                errors.append("Match vendor/vscode to the commit in desktop/vscode-workbench-source.json.")
    except (subprocess.CalledProcessError, ValueError):
        errors.append("Missing or invalid staged VS Code source manifest or .gitmodules configuration.")

    if errors:
        for error in errors:
            print(error, file=sys.stderr)
        return 1
    print("[OK] Repository layout, ignored paths and VS Code submodule checked.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
