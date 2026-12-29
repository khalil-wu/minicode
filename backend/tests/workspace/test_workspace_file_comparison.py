"""Actual Files comparison and scoped-search HTTP reads on the captured executor."""
from __future__ import annotations

import pytest

from backend.services.workspace_api_service import capture_workspace_execution
from backend.tests.executor.test_executor_editor_api import editor_server
from backend.tests.executor.test_executor_tool_admission import executor_host
from backend.workspace.executor_editor import ExecutorEditorService


async def git(service, *args):
    result = await service.run(["git", *args])
    assert result.returncode == 0, result.stderr
    return result.stdout.decode("utf-8").strip()


async def commit(service, message):
    await git(service, "-c", "user.name=Files Test", "-c", "user.email=files@test.invalid",
        "-c", "commit.gpgsign=false", "commit", "-m", message)
    return await git(service, "rev-parse", "HEAD")


async def repository(service):
    await git(service, "init", "-b", "main")
    await git(service, "config", "user.name", "Files Test")
    await git(service, "config", "user.email", "files@test.invalid")
    await git(service, "config", "commit.gpgsign", "false")
    await service.write_bytes(".gitignore", b".minicode/\n")
    await service.write_bytes("tracked.txt", b"base content\r\n")
    await service.write_bytes("removed.txt", b"deleted original\r\n")
    await service.write_bytes("removed.bin", b"\x00\xff\r\n")
    await service.write_bytes("before.txt", b"renamed original\r\n")
    await git(service, "add", ".gitignore", "tracked.txt", "removed.txt", "removed.bin", "before.txt")
    return await commit(service, "Baseline")


async def selected(server, file, source, side="new", format="raw", **params):
    return await server.client.get("/api/workspace/git/file", params={**server.params,
        "file": file, "source": source, "side": side, "format": format, **params})


@pytest.mark.asyncio
async def test_selected_stage_worktree_deletion_rename_and_historical_bytes_use_actual_executor(editor_server):
    server = editor_server
    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        async with ExecutorEditorService(context) as service:
            await repository(service)
            await service.write_bytes("tracked.txt", b"staged content\r\n")
            await git(service, "add", "tracked.txt")
            await service.write_bytes("tracked.txt", b"worktree content\r\n")
            await git(service, "rm", "removed.txt", "removed.bin")
            await git(service, "mv", "before.txt", "after.txt")

    for source, side, expected in (("staged", "old", b"base content\r\n"), ("staged", "new", b"staged content\r\n"),
        ("unstaged", "old", b"staged content\r\n"), ("unstaged", "new", b"worktree content\r\n"),
        ("uncommitted", "old", b"base content\r\n"), ("uncommitted", "new", b"worktree content\r\n")):
        response = await selected(server, "tracked.txt", source, side)
        assert response.status_code == 200 and response.content == expected, response.text
        assert response.headers["cache-control"] == "no-cache"

    old = await selected(server, "removed.txt", "staged", "old", "preview")
    assert old.status_code == 200 and old.json()["content"] == "deleted original\r\n", old.text
    assert old.json()["file_name"] == "removed.txt"
    assert old.json()["path_uri"] == (server.host.workspace / "removed.txt").as_uri()
    assert old.json()["environment_id"] == server.params["environment_id"]
    binary = await selected(server, "removed.bin", "staged", "old")
    assert binary.status_code == 200 and binary.content == b"\x00\xff\r\n", binary.text
    absent = await selected(server, "removed.txt", "staged", "new")
    assert absent.status_code == 200 and absent.content == b"", absent.text
    renamed = await selected(server, "after.txt", "staged", "old", "preview")
    assert renamed.status_code == 200 and renamed.json()["content"] == "renamed original\r\n", renamed.text
    assert renamed.json()["file_name"] == "before.txt"
    assert not (server.host.workspace / "removed.txt").exists()

    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        async with ExecutorEditorService(context) as service:
            historical = await commit(service, "Selected historical state")
            await service.write_bytes("tracked.txt", b"different live worktree\r\n")
    for side, expected in (("old", b"base content\r\n"), ("new", b"staged content\r\n")):
        response = await selected(server, "tracked.txt", "commit", side, commit_sha=historical)
        assert response.status_code == 200 and response.content == expected, response.text
    deleted_commit = await selected(server, "removed.bin", "commit", "old", commit_sha=historical)
    assert deleted_commit.status_code == 200 and deleted_commit.content == b"\x00\xff\r\n", deleted_commit.text
    assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"
    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        assert context.permission.environment_scope.cwd_uri == server.host.workspace.as_uri()


@pytest.mark.asyncio
async def test_selected_contents_keep_actual_missing_protected_and_stale_owner_errors(editor_server, monkeypatch):
    server = editor_server
    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        async with ExecutorEditorService(context) as service:
            await repository(service)
    missing = await selected(server, "not-in-comparison.txt", "staged")
    assert missing.status_code == 404 and "not part of the selected comparison" in missing.text, missing.text
    no_commit = await selected(server, "tracked.txt", "commit")
    assert no_commit.status_code == 409, no_commit.text
    protected = await selected(server, ".git/config", "staged")
    assert protected.status_code == 403 and "protected path" in protected.text, protected.text
    outside = await selected(server, "../outside.txt", "unstaged")
    assert outside.status_code == 400 and "outside workspace root" in outside.text, outside.text
    stale = await server.client.get("/api/workspace/git/file", params={**server.params,
        "conversation_id": "different-owner", "file": "tracked.txt", "source": "staged"})
    assert stale.status_code == 409 and "owner is stale" in stale.text, stale.text
    if server.host.kind == "local":
        monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _root: False)
        untrusted = await selected(server, "tracked.txt", "staged")
        assert untrusted.status_code == 403 and "not trusted" in untrusted.text, untrusted.text


@pytest.mark.asyncio
async def test_selected_worktree_disappearance_retains_failure_instead_of_another_version(editor_server, monkeypatch):
    from backend.workspace import file_review

    server = editor_server
    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        async with ExecutorEditorService(context) as service:
            await repository(service)
            await service.write_bytes("tracked.txt", b"selected worktree\n")
    original = file_review._disk_bytes
    reads = []

    async def disappear(root, name, service, limit):
        reads.append((root, name, service.context.environment_id))
        await service.filesystem.remove(service.resolve_workspace_path(name).uri, sandbox=None)
        return await original(root, name, service, limit)

    monkeypatch.setattr(file_review, "_disk_bytes", disappear)
    response = await selected(server, "tracked.txt", "unstaged")
    assert response.status_code == 404, response.text
    assert len(reads) == 1 and reads[0][1:] == ("tracked.txt", server.params["environment_id"])
    assert not (server.host.workspace / "tracked.txt").exists()
    assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"


@pytest.mark.asyncio
async def test_browser_content_search_keeps_selected_child_and_actual_execution_owner(editor_server):
    server = editor_server
    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        async with ExecutorEditorService(context) as service:
            await service.write_bytes("selected/src/result.ts", b"first\nNEEDLE here\n")
            await service.write_bytes("outside.ts", b"NEEDLE outside\n")
            selected_root = service.cwd.joinpath("selected")
    response = await server.client.post("/api/workspace/browser-search-content", params={**server.params, "path": selected_root.uri}, json={"query": "NEEDLE", "buffers": []})
    assert response.status_code == 200, response.text
    result = response.json()
    assert [file["path"] for file in result["files"]] == ["src/result.ts"]
    assert result["files"][0]["from_buffer"] is False
    assert result["files"][0]["content"] == "first\nNEEDLE here\n"
    assert result["files"][0]["matches"][0]["line"] == 2
    assert result["files"][0]["matches"][0]["column"] == 1
    assert result["files"][0]["matches"][0]["end_column"] == 7
    assert result["environment_id"] == server.params["environment_id"]
    assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"
    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        assert context.permission.environment_scope.cwd_uri == server.host.workspace.as_uri()


@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
@pytest.mark.asyncio
async def test_projectless_browser_ancestor_search_uses_declared_namespace_without_moving_task(editor_server, tmp_path):
    from pathlib import Path
    from backend.agent.environment_runtime import resolve_environment_config, thread_environment_defaults
    from backend.agent.environment_selection import ThreadEnvironments

    server = editor_server
    conversation = server.session.conversation_repo.create_conversation(projectless_base=str(tmp_path / "projectless-tasks"),
        initial_prompt="Files ancestor search", permission_mode="bypass")
    cwd, base = Path(conversation.execution_cwd), Path(conversation.projectless_browser_root)
    permission = server.session.permission_context_for_conversation(conversation, source="files-ancestor-search")
    owner = ThreadEnvironments.retarget(server.host.manager,
        thread_environment_defaults(permission, server.session.config.config_layer_stack), resolve_config=resolve_environment_config,
        attachment=server.host.environments.primary(), cwd=cwd.as_uri(), workspace_roots=(cwd.as_uri(),))
    runtime = server.manager.execution_contexts.thread_runtime(server.session.conversation_repo.store_instance_id(), conversation.id)
    runtime.thread_environments = owner
    server.session.active_conversation_id = conversation.id
    server.session.session_lifecycle.workspace_root = cwd
    async with capture_workspace_execution(server.session, conversation.id) as context:
        async with ExecutorEditorService(context) as service:
            await service.write_bytes("outputs/match.md", b"NEEDLE from actual task\n")
    params = {"session_id": server.session.session_id, "conversation_id": conversation.id, "workspace_root": str(cwd), "path": str(base)}
    response = await server.client.post("/api/workspace/browser-search-content", params=params, json={"query": "NEEDLE", "buffers": []})
    assert response.status_code == 200, response.text
    result = response.json()
    expected = f"{cwd.relative_to(base).as_posix()}/outputs/match.md"
    assert [file["path"] for file in result["files"]] == [expected]
    assert result["workspace_root"] == str(base)
    assert result["files"][0]["content"] == "NEEDLE from actual task\n"
    async with capture_workspace_execution(server.session, conversation.id) as context:
        assert context.permission.environment_scope.cwd_uri == cwd.as_uri()
    stored = server.session.conversation_repo.get_conversation_summary(conversation.id)
    assert stored.execution_cwd == str(cwd) and stored.projectless_browser_root == str(base) and stored.workspace_root == ""
