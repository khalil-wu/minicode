"""Real files and HTTP receipts for User/profile/Admin configuration ownership."""
from __future__ import annotations

import json
import tomllib
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend import config_helpers
from backend.api import routes_llm
from backend.services import agent_config_settings_service as service


@pytest.fixture
def catalog(monkeypatch, tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    user = home / "settings.json"
    user.write_text(json.dumps({"model_verbosity": "low", "llm": {"custom": {"api_key": "private-user-key"}}}), encoding="utf-8")
    workspace = tmp_path / "workspace"
    (workspace / ".git").mkdir(parents=True)
    managed = tmp_path / "managed"
    managed.mkdir()
    requirements = tmp_path / "requirements.toml"
    monkeypatch.setattr(config_helpers, "STATE_ROOT", home)
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", user)
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(tmp_path / "absent-system.toml"))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(managed))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(requirements))
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex"))
    monkeypatch.delenv("CODEX_PROFILE", raising=False)
    monkeypatch.delenv("MINICODE_PROFILE", raising=False)
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _root: True)
    hook = AsyncMock(return_value=None)
    monkeypatch.setattr(service, "run_config_change_hook", hook)
    app = FastAPI()
    app.include_router(routes_llm.router)
    with TestClient(app) as client:
        yield SimpleNamespace(client=client, home=home, user=user, workspace=workspace, managed=managed,
                              requirements=requirements, hook=hook, monkeypatch=monkeypatch)


def read(catalog, workspace=None):
    response = catalog.client.get("/api/settings/agent-config", params={"workspace_root": str(workspace or catalog.workspace)})
    assert response.status_code == 200, response.text
    return response.json()


def save(catalog, payload, **patch):
    user = next(scope for scope in payload["scopes"] if scope["id"] == "user")
    return catalog.client.put("/api/settings/agent-config", json={"workspace_root": str(catalog.workspace),
        "scope_id": "user", "expected_version": user["version"], **patch})


def test_update_transport_preserves_scope_version_and_explicit_null():
    request = routes_llm.AgentConfigUpdate(workspace_root=None, scope_id="managed", expected_version="read-version", model_verbosity=None)
    assert request.model_dump(exclude_unset=True) == {"workspace_root": None, "scope_id": "managed", "expected_version": "read-version", "model_verbosity": None}


def test_public_projection_excludes_secrets_and_null_removes_only_the_authored_override(catalog):
    before = read(catalog)
    assert [scope["id"] for scope in before["scopes"]] == ["user"]
    assert before["scopes"][0]["path"] == str(catalog.user)
    assert before["scopes"][0]["values"] == {"model_verbosity": "low"}
    assert "private-user-key" not in json.dumps(before)
    response = save(catalog, before, model_verbosity=None)
    assert response.status_code == 200, response.text
    after = response.json()
    assert after["effective"]["model_verbosity"] is None
    assert "model_verbosity" not in after["scopes"][0]["values"]
    assert after["write"]["status"] == "applied"
    assert after["write"]["fields"]["model_verbosity"]["requested_value"] is None
    assert json.loads(catalog.user.read_text())["llm"]["custom"]["api_key"] == "private-user-key"
    catalog.hook.assert_awaited_once_with(source="user_settings", file_path=str(catalog.user))


def test_last_user_profile_is_read_written_and_opened_without_reformatting_other_values(catalog):
    profile = catalog.home / "audit.config.toml"
    profile.write_text('# authored profile\nmodel_verbosity = "high" # keep comment\n\n[sandbox_workspace_write]\nnetwork_access = false # network comment\nexclude_tmpdir_env_var = true\n', encoding="utf-8")
    catalog.monkeypatch.setenv("MINICODE_PROFILE", "audit")
    before = read(catalog)
    assert before["path"] == before["scopes"][0]["path"] == str(profile)
    assert before["scopes"][0]["source"]["profile"] == "audit"
    response = save(catalog, before, network_access=True)
    assert response.status_code == 200, response.text
    assert response.json()["write"]["path"] == str(profile)
    assert "# authored profile" in profile.read_text()
    assert "# network comment" in profile.read_text()
    assert tomllib.loads(profile.read_text())["sandbox_workspace_write"] == {"network_access": True, "exclude_tmpdir_env_var": True}
    response = save(catalog, response.json(), model_verbosity=None)
    assert response.status_code == 200, response.text
    assert "model_verbosity" not in tomllib.loads(profile.read_text())
    assert response.json()["effective"]["model_verbosity"] == "low"
    assert json.loads(catalog.user.read_text())["model_verbosity"] == "low"
    opened = catalog.client.get("/api/settings/open-target", params={"kind": "config", "scope_id": "user", "workspace_root": str(catalog.workspace)})
    assert opened.status_code == 200, opened.text
    assert opened.json() == {"path": str(profile), "workspace_root": ""}


def test_stale_version_rejects_before_writing_and_a_fresh_patch_preserves_the_other_edit(catalog):
    before = read(catalog)
    external = json.loads(catalog.user.read_text())
    external["model_reasoning_summary"] = "detailed"
    catalog.user.write_text(json.dumps(external), encoding="utf-8")
    bytes_before = catalog.user.read_bytes()
    response = save(catalog, before, model_verbosity="high")
    assert response.status_code == 409, response.text
    assert "changed since it was read" in response.json()["detail"]
    assert catalog.user.read_bytes() == bytes_before
    response = save(catalog, read(catalog), model_verbosity="high")
    assert response.status_code == 200, response.text
    assert json.loads(catalog.user.read_text())["model_reasoning_summary"] == "detailed"


def test_written_user_value_reports_actual_project_override_without_false_failure(catalog):
    (catalog.workspace / ".minicode").mkdir()
    (catalog.workspace / ".minicode" / "config.toml").write_text('web_search = "live"\n', encoding="utf-8")
    before = read(catalog)
    response = save(catalog, before, web_search="disabled")
    assert response.status_code == 200, response.text
    after = response.json()
    assert after["write"]["status"] == "overridden"
    assert next(scope for scope in after["scopes"] if scope["id"] == "user")["values"]["web_search"] == "disabled"
    assert after["effective"]["web_search"] == "live"
    assert after["write"]["fields"]["web_search"]["overriding_source"]["source"]["type"] == "project"
    assert json.loads(catalog.user.read_text())["web_search"] == "disabled"


def test_real_managed_scope_is_readonly_and_locks_only_its_effective_fields(catalog):
    managed_file = catalog.managed / "managed-settings.json"
    managed_file.write_text(json.dumps({"sandbox_mode": "read-only", "llm": {"custom": {"api_key": "private-admin-key"}}}), encoding="utf-8")
    before = read(catalog)
    admin = before["scopes"][1]
    assert admin["id"] == "managed" and admin["readonly"] is True
    assert admin["values"] == {"sandbox_mode": "read-only"}
    assert before["origins"]["sandbox_mode"]["source"]["type"] == "legacy_managed_config_file"
    assert "private-admin-key" not in json.dumps(before)
    original = catalog.user.read_bytes()
    assert save(catalog, before, sandbox_mode="workspace-write").status_code == 409
    assert catalog.client.put("/api/settings/agent-config", json={"scope_id": "managed", "model_verbosity": "high"}).status_code == 409
    assert catalog.user.read_bytes() == original
    catalog.hook.assert_not_awaited()
    assert save(catalog, before, model_verbosity="high").status_code == 200
    opened = catalog.client.get("/api/settings/open-target", params={"kind": "config", "scope_id": "managed"})
    assert opened.json() == {"path": str(managed_file), "workspace_root": ""}


def test_requirements_are_public_options_and_cannot_be_bypassed_by_unset(catalog):
    catalog.requirements.write_text('allowed_sandbox_modes = ["read-only"]\n', encoding="utf-8")
    before = read(catalog)
    assert before["requirements"]["allowed_sandbox_modes"] == ["read-only"]
    original = catalog.user.read_bytes()
    assert save(catalog, before, sandbox_mode="danger-full-access").status_code == 409
    assert save(catalog, before, sandbox_mode=None).status_code == 409
    assert catalog.user.read_bytes() == original


@pytest.mark.parametrize("allowed", [None, [], ["cached"], ["indexed"], ["live"]])
def test_real_config_api_can_persist_disabled_search_without_relaxing_other_modes(catalog, allowed):
    if allowed is not None:
        catalog.requirements.write_text(f"allowed_web_search_modes = {json.dumps(allowed)}\n", encoding="utf-8")
    requirement_bytes = catalog.requirements.read_bytes() if catalog.requirements.exists() else None
    before = read(catalog)
    assert before["requirements"].get("allowed_web_search_modes") == allowed
    response = save(catalog, before, web_search="disabled")
    assert response.status_code == 200, response.text
    assert response.json()["write"]["status"] == "applied"
    after = read(catalog)
    assert after["effective"]["web_search"] == "disabled"
    assert after["requirements"].get("allowed_web_search_modes") == allowed
    persisted = json.loads(catalog.user.read_text())
    assert persisted["web_search"] == "disabled"
    assert persisted["llm"]["custom"]["api_key"] == "private-user-key"
    original = catalog.user.read_bytes()
    if allowed is not None:
        for mode in ("cached", "indexed", "live"):
            if mode not in allowed:
                rejected = save(catalog, after, web_search=mode)
                assert rejected.status_code == 409, rejected.text
                assert catalog.user.read_bytes() == original
    assert save(catalog, after, web_search="invalid-mode").status_code == 422
    assert catalog.user.read_bytes() == original
    assert (catalog.requirements.read_bytes() if catalog.requirements.exists() else None) == requirement_bytes


@pytest.mark.asyncio
@pytest.mark.parametrize("allowed", [None, [], ["cached"], ["indexed"], ["live"]])
@pytest.mark.parametrize("operation", ["value", "batch"])
async def test_actual_app_server_config_writes_keep_disabled_and_reject_other_restricted_modes(catalog, allowed, operation):
    from backend.app_server.protocol import JsonRpcError
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository

    if allowed is not None:
        catalog.requirements.write_text(f"allowed_web_search_modes = {json.dumps(allowed)}\n", encoding="utf-8")
    requirement_bytes = catalog.requirements.read_bytes() if catalog.requirements.exists() else None
    catalog.monkeypatch.setattr("backend.hooks.runtime.run_config_change_hook", catalog.hook)
    app_server = AppServerService(repository=ConversationRepository(base_dir=catalog.home / "rpc-repository"),
        default_workspace=catalog.workspace)
    session = SimpleNamespace(notify=AsyncMock())
    before = await app_server.handle_config_read({"includeLayers": True}, session)
    user = next(layer for layer in before["layers"] if layer["name"]["type"] == "user")

    async def write(mode, version):
        edit = {"keyPath": "web_search", "value": mode, "mergeStrategy": "upsert"}
        params = {"filePath": str(catalog.user), "expectedVersion": version, "reloadUserConfig": False}
        if operation == "value":
            return await app_server.handle_config_value_write({**params, **edit}, session)
        return await app_server.handle_config_batch_write({**params, "edits": [edit]}, session)

    saved = await write("disabled", user["version"])
    assert saved["status"] == "ok"
    assert saved["filePath"] == str(catalog.user)
    persisted = json.loads(catalog.user.read_text())
    assert persisted["web_search"] == "disabled"
    assert persisted["llm"]["custom"]["api_key"] == "private-user-key"
    assert (await app_server.handle_config_read({}, session))["config"]["web_search"] == "disabled"
    assert read(catalog)["effective"]["web_search"] == "disabled"
    original = catalog.user.read_bytes()
    with pytest.raises(JsonRpcError, match="version mismatch"):
        await write("disabled", user["version"])
    if allowed is not None:
        for mode in ("cached", "indexed", "live"):
            if mode not in allowed:
                with pytest.raises(JsonRpcError, match="web_search"):
                    await write(mode, saved["version"])
                assert catalog.user.read_bytes() == original
    assert catalog.user.read_bytes() == original
    assert (catalog.requirements.read_bytes() if catalog.requirements.exists() else None) == requirement_bytes


def test_atomic_write_failure_is_an_error_and_keeps_the_original_user_file(catalog):
    before = read(catalog)
    original = catalog.user.read_bytes()
    def denied(*_args, **_kwargs):
        raise OSError("fixture disk write rejected")
    catalog.monkeypatch.setattr(config_helpers, "atomic_write_text", denied)
    response = save(catalog, before, model_verbosity="high")
    assert response.status_code == 500
    assert response.json() == {"detail": "fixture disk write rejected"}
    assert catalog.user.read_bytes() == original


def test_merged_managed_sources_have_real_values_but_no_fake_single_open_path(catalog):
    (catalog.managed / "managed-settings.json").write_text('{"model_verbosity":"medium"}', encoding="utf-8")
    dropins = catalog.managed / "managed-settings.d"
    dropins.mkdir()
    (dropins / "10-sandbox.json").write_text('{"sandbox_mode":"read-only"}', encoding="utf-8")
    admin = read(catalog)["scopes"][1]
    assert admin["values"] == {"model_verbosity": "medium", "sandbox_mode": "read-only"}
    assert admin["path"] is None
    response = catalog.client.get("/api/settings/open-target", params={"kind": "config", "scope_id": "managed"})
    assert response.status_code == 404
    assert "no individual file" in response.json()["detail"]


def test_new_profile_write_creates_only_that_registered_user_file(catalog):
    catalog.monkeypatch.setenv("MINICODE_PROFILE", "new-profile")
    before = read(catalog)
    original = catalog.user.read_bytes()
    response = save(catalog, before, network_access=True)
    assert response.status_code == 200, response.text
    profile = catalog.home / "new-profile.config.toml"
    assert response.json()["write"]["path"] == str(profile)
    assert tomllib.loads(profile.read_text())["sandbox_workspace_write"]["network_access"] is True
    assert catalog.user.read_bytes() == original


def project_file(workspace, text=""):
    path = workspace / ".minicode" / "config.toml"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def save_project(catalog, payload, workspace, owner, **patch):
    scope = next(scope for scope in payload["scopes"] if scope["workspace_root"] == str(owner))
    return catalog.client.put("/api/settings/agent-config", json={"workspace_root": str(workspace),
        "scope_id": scope["id"], "expected_version": scope["version"], **patch})


def test_project_catalog_preserves_actual_layer_order_owners_raw_fields_and_disabled_reason(catalog):
    root_file = project_file(catalog.workspace, 'web_search = "live"\n[llm.custom]\napi_key = "ignored-project-secret"\n')
    child = catalog.workspace / "app"
    child_file = project_file(child, 'model_verbosity = "high"\n')
    catalog.monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda root: root != catalog.workspace)
    payload = read(catalog, child)
    scopes = payload["scopes"]
    assert [scope["kind"] for scope in scopes] == ["project", "project", "user"]
    assert [scope["workspace_root"] for scope in scopes] == [str(catalog.workspace), str(child), None]
    assert [scope["path"] for scope in scopes] == [str(root_file), str(child_file), str(catalog.user)]
    assert payload["default_scope_id"] == scopes[1]["id"] == f"project:{child}"
    assert scopes[0]["disabled_reason"] and "not trusted" in scopes[0]["disabled_reason"]
    assert scopes[0]["values"] == {"web_search": "live"}
    assert scopes[0]["readonly"] is False
    assert scopes[1]["disabled_reason"] is None
    assert scopes[1]["values"] == {"model_verbosity": "high"}
    assert payload["effective"]["web_search"] == "cached"
    assert payload["effective"]["model_verbosity"] == "high"
    assert scopes[2]["disabled_reason"] is None
    assert "ignored-project-secret" not in json.dumps(payload)
    assert "private-user-key" not in json.dumps(payload)


def test_scope_default_uses_only_discovered_projects_and_keeps_projectless_user(catalog):
    assert read(catalog)["default_scope_id"] == "user"
    project_file(catalog.workspace)
    child = catalog.workspace / "app"
    child.mkdir()
    payload = read(catalog, child)
    assert payload["default_scope_id"] == f"project:{catalog.workspace}"
    assert [scope["kind"] for scope in payload["scopes"]] == ["project", "user"]
    response = catalog.client.get("/api/settings/agent-config")
    assert response.status_code == 200, response.text
    assert [scope["id"] for scope in response.json()["scopes"]] == ["user"]


@pytest.mark.parametrize("sandbox_table", [
    '[sandbox_workspace_write]\nnetwork_access = false # keep network\nexclude_tmpdir_env_var = true\n\n',
    'sandbox_workspace_write = { network_access = false, exclude_tmpdir_env_var = true } # keep network\n\n',
])
def test_project_toml_write_preserves_comments_unrelated_and_ignored_values_and_unsets_only_selected_fields(catalog, sandbox_table):
    path = project_file(catalog.workspace, '# authored project\nweb_search = "cached" # keep search\nmodel_verbosity = "high"\n\n'
        + sandbox_table +
        '[notes]\nmessage = "preserve me"\n\n[llm.custom]\napi_key = "ignored-project-secret"\n')
    original_user = catalog.user.read_bytes()
    response = save_project(catalog, read(catalog), catalog.workspace, catalog.workspace,
                            web_search="live", model_verbosity=None, network_access=True)
    assert response.status_code == 200, response.text
    written = path.read_text(encoding="utf-8")
    document = tomllib.loads(written)
    assert document["web_search"] == "live"
    assert "model_verbosity" not in document
    assert document["sandbox_workspace_write"] == {"network_access": True, "exclude_tmpdir_env_var": True}
    assert document["notes"] == {"message": "preserve me"}
    assert document["llm"]["custom"]["api_key"] == "ignored-project-secret"
    assert all(comment in written for comment in ("# authored project", "# keep search", "# keep network"))
    after = response.json()
    selected = next(scope for scope in after["scopes"] if scope["kind"] == "project")
    assert selected["version"] == after["write"]["version"]
    assert selected["values"] == {"web_search": "live", "network_access": True}
    assert after["effective"]["model_verbosity"] == "low"
    assert after["write"]["status"] == "applied"
    assert after["write"]["path"] == str(path)
    assert catalog.user.read_bytes() == original_user
    catalog.hook.assert_awaited_once_with(source="project_settings", file_path=str(path))


def test_project_version_is_checked_inside_the_file_transaction_after_hooks(catalog):
    path = project_file(catalog.workspace, 'web_search = "cached"\n')
    before = read(catalog)
    external = 'web_search = "cached"\nmodel_reasoning_summary = "detailed" # external edit\n'

    async def change_during_hook(**_kwargs):
        path.write_text(external, encoding="utf-8")

    catalog.monkeypatch.setattr(service, "run_config_change_hook", change_during_hook)
    response = save_project(catalog, before, catalog.workspace, catalog.workspace, web_search="live")
    assert response.status_code == 409, response.text
    assert "changed since it was read" in response.json()["detail"]
    assert path.read_text(encoding="utf-8") == external


def test_discovered_project_folder_can_create_its_missing_config_without_touching_user_settings(catalog):
    (catalog.workspace / ".minicode").mkdir()
    path = catalog.workspace / ".minicode" / "config.toml"
    original_user = catalog.user.read_bytes()
    response = save_project(catalog, read(catalog), catalog.workspace, catalog.workspace, model_verbosity="high")
    assert response.status_code == 200, response.text
    assert tomllib.loads(path.read_text())["model_verbosity"] == "high"
    assert catalog.user.read_bytes() == original_user


def test_disabled_project_retains_raw_diagnostics_but_cannot_write_or_run_change_hooks(catalog):
    path = project_file(catalog.workspace, 'web_search = "live"\n')
    original = path.read_bytes()
    catalog.monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _root: False)
    payload = read(catalog)
    scope = payload["scopes"][0]
    response = save_project(catalog, payload, catalog.workspace, catalog.workspace, web_search="disabled")
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == scope["disabled_reason"]
    assert path.read_bytes() == original
    catalog.hook.assert_not_awaited()


def test_parent_and_child_project_overrides_use_actual_layer_order_and_child_unset_inherits_parent(catalog):
    parent_file = project_file(catalog.workspace, 'model_verbosity = "low"\n')
    child = catalog.workspace / "app"
    child_file = project_file(child, 'model_verbosity = "high" # child\n')
    original_child = child_file.read_bytes()
    response = save_project(catalog, read(catalog, child), child, catalog.workspace, model_verbosity="medium")
    assert response.status_code == 200, response.text
    after = response.json()
    assert after["write"]["status"] == "overridden"
    assert after["write"]["fields"]["model_verbosity"]["overriding_source"]["source"]["project_config_folder"] == str(child_file.parent)
    assert after["effective"]["model_verbosity"] == "high"
    assert tomllib.loads(parent_file.read_text())["model_verbosity"] == "medium"
    assert child_file.read_bytes() == original_child
    response = save_project(catalog, after, child, child, model_verbosity=None)
    assert response.status_code == 200, response.text
    assert response.json()["write"]["status"] == "applied"
    assert response.json()["effective"]["model_verbosity"] == "medium"
    assert "model_verbosity" not in tomllib.loads(child_file.read_text())


def test_project_cannot_bypass_managed_origins_or_requirements_with_null(catalog):
    path = project_file(catalog.workspace, 'sandbox_mode = "read-only"\nweb_search = "live"\n')
    (catalog.managed / "managed-settings.json").write_text('{"web_search":"cached"}', encoding="utf-8")
    catalog.requirements.write_text('allowed_sandbox_modes = ["read-only"]\n', encoding="utf-8")
    original = path.read_bytes()
    payload = read(catalog)
    for patch in ({"web_search": "disabled"}, {"sandbox_mode": None}, {"sandbox_mode": "danger-full-access"}):
        response = save_project(catalog, payload, catalog.workspace, catalog.workspace, **patch)
        assert response.status_code == 409, response.text
        assert path.read_bytes() == original
    assert catalog.hook.await_count == 1  # Only unset reaches the transaction to check the inherited effective value.


def test_unregistered_project_scope_does_not_write_an_arbitrary_file(catalog):
    path = project_file(catalog.workspace, 'web_search = "cached"\n')
    original = path.read_bytes()
    response = catalog.client.put("/api/settings/agent-config", json={"workspace_root": str(catalog.workspace),
        "scope_id": f"project:{catalog.home}", "web_search": "live", "path": str(catalog.user)})
    assert response.status_code == 409, response.text
    assert "scope is no longer available" in response.json()["detail"]
    assert path.read_bytes() == original
    catalog.hook.assert_not_awaited()


def test_project_hook_refusal_and_filesystem_failure_preserve_the_actual_file(catalog):
    from backend.hooks.manager import HookResult
    path = project_file(catalog.workspace, 'web_search = "cached" # authored\n')
    original = path.read_bytes()
    before = read(catalog)
    catalog.hook.return_value = HookResult(blocked=True, message="Project change blocked by fixture hook")
    response = save_project(catalog, before, catalog.workspace, catalog.workspace, web_search="live")
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == "Project change blocked by fixture hook"
    assert path.read_bytes() == original
    catalog.hook.return_value = None

    def denied(*_args, **_kwargs):
        raise OSError("fixture project disk write rejected")

    catalog.monkeypatch.setattr(service, "atomic_write_text", denied)
    response = save_project(catalog, before, catalog.workspace, catalog.workspace, web_search="live")
    assert response.status_code == 500, response.text
    assert response.json()["detail"] == "fixture project disk write rejected"
    assert path.read_bytes() == original


def test_actual_project_layer_warning_reaches_agent_config_read_and_write_without_values(catalog):
    path = project_file(catalog.workspace, 'web_search = "cached"\n\n[llm.custom]\napi_key = "project-private-fixture"\n')
    before = read(catalog)
    assert len(before["warnings"]) == 1
    warning = before["warnings"][0]
    assert "Ignored unsupported project-local config keys" in warning
    assert str(path) in warning and "llm" in warning
    assert "project-private-fixture" not in json.dumps(before)
    response = save_project(catalog, before, catalog.workspace, catalog.workspace, web_search="indexed")
    assert response.status_code == 200, response.text
    after = response.json()
    assert after["warnings"] == before["warnings"]
    assert after["effective"]["web_search"] == "indexed"
    assert tomllib.loads(path.read_text())["llm"]["custom"]["api_key"] == "project-private-fixture"


def test_agent_config_does_not_fabricate_source_schema_warnings_for_a_clean_minicode_stack(catalog):
    payload = read(catalog)
    assert payload["warnings"] == []
    assert "private-user-key" not in json.dumps(payload)
    catalog.hook.assert_not_awaited()


def test_null_config_cwd_reads_and_writes_only_global_settings_even_when_process_cwd_is_in_a_project(catalog):
    project = project_file(catalog.workspace, 'web_search = "live" # project retained\n')
    catalog.monkeypatch.chdir(catalog.workspace)
    contextual = read(catalog)
    assert contextual["default_scope_id"] == f"project:{catalog.workspace}"
    before = project.read_bytes()
    response = catalog.client.get("/api/settings/agent-config")
    assert response.status_code == 200, response.text
    global_config = response.json()
    assert [scope["id"] for scope in global_config["scopes"]] == ["user"]
    assert global_config["effective"]["web_search"] == "cached"
    written = catalog.client.put("/api/settings/agent-config", json={"workspace_root": None, "scope_id": "user",
        "expected_version": global_config["scopes"][0]["version"], "web_search": "disabled"})
    assert written.status_code == 200, written.text
    assert [scope["id"] for scope in written.json()["scopes"]] == ["user"]
    assert written.json()["write"]["status"] == "applied"
    assert written.json()["effective"]["web_search"] == "disabled"
    assert json.loads(catalog.user.read_text())["web_search"] == "disabled"
    assert project.read_bytes() == before
    assert read(catalog)["effective"]["web_search"] == "live"
    catalog.hook.assert_awaited_once_with(source="user_settings", file_path=str(catalog.user))


def test_preserves_extended_codex_keys_granular_approval_and_rejects_invalid_updates(catalog):
    import asyncio

    catalog.user.write_text(
        json.dumps(
            {
                "model_verbosity": "low",
                "service_tier": "flex",
                "model_reasoning_effort": "medium",
                "personality": "friendly",
                "llm": {"custom": {"api_key": "private-user-key"}},
            }
        ),
        encoding="utf-8",
    )
    project = project_file(
        catalog.workspace,
        (
            "# keep header comment\n"
            'service_tier = "fast"\n'
            'model_reasoning_effort = "high"\n'
            'personality = "pragmatic"\n'
            "approval_policy = { granular = { sandbox_approval = true, rules = false, mcp_elicitations = false, request_permissions = false } }\n"
            "sandbox_workspace_write = { network_access = false }\n"
        ),
    )

    before = read(catalog)
    assert before["effective"]["network_access"] is False
    assert before["effective"]["approval_policy"] == {
        "granular": {
            "sandbox_approval": True,
            "rules": False,
            "skill_approval": False,
            "mcp_elicitations": False,
            "request_permissions": False,
        }
    }

    updated_project = save_project(catalog, before, catalog.workspace, catalog.workspace, network_access=True, web_search="cached")
    assert updated_project.status_code == 200, updated_project.text
    project_text = project.read_text(encoding="utf-8")
    assert "# keep header comment" in project_text
    parsed_project = tomllib.loads(project_text)
    assert parsed_project["service_tier"] == "fast"
    assert parsed_project["model_reasoning_effort"] == "high"
    assert parsed_project["personality"] == "pragmatic"
    assert parsed_project["approval_policy"]["granular"]["sandbox_approval"] is True
    assert parsed_project["sandbox_workspace_write"] == {"network_access": True}
    assert parsed_project["web_search"] == "cached"

    updated_user = save(catalog, updated_project.json(), model_verbosity="high")
    assert updated_user.status_code == 200, updated_user.text
    saved_user = json.loads(catalog.user.read_text(encoding="utf-8"))
    assert saved_user["service_tier"] == "flex"
    assert saved_user["model_reasoning_effort"] == "medium"
    assert saved_user["personality"] == "friendly"
    assert saved_user["model_verbosity"] == "high"

    catalog.requirements.write_text('allowed_approval_policies = ["on-request"]\n', encoding="utf-8")
    denied_policy = save_project(catalog, updated_user.json(), catalog.workspace, catalog.workspace, approval_policy="never")
    assert denied_policy.status_code == 409

    allowed_policy = save_project(catalog, updated_user.json(), catalog.workspace, catalog.workspace, approval_policy="on-request")
    assert allowed_policy.status_code == 200, allowed_policy.text
    assert allowed_policy.json()["effective"]["approval_policy"] == "on-request"

    user_scope = next(scope for scope in allowed_policy.json()["scopes"] if scope["id"] == "user")
    for bad_updates in (
        {"unknown_field": "x"},
        {"network_access": "true"},
        {"sandbox_mode": "invalid-mode"},
        {"web_search": "bogus"},
        {"model_verbosity": "ultra"},
        {"model_reasoning_summary": "verbose"},
    ):
        with pytest.raises(ValueError):
            asyncio.run(
                service.update_agent_config_settings(
                    bad_updates,
                    str(catalog.workspace),
                    scope_id="user",
                    expected_version=user_scope["version"],
                )
            )

    corrupted = project_file(catalog.workspace, 'sandbox_workspace_write = "not-a-table"\n')
    before_corrupted = corrupted.read_bytes()
    assert service._values({"sandbox_workspace_write": "network_access"}) == {}
    assert service._values({"sandbox_workspace_write": None}) == {}
    with pytest.raises(ValueError, match="sandbox_workspace_write must be a table/object"):
        asyncio.run(
            service.update_agent_config_settings(
                {"network_access": True},
                str(catalog.workspace),
                scope_id=f"project:{catalog.workspace}",
            )
        )
    assert corrupted.read_bytes() == before_corrupted



def test_user_config_write_uses_the_same_merged_document_as_its_read_version(catalog):
    codex = catalog.home.parent / "codex"
    codex.mkdir()
    native = codex / "config.toml"
    native.write_text('web_search = "cached"\nmodel_reasoning_summary = "detailed"\n', encoding="utf-8")
    local = catalog.home / "config.toml"
    local.write_text('model_reasoning_summary = "concise"\n', encoding="utf-8")
    before = read(catalog)
    assert before["effective"]["web_search"] == "cached"
    assert before["effective"]["model_reasoning_summary"] == "concise"
    response = save(catalog, before, model_verbosity="high")
    assert response.status_code == 200, response.text
    written = response.json()
    assert written["effective"]["model_verbosity"] == "high"
    assert written["write"]["version"] == next(scope["version"] for scope in written["scopes"] if scope["id"] == "user")
    authored = json.loads(catalog.user.read_text())
    assert "web_search" not in authored and "model_reasoning_summary" not in authored
    assert authored["llm"]["custom"]["api_key"] == "private-user-key"
    response = save(catalog, written, model_reasoning_summary="auto")
    assert response.status_code == 200, response.text
    response = save(catalog, response.json(), model_reasoning_summary=None)
    assert response.status_code == 200, response.text
    assert response.json()["effective"]["model_reasoning_summary"] == "concise"
    assert local.read_text() == 'model_reasoning_summary = "concise"\n'
    assert native.read_text() == 'web_search = "cached"\nmodel_reasoning_summary = "detailed"\n'


def test_user_config_write_rejects_a_changed_inherited_toml_version(catalog):
    local = catalog.home / "config.toml"
    local.write_text('web_search = "cached"\n', encoding="utf-8")
    before = read(catalog)
    local.write_text('web_search = "live"\n', encoding="utf-8")
    unchanged = catalog.user.read_bytes()
    response = save(catalog, before, model_verbosity="high")
    assert response.status_code == 409, response.text
    assert catalog.user.read_bytes() == unchanged
    response = save(catalog, read(catalog), model_verbosity="high")
    assert response.status_code == 200, response.text
    assert response.json()["effective"]["web_search"] == "live"


def test_default_speed_writes_the_active_profile_and_checks_its_version(catalog):
    profile = catalog.home / "speed.config.toml"
    profile.write_text('# keep this comment\nmodel_verbosity = "high"\n', encoding="utf-8")
    catalog.monkeypatch.setenv("MINICODE_PROFILE", "speed")
    original = catalog.user.read_bytes()
    before = read(catalog)
    selected = save(catalog, before, service_tier="EnterpriseCapacity", workspace_root=None)
    assert selected.status_code == 200, selected.text
    assert selected.json()["effective"]["service_tier"] == "EnterpriseCapacity"
    assert read(catalog)["origins"]["service_tier"]["source"]["profile"] == "speed"
    assert save(catalog, before, service_tier="priority", workspace_root=None).status_code == 409
    assert tomllib.loads(profile.read_text())["service_tier"] == "EnterpriseCapacity"
    # The desktop's explicit Standard choice is an upsert, distinct from
    # removing a layer override and inheriting a lower layer's tier.
    standard = save(catalog, selected.json(), service_tier="default", workspace_root=None)
    assert standard.status_code == 200, standard.text
    assert read(catalog)["effective"]["service_tier"] == "default"
    assert tomllib.loads(profile.read_text())["service_tier"] == "default"
    reset = save(catalog, standard.json(), service_tier=None, workspace_root=None)
    assert reset.status_code == 200, reset.text
    assert reset.json()["effective"]["service_tier"] is None
    assert tomllib.loads(profile.read_text()) == {"model_verbosity": "high"}
    assert "# keep this comment" in profile.read_text() and catalog.user.read_bytes() == original


def test_default_speed_checks_managed_policy_and_invalid_identifiers(catalog):
    original = catalog.user.read_bytes()
    for bad in ["", " priority", "a\nb", 7]:
        assert save(catalog, read(catalog), service_tier=bad).status_code in {409, 422}
    (catalog.managed / "managed-settings.json").write_text('{"service_tier":"priority"}', encoding="utf-8")
    managed = read(catalog)
    assert managed["effective"]["service_tier"] == "priority"
    assert save(catalog, managed, service_tier=None).status_code == 409
    assert save(catalog, managed, service_tier="ultrafast").status_code == 409
    assert catalog.user.read_bytes() == original
    catalog.hook.assert_not_awaited()
