from __future__ import annotations

from dataclasses import replace

import pytest

from backend.agent.agent_registry import AgentRegistry
from backend.agent.runtime import AgentRuntime
from backend.agent.runtime_records import SubagentRunRecord, _subagent_from_dict
from backend.ws.conversation_stream import frozen_stream_pages
from backend.ws.stream_state import apply_stream_event, create_stream_state


def test_nickname_candidates_are_shared_within_one_tree_and_reused_in_another():
    registry = AgentRegistry()
    names = ("Ada", "Grace")
    first = {registry.reserve_agent_nickname("tree-a", names) for _ in range(2)}
    assert first == set(names)
    assert registry.reserve_agent_nickname("tree-b", ("Ada",)) == "Ada"
    second = {registry.reserve_agent_nickname("tree-a", names) for _ in range(2)}
    assert second == {"Ada the 2nd", "Grace the 2nd"}
    registry.discard_nickname_pool("tree-a")
    assert registry.reserve_agent_nickname("tree-a", ("Ada",)) == "Ada"


def test_nickname_pool_preserves_source_ordinal_names_across_exhaustions():
    registry = AgentRegistry()
    names = [registry.reserve_agent_nickname("tree", ("Ada",)) for _ in range(23)]
    assert names[:4] == ["Ada", "Ada the 2nd", "Ada the 3rd", "Ada the 4th"]
    assert names[10:13] == ["Ada the 11th", "Ada the 12th", "Ada the 13th"]
    assert names[20:] == ["Ada the 21st", "Ada the 22nd", "Ada the 23rd"]


def test_restored_nickname_remains_reserved_after_child_closes():
    registry = AgentRegistry()
    record = SubagentRunRecord(subagent_id="child", agent_path="root/child", nickname="Ada")
    registry.register(record, kind="subagent", nickname_scope="tree")
    registry.seal("child", kind="subagent")
    registry.discard("child", kind="subagent")
    assert registry.reserve_agent_nickname("tree", ("Ada",)) == "Ada the 2nd"
    assert registry.reserve_agent_nickname("tree", (), preferred="Retained name") == "Retained name"
    with pytest.raises(ValueError, match="no available agent nicknames"):
        registry.reserve_agent_nickname("new-tree", ())


def test_public_identity_uses_source_version_and_round_trips_real_nickname():
    record = SubagentRunRecord(subagent_id="child", nickname="Ada", prompt_summary="Inspect files",
        resume_config={"task_name": "review", "source_spawn_version": "v1"})
    assert record.public_dict()["display_name"] == "Ada"
    assert record.public_dict()["nickname"] == "Ada"
    restored = _subagent_from_dict(record.to_dict())
    assert restored.nickname == "Ada" and restored.display_name == "Ada"
    assert replace(record, resume_config={"task_name": "review", "source_spawn_version": "v2"}).display_name == "review"
    assert replace(record, teammate_name="Named teammate").display_name == "Named teammate"


def test_pending_promotion_and_later_turn_preserve_allocated_name(tmp_path):
    runtime = AgentRuntime(metrics_file=tmp_path / "metrics.jsonl", enable_lease_heartbeat=False)
    try:
        first_parent = runtime.start_run(run_id="parent-1", conversation_id="tree")
        queued = runtime.start_subagent(subagent_id="child", parent_run_id=first_parent.run_id,
            agent_type="worker", pending=True, nickname_candidates=("Ada",))
        assert queued.status == "pending" and queued.execution_started_at == 0
        assert queued.public_dict()["nickname"] == "Ada"
        started = runtime.start_subagent(subagent_id="child", parent_run_id=first_parent.run_id,
            agent_type="worker", nickname_candidates=("Changed role",))
        assert started.nickname == "Ada" and started.accepted_at == queued.accepted_at
        runtime.complete_subagent(started.subagent_id, summary="done", agent_path=started.agent_path,
            mailbox_epoch=started.mailbox_epoch)
        next_parent = runtime.start_run(run_id="parent-2", conversation_id="tree")
        resumed = runtime.start_subagent(subagent_id="child", parent_run_id=next_parent.run_id,
            agent_type="worker", nickname_candidates=("Changed role",))
        assert resumed.nickname == "Ada" and resumed.mailbox_epoch == started.mailbox_epoch + 1
        nested = runtime.start_subagent(subagent_id="nested", parent_run_id=resumed.subagent_id,
            agent_type="worker", nickname_candidates=("Ada",))
        assert nested.nickname == "Ada the 2nd"
        other_parent = runtime.start_run(run_id="other-parent", conversation_id="other-tree")
        other = runtime.start_subagent(subagent_id="other", parent_run_id=other_parent.run_id,
            agent_type="worker", nickname_candidates=("Ada",))
        assert other.nickname == "Ada"
    finally:
        runtime.close(release_lease=True)


def test_backend_restart_restores_name_and_candidate_reservations(tmp_path):
    metrics = tmp_path / "metrics.jsonl"
    previous = AgentRuntime(metrics_file=metrics, runtime_instance_id="before", enable_lease_heartbeat=False)
    parent = previous.start_run(run_id="parent", conversation_id="tree")
    first = previous.start_subagent(subagent_id="child", parent_run_id=parent.run_id,
        agent_type="worker", nickname_candidates=("Ada",), pending=True)
    previous.close(release_lease=True)
    restored = AgentRuntime(metrics_file=metrics, runtime_instance_id="after", enable_lease_heartbeat=False)
    try:
        recovered = restored.get_subagent(first.subagent_id)
        assert recovered.nickname == "Ada" and recovered.execution_started_at == 0
        assert recovered.status == "interrupted"
        parent = restored.start_run(run_id="new-parent", conversation_id="tree")
        resumed = restored.start_subagent(subagent_id=first.subagent_id, parent_run_id=parent.run_id,
            agent_type="worker", nickname_candidates=("Changed role",))
        assert resumed.nickname == "Ada"
        second = restored.start_subagent(subagent_id="next-child", parent_run_id=parent.run_id,
            agent_type="worker", nickname_candidates=("Ada",))
        assert second.nickname == "Ada the 2nd"
    finally:
        restored.close(release_lease=True)


@pytest.mark.parametrize("completed", [False, True])
def test_stream_resume_retains_real_start_after_lagging_task_receipt(completed):
    state = create_stream_state("tree", "parent-message", "parent-turn")
    streams = {"tree": state}
    pending = {"agent_id": "child", "name": "Ada", "agent_path": "root/child",
        "status": "pending", "started_at": 0, "accepted_at": 100}
    apply_stream_event(streams, "tree", "tool_call", {"id": "spawn", "name": "task", "args": {}, "status": "running"})
    started = {**pending, "status": "running", "started_at": 200}
    lifecycle = {"parent_message_id": "parent-message", "parent_tool_call_id": "spawn", "delegation": started}
    apply_stream_event(streams, "tree", "subagent.start", lifecycle)
    expected = {**started, "status": "completed"} if completed else started
    if completed:
        apply_stream_event(streams, "tree", "subagent.done", {**lifecycle, "delegation": expected})
    apply_stream_event(streams, "tree", "tool_result", {"id": "spawn", "name": "task", "status": "success", "delegations": [pending]})
    # A nested child's parent tool id is local to its own transcript.
    apply_stream_event(streams, "tree", "subagent.start", {**lifecycle, "parent_message_id": "nested-message",
        "delegation": {**started, "agent_id": "nested", "name": "Grace"}})
    pages = [page.to_ws_message() for page in frozen_stream_pages("tree", state)]
    assert [record["delegations"] for page in pages for record in page["tool_states"]] == [[expected]]
    assert [block["record"]["delegations"] for page in pages for block in page["content_blocks"]
        if block["type"] == "tool_call"] == [[expected]]
