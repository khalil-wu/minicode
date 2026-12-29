from __future__ import annotations

from pathlib import Path

from backend.agent.message import UserCommand
from backend.ws.durable_user_queue import DurableUserMessageQueue


def _client_command(command_id: str) -> UserCommand:
    return UserCommand(
        type="user_message",
        data={"client_command_id": command_id, "content": command_id},
    )


def test_durable_queue_merges_two_stale_process_owners(tmp_path: Path) -> None:
    first = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path)
    second = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path)
    first.load()
    second.load()

    assert first.persist_client_command(_client_command("first")) is True
    assert second.persist_client_command(_client_command("second")) is True

    verifier = DurableUserMessageQueue(session_id="shared", root_dir=tmp_path)
    verifier.load()
    assert [
        command.data["client_command_id"]
        for command in verifier.pending_client_commands()
    ] == ["first", "second"]


def test_durable_queue_settles_a_stale_pending_duplicate_atomically(tmp_path: Path) -> None:
    queue = DurableUserMessageQueue(session_id="stale-duplicate", root_dir=tmp_path)
    command = _client_command("already-handled")

    assert queue.persist_client_command(command) is True
    assert queue.discard_pending_client_command("already-handled") is True
    assert queue.pending_client_commands() == []
    assert queue.discard_pending_client_command("already-handled") is False


def test_durable_queue_snapshot_save_preserves_other_conversations(tmp_path: Path) -> None:
    first = DurableUserMessageQueue(session_id="shared-snapshot", root_dir=tmp_path)
    second = DurableUserMessageQueue(session_id="shared-snapshot", root_dir=tmp_path)
    first.load()
    second.load()
    first_command = UserCommand(type="user_message", data={"content": "first"})
    second_command = UserCommand(type="user_message", data={"content": "second"})

    first.save({"conversation-first": [first_command]}, {})
    second.save({"conversation-second": [second_command]}, {})

    verifier = DurableUserMessageQueue(session_id="shared-snapshot", root_dir=tmp_path)
    queues, _inflight = verifier.load()
    assert {
        conversation_id: [command.data["content"] for command in commands]
        for conversation_id, commands in queues.items()
    } == {
        "conversation-first": ["first"],
        "conversation-second": ["second"],
    }

    first.save({}, {})
    after_clear = DurableUserMessageQueue(session_id="shared-snapshot", root_dir=tmp_path)
    queues_after_clear, _ = after_clear.load()
    assert {
        conversation_id: [command.data["content"] for command in commands]
        for conversation_id, commands in queues_after_clear.items()
    } == {"conversation-second": ["second"]}
