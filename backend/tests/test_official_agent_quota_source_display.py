from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
import sys

from fastapi import FastAPI
import httpx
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


@pytest.mark.parametrize("lookup", ["rateLimits", "rateLimitsByLimitId"])
@pytest.mark.parametrize(("minutes", "window_id", "secondary_used"), [
    (300, "five_hour", 87),
    (10_080, "seven_day", 87),
    (43_200, "window_43200m", 87),
    (525_600, "window_525600m", 21),
])
def test_retains_codex_primary_and_secondary_with_the_same_duration(lookup, minutes, window_id, secondary_used):
    bucket = {
        "limitId": "codex",
        "primary": {"usedPercent": 21, "windowDurationMins": minutes, "resetsAt": 1796700000},
        "secondary": {"usedPercent": secondary_used, "windowDurationMins": minutes, "resetsAt": 1796703600},
    }
    response = {lookup: bucket if lookup == "rateLimits" else {"codex": bucket}}
    quota = parse_codex_quota({"result": response})

    assert quota is not None
    windows = quota["windows"]
    assert [(w["id"], w["used_percent"], w["window_duration_mins"], w["resets_at"]) for w in windows] == [
        (window_id, 21, minutes, "2026-12-08T03:20:00Z"),
        (f"{window_id}_secondary", secondary_used, minutes, "2026-12-08T04:20:00Z"),
    ]
    assert windows[0]["label"] == windows[1]["label"]
    assert windows[0]["period"] == windows[1]["period"]
    assert sanitize_quota(quota) == quota
    assert sanitize_quota({**quota, "windows": [*windows, {**windows[1], "used_percent": 1}]}) == quota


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

    def windows(connection):
        return [(w["id"], w["used_percent"], w["window_duration_mins"], w.get("resets_at"))
                for w in connection["quota"]["windows"]]

    monkeypatch.setattr(routes_official_agents, "get_official_agents_service", lambda: service)
    app = FastAPI()
    app.include_router(routes_official_agents.router)
    endpoint = "/api/official-agents"
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            async def verify(owner):
                response = await client.post(f"{endpoint}/{owner}/refresh")
                assert response.status_code == 200
                await asyncio.wait_for(service._tasks[owner], timeout=5)

            await verify(first)
            await verify(second)
            rows = (await client.get(endpoint)).json()["connections"]
            by_id = {row["id"]: row for row in rows}
            assert windows(by_id[first]) == [("five_hour", 14, 300, None), ("seven_day", 73, 10_080, None)]
            assert windows(by_id[second]) == [("window_43200m", 42, 43_200, None)]
            assert (await client.get(f"{endpoint}/{first}")).json()["connection"]["quota"] == by_id[first]["quota"]

            bucket = {"limitId": "codex", "primary": {
                "usedPercent": 21, "windowDurationMins": 10_080, "resetsAt": 1796700000,
            }, "secondary": {"usedPercent": 87, "windowDurationMins": 10_080, "resetsAt": 1796703600}}
            payloads[first] = {"rateLimitsByLimitId": {"codex": bucket}}
            await verify(first)
            verified = (await client.get(f"{endpoint}/{first}")).json()["connection"]
            assert verified["operation"]["status"] == "completed"
            assert windows(verified) == [
                ("seven_day", 21, 10_080, "2026-12-08T03:20:00Z"),
                ("seven_day_secondary", 87, 10_080, "2026-12-08T04:20:00Z"),
            ]
            calls_after_verify = [(owner, method) for owner in (first, second, first) for method in
                                  ("account/read", "model/list", "account/rateLimits/read")]
            assert calls == calls_after_verify

            bucket["primary"].update(usedPercent=30, resetsAt=1796707200)
            bucket["secondary"].update(usedPercent=54, resetsAt=1796710800)
            cached = (await service.refresh_quota(first))["connection"]
            assert cached["quota"] == verified["quota"]
            assert calls == calls_after_verify

            response = await client.post(f"{endpoint}/{first}/quota/refresh")
            assert response.status_code == 200
            refreshed = response.json()["connection"]
            assert windows(refreshed) == [
                ("seven_day", 30, 10_080, "2026-12-08T05:20:00Z"),
                ("seven_day_secondary", 54, 10_080, "2026-12-08T06:20:00Z"),
            ]
            assert refreshed["models"] == verified["models"]
            rows = (await client.get(endpoint)).json()["connections"]
            assert {row["id"]: row["quota"] for row in rows} == {
                first: refreshed["quota"], second: by_id[second]["quota"],
            }
            assert (await client.get(f"{endpoint}/{first}")).json()["connection"]["quota"] == refreshed["quota"]
            assert calls == [*calls_after_verify, (first, "account/read"), (first, "account/rateLimits/read")]
        assert set(service._quotas) == {first, second}
    finally:
        await service.close()
