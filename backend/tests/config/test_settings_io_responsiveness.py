"""Settings must use current files without multiplying disk work or blocking the loop."""
from __future__ import annotations

import asyncio
from collections import Counter
import json
from pathlib import Path
from threading import get_ident
from types import SimpleNamespace

from fastapi import Response

from backend.api import routes_local_environments as environments_api
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.hooks.discovery import discover_hook_snapshot
from backend.hooks.manager import HookManager
from backend.services import hook_settings_service as hooks
from backend.services import local_environment_settings as environments
from backend.services import worktree_settings_service as worktrees
from backend.workspace import trust as workspace_trust


def test_project_environment_listing_discovers_files_once_and_observes_the_next_edit(tmp_path, monkeypatch):
    root = tmp_path / "project"
    document = root / ".minicode" / "environments" / "environment.toml"
    document.parent.mkdir(parents=True)
    document.write_text('version = 1\nname = "First"\n[setup]\nscript = "echo setup"\n')
    monkeypatch.setattr(environments, "SELECTIONS_FILE", tmp_path / "selections.json")
    monkeypatch.setattr(workspace_trust, "is_workspace_trusted", lambda _root: True)
    original = environments.discover_environments
    calls = []
    def discover(*args, **kwargs):
        calls.append(args[0])
        return original(*args, **kwargs)
    monkeypatch.setattr(environments, "discover_environments", discover)
    first = environments_api.get_environments(Response(), workspace_root=str(root))
    assert first["selected_config_path"] == str(document)
    assert first["configs"][0]["environment"]["name"] == "First"
    assert len(calls) == 1
    document.write_text(document.read_text().replace('"First"', '"Edited"'))
    second = environments_api.get_environments(Response(), workspace_root=str(root))
    assert second["configs"][0]["environment"]["name"] == "Edited"
    assert second["configs"][0]["revision"] != first["configs"][0]["revision"]
    assert len(calls) == 2


def test_hook_write_scans_and_updates_real_configuration_off_the_event_loop(tmp_path, monkeypatch):
    path = tmp_path / "settings.json"
    path.write_text(json.dumps({"hooks": {"pre_tool_use": [{"hooks": [{"type": "command", "command": "echo fixture"}]}]}}))
    loop_thread = get_ident()
    disk_threads = []
    def manager(_root):
        disk_threads.append(get_ident())
        stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(path)), json.loads(path.read_text())),))
        return HookManager.from_snapshot(discover_hook_snapshot(config_stack=stack,
            workspace_root=None, workspace_trusted=True, plugin_sources=[]))
    key = manager(None).list_hooks()["hooks"][0]["key"]
    disk_threads.clear()
    def update(mutator):
        disk_threads.append(get_ident())
        data = json.loads(path.read_text())
        mutator(data)
        path.write_text(json.dumps(data))
    config_change_threads = []
    async def config_change(**_kwargs):
        config_change_threads.append(get_ident())
    monkeypatch.setattr(hooks, "load_hook_manager_for_workspace", manager)
    monkeypatch.setattr(hooks, "_update_settings_json", update)
    monkeypatch.setattr(hooks, "run_config_change_hook", config_change)
    monkeypatch.setattr("backend.workspace.recent_projects.RecentProjectStore", lambda: SimpleNamespace(list=lambda: []))
    result = asyncio.run(hooks.update_hook_settings([{"key": key, "enabled": False}]))
    assert result["hooks"][0]["enabled"] is False
    assert json.loads(path.read_text())["hooks"]["state"][key]["enabled"] is False
    assert len(disk_threads) == 3 and loop_thread not in disk_threads
    assert config_change_threads == [loop_thread]


def test_worktree_listing_reuses_resolved_paths_but_rechecks_protection_on_next_request(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    pool = tmp_path / "worktrees"
    trees = [pool / f"tree-{index}" for index in range(12)]
    for tree in trees:
        tree.mkdir(parents=True)
    registry = tmp_path / "managed-worktrees.json"
    registry.write_text(json.dumps([{"path": str(tree), "repo_root": str(repo), "branch": "fixture",
        "created_at": "2026-01-01", "last_used_at": "2026-01-01"} for tree in trees]))
    monkeypatch.setattr(worktrees, "MANAGED_WORKTREES_FILE", registry)
    conversations = [SimpleNamespace(id=f"chat-{index}", worktree_path="", execution_cwd=str(tree / "src"),
        workspace_root=str(tree), git_branch="fixture", pinned=False, created_at="2026-01-01", updated_at="2026-01-02")
        for index, tree in enumerate(trees)]
    repository = SimpleNamespace(list_conversations=lambda **_kwargs: conversations)
    trusted = True
    trust_calls = []
    def trust(root):
        trust_calls.append(root)
        return trusted
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", trust)
    monkeypatch.setattr("backend.agent.runtime.default_runtime_if_initialized", lambda: None)
    original_resolve = Path.resolve
    resolutions = Counter()
    def resolve(path, *args, **kwargs):
        resolutions[str(path)] += 1
        return original_resolve(path, *args, **kwargs)
    monkeypatch.setattr(Path, "resolve", resolve)
    first = worktrees.list_managed_worktrees(repository=repository)
    assert all(row["can_remove"] and len(row["conversation_ids"]) == 1 for row in first)
    assert all(resolutions[str(tree / "src")] == 1 for tree in trees)
    assert trust_calls == [repo]
    conversations[0].pinned = True
    trusted = False
    second = worktrees.list_managed_worktrees(repository=repository)
    assert not any(row["can_remove"] for row in second)
    assert next(row for row in second if row["path"] == str(trees[0]))["protection_reason"] == "pinned"
    assert all(row["protection_reason"] == "repository_not_trusted" for row in second if row["path"] != str(trees[0]))
    assert trust_calls == [repo, repo]
