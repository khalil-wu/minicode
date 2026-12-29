from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.tool_batch_execution import batch_tool_calls
from backend.agent.tool_batch_runner import ToolBatchRunner
from backend.agent.tool_execution import run_tool
from backend.agent.tool_execution_gate import ToolExecutionGate
from backend.agent.tool_schema_derivation import effective_toolset_policy
from backend.app_server.turn_bridge import _create_app_server_dynamic_tool, normalize_dynamic_tools
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, FeatureFlags, LLMSettings, PermissionSettings
from backend.llm.base import ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.terminal.manager import BackgroundCommandManager
from backend.tests.support.app_server_session import RecordingSession, make_active_turn, noop_notify
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.code_execution import ToolExecTool, ToolWaitTool
from backend.tools.command_tool import ExecCommandTool
from backend.tools.contracts import ToolSpec
from backend.tools.monitor_tool import WriteStdinTool
from backend.tools.registry import ToolRegistry
from backend.tools.tool_search import ToolSearchTool
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY


@pytest.mark.asyncio
async def test_core002_dynamic_exec_and_write_stdin_run_in_parallel_across_batch_gate_and_streaming(tmp_path):
    first_started = asyncio.Event()
    second_started = asyncio.Event()
    release_first = asyncio.Event()

    async def _client_handler(method: str, params: dict[str, Any], _req_id: str | None):
        assert method == "item/tool/call"
        if params["tool"] == "slow_first":
            first_started.set()
            # Must NOT deadlock: second dynamic call must start before first completes.
            await asyncio.wait_for(second_started.wait(), timeout=3.0)
            await release_first.wait()
            return {"success": True, "contentItems": [{"type": "inputText", "text": "first-done"}]}
        second_started.set()
        release_first.set()
        return {"success": True, "contentItems": [{"type": "inputText", "text": "second-done"}]}

    session = RecordingSession(_client_handler)
    active_turn = make_active_turn()
    dyn1 = _create_app_server_dynamic_tool(
        {
            "name": "slow_first",
            "namespace": "acme",
            "description": "Slow dynamic tool",
            "inputSchema": {"type": "object", "properties": {}},
        },
        session=session,
        thread_id="thr_1",
        turn_id="turn_1",
        active_turn=active_turn,
        safe_notify=noop_notify,
    )
    dyn2 = _create_app_server_dynamic_tool(
        {
            "name": "fast_second",
            "description": "Fast dynamic tool",
            "inputSchema": {"type": "object", "properties": {}},
        },
        session=session,
        thread_id="thr_1",
        turn_id="turn_1",
        active_turn=active_turn,
        safe_notify=noop_notify,
    )
    artifact_store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    exec_tool = ExecCommandTool(artifact_store)
    write_stdin_tool = WriteStdinTool()

    class _ExclusiveWriteTool(BaseTool):
        name = "exclusive_writer"
        description = "Mutating exclusive tool"
        permission = PermissionLevel.AUTO
        read_only = False
        supports_parallel_tool_calls = False

        def get_schema(self) -> ToolSchema:
            return ToolSchema(name=self.name, description=self.description, parameters={"type": "object", "properties": {}})

        async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
            return ToolResult("exclusive-done")

    exclusive_tool = _ExclusiveWriteTool()

    # Contract assertions on tools themselves
    assert dyn1.supports_parallel_tool_calls is True
    assert dyn1.is_concurrency_safe({}) is True
    assert dyn1.is_read_only({}) is False
    assert dyn1.is_idempotent({}) is False

    assert exec_tool.supports_parallel_tool_calls is True
    assert exec_tool.is_concurrency_safe({"cmd": "echo hi"}) is True
    assert exec_tool.is_read_only({"cmd": "echo hi"}) is False
    assert exec_tool.is_idempotent({"cmd": "echo hi"}) is False

    assert write_stdin_tool.supports_parallel_tool_calls is True
    assert write_stdin_tool.is_concurrency_safe({"session_id": 1, "chars": "hello\n"}) is True
    assert write_stdin_tool.is_read_only({"session_id": 1, "chars": "hello\n"}) is False
    assert write_stdin_tool.is_idempotent({"session_id": 1, "chars": "hello\n"}) is False

    assert exclusive_tool.is_concurrency_safe({}) is False

    registry = ToolRegistry()
    for tool in (dyn1, dyn2, exec_tool, write_stdin_tool, exclusive_tool):
        registry.register(tool)

    # Batch classification groups parallel dynamic / exec_command / write_stdin calls together
    tc_dyn1 = ToolCallEvent(id="c_d1", name=dyn1.name, arguments={})
    tc_dyn2 = ToolCallEvent(id="c_d2", name=dyn2.name, arguments={})
    tc_ex1 = ToolCallEvent(id="c_e1", name="exec_command", arguments={"cmd": "pwd"})
    tc_ex2 = ToolCallEvent(id="c_e2", name="exec_command", arguments={"cmd": "ls"})
    tc_ws1 = ToolCallEvent(id="c_w1", name="write_stdin", arguments={"session_id": 1, "chars": "a\n"})
    tc_ws2 = ToolCallEvent(id="c_w2", name="write_stdin", arguments={"session_id": 2, "chars": "b\n"})
    tc_excl = ToolCallEvent(id="c_x", name="exclusive_writer", arguments={})

    batches = batch_tool_calls([tc_dyn1, tc_dyn2, tc_ex1, tc_ex2, tc_ws1, tc_ws2, tc_excl], registry)
    assert len(batches) == 2
    assert batches[0][0] is True
    assert [tc.id for tc in batches[0][1]] == ["c_d1", "c_d2", "c_e1", "c_e2", "c_w1", "c_w2"]
    assert batches[1][0] is False
    assert [tc.id for tc in batches[1][1]] == ["c_x"]

    # End-to-end ToolBatchRunner concurrent execution with a live ToolExecutionGate
    gate = ToolExecutionGate(limit=100, initial_completed=0)
    ctx_builder = ContextBuilder(conversation_id="conv_c2", workspace_root=tmp_path)
    run_ctx = RunContext(context_builder=ctx_builder, tool_execution_gate=gate)
    tool_ctx = ToolExecutionContext(
        permission=PermissionContext(mode="bypass", workspace_root=tmp_path),
        workspace_root=tmp_path,
        tool_registry=registry,
        run_context=run_ctx,
    )
    runner = ToolBatchRunner(
        ctx=ctx_builder,
        state=AgentState(user_message="test"),
        tool_registry=registry,
        permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
        approval_handler=None,
        skill_manager=None,
        permission_context=tool_ctx.permission,
        tool_ctx=tool_ctx,
    )
    results = []
    async for ev in runner.run([tc_dyn1, tc_dyn2]):
        if ev.type == "tool_result":
            results.append(ev)
    assert first_started.is_set() and second_started.is_set()
    assert len(results) == 2
    assert {r.data["id"]: r.data["summary"] for r in results} == {
        "c_d1": "first-done",
        "c_d2": "second-done",
    }

    # Direct / Code Mode shared ToolExecutionGate concurrency + exclusive barrier
    first_started.clear()
    second_started.clear()
    release_first.clear()
    excl_entered = asyncio.Event()
    active_parallel = 0

    async def _tracked_client_handler(method: str, params: dict[str, Any], _req_id: str | None):
        nonlocal active_parallel
        active_parallel += 1
        try:
            return await _client_handler(method, params, _req_id)
        finally:
            active_parallel -= 1

    session._handler = _tracked_client_handler

    class _TrackedExclusiveTool(_ExclusiveWriteTool):
        async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
            assert active_parallel == 0, "exclusive tool entered while parallel dynamic calls were still active!"
            excl_entered.set()
            return ToolResult("exclusive-after-parallel")

    registry.register(_TrackedExclusiveTool(), replace=True)

    async def _run_code_mode_parallel():
        t1 = asyncio.create_task(run_tool(ToolCallEvent(id="cm1", name=dyn1.name, arguments={}), registry, tool_ctx))
        t2 = asyncio.create_task(run_tool(ToolCallEvent(id="cm2", name=dyn2.name, arguments={}), registry, tool_ctx))
        await asyncio.wait_for(first_started.wait(), timeout=2.0)
        t3 = asyncio.create_task(run_tool(ToolCallEvent(id="cm3", name="exclusive_writer", arguments={}), registry, tool_ctx))
        r1, r2, r3 = await asyncio.gather(t1, t2, t3)
        return r1, r2, r3

    r1, r2, r3 = await asyncio.wait_for(_run_code_mode_parallel(), timeout=5.0)
    assert r1.content == "first-done" and r2.content == "second-done" and r3.content == "exclusive-after-parallel"
    assert excl_entered.is_set()

    # StreamingToolExecution classifies dynamic / exec_command / write_stdin into concurrent _reads
    assert batch_tool_calls([tc_dyn1], registry)[0][0] is True
    assert batch_tool_calls([tc_ex1], registry)[0][0] is True
    assert batch_tool_calls([tc_ws1], registry)[0][0] is True
    assert batch_tool_calls([tc_excl], registry)[0][0] is False

    # Same-terminal BackgroundCommandManager stdin lock remains intact
    bg_mgr = BackgroundCommandManager()
    assert hasattr(bg_mgr, "_stdin_locks")


@pytest.mark.asyncio
async def test_core003_strict_code_mode_only_defers_all_dynamic_namespaces_and_routes_exec():
    session = RecordingSession()
    active_turn = make_active_turn()
    registry = ToolRegistry()
    registry.register(ToolExecTool())
    registry.register(ToolWaitTool())
    search_tool = ToolSearchTool(registry)
    registry.register(search_tool)

    dynamic_specs = normalize_dynamic_tools([
        {
            "type": "function",
            "name": "plain_dyn",
            "description": "Plain top-level dynamic tool",
            "inputSchema": {"type": "object", "properties": {"q": {"type": "string"}}},
        },
        {
            "type": "namespace",
            "name": "acme",
            "description": "Acme regular namespace",
            "tools": [
                {
                    "type": "function",
                    "name": "lookup",
                    "description": "Lookup acme record",
                    "inputSchema": {"type": "object", "properties": {}},
                }
            ],
        },
        {
            "type": "namespace",
            "name": "direct_ns",
            "description": "Configured direct-only namespace",
            "tools": [
                {
                    "type": "function",
                    "name": "fetch",
                    "description": "Fetch from direct namespace",
                    "inputSchema": {"type": "object", "properties": {}},
                }
            ],
        },
        {
            "type": "namespace",
            "name": "excluded_ns",
            "description": "Configured excluded namespace",
            "tools": [
                {
                    "type": "function",
                    "name": "ping",
                    "description": "Ping excluded namespace",
                    "inputSchema": {"type": "object", "properties": {}},
                }
            ],
        },
        {
            "type": "namespace",
            "name": "disabled_ns",
            "description": "Disabled dynamic namespace",
            "tools": [
                {
                    "type": "function",
                    "name": "secret",
                    "description": "Disabled dynamic tool",
                    "inputSchema": {"type": "object", "properties": {}},
                }
            ],
        },
    ])
    tools = {}
    for spec_dict in dynamic_specs:
        t = _create_app_server_dynamic_tool(
            spec_dict,
            session=session,
            thread_id="thr_c3",
            turn_id="turn_c3",
            active_turn=active_turn,
            safe_notify=noop_notify,
        )
        registry.register(t)
        tools[t.name] = t

    # Verify third_party and canonical namespace defaults
    assert registry.get_tool_spec("plain_dyn").third_party is True
    assert registry.get_tool_spec("plain_dyn").namespace == "functions"
    assert registry.get_tool_spec("acme__lookup").third_party is True
    assert registry.get_tool_spec("acme__lookup").namespace == "acme"
    assert registry.get_tool_spec("direct_ns__fetch").third_party is True
    assert registry.get_tool_spec("excluded_ns__ping").third_party is True

    # Hidden third-party dynamic tool control must stay hidden
    class _HiddenDynamicTool(BaseTool):
        name = "hidden_dyn"
        description = "Hidden dynamic"
        third_party = True

        def get_spec(self) -> ToolSpec:
            return ToolSpec(name=self.name, exposure="hidden", toolset="extension", third_party=True, namespace="functions")

        def get_schema(self) -> ToolSchema:
            return ToolSchema(name=self.name, description=self.description, parameters={"type": "object", "properties": {}})

        async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
            return ToolResult("hidden")

    registry.register(_HiddenDynamicTool())

    strict_config = AppConfig(
        llm=LLMSettings(api_key="test-key"),
        feature_flags=FeatureFlags(flags={"code_mode_only_strict_3p_tools": True}),
        config_layer_stack=SimpleNamespace(
            effective_config=lambda: {
                "code_mode": {
                    "direct_only_tool_namespaces": ["direct_ns"],
                    "excluded_tool_namespaces": ["excluded_ns"],
                }
            }
        ),
    )
    strict_policy = effective_toolset_policy(
        base_policy=None,
        tool_registry=registry,
        disabled_tools={"disabled_ns__secret"},
        requires_explicit_workspace=False,
        workspace_root=None,
        permission_mode="bypass",
        tool_mode="code_mode_only",
        supports_search_tool=True,
        config_snapshot=strict_config,
    )
    assert strict_policy.strict_third_party is True

    direct_schemas = registry.get_schemas(toolset_policy=strict_policy)
    direct_names = {s["function"]["name"] for s in direct_schemas}
    # All 4 active dynamic tools + disabled/hidden must NOT be directly visible
    for name in ("plain_dyn", "acme__lookup", "direct_ns__fetch", "excluded_ns__ping", "disabled_ns__secret", "hidden_dyn"):
        assert name not in direct_names

    # Eager tool_exec description must NOT pre-embed any of the 4 third-party dynamic tools
    exec_schema = next(s for s in direct_schemas if s["function"]["name"] == "tool_exec")
    exec_desc = exec_schema["function"]["description"]
    for token in ("plain_dyn", "acme.lookup", "direct_ns.fetch", "excluded_ns.ping", "disabled_ns.secret", "hidden_dyn"):
        assert token not in exec_desc

    # All 4 active dynamic tools ARE deferred AND remain callable via Code Mode exec
    for name in ("plain_dyn", "acme__lookup", "direct_ns__fetch", "excluded_ns__ping"):
        spec = registry.get_tool_spec(name)
        assert strict_policy.project_tool_spec(spec).exposure == "deferred"
        assert strict_policy.is_code_mode_available(spec) is True

    # Disabled and hidden dynamic tools MUST NOT be resurrected in strict mode
    assert strict_policy.is_available(registry.get_tool_spec("disabled_ns__secret")) is False
    assert strict_policy.is_code_mode_available(registry.get_tool_spec("disabled_ns__secret")) is False
    assert strict_policy.project_tool_spec(registry.get_tool_spec("hidden_dyn")).exposure == "hidden"
    assert strict_policy.is_code_mode_available(registry.get_tool_spec("hidden_dyn")) is False

    # Discoverable via ToolSearchTool under strict policy
    search_ctx = ToolExecutionContext(
        permission=PermissionContext(mode="bypass"),
        tool_registry=registry,
        metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: strict_policy},
    )
    found = await search_tool.execute({"query": "excluded_ns ping"}, search_ctx)
    found_names = {
        tool["name"]
        for ns in (found.tool_search_output or [])
        for tool in (ns.get("tools") or [])
    }
    assert "ping" in found_names or "excluded_ns__ping" in found_names

    # Non-strict control: third_party=True must not alter normal exposure or namespace routing
    non_strict_config = AppConfig(
        llm=LLMSettings(api_key="test-key"),
        feature_flags=FeatureFlags(flags={"code_mode_only_strict_3p_tools": False}),
        config_layer_stack=SimpleNamespace(
            effective_config=lambda: {
                "code_mode": {
                    "direct_only_tool_namespaces": ["direct_ns"],
                    "excluded_tool_namespaces": ["excluded_ns"],
                }
            }
        ),
    )
    non_strict_policy = effective_toolset_policy(
        base_policy=None,
        tool_registry=registry,
        disabled_tools={"disabled_ns__secret"},
        requires_explicit_workspace=False,
        workspace_root=None,
        permission_mode="bypass",
        tool_mode="code_mode_only",
        supports_search_tool=True,
        config_snapshot=non_strict_config,
    )
    assert non_strict_policy.strict_third_party is False
    non_strict_direct = {s["function"]["name"] for s in registry.get_schemas(toolset_policy=non_strict_policy)}
    assert "direct_ns__fetch" in non_strict_direct
    assert non_strict_policy.is_code_mode_available(registry.get_tool_spec("excluded_ns__ping")) is False
