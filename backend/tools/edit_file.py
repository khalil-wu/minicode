"""EditFileTool (extracted from file_tools.py)."""
from __future__ import annotations

import difflib
import os
from pathlib import Path
import time
from typing import Any

from backend.atomic_io import (
    atomic_write_bytes,
    file_mutation_locks,
    normalize_text_newlines,
    preserve_text_line_endings,
    run_blocking_io,
)
from backend.permissions.context import ToolExecutionContext
from backend.security.sensitive_files import is_protected_write_path
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.path_resolution import PathTraversalError, _is_bypass_mode, _resolve_path
from backend.workspace.file_state_cache import get_global_file_cache


from backend.tools.file_tools_common import (
    MAX_FILE_READ_BYTES,
    _emit_write_diff,
    _generate_limited_unified_diff,
    _path_arg,
    _validate_expected_hash,
    external_change_result,
    _validate_path_arg_type,
    _validate_text_arg,
    _workspace_display_path,
    content_hash,
    record_file_hash,
    invalidate_workspace_file_caches,
)


def _unresolved_candidate_path(file_path: str, context: Any) -> Path:
    raw = Path(file_path)
    if not raw.is_absolute():
        ws_root = getattr(context, "workspace_root", None) if context is not None else None
        if ws_root:
            return Path(ws_root) / raw
    return raw


def _plan_trusted_roots(context: Any, workspace_root: Path | None) -> tuple[Path, ...]:
    roots: list[Path] = []
    if context is not None:
        try:
            from backend.agent.plans import current_plan_paths, get_plans_directory

            for plan_path in current_plan_paths(context):
                roots.append(plan_path.parent)
            plans_dir = get_plans_directory(workspace_root, create=False)
            roots.append(plans_dir)
        except Exception:
            pass
    return tuple(roots)


def _parts_prefix_matches(raw_parts: tuple[str, ...], root_parts: tuple[str, ...]) -> bool:
    if not root_parts or len(raw_parts) <= len(root_parts):
        return False
    if os.name == "nt":
        return tuple(p.casefold() for p in raw_parts[: len(root_parts)]) == tuple(
            p.casefold() for p in root_parts
        )
    return raw_parts[: len(root_parts)] == root_parts


def _candidate_has_symlink(
    raw_candidate: Path,
    workspace_root: Path | None,
    *,
    trusted_roots: tuple[Path, ...] = (),
) -> bool:
    """Detect symlinks on the raw unresolved candidate or relative parents beneath a trusted root.

    Never walks upward into OS root directories (e.g. macOS ``/var -> /private/var``
    or ``/tmp -> /private/tmp``) when ``raw_candidate`` lies outside ``workspace_root``.
    """
    try:
        if raw_candidate.is_symlink():
            return True
    except OSError:
        pass
    candidate_roots: list[Path] = []
    for base in (workspace_root, *trusted_roots):
        if base is None:
            continue
        candidate_roots.append(base)
        try:
            resolved_base = base.resolve()
            if resolved_base != base:
                candidate_roots.append(resolved_base)
        except OSError:
            pass
    if not candidate_roots:
        return False
    raw_parts = raw_candidate.parts
    best_root: Path | None = None
    best_len = -1
    for root in candidate_roots:
        root_parts = root.parts
        if _parts_prefix_matches(raw_parts, root_parts) and len(root_parts) > best_len:
            best_root = root
            best_len = len(root_parts)
    if best_root is None:
        return False
    cur = best_root
    for part in raw_parts[best_len:]:
        cur = cur / part
        try:
            if cur.is_symlink():
                return True
        except OSError:
            pass
    return False


def _read_bounded_utf8_text(path: Path, *, max_bytes: int = MAX_FILE_READ_BYTES) -> str:
    try:
        size = path.stat().st_size
    except OSError:
        size = 0
    if size > max_bytes:
        raise ValueError(
            f"File is too large ({size // 1024 // 1024}MB); limit is {max_bytes // 1024 // 1024}MB"
        )
    with path.open("rb") as handle:
        raw = handle.read(max_bytes + 1)
    if len(raw) > max_bytes:
        raise ValueError(
            f"File is too large; limit is {max_bytes // 1024 // 1024}MB"
        )
    return raw.decode("utf-8")

# Smart/curly quote → straight ASCII, for cc-style findActualString leniency.
# Only used as a FALLBACK when the exact old_string is not found, so exact
# matching (and its replace_all semantics) is unchanged when it succeeds.
_SMART_QUOTE_MAP = str.maketrans(
    {
        "‘": "'",  # left single
        "’": "'",  # right single
        "‚": "'",  # single low-9
        "‛": "'",  # single reversed
        "“": '"',  # left double
        "”": '"',  # right double
        "„": '"',  # double low-9
        "‟": '"',  # double reversed
        "＇": "'",  # fullwidth apostrophe
        "＂": '"',  # fullwidth quotation mark
    }
)

_LEFT_SINGLE_QUOTE = "‘"
_RIGHT_SINGLE_QUOTE = "’"
_LEFT_DOUBLE_QUOTE = "“"
_RIGHT_DOUBLE_QUOTE = "”"


def _normalize_quotes(text: str) -> str:
    return text.translate(_SMART_QUOTE_MAP)


def _is_opening_quote_context(chars: list[str], index: int) -> bool:
    if index == 0:
        return True
    return chars[index - 1] in {" ", "\t", "\n", "\r", "(", "[", "{", "—", "–"}


def _apply_curly_double_quotes(text: str) -> str:
    chars = list(text)
    result: list[str] = []
    for index, char in enumerate(chars):
        if char == '"':
            result.append(_LEFT_DOUBLE_QUOTE if _is_opening_quote_context(chars, index) else _RIGHT_DOUBLE_QUOTE)
        else:
            result.append(char)
    return "".join(result)


def _apply_curly_single_quotes(text: str) -> str:
    chars = list(text)
    result: list[str] = []
    for index, char in enumerate(chars):
        if char != "'":
            result.append(char)
            continue
        previous = chars[index - 1] if index > 0 else None
        following = chars[index + 1] if index + 1 < len(chars) else None
        if previous is not None and following is not None and previous.isalpha() and following.isalpha():
            result.append(_RIGHT_SINGLE_QUOTE)
        else:
            result.append(
                _LEFT_SINGLE_QUOTE
                if _is_opening_quote_context(chars, index)
                else _RIGHT_SINGLE_QUOTE
            )
    return "".join(result)


def _preserve_quote_style(old_string: str, actual_old_string: str, new_string: str) -> str:
    """Match CC's quote-normalization fallback without changing typography."""
    if old_string == actual_old_string:
        return new_string

    has_double_quotes = any(char in actual_old_string for char in (_LEFT_DOUBLE_QUOTE, _RIGHT_DOUBLE_QUOTE))
    has_single_quotes = any(char in actual_old_string for char in (_LEFT_SINGLE_QUOTE, _RIGHT_SINGLE_QUOTE))
    if has_double_quotes:
        new_string = _apply_curly_double_quotes(new_string)
    if has_single_quotes:
        new_string = _apply_curly_single_quotes(new_string)
    return new_string


def _normalized_quote_matches(content: str, old_string: str) -> list[tuple[int, int]]:
    """Return original-content spans for CC-compatible quote matches.

    The supported quote substitutions are one Unicode code point to one
    Unicode code point, so offsets in normalized and original content remain
    aligned. Returning spans lets replace_all preserve each occurrence's
    original typography instead of rewriting the whole file into normalized
    text.
    """
    normalized_content = _normalize_quotes(content)
    normalized_old = _normalize_quotes(old_string)
    if not normalized_old:
        return []

    matches: list[tuple[int, int]] = []
    cursor = 0
    while True:
        start = normalized_content.find(normalized_old, cursor)
        if start < 0:
            break
        matches.append((start, len(old_string)))
        cursor = start + len(normalized_old)
    return matches


def _closest_edit_excerpt(content: str, old_string: str) -> str:
    """Return nearby real file text so an exact-match failure is recoverable.

    This does not perform a fuzzy replacement. It only gives the model a small
    deterministic excerpt from the current file so the next edit can use exact,
    freshly observed content instead of entering a read/edit retry loop.
    """

    lines = content.splitlines()
    requested = old_string.splitlines()
    if not lines or not requested:
        return ""

    anchor = next((line for line in requested if line.strip()), requested[0])
    normalized_anchor = _normalize_quotes(anchor).strip()
    candidate_index = -1
    for index, line in enumerate(lines):
        if _normalize_quotes(line).strip() == normalized_anchor:
            candidate_index = index
            break

    if candidate_index < 0 and normalized_anchor:
        best_ratio = 0.0
        anchor_len = len(normalized_anchor)
        deadline = time.monotonic() + 0.15
        for index, line in enumerate(lines[:2_000]):
            if index and (index & 63) == 0 and time.monotonic() >= deadline:
                break
            candidate = _normalize_quotes(line).strip()
            if not candidate:
                continue
            cand_len = len(candidate)
            if cand_len > max(256, anchor_len * 4) or anchor_len > max(256, cand_len * 4):
                continue
            matcher = difflib.SequenceMatcher(None, normalized_anchor, candidate)
            if matcher.quick_ratio() <= best_ratio:
                continue
            ratio = matcher.ratio()
            if ratio > best_ratio:
                best_ratio = ratio
                candidate_index = index
        if best_ratio < 0.35:
            candidate_index = -1

    if candidate_index < 0:
        return ""

    excerpt_start = max(0, candidate_index - 1)
    excerpt_size = min(12, max(4, len(requested) + 2))
    excerpt_end = min(len(lines), excerpt_start + excerpt_size)
    excerpt = "\n".join(lines[excerpt_start:excerpt_end])
    return (
        f"Closest current file excerpt (lines {excerpt_start + 1}-{excerpt_end}):\n"
        f"{excerpt}\n"
        "Retry once with a smaller old_string copied exactly from this excerpt."
    )


def _leading_whitespace(line: str) -> str:
    idx = 0
    while idx < len(line) and line[idx] in {" ", "\t"}:
        idx += 1
    return line[:idx]


def _common_leading_indent(text: str) -> str:
    indents = [
        _leading_whitespace(line)
        for line in text.split("\n")
        if line.strip()
    ]
    if not indents:
        return ""
    prefix = indents[0]
    for indent in indents[1:]:
        while prefix and not indent.startswith(prefix):
            prefix = prefix[:-1]
        if not prefix:
            break
    return prefix


def _reindent_replacement(actual_block: str, old_string: str, new_string: str) -> str:
    """Preserve the file's leading indentation when str.strip fallback matched."""
    if not new_string:
        return new_string
    actual_indent = _common_leading_indent(actual_block)
    old_indent = _common_leading_indent(old_string)
    if actual_indent == old_indent:
        return new_string
    has_trailing_newline = new_string.endswith("\n")
    lines = new_string[:-1].split("\n") if has_trailing_newline else new_string.split("\n")
    adjusted: list[str] = []
    for line in lines:
        if not line.strip():
            adjusted.append(line)
        elif old_indent and line.startswith(old_indent):
            adjusted.append(actual_indent + line[len(old_indent):])
        else:
            adjusted.append(actual_indent + line)
    return "\n".join(adjusted) + ("\n" if has_trailing_newline else "")


def _whitespace_tolerant_matches_with_mode(
    content: str, old_string: str
) -> tuple[list[tuple[int, int]], str]:
    """Line-based fallback mirroring Codex apply_patch seek_sequence.

    Returns non-overlapping ``(start, length)`` spans together with the matched
    tolerance mode (``"rstrip"`` or ``"strip"``).
    """
    if not old_string:
        return [], ""
    file_lines = content.split("\n")
    offsets: list[int] = []
    pos = 0
    for line in file_lines:
        offsets.append(pos)
        pos += len(line) + 1

    pattern = old_string.split("\n")
    include_trailing_newline = len(pattern) > 1 and pattern[-1] == ""
    if include_trailing_newline:
        pattern = pattern[:-1]
    if not pattern:
        return [], ""

    n, m = len(file_lines), len(pattern)
    if m > n:
        return [], ""

    for mode, tol in (("rstrip", str.rstrip), ("strip", str.strip)):
        spans: list[tuple[int, int]] = []
        i = 0
        while i <= n - m:
            if all(tol(file_lines[i + j]) == tol(pattern[j]) for j in range(m)):
                start = offsets[i]
                last = i + m - 1
                end = offsets[last] + len(file_lines[last])
                if include_trailing_newline and last + 1 < n:
                    end += 1
                spans.append((start, end - start))
                i += m
            else:
                i += 1
        if spans:
            return spans, mode
    return [], ""


def _whitespace_tolerant_matches(content: str, old_string: str) -> list[tuple[int, int]]:
    """Line-based fallback that mirrors Codex apply_patch seek_sequence."""
    spans, _mode = _whitespace_tolerant_matches_with_mode(content, old_string)
    return spans


def prepare_edit_content(
    content: str,
    old_string: str,
    new_string: str,
    *,
    file_path: str,
    replace_all: bool | str = False,
) -> tuple[str, int]:
    """Compute the same replacement for approval and execution."""
    original_content = content
    content = normalize_text_newlines(content)
    old_string = normalize_text_newlines(old_string)
    new_string = normalize_text_newlines(new_string)
    bom = "\ufeff" if content.startswith("\ufeff") else ""
    match_content = content[len(bom):]
    if isinstance(replace_all, str):
        replace_all = replace_all.strip().lower() in {"true", "1", "yes", "y", "on"}

    count = match_content.count(old_string)
    normalized_matches: list[tuple[int, int]] = []
    whitespace_matches: list[tuple[int, int]] = []
    whitespace_mode = ""
    if count == 0:
        normalized_matches = _normalized_quote_matches(match_content, old_string)
        if not normalized_matches:
            # Last-resort, Codex seek_sequence-style leniency: match whole lines
            # while ignoring trailing / surrounding whitespace differences.
            whitespace_matches, whitespace_mode = _whitespace_tolerant_matches_with_mode(match_content, old_string)
        if not normalized_matches and not whitespace_matches:
            excerpt = _closest_edit_excerpt(match_content, old_string)
            diagnostic = f"\n{excerpt}" if excerpt else ""
            raise ValueError(
                f"old_string was not found in {file_path}. "
                "Make sure whitespace and line endings match exactly "
                "(watch for smart/curly quotes vs straight quotes). "
                f"Current content_hash: {content_hash(content)}."
                f"{diagnostic}"
            )
        count = len(normalized_matches) or len(whitespace_matches)
    if not replace_all and count > 1:
        raise ValueError(
            f"old_string matched {count} places in {file_path}. "
            "Provide more surrounding context so it matches exactly once, or use replace_all=true."
        )

    spans = normalized_matches or whitespace_matches
    if spans:
        preserve_quotes = bool(normalized_matches)
        replacement_spans = spans if replace_all else spans[:1]
        chunks: list[str] = []
        cursor = 0
        for start, length in replacement_spans:
            if start < cursor:
                continue
            chunks.append(match_content[cursor:start])
            actual_old_string = match_content[start : start + length]
            if preserve_quotes:
                chunks.append(_preserve_quote_style(old_string, actual_old_string, new_string))
            elif whitespace_mode == "strip":
                chunks.append(_reindent_replacement(actual_old_string, old_string, new_string))
            else:
                chunks.append(new_string)
            cursor = start + length
        chunks.append(match_content[cursor:])
        new_content = bom + "".join(chunks)
    else:
        new_content = bom + match_content.replace(old_string, new_string, -1 if replace_all else 1)

    if new_content == content:
        raise ValueError(
            f"No changes made to {file_path}: the replacement produced identical content."
        )
    return (
        preserve_text_line_endings(new_content, original_content.encode("utf-8")),
        count if replace_all else 1,
    )


class EditFileTool(BaseTool):
    requires_execution_environment = True
    """
    Replace one exact string in a text file.

    old_string must appear exactly once.
    """

    name = "edit_file"
    mutates_workspace = True
    result_kind = "edit"
    activity_kind = "fileChange"
    display_label = "Edit"
    description = (
        "Make targeted string replacements in an existing file. Copy old_string verbatim from the file, "
        "with no line-number prefixes. Include enough surrounding lines so old_string is unique; when a "
        "line repeats, add a few lines of context above and below rather than a bare fragment. "
        "old_string must match exactly once unless replace_all is true. Whitespace and smart/curly quotes "
        "are tolerated as a fallback, so a near-exact copy still applies. new_string is the full replacement "
        "for that block; an empty new_string deletes it. Use write_file for mostly new content, and do not "
        "re-read the file just to obtain a hash before editing."
    )
    permission = PermissionLevel.DIFF_REVIEW
    workspace_path_fields = ("file_path",)

    def check_permission(self, args=None, context=None):
        if context is not None and context.mode == "plan":
            from backend.agent.plans import is_current_plan_file

            return (
                PermissionLevel.AUTO
                if is_current_plan_file(_path_arg(args or {}), context)
                else PermissionLevel.ALWAYS_DENY
            )
        return None

    def is_capability_available(self, context=None) -> bool:
        if context is not None and context.mode == "plan":
            from backend.agent.plans import current_plan_paths

            plan_paths = current_plan_paths(context)
            if not plan_paths:
                return False
            if context.environment_scope is not None:
                return any(
                    context.environment_scope.resolve_access(str(path)).can_write
                    for path in plan_paths
                )
            return True
        return context is None or super().is_capability_available(context)

    def capability_permission_level(self, context=None):
        if context is not None and context.mode == "plan":
            return PermissionLevel.AUTO
        return self.permission

    def model_description(self) -> str:
        return (
            "Make targeted string replacements in an existing file. Copy old_string verbatim and include "
            "enough surrounding context to match exactly once (add a few lines above/below when a line "
            "repeats); use replace_all for every occurrence. Whitespace and smart-quote differences are "
            "tolerated as a fallback. An empty new_string deletes the matched block. No need to re-read the "
            "file for a hash before editing."
        )

    def model_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.model_description(),
            parameters={
                "type": "object",
                "properties": {
                    "file_path": {"type": "string", "description": "Absolute or workspace-relative path to the file already read."},
                    "old_string": {"type": "string", "description": "Existing text copied verbatim from the file (no line-number prefixes), with enough surrounding context to match exactly once; unique unless replace_all is true."},
                    "new_string": {"type": "string", "description": "Replacement text; an empty string deletes the matched text."},
                    # Without this the model must issue one call per occurrence
                    # for a rename. expected_hash stays out of the model-facing
                    # schema because the runtime injects the read-time hash.
                    "replace_all": {
                        "type": "boolean",
                        "description": "Replace every occurrence instead of requiring old_string to be unique. Default false.",
                    },
                },
                "required": ["file_path", "old_string", "new_string"],
            },
        )

    def streamed_input_preview(
        self,
        args: dict[str, Any],
        context: Any | None = None,
        prior: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        file_path = args.get("file_path")
        if not isinstance(file_path, str):
            return {}
        preview: dict[str, Any] = {"file_path": file_path}
        old_string = args.get("old_string")
        new_string = args.get("new_string")
        if not isinstance(old_string, str) or not isinstance(new_string, str):
            return preview
        # The replacement pair is complete enough to show a live +/- count
        # before the call commits. SequenceMatcher is the same algorithm the
        # committed unified diff uses, so the live badge converges to the
        # final region counts.
        old_lines = old_string.splitlines()
        new_lines = new_string.splitlines()
        plus = minus = 0
        matcher = difflib.SequenceMatcher(None, old_lines, new_lines)
        for tag, i1, i2, _j1, j2 in matcher.get_opcodes():
            if tag in {"replace", "delete"}:
                minus += i2 - i1
            if tag in {"replace", "insert"}:
                plus += j2 - _j1
        if plus or minus:
            preview["diff"] = {"plus": plus, "minus": minus}
        return preview

    def get_spec(self):
        from backend.tools.contracts import ToolSpec

        return ToolSpec(
            name=self.name,
            capability="workspace.edit",
            required_args=("file_path", "old_string", "new_string"),
        )

    def get_schema(self) -> ToolSchema:
        """Host-facing alias retained for direct callers; the model never sees it."""
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "Absolute or workspace-relative file path.",
                    },
                    "old_string": {
                        "type": "string",
                        "description": "Exact original text; must appear once unless replace_all is true.",
                    },
                    "new_string": {
                        "type": "string",
                        "description": "Replacement text.",
                    },
                    "expected_hash": {
                        "type": "string",
                        "description": "Latest content_hash from read_file.",
                    },
                    "replace_all": {
                        "type": "boolean",
                        "description": "Replace every old_string occurrence; default false.",
                    },
                },
                "required": ["file_path", "old_string", "new_string"],
            },
            strict=True,
        )

    def get_execution_schema(self) -> ToolSchema:
        parameters = dict(self.model_schema().parameters)
        properties = dict(parameters.get("properties") or {})
        properties["expected_hash"] = {
            "type": "string",
            "description": "Runtime-owned read-time hash; injected by the harness.",
        }
        properties["replace_all"] = {
            "type": "boolean",
            "description": "Replace every old_string occurrence; default false.",
        }
        parameters["properties"] = properties
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters=parameters,
            strict=True,
        )

    def validate_input(self, args: dict[str, Any] | None = None) -> str:
        args = args or {}
        return (
            _validate_path_arg_type(args)
            or _validate_text_arg(args, "old_string", role="the exact text to replace")
            or _validate_text_arg(args, "new_string", role="the replacement text")
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        from backend.workspace.executor_service import FileChangedOnDiskError, uses_executor_io
        if uses_executor_io(context):
            from backend.workspace.executor_tool_io import executor_edit_file
            return await executor_edit_file(self, args, context)
        file_path = _path_arg(args)
        old_string = args.get("old_string", "")
        new_string = args.get("new_string", "")

        if not file_path:
            return self._error_result("Missing file_path argument")
        if not old_string:
            return self._error_result("Missing old_string argument")

        bypass_mode = _is_bypass_mode(context)
        raw_candidate = _unresolved_candidate_path(file_path, context)
        ws_root_path = (
            Path(context.workspace_root)
            if context is not None and getattr(context, "workspace_root", None)
            else None
        )
        trusted_roots = _plan_trusted_roots(context, ws_root_path)
        raw_is_symlink = _candidate_has_symlink(raw_candidate, ws_root_path, trusted_roots=trusted_roots)
        try:
            path = _resolve_path(
                file_path,
                context,
                allow_workspace_escape=bypass_mode,
                allow_current_plan_file=True,
            )
        except PathTraversalError as exc:
            return self._error_result(str(exc))

        # Protected paths stay guarded even in bypass mode, except an active non-symlink session plan file.
        from backend.agent.plans import is_current_plan_file

        is_plan_path = is_current_plan_file(path, context) or is_current_plan_file(raw_candidate, context)
        if raw_is_symlink and is_plan_path:
            return self._error_result(f"Refusing to edit a plan-file symlink: {file_path}")
        plan_file_target = not raw_is_symlink and is_plan_path
        state_roots = context.permission.protected_state_roots if context else ()
        if not plan_file_target and is_protected_write_path(path, state_roots=state_roots):
            return self._error_result(
                f"Refusing to edit protected path: {file_path}. "
                "Repository and agent configuration files must be edited manually."
            )

        if not path.exists():
            return self._error_result(f"File does not exist: {file_path}")

        def _reverify_locked_target() -> None:
            locked_symlink = _candidate_has_symlink(raw_candidate, ws_root_path, trusted_roots=trusted_roots)
            locked_plan = is_current_plan_file(path, context) or is_current_plan_file(raw_candidate, context)
            if locked_symlink and locked_plan:
                raise ValueError(f"Refusing to edit a plan-file symlink: {file_path}")
            if not (not locked_symlink and locked_plan) and is_protected_write_path(path, state_roots=state_roots):
                raise ValueError(
                    f"Refusing to edit protected path: {file_path}. "
                    "Repository and agent configuration files must be edited manually."
                )

        if old_string == new_string:
            def verify_noop() -> None:
                with file_mutation_locks([path]):
                    _reverify_locked_target()
                    _validate_expected_hash(path, args.get("expected_hash"), require_hash=False)
                    current = normalize_text_newlines(_read_bounded_utf8_text(path))
                    target = normalize_text_newlines(old_string)
                    count = current.lstrip("\ufeff").count(target)
                    if count == 0:
                        raise ValueError(f"old_string was not found in {file_path}.")
                    replace_all = args.get("replace_all", False)
                    if isinstance(replace_all, str):
                        replace_all = replace_all.strip().lower() in {"true", "1", "yes", "y", "on"}
                    if count > 1 and not replace_all:
                        raise ValueError(
                            f"old_string matched {count} places in {file_path}. "
                            "Provide more surrounding context or use replace_all=true."
                        )

            try:
                await run_blocking_io(verify_noop)
            except UnicodeDecodeError:
                return self._error_result(f"Cannot read binary or non-UTF-8 file: {file_path}")
            except FileChangedOnDiskError as exc:
                return external_change_result(self, exc)
            except ValueError as exc:
                return self._error_result(str(exc))
            except OSError as exc:
                return self._error_result(f"Failed to read file: {exc}")
            return self._success_result(
                f"No change needed for {file_path}: old_string already equals new_string."
            )

        try:
            # Read, prepare, and publish the reviewed edit in the same-file queue.
            def commit_edit():
                with file_mutation_locks([path]):
                    _reverify_locked_target()
                    _validate_expected_hash(path, args.get("expected_hash"), require_hash=False)
                    previous = _read_bounded_utf8_text(path)
                    updated, count = prepare_edit_content(
                        previous, old_string, new_string,
                        file_path=file_path, replace_all=args.get("replace_all", False),
                    )
                    atomic_write_bytes(path, updated.encode("utf-8"))
                    record_file_hash(context, path, content_hash(updated))
                    get_global_file_cache().invalidate(path)
                    invalidate_workspace_file_caches(changed_paths=(path,), file_tree_changed=path.name == ".gitignore")
                    return previous, updated, count

            content, new_content, replaced_count = await run_blocking_io(commit_edit)
        except UnicodeDecodeError:
            return self._error_result(f"Cannot read binary or non-UTF-8 file: {file_path}")
        except FileChangedOnDiskError as exc:
            return external_change_result(self, exc)
        except ValueError as exc:
            return self._error_result(str(exc))
        except PermissionError:
            return self._error_result(f"No permission to write file: {file_path}")
        except OSError as exc:
            return self._error_result(f"Failed to edit file: {exc}")

        from backend.agent.plans import is_current_plan_file
        if not is_current_plan_file(path, context):
            await _emit_write_diff(
                context,
                file_path=file_path,
                old_content=content,
                new_content=new_content,
                display_path=_workspace_display_path(path, file_path, context),
            )

        _, additions, deletions, _ = _generate_limited_unified_diff(
            content,
            new_content,
            file_path,
            max_chars=0,
        )
        return self._success_result(
            f"Edited {file_path}: replaced {len(old_string)} chars with {len(new_string)} chars in {replaced_count} occurrence(s). "
            f"Diff stats: +{additions} -{deletions}. content_hash: {content_hash(new_content)}"
        )
