"""Incremental removal of leaked provider reasoning control tokens."""

from __future__ import annotations

import re
from backend.memory.citations import parse_memory_citation


_VISIBLE_BOUNDARY_RE = re.compile(r"[<`~\\\n]")
_REASONING_TAG_AT_START_RE = re.compile(
    r"^<\s*(/?)\s*(thinking|reasoning|internal|think)(?=[\s/>])[^>]*>",
    re.IGNORECASE,
)
_REASONING_CLOSE_RE = re.compile(
    r"<\s*/\s*(?:thinking|reasoning|internal|think)(?=[\s>])[^>]*>",
    re.IGNORECASE,
)
_SPECIAL_TOKEN_MAX_LEN = 64
_SPECIAL_TOKEN_AT_START_RE = re.compile(r"^<\|[^|>\s]{0,64}\|>")
_REASONING_CONTROL_PREFIXES = (
    "<think",
    "</think",
    "<thinking",
    "</thinking",
    "<reasoning",
    "</reasoning",
    "<internal",
    "</internal",
    "<|",
)
_MEMORY_CITATION_OPEN = "<minicode-memory-citation>"
_MEMORY_CITATION_CLOSE = "</minicode-memory-citation>"
_MEMORY_CITATION_TAGS: tuple[tuple[str, str], ...] = (
    ("<oai-mem-citation>", "</oai-mem-citation>"),
    (_MEMORY_CITATION_OPEN, _MEMORY_CITATION_CLOSE),
)


class ThinkingStreamSanitizer:
    """Remove reasoning tags without leaking tags split across chunks."""

    def __init__(self, *, hide_memory_citations: bool = True) -> None:
        self._pending = ""
        self._inside_reasoning = False
        self._active_memory_citation_tag: tuple[str, str] | None = None
        self._memory_citation_body = ""
        self.citations: list[str] = []
        # The Chat adapter must leave citations for the agent's usage recorder.
        self._hide_memory_citations = hide_memory_citations
        self._fence = ""
        self._fence_info_pending = False
        self._fence_closing = False
        self._inline_ticks = 0
        self._line_indent: int | None = 0
        self._line_has_non_ws = False
        self._escaped = False

    def _looks_like_control_prefix(self, value: str) -> bool:
        if self._hide_memory_citations and any(
            len(value) < len(open_tag) and open_tag.startswith(value)
            for open_tag, _ in _MEMORY_CITATION_TAGS
        ):
            return True
        lowered = value.lower()
        if value.startswith("<|"):
            if len(value) <= _SPECIAL_TOKEN_MAX_LEN + 4 and re.fullmatch(
                r"<\|[^|>\s]{0,64}\|?", value
            ):
                return True
            return False
        lowered = re.sub(r"^<\s*(/?)\s*", r"<\1", lowered)
        for prefix in _REASONING_CONTROL_PREFIXES:
            if prefix == "<|":
                continue
            if prefix.startswith(lowered):
                return True
            if not lowered.startswith(prefix):
                continue
            remainder = lowered[len(prefix):]
            # Once the candidate tag name is complete, only whitespace,
            # slash, or the closing angle can introduce a real control tag.
            # This prevents ordinary prose such as ``<internal-api>`` and
            # ``<think-tank>`` from holding the rest of the answer forever.
            if not remainder or remainder[0] in " \t\r\n/>":
                return True
        return False

    @staticmethod
    def _closing_prefix_length(value: str) -> int:
        marker = value.rfind("<")
        if marker < 0:
            return 0
        suffix = value[marker:]
        lowered = re.sub(r"^<\s*/?\s*", "</", suffix.lower())
        closing_prefixes = ("</think", "</thinking", "</reasoning", "</internal")
        for prefix in closing_prefixes:
            if prefix.startswith(lowered):
                return len(suffix)
            if lowered.startswith(prefix) and lowered[len(prefix):len(prefix)+1] in {" ", "\t", "\r", "\n", "/"}:
                return len(suffix)
        return 0

    def feed(self, chunk: str) -> str:
        if not chunk:
            return ""
        self._pending += chunk
        return self._drain()

    def _emit_visible(self, visible: list[str], text: str) -> None:
        visible.append(text)
        if text == "\n":
            if self._fence_closing:
                self._fence = ""
            self._fence_closing = False
            self._fence_info_pending = False
            if not self._line_has_non_ws:
                # CommonMark inline code spans cannot cross blank lines;
                # resetting here stops an unmatched single backtick from
                # disabling sanitization across subsequent paragraphs.
                self._inline_ticks = 0
            self._line_indent = 0
            self._line_has_non_ws = False
        else:
            if text.strip(" \t\r"):
                self._fence_closing = False
                self._line_has_non_ws = True
            if self._line_indent is not None:
                self._line_indent = (
                    self._line_indent + len(text) if not text.strip(" ") else None
                )
        self._escaped = not self._escaped if text == "\\" else False

    def _drain(self, *, final: bool = False) -> str:
        visible: list[str] = []

        while self._pending:
            if self._active_memory_citation_tag is not None:
                open_tag, close_tag = self._active_memory_citation_tag
                closing_index = self._pending.find(close_tag)
                if closing_index >= 0:
                    self._memory_citation_body += self._pending[:closing_index]
                    if parse_memory_citation([self._memory_citation_body]) is not None:
                        self.citations.append(self._memory_citation_body)
                    else:
                        visible.append(open_tag + self._memory_citation_body + close_tag)
                    self._memory_citation_body = ""
                    self._pending = self._pending[closing_index + len(close_tag):]
                    self._active_memory_citation_tag = None
                    continue
                keep = 0
                max_length = min(len(self._pending), len(close_tag))
                for length in range(max_length, 0, -1):
                    if close_tag.startswith(self._pending[-length:]):
                        keep = length
                        break
                if keep:
                    self._memory_citation_body += self._pending[:-keep]
                    self._pending = self._pending[-keep:]
                else:
                    self._memory_citation_body += self._pending
                    self._pending = ""
                break

            if self._inside_reasoning:
                closing = _REASONING_CLOSE_RE.search(self._pending)
                if closing is None:
                    keep = self._closing_prefix_length(self._pending)
                    self._pending = self._pending[-keep:] if keep else ""
                    break
                self._pending = self._pending[closing.end():]
                self._inside_reasoning = False
                continue

            boundary = _VISIBLE_BOUNDARY_RE.search(self._pending)
            if boundary is None:
                self._emit_visible(visible, self._pending)
                self._pending = ""
                break
            marker_index = boundary.start()
            if marker_index > 0:
                self._emit_visible(visible, self._pending[:marker_index])
                self._pending = self._pending[marker_index:]

            marker = self._pending[0]
            if marker in "`~" and not (self._escaped and not self._fence and not self._inline_ticks):
                length = len(self._pending) - len(self._pending.lstrip(marker))
                if length == len(self._pending) and not final:
                    # A delimiter run may be split across provider chunks.
                    break
                at_line_start = self._line_indent is not None and self._line_indent <= 3
                delimiter = self._pending[:length]
                if self._fence and self._fence_info_pending and marker == "`":
                    # CommonMark §4.5: backtick code-fence info strings cannot
                    # contain backticks. A second backtick run on the opening
                    # line means the leading run started an inline code span.
                    open_ticks = len(self._fence)
                    self._fence = ""
                    self._fence_info_pending = False
                    self._inline_ticks = 0 if length == open_ticks else open_ticks
                    self._emit_visible(visible, delimiter)
                    self._pending = self._pending[length:]
                    continue
                closes_fence = bool(
                    self._fence and at_line_start and marker == self._fence[0]
                    and length >= len(self._fence)
                )
                if not self._fence:
                    if self._inline_ticks:
                        if marker == "`" and length == self._inline_ticks:
                            self._inline_ticks = 0
                    elif at_line_start and length >= 3:
                        self._fence = delimiter
                        self._fence_info_pending = marker == "`"
                    elif marker == "`":
                        self._inline_ticks = length
                self._emit_visible(visible, delimiter)
                if closes_fence:
                    # A closing fence accepts only trailing whitespace to EOL.
                    self._fence_closing = True
                self._pending = self._pending[length:]
                continue

            if marker != "<" or self._fence or self._inline_ticks or self._escaped:
                self._emit_visible(visible, marker)
                self._pending = self._pending[1:]
                continue

            tag = _REASONING_TAG_AT_START_RE.match(self._pending)
            if tag is not None:
                is_closing = bool(tag.group(1))
                is_self_closing = tag.group(0)[:-1].rstrip().endswith("/")
                if not is_self_closing:
                    self._inside_reasoning = not is_closing
                self._pending = self._pending[tag.end():]
                continue

            special = _SPECIAL_TOKEN_AT_START_RE.match(self._pending)
            if special is not None:
                self._pending = self._pending[special.end():]
                continue

            if self._hide_memory_citations:
                matched_tag = next(
                    (pair for pair in _MEMORY_CITATION_TAGS if self._pending.startswith(pair[0])),
                    None,
                )
                if matched_tag is not None:
                    self._pending = self._pending[len(matched_tag[0]):]
                    self._active_memory_citation_tag = matched_tag
                    self._memory_citation_body = ""
                    continue

            if self._looks_like_control_prefix(self._pending):
                # The chunk may end inside a control tag; wait for more text.
                # Known tag attributes may be long. A character-count cutoff
                # would leak a valid opener split before its closing angle.
                break

            self._emit_visible(visible, "<")
            self._pending = self._pending[1:]

        return "".join(visible)

    def finish(self) -> str:
        """Release text held while waiting for a tag that never completed."""
        visible = self._drain(final=True)
        if self._active_memory_citation_tag is not None:
            open_tag, close_tag = self._active_memory_citation_tag
            body = self._memory_citation_body + self._pending
            has_mismatched_close = any(
                other_close != close_tag and other_close in body
                for _, other_close in _MEMORY_CITATION_TAGS
            )
            if not has_mismatched_close and parse_memory_citation([body]) is not None:
                # Match Codex citation.rs EOF auto-close contract: extract valid
                # unterminated memory citations and never leak control markup.
                self.citations.append(body)
                tail = ""
            elif not has_mismatched_close and body.lstrip().startswith(
                ("<citation_entries>", "<rollout_ids>", "<thread_ids>")
            ):
                tail = ""
            else:
                tail = open_tag + body
        else:
            tail = "" if self._inside_reasoning else self._pending
        self._pending = ""
        self._inside_reasoning = False
        self._active_memory_citation_tag = None
        self._memory_citation_body = ""
        self._fence = ""
        self._fence_info_pending = False
        self._fence_closing = False
        self._inline_ticks = 0
        self._line_indent = 0
        self._line_has_non_ws = False
        self._escaped = False
        return visible + tail


def scrub_thinking_tags(text: str) -> str:
    """Remove reasoning tags and special tokens from completed model text."""
    if not text or "<" not in text:
        return text
    sanitizer = ThinkingStreamSanitizer()
    return sanitizer.feed(text) + sanitizer.finish()
