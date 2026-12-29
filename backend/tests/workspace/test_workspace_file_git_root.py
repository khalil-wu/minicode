"""Actual Files Git reads retain their execution owner while selecting another directory."""
from __future__ import annotations

from contextlib import asynccontextmanager
from dataclasses import replace
from pathlib import Path
import subprocess

from fastapi import HTTPException
import pytest
import pytest_asyncio

from backend.agent.environment_selection import TurnEnvironmentRequest, TurnEnvironmentSelection
from backend.sandbox.policy import (FileSystemAccessMode, FileSystemPath, FileSystemSandboxEntry,
    FileSystemSandboxPolicy, FileSystemSpecialPath, PermissionProfile)
from backend.services.workspace_api_service import capture_workspace_execution, resolve_workspace_git_root
from backend.tests.executor.test_executor_editor_api import editor_server, executor_host
from backend.workspace.trust import trust_created_task_directory


def git(root: Path, *arguments: str) -> str:
    return subprocess.run(["git", "-C", str(root), *arguments], check=True,
        capture_output=True, text=True).stdout.strip()


def repository(root: Path, branch: str, baseline: bytes, saved: bytes) -> str:
    root.mkdir(exist_ok=True)
    git(root, "init", f"--initial-branch={branch}")
    git(root, "config", "user.name", "Files owner fixture")
    git(root, "config", "user.email", "files-owner@example.invalid")
    (root / "same.txt").write_bytes(baseline)
    git(root, "add", "same.txt")
    git(root, "commit", "-m", "Saved comparison baseline")
    head = git(root, "rev-parse", "HEAD")
    (root / "same.txt").write_bytes(saved)
    trust_created_task_directory(root)
    return head


@pytest_asyncio.fixture
async def git_root_server(editor_server, monkeypatch):
    server = editor_server
    server.original_bytes = (server.host.workspace / "same.txt").read_bytes()
    server.controller_bytes = (server.view / "same.txt").read_bytes()
    repository(server.host.workspace, "execution-only", server.original_bytes, server.original_bytes)
    repository(server.view, "controller-only", server.controller_bytes, server.controller_bytes)
    server.selected = server.host.workspace.parent / "outside Git 用户 #%"
    server.baseline, server.saved = b"selected committed baseline\n", "selected saved 实际 bytes\r\n".encode()
    server.selected_head = repository(server.selected, "selected-only", server.baseline, server.saved)
    if server.host.kind == "source":
        # Local picker trust cannot select another directory for a peer.
        # Attach both roots while preserving the original execution cwd.
        cwd = server.host.workspace.as_uri()
        environment = server.host.environments.primary().selection.environment_id
        await server.host.owner.update_selections((TurnEnvironmentSelection.from_request(
            TurnEnvironmentRequest(environment, cwd, (cwd, server.selected.as_uri())),
        ),))
    server.git_starts, server.git_processes = [], []
    process_api = server.host.environments.primary().environment.process
    original_start = process_api.start

    async def observed_start(argv, cwd, **kwargs):
        process = await original_start(argv, cwd, **kwargs)
        if argv[0] == "git":
            server.git_starts.append((argv, cwd, kwargs))
            server.git_processes.append(process)
        return process

    monkeypatch.setattr(process_api, "start", observed_start)
    yield server
    assert all(process.closed for process in server.git_processes)
    assert (server.host.workspace / "same.txt").read_bytes() == server.original_bytes
    assert (server.view / "same.txt").read_bytes() == server.controller_bytes


@pytest.mark.asyncio
async def test_actual_files_git_status_branches_diff_and_selected_contents_read_the_chosen_repo(git_root_server):
    server = git_root_server
    selected = {**server.params, "path": server.selected.as_uri()}
    status = await server.client.get("/api/workspace/git/status", params=selected)
    assert status.status_code == 200, status.text
    assert status.json()["branch"] == "selected-only" and status.json()["modified"] == ["same.txt"]
    # A relative explicit root resolves from the captured execution cwd, rather than controller-view.
    relative = {**server.params, "path": "../" + server.selected.name}
    branches = await server.client.get("/api/workspace/git/branches", params=relative)
    assert branches.status_code == 200, branches.text
    assert branches.json()["current_branch"] == "selected-only"
    assert branches.json()["branches"] == ["selected-only"]
    ordinary = await server.client.get("/api/workspace/git/diff", params={**selected, "file": "same.txt"})
    assert ordinary.status_code == 200 and "selected saved 实际 bytes" in ordinary.json()["diff"], ordinary.text
    structured = await server.client.get("/api/workspace/git/diff", params={**selected, "source": "uncommitted"})
    assert structured.status_code == 200, structured.text
    assert structured.json()["is_git_repo"] and [row["path"] for row in structured.json()["files"]] == ["same.txt"]
    assert "selected committed baseline" in structured.json()["diff"]
    preview = await server.client.get("/api/workspace/git/file", params={**selected, "file": "same.txt",
        "source": "uncommitted", "side": "old", "format": "preview"})
    assert preview.status_code == 200 and preview.json()["content"] == server.baseline.decode(), preview.text
    raw = await server.client.get("/api/workspace/git/file", params={**selected, "file": "same.txt",
        "source": "uncommitted", "side": "new", "format": "raw"})
    assert raw.status_code == 200 and raw.content == server.saved, raw.text
    assert raw.headers["cache-control"] == "no-cache"
    for payload in (status.json(), branches.json(), structured.json(), preview.json()):
        assert payload["environment_id"] == server.params["environment_id"]
        assert payload["conversation_id"] == server.params["conversation_id"]
        assert payload["session_id"] == server.params["session_id"]
    assert preview.json()["path_uri"] == (server.selected / "same.txt").as_uri()
    assert server.git_starts and all(cwd == server.selected.as_uri() for _, cwd, _ in server.git_starts)
    assert all(kwargs["sandbox"] is None for _, _, kwargs in server.git_starts)
    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        assert context.permission.environment_scope.cwd_uri == server.host.workspace.as_uri()
    stored = server.session.conversation_repo.get_conversation_summary(server.params["conversation_id"])
    assert stored.execution_cwd == server.params["workspace_root"]


@pytest.mark.asyncio
async def test_actual_files_git_keeps_staged_and_unstaged_renames_and_contents(git_root_server):
    server = git_root_server
    root = server.selected
    staged_from, staged_to = "暂存 前.txt", "暂存 后.txt"
    moved_from, moved_to = "移动 前.txt", "移动 后.txt"
    moved_bytes = b"exact working tree move\r\n"
    (root / staged_from).write_bytes(b"original staged rename\n")
    (root / moved_from).write_bytes(moved_bytes)
    (root / "deleted.txt").write_bytes(b"will be deleted\n")
    git(root, "add", staged_from, moved_from, "deleted.txt")
    git(root, "commit", "--no-gpg-sign", "-m", "Seed rename and deletion")
    baseline = git(root, "rev-parse", "HEAD")
    git(root, "branch", "review-base")

    git(root, "mv", staged_from, staged_to)
    git(root, "rm", "deleted.txt")
    (root / "staged.txt").write_bytes(b"staged addition\n")
    git(root, "add", "staged.txt")
    (root / staged_to).write_bytes(b"working-tree rewrite\n")
    (root / moved_from).rename(root / moved_to)
    (root / "untracked.txt").write_bytes(b"untracked addition\n")
    git_status = git(root, "status", "--porcelain=v1", "-z")
    params = {**server.params, "path": root.as_uri(), "base_branch": "review-base"}

    branches = await server.client.get("/api/workspace/git/branches", params=params)
    assert branches.status_code == 200, branches.text
    assert branches.json()["current_branch"] == "selected-only"
    assert branches.json()["merge_base_sha"] == baseline

    changes = {}
    for source in ("staged", "unstaged", "uncommitted", "branch"):
        response = await server.client.get("/api/workspace/git/diff", params={**params, "source": source})
        assert response.status_code == 200, response.text
        changes[source] = {row["path"]: (row["status"], row["old_path"]) for row in response.json()["files"]}
        if source != "staged":
            rename = next(row for row in response.json()["files"] if row["path"] == moved_to)
            assert (rename["additions"], rename["deletions"]) == (0, 0)
            assert rename["old_oid"] == rename["new_oid"]
    staged = {staged_to: ("R", staged_from), "deleted.txt": ("D", None), "staged.txt": ("A", None)}
    unstaged = {staged_to: ("M", None), moved_to: ("R", moved_from), "untracked.txt": ("A", None), "same.txt": ("M", None)}
    combined = {**unstaged, **staged}
    assert changes == {"staged": staged, "unstaged": unstaged, "uncommitted": combined, "branch": combined}

    for source, file, side, contents in (
        ("unstaged", moved_to, "old", moved_bytes), ("unstaged", moved_to, "new", moved_bytes),
        ("staged", staged_to, "new", b"original staged rename\n"),
        ("unstaged", staged_to, "new", b"working-tree rewrite\n"),
        ("branch", "deleted.txt", "old", b"will be deleted\n"), ("branch", "deleted.txt", "new", b""),
        ("uncommitted", "untracked.txt", "old", b""), ("uncommitted", "untracked.txt", "new", b"untracked addition\n"),
    ):
        raw = await server.client.get("/api/workspace/git/file", params={**params, "file": file,
            "source": source, "side": side, "format": "raw"})
        assert raw.status_code == 200 and raw.content == contents, raw.text

    export = await server.client.get("/api/workspace/git/diff",
        params={**params, "source": "uncommitted", "for_apply": True})
    assert export.status_code == 200, export.text
    patch = export.json()["diff"]
    assert f"rename from {moved_from}\nrename to {moved_to}\n" in patch
    target = root.parent / "apply-target"
    git(root, "worktree", "add", "--detach", str(target), baseline)
    subprocess.run(["git", "-C", str(target), "apply", "-"], input=patch.encode(), check=True, capture_output=True)
    assert not (target / moved_from).exists()
    assert (target / moved_to).read_bytes() == moved_bytes
    assert git(root, "status", "--porcelain=v1", "-z") == git_status


@pytest.mark.asyncio
async def test_actual_files_git_metadata_retains_read_restrictions_and_denied_roots_do_not_launch_git(
    git_root_server, monkeypatch,
):
    server = git_root_server
    denied_path = server.selected / "same.txt"
    scopes = []

    @asynccontextmanager
    async def restricted_context(*args, **kwargs):
        async with capture_workspace_execution(*args, **kwargs) as context:
            filesystem = FileSystemSandboxPolicy.restricted([
                FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.ROOT), FileSystemAccessMode.READ),
                FileSystemSandboxEntry(FileSystemPath("path", denied_path.as_uri()), FileSystemAccessMode.DENY),
            ])
            scope = replace(context.permission.environment_scope, permission_profile=PermissionProfile.managed(filesystem))
            scopes.append(scope)
            yield replace(context, permission=replace(context.permission, environment_scope=scope))

    monkeypatch.setattr("backend.services.workspace_api_service.capture_workspace_execution", restricted_context)
    selected = {**server.params, "path": server.selected.as_uri()}
    branches = await server.client.get("/api/workspace/git/branches", params=selected)
    assert branches.status_code == 200 and branches.json()["current_branch"] == "selected-only", branches.text
    assert scopes and all(not scope.has_full_disk_read_access() for scope in scopes)
    assert server.git_starts and all(kwargs["sandbox"] == scopes[0].process_sandbox_context()
        for _, _, kwargs in server.git_starts)
    assert all(cwd == server.selected.as_uri() for _, cwd, _ in server.git_starts)
    server.git_starts.clear()
    denied = await server.client.get("/api/workspace/git/file",
        params={**selected, "source": "uncommitted", "file": "same.txt"})
    assert denied.status_code == 403, denied.text
    assert not server.git_starts
    denied_path = server.selected
    for endpoint, extra in (("git/status", {}), ("git/branches", {}),
        ("git/diff", {"source": "uncommitted"}), ("git/file", {"source": "uncommitted", "file": "same.txt"})):
        response = await server.client.get("/api/workspace/" + endpoint, params={**selected, **extra})
        assert response.status_code == 403, response.text
    assert not server.git_starts
    assert all(scope.cwd_uri == server.host.workspace.as_uri() for scope in scopes)
    assert not scopes[-1].resolve_access(server.selected.as_uri()).can_read


@pytest.mark.asyncio
async def test_actual_files_git_missing_explicit_directory_does_not_select_another_repository(git_root_server):
    server = git_root_server
    absent = server.selected.parent / "missing-explicit-git-root"
    response = await server.client.get("/api/workspace/git/branches",
        params={**server.params, "path": absent.as_uri()})
    assert response.status_code == 404, response.text
    assert not server.git_starts
    assert not absent.exists()


def test_ownerless_git_read_root_resolves_relative_paths_and_rejects_a_missing_explicit_root(tmp_path):
    execution = tmp_path / "execution"
    selected = tmp_path / "selected"
    execution.mkdir()
    selected.mkdir()
    assert resolve_workspace_git_root("../selected", execution) == selected
    assert resolve_workspace_git_root(str(selected), execution) == selected
    with pytest.raises(HTTPException) as error:
        resolve_workspace_git_root("../missing", execution)
    assert error.value.status_code == 409
