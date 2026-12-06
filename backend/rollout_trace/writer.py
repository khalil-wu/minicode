"""1:1 Codex `rollout-trace/src/writer.rs` append-only local trace bundle writer."""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from pathlib import Path
from typing import Any, TextIO

from backend.atomic_io import atomic_write_text
from backend.rollout_trace.models import (
    CODEX_ROLLOUT_TRACE_ROOT_ENV,
    MANIFEST_FILE_NAME,
    MINICODE_ROLLOUT_TRACE_ROOT_ENV,
    PAYLOADS_DIR_NAME,
    RAW_EVENT_LOG_FILE_NAME,
    RAW_TRACE_EVENT_SCHEMA_VERSION,
    RawPayloadKind,
    RawPayloadRef,
    RawTraceEvent,
    RawTraceEventContext,
    RolloutTraceError,
    TraceBundleManifest,
)

logger = logging.getLogger(__name__)


def unix_time_ms() -> int:
    return int(time.time() * 1000)


def resolve_rollout_trace_root() -> Path | None:
    """Resolve local trace bundle root from `MINICODE_ROLLOUT_TRACE_ROOT` or `CODEX_ROLLOUT_TRACE_ROOT`."""
    for env_name in (MINICODE_ROLLOUT_TRACE_ROOT_ENV, CODEX_ROLLOUT_TRACE_ROOT_ENV):
        raw = os.environ.get(env_name)
        if raw is not None and raw.strip():
            return Path(raw.strip()).expanduser().resolve()
    return None


class TraceWriter:
    """Thread-safe append-only writer for a local rollout trace bundle.

    Mirrors Codex `TraceWriter` invariants:
    - Payload files are always written and flushed BEFORE the event referencing them.
    - Any write failure latches an error, rejecting further recording and suppressing
      the final `recording_completed` closing marker on `close()`.
    """

    def __init__(
        self,
        *,
        bundle_dir: Path,
        manifest: TraceBundleManifest,
        payloads_dir: Path,
        event_log: TextIO,
    ) -> None:
        self.bundle_dir = bundle_dir
        self.manifest = manifest
        self._payloads_dir = payloads_dir
        self._event_log: TextIO | None = event_log
        self._next_seq = 1
        self._next_payload_ordinal = 1
        self._error: str | None = None
        self._closed = False
        self._lock = threading.RLock()

    @classmethod
    def create(
        cls,
        bundle_dir: Path | str,
        *,
        trace_id: str,
        rollout_id: str,
        root_thread_id: str,
    ) -> TraceWriter:
        resolved = Path(bundle_dir).expanduser().resolve()
        payloads_dir = resolved / PAYLOADS_DIR_NAME
        payloads_dir.mkdir(parents=True, exist_ok=True)

        started_at = unix_time_ms()
        manifest = TraceBundleManifest.new(
            trace_id=trace_id,
            rollout_id=rollout_id,
            root_thread_id=root_thread_id,
            started_at_unix_ms=started_at,
        )
        event_log_path = resolved / RAW_EVENT_LOG_FILE_NAME
        try:
            event_log = open(event_log_path, "x", encoding="utf-8")
        except OSError as exc:
            raise RolloutTraceError(f"failed to create trace event log {event_log_path}: {exc}") from exc

        try:
            atomic_write_text(
                resolved / MANIFEST_FILE_NAME,
                json.dumps(manifest.to_dict(), indent=2, ensure_ascii=False) + "\n",
            )
        except Exception as exc:
            event_log.close()
            raise RolloutTraceError(f"failed to write trace manifest: {exc}") from exc

        return cls(
            bundle_dir=resolved,
            manifest=manifest,
            payloads_dir=payloads_dir,
            event_log=event_log,
        )

    def _check_unlocked(self) -> None:
        if self._error is not None:
            raise RolloutTraceError(f"rollout recording failed: {self._error}")
        if self._closed or self._event_log is None:
            raise RolloutTraceError("rollout trace writer is closed")

    def _latch_error_unlocked(self, exc: Exception) -> None:
        message = str(exc) or repr(exc)
        logger.error("rollout recording failed: %s", message)
        self._error = message

    def check(self) -> None:
        with self._lock:
            if self._error is not None:
                raise RolloutTraceError(f"rollout recording failed: {self._error}")

    def write_json_payload(self, kind: RawPayloadKind | str, value: Any) -> RawPayloadRef:
        parsed_kind = RawPayloadKind.parse(kind)
        with self._lock:
            self._check_unlocked()
            ordinal = self._next_payload_ordinal
            self._next_payload_ordinal += 1
            raw_payload_id = f"raw_payload:{ordinal}"
            relative_path = f"{PAYLOADS_DIR_NAME}/{ordinal}.json"
            absolute_path = self._payloads_dir / f"{ordinal}.json"
            try:
                encoded = json.dumps(value, indent=2, ensure_ascii=False)
                with open(absolute_path, "w", encoding="utf-8") as handle:
                    handle.write(encoded)
                    handle.flush()
            except Exception as exc:
                self._latch_error_unlocked(exc)
                raise RolloutTraceError(f"failed to write payload {absolute_path}: {exc}") from exc
            return RawPayloadRef(
                raw_payload_id=raw_payload_id,
                kind=parsed_kind,
                path=relative_path,
            )

    def append(self, payload: dict[str, Any]) -> RawTraceEvent:
        return self.append_with_context(RawTraceEventContext(), payload)

    def append_with_context(
        self,
        context: RawTraceEventContext,
        payload: dict[str, Any],
    ) -> RawTraceEvent:
        if not isinstance(payload, dict) or not isinstance(payload.get("type"), str):
            raise RolloutTraceError("raw trace event payload must include string 'type'")
        with self._lock:
            self._check_unlocked()
            assert self._event_log is not None
            event = RawTraceEvent(
                schema_version=RAW_TRACE_EVENT_SCHEMA_VERSION,
                seq=self._next_seq,
                wall_time_unix_ms=unix_time_ms(),
                rollout_id=self.manifest.rollout_id,
                thread_id=context.thread_id,
                codex_turn_id=context.codex_turn_id,
                payload=payload,
            )
            try:
                line = json.dumps(event.to_dict(), ensure_ascii=False, separators=(",", ":"))
                self._event_log.write(line + "\n")
                self._event_log.flush()
            except Exception as exc:
                self._latch_error_unlocked(exc)
                raise RolloutTraceError(f"failed to append trace event: {exc}") from exc
            self._next_seq += 1
            return event

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            try:
                if self._error is None and self._event_log is not None:
                    self.append({"type": "recording_completed"})
            except Exception:
                # Error is already latched; never raise during recorder finalization.
                pass
            finally:
                self._closed = True
                if self._event_log is not None:
                    try:
                        self._event_log.close()
                    except Exception:
                        pass
                    self._event_log = None

    def __enter__(self) -> TraceWriter:
        return self

    def __exit__(self, *_exc_info: Any) -> None:
        self.close()
