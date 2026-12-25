"""Codex 37103d7f paginated turn projection. See NOTICE.source-thread-items."""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections.abc import Mapping
import json
from typing import Any

from .protocol import INVALID_REQUEST, JsonRpcError
from .thread_items import (
    invalid_type, cursor_position, history_cursor, history_mode, page_limit, required_string, validate_page_order,
    validate_supplied_history,
)


def validate_start_history_mode(params: Mapping[str, Any]) -> str | None:
    value = params.get("historyMode")
    if value is None:
        return None
    if not isinstance(value, str):
        raise invalid_type(value, "string or map")
    if value not in ("legacy", "paginated"):
        raise JsonRpcError(INVALID_REQUEST,
            f"Invalid request: unknown variant `{value}`, expected `legacy` or `paginated`")
    return "thread/start.historyMode"


def validate_turn_page(params: Mapping[str, Any]) -> None:
    validate_page_order(params)
    view = params.get("itemsView")
    if view is not None and view not in ("notLoaded", "summary", "full"):
        if not isinstance(view, str):
            raise invalid_type(view, "string or map")
        raise JsonRpcError(INVALID_REQUEST,
            f"Invalid request: unknown variant `{view}`, expected one of `notLoaded`, `summary`, `full`")


def validate_resume_page(params: Mapping[str, Any]) -> str | None:
    reason = None
    if params.get("history") is not None:
        required_string(params, "threadId")
        validate_supplied_history(params["history"])
        reason = "thread/resume.history"
    if not isinstance(params.get("excludeTurns", False), bool):
        raise invalid_type(params["excludeTurns"], "a boolean")
    page = params.get("initialTurnsPage")
    if page is None:
        return reason
    if not isinstance(page, Mapping):
        raise invalid_type(page, "struct ThreadResumeInitialTurnsPageParams")
    # v2/thread.rs:500–511 has no cursor field. Resume always starts a new page.
    validate_turn_page(page)
    return reason or "thread/resume.initialTurnsPage"


def validate_turn_list(params: Mapping[str, Any]) -> str:
    tid = required_string(params, "threadId")
    if params.get("cursor") is not None:
        required_string(params, "cursor")
    validate_turn_page(params)
    return tid


def _summary_items(turn: dict[str, Any]) -> list[dict[str, Any]]:
    # thread-store/src/local/thread_history.rs:368–426,493–538. Only a
    # terminal turn can fall back to a message without a phase.
    items = turn["items"]
    user = next((item for item in items if item["type"] == "userMessage"), None)
    answer = None
    for item in reversed(items):
        if item["type"] != "agentMessage":
            continue
        if item.get("phase") == "final_answer":
            answer = item
            break
        if answer is None and item.get("phase") is None and turn["status"] != "inProgress":
            answer = item
    result = [user] if user is not None else []
    if answer is not None and (user is None or user["id"] != answer["id"]):
        result.append(answer)
    return result


def _project(turn: dict[str, Any], view: str) -> dict[str, Any]:
    if view == "full":
        return turn
    return {**turn, "itemsView": view, "items": _summary_items(turn) if view == "summary" else []}


def _boundaries(snapshot: Mapping[str, Any]) -> set[str]:
    meta = snapshot.get("app_server_meta")
    ids = meta.get("turn_history_boundaries") if isinstance(meta, Mapping) else None
    return {tid for tid in ids if isinstance(tid, str)} if isinstance(ids, list) else set()


def record_turn_cut(snapshot: dict[str, Any], kept: list[dict[str, Any]]) -> None:
    # revert_thread.rs:80–136 creates a replacement rollout. Preserve only
    # retained segment boundaries without persisting discarded IDs or text.
    meta = snapshot.setdefault("app_server_meta", {})
    if kept:
        boundaries = _boundaries(snapshot)
        boundaries.add(kept[-1]["id"])
        meta["turn_history_boundaries"] = [t["id"] for t in kept if t["id"] in boundaries]
    else:
        meta.pop("turn_history_boundaries", None)


class TurnHistory:
    """Index visible turn starts once per request, independent of the requested view."""

    def __init__(self, record: Any, turns: list[dict[str, Any]], start: int):
        self.tid = record.id
        self.paginated = history_mode(record) == "paginated"
        self.turns = turns
        self.positions: dict[str, int] = {}
        self.gaps: set[int] = set()
        # rollout_lineage.rs:458–469,535–542. Each segment begins after
        # metadata. MiniCode stores the turn and its items in compact form.
        self.start = start + 1
        ordinal = self.start
        boundaries = _boundaries(record.context_snapshot or {})
        for turn in turns:
            self.positions[turn["id"]] = ordinal
            ordinal += 1 + len(turn["items"])
            if turn["id"] in boundaries:
                self.gaps.add(ordinal)
                ordinal += 1

    def cursor(self, turn_id: str, *, include_anchor: bool = True) -> str:
        if not self.paginated:
            return json.dumps({"turnId": turn_id, "includeAnchor": include_anchor}, ensure_ascii=False, separators=(",", ":"))
        return history_cursor(self.tid, self.positions[turn_id], scope="turns", include_anchor=include_anchor)

    def _cursor_position(self, cursor: str) -> tuple[int, bool]:
        if self.paginated:
            return cursor_position(cursor, self.tid, self.start, turn_positions=self.positions)
        # thread_processor.rs:6249–6348 uses a stable turn ID in legacy rollouts.
        try:
            anchor = json.loads(cursor)
            key, include = anchor["turnId"], anchor["includeAnchor"]
            if not isinstance(key, str) or not isinstance(include, bool):
                raise ValueError
        except (KeyError, ValueError, TypeError, RecursionError):
            raise JsonRpcError(INVALID_REQUEST, f"invalid cursor: {cursor}") from None
        if key not in self.positions:
            raise JsonRpcError(INVALID_REQUEST, "invalid cursor: anchor turn is no longer present")
        return self.positions[key], include

    def page(self, params: Mapping[str, Any], *, cursor: str | None = None) -> dict[str, Any]:
        reverse = params.get("sortDirection") != "asc"
        view = params.get("itemsView") or "summary"
        limit = page_limit(params.get("limit"))
        lower, upper = 0, len(self.turns)
        if cursor is not None and (self.paginated or self.turns):
            pos, include = self._cursor_position(cursor)
            if pos in self.gaps:
                raise JsonRpcError(INVALID_REQUEST, "invalid cursor: position outside thread lineage")
            def position(turn: dict[str, Any]) -> int:
                return self.positions[turn["id"]]

            if reverse:
                upper = (bisect_right if include else bisect_left)(self.turns, pos, key=position)
            else:
                lower = (bisect_left if include else bisect_right)(self.turns, pos, key=position)
        indices = range(upper - 1, -1, -1) if reverse else range(lower, upper)
        page = [_project(self.turns[i], view) for i in indices[:limit]]
        return {
            "data": page,
            "nextCursor": self.cursor(page[-1]["id"], include_anchor=False) if len(indices) > limit else None,
            "backwardsCursor": self.cursor(page[0]["id"]) if page else None,
        }
