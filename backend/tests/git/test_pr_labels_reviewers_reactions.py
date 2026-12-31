"""Backend call-chain tests for PR label catalog, reviewer search, and comment reactions."""
from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api import routes_github
from backend.services import github_service


def _build_client(monkeypatch: pytest.MonkeyPatch, trusted_root: Path) -> TestClient:
    app = FastAPI()
    app.include_router(routes_github.router)
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda p: Path(p).resolve() == trusted_root.resolve())
    return TestClient(app)


@pytest.mark.asyncio
async def test_github_label_catalog_and_reviewer_search_routes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(github_service, "github_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": True, "host": "github.com", "branch": "feat",
        "remote_url": "https://github.com/org/repo", "repository": "org/repo",
    }))
    gh_calls: list[tuple[str, ...]] = []

    async def fake_run_gh(root, *args, **kwargs):
        gh_calls.append(args)
        if args[:2] == ("api", "repos/org/repo/labels?per_page=100&page=1"):
            return 0, json.dumps([
                {"name": "bug", "color": "d73a4a", "description": "Something isn't working"},
                {"name": "enhancement", "color": "#a2eeef", "description": None},
            ]), ""
        if args[:2] == ("api", "graphql"):
            query = next((item for item in args if str(item).startswith("query=")), "")
            if "assignableUsers" in query:
                return 0, json.dumps({"data": {"repository": {"assignableUsers": {"nodes": [
                    {"login": "alice", "name": "Alice", "avatarUrl": "https://avatars/alice"},
                    {"login": "bob", "name": "", "avatarUrl": None},
                ]}}}}), ""
        return 1, "", f"unexpected gh call: {args}"

    monkeypatch.setattr(github_service, "_run_gh", fake_run_gh)
    client = _build_client(monkeypatch, tmp_path)

    labels_res = client.get(f"/api/workspace/github/prs/42/labels/catalog?workspace_root={tmp_path}&page=1&per_page=100")
    assert labels_res.status_code == 200
    assert labels_res.json() == {
        "provider": "github",
        "items": [
            {"name": "bug", "color": "#d73a4a", "description": "Something isn't working"},
            {"name": "enhancement", "color": "#a2eeef"},
        ],
        "page": 1,
        "hasMore": False,
    }

    search_res = client.get(f"/api/workspace/github/prs/42/reviewers/search?workspace_root={tmp_path}&q=al")
    assert search_res.status_code == 200
    assert search_res.json() == {
        "provider": "github",
        "items": [
            {"login": "alice", "name": "Alice", "avatarUrl": "https://avatars/alice"},
            {"login": "bob"},
        ],
        "incomplete": False,
    }
    graphql_call = next(call for call in gh_calls if call[:2] == ("api", "graphql"))
    assert "q=al" in graphql_call
    assert "assignableUsers(query:$q,first:$first)" in " ".join(graphql_call)


@pytest.mark.asyncio
async def test_gitlab_label_catalog_and_reviewer_search_routes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(github_service, "github_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": True, "host": "github.com", "branch": "main",
        "remote_url": "https://github.com/orgA/repoA", "repository": "orgA/repoA",
    }))
    monkeypatch.setattr(github_service, "gitlab_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": False, "provider": "gitlab", "host": "", "branch": "main",
        "remote_url": "", "repository": "",
    }))
    glab_calls: list[tuple[str, ...]] = []

    async def fake_run_glab(root, *args, **kwargs):
        glab_calls.append(args)
        if args[:2] == ("api", "projects/group%2Fproject/labels?per_page=100&page=1"):
            return 0, json.dumps([
                {"name": "priority::high", "color": "#ff0000", "description": "Urgent work"},
            ]), ""
        if args[:2] == ("api", "projects/group%2Fproject/members/all?per_page=100"):
            return 0, json.dumps([
                {"username": "gl-alice", "name": "Alice GL", "avatar_url": "https://gitlab/alice"},
                {"username": "gl-bob", "name": "Bob GL", "avatar_url": None},
            ]), ""
        return 1, "", f"unexpected glab call: {args}"

    monkeypatch.setattr(github_service, "_run_glab", fake_run_glab)
    client = _build_client(monkeypatch, tmp_path)
    target = "target_host=gitlab.example.com&target_owner=group&target_repo=project"

    labels_res = client.get(
        f"/api/workspace/gitlab/mrs/17/labels/catalog?workspace_root={tmp_path}&{target}&page=1&per_page=100",
    )
    assert labels_res.status_code == 200
    assert labels_res.json() == {
        "provider": "gitlab",
        "items": [{"name": "priority::high", "color": "#ff0000", "description": "Urgent work"}],
        "page": 1,
        "hasMore": False,
    }

    search_res = client.get(
        f"/api/workspace/gitlab/mrs/17/reviewers/search?workspace_root={tmp_path}&{target}&q=alice",
    )
    assert search_res.status_code == 200
    assert search_res.json() == {
        "provider": "gitlab",
        "items": [{"login": "gl-alice", "name": "Alice GL", "avatarUrl": "https://gitlab/alice"}],
        "incomplete": False,
    }
    assert any("members/all" in args[1] for args in glab_calls if args[:1] == ("api",))


@pytest.mark.asyncio
async def test_github_comment_reaction_toggle_uses_graphql_and_returns_aggregate_state(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(github_service, "github_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": True, "host": "github.com", "branch": "feat",
        "remote_url": "https://github.com/org/repo", "repository": "org/repo",
    }))
    recorded: list[tuple[str, ...]] = []

    def subject_payload(content: str, total: int, viewer: bool) -> dict:
        return {"subject": {"reactionGroups": [
            {"content": content, "reactors": {"totalCount": total}, "viewerHasReacted": viewer},
            {"content": "ROCKET", "reactors": {"totalCount": 1}, "viewerHasReacted": False},
        ]}}

    async def fake_run_gh(root, *args, **kwargs):
        recorded.append(args)
        if args[:2] == ("api", "graphql"):
            joined = " ".join(str(item) for item in args)
            if "addReaction" in joined:
                return 0, json.dumps({"data": {"addReaction": subject_payload("THUMBS_UP", 2, True)}}), ""
            if "removeReaction" in joined:
                return 0, json.dumps({"data": {"removeReaction": subject_payload("THUMBS_UP", 1, False)}}), ""
        return 1, "", f"unexpected gh call: {args}"

    monkeypatch.setattr(github_service, "_run_gh", fake_run_gh)

    added = await github_service.set_pull_request_comment_reaction(
        tmp_path, 42, "501", emoji="👍", action="add", comment_type="review", node_id="PRRC_501",
    )
    assert added["ok"] is True
    assert added["reactions"] == {"👍": 2, "🚀": 1}
    assert added["viewerReactions"] == ["👍"]
    add_call = recorded[-1]
    assert "subjectId=PRRC_501" in add_call and "content=THUMBS_UP" in add_call

    removed = await github_service.set_pull_request_comment_reaction(
        tmp_path, 42, "501", emoji="👍", action="remove", comment_type="review", node_id="PRRC_501",
    )
    assert removed["reactions"] == {"👍": 1, "🚀": 1}
    assert removed["viewerReactions"] == []
    assert "removeReaction" in " ".join(recorded[-1])


@pytest.mark.asyncio
async def test_github_comment_reaction_resolves_numeric_comment_id_to_node_id(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(github_service, "github_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": True, "host": "github.com", "branch": "feat",
        "remote_url": "https://github.com/org/repo", "repository": "org/repo",
    }))
    recorded: list[tuple[str, ...]] = []

    async def fake_run_gh(root, *args, **kwargs):
        recorded.append(args)
        if args[:2] == ("api", "repos/org/repo/pulls/comments/501"):
            return 0, json.dumps({"node_id": "PRRC_resolved"}), ""
        if args[:2] == ("api", "graphql"):
            return 0, json.dumps({"data": {"addReaction": {"subject": {"reactionGroups": [
                {"content": "HEART", "reactors": {"totalCount": 1}, "viewerHasReacted": True},
            ]}}}}), ""
        return 1, "", f"unexpected gh call: {args}"

    monkeypatch.setattr(github_service, "_run_gh", fake_run_gh)
    result = await github_service.set_pull_request_comment_reaction(
        tmp_path, 42, "501", emoji="❤️", action="add", comment_type="review",
    )
    assert result["node_id"] == "PRRC_resolved"
    assert result["reactions"] == {"❤️": 1}
    assert result["viewerReactions"] == ["❤️"]
    assert recorded[0][:3] == ("api", "repos/org/repo/pulls/comments/501", "--method") or recorded[0][:2] == ("api", "repos/org/repo/pulls/comments/501")
    assert "subjectId=PRRC_resolved" in recorded[-1]


@pytest.mark.asyncio
async def test_github_pr_detail_enriches_comments_with_reactions(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(github_service, "github_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": True, "host": "github.com", "branch": "feat",
        "remote_url": "https://github.com/org/repo", "repository": "org/repo",
    }))

    async def fake_run_gh(root, *args, **kwargs):
        joined = " ".join(str(item) for item in args)
        if args[:2] == ("pr", "view"):
            return 0, json.dumps({
                "number": 42, "title": "Fix", "state": "OPEN", "url": "https://github.com/org/repo/pull/42",
                "headRefName": "feat", "baseRefName": "main",
                "comments": [
                    {"id": "IC_issue_1", "author": {"login": "alice"}, "body": "Issue comment", "createdAt": "2026-01-01T00:00:00Z"},
                ],
            }), ""
        if args[:2] == ("api", "repos/org/repo/pulls/42/files?per_page=100"):
            return 0, json.dumps([]), ""
        if args[:2] == ("api", "repos/org/repo/pulls/42/comments?per_page=100"):
            return 0, json.dumps([
                {"id": 501, "node_id": "PRRC_501", "body": "Review comment", "user": {"login": "bob"},
                 "created_at": "2026-01-01T00:01:00Z", "path": "a.ts", "line": 1, "side": "RIGHT"},
            ]), ""
        if args[:2] == ("api", "graphql") and "reviewThreads" in joined:
            return 0, json.dumps({"data": {"repository": {"pullRequest": {"reviewThreads": {"nodes": [
                {"id": "PRRT_1", "isResolved": False, "comments": {"nodes": [{"id": "PRRC_501", "databaseId": 501}]}},
            ]}}}}}), ""
        if args[:2] == ("api", "graphql") and "nodes(ids:" in joined:
            return 0, json.dumps({"data": {"nodes": [
                {"id": "IC_issue_1", "reactionGroups": [
                    {"content": "ROCKET", "reactors": {"totalCount": 3}, "viewerHasReacted": False},
                ]},
                {"id": "PRRC_501", "reactionGroups": [
                    {"content": "EYES", "reactors": {"totalCount": 1}, "viewerHasReacted": True},
                ]},
            ]}}), ""
        if args[:2] == ("repo", "view"):
            return 1, "", "not needed"
        return 1, "", f"unexpected gh call: {args}"

    monkeypatch.setattr(github_service, "_run_gh", fake_run_gh)
    monkeypatch.setattr(github_service, "github_cli_command", lambda: "gh")

    class _FakeProcess:
        returncode = 0

    async def fake_spawn_exec(*_args, **_kwargs):
        return _FakeProcess()

    async def fake_communicate(_process, timeout=20):
        return json.dumps({
            "number": 42, "title": "Fix", "state": "OPEN", "url": "https://github.com/org/repo/pull/42",
            "headRefName": "feat", "baseRefName": "main",
            "comments": [
                {"id": "IC_issue_1", "author": {"login": "alice"}, "body": "Issue comment", "createdAt": "2026-01-01T00:00:00Z"},
            ],
        }).encode("utf-8"), b""

    monkeypatch.setattr(github_service, "spawn_exec", fake_spawn_exec)
    monkeypatch.setattr(github_service, "communicate", fake_communicate)
    detail = await github_service.get_pull_request_detail(tmp_path, 42)
    by_id = {comment["id"]: comment for comment in detail["comments"]}
    assert by_id["IC_issue_1"]["reactions"] == {"🚀": 3}
    assert by_id["IC_issue_1"]["viewerReactions"] == []
    assert by_id["501"]["reactions"] == {"👀": 1}
    assert by_id["501"]["viewerReactions"] == ["👀"]
