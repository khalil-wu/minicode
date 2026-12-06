"""Full call-chain regression tests for FE-018 through FE-022 (PR/GitLab Review parity)."""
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


# ---------------------------------------------------------------------------
# FE-018: Remote PR/MR comment edit, delete, and reply persistence
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_fe018_github_comment_edit_delete_and_reply_routes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(github_service, "github_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": True, "host": "github.com", "branch": "feat",
        "remote_url": "https://github.com/org/repo", "repository": "org/repo",
    }))
    gh_calls: list[tuple[tuple[str, ...], dict | None]] = []

    async def fake_run_gh(root, *args, **kwargs):
        stdin_obj = json.loads(kwargs["stdin_bytes"]) if kwargs.get("stdin_bytes") else None
        gh_calls.append((args, stdin_obj))
        if args[:2] == ("api", "repos/org/repo/pulls/comments/501") and "--method" in args and "PATCH" in args:
            return 0, json.dumps({"id": 501, "body": stdin_obj["body"], "updated_at": "2026-12-06T00:00:00Z"}), ""
        if args[:2] == ("api", "repos/org/repo/pulls/comments/501") and "--method" in args and "DELETE" in args:
            return 0, "", ""
        if args[:2] == ("api", "repos/org/repo/pulls/42/comments/501/replies"):
            return 0, json.dumps({"id": 502, "body": stdin_obj["body"], "created_at": "2026-12-06T00:01:00Z", "user": {"login": "alice"}}), ""
        return 1, "", "unexpected gh call"

    monkeypatch.setattr(github_service, "_run_gh", fake_run_gh)
    client = _build_client(monkeypatch, tmp_path)

    # Edit remote review comment
    edit_res = client.patch(
        f"/api/workspace/github/prs/42/comments/501?workspace_root={tmp_path}",
        json={"body": "Updated feedback", "commentType": "review"},
    )
    assert edit_res.status_code == 200
    assert edit_res.json()["body"] == "Updated feedback"
    assert edit_res.json()["updatedAt"] == "2026-12-06T00:00:00Z"

    # Reply to remote review comment
    reply_res = client.post(
        f"/api/workspace/github/prs/42/comments?workspace_root={tmp_path}",
        json={"body": "Good catch, fixed!", "inReplyTo": "501", "commentType": "review"},
    )
    assert reply_res.status_code == 200
    assert reply_res.json()["id"] == "502"
    assert reply_res.json()["author"] == "alice"

    # Delete remote review comment
    del_res = client.delete(
        f"/api/workspace/github/prs/42/comments/501?workspace_root={tmp_path}&comment_type=review",
    )
    assert del_res.status_code == 200
    assert del_res.json()["deleted"] is True

    assert [call[0][:3] for call in gh_calls] == [
        ("api", "repos/org/repo/pulls/comments/501", "--method"),
        ("api", "repos/org/repo/pulls/42/comments/501/replies", "--method"),
        ("api", "repos/org/repo/pulls/comments/501", "--method"),
    ]


@pytest.mark.asyncio
async def test_fe018_github_graphql_node_comment_edit_delete_and_thread_reply(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(github_service, "github_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": True, "host": "github.com", "branch": "feat",
        "remote_url": "https://github.com/org/repo", "repository": "org/repo",
    }))
    recorded: list[tuple[str, ...]] = []

    async def fake_run_gh(root, *args, **kwargs):
        recorded.append(args)
        query_arg = next((a for a in args if a.startswith("query=")), "")
        if "addPullRequestReviewThreadReply" in query_arg:
            return 0, json.dumps({"data": {"addPullRequestReviewThreadReply": {"comment": {
                "id": "PRRC_rep", "databaseId": 777, "body": "Thread reply", "createdAt": "2026-12-06T00:02:00Z", "author": {"login": "bob"},
            }}}}), ""
        if "updateIssueComment" in query_arg:
            return 0, json.dumps({"data": {"updateIssueComment": {"issueComment": {"id": "IC_abc", "body": "Edited issue"}}}}), ""
        if "deleteIssueComment" in query_arg:
            return 0, json.dumps({"data": {"deleteIssueComment": {"clientMutationId": None}}}), ""
        return 1, "", "unexpected graphql call"

    monkeypatch.setattr(github_service, "_run_gh", fake_run_gh)

    reply = await github_service.post_pull_request_comment(tmp_path, 42, body="Thread reply", thread_id="PRRT_123")
    assert reply["ok"] is True and reply["databaseId"] == "777" and reply["author"] == "bob"

    updated = await github_service.update_pull_request_comment(tmp_path, 42, "IC_abc", body="Edited issue", comment_type="issue")
    assert updated["ok"] is True and updated["body"] == "Edited issue"

    deleted = await github_service.delete_pull_request_comment(tmp_path, 42, "IC_abc", comment_type="issue")
    assert deleted["ok"] is True and deleted["deleted"] is True


# ---------------------------------------------------------------------------
# FE-019: Provider & repository target identity isolation (GitLab MR vs GitHub PR)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_fe019_gitlab_mr_operations_target_gitlab_project_and_never_hit_github(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    # Current workspace is a writable GitHub repo A; user operates on GitLab repo B MR !17.
    monkeypatch.setattr(github_service, "github_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": True, "host": "github.com", "branch": "main",
        "remote_url": "https://github.com/orgA/repoA", "repository": "orgA/repoA",
    }))
    monkeypatch.setattr(github_service, "gitlab_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": False, "provider": "gitlab", "host": "", "branch": "main", "remote_url": "", "repository": "",
    }))
    gh_spy = AsyncMock(side_effect=AssertionError("GitLab MR action must NEVER invoke gh CLI"))
    monkeypatch.setattr(github_service, "_run_gh", gh_spy)

    glab_calls: list[tuple[tuple[str, ...], str | None, dict | None]] = []

    async def fake_run_glab(root, *args, **kwargs):
        stdin_obj = json.loads(kwargs["stdin_bytes"]) if kwargs.get("stdin_bytes") else None
        glab_calls.append((args, kwargs.get("host"), stdin_obj))
        if args[:3] == ("mr", "view", "17"):
            return 0, json.dumps({
                "iid": 17, "title": "GitLab Feature", "state": "opened", "web_url": "https://gitlab.example.com/group/project/-/merge_requests/17",
                "source_branch": "feat-gl", "target_branch": "main", "sha": "b" * 40, "detailed_merge_status": "mergeable",
            }), ""
        if "diffs" in " ".join(args):
            return 0, json.dumps([{"new_path": "src/gl.py", "diff": "@@ -1,1 +1,2 @@\n a\n+b"}]), ""
        if "discussions" in " ".join(args):
            return 0, json.dumps([]), ""
        if args[:2] == ("api", "projects/group%2Fproject/merge_requests/17"):
            return 0, json.dumps({"sha": "b" * 40, "diff_refs": {"head_sha": "b" * 40, "base_sha": "a" * 40, "start_sha": "a" * 40}}), ""
        if args[:2] == ("api", "projects/group%2Fproject/merge_requests/17/merge"):
            return 0, json.dumps({"state": "merged"}), ""
        if args[:2] == ("api", "projects/group%2Fproject/merge_requests/17/notes"):
            return 0, json.dumps({"id": 901, "body": stdin_obj["body"], "author": {"username": "gluser"}}), ""
        return 1, "", f"unexpected glab call: {args}"

    monkeypatch.setattr(github_service, "_run_glab", fake_run_glab)
    client = _build_client(monkeypatch, tmp_path)

    # 1. Cross-provider guard rejects GitLab target sent to GitHub endpoint
    bad_cross = client.post(
        f"/api/workspace/github/prs/17/merge?workspace_root={tmp_path}&provider=gitlab",
        json={"method": "merge", "target": {"provider": "gitlab", "host": "gitlab.example.com", "owner": "group", "repo": "project"}},
    )
    assert bad_cross.status_code == 400
    gh_spy.assert_not_awaited()

    # 2. Real GitLab MR detail load carries target_host/owner/repo
    detail_res = client.get(
        f"/api/workspace/gitlab/mrs/17?workspace_root={tmp_path}&target_host=gitlab.example.com&target_owner=group&target_repo=project",
    )
    assert detail_res.status_code == 200
    detail_json = detail_res.json()
    assert detail_json["provider"] == "gitlab"
    assert detail_json["host"] == "gitlab.example.com"
    assert detail_json["owner"] == "group"
    assert detail_json["repo"] == "project"
    assert detail_json["verifiedRemote"] is True
    assert detail_json["files"][0]["path"] == "src/gl.py"

    # 3. GitLab merge targets gitlab.example.com group/project !17 with head_sha guard
    merge_res = client.post(
        f"/api/workspace/gitlab/mrs/17/merge?workspace_root={tmp_path}&target_host=gitlab.example.com&target_owner=group&target_repo=project",
        json={"method": "squash", "head_sha": "b" * 40, "target": {"provider": "gitlab", "host": "gitlab.example.com", "owner": "group", "repo": "project"}},
    )
    assert merge_res.status_code == 200
    assert merge_res.json()["provider"] == "gitlab"

    # 4. Checkout of GitLab MR in GitHub workspace must be rejected (target mismatch)
    checkout_res = client.post(
        f"/api/workspace/gitlab/mrs/17/checkout?workspace_root={tmp_path}&target_host=gitlab.example.com&target_owner=group&target_repo=project",
    )
    assert checkout_res.status_code == 409
    gh_spy.assert_not_awaited()
    assert any(host == "gitlab.example.com" and "projects/group%2Fproject/merge_requests/17/merge" in args for args, host, _ in glab_calls)


@pytest.mark.asyncio
async def test_fe019_github_cross_repo_checkout_rejected_while_remote_merge_passes_explicit_repo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(github_service, "github_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": True, "host": "github.com", "branch": "main",
        "remote_url": "https://github.com/orgA/repoA", "repository": "orgA/repoA",
    }))
    gh_calls: list[tuple[str, ...]] = []

    async def fake_run_gh(root, *args, **kwargs):
        gh_calls.append(args)
        return 0, "merged", ""

    monkeypatch.setattr(github_service, "_run_gh", fake_run_gh)

    with pytest.raises(github_service.GitHubCommandError, match="does not match current workspace"):
        await github_service.checkout_pull_request(
            tmp_path, 17, target_host="github.com", target_owner="orgB", target_repo="repoB",
        )
    assert gh_calls == []

    res = await github_service.merge_pull_request(
        tmp_path, 17, method="squash", head_sha="a" * 40, target_host="github.com", target_owner="orgB", target_repo="repoB",
    )
    assert res["ok"] is True
    assert "-R" in gh_calls[0] and "github.com/orgB/repoB" in gh_calls[0]


# ---------------------------------------------------------------------------
# FE-020: Plain PR review approval binds commit_id and rejects head_changed
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("event", ["APPROVE", "REQUEST_CHANGES", "COMMENT"])
async def test_fe020_review_binds_commit_id_and_blocks_stale_head(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, event: str):
    monkeypatch.setattr(github_service, "github_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": True, "host": "github.com", "branch": "feat",
        "remote_url": "https://github.com/org/repo", "repository": "org/repo",
    }))
    current_head = {"sha": "a" * 40}
    submitted_payloads: list[dict] = []

    async def fake_run_gh(root, *args, **kwargs):
        if args == ("api", "repos/org/repo/pulls/17"):
            return 0, json.dumps({"head": {"sha": current_head["sha"]}}), ""
        if args[:2] == ("api", "repos/org/repo/pulls/17/reviews") and "POST" in args:
            submitted_payloads.append(json.loads(kwargs["stdin_bytes"]))
            return 0, json.dumps({"id": 99, "state": event}), ""
        raise AssertionError(f"Unexpected gh invocation (must not fall back to sha-less gh pr review): {args}")

    monkeypatch.setattr(github_service, "_run_gh", fake_run_gh)

    # 1. Matching head SHA succeeds and explicitly writes commit_id into REST review payload
    res = await github_service.submit_pull_request_review(
        tmp_path, 17, event=event, body="Reviewed thoroughly", head_sha="a" * 40,
    )
    assert res["ok"] is True
    assert res["commit_id"] == "a" * 40
    assert submitted_payloads[-1]["commit_id"] == "a" * 40
    assert submitted_payloads[-1]["event"] == event

    # 2. Remote head advances to B; submitting with stale head A must fail before POSTing review
    current_head["sha"] = "b" * 40
    count_before = len(submitted_payloads)
    client = _build_client(monkeypatch, tmp_path)
    stale_res = client.post(
        f"/api/workspace/github/prs/17/review?workspace_root={tmp_path}",
        json={"event": event, "body": "Stale review", "head_sha": "a" * 40},
    )
    assert stale_res.status_code == 409
    detail = stale_res.json()["detail"]
    assert detail["code"] == "head_changed"
    assert detail["expected_head_sha"] == "a" * 40
    assert detail["current_head_sha"] == "b" * 40
    assert len(submitted_payloads) == count_before


# ---------------------------------------------------------------------------
# FE-021: Batch inline/file comments preserve file/line/side anchors
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_fe021_batch_review_preserves_line_and_file_anchors_without_summary_degradation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(github_service, "github_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": True, "host": "github.com", "branch": "feat",
        "remote_url": "https://github.com/org/repo", "repository": "org/repo",
    }))
    captured: list[dict] = []

    async def fake_run_gh(root, *args, **kwargs):
        if args == ("api", "repos/org/repo/pulls/17"):
            return 0, json.dumps({"head": {"sha": "c" * 40}}), ""
        if args[:2] == ("api", "repos/org/repo/pulls/17/reviews"):
            captured.append(json.loads(kwargs["stdin_bytes"]))
            return 0, json.dumps({"id": 120}), ""
        raise AssertionError(f"Unexpected gh command: {args}")

    monkeypatch.setattr(github_service, "_run_gh", fake_run_gh)

    res = await github_service.submit_pull_request_review(
        tmp_path,
        17,
        event="COMMENT",
        body="Overall looks good",
        head_sha="c" * 40,
        comments=[
            {"path": "src/a.ts", "line": 12, "side": "RIGHT", "start_line": 10, "start_side": "RIGHT", "body": "Line feedback"},
            {"path": "src/b.ts", "body": "File-level feedback without line"},
        ],
    )
    assert res["ok"] is True
    assert len(captured) == 1
    payload = captured[0]
    assert payload["commit_id"] == "c" * 40
    assert payload["body"] == "Overall looks good"
    assert "File-level feedback" not in payload["body"]
    assert payload["comments"] == [
        {"path": "src/a.ts", "line": 12, "side": "RIGHT", "start_line": 10, "start_side": "RIGHT", "body": "Line feedback"},
        {"path": "src/b.ts", "subject_type": "file", "body": "File-level feedback without line"},
    ]


# ---------------------------------------------------------------------------
# FE-022: Durable remote pending review lifecycle (create, read, append, submit, discard)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_fe022_github_pending_review_create_read_append_and_discard(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(github_service, "github_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": True, "host": "github.com", "branch": "feat",
        "remote_url": "https://github.com/org/repo", "repository": "org/repo",
    }))
    remote_state = {"review_id": None, "node_id": None, "comments": []}

    async def fake_run_gh(root, *args, **kwargs):
        stdin_obj = json.loads(kwargs["stdin_bytes"]) if kwargs.get("stdin_bytes") else None
        if args == ("api", "user"):
            return 0, json.dumps({"login": "alice"}), ""
        if args == ("api", "repos/org/repo/pulls/17"):
            return 0, json.dumps({"head": {"sha": "d" * 40}}), ""
        if args == ("api", "repos/org/repo/pulls/17/reviews?per_page=100") or args == ("api", "repos/org/repo/pulls/17/reviews"):
            if remote_state["review_id"] is None:
                return 0, json.dumps([]), ""
            return 0, json.dumps([{
                "id": remote_state["review_id"], "node_id": remote_state["node_id"],
                "state": "PENDING", "commit_id": "d" * 40, "body": "", "user": {"login": "alice"},
            }]), ""
        if args[:2] == ("api", "repos/org/repo/pulls/17/reviews") and "POST" in args:
            assert "event" not in stdin_obj  # Omitting event creates a GitHub PENDING review
            remote_state["review_id"] = 888
            remote_state["node_id"] = "PRR_pending888"
            c = stdin_obj["comments"][0]
            remote_state["comments"].append({
                "id": 9001, "node_id": "PRRC_9001", "path": c["path"], "line": c.get("line"), "side": c.get("side", "RIGHT"),
                "body": c["body"], "user": {"login": "alice"}, "created_at": "2026-12-06T00:05:00Z",
            })
            return 0, json.dumps({"id": 888, "node_id": "PRR_pending888", "state": "PENDING", "user": {"login": "alice"}}), ""
        if args[0] == "api" and args[1].startswith("repos/org/repo/pulls/17/reviews/888/comments"):
            return 0, json.dumps(remote_state["comments"]), ""
        if args[:2] == ("api", "graphql") and stdin_obj and "addPullRequestReviewThread" in stdin_obj.get("query", ""):
            inp = stdin_obj["variables"]["input"]
            assert inp["pullRequestReviewId"] == "PRR_pending888"
            remote_state["comments"].append({
                "id": 9002, "node_id": "PRRC_9002", "path": inp["path"], "line": inp.get("line"), "side": inp.get("side", "RIGHT"),
                "body": inp["body"], "user": {"login": "alice"}, "created_at": "2026-12-06T00:06:00Z",
            })
            return 0, json.dumps({"data": {"addPullRequestReviewThread": {"thread": {
                "id": "PRRT_2", "isResolved": False,
                "comments": {"nodes": [{"id": "PRRC_9002", "databaseId": 9002, "body": inp["body"], "path": inp["path"], "line": inp.get("line"), "side": inp.get("side", "RIGHT"), "createdAt": "2026-12-06T00:06:00Z", "author": {"login": "alice"}}]},
            }}}}), ""
        if args[:2] == ("api", "repos/org/repo/pulls/17/reviews/888") and "DELETE" in args:
            remote_state["review_id"] = None
            remote_state["node_id"] = None
            remote_state["comments"].clear()
            return 0, "", ""
        raise AssertionError(f"Unexpected gh call: {args}")

    monkeypatch.setattr(github_service, "_run_gh", fake_run_gh)
    client = _build_client(monkeypatch, tmp_path)

    # 1. Add first pending comment -> creates remote PENDING review
    r1 = client.post(
        f"/api/workspace/github/prs/17/pending-review/comments?workspace_root={tmp_path}",
        json={"body": "First pending note", "path": "src/a.ts", "line": 5, "side": "RIGHT", "headSha": "d" * 40},
    )
    assert r1.status_code == 200
    assert r1.json()["pendingReviewId"] == "888"
    assert r1.json()["comment"]["id"] == "9001"

    # 2. Add second pending comment -> appends via GraphQL addPullRequestReviewThread
    r2 = client.post(
        f"/api/workspace/github/prs/17/pending-review/comments?workspace_root={tmp_path}",
        json={"body": "Second pending note", "path": "src/b.ts", "line": 9, "side": "LEFT", "headSha": "d" * 40, "pendingReviewId": "PRR_pending888"},
    )
    assert r2.status_code == 200
    assert r2.json()["comment"]["id"] == "9002"

    # 3. Re-read remote pending review returns both persisted comments
    get_res = client.get(f"/api/workspace/github/prs/17/pending-review?workspace_root={tmp_path}")
    assert get_res.status_code == 200
    assert len(get_res.json()["comments"]) == 2
    assert get_res.json()["pendingReviewId"] == "888"

    # 4. Discard deletes the remote PENDING review
    disc_res = client.delete(f"/api/workspace/github/prs/17/pending-review?workspace_root={tmp_path}&pending_review_id=888")
    assert disc_res.status_code == 200
    assert disc_res.json()["discarded"] is True

    after_res = client.get(f"/api/workspace/github/prs/17/pending-review?workspace_root={tmp_path}")
    assert after_res.json()["comments"] == []
    assert after_res.json()["pendingReviewId"] is None


@pytest.mark.asyncio
async def test_fe022_gitlab_draft_notes_pending_review_and_sha_bound_approve(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    drafts: list[dict] = []
    approve_payloads: list[dict] = []
    bulk_published = {"called": False}

    async def fake_run_glab(root, *args, **kwargs):
        stdin_obj = json.loads(kwargs["stdin_bytes"]) if kwargs.get("stdin_bytes") else None
        if args[:2] == ("api", "projects/group%2Fproject/merge_requests/17"):
            return 0, json.dumps({"sha": "f" * 40, "diff_refs": {"head_sha": "f" * 40, "base_sha": "0" * 40, "start_sha": "0" * 40}}), ""
        if args[:2] == ("api", "projects/group%2Fproject/merge_requests/17/draft_notes") and "POST" in args:
            note = {"id": 301 + len(drafts), "note": stdin_obj["note"], "position": stdin_obj.get("position"), "author": {"username": "gluser"}}
            drafts.append(note)
            return 0, json.dumps(note), ""
        if args[:2] == ("api", "projects/group%2Fproject/merge_requests/17/draft_notes"):
            return 0, json.dumps(drafts), ""
        if args[:2] == ("api", "projects/group%2Fproject/merge_requests/17/draft_notes/bulk_publish"):
            bulk_published["called"] = True
            drafts.clear()
            return 0, "", ""
        if args[:2] == ("api", "projects/group%2Fproject/merge_requests/17/approve"):
            approve_payloads.append(stdin_obj)
            return 0, json.dumps({"approved": True}), ""
        raise AssertionError(f"Unexpected glab call: {args}")

    monkeypatch.setattr(github_service, "_run_glab", fake_run_glab)
    client = _build_client(monkeypatch, tmp_path)

    add_res = client.post(
        f"/api/workspace/gitlab/mrs/17/pending-review/comments?workspace_root={tmp_path}&target_host=gitlab.example.com&target_owner=group&target_repo=project",
        json={"body": "GitLab line draft", "path": "src/gl.py", "line": 4, "side": "RIGHT", "headSha": "f" * 40},
    )
    assert add_res.status_code == 200
    assert add_res.json()["comment"]["id"] == "301"

    get_res = client.get(
        f"/api/workspace/gitlab/mrs/17/pending-review?workspace_root={tmp_path}&target_host=gitlab.example.com&target_owner=group&target_repo=project",
    )
    assert get_res.status_code == 200
    assert len(get_res.json()["comments"]) == 1

    # Stale SHA approve rejected before publishing drafts
    stale = client.post(
        f"/api/workspace/gitlab/mrs/17/review?workspace_root={tmp_path}&target_host=gitlab.example.com&target_owner=group&target_repo=project",
        json={"event": "APPROVE", "body": "", "head_sha": "0" * 40, "publish_draft_notes": True},
    )
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "head_changed"
    assert bulk_published["called"] is False

    # Matching SHA publishes draft notes and binds sha to approve
    ok_res = client.post(
        f"/api/workspace/gitlab/mrs/17/review?workspace_root={tmp_path}&target_host=gitlab.example.com&target_owner=group&target_repo=project",
        json={"event": "APPROVE", "body": "", "head_sha": "f" * 40, "publish_draft_notes": True},
    )
    assert ok_res.status_code == 200
    assert bulk_published["called"] is True
    assert approve_payloads == [{"sha": "f" * 40}]


def test_main_app_routes_github_precedes_workspace_router_for_pr_and_gitlab_routes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    from backend.main import app

    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda p: Path(p).resolve() == tmp_path.resolve())
    monkeypatch.setattr("backend.main._is_runtime_authorized", lambda _req: True)
    monkeypatch.setattr(github_service, "github_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": True, "host": "github.com", "branch": "feat",
        "remote_url": "https://github.com/org/repo", "repository": "org/repo",
    }))

    async def fake_run_gh(root, *args, **kwargs):
        if args == ("api", "repos/org/repo/pulls/17"):
            return 0, json.dumps({"head": {"sha": "b" * 40}}), ""
        if args[:2] == ("api", "repos/org/repo/pulls/comments/501") and "PATCH" in args:
            return 0, json.dumps({"id": 501, "body": "Edited via main app"}), ""
        return 0, "{}", ""

    monkeypatch.setattr(github_service, "_run_gh", fake_run_gh)

    client = TestClient(app)

    # 1. Cross-provider guard in routes_github intercepts /api/workspace/github/prs/17/merge before workspace router
    cross = client.post(
        f"/api/workspace/github/prs/17/merge?workspace_root={tmp_path}&provider=gitlab",
        json={"method": "merge", "target": {"provider": "gitlab", "host": "gitlab.example.com", "owner": "g", "repo": "r"}},
    )
    assert cross.status_code == 400
    assert "Provider mismatch" in cross.json()["detail"]

    # 2. Structured head_changed 409 detail from routes_github intercepts /api/workspace/github/prs/17/review
    stale = client.post(
        f"/api/workspace/github/prs/17/review?workspace_root={tmp_path}",
        json={"event": "APPROVE", "body": "", "head_sha": "a" * 40},
    )
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "head_changed"

    # 3. Newly added comment PATCH route is live on production main app
    edit = client.patch(
        f"/api/workspace/github/prs/17/comments/501?workspace_root={tmp_path}",
        json={"body": "Edited via main app", "commentType": "review"},
    )
    assert edit.status_code == 200
    assert edit.json()["body"] == "Edited via main app"

