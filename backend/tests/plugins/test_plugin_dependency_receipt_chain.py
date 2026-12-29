import json

import pytest

from backend import config
from backend.commands import plugins as plugin_commands
from backend.plugins.policy import ManagedPluginPolicy
from backend.services import plugin_settings_service as plugins


@pytest.mark.asyncio
@pytest.mark.parametrize("dependency, satisfied", [
    ("base", True), ("base@local", True), ("base@local@^1", True), ("base@local@^2", False), ("missing", False),
])
async def test_install_receipt_uses_runtime_dependency_identity_and_version(tmp_path, monkeypatch, dependency, satisfied):
    monkeypatch.setattr(config, "STATE_ROOT", tmp_path / "state")
    monkeypatch.setattr(plugin_commands, "STATE_ROOT", tmp_path / "state")
    settings = tmp_path / "settings.json"
    settings.write_text("{}", encoding="utf-8")
    monkeypatch.setattr(plugins, "SETTINGS_FILE", settings)
    policy = ManagedPluginPolicy(enabled_plugins={}, strict_known_marketplaces=None,
        blocked_marketplaces=(), marketplace_requirements={})

    async def hook(**kwargs):
        return None

    async def install(name, dependencies):
        source = tmp_path / name
        (source / ".minicode-plugin").mkdir(parents=True)
        (source / ".minicode-plugin/plugin.json").write_text(json.dumps({
            "name": name, "version": "1.2.0", "dependencies": dependencies,
        }), encoding="utf-8")
        return await plugins.import_plugin_from_path(source, settings_file=settings,
            config_change_hook=hook, _policy=policy)

    await install("base", [])
    result = await install("dependent", [dependency])
    dependent = next(plugin for plugin in result["plugins"] if plugin["name"] == "dependent")
    assert dependent["enabled"] is satisfied
    assert bool(result["imported"].get("missing_dependencies")) is not satisfied
    assert bool([error for error in result["dependency_errors"] if error["required_by"] == "dependent@local"]) is not satisfied


@pytest.mark.asyncio
@pytest.mark.parametrize("version", ["1", "8f06b09", "stable", "2025-04-15"])
async def test_installed_store_revision_preserves_the_marketplace_in_the_receipt_and_after_reload(
    tmp_path, monkeypatch, version,
):
    state = tmp_path / "state"
    state.mkdir()
    monkeypatch.setattr(config, "STATE_ROOT", state)
    monkeypatch.setattr(plugin_commands, "STATE_ROOT", state)
    settings = state / "settings.json"
    settings.write_text("{}", encoding="utf-8")
    monkeypatch.setattr(plugins, "SETTINGS_FILE", settings)
    monkeypatch.setattr(plugins, "_load_settings_json", lambda: json.loads(settings.read_text(encoding="utf-8")))
    monkeypatch.setattr(plugins, "_write_settings_json", lambda data: settings.write_text(json.dumps(data), encoding="utf-8"))

    async def allow(**kwargs):
        assert kwargs["source"] == "plugins"

    source = tmp_path / "source"
    manifest = source / ".minicode-plugin" / "plugin.json"
    manifest.parent.mkdir(parents=True)
    manifest.write_text(json.dumps({"name": "demo", "version": version}), encoding="utf-8")
    installed = await plugins.import_plugin_from_path(
        source, marketplace="registered", settings_file=settings, config_change_hook=allow,
        _policy=ManagedPluginPolicy({}, None, (), {}),
    )
    (entry,) = installed["plugins"]
    assert entry["id"] == installed["imported"]["id"] == "demo@registered"
    assert entry["store_valid"] and entry["provenance"]["store"] == "versioned"
    assert entry["enabled"] and entry["active_version"] == version
    assert entry["source_descriptor"]["path"] == str(source.resolve())

    await plugins.import_plugin_from_path(
        source, marketplace="local", settings_file=settings, config_change_hook=allow,
        _policy=ManagedPluginPolicy({}, None, (), {}),
    )
    restriction = ManagedPluginPolicy({"demo@registered": False}, None, (), {})
    reloaded = plugins.get_plugin_snapshot(policy=restriction)
    assert {item["id"]: item["enabled"] for item in reloaded["plugins"]} == {
        "demo@registered": False,
        "demo@local": True,
    }


def test_unverified_hash_directory_cannot_claim_a_registered_marketplace(tmp_path, monkeypatch):
    root = tmp_path / "legacy"
    manifest = root / "registered" / "demo" / "8f06b09" / ".minicode-plugin" / "plugin.json"
    manifest.parent.mkdir(parents=True)
    manifest.write_text(json.dumps({"name": "demo", "version": "8f06b09"}), encoding="utf-8")
    config_data = {"plugins": {"demo@registered": {"enabled": True}}}
    monkeypatch.setattr(plugins, "_load_settings_json", lambda: config_data)

    (entry,) = plugins.get_plugin_snapshot([root])["plugins"]
    assert entry["id"] == "demo@local"
    assert entry["provenance"]["store"] == "legacy"
    assert not entry["enabled"]
