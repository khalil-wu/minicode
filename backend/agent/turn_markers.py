"""Shared markers used to carry interrupted-turn state across providers."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any


TURN_ABORTED_MARKER = "<turn_aborted>"


def interrupted_turn_history_marker(config: Any = None, *, version: str = "") -> dict[str, str] | None:
    """Mirror core/src/tasks/mod.rs and core/src/context/turn_aborted.rs."""
    if config is not None:
        from backend.agents.source_roles import source_agent_options

        options = source_agent_options(config, version=version)
        if not options["interrupt_message"]:
            return None
        version = options["version"]
    developer = version == "v2"
    guidance = (
        "The previous turn was interrupted on purpose." if developer
        else "The user interrupted the previous turn on purpose."
    )
    return {
        "role": "developer" if developer else "user",
        "content_kind": "generic.turn_aborted",
        "content": (
            f"{TURN_ABORTED_MARKER}\n{guidance} Any running unified exec processes may still be running "
            "in the background. If any tools/commands were aborted, they may have partially executed.\n"
            "</turn_aborted>"
        ),
    }


def contains_turn_aborted_marker(value: Any) -> bool:
    """Return whether a provider payload contains the interruption marker."""

    if isinstance(value, str):
        return TURN_ABORTED_MARKER in value
    if isinstance(value, Mapping):
        return any(contains_turn_aborted_marker(item) for item in value.values())
    if isinstance(value, (list, tuple)):
        return any(contains_turn_aborted_marker(item) for item in value)
    content = getattr(value, "content", None)
    if content is not None:
        return contains_turn_aborted_marker(content)
    return False
