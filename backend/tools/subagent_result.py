from __future__ import annotations

from backend.tools.base import MAX_TOOL_RESULT_BYTES


PER_TASK_OUTPUT_CAP = MAX_TOOL_RESULT_BYTES


def _truncate_parallel_output(content: str, max_bytes: int) -> tuple[str, bool]:
    """Cap each parallel task's output.

    The byte ceiling aligns with the shared 2000-line/50-KiB tool-output
    boundary used by Pi's tool projections; applying it per task while results
    stream in parallel is MiniCode's own extension.
    """

    encoded = content.encode("utf-8")
    if len(encoded) <= max_bytes:
        return content, False
    prefix = encoded[:max_bytes]
    while prefix:
        try:
            rendered = prefix.decode("utf-8")
            break
        except UnicodeDecodeError:
            prefix = prefix[:-1]
    else:
        rendered = ""
    omitted = len(encoded) - len(prefix)
    return (
        f"{rendered}\n\n[Output truncated: {omitted} bytes omitted. "
        "Full output preserved in tool details.]",
        True,
    )


def _truncate_by_chars(content: str, max_chars: int) -> tuple[str, bool]:
    if len(content) <= max_chars:
        return content, False
    rendered = content[:max_chars]
    omitted = len(content) - len(rendered)
    return (
        f"{rendered}\n\n[Output truncated: {omitted} chars omitted. "
        "Full output preserved in tool details.]",
        True,
    )


def _requested_char_cap(max_chars: int | None) -> int | None:
    if max_chars is None:
        return None
    if isinstance(max_chars, bool):
        return None
    try:
        requested = int(max_chars)
    except (TypeError, ValueError):
        return None
    return requested if requested > 0 else None


def _apply_subagent_caps(text: str, *, max_chars: int | None = None) -> tuple[str, bool]:
    """Enforce caller `max_chars` by character count, then enforce `PER_TASK_OUTPUT_CAP` in bytes."""
    truncated = False
    char_cap = _requested_char_cap(max_chars)
    if char_cap is not None and len(text) > char_cap:
        text, truncated = _truncate_by_chars(text, char_cap)
    if len(text.encode("utf-8")) > PER_TASK_OUTPUT_CAP:
        text, byte_truncated = _truncate_parallel_output(text, PER_TASK_OUTPUT_CAP)
        truncated = truncated or byte_truncated
    return text, truncated


def compact_subagent_result(content: str, *, max_chars: int | None = None) -> tuple[str, bool]:
    text = str(content or "").strip()
    if not text:
        return "", False
    return _apply_subagent_caps(text, max_chars=max_chars)


def full_subagent_result(content: str, *, max_chars: int | None = None) -> tuple[str, bool]:
    text = str(content or "").strip()
    return _apply_subagent_caps(text, max_chars=max_chars)


__all__ = ["PER_TASK_OUTPUT_CAP", "compact_subagent_result", "full_subagent_result"]
