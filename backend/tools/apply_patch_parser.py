"""Parser for the Codex-compatible patch envelope used at the tool boundary.

Accepts the established multi-file patch envelope syntax at the model/tool
boundary. MiniCode owns grammar validation, path resolution, and file mutation
semantics; this module never delegates application to another patch engine.
The envelope is:

    *** Begin Patch
    *** Add File: path/to/new.py
    +line one
    +line two
    *** Update File: path/to/existing.py
    *** Move to: path/to/renamed.py        (optional, Update only)
    @@ optional context header
     unchanged context line
    -removed line
    +added line
    *** Delete File: path/to/gone.py
    *** End Patch

Line prefixes inside a hunk: ``+`` add, ``-`` remove, `` `` (single space)
context, ``@@`` change-context marker. Add-File hunks contain only ``+`` lines.

This module is pure (no I/O, no workspace knowledge). The tool wrapper resolves
paths, enforces permissions, and writes files. Parsing is deliberately strict:
a malformed envelope raises ApplyPatchError with an actionable message so the
model can correct the call without entering a second execution path.
"""
from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from copy import deepcopy
import difflib
import re
import time
from dataclasses import dataclass, field
from enum import Enum
from typing import Any

from pydantic_core import from_json

BEGIN_PATCH = "*** Begin Patch"
END_PATCH = "*** End Patch"
ENVIRONMENT_ID = "*** Environment ID: "
ADD_FILE = "*** Add File: "
DELETE_FILE = "*** Delete File: "
UPDATE_FILE = "*** Update File: "
MOVE_TO = "*** Move to: "
END_OF_FILE = "*** End of File"
CHANGE_MARKER = "@@"


class ApplyPatchError(ValueError):
    """Raised when a patch envelope is malformed or cannot be applied."""


class ChangeKind(str, Enum):
    ADD = "add"
    DELETE = "delete"
    UPDATE = "update"


@dataclass
class PatchHunk:
    """One contiguous change block within an Update File section.

    ``context`` lines orient the hunk against the current file; ``old_lines`` are
    the lines to match-and-remove (context + removed, in order) and ``new_lines``
    are the lines to write (context + added, in order). We keep both so the
    applier can locate the hunk by its old block and substitute the new block.
    """

    old_lines: list[str] = field(default_factory=list)
    new_lines: list[str] = field(default_factory=list)
    is_eof: bool = False
    change_context: str | None = None
    context_line_indices: list[tuple[int, int]] = field(default_factory=list)


@dataclass
class FileChange:
    kind: ChangeKind
    path: str
    move_to: str | None = None
    # Add: new_content is the whole file. Update: hunks. Delete: neither.
    new_content: str | None = None
    hunks: list[PatchHunk] = field(default_factory=list)
    environment_id: str | None = None


@dataclass(slots=True)
class PatchFilePreview:
    """Best-effort file-level summary extracted from a streaming patch prefix."""

    path: str
    status: str
    plus: int = 0
    minus: int = 0
    old_path: str | None = None


def parse_patch_preview(text: str) -> list[PatchFilePreview]:
    """Incrementally parse a partial or complete apply_patch string for live UI preview.

    Unlike ``parse_patch``, this never raises on incomplete prefixes or malformed
    intermediate lines, and drops a trailing unterminated line (except ``*** End Patch``)
    so partial file paths do not flicker before a newline arrives.
    """
    if not text:
        return []
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = normalized.split("\n")
    if not normalized.endswith("\n"):
        if lines and lines[-1].strip() != END_PATCH:
            lines.pop()
    entries: list[PatchFilePreview] = []
    current: PatchFilePreview | None = None
    for row in lines:
        stripped = row.strip()
        if stripped in {BEGIN_PATCH, END_PATCH} or row.startswith(ENVIRONMENT_ID):
            continue
        if row.startswith(ADD_FILE):
            path = row[len(ADD_FILE):].strip()
            current = PatchFilePreview(path=path, status="added") if path else None
            if current is not None:
                entries.append(current)
        elif row.startswith(DELETE_FILE):
            path = row[len(DELETE_FILE):].strip()
            current = PatchFilePreview(path=path, status="deleted") if path else None
            if current is not None:
                entries.append(current)
        elif row.startswith(UPDATE_FILE):
            path = row[len(UPDATE_FILE):].strip()
            current = PatchFilePreview(path=path, status="modified") if path else None
            if current is not None:
                entries.append(current)
        elif row.startswith(MOVE_TO) and current is not None and current.status in {"modified", "renamed"}:
            dest = row[len(MOVE_TO):].strip()
            if dest:
                if current.old_path is None:
                    current.old_path = current.path
                current.path = dest
                current.status = "renamed"
        elif current is not None:
            if row == CHANGE_MARKER or row.startswith(CHANGE_MARKER + " ") or stripped == END_OF_FILE:
                continue
            if current.status == "added":
                if row.startswith("+"):
                    current.plus += 1
            elif current.status in {"modified", "renamed"}:
                if row.startswith("+"):
                    current.plus += 1
                elif row.startswith("-"):
                    current.minus += 1
    return entries


def parse_patch(text: str) -> list[FileChange]:
    """Parse a full apply_patch envelope into a list of FileChange.

    Raises ApplyPatchError on any structural problem.
    """
    if not text or not text.strip():
        raise ApplyPatchError("Empty patch.")
    # Normalize line endings; the envelope is line-oriented.
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    # Trim a trailing empty element from a final newline so END_PATCH can be last.
    if lines and lines[-1] == "":
        lines.pop()

    if not lines or lines[0].strip() != BEGIN_PATCH:
        raise ApplyPatchError(
            f"Patch must start with '{BEGIN_PATCH}' on the first line."
        )
    if lines[-1].strip() != END_PATCH:
        raise ApplyPatchError(
            f"Patch must end with '{END_PATCH}' on the last line."
        )

    body = lines[1:-1]
    changes: list[FileChange] = []
    current_environment_id: str | None = None
    i = 0
    n = len(body)
    while i < n:
        line = body[i]
        if line.startswith(ENVIRONMENT_ID):
            env_id = line[len(ENVIRONMENT_ID):].strip()
            if not env_id:
                raise ApplyPatchError("'Environment ID' is missing a value.")
            current_environment_id = env_id
            i += 1
        elif line.startswith(ADD_FILE):
            path = line[len(ADD_FILE):].strip()
            if not path:
                raise ApplyPatchError("'Add File' is missing a path.")
            i += 1
            content_lines: list[str] = []
            while i < n and not _is_section_header(body[i]):
                row = body[i]
                if not row.startswith("+"):
                    raise ApplyPatchError(
                        f"Add File '{path}': every line must start with '+', got: {row!r}"
                    )
                content_lines.append(row[1:])
                i += 1
            # Every '+' line is newline-terminated, so an added file always
            # ends with a trailing newline.
            new_content = ("\n".join(content_lines) + "\n") if content_lines else ""
            changes.append(
                FileChange(
                    kind=ChangeKind.ADD,
                    path=path,
                    new_content=new_content,
                    environment_id=current_environment_id,
                )
            )
        elif line.startswith(DELETE_FILE):
            path = line[len(DELETE_FILE):].strip()
            if not path:
                raise ApplyPatchError("'Delete File' is missing a path.")
            changes.append(
                FileChange(
                    kind=ChangeKind.DELETE,
                    path=path,
                    environment_id=current_environment_id,
                )
            )
            i += 1
        elif line.startswith(UPDATE_FILE):
            path = line[len(UPDATE_FILE):].strip()
            if not path:
                raise ApplyPatchError("'Update File' is missing a path.")
            i += 1
            move_to: str | None = None
            if i < n and body[i].startswith(MOVE_TO):
                move_to = body[i][len(MOVE_TO):].strip()
                if not move_to:
                    raise ApplyPatchError(f"Update File '{path}': 'Move to' is missing a path.")
                i += 1
            hunks, i = _parse_update_hunks(body, i, n, path)
            if not hunks and not move_to:
                raise ApplyPatchError(
                    f"Update File '{path}' has no change hunks."
                )
            changes.append(
                FileChange(
                    kind=ChangeKind.UPDATE,
                    path=path,
                    move_to=move_to,
                    hunks=hunks,
                    environment_id=current_environment_id,
                )
            )
        elif line.strip() == "":
            i += 1  # tolerate blank lines between sections
        else:
            raise ApplyPatchError(
                f"Unexpected line outside a file section: {line!r}. "
                f"Expected one of: '{ADD_FILE.strip()}', '{UPDATE_FILE.strip()}', "
                f"'{DELETE_FILE.strip()}'."
            )

    if not changes:
        raise ApplyPatchError("Patch contains no file changes.")
    return changes


_HEREDOC_APPLY_PATCH_RE = re.compile(
    r"^(?:cd\s+(?P<cd_dir>(?:'[^']+'|\"[^\"]+\"|\S+))\s*&&\s*)?"
    r"(?P<bin>apply_patch|applypatch)\s+<<-?\s*(?P<quote>['\"]?)(?P<delim>[A-Za-z0-9_]+)(?P=quote)\s*\r?\n"
    r"(?P<body>[\s\S]*?)\r?\n(?P=delim)\s*$"
)


def extract_intercepted_apply_patch(command: str) -> tuple[str, str | None] | None:
    """Detect direct shell invocation of apply_patch/applypatch (Codex intercept_apply_patch parity).

    Returns ``(patch_text, optional_cd_dir)`` when ``command`` invokes ``apply_patch``,
    or ``None`` for ordinary shell commands. Raises ``ApplyPatchError`` if the command
    invokes ``apply_patch`` with an invalid patch payload.
    """
    text = str(command or "").strip()
    if not text:
        return None
    heredoc = _HEREDOC_APPLY_PATCH_RE.match(text)
    if heredoc:
        raw_cd = heredoc.group("cd_dir")
        cd_dir = raw_cd.strip("'\"") if raw_cd else None
        body = heredoc.group("body")
        parse_patch(body)
        return body, cd_dir

    import shlex

    cd_dir: str | None = None
    remainder = text
    cd_prefix = re.match(r"^cd\s+(?P<cd_dir>(?:'[^']+'|\"[^\"]+\"|\S+))\s*&&\s*(?P<rest>[\s\S]+)$", text)
    if cd_prefix:
        cd_dir = cd_prefix.group("cd_dir").strip("'\"")
        remainder = cd_prefix.group("rest").strip()
    if not (remainder.startswith("apply_patch ") or remainder.startswith("applypatch ")):
        return None
    try:
        tokens = shlex.split(remainder)
    except ValueError:
        return None
    if len(tokens) == 2 and tokens[0] in {"apply_patch", "applypatch"}:
        body = tokens[1]
        parse_patch(body)
        return body, cd_dir
    return None


def patch_target_paths(text: str) -> list[str]:
    """Return every source and destination path referenced by a patch."""
    paths: list[str] = []
    for change in parse_patch(text):
        for value in (change.path, change.move_to):
            clean = str(value or "").strip()
            if clean and clean not in paths:
                paths.append(clean)
    return paths


def rebase_patch_paths(text: str, resolver: Callable[[str], str]) -> str:
    """Rewrite only file-header paths in a validated patch envelope.

    Preserves every hunk/body line verbatim while remapping relative paths
    from a shell ``cwd``/``cd`` base into paths resolved against the owning
    workspace/executor scope without ever modifying ``workspace_root``.
    """
    parse_patch(text)
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    lines = normalized.split("\n")
    trailing_newline = bool(lines and lines[-1] == "")
    if trailing_newline:
        lines.pop()

    out = [lines[0]]
    body = lines[1:-1]
    i = 0
    n = len(body)
    while i < n:
        line = body[i]
        if line.startswith(ENVIRONMENT_ID):
            out.append(line)
            i += 1
        elif line.startswith(ADD_FILE):
            raw_path = line[len(ADD_FILE):].strip()
            out.append(f"{ADD_FILE}{resolver(raw_path)}")
            i += 1
            while i < n and not _is_section_header(body[i]):
                out.append(body[i])
                i += 1
        elif line.startswith(DELETE_FILE):
            raw_path = line[len(DELETE_FILE):].strip()
            out.append(f"{DELETE_FILE}{resolver(raw_path)}")
            i += 1
        elif line.startswith(UPDATE_FILE):
            raw_path = line[len(UPDATE_FILE):].strip()
            out.append(f"{UPDATE_FILE}{resolver(raw_path)}")
            i += 1
            if i < n and body[i].startswith(MOVE_TO):
                raw_dest = body[i][len(MOVE_TO):].strip()
                out.append(f"{MOVE_TO}{resolver(raw_dest)}")
                i += 1
            while i < n and not _is_section_header(body[i]):
                out.append(body[i])
                i += 1
        else:
            out.append(line)
            i += 1
    out.append(lines[-1])
    rebuilt = "\n".join(out)
    return rebuilt + "\n" if trailing_newline else rebuilt


def _is_section_header(line: str) -> bool:
    return (
        line.startswith(ENVIRONMENT_ID)
        or line.startswith(ADD_FILE)
        or line.startswith(DELETE_FILE)
        or line.startswith(UPDATE_FILE)
    )


def _parse_update_hunks(
    body: list[str], i: int, n: int, path: str
) -> tuple[list[PatchHunk], int]:
    hunks: list[PatchHunk] = []
    current: PatchHunk | None = None

    def flush() -> None:
        nonlocal current
        if current is not None:
            if not current.old_lines and not current.new_lines:
                raise ApplyPatchError(f"Update File '{path}': change hunk contains no lines.")
            hunks.append(current)
        current = None

    while i < n and not _is_section_header(body[i]):
        row = body[i]
        is_change_marker = row == CHANGE_MARKER or row.startswith(CHANGE_MARKER + " ")
        if current is not None and current.is_eof:
            if not row.strip():
                i += 1
                continue
            if not is_change_marker:
                raise ApplyPatchError(f"Update File '{path}': a new hunk after 'End of File' must start with '@@'.")
        if is_change_marker:
            # New change block. Text after @@ is an orientation anchor (for
            # example ``@@ class Media:``); the hunk is then searched for after
            # that line. Keeping the anchor materially improves patches against
            # files with repeated short blocks.
            flush()
            current = PatchHunk(change_context=row[len(CHANGE_MARKER):].strip() or None)
            i += 1
            continue
        if row.strip() == END_OF_FILE:
            if current is None or not (current.old_lines or current.new_lines):
                raise ApplyPatchError(f"Update File '{path}': 'End of File' must follow change lines.")
            current.is_eof = True
            i += 1
            continue
        if current is None:
            current = PatchHunk()
        if row.startswith("+"):
            current.new_lines.append(row[1:])
        elif row.startswith("-"):
            current.old_lines.append(row[1:])
        elif row.startswith(" "):
            # Context line belongs to both sides.
            current.context_line_indices.append((len(current.old_lines), len(current.new_lines)))
            current.old_lines.append(row[1:])
            current.new_lines.append(row[1:])
        elif row == "":
            # A bare empty line is treated as an empty context line.
            current.context_line_indices.append((len(current.old_lines), len(current.new_lines)))
            current.old_lines.append("")
            current.new_lines.append("")
        else:
            raise ApplyPatchError(
                f"Update File '{path}': invalid hunk line {row!r}. "
                "Lines must start with '+', '-', a space, or '@@'."
            )
        i += 1
    flush()
    return hunks, i


def apply_update_hunks(original: str, hunks: list[PatchHunk], path: str) -> str:
    """Apply Update hunks to original file content, returning the new content.

    Each hunk's ``old_lines`` block is located in the file (in order, no overlap)
    and replaced by its ``new_lines`` block. Location prefers an exact match and
    only then relaxes whitespace/punctuation (see ``_find_block``). Raises
    ApplyPatchError if a hunk's context cannot be found.
    """
    source_lines = re.findall(r"[^\r\n]*(?:\r\n|\r|\n|$)", original)
    if source_lines and source_lines[-1] == "":
        source_lines.pop()
    orig_lines = [line.rstrip("\r\n") for line in source_lines]
    line_ending = next(
        (line[len(text):] for line, text in zip(source_lines, orig_lines) if len(line) > len(text)),
        "\n",
    )
    replacements: list[tuple[int, int, list[str]]] = []
    cursor = 0

    for hunk in hunks:
        if hunk.change_context:
            context_at = _find_block(orig_lines, [hunk.change_context], cursor)
            if context_at < 0:
                raise ApplyPatchError(
                    _missing_context_message(
                        path=path,
                        lines=orig_lines,
                        expected=[hunk.change_context],
                        start=cursor,
                        label="change context",
                    )
                )
            cursor = context_at + 1

        old_block = hunk.old_lines
        if not old_block:
            # Codex treats a chunk without old lines as an append, including
            # when an orientation anchor was provided.
            insertion = len(orig_lines)
            replacements.append((insertion, 0, list(hunk.new_lines)))
            continue
        new_block = hunk.new_lines
        match_at = _find_block(orig_lines, old_block, cursor, eof=hunk.is_eof)
        if match_at < 0 and old_block[-1] == "":
            old_block = old_block[:-1]
            if new_block and new_block[-1] == "":
                new_block = new_block[:-1]
            match_at = _find_block(orig_lines, old_block, cursor, eof=hunk.is_eof)
        if match_at < 0:
            raise ApplyPatchError(
                _missing_context_message(
                    path=path,
                    lines=orig_lines,
                    expected=old_block,
                    start=cursor,
                    label="hunk",
                )
            )
        old_start = new_start = 0
        for old_context, new_context in hunk.context_line_indices:
            if old_context >= len(old_block) or new_context >= len(new_block):
                break
            if old_start != old_context or new_start != new_context:
                replacements.append((
                    match_at + old_start, old_context - old_start,
                    list(new_block[new_start:new_context]),
                ))
            old_start = old_context + 1
            new_start = new_context + 1
        if old_start != len(old_block) or new_start != len(new_block):
            replacements.append((match_at + old_start, len(old_block) - old_start, list(new_block[new_start:])))
        cursor = match_at + len(old_block)

    result = list(source_lines)
    for start, old_length, replacement in reversed(sorted(replacements, key=lambda item: item[0])):
        result[start:start + old_length] = [line + line_ending for line in replacement]
    # Preserve unchanged lines byte-for-byte, retaining the existing trailing-
    # newline convention for an unterminated final line moved by an insertion.
    return "".join(line if line.endswith(("\r", "\n")) else line + line_ending for line in result)


def _find_block(haystack: list[str], block: list[str], start: int, *, eof: bool = False) -> int:
    """Return the index where ``block`` matches in ``haystack`` at/after ``start``.

    Match with a descending strictness ladder: exact, trailing-whitespace-
    insensitive, fully stripped, then common Unicode punctuation/space
    normalization. The search remains ordered and bounded by ``start``; this is
    context location, not approximate edit generation.
    """
    if not block:
        return start
    blen = len(block)
    if blen > len(haystack):
        return -1
    last = len(haystack) - blen
    if eof:
        start = max(start, last)

    def seek(normalize) -> int:
        normalized_block = [normalize(line) for line in block]
        for idx in range(max(0, start), last + 1):
            if [normalize(line) for line in haystack[idx:idx + blen]] == normalized_block:
                return idx
        return -1

    for normalizer in (
        lambda value: value,
        lambda value: value.rstrip(),
        lambda value: value.strip(),
        _normalize_patch_context,
    ):
        found = seek(normalizer)
        if found >= 0:
            return found
    return -1


_PATCH_PUNCTUATION_MAP = str.maketrans(
    {
        "‐": "-",
        "‑": "-",
        "‒": "-",
        "–": "-",
        "—": "-",
        "―": "-",
        "−": "-",
        "‘": "'",
        "’": "'",
        "‚": "'",
        "‛": "'",
        "“": '"',
        "”": '"',
        "„": '"',
        "‟": '"',
        "\u00a0": " ",
        "\u2002": " ",
        "\u2003": " ",
        "\u2004": " ",
        "\u2005": " ",
        "\u2006": " ",
        "\u2007": " ",
        "\u2008": " ",
        "\u2009": " ",
        "\u200a": " ",
        "\u202f": " ",
        "\u205f": " ",
        "\u3000": " ",
    }
)


def _normalize_patch_context(value: str) -> str:
    return value.strip().translate(_PATCH_PUNCTUATION_MAP)


def _missing_context_message(
    *,
    path: str,
    lines: list[str],
    expected: list[str],
    start: int,
    label: str,
) -> str:
    """Return a compact, actionable mismatch with the closest real file lines."""

    preview = expected[0] if expected else ""
    message = (
        f"Update File '{path}': could not locate context for a {label} "
        f"(starting near {preview!r}). The file may have changed."
    )
    if not lines or not expected:
        return f"{message} Read it again and regenerate the patch."

    anchor = next((line for line in expected if line.strip()), expected[0])
    anchor_normalized = _normalize_patch_context(anchor)
    candidate_index = -1
    for index in range(max(0, start), len(lines)):
        if _normalize_patch_context(lines[index]) == anchor_normalized:
            candidate_index = index
            break

    if candidate_index < 0 and anchor_normalized:
        best_ratio = 0.0
        # Diagnostics only: cap work on generated or vendored mega-files.
        search_end = min(len(lines), max(0, start) + 20_000)
        for index in range(max(0, start), search_end):
            candidate = _normalize_patch_context(lines[index])
            if not candidate:
                continue
            ratio = difflib.SequenceMatcher(None, anchor_normalized, candidate).ratio()
            if ratio > best_ratio:
                best_ratio = ratio
                candidate_index = index
        if best_ratio < 0.35:
            candidate_index = -1

    if candidate_index < 0:
        return f"{message} Read it again and regenerate a smaller patch hunk."

    excerpt_start = max(0, candidate_index - 1)
    excerpt_size = min(12, max(4, len(expected) + 2))
    excerpt_end = min(len(lines), excerpt_start + excerpt_size)
    excerpt = "\n".join(lines[excerpt_start:excerpt_end])
    return (
        f"{message}\n"
        f"Closest current file excerpt (lines {excerpt_start + 1}-{excerpt_end}):\n"
        f"{excerpt}\n"
        "Regenerate a minimal hunk from this exact content; do not repeat unchanged blocks."
    )


APPLY_PATCH_ARGUMENT_DIFF_BUFFER_INTERVAL: float = 0.5


class StreamingPatchParser:
    """Incremental parser mirroring `codex-rs/apply-patch/src/streaming_parser.rs`."""

    def __init__(self) -> None:
        self._line_buffer: str = ""
        self._mode: str = "not_started"
        self._hunks: list[FileChange] = []
        self._environment_id: str | None = None
        self._update_hunk_line_number: int = 0
        self._line_number: int = 0

    @property
    def environment_id(self) -> str | None:
        return self._environment_id

    def _snapshot_hunks(self) -> list[FileChange]:
        return deepcopy(self._hunks)

    def _ensure_update_hunk_is_not_empty(self, line: str) -> None:
        if not self._hunks or self._hunks[-1].kind != ChangeKind.UPDATE:
            return
        last = self._hunks[-1]
        if not last.hunks and self._mode == "update_file":
            raise ApplyPatchError(
                f"Update file hunk for path '{last.path}' is empty (line {self._update_hunk_line_number})"
            )
        if last.hunks and not last.hunks[-1].old_lines and not last.hunks[-1].new_lines:
            if line == END_PATCH:
                raise ApplyPatchError(
                    f"Update hunk does not contain any lines (line {self._line_number})"
                )
            raise ApplyPatchError(
                f"Unexpected line found in update hunk: '{line}'. "
                "Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)"
            )

    def _handle_hunk_headers_and_end_patch(self, trimmed: str) -> bool:
        if self._mode == "started_patch" and trimmed.startswith(ENVIRONMENT_ID):
            if self._environment_id is not None:
                raise ApplyPatchError("apply_patch environment_id cannot be specified more than once")
            env_id = trimmed[len(ENVIRONMENT_ID):].strip()
            if not env_id:
                raise ApplyPatchError("apply_patch environment_id cannot be empty")
            self._environment_id = env_id
            return True
        if trimmed == END_PATCH:
            self._ensure_update_hunk_is_not_empty(trimmed)
            self._mode = "ended_patch"
            return True
        if trimmed.startswith(ADD_FILE):
            self._ensure_update_hunk_is_not_empty(trimmed)
            path = trimmed[len(ADD_FILE):]
            self._hunks.append(FileChange(kind=ChangeKind.ADD, path=path, new_content=""))
            self._mode = "add_file"
            return True
        if trimmed.startswith(DELETE_FILE):
            self._ensure_update_hunk_is_not_empty(trimmed)
            path = trimmed[len(DELETE_FILE):]
            self._hunks.append(FileChange(kind=ChangeKind.DELETE, path=path))
            self._mode = "delete_file"
            return True
        if trimmed.startswith(UPDATE_FILE):
            self._ensure_update_hunk_is_not_empty(trimmed)
            path = trimmed[len(UPDATE_FILE):]
            self._hunks.append(FileChange(kind=ChangeKind.UPDATE, path=path, move_to=None, hunks=[]))
            self._update_hunk_line_number = self._line_number
            self._mode = "update_file"
            return True
        return False

    def push_delta(self, delta: str) -> list[FileChange]:
        if delta:
            for ch in delta:
                if ch == "\n":
                    line = self._line_buffer
                    self._line_buffer = ""
                    if line.endswith("\r"):
                        line = line[:-1]
                    self._line_number += 1
                    self._process_line(line)
                else:
                    self._line_buffer += ch
        return self._snapshot_hunks()

    def finish(self) -> list[FileChange]:
        if self._line_buffer:
            line = self._line_buffer
            self._line_buffer = ""
            if line.endswith("\r"):
                line = line[:-1]
            self._line_number += 1
            if line.strip() == END_PATCH:
                self._ensure_update_hunk_is_not_empty(line.strip())
                self._mode = "ended_patch"
            else:
                self._process_line(line)
        if self._mode != "ended_patch":
            raise ApplyPatchError("The last line of the patch must be '*** End Patch'")
        return self._snapshot_hunks()

    def _process_line(self, line: str) -> None:
        trimmed = line.strip()
        if self._mode == "not_started":
            if trimmed == BEGIN_PATCH:
                self._mode = "started_patch"
                return
            raise ApplyPatchError("The first line of the patch must be '*** Begin Patch'")

        if self._mode == "started_patch":
            if self._handle_hunk_headers_and_end_patch(trimmed):
                return
            raise ApplyPatchError(
                f"'{trimmed}' is not a valid hunk header. Valid hunk headers: "
                "'*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'"
            )

        if self._mode == "add_file":
            if self._handle_hunk_headers_and_end_patch(trimmed):
                return
            if line.startswith("+") and self._hunks and self._hunks[-1].kind == ChangeKind.ADD:
                current = self._hunks[-1]
                current.new_content = (current.new_content or "") + line[1:] + "\n"
                return
            raise ApplyPatchError(
                f"'{trimmed}' is not a valid hunk header. Valid hunk headers: "
                "'*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'"
            )

        if self._mode == "delete_file":
            if self._handle_hunk_headers_and_end_patch(trimmed):
                return
            raise ApplyPatchError(
                f"'{trimmed}' is not a valid hunk header. Valid hunk headers: "
                "'*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'"
            )

        if self._mode == "update_file":
            update_line = line.rstrip()
            if self._handle_hunk_headers_and_end_patch(update_line):
                return
            if self._hunks and self._hunks[-1].kind == ChangeKind.UPDATE:
                entry = self._hunks[-1]
                chunks = entry.hunks
                if chunks and chunks[-1].is_eof:
                    if update_line == "":
                        return
                    if update_line != CHANGE_MARKER and not update_line.startswith("@@ "):
                        raise ApplyPatchError(
                            f"Expected update hunk to start with a @@ context marker, got: '{line}'"
                        )
                if not chunks and entry.move_to is None and update_line.startswith(MOVE_TO):
                    entry.move_to = update_line[len(MOVE_TO):]
                    return
                if (
                    (update_line == CHANGE_MARKER or update_line.startswith("@@ "))
                    and chunks
                    and not chunks[-1].old_lines
                    and not chunks[-1].new_lines
                ):
                    raise ApplyPatchError(
                        f"Unexpected line found in update hunk: '{line}'. "
                        "Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)"
                    )
                if update_line == CHANGE_MARKER:
                    chunks.append(PatchHunk())
                    return
                if update_line.startswith("@@ "):
                    chunks.append(PatchHunk(change_context=update_line[3:]))
                    return
                if update_line == END_OF_FILE:
                    if chunks and not chunks[-1].old_lines and not chunks[-1].new_lines:
                        raise ApplyPatchError("Update hunk does not contain any lines")
                    if chunks:
                        chunks[-1].is_eof = True
                    return
                if line == "":
                    if not chunks:
                        chunks.append(PatchHunk())
                    chunks[-1].old_lines.append("")
                    chunks[-1].new_lines.append("")
                    return
                if line.startswith(" "):
                    if not chunks:
                        chunks.append(PatchHunk())
                    ctx_line = line[1:]
                    chunks[-1].old_lines.append(ctx_line)
                    chunks[-1].new_lines.append(ctx_line)
                    return
                if line.startswith("+"):
                    if not chunks:
                        chunks.append(PatchHunk())
                    chunks[-1].new_lines.append(line[1:])
                    return
                if line.startswith("-"):
                    if not chunks:
                        chunks.append(PatchHunk())
                    chunks[-1].old_lines.append(line[1:])
                    return
                if chunks and (chunks[-1].old_lines or chunks[-1].new_lines):
                    raise ApplyPatchError(
                        f"Expected update hunk to start with a @@ context marker, got: '{line}'"
                    )
            raise ApplyPatchError(
                f"Unexpected line found in update hunk: '{line}'. "
                "Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)"
            )

        if self._mode == "ended_patch":
            if trimmed == "":
                return
            raise ApplyPatchError("The last line of the patch must be '*** End Patch'")


def format_update_chunks_for_progress(chunks: Sequence[PatchHunk]) -> str:
    """Format parsed update hunks for streaming `PatchApplyUpdated` notifications."""
    parts: list[str] = []
    for chunk in chunks:
        if chunk.change_context is not None:
            parts.append(f"@@ {chunk.change_context}\n")
        else:
            parts.append("@@\n")
        for line in chunk.old_lines:
            parts.append(f"-{line}\n")
        for line in chunk.new_lines:
            parts.append(f"+{line}\n")
        if chunk.is_eof:
            parts.append("*** End of File\n")
    return "".join(parts)


def convert_streaming_hunks_to_v2_changes(hunks: Sequence[FileChange]) -> list[dict[str, Any]]:
    """Convert streaming parser hunks into Codex v2 `FileUpdateChange` entries."""
    changes: list[dict[str, Any]] = []
    for entry in hunks:
        if entry.kind == ChangeKind.ADD:
            changes.append({
                "path": entry.path,
                "kind": {"type": "add"},
                "diff": str(entry.new_content or ""),
            })
        elif entry.kind == ChangeKind.DELETE:
            changes.append({
                "path": entry.path,
                "kind": {"type": "delete"},
                "diff": "",
            })
        elif entry.kind == ChangeKind.UPDATE:
            changes.append({
                "path": entry.path,
                "kind": {"type": "update", "move_path": entry.move_to},
                "diff": format_update_chunks_for_progress(entry.hunks),
            })
    changes.sort(key=lambda item: str(item.get("path") or ""))
    return changes


def _extract_patch_text(raw_arguments: str | Mapping[str, Any] | None) -> str | None:
    if isinstance(raw_arguments, Mapping):
        patch = raw_arguments.get("patch")
        return patch if isinstance(patch, str) else None
    if not isinstance(raw_arguments, str) or not raw_arguments:
        return None
    stripped = raw_arguments.lstrip()
    if stripped.startswith("{"):
        try:
            parsed = from_json(raw_arguments, allow_partial="trailing-strings")
        except ValueError:
            return None
        if isinstance(parsed, dict):
            patch = parsed.get("patch")
            return patch if isinstance(patch, str) else None
        return None
    return raw_arguments


class ApplyPatchArgumentDiffConsumer:
    """500ms-throttled streaming diff consumer mirroring Codex `apply_patch.rs`."""

    def __init__(
        self,
        *,
        buffer_interval: float = APPLY_PATCH_ARGUMENT_DIFF_BUFFER_INTERVAL,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self._buffer_interval = max(0.0, float(buffer_interval))
        self._clock = clock or time.monotonic
        self.parser = StreamingPatchParser()
        self._seen_patch: str = ""
        self._last_sent_at: float | None = None
        self._pending: dict[str, Any] | None = None
        self._last_changes: list[dict[str, Any]] | None = None

    def _feed_arguments(self, raw_arguments: str | Mapping[str, Any]) -> list[FileChange] | None:
        patch_text = _extract_patch_text(raw_arguments)
        if not patch_text:
            return None
        if patch_text == self._seen_patch:
            return self.parser._snapshot_hunks()
        if patch_text.startswith(self._seen_patch):
            delta = patch_text[len(self._seen_patch):]
            hunks = self.parser.push_delta(delta)
            self._seen_patch = patch_text
            return hunks
        fresh = StreamingPatchParser()
        hunks = fresh.push_delta(patch_text)
        self.parser = fresh
        self._seen_patch = patch_text
        return hunks

    def consume_diff(
        self,
        call_id: str,
        partial_arguments: str | Mapping[str, Any],
    ) -> dict[str, Any] | None:
        try:
            hunks = self._feed_arguments(partial_arguments)
        except ApplyPatchError:
            return None
        if not hunks:
            return None
        changes = convert_streaming_hunks_to_v2_changes(hunks)
        if not changes:
            return None
        event = {"call_id": call_id, "changes": changes}
        now = self._clock()
        if self._last_sent_at is not None and (now - self._last_sent_at) < self._buffer_interval:
            self._pending = event
            return None
        if changes == self._last_changes:
            self._pending = None
            return None
        self._pending = None
        self._last_sent_at = now
        self._last_changes = changes
        return event

    def finish(
        self,
        call_id: str,
        final_arguments: str | Mapping[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        if final_arguments is not None:
            patch_text = _extract_patch_text(final_arguments)
            if patch_text is not None and patch_text != self._seen_patch:
                if patch_text.startswith(self._seen_patch):
                    self.parser.push_delta(patch_text[len(self._seen_patch):])
                else:
                    fresh = StreamingPatchParser()
                    fresh.push_delta(patch_text)
                    self.parser = fresh
                self._seen_patch = patch_text
        hunks = self.parser.finish()
        changes = convert_streaming_hunks_to_v2_changes(hunks)
        event = self._pending
        self._pending = None
        if changes and (event is not None or changes != self._last_changes):
            event = {"call_id": call_id, "changes": changes}
        if event is not None:
            self._last_sent_at = self._clock()
            self._last_changes = event["changes"]
        return event
