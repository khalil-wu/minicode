"""ModelProviderInfo Option strings through native catalog and inference HTTP."""
import asyncio
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import threading

import pytest

from backend.config_helpers import SettingsError, load_llm_settings
from backend.llm.model_runtime import ModelRuntime
from backend.llm.oss_providers import (
    extract_model_provider_overrides, get_configured_model_provider_settings,
)
from backend.services.llm_adapter_factory import _build_registered_provider_adapter
from backend.services.llm_provider_service import RefreshStrategy
from backend.tests.responses.test_responses_websocket import terminal


SOURCE_MODEL = json.loads(Path(__file__).parents[1].joinpath("fixtures",
    "source_native_model_info.json").read_text())["model_info"]


def source_settings(base_url, **options):
    return {"model_provider": "fixture", "model": SOURCE_MODEL["slug"],
        "features": {"hooks": False}, "model_providers": {"fixture": {
            "name": "Fixture", "base_url": base_url, "wire_api": "responses", **options}}}


@pytest.mark.parametrize("value", ["", " ", "  literal\tvalue  "])
def test_source_option_strings_are_present_and_literal_before_resolution(tmp_path, value):
    options = {key: value for key in (
        "base_url", "env_key", "env_key_instructions", "experimental_bearer_token")}
    settings = source_settings(value, **{k: v for k, v in options.items() if k != "base_url"})
    overrides = extract_model_provider_overrides("fixture", settings, cwd=tmp_path)
    assert {key: overrides.get(key) for key in options} == options
    assert all(key in overrides for key in options)
    projected = load_llm_settings(settings, resolve_credentials=False, cwd=tmp_path)
    assert projected.base_url == value
    assert projected.env_key == value and projected.env_key_instructions == value


@pytest.mark.parametrize("env_key", ["", " ", "SOURCE_LITERAL_MISSING"])
def test_source_missing_env_option_cannot_fall_back_to_bearer(tmp_path, monkeypatch, env_key):
    monkeypatch.delenv(env_key, raising=False)
    settings = source_settings("http://127.0.0.1:1/v1", env_key=env_key,
        env_key_instructions="  Keep the source instructions verbatim.  ",
        experimental_bearer_token="owned-fallback-must-not-run")
    with pytest.raises(SettingsError) as failure:
        load_llm_settings(settings, resolve_credentials=True, cwd=tmp_path)
    assert str(failure.value) == (f"Missing environment variable: `{env_key}`. "
        "  Keep the source instructions verbatim.  ")


@pytest.mark.parametrize("instructions", [None, "", " ", "  literal instructions  "])
def test_source_env_error_keeps_instruction_option_presence_and_literal_value(tmp_path, monkeypatch, instructions):
    monkeypatch.delenv("SOURCE_LITERAL_INSTRUCTIONS", raising=False)
    options = {} if instructions is None else {"env_key_instructions": instructions}
    settings = source_settings("http://127.0.0.1:1/v1", env_key="SOURCE_LITERAL_INSTRUCTIONS", **options)
    with pytest.raises(SettingsError) as failure:
        load_llm_settings(settings, resolve_credentials=True, cwd=tmp_path)
    assert str(failure.value) == ("Missing environment variable: `SOURCE_LITERAL_INSTRUCTIONS`."
        + (" " + instructions if instructions is not None else ""))


@pytest.mark.parametrize("value", ["", " \t "])
def test_source_empty_env_value_cannot_fall_back_to_bearer(tmp_path, monkeypatch, value):
    monkeypatch.setenv("SOURCE_LITERAL_EMPTY", value)
    settings = source_settings("http://127.0.0.1:1/v1", env_key="SOURCE_LITERAL_EMPTY",
        experimental_bearer_token="owned-fallback-must-not-run")
    with pytest.raises(SettingsError, match="SOURCE_LITERAL_EMPTY"):
        load_llm_settings(settings, resolve_credentials=True, cwd=tmp_path)


@pytest.mark.parametrize("check_stored", [False, True])
def test_source_native_env_presence_does_not_use_vault_or_bearer(tmp_path, monkeypatch, check_stored):
    from backend.vault import EnvVault

    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path))
    monkeypatch.delenv("SOURCE_LITERAL_VAULT_DECOY", raising=False)
    vault_reads = []
    def vault_get(_vault, key):
        vault_reads.append(key)
        return "owned-vault-decoy"
    monkeypatch.setattr(EnvVault, "get", vault_get)
    settings = source_settings("http://127.0.0.1:1/v1", env_key="SOURCE_LITERAL_VAULT_DECOY",
        experimental_bearer_token="owned-fallback-must-not-run")
    redacted = get_configured_model_provider_settings("fixture", settings,
        resolve_credentials=False, check_stored_credentials=check_stored, cwd=tmp_path)
    assert redacted["api_key"] == "" and redacted["has_api_key"] is False
    with pytest.raises(SettingsError, match="SOURCE_LITERAL_VAULT_DECOY"):
        load_llm_settings(settings, resolve_credentials=True, cwd=tmp_path)
    assert vault_reads == []


@pytest.mark.asyncio
@pytest.mark.parametrize("kind,value", [
    ("env", "owned-environment-key"), ("bearer", "owned-bearer-key"),
    ("env", "  owned-environment-key  "),
    ("bearer", ""), ("bearer", " "), ("bearer", "  owned-bearer-key  "),
])
async def test_source_literal_auth_overrides_stored_login_on_actual_catalog_and_inference_http(
        tmp_path, monkeypatch, kind, value):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path))
    requests = []

    class Endpoint(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass
        def do_GET(self):
            requests.append({"method": "GET", "target": self.path, "headers": dict(self.headers),
                "authorization": self.headers.get("Authorization")})
            body = json.dumps({"models": [SOURCE_MODEL]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            requests.append({"method": "POST", "target": self.path, "headers": dict(self.headers),
                "authorization": self.headers.get("Authorization")})
            body = json.dumps(terminal("literal-auth-http")["response"]).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Endpoint)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    root = f"http://127.0.0.1:{server.server_port}"
    options = {"model_catalog_url": root + "/catalog"}
    if kind == "env":
        env_key = " SOURCE_LITERAL_KEY "
        monkeypatch.setenv(env_key, value)
        monkeypatch.setenv(env_key.strip(), "owned-trimmed-decoy")
        options.update(env_key=env_key, env_key_instructions=" source instructions ",
            experimental_bearer_token="owned-lower-priority-bearer")
    else:
        options["experimental_bearer_token"] = value
    settings = source_settings(root + "/v1", **options)
    stored = {"type": "oauth", "auth_mode": "chatgpt", "account_id": "owned-other-account",
        "chatgpt_user_id": "owned-other-user", "account_plan_type": "team", "access_token": "owned-stored-decoy",
        "_minicode_auth": {"api_key": "owned-stored-decoy"}}
    monkeypatch.setattr(ModelRuntime, "_stored_credential",
        lambda _, provider_id: deepcopy(stored) if provider_id == "fixture" else None)
    runtime = None
    try:
        projected = load_llm_settings(settings, resolve_credentials=True, cwd=tmp_path)
        assert projected.api_key == value
        runtime = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=tmp_path)
        await runtime.refresh_native_models("fixture", strategy=RefreshStrategy.ONLINE)
        spec = runtime.resolve_adapter_spec("fixture", SOURCE_MODEL["slug"])
        assert spec.api_key == value
        assert spec.headers["Authorization"] == "Bearer " + value
        if kind == "env":
            assert spec.env_key == env_key and spec.env_key_instructions == " source instructions "
        adapter = _build_registered_provider_adapter(spec)
        try:
            await adapter._create_responses_request({"model": SOURCE_MODEL["slug"], "input": []})
        finally:
            await adapter.aclose()
        assert [request["method"] for request in requests] == ["GET", "POST"]
        assert [request["authorization"] for request in requests] == ["Bearer " + value] * 2
        assert [request["target"] for request in requests] == [
            "/catalog?client_version=" + runtime._native_catalog("fixture").client_version,
            "/v1/responses"]
        (tmp_path / "actual-http-requests.json").write_text(json.dumps(requests, indent=2) + "\n")
        assert all("owned-stored-decoy" not in json.dumps(request) for request in requests)
        cache = json.loads((tmp_path / "models_cache.json").read_text())
        assert "owned-stored-decoy" not in json.dumps(cache)
        if value.strip():
            assert value not in json.dumps(cache)
    finally:
        if runtime is not None:
            runtime.retire()
        await asyncio.to_thread(server.shutdown)
        server.server_close()
        thread.join(timeout=2)


@pytest.mark.asyncio
@pytest.mark.parametrize("gateway_export", [False, True])
@pytest.mark.parametrize("same_origin", [False, True])
async def test_source_gateway_redirect_policy_reaches_actual_inference_http(
        tmp_path, monkeypatch, gateway_export, same_origin):
    """Config::http_client_factory and resolve_request select the same gateway policy."""
    from backend.llm.openai_adapter import OpenAIAdapter
    from backend.network.native import SourceTransportError

    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path))
    requests = []
    servers = []

    class Endpoint(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            self.reply({"models": [SOURCE_MODEL]})

        def reply(self, payload, status=200):
            body = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append({"port": self.server.server_port, "target": self.path,
                "headers": {key.lower(): value for key, value in self.headers.items()}, "body": body})
            if self.path == "/v1/responses":
                self.send_response(307)
                self.send_header("Location", self.server.redirect_target)
                self.send_header("Content-Length", "0")
                self.end_headers()
            else:
                self.reply(terminal("gateway-redirect-http")["response"])

    def start():
        server = ThreadingHTTPServer(("127.0.0.1", 0), Endpoint)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        servers.append((server, thread))
        return server, f"http://127.0.0.1:{server.server_port}"

    origin, root = start()
    _, destination = (origin, root) if same_origin else start()
    origin.redirect_target = destination + "/final"
    gateway = {"credential_export": {"command": "owned-export-fixture"}} if gateway_export else None
    options = {"model_catalog_url": root + "/catalog", "experimental_bearer_token": "owned-inference-token",
        "http_headers": {"X-Api-Key": "owned-gateway-header", "X-Public": "owned-public"}}
    if gateway is not None:
        options["gateway_oauth"] = gateway
    settings = source_settings(root + "/v1", **options)
    runtime = None
    try:
        projected = load_llm_settings(settings, resolve_credentials=True, cwd=tmp_path)
        assert projected.gateway_oauth == gateway
        runtime = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=tmp_path)
        await runtime.refresh_native_models("fixture", strategy=RefreshStrategy.ONLINE)
        spec = runtime.resolve_adapter_spec("fixture", SOURCE_MODEL["slug"])
        assert spec.gateway_oauth == gateway
        for adapter in (OpenAIAdapter(projected), _build_registered_provider_adapter(spec)):
            before = len(requests)
            try:
                assert adapter._http_client.source_options.sensitive_header_protection is gateway_export
                request = adapter._create_responses_request({"model": SOURCE_MODEL["slug"], "input": []})
                if gateway_export:
                    with pytest.raises(SourceTransportError) as failure:
                        await request
                    assert failure.value.variant == "Http" and failure.value.status_code == 307
                    assert len(requests) == before + 1
                else:
                    assert (await request).id == "gateway-redirect-http"
                    assert len(requests) == before + 2
                    final = requests[-1]
                    assert final["target"] == "/final"
                    assert final["headers"].get("authorization") == (
                        "Bearer owned-inference-token" if same_origin else None)
                    assert final["headers"]["x-public"] == "owned-public"
                assert requests[before]["headers"]["authorization"] == "Bearer owned-inference-token"
                assert requests[before]["headers"]["x-api-key"] == "owned-gateway-header"
            finally:
                await adapter.aclose()
        (tmp_path / "actual-http-requests.json").write_text(json.dumps(requests, indent=2) + "\n")
    finally:
        if runtime is not None:
            runtime.retire()
        for server, thread in servers:
            await asyncio.to_thread(server.shutdown)
            server.server_close()
            thread.join(timeout=2)
