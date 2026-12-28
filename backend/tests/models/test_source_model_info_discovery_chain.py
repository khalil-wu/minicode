from __future__ import annotations

import asyncio
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import threading

from fastapi import FastAPI
import httpx

from backend.api import routes_llm
from backend.llm.model_runtime import ModelRuntime
from backend.services.llm_provider_helpers import _extract_model_discovery
from backend.services.llm_provider_service import (
    FileModelsCache, RefreshStrategy, clear_in_memory_models_cache, refresh_llm_models,
)
from backend.tests.models.test_source_model_info_metadata_chain import declared_model_info
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
from backend.tests.models.test_models_cache_and_refresh_strategy import _draft_request


def assert_native(metadata, native):
    for field, value in native.items():
        assert metadata[field] == value, field


def test_discovery_retains_native_empty_values_and_nested_descriptor_ownership():
    native = declared_model_info()
    native.update(default_reasoning_level=None, supported_reasoning_levels=[],
        context_window=None, max_context_window=None, auto_compact_token_limit=0,
        effective_context_window_percent=-1, input_modalities=[], use_responses_lite=False,
        include_apps_usage_instructions=False)
    payload = {"models": [{**deepcopy(native), "provider_private_extension": "discard",
        "capabilities": {"default_reasoning_level": "high", "supported_reasoning_levels": [
            {"effort": "high", "description": "stale fallback"}], "input_modalities": ["image"],
            "context_window": 500_000}}]}
    discovery = _extract_model_discovery(payload)
    metadata = discovery.model_metadata[native["slug"]]
    assert_native(metadata, native)
    assert "reasoning_effort_levels" not in metadata
    assert metadata["default_reasoning_effort"] == ""
    assert "provider_private_extension" not in metadata
    payload["models"][0]["model_messages"]["instructions_template"] = "mutated remote response"
    assert metadata["model_messages"] == native["model_messages"]
    copied = _extract_model_discovery({"models": [{"slug": native["slug"], "capabilities": native}]})
    assert_native(copied.model_metadata[native["slug"]], native)


def test_real_models_http_cache_refresh_settings_and_cold_runtime_chain(tmp_path, monkeypatch):
    native = declared_model_info()
    slug = native["slug"]
    settings_file = _isolate_settings_env(monkeypatch, tmp_path)
    monkeypatch.setattr(routes_llm, "SETTINGS_FILE", settings_file)
    monkeypatch.setattr(routes_llm._state, "bootstrap", None)
    clear_in_memory_models_cache()
    requests = []
    etag = '"native-model-info-v1"'
    wire = tmp_path / "wire"
    wire.mkdir()

    class Endpoint(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            requests.append({"path": self.path, "headers": dict(self.headers)})
            (wire / "requests.json").write_text(json.dumps(requests, indent=2))
            assert self.path == "/v1/models"
            if self.headers.get("If-None-Match") == etag:
                self.send_response(304)
                self.send_header("ETag", etag)
                self.end_headers()
                return
            body = json.dumps({"models": [native]}).encode()
            (wire / "models-response.json").write_bytes(body)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("ETag", etag)
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Endpoint)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{server.server_port}/v1"
    cache = FileModelsCache(cache_path=tmp_path / "model-info-cache.json")
    request = _draft_request(provider="custom", base_url=base_url, api_key="fixture", model=slug)
    app = FastAPI()
    app.include_router(routes_llm.router)

    async def refresh(strategy):
        return await refresh_llm_models(request, refresh_strategy=strategy,
            models_cache=cache, client_version="source-model-info")

    async def scenario():
        settings_file.write_text(json.dumps({"features": {"hooks": False, "memories": False},
            "llm": {"provider": "custom", "custom": {"model": slug, "base_url": base_url,
                "wire_api": "responses", "proxy_mode": "direct", "available_models": [slug]}}}))
        first = await refresh(RefreshStrategy.ONLINE)
        assert first["cache_status"] == "fetched", first
        assert_native(first["model_metadata"][slug], native)
        assert requests[-1]["headers"]["Authorization"] == "Bearer fixture"
        first["model_metadata"][slug]["model_messages"]["instructions_template"] = "mutated caller"
        for strategy in (RefreshStrategy.IN_MEMORY, RefreshStrategy.OFFLINE,
                         RefreshStrategy.ONLINE_IF_UNCACHED):
            hit = await refresh(strategy)
            assert hit["cache_status"] == "in_memory_hit"
            assert_native(hit["model_metadata"][slug], native)
            hit["model_metadata"][slug]["supported_reasoning_levels"][0]["description"] = "mutated caller"
        assert len(requests) == 1
        clear_in_memory_models_cache()
        disk = await refresh(RefreshStrategy.OFFLINE)
        assert disk["cache_status"] == "disk_hit"
        assert_native(disk["model_metadata"][slug], native)
        disk["model_metadata"][slug]["model_messages"]["instructions_template"] = "mutated disk caller"
        revalidated = await refresh(RefreshStrategy.ONLINE)
        assert revalidated["cache_status"] == "revalidated_304"
        assert requests[-1]["headers"]["If-None-Match"] == etag
        assert_native(revalidated["model_metadata"][slug], native)
        cached = cache.load("source-model-info", identity=first["cache_identity"])
        assert cached is not None
        public = cached.to_dict()
        public["model_metadata"][slug]["model_messages"]["instructions_template"] = "mutated projection"
        assert_native(cached.model_metadata[slug], native)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            draft = {"provider": "custom", "custom": {"api_key": "fixture", "model": slug,
                "base_url": base_url, "proxy_mode": "direct", "wire_api": "responses",
                "available_models": [slug]}}
            response = await client.post("/api/llm/models/refresh", json=draft)
            assert response.status_code == 200, response.text
            refreshed = response.json()
            assert refreshed["source"] == "live", refreshed
            assert_native(refreshed["model_metadata"][slug], native)
            draft["custom"]["model_metadata"] = refreshed["model_metadata"]
            draft.update(confirm_sensitive_change=True, validation_mode="edit")
            saved = await client.put("/api/llm/settings", json=draft)
            assert saved.status_code == 200, saved.text
            assert_native(saved.json()["custom"]["model_metadata"][slug], native)
        persisted = json.loads(settings_file.read_text())
        assert_native(persisted["llm"]["custom"]["model_metadata"][slug], native)
        runtime = ModelRuntime(settings_snapshot=deepcopy(persisted), provider_configs={}, cwd=tmp_path)
        try:
            model = runtime.get_model("custom", slug)
            assert_native(model.extra, native)
            assert_native(runtime.provider_payload("custom", slug)["model_metadata"][slug], native)
            assert native["model_messages"]["instructions_template"] == model.extra["model_messages"]["instructions_template"]
        finally:
            runtime.retire()

    try:
        asyncio.run(scenario())
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
        clear_in_memory_models_cache()
