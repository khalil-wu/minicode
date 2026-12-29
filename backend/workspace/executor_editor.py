"""Workbench operations on a captured executor, with no controller path I/O."""
from __future__ import annotations

import asyncio
from collections import deque
from contextlib import aclosing
from dataclasses import replace
import errno
import os
from pathlib import Path, PurePosixPath
import re
import sys
from urllib.parse import quote

from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from starlette.background import BackgroundTask

from .file_preview import workspace_file_preview_payload
from .text_codec import TextCodecError, byte_hash, encode_text
from backend.media_types import media_type_for_path
from backend.security.sensitive_files import _is_dangerous_path
from backend.sandbox.policy import (
    AdditionalPermissionProfile, FileSystemAccessMode, FileSystemPath, FileSystemPermissions,
    FileSystemSandboxEntry, FileSystemSandboxKind, FileSystemSandboxPolicy, FileSystemSpecialPath,
    PermissionProfile, SandboxEnforcement,
)
from backend.workspace.executor_service import ExecutorWorkspaceService, not_found
from backend.workspace.executor_paths import ExecutorPath
from backend.workspace.executor_local_fs import LocalExecutorFileSystem
from backend.environments.errors import ExecutorError, ExecutorRpcError
from backend.workspace.executor_tool_io import executor_candidate_files
from backend.workspace.models import (WorkspaceFileResponse, WorkspaceTreeEntry, WorkspaceTreeResponse,
    WorkspacePathResponse, WorkspaceDeleteResponse, WorkspaceProjectIndexResponse, WorkspaceProjectIndexFile, WorkspaceProjectIndexIssue)
from backend.workspace.service import WorkspaceService, WORKSPACE_MAX_FILE_BYTES, WORKSPACE_MAX_PREVIEW_BYTES, WORKSPACE_IGNORED_NAMES, WORKSPACE_IGNORED_SUFFIXES


async def _ordered_reads(entries, read):
    # Like the controller's project index, bound both queued work and I/O.
    # Keep results ordered so latency cannot change search limits or issues.
    entries = iter(entries)
    pending = deque()
    exhausted = False
    try:
        while pending or not exhausted:
            while len(pending) < 8 and not exhausted:
                entry = next(entries, None)
                if entry is None:
                    exhausted = True
                else:
                    pending.append((entry, asyncio.create_task(read(entry))))
            if not pending:
                break
            entry, task = pending[0]
            result = await task
            pending.popleft()
            yield entry, result
    finally:
        # The caller closes this iterator before releasing its captured lease,
        # including on HTTP cancellation and a search result limit.
        for _, task in pending:
            task.cancel()
        await asyncio.gather(*(task for _, task in pending), return_exceptions=True)


class ExecutorEditorService(ExecutorWorkspaceService):
    def __init__(self, context, *, application_config=None, editor_root=None):
        super().__init__(context)
        self.application_config = application_config
        self._registered_editor_file = None
        if editor_root is not None:
            self.cwd = editor_root

    def register_editor_file(self, path: Path) -> None:
        self._registered_editor_file = self.resolve(str(path))
        entry = FileSystemSandboxEntry(FileSystemPath("path", self._registered_editor_file.uri), FileSystemAccessMode.WRITE)
        self.scope = self.scope.with_additional_permissions(AdditionalPermissionProfile(file_system=FileSystemPermissions((entry,))))
        self.sandbox = self.scope.sandbox_context()

    @property
    def workspace_root_value(self):
        return self.cwd.uri if self.context.turn_environment.is_remote else self.cwd.native

    def identity(self, path=None):
        return {"environment_id": self.scope.environment_id, "path_uri": path.uri if path is not None else self.cwd.uri,
                "conversation_id": self.context.conversation_id, "session_id": self.context.session_id}

    def resolve_workspace_path(self, value):
        normalized = value
        if isinstance(normalized, str):
            stripped = normalized.strip()
            if (
                stripped
                and stripped not in {".", "/"}
                and not stripped.startswith("file:")
                and not re.match(r"^[A-Za-z]:[\\/]?$", stripped)
            ):
                normalized = stripped.rstrip("/\\") or "."
        path = normalized if isinstance(normalized, ExecutorPath) else ExecutorPath.resolve(
            normalized,
            cwd_uri=self.cwd.uri,
            platform_os=self.scope.platform_os,
            user_home_uri=self.scope.user_home_uri,
        )
        if not path.is_relative_to(self.cwd) and path != self._registered_editor_file:
            raise HTTPException(400, "Path is outside workspace root.")
        return path

    def _launch_config_path(self) -> ExecutorPath:
        return self.cwd.joinpath(".minicode/launch.json")

    def _scope_without_default_minicode_readonly(self):
        profile = self.scope.permission_profile
        if profile.enforcement is not SandboxEnforcement.MANAGED or profile.file_system.kind is not FileSystemSandboxKind.RESTRICTED:
            return self.scope
        entries = tuple(
            entry for entry in profile.file_system.entries
            if not (
                entry.access is FileSystemAccessMode.READ
                and entry.path.kind == "special"
                and entry.path.value is FileSystemSpecialPath.PROJECT_ROOTS
                and entry.path.subpath == ".minicode"
            )
        )
        return replace(
            self.scope,
            permission_profile=PermissionProfile.managed(
                FileSystemSandboxPolicy.restricted(
                    entries,
                    glob_scan_max_depth=profile.file_system.glob_scan_max_depth,
                ),
                network=profile.network,
            ),
        )

    def _is_editable_launch_config(self, path: ExecutorPath) -> bool:
        """Mirror GUI launch.json write admission without widening agent or directory access."""
        if path != self._launch_config_path():
            return False
        if not self.scope.resolve_access(self.cwd).can_write:
            return False
        without_default = self._scope_without_default_minicode_readonly()
        return (
            without_default.resolve_access(path).can_write
            and without_default.resolve_access(path.parent).can_write
        )

    def _can_write_editor_path(self, path: ExecutorPath) -> bool:
        return self.scope.resolve_access(path).can_write or self._is_editable_launch_config(path)

    def _scoped_launch_write_sandbox(self, path: ExecutorPath, *, create_dir: bool = False, target_exists: bool = False) -> dict:
        scope = self._scope_without_default_minicode_readonly()
        profile = scope.permission_profile
        if profile.enforcement is not SandboxEnforcement.MANAGED or profile.file_system.kind is not FileSystemSandboxKind.RESTRICTED:
            return self.sandbox
        platform = (self.scope.platform_os or sys.platform).lower()
        if create_dir:
            grant_path = path if platform == "darwin" else path.parent
        elif platform == "darwin" or target_exists:
            grant_path = path
        else:
            grant_path = path.parent
        entries = tuple(entry for entry in profile.file_system.entries if not entry.access.can_write) + (
            FileSystemSandboxEntry(FileSystemPath("path", grant_path.uri), FileSystemAccessMode.WRITE),
        )
        narrowed = PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(
                entries,
                glob_scan_max_depth=profile.file_system.glob_scan_max_depth,
            ),
            network=profile.network,
        )
        return scope.sandbox_context(permission_profile=narrowed)

    @staticmethod
    def _is_symlink_error(error: BaseException) -> bool:
        if isinstance(error, OSError) and getattr(error, "errno", None) == errno.ELOOP:
            return True
        message = str(error).lower()
        return "symbolic link" in message or "reparse point" in message

    async def _reject_launch_symlinks(self, target: ExecutorPath) -> None:
        for candidate, require_dir in ((target.parent, True), (target, False)):
            try:
                meta = await self.filesystem.get_metadata(candidate.uri, sandbox=self.sandbox, follow_symlinks=False)
            except (OSError, ExecutorRpcError) as error:
                if not_found(error):
                    continue
                if self._is_symlink_error(error):
                    raise HTTPException(403, "Refusing to access protected path.") from error
                raise
            if require_dir and meta is not None and not meta.get("isDirectory"):
                raise HTTPException(400, "Cannot write content into a non-directory path.")

    async def _write_launch_config_bytes(self, target: ExecutorPath, contents: bytes, *, exists: bool) -> None:
        if await self.metadata(target.parent) is None:
            dir_sandbox = self._scoped_launch_write_sandbox(target.parent, create_dir=True)
            try:
                await self.filesystem.create_directory(
                    target.parent.uri, sandbox=dir_sandbox, recursive=False, follow_symlinks=False,
                )
            except FileExistsError:
                parent_meta = await self.filesystem.get_metadata(target.parent.uri, sandbox=self.sandbox, follow_symlinks=False)
                if not parent_meta.get("isDirectory"):
                    raise HTTPException(400, "Cannot write content into a non-directory path.")
            except (OSError, ExecutorRpcError) as error:
                if self._is_symlink_error(error):
                    raise HTTPException(403, "Refusing to access protected path.") from error
                raise
        file_sandbox = self._scoped_launch_write_sandbox(target, create_dir=False, target_exists=exists)
        try:
            await self.filesystem.write_file(target.uri, contents, sandbox=file_sandbox, follow_symlinks=False)
        except (OSError, ExecutorRpcError) as error:
            if self._is_symlink_error(error):
                raise HTTPException(403, "Refusing to access protected path.") from error
            raise

    async def allowed(self, value, *, write=False, inventory=False, allow_launch_config=False):
        path, _metadata = await self._allowed_path(
            value, write=write, inventory=inventory, allow_launch_config=allow_launch_config,
        )
        return path

    async def select_git_read_root(self, value):
        # Native Git metadata reads select a directory on the original host.
        # The captured execution cwd and enforcing permission scope stay intact.
        original_cwd = self.cwd
        candidate = self.resolve(value or ".")
        if not self.scope.resolve_access(candidate).can_read:
            raise HTTPException(403, f"Executor read permission denied: {candidate.uri}")
        meta = await self.metadata(candidate)
        if meta is None:
            raise HTTPException(404, "Git folder does not exist.")
        if not meta.get("isDirectory"):
            raise HTTPException(400, "Git folder must be a directory.")
        canonical = self.resolve(await self.filesystem.canonicalize(candidate.uri, sandbox=self.sandbox))
        if not self.scope.resolve_access(canonical).can_read:
            raise HTTPException(403, f"Executor read permission denied: {canonical.uri}")
        in_workspace = canonical.is_relative_to(original_cwd)
        original_canonical = None
        if not in_workspace:
            original_canonical = self.resolve(
                await self.filesystem.canonicalize(original_cwd.uri, sandbox=self.sandbox)
            )
            in_workspace = canonical.is_relative_to(original_canonical)
        if candidate != original_cwd and candidate.is_relative_to(original_cwd):
            if _is_dangerous_path(candidate.relative_to(original_cwd)):
                raise HTTPException(403, "Refusing to access protected path.")
        if in_workspace:
            base = original_canonical if original_canonical is not None else original_cwd
            if canonical != base and _is_dangerous_path(canonical.relative_to(base)):
                raise HTTPException(403, "Refusing to access protected path.")
        if not in_workspace and self.context.turn_environment.is_remote:
            # A remote attachment owns its selected roots. The controller's
            # local trust store cannot authorize a directory on that host.
            if not any(canonical.is_relative_to(root) for root in self.workspace_roots):
                raise HTTPException(403, "Git folder is outside the selected workspace roots.")
        elif not in_workspace:
            from backend.workspace.trust import is_workspace_trusted

            if not is_workspace_trusted(canonical.to_local_path()):
                raise HTTPException(403, "Workspace folder is not trusted.")
        self.cwd = candidate
        return self.cwd

    async def _allowed_path(self, value, *, write=False, inventory=False, allow_launch_config=False):
        lexical = self._admit_lexical_path(value, write=write, allow_launch_config=allow_launch_config)
        path = lexical
        metadata = await self.metadata(path)
        existing = metadata
        while existing is None and path != self.cwd and path != path.parent:
            path = path.parent
            existing = await self.metadata(path)
        self._admit_canonical_path(
            lexical,
            path,
            self.resolve(await self.filesystem.canonicalize(path.uri, sandbox=self.sandbox)),
            write=write,
            inventory=inventory,
            allow_launch_config=allow_launch_config,
        )
        return lexical, metadata

    def _admit_lexical_path(self, value, *, write=False, allow_launch_config=False):
        path = self.resolve_workspace_path(value)
        access = self.scope.resolve_access(path)
        if write:
            admitted = access.can_write or (allow_launch_config and self._is_editable_launch_config(path))
        else:
            admitted = access.can_read
        if not admitted:
            raise HTTPException(403, f"Executor {'write' if write else 'read'} permission denied: {path.uri}")
        return path

    def _admit_canonical_path(
        self,
        lexical,
        ancestor,
        canonical,
        *,
        write=False,
        inventory=False,
        allow_launch_config=False,
    ):
        if ancestor != lexical:
            canonical = canonical.joinpath(lexical.relative_to(ancestor).as_posix())
        registered = lexical == canonical == self._registered_editor_file
        if not canonical.is_relative_to(self.cwd) and not registered:
            raise HTTPException(400, "Path is outside workspace root.")
        access = self.scope.resolve_access(canonical)
        if write:
            admitted = access.can_write or (allow_launch_config and self._is_editable_launch_config(canonical))
        else:
            admitted = access.can_read
        if not admitted:
            raise HTTPException(403, f"Executor {'write' if write else 'read'} permission denied: {canonical.uri}")
        launch = self.cwd.joinpath(".minicode/launch.json")
        if not inventory and not registered and (lexical != launch or canonical != launch):
            if _is_dangerous_path(lexical.relative_to(self.cwd)) or _is_dangerous_path(canonical.relative_to(self.cwd)):
                raise HTTPException(403, "Refusing to access protected path.")

    @staticmethod
    def visible(path):
        return path.name not in WORKSPACE_IGNORED_NAMES and path.suffix.lower() not in WORKSPACE_IGNORED_SUFFIXES

    @staticmethod
    def _is_permission_error_message(message: object) -> bool:
        lower = str(message or "").lower()
        return any(
            marker in lower
            for marker in ("permission denied", "eacces", "eperm", "access is denied", "operation not permitted")
        )

    def _walk_errors_on_target(self, path: ExecutorPath, errors: list[dict]) -> list[dict]:
        matching: list[dict] = []
        for err in errors:
            raw_err_path = err.get("path") if isinstance(err, dict) else None
            if not raw_err_path:
                matching.append(err)
                continue
            try:
                if self.resolve(raw_err_path) == path:
                    matching.append(err)
            except Exception:
                matching.append(err)
        return matching

    async def directory_entries(self, path):
        # Source counts directory descents below the root: zero lists its children.
        outcome = await self.walk(path, max_depth=0)
        if outcome["errors"]:
            if any(self._is_permission_error_message(err.get("message") if isinstance(err, dict) else err) for err in outcome["errors"]):
                raise PermissionError(f"Permission denied: {self.display(path)}")
            raise OSError(f"Executor directory read failed: {outcome['errors']}")
        if outcome["truncated"]:
            raise HTTPException(413, "Directory exceeds the executor's 50000 entry boundary.")
        return [self.resolve(item["path"]) for item in outcome["entries"] if self.visible(self.resolve(item["path"]))]

    async def list_tree(self, value):
        path, metadata = await self._allowed_path(value, inventory=True)
        if metadata is None:
            raise HTTPException(404, f"Path not found: {value}")
        if not metadata["isDirectory"]:
            raise HTTPException(400, "Path must point to a directory.")
        # One depth-1 walk answers the listing and every child's has_children in a
        # single executor round trip; a tree past the walk budget keeps the per-child probes.
        outcome = await self.walk(path, max_depth=1)
        if outcome["errors"]:
            target_errors = self._walk_errors_on_target(path, outcome["errors"])
            if target_errors or not outcome["entries"]:
                relevant = target_errors or outcome["errors"]
                if any(self._is_permission_error_message(err.get("message") if isinstance(err, dict) else err) for err in relevant):
                    raise PermissionError(f"Permission denied: {value}")
                raise OSError(f"Executor directory read failed: {relevant}")
        entries = []
        if outcome["truncated"]:
            for child in await self.directory_entries(path):
                if not self.scope.resolve_access(child).can_read:
                    continue
                info = await self.metadata(child)
                if info is None:
                    continue
                has_children = False
                if info["isDirectory"]:
                    try:
                        has_children = bool(await self.directory_entries(child))
                    except (FileNotFoundError, PermissionError, OSError, ExecutorError):
                        has_children = False
                entries.append(self._tree_entry(child, is_dir=info["isDirectory"], size=info["size"], modified_ms=info["modifiedAtMs"],
                    has_children=has_children))
        else:
            walked = {self.resolve(item["path"]): item for item in outcome["entries"]}
            visible = {entry: item for entry, item in walked.items() if self.visible(entry)}
            populated = {entry.parent for entry in visible if entry.parent in walked}
            children = [child for child in visible if child.parent not in walked and self.scope.resolve_access(child).can_read]
            # Source fs/walk carries only path and kind. File size and mtime
            # belong to fs/getMetadata on the same captured executor.
            async with aclosing(_ordered_reads(children, self.metadata)) as completed:
                async for child, info in completed:
                    if info is None:
                        continue
                    is_dir = info["isDirectory"]
                    entries.append(self._tree_entry(child, is_dir=is_dir, size=info["size"], modified_ms=info["modifiedAtMs"],
                        has_children=is_dir and child in populated))
        entries.sort(key=lambda item: (not item.is_dir, item.name.casefold()))
        return WorkspaceTreeResponse(workspace_root=self.workspace_root_value, requested_path=self.display(path), entries=entries, **self.identity())

    def _tree_entry(self, child, *, is_dir, size, modified_ms, has_children):
        return WorkspaceTreeEntry(name=child.name, path=self.display(child), is_dir=is_dir,
            size_bytes=None if is_dir else size, modified_at=WorkspaceService.iso_timestamp(modified_ms / 1000),
            has_children=has_children, **self.identity(child))

    async def read_file(self, value, *, encoding: str | None = None):
        path, raw, info = await self._read_admitted_text_bytes(value)
        decoded = WorkspaceService._decode_editor_bytes(raw, encoding)
        return self.file_payload(path, decoded.content, info, raw_size=len(raw),
            encoding=decoded.encoding, raw_hash=decoded.byte_hash)

    async def read_indexed_text(self, value):
        path, raw, info = await self._read_admitted_text_bytes(value)
        # Scans retain their strict UTF-8 contract; editor reads select codecs.
        try:
            content = raw.decode("utf-8")
        except UnicodeDecodeError as error:
            raise HTTPException(400, "Only UTF-8 text files are supported.") from error
        return path, content, info

    async def _read_admitted_text_bytes(self, value):
        path = self._admit_lexical_path(value)
        if isinstance(self.filesystem, LocalExecutorFileSystem) and self.filesystem.reads_are_direct(self.sandbox):

            def admit(info, ancestor, canonical):
                self._admit_canonical_path(path, ancestor, self.resolve(canonical))
                self._admit_text_metadata(value, info)

            content, info = await self.filesystem.read_admitted_bytes(path, root=self.cwd, sandbox=self.sandbox,
                limit=WORKSPACE_MAX_FILE_BYTES, admit=admit)
        else:
            path, info = await self._allowed_path(path)
            self._admit_text_metadata(value, info)
            content = await self.read_bytes(path, limit=WORKSPACE_MAX_FILE_BYTES)
        return path, content, info

    @staticmethod
    def _admit_text_metadata(value, info):
        if info is None:
            raise HTTPException(404, f"Path not found: {value}")
        if not info["isFile"]:
            raise HTTPException(400, "Path must point to a file.")
        if info["size"] > WORKSPACE_MAX_FILE_BYTES:
            raise HTTPException(413, f"File is too large. Max supported size is {WORKSPACE_MAX_FILE_BYTES} bytes.")

    def file_payload(self, path, content, info, *, raw_size=None, encoding=None, raw_hash=None):
        return WorkspaceFileResponse(workspace_root=self.workspace_root_value, path=self.display(path), name=path.name,
            content=content, content_hash=WorkspaceService._editor_content_hash(content),
            size_bytes=len(content.encode("utf-8")) if raw_size is None else raw_size, encoding=encoding, byte_hash=raw_hash,
            modified_at=WorkspaceService.iso_timestamp(info["modifiedAtMs"] / 1000),
            language_hint=WorkspaceService.infer_language_hint(path), read_only=not self._can_write_editor_path(path),
            **self.identity(path))

    async def write_file(self, path, content):
        target = await self.allowed(path, write=True)
        async with self.mutate([target]):
            if await self.metadata(target) is not None:
                raise HTTPException(409, "File already exists. Use compare-write with the latest content hash.")
            await self.write_bytes(target, content.encode("utf-8"))
            return self.file_payload(target, content, await self.metadata(target))

    async def compare_and_write_file(
        self, path, expected_hash, content, *, encoding: str | None = None,
        source_encoding: str | None = None, expected_byte_hash: str | None = None,
    ):
        target = await self.allowed(path, write=True, allow_launch_config=True)
        launch_write = not self.scope.resolve_access(target).can_write
        async with self.mutate([target]):
            if launch_write:
                await self._reject_launch_symlinks(target)
            info = await self.metadata(target)
            if info is not None and not info["isFile"]:
                raise HTTPException(400, "Cannot write content into a directory path.")
            if info is not None and info["size"] > WORKSPACE_MAX_FILE_BYTES:
                raise HTTPException(413, f"File is too large. Max supported size is {WORKSPACE_MAX_FILE_BYTES} bytes.")
            if info is not None:
                raw_current = await self.read_bytes(target, limit=WORKSPACE_MAX_FILE_BYTES)
            else:
                raw_current = None
            actual_byte_hash = byte_hash(raw_current) if raw_current is not None else ""
            if expected_byte_hash is not None and actual_byte_hash != expected_byte_hash.strip().lower():
                raise HTTPException(409, {"message": "File has changed on disk.", "path": self.display(target),
                    "expected_byte_hash": expected_byte_hash, "actual_byte_hash": actual_byte_hash, **self.identity(target)})
            current = WorkspaceService._decode_editor_bytes(raw_current, source_encoding).content if raw_current is not None else None
            actual = WorkspaceService._editor_content_hash(current) if current is not None else ""
            if actual != expected_hash.strip().lower():
                raise HTTPException(409, {"message": "File has changed on disk.", "path": self.display(target),
                    "expected_hash": expected_hash, "actual_hash": actual, **self.identity(target)})
            try:
                encoded_text = encode_text(content, encoding)
            except TextCodecError as error:
                raise HTTPException(400, str(error)) from error
            disk_content = encoded_text.content if encoding is not None else content
            WorkspaceService._editor_content_hash(disk_content)
            encoded = encoded_text.raw
            if launch_write:
                await self._write_launch_config_bytes(target, encoded, exists=info is not None)
            else:
                await self.write_bytes(target, encoded)
            if not self.context.turn_environment.is_remote:
                try:
                    from .timeline import record_file_snapshot

                    ws_root = Path(self.cwd.native)
                    rel_path = self.display(target)

                    def _record_local_snapshots() -> None:
                        if current is not None and current != disk_content:
                            record_file_snapshot(ws_root, rel_path, current, source="before_save")
                        record_file_snapshot(ws_root, rel_path, disk_content, source="save")

                    await asyncio.to_thread(_record_local_snapshots)
                except Exception:
                    pass
            return self.file_payload(target, disk_content, await self.metadata(target), raw_size=len(encoded),
                encoding=encoded_text.encoding, raw_hash=encoded_text.byte_hash)

    async def path_payload(self, path):
        info = await self.metadata(path)
        return WorkspacePathResponse(workspace_root=self.workspace_root_value, path=self.display(path), name=path.name,
            is_dir=info["isDirectory"], size_bytes=None if info["isDirectory"] else info["size"],
            modified_at=WorkspaceService.iso_timestamp(info["modifiedAtMs"] / 1000), **self.identity(path))

    async def create_directory(self, path):
        target = await self.allowed(path, write=True)
        async with self.mutate([target]):
            if await self.metadata(target) is not None:
                raise HTTPException(409, f"Path already exists: {path}")
            await self.filesystem.create_directory(target.uri, sandbox=self.sandbox, recursive=True)
        return await self.path_payload(target)

    async def rename_path(self, path, new_path):
        source, target = await self.allowed(path, write=True), await self.allowed(new_path, write=True)
        if source == self.cwd or target == self.cwd:
            raise HTTPException(400, "Operation on workspace root is not allowed.")
        async with self.mutate([source, target]):
            info = await self.metadata(source)
            if info is None:
                raise HTTPException(404, f"Path not found: {path}")
            if await self.metadata(target) is not None:
                raise HTTPException(409, f"Target already exists: {new_path}")
            await self.filesystem.create_directory(target.parent.uri, sandbox=self.sandbox, recursive=True)
            await self.filesystem.copy(source.uri, target.uri, sandbox=self.sandbox, recursive=info["isDirectory"])
            # Source FS exposes copy/remove, so a rejected removal leaves the
            # completed destination intact and reports that real state.
            try:
                await self.filesystem.remove(source.uri, sandbox=self.sandbox, recursive=info["isDirectory"])
            except (OSError, ExecutorError) as error:
                raise HTTPException(500, {"message": str(error), "copied_to": target.uri, "source_retained": source.uri}) from error
        return await self.path_payload(target)

    async def copy_path(self, path, new_path):
        source = await self.allowed(path, write=False)
        target = await self.allowed(new_path, write=True)
        if source == self.cwd or target == self.cwd:
            raise HTTPException(400, "Operation on workspace root is not allowed.")
        if target.is_relative_to(source) and target != source:
            raise HTTPException(400, "Cannot copy a directory into itself.")
        async with self.mutate([source, target]):
            info = await self.metadata(source)
            if info is None:
                raise HTTPException(404, f"Path not found: {path}")
            if await self.metadata(target) is not None:
                raise HTTPException(409, f"Target already exists: {new_path}")
            await self.filesystem.create_directory(target.parent.uri, sandbox=self.sandbox, recursive=True)
            await self.filesystem.copy(source.uri, target.uri, sandbox=self.sandbox, recursive=info["isDirectory"])
        return await self.path_payload(target)

    async def delete_path(self, path, recursive=False):
        target = await self.allowed(path, write=True)
        if target == self.cwd:
            raise HTTPException(400, "Operation on workspace root is not allowed.")
        async with self.mutate([target]):
            info = await self.metadata(target)
            if info is None:
                raise HTTPException(404, f"Path not found: {path}")
            await self.filesystem.remove(target.uri, sandbox=self.sandbox, recursive=recursive)
        return WorkspaceDeleteResponse(workspace_root=self.workspace_root_value, path=self.display(target), is_dir=info["isDirectory"], **self.identity(target))

    async def raw_file_response(self, value):
        path = await self.allowed(value)
        info = await self.metadata(path)
        if info is None or not info["isFile"]:
            raise HTTPException(404, f"File not found: {value}")
        handle = await self.filesystem.open(path.uri, sandbox=self.sandbox)
        stream_lease = self.lease.clone()
        return StreamingResponse(handle.chunks(), media_type=media_type_for_path(path.name), headers={
            "Content-Length": str(info["size"]), "Content-Disposition": "inline; filename*=UTF-8''" + quote(path.name),
            "Cache-Control": "no-cache", "X-MiniCode-Environment": self.scope.environment_id}, background=BackgroundTask(stream_lease.aclose))

    async def preview_file(self, value):
        path = await self.allowed(value)
        info = await self.metadata(path)
        if info is None or not info["isFile"]:
            raise HTTPException(404, f"File not found: {value}")
        if info["size"] > WORKSPACE_MAX_PREVIEW_BYTES:
            raise HTTPException(413, "File exceeds the 50 MB preview limit.")
        raw = await self.read_bytes(path, limit=WORKSPACE_MAX_PREVIEW_BYTES)
        preview = await asyncio.to_thread(workspace_file_preview_payload, path.name, self.display(path), raw)
        return {**preview, **self.identity(path)}

    @staticmethod
    def _is_absolute_search_query(query: str) -> bool:
        stripped = query.strip()
        return (
            stripped.startswith("/")
            or stripped == "~"
            or stripped.startswith("~/")
            or stripped.startswith("~\\")
            or bool(re.match(r"^[A-Za-z]:[\\/]", stripped))
            or stripped.startswith("\\\\")
        )

    async def _search_absolute_path(self, query: str, kind: str = "file"):
        root_info = await self.metadata(self.cwd)
        if root_info is None or not root_info.get("isDirectory"):
            raise HTTPException(
                500,
                {"message": "Executor search was incomplete.", "errors": [{"path": self.cwd.uri, "message": "Workspace root is missing."}]},
            )
        if isinstance(self.filesystem, LocalExecutorFileSystem) and self.scope.resolve_access(self.cwd).can_read:
            try:
                local_root = self.cwd.to_local_path()
                if not os.access(local_root, os.R_OK | os.X_OK):
                    raise PermissionError(f"Permission denied: {local_root}")
            except HTTPException:
                raise
            except ValueError:
                pass
        home_uri = self.scope.user_home_uri
        if home_uri is None and not self.context.turn_environment.is_remote:
            home_uri = Path.home().as_uri()
        stripped = query.strip()
        try:
            candidate = ExecutorPath.resolve(
                stripped,
                cwd_uri=self.cwd.uri,
                platform_os=self.scope.platform_os,
                user_home_uri=home_uri,
            )
        except ValueError:
            return {"query": query, "results": [], "empty_reason": "outside_workspace", **self.identity()}
        if not candidate.is_relative_to(self.cwd) and isinstance(self.filesystem, LocalExecutorFileSystem):
            try:
                local_root = self.cwd.to_local_path().resolve()
                local_candidate = candidate.to_local_path()
                matched_ancestor = next(
                    (ancestor for ancestor in (local_candidate, *local_candidate.parents) if ancestor.exists() and ancestor.resolve() == local_root),
                    None,
                )
                if matched_ancestor is not None:
                    rel_part = local_candidate.relative_to(matched_ancestor).as_posix()
                    candidate = self.cwd if rel_part == "." else self.cwd.joinpath(rel_part)
            except (OSError, ValueError):
                pass
        if not candidate.is_relative_to(self.cwd):
            return {"query": query, "results": [], "empty_reason": "outside_workspace", **self.identity()}
        try:
            lexical, info = await self._allowed_path(candidate)
        except HTTPException as exc:
            if exc.status_code == 400:
                return {"query": query, "results": [], "empty_reason": "outside_workspace", **self.identity()}
            raise
        if info is None:
            return {"query": query, "results": [], **self.identity()}
        if isinstance(self.filesystem, LocalExecutorFileSystem) and info.get("isFile"):
            try:
                if not os.access(lexical.to_local_path(), os.R_OK):
                    raise HTTPException(403, f"Permission denied: {query}")
            except ValueError:
                pass
        relative = lexical.relative_to(self.cwd).as_posix()
        if info.get("isDirectory"):
            if kind == "file" or relative == ".":
                return {"query": query, "results": [], "empty_reason": "directory", **self.identity()}
            return {
                "query": query,
                "results": [{
                    "path": relative,
                    "name": lexical.name,
                    "score": 1000.0,
                    "matched_indices": [],
                    "kind": "folder",
                    **self.identity(lexical),
                }],
                **self.identity(),
            }
        if not info.get("isFile") or kind == "folder" or relative == ".":
            return {"query": query, "results": [], **self.identity()}
        return {
            "query": query,
            "results": [{
                "path": relative,
                "name": lexical.name,
                "score": 1000.0,
                "matched_indices": [],
                "kind": "file",
                **self.identity(lexical),
            }],
            **self.identity(),
        }

    async def search(self, query, limit=20, include_tests=True, kind="file"):
        if self._is_absolute_search_query(query):
            return await self._search_absolute_path(query, kind=kind)
        from backend.workspace.fuzzy_search import FuzzySearchEngine
        scorer = object.__new__(FuzzySearchEngine)
        scorer.workspace_root = PurePosixPath("/")
        root_info = await self.metadata(self.cwd)
        if root_info is None or not root_info.get("isDirectory"):
            raise HTTPException(
                500,
                {"message": "Executor search was incomplete.", "errors": [{"path": self.cwd.uri, "message": "Workspace root is missing."}]},
            )
        results = []
        queue = deque([(self.cwd, 0)])
        seen_entries = 0
        max_entries = 50_000
        lowered_query = query.lower()
        while queue and seen_entries < max_entries:
            directory, depth = queue.popleft()
            try:
                outcome = await self.walk(directory, max_depth=0)
            except (OSError, ExecutorError) as error:
                if directory == self.cwd:
                    raise HTTPException(500, {"message": "Executor search was incomplete.", "errors": [{"path": directory.uri, "message": str(error)}]}) from error
                continue
            if directory == self.cwd and outcome["errors"] and not outcome["entries"]:
                raise HTTPException(500, {"message": "Executor search was incomplete.", **outcome})
            for entry in outcome["entries"]:
                seen_entries += 1
                if seen_entries > max_entries:
                    break
                path = self.resolve(entry["path"])
                try:
                    relative_path = path.relative_to(self.cwd)
                except ValueError:
                    continue
                if any(part in WORKSPACE_IGNORED_NAMES for part in relative_path.parts):
                    continue
                if not self.scope.resolve_access(path).can_read:
                    continue
                if _is_dangerous_path(relative_path):
                    continue
                is_dir = entry["kind"] == "directory"
                if not is_dir and path.suffix.lower() in WORKSPACE_IGNORED_SUFFIXES:
                    continue
                if is_dir and depth < 64:
                    queue.append((path, depth + 1))
                relative = relative_path.as_posix()
                pure = PurePosixPath("/") / relative
                if kind != "all" and (entry["kind"] == "file") != (kind == "file"):
                    continue
                if not include_tests and scorer._is_test_file(pure):
                    continue
                match = scorer._score_match(pure, lowered_query, path_str=relative)
                if match is not None:
                    results.append({"path": relative, "name": path.name, "score": match.score, "matched_indices": match.matched_indices,
                        "kind": "folder" if is_dir else "file", **self.identity(path)})
        results.sort(key=lambda item: (-item["score"], item["path"]))
        return {"query": query, "results": results[:limit], **self.identity()}

    async def project_index(self, *, include_dependencies=False, include_dependency_paths=False,
                            cached_files=None, updated_files=None, dirty_paths=frozenset(),
                            incremental=False, dependency_paths=()):
        from backend.workspace.project_index import CachedProjectIndexFile, _file_kind, _DEPENDENCY_IGNORED_DIRS
        cached_files = cached_files or {}
        if incremental:
            for relative in dirty_paths:
                metadata = await self.metadata(self.cwd.joinpath(relative))
                if metadata is None or not metadata["isFile"]:
                    incremental = False
                    break
        files, issues, dependencies, entries = [], [], [], []
        if incremental:
            dependencies.extend(dependency_paths)
            entries.extend((relative, relative, cached.file.kind)
                for relative, cached in cached_files.items()
                if include_dependencies or "node_modules" not in PurePosixPath(relative).parts)
        else:
            outcome = await self.walk(self.cwd)
            for entry in outcome["entries"]:
                if entry["kind"] != "file":
                    continue
                path = self.resolve(entry["path"])
                relative_path = path.relative_to(self.cwd)
                relative = relative_path.as_posix()
                dependency = "node_modules" in relative_path.parts
                kind = _file_kind(relative_path, dependency=dependency)
                if kind is None or any(part in _DEPENDENCY_IGNORED_DIRS for part in relative_path.parts[:-1]):
                    continue
                if dependency:
                    dependencies.append(relative)
                    if not include_dependencies:
                        continue
                entries.append((path, relative, kind))
            issues.extend(WorkspaceProjectIndexIssue(path=entry["path"], status_code=500, message=str(entry)) for entry in outcome["errors"])
            if outcome["truncated"]:
                issues.append(WorkspaceProjectIndexIssue(path=".", status_code=413, message="Executor walk was truncated."))

        async def read_entry(entry):
            path, relative, kind = entry
            if incremental and relative not in dirty_paths:
                cached = cached_files[relative]
                if updated_files is not None:
                    updated_files[relative] = cached
                return cached.file
            try:
                file = await self.read_file(path)
            except HTTPException as error:
                return WorkspaceProjectIndexIssue(path=relative, status_code=error.status_code, message=str(error.detail))
            result = WorkspaceProjectIndexFile(**file.model_dump(), kind=kind)
            if updated_files is not None:
                # Source metadata has millisecond timestamps and no stable file
                # identity. Only watcher-invalidated incremental scans reuse
                # content; a new tree scan always reads the accepted executor.
                updated_files[relative] = CachedProjectIndexFile(None, result)
            return result

        async with aclosing(_ordered_reads(entries, read_entry)) as completed:
            async for _, result in completed:
                if isinstance(result, WorkspaceProjectIndexIssue):
                    issues.append(result)
                else:
                    files.append(result)
        return WorkspaceProjectIndexResponse(workspace_root=self.workspace_root_value, files=files,
            dependency_paths=sorted(dependencies) if include_dependency_paths or include_dependencies else None,
            complete=not issues, issues=issues, **self.identity())

    async def git(self, operation, *, path="", file="", base_ref="HEAD"):
        from backend.workspace.executor_git import run_executor_git_metadata
        from backend.services.workspace_api_service import parse_workspace_git_status_records
        from backend.permissions.review import generate_unified_diff

        root = await self.select_git_read_root(path)
        async def run(*args, allowed=(0,)):
            result = await run_executor_git_metadata(self, args, cwd=root, timeout=30)
            if result.returncode not in allowed:
                raise HTTPException(422, result.stderr.decode("utf-8", errors="replace").strip())
            return result
        verified = await run("rev-parse", "--show-toplevel", allowed=(0, 128))
        if verified.returncode != 0:
            if "not a git repository" in verified.stderr.decode("utf-8", errors="replace").lower():
                if operation == "diff":
                    empty = {"diff": ""}
                elif operation == "branches":
                    empty = {"branches": [], "current_branch": "", "default_base_branch": None}
                elif operation == "worktree":
                    empty = {
                        "is_worktree": False,
                        "current_path": "",
                        "main_repo_path": "",
                        "current_branch": "",
                        "common_git_dir": "",
                        "worktree_count": 0,
                        "worktrees": [],
                    }
                else:
                    empty = {"branch": "", "modified": [], "staged": [], "untracked": []}
                return {"is_git_repo": False, **empty, **self.identity()}
            raise HTTPException(422, verified.stderr.decode("utf-8", errors="replace"))
        if operation == "branches":
            from backend.diff.comparison import default_base_branch
            branches = [value for value in (await run("for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads", "refs/remotes")).stdout.decode("utf-8", errors="replace").splitlines() if not value.endswith("/HEAD")]
            current = (await run("branch", "--show-current")).stdout.decode("utf-8", errors="replace").strip()
            default = await default_base_branch(root, self)
            return {"is_git_repo": True, "branches": branches, "current_branch": current, "default_base_branch": default, **self.identity()}
        if operation in {"status", "diff"}:
            from backend.config import PermissionSettings
            from backend.permissions.checker import PermissionChecker, _environment_path_check

            checker = getattr(self.context, "permission_checker", None)
            if checker is None:
                checker = PermissionChecker(PermissionSettings(), None)
            permission = getattr(self.context, "permission", None)
            if permission is not None:
                path_allowed = checker.prepare_path_check(context=replace(permission, environment_scope=self.scope))
            else:
                path_allowed = _environment_path_check(self.scope, checker._path_deny_patterns(None))

            def readable(candidate):
                return self.scope.resolve_access(candidate.uri).can_read and path_allowed(candidate.uri)

        if operation == "status":
            prefix = (await run("rev-parse", "--show-prefix")).stdout.decode("utf-8", errors="replace").removesuffix("\n")
            toplevel = self.resolve(verified.stdout.decode("utf-8", errors="replace").strip())
            # Omit pathspec when inside a subdirectory so Git still reports
            # renames/copies originating outside prefix (e.g. repo-root .env -> sub/renamed).
            # Entries outside prefix are filtered out below so siblings are never disclosed.
            status_args = ("status", "--porcelain=v1", "--branch", "-z", "--untracked-files=all")
            if not prefix:
                status_args = (*status_args, "--", ".")
            result = parse_workspace_git_status_records((await run(*status_args)).stdout.decode("utf-8", errors="replace"))
            for key in ("modified", "staged", "untracked"):
                filtered = []
                for raw_dest, raw_source in result[key]:
                    if not raw_dest or (prefix and not raw_dest.startswith(prefix)):
                        continue
                    display_dest = raw_dest.removeprefix(prefix)
                    if not readable(toplevel.joinpath(raw_dest)) or not readable(root.joinpath(display_dest)):
                        continue
                    if raw_source is not None and not readable(toplevel.joinpath(raw_source)):
                        continue
                    filtered.append(display_dest)
                result[key] = filtered
            return {"is_git_repo": True, **result, **self.identity()}
        if operation == "diff":
            target = await self.allowed(file) if file else root
            if not target.is_relative_to(root):
                raise HTTPException(400, "File path is outside the selected Git directory.")
            name = target.relative_to(root).as_posix()
            head = await run("rev-parse", "--verify", "--quiet", "--end-of-options", base_ref, allowed=(0, 1) if base_ref == "HEAD" else (0,))
            baseline = head.stdout.decode("ascii").strip() if head.returncode == 0 else "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
            if base_ref != "HEAD":
                baseline = (await run("merge-base", "HEAD", baseline)).stdout.decode("ascii").strip()
            changed = (await run("diff", "--relative", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", baseline, "--", name)).stdout.decode("utf-8", errors="replace").split("\0")
            allowed_paths = [value for value in changed if value and readable(root.joinpath(value))]
            patches = []
            if allowed_paths:
                patches.append((await run("diff", "--relative", "--no-color", "--no-ext-diff", "--no-textconv", baseline, "--", *allowed_paths)).stdout.decode("utf-8", errors="replace"))
            for value in (await run("ls-files", "--others", "--exclude-standard", "-z", "--", name)).stdout.decode("utf-8", errors="replace").split("\0"):
                if value and readable(root.joinpath(value)):
                    try:
                        contents = await self.read_file(root.joinpath(value).uri)
                    except HTTPException:
                        continue
                    patches.append(generate_unified_diff(value, "", contents.content))
            return {"is_git_repo": True, "diff": "".join(patches), **self.identity()}
        if operation == "worktree":
            checkout_root = self.resolve(verified.stdout.decode("utf-8", errors="replace").strip())
            records, record = [], {}
            for value in (await run("worktree", "list", "--porcelain", "-z")).stdout.decode("utf-8", errors="replace").split("\0"):
                if not value:
                    if record:
                        records.append(record)
                        record = {}
                    continue
                key, _, content = value.partition(" ")
                record[key] = content
            if record:
                records.append(record)
            main = self.resolve(records[0]["worktree"])
            current = next(item for item in records if self.resolve(item["worktree"]) == checkout_root)
            common = self.resolve((await run("rev-parse", "--path-format=absolute", "--git-common-dir")).stdout.decode("utf-8").strip())
            def display(path):
                return path.uri if self.context.turn_environment.is_remote else path.native
            def isolated(path):
                if self.context.turn_environment.is_remote:
                    return path.is_relative_to(main.joinpath(".minicode/worktrees"))
                from backend.services.worktree_settings_service import is_managed_worktree_path
                return is_managed_worktree_path(Path(path.native), Path(main.native))
            entries = [{"path": display(self.resolve(item["worktree"])), "branch": item.get("branch", "").removeprefix("refs/heads/"),
                "commit": item.get("HEAD", "")[:8], "is_main": index == 0, "is_current": self.resolve(item["worktree"]) == checkout_root,
                "is_detached": "detached" in item, "is_isolated": isolated(self.resolve(item["worktree"])),
                "can_remove": self.resolve(item["worktree"]) != checkout_root
                    and isolated(self.resolve(item["worktree"]))
                    and (not self.context.turn_environment.is_remote
                        or self.scope.resolve_access(self.cwd.uri).can_write
                        and self.scope.resolve_access(self.resolve(item["worktree"]).uri).can_read),
                **self.identity(self.resolve(item["worktree"]))} for index, item in enumerate(records)]
            return {"is_git_repo": True, "is_worktree": checkout_root != main, "current_path": display(checkout_root), "main_repo_path": display(main),
                "current_branch": current.get("branch", "").removeprefix("refs/heads/"), "common_git_dir": display(common),
                "worktree_count": len(entries), "worktrees": entries, **self.identity()}
        raise HTTPException(503, "The selected executor has no worktree lifecycle service configured.")

    async def search_content(self, request):
        from backend.glob_patterns import compile_glob_filter
        from backend.workspace.text_search import _text_index, _position, _snippet
        expression = request.query if request.regex else re.escape(request.query)
        try:
            pattern = re.compile(expression, re.MULTILINE | (0 if request.case_sensitive else re.IGNORECASE))
        except re.error as error:
            raise HTTPException(400, f"正则表达式无效：{error}") from error
        includes, excludes = [compile_glob_filter(value) for value in request.include], [compile_glob_filter(value) for value in request.exclude]
        paths = {path: None async for path in executor_candidate_files(self, self.cwd)}
        for buffer in request.buffers:
            paths[await self.allowed(buffer.path)] = buffer
        files, issues, count, truncated = [], [], 0, False

        def entries():
            for path, buffer in sorted(paths.items(), key=lambda pair: pair[0].uri):
                relative = self.display(path)
                if includes and not any(test(relative) for test in includes) or any(test(relative) for test in excludes):
                    continue
                yield path, buffer, relative

        async def read_entry(entry):
            path, buffer, _ = entry
            if buffer is not None:
                return buffer
            try:
                return await self.read_indexed_text(path)
            except HTTPException as error:
                return error

        async with aclosing(_ordered_reads(entries(), read_entry)) as completed:
            async for (path, buffer, relative), snapshot in completed:
                if isinstance(snapshot, HTTPException):
                    error = snapshot
                    issues.append({"path": relative, "message": str(error.detail)})
                    continue
                content = buffer.content if buffer is not None else snapshot[1]
                original = buffer.original if buffer is not None else content
                if "\0" in content or pattern.search(content) is None:
                    continue
                utf16, starts = _text_index(content)
                matches = []
                for match in pattern.finditer(content):
                    if request.whole_word and ((match.start() and re.match(r"\w", content[match.start() - 1])) or (match.end() < len(content) and re.match(r"\w", content[match.end()]))):
                        continue
                    if count == request.limit:
                        truncated = True
                        break
                    line, column = _position(match.start(), utf16, starts)
                    end_line, end_column = _position(match.end(), utf16, starts)
                    offset, length = utf16[match.start()], utf16[match.end()] - utf16[match.start()]
                    groups = [None if match.start(index) < 0 else {"offset": utf16[match.start(index)], "length": utf16[match.end(index)] - utf16[match.start(index)]} for index in range(1, pattern.groups + 1)]
                    matches.append({"id": f"{relative}:{offset}:{length}:{len(matches)}", "offset": offset, "length": length, "line": line, "column": column,
                        "end_line": end_line, "end_column": end_column, "snippet": _snippet(content, match.start(), starts[line - 1]),
                        "groups": groups, "named_groups": {name: groups[index - 1] for name, index in pattern.groupindex.items()}})
                    count += 1
                if matches:
                    content_hash = buffer.content_hash if buffer is not None else WorkspaceService.content_hash(content)
                    read_only = buffer.read_only if buffer is not None else not self._can_write_editor_path(path)
                    files.append({"path": relative, "content": content, "original": original, "content_hash": content_hash,
                        "size_bytes": len(content.encode("utf-8")), "read_only": read_only, "from_buffer": buffer is not None, "matches": matches, **self.identity(path)})
                if truncated:
                    break
        return {"workspace_root": self.workspace_root_value, "files": files, "match_count": count, "truncated": truncated, "issues": issues, **self.identity()}
