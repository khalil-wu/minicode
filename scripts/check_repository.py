"""Check MiniCode's Git index without installing packages or fetching submodules."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def git(*args: str) -> bytes:
    return subprocess.check_output(["git", "--no-optional-locks", *args], cwd=ROOT)


def main() -> int:
    # Limit the check to repository rules. A contributor's global excludes and
    # .git/info/exclude must not change which files pass CI.
    ignored = git("ls-files", "--cached", "--ignored", "--exclude-per-directory=.gitignore", "-z")
    errors = []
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
    print("[OK] No ignored files are tracked. The VS Code submodule is pinned.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
