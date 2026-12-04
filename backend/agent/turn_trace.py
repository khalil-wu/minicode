"""Opt-in per-turn latency tracing.

Enabled only when ``MINICODE_TURN_TRACE=1``.  Every call site that shares a key
(the conversation owning the turn) logs against one origin, so the marks form a
single ordered timeline: agent loop entry, iteration admission, per-iteration
preparation, provider dispatch, first provider event.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
import logging
import os
import time
from typing import Any
from uuid import uuid4

logger = logging.getLogger("backend.agent.turn_trace")

ENABLED = os.getenv("MINICODE_TURN_TRACE") == "1"
MAX_TRACE_SPANS = 512

_traces: dict[str, "TurnTrace"] = {}


def _otlp_traces_enabled() -> bool:
    try:
        from backend.agent.otlp_exporter import resolve_otlp_endpoint

        return bool(resolve_otlp_endpoint("traces"))
    except Exception:
        return False


@dataclass(frozen=True, slots=True)
class CriticalPathSpan:
    span_id: str
    kind: str
    name: str
    start_ms: float
    end_ms: float
    depends_on: tuple[str, ...] = ()
    parent_span_id: str | None = None

    @property
    def duration_ms(self) -> float:
        return max(0.0, float(self.end_ms) - float(self.start_ms))

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "span_id": self.span_id,
            "kind": self.kind,
            "name": self.name,
            "start_ms": float(self.start_ms),
            "end_ms": float(self.end_ms),
            "duration_ms": round(self.duration_ms, 3),
            "depends_on": list(self.depends_on),
        }
        if self.parent_span_id:
            payload["parent_span_id"] = self.parent_span_id
        return payload


@dataclass(frozen=True, slots=True)
class CriticalPathSummary:
    span_count: int
    wall_clock_ms: float
    total_work_ms: float
    critical_path_ms: float
    parallelism_ratio: float
    critical_path_ids: tuple[str, ...]
    by_kind_ms: dict[str, float]
    critical_by_kind_ms: dict[str, float]

    def to_dict(self) -> dict[str, Any]:
        return {
            "span_count": self.span_count,
            "wall_clock_ms": self.wall_clock_ms,
            "total_work_ms": self.total_work_ms,
            "critical_path_ms": self.critical_path_ms,
            "parallelism_ratio": self.parallelism_ratio,
            "critical_path_ids": list(self.critical_path_ids),
            "by_kind_ms": dict(self.by_kind_ms),
            "critical_by_kind_ms": dict(self.critical_by_kind_ms),
        }


def _merged_interval_duration_ms(spans: Sequence[CriticalPathSpan]) -> float:
    intervals = sorted(
        (float(span.start_ms), max(float(span.start_ms), float(span.end_ms)))
        for span in spans
    )
    if not intervals:
        return 0.0
    total = 0.0
    cur_start, cur_end = intervals[0]
    for start, end in intervals[1:]:
        if start <= cur_end:
            if end > cur_end:
                cur_end = end
        else:
            total += cur_end - cur_start
            cur_start, cur_end = start, end
    total += cur_end - cur_start
    return round(total, 3)


def compute_critical_path_timing(spans: Sequence[CriticalPathSpan]) -> CriticalPathSummary:
    """Compute wall clock, total work, and longest dependency critical path for a DAG."""
    if not spans:
        return CriticalPathSummary(
            span_count=0,
            wall_clock_ms=0.0,
            total_work_ms=0.0,
            critical_path_ms=0.0,
            parallelism_ratio=1.0,
            critical_path_ids=(),
            by_kind_ms={},
            critical_by_kind_ms={},
        )

    span_by_id: dict[str, CriticalPathSpan] = {}
    order: list[str] = []
    for span in spans:
        if span.span_id not in span_by_id:
            order.append(span.span_id)
        span_by_id[span.span_id] = span

    by_kind_ms: dict[str, float] = {}
    total_work = 0.0
    for span in span_by_id.values():
        dur = span.duration_ms
        total_work += dur
        by_kind_ms[span.kind] = round(by_kind_ms.get(span.kind, 0.0) + dur, 3)

    wall_clock_ms = _merged_interval_duration_ms(list(span_by_id.values()))
    total_work_ms = round(total_work, 3)

    # Three-color DFS produces a valid topological order while ignoring cycle edges.
    state: dict[str, int] = {}  # 0/absent=unvisited, 1=visiting, 2=visited
    topo: list[str] = []
    acyclic_preds: dict[str, list[str]] = {sid: [] for sid in order}

    def dfs(node_id: str) -> None:
        state[node_id] = 1
        for dep in span_by_id[node_id].depends_on:
            if dep == node_id or dep not in span_by_id:
                continue
            dep_state = state.get(dep, 0)
            if dep_state == 1:
                continue
            acyclic_preds[node_id].append(dep)
            if dep_state == 0:
                dfs(dep)
        state[node_id] = 2
        topo.append(node_id)

    for sid in order:
        if state.get(sid, 0) == 0:
            dfs(sid)

    best_len: dict[str, float] = {}
    parent: dict[str, str | None] = {}
    best_end_id = order[0]
    best_total = -1.0

    for sid in topo:
        dur = span_by_id[sid].duration_ms
        best_prev: str | None = None
        best_prev_len = 0.0
        for dep in acyclic_preds[sid]:
            cand = best_len.get(dep, 0.0)
            if best_prev is None or cand > best_prev_len:
                best_prev = dep
                best_prev_len = cand
        cur_len = best_prev_len + dur
        best_len[sid] = cur_len
        parent[sid] = best_prev
        if cur_len > best_total:
            best_total = cur_len
            best_end_id = sid

    path_ids: list[str] = []
    cursor: str | None = best_end_id
    while cursor is not None:
        path_ids.append(cursor)
        cursor = parent.get(cursor)
    path_ids.reverse()

    critical_by_kind_ms: dict[str, float] = {}
    for sid in path_ids:
        span = span_by_id[sid]
        critical_by_kind_ms[span.kind] = round(
            critical_by_kind_ms.get(span.kind, 0.0) + span.duration_ms,
            3,
        )

    critical_path_ms = round(max(0.0, best_total), 3)
    parallelism_ratio = round(total_work_ms / wall_clock_ms, 3) if wall_clock_ms > 0 else 1.0
    return CriticalPathSummary(
        span_count=len(span_by_id),
        wall_clock_ms=wall_clock_ms,
        total_work_ms=total_work_ms,
        critical_path_ms=critical_path_ms,
        parallelism_ratio=parallelism_ratio,
        critical_path_ids=tuple(path_ids),
        by_kind_ms=by_kind_ms,
        critical_by_kind_ms=critical_by_kind_ms,
    )


class TurnTrace:
    def __init__(self, label: str) -> None:
        self.label = label
        self.trace_id = uuid4().hex
        self.started = time.monotonic()
        self.started_epoch_ns = time.time_ns()
        self.last = self.started
        self.root_span_id = f"turn_root:{label}"
        self._marks: list[tuple[str, float]] = []
        self._spans: list[CriticalPathSpan] = []
        try:
            from backend.agent.otlp_exporter import register_otlp_event_loop

            register_otlp_event_loop()
        except Exception:
            pass

    def traceparent(self, span_id: str | None = None) -> str:
        from backend.agent.otlp_exporter import format_traceparent

        return format_traceparent(self.trace_id, span_id or self.root_span_id)

    def root_span(self, *, end_ms: float | None = None) -> CriticalPathSpan:
        resolved_end = (
            round(max(0.0, float(end_ms)), 3)
            if end_ms is not None
            else round(max(0.0, (time.monotonic() - self.started) * 1000.0), 3)
        )
        return CriticalPathSpan(
            span_id=self.root_span_id,
            kind="turn",
            name=self.label,
            start_ms=0.0,
            end_ms=resolved_end,
        )

    def start_llm_attempt(self, iteration_id: str, attempt_index: int, llm: Any) -> tuple[str, Any]:
        span_id = f"llm:{iteration_id}:attempt:{attempt_index}"
        start_ms = round(max(0.0, (time.monotonic() - self.started) * 1000.0), 3)
        recorded = False

        def finish() -> None:
            nonlocal recorded
            if recorded:
                return
            recorded = True
            model_label = str(getattr(llm, "model", "") or getattr(getattr(llm, "_settings", None), "model", "") or "provider")
            self.record_span(
                span_id,
                kind="llm",
                name=f"llm:{model_label}",
                start_ms=start_ms,
                end_ms=round(max(start_ms, (time.monotonic() - self.started) * 1000.0), 3),
                parent_span_id=self.root_span_id,
            )

        return span_id, finish

    def mark(self, name: str) -> None:
        if not ENABLED:
            return
        now = time.monotonic()
        step_ms = (now - self.last) * 1000.0
        total_ms = (now - self.started) * 1000.0
        self.last = now
        self._marks.append((name, round(total_ms, 3)))
        logger.info("turn_trace %s: %s +%.0fms (total %.0fms)", self.label, name, step_ms, total_ms)

    def record_span(
        self,
        span_id: str,
        *,
        kind: str,
        name: str,
        start_ms: float,
        end_ms: float,
        depends_on: Sequence[str] = (),
        parent_span_id: str | None = None,
    ) -> CriticalPathSpan:
        span = CriticalPathSpan(
            span_id=str(span_id),
            kind=str(kind),
            name=str(name),
            start_ms=float(start_ms),
            end_ms=float(end_ms),
            depends_on=tuple(str(dep) for dep in depends_on if str(dep)),
            parent_span_id=str(parent_span_id).strip() or None if parent_span_id is not None else None,
        )
        if len(self._spans) >= MAX_TRACE_SPANS:
            self._spans.pop(0)
        self._spans.append(span)
        return span

    def critical_path_summary(self) -> CriticalPathSummary:
        return compute_critical_path_timing(self._spans)

    def to_metrics_snapshot(self) -> dict[str, Any]:
        summary = self.critical_path_summary()
        return {
            "label": self.label,
            "marks": [{"name": name, "elapsed_ms": elapsed} for name, elapsed in self._marks],
            "critical_path": summary.to_dict(),
        }


def turn_trace_begin(label: str) -> TurnTrace:
    return TurnTrace(label)


def turn_trace_shared(key: str) -> TurnTrace:
    """Return the running trace for ``key``, creating it on first use."""

    if not (ENABLED or _otlp_traces_enabled()):
        return TurnTrace(key)
    trace = _traces.get(key)
    if trace is None:
        trace = TurnTrace(key)
        _traces[key] = trace
        # A trace is only useful for the turn that is running now.
        while len(_traces) > 16:
            _traces.pop(next(iter(_traces)), None)
    return trace


def turn_trace_reset(key: str) -> TurnTrace:
    """Begin a fresh timeline for a new turn, dropping the previous origin."""

    trace = TurnTrace(key)
    if ENABLED or _otlp_traces_enabled():
        _traces[key] = trace
    return trace


def turn_trace_pop(key: str) -> TurnTrace | None:
    """Detach and return the trace recorded for ``key`` when a turn finishes."""

    return _traces.pop(key, None)
