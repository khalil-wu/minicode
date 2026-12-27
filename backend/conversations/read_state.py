"""Durable thread attention receipts, independent of history checkpoints."""
from __future__ import annotations

from copy import deepcopy
from uuid import uuid4

from backend.conversations.public_projection import read_guardian_abort_error


class ReadStateConflict(ValueError):
    def __init__(self, read_state: dict, metadata_revision: int):
        super().__init__("Read state changed; review the current result before marking it again.")
        self.read_state = deepcopy(read_state)
        self.metadata_revision = metadata_revision


def initial_read_state(conversation_id: str, unread: bool = False) -> dict:
    return {"firstUnread": {"type": "threadStart"} if unread else None,
            "revision": f"initial:{conversation_id}"}


def bind_read_receipt(record, receipt: dict | None) -> None:
    record.read_state = (deepcopy(receipt["readState"]) if receipt is not None
                         else initial_read_state(record.id, record.has_unread_turn))
    record.last_published_turn = receipt["lastPublishedTurn"] if receipt is not None else ""
    record.has_unread_turn = record.read_state["firstUnread"] is not None


def stored_read_receipt(record) -> dict | None:
    state = record.read_state
    if not state or state["revision"] == f"initial:{record.id}":
        return None
    return {"readState": deepcopy(state), "lastPublishedTurn": record.last_published_turn}


def mark_read_state(record, unread: bool, *, expected_revision: str) -> None:
    state = record.read_state or initial_read_state(record.id, record.has_unread_turn)
    if state["revision"] != expected_revision:
        raise ReadStateConflict(state, record.revision)
    record.read_state = {"firstUnread": {"type": "threadStart"} if unread else None,
                         "revision": str(uuid4())}
    record.has_unread_turn = unread


def publish_turn_attention(record, message: dict) -> bool:
    from backend.services.turn_notifications import heartbeat_assistant_message

    metadata = message.get("metadata") if isinstance(message, dict) else None
    notification = metadata.get("completion_notification") if isinstance(metadata, dict) else None
    if not isinstance(notification, dict):
        return False
    status = message.get("terminal_status")
    text = str(message.get("content") or "")
    goal = record.goal if isinstance(getattr(record, "goal", None), dict) else {}
    if record.thread_source == "user" and record.conversation_type == "main":
        has_error = (status == "failed" or bool(message.get("failure_message"))
                     or read_guardian_abort_error(message) is not None)
        parsed_hb = heartbeat_assistant_message(text, heartbeat=False) if text.strip() else None
        is_silent_heartbeat = (
            (parsed_hb is not None and parsed_hb.get("decision") == "DONT_NOTIFY")
            or "<decision>DONT_NOTIFY</decision>" in text
        )
        if not has_error and (
            not notification.get("should_mark_unread", False)
            or not text.strip()
            or is_silent_heartbeat
            or goal.get("status") == "active"
        ):
            return False
    elif not notification.get("should_mark_unread", False):
        return False
    turn_id = str(message.get("turn_id") or message["id"])
    if turn_id == record.last_published_turn:
        return False
    previous = record.read_state or initial_read_state(record.id, record.has_unread_turn)
    record.read_state = {"firstUnread": previous["firstUnread"] or {"type": "turn", "turnId": turn_id},
                         "revision": str(uuid4())}
    record.last_published_turn = turn_id
    record.has_unread_turn = True
    return True


def retire_removed_unread_turn(record, retained_transcript: list[dict], *, expected_revision: str) -> None:
    state = record.read_state
    if not state or state["revision"] != expected_revision:
        return
    position = state["firstUnread"]
    if position is None or position["type"] != "turn":
        return
    turn_id = position["turnId"]
    had_turn = any(str(row.get("turn_id") or row.get("id")) == turn_id for row in record.transcript)
    keeps_turn = any(str(row.get("turn_id") or row.get("id")) == turn_id for row in retained_transcript)
    if had_turn and not keeps_turn:
        mark_read_state(record, False, expected_revision=expected_revision)
