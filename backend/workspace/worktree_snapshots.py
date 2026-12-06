"""Durable snapshots of isolated worktrees, taken before destructive cleanup.

Mirrors the persistence shape of :mod:`backend.checkpoint.store`: one JSON file
per record. A snapshot captures the full working state (tracked + untracked) of a
worktree as a git commit object anchored by a ref under
``refs/minicode/wt-snapshots/<id>`` so it survives ``git worktree remove`` and is
safe from garbage collection. This store only persists the lightweight metadata
needed to find and restore that commit.
"""
from __future__ import annotations

import json
import logging
import re
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from backend.config import DATA_ROOT
from backend.atomic_io import (
    atomic_write_text,
    canonical_file_path_key,
    file_mutation_locks,
)

WORKTREE_SNAPSHOT_DATA_DIR = DATA_ROOT / "worktree-snapshots"
_SNAPSHOT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class WorktreeSnapshotRecord:
    """Metadata for one pre-deletion worktree snapshot."""

    id: str
    conversation_id: str = ""
    branch: str = ""
    original_path: str = ""
    main_repo_path: str = ""
    head: str | None = None
    index_sha: str = ""
    snapshot_sha: str = ""
    snapshot_ref: str = ""
    label: str = ""
    raw_worktree: bool = False
    symbolic_links: tuple[str, ...] = ()
    created_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> "WorktreeSnapshotRecord":
        if not isinstance(payload, dict):
            raise ValueError("Worktree snapshot metadata must be an object")
        raw_links = payload.get("symbolic_links")
        if raw_links is None:
            symbolic_links: tuple[str, ...] = ()
        elif isinstance(raw_links, (list, tuple)):
            symbolic_links = tuple(str(item) for item in raw_links)
        else:
            raise ValueError("symbolic_links must be a list or null")
        return cls(
            id=str(payload.get("id", "")),
            conversation_id=str(payload.get("conversation_id", "")),
            branch=str(payload.get("branch", "")),
            original_path=str(payload.get("original_path", "")),
            main_repo_path=str(payload.get("main_repo_path", "")),
            head=payload.get("head") or None,
            index_sha=str(payload.get("index_sha", "")),
            snapshot_sha=str(payload.get("snapshot_sha", "")),
            snapshot_ref=str(payload.get("snapshot_ref", "")),
            label=str(payload.get("label", "")),
            raw_worktree=bool(payload.get("raw_worktree", False)),
            symbolic_links=symbolic_links,
            created_at=str(payload.get("created_at", "")),
        )


class WorktreeSnapshotStore:
    """JSON-file-per-record store for worktree snapshots."""

    def __init__(self, root: Path | None = None) -> None:
        self._root = root or WORKTREE_SNAPSHOT_DATA_DIR
        self._root.mkdir(parents=True, exist_ok=True)

    def save(self, record: WorktreeSnapshotRecord) -> WorktreeSnapshotRecord:
        path = self._path_for(record.id)
        with file_mutation_locks([path]):
            atomic_write_text(
                path,
                json.dumps(record.to_dict(), ensure_ascii=False, indent=2) + "\n",
            )
        return record

    def get(self, snapshot_id: str) -> WorktreeSnapshotRecord | None:
        snapshot_id = (snapshot_id or "").strip()
        if not snapshot_id:
            return None
        try:
            path = self._path_for(snapshot_id)
        except ValueError:
            return None
        with file_mutation_locks([path]):
            if not path.exists():
                return None
            try:
                raw = path.read_text(encoding="utf-8")
            except FileNotFoundError:
                return None
            except UnicodeDecodeError as exc:
                logger.warning("Cannot decode worktree snapshot metadata %s: %s", path, exc)
                return None
            try:
                return WorktreeSnapshotRecord.from_dict(json.loads(raw))
            except (ValueError, TypeError) as exc:
                logger.warning("Cannot parse worktree snapshot metadata %s: %s", path, exc)
                return None

    def delete(self, snapshot_id: str) -> bool:
        """Delete one metadata record after its matching git ref is removed."""
        try:
            path = self._path_for(snapshot_id)
        except ValueError:
            return False
        with file_mutation_locks([path]):
            try:
                path.unlink()
                return True
            except FileNotFoundError:
                return False
            except OSError:
                return False

    def list(
        self,
        conversation_id: str | None = None,
        *,
        repo_root: Path | None = None,
        limit: int = 100,
    ) -> list[WorktreeSnapshotRecord]:
        records: list[WorktreeSnapshotRecord] = []
        repo_root_key = canonical_file_path_key(repo_root) if repo_root is not None else None
        candidates: list[tuple[int, Path]] = []
        for path in self._root.glob("*.json"):
            try:
                candidates.append((path.stat().st_mtime_ns, path))
            except OSError:
                continue
        for _stamp, path in sorted(candidates, reverse=True):
            with file_mutation_locks([path]):
                try:
                    record = WorktreeSnapshotRecord.from_dict(json.loads(path.read_text(encoding="utf-8")))
                except (OSError, UnicodeDecodeError, ValueError, TypeError) as exc:
                    logger.warning("Cannot read worktree snapshot metadata %s: %s", path, exc)
                    continue
            if conversation_id and record.conversation_id != conversation_id:
                continue
            if repo_root_key is not None:
                try:
                    if canonical_file_path_key(record.main_repo_path) != repo_root_key:
                        continue
                except (OSError, RuntimeError, ValueError):
                    continue
            records.append(record)
            if len(records) >= limit:
                break
        return records

    def _path_for(self, snapshot_id: str) -> Path:
        clean = str(snapshot_id or "").strip()
        if not _SNAPSHOT_ID_RE.fullmatch(clean):
            raise ValueError("Invalid snapshot_id")
        return self._root / f"{clean}.json"
