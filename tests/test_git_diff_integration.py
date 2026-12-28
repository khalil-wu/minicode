from __future__ import annotations

import asyncio
import subprocess
import sys
from pathlib import Path

import pytest

from backend.diff.git_integration import GitCommandError, get_uncommitted_diff, get_working_tree_diff, is_git_worktree
from backend.diff.git_integration import get_staged_diff, get_untracked_files, stage_file, unstage_all, unstage_file
from backend.services.workspace_api_service import workspace_git_diff_payload, workspace_git_status_payload, workspace_git_worktree_payload
from backend.workspace.worktree import WorktreeManager


@pytest.fixture(autouse=True)
def run_real_git_without_platform_sandbox(monkeypatch, tmp_path):
    """Test Git semantics with real Git; sandbox authority has its own suite."""
    from backend.runtime_env import sanitized_git_env

    def isolated_git_env(directory):
        env = sanitized_git_env(directory)
        env["GIT_CEILING_DIRECTORIES"] = str(tmp_path.parent)
        return env

    monkeypatch.setattr("backend.diff.git_integration.sanitized_git_env", isolated_git_env)
    monkeypatch.setattr("backend.services.workspace_api_service.sanitized_git_env", isolated_git_env)

    async def run(argv, *, root, cwd=None, timeout=None, **_kwargs):
        directory = cwd or root
        return await asyncio.to_thread(
            subprocess.run, argv, cwd=directory, env=isolated_git_env(directory),
            capture_output=True, timeout=timeout,
        )

    monkeypatch.setattr("backend.tools.git_support._run_git", run)
    return run


def test_git_diff_uses_supported_safety_flags_and_returns_changes(tmp_path) -> None:
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=tmp_path, check=True)
    subprocess.run(["git", "config", "user.name", "MiniCode test"], cwd=tmp_path, check=True)
    file_path = tmp_path / "tracked.txt"
    file_path.write_text("before\n", encoding="utf-8")
    subprocess.run(["git", "add", "tracked.txt"], cwd=tmp_path, check=True)
    subprocess.run(["git", "commit", "-qm", "initial"], cwd=tmp_path, check=True)
    file_path.write_text("before\nafter\n", encoding="utf-8")

    result = asyncio.run(get_working_tree_diff(str(tmp_path)))

    assert result.files
    assert result.raw
    assert result.files[0].path == "tracked.txt"
    assert result.total_additions == 1


def test_git_diff_failure_is_structured_and_not_an_empty_success(tmp_path) -> None:
    with pytest.raises(GitCommandError) as caught:
        asyncio.run(get_working_tree_diff(str(tmp_path)))

    error = caught.value
    assert error.exit_code != 0
    assert error.stderr
    assert "git diff" in str(error)


def _init_repo(tmp_path) -> None:
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=tmp_path, check=True)
    subprocess.run(["git", "config", "user.name", "MiniCode test"], cwd=tmp_path, check=True)


def test_git_diff_tool_hides_denied_files_but_keeps_renegated_ones(
    tmp_path, monkeypatch, run_real_git_without_platform_sandbox,
) -> None:
    """A denylist negation must not be swallowed by a broader deny pattern.

    The default denylist denies ``.env.*`` and then re-allows ``.env.example``.
    Translating the raw patterns into git pathspecs lost the negation, so a
    tracked ``.env.example`` change was silently missing from every bare
    git_diff while the permission checker considered it readable.
    """

    from backend.config import PermissionSettings
    from backend.permissions.checker import PermissionChecker
    from backend.tools.git_tools import GitDiffTool
    from backend.sandbox import SandboxPolicy

    monkeypatch.setattr("backend.tools.git_tools._run_git", run_real_git_without_platform_sandbox)
    _init_repo(tmp_path)
    for name in (".env", ".env.example", "keep.txt"):
        (tmp_path / name).write_text("before\n", encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=tmp_path, check=True)
    subprocess.run(["git", "commit", "-qm", "initial"], cwd=tmp_path, check=True)
    for name in (".env", ".env.example", "keep.txt"):
        (tmp_path / name).write_text("before\nafter\n", encoding="utf-8")

    checker = PermissionChecker(PermissionSettings())
    assert checker.is_path_allowed(".env.example", context=None) is True
    assert checker.is_path_allowed(".env", context=None) is False

    class _Ctx:
        workspace_root = tmp_path
        permission = None
        permission_checker = checker
        sandbox_policy = SandboxPolicy(workspace_root=tmp_path, readable_roots=(tmp_path,))
        cancel_event = None

    result = asyncio.run(GitDiffTool().execute({}, context=_Ctx()))

    assert not result.is_error
    assert "diff --git a/.env.example" in result.content
    assert "diff --git a/keep.txt" in result.content
    assert "diff --git a/.env\n" not in result.content
    assert "diff --git a/.env " not in result.content


def _git(root: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=root, check=True, capture_output=True, text=True, encoding="utf-8",
    ).stdout


@pytest.fixture
def audit_repo(tmp_path: Path) -> Path:
    root = tmp_path / "repo"
    root.mkdir()
    _init_repo(root)
    _git(root, "config", "commit.gpgsign", "false")
    for name in ("plain.txt", "报告 文档.txt", "wild[1].txt", "wild1.txt", "old name.txt"):
        (root / name).write_text("before\n", encoding="utf-8")
    _git(root, "add", "--all")
    _git(root, "commit", "-qm", "initial")
    return root


def test_workspace_status_preserves_unicode_and_rename_destinations(audit_repo: Path) -> None:
    (audit_repo / "报告 文档.txt").write_text("updated\n", encoding="utf-8")
    _git(audit_repo, "mv", "old name.txt", "new name.txt")
    (audit_repo / "新文件夹").mkdir()
    (audit_repo / "新文件夹" / "file.txt").write_text("new\n", encoding="utf-8")

    result = workspace_git_status_payload(audit_repo)

    assert result["modified"] == ["报告 文档.txt"]
    assert result["staged"] == ["new name.txt"]
    assert result["untracked"] == ["新文件夹/file.txt"]
    assert "error" not in result


def test_workspace_git_reads_report_plain_folders_as_not_using_git(tmp_path: Path) -> None:
    result = workspace_git_status_payload(tmp_path)
    diff = workspace_git_diff_payload(tmp_path, "")
    worktree = workspace_git_worktree_payload(tmp_path)

    for payload in (result, diff, worktree):
        assert payload["is_git_repo"] is False
        assert "error" not in payload
    assert result["modified"] == result["staged"] == result["untracked"] == []
    assert diff["diff"] == ""
    assert worktree["worktrees"] == []


def _diff_session(root: Path):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    return SimpleNamespace(
        active_conversation_id="git-owner",
        session_lifecycle=SimpleNamespace(workspace_root=root, current_workspace_root=lambda: root),
        resolve_requested_workspace=lambda _requested: root,
        send_event=AsyncMock(),
    )


def _trust_workspace(monkeypatch, workspace: Path) -> None:
    import json

    trust_file = workspace.parent / f".trusted-{workspace.name}.json"
    trust_file.write_text(json.dumps([str(workspace.resolve())]), encoding="utf-8")
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", trust_file)


def test_automatic_git_diff_reads_skip_plain_folders_without_command_errors(tmp_path: Path, monkeypatch) -> None:
    from backend.diff import git_integration
    from backend.ws.handlers.diff import handle_diff_git_working_tree, handle_diff_git_staged

    _trust_workspace(monkeypatch, tmp_path)
    session = _diff_session(tmp_path)
    commands = []
    run_git = git_integration._run_git

    async def record(root, *args):
        commands.append(args)
        return await run_git(root, *args)

    monkeypatch.setattr(git_integration, "_run_git", record)

    async def scenario():
        await handle_diff_git_working_tree(session, {"request_id": "working-query"})
        await handle_diff_git_staged(session, {"request_id": "staged-query"})

    asyncio.run(scenario())
    events = [call.args[0] for call in session.send_event.await_args_list]
    assert [event.type for event in events] == ["diff.git_working_tree", "diff.git_staged"]
    assert commands == [("rev-parse", "--is-inside-work-tree")] * 2
    for event, request_id in zip(events, ("working-query", "staged-query"), strict=True):
        assert event.data["is_git_repo"] is False
        assert event.data["files"] == []
        assert event.data["conversation_id"] == "git-owner"
        assert event.data["workspace_root"] == str(tmp_path)
        assert event.data["request_id"] == request_id
    assert events[0].data["untracked"] == []


@pytest.mark.parametrize("kind", ["repository", "subdirectory", "linked-worktree"])
def test_git_worktree_detection_uses_git_discovery(audit_repo: Path, tmp_path: Path, kind: str) -> None:
    root = audit_repo
    if kind == "subdirectory":
        root = audit_repo / "nested"
        root.mkdir()
    elif kind == "linked-worktree":
        root = tmp_path / "linked"
        _git(audit_repo, "worktree", "add", "-b", "discovery-linked", str(root))

    assert asyncio.run(is_git_worktree(str(root))) is True


@pytest.mark.parametrize("kind", ["repository-error", "missing-git"])
def test_automatic_git_diff_reads_still_report_real_failures(tmp_path: Path, monkeypatch, kind: str) -> None:
    from backend.diff import git_integration
    from backend.ws.handlers.diff import handle_diff_git_working_tree, handle_diff_git_staged

    failure = GitCommandError(("rev-parse", "--is-inside-work-tree"), 128, "fatal: detected dubious ownership in repository")
    if kind == "missing-git":
        failure = FileNotFoundError("Git executable is missing")

    async def fail(_root, *_args):
        raise failure

    monkeypatch.setattr(git_integration, "_run_git", fail)
    _trust_workspace(monkeypatch, tmp_path)
    session = _diff_session(tmp_path)

    async def scenario():
        await handle_diff_git_working_tree(session, {})
        await handle_diff_git_staged(session, {})

    asyncio.run(scenario())
    events = [call.args[0] for call in session.send_event.await_args_list]
    assert len(events) == 2
    for event in events:
        assert event.type == "command.result"
        assert event.data["level"] == "error"
        assert str(failure) in event.data["message"]
        assert event.data["data"]["error_type"] == "git_command"


def test_broken_git_metadata_remains_an_error(tmp_path: Path) -> None:
    (tmp_path / ".git").write_text("gitdir: missing-metadata\n", encoding="utf-8")

    with pytest.raises(GitCommandError):
        asyncio.run(is_git_worktree(str(tmp_path)))
    for payload in (
        workspace_git_status_payload(tmp_path),
        workspace_git_diff_payload(tmp_path, ""),
        workspace_git_worktree_payload(tmp_path),
    ):
        assert payload["error"]
        assert payload.get("is_git_repo") is not False


def test_workspace_diff_uses_literal_pathspecs(audit_repo: Path) -> None:
    (audit_repo / "wild[1].txt").write_text("selected file\n", encoding="utf-8")
    (audit_repo / "wild1.txt").write_text("other file\n", encoding="utf-8")

    result = workspace_git_diff_payload(audit_repo, "wild[1].txt")

    assert "+selected file" in result["diff"]
    assert "+other file" not in result["diff"]
    assert "error" not in result


def test_workspace_diff_includes_untracked_files(audit_repo: Path) -> None:
    (audit_repo / "未跟踪.txt").write_text("new content\n", encoding="utf-8")

    selected = workspace_git_diff_payload(audit_repo, "未跟踪.txt")
    combined = workspace_git_diff_payload(audit_repo, "")

    assert "+new content" in selected["diff"]
    assert "+new content" in combined["diff"]
    assert asyncio.run(get_untracked_files(str(audit_repo))) == ["未跟踪.txt"]


def test_git_panels_keep_subdirectory_paths_scoped_and_actionable(audit_repo: Path) -> None:
    nested = audit_repo / "package"
    nested.mkdir()
    name = "工作 文件.txt"
    (nested / name).write_text("before\n", encoding="utf-8")
    _git(audit_repo, "add", "--all")
    _git(audit_repo, "commit", "-qm", "nested fixture")
    (nested / name).write_text("inside change\n", encoding="utf-8")
    (audit_repo / "plain.txt").write_text("outside change\n", encoding="utf-8")
    (nested / "new.txt").write_text("inside untracked\n", encoding="utf-8")
    (audit_repo / "outside-new.txt").write_text("outside untracked\n", encoding="utf-8")

    status = workspace_git_status_payload(nested)
    assert status["modified"] == [name]
    assert status["untracked"] == ["new.txt"]
    diff = asyncio.run(get_working_tree_diff(str(nested)))
    assert [file.path for file in diff.files] == [name]
    combined = workspace_git_diff_payload(nested, "")["diff"]
    assert "+inside change" in combined and "+inside untracked" in combined
    assert "outside" not in combined

    assert asyncio.run(stage_file(str(nested), diff.files[0].path)) is True
    assert [file.path for file in asyncio.run(get_staged_diff(str(nested))).files] == [name]
    assert workspace_git_status_payload(nested)["staged"] == [name]
    assert asyncio.run(unstage_file(str(nested), name)) is True
    assert workspace_git_status_payload(nested)["modified"] == [name]


def test_workspace_diff_and_unstage_work_before_the_first_commit(tmp_path: Path) -> None:
    root = tmp_path / "unborn"
    root.mkdir()
    _init_repo(root)
    (root / "first.txt").write_text("staged\n", encoding="utf-8")
    _git(root, "add", "first.txt")
    (root / "first.txt").write_text("latest working content\n", encoding="utf-8")

    result = workspace_git_diff_payload(root, "first.txt")

    assert "+latest working content" in result["diff"]
    assert "error" not in result
    assert workspace_git_status_payload(root)["branch"] == _git(root, "branch", "--show-current").strip()
    assert asyncio.run(unstage_file(str(root), "first.txt")) is True
    assert _git(root, "ls-files") == ""
    assert (root / "first.txt").read_text(encoding="utf-8") == "latest working content\n"
    _git(root, "add", "first.txt")
    assert asyncio.run(unstage_all(str(root))) is True
    assert _git(root, "ls-files") == ""


def test_diff_reads_do_not_invoke_configured_external_helpers(audit_repo: Path, tmp_path: Path) -> None:
    marker = tmp_path / "external-called"
    helper = tmp_path / "external.py"
    helper.write_text(f"from pathlib import Path\nPath({str(marker)!r}).write_text('called')\n", encoding="utf-8")
    _git(audit_repo, "config", "diff.external", f'"{sys.executable}" "{helper}"')
    (audit_repo / "plain.txt").write_text("updated\n", encoding="utf-8")

    rest = workspace_git_diff_payload(audit_repo, "plain.txt")
    streamed = asyncio.run(get_working_tree_diff(str(audit_repo)))

    assert "+updated" in rest["diff"]
    assert "+updated" in streamed.raw
    assert not marker.exists()


def test_structured_diff_keeps_unicode_and_renamed_paths(audit_repo: Path) -> None:
    (audit_repo / "报告 文档.txt").write_text("updated\n", encoding="utf-8")
    _git(audit_repo, "mv", "old name.txt", "已重命名 文档.txt")

    working = asyncio.run(get_working_tree_diff(str(audit_repo)))
    staged = asyncio.run(get_staged_diff(str(audit_repo)))

    assert [item.path for item in working.files] == ["报告 文档.txt"]
    assert [item.path for item in staged.files] == ["已重命名 文档.txt"]
    assert working.total_additions == 1
    assert working.total_deletions == 1
    assert working.raw.startswith("diff --git ")


@pytest.mark.parametrize("reader, staged", [
    (get_working_tree_diff, False),
    (get_staged_diff, True),
    (get_uncommitted_diff, False),
])
@pytest.mark.parametrize("binary", [False, True])
@pytest.mark.parametrize("summary_only", [False, True])
def test_structured_diff_hides_an_entirely_whitespace_only_change(
    audit_repo: Path, reader, staged: bool, binary: bool, summary_only: bool,
) -> None:
    (audit_repo / "plain.txt").write_text(" before  \n", encoding="utf-8")
    if staged:
        _git(audit_repo, "add", "plain.txt")

    shown = asyncio.run(reader(str(audit_repo), hide_whitespace=False, binary=binary, summary_only=summary_only))
    assert [item.path for item in shown.files] == ["plain.txt"]
    assert shown.total_additions == shown.total_deletions == 1
    if not summary_only:
        assert "+ before  \n" in shown.files[0].patch

    hidden = asyncio.run(reader(str(audit_repo), hide_whitespace=True, binary=binary, summary_only=summary_only))
    assert hidden.files == []
    assert hidden.total_additions == hidden.total_deletions == 0
    assert hidden.raw == ""
    assert (audit_repo / "plain.txt").read_text(encoding="utf-8") == " before  \n"


@pytest.mark.parametrize("binary", [False, True])
def test_structured_diff_whitespace_filter_preserves_real_edits_and_renames(audit_repo: Path, binary: bool) -> None:
    (audit_repo / "plain.txt").write_text("real change\n", encoding="utf-8")
    (audit_repo / "wild1.txt").write_text(" before  \n", encoding="utf-8")
    _git(audit_repo, "mv", "old name.txt", "已重命名 文档.txt")

    result = asyncio.run(get_uncommitted_diff(str(audit_repo), hide_whitespace=True, binary=binary))

    files = {item.path: item for item in result.files}
    assert set(files) == {"plain.txt", "已重命名 文档.txt"}
    assert "+real change\n" in files["plain.txt"].patch
    assert files["已重命名 文档.txt"].status == "R"
    assert files["已重命名 文档.txt"].old_path == "old name.txt"
    assert "rename from old name.txt" in files["已重命名 文档.txt"].patch
    assert result.total_additions == result.total_deletions == 1


def test_structured_diff_does_not_accept_malformed_metadata_as_empty() -> None:
    from backend.diff.git_integration import _parse_diff_output

    with pytest.raises(ValueError):
        _parse_diff_output("invalid metadata\0", hide_whitespace=True)


def test_staging_and_unstaging_only_affect_the_selected_literal_filename(audit_repo: Path) -> None:
    for name in ("wild[1].txt", "wild1.txt"):
        (audit_repo / name).write_text("updated\n", encoding="utf-8")

    assert asyncio.run(stage_file(str(audit_repo), "wild[1].txt")) is True
    assert _git(audit_repo, "diff", "--cached", "--name-only", "-z").split("\0") == ["wild[1].txt", ""]
    _git(audit_repo, "add", "wild1.txt")
    assert asyncio.run(unstage_file(str(audit_repo), "wild[1].txt")) is True
    assert _git(audit_repo, "diff", "--cached", "--name-only", "-z").split("\0") == ["wild1.txt", ""]


def test_structured_diff_preserves_conflicted_files(audit_repo: Path) -> None:
    branch = _git(audit_repo, "branch", "--show-current").strip()
    _git(audit_repo, "checkout", "-qb", "conflict-side")
    (audit_repo / "plain.txt").write_text("side version\n", encoding="utf-8")
    _git(audit_repo, "commit", "-qam", "side")
    _git(audit_repo, "checkout", "-q", branch)
    (audit_repo / "plain.txt").write_text("main version\n", encoding="utf-8")
    _git(audit_repo, "commit", "-qam", "main")
    merged = subprocess.run(["git", "merge", "conflict-side"], cwd=audit_repo, capture_output=True)
    assert merged.returncode == 1

    result = asyncio.run(get_working_tree_diff(str(audit_repo)))
    staged = asyncio.run(get_staged_diff(str(audit_repo)))

    assert [item.path for item in result.files] == ["plain.txt"]
    assert "<<<<<<<" in result.files[0].patch
    assert [item.path for item in staged.files] == ["plain.txt"]
    assert staged.files[0].patch == "* Unmerged path plain.txt\n"

    # Resolving the content without staging it still leaves an unmerged entry.
    (audit_repo / "plain.txt").write_text("main version\n", encoding="utf-8")
    (audit_repo / "wild1.txt").write_text("ordinary change\n", encoding="utf-8")
    resolved = asyncio.run(get_working_tree_diff(str(audit_repo)))
    by_path = {item.path: item.patch for item in resolved.files}
    assert by_path["plain.txt"] == "* Unmerged path plain.txt\n"
    assert "+ordinary change" in by_path["wild1.txt"]
    assert "Unmerged" not in by_path["wild1.txt"]


def test_structured_diff_groups_both_halves_of_a_file_type_change(audit_repo: Path) -> None:
    blob = subprocess.run(
        ["git", "hash-object", "-w", "--stdin"], cwd=audit_repo,
        input="link-target", capture_output=True, text=True, check=True,
    ).stdout.strip()
    _git(audit_repo, "update-index", "--cacheinfo", f"120000,{blob},报告 文档.txt")
    (audit_repo / "wild1.txt").write_text("ordinary change\n", encoding="utf-8")
    _git(audit_repo, "add", "wild1.txt")

    result = asyncio.run(get_staged_diff(str(audit_repo)))

    by_path = {item.path: item for item in result.files}
    assert set(by_path) == {"报告 文档.txt", "wild1.txt"}
    changed = by_path["报告 文档.txt"]
    assert "-before" in changed.patch
    assert "+link-target" in changed.patch
    assert changed.additions == changed.deletions == 1
    assert "+ordinary change" in by_path["wild1.txt"].patch


def test_worktree_listing_preserves_unicode_directory_names(audit_repo: Path, tmp_path: Path) -> None:
    target = tmp_path / "linked 工作区"
    _git(audit_repo, "worktree", "add", "-b", "audit-linked", str(target))

    entries = WorktreeManager(audit_repo).list_worktrees()

    assert target.resolve() in {entry.path.resolve() for entry in entries}
