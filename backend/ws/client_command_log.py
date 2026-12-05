from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from backend.atomic_io import atomic_write_text, canonical_file_path_key
from backend.ws.session_key import is_valid_session_storage_key, session_storage_key
from filelock import FileLock

logger = logging.getLogger(__name__)

CLIENT_COMMAND_DEDUP_MAX_AGE_SECONDS = 86_400.0
RECENT_CLIENT_COMMAND_IDS_MAX = 2_000
_MAX_CORRUPT_LOG_BYTES = 256 * 1024
_PATH_LOCKS_GUARD = threading.Lock()
_PATH_LOCKS: dict[str, tuple[threading.RLock, int]] = {}
_PARTIAL_COMMAND_ID_PATTERN = re.compile(
    r'"client_command_id"\s*:\s*"([A-Za-z0-9_.:-]{1,128})'
)
_PARTIAL_CREATED_AT_PATTERN = re.compile(
    r'"created_at"\s*:\s*([0-9]+(?:\.[0-9]+)?)'
)


@contextmanager
def _acquire_path_lock(path: Path):
    key = canonical_file_path_key(path)
    with _PATH_LOCKS_GUARD:
        entry = _PATH_LOCKS.get(key)
        if entry is None:
            lock = threading.RLock()
            _PATH_LOCKS[key] = (lock, 1)
        else:
            lock, refcount = entry
            _PATH_LOCKS[key] = (lock, refcount + 1)
    try:
        with lock:
            yield
    finally:
        with _PATH_LOCKS_GUARD:
            current = _PATH_LOCKS.get(key)
            if current is not None:
                cur_lock, refcount = current
                if refcount <= 1:
                    _PATH_LOCKS.pop(key, None)
                else:
                    _PATH_LOCKS[key] = (cur_lock, refcount - 1)


def _lock_file_path(path: Path) -> Path:
    return path.with_name(f".{path.name}.mutation.lock")


def _process_lock(path: Path) -> FileLock:
    return FileLock(str(_lock_file_path(path)), timeout=60, preserve_lock_file=os.name == "nt")


class ClientCommandDedupStore:
    """Small JSONL-backed recent client command id store.

    This is not a durable command queue. It only preserves the idempotency
    window across WebSocketSession object recreation so resent commands do not
    re-run obvious side effects after a reconnect/backend refresh.
    """

    def __init__(self, *, session_id: str, root_dir: Path, storage_key: str | None = None) -> None:
        self.session_id = session_id
        self.root_dir = Path(root_dir)
        if storage_key is not None:
            if not is_valid_session_storage_key(storage_key):
                raise ValueError("Invalid client command storage key")
            safe_session_id = storage_key
        else:
            safe_session_id = session_storage_key(session_id)
        self.path = self.root_dir / f"{safe_session_id}.jsonl"
        self.last_load_error: dict[str, str] | None = None

    @contextmanager
    def _locked(self):
        with _acquire_path_lock(self.path):
            with _process_lock(self.path):
                yield

    def _file_size_unlocked(self) -> int:
        try:
            return self.path.stat().st_size
        except OSError:
            return 0

    def _backup_corrupt_unlocked(self) -> None:
        backup_path = self.path.with_name(f"{self.path.name}.corrupt")
        if backup_path.exists():
            return
        try:
            raw = self.path.read_bytes()[:_MAX_CORRUPT_LOG_BYTES]
            backup_path.write_bytes(raw)
        except OSError:
            pass

    def load_ids(
        self,
        *,
        limit: int,
        max_age_seconds: float = CLIENT_COMMAND_DEDUP_MAX_AGE_SECONDS,
    ) -> list[str]:
        if limit <= 0:
            return []

        with self._locked():
            records, should_rewrite, malformed_line_seen = self._read_records_unlocked(max_age_seconds)
            retained = records[-limit:]
            exceeded_bounds = (
                len(records) > limit
                or self._file_size_unlocked() > _MAX_CORRUPT_LOG_BYTES
            )
            should_rewrite = should_rewrite or len(records) > limit
            if should_rewrite and (not malformed_line_seen or exceeded_bounds):
                try:
                    if malformed_line_seen:
                        self._backup_corrupt_unlocked()
                    self._rewrite_records_unlocked(retained)
                except OSError as exc:
                    logger.debug("Failed to compact client command log for %s: %s", self.session_id, exc)
            return [record["client_command_id"] for record in retained]

    def _read_records_unlocked(self, max_age_seconds: float) -> tuple[list[dict[str, Any]], bool, bool]:
        self.last_load_error = None
        if not self.path.exists():
            return [], False, False
        now = time.time()
        try:
            file_mtime = float(self.path.stat().st_mtime)
        except OSError:
            file_mtime = now
        records: dict[str, dict[str, Any]] = {}
        should_rewrite = False
        malformed_line_seen = False
        try:
            with self.path.open("rb") as handle:
                for line_number, line in enumerate(handle, start=1):
                    raw = line.strip()
                    if not raw:
                        should_rewrite = True
                        continue
                    try:
                        payload = json.loads(raw.decode("utf-8"))
                    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                        malformed_line_seen = True
                        decoded_lossy = raw.decode("utf-8", errors="replace")
                        matched = _PARTIAL_COMMAND_ID_PATTERN.search(decoded_lossy)
                        recovered = _clean_command_id(matched.group(1) if matched else "")
                        if recovered:
                            ts_match = _PARTIAL_CREATED_AT_PATTERN.search(decoded_lossy)
                            recovered_ts = float(ts_match.group(1)) if ts_match else file_mtime
                            if max_age_seconds > 0 and now - recovered_ts > max_age_seconds:
                                should_rewrite = True
                            else:
                                records.pop(recovered, None)
                                records[recovered] = {
                                    "client_command_id": recovered,
                                    "created_at": recovered_ts,
                                }
                        self.last_load_error = {
                            "path": str(self.path),
                            "reason": "invalid_utf8" if isinstance(exc, UnicodeDecodeError) else "malformed_json",
                            "line": str(line_number),
                        }
                        logger.error(
                            "Malformed client command log line in %s (line %s); "
                            "preserving forensic evidence and recovering any visible command id.",
                            self.path, line_number,
                        )
                        continue
                    command_id = _clean_command_id(payload.get("client_command_id") if isinstance(payload, dict) else "")
                    if not command_id:
                        malformed_line_seen = True
                        self.last_load_error = {"path": str(self.path), "reason": "invalid_record", "line": str(line_number)}
                        continue
                    created_at = payload.get("created_at")
                    if not isinstance(created_at, (int, float)):
                        created_at = file_mtime
                    if max_age_seconds > 0 and now - float(created_at) > max_age_seconds:
                        should_rewrite = True
                        continue
                    if command_id in records:
                        should_rewrite = True
                        records.pop(command_id)
                    records[command_id] = {"client_command_id": command_id, "created_at": created_at}
        except OSError as exc:
            self.last_load_error = {"path": str(self.path), "reason": type(exc).__name__, "detail": str(exc)}
            logger.debug("Failed to load client command log for %s: %s", self.session_id, exc)
            return list(records.values()), False, True
        return list(records.values()), should_rewrite, malformed_line_seen

    def append(self, client_command_id: str, *, command_type: str = "") -> None:
        command_id = _clean_command_id(client_command_id)
        if not command_id:
            return
        with self._locked():
            self.root_dir.mkdir(parents=True, exist_ok=True)
            payload: dict[str, Any] = {
                "client_command_id": command_id,
                "command_type": str(command_type or "")[:128],
                "created_at": time.time(),
            }
            with self.path.open("a+b") as handle:
                handle.seek(0, os.SEEK_END)
                if handle.tell():
                    handle.seek(-1, os.SEEK_END)
                    if handle.read(1) != b"\n":
                        handle.write(b"\n")
                handle.write((json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"))
                handle.flush()
                os.fsync(handle.fileno())

    def rewrite_ids(self, client_command_ids: list[str]) -> None:
        with self._locked():
            records, _, malformed = self._read_records_unlocked(0)
            if malformed:
                if (
                    self._file_size_unlocked() <= _MAX_CORRUPT_LOG_BYTES
                    and len(records) <= RECENT_CLIENT_COMMAND_IDS_MAX
                ):
                    return
                self._backup_corrupt_unlocked()
            previous = {record["client_command_id"]: record for record in records}
            now = time.time()
            retained = []
            for command_id in client_command_ids:
                clean = _clean_command_id(command_id)
                if clean:
                    retained.append(previous.get(clean, {"client_command_id": clean, "created_at": now}))
            self._rewrite_records_unlocked(retained)

    def _rewrite_records_unlocked(self, records: list[dict[str, Any]]) -> None:
        lines = [json.dumps(record, ensure_ascii=False, separators=(",", ":")) for record in records]
        atomic_write_text(self.path, "".join(f"{line}\n" for line in lines))


def _clean_command_id(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    command_id = value.strip()[:128]
    if not command_id:
        return ""
    if not all(char.isalnum() or char in {"_", "-", ":", "."} for char in command_id):
        return ""
    return command_id


def cleanup_stale_client_command_logs(
    root_dir: Path,
    *,
    now: float | None = None,
    max_age_seconds: float = CLIENT_COMMAND_DEDUP_MAX_AGE_SECONDS,
) -> int:
    """Delete session logs whose entire idempotency window has expired."""

    root = Path(root_dir)
    if not root.exists() or max_age_seconds <= 0:
        return 0
    cutoff = float(time.time() if now is None else now) - float(max_age_seconds)
    removed = 0
    for path in root.glob("*.jsonl"):
        removed_this = False
        with _acquire_path_lock(path):
            with _process_lock(path):
                try:
                    if path.stat().st_mtime >= cutoff:
                        continue
                    path.unlink(missing_ok=True)
                    path.with_name(f"{path.name}.corrupt").unlink(missing_ok=True)
                    removed += 1
                    removed_this = True
                except OSError as exc:
                    logger.debug("Failed to clean stale client command log %s: %s", path, exc)
            if removed_this:
                try:
                    _lock_file_path(path).unlink(missing_ok=True)
                except OSError:
                    pass
    return removed
