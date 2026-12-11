"""Registered source folders must reach the production hook registry on read/write."""
from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from backend import config
from backend.api import routes_llm, routes_projects
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.hooks.manager import load_hook_manager_for_workspace
from backend.services import hook_settings_service as hooks
from backend.workspace.recent_projects import RecentProject, RecentProjectStore


@pytest.fixture
def owned_registry(tmp_path, monkeypatch):
    user_file = tmp_path / "user" / "settings.json"
    user_file.parent.mkdir()
    user_file.write_text(json.dumps({"hooks": {"pre_tool_use": [{"hooks": [{"type": "command", "command": "echo user"}]}]}}))
    roots = [tmp_path / "first folder", tmp_path / "工程"]
    for index, root in enumerate(roots):
        hook_file = root / ".minicode" / "hooks.json"
        hook_file.parent.mkdir(parents=True)
        hook_file.write_text(json.dumps({"hooks": {"PreToolUse": [{"hooks": [{"type": "command", "command": f"echo project-{index}"}]}]}}))
    store = RecentProjectStore(tmp_path / "recent_projects.json")
    store._save([RecentProject(str(roots[0]), "Two sources", "project", 1, source_folders=[str(root) for root in roots])])
    scanned = []

    def stack(*, cwd=None, **_kwargs):
        scanned.append(cwd)
        layers = [ConfigLayer(ConfigLayerSource("user", file=str(user_file)), json.loads(user_file.read_text()))]
        if cwd is not None:
            layers.append(ConfigLayer(ConfigLayerSource("project", file=str(cwd / ".minicode" / "config.toml")), {}))
        return ConfigLayerStack(tuple(layers))

    async def config_change(**_kwargs):
        return None

    monkeypatch.setattr(config, "SETTINGS_FILE", user_file)
    monkeypatch.setattr("backend.config_helpers.SETTINGS_FILE", user_file)
    monkeypatch.setattr(hooks, "SETTINGS_FILE", user_file)
    monkeypatch.setattr(config, "load_config_layer_stack", stack)
    monkeypatch.setattr("backend.hooks.manager.is_workspace_trusted_for_hooks", lambda _root: True)
    monkeypatch.setattr("backend.workspace.recent_projects.RecentProjectStore", lambda: store)
    monkeypatch.setattr(routes_projects, "RecentProjectStore", lambda: store)
    monkeypatch.setattr(hooks, "run_config_change_hook", config_change)
    app = FastAPI()
    app.include_router(routes_llm.router)
    app.include_router(routes_projects.router)
    with TestClient(app) as client:
        yield SimpleNamespace(client=client, roots=[str(root) for root in roots], user_file=user_file, scanned=scanned, store=store)


def test_registered_multifolder_read_write_and_real_turn_registry(owned_registry):
    env = owned_registry
    projects = env.client.get("/api/projects").json()["projects"]
    assert projects[0]["source_folders"] == env.roots
    params = [("cwds", root) for root in projects[0]["source_folders"]]
    initial = env.client.get("/api/settings/hooks", params=params)
    assert initial.status_code == 200, initial.text
    assert initial.headers["cache-control"] == "no-store"
    payload = initial.json()
    assert {entry["command"] for entry in payload["hooks"]} == {"echo user", "echo project-0", "echo project-1"}
    assert {entry["cwd"] for entry in payload["entries"] if entry["source"] == "project"} == set(env.roots)
    target = next(entry for entry in payload["hooks"] if entry["command"] == "echo project-1")
    env.scanned.clear()
    write = env.client.put("/api/settings/hooks", json={"cwds": env.roots, "updates": [{
        "key": target["key"], "enabled": False, "trusted_hash": target["current_hash"],
    }]})
    assert write.status_code == 200, write.text
    assert env.scanned == [Path(root) for root in env.roots] * 2
    states = json.loads(env.user_file.read_text())["hooks"]["state"]
    assert states[target["key"]] == {"enabled": False, "trusted_hash": target["current_hash"]}
    assert len(states) == 1
    # This is the same loader used at turn admission, not a settings-only catalog.
    manager = load_hook_manager_for_workspace(Path(env.roots[1]), plugin_sources=[])
    entry = next(entry for entry in manager.list_hooks()["hooks"] if entry["key"] == target["key"])
    assert entry["enabled"] is False
    assert entry["trust_status"] == "trusted"
    refreshed = env.client.get("/api/settings/hooks", params=params).json()
    assert {entry["key"] for entry in refreshed["hooks"]} == {entry["key"] for entry in payload["hooks"]}


def test_default_registry_includes_all_project_sources_and_deduplicates_roots(owned_registry):
    env = owned_registry
    initial = env.client.get("/api/settings/hooks").json()
    assert {entry["command"] for entry in initial["hooks"]} == {"echo user", "echo project-0", "echo project-1"}
    env.scanned.clear()
    scoped = env.client.get("/api/settings/hooks", params=[("cwds", env.roots[1]), ("cwds", env.roots[1])])
    assert scoped.status_code == 200
    assert env.scanned == [Path(env.roots[1])]
    assert {entry["command"] for entry in scoped.json()["hooks"]} == {"echo user", "echo project-1"}


def test_write_rejects_hook_outside_captured_project_scope_without_writing(owned_registry):
    env = owned_registry
    first = env.client.get("/api/settings/hooks", params={"workspace_root": env.roots[0]}).json()
    target = next(entry for entry in first["hooks"] if entry["command"] == "echo project-0")
    before = env.user_file.read_bytes()
    write = env.client.put("/api/settings/hooks", json={"cwds": [env.roots[1]], "updates": [{"key": target["key"], "enabled": False}]})
    assert write.status_code == 409
    assert "reload hooks" in write.text
    assert env.user_file.read_bytes() == before


@pytest.mark.parametrize("cwds", [[""], ["  "], [None]])
def test_invalid_scope_cannot_fall_back_to_global_hooks(owned_registry, cwds):
    before = owned_registry.user_file.read_bytes()
    write = owned_registry.client.put("/api/settings/hooks", json={"cwds": cwds, "updates": []})
    assert write.status_code in (409, 422)
    assert owned_registry.user_file.read_bytes() == before


def test_conflicting_legacy_and_multi_root_scope_is_rejected(owned_registry):
    env = owned_registry
    read = env.client.get("/api/settings/hooks", params={"workspace_root": env.roots[0], "cwds": env.roots[1]})
    assert read.status_code == 409
    assert "either cwds or workspace_root" in read.text
