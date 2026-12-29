from __future__ import annotations

import asyncio
from types import SimpleNamespace

import httpx
import pytest

from backend.mcp.oauth import CredentialOAuthProvider, SDKTokenStorage, TokenStore


@pytest.mark.asyncio
async def test_oauth_restart_restores_expiry_issuer_and_serializes_rotating_refresh(tmp_path, monkeypatch):
    from mcp.shared.auth import OAuthClientInformationFull, OAuthClientMetadata, OAuthMetadata, OAuthToken
    memory = {}
    async def read(storage, suffix): return memory.get((storage._service, storage._server, suffix))
    async def write(storage, suffix, value): memory[(storage._service, storage._server, suffix)] = value
    monkeypatch.setattr(SDKTokenStorage, "_get", read)
    monkeypatch.setattr(SDKTokenStorage, "_set", write)
    url = "https://resource.invalid/mcp"
    store = TokenStore(tmp_path / "tokens.json").for_server(url, "client")
    metadata = OAuthClientMetadata(redirect_uris=["http://127.0.0.1/callback"], token_endpoint_auth_method="none")
    info = OAuthClientInformationFull(**metadata.model_dump(), client_id="client")
    seed = store.sdk_storage("server")
    seed.context = SimpleNamespace(
        oauth_metadata=OAuthMetadata(issuer="https://issuer.invalid", authorization_endpoint="https://issuer.invalid/authorize", token_endpoint="https://issuer.invalid/token", response_types_supported=["code"]),
        protected_resource_metadata=None,
        auth_server_url="https://issuer.invalid",
    )
    await seed.set_client_info(info)
    with monkeypatch.context() as clock:
        clock.setattr("backend.mcp.oauth.time.time", lambda: 1.0)
        await seed.set_tokens(OAuthToken(access_token="expired", refresh_token="R0", token_type="Bearer", expires_in=1))
    providers = [CredentialOAuthProvider(url, metadata, store.sdk_storage("server")) for _ in range(2)]
    entered = asyncio.Event()
    release = asyncio.Event()
    refreshes = []
    authorizations = []
    async def respond(request):
        if str(request.url) == "https://issuer.invalid/token":
            refreshes.append(request.content.decode())
            entered.set()
            await release.wait()
            return httpx.Response(200, json={"access_token": "fresh", "refresh_token": "R1", "token_type": "Bearer", "expires_in": 3600})
        authorizations.append(request.headers.get("Authorization"))
        return httpx.Response(200, json={"ok": True})
    async def request(provider):
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond), auth=provider) as client:
            await client.post(url)
    first = asyncio.create_task(request(providers[0]))
    await entered.wait()
    second = asyncio.create_task(request(providers[1]))
    await asyncio.sleep(0)
    release.set()
    await asyncio.gather(first, second)
    assert len(refreshes) == 1
    assert "refresh_token=R0" in refreshes[0]
    assert authorizations == ["Bearer fresh", "Bearer fresh"]
