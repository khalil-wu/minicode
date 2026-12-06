from collections import OrderedDict
from collections.abc import Mapping
from dataclasses import dataclass
import math
import threading
import time
from typing import Any


# cc modelCost.ts pricing tiers ($/Mtok). Used ONLY when the provider
# payload carries no explicit cost, exactly like cc's getModelCosts fallback.
_COST_TIER_3_15 = {"input": 3.0, "output": 15.0, "cache_write": 3.75, "cache_read": 0.3}
_COST_TIER_15_75 = {"input": 15.0, "output": 75.0, "cache_write": 18.75, "cache_read": 1.5}
_COST_TIER_5_25 = {"input": 5.0, "output": 25.0, "cache_write": 6.25, "cache_read": 0.5}
_COST_HAIKU_35 = {"input": 0.8, "output": 4.0, "cache_write": 1.0, "cache_read": 0.08}
_COST_HAIKU_45 = {"input": 1.0, "output": 5.0, "cache_write": 1.25, "cache_read": 0.1}

# Substring matching mirrors cc's canonical-name table for relayed model ids,
# extended with OpenAI / Codex catalog fallback pricing ($/Mtok).
_COST_MODEL_RULES: tuple[tuple[str, dict[str, float]], ...] = (
    ("haiku-4-5", _COST_HAIKU_45),
    ("haiku-3-5", _COST_HAIKU_35),
    ("opus-4-6", _COST_TIER_5_25),
    ("opus-4-5", _COST_TIER_5_25),
    ("opus-4-1", _COST_TIER_15_75),
    ("opus-4", _COST_TIER_15_75),
    ("sonnet-4", _COST_TIER_3_15),
    ("sonnet-3-7", _COST_TIER_3_15),
    ("sonnet-3-5", _COST_TIER_3_15),
    ("gpt-5.3-codex", {"input": 1.75, "output": 14.0, "cache_write": 1.75, "cache_read": 0.175}),
    ("gpt-5.2-codex", {"input": 1.75, "output": 14.0, "cache_write": 1.75, "cache_read": 0.175}),
    ("gpt-5.2", {"input": 1.75, "output": 14.0, "cache_write": 1.75, "cache_read": 0.175}),
    ("gpt-5.1-codex-mini", {"input": 0.25, "output": 2.0, "cache_write": 0.25, "cache_read": 0.025}),
    ("gpt-5.1-codex", {"input": 1.25, "output": 10.0, "cache_write": 1.25, "cache_read": 0.125}),
    ("gpt-5.1", {"input": 1.25, "output": 10.0, "cache_write": 1.25, "cache_read": 0.125}),
    ("gpt-5-codex", {"input": 1.25, "output": 10.0, "cache_write": 1.25, "cache_read": 0.125}),
    ("gpt-5-mini", {"input": 0.25, "output": 2.0, "cache_write": 0.25, "cache_read": 0.025}),
    ("gpt-5-nano", {"input": 0.05, "output": 0.4, "cache_write": 0.05, "cache_read": 0.005}),
    ("gpt-4.1-mini", {"input": 0.4, "output": 1.6, "cache_write": 0.4, "cache_read": 0.1}),
    ("gpt-4.1-nano", {"input": 0.1, "output": 0.4, "cache_write": 0.1, "cache_read": 0.025}),
    ("gpt-4.1", {"input": 2.0, "output": 8.0, "cache_write": 2.0, "cache_read": 0.5}),
    ("gpt-4o-mini", {"input": 0.15, "output": 0.6, "cache_write": 0.15, "cache_read": 0.075}),
    ("gpt-4o", {"input": 2.5, "output": 10.0, "cache_write": 2.5, "cache_read": 1.25}),
    ("o4-mini", {"input": 1.1, "output": 4.4, "cache_write": 1.1, "cache_read": 0.275}),
    ("o3-mini", {"input": 1.1, "output": 4.4, "cache_write": 1.1, "cache_read": 0.55}),
    ("o3", {"input": 2.0, "output": 8.0, "cache_write": 2.0, "cache_read": 0.5}),
    ("o1", {"input": 15.0, "output": 60.0, "cache_write": 15.0, "cache_read": 7.5}),
)


def _estimate_cost_usd(
    model_id: str,
    *,
    input_tokens: int,
    output_tokens: int,
    cache_creation_input_tokens: int,
    cache_read_input_tokens: int,
    model_cost: Mapping[str, Any] | None = None,
) -> float | None:
    """cc getModelCosts local fallback when the provider sends no cost.

    Returns ``None`` — not ``0.0`` — for a model this table cannot price.
    ``0.0`` is indistinguishable from "this request really was free", which
    made every OpenAI/DeepSeek/gateway turn look like it cost nothing.
    """
    name = str(model_id or "").lower()
    tier = None
    if model_cost and all(key in model_cost for key in ("input", "output", "cacheRead", "cacheWrite")):
        prompt_tokens = input_tokens + cache_creation_input_tokens + cache_read_input_tokens
        overrides = [
            item for item in model_cost.get("tiers", ())
            if prompt_tokens > item["inputTokensAbove"]
        ]
        rates = {**model_cost, **max(overrides, key=lambda item: item["inputTokensAbove"], default={})}
        tier = {"input": rates["input"], "output": rates["output"], "cache_read": rates["cacheRead"], "cache_write": rates["cacheWrite"]}
    if tier is None:
        tier = next((rule for key, rule in _COST_MODEL_RULES if key in name), None)
    if tier is None:
        return None
    return (
        (input_tokens / 1_000_000) * tier["input"]
        + (output_tokens / 1_000_000) * tier["output"]
        + (cache_creation_input_tokens / 1_000_000) * tier["cache_write"]
        + (cache_read_input_tokens / 1_000_000) * tier["cache_read"]
    )


def estimate_usage_cost_usd(model_id: str, usage: Any, *, model_cost: Mapping[str, Any] | None = None) -> float | None:
    """Price one UsageInfo with the local table, or None if unpriceable.

    The turn-budget boundary needs the same table the session tracker uses, but
    it works from a UsageInfo rather than loose token counts. Returning None
    keeps "unpriced model" distinguishable from "this turn really was free".
    """
    return _estimate_cost_usd(
        model_id,
        input_tokens=usage.normalized_ordinary_input_tokens,
        output_tokens=_nonnegative_int(getattr(usage, "output_tokens", 0)),
        cache_creation_input_tokens=_nonnegative_int(
            getattr(usage, "cache_creation_input_tokens", 0)
        ),
        cache_read_input_tokens=_nonnegative_int(
            getattr(usage, "cache_read_input_tokens", 0)
        ),
        model_cost=model_cost,
    )


def _nonnegative_int(value: Any) -> int:
    """Normalize provider counters without allowing malformed deltas to hurt totals."""
    if isinstance(value, bool):
        return 0
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError, OverflowError):
        return 0


def _nonnegative_finite_float(value: Any) -> float:
    """Normalize an optional provider cost/duration to a safe finite value."""
    if isinstance(value, bool):
        return 0.0
    try:
        parsed = float(value or 0.0)
    except (TypeError, ValueError, OverflowError):
        return 0.0
    return parsed if math.isfinite(parsed) and parsed > 0 else 0.0


@dataclass
class CostTrackerState:
    input_tokens: int = 0
    ordinary_input_tokens: int = 0
    output_tokens: int = 0
    cache_creation_input_tokens: int = 0
    cache_read_input_tokens: int = 0
    prompt_cache_total_tokens: int = 0
    reasoning_output_tokens: int = 0
    total_cost_usd: float = 0.0
    total_duration_sec: float = 0.0
    priced_requests: int = 0
    # Requests whose cost is unknown: the provider reported none and the local
    # price table does not cover the model. ``total_cost_usd`` is a subtotal,
    # not a total, whenever this is non-zero.
    unpriced_requests: int = 0

class CostTracker:
    """
    Global Token & Cost Tracker (similar to claude-code cost-tracker.ts).
    Records accumulated API costs and duration across the entire runtime.
    """
    _instance: "CostTracker | None" = None
    _instance_lock = threading.RLock()
    DEFAULT_MAX_SESSIONS = 2048

    def __init__(self, *, max_sessions: int = DEFAULT_MAX_SESSIONS):
        self._lock = threading.RLock()
        self._max_sessions = max(1, int(max_sessions))
        self.state = CostTrackerState()
        self._session_states: OrderedDict[str, CostTrackerState] = OrderedDict()
        self._start_time = time.monotonic()

    @classmethod
    def get_instance(cls) -> "CostTracker":
        with cls._instance_lock:
            if cls._instance is None:
                cls._instance = CostTracker()
            return cls._instance

    def remove_session(self, session_id: str) -> bool:
        clean_session_id = str(session_id or "").strip()
        if not clean_session_id:
            return False
        with self._lock:
            return self._session_states.pop(clean_session_id, None) is not None

    def _get_or_create_session_state_locked(self, session_id: str) -> CostTrackerState:
        state = self._session_states.get(session_id)
        if state is not None:
            self._session_states.move_to_end(session_id)
            return state
        state = CostTrackerState()
        self._session_states[session_id] = state
        while len(self._session_states) > self._max_sessions:
            self._session_states.popitem(last=False)
        return state

    def record_usage(
        self,
        input_tokens: int,
        output_tokens: int,
        cache_creation_input_tokens: int = 0,
        cache_read_input_tokens: int = 0,
        reasoning_output_tokens: int = 0,
        elapsed_sec: float = 0.0,
        model_id: str | None = None,
        provider: str = "",
        session_id: str = "",
        input_includes_cache_read: bool = True,
        input_includes_cache_write: bool = True,
        cost_usd: float | None = None,
        ordinary_input_tokens: int | None = None,
        prompt_cache_total_tokens: int | None = None,
        model_cost: Mapping[str, Any] | None = None,
        usage_reported: bool = True,
        completed: bool = True,
    ) -> float | None:
        """
        Record token usage and elapsed time.

        Token counters are always retained. Monetary cost prefers the explicit
        provider value and falls back to cc's local model price table
        (modelCost.ts) when the provider reports none. Failed or cancelled
        attempts with no reported provider usage (`usage_reported=False`,
        `completed=False`, and zero tokens) do not poison `cost_complete=False`.
        """
        del provider
        input_tokens = _nonnegative_int(input_tokens)
        output_tokens = _nonnegative_int(output_tokens)
        cache_creation_input_tokens = _nonnegative_int(cache_creation_input_tokens)
        cache_read_input_tokens = _nonnegative_int(cache_read_input_tokens)
        reasoning_output_tokens = _nonnegative_int(reasoning_output_tokens)
        elapsed_sec = _nonnegative_finite_float(elapsed_sec)
        if ordinary_input_tokens is None:
            base_input = max(
                0,
                input_tokens
                - (cache_read_input_tokens if input_includes_cache_read else 0)
                - (
                    cache_creation_input_tokens
                    if input_includes_cache_write
                    else 0
                ),
            )
        else:
            base_input = _nonnegative_int(ordinary_input_tokens)
        derived_prompt_cache_total = (
            base_input + cache_read_input_tokens + cache_creation_input_tokens
        )
        prompt_cache_total = (
            _nonnegative_int(prompt_cache_total_tokens)
            if prompt_cache_total_tokens is not None
            else derived_prompt_cache_total
        )
        from backend.llm.base import _normalize_usage_cost

        cost = _normalize_usage_cost(cost_usd)
        if cost is None and usage_reported:
            cost = _estimate_cost_usd(
                model_id,
                input_tokens=base_input,
                output_tokens=output_tokens,
                cache_creation_input_tokens=cache_creation_input_tokens,
                cache_read_input_tokens=cache_read_input_tokens,
                model_cost=model_cost,
            )

        count_unpriced = bool(
            usage_reported
            or completed
            or prompt_cache_total > 0
            or output_tokens > 0
        )

        with self._lock:
            self._add_usage(
                self.state,
                input_tokens=prompt_cache_total,
                ordinary_input_tokens=base_input,
                output_tokens=output_tokens,
                cache_creation_input_tokens=cache_creation_input_tokens,
                cache_read_input_tokens=cache_read_input_tokens,
                prompt_cache_total=prompt_cache_total,
                reasoning_output_tokens=reasoning_output_tokens,
                cost=cost,
                elapsed_sec=elapsed_sec,
                count_unpriced=count_unpriced,
            )
            scoped_session_id = str(session_id or "").strip()
            if scoped_session_id:
                session_state = self._get_or_create_session_state_locked(scoped_session_id)
                self._add_usage(
                    session_state,
                    input_tokens=prompt_cache_total,
                    ordinary_input_tokens=base_input,
                    output_tokens=output_tokens,
                    cache_creation_input_tokens=cache_creation_input_tokens,
                    cache_read_input_tokens=cache_read_input_tokens,
                    prompt_cache_total=prompt_cache_total,
                    reasoning_output_tokens=reasoning_output_tokens,
                    cost=cost,
                    elapsed_sec=elapsed_sec,
                    count_unpriced=count_unpriced,
                )

        return cost

    def record_usage_info(
        self,
        usage: Any,
        *,
        model_id: str,
        provider: str = "",
        session_id: str = "",
        elapsed_sec: float = 0.0,
        model_cost: Mapping[str, Any] | None = None,
        usage_reported: bool = True,
        completed: bool = True,
    ) -> str:
        """Price one normalized request and return its trace provenance."""
        from backend.llm.base import _normalize_usage_cost

        reported_cost = _normalize_usage_cost(usage.cost_usd)
        usage.cost_usd = self.record_usage(
            input_tokens=usage.input_tokens,
            output_tokens=usage.output_tokens,
            cache_creation_input_tokens=usage.cache_creation_input_tokens,
            cache_read_input_tokens=usage.cache_read_input_tokens,
            reasoning_output_tokens=usage.reasoning_output_tokens,
            ordinary_input_tokens=usage.normalized_ordinary_input_tokens,
            prompt_cache_total_tokens=usage.normalized_prompt_cache_total_tokens,
            cost_usd=reported_cost,
            model_id=model_id,
            provider=provider,
            session_id=session_id,
            elapsed_sec=elapsed_sec,
            model_cost=model_cost,
            usage_reported=usage_reported,
            completed=completed,
        )
        if reported_cost is not None:
            return "provider"
        if usage.cost_usd is None:
            return "unknown"
        return (
            "model_definition"
            if model_cost and all(key in model_cost for key in ("input", "output", "cacheRead", "cacheWrite"))
            else "model_catalog"
        )

    @staticmethod
    def _add_usage(state: CostTrackerState, **values: Any) -> None:
        state.input_tokens += int(values["input_tokens"])
        state.ordinary_input_tokens += int(values.get("ordinary_input_tokens", 0))
        state.output_tokens += int(values["output_tokens"])
        state.cache_creation_input_tokens += int(values["cache_creation_input_tokens"])
        state.cache_read_input_tokens += int(values["cache_read_input_tokens"])
        state.prompt_cache_total_tokens += max(0, int(values["prompt_cache_total"]))
        state.reasoning_output_tokens += int(values["reasoning_output_tokens"])
        cost = values["cost"]
        if cost is None:
            if values.get("count_unpriced", True):
                state.unpriced_requests += 1
        else:
            state.priced_requests += 1
            state.total_cost_usd += float(cost)
        state.total_duration_sec += float(values["elapsed_sec"])

    def get_summary(self, session_id: str = "") -> dict[str, Any]:
        clean_session_id = str(session_id or "").strip()
        with self._lock:
            if clean_session_id:
                existing = self._session_states.get(clean_session_id)
                if existing is not None:
                    self._session_states.move_to_end(clean_session_id)
                state = existing or CostTrackerState()
            else:
                state = self.state
            return {
                "scope": "session" if clean_session_id else "runtime",
                "session_id": clean_session_id or None,
                "input_tokens": state.input_tokens,
                "ordinary_input_tokens": state.ordinary_input_tokens,
                "output_tokens": state.output_tokens,
                "cache_creation_tokens": state.cache_creation_input_tokens,
                "cache_read_tokens": state.cache_read_input_tokens,
                "prompt_cache_total_tokens": state.prompt_cache_total_tokens,
                "reasoning_output_tokens": state.reasoning_output_tokens,
                "total_cost_usd": round(state.total_cost_usd, 4),
                "priced_requests": state.priced_requests,
                "unpriced_requests": state.unpriced_requests,
                "cost_complete": state.unpriced_requests == 0,
                "total_duration_sec": round(state.total_duration_sec, 2),
                "uptime_sec": round(time.monotonic() - self._start_time, 2)
            }

    def reset(self) -> None:
        with self._lock:
            self.state = CostTrackerState()
            self._session_states.clear()
            self._start_time = time.monotonic()
