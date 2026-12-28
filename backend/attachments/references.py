"""Read transport and transcript references without loading attachment bodies."""
from __future__ import annotations

from typing import Any


class QueueUploadReferenceError(ValueError):
    """Deletion cannot proceed until all recoverable upload references are known."""


def _attachment_id(record: dict[str, Any]) -> Any:
    return (record.get("artifactId") or record.get("artifact_id") or record.get("docId")
            or record.get("doc_id") or record.get("id") or "")


def valid_queue_attachments(records: Any) -> bool:
    """The queue must not silently drop an unreadable reference during cleanup."""
    return isinstance(records, list) and all(
        isinstance(record, dict) and isinstance(aid := _attachment_id(record), str) and aid.strip()
        for record in records
    )


def attachment_ids_from_records(records: Any) -> set[str]:
    """Extract normalized attachment artifact IDs from a sequence of attachment dicts."""
    ids: set[str] = set()
    if not isinstance(records, (list, tuple)):
        return ids
    for record in records:
        if not isinstance(record, dict):
            continue
        aid = str(_attachment_id(record)).strip()
        if aid:
            ids.add(aid)
    return ids
