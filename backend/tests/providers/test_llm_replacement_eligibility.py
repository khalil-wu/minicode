"""Only writable provider profiles can replace the default during deletion."""
from __future__ import annotations

import json
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI

from backend import config, config_helpers as helpers, config_providers as providers
from backend.api import _state, routes_llm
from backend.services import llm_settings_service as service


def card(name, provider="custom", **changes):
    return {"provider": provider, "base_url": f"https://{name}.invalid/v1", "model": name, **changes}


@pytest.fixture
def settings(tmp_path, monkeypatch):
    path = tmp_path / "settings.json"
    for module in (helpers, config, providers, routes_llm):
        monkeypatch.setattr(module, "SETTINGS_FILE", path)
    monkeypatch.setattr(helpers, "STATE_ROOT", tmp_path)
    monkeypatch.setenv("MINICODE_CREDENTIALS_STORE", "ephemeral")
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(tmp_path / "system.toml"))
    monkeypatch.setenv("CODEX_SYSTEM_CONFIG_FILE", str(tmp_path / "system.toml"))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(tmp_path / "managed"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "requirements.toml"))
    monkeypatch.setattr(routes_llm, "run_config_change_hook", AsyncMock(return_value=None))
    monkeypatch.setattr(_state, "bootstrap", None)
    monkeypatch.setattr(service, "load_config", lambda: config.load_llm_settings(resolve_credentials=False))
    return path


def client():
    app = FastAPI()
    app.include_router(routes_llm.router)
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


def test_supplied_snapshot_uses_stored_fields_without_reading_user_files(settings, monkeypatch):
    def unexpected_read(*args, **kwargs):
        pytest.fail("A supplied settings snapshot must be self-contained")

    monkeypatch.setattr(helpers, "_load_settings_json", unexpected_read)
    monkeypatch.setattr(helpers, "_load_effective_settings_json", unexpected_read)
    profiles = {
        "current": card("current"),
        " Same-Url ": card("current"),
        "native": card("native", "openai", base_url=""),
        "messages": card("messages", "anthropic", wire_api="messages"),
        "cloud": card("cloud", base_url="", aws={"region": "us-east-1", "endpoint": "runtime"}),
        "fallback": card("fallback", model="", available_models=["visible"]),
        "draft": card("draft", model=" __draft_model_1"),
        "bad-type": card("bad-type", model=42),
        "empty": card("empty", base_url=""),
        "bad-url": card("bad-url", base_url="ftp://example.invalid"),
        "bad-port": card("bad-port", base_url="https://example.invalid:99999/v1"),
        "bad-wire": card("bad-wire", "anthropic", wire_api="chat"),
        "needs-key": card("needs-key", auth_header=True),
        "local": card("local", "ollama"),
        "openai": card("reserved"),
    }
    snapshot = {"llm": {
        "provider": "custom", "active_custom_provider_id": "current",
        "provider_profiles": profiles,
        "provider_history": [card("old", profile_id="old"), card("legacy")],
    }}
    payload = helpers.get_llm_settings_payload(snapshot)
    assert payload["provider_profiles"]["fallback"]["model"] == "visible"
    assert payload["provider_profiles"]["bad-wire"]["wire_api"] == "anthropic"
    assert "old" in payload["provider_profiles"]
    assert payload["replacement_profile_ids"] == ["same-url", "native", "messages", "cloud"]
    assert not settings.exists()


def test_old_custom_history_becomes_eligible_only_when_persisted(settings):
    old = card("legacy")
    legacy_id = helpers.legacy_provider_profile_id("custom", old["base_url"])
    settings.write_text(json.dumps({"llm": {
        "provider": "custom", "active_custom_provider_id": "current",
        "provider_profiles": {"current": card("current")}, "provider_history": [old],
    }}))
    before = config.get_llm_settings_payload()
    assert legacy_id in before["provider_profiles"]
    assert before["replacement_profile_ids"] == []
    receipt = config.save_llm_settings({"profile_mode": "activate", "profile_id": "current"})
    assert legacy_id in json.loads(settings.read_text())["llm"]["provider_profiles"]
    assert receipt["replacement_profile_ids"] == [legacy_id]
    assert config.get_llm_settings_payload()["replacement_profile_ids"] == [legacy_id]


def test_history_only_default_cannot_be_replaced(settings):
    settings.write_text(json.dumps({"llm": {
        "provider": "custom", "active_custom_provider_id": "legacy",
        "provider_profiles": {"one": card("one"), "two": card("two")},
        "provider_history": [card("legacy", profile_id="legacy")],
    }}))
    payload = config.get_llm_settings_payload()
    assert payload["active_provider_id"] == "legacy"
    assert payload["replacement_profile_ids"] == []


def test_provider_type_must_match_the_active_owner(settings):
    settings.write_text(json.dumps({"llm": {
        "provider": "custom", "active_custom_provider_id": "one",
        "provider_profiles": {"one": card("one", "openai"), "two": card("two")},
    }}))
    assert config.get_llm_settings_payload()["replacement_profile_ids"] == []


@pytest.mark.asyncio
async def test_http_get_and_write_receipts_track_only_writable_profiles(settings):
    settings.write_text(json.dumps({"llm": {
        "provider": "custom", "active_custom_provider_id": "one",
        "provider_profiles": {"one": card("one"), "two": card("two")},
    }}))
    settings.with_name("config.toml").write_text(
        '[llm.provider_profiles.inherited]\nprovider = "custom"\n'
        'base_url = "https://inherited.invalid/v1"\nmodel = "inherited"\n'
    )
    before = settings.read_bytes()
    async with client() as api:
        result = await api.get("/api/llm/settings")
        assert result.status_code == 200, result.text
        assert "inherited" in result.json()["provider_profiles"]
        assert result.json()["replacement_profile_ids"] == ["two"]
        assert settings.read_bytes() == before
        activated = await api.put("/api/llm/settings", json={
            "profile_mode": "activate", "profile_id": "two", "confirm_sensitive_change": True,
        })
        assert activated.status_code == 200, activated.text
        assert activated.json()["active_provider_id"] == "two"
        assert activated.json()["replacement_profile_ids"] == ["one"]
        removed = await api.request("DELETE", "/api/llm/provider-history", json={
            "profile_id": "two", "replacement_profile_id": "one", "confirm_sensitive_change": True,
        })
        assert removed.status_code == 200, removed.text
        assert removed.json()["active_provider_id"] == "one"
        assert removed.json()["replacement_profile_ids"] == []
        assert (await api.get("/api/llm/settings")).json()["replacement_profile_ids"] == []
    assert "replacement_profile_ids" not in settings.read_text()


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", ["openai", "anthropic"])
async def test_changing_builtin_endpoint_does_not_offer_the_old_history_only_card(settings, provider):
    old = card("old", provider)
    settings.write_text(json.dumps({"llm": {
        "provider": provider, provider: old, "provider_history": [old],
        "provider_profiles": {"new": card("new", provider)},
    }}))
    async with client() as api:
        result = await api.put("/api/llm/settings", json={
            "profile_mode": "activate", "profile_id": "new", "confirm_sensitive_change": True,
        })
        assert result.status_code == 200, result.text
        persisted = settings.read_bytes()
        assert set(json.loads(persisted)["llm"]["provider_profiles"]) == {"new"}
        legacy_id = helpers.legacy_provider_profile_id(provider, old["base_url"])
        for response in (result, await api.get("/api/llm/settings")):
            payload = response.json()
            assert payload["active_provider_id"] == "new"
            assert set(payload["provider_profiles"]) == {"new", legacy_id}
            assert payload["replacement_profile_ids"] == []
        rejected = await api.request("DELETE", "/api/llm/provider-history", json={
            "profile_id": "new", "replacement_profile_id": legacy_id, "confirm_sensitive_change": True,
        })
        assert rejected.status_code == 409
        assert settings.read_bytes() == persisted
