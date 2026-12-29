from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.run_context import RunContext
from backend.config import AppConfig, LLMSettings
from backend.tools import subagent_support


@pytest.mark.asyncio
async def test_selected_same_model_default_effort_builds_new_adapter(tmp_path, monkeypatch):
    model = SimpleNamespace(id="same-model", reasoning=True, default_reasoning_effort="low", reasoning_effort_levels=("low", "high"), context_window=0)
    parent = SimpleNamespace(_provider="provider", _model="same-model", current_reasoning_effort=lambda: "high", supported_reasoning_efforts=lambda: ("low", "high"))
    child = SimpleNamespace(_provider="provider", _model="same-model", supported_reasoning_efforts=lambda: ("low", "high"))
    apply_effort = Mock()
    monkeypatch.setattr(subagent_support, "apply_model_thinking_level", apply_effort)
    build = Mock(return_value=child)
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", build)
    context = RunContext(model_execution=ModelExecutionSnapshot(llm=parent, config=AppConfig(llm=LLMSettings(api_key="fixture")), provider="provider", model="same-model", thinking_level="high", model_runtime=SimpleNamespace(get_model=lambda p, m: model)))
    result = await subagent_support._resolve_subagent_llm(parent, parent_metadata={}, run_context=context, agent_type="general-purpose", model_override="same-model", workspace_root=tmp_path)
    assert result.llm is child and result.owns_llm
    assert result.effort == "low"
    apply_effort.assert_called_once_with(child, model, "low")


@pytest.mark.asyncio
async def test_task_provider_override_resolves_in_target_provider(tmp_path, monkeypatch):
    parent = SimpleNamespace(_provider="original", _model="original-sonnet")
    target_model = SimpleNamespace(id="target-sonnet", name="Sonnet", reasoning=False, context_window=0)
    registry = SimpleNamespace(get_models=lambda provider: [target_model] if provider == "requested" else [], get_model=lambda provider, model: target_model if (provider, model) == ("requested", "target-sonnet") else None, get_provider=lambda provider: object())
    context = RunContext(model_execution=ModelExecutionSnapshot(llm=parent, config=AppConfig(llm=LLMSettings(api_key="fixture")), provider="original", model="original-sonnet", model_runtime=registry))
    resolved = await subagent_support._resolve_subagent_llm(parent, parent_metadata={}, run_context=context, agent_type="general-purpose", model_override="sonnet", provider_override="requested", workspace_root=tmp_path, build_adapter=False)
    assert (resolved.provider, resolved.model) == ("requested", "target-sonnet")
    with pytest.raises(ValueError, match="conflicts"):
        await subagent_support._resolve_subagent_llm(parent, parent_metadata={}, run_context=context, agent_type="general-purpose", model_override="other/model", provider_override="requested", workspace_root=tmp_path, build_adapter=False)
