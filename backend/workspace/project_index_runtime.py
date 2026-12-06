from __future__ import annotations

import asyncio
import os
import threading
import uuid
from copy import copy
from collections.abc import Callable
from typing import TYPE_CHECKING
from dataclasses import dataclass, field
from pathlib import Path

from .models import WorkspaceProjectIndexResponse
from .project_index import CachedProjectIndexFile, ProjectIndexScanCancelled, build_project_index
from .service import WorkspaceService

if TYPE_CHECKING:
    from backend.sandbox import SandboxPolicy


@dataclass
class _Scan:
    task: asyncio.Task[WorkspaceProjectIndexResponse]
    stop: threading.Event
    include_dependencies: bool
    include_dependency_paths: bool
    revision: int
    base_revision: int
    cached_files: dict[str, CachedProjectIndexFile]
    readers: set[asyncio.Task] = field(default_factory=set)
    cancel_async: bool = False


@dataclass
class _WorkspaceIndex:
    root: Path
    owners: int = 0
    readers: int = 0
    revision: int = 0
    files: dict[str, CachedProjectIndexFile] = field(default_factory=dict)
    dirty: set[str] = field(default_factory=set)
    scan: _Scan | None = None
    dependency_paths: tuple[str, ...] = ()
    complete: bool = False
    generation: int = 0
    instance_id: str = field(default_factory=lambda: uuid.uuid4().hex)
    listeners: set[Callable[[str, int], None]] = field(default_factory=set)
    parent: _WorkspaceIndex | None = field(default=None, repr=False)
    scopes: dict[tuple, _WorkspaceIndex] = field(default_factory=dict, repr=False)


def _root_key(root: Path) -> str:
    return os.path.normcase(str(root))


def _is_dependency(path: str) -> bool:
    return any(part.casefold() == "node_modules" for part in path.split("/"))


class ProjectIndexRuntime:
    """One cancellable scan and content snapshot per mounted workspace."""

    def __init__(self) -> None:
        self._workspaces: dict[str, _WorkspaceIndex] = {}
        self._remote_inflight: dict[tuple, asyncio.Task[WorkspaceProjectIndexResponse]] = {}
        # Watcher callbacks and synchronous editor/tool writes share this
        # metadata with HTTP consumers. Disk reads never hold the lock.
        self._lock = threading.RLock()

    def retain_workspace(self, root: Path) -> None:
        with self._lock:
            entry = self._workspaces.setdefault(_root_key(root), _WorkspaceIndex(root))
            entry.owners += 1

    def release_workspace(self, root: Path) -> None:
        with self._lock:
            entry = self._workspaces.get(_root_key(root))
            if entry is None:
                return
            entry.owners = max(0, entry.owners - 1)
            self._forget_idle(entry)

    def _forget_idle(self, entry: _WorkspaceIndex) -> None:
        mounted = entry.parent or entry
        if mounted.owners == 0:
            mounted.scopes = {key: scope for key, scope in mounted.scopes.items()
                if scope.readers or scope.scan is not None}
        if mounted.owners == 0 and mounted.readers == 0 and mounted.scan is None and not mounted.scopes:
            self._workspaces.pop(_root_key(mounted.root), None)

    def _entries(self):
        for mounted in self._workspaces.values():
            yield mounted
            yield from mounted.scopes.values()

    def subscribe_invalidation(self, root: Path, listener: Callable[[str, int], None]) -> Callable[[], None]:
        with self._lock:
            entry = self._workspaces.setdefault(_root_key(root), _WorkspaceIndex(root))
            entry.listeners.add(listener)

        def unsubscribe() -> None:
            with self._lock:
                entry.listeners.discard(listener)
                self._forget_idle(entry)

        return unsubscribe

    @staticmethod
    def _notify_invalidated(entry: _WorkspaceIndex) -> None:
        # Subscribers enqueue onto their mounted owner loop while this lock
        # prevents an unmount from closing the loop before enqueue completes.
        for listener in tuple(entry.listeners):
            listener(entry.instance_id, entry.revision)

    def invalidate_path(self, root: Path, path: Path) -> None:
        with self._lock:
            mounted = self._workspaces.get(_root_key(root))
            if mounted is not None:
                if not path.is_relative_to(root):
                    return
                relative = path.relative_to(root).as_posix()
                for entry in (mounted, *mounted.scopes.values()):
                    entry.revision += 1
                    entry.dirty.add(relative)
                    if _is_dependency(relative):
                        self._notify_invalidated(entry)

    def invalidate_paths(self, paths: tuple[Path, ...]) -> None:
        with self._lock:
            for entry in self._entries():
                changed = [path.relative_to(entry.root).as_posix() for path in paths if path.is_relative_to(entry.root)]
                if changed:
                    entry.revision += 1
                    entry.dirty.update(changed)
                    if any(_is_dependency(path) for path in changed):
                        self._notify_invalidated(entry)

    def invalidate_all(self, root: Path | None = None, *, mutation_policy: SandboxPolicy | None = None) -> None:
        authority = mutation_policy.resolve() if mutation_policy is not None else None
        with self._lock:
            for entry in self._entries():
                if authority is not None and not authority.full_disk_write:
                    writable = authority.writable_roots
                    if not any(grant.is_path_writable(entry.root) or
                            (grant.root.is_relative_to(entry.root) and grant.is_path_writable(grant.root))
                            for grant in writable):
                        continue
                    dirty = {path for path in entry.files if authority.resolve_access(entry.root / path).can_write}
                elif authority is not None or root is None:
                    dirty = set(entry.files)
                else:
                    if not (entry.root.is_relative_to(root) or root.is_relative_to(entry.root)):
                        continue
                    dirty = {path for path in entry.files if (entry.root / path).is_relative_to(root)}
                entry.revision += 1
                entry.complete = False
                entry.dirty.update(dirty)
                self._notify_invalidated(entry)

    async def _scan(self, entry: _WorkspaceIndex, service: WorkspaceService,
                    include_dependencies: bool, include_dependency_paths: bool, stop: threading.Event,
                    revision: int, cached: dict[str, CachedProjectIndexFile], dirty: frozenset[str],
                    incremental: bool, dependency_paths: tuple[str, ...], base_revision: int) -> WorkspaceProjectIndexResponse:
        updated: dict[str, CachedProjectIndexFile] = {}
        try:
            from .executor_editor import ExecutorEditorService

            options = dict(include_dependencies=include_dependencies, include_dependency_paths=include_dependency_paths,
                cached_files=cached, updated_files=updated, dirty_paths=dirty,
                incremental=incremental, dependency_paths=dependency_paths)
            if isinstance(service, ExecutorEditorService):
                # The shared scan owns its lease even when its first HTTP reader
                # disconnects while another reader is still waiting for it.
                scanner = copy(service)
                scanner.lease = service.lease.clone()
                async with scanner:
                    result = await scanner.project_index(**options)
            else:
                result = await asyncio.to_thread(build_project_index, service, stop=stop, **options)
            with self._lock:
                if entry.revision == revision:
                    entry.generation = base_revision + 1
                    result = result.model_copy(update={"revision": entry.generation, "index_instance_id": entry.instance_id})
                    if include_dependencies:
                        entry.files = updated
                        consumed_dirty = dirty
                    else:
                        entry.files = {**{path: file for path, file in entry.files.items() if _is_dependency(path)}, **updated}
                        # Keep unconsumed dependency dirty paths intact so the next
                        # include_dependencies=True scan refreshes updated node_modules.
                        consumed_dirty = frozenset(path for path in dirty if not _is_dependency(path))
                    if result.dependency_paths is not None:
                        entry.dependency_paths = tuple(result.dependency_paths)
                    entry.complete = result.complete
                    entry.dirty.difference_update(consumed_dirty)
            return result
        except ProjectIndexScanCancelled:
            raise asyncio.CancelledError() from None
        finally:
            with self._lock:
                entry.scan = None
                self._forget_idle(entry)

    async def read(self, service: WorkspaceService, *, include_dependencies: bool = False, include_dependency_paths: bool = False, previous_revision: int | None = None, previous_instance_id: str | None = None) -> WorkspaceProjectIndexResponse:
        from .executor_editor import ExecutorEditorService

        executor = isinstance(service, ExecutorEditorService)
        if executor and service.context.turn_environment.is_remote:
            # Source exposes no filesystem watch subscription, so remote scans
            # are not cached across calls, but concurrent in-flight scans for
            # the same remote workspace/options coalesce via single-flight dedup.
            remote_key = (
                service.environment,
                service.scope,
                service.cwd,
                bool(include_dependencies),
                bool(include_dependency_paths),
            )
            with self._lock:
                inflight = self._remote_inflight.get(remote_key)
                if inflight is None or inflight.done():
                    async def _run_remote() -> WorkspaceProjectIndexResponse:
                        scanner = copy(service)
                        scanner.lease = service.lease.clone()
                        try:
                            async with scanner:
                                return await scanner.project_index(
                                    include_dependencies=include_dependencies,
                                    include_dependency_paths=include_dependency_paths,
                                )
                        finally:
                            with self._lock:
                                if self._remote_inflight.get(remote_key) is task_ref:
                                    self._remote_inflight.pop(remote_key, None)

                    task_ref = asyncio.create_task(_run_remote())
                    self._remote_inflight[remote_key] = task_ref
                    inflight = task_ref
            return await asyncio.shield(inflight)
        root = service.cwd.to_local_path() if executor else service.workspace_root_path()
        reader = asyncio.current_task()
        with self._lock:
            mounted = self._workspaces.setdefault(_root_key(root), _WorkspaceIndex(root))
            if executor:
                key = (service.environment, service.scope, service.cwd)
                # Authority changes retire inactive snapshots. An admitted scan
                # keeps its original view until all of its readers release it.
                mounted.scopes = {scope_key: scope for scope_key, scope in mounted.scopes.items()
                    if scope_key == key or scope.readers or scope.scan is not None}
                entry = mounted.scopes.setdefault(key, _WorkspaceIndex(root, parent=mounted))
            else:
                entry = mounted
            entry.readers += 1
            required_revision = entry.revision
        try:
            while True:
                with self._lock:
                    scan = entry.scan
                    if scan is None:
                        stop = threading.Event()
                        cached = entry.files.copy()
                        relevant_dirty = (
                            frozenset(entry.dirty)
                            if include_dependencies
                            else frozenset(path for path in entry.dirty if not _is_dependency(path))
                        )
                        task = asyncio.create_task(self._scan(entry, service, include_dependencies, include_dependency_paths, stop,
                            entry.revision, cached, relevant_dirty,
                            entry.complete and bool(relevant_dirty) and not include_dependency_paths and all(path in entry.files and not path.endswith(".gitignore")
                                for path in relevant_dirty) and (not include_dependencies or all(path in entry.files for path in entry.dependency_paths)),
                            entry.dependency_paths, entry.generation))
                        scan = _Scan(task, stop, include_dependencies, include_dependency_paths, entry.revision, entry.generation, cached,
                            cancel_async=executor)
                        entry.scan = scan
                    scan.readers.add(reader)
                try:
                    result = await asyncio.shield(scan.task)
                except asyncio.CancelledError:
                    # A new reader can arrive while the previous last reader
                    # is draining cancellation. It starts after that scan exits.
                    if scan.stop.is_set() and scan.task.cancelled() and not reader.cancelling():
                        continue
                    raise
                finally:
                    with self._lock:
                        scan.readers.discard(reader)
                        stop_scan = not scan.readers and not scan.task.done()
                        if stop_scan:
                            already_stopping = scan.stop.is_set()
                            scan.stop.set()
                            if scan.cancel_async and not already_stopping:
                                scan.task.cancel()
                    if stop_scan:
                        # Cancellation is not complete until the bounded file
                        # workers observe it and their thread actually exits.
                        # Never let a scan exception overwrite the caller's own
                        # cancellation or return path inside finally.
                        while not scan.task.done():
                            try:
                                await asyncio.shield(scan.task)
                            except BaseException:
                                if not scan.task.done():
                                    continue
                                break
                    with self._lock:
                        # A task cancelled before its first step never enters
                        # _scan's finally block. Retire that exact scan here too.
                        if scan.task.done() and entry.scan is scan:
                            entry.scan = None
                if (scan.revision < required_revision or (include_dependencies and not scan.include_dependencies)
                    or (include_dependency_paths and not (scan.include_dependencies or scan.include_dependency_paths))):
                    continue
                if (previous_instance_id == entry.instance_id and previous_revision == scan.base_revision
                        and result.revision is not None and result.complete
                        and not include_dependencies and not include_dependency_paths):
                    source_files = [file for file in result.files if not _is_dependency(file.path)]
                    present = {file.path for file in source_files}
                    changed = [file for file in source_files if scan.cached_files.get(file.path) is None
                        or scan.cached_files[file.path].file != file]
                    removed = sorted(path for path in scan.cached_files if not _is_dependency(path) and path not in present)
                    result = result.model_copy(update={"files": changed, "removed_paths": removed, "base_revision": scan.base_revision})
                elif not include_dependencies and scan.include_dependencies:
                    files = [file for file in result.files if not _is_dependency(file.path)]
                    issues = [issue for issue in result.issues if not _is_dependency(issue.path)]
                    result = result.model_copy(update={"files": files, "issues": issues, "complete": not issues})
                if executor:
                    identity = {"session_id": service.context.session_id, "conversation_id": service.context.conversation_id}
                    result = result.model_copy(update={**identity,
                        "files": [file.model_copy(update=identity) for file in result.files]})
                return result
        finally:
            with self._lock:
                entry.readers -= 1
                self._forget_idle(entry)

    async def shutdown(self) -> None:
        with self._lock:
            scans = [entry.scan for entry in self._entries() if entry.scan is not None]
            for scan in scans:
                for reader in scan.readers:
                    reader.cancel()
                scan.stop.set()
                if scan.cancel_async:
                    scan.task.cancel()
        results = await asyncio.gather(*(scan.task for scan in scans), return_exceptions=True)
        with self._lock:
            for entry in list(self._entries()):
                entry.files.clear()
                entry.dirty.clear()
                self._forget_idle(entry)
        errors = [result for result in results if isinstance(result, Exception)]
        if errors:
            raise ExceptionGroup("Workspace project scan shutdown failed", errors)


project_index_runtime = ProjectIndexRuntime()
