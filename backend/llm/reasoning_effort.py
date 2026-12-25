"""Reasoning-effort capability resolution and validation."""
from __future__ import annotations

from collections.abc import Collection

from backend.llm.model_catalog import (
    responses_model_catalog_entry,
    responses_model_catalog_exact,
)


def _exact_reasoning_entry(model: str):
    """Reasoning capabilities never inherit the context-window prefix fallback."""
    return responses_model_catalog_entry(model) if responses_model_catalog_exact(model) else None


def reasoning_effort_wire_map(
    model: str, levels: Collection[str] = (), wire_api: str = "responses",
) -> dict[str, str]:
    entry = _exact_reasoning_entry(model)
    aliases = entry.reasoning_effort_wire_map if entry is not None else {}
    # ModelInfo::resolve_reasoning_effort (37103d7f). This alias belongs to
    # Responses requests, never to the list of choices a model admits.
    if wire_api in {"responses", "openai-responses"} and "persistent" in levels:
        aliases["persistent"] = "disabled"
    return aliases


def reasoning_effort_wire_value(model: str, effort: str, wire_api: str = "responses") -> str:
    return reasoning_effort_wire_map(model, (effort,), wire_api).get(effort, effort)


def _known_reasoning_effort_levels(model: str, wire_api: str) -> tuple[str, ...]:
    if str(wire_api or "").strip().lower() != "responses":
        return ()
    entry = _exact_reasoning_entry(model)
    return entry.reasoning_effort_levels if entry is not None else ()


def default_reasoning_effort(
    model: str,
    wire_api: str,
    declared_default: object = None,
    declared_levels: object = None,
) -> str:
    """Validate a declared default before applying the protocol fallback."""

    declared = str(declared_default or "").strip().lower()
    levels = reasoning_effort_levels(model, wire_api, declared_levels)
    if declared in levels:
        return declared
    if str(wire_api or "").strip().lower() != "responses":
        return ""
    entry = _exact_reasoning_entry(model)
    default = entry.default_reasoning_effort if entry is not None else ""
    return default if default in levels else ""


def reasoning_effort_levels(
    model: str,
    wire_api: str,
    declared_levels: object = None,
) -> tuple[str, ...]:
    """Resolve provider-declared levels, then exact known-model metadata."""
    if isinstance(declared_levels, (list, tuple)):
        levels = tuple(
            level
            for item in declared_levels
            if (level := str(item or "").strip().lower())
        )
        if levels:
            return tuple(dict.fromkeys(levels))

    if str(wire_api or "").strip().lower() != "responses":
        return ()
    return _known_reasoning_effort_levels(model, wire_api)


def normalize_reasoning_effort(
    model: str,
    wire_api: str,
    effort: str,
    declared_levels: object = None,
    declared_default: object = None,
) -> str:
    """Accept an effort only when resolved capabilities allow it."""
    normalized = str(effort or "").strip().lower()
    levels = reasoning_effort_levels(model, wire_api, declared_levels)
    if not levels:
        return ""
    if not normalized:
        default = default_reasoning_effort(model, wire_api, declared_default, levels)
        return default if default in levels else ""
    return normalized if normalized in levels else ""
