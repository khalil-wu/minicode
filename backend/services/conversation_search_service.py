"""Session-owned, paged search of public conversation bodies."""
from __future__ import annotations

import base64
import binascii
import json
import re
from typing import Any

from backend.conversations.search import search_conversation_summary
from backend.owner_scope import canonical_workspace_root
from backend.services.chat_api_service import ChatApiServiceError


def conversation_search_page(
    session: Any, *, session_id: str, query: str, archived: bool = False,
    project: str | None = None, sort: str = "updated", cursor: str = "", limit: int = 50,
) -> dict[str, Any]:
    query = query.strip()
    if not query:
        raise ChatApiServiceError(422, "Search requires a non-empty query.")
    if not session.config.feature_flags.enabled("global_search"):
        raise ChatApiServiceError(403, "Conversation search is disabled.")
    repository = session.conversation_repo
    store_id, _, summaries = repository.list_conversations_with_revision(conversation_type="main")
    project_key = canonical_workspace_root(project) if project is not None else None
    owner = {"session_id": session_id, "store": store_id, "query": query,
             "archived": archived, "project": project_key, "sort": sort}
    after = None
    if cursor:
        try:
            decoded = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
        except (binascii.Error, ValueError, UnicodeError) as exc:
            raise ChatApiServiceError(400, "Invalid conversation search cursor.") from exc
        if not isinstance(decoded, dict) or decoded.get("owner") != owner:
            raise ChatApiServiceError(409, "The search cursor belongs to a different session or query.")
        after = decoded.get("after")
        if not isinstance(after, list) or len(after) != 2 or not all(isinstance(value, str) for value in after):
            raise ChatApiServiceError(400, "Invalid conversation search cursor.")

    def sort_key(summary):
        return (summary.title.casefold(), summary.id) if sort == "alphabetical" else (
            summary.created_at if sort == "created" else summary.updated_at, summary.id)

    candidates = [summary for summary in summaries if summary.archived == archived
                  and (project_key is None or canonical_workspace_root(
                      summary.project_id if summary.project_id is not None
                      else summary.workspace_root or summary.worktree_path) == project_key)]
    fts_candidates_fn = getattr(repository, "search_body_candidate_ids_fts", None)
    if callable(fts_candidates_fn):
        fts_matched_ids = fts_candidates_fn(query)
        candidates = [summary for summary in candidates if summary.id in fts_matched_ids]
    candidates.sort(key=sort_key, reverse=sort != "alphabetical")
    if after is not None:
        candidates = [summary for summary in candidates if
                      (sort_key(summary) > tuple(after) if sort == "alphabetical" else sort_key(summary) < tuple(after))]
    pattern = re.compile(re.escape(query), re.IGNORECASE)
    results = []
    scanned = 0
    # Non-matching conversations also advance the cursor. An empty result page
    # can therefore be followed without scanning the entire store in one HTTP request.
    scan_limit = min(200, max(50, limit * 4))
    for summary in candidates[:scan_limit]:
        scanned += 1
        match = repository.find_transcript_match(summary.id, pattern)
        if match is None:
            continue
        results.append({"conversation": search_conversation_summary(summary), **match})
        if len(results) == limit:
            break
    if scanned == len(candidates):
        return {"data": results, "next_cursor": None}
    next_cursor = base64.urlsafe_b64encode(json.dumps({"owner": owner, "after": sort_key(candidates[scanned - 1])},
                                                   ensure_ascii=False).encode()).decode().rstrip("=")
    return {"data": results, "next_cursor": next_cursor}


def _message_id_for_turn_item(item: dict[str, Any], turn_messages: list[dict[str, Any]]) -> str | None:
    item_id = str(item.get("id") or "").strip()
    if not item_id:
        return None
    for msg in turn_messages:
        if not isinstance(msg, dict):
            continue
        msg_id = str(msg.get("id") or "").strip()
        if not msg_id:
            continue
        if msg_id == item_id or item_id.startswith(f"{msg_id}_"):
            return msg_id
        for tc in msg.get("tool_calls") or ():
            if isinstance(tc, dict) and str(tc.get("id") or "").strip() == item_id:
                return msg_id
        for block in msg.get("blocks") or ():
            if not isinstance(block, dict):
                continue
            for key in ("id", "itemId", "item_id", "callId", "call_id"):
                if str(block.get(key) or "").strip() == item_id:
                    return msg_id
            nested = block.get("record") or block.get("item")
            if isinstance(nested, dict) and str(nested.get("id") or nested.get("call_id") or "").strip() == item_id:
                return msg_id
    return None


def conversation_search_occurrences_page(
    session: Any,
    *,
    conversation_id: str,
    query: str,
    case_sensitive: bool = False,
    cursor: str = "",
    limit: int = 50,
) -> dict[str, Any]:
    """Paged in-conversation match lookup aligned with App-Server ``thread/searchOccurrences``."""
    from backend.app_server.service import (
        _encode_pagination_cursor,
        _extract_transcript_turns,
    )
    from backend.conversations.search import (
        OccurrencesCursorError,
        decode_occurrences_cursor,
        search_turn_occurrences,
    )

    cid = str(conversation_id or "").strip()
    if not cid:
        raise ChatApiServiceError(422, "conversation_id is required.")
    if not isinstance(query, str) or not query.strip():
        raise ChatApiServiceError(422, "Search requires a non-empty query.")
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > 200:
        raise ChatApiServiceError(422, "limit must be an integer between 1 and 200.")

    clean_cursor = str(cursor or "").strip()
    if clean_cursor:
        try:
            decode_occurrences_cursor(
                clean_cursor,
                thread_id=cid,
                search_term=query,
                case_sensitive=case_sensitive,
            )
        except OccurrencesCursorError as exc:
            raise ChatApiServiceError(400, str(exc)) from exc

    repository = session.conversation_repo
    record = repository.get_conversation(cid)
    if record is None:
        raise ChatApiServiceError(404, f"Conversation not found: {cid}")

    turns, _entries, turn_messages = _extract_transcript_turns(record.transcript)

    def _turn_cursor(turn_id: str) -> str:
        return _encode_pagination_cursor({
            "v": 1,
            "kind": "turns",
            "threadId": cid,
            "turnId": turn_id,
            "includeAnchor": True,
        })

    def _resolve_msg_id(item: dict[str, Any], turn_idx: int) -> str | None:
        msgs_for_turn = turn_messages[turn_idx] if turn_idx < len(turn_messages) else []
        return _message_id_for_turn_item(item, msgs_for_turn)

    try:
        return search_turn_occurrences(
            thread_id=cid,
            turns=turns,
            search_term=query,
            case_sensitive=case_sensitive,
            cursor=clean_cursor or None,
            limit=limit,
            turn_cursor_builder=_turn_cursor,
            message_id_resolver=_resolve_msg_id,
        )
    except OccurrencesCursorError as exc:
        raise ChatApiServiceError(400, str(exc)) from exc
