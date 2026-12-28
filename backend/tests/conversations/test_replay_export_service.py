from __future__ import annotations

import pytest

from backend.services.replay_service import ReplayExportError, replay_export_payload
from backend.ws.event_log import WebSocketReplayEventStore


def test_replay_export_payload_filters_and_reports_gaps(tmp_path) -> None:
    store = WebSocketReplayEventStore(session_id="session-replay-export", root_dir=tmp_path)
    store.append({
        "type": "agent_message.delta",
        "seq": 1,
        "conversation_id": "conv-a",
        "item_id": "agent-message",
        "delta": "hello",
    })
    store.append({
        "type": "image_chunk",
        "seq": 3,
        "conversation_id": "conv-a",
        "image_data": "data:image/png;base64,AA==",
    })
    store.append({
        "type": "done",
        "seq": 4,
        "conversation_id": "conv-b",
    })

    payload = replay_export_payload(
        session_id="session-replay-export",
        root_dir=tmp_path,
        conversation_id="conv-a",
        after_seq=1,
    )

    assert payload["kind"] == "minicode_ws_replay_export"
    assert payload["schema_version"] == 1
    assert payload["event_count"] == 1
    assert payload["first_seq"] == 3
    assert payload["last_seq"] == 3
    assert payload["current_seq"] == 4
    assert payload["can_replay_without_gap"] is True
    assert payload["sequence_gaps"] == []
    assert payload["type_counts"] == {"image_chunk": 1}
    assert payload["omitted_fields"] == ["image_data"]
    assert payload["events"][0]["image_data_omitted"] is True
    assert "image_data" not in payload["events"][0]


def test_replay_export_payload_rejects_invalid_session_id(tmp_path) -> None:
    with pytest.raises(ReplayExportError):
        replay_export_payload(session_id="../bad", root_dir=tmp_path)


def test_replay_export_is_read_only(tmp_path) -> None:
    """Exporting must never truncate the on-disk log (all three refs are append-only)."""

    store = WebSocketReplayEventStore(session_id="session-read-only", root_dir=tmp_path)
    for seq in range(1, 6):
        store.append({
            "type": "agent_message.delta",
            "seq": seq,
            "conversation_id": "conv-a",
            "delta": "x",
        })

    replay_export_payload(session_id="session-read-only", root_dir=tmp_path, limit=1)

    assert [event["seq"] for event in store.load(limit=100)] == [1, 2, 3, 4, 5]


def test_replay_export_limit_applies_after_conversation_filter(tmp_path) -> None:
    store = WebSocketReplayEventStore(session_id="session-scoped-limit", root_dir=tmp_path)
    for seq in range(1, 9):
        store.append({
            "type": "agent_message.delta",
            "seq": seq,
            "conversation_id": "conv-a" if seq % 2 else "conv-b",
            "delta": "x",
        })

    payload = replay_export_payload(
        session_id="session-scoped-limit",
        root_dir=tmp_path,
        conversation_id="conv-a",
        limit=2,
    )

    assert [event["seq"] for event in payload["events"]] == [5, 7]


def test_replay_export_does_not_treat_transient_wire_seq_gaps_as_data_loss(tmp_path) -> None:
    store = WebSocketReplayEventStore(session_id="session-gap-scope", root_dir=tmp_path)
    store.append({"type": "state", "seq": 1, "conversation_id": "conv-a"})
    store.append({"type": "state", "seq": 3, "conversation_id": "conv-b"})

    payload = replay_export_payload(
        session_id="session-gap-scope",
        root_dir=tmp_path,
        conversation_id="conv-a",
    )

    assert payload["events"][0]["seq"] == 1
    assert payload["can_replay_without_gap"] is True
    assert payload["sequence_gaps"] == []


def test_replay_export_reports_an_explicit_durable_chain_break_across_conversations(tmp_path) -> None:
    store = WebSocketReplayEventStore(session_id="session-explicit-gap", root_dir=tmp_path)
    store.append({
        "type": "state",
        "seq": 1,
        "previous_replay_seq": 0,
        "conversation_id": "conv-a",
    })
    store.append({
        "type": "state",
        "seq": 3,
        "previous_replay_seq": 2,
        "conversation_id": "conv-b",
    })

    payload = replay_export_payload(
        session_id="session-explicit-gap",
        root_dir=tmp_path,
        conversation_id="conv-a",
    )

    assert payload["can_replay_without_gap"] is False
    assert payload["sequence_gaps"] == [{"after": 1, "before": 3, "missing": 1}]


def test_session_storage_key_is_injective_case_safe_and_backwards_compatible() -> None:
    from backend.bootstrap.prepare_rollback import _SESSION_KEY
    from backend.ws.session_key import is_valid_session_storage_key, session_storage_key

    assert session_storage_key("r51-replay-a") == "r51-replay-a"
    assert session_storage_key("shared") == "shared"
    assert session_storage_key("session_0123abcd") == "session_0123abcd"

    candidates = [
        "r51-replay-a",
        "_r51-replay-a_",
        "_r51-replay-a",
        "r51-replay-a_",
        "__r51-replay-a__",
        "R51-REPLAY-A",
        "____",
        "session",
        "__s1_723531",
        "CON",
        "con",
        "",
    ]
    mapped = [session_storage_key(candidate) for candidate in candidates]
    assert len(set(mapped)) == len(candidates)
    assert len({key.lower() for key in mapped}) == len(candidates)
    for key in mapped:
        assert _SESSION_KEY.fullmatch(key) is not None
        assert is_valid_session_storage_key(key)


def test_replay_queue_dedup_and_fork_stores_isolate_colliding_session_ids_across_restart(tmp_path) -> None:
    from backend.agent.message import UserCommand
    from backend.bootstrap.prepare_rollback import prepare_rollback
    from backend.ws.client_command_log import ClientCommandDedupStore
    from backend.ws.durable_user_queue import DurableUserMessageQueue
    from backend.ws.event_log import delete_replay_events_for_conversation
    from backend.ws.fork_registry import ForkRegistry

    replay_root = tmp_path / "data/ws-event-log"
    queue_root = tmp_path / "data/user-message-queue"
    dedup_root = tmp_path / "data/ws-client-commands"
    fork_root = tmp_path / "data/forks"

    sids = ["r51-replay-a", "_r51-replay-a_", "R51-REPLAY-A"]
    replay_stores = {sid: WebSocketReplayEventStore(session_id=sid, root_dir=replay_root) for sid in sids}
    queue_stores = {sid: DurableUserMessageQueue(session_id=sid, root_dir=queue_root) for sid in sids}
    dedup_stores = {sid: ClientCommandDedupStore(session_id=sid, root_dir=dedup_root) for sid in sids}
    fork_stores = {sid: ForkRegistry(session_id=sid, root_dir=fork_root) for sid in sids}

    try:
        assert len({str(store.path).lower() for store in replay_stores.values()}) == len(sids)
        assert len({str(store.path).lower() for store in queue_stores.values()}) == len(sids)
        assert len({str(store._lease_dir).lower() for store in queue_stores.values()}) == len(sids)
        assert len({str(store._cancelled_receipt_dir).lower() for store in queue_stores.values()}) == len(sids)
        assert len({str(store._result_receipt_dir).lower() for store in queue_stores.values()}) == len(sids)
        assert len({str(store.path).lower() for store in dedup_stores.values()}) == len(sids)
        assert len({str(store.path).lower() for store in fork_stores.values()}) == len(sids)

        replay_stores["r51-replay-a"].append({"type": "text", "seq": 1, "conversation_id": "conv-orig", "content": "A"})
        orig_cmd = UserCommand("user_message", {
            "client_command_id": "r51-create-a",
            "conversation_id": "conv-orig",
            "content": "from orig",
            "_client_queue_key": queue_stores["r51-replay-a"].path.stem,
        })
        assert queue_stores["r51-replay-a"].admit_client_command(orig_cmd).status == "accepted"
        assert queue_stores["r51-replay-a"].claim_client_command("r51-create-a") is not None
        assert queue_stores["r51-replay-a"].complete_client_command("r51-create-a")
        dedup_stores["r51-replay-a"].append("r51-create-a", command_type="user_message")
        created_fork = fork_stores["r51-replay-a"].create(
            parent_conversation_id="conv-orig", message_index=0, history_length=1, estimated_tokens=5,
        )

        for other in ("_r51-replay-a_", "R51-REPLAY-A"):
            assert replay_export_payload(session_id=other, root_dir=replay_root)["event_count"] == 0
            assert "r51-create-a" not in dedup_stores[other].load_ids(limit=100)
            assert [r.fork_id for r in fork_stores[other].list(parent_conversation_id="conv-orig")] == []
        assert [r.fork_id for r in fork_stores["r51-replay-a"].list(parent_conversation_id="conv-orig")] == [created_fork.fork_id]

        alias_cmd = UserCommand("user_message", {
            "client_command_id": "r51-create-a",
            "conversation_id": "conv-alias",
            "content": "from alias",
            "_client_queue_key": queue_stores["_r51-replay-a_"].path.stem,
        })
        assert queue_stores["_r51-replay-a_"].admit_client_command(alias_cmd).status == "accepted"
        assert queue_stores["r51-replay-a"].admit_client_command(orig_cmd, accept_new=False).status == "completed"

        replay_stores["_r51-replay-a_"].append({"type": "text", "seq": 1, "conversation_id": "conv-alias", "content": "ALIAS"})
        cancel_cmd = UserCommand("user_message", {
            "client_command_id": "alias-stop-cmd",
            "conversation_id": "conv-alias",
            "content": "stop alias",
            "_client_queue_key": queue_stores["_r51-replay-a_"].path.stem,
        })
        shared_queue = DurableUserMessageQueue(session_id="shared", root_dir=queue_root / "conversations", shared_inputs=True)
        try:
            cancellation = shared_queue.prepare_client_cancellation(
                cancel_cmd, reason="user_interrupted", client_queue_key=queue_stores["_r51-replay-a_"].path.stem,
            )
            shared_queue.cancel_client_command(
                cancel_cmd, reason="user_interrupted", cancellation=cancellation,
            )
        finally:
            shared_queue.close()
    finally:
        for store in queue_stores.values():
            store.close()

    # Rollback preparation recognizes lossless storage keys as valid window origins without cross-contamination.
    rollback_summary = prepare_rollback(tmp_path)
    assert rollback_summary["ok"] is True

    # Simulate cold restart by reading from fresh store instances.
    assert [e["content"] for e in replay_export_payload(session_id="r51-replay-a", root_dir=replay_root)["events"]] == ["A"]
    assert [e["content"] for e in replay_export_payload(session_id="_r51-replay-a_", root_dir=replay_root)["events"]] == ["ALIAS"]
    assert replay_export_payload(session_id="R51-REPLAY-A", root_dir=replay_root)["events"] == []

    # Deletion scans path.stem with storage_key so encoded replay logs are cleaned once without creating ghost files.
    files_before_delete = sorted(p.name for p in replay_root.glob("*.jsonl"))
    removed = delete_replay_events_for_conversation(replay_root, "conv-alias")
    assert removed == 1
    assert sorted(p.name for p in replay_root.glob("*.jsonl")) == files_before_delete
    assert replay_export_payload(session_id="_r51-replay-a_", root_dir=replay_root)["event_count"] == 0
    assert replay_export_payload(session_id="r51-replay-a", root_dir=replay_root)["event_count"] == 1


@pytest.mark.parametrize("bad_session_id", ["..", "a.b", "a:b", "abc", "invalid session", "../bad"])
def test_replay_export_rejects_session_ids_outside_ws_pattern(tmp_path, bad_session_id: str) -> None:
    with pytest.raises(ReplayExportError):
        replay_export_payload(session_id=bad_session_id, root_dir=tmp_path)
