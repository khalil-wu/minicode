from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.agent_registry import DEFAULT_AGENT_NICKNAMES
from backend.agent.state import AgentState
from backend.agents.source_roles import (
    SourceAgentRole, inherit_role_restrictions, load_source_agent_roles,
    project_role_config, read_role_file, role_tool_denials, source_child_role,
)
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings, PermissionSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.feature_flags import FeatureFlags
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.skills.loader import SkillLoader
from backend.skills.manager import SkillManager
from backend.tools.agent_tools import TaskTool
from backend.tools.command_tool import RunCommandTool
from backend.tools.file_tools import ReadFileTool
from backend.tools.registry import ToolRegistry
from backend.tools.subagent_catalog import agent_type_description, normalize_agent_type
from backend.tools.subagent_context import build_subagent_prompt
from backend.tools.subagent_runtime import route_child_approval_request
from backend.tools.subagent_support import _resolve_subagent_llm


def role_stack(folder: Path, declaration: dict, *, version: str = "v1") -> AppConfig:
    folder.mkdir(parents=True, exist_ok=True)
    return AppConfig(llm=LLMSettings(api_key="test", provider="custom", model="source-model"),
        feature_flags=FeatureFlags({"multi_agent_v2": version == "v2"}),
        config_layer_stack=ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(folder / "config.toml")), {"agents": declaration}),)))


def test_layered_roles_discover_nested_toml_and_preserve_declared_precedence(tmp_path):
    user, project = tmp_path / "user", tmp_path / "project"
    (user / "agents").mkdir(parents=True)
    (project / "agents" / "nested").mkdir(parents=True)
    first = user / "agents" / "worker.toml"
    first.write_text('name="worker"\ndescription="User worker"\ndeveloper_instructions="Keep instructions"\nmodel="source-model"\n', encoding="utf-8")
    (project / "agents" / "nested" / "research.toml").write_text('name="researcher"\ndescription="Specific research"\ndeveloper_instructions="Research carefully"\n', encoding="utf-8")
    stack = ConfigLayerStack((
        ConfigLayer(ConfigLayerSource("user", file=str(user / "config.toml")), {"agents": {"worker": {"description": "Old metadata", "config_file": "agents/worker.toml"}}}),
        ConfigLayer(ConfigLayerSource("project", project_config_folder=str(project)), {"agents": {"worker": {"description": "Project guidance"}}}),
    ))
    roles = load_source_agent_roles(stack)
    assert roles["worker"].description == "Project guidance"
    assert roles["worker"].config_file == first.resolve()
    assert roles["worker"].overrides["developer_instructions"] == "Keep instructions"
    assert roles["researcher"].config_file == (project / "agents/nested/research.toml").resolve()


def test_malformed_discovered_roles_are_reported_and_not_selected(tmp_path, caplog):
    folder = tmp_path / "agents"
    folder.mkdir()
    (folder / "missing-instructions.toml").write_text('name="bad"\ndescription="Has no instructions"\n', encoding="utf-8")
    (folder / "bad-names.toml").write_text('name="bad-names"\ndescription="bad"\ndeveloper_instructions="x"\nnickname_candidates=["A", "A"]\n', encoding="utf-8")
    config = role_stack(tmp_path, {"enabled": True, "interrupt_message": True})
    assert load_source_agent_roles(config.config_layer_stack) == {}
    assert "Ignoring malformed agent role definition" in caplog.text


def test_role_only_projects_source_bounded_fields_and_relative_skill_paths(tmp_path):
    path = tmp_path / "bounded.toml"
    path.write_text('name="bounded"\ndescription="Bounded worker"\ndeveloper_instructions="Own one file"\n'
        'approval_policy="never"\nsandbox_mode="danger-full-access"\nmodel="source-model"\n'
        '[features]\nshell_tool=false\napps=false\nplugins=true\nmemory_tool=false\nrequest_permissions_tool=false\nweb_search=true\n'
        '[skills]\ninclude_instructions=false\nmax_context_tokens=999999\n'
        '[[skills.config]]\npath="skills/disabled"\nenabled=false\n'
        '[[skills.config]]\npath="skills/enabled"\nenabled=true\n', encoding="utf-8")
    role = read_role_file(path)
    assert role.overrides["features"] == {"shell_tool": False, "apps": False, "memories": False, "request_permissions_tool": False}
    assert role.overrides["skills"] == {"include_instructions": False, "config": [{"path": str((tmp_path / "skills/disabled").resolve()), "enabled": False}]}
    assert "approval_policy" not in role.overrides and "sandbox_mode" not in role.overrides


def test_source_explorer_is_not_a_private_read_only_prompt():
    assert normalize_agent_type(None) == "default"
    assert build_subagent_prompt("explorer", "Find the entry point") == "Find the entry point"
    assert build_subagent_prompt("worker", "Change one file") == "Change one file"
    assert "READ-ONLY" in build_subagent_prompt("explore", "Legacy investigation")
    role = SourceAgentRole("worker", "Configured worker", overrides={"model": "locked", "model_reasoning_effort": "high"})
    guidance = agent_type_description(["worker"], get_custom_agent=lambda name: role)
    assert "Configured worker" in guidance and "locked" in guidance and "cannot be changed" in guidance


@pytest.mark.asyncio
@pytest.mark.parametrize("agent_type, requested, expected", [
    ("worker", True, ("ConfiguredWorker",)),
    ("worker", False, ("DefaultWorker",)),
    ("explorer", True, DEFAULT_AGENT_NICKNAMES),
])
async def test_resolved_child_captures_nickname_candidates_from_selected_source_role(tmp_path, agent_type, requested, expected):
    from backend.tests.test_task_model_resolution import _parent_fixture, _parent_run_context

    parent, _runtime, config, metadata = _parent_fixture()
    config.config_layer_stack = role_stack(tmp_path, {
        "default": {"description": "Default", "nickname_candidates": ["DefaultWorker"]},
        "worker": {"description": "Worker", "nickname_candidates": ["ConfiguredWorker"]},
    }, version="v2").config_layer_stack
    metadata["_subagent_parent_runtime"]["config"] = config
    owner = _parent_run_context(metadata)
    resolved = await _resolve_subagent_llm(parent, parent_metadata={}, run_context=owner,
        agent_type=agent_type, role_requested=requested, multi_agent_version="v2", fork_turns="none",
        workspace_root=tmp_path, build_adapter=False)
    assert resolved.nickname_candidates == expected
    config.config_layer_stack = role_stack(tmp_path, {}).config_layer_stack
    assert resolved.nickname_candidates == expected


@pytest.mark.parametrize("version, requested, expected", [("v1", False, False), ("v2", False, False), ("v2", True, True)])
def test_full_history_fork_role_layer_is_selected_only_by_source_rule(tmp_path, version, requested, expected):
    path = tmp_path / "worker.toml"
    path.write_text('developer_instructions="Worker instructions"\n', encoding="utf-8")
    config = role_stack(tmp_path, {"worker": {"description": "Worker", "config_file": "worker.toml"}}, version=version)
    result = source_child_role(config, role_name="worker", role_requested=requested, fork_turns="all")
    assert bool(result) is expected
    if version == "v1":
        with pytest.raises(ValueError, match="Full-history forked agents inherit"):
            source_child_role(config, role_name="worker", role_requested=True, fork_turns="all")


@pytest.mark.asyncio
async def test_role_model_is_applied_after_validating_request_and_preserves_prepared_effort(tmp_path, monkeypatch):
    from backend.tests.test_task_model_resolution import _parent_fixture, _parent_run_context

    parent, _runtime, config, metadata = _parent_fixture()
    path = tmp_path / "worker.toml"
    path.write_text('model="claude-opus-4-6"\n', encoding="utf-8")
    config.config_layer_stack = role_stack(tmp_path, {"worker": {"description": "Locked worker", "config_file": "worker.toml"}}).config_layer_stack
    metadata["_subagent_parent_runtime"]["config"] = config
    owner = _parent_run_context(metadata)
    result = await _resolve_subagent_llm(parent, parent_metadata={}, run_context=owner, agent_type="worker", model_override="claude-sonnet-4-6", effort_override="low", workspace_root=tmp_path, build_adapter=False)
    assert result.model == "claude-opus-4-6" and result.effort == "low"
    assert parent._settings.model == "claude-sonnet-4-6"
    with pytest.raises(ValueError, match="Unknown model"):
        await _resolve_subagent_llm(parent, parent_metadata={}, run_context=owner, agent_type="worker", model_override="invented-model", workspace_root=tmp_path, build_adapter=False)
    with pytest.raises(ValueError, match="not supported"):
        await _resolve_subagent_llm(parent, parent_metadata={}, run_context=owner, agent_type="worker", effort_override="ultra", workspace_root=tmp_path, build_adapter=False)


@pytest.mark.asyncio
@pytest.mark.parametrize("selection", ["explicit", "default", "role_overrides_request"])
async def test_v2_rejects_disabled_requested_child_before_role_or_adapter_creation(tmp_path, selection):
    from backend.tests.test_task_model_resolution import _parent_fixture, _parent_run_context

    parent, runtime, config, metadata = _parent_fixture()
    disabled = "claude-opus-4-6"
    runtime.models[1] = replace(runtime.models[1], extra={"multi_agent_version": "disabled"})
    options = {"model_override": disabled, "role_requested": False}
    if selection == "default":
        config.config_layer_stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("session_flags"),
            {"agents": {"default_subagent_model": disabled}}),))
        options["model_override"] = ""
    elif selection == "role_overrides_request":
        (tmp_path / "worker.toml").write_text('model="claude-sonnet-4-6"\n', encoding="utf-8")
        config.config_layer_stack = role_stack(tmp_path, {"worker": {"description": "Worker", "config_file": "worker.toml"}}).config_layer_stack
        options["role_requested"] = True
    metadata["_subagent_parent_runtime"]["config"] = config
    owner = _parent_run_context(metadata)
    with pytest.raises(ValueError, match="Unknown model.*spawn_agent") as error:
        await _resolve_subagent_llm(parent, parent_metadata={}, run_context=owner, agent_type="worker",
            multi_agent_version="v2", workspace_root=tmp_path, build_adapter=True, **options)
    available = str(error.value).split("Available models:", 1)[1]
    assert disabled not in available and "claude-sonnet-4-6" in available
    assert parent.close_calls == 0


@pytest.mark.asyncio
async def test_disabled_child_metadata_does_not_change_v1_or_inherited_v2_selection(tmp_path):
    from backend.tests.test_task_model_resolution import _parent_fixture, _parent_run_context

    parent, runtime, _config, metadata = _parent_fixture()
    runtime.models = [replace(model, extra={"multi_agent_version": "disabled"}) for model in runtime.models]
    owner = _parent_run_context(metadata)
    inherited = await _resolve_subagent_llm(parent, parent_metadata={}, run_context=owner, agent_type="default",
        role_requested=False, multi_agent_version="v2", workspace_root=tmp_path, build_adapter=False)
    selected = await _resolve_subagent_llm(parent, parent_metadata={}, run_context=owner, agent_type="default",
        role_requested=False, multi_agent_version="v1", model_override="claude-opus-4-6", workspace_root=tmp_path, build_adapter=False)
    assert inherited.model == parent._settings.model and selected.model == "claude-opus-4-6"


def test_role_projection_keeps_parent_authority_and_restrictions_for_cold_resume(tmp_path):
    config = role_stack(tmp_path, {})
    parent_permissions = config.permissions
    parent = project_role_config(config, {"developer_instructions": "Parent instructions", "features": {"shell_tool": False},
        "skills": {"config": [{"path": str(tmp_path / "parent-skill"), "enabled": False}]}})
    restrictions = inherit_role_restrictions(parent, {"developer_instructions": "Child instructions", "skills": {"config": [{"path": str(tmp_path / "child-skill"), "enabled": False}]}})
    resumed = project_role_config(config, restrictions)
    assert resumed.permissions is parent_permissions
    assert resumed.feature_flags.flags["shell_tool"] is False
    assert parent.config_layer_stack.effective_config()["developer_instructions"] == "Parent instructions"
    assert resumed.config_layer_stack.effective_config()["developer_instructions"] == "Child instructions"
    assert {entry["path"] for entry in restrictions["skills"]["config"]} == {str(tmp_path / "parent-skill"), str(tmp_path / "child-skill")}


def test_role_skills_filter_child_snapshot_and_refresh_without_changing_parent(tmp_path, monkeypatch):
    roots = []
    for level, name in [("user", "disabled"), ("user", "keep"), ("builtin", "bundled")]:
        directory = tmp_path / name
        directory.mkdir()
        (directory / "SKILL.md").write_text(f'---\nname: {name}\ndescription: {name} skill\n---\nInstructions\n', encoding="utf-8")
        roots.append((level, directory))
    monkeypatch.setattr(SkillLoader, "_search_dirs", lambda self: roots)
    manager = SkillManager(SkillLoader(tmp_path))
    manager.discover()
    child = manager.snapshot(tmp_path, role_config={"bundled": {"enabled": False}, "config": [{"path": str(tmp_path / "disabled"), "enabled": False}]})
    assert {meta.name for meta in child.list_metas()} == {"keep"}
    assert {meta.name for meta in manager.list_metas()} == {"disabled", "keep", "bundled"}
    assert {meta.name for meta in child.snapshot(tmp_path).list_metas()} == {"keep"}
    named = manager.snapshot(tmp_path, role_config={"config": [{"name": "keep", "enabled": False}]})
    assert {meta.name for meta in named.list_metas()} == {"disabled", "bundled"}
    builder = ContextBuilder(skill_manager=child, workspace_root=tmp_path, developer_instructions="Specific role instructions", include_skill_instructions=False)
    messages = builder._render_prompt_messages(AgentState(user_message="Hello"), tmp_path)
    assert messages[1].role == "developer" and messages[1].content == "Specific role instructions"
    assert all("keep skill" not in message.content for message in messages)


def test_model_surface_advertises_only_source_roles_and_keeps_explicit_legacy_schema(monkeypatch):
    from backend.agents.loader import AgentDefinition
    from backend.tools import agent_tools

    monkeypatch.setattr(agent_tools, "discover_agents", lambda root: {"custom-source": SourceAgentRole("custom-source", "Real source role"),
        "legacy-markdown": AgentDefinition("legacy-markdown", "Legacy user agent", "Legacy instructions")})
    tool = TaskTool(artifact_store=object())
    assert tool.model_schema().parameters["properties"]["agent_type"]["enum"] == ["default", "explorer", "worker", "custom-source"]
    assert {"general-purpose", "explore", "plan", "legacy-markdown"}.issubset(tool.get_schema().parameters["properties"]["agent_type"]["enum"])


def test_legacy_markdown_named_worker_does_not_replace_source_builtin(tmp_path, monkeypatch):
    from backend.agents import loader
    from backend.agents.source_roles import discover_execution_agents

    folder = tmp_path / "legacy-agents"
    folder.mkdir()
    (folder / "worker.md").write_text('---\nname: worker\ndescription: Old worker\n---\nOld instructions\n', encoding="utf-8")
    monkeypatch.setattr(loader, "_agent_search_dirs", lambda root=None, **kwargs: [folder])
    names = discover_execution_agents(tmp_path, config=role_stack(tmp_path, {}))
    assert "worker" not in names
    assert names["legacy:worker"].prompt == "Old instructions"
    assert build_subagent_prompt("worker", "Implement", get_custom_agent=names.get) == "Implement"
    assert "Old instructions" in build_subagent_prompt("legacy:worker", "Implement", get_custom_agent=names.get)


@pytest.mark.parametrize("restricted", [False, True])
def test_execution_catalog_uses_captured_requirements_without_reloading_host_config(tmp_path, monkeypatch, restricted):
    from unittest.mock import Mock
    from backend.agents import loader
    from backend.agents.source_roles import discover_execution_agents
    from backend.config_requirements import ConfigRequirements

    workspace = tmp_path / "workspace"
    project_agents = workspace / ".minicode" / "agents"
    project_agents.mkdir(parents=True)
    managed = tmp_path / "managed"
    (managed / "agents").mkdir(parents=True)
    (project_agents / "custom.md").write_text("---\nname: custom\ndescription: Project custom agent\n---\nProject instruction", encoding="utf-8")
    (managed / "agents" / "admin.md").write_text("---\nname: admin\ndescription: Managed custom agent\n---\nManaged instruction", encoding="utf-8")
    monkeypatch.setattr(loader, "_get_managed_minicode_dir", lambda: managed)
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "user"))
    config = role_stack(tmp_path / "config", {})
    config = replace(config, config_layer_stack=replace(config.config_layer_stack,
        requirements=ConfigRequirements(raw={"strict_plugin_only_customization": ["agents"] if restricted else []})))
    reload = Mock(side_effect=AssertionError("An admitted catalog already owns its config"))
    monkeypatch.setattr("backend.config.load_config_layer_stack", reload)
    names = discover_execution_agents(workspace, config=config)
    reload.assert_not_called()
    assert ("custom" in names) is not restricted
    assert "admin" in names
    # A later admitted configuration can narrow the same on-disk catalog.
    restrictive = replace(config, config_layer_stack=replace(config.config_layer_stack,
        requirements=ConfigRequirements(raw={"strict_plugin_only_customization": ["agents"]})))
    assert "custom" not in discover_execution_agents(workspace, config=restrictive)


@pytest.mark.asyncio
async def test_cold_resume_reapplies_current_role_toml_instead_of_old_role_snapshot(tmp_path):
    from backend.tests.test_task_model_resolution import _parent_fixture, _parent_run_context

    parent, _runtime, config, metadata = _parent_fixture()
    path = tmp_path / "worker.toml"
    path.write_text('developer_instructions="Old role"\nnickname_candidates=["Original worker"]\n[features]\nshell_tool=false\n', encoding="utf-8")
    config.config_layer_stack = role_stack(tmp_path, {"worker": {"description": "Worker", "config_file": "worker.toml"}}).config_layer_stack
    metadata["_subagent_parent_runtime"]["config"] = config
    owner = _parent_run_context(metadata)
    first = await _resolve_subagent_llm(parent, parent_metadata={}, run_context=owner, agent_type="worker", workspace_root=tmp_path, build_adapter=False)
    assert first.source_role_name == "worker"
    assert first.nickname_candidates == ("Original worker",)
    assert first.role_overrides["features"]["shell_tool"] is False
    path.write_text('developer_instructions="Current role"\nnickname_candidates=["Current worker"]\n[features]\nshell_tool=true\n', encoding="utf-8")
    resumed = await _resolve_subagent_llm(parent, parent_metadata={}, run_context=owner, agent_type="worker", workspace_root=tmp_path,
        build_adapter=False, resume_source_role=True, resumed_role_name="worker")
    assert resumed.config.config_layer_stack.effective_config()["developer_instructions"] == "Current role"
    assert resumed.nickname_candidates == ("Current worker",)
    assert first.nickname_candidates == ("Original worker",)
    assert "shell_tool" not in resumed.role_overrides.get("features", {})


@pytest.mark.parametrize("subtype", ["request_permissions", "write_stdin"])
def test_child_approval_routes_parent_owner_without_reauthorizing_frozen_child(subtype):
    data = {"subtype": subtype, "tool_call_id": "call-1", "tool_name": "request_permissions" if subtype == "request_permissions" else "monitor",
        "args": {"permissions": {"network": {"enabled": True}}}, "permissions": {"network": {"enabled": True}},
        "stdin_action": {"id": "original-exec", "approval_id": "call-1", "input": "yes\n", "process_id": 77},
        "request_digest": "child-digest", "policy_identity": "child-policy", "turn_id": "child-turn", "message_id": "child-message", "conversation_id": "conversation"}
    parent = ToolExecutionContext(permission=PermissionContext(), conversation_id="conversation", metadata={"turn_id": "parent-turn", "assistant_message_id": "parent-message"})
    routed = route_child_approval_request(data, child_id="child", parent=parent)
    assert routed["tool_call_id"] == "child:call-1" and routed["turn_id"] == "parent-turn"
    assert routed["message_id"] == "parent-message" and routed["request_digest"] == "child-digest"
    assert routed["stdin_action"] == data["stdin_action"] and routed["permissions"] == data["permissions"]
    assert routed["child_approval_owner"]["turn_id"] == "child-turn"
    routed["permissions"]["network"]["enabled"] = False
    assert data["permissions"]["network"]["enabled"] is True and data["tool_call_id"] == "call-1"


class RecordingModel(LLMAdapter):
    def __init__(self):
        self.calls = []
        self._settings = LLMSettings(api_key="test", provider="custom", model="source-model")

    async def stream_chat(self, messages, tools=None, metadata=None):
        self.calls.append((messages, tools))
        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Finished")
        yield StreamEvent(type=StreamEventType.DONE)

    async def simple_chat(self, messages):
        return "Finished"

    def model_id(self):
        return "source-model"


@pytest.mark.asyncio
@pytest.mark.parametrize("parallel", [False, True])
@pytest.mark.parametrize("requested_role", [False, True])
async def test_task_uses_source_role_developer_and_real_hidden_tool_surface(tmp_path, parallel, requested_role):
    role = tmp_path / "worker.toml"
    role.write_text('developer_instructions="Own exactly feature.py"\nnickname_candidates=["FeatureWorker"]\n[features]\nshell_tool=false\nrequest_permissions_tool=false\n', encoding="utf-8")
    config = role_stack(tmp_path, {name: {"description": "Feature worker", "config_file": "worker.toml"}
        for name in ("worker", "default")})
    config.agent = replace(config.agent, code_mode_only=False)
    model = RecordingModel()
    runtime = AgentRuntime(metrics_file=tmp_path / "metrics.jsonl", swarm_store_dir=tmp_path / "swarm", enable_lease_heartbeat=False)
    runtime.start_run(run_id="parent", conversation_id="conversation")
    registry = ToolRegistry()
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    registry.register(ReadFileTool(artifacts))
    registry.register(RunCommandTool(artifacts))
    checker = PermissionChecker(PermissionSettings(), workspace_root=tmp_path)
    task = TaskTool(artifact_store=artifacts, workspace_root=tmp_path)
    registry.register(task)
    snapshot = ModelExecutionSnapshot(config=config, llm=model, provider="custom", model="source-model")
    parent = ToolExecutionContext(permission=checker.build_context(mode="bypass"), workspace_root=tmp_path,
        conversation_id="conversation", session_id="session", metadata={"run_id": "parent", "turn_id": "parent-turn"},
        tool_registry=registry, permission_checker=checker, llm=model, model_execution=snapshot,
        run_context=RunContext(agent_runtime=runtime, model_execution=snapshot))
    try:
        requested = {"description": "Feature", "prompt": "Inspect feature.py", **({"agent_type": "worker"} if requested_role else {})}
        args = {"parallel_tasks": [{**requested, "read_only": True}, {**requested, "description": "Second", "read_only": True}]} if parallel else requested
        result = await task.execute(args, parent)
        assert not result.is_error, result.content
        assert model.calls
        messages, tools = model.calls[0]
        assert any(message.role == "developer" and message.content == "Own exactly feature.py" for message in messages)
        assert any(message.role == "user" and "Inspect feature.py" in message.content for message in messages)
        assert all("Task:\nInspect feature.py" not in message.content for message in messages)
        names = {tool["function"]["name"] for tool in tools}
        assert "read_file" in names and "run_command" not in names
        records = [runtime.get_subagent(item["subagent_id"]) for item in result.runtime_metadata["parallel_subtasks"]] if parallel else [runtime.get_subagent(result.runtime_metadata["subagent_id"])]
        record = records[0]
        assert record.agent_type == ("worker" if requested_role else "default")
        assert record.nickname == "FeatureWorker" and record.display_name == "FeatureWorker"
        assert result.runtime_metadata["delegations"][0]["name"] == "FeatureWorker"
        if parallel:
            assert {child.nickname for child in records} == {"FeatureWorker", "FeatureWorker the 2nd"}
            assert [item["name"] for item in result.runtime_metadata["delegations"]] == [child.nickname for child in records]
        assert record.resume_config["source_role_overrides"]["features"]["shell_tool"] is False
        assert "shell_tool" not in config.feature_flags.flags
    finally:
        runtime.close(release_lease=True)


def test_agent_editor_saved_project_role_exposed_in_model_schema_and_revision(tmp_path, monkeypatch):
    from backend.services.agent_editor_service import AgentUpsertPayload, list_agents, upsert_agent

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "user-config"))
    from backend.workspace.trust import trust_created_task_directory

    trust_created_task_directory(workspace)
    saved = upsert_agent(
        AgentUpsertPayload(
            name="owned-audit-reader",
            description="Read-only project audit specialist",
            prompt="Inspect files strictly inside the delegated folder.",
            tools=["read_file"],
            source="project",
        ),
        workspace_root=workspace,
    )
    assert saved["agent"]["active"] is True
    assert any(item["name"] == "owned-audit-reader" and item["active"] for item in list_agents(workspace_root=workspace)["agents"])

    config = role_stack(tmp_path / "config", {"worker": {"description": "Overridden TOML worker", "config_file": "missing.toml"}})
    task = TaskTool(artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"), workspace_root=workspace, config_snapshot=config)
    schema = task.model_schema()
    enum = schema.parameters["properties"]["agent_type"]["enum"]
    desc = schema.parameters["properties"]["agent_type"]["description"]
    assert "owned-audit-reader" in enum
    assert "owned-audit-reader: Read-only project audit specialist" in desc
    assert "general-purpose" not in enum and "explore" not in enum and "plan" not in enum

    rev_before = task.model_schema_revision()
    upsert_agent(
        AgentUpsertPayload(
            name="owned-audit-reader",
            description="Updated audit specialist",
            prompt="Updated instructions.",
            tools=["read_file"],
            source="project",
            source_path=saved["agent"]["source_path"],
        ),
        workspace_root=workspace,
    )
    rev_after = task.model_schema_revision()
    assert rev_after != rev_before
    assert "owned-audit-reader: Updated audit specialist" in task.model_schema().parameters["properties"]["agent_type"]["description"]

    # TOML SourceAgentRole retains precedence over a markdown definition with the same name.
    toml_role = tmp_path / "config" / "custom-toml.toml"
    toml_role.write_text('developer_instructions="TOML owns custom-shared"\n', encoding="utf-8")
    upsert_agent(
        AgentUpsertPayload(
            name="custom-shared",
            description="Markdown shadowed description",
            prompt="Markdown instructions",
            source="project",
        ),
        workspace_root=workspace,
    )
    toml_config = role_stack(tmp_path / "config", {"custom-shared": {"description": "TOML source description", "config_file": "custom-toml.toml"}})
    toml_task = TaskTool(artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts2"), workspace_root=workspace, config_snapshot=toml_config)
    toml_desc = toml_task.model_schema().parameters["properties"]["agent_type"]["description"]
    assert "custom-shared: TOML source description" in toml_desc
    assert "Markdown shadowed description" not in toml_desc


class _SequencedChildReadModel(LLMAdapter):
    def __init__(self):
        self.calls = []
        self._settings = LLMSettings(api_key="test", provider="custom", model="source-model")
        self._turn = 0

    async def stream_chat(self, messages, tools=None, metadata=None):
        from backend.llm.base import ToolCallEvent

        self.calls.append((messages, tools, metadata))
        self._turn += 1
        if self._turn == 1:
            yield StreamEvent(
                type=StreamEventType.TOOL_CALL,
                tool_calls=[ToolCallEvent(id="read-first", name="read_file", arguments={"file_path": "first.txt"})],
            )
            yield StreamEvent(type=StreamEventType.DONE)
            return
        if self._turn == 2:
            tool_result = next(msg.content for msg in messages if msg.role == "tool" and getattr(msg, "tool_call_id", "") == "read-first")
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=f"FIRST={tool_result}")
            yield StreamEvent(type=StreamEventType.DONE)
            return
        if self._turn == 3:
            yield StreamEvent(
                type=StreamEventType.TOOL_CALL,
                tool_calls=[ToolCallEvent(id="read-followup", name="read_file", arguments={"file_path": "followup.txt"})],
            )
            yield StreamEvent(type=StreamEventType.DONE)
            return
        tool_result = next(msg.content for msg in messages if msg.role == "tool" and getattr(msg, "tool_call_id", "") == "read-followup")
        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=f"FOLLOWUP={tool_result}")
        yield StreamEvent(type=StreamEventType.DONE)

    async def simple_chat(self, messages):
        return "Done"

    def model_id(self):
        return "source-model"


@pytest.mark.asyncio
async def test_subagent_child_cwd_and_followup_use_child_executor_scope_while_parent_keeps_parent_cwd(tmp_path):
    import asyncio
    from backend.agent.environment_runtime import prepare_run_environments
    from backend.environments.manager import EnvironmentManager
    from backend.tools.file_tools import ReadFileTool as FileToolsReadFileTool
    from backend.tools.swarm_tools import FollowupTaskTool
    from backend.workspace.executor_local import LocalExecutionEnvironmentBackend

    workspace = tmp_path / "workspace"
    child_dir = workspace / "child"
    child_dir.mkdir(parents=True)
    (workspace / "first.txt").write_text("PARENT_FIRST_BYTES", encoding="utf-8")
    (child_dir / "first.txt").write_text("CHILD_FIRST_BYTES", encoding="utf-8")
    (workspace / "followup.txt").write_text("PARENT_FOLLOWUP_BYTES", encoding="utf-8")
    (child_dir / "followup.txt").write_text("CHILD_FOLLOWUP_BYTES", encoding="utf-8")

    config = role_stack(tmp_path / "cfg", {})
    config.agent = replace(config.agent, code_mode_only=False)
    model = _SequencedChildReadModel()
    runtime = AgentRuntime(metrics_file=tmp_path / "metrics.jsonl", swarm_store_dir=tmp_path / "swarm", enable_lease_heartbeat=False)
    runtime.start_run(run_id="parent", conversation_id="conversation")
    registry = ToolRegistry()
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    read_tool = FileToolsReadFileTool(artifacts)
    registry.register(read_tool)
    task = TaskTool(artifact_store=artifacts, workspace_root=workspace, config_snapshot=config)
    registry.register(task)
    snapshot = ModelExecutionSnapshot(config=config, llm=model, provider="custom", model="source-model")
    checker = PermissionChecker(PermissionSettings(), workspace_root=workspace)
    env_manager = EnvironmentManager(tmp_path / "env-cfg", local_backend=LocalExecutionEnvironmentBackend(), environ={})
    parent_run_context = RunContext(
        agent_runtime=runtime,
        model_execution=snapshot,
        environment_manager=env_manager,
    )
    parent_permission = checker.build_context(mode="bypass")
    try:
        parent_env = await prepare_run_environments(
            parent_run_context,
            agent_session=None,
            permission_context=parent_permission,
            config_stack=config.config_layer_stack,
            workspace_root=workspace,
            conversation_id="conversation",
        )
        parent_ready = parent_env.primary()
        assert parent_ready is not None and parent_ready.selection.cwd == workspace.as_uri()
        parent_exec_permission = replace(parent_permission, environment_scope=parent_ready.permission_scope)
        parent = ToolExecutionContext(
            permission=parent_exec_permission,
            workspace_root=workspace,
            conversation_id="conversation",
            session_id="session",
            metadata={"run_id": "parent", "turn_id": "parent-turn"},
            tool_registry=registry,
            permission_checker=checker,
            llm=model,
            model_execution=snapshot,
            run_context=parent_run_context,
            turn_environment=parent_ready,
        )

        # Parent direct read keeps parent cwd bytes.
        parent_read = await read_tool.execute({"file_path": "first.txt"}, parent)
        assert not parent_read.is_error and "PARENT_FIRST_BYTES" in parent_read.content

        result = await task.execute(
            {
                "description": "Child CWD reader",
                "prompt": "Read first.txt relative to child dir",
                "cwd": str(child_dir),
                "fork_turns": "none",
                "read_only": True,
            },
            parent,
        )
        assert not result.is_error, result.content
        assert "CHILD_FIRST_BYTES" in result.content
        assert "PARENT_FIRST_BYTES" not in result.content
        assert model.calls
        first_messages = model.calls[0][0]
        assert any(f"<cwd>{child_dir}</cwd>" in msg.content for msg in first_messages if isinstance(msg.content, str))

        subagent_id = result.runtime_metadata["subagent_id"]
        followup = await FollowupTaskTool().execute(
            {"target": subagent_id, "message": "Now read followup.txt relative to child dir"},
            parent,
        )
        assert not followup.is_error, followup.content
        async with asyncio.timeout(5):
            while len(model.calls) < 4 or runtime.has_live_subagent_task(subagent_id):
                await asyncio.sleep(0.01)
        followup_task = runtime._subagent_mailbox_turns.get(subagent_id, (None,))[0]
        if followup_task is not None:
            await asyncio.wait_for(asyncio.shield(followup_task), timeout=5)
        assert any(
            any(f"<cwd>{child_dir}</cwd>" in msg.content for msg in msgs if isinstance(msg.content, str))
            for msgs, _tools, _meta in model.calls[2:]
        )
        assert any(
            any("CHILD_FOLLOWUP_BYTES" in str(msg.content) for msg in msgs)
            for msgs, _tools, _meta in model.calls[2:]
        )
        assert not any(
            any("PARENT_FOLLOWUP_BYTES" in str(msg.content) for msg in msgs)
            for msgs, _tools, _meta in model.calls[2:]
        )
        assert runtime.get_subagent(subagent_id).status == "completed"
        # Parent executor remains anchored to the parent workspace.
        assert parent_run_context.turn_environments.primary().selection.cwd == workspace.as_uri()
        parent_read_after = await read_tool.execute({"file_path": "first.txt"}, parent)
        assert not parent_read_after.is_error and "PARENT_FIRST_BYTES" in parent_read_after.content
    finally:
        await runtime.close_subagent_session(result.runtime_metadata["subagent_id"]) if "result" in locals() and not result.is_error else None
        await parent_run_context.close_environment_snapshots()
        if parent_run_context.environment_retirement_tasks:
            await asyncio.gather(*tuple(parent_run_context.environment_retirement_tasks), return_exceptions=True)
        await env_manager.close()
        runtime.close(release_lease=True)
