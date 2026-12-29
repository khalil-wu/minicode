"""Real HTTP/WebSocket ingress with an actual session and local/Source executor."""
from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import replace
import errno
import json
import socket
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import time

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
import httpx
import pytest
import pytest_asyncio
from starlette.requests import Request
import uvicorn
from websockets.asyncio.client import connect

from backend.api import _state
from backend.api.auth import (
    _is_workspace_raw_token_authorized,
    _workspace_raw_canonical_signature,
    _workspace_raw_token_signature,
)
from backend.artifact.store import ArtifactStore
from backend.config import PermissionSettings
from backend.permissions.checker import PermissionChecker
from backend.services.workspace_api_service import capture_workspace_execution
from backend.tests.executor.test_executor_tool_admission import executor_host
from backend.workspace.api import create_workspace_router
from backend.workspace.executor_editor import ExecutorEditorService
from backend.workspace.executor_service import ExecutorWorkspaceService
from backend.workspace.trust import trust_created_task_directory
from backend.ws.handler import WebSocketSession
from backend.ws.manager import WebSocketManager


@pytest_asyncio.fixture
async def editor_server(executor_host, tmp_path, monkeypatch):
    host = executor_host
    view_root = tmp_path / "controller-view"
    view_root.mkdir()
    (view_root / "same.txt").write_text("controller must remain untouched\n", encoding="utf-8")
    (host.workspace / "same.txt").write_bytes(b"actual executor\r\n")
    trust_created_task_directory(host.workspace)
    trust_created_task_directory(view_root)
    manager = WebSocketManager()
    monkeypatch.setattr(_state, "ws_manager", manager)
    app = FastAPI()
    app.include_router(create_workspace_router())
    started = asyncio.Event()
    holder = SimpleNamespace(host=host, view=view_root, manager=manager)

    @app.websocket("/owned-editor")
    async def owned_socket(websocket: WebSocket):
        await websocket.accept()
        owner = WebSocketSession("editor-session", websocket, None, ArtifactStore(storage_dir=tmp_path / "editor-artifacts"),
            host.registry, PermissionChecker(PermissionSettings(), view_root), host.context.model_execution.config,
            mcp_manager=None, environment_manager=host.manager, ws_manager=manager,
            window_instance_id="owned-editor-window", window_owner_id="owned-editor-owner", window_binding_token="owned-editor-binding")
        holder.session = owner
        conversation = owner.conversation_repo.create_conversation(conversation_id="editor-conversation", title="Owned editor",
            workspace_root=str(view_root), execution_cwd=str(view_root), permission_mode="bypass")
        owner.active_conversation_id = conversation.id
        owner.session_lifecycle.workspace_root = view_root
        manager._sessions[owner.session_id] = owner
        runtime = manager.execution_contexts.thread_runtime(owner.conversation_repo.store_instance_id(), conversation.id)
        runtime.thread_environments = host.owner
        holder.runtime = runtime
        started.set()
        try:
            await owner.command_dispatcher.run(owner.connection_generation)
        except WebSocketDisconnect:
            pass
        finally:
            await owner.session_lifecycle.shutdown(reason="owned-editor-test")

    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off"))
    running = asyncio.create_task(server.serve(sockets=[listener]))
    try:
        async with asyncio.timeout(15):
            while not server.started:
                await asyncio.sleep(0.01)
        async with connect(f"ws://127.0.0.1:{port}/owned-editor") as websocket:
            await asyncio.wait_for(started.wait(), 10)
            async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}") as client:
                holder.client, holder.websocket = client, websocket
                holder.params = {"workspace_root": str(view_root), "session_id": holder.session.session_id,
                    "conversation_id": holder.session.active_conversation_id, "environment_id": host.environments.primary().selection.environment_id}
                yield holder
    finally:
        server.should_exit = True
        await asyncio.wait_for(running, 15)
        await manager.shutdown(reason="owned-editor-fixture")


@pytest.mark.asyncio
async def test_http_editor_bytes_hash_rename_preview_and_dirty_search_use_accepted_target(editor_server, monkeypatch):
    server = editor_server
    read = await server.client.get("/api/workspace/file", params={**server.params, "path": "same.txt"})
    assert read.status_code == 200, read.text
    file = read.json()
    assert file["content"] == "actual executor\r\n" and file["path_uri"] == (server.host.workspace / "same.txt").as_uri()
    assert file["environment_id"] == server.params["environment_id"]
    stale = await server.client.put("/api/workspace/file/compare-write", params=server.params,
        json={"path": file["path_uri"], "expected_hash": "stale", "content": "wrong"})
    assert stale.status_code == 409
    saved = await server.client.put("/api/workspace/file/compare-write", params=server.params,
        json={"path": file["path_uri"], "expected_hash": file["content_hash"], "content": "saved executor\r\n"})
    assert saved.status_code == 200, saved.text
    raw = await server.client.get("/api/workspace/raw", params={**server.params, "path": file["path_uri"]})
    assert raw.content == b"saved executor\r\n"
    preview = await server.client.get("/api/workspace/preview", params={**server.params, "path": "same.txt"})
    assert preview.status_code == 200 and "saved executor" in preview.json()["content"], preview.text
    completed = []
    current_config = replace(server.session.config)
    config_cwds = []
    def current_editor_config(*, cwd):
        config_cwds.append(cwd)
        return current_config
    monkeypatch.setattr("backend.config.load_config", current_editor_config)
    class CompletionAdapter:
        async def side_query(self, messages, *, options, turn_context):
            assert options.operation == "editor_inline_complete"
            body = json.loads(messages[-1].content)
            assert body["file"] == "same.txt" and body["prefix"] == "unsaved prefix"
            return "owned completion"
        async def aclose(self):
            completed.append("closed")
    def completion_factory(config, *_args, **_kwargs):
        assert config is current_config
        return CompletionAdapter()
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", completion_factory)
    inline = await server.client.post("/api/workspace/inline-completion", params=server.params,
        json={"path": file["path_uri"], "prefix": "unsaved prefix", "suffix": "unchanged suffix"})
    assert inline.status_code == 200 and inline.json()["text"] == "owned completion", inline.text
    assert inline.json()["path_uri"] == file["path_uri"] and inline.json()["environment_id"] == server.params["environment_id"]
    assert completed == ["closed"]
    assert config_cwds == [server.view.resolve()]
    (server.host.workspace / ".minicode").mkdir()
    (server.host.workspace / ".minicode/launch.json").write_text('{"configurations": []}', encoding="utf-8")
    launch_tree = await server.client.get("/api/workspace/tree", params={**server.params, "path": ".minicode"})
    assert launch_tree.status_code == 200 and launch_tree.json()["entries"][0]["name"] == "launch.json", launch_tree.text
    launch_file = await server.client.get("/api/workspace/file", params={**server.params, "path": ".minicode/launch.json"})
    assert launch_file.status_code == 200, launch_file.text
    search = await server.client.post("/api/workspace/search-content", params=server.params, json={"query": "unsaved", "buffers": [
        {"path": "same.txt", "content": "unsaved draft", "original": "saved executor\r\n", "content_hash": saved.json()["content_hash"]}]})
    assert search.status_code == 200 and search.json()["files"][0]["from_buffer"], search.text
    assert (server.host.workspace / "same.txt").read_bytes() == b"saved executor\r\n"
    created = await server.client.post("/api/workspace/directory", params=server.params, json={"path": "new-folder"})
    assert created.status_code == 200, created.text
    moved = await server.client.post("/api/workspace/rename", params=server.params, json={"path": "same.txt", "new_path": "new-folder/moved.txt"})
    assert moved.status_code == 200, moved.text
    tree = await server.client.get("/api/workspace/tree", params={**server.params, "path": "new-folder"})
    assert tree.status_code == 200 and tree.json()["entries"][0]["path_uri"] == (server.host.workspace / "new-folder/moved.txt").as_uri(), tree.text
    entry = tree.json()["entries"][0]
    assert entry["size_bytes"] == len(b"saved executor\r\n")
    assert entry["modified_at"] and not entry["is_dir"]
    assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"
    removed = await server.client.delete("/api/workspace/path", params={**server.params, "path": "new-folder", "recursive": True})
    assert removed.status_code == 200 and not (server.host.workspace / "new-folder").exists(), removed.text


@pytest.mark.asyncio
async def test_http_search_disconnect_drains_the_original_captured_scan(editor_server, monkeypatch):
    server = editor_server
    for number in range(20):
        (server.host.workspace / f"scan-{number:02}.ts").write_text("NEEDLE\n", encoding="utf-8")
    original = ExecutorEditorService.read_indexed_text
    entered, released = [], []
    batch = asyncio.Event()
    drained = asyncio.Event()
    blocked = asyncio.Event()

    async def read_text(service, path):
        result = await original(service, path)
        entered.append((service.environment, path.uri))
        if len(entered) == 8:
            batch.set()
        try:
            await blocked.wait()
            return result
        finally:
            released.append(path.uri)
            if len(released) == 8:
                drained.set()

    monkeypatch.setattr(ExecutorEditorService, "read_indexed_text", read_text)
    request = asyncio.create_task(server.client.post("/api/workspace/search-content", params=server.params, json={"query": "NEEDLE"}))
    try:
        await asyncio.wait_for(batch.wait(), 10)
        request.cancel()
        with pytest.raises(asyncio.CancelledError):
            await request
        await asyncio.wait_for(drained.wait(), 10)
        assert len(entered) == len(released) == 8
        assert len({id(environment) for environment, _ in entered}) == 1
        assert all(uri.startswith(server.host.workspace.as_uri() + "/") for _, uri in entered)
    finally:
        request.cancel()
        await asyncio.gather(request, return_exceptions=True)


async def _owned_worktree_repository(service):
    async def git(*args):
        result = await service.run(["git", *args])
        assert result.returncode == 0, result.stderr

    await git("init", "-b", "main")
    await service.write_bytes("nested 用户 % #/tracked.txt", b"actual checkout content\n")
    await service.write_bytes(".gitignore", b".minicode/\n")
    await git("add", "nested 用户 % #/tracked.txt", ".gitignore")
    await git("-c", "user.name=Owned Test", "-c", "user.email=owned@test.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Owned checkout")
    return git


@pytest.mark.asyncio
async def test_projectless_browser_file_identity_and_task_relative_new_file_diff_keep_distinct_roots(editor_server, tmp_path):
    from backend.agent.environment_runtime import resolve_environment_config, thread_environment_defaults
    from backend.agent.environment_selection import ThreadEnvironments

    server = editor_server
    if server.host.kind != "local":
        pytest.skip("Projectless task minting and its declared browser root are local desktop capabilities")
    conversation = server.session.conversation_repo.create_conversation(projectless_base=str(tmp_path / "projectless-tasks"),
        initial_prompt="markdown alignment check", permission_mode="bypass")
    cwd, base = Path(conversation.execution_cwd), Path(conversation.projectless_browser_root)
    permission = server.session.permission_context_for_conversation(conversation, source="projectless-file-chain")
    owner = ThreadEnvironments.retarget(server.host.manager,
        thread_environment_defaults(permission, server.session.config.config_layer_stack), resolve_config=resolve_environment_config,
        attachment=server.host.environments.primary(), cwd=cwd.as_uri(), workspace_roots=(cwd.as_uri(),))
    runtime = server.manager.execution_contexts.thread_runtime(server.session.conversation_repo.store_instance_id(), conversation.id)
    runtime.thread_environments = owner
    server.session.active_conversation_id = conversation.id
    server.session.session_lifecycle.workspace_root = cwd
    content = "# 对齐验收\n右侧栏最近产物验收\n"
    async with capture_workspace_execution(server.session, conversation.id) as context:
        assert context.permission.environment_scope.cwd_uri == cwd.as_uri()
        async with ExecutorEditorService(context) as service:
            await _owned_worktree_repository(service)
            await service.write_bytes("outputs/alignment-check.md", content.encode("utf-8"))
    params = {"session_id": server.session.session_id, "conversation_id": conversation.id, "execution_cwd": str(cwd)}
    relative_task = cwd.relative_to(base).as_posix()
    browser_path = f"{relative_task}/outputs/alignment-check.md"
    tree = await server.client.get("/api/workspace/browser-tree", params={**params, "path": relative_task})
    assert tree.status_code == 200, tree.text
    assert tree.json()["workspace_root"] == str(base)
    assert next(entry for entry in tree.json()["entries"] if entry["name"] == "outputs")["path"] == f"{relative_task}/outputs"
    for endpoint in ("browser-file", "browser-preview"):
        result = await server.client.get(f"/api/workspace/{endpoint}", params={**params, "path": browser_path})
        assert result.status_code == 200 and result.json()["content"] == content, result.text
        assert result.json()["path_uri"] == (cwd / "outputs/alignment-check.md").as_uri()
    raw = await server.client.get("/api/workspace/browser-raw", params={**params, "path": browser_path})
    assert raw.status_code == 200 and raw.content == content.encode("utf-8"), raw.text
    wrong_namespace = await server.client.get("/api/workspace/browser-preview", params={**params, "path": "outputs/alignment-check.md"})
    assert wrong_namespace.status_code == 404, "The server must keep its declared browser root instead of searching or moving the cwd"
    search = await server.client.get("/api/workspace/browser-search", params={**params, "query": "alignment"})
    assert search.status_code == 200 and browser_path in [entry["path"] for entry in search.json()["results"]], search.text
    git_params = {"session_id": server.session.session_id, "conversation_id": conversation.id, "workspace_root": str(cwd)}
    branches = await server.client.get("/api/workspace/git/branches", params=git_params)
    assert branches.status_code == 200 and branches.json()["is_git_repo"] is True, branches.text
    diff = await server.client.get("/api/workspace/git/diff", params={**git_params, "file": "outputs/alignment-check.md", "base_ref": "HEAD"})
    assert diff.status_code == 200 and "outputs/alignment-check.md" in diff.json()["diff"], diff.text
    assert "+# 对齐验收" in diff.json()["diff"] and browser_path not in diff.json()["diff"]
    async with capture_workspace_execution(server.session, conversation.id) as context:
        assert context.permission.environment_scope.cwd_uri == cwd.as_uri()
    stored = server.session.conversation_repo.get_conversation_summary(conversation.id)
    assert stored.execution_cwd == str(cwd) and stored.projectless_browser_root == str(base) and stored.workspace_root == ""


@pytest.mark.parametrize("checkout", ["main", "linked"])
@pytest.mark.asyncio
async def test_http_worktree_nested_paths_identify_checkout_without_retargeting_scope(editor_server, monkeypatch, checkout):
    from backend.agent.environment_runtime import resolve_environment_config, thread_environment_defaults
    from backend.agent.environment_selection import ThreadEnvironments
    from backend.workspace import executor_git

    server = editor_server
    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as context:
        async with ExecutorEditorService(context) as service:
            git = await _owned_worktree_repository(service)
            linked = service.cwd.joinpath(".minicode/worktrees/linked 用户 % #")
            await git("-c", "core.autocrlf=false", "worktree", "add", "-b", "owned-linked", linked.native)
            selected = service.cwd if checkout == "main" else linked
            nested = selected.joinpath("nested 用户 % #")
    params = server.params
    if checkout == "linked":
        owner_path = selected.uri if server.host.kind == "source" else selected.native
        conversation = server.session.conversation_repo.create_conversation(conversation_id="linked-worktree",
            title="Linked worktree", workspace_root=owner_path, worktree_path=owner_path, execution_cwd=owner_path,
            permission_mode="bypass")
        permission = server.session.permission_context_for_conversation(conversation, source="owned-linked-worktree")
        owner = ThreadEnvironments.retarget(server.host.manager,
            thread_environment_defaults(permission, server.session.config.config_layer_stack), resolve_config=resolve_environment_config,
            attachment=server.host.environments.primary(), cwd=selected.uri, workspace_roots=(selected.uri,))
        runtime = server.manager.execution_contexts.thread_runtime(server.session.conversation_repo.store_instance_id(), conversation.id)
        runtime.thread_environments = owner
        server.session.active_conversation_id = conversation.id
        server.session.session_lifecycle.workspace_root = selected.to_local_path() if server.host.kind == "local" else None
        if server.host.kind == "local":
            trust_created_task_directory(selected.to_local_path())
        params = {**server.params, "conversation_id": conversation.id, "workspace_root": selected.uri}
    async with capture_workspace_execution(server.session, params["conversation_id"]) as context:
        async with ExecutorEditorService(context) as service:
            assert service.cwd == selected
            calls = []
            original_metadata = executor_git.run_executor_git_metadata

            async def metadata(captured, args, **kwargs):
                calls.append((captured.context.permission.environment_scope, captured.cwd, kwargs["cwd"]))
                return await original_metadata(captured, args, **kwargs)

            monkeypatch.setattr(executor_git, "run_executor_git_metadata", metadata)
            for path in (nested.native, nested.uri):
                response = await server.client.get("/api/workspace/git/worktree", params={**params, "path": path})
                assert response.status_code == 200, response.text
                result = response.json()
                display = selected.uri if server.host.kind == "source" else selected.native
                assert result["is_git_repo"] and result["is_worktree"] == (checkout == "linked")
                assert result["current_path"] == display
                assert result["current_branch"] == ("main" if checkout == "main" else "owned-linked")
                assert result["path_uri"] == nested.uri
                current = [entry for entry in result["worktrees"] if entry["is_current"]]
                assert len(current) == 1 and current[0]["path_uri"] == selected.uri
                assert current[0]["is_main"] == (checkout == "main") and not current[0]["can_remove"]
                assert result["worktree_count"] == 2
            assert calls and all(scope == context.permission.environment_scope and cwd == nested and requested == nested
                for scope, cwd, requested in calls)
            assert await service.read_bytes(selected.joinpath("nested 用户 % #/tracked.txt")) == b"actual checkout content\n"
    assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"


@pytest.mark.parametrize("repository", [True, False])
@pytest.mark.asyncio
async def test_http_projectless_worktree_keeps_task_cwd_and_empty_project_scope(editor_server, repository):
    from backend.agent.environment_runtime import resolve_environment_config, thread_environment_defaults
    from backend.agent.environment_selection import ThreadEnvironments

    server = editor_server
    previous_id = server.params["conversation_id"]
    async with capture_workspace_execution(server.session, previous_id) as context:
        async with ExecutorEditorService(context) as service:
            if repository:
                await _owned_worktree_repository(service)
            root = service.cwd
            task = root.joinpath("2026-10-18/new-chat")
            await service.write_bytes(task.joinpath("task.txt"), b"owned task\n")
    conversation = server.session.conversation_repo.create_conversation(conversation_id="projectless-worktree",
        title="Projectless worktree", workspace_root="", worktree_path="", execution_cwd=task.uri if server.host.kind == "source" else task.native,
        permission_mode="bypass")
    permission = server.session.permission_context_for_conversation(conversation, source="owned-projectless-worktree")
    owner = ThreadEnvironments.retarget(server.host.manager,
        thread_environment_defaults(permission, server.session.config.config_layer_stack), resolve_config=resolve_environment_config,
        attachment=server.host.environments.primary(), cwd=task.uri, workspace_roots=())
    runtime = server.manager.execution_contexts.thread_runtime(server.session.conversation_repo.store_instance_id(), conversation.id)
    runtime.thread_environments = owner
    server.session.active_conversation_id = conversation.id
    server.session.session_lifecycle.workspace_root = None
    if server.host.kind == "local":
        trust_created_task_directory(task.to_local_path())
    params = {**server.params, "conversation_id": conversation.id, "workspace_root": task.uri}
    response = await server.client.get("/api/workspace/git/worktree", params=params)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["is_git_repo"] is repository and result["path_uri"] == task.uri
    if repository:
        assert result["current_path"] == (root.uri if server.host.kind == "source" else root.native)
        assert result["current_branch"] == "main" and not result["is_worktree"]
        assert len(result["worktrees"]) == 1 and result["worktrees"][0]["is_current"]
        assert not result["worktrees"][0]["can_remove"]
    else:
        assert result["worktrees"] == [] and result["worktree_count"] == 0
    stale = await server.client.get("/api/workspace/git/worktree", params={**params, "workspace_root": root.uri})
    assert stale.status_code == 409 and "owner is stale" in stale.text
    outside = await server.client.get("/api/workspace/file", params={**params, "path": root.joinpath("same.txt").uri})
    assert outside.status_code == 400 and "outside workspace root" in outside.text
    unchanged = server.session.conversation_repo.get_conversation_summary(conversation.id)
    assert unchanged.workspace_root == "" and unchanged.worktree_path == ""
    assert unchanged.execution_cwd == (task.uri if server.host.kind == "source" else task.native)
    async with capture_workspace_execution(server.session, conversation.id) as captured:
        assert captured.permission.environment_scope.cwd_uri == task.uri
        assert captured.permission.environment_scope.workspace_root_uris == ()


@pytest.mark.asyncio
async def test_http_index_git_and_stale_owner_do_not_read_the_controller(editor_server):
    server = editor_server
    (server.host.workspace / "module.ts").write_text("export const actual = true;\n", encoding="utf-8")
    indexed = await server.client.get("/api/workspace/project-index", params=server.params)
    assert indexed.status_code == 200, indexed.text
    assert any(file["path"] == "module.ts" and "actual" in file["content"] for file in indexed.json()["files"])
    async with capture_workspace_execution(server.session, server.params["conversation_id"], environment_id=server.params["environment_id"]) as context:
        async with ExecutorWorkspaceService(context) as service:
            result = await service.run(["git", "init"])
            assert result.returncode == 0, result.stderr
    status = await server.client.get("/api/workspace/git/status", params=server.params)
    assert status.status_code == 200 and "module.ts" in status.json()["untracked"], status.text
    patch = await server.client.get("/api/workspace/git/diff", params={**server.params, "file": "module.ts"})
    assert patch.status_code == 200 and "+export const actual" in patch.json()["diff"], patch.text
    inventory = await server.client.get("/api/workspace/git/worktree", params=server.params)
    assert inventory.status_code == 200 and inventory.json()["current_path"] == (
        server.host.workspace.as_uri() if server.host.kind == "source" else str(server.host.workspace)), inventory.text
    assert inventory.json()["environment_id"] == server.params["environment_id"]
    assert inventory.json()["worktrees"][0]["path_uri"] == server.host.workspace.as_uri()
    old = server.session.active_conversation_id
    server.session.active_conversation_id = "another-conversation"
    stale = await server.client.put("/api/workspace/file/compare-write", params=server.params,
        json={"path": "same.txt", "expected_hash": "", "content": "must not write"})
    assert stale.status_code == 409 and "owner is stale" in stale.text
    server.session.active_conversation_id = old
    await server.host.owner.update_selections(())
    empty = await server.client.get("/api/workspace/file", params={**{key: value for key, value in server.params.items() if key != "environment_id"}, "path": "same.txt"})
    assert empty.status_code == 409 and "No usable execution environment" in empty.text, empty.text
    original_manager = server.session.environment_manager
    server.session.environment_manager = None
    try:
        missing_manager = await server.client.get("/api/workspace/file", params={**server.params, "path": "same.txt"})
        assert missing_manager.status_code == 503 and "No usable execution environment" in missing_manager.text, missing_manager.text
    finally:
        server.session.environment_manager = original_manager
    assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"


@pytest.mark.parametrize("denied_read", [False, True])
@pytest.mark.asyncio
async def test_confirm_http_git_metadata_keeps_accepted_executor_and_real_read_restrictions(editor_server, denied_read, monkeypatch):
    from backend.sandbox.policy import (FileSystemAccessMode, FileSystemPath, FileSystemSandboxEntry,
        FileSystemSandboxPolicy, FileSystemSpecialPath, PermissionProfile)
    server = editor_server
    if denied_read and server.host.environments.primary().peer_info["platformOs"] != "windows":
        pytest.skip("Exercises the Windows unelevated sandbox's real deny-read rejection")
    async with capture_workspace_execution(server.session, server.params["conversation_id"], environment_id=server.params["environment_id"]) as context:
        async with ExecutorWorkspaceService(context) as service:
            initialized = await service.run(["git", "init"])
            assert initialized.returncode == 0, initialized.stderr
    captured_scopes, filesystem_scopes, starts, processes = [], [], [], []

    @asynccontextmanager
    async def managed_capture(*args, **kwargs):
        async with capture_workspace_execution(*args, **kwargs) as original:
            entries = [
                FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.ROOT), FileSystemAccessMode.READ),
                FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.PROJECT_ROOTS), FileSystemAccessMode.WRITE),
            ]
            if denied_read:
                entries.append(FileSystemSandboxEntry(FileSystemPath("path", (server.host.workspace / "private.txt").as_uri()), FileSystemAccessMode.DENY))
            scope = replace(original.permission.environment_scope,
                permission_profile=PermissionProfile.managed(FileSystemSandboxPolicy.restricted(entries)))
            captured_scopes.append(scope)
            yield replace(original, permission=replace(original.permission, mode="confirm", environment_scope=scope))

    original_start = server.host.environments.primary().environment.process.start
    async def observed_start(argv, cwd, **kwargs):
        starts.append((argv, cwd, kwargs["sandbox"]))
        assert kwargs["sandbox"] is None
        process = await original_start(argv, cwd, **kwargs)
        processes.append(process)
        return process

    original_metadata = server.host.environments.primary().environment.filesystem.get_metadata
    async def observed_metadata(path, **kwargs):
        filesystem_scopes.append(kwargs["sandbox"])
        assert kwargs["sandbox"] == captured_scopes[-1].sandbox_context()
        return await original_metadata(path, **kwargs)

    def no_account(*_args, **_kwargs):
        raise AssertionError("Fixed full-read UI metadata must not acquire sandbox accounts")

    monkeypatch.setattr("backend.services.workspace_api_service.capture_workspace_execution", managed_capture)
    monkeypatch.setattr(server.host.environments.primary().environment.process, "start", observed_start)
    monkeypatch.setattr(server.host.environments.primary().environment.filesystem, "get_metadata", observed_metadata)
    monkeypatch.setattr("backend.sandbox.windows_native.discover_runtime", no_account)
    for endpoint in ("status", "diff", "worktree"):
        response = await server.client.get(f"/api/workspace/git/{endpoint}", params=server.params)
        if denied_read:
            detail = response.json()["detail"]
            if server.host.kind == "local":
                assert response.status_code == 503, response.text
                assert detail["code"] == "sandbox_unavailable"
                assert detail["environment_id"] == server.params["environment_id"]
                assert "cannot enforce filesystem read restrictions" in detail["message"]
            else:
                assert response.status_code == 502, response.text
                assert detail["executor_code"] == -32600
                assert "refusing to run unsandboxed" in detail["message"]
            assert not starts
        else:
            assert response.status_code == 200, response.text
            assert response.json()["is_git_repo"] is True
            assert response.json()["environment_id"] == server.params["environment_id"]
            assert response.json()["path_uri"] == server.host.workspace.as_uri()
            if endpoint == "status":
                assert "same.txt" in response.json()["untracked"]
            if endpoint == "diff":
                assert "+actual executor" in response.json()["diff"]
    assert filesystem_scopes
    if not denied_read:
        assert starts and all(cwd == server.host.workspace.as_uri() for _, cwd, _ in starts)
    assert all(scope.has_full_disk_read_access() is not denied_read for scope in captured_scopes)
    assert all(process.closed and process.released for process in processes)
    assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"


@pytest.mark.asyncio
async def test_real_ws_checkpoint_list_and_rewind_use_selected_environment_uri(editor_server):
    server = editor_server
    target = server.host.workspace / "same.txt"
    async with capture_workspace_execution(server.session, server.params["conversation_id"], environment_id=server.params["environment_id"]) as context:
        record = await server.session.checkpoint_manager.snapshot(tool_name="write_file", args={"file_path": "same.txt"},
            workspace_root=server.view, conversation_id=server.params["conversation_id"], execution_context=context)
    target.write_bytes(b"changed on executor\r\n")
    async def request(kind, expected, **fields):
        await server.websocket.send(json.dumps({"type": kind, "conversation_id": server.params["conversation_id"],
            "workspace_root": str(server.view), "environment_id": server.params["environment_id"],
            "cwd_uri": server.host.workspace.as_uri(), **fields}))
        async with asyncio.timeout(10):
            while True:
                item = json.loads(await server.websocket.recv())
                if item["type"] == "command.result" and item.get("level") == "error":
                    pytest.fail(str(item))
                if item["type"] == expected:
                    return item
    listed = await request("checkpoint.list", "checkpoint.list")
    assert listed["checkpoints"][0]["metadata"]["environment_id"] == server.params["environment_id"]
    rewound = await request("checkpoint.rewind", "checkpoint.rewound", checkpoint_id=record.id)
    assert rewound["checkpoint"]["metadata"]["cwd_uri"] == server.host.workspace.as_uri()
    assert target.read_bytes() == b"actual executor\r\n"
    assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"


@pytest.mark.asyncio
async def test_real_ws_checkpoint_list_keeps_healthy_record_and_reports_corruption(editor_server):
    server = editor_server
    manager = server.session.checkpoint_manager
    async with capture_workspace_execution(server.session, server.params["conversation_id"], environment_id=server.params["environment_id"]) as context:
        healthy = await manager.snapshot(tool_name="write_file", args={"file_path": "same.txt"},
            workspace_root=server.view, conversation_id=server.params["conversation_id"], execution_context=context)
        broken = await manager.snapshot(tool_name="write_file", args={"file_path": "same.txt"},
            workspace_root=server.view, conversation_id=server.params["conversation_id"], execution_context=context)
    damaged_path = manager._store._path_for(broken.id)
    damaged_path.write_bytes(b"{broken")
    await server.websocket.send(json.dumps({"type": "checkpoint.list", "conversation_id": server.params["conversation_id"],
        "workspace_root": str(server.view), "environment_id": server.params["environment_id"],
        "cwd_uri": server.host.workspace.as_uri()}))
    received = {}
    async with asyncio.timeout(10):
        while "checkpoint.list" not in received or "checkpoint.list.incomplete" not in received:
            event = json.loads(await server.websocket.recv())
            if event.get("type") == "checkpoint.list":
                received["checkpoint.list"] = event
            if event.get("type") == "error" and event.get("error_code") == "checkpoint.list.incomplete":
                received["checkpoint.list.incomplete"] = event
    assert [item["id"] for item in received["checkpoint.list"]["checkpoints"]] == [healthy.id]
    assert "conversation_id" not in received["checkpoint.list.incomplete"]
    assert damaged_path.read_bytes() == b"{broken"


@pytest.mark.parametrize("executor_host", ["source"], indirect=True)
@pytest.mark.parametrize("cleanup_pending", [False, True])
@pytest.mark.asyncio
async def test_independent_executor_reports_real_target_server_start_failure_without_controller_server(
    editor_server, monkeypatch, cleanup_pending,
):
    from backend.lsp.editor import EditorLanguageProcess, editor_language_servers
    from backend.lsp.executor_editor import ExecutorLanguageProcess

    async def no_controller_server(*args, **kwargs):
        raise AssertionError("An independent executor document cannot enter the controller LSP client")
    monkeypatch.setattr(EditorLanguageProcess, "spawn_interactive", no_controller_server)
    cleanup = ExecutorLanguageProcess.cleanup
    attempts = []

    async def record_cleanup(runner):
        attempts.append(runner)
        if cleanup_pending and len(attempts) == 1:
            return False
        return await cleanup(runner)

    monkeypatch.setattr(ExecutorLanguageProcess, "cleanup", record_cleanup)
    directory = editor_server.host.workspace / ".minicode"
    directory.mkdir()
    (directory / "language-servers.json").write_text(json.dumps({"language_servers": {
        "python": {"argv": ["minicode-owned-missing-target-language-server"]}}}), encoding="utf-8")
    try:
        response = await editor_server.client.post("/api/workspace/language", params=editor_server.params,
            headers={"x-minicode-window-binding-token": "owned-editor-binding"}, json={
                "method": "hover", "window_owner_id": "owned-editor-owner", "window_instance_id": "owned-editor-window",
                "client_id": "owned-editor-client", "snapshot_revision": 1, "documents": [{"path": "same.py", "content": "unsaved = True",
                    "document_id": "owned-model", "model_version": 1, "language": "python"}], "line": 0, "character": 1})
        assert response.status_code == 502, response.text
        # exec-server/src/local_process.rs returns err.to_string() from the
        # real peer, which runs on this machine with its native spawn errors.
        message = "program not found" if os.name == "nt" else f"{os.strerror(errno.ENOENT)} (os error {errno.ENOENT})"
        assert response.json()["detail"] == {"message": message, "executor_code": -32603}
        runner, = attempts
        assert not editor_language_servers.operations
        if cleanup_pending:
            client, = editor_language_servers.clients.values()
            assert client._sandbox_runner is runner and client.startup_cleanup_pending
            assert not runner.lease.released
        else:
            assert runner.lease.released and not editor_language_servers.clients
    finally:
        await editor_language_servers.shutdown()
    assert attempts == [runner] * (2 if cleanup_pending else 1)
    assert runner.lease.released and not editor_language_servers.clients


def test_signed_workspace_raw_owner_cannot_be_retargeted(monkeypatch):
    monkeypatch.setenv("MINICODE_RUNTIME_TOKEN", "owned-raw-secret")
    expires = int(time.time()) + 300
    root, path = "C:/view", "file:///remote/target/image.png"
    owner = {"session_id": "session", "conversation_id": "conversation", "environment_id": "target"}
    signature = _workspace_raw_canonical_signature(path, root, expires, "owned-raw-secret", **owner)
    legacy_signature = _workspace_raw_token_signature(path, root, expires, "owned-raw-secret", **owner)
    from urllib.parse import urlencode
    def request(values, *, sig=signature):
        return Request({"type": "http", "method": "GET", "path": "/api/workspace/raw", "headers": [],
            "query_string": urlencode({"path": path, "workspace_root": root, "raw_token": f"{expires}.{sig}", **values}).encode()})
    assert _is_workspace_raw_token_authorized(request(owner))
    assert not _is_workspace_raw_token_authorized(request({**owner, "environment_id": "other"}))
    # Legacy colon-delimited signatures are rejected when fields contain colons (e.g. file:// URI).
    assert not _is_workspace_raw_token_authorized(request(owner, sig=legacy_signature))


@pytest.mark.asyncio
async def test_fresh_backend_main_process_starts_real_http(tmp_path, record_testsuite_property):
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    listener.close()
    root = Path(__file__).resolve().parents[3]
    env = {**os.environ, "MINICODE_STATE_ROOT": str(tmp_path / "cold-state"), "PYTHONPATH": str(root),
        "MINICODE_RUNTIME_TOKEN": "owned-cold-http", "PYTHONUTF8": "1"}
    program = ("import asyncio,sys,uvicorn\nasync def main():\n"
        f" server=uvicorn.Server(uvicorn.Config('backend.main:app',host='127.0.0.1',port={port},log_level='info'))\n"
        " task=asyncio.create_task(server.serve())\n await asyncio.to_thread(sys.stdin.readline)\n server.should_exit=True\n await task\nasyncio.run(main())")
    process = await asyncio.create_subprocess_exec(sys.executable, "-u", "-c", program, cwd=tmp_path, env=env,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    lines = []
    try:
        async with asyncio.timeout(25):
            while True:
                value = await process.stdout.readline()
                assert value, b"".join(lines).decode("utf-8", errors="replace")
                lines.append(value)
                if b"Uvicorn running on" in value:
                    break
        async with httpx.AsyncClient() as client:
            response = await client.get(f"http://127.0.0.1:{port}/health", headers={"X-MiniCode-Token": "owned-cold-http"})
        assert response.status_code == 200, response.text
    finally:
        process.stdin.write(b"stop\n")
        await process.stdin.drain()
        output, _ = await asyncio.wait_for(process.communicate(), 25)
        lines.append(output)
        log_path = tmp_path / "executor-editor-cold-http.log"
        log_bytes = b"".join(lines)
        log_path.write_bytes(log_bytes)
        record_testsuite_property("executor_editor_cold_http_log_path", str(log_path))
        record_testsuite_property("executor_editor_cold_http_log", log_bytes.decode("utf-8", errors="replace"))
    assert process.returncode == 0, b"".join(lines).decode("utf-8", errors="replace")


@pytest.mark.asyncio
async def test_registered_editor_file_uses_the_captured_executor_without_widening_its_directory_or_agent_scope(executor_host, tmp_path):
    from fastapi import HTTPException
    from backend.agent.environment_selection import bind_tool_execution_environment, close_tool_execution_environment
    host = executor_host
    path = tmp_path / "registered-project" / ".minicode" / "config.toml"
    path.parent.mkdir(parents=True)
    path.write_bytes(b'model_verbosity = "high"\n')
    neighbor = path.parent / "private.txt"
    neighbor.write_text("not granted", encoding="utf-8")
    captured = bind_tool_execution_environment(host.context, host.environments.primary())
    original_scope = captured.permission.environment_scope
    service = ExecutorEditorService(captured)
    try:
        with pytest.raises(HTTPException) as denied:
            await service.read_file(str(path))
        assert denied.value.status_code == 400
        service.register_editor_file(path.resolve())
        before = await service.read_file(str(path))
        assert before.path_uri == path.as_uri()
        assert before.content == 'model_verbosity = "high"\n'
        written = await service.compare_and_write_file(str(path), before.content_hash, 'model_verbosity = "medium"\n')
        assert written.content == path.read_text(encoding="utf-8") == 'model_verbosity = "medium"\n'
        assert captured.permission.environment_scope is original_scope
        with pytest.raises(HTTPException) as denied:
            await service.read_file(str(neighbor))
        assert denied.value.status_code == 400
        with pytest.raises(HTTPException) as denied:
            await service.compare_and_write_file(str(neighbor), "", "must not write")
        assert denied.value.status_code == 400
        assert neighbor.read_text(encoding="utf-8") == "not granted"
    finally:
        await service.aclose()
        await close_tool_execution_environment(captured)


@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
@pytest.mark.parametrize("connected", [False, True])
@pytest.mark.asyncio
async def test_local_compare_write_reports_the_opened_alias_without_retargeting_the_owner(editor_server, tmp_path, connected):
    from hashlib import sha256

    server = editor_server
    root = server.host.workspace.resolve()
    link = root / "selected.csv"
    original = root / "records.csv"
    original.write_bytes(b"old,001\r\n")
    alias = tmp_path / "workspace-alias"
    try:
        link.symlink_to(original.name)
        alias.symlink_to(root, target_is_directory=True)
    except OSError:
        pytest.skip("File and directory symlinks are unavailable")
    params = {"workspace_root": str(alias)}
    if connected:
        conversation = server.session.conversation_repo.create_conversation(
            title="Alias", workspace_root=str(root), execution_cwd=str(root), permission_mode="confirm",
        )
        server.session.active_conversation_id = conversation.id
        runtime = server.manager.execution_contexts.thread_runtime(server.session.conversation_repo.store_instance_id(), conversation.id)
        runtime.thread_environments = server.host.owner
        params.update(session_id=server.session.session_id, conversation_id=conversation.id)
        raw = await server.client.get("/api/workspace/browser-raw", params={
            "session_id": server.session.session_id, "conversation_id": conversation.id,
            "execution_cwd": str(alias), "browser_root": str(alias), "path": link.name,
        })
    else:
        raw = await server.client.get("/api/workspace/raw", params={**params, "path": link.name})
    assert raw.status_code == 200 and raw.content == original.read_bytes(), raw.text
    expected = sha256(raw.content).hexdigest()
    for value in ("first", "second"):
        body = {"path": link.name, "content": value + ",001\r\n", "encoding": "utf8", "source_encoding": "utf8",
                "expected_hash": expected, "expected_byte_hash": expected}
        saved = await server.client.put("/api/workspace/file/compare-write", params=params, json=body)
        assert saved.status_code == 200, saved.text
        assert link.is_symlink() and original.read_bytes() == body["content"].encode()
        receipt = saved.json()
        assert (receipt["workspace_root"], receipt["path"]) == (str(alias), link.name)
        assert receipt.get("conversation_id") == params.get("conversation_id")
        if connected:
            assert receipt["path_uri"] == link.as_uri()
        expected = sha256(original.read_bytes()).hexdigest()
        assert receipt["byte_hash"] == receipt["content_hash"] == expected
        stale = await server.client.put("/api/workspace/file/compare-write", params=params, json=body)
        assert stale.status_code == 409
    assert not (server.view / link.name).exists()
    outside = server.view / "unrelated.csv"
    outside.write_bytes(original.read_bytes())
    link.unlink()
    link.symlink_to(outside)
    denied = await server.client.put("/api/workspace/file/compare-write", params=params, json={
        **body, "expected_hash": expected, "expected_byte_hash": expected, "content": "must not write",
    })
    assert denied.status_code in {400, 403}
    assert outside.read_bytes() == original.read_bytes() == b"second,001\r\n"


@pytest.mark.parametrize("switch", [
    "conversation", "session", "archive", "workspace", "permission", "deny", "override", "title",
])
@pytest.mark.asyncio
async def test_compare_write_rechecks_conversation_after_waiting_for_trust(editor_server, monkeypatch, switch):
    import threading
    from backend.workspace.trust import is_workspace_trusted

    server = editor_server
    file_url = "/api/workspace/file"
    opened = await server.client.get(file_url, params={**server.params, "path": "same.txt"})
    assert opened.status_code == 200
    save = {"path": "same.txt", "expected_hash": opened.json()["content_hash"], "content": "retired draft"}
    owner = server.session.active_conversation_id
    replacement = server.session.conversation_repo.create_conversation(
        title="New owner", workspace_root=str(server.view), execution_cwd=str(server.view),
    )
    entered, resume = asyncio.Event(), threading.Event()
    loop = asyncio.get_running_loop()

    def delayed_trust(path):
        result = is_workspace_trusted(path)
        loop.call_soon_threadsafe(entered.set)
        assert resume.wait(timeout=10)
        return result

    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", delayed_trust)
    write = asyncio.create_task(server.client.put(file_url + "/compare-write", params=server.params, json=save))
    try:
        await asyncio.wait_for(entered.wait(), timeout=10)
        repo = server.session.conversation_repo
        if switch == "conversation":
            server.session.active_conversation_id = replacement.id
        elif switch == "session":
            server.manager._sessions.pop(server.session.session_id)
        elif switch == "archive":
            repo.set_archived(owner, True)
        elif switch == "workspace":
            repo.update_workspace_binding(owner, workspace_root=str(server.host.workspace))
        elif switch == "permission":
            repo.update_permission_mode(owner, "plan")
        elif switch == "deny":
            repo.update_permission_rules(owner, deny_rules=["write_file"])
        elif switch == "override":
            repo.update_permission_rules(owner, overrides={"write_file": "deny"})
        else:
            repo.rename_conversation(owner, "Unrelated title edit")
        resume.set()
        response = await write
        if switch == "title":
            assert response.status_code == 200
            assert (server.host.workspace / "same.txt").read_text() == save["content"]
            assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"
            return
        if switch == "archive":
            assert response.status_code == 404
        else:
            assert response.status_code == 409 and "owner is stale" in response.text
        assert (server.host.workspace / "same.txt").read_bytes() == b"actual executor\r\n"
        assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"
    finally:
        resume.set()
        await asyncio.gather(write, return_exceptions=True)
        server.manager._sessions[server.session.session_id] = server.session
        server.session.active_conversation_id = owner
        repo = server.session.conversation_repo
        if switch == "archive":
            repo.set_archived(owner, False)
        elif switch == "workspace":
            repo.update_workspace_binding(owner, workspace_root=str(server.view))
        elif switch == "permission":
            repo.update_permission_mode(owner, "bypass")
        elif switch in ("deny", "override"):
            repo.update_permission_rules(owner, deny_rules=[], overrides={})
    retry = await server.client.put(file_url + "/compare-write", params=server.params, json=save)
    assert retry.status_code == 200 and (server.host.workspace / "same.txt").read_text() == save["content"]


@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
@pytest.mark.asyncio
async def test_missing_environment_preserves_bound_workspace_for_local_operations(editor_server, monkeypatch):
    server = editor_server
    monkeypatch.setattr(server.session, "environment_manager", None)
    params = {key: value for key, value in server.params.items() if key != "environment_id"}
    assert (await server.client.get("/api/workspace/tree", params=params)).status_code == 200
    other = {**params, "workspace_root": str(server.host.workspace)}
    assert (await server.client.get("/api/workspace/tree", params=other)).status_code == 409
    body = {"path": "new-local.txt", "content": "stale owner"}
    rejected = await server.client.put("/api/workspace/file", params=other, json=body)
    assert rejected.status_code == 409
    assert not (server.host.workspace / body["path"]).exists()
    assert not (server.view / body["path"]).exists()


@pytest.mark.parametrize("executor_host", ["source"], indirect=True)
@pytest.mark.asyncio
async def test_remote_file_access_rechecks_native_conversation_trust_even_with_an_executor_uri(editor_server, tmp_path, monkeypatch):
    from backend.workspace.trust import untrust_created_task_directory

    server = editor_server
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", tmp_path / "trust.json")
    trust_created_task_directory(server.view)
    file_url = "/api/workspace/file"
    target = server.host.workspace / "same.txt"
    uri_params = {**server.params, "workspace_root": server.host.workspace.as_uri()}
    opened = await server.client.get(file_url, params={**server.params, "path": "same.txt"})
    assert opened.status_code == 200 and opened.json()["path_uri"] == target.as_uri()
    save = {"path": target.as_uri(), "expected_hash": opened.json()["content_hash"], "content": "saved after trust"}
    untrust_created_task_directory(server.view)
    for params in (server.params, uri_params):
        read = await server.client.get(file_url, params={**params, "path": "same.txt"})
        denied = await server.client.put(file_url + "/compare-write", params=params, json=save)
        assert read.status_code == denied.status_code == 403
        assert read.json() == denied.json() == {"detail": "Workspace folder is not trusted."}
        assert target.read_bytes() == b"actual executor\r\n"
    trust_created_task_directory(server.view)
    retry = await server.client.put(file_url + "/compare-write", params=uri_params, json=save)
    assert retry.status_code == 200 and retry.json()["path_uri"] == target.as_uri()
    assert target.read_text() == "saved after trust"
    assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"


@pytest.mark.parametrize("executor_host", ["source"], indirect=True)
@pytest.mark.asyncio
async def test_remote_uri_conversation_uses_only_attached_executor_paths(editor_server, monkeypatch):
    server = editor_server
    root = server.host.workspace.as_uri()
    remote = server.session.conversation_repo.create_conversation(
        title="Remote workspace", workspace_root=root, execution_cwd=root, permission_mode="confirm",
    )
    server.session.active_conversation_id = remote.id
    runtime = server.manager.execution_contexts.thread_runtime(server.session.conversation_repo.store_instance_id(), remote.id)
    runtime.thread_environments = server.host.owner
    params = {**server.params, "conversation_id": remote.id, "workspace_root": root, "path": "same.txt"}

    def no_local_trust(path):
        raise AssertionError(f"A remote URI is not a local workspace: {path}")

    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", no_local_trust)
    read = await server.client.get("/api/workspace/file", params=params)
    assert read.status_code == 200 and read.json()["content"] == "actual executor\r\n"
    wrong = await server.client.get("/api/workspace/file", params={**params, "workspace_root": server.view.as_uri()})
    assert wrong.status_code == 409


@pytest.mark.asyncio
async def test_launch_config_compare_write_uses_narrow_sandbox_in_workspace_write_without_widening_agent_or_metadata(editor_server, monkeypatch, tmp_path):
    from backend.preview.launcher import load_preview_launch_configs
    from backend.tools.write_file import WriteFileTool

    server = editor_server
    conversation = server.session.conversation_repo.create_conversation(
        conversation_id="launch-workspace-write-chat",
        title="Launch workspace write",
        workspace_root=str(server.view),
        execution_cwd=str(server.view),
        permission_mode="confirm",
    )
    server.session.active_conversation_id = conversation.id
    runtime = server.manager.execution_contexts.thread_runtime(
        server.session.conversation_repo.store_instance_id(), conversation.id,
    )
    runtime.thread_environments = server.host.owner
    params = {**server.params, "conversation_id": conversation.id}
    workspace = server.host.workspace
    launch_disk = workspace / ".minicode" / "launch.json"
    assert not (workspace / ".minicode").exists()

    # 1. Missing .minicode/launch.json: GET -> 404, compare-write create -> 200 (default workspace-write), GET -> 200 read_only=False
    missing = await server.client.get("/api/workspace/file", params={**params, "path": ".minicode/launch.json"})
    assert missing.status_code == 404, missing.text
    created_payload = json.dumps(
        {"configurations": [{"name": "web", "command": "python3 -m http.server 4173", "cwd": ".", "port": 4173}]},
        indent=2,
    ) + "\n"
    created = await server.client.put(
        "/api/workspace/file/compare-write",
        params=params,
        json={"path": ".minicode/launch.json", "expected_hash": "", "content": created_payload},
    )
    assert created.status_code == 200, created.text
    created_json = created.json()
    assert created_json["read_only"] is False
    assert created_json["content"] == created_payload == launch_disk.read_text(encoding="utf-8")
    loaded = await server.client.get("/api/workspace/file", params={**params, "path": ".minicode/launch.json"})
    assert loaded.status_code == 200, loaded.text
    assert loaded.json()["read_only"] is False and loaded.json()["content_hash"] == created_json["content_hash"]
    parsed_configs = load_preview_launch_configs(workspace)
    assert len(parsed_configs) == 1 and parsed_configs[0].name == "web" and parsed_configs[0].port == 4173

    # 2. Existing launch.json: stale hash -> 409 conflict without mutating disk; fresh hash -> 200 update
    stale = await server.client.put(
        "/api/workspace/file/compare-write",
        params=params,
        json={"path": ".minicode/launch.json", "expected_hash": "stale-hash", "content": "{}"},
    )
    assert stale.status_code == 409, stale.text
    assert launch_disk.read_text(encoding="utf-8") == created_payload
    updated_payload = json.dumps(
        {"configurations": [{"name": "web-v2", "command": "python3 -m http.server 4174", "cwd": ".", "port": 4174}]},
        indent=2,
    ) + "\n"
    updated = await server.client.put(
        "/api/workspace/file/compare-write",
        params=params,
        json={"path": ".minicode/launch.json", "expected_hash": created_json["content_hash"], "content": updated_payload},
    )
    assert updated.status_code == 200, updated.text
    assert launch_disk.read_text(encoding="utf-8") == updated_payload

    # 3. Normal workspace file control succeeds under the same owner
    normal_file = workspace / "owned_service.py"
    normal_file.write_text("print('before')\n", encoding="utf-8")
    normal_read = await server.client.get("/api/workspace/file", params={**params, "path": "owned_service.py"})
    assert normal_read.status_code == 200, normal_read.text
    normal_saved = await server.client.put(
        "/api/workspace/file/compare-write",
        params=params,
        json={"path": "owned_service.py", "expected_hash": normal_read.json()["content_hash"], "content": "print('after')\n"},
    )
    assert normal_saved.status_code == 200 and normal_file.read_text(encoding="utf-8") == "print('after')\n"

    # 4. Protected metadata siblings and non-compare-write endpoints stay denied (403)
    for blocked in (".minicode/config.toml", ".minicode/AGENTS.md", ".mcp.json", "settings.json", "sub/.minicode/launch.json"):
        res = await server.client.put(
            "/api/workspace/file/compare-write",
            params=params,
            json={"path": blocked, "expected_hash": "", "content": "nope"},
        )
        assert res.status_code == 403, f"expected 403 for {blocked}, got {res.status_code}: {res.text}"
        assert not (workspace / blocked).exists()
    (workspace / ".git").mkdir()
    (workspace / ".git" / "config").write_text("[core]\n", encoding="utf-8")
    git_read = await server.client.get("/api/workspace/file", params={**params, "path": ".git/config"})
    assert git_read.status_code == 403
    assert (await server.client.put(
        "/api/workspace/file/compare-write",
        params=params,
        json={"path": ".git/config", "expected_hash": "", "content": "nope"},
    )).status_code == 403
    assert (await server.client.put("/api/workspace/file", params=params, json={"path": ".minicode/launch.json", "content": "nope"})).status_code == 403
    assert (await server.client.post("/api/workspace/directory", params=params, json={"path": ".minicode/sub"})).status_code == 403
    assert (await server.client.post("/api/workspace/rename", params=params, json={"path": ".minicode/launch.json", "new_path": "renamed.json"})).status_code == 403
    assert (await server.client.delete("/api/workspace/path", params={**params, "path": ".minicode/launch.json"})).status_code == 403

    # 5. Agent WriteFileTool in the exact same captured workspace-write context stays denied for .minicode/launch.json
    async with capture_workspace_execution(server.session, conversation.id, environment_id=params["environment_id"]) as captured:
        original_scope = captured.permission.environment_scope
        assert original_scope.resolve_access(str(launch_disk)).can_read is True
        assert original_scope.resolve_access(str(launch_disk)).can_write is False
        agent_result = await WriteFileTool().execute({"file_path": str(launch_disk), "content": "agent must not write"}, captured)
        assert agent_result.is_error, f"agent write unexpectedly succeeded: {agent_result}"
        assert launch_disk.read_text(encoding="utf-8") == updated_payload

    # 6. Explicit DENY rule and read-only mode stay rejected
    server.session._base_permission_constraints = {"denylist": [".minicode/launch.json"]}
    assert (await server.client.put(
        "/api/workspace/file/compare-write",
        params=params,
        json={"path": ".minicode/launch.json", "expected_hash": updated.json()["content_hash"], "content": "denied"},
    )).status_code == 403
    server.session._base_permission_constraints = {}

    readonly_conv = server.session.conversation_repo.create_conversation(
        conversation_id="launch-readonly-chat",
        title="Launch read-only",
        workspace_root=str(server.view),
        execution_cwd=str(server.view),
        permission_mode="plan",
    )
    server.session.active_conversation_id = readonly_conv.id
    readonly_rt = server.manager.execution_contexts.thread_runtime(
        server.session.conversation_repo.store_instance_id(), readonly_conv.id,
    )
    readonly_rt.thread_environments = server.host.owner
    ro_params = {**server.params, "conversation_id": readonly_conv.id}
    ro_get = await server.client.get("/api/workspace/file", params={**ro_params, "path": ".minicode/launch.json"})
    assert ro_get.status_code == 200 and ro_get.json()["read_only"] is True
    assert (await server.client.put(
        "/api/workspace/file/compare-write",
        params=ro_params,
        json={"path": ".minicode/launch.json", "expected_hash": ro_get.json()["content_hash"], "content": "ro"},
    )).status_code == 403

    # 7. Stale conversation owner & untrusted workspace stay rejected
    assert (await server.client.put(
        "/api/workspace/file/compare-write",
        params=params,
        json={"path": ".minicode/launch.json", "expected_hash": updated.json()["content_hash"], "content": "stale owner"},
    )).status_code == 409

    server.session.active_conversation_id = conversation.id
    with monkeypatch.context() as mp:
        mp.setattr("backend.workspace.trust.is_workspace_trusted", lambda _root: False)
        assert (await server.client.put(
            "/api/workspace/file/compare-write",
            params=params,
            json={"path": ".minicode/launch.json", "expected_hash": updated.json()["content_hash"], "content": "untrusted"},
        )).status_code == 403
        assert launch_disk.read_text(encoding="utf-8") == updated_payload

    # 8. Symlink escape protection (existing outside target, internal sibling dir, outside target, dangling outside target)
    if server.host.kind == "local":
        outside_dir = tmp_path / "outside-launch-dir"
        outside_dir.mkdir()
        outside_existing = tmp_path / "outside-existing.json"
        outside_existing.write_text('{"secret": true}\n', encoding="utf-8")
        dangling_outside = tmp_path / "dangling-outside.json"
        sibling_dir = workspace / "real-subdir"
        sibling_dir.mkdir()

        # Case 8a: .minicode/launch.json symlink -> existing outside file (400)
        launch_disk.unlink()
        launch_disk.symlink_to(outside_existing)
        assert (await server.client.put(
            "/api/workspace/file/compare-write",
            params=params,
            json={"path": ".minicode/launch.json", "expected_hash": "", "content": "escape"},
        )).status_code == 400
        assert outside_existing.read_text(encoding="utf-8") == '{"secret": true}\n'

        # Case 8b: .minicode/launch.json dangling symlink -> nonexistent outside file (403, target not created)
        launch_disk.unlink()
        launch_disk.symlink_to(dangling_outside)
        assert (await server.client.put(
            "/api/workspace/file/compare-write",
            params=params,
            json={"path": ".minicode/launch.json", "expected_hash": "", "content": "escape"},
        )).status_code == 403
        assert not dangling_outside.exists()

        # Case 8c: .minicode symlink -> internal sibling dir (403)
        launch_disk.unlink()
        (workspace / ".minicode").rmdir()
        (workspace / ".minicode").symlink_to(sibling_dir)
        assert (await server.client.put(
            "/api/workspace/file/compare-write",
            params=params,
            json={"path": ".minicode/launch.json", "expected_hash": "", "content": "escape"},
        )).status_code == 403
        assert not (sibling_dir / "launch.json").exists()

        # Case 8d: .minicode symlink -> outside dir (400)
        (workspace / ".minicode").unlink()
        (workspace / ".minicode").symlink_to(outside_dir)
        assert (await server.client.put(
            "/api/workspace/file/compare-write",
            params=params,
            json={"path": ".minicode/launch.json", "expected_hash": "", "content": "escape"},
        )).status_code == 400
        assert not (outside_dir / "launch.json").exists()
