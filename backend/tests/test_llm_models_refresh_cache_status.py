import httpx
import pytest
from fastapi import FastAPI

from backend.api import routes_llm
from backend.services import llm_provider_helpers
from backend.services.llm_provider_service import clear_in_memory_models_cache


@pytest.mark.asyncio
async def test_refresh_route_distinguishes_cache_hits_from_live_catalog_checks(monkeypatch):
    requests = []

    async def upstream(request):
        requests.append((request.method, request.url.path, request.headers.get("if-none-match")))
        if len(requests) == 1:
            return httpx.Response(200, json={"data": [{"id": "remote"}]}, headers={"ETag": '"v1"'})
        return httpx.Response(304)

    monkeypatch.setattr(
        llm_provider_helpers,
        "application_http_client",
        lambda *args, **kwargs: httpx.AsyncClient(transport=httpx.MockTransport(upstream)),
    )
    app = FastAPI()
    app.include_router(routes_llm.router)
    draft = {
        "provider": "custom",
        "profile_mode": "create",
        "custom": {"base_url": "https://catalog.example.test/v1", "model": "manual"},
    }

    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            async def refresh(strategy=None):
                payload = {**draft, "refresh_strategy": strategy} if strategy else draft
                response = await client.post("/api/llm/models/refresh", json=payload)
                assert response.status_code == 200, response.text
                data = response.json()
                assert data["models"] == (["manual"] if data["source"] == "manual" else ["remote", "manual"])
                assert "cache_identity" not in data and "etag" not in data
                return data["source"], data["cache_status"]

            assert await refresh("offline") == ("manual", "offline_miss")
            assert requests == []
            assert await refresh() == ("live", "fetched")
            # ProviderTab rejects both local hits even though source remains live.
            assert await refresh("in_memory") == ("live", "in_memory_hit")
            clear_in_memory_models_cache()
            assert await refresh("offline") == ("live", "disk_hit")
            assert requests == [("GET", "/v1/models", None)]

            # The default connection check actually contacts the provider, even on 304.
            assert await refresh() == ("live", "revalidated_304")
            assert requests == [("GET", "/v1/models", None), ("GET", "/v1/models", '"v1"')]
    finally:
        clear_in_memory_models_cache()
