"""Map app-server rollout identities to the journal already used by turns and hooks."""
from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
import re
from typing import Any
from uuid import UUID

from backend.agent.agent_identity import AgentPath
from backend.agent.execution_journal import ExecutionJournal, ExecutionJournalError, execution_journal_owner
from backend.app_server.protocol import INVALID_REQUEST, JsonRpcError
from backend.app_server.thread_items import history_mode
from backend.conversations.models import CONVERSATION_ID_PATTERN, ConversationRecord, ConversationSummary
from backend.conversations.repository import ConversationRepository


@dataclass(kw_only=True)
class SpawnedThreadView(ConversationRecord):
    """In-memory view of a parent-owned journal. Never a repository row."""

    agent_path: str
    journal_path: Path


def session_source_kind(row: Any) -> str:
    """Classify the session identity used by sourceKinds, independently of threadSource."""
    src = str(getattr(row, "thread_source", "") or "").strip().lower()
    if src in {"", "user", "vscode"}:
        return "vscode"
    if src in {"cli", "exec"}:
        return src
    if src in {"appserver", "app_server", "app-server", "mcp"}:
        return "appServer"
    if src in {"subagentreview", "subagent_review", "subagent:review", "review"}:
        return "subAgentReview"
    if src in {"subagentcompact", "subagent_compact", "subagent:compact"}:
        return "subAgentCompact"
    if src in {"subagent", "sub_agent", "subagentthreadspawn", "subagent_thread_spawn", "subagent:thread_spawn"}:
        return "subAgentThreadSpawn" if getattr(row, "parent_conversation_id", "") else "subAgentOther"
    if src.startswith("subagent"):
        return "subAgentOther"
    return "unknown"


def session_source(
    row: Any, lookup: Callable[[str], Any], *, v1: bool = False,
) -> str | dict[str, Any]:
    """v1 uses the core enum. v2 renames Mcp and the outer SubAgent tag."""
    kind = session_source_kind(row)
    if not kind.startswith("subAgent"):
        return "mcp" if v1 and kind == "appServer" else kind
    detail: str | dict[str, Any]
    if kind == "subAgentThreadSpawn":
        parent = row.parent_conversation_id
        ancestor = parent
        seen = {row.id}
        while ancestor not in seen:
            seen.add(ancestor)
            upstream = lookup(ancestor)
            if upstream is None or session_source_kind(upstream) != "subAgentThreadSpawn":
                break
            ancestor = upstream.parent_conversation_id
        raw_nickname = getattr(row, "agent_nickname", None)
        raw_role = getattr(row, "agent_role", None)
        agent_nickname = raw_nickname if isinstance(raw_nickname, str) and raw_nickname else None
        agent_role = raw_role if isinstance(raw_role, str) and raw_role else None
        # codex-rs app-server/src/request_processors/thread_summary.rs:138-163.
        detail = {"thread_spawn": {
            "parent_thread_id": parent, "depth": len(seen) - 1,
            "agent_path": row.agent_path if isinstance(row, SpawnedThreadView) else None,
            "agent_nickname": agent_nickname, "agent_role": agent_role,
        }}
    elif kind == "subAgentOther":
        detail = {"other": row.thread_source}
    else:
        detail = "review" if kind == "subAgentReview" else "compact"
    return {"subagent" if v1 else "subAgent": detail}


def thread_source_label(record: Any) -> str | None:
    # Local list rows omit the label, even when a live thread has one.
    meta = (getattr(record, "context_snapshot", None) or {}).get("app_server_meta")
    label = meta.get("thread_source") if isinstance(meta, Mapping) else None
    return label if isinstance(label, str) else None


def thread_responses_metadata(record: ConversationRecord, initialization: str | None) -> dict[str, Any]:
    """Project the loaded session's origin and its own immutable fork boundary."""
    source: dict[str, Any] = {}
    if (label := thread_source_label(record)) is not None:
        source["thread_source"] = label
    if initialization is not None:
        source["history_initialization"] = initialization
    parent = record.parent_conversation_id
    if record.branch_kind != "fork" or not parent or session_source_kind(record).startswith("subAgent"):
        return source
    source["forked_from_thread_id"] = parent
    if history_mode(record) == "paginated":
        # The repository pins the last inherited transcript entry even for
        # materialized or ephemeral forks. A shallow base can point further
        # back than the logical parent after truncating a nested branch.
        index = record.parent_message_index
        if index is not None and index >= 0:
            source["forked_from_ordinal_exclusive"] = index + 1
        elif (base := record.history_base) and base.get("thread_id") == parent:
            cutoff = base.get("end_ordinal_exclusive")
            if isinstance(cutoff, int) and cutoff > 0:
                source["forked_from_ordinal_exclusive"] = cutoff
    return source


def thread_turn_responses_metadata(record: ConversationRecord, initialization: str | None,
                                   turn_id: str, started_ms: int) -> dict[str, Any]:
    """Bind the issuing turn before either pre-turn compaction or ordinary sampling."""
    source = thread_responses_metadata(record, initialization)
    source.update(session_id=record.id, thread_id=record.id, agent_name=AgentPath.main(record.id).logical_name,
                  turn_id=turn_id, root_turn_id=turn_id, turn_started_at_unix_ms=started_ms)
    return source


def _journal_root() -> Path:
    # Match recover_persisted_conversation_projections without creating a runtime
    # or an empty journal for each row returned by thread/list.
    from backend.agent.runtime import SWARM_DIR, default_runtime_if_initialized

    runtime = default_runtime_if_initialized()
    return (runtime._journal_root if runtime is not None else SWARM_DIR.parent / "sidechains").absolute()


def rollout_path(store_id: str, tid: str) -> Path:
    return _journal_root() / execution_journal_owner("conversation", store_id, tid) / "events.jsonl"


def record_session_metadata(store_id: str, record: ConversationRecord) -> None:
    """Forks and supplied histories materialize before their first local turn."""
    path = rollout_path(store_id, record.id)
    journal = ExecutionJournal(path.parent.name, base_dir=path.parent.parent)
    journal.append_lifecycle("session_meta", {
        "conversation_id": record.id,
        "forked_from_id": record.parent_conversation_id or None,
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


def is_subagent_id(tid: str) -> bool:
    # agent_tools.py::TaskTool allocates a separate identity from conversation IDs.
    return re.fullmatch(r"subagent-[0-9a-f]{8}", tid) is not None


def spawned_thread_id_from_path(raw_path: str) -> str | None:
    """Resolve only the journal name. The caller must still verify the owning run."""
    root = _journal_root()
    requested = root.parent.parent / raw_path
    tid = requested.parent.name
    if is_subagent_id(tid) and requested == root / tid / "events.jsonl":
        return tid
    return None


def read_spawned_thread(repository: ConversationRepository, tid: str, *, include_turns: bool) -> SpawnedThreadView | None:
    """Codex thread_processor.rs::thread_read can inspect a child before its parent loads."""
    from backend.agent.runtime import SWARM_DIR, default_runtime_if_initialized
    from backend.agent.runtime_records import _subagent_from_dict
    from backend.agent.swarm_store import FileSwarmStore
    from backend.services.subagent_service import build_subagent_transcript_messages

    if not is_subagent_id(tid):
        return None
    runtime = default_runtime_if_initialized()
    database = runtime.swarm_store_path if runtime else SWARM_DIR / "swarm.sqlite3"
    stored = FileSwarmStore.read_subagent_with_parent(database, tid)
    if stored is None:
        return None
    payload, parent_id = stored
    child = _subagent_from_dict(payload)
    if (child.resume_config.get("source_spawn_version") != "v2" or child.session_id != parent_id
            or not CONVERSATION_ID_PATTERN.fullmatch(parent_id)):
        return None
    parent = repository.get_conversation_summary(parent_id)
    if parent is None or parent.ephemeral or not _is_materialized(rollout_path(repository.store_instance_id(), parent_id)):
        return None
    path = _journal_root() / tid / "events.jsonl"
    if not _is_materialized(path):
        return None
    try:
        identity = AgentPath.parse(child.agent_path)
    except ValueError:
        return None
    if len(identity.segments) != 2 or identity.segments[1] != child.resume_config.get("task_name"):
        return None
    messages = []
    if include_turns:
        try:
            journal = ExecutionJournal(tid, base_dir=path.parent.parent, recover_on_open=False)
            events = journal.read_events()
        except ExecutionJournalError as exc:
            raise JsonRpcError(INVALID_REQUEST, f"failed to read thread: {tid}") from exc
        # thread/read shows the child's assistant/tool items. Delegation messages
        # are model input from the parent, never direct user submissions.
        messages = [message for message in build_subagent_transcript_messages(
            {"events": [event.to_dict() for event in events]}
        ) if message["role"] != "user"]
    updated = child.completed_at or child.last_progress_at or child.started_at
    # agent_tools.py stores the effective child policy with its worker. Never
    # reapply parent's current settings or take overrides from resume callers.
    permission = child.resume_config.get("permission_context") or {}
    policy = {key: permission[key] for key in ("approval_policy", "sandbox_mode") if key in permission}
    return SpawnedThreadView(
        id=tid, title="", thread_source="subagent_thread_spawn", parent_conversation_id=parent_id,
        agent_path=identity.logical_name, journal_path=path, agent_nickname=child.nickname,
        agent_role=child.resume_config.get("source_role_name") or "", transcript=messages,
        created_at=datetime.fromtimestamp(child.started_at / 1000, timezone.utc).isoformat(),
        updated_at=datetime.fromtimestamp(updated / 1000, timezone.utc).isoformat(),
        workspace_root=child.workspace_root or parent.execution_cwd or parent.workspace_root,
        model_selection={"provider": child.provider, "model": child.model, "reasoning_effort": child.reasoning_effort},
        permission_mode=child.permission_mode, context_snapshot={"multi_agent_version": "v2", "app_server_policy": policy},
    )


def _lookup_rollout_row_by_path(repository: ConversationRepository, raw_path: str) -> tuple[ConversationSummary, Path] | None:
    store_id = repository.store_instance_id()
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
    return None


def resolve_thread_id_by_rollout_path(repository: ConversationRepository, raw_path: str) -> str:
    """Resolve a thread id from a materialized rollout path belonging to this repository."""
    found = _lookup_rollout_row_by_path(repository, raw_path)
    if found is not None:
        return found[0].id
    requested = _journal_root().parent.parent / raw_path
    raise JsonRpcError(INVALID_REQUEST, f"failed to resolve rollout path `{requested}`: file does not exist")


def resolve_summary(repository: ConversationRepository, params: dict[str, Any]) -> tuple[ConversationSummary, Path]:
    """v1::GetConversationSummaryParams is untagged, with RolloutPath first."""
    raw_path = params.get("rolloutPath")
    store_id = repository.store_instance_id()
    if isinstance(raw_path, str):
        found = _lookup_rollout_row_by_path(repository, raw_path)
        if found is not None:
            return found
        requested = _journal_root().parent.parent / raw_path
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
