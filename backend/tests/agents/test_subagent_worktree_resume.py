from __future__ import annotations

import subprocess

from backend.agent import worktree


def git(path, *args):
    return subprocess.run(["git", *args], cwd=path, check=True, capture_output=True, text=True, encoding="utf-8").stdout.strip()


def test_worktree_uses_requested_checkout_and_resume_preserves_original_head(tmp_path, monkeypatch):
    root = tmp_path / "repo"
    root.mkdir()
    git(root, "init", "-q")
    git(root, "config", "user.name", "Regression Fixture")
    git(root, "config", "user.email", "fixture@local.invalid")
    (root / "version.txt").write_text("MAIN", encoding="utf-8")
    git(root, "add", "version.txt")
    git(root, "commit", "-qm", "main")
    alternate = tmp_path / "alternate"
    git(root, "worktree", "add", "-qb", "alternate", str(alternate))
    (alternate / "version.txt").write_text("ALTERNATE", encoding="utf-8")
    git(alternate, "commit", "-qam", "alternate")
    child, error = worktree.create_agent_worktree("fixture-child", alternate)
    assert child is not None, error
    assert (child.worktree_path / "version.txt").read_text(encoding="utf-8") == "ALTERNATE"
    original_head = child.head_commit
    (child.worktree_path / "version.txt").write_text("CHILD", encoding="utf-8")
    git(child.worktree_path, "commit", "-qam", "child")
    resumed = worktree.resume_agent_worktree(child.worktree_path, expected_repo_root=alternate, expected_subagent_id="fixture-child",
        expected_worktree_branch=child.temporary_branch, expected_head_commit=original_head)
    assert resumed.head_commit == original_head
    assert worktree.has_worktree_changes(resumed)
    monkeypatch.setattr(worktree, "_ACTIVE_WORKTREE_PATHS", set())
    monkeypatch.setattr(worktree, "_STALE_SWEEP_DONE", set())
    worktree.cleanup_stale_worktrees(root)
    assert child.worktree_path.is_dir()
