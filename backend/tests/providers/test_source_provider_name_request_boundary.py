"""ModelProviderInfo.name controls item privacy, independent of destination."""
from copy import deepcopy
from dataclasses import replace
import json

import httpx
import pytest

from backend.config import LLMSettings
from backend.config_helpers import SettingsError, load_llm_settings
from backend.llm.base import LLMMessage, StreamEventType
from backend.llm.model_runtime import ModelRuntime
from backend.llm.provider_models import ProviderModelsStorage
from backend.llm.openai_adapter import OpenAIAdapter
from backend.services.llm_adapter_factory import _build_registered_provider_adapter
from backend.tests.responses.test_responses_websocket import collect, endpoint, terminal


@pytest.mark.asyncio
@pytest.mark.parametrize("provider,name,url,openai", [
    ("openai", None, "https://gateway.example/v1", True),
    ("custom", "OpenAI", "https://gateway.example/v1", True),
    ("custom", "OpenAI", "http://127.0.0.1:123/v1", True),
    ("openai", "Other", "https://api.openai.com/v1", False),
    ("openai", " OpenAI ", "https://api.openai.com/v1", False),
    ("custom", "openai", "https://chatgpt.com/backend-api/codex", False),
    ("custom", None, "https://api.openai.com/v1", False),
    ("openai", "", "https://fixture.invalid/v1", False),
])
async def test_actual_http_keeps_only_the_name_based_native_item_boundary(provider, name, url, openai):
    items = [
        {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "answer"}],
         "encrypted_content": "opaque-message", "internal_chat_message_metadata_passthrough": {"turn_id": "owned"}},
        {"type": "function_call", "name": "inspect", "call_id": "owned", "arguments": "{}",
         "encrypted_content": "opaque-call", "encrypted_function_args": ["opaque-args"]},
        *[{"type": kind, "encrypted_content": "opaque-context"} for kind in ("reasoning", "compaction", "context_compaction")],
        {"type": "function_call_output", "call_id": "owned", "output": json.dumps({"encrypted_content": "user data"})},
    ]
    original = deepcopy(items)
    requests = []
    def send(request):
        requests.append(json.loads(request.content))
        return httpx.Response(200, json=terminal("reply")["response"])
    async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as client:
        adapter = OpenAIAdapter(LLMSettings(api_key="fixture", provider=provider, provider_name=name,
            base_url=url, model="fixture-model", wire_api="responses"), http_client=client)
        try:
            await adapter._create_responses_request({"model": "fixture-model", "input": items})
        finally:
            await adapter.aclose()
    sent = requests[0]["input"]
    assert sent[2:] == original[2:] and items == original
    assert ("internal_chat_message_metadata_passthrough" in sent[0]) is openai
    assert ("encrypted_content" in sent[0]) is openai
    assert ("encrypted_function_args" in sent[1]) is openai
    assert sent[0]["content"] == original[0]["content"]
    assert sent[1]["call_id"] == "owned" and sent[1]["arguments"] == "{}"


@pytest.mark.asyncio
@pytest.mark.parametrize("provider,name,openai", [("custom", "OpenAI", True), ("openai", "Other", False)])
async def test_actual_websocket_uses_the_same_name_for_base_and_admitted_items(provider, name, openai):
    async def respond(socket, request, index):
        await socket.send(json.dumps(terminal(str(index))))
    user = LLMMessage(role="user", content="authored", is_user_input=True,
        accepted_input={"order": 1, "model_item_id": "msg_authored", "turn_id": "turn",
                        "single_text": True, "text_start": 0, "text_length": 8})
    facts = deepcopy(user.accepted_input)
    async with endpoint(respond) as (adapter, requests, _connections):
        adapter._settings = replace(adapter._settings, provider=provider, provider_name=name)
        events = await collect(adapter, [LLMMessage(role="system", content="base"), user])
        assert events[-1].type == StreamEventType.DONE
        base, admitted = requests[0]["input"]
        assert base["id"].startswith("msg_") and admitted["id"] == "msg_authored"
        assert ("internal_chat_message_metadata_passthrough" in base) is openai
        assert ("internal_chat_message_metadata_passthrough" in admitted) is openai
        assert admitted["content"] == [{"type": "input_text", "text": "authored"}]
    assert user.accepted_input == facts


@pytest.mark.parametrize("name", ["OpenAI", " OpenAI ", "openai", "Other"])
@pytest.mark.parametrize("provider", ["fixture"])
def test_serialized_provider_name_reaches_settings_runtime_spec_and_factory(tmp_path, monkeypatch, name, provider):
    settings = {"model_provider": provider, "model": "fixture-model", "llm": {"provider": provider,
        provider: {"model": "fixture-model", "available_models": ["fixture-model"]}}, "model_providers": {provider: {
        "name": name, "base_url": "https://gateway.example/v1", "wire_api": "responses",
        "available_models": ["fixture-model"], "api_key": "fixture-key"}}}
    loaded = load_llm_settings(settings, resolve_credentials=False, cwd=tmp_path)
    expected_name = name
    assert loaded.is_openai_provider() is (name == "OpenAI")
    assert loaded.provider_name == name
    monkeypatch.setattr(ModelRuntime, "_stored_credential", lambda *_: None)
    runtime = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=tmp_path,
        models_path=tmp_path / "models.json", models_store=ProviderModelsStorage(path=tmp_path / "models-store.json"))
    try:
        spec = runtime.resolve_adapter_spec(provider, "fixture-model")
        assert spec.provider_name == expected_name
        adapter = _build_registered_provider_adapter(spec)
        assert adapter._settings.provider_name == expected_name
        assert adapter._settings.is_openai_provider() is (expected_name == "OpenAI")
    finally:
        runtime.retire()


@pytest.mark.parametrize('catalog', [None, 'https://chatgpt.com/backend-api/codex/models?deployment=one',
    'https://FOO.CHATGPT.COM/catalog', 'https://chat.openai.com/catalog',
    'https://api.chatgpt-staging.com/catalog'])
def test_builtin_openai_catalog_entry_cannot_replace_inference_identity_or_auth(tmp_path, monkeypatch, catalog):
    from backend.llm.oss_providers import (extract_model_provider_overrides,
        get_configured_model_provider_settings, resolve_configured_model_provider_credentials)
    entry = {'name': '', 'wire_api': 'responses', 'supports_websockets': False}
    if catalog is not None:
        entry['model_catalog_url'] = catalog
    settings = {'model_provider': 'openai', 'model': 'fixture-model',
        'openai_base_url': 'https://inference.example/v1',
        'llm': {'provider': 'openai', 'openai': {'model': 'fixture-model', 'available_models': ['fixture-model']}},
        'model_providers': {'openai': entry}}
    original = deepcopy(settings)
    assert extract_model_provider_overrides('openai', settings) == (
        {'model_catalog_url': catalog} if catalog is not None else {})
    assert get_configured_model_provider_settings('openai', settings, resolve_credentials=False) is None
    assert resolve_configured_model_provider_credentials('openai', settings) is None
    loaded = load_llm_settings(settings, resolve_credentials=False, cwd=tmp_path)
    assert loaded.base_url == 'https://inference.example/v1' and loaded.is_openai_provider()
    assert loaded.provider_name == 'OpenAI' and loaded.query_params == ()
    monkeypatch.setattr(ModelRuntime, '_stored_credential', lambda *_: None)
    runtime = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=tmp_path,
        models_path=tmp_path / 'models.json', models_store=ProviderModelsStorage(path=tmp_path / 'store.json'))
    try:
        assert runtime.get_provider('openai').name == 'OpenAI'
        if catalog is None:
            spec = runtime.resolve_adapter_spec('openai', 'fixture-model')
            assert spec.provider_name == 'OpenAI' and spec.base_url == loaded.base_url
        else:
            assert runtime.get_models('openai') == ()
            # Explicit catalogs own listing and exact metadata lookup. The
            # startup chain preserves a configured slug and constructs native
            # synthetic metadata when that slug is absent from the catalog.
            spec = runtime.resolve_adapter_spec('openai', 'fixture-model')
            assert spec.provider_name == 'OpenAI' and spec.base_url == loaded.base_url
            assert spec.model.id == 'fixture-model' and spec.model.context_window == 272_000
            assert spec.model.context_window_source == 'native_fallback_model_info'
            assert not spec.model.context_window_verified
            assert runtime.get_models('openai') == ()
        assert runtime._base_providers['openai'].get('model_catalog_url') == catalog
        assert not runtime._base_providers['openai'].get('has_explicit_mp_auth')
    finally:
        runtime.retire()
    assert settings == original


@pytest.mark.parametrize('catalog', ['http://chatgpt.com/catalog', 'https://api.openai.com/catalog',
    'https://chatgpt.com.evil.example/catalog', 'https://evilchatgpt.com/catalog',
    'https://chatgpt.com@evil.example/catalog', 'https://foo.chat.openai.com/catalog',
    'https://chatgpt.com./catalog', 'https://[broken/catalog', ' https://chatgpt.com/catalog'])
def test_builtin_openai_rejects_catalog_routing_outside_native_allowed_hosts(catalog):
    from backend.llm.oss_providers import extract_model_provider_overrides
    with pytest.raises(ValueError, match='model_providers.openai.model_catalog_url must use an allowed ChatGPT host'):
        extract_model_provider_overrides('openai', {'model_providers': {'openai': {'model_catalog_url': catalog}}})


@pytest.mark.parametrize("field,value", [("name", "Other"), ("base_url", "https://ignored.example/v1"),
    ("env_key", "OTHER_KEY"), ("experimental_bearer_token", "ignored-key"), ("http_headers", {}),
    ("query_params", {}), ("request_max_retries", 0), ("capabilities", {}), ("supports_websockets", True)])
def test_builtin_openai_nondefault_override_rejected_by_raw_config_producer(tmp_path, field, value):
    from backend.llm.oss_providers import configured_model_providers_map
    settings = {"model_provider": "openai", "model_providers": {"openai": {field: value}}}
    with pytest.raises(SettingsError, match="reserved built-in provider IDs"):
        configured_model_providers_map(settings)
    with pytest.raises(SettingsError, match="reserved built-in provider IDs"):
        load_llm_settings(settings, resolve_credentials=False, cwd=tmp_path)
    with pytest.raises(SettingsError, match="reserved built-in provider IDs"):
        ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=tmp_path)


@pytest.mark.parametrize("name", ["", "   "])
def test_custom_serialized_provider_name_cannot_be_empty(name):
    from backend.llm.oss_providers import configured_model_providers_map
    with pytest.raises(SettingsError, match="provider name must not be empty"):
        configured_model_providers_map({"model_providers": {"fixture": {"name": name}}})
