"""Local disk usage and reviewable, complete conversation trees."""
from __future__ import annotations

from datetime import UTC, datetime, timedelta
from contextlib import nullcontext
import errno
import hashlib
import json
import os
from pathlib import Path
import stat
import time
from typing import Any

from backend.agent.runtime import SWARM_DIR, default_runtime_if_initialized
from backend.agent.swarm_store import FileSwarmStore
from backend.agent.checkpoint import validate_storage_id
from backend.checkpoint.store import checkpoint_owner_key
from backend import config as _backend_config
from backend.atomic_io import file_mutation_locks

# Compatibility seams for tests that monkeypatch module-level DATA_ROOT / STATE_ROOT.
# Leave unset (None) so production and config-isolated callers always resolve
# backend.config.DATA_ROOT / STATE_ROOT dynamically instead of freezing at import time.
DATA_ROOT: Path | None = None
STATE_ROOT: Path | None = None


def _data_root() -> Path:
    if DATA_ROOT is not None:
        return Path(DATA_ROOT)
    return Path(_backend_config.DATA_ROOT)


def _state_root() -> Path:
    if STATE_ROOT is not None:
        return Path(STATE_ROOT)
    return Path(_backend_config.STATE_ROOT)
from backend.conversations.compression import (
    compressed_history_path, is_history_path, is_history_temporary, plain_history_path,
)
from backend.services.file_disk_usage import file_disk_bytes

_WORKSPACE_DISK_WALK_MAX_ENTRIES = 100_000
_WORKSPACE_DISK_WALK_DEADLINE_SECONDS = 2.0
_WORKSPACE_PRUNE_DIRS = frozenset({
    ".git",
    "node_modules",
    "target",
    "__pycache__",
    ".venv",
    "venv",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".cache",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
})


def storage_records() -> FileSwarmStore:
    runtime = default_runtime_if_initialized()
    return FileSwarmStore(runtime.swarm_store_path.parent if runtime is not None else SWARM_DIR)


def disk_usage(root: Path | None = None, *, repository=None, worktree_paths=(), visualization_paths=(),
        records: FileSwarmStore | None = None, workspace_root: str | Path | None = None) -> dict[str, Any]:
    effective_root = Path(root) if root is not None else _data_root()
    sizes = dict.fromkeys(("chats", "archived", "subagents", "unclassified", "worktrees", "visualizations", "other"), 0)
    incomplete_flags: list[bool] = []
    conversations = repository.list_conversations(include_attached=True) if repository is not None else []
    conversations_by_id = {conversation.id: conversation for conversation in conversations}
    journal_categories = {}
    if records is not None:
        for conversation in conversations:
            scope = records.conversation_agent_ids(conversation.id)
            journal_categories.update((identity, "archived" if conversation.archived else "chats") for identity in scope["run_ids"])
            journal_categories.update((identity, "subagents") for identity in scope["subagent_ids"])
    for entry in sorted(effective_root.iterdir()):
        if _is_link(entry):
            continue
        if entry.name == "conversations" and entry.is_dir():
            history_seen: set[Path] = set()
            for file in entry.iterdir():
                if file.name == ".visualization-state":
                    if not _is_link(file):
                        sizes["other"] += _disk_bytes(file)
                    continue
                if is_history_temporary(file):
                    continue
                logical = plain_history_path(file) if is_history_path(file) else file
                if is_history_path(logical):
                    if logical in history_seen:
                        continue
                    history_seen.add(logical)
                    owner = conversations_by_id.get(logical.name.partition(".")[0])
                    category = "archived" if owner is not None and owner.archived else "chats" if owner is not None else "unclassified"
                    # Publication uses this same existing file lock. Resolve
                    # representations after acquiring it: scandir may have
                    # observed plain just before a .zst publication completed.
                    with file_mutation_locks([logical]):
                        sizes[category] += sum(_disk_bytes(actual) for actual in (logical, compressed_history_path(logical))
                            if actual.exists() and not _is_link(actual))
                    continue
                if _is_link(file):
                    continue
                owner = conversations_by_id.get(file.name.partition(".")[0])
                category = "archived" if owner is not None and owner.archived else "chats" if owner is not None else "unclassified"
                sizes[category] += _disk_bytes(file)
        elif entry.name == "sidechains" and entry.is_dir():
            for journal in entry.iterdir():
                if not _is_link(journal):
                    sizes[journal_categories.get(journal.name, "other")] += _disk_bytes(journal)
        elif entry.name == "checkpoints" and entry.is_dir() and conversations_by_id:
            _accumulate_checkpoints_disk_usage(entry, conversations_by_id, sizes)
        elif entry.name == "attachments" and entry.is_dir() and conversations_by_id:
            _accumulate_attachments_disk_usage(entry, conversations_by_id, sizes)
        elif entry.name == "artifacts" and entry.is_dir() and conversations_by_id:
            _accumulate_artifacts_disk_usage(entry, conversations_by_id, sizes)
        else:
            category = entry.name if entry.name in {"worktrees", "visualizations"} else "other"
            sizes[category] += _disk_bytes(entry)
    root_bytes = sum(sizes.values())
    for path in worktree_paths:
        worktree = Path(path)
        if not worktree.is_relative_to(effective_root) and not _is_link(worktree):
            sizes["worktrees"] += _disk_bytes(worktree, incomplete_out=incomplete_flags)
    seen = []
    for visualization in sorted(set(map(Path, visualization_paths)), key=lambda path: len(path.parts)):
        if visualization.is_relative_to(effective_root) or any(visualization.is_relative_to(parent) for parent in seen):
            continue
        if not _is_link(visualization):
            sizes["visualizations"] += _disk_bytes(visualization, incomplete_out=incomplete_flags)
            seen.append(visualization)
    resolved_workspace: str | None = None
    workspace_bytes: int | None = None
    if workspace_root is not None and str(workspace_root).strip():
        raw_workspace = Path(workspace_root).expanduser()
        if not _is_link(raw_workspace):
            candidate_workspace = raw_workspace.resolve()
            if candidate_workspace.is_dir():
                resolved_workspace = str(candidate_workspace)
                workspace_bytes = _disk_bytes(
                    candidate_workspace,
                    max_entries=_WORKSPACE_DISK_WALK_MAX_ENTRIES,
                    deadline_seconds=_WORKSPACE_DISK_WALK_DEADLINE_SECONDS,
                    prune_dirs=_WORKSPACE_PRUNE_DIRS,
                    incomplete_out=incomplete_flags,
                )
    categories = [{"name": name, "bytes": size} for name, size in sizes.items()]
    payload: dict[str, Any] = {
        "path": str(effective_root),
        "root_bytes": root_bytes,
        "total_bytes": sum(item["bytes"] for item in categories),
        "workspace_root": resolved_workspace,
        "categories": categories,
        "incomplete": bool(incomplete_flags),
        "cleanup_supported": bool(effective_root.exists() and os.access(effective_root, os.W_OK)),
    }
    if workspace_bytes is not None:
        payload["workspace_bytes"] = workspace_bytes
    return payload


def app_disk_usage(workspace_root: str | Path | None = None) -> dict[str, Any]:
    from backend.conversations.repository import ConversationRepository
    from backend.services.worktree_settings_service import list_managed_worktrees
    from backend.workspace.state import get_explicit_active_workspace_root
    repository = ConversationRepository()
    from backend.workspace.executor_paths import ExecutorPath

    target_workspace: Path | None = None
    if workspace_root is not None and str(workspace_root).strip():
        raw_candidate = Path(workspace_root).expanduser()
        if not _is_link(raw_candidate):
            candidate = raw_candidate.resolve()
            if candidate.is_dir():
                target_workspace = candidate
    else:
        active = get_explicit_active_workspace_root()
        if active is not None and active.is_dir():
            target_workspace = active

    visualization_paths = [_state_root() / "visualizations"]
    for conversation in repository.list_conversations(include_attached=True):
        if not conversation.visualization_directory_uri:
            continue
        try:
            local_path = ExecutorPath.parse(conversation.visualization_directory_uri).to_local_path()
        except ValueError:
            continue
        visualization_paths.append(local_path)
    with storage_records() as records:
        return disk_usage(root=_data_root(), repository=repository, records=records,
            worktree_paths=[record["path"] for record in list_managed_worktrees(repository=repository)],
            visualization_paths=visualization_paths,
            workspace_root=target_workspace)


def _disk_bytes(
    path: Path,
    *,
    max_entries: int | None = None,
    deadline_seconds: float | None = None,
    prune_dirs: frozenset[str] | set[str] | None = None,
    incomplete_out: list[bool] | None = None,
) -> int:
    if _is_link(path):
        return 0
    if path.is_file():
        try:
            return file_disk_bytes(path)
        except PermissionError:
            if incomplete_out is not None:
                incomplete_out.append(True)
            return 0
        except FileNotFoundError:
            return 0
    size = 0
    seen_entries = 0
    deadline = (
        time.monotonic() + float(deadline_seconds)
        if deadline_seconds is not None and deadline_seconds > 0
        else None
    )

    def walk_error(error):
        if error.errno in {errno.EACCES, errno.EPERM}:
            if incomplete_out is not None:
                incomplete_out.append(True)
            return
        if error.errno != errno.ENOENT:
            raise error

    for current, directories, files in os.walk(path, followlinks=False, onerror=walk_error):
        if deadline is not None and time.monotonic() >= deadline:
            if incomplete_out is not None:
                incomplete_out.append(True)
            break
        directories[:] = [
            name
            for name in directories
            if (prune_dirs is None or name not in prune_dirs)
            and not _is_link(Path(current, name))
        ]
        for name in files:
            if max_entries is not None and seen_entries >= max_entries:
                if incomplete_out is not None:
                    incomplete_out.append(True)
                return size
            if deadline is not None and (seen_entries & 255) == 0 and time.monotonic() >= deadline:
                if incomplete_out is not None:
                    incomplete_out.append(True)
                return size
            seen_entries += 1
            file = Path(current, name)
            if not _is_link(file):
                try:
                    size += file_disk_bytes(file)
                except PermissionError:
                    if incomplete_out is not None:
                        incomplete_out.append(True)
                    continue
                except FileNotFoundError:
                    continue
    return size


def _extract_owner_conversation_ids(payload: Any) -> set[str]:
    if not isinstance(payload, dict):
        return set()
    owners: set[str] = set()
    raw_scopes = payload.get("owner_scopes")
    if isinstance(raw_scopes, list):
        for scope in raw_scopes:
            if isinstance(scope, dict):
                cid = str(scope.get("conversation_id") or "").strip()
                if cid:
                    owners.add(cid)
    raw_cids = payload.get("conversation_ids")
    if isinstance(raw_cids, list):
        for item in raw_cids:
            cid = str(item or "").strip()
            if cid:
                owners.add(cid)
    single = str(payload.get("conversation_id") or "").strip()
    if single:
        owners.add(single)
    return owners


def _category_for_owners(owners: set[str], conversations_by_id: dict[str, Any]) -> str:
    matched = [conversations_by_id[cid] for cid in owners if cid in conversations_by_id]
    if not matched:
        return "other"
    if all(bool(getattr(conv, "archived", False)) for conv in matched):
        return "archived"
    return "chats"


def _accumulate_checkpoints_disk_usage(
    checkpoints_dir: Path,
    conversations_by_id: dict[str, Any],
    sizes: dict[str, int],
) -> None:
    blobs_dir = checkpoints_dir / "blobs"
    accounted_blobs: set[str] = set()
    record_paths: list[Path] = []
    records_root = checkpoints_dir / "records"
    if records_root.is_dir() and not _is_link(records_root):
        for owner_dir in records_root.iterdir():
            if owner_dir.is_dir() and not _is_link(owner_dir):
                record_paths.extend(p for p in owner_dir.glob("*.json") if not _is_link(p))
            elif owner_dir.is_file() and not _is_link(owner_dir):
                sizes["other"] += _disk_bytes(owner_dir)
    for entry in checkpoints_dir.iterdir():
        if _is_link(entry):
            continue
        if entry.name in {"records", "blobs"}:
            continue
        if entry.is_file() and entry.suffix == ".json":
            record_paths.append(entry)
        else:
            sizes["other"] += _disk_bytes(entry)
    for rec_path in record_paths:
        rec_bytes = _disk_bytes(rec_path)
        category = "other"
        blobs: list[str] = []
        try:
            payload = json.loads(rec_path.read_text(encoding="utf-8"))
            if isinstance(payload, dict):
                cid = str(payload.get("conversation_id") or "").strip()
                if cid:
                    category = _category_for_owners({cid}, conversations_by_id)
                for item in payload.get("files") or ():
                    if isinstance(item, dict) and isinstance(item.get("blob"), str) and item["blob"]:
                        blobs.append(item["blob"])
        except (OSError, json.JSONDecodeError, TypeError, ValueError):
            pass
        sizes[category] += rec_bytes
        for blob_name in blobs:
            if blob_name in accounted_blobs:
                continue
            blob_path = blobs_dir / blob_name
            if blob_path.is_file() and not _is_link(blob_path):
                accounted_blobs.add(blob_name)
                sizes[category] += _disk_bytes(blob_path)
    if blobs_dir.is_dir() and not _is_link(blobs_dir):
        for blob_entry in blobs_dir.iterdir():
            if not _is_link(blob_entry) and blob_entry.name not in accounted_blobs:
                sizes["other"] += _disk_bytes(blob_entry)


def _accumulate_attachments_disk_usage(
    attachments_dir: Path,
    conversations_by_id: dict[str, Any],
    sizes: dict[str, int],
) -> None:
    for entry in attachments_dir.iterdir():
        if _is_link(entry):
            continue
        if not entry.is_file() or entry.suffix != ".json" or entry.name == "index.json":
            sizes["other"] += _disk_bytes(entry)
            continue
        category = "other"
        try:
            payload = json.loads(entry.read_text(encoding="utf-8"))
            if isinstance(payload, dict):
                owners = _extract_owner_conversation_ids(payload.get("metadata") or payload)
                category = _category_for_owners(owners, conversations_by_id)
        except (OSError, json.JSONDecodeError, TypeError, ValueError):
            pass
        sizes[category] += _disk_bytes(entry)


def _safe_artifact_stem(meta_path: Path) -> str | None:
    stem = meta_path.name[:-len(".meta.json")]
    if not stem or not all(ch.isalnum() or ch in "_-" for ch in stem):
        return None
    return stem


def _accumulate_artifacts_disk_usage(
    artifacts_dir: Path,
    conversations_by_id: dict[str, Any],
    sizes: dict[str, int],
) -> None:
    accounted_files: set[str] = set()
    for meta_path in artifacts_dir.glob("*.meta.json"):
        if _is_link(meta_path):
            continue
        accounted_files.add(meta_path.name)
        category = "other"
        artifact_stem = _safe_artifact_stem(meta_path)
        try:
            payload = json.loads(meta_path.read_text(encoding="utf-8"))
            if isinstance(payload, dict):
                owners = _extract_owner_conversation_ids(payload)
                category = _category_for_owners(owners, conversations_by_id)
        except (OSError, json.JSONDecodeError, TypeError, ValueError):
            pass
        sizes[category] += _disk_bytes(meta_path)
        if artifact_stem is not None:
            for content_file in artifacts_dir.glob(f"{artifact_stem}.*"):
                if _is_link(content_file) or content_file.name in accounted_files:
                    continue
                accounted_files.add(content_file.name)
                sizes[category] += _disk_bytes(content_file)
    for entry in artifacts_dir.iterdir():
        if not _is_link(entry) and entry.name not in accounted_files:
            sizes["other"] += _disk_bytes(entry)


def _is_link(path: Path) -> bool:
    try:
        metadata = path.lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISLNK(metadata.st_mode) or (os.name == "nt" and bool(metadata.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT))


def _build_single_tree_activity(
    conversation: Any,
    store: FileSwarmStore,
    *,
    runs: dict[str, dict[str, Any]],
    children: dict[str, dict[str, Any]],
) -> dict[str, Any] | None:
    if conversation.thread_source in {"unknown", "cloud_threads.create", "subagent"}:
        return None
    fields = ("status", "started_at", "accepted_at", "completed_at", "last_progress_at", "iteration", "tool_count", "checkpoint_id", "mailbox_epoch")
    scope = store.conversation_agent_ids(conversation.id)
    if any(run_id not in runs for run_id in scope["run_ids"]) or any(child_id not in children for child_id in scope["subagent_ids"]):
        return None  # The durable inventory changed between reads; this is not a complete reviewable tree.
    run_records = [runs[run_id] for run_id in scope["run_ids"]]
    child_records = [children[child_id] for child_id in scope["subagent_ids"]]
    activity = [*run_records, *child_records]
    activity_times = [max(record.get(field) or 0 for field in ("started_at", "accepted_at", "completed_at", "last_progress_at")) for record in activity]
    if any(updated <= 0 for updated in activity_times):
        return None
    last_updated = max([datetime.fromisoformat(conversation.updated_at).timestamp() * 1000, *activity_times])

    def snapshot_record(record, identity):
        return {
            "id": record[identity],
            **{field: record.get(field) for field in fields},
            "record_hash": hashlib.sha256(json.dumps(record, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest(),
        }

    snapshot = {
        "revision": conversation.revision,
        "updated_at": conversation.updated_at,
        "archived": conversation.archived,
        "runs": [snapshot_record(run, "run_id") for run in sorted(run_records, key=lambda item: item["run_id"])],
        "subagents": [snapshot_record(child, "subagent_id") for child in sorted(child_records, key=lambda item: item["subagent_id"])],
    }
    return {
        "id": conversation.id,
        "title": conversation.title,
        "updated_at": datetime.fromtimestamp(last_updated / 1000, UTC).isoformat(),
        "archived": conversation.archived,
        "subagent_count": len(child_records),
        "running": any(record["status"] in {"pending", "running"} or record.get("cleanup_pending") for record in activity),
        "agent_ids": [*scope["run_ids"], *scope["subagent_ids"]],
        "snapshot": snapshot,
    }


def _tree_activity(repo, store: FileSwarmStore, *, conversation_id: str | None = None) -> dict[str, dict[str, Any]]:
    runs = {run["run_id"]: run for run in store.list_agent_runs()}
    children = {child["subagent_id"]: child for child in store.list_subagents()}
    results: dict[str, dict[str, Any]] = {}
    if conversation_id is not None:
        summary = repo.get_conversation_summary(conversation_id)
        if summary is None:
            return results
        built = _build_single_tree_activity(summary, store, runs=runs, children=children)
        if built is not None:
            results[summary.id] = built
        return results
    for conversation in repo.list_conversations():
        built = _build_single_tree_activity(conversation, store, runs=runs, children=children)
        if built is not None:
            results[conversation.id] = built
    return results


def _index_conversation_files_once(storage_root: Path) -> dict[str, set[Path]]:
    """Single-pass O(M) directory index avoiding O(N*M) per-conversation glob scans."""
    by_id: dict[str, set[Path]] = {}
    if not storage_root.is_dir():
        return by_id
    try:
        with os.scandir(storage_root) as entries:
            for entry in entries:
                if entry.is_symlink():
                    continue
                path = Path(entry.path)
                if is_history_temporary(path):
                    continue
                try:
                    if not entry.is_file(follow_symlinks=False):
                        continue
                except OSError:
                    continue
                cid = entry.name.partition(".")[0]
                if not cid:
                    continue
                logical = plain_history_path(path) if is_history_path(path) else path
                by_id.setdefault(cid, set()).add(logical)
    except OSError:
        return by_id
    return by_id


def _conversation_files_bytes(
    repo,
    conversation_id: str,
    *,
    indexed_files: dict[str, set[Path]] | None = None,
) -> int:
    safe_id = validate_storage_id(conversation_id, field_name="conversation_id")
    if indexed_files is not None:
        paths = indexed_files.get(safe_id, set())
    else:
        paths = {plain_history_path(path) if is_history_path(path) else path
                 for path in repo.storage_root.glob(f"{safe_id}.*")
                 if path.is_file() and not is_history_temporary(path) and not _is_link(path)}
    size = 0
    for path in paths:
        if is_history_path(path):
            with file_mutation_locks([path]):
                size += sum(file_disk_bytes(actual) for actual in (path, compressed_history_path(path))
                            if actual.exists() and not _is_link(actual))
        else:
            size += file_disk_bytes(path)
    return size


def _agent_journals_bytes(store: FileSwarmStore, agent_ids: set[str]) -> int:
    journal_root = store.root.parent / "sidechains"
    size = 0
    for agent_id in agent_ids:
        journal = journal_root / validate_storage_id(agent_id, field_name="agent_id")
        if journal.exists() and not _is_link(journal):
            size += _disk_bytes(journal)
    return size


def _conversation_sidecar_resources_bytes(
    data_root: Path,
    conversation_ids: set[str],
) -> int:
    """Count conversation-owned checkpoints, attachments, and artifacts under data_root."""
    if not conversation_ids:
        return 0
    size = 0
    checkpoints_dir = data_root / "checkpoints"
    if checkpoints_dir.is_dir() and not _is_link(checkpoints_dir):
        blobs_dir = checkpoints_dir / "blobs"
        seen_blobs: set[str] = set()
        record_paths: list[Path] = []
        for cid in conversation_ids:
            owner_dir = checkpoints_dir / "records" / checkpoint_owner_key(cid)
            if owner_dir.is_dir() and not _is_link(owner_dir):
                record_paths.extend(p for p in owner_dir.glob("*.json") if not _is_link(p))
        record_paths.extend(p for p in checkpoints_dir.glob("*.json") if not _is_link(p))
        for rec_path in record_paths:
            try:
                payload = json.loads(rec_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError, TypeError, ValueError):
                continue
            if not isinstance(payload, dict) or str(payload.get("conversation_id") or "").strip() not in conversation_ids:
                continue
            size += _disk_bytes(rec_path)
            for item in payload.get("files") or ():
                if isinstance(item, dict) and isinstance(item.get("blob"), str) and item["blob"]:
                    blob_name = item["blob"]
                    if blob_name in seen_blobs:
                        continue
                    blob_path = blobs_dir / blob_name
                    if blob_path.is_file() and not _is_link(blob_path):
                        seen_blobs.add(blob_name)
                        size += _disk_bytes(blob_path)

    attachments_dir = data_root / "attachments"
    if attachments_dir.is_dir() and not _is_link(attachments_dir):
        for entry in attachments_dir.glob("*.json"):
            if _is_link(entry) or entry.name == "index.json":
                continue
            try:
                payload = json.loads(entry.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError, TypeError, ValueError):
                continue
            if not isinstance(payload, dict):
                continue
            owners = _extract_owner_conversation_ids(payload.get("metadata") or payload)
            if owners and owners.issubset(conversation_ids):
                size += _disk_bytes(entry)

    artifacts_dir = data_root / "artifacts"
    if artifacts_dir.is_dir() and not _is_link(artifacts_dir):
        for meta_path in artifacts_dir.glob("*.meta.json"):
            if _is_link(meta_path):
                continue
            try:
                payload = json.loads(meta_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError, TypeError, ValueError):
                continue
            if not isinstance(payload, dict):
                continue
            owners = _extract_owner_conversation_ids(payload)
            if owners and owners.issubset(conversation_ids):
                size += _disk_bytes(meta_path)
                artifact_stem = _safe_artifact_stem(meta_path)
                if artifact_stem is not None:
                    for content_file in artifacts_dir.glob(f"{artifact_stem}.*"):
                        if not _is_link(content_file) and content_file != meta_path:
                            size += _disk_bytes(content_file)
    return size


def _tree_storage_bytes(
    repo,
    tree: dict[str, Any],
    store: FileSwarmStore,
    *,
    indexed_files: dict[str, set[Path]] | None = None,
) -> int:
    data_root = repo.storage_root.parent
    return (
        _conversation_files_bytes(repo, tree["id"], indexed_files=indexed_files)
        + _agent_journals_bytes(store, set(tree["agent_ids"]))
        + _conversation_sidecar_resources_bytes(data_root, {tree["id"]})
    )


def measure_cleanup_bytes(
    repo,
    conversation_ids: list[str],
    *,
    agent_ids: list[str] | None = None,
    store: FileSwarmStore | None = None,
) -> dict[str, Any]:
    unique_cids = list(dict.fromkeys(validate_storage_id(cid, field_name="conversation_id") for cid in conversation_ids))
    resolved_agents = {validate_storage_id(aid, field_name="agent_id") for aid in (agent_ids or ())}
    data_root = repo.storage_root.parent
    indexed_files = _index_conversation_files_once(repo.storage_root)
    with nullcontext(store) if store is not None else storage_records() as records:
        for cid in unique_cids:
            scope = records.conversation_agent_ids(cid)
            resolved_agents.update(validate_storage_id(aid, field_name="agent_id") for aid in (*scope["run_ids"], *scope["subagent_ids"]))
        total_bytes = (
            sum(_conversation_files_bytes(repo, cid, indexed_files=indexed_files) for cid in unique_cids)
            + _agent_journals_bytes(records, resolved_agents)
            + _conversation_sidecar_resources_bytes(data_root, set(unique_cids))
        )
    return {
        "bytes": total_bytes,
        "conversation_ids": unique_cids,
        "agent_ids": sorted(resolved_agents),
    }


def review_storage(repo, *, days: int, archived_only: bool, store: FileSwarmStore | None = None, now: datetime | None = None) -> dict[str, Any]:
    cutoff = (now or datetime.now(UTC)) - timedelta(days=days)
    indexed_files = _index_conversation_files_once(repo.storage_root)
    with nullcontext(store) if store is not None else storage_records() as records:
        trees = _tree_activity(repo, records)
        inventory = [
            {
                **{key: value for key, value in tree.items() if key not in {"agent_ids", "running"}},
                "bytes": _tree_storage_bytes(repo, tree, records, indexed_files=indexed_files),
            }
            for tree in trees.values()
            if not tree["running"]
        ]
    inventory.sort(key=lambda tree: (tree["updated_at"], tree["id"]))
    candidates = [tree for tree in inventory if (not archived_only or tree["archived"])
                  and datetime.fromisoformat(tree["updated_at"]) < cutoff]
    return {"cutoff": cutoff.isoformat(), "days": days, "archived_only": archived_only, "chats": candidates, "inventory": inventory}


def storage_review_changed(repo, conversation_id: str, snapshot: dict[str, Any], *, store: FileSwarmStore | None = None) -> bool:
    with nullcontext(store) if store is not None else storage_records() as records:
        tree = _tree_activity(repo, records, conversation_id=conversation_id).get(conversation_id)
    return tree is None or tree["running"] or tree["snapshot"] != snapshot
