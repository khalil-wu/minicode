"""Real SDK OAuth: URL receipt, persisted-token notification and MCP echo."""
from __future__ import annotations

import asyncio
import json
import os
import time
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit
from unittest.mock import AsyncMock

import httpx
import pytest

from backend.mcp.manager import MCPServerConfig, MCPServerManager, ServerStatus
from backend.mcp.oauth import OAuthTokens
from backend.tests.fixtures.mcp_oauth_peer import running_peer
from backend.tests.mcp.test_mcp_boundary_runtime import _CommandSession, _actual_config
from backend.ws.handlers.mcp import handle_mcp_oauth_login


@pytest.fixture(autouse=True)
def isolated_credentials(monkeypatch):
    values = {}
    monkeypatch.setattr("keyring.get_keyring", lambda: SimpleNamespace())
    monkeypatch.setattr("keyring.get_password", lambda service, name: values.get((service, name)))
    monkeypatch.setattr("keyring.set_password", lambda service, name, value: values.__setitem__((service, name), value))
    monkeypatch.setattr("keyring.delete_password", lambda service, name: values.pop((service, name), None))
    return values


def receiving_manager(tmp_path, monkeypatch, peer, *, completed=None):
    name = "local-oauth"
    config = MCPServerConfig(name, source="user", transport="http", url=f"{peer.base_url}/mcp", headers={"X-Ref18": "actual-header"})
    path = _actual_config(tmp_path, monkeypatch, {"servers": {
        name: {"transport": "http", "url": config.url, "headers": config.headers},
    }})
    manager = MCPServerManager(config_path=path, workspace_root=tmp_path, runtime_configs=(config,),
        managed_settings_dir=tmp_path / "managed", requirements_path=tmp_path / "requirements.toml",
        on_oauth_login_completed=completed)
    return manager, config, path


async def open_authorization(url):
    async with httpx.AsyncClient(follow_redirects=True) as browser:
        return await browser.get(url)


@pytest.mark.asyncio
async def test_real_sdk_returns_url_before_callback_then_notifies_persisted_tokens_and_echoes(tmp_path, monkeypatch):
    notifications = []
    async def completed(payload):
        notifications.append(payload)
    async with running_peer(tmp_path / "http") as (peer, _server_task):
        manager, config, path = receiving_manager(tmp_path, monkeypatch, peer, completed=completed)
        original, modified_at = path.read_bytes(), path.stat().st_mtime_ns
        try:
            await manager.start_server(config)
            assert manager.get_all_status()[0]["auth_status"] == "not_logged_in"
            storage = manager._token_store.for_server(config.url).sdk_storage(config.name)
            startup_client = await storage.get_client_info()
            assert not any(row["event"] == "oauth.authorize" for row in peer.events)
            session = _CommandSession(manager)
            assert await asyncio.wait_for(handle_mcp_oauth_login(session, {"name": config.name}), 5) is True
            receipt = session.events[-1]
            assert receipt["command"] == "mcp.oauth.login" and receipt["level"] == "info"
            url, login_id = receipt["data"]["authorization_url"], receipt["data"]["login_id"]
            assert url.startswith(f"{peer.base_url}/authorize?") and login_id
            authorization = parse_qs(urlsplit(url).query)
            assert authorization["client_id"][0] != startup_client.client_id
            assert await storage.get_client_info() == startup_client
            attempt = manager._oauth_login_attempts[config.name]
            assert not attempt.task.done() and not attempt.completion.done()
            assert notifications == [] and session.payloads == []
            assert not any(row["event"] == "oauth.token" for row in peer.events)
            response = await open_authorization(url)
            assert response.status_code == 200
            result = await asyncio.wait_for(attempt.completion, 5)
            assert result == {"name": config.name, "login_id": login_id, "success": True, "error": None}
            assert notifications == [result]
            stored = await storage.get_tokens()
            assert stored.access_token in peer.access
            authenticated_client = await storage.get_client_info()
            assert authenticated_client.client_id == authorization["client_id"][0]
            assert [str(uri) for uri in authenticated_client.redirect_uris] == authorization["redirect_uri"]
            await asyncio.wait_for(attempt.task, 5)
            assert manager.get_all_status()[0]["auth_status"] == "oauth"
            assert manager._servers[config.name].status is ServerStatus.CONNECTED
            echo = await manager.get_client(config.name).call_tool("local_echo", {"value": "actual-producer-echo"})
            assert echo.is_error is False
            assert json.loads(echo.content[0]["text"]) == {"echo": "actual-producer-echo", "pid": os.getpid()}
            assert any(row["event"] == "tools.call" and row["value"] == "actual-producer-echo" for row in peer.events)
            assert any(row["event"] == "http" and row["path"] == "/mcp" and row["status"] == 401 for row in peer.events)
            assert any(row["event"] == "http" and row["path"] == "/mcp" and row["status"] == 200
                and row["bearer"] and row["test_header"] == "actual-header" for row in peer.events)
            assert path.read_bytes() == original and path.stat().st_mtime_ns == modified_at
        finally:
            await manager.stop_all()
        assert manager._oauth_login_attempts == {} and manager._oauth_completion_tasks == set()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["authorization_denied", "token_rejected"])
async def test_real_sdk_completion_reports_the_actual_authorization_or_token_failure(tmp_path, monkeypatch, failure):
    notifications = []
    async def completed(payload):
        notifications.append(payload)
    async with running_peer(tmp_path / "http", authorization="deny" if failure == "authorization_denied" else "auto",
            fail_token=failure == "token_rejected") as (peer, _server_task):
        manager, config, path = receiving_manager(tmp_path, monkeypatch, peer, completed=completed)
        original = path.read_bytes()
        try:
            await manager.start_server(config)
            storage = manager._token_store.for_server(config.url).sdk_storage(config.name)
            original_client = await storage.get_client_info()
            login = await asyncio.wait_for(manager.oauth_login(config.name), 5)
            assert not login._runtime.done() and notifications == []
            response = await open_authorization(login.authorization_url)
            assert response.status_code == (400 if failure == "authorization_denied" else 200)
            result = await asyncio.wait_for(login.wait(), 5)
            assert result["login_id"] == login.login_id and result["success"] is False
            assert "Local MCP fixture" in result["error"] and notifications == [result]
            assert not any(row["event"] == "oauth.token" for row in peer.events)
            assert await manager._token_store.for_server(config.url).sdk_storage(config.name).get_tokens() is None
            assert await storage.get_client_info() == original_client
            assert manager._servers[config.name].status is ServerStatus.ERROR
            assert "Local MCP fixture" in manager._servers[config.name].last_error
            assert path.read_bytes() == original
        finally:
            await manager.stop_all()


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy_header", [False, True])
async def test_explicit_sdk_login_produces_a_new_url_and_preserves_old_tokens_if_exchange_fails(tmp_path, monkeypatch, legacy_header):
    async with running_peer(tmp_path / "http") as (peer, _server_task):
        manager, config, _path = receiving_manager(tmp_path, monkeypatch, peer)
        try:
            await manager.start_server(config)
            first = await asyncio.wait_for(manager.oauth_login(config.name), 5)
            await open_authorization(first.authorization_url)
            assert (await first.wait())["success"] is True
            await first._runtime
            storage = manager._token_store.for_server(config.url).sdk_storage(config.name)
            original = await storage.get_tokens()
            original_client = await storage.get_client_info()
            legacy_store = manager._token_store.for_server(config.url)
            if legacy_header:
                legacy_store.set(config.name, OAuthTokens(original.access_token, original.refresh_token, time.time() + 3600))
            peer.fail_token = True
            second = await asyncio.wait_for(manager.oauth_login(config.name), 5)
            assert first.login_id != second.login_id and first.authorization_url != second.authorization_url
            assert parse_qs(urlsplit(second.authorization_url).query)["client_id"][0] != original_client.client_id
            assert not second._runtime.done()
            assert (await storage.get_tokens()).access_token == original.access_token
            assert await storage.get_client_info() == original_client
            if legacy_header:
                assert legacy_store.get(config.name).access_token == original.access_token
            await open_authorization(second.authorization_url)
            result = await asyncio.wait_for(second.wait(), 5)
            assert result["success"] is False and "Local MCP fixture rejected" in result["error"]
            assert (await storage.get_tokens()).access_token == original.access_token
            assert await storage.get_client_info() == original_client
            if legacy_header:
                assert legacy_store.get(config.name).access_token == original.access_token
            assert sum(row["event"] == "oauth.authorize" for row in peer.events) == 2
            assert sum(row["event"] == "oauth.token" for row in peer.events) == 1
        finally:
            await manager.stop_all()


@pytest.mark.asyncio
async def test_sdk_grant_commit_failure_reports_completion_and_rolls_back_the_old_client_and_tokens(tmp_path, monkeypatch, isolated_credentials):
    async with running_peer(tmp_path / "http") as (peer, _server_task):
        manager, config, path = receiving_manager(tmp_path, monkeypatch, peer)
        original_config = path.read_bytes()
        try:
            await manager.start_server(config)
            first = await asyncio.wait_for(manager.oauth_login(config.name), 5)
            await open_authorization(first.authorization_url)
            assert (await asyncio.wait_for(first.wait(), 5))["success"] is True
            await asyncio.wait_for(first._runtime, 5)
            storage = manager._token_store.for_server(config.url).sdk_storage(config.name)
            original_tokens, original_client = await storage.get_tokens(), await storage.get_client_info()
            reject_next_client = [True]
            def write_credential(service, name, value):
                if name == f"{config.name}:client" and reject_next_client[0]:
                    reject_next_client[0] = False
                    raise RuntimeError("Local MCP credential client write rejected")
                isolated_credentials[service, name] = value
            monkeypatch.setattr("keyring.set_password", write_credential)
            second = await asyncio.wait_for(manager.oauth_login(config.name), 5)
            response = await open_authorization(second.authorization_url)
            assert response.status_code == 200
            result = await asyncio.wait_for(second.wait(), 5)
            assert result["success"] is False and "Local MCP credential client write rejected" in result["error"]
            assert await storage.get_tokens() == original_tokens
            assert await storage.get_client_info() == original_client
            assert sum(row["event"] == "oauth.token" for row in peer.events) == 2
            assert path.read_bytes() == original_config
        finally:
            await manager.stop_all()


@pytest.mark.asyncio
async def test_sdk_login_waits_for_consent_beyond_the_normal_rpc_timeout(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.mcp.manager.MCP_REQUEST_TIMEOUT_SECONDS", 1.0)
    async with running_peer(tmp_path / "http") as (peer, _server_task):
        manager, config, _path = receiving_manager(tmp_path, monkeypatch, peer)
        try:
            await manager.start_server(config)
            login = await asyncio.wait_for(manager.oauth_login(config.name), 5)
            await asyncio.sleep(1.25)
            assert not login._runtime.done() and not login._completion.done()
            response = await open_authorization(login.authorization_url)
            assert response.status_code == 200
            assert (await asyncio.wait_for(login.wait(), 5))["success"] is True
            await asyncio.wait_for(login._runtime, 5)
            client = manager.get_client(config.name)
            assert client._session._default_read_timeout_seconds == 1.0
            assert (await client._session.list_tools()).tools[0].name == "local_echo"
        finally:
            await manager.stop_all()


@pytest.mark.asyncio
async def test_plain_http_login_returns_an_actual_start_error_without_a_url_or_completion(tmp_path, monkeypatch):
    notifications = []
    async def completed(payload):
        notifications.append(payload)
    async with running_peer(tmp_path / "http", mode="plain") as (peer, _server_task):
        manager, config, path = receiving_manager(tmp_path, monkeypatch, peer, completed=completed)
        original = path.read_bytes()
        try:
            await manager.start_server(config)
            assert manager.get_all_status()[0]["auth_status"] == "unsupported"
            session = _CommandSession(manager)
            assert await asyncio.wait_for(handle_mcp_oauth_login(session, {"name": config.name}), 5) is True
            receipt = session.events[-1]
            assert receipt["command"] == "mcp.oauth.login" and receipt["level"] == "error"
            assert "did not produce an authorization URL" in receipt["message"]
            assert "authorization_url" not in receipt.get("data", {}) and notifications == []
            assert manager._servers[config.name].status is ServerStatus.CONNECTED
            assert not any(row["event"].startswith("oauth.") for row in peer.events)
            assert path.read_bytes() == original
        finally:
            await manager.stop_all()


@pytest.mark.asyncio
async def test_real_status_broadcast_preserves_the_saved_url_during_sdk_authorization(tmp_path, monkeypatch):
    from backend.api import _state
    from backend.main import _broadcast_mcp_status_change

    async with running_peer(tmp_path / "http") as (peer, _server_task):
        manager, config, path = receiving_manager(tmp_path, monkeypatch, peer)
        data = json.loads(path.read_text())
        literal_url = f"  {config.url}\t "
        data["servers"][config.name]["url"] = literal_url
        path.write_text(json.dumps(data))
        original, modified_at = path.read_bytes(), path.stat().st_mtime_ns
        session = _CommandSession(manager)
        session.is_connected = True
        monkeypatch.setattr(_state, "ws_manager", SimpleNamespace(iter_sessions=lambda: (session,)))
        async def status_changed(name, status):
            await _broadcast_mcp_status_change(name, status, manager)
        manager._on_status_change = status_changed
        try:
            await manager.start_server(config)
            login = await asyncio.wait_for(manager.oauth_login(config.name), 5)
            await open_authorization(login.authorization_url)
            assert (await asyncio.wait_for(login.wait(), 5))["success"] is True
            await asyncio.wait_for(login._runtime, 5)
            projections = [row for row in session.payloads if row["type"] == "mcp_status"]
            assert projections and projections[-1]["servers"][0]["auth_status"] == "oauth"
            assert all(row["servers"][0]["url"] == literal_url for row in projections)
            assert all(row["conversation_id"] == "owner" and row["workspace_root"] == str(tmp_path) for row in projections)
            assert any(row["event"] == "http" and row["path"] == "/mcp" and row["status"] == 200 and row["bearer"] for row in peer.events)
            assert path.read_bytes() == original and path.stat().st_mtime_ns == modified_at
        finally:
            await manager.stop_all()


@pytest.mark.asyncio
async def test_successful_sdk_grant_reconciles_the_other_real_manager_and_its_tool_catalog(tmp_path, monkeypatch):
    from backend.api import _state
    from backend.bootstrap.app import AppBootstrap
    from backend.main import _broadcast_mcp_oauth_login_completed, _broadcast_mcp_status_change

    async with running_peer(tmp_path / "http") as (peer, _server_task):
        manager, config, path = receiving_manager(tmp_path, monkeypatch, peer)
        other = MCPServerManager(config_path=path, workspace_root=tmp_path / "another", runtime_configs=(config,),
            managed_settings_dir=tmp_path / "managed", requirements_path=tmp_path / "requirements.toml")
        selected, another = _CommandSession(manager), _CommandSession(other)
        selected.is_connected = another.is_connected = True
        another.active_conversation_id = "another-conversation"
        ws_manager = SimpleNamespace(iter_sessions=lambda: (selected, another))
        bootstrap = AppBootstrap(build_tool_registry=lambda **_kwargs: None, create_session_llm=lambda **_kwargs: None,
            ws_manager=ws_manager, on_mcp_status_change=_broadcast_mcp_status_change,
            on_mcp_oauth_login_completed=_broadcast_mcp_oauth_login_completed)
        bootstrap.mcp_manager = manager
        bootstrap._mcp_managers = {str(manager.workspace_root): manager, str(other.workspace_root): other}
        monkeypatch.setattr(_state, "bootstrap", bootstrap)
        monkeypatch.setattr(_state, "ws_manager", ws_manager)
        for owner in (manager, other):
            async def status_changed(name, status, owner=owner):
                await _broadcast_mcp_status_change(name, status, owner)
            owner._on_status_change = status_changed
        async def completed(payload):
            await _broadcast_mcp_oauth_login_completed(manager, payload)
        manager._on_oauth_login_completed = completed
        original, modified_at = path.read_bytes(), path.stat().st_mtime_ns
        try:
            await asyncio.gather(manager.start_server(config), other.start_server(config))
            assert manager._servers[config.name].status is other._servers[config.name].status is ServerStatus.ERROR
            assert manager.get_all_status()[0]["auth_status"] == other.get_all_status()[0]["auth_status"] == "not_logged_in"
            login = await asyncio.wait_for(manager.oauth_login(config.name), 5)
            await open_authorization(login.authorization_url)
            result = await asyncio.wait_for(login.wait(), 5)
            assert result["success"] is True
            await asyncio.wait_for(login._runtime, 5)
            assert other._servers[config.name].status is ServerStatus.CONNECTED
            echo = await other.get_client(config.name).call_tool("local_echo", {"value": "other-workspace-after-grant"})
            assert echo.is_error is False
            assert json.loads(echo.content[0]["text"]) == {"echo": "other-workspace-after-grant", "pid": os.getpid()}
            projections = [row for row in another.payloads if row["type"] == "mcp_status"]
            assert projections[-1]["conversation_id"] == "another-conversation"
            assert projections[-1]["workspace_root"] == str(other.workspace_root)
            assert projections[-1]["servers"][0]["auth_status"] == "oauth"
            notice = another.payloads[-1]
            assert notice["type"] == "mcp.oauth.login.completed" and notice["workspace_root"] == str(manager.workspace_root)
            assert notice["login_id"] == login.login_id and "conversation_id" not in notice
            assert sum(row["event"] == "oauth.authorize" for row in peer.events) == 1
            assert sum(row["event"] == "oauth.token" for row in peer.events) == 1
            assert path.read_bytes() == original and path.stat().st_mtime_ns == modified_at
        finally:
            await asyncio.gather(manager.stop_all(), other.stop_all())


@pytest.mark.asyncio
async def test_manager_retirement_drains_the_real_sdk_callback_after_the_url_receipt(tmp_path, monkeypatch):
    notifications = []
    async def completed(payload):
        notifications.append(payload)
    async with running_peer(tmp_path / "http") as (peer, _server_task):
        manager, config, _path = receiving_manager(tmp_path, monkeypatch, peer, completed=completed)
        await manager.start_server(config)
        login = await asyncio.wait_for(manager.oauth_login(config.name), 5)
        client = manager._servers[config.name].client
        callback = client._oauth_callback
        assert callback.server.is_serving() and notifications == []
        await manager.stop_all()
        result = await login.wait()
        assert result == {"name": config.name, "login_id": login.login_id, "success": False, "error": "MCP OAuth login cancelled"}
        assert notifications == [result] and not callback.server.is_serving()
        assert client._oauth_callback is None and manager._oauth_completion_tasks == set()
        assert not any(row["event"] == "oauth.authorize" for row in peer.events)


@pytest.mark.asyncio
async def test_completion_notifies_the_old_workspace_without_replacing_another_managers_status(tmp_path, monkeypatch):
    from backend.api import _state
    from backend.main import _broadcast_mcp_oauth_login_completed

    async with running_peer(tmp_path / "http") as (peer, _server_task):
        manager, config, _path = receiving_manager(tmp_path, monkeypatch, peer)
        selected = _CommandSession(manager)
        selected.is_connected = True
        another_manager = SimpleNamespace(workspace_root=tmp_path / "another")
        switched = _CommandSession(another_manager)
        switched.is_connected = True
        switched.active_conversation_id = "another-conversation"
        bootstrap = SimpleNamespace(reload_mcp_managers=AsyncMock())
        monkeypatch.setattr(_state, "bootstrap", bootstrap)
        monkeypatch.setattr(_state, "ws_manager", SimpleNamespace(iter_sessions=lambda: (selected, switched)))
        async def completed(payload):
            await _broadcast_mcp_oauth_login_completed(manager, payload)
        manager._on_oauth_login_completed = completed
        try:
            await manager.start_server(config)
            login = await asyncio.wait_for(manager.oauth_login(config.name), 5)
            await open_authorization(login.authorization_url)
            result = await asyncio.wait_for(login.wait(), 5)
            assert result["success"] is True
            bootstrap.reload_mcp_managers.assert_awaited_once_with(exclude=manager)
            notification = switched.payloads[-1]
            assert notification["type"] == "mcp.oauth.login.completed" and notification["login_id"] == login.login_id
            assert notification["workspace_root"] == str(tmp_path) and "conversation_id" not in notification
            assert [row["type"] for row in switched.payloads] == ["mcp.oauth.login.completed"]
            assert any(row["type"] == "mcp_status" and row["workspace_root"] == str(tmp_path)
                and row["conversation_id"] == "owner" for row in selected.payloads)
        finally:
            await manager.stop_all()
