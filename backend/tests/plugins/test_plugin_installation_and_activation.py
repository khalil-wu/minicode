from __future__ import annotations

import json
import threading
import zipfile
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout
from unittest.mock import AsyncMock

import pytest

from backend.mcp.client import MCPToolDef
from backend.mcp.registry import MCPToolProxy
from backend.plugins import package as plugin_package, store as plugin_store
from backend.plugins.manager import MarketplaceRegistry
from backend.plugins.policy import ManagedPluginPolicy
from backend.services import plugin_settings_service


def test_plugin_server_identity_is_shared_by_instructions_and_mentions(monkeypatch):
    name = "plugin:demo@market:worker"
    from types import SimpleNamespace
    proxy = MCPToolProxy(name, MCPToolDef("act", "act"), SimpleNamespace(instructions="server instructions"))
    assert proxy.model_schema().namespace_description == "server instructions"
    monkeypatch.setattr(plugin_settings_service, "get_plugin_snapshot", lambda **kwargs: {"plugins": [
        {"id": "demo@market", "name": "demo", "marketplace": "market", "enabled": True, "mcp_server_names": ["worker"]}
    ]})
    result = plugin_settings_service.resolve_enabled_plugin_mentions([{"path": "plugin://demo@market"}], connected_mcp_servers=[name])
    assert result[0]["mcp_server_names"] == [name]


def make_plugin(root, name="demo", version="1.0.0"):
    (root / ".minicode-plugin").mkdir(parents=True)
    (root / ".minicode-plugin/plugin.json").write_text(json.dumps({"name": name, "version": version, "mcp_servers": {"worker": {"transport": "stdio", "command": "node", "args": ["dist/index.js"]}}}), encoding="utf-8")
    (root / "dist").mkdir()
    (root / "dist/index.js").write_text("console.log('runtime')", encoding="utf-8")


def test_packaged_plugin_contains_its_runtime_entrypoint(tmp_path, monkeypatch):
    source = tmp_path / "source"
    make_plugin(source)
    monkeypatch.setattr(plugin_package, "feature_enabled", lambda *args: True)
    result = plugin_package.package_plugin_directory(source, tmp_path / "packages")
    with zipfile.ZipFile(result["package"]["path"]) as archive:
        assert "dist/index.js" in archive.namelist()


@pytest.mark.asyncio
async def test_canonical_plugin_activation_rolls_back_when_enablement_fails(tmp_path, monkeypatch):
    policy = ManagedPluginPolicy({}, None, (), {})
    old = tmp_path / "old"
    new = tmp_path / "new"
    make_plugin(old, version="1.0.0")
    make_plugin(new, version="2.0.0")
    store = plugin_store.PluginStore(tmp_path / "store")
    store.materialize(old, name="demo", version="1.0.0")
    monkeypatch.setattr(plugin_settings_service, "plugin_install_root", lambda: tmp_path / "installed")
    original_init = plugin_store.PluginStore.__init__
    monkeypatch.setattr(plugin_store.PluginStore, "__init__", lambda self, root=None, **kwargs: original_init(self, root or tmp_path / "store", **kwargs))
    def fail(_mutator): raise OSError("settings publication failed")
    monkeypatch.setattr(plugin_settings_service, "_update_settings_json", fail)
    with pytest.raises(OSError, match="settings publication failed"):
        await plugin_settings_service.import_plugin_from_path(new, overwrite=True, settings_file=tmp_path / "settings.json", config_change_hook=AsyncMock(return_value=None), _policy=policy)
    assert store.active("demo@local").version == "1.0.0"
    assert not store.version_path("local", "demo", "2.0.0").exists()
    assert not (tmp_path / "installed/demo").exists()


@pytest.mark.asyncio
async def test_marketplace_manifest_identity_is_checked_before_mutation(tmp_path, monkeypatch):
    source = tmp_path / "source"
    make_plugin(source, "actual")
    hook = AsyncMock()
    with pytest.raises(ValueError, match="does not match requested"):
        await plugin_settings_service.import_plugin_from_path(source, settings_file=tmp_path / "settings.json", config_change_hook=hook,
            _policy=ManagedPluginPolicy({}, None, (), {}), _expected_plugin_id="requested@local")
    hook.assert_not_awaited()


def test_concurrent_marketplace_reconcile_cannot_destroy_activation_rollback(tmp_path, monkeypatch):
    registry = MarketplaceRegistry(tmp_path / "marketplaces.json")
    observer = MarketplaceRegistry(registry.path)
    archive = tmp_path / "market.zip"
    def bundle(value):
        with zipfile.ZipFile(archive, "w") as output:
            output.writestr(".minicode-plugin/marketplace.json", json.dumps({"name": "market", "plugins": []}))
            output.writestr("value", value)
    policy = ManagedPluginPolicy({}, None, (), {})
    bundle("old")
    registry.add("market", {"source": "file", "path": str(archive)}, policy=policy)
    registry.refresh("market", policy=policy)
    bundle("new")
    entered = threading.Event()
    release = threading.Event()
    def fail_commit(records):
        entered.set()
        assert release.wait(5)
        raise OSError("registry commit failed")
    monkeypatch.setattr(registry, "_write", fail_commit)
    with ThreadPoolExecutor(2) as workers:
        refresh = workers.submit(registry.refresh, "market", policy=policy)
        assert entered.wait(5)
        reconcile = workers.submit(observer.reconcile, policy=policy)
        try:
            with pytest.raises(FutureTimeout):
                reconcile.result(timeout=0.2)
        finally:
            release.set()
        with pytest.raises(OSError, match="registry commit failed"):
            refresh.result(timeout=5)
        assert reconcile.result(timeout=5)["ok"]
    assert (registry._materialized_root("market") / "value").read_text() == "old"
