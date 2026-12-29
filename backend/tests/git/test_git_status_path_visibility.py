from __future__ import annotations

import subprocess
from contextlib import asynccontextmanager
from dataclasses import replace
from pathlib import Path

import pytest
from fastapi import HTTPException

from backend.sandbox.policy import (
    FileSystemAccessMode,
    FileSystemPath,
    FileSystemSandboxEntry,
    FileSystemSandboxPolicy,
    FileSystemSpecialPath,
    PermissionProfile,
)
from backend.services.workspace_api_service import (
    capture_workspace_execution,
    parse_workspace_git_status,
    parse_workspace_git_status_records,
)
from backend.tests.executor.test_executor_editor_api import editor_server as editor_server
from backend.tests.executor.test_executor_editor_api import executor_host as executor_host
from backend.workspace.executor_editor import ExecutorEditorService
from backend.workspace.trust import trust_created_task_directory


def _git(root: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(root), *args],
        check=True,
        capture_output=True,
        text=True,
    ).stdout


def _init_repo(root: Path, branch: str = "main") -> None:
    root.mkdir(parents=True, exist_ok=True)
    _git(root, "init", f"--initial-branch={branch}")
    _git(root, "config", "user.name", "Batch3 fixture")
    _git(root, "config", "user.email", "batch3@example.invalid")
    trust_created_task_directory(root)


@pytest.mark.asyncio
async def test_git_status_hides_denied_names_on_both_sides_of_a_real_rename(editor_server):
    server = editor_server
    root = server.host.workspace

    def git(*args):
        return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True)

    git("init")
    git("config", "user.name", "Audit fixture")
    git("config", "user.email", "fixture@example.invalid")
    (root / ".env").write_text("SECRET=fixture")
    (root / "old name 中文.txt").write_text("normal")
    git("add", ".")
    git("commit", "-m", "isolated baseline")
    git("mv", ".env", "renamed-secret.txt")
    git("mv", "old name 中文.txt", "new name 中文.txt")
    (root / ".env.production").write_text("SECRET=fixture")
    response = await server.client.get("/api/workspace/git/status", params=server.params)
    assert response.status_code == 200, response.text
    payload = response.json()
    visible = [*payload["modified"], *payload["staged"], *payload["untracked"]]
    assert ".env" not in visible
    assert "renamed-secret.txt" not in visible
    assert ".env.production" not in visible
    assert "new name 中文.txt" in payload["staged"]


def test_git_status_does_not_disclose_parent_repository_siblings(tmp_path):
    from backend.services.workspace_api_service import workspace_git_status_payload

    subprocess.run(["git", "init"], cwd=tmp_path, check=True, capture_output=True)
    selected = tmp_path / "subproject"
    selected.mkdir()
    (tmp_path / "sibling-private.txt").write_text("private")
    (selected / "owned.txt").write_text("owned")
    # Stage the actual paths so porcelain reports the owned file rather than
    # Git's default collapsed untracked-directory record (subproject/).
    subprocess.run(["git", "add", "sibling-private.txt", "subproject/owned.txt"], cwd=tmp_path, check=True, capture_output=True)
    result = workspace_git_status_payload(selected, workspace_root=selected)
    assert result["is_git_repo"] is True
    visible = [*result["modified"], *result["staged"], *result["untracked"]]
    assert "owned.txt" in visible
    assert "sibling-private.txt" not in visible


def test_parse_workspace_git_status_records_and_backward_compat():
    porcelain = "".join([
        "## main...origin/main\0",
        "R  renamed-secret.txt\0.env\0",
        "RM both.txt\0.env.local\0",
        "C  copied.txt\0source-secret.pem\0",
        "CM copied-mod.txt\0source-mod.key\0",
        " M plain.txt\0",
        "?? untracked.txt\0",
        "R  truncated-dest.txt\0",
    ])
    records = parse_workspace_git_status_records(porcelain)
    assert records["branch"] == "main"
    assert records["staged"] == [
        ("renamed-secret.txt", ".env"),
        ("both.txt", ".env.local"),
        ("copied.txt", "source-secret.pem"),
        ("copied-mod.txt", "source-mod.key"),
        ("truncated-dest.txt", None),
    ]
    assert records["modified"] == [
        ("both.txt", ".env.local"),
        ("copied-mod.txt", "source-mod.key"),
        ("plain.txt", None),
    ]
    assert records["untracked"] == [("untracked.txt", None)]

    flat = parse_workspace_git_status(porcelain)
    assert flat == {
        "branch": "main",
        "staged": [
            "renamed-secret.txt",
            "both.txt",
            "copied.txt",
            "copied-mod.txt",
            "truncated-dest.txt",
        ],
        "modified": ["both.txt", "copied-mod.txt", "plain.txt"],
        "untracked": ["untracked.txt"],
    }


@pytest.mark.asyncio
async def test_executor_git_status_hides_denied_sources_and_dotenv_variants(editor_server):
    server = editor_server
    root = server.host.workspace
    _init_repo(root)
    (root / ".env").write_text("SECRET=1\n", encoding="utf-8")
    (root / ".env.local").write_text("SECRET=2\n", encoding="utf-8")
    (root / "old name 中文.txt").write_text("normal\n", encoding="utf-8")
    _git(root, "add", ".")
    _git(root, "commit", "--no-gpg-sign", "-m", "baseline")

    _git(root, "mv", ".env", "renamed-secret.txt")
    _git(root, "mv", ".env.local", "renamed-both.txt")
    (root / "renamed-both.txt").write_text("rewritten\n", encoding="utf-8")
    _git(root, "mv", "old name 中文.txt", "new name 中文.txt")
    (root / ".env.production").write_text("SECRET=prod\n", encoding="utf-8")
    (root / ".env.example").write_text("EXAMPLE=1\n", encoding="utf-8")

    response = await server.client.get("/api/workspace/git/status", params=server.params)
    assert response.status_code == 200, response.text
    payload = response.json()
    visible = [*payload["modified"], *payload["staged"], *payload["untracked"]]
    assert ".env" not in visible
    assert ".env.local" not in visible
    assert "renamed-secret.txt" not in visible
    assert "renamed-both.txt" not in visible
    assert ".env.production" not in visible
    assert "new name 中文.txt" in payload["staged"]
    assert ".env.example" in payload["untracked"]


@pytest.mark.asyncio
async def test_executor_git_status_hides_cross_subdir_dotenv_rename_against_toplevel(editor_server):
    server = editor_server
    repo_root = server.host.workspace
    sub = repo_root / "sub"
    sub.mkdir()
    _init_repo(repo_root)
    (repo_root / ".env").write_text("TOPLEVEL_SECRET=1\n", encoding="utf-8")
    (repo_root / "normal.txt").write_text("normal\n", encoding="utf-8")
    _git(repo_root, "add", ".")
    _git(repo_root, "commit", "--no-gpg-sign", "-m", "baseline")

    _git(repo_root, "mv", ".env", "sub/renamed-secret.txt")
    _git(repo_root, "mv", "normal.txt", "sub/moved-normal.txt")

    response = await server.client.get(
        "/api/workspace/git/status",
        params={**server.params, "path": sub.as_uri()},
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    visible = [*payload["modified"], *payload["staged"], *payload["untracked"]]
    assert ".env" not in visible
    assert "renamed-secret.txt" not in visible
    assert "sub/renamed-secret.txt" not in visible
    assert "moved-normal.txt" in payload["staged"]


@pytest.mark.asyncio
async def test_executor_git_status_subdir_does_not_disclose_parent_siblings(editor_server):
    server = editor_server
    repo_root = server.host.workspace
    sub = repo_root / "sub"
    sub.mkdir()
    _init_repo(repo_root)
    (repo_root / "sibling-private.txt").write_text("sibling secret\n", encoding="utf-8")
    (sub / "owned.txt").write_text("owned\n", encoding="utf-8")
    _git(repo_root, "add", "sibling-private.txt", "sub/owned.txt")

    response = await server.client.get(
        "/api/workspace/git/status",
        params={**server.params, "path": sub.as_uri()},
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    visible = [*payload["modified"], *payload["staged"], *payload["untracked"]]
    assert "owned.txt" in visible
    assert "sibling-private.txt" not in visible


@pytest.mark.asyncio
async def test_select_git_read_root_rejects_untrusted_and_dangerous_without_mutating_cwd_or_launching_git(
    editor_server, monkeypatch
):
    server = editor_server
    repo_root = server.host.workspace
    _init_repo(repo_root)
    untrusted_sibling = repo_root.parent / "untrusted-sibling-repo"
    untrusted_sibling.mkdir()
    (repo_root / "a-file.txt").write_text("not a dir\n", encoding="utf-8")
    link_to_untrusted = repo_root / "link-untrusted"
    link_to_untrusted.symlink_to(untrusted_sibling)
    link_to_git = repo_root / "link-git"
    link_to_git.symlink_to(repo_root / ".git")

    git_starts = []
    process_api = server.host.environments.primary().environment.process
    original_start = process_api.start

    async def observed_start(argv, cwd, **kwargs):
        if argv[0] == "git":
            git_starts.append((argv, cwd))
        return await original_start(argv, cwd, **kwargs)

    monkeypatch.setattr(process_api, "start", observed_start)

    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        async with ExecutorEditorService(context) as service:
            original_cwd = service.cwd
            for target, expected_status in (
                ("..", 403),
                (untrusted_sibling.as_uri(), 403),
                (link_to_untrusted.as_uri(), 403),
                (".git", 403),
                (link_to_git.as_uri(), 403),
                ((repo_root.parent / "definitely-missing-untrusted").as_uri(), 404),
                ("a-file.txt", 400),
            ):
                with pytest.raises(HTTPException) as exc_info:
                    await service.select_git_read_root(target)
                assert exc_info.value.status_code == expected_status, (target, exc_info.value)
                assert service.cwd == original_cwd

            with pytest.raises(HTTPException) as exc_info:
                await service.git("status", path="..")
            assert exc_info.value.status_code == 403
            assert service.cwd == original_cwd

    http_resp = await server.client.get("/api/workspace/git/status", params={**server.params, "path": ".."})
    assert http_resp.status_code == 403, http_resp.text
    assert not git_starts


@pytest.mark.asyncio
async def test_executor_git_status_hides_rename_when_scope_denies_toplevel_source(editor_server, monkeypatch):
    server = editor_server
    repo_root = server.host.workspace
    sub = repo_root / "sub"
    sub.mkdir()
    _init_repo(repo_root)
    denied_source = repo_root / "private-src.txt"
    denied_source.write_text("restricted\n", encoding="utf-8")
    (repo_root / "public-src.txt").write_text("public\n", encoding="utf-8")
    _git(repo_root, "add", ".")
    _git(repo_root, "commit", "--no-gpg-sign", "-m", "baseline")

    _git(repo_root, "mv", "private-src.txt", "sub/public-dst.txt")
    _git(repo_root, "mv", "public-src.txt", "sub/allowed-dst.txt")

    @asynccontextmanager
    async def restricted_context(*args, **kwargs):
        async with capture_workspace_execution(*args, **kwargs) as context:
            filesystem = FileSystemSandboxPolicy.restricted([
                FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.ROOT), FileSystemAccessMode.READ),
                FileSystemSandboxEntry(FileSystemPath("path", denied_source.as_uri()), FileSystemAccessMode.DENY),
            ])
            scope = replace(
                context.permission.environment_scope,
                permission_profile=PermissionProfile.managed(filesystem),
            )
            yield replace(context, permission=replace(context.permission, environment_scope=scope))

    monkeypatch.setattr("backend.services.workspace_api_service.capture_workspace_execution", restricted_context)
    response = await server.client.get(
        "/api/workspace/git/status",
        params={**server.params, "path": sub.as_uri()},
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    visible = [*payload["modified"], *payload["staged"], *payload["untracked"]]
    assert "public-dst.txt" not in visible
    assert "allowed-dst.txt" in payload["staged"]
