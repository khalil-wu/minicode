"""Checkpoint restoration owned by QueryEngine before loop execution."""

from __future__ import annotations

from dataclasses import dataclass, fields
from pathlib import Path
import logging
from typing import Any, TYPE_CHECKING

if TYPE_CHECKING:
    from backend.agent.execution_journal import ExecutionJournal

from backend.agent.checkpoint import (
    AgentCheckpoint,
    CONTEXT_SNAPSHOT_SCHEMA_VERSION,
    context_snapshot_revision,
    load_latest_checkpoint,
)
from backend.agent.message import AgentEvent
from backend.agent.state import AgentState, ToolCallRecord


logger = logging.getLogger(__name__)

_RESERVED_RESUME_KEYS = frozenset({
    "run_id",
    "turn_id",
    "conversation_id",
    "agent_runtime",
    "parent_run_id",
    "session_id",
    "minicode_session_id",
    "task_id",
    "role",
    "agent_role",
    "commit_turn_admission",
    "report_turn_admission",
    "publish_turn_admission",
    "resume_from_checkpoint",
    "resume_checkpoint_session_id",
    "resume_checkpoint_run_id",
    "user_message_id",
    "assistant_message_id",
    "workspace_root",
    "checkpoint_origin",
})

_TOOL_CALL_RECORD_FIELDS = frozenset(field.name for field in fields(ToolCallRecord))


def _restore_tool_call_records(raw_records: Any) -> list[ToolCallRecord]:
    if not isinstance(raw_records, list):
        return []
    restored: list[ToolCallRecord] = []
    for record in raw_records:
        if not isinstance(record, dict):
            continue
        filtered = {
            key: value
            for key, value in record.items()
            if key in _TOOL_CALL_RECORD_FIELDS
        }
        tool_name = filtered.get("tool_name")
        if not isinstance(tool_name, str) or not tool_name.strip():
            continue
        try:
            restored.append(ToolCallRecord(**filtered))
        except TypeError:
            logger.warning("Skipping incompatible checkpoint tool call record: %s", tool_name)
    return restored


@dataclass(frozen=True, slots=True)
class QueryRecoveryResult:
    checkpoint: AgentCheckpoint | None = None
    startup_events: tuple[AgentEvent, ...] = ()

    @property
    def restored(self) -> bool:
        return self.checkpoint is not None


def prepare_query_recovery(
    *,
    session_id: str,
    conversation_id: str,
    metadata: dict[str, Any],
    state: AgentState,
    context_builder: Any,
    max_iterations_budget: int,
    current_run_id: str,
    skill_manager: Any | None = None,
    execution_journal: ExecutionJournal | None = None,
    connected_mcp_servers: tuple[str, ...] = (),
    mcp_manager: Any | None = None,
    checkpoint_base_dir: Path | None = None,
) -> QueryRecoveryResult:
    """Restore one incomplete checkpoint without taking over run identity.

    The newly fenced QueryEngine run remains authoritative. The old run and
    checkpoint identifiers are retained only as provenance for diagnostics.
    """

    metadata["_query_engine_recovery_prepared"] = True
    metadata["_query_engine_recovery_restored"] = False
    metadata["checkpoint_origin"] = {}
    if not metadata.get("resume_from_checkpoint") or not session_id or not conversation_id:
        return QueryRecoveryResult()

    checkpoint = load_latest_checkpoint(
        str(metadata.get("resume_checkpoint_session_id") or session_id),
        base_dir=checkpoint_base_dir,
        conversation_id=conversation_id,
    )
    selected_run_id = str(metadata.get("resume_checkpoint_run_id") or "").strip()
    if selected_run_id and (checkpoint is None or checkpoint.run_id != selected_run_id):
        raise ValueError("The selected checkpoint is no longer current. Refresh the run checkpoints before resuming.")
    if checkpoint is None:
        return QueryRecoveryResult()

    logger.info(
        "QueryEngine restoring checkpoint: session=%s conversation=%s iterations=%s",
        session_id,
        conversation_id,
        checkpoint.iterations,
    )
    state.iterations = checkpoint.iterations
    state.max_iterations = (
        max(state.max_iterations, checkpoint.iterations + max_iterations_budget)
        if max_iterations_budget > 0
        else 0
    )
    state.reply = checkpoint.reply
    state.active_skills = list(checkpoint.active_skills)
    state.disabled_tools = set(checkpoint.disabled_tools)
    state.loaded_deferred_tools = set(checkpoint.loaded_deferred_tools)
    state._last_mutation_index = checkpoint.last_mutation_index
    state.tool_calls = _restore_tool_call_records(checkpoint.tool_calls)
    state.rebuild_tool_call_accounting()
    raw_snapshot = checkpoint.context_snapshot
    has_context_snapshot = isinstance(raw_snapshot, dict) and bool(raw_snapshot)
    if has_context_snapshot:
        snapshot = dict(raw_snapshot)
        expected_revision = str(
            checkpoint.context_revision
            or snapshot.get("context_revision")
            or ""
        ).strip()
        actual_revision = context_snapshot_revision(snapshot)
        # A schema >= 4 checkpoint must be self-describing. Do not silently
        # downgrade a corrupt full snapshot to history-only recovery: that
        # would lose read-file guards, compaction state and provenance.
        if expected_revision and expected_revision != actual_revision:
            raise ValueError("Checkpoint context snapshot revision mismatch")
        if (
            int(checkpoint.schema_version or 0) >= 4
            and not expected_revision
        ):
            raise ValueError("Checkpoint context snapshot revision is missing")
        snapshot.setdefault(
            "context_schema_version", CONTEXT_SNAPSHOT_SCHEMA_VERSION
        )
        # Keep the in-memory projection canonical even when a legacy producer
        # stored the revision only at the envelope level.
        snapshot["context_revision"] = actual_revision
    else:
        # Schema <= 3 checkpoints only carried the history projection.
        snapshot = {"history": checkpoint.messages}
    context_builder.load_snapshot(snapshot)
    extension_updates = 0
    extension_messages: list[dict[str, Any]] = []
    if execution_journal is not None:
        extension_state, extension_cursor, extension_updates, extension_messages = execution_journal.replay_extension_state(
            context_builder.extension_state, cursor=context_builder.extension_cursor, run_id=checkpoint.run_id,
        )
        if extension_updates:
            context_builder.extension_state = extension_state
            context_builder.extension_cursor = extension_cursor
        for message in context_builder.deserialize_snapshot_history(extension_messages):
            context_builder._history_store.append(message)
    # Skill instructions are already present in the restored message history.
    # Do not reactivate them: Codex treats explicit Skill selection as
    # turn-scoped input, not persistent session state.
    _ = skill_manager

    resume_payload = checkpoint.resume_payload if isinstance(checkpoint.resume_payload, dict) else {}
    for key, value in resume_payload.items():
        if (
            not isinstance(key, str)
            or key in _RESERVED_RESUME_KEYS
            or key.startswith("_query_engine_")
            or key.startswith("_")
            or callable(metadata.get(key))
            or callable(value)
        ):
            continue
        metadata[key] = value
    if selected_plugins := resume_payload.get("selected_plugins"):
        from backend.services.plugin_settings_service import (
            connected_app_connectors_from_mcp_manager,
            resolve_enabled_plugin_mentions,
        )

        connected_apps = connected_app_connectors_from_mcp_manager(mcp_manager)
        state.prompt_context["plugin_injections"] = resolve_enabled_plugin_mentions(
            selected_plugins,
            connected_mcp_servers=connected_mcp_servers,
            connected_app_connectors=connected_apps,
            workspace_root=state.workspace_root,
        )
    metadata["checkpoint_origin"] = {
        "run_id": checkpoint.run_id,
        "conversation_id": checkpoint.conversation_id,
        "session_id": checkpoint.session_id,
        "sequence": checkpoint.sequence,
        "timestamp": checkpoint.timestamp,
        "stopped_reason": checkpoint.stopped_reason or "",
        "schema_version": int(checkpoint.schema_version or 1),
        "extension_updates_replayed": extension_updates,
        "extension_messages_replayed": len(extension_messages),
        "context_snapshot_present": has_context_snapshot,
        "context_schema_version": (
            int(snapshot.get("context_schema_version") or 0)
            if has_context_snapshot
            else 0
        ),
        "context_revision": (
            str(
                checkpoint.context_revision
                or snapshot.get("context_revision")
                or ""
            )
            if has_context_snapshot
            else ""
        ),
    }

    # Assert the durable identity after importing the non-authoritative payload.
    metadata["run_id"] = current_run_id
    metadata["conversation_id"] = conversation_id
    metadata["_query_engine_recovery_restored"] = True

    notice = AgentEvent(
        type="system_notice",
        data={
            "title": "Resumed from checkpoint",
            "message": (
                f"Continuing from iteration {checkpoint.iterations}. "
                f"Previous stop reason: {checkpoint.stopped_reason}"
            ),
            "checkpoint_origin": dict(metadata["checkpoint_origin"]),
        },
    )
    return QueryRecoveryResult(checkpoint=checkpoint, startup_events=(notice,))
