"""Local diagnostic feedback archive, 4 MiB ring log buffer, and Guardian failure store.

Aligns 1:1 with Codex `codex-rs/feedback/src/{lib,archive,feedback_diagnostics,guardian}.rs`:
- 4 MiB in-process ring log buffer (`codex-logs.log`), secret-redacted.
- Bounded durable Guardian auto-review failure persistence (`auto-review-failures.jsonl`),
  with in-memory fallback when disk writes fail.
- Connectivity & proxy environment diagnostics (`codex-connectivity-diagnostics.txt`).
- Atomic noclobber bounded ZIP archive (`report.json`, `manifest.json`,
  `attachments/0000/<basename>`) enforcing 200 MiB uncompressed byte limit and
  128 attachment count limit, never overwriting an existing destination file.
"""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import json
import logging
import os
from pathlib import Path
import platform
import sys
import tempfile
import threading
from typing import Any, Sequence
from urllib.parse import urlsplit
from uuid import uuid4
import zipfile

from backend.atomic_io import atomic_write_text
from backend.config import DATA_ROOT
from backend.network.credential_broker import (
    AWS_CA_BUNDLE_ENV_KEY,
    BROKERED_CREDENTIALS_ENV_KEY,
    CUSTOM_CA_ENV_KEYS,
    PROXY_ATTRIBUTION_TOKEN_ENV_KEY,
    PROXY_ENV_KEYS,
)
from backend.secret_redaction import redact_diagnostic_text, redact_json_secrets

_SENSITIVE_PROXY_MARKER_KEYS: frozenset[str] = frozenset({
    BROKERED_CREDENTIALS_ENV_KEY,
    PROXY_ATTRIBUTION_TOKEN_ENV_KEY,
})
_CONNECTIVITY_CA_ENV_KEYS: tuple[str, ...] = (
    *CUSTOM_CA_ENV_KEYS,
    AWS_CA_BUNDLE_ENV_KEY,
    "SSL_CERT_DIR",
)

logger = logging.getLogger(__name__)

# Matches codex-rs/feedback/src/lib.rs:54 & archive.rs:24-30
RING_BUFFER_MAX_BYTES = 4 * 1024 * 1024
ARCHIVE_MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024
ARCHIVE_MAX_ATTACHMENTS = 128

# Matches codex-rs/feedback/src/guardian.rs bounded retention limits
MAX_GUARDIAN_REVIEW_BYTES = 512 * 1024
MAX_GUARDIAN_REVIEW_RECORDS = 100
MAX_GUARDIAN_REVIEW_RECORDS_PER_THREAD = 20

LOGS_ATTACHMENT_FILENAME = "codex-logs.log"
CONNECTIVITY_ATTACHMENT_FILENAME = "codex-connectivity-diagnostics.txt"
GUARDIAN_FAILURES_ATTACHMENT_FILENAME = "auto-review-failures.jsonl"


@dataclass(frozen=True)
class FeedbackAttachment:
    filename: str
    buffer: bytes
    content_type: str | None = None


# ---------------------------------------------------------------------------
# 1. 4 MiB in-process ring log buffer
# ---------------------------------------------------------------------------


class FeedbackRingLogBuffer:
    """Thread-safe byte-bounded ring buffer retaining the latest 4 MiB of backend logs."""

    def __init__(self, max_bytes: int = RING_BUFFER_MAX_BYTES) -> None:
        self.max_bytes = max(1024, int(max_bytes))
        self._lock = threading.Lock()
        self._chunks: deque[bytes] = deque()
        self._total_bytes = 0

    def append(self, text: str) -> None:
        if not text:
            return
        safe_line = redact_diagnostic_text(text)
        if not safe_line.endswith("\n"):
            safe_line += "\n"
        encoded = safe_line.encode("utf-8", errors="replace")
        if len(encoded) > self.max_bytes:
            encoded = encoded[-self.max_bytes:]
        with self._lock:
            while self._chunks and self._total_bytes + len(encoded) > self.max_bytes:
                removed = self._chunks.popleft()
                self._total_bytes -= len(removed)
            self._chunks.append(encoded)
            self._total_bytes += len(encoded)

    def snapshot_bytes(self) -> bytes:
        with self._lock:
            return b"".join(self._chunks)

    def clear(self) -> None:
        with self._lock:
            self._chunks.clear()
            self._total_bytes = 0


class _FeedbackRingLogHandler(logging.Handler):
    def __init__(self, ring: FeedbackRingLogBuffer) -> None:
        super().__init__()
        self._ring = ring
        self.setFormatter(
            logging.Formatter("%(asctime)s [%(levelname)s] %(name)s: %(message)s")
        )

    def emit(self, record: logging.LogRecord) -> None:
        try:
            self._ring.append(self.format(record))
        except Exception:
            pass


_PROCESS_RING_BUFFER = FeedbackRingLogBuffer(RING_BUFFER_MAX_BYTES)
_RING_HANDLER_LOCK = threading.Lock()
_RING_HANDLER: _FeedbackRingLogHandler | None = None


def install_feedback_log_handler() -> FeedbackRingLogBuffer:
    """Idempotently attach the 4 MiB ring buffer handler to the root logger."""
    global _RING_HANDLER
    with _RING_HANDLER_LOCK:
        if _RING_HANDLER is None:
            handler = _FeedbackRingLogHandler(_PROCESS_RING_BUFFER)
            logging.getLogger().addHandler(handler)
            _RING_HANDLER = handler
    return _PROCESS_RING_BUFFER


def snapshot_ring_logs() -> bytes:
    return _PROCESS_RING_BUFFER.snapshot_bytes()


# ---------------------------------------------------------------------------
# 2. Bounded durable Guardian auto-review failure store
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class GuardianFailureRecord:
    id: str
    thread_id: str
    created_at_ms: int
    raw_json_bytes: bytes


class _GuardianFailureMemoryBuffer:
    def __init__(self) -> None:
        self.records: deque[GuardianFailureRecord] = deque()
        self.bytes_total = 0
        self.discarded_records = 0

    def push(self, record: GuardianFailureRecord) -> None:
        entry_size = len(record.raw_json_bytes) + 1
        if entry_size > MAX_GUARDIAN_REVIEW_BYTES:
            self.discarded_records += 1
            return
        thread_count = sum(1 for item in self.records if item.thread_id == record.thread_id)
        if thread_count >= MAX_GUARDIAN_REVIEW_RECORDS_PER_THREAD:
            for idx, item in enumerate(self.records):
                if item.thread_id == record.thread_id:
                    removed = self.records[idx]
                    del self.records[idx]
                    self.bytes_total -= len(removed.raw_json_bytes) + 1
                    self.discarded_records += 1
                    break
        while self.records and (
            len(self.records) >= MAX_GUARDIAN_REVIEW_RECORDS
            or self.bytes_total + entry_size > MAX_GUARDIAN_REVIEW_BYTES
        ):
            removed = self.records.popleft()
            self.bytes_total -= len(removed.raw_json_bytes) + 1
            self.discarded_records += 1
        self.records.append(record)
        self.bytes_total += entry_size


_GUARDIAN_FAILURES_LOCK = threading.Lock()
_GUARDIAN_FAILURES = _GuardianFailureMemoryBuffer()


def _guardian_failures_store_path(state_dir: Path | None = None) -> Path:
    base = Path(state_dir) if state_dir is not None else DATA_ROOT
    return base / "feedback" / GUARDIAN_FAILURES_ATTACHMENT_FILENAME


def _serialize_guardian_failure_record(
    thread_id: str,
    payload: dict[str, Any],
) -> GuardianFailureRecord:
    clean_thread_id = str(thread_id or "").strip()
    record_id = str(payload.get("id") or payload.get("review_id") or uuid4().hex)
    created_at_ms = int(payload.get("created_at_ms") or payload.get("completed_at_ms") or int(datetime.now(timezone.utc).timestamp() * 1000))
    envelope = redact_json_secrets({
        **payload,
        "id": record_id,
        "thread_id": clean_thread_id,
        "created_at_ms": created_at_ms,
    }, for_diagnostics=True)
    encoded = json.dumps(envelope, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return GuardianFailureRecord(
        id=record_id,
        thread_id=clean_thread_id,
        created_at_ms=created_at_ms,
        raw_json_bytes=encoded,
    )


def _load_persisted_guardian_failures(store_path: Path) -> list[GuardianFailureRecord]:
    if not store_path.is_file():
        return []
    records: list[GuardianFailureRecord] = []
    try:
        raw_lines = store_path.read_bytes().splitlines()
    except OSError:
        return []
    for raw_line in raw_lines:
        stripped = raw_line.strip()
        if not stripped:
            continue
        try:
            parsed = json.loads(stripped.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            continue
        if not isinstance(parsed, dict):
            continue
        rec_id = str(parsed.get("id") or parsed.get("review_id") or "").strip() or uuid4().hex
        tid = str(parsed.get("thread_id") or parsed.get("conversation_id") or "").strip()
        created = int(parsed.get("created_at_ms") or 0)
        records.append(GuardianFailureRecord(id=rec_id, thread_id=tid, created_at_ms=created, raw_json_bytes=stripped))
    return records


def record_guardian_review_failure(
    thread_id: str,
    payload: dict[str, Any],
    *,
    state_dir: Path | None = None,
) -> GuardianFailureRecord:
    """Retain a failed Guardian review in memory and persist durably (bounded JSONL)."""
    record = _serialize_guardian_failure_record(thread_id, payload)
    store_path = _guardian_failures_store_path(state_dir)
    with _GUARDIAN_FAILURES_LOCK:
        _GUARDIAN_FAILURES.push(record)
        try:
            persisted = _load_persisted_guardian_failures(store_path)
            merged_buf = _GuardianFailureMemoryBuffer()
            seen_ids: set[str] = set()
            for item in [*persisted, record]:
                if item.id in seen_ids:
                    continue
                seen_ids.add(item.id)
                merged_buf.push(item)
            store_path.parent.mkdir(parents=True, exist_ok=True)
            content = "\n".join(
                item.raw_json_bytes.decode("utf-8", errors="replace")
                for item in merged_buf.records
            )
            atomic_write_text(store_path, (content + "\n") if content else "")
        except OSError as exc:
            logger.warning(
                "Failed to persist Guardian feedback to %s; retaining in-memory fallback: %s",
                store_path,
                exc,
            )
    return record


def guardian_review_failures(
    thread_ids: Sequence[str] | None = None,
    *,
    state_dir: Path | None = None,
) -> dict[str, Any]:
    """Recover bounded Guardian failure evidence, optionally scoped to thread subtree IDs."""
    store_path = _guardian_failures_store_path(state_dir)
    with _GUARDIAN_FAILURES_LOCK:
        mem_records = list(_GUARDIAN_FAILURES.records)
        discarded = _GUARDIAN_FAILURES.discarded_records
    persisted = _load_persisted_guardian_failures(store_path)

    combined_by_id: dict[str, GuardianFailureRecord] = {}
    for rec in [*persisted, *mem_records]:
        combined_by_id[rec.id] = rec
    ordered = sorted(combined_by_id.values(), key=lambda item: (item.created_at_ms, item.id))

    retained = _GuardianFailureMemoryBuffer()
    for rec in ordered:
        retained.push(rec)

    filter_set = {str(tid).strip() for tid in thread_ids if str(tid or "").strip()} if thread_ids is not None else None
    lines: list[bytes] = []
    matched_thread_ids: list[str] = []
    seen_threads: set[str] = set()
    for rec in retained.records:
        if filter_set is not None and rec.thread_id not in filter_set:
            continue
        lines.append(rec.raw_json_bytes + b"\n")
    for rec in reversed(retained.records):
        if filter_set is not None and rec.thread_id not in filter_set:
            continue
        if rec.thread_id and rec.thread_id not in seen_threads:
            seen_threads.add(rec.thread_id)
            matched_thread_ids.append(rec.thread_id)

    attachment = (
        FeedbackAttachment(
            filename=GUARDIAN_FAILURES_ATTACHMENT_FILENAME,
            buffer=b"".join(lines),
            content_type="application/x-ndjson",
        )
        if lines
        else None
    )
    return {
        "attachment": attachment,
        "thread_ids": matched_thread_ids,
        "process_discarded_records": discarded,
    }


def reset_guardian_failures_memory() -> None:
    """Clear in-memory Guardian failures buffer (used in isolated tests)."""
    with _GUARDIAN_FAILURES_LOCK:
        _GUARDIAN_FAILURES.records.clear()
        _GUARDIAN_FAILURES.bytes_total = 0
        _GUARDIAN_FAILURES.discarded_records = 0


# ---------------------------------------------------------------------------
# 3. Connectivity & proxy environment diagnostics
# ---------------------------------------------------------------------------


def _redact_url_credentials(raw: str) -> str:
    text = str(raw or "").strip()
    if not text:
        return "<unset>"
    try:
        parsed = urlsplit(text)
        if parsed.username or parsed.password:
            host = parsed.hostname or ""
            port = f":{parsed.port}" if parsed.port else ""
            scheme = f"{parsed.scheme}://" if parsed.scheme else ""
            return f"{scheme}[REDACTED]@{host}{port}{parsed.path}"
    except ValueError:
        pass
    return redact_diagnostic_text(text)


def collect_connectivity_diagnostics() -> bytes:
    """Generate redacted `codex-connectivity-diagnostics.txt` (1:1 with feedback_diagnostics.rs)."""
    lines = [
        f"generated_at: {datetime.now(timezone.utc).isoformat()}",
        f"platform: {sys.platform} ({platform.system()} {platform.release()} {platform.machine()})",
        f"python: {platform.python_version()}",
        "",
        "[proxy_environment]",
    ]
    any_proxy = False
    for key in PROXY_ENV_KEYS:
        val = os.environ.get(key)
        if val is not None and val.strip():
            any_proxy = True
            display = "[REDACTED]" if key in _SENSITIVE_PROXY_MARKER_KEYS else _redact_url_credentials(val)
            lines.append(f"{key}={display}")
    if not any_proxy:
        lines.append("(none configured)")

    lines.extend(["", "[tls_certificates]"])
    any_ca = False
    for key in _CONNECTIVITY_CA_ENV_KEYS:
        val = (os.environ.get(key) or "").strip()
        if val:
            any_ca = True
            exists = os.path.exists(val)
            lines.append(f"{key}={redact_diagnostic_text(val)} (exists={exists})")
    if not any_ca:
        lines.append("(system/certifi defaults)")

    return ("\n".join(lines) + "\n").encode("utf-8")


# ---------------------------------------------------------------------------
# 4. Atomic noclobber bounded ZIP archive writer
# ---------------------------------------------------------------------------


def _safe_attachment_basename(filename: str) -> str:
    if redact_diagnostic_text(filename) != filename:
        return "attachment"
    raw = str(filename or "").replace("\\", "/").rsplit("/", 1)[-1].strip()
    if not raw or raw in {".", ".."}:
        return "attachment"
    cleaned = "".join(ch if ch.isalnum() or ch in "._- " else "_" for ch in raw).strip()
    return cleaned or "attachment"


def _publish_noclobber(tmp_path: Path, target_path: Path) -> None:
    """Atomically publish tmp_path to target_path, failing with FileExistsError if target exists."""
    try:
        os.link(str(tmp_path), str(target_path))
    except FileExistsError:
        raise
    except OSError:
        # Fallback for filesystems without hardlink support (e.g. FAT/certain network mounts):
        # create exclusively via O_CREAT | O_EXCL and stream bytes + fsync.
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        if hasattr(os, "O_BINARY"):
            flags |= os.O_BINARY  # type: ignore[attr-defined]
        fd = os.open(str(target_path), flags, 0o600)
        try:
            with os.fdopen(fd, "wb") as dst, tmp_path.open("rb") as src:
                while chunk := src.read(65536):
                    dst.write(chunk)
                dst.flush()
                os.fsync(dst.fileno())
        except BaseException:
            try:
                target_path.unlink(missing_ok=True)
            except OSError:
                pass
            raise
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass


def _is_text_like(filename: str, content_type: str | None) -> bool:
    if content_type and any(
        token in content_type.lower()
        for token in ("text/", "json", "ndjson", "xml", "yaml")
    ):
        return True
    suffix = Path(filename).suffix.lower()
    return suffix in {".log", ".txt", ".json", ".jsonl", ".ndjson", ".toml", ".yaml", ".yml", ".md"}


def _read_extra_file_attachment(path: Path, remaining_bytes: int) -> FeedbackAttachment:
    if not path.is_file() or path.is_symlink():
        raise ValueError(f"selected attachment {path} is missing or non-regular")
    size = path.stat().st_size
    if size > remaining_bytes:
        raise ValueError(f"selected attachment {path} exceeds the remaining uncompressed size limit")
    raw = path.read_bytes()
    return FeedbackAttachment(filename=path.name, buffer=raw, content_type="text/plain")


def _redact_text_attachment(attachment: FeedbackAttachment) -> bytes:
    text = attachment.buffer.decode("utf-8", errors="replace")
    suffix = Path(attachment.filename).suffix.lower()
    content_type = (attachment.content_type or "").partition(";")[0].lower()

    def clean_record(raw: str) -> str:
        try:
            parsed = json.loads(raw)
        except (ValueError, RecursionError):
            return redact_diagnostic_text(raw)
        # A free-form HTTP header may be inside a JSON string. Mask that
        # string before serialization, so adjacent error fields survive.
        return json.dumps(redact_json_secrets(parsed, for_diagnostics=True), ensure_ascii=False)

    if suffix in {".ndjson", ".jsonl"} or "ndjson" in content_type:
        return "".join(clean_record(line) + "\n" for line in text.splitlines() if line.strip()).encode("utf-8")
    if suffix == ".json" or content_type.endswith(("/json", "+json")):
        return clean_record(text).encode("utf-8")
    return redact_diagnostic_text(text).encode("utf-8")


def save_feedback_archive(
    save_path: Path | str,
    report: dict[str, Any],
    attachments: Sequence[FeedbackAttachment | Path] = (),
    *,
    max_bytes: int = ARCHIVE_MAX_UNCOMPRESSED_BYTES,
    max_attachments: int = ARCHIVE_MAX_ATTACHMENTS,
) -> Path:
    """Write a bounded, redacted ZIP archive atomically without overwriting existing files."""
    target = Path(save_path)
    if not target.is_absolute():
        raise ValueError("feedback save path must be absolute")
    if target.exists():
        raise FileExistsError(f"feedback save path already exists: {target}")
    parent = target.parent
    if not parent.is_dir():
        raise FileNotFoundError(f"feedback save parent directory does not exist: {parent}")

    redacted_report = redact_json_secrets(report, for_diagnostics=True)
    report_bytes = (json.dumps(redacted_report, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    remaining = max(0, int(max_bytes))

    def _consume(data: bytes) -> bytes:
        nonlocal remaining
        if len(data) > remaining:
            raise ValueError("feedback archive exceeds the uncompressed size limit")
        remaining -= len(data)
        return data

    tmp_fd, tmp_name = tempfile.mkstemp(prefix=".minicode-feedback-", suffix=".zip.tmp", dir=str(parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(tmp_fd, "wb") as raw_file:
            with zipfile.ZipFile(raw_file, mode="w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
                zf.writestr("report.json", _consume(report_bytes))
                manifest: list[dict[str, Any]] = []
                for index, item in enumerate(attachments):
                    if index >= max_attachments:
                        raise ValueError("feedback archive exceeds the attachment count limit")
                    if isinstance(item, Path):
                        attachment = _read_extra_file_attachment(item, remaining)
                    else:
                        attachment = item
                    payload_bytes = attachment.buffer
                    if _is_text_like(attachment.filename, attachment.content_type):
                        payload_bytes = _redact_text_attachment(attachment)
                    basename = _safe_attachment_basename(attachment.filename)
                    entry = f"attachments/{index:04d}/{basename}"
                    zf.writestr(entry, _consume(payload_bytes))
                    manifest.append({
                        "entry": entry,
                        "filename": basename,
                        "contentType": attachment.content_type,
                    })
                manifest_bytes = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
                zf.writestr("manifest.json", _consume(manifest_bytes))
            raw_file.flush()
            os.fsync(raw_file.fileno())
        _publish_noclobber(tmp_path, target)
        return target
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def compute_feedback_prompt_hash(
    *,
    classification: str,
    reason: str | None,
    thread_id: str | None,
    tags: dict[str, str],
) -> str:
    payload = json.dumps(
        {
            "classification": classification,
            "reason": reason or "",
            "threadId": thread_id or "",
            "tags": sorted(tags.items()),
        },
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


# Attach the 4 MiB ring buffer automatically when the feedback module loads.
install_feedback_log_handler()
