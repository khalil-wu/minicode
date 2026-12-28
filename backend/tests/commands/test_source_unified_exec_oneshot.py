"""Managed UnifiedExec-off: schema, admission and real process lifetime."""
from __future__ import annotations

import asyncio
from dataclasses import replace
import json

import psutil
import pytest

from backend.agent.guardian.runtime import GuardianCommandTool
from backend.agent.tool_execution import run_tool, toolset_policy_guard_reason
from backend.agent.tool_schema_derivation import effective_toolset_policy
from backend.artifact.store import ArtifactStore
from backend.feature_flags import load_feature_flags
from backend.llm.base import ToolCallEvent
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.sandbox import SandboxPolicy
from backend.terminal.manager import BackgroundCommandManager
from backend.tests.support.native_command_harness import configure_command_context, execute_command, authorize_command_call
from backend.tests.commands.test_yielding_commands import python_command
from backend.tests.executor.test_executor_tool_admission import executor_host, batch, print_command
from backend.tools.command_tool import RunCommandTool
from backend.tools.code_execution import ToolExecTool
from backend.tools.monitor_tool import MonitorTool
from backend.tools.tool_search import DeferredToolCatalog
from backend.tools.subagent_context import build_agent_execution_profile, subagent_toolset_policy
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY


def install_policy(context, *, enabled, child=False, nested=False):
    snapshot = context.model_execution
    config = replace(snapshot.config, feature_flags=load_feature_flags({}, managed_requirements={"unified_exec": enabled}))
    context.model_execution = replace(snapshot, config=config)
    context.run_context.model_execution = context.model_execution
    base = (subagent_toolset_policy(execution_profile=build_agent_execution_profile(background=False), permission_mode="bypass")
        if child else None)
    policy = effective_toolset_policy(base_policy=base, tool_registry=context.tool_registry, disabled_tools=set(),
        requires_explicit_workspace=False, workspace_root=context.workspace_root, permission_mode="bypass",
        model_execution=context.model_execution, is_subagent=child)
    policy = replace(policy.with_active_tool_selection(("run_command", "monitor")), nested_surface=nested, code_mode_only=False)
    context.metadata[ACTIVE_TOOLSET_POLICY_METADATA_KEY] = policy
    return policy


def setup(tmp_path, *, manager=None, child=False, nested=False, guardian=False, enabled=False, cancel_event=None, stream_callback=None):
    policy = SandboxPolicy.bypass()
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    tool = GuardianCommandTool(store, policy) if guardian else RunCommandTool(store, manager)
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=tmp_path,
        conversation_id="oneshot", session_id="oneshot-session", background_manager=manager,
        cancel_event=cancel_event, stream_callback=stream_callback)
    configure_command_context(tool, context, sandbox_policy=policy)
    context.tool_registry.register(MonitorTool())
    context.tool_registry.register(ToolExecTool())
    install_policy(context, enabled=enabled, child=child, nested=nested)
    return tool, context


@pytest.mark.parametrize("config,managed,expected", [
    ({}, {}, True),
    ({"features": {"unified_exec": False}}, {}, True),
    ({"experimental_use_unified_exec_tool": False}, {}, True),
    ({"features": {"unified_exec": True}}, {"unified_exec": False}, False),
    ({"features": {"unified_exec": False}}, {"unified_exec": True}, True),
])
def test_only_managed_requirements_disable_unified_exec(monkeypatch, config, managed, expected):
    monkeypatch.setenv("MINICODE_FEATURE_UNIFIED_EXEC", "false")
    assert load_feature_flags(config, managed_requirements=managed).enabled("unified_exec") is expected


@pytest.mark.parametrize("child", [False, True])
@pytest.mark.parametrize("nested", [False, True])
def test_oneshot_policy_owns_schema_search_and_execution_for_each_receiver(tmp_path, child, nested):
    tool, context = setup(tmp_path, child=child, nested=nested)
    registry = context.tool_registry
    admitted = context.metadata[ACTIVE_TOOLSET_POLICY_METADATA_KEY]
    schemas = {schema["function"]["name"]: schema["function"] for schema in registry.get_schemas(toolset_policy=admitted)}
    assert "monitor" not in schemas
    command = schemas["run_command"]
    assert command["parameters"]["properties"]["timeout_ms"] == {
        "type": "number", "description": "Maximum command runtime. Defaults to 10000 ms."}
    assert not {"tty", "yield_time_ms", "run_in_background", "timeout"} & command["parameters"]["properties"].keys()
    assert "cannot be resumed" in command["description"]
    assert "monitor" not in json.dumps(command)
    hidden = registry.get_schema_view("monitor", toolset_policy=admitted)
    assert not hidden.schema_available and not hidden.code_mode_available and not hidden.direct
    assert not DeferredToolCatalog(registry, toolset_policy=admitted).search("monitor command stdin", 10, nested=nested)
    assert toolset_policy_guard_reason(ToolCallEvent("denied", "monitor", {"command_id": "existing"}), registry, context)
    assert not toolset_policy_guard_reason(ToolCallEvent("allowed", "run_command", {"command": "pwd"}), registry, context)
    enabled = install_policy(context, enabled=True, child=child, nested=nested)
    enabled_schema = registry.get_schema_view("run_command", toolset_policy=enabled).schema
    assert "yield_time_ms" in enabled_schema["function"]["parameters"]["properties"]
    # Building a later policy must not mutate the admitted policy or its cache.
    old = {schema["function"]["name"]: schema["function"] for schema in registry.get_schemas(toolset_policy=admitted)}
    assert old == schemas


@pytest.mark.asyncio
async def test_default_completion_deadline_and_captured_policy_survive_later_selection(tmp_path):
    tool, context = setup(tmp_path)
    policy = context.metadata[ACTIVE_TOOLSET_POLICY_METADATA_KEY]
    call = ToolCallEvent("default-deadline", "run_command", {"command": python_command("print('captured')")})
    authorized = await authorize_command_call(call, context)
    assert not authorized.error
    assert authorized.request.exec_policy.command.policy.timeout == 10
    # Replacing the selected model/config cannot grant interactive authority
    # to a call that already captured the completion-only surface.
    install_policy(context, enabled=True)
    context.metadata[ACTIVE_TOOLSET_POLICY_METADATA_KEY] = policy
    result = await execute_command(tool, {"command": python_command("print('captured')"), "yield_time_ms": 0,
        "run_in_background": True}, context)
    assert not result.is_error, result.content
    assert "captured" in result.content
    assert "command_id" not in result.runtime_metadata


@pytest.mark.parametrize("nested", [False, True])
def test_guardian_requires_resumable_exec_and_has_no_oneshot_fallback(tmp_path, nested):
    _, context = setup(tmp_path, guardian=True, nested=nested)
    policy = context.metadata[ACTIVE_TOOLSET_POLICY_METADATA_KEY]
    assert not {"run_command", "monitor"} & {schema["function"]["name"] for schema in context.tool_registry.get_schemas(toolset_policy=policy)}
    assert toolset_policy_guard_reason(ToolCallEvent("review", "run_command", {"command": "pwd"}), context.tool_registry, context)


@pytest.mark.asyncio
@pytest.mark.parametrize("nested", [False, True])
async def test_managed_command_completes_without_a_process_handle_even_with_legacy_yield_args(tmp_path, nested):
    manager = BackgroundCommandManager(session_id="oneshot-session")
    tool, context = setup(tmp_path, manager=manager, nested=nested)
    try:
        result = await execute_command(tool, {"command": python_command("import os; print('TTY=' + str(os.isatty(0))); print('ONESHOT')"),
            "run_in_background": True, "yield_time_ms": 0, "tty": True, "timeout_ms": 3000}, context)
        assert not result.is_error, result.content
        assert result.runtime_metadata["exit_code"] == 0
        assert "ONESHOT" in result.content and "TTY=False" in result.content
        assert "command_id" not in result.runtime_metadata
        assert not manager.list_commands(include_completed=True, conversation_id=context.command_scope_id)
    finally:
        await manager.shutdown()


def process_alive(pid):
    try:
        return psutil.Process(pid).status() not in {psutil.STATUS_ZOMBIE, psutil.STATUS_DEAD}
    except psutil.NoSuchProcess:
        return False


def tree_command(path):
    return python_command("import os, sys, subprocess, pathlib, json, time; "
        "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)']); "
        f"pathlib.Path({str(path)!r}).write_text(json.dumps([os.getpid(), child.pid])); "
        "print('READY', flush=True); time.sleep(30)")


@pytest.mark.asyncio
async def test_oneshot_timeout_terminates_the_real_process_tree_without_leaking_a_handle(tmp_path):
    manager = BackgroundCommandManager(session_id="oneshot-session")
    tool, context = setup(tmp_path, manager=manager)
    pids = tmp_path / "pids.json"
    try:
        result = await execute_command(tool, {"command": tree_command(pids), "timeout_ms": 500,
            "run_in_background": True, "yield_time_ms": 0}, context)
        assert result.status == "timeout", result.content
        assert "command_id" not in result.runtime_metadata
        assert pids.is_file()
        assert all(not process_alive(pid) for pid in json.loads(pids.read_text()))
        assert not result.cleanup_receipt
        assert not manager.list_commands(include_completed=True, conversation_id=context.command_scope_id)
    finally:
        await manager.shutdown()


@pytest.mark.asyncio
async def test_oneshot_cancel_waits_for_exact_process_tree_cleanup(tmp_path):
    manager = BackgroundCommandManager(session_id="oneshot-session")
    ready, cancel = asyncio.Event(), asyncio.Event()
    def stream(text, *_):
        if "READY" in text:
            ready.set()
    tool, context = setup(tmp_path, manager=manager, cancel_event=cancel, stream_callback=stream)
    pids = tmp_path / "cancelled-pids.json"
    task = asyncio.create_task(execute_command(tool, {"command": tree_command(pids), "timeout_ms": 10000}, context))
    try:
        await asyncio.wait_for(ready.wait(), 5)
        cancel.set()
        try:
            result = await asyncio.wait_for(task, 5)
            assert result.status == "cancelled"
            assert "command_id" not in result.runtime_metadata
        except asyncio.CancelledError:
            pass
        assert all(not process_alive(pid) for pid in json.loads(pids.read_text()))
        assert not manager.list_commands(include_completed=True, conversation_id=context.command_scope_id)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await manager.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["status", "write_stdin", "cancel"])
async def test_managed_off_step_cannot_use_an_existing_interactive_handle(tmp_path, action):
    manager = BackgroundCommandManager(session_id="oneshot-session")
    tool, context = setup(tmp_path, manager=manager, enabled=True)
    try:
        launched = await execute_command(tool, {"command": python_command("import time; time.sleep(30)"), "yield_time_ms": 0}, context)
        command_id = launched.runtime_metadata["command_id"]
        install_policy(context, enabled=False)
        args = {"action": action, "command_id": command_id, "chars": ""}
        result = await run_tool(ToolCallEvent("old-handle", "monitor", args), context.tool_registry, context)
        assert result.is_error
        assert result.error_kind == "tool_unavailable"
        direct = await MonitorTool().execute(args, context)
        assert direct.is_error
        assert manager.get_status(command_id, conversation_id=context.command_scope_id).status == "running"
    finally:
        await manager.shutdown()


@pytest.mark.asyncio
async def test_nested_code_runtime_executes_oneshot_and_cannot_discover_monitor(tmp_path, monkeypatch):
    from backend.config import AppConfig, AgentSettings, LLMSettings
    from backend.tests.code_execution.test_code_execution import ScriptModel, run_model

    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    config = AppConfig(llm=LLMSettings(provider="custom", model="nested-oneshot", api_key="offline"),
        agent=AgentSettings(code_mode_only=False), feature_flags=load_feature_flags({}, managed_requirements={"unified_exec": False}))
    monkeypatch.setattr("backend.config.load_config", lambda **_: config)
    command = python_command("print('NESTED_ONESHOT')")
    model = ScriptModel("text(ALL_TOOLS.some(t => t.name === 'monitor')); "
        "text(await tools.run_command(" + json.dumps({"command": command, "timeout_ms": 3000}) + ")); ")
    manager = BackgroundCommandManager(session_id="nested-oneshot")
    tool = RunCommandTool(ArtifactStore(storage_dir=tmp_path / "artifacts"), manager)
    try:
        state, _, _, _, owner = await run_model(tmp_path, model, [tool, MonitorTool()])
        await owner.agent_runtime.aclose(release_lease=True)
        assert state.terminal_status == "completed", model.reports
        assert model.reports[-1]["status"] == "completed", model.reports
        output = model.reports[-1]["output"]
        assert output[0] == "false"
        assert "NESTED_ONESHOT" in output[1]
        assert "command_id" not in output[1]
        assert not manager.list_commands(include_completed=True, conversation_id="code-conv")
    finally:
        await manager.shutdown()


@pytest.mark.asyncio
async def test_oneshot_uses_selected_executor_through_actual_batch_admission(executor_host):
    host = executor_host
    install_policy(host.context, enabled=False)
    call, result, _ = await batch(host, "run_command", {"command": print_command(host, "EXECUTOR_ONESHOT"),
        "login": False, "timeout_ms": 3000, "yield_time_ms": 0, "run_in_background": True, "tty": True})
    assert not result["is_error"], result
    assert "EXECUTOR_ONESHOT" in result["summary"]
    assert not host.background.list_commands(conversation_id="source-owner", include_completed=True)
    assert host.state.tool_calls[-1].request_digest == result["request_digest"]
