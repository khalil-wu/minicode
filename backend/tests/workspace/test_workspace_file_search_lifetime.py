"""File search through the real ASGI route and captured filesystem authority.

No TCP server, executor child, provider, or GUI is started. The remote case uses
the real RPC client with an in-memory transport and deliberately keeps its scan.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import replace
import json
from pathlib import Path
import sys
import threading
from types import SimpleNamespace
from urllib.parse import urlencode

from fastapi import FastAPI
import pytest
import pytest_asyncio

from backend.agent.environment_selection import (
    EnvironmentConfig, EnvironmentConfigState, TurnEnvironment, TurnEnvironmentSelection,
)
from backend.environments.config import EnvironmentSpec
from backend.environments.manager import Environment, EnvironmentLease, LocalEnvironment
from backend.environments.rpc import RpcConnection
from backend.environments.transport import TransportCloseReceipt
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.sandbox.policy import PermissionProfile
from backend.workspace.api import create_workspace_router
from backend.workspace.executor_editor import ExecutorEditorService
from backend.workspace.executor_local_fs import LocalExecutorFileSystem
from backend.workspace.service import WorkspaceService


class InMemorySourceTransport:
    def __init__(self):
        self.sent = []
        self.incoming = asyncio.Queue()
        self.entered = asyncio.Event()
        self.closed = False

    async def send(self, raw):
        self.sent.append(json.loads(raw))
        self.entered.set()

    async def recv(self):
        return await self.incoming.get()

    async def close(self):
        self.closed = True
        return TransportCloseReceipt("in-memory-test")


def captured_context(environment, workspace):
    roots = (workspace.as_uri(),)
    config = EnvironmentConfig(permission_profile=PermissionProfile.disabled(), workspace_roots=roots, sandbox_mode="danger-full-access")
    selection = TurnEnvironmentSelection(environment.id, roots[0], roots, EnvironmentConfigState.ready(config))
    attachment = TurnEnvironment(selection, "Thread", EnvironmentLease(environment), {"platformOs": sys.platform},
        source_selection=replace(selection, config=EnvironmentConfigState.from_thread()))
    context = ToolExecutionContext(
        permission=PermissionContext(mode="bypass", conversation_id="search-conversation", workspace_root=workspace,
            environment_scope=attachment.permission_scope),
        session_id="search-session", conversation_id="search-conversation", environment_id=environment.id,
        turn_environment=attachment,
    )
    return context, attachment


def search_application(service_factory):
    router = create_workspace_router()
    route = next(route for route in router.routes if route.path == "/api/workspace/search")
    app = FastAPI()
    app.include_router(router)

    async def captured_service():
        async with service_factory() as service:
            yield service

    app.dependency_overrides[route.dependant.dependencies[0].call] = captured_service
    return app


def asgi_search(app, workspace, **options):
    params = {"workspace_root": str(workspace), "query": "app", **options}
    incoming = asyncio.Queue()
    incoming.put_nowait({"type": "http.request", "body": b"", "more_body": False})
    sent = []
    scope = {
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET", "scheme": "http",
        "path": "/api/workspace/search", "raw_path": b"/api/workspace/search", "root_path": "",
        "query_string": urlencode(params).encode(), "headers": [], "client": ("test", 1), "server": ("test", 80),
    }

    async def send(message):
        sent.append(message)

    task = asyncio.create_task(app(scope, incoming.get, send))
    return SimpleNamespace(task=task, incoming=incoming, sent=sent)


def response(request):
    start = next(item for item in request.sent if item["type"] == "http.response.start")
    body = b"".join(item.get("body", b"") for item in request.sent if item["type"] == "http.response.body")
    return start["status"], json.loads(body)


@pytest_asyncio.fixture
async def local_search(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    filesystem = LocalExecutorFileSystem()
    environment = LocalEnvironment(SimpleNamespace(filesystem=filesystem, process=None))
    context, attachment = captured_context(environment, workspace)
    services = []

    @asynccontextmanager
    async def service_factory():
        async with ExecutorEditorService(context) as service:
            services.append(service)
            yield service

    owner = SimpleNamespace(workspace=workspace, filesystem=filesystem, environment=environment,
        attachment=attachment, services=services, app=search_application(service_factory))
    try:
        yield owner
    finally:
        await attachment.lease.aclose()
        await filesystem.close()
        assert environment.borrowers == 0
        assert not filesystem.operations and not filesystem.helpers and not filesystem.files


@pytest.mark.asyncio
async def test_local_search_preserves_real_ranking_identity_and_parameters(local_search):
    owner = local_search
    (owner.workspace / "app.ts").write_text("source stays unchanged\n")
    (owner.workspace / "test_app.ts").write_text("test stays unchanged\n")
    (owner.workspace / "other.ts").write_text("other stays unchanged\n")
    assert not owner.attachment.is_remote
    request = asgi_search(owner.app, owner.workspace, limit=1, include_tests="false")
    await asyncio.wait_for(request.task, 5)
    status, payload = response(request)
    assert status == 200 and payload["query"] == "app"
    assert len(payload["results"]) == 1 and payload["results"][0]["name"] == "app.ts"
    assert payload["session_id"] == "search-session" and payload["conversation_id"] == "search-conversation"
    assert payload["environment_id"] == owner.environment.id
    assert not owner.filesystem.operations and owner.environment.borrowers == 1
    assert (owner.workspace / "app.ts").read_text() == "source stays unchanged\n"


@pytest.mark.asyncio
async def test_local_disconnect_waits_for_the_original_native_walk_to_drain(local_search, monkeypatch):
    from backend.workspace import executor_fs_helper as helper

    owner = local_search
    (owner.workspace / "app.ts").write_text("kept\n")
    loop = asyncio.get_running_loop()
    entered, release = asyncio.Event(), threading.Event()
    opened = []
    original = helper.os.scandir

    def blocked_scandir(path):
        if Path(path) == owner.workspace:
            opened.append(Path(path))
            loop.call_soon_threadsafe(entered.set)
            assert release.wait(5), "test did not release its original native syscall"
        return original(path)

    monkeypatch.setattr(helper.os, "scandir", blocked_scandir)
    request = asgi_search(owner.app, owner.workspace)
    try:
        await asyncio.wait_for(entered.wait(), 5)
        assert len(owner.filesystem.operations) == 1
        cancelled = next(iter(owner.filesystem.operations.values()))
        request.incoming.put_nowait({"type": "http.disconnect"})
        assert await asyncio.wait_for(asyncio.to_thread(cancelled.wait), 5)
        assert not request.task.done(), "the response must wait for the in-flight native operation"
        assert not request.sent
        release.set()
        await asyncio.wait_for(request.task, 5)
        status, payload = response(request)
        assert status == 499 and "client disconnected" in payload["detail"]
        assert opened == [owner.workspace]
        assert not owner.filesystem.operations and owner.environment.borrowers == 1
        assert (owner.workspace / "app.ts").read_text() == "kept\n"
    finally:
        release.set()
        request.task.cancel()
        await asyncio.gather(request.task, return_exceptions=True)


@pytest.mark.asyncio
async def test_local_search_keeps_real_scan_errors_visible(local_search, monkeypatch):
    from backend.workspace import executor_fs_helper as helper

    owner = local_search
    original = helper.os.scandir

    def denied_scandir(path):
        if Path(path) == owner.workspace:
            raise PermissionError("actual test scan denied")
        return original(path)

    monkeypatch.setattr(helper.os, "scandir", denied_scandir)
    request = asgi_search(owner.app, owner.workspace)
    await asyncio.wait_for(request.task, 5)
    status, payload = response(request)
    assert status == 500 and payload["detail"]["message"] == "Executor search was incomplete."
    assert "actual test scan denied" in payload["detail"]["errors"][0]["message"]
    assert not owner.filesystem.operations and owner.environment.borrowers == 1


@pytest.mark.asyncio
async def test_remote_disconnect_preserves_the_existing_uncancellable_rpc(tmp_path):
    workspace = tmp_path / "same-host-shaped-remote-workspace"
    workspace.mkdir()
    transport = InMemorySourceTransport()
    connection = RpcConnection(transport, on_notification=lambda *_: None, on_disconnect=lambda *_: None)
    environment = Environment(EnvironmentSpec(id="remote-fixture", program="unused-test-program"), client_name="search-test")
    environment.client.connection = connection
    context, attachment = captured_context(environment, workspace)
    assert attachment.is_remote

    @asynccontextmanager
    async def service_factory():
        async with ExecutorEditorService(context) as service:
            yield service

    request = asgi_search(search_application(service_factory), workspace)
    try:
        await asyncio.wait_for(transport.entered.wait(), 5)
        assert len(transport.sent) == 1 and transport.sent[0]["method"] == "fs/getMetadata"
        meta_call = transport.sent[0]
        transport.entered.clear()
        transport.incoming.put_nowait(json.dumps({"id": meta_call["id"], "result": {
            "isDirectory": True, "isFile": False, "size": 0, "modifiedAtMs": 0,
        }}))
        await asyncio.wait_for(transport.entered.wait(), 5)
        assert len(transport.sent) == 2 and transport.sent[1]["method"] == "fs/walk"
        request.incoming.put_nowait({"type": "http.disconnect"})
        await asyncio.sleep(0)
        assert not request.task.done() and len(connection.pending) == 1
        assert len(transport.sent) == 2, "the Source contract has no cancellation message for this walk"
        call = transport.sent[1]
        transport.incoming.put_nowait(json.dumps({"id": call["id"], "result": {
            "entries": [{"path": workspace.as_uri() + "/app.ts", "kind": "file"}], "errors": [], "truncated": False,
        }}))
        await asyncio.wait_for(request.task, 5)
        status, payload = response(request)
        assert status == 200 and payload["results"][0]["name"] == "app.ts"
        assert len(transport.sent) == 2 and not connection.pending
        assert request.incoming.qsize() == 2, "the remote route retains its original await, including disconnect behavior"
    finally:
        request.task.cancel()
        await asyncio.gather(request.task, return_exceptions=True)
        await attachment.lease.aclose()
        await environment.close()
        assert transport.closed and environment.borrowers == 0


@pytest.mark.asyncio
async def test_ownerless_search_keeps_its_existing_local_service(tmp_path):
    workspace = tmp_path / "ownerless"
    workspace.mkdir()
    (workspace / "app.ts").write_text("native content\n")

    @asynccontextmanager
    async def service_factory():
        yield WorkspaceService(get_workspace_root=lambda: workspace)

    request = asgi_search(search_application(service_factory), workspace)
    request.incoming.put_nowait({"type": "http.disconnect"})
    await asyncio.wait_for(request.task, 5)
    status, payload = response(request)
    assert status == 200 and payload["results"][0]["name"] == "app.ts"
    assert "conversation_id" not in payload and request.incoming.qsize() == 2


@pytest.mark.asyncio
async def test_absolute_path_search_supports_unicode_spaces_and_enforces_workspace_boundaries(local_search, tmp_path, monkeypatch):
    owner = local_search
    deep = owner.workspace / "src/deep/中文 目录"
    deep.mkdir(parents=True)
    target = deep / "same name.ts"
    target.write_text("export const ok = true;\n", encoding="utf-8")

    # Outside file must never leak through absolute or symlink queries.
    outside = tmp_path / "outside-secret.txt"
    outside.write_text("secret\n", encoding="utf-8")
    escape_link = owner.workspace / "escape-link.txt"
    try:
        escape_link.symlink_to(outside)
    except OSError:
        pass

    # 1. Exact absolute path in ExecutorEditorService resolves canonical relative path + works for /read.
    abs_req = asgi_search(owner.app, owner.workspace, query=f"  {target}  ")
    await asyncio.wait_for(abs_req.task, 5)
    status, payload = response(abs_req)
    assert status == 200
    assert payload["empty_reason"] is None
    assert payload["results"][0]["path"] == "src/deep/中文 目录/same name.ts"
    assert payload["results"][0]["kind"] == "file"

    # 2. Tilde (~/) path inside home works when HOME points to parent directory.
    monkeypatch.setenv("HOME", str(owner.workspace.parent))
    home_relative = "~/" + owner.workspace.name + "/src/deep/中文 目录/same name.ts"
    service = owner.services[-1]
    service.scope = replace(service.scope, user_home_uri=owner.workspace.parent.as_uri())
    tilde_req = asgi_search(owner.app, owner.workspace, query=home_relative)
    await asyncio.wait_for(tilde_req.task, 5)
    status, payload = response(tilde_req)
    assert status == 200 and payload["results"][0]["path"] == "src/deep/中文 目录/same name.ts"

    # 3. Directory vs missing vs outside vs symlink escape vs protected path boundaries.
    dir_req = asgi_search(owner.app, owner.workspace, query=str(deep))
    await asyncio.wait_for(dir_req.task, 5)
    status, dir_payload = response(dir_req)
    assert status == 200 and dir_payload["results"] == [] and dir_payload["empty_reason"] == "directory"

    missing_req = asgi_search(owner.app, owner.workspace, query=str(deep / "missing.ts"))
    await asyncio.wait_for(missing_req.task, 5)
    status, missing_payload = response(missing_req)
    assert status == 200 and missing_payload["results"] == [] and missing_payload["empty_reason"] is None

    outside_req = asgi_search(owner.app, owner.workspace, query=str(outside))
    await asyncio.wait_for(outside_req.task, 5)
    status, outside_payload = response(outside_req)
    assert status == 200 and outside_payload["results"] == [] and outside_payload["empty_reason"] == "outside_workspace"

    if escape_link.is_symlink():
        escape_req = asgi_search(owner.app, owner.workspace, query=str(escape_link))
        await asyncio.wait_for(escape_req.task, 5)
        status, escape_payload = response(escape_req)
        assert status == 200 and escape_payload["results"] == [] and escape_payload["empty_reason"] == "outside_workspace"

    protected = owner.workspace / ".gitconfig"
    protected.write_text("[user]\nname = hidden\n", encoding="utf-8")
    protected_req = asgi_search(owner.app, owner.workspace, query=str(protected))
    await asyncio.wait_for(protected_req.task, 5)
    status, _ = response(protected_req)
    assert status == 403

    # 4. Ownerless WorkspaceService symmetry via HTTP route.
    @asynccontextmanager
    async def ownerless_factory():
        yield WorkspaceService(get_workspace_root=lambda: owner.workspace)

    ownerless_app = search_application(ownerless_factory)
    ownerless_hit = asgi_search(ownerless_app, owner.workspace, query=str(target))
    await asyncio.wait_for(ownerless_hit.task, 5)
    status, hit_payload = response(ownerless_hit)
    assert status == 200 and hit_payload["results"][0]["path"] == "src/deep/中文 目录/same name.ts"

    ownerless_protected = asgi_search(ownerless_app, owner.workspace, query=str(protected))
    await asyncio.wait_for(ownerless_protected.task, 5)
    status, _ = response(ownerless_protected)
    assert status == 403

    # 5. Relative fuzzy search continues to work alongside absolute-path support.
    fuzzy_req = asgi_search(owner.app, owner.workspace, query="same name")
    await asyncio.wait_for(fuzzy_req.task, 5)
    status, fuzzy_payload = response(fuzzy_req)
    assert status == 200 and fuzzy_payload["results"][0]["path"] == "src/deep/中文 目录/same name.ts"
