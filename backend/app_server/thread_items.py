"""Codex 37103d7f, thread_processor.rs and thread_history/segment_paging.rs.

See NOTICE.source-thread-items. Stored order comes from the same transcript
projection that serves thread/read and thread/resume.
"""
from __future__ import annotations

from collections.abc import Mapping
import json
import re
from typing import Any

from backend.conversations.models import CONVERSATION_ID_PATTERN
from .protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError


def invalid_type(value: Any, expected: str) -> JsonRpcError:
    if value is None:
        kind = "null"
    elif isinstance(value, bool):
        kind = f"boolean `{str(value).lower()}`"
    elif isinstance(value, (int, float)):
        kind = f"{'integer' if isinstance(value, int) else 'floating point'} `{value}`"
    elif isinstance(value, str):
        kind = f"string {json.dumps(value, ensure_ascii=False)}"
    else:
        kind = "map" if isinstance(value, Mapping) else "sequence"
    return JsonRpcError(INVALID_REQUEST, f"Invalid request: invalid type: {kind}, expected {expected}")


def page_limit(value: Any, *, default: int = 25, maximum: int | None = 100) -> int:
    # thread_processor.rs:3064–3113,3758–3763,6201–6213. Loaded threads
    # use the full collection as the default and have no page-size cap.
    if value is None:
        return default
    if type(value) is not int:
        raise invalid_type(value, "u32")
    if not 0 <= value < 2**32:
        raise JsonRpcError(INVALID_REQUEST, f"Invalid request: invalid value: integer `{value}`, expected u32")
    return min(max(value, 1), maximum) if maximum is not None else max(value, 1)


def validate_page_order(params: Mapping[str, Any]) -> None:
    page_limit(params.get("limit"))
    order = params.get("sortDirection")
    if order is not None and order not in ("asc", "desc"):
        if not isinstance(order, str):
            raise invalid_type(order, "string or map")
        raise JsonRpcError(INVALID_REQUEST, f"Invalid request: unknown variant `{order}`, expected `asc` or `desc`")


def required_string(params: Mapping[str, Any], field: str) -> str:
    if field not in params:
        raise JsonRpcError(INVALID_REQUEST, f"Invalid request: missing field `{field}`")
    if not isinstance(params[field], str):
        raise invalid_type(params[field], "a string")
    return params[field]


def validate_supplied_history(history: Any) -> None:
    """Decode the required ResponseItem fields before checking the running thread."""
    if not isinstance(history, list):
        raise invalid_type(history, "a sequence")
    for item in history:
        if not isinstance(item, Mapping):
            raise invalid_type(item, "internally tagged enum ResponseItem")
        if "type" not in item:
            raise JsonRpcError(INVALID_REQUEST, "Invalid request: missing field `type`")
        kind = item["type"]
        if kind == "message":
            required_string(item, "role")
            if "content" not in item:
                raise JsonRpcError(INVALID_REQUEST, "Invalid request: missing field `content`")
            if not isinstance(item["content"], list):
                raise invalid_type(item["content"], "a sequence")
            for part in item["content"]:
                if not isinstance(part, Mapping):
                    raise invalid_type(part, "internally tagged enum ContentItem")
                part_type = required_string(part, "type")
                if part_type in ("input_text", "output_text"):
                    required_string(part, "text")
                elif part_type in ("input_image", "input_audio"):
                    medium = "image" if part_type == "input_image" else "audio"
                    if not any(isinstance(part.get(k), str) for k in (medium + "_url", "file_id")):
                        raise JsonRpcError(INVALID_REQUEST,
                            f"Invalid request: data did not match any variant of untagged enum {medium.title()}Reference")
                else:
                    raise JsonRpcError(INVALID_REQUEST, f"Invalid request: unknown variant `{part_type}`, "
                        "expected one of `input_text`, `input_image`, `input_audio`, `output_text`")
        elif kind == "function_call":
            for field in ("name", "arguments", "call_id"):
                required_string(item, field)
        elif kind == "custom_tool_call":
            for field in ("call_id", "name", "input"):
                required_string(item, field)
        elif kind in ("function_call_output", "custom_tool_call_output"):
            if kind == "custom_tool_call_output" or item.get("call_id") is not None:
                required_string(item, "call_id")
            if "output" not in item:
                raise JsonRpcError(INVALID_REQUEST, "Invalid request: missing field `output`")
        elif kind == "reasoning":
            if "summary" not in item:
                raise JsonRpcError(INVALID_REQUEST, "Invalid request: missing field `summary`")
            if not isinstance(item["summary"], list):
                raise invalid_type(item["summary"], "a sequence")


def validate_params(method: str, params: Mapping[str, Any]) -> str | None:
    """Decode typed fields before the experimental API gate and storage checks."""
    exact = method == "thread/items/read"
    for field in ("threadId", "turnId"):
        if field == "turnId" and not exact and params.get(field) is None:
            continue
        required_string(params, field)
    if exact:
        if "itemIds" not in params:
            raise JsonRpcError(INVALID_REQUEST, "Invalid request: missing field `itemIds`")
        ids = params["itemIds"]
        if not isinstance(ids, list):
            raise invalid_type(ids, "a sequence")
        for item_id in ids:
            if not isinstance(item_id, str):
                raise invalid_type(item_id, "a string")
        return method
    cursor = params.get("cursor")
    if cursor is not None and not isinstance(cursor, str) and not (
        isinstance(cursor, Mapping) and cursor.get("type") == "item" and isinstance(cursor.get("itemId"), str)
    ):
        raise JsonRpcError(INVALID_REQUEST, "Invalid request: data did not match any variant of untagged enum ThreadItemsListCursor")
    validate_page_order(params)
    defer = params.get("deferOutput")
    if defer is None:
        return None
    if not isinstance(defer, Mapping):
        raise invalid_type(defer, "struct ThreadItemOutputDeferral")
    fields = ("commandExecution", "mcpToolCall")
    for field in fields:
        if field in defer and not isinstance(defer[field], bool):
            raise invalid_type(defer[field], "a boolean")
    return next((f"{method}.deferOutput.{field}" for field in fields if defer.get(field)), None)


def is_local_thread(tid: str) -> bool:
    """Accept MiniCode store keys and wire UUIDs. Unknown UUIDs have no local rollout."""
    if CONVERSATION_ID_PATTERN.fullmatch(tid):
        return True
    # protocol/src/thread_id.rs:41–43 uses uuid 1.20's simple, hyphenated,
    # braced and URN forms. The latter two require hyphenation.
    value = tid
    if tid.startswith("urn:uuid:"):
        value = tid[9:]
    elif tid.startswith("{") and tid.endswith("}"):
        value = tid[1:-1]
    if bad := re.search(r"[^0-9a-fA-F-]", value):
        index = tid.index(value) + bad.start() + 1
        reason = ("invalid character: expected an optional prefix of `urn:uuid:` followed by [0-9a-fA-F-], "
                  f"found `{bad.group()}` at {index}")
    elif "-" not in value and value == tid:
        if len(value) == 32:
            return False
        reason = f"invalid length: expected length 32 for simple format, found {len(value)}"
    elif len(parts := value.split("-")) != 5:
        reason = f"invalid group count: expected 5, found {len(parts)}"
    else:
        for i, (part, length) in enumerate(zip(parts, (8, 4, 4, 4, 12), strict=True)):
            if len(part) != length:
                reason = f"invalid group length in group {i}: expected {length}, found {len(part)}"
                break
        else:
            return False
    raise JsonRpcError(INVALID_REQUEST, f"invalid thread id: {reason}")


def history_mode(record: Any) -> str:
    """The persisted session policy is available on both records and list summaries."""
    policy = getattr(record, "app_server_policy", None)
    if policy is None:
        policy = (getattr(record, "context_snapshot", None) or {}).get("app_server_policy")
    return "legacy" if isinstance(policy, Mapping) and policy.get("history_mode") == "legacy" else "paginated"


def has_materialized_history(record: Any, active: tuple[str, ...]) -> bool:
    """An initialized rollout remains queryable after reverting all its turns."""
    if record is None or getattr(record, "ephemeral", False):
        return False
    if record.transcript or active or getattr(record, "parent_conversation_id", None):
        return True
    meta = (record.context_snapshot or {}).get("app_server_meta")
    return isinstance(meta, Mapping) and meta.get("history_mode") == "paginated"


def has_paginated_history(record: Any, active: tuple[str, ...]) -> bool:
    return has_materialized_history(record, active) and history_mode(record) == "paginated"


def history_cursor(tid: str, ordinal: int, *, scope: str, include_anchor: bool) -> str:
    return json.dumps({"requestedThreadId": tid, "rolloutOrdinal": ordinal, "includeAnchor": include_anchor,
                       "scope": {"kind": scope}}, ensure_ascii=False, separators=(",", ":"))


def item_cursor(tid: str, ordinal: int, *, include_anchor: bool) -> str:
    return history_cursor(tid, ordinal, scope="itemsByCreatedAtOrdinal", include_anchor=include_anchor)


def cursor_position(
    token: str, tid: str, start: int, *,
    item_rows: list[dict[str, Any]] | None = None,
    turn_positions: dict[str, int] | None = None,
) -> tuple[int, bool]:
    # thread_history/read.rs:277–308. A cursor is scoped to a thread and
    # ordering, so callers can change the turn filter across requests.
    turns = turn_positions is not None
    scope = "turns" if turns else "itemsByCreatedAtOrdinal"
    try:
        if token.lstrip().startswith("{"):
            payload = json.loads(token)
            pos, include = payload["rolloutOrdinal"], payload["includeAnchor"]
            if (payload["requestedThreadId"] == tid and payload["scope"]["kind"] == scope
                    and type(pos) is int and 0 <= pos < 2**63 and isinstance(include, bool)):
                if pos < start:
                    raise JsonRpcError(INVALID_REQUEST, "invalid cursor: position outside thread lineage")
                return pos, include
        else:
            # A desktop session can hold a cursor issued before the upgrade.
            from .service import _decode_pagination_cursor

            try:
                old = _decode_pagination_cursor(token, expected_kind="turns" if turns else "items", thread_id=tid)
            except JsonRpcError:
                old = None
            if old is not None and turn_positions is not None:
                return turn_positions[old["turnId"]], bool(old["includeAnchor"])
            if old is not None and item_rows is not None:
                for pos, row in enumerate(item_rows, start):
                    if row["turnId"] == old["turnId"] and row["item"]["id"] == old["itemId"]:
                        return pos, bool(old["includeAnchor"])
    except (ValueError, TypeError, KeyError, RecursionError):
        pass
    raise JsonRpcError(INVALID_REQUEST, f"invalid cursor: {token}")


def item_page(params: Mapping[str, Any], rows: list[dict[str, Any]], start: int) -> dict[str, Any]:
    """Filter by stored ID and paginate in ordinal order, independent of wall time."""
    tid, turn_id, cursor = params["threadId"], params.get("turnId"), params.get("cursor")
    limit = page_limit(params.get("limit"))
    reverse = params.get("sortDirection") == "desc"
    anchor = None
    include = False
    if isinstance(cursor, Mapping):
        anchor = next((i for i, row in enumerate(rows, start) if row["turnId"] == turn_id
                       and row["item"]["id"] == cursor["itemId"]), None)
        if not cursor["itemId"] or anchor is None:
            raise JsonRpcError(INVALID_PARAMS, "cursor.itemId does not identify an item in the requested history scope")
    elif cursor is not None:
        anchor, include = cursor_position(cursor, tid, start, item_rows=rows)
    # As on the timeline, each persisted item inside an assistant row owns
    # one position. Do not number only the items matching the turn filter.
    lower, upper = 0, len(rows)
    if anchor is not None:
        if reverse:
            upper = min(upper, anchor - start + int(include))
        else:
            lower = anchor - start + int(not include)
    indices = range(upper - 1, -1, -1) if reverse else range(lower, upper)
    page = []
    for i in indices:
        if turn_id is not None and rows[i]["turnId"] != turn_id:
            continue
        page.append((start + i, rows[i]))
        if len(page) > limit:
            break
    return {
        "data": [row for _, row in page[:limit]],
        "nextCursor": item_cursor(tid, page[limit - 1][0], include_anchor=False) if len(page) > limit else None,
        "backwardsCursor": item_cursor(tid, page[0][0], include_anchor=True) if page else None,
    }
