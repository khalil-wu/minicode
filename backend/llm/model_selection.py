"""MiniCode model selection, context-budget, and reasoning policy."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import replace
from typing import Any

from backend.llm.provider_contracts import ReasoningPolicy
from backend.llm.reasoning_effort import reasoning_effort_wire_value


REASONING_LEVEL_ORDER = (
    "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"
)


def config_with_model_budget(
    config: Any,
    *,
    model_runtime: Any | None,
    provider: str,
    model: str,
) -> Any:
    """Bind a copied session config to the selected model context window."""
    if model_runtime is None:
        return config
    selected = model_runtime.get_model(provider, model)
    context_window = max(0, int(getattr(selected, "context_window", 0) or 0))
    if context_window <= 0:
        return config
    budget = getattr(config, "token_budget", None)
    if budget is None or context_window < 2:
        return config
    response_reserve = budget.response_reserve
    if response_reserve is not None:
        response_reserve = min(response_reserve, context_window - 1)
    if (
        int(getattr(budget, "total", 0) or 0) == context_window
        and budget.response_reserve == response_reserve
    ):
        return config
    return replace(
        config,
        token_budget=replace(
            budget,
            total=context_window,
            response_reserve=response_reserve,
        ),
    )


def model_thinking_levels(
    model: Any, adapter: Any | None = None, *, configured_reasoning_effort: str = "",
) -> tuple[str, ...]:
    """Return the exact reasoning values the selected transport can honor."""
    if model is None:
        supported = getattr(adapter, "supported_reasoning_efforts", None)
        if not callable(supported):
            return ()
        return tuple(dict.fromkeys(supported()))
    if not bool(getattr(model, "reasoning", False)):
        return ("off",)
    supported = getattr(adapter, "supported_reasoning_efforts", None)
    adapter_levels = tuple(dict.fromkeys(supported())) if callable(supported) else ()
    is_anthropic = getattr(model, "api", "") == "anthropic-messages"
    raw_declared = tuple(
        str(value).strip().lower()
        for value in (getattr(model, "reasoning_effort_levels", ()) or ())
        if str(value).strip()
    )
    anthropic_levels: tuple[str, ...] = ()
    if is_anthropic:
        anthropic_levels = (
            tuple(dict.fromkeys(("off", *raw_declared)))
            if raw_declared
            else (adapter_levels or ("off", "high"))
        )
        if adapter is None:
            adapter_levels = anthropic_levels
    if adapter_levels == ("off", "high") and not raw_declared:
        return adapter_levels
    declared = (
        anthropic_levels
        if is_anthropic and raw_declared
        else raw_declared or adapter_levels
    )
    mapping = getattr(model, "thinking_level_map", None)
    if isinstance(mapping, Mapping):
        unmapped_levels = declared or ("off", "minimal", "low", "medium", "high")
        levels: list[str] = []
        for level in (*REASONING_LEVEL_ORDER, "persistent"):
            # Keep persistent out of the ordered fallback for ordinary effort.
            if level == "persistent" and level not in declared:
                continue
            has_mapping = level in mapping
            mapped_value = mapping.get(level) if has_mapping else None
            if has_mapping and mapped_value is None:
                continue
            if not has_mapping and level not in unmapped_levels:
                continue
            levels.append(level)
        return tuple(levels)
    if declared:
        return tuple(dict.fromkeys(declared))
    return ("off", "minimal", "low", "medium", "high")


def clamp_model_thinking_level(requested: Any, available: tuple[str, ...]) -> str:
    value = str(requested or "off").strip().lower()
    if value in available:
        return value
    if not available:
        return ""
    try:
        requested_index = REASONING_LEVEL_ORDER.index(value)
    except ValueError:
        return available[0]
    for index in range(requested_index, len(REASONING_LEVEL_ORDER)):
        candidate = REASONING_LEVEL_ORDER[index]
        if candidate in available:
            return candidate
    for index in range(requested_index - 1, -1, -1):
        candidate = REASONING_LEVEL_ORDER[index]
        if candidate in available:
            return candidate
    return available[0]


def default_model_thinking_level(model: Any, available: tuple[str, ...]) -> str:
    declared = str(getattr(model, "default_reasoning_effort", "") or "").strip().lower()
    if declared in available:
        return declared
    if not available or available == ("off",):
        return ""
    return clamp_model_thinking_level("medium", available)


def apply_model_thinking_level(adapter: Any, model: Any, requested: Any) -> str:
    effective = str(requested or "").strip().lower()
    model_id = model.id if model is not None else ""
    mapping = getattr(model, "thinking_level_map", None)
    wire_api = getattr(model, "api", "")
    provider_level = effective
    if isinstance(mapping, Mapping) and effective in mapping:
        provider_level = str(mapping.get(effective) or "").strip().lower()
    canonical_levels = model_thinking_levels(model, adapter)
    declared_provider_levels = tuple(
        dict.fromkeys(
            value
            for canonical in canonical_levels
            if (
                value := reasoning_effort_wire_value(model_id, str(
                    mapping.get(canonical, canonical)
                    if isinstance(mapping, Mapping)
                    else canonical
                ).strip().lower(), wire_api)
            )
            and not (
                canonical == "off"
                and not (
                    isinstance(mapping, Mapping)
                    and canonical in mapping
                    and mapping.get(canonical) is not None
                )
            )
        )
    )
    wire_effort = reasoning_effort_wire_value(model_id, provider_level, wire_api)
    if effective == "off" and not (
        isinstance(mapping, Mapping)
        and "off" in mapping
        and mapping.get("off") is not None
    ):
        wire_effort = "none" if "none" in declared_provider_levels else ""
    apply_policy = getattr(adapter, "apply_reasoning_policy", None)
    if not callable(apply_policy):
        raise TypeError("LLM adapter does not implement MiniCode reasoning policy")
    apply_policy(
        ReasoningPolicy(
            level=effective or "off",
            wire_level=wire_effort,
            wire_levels=declared_provider_levels,
            levels=canonical_levels,
        )
    )
    return effective


__all__ = [
    "REASONING_LEVEL_ORDER", "apply_model_thinking_level",
    "clamp_model_thinking_level", "config_with_model_budget",
    "default_model_thinking_level", "model_thinking_levels",
]
