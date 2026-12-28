"""37103d7f ConfigToml → provider owner → native HTTP/catalog/cache consumers."""
import asyncio
from copy import deepcopy
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
import threading
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

from backend.app_server import service as app_server
from backend.agent.guardian.config import select_review_model
from backend.config_helpers import SettingsError, load_llm_settings
from backend.llm.model_runtime import ModelRuntime
from backend.llm.provider_contracts import ModelOrigin
from backend.llm.oss_providers import configured_model_providers_map
from backend.services import llm_provider_helpers as helpers
from backend.services import llm_provider_service as provider_service
from backend.services.llm_adapter_factory import _build_registered_provider_adapter
from backend.services.llm_provider_service import (FileModelsCache, ModelsCacheEntry, NativeModelsCatalog,
    NativeModelsCatalogError, RefreshStrategy, compute_native_models_cache_identity)
from backend.tests.responses.test_responses_websocket import terminal

SOURCE_MODEL = json.loads(Path(__file__).parents[1].joinpath("fixtures", "source_native_model_info.json").read_text())["model_info"]


def native_model(**overrides):
    record = deepcopy(SOURCE_MODEL)
    record.update(overrides)
    return record


@pytest.fixture
def isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path))
    monkeypatch.setenv("NATIVE_CATALOG_KEY", "native-owner-key")
    monkeypatch.setattr(ModelRuntime, "_stored_credential", lambda *_: None)
    return tmp_path


def test_raw_producer_validates_inactive_entries_and_preserves_default_options():
    good = {"model_providers": {"openai": {"name": "", "wire_api": "responses", "supports_websockets": False,
        "requires_openai_auth": False, "model_catalog_url": "https://chatgpt.com/catalog"},
        "fixture": {"name": " OpenAI ", "wire_api": "responses"}}}
    assert configured_model_providers_map(good)["fixture"]["name"] == " OpenAI "
    for key in ("ollama", "lmstudio"):
        with pytest.raises(SettingsError, match="reserved built-in provider IDs"):
            configured_model_providers_map({"model_providers": {key: {}}})
    with pytest.raises(SettingsError, match="provider name must not be empty"):
        configured_model_providers_map({"model_provider": "openai", "model_providers": {"unused": {}}})
    with pytest.raises(SettingsError, match='wire_api = "chat".*no longer supported'):
        configured_model_providers_map({"model_providers": {"fixture": {"name": "Fixture", "wire_api": "chat"}}})
    with pytest.raises(SettingsError, match="provider aws is only supported"):
        configured_model_providers_map({"model_providers": {"fixture": {"name": "Fixture", "aws": {}}}})
    for invalid in ({"requires_openai_auth": 1}, {"supports_websockets": None},
            {"request_max_retries": "2"}, {"stream_max_retries": -1}, {"base_url": 7},
            {"http_headers": {"X-Test": 3}}, {"query_params": []}, {"name": None},
            {"capabilities": {"external_web_access": "true"}}, {"capabilities": {"remote_compaction": []}},
            {"auth": {"command": "token", "timeout_ms": 0}},
            {"auth": {"command": "token", "args": [1]}},
            {"auth": {"command": "token", "refresh_interval_ms": None}}):
        # Config loading validates inactive tables before selecting OpenAI.
        with pytest.raises(SettingsError):
            load_llm_settings({"model_provider": "openai", "model_providers": {
                "unused": {"name": "Unused", **invalid}}}, resolve_credentials=False)
    for field in ("env_key", "experimental_bearer_token"):
        with pytest.raises(SettingsError, match="cannot be combined with " + field):
            configured_model_providers_map({"model_providers": {"fixture": {
                "name": "Fixture", "auth": {"command": "token"}, field: ""}}})


def test_native_decoder_requires_model_info_and_keeps_literal_slugs_and_empty_values():
    record = native_model(slug=" spaced ", context_window=None, max_context_window=0,
        supported_reasoning_levels=[], default_reasoning_level=None, input_modalities=[],
        model_messages={}, base_instructions="", additional_speed_tiers=[], effective_context_window_percent=-1)
    parsed = helpers.parse_native_model_catalog({"models": [record]}, explicit=True)[0]
    assert parsed["slug"] == " spaced " and parsed["input_modalities"] == []
    assert parsed["context_window"] is None and parsed["max_context_window"] == 0
    assert parsed["model_messages"] == {"instructions_template": ""} and parsed["supported_reasoning_levels"] == []
    assert parsed["shell_type"] == "unified_exec"
    assert helpers.parse_native_model_catalog({"models": []}, explicit=True) == []
    for bad in ({"data": [{"id": "public-api-model"}]}, {"models": [{"slug": "incomplete"}]},
                {"models": [native_model(slug="")]}, {"models": [record, record]},
                {"models": [native_model(context_window=True)]},
                {"models": [native_model(effective_context_window_percent=None)]},
                {"models": [native_model(model_messages={})]}):
        with pytest.raises(ValueError):
            helpers.parse_native_model_catalog(bad, explicit=True)


def test_native_catalog_keeps_persistent_local_and_limits_it_to_advertised_models():
    from backend.llm.model_request_policy import native_reasoning_policy
    from backend.llm.model_runtime_definitions import _native_catalog_model
    from backend.llm.model_selection import model_thinking_levels

    levels = [{"effort": "persistent", "description": "Persistent"}]
    active = native_model(slug="persistent-model", default_reasoning_level="persistent",
        supported_reasoning_levels=levels, multi_agent_reasoning_effort="persistent",
        model_messages={"instructions_template": "Base", "persistent_instructions": "",
            "guardian_v2": {"reasoning_effort": "persistent"}})
    disabled = native_model(slug="disabled-model", default_reasoning_level=None, supported_reasoning_levels=[])
    records = helpers.parse_native_model_catalog({"models": [active, disabled, native_model()]}, explicit=True)
    model, empty, ordinary = [_native_catalog_model("fixture", record, {}) for record in records]
    assert model_thinking_levels(model) == ("persistent",)
    assert model.extra["multi_agent_reasoning_effort"] == "persistent"
    assert model.model_messages == active["model_messages"]
    reasoning = native_reasoning_policy(model, "")
    assert (reasoning.level, reasoning.wire_level) == ("persistent", "disabled")
    assert empty.reasoning_effort_levels == ()
    assert "persistent" not in model_thinking_levels(empty) + model_thinking_levels(ordinary)
    for invalid in (dict(default_reasoning_level="disabled"), dict(multi_agent_reasoning_effort=""),
            dict(supported_reasoning_levels=[{"effort": "disabled", "description": "Wire only"}])):
        with pytest.raises(ValueError, match="failed to decode models response"):
            helpers.parse_native_model_catalog({"models": [{**active, **invalid}]}, explicit=True)


@pytest.mark.asyncio
async def test_actual_http_owner_runtime_model_list_updates_empty_and_cold_cache(isolated, monkeypatch):
    requests = []
    current = {"models": [native_model()], "etag": '"first"', "status": 200}

    class Endpoint(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass
        def do_GET(self):
            requests.append({"method": "GET", "target": self.path, "headers": dict(self.headers)})
            body = json.dumps({"models": current["models"]}).encode()
            self.send_response(current["status"])
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("ETag", current["etag"])
            self.end_headers()
            self.wfile.write(body)
        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            requests.append({"method": "POST", "target": self.path, "headers": dict(self.headers), "body": json.loads(body)})
            response = json.dumps(terminal("native-http")["response"]).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Endpoint)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    root = f"http://127.0.0.1:{server.server_port}"
    slug = SOURCE_MODEL["slug"]
    settings = {"model_provider": "fixture", "model": slug, "features": {"hooks": False},
        "model_providers": {"fixture": {"name": "Fixture", "base_url": root + "/v1", "wire_api": "responses",
            "model_catalog_url": root + "/catalog/snapshot?deployment=one", "env_key": "NATIVE_CATALOG_KEY",
            "query_params": {"tenant": "A B"}, "http_headers": {"X-Catalog-Owner": "fixture"}}}}
    runtime = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=isolated)
    try:
        assert runtime.get_models("fixture") == ()
        first = await runtime.refresh_native_models("fixture", strategy=RefreshStrategy.ONLINE)
        assert len(first) == 1 and first[0].id == slug
        assert first[0].extra["model_messages"] == SOURCE_MODEL["model_messages"]
        target = urlsplit(requests[0]["target"])
        assert target.path == "/catalog/snapshot"
        query = parse_qs(target.query)
        assert query["deployment"] == ["one"] and query["tenant"] == ["A B"] and query["client_version"]
        received_headers = httpx.Headers(requests[0]["headers"])
        assert received_headers["Authorization"] == "Bearer native-owner-key"
        assert received_headers["X-Catalog-Owner"] == "fixture"
        assert "If-None-Match" not in received_headers
        spec = runtime.resolve_adapter_spec("fixture", slug)
        assert spec.provider_name == "Fixture" and spec.model.extra == first[0].extra
        adapter = _build_registered_provider_adapter(spec)
        try:
            await adapter._create_responses_request({"model": slug, "input": []})
        finally:
            await adapter.aclose()
        assert requests[-1]["method"] == "POST"
        assert httpx.Headers(requests[-1]["headers"])["Authorization"] == received_headers["Authorization"]
        assert urlsplit(requests[-1]["target"]).path == "/v1/responses"
        before = len(requests)
        await runtime.refresh_native_models("fixture", etag='"first"')
        assert len(requests) == before
        changed = native_model(display_name="Updated", context_window=180_000,
            model_messages={"instructions_template": "provider-owned instructions"}, input_modalities=[],
            upgrade={"model": "native-upgrade", "migration_markdown": "Literal migration", "retirement_at": "2026-12-10T00:00:00Z"},
            available_access_programs={"cyber": ["standard", "future_program", "daybreak_blue"]})
        current.update(models=[changed], etag='"second"')
        await runtime.refresh_native_models("fixture", strategy=RefreshStrategy.ONLINE)
        model = runtime.get_model("fixture", slug)
        assert model.name == "Updated" and model.context_window == 180_000 and model.input == ()
        assert model.extra["model_messages"] == changed["model_messages"]
        assert runtime.resolve_adapter_spec("fixture", slug).model.extra == model.extra
        assert all("If-None-Match" not in request["headers"] for request in requests)
        cfg = SimpleNamespace(config_layer_stack=SimpleNamespace(effective_config=lambda: deepcopy(settings)),
            llm=load_llm_settings(settings, resolve_credentials=False, cwd=isolated))
        monkeypatch.setattr(app_server, "load_config", lambda **_: cfg)
        listing = await app_server.AppServerService.handle_model_list(SimpleNamespace(default_workspace=isolated),
            {"modelProvider": "fixture", "refreshStrategy": "offline"}, None)
        assert listing["data"][0]["displayName"] == "Updated"
        assert listing["data"][0]["inputModalities"] == []
        assert listing["data"][0]["supportedReasoningEfforts"][0]["description"] == changed["supported_reasoning_levels"][0]["description"]
        assert listing["data"][0]["upgradeInfo"] == {"model": "native-upgrade", "upgradeCopy": None,
            "modelLink": None, "migrationMarkdown": "Literal migration", "retirementAt": 1796860800}
        assert listing["data"][0]["availableAccessPrograms"] == {"cyber": ["standard", "daybreak_blue"]}
        assert len(requests) == before + 1
        # Successful empty responses replace both memory and durable catalogs.
        current.update(models=[], etag='"empty"')
        await runtime.refresh_native_models("fixture", strategy=RefreshStrategy.ONLINE)
        assert runtime.get_models("fixture") == ()
        cold = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=isolated)
        try:
            assert cold.get_models("fixture") == ()
            assert cold._native_catalog("fixture").entry.native_models == []
            listing = await app_server.AppServerService.handle_model_list(SimpleNamespace(default_workspace=isolated),
                {"modelProvider": "fixture", "refreshStrategy": "offline"}, None)
            assert listing == {"data": [], "nextCursor": None}
        finally:
            cold.retire()
        document = json.loads((isolated / "models_cache.json").read_text())
        assert document["models"] == [] and document["etag"] == '"empty"'
        assert "native-owner-key" not in json.dumps(document)
        # The catalog producer and inference consumer share one external bearer owner.
        counter = isolated / "command-calls.txt"
        command_settings = deepcopy(settings)
        entry = command_settings["model_providers"]["fixture"]
        entry.pop("env_key")
        entry["auth"] = {"command": sys.executable, "args": ["-c",
            "import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.write_text(p.read_text()+'x' if p.exists() else 'x'); print('command-owner-key')",
            str(counter)], "refresh_interval_ms": 0}
        current.update(models=[native_model()], etag='"command"')
        command_runtime = ModelRuntime(settings_snapshot=command_settings, provider_configs={}, cwd=isolated)
        try:
            await command_runtime.refresh_native_models("fixture", strategy=RefreshStrategy.ONLINE)
            command_spec = command_runtime.resolve_adapter_spec("fixture", slug)
            assert command_spec.request_auth is command_runtime._command_auth_owner("fixture")
            command_adapter = _build_registered_provider_adapter(command_spec)
            try:
                await command_adapter._create_responses_request({"model": slug, "input": []})
            finally:
                await command_adapter.aclose()
            assert counter.read_text() == "x"
            assert [{name.lower(): value for name, value in request["headers"].items()}["authorization"]
                for request in requests[-2:]] == ["Bearer command-owner-key", "Bearer command-owner-key"]
        finally:
            command_runtime.retire()
    finally:
        runtime.retire()
        await asyncio.to_thread(server.shutdown)
        server.server_close()
        thread.join(timeout=2)


def capture_fixture(*, explicit=True):
    state = {"provider": {"name": "OpenAI", "requires_openai_auth": True,
        "base_url": None, "headers": {"x-project": "one"}, "query_params": {"deployment": "one"}},
        "credential": {"type": "api_key"}, "auth": {"api_key": "opaque-one"}}
    if explicit:
        state["provider"]["model_catalog_url"] = "https://chatgpt.com/full/catalog?existing=one"
    return state, lambda: (deepcopy(state["provider"]), deepcopy(state["credential"]), deepcopy(state["auth"]))


def test_native_identity_tracks_routing_and_stable_account_without_token_rotation():
    state, capture = capture_fixture()
    original = compute_native_models_cache_identity(*capture())
    state["auth"]["api_key"] = "opaque-two"
    assert compute_native_models_cache_identity(*capture()) != original
    state["credential"] = {"type": "oauth", "auth_mode": "chatgpt", "account_id": "account",
        "chatgpt_user_id": "user", "account_email": "one@example.com", "account_plan_type": "team"}
    stable = compute_native_models_cache_identity(*capture())
    state["auth"]["api_key"] = "rotated"
    assert compute_native_models_cache_identity(*capture()) == stable
    for key, value in (("account_id", "other"), ("chatgpt_user_id", "other"),
                       ("account_email", "two@example.com"), ("account_plan_type", "plus")):
        original_value = state["credential"][key]
        state["credential"][key] = value
        assert compute_native_models_cache_identity(*capture()) != stable
        state["credential"][key] = original_value
    state["provider"]["model_catalog_url"] += "&region=other"
    assert compute_native_models_cache_identity(*capture()) != stable
    state["provider"]["env_key"] = "EXPLICIT_KEY"
    explicit = compute_native_models_cache_identity(*capture())
    state["credential"]["account_id"] = "unrelated-login"
    assert compute_native_models_cache_identity(*capture()) == explicit
    state["auth"]["api_key"] = "new-explicit-key"
    assert compute_native_models_cache_identity(*capture()) != explicit


@pytest.mark.asyncio
@pytest.mark.parametrize("explicit", [True, False])
async def test_native_default_codex_route_failure_preservation_and_explicit_invalidation(isolated, monkeypatch, explicit):
    state, capture = capture_fixture(explicit=explicit)
    response = {"status": 200, "models": [native_model()], "etag": '"one"'}
    requests = []
    def send(request):
        requests.append(request)
        return httpx.Response(response["status"], json={"models": response["models"]}, headers={"ETag": response["etag"]})
    monkeypatch.setattr(helpers, "application_http_client", lambda *args, **kwargs: httpx.AsyncClient(transport=httpx.MockTransport(send)))
    async def auth():
        pass
    owner = NativeModelsCatalog(capture=capture, refresh_auth=auth,
        cache=FileModelsCache(cache_path=isolated / "catalog.json"), client_version="1.2.3")
    await owner.refresh(RefreshStrategy.ONLINE)
    first_entry = owner.entry
    assert requests[0].headers["Authorization"] == "Bearer opaque-one"
    assert "if-none-match" not in requests[0].headers
    if explicit:
        assert requests[0].url.path == "/full/catalog"
        assert requests[0].url.params["existing"] == "one"
    else:
        assert requests[0].url.host == "chatgpt.com" and requests[0].url.path == "/backend-api/codex/models"
    assert requests[0].url.params["client_version"] == "1.2.3"
    response["status"] = 503
    with pytest.raises(NativeModelsCatalogError):
        await owner.refresh(RefreshStrategy.ONLINE)
    assert owner.entry is first_entry and owner.entry.fetched_at == first_entry.fetched_at
    response["status"] = 401
    with pytest.raises(NativeModelsCatalogError) as error:
        await owner.refresh(RefreshStrategy.ONLINE)
    assert "opaque-one" not in str(error.value) and "existing" not in str(error.value)
    if explicit:
        assert owner.entry.models == [] and owner.entry.is_invalidated()
        assert owner.cache.load("1.2.3", identity=first_entry.identity) is None
    else:
        assert owner.entry is first_entry


@pytest.mark.asyncio
async def test_native_gate_hides_old_cache_and_identity_fence_rejects_late_response(isolated, monkeypatch):
    state, capture = capture_fixture()
    started, release = asyncio.Event(), asyncio.Event()
    async def send(request):
        started.set()
        await release.wait()
        return httpx.Response(200, json={"models": [native_model()]})
    monkeypatch.setattr(helpers, "application_http_client", lambda *args, **kwargs: httpx.AsyncClient(transport=httpx.MockTransport(send)))
    async def auth():
        pass
    owner = NativeModelsCatalog(capture=capture, refresh_auth=auth,
        cache=FileModelsCache(cache_path=isolated / "fenced.json"), client_version="1.2.3")
    refresh = asyncio.create_task(owner.refresh(RefreshStrategy.ONLINE))
    await started.wait()
    state["auth"]["api_key"] = "different-owner"
    release.set()
    await refresh
    assert owner.entry is None and not owner.cache.cache_path.exists()
    await owner.refresh(RefreshStrategy.ONLINE)
    assert owner.entry is not None
    state["provider"]["api_key_model_discovery_enabled"] = False
    assert owner.selected_models() == [] and not owner.load_cached()
    cold = NativeModelsCatalog(capture=capture, refresh_auth=auth, cache=owner.cache, client_version="1.2.3")
    assert not cold.load_cached() and cold.entry is None


def test_native_cache_reads_only_current_top_snapshot(isolated):
    cache = FileModelsCache(cache_path=isolated / "single-snapshot.json")
    record = helpers.parse_native_model_catalog({"models": [native_model()]}, explicit=True)[0]
    native = ModelsCacheEntry(fetched_at=datetime.now(timezone.utc).isoformat(),
        models=[record["slug"]], native_models=[record], client_version="1.2.3", identity="a" * 64, etag="")
    legacy = ModelsCacheEntry(fetched_at=native.fetched_at, models=["legacy"],
        client_version="1.2.3", identity="v1:legacy:partition")
    # A previous native partition under a legacy settings-form top entry is not
    # the selected native snapshot, even if version, identity and TTL match.
    document = legacy.to_dict()
    document["entries"] = {native.identity: native.to_dict(), legacy.identity: legacy.to_dict()}
    cache.cache_path.write_text(json.dumps(document))
    assert cache.load("1.2.3", identity=native.identity) is None
    assert cache.load("1.2.3", identity=legacy.identity).models == ["legacy"]
    cache.store(native)
    document = json.loads(cache.cache_path.read_text())
    assert "entries" not in document
    assert cache.load("1.2.3", identity=native.identity).native_models == [record]
    assert cache.load("1.2.3", identity=native.identity).etag == ""
    assert cache.load("1.2.3", identity="b" * 64) is None
    document["model_metadata"] = {record["slug"]: {"model_messages": {"instructions_template": "ignored legacy injection"}}}
    cache.cache_path.write_text(json.dumps(document))
    assert cache.load("1.2.3", identity=native.identity).model_metadata[record["slug"]] == record


@pytest.mark.asyncio
async def test_native_online_if_uncached_checks_disk_ttl_with_warm_memory(isolated, monkeypatch):
    state, capture = capture_fixture()
    requests = []
    def send(request):
        requests.append(request)
        return httpx.Response(200, json={"models": [native_model(display_name="Online replacement")]})
    monkeypatch.setattr(helpers, "application_http_client", lambda *args, **kwargs:
        httpx.AsyncClient(transport=httpx.MockTransport(send)))
    async def auth():
        pass
    cache = FileModelsCache(cache_path=isolated / "expired.json")
    old = native_model(display_name="Warm expired metadata")
    entry = ModelsCacheEntry(fetched_at=(datetime.now(timezone.utc) - timedelta(seconds=301)).isoformat(),
        models=[old["slug"]], native_models=[old], client_version="1.2.3",
        identity=compute_native_models_cache_identity(*capture()))
    cache.store(entry)
    owner = NativeModelsCatalog(capture=capture, refresh_auth=auth, cache=cache, client_version="1.2.3")
    owner.entry = entry
    await owner.refresh(RefreshStrategy.IN_MEMORY)
    await owner.refresh(RefreshStrategy.OFFLINE)
    assert requests == [] and owner.entry is entry
    await owner.refresh(RefreshStrategy.ONLINE_IF_UNCACHED)
    assert len(requests) == 1 and owner.entry.native_models[0]["display_name"] == "Online replacement"
    await owner.refresh(RefreshStrategy.ONLINE_IF_UNCACHED)
    assert len(requests) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("statuses,retry_after,expected_delays", [
    ([503, 503, 200], None, [0.2, 0.4]),
    ([503, 200], "2", [2.0]),
    ([503, 200], "Tue, 08 Dec 2026 00:00:02 GMT", [2.0]),
    ([503, 200], "0.25", [0.2]),
    ([429], "2", []),
    ([503, 503, 503], None, [0.2, 0.4]),
])
async def test_native_http_retry_policy_and_server_advice(isolated, monkeypatch, statuses, retry_after, expected_delays):
    requests, delays = [], []
    def send(request):
        requests.append(request)
        headers = {"Retry-After": retry_after} if retry_after is not None else {}
        return httpx.Response(statuses[len(requests) - 1], headers=headers, json={"models": [native_model()]})
    monkeypatch.setattr(helpers, "application_http_client", lambda *args, **kwargs:
        httpx.AsyncClient(transport=httpx.MockTransport(send), follow_redirects=kwargs["follow_redirects"]))
    monkeypatch.setattr(provider_service.random, "uniform", lambda *_: 1.0)
    monkeypatch.setattr(provider_service, "_utc_now", lambda: datetime(2026, 12, 8, tzinfo=timezone.utc))
    async def sleep(delay):
        delays.append(delay)
    monkeypatch.setattr(provider_service.asyncio, "sleep", sleep)
    provider = {"name": "Fixture", "model_catalog_url": "https://catalog.example/models", "request_max_retries": 2}
    if statuses[-1] == 200:
        models, _ = await provider_service.fetch_native_models_http(provider, {"api_key": "secret"}, client_version="1.2.3")
        assert models[0]["slug"] == SOURCE_MODEL["slug"]
    else:
        with pytest.raises(NativeModelsCatalogError) as error:
            await provider_service.fetch_native_models_http(provider, {"api_key": "secret"}, client_version="1.2.3")
        assert error.value.status_code == statuses[-1]
    assert len(requests) == len(statuses) and delays == expected_delays


@pytest.mark.asyncio
@pytest.mark.parametrize("explicit", [True, False])
async def test_native_originator_identity_headers_and_redirect_policy(isolated, monkeypatch, explicit):
    state, capture = capture_fixture(explicit=explicit)
    state["provider"]["headers"]["Originator"] = "configured-owner"
    state["auth"]["headers"] = {"Originator": "configured-owner"}
    requests, options = [], []
    def send(request):
        requests.append(request)
        if request.url.path != "/redirected":
            return httpx.Response(302, headers={"Location": "https://chatgpt.com/redirected"})
        return httpx.Response(200, json={"models": [native_model()]})
    def client(*args, **kwargs):
        options.append(kwargs)
        return httpx.AsyncClient(transport=httpx.MockTransport(send), follow_redirects=kwargs["follow_redirects"])
    monkeypatch.setattr(helpers, "application_http_client", client)
    async def auth():
        pass
    cache = FileModelsCache(cache_path=isolated / "originator.json")
    owner = NativeModelsCatalog(capture=capture, refresh_auth=auth, cache=cache,
        client_version="1.2.3", originator="codex_work_cca")
    other = NativeModelsCatalog(capture=capture, refresh_auth=auth, cache=cache,
        client_version="1.2.3", originator="chatgpt_cca")
    unknown = NativeModelsCatalog(capture=capture, refresh_auth=auth, cache=cache,
        client_version="1.2.3", originator="unbounded-custom-partition")
    assert unknown.originator is None and unknown.cache is cache
    assert unknown._identity() == compute_native_models_cache_identity(*capture())
    assert owner._identity() != other._identity()
    if explicit:
        with pytest.raises(NativeModelsCatalogError) as error:
            await owner.refresh(RefreshStrategy.ONLINE)
        assert error.value.status_code == 302 and len(requests) == 1
        assert not owner.cache.cache_path.exists()
    else:
        await owner.refresh(RefreshStrategy.ONLINE)
        assert len(requests) == 2 and owner.entry.native_models[0]["slug"] == SOURCE_MODEL["slug"]
    assert options[0]["follow_redirects"] is not explicit
    assert requests[0].headers["originator"] == "codex_work_cca"
    assert requests[0].headers["Authorization"] == "Bearer opaque-one"
    assert owner.cache.cache_path.name == "originator.codex_work_cca.json"


@pytest.mark.asyncio
async def test_model_list_configuration_retires_previous_request_before_cache_publication(isolated, monkeypatch):
    started, release = asyncio.Event(), asyncio.Event()
    requests = []
    settings = {"model_provider": "fixture", "model": SOURCE_MODEL["slug"], "features": {"hooks": False},
        "model_providers": {"fixture": {"name": "Fixture", "wire_api": "responses",
            "model_catalog_url": "https://catalog.example/old", "env_key": "NATIVE_CATALOG_KEY"}}}
    def config(**_):
        snapshot = deepcopy(settings)
        return SimpleNamespace(config_layer_stack=SimpleNamespace(effective_config=lambda: snapshot),
            llm=load_llm_settings(snapshot, resolve_credentials=False, cwd=isolated))
    async def send(request):
        requests.append(request)
        if request.url.path == "/old":
            started.set()
            await release.wait()
        return httpx.Response(200, json={"models": [native_model(display_name=request.url.path)]})
    monkeypatch.setattr(app_server, "load_config", config)
    monkeypatch.setattr(helpers, "application_http_client", lambda *args, **kwargs:
        httpx.AsyncClient(transport=httpx.MockTransport(send)))
    service = SimpleNamespace(default_workspace=isolated)
    old_request = asyncio.create_task(app_server.AppServerService.handle_model_list(service,
        {"refreshStrategy": "online"}, None))
    await asyncio.wait_for(started.wait(), timeout=2)
    old_runtime = service._model_list_runtimes[isolated][1]
    settings["model_providers"]["fixture"]["model_catalog_url"] = "https://catalog.example/new"
    current = await app_server.AppServerService.handle_model_list(service, {"refreshStrategy": "online"}, None)
    assert current["data"][0]["displayName"] == "/new" and not old_runtime.active
    release.set()
    with pytest.raises(app_server.JsonRpcError, match="settings changed"):
        await old_request
    document = json.loads((isolated / "models_cache.json").read_text())
    assert document["models"][0]["display_name"] == "/new"
    service._model_list_runtimes[isolated][1].retire()


@pytest.mark.asyncio
async def test_model_list_temporary_provider_does_not_replace_active_disk_snapshot(isolated, monkeypatch):
    settings = {"model_provider": "active", "model": SOURCE_MODEL["slug"], "features": {"hooks": False},
        "model_providers": {name: {"name": name, "wire_api": "responses", "env_key": "NATIVE_CATALOG_KEY",
            "model_catalog_url": "https://catalog.example/" + name} for name in ("active", "temporary")}}
    cfg = SimpleNamespace(config_layer_stack=SimpleNamespace(effective_config=lambda: deepcopy(settings)),
        llm=load_llm_settings(settings, resolve_credentials=False, cwd=isolated))
    monkeypatch.setattr(app_server, "load_config", lambda **_: cfg)
    monkeypatch.setattr(helpers, "application_http_client", lambda *args, **kwargs:
        httpx.AsyncClient(transport=httpx.MockTransport(lambda request:
            httpx.Response(200, json={"models": [native_model(display_name=request.url.path)]}))))
    service = SimpleNamespace(default_workspace=isolated)
    listing = await app_server.AppServerService.handle_model_list(service, {"refreshStrategy": "online"}, None)
    assert listing["data"][0]["displayName"] == "/active"
    before = (isolated / "models_cache.json").read_bytes()
    listing = await app_server.AppServerService.handle_model_list(service,
        {"modelProvider": "temporary", "refreshStrategy": "online"}, None)
    assert listing["data"][0]["displayName"] == "/temporary"
    assert (isolated / "models_cache.json").read_bytes() == before
    assert service._model_list_runtimes[isolated][1].active
    service._model_list_runtimes[isolated][1].retire()


@pytest.mark.asyncio
@pytest.mark.parametrize("api_key,expected_host", [
    ("sk-proj-regular", "chatgpt.com"), ("sk-proj-fedramp-fixture", "gov.chatgpt.com")])
async def test_builtin_catalog_version_environment_headers_and_fedramp_route(isolated, monkeypatch, api_key, expected_host):
    from backend.version import __version__
    monkeypatch.setenv("OPENAI_ORGANIZATION", "native-organization")
    monkeypatch.setenv("OPENAI_PROJECT", "native-project")
    monkeypatch.setattr(ModelRuntime, "_stored_credential", lambda *_: {
        "type": "api_key", "key": api_key, "is_fedramp_account": api_key.startswith("sk-proj-fedramp-")})
    requests = []
    def send(request):
        requests.append(request)
        return httpx.Response(200, json={"models": [native_model()]})
    monkeypatch.setattr(helpers, "application_http_client", lambda *args, **kwargs:
        httpx.AsyncClient(transport=httpx.MockTransport(send)))
    settings = {"model_provider": "openai", "model": SOURCE_MODEL["slug"], "features": {"hooks": False}}
    runtime = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=isolated)
    try:
        await runtime.refresh_native_models("openai", strategy=RefreshStrategy.ONLINE)
        request = requests[0]
        assert request.url.host == expected_host and request.url.path == "/backend-api/codex/models"
        assert request.headers["version"] == __version__ and request.url.params["client_version"] == __version__
        assert request.headers["OpenAI-Organization"] == "native-organization"
        assert request.headers["OpenAI-Project"] == "native-project"
        assert request.headers["Authorization"] == "Bearer " + api_key
        selected = runtime.get_models("openai")
        assert [model.id for model in selected] == [SOURCE_MODEL["slug"]]
        assert selected[0].extra["model_messages"] == SOURCE_MODEL["model_messages"]
    finally:
        runtime.retire()


def test_native_fedramp_gates_preserve_custom_command_and_primary_credentials():
    credential = {"type": "api_key", "is_fedramp_account": True}
    key = {"api_key": "sk-proj-fedramp-fixture"}
    for provider in ({"name": "Fixture", "requires_openai_auth": True},
            {"name": "OpenAI", "auth": {"command": "token"}},
            {"name": "OpenAI", "requires_openai_auth": False}):
        assert provider_service.native_models_resolved_base_url(provider, credential, key) == "https://api.openai.com/v1"
    explicit = {"name": "OpenAI", "requires_openai_auth": False, "experimental_bearer_token": "token"}
    assert provider_service.native_models_resolved_base_url(explicit, None, key) == "https://gov.api.openai.com/v1"
    explicit["base_url"] = "https://configured.example/v1"
    assert provider_service.native_models_resolved_base_url(explicit, credential, key) == explicit["base_url"]


def test_native_model_lookup_uses_exact_explicit_metadata_and_synthetic_missing_slugs(isolated):
    settings = {"model_provider": "fixture", "model": SOURCE_MODEL["slug"], "features": {"hooks": False},
        "model_providers": {"fixture": {"name": "Fixture", "wire_api": "responses", "env_key": "NATIVE_CATALOG_KEY",
            "model_catalog_url": "https://catalog.example/models"}}}
    runtime = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=isolated)
    try:
        owner = runtime._native_catalog("fixture")
        record = helpers.parse_native_model_catalog({"models": [native_model(context_window=180_000)]}, explicit=True)[0]
        owner.entry = ModelsCacheEntry(fetched_at=datetime.now(timezone.utc).isoformat(), models=[record["slug"]],
            native_models=[record], identity=owner._identity(), client_version=owner.client_version)
        assert runtime.get_model("fixture", record["slug"]).context_window == 180_000
        literal_slug = record["slug"] + "-future"
        synthetic = runtime.resolve_adapter_spec("fixture", literal_slug).model
        assert synthetic.id == literal_slug and synthetic.context_window == 272_000
        assert synthetic.context_window_source == "native_fallback_model_info" and not synthetic.context_window_verified
        assert synthetic.extra["model_messages"] != record["model_messages"]
        assert synthetic.reasoning_effort_levels == () and synthetic.extra["visibility"] == "none"
        assert [model.id for model in runtime.get_models("fixture")] == [record["slug"]]
    finally:
        runtime.retire()


def test_native_default_model_lookup_keeps_literal_slug_and_longest_prefix_metadata(isolated):
    runtime = ModelRuntime(settings_snapshot={"model_provider": "openai", "features": {"hooks": False}},
        provider_configs={}, cwd=isolated)
    try:
        records = runtime._native_catalog("openai").selected_models()
        source = next(record for record in records if record["slug"] == "gpt-6.1-sol")
        for slug in ("gpt-6.1-sol-future", "custom/gpt-6.1-sol-future"):
            model = runtime.resolve_adapter_spec("openai", slug).model
            assert model.id == slug and model.extra["model_messages"] == source["model_messages"]
            assert model.context_window == source["context_window"]
        for slug in (" custom/gpt-6.1-sol-future ", "one/two/gpt-6.1-sol-future"):
            model = runtime.resolve_adapter_spec("openai", slug).model
            assert model.id == slug and model.context_window_source == "native_fallback_model_info"
    finally:
        runtime.retire()


def test_actual_runtime_preserves_catalog_origin_and_reviewer_parent_fallback(isolated):
    runtime = ModelRuntime(settings_snapshot={"model_provider": "openai", "features": {"hooks": False}},
        provider_configs={}, cwd=isolated)
    try:
        owner = runtime._native_catalog("openai")
        bundled = owner.selected_models()
        reviewer = next(record for record in bundled if record["slug"] == "codex-auto-review")
        parent_model = runtime.get_model("openai", "gpt-5.5")
        parent = SimpleNamespace(model_info=parent_model, provider="openai", model="gpt-5.5",
            model_runtime=runtime, llm=None, thinking_level="medium")
        assert all(model.origin is ModelOrigin.BUNDLED for model in runtime.get_models("openai"))
        fallback = select_review_model(parent, runtime.get_models("openai"))
        assert fallback.model == parent.model and fallback.model_info is parent_model
        assert not fallback.catalog_contains_auto_review
        provider_record = {**deepcopy(reviewer), "display_name": "Provider reviewer"}
        owner.entry = ModelsCacheEntry(fetched_at=datetime.now(timezone.utc).isoformat(), models=[reviewer["slug"]],
            native_models=[provider_record], identity=owner._identity(), client_version=owner.client_version)
        catalog = owner.model_catalog()
        origins = {entry.model["slug"]: entry.origin for entry in catalog}
        assert origins[reviewer["slug"]] is ModelOrigin.PROVIDER
        assert origins["gpt-5.5"] is ModelOrigin.BUNDLED
        assert owner.selected_models() == [dict(entry.model) for entry in catalog]
        assert all("origin" not in record for record in owner.selected_models())
        picked = select_review_model(parent, runtime.get_models("openai"))
        assert picked.model == reviewer["slug"] and picked.catalog_contains_auto_review
        assert picked.model_info.origin is ModelOrigin.PROVIDER
        for slug in (reviewer["slug"] + "-future", "fixture/" + reviewer["slug"] + "-future"):
            assert runtime.get_model("openai", slug).origin is ModelOrigin.PROVIDER
        assert runtime.get_model("openai", "unlisted-future-model").origin is ModelOrigin.SYNTHETIC
        owner.cache.store(owner.entry)
        disk = json.loads(owner.cache.cache_path.read_text())
        assert "origin" not in disk and all("origin" not in record for record in disk["models"])
        assert owner.cache.load(owner.client_version, identity=owner._identity()).native_models == [provider_record]
        owner.entry = replace(owner.entry, identity="stale-provider-identity")
        assert all(entry.origin is ModelOrigin.BUNDLED for entry in owner.model_catalog())
        assert not select_review_model(parent, runtime.get_models("openai")).catalog_contains_auto_review
    finally:
        runtime.retire()


@pytest.mark.parametrize("credential,backend", [
    (None, False),
    ({"type": "oauth", "access": "ordinary-oauth"}, False),
    ({"type": "oauth", "auth_mode": "chatgpt", "access": "backend-auth"}, True),
    ({"type": "oauth", "auth_mode": "chatgptAuthTokens", "access": "backend-tokens"}, True),
    ({"type": "api_key", "key": "fixture-key", "auth_mode": "chatgpt"}, False),
])
def test_actual_runtime_review_api_support_uses_real_auth_mode(isolated, monkeypatch, credential, backend):
    monkeypatch.setattr(ModelRuntime, "_stored_credential", lambda *_: deepcopy(credential))
    runtime = ModelRuntime(settings_snapshot={"model_provider": "openai", "features": {"hooks": False}},
        provider_configs={}, cwd=isolated)
    try:
        owner = runtime._native_catalog("openai")
        reviewer = next(record for record in owner.fallback_models if record["slug"] == "codex-auto-review")
        record = {**deepcopy(reviewer), "supported_in_api": False}
        owner.entry = ModelsCacheEntry(fetched_at=datetime.now(timezone.utc).isoformat(), models=[record["slug"]],
            native_models=[record], identity=owner._identity(), client_version=owner.client_version)
        parent = SimpleNamespace(model_info=runtime.get_model("openai", "gpt-5.5"), provider="openai", model="gpt-5.5",
            model_runtime=runtime, llm=None, thinking_level="medium")
        assert runtime.current_auth_uses_codex_backend("openai") is backend
        picked = select_review_model(parent, runtime.get_models("openai"))
        assert picked.catalog_contains_auto_review is backend
        assert picked.model == (record["slug"] if backend else parent.model)
    finally:
        runtime.retire()
