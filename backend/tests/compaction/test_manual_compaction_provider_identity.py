import asyncio
from types import SimpleNamespace

import pytest

from backend.config import AppConfig, LLMSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.permissions.context import PermissionContext
from backend.tools.registry import ToolRegistry
from backend.ws.agent_runner import _config_with_selected_builtin_provider
from backend.ws.handlers.conversation import _capture_manual_compaction_model, _resolve_side_query_model


@pytest.fixture
def provider_config(monkeypatch):
    snapshot = {"llm": {"provider": "anthropic", "openai": {"model": "gateway-default"}}}
    default = AppConfig(
        llm=LLMSettings(provider="anthropic", model="other", api_key="fixture-other",
                        base_url="https://other.invalid", wire_api="anthropic"),
        config_layer_stack=ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"), snapshot),)),
    )

    def resolve_selected(settings):
        assert settings["llm"]["provider"] == "openai"
        assert settings["llm"]["openai"] == snapshot["llm"]["openai"]
        return LLMSettings(provider="openai", model="gateway-default", api_key="fixture-selected",
                           base_url="https://gateway.invalid/v1", wire_api="responses")

    monkeypatch.setattr("backend.config.load_config", lambda **kwargs: default)
    monkeypatch.setattr("backend.config.load_llm_settings", resolve_selected)
    monkeypatch.setattr("backend.services.llm_adapter_factory.build_wire_adapter", lambda settings, **kw: settings)
    monkeypatch.setattr("backend.services.llm_adapter_factory._bind_config_model_request_policy",
                        lambda adapter, *_: adapter)
    return default


@pytest.mark.parametrize("selected_model", ["explicit", ""])
def test_compact_uses_selected_provider_transport_and_conversation_model(provider_config, tmp_path, selected_model):
    session = SimpleNamespace(
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda _: tmp_path),
        _model_runtime_for_conversation=lambda _: None,
        _extension_runtime_states={},
        _conversation_tool_registry=lambda _: ToolRegistry(),
        permission_context_for_conversation=lambda *args, **kwargs: PermissionContext(),
    )
    conversation = SimpleNamespace(model_selection={
        "provider": "openai", "model": selected_model, "reasoning_effort": "high",
    })
    prepared, _, _ = _capture_manual_compaction_model(session, conversation, "owner")
    assert prepared.llm == prepared.config.llm
    assert prepared.llm.provider == "openai"
    assert prepared.llm.model == (selected_model or "gateway-default")
    assert prepared.llm.reasoning_effort == "high"
    assert prepared.llm.base_url == "https://gateway.invalid/v1"
    assert prepared.llm.api_key == "fixture-selected"
    assert prepared.llm.wire_api == "responses"
    assert provider_config.llm.provider == "anthropic"
    assert provider_config.config_layer_stack.effective_config()["llm"]["provider"] == "anthropic"


@pytest.mark.parametrize(("active", "override", "expected"), [
    (True, "conversation-choice", "conversation-choice"),
    (True, "", "active-session-choice"),
    (False, "", "gateway-default"),
])
def test_side_query_preserves_conversation_and_active_session_selection(
    provider_config, tmp_path, active, override, expected,
):
    target = SimpleNamespace(id="owner", model_selection={"provider": "openai", "model": override})
    session = SimpleNamespace(
        active_conversation_id=target.id if active else "other",
        provider="openai",
        selected_model="active-session-choice",
        _model_override_active=True,
        _resolve_available_models=lambda *_: ["gateway-default", "active-session-choice", "conversation-choice"],
    )
    selected, adapter = asyncio.run(_resolve_side_query_model(session, target, tmp_path))
    assert adapter == selected.llm
    assert adapter.provider == "openai"
    assert adapter.model == expected
    assert adapter.base_url == "https://gateway.invalid/v1"
    assert adapter.api_key == "fixture-selected"
    assert adapter.wire_api == "responses"
    assert provider_config.llm.provider == "anthropic"
    assert provider_config.config_layer_stack.effective_config()["llm"]["provider"] == "anthropic"


@pytest.mark.parametrize(("provider", "runtime"), [
    ("openai", None), ("saved-profile", None), ("anthropic", object()),
])
def test_existing_transport_owners_are_preserved(provider, runtime, monkeypatch):
    config = AppConfig(llm=LLMSettings(provider="openai", model="default", api_key="fixture"))
    monkeypatch.setattr("backend.config.load_llm_settings", lambda _: pytest.fail("unexpected reload"))
    assert _config_with_selected_builtin_provider(
        config, provider, settings_data={}, model_runtime=runtime,
    ) is config
