"""Desktop 26.1218.51550 webview S88a and main-process attachForThread."""
from __future__ import annotations

import asyncio
import os
from pathlib import Path
import shutil
import socket
import subprocess

import pytest

from backend.conversations.repository import ConversationRepository
from backend.services import worktree_settings_service as settings
from backend.services.codex_app_tools_service import AppToolError, codex_app_tool_catalog, execute_codex_app_tool


@pytest.fixture
def checkout(tmp_path, request):
    source = tmp_path / "git-source"
    source.mkdir()
    if getattr(request, "param", False):
        root = settings.managed_worktree_root()
        assert root.is_relative_to(Path(os.environ["MINICODE_STATE_ROOT"]).resolve())
        linked = root / "abcd" / "linked"
    else:
        linked = tmp_path / "linked"

    def git(*args):
        return subprocess.run(["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
            "-c", f"core.hooksPath={os.devnull}", *args], cwd=source, check=True, capture_output=True,
            timeout=10, text=True).stdout.strip()

    git("init", "-b", "main")
    try:
        git("commit", "--allow-empty", "-m", "fixture")
        git("worktree", "add", "--detach", str(linked), "HEAD")
        (linked / "workspace").mkdir()
        yield source, linked
    finally:
        if (linked / ".git").is_file():
            assert not git("-C", str(linked), "status", "--porcelain")
            git("worktree", "remove", str(linked))
        assert git("worktree", "list", "--porcelain").count("worktree ") == 1
        assert not git("status", "--porcelain")
        shutil.rmtree(source)


def _call(thread_id, name, args, call="attach", **kwargs):
    return execute_codex_app_tool(name, args, meta={"threadId": thread_id, "callId": call}, **kwargs)


@pytest.mark.asyncio
async def test_reject_invalid_paths_and_unknown_status(checkout):
    source, linked = checkout
    repo = ConversationRepository()
    thread = repo.create_conversation(workspace_root=str(source))
    for args in ({"worktreePath": str(linked)}, {"path": str(linked), "threadId": thread.id},
                 {"path": "relative"}, {"path": str(source)}, {"path": str(source.parent)},
                 {"path": str(linked / ".git")}, {"path": str(linked / "missing")}):
        with pytest.raises(AppToolError):
            await _call(thread.id, "attach_worktree", args)
    for args in ({"jobId": "old"}, {"operationId": ""}, {"operationId": "x", "waitMs": 60001},
                 {"operationId": "x", "afterRevision": True}, {"operationId": "x", "unexpected": 2}):
        with pytest.raises(AppToolError) as caught:
            await _call(thread.id, "get_worktree_creation_status", args)
        assert caught.value.code == "ERR_INVALID_ARGS"
    with pytest.raises(AppToolError, match="unavailable for this chat and host"):
        await _call(thread.id, "get_worktree_creation_status", {"operationId": "other"})
    assert not repo.get_conversation(thread.id).resource_references


@pytest.mark.asyncio
async def test_linked_worktree_via_bundled_mcp_and_fastapi(checkout, monkeypatch):
    from fastapi import FastAPI
    import uvicorn
    from backend.api.routes_app_tools import router
    from backend.mcp.codex_app_tools import CodexAppMCPClient

    node = shutil.which("node")
    if not node:
        pytest.skip("Node.js is required to run the bundled MCP server")
    source, linked = checkout
    repo = ConversationRepository()
    parent = repo.create_conversation(workspace_root=str(source), git_branch="main")
    child = repo.create_conversation(parent_conversation_id=parent.id, thread_source="subagent", workspace_root=str(source))
    other = repo.create_conversation()
    token = "owned-worktree-test"
    monkeypatch.setenv("MINICODE_RUNTIME_TOKEN", token)
    app = FastAPI()
    app.include_router(router)
    server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off"))
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        script = Path(__file__).parents[2] / "plugins/bundled/codex-app-tools/server.mjs"
        env = {k: os.environ[k] for k in ("TMPDIR", "TMP", "TEMP", "HOME", "CFFIXED_USER_HOME",
            "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "XDG_DATA_HOME", "XDG_STATE_HOME") if k in os.environ}
        env.update(MINICODE_RUNTIME_TOKEN=token, MINICODE_API_BASE_URL=f"http://127.0.0.1:{listener.getsockname()[1]}")
        client = CodexAppMCPClient("codex_app", command=node, args=[str(script)], cwd=str(source),
            workspace_root=source, env=env)
        task = asyncio.create_task(server.serve(sockets=[listener]))
        try:
            await client.connect()
            tools = {t.name: t.input_schema for t in await client.list_tools()}
            python = {t["name"]: t["inputSchema"] for t in codex_app_tool_catalog()}
            assert "create_worktree" not in tools and "create_worktree" not in python
            for name, key in (("attach_worktree", "path"), ("get_worktree_creation_status", "operationId")):
                assert tools[name] == python[name]
                assert set(tools[name]["properties"]) == {key}
                assert tools[name]["required"] == [key]
                assert tools[name]["additionalProperties"] is False
            args = {"path": str(linked / "workspace")}
            owner = {"conversation_id": child.id, "tool_call_id": "call1"}
            for _ in range(2):
                result = await client.call_tool("attach_worktree", args, request_owner=owner)
                assert not result.is_error, result.text
                assert result.structured_content == {"type": "attached"}
            response = await client.call_tool("list_attachments", {}, request_owner=owner)
            attachment, = response.structured_content["attachments"]
            assert attachment["identityKey"] == str(linked)
            assert attachment["inheritedFromThreadId"] == parent.id
            assert attachment["payload"] == {"hostId": "local", "managed": False,
                "root": str(linked), "workspaceRoot": str(linked / "workspace")}
            settings.bind_worktree_thread(linked, other.id)
            denied = await client.call_tool("attach_worktree", args, request_owner=owner)
            assert denied.is_error and denied.structured_content == {
                "type": "error", "message": "This linked worktree belongs to another chat."}
        finally:
            try:
                await client.close()
            finally:
                server.should_exit = True
                await asyncio.wait_for(task, 5)
    restarted = ConversationRepository()
    saved = restarted.get_conversation(parent.id)
    assert saved.workspace_root == str(source) and saved.git_branch == "main" and not saved.worktree_path
    assert len(saved.resource_references) == 1
    assert not restarted.get_conversation(child.id).resource_references


@pytest.mark.asyncio
@pytest.mark.parametrize("checkout", [True], indirect=True)
async def test_managed_attachment_pending_replay_and_retention(checkout, monkeypatch, tmp_path):
    from types import SimpleNamespace
    from backend.app_server.service import AppServerService
    from backend.services import codex_app_worktrees as worktrees

    source, linked = checkout
    repo = ConversationRepository()
    parent = repo.create_conversation(workspace_root=str(source))
    child = repo.create_conversation(parent_conversation_id=parent.id, workspace_root=str(source))
    other = repo.create_conversation(workspace_root=str(source))
    settings.bind_worktree_thread(linked, parent.id)
    server = AppServerService(repository=repo, default_workspace=source)
    bootstrap = SimpleNamespace(app_server=server)
    add = server.handle_thread_attachment_add
    release = asyncio.Event()
    requests = []
    task = None

    async def delayed_add(params, session):
        requests.append(params)
        await release.wait()
        return await add(params, session)

    monkeypatch.setattr(server, "handle_thread_attachment_add", delayed_add)
    args = {"path": str(linked / "workspace")}
    name = "get_worktree_creation_status"
    try:
        result = await _call(child.id, "attach_worktree", args, bootstrap=bootstrap)
        assert result["type"] == "pending", result
        assert result["stage"] == "registering" and result["result"] is None
        key = {"operationId": result["operationId"]}
        op = worktrees._operations[result["operationId"]]
        task = op.task
        again = await _call(child.id, "attach_worktree", args, bootstrap=bootstrap)
        assert again["operationId"] == result["operationId"] and len(requests) == 1
        busy = await _call(child.id, "attach_worktree", args, call="other", bootstrap=bootstrap)
        assert busy["type"] == "error"
        status = await _call(parent.id, name, {**key, "afterRevision": result["revision"], "waitMs": 60000})
        assert status["revision"] == result["revision"] and status["result"] is None
        for thread_id, store in [(other.id, repo), (child.id, ConversationRepository(tmp_path / "other-store"))]:
            with pytest.raises(AppToolError) as failed:
                await _call(thread_id, name, key, repository=store)
            assert failed.value.code == "ERR_NOT_FOUND"
    finally:
        release.set()
        try:
            if task is not None:
                await asyncio.wait_for(task, 5)
        finally:
            await server.shutdown()
    done = await _call(child.id, name, key)
    assert done["stage"] == "completed" and done["revision"] > status["revision"]
    assert done["result"] == {"type": "created", "worktreeGitRoot": str(linked),
        "worktreeWorkspaceRoot": args["path"], "registrationError": None}
    assert len(repo.get_conversation(parent.id).resource_references) == 1
    assert repo.get_conversation(child.id).execution_cwd == args["path"]
    assert repo.get_conversation(parent.id).execution_cwd != args["path"]
    done["result"].clear()
    assert (await _call(parent.id, name, key))["result"]["type"] == "created"
    op.completed_at -= 3601
    with pytest.raises(AppToolError, match="unavailable for this chat and host"):
        await _call(child.id, name, key)


@pytest.mark.asyncio
@pytest.mark.parametrize("checkout", [True], indirect=True)
async def test_managed_worktree_settings_failure_keeps_attachment_for_retry(checkout, monkeypatch):
    from backend.api.routes_app_tools import _failed_json
    from backend.app_server.service import AppServerService, _THREAD_COORDINATOR, active_app_server_for_thread
    from backend.app_server.turn_bridge import ActiveTurn

    source, linked = checkout
    repo = ConversationRepository()
    owner = repo.create_conversation(workspace_root=str(source))
    settings.bind_worktree_thread(linked, owner.id)
    server = AppServerService(repository=repo, default_workspace=source)
    store = repo.store_instance_id()
    active = ActiveTurn(owner.id, "turn-attach", asyncio.Event(), app_server=server)
    args = {"path": str(linked)}

    async def fail_update(*_args):
        raise ValueError("settings temporarily unavailable")

    assert _THREAD_COORDINATOR.try_register_turn(store, owner.id, active) is None
    try:
        assert active_app_server_for_thread("other-store", owner.id) is None
        with monkeypatch.context() as patch:
            patch.setattr(server, "handle_thread_settings_update", fail_update)
            failure = await _call(owner.id, "attach_worktree", args)
        assert repo.get_conversation(owner.id).execution_cwd != str(linked)
        retry = await _call(owner.id, "attach_worktree", args, call="retry")
    finally:
        _THREAD_COORDINATOR.unregister_turn(store, owner.id, active.turn_id, owner=active)
        await server.shutdown()
    assert active_app_server_for_thread(store, owner.id) is None
    assert failure["registrationError"] == "settings temporarily unavailable"
    assert _failed_json("attach_worktree", failure)
    assert _failed_json("get_worktree_creation_status", {"result": failure})
    assert "attach_worktree" in failure["guidance"]
    assert retry["registrationError"] is None and not _failed_json("attach_worktree", retry)
    saved = repo.get_conversation(owner.id)
    assert saved.execution_cwd == str(linked) and len(saved.resource_references) == 1


@pytest.mark.asyncio
async def test_linked_worktree_app_server_rejection_is_a_tool_error(checkout, monkeypatch):
    from types import SimpleNamespace
    from backend.app_server.protocol import INVALID_PARAMS, JsonRpcError
    from backend.app_server.service import AppServerService

    source, linked = checkout
    repo = ConversationRepository()
    thread = repo.create_conversation(workspace_root=str(source))
    server = AppServerService(repository=repo, default_workspace=source)

    async def reject(*_args):
        raise JsonRpcError(INVALID_PARAMS, "attachment limit reached")

    monkeypatch.setattr(server, "handle_thread_attachment_add", reject)
    try:
        with pytest.raises(AppToolError, match="attachment limit reached"):
            await _call(thread.id, "attach_worktree", {"path": str(linked)}, bootstrap=SimpleNamespace(app_server=server))
        assert not repo.get_conversation(thread.id).resource_references
    finally:
        await server.shutdown()
