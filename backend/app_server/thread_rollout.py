"""Map app-server rollout identities to the journal already used by turns and hooks."""
from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import UUID

from backend.agent.execution_journal import ExecutionJournal, execution_journal_owner
from backend.app_server.protocol import INVALID_REQUEST, JsonRpcError
from backend.conversations.models import CONVERSATION_ID_PATTERN, ConversationRecord, ConversationSummary
from backend.conversations.repository import ConversationRepository


def _journal_root() -> Path:
    # Match recover_persisted_conversation_projections without creating a runtime
    # or an empty journal for each row returned by thread/list.
    from backend.agent.runtime import SWARM_DIR, default_runtime_if_initialized

    runtime = default_runtime_if_initialized()
    return (runtime._journal_root if runtime is not None else SWARM_DIR.parent / "sidechains").absolute()


def rollout_path(store_id: str, tid: str) -> Path:
    return _journal_root() / execution_journal_owner("conversation", store_id, tid) / "events.jsonl"


def record_fork_metadata(store_id: str, record: ConversationRecord) -> None:
    """A fork has its own session metadata before its first local turn."""
    path = rollout_path(store_id, record.id)
    journal = ExecutionJournal(path.parent.name, base_dir=path.parent.parent)
    journal.append_lifecycle("session_meta", {
        "conversation_id": record.id,
        "forked_from_id": record.parent_conversation_id,
        "history_base": record.history_base,
    })


def summary_time(value: str) -> str | None:
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (AttributeError, ValueError):
        return None
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _invalid_summary_params() -> JsonRpcError:
    return JsonRpcError(INVALID_REQUEST,
        "Invalid request: data did not match any variant of untagged enum GetConversationSummaryParams")


def _is_materialized(path: Path) -> bool:
    return not path.parent.is_symlink() and not path.is_symlink() and path.is_file()


def resolve_summary(repository: ConversationRepository, params: dict[str, Any]) -> tuple[ConversationSummary, Path]:
    """v1::GetConversationSummaryParams is untagged, with RolloutPath first."""
    raw_path = params.get("rolloutPath")
    store_id = repository.store_instance_id()
    if isinstance(raw_path, str):
        root = _journal_root()
        requested = root.parent.parent / raw_path
        # Resolve via the store's identities. Never read a client-selected file
        # or assume the name of a copied JSONL is a conversation identifier.
        if requested.parent.parent == root and requested.name == "events.jsonl":
            for row in repository.list_conversations(include_attached=True):
                if not row.ephemeral and execution_journal_owner("conversation", store_id, row.id) == requested.parent.name:
                    if _is_materialized(requested):
                        return row, requested
                    break
        raise JsonRpcError(INVALID_REQUEST, f"failed to resolve rollout path `{requested}`: file does not exist")

    tid = params.get("conversationId")
    if not isinstance(tid, str):
        raise _invalid_summary_params()
    row = None
    if CONVERSATION_ID_PATTERN.fullmatch(tid):
        row = repository.get_conversation_summary(tid)
    else:
        # Wire UUIDs have no corresponding local MiniCode store keys.
        try:
            tid = str(UUID(tid))
        except ValueError:
            raise _invalid_summary_params() from None
    if row is not None and not row.ephemeral:
        path = rollout_path(store_id, tid)
        if _is_materialized(path):
            return row, path
    raise JsonRpcError(INVALID_REQUEST, f"no rollout found for conversation id {tid}")
