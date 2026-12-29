"""Tests for PR/MR list viewer_login, reviewers, and CI status rollup normalization."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api import routes_github
from backend.services import github_service


def _build_client(monkeypatch: pytest.MonkeyPatch, trusted_root: Path) -> TestClient:
    app = FastAPI()
    app.include_router(routes_github.router)
    monkeypatch.setattr(
        "backend.workspace.trust.is_workspace_trusted",
        lambda p: Path(p).resolve() == trusted_root.resolve(),
    )
    return TestClient(app)


@pytest.mark.asyncio
async def test_github_pr_list_includes_viewer_login_reviewers_and_ci_rollup(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(github_service, "github_cli_command", lambda: "gh")
    monkeypatch.setattr(
        github_service,
        "github_repository_context",
        AsyncMock(return_value={
            "is_git_repo": True,
            "eligible": True,
            "host": "github.com",
            "branch": "main",
            "remote_url": "https://github.com/org/repo",
            "repository": "org/repo",
        }),
    )

    pr_payload = [
        {
            "number": 11,
            "title": "Add inbox filters",
            "state": "OPEN",
            "isDraft": False,
            "url": "https://github.com/org/repo/pull/11",
            "headRefName": "feat/inbox",
            "baseRefName": "main",
            "author": {"login": "alice", "name": "Alice"},
            "updatedAt": "2026-12-29T10:00:00Z",
            "reviewDecision": "CHANGES_REQUESTED",
            "reviewRequests": [
                {"login": "carol", "name": "Carol", "avatarUrl": "https://avatars.githubusercontent.com/u/3"},
                {"slug": "core-reviewers", "name": "Core Reviewers"},
            ],
            "reviews": [
                {"author": {"login": "bob", "name": "Bob"}, "state": "CHANGES_REQUESTED"},
                {"author": {"login": "carol", "name": "Carol"}, "state": "COMMENTED"},
            ],
            "statusCheckRollup": [
                {"name": "lint", "status": "COMPLETED", "conclusion": "SUCCESS"},
                {"name": "unit", "status": "COMPLETED", "conclusion": "FAILURE"},
                {"name": "docs", "status": "COMPLETED", "conclusion": "SKIPPED"},
            ],
        },
        {
            "number": 12,
            "title": "Legacy minimal PR",
            "state": "OPEN",
            "isDraft": True,
            "url": "https://github.com/org/repo/pull/12",
            "headRefName": "draft/legacy",
            "baseRefName": "main",
            "author": {"login": "bob"},
            "updatedAt": "2026-12-28T10:00:00Z",
        },
    ]

    recorded_cmds: list[tuple[str, ...]] = []

    async def fake_spawn_exec(*args, **kwargs):
        recorded_cmds.append(args)
        proc = SimpleNamespace(returncode=0, args=args)
        return proc

    async def fake_communicate(process, input_data=None, timeout=None):
        if "list" in process.args:
            return json.dumps(pr_payload).encode("utf-8"), b""
        if "user" in process.args:
            return b"Alice\n", b""
        return b"", b""

    monkeypatch.setattr(github_service, "spawn_exec", fake_spawn_exec)
    monkeypatch.setattr(github_service, "communicate", fake_communicate)

    client = _build_client(monkeypatch, tmp_path)
    res = client.get(f"/api/workspace/github/prs?workspace_root={tmp_path}&state=all&limit=30")
    assert res.status_code == 200
    body = res.json()
    assert body["provider"] == "github"
    assert body["viewer_login"] == "Alice"
    assert len(body["items"]) == 2

    pr11 = body["items"][0]
    assert pr11["requested_reviewers"] == [
        {"login": "carol", "name": "Carol", "avatar_url": "https://avatars.githubusercontent.com/u/3", "state": "waiting"},
        {"login": "core-reviewers", "name": "Core Reviewers", "state": "waiting"},
    ]
    assert {r["login"]: r["state"] for r in pr11["reviewers"]} == {
        "bob": "changes_requested",
        "carol": "waiting",
        "core-reviewers": "waiting",
    }
    assert pr11["ci_status"] == "failure"
    assert pr11["status_rollup"] == {
        "state": "failure",
        "total": 3,
        "success": 1,
        "failure": 1,
        "pending": 0,
        "neutral": 1,
    }

    # Backward-compatible minimal item without review/check fields
    pr12 = body["items"][1]
    assert pr12["requested_reviewers"] == []
    assert pr12["reviewers"] == []
    assert pr12["ci_status"] == "unknown"
    assert pr12["status_rollup"] is None

    # Confirm gh pr list requested reviewRequests, reviews, statusCheckRollup
    list_cmd = next(cmd for cmd in recorded_cmds if "list" in cmd)
    json_fields = list_cmd[list_cmd.index("--json") + 1].split(",")
    assert {"reviewRequests", "reviews", "statusCheckRollup"}.issubset(json_fields)


@pytest.mark.asyncio
async def test_github_pr_list_viewer_login_soft_fails_on_timeout_or_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(github_service, "github_cli_command", lambda: "gh")
    monkeypatch.setattr(
        github_service,
        "github_repository_context",
        AsyncMock(return_value={
            "is_git_repo": True,
            "eligible": True,
            "host": "github.com",
            "branch": "main",
            "remote_url": "https://github.com/org/repo",
            "repository": "org/repo",
        }),
    )

    async def fake_spawn_exec(*args, **kwargs):
        return SimpleNamespace(returncode=0, args=args)

    async def fake_communicate(process, input_data=None, timeout=None):
        if "list" in process.args:
            return json.dumps([
                {
                    "number": 5,
                    "title": "Pending checks PR",
                    "state": "OPEN",
                    "isDraft": False,
                    "url": "https://github.com/org/repo/pull/5",
                    "headRefName": "feat/ci",
                    "baseRefName": "main",
                    "statusCheckRollup": [{"name": "build", "status": "IN_PROGRESS", "conclusion": ""}],
                }
            ]).encode("utf-8"), b""
        raise asyncio.TimeoutError("viewer timed out")

    monkeypatch.setattr(github_service, "spawn_exec", fake_spawn_exec)
    monkeypatch.setattr(github_service, "communicate", fake_communicate)

    res = await github_service.list_pull_requests(tmp_path, state="open")
    assert res["authenticated"] is True
    assert res["viewer_login"] is None
    assert len(res["items"]) == 1
    assert res["items"][0]["ci_status"] == "pending"
    assert res["items"][0]["status_rollup"]["pending"] == 1


@pytest.mark.asyncio
async def test_gitlab_mr_list_includes_viewer_login_reviewers_and_ci_status(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(github_service, "gitlab_cli_command", lambda: "glab")
    monkeypatch.setattr(
        github_service,
        "gitlab_repository_context",
        AsyncMock(return_value={
            "is_git_repo": True,
            "eligible": True,
            "host": "gitlab.example.com",
            "branch": "main",
            "remote_url": "https://gitlab.example.com/group/repo",
            "repository": "group/repo",
        }),
    )

    mr_payload = [
        {
            "iid": 21,
            "title": "GitLab MR with pipeline and reviewers",
            "state": "opened",
            "draft": False,
            "web_url": "https://gitlab.example.com/group/repo/-/merge_requests/21",
            "source_branch": "feat/gl",
            "target_branch": "main",
            "author": {"username": "dana", "name": "Dana", "avatar_url": "https://gitlab.example.com/u/dana.png"},
            "updated_at": "2026-12-29T09:00:00Z",
            "reviewers": [
                {"username": "erin", "name": "Erin", "avatar_url": "https://gitlab.example.com/u/erin.png"},
            ],
            "head_pipeline": {"id": 900, "status": "success"},
        },
        {
            "iid": 22,
            "title": "GitLab MR without pipeline",
            "state": "merged",
            "web_url": "https://gitlab.example.com/group/repo/-/merge_requests/22",
            "source_branch": "fix/gl",
            "target_branch": "main",
            "author": {"username": "erin", "name": "Erin"},
        },
    ]

    async def fake_run_glab(root, *args, **kwargs):
        if args[:2] == ("mr", "list"):
            return 0, json.dumps(mr_payload), ""
        if args[:2] == ("api", "user"):
            return 0, json.dumps({"username": "erin"}), ""
        return 1, "", "unexpected"

    monkeypatch.setattr(github_service, "_run_glab", fake_run_glab)
    client = _build_client(monkeypatch, tmp_path)
    res = client.get(f"/api/workspace/gitlab/mrs?workspace_root={tmp_path}&state=all")
    assert res.status_code == 200
    body = res.json()
    assert body["provider"] == "gitlab"
    assert body["viewer_login"] == "erin"
    assert len(body["items"]) == 2

    mr21 = body["items"][0]
    assert mr21["author"]["avatar_url"] == "https://gitlab.example.com/u/dana.png"
    assert mr21["reviewers"] == [
        {"login": "erin", "name": "Erin", "avatar_url": "https://gitlab.example.com/u/erin.png", "state": "waiting"},
    ]
    assert mr21["requested_reviewers"] == mr21["reviewers"]
    assert mr21["ci_status"] == "success"
    assert mr21["status_rollup"] == {
        "state": "success",
        "total": 1,
        "success": 1,
        "failure": 0,
        "pending": 0,
        "neutral": 0,
    }

    mr22 = body["items"][1]
    assert mr22["reviewers"] == []
    assert mr22["ci_status"] == "unknown"
    assert mr22["status_rollup"] is None


@pytest.mark.asyncio
async def test_gitlab_mr_list_viewer_login_soft_fails_and_missing_cli_returns_none(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(github_service, "github_cli_command", lambda: None)
    gh_missing = await github_service.list_pull_requests(tmp_path)
    assert gh_missing["available"] is False
    assert gh_missing["viewer_login"] is None

    monkeypatch.setattr(github_service, "gitlab_cli_command", lambda: None)
    gl_missing = await github_service.list_gitlab_merge_requests(tmp_path)
    assert gl_missing["available"] is False
    assert gl_missing["viewer_login"] is None

    monkeypatch.setattr(github_service, "gitlab_cli_command", lambda: "glab")
    monkeypatch.setattr(
        github_service,
        "gitlab_repository_context",
        AsyncMock(return_value={
            "is_git_repo": True,
            "eligible": True,
            "host": "gitlab.example.com",
            "branch": "main",
            "remote_url": "https://gitlab.example.com/group/repo",
            "repository": "group/repo",
        }),
    )

    async def fake_run_glab(root, *args, **kwargs):
        if args[:2] == ("mr", "list"):
            return 0, json.dumps([
                {
                    "iid": 30,
                    "title": "Failed pipeline MR",
                    "state": "opened",
                    "head_pipeline": {"status": "failed"},
                }
            ]), ""
        return 0, "{not-json", ""

    monkeypatch.setattr(github_service, "_run_glab", fake_run_glab)
    res = await github_service.list_gitlab_merge_requests(tmp_path)
    assert res["authenticated"] is True
    assert res["viewer_login"] is None
    assert res["items"][0]["ci_status"] == "failure"
