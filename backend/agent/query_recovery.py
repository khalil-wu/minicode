"""QueryEngine restores checkpoints and proved pending conversation deliveries."""

from __future__ import annotations

from dataclasses import dataclass, fields
from pathlib import Path
import logging
from typing import Any, TYPE_CHECKING

if TYPE_CHECKING:
    from backend.agent.execution_journal import ExecutionJournal
    from backend.agent.runtime import AgentRuntime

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
    "parent_notification_deliveries",
    "delivered_parent_notification_ids",
    "delivered_parent_notification_evidence",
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


def _restore_parent_notification_deliveries(
    *,
    source_run_id: str,
    source_session_id: str,
    source_conversation_id: str,
    snapshot: dict[str, Any],
    state: AgentState,
    context_builder: Any,
    runtime: AgentRuntime | None,
    current_run_id: str,
    conversation_id: str,
) -> None:
    """Restore only delivery identities proved by snapshot and durable outbox.

    A receipt prevents duplicate injection; it does not prove that the model
    sampled the item. Normal provider execution still owns the eventual ACK.
    Legacy or incomplete receipts keep the existing outbox replay behavior.
    """
    prompt_context = state.prompt_context
    if not isinstance(prompt_context, dict):
        return
    prompt_context.pop("delivered_parent_notification_ids", None)
    prompt_context.pop("delivered_parent_notification_evidence", None)
    raw = snapshot.get("parent_notification_deliveries")
    if runtime is None or not isinstance(raw, dict):
        return
    entries = raw.get("deliveries")
    if (
        type(raw.get("schema_version")) is not int
        or raw["schema_version"] != 1
        or not isinstance(entries, list)
        or type(raw.get("delivery_count")) is not int
        or raw["delivery_count"] != len(entries)
        or not isinstance(source_run_id, str)
        or not source_run_id
        or not isinstance(source_session_id, str)
        or not source_session_id
        or not conversation_id
        or source_conversation_id != conversation_id
        or raw.get("run_id") != source_run_id
        or raw.get("conversation_id") != source_conversation_id
        or raw.get("session_id") != source_session_id
    ):
        return

    from backend.agent.agent_identity import AgentPath
    from backend.agent.mailbox_delivery import (
        _parent_notification_model_input,
        collect_message_delivery_fingerprints,
        delivery_evidence_fingerprint,
    )

    def logical_path(value: Any) -> str | None:
        if not isinstance(value, str) or not value:
            return None
        try:
            return AgentPath.parse(value).logical_name
        except ValueError:
            return None

    source_owner = runtime.get_agent_owner_run(source_run_id)
    target_owner = runtime.get_agent_owner_run(current_run_id)
    if (
        source_owner is None
        or target_owner is None
        or source_owner.run_id != source_run_id
        or source_owner.session_id != source_session_id
        or source_owner.conversation_id != conversation_id
        or target_owner.conversation_id != conversation_id
        or source_owner.role != target_owner.role
    ):
        return
    source_path = logical_path(source_owner.agent_path)
    if source_path is None or source_path != logical_path(target_owner.agent_path):
        return
    notifications = {
        item["notification_id"]: item
        for item in runtime.list_parent_notifications(
            parent_run_id=source_run_id, conversation_id=conversation_id
        )
        if isinstance(item, dict) and isinstance(item.get("notification_id"), str)
    }
    by_sequence: dict[int, set[str]] = {}
    duplicate_sequences: set[int] = set()
    sampled_through = context_builder._sampled_through_timestamp_ms
    for message in context_builder._history:
        sequence = getattr(message, "timestamp_ms", None)
        if type(sequence) is not int or sequence <= sampled_through:
            continue
        if sequence in by_sequence:
            duplicate_sequences.add(sequence)
        by_sequence[sequence] = collect_message_delivery_fingerprints([message])
    restored: dict[str, str] = {}
    used_sequences: set[int] = set()
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        notification_id = entry.get("notification_id")
        fingerprint = entry.get("fingerprint")
        sequence = entry.get("message_timestamp_ms")
        if (
            not isinstance(notification_id, str)
            or not notification_id
            or notification_id != notification_id.strip()
            or notification_id in restored
            or not isinstance(fingerprint, str)
            or type(sequence) is not int
            or sequence in used_sequences
            or sequence in duplicate_sequences
            or fingerprint not in by_sequence.get(sequence, ())
        ):
            continue
        item = notifications.get(notification_id)
        if (
            item is None
            or item.get("conversation_id") != conversation_id
            or item.get("status") != "delivered"
            or item.get("acked_at_ms") is not None
        ):
            continue
        notification_owner = runtime.get_agent_owner_run(item.get("parent_run_id"))
        if (
            notification_owner is None
            or notification_owner.conversation_id != conversation_id
            or notification_owner.session_id != item.get("session_id")
            or logical_path(notification_owner.agent_path) != source_path
        ):
            continue
        subagent_id = item.get("subagent_id")
        if subagent_id and not runtime.accepts_parent_notification(
            subagent_id=subagent_id,
            mailbox_epoch=item.get("mailbox_epoch", 0),
            parent_run_id=current_run_id,
        ):
            continue
        try:
            model_input = _parent_notification_model_input(item, runtime)
        except (KeyError, TypeError, ValueError):
            continue
        if model_input is None or delivery_evidence_fingerprint(model_input) != fingerprint:
            continue
        if model_input["provider_items"]:
            child = runtime.get_subagent(subagent_id) or runtime.load_persisted_subagent(subagent_id)
            native = model_input["provider_items"][0]
            if (
                child is None
                or native.get("author") != logical_path(child.agent_path)
                or native.get("recipient") != source_path
            ):
                continue
        restored[notification_id] = fingerprint
        used_sequences.add(sequence)
    if restored:
        prompt_context["delivered_parent_notification_ids"] = sorted(restored)
        prompt_context["delivered_parent_notification_evidence"] = restored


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
    agent_runtime: AgentRuntime | None = None,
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
        if not metadata.get("resume_from_checkpoint"):
            # A normal next turn has already loaded its conversation-owned
            # journal projection. Restore only that projection's proved pending
            # identities through the checkpoint verifier, without selecting or
            # fabricating a checkpoint or advancing sampling.
            receipt = getattr(context_builder, "_parent_notification_deliveries", None)
            if isinstance(receipt, dict):
                _restore_parent_notification_deliveries(
                    source_run_id=receipt.get("run_id"),
                    source_session_id=receipt.get("session_id"),
                    source_conversation_id=receipt.get("conversation_id"),
                    snapshot={"parent_notification_deliveries": receipt},
                    state=state,
                    context_builder=context_builder,
                    runtime=agent_runtime,
                    current_run_id=current_run_id,
                    conversation_id=conversation_id,
                )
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
    _restore_parent_notification_deliveries(
        source_run_id=checkpoint.run_id,
        source_session_id=checkpoint.session_id,
        source_conversation_id=checkpoint.conversation_id,
        snapshot=snapshot,
        state=state,
        context_builder=context_builder,
        runtime=agent_runtime,
        current_run_id=current_run_id,
        conversation_id=conversation_id,
    )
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
