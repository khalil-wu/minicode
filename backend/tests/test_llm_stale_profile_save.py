"""Regression tests rejecting stale deleted profile_id saves on edit/activate."""
from __future__ import annotations

import json
import os
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from backend import config, config_helpers as helpers, config_providers as providers
from backend.vault import EnvVault

SHARED_URL = "https://shared-gateway.invalid/v1"
SHARED_NAME = "Shared Gateway"
SHARED_MODEL = "shared-model"


def _custom_section(*, max_tokens: int, profile_id: str = "", api_key: str = "") -> dict:
    section = {
        **({"profile_id": profile_id} if profile_id else {}),
        "display_name": SHARED_NAME,
        "base_url": SHARED_URL,
        "model": SHARED_MODEL,
        "small_fast_model": "",
        "available_models": [SHARED_MODEL],
        "wire_api": "responses",
        "max_tokens": max_tokens,
        "headers": {},
        "auth_header": False,
        "proxy_mode": "system",
        "image_mode": "inherit",
        "image_base_url": "",
        "image_model": "",
        "image_size": "1024x1024",
    }
    if api_key:
        section["api_key"] = api_key
    return section


@pytest.fixture
def isolated_settings(tmp_path, monkeypatch):
    monkeypatch.setattr(os, "environ", os.environ.copy())
    monkeypatch.setenv("MINICODE_CREDENTIALS_STORE", "ephemeral")
    text_scopes, image_scopes = {}, {}
    for module in (helpers, config, providers):
        monkeypatch.setattr(module, "_RUNTIME_API_KEY_SCOPES", text_scopes)
        monkeypatch.setattr(module, "_RUNTIME_IMAGE_API_KEY_SCOPES", image_scopes)
    path = tmp_path / "settings.json"
    for module in (helpers, config, providers):
        monkeypatch.setattr(module, "SETTINGS_FILE", path)
    write = Mock(wraps=providers._write_settings_json)
    monkeypatch.setattr(providers, "_write_settings_json", write)
    return SimpleNamespace(path=path, write=write)


@pytest.fixture
def deleted_same_endpoint_pair(isolated_settings):
    saved_a = config.save_llm_settings(
        {
            "confirm_sensitive_change": True,
            "validation_mode": "create",
            "profile_mode": "create",
            "custom": _custom_section(max_tokens=1024, api_key="fixture-a"),
        }
    )
    pid_a = saved_a["saved_profile_id"]
    saved_b = config.save_llm_settings(
        {
            "confirm_sensitive_change": True,
            "validation_mode": "create",
            "profile_mode": "create",
            "custom": _custom_section(max_tokens=2048, api_key="fixture-b"),
        }
    )
    pid_b = saved_b["saved_profile_id"]
    assert pid_a != pid_b

    # Make B the default profile.
    config.save_llm_settings(
        {
            "confirm_sensitive_change": True,
            "validation_mode": "edit",
            "profile_mode": "activate",
            "profile_id": pid_b,
            "provider": "custom",
            "custom": _custom_section(max_tokens=2048, profile_id=pid_b),
        }
    )
    assert config.get_active_provider_id() == pid_b

    # Simulate another window deleting A.
    config.delete_llm_provider_history({"profile_id": pid_a, "confirm_sensitive_change": True})
    assert config.get_provider_profile_settings(pid_a) is None
    assert config.get_active_provider_id() == pid_b
    profile_b = config.get_provider_profile_settings(pid_b)
    assert profile_b is not None
    assert profile_b["max_tokens"] == 2048
    assert profile_b["api_key"] == "fixture-b"

    # Clear A's credential slot check baseline and reset write spy.
    isolated_settings.write.reset_mock()
    return SimpleNamespace(
        path=isolated_settings.path,
        write=isolated_settings.write,
        pid_a=pid_a,
        pid_b=pid_b,
    )


@pytest.mark.parametrize(
    "case",
    [
        "activate_with_full_section",
        "edit_with_full_section",
        "edit_with_nested_profile_id_only",
        "activate_without_section",
    ],
)
def test_stale_deleted_custom_profile_is_rejected_without_touching_default_b(
    deleted_same_endpoint_pair,
    case,
):
    ctx = deleted_same_endpoint_pair
    before_bytes = ctx.path.read_bytes()
    vault = EnvVault()
    a_vault_names = helpers._profile_vault_names(ctx.pid_a, SHARED_URL)
    before_a_vault = {name: vault.get(name) for name in a_vault_names}

    if case == "activate_with_full_section":
        stale_payload = {
            "confirm_sensitive_change": True,
            "validation_mode": "edit",
            "profile_mode": "activate",
            "profile_id": ctx.pid_a,
            "provider": "custom",
            "custom": _custom_section(max_tokens=1024, profile_id=ctx.pid_a, api_key="fixture-stale-a"),
        }
    elif case == "edit_with_full_section":
        stale_payload = {
            "confirm_sensitive_change": True,
            "validation_mode": "edit",
            "profile_mode": "edit",
            "profile_id": ctx.pid_a,
            "custom": _custom_section(max_tokens=1024, profile_id=ctx.pid_a, api_key="fixture-stale-a"),
        }
    elif case == "edit_with_nested_profile_id_only":
        stale_payload = {
            "confirm_sensitive_change": True,
            "validation_mode": "edit",
            "profile_mode": "edit",
            "custom": _custom_section(max_tokens=1024, profile_id=ctx.pid_a, api_key="fixture-stale-a"),
        }
    else:
        stale_payload = {
            "confirm_sensitive_change": True,
            "profile_mode": "activate",
            "profile_id": ctx.pid_a,
            "provider": "custom",
        }

    with pytest.raises(config.SettingsError, match=ctx.pid_a):
        config.save_llm_settings(stale_payload)

    ctx.write.assert_not_called()
    assert ctx.path.read_bytes() == before_bytes
    assert config.get_provider_profile_settings(ctx.pid_a) is None
    assert config.get_active_provider_id() == ctx.pid_b
    profile_b = config.get_provider_profile_settings(ctx.pid_b)
    assert profile_b is not None
    assert profile_b["max_tokens"] == 2048
    assert profile_b["api_key"] == "fixture-b"
    assert {name: vault.get(name) for name in a_vault_names} == before_a_vault


@pytest.mark.parametrize("profile_mode", ["edit", "activate"])
def test_stale_deleted_openai_profile_is_rejected_without_touching_active_profile(
    isolated_settings,
    profile_mode,
):
    config.save_llm_settings(
        {
            "confirm_sensitive_change": True,
            "profile_mode": "edit",
            "profile_id": "openai",
            "openai": {
                "display_name": "OpenAI Builtin",
                "base_url": "https://api.openai.com/v1",
                "model": "gpt-5",
                "available_models": ["gpt-5"],
                "wire_api": "responses",
                "max_tokens": 500,
            },
        }
    )
    first = config.save_llm_settings(
        {
            "confirm_sensitive_change": True,
            "profile_mode": "create",
            "provider": "openai",
            "openai": {
                "display_name": "OpenAI Primary",
                "base_url": "https://api.openai.com/v1",
                "model": "gpt-5",
                "available_models": ["gpt-5"],
                "wire_api": "responses",
                "max_tokens": 1000,
            },
        }
    )["saved_profile_id"]
    second = config.save_llm_settings(
        {
            "confirm_sensitive_change": True,
            "profile_mode": "create",
            "provider": "openai",
            "openai": {
                "display_name": "OpenAI Primary",
                "base_url": "https://api.openai.com/v1",
                "model": "gpt-5",
                "available_models": ["gpt-5"],
                "wire_api": "responses",
                "max_tokens": 2000,
            },
        }
    )["saved_profile_id"]
    assert first != second and first != "openai"
    config.delete_llm_provider_history({"profile_id": first, "confirm_sensitive_change": True})
    assert config.get_active_provider_id() == second

    before_bytes = isolated_settings.path.read_bytes()
    isolated_settings.write.reset_mock()

    with pytest.raises(config.SettingsError, match=first):
        config.save_llm_settings(
            {
                "confirm_sensitive_change": True,
                "validation_mode": "edit",
                "profile_mode": profile_mode,
                "profile_id": first,
                "provider": "openai",
                "openai": {
                    "profile_id": first,
                    "display_name": "OpenAI Primary",
                    "base_url": "https://api.openai.com/v1",
                    "model": "gpt-5",
                    "available_models": ["gpt-5"],
                    "wire_api": "responses",
                    "max_tokens": 1000,
                },
            }
        )

    isolated_settings.write.assert_not_called()
    assert isolated_settings.path.read_bytes() == before_bytes
    assert config.get_active_provider_id() == second
    assert config.get_provider_profile_settings(second)["max_tokens"] == 2000


def test_create_new_same_endpoint_profile_keeps_default_b_unchanged(deleted_same_endpoint_pair):
    ctx = deleted_same_endpoint_pair
    created = config.save_llm_settings(
        {
            "confirm_sensitive_change": True,
            "validation_mode": "create",
            "profile_mode": "create",
            "custom": _custom_section(max_tokens=4096, api_key="fixture-c"),
        }
    )
    pid_c = created["saved_profile_id"]
    assert pid_c != ctx.pid_b
    assert config.get_active_provider_id() == ctx.pid_b
    assert config.get_provider_profile_settings(ctx.pid_b)["max_tokens"] == 2048
    assert config.get_provider_profile_settings(ctx.pid_b)["api_key"] == "fixture-b"
    assert config.get_provider_profile_settings(pid_c)["max_tokens"] == 4096
    assert config.get_provider_profile_settings(pid_c)["api_key"] == "fixture-c"


def test_legacy_idless_and_builtin_profile_operations_remain_compatible(isolated_settings):
    # Legacy ID-less edit/activate on custom slot.
    config.save_llm_settings(
        {
            "confirm_sensitive_change": True,
            "profile_mode": "edit",
            "custom": _custom_section(max_tokens=3072),
        }
    )
    assert config.get_custom_settings()["max_tokens"] == 3072

    config.save_llm_settings(
        {
            "confirm_sensitive_change": True,
            "profile_mode": "activate",
            "profile_id": "custom",
            "provider": "custom",
        }
    )
    assert config.get_llm_provider() == "custom"

    # Legacy builtin openai edit/activate with builtin profile_id="openai".
    config.save_llm_settings(
        {
            "confirm_sensitive_change": True,
            "profile_mode": "edit",
            "profile_id": "openai",
            "openai": {
                "base_url": "https://api.openai.com/v1",
                "model": "gpt-5",
                "max_tokens": 512,
            },
        }
    )
    config.save_llm_settings(
        {
            "confirm_sensitive_change": True,
            "profile_mode": "activate",
            "profile_id": "openai",
            "provider": "openai",
        }
    )
    assert config.get_llm_provider() == "openai"
    assert config.get_openai_settings()["max_tokens"] == 512


def test_projected_legacy_custom_and_history_only_profiles_remain_editable_and_activatable(
    isolated_settings,
):
    legacy_url = "https://legacy-only.invalid/v1"
    history_pid = "history-projected"
    isolated_settings.path.write_text(
        json.dumps(
            {
                "llm": {
                    "provider": "custom",
                    "custom": {
                        "display_name": "Legacy Slot",
                        "base_url": legacy_url,
                        "model": "legacy-model",
                        "wire_api": "chat",
                        "max_tokens": 777,
                    },
                    "provider_history": [
                        {
                            "profile_id": history_pid,
                            "provider": "custom",
                            "display_name": "Projected History",
                            "base_url": "https://history-only.invalid/v1",
                            "model": "history-model",
                            "wire_api": "chat",
                            "max_tokens": 888,
                        }
                    ],
                }
            }
        )
    )
    projected_profiles = config.get_provider_profiles(resolve_credentials=False)
    legacy_pid = helpers.legacy_provider_profile_id("custom", legacy_url)
    assert legacy_pid in projected_profiles
    assert history_pid in projected_profiles

    edited_legacy = config.save_llm_settings(
        {
            "confirm_sensitive_change": True,
            "validation_mode": "edit",
            "profile_mode": "edit",
            "profile_id": legacy_pid,
            "custom": {
                "profile_id": legacy_pid,
                "display_name": "Legacy Slot",
                "base_url": legacy_url,
                "model": "legacy-model",
                "wire_api": "chat",
                "max_tokens": 999,
            },
        }
    )
    assert edited_legacy["saved_profile_id"] == legacy_pid
    assert config.get_provider_profile_settings(legacy_pid)["max_tokens"] == 999

    activated_history = config.save_llm_settings(
        {
            "confirm_sensitive_change": True,
            "validation_mode": "edit",
            "profile_mode": "activate",
            "profile_id": history_pid,
            "provider": "custom",
        }
    )
    assert activated_history["saved_profile_id"] == history_pid
    assert config.get_active_provider_id() == history_pid
    assert config.get_provider_profile_settings(legacy_pid)["max_tokens"] == 999
