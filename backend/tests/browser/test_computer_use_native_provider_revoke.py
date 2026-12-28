"""Native provider approvals through plugin selection, HTTP and the real store.

The MCP cases control the OS wire while retaining the production receiver and
approval store. The macOS probe case uses the packaged independent executable;
it does not request Accessibility or Screen Recording permissions.
"""
import json
import sys
from types import SimpleNamespace

import pytest

from backend.mcp import native_cua_macos as macos
from backend.mcp.cua_approval_store import NativeAppApprovalStore, native_approval_home
from backend.mcp.native_cua_runtime import MACOS_PROVIDER, NATIVE_PROVIDER
from backend.services import computer_use_settings
from backend.tests.browser.test_computer_use_plugin_controls import action, control_scope, read
from backend.tests.browser.test_native_cua_macos import mac_wire, REQUEST_OWNER
from backend.tests.browser.test_native_cua_runtime import native_companion, text


async def install_bundled_native(scope, monkeypatch):
    monkeypatch.setattr(computer_use_settings, "os", SimpleNamespace(name="posix"))
    monkeypatch.setattr(computer_use_settings, "sys", SimpleNamespace(platform="darwin"))
    scope.manager._config_path.write_text('{"servers":{}}', encoding="utf-8")
    catalog = await read(scope)
    assert catalog["provider_id"] is None
    assert catalog["controls"][0]["plugin_id"] == "computer-use@minicode-bundled"
    installed = await scope.client.post("/api/settings/computer-use/controls/plugin",
        json=action(scope, catalog, "install"))
    assert installed.status_code == 200, installed.text
    snapshot = installed.json()
    declaration = scope.manager.load_config()[0]
    assert declaration.plugin_id == "computer-use@minicode-bundled"
    assert declaration.env["MINICODE_CUA_PROVIDER"] == NATIVE_PROVIDER
    assert snapshot["provider_id"] == NATIVE_PROVIDER and snapshot["available"]
    return snapshot, declaration


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", [NATIVE_PROVIDER, MACOS_PROVIDER])
async def test_native_macos_provider_revoke_reaches_the_original_store_and_live_target(
        control_scope, tmp_path, monkeypatch, mac_wire, provider):
    scope = control_scope
    try:
        async with scope.client:
            _, declaration = await install_bundled_native(scope, monkeypatch)
            if provider == MACOS_PROVIDER:
                # An explicit receiving configuration is distinct from the
                # bundled platform-neutral declaration, with no provider alias.
                scope.manager._config_path.write_text(json.dumps({"servers": {"cua_repl": {
                    "transport": "stdio", "command": declaration.command,
                    "env": {**declaration.env, "MINICODE_CUA_PROVIDER": provider}}}}), encoding="utf-8")
            receiving = tmp_path / "actual-mcp-receiving"
            receiving.mkdir()
            async with native_companion(receiving, monkeypatch,
                    choice={"action": "accept", "content": {"persist": "always"}},
                    provider=provider, receiving_os="macos", receiver_source=mac_wire.source) as case:
                selected = await case.client.call_tool("js", {
                    "code": "var app=await cua.getApp({window_id:'11'}); await app.getState();"},
                    request_owner=REQUEST_OWNER)
                assert not selected.is_error, text(selected)
                assert len(case.approvals) == 1
                assert case.approvals[0]["_minicode_owner"] == REQUEST_OWNER
                store = NativeAppApprovalStore(native_approval_home())
                assert store.get("fixture.mac.editor")["bundle_id"] == "fixture.mac.editor"
                snapshot = await read(scope)
                assert snapshot["provider_id"] == provider
                assert snapshot["capabilities"]["revoke_app_approval"]
                assert snapshot["approved_apps"] == [{"app_id": "fixture.mac.editor",
                    "display_name": "Fixture Mac Editor", "icon_data_url": None}]
                body = {**scope.query, "provider_id": provider,
                    "selection_id": snapshot["selection_id"], "app_id": "fixture.mac.editor"}
                foreign = MACOS_PROVIDER if provider == NATIVE_PROVIDER else NATIVE_PROVIDER
                denied = await scope.client.post("/api/settings/computer-use/app-approvals/remove",
                    json={**body, "provider_id": foreign})
                assert denied.status_code == 409, denied.text
                unknown = await scope.client.post("/api/settings/computer-use/app-approvals/remove",
                    json={**body, "provider_id": "unknown-native"})
                assert unknown.status_code == 422, unknown.text
                assert store.get("fixture.mac.editor") is not None
                removed = await scope.client.post("/api/settings/computer-use/app-approvals/remove", json=body)
                assert removed.status_code == 200, removed.text
                assert removed.headers["cache-control"] == "no-store"
                assert removed.json()["provider_id"] == provider
                assert removed.json()["approved_apps"] == []
                assert store.get("fixture.mac.editor") is None
                revoked = await case.client.call_tool("js", {"code": "await app.getState();"},
                    request_owner=REQUEST_OWNER)
                assert revoked.is_error and "approval was revoked" in text(revoked)
    finally:
        await scope.manager.stop_all()


@pytest.mark.skipif(sys.platform != "darwin", reason="Actual independent macOS executable probe")
@pytest.mark.asyncio
async def test_bundled_native_revoke_uses_the_actual_mac_probe_and_independent_store(control_scope, monkeypatch):
    if not macos.native_macos_helper_path().is_file():
        pytest.skip("The packaged independent macOS helper must be built before the actual probe")
    scope = control_scope
    try:
        async with scope.client:
            snapshot, _ = await install_bundled_native(scope, monkeypatch)
            store = NativeAppApprovalStore(native_approval_home())
            # This isolated store record is test data, not a macOS app grant.
            store.grant({"app_id": "fixture.probe.record", "name": "Fixture Probe Record",
                "executable": "/isolated/fixture-probe", "bundle_id": "fixture.probe.record"})
            snapshot = await read(scope)
            assert snapshot["available"] and snapshot["provider_id"] == NATIVE_PROVIDER
            removed = await scope.client.post("/api/settings/computer-use/app-approvals/remove", json={
                **scope.query, "provider_id": snapshot["provider_id"], "selection_id": snapshot["selection_id"],
                "app_id": "fixture.probe.record"})
            assert removed.status_code == 200, removed.text
            assert removed.json()["approved_apps"] == [] and store.get("fixture.probe.record") is None
    finally:
        await scope.manager.stop_all()
