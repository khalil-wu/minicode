from __future__ import annotations

from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.message import AgentEvent
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.config import AgentSettings, PermissionSettings, TokenBudget
from backend.hooks.runners import HookRuntimeBindings, _execute_agent
from backend.llm.base import ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tests.agents.test_subagent_startup_lifecycle import startup_case


@pytest.mark.asyncio
@pytest.mark.parametrize("denied", [False, True])
async def test_default_factory_agent_hook_uses_hidden_delegate_without_widening_session(startup_case, denied, monkeypatch):
    from backend.config import AppConfig, LLMSettings
    from backend.llm.base import StreamEvent, StreamEventType
    from backend.services.tool_registry_factory import build_tool_registry
    from backend.tools.registry import get_task_tool_delegate
    from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, SESSION_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy

    case = startup_case
    config = AppConfig(llm=LLMSettings(provider="custom", model="hook-fixture", api_key="offline"))
    registry = build_tool_registry(case.tool._artifact_store, config=config, workspace_root=case.workspace,
        llm_provider=case.model, mcp_manager=None)
    delegate = get_task_tool_delegate(registry)
    assert "task" not in registry.list_tools() and registry.fork()._task_tool_delegate is delegate
    checker = delegate._resolve_permission_checker()
    builder = ContextBuilder(llm=case.model, token_budget=config.token_budget, agent_settings=config.agent,
        workspace_root=case.workspace)
    builder.append_user("parent history")
    ceiling = ToolsetPolicy(disabled_tools=frozenset({"task"}) if denied else frozenset())
    active = ceiling.with_disabled_tools({"task", "task_status", "task_stop"})
    context = case.context
    context.tool_registry = registry
    context.permission_checker = checker
    context.metadata.update({"_tool_registry": registry, "_context_builder": builder,
        "_agent_state": AgentState(user_message="parent", max_iterations=2),
        ACTIVE_TOOLSET_POLICY_METADATA_KEY: active, SESSION_TOOLSET_POLICY_METADATA_KEY: ceiling})
    child_registries = []
    async def stream(messages, tools=None, metadata=None):
        case.model.calls += 1
        child_registries.append([tool["function"]["name"] for tool in tools])
        yield StreamEvent(StreamEventType.TEXT_CHUNK, content='{"ok": true}', phase="final_answer")
        yield StreamEvent(StreamEventType.DONE, finish_reason="stop")
    monkeypatch.setattr(case.model, "stream_chat", stream)
    result = await _execute_agent(SimpleNamespace(prompt="Check the workspace", model="", async_timeout=10, additional_context_limit=None),
        event=SimpleNamespace(value="pre_tool_use"), json_input="{}",
        runtime=HookRuntimeBindings(workspace_root=case.workspace, tool_registry=registry, tool_context=context),
        substitute_arguments=lambda text, _json: text, parse_verdict=lambda text: (True, "") if '"ok": true' in text else None)
    if denied:
        assert result[2] == 1 and "unavailable" in result[0]
        assert case.model.calls == 0
    else:
        assert result == ('{"ok": true}', "", 0), result
        assert case.model.calls == 1 and child_registries
        resident = next(iter(case.runtime._subagent_sessions.values()))
        assert get_task_tool_delegate(resident.tool_registry) is not delegate
    assert "task" not in registry.list_tools()
    assert context.metadata[ACTIVE_TOOLSET_POLICY_METADATA_KEY] is active
    assert context.metadata[SESSION_TOOLSET_POLICY_METADATA_KEY] is ceiling
    assert [message.content for message in builder._history] == ["parent history"]


class _TaskMustNotRun:
    async def execute(self, *_args, **_kwargs):
        raise AssertionError("agent hook must use execute_tool_batch")


class _Registry:
    def get_tool(self, name: str):
        return _TaskMustNotRun() if name == "task" else None


@pytest.mark.asyncio
async def test_agent_hook_routes_task_through_canonical_executor(monkeypatch) -> None:
    calls: list[dict[str, object]] = []

    async def fake_execute_tool_batch(tool_calls, **kwargs):
        calls.append({"tool_calls": tool_calls, **kwargs})
        yield AgentEvent.tool_result(
            id=tool_calls[0].id,
            summary='{"ok": true}',
            result_kind="subagent",
        )

    monkeypatch.setattr(
        "backend.agent.tool_batch_execution.execute_tool_batch", fake_execute_tool_batch
    )

    context_builder = ContextBuilder(
        token_budget=TokenBudget(),
        agent_settings=AgentSettings(),
    )
    state = AgentState(user_message="parent", max_iterations=7)
    tool_context = ToolExecutionContext(
        permission=PermissionContext(),
        session_id="session",
        task_id="turn",
        permission_checker=PermissionChecker(PermissionSettings()),
        metadata={"_context_builder": context_builder, "_agent_state": state},
        run_context=RunContext(),
    )
    runtime = HookRuntimeBindings(
        workspace_root=None,
        tool_registry=_Registry(),
        tool_context=tool_context,
    )
    entry = SimpleNamespace(prompt="Check the workspace", model="", async_timeout=1)

    stdout, stderr, code = await _execute_agent(
        entry,
        event=SimpleNamespace(value="pre_tool_use"),
        json_input="{}",
        runtime=runtime,
        substitute_arguments=lambda value, _json: value,
        parse_verdict=lambda value: (True, "") if '"ok": true' in value else None,
    )

    assert (stdout, stderr, code) == ('{"ok": true}', "", 0)
    assert len(calls) == 1
    tool_call = calls[0]["tool_calls"][0]
    assert isinstance(tool_call, ToolCallEvent)
    assert tool_call.name == "task"
    assert tool_call.arguments["agent_type"] == "explore"
    assert tool_call.arguments["read_only"] is True
    assert calls[0]["approval_handler"] is None
    assert calls[0]["skill_manager"] is None
