"""MCP OAuth: token expiry semantics and token-store persistence.

The on-the-wire flow (PKCE, authorization URL, token endpoint, refresh
grants) is delegated to the official MCP SDK and exercised in the SDK's own
tests; only MiniCode-owned pieces are unit-tested here."""

from __future__ import annotations

import asyncio
import json
import os
import stat
import time
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pytest
import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response

from backend.mcp.oauth import OAuthTokens, TokenStore


@pytest.fixture(autouse=True)
def _mock_os_credentials(monkeypatch):
    values = {}
    monkeypatch.setattr("keyring.get_password", lambda service, name: values.get((service, name)))
    monkeypatch.setattr("keyring.set_password", lambda service, name, value: values.__setitem__((service, name), value))
    monkeypatch.setattr("keyring.delete_password", lambda service, name: values.pop((service, name), None))


def test_tokens_expiry_skew():
    fresh = OAuthTokens(access_token="a", expires_at=time.time() + 60)
    assert not fresh.is_expired()
    stale = OAuthTokens(access_token="a", expires_at=time.time() - 10)
    assert stale.is_expired()
    no_expiry = OAuthTokens(access_token="a")  # expires_at=0
    assert not no_expiry.is_expired()  # 0 = no known expiry


def test_token_store_roundtrip(tmp_path: Path):
    store = TokenStore(tmp_path / "tokens.json")
    tokens = OAuthTokens(access_token="a", refresh_token="r", expires_at=1234.0, token_type="Bearer")
    store.set("srv1", tokens)

    loaded = store.get("srv1")
    assert loaded is not None
    assert loaded.access_token == "a"
    assert loaded.refresh_token == "r"
    assert loaded.expires_at == 1234.0

    store.clear("srv1")
    assert store.get("srv1") is None
    assert not (tmp_path / "tokens.json").exists()


def test_token_store_publishes_owner_only_json_atomically(tmp_path: Path):
    path = tmp_path / "tokens.json"
    # ``set`` normally puts live credentials in the OS keyring; exercise the
    # JSON fallback publisher directly so this regression covers its fsync and
    # file-mode contract as well.
    TokenStore(path)._save_unlocked({
        "srv1": {
            "access_token": "access",
            "refresh_token": "refresh",
            "expires_at": 0.0,
            "token_type": "Bearer",
        },
    })

    assert json.loads(path.read_text(encoding="utf-8"))["srv1"]["access_token"] == "access"
    if os.name != "nt":
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
        assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700


def test_token_store_missing_server_returns_none(tmp_path: Path):
    store = TokenStore(tmp_path / "tokens.json")
    assert store.get("never") is None


def test_token_store_migrates_legacy_json_to_keyring(tmp_path: Path):
    path = tmp_path / "tokens.json"
    path.write_text(
        json.dumps({
            "legacy-server": {
                "access_token": "legacy-access",
                "refresh_token": "legacy-refresh",
                "expires_at": 123.0,
                "token_type": "Bearer",
            }
        }),
        encoding="utf-8",
    )
    store = TokenStore(path)

    loaded = store.get("legacy-server")

    assert loaded is not None
    assert loaded.access_token == "legacy-access"
    assert "legacy-server" not in json.loads(path.read_text(encoding="utf-8"))
    assert store.get("legacy-server").refresh_token == "legacy-refresh"  # type: ignore[union-attr]


def test_sdk_token_storage_roundtrip_uses_official_mcp_models(tmp_path: Path):
    from mcp.shared.auth import OAuthClientInformationFull, OAuthToken

    storage = TokenStore(tmp_path / "tokens.json").sdk_storage("server")

    async def scenario() -> None:
        token = OAuthToken(access_token="access", token_type="bearer", refresh_token="refresh")
        client = OAuthClientInformationFull(
            client_id="client-id",
            redirect_uris=["http://127.0.0.1/callback"],
        )
        await storage.set_tokens(token)
        await storage.set_client_info(client)
        assert (await storage.get_tokens()).access_token == "access"
        assert (await storage.get_client_info()).client_id == "client-id"

    asyncio.run(scenario())


@pytest.mark.parametrize("replacement_url,replacement_client", [
    ("https://replacement.example/mcp", "client-a"),
    ("https://original.example/other", "client-a"),
    ("https://original.example/mcp", "client-b"),
])
def test_oauth_credentials_stay_with_their_endpoint_and_client(tmp_path, monkeypatch, replacement_url, replacement_client):
    from mcp.shared.auth import OAuthToken

    from backend.mcp.client import MCPClient, MCPTransport
    from backend.mcp.manager import MCPAuthStatus, MCPServerConfig, MCPServerManager, MCPServerState
    from backend.mcp.oauth import create_sdk_oauth_provider

    credentials = {}
    monkeypatch.setattr("keyring.get_password", lambda service, key: credentials.get((service, key)))
    monkeypatch.setattr("keyring.set_password", lambda service, key, value: credentials.__setitem__((service, key), value))
    monkeypatch.setattr("keyring.delete_password", lambda service, key: credentials.pop((service, key), None))

    async def scenario():
        config_path = tmp_path / "config.json"
        store = TokenStore(config_path.with_name("mcp_tokens.json"))
        original_url = "https://original.example/mcp"
        original, callback = await create_sdk_oauth_provider(original_url, "docs", store, client_id="client-a")
        try:
            await original.context.storage.set_tokens(OAuthToken(access_token="original-token", token_type="Bearer", refresh_token="original-refresh"))
        finally:
            await callback.close()
        store.for_server(original_url, "client-a").set("docs", OAuthTokens(access_token="legacy-original-token"))

        manager = MCPServerManager(config_path=config_path, workspace_root=tmp_path)
        original_config = MCPServerConfig(name="docs", transport="http", url=original_url, oauth_client_id="client-a")
        replacement_config = MCPServerConfig(name="docs", transport="http", url=replacement_url, oauth_client_id=replacement_client)
        assert manager._stored_auth_status(original_config) == MCPAuthStatus.OAUTH
        assert manager._stored_auth_status(replacement_config) == MCPAuthStatus.NOT_LOGGED_IN
        replacement_client_instance = MCPClient("docs", transport=MCPTransport.HTTP, url=replacement_url,
                                                oauth_client_id=replacement_client, token_store=store)
        assert "Authorization" not in replacement_client_instance._http_headers()

        replacement, replacement_callback = await create_sdk_oauth_provider(replacement_url, "docs", store, client_id=replacement_client)
        flow = replacement.async_auth_flow(httpx.Request("POST", replacement_url))
        try:
            request = await anext(flow)
            assert "authorization" not in request.headers
            await replacement.context.storage.set_tokens(OAuthToken(access_token="replacement-token", token_type="Bearer"))
        finally:
            await flow.aclose()
            await replacement_callback.close()

        restored, restored_callback = await create_sdk_oauth_provider(original_url, "docs", TokenStore(store._path), client_id="client-a")
        restored_flow = restored.async_auth_flow(httpx.Request("POST", original_url))
        try:
            assert (await anext(restored_flow)).headers["authorization"] == "Bearer original-token"
        finally:
            await restored_flow.aclose()
            await restored_callback.close()

        manager._servers["docs"] = MCPServerState(config=original_config)
        monkeypatch.setattr(manager, "stop_server", AsyncMock(return_value=True))
        await manager.oauth_logout("docs")
        assert manager._stored_auth_status(original_config) == MCPAuthStatus.NOT_LOGGED_IN
        assert manager._stored_auth_status(replacement_config) == MCPAuthStatus.OAUTH

    asyncio.run(scenario())


def test_name_only_legacy_tokens_are_not_rebound_to_the_current_url(tmp_path, monkeypatch):
    from mcp.shared.auth import OAuthToken

    from backend.mcp.client import MCPClient, MCPTransport
    from backend.mcp.oauth import create_sdk_oauth_provider

    credentials = {}
    monkeypatch.setattr("keyring.get_password", lambda service, key: credentials.get((service, key)))
    monkeypatch.setattr("keyring.set_password", lambda service, key, value: credentials.__setitem__((service, key), value))

    async def scenario():
        store = TokenStore(tmp_path / "tokens.json")
        store.set("docs", OAuthTokens(access_token="unbound-legacy-token"))
        await store.sdk_storage("docs").set_tokens(OAuthToken(access_token="unbound-sdk-token", token_type="Bearer"))
        url = "https://current.example/mcp"
        client = MCPClient("docs", transport=MCPTransport.HTTP, url=url, token_store=store)
        assert "Authorization" not in client._http_headers()
        provider, callback = await create_sdk_oauth_provider(url, "docs", store)
        flow = provider.async_auth_flow(httpx.Request("POST", url))
        try:
            assert "authorization" not in (await anext(flow)).headers
        finally:
            await flow.aclose()
            await callback.close()

    asyncio.run(scenario())


def test_unauthenticated_http_mcp_does_not_serialize_cross_chat_slow_json_behind_oauth_lock(tmp_path: Path, monkeypatch):
    import socket
    from backend.mcp.manager import MCPServerConfig, MCPServerManager
    from backend.tests.mcp.test_mcp_boundary_runtime import _actual_config

    class _ConcurrentPeer:
        def __init__(self) -> None:
            self.app = FastAPI()
            self.seq = 0
            self.hold_entered = asyncio.Event()
            self.release_hold = asyncio.Event()
            self.b_completed_at: float | None = None
            self.a_released_at: float | None = None

            @self.app.get("/mcp")
            async def get_mcp():
                return Response(status_code=405)

            @self.app.delete("/mcp")
            async def del_mcp():
                return Response(status_code=200)

            @self.app.post("/mcp")
            async def post_mcp(request: Request):
                body = await request.json()
                method = body.get("method")
                rid = body.get("id")
                params = body.get("params") or {}
                if method == "initialize":
                    self.seq += 1
                    sid = f"oauth-free-{self.seq}"
                    return JSONResponse(
                        {"jsonrpc": "2.0", "id": rid, "result": {
                            "protocolVersion": params.get("protocolVersion", "2025-06-18"),
                            "serverInfo": {"name": "noauth-peer", "version": "1.0"},
                            "capabilities": {"tools": {}},
                        }},
                        headers={"Mcp-Session-Id": sid},
                    )
                if rid is None:
                    return Response(status_code=202)
                if method == "tools/list":
                    return JSONResponse({"jsonrpc": "2.0", "id": rid, "result": {"tools": [
                        {"name": "hold_json", "description": "hold", "inputSchema": {"type": "object", "properties": {}}},
                        {"name": "echo_b", "description": "echo", "inputSchema": {"type": "object", "properties": {}}},
                    ]}})
                if method == "tools/call":
                    name = params.get("name")
                    if name == "hold_json":
                        self.hold_entered.set()
                        await self.release_hold.wait()
                        return JSONResponse({"jsonrpc": "2.0", "id": rid, "result": {
                            "content": [{"type": "text", "text": "a:released"}], "isError": False,
                        }})
                    if name == "echo_b":
                        self.b_completed_at = asyncio.get_running_loop().time()
                        return JSONResponse({"jsonrpc": "2.0", "id": rid, "result": {
                            "content": [{"type": "text", "text": "b:ok"}], "isError": False,
                        }})
                return JSONResponse({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "not found"}})

    async def scenario() -> None:
        peer = _ConcurrentPeer()
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.bind(("127.0.0.1", 0))
        sock.listen(128)
        port = sock.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(peer.app, host="127.0.0.1", port=port, log_level="warning"))
        srv_task = asyncio.create_task(server.serve(sockets=[sock]))
        while not server.started:
            await asyncio.sleep(0.01)

        url = f"http://127.0.0.1:{port}/mcp"
        cfg_a = MCPServerConfig("shared", source="user", transport="http", url=url, tool_timeout_sec=5.0, credential_policy="HostFallbackAllowed")
        cfg_b = MCPServerConfig("shared", source="user", transport="http", url=url, tool_timeout_sec=5.0, credential_policy="HostFallbackAllowed")
        cfg_path = _actual_config(tmp_path, monkeypatch, {"servers": {"shared": {"transport": "http", "url": url}}})
        mgr_a = MCPServerManager(
            config_path=cfg_path,
            workspace_root=tmp_path,
            runtime_configs=(cfg_a,),
            managed_settings_dir=tmp_path / "managed",
            requirements_path=tmp_path / "requirements.toml",
        )
        mgr_b = MCPServerManager(
            config_path=cfg_path,
            workspace_root=tmp_path,
            runtime_configs=(cfg_b,),
            managed_settings_dir=tmp_path / "managed",
            requirements_path=tmp_path / "requirements.toml",
        )
        try:
            await mgr_a.start_server(cfg_a)
            await mgr_b.start_server(cfg_b)
            client_a = mgr_a.get_client("shared")
            client_b = mgr_b.get_client("shared")
            assert client_a is not None and client_b is not None

            call_a = asyncio.create_task(client_a.call_tool("hold_json", {}))
            await asyncio.wait_for(peer.hold_entered.wait(), 3.0)

            res_b = await asyncio.wait_for(client_b.call_tool("echo_b", {}), 3.0)
            assert not res_b.is_error and res_b.text == "b:ok"
            assert peer.b_completed_at is not None

            peer.a_released_at = asyncio.get_running_loop().time()
            peer.release_hold.set()
            res_a = await asyncio.wait_for(call_a, 3.0)
            assert not res_a.is_error and res_a.text == "a:released"
            assert peer.b_completed_at < peer.a_released_at
        finally:
            peer.release_hold.set()
            await mgr_a.stop_all()
            await mgr_b.stop_all()
            server.should_exit = True
            await asyncio.gather(srv_task, return_exceptions=True)
            sock.close()

    asyncio.run(scenario())
