"""Regression tests for _profile_vault_deletions with dict entries from EnvVault.list_names()."""
from __future__ import annotations

import json
import os
from typing import Any

import pytest

from backend import config, config_helpers as helpers, config_providers as providers
import backend.vault as vault_mod

SHARED_URL = "https://shared-cleanup.invalid/v1"
OTHER_URL = "https://other-cleanup.invalid/v1"


class FakeVaultStore:
    """In-memory fake EnvVault matching store.py's dict-returning list_names() contract."""

    def __init__(self, entries: dict[str, dict[str, str]]) -> None:
        self.entries = {name: dict(meta) for name, meta in entries.items()}
        self.set_many_calls: list[dict[str, tuple[str | None, str, str]]] = []
        self.list_names_error: Exception | None = None

    def list_names(self, *, prefix: str = "") -> list[dict[str, str]]:
        if self.list_names_error is not None:
            raise self.list_names_error
        return [
            {
                "name": name,
                "description": meta.get("description", ""),
                "scope": meta.get("scope", "global"),
                "credential_status": meta.get("credential_status", "stored"),
            }
            for name, meta in self.entries.items()
            if name.startswith(prefix)
        ]

    def get(self, name: str) -> str | None:
        entry = self.entries.get(name)
        if not entry or entry.get("credential_status") == "missing":
            return None
        return entry.get("value")

    def set_many(self, changes: dict[str, tuple[str | None, str, str]], *, publish=None) -> Any:
        self.set_many_calls.append(dict(changes))
        previous = {name: (dict(self.entries[name]) if name in self.entries else None) for name in changes}
        for name, (value, description, scope) in changes.items():
            if value is None:
                self.entries.pop(name, None)
            else:
                self.entries[name] = {
                    "value": value,
                    "description": description,
                    "scope": scope,
                    "credential_status": "stored",
                }
        try:
            return publish() if publish is not None else None
        except Exception:
            for name, old_entry in previous.items():
                if old_entry is None:
                    self.entries.pop(name, None)
                else:
                    self.entries[name] = old_entry
            raise


def _entry(value: str, *, credential_status: str = "stored") -> dict[str, str]:
    return {
        "value": value,
        "description": "fixture",
        "scope": "global",
        "credential_status": credential_status,
    }


@pytest.fixture
def fake_vault_env(tmp_path, monkeypatch):
    monkeypatch.setattr(os, "environ", os.environ.copy())
    monkeypatch.setenv("MINICODE_CREDENTIALS_STORE", "ephemeral")
    text_scopes, image_scopes = {}, {}
    for module in (helpers, config, providers):
        monkeypatch.setattr(module, "_RUNTIME_API_KEY_SCOPES", text_scopes)
        monkeypatch.setattr(module, "_RUNTIME_IMAGE_API_KEY_SCOPES", image_scopes)
    path = tmp_path / "settings.json"
    for module in (helpers, config, providers):
        monkeypatch.setattr(module, "SETTINGS_FILE", path)

    store = FakeVaultStore({})
    monkeypatch.setattr(vault_mod, "EnvVault", lambda: store)
    return store, path


def test_profile_vault_deletions_matches_dict_entries_and_preserves_same_endpoint_siblings(
    fake_vault_env, monkeypatch
):
    store, _ = fake_vault_env
    alpha_text = helpers._profile_vault_names("alpha", SHARED_URL, image=False)[0]
    alpha_image = helpers._profile_vault_names("alpha", SHARED_URL, image=True)[0]
    beta_text = helpers._profile_vault_names("beta", SHARED_URL, image=False)[0]
    beta_image = helpers._profile_vault_names("beta", SHARED_URL, image=True)[0]
    gamma_text = helpers._profile_vault_names("gamma", OTHER_URL, image=False)[0]
    for name in (alpha_text, alpha_image, beta_text, beta_image, gamma_text):
        monkeypatch.delenv(name, raising=False)

    store.entries = {
        alpha_text: _entry("fixture-alpha-text"),
        alpha_image: _entry("fixture-alpha-image"),
        beta_text: _entry("fixture-beta-text"),
        beta_image: _entry("fixture-beta-image"),
        gamma_text: _entry("fixture-gamma-text"),
        "UNRELATED_FIXTURE": _entry("fixture-other"),
    }

    assert providers._profile_vault_deletions("alpha", SHARED_URL, image=False) == {
        alpha_text: (None, "", ""),
    }
    assert providers._profile_vault_deletions("alpha", SHARED_URL, image=True) == {
        alpha_image: (None, "", ""),
    }
    assert providers._profile_vault_deletions("never-written", SHARED_URL, image=False) == {}


def test_profile_vault_deletions_handles_missing_status_and_malformed_items(
    fake_vault_env, monkeypatch
):
    store, _ = fake_vault_env
    alpha_text = helpers._profile_vault_names("alpha", SHARED_URL, image=False)[0]
    monkeypatch.delenv(alpha_text, raising=False)

    class MixedListVault(FakeVaultStore):
        def list_names(self, *, prefix: str = "") -> list[Any]:
            return [
                {"description": "missing name"},
                "unexpected-string",
                {
                    "name": alpha_text,
                    "description": "fixture",
                    "scope": "global",
                    "credential_status": "missing",
                },
            ]

    mixed = MixedListVault({})
    monkeypatch.setattr(vault_mod, "EnvVault", lambda: mixed)

    assert providers._profile_vault_deletions("alpha", SHARED_URL, image=False) == {
        alpha_text: (None, "", ""),
    }


def test_profile_vault_deletions_keeps_env_fallback_when_list_names_fails(
    fake_vault_env, monkeypatch
):
    store, _ = fake_vault_env
    alpha_text = helpers._profile_vault_names("alpha", SHARED_URL, image=False)[0]
    beta_text = helpers._profile_vault_names("beta", SHARED_URL, image=False)[0]
    store.list_names_error = RuntimeError("vault unavailable")
    monkeypatch.setenv(alpha_text, "fixture-alpha-env")
    monkeypatch.delenv(beta_text, raising=False)

    assert providers._profile_vault_deletions("alpha", SHARED_URL, image=False) == {
        alpha_text: (None, "", ""),
    }
    assert providers._profile_vault_deletions("beta", SHARED_URL, image=False) == {}


@pytest.mark.parametrize("clear_api_key", [True, False])
def test_delete_non_default_profile_after_restart_clears_only_own_vault_records(
    fake_vault_env, monkeypatch, clear_api_key
):
    store, settings_path = fake_vault_env
    alpha_text = helpers._profile_vault_names("alpha", SHARED_URL, image=False)[0]
    alpha_image = helpers._profile_vault_names("alpha", SHARED_URL, image=True)[0]
    alpha_header = helpers._sensitive_headers_vault_name("custom", SHARED_URL, profile_id="alpha")
    beta_text = helpers._profile_vault_names("beta", SHARED_URL, image=False)[0]
    beta_image = helpers._profile_vault_names("beta", SHARED_URL, image=True)[0]
    beta_header = helpers._sensitive_headers_vault_name("custom", SHARED_URL, profile_id="beta")
    builtin_header = helpers._sensitive_headers_vault_name("custom", SHARED_URL)
    for name in (alpha_text, alpha_image, alpha_header, beta_text, beta_image, beta_header, builtin_header):
        monkeypatch.delenv(name, raising=False)

    store.entries = {
        alpha_text: _entry("fixture-alpha-text"),
        alpha_image: _entry("fixture-alpha-image"),
        alpha_header: _entry(json.dumps({"X-Fixture-Token": "fixture-alpha-hdr"})),
        beta_text: _entry("fixture-beta-text"),
        beta_image: _entry("fixture-beta-image"),
        beta_header: _entry(json.dumps({"X-Fixture-Token": "fixture-beta-hdr"})),
        builtin_header: _entry(json.dumps({"X-Fixture-Token": "fixture-builtin-hdr"})),
        "UNRELATED_FIXTURE": _entry("fixture-unrelated"),
    }

    alpha_card = {
        "provider": "custom",
        "display_name": "Alpha",
        "base_url": SHARED_URL,
        "image_base_url": SHARED_URL,
        "model": "shared-model",
        "wire_api": "responses",
    }
    beta_card = {
        "provider": "custom",
        "display_name": "Beta",
        "base_url": SHARED_URL,
        "image_base_url": SHARED_URL,
        "model": "shared-model",
        "wire_api": "responses",
    }
    settings_path.write_text(
        json.dumps(
            {
                "llm": {
                    "provider": "custom",
                    "active_custom_provider_id": "beta",
                    "custom": beta_card,
                    "provider_profiles": {"alpha": alpha_card, "beta": beta_card},
                    "provider_history": [
                        {**alpha_card, "profile_id": "alpha"},
                        {**beta_card, "profile_id": "beta"},
                    ],
                }
            }
        )
    )

    result = config.delete_llm_provider_history(
        {
            "profile_id": "alpha",
            "confirm_sensitive_change": True,
            "clear_api_key": clear_api_key,
        }
    )

    assert result["active_provider_id"] == "beta"
    assert set(result["provider_profiles"]) == {"beta"}
    assert (alpha_text in store.entries) is (not clear_api_key)
    assert (alpha_image in store.entries) is (not clear_api_key)
    assert (alpha_header in store.entries) is (not clear_api_key)
    assert store.entries[beta_text]["value"] == "fixture-beta-text"
    assert store.entries[beta_image]["value"] == "fixture-beta-image"
    assert store.entries[beta_header]["value"] == json.dumps({"X-Fixture-Token": "fixture-beta-hdr"})
    assert store.entries[builtin_header]["value"] == json.dumps({"X-Fixture-Token": "fixture-builtin-hdr"})
    assert store.entries["UNRELATED_FIXTURE"]["value"] == "fixture-unrelated"
    if clear_api_key:
        assert store.set_many_calls == [
            {
                alpha_text: (None, "", ""),
                alpha_image: (None, "", ""),
                alpha_header: (None, "", "provider_auth"),
            }
        ]
    else:
        assert store.set_many_calls == []


def test_delete_non_default_profile_skips_absent_header_record(fake_vault_env, monkeypatch):
    store, settings_path = fake_vault_env
    alpha_text = helpers._profile_vault_names("alpha", SHARED_URL, image=False)[0]
    alpha_header = helpers._sensitive_headers_vault_name("custom", SHARED_URL, profile_id="alpha")
    beta_header = helpers._sensitive_headers_vault_name("custom", SHARED_URL, profile_id="beta")
    for name in (alpha_text, alpha_header, beta_header):
        monkeypatch.delenv(name, raising=False)
    store.entries = {
        alpha_text: _entry("fixture-alpha-text"),
        beta_header: _entry(json.dumps({"X-Fixture-Token": "fixture-beta-hdr"})),
    }
    alpha_card = {
        "provider": "custom",
        "display_name": "Alpha",
        "base_url": SHARED_URL,
        "model": "shared-model",
        "wire_api": "responses",
    }
    beta_card = {
        "provider": "custom",
        "display_name": "Beta",
        "base_url": SHARED_URL,
        "model": "shared-model",
        "wire_api": "responses",
    }
    settings_path.write_text(
        json.dumps(
            {
                "llm": {
                    "provider": "custom",
                    "active_custom_provider_id": "beta",
                    "custom": beta_card,
                    "provider_profiles": {"alpha": alpha_card, "beta": beta_card},
                    "provider_history": [
                        {**alpha_card, "profile_id": "alpha"},
                        {**beta_card, "profile_id": "beta"},
                    ],
                }
            }
        )
    )

    config.delete_llm_provider_history(
        {"profile_id": "alpha", "confirm_sensitive_change": True, "clear_api_key": True}
    )

    assert store.set_many_calls == [{alpha_text: (None, "", "")}]
    assert beta_header in store.entries


def test_delete_non_default_profile_rolls_back_header_and_settings_on_publish_failure(
    fake_vault_env, monkeypatch
):
    store, settings_path = fake_vault_env
    alpha_text = helpers._profile_vault_names("alpha", SHARED_URL, image=False)[0]
    alpha_header = helpers._sensitive_headers_vault_name("custom", SHARED_URL, profile_id="alpha")
    beta_header = helpers._sensitive_headers_vault_name("custom", SHARED_URL, profile_id="beta")
    for name in (alpha_text, alpha_header, beta_header):
        monkeypatch.delenv(name, raising=False)
    alpha_header_val = json.dumps({"X-Fixture-Token": "fixture-alpha-hdr"})
    beta_header_val = json.dumps({"X-Fixture-Token": "fixture-beta-hdr"})
    store.entries = {
        alpha_text: _entry("fixture-alpha-text"),
        alpha_header: _entry(alpha_header_val),
        beta_header: _entry(beta_header_val),
    }
    alpha_card = {
        "provider": "custom",
        "display_name": "Alpha",
        "base_url": SHARED_URL,
        "model": "shared-model",
        "wire_api": "responses",
    }
    beta_card = {
        "provider": "custom",
        "display_name": "Beta",
        "base_url": SHARED_URL,
        "model": "shared-model",
        "wire_api": "responses",
    }
    settings_path.write_text(
        json.dumps(
            {
                "llm": {
                    "provider": "custom",
                    "active_custom_provider_id": "beta",
                    "custom": beta_card,
                    "provider_profiles": {"alpha": alpha_card, "beta": beta_card},
                    "provider_history": [
                        {**alpha_card, "profile_id": "alpha"},
                        {**beta_card, "profile_id": "beta"},
                    ],
                }
            }
        )
    )
    before_bytes = settings_path.read_bytes()

    def fail_reload() -> None:
        raise OSError("reload failed")

    with pytest.raises(OSError, match="reload failed"):
        config.delete_llm_provider_history(
            {"profile_id": "alpha", "confirm_sensitive_change": True, "clear_api_key": True},
            after_publish=fail_reload,
        )

    assert settings_path.read_bytes() == before_bytes
    assert store.entries[alpha_text]["value"] == "fixture-alpha-text"
    assert store.entries[alpha_header]["value"] == alpha_header_val
    assert store.entries[beta_header]["value"] == beta_header_val
    assert store.set_many_calls == [
        {
            alpha_text: (None, "", ""),
            alpha_header: (None, "", "provider_auth"),
        }
    ]
