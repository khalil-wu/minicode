from __future__ import annotations

import json
import logging
import re
import threading
import time
from pathlib import Path
from typing import Any

from backend.config import DATA_ROOT
from backend.atomic_io import atomic_write_text, file_mutation_locks
from backend.owner_scope import (
    OwnerScope,
    grant_owner_scope,
    normalize_owner_scopes,
    owner_scope_matches,
    remove_conversation_scopes,
)


ATTACHMENT_DATA_DIR = DATA_ROOT / "attachments"
ATTACHMENT_INDEX_FILE = "index.json"
ATTACHMENT_INDEX_VERSION = 2
ARTIFACT_ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")
# Upload size limits are enforced in bytes on the wire (api/routes_chat.py)
# and in characters once content has been decoded into text (below). Keeping
# the two units distinct prevents a UTF-8 multi-byte file from being measured
# against the wrong yardstick.
MAX_ATTACHMENT_CONTENT_BYTES = 50 * 1024 * 1024
MAX_ATTACHMENT_CONTENT_CHARS = 50 * 1024 * 1024
MAX_ATTACHMENT_METADATA_CHARS = 256 * 1024
MAX_ATTACHMENT_NATIVE_DATA_CHARS = ((MAX_ATTACHMENT_CONTENT_CHARS + 2) // 3) * 4
OWNER_SCOPE_VERSION = 1
logger = logging.getLogger(__name__)


def _metadata_owner_scopes(metadata: dict[str, Any]) -> tuple[OwnerScope, ...]:
    raw_conversation_ids = metadata.get("conversation_ids")
    conversation_ids = (
        [str(value) for value in raw_conversation_ids]
        if isinstance(raw_conversation_ids, list)
        else []
    )
    strict = (
        "owner_scopes" in metadata
        or metadata.get("owner_scope_version") is not None
    )
    return normalize_owner_scopes(
        metadata.get("owner_scopes"),
        conversation_id=str(metadata.get("conversation_id") or ""),
        conversation_ids=conversation_ids,
        workspace_root=metadata.get("workspace_root"),
        strict=strict,
    )


def _attachment_owner_matches(
    scopes: tuple[OwnerScope, ...],
    conversation_id: str,
    workspace_root: str,
) -> bool:
    """Require one exact conversation/workspace grant for attachment bytes.

    Uploaded native data is private input, not an ambient conversation cache.
    Matching only a conversation id would let a conversation rebound to a
    different workspace read the old workspace's attachment body.  Align with
    ArtifactStore and the MiniCode owner boundary: a fork or intentional
    workspace migration must add an explicit composite grant first.
    """

    return owner_scope_matches(scopes, conversation_id, workspace_root)


def _write_owner_scopes(
    metadata: dict[str, Any],
    scopes: tuple[OwnerScope, ...],
) -> None:
    """Persist composite grants and keep legacy projections readable."""

    owners = list(
        dict.fromkeys(scope.conversation_id for scope in scopes if scope.conversation_id)
    )
    metadata["owner_scope_version"] = OWNER_SCOPE_VERSION
    metadata["owner_scopes"] = [scope.to_json() for scope in scopes]
    metadata["conversation_id"] = owners[0] if owners else ""
    metadata["conversation_ids"] = owners
    metadata["workspace_root"] = scopes[0].workspace_root if scopes else ""


class AttachmentStore:
    """Durable attachment content store for uploaded files."""

    def __init__(self, base_dir: Path | None = None) -> None:
        self._base_dir = Path(base_dir or ATTACHMENT_DATA_DIR)
        self._base_dir.mkdir(parents=True, exist_ok=True)
        self._index_path = self._base_dir / ATTACHMENT_INDEX_FILE
        self._lock = threading.RLock()
        self._index_ready = False
        self._index = self._load_index()

    def save(
        self,
        *,
        artifact_id: str,
        content: str,
        metadata: dict[str, Any] | None = None,
        native_data: str = "",
    ) -> None:
        safe_id = self._safe_artifact_id(artifact_id)
        if len(content) > MAX_ATTACHMENT_CONTENT_CHARS:
            raise ValueError("Attachment content exceeds the 50 MB limit.")
        normalized_metadata = dict(metadata or {})
        normalized_metadata.setdefault("created_at", time.time())
        owner_scopes = _metadata_owner_scopes(normalized_metadata)
        if owner_scopes:
            _write_owner_scopes(normalized_metadata, owner_scopes)
        metadata_payload = json.dumps(normalized_metadata, ensure_ascii=False)
        if len(metadata_payload) > MAX_ATTACHMENT_METADATA_CHARS:
            raise ValueError("Attachment metadata exceeds the 256 KB limit.")
        if len(native_data) > MAX_ATTACHMENT_NATIVE_DATA_CHARS:
            raise ValueError("Attachment native data exceeds the 50 MB limit.")
        payload = {
            "artifact_id": safe_id,
            "content": content,
            "metadata": json.loads(metadata_payload),
        }
        if native_data:
            payload["native_data"] = native_data
        path = self._path_for(safe_id)
        # Publish the attachment and its lookup aliases as one serialized
        # operation. The process-wide path lock is required because each
        # websocket/session owns its own AttachmentStore instance; an
        # instance-local lock would still let two sessions overwrite a stale
        # index.json snapshot.
        with self._lock, file_mutation_locks([self._index_path, path]):
            self._index = self._load_index()
            if not self._index_ready:
                self._rebuild_index()
            atomic_write_text(path, json.dumps(payload, ensure_ascii=False, indent=2))
            self._remove_index_id(safe_id)
            self._index_payload(payload)
            self._persist_index()

    def get(self, artifact_id: str, *, conversation_id: str = "", workspace_root: str = "") -> str | None:
        payload = self.get_payload(
            artifact_id,
            conversation_id=conversation_id,
            workspace_root=workspace_root,
        )
        if payload is None:
            return None
        return str(payload.get("content") or "")

    def get_payload(
        self,
        artifact_id: str,
        *,
        conversation_id: str = "",
        workspace_root: str = "",
    ) -> dict[str, Any] | None:
        try:
            path = self._path_for(artifact_id)
        except ValueError:
            return None
        if not path.exists():
            return None
        payload = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(payload, dict):
            return None
        metadata = payload.get("metadata")
        metadata = metadata if isinstance(metadata, dict) else {}
        try:
            scopes = _metadata_owner_scopes(metadata)
        except (TypeError, ValueError):
            return None
        if not _attachment_owner_matches(scopes, conversation_id, workspace_root):
            return None
        return payload

    def get_metadata(
        self,
        artifact_id: str,
        *,
        conversation_id: str = "",
        workspace_root: str = "",
    ) -> dict[str, Any]:
        payload = self.get_payload(
            artifact_id,
            conversation_id=conversation_id,
            workspace_root=workspace_root,
        )
        metadata = payload.get("metadata") if payload else None
        return dict(metadata) if isinstance(metadata, dict) else {}

    def list_metadata(
        self, *, conversation_id: str, workspace_root: str,
        read_errors: list[tuple[str, Exception]] | None = None,
    ) -> list[tuple[str, dict[str, Any]]]:
        """Return healthy owned records and explicitly report an incomplete inventory."""
        failures: list[tuple[str, Exception]] = []
        with self._lock, file_mutation_locks([self._index_path]):
            self._index = self._load_index()
            if not self._index_ready:
                self._rebuild_index(read_errors=failures)
            artifact_ids = {artifact_id for ids in self._index.values() for artifact_id in ids}
        items = []
        for artifact_id in artifact_ids:
            try:
                metadata = self.get_metadata(artifact_id, conversation_id=conversation_id, workspace_root=workspace_root)
            except (OSError, ValueError, UnicodeError) as exc:
                failures.append((artifact_id, exc))
                continue
            if metadata:
                items.append((artifact_id, metadata))
        if read_errors is None:
            self._raise_read_errors(failures)
        else:
            read_errors.extend(failures)
        return items

    def update_extraction(
        self,
        artifact_id: str,
        parsed: dict[str, Any],
        *,
        conversation_id: str,
        workspace_root: str,
    ) -> str | None:
        """Refresh derived text without changing bytes, aliases, or owner grants."""
        content = str(parsed["full_text"])
        if len(content) > MAX_ATTACHMENT_CONTENT_CHARS:
            raise ValueError("Attachment content exceeds the 50 MB limit.")
        path = self._path_for(artifact_id)
        with self._lock, file_mutation_locks([path]):
            payload = self.get_payload(artifact_id, conversation_id=conversation_id, workspace_root=workspace_root)
            if payload is None:
                return None
            payload["content"] = content
            attachment = payload["metadata"].setdefault("attachment", {})
            attachment.update({
                "parse_error": str(parsed.get("parse_error") or ""),
                "parse_warning": str(parsed.get("parse_warning") or ""),
                "page_count": int(parsed.get("pages") or 0),
                "title": str(parsed.get("title") or attachment.get("title") or ""),
                "summary": str(parsed.get("summary") or attachment.get("summary") or ""),
            })
            atomic_write_text(path, json.dumps(payload, ensure_ascii=False, indent=2))
            return payload["content"]

    def get_native_data(
        self,
        artifact_id: str,
        *,
        conversation_id: str = "",
        workspace_root: str = "",
    ) -> str | None:
        payload = self.get_payload(
            artifact_id,
            conversation_id=conversation_id,
            workspace_root=workspace_root,
        )
        if payload is None:
            return None
        native_data = payload.get("native_data")
        return str(native_data) if isinstance(native_data, str) and native_data else None

    def find_payload(
        self,
        ref: str,
        *,
        conversation_id: str = "",
        workspace_root: str = "",
    ) -> dict[str, Any] | None:
        """Find an uploaded attachment by artifact_id, doc_id, or file name."""
        needle = str(ref or "").strip()
        if not needle:
            return None

        payload = self.get_payload(needle, conversation_id=conversation_id, workspace_root=workspace_root)
        if payload is not None:
            return payload

        with self._lock, file_mutation_locks([self._index_path]):
            self._index = self._load_index()
            failures: list[tuple[str, Exception]] = []
            if not self._index_ready:
                self._rebuild_index(read_errors=failures)
            candidates = self._index.get(needle.casefold(), [])
        for identifier, error in failures:
            logger.error("Attachment alias rebuild failed for %s: %s", identifier, error)
        for indexed_id in candidates:
            payload = self.get_payload(indexed_id, conversation_id=conversation_id, workspace_root=workspace_root)
            if payload is not None:
                return payload
        self._raise_read_errors(failures)
        return None

    def _load_index(self) -> dict[str, list[str]]:
        self._index_ready = False
        try:
            payload = json.loads(self._index_path.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError):
            return {}
        if not isinstance(payload, dict) or payload.get("version") != ATTACHMENT_INDEX_VERSION:
            return {}
        aliases = payload.get("aliases")
        if not isinstance(aliases, dict) or any(
            not isinstance(ids, list) or any(not isinstance(value, str) for value in ids)
            for ids in aliases.values()
        ):
            return {}
        self._index_ready = True
        return aliases

    def _remove_index_id(self, artifact_id: str) -> None:
        for ref in list(self._index):
            remaining = [candidate for candidate in self._index[ref] if candidate != artifact_id]
            if remaining:
                self._index[ref] = remaining
            else:
                del self._index[ref]

    def _index_payload(self, payload: dict[str, Any]) -> None:
        artifact_id = str(payload.get("artifact_id") or "").strip()
        if not artifact_id:
            return
        refs = {artifact_id}
        metadata = payload.get("metadata")
        attachment = metadata.get("attachment") if isinstance(metadata, dict) else None
        if isinstance(attachment, dict):
            refs.update(
                str(attachment.get(key) or "").strip()
                for key in ("doc_id", "artifact_id", "file_name")
            )
        for ref in {value.casefold() for value in refs if value}:
            self._index.setdefault(ref, []).insert(0, artifact_id)

    def _persist_index(self) -> None:
        atomic_write_text(
            self._index_path,
            json.dumps(
                {"version": ATTACHMENT_INDEX_VERSION, "aliases": self._index},
                ensure_ascii=False,
                separators=(",", ":"),
            ),
        )

    def _rebuild_index(self, *, read_errors: list[tuple[str, Exception]] | None = None) -> None:
        self._index = {}
        self._index_ready = False
        failures: list[tuple[str, Exception]] = []
        candidates: list[tuple[int, Path]] = []
        for path in self._base_dir.glob("*.json"):
            if path == self._index_path:
                continue
            try:
                candidates.append((path.stat().st_mtime_ns, path))
            except FileNotFoundError:
                continue
            except OSError as exc:
                failures.append((path.stem, exc))
        for _, path in sorted(candidates, key=lambda item: (item[0], item[1].name)):
            try:
                candidate = json.loads(path.read_text(encoding="utf-8"))
                if not isinstance(candidate, dict):
                    raise ValueError("Stored attachment must be an object")
                self._index_payload(candidate)
            except FileNotFoundError:
                continue
            except (OSError, ValueError, UnicodeError) as exc:
                failures.append((path.stem, exc))
        # The aliases are derived. Publishing a partial rebuild would hide a
        # corrupt original permanently, so only complete rebuilds replace it.
        if not failures:
            self._persist_index()
            self._index_ready = True
        if read_errors is None:
            self._raise_read_errors(failures)
        else:
            read_errors.extend(failures)

    @staticmethod
    def _raise_read_errors(failures: list[tuple[str, Exception]]) -> None:
        errors = list(dict(failures).values())
        if len(errors) == 1:
            raise errors[0]
        if errors:
            raise ExceptionGroup("Some attachment records could not be processed", errors)

    def resolve_content(
        self,
        ref: str,
        *,
        conversation_id: str = "",
        workspace_root: str = "",
    ) -> tuple[str, str, dict[str, Any]] | None:
        """Resolve an attachment reference to artifact_id, content, and metadata."""
        payload = self.find_payload(ref, conversation_id=conversation_id, workspace_root=workspace_root)
        if payload is None:
            return None
        artifact_id = str(payload.get("artifact_id") or "").strip()
        content = str(payload.get("content") or "")
        metadata = payload.get("metadata")
        return artifact_id, content, dict(metadata) if isinstance(metadata, dict) else {}

    def get_preview(
        self,
        artifact_id: str,
        lines: int = 5,
        *,
        conversation_id: str = "",
        workspace_root: str = "",
    ) -> str | None:
        payload = self.get_payload(
            artifact_id,
            conversation_id=conversation_id,
            workspace_root=workspace_root,
        )
        if payload is None:
            return None
        # Native-only image/document attachments have no textual preview.
        # Do not turn their empty storage field into a misleading successful
        # preview; callers should use ``get_native_data``/the artifact URL.
        content = str(payload.get("content") or "")
        if not content and payload.get("native_data"):
            return None
        content_lines = content.split("\n")
        preview = "\n".join(content_lines[:lines])
        if len(content_lines) > lines:
            preview += f"\n... ({len(content_lines)} lines total)"
        return preview

    def delete_one(
        self,
        artifact_id: str,
        *,
        conversation_id: str,
        workspace_root: str = "",
    ) -> bool:
        """Delete one attachment owned by ``conversation_id`` (unlinking when no owners remain)."""
        owner = str(conversation_id or "").strip()
        if not owner:
            return False
        try:
            safe_id = self._safe_artifact_id(artifact_id)
        except ValueError:
            return False
        path = self._path_for(safe_id)
        with self._lock, file_mutation_locks([self._index_path, path]):
            if not path.is_file():
                return False
            try:
                payload = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError, UnicodeError):
                return False
            if not isinstance(payload, dict):
                return False
            metadata = payload.get("metadata")
            if not isinstance(metadata, dict):
                return False
            scopes = _metadata_owner_scopes(metadata)
            if not _attachment_owner_matches(scopes, owner, workspace_root):
                return False
            remaining_scopes = remove_conversation_scopes(scopes, owner)
            if remaining_scopes:
                _write_owner_scopes(metadata, remaining_scopes)
                atomic_write_text(path, json.dumps(payload, ensure_ascii=False, indent=2))
                return True
            try:
                path.unlink()
            except FileNotFoundError:
                return False
            try:
                self._index = self._load_index()
            except (OSError, UnicodeError):
                self._index = {}
            self._remove_index_id(safe_id)
            if not self._index_ready:
                self._rebuild_index()
            else:
                self._persist_index()
            return True

    def mark_committed(
        self,
        artifact_ids: list[str] | tuple[str, ...] | set[str],
        *,
        conversation_id: str,
        workspace_root: str = "",
    ) -> int:
        """Promote composer draft uploads to committed once submitted in a user turn."""
        owner = str(conversation_id or "").strip()
        if not owner or not artifact_ids:
            return 0
        safe_ids: list[str] = []
        seen: set[str] = set()
        for raw_id in artifact_ids:
            try:
                safe_id = self._safe_artifact_id(str(raw_id or ""))
            except ValueError:
                continue
            if safe_id not in seen:
                seen.add(safe_id)
                safe_ids.append(safe_id)
        if not safe_ids:
            return 0
        paths = [self._path_for(safe_id) for safe_id in safe_ids]
        committed = 0
        now = time.time()
        with self._lock, file_mutation_locks(paths):
            for path in paths:
                if not path.is_file():
                    continue
                try:
                    payload = json.loads(path.read_text(encoding="utf-8"))
                except (OSError, ValueError, UnicodeError):
                    continue
                if not isinstance(payload, dict):
                    continue
                metadata = payload.get("metadata")
                if not isinstance(metadata, dict):
                    continue
                if metadata.get("draft") is not True:
                    continue
                scopes = _metadata_owner_scopes(metadata)
                if not _attachment_owner_matches(scopes, owner, workspace_root):
                    continue
                metadata["draft"] = False
                metadata["committed_at"] = now
                atomic_write_text(path, json.dumps(payload, ensure_ascii=False, indent=2))
                committed += 1
        return committed

    def prune_unreferenced_drafts(
        self,
        *,
        max_age_seconds: float = 86_400.0,
        now: float | None = None,
        artifact_store: Any = None,
    ) -> int:
        """Delete abandoned uncommitted composer drafts older than ``max_age_seconds``."""
        from backend.ws.durable_user_queue import DurableUserMessageQueue

        current_time = time.time() if now is None else float(now)
        cutoff = current_time - max(0.0, float(max_age_seconds))
        candidate_paths = [path for path in self._base_dir.glob("*.json") if path != self._index_path]
        if not candidate_paths:
            return 0
        removed = 0
        pruned_targets: list[tuple[str, tuple[OwnerScope, ...]]] = []
        with (DurableUserMessageQueue.protect_uploads(self._base_dir.parent, now=current_time) as protected,
              self._lock, file_mutation_locks([self._index_path, *candidate_paths])):
            try:
                self._index = self._load_index()
            except (OSError, UnicodeError):
                self._index = {}
            for path in candidate_paths:
                try:
                    payload = json.loads(path.read_text(encoding="utf-8"))
                except (OSError, ValueError, UnicodeError):
                    continue
                if not isinstance(payload, dict):
                    continue
                metadata = payload.get("metadata")
                if not isinstance(metadata, dict) or metadata.get("draft") is not True:
                    continue
                created_at = metadata.get("created_at")
                try:
                    ts = float(created_at) if created_at is not None else path.stat().st_mtime
                except (OSError, TypeError, ValueError):
                    continue
                if ts > cutoff:
                    continue
                scopes = _metadata_owner_scopes(metadata)
                if any((scope.conversation_id, path.stem) in protected for scope in scopes):
                    continue
                try:
                    path.unlink()
                    removed += 1
                    self._remove_index_id(path.stem)
                    pruned_targets.append((path.stem, scopes))
                except FileNotFoundError:
                    continue
                except OSError:
                    continue
            if removed:
                try:
                    if not self._index_ready:
                        self._rebuild_index()
                    else:
                        self._persist_index()
                except (OSError, UnicodeError):
                    pass
        if artifact_store is not None and callable(getattr(artifact_store, "delete_one", None)):
            for pruned_id, scopes in pruned_targets:
                for scope in scopes:
                    try:
                        artifact_store.delete_one(
                            pruned_id,
                            conversation_id=scope.conversation_id,
                            workspace_root=scope.workspace_root,
                        )
                    except Exception:
                        pass
        return removed

    def delete_for_conversation(self, conversation_id: str) -> int:
        """Process all readable owned uploads before reporting partial cleanup."""
        owner = str(conversation_id or "").strip()
        if not owner:
            return 0
        removed = 0
        failures: list[tuple[str, Exception]] = []
        candidate_paths = [path for path in self._base_dir.glob("*.json") if path != self._index_path]
        with self._lock, file_mutation_locks([self._index_path, *candidate_paths]):
            try:
                self._index = self._load_index()
            except (OSError, UnicodeError) as exc:
                self._index = {}
                failures.append(("index", exc))
            for path in candidate_paths:
                try:
                    payload = json.loads(path.read_text(encoding="utf-8"))
                    if not isinstance(payload, dict):
                        raise ValueError("Stored attachment must be an object")
                    metadata = payload.get("metadata")
                    if not isinstance(metadata, dict):
                        raise ValueError("Stored attachment metadata must be an object")
                    scopes = _metadata_owner_scopes(metadata)
                    if not any(scope.conversation_id == owner for scope in scopes):
                        continue
                    remaining_scopes = remove_conversation_scopes(scopes, owner)
                    if remaining_scopes:
                        _write_owner_scopes(metadata, remaining_scopes)
                        atomic_write_text(path, json.dumps(payload, ensure_ascii=False, indent=2))
                        continue
                    path.unlink()
                    removed += 1
                    self._remove_index_id(path.stem)
                except FileNotFoundError:
                    continue
                except (OSError, ValueError, UnicodeError) as exc:
                    failures.append((path.stem, exc))
            try:
                if not self._index_ready:
                    self._rebuild_index(read_errors=failures)
                elif removed:
                    self._persist_index()
            except (OSError, UnicodeError) as exc:
                failures.append(("index", exc))
        self._raise_read_errors(failures)
        return removed

    def share_for_conversation(
        self,
        source_conversation_id: str,
        target_conversation_id: str,
        workspace_root: str | Path | None = None,
        *,
        artifact_ids: set[str] | None = None,
        source_workspace_root: str | Path | None = None,
    ) -> int:
        """Grant explicitly owned immutable uploads to a cloned/imported transcript."""
        source = str(source_conversation_id or "").strip()
        target = str(target_conversation_id or "").strip()
        if not source or not target:
            return 0
        shared = 0
        shared_upload_names: set[str] = set()
        failures: list[tuple[str, Exception]] = []
        candidate_paths = [path for path in self._base_dir.glob("*.json")
                           if path != self._index_path and (artifact_ids is None or path.stem in artifact_ids)]
        with self._lock, file_mutation_locks([self._index_path, *candidate_paths]):
            for path in candidate_paths:
                try:
                    payload = json.loads(path.read_text(encoding="utf-8"))
                    if not isinstance(payload, dict):
                        raise ValueError("Stored attachment must be an object")
                    metadata = payload.get("metadata")
                    if not isinstance(metadata, dict):
                        raise ValueError("Stored attachment metadata must be an object")
                    scopes = _metadata_owner_scopes(metadata)
                    if source_workspace_root is not None and not _attachment_owner_matches(scopes, source, str(source_workspace_root)):
                        continue
                    updated_scopes = grant_owner_scope(
                        scopes, source_conversation_id=source, target_conversation_id=target,
                        target_workspace_root=workspace_root,
                    )
                    if updated_scopes == scopes:
                        continue
                    _write_owner_scopes(metadata, updated_scopes)
                    atomic_write_text(path, json.dumps(payload, ensure_ascii=False, indent=2))
                    attachment = metadata.get("attachment")
                    if isinstance(attachment, dict):
                        from backend.attachments.materializer import is_conversation_upload_path

                        local_path = str(attachment.get("local_path") or attachment.get("path") or "")
                        if local_path and is_conversation_upload_path(local_path, conversation_id=source):
                            shared_upload_names.add(Path(local_path).name)
                    shared += 1
                except FileNotFoundError:
                    continue
                except (OSError, ValueError, UnicodeError) as exc:
                    failures.append((path.stem, exc))
        self._raise_read_errors(failures)
        if shared > 0 and source != target:
            from backend.attachments.materializer import copy_conversation_uploads

            copy_conversation_uploads(source, target, filenames=shared_upload_names)
        return shared

    def _path_for(self, artifact_id: str) -> Path:
        safe_id = self._safe_artifact_id(artifact_id)
        return self._base_dir / f"{safe_id}.json"

    @staticmethod
    def _safe_artifact_id(artifact_id: str) -> str:
        safe_id = str(artifact_id or "").strip()
        if not ARTIFACT_ID_RE.fullmatch(safe_id):
            raise ValueError("artifact_id may only contain letters, numbers, '_' and '-'")
        return safe_id

