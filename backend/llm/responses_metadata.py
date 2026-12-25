"""Codex Responses metadata rules. See app_server/NOTICE.source-turn-metadata."""
from __future__ import annotations

import json
from typing import Any

# core/src/responses_metadata.rs::RESERVED_METADATA_KEYS at 37103d7f.
# Only client extras are filtered. An internal request may own these keys.
RESERVED_METADATA_KEYS = frozenset({
    "guardian_credits_requested", "guardian_recorded_items", "mcp_attribution",
    "installation_id", "x-codex-installation-id", "session_id", "thread_id", "agent_name", "turn_id",
    "window_id", "window_number", "context_window_id", "x-codex-window-id", "x-codex-turn-metadata",
    "x-codex-parent-thread-id", "x-openai-subagent", "request_kind", "compaction", "code_mode_tool_names",
    "tool_namespaces_info", "turn_started_at_unix_ms", "history_ingest_requested", "analytics_enabled",
    "history_initialization", "forked_from_thread_id", "forked_from_ordinal_exclusive", "parent_thread_id",
    "parent_turn_id", "root_turn_id", "subagent_kind", "thread_source", "turn_trigger", "sandbox",
    "sandbox_mode", "auto_review_enabled", "node_repl_auto_review_required", "node_repl_disabled", "workspaces",
})

# Existing configurations may contain these fields. Core still owns their
# values on the wire, just as it does for every other reserved field.
BACKWARD_COMPATIBLE_RESERVED_METADATA_KEYS = frozenset({
    "guardian_recorded_items", "window_number", "forked_from_ordinal_exclusive", "analytics_enabled",
})


def configured_turn_metadata(configured: tuple[tuple[str, str], ...]) -> dict[str, str]:
    """TurnMetadataState::set_responses_api_metadata accepts no review acknowledgement."""
    return {k: v for k, v in configured if k not in RESERVED_METADATA_KEYS and k != "misalignment_override"}


def is_targeted_continuation(value: Any) -> bool:
    """turn_metadata.rs treats a top-level review_target, even null, as targeted."""
    if not isinstance(value, str):
        return False
    try:
        parsed = json.loads(value)
    except (ValueError, RecursionError):
        return False
    return isinstance(parsed, dict) and "review_target" in parsed
