"""Shared token accounting and reminder state for one root run and its delegated agents.

Aligned 1:1 with Codex `codex-rs/core/src/rollout_budget.rs` and
`codex-rs/core/src/context/rollout_budget.rs`, while preserving backward-compatible
contributor total accounting and child quota reservations.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from threading import RLock
from typing import Any


class RolloutBudgetFatalError(ValueError):
    """Fatal accounting error (e.g., non-finite or negative codex_rollout_budget_units)."""


class SessionBudgetExceededError(RuntimeError):
    """Raised when an enforced shared rollout budget is exhausted."""


ROLLOUT_BUDGET_CONTENT_KIND = "rollout_budget.remaining_tokens"
ROLLOUT_BUDGET_OPEN_TAG = "<rollout_budget>\n"
ROLLOUT_BUDGET_CLOSE_TAG = "\n</rollout_budget>"


def render_rollout_budget_reminder(remaining_tokens: int) -> str:
    """Format `RolloutBudgetContext` identically to `codex-rs/core/src/context/rollout_budget.rs`."""
    remaining = max(0, int(remaining_tokens))
    return (
        f"{ROLLOUT_BUDGET_OPEN_TAG}"
        f"You have {remaining} weighted tokens left in the shared session token budget."
        f"{ROLLOUT_BUDGET_CLOSE_TAG}"
    )


def _extract_usage_field(usage: Any, key: str, default: Any = 0) -> Any:
    if isinstance(usage, dict):
        return usage.get(key, default)
    return getattr(usage, key, default)


def _parse_authoritative_budget_units(usage: Any) -> float | None:
    raw = _extract_usage_field(usage, "codex_rollout_budget_units", None)
    if raw is None:
        return None
    if isinstance(raw, bool):
        raise RolloutBudgetFatalError(
            "response.completed usage.codex_rollout_budget_units must be finite and non-negative"
        )
    try:
        units = float(raw)
    except (TypeError, ValueError) as exc:
        raise RolloutBudgetFatalError(
            "response.completed usage.codex_rollout_budget_units must be finite and non-negative"
        ) from exc
    if not math.isfinite(units) or units < 0.0:
        raise RolloutBudgetFatalError(
            "response.completed usage.codex_rollout_budget_units must be finite and non-negative"
        )
    return units


def non_cached_input_tokens_from_usage(usage: Any) -> int:
    """Return non-cached prompt input tokens (ordinary input + cache writes)."""
    input_tokens = max(0, int(_extract_usage_field(usage, "input_tokens", 0) or 0))
    cache_read = max(0, int(_extract_usage_field(usage, "cache_read_input_tokens", 0) or 0))
    cache_write = max(0, int(_extract_usage_field(usage, "cache_creation_input_tokens", 0) or 0))
    ordinary = _extract_usage_field(usage, "ordinary_input_tokens", None)
    if ordinary is None:
        ordinary = input_tokens
        if _extract_usage_field(usage, "input_includes_cache_read", True):
            ordinary -= cache_read
        if _extract_usage_field(usage, "input_includes_cache_write", True):
            ordinary -= cache_write
    return max(0, int(ordinary)) + cache_write


def weighted_tokens_from_usage(
    usage: Any,
    *,
    sampling_token_weight: float = 1.0,
    prefill_token_weight: float = 1.0,
) -> float:
    """Compute weighted rollout budget units matching `RolloutBudget::record_usage`.

    Prefers authoritative `usage.codex_rollout_budget_units` when supplied (raising
    `RolloutBudgetFatalError` on non-finite or negative values); otherwise returns
    `output_tokens * sampling_token_weight + non_cached_input * prefill_token_weight`.
    """
    authoritative = _parse_authoritative_budget_units(usage)
    if authoritative is not None:
        return authoritative
    output_tokens = max(0, int(_extract_usage_field(usage, "output_tokens", 0) or 0))
    non_cached_input = non_cached_input_tokens_from_usage(usage)
    return (
        float(output_tokens) * float(sampling_token_weight)
        + float(non_cached_input) * float(prefill_token_weight)
    )


def billable_tokens_from_usage(usage: Any) -> int:
    """Return billable input plus output tokens for a UsageInfo-like value.

    OpenAI-compatible usage normally reports ``input_tokens`` including the
    cached prefix, while Anthropic/Pi report cache reads as a separate field.
    The adapter-owned ``input_includes_cache_read`` flag is therefore part of
    the accounting contract; subtracting cache reads unconditionally silently
    under-counts separate-cache providers and makes the turn token boundary
    provider-order dependent during fallback.
    """
    authoritative = _parse_authoritative_budget_units(usage)
    if authoritative is not None:
        return int(math.ceil(authoritative))
    output_tokens = max(0, int(_extract_usage_field(usage, "output_tokens", 0) or 0))
    return non_cached_input_tokens_from_usage(usage) + output_tokens


@dataclass(frozen=True, slots=True)
class RolloutBudgetConfig:
    """Configuration mirroring `codex-rs/core/src/config/mod.rs::RolloutBudgetConfig`."""

    limit_tokens: int = 0
    enforce_limit: bool = True
    reminder_at_remaining_tokens: tuple[int, ...] = ()
    sampling_token_weight: float = 1.0
    prefill_token_weight: float = 1.0

    def __post_init__(self) -> None:
        object.__setattr__(self, "limit_tokens", max(0, int(self.limit_tokens or 0)))
        object.__setattr__(self, "enforce_limit", bool(self.enforce_limit))
        thresholds = tuple(int(v) for v in (self.reminder_at_remaining_tokens or ()))
        object.__setattr__(self, "reminder_at_remaining_tokens", thresholds)
        sampling_w = float(self.sampling_token_weight)
        prefill_w = float(self.prefill_token_weight)
        if not math.isfinite(sampling_w) or sampling_w < 0.0:
            raise ValueError("sampling_token_weight must be finite and non-negative")
        if not math.isfinite(prefill_w) or prefill_w < 0.0:
            raise ValueError("prefill_token_weight must be finite and non-negative")
        object.__setattr__(self, "sampling_token_weight", sampling_w)
        object.__setattr__(self, "prefill_token_weight", prefill_w)


@dataclass(frozen=True, slots=True)
class RolloutBudgetReminder:
    """Budget reminder returned by a controller and acknowledged after history insertion."""

    remaining_tokens: int
    reminder_index: int


@dataclass(frozen=True, slots=True)
class _ThreadBudgetDelivery:
    window_id: str
    reminder_index: int


@dataclass(frozen=True, slots=True)
class RolloutBudgetSnapshot:
    token_limit: int
    tokens_used: int
    reserved_tokens: int
    available_tokens: int | None
    enforce_limit: bool = True
    weighted_tokens_used: float = 0.0


class RolloutBudget:
    """Atomic usage ledger and reminder tracker shared by one root run and its subagents.

    Supports both:
    - Codex incremental `configure(...)`, `record_usage(usage) -> bool`,
      `pending_reminder(thread_id, window_id)`, and `mark_reminder_delivered(...)`
    - Cumulative idempotent `record_usage_total(...)` / `record_total(...)` + `reserve(...)`
    """

    def __init__(
        self,
        *,
        token_limit: int = 0,
        config: RolloutBudgetConfig | None = None,
        enforce_limit: bool = True,
        sampling_token_weight: float = 1.0,
        prefill_token_weight: float = 1.0,
        reminder_at_remaining_tokens: Sequence[int] = (),
    ) -> None:
        self._lock = RLock()
        if config is not None:
            resolved_config = config
            configured = True
        else:
            thresholds = tuple(int(v) for v in (reminder_at_remaining_tokens or ()))
            resolved_config = RolloutBudgetConfig(
                limit_tokens=max(0, int(token_limit or 0)),
                enforce_limit=bool(enforce_limit),
                reminder_at_remaining_tokens=thresholds,
                sampling_token_weight=float(sampling_token_weight),
                prefill_token_weight=float(prefill_token_weight),
            )
            configured = bool(
                thresholds
                or not enforce_limit
                or float(sampling_token_weight) != 1.0
                or float(prefill_token_weight) != 1.0
            )
        self._config: RolloutBudgetConfig = resolved_config
        self._configured: bool = configured
        self._token_limit: int = resolved_config.limit_tokens
        self._weighted_tokens_used: float = 0.0
        self._contributor_totals: dict[str, float] = {}
        self._reservations: dict[str, int] = {}
        self._deliveries: dict[str, _ThreadBudgetDelivery] = {}

    def configure(self, config: RolloutBudgetConfig) -> None:
        """Configure shared rollout accounting once (mirroring `OnceLock` semantics)."""
        with self._lock:
            if self._configured:
                return
            self._config = config
            self._token_limit = config.limit_tokens
            self._configured = True

    @property
    def config(self) -> RolloutBudgetConfig:
        with self._lock:
            return self._config

    @property
    def token_limit(self) -> int:
        with self._lock:
            return self._token_limit

    @property
    def enforce_limit(self) -> bool:
        with self._lock:
            return self._config.enforce_limit

    def reserve(self, contributor_id: str, requested_tokens: int = 0) -> int:
        """Atomically reserve a child quota from the root rollout budget.

        A zero root limit means unlimited accounting and therefore requires no
        reservation. For a limited rollout, a zero requested quota means "all
        currently available tokens"; callers then clamp the child boundary to
        the returned amount.
        """
        contributor = str(contributor_id or "").strip()
        if not contributor:
            raise ValueError("rollout budget contributor_id must not be empty")
        requested = max(0, int(requested_tokens or 0))
        with self._lock:
            existing = self._reservations.get(contributor)
            if existing is not None:
                return existing
            if self._token_limit <= 0 or not self._config.enforce_limit:
                return requested
            available = self._remaining_locked()
            quota = min(requested, available) if requested > 0 else available
            if quota > 0:
                self._reservations[contributor] = quota
            return quota

    def release_reservation(self, contributor_id: str) -> int:
        contributor = str(contributor_id or "").strip()
        with self._lock:
            self._reservations.pop(contributor, None)
            return self._remaining_locked()

    def remaining_tokens(self) -> int | None:
        with self._lock:
            if self._token_limit <= 0:
                return None
            return self._remaining_locked()

    def snapshot(self, *, excluding_reservation: str = "") -> RolloutBudgetSnapshot:
        """Return one lock-consistent view used by rollout admission.

        A child excludes its own remaining reservation because its local turn
        controller enforces that quota. Every other outstanding reservation is
        treated as committed capacity, so a parent or sibling cannot spend it.
        """
        excluded = str(excluding_reservation or "").strip()
        with self._lock:
            reserved = sum(
                quota
                for contributor, quota in self._reservations.items()
                if contributor != excluded
            )
            used_int = self._tokens_used_int_locked()
            available = (
                None
                if self._token_limit <= 0
                else max(0, int(math.floor(max(0.0, float(self._token_limit) - self._weighted_tokens_used))) - reserved)
            )
            return RolloutBudgetSnapshot(
                token_limit=self._token_limit,
                tokens_used=used_int,
                reserved_tokens=reserved,
                available_tokens=available,
                enforce_limit=self._config.enforce_limit,
                weighted_tokens_used=self._weighted_tokens_used,
            )

    def _tokens_used_int_locked(self) -> int:
        return int(math.floor(self._weighted_tokens_used))

    def _remaining_locked(self) -> int:
        remaining_before_res = int(
            math.floor(max(0.0, float(self._token_limit) - self._weighted_tokens_used))
        )
        return max(0, remaining_before_res - sum(self._reservations.values()))

    def record_usage(self, usage: Any) -> bool:
        """Record one incremental response's usage and return whether an enforced budget is exhausted.

        Mirrors `codex-rs/core/src/rollout_budget.rs::RolloutBudget::record_usage`:
        - Reads authoritative `usage.codex_rollout_budget_units` when present
          (raising `RolloutBudgetFatalError` on non-finite or negative values).
        - Otherwise computes `output_tokens * sampling_token_weight + non_cached_input * prefill_token_weight`.
        - Returns `enforce_limit and limit_tokens > 0 and weighted_tokens_used >= limit_tokens`.
        """
        with self._lock:
            if not self._configured and self._token_limit <= 0:
                return False
            units = weighted_tokens_from_usage(
                usage,
                sampling_token_weight=self._config.sampling_token_weight,
                prefill_token_weight=self._config.prefill_token_weight,
            )
            self._weighted_tokens_used += units
            return bool(
                self._config.enforce_limit
                and self._token_limit > 0
                and self._weighted_tokens_used >= float(self._token_limit)
            )

    def record_usage_total(
        self,
        contributor_id: str,
        usage: Any,
        *,
        reservation_id: str = "",
    ) -> int:
        with self._lock:
            sampling_w = self._config.sampling_token_weight
            prefill_w = self._config.prefill_token_weight
        units = weighted_tokens_from_usage(
            usage,
            sampling_token_weight=sampling_w,
            prefill_token_weight=prefill_w,
        )
        return self.record_total(
            contributor_id,
            units,
            reservation_id=reservation_id,
        )

    def record_total(
        self,
        contributor_id: str,
        total_tokens: int | float,
        *,
        reservation_id: str = "",
    ) -> int:
        contributor = str(contributor_id or "").strip()
        if not contributor:
            raise ValueError("rollout budget contributor_id must not be empty")
        raw_total = float(total_tokens or 0.0)
        if not math.isfinite(raw_total) or raw_total < 0.0:
            raise RolloutBudgetFatalError("rollout budget total_tokens must be finite and non-negative")
        with self._lock:
            previous = self._contributor_totals.get(contributor, 0.0)
            if raw_total <= previous:
                return self._tokens_used_int_locked()
            self._contributor_totals[contributor] = raw_total
            delta = raw_total - previous
            self._weighted_tokens_used += delta
            reservation_owner = str(reservation_id or contributor).strip()
            if reservation_owner in self._reservations:
                remaining_reservation = max(
                    0,
                    int(math.floor(self._reservations[reservation_owner] - delta)),
                )
                if remaining_reservation:
                    self._reservations[reservation_owner] = remaining_reservation
                else:
                    self._reservations.pop(reservation_owner, None)
            return self._tokens_used_int_locked()

    def pending_reminder(
        self,
        thread_id: str,
        window_id: str,
    ) -> RolloutBudgetReminder | None:
        """Return a pending threshold reminder for `(thread_id, window_id)`, if any.

        Matches `codex-rs/core/src/rollout_budget.rs::RolloutBudget::pending_reminder`:
        every thread in the session tree observes each crossed threshold in
        `reminder_at_remaining_tokens` once per compaction window, and retries if
        the reminder was not acknowledged via `mark_reminder_delivered(...)`.
        """
        tid = str(thread_id or "").strip()
        wid = str(window_id or "")
        if not tid:
            return None
        with self._lock:
            if not self._configured or self._token_limit <= 0:
                return None
            remaining = int(
                math.floor(max(0.0, float(self._token_limit) - self._weighted_tokens_used))
            )
            reminder_index = sum(
                1
                for threshold in self._config.reminder_at_remaining_tokens
                if remaining <= threshold
            )
            delivery = self._deliveries.get(tid)
            if (
                delivery is not None
                and delivery.window_id == wid
                and delivery.reminder_index >= reminder_index
            ):
                return None
            return RolloutBudgetReminder(
                remaining_tokens=remaining,
                reminder_index=reminder_index,
            )

    def mark_reminder_delivered(
        self,
        thread_id: str,
        window_id: str,
        reminder: RolloutBudgetReminder,
    ) -> None:
        """Acknowledge delivery only after the reminder has been appended to history."""
        tid = str(thread_id or "").strip()
        if not tid:
            return
        with self._lock:
            if not self._configured:
                return
            self._deliveries[tid] = _ThreadBudgetDelivery(
                window_id=str(window_id or ""),
                reminder_index=int(reminder.reminder_index),
            )

    def tokens_used(self) -> int:
        with self._lock:
            return self._tokens_used_int_locked()

    def weighted_tokens_used(self) -> float:
        with self._lock:
            return self._weighted_tokens_used
