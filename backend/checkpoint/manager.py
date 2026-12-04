from __future__ import annotations

from backend.async_cleanup import to_thread_cancel_safe

import asyncio
import base64
import hashlib
import shutil
import tempfile
import uuid
from dataclasses import replace
from pathlib import Path
from typing import Any

from backend.atomic_io import atomic_file_writer, canonical_file_path_key, file_mutation_locks, run_blocking_io
from backend.checkpoint.store import (
    CheckpointFileSnapshot,
    CheckpointCorruptError,
    CheckpointRecord,
    CheckpointScanStatus,
    CheckpointStore,
    checkpoint_owner_key,
)

WRITE_TOOL_NAMES = {"write_file", "edit_file", "apply_patch", "notebook_edit"}
# Cap per-file checkpoint snapshot size (50 MiB) to avoid disk exhaustion and OOM
# when editing huge binary artifacts, aligned with Codex baseline size caps.
MAX_CHECKPOINT_FILE_BYTES = 50 * 1024 * 1024


class CheckpointManager:
    def __init__(
        self,
        store: CheckpointStore | None = None,
        *,
        max_file_bytes: int = MAX_CHECKPOINT_FILE_BYTES,
    ) -> None:
        self._store = store or CheckpointStore()
        self._max_file_bytes = max(1, int(max_file_bytes))

    async def snapshot(
        self,
        *,
        tool_name: str,
        args: dict[str, Any],
        workspace_root: str | Path | None,
        conversation_id: str = "",
        session_id: str = "",
        tool_call_id: str = "",
        execution_context=None,
    ) -> CheckpointRecord | None:
        if tool_name not in WRITE_TOOL_NAMES:
            return None

        from backend.workspace.executor_service import uses_executor_io
        if uses_executor_io(execution_context):
            return await self._snapshot_executor(tool_name=tool_name, args=args, conversation_id=conversation_id,
                session_id=session_id, tool_call_id=tool_call_id, execution_context=execution_context)

        root = Path(workspace_root or Path.cwd()).resolve()
        paths = self._paths_for_tool(tool_name, args)
        if not paths:
            return None

        record_id = f"chk_{checkpoint_owner_key(conversation_id)}_{uuid.uuid4().hex[:12]}"
        files, skipped_large = await to_thread_cancel_safe(
            self._snapshot_local_files,
            root,
            paths,
            record_id,
        )

        metadata: dict[str, Any] = {
            "args": {key: value for key, value in args.items() if key not in {"content", "patch"}},
        }
        if skipped_large:
            metadata["skipped_large_files"] = skipped_large
        record = CheckpointRecord(
            id=record_id,
            conversation_id=conversation_id,
            session_id=session_id,
            tool_call_id=tool_call_id,
            tool_name=tool_name,
            workspace_root=str(root),
            paths=[item.path for item in files],
            files=files,
            metadata=metadata,
        )
        return await to_thread_cancel_safe(self._store.save, record)

    def _snapshot_local_files(
        self,
        root: Path,
        paths: list[str],
        record_id: str,
    ) -> tuple[list[CheckpointFileSnapshot], list[dict[str, Any]]]:
        resolved_pairs = [self._resolve_target(root, raw_path) for raw_path in paths]
        targets = [target for target, _ in resolved_pairs]
        files: list[CheckpointFileSnapshot] = []
        skipped_large: list[dict[str, Any]] = []
        # Participate in the same multi-file mutation queue as edits/rewinds so
        # concurrent writes cannot produce torn snapshots (TOCTOU).
        with file_mutation_locks(targets):
            for target, rel_path in resolved_pairs:
                if target.exists() and target.is_file():
                    file_size = target.stat().st_size
                    if file_size > self._max_file_bytes:
                        skipped_large.append({
                            "path": rel_path,
                            "size_bytes": file_size,
                            "limit_bytes": self._max_file_bytes,
                        })
                        files.append(
                            CheckpointFileSnapshot(
                                path=rel_path,
                                existed=True,
                                encoding="skipped_too_large",
                                blob=None,
                            )
                        )
                        continue
                    blob = hashlib.sha256(f"{record_id}:{rel_path}".encode("utf-8")).hexdigest()
                    self._snapshot_file(blob, target)
                    files.append(
                        CheckpointFileSnapshot(
                            path=rel_path,
                            existed=True,
                            encoding="binary",
                            blob=blob,
                        )
                    )
                else:
                    files.append(CheckpointFileSnapshot(path=rel_path, existed=False, content=None))
        return files, skipped_large

    async def rewind(self, checkpoint_id: str, *, execution_context=None) -> CheckpointRecord:
        record = self._store.get(checkpoint_id)
        if record is None:
            raise ValueError(f"Checkpoint '{checkpoint_id}' was not found.")

        from backend.workspace.executor_service import uses_executor_io
        if "environment_id" in record.metadata or uses_executor_io(execution_context):
            return await self._rewind_executor(record, execution_context)

        root = Path(record.workspace_root).resolve()
        # cc's applySnapshot restores every tracked file to the chosen point.
        # A sparse MiniCode record needs the first later snapshot for each file:
        # it contains that file's state immediately before its first edit after
        # the chosen point.
        restore_files: dict[str, CheckpointFileSnapshot] = {
            canonical_file_path_key(self._resolve_target(root, snapshot.path)[0]): snapshot
            for snapshot in record.files
        }
        conversation_id = record.conversation_id
        if conversation_id:
            records = {
                candidate.id: candidate
                for candidate in self._store.list_for_conversation(
                    conversation_id,
                    limit=None,
                    strict=True,
                )
            }
            records[record.id] = record
            ordered = sorted(
                reversed(tuple(records.values())),
                key=lambda candidate: candidate.created_at,
            )
            chosen_index = next(
                index
                for index, candidate in enumerate(ordered)
                if candidate.id == record.id
            )
            for newer in ordered[chosen_index + 1 :]:
                if canonical_file_path_key(Path(newer.workspace_root)) != canonical_file_path_key(root):
                    continue
                for snapshot in newer.files:
                    restore_files.setdefault(
                        canonical_file_path_key(self._resolve_target(root, snapshot.path)[0]),
                        snapshot,
                    )

        await run_blocking_io(
            self._restore_files, root, list(restore_files.values())
        )
        return replace(record, paths=[snapshot.path for snapshot in restore_files.values()], files=list(restore_files.values()))

    async def _snapshot_executor(self, *, tool_name, args, conversation_id, session_id, tool_call_id, execution_context):
        from backend.workspace.executor_service import ExecutorWorkspaceService

        paths = self._paths_for_tool(tool_name, args)
        if not paths:
            return None
        record_id = f"chk_{checkpoint_owner_key(conversation_id)}_{uuid.uuid4().hex[:12]}"
        async with ExecutorWorkspaceService(execution_context) as service:
            targets = list(dict.fromkeys(service.resolve(value) for value in paths))
            files = []
            skipped_large: list[dict[str, Any]] = []
            async with service.mutate(targets):
                for path in targets:
                    value = await service.metadata(path)
                    if value is not None and not value["isFile"]:
                        raise IsADirectoryError(path.uri)
                    blob = None
                    existed = value is not None and value["isFile"]
                    encoding = "binary"
                    if existed:
                        reported_size = int(value["size"])
                        if reported_size > self._max_file_bytes:
                            skipped_large.append({
                                "path": service.display(path),
                                "size_bytes": reported_size,
                                "limit_bytes": self._max_file_bytes,
                            })
                            encoding = "skipped_too_large"
                        else:
                            max_read = min(reported_size, self._max_file_bytes)
                            blob = hashlib.sha256(f"{record_id}:{path.uri}".encode("utf-8")).hexdigest()
                            with tempfile.TemporaryFile() as staging:
                                offset = 0
                                async with await service.filesystem.open(path.uri, sandbox=service.sandbox) as handle:
                                    while True:
                                        chunk, eof = await handle.read_block(offset, min(1024 * 1024, max_read + 1 - offset))
                                        offset += len(chunk)
                                        if offset > max_read:
                                            raise ValueError(f"File is too large; limit is {max_read} bytes")
                                        if chunk:
                                            await to_thread_cancel_safe(staging.write, chunk)
                                        if eof:
                                            break
                                staging.seek(0)
                                await to_thread_cancel_safe(self._store.write_blob_from_file, blob, staging)
                    files.append(CheckpointFileSnapshot(path=service.display(path), existed=existed,
                        encoding=encoding, blob=blob, environment_id=service.scope.environment_id, path_uri=path.uri))
            record_metadata: dict[str, Any] = {
                "environment_id": service.scope.environment_id, "cwd_uri": service.cwd.uri,
                "args": {key: value for key, value in args.items() if key not in {"content", "patch"}},
            }
            if skipped_large:
                record_metadata["skipped_large_files"] = skipped_large
            record = CheckpointRecord(id=record_id, conversation_id=conversation_id, session_id=session_id,
                tool_call_id=tool_call_id, tool_name=tool_name, workspace_root=service.cwd.uri,
                paths=[item.path for item in files], files=files, metadata=record_metadata)
            return await to_thread_cancel_safe(self._store.save, record)

    async def _rewind_executor(self, record, execution_context):
        from backend.workspace.executor_service import ExecutorWorkspaceService, record_executor_file_hash

        async with ExecutorWorkspaceService(execution_context) as service:
            record = self._qualify_executor_record(record, service)
            if record.metadata["environment_id"] != service.scope.environment_id or service.resolve(record.workspace_root) != service.cwd:
                raise ValueError("Checkpoint does not belong to the accepted execution environment and workspace.")
            restore = {service.resolve(item.path_uri): item for item in record.files}
            records = self._store.list_for_conversation(record.conversation_id, limit=None, strict=True) if record.conversation_id else []
            ordered = sorted({item.id: item for item in [*records, record]}.values(), key=lambda item: (item.created_at, item.id))
            chosen = next(index for index, item in enumerate(ordered) if item.id == record.id)
            for newer in ordered[chosen + 1:]:
                if "environment_id" not in newer.metadata:
                    if service.context.turn_environment.is_remote or service.resolve(newer.workspace_root) != service.cwd:
                        continue
                    newer = self._qualify_executor_record(newer, service)
                if newer.metadata.get("environment_id") != service.scope.environment_id or service.resolve(newer.workspace_root) != service.cwd:
                    continue
                for item in newer.files:
                    restore.setdefault(service.resolve(item.path_uri), item)
            # Phase 1: pre-validate write permissions and snapshot availability without
            # loading every restored file into memory at once (avoids OOM on multi-file rewinds).
            for path, item in restore.items():
                if not service.scope.resolve_access(path.uri).can_write:
                    raise PermissionError(f"Checkpoint restore write denied by current execution scope: {path.uri}")
                if item.existed:
                    await to_thread_cancel_safe(self._validate_restorable_snapshot, item)
            # Phase 2: stream one file at a time under the mutation lock and release bytes immediately.
            async with service.mutate(list(restore)):
                for path, item in restore.items():
                    if item.existed:
                        raw = await to_thread_cancel_safe(self._snapshot_bytes, item)
                        try:
                            await service.write_bytes(path, raw)
                        finally:
                            del raw
                    elif await service.metadata(path) is not None:
                        await service.remove(path)
                    record_executor_file_hash(execution_context, path.uri, None)
            return replace(record, paths=[item.path for item in restore.values()], files=list(restore.values()))

    @staticmethod
    def _qualify_executor_record(record, service):
        if "environment_id" in record.metadata:
            return record
        if service.context.turn_environment.is_remote or service.resolve(record.workspace_root) != service.cwd:
            raise ValueError("Legacy checkpoint has no identity for this execution environment.")
        return replace(record, workspace_root=service.cwd.uri,
            metadata={**record.metadata, "environment_id": service.scope.environment_id, "cwd_uri": service.cwd.uri},
            files=[replace(item, environment_id=service.scope.environment_id, path_uri=service.resolve(item.path).uri) for item in record.files])

    def _validate_restorable_snapshot(self, snapshot: CheckpointFileSnapshot) -> None:
        if snapshot.encoding == "skipped_too_large":
            raise CheckpointCorruptError(
                f"Checkpoint skipped oversized file (> {self._max_file_bytes} bytes) and cannot restore: {snapshot.path}"
            )
        if snapshot.blob:
            if not self._store.blob_exists(snapshot.blob):
                raise CheckpointCorruptError(f"Checkpoint blob is missing for: {snapshot.path}")
            return
        if snapshot.content is None:
            raise CheckpointCorruptError(f"Checkpoint does not contain restorable content for: {snapshot.path}")

    def _snapshot_bytes(self, snapshot):
        if snapshot.encoding == "skipped_too_large":
            raise CheckpointCorruptError(
                f"Checkpoint skipped oversized file (> {self._max_file_bytes} bytes) and cannot restore: {snapshot.path}"
            )
        if snapshot.blob:
            return self._store.read_blob(snapshot.blob)
        if snapshot.content is None:
            raise CheckpointCorruptError(f"Checkpoint does not contain restorable content for: {snapshot.path}")
        return base64.b64decode(snapshot.content, validate=True) if snapshot.encoding == "base64" else snapshot.content.encode(snapshot.encoding)

    def _snapshot_file(self, blob: str, path: Path) -> None:
        with path.open("rb") as source:
            self._store.write_blob_from_file(blob, source)

    def delete_matching_for_conversation(
        self,
        conversation_id: str,
        *,
        tool_call_ids: set[str] | None = None,
        after_timestamp: str | None = None,
    ) -> int:
        return self._store.delete_matching_for_conversation(
            conversation_id,
            tool_call_ids=tool_call_ids,
            after_timestamp=after_timestamp,
        )

    def get(self, checkpoint_id: str) -> CheckpointRecord | None:
        return self._store.get(checkpoint_id)

    def list_for_conversation(
        self,
        conversation_id: str,
        *,
        limit: int | None = 50,
    ) -> list[CheckpointRecord]:
        return self._store.list_for_conversation(conversation_id, limit=limit)

    def list_for_conversation_with_status(self, conversation_id: str, *, limit: int | None = 50) -> tuple[list[CheckpointRecord], CheckpointScanStatus]:
        return self._store.list_for_conversation_with_status(conversation_id, limit=limit)

    def delete_for_conversation(self, conversation_id: str) -> int:
        return self._store.delete_for_conversation(conversation_id)

    @staticmethod
    def _paths_for_tool(tool_name: str, args: dict[str, Any]) -> list[str]:
        if tool_name in {"write_file", "edit_file"}:
            value = args.get("file_path") or args.get("path") or ""
            return [str(value)] if str(value).strip() else []
        if tool_name == "notebook_edit":
            value = args.get("notebook_path") or ""
            return [str(value)] if str(value).strip() else []
        if tool_name == "apply_patch":
            from backend.tools.apply_patch_parser import ApplyPatchError, patch_target_paths

            try:
                return patch_target_paths(str(args.get("patch") or ""))
            except ApplyPatchError:
                return []
        return []

    @staticmethod
    def _resolve_target(root: Path, raw_path: str) -> tuple[Path, str]:
        """Return the file and the key it is recorded under.

        Files in the workspace are keyed relative to it. An authorized write
        outside it (the plan file, an edit in bypass mode) is keyed by its
        absolute path, so it is snapshotted and restored like any other file;
        whether such a write may happen at all is the permission checker's call.
        """
        candidate = Path(str(raw_path).strip())
        resolved = (candidate if candidate.is_absolute() else root / candidate).resolve()
        try:
            return resolved, resolved.relative_to(root).as_posix()
        except ValueError:
            return resolved, resolved.as_posix()

    def _restore_files(self, root: Path, snapshots: list[CheckpointFileSnapshot]) -> None:
        targets = [self._resolve_target(root, snapshot.path)[0] for snapshot in snapshots]
        # Rewind participates in the same multi-file mutation queue as normal
        # edits and patches.  Prepare/decode everything while the lock is held,
        # then publish each file atomically so readers never observe a partial
        # file.  The outer async method keeps the blocking filesystem work off
        # the event loop.
        with file_mutation_locks(targets):
            # Stage every file before publishing any of them. Invalid later
            # snapshots must not leave earlier targets partially rewound.
            with tempfile.TemporaryDirectory(prefix="minicode-checkpoint-") as staging:
                staged: list[Path | None] = []
                for index, snapshot in enumerate(snapshots):
                    if not snapshot.existed:
                        staged.append(None)
                        continue
                    staged_path = Path(staging) / str(index)
                    if snapshot.encoding == "skipped_too_large":
                        raise CheckpointCorruptError(
                            f"Checkpoint skipped oversized file (> {self._max_file_bytes} bytes) and cannot restore: {snapshot.path}"
                        )
                    if snapshot.blob:
                        with self._store.open_blob(snapshot.blob) as source:
                            with staged_path.open("wb") as destination:
                                shutil.copyfileobj(source, destination, length=1024 * 1024)
                    else:
                        if snapshot.content is None:
                            raise CheckpointCorruptError(f"Checkpoint does not contain restorable content for: {snapshot.path}")
                        if snapshot.encoding == "base64":
                            try:
                                raw = base64.b64decode(snapshot.content, validate=True)
                            except ValueError as exc:
                                raise ValueError(f"Checkpoint content is invalid for {snapshot.path}") from exc
                        else:
                            try:
                                raw = snapshot.content.encode(snapshot.encoding)
                            except (LookupError, UnicodeEncodeError) as exc:
                                raise ValueError(f"Checkpoint encoding is invalid for {snapshot.path}") from exc
                        staged_path.write_bytes(raw)
                    staged.append(staged_path)

                for target, snapshot, source_path in zip(targets, snapshots, staged, strict=True):
                    if snapshot.existed:
                        with source_path.open("rb") as source, atomic_file_writer(target) as destination:
                            shutil.copyfileobj(source, destination, length=1024 * 1024)
                    elif target.exists() and target.is_file():
                        target.unlink()
        from backend.tools.file_tools_common import invalidate_workspace_file_caches

        invalidate_workspace_file_caches(file_tree_changed=True, clear_file_state=True)
