from __future__ import annotations

import hashlib
from types import SimpleNamespace

import pytest
from fastapi import Response
from starlette.requests import Request

from backend.api import routes_health


def _make_request(*, headers: dict[str, str] | None = None, client_host: str = "127.0.0.1") -> Request:
    raw_headers = [
        (key.lower().encode("latin-1"), value.encode("latin-1"))
        for key, value in (headers or {}).items()
    ]
    return Request({
        "type": "http",
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": "/readyz",
        "raw_path": b"/readyz",
        "query_string": b"",
        "headers": raw_headers,
        "client": (client_host, 54321),
        "server": ("127.0.0.1", 8000),
    })


@pytest.mark.parametrize("endpoint,canonical", [
    ("http://LOCALHOST:9347/", "http://localhost:9347"),
    ("http://127.0.0.1:9347", "http://127.0.0.1:9347"),
    ("http://[::1]:9347/", "http://[::1]:9347"),
    ("http://127.0.0.1:80/", "http://127.0.0.1"),
])
@pytest.mark.asyncio
async def test_readiness_attests_actual_private_host_environment_without_secret_values(monkeypatch, endpoint, canonical):
    secret = "private-host-token"
    runtime_token = "runtime-auth-token"
    monkeypatch.setenv("MINICODE_RUNTIME_TOKEN", runtime_token)
    monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_ENDPOINT", endpoint)
    monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_TOKEN", secret)
    monkeypatch.setattr(routes_health._state, "bootstrap", SimpleNamespace(config=object()))
    response = Response()
    readiness = await routes_health.readiness_check(_make_request(headers={"x-minicode-token": runtime_token}), response)
    assert readiness["desktop_bridge_fingerprint"] == hashlib.sha256(f"{canonical}\0{secret}".encode()).hexdigest()
    assert secret not in repr(readiness) and endpoint not in repr(readiness)
    assert readiness["ready"] and response.status_code == 200


@pytest.mark.asyncio
async def test_readiness_omits_desktop_bridge_fingerprint_when_unauthorized(monkeypatch):
    secret = "private-host-token"
    monkeypatch.setenv("MINICODE_RUNTIME_TOKEN", "runtime-auth-token")
    monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_ENDPOINT", "http://127.0.0.1:9347")
    monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_TOKEN", secret)
    monkeypatch.setattr(routes_health._state, "bootstrap", SimpleNamespace(config=object()))

    for headers in ({}, {"x-minicode-token": "wrong-token"}):
        response = Response()
        readiness = await routes_health.readiness_check(_make_request(headers=headers), response)
        assert response.status_code == 200
        assert readiness == {"status": "ok", "ready": True}
        assert "desktop_bridge_fingerprint" not in readiness


def test_headless_runtime_does_not_claim_a_desktop_host_binding(monkeypatch):
    monkeypatch.delenv("MINICODE_EMBEDDED_BROWSER_ENDPOINT", raising=False)
    monkeypatch.delenv("MINICODE_EMBEDDED_BROWSER_TOKEN", raising=False)
    assert routes_health._desktop_bridge_fingerprint() == ""


def test_attestation_hashes_the_actual_private_token_used_by_backend_transports(monkeypatch):
    endpoint = "http://127.0.0.1:9347"
    token = " private-host-token "
    monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_ENDPOINT", endpoint)
    monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_TOKEN", token)
    assert routes_health._desktop_bridge_fingerprint() == hashlib.sha256(f"{endpoint}\0{token}".encode()).hexdigest()
