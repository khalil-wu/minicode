from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from backend.sandbox.policy import SandboxEnforcement
from backend.workspace import delivery, executor_delivery
from backend.workspace.api import create_workspace_router
from backend.workspace.delivery import GitDeliveryRequest
from backend.workspace.trust import trust_created_task_directory


async def git(root: Path, *args: str, allow_failure=False):
    return await delivery.run_delivery_command(root, ["git", *args], allow_failure=allow_failure)


async def configure(root: Path):
    await git(root, "config", "user.name", "Delivery test")
    await git(root, "config", "user.email", "delivery@example.invalid")
    await git(root, "config", "pull.rebase", "false")


async def commit(root: Path, name: str, text: str):
    (root / name).write_text(text, encoding="utf-8")
    await git(root, "add", "--", name)
    await git(root, "commit", "-m", name)


async def repository(tmp_path: Path):
    root = tmp_path / "workspace"
    root.mkdir()
    await git(root, "init", "-b", "main")
    await configure(root)
    await commit(root, "base.txt", "base\n")
    remote = tmp_path / "remote.git"
    await git(tmp_path, "init", "--bare", "-b", "main", str(remote))
    await git(root, "remote", "add", "origin", str(remote))
    return root, remote


@pytest.mark.asyncio
async def test_graph_log_returns_the_full_message_for_the_commit_on_each_page(tmp_path):
    root, _ = await repository(tmp_path)
    trust_created_task_directory(root)
    parent, _, _ = await git(root, "rev-parse", "HEAD")
    message = "Graph release\n\n  保留缩进\x1e和\x1f\n\nSigned-off-by: Reviewer <test@example.invalid>\n"
    message_file = tmp_path / "message.txt"
    message_file.write_text(message + "\n", encoding="utf-8")
    await git(root, "commit", "--no-gpg-sign", "--allow-empty", "--cleanup=verbatim", "-F", str(message_file))
    full_hash, _, _ = await git(root, "rev-parse", "HEAD")
    await git(root, "tag", "graph-v1")
    await git(root, "config", "i18n.logOutputEncoding", "ISO-8859-1")

    app = FastAPI()
    app.include_router(create_workspace_router())
    params = {"workspace_root": str(root), "limit": 1}
    with TestClient(app) as client:
        first = client.get("/api/workspace/git/log", params=params)
        second = client.get("/api/workspace/git/log", params={**params, "skip": 1})

    assert first.status_code == second.status_code == 200
    latest, previous = first.json(), second.json()
    assert latest["has_more"] is True
    assert previous["has_more"] is False
    assert [entry["hash"] for entry in latest["commits"]] == [full_hash]
    assert [entry["hash"] for entry in previous["commits"]] == [parent]
    head = latest["commits"][0]
    assert head["parents"] == [parent]
    assert head["subject"] == "Graph release"
    assert "tag: graph-v1" in head["refs"]
    assert head.get("message") == message
    assert previous["commits"][0]["message"] == "base.txt"


@pytest.mark.asyncio
async def test_native_status_counts_staged_working_rename_and_literal_paths(tmp_path):
    root, _ = await repository(tmp_path)
    await commit(root, "renamed source.txt", "rename me\n")
    (root / "base.txt").write_text("index\n")
    await git(root, "add", "base.txt")
    (root / "base.txt").write_text("new buffer on disk\n")
    await git(root, "mv", "renamed source.txt", "? renamed\n目标.txt")
    (root / "untracked\nfile.txt").write_text("not staged\n")
    state = await delivery.git_delivery_status(root, include_github=False)
    assert (state["staged_count"], state["modified_count"], state["untracked_count"]) == (2, 1, 1)
    assert state["has_changes"] is True
    assert state["conflicts"] == []
    assert state["ahead"] == state["behind"] == 0
    assert state["upstream"] == ""


@pytest.mark.asyncio
@pytest.mark.parametrize("target", ["local", "executor"])
async def test_publish_and_sync_use_the_tracked_upstream_and_real_git(tmp_path, monkeypatch, target):
    root, remote = await repository(tmp_path)
    registrations, commands = [], []
    scope = SimpleNamespace(permission_profile=SimpleNamespace(enforcement=SandboxEnforcement.DISABLED))
    service = SimpleNamespace(cwd=root, context=object(), identity=lambda: {"environment_id": "accepted-host"})

    if target == "executor":
        async def executor_git(_service, *args, allow_failure=False):
            assert _service is service
            return await git(root, *args, allow_failure=allow_failure)

        async def run(_service, argv, **kwargs):
            assert _service is service
            assert kwargs["permission_scope"] is scope
            assert kwargs["shell_policy"] == "captured-policy"
            commands.append(argv)
            output, _, _ = await delivery.run_delivery_command(root, argv)
            return SimpleNamespace(stdout=output)

        monkeypatch.setattr(executor_delivery, "_git", executor_git)
        monkeypatch.setattr(executor_delivery, "require_workspace_registration", lambda owner, expected: registrations.append((owner, expected)))
        monkeypatch.setattr(executor_delivery, "executor_registration_id", lambda context: "accepted-registration")
        monkeypatch.setattr(executor_delivery, "target_programs", AsyncMock(return_value={"git": "git"}))
        monkeypatch.setattr(executor_delivery, "executor_git_environment", lambda owner: ("captured-policy", {}))
        monkeypatch.setattr(executor_delivery, "executor_git_write_scope", AsyncMock(return_value=scope))
        monkeypatch.setattr(executor_delivery, "run_workbench_command", run)
        action = lambda request: executor_delivery.executor_delivery_action(service, request)
        status = lambda: executor_delivery.executor_delivery_status(service, include_github=False)
    else:
        action = lambda request: delivery.git_delivery_action(root, request)
        status = lambda: delivery.git_delivery_status(root, include_github=False)

    await action(GitDeliveryRequest(action="publish", remote="origin", expected_branch="main", expected_registration_id="accepted-registration"))
    published = await status()
    assert published["upstream"] == "origin/main"
    assert (published["upstream_remote"], published["upstream_branch"]) == ("origin", "main")
    peer = tmp_path / "peer"
    await git(tmp_path, "clone", str(remote), str(peer))
    await configure(peer)
    await commit(peer, "peer.txt", "incoming\n")
    await git(peer, "push")
    await commit(root, "local.txt", "outgoing\n")
    await git(root, "fetch")
    diverged = await status()
    assert (diverged["ahead"], diverged["behind"]) == (1, 1)
    assert diverged["has_changes"] is False
    await action(GitDeliveryRequest(action="sync", expected_branch="main", expected_registration_id="accepted-registration"))
    synced = await status()
    assert (synced["ahead"], synced["behind"]) == (0, 0)
    assert (root / "peer.txt").read_text() == "incoming\n"
    assert (await git(root, "rev-parse", "HEAD"))[0] == (await git(tmp_path, f"--git-dir={remote}", "rev-parse", "refs/heads/main"))[0]
    if target == "executor":
        assert registrations == [(service, "accepted-registration")] * 3
        assert commands[-2:] == [["git", "pull", "--no-edit", "--", "origin", "main"], ["git", "push", "--", "origin", "HEAD:refs/heads/main"]]


@pytest.mark.asyncio
async def test_pull_fast_forwards_without_publishing_unrelated_work(tmp_path):
    root, remote = await repository(tmp_path)
    await delivery.git_delivery_action(root, GitDeliveryRequest(action="publish", remote="origin", expected_branch="main"))
    peer = tmp_path / "peer"
    await git(tmp_path, "clone", str(remote), str(peer))
    await configure(peer)
    await commit(peer, "incoming.txt", "incoming\n")
    await git(peer, "push")
    (root / "keep-draft.txt").write_text("preserve untracked\n")
    await delivery.git_delivery_action(root, GitDeliveryRequest(action="pull", expected_branch="main"))
    assert (root / "incoming.txt").read_text() == "incoming\n"
    assert (root / "keep-draft.txt").read_text() == "preserve untracked\n"
    assert (await git(root, "diff", "--cached", "--name-only"))[0] == ""


@pytest.mark.asyncio
async def test_conflict_blocks_sync_and_continue_then_resolved_merge_continues(tmp_path):
    root, _ = await repository(tmp_path)
    await delivery.git_delivery_action(root, GitDeliveryRequest(action="publish", remote="origin", expected_branch="main"))
    await git(root, "switch", "-c", "topic")
    await commit(root, "base.txt", "topic\n")
    await git(root, "switch", "main")
    await commit(root, "base.txt", "main\n")
    _, code, _ = await git(root, "merge", "--no-edit", "topic", allow_failure=True)
    assert code != 0
    state = await delivery.git_delivery_status(root, include_github=False)
    assert state["merge_in_progress"] is True
    assert state["conflicts"] == ["base.txt"]
    for action in ["sync", "merge_continue"]:
        with pytest.raises(HTTPException) as error:
            await delivery.git_delivery_action(root, GitDeliveryRequest(action=action, expected_branch="main"))
        assert error.value.status_code == 409
    (root / "base.txt").write_text("resolved\n")
    await git(root, "add", "base.txt")
    await delivery.git_delivery_action(root, GitDeliveryRequest(action="merge_continue", expected_branch="main"))
    assert (await delivery.git_delivery_status(root, include_github=False))["merge_in_progress"] is False
    assert len((await git(root, "show", "-s", "--format=%P", "HEAD"))[0].split()) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["branch", "upstream"])
async def test_sync_does_not_push_after_its_captured_branch_or_upstream_changes(tmp_path, monkeypatch, change):
    initial = {"is_git_repo": True, "branch": "main", "upstream": "origin/main", "upstream_remote": "origin", "upstream_branch": "main", "remotes": ["origin"]}
    current = {**initial, **({"branch": "other"} if change == "branch" else {"upstream_branch": "other"})}
    monkeypatch.setattr(delivery, "git_delivery_status", AsyncMock(side_effect=[initial, current]))
    run = AsyncMock(return_value=("pulled", 0, ""))
    monkeypatch.setattr(delivery, "run_delivery_command", run)
    with pytest.raises(HTTPException) as error:
        await delivery.git_delivery_action(tmp_path, GitDeliveryRequest(action="sync", expected_branch="main"))
    assert error.value.status_code == 409
    assert run.await_count == 1
    assert run.await_args.args[1][1] == "pull"


@pytest.mark.asyncio
async def test_stage_all_requires_explicit_request_and_message_before_mutating_index(tmp_path):
    root, _ = await repository(tmp_path)
    (root / "draft.txt").write_text("explicitly stage me\n")
    with pytest.raises(HTTPException) as missing_message:
        await delivery.git_delivery_action(root, GitDeliveryRequest(action="commit", expected_branch="main", stage_all=True))
    assert missing_message.value.status_code == 422
    assert (await git(root, "diff", "--cached", "--name-only"))[0] == ""
    with pytest.raises(HTTPException):
        await delivery.git_delivery_action(root, GitDeliveryRequest(action="commit", expected_branch="main", message="No implicit staging"))
    assert (await git(root, "diff", "--cached", "--name-only"))[0] == ""
    await delivery.git_delivery_action(root, GitDeliveryRequest(action="commit", expected_branch="main", message="Explicit staging", stage_all=True))
    assert "draft.txt" in (await git(root, "ls-tree", "--name-only", "HEAD"))[0]
