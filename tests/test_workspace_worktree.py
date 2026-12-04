from pathlib import Path
import asyncio
import subprocess
from unittest.mock import ANY, patch
import pytest

from backend.agent.run_context import RunContext
from backend.hooks.manager import HookEvent, HookResult
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services.local_environment_settings import select_environment
from backend.tools import worktree_tools
from backend.tools.worktree_tools import CreateWorktreeTool, RemoveWorktreeTool
from backend.workspace.worktree import WorktreeInfo, WorktreeManager, summarize_worktree_status


@pytest.mark.parametrize("linked", [False, True])
def test_subdirectory_uses_its_owning_checkout_for_status(tmp_path: Path, linked: bool) -> None:
    main = tmp_path / "repo"
    main.mkdir()
    (main / ".git").mkdir()
    child = main / ".minicode" / "worktrees" / "feature"
    child.mkdir(parents=True)
    (child / ".git").write_text("gitdir: ../../../.git/worktrees/feature", encoding="utf-8")
    worktrees = [
        WorktreeInfo(main, "main", "abc", False, False),
        WorktreeInfo(child, "feature", "def", False, False),
    ]
    checkout = child if linked else main
    nested = checkout / "src" / "nested"
    nested.mkdir(parents=True)

    status = summarize_worktree_status(nested, worktrees)

    assert status.is_worktree is linked
    assert status.current_path == checkout.resolve()
    assert status.current_branch == ("feature" if linked else "main")


def test_nested_workspace_cannot_offer_removal_of_its_active_worktree(tmp_path: Path, monkeypatch) -> None:
    from backend.services.workspace_api_service import workspace_git_worktree_payload

    main = tmp_path / "repo"
    main.mkdir()
    (main / ".git").mkdir()
    child = main / ".minicode" / "worktrees" / "feature"
    nested = child / "src"
    nested.mkdir(parents=True)
    entries = [WorktreeInfo(main, "main", "abc", False, False), WorktreeInfo(child, "feature", "def", False, False)]
    monkeypatch.setattr(WorktreeManager, "_is_git_repo", lambda self: True)
    monkeypatch.setattr(WorktreeManager, "list_worktrees", lambda self: entries)
    monkeypatch.setattr("backend.services.workspace_api_service.resolve_git_common_dir", lambda root, **kwargs: main / ".git")

    payload = workspace_git_worktree_payload(nested)

    current = next(entry for entry in payload["worktrees"] if entry["is_current"])
    assert current["path"] == str(child.resolve())
    assert current["can_remove"] is False


def test_summarize_worktree_status_detects_linked_worktree(tmp_path: Path) -> None:
    main_repo = tmp_path / "repo"
    linked_worktree = tmp_path / "repo-feature"
    main_repo.mkdir()
    linked_worktree.mkdir()
    (main_repo / ".git").mkdir()
    (linked_worktree / ".git").write_text("gitdir: ../repo/.git/worktrees/repo-feature", encoding="utf-8")

    status = summarize_worktree_status(
        linked_worktree,
        [
          WorktreeInfo(
              path=main_repo,
              branch="main",
              commit="1234567890abcdef",
              is_bare=False,
              is_detached=False,
          ),
          WorktreeInfo(
              path=linked_worktree,
              branch="feature/runtime-ui",
              commit="abcdef1234567890",
              is_bare=False,
              is_detached=False,
          ),
        ],
    )

    assert status.is_worktree is True
    assert status.main_repo_path == main_repo.resolve()
    assert status.current_path == linked_worktree.resolve()
    assert status.current_branch == "feature/runtime-ui"
    assert status.worktree_count == 2


def test_summarize_worktree_status_marks_primary_checkout_as_non_worktree(tmp_path: Path) -> None:
    main_repo = tmp_path / "repo"
    main_repo.mkdir()
    (main_repo / ".git").mkdir()

    status = summarize_worktree_status(
        main_repo,
        [
          WorktreeInfo(
              path=main_repo,
              branch="main",
              commit="1234567890abcdef",
              is_bare=False,
              is_detached=False,
          ),
        ],
    )

    assert status.is_worktree is False
    assert status.main_repo_path == main_repo.resolve()
    assert status.current_path == main_repo.resolve()
    assert status.current_branch == "main"
    assert status.worktree_count == 1


def test_worktree_manager_create_and_remove_use_isolated_branch_commands(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    select_environment(repo, "")
    target = tmp_path / "repo" / ".minicode" / "worktrees" / "conv_123"
    with patch.object(WorktreeManager, "_is_git_repo", return_value=True):
        manager = WorktreeManager(repo)

    from backend.runtime_env import worktree_safe_git_prefix

    safe_prefix = list(worktree_safe_git_prefix())
    with patch("backend.workspace.worktree.subprocess.run") as run:
        run.return_value.stdout = ""
        assert manager.create_worktree(target, branch="minicode/conv_123", new_branch=True) is True
        run.assert_called_with(
            [*safe_prefix, "worktree", "add", "-b", "minicode/conv_123", "--end-of-options", str(target.resolve())],
            stdin=subprocess.DEVNULL,
            cwd=repo.resolve(),
            env=ANY,
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
            timeout=ANY,
        )

    with patch("backend.workspace.worktree.subprocess.run") as run, patch.object(
        manager, "list_worktrees", return_value=[WorktreeInfo(repo.resolve(), "main", "abc", False, False)],
    ):
        run.return_value.stdout = ""
        assert manager.remove_worktree(target, force=True) is True
        run.assert_called_with(
            [*safe_prefix, "worktree", "remove", "--force", str(target.resolve())],
            stdin=subprocess.DEVNULL,
            cwd=repo.resolve(),
            env=ANY,
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
            timeout=ANY,
        )


def test_hook_owned_worktree_works_without_git_and_routes_remove_back_to_hook(monkeypatch, tmp_path: Path) -> None:
    created_path = (tmp_path / "hook-worktree").resolve()
    calls: list[tuple[str, dict[str, str]]] = []

    class _HookManager:
        def has_hooks(self, event):
            return event in {HookEvent.WORKTREE_CREATE, HookEvent.WORKTREE_REMOVE}

        async def run_worktree_create(self, **kwargs):
            calls.append(("create", dict(kwargs)))
            return HookResult(worktree_path=str(created_path))

        async def run_worktree_remove(self, **kwargs):
            calls.append(("remove", dict(kwargs)))
            return HookResult()

    worktree_tools._HOOK_CREATED_WORKTREES.clear()
    context = ToolExecutionContext(
        permission=PermissionContext(workspace_root=tmp_path),
        workspace_root=tmp_path,
        run_context=RunContext(hook_manager=_HookManager()),
    )

    async def run() -> None:
        created = await CreateWorktreeTool().execute(
            {"path": "requested-name", "branch": "feature-x"},
            context=context,
        )
        assert created.is_error is False
        assert str(created_path) in created.content

        removed = await RemoveWorktreeTool().execute(
            {"path": str(created_path)},
            context=context,
        )
        assert removed.is_error is False

    asyncio.run(run())
    assert [name for name, _ in calls] == ["create", "remove"]
    assert calls[0][1]["branch"] == "feature-x"
    assert calls[1][1]["path"] == str(created_path)
    assert str(created_path) not in worktree_tools._HOOK_CREATED_WORKTREES
