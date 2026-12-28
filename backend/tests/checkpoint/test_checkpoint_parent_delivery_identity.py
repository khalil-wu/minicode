"""Checkpoint/outbox identity guards for already injected, unsampled mail."""
from __future__ import annotations

import asyncio
from copy import deepcopy
from dataclasses import asdict, replace

import pytest

from backend.agent.checkpoint import context_snapshot_revision, load_latest_run_checkpoint, save_run_checkpoint
from backend.agent.context import ContextBuilder
from backend.agent.mailbox_delivery import delivery_evidence_fingerprint, inject_parent_notifications
from backend.agent.message import AgentEvent
from backend.agent.query_engine import QueryEngine
from backend.agent.query_recovery import prepare_query_recovery
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.agent.turn_kernel import TurnKernel
from backend.config import TokenBudget
from backend.tests.protocol.test_canonical_terminal_transaction import _submission

CONVERSATION = "checkpoint-mail-identity"
BODY = "The same legitimate child result body."


def _new_turn(runtime, session_id):
    state = AgentState(user_message="retain unsampled child mail", conversation_id=CONVERSATION)
    builder = ContextBuilder(conversation_id=CONVERSATION)
    metadata = {}
    run_context = RunContext(agent_runtime=runtime, multi_agent_version="v2")
    kernel = TurnKernel.create(metadata=metadata, state=state, budget=TokenBudget(),
        task_id="", session_id=session_id, emit_event=None, initial_user_message=state.user_message,
        run_context=run_context)
    return state, builder, metadata, run_context, kernel


def _inject(runtime, turn):
    state, builder, metadata, run_context, kernel = turn
    return asyncio.run(inject_parent_notifications(ctx=builder, state=state, metadata=metadata,
        runtime=runtime, run_context=run_context, parent_run_id=kernel.run_record.run_id,
        conversation_id=CONVERSATION))


def _save(runtime, turn, session_id):
    state, builder, _, _, kernel = turn
    assert kernel._save_checkpoint(session_id=session_id, user_message=state.user_message,
        state=state, context_builder=builder, reason="interrupted") == "saved"
    checkpoint = load_latest_run_checkpoint(session_id, runtime.state_root, conversation_id=CONVERSATION)
    assert checkpoint is not None
    assert checkpoint.context_revision == context_snapshot_revision(checkpoint.context_snapshot)
    return checkpoint


def _close_turn(turn):
    turn[-1].complete_run_record("cancelled", terminal_reason="interrupted")


def _source_turn(runtime, count=1):
    turn = _new_turn(runtime, "source-session")
    parent_id = turn[-1].run_record.run_id
    child = runtime.start_subagent(subagent_id="mail-child", parent_run_id=parent_id,
        agent_type="default", agent_path_segment="mail-child",
        resume_config={"source_spawn_version": "v2"}, background=True)
    assert runtime.store_subagent_result(child.subagent_id, status="completed", content=BODY,
        agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch) is not None
    runtime.complete_subagent(child.subagent_id, agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch)
    original, = runtime.list_parent_notifications(parent_run_id=parent_id, conversation_id=CONVERSATION)
    outbox = runtime.parent_outbox(parent_run_id=parent_id, conversation_id=CONVERSATION)
    for index in range(1, count):
        outbox.enqueue(subagent_id=child.subagent_id, session_id="source-session",
            payload=original["payload"], mailbox_epoch=child.mailbox_epoch,
            notification_id=f"new-independent-delivery-{index}", idempotency_key=f"different-event-{index}")
    assert _inject(runtime, turn) == count
    return turn


def _source(runtime, count=1):
    turn = _source_turn(runtime, count)
    checkpoint = _save(runtime, turn, "source-session")
    _close_turn(turn)
    return checkpoint


def _resave(runtime, checkpoint, *, snapshot=None, payload=None, **overrides):
    values = {key: value for key, value in asdict(checkpoint).items() if key in {
        "session_id", "user_message", "iterations", "reply", "messages", "tool_calls",
        "active_skills", "disabled_tools", "loaded_deferred_tools", "stopped_reason",
        "last_mutation_index", "run_id", "conversation_id", "resume_payload", "context_snapshot",
    }}
    if snapshot is not None:
        values["context_snapshot"] = snapshot
    if payload is not None:
        values["resume_payload"] = payload
    values.update(overrides)
    save_run_checkpoint(base_dir=runtime.state_root, **values)
    restored = load_latest_run_checkpoint(values["session_id"], runtime.state_root, conversation_id=CONVERSATION)
    assert restored is not None
    return restored


def _recover(runtime, checkpoint, session_id="recovery-session", metadata_updates=None):
    turn = _new_turn(runtime, session_id)
    state, builder, metadata, _, kernel = turn
    metadata.update({"resume_from_checkpoint": True,
        "resume_checkpoint_run_id": checkpoint.run_id,
        "resume_checkpoint_session_id": checkpoint.session_id, **(metadata_updates or {})})
    result = prepare_query_recovery(session_id=session_id, conversation_id=CONVERSATION,
        metadata=metadata, state=state, context_builder=builder, max_iterations_budget=3,
        current_run_id=kernel.run_record.run_id, agent_runtime=runtime,
        checkpoint_base_dir=runtime.state_root)
    assert result.restored
    return turn


@pytest.fixture
def runtime(tmp_path):
    runtime = AgentRuntime(metrics_file=tmp_path / "runtime/metrics.jsonl",
        swarm_store_dir=tmp_path / "runtime/swarm", enable_lease_heartbeat=False)
    yield runtime
    runtime.close(release_lease=True)


def test_more_than_256_pending_delivery_identities_survive_real_checkpoint_and_recovery(runtime):
    checkpoint = _source(runtime, 257)
    receipts = checkpoint.context_snapshot["parent_notification_deliveries"]
    assert receipts["delivery_count"] == len(receipts["deliveries"]) == 257
    changed = deepcopy(checkpoint.context_snapshot)
    changed["parent_notification_deliveries"]["deliveries"][0]["notification_id"] = "changed-id"
    assert context_snapshot_revision(changed) != checkpoint.context_revision
    turn = _recover(runtime, checkpoint)
    assert len(turn[0].prompt_context["delivered_parent_notification_ids"]) == 257
    assert _inject(runtime, turn) == 0
    assert len(turn[1]._history) == 257
    assert all(item["status"] == "delivered" and item["attempts"] == 1
        and item["acked_at_ms"] is None for item in runtime.list_parent_notifications(conversation_id=CONVERSATION))
    _close_turn(turn)


def test_invalid_registered_owner_path_rejects_receipts_without_breaking_recovery(runtime):
    checkpoint = _source(runtime)
    source_owner = runtime.get_run(checkpoint.run_id)
    runtime._runs[source_owner.run_id] = replace(source_owner, agent_path="invalid//path")
    turn = _recover(runtime, checkpoint)
    assert "delivered_parent_notification_ids" not in turn[0].prompt_context
    assert len(turn[1]._history) == 1
    item, = runtime.list_parent_notifications(conversation_id=CONVERSATION)
    assert item["status"] == "delivered" and item["acked_at_ms"] is None
    _close_turn(turn)


def test_repeated_checkpoint_recovery_retains_ids_without_sampling_or_reinjecting(runtime):
    checkpoint = _source(runtime)
    original_id = checkpoint.context_snapshot["parent_notification_deliveries"]["deliveries"][0]["notification_id"]
    original_boundary = checkpoint.context_snapshot.get("sampled_through_timestamp_ms", 0)
    for index in range(3):
        turn = _recover(runtime, checkpoint, session_id=f"recovery-{index}")
        assert turn[0].prompt_context["delivered_parent_notification_ids"] == [original_id]
        assert turn[1]._sampled_through_timestamp_ms == original_boundary
        assert _inject(runtime, turn) == 0
        assert len(turn[1]._history) == 1
        checkpoint = _save(runtime, turn, f"recovery-{index}")
        _close_turn(turn)
    item, = runtime.list_parent_notifications(conversation_id=CONVERSATION)
    assert item["notification_id"] == original_id and item["attempts"] == 1
    assert item["status"] == "delivered" and item["acked_at_ms"] is None


def test_ambiguous_duplicate_payload_does_not_create_a_false_receipt(runtime):
    turn = _new_turn(runtime, "source-session")
    state, builder, _, _, kernel = turn
    parent_id = kernel.run_record.run_id
    child = runtime.start_subagent(subagent_id="mail-child", parent_run_id=parent_id,
        agent_type="default", agent_path_segment="mail-child",
        resume_config={"source_spawn_version": "v2"}, background=True)
    assert runtime.store_subagent_result(child.subagent_id, status="completed", content=BODY,
        agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch) is not None
    runtime.complete_subagent(child.subagent_id, agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch)
    assert _inject(runtime, turn) == 1
    original = builder._history[-1]
    builder.append_agent_input_messages([{"content": original.content,
        "provider_items": deepcopy(original.provider_items)}])
    assert kernel._save_checkpoint(session_id="source-session", user_message=state.user_message,
        state=state, context_builder=builder, reason="interrupted") == "saved"
    checkpoint = load_latest_run_checkpoint("source-session", runtime.state_root,
        conversation_id=CONVERSATION)
    assert checkpoint is not None
    assert "parent_notification_deliveries" not in checkpoint.context_snapshot
    assert runtime.list_parent_notifications(conversation_id=CONVERSATION)[0]["status"] == "delivered"
    _close_turn(turn)

    recovered = _recover(runtime, checkpoint, session_id="ambiguous-recovery")
    assert "delivered_parent_notification_ids" not in recovered[0].prompt_context
    assert _inject(runtime, recovered) == 1
    assert len(recovered[1]._history) == 3
    item, = runtime.list_parent_notifications(conversation_id=CONVERSATION)
    assert item["attempts"] == 2 and item["status"] == "delivered" and item["acked_at_ms"] is None
    _close_turn(recovered)


def test_duplicate_payload_identity_count_must_match_history_count(runtime):
    source = _source_turn(runtime, 2)
    state, builder, _, _, _ = source
    notification_ids = state.prompt_context["delivered_parent_notification_ids"]
    assert len(notification_ids) == len(set(notification_ids)) == 2
    assert len(set(state.prompt_context["delivered_parent_notification_evidence"].values())) == 1
    assert len(builder._history) == 2
    # Two independently identified notifications share the same canonical
    # payload. Crop the live canonical history before the first kernel save,
    # so the production receipt generator must handle the missing match.
    builder._history = builder._history[:-1]
    checkpoint = _save(runtime, source, "source-session")
    assert state.prompt_context["delivered_parent_notification_ids"] == notification_ids
    assert len(checkpoint.context_snapshot["history"]) == 1
    assert "parent_notification_deliveries" not in checkpoint.context_snapshot
    _close_turn(source)
    turn = _recover(runtime, checkpoint, session_id="missing-history-recovery")
    assert "delivered_parent_notification_ids" not in turn[0].prompt_context
    assert _inject(runtime, turn) == 2
    assert len(turn[1]._history) == 3
    items = runtime.list_parent_notifications(conversation_id=CONVERSATION)
    assert len(items) == 2
    assert all(item["attempts"] == 2 and item["status"] == "delivered"
        and item["acked_at_ms"] is None for item in items)
    _close_turn(turn)


def test_independent_same_payload_notifications_keep_distinct_canonical_membership(runtime):
    source = _source_turn(runtime, 2)
    state, builder, _, _, _ = source
    notification_ids = state.prompt_context["delivered_parent_notification_ids"]
    original_history = deepcopy([message.provider_items for message in builder._history])
    checkpoint = _save(runtime, source, "source-session")
    receipt = checkpoint.context_snapshot["parent_notification_deliveries"]
    assert receipt["delivery_count"] == len(receipt["deliveries"]) == 2
    assert {entry["notification_id"] for entry in receipt["deliveries"]} == set(notification_ids)
    assert len({entry["fingerprint"] for entry in receipt["deliveries"]}) == 1
    assert {entry["message_timestamp_ms"] for entry in receipt["deliveries"]} == {
        message.timestamp_ms for message in builder._history}
    _close_turn(source)
    turn = _recover(runtime, checkpoint)
    assert set(turn[0].prompt_context["delivered_parent_notification_ids"]) == set(notification_ids)
    assert _inject(runtime, turn) == 0
    assert [message.provider_items for message in turn[1]._history] == original_history
    assert all(item["attempts"] == 1 and item["status"] == "delivered"
        and item["acked_at_ms"] is None
        for item in runtime.list_parent_notifications(conversation_id=CONVERSATION))
    _close_turn(turn)


@pytest.mark.parametrize("corruption", [
    "owner-run", "owner-session", "owner-conversation", "unknown-envelope-run",
    "forged-envelope-session", "schema-bool", "cropped-entries", "count-bool",
    "entries-type", "entry-type", "id-type", "id-whitespace", "unknown-id",
    "fingerprint", "sequence-type", "already-sampled", "canonical-absent",
    "canonical-author", "canonical-recipient", "canonical-content", "canonical-type",
])
def test_invalid_receipts_cannot_create_delivery_or_sampling_proof(runtime, corruption):
    checkpoint = _source(runtime)
    snapshot = deepcopy(checkpoint.context_snapshot)
    receipts = snapshot["parent_notification_deliveries"]
    entry = receipts["deliveries"][0]
    overrides = {}
    if corruption == "owner-run":
        receipts["run_id"] = "forged-run"
    elif corruption == "owner-session":
        receipts["session_id"] = "forged-session"
    elif corruption == "owner-conversation":
        receipts["conversation_id"] = "another-conversation"
    elif corruption == "unknown-envelope-run":
        overrides["run_id"] = receipts["run_id"] = "unknown-runtime-owner"
    elif corruption == "forged-envelope-session":
        overrides["session_id"] = receipts["session_id"] = "unknown-runtime-session"
    elif corruption == "schema-bool":
        receipts["schema_version"] = True
    elif corruption == "cropped-entries":
        receipts["deliveries"] = []
    elif corruption == "count-bool":
        receipts["delivery_count"] = True
    elif corruption == "entries-type":
        receipts["deliveries"] = {"0": entry}
    elif corruption == "entry-type":
        receipts["deliveries"] = ["not-a-receipt"]
    elif corruption == "id-type":
        entry["notification_id"] = 123
    elif corruption == "id-whitespace":
        entry["notification_id"] += " "
    elif corruption == "unknown-id":
        entry["notification_id"] = "different-id-is-not-the-same-delivery"
    elif corruption == "fingerprint":
        entry["fingerprint"] = "agent:forged-fingerprint"
    elif corruption == "sequence-type":
        entry["message_timestamp_ms"] = str(entry["message_timestamp_ms"])
    elif corruption == "already-sampled":
        snapshot["sampled_through_timestamp_ms"] = entry["message_timestamp_ms"]
    elif corruption == "canonical-absent":
        snapshot["history"] = []
    else:
        native = snapshot["history"][0]["provider_items"][0]
        field = corruption.removeprefix("canonical-")
        native[field] = ([{"type": "input_text", "text": "forged content"}] if field == "content"
            else "message" if field == "type" else "/root/forged")
        # Even self-consistent forged canonical payload + receipt must match
        # the actual durable outbox and registered author/recipient.
        entry["fingerprint"] = delivery_evidence_fingerprint({"provider_items": [native]})
    checkpoint = _resave(runtime, checkpoint, snapshot=snapshot, **overrides)
    turn = _recover(runtime, checkpoint)
    assert "delivered_parent_notification_ids" not in turn[0].prompt_context
    assert "delivered_parent_notification_evidence" not in turn[0].prompt_context
    assert turn[1]._sampled_through_timestamp_ms == snapshot.get("sampled_through_timestamp_ms", 0)
    item, = runtime.list_parent_notifications(conversation_id=CONVERSATION)
    assert item["status"] == "delivered" and item["acked_at_ms"] is None and item["attempts"] == 1
    _close_turn(turn)


def test_legacy_or_forged_resume_metadata_does_not_infer_delivery_identity(runtime):
    checkpoint = _source(runtime)
    snapshot = deepcopy(checkpoint.context_snapshot)
    receipts = snapshot.pop("parent_notification_deliveries")
    entry = receipts["deliveries"][0]
    payload = {"parent_notification_deliveries": receipts,
        "delivered_parent_notification_ids": [entry["notification_id"]],
        "delivered_parent_notification_evidence": {entry["notification_id"]: entry["fingerprint"]},
        "sampled_through_timestamp_ms": entry["message_timestamp_ms"] + 1000}
    checkpoint = _resave(runtime, checkpoint, snapshot=snapshot, payload=payload)
    turn = _recover(runtime, checkpoint, metadata_updates=payload)
    assert "delivered_parent_notification_ids" not in turn[0].prompt_context
    assert turn[1]._sampled_through_timestamp_ms == snapshot.get("sampled_through_timestamp_ms", 0)
    # This legacy boundary deliberately remains OPEN: absent durable identity,
    # normal outbox replay injects a second copy rather than guessing an ACK.
    assert _inject(runtime, turn) == 1
    assert len(turn[1]._history) == 2
    item, = runtime.list_parent_notifications(conversation_id=CONVERSATION)
    assert item["status"] == "delivered" and item["acked_at_ms"] is None
    _close_turn(turn)


def test_reused_child_epoch_does_not_restore_an_old_incarnation_delivery(runtime):
    checkpoint = _source(runtime)
    parent = runtime.start_run(conversation_id=CONVERSATION, session_id="new-incarnation-session", role="main")
    child = runtime.start_subagent(subagent_id="mail-child", parent_run_id=parent.run_id,
        agent_type="default", agent_path_segment="mail-child",
        resume_config={"source_spawn_version": "v2"}, background=True)
    assert child.mailbox_epoch == 2
    runtime.commit_terminal(parent.run_id, "cancelled", terminal_reason="interrupted")
    turn = _recover(runtime, checkpoint)
    assert "delivered_parent_notification_ids" not in turn[0].prompt_context
    item, = runtime.list_parent_notifications(conversation_id=CONVERSATION)
    assert item["mailbox_epoch"] == 1 and item["status"] == "delivered" and item["acked_at_ms"] is None
    _close_turn(turn)


def _collect_query(runtime, tmp_path, *, metadata):
    async def stopped_before_checkpoint(**_kwargs):
        yield AgentEvent.done(status="cancelled", reason="user_interrupted")

    submission = _submission(tmp_path, runtime=runtime, runner=stopped_before_checkpoint, metadata=metadata)
    submission.runtime.session_id = "terminal-recovery-session"

    async def collect():
        return [event async for event in QueryEngine(runner=stopped_before_checkpoint).submit(submission)]

    return asyncio.run(collect())


def test_forged_recovery_flags_do_not_create_a_checkpoint_for_an_unrestored_query(runtime, tmp_path):
    events = _collect_query(runtime, tmp_path, metadata={
        "conversation_id": CONVERSATION, "_query_engine_recovery_restored": True,
        "checkpoint_restored": True, "checkpoint_origin": {"run_id": "forged-run"},
    })
    done, = [event for event in events if event.type == "done"]
    assert done.data["status"] == "cancelled"
    assert done.data["checkpoint"]["status"] == "none"
    assert load_latest_run_checkpoint("terminal-recovery-session", runtime.state_root, conversation_id=CONVERSATION) is None


def test_recovered_terminal_saves_once_before_runtime_commit_despite_forged_save_metadata(runtime, tmp_path, monkeypatch):
    checkpoint = _source(runtime)
    import backend.agent.turn_kernel as kernel_module

    order = []
    save = kernel_module.save_run_checkpoint
    commit = runtime.commit_terminal

    def record_save(**kwargs):
        order.append("checkpoint")
        return save(**kwargs)

    def record_commit(*args, **kwargs):
        order.append("terminal")
        return commit(*args, **kwargs)

    monkeypatch.setattr(kernel_module, "save_run_checkpoint", record_save)
    monkeypatch.setattr(runtime, "commit_terminal", record_commit)
    events = _collect_query(runtime, tmp_path, metadata={
        "conversation_id": CONVERSATION, "resume_from_checkpoint": True,
        "resume_checkpoint_run_id": checkpoint.run_id, "resume_checkpoint_session_id": checkpoint.session_id,
        "checkpoint_status": "saved", "checkpoint_save_attempted": True,
    })
    assert order == ["checkpoint", "terminal"]
    done, = [event for event in events if event.type == "done"]
    assert done.data["checkpoint"]["status"] == "saved"
    current = runtime.latest_main_run(CONVERSATION)
    saved = load_latest_run_checkpoint(current.session_id, runtime.state_root, conversation_id=CONVERSATION)
    assert saved.run_id == current.run_id != checkpoint.run_id
    assert saved.context_snapshot["history"] == checkpoint.context_snapshot["history"]
    assert saved.context_snapshot["parent_notification_deliveries"]["delivery_count"] == 1


def test_checkpoint_write_failure_is_visible_and_preserves_original_checkpoint(runtime, tmp_path, monkeypatch):
    checkpoint = _source(runtime)
    from backend.agent.checkpoint import get_checkpoint_dir
    import backend.agent.turn_kernel as kernel_module

    original = {path: path.read_bytes() for path in get_checkpoint_dir(checkpoint.session_id, runtime.state_root).glob("*.json")}
    order = []
    commit = runtime.commit_terminal

    def reject_save(**_kwargs):
        order.append("failed-checkpoint")
        raise OSError("isolated fixture persistence rejection")

    def record_commit(*args, **kwargs):
        order.append("terminal")
        return commit(*args, **kwargs)

    monkeypatch.setattr(kernel_module, "save_run_checkpoint", reject_save)
    monkeypatch.setattr(runtime, "commit_terminal", record_commit)
    events = _collect_query(runtime, tmp_path, metadata={
        "conversation_id": CONVERSATION, "resume_from_checkpoint": True,
        "resume_checkpoint_run_id": checkpoint.run_id, "resume_checkpoint_session_id": checkpoint.session_id,
    })
    assert order == ["failed-checkpoint", "terminal"]
    error, = [event for event in events if event.type == "error" and event.data.get("error_code") == "checkpoint.save_failed"]
    assert error.data["recoverable"] is False
    done, = [event for event in events if event.type == "done"]
    assert done.data["checkpoint"]["status"] == "save_failed"
    assert all(path.read_bytes() == raw for path, raw in original.items())
    assert load_latest_run_checkpoint("terminal-recovery-session", runtime.state_root, conversation_id=CONVERSATION) is None
    from backend.services.checkpoint_service import prepare_run_checkpoint_resume

    # Explicit OPEN boundary: the preserved older bytes are not automatically
    # selected while the newest run has no successfully saved checkpoint.
    assert prepare_run_checkpoint_resume(session_id="next-session",
        requested_conversation_id=CONVERSATION, runtime=runtime) is None
