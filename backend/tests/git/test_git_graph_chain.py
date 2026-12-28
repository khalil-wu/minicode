"""Native Graph actions and immutable comparisons through the captured executor."""
from __future__ import annotations

import pytest

from backend.services.workspace_api_service import capture_workspace_execution
from backend.tests.executor.test_executor_editor_api import editor_server
from backend.tests.executor.test_executor_tool_admission import executor_host
from backend.tests.workspace.test_workspace_file_comparison import git, commit, repository, selected
from backend.workspace.executor_editor import ExecutorEditorService


async def action(server, name, **payload):
    status = await server.client.get("/api/workspace/git/delivery", params=server.params)
    assert status.status_code == 200, status.text
    data = status.json()
    return await server.client.post("/api/workspace/git/delivery", params=server.params, json={
        "action": name, "expected_branch": data["branch"], "expected_registration_id": data["registration_id"], **payload})


@pytest.mark.asyncio
async def test_graph_selected_commit_branch_detached_tag_and_unmerged_delete_keep_actual_owner(editor_server):
    server = editor_server
    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        async with ExecutorEditorService(context) as service:
            baseline = await repository(service)
            await service.write_bytes("tracked.txt", b"later commit\n")
            await git(service, "add", "tracked.txt")
            later = await commit(service, "Later commit")
            await service.write_bytes("untracked-user-draft.txt", b"KEEP DRAFT\n")

    response = await action(server, "branch", branch="selected-commit", commit_hash=baseline)
    assert response.status_code == 200, response.text
    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        async with ExecutorEditorService(context) as service:
            assert await git(service, "rev-parse", "HEAD") == baseline
            assert await git(service, "branch", "--show-current") == "selected-commit"
            upstream = await service.run(["git", "config", "--get", "branch.selected-commit.remote"])
            assert upstream.returncode == 1  # Native checkout -b --no-track.
            await service.write_bytes("branch-only.txt", b"unmerged branch content\n")
            await git(service, "add", "branch-only.txt")
            await commit(service, "Branch-only commit")

    response = await action(server, "tag_create", tag_name="selected-tag", message="Review annotation", commit_hash=baseline)
    assert response.status_code == 200, response.text
    response = await action(server, "checkout_ref", branch="refs/tags/selected-tag")
    assert response.status_code == 200, response.text
    response = await action(server, "checkout_ref", branch="refs/heads/main")
    assert response.status_code == 200, response.text
    unmerged = await action(server, "branch_delete", branch="selected-commit")
    assert unmerged.status_code == 409 and unmerged.json()["detail"]["code"] == "branch_not_fully_merged", unmerged.text
    response = await action(server, "branch_delete", branch="selected-commit", force_branch=True)
    assert response.status_code == 200, response.text
    active = await action(server, "branch_delete", branch="main", force_branch=True)
    assert active.status_code == 409 and "active branch" in active.text, active.text
    response = await action(server, "checkout_detached", commit_hash=baseline)
    assert response.status_code == 200, response.text
    response = await action(server, "tag_delete", tag_name="selected-tag")
    assert response.status_code == 200, response.text
    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        async with ExecutorEditorService(context) as service:
            assert await git(service, "rev-parse", "HEAD") == baseline
            assert await git(service, "branch", "--show-current") == ""
            assert await git(service, "rev-parse", "refs/heads/main") == later
            assert await git(service, "tag", "--list") == ""
            assert await service.read_bytes("untracked-user-draft.txt") == b"KEEP DRAFT\n"
    assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"


@pytest.mark.asyncio
async def test_graph_log_and_ref_comparison_keep_commit_objects_rename_deletion_and_live_draft(editor_server):
    server = editor_server
    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        async with ExecutorEditorService(context) as service:
            baseline = await repository(service)
            await service.write_bytes("tracked.txt", b"committed target\r\n")
            await git(service, "add", "tracked.txt")
            await git(service, "mv", "before.txt", "after.txt")
            await git(service, "rm", "removed.txt", "removed.bin")
            target = await commit(service, "Target state\n\nFull message")
            await git(service, "tag", "-a", "target-tag", "-m", "Annotation")
            await service.write_bytes("tracked.txt", b"LIVE DRAFT\r\n")
            await service.write_bytes("untracked.txt", b"UNTRACKED DRAFT\n")
    log = await server.client.get("/api/workspace/git/log", params=server.params)
    assert log.status_code == 200, log.text
    data = log.json()
    assert data["commits"][0]["hash"] == target
    assert data["commits"][0]["message"] == "Target state\n\nFull message"
    assert data["history_context"]["current"]["id"] == "refs/heads/main"
    assert {ref["id"] for ref in data["commits"][0]["references"]} == {"refs/heads/main", "refs/tags/target-tag"}
    params = {"source": "refs", "base_branch": baseline, "commit_sha": target}
    comparison = await server.client.get("/api/workspace/git/diff", params={**server.params, **params})
    assert comparison.status_code == 200, comparison.text
    assert comparison.json()["comparison"] == {"base_sha": baseline, "target_sha": target}
    paths = {file["path"] for file in comparison.json()["files"]}
    assert paths == {"tracked.txt", "after.txt", "removed.txt", "removed.bin"}
    for side, expected in (("old", b"base content\r\n"), ("new", b"committed target\r\n")):
        response = await selected(server, "tracked.txt", "refs", side, base_branch=baseline, commit_sha=target)
        assert response.status_code == 200 and response.content == expected, response.text
    renamed = await selected(server, "after.txt", "refs", "old", base_branch=baseline, commit_sha=target)
    assert renamed.status_code == 200 and renamed.content == b"renamed original\r\n", renamed.text
    binary = await selected(server, "removed.bin", "refs", "old", base_branch=baseline, commit_sha=target)
    assert binary.status_code == 200 and binary.content == b"\x00\xff\r\n", binary.text
    absent = await selected(server, "removed.bin", "refs", "new", base_branch=baseline, commit_sha=target)
    assert absent.status_code == 200 and absent.content == b"", absent.text
    read_only = await server.client.get("/api/workspace/git/diff", params={**server.params, **params, "for_apply": True})
    assert read_only.status_code == 422, read_only.text
    missing = await server.client.get("/api/workspace/git/diff", params={**server.params, **params, "base_branch": "missing-ref"})
    assert missing.status_code == 200 and missing.json()["reason"] == "selected_ref_unavailable", missing.text
    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        async with ExecutorEditorService(context) as service:
            assert await service.read_bytes("tracked.txt") == b"LIVE DRAFT\r\n"
            assert await service.read_bytes("untracked.txt") == b"UNTRACKED DRAFT\n"
    assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"
