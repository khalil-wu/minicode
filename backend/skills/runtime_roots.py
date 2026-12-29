"""App-server-owned, replaceable Source skill roots and their live watcher."""
from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Iterable
import contextlib
from pathlib import Path
import threading

from watchdog.events import FileSystemEventHandler
from watchdog.observers import Observer


class RuntimeSkillRoots:
    def __init__(self, on_changed: Callable[[], Awaitable[None]], *, throttle_seconds: float = 10):
        self.roots: tuple[Path, ...] = ()
        self._owner_watched_roots: dict[str, tuple[Path, ...]] = {}
        self._owner_covered_parents: dict[str, Path] = {}
        self._scheduled_paths: tuple[Path, ...] = ()
        self._watches: dict[Path, object] = {}
        self._parent_watches: dict[Path, object] = {}
        self.revision = 0
        self._on_changed = on_changed
        self._throttle_seconds = throttle_seconds
        self._observer = None
        self._pending: asyncio.Task | None = None
        self._dirty = False
        self._next_allowed = 0.0
        self._loop = asyncio.get_running_loop()
        self._loop_thread_id = threading.get_ident()
        self._closed = False

    @staticmethod
    def _normalize_path(path: Path | str) -> Path:
        return Path(path).expanduser().resolve(strict=False)

    def _all_watched_roots(self) -> tuple[Path, ...]:
        combined: list[Path] = []
        seen: set[Path] = set()
        for root in (*self.roots, *(path for group in self._owner_watched_roots.values() for path in group)):
            if root not in seen:
                seen.add(root)
                combined.append(root)
        return tuple(combined)

    @staticmethod
    def _path_matches_roots(
        path: Path,
        roots: tuple[Path, ...],
        *,
        is_directory: bool = False,
        event_type: str = "",
    ) -> bool:
        for root in roots:
            if path == root or path.is_relative_to(root):
                return True
            # Structural ancestor changes (e.g. removing/renaming `.agents`) invalidate
            # missing or removed skill roots; ignore noisy parent-dir `modified` events.
            if is_directory and event_type != "modified" and root.is_relative_to(path):
                return True
        return False

    def _desired_schedule_paths(self) -> tuple[Path, ...]:
        scheduled: list[Path] = []
        seen: set[Path] = set()

        def existing_dir(target: Path) -> Path:
            path = target
            while not path.is_dir() and path.parent != path:
                path = path.parent
            return path

        for root in self.roots:
            path = existing_dir(root)
            if path.is_dir() and path not in seen:
                seen.add(path)
                scheduled.append(path)

        for owner_id, group in self._owner_watched_roots.items():
            covered = self._owner_covered_parents.get(owner_id)
            for root in group:
                path = existing_dir(root)
                # Avoid double-scheduling the same workspace root on macOS FSEvents
                # when WorkspaceFileWatcher already watches it recursively.
                if covered is not None and path == covered:
                    continue
                if path.is_dir() and path not in seen:
                    seen.add(path)
                    scheduled.append(path)
        return tuple(scheduled)

    def _is_watch_alive(self, watch) -> bool:
        observer = self._observer
        if observer is None or watch is None or not observer.is_alive():
            return False
        emitter_map = getattr(observer, "_emitter_for_watch", None)
        if not isinstance(emitter_map, dict):
            return True
        emitter = emitter_map.get(watch)
        if emitter is None or not emitter.is_alive():
            return False
        stopped_event = getattr(emitter, "stopped_event", None)
        if stopped_event is not None and stopped_event.is_set():
            return False
        return True

    def _on_watch_event(self, invalidated_paths: Iterable[Path] = ()) -> None:
        if self._closed or not self._all_watched_roots():
            return
        self._rebuild_observer(invalidated_paths=invalidated_paths)
        self._changed()

    def _rebuild_observer(self, *, force: bool = False, invalidated_paths: Iterable[Path] = ()) -> None:
        if self._closed:
            return
        targets = self._desired_schedule_paths()
        if not targets:
            if self._observer is not None:
                self._observer.unschedule_all()
            self._watches.clear()
            self._parent_watches.clear()
            self._scheduled_paths = ()
            return

        invalidated = set(invalidated_paths)
        desired_set = set(targets)
        keep: dict[Path, object] = {}
        stale_watches: list[object] = []
        dead_same_path_watches: list[object] = []
        for path, watch in self._watches.items():
            if path not in desired_set:
                stale_watches.append(watch)
            elif force or path in invalidated or not path.is_dir() or not self._is_watch_alive(watch):
                dead_same_path_watches.append(watch)
            else:
                keep[path] = watch

        to_schedule = [path for path in targets if path not in keep]
        if not force and not stale_watches and not dead_same_path_watches and not to_schedule and targets == self._scheduled_paths:
            return

        if self._observer is None:
            self._observer = Observer()
        owner = self

        class Handler(FileSystemEventHandler):
            def on_any_event(self, event):
                if event.event_type not in {"modified", "created", "deleted", "moved"}:
                    return
                paths = [owner._normalize_path(event.src_path)]
                if event.event_type == "moved":
                    paths.append(owner._normalize_path(event.dest_path))
                watched_roots = owner._all_watched_roots()
                is_dir = bool(getattr(event, "is_directory", False))
                matches = any(
                    owner._path_matches_roots(path, watched_roots, is_directory=is_dir, event_type=event.event_type)
                    for path in paths
                )
                src_path = paths[0]
                root_invalidated = (
                    event.event_type in {"deleted", "moved"}
                    and any(src_path == scheduled or scheduled.is_relative_to(src_path) for scheduled in owner._scheduled_paths)
                )
                if matches or root_invalidated:
                    invalidation = (src_path,) if root_invalidated else ()
                    owner._loop.call_soon_threadsafe(owner._on_watch_event, invalidation)

        if force and stale_watches and not keep:
            self._observer.unschedule_all()
            stale_watches.clear()
            dead_same_path_watches.clear()
            self._parent_watches.clear()

        for watch in dead_same_path_watches:
            with contextlib.suppress(KeyError, RuntimeError):
                self._observer.unschedule(watch)

        for path in to_schedule:
            try:
                keep[path] = self._observer.schedule(Handler(), str(path), recursive=True)
            except OSError:
                fallback = path.parent
                while not fallback.is_dir() and fallback.parent != fallback:
                    fallback = fallback.parent
                if fallback.is_dir() and fallback not in keep:
                    keep[fallback] = self._observer.schedule(Handler(), str(fallback), recursive=True)

        desired_parents = {
            path.parent
            for path in keep
            if path.parent != path and path.parent not in keep and path.parent.is_dir()
        }
        next_parent_watches: dict[Path, object] = {}
        for parent_path, watch in self._parent_watches.items():
            if parent_path in desired_parents and self._is_watch_alive(watch):
                next_parent_watches[parent_path] = watch
            else:
                with contextlib.suppress(KeyError, RuntimeError):
                    self._observer.unschedule(watch)
        for parent_path in desired_parents:
            if parent_path not in next_parent_watches:
                with contextlib.suppress(OSError):
                    next_parent_watches[parent_path] = self._observer.schedule(Handler(), str(parent_path), recursive=False)

        if not self._observer.is_alive():
            self._observer.start()

        for watch in stale_watches:
            with contextlib.suppress(KeyError, RuntimeError):
                self._observer.unschedule(watch)

        self._watches = keep
        self._parent_watches = next_parent_watches
        self._scheduled_paths = tuple(path for path in targets if path in keep)

    def set_watched_roots(
        self,
        owner_id: str,
        values: Iterable[Path | str],
        *,
        covered_by_workspace_watcher: Path | str | None = None,
    ) -> None:
        """Register or replace passive project skill watch roots without altering extraRoots."""
        if self._closed:
            return
        normalized = tuple(dict.fromkeys(self._normalize_path(value) for value in values))
        covered = (
            self._normalize_path(covered_by_workspace_watcher)
            if covered_by_workspace_watcher is not None and normalized
            else None
        )
        previous = self._owner_watched_roots.get(owner_id, ())
        previous_covered = self._owner_covered_parents.get(owner_id)
        if previous == normalized and previous_covered == covered:
            return
        if normalized:
            self._owner_watched_roots[owner_id] = normalized
            if covered is not None:
                self._owner_covered_parents[owner_id] = covered
            else:
                self._owner_covered_parents.pop(owner_id, None)
        else:
            self._owner_watched_roots.pop(owner_id, None)
            self._owner_covered_parents.pop(owner_id, None)
        self._rebuild_observer()

    def clear_watched_roots(self, owner_id: str) -> None:
        """Unregister watched project skill roots for a session or workspace lifecycle."""
        removed_roots = self._owner_watched_roots.pop(owner_id, None) is not None
        removed_covered = self._owner_covered_parents.pop(owner_id, None) is not None
        if removed_roots or removed_covered:
            self._rebuild_observer()
            if not self._all_watched_roots():
                self._dirty = False
                if self._pending is not None and not self._pending.done():
                    self._pending.cancel()
                self._pending = None

    def notify_watched_path_changed(
        self,
        path: Path | str,
        *,
        owner_id: str | None = None,
        is_directory: bool | None = None,
        event_type: str = "",
    ) -> bool:
        """Invalidate skills catalog when a workspace file event hits a watched skill root."""
        if self._closed:
            return False
        roots = self._owner_watched_roots.get(owner_id, ()) if owner_id is not None else self._all_watched_roots()
        if not roots:
            return False
        normalized = self._normalize_path(path)
        resolved_is_dir = (
            normalized.is_dir() or (event_type in {"deleted", "moved"} and not normalized.exists())
            if is_directory is None
            else is_directory
        )
        if not self._path_matches_roots(normalized, roots, is_directory=resolved_is_dir, event_type=event_type):
            return False
        invalidation = (normalized,) if event_type in {"deleted", "moved"} else ()
        if threading.get_ident() == self._loop_thread_id:
            self._on_watch_event(invalidation)
        else:
            self._loop.call_soon_threadsafe(self._on_watch_event, invalidation)
        return True

    async def set_extra_roots(self, values: list[str]) -> None:
        if not isinstance(values, list) or any(not isinstance(value, str) or not Path(value).is_absolute() for value in values):
            raise ValueError("extraRoots must be an array of absolute paths")
        self.roots = tuple(dict.fromkeys(self._normalize_path(value) for value in values))
        if self._pending is not None and not self._pending.done():
            self._pending.cancel()
        self._pending = None
        self._dirty = False
        self._rebuild_observer(force=True)
        self.revision += 1
        await self._on_changed()

    def _changed(self):
        if self._closed:
            return
        self._dirty = True
        if self._pending is not None and not self._pending.done():
            return

        async def notify():
            while self._dirty:
                while (delay := self._next_allowed - self._loop.time()) > 0:
                    await asyncio.sleep(delay)
                self._dirty = False
                self.revision += 1
                self._next_allowed = self._loop.time() + self._throttle_seconds
                await self._on_changed()

        self._pending = asyncio.create_task(notify(), name="skills-extra-roots-changed")

    async def aclose(self):
        self._closed = True
        self._dirty = False
        self._owner_watched_roots.clear()
        self._owner_covered_parents.clear()
        self._watches.clear()
        self._parent_watches.clear()
        self._scheduled_paths = ()
        if self._pending is not None:
            self._pending.cancel()
        if self._observer is not None:
            self._observer.stop()
            await asyncio.to_thread(self._observer.join)
        if self._pending is not None:
            try:
                await self._pending
            except asyncio.CancelledError:
                pass
