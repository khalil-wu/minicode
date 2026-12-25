"""Settings actions resolve registered sources without granting workspace access."""
from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend import config
from backend.api import routes_llm
from backend.config_layers import load_config_layers_state
from backend.services import plugin_settings_service
from backend.services import agent_config_settings_service
from backend.workspace import trust
from backend.workspace.api import create_workspace_router


@pytest.fixture
def registered_settings(monkeypatch, tmp_path):
    workspace = tmp_path / "workspace"
    (workspace / ".git").mkdir(parents=True)
    profile_home = tmp_path / "profile"
    profile_home.mkdir()
    settings = profile_home / "settings.json"
    settings.write_text("{}", encoding="utf-8")
    profile = profile_home / "audit.config.toml"
    profile.write_text(
        '[[hooks.pre_tool_use]]\n[[hooks.pre_tool_use.hooks]]\n'
        'type = "command"\ncommand = "node profile-hook.js"\n',
        encoding="utf-8",
    )
    data = profile_home / "data"
    data.mkdir()
    plugin = tmp_path / "installed" / "fixture-plugin"
    manifest = plugin / ".minicode-plugin" / "plugin.json"
    manifest.parent.mkdir(parents=True)
    manifest.write_text(json.dumps({"name": "fixture-plugin", "hooks": {
        "stop": [{"hooks": [{"type": "command", "command": "node installed-hook.js"}]}],
    }}), encoding="utf-8")
    trusted_file = tmp_path / "trusted-workspaces.json"
    trusted_file.write_text(json.dumps([str(workspace)]), encoding="utf-8")
    monkeypatch.setattr(trust, "TRUSTED_WORKSPACES_FILE", trusted_file)
    monkeypatch.setattr(routes_llm, "SETTINGS_FILE", settings)
    monkeypatch.setattr(config, "DATA_ROOT", data)

    def load_stack(*, cwd=None):
        return load_config_layers_state(
            state_root=profile_home, user_config_file=settings, profile="audit", cwd=cwd,
            system_config_path=tmp_path / "absent-system.toml",
            requirements_path=tmp_path / "absent-requirements.toml",
            trust_resolver=trust.is_workspace_trusted,
        )

    monkeypatch.setattr(config, "load_config_layer_stack", load_stack)
    monkeypatch.setattr(agent_config_settings_service, "load_config_layer_stack", load_stack)
    monkeypatch.setattr(plugin_settings_service, "get_plugin_snapshot", lambda **_kwargs: {
        "plugins_enabled": True,
        "plugins": [{"id": "fixture-plugin", "path": str(plugin), "enabled": True,
                     "manifest_paths": [str(manifest)]}],
    })
    monkeypatch.setattr(plugin_settings_service, "plugin_install_root", lambda: plugin.parent)
    app = FastAPI()
    app.include_router(routes_llm.router)
    app.include_router(create_workspace_router())
    with TestClient(app) as client:
        yield SimpleNamespace(client=client, workspace=workspace, settings=settings,
                              profile=profile, manifest=manifest, data=data,
                              trusted_file=trusted_file)


@pytest.mark.parametrize("kind", ["config", "data"])
def test_global_target_ignores_forged_path_and_runtime_outside_workspace(registered_settings, kind):
    fixture = registered_settings
    target = fixture.settings if kind == "config" else fixture.data
    before = fixture.trusted_file.read_bytes()
    response = fixture.client.get("/api/settings/open-target", params={
        "kind": kind, "workspace_root": str(fixture.workspace),
        "path": str(fixture.workspace / "forged.json"),
        "apiBaseUrl": "http://untrusted.invalid", "runtimeToken": "renderer-token",
    })
    assert response.status_code == 200, response.text
    assert response.json() == {"path": str(target.resolve())}
    assert response.headers["cache-control"] == "no-store"
    assert not trust.is_workspace_trusted(target.parent)
    assert fixture.trusted_file.read_bytes() == before


def test_user_scope_opens_the_actual_active_profile_and_retains_the_legacy_global_action(registered_settings):
    fixture = registered_settings
    response = fixture.client.get("/api/settings/open-target", params={"kind": "config", "scope_id": "user", "workspace_root": str(fixture.workspace)})
    assert response.status_code == 200, response.text
    assert response.json() == {"path": str(fixture.profile.resolve()), "workspace_root": ""}
    assert fixture.client.get("/api/settings/open-target", params={"kind": "config"}).json() == {"path": str(fixture.settings.resolve())}
    assert fixture.client.get("/api/settings/open-target", params={"kind": "config", "scope_id": "managed"}).status_code == 404


@pytest.mark.parametrize("source", ["profile", "manifest"])
def test_hook_action_resolves_the_current_profile_or_installed_registry_source(registered_settings, source):
    fixture = registered_settings
    target: Path = getattr(fixture, source)
    inventory = fixture.client.get("/api/settings/hooks", params={"workspace_root": str(fixture.workspace)})
    assert inventory.status_code == 200, inventory.text
    hook = next(entry for entry in inventory.json()["hooks"] if entry["source_path"] == str(target.resolve()))
    before = fixture.trusted_file.read_bytes()
    response = fixture.client.get("/api/settings/open-target", params={
        "kind": "hook", "workspace_root": str(fixture.workspace), "hook_key": hook["key"],
        "path": str(fixture.workspace / "renderer-selected.json"),
    })
    assert response.status_code == 200, response.text
    assert response.json() == {"path": str(target.resolve()), "workspace_root": ""}
    assert response.headers["cache-control"] == "no-store"
    assert not trust.is_workspace_trusted(target.parent)
    assert fixture.trusted_file.read_bytes() == before


@pytest.mark.parametrize("source", ["profile", "manifest"])
def test_removed_source_invalidates_the_previous_hook_key(registered_settings, source):
    fixture = registered_settings
    target: Path = getattr(fixture, source)
    params = {"workspace_root": str(fixture.workspace)}
    inventory = fixture.client.get("/api/settings/hooks", params=params)
    hook = next(entry for entry in inventory.json()["hooks"] if entry["source_path"] == str(target.resolve()))
    target.unlink()
    response = fixture.client.get("/api/settings/open-target", params={**params, "kind": "hook", "hook_key": hook["key"]})
    assert response.status_code == 404
    assert response.json() == {"detail": "Hook is no longer registered; reload its configuration."}
    assert all(entry["key"] != hook["key"] for entry in fixture.client.get("/api/settings/hooks", params=params).json()["hooks"])


def test_an_arbitrary_path_is_not_a_registered_action(registered_settings):
    fixture = registered_settings
    response = fixture.client.get("/api/settings/open-target", params={"kind": "path", "path": str(fixture.profile)})
    assert response.status_code == 422
    response = fixture.client.get("/api/settings/open-target", params={"kind": "hook", "hook_key": str(fixture.manifest), "workspace_root": str(fixture.workspace)})
    assert response.status_code == 404


@pytest.mark.parametrize("trusted", [True, False])
def test_project_target_resolves_only_the_discovered_scope_with_its_actual_owner(registered_settings, trusted):
    fixture = registered_settings
    path = fixture.workspace / ".minicode" / "config.toml"
    path.parent.mkdir()
    path.write_text('model_verbosity = "high"\n', encoding="utf-8")
    if not trusted:
        fixture.trusted_file.write_text("[]", encoding="utf-8")
    before = fixture.trusted_file.read_bytes()
    payload = fixture.client.get("/api/settings/agent-config", params={"workspace_root": str(fixture.workspace)}).json()
    scope = payload["scopes"][0]
    assert scope["kind"] == "project"
    assert bool(scope["disabled_reason"]) is not trusted
    response = fixture.client.get("/api/settings/open-target", params={"kind": "config", "scope_id": scope["id"],
        "workspace_root": str(fixture.workspace), "path": str(fixture.profile), "project_workspace_root": str(fixture.profile.parent)})
    assert response.status_code == 200, response.text
    assert response.json() == {"path": str(path.resolve()), "workspace_root": str(fixture.workspace)}
    assert fixture.trusted_file.read_bytes() == before
    path.unlink()
    path.parent.rmdir()
    response = fixture.client.get("/api/settings/open-target", params={"kind": "config", "scope_id": scope["id"], "workspace_root": str(fixture.workspace)})
    assert response.status_code == 404, response.text


def test_project_target_cannot_be_replayed_into_a_different_workspace_registry(registered_settings):
    fixture = registered_settings
    folder = fixture.workspace / ".minicode"
    folder.mkdir()
    path = folder / "config.toml"
    path.write_text("# original project\n", encoding="utf-8")
    scope_id = fixture.client.get("/api/settings/agent-config", params={"workspace_root": str(fixture.workspace)}).json()["scopes"][0]["id"]
    other = fixture.workspace.parent / "other-workspace"
    (other / ".git").mkdir(parents=True)
    response = fixture.client.get("/api/settings/open-target", params={"kind": "config", "scope_id": scope_id, "workspace_root": str(other)})
    assert response.status_code == 404, response.text
    assert path.read_text(encoding="utf-8") == "# original project\n"


def editor_session(fixture, monkeypatch, workspace, conversation_id=""):
    from unittest.mock import Mock
    from backend.api import _state
    summary = SimpleNamespace(archived=False, execution_cwd=str(workspace), worktree_path="", workspace_root=str(workspace))
    repository = SimpleNamespace(get_conversation_summary=Mock(return_value=summary))
    session = SimpleNamespace(session_id="settings-editor-session", active_conversation_id=conversation_id,
        conversation_repo=repository, environment_manager=None, editor_config_files={})
    monkeypatch.setattr(_state, "ws_manager", SimpleNamespace(get_session=lambda value: session if value == session.session_id else None))
    return session, {"workspace_root": str(workspace), "session_id": session.session_id, "conversation_id": conversation_id}


@pytest.mark.parametrize("conversation_id", ["", "actual-editor-chat"])
def test_registered_project_tabs_read_compare_write_and_repair_invalid_toml_without_granting_their_directory(registered_settings, monkeypatch, conversation_id):
    fixture = registered_settings
    parent_file = fixture.workspace / ".minicode" / "config.toml"
    parent_file.parent.mkdir()
    parent_file.write_text('model_verbosity = "high" # parent\n', encoding="utf-8")
    child = fixture.workspace / "child"
    child_file = child / ".minicode" / "config.toml"
    child_file.parent.mkdir(parents=True)
    child_file.write_text('web_search = "cached" # child\n', encoding="utf-8")
    neighbor = fixture.workspace / "private-neighbor.txt"
    neighbor.write_text("never authorized by settings open", encoding="utf-8")
    session, owner = editor_session(fixture, monkeypatch, child, conversation_id)
    trusted_before = fixture.trusted_file.read_bytes()
    profile_before = fixture.profile.read_bytes()
    user_before = fixture.settings.read_bytes()
    for path in (parent_file, child_file):
        opened = fixture.client.get("/api/settings/open-target", params={**owner, "editor_workspace_root": owner["workspace_root"], "kind": "config", "scope_id": f"project:{path.parent.parent}"})
        assert opened.status_code == 200, opened.text
        assert opened.json()["path"] == str(path)
    assert len(session.editor_config_files) == 2
    parent_read = fixture.client.get("/api/workspace/file", params={**owner, "path": str(parent_file)})
    child_read = fixture.client.get("/api/workspace/file", params={**owner, "path": str(child_file)})
    assert parent_read.status_code == child_read.status_code == 200, (parent_read.text, child_read.text)
    assert parent_read.json()["workspace_root"] == str(child)
    invalid = 'model_verbosity = "unfinished'
    written = fixture.client.put("/api/workspace/file/compare-write", params=owner,
        json={"path": str(parent_file), "expected_hash": parent_read.json()["content_hash"], "content": invalid})
    assert written.status_code == 200, written.text
    assert parent_file.read_text(encoding="utf-8") == invalid
    reread = fixture.client.get("/api/workspace/file", params={**owner, "path": str(parent_file)})
    assert reread.status_code == 200 and reread.json()["content"] == invalid, reread.text
    stale = fixture.client.put("/api/workspace/file/compare-write", params=owner,
        json={"path": str(parent_file), "expected_hash": parent_read.json()["content_hash"], "content": "must not overwrite"})
    assert stale.status_code == 409, stale.text
    fixed = 'model_verbosity = "medium" # repaired\n'
    repaired = fixture.client.put("/api/workspace/file/compare-write", params=owner,
        json={"path": str(parent_file), "expected_hash": written.json()["content_hash"], "content": fixed})
    assert repaired.status_code == 200, repaired.text
    child_written = fixture.client.put("/api/workspace/file/compare-write", params=owner,
        json={"path": str(child_file), "expected_hash": child_read.json()["content_hash"], "content": 'web_search = "live" # child retained\n'})
    assert child_written.status_code == 200, child_written.text
    assert parent_file.read_text(encoding="utf-8") == fixed
    denied_status = 400 if conversation_id else 403
    assert fixture.client.get("/api/workspace/file", params={**owner, "path": str(neighbor)}).status_code == denied_status
    assert fixture.client.put("/api/workspace/file/compare-write", params=owner,
        json={"path": str(neighbor), "expected_hash": "", "content": "must not write"}).status_code == denied_status
    assert neighbor.read_text(encoding="utf-8") == "never authorized by settings open"
    assert fixture.trusted_file.read_bytes() == trusted_before
    assert fixture.profile.read_bytes() == profile_before and fixture.settings.read_bytes() == user_before
    if not conversation_id:
        session.conversation_repo.get_conversation_summary.assert_not_called()


def test_project_editor_registration_and_reads_keep_the_actual_session_and_conversation_owner(registered_settings, monkeypatch):
    fixture = registered_settings
    folder = fixture.workspace / ".minicode"
    folder.mkdir()
    path = folder / "config.toml"
    path.write_text("# original\n", encoding="utf-8")
    session, owner = editor_session(fixture, monkeypatch, fixture.workspace, "editor-chat")
    opened = fixture.client.get("/api/settings/open-target", params={**owner, "editor_workspace_root": owner["workspace_root"], "kind": "config", "scope_id": f"project:{fixture.workspace}"})
    assert opened.status_code == 200, opened.text
    session.active_conversation_id = "next-chat"
    denied = fixture.client.get("/api/workspace/file", params={**owner, "path": str(path)})
    assert denied.status_code == 409 and "owner is stale" in denied.text
    other_session = {**owner, "session_id": "another-window-session"}
    denied = fixture.client.get("/api/workspace/file", params={**other_session, "path": str(path)})
    assert denied.status_code == 404, denied.text
    denied = fixture.client.get("/api/settings/open-target", params={**owner, "editor_workspace_root": owner["workspace_root"], "kind": "config", "scope_id": f"project:{fixture.workspace}"})
    assert denied.status_code == 409, denied.text
    assert path.read_text(encoding="utf-8") == "# original\n"


def test_import_result_file_uses_actual_ledger_identity_and_existing_exact_editor_permission(registered_settings, monkeypatch):
    import asyncio
    from backend.api import routes_import
    from backend.services.external_agent_import import ExternalAgentImportService
    fixture = registered_settings
    home = fixture.settings.parent / "import-source"
    source = home / ".claude" / "CLAUDE.md"
    source.parent.mkdir(parents=True)
    source.write_text("Original external instructions", encoding="utf-8")
    service = ExternalAgentImportService(source_home=home, config_home=fixture.settings.parent,
        settings_file=fixture.settings, state_dir=fixture.data)
    monkeypatch.setattr(routes_import, "_service", service)
    plan = service.detect(provider_ids=["claude"])
    item = next(item for item in plan["items"] if item["item_type"] == "instructions")
    outcome = asyncio.run(service.import_items(plan["detection_id"], [item["id"]], workspace_root=str(fixture.workspace)))
    session, owner = editor_session(fixture, monkeypatch, fixture.workspace)
    target = Path(item["target_path"])
    before = fixture.trusted_file.read_bytes()
    identity = {"kind": "import-item", "import_id": outcome["history"]["id"], "item_id": item["id"]}
    opened = fixture.client.get("/api/settings/open-target", params={**owner, **identity, "path": str(fixture.profile)})
    assert opened.status_code == 200, opened.text
    assert opened.json() == {"path": str(target), "workspace_root": ""}
    read = fixture.client.get("/api/workspace/file", params={**owner, "path": str(target)})
    assert read.status_code == 200 and read.json()["content"] == "Original external instructions", read.text
    saved = fixture.client.put("/api/workspace/file/compare-write", params=owner,
        json={"path": str(target), "expected_hash": read.json()["content_hash"], "content": "User edited only the registered imported file"})
    assert saved.status_code == 200, saved.text
    assert target.read_text() == "User edited only the registered imported file"
    assert source.read_text() == "Original external instructions"
    assert fixture.client.get("/api/workspace/file", params={**owner, "path": str(fixture.profile)}).status_code == 403
    assert fixture.trusted_file.read_bytes() == before
    assert len(session.editor_config_files) == 1
    for patch in ({"item_id": str(fixture.profile)}, {"import_id": "removed-import"}):
        denied = fixture.client.get("/api/settings/open-target", params={**owner, **identity, **patch})
        assert denied.status_code == 404, denied.text
    assert len(session.editor_config_files) == 1


@pytest.mark.parametrize("conversation_id", ["", "target-window-chat"])
def test_projectless_user_profile_registers_with_a_separate_editor_owner_without_granting_adjacent_files(registered_settings, monkeypatch, conversation_id):
    fixture = registered_settings
    child = fixture.workspace / "editor-child"
    child.mkdir()
    project = child / ".minicode" / "config.toml"
    project.parent.mkdir()
    project.write_text('model_verbosity = "low" # local project must not affect global discovery\n', encoding="utf-8")
    session, owner = editor_session(fixture, monkeypatch, child, conversation_id)
    monkeypatch.chdir(child)
    trusted_before = fixture.trusted_file.read_bytes()
    project_before = project.read_bytes()
    adjacent_before = fixture.settings.read_bytes()
    global_config = fixture.client.get("/api/settings/agent-config")
    assert global_config.status_code == 200, global_config.text
    assert [scope["id"] for scope in global_config.json()["scopes"]] == ["user"]
    opened = fixture.client.get("/api/settings/open-target", params={"kind": "config", "scope_id": "user",
        "editor_workspace_root": str(child), "session_id": session.session_id, "conversation_id": conversation_id})
    assert opened.status_code == 200, opened.text
    assert opened.json() == {"path": str(fixture.profile.resolve()), "workspace_root": ""}
    assert session.editor_config_files == {(str(child.resolve()), str(fixture.profile.resolve())): str(fixture.profile.resolve())}
    read = fixture.client.get("/api/workspace/file", params={**owner, "path": str(fixture.profile)})
    assert read.status_code == 200, read.text
    assert read.json()["workspace_root"] == str(child)
    authored = read.json()["content"] + '\nmodel_verbosity = "high" # global editor change\n'
    saved = fixture.client.put("/api/workspace/file/compare-write", params=owner,
        json={"path": str(fixture.profile), "expected_hash": read.json()["content_hash"], "content": authored})
    assert saved.status_code == 200, saved.text
    assert fixture.profile.read_text(encoding="utf-8") == authored
    denied_status = 400 if conversation_id else 403
    denied = fixture.client.get("/api/workspace/file", params={**owner, "path": str(fixture.settings)})
    assert denied.status_code == denied_status, denied.text
    denied = fixture.client.put("/api/workspace/file/compare-write", params=owner,
        json={"path": str(fixture.settings), "expected_hash": "", "content": "must not write an adjacent file"})
    assert denied.status_code == denied_status, denied.text
    assert fixture.settings.read_bytes() == adjacent_before
    assert project.read_bytes() == project_before
    assert fixture.trusted_file.read_bytes() == trusted_before
    assert not trust.is_workspace_trusted(fixture.profile.parent)


def test_config_registration_requires_the_explicit_editor_owner_and_rejects_a_different_conversation_workspace(registered_settings, monkeypatch):
    fixture = registered_settings
    session, owner = editor_session(fixture, monkeypatch, fixture.workspace, "owned-editor-chat")
    missing = fixture.client.get("/api/settings/open-target", params={**owner, "kind": "config", "scope_id": "user"})
    assert missing.status_code == 422, missing.text
    assert missing.json()["detail"] == "An editor workspace owner is required."
    other = fixture.workspace.parent / "different-editor-owner"
    other.mkdir()
    stale = fixture.client.get("/api/settings/open-target", params={**owner, "kind": "config", "scope_id": "user",
        "editor_workspace_root": str(other)})
    assert stale.status_code == 409, stale.text
    assert stale.json()["detail"] == "Workspace execution owner is stale."
    assert session.editor_config_files == {}


@pytest.mark.parametrize("conversation_id", ["", "actual-hook-editor-chat"])
def test_hook_editor_registration_resolves_project_and_profile_sources_and_blocks_managed_and_neighbors(registered_settings, monkeypatch, conversation_id):
    fixture = registered_settings
    project_hook_dir = fixture.workspace / ".minicode"
    project_hook_dir.mkdir(exist_ok=True)
    project_hook = project_hook_dir / "hooks.json"
    project_hook.write_text(
        json.dumps({"hooks": {"stop": [{"hooks": [{"type": "command", "command": "node project-hook.js"}]}]}}),
        encoding="utf-8",
    )
    managed_file = fixture.settings.parent / "managed-system.toml"
    managed_file.write_text('[[hooks.pre_tool_use]]\n[[hooks.pre_tool_use.hooks]]\ntype = "command"\ncommand = "echo admin"\n', encoding="utf-8")

    # Exercise managed rejection alongside recent project workspace derivation when workspace_root="".
    from backend.workspace.recent_projects import RecentProject, RecentProjectStore
    project = RecentProject(path=str(fixture.workspace), name=fixture.workspace.name, project_type="folder", last_opened=1.0)
    monkeypatch.setattr(RecentProjectStore, "list", lambda self: [project])
    orig_load = agent_config_settings_service.load_config_layer_stack

    def load_with_system(*, cwd=None):
        stack = orig_load(cwd=cwd)
        from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
        managed_cfg = {"hooks": {"pre_tool_use": [{"hooks": [{"type": "command", "command": "echo admin"}]}]}}
        return ConfigLayerStack((ConfigLayer(ConfigLayerSource("system", file=str(managed_file)), managed_cfg), *stack.get_layers()))

    monkeypatch.setattr("backend.config.load_config_layer_stack", load_with_system)
    monkeypatch.setattr(agent_config_settings_service, "load_config_layer_stack", load_with_system)

    all_hooks = fixture.client.get("/api/settings/hooks").json()["hooks"]
    project_entry = next(entry for entry in all_hooks if entry["source_path"] == str(project_hook.resolve()))
    managed_entry = next(entry for entry in all_hooks if entry["is_managed"])

    derived = fixture.client.get("/api/settings/open-target", params={"kind": "hook", "hook_key": project_entry["key"]})
    assert derived.status_code == 200, derived.text
    assert derived.json() == {"path": str(project_hook.resolve()), "workspace_root": str(fixture.workspace.resolve())}

    blocked_managed = fixture.client.get("/api/settings/open-target", params={"kind": "hook", "hook_key": managed_entry["key"]})
    assert blocked_managed.status_code == 404

    neighbor = fixture.settings.parent / "hooks.secret.json"
    neighbor.write_text("never authorized by opening profile hook", encoding="utf-8")
    session, owner = editor_session(fixture, monkeypatch, fixture.workspace, conversation_id)
    profile_hook = next(entry for entry in all_hooks if entry["source_path"] == str(fixture.profile.resolve()))
    trusted_before = fixture.trusted_file.read_bytes()

    opened = fixture.client.get(
        "/api/settings/open-target",
        params={**owner, "editor_workspace_root": owner["workspace_root"], "kind": "hook", "hook_key": profile_hook["key"]},
    )
    assert opened.status_code == 200, opened.text
    assert opened.json() == {"path": str(fixture.profile.resolve()), "workspace_root": ""}
    assert session.editor_config_files == {
        (str(fixture.workspace.resolve()), str(fixture.profile.resolve())): str(fixture.profile.resolve())
    }

    read = fixture.client.get("/api/workspace/file", params={**owner, "path": str(fixture.profile)})
    assert read.status_code == 200, read.text
    updated_toml = read.json()["content"] + '# updated via registered hook editor\n'
    saved = fixture.client.put(
        "/api/workspace/file/compare-write",
        params=owner,
        json={"path": str(fixture.profile), "expected_hash": read.json()["content_hash"], "content": updated_toml},
    )
    assert saved.status_code == 200, saved.text
    assert fixture.profile.read_text(encoding="utf-8") == updated_toml

    denied_status = 400 if conversation_id else 403
    assert fixture.client.get("/api/workspace/file", params={**owner, "path": str(neighbor)}).status_code == denied_status
    assert fixture.trusted_file.read_bytes() == trusted_before
    assert not trust.is_workspace_trusted(fixture.profile.parent)


def test_workspace_open_target_enforces_registered_and_trusted_boundaries(registered_settings, monkeypatch):
    from backend.workspace import state as workspace_state

    fixture = registered_settings
    monkeypatch.setattr(workspace_state, "WORKSPACE_STATE_FILE", fixture.data / "active_workspace.json")
    monkeypatch.setattr(workspace_state, "_active_workspace_root", None)
    before = fixture.trusted_file.read_bytes()

    # No active workspace and omitted workspace_root -> 404
    empty = fixture.client.get("/api/settings/open-target", params={"kind": "workspace"})
    assert empty.status_code == 404

    # Trusted workspace opens cleanly and ignores forged path= parameter
    opened = fixture.client.get("/api/settings/open-target", params={
        "kind": "workspace",
        "workspace_root": str(fixture.workspace),
        "path": str(fixture.profile),
    })
    assert opened.status_code == 200, opened.text
    assert opened.json() == {"path": str(fixture.workspace.resolve())}
    assert opened.headers["cache-control"] == "no-store"

    # Unregistered arbitrary sub-directory inside workspace, sibling, or symlink escape -> 403
    sub = fixture.workspace / "unregistered-sub"
    sub.mkdir()
    assert fixture.client.get("/api/settings/open-target", params={"kind": "workspace", "workspace_root": str(sub)}).status_code == 403

    outside = fixture.workspace.parent / "untrusted-folder"
    outside.mkdir()
    assert fixture.client.get("/api/settings/open-target", params={"kind": "workspace", "workspace_root": str(outside)}).status_code == 403

    escape_link = fixture.workspace / "escape-link"
    escape_link.symlink_to(outside, target_is_directory=True)
    assert fixture.client.get("/api/settings/open-target", params={"kind": "workspace", "workspace_root": str(escape_link)}).status_code == 403

    # Active workspace fallback opens cleanly when trusted
    workspace_state.set_active_workspace_root(fixture.workspace)
    active_res = fixture.client.get("/api/settings/open-target", params={"kind": "workspace"})
    assert active_res.status_code == 200
    assert active_res.json() == {"path": str(fixture.workspace.resolve())}

    # Untrusted workspace rejected even if previously active
    fixture.trusted_file.write_text("[]", encoding="utf-8")
    assert fixture.client.get("/api/settings/open-target", params={"kind": "workspace", "workspace_root": str(fixture.workspace)}).status_code == 403
    assert fixture.client.get("/api/settings/open-target", params={"kind": "workspace"}).status_code == 403
    assert fixture.trusted_file.read_bytes() == b"[]"
    workspace_state.set_active_workspace_root(None)
    assert before != b""
