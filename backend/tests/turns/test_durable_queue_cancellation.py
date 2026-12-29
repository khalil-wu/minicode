from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.agent.message import UserCommand
from backend.tests.support.queued_input import queued_command
from backend.tests.turns.test_turn_interruption_and_queue_pausing import session as session
from backend.ws.command_dispatcher import SessionCommandDispatcher
from backend.ws.durable_user_queue import DurableUserMessageQueue


def _public(data):
    """Payload identity minus the durable queue's own entry id."""
    return {key: value for key, value in data.items() if key != "_queue_entry_id"}


def test_cancelled_originals_are_preserved_without_growing_the_hot_queue(tmp_path):
    queue = DurableUserMessageQueue(session_id='isolated-window', root_dir=tmp_path)
    receipts = {}
    try:
        for index in range(32):
            original = queued_command(index)
            queue.persist_client_command(original)
            receipts[index] = queue.cancel_client_command(original, reason='user_interrupted')
        payload = json.loads(queue.path.read_text(encoding='utf-8'))
        assert payload['client_cancelled'] == {} and payload['client_pending'] == []
        assert queue._client_cancelled == {}
        assert len(list(queue._cancelled_receipt_dir.glob('*.json'))) == 32
    finally:
        queue.close()
    cold = DurableUserMessageQueue(session_id='isolated-window', root_dir=tmp_path)
    try:
        for index, receipt in receipts.items():
            assert cold.cancelled_client_command(f'cancelled-input-{index}') == receipt
            assert receipt['command']['data']['content'] == queued_command(index).data['content']
            assert cold.claim_client_command(f'cancelled-input-{index}') is None
        assert cold.pending_client_commands() == []
    finally:
        cold.close()


def test_legacy_cancelled_map_migrates_before_duplicate_pending_recovery(tmp_path):
    queue = DurableUserMessageQueue(session_id='legacy-window', root_dir=tmp_path)
    original = queued_command()
    queue.persist_client_command(original)
    receipt = queue.cancel_client_command(original, reason='user_interrupted')
    payload = json.loads(queue.path.read_text(encoding='utf-8'))
    payload.update(version=6, client_cancelled={'cancelled-input-0': receipt}, client_pending=[receipt['command']])
    queue._cancelled_receipt_path('cancelled-input-0').unlink()
    queue.path.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
    queue.close()
    cold = DurableUserMessageQueue(session_id='legacy-window', root_dir=tmp_path)
    try:
        assert cold.pending_client_commands() == []
        assert cold.cancelled_client_command('cancelled-input-0') == receipt
        assert json.loads(cold.path.read_text(encoding='utf-8'))['client_cancelled'] == {}
        assert cold.claim_client_command('cancelled-input-0') is None
    finally:
        cold.close()


def test_committed_cancellation_suppresses_replay_when_queue_publish_failed(tmp_path, monkeypatch):
    queue = DurableUserMessageQueue(session_id='crash-window', root_dir=tmp_path)
    original = queued_command()
    queue.persist_client_command(original)
    def full_disk():
        raise OSError('isolated injected full disk at queue publish')
    monkeypatch.setattr(queue, '_write_current_unlocked', full_disk)
    with pytest.raises(OSError, match='full disk'):
        queue.cancel_client_command(original, reason='user_interrupted')
    receipt_bytes = queue._cancelled_receipt_path('cancelled-input-0').read_bytes()
    queue.close()
    cold = DurableUserMessageQueue(session_id='crash-window', root_dir=tmp_path)
    try:
        assert cold.pending_client_commands() == []
        assert cold.claim_client_command('cancelled-input-0') is None
        assert cold.cancelled_client_command('cancelled-input-0')['command']['data']['content'] == original.data['content']
        assert cold._cancelled_receipt_path('cancelled-input-0').read_bytes() == receipt_bytes
    finally:
        cold.close()


def test_cancel_archive_failure_retains_the_original_pending_input(tmp_path, monkeypatch):
    queue = DurableUserMessageQueue(session_id='archive-write-failed', root_dir=tmp_path)
    original = queued_command()
    queue.persist_client_command(original)
    before = queue.path.read_bytes()
    def fail_archive(*args):
        raise OSError('isolated archive write failed')
    monkeypatch.setattr(queue, '_archive_cancelled_receipt_unlocked', fail_archive)
    try:
        with pytest.raises(OSError, match='archive write failed'):
            queue.cancel_client_command(original, reason='user_interrupted')
        assert queue.path.read_bytes() == before
        assert _public(queue.pending_client_commands()[0].data) == _public(original.data)
    finally:
        queue.close()


@pytest.mark.parametrize("lane", ["queues", "inflight", "turn_inputs", "client_pending", "client_inflight"])
def test_shared_stop_intent_suppresses_all_lanes_before_cold_owner_recovery(tmp_path, monkeypatch, lane):
    queue = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path)
    original, fresh = queued_command(), queued_command(1)
    original.data["attachments"] = [{"name": "原始附件.png", "id": "original-attachment"}]
    queued = {"owned-conversation": [original, fresh]} if lane == "queues" else {}
    inflight = {"owned-conversation": original} if lane == "inflight" else {}
    turn_inputs = {"owned-conversation": [original, fresh]} if lane == "turn_inputs" else {}
    queue.save(queued, inflight, turn_inputs=turn_inputs)
    if lane.startswith("client_"):
        queue.persist_client_command(original)
        queue.persist_client_command(fresh)
        if lane == "client_inflight":
            queue.claim_client_command("cancelled-input-0")
    receipt = queue.prepare_client_cancellation(original, reason="user_interrupted")
    receipt["client_queue_key"] = "original-window"
    def fail_publish():
        raise OSError("isolated shared queue publish failed after durable Stop intent")
    monkeypatch.setattr(queue, "_write_current_unlocked", fail_publish)
    with pytest.raises(OSError, match="after durable Stop intent"):
        queue.cancel_client_command(original, reason="user_interrupted", cancellation=receipt)
    archived = queue._cancelled_receipt_path("cancelled-input-0").read_bytes()
    queue.close()
    cold = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path)
    try:
        queues, inflight = cold.load()
        assert "owned-conversation" not in inflight
        assert all(item.data["client_command_id"] != "cancelled-input-0" for items in queues.values() for item in items)
        assert all(item.data["client_command_id"] != "cancelled-input-0" for item in cold.pending_client_commands())
        assert cold.claim_client_command("cancelled-input-0") is None
        assert cold.cancelled_client_command("cancelled-input-0") == receipt
        assert cold._cancelled_receipt_path("cancelled-input-0").read_bytes() == archived
        if lane in {"queues", "turn_inputs"}:
            assert _public(cold.claim_user_message("owned-conversation").data) == _public(fresh.data)
        elif lane.startswith("client_"):
            assert _public(cold.claim_client_command("cancelled-input-1").data) == _public(fresh.data)
        else:
            assert cold.claim_user_message("owned-conversation") is None
    finally:
        cold.close()


def test_stale_save_cannot_reinsert_input_after_stop_and_retains_new_content(tmp_path):
    queue = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path)
    original, fresh = queued_command(), queued_command(1)
    snapshot = {"owned-conversation": [original, fresh]}
    try:
        queue.save(snapshot, {})
        assert _public(queue.claim_user_message("owned-conversation").data) == _public(original.data)
        queue.cancel_client_command(original, reason="user_interrupted")
        assert queue.settle_user_message("owned-conversation", original, succeeded=False)
        queue.save(snapshot, {})
        assert [_public(item.data) for item in queue.pending_user_messages("owned-conversation")] == [_public(fresh.data)]
        assert _public(queue.claim_user_message("owned-conversation").data) == _public(fresh.data)
    finally:
        queue.close()


@pytest.mark.asyncio
async def test_shared_commit_window_mirror_failure_reuses_first_stop_and_prevents_dispatch(session, monkeypatch):
    original = queued_command()
    original.data.update(conversation_id="conv_stop_owner", attachments=[{"id": "owned-original", "name": "保留.png"}])
    client, shared = session.run_manager.durable_client_commands, session.run_manager.durable_queue
    client.persist_client_command(original)
    shared.save({"conv_stop_owner": [original]}, {})
    assert _public(shared.claim_user_message("conv_stop_owner").data) == _public(original.data)
    mirror = client.cancel_client_command
    def fail_mirror(*args, **kwargs):
        raise OSError("isolated window mirror publish failure")
    monkeypatch.setattr(client, "cancel_client_command", fail_mirror)
    with pytest.raises(OSError, match="window mirror"):
        session.command_dispatcher.record_cancelled_user_message(original, reason="user_interrupted")
    authority = shared.cancelled_client_command("cancelled-input-0", client_queue_key=client.path.stem)
    authority_bytes = shared._cancelled_receipt_path("cancelled-input-0", client.path.stem).read_bytes()
    assert client.cancelled_client_command("cancelled-input-0") is None
    assert shared.claim_user_message("conv_stop_owner") is None
    monkeypatch.setattr(client, "cancel_client_command", mirror)
    session.command_dispatcher.record_cancelled_user_message(original, reason="second-Stop-must-not-replace-first")
    assert client.cancelled_client_command("cancelled-input-0") == authority
    assert authority["reason"] == "user_interrupted"
    assert shared._cancelled_receipt_path("cancelled-input-0", client.path.stem).read_bytes() == authority_bytes
    # The actual durable dispatch entry returns the cancelled receipt before
    # permission admission, model startup, or any user command can run.
    async def must_not_dispatch(*args, **kwargs):
        raise AssertionError("Stopped original must never reach command/provider dispatch")
    monkeypatch.setattr(session.command_dispatcher, "_dispatch_client_command", must_not_dispatch)
    await session.command_dispatcher._run_durable_client_command(client_command_id="cancelled-input-0", connection_generation=1)
    assert session.events[-1].type == "command.result"
    assert session.events[-1].data["data"]["cancelled"] is True
    assert session.started == [] and client.pending_client_commands() == []


@pytest.mark.parametrize("source_marked_migrated", [False, True])
def test_legacy_window_stop_migrates_before_shared_stale_dispatch_recovery(tmp_path, source_marked_migrated):
    client = DurableUserMessageQueue(session_id="legacy-window", root_dir=tmp_path)
    shared = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path / "conversations", shared_inputs=True)
    original, fresh = queued_command(), queued_command(1)
    original.data["attachments"] = [{"id": "original", "name": "不能丢.png"}]
    try:
        shared.save({"owned-conversation": [original, fresh]}, {})
        shared.claim_user_message("owned-conversation")
        receipt = client.cancel_client_command(original, reason="user_interrupted")
        if source_marked_migrated:
            payload = json.loads(shared.path.read_text(encoding="utf-8"))
            payload["migrated_sources"] = [client.path.name]
            shared.path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        receipt_bytes = client._cancelled_receipt_path("cancelled-input-0").read_bytes()
    finally:
        client.close()
        shared.close()
    cold_client = DurableUserMessageQueue(session_id="legacy-window", root_dir=tmp_path)
    cold_shared = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path / "conversations", shared_inputs=True)
    try:
        assert cold_client.migrate_user_messages_to(cold_shared) == 0
        assert cold_shared.cancelled_client_command("cancelled-input-0", client_queue_key="legacy-window") == receipt
        assert _public(cold_shared.claim_user_message("owned-conversation").data) == _public(fresh.data)
        assert cold_client._cancelled_receipt_path("cancelled-input-0").read_bytes() == receipt_bytes
        assert cold_shared.settle_user_message("owned-conversation", fresh, succeeded=True)
        assert cold_shared.claim_user_message("owned-conversation") is None
        assert cold_client.migrate_user_messages_to(cold_shared) == 0
        assert cold_shared.cancelled_client_command("cancelled-input-0", client_queue_key="legacy-window") == receipt
    finally:
        cold_client.close()
        cold_shared.close()


def test_manager_upgrade_discovers_legacy_receipt_after_missing_first_queue_publish(tmp_path):
    from types import SimpleNamespace
    from backend.ws.run_manager import SessionRunManager
    base = tmp_path / "data/user-message-queue"
    client = DurableUserMessageQueue(session_id="legacy-window", root_dir=base)
    shared = DurableUserMessageQueue(session_id="shared", root_dir=base / "conversations", shared_inputs=True)
    original, fresh = queued_command(), queued_command(1)
    try:
        shared.save({"owned-conversation": [original, fresh]}, {})
        shared.claim_user_message("owned-conversation")
        receipt = client.cancel_client_command(original, reason="user_interrupted")
        assert not client.path.exists() and client._cancelled_receipt_path("cancelled-input-0").exists()
    finally:
        client.close()
        shared.close()
    manager = SessionRunManager(SimpleNamespace(session_id="new-window",
        conversation_repo=SimpleNamespace(_base_dir=tmp_path / "data/conversations"),
        session_lifecycle=SimpleNamespace(schedule_task_runtime_update=lambda: None)))
    try:
        assert manager.durable_queue.cancelled_client_command("cancelled-input-0", client_queue_key="legacy-window") == receipt
        assert _public(manager.dequeue_user_message("owned-conversation").data) == _public(fresh.data)
    finally:
        manager._unsubscribe_parent_notifications()
        manager.close_durable_queue()


@pytest.mark.parametrize("same_owner,same_body", [(False, False), (False, True), (True, False), (True, True)])
@pytest.mark.asyncio
async def test_two_producers_same_local_id_keep_independent_stop_originals(tmp_path, same_owner, same_body):
    first = DurableUserMessageQueue(session_id="producer-first", root_dir=tmp_path)
    second = DurableUserMessageQueue(session_id="producer-second", root_dir=tmp_path)
    shared = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path / "conversations", shared_inputs=True)
    first_input, second_input = queued_command(), queued_command()
    first_input.data.update(_client_queue_key=first.path.stem, user_message_id="same-local-user", assistant_message_id="same-local-assistant")
    second_input.data.update(_client_queue_key=second.path.stem, user_message_id="same-local-user", assistant_message_id="same-local-assistant")
    if not same_owner:
        second_input.data["conversation_id"] = "another-conversation"
    if not same_body:
        second_input.data["content"] = "另一producer的独立原文\n保留"
    first_dispatcher = SessionCommandDispatcher(SimpleNamespace(session_id=first.path.stem,
        run_manager=SimpleNamespace(durable_client_commands=first, durable_queue=shared)), root_dir=tmp_path / "dedup")
    second_dispatcher = SessionCommandDispatcher(SimpleNamespace(session_id=second.path.stem,
        run_manager=SimpleNamespace(durable_client_commands=second, durable_queue=shared)), root_dir=tmp_path / "dedup")
    try:
        assert first.persist_client_command(first_input) and second.persist_client_command(second_input)
        shared.save({"owned-conversation": [first_input, second_input]} if same_owner else {
            "owned-conversation": [first_input], "another-conversation": [second_input]}, {})
        first_dispatcher.record_cancelled_user_message(first_input, reason="user_interrupted")
        remaining = [item for items in shared.pending_user_message_snapshot().values() for item in items]
        assert [_public(item.data) for item in remaining] == [_public(second_input.data)]
        first_record = await first_dispatcher.cancelled_user_message("cancelled-input-0")
        assert first_record["client_queue_key"] == first.path.stem
        assert first_record["command"]["data"] == {key: value for key, value in first_input.data.items() if not key.startswith("_")}
        assert await second_dispatcher.cancelled_user_message("cancelled-input-0") is None
        assert second.pending_client_commands()[0].data["content"] == second_input.data["content"]
        second_dispatcher.record_cancelled_user_message(second_input, reason="independent-second-Stop")
        second_record = await second_dispatcher.cancelled_user_message("cancelled-input-0")
        assert second_record["client_queue_key"] == second.path.stem
        assert second_record["reason"] == "independent-second-Stop" and first_record["reason"] == "user_interrupted"
        assert shared._cancelled_receipt_path("cancelled-input-0", first.path.stem) != shared._cancelled_receipt_path("cancelled-input-0", second.path.stem)
        assert shared.pending_user_message_snapshot() == {}
        assert first.cancelled_client_command("cancelled-input-0") == first_record
        assert second.cancelled_client_command("cancelled-input-0") == second_record
    finally:
        first.close()
        second.close()
        shared.close()
    cold = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path / "conversations", shared_inputs=True)
    try:
        assert cold.cancelled_client_command("cancelled-input-0", client_queue_key="producer-first") == first_record
        assert cold.cancelled_client_command("cancelled-input-0", client_queue_key="producer-second") == second_record
        assert cold.pending_user_message_snapshot() == {}
    finally:
        cold.close()


@pytest.mark.asyncio
async def test_foreign_origin_queued_stop_does_not_capture_current_window_same_id(session):
    client, shared = session.run_manager.durable_client_commands, session.run_manager.durable_queue
    current, older = queued_command(), queued_command()
    current.data.update(conversation_id="conv_stop_owner", content="当前窗口同id的独立新输入")
    older.data.update(conversation_id="conv_stop_owner", content="旧窗口正在调度的原文", _client_queue_key="closed-old-window")
    client.persist_client_command(current)
    shared.save({"conv_stop_owner": [older]}, {})
    session.command_dispatcher.record_cancelled_user_message(older, reason="user_interrupted")
    record = shared.cancelled_client_command("cancelled-input-0", client_queue_key="closed-old-window")
    assert record["command"]["data"]["content"] == older.data["content"]
    assert client.cancelled_client_command("cancelled-input-0") is None
    assert _public(client.pending_client_commands()[0].data) == _public(current.data)
    assert await session.command_dispatcher.cancelled_user_message("cancelled-input-0") is None
    await session.command_dispatcher.emit_cancelled_user_message(older)
    assert session.events[-1].data["data"]["cancelled"] is True


def test_ambiguous_legacy_same_id_owner_body_without_origin_is_preserved(tmp_path):
    source = DurableUserMessageQueue(session_id="old-window", root_dir=tmp_path)
    shared = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path / "conversations", shared_inputs=True)
    first, second = queued_command(), queued_command()
    try:
        shared.path.parent.mkdir(parents=True, exist_ok=True)
        shared.path.write_text(json.dumps({"version": 6, "queues": {"owned-conversation": [
            {"type": first.type, "data": first.data}, {"type": second.type, "data": second.data}]},
            "inflight": {}, "turn_inputs": {}, "client_pending": [], "client_inflight": {}, "ownership": {}}), encoding="utf-8")
        receipt = source.prepare_client_cancellation(first, reason="user_interrupted")
        before = shared.path.read_bytes()
        with pytest.raises(ValueError, match="ambiguous original windows"):
            shared.cancel_client_command(first, reason="user_interrupted", cancellation=receipt)
        assert shared.path.read_bytes() == before
        assert not shared._cancelled_receipt_path("cancelled-input-0", source.path.stem).exists()
        assert len(json.loads(shared.path.read_text(encoding="utf-8"))["queues"]["owned-conversation"]) == 2
    finally:
        source.close()
        shared.close()


@pytest.mark.asyncio
async def test_ws_forged_producer_scope_is_overwritten_and_cold_client_claim_rebinds(session, monkeypatch):
    original = queued_command()
    original.data.update(conversation_id="conv_stop_owner", _client_queue_key="forged-other-window", _legacy_user_message_identity=True, _queued_user_message_dispatch=True)
    shared = session.run_manager.durable_queue
    other_record = {"command": {"type": original.type, "data": {key: value for key, value in original.data.items() if not key.startswith("_")}},
        "reason": "other-window-Stop", "cancelled_at": 1.0, "client_queue_key": "forged-other-window"}
    shared.cancel_client_command(original, reason=other_record["reason"], cancellation=other_record)
    acknowledgements, scheduled, dispatched = [], [], []
    receives = 0
    async def receive():
        nonlocal receives
        receives += 1
        if receives == 1:
            return json.dumps({"type": original.type, **original.data}, ensure_ascii=False)
        session.is_connected = False
        return "{}"
    async def send(payload, **kwargs):
        acknowledgements.append(payload)
    async def dispatch(command, **kwargs):
        dispatched.append(dict(command.data))
        return True
    session.is_connected = True
    session.ws = SimpleNamespace(receive_text=receive)
    session.send_payload = send
    monkeypatch.setattr(session.command_dispatcher, "_schedule_durable_client_command",
        lambda command_id, generation, *, command_type, **_kwargs: scheduled.append((command_id, command_type)))
    monkeypatch.setattr(session.command_dispatcher, "_handle_command", dispatch)
    await session.command_dispatcher.run(1)
    assert scheduled == [("cancelled-input-0", "user_message")]
    assert acknowledgements[0].get("duplicate") is None
    await session.command_dispatcher._run_durable_client_command(client_command_id="cancelled-input-0", connection_generation=1)
    assert dispatched[0]["_client_queue_key"] == session.run_manager.durable_client_commands.path.stem
    assert "_legacy_user_message_identity" not in dispatched[0]
    assert "_queued_user_message_dispatch" not in dispatched[0]
    assert dispatched[0]["content"] == original.data["content"]
    assert session.started == []


@pytest.mark.asyncio
async def test_raw_transient_input_cannot_claim_internal_queue_dispatch_identity(session, monkeypatch):
    raw = {"type": "user_message", "conversation_id": "conv_stop_owner", "content": "保留正文",
        "_client_queue_key": "forged-other-window", "_legacy_user_message_identity": True,
        "_queued_user_message_dispatch": True}
    receives, captured = 0, []
    async def receive():
        nonlocal receives
        receives += 1
        if receives == 1:
            return json.dumps(raw, ensure_ascii=False)
        session.is_connected = False
        return "{}"
    session.is_connected = True
    session.ws = SimpleNamespace(receive_text=receive)
    monkeypatch.setattr(session.command_dispatcher, "_schedule_transient_client_command",
        lambda command, generation: captured.append(dict(command.data)))
    await session.command_dispatcher.run(1)
    # Forged internal fields are dropped; the dispatcher stamps its own selection revisions.
    assert captured == [{**{key: value for key, value in raw.items() if key != "type" and not key.startswith("_")},
                         "_permission_mode_selection_revision": 0, "_workspace_binding_selection_revision": 0}]
    assert session.started == []


def test_window_legacy_receipt_without_origin_keeps_original_bytes_on_shared_migration(tmp_path):
    client = DurableUserMessageQueue(session_id="legacy-window", root_dir=tmp_path)
    shared = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path / "conversations", shared_inputs=True)
    original = queued_command()
    try:
        receipt = client.cancel_client_command(original, reason="user_interrupted")
        receipt.pop("client_queue_key")
        archive = client._cancelled_receipt_path("cancelled-input-0")
        archive.write_text(json.dumps(receipt, ensure_ascii=False), encoding="utf-8")
        before = archive.read_bytes()
        assert client.migrate_user_messages_to(shared) == 0
        stored = shared.cancelled_client_command("cancelled-input-0", client_queue_key="legacy-window")
        assert stored == {**receipt, "client_queue_key": "legacy-window"}
        assert archive.read_bytes() == before
        assert client.cancelled_client_command("cancelled-input-0") == receipt
    finally:
        client.close()
        shared.close()


@pytest.mark.parametrize("inflight", [False, True])
def test_schema6_missing_message_identity_marker_survives_cold_queue_rewrites(tmp_path, inflight):
    queue = DurableUserMessageQueue(session_id="old-reader", root_dir=tmp_path)
    original = queued_command()
    try:
        queue.persist_client_command(original)
        if inflight:
            queue.claim_client_command("cancelled-input-0")
        payload = json.loads(queue.path.read_text(encoding="utf-8"))
        payload["version"] = 6
        queue.path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    finally:
        queue.close()
    cold = DurableUserMessageQueue(session_id="old-reader", root_dir=tmp_path)
    try:
        loaded = cold.claim_client_command("cancelled-input-0")
        assert loaded.data["_legacy_user_message_identity"] is True
        assert loaded.data["content"] == original.data["content"]
        assert cold.release_client_command("cancelled-input-0")
        rewritten = json.loads(cold.path.read_text(encoding="utf-8"))
        assert rewritten["version"] == 8
        assert rewritten["client_pending"][0]["data"]["_legacy_user_message_identity"] is True
    finally:
        cold.close()
    again = DurableUserMessageQueue(session_id="old-reader", root_dir=tmp_path)
    try:
        assert again.claim_client_command("cancelled-input-0").data["_legacy_user_message_identity"] is True
    finally:
        again.close()


def test_legacy_scope_candidates_use_saved_transport_and_transcript_fields():
    original = queued_command()
    original.data.update(user_message_id="one-user", assistant_message_id="one-assistant", window_owner_id="owner-first")
    same = UserCommand(type=original.type, data=dict(original.data))
    other = UserCommand(type=original.type, data={**original.data, "window_owner_id": "owner-second"})
    assert DurableUserMessageQueue.legacy_input_origins(original, candidates=[("first", same), ("first", same), ("second", other)]) == {"first"}
    assert DurableUserMessageQueue.legacy_input_origins(original, candidates=[("first", same), ("second", same)]) == {"first", "second"}


def test_one_stop_receipt_does_not_guess_between_two_legacy_accepted_producers(tmp_path):
    first = DurableUserMessageQueue(session_id="producer-first", root_dir=tmp_path)
    second = DurableUserMessageQueue(session_id="producer-second", root_dir=tmp_path)
    shared = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path / "conversations", shared_inputs=True)
    original = queued_command()
    try:
        first.persist_client_command(original)
        second.persist_client_command(original)
        receipt = first.cancel_client_command(original, reason="user_interrupted")
        shared.path.parent.mkdir(parents=True, exist_ok=True)
        # One unscoped old shared command alone is still ambiguous: the second
        # physical window accepted the same input and has no Stop receipt.
        payload = {"version": 6, "queues": {"owned-conversation": [receipt["command"]]},
            "inflight": {}, "turn_inputs": {}, "client_pending": [], "client_inflight": {}, "ownership": {}}
        shared.path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        before = shared.path.read_bytes()
        with pytest.raises(ValueError, match="ambiguous original windows"):
            first.migrate_user_messages_to(shared)
        assert shared.path.read_bytes() == before
        assert not shared._cancelled_receipt_path("cancelled-input-0", first.path.stem).exists()
        assert _public(second.pending_client_commands()[0].data) == _public(original.data)
    finally:
        first.close()
        second.close()
        shared.close()


def test_one_legacy_input_mirrored_across_lanes_uses_one_proven_origin(tmp_path):
    client = DurableUserMessageQueue(session_id="one-proven-window", root_dir=tmp_path)
    shared = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path / "conversations", shared_inputs=True)
    original, fresh = queued_command(), queued_command(1)
    try:
        client.persist_client_command(original)
        client.persist_client_command(fresh)
        receipt = client.cancel_client_command(original, reason="user_interrupted")
        fresh_payload = {"type": fresh.type, "data": fresh.data}
        payload = {"version": 6, "queues": {"owned-conversation": [receipt["command"], fresh_payload]},
            "inflight": {"owned-conversation": receipt["command"]},
            "turn_inputs": {"owned-conversation": [receipt["command"]]},
            "client_pending": [], "client_inflight": {}, "ownership": {}}
        shared.path.parent.mkdir(parents=True, exist_ok=True)
        shared.path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        assert client.migrate_user_messages_to(shared) == 0
        pending = shared.pending_user_messages("owned-conversation")
        assert len(pending) == 1 and pending[0].data["client_command_id"] == "cancelled-input-1"
        assert pending[0].data["_client_queue_key"] == client.path.stem
        assert shared.claim_user_message("owned-conversation").data["content"] == fresh.data["content"]
    finally:
        client.close()
        shared.close()


def test_malformed_legacy_cancellation_preserves_original_bytes_with_error_evidence(tmp_path):
    queue = DurableUserMessageQueue(session_id='invalid-receipt', root_dir=tmp_path)
    original = queued_command()
    queue.persist_client_command(original)
    payload = json.loads(queue.path.read_text(encoding='utf-8'))
    payload['client_cancelled'] = ['wrong-shape']
    malformed = json.dumps(payload, ensure_ascii=False).encode('utf-8')
    queue.path.write_bytes(malformed)
    try:
        queue.load()
        assert queue.load_error['reason'] == 'unexpected_payload'
        assert Path(queue.load_error['quarantined_to']).read_bytes() == malformed
    finally:
        queue.close()


@pytest.mark.asyncio
async def test_queue_owner_lease_is_process_owned_across_worker_threads(tmp_path):
    queue = DurableUserMessageQueue(session_id="worker-owned-queue", root_dir=tmp_path)
    original = queued_command()
    try:
        assert await asyncio.to_thread(queue.persist_client_command, original)
        receipt = await asyncio.to_thread(queue.cancel_client_command, original, reason="user_interrupted")
        assert queue.cancelled_client_command("cancelled-input-0") == receipt
        await asyncio.to_thread(queue.close)
        with pytest.raises(RuntimeError, match="lease is closed"):
            queue.pending_client_commands()
    finally:
        queue.close()
    cold = DurableUserMessageQueue(session_id="worker-owned-queue", root_dir=tmp_path)
    try:
        assert await asyncio.to_thread(cold.cancelled_client_command, "cancelled-input-0") == receipt
        assert cold.pending_client_commands() == []
    finally:
        cold.close()
