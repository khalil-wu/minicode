"""Durable captured TurnContext ownership, independent of passive app state."""
from __future__ import annotations

from copy import deepcopy
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder, clone_context_builder
from backend.agent.environment_selection import EnvironmentConfig
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.reference_context import capture_turn_context_item, turn_sandbox_metadata
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.config import AppConfig, LLMSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.conversations.repository import ConversationRepository
from backend.llm.base import LLMMessage, ToolCallEvent
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.permissions.environment_scope import EnvironmentPermissionScope, permission_profile_from_executor_wire
from backend.sandbox.policy import (
    FileSystemAccessMode as Access, FileSystemPath, FileSystemSandboxEntry as Entry,
    FileSystemSandboxPolicy, FileSystemSpecialPath as Special, NetworkSandboxPolicy,
    PermissionProfile, SandboxPolicy,
)
from backend.tests.models.test_model_execution_ownership import execute, setup
from backend.tests.preview.test_visualization_passive_context import Replies


@pytest.fixture(autouse=True)
def isolated_runtime(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))


@pytest.mark.asyncio
async def test_receiving_provider_turn_keeps_its_captured_settings_after_a_step_model_switch(tmp_path, monkeypatch):
    fixture = None
    observed = []

    async def behavior(model, messages):
        observed.append(fixture.builder.reference_context_item())
        if model.model_id() == "model-a":
            assert fixture.runner.actions["set_thinking_level"]("high") == "high"
            assert await fixture.runner.actions["set_model"]({"provider": "custom", "id": "model-b"})
            return ToolCallEvent(id="switch-and-read", name="inspect_model", arguments={})
        return None

    fixture = setup(tmp_path, monkeypatch, behavior)
    await execute(fixture, tmp_path)
    assert len(observed) == 2 and observed[0] == observed[1]
    initial = observed[0]
    assert initial["model"] == "model-a" and initial["effort"] == "low"
    assert initial["collaboration_mode"] == {
        "mode": "default", "settings": {"model": "model-a", "reasoning_effort": "low", "developer_instructions": None}}
    assert initial["cwd"] == str(tmp_path) and initial["turn_id"]
    snapshot = fixture.builder.export_snapshot()
    assert len(snapshot["turn_context_items"]) == 1
    assert snapshot["reference_context_item"] == initial
    recovered = fixture.owner.execution_journal.reconstruct_context_snapshot()
    assert recovered["reference_context_item"] == initial
    assert recovered["turn_context_items"] == snapshot["turn_context_items"]
    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation(context_snapshot=snapshot)
    cold = ConversationRepository(tmp_path / "conversations").get_execution_context(conversation.id)
    restored = ContextBuilder()
    restored.load_snapshot(cold.context_snapshot)
    assert restored.reference_context_item() == initial
    assert restored.export_snapshot()["turn_context_items"] == snapshot["turn_context_items"]


def test_initial_executor_and_permissions_are_captured_while_realtime_is_step_owned():
    config = AppConfig(llm=LLMSettings(api_key="fixture"), config_layer_stack=ConfigLayerStack((ConfigLayer(
        ConfigLayerSource(kind="user"), {"approvals_reviewer": "auto_review"}),)))
    model = ModelExecutionSnapshot(config=config, llm=Replies(), provider="custom", model="actual-model", thinking_level="high")
    selected = SimpleNamespace(selection=SimpleNamespace(cwd="file:///C:/work/project"),
        peer_info={"platformOs": "windows"}, config=EnvironmentConfig(
            PermissionProfile.external(network=NetworkSandboxPolicy.ENABLED), (), sandbox_mode="external-sandbox"))
    live = SimpleNamespace(active=False)
    owner = RunContext(model_execution=model, initial_turn_environments=SimpleNamespace(primary=lambda: selected),
        environment_thread_runtime=SimpleNamespace(realtime_runtime=live), multi_agent_version="actual-version")
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass", approval_policy="never"),
        workspace_root=Path("/controller/path"), run_context=owner, turn_id="actual-turn")
    state = AgentState(user_message="Read actual state")
    state.prompt_context.update(collaboration_mode="plan", environment={"cwd": "wrong-rendered-world-state"})
    first = capture_turn_context_item(context, state)
    assert first["cwd"] == "C:\\work\\project"
    assert first["permission_profile"] == {"type": "external", "network": "enabled"}
    assert first["approval_policy"] == "never" and first["approvals_reviewer"] == "auto_review"
    assert first["collaboration_mode"]["mode"] == "plan" and first["multi_agent_version"] == "actual-version"
    context.model_execution = replace(model, model="later-model", thinking_level="low")
    context.permission = replace(context.permission, approval_policy="on-request")
    state.prompt_context["collaboration_mode"] = "default"
    live.active = True
    second = capture_turn_context_item(context, state)
    assert second == {**first, "realtime_active": True}
    second["collaboration_mode"]["settings"]["model"] = "external-mutation"
    assert capture_turn_context_item(context, state)["model"] == "actual-model"
    assert owner.captured_turn_context_item["collaboration_mode"]["settings"]["model"] == "actual-model"


def test_local_native_permissions_capture_preserves_write_and_deny_authority(tmp_path):
    root = tmp_path / "project %23 图"
    private = root / "private"
    profile = PermissionProfile.managed(FileSystemSandboxPolicy.restricted([
        Entry(FileSystemPath.special(Special.ROOT), Access.READ),
        Entry(FileSystemPath.path(root), Access.WRITE, "skip"),
        Entry(FileSystemPath.path(private), Access.DENY),
    ], glob_scan_max_depth=3))
    execution = ModelExecutionSnapshot(config=AppConfig(llm=LLMSettings(api_key="fixture")),
        llm=Replies(), provider="custom", model="actual-model")
    context = ToolExecutionContext(permission=PermissionContext(), workspace_root=root,
        sandbox_policy=SandboxPolicy(permission_profile=profile, workspace_root=root),
        model_execution=execution, run_context=RunContext(model_execution=execution), turn_id="local-turn")
    captured = capture_turn_context_item(context, AgentState(user_message="Read local state"))
    assert captured["cwd"] == str(root)
    wire = captured["permission_profile"]
    assert wire["file_system"]["entries"][1] == {
        "path": {"type": "path", "path": root.as_uri()}, "access": "write", "missing_path_behavior": "skip"}
    assert wire["file_system"]["glob_scan_max_depth"] == 3
    restored = EnvironmentPermissionScope("local", permission_profile_from_executor_wire(wire),
        root.as_uri(), (root.as_uri(),), None)
    assert restored.resolve_access((root / "allowed.txt").as_uri()) is Access.WRITE
    assert restored.resolve_access((private / "secret.txt").as_uri()) is Access.DENY
    assert restored.resolve_access((tmp_path / "outside.txt").as_uri()) is Access.READ


@pytest.mark.parametrize("denied,expected", [(None, "workspace-write"), ("", "read-only"), ("private", "workspace-write")])
def test_sandbox_tags_check_grants_without_probing_missing_roots(tmp_path, denied, expected):
    cwd = tmp_path / "missing"
    entries = [Entry(FileSystemPath.special(Special.PROJECT_ROOTS), Access.WRITE)]
    if denied is not None:
        entries.append(Entry(FileSystemPath("path", (cwd / denied).as_uri()), Access.DENY))
    profile = PermissionProfile.managed(FileSystemSandboxPolicy.restricted(entries))
    scope = EnvironmentPermissionScope("local", profile, cwd.as_uri(), (cwd.as_uri(),), None)
    primary = SimpleNamespace(permission_scope=scope, is_remote=False,
        config=EnvironmentConfig(profile, (cwd.as_uri(),), sandbox_mode="workspace-write"))
    owner = RunContext(initial_turn_environments=SimpleNamespace(primary=lambda: primary))
    assert turn_sandbox_metadata(owner, PermissionContext(), None, tmp_path)["sandbox_mode"] == expected
    assert not cwd.exists()


@pytest.mark.parametrize("selection,managed,expected", [
    ("restricted-token", False, "none"), ("restricted-token", True, "windows_sandbox"),
    ("elevated", True, "windows_elevated"), ("mxc", True, "windows_mxc"),
])
def test_sandbox_tags_distinguish_managed_network_on_remote_full_write(tmp_path, selection, managed, expected):
    profile = PermissionProfile.managed(FileSystemSandboxPolicy.restricted([
        Entry(FileSystemPath.special(Special.ROOT), Access.WRITE)]), network=NetworkSandboxPolicy.ENABLED)
    scope = EnvironmentPermissionScope("remote", profile, "file:///C:/work", (), "windows",
                                       windows_sandbox_level=selection)
    primary = SimpleNamespace(permission_scope=scope, is_remote=True)
    owner = RunContext(initial_turn_environments=SimpleNamespace(primary=lambda: primary),
        network_step=SimpleNamespace(policy_for=lambda selected: object() if managed and selected is primary else None))
    assert turn_sandbox_metadata(owner, PermissionContext(), None, tmp_path) == {
        "sandbox": expected, "sandbox_mode": "danger-full-access"}


def test_bounded_snapshot_and_fork_keep_the_newest_surviving_context_only_baseline():
    builder = ContextBuilder()
    for role, text in [("developer", "Context-only prefix"), ("user", "First request"),
            ("assistant", "First answer"), ("user", "Second request"), ("assistant", "Second answer")]:
        builder._history_store.append(LLMMessage(role, text, content_kind="context.baseline" if role == "developer" else ""))
    contexts = [{"turn_id": name, "model": name} for name in ("inherited", "first", "second")]
    builder._turn_context_items = [{"history_end": end, "context": context}
        for end, context in zip((0, 2, 4), contexts)]
    builder._reference_context_item = deepcopy(contexts[-1])
    tail = builder.export_snapshot(max_messages=2)
    assert tail["turn_context_items"] == [
        {"history_end": 0, "context": contexts[1]}, {"history_end": 1, "context": contexts[2]}]
    restored = ContextBuilder()
    pending = restored.load_snapshot_partial(builder.export_snapshot(), recent_history_count=2)
    restored.prepend_history_messages(ContextBuilder._deserialize_normalized_history(pending))
    assert restored.export_snapshot()["turn_context_items"] == builder.export_snapshot()["turn_context_items"]
    fork = restored.fork_from(2)
    assert fork.reference_context_item() == contexts[1]
    assert fork.export_snapshot()["turn_context_items"] == builder._turn_context_items[:2]
    clone = clone_context_builder(builder)
    clone._reference_context_item["model"] = "clone-only"
    assert builder.reference_context_item() == contexts[2]


def test_preview_without_a_receiving_model_does_not_set_a_reference_context():
    assert capture_turn_context_item(None, AgentState(user_message="Preview")) is None
    context = ToolExecutionContext(permission=PermissionContext())
    assert capture_turn_context_item(context, AgentState(user_message="Preview")) is None


def test_empty_environments_without_sandbox_policy_captures_valid_turn_context(tmp_path):
    """H-APPSERVER-EMPTY-ENV-TURN-CONTEXT: primary=None and sandbox_policy=None must not crash."""
    config = AppConfig(llm=LLMSettings(api_key="fixture"))
    model = ModelExecutionSnapshot(config=config, llm=Replies(), provider="custom", model="cloud-model", thinking_level="low")
    owner = RunContext(model_execution=model, initial_turn_environments=SimpleNamespace(primary=lambda: None))
    context = ToolExecutionContext(
        permission=PermissionContext(mode="confirm", sandbox_mode="workspace-write", approval_policy="on-request"),
        workspace_root=tmp_path,
        sandbox_policy=None,
        run_context=owner,
        turn_id="empty-env-turn",
    )
    captured = capture_turn_context_item(context, AgentState(user_message="Cloud-only turn"))
    assert captured is not None
    assert captured["turn_id"] == "empty-env-turn"
    assert captured["cwd"] == str(tmp_path)
    assert captured["permission_profile"]["type"] == "managed"
    assert captured["model"] == "cloud-model"
