"""Compact oversized execution journals in place.

Earlier journals persisted the whole assistant message and context snapshot
with every partial projection.  Once such a projection carries its commit
receipt and a newer projection exists for the same message, nothing reads that
bulk again: commit replay only consumes projections without receipts, history
and extension state rebuild from the newest snapshot, and delta decoding only
follows the bases it names.  Rewriting those records as stubs keeps every
sequence number, event id and receipt while shrinking the file by orders of
magnitude, so opening the journal stops paying for state that is already
durable in the conversation store.
"""

from __future__ import annotations

from copy import deepcopy
import json
import logging
from pathlib import Path
from typing import Any

from backend.atomic_io import atomic_write_bytes
from backend.conversations.projection_log import apply_value_change

logger = logging.getLogger(__name__)

COMPACT_MIN_BYTES = 4 * 1024 * 1024
# Current projections stay around a couple of kilobytes; the legacy records
# worth rewriting start near 100 KB.  A journal without such lines is left alone
# after a plain byte scan unless it contains compactable v7 delta chains.
BULKY_LINE_BYTES = 64 * 1024
PENDING = "conversation_projection_pending"
COMMITTED = "conversation_projection_committed"
DELTA = "conversation_projection_delta"
BULK_FIELDS = ("assistant_message", "context_snapshot", "context_delta", "context_snapshot_change", "change")


def compact_journal_file(path: Path, *, min_bytes: int = COMPACT_MIN_BYTES) -> int:
    """Stub superseded, committed projections (including v7 delta chains) and return how many records changed.

    The caller holds the journal's locks.  Any irregular record leaves the file
    untouched so the journal's own validation can report it.
    """
    try:
        if path.stat().st_size < min_bytes:
            return 0
        raw = path.read_bytes()
    except OSError:
        return 0
    lines = raw.split(b"\n")
    has_bulky_line = any(len(line) >= BULKY_LINE_BYTES for line in lines)
    has_v7_delta = (
        b'"conversation_projection_delta"' in raw or b'"context_snapshot_change"' in raw
    )
    if not has_bulky_line and not has_v7_delta:
        return 0
    try:
        records = _parse(lines)
        targets, materialized_context, materialized_projection = _plan_compaction(records)
    except ValueError as exc:
        logger.warning("Skipping compaction of %s: %s", path, exc)
        return 0
    if not targets:
        return 0
    stubbed_ids = {str(records[idx][1].get("event_id") or "") for idx in targets}
    output = bytearray()
    for index, (line, data) in enumerate(records):
        changed = False
        if index in targets:
            data = deepcopy(data)
            data["payload"] = _stub(data["payload"], materialized_projection.get(index))
            changed = True
        else:
            payload = data["payload"]
            lifecycle = payload.get("lifecycle")
            if (
                lifecycle == DELTA
                and str(payload.get("base_event_id") or "") in stubbed_ids
                and index in materialized_projection
            ):
                data = deepcopy(data)
                data["payload"] = deepcopy(materialized_projection[index])
                payload = data["payload"]
                changed = True
            change = payload.get("context_snapshot_change")
            if (
                isinstance(change, dict)
                and str(change.get("base_event_id") or "") in stubbed_ids
                and index in materialized_context
            ):
                if not changed:
                    data = deepcopy(data)
                    payload = data["payload"]
                payload.pop("context_snapshot_change", None)
                payload["context_snapshot"] = deepcopy(materialized_context[index])
                changed = True
        if changed:
            line = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        output += line + b"\n"
    atomic_write_bytes(path, bytes(output))
    logger.info(
        "Compacted %d superseded projections in %s (%d -> %d bytes)",
        len(targets), path, len(raw), len(output),
    )
    return len(targets)


def _parse(lines: list[bytes]) -> list[tuple[bytes, dict[str, Any]]]:
    records: list[tuple[bytes, dict[str, Any]]] = []
    seen: set[str] = set()
    owner: str | None = None
    for line in lines:
        if not line.strip():
            continue
        data = json.loads(line)
        if not isinstance(data, dict) or not isinstance(data.get("payload"), dict):
            raise ValueError("record is not an event object")
        event_id = str(data.get("event_id") or "")
        if not event_id or event_id in seen:
            raise ValueError("duplicate or missing event id")
        seen.add(event_id)
        try:
            seq = int(data.get("seq") or 0)
        except (TypeError, ValueError) as exc:
            raise ValueError("invalid sequence") from exc
        if seq != len(records) + 1:
            raise ValueError("sequence is not contiguous")
        agent_id = str(data.get("agent_id") or "")
        if owner is None:
            owner = agent_id
        elif agent_id != owner:
            raise ValueError("mixed journal owners")
        records.append((line, data))
    return records


def _replay_extension_delta(
    snapshot: dict[str, Any],
    records: list[tuple[bytes, dict[str, Any]]],
    start_index: int,
    end_index: int,
    owner: str,
) -> dict[str, Any]:
    from backend.agent.execution_journal import ExecutionJournal, JournalEvent

    updates = [
        JournalEvent.from_dict(records[i][1])
        for i in range(start_index, end_index)
        if records[i][1]["payload"].get("lifecycle") == "extension_state_delta"
        and str(records[i][1]["payload"].get("conversation_id") or "") == owner
    ]
    if not updates:
        return snapshot
    state, cursor, _, _ = ExecutionJournal.replay_extension_state(
        snapshot.get("extension_state", {}),
        cursor=snapshot.get("extension_cursor"),
        events=updates,
    )
    return {**snapshot, "extension_state": state, "extension_cursor": cursor}


def _plan_compaction(
    records: list[tuple[bytes, dict[str, Any]]],
) -> tuple[set[int], dict[int, dict[str, Any]], dict[int, dict[str, Any]]]:
    receipts: set[str] = set()
    latest_pending: dict[tuple[str, str], int] = {}
    latest_snapshot: dict[str, int] = {}
    latest_run_snapshot: dict[tuple[str, str], int] = {}

    context_heads: dict[str, tuple[str, dict[str, Any], int]] = {}
    projection_heads: dict[tuple[str, str], tuple[str, dict[str, Any]]] = {}
    materialized_context: dict[int, dict[str, Any]] = {}
    materialized_projection: dict[int, dict[str, Any]] = {}

    for index, (_, data) in enumerate(records):
        payload = data["payload"]
        lifecycle = payload.get("lifecycle")
        owner = str(payload.get("conversation_id") or "")
        event_id = str(data.get("event_id") or "")
        schema_version = int(data.get("schema_version") or 1)

        # Track context_snapshot / context_snapshot_change chain.
        snap: dict[str, Any] | None = None
        if schema_version >= 7 and isinstance(payload.get("context_snapshot_change"), dict):
            encoded = payload["context_snapshot_change"]
            head = context_heads.get(owner)
            if head is None or head[0] != encoded.get("base_event_id"):
                raise ValueError("context_snapshot_change has no matching base")
            before = _replay_extension_delta(head[1], records, head[2] + 1, index, owner)
            try:
                candidate = apply_value_change(before, encoded["change"])
            except Exception as exc:
                raise ValueError("invalid context_snapshot_change") from exc
            if not isinstance(candidate, dict):
                raise ValueError("context_snapshot_change must produce an object")
            snap = candidate
        elif isinstance(payload.get("context_snapshot"), dict):
            snap = payload["context_snapshot"]

        if snap is not None:
            materialized_context[index] = snap
            context_heads[owner] = (event_id, snap, index)
            latest_snapshot[owner] = index
            latest_run_snapshot[(owner, str(payload.get("run_id") or ""))] = index

        if lifecycle == COMMITTED:
            receipts.add(str(payload.get("pending_event_id") or ""))
        elif lifecycle == PENDING:
            msg_id = _message_id(payload)
            if msg_id:
                latest_pending[(owner, msg_id)] = index
                mat_payload = deepcopy(payload)
                if snap is not None and "context_snapshot_change" in mat_payload:
                    mat_payload.pop("context_snapshot_change", None)
                    mat_payload["context_snapshot"] = deepcopy(snap)
                materialized_projection[index] = mat_payload
                projection_heads[(owner, msg_id)] = (event_id, mat_payload)
        elif lifecycle == DELTA:
            msg_id = str(payload.get("message_id") or "")
            key = (owner, msg_id)
            head = projection_heads.get(key)
            if head is None or head[0] != payload.get("base_event_id"):
                raise ValueError("conversation_projection_delta has no matching base")
            try:
                expanded = apply_value_change(head[1], payload["change"])
            except Exception as exc:
                raise ValueError("invalid conversation_projection_delta") from exc
            if (
                not isinstance(expanded, dict)
                or expanded.get("lifecycle") != PENDING
                or str(expanded.get("conversation_id") or "") != owner
                or _message_id(expanded) != msg_id
            ):
                raise ValueError("conversation_projection_delta changed its owner")
            latest_pending[key] = index
            materialized_projection[index] = expanded
            projection_heads[key] = (event_id, expanded)
            if isinstance(expanded.get("context_snapshot"), dict):
                latest_snapshot[owner] = index
                latest_run_snapshot[(owner, str(expanded.get("run_id") or ""))] = index

    protected = (
        set(latest_pending.values())
        | set(latest_snapshot.values())
        | set(latest_run_snapshot.values())
    )
    targets: set[int] = set()
    for index, (_, data) in enumerate(records):
        payload = data["payload"]
        lifecycle = payload.get("lifecycle")
        if lifecycle not in {PENDING, DELTA} or payload.get("compacted") or index in protected:
            continue
        event_id = str(data.get("event_id") or "")
        msg_id = (
            str(payload.get("message_id") or "")
            if lifecycle == DELTA
            else _message_id(payload)
        )
        if event_id not in receipts or not msg_id:
            continue
        if any(field in payload for field in BULK_FIELDS):
            targets.add(index)
    return targets, materialized_context, materialized_projection


def _superseded_committed_projections(records: list[tuple[bytes, dict[str, Any]]]) -> set[int]:
    targets, _, _ = _plan_compaction(records)
    return targets


def _message_id(payload: dict[str, Any]) -> str:
    message = payload.get("assistant_message")
    return str(message.get("id") or "") if isinstance(message, dict) else ""


def _stub(payload: dict[str, Any], materialized: dict[str, Any] | None = None) -> dict[str, Any]:
    source = materialized if isinstance(materialized, dict) else payload
    msg_id = _message_id(source) or str(payload.get("message_id") or "")
    stub = {key: value for key, value in source.items() if key not in BULK_FIELDS}
    stub["lifecycle"] = PENDING
    stub["assistant_message"] = {"id": msg_id}
    stub["compacted"] = True
    return stub
