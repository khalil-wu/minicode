"""1:1 Codex `thread-store/src/local/rollout_lineage.rs` copy-on-write shallow fork lineage.

Provides:
- `HistoryBasePointer` (`SessionMeta.history_base` equivalent)
- `RolloutLineage` & `RolloutLineageSegment` ordered ancestor->leaf resolution
- Cycle detection (self-loop, 2-cycle, multi-hop cycles)
- Cutoff ordinal & byte-offset bounds verification
- `LineageResolutionMode.PLAIN_FOR_REFERENCE` legacy materialization for compressed roots
- Copy-on-write transcript & context-snapshot delta merging
- Ancestor deletion guard (`LineageReferentsExistError`) and on-demand materialization
"""
from __future__ import annotations

import copy
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from typing import Any

LINEAGE_HISTORY_DELTA_KEY = "_lineage_history_delta"
LINEAGE_SNAPSHOT_BASE_COUNT_KEY = "_lineage_snapshot_base_count"


class LineageResolutionMode(str, Enum):
    """1:1 Codex `LineageResolutionMode`."""

    EXISTING = "existing"
    HISTORY_PAGE = "history_page"
    PLAIN_FOR_REFERENCE = "plain_for_reference"


class RolloutLineageError(ValueError):
    """Raised when a conversation's `history_base` pointer chain is invalid or cyclic."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        thread_id: str = "",
        ancestor_id: str = "",
    ) -> None:
        super().__init__(message)
        self.code = code
        self.thread_id = thread_id
        self.ancestor_id = ancestor_id


@dataclass(frozen=True)
class HistoryBasePointer:
    """Copy-on-write pointer to an immutable prefix of a parent/ancestor rollout."""

    thread_id: str
    end_ordinal_exclusive: int
    end_byte_offset: int | None = None
    source_generation: int | None = None
    snapshot_history_count: int | None = None
    hides_parent: bool = False

    def __post_init__(self) -> None:
        if not isinstance(self.thread_id, str) or not self.thread_id.strip():
            raise RolloutLineageError("malformed_lineage", "history_base.thread_id must be non-empty")
        if isinstance(self.end_ordinal_exclusive, bool) or not isinstance(self.end_ordinal_exclusive, int) or self.end_ordinal_exclusive < 0:
            raise RolloutLineageError(
                "malformed_lineage",
                "history_base.end_ordinal_exclusive must be a non-negative integer",
                thread_id=self.thread_id,
            )
        if self.end_byte_offset is not None and (
            isinstance(self.end_byte_offset, bool)
            or not isinstance(self.end_byte_offset, int)
            or self.end_byte_offset < 0
        ):
            raise RolloutLineageError(
                "malformed_lineage",
                "history_base.end_byte_offset must be a non-negative integer",
                thread_id=self.thread_id,
            )
        if self.source_generation is not None and (
            isinstance(self.source_generation, bool)
            or not isinstance(self.source_generation, int)
            or self.source_generation < 0
        ):
            raise RolloutLineageError(
                "malformed_lineage",
                "history_base.source_generation must be a non-negative integer",
                thread_id=self.thread_id,
            )
        if self.snapshot_history_count is not None and (
            isinstance(self.snapshot_history_count, bool)
            or not isinstance(self.snapshot_history_count, int)
            or self.snapshot_history_count < 0
        ):
            raise RolloutLineageError(
                "malformed_lineage",
                "history_base.snapshot_history_count must be a non-negative integer",
                thread_id=self.thread_id,
            )

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "thread_id": self.thread_id,
            "end_ordinal_exclusive": self.end_ordinal_exclusive,
        }
        if self.end_byte_offset is not None:
            payload["end_byte_offset"] = self.end_byte_offset
        if self.source_generation is not None:
            payload["source_generation"] = self.source_generation
        if self.snapshot_history_count is not None:
            payload["snapshot_history_count"] = self.snapshot_history_count
        if self.hides_parent:
            payload["hides_parent"] = True
        return payload

    @classmethod
    def from_dict(cls, raw: Any) -> HistoryBasePointer | None:
        if raw is None:
            return None
        if isinstance(raw, cls):
            return raw
        if not isinstance(raw, dict):
            raise RolloutLineageError("malformed_lineage", "history_base must be an object")
        thread_id = str(raw.get("thread_id") or "").strip()
        if not thread_id:
            raise RolloutLineageError("malformed_lineage", "history_base.thread_id is required")
        end_ordinal = raw.get("end_ordinal_exclusive")
        if end_ordinal is None:
            raise RolloutLineageError("malformed_lineage", "history_base.end_ordinal_exclusive is required", thread_id=thread_id)
        return cls(
            thread_id=thread_id,
            end_ordinal_exclusive=end_ordinal,
            end_byte_offset=raw.get("end_byte_offset"),
            source_generation=raw.get("source_generation"),
            snapshot_history_count=raw.get("snapshot_history_count"),
            hides_parent=bool(raw.get("hides_parent", False)),
        )


def normalize_history_base(raw: Any) -> dict[str, Any] | None:
    if raw is None:
        return None
    ptr = HistoryBasePointer.from_dict(raw)
    return ptr.to_dict() if ptr is not None else None


@dataclass(frozen=True)
class RolloutLineageSegment:
    """One bounded rollout segment contributing to a forked conversation's history.

    `start_ordinal` is the logical 0-based start offset of this segment's own local delta
    in the merged conversation. `end_ordinal_exclusive` (if present) is the logical upper
    bound inherited by its immediate child; the local slice to read from this segment's
    own delta file is `[0 : end_ordinal_exclusive - start_ordinal]`.
    """

    rollout_id: str
    start_ordinal: int
    end_ordinal_exclusive: int | None = None
    end_byte_offset: int | None = None
    source_generation: int | None = None
    snapshot_base_offset: int = 0
    snapshot_end_exclusive: int | None = None
    hides_parent: bool = False
    transcript_path: Path | None = None

    def local_slice_count(self) -> int | None:
        if self.end_ordinal_exclusive is None:
            return None
        return max(0, self.end_ordinal_exclusive - self.start_ordinal)

    def local_snapshot_slice_count(self) -> int | None:
        if self.snapshot_end_exclusive is None:
            return None
        return max(0, self.snapshot_end_exclusive - self.snapshot_base_offset)


@dataclass(frozen=True)
class RolloutLineage:
    """Ordered [root_ancestor, ..., leaf] segments contributing to one conversation."""

    requested_thread_id: str
    segments: tuple[RolloutLineageSegment, ...]
    mode: LineageResolutionMode = LineageResolutionMode.EXISTING

    @property
    def ancestor_thread_ids(self) -> tuple[str, ...]:
        return tuple(seg.rollout_id for seg in self.segments[:-1])

    def segment_index_for_ordinal(self, ordinal: int) -> int | None:
        for index, segment in enumerate(self.segments):
            if ordinal >= segment.start_ordinal and (
                segment.end_ordinal_exclusive is None or ordinal < segment.end_ordinal_exclusive
            ):
                return index
        return None

    def for_history_page(self) -> RolloutLineage:
        """Hide parent history inherited by an attached child segment."""
        hide_idx: int | None = None
        for index in range(len(self.segments) - 1, -1, -1):
            if self.segments[index].hides_parent:
                hide_idx = index
                break
        if hide_idx is None:
            return self
        sliced = list(self.segments[hide_idx:])
        first = sliced[0]
        sliced[0] = RolloutLineageSegment(
            rollout_id=first.rollout_id,
            start_ordinal=first.start_ordinal,
            end_ordinal_exclusive=first.end_ordinal_exclusive,
            end_byte_offset=first.end_byte_offset,
            source_generation=first.source_generation,
            snapshot_base_offset=first.snapshot_base_offset,
            snapshot_end_exclusive=first.snapshot_end_exclusive,
            hides_parent=False,
            transcript_path=first.transcript_path,
        )
        return RolloutLineage(
            requested_thread_id=self.requested_thread_id,
            segments=tuple(sliced),
            mode=LineageResolutionMode.HISTORY_PAGE,
        )

    def truncate_at(self, end: HistoryBasePointer) -> RolloutLineage:
        """Restrict lineage to `end`, ensuring the fork cutoff stays inside inherited bounds."""
        seg_idx = next(
            (i for i, seg in enumerate(self.segments) if seg.rollout_id == end.thread_id),
            None,
        )
        if seg_idx is None:
            raise RolloutLineageError(
                "malformed_lineage",
                f"fork position {end.thread_id} is outside the source lineage of {self.requested_thread_id}",
                thread_id=self.requested_thread_id,
                ancestor_id=end.thread_id,
            )
        target = self.segments[seg_idx]
        if end.end_ordinal_exclusive < target.start_ordinal:
            raise RolloutLineageError(
                "cutoff_exceeded",
                f"fork boundary {end.end_ordinal_exclusive} precedes segment start {target.start_ordinal}",
                thread_id=self.requested_thread_id,
                ancestor_id=end.thread_id,
            )
        if target.end_ordinal_exclusive is not None and end.end_ordinal_exclusive > target.end_ordinal_exclusive:
            raise RolloutLineageError(
                "cutoff_exceeded",
                f"fork boundary {end.end_ordinal_exclusive} exceeds inherited boundary {target.end_ordinal_exclusive}",
                thread_id=self.requested_thread_id,
                ancestor_id=end.thread_id,
            )
        if (
            target.end_byte_offset is not None
            and end.end_byte_offset is not None
            and end.end_byte_offset > target.end_byte_offset
        ):
            raise RolloutLineageError(
                "cutoff_exceeded",
                f"fork byte offset {end.end_byte_offset} exceeds inherited byte offset {target.end_byte_offset}",
                thread_id=self.requested_thread_id,
                ancestor_id=end.thread_id,
            )
        kept = list(self.segments[: seg_idx + 1])
        kept[-1] = RolloutLineageSegment(
            rollout_id=target.rollout_id,
            start_ordinal=target.start_ordinal,
            end_ordinal_exclusive=end.end_ordinal_exclusive,
            end_byte_offset=end.end_byte_offset if end.end_byte_offset is not None else target.end_byte_offset,
            source_generation=end.source_generation if end.source_generation is not None else target.source_generation,
            snapshot_base_offset=target.snapshot_base_offset,
            snapshot_end_exclusive=end.snapshot_history_count
            if end.snapshot_history_count is not None
            else target.snapshot_end_exclusive,
            hides_parent=target.hides_parent,
            transcript_path=target.transcript_path,
        )
        return RolloutLineage(
            requested_thread_id=self.requested_thread_id,
            segments=tuple(kept),
            mode=self.mode,
        )


def _validate_byte_offset(transcript_path: Path | None, end_byte_offset: int | None, requested_thread_id: str, ancestor_id: str) -> None:
    if end_byte_offset is None or transcript_path is None:
        return
    from backend.conversations.compression import history_exists, read_history_bytes

    if not history_exists(transcript_path):
        raise RolloutLineageError(
            "missing_ancestor",
            f"invalid paginated history lineage for {requested_thread_id}: missing transcript file for ancestor {ancestor_id}",
            thread_id=requested_thread_id,
            ancestor_id=ancestor_id,
        )
    if transcript_path.exists():
        actual_size = transcript_path.stat().st_size
    else:
        actual_size = len(read_history_bytes(transcript_path))
    if actual_size < end_byte_offset:
        raise RolloutLineageError(
            "cutoff_exceeded",
            f"invalid paginated history lineage for {requested_thread_id}: cutoff byte offset {end_byte_offset} exceeds source size {actual_size}",
            thread_id=requested_thread_id,
            ancestor_id=ancestor_id,
        )


def _materialize_plain_if_compressed(transcript_path: Path | None) -> None:
    if transcript_path is None:
        return
    from backend.conversations.compression import compressed_history_path, materialize_history_for_append

    if not transcript_path.exists() and compressed_history_path(transcript_path).exists():
        materialize_history_for_append(transcript_path)


def resolve_rollout_lineage(
    repository: Any,
    requested_thread_id: str,
    *,
    mode: LineageResolutionMode = LineageResolutionMode.EXISTING,
    leaf_history_base: HistoryBasePointer | dict[str, Any] | None = None,
    leaf_generation: int | None = None,
    max_depth: int = 256,
) -> RolloutLineage:
    """Resolve the ordered [root_ancestor, ..., leaf] lineage chain for `requested_thread_id`.

    Detects cycles, missing/deleted ancestors, and out-of-bounds ordinal or byte-offset cutoffs.
    """
    segments_reversed: list[RolloutLineageSegment] = []
    seen: set[str] = set()
    current_id = requested_thread_id
    pending_end: HistoryBasePointer | None = None
    explicit_leaf_base = (
        HistoryBasePointer.from_dict(leaf_history_base)
        if leaf_history_base is not None
        else None
    )

    for _depth in range(max_depth + 1):
        if current_id in seen:
            raise RolloutLineageError(
                "cycle_detected",
                f"invalid paginated history lineage for {requested_thread_id}: cycle detected at {current_id}",
                thread_id=requested_thread_id,
                ancestor_id=current_id,
            )
        seen.add(current_id)

        is_leaf = pending_end is None
        desired_gen = leaf_generation if is_leaf else (pending_end.source_generation if pending_end else None)
        info = repository._read_lineage_segment_info(current_id, generation=desired_gen)
        if info is None:
            raise RolloutLineageError(
                "missing_ancestor",
                f"invalid paginated history lineage for {requested_thread_id}: missing source rollout {current_id}",
                thread_id=requested_thread_id,
                ancestor_id=current_id,
            )

        raw_parent = (
            explicit_leaf_base
            if is_leaf and explicit_leaf_base is not None
            else HistoryBasePointer.from_dict(info.get("history_base"))
        )
        start_ordinal = raw_parent.end_ordinal_exclusive if raw_parent is not None else 0
        snapshot_base_offset = (
            raw_parent.snapshot_history_count
            if raw_parent is not None and raw_parent.snapshot_history_count is not None
            else 0
        )
        transcript_path: Path | None = info.get("transcript_path")
        local_count: int | None = info.get("local_message_count")

        if mode is LineageResolutionMode.PLAIN_FOR_REFERENCE and is_leaf and raw_parent is None:
            # 1:1 Codex: a newly shared standalone source must remain readable by older binaries.
            _materialize_plain_if_compressed(transcript_path)

        if pending_end is not None:
            if pending_end.end_ordinal_exclusive < start_ordinal:
                raise RolloutLineageError(
                    "cutoff_exceeded",
                    f"invalid paginated history lineage for {requested_thread_id}: cutoff {pending_end.end_ordinal_exclusive} below ancestor start {start_ordinal}",
                    thread_id=requested_thread_id,
                    ancestor_id=current_id,
                )
            if local_count is not None and pending_end.end_ordinal_exclusive > start_ordinal + local_count:
                raise RolloutLineageError(
                    "cutoff_exceeded",
                    f"invalid paginated history lineage for {requested_thread_id}: cutoff {pending_end.end_ordinal_exclusive} exceeds ancestor length {start_ordinal + local_count}",
                    thread_id=requested_thread_id,
                    ancestor_id=current_id,
                )
            _validate_byte_offset(transcript_path, pending_end.end_byte_offset, requested_thread_id, current_id)

        segments_reversed.append(
            RolloutLineageSegment(
                rollout_id=current_id,
                start_ordinal=start_ordinal,
                end_ordinal_exclusive=pending_end.end_ordinal_exclusive if pending_end is not None else None,
                end_byte_offset=pending_end.end_byte_offset if pending_end is not None else None,
                source_generation=info.get("generation"),
                snapshot_base_offset=snapshot_base_offset,
                snapshot_end_exclusive=pending_end.snapshot_history_count if pending_end is not None else None,
                hides_parent=bool(raw_parent.hides_parent) if raw_parent is not None else False,
                transcript_path=transcript_path,
            )
        )

        if raw_parent is None:
            break
        pending_end = raw_parent
        current_id = raw_parent.thread_id
    else:
        raise RolloutLineageError(
            "cycle_detected",
            f"invalid paginated history lineage for {requested_thread_id}: maximum lineage depth ({max_depth}) exceeded",
            thread_id=requested_thread_id,
        )

    segments_reversed.reverse()
    lineage = RolloutLineage(
        requested_thread_id=requested_thread_id,
        segments=tuple(segments_reversed),
        mode=mode,
    )
    if mode is LineageResolutionMode.HISTORY_PAGE:
        return lineage.for_history_page()
    return lineage


def merge_lineage_transcript(
    repository: Any,
    lineage: RolloutLineage,
    *,
    leaf_delta_transcript: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Read and concatenate bounded ancestor deltas + leaf delta into one logical transcript."""
    from backend.conversations.repository import rebind_transcript_turn_diffs

    merged: list[dict[str, Any]] = []
    leaf_idx = len(lineage.segments) - 1
    for idx, segment in enumerate(lineage.segments):
        if idx == leaf_idx and leaf_delta_transcript is not None:
            local_items = copy.deepcopy(leaf_delta_transcript)
        else:
            local_items = repository._read_lineage_local_transcript(
                segment.rollout_id,
                generation=segment.source_generation,
            )
        limit = segment.local_slice_count()
        if limit is not None:
            if limit > len(local_items):
                raise RolloutLineageError(
                    "cutoff_exceeded",
                    f"invalid paginated history lineage for {lineage.requested_thread_id}: segment {segment.rollout_id} has {len(local_items)} entries, need {limit}",
                    thread_id=lineage.requested_thread_id,
                    ancestor_id=segment.rollout_id,
                )
            chunk = local_items[:limit]
        else:
            chunk = local_items
        if segment.rollout_id != lineage.requested_thread_id and chunk:
            rebind_transcript_turn_diffs(chunk, lineage.requested_thread_id)
        merged.extend(chunk)
    return merged


def merge_lineage_context_snapshot(
    repository: Any,
    lineage: RolloutLineage,
    leaf_snapshot: dict[str, Any],
) -> dict[str, Any]:
    """Reconstruct logical `context_snapshot['history']` across copy-on-write lineage segments."""
    result = copy.deepcopy(leaf_snapshot) if isinstance(leaf_snapshot, dict) else {}
    if LINEAGE_HISTORY_DELTA_KEY not in result:
        return result
    leaf_delta = result.pop(LINEAGE_HISTORY_DELTA_KEY, [])
    result.pop(LINEAGE_SNAPSHOT_BASE_COUNT_KEY, None)
    if not isinstance(leaf_delta, list):
        leaf_delta = []

    merged_history: list[Any] = []
    leaf_idx = len(lineage.segments) - 1
    for idx, segment in enumerate(lineage.segments):
        if idx == leaf_idx:
            local_history = copy.deepcopy(leaf_delta)
        else:
            local_history = repository._read_lineage_local_snapshot_history(
                segment.rollout_id,
                generation=segment.source_generation,
            )
        limit = segment.local_snapshot_slice_count()
        if limit is not None:
            if limit > len(local_history):
                raise RolloutLineageError(
                    "cutoff_exceeded",
                    f"invalid snapshot lineage for {lineage.requested_thread_id}: segment {segment.rollout_id} has {len(local_history)} history entries, need {limit}",
                    thread_id=lineage.requested_thread_id,
                    ancestor_id=segment.rollout_id,
                )
            merged_history.extend(local_history[:limit])
        else:
            merged_history.extend(local_history)
    result["history"] = merged_history
    return result


def compute_transcript_prefix_bytes(messages: list[dict[str, Any]], count: int) -> int:
    """Measure UTF-8 JSONL byte offset of the first `count` messages in `messages`."""
    from backend.conversations.transcript_index import encode_transcript

    prefix = messages[: max(0, count)]
    if not prefix:
        return 0
    text, _ = encode_transcript(prefix)
    return len(text.encode("utf-8"))
