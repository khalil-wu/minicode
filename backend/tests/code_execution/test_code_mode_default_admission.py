from __future__ import annotations

from dataclasses import replace
from types import SimpleNamespace

import pytest

from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.tool_schema_derivation import effective_toolset_policy, requested_tool_mode
from backend.config import AgentSettings, AppConfig, LLMSettings, load_config
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack, load_config_layers_state
from backend.config_requirements import ConfigRequirements, RequirementSource, RequirementViolation
from backend.feature_flags import FeatureFlags
from backend.permissions.context import PermissionContext
from backend.tools.code_execution import ExecTool, WaitTool
from backend.tools.registry import ToolRegistry
from backend.ws.handler import WebSocketSession


def source_config(monkeypatch, *layers, requirements=None):
    stack = ConfigLayerStack(tuple(ConfigLayer(ConfigLayerSource(kind), data) for kind, data in
        (layers or (("user", {}),))), requirements=ConfigRequirements(raw={"features": requirements or {}}))
    monkeypatch.setattr("backend.config.load_config_layer_stack", lambda **_kwargs: stack)
    return load_config(resolve_credentials=False)


def requested(config, *, declaration="", adapter=""):
    snapshot = ModelExecutionSnapshot(config=config, llm=SimpleNamespace(configured_tool_mode=lambda: adapter),
        provider=config.llm.provider, model=config.llm.model,
        model_info=SimpleNamespace(tool_mode=declaration) if declaration else None)
    return requested_tool_mode(default_code_mode_only=config.agent.code_mode_only,
        model_execution=snapshot, llm=snapshot.llm), snapshot


@pytest.mark.parametrize("data,expected", [
    ({}, "direct"),
    ({"features": {"code_mode": True}}, "code_mode"),
    ({"features": {"code_mode_only": True}}, "code_mode_only"),
    ({"features": {"code_mode": False, "code_mode_only": False}}, "direct"),
    ({"agent": {"code_mode_only": True}}, "code_mode_only"),
    ({"agent": {"code_mode_only": False}}, "code_mode"),
])
def test_source_config_mode_reaches_the_actual_tool_schema(monkeypatch, tmp_path, data, expected):
    config = source_config(monkeypatch, ("user", data))
    mode, snapshot = requested(config)
    assert mode == expected
    assert config.agent.code_mode_only is None
    registry = ToolRegistry()
    registry.register(ExecTool()); registry.register(WaitTool())
    policy = effective_toolset_policy(base_policy=None, tool_registry=registry, disabled_tools=set(),
        requires_explicit_workspace=False, workspace_root=tmp_path, permission_mode="bypass",
        tool_mode=mode, model_execution=snapshot)
    names = {row["function"]["name"] for row in registry.get_schemas(toolset_policy=policy)}
    assert ({"exec", "wait"} <= names) if expected != "direct" else {"exec", "wait"}.isdisjoint(names)


@pytest.mark.parametrize("layers,expected", [
    ((("user", {"agent": {"code_mode_only": True}, "features": {"code_mode": True}}),), "code_mode"),
    ((("user", {"agent": {"code_mode_only": False}, "features": {"code_mode_only": True}}),), "code_mode_only"),
    ((("user", {"agent": {"code_mode_only": True}, "features": {"code_mode_only": False}}),), "direct"),
    ((("user", {"agent": {"code_mode_only": True}}),
      ("session_flags", {"features": {"code_mode_only": False}})), "code_mode"),
    ((("user", {"features": {"code_mode_only": True}}),
      ("session_flags", {"agent": {"code_mode_only": False}})), "code_mode"),
])
def test_same_layer_canonical_group_and_existing_layer_order(monkeypatch, layers, expected):
    config = source_config(monkeypatch, *layers)
    assert requested(config)[0] == expected


def test_configured_only_dependency_survives_a_managed_only_optout(monkeypatch):
    config = source_config(monkeypatch, ("user", {"features": {"code_mode_only": True}}),
        requirements={"code_mode_only": False})
    assert requested(config)[0] == "code_mode"
    assert config.feature_flags.enabled("code_mode")
    assert not config.feature_flags.enabled("code_mode_only")


def test_managed_mode_pin_rejects_the_only_dependency_conflict(monkeypatch):
    with pytest.raises(RequirementViolation, match="code_mode"):
        source_config(monkeypatch, ("user", {"features": {"code_mode_only": True}}),
            requirements={"code_mode": False})


def test_environment_is_captured_once_and_retained_snapshot_is_not_reinterpreted(monkeypatch):
    monkeypatch.setenv("MINICODE_FEATURE_CODE_MODE_ONLY", "true")
    config = source_config(monkeypatch)
    mode, snapshot = requested(config)
    assert mode == "code_mode_only"
    monkeypatch.setenv("MINICODE_FEATURE_CODE_MODE_ONLY", "false")
    config.feature_flags.flags["code_mode_only"] = False
    retained = replace(snapshot)
    assert requested_tool_mode(default_code_mode_only=None, model_execution=retained, llm=retained.llm) == "code_mode_only"
    assert retained.config.agent.code_mode_only is None
    assert requested(source_config(monkeypatch))[0] == "direct"


@pytest.mark.parametrize("legacy,expected", [(True, "code_mode_only"), (False, "code_mode")])
def test_legacy_host_settings_are_normalized_once_without_mutating_the_caller(legacy, expected):
    config = AppConfig(llm=LLMSettings(api_key="fixture"), agent=AgentSettings(code_mode_only=legacy),
        feature_flags=FeatureFlags({"custom_feature": True}))
    mode, snapshot = requested(config)
    assert mode == expected and config.agent.code_mode_only is legacy
    assert dict(config.feature_flags.flags) == {"custom_feature": True}
    assert snapshot.config.agent.code_mode_only is None
    assert snapshot.config.feature_flags.enabled("custom_feature")
    assert requested_tool_mode(default_code_mode_only=not legacy, model_execution=replace(snapshot), llm=None) == expected
    changed = replace(snapshot, config=replace(snapshot.config, agent=AgentSettings(code_mode_only=not legacy)))
    assert requested_tool_mode(default_code_mode_only=legacy, model_execution=changed, llm=None) == ("code_mode" if legacy else "code_mode_only")


@pytest.mark.parametrize("declaration,adapter,expected", [
    ("direct", "code_mode_only", "direct"), ("code_mode", "direct", "code_mode"),
    ("", "direct", "direct"),
])
def test_model_and_adapter_declarations_still_precede_feature_defaults(monkeypatch, declaration, adapter, expected):
    config = source_config(monkeypatch, ("user", {"features": {"code_mode_only": True}}))
    assert requested(config, declaration=declaration, adapter=adapter)[0] == expected


@pytest.mark.parametrize("features,expected", [({}, "direct"), ({"code_mode": True}, "code_mode"),
    ({"code_mode_only": True}, "code_mode_only")])
def test_idle_projection_and_active_owner_share_the_admitted_mode(monkeypatch, tmp_path, features, expected):
    config = source_config(monkeypatch, ("user", {"features": features}))
    mode, snapshot = requested(config)
    assert mode == expected
    registry = ToolRegistry()
    captured = []
    def project(**kwargs):
        captured.append(kwargs)
        return SimpleNamespace(admitted_mode=kwargs["tool_mode"])
    monkeypatch.setattr("backend.agent.tool_schema_derivation.effective_toolset_policy", project)
    owner = SimpleNamespace(toolset_policy=object())
    session = SimpleNamespace(active_conversation_id="conv_mode", config=config,
        run_manager=SimpleNamespace(context_for=lambda _id: None), _extension_runtime_states={},
        _model_runtime_for_conversation=lambda _id: None, provider=config.llm.provider, selected_model=config.llm.model,
        session_lifecycle=SimpleNamespace(current_workspace_root=lambda: tmp_path), permission_context=PermissionContext())
    projected = WebSocketSession.runtime_toolset_policy(session, registry)
    assert projected.admitted_mode == expected
    assert captured[-1]["config_snapshot"] is config
    session.run_manager.context_for = lambda _id: owner
    assert WebSocketSession.runtime_toolset_policy(session, registry) is owner.toolset_policy
    assert len(captured) == 1


def test_managed_pins_cannot_be_bypassed_by_an_explicit_sdk_legacy_override(monkeypatch):
    config = source_config(monkeypatch, requirements={"code_mode_only": False})
    _, snapshot = requested(config)
    overridden = replace(snapshot, config=replace(snapshot.config, agent=AgentSettings(code_mode_only=True)))
    assert requested_tool_mode(default_code_mode_only=True, model_execution=overridden, llm=None) == "code_mode"
    assert not overridden.config.feature_flags.enabled("code_mode_only")


@pytest.mark.parametrize("capture", [False, True])
def test_managed_conflict_keeps_the_captured_requirement_source(monkeypatch, capture):
    source = RequirementSource("system_requirements_toml", location="/isolated/requirements.toml")
    requirements = ConfigRequirements(raw={"features": {"code_mode": False}}, sources={"features": source})
    stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"),
        {"features": {"code_mode_only": True}}),), requirements=requirements)
    monkeypatch.setattr("backend.config.load_config_layer_stack", lambda **_kwargs: stack)
    with pytest.raises(RequirementViolation) as rejected:
        if capture:
            requested(AppConfig(llm=LLMSettings(api_key="fixture"), agent=AgentSettings(code_mode_only=None),
                feature_flags=FeatureFlags({"code_mode_only": True}), config_layer_stack=stack))
        else:
            load_config(resolve_credentials=False)
    assert rejected.value.field == "features.code_mode"
    assert rejected.value.source == source
    assert rejected.value.candidate is True and rejected.value.allowed is False


def test_reattached_managed_stack_checks_a_retained_snapshot_without_legacy_input(monkeypatch):
    _, snapshot = requested(source_config(monkeypatch, ("user", {"features": {"code_mode_only": True}})))
    assert snapshot.config.agent.code_mode_only is None
    requirements = ConfigRequirements(raw={"features": {"code_mode": False}})
    stack = ConfigLayerStack((), requirements=requirements)
    with pytest.raises(RequirementViolation, match="features.code_mode"):
        replace(snapshot, config=replace(snapshot.config, config_layer_stack=stack))


@pytest.mark.parametrize("parent,child,expected", [
    ("[profiles.parent.features]\ncode_mode_only = true\n",
     "[profiles.child.agent]\ncode_mode_only = false\n", "code_mode"),
    ("[profiles.parent.agent]\ncode_mode_only = true\n",
     "[profiles.child.features]\ncode_mode_only = false\n", "code_mode"),
])
def test_inherited_profile_normalizes_each_legacy_input_before_merging(monkeypatch, tmp_path, parent, child, expected):
    root = tmp_path / "state"
    root.mkdir()
    (root / "config.toml").write_text(parent + '\n[profiles.child]\nprofile = "parent"\n' + child)
    monkeypatch.setenv("CODEX_HOME", str(root))
    stack = load_config_layers_state(state_root=root, user_config_file=root / "settings.json", profile="child",
        system_config_path=root / "missing-system.toml", requirements_path=root / "missing-requirements.toml")
    monkeypatch.setattr("backend.config.load_config_layer_stack", lambda **_kwargs: stack)
    assert requested(load_config(resolve_credentials=False))[0] == expected


@pytest.mark.asyncio
async def test_sdk_session_bool_override_uses_the_same_admission_and_real_execution(monkeypatch, tmp_path):
    from backend.agent.run_context import RunContext
    from backend.agent.state import AgentState
    from backend.artifact.store import ArtifactStore
    from backend.sdk import SDKSession
    from backend.tests.code_execution.test_code_execution import FixtureTool, ScriptModel

    config = source_config(monkeypatch, ("user", {"features": {"code_mode_only": True}}))
    tool = FixtureTool(count=1)
    registry = ToolRegistry()
    for item in (ExecTool(), WaitTool(), tool):
        registry.register(item)
    async with SDKSession(session_id="source-mode-sdk", config=config, tool_registry=registry,
        workspace_root=tmp_path, artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
        permission_context=PermissionContext(mode="bypass")) as sdk:
        for legacy, expected in ((True, "code_mode_only"), (False, "code_mode")):
            model = ScriptModel('const rows = await tools.rows({}); text(rows.structuredContent.rows.length);',
                exec_name="exec", wait_name="wait", parent_id=f"source-mode-{legacy}")
            state = AgentState(user_message="Read the isolated rows", workspace_root=tmp_path)
            model.receipt_state = state
            owner = RunContext()
            async for _event in sdk.query(state.user_message, llm=model, state=state, run_context=owner,
                agent_settings=AgentSettings(code_mode_only=legacy, max_iterations=4)):
                pass
            assert state.terminal_status == "completed"
            assert model.reports[-1]["output"] == ["1"]
            assert requested_tool_mode(default_code_mode_only=None, model_execution=owner.model_execution, llm=model) == expected
            assert ("rows" in model.visible_tool_names[0]) is (not legacy)
    assert tool.executions == 2
    assert config.agent.code_mode_only is None and config.feature_flags.enabled("code_mode_only")


@pytest.mark.parametrize("features,expected", [({}, False), ({"code_mode_only": True}, True)])
def test_manual_compaction_entry_projects_source_mode_into_its_actual_schema(monkeypatch, tmp_path, features, expected):
    from backend.ws.handlers.conversation import _capture_manual_compaction_model

    config = source_config(monkeypatch, ("user", {"features": features}))
    registry = ToolRegistry()
    registry.register(ExecTool()); registry.register(WaitTool())
    adapter = object()
    monkeypatch.setattr("backend.config.load_config", lambda **_kwargs: config)
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda *_args, **_kwargs: adapter)
    current = SimpleNamespace(model_selection={"provider": "openai", "model": config.llm.model})
    session = SimpleNamespace(_extension_runtime_states={}, _model_runtime_for_conversation=lambda _id: None,
        _conversation_tool_registry=lambda _id: registry,
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda _record: tmp_path),
        permission_context_for_conversation=lambda *_args, **_kwargs: PermissionContext(mode="bypass"))
    snapshot, root, schemas = _capture_manual_compaction_model(session, current, "source-mode-compact")
    names = {row["function"]["name"] for row in schemas}
    assert ({"exec", "wait"} <= names) if expected else {"exec", "wait"}.isdisjoint(names)
    assert root == tmp_path and snapshot.llm is adapter
