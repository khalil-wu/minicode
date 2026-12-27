from __future__ import annotations

import os
import asyncio
import hashlib
import secrets
import stat
import tempfile
import threading
import time
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO, Iterable, Iterator, TypeVar

from filelock import FileLock
from backend.async_cleanup import to_thread_cancel_safe as run_blocking_io

_IOResult = TypeVar("_IOResult")


async def await_task_despite_cancellation(task: asyncio.Task[_IOResult]) -> _IOResult:
    """Keep ownership of dispatched file I/O until its worker has settled."""
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            if task.cancelled():
                raise
    return task.result()


@dataclass
class _MutationLockEntry:
    lock: threading.RLock
    process_lock: FileLock
    users: int = 0


_MUTATION_LOCKS_GUARD = threading.Lock()
_MUTATION_LOCKS: dict[str, _MutationLockEntry] = {}
_MUTATION_LOCK_ROOT: Path | None = None
_ATOMIC_REPLACE_ATTEMPTS = 5


def _mutation_lock_root() -> Path:
    """Resolve the cross-process mutation lock root dynamically at call time.

    ``_MUTATION_LOCK_ROOT`` remains as a backwards-compatible monkeypatch seam:
    when set to a non-``None`` path it takes precedence over
    ``tempfile.gettempdir()``.
    """
    if _MUTATION_LOCK_ROOT is not None:
        return Path(_MUTATION_LOCK_ROOT)
    return Path(tempfile.gettempdir()) / "minicode-mutation-locks"


def canonical_file_path_key(path: Path | str) -> str:
    """Return the canonical identity for path-keyed mutable file state.

    ``resolve(strict=False)`` gives an existing file and any symlink aliases the
    same queue, matching MiniCode's mutation-queue contract. ``normcase`` keeps POSIX
    paths case-sensitive while treating Windows aliases case-insensitively.
    """
    candidate = Path(path).expanduser().resolve(strict=False)
    return os.path.normcase(os.path.normpath(str(candidate)))


def canonical_path_mapping_key(mapping: dict[str, Any], path: Path | str) -> str:
    """Return ``path``'s canonical key and migrate one legacy alias in-place.

    Older persisted sessions keyed read hashes with ``str(Path.resolve())``.
    On Windows that spelling can differ only by case from the canonical key;
    migration keeps those sessions editable after the identity fix.

    The legacy spelling is exactly the canonical one before ``normcase``/
    ``normpath``, so recovering it needs only those pure string operations. It
    must never re-``resolve()`` every stored key: that turned each miss into one
    filesystem syscall per entry and made a long session's reads quadratic on
    the event loop.
    """
    key = canonical_file_path_key(path)
    if key in mapping:
        return key
    for stored_key in list(mapping):
        if os.path.normcase(os.path.normpath(stored_key)) == key:
            mapping[key] = mapping.pop(stored_key)
            break
    return key


@contextmanager
def file_mutation_locks(paths: Iterable[Path]) -> Iterator[None]:
    """Serialize mutations to the same files while allowing unrelated writes.

    Multiple paths are acquired in canonical sort order so a rename or
    multi-file patch cannot deadlock another overlapping operation. Registry
    entries are reference-counted and removed after the final waiter leaves.
    The locks are re-entrant because an API or tool may call a lower-level
    mutation helper while already holding the same file lock.  The lock also
    spans separate MiniCode runtime processes: process-local ``RLock`` alone
    would still allow two desktop/backend instances to lose a read-modify-write
    update.
    """
    keys = sorted({canonical_file_path_key(path) for path in paths})
    entries: list[tuple[str, _MutationLockEntry]] = []
    with _MUTATION_LOCKS_GUARD:
        lock_root: Path | None = None
        for key in keys:
            entry = _MUTATION_LOCKS.get(key)
            if entry is None:
                if lock_root is None:
                    lock_root = _mutation_lock_root()
                lock_root.mkdir(parents=True, exist_ok=True)
                lock_name = hashlib.sha256(key.encode("utf-8", errors="replace")).hexdigest()
                entry = _MutationLockEntry(
                    lock=threading.RLock(),
                    # Native Windows locks release through the handle. Keep
                    # the pathname instead of deleting/recreating it per write.
                    process_lock=FileLock(str(lock_root / f"{lock_name}.lock"), timeout=60,
                        preserve_lock_file=os.name == "nt"),
                )
                _MUTATION_LOCKS[key] = entry
            entry.users += 1
            entries.append((key, entry))

    acquired: list[_MutationLockEntry] = []
    process_acquired: list[_MutationLockEntry] = []
    try:
        for _key, entry in entries:
            entry.lock.acquire()
            acquired.append(entry)
        for _key, entry in entries:
            entry.process_lock.acquire()
            process_acquired.append(entry)
        yield
    finally:
        for entry in reversed(process_acquired):
            entry.process_lock.release()
        for entry in reversed(acquired):
            entry.lock.release()
        with _MUTATION_LOCKS_GUARD:
            for key, entry in entries:
                entry.users -= 1
                if entry.users == 0 and _MUTATION_LOCKS.get(key) is entry:
                    _MUTATION_LOCKS.pop(key, None)


def _fsync_parent(path: Path) -> None:
    """Persist a rename on platforms that allow directory handles."""
    try:
        fd = os.open(path.parent, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def _replace_with_retry(source: Path, target: Path) -> None:
    """Replace a destination while tolerating transient Windows sharing locks.

    Editors, antivirus scanners, and file indexers can briefly keep the
    destination open even after MiniCode has acquired its own mutation lock.
    ``Path.replace`` delegates to the platform's atomic replace primitive and
    is deliberately used here so the retry boundary remains testable on
    Windows as well as on POSIX.
    """

    for attempt in range(_ATOMIC_REPLACE_ATTEMPTS):
        try:
            source.replace(target)
            return
        except PermissionError:
            if attempt + 1 >= _ATOMIC_REPLACE_ATTEMPTS:
                raise
            time.sleep(0.05 * (attempt + 1))


def atomic_write_bytes(
    path: Path,
    content: bytes,
    *,
    overwrite: bool = True,
    mode: int | None = None,
) -> None:
    """Publish bytes under the shared cross-process mutation lock."""
    with file_mutation_locks([path]):
        _atomic_write_bytes_unlocked(path, content, overwrite=overwrite, mode=mode)


def _atomic_write_bytes_unlocked(
    path: Path,
    content: bytes,
    *,
    overwrite: bool = True,
    mode: int | None = None,
    sync_file: bool = True,
    sync_parent: bool = True,
) -> None:
    with _atomic_file_writer_unlocked(
        path,
        overwrite=overwrite,
        mode=mode,
        sync_file=sync_file,
        sync_parent=sync_parent,
    ) as handle:
        handle.write(content)


@contextmanager
def atomic_file_writer(
    path: Path,
    *,
    overwrite: bool = True,
    mode: int | None = None,
    sync_file: bool = True,
    sync_parent: bool = True,
) -> Iterator[BinaryIO]:
    """Stage a file under the shared mutation lock and publish it on success."""
    with file_mutation_locks([path]):
        with _atomic_file_writer_unlocked(
            path,
            overwrite=overwrite,
            mode=mode,
            sync_file=sync_file,
            sync_parent=sync_parent,
        ) as handle:
            yield handle


@contextmanager
def _atomic_file_writer_unlocked(
    path: Path,
    *,
    overwrite: bool = True,
    mode: int | None = None,
    sync_file: bool = True,
    sync_parent: bool = True,
) -> Iterator[BinaryIO]:
    """Publish bytes atomically, optionally refusing an existing target.

    ``overwrite=False`` is the create-only primitive used by UI file creation.
    A check followed by ``os.replace`` is not sufficient: another process can
    create the target between those two operations.  Publishing the prepared
    temporary inode with a hard link gives the destination an atomic
    no-overwrite claim on POSIX and Windows; a pre-existing destination causes
    ``FileExistsError`` and is never replaced.
    """
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    existing_mode: int | None = None
    try:
        existing_mode = stat.S_IMODE(path.stat().st_mode)
    except FileNotFoundError:
        pass

    # ``mkstemp`` always creates mode 0600, which silently turns ordinary new
    # workspace files private after the atomic replace. Open with the regular
    # 0666 creation mode instead (the process umask still applies), then restore
    # the exact mode for an existing target as MiniCode does.
    temp_name = ""
    fd = -1
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    create_mode = mode if mode is not None else 0o666
    for _ in range(100):
        candidate = path.parent / f".{path.name}.{secrets.token_hex(8)}.tmp"
        try:
            fd = os.open(candidate, flags, create_mode)
            temp_name = str(candidate)
            break
        except FileExistsError:
            continue
    if fd < 0:
        raise FileExistsError(f"Unable to allocate an atomic-write temporary file for {path}")

    try:
        with os.fdopen(fd, "wb") as handle:
            yield handle
            handle.flush()
            target_mode = mode if mode is not None else existing_mode
            if target_mode is not None:
                if hasattr(os, "fchmod"):
                    os.fchmod(handle.fileno(), target_mode)
                else:
                    os.chmod(temp_name, target_mode)
            if sync_file:
                os.fsync(handle.fileno())
        if overwrite:
            _replace_with_retry(Path(temp_name), path)
        else:
            os.link(temp_name, path)
            os.unlink(temp_name)
        temp_name = ""
        if sync_parent:
            _fsync_parent(path)
    finally:
        if temp_name:
            try:
                os.unlink(temp_name)
            except FileNotFoundError:
                pass


def atomic_write_text(
    path: Path,
    content: str,
    *,
    encoding: str = "utf-8",
    overwrite: bool = True,
    mode: int | None = None,
    sync_file: bool = True,
    sync_parent: bool = True,
    preserve_line_endings: bool = True,
) -> None:
    """Publish text under the shared cross-process mutation lock."""
    with file_mutation_locks([path]):
        _atomic_write_text_unlocked(
            path,
            content,
            encoding=encoding,
            overwrite=overwrite,
            mode=mode,
            sync_file=sync_file,
            sync_parent=sync_parent,
            preserve_line_endings=preserve_line_endings,
        )


def _atomic_write_text_unlocked(
    path: Path,
    content: str,
    *,
    encoding: str = "utf-8",
    overwrite: bool = True,
    mode: int | None = None,
    sync_file: bool = True,
    sync_parent: bool = True,
    preserve_line_endings: bool = True,
) -> None:
    path = Path(path)
    if preserve_line_endings:
        try:
            with path.open("rb") as handle:
                sample = handle.read(4096)
        except FileNotFoundError:
            sample = b""
        content = preserve_text_line_endings(content, sample)
    _atomic_write_bytes_unlocked(
        path,
        content.encode(encoding),
        overwrite=overwrite,
        mode=mode,
        sync_file=sync_file,
        sync_parent=sync_parent,
    )


def normalize_text_newlines(content: str) -> str:
    """Use the universal-newline representation exposed by text file reads."""
    return content.replace("\r\n", "\n").replace("\r", "\n")


def preserve_text_line_endings(content: str, original: bytes) -> str:
    """Apply the existing file's CRLF preference before preview or publication."""
    sample = original[:4096]
    crlf_count = sample.count(b"\r\n")
    bare_lf_count = sample.count(b"\n") - crlf_count
    if crlf_count > bare_lf_count:
        return normalize_text_newlines(content).replace("\n", "\r\n")
    return content
