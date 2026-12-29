from __future__ import annotations

import asyncio
import json

import pytest

from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.agent_control_plane import AgentControlPlane
from backend.tools.collaboration_tools import InterruptAgentTool, ListAgentsTool
from backend.tools.swarm_tools import SendMessageTool


@pytest.fixture
def runtime(tmp_path):
    value = AgentRuntime(metrics_file=tmp_path / 'metrics.jsonl', swarm_store_dir=tmp_path / 'swarm', enable_lease_heartbeat=False)
    yield value
    value.close(release_lease=True)


def context(runtime, run_id, conversation_id='owned-conversation'):
    return ToolExecutionContext(permission=PermissionContext(), conversation_id=conversation_id,
        metadata={'run_id': run_id}, run_context=RunContext(agent_runtime=runtime))


def start_child(runtime, subagent_id, *, parent='turn-one', pending=False):
    return runtime.start_subagent(subagent_id=subagent_id, parent_run_id=parent,
        agent_type='general-purpose', background=True, pending=pending)


@pytest.mark.asyncio
async def test_later_parent_turn_can_observe_and_stop_its_background_worker(runtime):
    runtime.start_run(run_id='turn-one', conversation_id='owned-conversation')
    record = start_child(runtime, 'persistent-child')
    worker = asyncio.create_task(asyncio.Event().wait())
    runtime.register_subagent_task(record.subagent_id, worker, parent_run_id='turn-one', background=True)
    await asyncio.sleep(0)
    runtime.complete_run('turn-one')
    runtime.start_run(run_id='turn-two', conversation_id='owned-conversation')
    caller = context(runtime, 'turn-two')
    try:
        control = AgentControlPlane(caller, runtime=runtime, source_v2=True)
        listed = await ListAgentsTool().execute({}, caller)
        listed_names = {entry['agent_name'] for entry in json.loads(listed.content)['agents']}
        public_path = control.public_tree_path(record.subagent_id)
        assert public_path in listed_names
        assert control.subagent_snapshot(record.subagent_id, include_result=False)['status'] == 'running'
        stopped = await InterruptAgentTool().execute({'target': record.subagent_id}, caller)
        assert not stopped.is_error
        assert stopped.runtime_metadata['recipient_id'] == record.subagent_id
        assert worker.cancelling() == 1
    finally:
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)
        runtime.release_subagent_task(record.subagent_id, expected_task=worker)


@pytest.mark.asyncio
async def test_cross_turn_lifecycle_scope_does_not_cross_conversations_or_child_siblings(runtime):
    runtime.start_run(run_id='turn-one', conversation_id='owned-conversation')
    child = start_child(runtime, 'child')
    sibling = start_child(runtime, 'sibling')
    nested = start_child(runtime, 'nested', parent=child.subagent_id)
    runtime.start_run(run_id='foreign-turn', conversation_id='foreign-conversation')
    foreign = start_child(runtime, 'foreign-child', parent='foreign-turn')
    runtime.start_run(run_id='turn-two', conversation_id='owned-conversation')
    rejected = await InterruptAgentTool().execute({'target': foreign.subagent_id}, context(runtime, 'turn-two'))
    assert rejected.is_error
    child_control = AgentControlPlane(context(runtime, child.subagent_id), runtime=runtime)
    assert child_control.resolve_target(nested.subagent_id, scope='lifecycle') is not None
    assert child_control.resolve_target(sibling.subagent_id, scope='lifecycle') is None
    assert child_control.resolve_target(foreign.subagent_id, scope='lifecycle') is None


@pytest.mark.asyncio
async def test_actorless_sdk_context_cannot_observe_or_interrupt_by_conversation_alone(runtime):
    runtime.start_run(run_id="turn-one", conversation_id="owned-conversation")
    child = start_child(runtime, "owned-child")
    caller = ToolExecutionContext(permission=PermissionContext(), conversation_id="owned-conversation",
        run_context=RunContext(agent_runtime=runtime))
    control = AgentControlPlane(caller, runtime=runtime)
    assert not control.has_actor_identity
    assert control.agents_for_scope("lifecycle") == []
    assert control.resolve_target(child.subagent_id, scope="lifecycle") is None
    assert control.resolve_target(child.subagent_id, scope="tree") is None
    assert control.agents_for_scope("tree") == []
    assert runtime.get_subagent(child.subagent_id).status == "running"


@pytest.mark.asyncio
async def test_actorless_source_v2_context_cannot_list_or_interrupt_conversation_agents(runtime):
    runtime.start_run(run_id="turn-one", conversation_id="owned-conversation")
    child = start_child(runtime, "owned-v2-child")
    worker = asyncio.create_task(asyncio.Event().wait())
    runtime.register_subagent_task(child.subagent_id, worker, parent_run_id="turn-one", background=True)
    await asyncio.sleep(0)
    caller = ToolExecutionContext(
        permission=PermissionContext(),
        conversation_id="owned-conversation",
        run_context=RunContext(agent_runtime=runtime, multi_agent_version="v2"),
    )
    try:
        control = AgentControlPlane(caller, runtime=runtime, source_v2=True)
        assert not control.has_actor_identity
        assert control.tree_agents() == []
        assert control.root_tree_record() is None
        assert control.agents_for_scope("tree") == []
        assert control.resolve_target(child.subagent_id, scope="tree") is None

        listed = await ListAgentsTool().execute({}, caller)
        assert json.loads(listed.content) == {"agents": []}

        stopped = await InterruptAgentTool().execute({"target": child.subagent_id}, caller)
        assert stopped.is_error
        assert not worker.cancelling()
        assert not worker.done()
        assert runtime.get_subagent(child.subagent_id).status == "running"
    finally:
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)
        runtime.release_subagent_task(child.subagent_id, expected_task=worker)


@pytest.mark.asyncio
async def test_mail_sent_to_pending_worker_survives_promotion_in_same_incarnation(runtime):
    runtime.start_run(run_id='turn-one', conversation_id='owned-conversation')
    queued = start_child(runtime, 'pending-child', pending=True)
    result = await SendMessageTool().execute({'recipient': queued.subagent_id, 'message': 'Apply the later instruction.'}, context(runtime, 'turn-one'))
    assert not result.is_error
    promoted = start_child(runtime, queued.subagent_id)
    assert promoted.mailbox_epoch == queued.mailbox_epoch
    messages = runtime.list_swarm_messages(participant_id=promoted.subagent_id,
        mailbox_epoch=promoted.mailbox_epoch, conversation_id='owned-conversation')
    assert [message.content for message in messages] == ['Apply the later instruction.']
    assert messages[0].recipient_mailbox_epoch == promoted.mailbox_epoch
