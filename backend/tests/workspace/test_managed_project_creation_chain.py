from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException, Response
from fastapi.testclient import TestClient

from backend.api import routes_projects
from backend.conversations.repository import ConversationRepository
from backend.workspace import trust
from backend.workspace.project_sources import local_project_source_selection
from backend.workspace.recent_projects import RecentProjectStore
from backend.workspace.service import WorkspaceService


@pytest.fixture
def project_api(monkeypatch, tmp_path):
    state = tmp_path / "state"
    monkeypatch.setattr("backend.config.DATA_ROOT", state)
    monkeypatch.setattr("backend.config_helpers.DATA_ROOT", state)
    monkeypatch.setattr("backend.workspace.recent_projects.DEFAULT_STORE_PATH", state / "recent_projects.json")
    monkeypatch.setattr(trust, "TRUSTED_WORKSPACES_FILE", state / "trusted_workspaces.json")
    monkeypatch.setattr(routes_projects._state, "ws_manager", SimpleNamespace(iter_sessions=lambda: []))
    app = FastAPI()
    app.include_router(routes_projects.router)
    return TestClient(app), RecentProjectStore(), state


def test_name_only_project_mints_a_real_git_workspace_and_retains_identity_after_source_changes(project_api, tmp_path):
    client, store, state = project_api
    created = client.post("/api/projects", json={"name": "Research without source folders"})
    assert created.status_code == 200, created.text
    project = created.json()["project"]
    root = Path(project["managed_workspace_root"])
    assert project["source_folders"] == []
    assert project["path"] == str(root)
    assert root.is_relative_to(state / "projects")
    assert (root / ".git" / "HEAD").read_text().strip() == "ref: refs/heads/main"
    assert trust.is_workspace_trusted(root)
    assert not trust.is_workspace_trusted(root.parent)
    assert not trust.is_workspace_trusted(state)
    assert local_project_source_selection(root) == (project["path"], (root,))
    from backend.api.routes_local_environments import get_environments
    assert get_environments(Response())["projects"][0]["path"] == str(root)

    service = WorkspaceService(get_workspace_root=lambda: root)
    service.write_file("notes.md", "# Actual project file\n")
    assert service.read_file("notes.md").content == "# Actual project file\n"
    repo = ConversationRepository(tmp_path / "chats")
    chat = repo.create_conversation(workspace_root=str(root), execution_cwd=str(root))
    assert chat.project_id == project["path"] and chat.execution_cwd == str(root)

    source = tmp_path / "selected-source"
    source.mkdir()
    (source / "keep.txt").write_text("Existing user data")
    trust.trust_created_task_directory(source)
    edited = client.patch("/api/projects", json={"path": project["path"], "source_folders": [str(source)], "name": "Renamed"})
    assert edited.status_code == 200, edited.text
    loaded = RecentProjectStore().project_for_root(str(source))
    assert loaded.path == project["path"] and loaded.execution_root == str(source)
    assert loaded.managed_workspace_root == str(root)
    assert get_environments(Response())["projects"][0]["path"] == str(source)
    cleared = client.patch("/api/projects", json={"path": project["path"], "source_folders": []})
    assert cleared.status_code == 200, cleared.text
    restored = RecentProjectStore().project_for_root(str(root))
    assert restored.path == project["path"] and restored.execution_root == str(root)
    assert restored.source_folders == [] and restored.name == "Renamed"
    assert (root / "notes.md").read_text() == "# Actual project file\n"
    assert (source / "keep.txt").read_text() == "Existing user data"
    retained = repo.get_conversation(chat.id)
    assert retained.execution_cwd == str(root) and retained.project_id == project["path"]


def test_clearing_all_sources_allocates_managed_root_without_reusing_the_removed_source(project_api, tmp_path):
    client, store, _ = project_api
    source = tmp_path / "old-source"
    source.mkdir()
    (source / "unsaved.txt").write_text("Never moved or deleted")
    trust.trust_created_task_directory(source)
    original = store.create("Existing named project", [str(source)])
    edited = client.patch("/api/projects", json={"path": original.path, "source_folders": []})
    assert edited.status_code == 200, edited.text
    project = edited.json()["project"]
    managed = Path(project["managed_workspace_root"])
    assert managed != source
    assert project["path"] == original.path and project["source_folders"] == []
    assert RecentProjectStore().project_for_root(str(managed)).path == original.path
    assert RecentProjectStore().project_for_root(str(source)) is None
    assert (source / "unsaved.txt").read_text() == "Never moved or deleted"


def test_git_creation_failure_is_not_registered_or_reported_as_a_project(project_api, monkeypatch):
    client, store, _ = project_api
    monkeypatch.setattr(routes_projects, "run_delivery_command", AsyncMock(side_effect=HTTPException(409, "Actual git initialization failure")))
    response = client.post("/api/projects", json={"name": "Must not pretend to exist"})
    assert response.status_code == 409
    assert response.json()["detail"] == "Actual git initialization failure"
    assert store.list() == []
    assert not trust.TRUSTED_WORKSPACES_FILE.exists()


def test_managed_project_user_files_search_and_preview_succeed_while_state_and_escapes_stay_protected(project_api, tmp_path):
    from backend.security.sensitive_files import is_protected_write_path
    from backend.services.workspace_api_service import workspace_search_payload
    from backend.workspace.fuzzy_search import FuzzySearchEngine

    client, _store, state = project_api
    created = client.post("/api/projects", json={"name": "Managed files access"})
    assert created.status_code == 200, created.text
    managed_root = Path(created.json()["project"]["managed_workspace_root"])
    helper = managed_root / "src" / "lib" / "helper.ts"
    helper.parent.mkdir(parents=True, exist_ok=True)
    helper.write_text('export const marker = "HELPER_MARKER";\n', encoding="utf-8")

    # Search and preview on a name-only managed project work under the real DATA_ROOT.
    search_hits = FuzzySearchEngine(managed_root).search("helper", max_results=20, include_tests=True)
    assert [match.path for match in search_hits] == [helper]
    payload = workspace_search_payload(root=managed_root, query="helper", limit=20, include_tests=True, kind="file")
    assert len(payload["results"]) == 1
    assert payload["results"][0]["path"] == "src/lib/helper.ts"
    assert payload["results"][0]["name"] == "helper.ts"
    assert payload["results"][0]["kind"] == "file"
    service = WorkspaceService(get_workspace_root=lambda: managed_root)
    assert "HELPER_MARKER" in service.read_file("src/lib/helper.ts").content
    preview = service.preview_file("src/lib/helper.ts")
    assert preview["path"] == "src/lib/helper.ts"
    assert "HELPER_MARKER" in str(preview["content"])

    # External-source project stripped of all sources obtains a readable managed workspace too.
    ext_source = tmp_path / "ext-source"
    ext_source.mkdir()
    trust.trust_created_task_directory(ext_source)
    stripped = client.post("/api/projects", json={"name": "Strip sources", "source_folders": [str(ext_source)]})
    assert stripped.status_code == 200, stripped.text
    cleared = client.patch("/api/projects", json={"path": stripped.json()["project"]["path"], "source_folders": []})
    assert cleared.status_code == 200, cleared.text
    cleared_root = Path(cleared.json()["project"]["managed_workspace_root"])
    cleared_helper = cleared_root / "src" / "lib" / "helper.ts"
    cleared_helper.parent.mkdir(parents=True, exist_ok=True)
    cleared_helper.write_text('export const cleared = "HELPER_CLEARED";\n', encoding="utf-8")
    assert [m.path for m in FuzzySearchEngine(cleared_root).search("helper")] == [cleared_helper]
    assert "HELPER_CLEARED" in WorkspaceService(get_workspace_root=lambda: cleared_root).preview_file("src/lib/helper.ts")["content"]

    # Application state files, unregistered projects/, dangerous files, untrusted workspaces, and symlink escapes remain blocked.
    (state / "settings.json").write_text('{"secret": true}\n', encoding="utf-8")
    conv_file = state / "conversations" / "c1.json"
    conv_file.parent.mkdir(parents=True, exist_ok=True)
    conv_file.write_text("{}\n", encoding="utf-8")
    unregistered = state / "projects" / "unregistered-id" / "workspace" / "secret.txt"
    unregistered.parent.mkdir(parents=True, exist_ok=True)
    unregistered.write_text("UNREGISTERED_SECRET\n", encoding="utf-8")
    (managed_root / ".git" / "config").write_text("[core]\n", encoding="utf-8")
    minicode_rule = managed_root / ".minicode" / "rules.md"
    minicode_rule.parent.mkdir(parents=True, exist_ok=True)
    minicode_rule.write_text("internal rule\n", encoding="utf-8")

    for protected_path in [
        state / "recent_projects.json",
        state / "trusted_workspaces.json",
        state / "settings.json",
        conv_file,
        unregistered,
        managed_root / ".git" / "config",
        minicode_rule,
    ]:
        assert is_protected_write_path(protected_path) is True

    assert FuzzySearchEngine(managed_root).search("rules", include_tests=True) == []
    with pytest.raises(HTTPException) as rule_exc:
        service.preview_file(".minicode/rules.md")
    assert rule_exc.value.status_code == 403

    escape_settings = managed_root / "escape_settings.json"
    escape_settings.symlink_to(state / "settings.json")
    assert FuzzySearchEngine(managed_root).search("escape_settings", include_tests=True) == []
    with pytest.raises(HTTPException) as settings_exc:
        service.preview_file("escape_settings.json")
    assert settings_exc.value.status_code == 403

    escape_sibling = managed_root / "escape_sibling.ts"
    escape_sibling.symlink_to(cleared_helper)
    with pytest.raises(HTTPException):
        service.preview_file("escape_sibling.ts")

    # Removing trust revokes exemption immediately without any stale cache.
    trust.TRUSTED_WORKSPACES_FILE.write_text("[]", encoding="utf-8")
    assert is_protected_write_path(helper) is True
    assert FuzzySearchEngine(managed_root).search("helper", include_tests=True) == []
    with pytest.raises(HTTPException) as untrusted_exc:
        service.preview_file("src/lib/helper.ts")
    assert untrusted_exc.value.status_code == 403


def test_unnamed_projects_use_the_source_basename_or_a_unique_default(project_api, tmp_path):
    client, _, _ = project_api
    first = client.post("/api/projects", json={"name": ""}).json()["project"]
    second = client.post("/api/projects", json={}).json()["project"]
    assert (first["name"], second["name"]) == ("New project", "New project 2")
    assert first["path"] != second["path"]
    source = tmp_path / "Existing"
    source.mkdir()
    trust.trust_created_task_directory(source)
    result = client.post("/api/projects", json={"name": "  ", "source_folders": [str(source)]})
    assert result.json()["project"]["name"] == "Existing"


def test_explicitly_restricted_sources_never_grant_sibling_access_or_git_inventory(project_api, tmp_path, monkeypatch):
    client, _, _ = project_api
    restricted, allowed = tmp_path / "restricted", tmp_path / "allowed"
    restricted.mkdir()
    allowed.mkdir()
    trust.trust_created_task_directory(allowed)
    def declared(path):
        return "untrusted" if path == restricted else None

    monkeypatch.setattr(trust, "project_trust_level_from_user_config", declared)
    monkeypatch.setattr(routes_projects, "project_trust_level_from_user_config", declared)
    result = client.post("/api/projects", json={"source_folders": [str(restricted), str(allowed)]})
    assert result.status_code == 200, result.text
    assert not trust.is_workspace_trusted(restricted)
    assert local_project_source_selection(restricted)[1] == (restricted,)
    assert local_project_source_selection(allowed)[1] == (allowed,)
    assert client.get("/api/projects/git-origins", params={"project_path": str(restricted)}).status_code == 403


@pytest.mark.parametrize("initialize_git, error_status", [(False, None), (True, 409), (True, 503), (True, None)])
def test_onboarding_can_start_without_git(project_api, monkeypatch, caplog, initialize_git, error_status):
    client, store, _ = project_api
    command = AsyncMock(wraps=routes_projects.run_delivery_command)
    if error_status:
        command.side_effect = HTTPException(error_status, "Git unavailable")
    monkeypatch.setattr(routes_projects, "run_delivery_command", command)
    response = client.post("/api/projects", json={
        "name": "New project", "source_folders": [], "initialize_git_repository": initialize_git,
    })
    assert response.status_code == 200, response.text
    root = Path(response.json()["project"]["managed_workspace_root"])
    assert root.is_dir() and trust.is_workspace_trusted(root)
    assert store.project_for_root(str(root)).execution_root == str(root)
    assert command.await_count == int(initialize_git)
    assert (root / ".git").is_dir() == (initialize_git and error_status is None)
    if error_status:
        assert "Git unavailable" in caplog.text
