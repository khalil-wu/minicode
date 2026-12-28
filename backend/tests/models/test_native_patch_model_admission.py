"""Native ModelInfo Option admission reaches the shared schema/execution gate."""
import json
from copy import deepcopy
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path

import pytest

from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.tool_execution import toolset_policy_guard_reason
from backend.agent.tool_schema_derivation import effective_toolset_policy
from backend.config import AppConfig, LLMSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.feature_flags import load_feature_flags
from backend.llm.base import ToolCallEvent
from backend.llm.model_request_policy import source_model_request_capabilities
from backend.llm.model_runtime import ModelRuntime
from backend.llm.provider_contracts import ModelDefinition, ModelOrigin
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services.llm_provider_helpers import parse_native_model_catalog
from backend.services.llm_provider_service import ModelsCacheEntry
from backend.tools.apply_patch import ApplyPatchTool
from backend.tools.code_execution import ToolExecTool
from backend.tools.registry import ToolRegistry
from backend.tools.subagent_context import (
    build_agent_execution_profile,
    subagent_toolset_policy,
)
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY

SOURCE_MODEL = json.loads(Path(__file__).parents[1].joinpath("fixtures", "source_native_model_info.json").read_text())["model_info"]
PROVIDER = "patch_fixture"
MODEL = "unknown-patch-metadata-fixture"


def catalog_record(option):
    record = {**deepcopy(SOURCE_MODEL), "slug": MODEL}
    record.pop("apply_patch_tool_type", None)
    if option != "omitted":
        record["apply_patch_tool_type"] = option
    return record


@pytest.mark.parametrize("explicit", [False, True])
@pytest.mark.parametrize("option", ["omitted", None, "freeform"])
def test_native_patch_option_decodes_absent_as_none_and_preserves_explicit_values(explicit, option):
    decoded = parse_native_model_catalog({"models": [catalog_record(option)]}, explicit=explicit)[0]
    assert "apply_patch_tool_type" in decoded
    assert decoded["apply_patch_tool_type"] == (None if option == "omitted" else option)


@pytest.fixture
def native_runtime(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path))
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex-home"))
    monkeypatch.setattr(ModelRuntime, "_stored_credential", lambda *_: None)
    runtime = ModelRuntime(settings_snapshot={"model_provider": PROVIDER, "model": MODEL,
        "features": {"hooks": False}, "model_providers": {PROVIDER: {"name": "Patch fixture",
            "base_url": "http://127.0.0.1:1/v1", "wire_api": "responses",
            "requires_openai_auth": False, "model_catalog_url": "http://127.0.0.1:1/catalog"}}},
        provider_configs={}, cwd=tmp_path)
    try:
        yield runtime
    finally:
        runtime.retire()


@pytest.mark.parametrize("child", [False, True])
@pytest.mark.parametrize("option", ["synthetic", "omitted", None, "freeform"])
def test_admitted_native_descriptor_controls_root_child_nested_and_retained_patch_gates(native_runtime, child, option):
    runtime = native_runtime
    owner = runtime._native_catalog(PROVIDER)
    if option != "synthetic":
        record = parse_native_model_catalog({"models": [catalog_record(option)]}, explicit=True)[0]
        owner.entry = ModelsCacheEntry(fetched_at=datetime.now(UTC).isoformat(), models=[MODEL],
            native_models=[record], identity=owner._identity(), client_version=owner.client_version)
    model = runtime.resolve_adapter_spec(PROVIDER, MODEL).model
    expected_option = "freeform" if option == "freeform" else None
    assert model.origin is (ModelOrigin.SYNTHETIC if option == "synthetic" else ModelOrigin.PROVIDER)
    assert model.extra["apply_patch_tool_type"] == expected_option
    assert source_model_request_capabilities(MODEL, model)["apply_patch_tool_type"] == expected_option

    # Freeze the admitted descriptor, then change the live owner. Retained steps
    # keep their admitted option rather than borrowing the latest catalog value.
    config = AppConfig(llm=LLMSettings(provider=PROVIDER, model=MODEL, api_key="", tool_mode="direct"),
        feature_flags=load_feature_flags({}, managed_requirements={}),
        config_layer_stack=ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"), {}),)))
    snapshot = ModelExecutionSnapshot(config=config, llm=None, provider=PROVIDER, model=MODEL, model_info=model)
    replacement = parse_native_model_catalog({"models": [catalog_record(None if option == "freeform" else "freeform")]}, explicit=True)[0]
    owner.entry = replace(owner.entry, native_models=[replacement]) if owner.entry else ModelsCacheEntry(
        fetched_at=datetime.now(UTC).isoformat(), models=[MODEL], native_models=[replacement],
        identity=owner._identity(), client_version=owner.client_version)
    registry = ToolRegistry()
    registry.register(ApplyPatchTool())
    registry.register(ToolExecTool())
    base = subagent_toolset_policy(execution_profile=build_agent_execution_profile(), permission_mode="confirm") if child else None
    policy = effective_toolset_policy(base_policy=base, tool_registry=registry, disabled_tools=set(),
        requires_explicit_workspace=False, workspace_root=None, permission_mode="confirm",
        model_execution=snapshot, is_subagent=child)
    for nested in (False, True):
        surface = replace(policy.with_active_tool_selection({"apply_patch"}), nested_surface=nested, code_mode_only=False)
        names = {schema["function"]["name"] for schema in registry.get_schemas(toolset_policy=surface)}
        context = ToolExecutionContext(permission=PermissionContext(), metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: surface})
        available = option == "freeform"
        assert ("apply_patch" in names) is available
        view = registry.get_schema_view("apply_patch", toolset_policy=surface)
        assert bool(view and (view.direct or view.code_mode_available)) is available
        assert (not toolset_policy_guard_reason(ToolCallEvent("admitted", "apply_patch", {}), registry, context)) is available


def test_legacy_model_without_native_option_keeps_existing_patch_policy():
    model = ModelDefinition(provider="custom", id="legacy-patch-fixture", name="Legacy fixture", api="openai-responses", base_url="")
    assert "apply_patch_tool_type" not in model.extra
    assert "apply_patch_tool_type" not in source_model_request_capabilities(model.id, model)
    config = AppConfig(llm=LLMSettings(provider=model.provider, model=model.id, api_key=""),
        feature_flags=load_feature_flags({}, managed_requirements={}),
        config_layer_stack=ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"), {}),)))
    registry = ToolRegistry()
    registry.register(ApplyPatchTool())
    registry.register(ToolExecTool())
    policy = effective_toolset_policy(base_policy=None, tool_registry=registry, disabled_tools=set(),
        requires_explicit_workspace=False, workspace_root=None, permission_mode="confirm",
        model_execution=ModelExecutionSnapshot(config=config, llm=None, provider=model.provider, model=model.id, model_info=model))
    surface = policy.with_active_tool_selection({"apply_patch"})
    assert "apply_patch" in {schema["function"]["name"] for schema in registry.get_schemas(toolset_policy=surface)}
    context = ToolExecutionContext(permission=PermissionContext(), metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: surface})
    assert not toolset_policy_guard_reason(ToolCallEvent("legacy", "apply_patch", {}), registry, context)
