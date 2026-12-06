"""Idle archive lifecycle and lossless cold history representation changes."""
from __future__ import annotations

import asyncio
import logging
import os
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from backend.agent.conversation_query_guard import conversation_query_guards
from backend.conversations.repository import ConversationRepository
from backend.conversations.compression import is_history_path
from backend.ws.conversation_activity import conversation_activity_blockers

logger = logging.getLogger(__name__)


def _parse_updated_at(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC)


def _current_scheduler():
    from backend.api import _state
    from backend.tasks import scheduler as scheduler_module

    return (_state.bootstrap.task_scheduler if _state.bootstrap is not None else None) or scheduler_module._GLOBAL_SCHEDULER


def _heartbeat_targets(scheduler) -> set[str]:
    return {task["conversation_id"] for task in scheduler.list_tasks()
        if task["kind"] == "heartbeat" and task["conversation_id"]} if scheduler is not None else set()


def _conversation_busy(manager, sessions, conversation_id: str, scheduler) -> bool:
    if any(session.active_conversation_id == conversation_id for session in sessions):
        return True
    context = manager.execution_contexts.context_for(conversation_id)
    if context is not None and context.has_active_execution():
        return True
    if scheduler is not None and conversation_id in scheduler.active_conversation_ids():
        return True
    # The manual archive blocker counts every enabled schedule so it can ask
    # before pausing them. Auto-archive only excludes actual scheduler work;
    # future heartbeat targets are retained separately, as Source aQe does.
    return bool(sessions and any(count for name, count in conversation_activity_blockers(sessions[0], conversation_id).items()
        if name != "scheduled_tasks"))


def archive_candidates(summaries, *, inactive_days: int, protected_ids: set[str], now: datetime) -> list[Any]:
    if inactive_days == 0:
        return []
    reference_now = now.replace(tzinfo=UTC) if now.tzinfo is None else now.astimezone(UTC)
    cutoff = reference_now - timedelta(days=inactive_days)
    eligible: list[tuple[datetime, str, Any]] = []
    for chat in summaries:
        if (
            chat.archived
            or chat.pinned
            or chat.has_unread_turn
            or chat.id in protected_ids
            or chat.thread_source in {"unknown", "cloud_threads.create", "subagent"}
        ):
            continue
        updated_at = _parse_updated_at(getattr(chat, "updated_at", None))
        if updated_at is None or updated_at >= cutoff:
            continue
        eligible.append((updated_at, chat.id, chat))
    eligible.sort(key=lambda item: (item[0], item[1]))
    return [item[2] for item in eligible]


def cold_history_files(repository, summaries, *, protected_ids: set[str], now: datetime) -> list[Path]:
    if not repository.storage_root.is_dir():
        return []
    cutoff = now - timedelta(days=7)
    candidates = set()
    with os.scandir(repository.storage_root) as entries:
        for entry in entries:
            if entry.name.endswith(".zst") or not is_history_path(Path(entry.name)) or not entry.is_file(follow_symlinks=False):
                continue
            try:
                modified = entry.stat(follow_symlinks=False).st_mtime
            except FileNotFoundError:
                # A checkpoint can reclaim its predecessor during discovery.
                continue
            if datetime.fromtimestamp(modified, UTC) <= cutoff:
                candidates.add(entry.name.partition(".")[0])
    files = []
    for chat in summaries:
        if chat.id in protected_ids or chat.id not in candidates:
            continue
        # Checkpoints reclaim old generations under this same owner lock.
        # Keep their paths and timestamps in one read; encoding stays outside.
        with repository._store_lock(chat.id):
            files.extend(file for file in repository.history_paths(chat.id)
                if file.is_file() and datetime.fromtimestamp(file.stat().st_mtime, UTC) <= cutoff)
    return files


def compress_cold_history(repository, files: list[Path], *, now: datetime) -> int:
    cutoff_ns = int((now - timedelta(days=7)).timestamp() * 1_000_000_000)
    return sum(repository.compress_history_file(file, cutoff_ns=cutoff_ns) for file in files)


async def maintain_local_chats(manager, *, auto_archive_after_days: int, compress_local_history: bool,
                              repository=None, now: datetime | None = None, compress=compress_cold_history,
                              attachment_store=None, artifact_store=None) -> dict[str, Any]:
    from backend.ws.handlers.conversation import _broadcast_conversation_lists, _schedule_long_term_memory_forgetting

    current_time = now or datetime.now(UTC)
    sessions = list(manager.resource_sessions())
    use_default_stores = repository is None
    repository = repository or (sessions[0].conversation_repo if sessions else ConversationRepository())
    scheduler = _current_scheduler()
    summaries = await asyncio.to_thread(repository.list_conversations)
    protected_ids = {chat.id for chat in summaries
        if _conversation_busy(manager, sessions, chat.id, scheduler)}
    archived = []
    failed_archive_ids = []
    candidates = archive_candidates(summaries, inactive_days=auto_archive_after_days,
        protected_ids=protected_ids | _heartbeat_targets(scheduler), now=current_time)
    unload_fn = getattr(manager, "unload_conversation_execution", None)
    for candidate in candidates:
        if len(archived) == 50:
            break
        claim = conversation_query_guards().try_start(candidate.id, owner_id="maintenance:auto_archive")
        if claim is None:
            continue
        try:
            if _conversation_busy(manager, sessions, candidate.id, scheduler):
                continue
            latest = await asyncio.to_thread(repository.get_conversation_summary, candidate.id)
            if latest is None or latest.revision != candidate.revision:
                continue
            # The normal archive lifecycle unloads the real core. This removes
            # parent-notification subscriptions, code stores and environments;
            # durable notifications and queued user input remain intact.
            if callable(unload_fn) and not await unload_fn(candidate.id, reason="conversation_archived"):
                logger.warning("Failed to automatically archive local chat %s: execution environment not yet released", candidate.id)
                failed_archive_ids.append(candidate.id)
                continue
            if _conversation_busy(manager, sessions, candidate.id, scheduler) or candidate.id in _heartbeat_targets(scheduler):
                continue
            # The store lock shares metadata publication with every real write.
            # Recheck recency after claiming so a just-finished turn is retained.
            def _archive_if_unchanged(cid: str = candidate.id, expected_rev: int = candidate.revision):
                with repository._store_lock(cid):
                    current_latest = repository.get_conversation_summary(cid)
                    if current_latest is None or current_latest.revision != expected_rev:
                        return None
                    return repository.set_archived(cid, True)

            from backend.async_cleanup import to_thread_cancel_safe

            updated = await to_thread_cancel_safe(_archive_if_unchanged)
            if updated is None:
                continue
            # No yield occurs between the final live-run check, the archive
            # commit and pause_for_conversation disabling future schedules.
            # There is no active worker to cancel on this auto-archive path.
            if scheduler is not None:
                await scheduler.pause_for_conversation(candidate.id)
            archived.append(candidate.id)
            if sessions:
                _schedule_long_term_memory_forgetting(sessions[0], updated)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("Failed to automatically archive local chat %s: %s", candidate.id, exc)
            failed_archive_ids.append(candidate.id)
        finally:
            conversation_query_guards().end(claim)
    if archived and sessions:
        await _broadcast_conversation_lists(sessions[0])
    compressed_files = 0
    removed_history_temporaries = 0
    if compress_local_history and repository.storage_root.is_dir():
        removed_history_temporaries = await asyncio.to_thread(repository.cleanup_history_temporaries,
            older_than_ns=int((current_time - timedelta(hours=6)).timestamp() * 1_000_000_000))
        files = await asyncio.to_thread(cold_history_files, repository, summaries,
            protected_ids=protected_ids, now=current_time)
        compressed_files = await asyncio.to_thread(compress, repository, files, now=current_time)
    pruned_draft_attachments = 0
    resolved_attachment_store = attachment_store or next(
        (getattr(s, "attachment_store", None) for s in sessions if getattr(s, "attachment_store", None) is not None),
        None,
    )
    resolved_artifact_store = artifact_store or next(
        (getattr(s, "artifact_store", None) for s in sessions if getattr(s, "artifact_store", None) is not None),
        None,
    )
    if resolved_attachment_store is None and use_default_stores:
        try:
            from backend.services.tool_registry_factory import get_attachment_store

            resolved_attachment_store = get_attachment_store()
        except Exception:
            resolved_attachment_store = None
    if resolved_artifact_store is None and use_default_stores:
        try:
            from backend.artifact.store import ArtifactStore

            resolved_artifact_store = ArtifactStore()
        except Exception:
            resolved_artifact_store = None
    if resolved_attachment_store is not None and callable(getattr(resolved_attachment_store, "prune_unreferenced_drafts", None)):
        pruned_draft_attachments = await asyncio.to_thread(
            resolved_attachment_store.prune_unreferenced_drafts,
            max_age_seconds=86_400.0,
            now=current_time.timestamp(),
            artifact_store=resolved_artifact_store,
        )
    return {"archived_conversation_ids": archived, "failed_archive_conversation_ids": failed_archive_ids,
        "compressed_files": compressed_files,
        "removed_history_temporaries": removed_history_temporaries,
        "pruned_draft_attachments": pruned_draft_attachments}
