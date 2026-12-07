from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
import sys

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from backend.services.official_agent_quotas import parse_codex_quota, sanitize_quota
from backend.services.official_agents_service import OfficialAgentsService


@pytest.mark.parametrize("minutes", [300, 10080, 1439, 41040, 43200, 45360, 525600, 0.5])
def test_retains_native_duration_through_repeated_public_sanitization(minutes):
    quota = parse_codex_quota({"rateLimits": {"limitId": "codex", "primary": {
        "usedPercent": 14.4, "windowDurationMins": minutes, "resetsAt": 1796700000,
    }}})
    assert quota is not None
    assert quota["windows"][0]["window_duration_mins"] == minutes
    assert sanitize_quota(sanitize_quota(quota)) == quota


@pytest.mark.parametrize("minutes", [None, True, False, "300", 0, -1, float("nan"), float("inf"), 10**400])
def test_rejects_non_native_duration_without_erasing_valid_legacy_rows(minutes):
    assert parse_codex_quota({"rateLimits": {"primary": {
        "usedPercent": 20, "windowDurationMins": minutes,
    }}}) is None
    quota = sanitize_quota({"windows": [{"id": "legacy", "label": "Legacy provider",
        "period": "unknown", "used_percent": 20, "window_duration_mins": minutes}]})
    assert quota is not None
    assert "window_duration_mins" not in quota["windows"][0]


@pytest.mark.asyncio
async def test_real_native_request_cache_and_http_serialization_keep_connection_ownership(tmp_path, monkeypatch):
    import backend.official_agents.runtime as runtime
    from backend.api import routes_official_agents

    monkeypatch.setattr(runtime, "supports_execution", lambda provider: provider == "codex")
    payloads: dict[str, dict] = {}
    calls: list[tuple[str, str]] = []

    class NativeClient:
        initialize_result = {"userAgent": "codex/source-duration-fixture"}
        notifications: asyncio.Queue

        def __init__(self, owner):
            self.owner = owner
            self.notifications = asyncio.Queue()

        async def request(self, method, params=None, timeout=30):
            calls.append((self.owner, method))
            if method == "account/read":
                return {"account": {"type": "chatgpt", "email": f"{self.owner}@example.test"}}
            if method == "model/list":
                return {"data": [{"id": "fixture-model", "model": "fixture-model"}], "nextCursor": None}
            if method == "account/rateLimits/read":
                return payloads[self.owner]
            return {}

    @asynccontextmanager
    async def factory(spec):
        yield NativeClient(Path(spec["profile_path"]).name)

    service = OfficialAgentsService(state_dir=tmp_path / "state", client_factory=factory)
    first = (await service.create({"provider": "codex", "binary_path": sys.executable}))["connection"]["id"]
    second = (await service.create({"provider": "codex", "binary_path": sys.executable}))["connection"]["id"]
    payloads[first] = {"rateLimits": {"limitId": "codex", "primary": {
        "usedPercent": 14, "windowDurationMins": 300,
    }, "secondary": {"usedPercent": 73, "windowDurationMins": 10080}}}
    payloads[second] = {"rateLimits": {"limitId": "codex", "primary": {
        "usedPercent": 42, "windowDurationMins": 43200,
    }}}
    try:
        for owner in (first, second):
            await service.start(owner, "refresh")
            await service._tasks[owner]
        monkeypatch.setattr(routes_official_agents, "get_official_agents_service", lambda: service)
        app = FastAPI()
        app.include_router(routes_official_agents.router)
        with TestClient(app) as client:
            rows = client.get("/api/official-agents").json()["connections"]
            by_id = {row["id"]: row for row in rows}
            assert [(row["used_percent"], row["window_duration_mins"]) for row in by_id[first]["quota"]["windows"]] == [(14, 300), (73, 10080)]
            assert [(row["used_percent"], row["window_duration_mins"]) for row in by_id[second]["quota"]["windows"]] == [(42, 43200)]
            assert client.get(f"/api/official-agents/{first}").json()["connection"]["quota"] == by_id[first]["quota"]
        assert calls == [(owner, method) for owner in (first, second) for method in
            ("account/read", "model/list", "account/rateLimits/read")]
        assert set(service._quotas) == {first, second}
    finally:
        await service.close()
