from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from backend.agent.execution_journal import ExecutionJournal


class CheckpointServiceError(ValueError):
    """User-recoverable checkpoint operation failure."""


@dataclass
class CheckpointListResult:
    conversation_id: str
    checkpoints: list[dict[str, Any]]
    corrupt_count: int = 0


@dataclass
class CheckpointRewindResult:
    conversation_id: str
    checkpoint: dict[str, Any]


@dataclass
class RunCheckpointListResult:
    session_id: str
    conversation_id: str
    checkpoints: list[dict[str, Any]]
    runtime_snapshot: dict[str, Any]


@dataclass
class RunCheckpointResumeResult:
    session_id: str
    conversation_id: str
    run_id: str
    iteration: int
    stopped_reason: str | None
    user_message: str
    checkpoint_session_id: str = ""

    def to_payload(self) -> dict[str, Any]:
        return {
            "type": "checkpoint.run.resume",
            "resumed": True,
            "session_id": self.session_id,
            "conversation_id": self.conversation_id,
            "checkpoint_run_id": self.run_id,
            "iteration": self.iteration,
            "stopped_reason": self.stopped_reason,
        }


def list_checkpoints(
    checkpoint_manager: Any,
    *,
    conversation_id: str,
    session_id: str = "",
    workspace_root: str = "",
    limit: int = 50,
    execution_context=None,
) -> CheckpointListResult:
    target_conversation_id = str(conversation_id or "").strip()
    if not target_conversation_id:
        raise CheckpointServiceError("No active conversation for checkpoint.list")
    bounded_limit = max(1, min(int(limit or 50), 200))
    expected_session = str(session_id or "").strip()
    expected_workspace = _checkpoint_workspace(workspace_root, execution_context)
    records, scan_status = checkpoint_manager.list_for_conversation_with_status(target_conversation_id, limit=200)
    records = [
        record
        for record in records
        if (not expected_session or str(record.session_id or "").strip() == expected_session)
        and (
            expected_workspace is None
            or _record_workspace(record.workspace_root, execution_context) == expected_workspace
        )
        and (execution_context is None or record.metadata.get("environment_id") in (None, execution_context.environment_id))
    ][:bounded_limit]
    return CheckpointListResult(
        conversation_id=target_conversation_id,
        checkpoints=[record.to_public_dict() for record in records],
        corrupt_count=len(scan_status.corrupt_files),
    )


async def rewind_checkpoint(
    checkpoint_manager: Any,
    checkpoint_id: str,
    *,
    conversation_id: str = "",
    session_id: str = "",
    workspace_root: str = "",
    execution_context=None,
) -> CheckpointRewindResult:
    clean_checkpoint_id = str(checkpoint_id or "").strip()
    if not clean_checkpoint_id:
        raise CheckpointServiceError("checkpoint_id is required")
    try:
        record = checkpoint_manager.get(clean_checkpoint_id)
        if record is None:
            raise CheckpointServiceError("Checkpoint was not found.")
        expected_conversation = str(conversation_id or "").strip()
        expected_session = str(session_id or "").strip()
        if expected_conversation and str(record.conversation_id or "").strip() != expected_conversation:
            raise CheckpointServiceError("Checkpoint does not belong to the active conversation.")
        if expected_session and str(record.session_id or "").strip() != expected_session:
            raise CheckpointServiceError("Checkpoint does not belong to the active session.")
        expected_workspace = _checkpoint_workspace(workspace_root, execution_context)
        if expected_workspace is not None and _record_workspace(record.workspace_root, execution_context) != expected_workspace:
            raise CheckpointServiceError("Checkpoint does not belong to the active workspace.")
        record = (await checkpoint_manager.rewind(clean_checkpoint_id, execution_context=execution_context)
                  if execution_context is not None else await checkpoint_manager.rewind(clean_checkpoint_id))
    except Exception as exc:
        raise CheckpointServiceError(f"Checkpoint rewind failed: {exc}") from exc
    return CheckpointRewindResult(
        conversation_id=record.conversation_id,
        checkpoint=record.to_public_dict(),
    )


def _checkpoint_workspace(value, execution_context):
    if execution_context is not None and execution_context.permission.environment_scope is not None:
        return _resolved_workspace(execution_context.permission.environment_scope.cwd_uri)
    return _resolved_workspace(value)


def _record_workspace(value, execution_context):
    if execution_context is not None and execution_context.turn_environment is not None and not execution_context.turn_environment.is_remote:
        from backend.workspace.executor_service import resolve_executor_path
        return resolve_executor_path(execution_context, value)
    return _resolved_workspace(value)


def _resolved_workspace(value: str):
    clean = str(value or "").strip()
    if not clean:
        return None
    if clean.startswith("file:"):
        from backend.workspace.executor_paths import ExecutorPath
        return ExecutorPath.parse(clean)
    return Path(clean).expanduser().resolve()


def list_run_checkpoints(
    *,
    session_id: str,
    conversation_id: str = "",
    runtime: Any | None = None,
) -> RunCheckpointListResult:
    from backend.agent.checkpoint import get_checkpoint_dir, validate_storage_id
    from backend.agent.runtime import default_runtime

    clean_session_id = str(session_id or "").strip()
    clean_conversation_id = str(conversation_id or "").strip()
    checkpoints: list[dict[str, Any]] = []
    runtime_obj = runtime or default_runtime()
    if clean_session_id:
        try:
            clean_session_id = validate_storage_id(clean_session_id, field_name="session_id")
        except ValueError as exc:
            raise CheckpointServiceError(str(exc)) from exc
        source = runtime_obj.latest_main_run(clean_conversation_id) if clean_conversation_id else None
        checkpoint_dir = get_checkpoint_dir(source.session_id if source else clean_session_id, runtime_obj.state_root)
        for path in sorted(checkpoint_dir.glob("*.json"), reverse=True)[:50]:
            try:
                payload = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError, UnicodeDecodeError, TypeError, ValueError) as exc:
                raise CheckpointServiceError(
                    f"Checkpoint file '{path.name}' is unreadable: {exc}"
                ) from exc
            if not isinstance(payload, dict):
                raise CheckpointServiceError(
                    f"Checkpoint file '{path.name}' is invalid: expected an object"
                )
            if clean_conversation_id and str(payload.get("conversation_id") or "").strip() != clean_conversation_id:
                continue
            iterations = int(payload.get("iterations") or 0)
            checkpoints.append(
                {
                    "run_id": str(payload.get("run_id") or ""),
                    "session_id": str(payload.get("session_id") or clean_session_id),
                    "conversation_id": str(payload.get("conversation_id") or ""),
                    "iteration": iterations,
                    "iterations": iterations,
                    "stopped_reason": payload.get("stopped_reason"),
                    "timestamp": payload.get("timestamp"),
                    "created_at": payload.get("timestamp"),
                }
            )
    runtime_snapshot = runtime_obj.list_runs(conversation_id=clean_conversation_id, include_subagents=True)
    return RunCheckpointListResult(
        session_id=clean_session_id,
        conversation_id=clean_conversation_id,
        checkpoints=checkpoints,
        runtime_snapshot=dict(runtime_snapshot),
    )


def prepare_run_checkpoint_resume(
    *,
    session_id: str,
    requested_conversation_id: str = "",
    active_conversation_id: str = "",
    runtime: Any | None = None,
    execution_journal: ExecutionJournal | None = None,
) -> RunCheckpointResumeResult | None:
    from backend.agent.checkpoint import (
        CheckpointError,
        load_latest_run_checkpoint,
        validate_storage_id,
    )

    clean_session_id = str(session_id or "").strip()
    if not clean_session_id:
        raise CheckpointServiceError("No active session ID. Cannot resume.")
    try:
        clean_session_id = validate_storage_id(clean_session_id, field_name="session_id")
    except ValueError as exc:
        raise CheckpointServiceError(str(exc)) from exc

    conversation_id = str(
        requested_conversation_id or active_conversation_id or ""
    ).strip()
    if not conversation_id:
        raise CheckpointServiceError("No active conversation. Cannot resume.")

    from backend.agent.runtime import default_runtime

    runtime_obj = runtime or default_runtime()
    source = runtime_obj.latest_main_run(conversation_id)
    if source is not None and source.status == "completed":
        return None
    checkpoint_session_id = source.session_id if source is not None else clean_session_id

    # A corrupt checkpoint is a user-visible resume failure, not an unhandled
    # error: CheckpointError is a RuntimeError, so without this the exception
    # escapes agent.resume entirely and the durable command path re-claims it
    # forever while the client never hears back.
    try:
        checkpoint = load_latest_run_checkpoint(
            checkpoint_session_id,
            base_dir=runtime_obj.state_root,
            conversation_id=conversation_id,
        )
    except CheckpointError as exc:
        raise CheckpointServiceError(f"Cannot resume: {exc}") from exc
    retried = _retry_committed_checkpoint(
        runtime_obj, source, conversation_id, execution_journal, checkpoint
    )
    if retried is not None:
        checkpoint = retried
    if checkpoint is None or (source is not None and checkpoint.run_id != source.run_id):
        return None

    return RunCheckpointResumeResult(
        session_id=clean_session_id,
        conversation_id=conversation_id,
        run_id=checkpoint.run_id,
        iteration=checkpoint.iterations,
        stopped_reason=checkpoint.stopped_reason,
        user_message=checkpoint.user_message,
        checkpoint_session_id=checkpoint.session_id,
    )


def _retry_committed_checkpoint(runtime, source, conversation_id, journal, existing):
    """Retry only the latest run's exact CAS-bound terminal writer candidate."""
    from backend.agent.checkpoint import (
        CHECKPOINT_SCHEMA_VERSION, CONTEXT_SNAPSHOT_SCHEMA_VERSION,
        CheckpointError, context_snapshot_revision, load_latest_run_checkpoint,
        save_run_checkpoint, validate_run_checkpoint_payload,
    )
    from backend.agent.execution_journal import ExecutionJournalError

    if (journal is None or source is None
            or source.status not in {"partial", "failed", "cancelled", "interrupted"}
            or not source.terminal_intent_event_id):
        return None
    try:
        # get_event validates this trusted owner's complete sequence. It never
        # scans other journals or chooses an uncommitted/latest-looking intent.
        event = journal.get_event(source.terminal_intent_event_id)
    except (ExecutionJournalError, OSError) as exc:
        raise CheckpointServiceError(f"Cannot resume: execution journal is unreadable: {exc}") from exc
    if event is None:
        return None
    payload = event.payload
    pending = payload.get("pending_checkpoint")
    if pending is None:
        # Older journal formats do not contain the complete captured state.
        return None
    if (event.event_id != source.terminal_intent_event_id
            or event.agent_id != journal.agent_id
            or event.event_type != "system"
            or payload.get("lifecycle") != "terminal_intent"
            or source.role != "main" or source.parent_run_id
            or source.phase != "final" or source.completed_at is None
            or source.conversation_id != conversation_id
            or payload.get("conversation_id") != conversation_id
            or payload.get("run_id") != source.run_id
            or payload.get("session_id") != source.session_id
            or payload.get("status") != source.status
            or payload.get("reason") != source.terminal_reason
            or not isinstance(payload.get("checkpoint"), dict)
            or payload["checkpoint"].get("status") != "save_failed"):
        raise CheckpointServiceError("Cannot resume: pending checkpoint has no matching committed terminal owner.")
    try:
        checkpoint = validate_run_checkpoint_payload(pending)
    except (CheckpointError, TypeError, ValueError, KeyError) as exc:
        raise CheckpointServiceError(f"Cannot resume: {exc}") from exc
    snapshot = checkpoint.context_snapshot
    terminal_snapshot = payload.get("context_snapshot")
    provenance = checkpoint.resume_payload
    if (type(checkpoint.schema_version) is not int
            or checkpoint.schema_version != CHECKPOINT_SCHEMA_VERSION
            or type(snapshot.get("context_schema_version")) is not int
            or snapshot.get("context_schema_version") != CONTEXT_SNAPSHOT_SCHEMA_VERSION
            or snapshot.get("context_revision") != checkpoint.context_revision
            or type(checkpoint.sequence) is not int or checkpoint.sequence <= 0
            or checkpoint.checkpoint_type != "run_checkpoint"
            or checkpoint.run_id != source.run_id
            or checkpoint.session_id != source.session_id
            or checkpoint.conversation_id != conversation_id
            or checkpoint.stopped_reason == "completed"
            or not isinstance(provenance, dict)
            or provenance.get("run_id") != source.run_id
            or provenance.get("conversation_id") != conversation_id
            or provenance.get("role") != source.role
            or not isinstance(terminal_snapshot, dict)
            or context_snapshot_revision(terminal_snapshot) != checkpoint.context_revision):
        raise CheckpointServiceError("Cannot resume: pending checkpoint ownership, schema or context revision is invalid.")

    def still_latest():
        latest = runtime.latest_main_run(conversation_id)
        return latest is not None and all(getattr(latest, key) == getattr(source, key)
            for key in ("run_id", "session_id", "conversation_id", "status",
                        "terminal_reason", "terminal_intent_event_id"))

    if not still_latest():
        raise CheckpointServiceError("Cannot resume: the latest run changed before checkpoint recovery.")
    if existing is not None and all(getattr(existing, key) == value
            for key, value in pending.items() if key not in {"timestamp", "sequence", "checksum"}):
        # A prior admission may have failed after this exact retry published.
        # Its verified bytes already contain all progress; do not publish an
        # extra copy or confuse an earlier checkpoint from the same run with it.
        return existing
    receipt: dict[str, Any] = {}
    try:
        save_run_checkpoint(
            base_dir=runtime.state_root, receipt=receipt, retry_payload=pending,
            session_id=checkpoint.session_id, run_id=checkpoint.run_id,
            conversation_id=checkpoint.conversation_id,
            user_message=checkpoint.user_message, iterations=checkpoint.iterations,
            reply=checkpoint.reply, messages=checkpoint.messages,
            tool_calls=checkpoint.tool_calls, active_skills=checkpoint.active_skills,
            disabled_tools=checkpoint.disabled_tools,
            loaded_deferred_tools=checkpoint.loaded_deferred_tools,
            stopped_reason=checkpoint.stopped_reason,
            last_mutation_index=checkpoint.last_mutation_index,
            resume_payload=checkpoint.resume_payload, context_snapshot=snapshot,
        )
        restored = load_latest_run_checkpoint(checkpoint.session_id,
            base_dir=runtime.state_root, conversation_id=conversation_id)
    except Exception as exc:
        raise CheckpointServiceError(f"Cannot resume: checkpoint retry failed: {exc}") from exc
    if (restored is None or restored.run_id != source.run_id
            or restored.session_id != source.session_id
            or restored.context_revision != checkpoint.context_revision
            or receipt.get("context_revision") != checkpoint.context_revision
            or restored.sequence != receipt.get("sequence")
            or restored.schema_version != receipt.get("schema_version")
            or not still_latest()):
        raise CheckpointServiceError("Cannot resume: recovered checkpoint publication could not be verified.")
    return restored
