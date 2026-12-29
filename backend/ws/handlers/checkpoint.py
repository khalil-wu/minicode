from __future__ import annotations

from contextlib import asynccontextmanager
from typing import TYPE_CHECKING, Any

from fastapi import HTTPException

from backend.agent.message import AgentEvent
from backend.async_cleanup import to_thread_cancel_safe
from backend.environments.errors import ExecutorError
from backend.ws.command_results import emit_command_error
from backend.ws.command_scope import resolve_command_scope

if TYPE_CHECKING:
    from backend.ws.handler import WebSocketSession


def _checkpoint_command_scope(session, data):
    # URI cwd belongs to the selected executor. The conversation command owner
    # still carries its separately bound desktop workspace.
    return resolve_command_scope(session, {key: value for key, value in data.items()
        if key not in {"execution_cwd", "workspace_root", "workspace"} or not str(value).startswith("file:")})


@asynccontextmanager
async def _checkpoint_execution(session, scope, data):
    from backend.services.workspace_api_service import capture_workspace_execution
    from backend.workspace.executor_paths import ExecutorPath
    async with capture_workspace_execution(session, scope.conversation_id, environment_id=data.get("environment_id")) as context:
        if context is None and (data.get("environment_id") or any(str(data.get(key) or "").startswith("file:")
                for key in ("cwd_uri", "execution_cwd", "workspace_root", "workspace"))):
            raise ValueError("No usable execution environment is attached to this checkpoint request.")
        if context is not None:
            for key in ("cwd_uri", "execution_cwd", "workspace_root", "workspace"):
                value = str(data.get(key) or "")
                if value.startswith("file:") and ExecutorPath.parse(value) != ExecutorPath.parse(context.permission.environment_scope.cwd_uri):
                    raise ValueError("Checkpoint execution owner is stale.")
        yield context


async def handle_checkpoint_list(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.checkpoint_service import CheckpointServiceError, list_checkpoints

    try:
        scope = _checkpoint_command_scope(session, data)
        async with _checkpoint_execution(session, scope, data) as context:
            result = list_checkpoints(session.checkpoint_manager, conversation_id=scope.conversation_id,
                workspace_root=scope.workspace_root, limit=int(data.get("limit", 50) or 50), execution_context=context)
    except (CheckpointServiceError, ValueError, ExecutorError, HTTPException) as exc:
        await emit_command_error(session, "checkpoint.list", str(exc.detail) if isinstance(exc, HTTPException) else exc)
        return True
    await session.send_payload(
        scope.apply({"type": "checkpoint.list", "checkpoints": result.checkpoints}),
        log_context="checkpoint.list",
    )
    if result.corrupt_count:
        await session.send_event(AgentEvent.error(
            f"{result.corrupt_count} checkpoint record(s) could not be read; the list is incomplete. "
            "The original records were preserved.",
            recoverable=False, error_type="storage", error_code="checkpoint.list.incomplete",
        ))
    return True


async def handle_checkpoint_rewind(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from uuid import uuid4

    from backend.agent.conversation_query_guard import conversation_query_guards
    from backend.services.checkpoint_service import CheckpointServiceError, rewind_checkpoint

    guards = conversation_query_guards()
    claim = None
    try:
        scope = _checkpoint_command_scope(session, data)
        from backend.ws.conversation_activity import live_subagent_count

        if live_subagent_count(scope.conversation_id):
            raise CheckpointServiceError("Stop the conversation's live subagents before rewinding its files.")
        claim = guards.try_start(scope.conversation_id, owner_id=f"mutation:checkpoint.rewind:{uuid4().hex}")
        if claim is None:
            raise CheckpointServiceError(
                "Cannot rewind a checkpoint while the conversation has an active agent turn. "
                "Stop the turn and retry the rewind."
            )
        async with _checkpoint_execution(session, scope, data) as context:
            result = await rewind_checkpoint(session.checkpoint_manager, str(data.get("checkpoint_id") or data.get("id") or ""),
                conversation_id=scope.conversation_id, workspace_root=scope.workspace_root, execution_context=context)
    except (CheckpointServiceError, ValueError, ExecutorError, HTTPException) as exc:
        await emit_command_error(session, "checkpoint.rewind", str(exc.detail) if isinstance(exc, HTTPException) else exc)
        return True
    finally:
        if claim is not None:
            guards.end(claim)
    await session.send_payload(
        scope.apply({"type": "checkpoint.rewound", "checkpoint": result.checkpoint}),
        log_context="checkpoint.rewound",
    )
    return True


async def handle_run_checkpoint_list(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.checkpoint_service import CheckpointServiceError, list_run_checkpoints

    try:
        scope = resolve_command_scope(session, data)
        result = list_run_checkpoints(
            session_id=str(session.session_id or ""),
            conversation_id=scope.conversation_id,
        )
    except (CheckpointServiceError, ValueError) as exc:
        await emit_command_error(session, "checkpoint.run.list", exc)
        return True
    await session.send_payload(
        scope.apply({
            "type": "checkpoint.run.list",
            "session_id": result.session_id,
            "checkpoints": result.checkpoints,
            **result.runtime_snapshot,
        }),
        log_context="checkpoint.run.list",
    )
    return True


async def handle_agent_resume(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.agent.execution_journal import ExecutionJournalError, execution_journal_owner
    from backend.agent.runtime import default_runtime
    from backend.services.checkpoint_service import CheckpointServiceError, prepare_run_checkpoint_resume

    try:
        scope = resolve_command_scope(session, data)
        journal = None
        runtime = None
        repository = getattr(session, "conversation_repo", None)
        store_identity = getattr(repository, "store_instance_id", None)
        live_owner = getattr(repository, "is_live_ephemeral", None)
        temporary = callable(live_owner) and live_owner(scope.conversation_id)
        if callable(store_identity) and not temporary:
            # Use the same repository identity as ordinary WS turn admission.
            # A caller-supplied journal path/owner cannot authorize recovery.
            store_id = await to_thread_cancel_safe(store_identity)
            runtime = default_runtime()
            journal = runtime.execution_journal(execution_journal_owner(
                "conversation", store_id, scope.conversation_id))
        resume = None if temporary else await to_thread_cancel_safe(prepare_run_checkpoint_resume,
            session_id=str(session.session_id or ""),
            requested_conversation_id=scope.conversation_id,
            active_conversation_id=scope.conversation_id,
            runtime=runtime,
            execution_journal=journal,
        )
    except (CheckpointServiceError, ValueError, ExecutionJournalError, OSError) as exc:
        await session.emit_command_result("agent.resume", str(exc), level="error")
        return True

    if resume is None:
        await session.send_payload(
            scope.apply({
                "type": "checkpoint.run.resume",
                "resumed": False,
                "message": "No incomplete run checkpoint found.",
            }),
            log_context="checkpoint.run.resume",
        )
        return True

    try:
        await session.start_agent_run(
            resume.user_message,
            conversation_id=resume.conversation_id,
            metadata={
                "resume_from_checkpoint": True,
                "resume_checkpoint_run_id": resume.run_id,
                "resume_checkpoint_session_id": resume.checkpoint_session_id,
                "conversation_id": resume.conversation_id,
            },
        )
    except (RuntimeError, ValueError) as exc:
        await session.send_payload(
            scope.apply({"type": "checkpoint.run.resume", "resumed": False, "message": str(exc)}),
            log_context="checkpoint.run.resume",
        )
        await emit_command_error(session, str(data.get("type") or "agent.resume"), exc)
        return True
    await session.send_payload(scope.apply(resume.to_payload()), log_context="checkpoint.run.resume")
    return True


HANDLERS: dict[str, Any] = {
    "checkpoint.list": handle_checkpoint_list,
    "checkpoint.rewind": handle_checkpoint_rewind,
    "checkpoint.run.list": handle_run_checkpoint_list,
    "agent.resume": handle_agent_resume,
}
