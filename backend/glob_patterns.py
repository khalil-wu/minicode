"""Path glob matching shared by workspace search and agent search tools."""

from __future__ import annotations

import re
from typing import Callable

from pathspec.gitignore import GitIgnoreSpec

MAX_GLOB_BRACE_EXPANSIONS = 256


def _escape_gitignore_literals(branch: str, *, negated: bool) -> str:
    value = branch
    if not negated and value.startswith(("#", "!")):
        value = "\\" + value
    trailing = len(value) - len(value.rstrip(" "))
    if trailing:
        value = value[:-trailing] + "\\ " * trailing
    return value


def compile_glob_filter(pattern: str) -> Callable[[str], bool]:
    """Compile a path glob with ripgrep-compatible alternatives and literals."""
    negated = pattern.startswith("!")
    expanded_lines: list[str] = []
    steps = 0

    def expand(value: str) -> None:
        nonlocal steps
        steps += 1
        if steps > MAX_GLOB_BRACE_EXPANSIONS * 4 or len(expanded_lines) >= MAX_GLOB_BRACE_EXPANSIONS:
            raise ValueError(
                f"Glob pattern brace expansion exceeds limit ({MAX_GLOB_BRACE_EXPANSIONS} branches)"
            )
        group = re.search(r"(?<!\\)\{([^{}]*)\}", value)
        if group is None:
            expanded_lines.append(_escape_gitignore_literals(value, negated=negated))
            return
        prefix = value[:group.start()]
        suffix = value[group.end():]
        for alternative in group[1].split(","):
            if len(expanded_lines) >= MAX_GLOB_BRACE_EXPANSIONS:
                raise ValueError(
                    f"Glob pattern brace expansion exceeds limit ({MAX_GLOB_BRACE_EXPANSIONS} branches)"
                )
            expand(prefix + alternative + suffix)

    expand(pattern)
    spec = GitIgnoreSpec.from_lines(expanded_lines)
    if negated:
        return lambda relative: spec.check_file(relative).include is not False
    return spec.match_file
