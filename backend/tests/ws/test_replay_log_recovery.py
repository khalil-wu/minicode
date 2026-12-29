from __future__ import annotations

import json
import os
from pathlib import Path

from backend.ws.client_command_log import ClientCommandDedupStore, cleanup_stale_client_command_logs
from backend.ws.event_log import WebSocketReplayEventStore, cleanup_stale_replay_logs
from backend.ws.event_outbox import EventOutbox


def test_replay_torn_utf8_tail_uses_degraded_optional_cache_read(tmp_path):
    path = tmp_path / "audit-replay.jsonl"
    first = {"type": "command.result", "event_seq": 4, "conversation_id": "conv_replay", "command": "audit", "message": "kept", "level": "info"}
    raw = (json.dumps(first) + "\n").encode() + b'{"message":"\xe4\xb8'
    path.write_bytes(raw)
    store, events = EventOutbox.load_replay_state(session_id="audit-replay", replay_root=tmp_path, replay_limit=10)
    assert events[0]["message"] == "kept" and events[0]["event_seq"] == 4
    assert store.read_status.degraded and store.read_status.dropped_lines == 1
    assert path.read_bytes() == raw


def test_replay_and_client_command_logs_compact_and_expire(tmp_path: Path) -> None:
    replay_root = tmp_path / "replay"
    replay = WebSocketReplayEventStore(session_id="renderer", root_dir=replay_root)
    replay.append({"conversation_id": "keep", "type": "state"})
    replay.append({"conversation_id": "delete", "type": "state"})
    assert replay.delete_for_conversation("delete") == 1
    assert replay.load(limit=10) == [{"conversation_id": "keep", "type": "state"}]
    stale_path = replay_root / "stale.jsonl"
    stale_path.write_text(json.dumps({"conversation_id": "old"}) + "\n", encoding="utf-8")
    os.utime(stale_path, (80, 80))
    assert cleanup_stale_replay_logs(replay_root, now=100, max_age_seconds=10) == 1

    command_root = tmp_path / "commands"
    commands = ClientCommandDedupStore(session_id="renderer", root_dir=command_root)
    commands.append("one")
    commands.append("one")
    commands.append("two")
    assert commands.load_ids(limit=2) == ["one", "two"]
    assert len(commands.path.read_text(encoding="utf-8").splitlines()) == 2
    old_path = command_root / "old.jsonl"
    old_path.write_text('{"client_command_id":"old"}\n', encoding="utf-8")
    os.utime(old_path, (80, 80))
    assert cleanup_stale_client_command_logs(command_root, now=100, max_age_seconds=10) == 1


def test_client_command_log_preserves_corrupt_lines_and_recovers_partial_id(tmp_path: Path) -> None:
    store = ClientCommandDedupStore(session_id="renderer-corrupt", root_dir=tmp_path)
    store.append("complete")
    store.path.write_text(
        store.path.read_text(encoding="utf-8")
        + '{"client_command_id":"truncated"\n',
        encoding="utf-8",
    )
    before = store.path.read_text(encoding="utf-8")

    assert store.load_ids(limit=10) == ["complete", "truncated"]
    assert store.path.read_text(encoding="utf-8") == before
    assert store.last_load_error == {
        "path": str(store.path),
        "reason": "malformed_json",
        "line": "2",
    }
