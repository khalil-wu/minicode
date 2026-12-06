"""Search excerpts from the same public text the conversation renders."""
from __future__ import annotations

import base64
import json
import re
from collections.abc import Callable, Mapping
from typing import Any

from markdown_it import MarkdownIt

from backend.agent.public_projection import public_text
from .models import ConversationSummary

SNIPPET_CONTEXT_BEFORE_CHARS = 48
SNIPPET_CONTEXT_AFTER_CHARS = 96

_SEARCH_MARKDOWN_PARSER = MarkdownIt("commonmark").enable(["strikethrough", "table"])
_MARKDOWN_BLOCK_CLOSE_TOKENS = frozenset(
    {
        "paragraph_close",
        "heading_close",
        "blockquote_close",
        "bullet_list_close",
        "ordered_list_close",
        "list_item_close",
        "table_close",
        "thead_close",
        "tbody_close",
        "tr_close",
        "th_close",
        "td_close",
    }
)
_USER_TEXT_BLOCK_TYPES = frozenset({"", "text", "input_text", "output_text"})


class OccurrencesCursorError(ValueError):
    """Raised when a search-occurrences pagination cursor is malformed or bound to another query."""


def search_conversation_summary(summary: ConversationSummary) -> dict[str, Any]:
    """Only the identity, ordering and owner metadata consumed by search rows."""
    text_fields = (("id", 1_024), ("title", 512), ("created_at", 128), ("updated_at", 128),
                   ("conversation_type", 64), ("workspace_root", 4_096),
                   ("execution_cwd", 4_096), ("worktree_path", 4_096))
    return {**{key: public_text(getattr(summary, key), max_chars=maximum, single_line=maximum <= 1_024)
               for key, maximum in text_fields},
            "archived": summary.archived, "git_isolated": summary.git_isolated,
            "project_id": public_text(summary.project_id, max_chars=4_096) if summary.project_id is not None else None}


def conversation_message_text(message: dict[str, Any]) -> str:
    role = message.get("role")
    if role not in {"user", "assistant"}:
        return ""
    if role == "user" and isinstance(message.get("display_content"), str):
        return message["display_content"]
    if role == "assistant" and isinstance(message.get("blocks"), list):
        return " ".join(block["content"] for block in message["blocks"]
                        if block.get("type") == "text" and block.get("source") != "runtime"
                        and isinstance(block.get("content"), str))
    content = message.get("content", "")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(block["text"] for block in content
                        if block.get("type") in {"text", "input_text", "output_text"}
                        and isinstance(block.get("text"), str))
    return ""


def message_match(message: dict[str, Any], pattern: re.Pattern[str]) -> dict[str, str] | None:
    public_message_text = conversation_message_text(message)
    text = " ".join(public_text(public_message_text, max_chars=len(public_message_text)).split())
    match = pattern.search(text)
    if match is None:
        return None
    start, end = max(0, match.start() - 48), min(len(text), match.end() + 96)
    return {"message_id": message["id"],
            "snippet": ("... " if start else "") + text[start:end].strip() + (" ..." if end < len(text) else "")}


USER_MESSAGE_BEGIN = "## My request for Codex:"


def strip_user_message_prefix(text: str) -> str:
    """Remove model-context prefix before user request (protocol.rs::strip_user_message_prefix)."""
    if not isinstance(text, str):
        return ""
    idx = text.find(USER_MESSAGE_BEGIN)
    if idx >= 0:
        return text[idx + len(USER_MESSAGE_BEGIN):].strip()
    return text.strip()


def extract_first_user_text(messages: Any) -> str:
    """Return the first non-empty visible user prompt text (up to 512 chars)."""
    if not messages:
        return ""
    for message in messages:
        if not isinstance(message, dict) or message.get("role") != "user":
            continue
        raw = strip_user_message_prefix(conversation_message_text(message))
        if not raw:
            continue
        cleaned = " ".join(public_text(raw, max_chars=len(raw)).split())
        if cleaned:
            return cleaned[:512]
    return ""


def extract_public_search_fields(messages: Any) -> tuple[str, str]:
    """Extract `(first_user_text, public_body)` using the exact public search projection."""
    first_user = ""
    parts: list[str] = []
    if not messages:
        return first_user, ""
    for message in messages:
        if not isinstance(message, dict):
            continue
        raw = conversation_message_text(message)
        if not raw:
            continue
        if message.get("role") == "user":
            raw = strip_user_message_prefix(raw)
            if not raw:
                continue
        cleaned = " ".join(public_text(raw, max_chars=len(raw)).split())
        if not cleaned:
            continue
        if not first_user and message.get("role") == "user":
            first_user = cleaned[:512]
        parts.append(cleaned)
    return first_user, "\n".join(parts)


def extract_search_snippet(text: str, needle: str, *, radius_before: int = 40, radius_after: int = 80) -> str:
    """Return a concise single-line excerpt centered around the first case-insensitive match."""
    if not text or not needle:
        return ""
    ranges = find_literal_ranges(text, needle, case_sensitive=False)
    if not ranges:
        return ""
    pos, end = ranges[0]
    lo = max(0, pos - radius_before)
    hi = min(len(text), end + radius_after)
    return text[lo:hi].replace("\n", " ").strip()


def markdown_to_search_text(markdown: str) -> str:
    """Project Markdown into visible search text (1:1 Codex `thread-store/.../search.rs:361-398`).

    Preserves text inside emphasis/strong/strikethrough/links/images/inline code/code blocks
    and collapses whitespace while excluding formatting syntax and hidden link/image destinations.
    """
    if not isinstance(markdown, str):
        return ""
    trimmed = markdown.strip()
    if not trimmed:
        return ""
    parts: list[str] = []

    def _walk(tokens: list[Any]) -> None:
        for token in tokens:
            token_type = token.type
            if token.children:
                _walk(token.children)
            elif token_type in ("text", "code_inline", "html_inline", "html_block"):
                parts.append(token.content)
            elif token_type in ("fence", "code_block"):
                parts.append(token.content)
                parts.append(" ")
            elif token_type in ("softbreak", "hardbreak", "hr") or token_type in _MARKDOWN_BLOCK_CLOSE_TOKENS:
                parts.append(" ")

    _walk(_SEARCH_MARKDOWN_PARSER.parse(trimmed))
    return " ".join("".join(parts).split())


def extract_item_search_text(item: Mapping[str, Any]) -> str:
    """Extract searchable visible text for a projected V2 thread item (search.rs::searchable_text)."""
    item_type = str(item.get("type") or "")
    if item_type == "userMessage":
        parts: list[str] = []
        for block in item.get("content") or ():
            if not isinstance(block, Mapping):
                continue
            block_type = str(block.get("type") or "").strip()
            if block_type not in _USER_TEXT_BLOCK_TYPES:
                continue
            text = block.get("text")
            if isinstance(text, str):
                cleaned = strip_user_message_prefix(text)
                if cleaned:
                    parts.append(cleaned)
        return "".join(parts)
    if item_type == "agentMessage":
        if str(item.get("phase") or "").strip().lower() == "commentary":
            return ""
        return markdown_to_search_text(str(item.get("text") or ""))
    return ""


def utf16_len(text: str) -> int:
    """Return the exact UTF-16 code-unit length of `text`."""
    if not text:
        return 0
    return len(text.encode("utf-16-le", errors="surrogatepass")) // 2


def find_literal_ranges(
    text: str,
    needle: str,
    *,
    case_sensitive: bool = False,
) -> list[tuple[int, int]]:
    """Find non-overlapping literal matches in `text` as original code-point `[start, end)` ranges.

    Handles Unicode case-expansion (e.g. `İ` -> `i\\u0307`) accurately in linear time,
    1:1 with Codex `LiteralMatcher::find_ranges` (`thread-store/.../search.rs:411-444`).
    """
    if not text or not needle:
        return []
    if case_sensitive:
        matches: list[tuple[int, int]] = []
        needle_len = len(needle)
        start_at = 0
        while True:
            pos = text.find(needle, start_at)
            if pos < 0:
                break
            end = pos + needle_len
            matches.append((pos, end))
            start_at = end
        return matches

    lowercase_needle = needle.lower()
    if not lowercase_needle:
        return []
    lowercase_text = text.lower()
    spans: list[tuple[int, int, int, int]] = []
    low_pos = 0
    char_lowered: list[str] = []
    for orig_idx, ch in enumerate(text):
        low_ch = ch.lower()
        low_end = low_pos + len(low_ch)
        spans.append((low_pos, low_end, orig_idx, orig_idx + 1))
        char_lowered.append(low_ch)
        low_pos = low_end
    if len(lowercase_text) != low_pos:
        lowercase_text = "".join(char_lowered)

    matches = []
    needle_len = len(lowercase_needle)
    start_span = 0
    end_span = 0
    span_count = len(spans)
    search_from = 0
    while True:
        pos = lowercase_text.find(lowercase_needle, search_from)
        if pos < 0:
            break
        end = pos + needle_len
        while start_span < span_count and spans[start_span][1] <= pos:
            start_span += 1
        if start_span >= span_count:
            break
        while end_span < span_count and spans[end_span][1] <= end - 1:
            end_span += 1
        if end_span >= span_count:
            break
        matches.append((spans[start_span][2], spans[end_span][3]))
        search_from = end
    return matches


def build_occurrence_snippet(
    text: str,
    orig_start: int,
    orig_end: int,
    *,
    context_before: int = SNIPPET_CONTEXT_BEFORE_CHARS,
    context_after: int = SNIPPET_CONTEXT_AFTER_CHARS,
) -> tuple[str, dict[str, int]]:
    """Build a bounded excerpt and exact UTF-16 `snippetMatchRange` (1:1 Codex `search.rs:447-480`)."""
    snippet_start = max(0, orig_start - context_before)
    snippet_end = min(len(text), orig_end + context_after)
    leading_ellipsis = snippet_start > 0
    trailing_ellipsis = snippet_end < len(text)
    prefix = "... " if leading_ellipsis else ""
    suffix = " ..." if trailing_ellipsis else ""
    snippet = f"{prefix}{text[snippet_start:snippet_end]}{suffix}"
    match_start = utf16_len(prefix) + utf16_len(text[snippet_start:orig_start])
    match_end = match_start + utf16_len(text[orig_start:orig_end])
    return snippet, {"start": match_start, "end": match_end}


def encode_occurrences_cursor(
    *,
    thread_id: str,
    search_term: str,
    case_sensitive: bool,
    offset: int,
) -> str:
    payload = {
        "v": 1,
        "kind": "occurrences",
        "threadId": thread_id,
        "searchTerm": search_term,
        "caseSensitive": bool(case_sensitive),
        "offset": offset,
    }
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def decode_occurrences_cursor(
    token: Any,
    *,
    thread_id: str,
    search_term: str,
    case_sensitive: bool,
) -> int:
    if not isinstance(token, str) or not token.strip():
        raise OccurrencesCursorError("Invalid occurrences cursor")
    cleaned = token.strip()
    padded = cleaned + ("=" * ((4 - len(cleaned) % 4) % 4))
    try:
        decoded = base64.urlsafe_b64decode(padded.encode("ascii"))
        payload = json.loads(decoded.decode("utf-8"))
    except Exception as exc:
        raise OccurrencesCursorError("Invalid occurrences cursor") from exc
    if (
        not isinstance(payload, dict)
        or payload.get("v") != 1
        or payload.get("kind") != "occurrences"
        or payload.get("threadId") != thread_id
    ):
        raise OccurrencesCursorError("Invalid occurrences cursor")
    stored_term = payload.get("searchTerm")
    stored_case = payload.get("caseSensitive")
    if (
        not isinstance(stored_term, str)
        or stored_term != search_term
        or not isinstance(stored_case, bool)
        or stored_case is not bool(case_sensitive)
    ):
        raise OccurrencesCursorError("Occurrences cursor does not match the requested search query")
    raw_offset = payload.get("offset")
    if isinstance(raw_offset, bool) or not isinstance(raw_offset, int) or raw_offset < 0:
        raise OccurrencesCursorError("Invalid occurrences cursor offset")
    return raw_offset


def search_turn_occurrences(
    *,
    thread_id: str,
    turns: list[dict[str, Any]],
    search_term: str,
    case_sensitive: bool = False,
    cursor: Any = None,
    limit: int = 50,
    turn_cursor_builder: Callable[[str], str],
    message_id_resolver: Callable[[dict[str, Any], int], str | None] | None = None,
) -> dict[str, Any]:
    """Shared occurrence search across projected turns for both REST and AppServer."""
    offset = 0
    if cursor is not None and (not isinstance(cursor, str) or cursor.strip()):
        offset = decode_occurrences_cursor(
            cursor,
            thread_id=thread_id,
            search_term=search_term,
            case_sensitive=case_sensitive,
        )

    occurrences: list[dict[str, Any]] = []
    for turn_idx, turn in enumerate(turns):
        turn_id = str(turn.get("id") or "")
        turn_cursor = turn_cursor_builder(turn_id)
        for item in turn.get("items") or ():
            if not isinstance(item, dict):
                continue
            item_id = str(item.get("id") or "")
            text = extract_item_search_text(item)
            if not text:
                continue
            ranges = find_literal_ranges(text, search_term, case_sensitive=case_sensitive)
            if not ranges:
                continue
            message_id = message_id_resolver(item, turn_idx) if message_id_resolver is not None else None
            for orig_start, orig_end in ranges:
                snippet, match_range = build_occurrence_snippet(text, orig_start, orig_end)
                entry: dict[str, Any] = {
                    "turnId": turn_id,
                    "itemId": item_id,
                    "snippet": snippet,
                    "snippetMatchRange": match_range,
                    "turnCursor": turn_cursor,
                }
                if message_id:
                    entry["messageId"] = message_id
                occurrences.append(entry)

    if offset > len(occurrences):
        raise OccurrencesCursorError("Occurrences cursor exceeds result set")
    page = occurrences[offset : offset + limit]
    next_cursor = (
        encode_occurrences_cursor(
            thread_id=thread_id,
            search_term=search_term,
            case_sensitive=case_sensitive,
            offset=offset + len(page),
        )
        if offset + len(page) < len(occurrences)
        else None
    )
    return {"data": page, "nextCursor": next_cursor}
