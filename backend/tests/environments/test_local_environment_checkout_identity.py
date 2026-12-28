from pathlib import Path
import subprocess

import pytest

from backend.services import local_environment_settings as settings
from backend.tests.environments.test_local_environments_chain import repository


@pytest.mark.parametrize("marker_kind", ["invalid-directory", "broken-gitdir"])
def test_invalid_git_marker_keeps_requested_nonrepository_root(tmp_path: Path, marker_kind):
    container = tmp_path / "container"
    project = container / "project"
    project.mkdir(parents=True)
    marker = container / ".git"
    if marker_kind == "invalid-directory":
        marker.mkdir()
    else:
        marker.write_text("gitdir: " + str(container / "missing-git-directory") + "\n", encoding="utf-8")
    assert subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=project, capture_output=True).returncode != 0
    assert settings.source_checkout_root(project) == project


def test_real_linked_worktree_keeps_its_own_checkout_root(tmp_path: Path):
    root = repository(tmp_path / "repo")
    worktree = tmp_path / "linked"
    subprocess.run(["git", "worktree", "add", "--detach", str(worktree)], cwd=root, check=True, capture_output=True)
    nested = worktree / "packages" / "web"
    nested.mkdir(parents=True)
    assert (worktree / ".git").is_file()
    assert settings.source_checkout_root(nested) == worktree
