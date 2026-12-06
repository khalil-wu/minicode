"""External-context detection for MiniCode memory isolation."""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any

from backend.agent.tool_common import WEB_FETCH_TOOL_NAMES, WEB_SEARCH_TOOL_NAMES


_EXTERNAL_CONTEXT_TOOL_NAMES = frozenset(
    {
        *WEB_SEARCH_TOOL_NAMES,
        *WEB_FETCH_TOOL_NAMES,
        "tool_search",
        "browser_control",
        "list_mcp_resources",
        "list_mcp_resource_templates",
        "read_mcp_resource",
        "subscribe_mcp_resource",
        "unsubscribe_mcp_resource",
        "list_mcp_resource_notifications",
        "list_mcp_prompts",
        "get_mcp_prompt",
    }
)
_NON_CONTEXT_STATUSES = frozenset(
    {"running", "pending", "failed", "error", "blocked", "timeout", "cancelled"}
)


def external_context_source(tool_name: Any) -> str | None:
    """Return the stable source id for a tool that can introduce external data."""

    name = str(tool_name or "").strip().lower()
    if not name:
        return None
    if name.startswith("mcp__") or name in _EXTERNAL_CONTEXT_TOOL_NAMES:
        return name
    if name.startswith(("list_mcp_", "read_mcp_", "get_mcp_", "subscribe_mcp_", "unsubscribe_mcp_")):
        return name
    return None


def response_item_may_include_external_context(item: Any) -> bool:
    """Match Codex ``response_item_may_include_external_context`` (stream_events_utils.rs)."""

    if not isinstance(item, dict):
        return False
    item_type = str(item.get("type") or "").strip().lower()
    if item_type in {"tool_search_call", "tool_search_output", "web_search_call"}:
        return True
    if item_type == "function_call_output":
        call_id = item.get("call_id") if "call_id" in item else item.get("callId")
        if call_id is None or not str(call_id).strip():
            return True
    return False


def pollution_sources_from_tool_calls(records: Iterable[Any]) -> list[str]:
    """Collect external sources whose result reached a completed turn."""

    sources: list[str] = []
    seen: set[str] = set()
    for raw_record in records:
        if not isinstance(raw_record, dict):
            continue
        if response_item_may_include_external_context(raw_record):
            source = str(raw_record.get("type") or "record_completed_response_item").strip().lower()
            if source not in seen:
                seen.add(source)
                sources.append(source)
            continue
        status = str(raw_record.get("status") or "").strip().lower()
        if status in _NON_CONTEXT_STATUSES:
            continue
        source = external_context_source(
            raw_record.get("name") or raw_record.get("tool_name")
        )
        if source is None and (
            raw_record.get("external_context") is True
            or raw_record.get("externalContext") is True
        ):
            name = str(raw_record.get("name") or raw_record.get("tool_name") or "").strip().lower()
            source = name or "external_context"
        if source is None or source in seen:
            continue
        seen.add(source)
        sources.append(source)
    return sources


def pollution_sources_from_transcript(transcript: Iterable[Any]) -> list[str]:
    """Recompute pollution after replay, truncation, import, or context forking."""

    records: list[dict[str, Any]] = []
    for raw_message in transcript:
        if not isinstance(raw_message, dict):
            continue
        if response_item_may_include_external_context(raw_message):
            records.append(raw_message)
        for items_key in ("provider_items", "items"):
            raw_items = raw_message.get(items_key)
            if isinstance(raw_items, list):
                for item in raw_items:
                    if response_item_may_include_external_context(item):
                        records.append(item)
        tool_calls = raw_message.get("tool_calls")
        if isinstance(tool_calls, list):
            records.extend(item for item in tool_calls if isinstance(item, dict))
        blocks = raw_message.get("blocks")
        if not isinstance(blocks, list):
            continue
        for block in blocks:
            if not isinstance(block, dict):
                continue
            if response_item_may_include_external_context(block):
                records.append(block)
                continue
            if block.get("type") != "tool_call":
                continue
            record = block.get("record")
            if isinstance(record, dict):
                records.append(record)
    return pollution_sources_from_tool_calls(records)


def fork_memory_state(
    parent_memory_mode: Any,
    transcript: Iterable[Any],
    *,
    memory_settings: Any,
) -> tuple[str, bool, list[str]]:
    """Compute ``(memory_mode, memory_polluted, memory_pollution_sources)`` for a fork."""

    disable_on_external = bool(getattr(memory_settings, "disable_on_external_context", False))
    sources = pollution_sources_from_transcript(transcript) if disable_on_external else []
    if sources:
        return "polluted", True, sources
    normalized_parent = str(parent_memory_mode or "").strip().lower()
    if normalized_parent == "disabled":
        return "disabled", False, []
    if normalized_parent == "polluted" or normalized_parent != "enabled":
        clean_mode = "enabled" if bool(getattr(memory_settings, "generate_memories", True)) else "disabled"
        return clean_mode, False, []
    return "enabled", False, []
