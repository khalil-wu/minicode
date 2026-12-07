"""Runtime-only Git discovery for the registered local project source folders."""
from __future__ import annotations

import logging
import os
import re
import threading
import time
from collections import OrderedDict
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from backend.diff.git_integration import is_not_git_repository
from backend.services.workspace_api_service import run_ui_git_metadata

logger = logging.getLogger(__name__)
_URI_SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
_WINDOWS_DRIVE = re.compile(r"^[A-Za-z]:[\\/]")


def is_local_project_git_path(value: str) -> bool:
    return bool(isinstance(value, str) and value.strip() and "\0" not in value
                and (not _URI_SCHEME.match(value) or _WINDOWS_DRIVE.match(value))
                and Path(value).is_absolute())


@dataclass(frozen=True)
class _ProbeResult:
    origin: dict[str, Any] | None = None
    unavailable: bool = False


@dataclass
class _CachedProbe:
    future: Future[_ProbeResult]
    fetched_at: float = 0


class ProjectGitInventoryService:
    """Short-lived root metadata with shared probes and bounded Git workers.

    The requested directory remains the origin's identity. A checkout root or
    common Git directory never expands which registered folders were probed.
    """

    def __init__(self, *, stale_seconds: float = 5, unavailable_seconds: float = 1,
                 max_roots: int = 1024, max_workers: int = 4, max_pending: int = 64):
        self._stale_seconds = stale_seconds
        self._unavailable_seconds = unavailable_seconds
        self._max_roots = max_roots
        self._lock = threading.Lock()
        self._cache: OrderedDict[str, _CachedProbe] = OrderedDict()
        self._executor = ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="project-git")
        self._capacity = threading.BoundedSemaphore(max_pending)

    def invalidate(self) -> None:
        with self._lock:
            self._cache.clear()

    def close(self) -> None:
        self._executor.shutdown(wait=True)

    def _cached(self, key: str, force_refresh: bool) -> _CachedProbe | None:
        entry = self._cache.get(key)
        if entry is None:
            return None
        if not entry.future.done():
            return entry
        ttl = self._unavailable_seconds if entry.future.result().unavailable else self._stale_seconds
        return entry if not force_refresh and time.monotonic() - entry.fetched_at < ttl else None

    def _future(self, directory: str, force_refresh: bool) -> Future[_ProbeResult]:
        key = os.path.normcase(os.path.normpath(directory))
        with self._lock:
            entry = self._cached(key, force_refresh)
            if entry is not None:
                self._cache.move_to_end(key)
                return entry.future
        self._capacity.acquire()
        with self._lock:
            entry = self._cached(key, force_refresh)
            if entry is not None:
                self._capacity.release()
                self._cache.move_to_end(key)
                return entry.future
            entry = _CachedProbe(Future())
            self._cache[key] = entry
            self._cache.move_to_end(key)
            while len(self._cache) > self._max_roots:
                self._cache.popitem(last=False)
        try:
            self._executor.submit(self._finish_probe, directory, entry)
        except BaseException:
            self._capacity.release()
            with self._lock:
                if self._cache.get(key) is entry:
                    self._cache.pop(key)
            entry.future.set_result(_ProbeResult(unavailable=True))
            raise
        return entry.future

    def _finish_probe(self, directory: str, entry: _CachedProbe) -> None:
        try:
            result = self._probe(directory)
        except Exception:
            logger.debug("Project Git metadata is unavailable for %s", directory, exc_info=True)
            result = _ProbeResult(unavailable=True)
        try:
            with self._lock:
                entry.fetched_at = time.monotonic()
                entry.future.set_result(result)
        finally:
            self._capacity.release()

    def _probe(self, directory: str) -> _ProbeResult:
        root = Path(directory)
        result = run_ui_git_metadata(root, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir")
        if is_not_git_repository(result.returncode, result.stderr):
            return _ProbeResult()
        lines = result.stdout.rstrip("\n").splitlines()
        if (result.returncode == 129 or "unknown option" in result.stderr.lower()
                or (lines and lines[0] == "--path-format=absolute")):
            top = run_ui_git_metadata(root, "rev-parse", "--show-toplevel")
            common = run_ui_git_metadata(root, "rev-parse", "--git-common-dir")
            if is_not_git_repository(top.returncode, top.stderr):
                return _ProbeResult()
            top.check_returncode()
            common.check_returncode()
            lines = [top.stdout.rstrip("\n"), common.stdout.rstrip("\n")]
        else:
            result.check_returncode()
        if len(lines) != 2 or not lines[0] or not lines[1]:
            return _ProbeResult(unavailable=True)
        checkout = Path(lines[0])
        common_dir = Path(lines[1])
        if not checkout.is_absolute():
            return _ProbeResult(unavailable=True)
        if not common_dir.is_absolute():
            common_dir = (root / common_dir).resolve()
        origin_url = None
        try:
            remote = run_ui_git_metadata(root, "config", "--get", "remote.origin.url")
            if remote.returncode == 0:
                origin_url = remote.stdout.rstrip("\n") or None
        except Exception:
            logger.debug("Project Git origin URL is unavailable for %s", directory, exc_info=True)
        return _ProbeResult({"dir": directory, "root": str(checkout), "common_dir": str(common_dir), "origin_url": origin_url})

    def inventory(self, project_path: str, workspace_roots: tuple[str, ...], *, force_refresh: bool = False) -> dict[str, Any]:
        if not all(is_local_project_git_path(path) for path in (project_path, *workspace_roots)):
            raise ValueError("Project Git inventory requires local absolute paths.")
        probes = [(root, self._future(root, force_refresh)) for root in dict.fromkeys(workspace_roots)]
        origins = []
        unavailable = []
        for root, future in probes:
            result = future.result()
            if result.origin is not None:
                # The same cached root may be requested with another spelling.
                origins.append({**result.origin, "dir": root})
            if result.unavailable:
                unavailable.append(root)
        return {"project_path": project_path, "project_kind": "local", "workspace_roots": list(workspace_roots),
                "origins": origins, "unavailable_roots": unavailable}


project_git_inventory = ProjectGitInventoryService()
