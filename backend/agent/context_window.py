"""Codex model window state and optional TokenBudget preferences."""

from __future__ import annotations

import secrets
import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, Literal
from uuid import UUID

from backend.llm.capabilities import capabilities_for_adapter


TOKEN_BUDGET_REMINDER_TEMPLATE = (
    "Your context window is nearly exhausted (only {n_remaining} tokens remaining) "
    "and will be automatically reset for you soon. Once reset, message items in "
    "current context window will be cleared in the new window, but notes and "
    "history items will be persistent across windows."
)
NEW_CONTEXT_MESSAGE = "A new context window will start without summarizing conversation history."
CONTEXT_TOOL_NAMES = frozenset({"new_context", "get_context_remaining"})
_I64_MIN = -(1 << 63)
_I64_MAX = (1 << 63) - 1


def _i64(value: Any) -> int | None:
    return value if type(value) is int and _I64_MIN <= value <= _I64_MAX else None


def _model_i64_field(model: Any, name: str, *, unknown_zero: bool = False) -> int | None:
    """Native Option<i64> presence precedes compatibility model-limit fields."""
    extra = getattr(model, "extra", None)
    if isinstance(extra, Mapping) and name in extra:
        raw = extra[name]
        if raw is None:
            return None
        value = _i64(raw)
        if value is not None:
            return value
    value = _i64(getattr(model, name, None))
    return None if unknown_zero and value == 0 else value


def _trunc_div(value: int, divisor: int) -> int:
    """Rust signed division truncates toward zero, including negative limits."""
    return -(abs(value) // divisor) if value < 0 else value // divisor


def _saturating_mul(left: int, right: int) -> int:
    return max(_I64_MIN, min(_I64_MAX, left * right))


def _wrapping_mul(left: int, right: int) -> int:
    # ModelInfo::auto_compact_token_limit uses ordinary i64 multiplication;
    # the pinned native release profile leaves overflow checks disabled.
    return ((left * right - _I64_MIN) % (1 << 64)) + _I64_MIN


def is_context_window_rollover(before: dict[str, Any], after: dict[str, Any]) -> bool:
    """An empty summary succeeds only for an actual archived window advance."""
    window = after.get("context_window_state")
    archives = after.get("inactive_context_windows", [])
    if window is None or not archives:
        return False
    previous = archives[-1]["context_window_state"]
    before_window = before.get("context_window_state")
    return (
        window["window_number"] == previous["window_number"] + 1
        and window["first_window_id"] == previous["first_window_id"]
        and window["previous_window_id"] == previous["window_id"]
        and window["window_id"] != previous["window_id"]
        and (before_window is None or (
            before_window["window_id"] == previous["window_id"]
            and before_window["window_number"] == previous["window_number"]
        ))
    )


def new_window_id() -> str:
    """UUID v7, matching AutoCompactWindowIds::new_initial/advance."""
    timestamp = time.time_ns() // 1_000_000
    return str(UUID(int=(timestamp << 80) | (7 << 76) | (secrets.randbits(12) << 64)
                    | (2 << 62) | secrets.randbits(62)))


_TOKEN_BUDGET_OPTION_KEYS = frozenset(
    {
        "use_history_notes_extension",
        "reminder_threshold_tokens",
        "reminder_message_template",
        "guidance_message",
        "auto_compact_fallback_prompt",
        "auto_compact_fallback_buffer_tokens",
        "model_post_turn_compact_threshold_percent",
    }
)


@dataclass(frozen=True)
class ContextWindowConfig:
    model_context_window: int | None = None
    model_auto_compact_token_limit: int | None = None
    model_auto_compact_token_limit_scope: Literal["total", "body_after_prefix"] = "total"
    model_post_turn_compact_threshold_percent: int = 0
    use_history_notes_extension: bool = False
    reminder_threshold_tokens: int | None = None
    reminder_message_template: str = TOKEN_BUDGET_REMINDER_TEMPLATE
    guidance_message: str | None = None
    auto_compact_fallback_prompt: str | None = None
    auto_compact_fallback_buffer_tokens: int | None = None

    @classmethod
    def from_settings(cls, settings: dict[str, Any]) -> "ContextWindowConfig":
        features = settings.get("features", {})
        token_budget = features.get("token_budget", False) if isinstance(features, dict) else False
        options: dict[str, Any] = {}
        if isinstance(token_budget, dict):
            unknown = sorted(
                key for key in token_budget if key != "enabled" and key not in _TOKEN_BUDGET_OPTION_KEYS
            )
            if unknown:
                raise ValueError(
                    f"Unknown features.token_budget option(s): {', '.join(unknown)}"
                )
            options = {key: value for key, value in token_budget.items() if key != "enabled"}
        top_level = {
            key: settings[key]
            for key in (
                "model_context_window",
                "model_auto_compact_token_limit",
                "model_auto_compact_token_limit_scope",
                "model_post_turn_compact_threshold_percent",
            )
            if key in settings
        }
        top_level.update(options)
        config = cls(**top_level)
        config.validate()
        return config

    def validate(self) -> None:
        # These are Source configuration errors, not speculative recovery.
        for name in ("model_context_window", "model_auto_compact_token_limit"):
            value = getattr(self, name)
            if value is not None and (isinstance(value, bool) or not isinstance(value, int) or value <= 0):
                raise ValueError(f"{name} must be a positive integer")
        if (
            isinstance(self.model_post_turn_compact_threshold_percent, bool)
            or not isinstance(self.model_post_turn_compact_threshold_percent, int)
            or not (0 <= self.model_post_turn_compact_threshold_percent <= 100)
        ):
            raise ValueError("model_post_turn_compact_threshold_percent must be an integer between 0 and 100")
        if self.model_auto_compact_token_limit_scope not in {"total", "body_after_prefix"}:
            raise ValueError("model_auto_compact_token_limit_scope must be total or body_after_prefix")
        for name in ("reminder_threshold_tokens", "auto_compact_fallback_buffer_tokens"):
            value = getattr(self, name)
            if value is not None and (isinstance(value, bool) or not isinstance(value, int) or value <= 0):
                raise ValueError(f"features.token_budget.{name} must be positive")
        if not isinstance(self.use_history_notes_extension, bool):
            raise ValueError("features.token_budget.use_history_notes_extension must be boolean")
        for name in ("reminder_message_template", "guidance_message", "auto_compact_fallback_prompt"):
            value = getattr(self, name)
            if value is not None and not isinstance(value, str):
                raise ValueError(f"features.token_budget.{name} must be a string")
        if not self.reminder_message_template.strip():
            raise ValueError("features.token_budget.reminder_message_template must not be empty")
        for name in ("reminder_message_template", "guidance_message", "auto_compact_fallback_prompt"):
            value = getattr(self, name)
            if value is not None and len(value.encode("utf-8")) > 2_000:
                raise ValueError(f"features.token_budget.{name} must not exceed 2000 bytes")
        if self.auto_compact_fallback_prompt is not None and self.auto_compact_fallback_buffer_tokens is None:
            raise ValueError("features.token_budget.auto_compact_fallback_buffer_tokens is required when auto_compact_fallback_prompt is set")

    def resolved_context_window(self, llm: Any, model_info: Any = None) -> int | None:
        model = model_info if model_info is not None else capabilities_for_adapter(llm)
        model_window = self.model_context_window
        maximum = _model_i64_field(model, "max_context_window", unknown_zero=True)
        if model_window is not None and maximum is not None:
            model_window = min(model_window, maximum)
        if model_window is None:
            model_window = _model_i64_field(model, "context_window", unknown_zero=True)
            if model_window is None:
                model_window = maximum
        return model_window

    def limits(self, llm: Any, model_info: Any = None) -> tuple[int | None, int | None]:
        model = model_info if model_info is not None else capabilities_for_adapter(llm)
        model_window = self.resolved_context_window(llm, model_info)
        context_limit = _trunc_div(_wrapping_mul(model_window, 9), 10) if model_window is not None else None
        configured_limit = self.model_auto_compact_token_limit
        if configured_limit is None:
            configured_limit = _model_i64_field(model, "auto_compact_token_limit")
        auto_limit = configured_limit
        if context_limit is not None:
            auto_limit = min(configured_limit, context_limit) if configured_limit is not None else context_limit
        if self.model_auto_compact_token_limit_scope == "body_after_prefix" and self.model_auto_compact_token_limit is not None:
            auto_limit = self.model_auto_compact_token_limit
        # The full window is the model's declared usable share of its context
        # (Source resolved_context_window * effective_context_window_percent).
        raw_percent = _model_i64_field(model, "effective_context_window_percent")
        percent = raw_percent if raw_percent is not None else 95
        full_limit = _trunc_div(_saturating_mul(model_window, percent), 100) if model_window is not None else None
        return auto_limit, full_limit

    @property
    def fallback_buffer_tokens(self) -> int:
        return self.auto_compact_fallback_buffer_tokens if self.auto_compact_fallback_prompt is not None else 0


@dataclass
class ContextWindowState:
    first_window_id: str = field(default_factory=new_window_id)
    window_id: str = ""
    previous_window_id: str | None = None
    window_number: int = 0
    new_context_requested: bool = False
    last_response_total_tokens: int | None = None
    last_usage_history_count: int = 0
    last_model_output_history_count: int = 0
    prefill_input_tokens: int | None = None
    prefill_server_observed: bool = False
    reminder_delivered: bool = False
    fallback_delivered: bool = False

    def __post_init__(self) -> None:
        if not self.window_id:
            self.window_id = self.first_window_id

    def responses_metadata(self, thread_id: str) -> dict[str, str | int]:
        """Codex Session::current_window_from_state, captured at dispatch."""
        return {"window_id": f"{thread_id}:{self.window_number}",
                "window_number": self.window_number, "context_window_id": self.window_id}

    def advance(self) -> None:
        self.previous_window_id = self.window_id
        self.window_id = new_window_id()
        self.window_number += 1
        self.new_context_requested = False
        self.last_response_total_tokens = None
        self.last_usage_history_count = 0
        self.last_model_output_history_count = 0
        self.prefill_input_tokens = None
        self.prefill_server_observed = False
        self.reminder_delivered = False
        self.fallback_delivered = False

    def status(self, config: ContextWindowConfig, llm: Any, active_tokens: int, model_info: Any = None) -> dict[str, Any]:
        auto_limit, full_limit = config.limits(llm, model_info)
        baseline = self.prefill_input_tokens if self.prefill_input_tokens is not None else active_tokens
        scoped_tokens = max(0, active_tokens - baseline) if config.model_auto_compact_token_limit_scope == "body_after_prefix" else active_tokens
        remaining = [max(0, limit - used) for limit, used in (
            (auto_limit, scoped_tokens), (full_limit, active_tokens),
        ) if limit is not None]
        full_limit_reached = bool(full_limit is not None and active_tokens >= full_limit)
        token_limit_reached = bool(
            (auto_limit is not None and scoped_tokens >= auto_limit + config.fallback_buffer_tokens)
            or full_limit_reached
        )
        post_turn_percent = config.model_post_turn_compact_threshold_percent
        turn_end_compaction_threshold_reached = bool(
            post_turn_percent > 0
            and (
                token_limit_reached
                or (full_limit is not None and active_tokens * 100 >= full_limit * post_turn_percent)
            )
        )
        return {
            "active_context_tokens": active_tokens,
            "auto_compact_scope_tokens": scoped_tokens,
            "auto_compact_scope_limit": auto_limit,
            "full_context_window_limit": full_limit,
            "full_context_window_limit_reached": full_limit_reached,
            "tokens_left": min(remaining) if remaining else None,
            "token_limit_reached": token_limit_reached,
            "turn_end_compaction_threshold_reached": turn_end_compaction_threshold_reached,
        }

    def render(self, agent_path: str, thread_hint: str | None = None) -> str:
        lines = [
            f"Agent name: {agent_path}",
            f"First context window id: {self.first_window_id}",
            f"Current context window id: {self.window_id}",
        ]
        if self.previous_window_id is not None:
            lines.append(f"Previous context window id: {self.previous_window_id}")
        if thread_hint:
            lines.append(thread_hint)
        return "<context_window>\n" + "\n".join(lines) + "\n</context_window>"

