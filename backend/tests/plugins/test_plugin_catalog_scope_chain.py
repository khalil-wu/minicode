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


def test_apps_runtime_uses_only_the_requested_workspace_manager(catalog_home, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from unittest.mock import AsyncMock

    from backend.bootstrap.app import AppBootstrap

    env = catalog_home
    first, second, pending = (env.root / name for name in ("first", "second", "pending"))
    for path in (first, second, pending):
        path.mkdir()
    bootstrap = AppBootstrap(
        build_tool_registry=lambda *args, **kwargs: None,
        create_session_llm=lambda **kwargs: None,
        ws_manager=SimpleNamespace(),
        on_mcp_status_change=AsyncMock(),
    )

    def register(path, connector_id):
        tool = {
            "name": "read",
            "meta": {"connector_id": connector_id, "connector_name": connector_id},
            "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
        }
        manager = SimpleNamespace(workspace_root=path, get_all_tools=lambda: {"codex_apps": [tool]})
        bootstrap._mcp_managers[bootstrap._mcp_workspace_key(path)] = manager
        return manager

    one = register(first, "connector_one")
    two = register(second, "connector_two")
    register(None, "connector_global")
    monkeypatch.setattr(_state, "bootstrap", bootstrap)
    monkeypatch.setattr("backend.workspace.state.get_explicit_active_workspace_root", lambda: first)

    def inventory(workspace):
        params = {} if workspace is None else {"workspace_root": str(workspace)}
        response = env.client.get("/api/apps", params=params)
        assert response.status_code == 200, response.text
        assert response.headers["cache-control"] == "no-store"
        return [(app["id"], app["callable"]) for app in response.json()["apps"]]

    with ThreadPoolExecutor(max_workers=3) as pool:
        for active in (two, one):
            bootstrap.mcp_manager = active
            assert list(pool.map(inventory, (first, second, pending, "", None))) == [
                [("connector_one", True)],
                [("connector_two", True)],
                [],
                [("connector_global", True)],
                [("connector_one", True)],
            ]

    missing = env.client.get("/api/apps", params={"workspace_root": str(env.root / "missing")})
    assert missing.status_code == 409


def test_apps_snapshot_uses_one_manifest_read_and_refreshes_between_requests(catalog_home, monkeypatch):
    env = catalog_home
    plugin = env.state / "extensions/plugins/installed/review"
    manifest = plugin / ".minicode-plugin/plugin.json"
    manifest.parent.mkdir(parents=True)
    manifest.write_text(json.dumps({"name": "review", "version": "1.0.0"}), encoding="utf8")
    settings = json.loads(env.settings.read_text())
    settings["plugins"] = {"review@local": {"enabled": True}}
    env.settings.write_text(json.dumps(settings), encoding="utf8")
    declaration = plugin / ".app.json"

    def publish(connector):
        declaration.write_text(json.dumps({"apps": {"Review": {"id": connector}}}), encoding="utf8")

    publish("original")
    read_text = Path.read_text
    reads = []

    def replace_after_read(path, *args, **kwargs):
        text = read_text(path, *args, **kwargs)
        if path == declaration:
            reads.append(text)
            if len(reads) == 1:
                publish("updated")
        return text

    monkeypatch.setattr(Path, "read_text", replace_after_read)

    def snapshot():
        response = env.client.get("/api/apps", params={"workspace_root": ""})
        assert response.status_code == 200, response.text
        return response.json()

    first = snapshot()
    assert [app["id"] for app in first["apps"]] == first["installed_ids"] == ["original"]
    assert first["apps"][0]["plugin_names"] == ["review"]
    assert len(reads) == 1
    second = snapshot()
    assert [app["id"] for app in second["apps"]] == second["installed_ids"] == ["updated"]
    assert len(reads) == 2

    settings["plugins"]["review@local"]["enabled"] = False
    env.settings.write_text(json.dumps(settings), encoding="utf8")
    disabled = snapshot()
    assert disabled["installed_ids"] == []
    assert disabled["disabled_ids"] == ["updated"]
    assert len(reads) == 3

    declaration.write_text("{", encoding="utf8")
    invalid = snapshot()
    assert invalid["apps"] == invalid["installed_ids"] == invalid["disabled_ids"] == []
    assert len(reads) == 4
    assert plugins.build_connector_snapshot().connector_ids == ()


def test_missing_or_invalid_plugin_components_do_not_break_other_apps(catalog_home):
    env = catalog_home
    settings = json.loads(env.settings.read_text())
    settings["plugins"] = {name + "@local": {"enabled": True} for name in ("other", "sample")}
    env.settings.write_text(json.dumps(settings), encoding="utf8")
    root = env.state / "extensions/plugins/installed"

    def publish(name, **declarations):
        manifest = root / name / ".minicode-plugin/plugin.json"
        manifest.parent.mkdir(parents=True, exist_ok=True)
        manifest.write_text(json.dumps({"name": name, "version": "1.0.0", **declarations}), encoding="utf8")
        (root / name / ".app.json").write_text(json.dumps({"apps": {name: {"id": name}}}), encoding="utf8")

    def read():
        inventory = env.client.get("/api/plugins", params={"workspace_root": ""})
        apps = env.client.get("/api/apps", params={"workspace_root": ""})
        assert inventory.status_code == apps.status_code == 200
        return {p["name"]: p["app_count"] for p in inventory.json()["plugins"]}, sorted(apps.json()["installed_ids"])

    publish("other")
    publish("sample", mcpServers="invalid\x00path", apps="invalid\x00path")
    assert read() == ({"other": 1, "sample": 0}, ["other"])
    publish("sample")
    assert read() == ({"other": 1, "sample": 1}, ["other", "sample"])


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


def test_bundled_latex_installs_with_its_manifest_metadata(catalog_home):
    client = catalog_home.client
    catalog = client.get("/api/plugins/marketplaces", params={"workspace_root": ""})
    assert catalog.status_code == 200, catalog.text
    marketplace = next(item for item in catalog.json()["marketplaces"] if item["name"] == "minicode-bundled")
    plugin = next(item for item in marketplace["plugins"] if item["name"] == "latex")
    installed = client.post("/api/plugins/install", json={"marketplace": marketplace["name"],
        "plugin_name": plugin["name"], "refresh_marketplace": False, "workspace_root": ""})
    assert installed.status_code == 200, installed.text

    inventory = client.get("/api/plugins", params={"workspace_root": ""}).json()["plugins"]
    entry = next(item for item in inventory if item["id"] == plugin["id"])
    assert entry["enabled"] and entry["skill_count"] == 3
    record = PluginStore().active(plugin["id"])
    assert record is not None
    manifest = json.loads((record.path / ".minicode-plugin/plugin.json").read_text(encoding="utf8"))
    source = Path(__file__).resolve().parents[2] / "plugins/bundled/latex/.minicode-plugin/plugin.json"
    expected = json.loads(source.read_text(encoding="utf8"))
    assert manifest["author"] == expected["author"]
    assert manifest["license"] == expected["license"]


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
    assert len(public["plugins"]) == 51 and bundled_names == {
        "computer-use",
        "visualize",
        "latex",
        "plan",
        "deep-research",
        "browser",
        "chrome",
        "record-and-replay",
        "computer-history",
        "messages",
    }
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
    assets = Path(__file__).resolve().parents[3] / "frontend/public"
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
    bundled = Path(__file__).resolve().parents[2] / "plugins/bundled"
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


def _run_jsonrpc_stdio(cmd: list[str], messages: list[dict], *, env: dict[str, str], cwd: Path) -> list[dict]:
    import subprocess

    payload = "\n".join(json.dumps(msg) for msg in messages) + "\n"
    proc = subprocess.run(
        cmd,
        input=payload,
        text=True,
        capture_output=True,
        env=env,
        cwd=str(cwd),
        timeout=20,
        check=False,
    )
    assert proc.returncode == 0, f"MCP server exited {proc.returncode}: stderr={proc.stderr}"
    responses: list[dict] = []
    for line in proc.stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        responses.append(json.loads(line))
    return responses


def test_bundled_domain_a2_plugins_and_skills_validate_and_load_with_dual_surface_policy(catalog_home):
    import importlib.util

    repo_root = Path(__file__).resolve().parents[3]
    bundled_root = repo_root / "backend/plugins/bundled"
    marketplace_path = bundled_root / ".minicode-plugin/marketplace.json"

    vp_spec = importlib.util.spec_from_file_location(
        "validate_plugin_mod",
        repo_root / "skills/plugin-creator/scripts/validate_plugin.py",
    )
    vp_mod = importlib.util.module_from_spec(vp_spec)
    assert vp_spec and vp_spec.loader
    vp_spec.loader.exec_module(vp_mod)

    qv_spec = importlib.util.spec_from_file_location(
        "quick_validate_mod",
        repo_root / "skills/skill-creator/scripts/quick_validate.py",
    )
    qv_mod = importlib.util.module_from_spec(qv_spec)
    assert qv_spec and qv_spec.loader
    qv_spec.loader.exec_module(qv_mod)

    expected_new_plugins = (
        "latex",
        "plan",
        "deep-research",
        "browser",
        "chrome",
        "record-and-replay",
        "computer-history",
        "messages",
    )
    for name in expected_new_plugins:
        ok, errors, _root = vp_mod.validate_plugin(bundled_root / name, marketplace=marketplace_path)
        assert ok, f"Plugin {name} failed validation: {errors}"

    expected_skills = (
        bundled_root / "latex/skills/latex-compile",
        bundled_root / "latex/skills/latex-doctor",
        bundled_root / "latex/skills/texlive-runtime-installer",
        bundled_root / "plan/skills/plan",
        bundled_root / "deep-research/skills/deep-research",
        bundled_root / "browser/skills/control-in-app-browser",
        bundled_root / "chrome/skills/control-chrome",
        bundled_root / "record-and-replay/skills/record-and-replay",
        bundled_root / "computer-history/skills/computer-history",
        bundled_root / "messages/skills/messages",
        repo_root / "backend/skills/curated/onboard-new-user",
    )
    for skill_dir in expected_skills:
        valid, msg = qv_mod.validate_skill(skill_dir)
        assert valid, f"Skill {skill_dir} invalid: {msg}"

    # Single source of truth for onboard-new-user is backend/skills/curated/onboard-new-user wired in public-catalog.json
    curated_onboard = repo_root / "backend/skills/curated/onboard-new-user/SKILL.md"
    onboard_text = curated_onboard.read_text(encoding="utf-8")
    assert "Start MiniCode setup" in onboard_text
    assert "Personalize MiniCode" in onboard_text
    public_catalog = json.loads((repo_root / "backend/skills/public-catalog.json").read_text(encoding="utf-8"))
    catalog_onboard = next((entry for entry in public_catalog["skills"] if entry.get("id") == "onboard-new-user"), None)
    assert catalog_onboard is not None
    assert catalog_onboard["path"] == "skills/.curated/onboard-new-user"

    # Browser & Chrome progressive docs, valid diagnostic commands & turn_ended lifecycle hooks
    removed_legacy_scripts = (
        "chrome-is-running.js",
        "installed-browsers.js",
        "check-extension-installed.js",
        "check-native-host-manifest.js",
        "open-chrome-window.js",
        "installManifest.mjs",
    )
    for browser_plugin in ("browser", "chrome"):
        hooks_data = json.loads((bundled_root / browser_plugin / "hooks/hooks.json").read_text(encoding="utf-8"))
        hooks_map = hooks_data["hooks"]
        assert set(hooks_map.keys()) == {"Interrupt", "SubagentStop", "Stop"}
        for event_name, entries in hooks_map.items():
            hook = entries[0]["hooks"][0]
            assert hook["type"] == "mcp_tool"
            assert hook["server"] == "node_repl"
            assert hook["tool"] == "turn_ended", f"{browser_plugin} {event_name} hook mismatch"
        assert (bundled_root / browser_plugin / "docs/documents.json").is_file()
        assert len(list((bundled_root / browser_plugin / "docs").rglob("*.md"))) >= 25
        troubleshoot = (bundled_root / browser_plugin / "docs/chrome-troubleshooting.md").read_text(encoding="utf-8")
        for legacy in removed_legacy_scripts:
            assert legacy not in troubleshoot, f"{browser_plugin} chrome-troubleshooting.md still references {legacy}"
        assert "check_chrome_extension.mjs" in troubleshoot
        assert "check_chrome_extension.py" in troubleshoot
        assert "extension-ids.json" in troubleshoot
    for real_script in ("check_chrome_extension.mjs", "check_chrome_extension.py", "extension-ids.json"):
        assert (bundled_root / "chrome/scripts" / real_script).is_file()

    # Marketplace registry dual-surface visibility (executor keeps hidden system plugins)
    raw_bundled = MarketplaceRegistry(workspace_root=None, include_bundled=True).get("minicode-bundled")
    assert raw_bundled is not None and raw_bundled["status"] == "ready"
    all_names = {item["name"] for item in raw_bundled["plugins"]}
    assert set(expected_new_plugins).issubset(all_names)
    assert {"codex-app-tools", "unified-computer-use", "codex-dream-memory"}.issubset(all_names)


def test_w10app07_latex_scripts_and_codex_app_tools_latex_end_to_end(tmp_path):
    import os
    import stat
    import subprocess
    import sys

    repo_root = Path(__file__).resolve().parents[3]
    latex_scripts = repo_root / "backend/plugins/bundled/latex/scripts"

    # Every compiler consumer, including the doctor smoke probe, must use the
    # fixture executable. A system Tectonic can fetch its bundle during compile.
    fake_tectonic = tmp_path / "fake-tectonic"
    fake_tectonic.write_text(
        "#!/bin/sh\n"
        "if [ \"$1\" = \"--version\" ]; then echo 'Tectonic 0.15.0'; exit 0; fi\n"
        "outdir='.'\n"
        "tex=''\n"
        "while [ $# -gt 0 ]; do\n"
        "  if [ \"$1\" = \"-o\" ] || [ \"$1\" = \"--outdir\" ]; then outdir=\"$2\"; shift 2; continue; fi\n"
        "  tex=\"$1\"; shift\n"
        "done\n"
        "base=$(basename \"$tex\" .tex)\n"
        "mkdir -p \"$outdir\"\n"
        "printf '%%PDF-1.4\\n%%%%EOF\\n' > \"$outdir/$base.pdf\"\n"
        "exit 0\n",
        encoding="utf-8",
    )
    fake_tectonic.chmod(fake_tectonic.stat().st_mode | stat.S_IXUSR)

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    env = {
        **os.environ,
        "MINICODE_WORKSPACE_ROOT": str(workspace),
        "MINICODE_PYTHON": sys.executable,
        "MINICODE_TECTONIC_PATH": str(fake_tectonic),
    }

    for script_name in ("detect_tectonic.py", "detect_texlive.py", "latex_doctor.py"):
        script_proc = subprocess.run(
            [sys.executable, str(latex_scripts / script_name), "--json"],
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        assert script_proc.returncode in (0, 1, 2, 3), script_proc.stderr
        parsed = json.loads(script_proc.stdout)
        assert isinstance(parsed, dict) and parsed
        if script_name == "detect_tectonic.py":
            assert parsed["path"] == str(fake_tectonic)
            assert parsed["source"] == "app"
        elif script_name == "latex_doctor.py":
            assert parsed["tectonic"]["path"] == str(fake_tectonic)
            assert parsed["tectonicSmokeTest"]["command"][0] == str(fake_tectonic)
            assert parsed["tectonicSmokeTest"]["passed"] is True

    tec_node = subprocess.run(
        ["node", str(latex_scripts / "tectonic-path.mjs")],
        env=env,
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert tec_node.returncode == 0, tec_node.stderr
    assert tec_node.stdout.strip() == str(fake_tectonic)

    server_path = repo_root / "backend/plugins/bundled/codex-app-tools/server.mjs"
    proc = subprocess.Popen(
        ["node", str(server_path)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
        cwd=str(server_path.parent),
    )
    assert proc.stdin and proc.stdout

    def send_rpc(msg: dict) -> dict:
        proc.stdin.write(json.dumps(msg) + "\n")
        proc.stdin.flush()
        line = proc.stdout.readline()
        assert line, f"Unexpected EOF from codex-app-tools: stderr={proc.stderr.read() if proc.stderr else ''}"
        return json.loads(line)

    try:
        init_resp = send_rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        assert init_resp["result"]["serverInfo"]["name"] == "codex_app"

        list_resp = send_rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
        tool_names = {t["name"] for t in list_resp["result"]["tools"]}
        assert {"create_latex_project", "compile_latex_document"}.issubset(tool_names)

        # Workspace containment rejects escaping directory
        escape_resp = send_rpc(
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "create_latex_project",
                    "arguments": {
                        "directory": str(tmp_path / "outside-workspace"),
                        "workspaceRoot": str(workspace),
                    },
                },
            }
        )
        assert escape_resp["result"].get("isError") is True

        create_resp = send_rpc(
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "create_latex_project",
                    "arguments": {
                        "directory": str(workspace / "paper"),
                        "workspaceRoot": str(workspace),
                        "title": "MiniCode LaTeX E2E",
                        "author": "Tester",
                        "template": "article",
                    },
                },
            }
        )
        assert not create_resp["result"].get("isError"), create_resp
        created = json.loads(create_resp["result"]["content"][0]["text"])
        assert created["created"] is True
        assert (workspace / "paper/main.tex").is_file()
        assert (workspace / "paper/references.bib").is_file()

        compile_resp = send_rpc(
            {
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "compile_latex_document",
                    "arguments": {
                        "filePath": str(workspace / "paper/main.tex"),
                        "workspaceRoot": str(workspace),
                        "compiler": "tectonic",
                    },
                },
            }
        )
        assert not compile_resp["result"].get("isError"), compile_resp
        compiled = json.loads(compile_resp["result"]["content"][0]["text"])
        assert compiled["ok"] is True
        assert compiled["compiler"] == "tectonic"
        assert Path(compiled["pdfPath"]).is_file()

        # Omitting workspaceRoot falls back to MINICODE_WORKSPACE_ROOT (never plugin source dir)
        rel_create = send_rpc(
            {
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": {
                    "name": "create_latex_project",
                    "arguments": {"directory": "rel-paper", "title": "Env Root Fallback"},
                },
            }
        )
        assert not rel_create["result"].get("isError"), rel_create
        assert (workspace / "rel-paper/main.tex").is_file()
        assert not (server_path.parent / "rel-paper").exists()

        # Symlink inside workspace pointing outside must be rejected via realpath containment
        outside_dir = tmp_path / "outside-target"
        outside_dir.mkdir()
        escape_link = workspace / "escape-link"
        escape_link.symlink_to(outside_dir, target_is_directory=True)
        symlink_escape = send_rpc(
            {
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": {
                    "name": "create_latex_project",
                    "arguments": {"directory": str(escape_link / "pwn"), "workspaceRoot": str(workspace)},
                },
            }
        )
        assert symlink_escape["result"].get("isError") is True
        assert "escapes workspaceRoot" in symlink_escape["result"]["content"][0]["text"]
        assert not (outside_dir / "pwn").exists()
    finally:
        if proc.stdin and not proc.stdin.closed:
            proc.stdin.close()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
        finally:
            if proc.stdout and not proc.stdout.closed:
                proc.stdout.close()
            if proc.stderr and not proc.stderr.closed:
                proc.stderr.close()

    # Omitting BOTH workspaceRoot and MINICODE_WORKSPACE_ROOT fails closed
    no_root_env = {k: v for k, v in env.items() if k != "MINICODE_WORKSPACE_ROOT"}
    no_root_resps = _run_jsonrpc_stdio(
        ["node", str(server_path)],
        [
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "create_latex_project", "arguments": {"directory": "no-root-paper"}},
            }
        ],
        env=no_root_env,
        cwd=server_path.parent,
    )
    assert no_root_resps[0]["result"].get("isError") is True
    assert "MINICODE_WORKSPACE_ROOT" in no_root_resps[0]["result"]["content"][0]["text"]
    assert not (server_path.parent / "no-root-paper").exists()


def test_w10app09_chrome_extension_and_native_host_diagnostics_py_and_mjs(tmp_path):
    import os
    import subprocess
    import sys

    repo_root = Path(__file__).resolve().parents[3]
    chrome_scripts = repo_root / "backend/plugins/bundled/chrome/scripts"

    ext_id = "hehggadaopoacecdllhhajmbjkdcmajg"
    user_data = tmp_path / "ChromeUserData"
    default_profile = user_data / "Default"
    (default_profile / "Extensions" / ext_id / "1.2.3").mkdir(parents=True)
    (default_profile / "Preferences").write_text(
        json.dumps({"extensions": {"settings": {ext_id: {"state": 1, "disable_reasons": []}}}}),
        encoding="utf-8",
    )
    (user_data / "Local State").write_text(json.dumps({"profile": {"last_used": "Default"}}), encoding="utf-8")

    host_bin = tmp_path / "minicode-native-host"
    host_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    manifest_path = tmp_path / "com.minicode.browser_extension.json"
    manifest_path.write_text(
        json.dumps(
            {
                "name": "com.minicode.browser_extension",
                "description": "MiniCode Browser Extension Host",
                "path": str(host_bin),
                "type": "stdio",
                "allowed_origins": [f"chrome-extension://{ext_id}/"],
            }
        ),
        encoding="utf-8",
    )

    ready_env = {
        **os.environ,
        "MINICODE_CHROMIUM_USER_DATA_DIR": str(user_data),
        "MINICODE_NATIVE_HOST_MANIFEST_PATH": str(manifest_path),
    }
    for cmd in (
        [sys.executable, str(chrome_scripts / "check_chrome_extension.py"), "--browser", "chrome", "--json"],
        ["node", str(chrome_scripts / "check_chrome_extension.mjs"), "--browser", "chrome", "--json"],
    ):
        proc = subprocess.run(cmd, env=ready_env, capture_output=True, text=True, timeout=15, check=False)
        assert proc.returncode == 0, proc.stderr or proc.stdout
        report = json.loads(proc.stdout)
        assert report["ready"] is True
        assert report["extension"]["enabled"] is True
        assert report["nativeHost"]["correct"] is True

    # Missing native host manifest fails closed with remediation
    broken_env = {
        **ready_env,
        "MINICODE_NATIVE_HOST_MANIFEST_PATH": str(tmp_path / "missing-host.json"),
    }
    for cmd in (
        [sys.executable, str(chrome_scripts / "check_chrome_extension.py"), "--browser", "chrome", "--json"],
        ["node", str(chrome_scripts / "check_chrome_extension.mjs"), "--browser", "chrome", "--json"],
    ):
        proc = subprocess.run(cmd, env=broken_env, capture_output=True, text=True, timeout=15, check=False)
        assert proc.returncode == 1
        report = json.loads(proc.stdout)
        assert report["ready"] is False
        assert report["nativeHost"]["exists"] is False
        assert report["remediation"]


def test_w10app10_record_and_replay_mcp_server_lifecycle(tmp_path):
    import os

    repo_root = Path(__file__).resolve().parents[3]
    server_path = repo_root / "backend/plugins/bundled/record-and-replay/server.mjs"
    env = {
        **os.environ,
        "MINICODE_HOME": str(tmp_path),
        "MINICODE_RECORDING_NO_OSASCRIPT": "1",
    }

    responses = _run_jsonrpc_stdio(
        ["node", str(server_path)],
        [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "event_stream_start", "arguments": {"title": "File expense", "maxDurationSeconds": 9999}},
            },
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {"name": "event_stream_start", "arguments": {"title": "Concurrent should fail"}},
            },
            {
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {"name": "event_stream_status", "arguments": {}},
            },
            {
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": {"name": "event_stream_stop", "arguments": {"cancelled": True}},
            },
            {
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": {"name": "event_stream_start", "arguments": {"title": "Second run", "maxDurationSeconds": 60}},
            },
            {
                "jsonrpc": "2.0",
                "id": 8,
                "method": "tools/call",
                "params": {"name": "event_stream_stop", "arguments": {}},
            },
        ],
        env=env,
        cwd=server_path.parent,
    )
    by_id = {msg["id"]: msg for msg in responses if "id" in msg}
    assert {t["name"] for t in by_id[2]["result"]["tools"]} == {
        "event_stream_start",
        "event_stream_status",
        "event_stream_stop",
    }

    started = json.loads(by_id[3]["result"]["content"][0]["text"])
    assert started["ok"] is True and started["maxDurationSeconds"] == 1800
    assert Path(started["metadataPath"]).is_file() and Path(started["eventsPath"]).is_file()
    assert "session_started" not in by_id[3]["result"]["content"][0]["text"]

    # Single active recording lock rejects second concurrent start
    assert by_id[4]["result"]["isError"] is True
    assert json.loads(by_id[4]["result"]["content"][0]["text"])["code"] == "recording_already_active"

    # Status never dumps raw events.jsonl contents
    status = json.loads(by_id[5]["result"]["content"][0]["text"])
    assert status["active"] is True and status["eventCount"] >= 1
    assert "session_started" not in by_id[5]["result"]["content"][0]["text"]

    # Cancelled stop records endReason == recording_controls_cancelled
    cancelled = json.loads(by_id[6]["result"]["content"][0]["text"])
    assert cancelled["endReason"] == "recording_controls_cancelled"
    assert json.loads(Path(started["metadataPath"]).read_text(encoding="utf-8"))["endReason"] == "recording_controls_cancelled"

    # After release, second recording starts and stops cleanly
    stopped = json.loads(by_id[8]["result"]["content"][0]["text"])
    assert stopped["ok"] is True and stopped["endReason"] == "user_stopped"


def test_w10app10_computer_history_mcp_server_lifecycle(tmp_path):
    import os

    repo_root = Path(__file__).resolve().parents[3]
    server_path = repo_root / "backend/plugins/bundled/computer-history/server.mjs"
    seg_dir = tmp_path / "chronicle/segments/2026-12-05T00-00-00Z"
    seg_dir.mkdir(parents=True)
    events = [
        {"timestamp": "2026-12-05T00:01:00Z", "appName": "MiniCode", "bundleID": "com.minicode.app", "windowTitle": "Fixing bug"},
        {"timestamp": "2026-12-05T00:02:00Z", "appName": "Slack", "bundleID": "com.tinyspeck.slackmacgap", "windowTitle": "Private DM"},
        {"timestamp": "2026-12-05T00:03:00Z", "appName": "Chrome", "bundleID": "com.google.Chrome", "url": "https://portal.bank.example.com/acct", "windowTitle": "Bank"},
        {"timestamp": "2026-12-05T00:04:00Z", "appName": "Chrome", "bundleID": "com.google.Chrome", "url": "https://docs.python.org", "privateBrowsing": True, "windowTitle": "Incognito"},
    ]
    (seg_dir / "events.jsonl").write_text("\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8")
    (seg_dir / "metadata.json").write_text(json.dumps({"eventCount": len(events), "startedAt": "2026-12-05T00:00:00Z"}), encoding="utf-8")

    env = {**os.environ, "MINICODE_HOME": str(tmp_path)}
    responses = _run_jsonrpc_stdio(
        ["node", str(server_path)],
        [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "computer_history_status", "arguments": {}}},
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "computer_history_set_exclusions",
                    "arguments": {"excludeApps": ["com.tinyspeck.slackmacgap"], "excludeDomains": ["bank.example.com"]},
                },
            },
            {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "computer_history_pause", "arguments": {"action": "pause", "durationMinutes": 30}}},
            {"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "computer_history_get_settings", "arguments": {}}},
            {"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "computer_history_query", "arguments": {"limit": 20}}},
        ],
        env=env,
        cwd=server_path.parent,
    )
    by_id = {msg["id"]: msg for msg in responses if "id" in msg}
    assert {t["name"] for t in by_id[2]["result"]["tools"]} == {
        "computer_history_status",
        "computer_history_query",
        "computer_history_pause",
        "computer_history_get_settings",
        "computer_history_update_settings",
        "computer_history_set_exclusions",
    }
    status = json.loads(by_id[3]["result"]["content"][0]["text"])
    assert status["segmentCount"] == 1 and status["totalEvents"] == 4

    paused = json.loads(by_id[5]["result"]["content"][0]["text"])
    assert paused["status"] == "paused" and paused["pausedUntil"] is not None

    settings = json.loads(by_id[6]["result"]["content"][0]["text"])
    assert settings["privateBrowsingAlwaysExcluded"] is True
    assert len(settings["observation"]["blocklist"]) == 2

    queried = json.loads(by_id[7]["result"]["content"][0]["text"])
    assert queried["excludedEvents"] == 3
    assert [e["appName"] for e in queried["events"]] == ["MiniCode"]


def test_w10app10_messages_mcp_server_fail_closed_and_readonly_sqlite(tmp_path):
    import os
    import sqlite3

    repo_root = Path(__file__).resolve().parents[3]
    server_path = repo_root / "backend/plugins/bundled/messages/server.mjs"

    db_path = tmp_path / "chat.db"
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, chat_identifier TEXT, display_name TEXT, service_name TEXT);
        CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
        CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, handle_id INTEGER, is_from_me INTEGER, date INTEGER, service TEXT);
        CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
        INSERT INTO chat VALUES (1, 'iMessage;-;+15550001111', '+15550001111', 'Alice', 'iMessage');
        INSERT INTO chat VALUES (2, 'iMessage;-;+15559999999', '+15559999999', 'SecretChat', 'iMessage');
        INSERT INTO handle VALUES (1, '+15550001111');
        INSERT INTO handle VALUES (2, '+15559999999');
        INSERT INTO message VALUES (10, 'msg-1', 'Dinner at 7pm?', 1, 0, 750000000000000000, 'iMessage');
        INSERT INTO message VALUES (11, 'msg-2', 'Top secret unapproved', 2, 0, 750000001000000000, 'iMessage');
        INSERT INTO chat_message_join VALUES (1, 10);
        INSERT INTO chat_message_join VALUES (2, 11);
        """
    )
    conn.commit()
    conn.close()

    base_env = {
        **os.environ,
        "MINICODE_HOME": str(tmp_path),
        "MINICODE_MESSAGES_DB_PATH": str(db_path),
        "MINICODE_MESSAGES_PLATFORM": "darwin",
    }

    # 1. Fail-closed before any permissions file exists
    denied_resps = _run_jsonrpc_stdio(
        ["node", str(server_path)],
        [
            {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "messages_list_chats", "arguments": {}}},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "messages_read_messages", "arguments": {"chatIdentifier": "+15550001111"}}},
        ],
        env=base_env,
        cwd=server_path.parent,
    )
    denied_by_id = {m["id"]: m for m in denied_resps if "id" in m}
    assert json.loads(denied_by_id[1]["result"]["content"][0]["text"])["chats"] == []
    assert denied_by_id[2]["result"]["isError"] is True
    assert json.loads(denied_by_id[2]["result"]["content"][0]["text"])["code"] == "chat_not_approved"

    # 2. Approve read-only for +15550001111 only
    (tmp_path / "messages-permissions.json").write_text(
        json.dumps({"version": 1, "approvedChats": {"+15550001111": {"read": True, "send": False, "displayName": "Alice"}}}),
        encoding="utf-8",
    )
    resps = _run_jsonrpc_stdio(
        ["node", str(server_path)],
        [
            {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "messages_list_chats", "arguments": {}}},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "messages_read_messages", "arguments": {"chatIdentifier": "+15550001111", "query": "dinner"}}},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "messages_read_messages", "arguments": {"chatIdentifier": "+15559999999"}}},
            {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "messages_send_message", "arguments": {"chatIdentifier": "+15550001111", "text": "Hi", "userConfirmed": False}}},
            {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "messages_send_message", "arguments": {"chatIdentifier": "+15550001111", "text": "Hi", "userConfirmed": True}}},
        ],
        env=base_env,
        cwd=server_path.parent,
    )
    by_id = {m["id"]: m for m in resps if "id" in m}
    chats = json.loads(by_id[1]["result"]["content"][0]["text"])["chats"]
    assert [c["chatIdentifier"] for c in chats] == ["+15550001111"]

    msgs = json.loads(by_id[2]["result"]["content"][0]["text"])
    assert msgs["ok"] is True and msgs["count"] == 1 and "Dinner at 7pm?" in msgs["messages"][0]["text"]

    # Unapproved chat stays blocked
    assert by_id[3]["result"]["isError"] is True
    assert json.loads(by_id[3]["result"]["content"][0]["text"])["code"] == "chat_not_approved"

    # Send guard 1: userConfirmed must be true
    assert by_id[4]["result"]["isError"] is True
    assert json.loads(by_id[4]["result"]["content"][0]["text"])["code"] == "confirmation_required"

    # Send guard 2: send permission must be explicitly approved
    assert by_id[5]["result"]["isError"] is True
    assert json.loads(by_id[5]["result"]["content"][0]["text"])["code"] == "send_not_approved"

    # Non-macOS platform fails closed
    non_mac = _run_jsonrpc_stdio(
        ["node", str(server_path)],
        [{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "messages_list_chats", "arguments": {}}}],
        env={**base_env, "MINICODE_MESSAGES_PLATFORM": "linux"},
        cwd=server_path.parent,
    )
    assert non_mac[0]["result"]["isError"] is True
    assert json.loads(non_mac[0]["result"]["content"][0]["text"])["code"] == "macos_only"

    # AppleScript chat matching must enforce exact delimiter boundaries (never substring `contains targetId`)
    server_src = server_path.read_text(encoding="utf-8")
    assert "contains targetId" not in server_src
    assert 'cid is targetId or cid ends with (";-;" & targetId) or cid ends with (";+;" & targetId)' in server_src


