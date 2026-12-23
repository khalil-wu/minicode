"""Codex 37103d7f token_usage_replay.rs. See NOTICE.source-thread-items."""
from __future__ import annotations

from collections.abc import Mapping
from copy import deepcopy
from typing import Any

from backend.llm.rate_limits import token_usage_info_for_api


def retain_token_counts(snapshot: dict[str, Any], kept_turns: list[dict[str, Any]]) -> None:
    """Restore Session::last_token_info_from_rollout at a fork or revert boundary."""
    counts = snapshot.pop("app_server_token_counts", {})
    retained = {turn["id"]: counts[turn["id"]] for turn in kept_turns if turn["id"] in counts}
    if not retained:
        snapshot.pop("token_usage_info", None)
        snapshot.pop("app_server_token_usage", None)
        return
    info = next(reversed(retained.values()))
    snapshot["app_server_token_counts"] = retained
    snapshot["token_usage_info"] = deepcopy(info)
    snapshot["app_server_token_usage"] = token_usage_info_for_api(info)["total"]


def restored_token_usage(
    record: Any,
    turns: list[dict[str, Any]],
    *,
    history: list[dict[str, Any]] | None = None,
) -> dict[str, Any] | None:
    """Map the last TokenCount to a visible turn without recording a second sample."""
    snapshot = record.context_snapshot or {}
    info = snapshot.get("token_usage_info")
    if not isinstance(info, Mapping):
        return None
    # Warm paginated resumes only load the requested turns. A cold resume or
    # a fork can use the explicit rollout owner, then its reconstructed index.
    turn_id = None
    if history:
        counts = snapshot.get("app_server_token_counts", {})
        for position in reversed(range(len(history))):
            owner = history[position]["id"]
            if owner not in counts:
                continue
            if not turns or any(t["id"] == owner for t in turns):
                turn_id = owner
            elif position < len(turns):
                turn_id = turns[position]["id"]
            break
    if not turn_id and turns:
        turn_id = next((t["id"] for t in reversed(turns) if t["status"] in {"completed", "failed"}), turns[-1]["id"])
    if not turn_id:
        return None
    return {"threadId": record.id, "turnId": turn_id, "tokenUsage": token_usage_info_for_api(info)}
