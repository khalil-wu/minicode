from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.mailbox_delivery import _run_is_conversation_leader
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.runtime_records import AgentRunRecord
from backend.agent.state import AgentState
from backend.agent.tool_batch_execution import execute_tool_batch
from backend.config import PermissionSettings, TokenBudget
from backend.llm.base import ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.registry import ToolRegistry
from backend.tools.subagent_context import build_subagent_permission_context
from backend.tools.swarm_tools import SendMessageTool
from backend.tools.write_file import WriteFileTool


def test_read_only_child_reports_through_normal_tool_pipeline_but_cannot_write(tmp_path):
    async def run():
        runtime = AgentRuntime(metrics_file=tmp_path / "metrics.jsonl", swarm_store_dir=tmp_path / "swarm")
        runtime.start_run(run_id="parent", conversation_id="audit")
        child = runtime.start_subagent(subagent_id="child", parent_run_id="parent", agent_type="explore")
        registry = ToolRegistry()
        registry.register(SendMessageTool())
        registry.register(WriteFileTool())
        permission = PermissionContext(mode="plan", sandbox_mode="read-only")
        context = ToolExecutionContext(
            permission=permission, workspace_root=tmp_path, conversation_id="audit", task_id="child",
            metadata={"agent_role": "subagent:explore", "agent_mode": "subagent", "read_only": True,
                      "run_id": "child", "agent_path": child.agent_path, "mailbox_epoch": child.mailbox_epoch},
            run_context=RunContext(agent_runtime=runtime),
        )
        try:
            events = [event async for event in execute_tool_batch(
                [ToolCallEvent(id="report", name="send_message", arguments={"target": "parent", "message": "Found the bug"}),
                 ToolCallEvent(id="write", name="write_file", arguments={"file_path": "forbidden.txt", "content": "bad"})],
                ctx=ContextBuilder(TokenBudget()), state=AgentState(user_message="inspect"),
                tool_registry=registry, permission_checker=PermissionChecker(PermissionSettings(), workspace_root=tmp_path),
                approval_handler=None, skill_manager=None, permission_context=permission, tool_ctx=context,
            )]
            results = {event.data["id"]: event.data for event in events if event.type == "tool_result"}
            assert results["report"]["status"] == "success"
            assert results["write"]["status"] == "blocked"
            assert not (tmp_path / "forbidden.txt").exists()
            messages = runtime.list_swarm_messages(participant_id="parent", conversation_id="audit")
            assert [message.content for message in messages] == ["Found the bug"]
        finally:
            runtime.close()
    asyncio.run(run())


@pytest.mark.parametrize("role,parent,conversation,expected", [
    ("main", "", "audit", True),
    ("main", "parent", "audit", False),
    ("subagent:general-purpose", "parent", "audit", False),
    ("side_query", "", "audit", False),
    ("main", "", "another", False),
])
def test_only_root_main_run_can_authorize_teammate_plan(role, parent, conversation, expected):
    record = AgentRunRecord("run", role=role, parent_run_id=parent, conversation_id=conversation)
    runtime = SimpleNamespace(get_run=lambda _: record)
    assert _run_is_conversation_leader(runtime, "run", "audit") is expected


@pytest.mark.parametrize("requested", ["plan", "confirm", "auto"])
def test_ordinary_child_honors_explicit_narrower_permission(requested):
    parent = ToolExecutionContext(PermissionContext(mode="bypass"))
    child = build_subagent_permission_context("general-purpose", parent, requested_mode=requested)
    assert child.mode == requested
