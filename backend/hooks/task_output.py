"""Bounded, recoverable output storage for MiniCode command hooks.

* stdout and stderr share an 8 MiB in-memory boundary;
* once that boundary is crossed, the complete output is moved to a
  session-owned file and subsequent chunks stream to that file;
* the disk file has a 5 GiB hard guard;
* the inline result becomes a short tail plus the readable full-output path.

The model-context limit remains a separate concern in ``hooks.reducer``.  In
particular, this module must never use the small context limit as a transport
limit: a command can produce diagnostics that should remain recoverable even
when only a compact projection is sent to the model.
"""

from __future__ import annotations

import asyncio
import codecs
import hashlib
import os
import re
import tempfile
from collections import deque
from collections.abc import Awaitable, Callable
from contextlib import ExitStack, suppress
from pathlib import Path
from typing import Any, BinaryIO

from backend.agent.tool_result_persistence import TOOL_RESULT_DATA_DIR
from backend.subprocesses import write_process_stdin
from backend.atomic_io import (
    await_task_despite_cancellation as _await_task_despite_cancellation,
    run_blocking_io as _run_blocking,
)


DEFAULT_MAX_MEMORY_BYTES = 8 * 1024 * 1024
MAX_HOOK_OUTPUT_BYTES = 5 * 1024 * 1024 * 1024
MAX_HOOK_OUTPUT_BYTES_DISPLAY = "5GB"

_RECENT_LINE_COUNT = 1_000
_INLINE_TAIL_LINE_COUNT = 5
_MAX_PARTIAL_LINE_CHARS = 4_096
_STREAM_CHUNK_BYTES = 64 * 1024
_DISK_CAP_NOTICE = (
    f"\n[output truncated: exceeded {MAX_HOOK_OUTPUT_BYTES_DISPLAY} disk cap]\n"
).encode("utf-8")


class HookOutputCaptureError(RuntimeError):
    """The host could not preserve a hook's streamed output safely."""


async def spill_hook_context(
    text: str,
    entry: Any,
    *,
    conversation_id: str,
    workspace_root: Path | None,
) -> str:
    """Keep oversized model context readable through the owned output cache."""
    from uuid import uuid4

    from backend.agent.tool_result_persistence import persist_tool_result
    from backend.mcp.result_projection import _truncate_text

    configured_limit = entry.additional_context_limit
    limit = 2_500 if configured_limit is None else configured_limit
    byte_count = len(text.encode("utf-8"))
    if limit == 0 or (byte_count + 3) // 4 <= limit:
        return text
    saved = await asyncio.to_thread(
        persist_tool_result, text, f"hook-{uuid4().hex}", "hook", force=True,
        conversation_id=conversation_id, workspace_root=workspace_root,
    )
    footer = f"\n\nFull hook output saved to: {saved.filepath}" if saved is not None else ""
    preview_limit = max(0, limit - (len(footer.encode("utf-8")) + 3) // 4)
    preview = _truncate_text(text, "tokens", preview_limit)
    lines = len(text.split("\n")) - int(text.endswith("\n"))
    return (
        f"Warning: truncated output (original token count: {(byte_count + 3) // 4})\n"
        f"Total output lines: {lines}\n\n{preview}{footer}"
    )


class HookTaskOutput:
    """Own stdout/stderr capture for one command hook process."""

    def __init__(
        self,
        *,
        scope_id: str,
        task_id: str,
        max_memory_bytes: int = DEFAULT_MAX_MEMORY_BYTES,
        max_disk_bytes: int = MAX_HOOK_OUTPUT_BYTES,
        max_semantic_stdout_bytes: int | None = None,
    ) -> None:
        self.scope_id = str(scope_id or "startup").strip() or "startup"
        self.task_id = _safe_task_id(task_id)
        self.max_memory_bytes = max(0, int(max_memory_bytes))
        self.max_disk_bytes = max(0, int(max_disk_bytes))
        self.max_semantic_stdout_bytes = (
            max(0, int(max_semantic_stdout_bytes))
            if max_semantic_stdout_bytes is not None
            else max(self.max_memory_bytes, DEFAULT_MAX_MEMORY_BYTES)
        )

        self._stdout = bytearray()
        self._stderr = bytearray()
        self._path: Path | None = None
        self._file: BinaryIO | None = None
        self._semantic_stdout_path: Path | None = None
        self._semantic_stdout_file: BinaryIO | None = None
        self._semantic_stdout_bytes = 0
        self._semantic_stdout_truncated = False
        self._semantic_stdout_cached: str | None = None
        self._semantic_stdout_consumed = False
        self._disk_bytes = 0
        self._disk_capped = False
        self._finished = False
        self._lock = asyncio.Lock()

        self._recent_lines: deque[str] = deque(maxlen=_RECENT_LINE_COUNT)
        self._stdout_decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self._stderr_decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self._stdout_fragment = ""
        self._stderr_fragment = ""
        self.total_bytes = 0

    @property
    def path(self) -> str:
        return str(self._path) if self._path is not None else ""

    @property
    def spilled_to_disk(self) -> bool:
        return self._path is not None

    @property
    def disk_capped(self) -> bool:
        return self._disk_capped

    async def write_stdout(self, data: bytes) -> None:
        await self._write(data, is_stderr=False)

    async def write_stderr(self, data: bytes) -> None:
        await self._write(data, is_stderr=True)

    async def _write(self, data: bytes, *, is_stderr: bool) -> None:
        if not data:
            return
        payload = bytes(data)
        async with self._lock:
            if self._finished:
                raise HookOutputCaptureError("hook output arrived after capture was finalized")
            self.total_bytes += len(payload)
            self._remember_recent(payload, is_stderr=is_stderr)

            if self._file is not None:
                await self._append_disk(payload, is_stderr=is_stderr)
                return

            buffered = len(self._stdout) + len(self._stderr)
            if buffered + len(payload) > self.max_memory_bytes:
                await self._spill_to_disk()
                await self._append_disk(payload, is_stderr=is_stderr)
                return

            target = self._stderr if is_stderr else self._stdout
            target.extend(payload)

    def _remember_recent(self, data: bytes, *, is_stderr: bool) -> None:
        decoder = self._stderr_decoder if is_stderr else self._stdout_decoder
        fragment = self._stderr_fragment if is_stderr else self._stdout_fragment
        text = fragment + decoder.decode(data, final=False)
        lines = text.split("\n")
        fragment = lines.pop() if lines else ""
        if len(fragment) > _MAX_PARTIAL_LINE_CHARS:
            fragment = fragment[-_MAX_PARTIAL_LINE_CHARS:]
        prefix = "[stderr] " if is_stderr else ""
        for line in lines:
            clean = line.rstrip("\r")
            if clean.strip():
                self._recent_lines.append(prefix + clean)
        if is_stderr:
            self._stderr_fragment = fragment
        else:
            self._stdout_fragment = fragment

    async def _spill_to_disk(self) -> None:
        if self._file is not None:
            return
        path: Path | None = None
        handle: BinaryIO | None = None
        try:
            directory = _scope_output_directory(self.scope_id)
            path, handle = await _open_hook_output_file(
                directory,
                prefix=f"{self.task_id}-",
                suffix=".output",
            )
            # Flush the pre-overflow buffers as one operation.  Keeping the
            # bytearrays intact until that write succeeds prevents a failed
            # spill from silently discarding the only complete copy.
            initial = bytes(self._stdout)
            if self._stderr:
                initial += b"[stderr] " + bytes(self._stderr)
            disk_bytes = 0
            disk_capped = False
            if initial:
                if len(initial) > self.max_disk_bytes:
                    await _run_blocking(_write_all, handle, _DISK_CAP_NOTICE)
                    disk_bytes = len(_DISK_CAP_NOTICE)
                    disk_capped = True
                else:
                    await _run_blocking(_write_all, handle, initial)
                    disk_bytes = len(initial)

            if not disk_capped:
                await self._append_semantic_stdout(bytes(self._stdout))

            self._path = path
            self._file = handle
            self._disk_bytes = disk_bytes
            self._disk_capped = disk_capped
            self._stdout.clear()
            self._stderr.clear()
        except asyncio.CancelledError:
            if handle is not None and path is not None:
                await _discard_unpublished_output(handle, path)
            await self._discard_semantic_stdout()
            raise
        except Exception as exc:
            if handle is not None and path is not None:
                await _discard_unpublished_output(handle, path)
            await self._discard_semantic_stdout()
            raise HookOutputCaptureError(
                f"failed to create hook output file under {TOOL_RESULT_DATA_DIR}: {exc}"
            ) from exc

    async def _append_disk(self, data: bytes, *, is_stderr: bool) -> None:
        payload = b"[stderr] " + data if is_stderr else data
        await self._append_raw_disk(payload)
        if not is_stderr and not self._disk_capped:
            await self._append_semantic_stdout(data)

    async def _append_semantic_stdout(self, data: bytes) -> None:
        if not data or self._semantic_stdout_truncated:
            return
        # Cap semantic stdout spill strictly to `max_semantic_stdout_bytes` (default 8 MiB)
        # so multi-GB command output never duplicates 5 GiB on disk or OOMs on readback.
        if self._semantic_stdout_bytes + len(data) > self.max_semantic_stdout_bytes:
            self._semantic_stdout_truncated = True
            await self._discard_semantic_stdout()
            return
        try:
            if self._semantic_stdout_file is None:
                self._semantic_stdout_path, self._semantic_stdout_file = await _open_hook_output_file(
                    _scope_output_directory(self.scope_id),
                    prefix=f"{self.task_id}-",
                    suffix=".stdout",
                )
            await _run_blocking(_write_all, self._semantic_stdout_file, data)
            self._semantic_stdout_bytes += len(data)
        except asyncio.CancelledError:
            raise
        except HookOutputCaptureError:
            raise
        except Exception as exc:
            await self._discard_semantic_stdout()
            raise HookOutputCaptureError(
                f"failed to write hook semantic stdout under {TOOL_RESULT_DATA_DIR}: {exc}"
            ) from exc

    async def _discard_semantic_stdout(self) -> None:
        handle, path = self._semantic_stdout_file, self._semantic_stdout_path
        self._semantic_stdout_file = None
        self._semantic_stdout_path = None
        if handle is not None and path is not None:
            await _discard_unpublished_output(handle, path)
        elif path is not None:
            await _run_blocking(_unlink_quietly, path)

    async def semantic_stdout_text(self) -> str | None:
        """Return bounded stdout when spilled, cleaning up the temporary `.stdout` spill file."""
        if self._disk_capped:
            await self._discard_semantic_stdout()
            raise HookOutputCaptureError(
                f"hook output exceeded the {MAX_HOOK_OUTPUT_BYTES_DISPLAY} disk cap"
            )
        if self._semantic_stdout_consumed:
            return self._semantic_stdout_cached
        if self._semantic_stdout_truncated:
            await self._discard_semantic_stdout()
            self._semantic_stdout_consumed = True
            self._semantic_stdout_cached = self.stdout_text()
            return self._semantic_stdout_cached
        path = self._semantic_stdout_path
        if path is None:
            self._semantic_stdout_consumed = True
            self._semantic_stdout_cached = "" if self._path is not None else None
            return self._semantic_stdout_cached
        self._semantic_stdout_path = None
        try:
            raw = await _run_blocking(_read_bounded_and_unlink, path, self.max_semantic_stdout_bytes)
        except OSError as exc:
            raise HookOutputCaptureError(
                f"failed to read hook stdout at {path}: {exc}"
            ) from exc
        if raw is None:
            self._semantic_stdout_truncated = True
            self._semantic_stdout_consumed = True
            self._semantic_stdout_cached = self.stdout_text()
            return self._semantic_stdout_cached
        text = raw.decode("utf-8", errors="replace")
        self._semantic_stdout_consumed = True
        self._semantic_stdout_cached = text
        return text

    async def _append_raw_disk(self, payload: bytes) -> None:
        if not payload or self._disk_capped:
            return
        handle = self._file
        if handle is None:
            raise HookOutputCaptureError("hook output file is not open")
        try:
            if self._disk_bytes + len(payload) > self.max_disk_bytes:
                await _run_blocking(_write_all, handle, _DISK_CAP_NOTICE)
                self._disk_bytes += len(_DISK_CAP_NOTICE)
                self._disk_capped = True
                return
            await _run_blocking(_write_all, handle, payload)
            self._disk_bytes += len(payload)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            raise HookOutputCaptureError(
                f"failed to append hook output to {self.path or '<unknown>'}: {exc}"
            ) from exc

    async def finish(self) -> None:
        async with self._lock:
            if self._finished:
                return
            self._finished = True
            self._flush_recent_fragment(is_stderr=False)
            self._flush_recent_fragment(is_stderr=True)
            handles = tuple(handle for handle in (self._file, self._semantic_stdout_file) if handle is not None)
            self._file = None
            self._semantic_stdout_file = None
            if not handles:
                return
            try:
                await _run_blocking(_finish_output_files, handles)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                raise HookOutputCaptureError(
                    f"failed to finalize hook output file {self.path}: {exc}"
                ) from exc

    def _flush_recent_fragment(self, *, is_stderr: bool) -> None:
        decoder = self._stderr_decoder if is_stderr else self._stdout_decoder
        fragment = self._stderr_fragment if is_stderr else self._stdout_fragment
        fragment = (fragment + decoder.decode(b"", final=True)).rstrip("\r")
        if fragment.strip():
            prefix = "[stderr] " if is_stderr else ""
            self._recent_lines.append(prefix + fragment[-_MAX_PARTIAL_LINE_CHARS:])
        if is_stderr:
            self._stderr_fragment = ""
        else:
            self._stdout_fragment = ""

    def stdout_text(self) -> str:
        if self._path is None:
            return bytes(self._stdout).decode("utf-8", errors="replace")
        tail = "\n".join(list(self._recent_lines)[-_INLINE_TAIL_LINE_COUNT:])
        size_kib = (self.total_bytes + 512) // 1024
        notice = (
            f"Output truncated ({size_kib}KB total). "
            f"Full output saved to: {self._path}"
        )
        if self._disk_capped:
            notice += f"\n[output truncated: exceeded {MAX_HOOK_OUTPUT_BYTES_DISPLAY} disk cap]"
        return f"{tail}\n{notice}" if tail else notice

    def stderr_text(self) -> str:
        if self._path is not None:
            return ""
        return bytes(self._stderr).decode("utf-8", errors="replace")


async def drain_hook_process_output(
    proc: asyncio.subprocess.Process,
    input_data: bytes,
    *,
    capture: HookTaskOutput,
) -> None:
    """Drain stdin/stdout/stderr concurrently with backpressure."""

    stdout_task = asyncio.create_task(
        _drain_stream(proc.stdout, capture.write_stdout),
        name=f"hook-output:{capture.task_id}:stdout",
    )
    stderr_task = asyncio.create_task(
        _drain_stream(proc.stderr, capture.write_stderr),
        name=f"hook-output:{capture.task_id}:stderr",
    )
    stdin_task = asyncio.create_task(
        write_process_stdin(proc, input_data),
        name=f"hook-output:{capture.task_id}:stdin",
    )
    wait_task = asyncio.create_task(
        proc.wait(),
        name=f"hook-output:{capture.task_id}:wait",
    )
    tasks = (stdout_task, stderr_task, stdin_task, wait_task)
    try:
        await asyncio.gather(*tasks)
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def _drain_stream(
    stream: asyncio.StreamReader | None,
    sink: Callable[[bytes], Awaitable[None]],
) -> None:
    if stream is None:
        return
    while True:
        chunk = await stream.read(_STREAM_CHUNK_BYTES)
        if not chunk:
            return
        await sink(chunk)


async def _open_hook_output_file(
    directory: Path,
    *,
    prefix: str,
    suffix: str,
) -> tuple[Path, BinaryIO]:
    """Create one exclusive output file without leaking it on cancellation.

    ``asyncio.to_thread`` cannot be interrupted after dispatch.  If the caller
    is cancelled while ``mkstemp`` is running, wait for that operation and
    explicitly close/unlink the unpublished file before propagating cancel.
    """

    task = asyncio.create_task(
        asyncio.to_thread(
            _create_hook_output_file,
            directory,
            prefix,
            suffix,
        )
    )
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        try:
            path, handle = await _await_task_despite_cancellation(task)
        except Exception:
            pass
        else:
            await _discard_unpublished_output(handle, path)
        raise


async def _discard_unpublished_output(handle: BinaryIO, path: Path) -> None:
    with suppress(asyncio.CancelledError, Exception):
        await _run_blocking(_close_and_unlink_output_file, handle, path)


def _create_hook_output_file(
    directory: Path,
    prefix: str,
    suffix: str,
) -> tuple[Path, BinaryIO]:
    directory.mkdir(parents=True, exist_ok=True)
    fd = -1
    raw_path = ""
    handle: BinaryIO | None = None
    try:
        fd, raw_path = tempfile.mkstemp(
            prefix=prefix,
            suffix=suffix,
            dir=str(directory),
        )
        handle = os.fdopen(fd, "ab", buffering=0)
        fd = -1
        return Path(raw_path).resolve(), handle
    except BaseException:
        if handle is not None:
            with suppress(Exception):
                handle.close()
        elif fd >= 0:
            with suppress(OSError):
                os.close(fd)
        if raw_path:
            with suppress(OSError):
                Path(raw_path).unlink()
        raise


def _close_and_unlink_output_file(handle: BinaryIO, path: Path) -> None:
    try:
        handle.close()
    finally:
        with suppress(OSError):
            path.unlink()


def _unlink_quietly(path: Path) -> None:
    with suppress(OSError):
        path.unlink()


def _read_bounded_and_unlink(path: Path, max_bytes: int) -> bytes | None:
    try:
        with path.open("rb") as handle:
            data = handle.read(max_bytes + 1)
        if len(data) > max_bytes:
            return None
        return data
    finally:
        with suppress(OSError):
            path.unlink()


def _write_all(handle: BinaryIO, payload: bytes) -> None:
    remaining = memoryview(payload)
    while remaining:
        written = handle.write(remaining)
        if written is None or written <= 0:
            raise OSError("short write while preserving hook output")
        remaining = remaining[written:]


def _finish_output_files(handles: tuple[BinaryIO, ...]) -> None:
    with ExitStack() as files:
        for handle in handles:
            files.enter_context(handle)
        for handle in handles:
            handle.flush()


def _scope_output_directory(scope_id: str) -> Path:
    raw = str(scope_id or "startup").strip() or "startup"
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", raw).strip("-.")[:32] or "session"
    digest = hashlib.sha256(raw.encode("utf-8", errors="replace")).hexdigest()[:16]
    return TOOL_RESULT_DATA_DIR / "hooks" / f"{slug}-{digest}"


def _safe_task_id(task_id: str) -> str:
    value = re.sub(r"[^A-Za-z0-9._-]+", "-", str(task_id or "hook")).strip("-.")
    return (value[:48] or "hook").lower()
