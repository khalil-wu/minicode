from __future__ import annotations

import json
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api import routes_projects
from backend.runtime_env import sanitized_git_env
from backend.services import project_git_inventory_service as inventory_module
from backend.services.project_git_inventory_service import ProjectGitInventoryService
from backend.workspace.recent_projects import RecentProjectStore


def git(root: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=root, env=sanitized_git_env(root),
                          capture_output=True, check=True, text=True).stdout.rstrip("\n")


def repository(root: Path, *, commit: bool = False) -> Path:
    root.mkdir()
    git(root, "init", "-q", "-b", "main")
    if commit:
        git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
            "commit", "--allow-empty", "-qm", "initial")
    return root


@pytest.fixture
def service():
    service = ProjectGitInventoryService()
    try:
        yield service
    finally:
        service.close()


@pytest.fixture
def project_api(monkeypatch, tmp_path, service):
    path = tmp_path / "state" / "recent_projects.json"
    monkeypatch.setattr("backend.workspace.recent_projects.DEFAULT_STORE_PATH", path)
    monkeypatch.setattr(routes_projects, "is_workspace_trusted", lambda _root: True)
    monkeypatch.setattr(routes_projects, "project_git_inventory", service)
    monkeypatch.setattr(routes_projects, "_publish", AsyncMock(return_value={}))
    app = FastAPI()
    app.include_router(routes_projects.router)
    with TestClient(app) as client:
        yield RecentProjectStore(path), client


def test_registered_sources_use_real_unborn_git_without_remote_and_do_not_persist_facts(project_api, tmp_path):
    store, client = project_api
    active = tmp_path / "active"
    active.mkdir()
    inactive = repository(tmp_path / "inactive")
    project = store.create("Research", [str(active), str(inactive)])
    before = store._store_path.read_bytes()
    response = client.get("/api/projects/git-origins", params={"project_path": project.path})
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    assert response.json() == {"project_path": project.path, "project_kind": "local",
        "workspace_roots": [str(active), str(inactive)], "unavailable_roots": [],
        "origins": [{"dir": str(inactive), "root": str(inactive), "common_dir": str(inactive / ".git"), "origin_url": None}]}
    assert store._store_path.read_bytes() == before
    assert "origins" not in client.get("/api/projects").json()["projects"][0]
    assert not (active / ".git").exists()


def test_subdirectories_match_requested_dirs_and_linked_checkouts_remain_distinct(service, tmp_path):
    checkout = repository(tmp_path / "checkout", commit=True)
    first, second = checkout / "first", checkout / "second"
    first.mkdir(); second.mkdir()
    linked = tmp_path / "linked"
    git(checkout, "worktree", "add", "-qb", "linked", str(linked))
    assert (linked / ".git").is_file()
    data = service.inventory(str(checkout), (str(first), str(second), str(linked)))
    assert [origin["dir"] for origin in data["origins"]] == list(map(str, (first, second, linked)))
    assert [origin["root"] for origin in data["origins"]] == list(map(str, (checkout, checkout, linked)))
    assert {origin["common_dir"] for origin in data["origins"]} == {str(checkout / ".git")}


def test_zero_source_project_probes_the_real_managed_workspace(project_api):
    store, client = project_api
    created = client.post("/api/projects", json={"name": "Managed research", "source_folders": []})
    assert created.status_code == 200
    project = created.json()["project"]
    managed = project["managed_workspace_root"]
    response = client.get("/api/projects/git-origins", params={"project_path": project["path"]})
    assert response.status_code == 200
    assert response.json()["workspace_roots"] == [managed]
    assert response.json()["origins"][0]["root"] == managed
    assert store.list()[0].source_folders == []


@pytest.mark.parametrize("path", ["file:///tmp/project", "ssh://host/project", "executor://host/project", "relative/project"])
def test_executor_or_relative_identity_never_reaches_local_git(project_api, monkeypatch, path):
    _store, client = project_api
    monkeypatch.setattr(inventory_module, "run_ui_git_metadata", lambda *_args, **_kwargs: pytest.fail("Local Git must not be called"))
    assert client.get("/api/projects/git-origins", params={"project_path": path}).status_code == 422


def test_unregistered_secondary_and_untrusted_roots_are_not_probed(project_api, tmp_path, monkeypatch):
    store, client = project_api
    first, second = tmp_path / "first", tmp_path / "second"
    first.mkdir(); second.mkdir()
    project = store.create("Registered", [str(first), str(second)])
    monkeypatch.setattr(inventory_module, "run_ui_git_metadata", lambda *_args, **_kwargs: pytest.fail("Denied roots must not be probed"))
    assert client.get("/api/projects/git-origins", params={"project_path": str(second)}).status_code == 404
    monkeypatch.setattr(routes_projects, "is_workspace_trusted", lambda root: root != second)
    assert client.get("/api/projects/git-origins", params={"project_path": project.path}).status_code == 403


def test_stale_source_snapshot_is_rejected_and_new_generation_is_probed(project_api, tmp_path, monkeypatch, service):
    store, client = project_api
    first, second = tmp_path / "first", repository(tmp_path / "second")
    first.mkdir()
    project = store.create("Changing", [str(first), str(second)])
    real_inventory = service.inventory

    def change_sources(*args, **kwargs):
        result = real_inventory(*args, **kwargs)
        store.update(project.path, {"source_folders": [str(first)]})
        return result

    monkeypatch.setattr(service, "inventory", change_sources)
    assert client.get("/api/projects/git-origins", params={"project_path": project.path}).status_code == 409
    monkeypatch.setattr(service, "inventory", real_inventory)
    current = client.get("/api/projects/git-origins", params={"project_path": project.path})
    assert current.status_code == 200 and current.json()["origins"] == []


def test_source_update_invalidates_cached_negative_and_probes_new_root(project_api, tmp_path):
    store, client = project_api
    first, second = tmp_path / "first", tmp_path / "second"
    first.mkdir(); second.mkdir()
    project = store.create("Changing", [str(first), str(second)])
    assert client.get("/api/projects/git-origins", params={"project_path": project.path}).json()["origins"] == []
    git(second, "init", "-q", "-b", "main")
    updated = client.patch("/api/projects", json={"path": project.path, "source_folders": [str(second)]})
    assert updated.status_code == 200
    current = client.get("/api/projects/git-origins", params={"project_path": project.path}).json()
    assert current["workspace_roots"] == [str(second)] and current["origins"][0]["dir"] == str(second)


@pytest.mark.parametrize("failure", [PermissionError("denied"), subprocess.TimeoutExpired("git", 10), FileNotFoundError("git missing")])
def test_unknown_git_failures_do_not_turn_into_known_non_repository(service, monkeypatch, tmp_path, failure):
    def fail(*_args, **_kwargs):
        raise failure
    monkeypatch.setattr(inventory_module, "run_ui_git_metadata", fail)
    data = service.inventory(str(tmp_path), (str(tmp_path),))
    assert data["origins"] == [] and data["unavailable_roots"] == [str(tmp_path)]


def test_concurrent_reads_share_fixed_metadata_probe_and_never_query_status(service, monkeypatch, tmp_path):
    started, release = threading.Event(), threading.Event()
    calls = []

    def metadata(root, *args, **_kwargs):
        calls.append((root, args))
        if args[0] == "rev-parse":
            started.set()
            assert release.wait(3)
            return subprocess.CompletedProcess(args, 0, f"{tmp_path}\n{tmp_path / '.git'}\n", "")
        return subprocess.CompletedProcess(args, 1, "", "")

    monkeypatch.setattr(inventory_module, "run_ui_git_metadata", metadata)
    with ThreadPoolExecutor(max_workers=2) as readers:
        first = readers.submit(service.inventory, str(tmp_path), (str(tmp_path),))
        assert started.wait(3)
        second = readers.submit(service.inventory, str(tmp_path), (str(tmp_path),))
        release.set()
        assert first.result(timeout=3) == second.result(timeout=3)
    assert [args for _root, args in calls] == [("rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"),
                                              ("config", "--get", "remote.origin.url")]


def test_short_cache_expiry_force_refresh_and_unavailable_retry(service, monkeypatch, tmp_path):
    now, calls = [10.0], []
    monkeypatch.setattr(inventory_module.time, "monotonic", lambda: now[0])

    def metadata(root, *args, **_kwargs):
        calls.append(args)
        return subprocess.CompletedProcess(args, 128, "", "fatal: not a git repository (or any of the parent directories): .git\n")

    monkeypatch.setattr(inventory_module, "run_ui_git_metadata", metadata)
    for _ in range(2):
        assert service.inventory(str(tmp_path), (str(tmp_path),))["unavailable_roots"] == []
    assert len(calls) == 1
    now[0] += 5
    service.inventory(str(tmp_path), (str(tmp_path),))
    service.inventory(str(tmp_path), (str(tmp_path),), force_refresh=True)
    assert len(calls) == 3

    def unavailable(*_args, **_kwargs):
        calls.append(("unknown",))
        raise PermissionError("denied")

    monkeypatch.setattr(inventory_module, "run_ui_git_metadata", unavailable)
    service.inventory(str(tmp_path), (str(tmp_path),), force_refresh=True)
    now[0] += 1
    service.inventory(str(tmp_path), (str(tmp_path),))
    assert len(calls) == 5


def test_invalidation_does_not_accept_an_old_inflight_probe_into_new_cache(service, monkeypatch, tmp_path):
    started, release = threading.Event(), threading.Event()
    calls = []

    def metadata(_root, *args, **_kwargs):
        calls.append(args)
        if len(calls) == 1:
            started.set()
            assert release.wait(3)
        return subprocess.CompletedProcess(args, 128, "", "fatal: not a git repository (or any of the parent directories): .git\n")

    monkeypatch.setattr(inventory_module, "run_ui_git_metadata", metadata)
    with ThreadPoolExecutor(max_workers=1) as reader:
        old = reader.submit(service.inventory, str(tmp_path), (str(tmp_path),))
        assert started.wait(3)
        service.invalidate()
        assert service.inventory(str(tmp_path), (str(tmp_path),))["origins"] == []
        release.set()
        old.result(timeout=3)
    service.inventory(str(tmp_path), (str(tmp_path),))
    assert len(calls) == 2


def test_old_git_without_path_format_uses_the_same_metadata_authority(service, monkeypatch, tmp_path):
    calls = []

    def metadata(_root, *args, **_kwargs):
        calls.append(args)
        outputs = {("rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"):
                       f"--path-format=absolute\n{tmp_path}\n.git\n",
                   ("rev-parse", "--show-toplevel"): f"{tmp_path}\n",
                   ("rev-parse", "--git-common-dir"): ".git\n",
                   ("config", "--get", "remote.origin.url"): "https://example.invalid/project.git\n"}
        return subprocess.CompletedProcess(args, 0, outputs[args], "")

    monkeypatch.setattr(inventory_module, "run_ui_git_metadata", metadata)
    origin = service.inventory(str(tmp_path), (str(tmp_path),))["origins"][0]
    assert origin["common_dir"] == str(tmp_path / ".git")
    assert origin["origin_url"] == "https://example.invalid/project.git"
    assert len(calls) == 4
