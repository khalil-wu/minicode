import json
from types import SimpleNamespace

import pytest

from backend.config import AppConfig, LLMSettings
from backend.llm.model_runtime import ModelRuntime
from backend.llm.model_selection import model_thinking_levels
from backend.services.llm_config_service import llm_model_updated_payload
from backend.tests.models.test_draft_model_selection import disk_snapshot, draft_catalog
from backend.ws.command_handlers import SessionCommandHandlersMixin
from backend.ws.handler import WebSocketSession


@pytest.fixture
def declared_anthropic_catalog(tmp_path):
    settings = {"llm": {"provider": "anthropic", "anthropic": {
        "model": "declared-model", "available_models": ["declared-model"],
        "reasoning_effort": "high", "thinking_budget": 2048,
        "model_metadata": {"declared-model": {
            "reasoning_effort_levels": ["high"], "default_reasoning_effort": "high",
        }},
    }}}
    catalog = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=tmp_path)
    yield catalog
    catalog.retire()


def selection_projection(catalog, effort, *, resolved_effort=None):
    model = catalog.get_model("anthropic", "declared-model")
    payload = llm_model_updated_payload(
        provider="anthropic", selected_model=model.id, available_models=[model.id],
        workspace_root=None, provider_metadata=catalog.provider_payload("anthropic", model.id),
        configured_reasoning_effort=effort,
        resolved_reasoning_effort=resolved_effort,
    )
    payload.update(model_selection_mode="model", default_model_selection=None,
        available_model_options=[{"model": model.id,
            "reasoning_effort_levels": list(model_thinking_levels(model)),
            "default_reasoning_effort": model.default_reasoning_effort}])
    return payload


def runtime_projection(payload):
    config = AppConfig(llm=LLMSettings(api_key="", provider=payload["provider"], model=payload["model"],
        wire_api=payload["wire_api"], reasoning_effort=payload["configured_reasoning_effort"],
        reasoning_effort_levels=tuple(payload["declared_reasoning_effort_levels"]),
        thinking_budget=payload["thinking_budget"]))
    host = SimpleNamespace(config=config, provider=payload["provider"])
    return WebSocketSession._provider_capabilities_payload(host, payload)


@pytest.mark.parametrize("effort", ["off", "high"])
def test_declared_selection_survives_model_event_and_runtime_restore(declared_anthropic_catalog, effort):
    payload = selection_projection(declared_anthropic_catalog, effort, resolved_effort=effort)
    restored = runtime_projection(payload)

    assert payload["reasoning_effort"] == effort
    assert payload["effective_reasoning_effort"] == effort
    assert payload["configured_reasoning_effort"] == effort
    assert payload["reasoning_effort_levels"] == ["off", "high"]
    assert payload["reasoning_effort_supported"] is True
    assert payload["wire_reasoning_effort"] == ""
    assert restored["effective_reasoning_effort"] == effort
    assert restored["configured_reasoning_effort"] == effort
    assert restored["wire_reasoning_effort"] == ""
    assert restored["available_model_options"] == payload["available_model_options"]


def test_resolved_off_is_distinct_from_retained_high_configuration(declared_anthropic_catalog):
    payload = selection_projection(declared_anthropic_catalog, "high", resolved_effort="off")
    restored = runtime_projection(payload)

    assert payload["configured_reasoning_effort"] == "high"
    assert payload["reasoning_effort"] == "off"
    assert payload["wire_reasoning_effort"] == ""
    assert restored["configured_reasoning_effort"] == "high"
    assert restored["effective_reasoning_effort"] == "off"
    assert restored["wire_reasoning_effort"] == ""


def test_unadvertised_none_is_retained_as_evidence_without_becoming_a_selection(declared_anthropic_catalog):
    payload = selection_projection(declared_anthropic_catalog, "none")
    restored = runtime_projection(payload)

    assert payload["configured_reasoning_effort"] == "none"
    assert payload["effective_reasoning_effort"] == ""
    assert restored["configured_reasoning_effort"] == "none"
    assert restored["effective_reasoning_effort"] == ""
    assert "none" not in payload["reasoning_effort_levels"]


def test_model_name_does_not_add_a_reasoning_ladder(tmp_path):
    settings = {"llm": {"provider": "openai", "openai": {
        "model": "claude-sonnet-4-6", "available_models": ["claude-sonnet-4-6"],
        "wire_api": "responses", "reasoning_effort": "high",
    }}}
    catalog = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=tmp_path)
    try:
        model = catalog.get_model("openai", "claude-sonnet-4-6")
        assert model.api == "openai-responses"
        assert model.reasoning is False
        assert model_thinking_levels(model) == ("off",)
        payload = llm_model_updated_payload(provider="openai", selected_model=model.id,
            available_models=[model.id], workspace_root=None,
            provider_metadata=catalog.provider_payload("openai", model.id),
            configured_reasoning_effort="high", resolved_reasoning_effort="off")
        assert payload["configured_reasoning_effort"] == "high"
        assert payload["effective_reasoning_effort"] == "off"
        assert payload["reasoning_effort_levels"] == []
        assert payload["reasoning_effort_supported"] is False
        assert payload["wire_reasoning_effort"] == ""
    finally:
        catalog.retire()


class ProjectionHost(SessionCommandHandlersMixin):
    def __init__(self, catalog, config, workspace_root):
        self.config = config
        self.provider = config.llm.provider
        self.selected_model = config.llm.model
        self.available_models = [model.id for model in catalog.get_models(self.provider)]
        self.models_source = "configured"
        self.active_conversation_id = "visible-owner"
        self._model_override_active = True
        self._model_runtime_for_conversation = lambda _owner: catalog
        self.session_lifecycle = SimpleNamespace(workspace_root_for_conversation=lambda *_args: workspace_root)
        self.conversation_repo = SimpleNamespace(get_conversation_summary=lambda _owner: SimpleNamespace(
            model_selection={"provider": self.provider, "model": self.selected_model,
                "reasoning_effort": config.llm.reasoning_effort, "selection_mode": "model"}))


@pytest.mark.parametrize("raw_effort", ["high", "none"])
def test_owner_projection_resolves_off_without_rewriting_configuration(tmp_path, raw_effort):
    settings = {"llm": {"provider": "openai", "openai": {
        "model": "claude-sonnet-4-6", "available_models": ["claude-sonnet-4-6"],
        "wire_api": "responses", "reasoning_effort": raw_effort,
    }}}
    catalog = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=tmp_path)
    config = AppConfig(llm=LLMSettings(api_key="", provider="openai", model="claude-sonnet-4-6",
        wire_api="responses", reasoning_effort=raw_effort))
    try:
        host = ProjectionHost(catalog, config, tmp_path)
        payload = host._llm_selection_payload(config_snapshot=config)
        restored = runtime_projection(payload)

        assert payload["conversation_id"] == "visible-owner"
        assert payload["configured_reasoning_effort"] == raw_effort
        assert payload["reasoning_effort"] == "off"
        assert payload["effective_reasoning_effort"] == "off"
        assert payload["reasoning_effort_supported"] is False
        assert payload["reasoning_effort_levels"] == []
        assert payload["wire_reasoning_effort"] == ""
        assert payload["available_model_options"] == [{"model": "claude-sonnet-4-6",
            "reasoning_effort_levels": ["off"], "default_reasoning_effort": "off",
            "service_tiers": [], "default_service_tier": None}]
        assert payload["default_model_selection"]["reasoning_effort"] == "off"
        assert restored["effective_reasoning_effort"] == "off"
        assert restored["configured_reasoning_effort"] == raw_effort
        assert restored["wire_reasoning_effort"] == ""
        assert config.llm.reasoning_effort == raw_effort
        assert catalog.provider_payload("openai", "claude-sonnet-4-6")["configured_reasoning_effort"] == raw_effort
    finally:
        catalog.retire()


@pytest.mark.parametrize("model_id", ["gpt-6-astra", "claude-opus-4-7", "unknown-catalog-model"])
def test_selected_model_speed_catalog_reaches_live_options_and_runtime_restore(tmp_path, model_id):
    from backend.llm.model_request_policy import source_model_request_capabilities

    settings = {"llm": {"provider": "openai", "openai": {
        "model": model_id, "available_models": [model_id], "wire_api": "responses",
    }}}
    catalog = ModelRuntime(settings_snapshot=settings, provider_configs={},
        models_path=tmp_path / "absent-models.json", cwd=tmp_path)
    config = AppConfig(llm=LLMSettings(api_key="", provider="openai", model=model_id, wire_api="responses"))
    try:
        definition = catalog.get_model("openai", model_id)
        expected = source_model_request_capabilities(model_id, definition)["service_tiers"]
        host = ProjectionHost(catalog, config, tmp_path)
        payload = host._llm_selection_payload(config_snapshot=config)
        restored = runtime_projection(payload)
        assert payload["service_tiers"] == expected
        assert payload["available_model_options"][0]["service_tiers"] == expected
        assert payload["default_service_tier"] is None
        assert payload["service_tier"] == ""
        assert restored["service_tiers"] == expected
        assert restored["default_service_tier"] is None
        assert restored["service_tier"] == ""
        if model_id == "gpt-6-astra":
            assert expected == [{"id": "priority", "name": "Fast", "description": "2x speed, increased usage"}]
            payload["service_tiers"][0]["name"] = "Changed in one response"
            assert source_model_request_capabilities(model_id, definition)["service_tiers"][0]["name"] == "Fast"
        else:
            assert expected == []
    finally:
        catalog.retire()


@pytest.mark.asyncio
@pytest.mark.parametrize("tier_id", ["enterprise_speed", "EnterpriseCapacity"])
async def test_speed_selection_uses_owned_model_override_and_rejects_unadvertised_ids_before_persisting(tmp_path, tier_id):
    from backend.llm.model_request_policy import resolve_model_request_policy

    tiers = [{"id": tier_id, "name": "Enterprise speed", "description": "Configured provider capacity"}]
    settings = {"llm": {"provider": "custom", "custom": {
        "model": "gpt-6-astra", "available_models": ["gpt-6-astra"], "wire_api": "responses",
    }}}
    catalog = ModelRuntime(settings_snapshot=settings, provider_configs={"custom": {"models": [{
        "id": "gpt-6-astra", "api": "openai-responses", "base_url": "https://fixture.invalid/v1",
        "service_tiers": tiers,
    }]}}, models_path=tmp_path / "absent-models.json", cwd=tmp_path)
    config = AppConfig(llm=LLMSettings(api_key="", provider="custom", model="gpt-6-astra", wire_api="responses"))
    selection = {"provider": "custom", "model": "gpt-6-astra", "service_tier": "priority"}
    writes = []
    try:
        host = ProjectionHost(catalog, config, tmp_path)
        host.conversation_repo = SimpleNamespace(
            get_conversation_summary=lambda _owner: SimpleNamespace(id="visible-owner", model_selection=dict(selection)),
            update_model_selection=lambda owner, **fields: (writes.append((owner, fields)), selection.update(fields)),
        )
        host.run_manager = SimpleNamespace(context_for=lambda _owner: None)
        payload = host._llm_selection_payload(config_snapshot=config)
        assert payload["service_tiers"] == tiers
        assert payload["service_tier"] == ""
        assert selection["service_tier"] == "priority"
        for rejected in ("priority", "fast", "ultrafast", "flex", "not-in-catalog"):
            with pytest.raises(ValueError, match="not supported"):
                await host.set_service_tier(rejected, conversation_id="visible-owner")
            assert writes == []
        applied = await host.set_service_tier(tier_id, conversation_id="visible-owner")
        assert applied == tier_id
        assert selection["service_tier"] == applied
        # Switching to a different conversation must not expose this tier.
        other = SimpleNamespace(id="other-owner", model_selection={})
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(host, "active_conversation_id", other.id)
            patch.setattr(host.conversation_repo, "get_conversation_summary", lambda _owner: other)
            assert host._llm_selection_payload(config_snapshot=config)["service_tier"] == ""
        assert host._llm_selection_payload(config_snapshot=config)["service_tier"] == applied
        policy = resolve_model_request_policy(config, model="gpt-6-astra",
            definition=catalog.get_model("custom", "gpt-6-astra"), root_service_tier=applied)
        assert policy.service_tier_for_request(applied) == tier_id
        assert policy.service_tier_for_request("priority") is None
        assert await host.set_service_tier(None, conversation_id="visible-owner") == ""
    finally:
        catalog.retire()


@pytest.mark.asyncio
async def test_models_without_speed_catalog_reject_selection_even_after_target_turn_ends(tmp_path):
    import asyncio

    from backend.agent.model_activation import ModelActivationTargetUnavailable

    model_id = "unknown-catalog-model"
    settings = {"llm": {"provider": "openai", "openai": {"model": model_id, "available_models": [model_id]}}}
    catalog = ModelRuntime(settings_snapshot=settings, provider_configs={},
        models_path=tmp_path / "absent-models.json", cwd=tmp_path)
    config = AppConfig(llm=LLMSettings(api_key="", provider="openai", model=model_id))
    writes = []

    def ended_turn():
        raise ModelActivationTargetUnavailable()

    try:
        host = ProjectionHost(catalog, config, tmp_path)
        host.conversation_repo.update_model_selection = lambda owner, **fields: writes.append((owner, fields))
        state = SimpleNamespace(turn_id="ended-turn", updates=asyncio.Lock(), capture=ended_turn)
        owner = SimpleNamespace(model_activation=state)
        task = object()
        host.run_manager = SimpleNamespace(context_for=lambda _owner: owner, running_task_for=lambda _owner: task)
        with pytest.raises(ValueError, match="not supported"):
            await host.set_service_tier("priority", conversation_id="visible-owner")
        with pytest.raises(ValueError, match="not supported"):
            await host.update_turn_model_settings("visible-owner", "ended-turn", service_tier="priority")
        assert writes == []
        assert await host.set_service_tier(None, conversation_id="visible-owner") == ""
    finally:
        catalog.retire()


@pytest.mark.parametrize("raw_effort", ["high", "none"])
def test_draft_api_publishes_resolved_off_and_retains_raw_configuration(draft_catalog, raw_effort):
    settings_file = draft_catalog.root / "state" / "settings.json"
    settings = json.loads(settings_file.read_text(encoding="utf-8"))
    settings["llm"]["custom"].update(wire_api="responses", reasoning_effort=raw_effort)
    settings_file.write_text(json.dumps(settings), encoding="utf-8")
    before = disk_snapshot(draft_catalog.root)

    response = draft_catalog.client.get("/api/llm/draft-selection",
        params={"workspace_root": str(draft_catalog.project)})
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["configured_reasoning_effort"] == raw_effort
    assert payload["reasoning_effort"] == "off"
    assert payload["effective_reasoning_effort"] == "off"
    assert payload["reasoning_effort_supported"] is False
    assert payload["reasoning_effort_levels"] == []
    assert payload["wire_reasoning_effort"] == ""
    assert payload["default_model_selection"]["reasoning_effort"] == "off"
    assert disk_snapshot(draft_catalog.root) == before


@pytest.mark.parametrize("declared_levels", [("low", "high"), ("low", "medium", "high")])
def test_anthropic_multilevel_models_retain_off_across_catalog_ws_and_restore(tmp_path, declared_levels):
    import asyncio
    from unittest.mock import AsyncMock

    settings = {
        "llm": {
            "provider": "anthropic",
            "anthropic": {
                "model": "multi-claude",
                "available_models": ["multi-claude"],
                "reasoning_effort": "high",
                "thinking_budget": 2048,
                "model_metadata": {
                    "multi-claude": {
                        "reasoning_effort_levels": list(declared_levels),
                        "default_reasoning_effort": "high",
                    }
                },
            },
        }
    }
    catalog = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=tmp_path)
    try:
        model = catalog.get_model("anthropic", "multi-claude")
        assert model_thinking_levels(model) == ("off", *declared_levels)
        provider_meta = catalog.provider_payload("anthropic", "multi-claude")
        assert provider_meta["reasoning_effort_levels"] == ["off", *declared_levels]

        saved_selection = {
            "provider": "anthropic",
            "model": "multi-claude",
            "reasoning_effort": "high",
            "selection_mode": "model",
        }
        config = AppConfig(
            llm=LLMSettings(
                api_key="fixture",
                provider="anthropic",
                model="multi-claude",
                wire_api="anthropic",
                reasoning_effort="high",
                reasoning_effort_levels=declared_levels,
                thinking_budget=2048,
            )
        )
        host = ProjectionHost(catalog, config, tmp_path)
        host._provider_override_active = False
        host._resolve_llm_provider = lambda _s=None: "anthropic"
        host._resolve_available_models = lambda _p, _s=None: ["multi-claude"]
        host._resolve_models_source = lambda _p, _s=None: "configured"
        host.refresh_llm_selection = lambda **_kwargs: None
        host.conversation_repo = SimpleNamespace(
            get_conversation_summary=lambda _owner: SimpleNamespace(id="visible-owner", model_selection=dict(saved_selection)),
            update_model_selection=lambda _cid, **kw: saved_selection.update(
                provider=kw["provider"],
                model=kw["model"],
                reasoning_effort=kw["reasoning_effort"],
                selection_mode=kw["selection_mode"],
            ),
        )
        host.emit_command_error = AsyncMock()

        ok = asyncio.run(
            host.set_selected_model(
                "multi-claude",
                manual_override=True,
                conversation_id="visible-owner",
                reasoning_effort="off",
            )
        )
        assert ok is True
        assert saved_selection["reasoning_effort"] == "off"
        assert host.config.llm.reasoning_effort == "off"

        payload = host._llm_selection_payload(config_snapshot=host.config)
        restored = runtime_projection(payload)
        assert payload["reasoning_effort"] == "off"
        assert payload["effective_reasoning_effort"] == "off"
        assert payload["reasoning_effort_levels"] == ["off", *declared_levels]
        assert payload["reasoning_effort_supported"] is True
        assert restored["effective_reasoning_effort"] == "off"
        assert restored["reasoning_effort_levels"] == ["off", *declared_levels]

        ok_high = asyncio.run(
            host.set_selected_model(
                "multi-claude",
                manual_override=True,
                conversation_id="visible-owner",
                reasoning_effort="high",
            )
        )
        assert ok_high is True
        assert saved_selection["reasoning_effort"] == "high"
    finally:
        catalog.retire()
