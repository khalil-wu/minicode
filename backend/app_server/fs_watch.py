"""Connection-owned filesystem watches. See NOTICE.source-fs-watch."""
from __future__ import annotations

import asyncio
import logging
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

from .protocol import INVALID_REQUEST, JsonRpcError, JsonRpcSession

if TYPE_CHECKING:
    from backend.workspace.file_watcher import WorkspaceFileWatcher

logger = logging.getLogger(__name__)


def _string(params: dict[str, Any], field_name: str) -> str:
    if field_name not in params:
        raise JsonRpcError(INVALID_REQUEST, f"Invalid request: missing field `{field_name}`")
    value = params[field_name]
    if isinstance(value, str):
        return value
    if value is None:
        kind = "null"
    elif isinstance(value, bool):
        kind = f"boolean `{str(value).lower()}`"
    elif isinstance(value, (int, float)):
        kind = f"{'integer' if isinstance(value, int) else 'floating point'} `{value}`"
    else:
        kind = "map" if isinstance(value, dict) else "sequence"
    expected = "path string" if field_name == "path" else "a string"
    raise JsonRpcError(INVALID_REQUEST, f"Invalid request: invalid type: {kind}, expected {expected}")


def _watch_root(matched: Path) -> Path:
    # Watch a file via its parent so atomic replacement keeps working. A
    # missing path starts at the closest existing directory, never recursively.
    root = matched
    while not root.is_dir():
        if root == root.parent:
            raise FileNotFoundError(str(matched))
        root = root.parent
    return root


@dataclass(eq=False)
class _Subscription:
    session: JsonRpcSession
    watch_id: str
    requested: Path
    matched: Path
    root: Path
    exists: bool
    pending: set[str] = field(default_factory=set)
    delivery: asyncio.Task[None] | None = None

    def enqueue(self, path: Path) -> None:
        self.pending.add(str(path))
        if self.delivery is None or self.delivery.done():
            self.delivery = asyncio.create_task(self._deliver())

    async def _deliver(self) -> None:
        while self.pending:
            # The first change starts a fixed window, even during long writes.
            await asyncio.sleep(0.2)
            batch = sorted(self.pending)
            self.pending.clear()
            try:
                await self.session.notify("fs/changed", {"watchId": self.watch_id, "changedPaths": batch})
            except Exception:
                logger.debug("Failed to notify fs watcher %s", self.watch_id, exc_info=True)


@dataclass
class _Directory:
    watcher: WorkspaceFileWatcher
    subscribers: set[_Subscription] = field(default_factory=set)


class FsWatchManager:
    """Share one non-recursive watchdog registration per actual directory."""

    def __init__(self) -> None:
        self._entries: dict[tuple[JsonRpcSession, str], _Subscription] = {}
        self._directories: dict[Path, _Directory] = {}

    def __len__(self) -> int:
        return len(self._entries)

    def watch(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, str]:
        watch_id = _string(params, "watchId")
        raw = _string(params, "path")
        if not Path(raw).is_absolute():
            raise JsonRpcError(INVALID_REQUEST, "Invalid request: AbsolutePathBuf deserialized without a base path")
        if "\x00" in raw:
            raise JsonRpcError(INVALID_REQUEST, "Invalid request: path must not contain null bytes")
        key = (session, watch_id)
        if key in self._entries:
            raise JsonRpcError(INVALID_REQUEST, f"watchId already exists: {watch_id}")
        requested = Path(os.path.normpath(raw))
        matched = requested.resolve(strict=False)
        entry = _Subscription(session, watch_id, requested, matched, _watch_root(matched), matched.exists())
        self._attach(entry, entry.root)
        self._entries[key] = entry
        try:
            self._refresh(entry)
        except Exception:
            self._remove(key)
            raise
        return {"path": str(requested)}

    def _attach(self, entry: _Subscription, root: Path) -> None:
        from backend.workspace.file_watcher import WorkspaceFileWatcher

        directory = self._directories.get(root)
        if directory is None:
            watcher = WorkspaceFileWatcher(
                workspace_root=root,
                on_change=lambda path, event: self._changed(root, path, event),
                stability_threshold=0,
                recursive=False,
                use_default_ignores=False,
                invalidate_workspace_caches=False,
            )
            watcher.start()
            directory = self._directories[root] = _Directory(watcher)
        directory.subscribers.add(entry)

    def _detach(self, entry: _Subscription) -> None:
        directory = self._directories[entry.root]
        directory.subscribers.remove(entry)
        if not directory.subscribers:
            del self._directories[entry.root]
            try:
                directory.watcher.stop()
            except Exception:
                logger.debug("Error stopping fs watcher for %s", entry.root, exc_info=True)

    def _refresh(self, entry: _Subscription) -> None:
        # A missing path can appear while watchdog installs its first or next
        # non-recursive watch. Recheck after each move, bounded by the distinct
        # ancestors so competing creates/removes cannot spin the event loop.
        visited: set[Path] = set()
        while entry.root not in visited:
            visited.add(entry.root)
            exists = entry.matched.exists()
            if exists != entry.exists:
                entry.enqueue(entry.requested)
                entry.exists = exists
            next_root = _watch_root(entry.matched)
            if next_root == entry.root:
                return
            self._attach(entry, next_root)
            self._detach(entry)
            entry.root = next_root

    def _changed(self, root: Path, path: Path, event: str) -> None:
        directory = self._directories.get(root)
        if directory is None:
            return
        # Parent modifications may be the only signal for a missing path.
        # Do not report watchdog's synthetic parent as an extra changed path.
        parent_change = event == "modified" and path.is_dir()
        for entry in tuple(directory.subscribers):
            matched = entry.matched
            if path == matched or path == entry.requested:
                if not parent_change:
                    entry.enqueue(entry.requested)
            elif path.parent == matched or path.parent == entry.requested:
                if not parent_change:
                    entry.enqueue(entry.requested / path.name)
                continue
            elif not (matched.is_relative_to(path) or entry.requested.is_relative_to(path)):
                continue
            self._refresh(entry)

    def _remove(self, key: tuple[JsonRpcSession, str]) -> asyncio.Task[None] | None:
        entry = self._entries.pop(key, None)
        if entry is None:
            return None
        if entry.delivery is not None:
            entry.delivery.cancel()
        self._detach(entry)
        return entry.delivery

    async def unwatch(self, params: dict[str, Any], session: JsonRpcSession) -> None:
        delivery = self._remove((session, _string(params, "watchId")))
        if delivery is not None:
            await asyncio.gather(delivery, return_exceptions=True)

    def close(self, session: JsonRpcSession | None = None) -> None:
        for key in list(self._entries):
            if session is None or key[0] is session:
                self._remove(key)
