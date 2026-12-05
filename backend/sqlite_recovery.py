"""Recoverable SQLite startup guard for MiniCode runtime state databases.

Aligns 1:1 with Codex `codex-rs/cli/src/state_db_recovery.rs`:
- Distinguishes cross-process lock contention (never wipes or moves DB) from
  database corruption / malformed pages / blocking filesystem entries.
- On corruption, atomically moves the database and its `-wal`/`-shm`/`-journal`
  sidecars into `<parent>/db-backups/<timestamp>-<id>/` before rebuilding a fresh
  database and recording a bounded diagnostic recovery event.
"""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
import logging
import os
from pathlib import Path
import shutil
import sqlite3
import threading
from typing import Any, Callable
from uuid import uuid4

logger = logging.getLogger(__name__)

_LOCK_ERROR_MARKERS = (
    "database is locked",
    "database table is locked",
    "database schema is locked",
    "database is busy",
    "locking protocol",
    "sqlite_busy",
    "sqlite_locked",
)

_CORRUPTION_ERROR_MARKERS = (
    "database disk image is malformed",
    "file is not a database",
    "file is encrypted or is not a database",
    "database schema is malformed",
    "malformed",
    "corrupt",
    "not a database",
    "disk i/o error",
    "unable to open database file",
    "not a directory",
    "is a directory",
)

_RECENT_RECOVERIES_LOCK = threading.Lock()
_RECENT_RECOVERIES: deque[dict[str, Any]] = deque(maxlen=32)


class SqliteLockContentionError(sqlite3.OperationalError):
    """Raised when another process holds an incompatible SQLite lock."""

    def __init__(self, db_path: Path, detail: str) -> None:
        self.db_path = Path(db_path)
        self.detail = detail
        super().__init__(
            f"Local state database '{self.db_path.name}' is currently locked by another process "
            f"({detail}). Quit any other MiniCode instances using this data directory and retry."
        )


@dataclass(frozen=True)
class RuntimeDbBackup:
    original_path: Path
    backup_path: Path


def sqlite_error_detail_is_lock(detail: str) -> bool:
    lower = str(detail or "").lower()
    return any(marker in lower for marker in _LOCK_ERROR_MARKERS)


def is_sqlite_lock_error(exc: BaseException) -> bool:
    if isinstance(exc, SqliteLockContentionError):
        return True
    if not isinstance(exc, sqlite3.Error):
        return False
    code = getattr(exc, "sqlite_errorcode", None)
    if code in {5, 6}:  # SQLITE_BUSY = 5, SQLITE_LOCKED = 6
        return True
    return sqlite_error_detail_is_lock(str(exc))


def is_sqlite_corruption_error(exc: BaseException, db_path: Path | None = None) -> bool:
    if is_sqlite_lock_error(exc):
        return False
    if db_path is not None and sqlite_home_is_blocking_file(db_path):
        return True
    if isinstance(exc, sqlite3.DatabaseError):
        lower = str(exc).lower()
        if any(marker in lower for marker in _CORRUPTION_ERROR_MARKERS):
            return True
        code = getattr(exc, "sqlite_errorcode", None)
        if code in {11, 26}:  # SQLITE_CORRUPT = 11, SQLITE_NOTADB = 26
            return True
    if isinstance(exc, OSError):
        lower = str(exc).lower()
        if any(marker in lower for marker in ("not a directory", "is a directory", "file exists")):
            return True
    return False


def sqlite_home_is_blocking_file(db_path: Path) -> bool:
    """Return True if the DB path is a directory or its parent directory is a regular file."""
    try:
        if db_path.exists() and db_path.is_dir():
            return True
        parent = db_path.parent
        if parent.exists() and parent.is_file():
            return True
    except OSError:
        return False
    return False


def _record_recovery_event(
    *,
    db_path: Path,
    backup_dir: Path | None,
    reason: str,
    backups: list[RuntimeDbBackup],
) -> None:
    event = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "database": db_path.name,
        "backup_dir": str(backup_dir) if backup_dir is not None else None,
        "files_moved": len(backups),
        "reason": reason[:240],
    }
    with _RECENT_RECOVERIES_LOCK:
        _RECENT_RECOVERIES.append(event)


def recent_sqlite_recoveries() -> list[dict[str, Any]]:
    with _RECENT_RECOVERIES_LOCK:
        return [dict(item) for item in _RECENT_RECOVERIES]


def backup_runtime_db_for_fresh_start(db_path: Path, *, reason: str = "") -> tuple[Path | None, list[RuntimeDbBackup]]:
    """Move a corrupt DB (and its `-wal`/`-shm`/`-journal` sidecars) into `db-backups/<ts>/`."""
    path = Path(db_path)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    tag = f"{stamp}-{uuid4().hex[:8]}"
    backups: list[RuntimeDbBackup] = []

    # Handle blocking regular file at db_path.parent first.
    parent = path.parent
    if parent.exists() and parent.is_file():
        backup_dir = parent.parent / "db-backups" / tag
        backup_dir.mkdir(parents=True, exist_ok=True)
        dest = backup_dir / f"{parent.name}.blocking-file"
        shutil.move(str(parent), str(dest))
        backups.append(RuntimeDbBackup(original_path=parent, backup_path=dest))
        _record_recovery_event(
            db_path=path,
            backup_dir=backup_dir,
            reason=reason or "blocking file at database parent path",
            backups=backups,
        )
        return backup_dir, backups

    candidates = [
        path,
        path.with_name(f"{path.name}-wal"),
        path.with_name(f"{path.name}-shm"),
        path.with_name(f"{path.name}-journal"),
    ]
    existing = [candidate for candidate in candidates if candidate.exists() or candidate.is_symlink()]
    if not existing:
        return None, backups

    backup_dir = parent / "db-backups" / tag
    backup_dir.mkdir(parents=True, exist_ok=True)
    for src in existing:
        dest = backup_dir / src.name
        try:
            shutil.move(str(src), str(dest))
            backups.append(RuntimeDbBackup(original_path=src, backup_path=dest))
        except OSError as exc:
            logger.warning("Failed to move corrupt SQLite artifact %s to %s: %s", src, dest, exc)
    _record_recovery_event(
        db_path=path,
        backup_dir=backup_dir,
        reason=reason or "sqlite corruption detected",
        backups=backups,
    )
    return backup_dir, backups


def _quick_check_connection(connection: sqlite3.Connection) -> None:
    row = connection.execute("PRAGMA quick_check(1)").fetchone()
    if row is None:
        return
    status = str(row[0] or "").strip().lower()
    if status != "ok":
        raise sqlite3.DatabaseError(f"database disk image is malformed (quick_check={status})")


def open_recoverable_sqlite(
    db_path: Path | str,
    *,
    initializer: Callable[[sqlite3.Connection], Any],
    connect_kwargs: dict[str, Any] | None = None,
    verify_quick_check: bool = True,
) -> tuple[sqlite3.Connection, Path | None]:
    """Open and initialize a SQLite DB with automatic corruption backup + fresh rebuild.

    - Lock contention raises ``SqliteLockContentionError`` without touching files.
    - Schema downgrade or other non-corruption ``RuntimeError`` propagates untouched.
    - Corruption or blocking files trigger atomic backup into ``db-backups/<ts>/`` and
      one fresh rebuild attempt.
    """
    path = Path(db_path)
    kwargs = dict(connect_kwargs or {})

    def _attempt_open() -> sqlite3.Connection:
        if sqlite_home_is_blocking_file(path):
            raise sqlite3.DatabaseError(
                f"SQLite path blocked by incompatible filesystem entry: {path}"
            )
        path.parent.mkdir(parents=True, exist_ok=True)
        preexisting = path.is_file() and path.stat().st_size > 0
        connection = sqlite3.connect(str(path), **kwargs)
        try:
            connection.row_factory = sqlite3.Row
            busy_timeout_ms = max(1, int(float(kwargs.get("timeout", 5.0)) * 1000))
            connection.execute(f"PRAGMA busy_timeout = {busy_timeout_ms}")
            if verify_quick_check and preexisting:
                _quick_check_connection(connection)
            initializer(connection)
            return connection
        except BaseException:
            try:
                connection.close()
            except Exception:
                pass
            raise

    try:
        return _attempt_open(), None
    except Exception as exc:
        if is_sqlite_lock_error(exc):
            raise SqliteLockContentionError(path, str(exc)) from exc
        if not is_sqlite_corruption_error(exc, path):
            raise
        logger.warning(
            "Detected damaged local SQLite database at %s (%s); moving aside into backup folder and rebuilding.",
            path,
            exc,
        )
        backup_dir, _backups = backup_runtime_db_for_fresh_start(path, reason=str(exc))
        try:
            return _attempt_open(), backup_dir
        except Exception as retry_exc:
            if is_sqlite_lock_error(retry_exc):
                raise SqliteLockContentionError(path, str(retry_exc)) from retry_exc
            raise


def quick_check_sqlite_readonly(db_path: Path) -> dict[str, Any]:
    """Non-destructive bounded integrity check used by Doctor health diagnostics."""
    path = Path(db_path)
    if not path.exists():
        return {"exists": False, "status": "ok", "detail": "not yet created"}
    if sqlite_home_is_blocking_file(path):
        return {"exists": True, "status": "fail", "detail": "blocked by incompatible filesystem entry"}
    try:
        from urllib.parse import quote
        uri = f"file:{quote(path.as_posix(), safe='/:')}?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=2.0)
        try:
            conn.execute("PRAGMA busy_timeout = 2000")
            row = conn.execute("PRAGMA quick_check(1)").fetchone()
            result = str(row[0] or "").strip() if row else "ok"
            size_bytes = path.stat().st_size if path.is_file() else 0
            if result.lower() == "ok":
                return {"exists": True, "status": "ok", "sizeBytes": size_bytes, "detail": "ok"}
            return {"exists": True, "status": "fail", "sizeBytes": size_bytes, "detail": f"quick_check={result}"}
        finally:
            conn.close()
    except sqlite3.Error as exc:
        if is_sqlite_lock_error(exc):
            return {"exists": True, "status": "warning", "detail": f"locked: {exc}"}
        return {"exists": True, "status": "fail", "detail": str(exc)}
    except OSError as exc:
        return {"exists": True, "status": "fail", "detail": str(exc)}
