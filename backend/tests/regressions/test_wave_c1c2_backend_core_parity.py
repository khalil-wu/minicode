"""Wave C1C2 backend core parity regression suite (11 items)."""
from __future__ import annotations

import asyncio
import base64
from dataclasses import replace
from http import HTTPStatus
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace
from typing import Any
from urllib.parse import urlsplit

import pytest
from websockets.asyncio.server import serve
from websockets.datastructures import Headers
from websockets.http11 import Response as WsResponse

from backend.agent.context import ContextBuilder, LLMMessage
from backend.agent.environment_selection import (
    EnvironmentConfig,
    EnvironmentConfigState,
    ThreadEnvironmentDefaults,
    ThreadEnvironments,
    TurnEnvironmentRequest,
    TurnEnvironmentSelection,
)
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.streaming_tool_execution import StreamingToolExecution
from backend.agent.tool_batch_execution import batch_tool_calls
from backend.agent.tool_batch_runner import ToolBatchRunner
from backend.agent.tool_execution import (
    _tool_hook_cwd,
    run_tool,
)
from backend.agent.tool_execution_gate import ToolExecutionGate
from backend.agent.tool_schema_derivation import effective_toolset_policy
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import (
    _approval_decision_to_minicode,
    _create_app_server_dynamic_tool,
    _minicode_approval_to_codex_request,
    build_restored_context_builder,
    build_v2_tool_item,
    normalize_dynamic_tools,
    response_item_to_llm_message_and_v2,
)
from backend.application_network import ApplicationNetworkDenied
from backend.config import AppConfig, FeatureFlags, LLMSettings, PermissionSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.environments import EnvironmentManager
from backend.hooks.manager import HookManager
from backend.llm.base import ToolCallEvent
from backend.llm.compaction_v2 import retained_input
from backend.llm.openai_adapter import OpenAIAdapter
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.permissions.exec_policy import ExecPolicyOwner
from backend.permissions.grants import PermissionGrantStore
from backend.realtime.protocol import Start
from backend.realtime.runtime import (
    SIDEBAND_RECONNECT_MAX_DELAY_SECONDS,
    RealtimeRuntime,
    _sideband_reconnect_delay,
)
from backend.realtime.transport import RealtimeConfig
from backend.conversations.repository import ConversationRepository
from backend.terminal.manager import BackgroundCommand, BackgroundCommandManager
from backend.artifact.store import ArtifactStore
from backend.sandbox.policy import PermissionProfile
from backend.tests.environments.test_environments import configure as configure_environments
from backend.tools.agent_tools import _select_inherited_subagent_environments
from backend.tools.base import (
    BaseTool,
    PermissionLevel,
    ToolResult,
    ToolSchema,
    default_namespace_description,
)
from backend.tools.code_execution import ToolExecTool, ToolWaitTool
from backend.tools.command_tool import ExecCommandTool, RunCommandTool
from backend.tools.contracts import ToolSpec
from backend.tools.monitor_tool import WriteStdinTool
from backend.tools.registry import ToolRegistry
from backend.tools.schema import code_mode_tool_description
from backend.tools.tool_search import ToolSearchTool
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy


PEER = Path(__file__).resolve().parents[1] / "fixtures" / "_environments_stdio_peer.py"


async def _until(predicate, *, timeout: float = 10.0) -> None:
    async with asyncio.timeout(timeout):
        while not predicate():
            await asyncio.sleep(0.01)


class _DummySession:
    def __init__(self, handler=None) -> None:
        self.sent_requests: list[tuple[str, dict[str, Any]]] = []
        self.notifications: list[tuple[str, dict[str, Any]]] = []
        self._handler = handler
        self._seq = 0
        self.closed = False

    def next_request_id(self) -> str:
        self._seq += 1
        return f"req_{self._seq}"

    async def send_request(self, method: str, params: dict[str, Any], request_id: str | None = None):
        self.sent_requests.append((method, dict(params)))
        if self._handler is not None:
            return await self._handler(method, params, request_id)
        return {"success": True, "contentItems": [{"type": "inputText", "text": "ok"}]}

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, dict(params)))

    async def send_notification(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, dict(params)))


def _make_active_turn() -> Any:
    return SimpleNamespace(cancel_event=asyncio.Event())


async def _noop_notify(_method: str, _params: dict[str, Any]) -> None:
    return None


# =============================================================================
# 1. AUDIT261205-CORE-002: Parallel execution contract for dynamic tools,
#    canonical exec_command, writing write_stdin, and Code Mode parallel calls
# =============================================================================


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

    session = _DummySession(_client_handler)
    active_turn = _make_active_turn()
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
        safe_notify=_noop_notify,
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
        safe_notify=_noop_notify,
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


# =============================================================================
# 2. AUDIT261205-CORE-003: Dynamic tool third_party=True & strict Code Mode Only
# =============================================================================


@pytest.mark.asyncio
async def test_core003_strict_code_mode_only_defers_all_dynamic_namespaces_and_routes_exec():
    session = _DummySession()
    active_turn = _make_active_turn()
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
            safe_notify=_noop_notify,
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


# =============================================================================
# 3. AUDIT261205-CORE-004: Canonical dynamic namespace description preservation
# =============================================================================


@pytest.mark.asyncio
async def test_core004_canonical_namespace_description_preserved_in_responses_search_and_codemode():
    raw_entries = [
        {
            "type": "namespace",
            "name": "calendar",
            "description": "Read events from the user's work calendar",
            "tools": [
                {
                    "type": "function",
                    "name": "list_events",
                    "description": "List upcoming events",
                    "inputSchema": {"type": "object", "properties": {}},
                }
            ],
        },
        {
            "type": "namespace",
            "name": "blank_ns",
            "description": "   ",
            "tools": [
                {
                    "type": "function",
                    "name": "check",
                    "description": "Check blank namespace item",
                    "inputSchema": {"type": "object", "properties": {}},
                }
            ],
        },
    ]
    normalized = normalize_dynamic_tools(raw_entries)
    assert normalized[0]["namespaceDescription"] == "Read events from the user's work calendar"
    assert normalized[1]["namespaceDescription"] == "   "
    # Round-trip normalization (resume/fork/replace persistence)
    round_tripped = normalize_dynamic_tools(normalized)
    assert round_tripped[0]["namespaceDescription"] == "Read events from the user's work calendar"

    session = _DummySession()
    active_turn = _make_active_turn()
    cal_tool = _create_app_server_dynamic_tool(
        round_tripped[0],
        session=session,
        thread_id="thr_c4",
        turn_id="turn_c4",
        active_turn=active_turn,
        safe_notify=_noop_notify,
    )
    blank_tool = _create_app_server_dynamic_tool(
        round_tripped[1],
        session=session,
        thread_id="thr_c4",
        turn_id="turn_c4",
        active_turn=active_turn,
        safe_notify=_noop_notify,
    )
    assert cal_tool.model_namespace_description == "Read events from the user's work calendar"
    assert blank_tool.model_namespace_description == default_namespace_description("blank_ns")
    assert default_namespace_description("blank_ns") == "Tools in the blank_ns namespace."
    assert default_namespace_description("functions") == ""

    registry = ToolRegistry()
    registry.register(ToolExecTool())
    registry.register(ToolWaitTool())
    search_tool = ToolSearchTool(registry)
    registry.register(search_tool)
    registry.register(cal_tool)
    registry.register(blank_tool)

    # Direct Responses wire schema preserves explicit description and fills blank default
    direct_schemas = registry.get_schemas(toolset_policy=ToolsetPolicy.default())
    adapter = OpenAIAdapter(LLMSettings(api_key="test-key", base_url="http://127.0.0.1:9/v1", model="gpt-5"))
    responses_tools = adapter._convert_tools_to_responses_format(
        [s for s in direct_schemas if s["function"]["name"] in {cal_tool.name, blank_tool.name}]
    )
    by_ns = {entry["name"]: entry for entry in responses_tools if entry.get("type") == "namespace"}
    assert by_ns["calendar"]["description"] == "Read events from the user's work calendar"
    assert by_ns["blank_ns"]["description"] == "Tools in the blank_ns namespace."

    # Code Mode catalog (ALL_TOOLS / nested search) embeds the exact same namespace description
    cal_openai = cal_tool.get_schema().to_openai_tool()
    blank_openai = blank_tool.get_schema().to_openai_tool()
    assert code_mode_tool_description(cal_openai, tool_description_first=False) == (
        "Read events from the user's work calendar\n\nList upcoming events"
    )
    assert code_mode_tool_description(blank_openai, tool_description_first=False) == (
        "Tools in the blank_ns namespace.\n\nCheck blank namespace item"
    )

    # ToolSearchTool surfaces the same namespace description for deferred dynamic tools
    deferred_cal = _create_app_server_dynamic_tool(
        {**round_tripped[0], "deferLoading": True},
        session=session,
        thread_id="thr_c4",
        turn_id="turn_c4",
        active_turn=active_turn,
        safe_notify=_noop_notify,
    )
    registry.register(deferred_cal, replace=True)
    search_policy = replace(ToolsetPolicy.default(), supports_search_tool=True)
    search_ctx = ToolExecutionContext(
        permission=PermissionContext(mode="bypass"),
        tool_registry=registry,
        metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: search_policy},
    )
    res = await search_tool.execute({"query": "calendar events"}, search_ctx)
    assert res.tool_search_output
    cal_ns_out = next(ns for ns in res.tool_search_output if ns.get("name") == "calendar")
    assert cal_ns_out["description"] == "Read events from the user's work calendar"


# =============================================================================
# 4. AUDIT261205-CORE-005: Canonical (namespace, tool) identity across
#    started/completed/cancelled/failed items and thread/read history
# =============================================================================


@pytest.mark.asyncio
async def test_core005_dynamic_tool_canonical_identity_preserved_in_live_and_history_items(tmp_path):
    # Business argument literally named "namespace" must NEVER overwrite tool identity
    biz_args = {"namespace": "user-business-ns", "title": "New chat"}
    started_item = build_v2_tool_item(
        "call_c5_1",
        "codex_app__create_thread",
        biz_args,
        status="inProgress",
        dynamic_namespace="codex_app",
        dynamic_tool_name="create_thread",
    )
    assert started_item["type"] == "dynamicToolCall"
    assert started_item["namespace"] == "codex_app"
    assert started_item["tool"] == "create_thread"
    assert started_item["arguments"] == biz_args

    completed_item = build_v2_tool_item(
        "call_c5_1",
        "codex_app__create_thread",
        biz_args,
        status="completed",
        output="created",
        is_error=False,
        dynamic_namespace="codex_app",
        dynamic_tool_name="create_thread",
        dynamic_content_items=[{"type": "inputText", "text": "created"}],
    )
    assert completed_item["namespace"] == "codex_app"
    assert completed_item["tool"] == "create_thread"
    assert completed_item["success"] is True

    # Failed & cancelled/interrupted items preserve canonical identity
    failed_item = build_v2_tool_item(
        "call_c5_2",
        "ns_a__ping",
        {"namespace": "wrong"},
        status="failed",
        output="boom",
        is_error=True,
        dynamic_namespace="ns_a",
        dynamic_tool_name="ping",
    )
    assert failed_item["namespace"] == "ns_a"
    assert failed_item["tool"] == "ping"
    assert failed_item["success"] is False

    # Same-named tool in another namespace & plain dynamic tool (namespace=None)
    other_ns_item = build_v2_tool_item(
        "call_c5_3",
        "ns_b__ping",
        {},
        status="completed",
        output="pong",
        is_error=False,
        dynamic_namespace="ns_b",
        dynamic_tool_name="ping",
    )
    assert other_ns_item["namespace"] == "ns_b"
    assert other_ns_item["tool"] == "ping"

    plain_item = build_v2_tool_item(
        "call_c5_4",
        "plain_ping",
        {"namespace": "business-arg-only"},
        status="completed",
        output="ok",
        is_error=False,
        dynamic_namespace=None,
        dynamic_tool_name="plain_ping",
    )
    assert plain_item["namespace"] is None
    assert plain_item["tool"] == "plain_ping"

    # End-to-end thread/read history restoration via AppServerService + ConversationRepository
    repo = ConversationRepository(str(tmp_path / "app.db"))
    service = AppServerService(repository=repo, default_workspace=tmp_path)
    sess = _DummySession()
    conv = repo.create_conversation(
        title="c5",
        workspace_root=str(tmp_path),
        execution_cwd=str(tmp_path),
    )
    repo.save_context_snapshot(
        conv.id,
        {
            "app_server_dynamic_tools": normalize_dynamic_tools([
                {
                    "type": "namespace",
                    "name": "codex_app",
                    "description": "App tools",
                    "tools": [
                        {
                            "type": "function",
                            "name": "create_thread",
                            "description": "Create thread",
                            "inputSchema": {"type": "object", "properties": {}},
                        }
                    ],
                }
            ]),
            "app_server_dynamic_tool_calls": {
                "call_hist_removed": {"namespace": "removed_ns", "tool": "legacy_fn"},
            },
        },
    )
    repo.replace_transcript(
        conv.id,
        [
            {"id": "u1", "role": "user", "content": "create a thread"},
            {
                "id": "a1",
                "role": "assistant",
                "content": "done",
                "blocks": [
                    {
                        "type": "tool_call",
                        "record": {
                            "id": "call_hist_1",
                            "name": "codex_app__create_thread",
                            "args": biz_args,
                            "status": "done",
                            "output": "created",
                            "is_error": False,
                            "dynamicTool": "create_thread",
                            "dynamicNamespace": "codex_app",
                            "dynamicContentItems": [{"type": "inputText", "text": "created"}],
                        },
                    }
                ],
            },
        ],
    )
    read_res = await service.handle_thread_read({"threadId": conv.id, "includeTurns": True}, sess)
    turns = read_res["thread"]["turns"]
    dyn_items = [
        item
        for turn in turns
        for item in turn["items"]
        if item.get("type") == "dynamicToolCall"
    ]
    assert len(dyn_items) == 1
    assert dyn_items[0]["namespace"] == "codex_app"
    assert dyn_items[0]["tool"] == "create_thread"
    assert dyn_items[0]["arguments"] == biz_args


# =============================================================================
# 5. AUDIT261204-HOOKS-01 (tool_cwd sub-item): Real local shell cwd flows to
#    PreToolUse / PermissionRequest / PostToolUse & background completion,
#    while remote environments keep host cwd
# =============================================================================


@pytest.mark.asyncio
async def test_hooks01_real_local_shell_cwd_reaches_pre_permission_post_and_bg_hooks_not_remote(tmp_path):
    workspace = tmp_path / "ws"
    subdir = workspace / "nested_sub"
    subdir.mkdir(parents=True)
    log_path = tmp_path / "hook_events.jsonl"
    hook_script = tmp_path / "capture_hook.py"
    hook_script.write_text(
        "import json, os, sys\n"
        "payload = json.loads(sys.stdin.read() or '{}')\n"
        "record = {\n"
        "  'event': payload.get('hook_event_name'),\n"
        "  'cwd': payload.get('cwd'),\n"
        "  'proc_cwd': os.getcwd(),\n"
        "  'tool_name': payload.get('tool_name'),\n"
        "  'tool_input': payload.get('tool_input'),\n"
        "}\n"
        f"with open({str(log_path)!r}, 'a', encoding='utf-8') as f:\n"
        "  f.write(json.dumps(record) + '\\n')\n"
        "print('{}')\n",
        encoding="utf-8",
    )
    cmd = f"{sys.executable} {hook_script}"
    hook_mgr = HookManager.from_settings(
        {
            "hooks": {
                "PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": cmd}]}],
                "PermissionRequest": [{"matcher": "Bash", "hooks": [{"type": "command", "command": cmd}]}],
                "PostToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": cmd}]}],
            }
        },
        workspace_root=workspace,
    )

    artifact_store = ArtifactStore(storage_dir=tmp_path / "artifacts")

    class _StubExecCommand(ExecCommandTool):
        permission = PermissionLevel.CONFIRM

        async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
            return ToolResult(
                "ok\n",
                runtime_metadata={"command_completed": True, "command_exit_code": 0, "hook_output": "ok\n"},
            )

    class _StubRunCommand(RunCommandTool):
        permission = PermissionLevel.CONFIRM

        async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
            return ToolResult(
                "ok\n",
                runtime_metadata={"command_completed": True, "command_exit_code": 0, "hook_output": "ok\n"},
            )

    registry = ToolRegistry()
    registry.register(_StubExecCommand(artifact_store))
    registry.register(_StubRunCommand(artifact_store))
    ep_home = tmp_path / "ep_hooks"
    ep_rules = ep_home / "rules"
    ep_rules.mkdir(parents=True)
    (ep_rules / "default.rules").write_text('prefix_rule(pattern=["pwd"], decision="prompt")\n', encoding="utf-8")
    ep_stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(ep_home / "settings.json")), {}),))
    ep_owner = ExecPolicyOwner(home=ep_home, stack=ep_stack)
    default_me = SimpleNamespace(
        config=AppConfig(llm=LLMSettings(api_key="test-key"), config_layer_stack=ep_stack),
        model="gpt-5",
        model_info=None,
    )
    ctx_builder = ContextBuilder(conversation_id="conv_hooks", workspace_root=workspace)
    run_ctx = RunContext(
        context_builder=ctx_builder,
        hook_manager=hook_mgr,
        model_execution=default_me,
        exec_policy_owner=ep_owner,
    )
    perm_ctx = PermissionContext(mode="default", approval_policy="untrusted", workspace_root=workspace)
    tool_ctx = ToolExecutionContext(
        permission=perm_ctx,
        workspace_root=workspace,
        tool_registry=registry,
        run_context=run_ctx,
        model_execution=default_me,
    )

    async def _approve(_req_id: str, *_args, **_kwargs):
        return {"action": "approve"}

    runner = ToolBatchRunner(
        ctx=ctx_builder,
        state=AgentState(user_message="test"),
        tool_registry=registry,
        permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
        approval_handler=_approve,
        skill_manager=None,
        permission_context=perm_ctx,
        tool_ctx=tool_ctx,
    )

    # 1) Canonical exec_command with relative workdir
    async for _ in runner.run([
        ToolCallEvent(id="hk_exec", name="exec_command", arguments={"cmd": "pwd", "workdir": "nested_sub"})
    ]):
        pass
    # 2) Legacy run_command with absolute cwd
    async for _ in runner.run([
        ToolCallEvent(id="hk_run", name="run_command", arguments={"command": "pwd", "cwd": str(subdir)})
    ]):
        pass

    records = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    expected_cwd = str(subdir.resolve())
    expected_proc_cwd = str(workspace.resolve())
    assert len(records) == 6  # (PreToolUse, PermissionRequest, PostToolUse) x 2
    assert [r["event"] for r in records] == [
        "PreToolUse",
        "PermissionRequest",
        "PostToolUse",
        "PreToolUse",
        "PermissionRequest",
        "PostToolUse",
    ]
    for rec in records:
        assert rec["cwd"] == expected_cwd
        assert rec["proc_cwd"] == expected_proc_cwd
        assert rec["tool_name"] == "Bash"
        assert rec["tool_input"] == {"command": "pwd"}

    # 3) Background terminal completion preserves local tool_cwd, drops remote tool_cwd
    bg_mgr = BackgroundCommandManager()
    local_cmd = BackgroundCommand(
        command_id="bg_local",
        command="echo bg",
        cwd=str(subdir),
        status="completed",
        conversation_id="conv_hooks",
        original_tool_call_id="orig_exec",
        command_completed=True,
        output="bg-out\n",
        environment_id="local",
        executor_remote=False,
    )
    bg_mgr._commands["bg_local"] = local_cmd
    local_payload = bg_mgr.terminal_hook_payload("bg_local", conversation_id="conv_hooks", output="bg-out\n")
    assert local_payload is not None and local_payload["ready"] is True
    assert local_payload["tool_cwd"] == str(subdir)

    remote_cmd = BackgroundCommand(
        command_id="bg_remote",
        command="echo bg",
        cwd="/remote/container/path",
        status="completed",
        conversation_id="conv_hooks",
        original_tool_call_id="orig_remote",
        command_completed=True,
        output="remote-out\n",
        environment_id="env_remote_ssh",
        executor_remote=True,
    )
    bg_mgr._commands["bg_remote"] = remote_cmd
    remote_payload = bg_mgr.terminal_hook_payload("bg_remote", conversation_id="conv_hooks", output="remote-out\n")
    assert remote_payload is not None and remote_payload["tool_cwd"] is None

    # 4) Remote turn environment boundary keeps host cwd (returns None from _tool_hook_cwd)
    fake_remote_env = SimpleNamespace(is_remote=True, selection=SimpleNamespace(environment_id="env_remote"))
    remote_ctx = ToolExecutionContext(
        permission=perm_ctx,
        workspace_root=workspace,
        turn_environment=fake_remote_env,
        run_context=run_ctx,
    )
    assert _tool_hook_cwd(
        ToolCallEvent(id="rem1", name="exec_command", arguments={"cmd": "pwd", "workdir": "/remote/dir"}),
        remote_ctx,
    ) is None


# =============================================================================
# 6. AUDIT261204-W10HRS-02: Canonical exec_command same-call_id sandbox retry
# =============================================================================


@pytest.mark.asyncio
async def test_w10hrs02_canonical_exec_command_sandbox_denied_retries_same_call_id_auto_and_confirm(tmp_path):
    artifact_store = ArtifactStore(storage_dir=tmp_path / "artifacts")

    class _SandboxDeniedExecTool(ExecCommandTool):
        def __init__(self, perm: PermissionLevel) -> None:
            super().__init__(artifact_store)
            self.permission = perm
            self.calls: list[dict[str, Any]] = []

        async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
            self.calls.append(dict(args))
            if args.get("sandbox_permissions") != "require_escalated":
                return ToolResult(
                    "Operation not permitted",
                    is_error=True,
                    runtime_metadata={
                        "sandbox_denied": {
                            "denied": True,
                            "reason": "sandbox blocked write",
                        },
                        "command_completed": True,
                        "command_exit_code": 1,
                    },
                )
            return ToolResult(
                "escalated-success",
                is_error=False,
                runtime_metadata={"command_completed": True, "command_exit_code": 0},
            )

    # Case A: AUTO lane (exec_command runs via parallel auto_queue AND retries same call_id)
    auto_tool = _SandboxDeniedExecTool(PermissionLevel.AUTO)
    registry_a = ToolRegistry()
    registry_a.register(auto_tool)
    approvals_a: list[Any] = []

    async def _approve_a(req_id: str, *_args, **_kwargs):
        approvals_a.append(req_id)
        return {"action": "approve"}

    perm_a = PermissionContext(
        mode="default",
        approval_policy="on-failure",
        sandbox_mode="workspace-write",
        workspace_root=tmp_path,
    )
    ep_home = tmp_path / "ep_w2"
    ep_stack = ConfigLayerStack(())
    ep_owner_auto = ExecPolicyOwner(home=ep_home / "auto", stack=ep_stack)
    ep_rules_confirm = ep_home / "confirm" / "rules"
    ep_rules_confirm.mkdir(parents=True)
    (ep_rules_confirm / "default.rules").write_text('prefix_rule(pattern=["touch"], decision="prompt")\n', encoding="utf-8")
    ep_stack_confirm = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(ep_home / "confirm" / "settings.json")), {}),))
    ep_owner_confirm = ExecPolicyOwner(home=ep_home / "confirm", stack=ep_stack_confirm)
    default_me = SimpleNamespace(
        config=AppConfig(llm=LLMSettings(api_key="test-key"), config_layer_stack=ep_stack),
        model="gpt-5",
        model_info=None,
    )
    confirm_me = SimpleNamespace(
        config=AppConfig(llm=LLMSettings(api_key="test-key"), config_layer_stack=ep_stack_confirm),
        model="gpt-5",
        model_info=None,
    )
    ctx_a = ContextBuilder(conversation_id="c_w2_a", workspace_root=tmp_path)
    tctx_a = ToolExecutionContext(
        permission=perm_a,
        workspace_root=tmp_path,
        tool_registry=registry_a,
        run_context=RunContext(context_builder=ctx_a, model_execution=default_me, exec_policy_owner=ep_owner_auto),
        model_execution=default_me,
    )
    runner_a = ToolBatchRunner(
        ctx=ctx_a,
        state=AgentState(user_message="test"),
        tool_registry=registry_a,
        permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
        approval_handler=_approve_a,
        skill_manager=None,
        permission_context=perm_a,
        tool_ctx=tctx_a,
    )
    events_a = [
        ev
        async for ev in runner_a.run([
            ToolCallEvent(id="call_auto_exec", name="exec_command", arguments={"cmd": "touch out.txt", "workdir": str(tmp_path)})
        ])
    ]
    res_a = [ev for ev in events_a if ev.type == "tool_result"]
    assert len(res_a) == 1
    assert res_a[0].data["id"] == "call_auto_exec"
    assert res_a[0].data["is_error"] is False
    assert "escalated-success" in res_a[0].data["summary"]
    assert len(approvals_a) == 1
    assert len(auto_tool.calls) == 2
    assert auto_tool.calls[1]["sandbox_permissions"] == "require_escalated"
    # Verify AppServer approval projection extracts exec_command cmd & workdir cleanly
    method, payload = _minicode_approval_to_codex_request(
        "thr_1", "turn_1", "call_auto_exec", "exec_command",
        {"cmd": "touch out.txt", "workdir": str(tmp_path), "reason": "retry"},
    )
    assert method == "item/commandExecution/requestApproval"
    assert payload["command"] == "touch out.txt"
    assert payload["cwd"] == str(tmp_path)

    # Case B: CONFIRM lane (initial approval + independent second retry approval, same call_id)
    confirm_tool = _SandboxDeniedExecTool(PermissionLevel.CONFIRM)
    registry_b = ToolRegistry()
    registry_b.register(confirm_tool)
    approvals_b: list[Any] = []

    async def _approve_b(req_id: str, *_args, **_kwargs):
        approvals_b.append(req_id)
        return {"action": "approve"}

    # Case B: CONFIRM lane under strict_auto_review requires independent second retry approval on same call_id
    perm_b = replace(perm_a, strict_auto_review=True)
    ctx_b = ContextBuilder(conversation_id="c_w2_b", workspace_root=tmp_path)
    tctx_b = ToolExecutionContext(
        permission=perm_b,
        workspace_root=tmp_path,
        tool_registry=registry_b,
        run_context=RunContext(context_builder=ctx_b, model_execution=confirm_me, exec_policy_owner=ep_owner_confirm),
        model_execution=confirm_me,
    )
    runner_b = ToolBatchRunner(
        ctx=ctx_b,
        state=AgentState(user_message="test"),
        tool_registry=registry_b,
        permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
        approval_handler=_approve_b,
        skill_manager=None,
        permission_context=perm_b,
        tool_ctx=tctx_b,
    )
    events_b = [
        ev
        async for ev in runner_b.run([
            ToolCallEvent(id="call_confirm_exec", name="exec_command", arguments={"cmd": "touch out2.txt", "workdir": str(tmp_path)})
        ])
    ]
    res_b = [ev for ev in events_b if ev.type == "tool_result"]
    assert len(res_b) == 1
    assert res_b[0].data["id"] == "call_confirm_exec"
    assert res_b[0].data["is_error"] is False
    assert len(approvals_b) == 2
    assert len(confirm_tool.calls) == 2

    # Case C: Boundary - approval_policy="never" must NOT retry or prompt
    never_tool = _SandboxDeniedExecTool(PermissionLevel.AUTO)
    registry_c = ToolRegistry()
    registry_c.register(never_tool)
    approvals_c: list[Any] = []

    async def _approve_c(req_id: str, *_args, **_kwargs):
        approvals_c.append(req_id)
        return {"action": "approve"}

    perm_never = replace(perm_a, approval_policy="never")
    ctx_c = ContextBuilder(conversation_id="c_w2_c", workspace_root=tmp_path)
    tctx_c = ToolExecutionContext(
        permission=perm_never,
        workspace_root=tmp_path,
        tool_registry=registry_c,
        run_context=RunContext(context_builder=ctx_c, model_execution=default_me, exec_policy_owner=ep_owner_auto),
        model_execution=default_me,
    )
    runner_c = ToolBatchRunner(
        ctx=ctx_c,
        state=AgentState(user_message="test"),
        tool_registry=registry_c,
        permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
        approval_handler=_approve_c,
        skill_manager=None,
        permission_context=perm_never,
        tool_ctx=tctx_c,
    )
    events_c = [
        ev
        async for ev in runner_c.run([
            ToolCallEvent(id="call_never_exec", name="exec_command", arguments={"cmd": "touch blocked.txt", "workdir": str(tmp_path)})
        ])
    ]
    res_c = [ev for ev in events_c if ev.type == "tool_result"]
    assert len(res_c) == 1 and res_c[0].data["is_error"] is True
    assert len(approvals_c) == 0
    assert len(never_tool.calls) == 1


# =============================================================================
# 7. AUDIT261204-W10HRS-03: AppServer canonical exec_command acceptForSession cache
# =============================================================================


@pytest.mark.asyncio
async def test_w10hrs03_canonical_exec_command_accept_for_session_cache_and_key_boundaries(tmp_path):
    dir_a = tmp_path / "dir_a"
    dir_b = tmp_path / "dir_b"
    dir_a.mkdir()
    dir_b.mkdir()

    class _ConfirmExecTool(ExecCommandTool):
        permission = PermissionLevel.CONFIRM

        async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
            return ToolResult("ran", runtime_metadata={"command_completed": True, "command_exit_code": 0})

    artifact_store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    registry = ToolRegistry()
    registry.register(_ConfirmExecTool(artifact_store))
    grants = PermissionGrantStore()
    ep_home = tmp_path / "ep_w3"
    ep_rules = ep_home / "rules"
    ep_rules.mkdir(parents=True)
    rules_file = ep_rules / "default.rules"
    rules_file.write_text('prefix_rule(pattern=["echo"], decision="prompt")\n', encoding="utf-8")
    ep_stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(ep_home / "settings.json")), {}),))
    policy_owner = ExecPolicyOwner(home=ep_home, stack=ep_stack)
    ctx_builder = ContextBuilder(conversation_id="c_w3", workspace_root=tmp_path)
    default_me = SimpleNamespace(
        config=AppConfig(llm=LLMSettings(api_key="test-key"), config_layer_stack=ep_stack),
        model="gpt-5",
        model_info=None,
    )
    run_ctx = RunContext(context_builder=ctx_builder, exec_policy_owner=policy_owner, model_execution=default_me)
    perm_ctx = PermissionContext(
        mode="default",
        approval_policy="untrusted",
        workspace_root=tmp_path,
    )
    tool_ctx = ToolExecutionContext(
        permission=perm_ctx,
        workspace_root=tmp_path,
        tool_registry=registry,
        run_context=run_ctx,
        permission_grants=grants,
        model_execution=default_me,
    )
    prompt_count = 0

    async def _accept_for_session(_req_id: str, *_args, **_kwargs):
        nonlocal prompt_count
        prompt_count += 1
        return _approval_decision_to_minicode(
            "item/commandExecution/requestApproval",
            {"decision": "acceptForSession"},
            tool_name="exec_command",
        )

    async def _run_one(call_id: str, args: dict[str, Any], *, ctx_override: PermissionContext | None = None):
        pctx = ctx_override or perm_ctx
        tctx = replace(tool_ctx, permission=pctx)
        runner = ToolBatchRunner(
            ctx=ctx_builder,
            state=AgentState(user_message="test"),
            tool_registry=registry,
            permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
            approval_handler=_accept_for_session,
            skill_manager=None,
            permission_context=pctx,
            tool_ctx=tctx,
        )
        async for _ in runner.run([ToolCallEvent(id=call_id, name="exec_command", arguments=args)]):
            pass

    base_args = {"cmd": "echo cache_test", "workdir": str(dir_a), "tty": False}
    # 1. Initial call prompts and saves to session cache
    await _run_one("k1", base_args)
    assert prompt_count == 1
    # 2. Identical call hits session cache (NO second prompt!)
    await _run_one("k2", dict(base_args))
    assert prompt_count == 1
    # 3. Different workdir misses cache
    await _run_one("k3", {**base_args, "workdir": str(dir_b)})
    assert prompt_count == 2
    # 4. Different tty misses cache
    await _run_one("k4", {**base_args, "tty": True})
    assert prompt_count == 3
    # 5. Different cmd misses cache
    await _run_one("k5", {**base_args, "cmd": "echo other"})
    assert prompt_count == 4
    # 6. Different sandbox_permissions misses cache
    await _run_one("k6", {**base_args, "sandbox_permissions": "require_escalated"})
    assert prompt_count == 5
    # 7. ExecPolicy owner rule change invalidates cache
    rules_file.write_text('prefix_rule(pattern=["echo"], decision="prompt", justification="updated policy")\n', encoding="utf-8")
    policy_owner = ExecPolicyOwner(home=ep_home, stack=ep_stack)
    run_ctx.exec_policy_owner = policy_owner
    await _run_one("k7", dict(base_args))
    assert prompt_count == 6
    # 8. strict_auto_review must NEVER cache or reuse cache
    strict_perm = replace(perm_ctx, strict_auto_review=True)
    before_strict = prompt_count
    await _run_one("k8", dict(base_args), ctx_override=strict_perm)
    await _run_one("k9", dict(base_args), ctx_override=strict_perm)
    assert prompt_count == before_strict + 2


# =============================================================================
# 8. AUDIT261204-W11RPC-12: Dual-store ThreadEnvironments & Subagent inheritance
# =============================================================================


@pytest.mark.asyncio
async def test_w11rpc12_dual_store_active_vs_configured_and_subagent_inheritance(tmp_path):
    ws_a = tmp_path / "ws_a"
    ws_b = tmp_path / "ws_b"
    ws_a.mkdir()
    ws_b.mkdir()
    configure_environments(
        tmp_path,
        [
            {"id": "env_a", "program": sys.executable, "args": [str(PEER)], "cwd": str(ws_a)},
            {"id": "env_b", "program": sys.executable, "args": [str(PEER)], "cwd": str(ws_b)},
        ],
        default="env_a",
    )
    manager = EnvironmentManager(tmp_path)

    async def _resolve_config(sel, cfg, _env, _info):
        return EnvironmentConfig(
            PermissionProfile.disabled(),
            sel.workspace_roots,
            sandbox_mode="danger-full-access",
        )

    defaults = ThreadEnvironmentDefaults(
        EnvironmentConfig(PermissionProfile.disabled(), (ws_a.as_uri(),), sandbox_mode="danger-full-access"),
        "disabled",
    )
    owner = ThreadEnvironments(manager, defaults, resolve_config=_resolve_config)
    try:
        sel_a = TurnEnvironmentSelection.from_request(
            TurnEnvironmentRequest(
                environment_id="env_a",
                cwd=ws_a.as_uri(),
                workspace_roots=(ws_a.as_uri(),),
                config=EnvironmentConfigState.from_thread(),
            )
        )
        sel_b = TurnEnvironmentSelection.from_request(
            TurnEnvironmentRequest(
                environment_id="env_b",
                cwd=ws_b.as_uri(),
                workspace_roots=(ws_b.as_uri(),),
                config=EnvironmentConfigState.from_thread(),
            )
        )
        # Start active turn on environment A
        await owner.update_selections((sel_a,))
        active_snap = await owner.snapshot()
        assert active_snap.primary() is not None
        assert active_snap.primary().selection.environment_id == "env_a"

        # Publish configured environment B via live AppServerService.handle_thread_settings_update
        repo = ConversationRepository(str(tmp_path / "env_srv.db"))
        service = AppServerService(repository=repo, default_workspace=tmp_path)
        service._environment_manager = manager
        sess = _DummySession()
        conv = repo.create_conversation(title="env-live", workspace_root=str(ws_a), execution_cwd=str(ws_a))
        rt = service.thread_runtime(service._store_id(), conv.id)
        rt.thread_environments = owner
        await service.handle_thread_settings_update(
            {
                "threadId": conv.id,
                "environments": [{"environmentId": "env_b", "cwd": ws_b.as_uri(), "workspaceRoots": [ws_b.as_uri()]}],
            },
            sess,
        )

        active_now = owner.snapshot_now()
        configured_now = owner.configured_snapshot_now()
        try:
            assert [e.selection.environment_id for e in active_now.environments] == ["env_a"]
            assert [e.selection.environment_id for e in configured_now.environments] == ["env_b"]
        finally:
            await active_now.aclose()
            await configured_now.aclose()

        # Verify subagent inheritance toggle in backend/tools/agent_tools.py
        parent_run_on = SimpleNamespace(
            thread_environments=owner,
            turn_environments=active_snap,
            model_execution=SimpleNamespace(
                config=AppConfig(
                    llm=LLMSettings(api_key="test-key"),
                    feature_flags=FeatureFlags(flags={"subagent_thread_environments": True}),
                )
            ),
        )
        inherited_on = _select_inherited_subagent_environments(parent_run_on, llm_resolution=None)
        assert inherited_on is not None
        try:
            assert [e.selection.environment_id for e in inherited_on.environments] == ["env_b"]
        finally:
            await inherited_on.aclose()

        parent_run_off = SimpleNamespace(
            thread_environments=owner,
            turn_environments=active_snap,
            model_execution=SimpleNamespace(
                config=AppConfig(
                    llm=LLMSettings(api_key="test-key"),
                    feature_flags=FeatureFlags(flags={"subagent_thread_environments": False}),
                )
            ),
        )
        inherited_off = _select_inherited_subagent_environments(parent_run_off, llm_resolution=None)
        assert inherited_off is not None
        try:
            assert [e.selection.environment_id for e in inherited_off.environments] == ["env_a"]
        finally:
            await inherited_off.aclose()

        # Verify active turn snapshot was never mutated by configured update
        assert active_snap.primary().selection.environment_id == "env_a"
        await active_snap.aclose()
    finally:
        await owner.aclose()
        await manager.close()


# =============================================================================
# 9. HARNESS-RETAIN-CLIENT-DEVELOPER-MESSAGES: Injection, snapshot & compaction
# =============================================================================


@pytest.mark.asyncio
async def test_retain_client_developer_messages_inject_export_restore_and_compaction(tmp_path, monkeypatch):
    repo = ConversationRepository(str(tmp_path / "dev_retain.db"))
    service = AppServerService(repository=repo, default_workspace=tmp_path)
    sess = _DummySession()

    # 1) Feature flag enabled -> thread/injectItems marks client_authored=True
    adapter = OpenAIAdapter(LLMSettings(api_key="test-key", base_url="http://127.0.0.1:9/v1", model="gpt-5"))
    cfg_on = AppConfig(
        llm=LLMSettings(api_key="test-key"),
        feature_flags=FeatureFlags(flags={"retain_client_developer_messages": True}),
    )
    conv_on = repo.create_conversation(title="dev-on", workspace_root=str(tmp_path), execution_cwd=str(tmp_path))
    monkeypatch.setattr("backend.config.load_config", lambda **_kwargs: cfg_on)
    monkeypatch.setattr("backend.app_server.extended_handlers.load_config", lambda **_kwargs: cfg_on)
    await service.handle_thread_inject_items(
        {
            "threadId": conv_on.id,
            "items": [
                {
                    "type": "message",
                    "role": "developer",
                    "content": [{"type": "input_text", "text": "Client policy: preserve exact invariant."}],
                }
            ],
        },
        sess,
    )
    saved_on = repo.get_conversation(conv_on.id)
    restored_on = build_restored_context_builder(saved_on, llm=adapter, workspace_root=tmp_path, config=cfg_on)
    dev_msgs_on = [m for m in restored_on._history if m.role == "developer"]
    assert len(dev_msgs_on) == 1
    assert dev_msgs_on[0].client_authored is True

    # Snapshot round-trip preserves client_authored=True
    exported = restored_on.export_snapshot()
    reloaded = ContextBuilder(conversation_id=conv_on.id, workspace_root=tmp_path)
    reloaded.load_snapshot(exported)
    reloaded_devs = [m for m in reloaded._history if m.role == "developer"]
    assert len(reloaded_devs) == 1 and reloaded_devs[0].client_authored is True

    # Native V2 compaction retains the restored client_authored developer message when flag is on
    retained_v2 = retained_input(
        adapter,
        reloaded._history,
        retain_client_developer_messages=True,
    )
    assert any(
        item.get("role") == "developer"
        and "preserve exact invariant" in json.dumps(item)
        for item in retained_v2
    )

    # 2) Feature flag disabled -> plain injected developer has client_authored=False
    cfg_off = AppConfig(
        llm=LLMSettings(api_key="test-key"),
        feature_flags=FeatureFlags(flags={"retain_client_developer_messages": False}),
    )
    conv_off = repo.create_conversation(title="dev-off", workspace_root=str(tmp_path), execution_cwd=str(tmp_path))
    monkeypatch.setattr("backend.config.load_config", lambda **_kwargs: cfg_off)
    monkeypatch.setattr("backend.app_server.extended_handlers.load_config", lambda **_kwargs: cfg_off)
    await service.handle_thread_inject_items(
        {
            "threadId": conv_off.id,
            "items": [
                {
                    "type": "message",
                    "role": "developer",
                    "content": [{"type": "input_text", "text": "Transient non-retained developer note."}],
                }
            ],
        },
        sess,
    )
    saved_off = repo.get_conversation(conv_off.id)
    restored_off = build_restored_context_builder(saved_off, llm=adapter, workspace_root=tmp_path, config=cfg_off)
    dev_msgs_off = [m for m in restored_off._history if m.role == "developer"]
    assert len(dev_msgs_off) == 1
    assert dev_msgs_off[0].client_authored is False

    # 3) Explicit metadata.client_authored=True is ALWAYS honored and stripped from provider wire items
    explicit_msg, _ = response_item_to_llm_message_and_v2(
        {
            "type": "message",
            "role": "developer",
            "content": [{"type": "input_text", "text": "Explicit canonical provenance"}],
            "metadata": {"client_authored": True},
        },
        retain_client_developer_messages=False,
    )
    assert explicit_msg is not None
    assert explicit_msg.client_authored is True
    assert all("metadata" not in item for item in explicit_msg.provider_items)


# =============================================================================
# 10. AUDIT261205-CORE-018: V2 voice interruption sends upstream truncate
# =============================================================================


@pytest.mark.asyncio
async def test_core018_v2_speech_started_sends_upstream_conversation_item_truncate(tmp_path, monkeypatch):
    received_from_client: list[dict[str, Any]] = []
    server_socket_ready = asyncio.Event()
    server_socket_holder: dict[str, Any] = {}

    async def _ws_handler(socket):
        server_socket_holder["ws"] = socket
        server_socket_ready.set()
        async for raw in socket:
            msg = json.loads(raw)
            received_from_client.append(msg)

    async with serve(_ws_handler, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        base_url = f"http://127.0.0.1:{port}/v1"

        repo = ConversationRepository(str(tmp_path / "rt_v2.db"))
        service = AppServerService(repository=repo, default_workspace=tmp_path)
        sess = _DummySession()
        conv = repo.create_conversation(title="rt-v2", workspace_root=str(tmp_path), execution_cwd=str(tmp_path))

        rt_cfg = RealtimeConfig(base_url=base_url, headers={"Authorization": "Bearer test"}, version="v2")
        monkeypatch.setattr(service, "_build_realtime_config_for_thread", lambda _rec: rt_cfg)

        await service.handle_thread_realtime_start(
            {"threadId": conv.id, "outputModality": "audio", "version": "v2", "includeStartupContext": False},
            sess,
        )
        await asyncio.wait_for(server_socket_ready.wait(), timeout=5.0)
        ws = server_socket_holder["ws"]
        await _until(lambda: any(m.get("type") == "session.update" for m in received_from_client))

        # 1) Matching item_id: two 480-sample frames @ 24kHz -> 40ms
        pcm_20ms_b64 = base64.b64encode(b"\x00\x00" * 480).decode("ascii")
        for _ in range(2):
            await ws.send(json.dumps({
                "type": "response.output_audio.delta",
                "item_id": "item_match",
                "delta": pcm_20ms_b64,
                "sample_rate": 24000,
                "channels": 1,
                "samples_per_channel": 480,
            }))
        await ws.send(json.dumps({"type": "input_audio_buffer.speech_started", "item_id": "item_match"}))
        await _until(lambda: any(m.get("type") == "conversation.item.truncate" for m in received_from_client))
        trunc1 = [m for m in received_from_client if m.get("type") == "conversation.item.truncate"]
        assert trunc1 == [{
            "type": "conversation.item.truncate",
            "item_id": "item_match",
            "content_index": 0,
            "audio_end_ms": 40,
        }]
        # Local frontend interruption notification still forwarded
        await _until(lambda: any(
            method == "thread/realtime/itemAdded" and params.get("item", {}).get("type") == "input_audio_buffer.speech_started"
            for method, params in sess.notifications
        ))

        # 2) Omitted item_id + base64 PCM decoded duration fallback (no samples_per_channel)
        for _ in range(2):
            await ws.send(json.dumps({
                "type": "response.audio.delta",
                "item_id": "item_pcm",
                "delta": pcm_20ms_b64,
                "sample_rate": 24000,
                "channels": 1,
            }))
        await ws.send(json.dumps({"type": "input_audio_buffer.speech_started"}))
        await _until(lambda: len([m for m in received_from_client if m.get("type") == "conversation.item.truncate"]) == 2)
        trunc2 = [m for m in received_from_client if m.get("type") == "conversation.item.truncate"][-1]
        assert trunc2 == {
            "type": "conversation.item.truncate",
            "item_id": "item_pcm",
            "content_index": 0,
            "audio_end_ms": 40,
        }

        # 3) Switching item_id resets accumulator to new item
        await ws.send(json.dumps({
            "type": "response.output_audio.delta",
            "item_id": "item_old",
            "delta": pcm_20ms_b64,
            "samples_per_channel": 480,
        }))
        await ws.send(json.dumps({
            "type": "response.output_audio.delta",
            "item_id": "item_new",
            "delta": pcm_20ms_b64,
            "samples_per_channel": 480,
        }))
        await ws.send(json.dumps({"type": "input_audio_buffer.speech_started", "item_id": "item_new"}))
        await _until(lambda: len([m for m in received_from_client if m.get("type") == "conversation.item.truncate"]) == 3)
        assert [m for m in received_from_client if m.get("type") == "conversation.item.truncate"][-1]["audio_end_ms"] == 20

        # 4) Mismatched item_id, post-response.done, and empty audio MUST NOT send truncate
        await ws.send(json.dumps({
            "type": "response.output_audio.delta",
            "item_id": "item_wrong",
            "delta": pcm_20ms_b64,
            "samples_per_channel": 480,
        }))
        await ws.send(json.dumps({"type": "input_audio_buffer.speech_started", "item_id": "different_item"}))
        await ws.send(json.dumps({"type": "input_audio_buffer.speech_started"}))  # state already consumed by take()

        await ws.send(json.dumps({
            "type": "response.output_audio.delta",
            "item_id": "item_done",
            "delta": pcm_20ms_b64,
            "samples_per_channel": 480,
        }))
        await ws.send(json.dumps({"type": "response.done"}))
        await ws.send(json.dumps({"type": "input_audio_buffer.speech_started", "item_id": "item_done"}))

        # FIFO barrier: send text to server after all no-truncate events
        await service.handle_thread_realtime_append_text({"threadId": conv.id, "text": "barrier", "role": "user"}, sess)
        await _until(lambda: any(m.get("type") == "conversation.item.create" for m in received_from_client))
        assert len([m for m in received_from_client if m.get("type") == "conversation.item.truncate"]) == 3

        await service.handle_thread_realtime_stop({"threadId": conv.id}, sess)


# =============================================================================
# 11. AUDIT261205-CORE-019: V3 sideband detach (no session.close) &
#     bounded exponential backoff reconnect with pending outbound & transcripts
# =============================================================================


def test_core019_sideband_reconnect_backoff_schedule():
    assert _sideband_reconnect_delay(1) == pytest.approx(0.2)
    assert _sideband_reconnect_delay(2) == pytest.approx(0.4)
    assert _sideband_reconnect_delay(3) == pytest.approx(0.8)
    assert _sideband_reconnect_delay(4) == pytest.approx(1.6)
    assert _sideband_reconnect_delay(5) == pytest.approx(3.2)
    assert _sideband_reconnect_delay(6) == pytest.approx(SIDEBAND_RECONNECT_MAX_DELAY_SECONDS)
    assert _sideband_reconnect_delay(10) == pytest.approx(SIDEBAND_RECONNECT_MAX_DELAY_SECONDS)


@pytest.mark.asyncio
async def test_core019_v3_existing_call_detach_vs_ordinary_ws_session_close(tmp_path, monkeypatch):
    conn_records: list[dict[str, Any]] = []

    async def _ws_handler(socket):
        rec = {"path": urlsplit(socket.request.path).path, "messages": [], "closed": asyncio.Event()}
        conn_records.append(rec)
        try:
            if rec["path"] == "/v1/live":
                first = json.loads(await socket.recv())
                rec["messages"].append(first)
                await socket.send(json.dumps({"type": "session.started", "session": {"id": "ws-v3-sess"}}))
            async for raw in socket:
                rec["messages"].append(json.loads(raw))
        finally:
            rec["closed"].set()

    async with serve(_ws_handler, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        base_url = f"http://127.0.0.1:{port}/v1"
        repo = ConversationRepository(str(tmp_path / "rt_v3_detach.db"))
        service = AppServerService(repository=repo, default_workspace=tmp_path)
        sess = _DummySession()
        rt_cfg = RealtimeConfig(base_url=base_url, headers={"Authorization": "Bearer test"}, version="v3")
        monkeypatch.setattr(service, "_build_realtime_config_for_thread", lambda _rec: rt_cfg)

        # Control 1: ordinary V3 websocket stop MUST send session.close
        conv_ws = repo.create_conversation(title="ws-v3", workspace_root=str(tmp_path), execution_cwd=str(tmp_path))
        await service.handle_thread_realtime_start(
            {"threadId": conv_ws.id, "outputModality": "audio", "version": "v3", "includeStartupContext": False},
            sess,
        )
        await _until(lambda: any(m == "thread/realtime/started" and p.get("threadId") == conv_ws.id for m, p in sess.notifications))
        await service.handle_thread_realtime_stop({"threadId": conv_ws.id}, sess)
        await asyncio.wait_for(conn_records[0]["closed"].wait(), timeout=5.0)
        assert any(msg.get("type") == "session.close" for msg in conn_records[0]["messages"])

        # Case 2: V3 existingCall stop MUST detach ONLY (NO session.close!)
        conv_ex = repo.create_conversation(title="ex-v3", workspace_root=str(tmp_path), execution_cwd=str(tmp_path))
        await service.handle_thread_realtime_start(
            {
                "threadId": conv_ex.id,
                "outputModality": "audio",
                "version": "v3",
                "includeStartupContext": False,
                "transport": {"type": "existingCall", "callId": "frontend-call-fixture"},
            },
            sess,
        )
        await _until(lambda: any(m == "thread/realtime/started" and p.get("threadId") == conv_ex.id for m, p in sess.notifications))
        await service.handle_thread_realtime_stop({"threadId": conv_ex.id}, sess)
        await asyncio.wait_for(conn_records[1]["closed"].wait(), timeout=5.0)
        assert conn_records[1]["path"] == "/v1/live/frontend-call-fixture"
        assert not any(msg.get("type") == "session.close" for msg in conn_records[1]["messages"])


@pytest.mark.asyncio
async def test_core019_v3_existing_call_transient_1011_reconnects_preserves_pending_and_transcripts(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.realtime.runtime.SIDEBAND_RECONNECT_BASE_DELAY_SECONDS", 0.08)

    connections: list[dict[str, Any]] = []
    first_dropped = asyncio.Event()
    second_connected = asyncio.Event()

    async def _ws_handler(socket):
        idx = len(connections)
        rec = {"path": urlsplit(socket.request.path).path, "messages": [], "closed": asyncio.Event()}
        connections.append(rec)
        try:
            if idx == 0:
                await socket.send(json.dumps({"type": "input_transcript.added", "item": {"text": "hello "}}))
                await asyncio.sleep(0.02)
                await socket.close(code=1011, reason="transient server restart")
                first_dropped.set()
            else:
                second_connected.set()
                async for raw in socket:
                    rec["messages"].append(json.loads(raw))
                    if len(rec["messages"]) == 2:
                        await socket.send(json.dumps({"type": "input_transcript.added", "item": {"text": "world"}}))
                        await socket.send(json.dumps({"type": "turn.done", "turn": {"role": "user", "transcript": "hello world"}}))
        finally:
            rec["closed"].set()

    async with serve(_ws_handler, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        base_url = f"http://127.0.0.1:{port}/v1"
        repo = ConversationRepository(str(tmp_path / "rt_v3_reconn.db"))
        service = AppServerService(repository=repo, default_workspace=tmp_path)
        sess = _DummySession()
        rt_cfg = RealtimeConfig(base_url=base_url, headers={"Authorization": "Bearer test"}, version="v3")
        monkeypatch.setattr(service, "_build_realtime_config_for_thread", lambda _rec: rt_cfg)

        conv = repo.create_conversation(title="reconn-v3", workspace_root=str(tmp_path), execution_cwd=str(tmp_path))
        await service.handle_thread_realtime_start(
            {
                "threadId": conv.id,
                "outputModality": "audio",
                "version": "v3",
                "includeStartupContext": False,
                "transport": {"type": "existingCall", "callId": "call-transient-1011"},
            },
            sess,
        )
        await asyncio.wait_for(first_dropped.wait(), timeout=5.0)
        await asyncio.sleep(0.01)

        # During reconnect window: still active, NO closed/error emitted, outbound text & speech queue cleanly
        status = await service.handle_thread_realtime_status({"threadId": conv.id}, sess)
        assert status["active"] is True
        assert not any(m in {"thread/realtime/closed", "thread/realtime/error"} for m, _ in sess.notifications)

        await service.handle_thread_realtime_append_text(
            {"threadId": conv.id, "text": "queued-context", "role": "developer"},
            sess,
        )
        await service.handle_thread_realtime_append_speech(
            {"threadId": conv.id, "text": "queued-speech"},
            sess,
        )

        # Second connection attaches to same call_id and receives queued messages in FIFO order
        await asyncio.wait_for(second_connected.wait(), timeout=5.0)
        await _until(lambda: len(connections) >= 2 and len(connections[1]["messages"]) >= 2)
        assert connections[0]["path"] == "/v1/live/call-transient-1011"
        assert connections[1]["path"] == "/v1/live/call-transient-1011"
        assert connections[1]["messages"][0]["content"][0]["text"] == "queued-context"
        assert connections[1]["messages"][1]["channel"] == "speakable"
        assert connections[1]["messages"][1]["content"][0]["text"] == "queued-speech"
        # No duplicate started notifications
        assert len([m for m, _ in sess.notifications if m == "thread/realtime/started"]) == 1
        # Transcript preserved across reconnect
        await _until(lambda: any(
            m == "thread/realtime/transcript/done" and p.get("text") == "hello world"
            for m, p in sess.notifications
        ))

        await service.handle_thread_realtime_stop({"threadId": conv.id}, sess)
        await asyncio.wait_for(connections[1]["closed"].wait(), timeout=5.0)
        assert not any(msg.get("type") == "session.close" for msg in connections[1]["messages"])


@pytest.mark.asyncio
@pytest.mark.parametrize("end_status", [HTTPStatus.NOT_FOUND, HTTPStatus.GONE])
async def test_core019_v3_existing_call_404_and_410_terminate_cleanly_without_error(tmp_path, monkeypatch, end_status):
    monkeypatch.setattr("backend.realtime.runtime.SIDEBAND_RECONNECT_BASE_DELAY_SECONDS", 0.03)
    attempts = 0

    def _process_request(_connection, _request):
        nonlocal attempts
        attempts += 1
        if attempts >= 2:
            return WsResponse(int(end_status), end_status.phrase, Headers(), b"call ended")
        return None

    async def _ws_handler(socket):
        await asyncio.sleep(0.01)
        await socket.close(code=1011, reason="call ended on upstream")

    async with serve(_ws_handler, "127.0.0.1", 0, process_request=_process_request) as server:
        port = server.sockets[0].getsockname()[1]
        base_url = f"http://127.0.0.1:{port}/v1"
        repo = ConversationRepository(str(tmp_path / f"rt_v3_{int(end_status)}.db"))
        service = AppServerService(repository=repo, default_workspace=tmp_path)
        sess = _DummySession()
        rt_cfg = RealtimeConfig(base_url=base_url, headers={}, version="v3")
        monkeypatch.setattr(service, "_build_realtime_config_for_thread", lambda _rec: rt_cfg)

        conv = repo.create_conversation(title="ended", workspace_root=str(tmp_path), execution_cwd=str(tmp_path))
        await service.handle_thread_realtime_start(
            {
                "threadId": conv.id,
                "outputModality": "audio",
                "version": "v3",
                "includeStartupContext": False,
                "transport": {"type": "existingCall", "callId": "call-ended"},
            },
            sess,
        )
        await _until(lambda: any(m == "thread/realtime/closed" for m, _ in sess.notifications))
        closed_events = [p for m, p in sess.notifications if m == "thread/realtime/closed"]
        assert closed_events[-1]["reason"] == "transport_closed"
        assert not any(m == "thread/realtime/error" for m, _ in sess.notifications)
        status = await service.handle_thread_realtime_status({"threadId": conv.id}, sess)
        assert status["active"] is False
        assert attempts == 2


@pytest.mark.asyncio
async def test_core019_v3_existing_call_policy_denial_does_not_reconnect_and_stop_cancels_backoff(tmp_path, monkeypatch):
    # 1) Network policy denial mid-stream terminates with error and zero reconnects
    emitted: list[dict[str, Any]] = []
    committed: list[dict[str, Any]] = []
    reconnect_calls = 0

    class _PolicyFailSocket:
        async def recv(self):
            raise ApplicationNetworkDenied("policy_revoked")

        async def close(self, code: int = 1000, reason: str = ""):
            return None

    rt = RealtimeRuntime(
        RealtimeConfig("http://127.0.0.1:1/v1", {}, version="v3"),
        Start(
            threadId="t_pol",
            outputModality="audio",
            version="v3",
            includeStartupContext=False,
            transport={"type": "existingCall", "callId": "call-pol"},
        ),
        emit=lambda payload: asyncio.sleep(0, result=emitted.append(payload)),
        commit=lambda item: asyncio.sleep(0, result=committed.append(item)),
        delegate=lambda *_a: asyncio.sleep(0, result=False),
        record_tail=lambda *_a: asyncio.sleep(0),
        track_admission=lambda _t: None,
        startup_context="",
        active_changed=lambda: None,
    )

    async def _fake_open():
        rt.connection.socket = _PolicyFailSocket()
        return rt.connection

    async def _fake_reconnect():
        nonlocal reconnect_calls
        reconnect_calls += 1

    monkeypatch.setattr(rt.connection, "open", _fake_open)
    monkeypatch.setattr(rt.connection, "reconnect_sideband", _fake_reconnect)
    rt.launch()
    await _until(lambda: any(ev.get("type") == "thread/realtime/closed" for ev in emitted))
    assert reconnect_calls == 0
    assert any(ev.get("type") == "thread/realtime/error" for ev in emitted)
    assert emitted[-1]["reason"] == "error"

    # 2) User stop during backoff cancels cleanly without attempting reconnect
    monkeypatch.setattr("backend.realtime.runtime.SIDEBAND_RECONNECT_BASE_DELAY_SECONDS", 5.0)
    emitted2: list[dict[str, Any]] = []
    reconnect_calls2 = 0
    drop_fired = asyncio.Event()

    class _DropSocket:
        async def recv(self):
            drop_fired.set()
            raise ConnectionResetError("transient reset")

        async def close(self, code: int = 1000, reason: str = ""):
            return None

    rt2 = RealtimeRuntime(
        RealtimeConfig("http://127.0.0.1:1/v1", {}, version="v3"),
        Start(
            threadId="t_stop_backoff",
            outputModality="audio",
            version="v3",
            includeStartupContext=False,
            transport={"type": "existingCall", "callId": "call-backoff"},
        ),
        emit=lambda payload: asyncio.sleep(0, result=emitted2.append(payload)),
        commit=lambda _item: asyncio.sleep(0),
        delegate=lambda *_a: asyncio.sleep(0, result=False),
        record_tail=lambda *_a: asyncio.sleep(0),
        track_admission=lambda _t: None,
        startup_context="",
        active_changed=lambda: None,
    )

    async def _fake_open2():
        rt2.connection.socket = _DropSocket()
        return rt2.connection

    async def _fake_reconnect2():
        nonlocal reconnect_calls2
        reconnect_calls2 += 1

    monkeypatch.setattr(rt2.connection, "open", _fake_open2)
    monkeypatch.setattr(rt2.connection, "reconnect_sideband", _fake_reconnect2)
    rt2.launch()
    await asyncio.wait_for(drop_fired.wait(), timeout=2.0)
    await asyncio.sleep(0.02)
    await asyncio.wait_for(rt2.aclose(), timeout=2.0)
    assert reconnect_calls2 == 0
    assert emitted2[-1]["type"] == "thread/realtime/closed"
    assert emitted2[-1]["reason"] == "requested"
