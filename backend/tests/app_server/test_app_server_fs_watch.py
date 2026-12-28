"""Connection-scoped filesystem changes through the actual app-server RPC dispatcher."""
from __future__ import annotations

import asyncio
import os
import sys

import pytest
import pytest_asyncio

from backend.app_server.service import AppServerService
from backend.tests.app_server.test_app_server_remote_control_user_verification import connected
from backend.workspace.file_watcher import WorkspaceFileWatcher


@pytest_asyncio.fixture
async def service(tmp_path):
    instance = AppServerService(default_workspace=tmp_path)
    yield instance
    await instance.shutdown()


@pytest.fixture
def observers(monkeypatch):
    # Exercise RPC, path matching and delivery deterministically without waiting
    # for a particular OS's directory event stream.
    active = {}

    def start(watcher):
        assert watcher.workspace_root not in active
        active[watcher.workspace_root] = watcher

    def stop(watcher):
        active.pop(watcher.workspace_root)

    monkeypatch.setattr(WorkspaceFileWatcher, "start", start)
    monkeypatch.setattr(WorkspaceFileWatcher, "stop", stop)
    return active


async def receive(client):
    event = await asyncio.wait_for(client.transport.outgoing.get(), 3)
    assert event["method"] == "fs/changed"
    return event["params"]


@pytest.mark.asyncio
async def test_exact_watch_id_is_connection_scoped_and_rejection_preserves_the_first_watch(service, tmp_path, observers):
    root = tmp_path.resolve()
    target = root / "HEAD"
    target.write_text("main")
    args = {"watchId": " head ", "path": str(target)}
    async with connected(service) as first, connected(service) as second:
        for client in (first, second):
            assert (await client.request("fs/watch", args))["result"] == {"path": str(target)}
        assert len(observers) == 1
        duplicate = await first.request("fs/watch", {**args, "path": str(root / "other")})
        assert duplicate["error"] == {"code": -32600, "message": "watchId already exists:  head "}
        assert (await second.request("fs/unwatch", {"watchId": " head "}))["result"] == {}
        assert (await first.request("fs/unwatch", {"watchId": "head"}))["result"] == {}
        observers[root].on_change(root / "other", "modified")
        observers[root].on_change(target, "modified")
        assert await receive(first) == {"watchId": " head ", "changedPaths": [str(target)]}
        assert second.transport.outgoing.empty()
    service.unbind(first.session)
    assert not observers


@pytest.mark.asyncio
async def test_invalid_watch_requests_do_not_register(service, tmp_path, observers):
    async with connected(service) as client:
        for method, params in [
            ("fs/watch", {"path": str(tmp_path)}), ("fs/watch", {"watchId": "x"}),
            ("fs/watch", {"path": "relative", "watchId": "x"}),
            ("fs/watch", {"path": str(tmp_path), "watchId": 1}),
            ("fs/unwatch", {}), ("fs/unwatch", {"watchId": None}),
        ]:
            assert (await client.request(method, params))["error"]["code"] == -32600
        assert not observers


@pytest.mark.asyncio
async def test_directory_returns_sorted_direct_children_in_requested_namespace(service, tmp_path, observers):
    root = tmp_path.resolve() / "repo"
    root.mkdir()
    alias = tmp_path / "alias"
    try:
        alias.symlink_to(root, target_is_directory=True)
    except OSError:
        if os.name != "nt":
            raise
        alias = root
    async with connected(service) as client:
        assert (await client.request("fs/watch", {"path": str(alias), "watchId": "dir"}))["result"] == {"path": str(alias)}
        watcher = observers[root]
        assert not watcher.recursive
        for path in [root, root / "sub" / "deep", root / "HEAD", alias / "FETCH_HEAD", root / "HEAD"]:
            watcher.on_change(path, "modified")
        assert await receive(client) == {"watchId": "dir", "changedPaths": [str(alias / "FETCH_HEAD"), str(alias / "HEAD")]}
        watcher.on_change(root / "HEAD", "deleted")
        assert (await client.request("fs/unwatch", {"watchId": "dir"}))["result"] == {}
        assert not observers
        await asyncio.sleep(0.24)
        assert client.transport.outgoing.empty()


@pytest.mark.asyncio
async def test_missing_path_follows_ancestor_creation_and_removal_with_bounded_watches(service, tmp_path, observers):
    root = tmp_path.resolve()
    target = root / "refs" / "heads" / "main"
    async with connected(service) as client:
        await client.request("fs/watch", {"path": str(target), "watchId": "file"})
        for path in [root / "refs", target.parent]:
            assert list(observers) == [path.parent]
            assert not observers[path.parent].recursive
            path.mkdir()
            observers[path.parent].on_change(path, "created")
        assert list(observers) == [target.parent]
        await asyncio.sleep(0.24)
        assert client.transport.outgoing.empty()
        target.write_text("new")
        observers[target.parent].on_change(target, "moved")
        expected = {"watchId": "file", "changedPaths": [str(target)]}
        assert await receive(client) == expected
        target.unlink()
        target.parent.rmdir()
        observers[target.parent].on_change(target.parent, "deleted")
        assert await receive(client) == expected
        assert list(observers) == [target.parent.parent]


@pytest.mark.asyncio
async def test_parent_only_changes_follow_missing_paths_without_reporting_siblings(service, tmp_path, observers):
    root = tmp_path.resolve()
    target = root / "refs" / "main"
    async with connected(service) as client:
        await client.request("fs/watch", {"path": str(target), "watchId": "file"})
        await client.request("fs/watch", {"path": str(root), "watchId": "root"})
        target.parent.mkdir()
        observers[root].on_change(root, "modified")
        assert set(observers) == {root, target.parent}
        await asyncio.sleep(0.24)
        assert client.transport.outgoing.empty()
        target.write_text("new")
        observers[target.parent].on_change(target.parent, "modified")
        assert await receive(client) == {"watchId": "file", "changedPaths": [str(target)]}
        (target.parent / "other").write_text("unrelated")
        observers[target.parent].on_change(target.parent, "modified")
        observers[root].on_change(root, "modified")
        await asyncio.sleep(0.24)
        assert client.transport.outgoing.empty()
        target.unlink()
        observers[target.parent].on_change(target.parent, "modified")
        assert await receive(client) == {"watchId": "file", "changedPaths": [str(target)]}


@pytest.mark.asyncio
@pytest.mark.parametrize("initial", [True, False])
async def test_directory_created_during_watch_registration_is_followed(service, tmp_path, observers, monkeypatch, initial):
    root = tmp_path.resolve()
    target = root / "pending" / "nested"
    if initial:
        target.parent.mkdir()
    start = WorkspaceFileWatcher.start

    def create_during_registration(watcher):
        if watcher.workspace_root == target.parent:
            target.mkdir()
        start(watcher)

    monkeypatch.setattr(WorkspaceFileWatcher, "start", create_during_registration)
    async with connected(service) as client:
        args = {"watchId": "dir", "path": str(target)}
        assert (await client.request("fs/watch", args))["result"] == {"path": str(target)}
        if not initial:
            target.parent.mkdir()
            observers[root].on_change(target.parent, "created")
        assert list(observers) == [target]
        assert not observers[target].recursive
        assert await receive(client) == {"watchId": "dir", "changedPaths": [str(target)]}
        child = target / "file.txt"
        child.write_text("first")
        observers[target].on_change(child, "created")
        observers[target].on_change(target, "modified")
        assert await receive(client) == {"watchId": "dir", "changedPaths": [str(child)]}
        assert (await client.request("fs/unwatch", {"watchId": "dir"}))["result"] == {}
        assert not observers


@pytest.mark.asyncio
async def test_failed_registration_recheck_releases_the_id_and_pending_delivery(service, tmp_path, observers, monkeypatch):
    root = tmp_path.resolve()
    target = root / "target"
    start = WorkspaceFileWatcher.start

    def fail_on_target(watcher):
        if watcher.workspace_root == target:
            raise PermissionError("cannot observe target")
        target.mkdir()
        start(watcher)

    async with connected(service) as client:
        args = {"watchId": "dir", "path": str(target)}
        with monkeypatch.context() as patch:
            patch.setattr(WorkspaceFileWatcher, "start", fail_on_target)
            assert "error" in await client.request("fs/watch", args)
        assert not observers
        assert (await client.request("fs/watch", args))["result"] == {"path": str(target)}
        assert list(observers) == [target]
        await asyncio.sleep(0.24)
        assert client.transport.outgoing.empty()


@pytest.mark.skipif(sys.platform != "darwin", reason="exercises the native watchdog FSEvents emitter")
@pytest.mark.asyncio
async def test_fsevents_follows_new_directories_and_their_files(service, tmp_path):
    target = tmp_path.resolve() / "pending" / "nested"
    async with connected(service) as client:
        args = {"watchId": "dir", "path": str(target)}
        assert (await client.request("fs/watch", args))["result"] == {"path": str(target)}
        # The macOS stream starts on the emitter thread. Make the two directory
        # creations separate native events before writing into the new watch.
        await asyncio.sleep(0.3)
        target.parent.mkdir()
        await asyncio.sleep(0.4)
        target.mkdir()
        assert await receive(client) == {"watchId": "dir", "changedPaths": [str(target)]}
        child = target / "file.txt"
        child.write_text("first")
        assert await receive(client) == {"watchId": "dir", "changedPaths": [str(child)]}
        assert (await client.request("fs/unwatch", {"watchId": "dir"}))["result"] == {}
