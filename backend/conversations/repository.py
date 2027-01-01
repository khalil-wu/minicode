from __future__ import annotations

from collections import OrderedDict
from collections.abc import Mapping
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
import copy
import hashlib
import json
import logging
import os
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable, NamedTuple

from filelock import FileLock, Timeout as FileLockTimeout
from markdown_it import MarkdownIt

from backend.agent.turn_state import content_from_blocks
from backend.atomic_io import atomic_write_text, canonical_file_path_key, file_mutation_locks
from backend.conversations.context_delta import apply_context_snapshot_delta, compose_context_snapshot_deltas, context_snapshot_delta
from backend.conversations.multi_agent_version import resolve_history_multi_agent_version
from backend.conversations.transcript_projection import TranscriptProjectionError, apply_transcript_projection, extend_transcript_projection, overlay_rows
from backend.conversations.projection_log import append_projection, read_projection
from backend.conversations.read_state import (
    bind_read_receipt, mark_read_state, publish_turn_attention,
    retire_removed_unread_turn, stored_read_receipt,
)
from backend.conversations.transcript_index import (
    TranscriptIndexError,
    encode_transcript,
    extract_search_fields as extract_indexed_search_fields,
    find_match as find_indexed_match,
    read_message as read_indexed_message,
    read_page as read_transcript_page,
)
from backend.conversations.compression import (
    HistoryCompressionError, compressed_history_path, compress_history_file,
    history_exists, history_stat, is_history_path, is_history_temporary, physical_history_path, read_history_bytes,
)
from backend.conversations.rollout_lineage import (
    HistoryBasePointer,
    LINEAGE_HISTORY_DELTA_KEY,
    LINEAGE_SNAPSHOT_BASE_COUNT_KEY,
    LineageResolutionMode,
    RolloutLineage,
    RolloutLineageError,
    compute_transcript_prefix_bytes,
    merge_lineage_context_snapshot,
    merge_lineage_transcript,
    resolve_rollout_lineage as _resolve_rollout_lineage,
)
from backend.config import DATA_ROOT
from backend.workspace.executor_paths import ExecutorPath

from .models import (
    CONVERSATION_ID_PATTERN as _CONVERSATION_ID_PATTERN,
    inherited_execution_cwd,
    DEFAULT_CONVERSATION_PERMISSION_MODE,
    DEFAULT_CONVERSATION_TYPE,
    ConversationRecord,
    ConversationSummary,
    ConversationType,
    normalize_memory_mode,
    normalize_conversation_type,
    normalize_permission_mode,
    normalize_conversation_agent_mode,
    utc_now_iso,
)
from .public_projection import (
    project_public_content_block,
    project_public_conversation,
    project_public_transcript,
    project_public_transcript_message,
    project_public_tool_call,
    project_transcript_page,
    project_tool_window,
    project_tool_items,
    merge_delegation_facts,
    merge_message_delegations,
)

logger = logging.getLogger(__name__)


class _LiveLifecycleOwner(NamedTuple):
    """An identity for reentry in the process-local registry, never a file."""
    lock_file: str


_LifecycleOwner = FileLock | _LiveLifecycleOwner
_LIFECYCLE_GUARD = threading.RLock()
_SHARED_LIFECYCLE_LOCKS: dict[str, _LifecycleOwner] = {}
_SHARED_LIFECYCLE_COUNTS: dict[str, int] = {}
_EXCLUSIVE_LIFECYCLE_LOCKS: dict[str, _LifecycleOwner] = {}
_EXCLUSIVE_LIFECYCLE_COUNTS: dict[str, int] = {}

CONVERSATION_DATA_DIR = DATA_ROOT / "conversations"
_STORAGE_MANIFEST_SCHEMA = "minicode.conversation.manifest"
_STORAGE_MANIFEST_VERSION = 9


def rebind_transcript_turn_diffs(messages: list[dict[str, Any]], conversation_id: str) -> None:
    """A copied patch is retained by its new transcript, with its original turn evidence."""
    for message in messages:
        turn_diff = message.get("metadata", {}).get("turn_diff")
        if turn_diff is not None:
            turn_diff["thread_id"] = conversation_id
            turn_diff["conversation_id"] = conversation_id


class ConversationWriteConflict(RuntimeError):
    """Raised when a detached record would overwrite a newer committed revision."""

    def __init__(self, conversation_id: str, *, expected: int, current: int) -> None:
        super().__init__(
            f"Conversation '{conversation_id}' changed concurrently "
            f"(expected revision {expected}, current revision {current})"
        )
        self.conversation_id = conversation_id
        self.expected = expected
        self.current = current


class ConversationStorageCorruptError(RuntimeError):
    """Raised when committed conversation metadata exists but is unreadable."""


class ConversationCreationUnavailableError(ValueError):
    """A durable creation command addresses a deleted or occupied lifecycle."""


class AttachedThreadsExistError(ValueError):
    def __init__(self, child_id: str):
        self.child_id = child_id
        super().__init__(f"cannot delete thread while attached thread {child_id} exists; delete the attached thread first")


class LineageReferentsExistError(AttachedThreadsExistError):
    """Raised when deleting an ancestor thread still referenced by shallow-fork `history_base` pointers."""

    def __init__(self, child_id: str, *, ancestor_id: str = "", referent_ids: tuple[str, ...] = ()) -> None:
        self.child_id = child_id
        self.ancestor_id = ancestor_id
        self.referent_ids = tuple(referent_ids) or (child_id,)
        joined = ", ".join(self.referent_ids)
        ValueError.__init__(
            self,
            f"cannot delete ancestor thread {ancestor_id or 'source'} while shallow fork lineage referent(s) [{joined}] exist; delete or materialize them first",
        )


class ConversationLifecycleBusyError(RuntimeError):
    """Another process owns attached creation or deletion for this source."""


class ConversationRepository:
    _MAX_RECORD_CACHE = 64
    _MAX_PROJECTION_ADMISSIONS = 64
    _MAX_PROJECTION_BYTES = 4 * 1024 * 1024

    def __init__(self, base_dir: Path | None = None) -> None:
        self._base_dir = Path(base_dir or CONVERSATION_DATA_DIR)
        self._base_dir.mkdir(parents=True, exist_ok=True)
        self._process_lock = threading.RLock()
        self._store_lock_path = self._base_dir / ".conversation-store.lock"
        self._store_revision_path = self._base_dir / ".conversation-store.revision"
        self._store_instance_path = self._base_dir / ".conversation-store.instance"
        self._pinned_order_path = self._base_dir / ".pinned-thread-order.json"
        self._sidebar_order_path = self._base_dir / ".sidebar-occurrence-order.json"
        from backend.conversations.thread_sections import ThreadSectionStore
        from backend.conversations.thread_resources import ThreadResourceReferences
        self.thread_sections = ThreadSectionStore(self)
        self.thread_resources = ThreadResourceReferences(self)
        from backend.conversations.directory import ConversationDirectory
        self.directory = ConversationDirectory(self)
        self._store_file_lock = FileLock(self._store_lock_path, timeout=60, preserve_lock_file=os.name == "nt")
        # Individual metadata reads populate this cache too. Directory pages
        # no longer call the legacy full inventory loader before using it.
        self._summary_index: dict[str, ConversationSummary] = {}
        self._summary_index_stamps: dict[str, tuple[tuple[int, int], ...]] = {}
        self._record_cache: OrderedDict[str, ConversationRecord] = OrderedDict()
        # Codex session/session.rs:1192,1311. Live ephemeral threads have no
        # backing generations, directory entry or state DB. They must outlive
        # eviction of the ordinary disk cache while this owner is alive.
        self._ephemeral_records: dict[str, ConversationRecord] = {}
        self._ephemeral_turn_environments: dict[str, dict[str, list[dict[str, Any]]]] = {}
        self._record_cache_stamps: dict[str, tuple[tuple[int, int], ...]] = {}
        self._manifest_cache: dict[str, tuple[tuple[int, int], dict[str, Any]]] = {}
        self._generation_metadata_cache: OrderedDict[tuple[str, int], tuple[tuple[int, int], dict[str, Any]]] = OrderedDict()
        self._partial_projection_cache: OrderedDict[str, tuple[int, int, tuple[int, int], dict[str, Any]]] = OrderedDict()
        self._write_sync_flags = threading.local()

    @property
    def storage_root(self) -> Path:
        return self._base_dir.resolve()

    def history_paths(self, conversation_id: str) -> tuple[Path, ...]:
        """Logical history files referenced by this conversation's commit."""
        with self._store_lock(conversation_id):
            manifest = self._read_manifest(conversation_id, log_errors=False)
            if manifest is None:
                return (self._transcript_path_for(conversation_id), self._snapshot_path_for(conversation_id)) if self._meta_path_for(conversation_id).exists() else ()
            if self._manifest_is_deleted(manifest):
                return ()
            paths = [path for generation in self._manifest_generations(manifest)
                for path in self._generation_paths(conversation_id, generation)[1:]]
            for key in ("projection_log", "previous_projection_log"):
                if key in manifest:
                    paths.append(self._partial_projection_path(conversation_id, manifest[key]["generation"]))
            return tuple(dict.fromkeys(paths))

    def compress_history_file(self, path: Path, *, cutoff_ns: int) -> bool:
        """Coordinate a representation change with the existing commit writer."""
        path = Path(path)
        if path.resolve().parent != self.storage_root:
            raise ValueError("History compression must stay inside its conversation store")
        conversation_id = self._safe_id(path.name.partition(".")[0])

        @contextmanager
        def publication():
            with self._store_lock(conversation_id):
                # The encoded file may have been deleted or superseded while
                # compression ran. Do not publish an unreachable generation.
                yield path.resolve() in {candidate.resolve() for candidate in self.history_paths(conversation_id)}

        return compress_history_file(path, cutoff_ns=cutoff_ns, publication_lock=publication())

    def cleanup_history_temporaries(self, *, older_than_ns: int) -> int:
        """Remove only old unpublished files created by history transitions."""
        removed = 0
        for path in self.storage_root.iterdir():
            if not is_history_temporary(path):
                continue
            conversation_id = path.name[1:].partition(".")[0]
            if not _CONVERSATION_ID_PATTERN.fullmatch(conversation_id):
                continue
            with self._store_lock(conversation_id):
                if path.is_symlink() or not path.is_file():
                    continue
                if path.stat().st_mtime_ns <= older_than_ns:
                    path.unlink()
                    removed += 1
        return removed

    def create_conversation(
        self,
        *,
        conversation_id: str | None = None,
        title: str | None = None,
        conversation_type: ConversationType | str = DEFAULT_CONVERSATION_TYPE,
        thread_source: str = "user",
        memory_mode: str | None = None,
        memory_polluted: bool = False,
        memory_pollution_sources: list[str] | None = None,
        permission_mode: str = DEFAULT_CONVERSATION_PERMISSION_MODE,
        agent_mode: str = "build",
        permission_deny_rules: list[str] | None = None,
        permission_overrides: dict[str, str] | None = None,
        summary: str = "",
        transcript: list[dict[str, Any]] | None = None,
        context_snapshot: dict[str, Any] | None = None,
        workspace_root: str = "",
        execution_cwd: str = "",
        projectless_base: str = "",
        projectless_output_dir: str = "",
        projectless_browser_root: str = "",
        initial_prompt: str = "",
        git_branch: str = "",
        worktree_path: str = "",
        git_isolated: bool = False,
        parent_conversation_id: str = "",
        parent_message_index: int | None = None,
        fork_id: str = "",
        branch_kind: str = "",
        cli_version: str = "",
        originator: str = "",
        agent_nickname: str = "",
        agent_role: str = "",
        model_selection: dict[str, str] | None = None,
        reuse_existing: bool = False,
        creation_command_id: str = "",
        sidebar_section_id: str | None = None,
        ephemeral: bool = False,
    ) -> ConversationRecord:
        if not isinstance(ephemeral, bool):
            raise ValueError("ephemeral must be boolean")
        requested_id = str(conversation_id or "").strip()
        initial_transcript = project_public_transcript(transcript or [])
        normalized_pollution_sources = list(
            dict.fromkeys(
                str(source or "").strip().lower()
                for source in (memory_pollution_sources or [])
                if str(source or "").strip()
            )
        )
        normalized_conversation_type = normalize_conversation_type(conversation_type)
        if ephemeral:
            memory_mode = "disabled"
        elif memory_mode is None and normalized_conversation_type == "main":
            from backend.memory.settings import memory_settings_for_workspace
            memory_settings = memory_settings_for_workspace(workspace_root)
            memory_mode = "enabled" if memory_settings.generate_memories else "disabled"
        is_memory_polluted = bool(
            memory_polluted
            or normalized_pollution_sources
            or str(memory_mode or "").strip().lower() == "polluted"
        )
        normalized_memory_mode = normalize_memory_mode(
            memory_mode,
            conversation_type=normalized_conversation_type,
            polluted=is_memory_polluted,
        )
        candidate_id = (
            requested_id if requested_id and _CONVERSATION_ID_PATTERN.fullmatch(requested_id)
            else f"conv_{uuid.uuid4().hex[:12]}"
        )
        command_conversation_id = (
            "conv_" + hashlib.sha256(creation_command_id.encode("utf-8")).hexdigest()[:24]
            if creation_command_id else ""
        )
        if creation_command_id and candidate_id != requested_id:
            candidate_id = command_conversation_id
        from backend.conversations.thread_sections import is_builtin_pinned_section_id

        if sidebar_section_id is not None and not isinstance(sidebar_section_id, str):
            raise ValueError("sidebar_section_id must be a string")
        pinned_section = is_builtin_pinned_section_id(sidebar_section_id)
        pin_on_create = pinned_section and not ephemeral and normalized_conversation_type == "main"
        # Creation owns ID allocation, including replacement of an occupied ID.
        with self._store_lock(), file_mutation_locks([self.thread_sections.path]):
            if sidebar_section_id is not None and not pinned_section and not any(
                section["id"] == sidebar_section_id for section in self.thread_sections.list()
            ):
                raise ValueError("The requested sidebar section no longer exists")
            if creation_command_id:
                for owned_id in dict.fromkeys((candidate_id, command_conversation_id)):
                    existing = self._load_record(owned_id)
                    if existing is not None and existing.creation_command_id == creation_command_id:
                        if not reuse_existing:
                            return existing
                    manifest = self._read_manifest(owned_id, log_errors=False)
                    if existing is None and manifest is not None and manifest.get("creation_command_id") == creation_command_id:
                        raise ConversationCreationUnavailableError("The conversation created by this command has been deleted")
            if reuse_existing:
                if not requested_id or candidate_id != requested_id:
                    raise ValueError("Reusing a conversation requires its valid explicit id")
                existing = self._load_record(requested_id)
                if existing is not None:
                    if (existing.archived or existing.conversation_type != normalized_conversation_type
                            or existing.workspace_root != workspace_root or existing.git_isolated != git_isolated
                            or existing.parent_conversation_id != parent_conversation_id):
                        raise ValueError("The existing conversation does not match the requested scope")
                    return existing
                if self._manifest_path_for(requested_id).exists():
                    raise ValueError("The requested conversation id belongs to a deleted or unavailable conversation")
            # A delete tombstone permanently reserves the old lifecycle id.
            # Reusing it would let delayed events, uploads, or detached writers
            # from the deleted lifecycle attach to an unrelated new record.
            while (
                self._manifest_path_for(candidate_id).exists()
                or self._load_record(candidate_id) is not None
            ):
                if creation_command_id:
                    if candidate_id == command_conversation_id:
                        raise ConversationCreationUnavailableError("The creation command's conversation identity is already occupied")
                    candidate_id = command_conversation_id
                else:
                    candidate_id = f"conv_{uuid.uuid4().hex[:12]}"
            projectless = None
            if projectless_base and not workspace_root and not execution_cwd:
                from backend.services.projectless_directory_service import create_projectless_directory

                # A generated projectless directory can outlive its owner (it
                # may contain user outputs and is recorded in workspace trust).
                # Keep temporary input out of its permanent filesystem name.
                projectless = create_projectless_directory(projectless_base, "" if ephemeral else initial_prompt)
                execution_cwd = projectless.cwd
            execution_cwd = execution_cwd or inherited_execution_cwd({
                "workspace_root": workspace_root, "worktree_path": worktree_path,
                "context_snapshot": context_snapshot or {},
            })
            resolved_execution_cwd = (
                ExecutorPath.parse(execution_cwd).uri
                if execution_cwd.startswith("file:")
                else str(Path(execution_cwd).expanduser().resolve())
                if execution_cwd
                else ""
            )
            if projectless is not None:
                persisted_output_dir = projectless.output_directory
                persisted_browser_root = projectless.browser_root
            elif not workspace_root and (projectless_output_dir or projectless_browser_root):
                from backend.services.projectless_directory_service import verified_projectless_metadata

                persisted_output_dir, persisted_browser_root = verified_projectless_metadata(
                    workspace_root=workspace_root,
                    execution_cwd=resolved_execution_cwd,
                    output_dir=projectless_output_dir,
                    browser_root=projectless_browser_root,
                )
            else:
                persisted_output_dir = ""
                persisted_browser_root = ""
            from backend.workspace.recent_projects import RecentProjectStore
            registered_project = (RecentProjectStore().project_for_root(workspace_root)
                if workspace_root and not workspace_root.startswith("file:") else None)
            record = ConversationRecord(
                id=candidate_id,
                title=(title or "New chat").strip() or "New chat",
                conversation_type=normalized_conversation_type,
                thread_source=thread_source,
                memory_mode=normalized_memory_mode,
                memory_polluted=is_memory_polluted,
                memory_pollution_sources=normalized_pollution_sources,
                permission_mode=permission_mode,
                agent_mode=normalize_conversation_agent_mode(agent_mode),
                permission_deny_rules=copy.deepcopy(list(permission_deny_rules or [])),
                permission_overrides=copy.deepcopy(dict(permission_overrides or {})),
                summary=summary,
                message_count=len(initial_transcript),
                transcript=initial_transcript,
                context_snapshot=copy.deepcopy(dict(context_snapshot or {})),
                workspace_root=workspace_root,
                project_id=registered_project.path if registered_project is not None and registered_project.named else None,
                execution_cwd=resolved_execution_cwd,
                projectless_output_dir=persisted_output_dir,
                projectless_browser_root=persisted_browser_root,
                git_branch=git_branch,
                worktree_path=worktree_path,
                git_isolated=git_isolated,
                ephemeral=bool(ephemeral),
                parent_conversation_id=str(parent_conversation_id or ""),
                parent_message_index=parent_message_index,
                fork_id=str(fork_id or ""),
                branch_kind=str(branch_kind or ""),
                cli_version=str(cli_version or "").strip(),
                originator=str(originator or "").strip(),
                agent_nickname=str(agent_nickname or "").strip(),
                agent_role=str(agent_role or "").strip(),
                model_selection=dict(model_selection or {}),
                creation_command_id=creation_command_id,
                # _ordered_pinned_ids appends new pins by timestamp after saved slots.
                # Commit membership with the record so a failed create cannot leave a pin.
                pinned=pin_on_create,
                pinned_at=utc_now_iso() if pin_on_create else "",
            )
            if worktree_path:
                from backend.conversations.thread_resources import set_worktree_reference
                set_worktree_reference(record, worktree_path, workspace_root)
            self._commit_record(record)
            if sidebar_section_id is not None and not pinned_section and not ephemeral:
                self.thread_sections.move("thread:" + record.id, sidebar_section_id)
            self._cache_record(record)
            if not ephemeral:
                self._prepend_sidebar_occurrence(record)
            return record

    def is_live_ephemeral(self, conversation_id: str) -> bool:
        return conversation_id in self._ephemeral_records

    def live_ephemeral_ids(self) -> tuple[str, ...]:
        return tuple(self._ephemeral_records)

    def release_ephemeral(self, conversation_id: str) -> bool:
        """Release just this owner's live state without touching any saved data."""
        with self._store_lock(conversation_id):
            self._ephemeral_turn_environments.pop(conversation_id, None)
            return self._ephemeral_records.pop(conversation_id, None) is not None

    def get_conversation(self, conversation_id: str) -> ConversationRecord | None:
        with self._store_lock(conversation_id):
            cached = self._record_cache.get(conversation_id)
            if cached is not None and self._record_cache_stamps.get(conversation_id) == self._record_disk_stamp(conversation_id):
                return copy.deepcopy(cached)
            record = self._load_record(conversation_id)
            if record is not None:
                # The repository owns this fresh load. Only the caller needs
                # a detached copy, just as on a cache hit.
                self._cache_record(record, copy_record=False)
            return copy.deepcopy(record) if record is not None else None

    def get_conversation_summary(self, conversation_id: str) -> ConversationSummary | None:
        live = self._ephemeral_records.get(conversation_id)
        if live is not None:
            return copy.deepcopy(live.to_summary())
        # Lock-free cache hit: writers publish the index entry before its stamp,
        # so a matching stamp read before the entry proves the entry is current.
        # The cross-process lock costs ~4ms on Windows and runtime snapshots
        # read the active summary many times per navigation.
        if self._summary_index is not None:
            cached_stamp = self._summary_index_stamps.get(conversation_id)
            cached = self._summary_index.get(conversation_id)
            if cached is not None and cached_stamp is not None:
                try:
                    current = cached_stamp == self._summary_disk_stamp(conversation_id)
                except Exception:
                    current = False
                if current:
                    return copy.deepcopy(cached)
        with self._store_lock(conversation_id):
            stamp = self._summary_disk_stamp(conversation_id)
            cached = (self._summary_index or {}).get(conversation_id)
            if cached is not None and self._summary_index_stamps.get(conversation_id) == stamp:
                return copy.deepcopy(cached)
            summary = self._load_summary(conversation_id)
            if self._summary_index is not None:
                if summary is None:
                    self._summary_index.pop(conversation_id, None)
                    self._summary_index_stamps.pop(conversation_id, None)
                else:
                    self._summary_index[conversation_id] = copy.deepcopy(summary)
                    self._summary_index_stamps[conversation_id] = stamp
            return summary

    def get_conversation_for_resume(self, conversation_id: str) -> ConversationRecord | None:
        """Read resume context, locking a mutation only when a Plan needs recovery."""
        from backend.agent.plans import (
            PLAN_FILE_REFERENCE_KEY, PLAN_RECOVERY_STATUS_KEY, PLAN_SLUG_KEY, ensure_plan_file_for_resume,
        )

        record = self.get_conversation(conversation_id)
        if record is None or record.ephemeral or not any(
            key in record.context_snapshot for key in (PLAN_SLUG_KEY, PLAN_FILE_REFERENCE_KEY, PLAN_RECOVERY_STATUS_KEY)
        ):
            return record

        with self._store_lock(conversation_id):
            record = self.get_conversation(conversation_id)
            if record is None:
                return None
            snapshot = dict(record.context_snapshot)
            ensure_plan_file_for_resume(snapshot, record.transcript, record.workspace_root or None)
            if snapshot != record.context_snapshot:
                record.context_snapshot = snapshot
                record.updated_at = utc_now_iso()
                self._commit_record(record)
                self._cache_record(record)
            return record

    def get_context_snapshot_revision(self, conversation_id: str) -> int | None:
        """Read the existing checkpoint/overlay boundary without copying history."""
        with self._store_lock(conversation_id):
            summary = self.get_conversation_summary(conversation_id)
            if summary is None:
                return None
            manifest = self._read_manifest(conversation_id)
            if manifest is None:
                return summary.revision
            # A recovered readable generation may precede a damaged current
            # checkpoint. Its summary is the source actually used for resume.
            checkpoint_revision = int(manifest.get("projection_revision") or manifest["current_generation"])
            return min(summary.revision, checkpoint_revision)

    def get_transcript_page(
        self, conversation_id: str, *, limit: int = 80, before_message_id: str = "",
    ) -> dict[str, Any] | None:
        view = self.get_conversation_view(conversation_id, limit=limit, before_message_id=before_message_id)
        if view is None:
            return None
        return {"conversation_id": conversation_id, "revision": view["revision"],
                "transcript": view["transcript"], "transcript_page": view["transcript_page"]}

    def find_transcript_match(self, conversation_id: str, pattern: re.Pattern[str]) -> dict[str, str] | None:
        """Find the first visible match without reading the private provider checkpoint.

        One forward indexed stream handles cold/compressed history and the
        in-flight projection. Legacy and damaged generations use the existing
        public history reader and its recovery contract.
        """
        from .search import message_match

        with self._store_lock(conversation_id):
            cached = self._record_cache.get(conversation_id)
            if cached is not None and self._record_cache_stamps.get(conversation_id) == self._record_disk_stamp(conversation_id):
                return next((match for message in cached.transcript
                             if (match := message_match(message, pattern)) is not None), None)
            manifest = self._read_manifest(conversation_id, log_errors=False)
            if manifest is not None and self._manifest_is_deleted(manifest):
                return None
            try:
                metadata = self._read_generation_metadata(conversation_id, manifest["current_generation"]) if manifest else {}
                if metadata.get("transcript_index_version") == 1:
                    path = self._generation_paths(conversation_id, manifest["current_generation"])[1]
                    projection = self._load_partial_projection(conversation_id, manifest)
                    return find_indexed_match(path, metadata["transcript_index"], pattern, projection=projection)
            except (ConversationStorageCorruptError, OSError, UnicodeDecodeError, json.JSONDecodeError, TranscriptIndexError, TranscriptProjectionError):
                logger.warning("Indexed search read failed for %s; using the public history reader", conversation_id, exc_info=True)
            before_message_id = ""
            first_match = None
            while True:
                page = self.get_transcript_page(conversation_id, limit=200, before_message_id=before_message_id)
                if page is None:
                    return None
                for message in page["transcript"]:
                    match = message_match(message, pattern)
                    if match is not None:
                        first_match = match
                        break
                if not page["transcript_page"]["has_more"]:
                    return first_match
                before_message_id = page["transcript_page"]["before_message_id"]

    def _read_public_search_fields_uncached(self, conversation_id: str) -> tuple[str, str]:
        """Extract `(first_user_text, public_body)` without loading `context_snapshot` or mutating `_record_cache`."""
        from .search import extract_public_search_fields

        with self._store_lock(conversation_id):
            cached = self._record_cache.get(conversation_id)
            if cached is not None and self._record_cache_stamps.get(conversation_id) == self._record_disk_stamp(conversation_id):
                return extract_public_search_fields(cached.transcript)
            manifest = self._read_manifest(conversation_id, log_errors=False)
            if manifest is not None and self._manifest_is_deleted(manifest):
                return "", ""
            try:
                metadata = self._read_generation_metadata(conversation_id, manifest["current_generation"]) if manifest else {}
                if metadata.get("transcript_index_version") == 1:
                    path = self._generation_paths(conversation_id, manifest["current_generation"])[1]
                    projection = self._load_partial_projection(conversation_id, manifest)
                    return extract_indexed_search_fields(path, metadata["transcript_index"], projection=projection)
            except (ConversationStorageCorruptError, OSError, UnicodeDecodeError, json.JSONDecodeError, TranscriptIndexError, TranscriptProjectionError):
                logger.warning("Indexed FTS extraction failed for %s; using paged public reader", conversation_id, exc_info=True)
            collected: list[dict[str, Any]] = []
            before_message_id = ""
            while True:
                page = self.get_transcript_page(conversation_id, limit=200, before_message_id=before_message_id)
                if page is None:
                    break
                collected = list(page["transcript"]) + collected
                if not page["transcript_page"]["has_more"]:
                    break
                before_message_id = page["transcript_page"]["before_message_id"]
            return extract_public_search_fields(collected)

    def search_threads_fts(self, query: str, *, archived: bool | None = None) -> list[dict[str, Any]]:
        """Query the SQLite FTS5 index across titles, summaries, and public message bodies."""
        return self.directory.search_threads_fts(query, archived=archived)

    def search_body_candidate_ids_fts(self, query: str) -> set[str]:
        """Query the SQLite FTS5 index for thread IDs matching `query` in public message bodies."""
        return self.directory.search_body_candidate_ids_fts(query)

    def get_conversation_view(
        self, conversation_id: str, *, limit: int = 80, before_message_id: str = "",
    ) -> dict[str, Any] | None:
        """Read a UI page without loading the private provider checkpoint."""
        with self._store_lock(conversation_id):
            record = self._record_cache.get(conversation_id)
            if record is not None and self._record_cache_stamps.get(conversation_id) == self._record_disk_stamp(conversation_id):
                return {**project_public_conversation(record, include_transcript=False),
                        **project_transcript_page(record.transcript, limit=limit, before_message_id=before_message_id)}
            manifest = self._read_manifest(conversation_id, log_errors=False)
            if manifest is not None and self._manifest_is_deleted(manifest):
                return None
            try:
                if manifest is not None:
                    meta_path, transcript_path, _ = self._generation_paths(conversation_id, manifest["current_generation"])
                    metadata = self._read_generation_metadata(conversation_id, manifest["current_generation"])
                    if metadata.get("transcript_index_version") == 1:
                        projection = self._load_partial_projection(conversation_id, manifest)
                        snapshot = dict(metadata["public_context_snapshot"])
                        delta = projection.get("context_delta", {})
                        snapshot.update(delta.get("set", {}))
                        for key in delta.get("removed", []):
                            snapshot.pop(key, None)
                        current = {**metadata, **manifest.get("metadata", {}), "context_snapshot": snapshot}
                        if manifest.get("read_receipt") is not None:
                            current["read_state"] = manifest["read_receipt"]["readState"]
                            current["has_unread_turn"] = current["read_state"]["firstUnread"] is not None
                        page = read_transcript_page(transcript_path, metadata["transcript_index"], limit=limit,
                                                    before_message_id=before_message_id, projection=projection)
                        # Indexed generations already contain normalized public messages.
                        # Project only the displayed tool window, not every stored block.
                        page["transcript"] = [project_tool_window(message) for message in page["transcript"]]
                        view = project_public_conversation(current, include_transcript=False)
                        view.update(page)
                        view["message_count"] = page["transcript_page"]["total_messages"]
                        return view
            except (ConversationStorageCorruptError, OSError, json.JSONDecodeError, UnicodeDecodeError, TranscriptIndexError, TranscriptProjectionError):
                # Use the existing generation recovery reader for damaged files;
                # a missing page cursor remains a caller-visible conflict.
                logger.warning("Indexed history read failed for %s; loading the committed generation", conversation_id, exc_info=True)
            # Legacy generations have no byte index. They keep their existing
            # reader and acquire an index on the next normal checkpoint write.
            if record is None or self._record_cache_stamps.get(conversation_id) != self._record_disk_stamp(conversation_id):
                record = self._load_record(conversation_id)
                if record is None:
                    return None
                self._cache_record(record)
            return {**project_public_conversation(record, include_transcript=False),
                    **project_transcript_page(record.transcript, limit=limit, before_message_id=before_message_id)}

    def get_message_tool_items(
        self, conversation_id: str, message_id: str, *, before: int, limit: int = 40, revision: str = "",
    ) -> dict[str, Any] | None:
        with self._store_lock(conversation_id):
            message = self._get_transcript_message(conversation_id, message_id)
            return project_tool_items(message, before=before, limit=limit, revision=revision) if message is not None else None

    def _get_transcript_message(self, conversation_id: str, message_id: str) -> dict[str, Any] | None:
        """Read one indexed message under the caller's conversation lock."""
        cached = self._record_cache.get(conversation_id)
        if cached is not None and self._record_cache_stamps.get(conversation_id) == self._record_disk_stamp(conversation_id):
            return next((item for item in cached.transcript if item["id"] == message_id), None)
        manifest = self._read_manifest(conversation_id, log_errors=False)
        if manifest is not None and self._manifest_is_deleted(manifest):
            return None
        try:
            metadata = self._read_generation_metadata(conversation_id, manifest["current_generation"]) if manifest else {}
            if metadata.get("transcript_index_version") == 1:
                projection = self._load_partial_projection(conversation_id, manifest)
                path = self._generation_paths(conversation_id, manifest["current_generation"])[1]
                return read_indexed_message(path, metadata["transcript_index"], message_id, projection=projection)
        except (ConversationStorageCorruptError, OSError, UnicodeDecodeError, json.JSONDecodeError, TranscriptIndexError, TranscriptProjectionError):
            # The existing generation reader owns damaged-index recovery.
            logger.warning("Indexed message read failed for %s; loading the committed generation", conversation_id, exc_info=True)
        record = self._load_record(conversation_id)
        return next((item for item in record.transcript if item["id"] == message_id), None) if record else None

    def get_message_turn_diff(
        self, conversation_id: str, message_id: str, *, turn_id: str, revision: int | None = None,
    ) -> dict[str, Any] | None:
        with self._store_lock(conversation_id):
            message = self._get_transcript_message(conversation_id, message_id)
            if message is None:
                return None
            payload = message.get("metadata", {}).get("turn_diff")
            if not isinstance(payload, dict):
                return None
            if (payload.get("thread_id") != conversation_id or payload.get("conversation_id") != conversation_id
                    or payload.get("message_id") != message_id or payload.get("turn_id") != turn_id
                    or revision is not None and payload.get("revision") != revision):
                raise ValueError("The turn diff owner or revision changed; reload the conversation.")
            projected = project_public_transcript_message({"id": message_id, "role": "assistant", "metadata": {"turn_diff": payload}})
            return {"conversation_id": conversation_id, "message_id": message_id, **projected["metadata"]["turn_diff"]}

    def set_visualization_directory_uri(self, conversation_id: str, directory_uri: str) -> ConversationRecord | None:
        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id, copy_history=False)
            if record is None:
                return None
            if record.visualization_directory_uri == directory_uri:
                return record
            record.visualization_directory_uri = directory_uri
            # Application-owned root identity is metadata, not a new chat message.
            # Preserve activity timestamps, content/read state and unsaved user data.
            self._commit_metadata(record, content_changed=False)
            self._cache_record(record)
            return record

    def clone_conversation(
        self,
        conversation_id: str,
        *,
        title: str | None = None,
        branch_kind: str = "clone",
        idempotency_key: str = "",
        activate: bool = False,
        attach_to_source: bool = False,
        ephemeral: bool = False,
        shallow: bool = False,
        thread_source: str | None = None,
        transcript_override: list[dict[str, Any]] | None = None,
        context_snapshot_override: dict[str, Any] | None = None,
        multi_agent_version_override: str | None = None,
        multi_agent_version_fallback: str | None = None,
        app_server_meta_override: dict[str, Any] | None = None,
        clear_compaction: bool = False,
        cwd_override: str | None = None,
        permission_mode_override: str | None = None,
        app_server_policy_override: dict[str, Any] | None = None,
        app_server_settings_override: dict[str, Any] | None = None,
        app_server_dynamic_tools_override: list[dict[str, Any]] | None = None,
        model_selection_override: dict[str, Any] | None = None,
    ) -> ConversationRecord | None:
        """Create an independent, replayable copy of a conversation.

        When `shallow=True`, writes a Codex-aligned copy-on-write `history_base`
        lineage pointer instead of duplicating the ancestor's full transcript and
        context snapshot history on disk.
        """
        if not isinstance(attach_to_source, bool):
            raise ValueError("attach_to_source must be boolean")
        if not isinstance(ephemeral, bool):
            raise ValueError("ephemeral must be boolean")
        if not isinstance(shallow, bool):
            raise ValueError("shallow must be boolean")
        if attach_to_source and ephemeral:
            raise ValueError("Cannot specify both attach_to_source and ephemeral")
        if idempotency_key:
            identity = f"clone:{idempotency_key}"
            clone_id = "conv_" + hashlib.sha256(identity.encode("utf-8")).hexdigest()[:24]
            request = {"source": conversation_id, "title": title, "branch_kind": branch_kind, "activate": activate}
            if attach_to_source:
                request["attach_to_source"] = True
            if shallow:
                request["shallow"] = True
            if multi_agent_version_override is not None:
                request["multi_agent_version_override"] = multi_agent_version_override
            if app_server_meta_override is not None:
                request["app_server_meta_override"] = app_server_meta_override
            request = json.dumps(request,
                                 ensure_ascii=False, sort_keys=True, separators=(",", ":"))
            creation_command_id = identity + ":" + hashlib.sha256(request.encode("utf-8")).hexdigest()
            lock_ids = (conversation_id, clone_id)
        else:
            clone_id = f"conv_{uuid.uuid4().hex[:12]}"
            creation_command_id = ""
            lock_ids = (conversation_id,)
        with ExitStack() as ownership:
            clone_lock = None
            if attach_to_source:
                ownership.enter_context(self.conversation_lifecycle(conversation_id))
                clone_lock = ownership.enter_context(self.conversation_lifecycle(clone_id))
            ownership.enter_context(self._store_lock(*lock_ids))
            source = self._load_record_for_mutation(conversation_id)
            if source is None:
                return None
            if source.ephemeral:
                raise ValueError(f"no rollout found for thread id {conversation_id}")
            if idempotency_key:
                existing = self._load_record(clone_id)
                if existing is not None:
                    if existing.creation_command_id != creation_command_id:
                        raise ConversationCreationUnavailableError("The clone command id is already bound to a different request")
                    return existing
                if self._read_manifest(clone_id, log_errors=False) is not None:
                    raise ConversationCreationUnavailableError("The conversation created by this clone command is unavailable")
            clone = copy.deepcopy(source)
            clone.id = clone_id
            if transcript_override is not None:
                clone.transcript = copy.deepcopy(list(transcript_override))
            if context_snapshot_override is not None:
                clone.context_snapshot = copy.deepcopy(dict(context_snapshot_override))
            # A fork cutoff can remove the only context carrying the version.
            version = resolve_history_multi_agent_version(
                source.context_snapshot,
                override=multi_agent_version_override,
                inherited=multi_agent_version_fallback,
                default="v1" if branch_kind == "fork" else None,
            )
            if version is not None:
                clone.context_snapshot["multi_agent_version"] = version
            if app_server_meta_override is not None:
                existing_meta = clone.context_snapshot.get("app_server_meta")
                meta = dict(existing_meta) if isinstance(existing_meta, Mapping) else {}
                for key, value in app_server_meta_override.items():
                    if value is None:
                        meta.pop(key, None)
                    else:
                        meta[key] = copy.deepcopy(value)
                if meta or isinstance(existing_meta, Mapping):
                    clone.context_snapshot["app_server_meta"] = meta
            rebind_transcript_turn_diffs(clone.transcript, clone.id)
            clone.creation_command_id = creation_command_id
            clone.revision = 0
            clone.agent_mode_revision = 0
            clone.permission_mode_revision = 0
            clone.workspace_binding_revision = 0
            clone.created_at = utc_now_iso()
            clone.updated_at = clone.created_at
            clone.visualization_directory_uri = ""
            clone.title = (title or f"{source.title} · 副本").strip()[:120] or "New chat"
            clone.archived = False
            clone.archived_at = ""
            clone.has_unread_turn = False
            clone.read_state = {}
            clone.last_published_turn = ""
            clone.parent_conversation_id = source.id
            clone.attached_to_thread_id = source.id if attach_to_source else ""
            clone.ephemeral = ephemeral
            if thread_source is not None and str(thread_source).strip():
                clone.thread_source = str(thread_source).strip()
            clone.parent_message_index = len(clone.transcript) - 1 if clone.transcript else None
            clone.fork_id = f"fork_{uuid.uuid4().hex[:16]}"
            clone.branch_kind = branch_kind
            clone.history_base = None
            if shallow and not ephemeral:
                clone.history_base = self._build_shallow_history_base(
                    source,
                    kept_transcript=clone.transcript,
                    kept_snapshot=clone.context_snapshot,
                    transcript_overridden=transcript_override is not None,
                    attach_to_source=attach_to_source,
                )
            from backend.agent.extension_history import DELIVERY_KEYS
            for key in DELIVERY_KEYS:
                clone.context_snapshot.get("extension_state", {}).pop(key, None)
            clone.context_snapshot.pop("extension_cursor", None)
            clone.committed_compaction_commands = {}
            if clear_compaction:
                clone.compaction_state = "clean"
                clone.compaction_summary = ""
                clone.context_snapshot.pop("compaction_summary", None)
                clone.context_snapshot.pop("compaction_state", None)
            if permission_mode_override is not None and str(permission_mode_override).strip():
                clone.permission_mode = str(permission_mode_override).strip()
            if app_server_policy_override is not None:
                clone.context_snapshot["app_server_policy"] = copy.deepcopy(dict(app_server_policy_override))
            if app_server_settings_override is not None:
                existing_settings = dict(clone.context_snapshot.get("app_server_settings") or {})
                existing_settings.update(copy.deepcopy(dict(app_server_settings_override)))
                clone.context_snapshot["app_server_settings"] = existing_settings
            if app_server_dynamic_tools_override is not None:
                clone.context_snapshot["app_server_dynamic_tools"] = copy.deepcopy(list(app_server_dynamic_tools_override))
            if model_selection_override is not None:
                clone.model_selection = {
                    str(k): v
                    for k, v in dict(model_selection_override).items()
                    if v is not None and str(v).strip()
                }
            clone.merged_into_conversation_id = ""
            clone.merged_at = ""
            clone.worktree_registrations = []
            from backend.conversations.thread_resources import resource_reference
            clone.resource_references = [resource_reference(item["attachment_type"], item["identity_key"], item["payload"])
                for item in source.resource_references]

            # A branch may inspect the same checkout, but it must not become a
            # second owner of an isolated worktree. Preserve the effective path
            # as a shared workspace instead.
            if clone.git_isolated:
                clone.workspace_root = clone.worktree_path or clone.workspace_root
                clone.worktree_path = ""
                clone.git_isolated = False
            if cwd_override is not None and str(cwd_override).strip():
                resolved_cwd = str(Path(cwd_override).expanduser().resolve())
                self._apply_workspace_binding(
                    clone,
                    workspace_root=resolved_cwd,
                    git_branch="",
                    worktree_path="",
                    git_isolated=False,
                    execution_cwd=resolved_cwd,
                    update_sidebar=False,
                )
            if transcript_override is not None and clone.conversation_type == "main":
                from backend.memory.pollution import fork_memory_state
                from backend.memory.settings import memory_settings_for_workspace

                clone_workspace = clone.worktree_path or clone.workspace_root or ""
                clone_memory_settings = memory_settings_for_workspace(clone_workspace)
                parent_effective_mode = (
                    "polluted"
                    if bool(getattr(source, "memory_polluted", False))
                    else source.memory_mode
                )
                (
                    clone.memory_mode,
                    clone.memory_polluted,
                    clone.memory_pollution_sources,
                ) = fork_memory_state(
                    parent_effective_mode,
                    clone.transcript,
                    memory_settings=clone_memory_settings,
                )
            if ephemeral:
                # Keep the inherited model context, but give the fork no
                # ownership of its parent's durable plan or session files.
                from backend.agent.plans import PLAN_FILE_REFERENCE_KEY, PLAN_RECOVERY_STATUS_KEY, PLAN_SLUG_KEY

                clone.memory_mode = "disabled"
                for key in (PLAN_FILE_REFERENCE_KEY, PLAN_RECOVERY_STATUS_KEY, PLAN_SLUG_KEY):
                    clone.context_snapshot.pop(key, None)
                self._commit_record(clone)
                return clone
            # Claude Code forks never share a plan slug/file with the source.
            # Copy the plan before committing the clone so a filesystem error
            # cannot leave a half-created conversation that points at the
            # source owner's mutable plan.
            from backend.agent.plans import cleanup_plan_file, copy_plan_for_fork
            from backend.conversations.turn_environment_state import TurnEnvironmentState

            from backend.official_agents.session_store import OfficialSessionStore
            official_sessions = OfficialSessionStore(self)

            copied_plan_path = None
            turn_params = TurnEnvironmentState(self)
            should_clone_turn_params = (
                transcript_override is None
                and cwd_override is None
                and permission_mode_override is None
                and app_server_policy_override is None
            )
            try:
                _new_slug, copied_plan_path = copy_plan_for_fork(
                    source.context_snapshot,
                    clone.context_snapshot,
                    clone.execution_cwd or source.execution_cwd or None,
                )
                if should_clone_turn_params:
                    turn_params.clone(source.id, clone.id)
                official_sessions.clone(source.id, clone.id)
                self._commit_record(clone)
            except Exception:
                if attach_to_source:
                    self.delete_conversation(clone.id, lifecycle_lock=clone_lock)
                official_sessions.delete(clone.id)
                cleanup_plan_file(copied_plan_path)
                turn_params.delete(clone.id)
                raise
            self._cache_record(clone)
            if not attach_to_source and not ephemeral:
                self.thread_sections.copy_thread_placement(source.id, clone.id)
            return clone

    @staticmethod
    def _messages_equal(left: Any, right: Any) -> bool:
        try:
            return json.dumps(left, ensure_ascii=False, sort_keys=True, separators=(",", ":")) == json.dumps(
                right, ensure_ascii=False, sort_keys=True, separators=(",", ":")
            )
        except (TypeError, ValueError):
            return left == right

    def merge_conversation_fast_forward(
        self,
        source_conversation_id: str,
        target_conversation_id: str,
    ) -> tuple[ConversationRecord | None, ConversationRecord | None, str]:
        """Fast-forward a branch into its direct parent with explicit conflicts.

        Merging is intentionally not a heuristic transcript splice. It is
        allowed only when the target still equals the exact branch prefix (or
        already equals the complete source transcript); otherwise the caller
        receives a conflict and no record is modified.
        """
        with self._store_lock(source_conversation_id, target_conversation_id):
            source = self._load_record_for_mutation(source_conversation_id)
            target = self._load_record_for_mutation(target_conversation_id)
            if source is None or target is None:
                return source, target, "conversation_not_found"
            if source.id == target.id:
                return source, target, "same_conversation"
            if str(source.parent_conversation_id or "") != target.id:
                return source, target, "source_is_not_direct_child"
            if source.archived or target.archived:
                return source, target, "archived_conversation"
            if source.merged_into_conversation_id and source.merged_into_conversation_id != target.id:
                return source, target, "already_merged_elsewhere"

            from backend.official_agents.session_store import OfficialSessionStore
            official_sessions = OfficialSessionStore(self)
            if not official_sessions.merge_compatible(source.id, target.id):
                return source, target, "official_agent_mismatch"

            source_messages = copy.deepcopy(source.transcript)
            rebind_transcript_turn_diffs(source_messages, target.id)
            target_messages = target.transcript
            parent_index = source.parent_message_index
            if parent_index is None:
                parent_index = -1
            prefix_length = max(0, min(len(source_messages), parent_index + 1))
            prefix = source_messages[:prefix_length]

            if len(target_messages) == len(source_messages) and all(
                self._messages_equal(a, b) for a, b in zip(target_messages, source_messages)
            ):
                source.merged_into_conversation_id = target.id
                source.merged_at = source.merged_at or utc_now_iso()
                source.updated_at = source.merged_at
                self._commit_record(source)
                self._cache_record(source)
                return source, target, "already_up_to_date"

            if len(target_messages) != len(prefix) or not all(
                self._messages_equal(a, b) for a, b in zip(target_messages, prefix)
            ):
                return source, target, "target_diverged"

            target.transcript = source_messages
            target.message_count = len(target.transcript)
            target.context_snapshot = copy.deepcopy(source.context_snapshot)
            target.summary = source.summary
            target.compaction_state = source.compaction_state
            target.compaction_summary = source.compaction_summary
            target.memory_mode = source.memory_mode
            target.memory_polluted = source.memory_polluted
            target.memory_pollution_sources = copy.deepcopy(
                source.memory_pollution_sources
            )
            target.goal = copy.deepcopy(source.goal)
            target.updated_at = utc_now_iso()
            source.merged_into_conversation_id = target.id
            source.merged_at = target.updated_at
            source.updated_at = target.updated_at
            official_sessions.reset_native_session(target.id)
            self._commit_record(target)
            self._commit_record(source)
            self._cache_record(target)
            self._cache_record(source)
            return source, target, "merged"

    def export_conversation_tree(
        self,
        conversation_id: str,
        *,
        include_descendants: bool = True,
    ) -> dict[str, Any] | None:
        """Return a versioned, self-contained session-tree export payload."""
        selected = self.get_conversation(conversation_id)
        if selected is None:
            return None
        summaries = {item.id: item for item in self.list_conversations(include_attached=True)}
        root_id = selected.id
        seen: set[str] = set()
        while root_id and root_id not in seen:
            seen.add(root_id)
            parent_id = str(getattr(summaries.get(root_id), "parent_conversation_id", "") or "")
            if not parent_id or parent_id not in summaries:
                break
            root_id = parent_id

        ids = [selected.id]
        if include_descendants:
            ids = [root_id]
            queue = [root_id]
            while queue:
                parent_id = queue.pop(0)
                child_ids = [
                    item.id for item in summaries.values()
                    if str(getattr(item, "parent_conversation_id", "") or "") == parent_id
                ]
                for child_id in sorted(child_ids):
                    if child_id not in ids:
                        ids.append(child_id)
                        queue.append(child_id)

        records: list[dict[str, Any]] = []
        for item_id in ids:
            record = self.get_conversation(item_id)
            if record is not None:
                records.append(project_public_conversation(record, defer_turn_diff=False))
        return {
            "schema": "minicode.conversation.export",
            "version": 1,
            "exported_at": utc_now_iso(),
            "root_conversation_id": root_id,
            "selected_conversation_id": selected.id,
            "include_descendants": bool(include_descendants),
            "conversations": records,
        }

    def save_conversation(
        self,
        record: ConversationRecord,
        *,
        read_receipt_update: dict[str, Any] | None = None,
    ) -> ConversationRecord:
        with ExitStack() as ownership:
            if record.attached_to_thread_id:
                if record.attached_to_thread_id != record.parent_conversation_id or record.attached_to_thread_id == record.id:
                    raise ValueError("Attached threads require a distinct fork source")
                ownership.enter_context(self.conversation_lifecycle(record.attached_to_thread_id))
                if self.get_conversation_summary(record.attached_to_thread_id) is None:
                    raise ValueError(f"Attached thread source '{record.attached_to_thread_id}' not found")
            ownership.enter_context(self._store_lock(record.id))
            record.updated_at = utc_now_iso()
            record.message_count = len(record.transcript)
            self._commit_record(record, read_receipt_update=read_receipt_update)
            self._cache_record(record)
            return record

    def list_conversations(
        self,
        *,
        conversation_type: ConversationType | None = None,
        include_attached: bool = False,
        use_state_db_only: bool = False,
    ) -> list[ConversationSummary]:
        _, _, conversations = self.list_conversations_with_revision(
            conversation_type=conversation_type,
            include_attached=include_attached,
            use_state_db_only=use_state_db_only,
        )
        return conversations

    def list_conversations_with_revision(
        self,
        *,
        conversation_type: ConversationType | None = None,
        include_attached: bool = False,
        use_state_db_only: bool = False,
    ) -> tuple[str, int, list[ConversationSummary]]:
        return self.directory.all_summaries(
            normalize_conversation_type(conversation_type) if conversation_type is not None else None,
            include_attached=include_attached,
            use_state_db_only=use_state_db_only,
        )

    def store_instance_id(self) -> str:
        """Read the atomically published identity without waiting on history writers."""
        try:
            return self._read_store_instance_id()
        except FileNotFoundError:
            # Only first creation changes storage. Recheck under the existing
            # cross-process lock so concurrent openers publish one identity.
            with self._store_lock():
                return self._read_or_create_store_instance_id_unlocked()

    def _list_conversations_unlocked(
        self,
        *,
        conversation_type: ConversationType | None = None,
    ) -> list[ConversationSummary]:
        self._ensure_summary_index_loaded()
        conversations = [
            copy.deepcopy(item)
            for item in (self._summary_index or {}).values()
            if not item.attached_to_thread_id and not getattr(item, "ephemeral", False)
        ]
        if conversation_type is not None:
            normalized_type = normalize_conversation_type(conversation_type)
            conversations = [
                item
                for item in conversations
                if normalize_conversation_type(getattr(item, "conversation_type", None)) == normalized_type
            ]
        # Keep the sidebar stable while a task is running. updated_at changes
        # for messages, snapshots, goals, renames, and permission updates, so
        # using it here made conversations and entire workspace groups jump.
        # Creation time changes only for an explicit new conversation.
        conversations.sort(key=lambda item: (item.created_at, item.id), reverse=True)
        return conversations

    def ensure_no_attached_threads(self, conversation_id: str) -> None:
        # SQLite is a derived index. Check canonical metadata even after an
        # index loss or failed publication; unreadable metadata must propagate.
        with self._process_lock:
            for identifier, stamp in self._discover_summary_stamps().items():
                if identifier == conversation_id:
                    continue
                summary = (self._summary_index.get(identifier)
                    if self._summary_index_stamps.get(identifier) == stamp
                    else self._load_summary(identifier, disk_stamp=stamp))
                if summary is not None and summary.attached_to_thread_id == conversation_id:
                    raise AttachedThreadsExistError(summary.id)

    def find_lineage_referents(self, conversation_id: str) -> list[str]:
        """Return surviving conversation IDs whose `history_base` references `conversation_id`."""
        referents: list[str] = []
        with self._process_lock:
            for identifier, stamp in self._discover_summary_stamps().items():
                if identifier == conversation_id:
                    continue
                summary = (
                    self._summary_index.get(identifier)
                    if self._summary_index_stamps.get(identifier) == stamp
                    else self._load_summary(identifier, disk_stamp=stamp)
                )
                if summary is None or not isinstance(summary.history_base, dict):
                    continue
                if str(summary.history_base.get("thread_id") or "").strip() == conversation_id:
                    referents.append(summary.id)
        return sorted(referents)

    def ensure_no_lineage_referents(self, conversation_id: str) -> None:
        """Block deletion of any ancestor conversation still referenced by a shallow fork."""
        referents = self.find_lineage_referents(conversation_id)
        if referents:
            raise LineageReferentsExistError(
                referents[0],
                ancestor_id=conversation_id,
                referent_ids=tuple(referents),
            )

    def resolve_rollout_lineage(
        self,
        conversation_id: str,
        *,
        mode: LineageResolutionMode = LineageResolutionMode.EXISTING,
    ) -> RolloutLineage:
        return _resolve_rollout_lineage(self, conversation_id, mode=mode)

    def materialize_lineage(self, conversation_id: str) -> ConversationRecord | None:
        """Materialize a shallow-forked conversation into a self-contained copy and detach `history_base`."""
        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id)
            if record is None:
                return None
            if record.history_base is None:
                return record
            record.history_base = None
            record.updated_at = utc_now_iso()
            self._commit_record(record)
            self._cache_record(record)
            return copy.deepcopy(record)

    def delete_conversation(
        self,
        conversation_id: str,
        *,
        lifecycle_lock: _LifecycleOwner | None = None,
        expected_revision: int | None = None,
    ) -> bool:
        with self.conversation_lifecycle(conversation_id, lock=lifecycle_lock), self._store_lock(conversation_id):
            if self.is_live_ephemeral(conversation_id):
                if expected_revision is not None and self._ephemeral_records[conversation_id].revision != expected_revision:
                    return False
                return self.release_ephemeral(conversation_id)
            self.ensure_no_attached_threads(conversation_id)
            self.ensure_no_lineage_referents(conversation_id)
            safe_id = self._safe_id(conversation_id)
            manifest_path = self._manifest_path_for(conversation_id)
            if expected_revision is not None:
                # A provisional thread may have been rebound by another writer
                # since the failed create. Verify the published revision under
                # the same manifest lock held through tombstone publication.
                self._manifest_cache.pop(conversation_id, None)
            manifest = self._read_manifest(conversation_id, log_errors=False)
            if manifest is not None and self._manifest_is_deleted(manifest):
                return False
            if expected_revision is not None and (
                manifest is None or self._manifest_revision(manifest) != expected_revision
            ):
                return False
            paths = {
                self._meta_path_for(conversation_id),
                self._transcript_path_for(conversation_id),
                self._snapshot_path_for(conversation_id),
                self._legacy_path_for(conversation_id),
            }
            paths.update(self._base_dir.glob(f"{safe_id}.g*.meta.json"))
            paths.update(self._base_dir.glob(f"{safe_id}.g*.transcript.jsonl"))
            paths.update(self._base_dir.glob(f"{safe_id}.g*.snapshot.json"))
            paths.update(self._base_dir.glob(f"{safe_id}.g*.projection.jsonl"))
            paths.update(compressed_history_path(path) for path in tuple(paths))
            paths.update(self._base_dir.glob(f"{safe_id}.g*.transcript.jsonl.zst"))
            paths.update(self._base_dir.glob(f"{safe_id}.g*.snapshot.json.zst"))
            paths.update(self._base_dir.glob(f"{safe_id}.g*.projection.jsonl.zst"))
            if not manifest_path.exists() and not any(path.exists() for path in paths):
                return False

            known_generations = self._manifest_generations(manifest or {})
            loaded = self._load_record(conversation_id) if manifest is None else None
            creation_command_id = (
                manifest.get("metadata", {}).get("creation_command_id", "") if manifest is not None
                else loaded.creation_command_id if loaded is not None else ""
            )
            from backend.conversations.visualization_resources import LocalVisualizationResource

            resource = LocalVisualizationResource(conversation_id,
                manifest.get("metadata", {}).get("created_at", "") if manifest is not None else loaded.created_at,
                manifest.get("metadata", {}).get("visualization_directory_uri", "")
                if manifest is not None else loaded.visualization_directory_uri) if manifest is not None or loaded is not None else None
            last_generation = max(
                [*known_generations, self._manifest_revision(manifest or {}), int(getattr(loaded, "revision", 0) or 0)],
                default=0,
            )
            deletion_generation = last_generation + 1
            tombstone = {
                "schema": _STORAGE_MANIFEST_SCHEMA,
                "version": _STORAGE_MANIFEST_VERSION,
                "conversation_id": safe_id,
                "deleted": True,
                "deleted_at": utc_now_iso(),
                "deletion_generation": deletion_generation,
                "creation_command_id": creation_command_id,
            }

            # The atomic tombstone replacement is the delete commit point.
            # Generation/legacy cleanup happens only after readers can no
            # longer recover the record, so a crash cannot expose a partially
            # unlinked conversation or resurrect a legacy fallback.
            try:
                with self._store_lock():
                    self._advance_store_revision_unlocked()
                    self._safe_write_text(
                        manifest_path,
                        json.dumps(tombstone, ensure_ascii=False, indent=2),
                        encoding="utf-8",
                    )
                    self.directory.committed(None, conversation_id=conversation_id,
                        revision=self._read_store_revision_unlocked())
            except Exception:
                published = self._read_manifest(conversation_id, log_errors=False)
                if not (
                    published is not None
                    and self._manifest_is_deleted(published)
                    and self._manifest_deletion_generation(published)
                    == deletion_generation
                ):
                    raise

            manifest_stat = manifest_path.stat()
            self.thread_sections.remove_thread(conversation_id)
            self._manifest_cache[conversation_id] = (
                (manifest_stat.st_mtime_ns, manifest_stat.st_size),
                tombstone,
            )
            with self._process_lock:
                self._record_cache.pop(conversation_id, None)
                self._partial_projection_cache.pop(conversation_id, None)
                self._record_cache_stamps.pop(conversation_id, None)
                if self._summary_index is not None:
                    self._summary_index.pop(conversation_id, None)
                self._summary_index_stamps.pop(conversation_id, None)

            for path in paths:
                if path.exists():
                    try:
                        path.unlink()
                    except OSError as exc:
                        # The deletion is already authoritative. Retaining an
                        # unreachable generation is safer than reporting that
                        # the old record may still be live.
                        logger.warning(
                            "Failed to remove deleted conversation file %s: %s",
                            path,
                            exc,
                        )
            from backend.official_agents.session_store import OfficialSessionStore
            try:
                OfficialSessionStore(self).delete(conversation_id)
            except OSError:
                logger.warning("Failed to remove official agent binding for %s", conversation_id, exc_info=True)
            from backend.conversations.turn_environment_state import TurnEnvironmentState
            from backend.conversations.visualization_resources import is_visualization_not_found, remove_local_visualization_directory
            from backend.conversations.visualization_state import VisualizationStateStore
            from backend.mcp.app_runtime import MCPAppInvocationStore

            # Metadata deletion already committed. Each resource cleanup has
            # the original lifecycle fence, as native main's artifact cleanup.
            cleanups = [lambda: TurnEnvironmentState(self).delete(conversation_id),
                lambda: MCPAppInvocationStore(self).delete(conversation_id),
                lambda: VisualizationStateStore(self).delete(conversation_id)]
            if resource is not None:
                cleanups.append(lambda: remove_local_visualization_directory(resource))
            for cleanup in cleanups:
                try:
                    cleanup()
                except Exception as error:
                    if not is_visualization_not_found(error):
                        logger.warning("Failed to remove visualization resources for deleted thread %s: %s",
                            conversation_id, error, exc_info=True)
            return True

    def append_transcript_message(
        self, conversation_id: str, message: dict[str, Any], *, before_message_id: str | None = None,
    ) -> ConversationRecord | None:
        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id, copy_history=False)
            if record is None:
                return None
            next_message = project_public_transcript_message(message)
            # User input may be re-dispatched after a crash while it is still
            # marked inflight in the durable queue.  The message id is the
            # lifecycle key, so appending it twice would permanently duplicate
            # the user's turn in the transcript.  Replace the existing entry
            # in place when a stable id is present; legacy callers without an
            # id retain the historical append behaviour.
            next_id = str(next_message.get("id") or "").strip()
            replace_index = -1
            if next_id and str(next_message.get("role") or "") == "user":
                replace_index = next(
                    (
                        index
                        for index in range(len(record.transcript) - 1, -1, -1)
                        if str(record.transcript[index].get("id") or "").strip() == next_id
                        and str(record.transcript[index].get("role") or "") == "user"
                    ),
                    -1,
                )
            if replace_index >= 0:
                merge_message_delegations(record.transcript[replace_index], next_message)
                record.transcript[replace_index] = next_message
            elif before_message_id:
                # A prompt hook can finish after the turn's crash-recovery
                # placeholder. Insert its accepted user ahead of that row in
                # one locked mutation, leaving concurrent transcript work intact.
                replace_index = next((i for i, row in enumerate(record.transcript)
                    if row.get("id") == before_message_id and row.get("turn_id") == next_message.get("turn_id")
                    and row.get("role") == "assistant"), len(record.transcript))
                record.transcript.insert(replace_index, next_message)
            else:
                record.transcript.append(next_message)
            record.message_count = len(record.transcript)
            if record.title == "New chat" and next_message.get("role") == "user":
                record.title = _derive_title(
                    str(next_message.get("display_content", next_message.get("content", ""))),
                    message_format=next_message.get("user_message_format") or message.get("user_message_format"),
                )
            record.updated_at = utc_now_iso()
            self._commit_record(record, normalized_prefix=replace_index if replace_index >= 0 else len(record.transcript) - 1)
            self._cache_record(record)
            return record

    def upsert_transcript_message(
        self, conversation_id: str, message: dict[str, Any], *, before_message_id: str | None = None,
    ) -> ConversationRecord | None:
        """Persist one message lifecycle by its stable id.

        Codex rollout items and Claude Code transcript messages are durable
        before the whole turn finishes. MiniCode's assistant message id is
        already stable for the full turn, so use it as the same lifecycle key:
        insert the first partial projection, then replace that record at tool
        and terminal boundaries. This keeps completed process work after an app
        restart without creating duplicate assistant messages.
        """
        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id, copy_history=False)
            if record is None:
                return None
            next_message = project_public_transcript_message(message)
            message_id = str(next_message.get("id") or "").strip()
            replace_index = -1
            if message_id:
                replace_index = next(
                    (
                        index
                        for index in range(len(record.transcript) - 1, -1, -1)
                        if str(record.transcript[index].get("id") or "").strip() == message_id
                    ),
                    -1,
                )
            if replace_index >= 0:
                merge_message_delegations(record.transcript[replace_index], next_message)
                record.transcript[replace_index] = next_message
            elif before_message_id and next_message.get("turn_id"):
                # A pre-turn compaction can finish after both its user row
                # and assistant placeholder were durably written. Locate the
                # original row only on first insert, under this store lock.
                replace_index = next((i for i, row in enumerate(record.transcript)
                    if row.get("id") == before_message_id and row.get("turn_id") == next_message["turn_id"]),
                    len(record.transcript))
                record.transcript.insert(replace_index, next_message)
            else:
                record.transcript.append(next_message)
            record.message_count = len(record.transcript)
            if record.title == "New chat" and next_message.get("role") == "user":
                record.title = _derive_title(
                    str(next_message.get("display_content", next_message.get("content", ""))),
                    message_format=next_message.get("user_message_format") or message.get("user_message_format"),
                )
            record.updated_at = utc_now_iso()
            # Partial turn snapshots are committed only at meaningful
            # lifecycle boundaries, never for every streamed token.
            self._commit_record(record, normalized_prefix=replace_index if replace_index >= 0 else len(record.transcript) - 1)
            self._cache_record(record)
            return record

    def update_transcript_tool_call(
        self,
        conversation_id: str,
        *,
        message_id: str | None = None,
        tool_call_id: str | None = None,
        process_id: str | None = None,
        updates: Mapping[str, Any],
    ) -> ConversationRecord | None:
        """Atomically patch one persisted tool_call record in place."""
        target_msg = str(message_id or "").strip()
        target_call = str(tool_call_id or "").strip()
        target_proc = str(process_id or "").strip()
        if not target_call and not target_proc:
            return None
        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id, copy_history=False)
            if record is None:
                return None
            matched_index = -1
            for index in range(len(record.transcript) - 1, -1, -1):
                entry = record.transcript[index]
                if not isinstance(entry, dict):
                    continue
                if target_msg and str(entry.get("id") or "").strip() != target_msg:
                    continue
                calls = entry.get("tool_calls")
                if not isinstance(calls, list):
                    continue
                changed = False
                updated_calls = []
                for call in calls:
                    if not isinstance(call, dict):
                        updated_calls.append(call)
                        continue
                    cid = str(call.get("id") or call.get("tool_call_id") or call.get("toolCallId") or "").strip()
                    pid = str(call.get("processId") or call.get("process_id") or call.get("commandId") or call.get("command_id") or "").strip()
                    if (target_call and cid == target_call) or (target_proc and pid == target_proc):
                        merged = dict(call)
                        for uk, uv in updates.items():
                            if uv is None:
                                merged.pop(uk, None)
                            else:
                                merged[uk] = uv
                        updated_calls.append(merged)
                        changed = True
                    else:
                        updated_calls.append(call)
                if changed:
                    patched_entry = dict(entry)
                    patched_entry["tool_calls"] = updated_calls
                    record.transcript[index] = project_public_transcript_message(patched_entry)
                    matched_index = index
                    break
            if matched_index < 0:
                return None
            record.updated_at = utc_now_iso()
            self._commit_record(record, normalized_prefix=matched_index)
            self._cache_record(record)
            return record

    def commit_turn_projection(
        self,
        conversation_id: str,
        *,
        assistant_message: dict[str, Any] | None,
        context_snapshot: dict[str, Any] | None = None,
        summary: str | None = None,
        expected_revision: int | None = None,
        context_delta: dict[str, Any] | None = None,
        partial: bool = False,
        return_record: bool = True,
        source_user_message_ids: list[str] | None = None,
        source_run_id: str = "",
        publish_attention: bool = True,
    ) -> ConversationRecord | ConversationSummary | None:
        """Atomically publish one terminal conversation projection.

        The execution journal remains the recovery source of truth. This
        method publishes its transcript, context, and summary projections in
        one repository generation so readers never observe a terminal message
        paired with the previous context snapshot (or vice versa).
        """

        if partial and (assistant_message is None or context_delta is None):
            raise ValueError("Partial projections require an assistant message and context delta")

        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id, copy_history=return_record)
            if record is None:
                return None
            projected_message = (
                project_public_transcript_message(assistant_message)
                if assistant_message is not None
                else None
            )
            current_revision = max(0, int(getattr(record, "revision", 0) or 0))
            if source_user_message_ids is not None:
                admissions = record.context_snapshot.get("turn_admissions", {})
                user_ids = [str(item.get("id") or "") for item in record.transcript if item.get("role") == "user"
                    and (str(item.get("id") or "") in admissions
                        or not any(block.get("type") == "realtime" for block in item.get("blocks", [])))]
                if (
                    not source_user_message_ids
                    or not set(source_user_message_ids).issubset(user_ids)
                    or user_ids[-1] not in source_user_message_ids
                    or any(
                        source_run_id and message_id in admissions
                        and str(admissions[message_id].get("run_id") or "") != source_run_id
                        for message_id in source_user_message_ids
                    )
                ):
                    raise ConversationWriteConflict(conversation_id, expected=expected_revision if expected_revision is not None else current_revision, current=current_revision)
            if expected_revision is not None and current_revision != expected_revision:
                message_id = str((projected_message or {}).get("id") or "").strip()
                existing_message = next(
                    (
                        item
                        for item in reversed(record.transcript)
                        if message_id
                        and str(item.get("id") or "").strip() == message_id
                    ),
                    None,
                )
                # Crash recovery is idempotent when the atomic generation was
                # published but its journal receipt was not. Never overwrite a
                # newer generation merely to replay an older pending record.
                if (
                    projected_message is not None
                    and existing_message == projected_message
                    and (context_delta is None or apply_context_snapshot_delta(record.context_snapshot, context_delta) == record.context_snapshot)
                ):
                    return record if return_record else record.to_summary()
                manifest = self._read_manifest(conversation_id, log_errors=False) or {}
                projection_revision = int(manifest.get("projection_revision") or manifest.get("current_generation") or current_revision)
                # Renaming/archiving while a turn streams does not change its
                # input history. Preserve that newer metadata and commit the
                # projection only when its context checkpoint is still current.
                owned_delta = context_delta is not None and source_user_message_ids is not None
                if expected_revision > current_revision or (expected_revision < projection_revision and not owned_delta):
                    raise ConversationWriteConflict(
                        conversation_id,
                        expected=expected_revision,
                        current=current_revision,
                    )
            normalized_prefix = len(record.transcript)
            receipt_update = None
            if assistant_message is not None:
                next_message = projected_message or {}
                message_id = str(next_message.get("id") or "").strip()
                replace_index = -1
                if message_id:
                    replace_index = next(
                        (
                            index
                            for index in range(len(record.transcript) - 1, -1, -1)
                            if str(record.transcript[index].get("id") or "").strip()
                            == message_id
                        ),
                        -1,
                    )
                if replace_index >= 0:
                    normalized_prefix = replace_index
                    previous_notification = record.transcript[replace_index].get("metadata", {}).get("completion_notification")
                    merge_message_delegations(record.transcript[replace_index], next_message)
                    record.transcript[replace_index] = next_message
                else:
                    previous_notification = None
                    record.transcript.append(next_message)
                notification = next_message.get("metadata", {}).get("completion_notification")
                if (publish_attention and not partial and notification is not None and previous_notification is None
                        and publish_turn_attention(record, next_message)):
                    receipt_update = stored_read_receipt(record)
            record.context_snapshot = (
                apply_context_snapshot_delta(record.context_snapshot, copy.deepcopy(context_delta))
                if context_delta is not None
                else copy.deepcopy(dict(context_snapshot or {}))
            )
            if summary is not None:
                record.summary = str(summary)
            record.message_count = len(record.transcript)
            record.updated_at = utc_now_iso()
            if context_delta is not None:
                record.transcript = record.transcript[:normalized_prefix] + _normalize_loaded_transcript(
                    record.transcript[normalized_prefix:], index_offset=normalized_prefix)
                self._commit_metadata(record, transcript_from=normalized_prefix, context_delta=context_delta,
                    content_changed=assistant_message is not None, read_receipt_update=receipt_update,
                    partial=partial)
            else:
                self._commit_record(record, normalized_prefix=normalized_prefix, read_receipt_update=receipt_update)
            self._cache_record(record, copy_record=return_record)
            return record if return_record else record.to_summary()

    def update_tool_call(self, conversation_id: str, *, message_id: str, tool_call: dict[str, Any]) -> bool:
        """Update one owned tool fact without replacing its completed answer or context."""
        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id, copy_history=False)
            if record is None:
                return False
            message_index = next((index for index, item in enumerate(record.transcript) if item.get("id") == message_id), None)
            if message_index is None:
                return False
            message = copy.deepcopy(record.transcript[message_index])
            record.transcript[message_index] = message
            projected = copy.deepcopy(tool_call)
            calls = message.setdefault("tool_calls", [])
            previous = next((tool for tool in calls if tool["id"] == projected["id"]), None)
            if previous is not None and (previous.get("delegations") or projected.get("delegations")):
                projected["delegations"] = merge_delegation_facts(previous.get("delegations", []), projected.get("delegations", []))
            for index, tool in enumerate(calls):
                if tool["id"] == projected["id"]:
                    calls[index] = projected
                    break
            else:
                calls.append(projected)
            blocks = message.setdefault("blocks", [])
            for block in blocks:
                if block.get("type") == "tool_call" and block["record"]["id"] == projected["id"]:
                    block["record"] = copy.deepcopy(projected)
                    break
            else:
                blocks.append({"type": "tool_call", "record": copy.deepcopy(projected)})
            record.updated_at = utc_now_iso()
            self._commit_record(record, normalized_prefix=message_index)
            self._cache_record(record, copy_record=False)
            return True

    def update_tool_delegation(
        self, conversation_id: str, *, message_id: str, tool_call_id: str, delegation: dict[str, Any],
    ) -> bool:
        """Publish a real detached-child lifecycle to its original parent item."""
        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id, copy_history=False)
            if record is None:
                return False
            message_index = next((index for index, item in enumerate(record.transcript) if item.get("id") == message_id), None)
            if message_index is None:
                return False
            message = copy.deepcopy(record.transcript[message_index])
            record.transcript[message_index] = message
            records = [*message.get("tool_calls", []), *(block["record"] for block in message.get("blocks", []) if block.get("type") == "tool_call")]
            changed = False
            for tool in records:
                if tool["id"] == tool_call_id:
                    tool["delegations"] = merge_delegation_facts(tool.get("delegations", []), project_public_tool_call({"delegations": [delegation]}).get("delegations") or [delegation])
                    changed = True
            if not changed:
                return False
            record.updated_at = utc_now_iso()
            self._commit_record(record, normalized_prefix=message_index)
            self._cache_record(record, copy_record=False)
            return True

    def append_process_block(self, conversation_id: str, *, message_id: str, process_block: dict[str, Any]) -> bool:
        """Persist one late process block onto its original assistant message."""
        projected = project_public_content_block(copy.deepcopy(process_block))
        if projected is None or projected.get("type") != "process" or not str(projected.get("id") or "").strip():
            return False
        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id, copy_history=False)
            if record is None:
                return False
            message_index = next((index for index, item in enumerate(record.transcript) if item.get("id") == message_id), None)
            if message_index is None:
                return False
            message = copy.deepcopy(record.transcript[message_index])
            record.transcript[message_index] = message
            blocks = message.setdefault("blocks", [])
            for index, block in enumerate(blocks):
                if block.get("type") == "process" and block.get("id") == projected["id"]:
                    blocks[index] = projected
                    break
            else:
                blocks.append(projected)
            record.updated_at = utc_now_iso()
            self._commit_record(record, normalized_prefix=message_index)
            self._cache_record(record, copy_record=False)
            return True

    def commit_turn_admission(
        self,
        conversation_id: str,
        *,
        user_message: dict[str, Any],
        context_snapshot: dict[str, Any],
        assistant_message: dict[str, Any] | None = None,
        expected_revision: int | None = None,
        rewind_projection: dict[str, Any] | None = None,
        agent_mode: str | None = None,
        expected_agent_mode_revision: int | None = None,
        permission_mode: str | None = None,
        expected_permission_mode_revision: int | None = None,
        workspace_binding: dict[str, Any] | None = None,
        expected_workspace_binding_revision: int | None = None,
        execution_cwd: str = "",
        return_record: bool = True,
    ) -> ConversationRecord | ConversationSummary | None:
        """Admit one user and, for steer, its ordered physical-turn boundary."""

        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id, copy_history=return_record)
            if record is None:
                return None
            next_message = project_public_transcript_message(user_message)
            next_assistant = project_public_transcript_message(assistant_message) if assistant_message is not None else None
            message_id = str(next_message.get("id") or "").strip()
            current_revision = max(0, int(getattr(record, "revision", 0) or 0))
            if expected_revision is not None and current_revision != expected_revision:
                existing_message = next(
                    (
                        item
                        for item in reversed(record.transcript)
                        if message_id
                        and str(item.get("id") or "").strip() == message_id
                    ),
                    None,
                )
                if (
                    existing_message == next_message
                    and record.context_snapshot == context_snapshot
                    and (next_assistant is None or next_assistant in record.transcript)
                ):
                    return record if return_record else record.to_summary()
                raise ConversationWriteConflict(
                    conversation_id,
                    expected=expected_revision,
                    current=current_revision,
                )

            normalized_prefix = len(record.transcript)
            if rewind_projection is not None:
                normalized_prefix = 0
                previous_read_revision = record.read_state.get("revision")
                retire_removed_unread_turn(record, rewind_projection["transcript"],
                    expected_revision=rewind_projection.get("expected_read_state_revision", ""))
                rewind_receipt = stored_read_receipt(record) if record.read_state.get("revision") != previous_read_revision else None
                record.transcript = project_public_transcript(rewind_projection["transcript"])
                record.summary = rewind_projection["summary"]
                record.memory_pollution_sources = list(rewind_projection["memory_pollution_sources"])
                record.memory_polluted = bool(record.memory_pollution_sources)
                if record.memory_polluted:
                    record.memory_mode = "polluted"
                elif record.memory_mode == "polluted":
                    record.memory_mode = "enabled"
            if next_assistant is not None:
                assistant_index = next((index for index, item in enumerate(record.transcript)
                    if item.get("id") == next_assistant["id"]), -1)
                if assistant_index >= 0:
                    normalized_prefix = min(normalized_prefix, assistant_index)
                    merge_message_delegations(record.transcript[assistant_index], next_assistant)
                    record.transcript[assistant_index] = next_assistant
                else:
                    record.transcript.append(next_assistant)
            replace_index = next(
                (
                    index
                    for index in range(len(record.transcript) - 1, -1, -1)
                    if message_id
                    and str(record.transcript[index].get("id") or "").strip()
                    == message_id
                ),
                -1,
            )
            if replace_index >= 0:
                normalized_prefix = min(normalized_prefix, replace_index)
                realtime_blocks = [block for block in record.transcript[replace_index].get("blocks", [])
                    if block.get("type") == "realtime"]
                if realtime_blocks and not next_message.get("blocks"):
                    next_message["blocks"] = realtime_blocks
                merge_message_delegations(record.transcript[replace_index], next_message)
                record.transcript[replace_index] = next_message
            else:
                record.transcript.append(next_message)
            previous_snapshot = record.context_snapshot
            record.context_snapshot = copy.deepcopy(dict(context_snapshot or {})) if return_record else dict(context_snapshot or {})
            if (agent_mode is not None and expected_agent_mode_revision is not None
                    and record.agent_mode_revision == expected_agent_mode_revision):
                record.agent_mode = normalize_conversation_agent_mode(agent_mode)
                record.agent_mode_revision += 1
            if (permission_mode is not None and expected_permission_mode_revision is not None
                    and record.permission_mode_revision == expected_permission_mode_revision):
                self._apply_permission_mode(record, normalize_permission_mode(permission_mode))
            if (expected_workspace_binding_revision is not None
                    and record.workspace_binding_revision == expected_workspace_binding_revision):
                if workspace_binding is not None:
                    self._apply_workspace_binding(record, **workspace_binding, update_sidebar=False)
                elif execution_cwd and not record.execution_cwd:
                    record.execution_cwd = execution_cwd
                    record.workspace_binding_revision += 1
            record.message_count = len(record.transcript)
            if record.title == "New chat":
                record.title = _derive_title(
                    str(next_message.get("display_content", next_message.get("content", ""))),
                    message_format=next_message.get("user_message_format") or user_message.get("user_message_format"),
                )
            record.updated_at = utc_now_iso()
            committed_projection = self._commit_record(record, normalized_prefix=None if rewind_projection is not None else normalized_prefix, admission=True,
                rewind=rewind_projection is not None,
                read_receipt_update=rewind_receipt if rewind_projection is not None else None)
            if not return_record:
                # The projection log already deserialized its written delta.
                # Reuse those owned values before publishing the internal cache;
                # a full checkpoint still needs its own detached snapshot.
                record.context_snapshot = (apply_context_snapshot_delta(previous_snapshot, committed_projection["context_delta"])
                    if committed_projection is not None else copy.deepcopy(record.context_snapshot))
            self._cache_record(record, copy_record=return_record)
            return record if return_record else record.to_summary()

    def commit_rewind_projection(
        self,
        conversation_id: str,
        *,
        transcript: list[dict[str, Any]],
        context_snapshot: dict[str, Any],
        summary: str,
        memory_pollution_sources: list[str],
        expected_revision: int | None = None,
        expected_read_state_revision: str = "",
    ) -> ConversationRecord | None:
        """Atomically publish a rewind across every conversation projection."""

        normalized_sources = list(
            dict.fromkeys(
                str(source or "").strip().lower()
                for source in memory_pollution_sources
                if str(source or "").strip()
            )
        )
        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id)
            if record is None:
                return None
            current_revision = max(0, int(getattr(record, "revision", 0) or 0))
            manifest = self._read_manifest(conversation_id, log_errors=False) or {}
            projection_revision = int(manifest.get("projection_revision") or manifest.get("current_generation") or current_revision)
            history_changed = expected_revision is not None and (
                current_revision < expected_revision or projection_revision > expected_revision)
            if history_changed:
                raise ConversationWriteConflict(
                    conversation_id,
                    expected=expected_revision,
                    current=current_revision,
                )
            previous_read_revision = record.read_state.get("revision")
            retire_removed_unread_turn(record, transcript, expected_revision=expected_read_state_revision)
            receipt_update = stored_read_receipt(record) if record.read_state.get("revision") != previous_read_revision else None
            record.transcript = project_public_transcript(transcript)
            record.context_snapshot = copy.deepcopy(dict(context_snapshot or {}))
            record.summary = str(summary or "")
            record.memory_polluted = bool(normalized_sources)
            record.memory_pollution_sources = normalized_sources
            if normalized_sources:
                record.memory_mode = "polluted"
            elif record.memory_mode == "polluted":
                record.memory_mode = "enabled"
            record.message_count = len(record.transcript)
            record.updated_at = utc_now_iso()
            self._commit_record(record, read_receipt_update=receipt_update)
            self._cache_record(record)
            return record

    def replace_transcript(
        self, conversation_id: str, transcript: list[dict[str, Any]]
    ) -> ConversationRecord | None:
        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id)
            if record is None:
                return None
            record.transcript = project_public_transcript(transcript)
            record.message_count = len(record.transcript)
            record.updated_at = utc_now_iso()
            self._commit_record(record)
            self._cache_record(record)
            return record

    def clear_conversation(
        self,
        conversation_id: str,
        *,
        context_snapshot: dict[str, Any] | None = None,
        clean_memory_mode: str = "enabled",
    ) -> ConversationRecord | None:
        """Atomically reset durable conversation history and derived context.

        A clear is one user-visible mutation. Committing transcript, summary,
        memory, compaction, and context in separate generations allowed a
        crash or write failure to expose a partially cleared conversation and
        made concurrent readers observe states that never represented a
        completed command.
        """

        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id)
            if record is None:
                return None
            record.transcript = []
            record.message_count = 0
            record.summary = ""
            current_memory_mode = str(record.memory_mode or "").strip().lower()
            if current_memory_mode == "disabled":
                next_memory_mode = "disabled"
            elif current_memory_mode == "polluted" or record.memory_polluted:
                next_memory_mode = clean_memory_mode
            else:
                next_memory_mode = current_memory_mode or clean_memory_mode
            record.memory_mode = normalize_memory_mode(
                next_memory_mode,
                conversation_type=record.conversation_type,
            )
            record.memory_polluted = False
            record.memory_pollution_sources = []
            record.compaction_state = "clean"
            record.compaction_summary = ""
            record.committed_compaction_commands = {}
            record.context_snapshot = copy.deepcopy(dict(context_snapshot or {}))
            record.updated_at = utc_now_iso()
            self._commit_record(record)
            self._cache_record(record)
            return record

    def update_summary(
        self, conversation_id: str, summary: str
    ) -> ConversationRecord | None:
        return self._mutate_meta(
            conversation_id,
            lambda record: setattr(record, "summary", summary),
        )

    def update_memory_mode(
        self,
        conversation_id: str,
        memory_mode: str,
    ) -> ConversationRecord | None:
        def mutate(record: ConversationRecord) -> None:
            normalized = normalize_memory_mode(memory_mode)
            if normalized == "polluted":
                raise ValueError("polluted is an internal memory state")
            record.memory_mode = normalized
            record.memory_polluted = False
            record.memory_pollution_sources = []

        return self._mutate_meta(conversation_id, mutate)

    def set_memory_pollution(
        self,
        conversation_id: str,
        sources: list[str],
    ) -> ConversationRecord | None:
        normalized = list(
            dict.fromkeys(
                str(source or "").strip().lower()
                for source in sources
                if str(source or "").strip()
            )
        )

        def mutate(record: ConversationRecord) -> None:
            record.memory_polluted = bool(normalized)
            record.memory_pollution_sources = list(normalized)
            if normalized:
                record.memory_mode = "polluted"
            elif record.memory_mode == "polluted":
                record.memory_mode = "enabled"

        return self._mutate_meta(conversation_id, mutate)

    def mark_memory_polluted(
        self,
        conversation_id: str,
        sources: list[str],
    ) -> ConversationRecord | None:
        def mutate(record: ConversationRecord) -> None:
            merged = list(record.memory_pollution_sources)
            seen = {str(source).casefold() for source in merged}
            for raw_source in sources:
                source = str(raw_source or "").strip().lower()
                if not source or source.casefold() in seen:
                    continue
                seen.add(source.casefold())
                merged.append(source)
            if not merged:
                return
            record.memory_polluted = True
            record.memory_mode = "polluted"
            record.memory_pollution_sources = merged

        return self._mutate_meta(conversation_id, mutate)

    def reset_memory_state(self) -> dict[str, int]:
        """Clear generated memory projections while preserving conversations.

        This is the repository half of Codex's ``memory/reset`` contract.
        Transcripts, titles, goals, compaction continuity, and each thread's
        ``memory_mode`` remains intact. Generated summaries and legacy
        inherited memory notes are removed.
        """

        conversation_ids = [item.id for item in self.list_conversations(include_attached=True)]
        conversations_reset = 0
        notes_removed = 0
        with self._store_lock(*conversation_ids):
            for conversation_id in conversation_ids:
                record = self._load_record_for_mutation(conversation_id)
                if record is None:
                    continue
                snapshot = copy.deepcopy(record.context_snapshot or {})
                raw_notes = snapshot.get("persistent_notes")
                notes = list(raw_notes) if isinstance(raw_notes, list) else []
                retained_notes = [
                    note
                    for note in notes
                    if not isinstance(note, dict)
                    or str(note.get("kind") or "").strip().lower()
                    not in {"memory", "profile", "summary"}
                ]
                removed_notes = len(notes) - len(retained_notes)
                changed = bool(
                    record.summary
                    or removed_notes
                )
                if not changed:
                    continue

                record.summary = ""
                if isinstance(raw_notes, list):
                    snapshot["persistent_notes"] = retained_notes
                    record.context_snapshot = snapshot
                record.updated_at = utc_now_iso()
                self._commit_record(record)
                self._cache_record(record)
                conversations_reset += 1
                notes_removed += removed_notes

        return {
            "conversations_scanned": len(conversation_ids),
            "conversations_reset": conversations_reset,
            "notes_removed": notes_removed,
        }

    def update_permission_mode(
        self, conversation_id: str, permission_mode: str
    ) -> ConversationRecord | None:
        next_mode = normalize_permission_mode(permission_mode)

        return self._mutate_meta(conversation_id, lambda record: self._apply_permission_mode(record, next_mode))

    @staticmethod
    def _apply_permission_mode(record: ConversationRecord, next_mode: str) -> None:
        if next_mode == "plan" and record.permission_mode != "plan":
            record.permission_previous_mode = record.permission_mode
        elif next_mode != "plan":
            record.permission_previous_mode = ""
        record.permission_mode = next_mode
        record.permission_mode_revision += 1

    def update_permission_rules(
        self,
        conversation_id: str,
        *,
        deny_rules: list[str] | None = None,
        overrides: dict[str, str] | None = None,
    ) -> ConversationRecord | None:
        def mutate(record: ConversationRecord) -> None:
            if deny_rules is not None:
                record.permission_deny_rules = list(deny_rules)
            if overrides is not None:
                record.permission_overrides = dict(overrides)

        return self._mutate_meta(conversation_id, mutate)

    def update_workspace_binding(
        self,
        conversation_id: str,
        *,
        workspace_root: str = "",
        git_branch: str = "",
        worktree_path: str = "",
        git_isolated: bool | None = None,
        execution_cwd: str | None = None,
    ) -> ConversationRecord | None:
        return self._mutate_meta(conversation_id, lambda record: self._apply_workspace_binding(record,
            workspace_root=workspace_root, git_branch=git_branch, worktree_path=worktree_path,
            git_isolated=git_isolated, execution_cwd=execution_cwd))

    def _apply_workspace_binding(self, record: ConversationRecord, *, workspace_root: str = "", git_branch: str = "",
                                 worktree_path: str = "", git_isolated: bool | None = None,
                                 execution_cwd: str | None = None, update_sidebar: bool = True) -> None:
        previous_directory = record.worktree_path or record.workspace_root
        if record.worktree_path and record.worktree_path != worktree_path:
            from backend.conversations.thread_resources import worktree_identity_keys
            previous_identities = worktree_identity_keys(record.worktree_path)
            record.resource_references = [item for item in record.resource_references
                if item["attachment_type"] != "worktree" or item["identity_key"] not in previous_identities]
        if execution_cwd is not None:
            record.execution_cwd = str(Path(execution_cwd).expanduser().resolve())
        elif not record.execution_cwd:
            record.execution_cwd = str(Path(worktree_path or workspace_root).expanduser().resolve()) if worktree_path or workspace_root else record.execution_cwd
        elif previous_directory and (worktree_path or workspace_root) and previous_directory != (worktree_path or workspace_root):
            current_directory = Path(record.execution_cwd).expanduser().resolve()
            previous_root = Path(previous_directory).expanduser().resolve()
            if current_directory.is_relative_to(previous_root):
                record.execution_cwd = str(Path(worktree_path or workspace_root).expanduser().resolve() / current_directory.relative_to(previous_root))
        record.workspace_root = workspace_root
        record.git_branch = git_branch
        record.worktree_path = worktree_path
        if worktree_path:
            from backend.conversations.thread_resources import set_worktree_reference
            set_worktree_reference(record, worktree_path, workspace_root)
        if git_isolated is not None:
            record.git_isolated = bool(git_isolated)
        record.workspace_binding_revision += 1
        if update_sidebar and record.project_id is None and previous_directory != (worktree_path or workspace_root):
            self._prepend_sidebar_occurrence(record, recent=False, previous_root=previous_directory)

    def bind_execution_cwd(self, conversation_id: str, actual_cwd: str) -> ConversationRecord | None:
        """Fix an old unbound thread to the directory of its next real operation."""
        def mutate(record: ConversationRecord) -> None:
            if not record.execution_cwd:
                record.execution_cwd = str(Path(actual_cwd).expanduser().resolve())
                record.workspace_binding_revision += 1

        return self._mutate_meta(conversation_id, mutate)

    def commit_started_turn_settings(self, conversation_id: str, *, execution_cwd: str = "",
                                     expected_workspace_binding_revision: int | None = None,
                                     plan_slug: str = "") -> ConversationRecord | None:
        """Persist automatic/resumed turn ownership after its actual start fact."""
        from backend.agent.plans import PLAN_SLUG_KEY, PlanFileError, plan_slug_from_snapshot

        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id)
            if record is None:
                return None
            changed = False
            if (execution_cwd and not record.execution_cwd
                    and record.workspace_binding_revision == expected_workspace_binding_revision):
                record.execution_cwd = execution_cwd
                record.workspace_binding_revision += 1
                changed = True
            if plan_slug:
                current_slug = plan_slug_from_snapshot(record.context_snapshot)
                if current_slug and current_slug != plan_slug:
                    raise PlanFileError("The conversation plan owner changed while this turn was being prepared")
                if not current_slug:
                    record.context_snapshot = {**record.context_snapshot, PLAN_SLUG_KEY: plan_slug}
                    changed = True
            if changed:
                record.updated_at = utc_now_iso()
                self._commit_record(record)
                self._cache_record(record)
            return record

    def register_worktree(
        self,
        conversation_id: str,
        *,
        path: str,
        backend: str,
        workspace_root: str,
        source_cwd: str | None = None,
        attachment_workspace_root: str | None = None,
    ) -> ConversationRecord | None:
        from backend.atomic_io import canonical_file_path_key
        from backend.conversations.thread_resources import set_worktree_reference
        from backend.ids import new_uuid7
        import time

        path_key = canonical_file_path_key(path)
        att_workspace_root = attachment_workspace_root or workspace_root
        ref_holder: dict[str, Any] = {}

        def mutate(record: ConversationRecord) -> None:
            record.worktree_registrations = [
                entry for entry in record.worktree_registrations
                if canonical_file_path_key(entry["path"]) != path_key
            ]
            record.worktree_registrations.append({
                "path": path, "backend": backend, "workspace_root": workspace_root,
            })
            ref = set_worktree_reference(
                record,
                path,
                att_workspace_root,
                backend=backend,
                source_cwd=source_cwd,
            )
            if isinstance(ref, dict):
                ref_holder["ref"] = dict(ref)

        updated = self._mutate_meta(conversation_id, mutate)
        if updated is not None:
            full = self.get_conversation(conversation_id)
            snap = getattr(full, "context_snapshot", None) if full is not None else None
            existing = list(snap.get("app_server_attachments") or []) if isinstance(snap, dict) else []
            already = False
            for item in existing:
                if not isinstance(item, dict) or item.get("attachmentType") != "worktree":
                    continue
                item_payload = item.get("payload")
                item_root = (
                    item_payload.get("root")
                    if isinstance(item_payload, dict) and isinstance(item_payload.get("root"), str)
                    else str(item.get("identityKey") or "")
                )
                try:
                    if item_root and canonical_file_path_key(item_root) == path_key:
                        already = True
                        break
                except Exception:
                    if item_root == path:
                        already = True
                        break
            if not already:
                now_s = int(ref_holder.get("ref", {}).get("created_at") or int(time.time()))
                att_payload: dict[str, Any] = {
                    "root": path,
                    "workspaceRoot": att_workspace_root,
                    "sourceCwd": source_cwd or workspace_root,
                }
                next_items = [dict(item) for item in existing if isinstance(item, dict)]
                next_items.append({
                    "id": str(ref_holder.get("ref", {}).get("id") or new_uuid7()),
                    "threadId": conversation_id,
                    "attachmentType": "worktree",
                    "identityKey": path,
                    "payload": att_payload,
                    "createdAt": now_s,
                    "updatedAtMs": now_s * 1000,
                })
                self.patch_context_snapshot(conversation_id, {"app_server_attachments": next_items})
        return updated

    def unregister_worktree(self, conversation_id: str, *, path: str) -> ConversationRecord | None:
        from backend.atomic_io import canonical_file_path_key
        from backend.conversations.thread_resources import worktree_identity_keys

        path_key, identity = worktree_identity_keys(path)
        identities = {path_key, identity}
        def mutate(record: ConversationRecord) -> None:
            record.worktree_registrations = [
                entry for entry in record.worktree_registrations
                if canonical_file_path_key(entry["path"]) != path_key
            ]
            record.resource_references = [item for item in record.resource_references
                if item["attachment_type"] != "worktree" or item["identity_key"] not in identities]

        updated = self._mutate_meta(conversation_id, mutate)
        if updated is not None:
            full = self.get_conversation(conversation_id)
            snap = getattr(full, "context_snapshot", None) if full is not None else None
            existing = list(snap.get("app_server_attachments") or []) if isinstance(snap, dict) else []
            if existing:
                kept: list[dict[str, Any]] = []
                removed_any = False
                for item in existing:
                    if not isinstance(item, dict):
                        continue
                    if item.get("attachmentType") == "worktree":
                        item_payload = item.get("payload")
                        item_root = (
                            item_payload.get("root")
                            if isinstance(item_payload, dict) and isinstance(item_payload.get("root"), str)
                            else str(item.get("identityKey") or "")
                        )
                        try:
                            matches = bool(item_root and canonical_file_path_key(item_root) == path_key)
                        except Exception:
                            matches = item_root == path
                        if matches or str(item.get("identityKey") or "") in identities:
                            removed_any = True
                            continue
                    kept.append(dict(item))
                if removed_any:
                    self.patch_context_snapshot(conversation_id, {"app_server_attachments": kept})
        return updated

    def mutate_goal(
        self, conversation_id: str, mutation: Callable[[dict[str, Any]], dict[str, Any]], *,
        expected_goal_id: str | None = None,
    ) -> ConversationRecord | None:
        owner_matches = True

        def mutate(record: ConversationRecord) -> bool | None:
            nonlocal owner_matches
            if expected_goal_id is not None and record.goal.get("id") != expected_goal_id:
                owner_matches = False
                return False
            current_goal = dict(record.goal)
            next_goal = mutation(dict(current_goal))
            if next_goal == current_goal:
                return False
            record.goal = next_goal

        record = self._mutate_meta(conversation_id, mutate)
        return record if owner_matches else None

    def update_goal(
        self,
        conversation_id: str,
        goal: dict[str, Any],
    ) -> ConversationRecord | None:
        return self._mutate_meta(
            conversation_id,
            lambda record: setattr(record, "goal", dict(goal)),
        )

    def update_agent_mode(
        self, conversation_id: str, agent_mode: str, *, expected_agent_mode_revision: int | None = None,
    ) -> ConversationRecord | None:
        mode = normalize_conversation_agent_mode(agent_mode)
        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id, copy_history=False)
            if record is None:
                return None
            if expected_agent_mode_revision is not None and record.agent_mode_revision != expected_agent_mode_revision:
                return record
            record.agent_mode = mode
            # Even selecting the same value is a newer explicit configuration.
            # Progress/transcript revisions do not advance this identity.
            record.agent_mode_revision += 1
            record.updated_at = utc_now_iso()
            record.message_count = len(record.transcript)
            self._commit_metadata(record, content_changed=False)
            self._cache_record(record)
            return record

    def set_conversation_pinned(
        self,
        conversation_id: str,
        pinned: bool,
        *,
        before_conversation_id: str | None = None,
        prepend: bool = False,
    ) -> ConversationRecord | None:
        def mutate(record: ConversationRecord) -> bool:
            if pinned:
                self.thread_sections.remove_thread(record.id)
            if record.pinned == pinned:
                if pinned and before_conversation_id and before_conversation_id != record.id:
                    self._update_pinned_order_membership(
                        record.id,
                        True,
                        before_conversation_id=before_conversation_id,
                    )
                    return True
                return False
            self._update_pinned_order_membership(
                record.id,
                pinned,
                before_conversation_id=before_conversation_id,
                prepend=prepend,
            )
            record.pinned = pinned
            record.pinned_at = utc_now_iso() if pinned else ""
            return True
        return self._mutate_meta(conversation_id, mutate, touch_updated_at=False)

    def _unpin_conversations_after(
        self, conversation_ids: list[str], before_commit: Callable[[], None],
    ) -> None:
        """Prepare pin metadata, then publish it after the placement save.

        The callback owns its existing section/project files. A callback
        failure publishes no pin manifest or directory receipt. Subsequent
        manifest commits retain their normal per-record revision boundary;
        this does not create a transaction across those separate files.
        """
        identifiers = list(dict.fromkeys(conversation_ids))
        with self._store_lock(*identifiers):
            prepared = []
            for identifier in identifiers:
                record = self._load_record_for_mutation(identifier, copy_history=False)
                if record is None:
                    raise ValueError("Conversation not found")
                if record.pinned:
                    record.pinned, record.pinned_at = False, ""
                    prepared.append(record)
            before_commit()
            for record in prepared:
                self._update_pinned_order_membership(record.id, False)
                self._commit_metadata(record, content_changed=False)
                self._cache_record(record)

    def _read_pinned_order(self) -> dict[str, Any]:
        if not self._pinned_order_path.exists():
            return {"thread_ids": [], "sort_mode": "manual"}
        saved = json.loads(self._pinned_order_path.read_text(encoding="utf-8"))
        # djvB.w migrates the retired priority preference on read only.
        mode = saved.get("sort_mode")
        saved["sort_mode"] = "updated_at" if mode == "priority" else mode or "manual"
        return saved

    @staticmethod
    def _ordered_pinned_ids(conversations: list[ConversationSummary], saved_ids: list[str]) -> list[str]:
        pinned = sorted((conversation for conversation in conversations if conversation.pinned and conversation.conversation_type == "main"),
                        key=lambda conversation: (conversation.pinned_at, conversation.id))
        current = {conversation.id for conversation in pinned}
        return [identifier for identifier in saved_ids if identifier in current] + [conversation.id for conversation in pinned if conversation.id not in saved_ids]

    def get_pinned_order(self, conversations: list[ConversationSummary]) -> dict[str, Any]:
        with file_mutation_locks([self._pinned_order_path]):
            saved = self._read_pinned_order()
            return {"pinned_conversation_ids": self._ordered_pinned_ids(conversations, saved["thread_ids"]),
                    "pinned_sort_mode": saved["sort_mode"]}

    def _update_pinned_order_membership(
        self,
        conversation_id: str,
        pinned: bool,
        *,
        before_conversation_id: str | None = None,
        prepend: bool = False,
    ) -> None:
        with file_mutation_locks([self._pinned_order_path]):
            saved = self._read_pinned_order()
            identifiers = self._ordered_pinned_ids(self.list_conversations(), saved["thread_ids"])
            identifiers = [identifier for identifier in identifiers if identifier != conversation_id]
            if pinned:
                if before_conversation_id and before_conversation_id in identifiers:
                    identifiers.insert(identifiers.index(before_conversation_id), conversation_id)
                elif prepend:
                    identifiers.insert(0, conversation_id)
                else:
                    identifiers.append(conversation_id)
            atomic_write_text(self._pinned_order_path, json.dumps({**saved, "thread_ids": identifiers}, ensure_ascii=False), encoding="utf-8")

    def set_pinned_sort_mode(self, mode: str) -> None:
        if mode not in {"manual", "updated_at"}:
            raise ValueError("Pinned sort mode must be manual or updated_at")
        with self._store_lock(), file_mutation_locks([self._pinned_order_path]):
            saved = self._read_pinned_order()
            if saved["sort_mode"] == mode:
                return
            saved["sort_mode"] = mode
            atomic_write_text(self._pinned_order_path, json.dumps(saved, ensure_ascii=False), encoding="utf-8")
            self.directory.reordered(self._advance_store_revision_unlocked())

    def reorder_pinned_conversations(self, moved_id: str, before_id: str | None, visible_ids: list[str]) -> list[str]:
        # Source _P / WNi replaces the visible slots; a hidden pinned thread
        # keeps its original place instead of being appended or dropped.
        with self._store_lock():
            with file_mutation_locks([self._pinned_order_path]):
                saved = self._read_pinned_order()
                current = self._ordered_pinned_ids(self.list_conversations(), saved["thread_ids"])
                visible = set(visible_ids)
                if len(visible) != len(visible_ids) or not visible.issubset(current) or moved_id not in visible or before_id is not None and before_id not in visible:
                    raise ValueError("The pinned threads changed before this reorder")
                if before_id == moved_id:
                    return current
                next_visible = [identifier for identifier in visible_ids if identifier != moved_id]
                position = len(next_visible) if before_id is None else next_visible.index(before_id)
                next_visible.insert(position, moved_id)
                replacements = iter(next_visible)
                ordered = [next(replacements) if identifier in visible else identifier for identifier in current]
                if ordered != current or saved["sort_mode"] != "manual":
                    atomic_write_text(self._pinned_order_path, json.dumps({"thread_ids": ordered, "sort_mode": "manual"}, ensure_ascii=False), encoding="utf-8")
                    self.directory.reordered(self._advance_store_revision_unlocked())
                return ordered

    def _read_sidebar_order(self, *, normalize: bool = True) -> dict[str, Any]:
        from backend.conversations.sidebar_order import empty_sidebar_order, normalize_sidebar_order

        if not self._sidebar_order_path.exists():
            return empty_sidebar_order()
        state = json.loads(self._sidebar_order_path.read_text(encoding="utf-8"))
        return normalize_sidebar_order(state) if normalize else state

    def _write_sidebar_order(self, state: dict[str, Any], *, advance_inventory: bool = True) -> None:
        # Callers own the repository store lock, including the membership they
        # used for this change. Sorting never rewrites conversation generations.
        state = {**state, "revision": state["revision"] + 1}
        atomic_write_text(self._sidebar_order_path, json.dumps(state, ensure_ascii=False), encoding="utf-8")
        if advance_inventory:
            self.directory.reordered(self._advance_store_revision_unlocked())

    def get_sidebar_order(self, conversations: list[ConversationSummary]) -> dict[str, Any]:
        from backend.conversations.sidebar_order import thread_orders

        with self._store_lock():
            state = self._read_sidebar_order()
            recent, projects = thread_orders(conversations, state)
            return {"sidebar_order": {**state, "recent_thread_ids": recent, "project_thread_orders": projects}}

    def _seed_project_thread_orders(self, state: dict[str, Any], project_seeds: dict[str, list[str]]) -> dict[str, Any]:
        from backend.conversations.sidebar_order import project_key, thread_orders

        summaries = self._list_conversations_unlocked()
        by_id = {item.id: item for item in summaries if item.conversation_type == "main"}
        orders = dict(state["project_thread_orders"])
        recent, projects = thread_orders(summaries, state)
        for raw_project, identifiers in project_seeds.items():
            key = project_key(raw_project)
            members = set(projects.get(key, [])) if key else {
                item.id for item in by_id.values()
                if not (item.project_id if item.project_id is not None else item.worktree_path or item.workspace_root)
            }
            if len(set(identifiers)) != len(identifiers) or any(
                identifier not in by_id or identifier not in members for identifier in identifiers
            ):
                raise ValueError("The project chats changed before manual sorting was selected")
            # Source qoo -> Joo/sAr seeds visible projects once and
            # restores an existing manual order on later mode changes.
            if key not in orders:
                orders[key] = identifiers
        return {**state, "recent_thread_ids": recent, "project_thread_orders": orders}

    def set_sidebar_sort_mode(self, mode: str, project_seeds: dict[str, list[str]]) -> None:
        """Legacy single-mode setter: sets chat and project sorting together."""
        from backend.conversations.sidebar_order import SORT_MODES, normalize_sidebar_order

        if mode not in SORT_MODES:
            raise ValueError("Sidebar sort mode must be manual or updated_at")
        with self._store_lock():
            raw = self._read_sidebar_order(normalize=False)
            state = normalize_sidebar_order(raw)
            # A retired legacy sort_mode is rewritten by the next explicit choice.
            if raw.get("sort_mode") in SORT_MODES and state["chat_sort_mode"] == mode and state["project_sort_mode"] == mode:
                return
            if mode == "manual":
                state = self._seed_project_thread_orders(state, project_seeds)
            self._write_sidebar_order({**state, "sort_mode": mode, "chat_sort_mode": mode, "project_sort_mode": mode})

    def set_sidebar_chat_sort_mode(self, mode: str) -> None:
        """Chat sorting (Recents / chat lists) independent from project sorting."""
        if mode not in {"manual", "updated_at"}:
            raise ValueError("Sidebar sort mode must be manual or updated_at")
        with self._store_lock():
            state = self._read_sidebar_order()
            if state["chat_sort_mode"] == mode:
                return
            self._write_sidebar_order({**state, "sort_mode": mode, "chat_sort_mode": mode})

    def set_sidebar_project_sort_mode(self, mode: str, project_seeds: dict[str, list[str]]) -> None:
        """Project sorting (projects and chats inside projects) independent from Recents."""
        if mode not in {"manual", "updated_at"}:
            raise ValueError("Sidebar sort mode must be manual or updated_at")
        with self._store_lock():
            state = self._read_sidebar_order()
            if state["project_sort_mode"] == mode:
                return
            if mode == "manual":
                state = self._seed_project_thread_orders(state, project_seeds)
            self._write_sidebar_order({**state, "project_sort_mode": mode})

    def set_section_sort_mode(self, section_id: str, mode: str) -> None:
        """Per-custom-section sorting, mirroring 509236 bQS8's per-section preference."""
        if mode not in {"manual", "updated_at"}:
            raise ValueError("Sidebar sort mode must be manual or updated_at")
        key = section_id.strip()
        if not key:
            raise ValueError("section_id is required")
        with self._store_lock():
            state = self._read_sidebar_order()
            if state["section_sort_modes"].get(key, "manual") == mode:
                return
            self._write_sidebar_order({**state, "section_sort_modes": {**state["section_sort_modes"], key: mode}})

    def reorder_sidebar_threads(self, project_id: str | None, moved_id: str, before_id: str | None, visible_ids: list[str]) -> None:
        from backend.conversations.sidebar_order import project_key, replace_visible_slots, thread_orders

        with self._store_lock():
            state = self._read_sidebar_order()
            key = project_key(project_id) if project_id is not None else None
            mode = state["project_sort_mode"] if key is not None else state["chat_sort_mode"]
            if mode != "manual":
                raise ValueError("Select manual sidebar sorting before reordering chats")
            summaries = self._list_conversations_unlocked()
            recent, projects = thread_orders(summaries, state)
            project_members = set(projects.get(key, []))
            eligible = {item.id for item in summaries if item.conversation_type == "main" and not item.archived and not item.pinned
                        and (key is None or item.id in project_members)}
            if not set(visible_ids).issubset(eligible):
                raise ValueError("The project chats changed before this reorder")
            current = recent if key is None else projects.get(key, [])
            ordered = replace_visible_slots(current, visible_ids, moved_id, before_id)
            if ordered == current:
                return
            if key is None:
                state = {**state, "recent_thread_ids": ordered}
            else:
                state = {**state, "project_thread_orders": {**state["project_thread_orders"], key: ordered}}
            self._write_sidebar_order(state)

    def reorder_sidebar_projects(self, moved_id: str, before_id: str | None, visible_ids: list[str], opened_ids: list[str]) -> None:
        from backend.conversations.sidebar_order import project_key, replace_visible_slots

        with self._store_lock():
            state = self._read_sidebar_order()
            opened = [project_key(identifier) for identifier in opened_ids]
            visible = [project_key(identifier) for identifier in visible_ids]
            if not set(visible).issubset(opened):
                raise ValueError("The projects changed before this reorder")
            # Source Ylr keeps saved slots outside the currently shown groups.
            current = state["project_order"] + [identifier for identifier in opened if identifier not in state["project_order"]]
            ordered = replace_visible_slots(current, visible, project_key(moved_id), project_key(before_id) if before_id is not None else None)
            if ordered != current:
                self._write_sidebar_order({**state, "project_order": ordered})

    def _prepend_sidebar_occurrence(self, record: ConversationRecord, *, recent: bool = True,
                                    previous_root: str | None = None) -> None:
        from backend.conversations.sidebar_order import project_membership

        if record.conversation_type != "main":
            return
        # The occurrence file is shared by every conversation. A conversation's
        # manifest lock does not serialize two moves into the same project, so
        # this read-modify-write takes the store lock like the explicit
        # sort/reorder paths do.
        with self._store_lock():
            state = self._read_sidebar_order()
            manual_project = state["project_sort_mode"] == "manual"
            manual_recent = recent and state["chat_sort_mode"] == "manual"
            if not manual_project and not manual_recent:
                return
            membership = project_membership()
            key = membership(record.project_id, record.worktree_path or record.workspace_root)
            # Changing folders within one named project keeps the same slot.
            if previous_root is not None and membership(None, previous_root) == key:
                return
            changed = False
            if key and manual_project:
                identifiers = state["project_thread_orders"].get(key, [])
                state = {**state, "project_thread_orders": {**state["project_thread_orders"],
                    key: [record.id, *[identifier for identifier in identifiers if identifier != record.id]]}}
                changed = True
            if manual_recent:
                state = {**state, "recent_thread_ids": [record.id, *[identifier for identifier in state["recent_thread_ids"] if identifier != record.id]]}
                changed = True
            if changed:
                self._write_sidebar_order(state, advance_inventory=False)

    def set_conversation_read_state(self, conversation_id: str, has_unread_turn: bool,
                                    *, expected_revision: str) -> ConversationSummary | None:
        def mutate(record: ConversationRecord) -> None:
            mark_read_state(record, has_unread_turn, expected_revision=expected_revision)
        return self._mutate_summary(conversation_id, mutate, touch_updated_at=False, receipt_only=True)

    def publish_thread_attention(self, conversation_id: str, message: dict[str, Any]) -> ConversationSummary | None:
        return self._mutate_summary(conversation_id, lambda record: publish_turn_attention(record, message),
            touch_updated_at=False, receipt_only=True)

    def set_conversation_project(self, conversation_id: str, project_id: str) -> ConversationRecord | None:
        # Codex thread/metadata/update assigns a project independently of cwd.
        # None retains the existing inferred grouping; "" explicitly clears it.
        def mutate(record: ConversationRecord) -> bool:
            if record.project_id == project_id and not record.pinned:
                return False
            if record.pinned:
                self._update_pinned_order_membership(record.id, False)
            record.project_id = project_id
            record.pinned = False
            record.pinned_at = ""
            self._prepend_sidebar_occurrence(record, recent=False)
            return True
        return self._mutate_meta(conversation_id, mutate, touch_updated_at=False)

    @staticmethod
    def _belongs_to_project(record: ConversationRecord | ConversationSummary, project_path: str, workspace_roots: tuple[str, ...]) -> bool:
        if record.project_id is not None:
            return bool(record.project_id) and canonical_file_path_key(record.project_id) == canonical_file_path_key(project_path)
        root = record.worktree_path or record.workspace_root
        return bool(root) and any(canonical_file_path_key(root) == canonical_file_path_key(folder) for folder in workspace_roots)

    def project_conversation_ids(self, project_path: str, workspace_roots: tuple[str, ...]) -> list[str]:
        keys: dict[str, str] = {}

        def path_key(path: str) -> str:
            if path not in keys:
                keys[path] = canonical_file_path_key(path)
            return keys[path]

        with self._store_lock():
            self._ensure_summary_index_loaded()
            selected = []
            for record in list((self._summary_index or {}).values()):
                if record.project_id is not None:
                    matches = bool(record.project_id) and path_key(record.project_id) == path_key(project_path)
                else:
                    root = record.worktree_path or record.workspace_root
                    matches = bool(root) and any(path_key(root) == path_key(folder) for folder in workspace_roots)
                if matches:
                    selected.append(record)
            selected.sort(key=lambda record: (record.created_at, record.id), reverse=True)
            return [record.id for record in selected]

    def remove_project_memberships(
        self, project_path: str, workspace_roots: tuple[str, ...],
        *, undo: dict[str, str | None] | None = None,
    ) -> list[str]:
        """Source removeLocal detaches membership without changing pins or execution."""
        changed: list[str] = []
        for conversation_id in self.project_conversation_ids(project_path, workspace_roots):
            def mutate(record: ConversationRecord) -> bool:
                if not self._belongs_to_project(record, project_path, workspace_roots):
                    return False
                if undo is not None:
                    undo[record.id] = record.project_id
                record.project_id = ""
                changed.append(record.id)
                return True
            self._mutate_meta(conversation_id, mutate, touch_updated_at=False)
        return changed

    def restore_project_membership(self, conversation_id: str, project_id: str | None) -> None:
        # Reassignment also changes pins and sidebar order. Undo only our detach,
        # and never overwrite a newer explicit assignment from another window.
        def restore(record: ConversationRecord) -> bool:
            if record.project_id != "":
                return False
            record.project_id = project_id
            return True

        self._mutate_meta(conversation_id, restore, touch_updated_at=False)

    def rename_conversation(
        self, conversation_id: str, title: str
    ) -> ConversationRecord | None:
        cleaned = title.strip()
        if not cleaned:
            raise ValueError("Conversation name must not be empty")
        return self._mutate_meta(
            conversation_id,
            lambda record: setattr(record, "title", cleaned),
        )

    def set_archived(
        self, conversation_id: str, archived: bool
    ) -> ConversationSummary | None:
        """Publish archive metadata and return its summary without loading history."""
        def mutate(record: ConversationRecord) -> None:
            record.archived = bool(archived)
            record.archived_at = utc_now_iso() if archived else ""

        return self._mutate_summary(conversation_id, mutate)

    def _mutate_summary(
        self, conversation_id: str, mutate: Callable[[ConversationRecord], bool | None],
        *, touch_updated_at: bool = True, receipt_only: bool = False,
    ) -> ConversationSummary | None:
        """Commit thread metadata without reading or copying its history."""
        with self._store_lock(conversation_id):
            manifest = self._read_manifest(conversation_id, log_errors=False)
            if manifest is None:
                def migrate(record):
                    bind_read_receipt(record, None)
                    return mutate(record)
                record = self._mutate_meta(conversation_id, migrate, touch_updated_at=touch_updated_at,
                    read_receipt_mutation=receipt_only)
                return record.to_summary() if record is not None else None
            if self._manifest_is_deleted(manifest):
                return None
            metadata = manifest.get("metadata")
            if metadata is None:
                metadata = self._read_generation_metadata(conversation_id, manifest["current_generation"])
            record = ConversationRecord.from_dict(metadata)
            bind_read_receipt(record, manifest.get("read_receipt"))
            record.revision = self._manifest_revision(manifest)
            if mutate(record) is False:
                return record.to_summary()
            cached = self._record_cache.get(conversation_id)
            retain_history = (cached is not None and cached.revision == record.revision
                and self._record_cache_stamps.get(conversation_id) == self._record_disk_stamp(conversation_id))
            if touch_updated_at:
                record.updated_at = utc_now_iso()
            if receipt_only:
                record.revision += 1
                payload = {**manifest, "version": _STORAGE_MANIFEST_VERSION, "revision": record.revision,
                    "read_receipt": stored_read_receipt(record),
                    "metadata": {**metadata, "revision": record.revision, "has_unread_turn": record.has_unread_turn}}
                with self._store_lock():
                    self._advance_store_revision_unlocked()
                    self._safe_write_text(self._manifest_path_for(record.id),
                        json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
                    self.directory.committed(record.to_summary(), conversation_id=record.id,
                        revision=self._read_store_revision_unlocked())
            else:
                self._commit_metadata(record, content_changed=False)
            summary = record.to_summary()
            if retain_history:
                # Publish a new metadata owner over the unchanged, repository-
                # owned history. Neither the old record nor a detached caller
                # can observe partially applied settings if the commit fails.
                record.transcript = cached.transcript
                record.context_snapshot = cached.context_snapshot
                self._cache_record(record, copy_record=False)
                return summary
            with self._process_lock:
                self._record_cache.pop(conversation_id, None)
                self._record_cache_stamps.pop(conversation_id, None)
                if self._summary_index is not None:
                    self._summary_index[conversation_id] = copy.deepcopy(summary)
                    self._summary_index_stamps[conversation_id] = self._summary_disk_stamp(conversation_id)
            return summary

    def update_model_selection(
        self, conversation_id: str, *, provider: str | None = None, model: str | None = None,
        reasoning_effort: str | None = None,
        selection_mode: str | None = None,
        service_tier: str | None = None,
        personality: str | None = None,
        only_if_unset: bool = False,
    ) -> ConversationSummary | None:
        def mutate(record: ConversationRecord) -> bool:
            if only_if_unset and record.model_selection:
                return False
            selection = dict(record.model_selection)
            if provider is not None:
                selection["provider"] = provider
            if model is not None:
                selection["model"] = model
            if reasoning_effort is not None:
                selection["reasoning_effort"] = reasoning_effort
            if selection_mode is not None:
                selection["selection_mode"] = selection_mode
            if service_tier is not None:
                normalized_tier = str(service_tier).strip()
                # Presence distinguishes an explicit Standard selection from
                # inheriting the global service tier after restore.
                selection["service_tier"] = "" if normalized_tier.lower() == "default" else normalized_tier
            if personality is not None:
                normalized_personality = str(personality).strip().lower()
                if not normalized_personality or normalized_personality == "default":
                    selection.pop("personality", None)
                else:
                    selection["personality"] = normalized_personality
            if record.model_selection == selection:
                return False
            record.model_selection = selection
            return True

        return self._mutate_summary(conversation_id, mutate)

    def update_thread_overrides(
        self,
        conversation_id: str,
        *,
        cwd: str | None = None,
        permission_mode: str | None = None,
        app_server_policy: dict[str, Any] | None = None,
        app_server_settings_updates: dict[str, Any] | None = None,
        app_server_dynamic_tools: list[dict[str, Any]] | None = None,
        model_selection: dict[str, Any] | None = None,
    ) -> ConversationRecord | None:
        """Atomically apply resumed/updated app-server thread overrides and return the full record."""
        from backend.conversations.turn_environment_state import TurnEnvironmentState

        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id)
            if record is None:
                return None
            changed = False
            cwd_or_policy_changed = False
            if cwd is not None and str(cwd).strip():
                resolved_cwd = str(Path(cwd).expanduser().resolve())
                if record.workspace_root != resolved_cwd or record.execution_cwd != resolved_cwd:
                    self._apply_workspace_binding(
                        record,
                        workspace_root=resolved_cwd,
                        git_branch="",
                        worktree_path="",
                        git_isolated=False,
                        execution_cwd=resolved_cwd,
                        update_sidebar=False,
                    )
                    changed = True
                    cwd_or_policy_changed = True
            if permission_mode is not None and str(permission_mode).strip():
                normalized_mode = str(permission_mode).strip()
                if record.permission_mode != normalized_mode:
                    record.permission_mode = normalized_mode
                    record.permission_mode_revision += 1
                    changed = True
                    cwd_or_policy_changed = True
            if app_server_policy is not None:
                snapshot = copy.deepcopy(dict(record.context_snapshot or {}))
                new_policy = copy.deepcopy(dict(app_server_policy))
                if snapshot.get("app_server_policy") != new_policy:
                    snapshot["app_server_policy"] = new_policy
                    record.context_snapshot = snapshot
                    changed = True
                    cwd_or_policy_changed = True
            if app_server_settings_updates is not None:
                snapshot = copy.deepcopy(dict(record.context_snapshot or {}))
                existing_settings = dict(snapshot.get("app_server_settings") or {})
                merged_settings = {**existing_settings, **copy.deepcopy(dict(app_server_settings_updates))}
                if existing_settings != merged_settings:
                    snapshot["app_server_settings"] = merged_settings
                    record.context_snapshot = snapshot
                    changed = True
            if app_server_dynamic_tools is not None:
                snapshot = copy.deepcopy(dict(record.context_snapshot or {}))
                new_dynamic_tools = copy.deepcopy(list(app_server_dynamic_tools))
                if snapshot.get("app_server_dynamic_tools") != new_dynamic_tools:
                    snapshot["app_server_dynamic_tools"] = new_dynamic_tools
                    record.context_snapshot = snapshot
                    changed = True
            if model_selection is not None:
                cleaned_selection = {
                    str(k): v
                    for k, v in dict(model_selection).items()
                    if v is not None and str(v).strip()
                }
                if record.model_selection != cleaned_selection:
                    record.model_selection = cleaned_selection
                    changed = True
            if changed:
                if cwd_or_policy_changed:
                    TurnEnvironmentState(self).delete(conversation_id)
                record.updated_at = utc_now_iso()
                self._commit_record(record, normalized_prefix=len(record.transcript))
                self._cache_record(record)
            return record

    def update_compaction(
        self,
        conversation_id: str,
        state: str,
        summary: str = "",
    ) -> ConversationRecord | None:
        def mutate(record: ConversationRecord) -> None:
            record.compaction_state = state
            record.compaction_summary = summary

        return self._mutate_meta(conversation_id, mutate)

    def commit_compaction(
        self,
        conversation_id: str,
        *,
        context_snapshot: dict[str, Any],
        state: str,
        summary: str,
        expected_revision: int | None = None,
        compaction_item: dict[str, Any] | None = None,
        operation_turn_id: str = "",
        compaction_command_id: str = "",
    ) -> ConversationRecord | None:
        """Commit the compacted context and its metadata as one generation."""
        with self._store_lock(conversation_id):
            # The successful commit replaces the entire model context. Clone
            # the record only after that replacement, before any nested edit.
            record = self._load_record_for_mutation(conversation_id, copy_history=False)
            if record is None:
                return None
            clean_command_id = str(compaction_command_id or "").strip()
            if clean_command_id and clean_command_id in record.committed_compaction_commands:
                return copy.deepcopy(record)
            current_revision = max(0, int(getattr(record, "revision", 0) or 0))
            if expected_revision is not None and current_revision != expected_revision:
                raise ConversationWriteConflict(
                    conversation_id,
                    expected=expected_revision,
                    current=current_revision,
                )
            record.context_snapshot = dict(context_snapshot)
            record = copy.deepcopy(record)
            record.compaction_state = str(state)
            record.compaction_summary = str(summary)
            if compaction_item is not None:
                from backend.agent.turn_state import project_context_compaction_item
                blocks: list[dict[str, Any]] = []
                project_context_compaction_item(blocks, compaction_item)
                message = {"id": compaction_item["id"], "role": "system", "content": "",
                    "timestamp": compaction_item["started_at"], "turn_id": operation_turn_id, "blocks": blocks}
                if "turn_started_at" in compaction_item and "finished_at" in compaction_item:
                    message["completed_at"] = compaction_item["finished_at"]
                    message["duration_ms"] = max(0, compaction_item["finished_at"] - compaction_item["turn_started_at"])
                record.transcript.append(message)
            if clean_command_id:
                receipt: dict[str, Any] = {
                    "summary": str(summary),
                    "operation_turn_id": str(operation_turn_id or ""),
                }
                if compaction_item is not None:
                    receipt["compaction_item"] = copy.deepcopy(dict(compaction_item))
                record.committed_compaction_commands[clean_command_id] = receipt
                while len(record.committed_compaction_commands) > 64:
                    record.committed_compaction_commands.pop(
                        next(iter(record.committed_compaction_commands))
                    )
            record.updated_at = utc_now_iso()
            self._commit_record(record)
            self._cache_record(record)
            return record

    def ensure_plan_owner(
        self, conversation_id: str, *, workspace_root: str | Path | None = None,
    ) -> ConversationRecord | None:
        """Allocate one conversation plan slug from the latest durable snapshot."""
        from backend.agent.plans import ensure_plan_slug

        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id)
            if record is None:
                return None
            snapshot = dict(record.context_snapshot or {})
            ensure_plan_slug(snapshot, workspace_root or record.workspace_root or None)
            if snapshot != record.context_snapshot:
                record.context_snapshot = snapshot
                record.updated_at = utc_now_iso()
                self._commit_record(record)
                self._cache_record(record)
            return record

    def save_context_snapshot(
        self, conversation_id: str, context_snapshot: dict[str, Any]
    ) -> ConversationRecord | None:
        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id)
            if record is None:
                return None
            record.context_snapshot = dict(context_snapshot)
            record.updated_at = utc_now_iso()
            self._commit_record(record, normalized_prefix=len(record.transcript))
            self._cache_record(record)
            return record

    def append_user_goal_update(self, conversation_id: str, *, objective: str | None = None,
        status: str | None = None, clear: bool = False, context_builder=None):
        from backend.agent.context import ContextBuilder

        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id)
            if record is None:
                return None, None
            base = context_builder.export_snapshot() if context_builder is not None else dict(record.context_snapshot)
            prepared = ContextBuilder()
            prepared.load_snapshot(base)
            message = prepared.append_user_goal_update(objective=objective, status=status, clear=clear)
            updated = prepared.export_snapshot()
            record.context_snapshot = {**record.context_snapshot, **base,
                "history": [*base.get("history", []), *([updated["history"][-1]] if context_builder is None else [])],
                "guardian_evidence": updated["guardian_evidence"]}
            record.updated_at = utc_now_iso()
            self._commit_record(record)
            self._cache_record(record)
            if context_builder is not None:
                context_builder.append_recorded_user_goal_update(message, append_history=False)
            return record, message

    def patch_context_snapshot(
        self,
        conversation_id: str,
        patch: dict[str, Any],
        *,
        revision: int | None = None,
        revision_key: str = "_snapshot_patch_revision",
    ) -> ConversationRecord | None:
        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id, copy_history=False)
            if record is None:
                return None
            snapshot = dict(record.context_snapshot or {})
            if revision is not None:
                try:
                    current_revision = int(snapshot.get(revision_key) or 0)
                except (TypeError, ValueError):
                    current_revision = 0
                if revision <= current_revision:
                    return record
                snapshot[revision_key] = revision
            snapshot.update(dict(patch or {}))
            record.context_snapshot = snapshot
            record.updated_at = utc_now_iso()
            self._commit_record(record, normalized_prefix=len(record.transcript))
            self._cache_record(record)
            return record

    def _mutate_meta(
        self,
        conversation_id: str,
        mutate: Callable[[ConversationRecord], bool | None],
        *, touch_updated_at: bool = True, read_receipt_mutation: bool = False,
    ) -> ConversationRecord | None:
        with self._store_lock(conversation_id):
            record = self._load_record_for_mutation(conversation_id, copy_history=False)
            if record is None:
                return None
            if mutate(record) is False:
                return record
            if touch_updated_at:
                record.updated_at = utc_now_iso()
            record.message_count = len(record.transcript)
            self._commit_metadata(record, content_changed=False,
                read_receipt_update=stored_read_receipt(record) if read_receipt_mutation else None)
            self._cache_record(record)
            return record

    def _commit_metadata(
        self, record: ConversationRecord, *,
        context_delta: dict[str, Any] | None = None,
        transcript_from: int | None = None,
        base_record: ConversationRecord | None = None,
        admission: bool = False,
        content_changed: bool,
        read_receipt_update: dict[str, Any] | None = None,
        partial: bool = False,
    ) -> dict[str, Any] | None:
        """Publish metadata/deltas and return the log-owned cumulative projection."""
        if record.ephemeral or self.is_live_ephemeral(record.id):
            return self._commit_record(record, normalized_prefix=transcript_from, read_receipt_update=read_receipt_update)
        manifest = self._read_manifest(record.id, log_errors=False)
        if manifest is None or record.revision != self._manifest_revision(manifest):
            return self._commit_record(record, read_receipt_update=read_receipt_update)
        pointer = manifest.get("projection_log")
        admissions = int(manifest.get("checkpoint_admissions", 0)) + int(admission)
        if context_delta is not None and (admissions >= self._MAX_PROJECTION_ADMISSIONS
                or pointer and pointer["bytes"] >= self._MAX_PROJECTION_BYTES):
            return self._commit_record(record, read_receipt_update=read_receipt_update)
        receipt = read_receipt_update if read_receipt_update is not None else manifest.get("read_receipt")
        bind_read_receipt(record, receipt)
        if (context_delta is not None and content_changed) or (record.transcript and not record.first_user_text):
            from backend.conversations.search import extract_first_user_text

            record.first_user_text = extract_first_user_text(record.transcript)
        revision = record.revision + 1
        metadata = {**record.to_meta_dict(), "revision": revision}
        payload = {**manifest, "version": _STORAGE_MANIFEST_VERSION, "revision": revision, "metadata": metadata}
        if receipt is not None:
            payload["read_receipt"] = receipt
        if context_delta is not None:
            base = base_record if base_record is not None else self._load_record_for_mutation(record.id, copy_history=False)
            if base is None:
                raise ConversationStorageCorruptError("The projection checkpoint disappeared")
            generation = manifest["current_generation"]
            checkpoint = self._read_generation_metadata(record.id, generation)
            if checkpoint.get("transcript_index_version") != 1:
                return self._commit_record(record, read_receipt_update=read_receipt_update)
            start = transcript_from if transcript_from is not None else len(record.transcript)
            if content_changed:
                metadata["content_revision"] = revision
                metadata["content_updated_at"] = record.updated_at
            previous = self._load_partial_projection(record.id, manifest)
            partial_projection_state = {
                "transcript": extend_transcript_projection(previous, checkpoint["transcript_index"],
                    base.transcript, record.transcript, start=start),
                "context_delta": compose_context_snapshot_deltas(previous.get("context_delta", {}), context_delta),
            }
            position, owned_projection = append_projection(
                self._partial_projection_path(record.id, generation),
                committed_bytes=pointer["bytes"] if pointer else 0, revision=revision,
                previous=previous, current=partial_projection_state,
                seed_revision=(manifest.get("projection_revision", record.revision) if previous and pointer is None else None),
                sync=not partial,
            )
            payload.pop("partial_projection", None)
            payload["projection_log"] = {"generation": generation, "bytes": position, "revision": revision}
            payload["projection_revision"] = revision
            payload["checkpoint_admissions"] = admissions
        with self._store_lock():
            store_revision = self._advance_store_revision_unlocked(
                sync_file=not partial,
                sync_parent=False,
            )
            with self._write_options(sync_parent=not partial):
                self._safe_write_text(
                    self._manifest_path_for(record.id),
                    json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
                )
            self.directory.committed(
                ConversationSummary.from_dict({**metadata, "read_state": record.read_state}),
                conversation_id=record.id,
                revision=store_revision,
                transcript=record.transcript if content_changed else None,
            )
        record.revision = revision
        record.content_revision = metadata["content_revision"]
        record.content_updated_at = metadata["content_updated_at"]
        if context_delta is not None:
            self._cache_partial_projection(record.id, payload["projection_log"], owned_projection)
            return owned_projection
        return None

    def _cache_record(self, record: ConversationRecord, *, copy_record: bool = True) -> None:
        if record.ephemeral:
            return
        # Prepare clones and disk stamps outside _process_lock so copying a
        # multi-megabyte conversation never stalls concurrent readers/writers.
        cached_record = copy.deepcopy(record) if copy_record else record
        record_stamp = self._record_disk_stamp(record.id)
        summary = record.to_summary() if self._summary_index is not None else None
        summary_stamp = self._summary_disk_stamp(record.id) if summary is not None else None
        with self._process_lock:
            self._record_cache[record.id] = cached_record
            self._record_cache_stamps[record.id] = record_stamp
            self._record_cache.move_to_end(record.id)
            while len(self._record_cache) > self._MAX_RECORD_CACHE:
                removed_id, _ = self._record_cache.popitem(last=False)
                self._record_cache_stamps.pop(removed_id, None)
            if self._summary_index is not None and summary is not None and summary_stamp is not None:
                self._summary_index[record.id] = summary
                self._summary_index_stamps[record.id] = summary_stamp

    def _record_disk_stamp(self, conversation_id: str) -> tuple[tuple[int, int], ...]:
        paths = [
            self._manifest_path_for(conversation_id),
            self._meta_path_for(conversation_id),
            self._transcript_path_for(conversation_id),
            self._snapshot_path_for(conversation_id),
            self._legacy_path_for(conversation_id),
        ]
        manifest = self._read_manifest(conversation_id, log_errors=False)
        if manifest is not None:
            for generation in self._manifest_generations(manifest):
                paths.extend(self._generation_paths(conversation_id, generation))
            for key in ("projection_log", "previous_projection_log"):
                if key in manifest:
                    paths.append(self._partial_projection_path(conversation_id, manifest[key]["generation"]))
        stamps: list[tuple[int, int]] = []
        for path in paths:
            try:
                stat = history_stat(path)
            except OSError:
                stamps.append((-1, -1))
            else:
                stamps.append((stat.st_mtime_ns, stat.st_size))
        return tuple(stamps)

    def _summary_disk_stamp(self, conversation_id: str) -> tuple[tuple[int, int], ...]:
        # The manifest publishes the summary independently of immutable
        # provider history. Only older layouts need their metadata file.
        paths = [self._manifest_path_for(conversation_id)]
        manifest = self._read_manifest(conversation_id, log_errors=False)
        if manifest is None:
            paths.extend((self._meta_path_for(conversation_id), self._legacy_path_for(conversation_id)))
        elif not self._manifest_is_deleted(manifest) and manifest.get("metadata") is None:
            paths.append(self._generation_paths(conversation_id, manifest["current_generation"])[0])
        stamps = []
        for path in paths:
            try:
                stat = path.stat()
            except OSError:
                stamps.append((-1, -1))
            else:
                stamps.append((stat.st_mtime_ns, stat.st_size))
        return tuple(stamps)

    @staticmethod
    def _manifest_generations(manifest: dict[str, Any]) -> tuple[int, ...]:
        generations: list[int] = []
        for key in ("current_generation", "previous_generation"):
            raw = manifest.get(key)
            if raw is None:
                continue
            if isinstance(raw, bool):
                continue
            try:
                generation = int(raw)
            except (TypeError, ValueError):
                continue
            if generation > 0 and generation not in generations:
                generations.append(generation)
        return tuple(generations)

    @staticmethod
    def _manifest_revision(manifest: dict[str, Any]) -> int:
        return int(manifest.get("revision") or manifest.get("current_generation") or 0)

    @staticmethod
    def _manifest_is_deleted(manifest: dict[str, Any]) -> bool:
        return manifest.get("deleted") is True

    @staticmethod
    def _manifest_deletion_generation(manifest: dict[str, Any]) -> int:
        raw = manifest.get("deletion_generation")
        if isinstance(raw, bool) or not isinstance(raw, int):
            return 0
        return raw if 0 < raw <= 9_007_199_254_740_991 else 0

    def _read_manifest(
        self,
        conversation_id: str,
        *,
        log_errors: bool = True,
    ) -> dict[str, Any] | None:
        path = self._manifest_path_for(conversation_id)
        if not path.exists():
            self._manifest_cache.pop(conversation_id, None)
            return None
        try:
            stat = path.stat()
            stamp = (stat.st_mtime_ns, stat.st_size)
            cached = self._manifest_cache.get(conversation_id)
            if cached is not None and cached[0] == stamp:
                return cached[1]
            payload = json.loads(self._safe_read_text(path, encoding="utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("manifest must be an object")
            if payload.get("schema") != _STORAGE_MANIFEST_SCHEMA:
                raise ValueError("unsupported manifest schema")
            version = payload.get("version")
            if isinstance(version, bool) or not isinstance(version, int) or version not in {1, 2, 3, 4, 5, 6, 7, 8, _STORAGE_MANIFEST_VERSION}:
                raise ValueError("unsupported manifest version")
            if str(payload.get("conversation_id") or "") != self._safe_id(conversation_id):
                raise ValueError("manifest conversation id mismatch")
            if "deleted" in payload and not isinstance(payload.get("deleted"), bool):
                raise ValueError("manifest deleted flag must be boolean")
            if self._manifest_is_deleted(payload):
                if self._manifest_deletion_generation(payload) <= 0:
                    raise ValueError("manifest has no valid deletion generation")
                deleted_at = payload.get("deleted_at")
                if not isinstance(deleted_at, str) or not deleted_at.strip():
                    raise ValueError("manifest has no deletion timestamp")
                self._manifest_cache[conversation_id] = (stamp, payload)
                return payload
            generations = self._manifest_generations(payload)
            if not generations or generations[0] != int(payload.get("current_generation") or 0):
                raise ValueError("manifest has no valid current generation")
            if "metadata" in payload:
                metadata = payload["metadata"]
                revision = payload.get("revision")
                if not isinstance(metadata, dict) or metadata.get("id") != conversation_id:
                    raise ValueError("manifest metadata conversation id mismatch")
                if isinstance(revision, bool) or not isinstance(revision, int) or revision < generations[0]:
                    raise ValueError("manifest metadata revision is invalid")
                if metadata.get("revision") != revision:
                    raise ValueError("manifest metadata revision mismatch")
            if "checkpoint_admissions" in payload:
                count = payload["checkpoint_admissions"]
                if isinstance(count, bool) or not isinstance(count, int) or count < 0:
                    raise ValueError("invalid checkpoint admission count")
            if "previous_metadata" in payload:
                metadata = payload["previous_metadata"]
                if not isinstance(metadata, dict) or metadata.get("id") != conversation_id:
                    raise ValueError("previous metadata conversation id mismatch")
                revision = metadata.get("revision")
                if isinstance(revision, bool) or not isinstance(revision, int) or not 0 < revision < generations[0]:
                    raise ValueError("previous metadata revision is invalid")
            if "partial_projection" in payload:
                revision = payload.get("projection_revision")
                if isinstance(revision, bool) or not isinstance(revision, int) or not generations[0] <= revision <= self._manifest_revision(payload):
                    raise ValueError("partial projection revision is invalid")
            for key, generation_key, revision_limit in (
                ("projection_log", "current_generation", self._manifest_revision(payload)),
                ("previous_projection_log", "previous_generation", generations[0] - 1),
            ):
                if key not in payload:
                    continue
                pointer = payload[key]
                if not isinstance(pointer, dict) or any(
                    isinstance(pointer.get(field), bool) or not isinstance(pointer.get(field), int)
                    for field in ("generation", "bytes", "revision")
                ):
                    raise ValueError("invalid projection log pointer")
                if (pointer["generation"] != payload.get(generation_key) or pointer["bytes"] <= 0
                        or not pointer["generation"] <= pointer["revision"] <= revision_limit):
                    raise ValueError("projection log does not address its generation")
            self._manifest_cache[conversation_id] = (stamp, payload)
            return payload
        except Exception as exc:
            self._manifest_cache.pop(conversation_id, None)
            if log_errors:
                logger.error("Failed to read conversation manifest for %s: %s", conversation_id, exc)
            raise ConversationStorageCorruptError(
                f"Conversation manifest for '{conversation_id}' is corrupt: {exc}"
            ) from exc

    def _commit_record(self, record: ConversationRecord, *, normalized_prefix: int | None = None, admission: bool = False,
                       rewind: bool = False,
                       read_receipt_update: dict[str, Any] | None = None) -> dict[str, Any] | None:
        """Commit meta, transcript, and snapshot behind one atomic marker.

        Generation files are immutable once published.  The manifest rename
        is the commit point for this repository's generation protocol: a crash
        before it leaves the prior generation authoritative; a crash after it
        can only expose a fully written generation.
        """
        # Conversation transcript files are a public/hydration surface, not an
        # execution-recovery journal. Enforce the same allowlist for every
        # write path, including imports, clones, branch merges, and detached
        # ConversationRecord callers that bypass append/upsert helpers.
        # Callers that loaded a committed record may pass how many leading
        # messages are unchanged; those were already projected on their own
        # commit, so re-redacting them made every append O(transcript).
        prefix = max(0, min(normalized_prefix or 0, len(record.transcript)))
        record.transcript = record.transcript[:prefix] + _normalize_loaded_transcript(
            record.transcript[prefix:], index_offset=prefix,
        )
        record.message_count = len(record.transcript)
        manifest = self._read_manifest(record.id, log_errors=False)
        live = self._ephemeral_records.get(record.id)
        if record.ephemeral or live is not None:
            # The same public projection and revision fence apply in memory.
            # A detached save cannot convert an existing record's lifetime.
            revision = live.revision if live is not None else 0
            if (manifest is not None or not record.ephemeral or record.revision != revision
                    or live is None and (self._meta_path_for(record.id).exists() or self._legacy_path_for(record.id).exists())):
                raise ConversationWriteConflict(record.id, expected=record.revision,
                                                current=self._manifest_revision(manifest) if manifest else revision)
            record.revision = revision + 1
            if live is None or record.transcript != live.transcript:
                from backend.conversations.search import extract_first_user_text

                record.content_revision = record.revision
                record.content_updated_at = record.updated_at
                record.first_user_text = extract_first_user_text(record.transcript)
            else:
                record.content_revision = live.content_revision
                record.content_updated_at = live.content_updated_at
                record.first_user_text = live.first_user_text
            if read_receipt_update is None and live is not None:
                read_receipt_update = stored_read_receipt(live)
            bind_read_receipt(record, read_receipt_update)
            self._ephemeral_records[record.id] = copy.deepcopy(record)
            return None
        if manifest is not None and self._manifest_is_deleted(manifest):
            raise ConversationWriteConflict(
                record.id,
                expected=max(0, int(getattr(record, "revision", 0) or 0)),
                current=self._manifest_deletion_generation(manifest),
            )
        known_generations = list(self._manifest_generations(manifest or {}))
        current_generation = known_generations[0] if known_generations else 0
        current_revision = self._manifest_revision(manifest or {})
        expected_revision = max(0, int(getattr(record, "revision", 0) or 0))
        # Validate the current checkpoint, using its cached disk identity when
        # available. Only read an older checkpoint when recovery needs it.
        # A reader may have returned ``previous_generation`` because the
        # manifest's current generation is damaged.  That is a recoverable
        # storage state: publish a new generation from the readable record
        # instead of treating the fallback as a stale detached writer.  Any
        # other revision mismatch remains a real write conflict.
        readable_generations: list[int] = []
        generation_errors: list[tuple[int, Exception]] = []
        cached = self._record_cache.get(record.id)
        cache_is_current = (
            cached is not None and cached.revision == current_revision
            and self._record_cache_stamps.get(record.id) == self._record_disk_stamp(record.id)
        )
        readable_record = None
        for index, generation in enumerate(known_generations):
            try:
                readable_record = (
                    cached if index == 0 and cache_is_current else
                    self._read_committed_generation(record.id, manifest, index, log_errors=False)
                )
            except (ConversationStorageCorruptError, ValueError, TypeError, KeyError) as exc:
                generation_errors.append((generation, exc))
                logger.warning(
                    "Conversation %s generation %s is unreadable while committing: %s",
                    record.id,
                    generation,
                    exc,
                )
            else:
                readable_generations.append(generation)
                break

        if known_generations and not readable_generations:
            detail = "; ".join(
                f"generation {generation}: {error}"
                for generation, error in generation_errors
            )
            raise ConversationStorageCorruptError(
                f"Conversation '{record.id}' has no readable generation to commit from"
                + (f": {detail}" if detail else "")
            )

        current_generation_corrupt = bool(
            current_generation and current_generation not in readable_generations
        )
        recovered_revision = readable_record.revision if readable_record is not None else 0
        if expected_revision != current_revision and not (
            current_generation_corrupt and expected_revision == recovered_revision
        ):
            raise ConversationWriteConflict(
                record.id,
                expected=expected_revision,
                current=current_revision,
            )

        if record.history_base is not None:
            base_ptr = HistoryBasePointer.from_dict(record.history_base)
            if base_ptr is not None:
                # Copy-on-write check: if caller modified/truncated into the inherited
                # ancestor prefix, materialize the full history and clear `history_base`.
                if (
                    len(record.transcript) < base_ptr.end_ordinal_exclusive
                    or (normalized_prefix is not None and normalized_prefix < base_ptr.end_ordinal_exclusive)
                ):
                    record.history_base = None
                elif readable_record is not None and base_ptr.end_ordinal_exclusive > 0:
                    if len(readable_record.transcript) >= base_ptr.end_ordinal_exclusive and any(
                        not self._messages_equal(a, b)
                        for a, b in zip(
                            readable_record.transcript[: base_ptr.end_ordinal_exclusive],
                            record.transcript[: base_ptr.end_ordinal_exclusive],
                        )
                    ):
                        record.history_base = None
            # Always commit lineage-backed records via lightweight delta generation writes
            # instead of partial projections so delta bounds stay atomic with manifest metadata.
            normalized_prefix = None

        if normalized_prefix is not None and manifest is not None and not current_generation_corrupt:
            content_changed = (
                len(readable_record.transcript) != len(record.transcript)
                or readable_record.transcript[prefix:] != record.transcript[prefix:]
            )
            return self._commit_metadata(record, transcript_from=prefix, base_record=readable_record, admission=admission,
                content_changed=content_changed,
                read_receipt_update=read_receipt_update,
                context_delta=context_snapshot_delta(readable_record.context_snapshot, record.context_snapshot))

        previous_generation: int | None = (
            readable_generations[0] if readable_generations else None
        )
        if current_generation_corrupt:
            logger.warning(
                "Recovering conversation %s from generation %s after corrupt current generation %s",
                record.id,
                previous_generation,
                current_generation,
            )

        # On the first mutation of a split/legacy record, preserve its exact
        # pre-mutation state as the explicit fallback generation.
        if manifest is None:
            legacy = self._load_legacy_record(record.id, log_errors=False)
            if legacy is not None:
                previous_generation = 1
                self._write_generation(legacy, previous_generation)
                known_generations.append(previous_generation)

        next_generation = max([current_revision, *known_generations]) + 1
        previous_record = cached if cache_is_current else self._load_record_for_mutation(record.id)
        previous_content_version = (record.content_revision, record.content_updated_at)
        if previous_record is None or previous_record.transcript != record.transcript:
            from backend.conversations.search import extract_first_user_text

            record.content_revision = next_generation
            record.content_updated_at = record.updated_at
            record.first_user_text = extract_first_user_text(record.transcript)
        else:
            record.content_revision = previous_record.content_revision
            record.content_updated_at = previous_record.content_updated_at
            if not record.first_user_text and record.transcript:
                from backend.conversations.search import extract_first_user_text

                record.first_user_text = extract_first_user_text(record.transcript)
        record.revision = next_generation
        receipt = read_receipt_update if read_receipt_update is not None else (manifest or {}).get("read_receipt")
        bind_read_receipt(record, receipt)
        # Advance before publishing the record. A crash can leave a harmless
        # gap in the global inventory sequence, but can never publish a record
        # whose authoritative list revision moved backwards. Inventory readers
        # share the store lock across the revision and manifest publication.
        manifest_payload = {
            "schema": _STORAGE_MANIFEST_SCHEMA,
            "version": _STORAGE_MANIFEST_VERSION,
            "conversation_id": record.id,
            "current_generation": next_generation,
            "previous_generation": previous_generation,
            "revision": next_generation,
            "checkpoint_admissions": 0,
            "metadata": record.to_meta_dict(),
        }
        if receipt is not None:
            manifest_payload["read_receipt"] = receipt
        if manifest is not None:
            previous_metadata = manifest.get(
                "metadata" if previous_generation == current_generation else "previous_metadata"
            )
            if isinstance(previous_metadata, dict):
                manifest_payload["previous_metadata"] = previous_metadata
            previous_projection = manifest.get(
                "partial_projection" if previous_generation == current_generation else "previous_projection"
            )
            if previous_projection is not None:
                manifest_payload["previous_projection"] = previous_projection
            previous_log = manifest.get(
                "projection_log" if previous_generation == current_generation else "previous_projection_log"
            )
            if previous_log is not None:
                manifest_payload["previous_projection_log"] = previous_log
        manifest_path = self._manifest_path_for(record.id)
        try:
            self._write_generation(record, next_generation)
            manifest_payload["metadata"] = record.to_meta_dict()
            # A native thread still includes the discarded turns. Fence it
            # after revision checks and before publishing a shorter history
            # (recall, clear or thread/revert). A retry may replace the last
            # user input without shortening the transcript. Keep the account
            # binding so the next turn uses the existing history handoff.
            if rewind or (previous_record is not None and len(record.transcript) < len(previous_record.transcript)):
                from backend.official_agents.session_store import OfficialSessionStore

                OfficialSessionStore(self).reset_native_session(record.id)
            with self._store_lock():
                store_revision = self._advance_store_revision_unlocked(sync_parent=False)
                self._safe_write_text(
                    manifest_path,
                    json.dumps(manifest_payload, ensure_ascii=False, indent=2),
                    encoding="utf-8",
                )
                self.directory.committed(
                    record.to_summary(),
                    conversation_id=record.id,
                    revision=store_revision,
                    transcript=record.transcript,
                )
        except Exception:
            # Keep detached callers retryable after a pre-commit failure. If
            # the atomic manifest replacement actually became authoritative
            # before the filesystem surfaced an error, retain the published
            # generation instead of lying about the record's revision.
            published = self._read_manifest(record.id, log_errors=False)
            published_generations = self._manifest_generations(published or {})
            record.revision = (
                next_generation
                if published_generations and published_generations[0] == next_generation
                else expected_revision
            )
            if record.revision != next_generation:
                record.content_revision, record.content_updated_at = previous_content_version
            raise
        manifest_stat = manifest_path.stat()
        self._manifest_cache[record.id] = (
            (manifest_stat.st_mtime_ns, manifest_stat.st_size),
            manifest_payload,
        )
        # Keep the original legacy bytes after migration. The manifest owns
        # subsequent reads; an explicit conversation delete removes these files.
        self._cleanup_generations(
            record.id,
            keep={
                next_generation,
                *({previous_generation} if previous_generation is not None else set()),
                *self._referenced_source_generations(record.id),
                # Keep damaged generation files as forensic evidence when a
                # readable predecessor was used for recovery. They are no
                # longer authoritative, but deleting them would hide the
                # storage failure that triggered the recovery.
                *(set(known_generations) if current_generation_corrupt else set()),
            },
        )

    def _build_shallow_history_base(
        self,
        source: ConversationRecord,
        *,
        kept_transcript: list[dict[str, Any]],
        kept_snapshot: dict[str, Any],
        transcript_overridden: bool,
        attach_to_source: bool,
    ) -> dict[str, Any] | None:
        """Build a validated `HistoryBasePointer` dict for a shallow copy-on-write fork."""
        kept_count = len(kept_transcript)
        if transcript_overridden:
            if kept_count > len(source.transcript):
                return None
            # Only share lineage when the override is a strict prefix of source.transcript.
            if any(
                not self._messages_equal(a, b)
                for a, b in zip(source.transcript[:kept_count], kept_transcript)
            ):
                return None

        # A shallow reference pins an immutable generation, not the mutable projection
        # log. Checkpoint any committed overlay while clone_conversation holds the
        # source lock, before choosing the generation and measuring the byte cutoff.
        manifest = self._read_manifest(source.id, log_errors=False) or {}
        if manifest.get("projection_log") or manifest.get("partial_projection"):
            self._commit_record(source)
            self._cache_record(source)

        source_lineage = _resolve_rollout_lineage(
            self,
            source.id,
            mode=LineageResolutionMode.PLAIN_FOR_REFERENCE,
        )

        source_history = (
            source.context_snapshot.get("history")
            if isinstance(source.context_snapshot, dict)
            and isinstance(source.context_snapshot.get("history"), list)
            else None
        )
        kept_history = (
            kept_snapshot.get("history")
            if isinstance(kept_snapshot, dict)
            and isinstance(kept_snapshot.get("history"), list)
            else None
        )
        snapshot_history_count: int | None = None
        if (
            source_history is not None
            and kept_history is not None
            and len(kept_history) <= len(source_history)
            and all(
                self._messages_equal(a, b)
                for a, b in zip(source_history[: len(kept_history)], kept_history)
            )
        ):
            snapshot_history_count = len(kept_history)

        # If fork cutoff falls inside an earlier ancestor segment (multi-level fork
        # truncated before the immediate parent's start), compress the pointer directly
        # onto that ancestor segment (matching Codex `RolloutLineage::truncate_at`).
        target_seg = source_lineage.segments[-1]
        if kept_count < target_seg.start_ordinal:
            for seg in source_lineage.segments:
                seg_end = seg.end_ordinal_exclusive
                if kept_count >= seg.start_ordinal and (seg_end is None or kept_count <= seg_end):
                    target_seg = seg
                    break

        if target_seg.rollout_id != source.id:
            target_local = self._read_lineage_local_transcript(
                target_seg.rollout_id,
                generation=target_seg.source_generation,
            )
            local_prefix_count = max(0, kept_count - target_seg.start_ordinal)
            prefix_bytes = compute_transcript_prefix_bytes(target_local, local_prefix_count)
            snap_count_for_target = (
                snapshot_history_count
                if snapshot_history_count is not None
                and (
                    target_seg.snapshot_end_exclusive is None
                    or snapshot_history_count <= target_seg.snapshot_end_exclusive
                )
                and snapshot_history_count >= target_seg.snapshot_base_offset
                else None
            )
            pointer = HistoryBasePointer(
                thread_id=target_seg.rollout_id,
                end_ordinal_exclusive=kept_count,
                end_byte_offset=prefix_bytes,
                source_generation=target_seg.source_generation,
                snapshot_history_count=snap_count_for_target,
                hides_parent=attach_to_source,
            )
            source_lineage.truncate_at(pointer)
            return pointer.to_dict()

        local_prefix_count = max(0, kept_count - target_seg.start_ordinal)
        source_local = self._read_lineage_local_transcript(
            source.id,
            generation=target_seg.source_generation,
        )
        prefix_bytes = compute_transcript_prefix_bytes(source_local, local_prefix_count)
        pointer = HistoryBasePointer(
            thread_id=source.id,
            end_ordinal_exclusive=kept_count,
            end_byte_offset=prefix_bytes,
            source_generation=target_seg.source_generation,
            snapshot_history_count=snapshot_history_count,
            hides_parent=attach_to_source,
        )
        return pointer.to_dict()

    def _referenced_source_generations(self, conversation_id: str) -> set[int]:
        """Collect immutable `source_generation` numbers pinned by live shallow forks."""
        pinned: set[int] = set()
        with self._process_lock:
            for identifier, stamp in self._discover_summary_stamps().items():
                if identifier == conversation_id:
                    continue
                try:
                    summary = (
                        self._summary_index.get(identifier)
                        if self._summary_index_stamps.get(identifier) == stamp
                        else self._load_summary(identifier, disk_stamp=stamp)
                    )
                except Exception:
                    continue
                if summary is None or not isinstance(summary.history_base, dict):
                    continue
                if str(summary.history_base.get("thread_id") or "").strip() == conversation_id:
                    raw_gen = summary.history_base.get("source_generation")
                    if isinstance(raw_gen, int) and not isinstance(raw_gen, bool) and raw_gen > 0:
                        pinned.add(raw_gen)
        return pinned

    def _resolve_generation_for_lineage(
        self,
        conversation_id: str,
        *,
        generation: int | None = None,
    ) -> tuple[int | None, Path | None, Path | None, Path | None]:
        manifest = self._read_manifest(conversation_id, log_errors=False)
        if manifest is not None:
            if self._manifest_is_deleted(manifest):
                return None, None, None, None
            if generation is not None and generation > 0:
                meta_p, trans_p, snap_p = self._generation_paths(conversation_id, generation)
                if meta_p.exists() and history_exists(trans_p) and history_exists(snap_p):
                    return generation, meta_p, trans_p, snap_p
            gens = self._manifest_generations(manifest)
            for gen in gens:
                meta_p, trans_p, snap_p = self._generation_paths(conversation_id, gen)
                if meta_p.exists() and history_exists(trans_p) and history_exists(snap_p):
                    return gen, meta_p, trans_p, snap_p
            return None, None, None, None
        meta_p = self._meta_path_for(conversation_id)
        trans_p = self._transcript_path_for(conversation_id)
        snap_p = self._snapshot_path_for(conversation_id)
        if meta_p.exists():
            return 0, meta_p, trans_p, snap_p
        return None, None, None, None

    def _read_lineage_segment_info(
        self,
        conversation_id: str,
        *,
        generation: int | None = None,
    ) -> dict[str, Any] | None:
        gen, meta_p, trans_p, _snap_p = self._resolve_generation_for_lineage(
            conversation_id,
            generation=generation,
        )
        if gen is None or meta_p is None:
            return None
        if gen > 0:
            meta_payload = self._read_generation_metadata(conversation_id, gen)
        else:
            meta_payload = json.loads(self._safe_read_text(meta_p, encoding="utf-8"))
        local_count = meta_payload.get("local_message_count")
        if local_count is None and not meta_payload.get("history_base"):
            local_count = meta_payload.get("message_count")
        return {
            "generation": gen if gen > 0 else None,
            "history_base": meta_payload.get("history_base"),
            "local_message_count": int(local_count) if isinstance(local_count, int) else None,
            "transcript_path": trans_p,
        }

    def _read_lineage_local_transcript(
        self,
        conversation_id: str,
        *,
        generation: int | None = None,
    ) -> list[dict[str, Any]]:
        gen, _meta_p, trans_p, _snap_p = self._resolve_generation_for_lineage(
            conversation_id,
            generation=generation,
        )
        if gen is None or trans_p is None or not history_exists(trans_p):
            raise RolloutLineageError(
                "missing_ancestor",
                f"missing local transcript for lineage segment {conversation_id}",
                ancestor_id=conversation_id,
            )
        return _normalize_loaded_transcript(self._read_transcript_path(trans_p, strict=True))

    def _read_lineage_local_snapshot_history(
        self,
        conversation_id: str,
        *,
        generation: int | None = None,
    ) -> list[Any]:
        gen, _meta_p, _trans_p, snap_p = self._resolve_generation_for_lineage(
            conversation_id,
            generation=generation,
        )
        if gen is None or snap_p is None or not history_exists(snap_p):
            return []
        snap = self._read_snapshot_path(snap_p, strict=True)
        if LINEAGE_HISTORY_DELTA_KEY in snap and isinstance(snap.get(LINEAGE_HISTORY_DELTA_KEY), list):
            return list(snap[LINEAGE_HISTORY_DELTA_KEY])
        history = snap.get("history")
        return list(history) if isinstance(history, list) else []

    def _write_generation(self, record: ConversationRecord, generation: int) -> None:
        meta_path, transcript_path, snapshot_path = self._generation_paths(record.id, generation)
        transcript_to_write = record.transcript
        snapshot_to_write = copy.deepcopy(record.context_snapshot or {})
        local_message_count: int | None = None

        if record.history_base is not None:
            base_ptr = HistoryBasePointer.from_dict(record.history_base)
            if base_ptr is not None and len(record.transcript) >= base_ptr.end_ordinal_exclusive:
                transcript_to_write = record.transcript[base_ptr.end_ordinal_exclusive :]
                local_message_count = len(transcript_to_write)
                if (
                    base_ptr.snapshot_history_count is not None
                    and isinstance(snapshot_to_write.get("history"), list)
                    and len(snapshot_to_write["history"]) >= base_ptr.snapshot_history_count
                ):
                    delta_history = list(snapshot_to_write["history"][base_ptr.snapshot_history_count :])
                    snapshot_to_write["history"] = []
                    snapshot_to_write[LINEAGE_HISTORY_DELTA_KEY] = delta_history
                    snapshot_to_write[LINEAGE_SNAPSHOT_BASE_COUNT_KEY] = base_ptr.snapshot_history_count
            else:
                # Copy-on-write fallback: full materialization.
                record.history_base = None

        transcript_text, transcript_index = encode_transcript(transcript_to_write)
        metadata = {
            **record.to_meta_dict(),
            "public_context_snapshot": project_public_conversation(record, include_transcript=False)["context_snapshot"],
        }
        if local_message_count is not None:
            metadata["local_message_count"] = local_message_count
        else:
            metadata["transcript_index_version"] = 1
            metadata["transcript_index"] = transcript_index
        with self._write_options(sync_parent=False):
            self._safe_write_text(
                meta_path,
                json.dumps(metadata, ensure_ascii=False, separators=(",", ":")),
                encoding="utf-8",
            )
            self._safe_write_text(transcript_path, transcript_text, encoding="utf-8")
            self._safe_write_text(
                snapshot_path,
                json.dumps(snapshot_to_write, ensure_ascii=False, separators=(",", ":")),
                encoding="utf-8",
            )

    def _read_generation(
        self,
        conversation_id: str,
        generation: int,
        *,
        log_errors: bool = True,
    ) -> ConversationRecord:
        meta_path, transcript_path, snapshot_path = self._generation_paths(conversation_id, generation)
        try:
            if not meta_path.exists() or not history_exists(transcript_path) or not history_exists(snapshot_path):
                raise FileNotFoundError(f"generation {generation} is incomplete")
            meta_payload = self._read_generation_metadata(conversation_id, generation)
            transcript = self._read_transcript_path(transcript_path, strict=True)
            snapshot = self._read_snapshot_path(snapshot_path, strict=True)
            raw_history_base = meta_payload.get("history_base")
            if raw_history_base is not None:
                if "local_message_count" in meta_payload and int(meta_payload["local_message_count"]) != len(transcript):
                    raise ValueError("generation local message count mismatch")
                lineage = _resolve_rollout_lineage(
                    self,
                    conversation_id,
                    mode=LineageResolutionMode.EXISTING,
                    leaf_history_base=raw_history_base,
                    leaf_generation=generation,
                )
                merged_transcript = merge_lineage_transcript(
                    self,
                    lineage,
                    leaf_delta_transcript=_normalize_loaded_transcript(transcript),
                )
                merged_snapshot = merge_lineage_context_snapshot(self, lineage, snapshot)
                if "message_count" in meta_payload and int(meta_payload["message_count"]) != len(merged_transcript):
                    raise ValueError("generation merged message count mismatch")
                record = ConversationRecord.from_dict(
                    {
                        **meta_payload,
                        "transcript": _normalize_loaded_transcript(merged_transcript),
                        "context_snapshot": merged_snapshot,
                    }
                )
                record.revision = generation
                return record
            if "message_count" in meta_payload and int(meta_payload["message_count"]) != len(transcript):
                raise ValueError("generation message count mismatch")
            record = ConversationRecord.from_dict(
                {
                    **meta_payload,
                    "transcript": _normalize_loaded_transcript(transcript),
                    "context_snapshot": snapshot,
                }
            )
            record.revision = generation
            return record
        except RolloutLineageError:
            raise
        except Exception as exc:
            if log_errors:
                logger.warning(
                    "Failed to load conversation %s generation %s: %s",
                    conversation_id,
                    generation,
                    exc,
                )
            raise ConversationStorageCorruptError(
                f"Conversation '{conversation_id}' generation {generation} is corrupt: {exc}"
            ) from exc

    def _read_generation_metadata(self, conversation_id: str, generation: int) -> dict[str, Any]:
        path = self._generation_paths(conversation_id, generation)[0]
        try:
            stat = path.stat()
            stamp = (stat.st_mtime_ns, stat.st_size)
            key = (conversation_id, generation)
            with self._process_lock:
                cached = self._generation_metadata_cache.get(key)
                if cached is not None and cached[0] == stamp:
                    self._generation_metadata_cache.move_to_end(key)
                    return cached[1]
            value = json.loads(self._safe_read_text(path))
            if not isinstance(value, dict) or value.get("id") != conversation_id:
                raise ValueError("generation metadata owner mismatch")
            with self._process_lock:
                self._generation_metadata_cache[key] = (stamp, value)
                self._generation_metadata_cache.move_to_end(key)
                while len(self._generation_metadata_cache) > self._MAX_RECORD_CACHE:
                    self._generation_metadata_cache.popitem(last=False)
            return value
        except (OSError, ValueError) as exc:
            raise ConversationStorageCorruptError(f"Conversation metadata is unreadable: {conversation_id}") from exc

    def _cleanup_generations(self, conversation_id: str, *, keep: set[int]) -> None:
        safe_id = self._safe_id(conversation_id)
        pattern = re.compile(
            rf"^{re.escape(safe_id)}\.g(\d+)\.(?:meta\.json|transcript\.jsonl|snapshot\.json|projection\.jsonl)(?:\.zst)?$"
        )
        for path in self._base_dir.glob(f"{safe_id}.g*"):
            match = pattern.fullmatch(path.name)
            if match is None or int(match.group(1)) in keep:
                continue
            try:
                path.unlink()
            except OSError as exc:
                logger.warning("Failed to remove stale conversation generation %s: %s", path, exc)

    def _lifecycle_lock_path(self, conversation_id: str) -> str:
        return str(self._base_dir / f".{self._safe_id(conversation_id)}.lifecycle.lock")

    def _acquire_lifecycle_owner(self, conversation_id: str, path: str,
                                 lock: _LifecycleOwner | None = None) -> _LifecycleOwner:
        # Only the admitting repository can load this live record. FileLock
        # may retain an empty file named after its owner even after release.
        if lock is None and self.is_live_ephemeral(conversation_id):
            return _LiveLifecycleOwner(path)
        if isinstance(lock, _LiveLifecycleOwner):
            return lock  # active reentry already checked under _LIFECYCLE_GUARD
        if lock is None:
            lock = FileLock(path, timeout=0, thread_local=False, preserve_lock_file=os.name == "nt")
        try:
            lock.acquire(timeout=0)
        except FileLockTimeout as exc:
            raise ConversationLifecycleBusyError(f"Conversation '{conversation_id}' lifecycle is in use") from exc
        return lock

    @contextmanager
    def conversation_lifecycle(self, conversation_id: str, *, lock: _LifecycleOwner | None = None):
        """Hold exclusive source ownership across async cleanup and native disk workers.

        Each operation gets its own lock object. Only its explicit owner may
        reenter it; other tasks and repository instances fail immediately.
        """
        path = self._lifecycle_lock_path(conversation_id)
        lock_key = canonical_file_path_key(Path(path))
        if lock is not None and lock.lock_file != path:
            raise ValueError("Conversation lifecycle lock belongs to another conversation")
        with _LIFECYCLE_GUARD:
            active = _EXCLUSIVE_LIFECYCLE_LOCKS.get(lock_key)
            if (_SHARED_LIFECYCLE_COUNTS.get(lock_key, 0) > 0
                    or (active is not None and active is not lock)
                    or (isinstance(lock, _LiveLifecycleOwner)
                        and (active is not lock or not self.is_live_ephemeral(conversation_id)))):
                raise ConversationLifecycleBusyError(f"Conversation '{conversation_id}' lifecycle is in use")
            lock = self._acquire_lifecycle_owner(conversation_id, path, lock)
            _EXCLUSIVE_LIFECYCLE_LOCKS[lock_key] = lock
            _EXCLUSIVE_LIFECYCLE_COUNTS[lock_key] = _EXCLUSIVE_LIFECYCLE_COUNTS.get(lock_key, 0) + 1
        try:
            yield lock
        finally:
            with _LIFECYCLE_GUARD:
                try:
                    if not isinstance(lock, _LiveLifecycleOwner):
                        lock.release()
                finally:
                    if _EXCLUSIVE_LIFECYCLE_LOCKS.get(lock_key) is lock:
                        remaining = _EXCLUSIVE_LIFECYCLE_COUNTS.get(lock_key, 1) - 1
                        if remaining <= 0:
                            _EXCLUSIVE_LIFECYCLE_COUNTS.pop(lock_key, None)
                            _EXCLUSIVE_LIFECYCLE_LOCKS.pop(lock_key, None)
                        else:
                            _EXCLUSIVE_LIFECYCLE_COUNTS[lock_key] = remaining

    @contextmanager
    def conversation_lifecycle_shared(self, conversation_id: str):
        """Hold shared read access compatible with other reads, blocking mutations."""
        path = self._lifecycle_lock_path(conversation_id)
        lock_key = canonical_file_path_key(Path(path))
        with _LIFECYCLE_GUARD:
            if lock_key in _EXCLUSIVE_LIFECYCLE_LOCKS:
                raise ConversationLifecycleBusyError(f"Conversation '{conversation_id}' lifecycle is in use")
            count = _SHARED_LIFECYCLE_COUNTS.get(lock_key, 0)
            if count > 0:
                lock = _SHARED_LIFECYCLE_LOCKS[lock_key]
                if isinstance(lock, _LiveLifecycleOwner) and not self.is_live_ephemeral(conversation_id):
                    raise ConversationLifecycleBusyError(f"Conversation '{conversation_id}' lifecycle is in use")
                _SHARED_LIFECYCLE_COUNTS[lock_key] = count + 1
            else:
                lock = self._acquire_lifecycle_owner(conversation_id, path)
                _SHARED_LIFECYCLE_LOCKS[lock_key] = lock
                _SHARED_LIFECYCLE_COUNTS[lock_key] = 1
        try:
            yield lock
        finally:
            with _LIFECYCLE_GUARD:
                remaining = _SHARED_LIFECYCLE_COUNTS.get(lock_key, 1) - 1
                if remaining <= 0:
                    _SHARED_LIFECYCLE_COUNTS.pop(lock_key, None)
                    owned = _SHARED_LIFECYCLE_LOCKS.pop(lock_key, None)
                    if owned is not None and not isinstance(owned, _LiveLifecycleOwner):
                        owned.release()
                else:
                    _SHARED_LIFECYCLE_COUNTS[lock_key] = remaining

    @contextmanager
    def _store_lock(self, *conversation_ids: str):
        if conversation_ids:
            with file_mutation_locks(self._manifest_path_for(cid) for cid in conversation_ids):
                yield
            return
        with self._process_lock:
            try:
                with self._store_file_lock.acquire(timeout=5.0):
                    yield
            except FileLockTimeout as exc:
                raise TimeoutError(
                    f"Timed out waiting for conversation store lock: {self._store_lock_path}"
                ) from exc

    @contextmanager
    def command_result_publication(self, conversation_ids: tuple[str, ...]):
        """Keep result archival ordered with deletion tombstones."""
        owners = tuple(sorted({value for value in conversation_ids if _CONVERSATION_ID_PATTERN.fullmatch(value)}))
        if not owners:
            yield set()
            return
        with self._store_lock(*owners):
            deleted = set()
            for owner in owners:
                manifest = self._read_manifest(owner, log_errors=False)
                if manifest is not None and self._manifest_is_deleted(manifest):
                    deleted.add(owner)
            yield deleted

    @contextmanager
    def _write_options(self, *, sync_file: bool = True, sync_parent: bool = True):
        prev_file = getattr(self._write_sync_flags, "sync_file", True)
        prev_parent = getattr(self._write_sync_flags, "sync_parent", True)
        self._write_sync_flags.sync_file = sync_file
        self._write_sync_flags.sync_parent = sync_parent
        try:
            yield
        finally:
            self._write_sync_flags.sync_file = prev_file
            self._write_sync_flags.sync_parent = prev_parent

    def _safe_write_text(self, path: Path, text: str, encoding: str = "utf-8") -> None:
        sync_file = getattr(self._write_sync_flags, "sync_file", True)
        sync_parent = getattr(self._write_sync_flags, "sync_parent", True)
        for attempt in range(5):
            try:
                if is_history_path(path):
                    with file_mutation_locks([path]):
                        atomic_write_text(
                            path,
                            text,
                            encoding=encoding,
                            sync_file=sync_file,
                            sync_parent=sync_parent,
                            preserve_line_endings=False,
                        )
                        compressed_history_path(path).unlink(missing_ok=True)
                else:
                    atomic_write_text(
                        path,
                        text,
                        encoding=encoding,
                        sync_file=sync_file,
                        sync_parent=sync_parent,
                        preserve_line_endings=False,
                    )
                return
            except (IOError, PermissionError) as e:
                if attempt == 4:
                    logger.error("Failed to write text to %s after 5 attempts: %s", path, e)
                    raise e
                time.sleep(0.05 * (attempt + 1))

    def _safe_read_text(self, path: Path, encoding: str = "utf-8") -> str:
        import time
        for attempt in range(5):
            try:
                return read_history_bytes(path).decode(encoding) if is_history_path(path) else path.read_text(encoding=encoding)
            except HistoryCompressionError:
                raise
            except (IOError, PermissionError) as e:
                if attempt == 4:
                    logger.error("Failed to read text from %s after 5 attempts: %s", path, e)
                    raise e
                time.sleep(0.05 * (attempt + 1))
        return ""

    def _read_store_revision_unlocked(self) -> int:
        if not self._store_revision_path.exists():
            return 0
        try:
            raw = self._safe_read_text(self._store_revision_path, encoding="utf-8").strip()
        except FileNotFoundError:
            return 0
        except OSError as exc:
            raise RuntimeError("Failed to read conversation store revision") from exc
        try:
            revision = int(raw or 0)
        except ValueError as exc:
            raise ValueError(f"Conversation store revision is malformed: {raw!r}") from exc
        if revision < 0 or revision > 9_007_199_254_740_991:
            raise ValueError(f"Conversation store revision is malformed: {raw!r}")
        return revision

    def _read_store_instance_id(self) -> str:
        raw = self._store_instance_path.read_text(encoding="utf-8").strip().lower()
        if re.fullmatch(r"[0-9a-f]{32}", raw):
            return raw
        raise ValueError(f"Conversation store instance id is malformed: {raw!r}")

    def _read_or_create_store_instance_id_unlocked(self) -> str:
        try:
            return self._read_store_instance_id()
        except FileNotFoundError:
            instance_id = uuid.uuid4().hex
            self._safe_write_text(self._store_instance_path, f"{instance_id}\n", encoding="utf-8")
            return instance_id

    def _advance_store_revision_unlocked(self, *, sync_file: bool = True, sync_parent: bool = True) -> int:
        with self._store_lock():
            revision = self._read_store_revision_unlocked() + 1
            with self._write_options(sync_file=sync_file, sync_parent=sync_parent):
                self._safe_write_text(
                    self._store_revision_path,
                    f"{revision}\n",
                    encoding="utf-8",
                )
            return revision

    def _load_record_for_mutation(
        self, conversation_id: str, *, copy_history: bool = True,
    ) -> ConversationRecord | None:
        cached = self._record_cache.get(conversation_id)
        if (
            cached is not None
            and self._record_cache_stamps.get(conversation_id)
            == self._record_disk_stamp(conversation_id)
        ):
            if copy_history:
                return copy.deepcopy(cached)
            record = copy.copy(cached)
            record.transcript = cached.transcript.copy()
            return record
        loaded = self._load_record(conversation_id)
        return copy.deepcopy(loaded) if loaded is not None else None

    def get_projection_context(self, conversation_id: str) -> tuple[int, dict[str, Any]] | None:
        """Read the owned context as an immutable delta base; callers never mutate it."""
        with self._store_lock(conversation_id):
            cached = self._record_cache.get(conversation_id)
            if cached is None or self._record_cache_stamps.get(conversation_id) != self._record_disk_stamp(conversation_id):
                cached = self._load_record(conversation_id)
                if cached is None:
                    return None
                self._cache_record(cached, copy_record=False)
            return cached.revision, cached.context_snapshot

    def get_execution_context(self, conversation_id: str, *, transcript_ids: tuple[str, ...] = (), prepare_resume: bool = False) -> ConversationRecord | None:
        """Capture run metadata and an immutable model snapshot without UI history.

        The run deserializer owns its resulting messages. It reads this
        repository-owned snapshot and must never mutate its nested values.
        Explicit resume preparation also restores the retained Plan file.
        """
        with self._store_lock(conversation_id):
            cached = self._record_cache.get(conversation_id)
            if cached is None or self._record_cache_stamps.get(conversation_id) != self._record_disk_stamp(conversation_id):
                cached = self._load_record(conversation_id)
                if cached is None:
                    return None
                self._cache_record(cached, copy_record=False)
            if prepare_resume:
                from backend.agent.plans import PLAN_FILE_REFERENCE_KEY, PLAN_RECOVERY_STATUS_KEY, PLAN_SLUG_KEY

                if any(key in cached.context_snapshot for key in (PLAN_SLUG_KEY, PLAN_FILE_REFERENCE_KEY, PLAN_RECOVERY_STATUS_KEY)):
                    cached = self.get_conversation_for_resume(conversation_id)
            record = ConversationRecord.from_dict(cached.to_meta_dict())
            record.read_state = copy.deepcopy(cached.read_state)
            record.last_published_turn = cached.last_published_turn
            record.context_snapshot = cached.context_snapshot
            if transcript_ids:
                selected = set(transcript_ids)
                record.transcript = [copy.deepcopy(item) for item in cached.transcript if item.get("id") in selected]
            return record

    def _load_record(self, conversation_id: str) -> ConversationRecord | None:
        live = self._ephemeral_records.get(conversation_id)
        if live is not None:
            return copy.deepcopy(live)
        if self._manifest_path_for(conversation_id).exists():
            return self._load_committed_record(conversation_id)
        return self._load_legacy_record(conversation_id)

    def _read_committed_generation(
        self, conversation_id: str, manifest: dict[str, Any], index: int,
        *, log_errors: bool = True,
    ) -> ConversationRecord:
        """Read the exact checkpoint and overlays used by both recovery and CAS."""
        generation = self._manifest_generations(manifest)[index]
        record = self._read_generation(conversation_id, generation, log_errors=log_errors)
        metadata = manifest.get("metadata" if index == 0 else "previous_metadata")
        if isinstance(metadata, dict):
            record = ConversationRecord.from_dict({
                **metadata,
                "transcript": record.transcript,
                "context_snapshot": record.context_snapshot,
            })
        projection = self._load_partial_projection(conversation_id, manifest, previous=index > 0)
        if projection:
            record.context_snapshot = apply_context_snapshot_delta(record.context_snapshot, projection["context_delta"])
            if projection.get("assistant_message") is not None:
                projection = {**projection, "assistant_message": project_public_transcript_message(projection["assistant_message"])}
            record.transcript = apply_transcript_projection(record.transcript, projection)
            record.message_count = len(record.transcript)
        bind_read_receipt(record, manifest.get("read_receipt"))
        return record

    def _load_committed_record(self, conversation_id: str) -> ConversationRecord | None:
        # A reader can race two rapid commits without taking the writer lock.
        # Re-reading the atomic manifest once lets it move to the newly
        # published generation if the older one was cleaned up meanwhile.
        generation_errors: list[str] = []
        for attempt in range(2):
            manifest = self._read_manifest(conversation_id, log_errors=attempt > 0)
            if manifest is None:
                return None
            if self._manifest_is_deleted(manifest):
                return None
            for index, generation in enumerate(self._manifest_generations(manifest)):
                try:
                    record = self._read_committed_generation(
                        conversation_id, manifest, index, log_errors=attempt > 0,
                    )
                except RolloutLineageError:
                    raise
                except (ConversationStorageCorruptError, ValueError, TypeError, KeyError) as exc:
                    generation_errors.append(str(exc))
                    continue
                if index > 0:
                    logger.warning(
                        "Conversation %s recovered from previous generation %s",
                        conversation_id,
                        generation,
                    )
                return record
        detail = "; ".join(dict.fromkeys(generation_errors))
        logger.error(
            "No committed generation could be loaded for conversation %s: %s",
            conversation_id,
            detail or "no readable generation",
        )
        raise ConversationStorageCorruptError(
            f"Conversation '{conversation_id}' has no readable committed generation"
            + (f": {detail}" if detail else "")
        )

    def _load_legacy_record(
        self,
        conversation_id: str,
        *,
        log_errors: bool = True,
    ) -> ConversationRecord | None:
        meta_path = self._meta_path_for(conversation_id)
        if meta_path.exists():
            try:
                meta_payload = json.loads(self._safe_read_text(meta_path, encoding="utf-8"))
                if not isinstance(meta_payload, dict):
                    raise ValueError("legacy meta must be an object")
                transcript_path = self._transcript_path_for(conversation_id)
                snapshot_path = self._snapshot_path_for(conversation_id)
                transcript = self._read_transcript_path(
                    transcript_path,
                    strict=history_exists(transcript_path),
                )
                snapshot = self._read_snapshot_path(
                    snapshot_path,
                    strict=history_exists(snapshot_path),
                )

                if not transcript and snapshot.get("history"):
                    logger.warning(
                        "Transcript for %s is empty but snapshot contains history; using the snapshot fallback.",
                        conversation_id,
                    )
                    reconstructed: list[dict[str, Any]] = []
                    for idx, msg in enumerate(snapshot["history"]):
                        if str(msg.get("content_kind") or "").startswith("realtime_conversation."):
                            continue
                        if msg.get("role") == "assistant" and msg.get("content_kind") == "agent_message_board.notification":
                            continue
                        role = msg.get("role", "user")
                        rec_msg: dict[str, Any] = {
                            "id": f"restored_{role}_{idx}_{uuid.uuid4().hex[:6]}",
                            "role": role,
                            "content": msg.get("content", ""),
                            "timestamp": meta_payload.get("updated_at") or utc_now_iso(),
                        }
                        for key in ("tool_calls", "name", "tool_call_id"):
                            if msg.get(key):
                                rec_msg[key] = msg[key]
                        if role == "assistant" and msg.get("answer_source"):
                            rec_msg["blocks"] = [{"type": "text", "content": msg.get("content", ""), "source": msg["answer_source"]}]
                        reconstructed.append(rec_msg)
                    transcript = reconstructed

                return ConversationRecord.from_dict(
                    {
                        **meta_payload,
                        "transcript": _normalize_loaded_transcript(transcript),
                        "context_snapshot": snapshot,
                    }
                )
            except Exception as exc:
                if log_errors:
                    logger.error("Failed to load split conversation %s: %s", conversation_id, exc)
                raise ConversationStorageCorruptError(
                    f"Conversation '{conversation_id}' legacy split record is corrupt: {exc}"
                ) from exc

        legacy_path = self._legacy_path_for(conversation_id)
        if not legacy_path.exists():
            return None
        try:
            payload = json.loads(self._safe_read_text(legacy_path, encoding="utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("legacy conversation must be an object")
            payload["transcript"] = _normalize_loaded_transcript(
                list(payload.get("transcript") or [])
            )
            return ConversationRecord.from_dict(payload)
        except Exception as exc:
            if log_errors:
                logger.error("Failed to load legacy record for %s: %s", conversation_id, exc)
            raise ConversationStorageCorruptError(
                f"Conversation '{conversation_id}' legacy record is corrupt: {exc}"
            ) from exc

    def _load_summary(self, conversation_id: str, *, disk_stamp=None) -> ConversationSummary | None:
        has_manifest = disk_stamp[0] != (-1, -1) if disk_stamp is not None else self._manifest_path_for(conversation_id).exists()
        if has_manifest:
            manifest = self._read_manifest(conversation_id)
            if self._manifest_is_deleted(manifest):
                return None
            record = self._record_cache.get(conversation_id)
            if (record is not None and record.revision < self._manifest_revision(manifest)
                    and self._record_cache_stamps[conversation_id][0] == self._manifest_cache[conversation_id][0]
                    and self._record_cache_stamps.get(conversation_id) == self._record_disk_stamp(conversation_id)):
                # History already recovered a readable committed generation.
                # Keep cold inventory and direct summary reads on that version;
                # healthy metadata reads still never scan the history files.
                return record.to_summary()
            metadata = manifest.get("metadata")
            if metadata is None:
                metadata = self._read_generation_metadata(conversation_id, manifest["current_generation"])
            summary = ConversationSummary.from_dict(metadata)
            receipt = manifest.get("read_receipt")
            if receipt is not None:
                summary.read_state = copy.deepcopy(receipt["readState"])
                summary.has_unread_turn = summary.read_state["firstUnread"] is not None
            return summary
        meta_path = self._meta_path_for(conversation_id)
        has_metadata = disk_stamp[1] != (-1, -1) if disk_stamp is not None else meta_path.exists()
        if has_metadata:
            try:
                payload = json.loads(self._safe_read_text(meta_path, encoding="utf-8"))
                return ConversationSummary.from_dict(payload)
            except Exception as e:
                logger.error("Failed to load summary for %s: %s", conversation_id, e)
                raise ConversationStorageCorruptError(
                    f"Conversation summary for '{conversation_id}' is corrupt: {e}"
                ) from e

        legacy_path = self._legacy_path_for(conversation_id)
        if disk_stamp is None and not legacy_path.exists():
            return None
        try:
            payload = json.loads(self._safe_read_text(legacy_path, encoding="utf-8"))
            # Legacy files include the transcript and private checkpoint in
            # one JSON document. The directory projects metadata directly;
            # transcript hydration/normalization belongs to an actual open.
            payload["message_count"] = int(payload.get("message_count") or len(payload.get("transcript") or []))
            return ConversationSummary.from_dict(payload)
        except (OSError, ValueError, TypeError, KeyError) as error:
            raise ConversationStorageCorruptError(
                f"Conversation summary for '{conversation_id}' is corrupt: {error}"
            ) from error

    def _read_transcript(self, conversation_id: str) -> list[dict[str, Any]]:
        return self._read_transcript_path(
            self._transcript_path_for(conversation_id),
            strict=False,
        )

    def _read_transcript_path(
        self,
        path: Path,
        *,
        strict: bool,
    ) -> list[dict[str, Any]]:
        if not history_exists(path):
            if strict:
                raise FileNotFoundError(path)
            return []
        transcript: list[dict[str, Any]] = []
        try:
            content = self._safe_read_text(path, encoding="utf-8")
        except Exception:
            if strict:
                raise
            logger.error("Failed to read transcript %s", path, exc_info=True)
            return []
        for line_number, line in enumerate(content.splitlines(), start=1):
            stripped = line.strip()
            if not stripped:
                continue
            try:
                message = json.loads(stripped)
                transcript.append(message)
            except (json.JSONDecodeError, TypeError) as exc:
                if strict:
                    raise ValueError(f"malformed transcript line {line_number}") from exc
                logger.warning(
                    "Skipping malformed transcript line %d in %s: %s",
                    line_number,
                    path,
                    exc,
                )
        return transcript

    def _read_snapshot(self, conversation_id: str) -> dict[str, Any]:
        return self._read_snapshot_path(
            self._snapshot_path_for(conversation_id),
            strict=False,
        )

    def _read_snapshot_path(self, path: Path, *, strict: bool) -> dict[str, Any]:
        if not history_exists(path):
            if strict:
                raise FileNotFoundError(path)
            return {}
        try:
            content = self._safe_read_text(path, encoding="utf-8")
            payload = json.loads(content)
            if not isinstance(payload, dict):
                raise ValueError("snapshot must be an object")
            return dict(payload)
        except Exception:
            if strict:
                raise
            logger.error("Failed to read snapshot %s", path, exc_info=True)
            return {}

    def _safe_id(self, conversation_id: str) -> str:
        """Validate conversation_id to prevent path traversal.

        Enforce the same strict allowlist that create_conversation uses
        (_CONVERSATION_ID_PATTERN) on every read/delete/switch path. The prior
        blocklist (only ../\\\x00) permitted ':' , which on Windows lets a
        client-supplied id like 'x:evil' resolve to a drive-relative path
        outside the data directory (arbitrary file delete/overwrite) or write
        an NTFS alternate data stream.
        """
        cid = str(conversation_id or "").strip()
        if not cid or not _CONVERSATION_ID_PATTERN.fullmatch(cid):
            raise ValueError(f"Invalid conversation ID: {cid!r}")
        return cid

    def _meta_path_for(self, conversation_id: str) -> Path:
        return self._base_dir / f"{self._safe_id(conversation_id)}.meta.json"

    def transcript_path(self, conversation_id: str) -> Path:
        """Return the durable rollout path used by memory provenance."""

        manifest = self._read_manifest(conversation_id, log_errors=False)
        if manifest is not None:
            generation = int(manifest.get("current_generation") or 0)
            if generation > 0:
                logical = self._generation_paths(conversation_id, generation)[1]
                return physical_history_path(logical) if history_exists(logical) else logical
        logical = self._transcript_path_for(conversation_id)
        return physical_history_path(logical) if history_exists(logical) else logical

    def _transcript_path_for(self, conversation_id: str) -> Path:
        return self._base_dir / f"{self._safe_id(conversation_id)}.transcript.jsonl"

    def _snapshot_path_for(self, conversation_id: str) -> Path:
        return self._base_dir / f"{self._safe_id(conversation_id)}.snapshot.json"

    def _legacy_path_for(self, conversation_id: str) -> Path:
        return self._base_dir / f"{self._safe_id(conversation_id)}.json"

    def _partial_projection_path(self, conversation_id: str, generation: int) -> Path:
        return self._base_dir / f"{self._safe_id(conversation_id)}.g{generation}.projection.jsonl"

    def _cache_partial_projection(
        self, conversation_id: str, pointer: dict[str, int], projection: dict[str, Any],
    ) -> None:
        """Retain state owned by the projection decoder, never caller payloads."""
        stat = history_stat(self._partial_projection_path(conversation_id, pointer["generation"]))
        with self._process_lock:
            self._partial_projection_cache[conversation_id] = (
                pointer["generation"], pointer["bytes"], (stat.st_mtime_ns, stat.st_size), projection,
            )
            self._partial_projection_cache.move_to_end(conversation_id)
            while len(self._partial_projection_cache) > self._MAX_RECORD_CACHE:
                self._partial_projection_cache.popitem(last=False)

    def _load_partial_projection(
        self, conversation_id: str, manifest: dict[str, Any], *, previous: bool = False,
    ) -> dict[str, Any]:
        pointer = manifest.get("previous_projection_log" if previous else "projection_log")
        if pointer is None:
            return manifest.get("previous_projection" if previous else "partial_projection") or {}
        path = self._partial_projection_path(conversation_id, pointer["generation"])
        try:
            stat = history_stat(path)
            cached = self._partial_projection_cache.get(conversation_id)
            if cached is not None and cached[:3] == (
                pointer["generation"], pointer["bytes"], (stat.st_mtime_ns, stat.st_size),
            ):
                return cached[3]
            projection = read_projection(path, committed_bytes=pointer["bytes"], revision=pointer["revision"])
            if not isinstance(projection.get("context_delta"), dict):
                raise ValueError("Projection context delta must be an object")
            if "transcript" in projection:
                checkpoint = self._read_generation_metadata(conversation_id, pointer["generation"])
                _, updates = overlay_rows(checkpoint["transcript_index"], projection)
                projection = {**projection, "transcript": {**projection["transcript"], "updates": {
                    str(position): _normalize_loaded_transcript([message], index_offset=position)[0]
                    for position, message in updates.items()
                }}}
            self._cache_partial_projection(conversation_id, pointer, projection)
            return projection
        except (OSError, UnicodeDecodeError, ValueError, TypeError, KeyError, IndexError, AttributeError) as exc:
            raise ConversationStorageCorruptError(
                f"Conversation projection for '{conversation_id}' is corrupt: {exc}"
            ) from exc

    def _manifest_path_for(self, conversation_id: str) -> Path:
        return self._base_dir / f"{self._safe_id(conversation_id)}.manifest.json"

    def _generation_paths(
        self,
        conversation_id: str,
        generation: int,
    ) -> tuple[Path, Path, Path]:
        if isinstance(generation, bool) or int(generation) <= 0:
            raise ValueError(f"Invalid conversation generation: {generation!r}")
        prefix = self._base_dir / f"{self._safe_id(conversation_id)}.g{int(generation)}"
        return (
            Path(f"{prefix}.meta.json"),
            Path(f"{prefix}.transcript.jsonl"),
            Path(f"{prefix}.snapshot.json"),
        )

    def _ensure_summary_index_loaded(self) -> None:
        disk_stamps = self._discover_summary_stamps()
        discovered_ids = set(disk_stamps)
        for conversation_id in set(self._summary_index) - discovered_ids:
            self._summary_index.pop(conversation_id, None)
            self._summary_index_stamps.pop(conversation_id, None)
        pending = []
        for conversation_id in discovered_ids:
            stamp = disk_stamps[conversation_id]
            if len(self._summary_index_stamps.get(conversation_id, ())) == 2:
                # Older manifests keep summary metadata in a generation file.
                stamp = self._summary_disk_stamp(conversation_id)
            if conversation_id not in self._summary_index or self._summary_index_stamps.get(conversation_id) != stamp:
                pending.append((conversation_id, stamp))

        def read(item):
            conversation_id, stamp = item
            try:
                return conversation_id, stamp, self._load_summary(conversation_id, disk_stamp=stamp)
            except ConversationStorageCorruptError as exc:
                logger.warning("Skipping corrupt conversation %s while building summary index: %s", conversation_id, exc)
                return conversation_id, stamp, None

        def publish(results):
            for conversation_id, stamp, summary in results:
                if summary is not None:
                    manifest = self._manifest_cache.get(conversation_id)
                    if manifest is not None and manifest[1].get("metadata") is None:
                        stamp = self._summary_disk_stamp(conversation_id)
                    self._summary_index[summary.id] = summary
                    self._summary_index_stamps[conversation_id] = stamp
                else:
                    self._summary_index.pop(conversation_id, None)
                    self._summary_index_stamps.pop(conversation_id, None)

        # Old generation metadata uses the repository's reentrant cache lock;
        # resolve those manifests on their owning thread before parallel IO.
        publish(map(read, (item for item in pending if item[1][0] != (-1, -1))))
        pending = [item for item in pending if item[1][0] == (-1, -1)]
        if len(pending) < 128:
            publish(map(read, pending))
        else:
            # Independent legacy reads overlap Windows filesystem latency. Keep
            # outstanding work bounded; only this owner publishes the index.
            with ThreadPoolExecutor(max_workers=8, thread_name_prefix="conversation-summary") as executor:
                for offset in range(0, len(pending), 256):
                    publish(executor.map(read, pending[offset:offset + 256]))

    def _discover_summary_stamps(self) -> dict[str, tuple[tuple[int, int], ...]]:
        """Use one directory inventory for discovery and summary freshness."""
        files: dict[str, dict[str, tuple[int, int]]] = {}
        with os.scandir(self._base_dir) as entries:
            for entry in entries:
                name = entry.name
                if not name.endswith(".json") or name.endswith(".snapshot.json") or re.search(r"\.g\d+\.", name):
                    continue
                suffix = next((suffix for suffix in (".manifest.json", ".meta.json") if name.endswith(suffix)), ".json")
                conversation_id = name[:-len(suffix)]
                if _CONVERSATION_ID_PATTERN.fullmatch(conversation_id):
                    stat = entry.stat()
                    files.setdefault(conversation_id, {})[suffix] = (stat.st_mtime_ns, stat.st_size)
        stamps = {}
        for conversation_id, versions in files.items():
            if ".manifest.json" in versions:
                stamps[conversation_id] = (versions[".manifest.json"],)
            else:
                stamps[conversation_id] = ((-1, -1), versions.get(".meta.json", (-1, -1)), versions.get(".json", (-1, -1)))
        return stamps


def _normalize_loaded_transcript(
    transcript: list[dict[str, Any]],
    *,
    index_offset: int = 0,
) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    for message in transcript:
        blocks = message.get("blocks")
        if str(message.get("role") or "") != "assistant" or not isinstance(blocks, list):
            normalized.append(message)
            continue
        visible_blocks = [
            block
            for block in blocks
            if not _is_legacy_raw_provider_reasoning_block(block)
        ]
        next_message = dict(message) if len(visible_blocks) != len(blocks) else message
        if next_message is not message:
            # Raw provider reasoning is a live-only surface. Older MiniCode
            # transcripts persisted it in the public block list, so remove it
            # on load while retaining durable reasoning summaries.
            next_message["blocks"] = visible_blocks
        typed_text_blocks = [
            block
            for block in visible_blocks
            if isinstance(block, dict)
            and block.get("type") == "text"
            and any(
                key in block
                for key in ("itemId", "item_id", "source", "status", "isStreaming")
            )
        ]
        if not typed_text_blocks:
            # Pre-item transcripts can contain {type: text, content: ...} only.
            # Their phase is genuinely unknown, so retain the legacy top-level
            # answer exactly as Codex retains completion semantics for phase=None.
            normalized.append(next_message)
            continue
        # Structured blocks are authoritative, matching the live turn and
        # frontend hydration contracts. Rebuild only the derived answer field;
        # reasoning, commentary, tools, and the authored block text stay intact.
        if next_message is message:
            next_message = dict(message)
        next_message["content"] = content_from_blocks(
            [block for block in visible_blocks if isinstance(block, dict)]
        )
        normalized.append(next_message)
    # Legacy generations may predate the public transcript boundary. Project
    # on every load so hydration/export cannot re-expose raw provider frames,
    # credentials, runtime ownership fences, or arbitrary extension metadata.
    projected = project_public_transcript(normalized)
    for index, message in enumerate(projected, start=index_offset):
        if not message["id"]:
            message["id"] = f"legacy-message-{index}"
    return projected


def _is_legacy_raw_provider_reasoning_block(block: Any) -> bool:
    """Hide raw provider reasoning persisted by pre-alignment builds."""

    if not isinstance(block, dict) or str(block.get("type") or "") != "thinking":
        return False
    if bool(block.get("is_raw_provider_reasoning") or block.get("isRawProviderReasoning")):
        return True
    visibility = str(block.get("visibility") or "").strip().lower()
    if visibility in {"hidden", "internal", "redacted", "debug"}:
        return True
    # The camelCase variant only exists to catch raw reasoning persisted by
    # pre-alignment builds, whose block casing predates this repo's history;
    # drop it once the oldest supported persisted format is snake_case-only.
    reasoning_type = str(
        block.get("provider_reasoning_type")
        or block.get("providerReasoningType")
        or ""
    ).strip().lower()
    if reasoning_type == "reasoning_summary_text":
        return False
    if reasoning_type in {
        "reasoning_text",
        "reasoning_content",
        "raw_reasoning",
        "raw_provider_reasoning",
        "thinking",
        "thinking_delta",
    }:
        return True
    source = str(block.get("source") or "").strip().lower()
    return source in {"provider", "reasoning"}


_TITLE_MARKDOWN_PARSER = MarkdownIt("commonmark").enable("strikethrough")


def _markdown_to_plain_title_text(content: str) -> str:
    parts: list[str] = []

    def _walk(tokens: list[Any]) -> None:
        for token in tokens:
            token_type = token.type
            if token.children:
                _walk(token.children)
            elif token_type in ("text", "code_inline", "html_inline", "html_block"):
                parts.append(token.content)
            elif token_type in ("fence", "code_block"):
                parts.append(token.content)
                parts.append(" ")
            elif token_type in (
                "softbreak",
                "hardbreak",
                "paragraph_close",
                "heading_close",
                "list_item_close",
                "blockquote_close",
            ):
                parts.append(" ")

    _walk(_TITLE_MARKDOWN_PARSER.parse(content))
    return " ".join("".join(parts).strip().split())


def _derive_title(content: str, *, message_format: str | None = None) -> str:
    source = _markdown_to_plain_title_text(content) if message_format == "markdown" else content
    cleaned = " ".join(source.strip().split())
    if not cleaned:
        return "New chat"
    return cleaned[:48]
