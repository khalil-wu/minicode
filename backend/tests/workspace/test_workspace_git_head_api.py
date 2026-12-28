"""HTTP tests for GET /api/workspace/git/file?source=head across clean, dirty, nested, unborn, and executor repos."""
from __future__ import annotations

from pathlib import Path
import subprocess

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from backend.services.workspace_api_service import capture_workspace_execution
from backend.tests.executor.test_executor_editor_api import editor_server
from backend.tests.executor.test_executor_tool_admission import executor_host
from backend.workspace.api import create_workspace_router
from backend.workspace.executor_editor import ExecutorEditorService
from backend.workspace.trust import trust_created_task_directory


def _git(root: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", "-C", str(root), *args],
        check=True,
        capture_output=True,
        text=True,
    )
    return res.stdout.strip()


def _make_client() -> TestClient:
    app = FastAPI()
    app.include_router(create_workspace_router())
    return TestClient(app)


def test_git_file_source_head_reads_clean_dirty_nested_and_unicode_files_and_rejects_untracked_and_boundaries(
    tmp_path: Path,
) -> None:
    repo = tmp_path / "repo"
    sub = repo / "packages" / "app"
    (sub / "src").mkdir(parents=True)
    trust_created_task_directory(repo)
    trust_created_task_directory(sub)

    _git(repo, "init", "-b", "main")
    _git(repo, "config", "user.name", "Head Test")
    _git(repo, "config", "user.email", "head@test.invalid")
    _git(repo, "config", "commit.gpgsign", "false")

    clean_bytes = b"int main() { return 0; }\n"
    dirty_head_bytes = b"original committed line\n"
    unicode_bytes = "中文内容\n".encode("utf-8")

    (repo / "clean.cpp").write_bytes(clean_bytes)
    (repo / "dirty.txt").write_bytes(dirty_head_bytes)
    (sub / "src" / "nested.ts").write_bytes(b"export const version = 1;\n")
    (repo / "笔记 1.txt").write_bytes(unicode_bytes)
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "initial commit")

    # Modify dirty.txt in BOTH index and worktree; source=head must still return HEAD bytes.
    (repo / "dirty.txt").write_bytes(b"staged change\n")
    _git(repo, "add", "dirty.txt")
    (repo / "dirty.txt").write_bytes(b"unstaged change\n")

    # Add an untracked file on disk.
    (repo / "untracked.txt").write_text("only on disk\n", encoding="utf-8")

    client = _make_client()

    # 1. Clean tracked file on disk: source=head returns 200 with HEAD bytes, while source=uncommitted remains 404.
    clean_head = client.get(
        "/api/workspace/git/file",
        params={"file": "clean.cpp", "source": "head", "side": "old", "format": "raw", "workspace_root": str(repo)},
    )
    assert clean_head.status_code == 200, clean_head.text
    assert clean_head.content == clean_bytes
    assert clean_head.headers["cache-control"] == "no-cache"

    clean_uncommitted = client.get(
        "/api/workspace/git/file",
        params={"file": "clean.cpp", "source": "uncommitted", "side": "old", "format": "raw", "workspace_root": str(repo)},
    )
    assert clean_uncommitted.status_code == 404

    # 2. Dirty tracked file (staged + unstaged): source=head returns committed HEAD bytes.
    dirty_head = client.get(
        "/api/workspace/git/file",
        params={"file": "dirty.txt", "source": "head", "side": "old", "format": "raw", "workspace_root": str(repo)},
    )
    assert dirty_head.status_code == 200, dirty_head.text
    assert dirty_head.content == dirty_head_bytes

    # 3. Nested subdirectory workspace root resolves repo prefix cleanly.
    nested_head = client.get(
        "/api/workspace/git/file",
        params={"file": "src/nested.ts", "source": "head", "side": "old", "format": "raw", "workspace_root": str(sub)},
    )
    assert nested_head.status_code == 200, nested_head.text
    assert nested_head.content == b"export const version = 1;\n"

    # 4. Unicode / spaced file name tracked in HEAD.
    uni_head = client.get(
        "/api/workspace/git/file",
        params={"file": "笔记 1.txt", "source": "head", "side": "old", "format": "raw", "workspace_root": str(repo)},
    )
    assert uni_head.status_code == 200, uni_head.text
    assert uni_head.content == unicode_bytes

    # 5. Untracked file, nonexistent file, and directory path all return 404 (not empty 200).
    for missing in ("untracked.txt", "does-not-exist.txt", "packages"):
        resp = client.get(
            "/api/workspace/git/file",
            params={"file": missing, "source": "head", "side": "old", "format": "raw", "workspace_root": str(repo)},
        )
        assert resp.status_code == 404, f"{missing}: {resp.status_code} {resp.text}"

    # 6. Security boundaries: protected .git/config -> 403; outside workspace -> 400.
    protected = client.get(
        "/api/workspace/git/file",
        params={"file": ".git/config", "source": "head", "side": "old", "format": "raw", "workspace_root": str(repo)},
    )
    assert protected.status_code == 403

    outside = client.get(
        "/api/workspace/git/file",
        params={"file": "../escape.txt", "source": "head", "side": "old", "format": "raw", "workspace_root": str(repo)},
    )
    assert outside.status_code == 400


def test_git_file_source_head_returns_404_for_unborn_head_and_non_git_workspace(tmp_path: Path) -> None:
    unborn = tmp_path / "unborn"
    unborn.mkdir()
    trust_created_task_directory(unborn)
    _git(unborn, "init", "-b", "main")
    (unborn / "draft.txt").write_text("not committed yet\n", encoding="utf-8")

    non_git = tmp_path / "plain"
    non_git.mkdir()
    trust_created_task_directory(non_git)
    (non_git / "plain.txt").write_text("not a repo\n", encoding="utf-8")

    client = _make_client()

    unborn_resp = client.get(
        "/api/workspace/git/file",
        params={"file": "draft.txt", "source": "head", "side": "old", "format": "raw", "workspace_root": str(unborn)},
    )
    assert unborn_resp.status_code == 404

    non_git_resp = client.get(
        "/api/workspace/git/file",
        params={"file": "plain.txt", "source": "head", "side": "old", "format": "raw", "workspace_root": str(non_git)},
    )
    assert non_git_resp.status_code == 404


@pytest.mark.asyncio
async def test_git_file_source_head_on_executor_host_reads_clean_tracked_file_and_enforces_boundaries(editor_server) -> None:
    server = editor_server
    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        async with ExecutorEditorService(context) as service:
            for args in (
                ["git", "init", "-b", "main"],
                ["git", "config", "user.name", "Exec Head"],
                ["git", "config", "user.email", "exec@test.invalid"],
                ["git", "config", "commit.gpgsign", "false"],
            ):
                res = await service.run(args)
                assert res.returncode == 0, res.stderr
            await service.write_bytes("clean_exec.txt", b"executor head baseline\n")
            await service.write_bytes("untracked_exec.txt", b"untracked\n")
            res = await service.run(["git", "add", "clean_exec.txt"])
            assert res.returncode == 0, res.stderr
            res = await service.run(["git", "commit", "-m", "baseline"])
            assert res.returncode == 0, res.stderr

    ok = await server.client.get(
        "/api/workspace/git/file",
        params={**server.params, "file": "clean_exec.txt", "source": "head", "side": "old", "format": "raw"},
    )
    assert ok.status_code == 200, ok.text
    assert ok.content == b"executor head baseline\n"

    untracked = await server.client.get(
        "/api/workspace/git/file",
        params={**server.params, "file": "untracked_exec.txt", "source": "head", "side": "old", "format": "raw"},
    )
    assert untracked.status_code == 404

    protected = await server.client.get(
        "/api/workspace/git/file",
        params={**server.params, "file": ".git/config", "source": "head", "side": "old", "format": "raw"},
    )
    assert protected.status_code == 403

    outside = await server.client.get(
        "/api/workspace/git/file",
        params={**server.params, "file": "../outside.txt", "source": "head", "side": "old", "format": "raw"},
    )
    assert outside.status_code == 400
