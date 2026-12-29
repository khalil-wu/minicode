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


def test_routes_catalog_and_open_viewer_app(monkeypatch, tmp_path):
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
            "arguments": {"path": str(tmp_path / "report.csv")},
        },
    )
    assert open_res.status_code == 200
    receipt = open_res.json()
    assert receipt["server"] == "sheet-alpha"
    assert receipt["tool"] == "open_sheet"
    assert receipt["resourceUri"] == "ui://sheet-alpha/viewer.html"
    assert receipt["id"] in runtime.invocations
    client_stub.call_tool.assert_awaited_once_with("open_sheet", {"path": str(tmp_path / "report.csv")})

    disabled_res = http.post(
        "/api/mcp/apps/viewer/open",
        json={
            "conversation_id": "conv-1",
            "server": "disabled-server",
            "tool": "open_sheet",
            "resource_uri": "ui://disabled/viewer.html",
            "arguments": {"path": str(tmp_path / "report.csv")},
        },
    )
    assert disabled_res.status_code == 410


@pytest.fixture
def viewer_owners(tmp_path, monkeypatch):
    from backend.bootstrap.app import AppBootstrap
    from backend.config import AppConfig, LLMSettings
    from backend.conversations.repository import ConversationRepository

    repo = ConversationRepository(tmp_path / "conversations")
    bootstrap = AppBootstrap(
        build_tool_registry=lambda *args, **kwargs: None,
        create_session_llm=lambda **kwargs: None,
        ws_manager=SimpleNamespace(conversation_repo=repo),
        on_mcp_status_change=AsyncMock(),
    )
    bootstrap.config = AppConfig(llm=LLMSettings(api_key=""))
    monkeypatch.setattr(_state, "bootstrap", bootstrap)
    project = tmp_path / "project"
    first, second, pending = (project / name for name in ("first", "second", "pending"))
    for path in (first, second, pending):
        path.mkdir(parents=True)
    clients = {}
    for path, label in ((first, "first"), (second, "second"), (None, "global")):
        client = _FakeClient()
        clients[label] = client
        tool = _FakeTool(name="open_sheet", title=label, meta={
            "ui": {"resourceUri": "ui://sheet/viewer.html"},
            "openai/ui": {"entrypoints": [{"type": "file", "extensions": [".csv"]}]},
        })
        manager = _FakeManager(
            {"sheet": [tool]}, {"sheet": _FakeServerConfig("sheet", plugin_id=label)}, {"sheet": client},
        )
        manager.workspace_root = path
        bootstrap._mcp_managers[bootstrap._mcp_workspace_key(path)] = manager
    bootstrap.mcp_manager = bootstrap.get_mcp_manager_for_workspace(second)
    app = FastAPI()
    app.include_router(mcp_apps_router)
    with TestClient(app) as http:
        try:
            yield SimpleNamespace(
                http=http, repo=repo, bootstrap=bootstrap, clients=clients,
                first=first, second=second, pending=pending, project=project,
            )
        finally:
            http.portal.call(bootstrap.mcp_apps.aclose)


def test_viewer_catalog_does_not_borrow_another_workspace(viewer_owners):
    env = viewer_owners

    def catalog(root):
        params = {} if root is None else {"workspace_root": str(root)}
        response = env.http.get("/api/settings/file-type-handlers/catalog", params=params)
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        return [item["pluginId"] for item in response.json()["fileViewers"]]

    assert catalog(env.first) == ["first"]
    assert catalog(env.second) == ["second"]
    assert catalog(env.pending) == []
    assert catalog("") == catalog(None) == ["global"]
    env.bootstrap._mcp_managers[env.bootstrap._mcp_workspace_key(env.first)] = env.bootstrap.mcp_manager
    assert catalog(env.first) == []
    env.second.rmdir()
    assert catalog(env.second) == []


def test_viewer_open_resolves_execution_owner_before_selecting_tools(viewer_owners):
    env = viewer_owners
    conversation = env.repo.create_conversation(
        workspace_root=str(env.project), execution_cwd=str(env.first),
        context_snapshot={"app_server_policy": {"sandbox_mode": "read-only"}},
    )
    pending = env.repo.create_conversation(workspace_root=str(env.pending))
    request = {
        "conversation_id": conversation.id,
        "server": "sheet",
        "tool": "open_sheet",
        "resource_uri": "ui://sheet/viewer.html",
        "arguments": {},
    }

    def open_viewer(**overrides):
        return env.http.post("/api/mcp/apps/viewer/open", json={**request, **overrides})

    opened = open_viewer()
    assert opened.status_code == 200, opened.text
    assert opened.json()["readOnly"] is True
    env.clients["second"].call_tool.assert_not_awaited()
    env.clients["first"].call_tool.assert_awaited_once_with("open_sheet", {})
    assert open_viewer(workspace_root=str(env.first)).status_code == 200
    for other in (env.second, env.project, env.pending):
        mismatch = open_viewer(workspace_root=str(other))
        assert mismatch.status_code == 403
        assert mismatch.json()["detail"]["code"] == "workspace_mismatch"
    unavailable = open_viewer(conversation_id=pending.id, workspace_root=str(env.pending))
    assert unavailable.status_code == 503
    assert unavailable.json()["detail"]["code"] == "source_unavailable"
    assert open_viewer(conversation_id="conv_ffffffffffff").status_code == 404
    env.repo.set_archived(conversation.id, True)
    assert open_viewer().status_code == 409
    assert env.clients["first"].call_tool.await_count == 2
    env.clients["second"].call_tool.assert_not_awaited()
    env.clients["global"].call_tool.assert_not_awaited()
    assert len(env.bootstrap.mcp_apps.invocations) == 2


def test_viewer_projectless_and_concurrent_requests_keep_their_own_policy(viewer_owners, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    env = viewer_owners
    unbound = env.repo.create_conversation()
    first = env.repo.create_conversation(
        workspace_root=str(env.first), context_snapshot={"app_server_policy": {"sandbox_mode": "read-only"}},
    )
    plan = env.repo.create_conversation(workspace_root=str(env.first), permission_mode="plan")
    second = env.repo.create_conversation(workspace_root=str(env.second))
    denied = env.repo.create_conversation(workspace_root=str(env.first), permission_deny_rules=["mcp__sheet__open_sheet"])

    def open_viewer(conversation, **overrides):
        return env.http.post("/api/mcp/apps/viewer/open", json={
            "conversation_id": conversation.id,
            "server": "sheet",
            "tool": "open_sheet",
            "resource_uri": "ui://sheet/viewer.html",
            "arguments": {},
            **overrides,
        })

    assert open_viewer(unbound, workspace_root=str(env.second)).status_code == 403
    with ThreadPoolExecutor(max_workers=3) as pool:
        responses = list(pool.map(open_viewer, (unbound, first, second)))
    assert [response.status_code for response in responses] == [200, 200, 200]
    assert [(response.json()["title"], response.json()["readOnly"]) for response in responses] == [
        ("global", False), ("first", True), ("second", False),
    ]
    for restricted in (denied, plan):
        blocked = open_viewer(restricted)
        assert blocked.status_code == 403
        assert blocked.json()["detail"]["code"] == "permission_denied"

    monkeypatch.setattr(env.bootstrap.mcp_apps, "_repository_resolver", lambda _id: None)
    assert open_viewer(first).status_code == 503
    for client in env.clients.values():
        client.call_tool.assert_awaited_once_with("open_sheet", {})
    assert len(env.bootstrap.mcp_apps.invocations) == 3


@pytest.mark.parametrize(("change", "expected"), [
    ("ready", 200), ("archive", 409), ("replace", 503), ("disable", 410), ("declaration", 409),
])
def test_viewer_revalidates_its_owner_and_declaration_after_lazy_start(viewer_owners, change, expected):
    env = viewer_owners
    conversation = env.repo.create_conversation(workspace_root=str(env.first))
    manager = env.bootstrap.get_mcp_manager_for_workspace(env.first)
    client = manager._clients.pop("sheet")

    async def prepare(name):
        manager._clients[name] = client
        if change == "archive":
            env.repo.set_archived(conversation.id, True)
        elif change == "replace":
            replacement = _FakeManager(manager._tools, manager._configs, manager._clients)
            replacement.workspace_root = env.first
            env.bootstrap._mcp_managers[env.bootstrap._mcp_workspace_key(env.first)] = replacement
        elif change == "disable":
            manager._configs[name].enabled = False
        elif change == "declaration":
            manager._tools[name][0].meta["ui"]["resourceUri"] = "ui://sheet/other.html"

    manager.prepare_server_call = AsyncMock(side_effect=prepare)
    response = env.http.post("/api/mcp/apps/viewer/open", json={
        "conversation_id": conversation.id,
        "server": "sheet",
        "tool": "open_sheet",
        "resource_uri": "ui://sheet/viewer.html",
    })
    assert response.status_code == expected, response.text
    manager.prepare_server_call.assert_awaited_once_with("sheet")
    if change == "ready":
        client.call_tool.assert_awaited_once_with("open_sheet", {})
    else:
        client.call_tool.assert_not_awaited()
        assert not env.bootstrap.mcp_apps.invocations
