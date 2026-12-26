"""Deleting a card from an out-of-date provider list must not delete its sibling."""

import json
import os
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from fastapi import FastAPI

from backend import config, config_helpers as helpers, config_providers as providers
from backend.api import _state, routes_llm
from backend.services import llm_settings_service as service


CARD = {
    "provider": "custom",
    "display_name": "Gateway",
    "base_url": "https://shared.invalid/v1",
    "model": "shared",
    "wire_api": "chat",
}


@pytest.fixture
def settings(tmp_path, monkeypatch):
    path = tmp_path / "settings.json"
    monkeypatch.setattr(os, "environ", os.environ.copy())
    monkeypatch.setenv("MINICODE_CREDENTIALS_STORE", "ephemeral")
    text_scopes, image_scopes = {}, {}
    for module in (config, helpers, providers):
        monkeypatch.setattr(module, "SETTINGS_FILE", path)
        monkeypatch.setattr(module, "_RUNTIME_API_KEY_SCOPES", text_scopes)
        monkeypatch.setattr(module, "_RUNTIME_IMAGE_API_KEY_SCOPES", image_scopes)
    monkeypatch.setattr(routes_llm, "SETTINGS_FILE", path)
    monkeypatch.setattr(routes_llm, "run_config_change_hook", AsyncMock(return_value=None))
    monkeypatch.setattr(_state, "bootstrap", None)
    return path


@pytest.mark.asyncio
async def test_second_window_cannot_delete_the_remaining_default_at_the_same_url(settings, monkeypatch):
    # Two windows saw the same non-default card before either confirmed removal.
    def create(label):
        result = config.save_llm_settings({
            "profile_mode": "create",
            "custom": {**CARD, "api_key": f"fixture-{label}"},
        })
        return result["saved_profile_id"]

    keep, remove = create("keep"), create("remove")
    assert keep != remove and config.get_active_provider_id() == keep
    body = {
        "profile_id": remove, "provider": "custom", "provider_id": "custom",
        "base_url": CARD["base_url"], "model": CARD["model"], "wire_api": CARD["wire_api"],
        "clear_api_key": True, "confirm_sensitive_change": True,
    }
    reload_config = Mock(side_effect=lambda: config.load_llm_settings(resolve_credentials=False))
    monkeypatch.setattr(service, "load_config", reload_config)
    app = FastAPI()
    app.include_router(routes_llm.router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        first = await client.request("DELETE", "/api/llm/provider-history", json=body)
        assert first.status_code == 200
        assert set(first.json()["provider_profiles"]) == {keep}
        before = settings.read_bytes()
        publish = Mock(wraps=config._commit_credential_changes)
        monkeypatch.setattr(config, "_commit_credential_changes", publish)
        stale = await client.request("DELETE", "/api/llm/provider-history", json=body)

    assert stale.status_code == 404
    publish.assert_not_called()
    reload_config.assert_called_once()
    assert settings.read_bytes() == before
    assert config.get_active_provider_id() == keep
    assert config.get_provider_profile_settings(keep)["api_key"] == "fixture-keep"
    assert config.get_provider_profile_settings(remove) is None


def test_history_only_profile_can_be_removed_without_deleting_a_saved_sibling(settings):
    llm = {
        "provider": "custom", "active_custom_provider_id": "keep", "custom": CARD,
        "provider_profiles": {"keep": CARD},
        "provider_history": [dict(CARD, profile_id=pid) for pid in ("remove", "keep")],
    }
    settings.write_text(json.dumps({"llm": llm}))
    result = config.delete_llm_provider_history({**CARD, "profile_id": "remove"})
    assert [row["profile_id"] for row in result["provider_history"]] == ["keep"]
    assert set(result["provider_profiles"]) == {"keep"}
    assert result["active_provider_id"] == "keep"


def test_provider_alias_does_not_redirect_a_stale_profile_delete(settings):
    settings.write_text(json.dumps({"llm": {"provider_profiles": {"keep": CARD}}}))
    before = settings.read_bytes()
    with pytest.raises(config.SettingsError, match="not found"):
        config.delete_llm_provider_history({**CARD, "provider": "keep", "profile_id": "gone"})
    assert settings.read_bytes() == before


def test_projected_custom_slot_cannot_remove_a_saved_sibling(settings):
    llm = {
        "provider": "custom", "active_custom_provider_id": "slot", "custom": CARD,
        "provider_profiles": {"keep": CARD}, "provider_history": [dict(CARD, profile_id="keep")],
    }
    settings.write_text(json.dumps({"llm": llm}))
    result = config.delete_llm_provider_history({**CARD, "profile_id": "slot"})
    assert [row["profile_id"] for row in result["provider_history"]] == ["keep"]
    assert set(result["provider_profiles"]) == {"keep"}
    assert result["active_provider_id"] == "custom"


@pytest.mark.parametrize("provider", ["custom", "openai"])
@pytest.mark.parametrize("use_projected_id", [False, True])
def test_legacy_history_can_be_deleted_with_or_without_its_projected_id(settings, provider, use_projected_id):
    request = dict(CARD, provider=provider)
    settings.write_text(json.dumps({"llm": {"provider_history": [request]}}))
    if use_projected_id:
        request["profile_id"] = config.get_llm_settings_payload()["provider_history"][0]["profile_id"]
        assert request["profile_id"]
    result = config.delete_llm_provider_history(request)
    assert result["provider_history"] == []
    assert result["provider_profiles"] == {}
