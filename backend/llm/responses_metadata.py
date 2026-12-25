"""Codex Responses metadata rules. See app_server/NOTICE.source-turn-metadata."""
from __future__ import annotations

import json
from collections.abc import Mapping
from typing import Any

from backend.llm.provider_contracts import ModelDefinition
from backend.version import __version__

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


def routes_approval_policy_to_guardian(policy: str, reviewer: str | None) -> bool:
    return policy in ("on-request", "granular") and reviewer in ("auto_review", "guardian_subagent")


def responses_review_metadata(model: ModelDefinition | None, auto_review_enabled: bool) -> dict[str, bool]:
    """Codex ExecutionMetadata and TurnMetadataState use the same three review flags."""
    extra = model.extra if model is not None else {}
    guardian = extra.get("guardian")
    if guardian is None:
        required = extra.get("node_repl_auto_review_required") is True
    else:
        mode = guardian.get("computer_use") if isinstance(guardian, Mapping) else None
        required = isinstance(mode, str) and mode != "disabled"
    return {"auto_review_enabled": auto_review_enabled, "node_repl_auto_review_required": required,
            "node_repl_disabled": extra.get("node_repl_disabled") is True}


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


# TurnMetadataState::current_meta_value_for_extension_request starts from
# the turn template, before Responses request and window facts are added.
_EXTENSION_TURN_FIELDS = frozenset({
    "session_id", "thread_id", "turn_id", "turn_started_at_unix_ms", "thread_source", "turn_trigger",
    "forked_from_thread_id", "parent_thread_id", "subagent_kind", "sandbox", "sandbox_mode",
    "auto_review_enabled", "node_repl_auto_review_required", "node_repl_disabled", "workspaces",
})


def extension_turn_metadata(metadata: dict[str, Any] | None, *, configured: tuple[tuple[str, str], ...],
                            model: str, reasoning_effort: str | None) -> str | None:
    """Project the issuing step onto native Images and standalone Search requests."""
    source = (metadata or {}).get("_source_responses_metadata")
    if not source:
        return None
    result = {key: value for key, value in source.items()
              if key not in RESERVED_METADATA_KEYS or key in _EXTENSION_TURN_FIELDS}
    result.update(configured_turn_metadata(configured))
    if not result.get("workspaces"):
        result.pop("workspaces", None)
    if result.get("parent_thread_id") is not None:
        result.pop("forked_from_thread_id", None)
    if is_targeted_continuation(result.get("misalignment_override")):
        result.pop("misalignment_override")
    result.update(model=model, codex_version=__version__)
    if reasoning_effort and reasoning_effort != "off":
        result["reasoning_effort"] = reasoning_effort
    else:
        result.pop("reasoning_effort", None)
    if source.get("user_input_requested_during_turn") is True:
        result["user_input_requested_during_turn"] = True
    else:
        result.pop("user_input_requested_during_turn", None)
    return json.dumps(result, ensure_ascii=True, separators=(",", ":"))
