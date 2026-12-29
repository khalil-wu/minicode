"""Exercise the actual settings router against a synthetic, process-local keychain."""

from __future__ import annotations

import json
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import keyring
from keyring.errors import KeyringLocked, PasswordSetError
import pytest
from fastapi import FastAPI

from backend import config, config_helpers as helpers, config_providers as providers
from backend.api import _state, routes_llm
from backend.services import llm_settings_service as service
from backend.vault import store

KEY = "fixture-provider-private-value"
IMAGE_KEY = "fixture-image-private-value"
AUTH = "fixture-private-header"
URL = "https://fixture.invalid/v1"
SETTINGS = "/api/llm/settings"


@pytest.fixture
def profile(tmp_path, monkeypatch):
    path = tmp_path / "settings.json"
    for module in (helpers, config, providers, routes_llm):
        monkeypatch.setattr(module, "SETTINGS_FILE", path)
    text, image = {}, {}
    for module in (helpers, config, providers):
        monkeypatch.setattr(module, "_RUNTIME_API_KEY_SCOPES", text)
        monkeypatch.setattr(module, "_RUNTIME_IMAGE_API_KEY_SCOPES", image)
    monkeypatch.setattr(helpers, "STATE_ROOT", tmp_path)
    monkeypatch.setattr(store, "VAULT_FILE", tmp_path / "vault.json")
    monkeypatch.setenv("MINICODE_CREDENTIALS_STORE", "keyring")
    monkeypatch.setattr(routes_llm, "run_config_change_hook", AsyncMock(return_value=None))
    monkeypatch.setattr(_state, "bootstrap", None)
    monkeypatch.setattr(service, "load_config", lambda: config.load_llm_settings(resolve_credentials=False))
    # The repository-wide test fixture already maps this API to memory.
    save = keyring.set_password
    writes = []

    def record(namespace, name, value):
        writes.append(name)
        save(namespace, name, value)

    monkeypatch.setattr(keyring, "set_password", record)

    def restart():
        for name in writes:
            os.environ.pop(name, None)
        text.clear()
        image.clear()

    yield SimpleNamespace(path=path, writes=writes, restart=restart)
    for name in writes:
        os.environ.pop(name, None)


def client():
    app = FastAPI()
    app.include_router(routes_llm.router)
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


def request(**fields):
    return {
        "provider": "custom", "confirm_sensitive_change": True,
        "validation_mode": "create", "profile_mode": "create",
        "custom": {
            "display_name": "Example", "base_url": URL, "api_key": KEY, "auth_header": True,
            "model": "example", "available_models": ["example"], "wire_api": "responses",
            "headers": {"X-Public": "keep"}, **fields,
        },
    }


def public_payload(response):
    assert response.status_code == 200, response.status_code
    assert all(value not in response.text for value in (KEY, IMAGE_KEY, AUTH))
    assert response.headers["cache-control"] == "no-store"
    return response.json()


@pytest.mark.asyncio
async def test_save_read_edit_and_restart_keep_only_the_key_presence_in_http(profile):
    async with client() as api:
        canceled = await api.put(SETTINGS, json={**request(), "confirm_sensitive_change": False})
        assert canceled.status_code == 409
        assert KEY not in canceled.text and not profile.writes and not profile.path.exists()
        saved = public_payload(await api.put(SETTINGS, json=request()))
        pid = saved["saved_profile_id"]
        assert saved["provider_profiles"][pid]["has_api_key"] is True
        assert saved["provider_profiles"][pid]["api_key"] == ""
        profile.restart()
        seen = public_payload(await api.get(SETTINGS))
        assert seen["provider_profiles"][pid]["headers"] == {"X-Public": "keep"}
        assert seen["provider_profiles"][pid]["has_api_key"] is True
        assert config.get_provider_profile_settings(pid)["api_key"] == KEY
        before = list(profile.writes)
        edit = request(display_name="Renamed")
        edit.update(profile_id=pid, profile_mode="edit", validation_mode="edit")
        del edit["custom"]["api_key"]
        changed = public_payload(await api.put(SETTINGS, json=edit))
        assert changed["provider_profiles"][pid]["display_name"] == "Renamed"
        assert profile.writes == before
        profile.restart()
        assert config.get_provider_profile_settings(pid)["api_key"] == KEY
        assert KEY not in profile.path.read_text()
        assert KEY not in store.VAULT_FILE.read_text()


@pytest.mark.asyncio
async def test_get_and_delete_hide_inherited_keys_and_vaulted_headers(profile, monkeypatch):
    monkeypatch.setenv("CUSTOM_API_KEY", KEY)
    monkeypatch.setenv("CUSTOM_BASE_URL", URL)
    first = {"provider": "custom", "base_url": URL, "model": "example", "auth_header": True,
             "image_mode": "custom", "image_base_url": URL, "headers": {"X-Public": "keep"}}
    second = {"provider": "custom", "base_url": "https://second.invalid/v1", "model": "other"}
    profile.path.write_text(json.dumps({"llm": {
        "provider": "custom", "custom": first, "active_custom_provider_id": "first",
        "provider_profiles": {"first": first, "second": second},
        "provider_history": [{**first, "profile_id": "first"}, {**second, "profile_id": "second"}],
    }}))
    vault = store.EnvVault()
    vault.set(helpers._profile_vault_names("first", URL, image=True)[0], IMAGE_KEY)
    vault.set(helpers._sensitive_headers_vault_name("custom", URL, profile_id="first"), json.dumps({"Authorization": AUTH}))
    async with client() as api:
        settings = public_payload(await api.get(SETTINGS))
        section = settings["provider_profiles"]["first"]
        assert section["has_api_key"] and section["has_image_api_key"]
        assert section["headers"] == {"X-Public": "keep"}
        deleted = public_payload(await api.request("DELETE", "/api/llm/provider-history", json={
            "profile_id": "second", "confirm_sensitive_change": True,
        }))
        assert set(deleted["provider_profiles"]) == {"first"}
        assert config.get_provider_profile_settings("first")["api_key"] == KEY


@pytest.mark.asyncio
async def test_rejected_save_or_validation_does_not_echo_input_and_allows_retry(profile, monkeypatch, caplog):
    def refuse(*_args):
        raise PasswordSetError(KEY)

    async with client() as api:
        malformed = await api.put(SETTINGS, json=request(api_key={"invalid": KEY}))
        assert malformed.status_code == 422
        assert KEY not in malformed.text and not profile.writes
        with monkeypatch.context() as denied:
            denied.setattr(keyring, "set_password", refuse)
            rejected = await api.put(SETTINGS, json=request())
        assert rejected.status_code == 503
        assert KEY not in rejected.text and KEY not in caplog.text
        assert not profile.path.exists() and not store.VAULT_FILE.exists()
        saved = public_payload(await api.put(SETTINGS, json=request()))
        pid = saved["saved_profile_id"]
        profile.restart()
        before = (profile.path.read_bytes(), store.VAULT_FILE.read_bytes())
        with monkeypatch.context() as locked:
            def refuse_read(*_args):
                raise KeyringLocked(KEY)

            locked.setattr(keyring, "get_password", refuse_read)
            failed = await api.get(SETTINGS)
        assert failed.status_code == 503
        assert KEY not in failed.text and KEY not in caplog.text
        assert (profile.path.read_bytes(), store.VAULT_FILE.read_bytes()) == before
        public_payload(await api.get(SETTINGS))
        assert config.get_provider_profile_settings(pid)["api_key"] == KEY


@pytest.mark.asyncio
async def test_metadata_edit_preserves_secrets_and_does_not_forward_them_to_another_endpoint(profile):
    async with client() as api:
        created = public_payload(await api.put(SETTINGS, json=request(headers={
            "X-Public": "keep", "Authorization": AUTH,
        })))
        pid = created["saved_profile_id"]
        profile.restart()
        section = public_payload(await api.get(SETTINGS))["provider_profiles"][pid]
        assert section["headers"] == {"X-Public": "keep"}
        assert dict(config.get_provider_profile_settings(pid)["default_headers"])["Authorization"] == AUTH
        before = list(profile.writes)
        edit = request(display_name="Renamed")
        edit.update(profile_id=pid, profile_mode="edit", validation_mode="edit")
        del edit["custom"]["api_key"], edit["custom"]["headers"]
        public_payload(await api.put(SETTINGS, json=edit))
        assert profile.writes == before
        profile.restart()
        current = config.get_provider_profile_settings(pid)
        assert current["api_key"] == KEY
        assert dict(current["default_headers"])["Authorization"] == AUTH
        edit["custom"].update(base_url="https://changed.invalid/v1", auth_header=False)
        public_payload(await api.put(SETTINGS, json=edit))
        profile.restart()
        moved = config.get_provider_profile_settings(pid)
        assert not moved["api_key"]
        assert "Authorization" not in dict(moved["default_headers"])
        assert AUTH not in profile.path.read_text() and AUTH not in store.VAULT_FILE.read_text()


@pytest.mark.asyncio
async def test_metadata_edit_migrates_legacy_headers_only_for_their_saved_profile_and_url(profile):
    original = {
        "provider": "custom", "base_url": URL, "model": "example", "auth_header": False,
        "headers": {"Authorization": AUTH, "X-Public": "keep"},
    }
    llm = {
        "provider": "custom", "custom": original, "active_custom_provider_id": "first",
        "provider_profiles": {"first": original},
    }
    profile.path.write_text(json.dumps({"llm": llm}))
    assert not providers._legacy_sensitive_headers(llm, "custom", "other", helpers._provider_key_scope(URL))
    assert not providers._legacy_sensitive_headers(llm, "openai", "first", helpers._provider_key_scope(URL))
    assert not providers._legacy_sensitive_headers(llm, "custom", "first", helpers._provider_key_scope(URL + "/new"))
    async with client() as api:
        public_payload(await api.get(SETTINGS))
        assert not profile.writes
        saved = public_payload(await api.put(SETTINGS, json={
            "provider": "custom", "profile_id": "first", "profile_mode": "edit", "validation_mode": "edit",
            "confirm_sensitive_change": True, "custom": {"display_name": "Renamed"},
        }))
        assert saved["provider_profiles"]["first"]["headers"] == {"X-Public": "keep"}
        profile.restart()
        assert dict(config.get_provider_profile_settings("first")["default_headers"])["Authorization"] == AUTH
        assert AUTH not in profile.path.read_text() and AUTH not in store.VAULT_FILE.read_text()


@pytest.mark.asyncio
async def test_saving_one_card_preserves_another_cards_legacy_header_in_its_own_slot(profile, monkeypatch):
    first = {
        "provider": "custom", "base_url": URL, "model": "example", "auth_header": False,
        "headers": {"X-Public": "keep"},
    }
    other = {**first, "headers": {"Authorization": AUTH}}
    profile.path.write_text(json.dumps({"llm": {
        "provider": "custom", "custom": first, "active_custom_provider_id": "first",
        "provider_profiles": {"first": first, "other": other},
    }}))
    before = profile.path.read_bytes()
    edit = {
        "provider": "custom", "profile_id": "first", "profile_mode": "edit", "validation_mode": "edit",
        "confirm_sensitive_change": True, "custom": {"display_name": "Renamed"},
    }

    def refuse(*_args):
        raise PasswordSetError(AUTH)

    async with client() as api:
        with monkeypatch.context() as denied:
            denied.setattr(keyring, "set_password", refuse)
            response = await api.put(SETTINGS, json=edit)
        assert response.status_code == 503 and AUTH not in response.text
        assert profile.path.read_bytes() == before and not store.VAULT_FILE.exists()
        public_payload(await api.put(SETTINGS, json=edit))
        profile.restart()
        assert dict(config.get_provider_profile_settings("first")["default_headers"]) == {"X-Public": "keep"}
        assert dict(config.get_provider_profile_settings("other")["default_headers"]) == {"Authorization": AUTH}
        assert AUTH not in profile.path.read_text() and AUTH not in store.VAULT_FILE.read_text()
        assert profile.writes == [helpers._sensitive_headers_vault_name("custom", URL, profile_id="other")]


@pytest.mark.asyncio
async def test_failed_replacement_restores_previous_profile_and_key_without_echo(profile, monkeypatch, caplog):
    async with client() as api:
        saved = public_payload(await api.put(SETTINGS, json=request()))
        pid = saved["saved_profile_id"]
        profile.restart()
        original = profile.path.read_bytes(), store.VAULT_FILE.read_bytes()
        edit = request(display_name="Renamed", api_key=IMAGE_KEY)
        edit.update(profile_id=pid, profile_mode="edit", validation_mode="edit")

        def fail_reload(*_args, **_kwargs):
            raise OSError(IMAGE_KEY)

        with monkeypatch.context() as failed:
            failed.setattr(service, "reload_application_config", fail_reload)
            response = await api.put(SETTINGS, json=edit)
        assert response.status_code == 503
        assert IMAGE_KEY not in response.text and IMAGE_KEY not in caplog.text
        assert original == (profile.path.read_bytes(), store.VAULT_FILE.read_bytes())
        profile.restart()
        previous = public_payload(await api.get(SETTINGS))["provider_profiles"][pid]
        assert previous["display_name"] == "Example" and previous["has_api_key"]
        assert config.get_provider_profile_settings(pid)["api_key"] == KEY

        def fail_restore(*_args, **_kwargs):
            raise OSError(KEY)

        with monkeypatch.context() as failed:
            failed.setattr(service, "reload_application_config", fail_reload)
            failed.setattr(providers, "atomic_write_text", fail_restore)
            response = await api.put(SETTINGS, json=edit)
        assert response.status_code == 500 and response.headers["cache-control"] == "no-store"
        assert all(value not in response.text and value not in caplog.text for value in (KEY, IMAGE_KEY))
        profile.restart()
        assert config.get_provider_profile_settings(pid)["api_key"] == KEY


@pytest.mark.parametrize("provider", ["custom", "openai", "anthropic", "ollama", "lmstudio", "gcp"])
def test_provider_request_debug_repr_excludes_authentication_material(provider):
    data = {"headers": {"Authorization": AUTH}}
    if provider != "gcp":
        data["api_key"] = KEY
    if provider in {"custom", "openai", "anthropic"}:
        data["image_api_key"] = IMAGE_KEY
    if provider == "gcp":
        data["credentials_path"] = KEY
    for model in (routes_llm.LLMSettingsUpdateRequest, routes_llm.LLMModelsRefreshRequest):
        value = model.model_validate({"provider": provider, provider: data})
        assert all(secret not in str(value) and secret not in repr(value) for secret in (KEY, IMAGE_KEY, AUTH))
        assert value.model_dump(exclude_unset=True)[provider] == data


@pytest.mark.asyncio
async def test_bedrock_host_configuration_stays_private_across_read_edit_and_restart(profile):
    public_aws = {"region": "us-east-1", "endpoint": "mantle", "profile": "fixture"}
    managed = {**public_aws, "credential_id": KEY, "auth_refresh": {"args": [AUTH]}}
    section = {
        "provider": "custom", "base_url": URL, "model": "example", "wire_api": "responses", "aws": managed,
    }
    profile.path.write_text(json.dumps({"llm": {
        "provider": "custom", "active_custom_provider_id": "first", "custom": section,
        "provider_profiles": {"first": section}, "provider_history": [{**section, "profile_id": "first"}],
    }}))
    async with client() as api:
        settings = public_payload(await api.get(SETTINGS))
        assert settings["provider_profiles"]["first"]["aws"] == public_aws
        assert settings["provider_history"][0]["aws"] == public_aws
        edit = {
            "provider": "custom", "profile_id": "first", "profile_mode": "edit", "validation_mode": "edit",
            "confirm_sensitive_change": True, "custom": {"display_name": "Renamed", "base_url": URL},
        }
        updated = public_payload(await api.put(SETTINGS, json=edit))
        assert updated["provider_profiles"]["first"]["aws"] == public_aws
        profile.restart()
        assert config.get_provider_profile_settings("first", resolve_credentials=False)["aws"] == managed
        assert not profile.writes


@pytest.mark.asyncio
async def test_one_settings_read_checks_each_saved_item_once_and_does_not_cache_afterwards(profile, monkeypatch):
    async with client() as api:
        receipt = public_payload(await api.put(SETTINGS, json=request()))
        pid = receipt["saved_profile_id"]
        profile.restart()
        lookups = []
        get = keyring.get_password

        def record(namespace, item):
            lookups.append((namespace, item))
            return get(namespace, item)

        monkeypatch.setattr(keyring, "get_password", record)
        for _ in range(2):
            settings = public_payload(await api.get(SETTINGS))
            assert settings["provider_profiles"][pid]["has_api_key"] is True
            assert lookups and len(lookups) == len(set(lookups))
            lookups.clear()


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", ["custom", "openai", "anthropic"])
async def test_discovery_only_unlocks_the_selected_profile_at_its_own_url(profile, monkeypatch, provider):
    def slot(url):
        return {
            "provider": provider, "base_url": url, "model": "example", "auth_header": False,
            "wire_api": "anthropic" if provider == "anthropic" else "responses",
        }

    other_url = "https://other.invalid/v1"
    profile.path.write_text(json.dumps({"llm": {
        "provider": provider, "provider_profiles": {"first": slot(URL), "other": slot(other_url)},
    }}))
    first_key = helpers._profile_vault_names("first", URL)[0]
    other_key = helpers._profile_vault_names("other", other_url)[0]
    header = helpers._sensitive_headers_vault_name(provider, URL, profile_id="first")
    vault = store.EnvVault()
    vault.set(first_key, KEY)
    vault.set(other_key, IMAGE_KEY)
    vault.set(header, json.dumps({"Authorization": AUTH}))
    lookups = []
    get = keyring.get_password

    def record(namespace, item):
        lookups.append(item)
        return get(namespace, item)

    calls = []

    async def discover(endpoint, api_key, **options):
        calls.append((endpoint, api_key, options["headers"]))
        return ["example"]

    monkeypatch.setattr(keyring, "get_password", record)
    monkeypatch.setattr(routes_llm, "_fetch_anthropic_models", discover)
    monkeypatch.setattr(routes_llm, "_fetch_openai_compatible_models", discover)
    async with client() as api:
        async def refresh(endpoint):
            response = await api.post("/api/llm/models/refresh", json={
                "provider": provider, "profile_id": "first", "profile_mode": "edit",
                provider: {"base_url": endpoint, "model": "example", "wire_api": slot(endpoint)["wire_api"]},
            })
            assert public_payload(response)["source"] == "live"

        await refresh(URL)
        assert calls == [(URL, KEY, {"Authorization": AUTH})]
        assert sorted(lookups) == sorted([first_key, header])
        lookups.clear()
        await refresh(other_url)
        assert calls[-1] == (other_url, "", {})
        assert not lookups


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", ["custom", "openai", "anthropic"])
async def test_discovery_uses_saved_material_only_at_the_saved_endpoint(profile, monkeypatch, provider):
    from backend.services import llm_provider_service as discovery

    section = {
        "base_url": URL, "provider": provider, "model": "example", "available_models": ["example"],
        "wire_api": "anthropic" if provider == "anthropic" else "responses",
        "default_headers": (("Authorization", AUTH), ("X-Public", "keep")),
        "auth_header": False,
    }
    monkeypatch.setattr(discovery, "get_provider_profile_settings", lambda *_args, **_kwargs: section)

    def resolve(_provider, endpoint, **kwargs):
        assert endpoint == URL, "a moved profile must not look up another location's credentials"
        return KEY

    monkeypatch.setattr(discovery, "_profile_api_key", resolve)
    calls = []

    async def discover(endpoint, api_key, **options):
        calls.append((endpoint, api_key, options.get("headers")))
        return ["example"]

    monkeypatch.setattr(routes_llm, "_fetch_anthropic_models", discover)
    monkeypatch.setattr(routes_llm, "_fetch_openai_compatible_models", discover)
    async with client() as api:
        for endpoint in (URL, "https://changed.invalid/v1"):
            result = await api.post("/api/llm/models/refresh", json={
                "provider": provider, "profile_id": "example", "profile_mode": "edit",
                provider: {"base_url": endpoint, "model": "example", "wire_api": section["wire_api"]},
            })
            assert result.status_code == 200
            assert KEY not in result.text and AUTH not in result.text
    assert calls == [
        (URL, KEY, {"Authorization": AUTH, "X-Public": "keep"}),
        ("https://changed.invalid/v1", "", {"X-Public": "keep"}),
    ]
    assert not profile.writes
