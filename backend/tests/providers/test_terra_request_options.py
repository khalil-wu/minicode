from __future__ import annotations

import json

import pytest

from backend.config import load_config
from backend.llm.base import LLMMessage, StreamEventType
from backend.llm.model_request_policy import source_model_request_capabilities
from backend.llm.model_runtime import ModelRuntime
from backend.services.llm_adapter_factory import create_session_llm
from backend.tests.providers.test_bedrock_provider_chain import endpoint


@pytest.mark.asyncio
async def test_core_017_terra_verbosity_and_priority_enter_real_http_requests(tmp_path, monkeypatch):
    settings_file = tmp_path / "settings.json"
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(tmp_path / "managed"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "requirements.toml"))
    monkeypatch.delenv("MINICODE_MAX_CONTEXT_TOKENS", raising=False)
    monkeypatch.setattr("backend.config_helpers.STATE_ROOT", tmp_path, raising=False)
    monkeypatch.setattr("backend.config_helpers.SETTINGS_FILE", settings_file, raising=False)
    monkeypatch.setattr("backend.config.STATE_ROOT", tmp_path, raising=False)
    monkeypatch.setattr("backend.config.SETTINGS_FILE", settings_file, raising=False)
    monkeypatch.setattr("backend.config_layers.STATE_ROOT", tmp_path, raising=False)
    monkeypatch.setattr("backend.config_layers.SETTINGS_FILE", settings_file, raising=False)

    terra_caps = source_model_request_capabilities("gpt-6.1-terra")
    assert terra_caps["support_verbosity"] is True
    assert terra_caps["default_verbosity"] == "low"
    assert any(tier["id"] == "priority" for tier in terra_caps["service_tiers"])

    with endpoint() as (url, requests):
        for model_name, expected_verbosity, expected_tier in [
            ("gpt-6.1-sol", "high", "priority"),
            ("gpt-6.1-terra", "high", "priority"),
            ("unknown-fixture-model", None, None),
        ]:
            settings = {
                "model_verbosity": "high",
                "service_tier": "priority",
                "llm": {
                    "provider": "custom",
                    "custom": {
                        "base_url": url,
                        "api_key": "metadata-fixture-key",
                        "model": model_name,
                        "models": [model_name],
                        "wire_api": "responses",
                        "proxy_mode": "direct",
                    },
                },
            }
            (tmp_path / "settings.json").write_text(json.dumps(settings))
            cfg = load_config(cwd=None, resolve_credentials=False)
            runtime = ModelRuntime(
                settings_snapshot=cfg.config_layer_stack.effective_config(),
                provider_configs={},
                cwd=tmp_path,
            )
            adapter = create_session_llm(cfg, model_override=model_name, model_runtime=runtime)
            before = len(requests)
            try:
                assert await adapter.simple_chat([LLMMessage(role="user", content="side")]) == "AWS_RESULT"
                events = [ev async for ev in adapter.stream_chat([LLMMessage(role="user", content="main")])]
                assert any(ev.type is StreamEventType.DONE for ev in events)
                observed = requests[before:]
                assert len(observed) == 2
                for _, _, _, body in observed:
                    assert body["model"] == model_name
                    assert body.get("text", {}).get("verbosity") == expected_verbosity
                    assert body.get("service_tier") == expected_tier
                if model_name == "gpt-6.1-terra":
                    info = runtime.get_model("custom", model_name)
                    assert info is not None
                    assert info.context_window == 500_000
                    assert info.max_context_window == 872_000
            finally:
                await adapter.aclose()
                runtime.retire()

        # Default verbosity ("low") is emitted for gpt-6.1-terra when model_verbosity is omitted.
        default_settings = {
            "llm": {
                "provider": "custom",
                "custom": {
                    "base_url": url,
                    "api_key": "metadata-fixture-key",
                    "model": "gpt-6.1-terra",
                    "models": ["gpt-6.1-terra"],
                    "wire_api": "responses",
                    "proxy_mode": "direct",
                },
            },
        }
        (tmp_path / "settings.json").write_text(json.dumps(default_settings))
        cfg = load_config(cwd=None, resolve_credentials=False)
        runtime = ModelRuntime(
            settings_snapshot=cfg.config_layer_stack.effective_config(),
            provider_configs={},
            cwd=tmp_path,
        )
        adapter = create_session_llm(cfg, model_override="gpt-6.1-terra", model_runtime=runtime)
        before = len(requests)
        try:
            assert await adapter.simple_chat([LLMMessage(role="user", content="default verbosity")]) == "AWS_RESULT"
            body = requests[before][3]
            assert body["model"] == "gpt-6.1-terra"
            assert body.get("text", {}).get("verbosity") == "low"
            assert body.get("service_tier") is None
        finally:
            await adapter.aclose()
            runtime.retire()
