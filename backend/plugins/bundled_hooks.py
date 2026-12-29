"""Temporary cleanup-hook allowlist shared by local and executor plugin discovery.

1:1 port of `codex-rs/plugin/src/bundled_hooks.rs`.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from backend.hooks.models import HookEvent

_CLEANUP_EVENTS = frozenset({
    HookEvent.STOP.value,
    HookEvent.INTERRUPT.value,
    HookEvent.SUBAGENT_STOP.value,
})


@dataclass(frozen=True)
class BundledHookTarget:
    kind: str  # "mcp_server" | "app"
    server: str
    tool: str
    connector_id: str | None = None


@dataclass(frozen=True)
class BundledHook:
    plugin_id: str
    events: frozenset[str]
    target: BundledHookTarget


_BUNDLED_MCP_CLEANUP_SPECS: tuple[tuple[str, str, str], ...] = (
    ("browser", "node_repl", "turn_ended"),
    ("chrome", "node_repl", "turn_ended"),
    ("chrome-dev", "node_repl", "turn_ended"),
    ("chrome-internal", "node_repl", "turn_ended"),
    ("computer-use", "node_repl", "turn_ended"),
    ("unified-computer-use", "cua_repl", "turn_ended"),
)
_BUNDLED_MARKETPLACES: tuple[str, ...] = ("openai-bundled", "minicode-bundled")

ALLOWLISTED_BUNDLED_HOOKS: tuple[BundledHook, ...] = (
    *(
        BundledHook(
            plugin_id=f"{plugin_name}@{marketplace}",
            events=_CLEANUP_EVENTS,
            target=BundledHookTarget(kind="mcp_server", server=server, tool=tool),
        )
        for marketplace in _BUNDLED_MARKETPLACES
        for plugin_name, server, tool in _BUNDLED_MCP_CLEANUP_SPECS
    ),
    BundledHook(
        plugin_id="browser@openai-curated-remote",
        events=_CLEANUP_EVENTS,
        target=BundledHookTarget(
            kind="app",
            server="codex_apps",
            connector_id="connector_openai_browser",
            tool="browser.turn_ended",
        ),
    ),
)

_EVENT_NAME_ALIASES: dict[str, str] = {
    "stop": HookEvent.STOP.value,
    "interrupt": HookEvent.INTERRUPT.value,
    "subagentstop": HookEvent.SUBAGENT_STOP.value,
    "subagent_stop": HookEvent.SUBAGENT_STOP.value,
}


def normalize_bundled_hook_event(raw_event: str | HookEvent) -> str:
    if isinstance(raw_event, HookEvent):
        return raw_event.value
    cleaned = str(raw_event or "").strip()
    compact = cleaned.replace("-", "").replace("_", "").lower()
    if compact in _EVENT_NAME_ALIASES:
        return _EVENT_NAME_ALIASES[compact]
    return cleaned.lower()


def is_allowlisted_bundled_cleanup_hook(
    *,
    plugin_id: str,
    event: str | HookEvent,
    matcher: str | None,
    handler: Mapping[str, Any],
    app_connector_id: str | None = None,
) -> bool:
    """Match a narrow unsigned cleanup MCP hook exception (`bundled_hooks.rs:117-156`)."""
    if not isinstance(handler, Mapping):
        return False
    handler_type = str(handler.get("type") or "").strip().lower()
    if handler_type != "mcp_tool":
        return False
    if matcher is not None and str(matcher).strip() != "":
        return False
    server = str(handler.get("server") or "").strip()
    tool = str(handler.get("tool") or "").strip()
    if not server or not tool:
        return False
    raw_input = handler.get("input")
    input_is_empty = raw_input is None or (isinstance(raw_input, Mapping) and len(raw_input) == 0)
    normalized_event = normalize_bundled_hook_event(event)
    clean_plugin_id = str(plugin_id or "").strip()
    for hook in ALLOWLISTED_BUNDLED_HOOKS:
        if hook.plugin_id != clean_plugin_id or normalized_event not in hook.events:
            continue
        target = hook.target
        if target.kind == "mcp_server":
            if server == target.server and tool == target.tool:
                return True
        elif target.kind == "app":
            if (
                server == target.server
                and tool == target.tool
                and input_is_empty
                and app_connector_id == target.connector_id
            ):
                return True
    return False
