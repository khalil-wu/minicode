"""Comprehensive tests for AUDIT261204-W11CRT-10:
- `models_cache.json` local disk cache (300s TTL + provider/credential identity isolation)
- `If-None-Match` HTTP 304 ETag in-place TTL renewal
- `RefreshStrategy` four-state policy (`in_memory`, `online`, `offline`, `online_if_uncached`)
- `for_originator()` cache partitioning & `AppServerService.handle_model_list` integration
"""
from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import httpx

from backend.services import llm_provider_helpers, llm_provider_service
from backend.services.llm_provider_service import (
    DEFAULT_MODEL_CACHE_TTL_SECONDS,
    FileModelsCache,
    ModelsCacheEntry,
    RefreshStrategy,
    clear_in_memory_models_cache,
    compute_models_cache_identity,
    refresh_if_new_etag,
    refresh_llm_models,
)


def _draft_request(
    *,
    provider: str = "openai",
    base_url: str = "https://api.example.test/v1",
    api_key: str = "sk-account-alpha",
    wire_api: str = "responses",
    model: str = "gpt-5",
) -> SimpleNamespace:
    section = SimpleNamespace(
        api_key=api_key,
        base_url=base_url,
        model=model,
        wire_api=wire_api,
        available_models=[model],
        model_metadata={},
    )
    return SimpleNamespace(
        provider=provider,
        openai=section,
        anthropic=section,
        custom=section,
    )


def test_file_models_cache_ttl_identity_isolation_and_unscoped_legacy_miss(tmp_path: Path) -> None:
    cache_path = tmp_path / "models_cache.json"
    cache = FileModelsCache(cache_path=cache_path, cache_ttl_seconds=DEFAULT_MODEL_CACHE_TTL_SECONDS)
    now = datetime(2026, 12, 6, 12, 0, 0, tzinfo=timezone.utc)
    id_a = compute_models_cache_identity(
        provider="openai",
        base_url="https://api.openai.com/v1",
        wire_api="responses",
        api_key="sk-secret-alpha",
    )
    id_b = compute_models_cache_identity(
        provider="openai",
        base_url="https://api.openai.com/v1",
        wire_api="responses",
        api_key="sk-secret-beta",
    )
    assert id_a != id_b
    assert "sk-secret-alpha" not in id_a

    # Store entries for two different credentials; neither leaks or collides.
    cache.store(
        ModelsCacheEntry(
            fetched_at=now.isoformat(),
            etag='"etag-a"',
            client_version="1.0.0",
            identity=id_a,
            models=["gpt-5-alpha"],
            model_metadata={"gpt-5-alpha": {"context_window": 200_000}},
        )
    )
    cache.store(
        ModelsCacheEntry(
            fetched_at=now.isoformat(),
            etag='"etag-b"',
            client_version="1.0.0",
            identity=id_b,
            models=["gpt-5-beta"],
        )
    )
    # Raw API keys must never appear on disk.
    raw_disk = cache_path.read_text(encoding="utf-8")
    assert "sk-secret-alpha" not in raw_disk
    assert "sk-secret-beta" not in raw_disk

    # Fresh hits within 300s TTL.
    hit_a = cache.load("1.0.0", identity=id_a, now=now + timedelta(seconds=299))
    assert hit_a is not None and hit_a.models == ["gpt-5-alpha"]
    hit_b = cache.load("1.0.0", identity=id_b, now=now + timedelta(seconds=100))
    assert hit_b is not None and hit_b.models == ["gpt-5-beta"]

    # Expired after 300s TTL -> miss.
    assert cache.load("1.0.0", identity=id_a, now=now + timedelta(seconds=301)) is None
    # Version mismatch -> miss.
    assert cache.load("2.0.0", identity=id_a, now=now + timedelta(seconds=10)) is None

    # Unscoped legacy cache file (identity omitted) must always be treated as a cache miss.
    legacy_path = tmp_path / "legacy_models_cache.json"
    legacy_path.write_text(
        json.dumps(
            {
                "fetched_at": now.isoformat(),
                "etag": '"legacy-etag"',
                "client_version": "1.0.0",
                "models": ["stale-legacy-model"],
            }
        ),
        encoding="utf-8",
    )
    legacy_cache = FileModelsCache(cache_path=legacy_path, cache_ttl_seconds=300.0)
    assert legacy_cache.load("1.0.0", identity=id_a, now=now) is None


def test_refresh_ttl_guards_against_identity_etag_and_version_mismatch(tmp_path: Path) -> None:
    cache_path = tmp_path / "models_cache.json"
    cache = FileModelsCache(cache_path=cache_path, cache_ttl_seconds=300.0)
    old_time = datetime(2026, 12, 6, 10, 0, 0, tzinfo=timezone.utc)
    now = datetime(2026, 12, 6, 12, 0, 0, tzinfo=timezone.utc)

    stored = ModelsCacheEntry(
        fetched_at=old_time.isoformat(),
        etag='"v1-etag"',
        client_version="1.2.3",
        identity="v1:openai:first-account",
        models=["gpt-5"],
    )
    cache.store(stored)
    before_bytes = cache_path.read_bytes()

    # Mismatched identity, etag, or version must not mutate the cache file.
    for ver, ident, tag in (
        ("1.2.3", "v1:openai:other-account", '"v1-etag"'),
        ("1.2.3", "v1:openai:first-account", '"wrong-etag"'),
        ("9.9.9", "v1:openai:first-account", '"v1-etag"'),
    ):
        assert cache.refresh_ttl(ver, ident, tag, now=now) is False
        assert cache_path.read_bytes() == before_bytes

    # Exact triple match renews `fetched_at` in place while preserving models and ETag.
    assert cache.refresh_ttl("1.2.3", "v1:openai:first-account", '"v1-etag"', now=now) is True
    renewed = cache.load("1.2.3", identity="v1:openai:first-account", now=now + timedelta(seconds=60))
    assert renewed is not None
    assert renewed.models == ["gpt-5"]
    assert renewed.etag == '"v1-etag"'


def test_for_originator_isolates_cache_files(tmp_path: Path) -> None:
    base = FileModelsCache(cache_path=tmp_path / "models_cache.json", cache_ttl_seconds=300.0)
    alt = base.for_originator("codex-cli")
    assert alt.cache_path != base.cache_path
    assert alt.cache_path.name == "models_cache.codex-cli.json"

    now = datetime.now(timezone.utc).isoformat()
    base.store(ModelsCacheEntry(fetched_at=now, etag='"e1"', client_version="1.0", identity="id-1", models=["base-model"]))
    alt.store(ModelsCacheEntry(fetched_at=now, etag='"e2"', client_version="1.0", identity="id-1", models=["cli-model"]))

    assert base.load("1.0", identity="id-1").models == ["base-model"]
    assert alt.load("1.0", identity="id-1").models == ["cli-model"]


def test_http_etag_304_revalidates_in_place_and_401_invalidates_cache(tmp_path: Path, monkeypatch) -> None:
    clear_in_memory_models_cache()
    cache = FileModelsCache(cache_path=tmp_path / "models_cache.json", cache_ttl_seconds=300.0)
    seen_headers: list[dict[str, str]] = []
    mode = {"response": "200"}

    class _FakeResp:
        def __init__(self, status_code: int, headers: dict[str, str], payload: dict | None = None) -> None:
            self.status_code = status_code
            self.headers = headers
            self._payload = payload or {}
            self.content = json.dumps(self._payload).encode("utf-8") if payload else b""

        def raise_for_status(self) -> None:
            if self.status_code >= 400:
                req = httpx.Request("GET", "https://api.example.test/v1/models")
                resp = httpx.Response(self.status_code, request=req, text="unauthorized")
                raise httpx.HTTPStatusError("error", request=req, response=resp)

        def json(self):
            return self._payload

    class _FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def get(self, url: str, *, headers: dict[str, str]):
            seen_headers.append(dict(headers))
            if mode["response"] == "200":
                return _FakeResp(
                    200,
                    {"ETag": '"catalog-v1"'},
                    {"data": [{"id": "gpt-5-live", "context_window": 256_000}]},
                )
            if mode["response"] == "304":
                return _FakeResp(304, {"ETag": '"catalog-v1"'})
            return _FakeResp(401, {})

    monkeypatch.setattr(llm_provider_helpers, "application_http_client", lambda *_a, **_kw: _FakeClient())
    req = _draft_request()

    # 1) Initial ONLINE fetch stores models + ETag on disk.
    first = asyncio.run(refresh_llm_models(req, refresh_strategy=RefreshStrategy.ONLINE, models_cache=cache, client_version="1.0.0"))
    assert first["source"] == "live"
    assert first["cache_status"] == "fetched"
    assert first["etag"] == '"catalog-v1"'
    assert "gpt-5-live" in first["models"]
    assert "If-None-Match" not in seen_headers[-1]

    # 2) Expire disk entry manually and clear in-memory cache, then call ONLINE_IF_UNCACHED -> sends If-None-Match & gets 304.
    expired_time = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
    identity = first["cache_identity"]
    disk_entry = cache.load_entry(client_version="1.0.0", identity=identity, allow_stale=True)
    assert disk_entry is not None
    cache.store(
        ModelsCacheEntry(
            fetched_at=expired_time,
            etag=disk_entry.etag,
            client_version=disk_entry.client_version,
            identity=disk_entry.identity,
            models=disk_entry.models,
            model_metadata=disk_entry.model_metadata,
        )
    )
    clear_in_memory_models_cache()
    mode["response"] = "304"

    second = asyncio.run(
        refresh_llm_models(req, refresh_strategy=RefreshStrategy.ONLINE_IF_UNCACHED, models_cache=cache, client_version="1.0.0")
    )
    assert seen_headers[-1].get("If-None-Match") == '"catalog-v1"'
    assert second["source"] == "live"
    assert second["cache_status"] == "revalidated_304"
    assert "gpt-5-live" in second["models"]
    assert second["model_metadata"]["gpt-5-live"]["context_window"] == 256_000
    # TTL on disk must have been renewed so subsequent OFFLINE load succeeds!
    renewed = cache.load("1.0.0", identity=identity)
    assert renewed is not None and renewed.fetched_at != expired_time

    # 3) 401 authentication failure invalidates both memory and disk cache.
    mode["response"] = "401"
    failed = asyncio.run(refresh_llm_models(req, refresh_strategy=RefreshStrategy.ONLINE, models_cache=cache, client_version="1.0.0"))
    assert failed["failure_kind"] == "authentication_failed"
    assert cache.load("1.0.0", identity=identity) is None


def test_refresh_route_reports_unread_stream_errors_and_preserves_manual_models(monkeypatch):
    from fastapi import FastAPI
    from backend.api import routes_llm
    from backend.config_helpers import SETTINGS_FILE

    statuses = [401, 403, 404, 429, 503]
    kinds = ["authentication_failed", "authentication_failed", "models_endpoint_not_found",
             "rate_limited", "provider_unavailable"]
    calls = []

    async def upstream(request):
        status = statuses[len(calls)]
        calls.append(request.url.path)
        return httpx.Response(status, stream=httpx.ByteStream(b"unread error body"))

    monkeypatch.setattr(llm_provider_helpers, "application_http_client",
        lambda *_args, **_kwargs: httpx.AsyncClient(transport=httpx.MockTransport(upstream)))
    app = FastAPI()
    app.include_router(routes_llm.router)
    draft = {"provider": "custom", "profile_mode": "create", "custom": {
        "base_url": "http://127.0.0.1:12345/v1", "model": "pinned", "available_models": ["pinned", "backup"],
    }}
    SETTINGS_FILE.write_text(json.dumps({"llm": {"provider": "custom", "custom": {"model": "original"}}}))
    original = SETTINGS_FILE.read_bytes()

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            for status, kind in zip(statuses, kinds, strict=True):
                result = await client.post("/api/llm/models/refresh", json=draft)
                assert result.status_code == 200
                data = result.json()
                assert data["source"] == "manual" and data["failure_kind"] == kind
                assert data["status_code"] == status and data["message"].startswith(f"HTTP {status}")
                assert data["retryable"] is (status in (429, 503))
                assert data["selected_model"] == "pinned" and data["models"] == ["pinned", "backup"]

    asyncio.run(scenario())
    assert calls == ["/v1/models"] * len(statuses)
    assert SETTINGS_FILE.read_bytes() == original


def test_refresh_route_honors_offline_and_isolates_providers_at_the_same_url(monkeypatch):
    from fastapi import FastAPI
    from backend.api import routes_llm

    calls = []

    async def upstream(request):
        calls.append(request.headers.get("if-none-match"))
        index = len(calls)
        return httpx.Response(200, json={"data": [{"id": f"remote-{index}"}]}, headers={"etag": f'"v{index}"'})

    monkeypatch.setattr(llm_provider_helpers, "application_http_client",
        lambda *_args, **_kwargs: httpx.AsyncClient(transport=httpx.MockTransport(upstream)))
    app = FastAPI()
    app.include_router(routes_llm.router)
    url = "/api/llm/models/refresh"
    section = {"base_url": "http://127.0.0.1:12345/v1", "model": "manual", "wire_api": "responses"}
    custom = {"provider": "custom", "profile_mode": "create", "custom": section}
    openai = {"provider": "openai", "profile_mode": "create", "openai": section}

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            async def get_models(body, strategy=None):
                payload = {**body, "refresh_strategy": strategy} if strategy else body
                result = await client.post(url, json=payload)
                assert result.status_code == 200, result.text
                return result.json()["models"]

            assert await get_models(custom, "offline") == ["manual"]
            assert await get_models(custom, "in_memory") == ["manual"]
            assert calls == []
            assert await get_models(custom) == ["remote-1", "manual"]
            assert await get_models(openai, "offline") == ["manual"]
            assert await get_models(openai, "online_if_uncached") == ["remote-2", "manual"]
            assert await get_models(custom, "online_if_uncached") == ["remote-1", "manual"]
            assert await get_models(openai, "in_memory") == ["remote-2", "manual"]
            clear_in_memory_models_cache()
            assert await get_models(custom, "in_memory") == ["manual"]
            assert await get_models(custom, "offline") == ["remote-1", "manual"]
            assert await get_models(openai, "offline") == ["remote-2", "manual"]
            assert calls == [None, None]
            # Test connection and explicit discovery omit the strategy. Both
            # must contact the provider, even when this identity is cached.
            assert await get_models(custom) == ["remote-3", "manual"]
            assert calls == [None, None, '"v1"']
            invalid = await client.post(url, json={**custom, "refresh_strategy": "unknown"})
            assert invalid.status_code == 400 and len(calls) == 3

    try:
        asyncio.run(scenario())
    finally:
        clear_in_memory_models_cache()


def test_refresh_replaces_only_the_matching_catalog_on_a_valid_empty_response(tmp_path, monkeypatch):
    cache = FileModelsCache(tmp_path / "models_cache.json")
    first = _draft_request(provider="custom", base_url="http://127.0.0.1:12345/v1", api_key="", model="manual")
    first.profile_id = "custom-a"
    second = SimpleNamespace(**{**vars(first), "profile_id": "custom-b"})
    replies = [
        (200, {"data": [{"id": "retired", "context_window": 8192}]}),
        (200, {"data": [{"id": "unchanged"}]}),
        (503, {"error": "temporarily unavailable"}),
        (200, {"error": "not a catalog"}),
        (200, {"data": [{}]}),
        (200, {"data": []}),
    ]
    requests = []

    async def upstream(request):
        status, body = replies[len(requests)]
        requests.append(request.headers.get("if-none-match"))
        return httpx.Response(status, json=body, headers={"etag": f'"v{len(requests)}"'})

    monkeypatch.setattr(llm_provider_helpers, "application_http_client",
        lambda *_args, **_kwargs: httpx.AsyncClient(transport=httpx.MockTransport(upstream)))

    async def refresh(draft, strategy="online"):
        return await refresh_llm_models(draft, refresh_strategy=strategy, models_cache=cache)

    async def scenario():
        assert (await refresh(first))["models"] == ["retired", "manual"]
        assert (await refresh(second))["models"] == ["unchanged", "manual"]
        for _ in range(3):
            assert (await refresh(first))["source"] == "manual"
            assert (await refresh(first, "offline"))["models"] == ["retired", "manual"]
        empty = await refresh(first)
        assert empty["failure_kind"] == "model_list_empty" and empty["models"] == ["manual"]
        assert (await refresh(first, "in_memory"))["models"] == ["manual"]
        clear_in_memory_models_cache()
        cold = await refresh(first, "offline")
        assert cold["models"] == ["manual"] and "retired" not in cold["model_metadata"]
        assert cold["etag"] == '"v6"'
        assert (await refresh(second, "offline"))["models"] == ["unchanged", "manual"]
        assert requests == [None, None, '"v1"', '"v1"', '"v1"', '"v1"']

    try:
        asyncio.run(scenario())
    finally:
        clear_in_memory_models_cache()


def test_four_refresh_strategies_and_refresh_if_new_etag(tmp_path: Path, monkeypatch) -> None:
    clear_in_memory_models_cache()
    cache = FileModelsCache(cache_path=tmp_path / "models_cache.json", cache_ttl_seconds=300.0)
    calls = 0

    class _DiscoveryWithEtag(llm_provider_helpers.ModelDiscovery):
        def __init__(self, models, meta, etag):
            super().__init__(models, meta)
            self.etag = etag

    async def fake_fetch(_base_url, _api_key, **_kwargs):
        nonlocal calls
        calls += 1
        return _DiscoveryWithEtag([f"remote-model-v{calls}"], {}, f'"etag-v{calls}"')

    req = _draft_request()

    # IN_MEMORY miss -> no network call.
    r_mem_miss = asyncio.run(
        refresh_llm_models(req, fetch_openai_models=fake_fetch, refresh_strategy=RefreshStrategy.IN_MEMORY, models_cache=cache)
    )
    assert calls == 0
    assert r_mem_miss["cache_status"] == "in_memory_miss"

    # OFFLINE miss -> no network call.
    r_off_miss = asyncio.run(
        refresh_llm_models(req, fetch_openai_models=fake_fetch, refresh_strategy=RefreshStrategy.OFFLINE, models_cache=cache)
    )
    assert calls == 0
    assert r_off_miss["cache_status"] == "offline_miss"

    # ONLINE_IF_UNCACHED miss -> triggers 1 fetch and populates cache.
    r_oic_1 = asyncio.run(
        refresh_llm_models(req, fetch_openai_models=fake_fetch, refresh_strategy=RefreshStrategy.ONLINE_IF_UNCACHED, models_cache=cache)
    )
    assert calls == 1
    assert "remote-model-v1" in r_oic_1["models"]

    # IN_MEMORY hit -> 0 extra network calls.
    r_mem_hit = asyncio.run(
        refresh_llm_models(req, fetch_openai_models=fake_fetch, refresh_strategy=RefreshStrategy.IN_MEMORY, models_cache=cache)
    )
    assert calls == 1
    assert r_mem_hit["cache_status"] == "in_memory_hit"
    assert "remote-model-v1" in r_mem_hit["models"]

    # Clear memory, then OFFLINE hits disk cache with 0 network calls.
    clear_in_memory_models_cache()
    r_off_hit = asyncio.run(
        refresh_llm_models(req, fetch_openai_models=fake_fetch, refresh_strategy=RefreshStrategy.OFFLINE, models_cache=cache)
    )
    assert calls == 1
    assert r_off_hit["cache_status"] == "disk_hit"
    assert "remote-model-v1" in r_off_hit["models"]

    # ONLINE_IF_UNCACHED when warm -> 0 extra network calls.
    r_oic_2 = asyncio.run(
        refresh_llm_models(req, fetch_openai_models=fake_fetch, refresh_strategy=RefreshStrategy.ONLINE_IF_UNCACHED, models_cache=cache)
    )
    assert calls == 1
    assert "remote-model-v1" in r_oic_2["models"]

    # refresh_if_new_etag with same ETag -> renews TTL without network fetch.
    r_same_etag = asyncio.run(
        refresh_if_new_etag(req, '"etag-v1"', models_cache=cache, fetch_openai_models=fake_fetch)
    )
    assert calls == 1
    assert r_same_etag["cache_status"] == "etag_unchanged_renewed"

    # refresh_if_new_etag with different ETag -> performs ONLINE refresh.
    r_new_etag = asyncio.run(
        refresh_if_new_etag(req, '"etag-v2"', models_cache=cache, fetch_openai_models=fake_fetch)
    )
    assert calls == 2
    assert "remote-model-v2" in r_new_etag["models"]


def test_app_server_handle_model_list_supports_refresh_strategy_and_disk_cache(tmp_path: Path) -> None:
    from backend.app_server.service import AppServerService
    from backend.config import save_llm_settings
    from backend.conversations.repository import ConversationRepository

    clear_in_memory_models_cache()
    save_llm_settings(
        {
            "provider": "openai",
            "openai": {
                "base_url": "https://api.openai.com/v1",
                "api_key": "",
                "model": "gpt-5",
                "wire_api": "responses",
                "available_models": ["gpt-5"],
            },
        }
    )
    from copy import deepcopy
    from backend.app_server.service import load_config
    from backend.llm.model_runtime import ModelRuntime
    from backend.services.llm_provider_service import compute_native_models_cache_identity

    ws = tmp_path / "ws"
    ws.mkdir()
    settings = load_config(cwd=ws, resolve_credentials=False).config_layer_stack.effective_config()
    seed_runtime = ModelRuntime(settings_snapshot=settings, cwd=ws, native_catalog_initialize=False)
    try:
        identity = compute_native_models_cache_identity(*seed_runtime._capture_native_catalog("openai"))
    finally:
        seed_runtime.retire()
    source = json.loads(Path(__file__).parents[1].joinpath("fixtures", "source_native_model_info.json").read_text())["model_info"]
    native_models = []
    for slug in ("gpt-5", "gpt-5.6-cached-discovery"):
        record = deepcopy(source)
        record.update(slug=slug, display_name=slug, supported_in_api=True, context_window=400_000,
            supported_reasoning_levels=[{"effort": "low", "description": "Low"}, {"effort": "high", "description": "High"}],
            default_reasoning_level="low")
        native_models.append(record)
    cache = FileModelsCache()
    cache.store(ModelsCacheEntry(fetched_at=datetime.now(timezone.utc).isoformat(),
        etag='"cached-list-etag"', client_version=llm_provider_service._resolve_client_version(),
        identity=identity, models=[record["slug"] for record in native_models], native_models=native_models))

    service = AppServerService(repository=ConversationRepository(tmp_path / "repos"), default_workspace=ws)

    # A cold InMemory owner must not read a fresh disk catalog.
    res_cold_mem = asyncio.run(service.handle_model_list({"modelProvider": "openai", "refreshStrategy": "in_memory"}, None))
    assert "gpt-5.6-cached-discovery" not in [row["id"] for row in res_cold_mem["data"]]

    # Offline loads the native identity/ModelInfo cache without hitting network.
    res_offline = asyncio.run(service.handle_model_list({"modelProvider": "openai", "refreshStrategy": "offline"}, None))
    ids_offline = [row["id"] for row in res_offline["data"]]
    assert "gpt-5.6-cached-discovery" in ids_offline
    cached_row = next(row for row in res_offline["data"] if row["id"] == "gpt-5.6-cached-discovery")
    assert cached_row["defaultReasoningEffort"] == "low"
    assert cached_row["supportedReasoningEfforts"] == [
        {"reasoningEffort": "low", "description": "Low"}, {"reasoningEffort": "high", "description": "High"}]

    # The same manager keeps its selected in-memory snapshot across picker calls.
    res_warm_mem = asyncio.run(service.handle_model_list({"modelProvider": "openai", "refreshStrategy": "in_memory"}, None))
    assert "gpt-5.6-cached-discovery" in [row["id"] for row in res_warm_mem["data"]]

    # A fresh service after clearing legacy memory still omits disk-only rows in InMemory.
    clear_in_memory_models_cache()
    cold_service = AppServerService(repository=ConversationRepository(tmp_path / "cold-repos"), default_workspace=ws)
    res_mem = asyncio.run(cold_service.handle_model_list({"modelProvider": "openai", "refreshStrategy": "in_memory"}, None))
    ids_mem = [row["id"] for row in res_mem["data"]]
    assert "gpt-5.6-cached-discovery" not in ids_mem
