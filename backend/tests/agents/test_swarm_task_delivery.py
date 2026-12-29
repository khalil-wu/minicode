from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.agent.mailbox_delivery import (
    inject_parent_notifications,
    inject_subagent_mailbox_updates,
    subagent_mailbox_participant_id,
)
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.agent_control_plane import AgentControlPlane
from backend.tools.subagent_context import build_agent_execution_profile
from backend.tools.swarm_tools import SendMessageTool, TaskOutputTool, TaskUpdateTool


@pytest.fixture
def runtime(tmp_path):
    runtime = AgentRuntime(metrics_file=tmp_path / "runtime" / "metrics.jsonl", swarm_store_dir=tmp_path / "swarm", enable_lease_heartbeat=False)
    runtime.start_run(run_id="root", conversation_id="conv")
    yield runtime
    runtime.close(release_lease=True)


@pytest.mark.asyncio
async def test_grandchild_notification_is_delivered_to_its_parent_only(runtime):
    child = runtime.start_subagent(subagent_id="child", parent_run_id="root", agent_type="general-purpose", background=True)
    runtime.start_run(run_id="child-turn", parent_run_id="root", conversation_id="conv", role="subagent", task_id="child", mailbox_epoch=child.mailbox_epoch)
    grandchild = runtime.start_subagent(subagent_id="grandchild", parent_run_id="child", agent_type="general-purpose", background=True)
    fence = {"agent_path": grandchild.agent_path, "mailbox_epoch": grandchild.mailbox_epoch}
    runtime.store_subagent_result("grandchild", status="completed", content="Grandchild result", **fence)
    runtime.complete_subagent("grandchild", **fence)
    assert runtime.list_parent_notifications(parent_run_id="root", conversation_id="conv") == []
    injected = []
    count = await inject_parent_notifications(ctx=SimpleNamespace(append_user=injected.append), state=AgentState(user_message="Read updates"), metadata={"agent_id": "child", "run_id": "child-turn", "agent_mode": "subagent", "agent_role": "subagent:general-purpose"}, runtime=runtime, run_context=RunContext(), parent_run_id="child", conversation_id="conv")
    assert count == 1
    assert "Grandchild result" in str(injected)


@pytest.mark.asyncio
async def test_teammate_mailbox_and_reply_use_stable_identity(runtime, tmp_path):
    child = runtime.start_subagent(subagent_id="reviewer@team", parent_run_id="root", agent_type="general-purpose", teammate_name="reviewer", team_name="team", background=True)
    runtime.start_run(run_id="turn-123", parent_run_id=child.subagent_id, conversation_id="conv", role="subagent", task_id=child.subagent_id, mailbox_epoch=child.mailbox_epoch)
    metadata = {"agent_id": child.subagent_id, "run_id": "turn-123", "agent_mode": "subagent", "agent_role": "subagent:general-purpose", "agent_path": child.agent_path, "mailbox_epoch": child.mailbox_epoch, "_agent_execution_profile": build_agent_execution_profile(team_mode=True)}
    context = ToolExecutionContext(permission=PermissionContext(source="teammate:general-purpose"), workspace_root=tmp_path, conversation_id="conv", task_id=child.subagent_id, metadata=metadata, run_context=RunContext(agent_runtime=runtime))
    runtime.send_swarm_message(sender_id="root", recipient_id=child.subagent_id, content="Please review", conversation_id="conv")
    injected = []
    count = await inject_subagent_mailbox_updates(ctx=SimpleNamespace(append_user=injected.append), state=AgentState(user_message="Continue"), metadata=metadata, conversation_id="conv", run_context=context.run_context)
    assert count == 1
    assert subagent_mailbox_participant_id(metadata) == child.subagent_id
    assert AgentControlPlane(context).root_run_id() == "root"
    assert not (await SendMessageTool().execute({"recipient": "parent", "message": "Received"}, context)).is_error
    assert runtime.list_swarm_messages(conversation_id="conv")[-1].sender_id == child.subagent_id


@pytest.mark.asyncio
async def test_task_output_completion_uses_same_hook_as_task_update(runtime):
    hook = SimpleNamespace(run_task_completed=AsyncMock(return_value=SimpleNamespace(blocked=True, message="Verification incomplete")))
    context = ToolExecutionContext(permission=PermissionContext(), conversation_id="conv", metadata={"run_id": "root"}, run_context=RunContext(agent_runtime=runtime, hook_manager=hook))
    for tool, extra in ((TaskUpdateTool(), {}), (TaskOutputTool(), {"content": "Report"})):
        task = runtime.create_swarm_task(title="Review", conversation_id="conv")
        result = await tool.execute({"task_id": task.task_id, "status": "completed", **extra}, context)
        assert result.is_error
        assert runtime.get_swarm_task(task.task_id).status != "completed"
    assert hook.run_task_completed.await_count == 2
