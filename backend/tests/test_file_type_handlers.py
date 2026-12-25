from __future__ import annotations

from dataclasses import dataclass, field
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api import _state
from backend.api.routes_mcp_apps import router as mcp_apps_router
from backend.mcp.app_runtime import MCPAppRuntime
from backend.mcp.viewer_catalog import discover_plugin_viewers, extract_tool_entrypoints


@dataclass
class _FakeTool:
    name: str
    title: str | None = None
    description: str = ""
    input_schema: dict = field(default_factory=dict)
    meta: dict = field(default_factory=dict)
    icons: list[dict] = field(default_factory=list)


@dataclass
class _FakeServerConfig:
    name: str
    enabled: bool = True
    plugin_id: str | None = None
    source: str = ""
    display_name: str | None = None


class _FakeLease:
    async def aclose(self) -> None:
        return None


class _FakeClient:
    def __init__(self, server_info: dict | None = None, call_result: object | None = None):
        self._info = server_info or {}
        self.call_tool = AsyncMock(
            return_value=call_result
            or SimpleNamespace(
                content=[{"type": "text", "text": "rendered"}],
                is_error=False,
                structured_content={"ok": True},
                meta={},
                wire_result=None,
            )
        )

    def server_info(self):
        return self._info

    def acquire_app_lease(self):
        return _FakeLease()


class _FakeManager:
    def __init__(self, tools_by_server, configs, clients=None):
        self._tools = tools_by_server
        self._configs = configs
        self._clients = clients or {}
        self.environment_runtime = None

    def get_all_tools(self):
        return self._tools

    def get_server_config(self, server_name: str):
        return self._configs.get(server_name)

    def get_client(self, server_name: str):
        return self._clients.get(server_name)


def test_extract_tool_entrypoints_normalizes_extensions_and_filters_patterns():
    exts, patterns = extract_tool_entrypoints({
        "openai/ui": {
            "entrypoints": [
                {"type": "file", "extensions": [".CSV", "  .tar.gz ", "csv", ""]},
                {"type": "deepLink", "patterns": ["https://owned.invalid/*", "ftp://bad.invalid/*", "http://local.test/*"]},
            ]
        }
    })
    assert exts == ["csv", "tar.gz"]
    assert patterns == ["https://owned.invalid/*", "http://local.test/*"]


def test_discover_plugin_viewers_separates_file_and_url_viewers_and_respects_enabled():
    manager = _FakeManager(
        tools_by_server={
            "sheet-alpha": [
                _FakeTool(
                    name="open_sheet",
                    title="Sheet Alpha",
                    icons=[{"src": "data:tool", "theme": "dark", "sizes": ["32x32"]}],
                    meta={
                        "ui": {"resourceUri": "ui://sheet-alpha/viewer.html"},
                        "openai/ui": {
                            "entrypoints": [{"type": "file", "extensions": [".csv", "tsv"]}]
                        },
                    },
                ),
                _FakeTool(
                    name="plain_tool",
                    title="Plain",
                    meta={"openai/ui": {"entrypoints": [{"type": "file", "extensions": [".csv"]}]}},
                ),
            ],
            "owned-app": [
                _FakeTool(
                    name="open_url",
                    title="Owned Link Viewer",
                    meta={
                        "ui/resourceUri": "ui://owned-app/index.html",
                        "openai/ui": {
                            "entrypoints": [{"type": "deepLink", "patterns": ["https://owned.invalid/*"]}]
                        },
                    },
                )
            ],
            "disabled-plugin": [
                _FakeTool(
                    name="open_csv",
                    title="Disabled Viewer",
                    meta={
                        "ui": {"resourceUri": "ui://disabled/viewer.html"},
                        "openai/ui": {"entrypoints": [{"type": "file", "extensions": [".csv"]}]},
                    },
                )
            ],
            "non-plugin-server": [
                _FakeTool(
                    name="raw_file_tool",
                    title="Raw",
                    meta={
                        "ui": {"resourceUri": "ui://raw/viewer.html"},
                        "openai/ui": {"entrypoints": [{"type": "file", "extensions": [".csv"]}]},
                    },
                )
            ],
        },
        configs={
            "sheet-alpha": _FakeServerConfig(name="sheet-alpha", enabled=True, plugin_id="plugin.sheet-alpha"),
            "owned-app": _FakeServerConfig(name="owned-app", enabled=True, plugin_id="plugin.owned-app"),
            "disabled-plugin": _FakeServerConfig(name="disabled-plugin", enabled=False, plugin_id="plugin.disabled"),
            "non-plugin-server": _FakeServerConfig(name="non-plugin-server", enabled=True, plugin_id=None),
        },
        clients={
            "sheet-alpha": _FakeClient(server_info={"icons": [{"src": "data:server", "theme": "light"}]}),
            "owned-app": _FakeClient(server_info={"title": "Owned App"}),
        },
    )

    payload = discover_plugin_viewers(manager, host_id="ssh:remote-1")
    assert payload["hostId"] == "ssh:remote-1"
    assert len(payload["fileViewers"]) == 1
    assert payload["fileViewers"][0]["server"] == "sheet-alpha"
    assert payload["fileViewers"][0]["pluginId"] == "plugin.sheet-alpha"
    assert payload["fileViewers"][0]["extensions"] == ["csv", "tsv"]
    assert payload["fileViewers"][0]["resourceUri"] == "ui://sheet-alpha/viewer.html"

    viewer = payload["fileViewers"][0]
    assert viewer["tool"]["icons"] == [{"src": "data:tool", "theme": "dark", "sizes": ["32x32"]}]
    assert viewer["serverIcons"] == [{"src": "data:server", "theme": "light"}]
    assert len(payload["urlViewers"]) == 1
    assert payload["urlViewers"][0]["serverKey"] == '["owned-app"]'
    assert payload["urlViewers"][0]["serverTitle"] == "Owned App"
    assert payload["urlViewers"][0]["patterns"] == ["https://owned.invalid/*"]


def test_routes_catalog_and_open_viewer_app(monkeypatch):
    client_stub = _FakeClient(server_info={"title": "Sheet Alpha"})
    manager = _FakeManager(
        tools_by_server={
            "sheet-alpha": [
                _FakeTool(
                    name="open_sheet",
                    title="Sheet Alpha",
                    meta={
                        "ui": {"resourceUri": "ui://sheet-alpha/viewer.html"},
                        "openai/ui": {"entrypoints": [{"type": "file", "extensions": [".csv"]}]},
                    },
                )
            ],
            "disabled-server": [
                _FakeTool(
                    name="open_sheet",
                    title="Disabled",
                    meta={
                        "ui": {"resourceUri": "ui://disabled/viewer.html"},
                        "openai/ui": {"entrypoints": [{"type": "file", "extensions": [".csv"]}]},
                    },
                )
            ],
        },
        configs={
            "sheet-alpha": _FakeServerConfig(name="sheet-alpha", enabled=True, plugin_id="plugin.sheet-alpha"),
            "disabled-server": _FakeServerConfig(name="disabled-server", enabled=False, plugin_id="plugin.disabled"),
        },
        clients={"sheet-alpha": client_stub},
    )
    runtime = MCPAppRuntime()
    monkeypatch.setattr(_state, "bootstrap", SimpleNamespace(mcp_manager=manager, mcp_apps=runtime))

    app = FastAPI()
    app.include_router(mcp_apps_router)
    http = TestClient(app)

    cat_res = http.get("/api/settings/file-type-handlers/catalog", params={"host_id": "local"})
    assert cat_res.status_code == 200
    assert cat_res.headers["cache-control"] == "no-store"
    body = cat_res.json()
    assert body["hostId"] == "local"
    assert len(body["fileViewers"]) == 1

    open_res = http.post(
        "/api/mcp/apps/viewer/open",
        json={
            "conversation_id": "conv-1",
            "server": "sheet-alpha",
            "tool": "open_sheet",
            "resource_uri": "ui://sheet-alpha/viewer.html",
            "arguments": {"path": "/tmp/report.csv"},
        },
    )
    assert open_res.status_code == 200
    receipt = open_res.json()
    assert receipt["server"] == "sheet-alpha"
    assert receipt["tool"] == "open_sheet"
    assert receipt["resourceUri"] == "ui://sheet-alpha/viewer.html"
    assert receipt["id"] in runtime.invocations
    client_stub.call_tool.assert_awaited_once_with("open_sheet", {"path": "/tmp/report.csv"})

    disabled_res = http.post(
        "/api/mcp/apps/viewer/open",
        json={
            "conversation_id": "conv-1",
            "server": "disabled-server",
            "tool": "open_sheet",
            "resource_uri": "ui://disabled/viewer.html",
            "arguments": {"path": "/tmp/report.csv"},
        },
    )
    assert disabled_res.status_code == 410
