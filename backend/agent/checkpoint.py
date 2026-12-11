"""
Agent Loop Checkpoint System

Minimal checkpoint/resume for long-running tasks that fail mid-way
(timeout, network, interrupt). Desktop/runtime state is stored below
``MINICODE_STATE_ROOT`` when configured and otherwise below
``~/.minicode/data/agent-runtime``.

Only stores serializable state: messages, tool_calls, iterations,
disabled_tools, loaded_deferred_tools, active_skills. Complex runtime objects (workspace_context,
terminal_manager, permission_context) are NOT checkpointed — they must be
re-provided when resuming.

Usage:
  - TurnKernel saves stopped turns and explicitly retained idle turns.
  - QueryEngine restores a checkpoint when resume_from_checkpoint is requested.
  - ExecutionJournal owns the incremental facts recorded during execution.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import threading
import time
import weakref
from contextlib import contextmanager
from dataclasses import dataclass, field, fields, is_dataclass
from itertools import islice
from pathlib import Path
from typing import Any

from filelock import FileLock

from backend.atomic_io import atomic_write_text, canonical_file_path_key

logger = logging.getLogger(__name__)


class CheckpointError(RuntimeError):
    """Base error for durable run-checkpoint operations."""


class CheckpointCorruptionError(CheckpointError):
    """Raised when checkpoint bytes cannot be trusted for recovery."""


CHECKPOINT_SCHEMA_VERSION = 10
# v10 stores history only in context_snapshot; the reader derives messages.
# v5 adds command_id/output_cursor to tool records. v4 records remain readable
# through ToolCallRecord defaults; older readers must reject the new envelope.
# The context payload has its own schema so the checkpoint envelope can evolve
# independently from ContextBuilder's internal implementation. Both supported
# envelope versions require a complete context snapshot and revision.
CONTEXT_SNAPSHOT_SCHEMA_VERSION = 4
MAX_RETAINED_CHECKPOINTS = 12
MAX_STORAGE_ID_LENGTH = 128
MAX_CHECKPOINT_HISTORY_MESSAGES = 160
MAX_CHECKPOINT_TOOL_CALLS = 200
MAX_CHECKPOINT_TEXT_CHARS = 32 * 1024
MAX_CHECKPOINT_COLLECTION_ITEMS = 256
MAX_CHECKPOINT_NESTING = 8
# Bound auxiliary diagnostics and legacy message-only checkpoints. Canonical
# model context is already owned by compaction and must survive resume intact.
MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024
_STORAGE_ID_RE = re.compile(r"^[A-Za-z0-9_.@-]+$")
_WINDOWS_RESERVED_NAMES = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{index}" for index in range(1, 10)),
    *(f"LPT{index}" for index in range(1, 10)),
}

class _CheckpointLock:
    """Weak-referenceable wrapper around threading.RLock for session lock cleanup."""

    __slots__ = ("_lock", "__weakref__")

    def __init__(self) -> None:
        self._lock = threading.RLock()

    def __enter__(self) -> None:
        self._lock.acquire()

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self._lock.release()


_CHECKPOINT_THREAD_LOCK_GUARD = threading.Lock()
_CHECKPOINT_THREAD_LOCKS: weakref.WeakValueDictionary[str, _CheckpointLock] = weakref.WeakValueDictionary()


@contextmanager
def _checkpoint_write_lock(checkpoint_dir: Path):
    """Serialize sequence allocation and publication for one session.

    Keep the lock file alongside the session directory (in its parent) rather
    than inside ``checkpoint_dir`` so ``checkpoint_dir.rmdir()`` succeeds cleanly
    when all checkpoints for a session are cleared.
    """

    key = canonical_file_path_key(checkpoint_dir)
    with _CHECKPOINT_THREAD_LOCK_GUARD:
        thread_lock = _CHECKPOINT_THREAD_LOCKS.get(key)
        if thread_lock is None:
            thread_lock = _CheckpointLock()
            _CHECKPOINT_THREAD_LOCKS[key] = thread_lock
    checkpoint_dir.parent.mkdir(parents=True, exist_ok=True)
    lock_path = checkpoint_dir.parent / f".{checkpoint_dir.name}.checkpoints.lock"
    with thread_lock:
        with FileLock(str(lock_path), timeout=60):
            yield


def _bounded_checkpoint_text(value: str) -> str:
    if len(value) <= MAX_CHECKPOINT_TEXT_CHARS:
        return value
    head = MAX_CHECKPOINT_TEXT_CHARS * 3 // 4
    tail = MAX_CHECKPOINT_TEXT_CHARS - head
    return f"{value[:head]}\n...[checkpoint text truncated]...\n{value[-tail:]}"


@dataclass
class _CheckpointByteBudget:
    remaining: int

    def reserve(self, value: Any) -> bool:
        # Measure by streaming. A value far larger than the budget must be
        # rejected without ever materializing its full JSON encoding: the
        # measurement itself would otherwise be the thing that runs out of
        # memory, before any bound could be applied.
        encoder = json.JSONEncoder(ensure_ascii=False, separators=(",", ":"))
        encoded_size = 0
        for chunk in encoder.iterencode(value):
            encoded_size += len(chunk.encode("utf-8"))
            if encoded_size > self.remaining:
                return False
        return self.reserve_bytes(encoded_size)

    def reserve_bytes(self, size: int) -> bool:
        if size < 0 or size > self.remaining:
            return False
        self.remaining -= size
        return True


_CHECKPOINT_OMITTED = object()
# Identity and control fields are small and are what makes a checkpoint
# findable and resumable, so they claim the byte budget before the bulky
# history and tool records.
_CHECKPOINT_DYNAMIC_FIELDS = (
    "session_id",
    "run_id",
    "conversation_id",
    "stopped_reason",
    "resume_payload",
    "active_skills",
    "disabled_tools",
    "loaded_deferred_tools",
    "user_message",
    "reply",
    "context_snapshot",
    "messages",
    "tool_calls",
)


def _budgeted_checkpoint_text(value: str, budget: _CheckpointByteBudget) -> Any:
    candidate = _bounded_checkpoint_text(value)
    if budget.reserve(candidate):
        return candidate

    marker = "...[checkpoint text truncated]..."
    if not budget.reserve(marker):
        return _CHECKPOINT_OMITTED

    # Reclaim the marker reservation while finding the longest UTF-8 prefix
    # that fits beside it. The candidate is already bounded by the per-value
    # text contract, so this search never materializes the original huge text.
    marker_size = len(json.dumps(marker, ensure_ascii=False).encode("utf-8"))
    budget.remaining += marker_size
    low = 0
    high = len(candidate)
    best = marker
    while low <= high:
        midpoint = (low + high) // 2
        proposed = candidate[:midpoint] + marker
        proposed_size = len(json.dumps(proposed, ensure_ascii=False).encode("utf-8"))
        if proposed_size <= budget.remaining:
            best = proposed
            low = midpoint + 1
        else:
            high = midpoint - 1
    if not budget.reserve(best):
        return _CHECKPOINT_OMITTED
    return best


def _bounded_checkpoint_value(
    value: Any,
    *,
    depth: int = 0,
    budget: _CheckpointByteBudget | None = None,
) -> Any:
    if budget is None:
        budget = _CheckpointByteBudget(MAX_CHECKPOINT_BYTES)
    if depth >= MAX_CHECKPOINT_NESTING:
        marker = "[checkpoint value omitted: nesting limit]"
        return marker if budget.reserve(marker) else _CHECKPOINT_OMITTED
    if isinstance(value, str):
        return _budgeted_checkpoint_text(value, budget)
    if is_dataclass(value) and not isinstance(value, type):
        value = {field.name: getattr(value, field.name) for field in fields(value)}
    if isinstance(value, (list, tuple)):
        if not budget.reserve_bytes(2):
            return _CHECKPOINT_OMITTED
        bounded_reversed: list[Any] = []
        for item in reversed(value[-MAX_CHECKPOINT_COLLECTION_ITEMS:]):
            before_item = budget.remaining
            if bounded_reversed and not budget.reserve_bytes(1):
                break
            bounded = _bounded_checkpoint_value(item, depth=depth + 1, budget=budget)
            if bounded is _CHECKPOINT_OMITTED:
                budget.remaining = before_item
                break
            bounded_reversed.append(bounded)
        bounded_reversed.reverse()
        return bounded_reversed
    if isinstance(value, dict):
        # A record is kept whole or not at all: a dict missing some of its keys
        # (a tool call without its name) cannot be restored.
        before_dict = budget.remaining
        if not budget.reserve_bytes(2):
            return _CHECKPOINT_OMITTED
        bounded_reversed: list[tuple[str, Any]] = []
        for key, item in islice(reversed(value.items()), MAX_CHECKPOINT_COLLECTION_ITEMS):
            key_text = str(key)
            key_size = len(json.dumps(key_text, ensure_ascii=False).encode("utf-8")) + 1
            separator_size = 1 if bounded_reversed else 0
            if not budget.reserve_bytes(key_size + separator_size):
                budget.remaining = before_dict
                return _CHECKPOINT_OMITTED
            bounded = _bounded_checkpoint_value(item, depth=depth + 1, budget=budget)
            if bounded is _CHECKPOINT_OMITTED:
                budget.remaining = before_dict
                return _CHECKPOINT_OMITTED
            bounded_reversed.append((key_text, bounded))
        bounded_reversed.reverse()
        return dict(bounded_reversed)
    if value is None or isinstance(value, (bool, int, float)):
        return value if budget.reserve(value) else _CHECKPOINT_OMITTED
    return _budgeted_checkpoint_text(str(value), budget)


def _fit_checkpoint_payload(
    payload: dict[str, Any],
    *,
    authoritative_snapshot: bool = True,
) -> dict[str, Any]:
    """Bound auxiliary data without truncating canonical model context.

    ``authoritative_snapshot`` marks a caller-supplied context snapshot: that
    structure is the provider replay authority and is stored whole, separately
    from the diagnostic byte budget. Like Codex's replacement_history, only
    context compaction may replace it with a shorter representation.
    A snapshot synthesized here from ``messages`` carries no such authority and
    is bounded by the same rules as the ``messages`` field itself.
    """
    fitted = dict(payload)
    original_dynamic = {field: fitted.get(field) for field in _CHECKPOINT_DYNAMIC_FIELDS}
    for field in _CHECKPOINT_DYNAMIC_FIELDS:
        value = original_dynamic[field]
        fitted[field] = [] if isinstance(value, (list, tuple, set)) else ({} if isinstance(value, dict) else "")
    if not authoritative_snapshot:
        raw_snap = original_dynamic.get("context_snapshot")
        try:
            snap_ver = int(
                raw_snap.get("context_schema_version", CONTEXT_SNAPSHOT_SCHEMA_VERSION)
                if isinstance(raw_snap, dict)
                else CONTEXT_SNAPSHOT_SCHEMA_VERSION
            )
        except (TypeError, ValueError):
            snap_ver = CONTEXT_SNAPSHOT_SCHEMA_VERSION
        # Reserve the minimal valid fallback snapshot shape up front so the
        # post-fit degraded-snapshot guard in save_checkpoint never pushes the
        # serialized file over MAX_CHECKPOINT_BYTES.
        fitted["context_snapshot"] = {
            "history": [],
            "context_schema_version": snap_ver,
            "context_revision": "0" * 64,
        }

    # The final checksum is always a 64-character SHA-256 hex digest. Reserving
    # its exact wire shape here makes the limit authoritative after replacement.
    fitted["checksum"] = "0" * 64
    fixed_size = len(json.dumps(fitted, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    budget = _CheckpointByteBudget(max(0, MAX_CHECKPOINT_BYTES - fixed_size))

    for field in _CHECKPOINT_DYNAMIC_FIELDS:
        value = original_dynamic[field]
        if field == "messages" and isinstance(value, (list, tuple)):
            value = value[-MAX_CHECKPOINT_HISTORY_MESSAGES:]
        elif field == "tool_calls" and isinstance(value, (list, tuple)):
            value = value[-MAX_CHECKPOINT_TOOL_CALLS:]
        elif isinstance(value, set):
            value = sorted(value, key=str)
        if field == "context_snapshot" and authoritative_snapshot:
            continue
        bounded = _bounded_checkpoint_value(value, budget=budget)
        if bounded is not _CHECKPOINT_OMITTED:
            if field == "context_snapshot" and not authoritative_snapshot:
                if isinstance(bounded, dict) and isinstance(bounded.get("history"), list):
                    fitted[field] = bounded
            else:
                fitted[field] = bounded

    encoded = json.dumps(fitted, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(encoded) <= MAX_CHECKPOINT_BYTES:
        if authoritative_snapshot:
            fitted["context_snapshot"] = original_dynamic["context_snapshot"]
        return fitted

    # Conservative accounting above should make this unreachable. A context
    # snapshot that reaches this branch must never be replaced by a schema-
    # valid-looking empty object, because that would publish a false replay
    # boundary.
    if isinstance(original_dynamic.get("context_snapshot"), dict) and original_dynamic["context_snapshot"]:
        raise ValueError("authoritative context snapshot exceeds checkpoint byte budget")

    # Keep a schema-valid minimal payload as the final invariant for malformed
    # direct callers with pathological non-context metadata.
    for field in (
        "resume_payload",
        "context_snapshot",
        "messages",
        "tool_calls",
        "active_skills",
        "disabled_tools",
        "loaded_deferred_tools",
    ):
        fitted[field] = (
            {}
            if field in {"resume_payload", "context_snapshot"}
            else []
        )
    fitted["user_message"] = "[checkpoint content omitted: size limit]"
    fitted["reply"] = ""
    return fitted


def context_snapshot_revision(snapshot: dict[str, Any] | None) -> str:
    """Return the revision of the exact snapshot payload being persisted."""

    if not isinstance(snapshot, dict) or not snapshot:
        return ""
    canonical_snapshot = dict(snapshot)
    try:
        canonical_snapshot["context_schema_version"] = int(
            canonical_snapshot.get("context_schema_version")
            or CONTEXT_SNAPSHOT_SCHEMA_VERSION
        )
    except (TypeError, ValueError):
        canonical_snapshot["context_schema_version"] = CONTEXT_SNAPSHOT_SCHEMA_VERSION
    canonical_snapshot.pop("context_revision", None)
    canonical = json.dumps(
        canonical_snapshot,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _refresh_context_snapshot_revision(payload: dict[str, Any]) -> None:
    """Stamp the bounded snapshot with a deterministic durable revision.

    The in-memory context may have been bounded by the checkpoint byte budget;
    therefore a revision calculated before persistence could describe bytes
    that are no longer present on disk.  Recompute it after bounding and before
    the envelope checksum so recovery can prove exactly which snapshot it
    loaded.
    """

    snapshot = payload.get("context_snapshot")
    if not isinstance(snapshot, dict) or not snapshot:
        payload["context_revision"] = ""
        return
    snapshot = dict(snapshot)
    snapshot["context_schema_version"] = int(
        snapshot.get("context_schema_version")
        or CONTEXT_SNAPSHOT_SCHEMA_VERSION
    )
    snapshot["context_revision"] = context_snapshot_revision(snapshot)
    payload["context_snapshot"] = snapshot
    payload["context_revision"] = snapshot["context_revision"]


@dataclass
class AgentCheckpoint:
    """Serializable agent state snapshot."""
    session_id: str
    timestamp: float
    user_message: str
    iterations: int
    reply: str
    messages: list[dict[str, Any]]  # ContextBuilder.messages history
    tool_calls: list[dict[str, Any]]  # AgentState.tool_calls serialized
    active_skills: list[str]
    disabled_tools: list[str]
    loaded_deferred_tools: list[str] = field(default_factory=list)
    stopped_reason: str | None = None
    last_mutation_index: int = 0
    run_id: str = ""
    conversation_id: str = ""
    checkpoint_type: str = "run_checkpoint"
    resume_payload: dict[str, Any] | None = None
    # Canonical ContextBuilder snapshot. For v10, ``messages`` is an in-memory
    # compatibility projection derived from this snapshot when loading.
    context_snapshot: dict[str, Any] = field(default_factory=dict)
    context_revision: str = ""
    schema_version: int = CHECKPOINT_SCHEMA_VERSION
    sequence: int = 0
    checksum: str = ""


def validate_storage_id(value: str, *, field_name: str = "storage_id") -> str:
    """Validate an identifier before using it as a storage directory name."""
    clean = str(value or "").strip()
    if not clean:
        raise ValueError(f"{field_name} is required")
    if len(clean) > MAX_STORAGE_ID_LENGTH:
        raise ValueError(f"{field_name} is too long")
    if clean in {".", ".."} or not _STORAGE_ID_RE.fullmatch(clean):
        raise ValueError(f"Invalid {field_name}")
    if clean.endswith(".") or clean.split(".", 1)[0].upper() in _WINDOWS_RESERVED_NAMES:
        raise ValueError(f"Invalid {field_name}")
    return clean


def get_checkpoint_dir(session_id: str, base_dir: Path | None = None) -> Path:
    """Return the isolated run-checkpoint directory for a session."""
    clean_session_id = validate_storage_id(session_id, field_name="session_id")
    if base_dir is None:
        from backend.runtime_paths import agent_runtime_root

        base_dir = agent_runtime_root()
    checkpoint_dir = base_dir / "checkpoints" / clean_session_id
    checkpoint_dir.mkdir(parents=True, exist_ok=True)
    return checkpoint_dir


def _payload_for_checksum(data: dict[str, Any]) -> dict[str, Any]:
    payload = dict(data)
    payload.pop("checksum", None)
    return payload


def _compute_checksum(data: dict[str, Any]) -> str:
    raw = json.dumps(
        _payload_for_checksum(data),
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _conversation_filename_tag(conversation_id: str) -> str:
    clean = str(conversation_id or "").strip()
    if not clean:
        return ""
    return "c_" + hashlib.sha256(clean.encode("utf-8")).hexdigest()[:8]


def _parse_checkpoint_filename(path: Path) -> tuple[int, int, str]:
    """Return ``(sequence, ts_ms, conv_tag)`` from a checkpoint filename."""
    stem = path.stem
    parts = stem.split("-")
    conv_tag = ""
    if len(parts) >= 3 and parts[-1].startswith("c_") and len(parts[-1]) == 10:
        conv_tag = parts[-1]
        parts = parts[:-1]
    if len(parts) >= 2 and parts[-1].isdigit():
        seq = int(parts[-1])
        ts_ms = int(parts[0]) if parts[0].isdigit() else 0
        return seq, ts_ms, conv_tag
    if len(parts) == 1 and parts[0].isdigit():
        return int(parts[0]), 0, conv_tag
    return 0, 0, conv_tag


def _next_sequence(checkpoint_dir: Path) -> int:
    highest = 0
    for path in checkpoint_dir.glob("*.json"):
        seq, _ts, _tag = _parse_checkpoint_filename(path)
        highest = max(highest, seq)
    return highest + 1


def _prune_checkpoints(checkpoint_dir: Path, *, keep: int = MAX_RETAINED_CHECKPOINTS) -> None:
    """Retain the newest ``keep`` checkpoints per conversation inside a session directory."""
    by_conversation: dict[str, list[Path]] = {}
    for path in checkpoint_dir.glob("*.json"):
        if not path.is_file():
            continue
        _seq, _ts, conv_tag = _parse_checkpoint_filename(path)
        owner_key = conv_tag
        if not owner_key:
            try:
                raw_payload = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(raw_payload, dict):
                    owner_key = str(raw_payload.get("conversation_id") or "")
            except (OSError, ValueError, json.JSONDecodeError):
                owner_key = ""
        by_conversation.setdefault(owner_key, []).append(path)

    failures: list[str] = []
    for paths in by_conversation.values():
        ordered = sorted(
            paths,
            key=lambda item: (
                _parse_checkpoint_filename(item)[0],
                _parse_checkpoint_filename(item)[1],
                item.stat().st_mtime if item.exists() else 0.0,
            ),
            reverse=True,
        )
        for stale in ordered[max(0, keep):]:
            try:
                stale.unlink(missing_ok=True)
            except OSError as exc:
                failures.append(f"{stale.name}: {type(exc).__name__}: {exc}")
    if failures:
        raise RuntimeError(
            "Checkpoint cleanup failed: " + "; ".join(failures)
        )


def _prepare_run_checkpoint_payload(
    session_id: str,
    user_message: str,
    iterations: int,
    reply: str,
    messages: list[dict[str, Any]],
    tool_calls: list[Any],  # list[ToolCallRecord]
    active_skills: list[str],
    disabled_tools: set[str],
    stopped_reason: str | None,
    last_mutation_index: int,
    sequence: int,
    now: float,
    loaded_deferred_tools: set[str] | None = None,
    run_id: str = "",
    conversation_id: str = "",
    resume_payload: dict[str, Any] | None = None,
    context_snapshot: dict[str, Any] | None = None,
) -> dict[str, Any]:
    authoritative_snapshot = isinstance(context_snapshot, dict) and bool(
        context_snapshot
    )
    raw_context_snapshot = (
        dict(context_snapshot)
        if authoritative_snapshot
        # No caller-supplied replay structure: project one from the bounded
        # message tail, the same window the ``messages`` field keeps.
        else {"history": list(messages or [])[-MAX_CHECKPOINT_HISTORY_MESSAGES:]}
    )
    try:
        context_schema_version = int(
            raw_context_snapshot.get(
                "context_schema_version",
                CONTEXT_SNAPSHOT_SCHEMA_VERSION,
            )
        )
    except (TypeError, ValueError):
        context_schema_version = CONTEXT_SNAPSHOT_SCHEMA_VERSION
    ordered_context_snapshot = {
        key: value
        for key, value in raw_context_snapshot.items()
        if key
        not in {
            "history",
            "context_schema_version",
            "context_revision",
        }
    }
    if raw_context_snapshot:
        # The generic bounded-dict encoder retains values from the end.
        # Put canonical history and its schema fence last so a snapshot
        # never keeps auxiliary metadata while silently dropping the
        # transcript that metadata describes.
        ordered_context_snapshot["history"] = raw_context_snapshot.get(
            "history", messages
        )
        ordered_context_snapshot["context_schema_version"] = (
            context_schema_version
        )
        ordered_context_snapshot["context_revision"] = "0" * 64
    payload = _fit_checkpoint_payload({
        "session_id": session_id,
        "timestamp": now,
        "user_message": str(user_message or ""),
        "iterations": iterations,
        "reply": str(reply or ""),
        "messages": [],
        "tool_calls": tool_calls,
        "active_skills": active_skills,
        "disabled_tools": disabled_tools,
        "loaded_deferred_tools": loaded_deferred_tools or set(),
        "stopped_reason": stopped_reason,
        "last_mutation_index": last_mutation_index,
        "run_id": run_id,
        "conversation_id": conversation_id,
        "checkpoint_type": "run_checkpoint",
        "resume_payload": resume_payload or {},
        "context_snapshot": ordered_context_snapshot,
        "context_revision": "0" * 64 if raw_context_snapshot else "",
        "schema_version": CHECKPOINT_SCHEMA_VERSION,
        "sequence": sequence,
        "checksum": "",
    }, authoritative_snapshot=authoritative_snapshot)
    payload.pop("messages")
    if not authoritative_snapshot and not (
        isinstance(payload.get("context_snapshot"), dict)
        and isinstance(payload["context_snapshot"].get("history"), list)
    ):
        # Never publish a degraded empty `{}` snapshot that poisons future
        # recovery; fall back to a minimal valid bounded snapshot instead.
        payload["context_snapshot"] = {
            "history": [],
            "context_schema_version": context_schema_version,
            "context_revision": "0" * 64,
        }
    _refresh_context_snapshot_revision(payload)
    payload["checksum"] = _compute_checksum(payload)

    return payload


def save_checkpoint(
    session_id: str,
    user_message: str,
    iterations: int,
    reply: str,
    messages: list[dict[str, Any]],
    tool_calls: list[Any],  # list[ToolCallRecord]
    active_skills: list[str],
    disabled_tools: set[str],
    stopped_reason: str | None,
    last_mutation_index: int,
    loaded_deferred_tools: set[str] | None = None,
    base_dir: Path | None = None,
    run_id: str = "",
    conversation_id: str = "",
    resume_payload: dict[str, Any] | None = None,
    context_snapshot: dict[str, Any] | None = None,
    pending: dict[str, Any] | None = None,
    retry_payload: dict[str, Any] | None = None,
) -> Path:
    """Save or retry one durable run-resume boundary through the same writer."""
    validate_storage_id(session_id, field_name="session_id")
    if retry_payload is None:
        # Like the rollout writer's pending items, freeze replay state before
        # opening its storage. These in-memory envelope coordinates do not
        # publish anything; the real coordinates are allocated under the lock.
        payload = _prepare_run_checkpoint_payload(
            session_id=session_id, user_message=user_message,
            iterations=iterations, reply=reply, messages=messages,
            tool_calls=tool_calls, active_skills=active_skills,
            disabled_tools=disabled_tools, stopped_reason=stopped_reason,
            last_mutation_index=last_mutation_index,
            loaded_deferred_tools=loaded_deferred_tools,
            run_id=run_id, conversation_id=conversation_id,
            resume_payload=resume_payload, context_snapshot=context_snapshot,
            sequence=1, now=time.time(),
        )
    else:
        retained = validate_run_checkpoint_payload(retry_payload)
        if (retained.schema_version != CHECKPOINT_SCHEMA_VERSION
                or retained.session_id != session_id
                or retained.run_id != run_id
                or retained.conversation_id != conversation_id
                or retained.checkpoint_type != "run_checkpoint"):
            raise CheckpointCorruptionError("Pending checkpoint has the wrong publication owner or schema")
        # This is the original, already bounded candidate. Re-encoding its
        # auxiliary fields could truncate them a second time.
        payload = dict(retry_payload)
    serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), default=str)
    payload = json.loads(serialized)
    if not _verify_checkpoint_payload(payload, Path("pending-run-checkpoint")):
        raise RuntimeError("Refusing to retain invalid checkpoint payload")
    if isinstance(pending, dict):
        pending.clear()
        pending.update(json.loads(serialized))

    checkpoint_dir = get_checkpoint_dir(session_id, base_dir)
    with _checkpoint_write_lock(checkpoint_dir):
        sequence = _next_sequence(checkpoint_dir)
        now = time.time()
        payload.update(timestamp=now, sequence=sequence)
        payload["checksum"] = _compute_checksum(payload)

        ts_ms = int(now * 1000)
        conv_tag = _conversation_filename_tag(conversation_id)
        suffix = f"-{conv_tag}" if conv_tag else ""
        checkpoint_path = checkpoint_dir / f"{ts_ms}-{sequence:06d}{suffix}.json"
        if not _verify_checkpoint_payload(payload, checkpoint_path):
            raise RuntimeError(
                f"Refusing to publish invalid checkpoint payload: {checkpoint_path.name}"
            )
        serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), default=str)
        if isinstance(pending, dict):
            # Capture the exact bytes about to reach the existing atomic writer,
            # including its canonical receipt, revision and checksum. No live
            # state object may mutate this candidate after a publication error.
            pending.clear()
            pending.update(json.loads(serialized))
        atomic_write_text(checkpoint_path, serialized)
        _prune_checkpoints(checkpoint_dir)
    logger.info(f"Checkpoint saved: {checkpoint_path}")
    return checkpoint_path


def save_run_checkpoint(
    *,
    receipt: dict[str, Any] | None = None,
    **kwargs: Any,
) -> Path:
    """Explicit alias for run-resume checkpoints.

    Kept separate from backend.checkpoint.CheckpointManager, which snapshots
    files before writes and powers checkpoint.rewind.
    """
    path = save_checkpoint(**kwargs)
    if isinstance(receipt, dict):
        # The receipt reflects the post-bounding bytes, not the pre-save
        # in-memory candidate.  Failure to read our just-published file is a
        # checkpoint failure and must not produce a false ``saved`` result.
        payload = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(payload, dict) or not _verify_checkpoint_payload(
            payload, path
        ):
            raise RuntimeError("Published checkpoint failed receipt verification")
        receipt.update(
            {
                "path": str(path),
                "schema_version": int(payload.get("schema_version") or 1),
                "sequence": int(payload.get("sequence") or 0),
                "context_revision": str(
                    payload.get("context_revision") or ""
                ),
            }
        )
    return path


def _checkpoint_from_dict(data: dict[str, Any]) -> AgentCheckpoint:
    data = dict(data)
    if int(data["schema_version"]) >= 10:
        data["messages"] = data["context_snapshot"]["history"]
    known = {item.name for item in AgentCheckpoint.__dataclass_fields__.values()}  # type: ignore[attr-defined]
    unknown = sorted(set(data) - known)
    if unknown:
        raise CheckpointCorruptionError(
            "Checkpoint contains unknown fields: " + ", ".join(unknown)
        )
    return AgentCheckpoint(**data)


def _verify_checkpoint_payload(data: dict[str, Any], path: Path) -> bool:
    checksum = str(data.get("checksum") or "").strip()
    if not checksum:
        logger.warning("Rejecting checkpoint without checksum %s", path)
        return False
    expected = _compute_checksum(data)
    if checksum != expected:
        logger.warning("Rejecting checkpoint with bad checksum %s", path)
        return False
    snapshot = data.get("context_snapshot")
    try:
        schema_version = int(data.get("schema_version") or 0)
    except (TypeError, ValueError):
        logger.warning("Rejecting checkpoint with invalid schema version %s", path)
        return False
    if schema_version not in (4, 5, 6, 7, 8, 9, CHECKPOINT_SCHEMA_VERSION):
        logger.warning(
            "Rejecting checkpoint with unsupported schema version %s: %s",
            path,
            schema_version,
        )
        return False
    if not (
        isinstance(snapshot, dict) and snapshot
    ):
        logger.warning("Rejecting checkpoint without context snapshot %s", path)
        return False
    if schema_version >= 10 and not isinstance(snapshot.get("history"), list):
        logger.warning("Rejecting schema v%s checkpoint without list history %s", schema_version, path)
        return False
    if isinstance(snapshot, dict) and snapshot:
        expected_revision = str(
            data.get("context_revision")
            or snapshot.get("context_revision")
            or ""
        ).strip()
        actual_revision = context_snapshot_revision(snapshot)
        if expected_revision and expected_revision != actual_revision:
            logger.warning("Rejecting checkpoint with bad context revision %s", path)
            return False
        if not expected_revision:
            logger.warning("Rejecting checkpoint without context revision %s", path)
            return False
    return True


def validate_run_checkpoint_payload(data: dict[str, Any]) -> AgentCheckpoint:
    """Validate a retained writer envelope without publishing or inferring state."""
    if not isinstance(data, dict) or not _verify_checkpoint_payload(
        data, Path("journal-pending-checkpoint")
    ):
        raise CheckpointCorruptionError("Pending checkpoint verification failed")
    try:
        return _checkpoint_from_dict(data)
    except (TypeError, ValueError, KeyError) as exc:
        raise CheckpointCorruptionError("Pending checkpoint payload is invalid") from exc


def _raw_text_explicitly_other_conversation(raw_text: str, conversation_id: str) -> bool:
    """Return True if a corrupt legacy file unmistakably names a different conversation_id."""
    match = re.search(r'"conversation_id"\s*:\s*"([^"]*)"', raw_text)
    if match is None:
        return False
    found = match.group(1)
    return bool(found) and found != conversation_id


def load_latest_checkpoint(
    session_id: str,
    base_dir: Path | None = None,
    *,
    conversation_id: str | None = None,
) -> AgentCheckpoint | None:
    """Load the latest incomplete checkpoint for this session."""
    checkpoint_dir = get_checkpoint_dir(session_id, base_dir)
    expected_tag = _conversation_filename_tag(conversation_id) if conversation_id else ""
    with _checkpoint_write_lock(checkpoint_dir):
        checkpoints = sorted(
            [p for p in checkpoint_dir.glob("*.json") if p.is_file()],
            key=lambda item: (
                _parse_checkpoint_filename(item)[0],
                _parse_checkpoint_filename(item)[1],
                item.name,
            ),
            reverse=True,
        )
        if not checkpoints:
            return None

        for path in checkpoints:
            _seq, _ts, file_tag = _parse_checkpoint_filename(path)
            if conversation_id is not None and file_tag and expected_tag and file_tag != expected_tag:
                # Filename ownership proves this checkpoint belongs to a different
                # conversation in the shared session directory; skip before reading
                # so corruption in another conversation never aborts this resume.
                continue
            try:
                raw_text = path.read_text(encoding="utf-8")
                data = json.loads(raw_text)
            except FileNotFoundError:
                continue
            except Exception as exc:
                if conversation_id is not None:
                    try:
                        partial_text = path.read_text(encoding="utf-8", errors="ignore")
                    except OSError:
                        partial_text = ""
                    if partial_text and _raw_text_explicitly_other_conversation(partial_text, conversation_id):
                        continue
                raise CheckpointCorruptionError(
                    f"Checkpoint is unreadable: {path.name}"
                ) from exc
            try:
                if not isinstance(data, dict):
                    raise CheckpointCorruptionError(
                        f"Checkpoint payload is not an object: {path.name}"
                    )
                if (
                    conversation_id is not None
                    and str(data.get("conversation_id") or "") != conversation_id
                ):
                    continue
                if not _verify_checkpoint_payload(data, path):
                    raise CheckpointCorruptionError(
                        f"Checkpoint verification failed: {path.name}"
                    )
                checkpoint = _checkpoint_from_dict(data)
                if checkpoint.stopped_reason == "completed":
                    return None
                if checkpoint.stopped_reason not in ("completed", None):
                    return checkpoint
            except CheckpointCorruptionError:
                raise
            except Exception as exc:
                raise CheckpointCorruptionError(
                    f"Checkpoint is unreadable: {path.name}"
                ) from exc
    return None


def load_latest_run_checkpoint(
    session_id: str,
    base_dir: Path | None = None,
    *,
    conversation_id: str | None = None,
) -> AgentCheckpoint | None:
    return load_latest_checkpoint(
        session_id,
        base_dir,
        conversation_id=conversation_id,
    )


def clear_checkpoints(
    session_id: str,
    base_dir: Path | None = None,
    *,
    conversation_id: str | None = None,
) -> None:
    """Delete checkpoints for this session, optionally scoped to a conversation."""
    checkpoint_dir = get_checkpoint_dir(session_id, base_dir)
    expected_tag = _conversation_filename_tag(conversation_id) if conversation_id else ""
    with _checkpoint_write_lock(checkpoint_dir):
        for cp in checkpoint_dir.glob("*.json"):
            if conversation_id is not None:
                _seq, _ts, file_tag = _parse_checkpoint_filename(cp)
                if file_tag and expected_tag and file_tag != expected_tag:
                    continue
                try:
                    raw_text = cp.read_text(encoding="utf-8")
                except OSError as exc:
                    raise RuntimeError(
                        f"Cannot verify checkpoint ownership before clear: {cp.name}"
                    ) from exc
                try:
                    data = json.loads(raw_text)
                    if not isinstance(data, dict):
                        raise ValueError("checkpoint payload is not an object")
                    if str(data.get("conversation_id") or "") != conversation_id:
                        continue
                except (ValueError, json.JSONDecodeError) as exc:
                    if _raw_text_explicitly_other_conversation(raw_text, conversation_id):
                        continue
                    # A scoped clear cannot claim success while an unreadable
                    # file remains in the same session directory: it may be
                    # the exact stale checkpoint that would be resumed later.
                    raise RuntimeError(
                        f"Cannot verify checkpoint ownership before clear: {cp.name}"
                    ) from exc
            cp.unlink(missing_ok=True)
    logger.info(
        "Cleared checkpoints for session %s conversation %s",
        session_id,
        conversation_id or "*",
    )


def clear_checkpoints_for_conversation(
    conversation_id: str,
    base_dir: Path | None = None,
) -> int:
    """Delete one conversation's run checkpoints across websocket sessions."""

    owner = validate_storage_id(conversation_id, field_name="conversation_id")
    if base_dir is None:
        from backend.runtime_paths import agent_runtime_root

        base_dir = agent_runtime_root()
    checkpoint_root = Path(base_dir).resolve() / "checkpoints"
    if not checkpoint_root.is_dir():
        return 0
    removed = 0
    expected_tag = _conversation_filename_tag(owner)
    for session_dir in checkpoint_root.iterdir():
        if not session_dir.is_dir():
            continue
        with _checkpoint_write_lock(session_dir):
            for checkpoint_path in session_dir.glob("*.json"):
                _seq, _ts, file_tag = _parse_checkpoint_filename(checkpoint_path)
                if file_tag and expected_tag and file_tag != expected_tag:
                    continue
                try:
                    raw_text = checkpoint_path.read_text(encoding="utf-8")
                except OSError as exc:
                    raise RuntimeError(
                        f"Cannot verify checkpoint ownership before clear: {checkpoint_path.name}"
                    ) from exc
                try:
                    payload = json.loads(raw_text)
                except json.JSONDecodeError as exc:
                    if _raw_text_explicitly_other_conversation(raw_text, owner):
                        continue
                    # A conversation-scoped delete cannot claim completion
                    # while an unreadable record remains in the shared session
                    # directory.  It may still be the recovery boundary for
                    # this conversation, so preserve the uncertainty.
                    raise RuntimeError(
                        f"Cannot verify checkpoint ownership before clear: {checkpoint_path.name}"
                    ) from exc
                if not isinstance(payload, dict) or str(payload.get("conversation_id") or "") != owner:
                    continue
                try:
                    checkpoint_path.unlink(missing_ok=True)
                except OSError as exc:
                    raise RuntimeError(
                        f"Failed to clear checkpoint {checkpoint_path.name}"
                    ) from exc
                removed += 1
            legacy_lock = session_dir / ".checkpoints.lock"
            legacy_lock.unlink(missing_ok=True)
            try:
                session_dir.rmdir()
            except OSError:
                pass
    logger.info("Cleared %d checkpoints for conversation %s", removed, owner)
    return removed
