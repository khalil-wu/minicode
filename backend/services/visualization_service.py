"""Read an ordinary visualization through its receiving thread's executor."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import UTC, datetime
import ntpath
import posixpath
import re

from fastapi import HTTPException

from backend.async_cleanup import to_thread_cancel_safe
from backend.agent.visualization_roots import local_visualization_directory_uri
from backend.conversations.turn_environment_state import TurnEnvironmentState, turn_environment_params
from backend.conversations.visualization_resources import is_visualization_not_found
from backend.conversations.visualization_state import is_absolute_visualization_path
from backend.environments.filesystem import FILE_CHUNK_SIZE
from backend.environments.manager import LocalEnvironment
from backend.services.workspace_api_service import capture_workspace_execution
from backend.workspace.executor_paths import ExecutorPath


_filename = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*\.html$")
_local_visualization_dir_re = re.compile(
    r"(?:^|/)visualizations/\d{4}/\d{2}/\d{2}/[A-Za-z0-9_.-]+/?$"
)
_file_bytes_limit = 5_000_000
_max_ancestor_depth = 64


class InvalidVisualizationRequest(ValueError):
    def __init__(self):
        super().__init__("Invalid visualization read request")


@dataclass(frozen=True)
class _Root:
    directory: ExecutorPath
    boundary: ExecutorPath


def _local_roots(conversation, attachment) -> tuple[_Root, ...]:
    if not isinstance(attachment.environment, LocalEnvironment):
        return ()
    from backend.config_helpers import STATE_ROOT

    uris = [local_visualization_directory_uri(conversation, STATE_ROOT)]
    if conversation.visualization_directory_uri:
        uris.insert(0, conversation.visualization_directory_uri)
    roots = []
    for uri in dict.fromkeys(uris):
        try:
            directory = ExecutorPath.parse(uri, platform_os=attachment.peer_info.get("platformOs"))
        except ValueError:
            continue
        normalized_uri = directory.uri.rstrip("/")
        if _local_visualization_dir_re.search(normalized_uri) is None:
            continue
        boundary = directory
        # URI producer: <host root>/visualizations/YYYY/MM/DD/<thread id>.
        valid_depth = True
        for _ in range(5):
            parent = boundary.parent
            if parent == boundary:
                valid_depth = False
                break
            boundary = parent
        if not valid_depth or boundary == boundary.parent:
            continue
        roots.append(_Root(directory, boundary))
    return tuple(roots)


async def _canonical_root(filesystem, root: _Root, sandbox) -> _Root:
    boundary = ExecutorPath.parse(await filesystem.canonicalize(root.boundary.uri, sandbox=sandbox),
        platform_os=root.boundary.platform_os)
    return _Root(boundary.joinpath(str(root.directory.relative_to(root.boundary))), boundary)


async def _resolve_root(path: ExecutorPath, roots: tuple[_Root, ...], filesystem, sandbox) -> tuple[ExecutorPath, ExecutorPath]:
    unique = {root.directory.uri: root for root in roots}
    matches = [root for root in unique.values() if path.is_relative_to(root.directory)]
    if matches:
        root = max(matches, key=lambda root: len(root.directory.native))
        canonical = await _canonical_root(filesystem, root, sandbox)
        return canonical.boundary.joinpath(str(path.relative_to(root.boundary))), canonical.boundary
    # evO canonicalizes the actual roots on the owning executor. It never
    # resolves an executor path against the controller's local filesystem.
    queue = list(unique.values())

    async def candidate():
        while queue:
            root = queue.pop(0)
            try:
                canonical = await _canonical_root(filesystem, root, sandbox)
            except asyncio.CancelledError:
                raise
            except Exception as error:
                if is_visualization_not_found(error) or isinstance(error, (PermissionError, OSError)):
                    continue
                # An inaccessible extra writable_root must not abort matching
                # sibling roots; skip it and continue scanning remaining roots.
                continue
            if path.is_relative_to(canonical.directory):
                return path, canonical.boundary
        raise InvalidVisualizationRequest()

    tasks = [asyncio.create_task(candidate()) for _ in range(min(4, len(queue)))]
    try:
        for task in asyncio.as_completed(tasks):
            try:
                return await task
            except InvalidVisualizationRequest:
                continue
        raise InvalidVisualizationRequest()
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def _metadata(filesystem, path: ExecutorPath, boundary: ExecutorPath, sandbox) -> dict:
    if not path.parent.is_relative_to(boundary):
        raise InvalidVisualizationRequest()
    ancestors = []
    current = path.parent
    while True:
        if len(ancestors) >= _max_ancestor_depth:
            raise InvalidVisualizationRequest()
        ancestors.append(current)
        if current == boundary:
            break
        parent = current.parent
        if parent == current:
            raise InvalidVisualizationRequest()
        current = parent
    file, *parents = await asyncio.gather(*(filesystem.get_metadata(item.uri,
        sandbox=sandbox, follow_symlinks=False) for item in (path, *ancestors)))
    if (not file["isFile"] or file["isSymlink"]
            or any(not parent["isDirectory"] or parent["isSymlink"] for parent in parents)):
        raise InvalidVisualizationRequest()
    return file


async def _read_bounded(filesystem, path: ExecutorPath, sandbox) -> bytes | None:
    contents = bytearray()
    async with await filesystem.open(path.uri, sandbox=sandbox) as handle:
        while True:
            data, eof = await handle.read_block(len(contents), min(FILE_CHUNK_SIZE, _file_bytes_limit + 1 - len(contents)))
            contents.extend(data)
            if len(contents) > _file_bytes_limit:
                return None
            if eof:
                return bytes(contents)


async def _fork_file(session, conversation, path, roots, attachment, filesystem, sandbox, assert_current):
    visualization_roots = tuple(_Root(root.boundary.joinpath("visualizations"), root.boundary) for root in roots)
    resolved, boundary = await _resolve_root(path, visualization_roots, filesystem, sandbox)
    visited = set()
    current = conversation
    while current is not None and current.id not in visited:
        visited.add(current.id)
        assert_current()
        created_dt = datetime.fromisoformat(current.created_at)
        if created_dt.tzinfo is None:
            created_dt = created_dt.replace(tzinfo=UTC)
        date = created_dt.astimezone(UTC).strftime("%Y/%m/%d")
        candidate = boundary.joinpath("visualizations/" + date + "/" + current.id + "/" + resolved.name)
        if candidate == resolved:
            assert_current()
            return candidate, boundary
        parent = current.parent_conversation_id if current.fork_id else ""
        current = await to_thread_cancel_safe(session.conversation_repo.get_conversation_summary, parent) if parent else None
    raise InvalidVisualizationRequest()


async def read_visualization(session, *, thread_id: str, path: str, turn_id: str | None,
        environment_id: str | None, assert_current) -> dict | None:
    repository = session.conversation_repo
    with repository.conversation_lifecycle_shared(thread_id):
        assert_current()
        conversation = await to_thread_cancel_safe(repository.get_conversation_summary, thread_id)
        if conversation is None:
            raise HTTPException(404, "The source visualization thread does not exist")
        async with capture_workspace_execution(session, thread_id, environment_id=environment_id, allow_archived=True) as context:
            if context is None:
                raise HTTPException(409, "The source visualization thread has no execution environment")
            attachment = context.turn_environment
            scope = context.permission.environment_scope
            filesystem = attachment.environment.filesystem
            sandbox = scope.sandbox_context()
            convention = scope.cwd_path.convention
            platform_path = ntpath if convention == "windows" else posixpath
            basename = platform_path.basename(path)
            if _filename.fullmatch(basename) is None:
                raise InvalidVisualizationRequest()
            roots = _local_roots(conversation, attachment)
            absolute = is_absolute_visualization_path(path)
            if absolute:
                expected = path.replace("/", "\\") if convention == "windows" else path
                normalized = platform_path.normpath(path)
                if convention == "posix" and normalized.startswith("//"):
                    normalized = "/" + normalized.lstrip("/")
                if normalized != expected:
                    raise InvalidVisualizationRequest()
                target = scope.resolve_path(path)
                allowed = list(roots)
                allowed.extend(_Root(root, root) for uri in attachment.config.workspace_roots
                    for root in (scope.resolve_path(uri),))
                params = await to_thread_cancel_safe(TurnEnvironmentState(repository).get,
                    thread_id, turn_id, attachment.selection.environment_id)
                params = params if params is not None else turn_environment_params(attachment)
                if params["sandbox_mode"] == "workspace-write":
                    allowed.extend(_Root(root, root) for native in params["writable_roots"]
                        for root in (scope.resolve_path(native),))
                try:
                    candidates = [await _resolve_root(target, tuple(allowed), filesystem, sandbox)]
                except InvalidVisualizationRequest:
                    candidates = [await _fork_file(session, conversation, target, roots,
                        attachment, filesystem, sandbox, assert_current)]
            else:
                if path != basename:
                    raise InvalidVisualizationRequest()
                if not roots:
                    raise HTTPException(409, "The owning executor has no registered visualization directory")
                candidates = [(root.directory.joinpath(basename), root.boundary) for root in roots]
            for index, (file, boundary) in enumerate(candidates):
                try:
                    assert_current()
                    if not absolute:
                        canonical = await _canonical_root(filesystem, _Root(file, boundary), sandbox)
                        file, boundary = canonical.directory, canonical.boundary
                    metadata = await _metadata(filesystem, file, boundary, sandbox)
                    if metadata["size"] is not None and metadata["size"] > _file_bytes_limit:
                        return None
                    contents = await _read_bounded(filesystem, file, sandbox)
                    assert_current()
                    return {"contents": contents.decode("utf-8", errors="replace"), "path": file.native} if contents is not None else None
                except Exception as error:
                    if not is_visualization_not_found(error) or index == len(candidates) - 1:
                        raise
            return None
