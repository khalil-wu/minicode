from __future__ import annotations

import subprocess
from pathlib import Path


def init_git_repo(repo_dir: Path) -> None:
    repo_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=repo_dir, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.email", "parity-test@example.com"], cwd=repo_dir, check=True)
    subprocess.run(["git", "config", "user.name", "Parity Test"], cwd=repo_dir, check=True)
    (repo_dir / "README.md").write_text("initial content\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=repo_dir, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=repo_dir, check=True, capture_output=True)
