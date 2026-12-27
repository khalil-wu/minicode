"""Restore the selected multi-agent runtime from persisted model context."""
from __future__ import annotations

from collections.abc import Mapping
from typing import Any


def multi_agent_version_from_snapshot(snapshot: Any) -> str | None:
    """Prefer session metadata, then the latest context with a recorded version."""
    if not isinstance(snapshot, Mapping):
        return None
    # codex-rs/history/src/lib.rs::multi_agent_version_from_items
    for key in ("multi_agent_version", "multiAgentVersion", "source_spawn_version"):
        version = snapshot.get(key)
        if isinstance(version, str) and version.strip():
            return version.strip()

    def context_version(context: Any) -> str | None:
        version = context.get("multi_agent_version") if isinstance(context, Mapping) else None
        return version.strip() if isinstance(version, str) and version.strip() else None

    items = snapshot.get("turn_context_items")
    if isinstance(items, list):
        for item in reversed(items):
            if isinstance(item, Mapping) and (version := context_version(item.get("context"))) is not None:
                return version
    return context_version(snapshot.get("reference_context_item"))
