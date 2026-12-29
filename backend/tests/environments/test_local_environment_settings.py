from __future__ import annotations

import subprocess
import tomllib
from pathlib import Path

import pytest
from fastapi import Response

from backend.services import local_environment_settings as settings
from backend.tests.support.local_environment import captured_runner, configure, repository
from backend.tests.support.local_environment import isolated_local_environments  # noqa: F401
from backend.workspace.worktree import WorktreeManager


def test_source_toml_round_trip_and_conflict_keep_the_original_document(tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    saved = configure(root)
    parsed = tomllib.loads(Path(saved["config_path"]).read_text(encoding="utf-8"))
    assert parsed["version"] == 2 and parsed["name"] == "Build"
    assert parsed["setup"]["win32"]["script"] == "setup-windows"
    assert parsed["custom"] == {"keep": True}
    script = settings.LifecycleScript.model_validate(parsed["setup"])
    assert script.for_platform("win32") == "setup-windows"
    assert script.for_platform("darwin") == "setup-default"
    path = Path(saved["config_path"])
    original = path.read_text(encoding="utf-8") + "\n# User edited after opening the form\n"
    path.write_text(original, encoding="utf-8")
    with pytest.raises(settings.EnvironmentConflict, match="draft has been kept"):
        settings.save_environment(root, str(path), saved["revision"], settings.LocalEnvironment.model_validate(saved["environment"]))
    assert path.read_text(encoding="utf-8") == original
    path.write_text("", encoding="utf-8")
    with pytest.raises(ValueError): settings.read_environment(root, str(path))


def test_settings_can_select_and_edit_the_worktree_copy_without_changing_the_source(tmp_path):
    from backend.api.routes_local_environments import EnvironmentSave, EnvironmentSelection, get_environments, put_environment, put_selection
    root = repository(tmp_path / "repo")
    saved = configure(root)
    target = root / ".minicode" / "worktrees" / "editable-environment"
    manager = WorktreeManager(root, environment_runner=captured_runner([]))
    assert manager.create_worktree(target, branch="env-edit", new_branch=True)
    payload = get_environments(Response(), workspace_root=str(root), execution_root=str(target))
    copy_path = payload["selected_config_path"]
    assert copy_path.startswith(str(target))
    document = get_environments(Response(), workspace_root=str(root), config_path=copy_path, execution_root=str(target))
    changed = settings.LocalEnvironment.model_validate({**document["environment"], "name": "Worktree only"})
    updated = put_environment(EnvironmentSave(workspace_root=str(root), config_path=copy_path, expected_revision=document["revision"], environment=changed, worktree_path=str(target)))
    put_selection(EnvironmentSelection(workspace_root=str(root), config_path=copy_path, worktree_path=str(target)))
    assert updated["environment"]["name"] == "Worktree only"
    assert settings.read_environment(root, saved["config_path"])["environment"]["name"] == "Build"
    request = settings.LocalEnvironmentActionRequest(config_path=copy_path, revision=updated["revision"], index=0)
    assert settings.environment_action(target, request) == "echo actual action"
    request.revision = "stale"
    with pytest.raises(settings.EnvironmentConflict): settings.environment_action(target, request)


def test_codex_directory_inheritance_per_file_error_and_git_owner_contract(tmp_path) -> None:
    from backend.api.routes_local_environments import EnvironmentSave, EnvironmentSelection, get_environments, put_environment, put_selection
    from backend.workspace.recent_projects import RecentProjectStore
    from backend.workspace.trust import trust_created_task_directory

    # An outer directory OUTSIDE the Git repo must NOT leak into git-repo discovery.
    outer_env = tmp_path / ".codex" / "environments" / "environment.toml"
    outer_env.parent.mkdir(parents=True)
    outer_env.write_text('version = 1\nname = "Outer Host"\n[setup]\nscript = "echo outer"\n', encoding="utf-8")

    root = repository(tmp_path / "repo")
    subprocess.run(
        ["git", "remote", "add", "origin", "git@github.example.com:khalil-wu/minicode-demo.git"],
        cwd=root,
        check=True,
        capture_output=True,
    )
    codex_root_env = root / ".codex" / "environments" / "environment.toml"
    codex_root_env.parent.mkdir(parents=True)
    codex_root_env.write_text('version = 2\nname = "Repo Codex Env"\n[setup]\nscript = "echo repo"\n', encoding="utf-8")

    web = root / "packages" / "web"
    (web / ".minicode" / "environments").mkdir(parents=True)
    (web / ".codex" / "environments").mkdir(parents=True)
    trust_created_task_directory(web)
    local_minicode = web / ".minicode" / "environments" / "environment.toml"
    local_minicode.write_text('version = 2\nname = "Web Local"\n[setup]\nscript = "echo web"\n', encoding="utf-8")
    local_codex = web / ".codex" / "environments" / "staging.toml"
    local_codex.write_text('version = 2\nname = "Web Staging"\n[setup]\nscript = "echo stage"\n', encoding="utf-8")
    broken_toml = web / ".minicode" / "environments" / "broken.toml"
    broken_toml.write_text("invalid = [unclosed", encoding="utf-8")

    # Broken TOML produces a per-file error entry without failing the project query.
    info = settings.project_environments(web)
    assert info["selected_config_path"] == str(local_minicode.resolve())
    assert len(info["configs"]) == 2
    error_entries = [item for item in info["project_environments"] if item["type"] == "error"]
    assert len(error_entries) == 1
    assert error_entries[0]["file_name"] == "broken.toml"
    assert error_entries[0]["error"]["code"] == "invalid_environment_toml"
    assert len(info["inherited_environments"]) == 1
    assert info["inherited_environments"][0]["config_path"] == str(codex_root_env.resolve())
    assert info["inherited_environments"][0]["distance"] == 2
    assert info["inherited_environments"][0]["config_dir_kind"] == "codex"
    assert [item["file_name"] for item in info["all_configs"]] == [
        "environment.toml",
        "environment.toml",
        "broken.toml",
        "staging.toml",
    ]

    # Sibling package with no local environment inherits .codex/environments/environment.toml from repo root.
    api = root / "packages" / "api"
    api.mkdir()
    trust_created_task_directory(api)
    assert settings.selected_config(api) == codex_root_env.resolve()
    api_http = get_environments(Response(), workspace_root=str(api))
    assert api_http["selected_config_path"] == str(codex_root_env.resolve())
    assert any(item["config_path"] == str(codex_root_env.resolve()) for item in api_http["configs"])

    # Inherited environment document can be read, edited, and explicitly selected through HTTP routes.
    doc = get_environments(Response(), workspace_root=str(api), config_path=str(codex_root_env))
    edited = settings.LocalEnvironment.model_validate({**doc["environment"], "name": "Repo Codex Updated"})
    saved = put_environment(
        EnvironmentSave(
            workspace_root=str(api),
            config_path=str(codex_root_env),
            expected_revision=doc["revision"],
            environment=edited,
        )
    )
    assert saved["environment"]["name"] == "Repo Codex Updated"
    put_selection(EnvironmentSelection(workspace_root=str(api), config_path=str(codex_root_env)))
    assert settings.selected_config(api) == codex_root_env.resolve()

    # Non-git ancestor inheritance -> bind_worktree_environment copies safely outside checkout without crashing.
    container = tmp_path / "shared-container"
    shared_env = container / ".codex" / "environments" / "environment.toml"
    shared_env.parent.mkdir(parents=True)
    shared_env.write_text('version = 2\nname = "Shared Container"\n[setup]\nscript = "echo shared"\n', encoding="utf-8")
    nested_dir = container / "child-dir"
    nested_dir.mkdir()
    assert settings.selected_config(nested_dir) == shared_env.resolve()
    worktree_dir = container / "child-worktree"
    worktree_dir.mkdir()
    settings.bind_worktree_environment(nested_dir, worktree_dir)
    assert settings.selected_config(nested_dir, worktree_dir) == (worktree_dir / ".minicode" / "environments" / "environment.toml").resolve()

    # Git owner parsing across URL shapes + GET /api/settings/local-environments projects[].owner & git_repos.
    assert settings.parse_git_owner_repo("git@github.com:khalil-wu/minicode.git") == {"owner": "khalil-wu", "repo_name": "minicode"}
    assert settings.parse_git_owner_repo("https://github.com/openai/codex.git?ref=main#top") == {"owner": "openai", "repo_name": "codex"}
    assert settings.parse_git_owner_repo("ssh://git@gitlab.internal:2222/team/sub/project.git") == {"owner": "sub", "repo_name": "project"}

    store = RecentProjectStore(tmp_path / "recent_projects.json")
    store.create("Web", [str(web)])
    from backend.api import routes_local_environments
    orig_store_cls = routes_local_environments.RecentProjectStore
    try:
        routes_local_environments.RecentProjectStore = lambda: RecentProjectStore(tmp_path / "recent_projects.json")
        listing = get_environments(Response())
    finally:
        routes_local_environments.RecentProjectStore = orig_store_cls
    assert listing["projects"][0]["owner"] == "khalil-wu"
    assert listing["projects"][0]["git_repos"][0]["owner_repo"] == {"owner": "khalil-wu", "repo_name": "minicode-demo"}


def test_put_selection_invalid_paths_return_422_without_mutating_selection(tmp_path, monkeypatch) -> None:
    from fastapi import FastAPI, HTTPException
    from fastapi.testclient import TestClient
    from backend.api import routes_local_environments
    from backend.api.routes_local_environments import EnvironmentSelection, put_selection
    from backend.workspace.trust import trust_created_task_directory

    root = repository(tmp_path / "repo")
    saved = configure(root)
    config_path = saved["config_path"]

    # Seed an initial selection and capture exact file bytes before invalid requests.
    res_ok = put_selection(EnvironmentSelection(workspace_root=str(root), config_path=config_path))
    assert res_ok == {"selected_config_path": config_path}
    selections_before = settings.SELECTIONS_FILE.read_bytes()

    select_calls = 0
    real_select = routes_local_environments.select_environment

    def spy_select(*args, **kwargs):
        nonlocal select_calls
        select_calls += 1
        return real_select(*args, **kwargs)

    monkeypatch.setattr(routes_local_environments, "select_environment", spy_select)

    app = FastAPI()
    app.include_router(routes_local_environments.router)

    with TestClient(app, raise_server_exceptions=False) as client:
        # 1. Embedded NUL in workspace_root -> HTTP 422, select_environment never called, file untouched.
        bad_root = f"{root}\x00bad"
        resp_root = client.put(
            "/api/settings/local-environments/selection",
            json={"workspace_root": bad_root, "config_path": config_path},
        )
        assert resp_root.status_code == 422
        assert select_calls == 0
        assert settings.SELECTIONS_FILE.read_bytes() == selections_before

        with pytest.raises(HTTPException) as exc_root:
            put_selection(EnvironmentSelection(workspace_root=bad_root, config_path=config_path))
        assert exc_root.value.status_code == 422

        # 2. Valid trusted workspace_root + embedded NUL in worktree_path -> HTTP 422, file untouched.
        bad_worktree = f"{root / '.minicode' / 'worktrees'}\x00bad"
        resp_wt = client.put(
            "/api/settings/local-environments/selection",
            json={"workspace_root": str(root), "config_path": config_path, "worktree_path": bad_worktree},
        )
        assert resp_wt.status_code == 422
        assert select_calls == 0
        assert settings.SELECTIONS_FILE.read_bytes() == selections_before

        with pytest.raises(HTTPException) as exc_wt:
            put_selection(EnvironmentSelection(workspace_root=str(root), config_path=config_path, worktree_path=bad_worktree))
        assert exc_wt.value.status_code == 422

        # 3. Preserve existing 409 missing dir, 403 untrusted dir, and 403 non-owned worktree errors.
        resp_missing = client.put(
            "/api/settings/local-environments/selection",
            json={"workspace_root": str(tmp_path / "missing-dir"), "config_path": ""},
        )
        assert resp_missing.status_code == 409

        untrusted = tmp_path / "untrusted"
        untrusted.mkdir()
        resp_untrusted = client.put(
            "/api/settings/local-environments/selection",
            json={"workspace_root": str(untrusted), "config_path": ""},
        )
        assert resp_untrusted.status_code == 403

        foreign_wt = tmp_path / "foreign-worktree"
        foreign_wt.mkdir()
        trust_created_task_directory(foreign_wt)
        resp_foreign_wt = client.put(
            "/api/settings/local-environments/selection",
            json={"workspace_root": str(root), "config_path": "", "worktree_path": str(foreign_wt)},
        )
        assert resp_foreign_wt.status_code == 403
        assert select_calls == 0
        assert settings.SELECTIONS_FILE.read_bytes() == selections_before

        # 4. Normal selection for project & managed worktree still succeeds.
        resp_good = client.put(
            "/api/settings/local-environments/selection",
            json={"workspace_root": str(root), "config_path": config_path},
        )
        assert resp_good.status_code == 200
        assert resp_good.json() == {"selected_config_path": config_path}
        assert select_calls == 1

        target = root / ".minicode" / "worktrees" / "valid-selection"
        manager = WorktreeManager(root, environment_runner=captured_runner([]))
        assert manager.create_worktree(target, branch="env-select-valid", new_branch=True)
        wt_copy = str((target / ".minicode" / "environments" / "environment.toml").resolve())
        resp_good_wt = client.put(
            "/api/settings/local-environments/selection",
            json={"workspace_root": str(root), "config_path": wt_copy, "worktree_path": str(target)},
        )
        assert resp_good_wt.status_code == 200
        assert resp_good_wt.json() == {"selected_config_path": wt_copy}
        assert settings.selected_config(root, target) == Path(wt_copy)
