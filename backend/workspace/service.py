from __future__ import annotations

import hashlib
import os
import shutil
import stat
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable
from urllib.parse import quote

from fastapi import HTTPException
from fastapi.responses import FileResponse

from backend.atomic_io import atomic_write_bytes, file_mutation_locks
from backend.security.sensitive_files import is_protected_write_path
from backend.media_types import media_type_for_path
from .file_preview import workspace_file_preview_payload
from .text_codec import DecodedText, TextCodecError, byte_hash, decode_text, encode_text

from .models import (
    WorkspaceDeleteResponse,
    WorkspaceFileResponse,
    WorkspacePathResponse,
    WorkspaceProjectIndexResponse,
    WorkspaceTreeEntry,
    WorkspaceTreeResponse,
)

WORKSPACE_IGNORED_NAMES = {
    ".git",
    ".venv",
    "venv",
    "node_modules",
    "__pycache__",
    "dist",
    "build",
}
WORKSPACE_IGNORED_SUFFIXES = {".pyc", ".pyo", ".pyd"}
WORKSPACE_MAX_FILE_BYTES = 2 * 1024 * 1024
WORKSPACE_MAX_PREVIEW_BYTES = 50 * 1024 * 1024


class WorkspaceService:
    def __init__(
        self,
        get_workspace_root: Callable[[], Path],
        max_file_bytes: int = WORKSPACE_MAX_FILE_BYTES,
    ) -> None:
        self._get_workspace_root = get_workspace_root
        self._max_file_bytes = max_file_bytes
        self._registered_editor_file: Path | None = None

    def register_editor_file(self, path: Path) -> None:
        self._registered_editor_file = path

    def _invalidate_derived_caches(self, *, file_tree_changed: bool, changed_paths: tuple[Path, ...]) -> None:
        """Publish committed editor mutations to the same caches used by tools."""
        from backend.tools.file_tools_common import invalidate_workspace_file_caches

        invalidate_workspace_file_caches(
            file_tree_changed=file_tree_changed,
            clear_file_state=True,
            changed_paths=changed_paths,
            workspace_root=self.workspace_root_path(),
        )

    def list_tree(self, path: str) -> WorkspaceTreeResponse:
        root = self.workspace_root_path()
        if not root.exists() or not root.is_dir():
            raise HTTPException(status_code=404, detail=f"Workspace folder is missing: {root}")
        target = self.resolve_workspace_path(path)
        if not target.exists():
            raise HTTPException(status_code=404, detail=f"Path not found: {path}")
        if not target.is_dir():
            raise HTTPException(status_code=400, detail="Path must point to a directory.")

        # os.scandir caches is_dir/is_file from the directory entry itself, so
        # a full listing costs one dirent walk instead of two stat calls per
        # child (iterdir + is_dir + lstat). On Windows this halves the syscalls
        # for large workspaces, which dominates the /tree latency.
        entries: list[WorkspaceTreeEntry] = []
        try:
            scanned = sorted(
                os.scandir(target),
                key=lambda candidate: (
                    not candidate.is_dir(follow_symlinks=False),
                    candidate.name.lower(),
                ),
            )
            for item in scanned:
                if self.should_skip_scandir_entry(item):
                    continue
                try:
                    entry_stat = item.stat(follow_symlinks=False)
                    is_dir = item.is_dir(follow_symlinks=False)
                except (FileNotFoundError, PermissionError):
                    continue
                entries.append(
                    WorkspaceTreeEntry(
                        name=item.name,
                        path=self.to_workspace_relative(
                            Path(item.path), follow_symlinks=False
                        ),
                        is_dir=is_dir,
                        size_bytes=None if is_dir else entry_stat.st_size,
                        modified_at=self.iso_timestamp(entry_stat.st_mtime),
                        has_children=is_dir and self.directory_has_visible_children(Path(item.path)),
                    )
                )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=f"Permission denied: {path}") from exc

        return WorkspaceTreeResponse(
            workspace_root=str(self.workspace_root_path()),
            requested_path=self.to_workspace_relative(target),
            entries=entries,
        )

    def read_file(self, path: str, *, encoding: str | None = None) -> WorkspaceFileResponse:
        target = self.resolve_workspace_path(path)
        self.ensure_editor_file_allowed(
            self.workspace_root_path() / self.normalize_workspace_relative(path),
            resolved_path=target,
        )
        if not target.exists():
            raise HTTPException(status_code=404, detail=f"Path not found: {path}")
        if not target.is_file():
            raise HTTPException(status_code=400, detail="Path must point to a file.")

        return self._read_file_snapshot(target, self.workspace_root_path(), path, encoding=encoding)

    def read_indexed_file(
        self,
        path: Path,
        *,
        root: Path,
        application_roots: tuple[Path, ...],
    ) -> WorkspaceFileResponse:
        """Recheck a scanned file's real target using this index request's roots."""
        return self._read_indexed_file_snapshot(path, root=root, application_roots=application_roots)[0]

    def _read_indexed_file_snapshot(
        self, path: Path, *, root: Path, application_roots: tuple[Path, ...],
    ) -> tuple[WorkspaceFileResponse, os.stat_result]:
        target = self._indexed_read_target(path, root=root, application_roots=application_roots)
        return self._read_file_snapshot_with_stat(target, root, path.relative_to(root).as_posix())

    def read_indexed_text(
        self, path: Path, *, root: Path, application_roots: tuple[Path, ...],
    ) -> tuple[str, os.stat_result]:
        """Same checks and bounds as read_indexed_file, without building a snapshot.

        Batch scanners that discard most files use this to avoid hashing and
        re-resolving content that never reaches the response.
        """
        target = self._indexed_read_target(path, root=root, application_roots=application_roots)
        content, _raw_size, metadata = self._read_bounded_text(target, path.relative_to(root).as_posix())
        return content, metadata

    def _indexed_read_target(self, path: Path, *, root: Path, application_roots: tuple[Path, ...]) -> Path:
        target = path.resolve()
        if target != root and root not in target.parents:
            raise HTTPException(status_code=400, detail="Path is outside workspace root.")
        self.ensure_not_sensitive_file(path, application_roots=application_roots, resolved_path=target)
        self.ensure_not_sensitive_file(target, application_roots=application_roots, resolved_path=target)
        return target

    def _read_file_snapshot(self, target: Path, root: Path, requested_path: str, *, encoding: str | None = None) -> WorkspaceFileResponse:
        return self._read_file_snapshot_with_stat(target, root, requested_path, encoding=encoding)[0]

    @staticmethod
    def _decode_editor_bytes(raw: bytes, encoding: str | None = None) -> DecodedText:
        try:
            return decode_text(raw, encoding)
        except TextCodecError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error

    @staticmethod
    def _editor_content_hash(content: str) -> str:
        try:
            return WorkspaceService.content_hash(content)
        except UnicodeEncodeError as error:
            raise HTTPException(status_code=400, detail="Content is not valid Unicode text.") from error

    def _read_bounded_text(self, target: Path, requested_path: str) -> tuple[str, int, os.stat_result]:
        # Batch scanners retain their existing strict UTF-8 boundary.
        raw, raw_size, metadata = self._read_bounded_text_bytes(target, requested_path)
        try:
            content = raw.decode("utf-8")
        except UnicodeDecodeError as error:
            raise HTTPException(status_code=400, detail="Only UTF-8 text files are supported.") from error
        return content, raw_size, metadata

    def _read_bounded_decoded_text(
        self, target: Path, requested_path: str, *, encoding: str | None = None,
    ) -> tuple[DecodedText, int, os.stat_result]:
        raw, raw_size, metadata = self._read_bounded_text_bytes(target, requested_path)
        return self._decode_editor_bytes(raw, encoding), raw_size, metadata

    def _read_bounded_text_bytes(self, target: Path, requested_path: str) -> tuple[bytes, int, os.stat_result]:
        try:
            with target.open("rb") as handle:
                stat = os.fstat(handle.fileno())
                raw = handle.read(self._max_file_bytes + 1)
            if len(raw) > self._max_file_bytes:
                raise HTTPException(
                    status_code=413,
                    detail=(
                        "File is too large. "
                        f"Max supported size is {self._max_file_bytes} bytes."
                    ),
                )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=f"Permission denied: {requested_path}") from exc
        return raw, len(raw), stat

    def _read_file_snapshot_with_stat(
        self, target: Path, root: Path, requested_path: str, *, encoding: str | None = None,
    ) -> tuple[WorkspaceFileResponse, os.stat_result]:
        decoded, raw_size, stat = self._read_bounded_decoded_text(target, requested_path, encoding=encoding)
        snapshot = WorkspaceFileResponse(
            workspace_root=str(root),
            path=self.to_workspace_relative(target),
            name=target.name,
            content=decoded.content,
            content_hash=self._editor_content_hash(decoded.content),
            encoding=decoded.encoding,
            byte_hash=decoded.byte_hash,
            size_bytes=raw_size,
            modified_at=self.iso_timestamp(stat.st_mtime),
            language_hint=self.infer_language_hint(target),
        )
        return snapshot, stat

    def project_index(self, *, include_dependencies: bool = False) -> WorkspaceProjectIndexResponse:
        from .project_index import build_project_index

        return build_project_index(self, include_dependencies=include_dependencies)

    def raw_file_response(self, path: str) -> FileResponse:
        self.ensure_not_sensitive_file(
            self.resolve_workspace_path(path, follow_final_symlink=False)
        )
        target = self.resolve_workspace_path(path)
        if not target.exists():
            raise HTTPException(status_code=404, detail=f"Path not found: {path}")
        if not target.is_file():
            raise HTTPException(status_code=400, detail="Path must point to a file.")
        self.ensure_not_sensitive_file(target)
        media_type = media_type_for_path(target)
        ascii_name = target.name.encode("ascii", errors="ignore").decode("ascii").replace('"', "") or "file"
        disposition = f"inline; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(target.name)}"
        return FileResponse(target, media_type=media_type, headers={
            "Content-Disposition": disposition,
            "Cache-Control": "no-cache",
        })

    def preview_file(self, path: str) -> dict[str, object]:
        """Build the same bounded preview payload used for uploaded files.

        This keeps generated workspace deliverables in the application preview
        surface as well; the raw endpoint remains the native image/PDF stream.
        """
        self.ensure_not_sensitive_file(
            self.resolve_workspace_path(path, follow_final_symlink=False)
        )
        target = self.resolve_workspace_path(path)
        if not target.exists():
            raise HTTPException(status_code=404, detail=f"Path not found: {path}")
        if not target.is_file():
            raise HTTPException(status_code=400, detail="Path must point to a file.")
        self.ensure_not_sensitive_file(target)

        try:
            with target.open("rb") as handle:
                raw_content = handle.read(WORKSPACE_MAX_PREVIEW_BYTES + 1)
            if len(raw_content) > WORKSPACE_MAX_PREVIEW_BYTES:
                raise HTTPException(
                    status_code=413,
                    detail=(
                        "File is too large. "
                        "Max supported preview size is 50 MB."
                    ),
                )
        except HTTPException:
            raise
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=f"Permission denied: {path}") from exc
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"Failed to read file: {exc}") from exc

        return workspace_file_preview_payload(target.name, self.to_workspace_relative(target), raw_content)

    def write_file(self, path: str, content: str) -> WorkspaceFileResponse:
        self.ensure_write_allowed(self.resolve_workspace_path(path, follow_final_symlink=False))
        target = self.resolve_workspace_path(path)
        self.ensure_write_allowed(target)
        try:
            with file_mutation_locks([target]):
                if target.exists() and target.is_dir():
                    raise HTTPException(status_code=400, detail="Cannot write content into a directory path.")
                if target.exists():
                    raise HTTPException(
                        status_code=409,
                        detail="File already exists. Use compare-write with the latest content hash.",
                    )
                atomic_write_bytes(target, content.encode("utf-8"), overwrite=False)
                stat = target.stat()
        except HTTPException:
            raise
        except FileExistsError as exc:
            raise HTTPException(
                status_code=409,
                detail="File was created concurrently. Use compare-write with the latest content hash.",
            ) from exc
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=f"Permission denied: {path}") from exc
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"Failed to write file: {exc}") from exc

        self._invalidate_derived_caches(file_tree_changed=True, changed_paths=(target,))

        return WorkspaceFileResponse(
            workspace_root=str(self.workspace_root_path()),
            path=self.to_workspace_relative(target),
            name=target.name,
            content=content,
            content_hash=self.content_hash(content),
            size_bytes=stat.st_size,
            modified_at=self.iso_timestamp(stat.st_mtime),
            language_hint=self.infer_language_hint(target),
        )

    def compare_and_write_file(
        self, path: str, expected_hash: str, content: str, *, encoding: str | None = None,
        source_encoding: str | None = None, expected_byte_hash: str | None = None,
    ) -> WorkspaceFileResponse:
        target = self.resolve_workspace_path(path)
        self.ensure_editor_file_allowed(
            self.workspace_root_path() / self.normalize_workspace_relative(path),
            operation="modify",
            resolved_path=target,
        )
        normalized_expected = (expected_hash or "").strip().lower()
        try:
            with file_mutation_locks([target]):
                if target.exists() and target.is_dir():
                    raise HTTPException(status_code=400, detail="Cannot write content into a directory path.")
                file_existed_before_write = target.exists()
                if target.exists():
                    raw = target.read_bytes()
                else:
                    raw = None
                actual_byte_hash = byte_hash(raw) if raw is not None else ""
                if expected_byte_hash is not None and actual_byte_hash != expected_byte_hash.strip().lower():
                    raise HTTPException(status_code=409, detail={
                        "message": "File has changed on disk.", "path": self.to_workspace_relative(target),
                        "expected_byte_hash": expected_byte_hash, "actual_byte_hash": actual_byte_hash,
                    })
                current_content = self._decode_editor_bytes(raw, source_encoding).content if raw is not None else None
                current_hash = self._editor_content_hash(current_content) if current_content is not None else ""

                if current_hash != normalized_expected:
                    raise HTTPException(
                        status_code=409,
                        detail={
                            "message": "File has changed on disk.",
                            "path": self.to_workspace_relative(target),
                            "expected_hash": normalized_expected,
                            "actual_hash": current_hash,
                        },
                    )

                try:
                    encoded = encode_text(content, encoding)
                except TextCodecError as error:
                    raise HTTPException(status_code=400, detail=str(error)) from error
                disk_content = encoded.content if encoding is not None else content
                disk_content_hash = self._editor_content_hash(disk_content)
                atomic_write_bytes(target, encoded.raw)
                stat = target.stat()
        except HTTPException:
            raise
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=f"Permission denied: {path}") from exc
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"Failed to write file: {exc}") from exc

        self._invalidate_derived_caches(
            changed_paths=(target,),
            file_tree_changed=not file_existed_before_write or target.name == ".gitignore"
        )

        try:
            from .timeline import record_file_snapshot

            ws_root = self.workspace_root_path()
            rel_path = self.to_workspace_relative(target)
            if file_existed_before_write and current_content is not None and current_content != disk_content:
                record_file_snapshot(ws_root, rel_path, current_content, source="before_save")
            record_file_snapshot(ws_root, rel_path, disk_content, source="save")
        except Exception:
            pass

        return WorkspaceFileResponse(
            workspace_root=str(self.workspace_root_path()),
            path=self.to_workspace_relative(target),
            name=target.name,
            content=disk_content,
            content_hash=disk_content_hash,
            encoding=encoded.encoding,
            byte_hash=encoded.byte_hash,
            size_bytes=stat.st_size,
            modified_at=self.iso_timestamp(stat.st_mtime),
            language_hint=self.infer_language_hint(target),
        )

    def create_directory(self, path: str) -> WorkspacePathResponse:
        self.ensure_write_allowed(self.resolve_workspace_path(path, follow_final_symlink=False))
        target = self.resolve_workspace_path(path)
        try:
            with file_mutation_locks([target]):
                if target.exists():
                    raise HTTPException(status_code=409, detail=f"Path already exists: {path}")
                target.mkdir(parents=True, exist_ok=False)
        except HTTPException:
            raise
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=f"Permission denied: {path}") from exc
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"Failed to create directory: {exc}") from exc

        self._invalidate_derived_caches(file_tree_changed=True, changed_paths=(target,))

        return self.workspace_path_payload(target)

    def rename_path(self, path: str, new_path: str) -> WorkspacePathResponse:
        source = self.resolve_workspace_path(path, follow_final_symlink=False)
        destination = self.resolve_workspace_path(new_path, follow_final_symlink=False)

        self.ensure_write_allowed(source)
        self.ensure_write_allowed(destination)

        self.ensure_not_workspace_root(source)
        self.ensure_not_workspace_root(destination)

        try:
            with file_mutation_locks([source, destination]):
                if not source.exists() and not source.is_symlink():
                    raise HTTPException(status_code=404, detail=f"Path not found: {path}")
                if (destination.exists() or destination.is_symlink()) and not (
                    source == destination and source.samefile(destination)
                ):
                    raise HTTPException(status_code=409, detail=f"Target already exists: {new_path}")
                destination.parent.mkdir(parents=True, exist_ok=True)
                source.rename(destination)
        except HTTPException:
            raise
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=f"Permission denied: {path}") from exc
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"Failed to rename path: {exc}") from exc

        self._invalidate_derived_caches(file_tree_changed=True, changed_paths=(source, destination))

        return self.workspace_path_payload(destination)

    def copy_path(self, path: str, new_path: str) -> WorkspacePathResponse:
        source = self.resolve_workspace_path(path, follow_final_symlink=False)
        destination = self.resolve_workspace_path(new_path, follow_final_symlink=False)

        self.ensure_not_sensitive_file(source, operation="read", resolved_path=source)
        self.ensure_write_allowed(destination)

        self.ensure_not_workspace_root(source)
        self.ensure_not_workspace_root(destination)

        try:
            with file_mutation_locks([source, destination]):
                if not source.exists() and not source.is_symlink():
                    raise HTTPException(status_code=404, detail=f"Path not found: {path}")
                if destination.exists() or destination.is_symlink():
                    raise HTTPException(status_code=409, detail=f"Target already exists: {new_path}")
                if source.is_dir() and not source.is_symlink():
                    if destination == source or source in destination.parents:
                        raise HTTPException(status_code=400, detail=f"Cannot copy directory into itself: {path}")
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copytree(source, destination, symlinks=True)
                elif source.is_symlink():
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    os.symlink(os.readlink(source), destination)
                else:
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(source, destination)
        except HTTPException:
            raise
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=f"Permission denied: {path}") from exc
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"Failed to copy path: {exc}") from exc

        self._invalidate_derived_caches(file_tree_changed=True, changed_paths=(destination,))

        return self.workspace_path_payload(destination)

    def delete_path(self, path: str, recursive: bool) -> WorkspaceDeleteResponse:
        target = self.resolve_workspace_path(path, follow_final_symlink=False)
        self.ensure_not_workspace_root(target)
        self.ensure_write_allowed(target)

        is_dir = False
        try:
            with file_mutation_locks([target]):
                if not target.exists() and not target.is_symlink():
                    raise HTTPException(status_code=404, detail=f"Path not found: {path}")

                relative_path = self.to_workspace_relative(target, follow_symlinks=False)
                is_dir = target.is_dir() and not target.is_symlink()
                if target.is_symlink():
                    target.unlink()
                elif is_dir:
                    if recursive:
                        shutil.rmtree(target)
                    else:
                        target.rmdir()
                else:
                    target.unlink()
        except HTTPException:
            raise
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=f"Permission denied: {path}") from exc
        except OSError as exc:
            if is_dir and not recursive:
                raise HTTPException(
                    status_code=409,
                    detail="Directory is not empty. Retry with recursive=true.",
                ) from exc
            raise HTTPException(status_code=500, detail=f"Failed to delete path: {exc}") from exc

        self._invalidate_derived_caches(file_tree_changed=True, changed_paths=(target,))

        return WorkspaceDeleteResponse(
            workspace_root=str(self.workspace_root_path()),
            path=relative_path,
            deleted=True,
            is_dir=is_dir,
        )

    def workspace_root_path(self) -> Path:
        return self._get_workspace_root().resolve()

    @staticmethod
    def normalize_workspace_relative(path_value: str) -> str:
        raw = (path_value or ".").strip().replace("\\", "/")
        if raw.startswith("./") and len(raw) > 2:
            raw = raw[2:]
        if len(raw) > 1 and not (len(raw) == 3 and raw[1:3] == ":/"):
            raw = raw.rstrip("/")
        return raw or "."

    def resolve_workspace_path(
        self,
        path_value: str,
        *,
        follow_final_symlink: bool = True,
    ) -> Path:
        root = self.workspace_root_path()
        relative = self.normalize_workspace_relative(path_value)
        lexical = root / relative
        if follow_final_symlink or lexical == root or lexical.name == "..":
            candidate = lexical.resolve()
        else:
            candidate = lexical.parent.resolve() / lexical.name
        if candidate != root and root not in candidate.parents and candidate != self._registered_editor_file:
            raise HTTPException(status_code=400, detail="Path is outside workspace root.")
        return candidate

    def to_workspace_relative(self, path: Path, *, follow_symlinks: bool = True) -> str:
        root = self.workspace_root_path()
        resolved = path.resolve() if follow_symlinks else path.absolute()
        if resolved == root:
            return "."
        if resolved == self._registered_editor_file:
            return str(resolved)
        try:
            return resolved.relative_to(root).as_posix()
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Path is outside workspace root.") from exc

    @staticmethod
    def should_skip_entry(path: Path) -> bool:
        name = path.name
        if name in WORKSPACE_IGNORED_NAMES:
            return True
        if path.is_file() and path.suffix.lower() in WORKSPACE_IGNORED_SUFFIXES:
            return True
        return False

    @staticmethod
    def should_skip_scandir_entry(entry: os.DirEntry[str]) -> bool:
        """Name-first twin of :meth:`should_skip_entry` for scandir walks.

        Uses the DirEntry's cached ``is_file`` so the compiled-suffix rule does
        not cost an extra stat per child on Windows.
        """
        name = entry.name
        if name in WORKSPACE_IGNORED_NAMES:
            return True
        try:
            if entry.is_file(follow_symlinks=False) and os.path.splitext(name)[1].lower() in WORKSPACE_IGNORED_SUFFIXES:
                return True
        except OSError:
            return False
        return False

    @staticmethod
    def iso_timestamp(epoch_seconds: float) -> str:
        return datetime.fromtimestamp(epoch_seconds, tz=timezone.utc).isoformat()

    def directory_has_visible_children(self, path: Path) -> bool:
        if path.is_symlink():
            return False
        try:
            # Early-exit scandir walk: stops at the first visible child and
            # reuses cached dirent flags instead of statting every entry.
            with os.scandir(path) as it:
                for entry in it:
                    if not self.should_skip_scandir_entry(entry):
                        return True
        except Exception:
            return False
        return False

    @staticmethod
    def infer_language_hint(path: Path) -> str:
        ext = path.suffix.lower()
        mapping = {
            ".py": "python",
            ".ts": "typescript",
            ".tsx": "typescriptreact",
            ".js": "javascript",
            ".jsx": "javascriptreact",
            ".json": "json",
            ".md": "markdown",
            ".css": "css",
            ".scss": "scss",
            ".html": "html",
            ".yml": "yaml",
            ".yaml": "yaml",
            ".toml": "toml",
            ".sh": "shellscript",
            ".ps1": "powershell",
            ".go": "go",
            ".rs": "rust",
            ".java": "java",
            ".c": "c",
            ".cpp": "cpp",
        }
        return mapping.get(ext, "plaintext")

    @staticmethod
    def content_hash(content: str) -> str:
        return hashlib.sha256(content.encode("utf-8")).hexdigest()

    def ensure_not_workspace_root(self, path: Path) -> None:
        if path.resolve() == self.workspace_root_path():
            raise HTTPException(status_code=400, detail="Operation on workspace root is not allowed.")

    def ensure_editor_file_allowed(
        self,
        path: Path,
        *,
        operation: str = "read",
        resolved_path: Path | None = None,
    ) -> None:
        """Allow the user's preview config in the GUI without widening agent access."""
        root = self.workspace_root_path()
        target = path.resolve() if resolved_path is None else resolved_path
        if path == self._registered_editor_file and target == self._registered_editor_file:
            return
        launch_path = root / ".minicode" / "launch.json"
        if path == launch_path and target == launch_path:
            self.ensure_not_sensitive_file(root, operation=operation)
            return
        if operation == "read":
            tasks_path = root / ".vscode" / "tasks.json"
            if path == tasks_path and target == tasks_path:
                self.ensure_not_sensitive_file(root, operation=operation)
                return
        self.ensure_not_sensitive_file(path, operation=operation, resolved_path=target)
        self.ensure_not_sensitive_file(target, operation=operation, resolved_path=target)

    @staticmethod
    def ensure_not_sensitive_file(
        path: Path,
        *,
        operation: str = "read",
        application_roots: tuple[Path, ...] | None = None,
        resolved_path: Path | None = None,
    ) -> None:
        if is_protected_write_path(path, application_roots=application_roots, resolved_path=resolved_path):
            raise HTTPException(
                status_code=403,
                detail=f"Refusing to {operation} protected path.",
            )

    @staticmethod
    def ensure_write_allowed(path: Path) -> None:
        """Apply the same protected-path chokepoint as agent file tools."""
        WorkspaceService.ensure_not_sensitive_file(path, operation="modify")

    def workspace_path_payload(self, path: Path) -> WorkspacePathResponse:
        metadata = path.lstat()
        is_dir = stat.S_ISDIR(metadata.st_mode)
        return WorkspacePathResponse(
            workspace_root=str(self.workspace_root_path()),
            path=self.to_workspace_relative(path, follow_symlinks=False),
            name=path.name,
            is_dir=is_dir,
            size_bytes=None if is_dir else metadata.st_size,
            modified_at=self.iso_timestamp(metadata.st_mtime),
        )
