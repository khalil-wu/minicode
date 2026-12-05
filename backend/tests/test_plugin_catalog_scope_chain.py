from __future__ import annotations

import json
import subprocess
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend import config, config_helpers, config_layers
from backend.api import _state, routes_skills
from backend.commands import plugins as commands
from backend.mcp.manager import MCPServerManager
from backend.plugins import package
from backend.plugins.manager import MarketplaceRegistry
from backend.plugins.store import PluginStore
from backend.services import plugin_settings_service as plugins
from backend.services.computer_use_controls import computer_use_plugin_controls


@pytest.fixture
def catalog_home(tmp_path, monkeypatch):
    state = tmp_path / "state"
    state.mkdir()
    settings = state / "settings.json"
    settings.write_text(json.dumps({"feature_flags": {"plugins": True}, "unrelated": "keep"}), encoding="utf8")
    monkeypatch.setattr(config, "STATE_ROOT", state)
    monkeypatch.setattr(config_helpers, "STATE_ROOT", state)
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", settings)
    monkeypatch.setattr(commands, "STATE_ROOT", state)
    monkeypatch.setattr(plugins, "SETTINGS_FILE", settings)
    monkeypatch.setattr(routes_skills, "SETTINGS_FILE", settings)
    monkeypatch.setenv("MINICODE_PLUGIN_REGISTRY", str(state / "extensions/plugins/marketplaces.json"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "missing-requirements.toml"))
    monkeypatch.delenv("MINICODE_PROFILE", raising=False)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path / "home"))
    monkeypatch.setattr(config_layers, "default_system_config_path", lambda: tmp_path / "missing-system.toml")
    monkeypatch.setattr("backend.managed_settings.load_minicode_managed_settings", lambda *args, **kwargs: SimpleNamespace(configured=False, validation_errors=()))
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda root: True)
    monkeypatch.setattr("backend.workspace.state.get_explicit_active_workspace_root", lambda: None)
    monkeypatch.setattr(plugins, "feature_enabled", lambda *_: True)
    monkeypatch.setattr(package, "feature_enabled", lambda *_: True)
    monkeypatch.setattr(_state, "bootstrap", None)
    monkeypatch.setattr(_state, "invalidate_status_cache", lambda: None)

    async def allowed(**_kwargs):
        return None

    monkeypatch.setattr(routes_skills, "run_config_change_hook", allowed)
    app = FastAPI()
    app.include_router(routes_skills.router)
    with TestClient(app) as client:
        yield SimpleNamespace(client=client, state=state, settings=settings, root=tmp_path)


def write_marketplace(root: Path, name: str = "project-market") -> Path:
    catalog = root / ".agents/plugins/marketplace.json"
    catalog.parent.mkdir(parents=True)
    catalog.write_text(json.dumps({"name": name, "plugins": [{"name": "review", "category": "Developer Tools",
        "source": {"source": "local", "path": "./plugins/review"}}]}), encoding="utf8")
    plugin = root / "plugins/review"
    manifest = plugin / ".codex-plugin/plugin.json"
    manifest.parent.mkdir(parents=True)
    manifest.write_text(json.dumps({"name": "review", "version": "1.0.0", "description": "Actual review package",
        "skills": "./skills", "mcpServers": "./.mcp.json", "interface": {"displayName": "Real Review",
        "shortDescription": "Review the project", "logo": "./logo.svg"}}), encoding="utf8")
    (plugin / ".mcp.json").write_text(json.dumps({"mcpServers": {"reviewer": {"command": "review-server",
        "title": "Review", "description": "Local review", "icons": [], "note": "Display metadata"}}}), encoding="utf8")
    (plugin / "logo.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"/>', encoding="utf8")
    skill = plugin / "skills/review/SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("---\nname: review\ndescription: Review real changes\n---\nInspect changes.\n", encoding="utf8")
    return plugin


@pytest.mark.parametrize("folder", ["marketplace", "marketplace#review", "marketplace@team"])
def test_local_git_marketplace_add_install_toggle_remove_lifecycle(catalog_home, folder):
    env = catalog_home
    root = env.root / folder
    source = write_marketplace(root, "local-market")
    for args in (("init", "--quiet"), ("add", "."),
                 ("-c", "user.name=Plugin fixture", "-c", "user.email=fixture@example.test",
                  "commit", "--quiet", "-m", "Local marketplace fixture")):
        subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True, text=True)
    original_head = subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True)
    client = env.client
    request = {"source": str(root), "workspace_root": ""}
    added = client.post("/api/plugins/marketplaces", json=request)
    assert added.status_code == 200, added.text
    assert added.json()["marketplace"]["name"] == "local-market"
    assert added.json()["already_added"] is False
    duplicate = client.post("/api/plugins/marketplaces", json=request)
    assert duplicate.status_code == 200 and duplicate.json()["already_added"] is True
    listing = client.get("/api/plugins/marketplaces", params={"workspace_root": ""})
    market = next(item for item in listing.json()["marketplaces"] if item["name"] == "local-market")
    assert market["plugins"][0]["id"] == "review@local-market"

    installed = client.post("/api/plugins/install", json={"marketplace": "local-market", "plugin_name": "review",
        "refresh_marketplace": False, "workspace_root": ""})
    assert installed.status_code == 200, installed.text
    inventory = client.get("/api/plugins", params={"workspace_root": ""}).json()["plugins"]
    assert [(item["id"], item["enabled"], item["skill_count"]) for item in inventory] == [("review@local-market", True, 1)]
    for enabled in (False, True):
        toggled = client.put("/api/plugins/review%40local-market/state", json={"enabled": enabled, "workspace_root": ""})
        assert toggled.status_code == 200, toggled.text
        assert toggled.json()["plugins"][0]["enabled"] is enabled
        assert client.get("/api/plugins", params={"workspace_root": ""}).json()["plugins"][0]["enabled"] is enabled

    removed = client.delete("/api/plugins/review%40local-market", params={"workspace_root": ""})
    assert removed.status_code == 200, removed.text
    assert removed.json()["plugins"] == []
    unregistered = client.delete("/api/plugins/marketplaces/local-market", params={"workspace_root": ""})
    assert unregistered.status_code == 200, unregistered.text
    assert all(item["name"] != "local-market" for item in unregistered.json()["marketplaces"])
    assert (source / ".codex-plugin/plugin.json").is_file()
    assert subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True) == original_head
    assert subprocess.check_output(["git", "-C", str(root), "status", "--porcelain"], text=True) == ""
    assert json.loads(env.settings.read_text())["unrelated"] == "keep"


def test_package_import_duplicate_and_remove_lifecycle(catalog_home):
    env = catalog_home
    package_path = env.root / "review.zip"
    with zipfile.ZipFile(package_path, "w") as archive:
        archive.writestr(".minicode-plugin/plugin.json", json.dumps({"name": "review", "version": "1.0.0"}))
        archive.writestr("marker.txt", "original package")
    imported = env.client.post("/api/plugins/import", json={"source_path": str(package_path)})
    assert imported.status_code == 200, imported.text
    assert [item["id"] for item in imported.json()["plugins"]] == ["review@local"]
    duplicate = env.client.post("/api/plugins/import", json={"source_path": str(package_path)})
    assert duplicate.status_code == 409, duplicate.text
    removed = env.client.delete("/api/plugins/review%40local", params={"workspace_root": ""})
    assert removed.status_code == 200 and removed.json()["plugins"] == []
    assert package_path.is_file()
    staging = env.state / "extensions/plugins/installed/.package-imports"
    assert not staging.exists() or not list(staging.iterdir())


@pytest.mark.parametrize("source_path", ["", "  "])
def test_empty_local_install_does_not_import_backend_working_directory(catalog_home, monkeypatch, source_path):
    env = catalog_home
    source = write_marketplace(env.root / "catalog")
    monkeypatch.chdir(source)
    response = env.client.post("/api/plugins/install", json={"source_path": source_path, "workspace_root": ""})
    assert response.status_code == 400, response.text
    assert response.json()["detail"] == "Plugin source path is required"
    assert env.client.get("/api/plugins", params={"workspace_root": ""}).json()["plugins"] == []


def test_bundled_catalog_install_runtime_and_feature_switch(catalog_home):
    env = catalog_home
    client = env.client
    response = client.get("/api/plugins/marketplaces", params={"workspace_root": ""})
    assert response.status_code == 200, response.text
    marketplace = next(item for item in response.json()["marketplaces"] if item["name"] == "minicode-bundled")
    assert marketplace["directory"] == "public" and marketplace["isBuiltIn"]
    plugin = marketplace["plugins"][0]
    assert plugin["id"] == "computer-use@minicode-bundled"
    assert plugin["interface"]["displayName"] == "Computer Use"
    assert plugin["mcp_server_names"] == ["cua_repl"]
    assert [skill["name"] for skill in plugin["skill_summaries"]] == ["computer-use"]
    assert client.get("/api/plugins", params={"workspace_root": ""}).json()["plugins"] == []
    controls, _, _, _ = computer_use_plugin_controls(None)
    assert controls[0]["plugin_id"] == plugin["id"] and controls[0]["can_install"]

    installed = client.post("/api/plugins/install", json={"marketplace": marketplace["name"], "plugin_name": plugin["name"],
        "refresh_marketplace": False, "workspace_root": ""})
    assert installed.status_code == 200, installed.text
    inventory = client.get("/api/plugins", params={"workspace_root": ""}).json()
    assert [(item["id"], item["enabled"], item["skill_count"]) for item in inventory["plugins"]] == [(plugin["id"], True, 1)]
    controls, _, _, _ = computer_use_plugin_controls(None)
    assert controls[0]["installed"] and controls[0]["enabled"] and controls[0]["can_toggle"]
    assert computer_use_plugin_controls(None, "other@market")[0] == []
    assert computer_use_plugin_controls(None, plugin["id"])[0][0]["plugin_id"] == plugin["id"]
    stack = config.load_config_layer_stack(cwd=None)
    mcp = MCPServerManager(config_path=env.root / "mcp.json", workspace_root=None)
    declarations = mcp._load_plugin_configs(config_stack=stack)
    assert [(item.name, item.plugin_id, item.plugin_server_name) for item in declarations] == [("cua_repl", plugin["id"], "cua_repl")]

    settings = json.loads(env.settings.read_text(encoding="utf8"))
    settings["feature_flags"]["plugins"] = False
    env.settings.write_text(json.dumps(settings), encoding="utf8")
    assert client.get("/api/plugins/marketplaces", params={"workspace_root": ""}).json()["marketplaces"] == []
    disabled = client.get("/api/plugins", params={"workspace_root": ""}).json()
    assert not disabled["plugins_enabled"] and disabled["plugins"][0]["enabled"]
    denied = client.post("/api/plugins/install", json={"marketplace": marketplace["name"], "plugin_name": plugin["name"], "workspace_root": ""})
    assert denied.status_code == 409
    assert json.loads(env.settings.read_text(encoding="utf8"))["unrelated"] == "keep"


def test_public_catalog_uses_real_pinned_metadata_assets_and_runtime_restrictions(catalog_home):
    env = catalog_home
    response = env.client.get("/api/plugins/marketplaces", params={"workspace_root": ""})
    assert response.status_code == 200, response.text
    markets = response.json()["marketplaces"]
    public = next(item for item in markets if item["name"] == "openai-api-curated")
    assert all(item["name"] != "openai-curated" for item in markets)
    bundled = next(item for item in markets if item["name"] == "minicode-bundled")
    assert public["revision"] == "d420d13051bffe4543ed39e30fa46b87148e47dd"
    bundled_names = {item["name"] for item in bundled["plugins"]}
    assert len(public["plugins"]) == 51 and bundled_names == {"computer-use", "visualize"}
    assert not (bundled_names & {"codex-app-tools", "unified-computer-use", "codex-dream-memory"})
    assert len({item["id"] for item in public["plugins"]}) == 51
    assert any(item["id"] == "aws-core@openai-api-curated" for item in public["plugins"])
    assert not any(item["name"] == "gmail" for item in public["plugins"])
    figma = next(item for item in public["plugins"] if item["name"] == "figma")
    assert figma["interface"]["displayName"] == "Figma"
    assert figma["interface"]["shortDescription"] == "Figma design-to-code workflows"
    assert figma["mcp_server_names"] == ["figma"] and len(figma["skill_summaries"]) == 12
    assert figma.get("installation", {}).get("available", True) is True
    assert next(item for item in public["plugins"] if item["name"] == "remotion").get("installation", {}).get("available", True) is True
    source = next(item for item in public["plugins"] if item["name"] == "mixpanel-headless")["source"]
    assert source["sha"] == public["revision"] and source["path"] == "plugins/mixpanel-headless"
    assets = Path(__file__).resolve().parents[2] / "frontend/public"
    for item in public["plugins"]:
        for key in ("iconAsset", "iconDarkAsset"):
            if item.get(key):
                assert (assets / item[key]).is_file()
    assert sum("iconAsset" in item for item in public["plugins"]) == 48
    computer_use = next(item for item in bundled["plugins"] if item["name"] == "computer-use")
    logo = env.client.get("/api/plugins/asset", params={"plugin_path": computer_use["path"], "variant": "logo", "workspace_root": ""})
    assert logo.status_code == 200 and logo.content == (assets / "apps/computer-use.png").read_bytes()
    from backend.plugins.manager import _assert_marketplace_plugin_installable

    _assert_marketplace_plugin_installable(figma, product="MINICODE")
    _assert_marketplace_plugin_installable(next(item for item in public["plugins"] if item["name"] == "remotion"), product="MINICODE")
    assert MarketplaceRegistry(workspace_root=None).get("openai-curated") is None
    assert env.client.get("/api/plugins", params={"workspace_root": ""}).json()["plugins"] == []


def test_workspace_catalog_manifest_assets_install_and_project_override(catalog_home):
    env = catalog_home
    project = env.root / "project"
    (project / ".git").mkdir(parents=True)
    other = env.root / "other"
    (other / ".git").mkdir(parents=True)
    source = write_marketplace(project)
    extra = env.root / "project-configured"
    write_marketplace(extra, "configured-project")
    config_file = project / ".minicode/config.toml"
    config_file.parent.mkdir()
    config_file.write_text('[plugins."review@project-market"]\nenabled = false\n'
        f'[marketplaces."configured-project"]\nsource_type = "local"\nsource = "{extra.as_posix()}"\n', encoding="utf8")
    client = env.client
    list_for = lambda root: client.get("/api/plugins/marketplaces", params={"workspace_root": str(root)}).json()["marketplaces"]
    record = next(item for item in list_for(project) if item["name"] == "project-market")
    entry = record["plugins"][0]
    assert record["directory"] == "personal" and record["isConfigured"] is False
    assert entry["interface"]["displayName"] == "Real Review"
    assert entry["mcp_server_names"] == ["reviewer"]
    assert entry["skill_summaries"][0]["description"] == "Review real changes"
    assert not any(item["name"] == "project-market" for item in list_for(other))
    assert any(item["name"] == "configured-project" and item["isConfigured"] for item in list_for(project))
    assert not any(item["name"] == "configured-project" for item in list_for(other))
    asset = {"plugin_path": str(source), "variant": "logo"}
    assert client.get("/api/plugins/asset", params={**asset, "workspace_root": str(project)}).status_code == 200
    assert client.get("/api/plugins/asset", params={**asset, "workspace_root": str(other)}).status_code == 404

    installed = client.post("/api/plugins/install", json={"marketplace": record["name"], "plugin_name": "review",
        "refresh_marketplace": False, "workspace_root": str(project)})
    assert installed.status_code == 200, installed.text
    item_a = client.get("/api/plugins", params={"workspace_root": str(project)}).json()["plugins"][0]
    item_b = client.get("/api/plugins", params={"workspace_root": str(other)}).json()["plugins"][0]
    assert not item_a["enabled"] and not item_a["user_config_writable"]
    assert item_b["enabled"] and item_b["user_config_writable"]
    assert item_b["mcp_server_names"] == ["reviewer"]
    mcp = MCPServerManager(config_path=env.root / "mcp.json", workspace_root=other)
    declarations = mcp._load_plugin_configs(config_stack=config.load_config_layer_stack(cwd=other))
    assert [(item.name, item.command) for item in declarations] == [("plugin:review@project-market:reviewer", "review-server")]
    original = env.settings.read_bytes()
    denied = client.put("/api/plugins/review%40project-market/state", json={"enabled": True, "workspace_root": str(project)})
    assert denied.status_code == 409 and env.settings.read_bytes() == original
    assert 'enabled = false\n' in config_file.read_text(encoding="utf8")


def test_configured_marketplace_and_registered_snapshot_are_read_from_current_sources(catalog_home):
    env = catalog_home
    source = env.root / "source"
    write_marketplace(source, "configured")
    settings = json.loads(env.settings.read_text(encoding="utf8"))
    settings["marketplaces"] = {"configured": {"source_type": "local", "source": str(source)}}
    env.settings.write_text(json.dumps(settings), encoding="utf8")
    record = next(item for item in env.client.get("/api/plugins/marketplaces", params={"workspace_root": ""}).json()["marketplaces"] if item["name"] == "configured")
    assert record["isConfigured"] and not record["canManage"]
    assert record["plugins"][0]["interface"]["displayName"] == "Real Review"

    registered = env.root / "registered"
    write_marketplace(registered, "registered")
    added = MarketplaceRegistry().add_source(str(registered))[0]
    manifest = Path(added["materialized_path"]) / "plugins/review/.codex-plugin/plugin.json"
    payload = json.loads(manifest.read_text(encoding="utf8"))
    payload["interface"]["displayName"] = "Updated Review"
    manifest.write_text(json.dumps(payload), encoding="utf8")
    listing = env.client.get("/api/plugins/marketplaces", params={"workspace_root": ""}).json()["marketplaces"]
    assert next(item for item in listing if item["name"] == "registered")["plugins"][0]["interface"]["displayName"] == "Updated Review"

    Path(added["materialized_path"], ".agents/plugins/marketplace.json").write_text("{broken", encoding="utf8")
    listing = env.client.get("/api/plugins/marketplaces", params={"workspace_root": ""}).json()["marketplaces"]
    failed = next(item for item in listing if item["name"] == "registered")
    assert failed["status"] == "error" and failed["error"] and failed["plugins"] == []


@pytest.mark.parametrize("case", ["canonical", "disabled", "relocated-source", "foreign-source", "other-market", "other-version", "own-logo"])
def test_installed_bundled_icon_uses_matching_source_and_version_without_rewriting_the_install(catalog_home, case, monkeypatch):
    env = catalog_home
    bundled = Path(__file__).resolve().parents[1] / "plugins/bundled"
    current_manifest = bundled / "computer-use/.minicode-plugin/plugin.json"
    payload = json.loads(current_manifest.read_text(encoding="utf8"))
    payload["interface"].pop("logo")
    if case == "other-version":
        payload["version"] = "0.2.1"
    if case == "foreign-source":
        payload["mcp_servers"]["cua_repl"]["command"] = "different-runtime"
    source = env.root / "old-package"
    manifest = source / ".minicode-plugin/plugin.json"
    manifest.parent.mkdir(parents=True)
    if case == "own-logo":
        payload["interface"]["logo"] = "./custom.svg"
        (source / "custom.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"><title>Custom</title></svg>', encoding="utf8")
    manifest.write_text(json.dumps(payload), encoding="utf8")
    market = "other" if case == "other-market" else "minicode-bundled"
    origin = env.root if case in {"foreign-source", "relocated-source"} else bundled
    record = PluginStore().materialize(source, name="computer-use", marketplace=market, version=payload["version"],
        source={"source": "directory", "path": str(origin.resolve())})
    settings = json.loads(env.settings.read_text(encoding="utf8"))
    settings["plugins"] = {record.plugin_id: {"enabled": case != "disabled"}}
    env.settings.write_text(json.dumps(settings), encoding="utf8")
    installed_manifest = record.path / ".minicode-plugin/plugin.json"
    selector = record.path.parent / "active.json"
    before = [path.read_bytes() for path in (installed_manifest, selector, env.settings)]

    response = env.client.get("/api/plugins", params={"workspace_root": ""})
    assert response.status_code == 200, response.text
    plugin = next(item for item in response.json()["plugins"] if item["id"] == record.plugin_id)
    assert plugin["path"] == str(record.path) and plugin["enabled"] is (case != "disabled")
    logo = env.client.get("/api/plugins/asset", params={"plugin_path": plugin["path"], "variant": "logo", "workspace_root": ""})
    if case in {"canonical", "disabled", "own-logo", "relocated-source"}:
        assert plugin["iconVariant"] == "logo" and plugin["iconVariants"] == ["logo"]
        assert logo.status_code == 200
        expected = source / "custom.svg" if case == "own-logo" else bundled / "computer-use/assets/app-icon.png"
        assert logo.content == expected.read_bytes()
    else:
        assert not plugin["iconVariant"] and plugin["iconVariants"] == []
        assert logo.status_code == 404
    if case == "canonical":
        invalid_policy = plugins.ManagedPluginPolicy({}, None, (), {}, policy_errors=("invalid marketplace rule",))
        monkeypatch.setattr(plugins, "_plugin_policy_from_stack", lambda *_: invalid_policy)
        with pytest.raises(plugins.PluginSettingsError, match="Managed plugin policy is invalid") as error:
            env.client.get("/api/plugins/asset", params={"plugin_path": plugin["path"], "variant": "logo", "workspace_root": ""})
        assert error.value.status_code == 503
    assert [path.read_bytes() for path in (installed_manifest, selector, env.settings)] == before


def test_plugin_scope_rejects_symlink_and_preserves_project_override_and_reconcile_errors(catalog_home, monkeypatch):
    env = catalog_home
    client = env.client
    project = env.root / "project"
    (project / ".git").mkdir(parents=True)
    source = write_marketplace(project)
    # Install review@project-market and a local sibling plugin, while locking
    # review@project-market in project .minicode/config.toml.
    config_file = project / ".minicode/config.toml"
    config_file.parent.mkdir()
    config_file.write_text('[plugins."review@project-market"]\nenabled = false\n', encoding="utf8")

    local_src = env.root / "local-sibling"
    local_manifest = local_src / ".minicode-plugin/plugin.json"
    local_manifest.parent.mkdir(parents=True)
    local_manifest.write_text(json.dumps({"name": "sibling", "version": "1.0.0"}), encoding="utf8")

    assert client.post("/api/plugins/install", json={"marketplace": "project-market", "plugin_name": "review",
        "refresh_marketplace": False, "workspace_root": str(project)}).status_code == 200
    assert client.post("/api/plugins/import", json={"source_path": str(local_src), "marketplace": "local"}).status_code == 200

    # Toggling the sibling plugin with workspace_root preserves the project's
    # enabled=false override and user_config_writable flags in the mutation payload.
    toggled = client.put("/api/plugins/sibling%40local/state", json={"enabled": False, "workspace_root": str(project)})
    assert toggled.status_code == 200, toggled.text
    by_id = {entry["id"]: entry for entry in toggled.json()["plugins"]}
    assert by_id["sibling@local"]["enabled"] is False
    assert by_id["sibling@local"]["user_config_writable"] is True
    assert by_id["review@project-market"]["enabled"] is False
    assert by_id["review@project-market"]["user_config_writable"] is False

    # Symlink workspace_root is rejected before reading config or skill assets.
    link = env.root / "project-link"
    try:
        link.symlink_to(project, target_is_directory=True)
    except OSError as exc:
        pytest.skip(f"directory symlinks are unavailable: {exc}")
    assert client.get("/api/plugins", params={"workspace_root": str(link)}).status_code == 403
    assert client.get("/api/skills/asset", params={"skill_path": str(source / "skills/review/SKILL.md"),
        "workspace_root": str(link)}).status_code == 403

    # /api/plugins/reconcile respects workspace_root and maps policy errors to 503.
    reconciled = client.get("/api/plugins/reconcile", params={"workspace_root": str(project)})
    assert reconciled.status_code == 200, reconciled.text
    assert reconciled.json()["marketplaces"]["ok"] is True
    assert reconciled.json()["plugins"]["ok"] is True

    invalid_policy = plugins.ManagedPluginPolicy({}, None, (), {}, policy_errors=("broken policy",))
    monkeypatch.setattr("backend.plugins.policy._plugin_policy_from_stack", lambda *_args: invalid_policy)
    denied = client.get("/api/plugins/reconcile", params={"workspace_root": str(project)})
    assert denied.status_code == 503

