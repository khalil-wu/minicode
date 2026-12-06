r"""Filesystem deny globs using Codex GlobBuilder's path separator and escape rules.

1:1 with `codex-rs/protocol/src/permissions.rs::build_glob_matcher`:
- `literal_separator(true)`: `*`, `?`, and `[...]` / `[!...]` never match `/`;
  `**` matches across `/` AND `\n` (`(?s:.*)` / `re.DOTALL`).
- `allow_unclosed_class(true)`: unclosed `[` is treated literally.
- `backslash_escape(convention == Posix)`: POSIX supports `\` escapes both
  outside and inside `[...]` (e.g. `[\]]`, `[a\-z]`, `[\\]`).
- `case_insensitive(convention == Windows)`.
"""
from __future__ import annotations

import re


def _parse_class_tokens(
    pattern: str,
    start_index: int,
    *,
    backslash_escape: bool,
) -> tuple[int, bool, list[tuple[str, bool]]] | None:
    """Parse a `[...]` character class starting at `start_index` (pointing at `[`).

    Returns `(closing_bracket_index, negated, tokens)` where each token is
    `(char, is_escaped)`, or `None` if the class is unclosed (which
    `allow_unclosed_class(true)` treats as a literal `[`).
    """
    cursor = start_index + 1
    negated = False
    if cursor < len(pattern) and pattern[cursor] in {"!", "^"}:
        negated = True
        cursor += 1

    tokens: list[tuple[str, bool]] = []
    first = True
    while cursor < len(pattern):
        ch = pattern[cursor]
        if backslash_escape and ch == "\\":
            if cursor + 1 >= len(pattern):
                return None
            tokens.append((pattern[cursor + 1], True))
            cursor += 2
            first = False
            continue
        if ch == "]" and not first:
            return cursor, negated, tokens
        tokens.append((ch, False))
        cursor += 1
        first = False
    return None


def _class_regex(tokens: list[tuple[str, bool]], negated: bool) -> str:
    ranges: list[tuple[str, str]] = []
    in_range = False
    last_was_range = False
    for char, is_escaped in tokens:
        if not is_escaped and char == "-" and (not ranges or last_was_range) and not in_range:
            ranges.append(("-", "-"))
            last_was_range = False
        elif not is_escaped and char == "-" and not in_range:
            in_range = True
        elif in_range:
            start = ranges[-1][0]
            if char < start:
                raise ValueError("invalid permission glob range")
            ranges[-1] = (start, char)
            in_range = False
            last_was_range = True
        else:
            ranges.append((char, char))
            last_was_range = False
    if in_range:
        ranges.append(("-", "-"))
    expression = "".join(
        re.escape(start) if start == end else re.escape(start) + "-" + re.escape(end)
        for start, end in ranges
    )
    # literal_separator(true): neither negated `[!...]` nor positive `[...]`
    # (including ranges spanning ASCII 47 like `[.-0]`) may ever match `/`.
    if negated:
        return "[^/" + expression + "]"
    return "(?!/)" + "[" + expression + "]"


def permission_glob_matches(pattern: str, path: str, *, windows: bool) -> bool:
    if windows:
        pattern = pattern.replace("\\", "/")
        path = path.replace("\\", "/")
    backslash_escape = not windows
    index = 0

    def sequence(in_alternative: bool = False) -> str:
        nonlocal index
        parts: list[str] = []
        while index < len(pattern):
            char = pattern[index]
            if in_alternative and char in {",", "}"}:
                break
            if char == "*":
                start = index
                while index < len(pattern) and pattern[index] == "*":
                    index += 1
                at_branch_start = not parts
                at_branch_end = index == len(pattern) or (in_alternative and pattern[index] in {",", "}"})
                recursive = (
                    index - start == 2
                    and (at_branch_start or pattern[start - 1] == "/")
                    and (at_branch_end or pattern[index] == "/")
                )
                if recursive and not at_branch_end:
                    parts.append("(?:[^/]+/)*")
                    index += 1
                else:
                    parts.append("(?s:.*)" if recursive else "[^/]*")
                continue
            if char == "?":
                parts.append("[^/]")
            elif char == "[":
                parsed_class = _parse_class_tokens(
                    pattern,
                    index,
                    backslash_escape=backslash_escape,
                )
                if parsed_class is None:
                    # Source allow_unclosed_class(true) treats this literally.
                    parts.append(r"\[")
                else:
                    end, negated, tokens = parsed_class
                    parts.append(_class_regex(tokens, negated))
                    index = end
            elif char == "{":
                index += 1
                alternatives = [sequence(True)]
                while index < len(pattern) and pattern[index] == ",":
                    index += 1
                    alternatives.append(sequence(True))
                if index == len(pattern) or pattern[index] != "}":
                    raise ValueError("unclosed permission glob alternative")
                alternatives = [alternative for alternative in alternatives if alternative]
                parts.append("(?:" + "|".join(alternatives) + ")" if alternatives else "")
            elif char == "}" and not in_alternative:
                raise ValueError("unopened permission glob alternative")
            elif char == "\\" and backslash_escape:
                index += 1
                if index == len(pattern):
                    raise ValueError("dangling permission glob escape")
                parts.append(re.escape(pattern[index]))
            else:
                parts.append(re.escape(char))
            index += 1
        return "".join(parts)

    expression = sequence()
    flags = re.DOTALL | ((re.IGNORECASE | re.ASCII) if windows else 0)
    return re.fullmatch(expression, path, flags=flags) is not None
