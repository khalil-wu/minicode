"""Execution-time plugin bundle fingerprinting and trust verification.

Mirrors `codex-rs/hooks/src/engine/plugin_fingerprint.rs` and
`codex-rs/hooks/src/engine/plugin_trust.rs`:
- Deterministic, cancellable `plugin_content_hash(root, cancel_check)` with
  domain prefix `codex-plugin-bundle-v1`, skipping `__pycache__`, `.venv`,
  `*.pyc`, and `*.egg-info`, and rejecting files that change size mid-read or
  unsupported entry types (e.g. symlinks).
- Per-(user-config-file, plugin_id) immutable legacy baseline under
  `<config_home>/.hook-trust/<sha256>` created atomically with noclobber
  semantics.
- `PluginHookTrust.verify(...)` runs in a worker thread sharing the hook's
  timeout and cancellation budget before Command or MCP plugin hooks execute.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
import hashlib
import os
from pathlib import Path
import stat
import tempfile
import threading
from typing import Any, Callable


_BUNDLE_DOMAIN_PREFIX = b"codex-plugin-bundle-v1"
_READ_CHUNK_BYTES = 64 * 1024


def _is_excluded_entry_name(name: str) -> bool:
    return (
        name in {"__pycache__", ".venv"}
        or name.endswith(".pyc")
        or name.endswith(".egg-info")
    )


def plugin_content_hash(
    root: Path | str,
    *,
    cancel_check: Callable[[], bool] | None = None,
) -> str:
    """Compute the deterministic `sha256:<hex>` content fingerprint for a plugin bundle."""

    def _check_cancelled() -> None:
        if cancel_check is not None and cancel_check():
            raise InterruptedError("plugin content fingerprinting cancelled")

    _check_cancelled()
    root_path = Path(root)
    try:
        root_stat = os.lstat(root_path)
    except OSError as exc:
        raise OSError(f"failed to stat plugin root {root_path}: {exc}") from exc
    if not stat.S_ISDIR(root_stat.st_mode):
        raise OSError("plugin root is not a directory")

    pending: list[Path] = [root_path]
    hasher = hashlib.sha256()
    hasher.update(_BUNDLE_DOMAIN_PREFIX)

    while pending:
        _check_cancelled()
        path = pending.pop()
        if path == root_path:
            rel_bytes = b""
        else:
            rel = path.relative_to(root_path)
            if _is_excluded_entry_name(rel.name):
                continue
            rel_bytes = os.fsencode(rel)

        hasher.update(len(rel_bytes).to_bytes(8, "little"))
        hasher.update(rel_bytes)

        st = os.lstat(path)
        mode = st.st_mode
        if stat.S_ISDIR(mode):
            hasher.update(b"directory")
            entries: list[tuple[bytes, Path]] = []
            with os.scandir(path) as it:
                for entry in it:
                    _check_cancelled()
                    entries.append((os.fsencode(entry.name), Path(entry.path)))
            entries.sort(key=lambda item: item[0])
            pending.extend(entry_path for _, entry_path in reversed(entries))
        elif stat.S_ISREG(mode):
            hasher.update(b"file")
            length = int(st.st_size)
            hasher.update(length.to_bytes(8, "little"))
            _check_cancelled()
            bytes_read = 0
            limit = length + 1
            with open(path, "rb") as handle:
                while bytes_read < limit:
                    _check_cancelled()
                    to_read = min(_READ_CHUNK_BYTES, limit - bytes_read)
                    chunk = handle.read(to_read)
                    if not chunk:
                        break
                    bytes_read += len(chunk)
                    hasher.update(chunk)
            if bytes_read != length:
                raise OSError("plugin file changed while fingerprinting")
        else:
            raise OSError(f"unsupported plugin entry type: {path}")

    _check_cancelled()
    return f"sha256:{hasher.hexdigest()}"


def legacy_trust_path(
    config_stack: Any | None,
    plugin_id: str,
) -> Path | None:
    """Return `<config_home>/.hook-trust/<sha256>` for the stack's user config layer."""
    if config_stack is None or not str(plugin_id or ""):
        return None
    get_layers = getattr(config_stack, "get_layers", None)
    if not callable(get_layers):
        return None
    config_file: Path | None = None
    for layer in get_layers():
        source = getattr(layer, "source", None)
        if getattr(source, "kind", "") == "user":
            raw_file = str(getattr(source, "file", "") or "").strip()
            if raw_file:
                config_file = Path(raw_file)
                break
    if config_file is None:
        return None
    parent = config_file.parent
    if not str(parent):
        return None

    identity = hashlib.sha256()
    for part in (os.fsencode(config_file), str(plugin_id).encode("utf-8")):
        identity.update(len(part).to_bytes(8, "little"))
        identity.update(part)
    return parent / ".hook-trust" / identity.hexdigest()


def migrate_legacy_trust(path: Path, current_hash: str) -> str:
    """Read or atomically pin (noclobber) the immutable legacy bundle baseline."""
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError:
        pass

    directory = path.parent
    if not str(directory):
        raise OSError("hook trust baseline has no parent")
    directory.mkdir(parents=True, exist_ok=True)

    payload = current_hash.encode("utf-8")
    if os.name != "nt":
        fd, tmp_name = tempfile.mkstemp(prefix=".hook-trust-", dir=str(directory))
        tmp_path = Path(tmp_name)
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            try:
                os.link(tmp_path, path)
                return current_hash
            except FileExistsError:
                return path.read_text(encoding="utf-8")
        finally:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
    else:
        flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_BINARY", 0)
        try:
            fd = os.open(str(path), flags, 0o600)
        except FileExistsError:
            return path.read_text(encoding="utf-8")
        with os.fdopen(fd, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        return current_hash


@dataclass(frozen=True)
class PluginHookTrust:
    """Execution-time plugin bundle verification state for one plugin hook."""

    root: Path
    declaration_hash: str
    trusted_hash: str
    trusted_content_hash: str | None = None
    legacy_path: Path | None = None

    def matches_hash(self, content_hash: str) -> bool:
        if self.trusted_hash != self.declaration_hash:
            return False
        if self.trusted_content_hash is not None:
            if self.trusted_content_hash != content_hash:
                return False
            if self.legacy_path is not None:
                # A modern approval also pins the baseline for legacy siblings.
                migrate_legacy_trust(self.legacy_path, content_hash)
            return True
        if self.legacy_path is not None:
            return migrate_legacy_trust(self.legacy_path, content_hash) == content_hash
        return False

    def verify_sync(self, *, cancel_check: Callable[[], bool] | None = None) -> None:
        content_hash = plugin_content_hash(self.root, cancel_check=cancel_check)
        if cancel_check is not None and cancel_check():
            raise InterruptedError("plugin hook trust verification cancelled")
        if not self.matches_hash(content_hash):
            raise PermissionError("plugin contents changed; hook approval required")

    async def verify(
        self,
        *,
        timeout: float | None = None,
        cancel_event: asyncio.Event | None = None,
    ) -> None:
        """Verify fresh plugin bundle contents inside the caller's timeout & cancel budget."""
        if cancel_event is not None and cancel_event.is_set():
            raise InterruptedError("plugin hook trust verification cancelled")
        stop_flag = threading.Event()

        def _is_cancelled() -> bool:
            return stop_flag.is_set() or (cancel_event is not None and cancel_event.is_set())

        worker = asyncio.create_task(
            asyncio.to_thread(self.verify_sync, cancel_check=_is_cancelled)
        )
        cancel_waiter: asyncio.Task[bool] | None = (
            asyncio.create_task(cancel_event.wait()) if cancel_event is not None else None
        )
        try:
            waiters: set[asyncio.Task[Any]] = {worker}
            if cancel_waiter is not None:
                waiters.add(cancel_waiter)
            done, _ = await asyncio.wait(
                waiters,
                timeout=max(0.0, float(timeout)) if timeout is not None else None,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if worker in done:
                worker.result()
                return
            stop_flag.set()
            if cancel_waiter is not None and cancel_waiter in done:
                raise InterruptedError("plugin hook trust verification cancelled")
            raise asyncio.TimeoutError("hook trust verification timed out")
        except BaseException:
            stop_flag.set()
            raise
        finally:
            stop_flag.set()
            if cancel_waiter is not None and not cancel_waiter.done():
                cancel_waiter.cancel()
                await asyncio.gather(cancel_waiter, return_exceptions=True)
            if not worker.done():
                worker.add_done_callback(lambda t: t.exception() if not t.cancelled() else None)
