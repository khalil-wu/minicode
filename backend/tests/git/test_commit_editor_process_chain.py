"""Real Git commits wait for the exact editor resource; no fake -m path."""
import asyncio
import json
import subprocess
import socket

from fastapi import HTTPException
import pytest

from backend.workspace.commit_editor import get_commit_editor, stream_commit_editor
from backend.workspace.delivery import GitDeliveryRequest
from backend.workspace.models import WorkspaceFileCompareWriteRequest
from backend.workspace.service import WorkspaceService
from backend.tests.executor.test_executor_tool_admission import executor_host


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], text=True).strip()


def repository(tmp_path):
    git(tmp_path, "init", "-b", "main")
    git(tmp_path, "config", "user.name", "Commit Editor Test")
    git(tmp_path, "config", "user.email", "commit-editor@example.test")
    (tmp_path / "file.txt").write_text("base\n")
    git(tmp_path, "add", "file.txt")
    git(tmp_path, "commit", "-m", "initial")
    (tmp_path / "file.txt").write_text("changed\n")
    git(tmp_path, "add", "file.txt")
    return git(tmp_path, "rev-parse", "HEAD")


@pytest.mark.asyncio
async def test_real_commit_waits_for_saved_message_and_preserves_multiline_body(tmp_path):
    before = repository(tmp_path)
    owner = (str(tmp_path), "", "", "")
    service = WorkspaceService(lambda: tmp_path)
    stream = stream_commit_editor(service, GitDeliveryRequest(action="commit", expected_branch="main"), owner)
    ready = json.loads(await asyncio.wait_for(anext(stream), 10))
    assert ready["type"] == "ready"
    assert ready["path"] == str(tmp_path / ".git" / "COMMIT_EDITMSG")
    assert git(tmp_path, "rev-parse", "HEAD") == before
    operation = get_commit_editor(ready["token"], owner)
    snapshot = await operation.snapshot()
    await operation.save(WorkspaceFileCompareWriteRequest(path=ready["path"], expected_hash=snapshot.content_hash,
        content="Native message\n\nMulti-line body\n", expected_byte_hash=snapshot.byte_hash))
    assert git(tmp_path, "rev-parse", "HEAD") == before
    await operation.close()
    result = json.loads(await asyncio.wait_for(anext(stream), 10))
    assert result["type"] == "completed", result
    await stream.aclose()
    assert git(tmp_path, "log", "-1", "--format=%B") == "Native message\n\nMulti-line body"
    with pytest.raises(HTTPException):
        get_commit_editor(ready["token"], owner)


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True])
async def test_discard_and_disconnect_leave_head_and_staged_changes_intact(tmp_path, cancel):
    before = repository(tmp_path); owner = (str(tmp_path), "", "", "")
    stream = stream_commit_editor(WorkspaceService(lambda: tmp_path), GitDeliveryRequest(action="commit", expected_branch="main"), owner)
    ready = json.loads(await asyncio.wait_for(anext(stream), 10))
    operation = get_commit_editor(ready["token"], owner)
    if cancel:
        await stream.aclose()
    else:
        await operation.close(discard=True)
        result = json.loads(await asyncio.wait_for(anext(stream), 10))
        assert result["type"] == "error"
        await stream.aclose()
    assert git(tmp_path, "rev-parse", "HEAD") == before
    assert git(tmp_path, "diff", "--cached", "--name-only") == "file.txt"
    assert not (tmp_path / ".git" / "index.lock").exists()


@pytest.mark.asyncio
async def test_editor_owner_and_byte_conflict_do_not_release_the_git_process(tmp_path):
    repository(tmp_path); owner = (str(tmp_path), "window", "chat", "")
    stream = stream_commit_editor(WorkspaceService(lambda: tmp_path), GitDeliveryRequest(action="commit", expected_branch="main"), owner)
    ready = json.loads(await asyncio.wait_for(anext(stream), 10))
    operation = get_commit_editor(ready["token"], owner)
    with pytest.raises(HTTPException):
        get_commit_editor(ready["token"], (str(tmp_path), "window", "other-chat", ""))
    snapshot = await operation.snapshot()
    (tmp_path / ".git" / "COMMIT_EDITMSG").write_text("external writer\n")
    with pytest.raises(HTTPException) as conflict:
        await operation.save(WorkspaceFileCompareWriteRequest(path=ready["path"], expected_hash=snapshot.content_hash,
            expected_byte_hash=snapshot.byte_hash, content="my draft\n"))
    assert conflict.value.status_code == 409
    assert not operation.task.done()
    await stream.aclose()


@pytest.mark.asyncio
async def test_linked_worktree_edits_the_git_provided_administrative_message_file(tmp_path):
    root = tmp_path / "main"; root.mkdir(); repository(root)
    # Clear the main checkout's stage before creating the separate worktree.
    git(root, "commit", "-m", "prepare")
    linked = tmp_path / "linked"
    git(root, "worktree", "add", "-b", "linked", str(linked))
    (linked / "file.txt").write_text("linked change\n"); git(linked, "add", "file.txt")
    owner = (str(linked), "", "", "")
    service = WorkspaceService(lambda: linked)
    stream = stream_commit_editor(service, GitDeliveryRequest(action="commit", expected_branch="linked"), owner)
    try:
        ready = json.loads(await asyncio.wait_for(anext(stream), 10)); assert ready["type"] == "ready", ready
        expected = git(linked, "rev-parse", "--path-format=absolute", "--git-path", "COMMIT_EDITMSG")
        assert ready["path"] == expected
        operation = get_commit_editor(ready["token"], owner); snapshot = await operation.snapshot()
        await operation.save(WorkspaceFileCompareWriteRequest(path=expected, expected_hash=snapshot.content_hash, content="Linked commit\n"))
        await operation.close()
        result = json.loads(await asyncio.wait_for(anext(stream), 10)); assert result["type"] == "completed", result
        assert git(linked, "log", "-1", "--format=%s") == "Linked commit"
        assert git(root, "log", "-1", "--format=%s") == "prepare"
    finally:
        await stream.aclose()


@pytest.mark.asyncio
async def test_actual_executor_uses_its_captured_git_editor_file_without_widening_agent_access(executor_host):
    from backend.agent.environment_selection import bind_tool_execution_environment, close_tool_execution_environment
    from backend.workspace.executor_editor import ExecutorEditorService
    from backend.workspace.executor_service import executor_registration_id
    host = executor_host
    before = repository(host.workspace)
    captured = bind_tool_execution_environment(host.context, host.environments.primary())
    service = ExecutorEditorService(captured, application_config=host.context.model_execution.config)
    scope = captured.permission.environment_scope
    owner = (service.workspace_root_value, "window", "chat", service.scope.environment_id)
    stream = stream_commit_editor(service, GitDeliveryRequest(action="commit", expected_branch="main",
        expected_registration_id=executor_registration_id(captured)), owner)
    try:
        ready = json.loads(await asyncio.wait_for(anext(stream), 20))
        assert ready["type"] == "ready", ready
        operation = get_commit_editor(ready["token"], owner)
        snapshot = await operation.snapshot()
        await operation.save(WorkspaceFileCompareWriteRequest(path=ready["path"], expected_hash=snapshot.content_hash,
            expected_byte_hash=snapshot.byte_hash, content="Executor message\n\nPreserved owner\n"))
        assert git(host.workspace, "rev-parse", "HEAD") == before
        assert captured.permission.environment_scope is scope
        with pytest.raises(HTTPException):
            await service.read_file(str(host.workspace / ".git" / "config"))
        await operation.close()
        completed = json.loads(await asyncio.wait_for(anext(stream), 20))
        assert completed["type"] == "completed", completed
        assert git(host.workspace, "log", "-1", "--format=%B") == "Executor message\n\nPreserved owner"
    finally:
        await stream.aclose()
        await close_tool_execution_environment(captured)


@pytest.mark.asyncio
async def test_http_stream_keeps_its_service_until_git_completes_and_scopes_file_endpoints(tmp_path):
    from fastapi import APIRouter, FastAPI, Request
    import httpx
    import uvicorn
    from backend.workspace.commit_editor_api import register_commit_editor_routes
    repository(tmp_path)
    active = 0
    async def captured_service(_request: Request):
        nonlocal active
        active += 1
        try:
            yield WorkspaceService(lambda: tmp_path)
        finally:
            active -= 1
    router = APIRouter(prefix="/api/workspace")
    register_commit_editor_routes(router, captured_service)
    app = FastAPI(); app.include_router(router)
    sock = socket.socket(); sock.bind(("127.0.0.1", 0)); port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off"))
    task = asyncio.create_task(server.serve(sockets=[sock]))
    try:
        async with asyncio.timeout(10):
            while not server.started:
                await asyncio.sleep(0.01)
        async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", timeout=15) as client:
            params = {"workspace_root": str(tmp_path)}
            async with client.stream("POST", "/api/workspace/git/commit-editor", params=params, json={"action": "commit", "expected_branch": "main"}) as response:
                assert response.status_code == 200
                lines = response.aiter_lines()
                ready = json.loads(await anext(lines)); assert ready["type"] == "ready", ready
                assert active == 1
                endpoint = "/api/workspace/git/commit-editor/" + ready["token"]
                denied = await client.get(endpoint, params={**params, "conversation_id": "different-owner"})
                assert denied.status_code == 404
                current = await client.get(endpoint, params=params)
                assert current.status_code == 200
                snapshot = current.json()
                saved = await client.put(endpoint, params=params, json={"path": ".git/config", "expected_hash": snapshot["content_hash"], "expected_byte_hash": snapshot["byte_hash"], "content": "HTTP message\n"})
                assert saved.status_code == 200
                assert "HTTP message" not in (tmp_path / ".git" / "config").read_text()
                released = await client.post(endpoint + "/close", params=params, json={})
                assert released.status_code == 200
                finished = json.loads(await anext(lines)); assert finished["type"] == "completed", finished
            async with asyncio.timeout(5):
                while active:
                    await asyncio.sleep(0.01)
            assert active == 0
            assert git(tmp_path, "log", "-1", "--format=%s") == "HTTP message"
            (tmp_path / "file.txt").write_text("disconnect change\n"); git(tmp_path, "add", "file.txt")
            head = git(tmp_path, "rev-parse", "HEAD")
            async with client.stream("POST", "/api/workspace/git/commit-editor", params=params, json={"action": "commit", "expected_branch": "main"}) as response:
                ready = json.loads(await anext(response.aiter_lines())); assert ready["type"] == "ready", ready
            async with asyncio.timeout(5):
                while active:
                    await asyncio.sleep(0.01)
            assert git(tmp_path, "rev-parse", "HEAD") == head
            assert not (tmp_path / ".git" / "index.lock").exists()
    finally:
        server.should_exit = True
        await asyncio.wait_for(task, 10)
        sock.close()
