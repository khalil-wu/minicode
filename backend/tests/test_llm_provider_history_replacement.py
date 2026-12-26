"""Desktop 26.1218.51550: 999019 WX8l.k -> 184594 xAQI.I batches replacement and removal."""
import asyncio
import json
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from fastapi import FastAPI, HTTPException

from backend import config, config_helpers as helpers, config_providers as providers
from backend.api import _state, routes_llm
from backend.api.models import LLMProviderHistoryDeleteRequest
from backend.conversations.repository import ConversationRepository
from backend.official_agents.session_store import OfficialSessionStore
from backend.services import llm_settings_service as service


def card(name, provider="custom"):
    return {"provider": provider, "display_name": name, "base_url": f"https://{name}.invalid/v1",
            "model": f"model-{name}", "wire_api": "anthropic" if provider == "anthropic" else "responses"}


@pytest.fixture
def saved(tmp_path, monkeypatch):
    monkeypatch.setattr(os, "environ", os.environ.copy())
    monkeypatch.setenv("MINICODE_CREDENTIALS_STORE", "ephemeral")
    text_scopes, image_scopes = {}, {}
    for module in (helpers, config, providers):
        monkeypatch.setattr(module, "_RUNTIME_API_KEY_SCOPES", text_scopes)
        monkeypatch.setattr(module, "_RUNTIME_IMAGE_API_KEY_SCOPES", image_scopes)
    path = tmp_path / "settings.json"
    for module in (helpers, config, providers, routes_llm):
        monkeypatch.setattr(module, "SETTINGS_FILE", path)
    monkeypatch.setattr(routes_llm, "run_config_change_hook", AsyncMock(return_value=None))
    monkeypatch.setattr(_state, "bootstrap", SimpleNamespace(config=None))
    reload = Mock(side_effect=lambda: config.load_llm_settings(resolve_credentials=False))
    monkeypatch.setattr(service, "load_config", reload)
    write = Mock(wraps=providers._write_settings_json)
    monkeypatch.setattr(providers, "_write_settings_json", write)
    profiles = {"one": card("one"), "two": card("two"), "third": card("third")}
    llm = {"provider": "custom", "active_custom_provider_id": "one", "custom": profiles["one"],
           "provider_profiles": profiles, "provider_history": [dict(row, profile_id=pid) for pid, row in profiles.items()]}
    path.write_text(json.dumps({"llm": llm, "unrelated": {"keep": True}}))
    return SimpleNamespace(path=path, llm=llm, write=write, reload=reload)


def request(**overrides):
    return LLMProviderHistoryDeleteRequest(**{
        "profile_id": "one", "replacement_profile_id": "two", "confirm_sensitive_change": True, **overrides,
    })


@pytest.mark.asyncio
@pytest.mark.parametrize(("old", "new"), [
    ("custom", "custom"), ("custom", "openai"), ("openai", "anthropic"),
    ("anthropic", "anthropic"), ("openai", "custom"),
])
async def test_delete_and_activate_in_one_publication(saved, old, new):
    llm = saved.llm
    profiles = llm["provider_profiles"]
    profiles["one"], profiles["two"] = card("one", old), card("two", new)
    llm["provider_history"] = [dict(row, profile_id=pid) for pid, row in profiles.items()]
    if old != "custom":
        llm.update(provider=old, active_provider_profile_id="one",
                   active_custom_provider_id="third", custom=profiles["third"])
        llm[old] = profiles["one"]
    saved.path.write_text(json.dumps({"llm": llm, "unrelated": {"keep": True}}))
    app = FastAPI()
    app.include_router(routes_llm.router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        result = await client.request("DELETE", "/api/llm/provider-history", json={
            "profile_id": "one", "replacement_profile_id": "two", "confirm_sensitive_change": True,
        })
    assert result.status_code == 200, result.text
    receipt = result.json()
    assert receipt["active_provider_id"] == "two"
    assert receipt["provider"] == new
    assert receipt["provider_history"][0]["profile_id"] == "two"
    assert set(receipt["provider_profiles"]) == {"two", "third"}
    assert _state.bootstrap.config.model == "model-two"
    saved.write.assert_called_once()
    saved.reload.assert_called_once()
    persisted = json.loads(saved.path.read_text())
    assert persisted["unrelated"] == {"keep": True}
    current = persisted["llm"]
    assert current[new]["model"] == "model-two"
    assert current["provider_profiles"]["third"] == profiles["third"]
    assert current["active_custom_provider_id" if new == "custom" else "active_provider_profile_id"] == "two"
    assert config.get_active_provider_id(persisted) == "two"
    assert config.get_provider_profile_settings("one", persisted) is None
    if old == "custom":
        assert config.resolve_legacy_custom_provider_id(persisted) == (None, True)
    if old != new:
        assert old not in current


@pytest.mark.asyncio
@pytest.mark.parametrize("changes", [
    {"profile_id": ""}, {"profile_id": "third"}, {"profile_id": "absent"},
    {"replacement_profile_id": None}, {"replacement_profile_id": " "}, {"replacement_profile_id": "ONE"},
    {"replacement_profile_id": "openai"}, {"replacement_profile_id": "not-saved"},
    {"replacement_profile_id": "bad/id"}, {"base_url": "https://third.invalid/v1"},
    {"provider": "anthropic"}, {"model": "stale-model"}, {"wire_api": "chat"},
])
async def test_invalid_or_stale_request_never_publishes(saved, changes):
    before = saved.path.read_bytes()
    with pytest.raises(HTTPException) as error:
        await routes_llm.delete_llm_provider_history_api(request(**changes))
    assert error.value.status_code == 409
    saved.write.assert_not_called()
    saved.reload.assert_not_called()
    assert saved.path.read_bytes() == before


@pytest.mark.asyncio
@pytest.mark.parametrize("replacement", [
    None, {}, {"model": "missing-url"}, {"base_url": "https://missing-model.invalid"},
    {**card("bad"), "base_url": "not a URL"}, card("bad", "gcp"), card("bad", "ollama"),
    {**card("bad"), "wire_api": "unknown"}, {**card("bad"), "auth_header": True},
    {**card("bad"), "model": "__draft_model_1"}, {**card("bad", "anthropic"), "wire_api": "chat"},
])
async def test_history_only_or_unusable_replacement_is_rejected_before_write(saved, replacement):
    # A stale history row can still be projected by get_provider_profiles().
    if replacement is None:
        del saved.llm["provider_profiles"]["two"]
    else:
        saved.llm["provider_profiles"]["two"] = replacement
    saved.path.write_text(json.dumps({"llm": saved.llm}))
    before = saved.path.read_bytes()
    with pytest.raises(HTTPException) as error:
        await routes_llm.delete_llm_provider_history_api(request())
    assert error.value.status_code == 409
    saved.write.assert_not_called()
    saved.reload.assert_not_called()
    assert saved.path.read_bytes() == before


@pytest.mark.asyncio
async def test_direct_profile_selection_does_not_reassign_legacy_chats(saved):
    saved.llm["provider"] = "one"
    del saved.llm["custom"], saved.llm["active_custom_provider_id"], saved.llm["provider_profiles"]["third"]
    saved.llm["provider_history"] = []
    saved.path.write_text(json.dumps({"llm": saved.llm}))
    result = await routes_llm.delete_llm_provider_history_api(request())
    assert result["active_provider_id"] == "two"
    assert config.resolve_legacy_custom_provider_id(json.loads(saved.path.read_text())) == (None, True)


@pytest.mark.asyncio
async def test_hook_veto_does_not_publish(saved):
    routes_llm.run_config_change_hook.return_value = SimpleNamespace(blocked=True, message="blocked")
    with pytest.raises(HTTPException) as error:
        await routes_llm.delete_llm_provider_history_api(request())
    assert error.value.status_code == 409
    saved.write.assert_not_called()
    saved.reload.assert_not_called()


@pytest.mark.asyncio
async def test_unconfirmed_delete_does_not_invoke_hook_or_mutate(saved):
    with pytest.raises(HTTPException) as error:
        await routes_llm.delete_llm_provider_history_api(request(confirm_sensitive_change=False))
    assert error.value.status_code == 409
    routes_llm.run_config_change_hook.assert_not_awaited()
    saved.write.assert_not_called()


@pytest.mark.asyncio
async def test_stale_delete_after_concurrent_activation_fails(saved, monkeypatch):
    entered, resume = asyncio.Event(), asyncio.Event()

    async def gate(**kwargs):
        entered.set()
        await resume.wait()

    monkeypatch.setattr(routes_llm, "run_config_change_hook", gate)
    pending = asyncio.create_task(routes_llm.delete_llm_provider_history_api(request()))
    await asyncio.wait_for(entered.wait(), 2)
    try:
        config.save_llm_settings({"profile_mode": "activate", "profile_id": "third"})
        before = saved.path.read_bytes()
    finally:
        resume.set()
    with pytest.raises(HTTPException) as error:
        await pending
    assert error.value.status_code == 409
    assert saved.path.read_bytes() == before
    saved.write.assert_called_once()
    saved.reload.assert_not_called()


@pytest.mark.asyncio
async def test_legacy_delete_without_replacement_keeps_previous_behavior(saved):
    result = await routes_llm.delete_llm_provider_history_api(
        LLMProviderHistoryDeleteRequest(profile_id="one", confirm_sensitive_change=True))
    assert result["active_provider_id"] == "custom"
    assert set(result["provider_profiles"]) == {"two", "third"}


@pytest.mark.asyncio
async def test_same_endpoint_profiles_and_pinned_conversations_keep_their_owners(saved, tmp_path):
    saved.path.unlink()
    ids = []
    for name in ("first", "second", "other"):
        result = config.save_llm_settings({"profile_mode": "create", "custom": {
            "display_name": name, "base_url": "https://shared.invalid/v1", "model": "shared",
            "api_key": f"fixture-{name}", "wire_api": "chat",
        }})
        ids.append(result["saved_profile_id"])
    first, second, other = ids
    repo = ConversationRepository(tmp_path / "chats")
    conversations = [repo.create_conversation(model_selection={"provider": pid, "model": "shared"}) for pid in ids]
    bindings = OfficialSessionStore(repo)
    bindings.bind(conversations[-1].id, connection_id="account", provider="codex", label="Work", model="native")
    binding_before = bindings.get(conversations[-1].id)
    saved.write.reset_mock()
    result = await routes_llm.delete_llm_provider_history_api(request(profile_id=first, replacement_profile_id=second))
    assert result["active_provider_id"] == second
    saved.write.assert_called_once()
    assert config.get_provider_profile_settings(first) is None
    assert config.get_provider_profile_settings(second)["api_key"] == "fixture-second"
    assert config.get_provider_profile_settings(other)["api_key"] == "fixture-other"
    assert "fixture-" not in saved.path.read_text()
    reopened = ConversationRepository(tmp_path / "chats")
    for conv, pid in zip(conversations, ids):
        assert reopened.get_conversation(conv.id).model_selection["provider"] == pid
    assert OfficialSessionStore(reopened).get(conversations[-1].id) == binding_before


@pytest.mark.asyncio
async def test_reload_failure_restores_the_original_default_and_credential(saved):
    endpoint = saved.llm["provider_profiles"]["one"]["base_url"]
    changes, scopes = providers._profile_credential_changes("one", "custom", "fixture-old", endpoint)
    providers._commit_credential_changes(changes, scopes)
    before = saved.path.read_bytes()
    saved.reload.side_effect = OSError("reload failed")
    with pytest.raises(OSError, match="reload failed"):
        await routes_llm.delete_llm_provider_history_api(request())
    assert saved.path.read_bytes() == before
    assert config.get_active_provider_id() == "one"
    assert config.get_provider_profile_settings("one")["api_key"] == "fixture-old"
    assert _state.bootstrap.config is None


@pytest.mark.asyncio
@pytest.mark.parametrize("clear", [False, True])
async def test_only_deleted_profile_credentials_are_removed_after_restart(saved, monkeypatch, clear):
    from backend.vault import EnvVault

    endpoint = "https://one.invalid/v1"
    saved.llm["provider_profiles"]["two"]["base_url"] = endpoint
    for pid in ("one", "two"):
        saved.llm["provider_profiles"][pid]["image_base_url"] = endpoint
    saved.path.write_text(json.dumps({"llm": saved.llm}))
    vault = EnvVault()
    owned = {}
    for pid in ("one", "two"):
        names = [
            *helpers._profile_vault_names(pid, endpoint),
            *helpers._profile_vault_names(pid, endpoint, image=True),
            helpers._sensitive_headers_vault_name("custom", endpoint, profile_id=pid),
        ]
        owned[pid] = names
        for name in names:
            monkeypatch.delenv(name, raising=False)
            vault.set(name, json.dumps({"X-API-Key": "fixture-" + pid}))
    await routes_llm.delete_llm_provider_history_api(request(clear_api_key=clear))
    for pid, names in owned.items():
        for name in names:
            assert (vault.get(name) is None) == (pid == "one" and clear)
    assert "fixture-" not in saved.path.read_text()
