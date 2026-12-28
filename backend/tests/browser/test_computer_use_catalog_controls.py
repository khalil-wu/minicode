"""Reference 15 catalog controls through their actual settings/install routes."""
from types import SimpleNamespace

import pytest

from backend.plugins.manager import PluginManager
from backend.services import computer_use_settings
from backend.tests.browser.test_computer_use_plugin_controls import (
    PLUGIN_ID, action, control_scope, read, register_catalog,
)


@pytest.mark.asyncio
async def test_catalog_install_precedes_a_selected_runtime_and_uses_its_original_selection(control_scope):
    scope = control_scope
    scope.manager._config_path.write_text('{"servers":{}}')
    register_catalog(scope.root, include_cua=True)
    async with scope.client:
        catalog = await read(scope)
        assert catalog["provider_id"] is None and catalog["selection_id"]
        assert catalog["status"] == "not_configured" and not catalog["available"]
        assert catalog["navigation_visible"] and catalog["controls"][0]["can_install"]
        assert catalog["approved_apps"] is None and not catalog["capabilities"]["persistent_approvals"]
        installed = await scope.client.post("/api/settings/computer-use/controls/plugin",
            json=action(scope, catalog, "install"))
        assert installed.status_code == 200, installed.text
        actual = installed.json()
        assert actual["available"] and actual["provider_id"] == "minicode-win32"
        assert actual["selection_id"] != catalog["selection_id"]
        assert actual["controls"][0]["installed"] and actual["controls"][0]["enabled"]
        assert scope.manager.load_config()[0].plugin_id == PLUGIN_ID
        assert PluginManager().snapshot().plugins[0]["id"] == PLUGIN_ID
        stale = await scope.client.post("/api/settings/computer-use/controls/plugin",
            json=action(scope, catalog, "install"))
        assert stale.status_code == 409
    await scope.manager.stop_all()


@pytest.mark.asyncio
async def test_mac_catalog_stays_visible_without_promoting_an_explicit_windows_receiver(control_scope, monkeypatch):
    scope = control_scope
    monkeypatch.setattr(computer_use_settings, "os", SimpleNamespace(name="posix"))
    monkeypatch.setattr(computer_use_settings, "sys", SimpleNamespace(platform="darwin"))
    scope.manager._config_path.write_text('{"servers":{}}')
    register_catalog(scope.root, include_cua=True)
    async with scope.client:
        catalog = await read(scope)
        assert catalog["navigation_visible"] and catalog["provider_id"] is None
        assert catalog["controls"][0]["can_install"] and not catalog["available"]
        installed = await scope.client.post("/api/settings/computer-use/controls/plugin",
            json=action(scope, catalog, "install"))
        assert installed.status_code == 200, installed.text
        actual = installed.json()
        assert actual["provider_id"] == "minicode-win32" and not actual["available"]
        assert actual["status"] == "unsupported" and "Windows" in actual["reason"]
        assert actual["navigation_visible"] and actual["controls"][0]["installed"]
        assert actual["approved_apps"] is None
    await scope.manager.stop_all()
