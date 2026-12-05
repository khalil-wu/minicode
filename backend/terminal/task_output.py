"""Durable output storage for owned background shell commands.

Background output is written continuously to a task file while callers read
only a bounded tail. The file hierarchy includes both the
desktop session and conversation owner so one chat cannot discover or delete
another chat's command output.
"""

from __future__ import annotations

import os
import codecs
from pathlib import Path

from backend.agent.checkpoint import validate_storage_id
from backend.runtime_paths import agent_runtime_root


MAX_TASK_OUTPUT_BYTES = 5 * 1024 * 1024 * 1024
MAX_TASK_OUTPUT_BYTES_DISPLAY = "5GB"
_OUTPUT_SUFFIX = ".output"
_DISK_CAP_NOTICE = (
    f"\n[output truncated: exceeded {MAX_TASK_OUTPUT_BYTES_DISPLAY} disk cap]\n"
).encode("utf-8")


def _runtime_state_root(base_dir: Path | None = None) -> Path:
    return agent_runtime_root(base_dir)


def get_task_output_dir(
    session_id: str,
    conversation_id: str,
    base_dir: Path | None = None,
) -> Path:
    """Return the exact owner-scoped background-output directory."""

    clean_session_id = validate_storage_id(session_id, field_name="session_id")
    clean_conversation_id = validate_storage_id(
        conversation_id,
        field_name="conversation_id",
    )
    output_dir = (
        _runtime_state_root(base_dir)
        / "background_tasks"
        / clean_session_id
        / clean_conversation_id
        / "tasks"
    )
    output_dir.mkdir(parents=True, exist_ok=True)
    return output_dir


def get_task_output_path(
    session_id: str,
    conversation_id: str,
    task_id: str,
    base_dir: Path | None = None,
) -> Path:
    clean_task_id = validate_storage_id(task_id, field_name="task_id")
    return get_task_output_dir(session_id, conversation_id, base_dir) / (
        clean_task_id + _OUTPUT_SUFFIX
    )


class DurableTaskOutput:
    """Single durable output file for one background command.

    The file is created exclusively before the command starts and kept open by
    the host process.  Sandbox code therefore cannot replace it with a symlink
    between streamed writes.  Appends are synchronous and non-yielding; the
    sandbox reader supplies small chunks and serializes each callback on the
    event loop.
    """

    def __init__(
        self,
        *,
        session_id: str,
        conversation_id: str,
        task_id: str,
        base_dir: Path | None = None,
    ) -> None:
        self.path = get_task_output_path(
            session_id,
            conversation_id,
            task_id,
            base_dir,
        )
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
        if os.name != "nt":
            flags |= getattr(os, "O_NOFOLLOW", 0)
        descriptor = os.open(self.path, flags, 0o600)
        self._file = os.fdopen(descriptor, "wb", buffering=0)
        self._bytes_written = 0
        self._characters_written = 0
        self._capped = False
        self._closed = False

    @property
    def bytes_written(self) -> int:
        return self._bytes_written

    @property
    def characters_written(self) -> int:
        return self._characters_written

    @property
    def capped(self) -> bool:
        return self._capped

    def append(self, content: str) -> None:
        if not content or self._closed or self._capped:
            return
        encoded = content.encode("utf-8")
        if self._bytes_written + len(encoded) > MAX_TASK_OUTPUT_BYTES:
            self._file.write(_DISK_CAP_NOTICE)
            self._bytes_written += len(_DISK_CAP_NOTICE)
            self._characters_written += len(_DISK_CAP_NOTICE.decode("utf-8"))
            self._capped = True
            return
        self._file.write(encoded)
        self._bytes_written += len(encoded)
        self._characters_written += len(content)

    def flush(self) -> None:
        if self._closed:
            return
        self._file.flush()

    def close(self) -> None:
        if self._closed:
            return
        try:
            self.flush()
        finally:
            self._closed = True
            self._file.close()


def _decode_bounded_utf8_prefix(
    raw: bytes,
    max_chars: int,
    *,
    at_eof: bool,
) -> tuple[str, int]:
    """Decode up to ``max_chars`` UTF-8 characters and return ``(text, consumed_source_bytes)``.

    Tracks exact source byte offsets so invalid UTF-8 bytes or EOF-truncated
    multibyte sequences neither drop subsequent valid bytes nor inflate the
    returned byte cursor past the underlying file size.
    """
    if max_chars <= 0 or not raw:
        return "", 0
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    chars: list[str] = []
    char_count = 0
    consumed = 0
    raw_len = len(raw)
    idx = 0
    while idx < raw_len and char_count < max_chars:
        is_last = at_eof and idx == raw_len - 1
        out = decoder.decode(raw[idx:idx + 1], final=is_last)
        idx += 1
        if not out:
            continue
        remaining = max_chars - char_count
        if len(out) <= remaining:
            chars.append(out)
            char_count += len(out)
            consumed = idx - len(decoder.getstate()[0])
        else:
            # Feeding raw[idx - 1] flushed a prior invalid/incomplete sequence
            # plus this byte's own character (e.g. b"\xc3a" -> "\ufffda").
            # Emit only the preceding flushed prefix and leave raw[idx - 1]
            # unconsumed for the next chunk so valid trailing bytes are never dropped.
            prior_bytes = raw[consumed:idx - 1]
            if prior_bytes:
                prior_out = codecs.getincrementaldecoder("utf-8")(errors="replace").decode(
                    prior_bytes, final=True
                )
                if prior_out and len(prior_out) <= remaining:
                    chars.append(prior_out)
                    char_count += len(prior_out)
                    consumed = idx - 1
                    break
                # Multiple invalid leading bytes exceed remaining: consume one
                # source byte per emitted replacement character.
                take = min(remaining, len(prior_bytes))
                chars.append("\ufffd" * take)
                char_count += take
                consumed += take
                break
            chars.append(out[:remaining])
            char_count += remaining
            consumed = idx
            break
    if at_eof and idx == raw_len and char_count < max_chars:
        tail = decoder.decode(b"", final=True)
        if tail:
            remaining = max_chars - char_count
            if len(tail) <= remaining:
                chars.append(tail)
                consumed = raw_len
            else:
                chars.append(tail[:remaining])
                consumed = min(raw_len, consumed + remaining)
        else:
            consumed = raw_len
    elif consumed == 0 and raw_len > 0:
        # Fallback if a single truncated sequence filled the entire read buffer.
        text = raw.decode("utf-8", errors="replace")[:max_chars]
        return text, raw_len
    return "".join(chars), consumed


def read_task_output_chunk(path: str | Path, cursor: int, max_chars: int) -> tuple[str, int, bool]:
    """Read UTF-8 output from a previously returned byte cursor without crashing or stalling on invalid/partial bytes."""
    with Path(path).open("rb") as stream:
        size = os.fstat(stream.fileno()).st_size
        if cursor < 0 or cursor > size:
            raise ValueError("Output cursor is outside the stored command output")
        if max_chars <= 0 or cursor == size:
            return "", cursor, cursor < size
        stream.seek(cursor)
        raw = stream.read(max_chars * 4)
    at_eof = cursor + len(raw) >= size
    text, consumed = _decode_bounded_utf8_prefix(raw, max_chars, at_eof=at_eof)
    next_cursor = min(size, cursor + consumed)
    return text, next_cursor, next_cursor < size


def _join_output_preview(head: str, tail: str, omitted_bytes: int) -> str:
    return f"{head}\n[{omitted_bytes} bytes omitted; full output retained]\n{tail}"


def preview_text_output(text: str, max_chars: int) -> str:
    if max_chars <= 0:
        return ""
    if len(text) <= max_chars:
        return text
    head_chars = max_chars // 2
    tail_chars = max_chars - head_chars
    head = text[:head_chars]
    tail = text[-tail_chars:] if tail_chars > 0 else ""
    return _join_output_preview(head, tail, max(0, len(text[head_chars:len(text) - len(tail)].encode("utf-8"))))


def read_task_output_preview(path: str | Path, max_chars: int) -> tuple[str, int, bool, int]:
    """Bounded head/tail view; next cursor follows the head, end cursor follows the snapshot."""
    with Path(path).open("rb") as stream:
        size = os.fstat(stream.fileno()).st_size
        if max_chars <= 0:
            return "", 0, size > 0, size
        raw = stream.read(min(size, max_chars * 4))
        text = codecs.getincrementaldecoder("utf-8")(errors="replace").decode(raw, final=len(raw) == size)
        if len(raw) == size and len(text) <= max_chars:
            return text, size, False, size
        head_chars = max_chars // 2
        head, next_cursor = _decode_bounded_utf8_prefix(
            raw,
            head_chars,
            at_eof=(len(raw) == size),
        )
        next_cursor = min(size, next_cursor)
        tail_chars = max_chars - len(head)
        if tail_chars > 0:
            tail_offset = max(0, size - tail_chars * 4 - 4)
            stream.seek(tail_offset)
            tail = stream.read(size - tail_offset).decode("utf-8", errors="ignore")[-tail_chars:]
        else:
            tail = ""
    omitted = max(0, size - next_cursor - len(tail.encode("utf-8")))
    return _join_output_preview(head, tail, omitted), next_cursor, True, size


def read_task_output_tail(path: str | Path, max_chars: int) -> tuple[str, bool]:
    """Read at most the required UTF-8 tail and report whether earlier text exists."""

    output_path = Path(path)
    limit = max(1, int(max_chars))
    size = output_path.stat().st_size
    if size <= 0:
        return "", False

    # The file is UTF-8 written by DurableTaskOutput.  Four bytes per requested
    # character plus one code point of overlap is enough to recover the tail
    # without loading a potentially multi-gigabyte task file.
    read_bytes = min(size, max(4096, limit * 4 + 4))
    with output_path.open("rb") as handle:
        handle.seek(size - read_bytes)
        raw = handle.read(read_bytes)
    decoded = raw.decode("utf-8", errors="ignore")
    if size == read_bytes and len(decoded) <= limit:
        return decoded, False
    if len(decoded) > limit:
        return decoded[-limit:], True
    # If a malformed or unexpectedly wide encoding ever reaches this path,
    # preserve the bounded read and truthfully mark the unseen prefix.
    return decoded, size > read_bytes


def format_task_output(path: str | Path, max_chars: int) -> tuple[str, bool]:
    """Project one durable output file into MiniCode's bounded tail format."""

    output_path = Path(path)
    limit = max(1, int(max_chars))
    content, truncated = read_task_output_tail(output_path, limit)
    if not truncated:
        return content, False

    header = f"[Truncated. Full output: {output_path}]\n\n"
    available = max(0, limit - len(header))
    tail = content[-available:] if available else ""
    return header + tail, True


def delete_task_output(path: str | Path) -> None:
    """Delete one already-resolved task output file, if it still exists."""

    try:
        Path(path).unlink()
    except FileNotFoundError:
        return


def cleanup_task_output_owner(
    session_id: str,
    conversation_id: str,
    base_dir: Path | None = None,
) -> None:
    """Remove only task-output files owned by one validated conversation."""

    clean_session_id = validate_storage_id(session_id, field_name="session_id")
    clean_conversation_id = validate_storage_id(
        conversation_id,
        field_name="conversation_id",
    )
    output_dir = (
        _runtime_state_root(base_dir)
        / "background_tasks"
        / clean_session_id
        / clean_conversation_id
        / "tasks"
    )
    if not output_dir.is_dir():
        return
    for candidate in output_dir.glob(f"*{_OUTPUT_SUFFIX}"):
        if candidate.is_file() and not candidate.is_symlink():
            candidate.unlink()
    try:
        output_dir.rmdir()
        output_dir.parent.rmdir()
    except OSError:
        # Unknown files or concurrently-created tasks keep the owner directory.
        pass
