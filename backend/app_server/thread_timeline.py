"""Codex thread-store/src/local/thread_history/realtime.rs timeline paging."""
from __future__ import annotations

from bisect import bisect_left
from collections.abc import Mapping
import json
from typing import Any

from .protocol import INVALID_REQUEST, JsonRpcError


_KIND = {"turnStarted": 0, "item": 1, "realtime": 2, "turnCompleted": 3}


def _entry_key(entry: dict[str, Any]) -> tuple[int, int, str]:
    item_id = entry["item"]["id"] if "item" in entry else entry["turnId"]
    return entry["position"], _KIND[entry["type"]], item_id


def _parse_cursor(raw: Any, thread_id: str) -> tuple[int, int, str] | None:
    if raw is None:
        return None
    try:
        cursor = json.loads(raw)
        position, kind, identity = cursor["position"], cursor["kind"], cursor["id"]
        if (type(position) is not int or not 0 <= position < 2**63 or
                type(kind) is not int or not 0 <= kind <= 255 or not isinstance(identity, str) or
                not isinstance(cursor["threadId"], str)):
            raise ValueError
    except (ValueError, KeyError, TypeError, RecursionError) as exc:
        raise JsonRpcError(INVALID_REQUEST, "invalid thread timeline cursor") from exc
    if cursor["threadId"] != thread_id:
        raise JsonRpcError(INVALID_REQUEST, "thread timeline cursor belongs to another thread")
    return position, kind, identity


def page_limit(value: Any) -> int:
    if value is None:
        return 25
    if type(value) is not int or not 0 <= value < 2**32:
        if isinstance(value, bool):
            reason = f"type: boolean `{str(value).lower()}`"
        elif isinstance(value, int):
            reason = f"value: integer `{value}`"
        else:
            reason = "type"
        raise JsonRpcError(INVALID_REQUEST, f"Invalid request: invalid {reason}, expected u32")
    return min(max(value, 1), 100)


def _timeline(record: Any, active_turn_ids: tuple[str, ...]) -> list[dict[str, Any]]:
    from .service import _dynamic_tool_identity_map_from_record, _extract_transcript_turns, _thread_history_start

    start = _thread_history_start(record)
    transcript = record.transcript[start:]
    # MiniCode stores an ordered collection of blocks in one transcript record.
    # Expand the blocks in the same order as the existing item projection. A
    # turn boundary shares the ordinal of its first or last persisted record.
    slots: list[list[dict[str, Any]]] = [[] for _ in transcript]
    ordinary = []
    source_indices = []
    for index, message in enumerate(transcript):
        blocks = message.get("blocks") if isinstance(message, Mapping) else None
        if isinstance(blocks, list):
            for block in blocks:
                if not isinstance(block, Mapping) or block.get("type") != "realtime":
                    continue
                item = block.get("item")
                if isinstance(item, dict) and isinstance(item.get("id"), str):
                    slots[index].append({"type": "realtime", "item": item})
        # A voice transcript segment is already a realtime item. Its user or
        # assistant role must not materialize a second ordinary message.
        if slots[index] and len(slots[index]) == len(blocks):
            continue
        ordinary.append(message)
        source_indices.append(index)

    item_indices: list[int] = []
    turns, entries, groups = _extract_transcript_turns(
        ordinary, active_turn_ids=active_turn_ids, item_indices=item_indices,
        dynamic_tool_identities=_dynamic_tool_identity_map_from_record(record),
    )
    for index, entry in zip(item_indices, entries, strict=True):
        item = entry["item"]
        # The stored v2 payload serializes optional fields explicitly.
        if item.get("type") == "userMessage":
            item.setdefault("clientId", ordinary[index].get("client_user_message_id"))
            for part in item.get("content", []):
                if isinstance(part, dict) and part.get("type") == "text":
                    part.setdefault("text_elements", [])
        elif item.get("type") == "agentMessage":
            for field in ("moderation", "phase", "memoryCitation", "delivery", "questions"):
                item.setdefault(field, None)
        item.setdefault("startedAtMs", entry["startedAtMs"])
        item.setdefault("completedAtMs", entry["completedAtMs"])
        slots[source_indices[index]].append({"type": "item", "turnId": entry["turnId"], "item": item})

    ordinal = {id(msg): source_indices[i] for i, msg in enumerate(ordinary)}
    for turn, messages in zip(turns, groups, strict=True):
        if messages:
            first, last = ordinal[id(messages[0])], ordinal[id(messages[-1])]
        else:
            first = last = len(slots)
            slots.append([])
        fields = {"turnId": turn["id"], "startedAt": turn["startedAt"]}
        slots[first].insert(0, {"type": "turnStarted", **fields})
        if turn["status"] != "inProgress":
            slots[last].append({
                "type": "turnCompleted", **fields,
                "status": turn["status"], "error": turn["error"],
                "completedAt": turn["completedAt"], "durationMs": turn["durationMs"],
            })

    rows = []
    position = start
    for slot in slots:
        seen_item = False
        for row in slot:
            if "item" in row:
                if seen_item:
                    position += 1
                seen_item = True
            rows.append({**row, "position": position})
        position += 1
    return rows


def timeline_page(
    record: Any, *, active_turn_ids: tuple[str, ...], cursor: Any, limit: int,
) -> dict[str, Any]:
    """Select older rows in descending key order and return a chronological page."""
    before = _parse_cursor(cursor, record.id)
    rows = _timeline(record, active_turn_ids)
    end = len(rows)
    if before is not None:
        end = bisect_left(rows, before, key=_entry_key)
    begin = max(0, end - limit)
    page = rows[begin:end]
    next_cursor = None
    if begin:
        position, kind, identity = _entry_key(page[0])
        next_cursor = json.dumps({
            "threadId": record.id, "position": position, "kind": kind, "id": identity,
        }, ensure_ascii=False, separators=(",", ":"))
    active_session = None
    for index in range(begin - 1, -1, -1):
        if rows[index]["type"] == "realtime":
            item = rows[index]["item"]
            if item.get("type") == "realtimeSessionStarted":
                active_session = item.get("realtimeSessionId")
                break
            if item.get("type") == "realtimeSessionClosed":
                break
    return {"data": page, "nextCursor": next_cursor, "activeRealtimeSessionAtPageStart": active_session}
