from __future__ import annotations

import asyncio
import copy
import json
import logging
import secrets
from contextlib import nullcontext, suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, TYPE_CHECKING

from backend.agent.message import AgentEvent
from backend.api.i18n import session_locale, t_api
from backend.atomic_io import await_task_despite_cancellation
from backend.conversations.repository import AttachedThreadsExistError, ConversationLifecycleBusyError
from backend.memory.pollution import fork_memory_state
from backend.async_cleanup import (
    CANCELLATION_DRAIN_TIMEOUT_SECONDS,
    _consume_task_result,
    await_with_deadline,
    retain_cleanup_task,
    to_thread_cancel_safe,
)
from backend.ws.conversation_errors import CONVERSATION_NOT_FOUND_ERROR_CODE, emit_conversation_not_found
from backend.ws.event_outbox import defer_durable_command_completion
from backend.ws.conversation_activity import (
    live_sessions as _all_live_sessions,
    resource_sessions as _all_resource_sessions,
    conversation_activity_blockers as _conversation_activity_blockers,
)
if TYPE_CHECKING:
    from backend.services.conversation_payload_service import ConversationArchiveRequest, ConversationDeleteRequest
    from backend.tasks.scheduler import TaskScheduler
    from backend.ws.handler import WebSocketSession

logger = logging.getLogger(__name__)


async def _emit_context_error(
    session: "WebSocketSession",
    message: str,
    *,
    recoverable: bool,
    conversation_id: str = "",
    command: str = "",
) -> None:
    """Report a context-domain failure through the validated event constructor.

    The client's inbound contract for ``error`` requires ``message``,
    ``error_type`` **and** ``recoverable``. Hand-built ``{"type": "error"}``
    dicts omitted ``recoverable``, so every one of these rejections was dropped
    by the renderer's validator and the user saw nothing at all.
    """

    event = AgentEvent.error(message, recoverable=recoverable, error_type="context")
    if conversation_id:
        event.data["conversation_id"] = conversation_id
    await session.send_event(event)
    if command:
        from backend.ws.command_results import emit_command_error

        await emit_command_error(
            session, command, event,
            data={"conversation_id": conversation_id} if conversation_id else None,
        )


def _conversation_cleanup_owner(
    session: "WebSocketSession",
    conversation_id: str,
) -> set[Any] | None:
    """Return the owner that outlives the websocket for destructive cleanup."""

    manager = session.ws_manager
    if manager is not None:
        owner = manager.conversation_delete_cleanup_owner(conversation_id)
        if isinstance(owner, set):
            return owner
    return session.cleanup_tasks


async def _broadcast_conversation_lists(
    session: "WebSocketSession", *, archive_navigation: str | None = None,
) -> list[str]:
    """Publish one authoritative inventory snapshot to every connected renderer."""

    errors: list[str] = []
    for owner_session in _all_live_sessions(session):
        if not getattr(owner_session, "is_connected", True):
            continue
        owner_session_id = str(getattr(owner_session, "session_id", "") or "unknown")
        try:
            list_arguments = {}
            if owner_session is session and archive_navigation is not None:
                list_arguments["archive_navigation"] = archive_navigation
            sent = await await_with_deadline(
                owner_session.send_conversation_list(**list_arguments),
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label=f"conversation inventory for session {owner_session_id}",
            )
            if sent is False:
                errors.append(owner_session_id)
        except Exception:
            logger.exception(
                "Failed to broadcast conversation inventory to session %s",
                owner_session_id,
            )
            errors.append(owner_session_id)
    return errors


def ensure_conversation_upload_paths(
    session: "WebSocketSession",
    conversation: Any,
) -> None:
    """Materialize any user message attachments lacking a readable local file path on disk."""
    field = conversation.get if isinstance(conversation, dict) else lambda key: getattr(conversation, key, None)
    conv_id = str(field("id") or "").strip()
    if not conv_id:
        return
    transcript = field("transcript")
    if not isinstance(transcript, list) or not transcript:
        return
    ws_root = str(
        field("execution_cwd")
        or field("workspace_root")
        or ""
    )
    from backend.attachments.materializer import materialize_conversation_attachment

    att_store = getattr(session, "attachment_store", None)
    art_store = getattr(session, "artifact_store", None)
    for msg in transcript:
        if not isinstance(msg, dict) or msg.get("role") != "user":
            continue
        atts = msg.get("attachments")
        if not isinstance(atts, list):
            continue
        for att in atts:
            if isinstance(att, dict):
                materialize_conversation_attachment(
                    att,
                    conversation_id=conv_id,
                    workspace_root=ws_root,
                    attachment_store=att_store,
                    artifact_store=art_store,
                )


async def _switch_active_sessions_to_conversation_workspace(
    session: "WebSocketSession",
    conversation: Any,
    *,
    announce_initiator: bool,
    source: str,
) -> list[str]:
    """Move every live runtime that currently owns the conversation."""

    from backend.services.conversation_payload_service import build_conversation_switched_payload

    conversation_id = str(getattr(conversation, "id", "") or "").strip()
    errors: list[str] = []
    for owner_session in _all_live_sessions(session):
        if owner_session.active_conversation_id != conversation_id:
            continue
        try:
            switched = await owner_session.switch_workspace_for_conversation(
                conversation,
                announce=bool(announce_initiator and owner_session is session),
                wait_for_initialize=True,
            )
            if not switched:
                raise RuntimeError("workspace activation did not complete")
            current = await to_thread_cancel_safe(owner_session.conversation_repo.get_conversation, conversation_id)
            if current is None:
                raise RuntimeError("conversation disappeared after workspace activation")
            await to_thread_cancel_safe(ensure_conversation_upload_paths, owner_session, current)
            await owner_session.send_payload(
                await asyncio.to_thread(build_conversation_switched_payload,
                    current,
                    is_hydrating=False,
                    runtime_snapshot=owner_session.runtime_snapshot(),
                    artifact_store=owner_session.artifact_store,
                ),
                log_context="conversation.switched",
            )
        except Exception:
            logger.exception(
                "Failed to align %s workspace for session %s during %s",
                conversation_id,
                getattr(owner_session, "session_id", ""),
                source,
            )
            errors.append(str(getattr(owner_session, "session_id", "")))
    return errors


async def _release_active_sessions_from_conversation_workspace(
    session: "WebSocketSession",
    conversation_id: str,
) -> list["WebSocketSession"]:
    """Stop workspace-owned tasks before a checkout is moved or removed."""

    released: list["WebSocketSession"] = []
    pending_workspace_tasks: list[asyncio.Task[Any]] = []
    for owner_session in _all_live_sessions(session):
        if owner_session.active_conversation_id != conversation_id:
            continue
        released.append(owner_session)
        lifecycle = owner_session.session_lifecycle
        for task in (lifecycle.workspace_context_task, lifecycle.workspace_mcp_task):
            if task is not None and not task.done():
                pending_workspace_tasks.append(task)
        lifecycle.clear_workspace_runtime()
    if pending_workspace_tasks:
        await asyncio.gather(*pending_workspace_tasks, return_exceptions=True)
    return released


def _conversation_has_active_run(session: "WebSocketSession", conversation_id: str) -> bool:
    if any(
        callable(getattr(owner_session, "running_agent_task_for", None))
        and owner_session.running_agent_task_for(conversation_id) is not None
        for owner_session in _all_resource_sessions(session)
    ):
        return True
    try:
        from backend.agent.conversation_query_guard import conversation_query_guards

        return conversation_query_guards().active_claim(conversation_id) is not None
    except Exception:
        logger.exception("Failed to inspect query ownership for %s", conversation_id)
        # Lifecycle mutations fail closed when process-wide ownership cannot be
        # established; otherwise REST/scheduled work could be mutated under a
        # detached writer.
        return True


def _try_claim_conversation_mutation(
    session: "WebSocketSession",
    conversation_id: str,
    *,
    operation: str,
) -> Any | None:
    from backend.agent.conversation_query_guard import conversation_query_guards

    owner_id = (
        f"mutation:{operation}:{str(getattr(session, 'session_id', '') or 'session')}:"
        f"{secrets.token_hex(8)}"
    )
    return conversation_query_guards().try_start(
        conversation_id,
        owner_id=owner_id,
    )


def _release_conversation_mutation(claim: Any | None) -> None:
    if claim is None:
        return
    from backend.agent.conversation_query_guard import conversation_query_guards

    if not conversation_query_guards().end(claim):
        logger.error(
            "Conversation mutation query claim was replaced before release: %s",
            getattr(claim, "conversation_id", ""),
        )


def _apply_handoff_runtime_blockers(
    preflight: dict[str, Any],
    resource_counts: dict[str, int],
) -> dict[str, Any]:
    relevant = {
        name: int(resource_counts.get(name, 0) or 0)
        for name in ("background_commands", "terminal_sessions", "preview_processes", "subagents")
        if int(resource_counts.get(name, 0) or 0) > 0
    }
    if not relevant:
        return preflight
    checks = list(preflight.get("checks") or [])
    checks.append({
        "code": "runtime.resources_active",
        "severity": "blocking",
        "message": "Stop live subagents, background commands, terminals, and previews before moving this task.",
        "details": {"resources": relevant},
    })
    return {
        **preflight,
        "checks": checks,
        "allowed": False,
        "runtime_resources": relevant,
    }


async def _stop_conversation_run(session: "WebSocketSession", conversation_id: str, *, reason: str) -> bool:
    """Cancel a run and report whether its lifecycle actually converged."""
    # A failed archive/delete/clear must retain queued and unconsumed input.
    # Pause it before cancelling admissions so a finishing run cannot start
    # the next queued message while the conversation mutation is in progress.
    session.run_manager.set_user_queue_paused(
        conversation_id, f"{reason}:{secrets.token_hex(12)}",
    )
    admissions_stopped = (await session.ws_manager.cancel_conversation_admissions(conversation_id)
        if session.ws_manager is not None else True)
    task = session.running_agent_task_for(conversation_id)
    await session.cancel_agent_runs(conversation_id=conversation_id, reason=reason)
    # RunManager.cancel performs the shared bounded drain.  Never follow it
    # with an unbounded await: a cancellation-resistant tool must block the
    # destructive operation, not the websocket forever.
    parent_stopped = task is None or task.done()
    if task is not None and task.done():
        with suppress(asyncio.CancelledError, Exception):
            task.result()

    children_stopped = True
    try:
        from backend.agent.runtime import default_runtime_if_initialized

        runtime = default_runtime_if_initialized()
        if runtime is not None:
            children_stopped = bool(
                await runtime.stop_subagent_tasks_for_conversation(conversation_id, reason=reason)
            )
    except Exception:
        logger.exception("Failed to stop subagents for conversation %s", conversation_id)
        children_stopped = False
    if session.is_connected:
        from backend.ws.handlers.user_message_queue import _emit_user_queue_state

        await _emit_user_queue_state(session, conversation_id)
    return admissions_stopped and parent_stopped and children_stopped


async def _stop_conversation_app_server_turns(
    session: "WebSocketSession",
    conversation_id: str,
    *,
    operation: str,
) -> bool:
    repository = getattr(session, "conversation_repo", None)
    if repository is None or not callable(getattr(repository, "store_instance_id", None)):
        return True
    try:
        from backend.app_server.service import stop_app_server_turns_for_conversation

        return bool(
            await stop_app_server_turns_for_conversation(
                repository.store_instance_id(),
                conversation_id,
                operation=operation,
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
            )
        )
    except Exception:
        logger.exception("Failed stopping app-server turns for conversation %s", conversation_id)
        return False


async def _close_conversation_mcp_apps(
    session: "WebSocketSession",
    conversation_id: str,
    *,
    timeout: float = CANCELLATION_DRAIN_TIMEOUT_SECONDS,
) -> bool:
    """Close MCP App admissions and drain active app requests before mutating state."""
    import inspect
    from backend.api import _state

    repository = getattr(session, "conversation_repo", None)
    if repository is None or not callable(getattr(repository, "store_instance_id", None)):
        return True
    store_id = repository.store_instance_id()
    runtimes: list[Any] = []
    seen: set[int] = set()

    def _add_runtime(candidate: Any) -> None:
        if candidate is not None and id(candidate) not in seen and callable(getattr(candidate, "close_conversation", None)):
            seen.add(id(candidate))
            runtimes.append(candidate)

    _add_runtime(getattr(getattr(_state, "bootstrap", None), "mcp_apps", None))
    for owner in (session, getattr(session, "ws_manager", None)):
        ecs = getattr(owner, "execution_contexts", None)
        context_for = getattr(ecs, "context_for", None)
        if not callable(context_for):
            continue
        ctx = context_for(conversation_id)
        if ctx is None:
            continue
        thread_runtime = getattr(ctx, "thread_runtime", None)
        if thread_runtime is not None and getattr(thread_runtime, "store_identity", None) == store_id:
            _add_runtime(getattr(thread_runtime, "mcp_app_runtime", None))

    for app_runtime in runtimes:
        close_fn = app_runtime.close_conversation
        try:
            sig = inspect.signature(close_fn)
            if "timeout" in sig.parameters:
                await close_fn(store_id, conversation_id, timeout=timeout)
            else:
                await close_fn(store_id, conversation_id)
        except Exception as exc:
            logger.info("MCP App invocations for conversation %s did not close cleanly: %s", conversation_id, exc)
            return False
    return True


async def _purge_conversation_runtime_state(
    session: "WebSocketSession",
    conversation_id: str,
    *,
    preserve_message_board: bool = False,
) -> tuple[dict[str, int], list[str]]:
    """Remove non-transcript state only after every writer has stopped."""
    owner = str(conversation_id or "").strip()
    counts: dict[str, int] = {}
    errors: list[str] = []
    cleanup_owner = _conversation_cleanup_owner(session, owner)

    ui_tasks = getattr(session, "_ui_agent_state_tasks", {})
    ui_task = ui_tasks.pop(owner, None) if isinstance(ui_tasks, dict) else None
    if ui_task is not None and not ui_task.done():
        ui_task.cancel()
        drained = await await_with_deadline(
            asyncio.gather(ui_task, return_exceptions=True),
            timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
            label=f"UI agent state task for conversation {owner}",
            owner=cleanup_owner,
        )
        if not drained:
            errors.append("ui_agent_state_task")
    for attr in ("_ui_agent_state_pending", "_ui_agent_state_cache", "_conversation_streams"):
        mapping = getattr(session, attr, None)
        if isinstance(mapping, dict):
            mapping.pop(owner, None)
    interrupted = getattr(session, "_interrupted_conversation_ids", None)
    if isinstance(interrupted, set):
        interrupted.discard(owner)
    guardian = session.__dict__.get("_conversation_guardian_hosts", {}).pop(owner, None)
    if guardian is not None:
        try:
            await guardian.aclose()
        except Exception as exc:
            logger.warning("Failed to close Guardian host for cleared/deleted %s: %s", owner, exc)
            errors.append("guardian_host")
    session.run_manager.forget_conversation(owner)

    from backend.agent.checkpoint import clear_checkpoints_for_conversation
    from backend.agent.runtime import (
        default_runtime_if_initialized,
        purge_persisted_conversation_runtime,
    )

    # These stores are independent and can contain hundreds of historical
    # session files. Run their bounded, lock-protected I/O concurrently off the
    # websocket event loop so one hard delete cannot freeze every renderer.
    async def clear_legacy_run_checkpoints() -> None:
        # Historical checkpoints are partitioned by websocket session, so a
        # hard delete may need to inspect hundreds of tiny directories. The
        # run fence above guarantees there are no remaining writers; finish
        # this secondary cleanup in a session-owned worker instead of making
        # the renderer wait on a legacy global scan.
        inner = asyncio.create_task(
            to_thread_cancel_safe(clear_checkpoints_for_conversation, owner)
        )
        try:
            removed = await asyncio.shield(inner)
        except asyncio.CancelledError:
            while not inner.done():
                try:
                    await asyncio.shield(inner)
                except asyncio.CancelledError:
                    continue
            with suppress(Exception):
                inner.result()
            raise
        except Exception as exc:
            logger.warning(
                "Failed to purge run_checkpoints for %s: %s",
                owner,
                exc,
            )
            if session.is_connected:
                await session.emit_command_result(
                    "conversation.delete",
                    "Conversation deleted, but legacy run checkpoints could not be removed.",
                    level="warning",
                    data={
                        "conversation_id": owner,
                        "cleanup_errors": ["run_checkpoints"],
                    },
                )
            return
        logger.info(
            "Deferred run checkpoint cleanup removed %d record(s) for %s",
            int(removed or 0),
            owner,
        )

    checkpoint_cleanup_task = asyncio.create_task(
        clear_legacy_run_checkpoints(),
        name=f"conversation-checkpoint-cleanup:{owner}",
    )
    # The immediate result reports the state at command completion. The
    # historical cross-session scan is deliberately deferred, so zero records
    # have been synchronously removed and one cleanup worker remains pending.
    counts["run_checkpoints"] = 0
    counts["run_checkpoints_pending"] = 1
    if cleanup_owner is not None:
        retain_cleanup_task(checkpoint_cleanup_task, cleanup_owner)
    else:
        session.command_dispatcher.track_command_task(checkpoint_cleanup_task)

    cleanup_actions: list[tuple[str, Any]] = [
        ("code_memory", session.conversation_runtime.forget_code_store),
        ("file_checkpoints", session.checkpoint_manager.delete_for_conversation),
        ("attachments", session.attachment_store.delete_for_conversation),
        ("artifacts", session.artifact_store.delete_for_conversation),
        ("forks", session.fork_registry.delete_for_conversation_across_sessions),
    ]
    client_queue = getattr(session.run_manager, "durable_client_commands", None)
    if client_queue is not None:
        from backend.ws.durable_user_queue import delete_client_results_for_conversation

        cleanup_actions.append(("command_results", lambda conversation_id:
            delete_client_results_for_conversation(client_queue.path.parent, conversation_id)))
    runtime = default_runtime_if_initialized()
    if runtime is None:
        def purge_cold_runtime(cid: str) -> dict[str, Any]:
            try:
                if preserve_message_board:
                    return purge_persisted_conversation_runtime(
                        cid, permanent_message_board_delete=False
                    )
                return purge_persisted_conversation_runtime(cid)
            except RuntimeError:
                # Another chat may publish the process runtime after the
                # cold probe, before this disk worker reaches its lease gate.
                live_runtime = default_runtime_if_initialized()
                if live_runtime is None:
                    raise
                if preserve_message_board:
                    return live_runtime.purge_conversation(
                        cid, permanent_message_board_delete=False
                    )
                return live_runtime.purge_conversation(cid)

        cleanup_actions.append(("agent_runtime", purge_cold_runtime))

    cleanup_task = asyncio.ensure_future(asyncio.gather(
        *(asyncio.to_thread(action, owner) for _, action in cleanup_actions),
        return_exceptions=True,
    ))
    cleanup_completed = await await_with_deadline(
        cleanup_task,
        timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
        label=f"secondary cleanup for conversation {owner}",
        owner=cleanup_owner,
    )
    cleanup_results = (
        list(cleanup_task.result())
        if cleanup_completed
        else []
    )
    if not cleanup_completed:
        errors.append("secondary_cleanup")
    runtime_records: dict[str, Any] | None = None
    for (name, _), result in zip(cleanup_actions, cleanup_results):
        if isinstance(result, BaseException):
            logger.warning("Failed to purge %s for %s: %s", name, owner, result)
            errors.append(name)
            continue
        if name == "agent_runtime":
            runtime_records = dict(result or {})
        else:
            counts[name] = int(result or 0)

    try:
        counts["diagnostics"] = int(
            session.diagnostic_store.delete_for_conversation(owner)
        )
    except Exception as exc:
        logger.warning("Failed to purge diagnostics for %s: %s", owner, exc)
        errors.append("diagnostics")

    try:
        from backend.services.goal_attachment_service import cleanup_goal_attachments_for_conversation

        counts["goal_attachments"] = int(
            await to_thread_cancel_safe(
                cleanup_goal_attachments_for_conversation,
                conversation_id=owner,
            )
        )
    except Exception as exc:
        logger.warning("Failed to purge goal attachments for %s: %s", owner, exc)
        errors.append("goal_attachments")

    if runtime is not None:
        try:
            if preserve_message_board:
                runtime_records = await to_thread_cancel_safe(
                    runtime.purge_conversation,
                    owner,
                    permanent_message_board_delete=False,
                )
            else:
                runtime_records = await to_thread_cancel_safe(runtime.purge_conversation, owner)
        except Exception as exc:
            logger.warning("Failed to purge agent runtime for %s: %s", owner, exc)
            errors.append("agent_runtime")
    if runtime_records is not None:
        for receipt in runtime_records.get("cleanup_errors", []):
            errors.append(f"agent_runtime:{receipt['resource']}:{receipt['resource_id']}")
        if runtime_records.get("cleanup_pending"):
            counts["agent_runtime_cleanup_pending"] = 1
            if not runtime_records.get("cleanup_errors"):
                errors.append("agent_runtime:cleanup_pending")
        counts["agent_runs"] = len(runtime_records.get("run_ids", []))
        counts["subagents"] = len(runtime_records.get("subagent_ids", []))
        counts["swarm_tasks"] = len(runtime_records.get("task_ids", []))
        counts["swarm_messages"] = len(runtime_records.get("message_ids", []))
        counts["swarm_teams"] = len(runtime_records.get("team_ids", []))
    return counts, errors


async def _purge_conversation_replay_state(
    session: "WebSocketSession",
    conversation_id: str,
) -> tuple[dict[str, int], list[str]]:
    """Remove hard-deleted conversation events from live and dormant sessions."""

    from backend.ws.event_log import delete_replay_events_for_conversation

    owner = str(conversation_id or "").strip()
    counts: dict[str, int] = {}
    errors: list[str] = []
    cleanup_owner = _conversation_cleanup_owner(session, owner)
    live_sessions = _all_resource_sessions(session)
    live_paths: set[Path] = set()
    for owner_session in live_sessions:
        live_paths.add(owner_session.event_outbox.replay_path)
        try:
            replay_task = asyncio.create_task(
                owner_session.event_outbox.delete_conversation_events(owner)
            )
            completed = await await_with_deadline(
                replay_task,
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label=f"replay events for conversation {owner} in session {owner_session.session_id}",
                owner=_conversation_cleanup_owner(owner_session, owner) or cleanup_owner,
            )
            if not completed:
                errors.append(f"{owner_session.session_id}:replay_events")
                continue
            removed = int(replay_task.result())
            if removed:
                counts["replay_events"] = counts.get("replay_events", 0) + removed
        except Exception:
            logger.exception(
                "Failed to purge replay events for conversation %s in session %s",
                owner,
                owner_session.session_id,
            )
            errors.append(f"{owner_session.session_id}:replay_events")

    replay_root = session.event_outbox.replay_root
    try:
        excluded_paths = {path.resolve(strict=False) for path in live_paths}
        has_dormant_logs = replay_root.exists() and any(
            path.resolve(strict=False) not in excluded_paths
            for path in replay_root.glob("*.jsonl")
        )
        removed = 0
        if has_dormant_logs:
            dormant_task = asyncio.create_task(to_thread_cancel_safe(
                delete_replay_events_for_conversation,
                replay_root,
                owner,
                exclude_paths=live_paths,
            ))
            completed = await await_with_deadline(
                dormant_task,
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label=f"dormant replay events for conversation {owner}",
                owner=cleanup_owner,
            )
            if completed:
                removed = int(dormant_task.result())
            else:
                errors.append("dormant:replay_events")
        if removed:
            counts["dormant_replay_events"] = removed
    except Exception:
        logger.exception("Failed to purge dormant replay events for conversation %s", owner)
        errors.append("dormant:replay_events")

    # A renderer can reconnect while dormant files are scanned. A second live
    # pass catches any session object materialized during that await.
    known_session_ids = {id(item) for item in live_sessions}
    for owner_session in _all_live_sessions(session):
        if id(owner_session) in known_session_ids:
            continue
        try:
            replay_task = asyncio.create_task(
                owner_session.event_outbox.delete_conversation_events(owner)
            )
            completed = await await_with_deadline(
                replay_task,
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label=f"reconnected replay events for conversation {owner} in session {owner_session.session_id}",
                owner=_conversation_cleanup_owner(owner_session, owner) or cleanup_owner,
            )
            if not completed:
                errors.append(f"{owner_session.session_id}:replay_events")
                continue
            counts["replay_events"] = counts.get("replay_events", 0) + int(
                replay_task.result()
            )
        except Exception:
            logger.exception(
                "Failed to purge replay events after reconnect for conversation %s in session %s",
                owner,
                owner_session.session_id,
            )
            errors.append(f"{owner_session.session_id}:replay_events")
    return counts, errors


def _side_chat_source_fields(session: "WebSocketSession", request: Any, data: dict[str, Any]) -> tuple[dict[str, Any], Any]:
    """Fork reference history while delivery/runtime ownership stays with its source."""
    from backend.agent.extension_history import rewind_extension_state
    from backend.agent.plans import copy_plan_for_fork
    from backend.owner_scope import canonical_workspace_root

    existing = session.conversation_repo.get_conversation(request.conversation_id) if request.conversation_id else None
    if existing is not None:
        execution_cwd = str(existing.execution_cwd or existing.worktree_path or existing.workspace_root or "")
        if request.workspace_root and canonical_workspace_root(request.workspace_root) != canonical_workspace_root(execution_cwd):
            raise ValueError("Side chat workspace does not match its source conversation")
        return {
            "workspace_root": existing.workspace_root,
            "parent_conversation_id": request.source_conversation_id,
        }, None
    source = session.conversation_repo.get_conversation(request.source_conversation_id)
    if source is None:
        raise ValueError(f"Source conversation '{request.source_conversation_id}' not found")
    if source.archived:
        raise ValueError("Cannot create a side chat for an archived conversation")
    if session.ws_manager is not None and session.ws_manager.conversation_delete_fence(source.id):
        raise ValueError("The source conversation is being deleted")
    workspace = str(source.execution_cwd or source.worktree_path or source.workspace_root or "")
    if request.workspace_root and canonical_workspace_root(request.workspace_root) != canonical_workspace_root(workspace):
        raise ValueError("Side chat workspace does not match its source conversation")
    source_context = next((
        context.context_builder
        for owner in _all_resource_sessions(session)
        if (context := owner.run_manager.context_for(source.id)) is not None and context.context_builder is not None
    ), None)
    if source_context is not None:
        snapshot = source_context.fork_from(source_context.history_length - 1).export_snapshot()
    else:
        snapshot = copy.deepcopy(source.context_snapshot)
        history_length = len(snapshot.get("history", []))
        snapshot["extension_state"] = rewind_extension_state(
            snapshot.get("extension_state", {}), history_end=history_length, current_history_end=history_length,
        )
        snapshot["extension_cursor"] = {}
    _, copied_plan_path = copy_plan_for_fork(snapshot, snapshot, workspace or None)
    snapshot["side_conversation_boundary_index"] = len(snapshot.get("history", []))
    snapshot["side_conversation_mode"] = (
        "attached"
        if str(data.get("side_conversation_mode") or "").strip().lower() == "attached"
        else "temporary"
    )
    return {
        "transcript": copy.deepcopy(source.transcript), "context_snapshot": snapshot,
        "summary": source.summary, "workspace_root": workspace if source.workspace_root else "", "execution_cwd": workspace,
        "projectless_base": "",
        "projectless_output_dir": source.projectless_output_dir if not source.workspace_root else "",
        "projectless_browser_root": source.projectless_browser_root if not source.workspace_root else "",
        "git_branch": source.git_branch, "git_isolated": False, "worktree_path": "",
        "parent_conversation_id": source.id, "branch_kind": "side_chat",
        "parent_message_index": len(source.transcript) - 1 if source.transcript else None,
        "permission_mode": request.permission_mode if "permission_mode" in data else source.permission_mode,
        "agent_mode": request.agent_mode if "agent_mode" in data else source.agent_mode,
        "permission_deny_rules": list(source.permission_deny_rules),
        "permission_overrides": dict(source.permission_overrides), "model_selection": dict(source.model_selection),
        "memory_polluted": source.memory_polluted, "memory_pollution_sources": list(source.memory_pollution_sources),
    }, copied_plan_path


async def handle_conversation_create(
    session: "WebSocketSession", data: dict[str, Any], *, command: str = "conversation.create",
) -> bool:
    from backend.services.conversation_payload_service import (
        build_side_chat_created_data,
        build_conversation_switched_payload,
        parse_conversation_create_request,
    )

    request = parse_conversation_create_request(data)
    if request.error_event is not None:
        from backend.ws.command_results import emit_command_error

        await emit_command_error(
            session,
            command,
            request.error_event,
            data={"conversation_id": request.conversation_id or ""},
        )
        return True
    if request.workspace_required_error is not None:
        from backend.ws.command_results import emit_command_error
        await emit_command_error(
            session,
            command,
            request.workspace_required_error,
            data={"conversation_id": request.conversation_id or ""},
        )
        return True
    workspace_root = request.workspace_root
    execution_cwd = request.execution_cwd
    official_requested = "official_connection_id" in data or "official_model" in data
    if official_requested and (request.conversation_type != "main"
        or workspace_root.startswith("file:") or execution_cwd.startswith("file:")):
        from backend.ws.command_results import emit_command_error

        await emit_command_error(session, command, t_api("ws.official_agent_requires_local_workspace", locale=session_locale(session)), data={
            "conversation_id": request.conversation_id or "", "created": False, "activated": False,
        })
        return True
    source_fields, copied_plan_path = {}, None
    if request.conversation_type == "side_chat" and request.source_conversation_id:
        from backend.ws.command_results import emit_command_error

        try:
            source_fields, copied_plan_path = _side_chat_source_fields(session, request, data)
        except ValueError as exc:
            await emit_command_error(session, command, exc, data={
                "conversation_id": request.conversation_id or "", "source_conversation_id": request.source_conversation_id,
                "created": False, "activated": False,
            })
            return True
        workspace_root = source_fields["workspace_root"]
    from backend.services.conversation_permission_service import plan_permission_mode_update

    permission = plan_permission_mode_update(
        {"mode": source_fields.get("permission_mode", request.permission_mode)},
        config=session.config,
    )
    if permission.error_event is not None:
        from backend.agent.plans import cleanup_plan_file
        from backend.ws.command_results import emit_command_error

        cleanup_plan_file(copied_plan_path)
        await emit_command_error(session, command, permission.error_event,
                                 data={"conversation_id": request.conversation_id or ""})
        return True
    remote_activation = None
    if workspace_root.startswith("file:"):
        from fastapi import HTTPException
        from backend.environments.errors import ExecutorError
        from backend.workspace.executor_activation import prepare_executor_workspace_activation
        from backend.ws.command_results import emit_command_error

        try:
            remote_activation = await prepare_executor_workspace_activation(session, workspace_root)
        except (ExecutorError, ValueError, PermissionError, HTTPException) as exc:
            await emit_command_error(session, command, str(exc))
            return True
        workspace_root = execution_cwd = remote_activation.path_uri
    elif workspace_root:
        from backend.services.workspace_service import parse_workspace_activation_request
        from backend.ws.command_results import emit_command_error

        workspace = parse_workspace_activation_request(workspace_root)
        if workspace.error_event is not None:
            from backend.agent.plans import cleanup_plan_file

            cleanup_plan_file(copied_plan_path)
            await emit_command_error(session, command, workspace.error_event)
            return True
        workspace_root = str(workspace.project_path)
    if execution_cwd and remote_activation is None:
        execution_cwd = str(Path(execution_cwd).expanduser().resolve())
    if source_fields:
        git_branch = source_fields.get("git_branch", "")
    elif remote_activation is not None:
        git_branch = remote_activation.branch
    else:
        git_branch = await asyncio.to_thread(session.git_branch_for, Path(workspace_root)) if workspace_root and not request.git_isolated else ""

    try:
        initial_context_snapshot: dict[str, Any] = {}
        if request.environment_name:
            initial_context_snapshot["local_environment_name"] = request.environment_name
        if request.ephemeral:
            initial_context_snapshot["ephemeral"] = True
        if request.use_memories is not None:
            initial_context_snapshot["use_memories"] = request.use_memories
        creation_fields = dict(
            conversation_id=request.conversation_id,
            title=request.title,
            conversation_type=request.conversation_type,
            reuse_existing=request.conversation_type == "side_chat",
            creation_command_id=(
                f"{session.session_id}:{session.event_outbox.client_command_id}"
                if session.event_outbox.client_command_id else ""
            ),
            memory_mode=request.memory_mode,
            permission_mode=request.permission_mode,
            agent_mode=request.agent_mode,
            summary="",
            context_snapshot=initial_context_snapshot,
            workspace_root=workspace_root,
            execution_cwd=execution_cwd,
            projectless_base=request.projectless_base,
            initial_prompt=request.initial_prompt,
            sidebar_section_id=request.sidebar_section_id,
            git_branch=git_branch,
            git_isolated=request.git_isolated,
            ephemeral=request.ephemeral,
            model_selection=(
                {"provider": session.provider, "model": session.selected_model,
                 "reasoning_effort": str(session.config.llm.reasoning_effort or "")}
                if not session.active_conversation_id and getattr(session, "_model_override_active", False)
                else None
            ),
        )
        creation_fields.update(source_fields)
        if official_requested:
            from backend.services.official_agents_service import get_official_agents_service

            created = await get_official_agents_service().create_bound_conversation(
                session.conversation_repo, data.get("official_connection_id", ""), data.get("official_model", ""),
                reasoning_effort=data.get("official_reasoning_effort"),
                **creation_fields,
            )
        else:
            created = await to_thread_cancel_safe(
                session.conversation_repo.create_conversation,
                **creation_fields,
            )
    except ValueError as exc:
        from backend.agent.plans import cleanup_plan_file
        from backend.ws.command_results import emit_command_error

        cleanup_plan_file(copied_plan_path)
        if remote_activation is not None:
            await remote_activation.aclose()
        await emit_command_error(session, command, exc, data={
            "conversation_id": request.conversation_id or "",
            **({"created": False, "activated": False} if official_requested else {}),
        })
        return True
    except Exception:
        from backend.agent.plans import cleanup_plan_file

        cleanup_plan_file(copied_plan_path)
        if remote_activation is not None:
            await remote_activation.aclose()
        raise
    if remote_activation is not None:
        try:
            await remote_activation.bind(session, created)
        except (ExecutorError, ValueError, PermissionError) as exc:
            await to_thread_cancel_safe(session.conversation_repo.delete_conversation, created.id)
            await emit_command_error(session, command, str(exc), data={"created": False, "activated": False})
            return True
    if request.conversation_type == "side_chat" and request.source_conversation_id:
        try:
            session.attachment_store.share_for_conversation(request.source_conversation_id, created.id, created.execution_cwd)
            session.artifact_store.share_for_conversation(request.source_conversation_id, created.id, created.execution_cwd)
            for owner in _all_live_sessions(session):
                owner.diagnostic_store.share_for_conversation(request.source_conversation_id, created.id)
        except Exception as exc:
            from backend.ws.command_results import emit_command_error

            await emit_command_error(session, command, f"Side chat was created, but resource synchronization failed: {exc}", data={
                "conversation_id": created.id, "workspace_root": created.workspace_root,
                "source_conversation_id": request.source_conversation_id, "parent_conversation_id": created.parent_conversation_id,
                "conversation_type": created.conversation_type, "created": True, "activated": False,
                "reason": "resource_synchronization_failed",
            })
            return True
    if request.environment_name and workspace_root and remote_activation is None and not request.git_isolated:
        try:
            from backend.services.local_environment_settings import (
                resolve_environment_config_by_name,
                select_environment,
            )

            env_root = Path(workspace_root)
            resolved_env = await asyncio.to_thread(
                resolve_environment_config_by_name,
                env_root,
                request.environment_name,
            )
            if resolved_env is not None:
                await asyncio.to_thread(select_environment, env_root, str(resolved_env))
        except Exception:
            logger.warning(
                "Failed to bind requested local environment %r for workspace %s",
                request.environment_name,
                workspace_root,
                exc_info=True,
            )
    if request.git_isolated and not source_fields and not created.worktree_path:
        import inspect

        isolated_kwargs: dict[str, Any] = {"base_branch": request.base_branch}
        try:
            create_sig = inspect.signature(session.create_isolated_conversation_worktree)
            if request.include_uncommitted and "include_uncommitted" in create_sig.parameters:
                isolated_kwargs["include_uncommitted"] = True
            if request.environment_name and "environment_name" in create_sig.parameters:
                isolated_kwargs["environment_name"] = request.environment_name
        except (TypeError, ValueError):
            pass
        isolated = await session.create_isolated_conversation_worktree(
            created,
            **isolated_kwargs,
        )
        if isolated is None:
            # The isolation request failed and the lifecycle owner already
            # reported the concrete error.  Do not continue with a shared
            # workspace or emit a contradictory success result for the same
            # command.
            return True
        created = isolated
    activate = request.activate and session.session_lifecycle.foreground_navigation_is_current()
    if activate:
        from backend.services.workspace_service import conversation_execution_path

        if conversation_execution_path(created):
            activated = await session.switch_workspace_for_conversation(
                created, announce=False, wait_for_initialize=True, error_command=command,
            )
            if not activated:
                if session.session_lifecycle.foreground_navigation_is_current():
                    await to_thread_cancel_safe(session.conversation_repo.delete_conversation, created.id)
                    return True
                activate = False
        else:
            session.session_lifecycle.clear_workspace_runtime()
        activate = activate and session.session_lifecycle.foreground_navigation_is_current()
        previous_active_id = str(session.active_conversation_id or "").strip()
        if activate:
            session.active_conversation_id = created.id
            if session.ws_manager is not None and previous_active_id and previous_active_id != created.id:
                session.ws_manager.unobserve_conversation_stream(session, previous_active_id)
    is_hydrating = False
    if activate:
        is_hydrating = bool(
            session.load_active_conversation_snapshot(
                created.id,
                created.context_snapshot,
                snapshot_revision=created.revision,
                notify=True,
                defer_start=True,
            )
        )
        session.sync_permission_mode_with_active_conversation(source="conversation.create")
    if activate:
        # Activation is the causal event; inventory is only the subsequent
        # snapshot. Publish the authoritative switch first so a renderer can
        # never answer the list snapshot by switching the backend back to the
        # conversation that was active before creation.
        if session.ws_manager is not None:
            await session.ws_manager.observe_conversation_stream(session, created.id)
        await session.send_payload(
            await asyncio.to_thread(build_conversation_switched_payload,
                created,
                is_hydrating=is_hydrating,
                runtime_snapshot=session.runtime_snapshot(),
                artifact_store=session.artifact_store,
            ),
            log_context="conversation.switched",
        )
        if is_hydrating and session.session_lifecycle.foreground_navigation_is_current():
            session.start_active_conversation_hydration(created.id)
    projection_errors = await _broadcast_conversation_lists(session)
    await session.emit_command_result(
        command,
        (
            "Conversation created, but one or more windows need to resynchronize."
            if projection_errors
            else "Conversation created."
        ),
        level="warning" if projection_errors else "success",
        data={
            "conversation_id": created.id,
            "workspace_root": created.workspace_root,
            "execution_cwd": created.execution_cwd or created.worktree_path or created.workspace_root,
            "conversation_type": created.conversation_type,
            **(build_side_chat_created_data(created, request.source_conversation_id)
               if request.conversation_type == "side_chat" else {}),
            "revision": int(getattr(created, "revision", 0) or 0),
            "created": True,
            "activated": activate,
            "projection_errors": projection_errors,
        },
    )
    return True


def _clone_conversation_with_resources(session: "WebSocketSession", source_id: str, **options):
    # The worker owns the complete copy: cancellation must not leave a durable
    # attached thread before its uploaded resources have been retained.
    clone = session.conversation_repo.clone_conversation(source_id, **options)
    if clone is None:
        return None, None
    workspace_root = str(clone.execution_cwd or clone.worktree_path or clone.workspace_root or "")
    try:
        session.attachment_store.share_for_conversation(source_id, clone.id, workspace_root)
        session.artifact_store.share_for_conversation(source_id, clone.id, workspace_root)
        session.diagnostic_store.share_for_conversation(source_id, clone.id)
    except Exception as exc:
        cleanup_errors = []
        for store in (session.attachment_store, session.artifact_store, session.diagnostic_store):
            try:
                store.delete_for_conversation(clone.id)
            except Exception as cleanup_error:
                cleanup_errors.append(cleanup_error)
        session.conversation_repo.delete_conversation(clone.id)
        if cleanup_errors:
            return None, f"{exc}; resource rollback errors: {'; '.join(str(error) for error in cleanup_errors)}"
        return None, str(exc)
    return clone, None


async def handle_conversation_clone(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    """Clone a persisted session without sharing mutable state or worktree ownership."""
    from backend.services.conversation_payload_service import build_conversation_switched_payload
    from backend.ws.client_command_log import _clean_command_id

    attach_to_source = data.get("attach_to_source", False)
    if not isinstance(attach_to_source, bool):
        raise ValueError("attach_to_source must be boolean")
    if attach_to_source and (data.get("ephemeral") or data.get("defer_goal_continuation")):
        raise ValueError("attach_to_source cannot be combined with ephemeral or defer_goal_continuation")
    source_id = str(data.get("conversation_id") or session.active_conversation_id or "").strip()
    source = await to_thread_cancel_safe(session.conversation_repo.get_conversation_summary, source_id) if source_id else None
    if source is None:
        await emit_conversation_not_found(session, source_id)
        return True
    if _conversation_has_active_run(session, source.id):
        await session.emit_command_result(
            "conversation.clone",
            "Cannot clone a conversation while its agent run is active.",
            level="warning",
            data={"conversation_id": source.id, "reason": "run_active"},
        )
        return True
    title = str(data.get("title") or "").strip() or None
    activation_requested = bool(data.get("activate"))
    command_id = _clean_command_id(data.get("client_command_id"))
    idempotency_key = f"{session.session_id}:{command_id}" if command_id else ""
    try:
        clone, resource_error = await to_thread_cancel_safe(_clone_conversation_with_resources, session, source.id, title=title,
            idempotency_key=idempotency_key, activate=activation_requested, attach_to_source=attach_to_source)
    except ConversationLifecycleBusyError as exc:
        await session.emit_command_result("conversation.clone", str(exc), level="error",
            data={"conversation_id": source.id, "reason": "lifecycle_in_use", "retryable": True})
        return True
    if resource_error is not None:
        await session.emit_command_result(
            "conversation.clone",
            f"The conversation copy could not retain its attachments: {resource_error}",
            level="error",
            data={"conversation_id": source.id, "reason": "attachment_clone_failed"},
        )
        return True
    if clone is None:
        await emit_conversation_not_found(session, source.id)
        return True
    activated = False
    if activation_requested:
        previous_active_id = session.active_conversation_id
        session.active_conversation_id = clone.id
        if await session.switch_workspace_for_conversation(clone, announce=False):
            if session.ws_manager is not None:
                if previous_active_id and previous_active_id != clone.id:
                    session.ws_manager.unobserve_conversation_stream(session, previous_active_id)
                await session.ws_manager.observe_conversation_stream(session, clone.id)
            is_hydrating = session.load_active_conversation_snapshot(
                clone.id, clone.context_snapshot, snapshot_revision=clone.revision, notify=True, defer_start=True,
            )
            session.sync_permission_mode_with_active_conversation(source="conversation.clone")
            await session.send_payload(
                await asyncio.to_thread(build_conversation_switched_payload,
                    clone,
                    is_hydrating=is_hydrating,
                    runtime_snapshot=session.runtime_snapshot(),
                    artifact_store=session.artifact_store,
                ),
                log_context="conversation.switched",
            )
            if is_hydrating:
                session.start_active_conversation_hydration(clone.id)
            activated = True
        else:
            session.active_conversation_id = previous_active_id
    projection_errors = await _broadcast_conversation_lists(session)
    await session.emit_command_result(
        "conversation.clone",
        (
            f"Cloned conversation as {clone.title}, but its workspace could not be activated."
            if activation_requested and not activated
            else f"Cloned conversation as {clone.title}, but one or more windows need to resynchronize."
            if projection_errors
            else f"Cloned conversation as {clone.title}."
        ),
        level="warning" if projection_errors or (activation_requested and not activated) else "success",
        data={
            "conversation_id": clone.id,
            "source_conversation_id": source.id,
            "branch_kind": clone.branch_kind,
            "attached_to_thread_id": clone.attached_to_thread_id,
            "activated": activated,
            "projection_errors": projection_errors,
        },
    )
    return True


async def handle_conversation_export(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    source_id = str(data.get("conversation_id") or session.active_conversation_id or "").strip()
    record = (
        await to_thread_cancel_safe(session.conversation_repo.get_conversation, source_id)
        if source_id
        else None
    )
    if record is None:
        await emit_conversation_not_found(session, source_id)
        return True
    include_descendants = bool(data.get("include_descendants", True))
    payload = session.conversation_repo.export_conversation_tree(
        source_id,
        include_descendants=include_descendants,
    )
    if payload is None:
        await emit_conversation_not_found(session, source_id)
        return True
    content = json.dumps(payload, ensure_ascii=False, indent=2)
    # Keep a single export from monopolizing the WebSocket replay buffer.
    if len(content.encode("utf-8")) > 25 * 1024 * 1024:
        await session.emit_command_result(
            "conversation.export",
            "Export is larger than 25 MiB; narrow the tree and try again.",
            level="warning",
            data={"conversation_id": source_id, "reason": "export_too_large"},
        )
        return True
    safe_id = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in source_id)
    await session.emit_command_result(
        "conversation.export",
        "Conversation export is ready to download.",
        level="success",
        data={
            "conversation_id": source_id,
            "filename": f"minicode-{safe_id}.json",
            "mime_type": "application/json;charset=utf-8",
            "content": content,
            "conversation_count": len(payload.get("conversations") or []),
        },
    )
    return True


async def handle_conversation_switch(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.conversations.models import ConversationRecord

    conversation_id = str(data.get("conversation_id", ""))
    from backend.services.conversation_projection_service import recover_persisted_conversation_projections

    async with session._conversation_projection_lock(conversation_id):
        await recover_persisted_conversation_projections(session.conversation_repo, conversation_id=conversation_id)
    view = await asyncio.to_thread(session.conversation_repo.get_conversation_view, conversation_id)
    if view is None:
        await emit_conversation_not_found(session, conversation_id)
        return True
    if view.get("conversation_type", "main") != "main":
        await session.emit_command_result(
            "conversation.switch",
            "Side chats cannot become the active main conversation.",
            level="warning",
            data={"conversation_id": conversation_id, "reason": "side_chat"},
        )
        return True
    if view.get("archived"):
        await session.send_conversation_list()
        await session.emit_command_result(
            "conversation.switch",
            "Restore this conversation from the archive before switching to it.",
            level="warning",
            data={"conversation_id": conversation_id, "reason": "archived"},
        )
        return True
    from backend.services.conversation_payload_service import restore_tool_artifact_sources
    view = await asyncio.to_thread(restore_tool_artifact_sources, view, session.artifact_store)
    await to_thread_cancel_safe(ensure_conversation_upload_paths, session, view)
    target = ConversationRecord.from_dict(view)
    if not session.session_lifecycle.foreground_navigation_is_current():
        await session.emit_command_result("conversation.switch", "A newer selection replaced this request.", level="warning",
                                          data={"conversation_id": conversation_id, "activated": False, "superseded": True})
        return True
    if not await session.switch_workspace_for_conversation(target, announce=True, error_command="conversation.switch"):
        return True
    recover_bg = getattr(
        getattr(session, "session_lifecycle", None),
        "recover_orphaned_background_commands_for_conversation",
        None,
    )
    if callable(recover_bg):
        await recover_bg(target.id)
    await _publish_conversation_switch(session, target, view, data)
    return True


async def _publish_conversation_switch(
    session: "WebSocketSession", target: Any, view: dict[str, Any], data: dict[str, Any],
) -> None:
    from datetime import UTC, datetime
    from backend.config import load_config
    from backend.services.conversation_payload_service import restore_tool_artifact_sources

    async def refresh_selection(owner: str) -> bool:
        previous_config = session.config
        workspace = session.session_lifecycle.workspace_root_for_conversation()
        config = await to_thread_cancel_safe(load_config, cwd=workspace, resolve_credentials=False)
        if owner != session.active_conversation_id or not session.session_lifecycle.foreground_navigation_is_current():
            return False
        if session.config is previous_config:
            session.refresh_llm_selection(config_snapshot=config)
        return True

    if not session.session_lifecycle.foreground_navigation_is_current():
        await session.emit_command_result("conversation.switch", "A newer selection replaced this request.", level="warning",
                                          data={"conversation_id": target.id, "activated": False, "superseded": True})
        return
    previous_active_id = str(session.active_conversation_id or "").strip()
    session.active_conversation_id = target.id
    if session.ws_manager is not None and previous_active_id and previous_active_id != target.id:
        session.ws_manager.unobserve_conversation_stream(session, previous_active_id)
    session.permission_context = session.permission_context_for_conversation(target, source="conversation.switch")
    if not await refresh_selection(target.id):
        return
    initial_view_delivered = False
    initial_connection_generation = session.connection_generation
    stream_observed = False

    async def restored(owner: str) -> None:
        if owner != session.active_conversation_id or not session.session_lifecycle.foreground_navigation_is_current():
            return
        error = session.conversation_runtime.hydration_error
        if error is not None:
            await session._on_conversation_hydration_complete(owner)
            if owner == session.active_conversation_id and session.session_lifecycle.foreground_navigation_is_current():
                session.session_lifecycle.schedule_runtime_capabilities(source="workspace.activate.conversation.switch")
            return
        generation = session.conversation_runtime._hydration_generation
        if data.get("_reconcile_agent_state", True):
            await session.reconcile_persisted_ui_agent_state(owner)
        if not await refresh_selection(owner):
            return
        boundary = session.ws_manager.conversation_stream_lock(owner) if session.ws_manager is not None else nullcontext()
        async with boundary:
            current_view = await asyncio.to_thread(session.conversation_repo.get_conversation_view, owner)
            if current_view is not None:
                current_view = await asyncio.to_thread(restore_tool_artifact_sources, current_view, session.artifact_store)
                await to_thread_cancel_safe(ensure_conversation_upload_paths, session, current_view)
            if owner != session.active_conversation_id or generation != session.conversation_runtime._hydration_generation or not session.session_lifecycle.foreground_navigation_is_current():
                return
            runtime_snapshot = session.runtime_snapshot(include_capabilities=False)
            if owner != session.active_conversation_id:
                return
            # The receiver already has this exact public view. Keep the ready
            # notification small, but resend after changes or a lost connection.
            same_view = (initial_view_delivered
                         and initial_connection_generation == session.connection_generation
                         and current_view == view)
            session.session_lifecycle.finish_foreground_navigation()
            await session.send_payload({"type": "conversation.switched", "conversation_id": owner,
                                        **({} if same_view else {"conversation": current_view}), "is_hydrating": False,
                                        **({"capabilities_deferred": True} if data.get("defer_runtime_capabilities") else {"capabilities_pending": True}),
                                        "session": runtime_snapshot,
                                        "snapshot_at": datetime.now(UTC).isoformat().replace("+00:00", "Z")},
                                       log_context="conversation.switched", wait_for_delivery=False)
        from backend.ws.model_prewarm import schedule_model_prewarm

        schedule_model_prewarm(session, owner)
        if (not data.get("defer_runtime_capabilities") and owner == session.active_conversation_id
                and session.session_lifecycle.foreground_navigation_is_current()):
            session.session_lifecycle.schedule_runtime_capabilities(source="workspace.activate.conversation.switch")
        if data.get("_reemit_pending", True):
            await session.reemit_pending_state(
                conversation_id=owner,
                observe=not stream_observed,
            )

    # Empty transcripts are common for the first message of a new draft. Load
    # their actual checkpoint once under the same projection boundary used by
    # normal hydration; short checkpoints need no background continuation.
    pending_hydration = True
    if view.get("message_count") == 0:
        record = await asyncio.to_thread(session.conversation_repo.get_conversation_for_resume, target.id)
        if target.id != session.active_conversation_id or not session.session_lifecycle.foreground_navigation_is_current():
            return
        if record is not None:
            async with session._conversation_projection_lock(target.id):
                if target.id != session.active_conversation_id or not session.session_lifecycle.foreground_navigation_is_current():
                    return
                pending_hydration = session.conversation_runtime.load_active_conversation_snapshot(
                    target.id, record.context_snapshot, snapshot_revision=record.revision,
                    notify=True, on_hydration_complete=restored, defer_start=True,
                )
            if not pending_hydration:
                if session.ws_manager is not None:
                    await session.ws_manager.observe_conversation_stream(session, target.id)
                    stream_observed = True
                await restored(target.id)
                return
    else:
        record = None
    if record is None:
        session.conversation_runtime.defer_repository_hydration(target.id, on_hydration_complete=restored)
    session.session_lifecycle.finish_foreground_navigation()
    initial_view_delivered = await session.send_payload({"type": "conversation.switched", "conversation_id": target.id,
                                "conversation": view, "is_hydrating": True, "context_pending": True,
                                "session": session.runtime_snapshot(include_capabilities=False),
                                "snapshot_at": datetime.now(UTC).isoformat().replace("+00:00", "Z")}, log_context="conversation.switched")
    if session.session_lifecycle.foreground_navigation_is_current() and session.active_conversation_id == target.id:
        if session.ws_manager is not None:
            await session.ws_manager.observe_conversation_stream(session, target.id)
            stream_observed = True
        session.start_active_conversation_hydration(target.id)


def _clear_context_builder(session: "WebSocketSession", *, reason: str) -> None:
    """Clear the reusable prompt context or fail the lifecycle transition.

    ContextBuilder is reused between conversations.  Treating a failed clear
    as success lets the next conversation inherit the previous transcript and
    tool-result state, which is worse than surfacing the transition failure.
    """

    clear = getattr(getattr(session, "context_builder", None), "clear", None)
    if not callable(clear):
        error = RuntimeError("The session context builder does not expose clear()")
        logger.error("Cannot clear session context during %s", reason)
        raise error
    try:
        clear()
    except Exception as exc:
        logger.exception("Failed to clear session context during %s", reason)
        raise RuntimeError(f"Failed to clear session context during {reason}") from exc


def _clear_active_conversation_runtime(session: "WebSocketSession") -> None:
    previous_active_id = str(session.active_conversation_id or "").strip()
    _clear_context_builder(session, reason="active conversation reset")
    try:
        session.session_lifecycle.clear_workspace_runtime()
    except Exception as exc:
        logger.exception("Failed to clear workspace runtime during active conversation reset")
        raise RuntimeError(
            "Failed to clear workspace runtime during active conversation reset"
        ) from exc
    session.active_conversation_id = None
    if session.ws_manager is not None and previous_active_id:
        session.ws_manager.unobserve_conversation_stream(session, previous_active_id)


async def _activate_conversation_or_blank(
    session: "WebSocketSession",
    preferred_id: str | None = None,
    *,
    reconcile_agent_state: bool = True,
    conversation_summaries: list[Any] | None = None,
) -> None:
    from backend.services.conversation_payload_service import (
        choose_conversation_activation_target,
    )

    previous_active_id = session.active_conversation_id
    previous_active = (
        await to_thread_cancel_safe(
            choose_conversation_activation_target, session.conversation_repo, previous_active_id,
        )
        if previous_active_id else None
    )
    target = await to_thread_cancel_safe(
        choose_conversation_activation_target, session.conversation_repo, preferred_id,
        conversations=conversation_summaries,
    )
    if not session.session_lifecycle.foreground_navigation_is_current():
        return
    if target is None:
        if not preferred_id or previous_active is None:
            _clear_active_conversation_runtime(session)
        return

    from backend.conversations.models import ConversationRecord

    view = await asyncio.to_thread(session.conversation_repo.get_conversation_view, target.id)
    from backend.services.conversation_payload_service import restore_tool_artifact_sources
    view = await asyncio.to_thread(restore_tool_artifact_sources, view, session.artifact_store)
    if not session.session_lifecycle.foreground_navigation_is_current():
        return
    target = ConversationRecord.from_dict(view)
    if not await session.switch_workspace_for_conversation(target, announce=True):
        if not session.session_lifecycle.foreground_navigation_is_current():
            return
        if previous_active is not None:
            return
        # The previous owner is gone. Keep the fallback transcript available,
        # with no workspace tools until its directory can be opened or trusted.
        session.session_lifecycle.clear_workspace_runtime()
    await _publish_conversation_switch(
        session, target, view, {"_reconcile_agent_state": reconcile_agent_state},
    )


async def handle_conversation_list(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    if "known_conversation_ids" in data:
        session._directory_known_ids = set(data["known_conversation_ids"])
        store_id = await asyncio.to_thread(session.conversation_repo.store_instance_id)
        session._directory_inventory_revision = (data.get("known_inventory_revision", 0)
            if data.get("known_inventory_instance_id") == store_id else 0)
    preferred = str(data.get("preferred_conversation_id") or "").strip()
    if preferred:
        await _activate_conversation_or_blank(session, preferred)
    elif session.active_conversation_id:
        active = await to_thread_cancel_safe(
            session.conversation_repo.get_conversation_summary,
            session.active_conversation_id,
        )
        if active is None or getattr(active, "archived", False):
            await _activate_conversation_or_blank(session)
    await session.send_conversation_list()
    return True


async def handle_conversation_rename(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.agent.side_conversation import is_temporary_side_chat_record
    from backend.services.conversation_payload_service import parse_conversation_rename_request

    request = parse_conversation_rename_request(data)
    existing = await to_thread_cancel_safe(
        session.conversation_repo.get_conversation_summary, request.conversation_id
    )
    if is_temporary_side_chat_record(existing):
        from backend.ws.command_results import emit_command_error

        await emit_command_error(
            session,
            "conversation.rename",
            "Temporary side conversations cannot be renamed.",
            data={"conversation_id": request.conversation_id, "reason": "temporary_side_chat"},
        )
        return True
    try:
        updated = await to_thread_cancel_safe(
            session.conversation_repo.rename_conversation, request.conversation_id, request.title,
        )
    except ValueError as exc:
        from backend.ws.command_results import emit_command_error

        await emit_command_error(session, "conversation.rename", exc, data={
            "conversation_id": request.conversation_id, "reason": "empty_name",
        })
        return True
    if updated is None:
        await emit_conversation_not_found(session, request.conversation_id)
        from backend.ws.command_results import emit_command_error

        await emit_command_error(
            session,
            "conversation.rename",
            f"Conversation '{request.conversation_id}' not found",
            data={"conversation_id": request.conversation_id},
        )
        return True
    projection_errors = await _broadcast_conversation_lists(session)
    await session.emit_command_result(
        "conversation.rename",
        (
            "Conversation renamed, but one or more windows need to resynchronize."
            if projection_errors
            else "Conversation renamed."
        ),
        level="warning" if projection_errors else "success",
        data={
            "conversation_id": updated.id,
            "title": updated.title,
            "revision": int(getattr(updated, "revision", 0) or 0),
            "projection_errors": projection_errors,
        },
    )
    return True


async def handle_conversation_archive(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.conversation_payload_service import parse_conversation_archive_request
    from backend.ws.command_results import emit_command_error

    try:
        request = parse_conversation_archive_request(data)
    except ValueError as exc:
        await emit_command_error(session, "conversation.archive", exc)
        return True
    conversation_id = request.conversation_id
    target = await to_thread_cancel_safe(
        session.conversation_repo.get_conversation_summary, conversation_id,
    )
    if target is None:
        await emit_conversation_not_found(session, conversation_id)
        await emit_command_error(
            session,
            "conversation.archive",
            f"Conversation '{conversation_id}' not found",
            data={"conversation_id": conversation_id},
        )
        return True

    from backend.tasks.scheduler import scheduler_for_archive

    scheduler = scheduler_for_archive(session.conversation_repo)
    try:
        return await _archive_conversation(session, request, target, data, scheduler)
    finally:
        if scheduler is not None:
            scheduler.end_conversation_delete(conversation_id)


async def _archive_conversation(
    session: "WebSocketSession", request: "ConversationArchiveRequest", target: Any,
    data: dict[str, Any], scheduler: "TaskScheduler | None",
) -> bool:
    from backend.preview.launcher import stop_preview_launches_for_conversation
    from backend.services.conversation_payload_service import build_blank_conversation_switched_payload
    from backend.tasks.scheduler import commit_conversation_archive

    conversation_id = request.conversation_id
    owner_sessions = _all_resource_sessions(session)
    cleanup_owner = _conversation_cleanup_owner(session, conversation_id)
    try:
        scheduler_stopped = scheduler is None or await await_with_deadline(
            scheduler.suspend_for_conversation(conversation_id),
            timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
            label=f"scheduled work for archived conversation {conversation_id}",
            owner=cleanup_owner,
        )
    except RuntimeError as exc:
        logger.info("Conversation %s archive schedules did not settle: %s", conversation_id, exc)
        scheduler_stopped = False
    runs_stopped = await asyncio.gather(*(
        _stop_conversation_run(owner, conversation_id, reason="conversation_archived")
        for owner in owner_sessions
    ))
    app_server_stopped = await _stop_conversation_app_server_turns(
        session,
        conversation_id,
        operation="archived",
    )
    if not scheduler_stopped or not all(runs_stopped) or not app_server_stopped:
        await session.emit_command_result(
            "conversation.archive",
            t_api("ws.archive.tasks_exiting", locale=session_locale(session)),
            level="error",
            data={
                "conversation_id": conversation_id,
                "reason": "run_still_active",
                "retryable": True,
            },
        )
        return True

    mutation_claim = _try_claim_conversation_mutation(
        session,
        conversation_id,
        operation="archive",
    )
    if mutation_claim is None:
        await session.emit_command_result(
            "conversation.archive",
            t_api("ws.archive.tasks_active", locale=session_locale(session)),
            level="error",
            data={
                "conversation_id": conversation_id,
                "reason": "run_active",
                "retryable": True,
            },
        )
        return True
    try:
        background_commands = [
            (owner, command)
            for owner in owner_sessions
            for command in owner.background_manager.list_commands(include_completed=True, conversation_id=conversation_id)
            if command["status"] == "running" or command.get("cleanup_pending")
        ]
        try:
            resources_stopped = await await_with_deadline(
                asyncio.gather(
                    *(owner.background_manager.cancel(command["command_id"], conversation_id=conversation_id)
                      for owner, command in background_commands),
                    *(owner.terminal_manager.destroy_sessions_for_conversation(conversation_id)
                      for owner in owner_sessions),
                    stop_preview_launches_for_conversation(conversation_id),
                ),
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label=f"resources for archived conversation {conversation_id}",
                owner=cleanup_owner,
            )
        except RuntimeError as exc:
            logger.info("Conversation %s archive resources did not settle: %s", conversation_id, exc)
            resources_stopped = False
        # Scheduled writers are fenced and drained above. Definitions must stay
        # intact until every resource and native window accepts the archive.
        remaining_resources = {
            name: count for name, count in _conversation_activity_blockers(session, conversation_id).items()
            if count > 0 and name != "scheduled_tasks"
        }
        if not resources_stopped or remaining_resources:
            await session.emit_command_result(
                "conversation.archive",
                t_api("ws.archive.resources_exiting", locale=session_locale(session)),
                level="error",
                data={"conversation_id": conversation_id, "reason": "runtime_resource_active",
                      "resources": remaining_resources, "retryable": True},
            )
            return True
        if data.get("client_resource_cleanup") is True:
            for owner in owner_sessions:
                if not owner.is_connected:
                    continue
                response = await _request_conversation_resource_cleanup(owner, target, operation="archive")
                if response.get("action") != "approve":
                    await session.emit_command_result(
                        "conversation.archive", response.get("guidance") or t_api("ws.archive.client_terminal_exiting", locale=session_locale(session)),
                        level="error", data={"conversation_id": conversation_id,
                                             "reason": response.get("reason") or "client_resource_active", "retryable": True},
                    )
                    return True
        if not await _close_conversation_mcp_apps(session, conversation_id):
            await session.emit_command_result(
                "conversation.archive",
                t_api("ws.archive.mcp_app_exiting", locale=session_locale(session)),
                level="error",
                data={
                    "conversation_id": conversation_id,
                    "reason": "mcp_app_active",
                    "retryable": True,
                },
            )
            return True
        updated = await commit_conversation_archive(session.conversation_repo, conversation_id, scheduler)
        if updated is None:
            await emit_conversation_not_found(session, conversation_id)
            from backend.ws.command_results import emit_command_error

            await emit_command_error(
                session,
                "conversation.archive",
                f"Conversation '{conversation_id}' not found",
                data={"conversation_id": conversation_id},
            )
            return True
        fallback_errors: list[str] = []
        home_activated = False
        home_superseded = request.archive_navigation == "home" and not session.session_lifecycle.foreground_navigation_is_current()
        if request.archive_navigation == "home" and not home_superseded:
            try:
                _clear_active_conversation_runtime(session)
                published = await session.send_payload(
                    {**build_blank_conversation_switched_payload(session.runtime_snapshot()), "archive_navigation": "home"},
                    log_context="conversation.switched",
                )
                if published is False:
                    raise RuntimeError("Archive home projection could not be published")
                home_activated = True
            except Exception:
                logger.exception("Failed to publish archive home for session %s", session.session_id)
                fallback_errors.append(str(session.session_id))
        for owner_session in _all_live_sessions(session):
            if owner_session is session and request.archive_navigation == "home":
                continue
            if owner_session.active_conversation_id != conversation_id:
                continue
            try:
                await _activate_conversation_or_blank(owner_session)
            except Exception:
                logger.exception(
                    "Failed to activate a fallback after archiving %s for session %s",
                    conversation_id,
                    owner_session.session_id,
                )
                fallback_errors.append(str(owner_session.session_id))
        _schedule_long_term_memory_forgetting(session, updated)
        broadcast_errors = await _broadcast_conversation_lists(session, archive_navigation=request.archive_navigation)
        projection_errors = list(dict.fromkeys([*fallback_errors, *broadcast_errors]))
        if session.ws_manager is not None:
            if not await session.ws_manager.unload_conversation_execution(conversation_id, reason="conversation_archived"):
                projection_errors.append("execution_unload")
        await session.emit_command_result(
            "conversation.archive",
            (
                t_api("ws.archive.completed_resync_needed", locale=session_locale(session))
                if projection_errors
                else t_api("ws.archive.completed", locale=session_locale(session))
            ),
            level="warning" if projection_errors else "success",
            data={
                "conversation_id": conversation_id,
                "archived": True,
                "revision": int(getattr(updated, "revision", 0) or 0),
                "projection_errors": projection_errors,
                **({"archive_navigation": "home", "home_activated": home_activated, "superseded": home_superseded}
                   if request.archive_navigation == "home" else {}),
            },
        )
        return True
    finally:
        _release_conversation_mutation(mutation_claim)


async def handle_conversation_unarchive(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    conversation_id = str(data.get("conversation_id", ""))
    restore_pin = data.get("restore_pin")
    if restore_pin is not None and not isinstance(restore_pin, bool):
        from backend.ws.command_results import emit_command_error
        await emit_command_error(session, "conversation.unarchive", "restore_pin must be a boolean",
            data={"conversation_id": conversation_id})
        return True
    before_conversation_id = data.get("before_conversation_id")
    if before_conversation_id is not None and not isinstance(before_conversation_id, str):
        from backend.ws.command_results import emit_command_error
        await emit_command_error(session, "conversation.unarchive", "before_conversation_id must be a string",
            data={"conversation_id": conversation_id})
        return True
    updated = await to_thread_cancel_safe(session.conversation_repo.set_archived, conversation_id, False)
    if updated is None:
        await emit_conversation_not_found(session, conversation_id)
        from backend.ws.command_results import emit_command_error
        await emit_command_error(
            session,
            "conversation.unarchive",
            f"Conversation '{conversation_id}' not found",
            data={"conversation_id": conversation_id},
        )
        return True
    if restore_pin and getattr(updated, "pinned", False) and before_conversation_id is not None:
        pinned_record = await to_thread_cancel_safe(
            session.conversation_repo.set_conversation_pinned,
            conversation_id,
            True,
            before_conversation_id=before_conversation_id,
        )
        if pinned_record is not None:
            updated = pinned_record
    projection_errors = await _broadcast_conversation_lists(session)
    await session.emit_command_result(
        "conversation.unarchive",
        (
            "Conversation restored from the archive, but one or more windows need to resynchronize."
            if projection_errors
            else "Conversation restored from the archive."
        ),
        level="warning" if projection_errors else "success",
        data={
            "conversation_id": conversation_id,
            "archived": False,
            "pinned": bool(getattr(updated, "pinned", False)),
            "revision": int(getattr(updated, "revision", 0) or 0),
            "projection_errors": projection_errors,
        },
    )
    return True


async def handle_conversation_delete(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.conversation_payload_service import parse_conversation_delete_request

    try:
        request = parse_conversation_delete_request(data)
    except ValueError as exc:
        await session.emit_command_result(
            "conversation.delete", str(exc), level="error",
            data={"conversation_id": str(data.get("conversation_id") or "").strip(),
                  "deleted": False, "reason": "invalid_request"},
        )
        return True
    manager = session.ws_manager
    delete_token: str | None = None
    if manager is not None:
        delete_token, reason, upload_count = manager.begin_conversation_delete(
            request.conversation_id
        )
        if not delete_token:
            messages = {
                "attachment_upload_active": (
                    "Wait for the active attachment upload to finish before deleting this conversation."
                ),
                "delete_in_progress": "This conversation is already being deleted.",
                "invalid_conversation": "A conversation id is required for deletion.",
            }
            await session.emit_command_result(
                "conversation.delete",
                messages.get(reason, "The conversation cannot be deleted right now."),
                level="error",
                data={
                    "conversation_id": request.conversation_id,
                    "deleted": False,
                    "reason": reason,
                    "active_uploads": int(upload_count or 0),
                    "retryable": reason in {"attachment_upload_active", "delete_in_progress"},
                },
            )
            return True
    # The inventory mutation is intentionally detached from the websocket
    # command loop. Worktree snapshots, scheduler/terminal teardown and replay
    # purging can be slow; holding the command loop open made unrelated
    # conversation switches feel frozen. The per-conversation delete fence
    # remains held until the detached task finishes, so duplicate deletes still
    # fail fast and cleanup remains idempotent.
    task = asyncio.create_task(
        _run_conversation_delete_background(session, request),
        name=f"conversation-delete:{request.conversation_id}",
    )
    defer_durable_command_completion(str(data.get("client_command_id") or "").strip(), task)
    # The delete is process-owned, not websocket-owned. The initiating
    # renderer may disconnect while tombstone, replay, and worktree cleanup
    # are still in flight.
    if manager is not None:
        manager.track_conversation_delete_task(task)
        if delete_token:
            task.add_done_callback(lambda _: manager.finish_conversation_delete(request.conversation_id, delete_token))
    else:
        session.command_dispatcher.track_command_task(task)
    return True


async def _run_conversation_delete_background(
    session: "WebSocketSession",
    request: "ConversationDeleteRequest",
) -> None:
    try:
        await _handle_conversation_delete_fenced(session, request)
    except asyncio.CancelledError:
        logger.info("Conversation delete task cancelled for %s", request.conversation_id)
        raise
    except Exception as exc:
        await _emit_conversation_delete_failure(session, request.conversation_id, exc)


async def _emit_conversation_delete_failure(
    session: "WebSocketSession", conversation_id: str, exc: Exception, *, recovery: dict[str, Any] | None = None,
) -> None:
    logger.error("Conversation delete failed for %s", conversation_id, exc_info=exc)
    await session.emit_command_result(
        "conversation.delete",
        t_api("ws.delete.failed_retained", locale=session_locale(session)),
        level="error",
        data={"conversation_id": conversation_id, "deleted": False,
              "reason": "delete_exception", "retryable": True, "error": str(exc), **(recovery or {})},
    )


async def _emit_conversation_delete_not_found(session: "WebSocketSession", conversation_id: str) -> bool:
    await session.emit_command_result(
        "conversation.delete", f"Conversation '{conversation_id}' not found", level="error",
        data={"conversation_id": conversation_id, "deleted": False, "error_code": CONVERSATION_NOT_FOUND_ERROR_CODE},
    )
    try:
        await session.send_conversation_list()
    except Exception:
        logger.exception("Failed to refresh the conversation list after missing delete %s", conversation_id)
    return True


async def _handle_conversation_delete_fenced(session: "WebSocketSession", request: "ConversationDeleteRequest") -> bool:
    try:
        # The nonblocking native lock spans every await below. A separate
        # instance/process cannot attach a child after the pre-stop check.
        with session.conversation_repo.conversation_lifecycle(request.conversation_id) as lifecycle_lock:
            await to_thread_cancel_safe(session.conversation_repo.ensure_no_attached_threads, request.conversation_id)
            return await _handle_conversation_delete_owned(session, request, lifecycle_lock=lifecycle_lock)
    except AttachedThreadsExistError as exc:
        await session.emit_command_result("conversation.delete", str(exc), level="error",
            data={"conversation_id": request.conversation_id, "deleted": False,
                "reason": "attached_threads_exist", "attached_thread_id": exc.child_id})
        return True
    except ConversationLifecycleBusyError as exc:
        await session.emit_command_result("conversation.delete", str(exc), level="error",
            data={"conversation_id": request.conversation_id, "deleted": False,
                "reason": "lifecycle_in_use", "retryable": True})
        return True


async def _handle_conversation_delete_owned(session: "WebSocketSession", request: "ConversationDeleteRequest", *, lifecycle_lock) -> bool:
    # Deletion owns persisted metadata, not a readable model transcript.
    target = await to_thread_cancel_safe(
        session.conversation_repo.get_conversation_summary, request.conversation_id,
    )
    if target is None:
        return await _emit_conversation_delete_not_found(session, request.conversation_id)

    if request.require_archived and not bool(getattr(target, "archived", False)):
        await session.emit_command_result(
            "conversation.delete",
            "Chat was restored from archive; it was kept.",
            level="warning",
            data={
                "conversation_id": request.conversation_id,
                "deleted": False,
                "reason": "conversation_not_archived",
            },
        )
        return True

    if request.storage_review is not None:
        from backend.services.storage_settings_service import storage_review_changed
        if await to_thread_cancel_safe(storage_review_changed, session.conversation_repo, request.conversation_id, request.storage_review):
            await session.emit_command_result("conversation.delete", "Chat changed after storage review; it was kept.",
                                              level="warning", data={"conversation_id": request.conversation_id, "deleted": False, "reason": "storage_review_changed"})
            return True
    owner_sessions = _all_resource_sessions(session)
    stop_results = []
    for owner_session in owner_sessions:
        try:
            stop_results.append(await _stop_conversation_run(
                owner_session,
                request.conversation_id,
                reason="conversation_deleted",
            ))
        except Exception:
            logger.exception(
                "Failed to stop conversation %s in session %s",
                request.conversation_id,
                owner_session.session_id,
            )
            stop_results.append(False)
    app_server_stopped = await _stop_conversation_app_server_turns(
        session,
        request.conversation_id,
        operation="deleted",
    )
    if not all(stop_results) or not app_server_stopped:
        await session.emit_command_result(
            "conversation.delete",
            "The agent run did not stop within the lifecycle deadline; the conversation and worktree were kept intact.",
            level="error",
            data={"conversation_id": request.conversation_id, "deleted": False, "reason": "run_still_active"},
        )
        return True

    from backend.tasks.scheduler import get_global_scheduler

    scheduler = get_global_scheduler()
    scheduler_fenced = callable(getattr(scheduler, "suspend_for_conversation", None))
    cleanup_owner = _conversation_cleanup_owner(session, request.conversation_id)
    try:
        if scheduler_fenced:
            scheduler_stopped = await await_with_deadline(
                scheduler.suspend_for_conversation(request.conversation_id),
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label=f"scheduled work for conversation {request.conversation_id}",
                owner=cleanup_owner,
            )
            if not scheduler_stopped:
                await session.emit_command_result(
                    "conversation.delete",
                    "Scheduled work could not be stopped within the cleanup deadline; the conversation and worktree were kept intact.",
                    level="error",
                    data={
                        "conversation_id": request.conversation_id,
                        "deleted": False,
                        "reason": "scheduled_run_active",
                        "retryable": True,
                    },
                )
                return True

        mutation_claim = _try_claim_conversation_mutation(
            session,
            request.conversation_id,
            operation="delete",
        )
        if mutation_claim is None:
            await session.emit_command_result(
                "conversation.delete",
                "Another REST, scheduled, or websocket run started before the delete fence was acquired; the conversation and worktree were kept intact.",
                level="error",
                data={
                    "conversation_id": request.conversation_id,
                    "deleted": False,
                    "reason": "run_active",
                    "retryable": True,
                },
            )
            return True
        try:
            return await _handle_conversation_delete_after_run_fence(
                session,
                request=request,
                target=target,
                owner_sessions=owner_sessions,
                lifecycle_lock=lifecycle_lock,
            )
        finally:
            _release_conversation_mutation(mutation_claim)
    finally:
        if scheduler_fenced and callable(getattr(scheduler, "end_conversation_delete", None)):
            scheduler.end_conversation_delete(request.conversation_id)


async def _request_conversation_resource_cleanup(session: "WebSocketSession", target: Any, *, operation: str = "delete") -> dict[str, Any]:
    request_id = f"conversation-cleanup-{secrets.token_hex(12)}"
    payload = {
        "type": "control_request",
        "request_id": request_id,
        "conversation_id": target.id,
        "request": {
            "subtype": "conversation_resources_cleanup",
            "workspace_root": str(target.execution_cwd or target.worktree_path or target.workspace_root or ""),
            "operation": operation,
        },
    }
    session.turn_wait_state.pending_approval_payloads[request_id] = payload
    try:
        await session.send_payload(payload, log_context="conversation-resource-cleanup")
    except BaseException:
        session.turn_wait_state.pending_approval_payloads.pop(request_id, None)
        raise
    try:
        return await asyncio.wait_for(
            session.approval_handler(request_id), timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
        )
    except asyncio.TimeoutError:
        return {
            "action": "reject",
            "reason": "client_resource_timeout",
            "guidance": "Local resource cleanup did not finish in time; the conversation was kept.",
        }


async def _handle_conversation_delete_after_run_fence(
    session: "WebSocketSession",
    *,
    request: Any,
    target: Any,
    owner_sessions: list["WebSocketSession"],
    lifecycle_lock=None,
) -> bool:
    # Release resources that can still hold or write into the workspace before
    # taking the recoverable worktree snapshot and removing the checkout.
    from backend.tasks.scheduler import get_global_scheduler

    cleanup_owner = _conversation_cleanup_owner(session, request.conversation_id)

    scheduler = get_global_scheduler()
    # The scheduler's suspend fence already drained writers. Retain their
    # definitions until the tombstone commits, even if the renderer refuses.
    scheduler_fenced = callable(getattr(scheduler, "suspend_for_conversation", None))
    scheduler_stopped = scheduler_fenced or await await_with_deadline(
        scheduler.destroy_for_conversation(request.conversation_id),
        timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
        label=f"scheduled work for conversation {request.conversation_id}",
        owner=cleanup_owner,
    )
    if not scheduler_stopped:
        await session.emit_command_result(
            "conversation.delete",
            "Scheduled work could not be stopped within the cleanup deadline; the conversation and worktree were kept intact.",
            level="error",
            data={
                "conversation_id": request.conversation_id,
                "deleted": False,
                "reason": "scheduled_run_active",
                "retryable": True,
            },
        )
        return True
    background_stopped = await await_with_deadline(
        asyncio.gather(*(
            owner_session.background_manager.destroy_for_conversation(request.conversation_id)
            for owner_session in owner_sessions
        )),
        timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
        label=f"background commands for conversation {request.conversation_id}",
        owner=cleanup_owner,
    )
    if not background_stopped:
        await session.emit_command_result(
            "conversation.delete",
            "Background commands could not be stopped within the cleanup deadline; the conversation and worktree were kept intact.",
            level="error",
            data={
                "conversation_id": request.conversation_id,
                "deleted": False,
                "reason": "background_command_active",
                "retryable": True,
            },
        )
        return True
    from backend.preview.launcher import stop_preview_launches_for_conversation

    workspace_resources_stopped = await await_with_deadline(
        asyncio.gather(
            *(
                owner_session.terminal_manager.destroy_sessions_for_conversation(request.conversation_id)
                for owner_session in owner_sessions
            ),
            stop_preview_launches_for_conversation(request.conversation_id),
        ),
        timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
        label=f"terminal and preview resources for conversation {request.conversation_id}",
        owner=cleanup_owner,
    )
    if not workspace_resources_stopped:
        await session.emit_command_result(
            "conversation.delete",
            "Terminal or preview resources could not be stopped within the cleanup deadline; the conversation and worktree were kept intact.",
            level="error",
            data={
                "conversation_id": request.conversation_id,
                "deleted": False,
                "reason": "workspace_resource_active",
                "retryable": True,
            },
        )
        return True

    if request.cleanup_worktree:
        check = await _cleanup_conversation_worktree(session, target, force=request.force_cleanup, check_only=True)
        if not (check.get("ready") or check.get("removed")):
            await session.emit_command_result(
                "conversation.delete", check.get("error") or "Worktree cleanup was refused.",
                level="error", data={**check, "conversation_id": request.conversation_id, "deleted": False},
            )
            return True
    if request.client_resource_cleanup:
        target_roots = {
            str(candidate).strip()
            for candidate in (
                getattr(target, "execution_cwd", ""),
                getattr(target, "worktree_path", ""),
                getattr(target, "workspace_root", ""),
            )
            if str(candidate or "").strip()
        }

        def _owner_cleanup_priority(owner: "WebSocketSession") -> tuple[int, int] | None:
            if not getattr(owner, "is_connected", True):
                return None
            is_viewing_target = owner.active_conversation_id == target.id
            owner_root = ""
            lifecycle_obj = getattr(owner, "session_lifecycle", None)
            if lifecycle_obj is not None and callable(getattr(lifecycle_obj, "current_workspace_root", None)):
                raw_root = lifecycle_obj.current_workspace_root()
                owner_root = str(raw_root) if raw_root is not None else ""
            matches_workspace = bool(owner_root and owner_root in target_roots)
            if not (owner is session or is_viewing_target or matches_workspace):
                return None
            # Check sessions actively viewing the target (and the initiating session) first
            # so any window with unsaved editors rejects before teardown touches host resources.
            return (0 if is_viewing_target else 1, 0 if owner is session else 1)

        scoped_owners: list[tuple[tuple[int, int], "WebSocketSession"]] = []
        for owner in owner_sessions:
            priority = _owner_cleanup_priority(owner)
            if priority is not None:
                scoped_owners.append((priority, owner))
        scoped_owners.sort(key=lambda pair: pair[0])
        for _priority, owner in scoped_owners:
            response = await _request_conversation_resource_cleanup(owner, target)
            if response.get("action") != "approve":
                await session.emit_command_result(
                    "conversation.delete", response.get("guidance") or "Local resources could not be closed; the conversation was kept.",
                    level="error", data={"conversation_id": request.conversation_id,
                                         "deleted": False,
                                         "reason": response.get("reason") or "client_resource_active", "retryable": True},
                )
                return True
    if not await _close_conversation_mcp_apps(session, request.conversation_id):
        await session.emit_command_result(
            "conversation.delete",
            "Active MCP App requests could not be closed within the cleanup deadline; the conversation and worktree were kept intact.",
            level="error",
            data={
                "conversation_id": request.conversation_id,
                "deleted": False,
                "reason": "mcp_app_active",
                "retryable": True,
            },
        )
        return True

    from backend.memory.file_memory import FileMemory

    lifecycle = getattr(session, "session_lifecycle", None)
    pre_cleanup_workspace = (
        lifecycle.workspace_root_for_conversation(target)
        if lifecycle is not None
        else None
    )
    pre_cleanup_identity = (
        FileMemory.resolve_workspace_identity(pre_cleanup_workspace)
        if pre_cleanup_workspace is not None
        else None
    )
    # From the first destructive operation through publication the worker
    # owns the actual disk result. Shutdown can still cancel earlier preflight.
    return await await_task_despite_cancellation(asyncio.create_task(_commit_conversation_delete(
        session, request, target, owner_sessions, lifecycle_lock, pre_cleanup_identity,
        scheduler if scheduler_fenced else None,
    )))


async def _commit_conversation_delete(
    session: "WebSocketSession", request: "ConversationDeleteRequest", target: Any,
    owner_sessions: list["WebSocketSession"], lifecycle_lock, pre_cleanup_identity: Path | None,
    scheduler: "TaskScheduler | None",
) -> bool:
    from backend.services.conversation_payload_service import (
        build_worktree_cleanup_outcome,
        build_worktree_cleanup_force_required_outcome,
    )

    cleanup_owner = _conversation_cleanup_owner(session, request.conversation_id)
    cleanup_workspace_root: str | None = None
    cleanup: dict[str, Any] = {}
    released_workspace_sessions: list["WebSocketSession"] = []
    if request.cleanup_worktree:
        for owner_session in owner_sessions:
            if owner_session.active_conversation_id != request.conversation_id:
                continue
            owner_session.session_lifecycle.clear_workspace_runtime()
            released_workspace_sessions.append(owner_session)

    if request.cleanup_worktree:
        cleanup = await _cleanup_conversation_worktree(session, target, force=request.force_cleanup)
        if not cleanup.get("removed"):
            for owner_session in released_workspace_sessions:
                await owner_session.switch_workspace_for_conversation(target, announce=False)
            outcome = (
                build_worktree_cleanup_force_required_outcome(cleanup)
                if cleanup.get("needs_force")
                else build_worktree_cleanup_outcome(cleanup)
            )
            await session.emit_command_result(
                "conversation.delete",
                outcome.message,
                level=outcome.level,
                data={**(outcome.data or {}), "conversation_id": request.conversation_id, "deleted": False},
            )
            return True
        if cleanup.get("workspace_root"):
            cleanup_workspace_root = str(cleanup["workspace_root"])
    cleanup_errors: list[str] = []
    try:
        deleted = await to_thread_cancel_safe(
            session.conversation_repo.delete_conversation, request.conversation_id,
            lifecycle_lock=lifecycle_lock,
        )
    except Exception as exc:
        # The repository can fail during index cleanup after replacing the
        # manifest. Check under its existing lock while we own the lifecycle.
        def deletion_committed() -> bool:
            with session.conversation_repo.command_result_publication((request.conversation_id,)) as tombstones:
                return request.conversation_id in tombstones

        deleted = await to_thread_cancel_safe(deletion_committed)
        if not deleted:
            recovery: dict[str, Any] = {}
            if cleanup.get("head") or cleanup.get("snapshot_id"):
                rollback = await _restore_removed_conversation_worktree(session, target, cleanup)
                recovery = {"rollback_completed": rollback["restored"], "rollback_errors": rollback["errors"],
                            "snapshot_id": cleanup.get("snapshot_id"), "path": cleanup.get("path")}
            if recovery.get("rollback_completed", True):
                for owner in released_workspace_sessions:
                    if owner.active_conversation_id == request.conversation_id:
                        await owner.switch_workspace_for_conversation(target, announce=False)
            await _emit_conversation_delete_failure(session, request.conversation_id, exc, recovery=recovery)
            return True
        logger.exception("Conversation %s committed with repository cleanup errors", request.conversation_id)
        cleanup_errors.append("repository_cleanup")
    if not deleted:
        return await _emit_conversation_delete_not_found(session, request.conversation_id)

    if scheduler is not None and not await await_with_deadline(
        scheduler.destroy_for_conversation(request.conversation_id),
        timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
        label=f"schedule removal for conversation {request.conversation_id}", owner=cleanup_owner,
    ):
        cleanup_errors.append("schedule_removal")
    try:
        cleanup_counts, errors = await _purge_conversation_replay_state(session, request.conversation_id)
        cleanup_errors.extend(errors)
    except Exception:
        logger.exception("Failed to purge replay after deleting %s", request.conversation_id)
        cleanup_counts = {}
        cleanup_errors.append("replay_events")
    try:
        await _finish_conversation_delete(session, request, target, cleanup_workspace_root, pre_cleanup_identity,
                                          cleanup_counts, cleanup_errors)
    except Exception:
        logger.exception("Failed to complete runtime cleanup after deleting %s", request.conversation_id)
        cleanup_errors.append("runtime_cleanup")
    await session.emit_command_result(
        "conversation.delete",
        (
            "Conversation deleted, but some secondary runtime records could not be removed."
            if cleanup_errors
            else "Conversation deleted."
        ),
        level="warning" if cleanup_errors else "success",
        data={
            "conversation_id": request.conversation_id,
            "deleted": True,
            "cleanup": cleanup_counts,
            "cleanup_errors": cleanup_errors,
        },
    )
    return True


async def _finish_conversation_delete(
    session: "WebSocketSession", request: "ConversationDeleteRequest", target: Any,
    cleanup_workspace_root: str | None, pre_cleanup_identity: Path | None,
    cleanup_counts: dict[str, int], cleanup_errors: list[str],
) -> None:
    cleanup_owner = _conversation_cleanup_owner(session, request.conversation_id)
    deleted_store_id = session.conversation_repo.store_instance_id()
    for owner_session in _all_live_sessions(session):
        if owner_session is session or owner_session.conversation_repo.store_instance_id() != deleted_store_id:
            continue
        try:
            with owner_session.event_outbox.bind_client_command("", "conversation.delete"), owner_session.event_outbox.bind_connection_generation(None):
                fact = AgentEvent.command_result(
                    "conversation.delete", "Conversation deleted.", level="success",
                    data={"conversation_id": request.conversation_id, "deleted": True},
                ).to_ws_message()
                delivery = asyncio.create_task(owner_session.event_outbox.send_payload(
                    {**fact, "conversation_id": request.conversation_id}, log_context="conversation.delete",
                    wait_for_delivery=True,
                ))
                sent = await await_with_deadline(delivery, timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                    label=f"conversation deletion fact for session {owner_session.session_id}", owner=cleanup_owner)
                if not sent or not delivery.result():
                    cleanup_errors.append(f"{owner_session.session_id}:deletion_fact")
        except Exception:
            logger.exception("Failed to publish committed conversation deletion to session %s", owner_session.session_id)
            cleanup_errors.append(f"{owner_session.session_id}:deletion_fact")
    forgetting_workspace_root = (
        Path(cleanup_workspace_root).expanduser().resolve()
        if cleanup_workspace_root
        else pre_cleanup_identity
    )
    if forgetting_workspace_root is not None:
        _schedule_long_term_memory_forgetting(session, target, forgetting_workspace_root)
    else:
        _schedule_long_term_memory_forgetting(session, target)
    # A renderer can connect while cancellation, scheduler cleanup, worktree
    # cleanup, or dormant replay scanning is awaiting. Each newly connected
    # owner needs its scoped runtime/cache purged; fallback activation is
    # serialized with that window's lifecycle commands below.
    async def activate_deleted_owner_if_current(owner_session: "WebSocketSession") -> None:
        # This coroutine, including its lock, remains cleanup-owned if the
        # deadline expires while workspace/view activation is still running.
        async with owner_session.conversation_lifecycle_lock():
            if owner_session.active_conversation_id == request.conversation_id:
                await _activate_conversation_or_blank(owner_session, reconcile_agent_state=False)

    final_owner_sessions = _all_resource_sessions(session)
    for owner_session in final_owner_sessions:
        try:
            session_counts, session_errors = await _purge_conversation_runtime_state(
                owner_session, request.conversation_id,
            )
        except Exception:
            logger.exception("Failed to purge deleted conversation in %s", owner_session.session_id)
            session_counts, session_errors = {}, ["runtime_cleanup"]
        for key, value in session_counts.items():
            cleanup_counts[key] = cleanup_counts.get(key, 0) + int(value)
        for error in session_errors:
            scoped_error = f"{owner_session.session_id}:{error}"
            if scoped_error not in cleanup_errors:
                cleanup_errors.append(scoped_error)
        if owner_session.is_connected and owner_session.active_conversation_id == request.conversation_id:
            activated = await await_with_deadline(
                activate_deleted_owner_if_current(owner_session),
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label=f"fallback conversation activation for session {owner_session.session_id}",
                owner=_conversation_cleanup_owner(owner_session, request.conversation_id) or cleanup_owner,
            )
            if not activated:
                cleanup_errors.append(f"{owner_session.session_id}:fallback_activation")
    for failed_session_id in await _broadcast_conversation_lists(session):
        scoped_error = f"{failed_session_id}:conversation_list"
        if scoped_error not in cleanup_errors:
            cleanup_errors.append(scoped_error)
    if session.ws_manager is not None:
        if not await session.ws_manager.unload_conversation_execution(request.conversation_id, reason="conversation_deleted"):
            cleanup_errors.append("execution_unload")


async def handle_conversation_worktree_cleanup(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.conversation_payload_service import parse_request_flag
    from backend.ws.command_results import emit_command_error

    try:
        force = parse_request_flag(data, "force")
    except ValueError as exc:
        await emit_command_error(session, "conversation.worktree.cleanup", exc)
        return True
    conversation_id = str(data.get("conversation_id", "")).strip()
    target = await to_thread_cancel_safe(session.conversation_repo.get_conversation, conversation_id)
    if target is None:
        await emit_conversation_not_found(session, conversation_id)
        return True

    from backend.services.conversation_payload_service import build_worktree_cleanup_outcome

    resource_counts = _conversation_activity_blockers(session, conversation_id)
    blocking_resources = {
        name: int(resource_counts.get(name, 0) or 0)
        for name in ("background_commands", "terminal_sessions", "preview_processes", "subagents")
        if int(resource_counts.get(name, 0) or 0) > 0
    }
    if blocking_resources:
        await session.emit_command_result(
            "conversation.worktree.cleanup",
            "Stop live subagents, background commands, terminals, and previews before removing the protected workspace.",
            level="error",
            data={
                "conversation_id": conversation_id,
                "reason": "runtime_resource_active",
                "resources": blocking_resources,
                "retryable": True,
            },
        )
        return True

    mutation_claim = _try_claim_conversation_mutation(
        session,
        conversation_id,
        operation="worktree_cleanup",
    )
    if mutation_claim is None:
        await session.emit_command_result(
            "conversation.worktree.cleanup",
            "A conversation run is using this workspace; stop it before cleanup.",
            level="error",
            data={
                "conversation_id": conversation_id,
                "reason": "run_active",
                "retryable": True,
            },
        )
        return True

    try:
        target = await to_thread_cancel_safe(session.conversation_repo.get_conversation, conversation_id)
        if target is None:
            await emit_conversation_not_found(session, conversation_id)
            return True
        # External preview/terminal owners are not required to enter the query
        # registry. Recheck them after taking the process-wide writer fence.
        resource_counts = _conversation_activity_blockers(session, conversation_id)
        blocking_resources = {
            name: int(resource_counts.get(name, 0) or 0)
            for name in ("background_commands", "terminal_sessions", "preview_processes", "subagents")
            if int(resource_counts.get(name, 0) or 0) > 0
        }
        if blocking_resources:
            await session.emit_command_result(
                "conversation.worktree.cleanup",
                "A workspace resource started before cleanup acquired ownership; stop it and retry.",
                level="error",
                data={
                    "conversation_id": conversation_id,
                    "reason": "runtime_resource_active",
                    "resources": blocking_resources,
                    "retryable": True,
                },
            )
            return True

        await _release_active_sessions_from_conversation_workspace(
            session,
            conversation_id,
        )
        cleanup = await _cleanup_conversation_worktree(
            session,
            target,
            force=force,
        )
        if not cleanup.get("removed"):
            cleanup["projection_errors"] = await _switch_active_sessions_to_conversation_workspace(
                session,
                target,
                announce_initiator=False,
                source="conversation.worktree.cleanup.rollback",
            )
            outcome = build_worktree_cleanup_outcome(cleanup)
            await session.emit_command_result(
                outcome.command,
                outcome.message,
                level=outcome.level,
                data=outcome.data,
            )
            return True

        main_workspace_root = str(cleanup.get("workspace_root") or "").strip()
        updated, binding_warning = await _persist_workspace_binding(
            session,
            target.id,
            workspace_root=main_workspace_root,
            git_branch="",
            worktree_path="",
            git_isolated=False,
        )
        if updated is None:
            rollback = await _restore_removed_conversation_worktree(
                session,
                target,
                cleanup,
            )
            projection_errors: list[str] = []
            if rollback["restored"]:
                projection_errors = await _switch_active_sessions_to_conversation_workspace(
                    session,
                    target,
                    announce_initiator=False,
                    source="conversation.worktree.cleanup.rollback_binding",
                )
            rollback_errors = list(rollback["errors"])
            rollback_errors.extend(
                f"project_session:{session_id}" for session_id in projection_errors
            )
            await session.emit_command_result(
                "conversation.worktree.cleanup",
                (
                    "The conversation binding could not be committed; the protected workspace was restored."
                    if not rollback_errors
                    else "The conversation binding failed and automatic workspace recovery needs attention."
                ),
                level="error",
                data={
                    **cleanup,
                    "reason": "workspace_binding_failed",
                    "binding_error": binding_warning,
                    "rollback_completed": not rollback_errors,
                    "rollback_errors": rollback_errors,
                    "restored_path": rollback["path"],
                    "projection_errors": projection_errors,
                    "recovery_required": bool(rollback_errors),
                },
            )
            return True

        if binding_warning:
            cleanup["binding_warning"] = binding_warning
        projection_errors = await _switch_active_sessions_to_conversation_workspace(
            session,
            updated,
            announce_initiator=True,
            source="conversation.worktree.cleanup",
        )
        projection_errors.extend(await _broadcast_conversation_lists(session))
        cleanup.update({
            "revision": int(getattr(updated, "revision", 0) or 0),
            "projection_errors": list(dict.fromkeys(projection_errors)),
        })
        outcome = build_worktree_cleanup_outcome(cleanup)
        await session.emit_command_result(
            outcome.command,
            outcome.message,
            level=("warning" if projection_errors or binding_warning else outcome.level),
            data=outcome.data,
        )
        return True
    finally:
        _release_conversation_mutation(mutation_claim)


async def handle_conversation_worktree_handoff_preflight(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.conversation_worktree_handoff_service import build_handoff_preflight

    conversation_id = str(data.get("conversation_id") or "").strip()
    target = await to_thread_cancel_safe(session.conversation_repo.get_conversation, conversation_id)
    if target is None:
        await emit_conversation_not_found(session, conversation_id)
        return True
    preflight = await asyncio.to_thread(
        build_handoff_preflight,
        target,
        target=str(data.get("target") or ("local" if getattr(target, "git_isolated", False) else "worktree")),
        conversation_repo=session.conversation_repo,
        main_worktree_root=session.main_worktree_root,
        has_running_turn=_conversation_has_active_run(session, conversation_id),
        dirty_action=str(data.get("dirty_action") or "block"),
        local_branch=str(data.get("local_branch") or ""),
        branch_name=str(data.get("branch_name") or ""),
        existing_worktree_path=str(data.get("existing_worktree_path") or ""),
    )
    preflight = _apply_handoff_runtime_blockers(
        preflight,
        _conversation_activity_blockers(session, conversation_id),
    )
    await session.emit_command_result(
        "conversation.worktree.handoff.preflight",
        "Workspace handoff is ready." if preflight["allowed"] else "Workspace handoff is blocked.",
        level="success" if preflight["allowed"] else "warning",
        data=preflight,
    )
    return True


async def handle_conversation_worktree_handoff_execute(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.conversation_worktree_handoff_service import (
        build_handoff_preflight,
    )

    conversation_id = str(data.get("conversation_id") or "").strip()
    conversation = await to_thread_cancel_safe(session.conversation_repo.get_conversation, conversation_id)
    if conversation is None:
        await emit_conversation_not_found(session, conversation_id)
        return True
    target_kind = str(data.get("target") or ("local" if getattr(conversation, "git_isolated", False) else "worktree"))
    dirty_action = str(data.get("dirty_action") or "block")
    preflight = await asyncio.to_thread(
        build_handoff_preflight,
        conversation,
        target=target_kind,
        conversation_repo=session.conversation_repo,
        main_worktree_root=session.main_worktree_root,
        has_running_turn=_conversation_has_active_run(session, conversation_id),
        dirty_action=dirty_action,
        local_branch=str(data.get("local_branch") or ""),
        branch_name=str(data.get("branch_name") or ""),
        existing_worktree_path=str(data.get("existing_worktree_path") or ""),
    )
    preflight = _apply_handoff_runtime_blockers(
        preflight,
        _conversation_activity_blockers(session, conversation_id),
    )
    fingerprint_matches = str(data.get("fingerprint") or "") == preflight["fingerprint"]
    if not preflight["allowed"] or not fingerprint_matches:
        blocking_msg = next(
            (str(check.get("message") or "").strip() for check in preflight.get("checks", []) if check.get("severity") == "blocking"),
            "",
        )
        await session.emit_command_result(
            "conversation.worktree.handoff.execute",
            blocking_msg if (fingerprint_matches and blocking_msg) else "Workspace changed after preflight; review the checks and try again.",
            level="warning",
            data={**preflight, "stale": True},
        )
        return True

    mutation_claim = _try_claim_conversation_mutation(
        session,
        conversation_id,
        operation="worktree_handoff",
    )
    if mutation_claim is None:
        await session.emit_command_result(
            "conversation.worktree.handoff.execute",
            "A conversation run started after preflight; stop it and run preflight again.",
            level="warning",
            data={**preflight, "stale": True, "reason": "run_active"},
        )
        return True
    handoff = asyncio.create_task(
        _handle_conversation_worktree_handoff_claimed(
            session,
            conversation=conversation,
            conversation_id=conversation_id,
            target_kind=target_kind,
            dirty_action=dirty_action,
            preflight=preflight,
        )
    )
    try:
        return await asyncio.shield(handoff)
    except asyncio.CancelledError:
        # Stash/create/remove/switch and durable binding form one admitted
        # mutation. Keep the claim until that transaction commits or rolls back;
        # cancelling only the waiter must not orphan a still-mutating worker.
        while not handoff.done():
            try:
                await asyncio.shield(handoff)
            except asyncio.CancelledError:
                continue
            except Exception:
                break
        _consume_task_result(handoff)
        raise
    finally:
        _release_conversation_mutation(mutation_claim)


async def _handle_conversation_worktree_handoff_claimed(
    session: "WebSocketSession",
    *,
    conversation: Any,
    conversation_id: str,
    target_kind: str,
    dirty_action: str,
    preflight: dict[str, Any],
) -> bool:
    from backend.services.conversation_payload_service import create_isolated_worktree_binding
    from backend.services.conversation_worktree_handoff_service import (
        delete_local_branch,
        drop_workspace_stash,
        restore_main_checkout,
        restore_workspace_stash,
        stash_workspace_changes,
        switch_main_checkout,
    )
    from backend.workspace.worktree import WorktreeManager, WorktreeRemoval
    from backend.sandbox.runner import SandboxUnavailableError
    import subprocess

    source_path = Path(preflight["source"]["path"])
    stash_ref = ""
    handoff_warnings: list[str] = []
    handoff_manager = None
    handoff_snapshot = None
    handoff_ignored: tuple[str, ...] = ()
    if dirty_action == "stash":
        try:
            base_root = await to_thread_cancel_safe(session.main_worktree_root, source_path)
            handoff_manager = await to_thread_cancel_safe(WorktreeManager, base_root)
            if await to_thread_cancel_safe(handoff_manager.has_local_changes, source_path, include_ignored=False):
                source_root = await to_thread_cancel_safe(handoff_manager.worktree_root, source_path)
                if target_kind == "local":
                    handoff_ignored = await to_thread_cancel_safe(handoff_manager.ignored_worktree_files, source_root)
                handoff_snapshot = await to_thread_cancel_safe(handoff_manager.snapshot_worktree, source_root,
                    conversation_id=conversation_id, branch=str(getattr(conversation, "git_branch", "") or ""),
                    label="Before worktree handoff", include_ignored=target_kind == "local")
                if handoff_snapshot is None:
                    raise OSError("Could not preserve the worktree before stashing its changes")
                preflight = {**preflight, "worktree_snapshot_id": handoff_snapshot.id,
                             "worktree_snapshot_ref": handoff_snapshot.snapshot_ref}
        except (OSError, subprocess.SubprocessError, SandboxUnavailableError) as exc:
            await session.emit_command_result("conversation.worktree.handoff.execute", str(exc), level="error", data=preflight)
            return True
    if dirty_action == "stash":
        stashed, stash_ref = await asyncio.to_thread(
            stash_workspace_changes,
            source_path,
            label=f"minicode-handoff-{conversation_id}",
        )
        if not stashed:
            await session.emit_command_result(
                "conversation.worktree.handoff.execute",
                f"Could not safely stash local changes: {stash_ref}",
                level="error",
                data=preflight,
            )
            return True

    async def restore_stash_with_bytes(dest: Path) -> tuple[bool, str]:
        restored, error = await to_thread_cancel_safe(restore_workspace_stash, dest, stash_ref)
        if not restored or handoff_snapshot is None:
            return restored, error
        try:
            target_root = await to_thread_cancel_safe(handoff_manager.worktree_root, dest)
        except (OSError, subprocess.SubprocessError, SandboxUnavailableError) as exc:
            return False, f"Could not locate the destination: {exc}; original bytes remain in snapshot {handoff_snapshot.id}"
        if not await to_thread_cancel_safe(handoff_manager.restore_handoff_bytes, target_root, handoff_snapshot, handoff_ignored):
            return False, f"Original working bytes remain in snapshot {handoff_snapshot.id}"
        return True, ""

    if target_kind == "worktree":
        base_root = await to_thread_cancel_safe(session.main_worktree_root, source_path)
        reuse_branch = bool(preflight.get("reuse_branch"))
        main_checkout = dict(preflight.get("main_checkout") or {})
        previous_main_branch = str(main_checkout.get("branch") or "")
        previous_main_head = str(main_checkout.get("head") or "")
        if reuse_branch:
            await _release_active_sessions_from_conversation_workspace(session, conversation_id)
            switched, switch_error = await to_thread_cancel_safe(
                switch_main_checkout, base_root, preflight["local_checkout_branch"],
            )
            if not switched:
                rollback_errors: list[str] = []
                if stash_ref:
                    restored, restore_error = await restore_stash_with_bytes(source_path)
                    if not restored:
                        rollback_errors.append(f"restore_source_stash:{restore_error}")
                projection_errors = await _switch_active_sessions_to_conversation_workspace(
                    session, conversation, announce_initiator=False, source="conversation.worktree.handoff.rollback_checkout",
                )
                rollback_errors.extend(f"project_session:{session_id}" for session_id in projection_errors)
                await session.emit_command_result(
                    "conversation.worktree.handoff.execute", f"Failed to switch the local checkout: {switch_error}",
                    level="error", data={**preflight, "reason": "local_checkout_failed", "stash_ref": stash_ref,
                        "rollback_completed": not rollback_errors, "rollback_errors": rollback_errors,
                        "recovery_required": bool(rollback_errors)},
                )
                return True
        if preflight.get("reuse_existing_worktree"):
            dest_path = str(preflight["destination"]["path"])
            dest_branch = str(preflight["destination"].get("branch") or "")
            updated, binding_warning = await _persist_workspace_binding(
                session,
                conversation_id,
                workspace_root=dest_path,
                git_branch=dest_branch,
                worktree_path=dest_path,
                git_isolated=True,
            )
            if updated is None:
                rollback_errors: list[str] = []
                if stash_ref:
                    restored, restore_error = await restore_stash_with_bytes(source_path)
                    if not restored:
                        rollback_errors.append(f"restore_source_stash:{restore_error}")
                await session.emit_command_result(
                    "conversation.worktree.handoff.execute",
                    binding_warning or "Could not bind conversation to the selected existing worktree.",
                    level="error",
                    data={
                        **preflight,
                        "reason": "workspace_binding_failed",
                        "binding_error": binding_warning,
                        "stash_ref": stash_ref,
                        "rollback_completed": not rollback_errors,
                        "rollback_errors": rollback_errors,
                        "recovery_required": bool(rollback_errors),
                    },
                )
                return True
            destination_root = Path(dest_path)
        else:
            target_branch = str((preflight.get("destination") or {}).get("branch") or "").strip() or None
            creation = await asyncio.to_thread(
                create_isolated_worktree_binding,
                conversation,
                current_workspace_root=source_path,
                main_worktree_root=session.main_worktree_root,
                branch=target_branch,
                new_branch=not reuse_branch,
            )
            if not creation.created:
                rollback_errors: list[str] = []
                retained_removed = True
                retained_path = str(getattr(creation, "worktree_path", "") or "").strip()
                if retained_path:
                    try:
                        cleanup_manager = await to_thread_cancel_safe(WorktreeManager, base_root)
                        retained_removed = bool(
                            await to_thread_cancel_safe(
                                cleanup_manager.remove_worktree,
                                Path(retained_path).resolve(),
                                force=True,
                                run_environment=False,
                            )
                        )
                    except Exception as exc:
                        retained_removed = False
                        rollback_errors.append(f"remove_retained_worktree:{exc}")
                    if not retained_removed and not any(
                        err.startswith("remove_retained_worktree:") for err in rollback_errors
                    ):
                        rollback_errors.append("remove_retained_worktree:failed")
                    if retained_removed and not reuse_branch and getattr(creation, "git_branch", ""):
                        branch_deleted, branch_error = await to_thread_cancel_safe(
                            delete_local_branch,
                            base_root,
                            creation.git_branch,
                        )
                        if not branch_deleted:
                            rollback_errors.append(f"delete_created_branch:{branch_error}")
                checkout_restored = True
                if reuse_branch:
                    if retained_removed:
                        checkout_restored, checkout_error = await to_thread_cancel_safe(
                            restore_main_checkout, base_root, branch=previous_main_branch, head=previous_main_head,
                        )
                        if not checkout_restored:
                            rollback_errors.append(f"restore_main_checkout:{checkout_error}")
                    else:
                        checkout_restored = False
                    projection_errors = await _switch_active_sessions_to_conversation_workspace(
                        session, conversation, announce_initiator=False, source="conversation.worktree.handoff.rollback_create",
                    )
                    rollback_errors.extend(f"project_session:{session_id}" for session_id in projection_errors)
                if stash_ref and checkout_restored:
                    restored, restore_error = await restore_stash_with_bytes(source_path)
                    if not restored:
                        rollback_errors.append(f"restore_source_stash:{restore_error}")
                creation_error = getattr(creation, "error_event", None)
                creation_data = getattr(creation_error, "data", {})
                creation_message = (
                    str(creation_data.get("message") or "").strip()
                    if isinstance(creation_data, dict)
                    else ""
                )
                await session.emit_command_result(
                    "conversation.worktree.handoff.execute",
                    creation_message or "Failed to create protected workspace.",
                    level="error",
                    data={
                        **preflight,
                        "reason": "worktree_creation_failed",
                        "stash_ref": stash_ref,
                        "rollback_completed": not rollback_errors,
                        "rollback_errors": rollback_errors,
                        "recovery_required": bool(rollback_errors),
                    },
                )
                return True
            updated, binding_warning = await _persist_workspace_binding(
                session,
                conversation_id,
                workspace_root=creation.workspace_root,
                git_branch=creation.git_branch,
                worktree_path=creation.worktree_path,
                git_isolated=True,
            )
            if updated is None:
                rollback_errors: list[str] = []
                manager = await to_thread_cancel_safe(WorktreeManager, base_root)
                worktree_path = Path(creation.worktree_path or creation.workspace_root).resolve()
                try:
                    removed = bool(await to_thread_cancel_safe(
                        manager.remove_worktree,
                        worktree_path,
                        force=True,
                        run_environment=False,
                    ))
                except Exception as exc:
                    removed = False
                    rollback_errors.append(f"remove_created_worktree:{exc}")
                if not removed and not any(
                    error.startswith("remove_created_worktree:") for error in rollback_errors
                ):
                    rollback_errors.append("remove_created_worktree:failed")
                if removed and not reuse_branch:
                    branch_deleted, branch_error = await to_thread_cancel_safe(
                        delete_local_branch,
                        base_root,
                        creation.git_branch,
                    )
                    if not branch_deleted:
                        rollback_errors.append(f"delete_created_branch:{branch_error}")
                checkout_restored = not reuse_branch
                if reuse_branch and removed:
                    checkout_restored, checkout_error = await to_thread_cancel_safe(
                        restore_main_checkout, base_root, branch=previous_main_branch, head=previous_main_head,
                    )
                    if not checkout_restored:
                        rollback_errors.append(f"restore_main_checkout:{checkout_error}")
                if reuse_branch:
                    projection_errors = await _switch_active_sessions_to_conversation_workspace(
                        session, conversation, announce_initiator=False, source="conversation.worktree.handoff.rollback_binding",
                    )
                    rollback_errors.extend(f"project_session:{session_id}" for session_id in projection_errors)
                if stash_ref and checkout_restored:
                    restored, restore_error = await restore_stash_with_bytes(source_path)
                    if not restored:
                        rollback_errors.append(f"restore_source_stash:{restore_error}")
                await session.emit_command_result(
                    "conversation.worktree.handoff.execute",
                    (
                        "The workspace binding could not be committed; the original local checkout was restored."
                        if not rollback_errors
                        else "The workspace binding failed and automatic rollback needs manual recovery."
                    ),
                    level="error",
                    data={
                        **preflight,
                        "reason": "workspace_binding_failed",
                        "binding_error": binding_warning,
                        "stash_ref": stash_ref,
                        "rollback_completed": not rollback_errors,
                        "rollback_errors": rollback_errors,
                        "recovery_required": bool(rollback_errors),
                    },
                )
                return True
            destination_root = Path(creation.workspace_root)
        if binding_warning:
            handoff_warnings.append(
                "The workspace binding committed, but storage reported a recoverable warning."
            )
            preflight = {**preflight, "binding_warning": binding_warning}
        if stash_ref:
            restored, error = await restore_stash_with_bytes(destination_root)
            if not restored:
                handoff_warnings.append(
                    "The target worktree is ready, but restoring stashed changes conflicted. "
                    "The stash is retained for recovery."
                )
                preflight = {
                    **preflight,
                    "stash_ref": stash_ref,
                    "stash_error": error,
                    "workspace_root": str(destination_root),
                }
            else:
                await to_thread_cancel_safe(drop_workspace_stash, base_root, stash_ref)
    else:
        base_root = await to_thread_cancel_safe(session.main_worktree_root, source_path)
        branch = str(getattr(conversation, "git_branch", "") or "").strip()
        main_checkout = dict(preflight.get("main_checkout") or {})
        previous_main_branch = str(main_checkout.get("branch") or "").strip()
        previous_main_head = str(main_checkout.get("head") or "").strip()
        await _release_active_sessions_from_conversation_workspace(
            session,
            conversation_id,
        )
        manager = handoff_manager or await to_thread_cancel_safe(WorktreeManager, base_root)

        try:
            remaining_changes = await to_thread_cancel_safe(manager.has_local_changes, source_path, include_ignored=False)
            if remaining_changes:
                removal = WorktreeRemoval(removed=False, error="Worktree changes appeared after the handoff stash")
            else:
                has_ignored = await to_thread_cancel_safe(manager.has_local_changes, source_path)
                removal = await to_thread_cancel_safe(manager.safe_remove_worktree, source_path, force=has_ignored,
                    conversation_id=conversation_id, branch=branch)
        except (OSError, subprocess.SubprocessError, SandboxUnavailableError) as exc:
            removal = WorktreeRemoval(removed=False, error=f"Could not inspect the worktree: {exc}")

        if not removal.removed:
            await _switch_active_sessions_to_conversation_workspace(
                session,
                conversation,
                announce_initiator=False,
                source="conversation.worktree.handoff.rollback_remove",
            )
            rollback_errors: list[str] = []
            if stash_ref:
                restored, restore_error = await restore_stash_with_bytes(source_path)
                if not restored:
                    rollback_errors.append(f"restore_source_stash:{restore_error}")
            await session.emit_command_result(
                "conversation.worktree.handoff.execute",
                f"Failed to remove the protected workspace: {removal.error}",
                level="error",
                data={
                    **preflight,
                    "reason": "remove_worktree_failed",
                    "stash_ref": stash_ref,
                    "rollback_completed": not rollback_errors,
                    "rollback_errors": rollback_errors,
                    "recovery_required": bool(rollback_errors),
                },
            )
            return True
        if removal.snapshot is not None:
            if handoff_snapshot is not None:
                preflight = {**preflight, "post_stash_snapshot_id": removal.snapshot.id,
                             "post_stash_snapshot_ref": removal.snapshot.snapshot_ref}
            else:
                preflight = {**preflight, "worktree_snapshot_id": removal.snapshot.id,
                             "worktree_snapshot_ref": removal.snapshot.snapshot_ref}
            handoff_warnings.append(f"The original workspace's local files were saved in snapshot {(handoff_snapshot or removal.snapshot).id}.")

        async def recreate_source_worktree() -> tuple[bool, str]:
            recovery = handoff_snapshot or removal.snapshot
            if recovery is not None:
                restored = await to_thread_cancel_safe(manager.restore_removed_worktree, source_path,
                    branch=branch, expected_head=removal.head, snapshot_id=recovery.id)
                return restored.restored, restored.error or ""
            recreated = await to_thread_cancel_safe(manager.create_worktree, source_path,
                branch=branch, new_branch=False, run_environment=False)
            return bool(recreated), ""

        switched, error = await asyncio.to_thread(switch_main_checkout, base_root, branch)
        if not switched:
            # The worktree was already destroyed above, so these two are the
            # user's only recovery handles. Discarding their results left the
            # protected workspace gone and the stash unrestored with nothing in
            # the payload to act on. Mirrors the rollback below.
            checkout_rollback_errors: list[str] = []
            try:
                recreated, recreation_error = await recreate_source_worktree()
                if recreation_error:
                    checkout_rollback_errors.append(f"create_worktree:{recreation_error}")
            except Exception as exc:
                recreated = False
                checkout_rollback_errors.append(f"create_worktree:{exc}")
            if not recreated and not checkout_rollback_errors:
                checkout_rollback_errors.append("create_worktree:failed")
            if recreated and stash_ref and handoff_snapshot is None:
                restored_stash, stash_error = await to_thread_cancel_safe(
                    restore_workspace_stash, source_path, stash_ref
                )
                if not restored_stash:
                    checkout_rollback_errors.append(f"restore_workspace_stash:{stash_error}")
            if recreated:
                projection_errors = await _switch_active_sessions_to_conversation_workspace(
                    session,
                    conversation,
                    announce_initiator=False,
                    source="conversation.worktree.handoff.rollback_checkout",
                )
                checkout_rollback_errors.extend(f"project_session:{owner}" for owner in projection_errors)
            if checkout_rollback_errors:
                logger.error(
                    "Local handoff rollback incomplete for conversation %s: %s",
                    conversation_id,
                    ", ".join(checkout_rollback_errors),
                )
            message = f"Failed to switch the local checkout: {error}"
            if checkout_rollback_errors:
                message += " Automatic recovery did not finish; manual recovery is required."
                if stash_ref:
                    message += f" Changes remain in Git stash {stash_ref} in {base_root}."
            await session.emit_command_result(
                "conversation.worktree.handoff.execute",
                message,
                level="error",
                data={
                    **preflight,
                    "reason": "checkout_switch_failed",
                    "stash_ref": stash_ref,
                    "rollback_completed": not checkout_rollback_errors,
                    "rollback_errors": checkout_rollback_errors,
                    "recovery_required": bool(checkout_rollback_errors),
                },
            )
            return True
        updated, binding_warning = await _persist_workspace_binding(
            session,
            conversation_id,
            workspace_root=str(base_root),
            git_branch=branch,
            worktree_path="",
            git_isolated=False,
        )
        if updated is None:
            rollback_errors: list[str] = []
            restored_checkout, checkout_error = await to_thread_cancel_safe(
                restore_main_checkout,
                base_root,
                branch=previous_main_branch,
                head=previous_main_head,
            )
            if not restored_checkout:
                rollback_errors.append(f"restore_main_checkout:{checkout_error}")
            recreated = False
            if restored_checkout:
                try:
                    recreated, recreation_error = await recreate_source_worktree()
                    if recreation_error:
                        rollback_errors.append(f"recreate_worktree:{recreation_error}")
                except Exception as exc:
                    rollback_errors.append(f"recreate_worktree:{exc}")
                if not recreated and not any(
                    error.startswith("recreate_worktree:") for error in rollback_errors
                ):
                    rollback_errors.append("recreate_worktree:failed")
            if recreated and stash_ref and handoff_snapshot is None:
                restored, restore_error = await to_thread_cancel_safe(
                    restore_workspace_stash,
                    source_path,
                    stash_ref,
                )
                if not restored:
                    rollback_errors.append(f"restore_worktree_stash:{restore_error}")
            projection_errors = await _switch_active_sessions_to_conversation_workspace(
                session,
                conversation,
                announce_initiator=False,
                source="conversation.worktree.handoff.rollback_binding",
            )
            rollback_errors.extend(
                f"project_session:{session_id}" for session_id in projection_errors
            )
            await session.emit_command_result(
                "conversation.worktree.handoff.execute",
                (
                    "The workspace binding could not be committed; the protected workspace was restored."
                    if not rollback_errors
                    else "The workspace binding failed and automatic rollback needs manual recovery."
                ),
                level="error",
                data={
                    **preflight,
                    "reason": "workspace_binding_failed",
                    "binding_error": binding_warning,
                    "stash_ref": stash_ref,
                    "rollback_completed": not rollback_errors,
                    "rollback_errors": rollback_errors,
                    "recovery_required": bool(rollback_errors),
                },
            )
            return True
        if binding_warning:
            handoff_warnings.append(
                "The workspace binding committed, but storage reported a recoverable warning."
            )
            preflight = {**preflight, "binding_warning": binding_warning}
        if stash_ref:
            restored, error = await restore_stash_with_bytes(base_root)
            if not restored:
                handoff_warnings.append(
                    "Local checkout switched, but restoring stashed changes conflicted. "
                    "The stash is retained for recovery."
                )
                preflight = {
                    **preflight,
                    "stash_ref": stash_ref,
                    "stash_error": error,
                    "workspace_root": str(base_root),
                }
            else:
                await to_thread_cancel_safe(drop_workspace_stash, base_root, stash_ref)

    projection_errors = await _switch_active_sessions_to_conversation_workspace(
        session,
        updated,
        announce_initiator=True,
        source="conversation.worktree.handoff",
    )
    projection_errors.extend(await _broadcast_conversation_lists(session))
    projection_errors = list(dict.fromkeys(projection_errors))
    await session.emit_command_result(
        "conversation.worktree.handoff.execute",
        " ".join(handoff_warnings) or (
            "Moved task to protected workspace."
            if target_kind == "worktree"
            else "Moved task to local checkout."
        ),
        level="warning" if handoff_warnings or projection_errors else "success",
        data={
            **preflight,
            "completed": True,
            **({"stash_ref": stash_ref} if stash_ref else {}),
            "workspace_root": str(getattr(updated, "workspace_root", "") or ""),
            "worktree_path": str(getattr(updated, "worktree_path", "") or ""),
            "git_branch": str(getattr(updated, "git_branch", "") or ""),
            "git_isolated": bool(getattr(updated, "git_isolated", False)),
            "revision": int(getattr(updated, "revision", 0) or 0),
            "projection_errors": projection_errors,
        },
    )
    return True


async def _persist_workspace_binding(
    session: "WebSocketSession",
    conversation_id: str,
    *,
    workspace_root: str,
    git_branch: str,
    worktree_path: str,
    git_isolated: bool,
) -> tuple[Any | None, str]:
    """Commit a workspace binding and detect post-commit filesystem errors."""

    def commit_binding():
        owner_root = worktree_path or workspace_root
        session.attachment_store.share_for_conversation(
            conversation_id, conversation_id, owner_root,
        )
        session.artifact_store.share_for_conversation(
            conversation_id, conversation_id, owner_root,
        )
        return session.conversation_repo.update_workspace_binding(
            conversation_id,
            workspace_root=workspace_root,
            git_branch=git_branch,
            worktree_path=worktree_path,
            git_isolated=git_isolated,
        )

    try:
        updated = await to_thread_cancel_safe(commit_binding)
    except Exception as exc:
        logger.exception(
            "Failed to persist workspace binding for %s",
            conversation_id,
        )
        current = await to_thread_cancel_safe(session.conversation_repo.get_conversation, conversation_id)
        if current is not None and (
            str(getattr(current, "workspace_root", "") or "") == str(workspace_root or "")
            and str(getattr(current, "git_branch", "") or "") == str(git_branch or "")
            and str(getattr(current, "worktree_path", "") or "") == str(worktree_path or "")
            and bool(getattr(current, "git_isolated", False)) is bool(git_isolated)
        ):
            return current, str(exc)
        return None, str(exc)
    if updated is None:
        current = await to_thread_cancel_safe(session.conversation_repo.get_conversation, conversation_id)
        if current is not None and (
            str(getattr(current, "workspace_root", "") or "") == str(workspace_root or "")
            and str(getattr(current, "git_branch", "") or "") == str(git_branch or "")
            and str(getattr(current, "worktree_path", "") or "") == str(worktree_path or "")
            and bool(getattr(current, "git_isolated", False)) is bool(git_isolated)
        ):
            return current, "Workspace binding committed without a returned record"
        return None, "Conversation disappeared while the workspace binding was committed"
    return updated, ""


async def _restore_removed_conversation_worktree(
    session: "WebSocketSession",
    conversation: Any,
    cleanup: dict[str, Any],
) -> dict[str, Any]:
    """Compensate a cleanup whose conversation binding did not commit."""

    from backend.workspace.worktree import WorktreeManager

    raw_path = str(
        cleanup.get("path")
        or getattr(conversation, "worktree_path", "")
        or getattr(conversation, "workspace_root", "")
        or ""
    ).strip()
    raw_branch = str(
        cleanup.get("branch")
        or getattr(conversation, "git_branch", "")
        or ""
    ).strip()
    raw_base_root = str(cleanup.get("workspace_root") or "").strip()
    if not raw_path:
        return {
            "restored": False,
            "path": "",
            "errors": ["recreate_worktree:missing_path"],
        }
    worktree_path = Path(raw_path).resolve()
    try:
        base_root = (
            Path(raw_base_root).resolve()
            if raw_base_root
            else await to_thread_cancel_safe(session.main_worktree_root, worktree_path)
        )
        manager = await to_thread_cancel_safe(WorktreeManager, base_root)
        restored = await to_thread_cancel_safe(
            manager.restore_removed_worktree,
            worktree_path,
            branch=raw_branch,
            expected_head=str(cleanup.get("head") or ""),
            snapshot_id=str(cleanup.get("snapshot_id") or ""),
        )
    except Exception as exc:
        logger.exception(
            "Failed to recreate worktree for conversation %s after binding failure",
            getattr(conversation, "id", ""),
        )
        return {
            "restored": False,
            "path": str(worktree_path),
            "errors": [f"recreate_worktree:{exc}"],
        }
    if not restored.restored:
        return {
            "restored": False,
            "path": str(restored.path or worktree_path),
            "errors": [f"recreate_worktree:{restored.error or 'failed'}"],
        }
    return {
        "restored": True,
        "path": str(restored.path or worktree_path),
        "errors": [],
    }


async def handle_conversation_clear(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.conversation_payload_service import (
        build_conversation_clear_outcome,
        build_conversation_switched_payload,
        parse_conversation_clear_request,
    )

    request = parse_conversation_clear_request(data, active_conversation_id=str(session.active_conversation_id or ""))
    if not request.conversation_id:
        # Returning falsy here made the dispatcher answer "Unsupported command
        # 'conversation.clear'" / "/clear is unavailable in this runtime", which
        # misattributes "no active conversation" to a missing capability.
        await session.emit_command_result(
            "clear",
            "There is no active conversation to clear.",
            level="error",
            data={"reason": "no_active_conversation"},
        )
        return True
    target = await to_thread_cancel_safe(session.conversation_repo.get_conversation, request.conversation_id)
    if target is None:
        await session.emit_command_result(
            "clear",
            f"Conversation '{request.conversation_id}' no longer exists.",
            level="error",
            data={"conversation_id": request.conversation_id, "reason": "conversation_not_found"},
        )
        return True
    owner_sessions = _all_resource_sessions(session)
    stopped = True
    for owner_session in owner_sessions:
        try:
            stopped = (
                await _stop_conversation_run(
                    owner_session,
                    request.conversation_id,
                    reason="conversation_cleared",
                )
                and stopped
            )
        except Exception:
            logger.exception(
                "Failed to stop conversation %s before clear in session %s",
                request.conversation_id,
                owner_session.session_id,
            )
            stopped = False
    if not stopped:
        await session.emit_command_result(
            "clear",
            "The agent run did not stop within the lifecycle deadline; conversation history was not cleared.",
            level="error",
            data={"conversation_id": request.conversation_id, "reason": "run_still_active"},
        )
        return True
    mutation_claim = _try_claim_conversation_mutation(
        session,
        request.conversation_id,
        operation="clear",
    )
    if mutation_claim is None:
        await session.emit_command_result(
            "clear",
            "Another REST, scheduled, or websocket run started before the clear fence was acquired; conversation history was not cleared.",
            level="error",
            data={
                "conversation_id": request.conversation_id,
                "reason": "run_active",
                "retryable": True,
            },
        )
        return True

    cleanup_owner = _conversation_cleanup_owner(session, request.conversation_id)
    try:
        background_stopped = await await_with_deadline(
            asyncio.gather(*(
                owner_session.background_manager.destroy_for_conversation(request.conversation_id)
                for owner_session in owner_sessions
            )),
            timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
            label=f"background commands before clearing conversation {request.conversation_id}",
            owner=cleanup_owner,
        )
        if not background_stopped:
            await session.emit_command_result(
                "clear",
                "Background commands could not be stopped within the cleanup deadline; conversation history was kept intact.",
                level="error",
                data={
                    "conversation_id": request.conversation_id,
                    "reason": "background_command_active",
                    "retryable": True,
                },
            )
            return True
        from backend.preview.launcher import stop_preview_launches_for_conversation

        workspace_resources_stopped = await await_with_deadline(
            asyncio.gather(
                *(
                    owner_session.terminal_manager.destroy_sessions_for_conversation(request.conversation_id)
                    for owner_session in owner_sessions
                ),
                stop_preview_launches_for_conversation(request.conversation_id),
            ),
            timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
            label=f"terminal and preview resources before clearing conversation {request.conversation_id}",
            owner=cleanup_owner,
        )
        if not workspace_resources_stopped:
            await session.emit_command_result(
                "clear",
                "Terminal or preview resources could not be stopped within the cleanup deadline; conversation history was kept intact.",
                level="error",
                data={
                    "conversation_id": request.conversation_id,
                    "reason": "workspace_resource_active",
                    "retryable": True,
                },
            )
            return True

        previous_snapshot = dict(getattr(target, "context_snapshot", {}) or {})
        retained_plan_snapshot: dict[str, Any] = {}
        if request.preserve_plan:
            from backend.agent.plans import (
                PLAN_FILE_REFERENCE_KEY,
                PLAN_RECOVERY_STATUS_KEY,
                PLAN_SLUG_KEY,
                plan_path_for_snapshot,
                plan_file_reference,
                read_plan,
                write_plan,
            )

            slug = previous_snapshot.get(PLAN_SLUG_KEY)
            if slug:
                retained_plan_snapshot[PLAN_SLUG_KEY] = slug
                path = plan_path_for_snapshot(
                    previous_snapshot,
                    getattr(target, "workspace_root", "") or None,
                )
                if path is not None:
                    plan_content = request.plan_content or read_plan(path) or ""
                    if request.plan_content:
                        write_plan(path, request.plan_content)
                    retained_plan_snapshot[PLAN_FILE_REFERENCE_KEY] = plan_file_reference(
                        path,
                        plan_content or None,
                    )
                    retained_plan_snapshot[PLAN_RECOVERY_STATUS_KEY] = (
                        "available" if plan_content else "missing"
                    )

        from backend.memory.settings import memory_settings_for_workspace

        clear_config_cwd = str(
            getattr(target, "execution_cwd", "")
            or getattr(target, "workspace_root", "")
            or ""
        ).strip()
        clear_memory_settings = memory_settings_for_workspace(clear_config_cwd)
        clean_memory_mode = (
            "enabled"
            if bool(getattr(clear_memory_settings, "generate_memories", True))
            else "disabled"
        )
        updated = session.conversation_repo.clear_conversation(
            request.conversation_id,
            context_snapshot=retained_plan_snapshot,
            clean_memory_mode=clean_memory_mode,
        )
        if updated is None:
            await emit_conversation_not_found(session, request.conversation_id)
            await session.emit_command_result(
                "clear",
                f"Conversation '{request.conversation_id}' no longer exists.",
                level="error",
                data={"conversation_id": request.conversation_id, "reason": "not_found"},
            )
            return True

        _schedule_long_term_memory_forgetting(session, target)
        cleanup_errors: list[str] = []
        # A renderer may connect while cancellation and resource teardown are
        # awaiting. Re-read the live set before purging and projecting the
        # committed atomic clear.
        final_owner_sessions = _all_resource_sessions(session)
        for owner_session in final_owner_sessions:
            _counts, runtime_errors = await _purge_conversation_runtime_state(
                owner_session,
                request.conversation_id,
                preserve_message_board=True,
            )
            cleanup_errors.extend(
                f"{owner_session.session_id}:{error}" for error in runtime_errors
            )
            if not owner_session.is_connected or request.conversation_id != owner_session.active_conversation_id:
                continue
            _clear_context_builder(owner_session, reason="conversation.clear")
            current = await to_thread_cancel_safe(
                owner_session.conversation_repo.get_conversation,
                request.conversation_id,
            )
            if current is None:
                cleanup_errors.append(f"{owner_session.session_id}:reload")
                continue
            owner_session.load_active_conversation_snapshot(
                request.conversation_id,
                current.context_snapshot,
                snapshot_revision=current.revision,
            )
            await owner_session.send_payload(
                await asyncio.to_thread(build_conversation_switched_payload,
                    current,
                    is_hydrating=False,
                    runtime_snapshot=owner_session.runtime_snapshot(),
                    artifact_store=owner_session.artifact_store,
                    authoritative_empty=True,
                ),
                log_context="conversation.switched",
            )
            try:
                from backend.ws.handlers.session import emit_session_usage_snapshot

                await emit_session_usage_snapshot(owner_session)
            except Exception:
                logger.exception(
                    "Failed to refresh usage after clearing conversation %s for session %s",
                    request.conversation_id,
                    owner_session.session_id,
                )
        _replay_counts, replay_errors = await _purge_conversation_replay_state(
            session,
            request.conversation_id,
        )
        cleanup_errors.extend(replay_errors)
        cleanup_errors.extend(
            f"{session_id}:conversation_list"
            for session_id in await _broadcast_conversation_lists(session)
        )

        outcome = build_conversation_clear_outcome()
        if session.ws_manager is not None:
            if not await session.ws_manager.unload_conversation_execution(request.conversation_id, reason="conversation_cleared"):
                cleanup_errors.append("execution_unload")
        outcome_data = {
            **dict(outcome.data or {}),
            "conversation_id": request.conversation_id,
            "revision": int(getattr(updated, "revision", 0) or 0),
            "cleanup_errors": list(dict.fromkeys(cleanup_errors)),
        }
        await session.emit_command_result(
            outcome.command,
            (
                "Conversation cleared, but one or more secondary runtime records need resynchronization."
                if cleanup_errors
                else outcome.message
            ),
            level="warning" if cleanup_errors else outcome.level,
            data=outcome_data,
        )
        return True
    finally:
        _release_conversation_mutation(mutation_claim)


async def handle_conversation_truncate(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.conversation_payload_service import (
        parse_conversation_truncate_request,
    )

    request = parse_conversation_truncate_request(data, active_conversation_id=str(session.active_conversation_id or ""))
    if request.error is not None:
        outcome = request.error
        await session.emit_command_result(
            outcome.command,
            outcome.message,
            level=outcome.level,
            data=outcome.data,
        )
        return True

    target = await to_thread_cancel_safe(session.conversation_repo.get_conversation, request.conversation_id)
    if target is None:
        await emit_conversation_not_found(session, request.conversation_id)
        return True
    from backend.agent.side_conversation import is_temporary_side_chat_record

    if is_temporary_side_chat_record(target):
        await session.emit_command_result(
            "conversation.truncate",
            "Temporary side conversations cannot rewind or edit inherited history.",
            level="error",
            data={"conversation_id": request.conversation_id, "reason": "temporary_side_chat"},
        )
        return True
    mutation_claim = _try_claim_conversation_mutation(
        session,
        request.conversation_id,
        operation="truncate",
    )
    if mutation_claim is None:
        await session.emit_command_result(
            "conversation.truncate",
            "Stop the running task before rewinding this conversation.",
            level="error",
            data={
                "conversation_id": request.conversation_id,
                "reason": "run_active",
                "retryable": True,
            },
        )
        return True
    try:
        return await _handle_conversation_truncate_claimed(session, request, target)
    finally:
        _release_conversation_mutation(mutation_claim)


async def _handle_conversation_truncate_claimed(
    session: "WebSocketSession",
    request: Any,
    target: Any,
) -> bool:
    from backend.services.conversation_payload_service import (
        build_conversation_switched_payload,
        build_conversation_truncate_failed_outcome,
        build_conversation_truncated_outcome,
    )

    from backend.ws.conversation_activity import live_subagent_count

    if live_subagent_count(request.conversation_id):
        await session.emit_command_result(
            "conversation.truncate",
            "Stop the conversation's live subagents before rewinding this conversation.",
            level="error",
            data={
                "conversation_id": request.conversation_id,
                "reason": "subagent_active",
                "retryable": True,
            },
        )
        return True

    updated = session.conversation_runtime.rewind_to_user_turn(
        conversation=target,
        retry_from_message_id=request.message_id,
    )
    if updated is None:
        outcome = build_conversation_truncate_failed_outcome(
            conversation_id=request.conversation_id,
            message_id=request.message_id,
        )
        await session.emit_command_result(
            outcome.command,
            outcome.message,
            level=outcome.level,
            data=outcome.data,
        )
        return True

    cancelled_queued_items: list[dict[str, Any]] = []
    seen_queued_keys: set[tuple[str, str, str]] = set()
    for owner_session in _all_resource_sessions(session):
        queued_snapshot = list(owner_session.run_manager.queued_user_message_snapshot(request.conversation_id))
        owner_session.run_manager.clear_user_message_queue(request.conversation_id)
        for queued_item in queued_snapshot:
            dedupe_key = (
                str(queued_item.get("message_id") or "").strip(),
                str(queued_item.get("user_message_id") or "").strip(),
                str(queued_item.get("client_command_id") or "").strip(),
            )
            if dedupe_key in seen_queued_keys:
                continue
            seen_queued_keys.add(dedupe_key)
            cancelled_queued_items.append(queued_item)
        guardian = owner_session.__dict__.get("_conversation_guardian_hosts", {}).pop(request.conversation_id, None)
        if guardian is not None:
            with suppress(Exception):
                await guardian.aclose()

    if session.ws_manager is not None:
        from backend.ws.passive_context import reset_passive_context_key

        reset_targets: list[Any] = []
        store_id = session.conversation_repo.store_instance_id()
        thread_runtime = session.ws_manager.execution_contexts.thread_runtime_for(store_id, request.conversation_id)
        if thread_runtime is not None:
            reset_targets.append(thread_runtime)
        exec_ctx = session.ws_manager.execution_contexts.context_for(request.conversation_id)
        if exec_ctx is not None and getattr(exec_ctx, "thread_runtime", None) is not None:
            if exec_ctx.thread_runtime not in reset_targets:
                reset_targets.append(exec_ctx.thread_runtime)
        for runtime_obj in reset_targets:
            reset_passive_context_key(runtime_obj)

    # Purge stale pre-truncation replay entries BEFORE emitting post-truncation
    # queue cancellation and conversation.switched events so reconnects replay them.
    await _purge_conversation_replay_state(session, request.conversation_id)

    if cancelled_queued_items:
        execution_owner = (
            session.ws_manager.execution_session_for_conversation(request.conversation_id)
            if session.ws_manager is not None
            else None
        )
        for index, queued_item in enumerate(cancelled_queued_items):
            user_msg_id = str(queued_item.get("user_message_id") or "").strip()
            msg_id = str(
                queued_item.get("message_id")
                or user_msg_id
                or queued_item.get("client_command_id")
                or f"truncated:{index}"
            ).strip()
            event = AgentEvent.user_message_queue_updated(
                status="cancelled",
                conversation_id=request.conversation_id,
                message_id=msg_id,
                user_message_id=user_msg_id,
                reason="conversation_truncated",
            )
            if execution_owner is not None and getattr(execution_owner, "is_connected", True):
                await execution_owner.send_event(event)
            else:
                for live_session in _all_live_sessions(session):
                    if not getattr(live_session, "is_connected", True):
                        continue
                    with suppress(Exception):
                        await live_session.send_event(event)

    for owner_session in _all_live_sessions(session):
        if request.conversation_id != owner_session.active_conversation_id:
            continue
        current = await to_thread_cancel_safe(
            owner_session.conversation_repo.get_conversation,
            request.conversation_id,
        )
        if current is None:
            continue
        owner_session.load_active_conversation_snapshot(current.id, current.context_snapshot, snapshot_revision=current.revision)
        owner_session.sync_permission_mode_with_active_conversation(source="conversation.truncate")
        await owner_session.send_payload(
            await asyncio.to_thread(build_conversation_switched_payload,
                current,
                is_hydrating=False,
                runtime_snapshot=owner_session.runtime_snapshot(),
                artifact_store=owner_session.artifact_store,
                authoritative_empty=not bool(current.transcript),
            ),
            log_context="conversation.switched",
        )
        try:
            from backend.ws.handlers.session import emit_session_usage_snapshot

            await emit_session_usage_snapshot(owner_session)
        except Exception:
            logger.exception(
                "Failed to refresh usage after truncating conversation %s for session %s",
                request.conversation_id,
                owner_session.session_id,
            )

    # Truncation removes transcript content like delete/clear/archive do;
    # prune orphaned attachments no longer referenced in the rewound transcript
    # and schedule forgetting.
    from backend.services.chat_api_service import transcript_attachment_ids

    dropped_attachment_ids = (
        transcript_attachment_ids(getattr(target, "transcript", []))
        - transcript_attachment_ids(getattr(updated, "transcript", []))
    )
    if dropped_attachment_ids and getattr(session, "attachment_store", None) is not None:
        truncate_ws = str(
            session.session_lifecycle.workspace_root_for_conversation(updated) or ""
        )
        truncate_art_store = getattr(session, "artifact_store", None)
        for orphan_id in dropped_attachment_ids:
            with suppress(Exception):
                await asyncio.to_thread(
                    session.attachment_store.delete_one,
                    orphan_id,
                    conversation_id=request.conversation_id,
                    workspace_root=truncate_ws,
                )
            if truncate_art_store is not None and callable(getattr(truncate_art_store, "delete_one", None)):
                with suppress(Exception):
                    await asyncio.to_thread(
                        truncate_art_store.delete_one,
                        orphan_id,
                        conversation_id=request.conversation_id,
                        workspace_root=truncate_ws,
                    )
    _schedule_long_term_memory_forgetting(session, updated)

    projection_errors = await _broadcast_conversation_lists(session)
    outcome = build_conversation_truncated_outcome(updated, message_id=request.message_id)
    await session.emit_command_result(
        outcome.command,
        (
            f"{outcome.message} One or more windows need to resynchronize."
            if projection_errors
            else outcome.message
        ),
        level="warning" if projection_errors else outcome.level,
        data={**dict(outcome.data or {}), "projection_errors": projection_errors},
    )
    return True


async def handle_conversation_memory_mode_set(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.conversation_payload_service import parse_conversation_memory_mode_request

    request = parse_conversation_memory_mode_request(data, active_conversation_id=str(session.active_conversation_id or ""))
    existing = await to_thread_cancel_safe(session.conversation_repo.get_conversation, request.conversation_id)
    if existing is None:
        await emit_conversation_not_found(session, request.conversation_id)
        from backend.ws.command_results import emit_command_error
        await emit_command_error(
            session,
            "conversation.memory_mode.set",
            f"Conversation '{request.conversation_id}' not found",
            data={"conversation_id": request.conversation_id, "applied": False},
        )
        return True

    if request.memory_mode not in {"enabled", "disabled"}:
        await session.emit_command_result(
            "conversation.memory_mode.set",
            f"Unsupported memory mode '{request.memory_mode}'.",
            level="error",
            data={
                "conversation_id": request.conversation_id,
                "reason": "invalid_memory_mode",
                "applied": False,
            },
        )
        return True

    if _conversation_has_active_run(session, request.conversation_id):
        await session.emit_command_result(
            "conversation.memory_mode.set",
            "Stop the active agent run before changing long-term memory eligibility.",
            level="warning",
            data={
                "conversation_id": request.conversation_id,
                "reason": "run_active",
                "applied": False,
            },
        )
        return True
    mutation_claim = _try_claim_conversation_mutation(
        session,
        request.conversation_id,
        operation="memory_mode_set",
    )
    if mutation_claim is None:
        await session.emit_command_result(
            "conversation.memory_mode.set",
            "A conversation run started before the memory-mode update acquired ownership.",
            level="warning",
            data={
                "conversation_id": request.conversation_id,
                "reason": "run_active",
                "retryable": True,
                "applied": False,
            },
        )
        return True
    try:
        updated = session.conversation_repo.update_memory_mode(
            request.conversation_id,
            request.memory_mode,
        )
        if updated is None:
            await emit_conversation_not_found(session, request.conversation_id)
            from backend.ws.command_results import emit_command_error
            await emit_command_error(
                session,
                "conversation.memory_mode.set",
                f"Conversation '{request.conversation_id}' not found",
                data={"conversation_id": request.conversation_id, "applied": False},
            )
            return True
        projection_errors = await _broadcast_conversation_lists(session)
        await session.emit_command_result(
            "conversation.memory_mode.set",
            (
                "Memory mode updated, but one or more windows need to resynchronize."
                if projection_errors
                else ""
            ),
            level="warning" if projection_errors else "info",
            data={
                "conversation_id": request.conversation_id,
                "applied": True,
                "memory_mode": updated.memory_mode,
                "memory_polluted": bool(updated.memory_polluted),
                "memory_pollution_sources": list(updated.memory_pollution_sources),
                "revision": int(getattr(updated, "revision", 0) or 0),
                "projection_errors": projection_errors,
            },
        )
        if updated.memory_mode == "disabled":
            _schedule_long_term_memory_forgetting(session, updated)
        return True
    finally:
        _release_conversation_mutation(mutation_claim)


def _schedule_long_term_memory_forgetting(
    session: "WebSocketSession",
    conversation: Any,
    workspace_root: Path | str | None = None,
) -> None:
    from backend.config import load_config
    from backend.memory.file_memory import FileMemory

    resolved_workspace = (
        workspace_root
        if workspace_root is not None
        else session.session_lifecycle.workspace_root_for_conversation(conversation)
    )
    authoritative_workspace = FileMemory.resolve_workspace_identity(resolved_workspace) or resolved_workspace
    config_cwd = (
        authoritative_workspace
        if resolved_workspace and not Path(resolved_workspace).exists()
        else resolved_workspace
    )
    config = load_config(cwd=config_cwd, resolve_credentials=False)
    try:
        from backend.memory.generation import schedule_memory_forgetting

        memory_llm = getattr(session, "llm", None) if config.feature_flags.enabled("memories") else None
        memory_task = schedule_memory_forgetting(
            repository=session.conversation_repo,
            llm=memory_llm,
            workspace_root=authoritative_workspace,
            conversation_id=str(conversation.id),
            token_budget=int(
                getattr(getattr(session.config, "token_budget", None), "total", 0)
                or 0
            ),
            settings=config.memories,
        )
        from backend.ws.agent_runner import _lease_session_llm_for_task

        _lease_session_llm_for_task(session, memory_llm, memory_task)
    except Exception:
        logger.exception(
            "Failed to schedule memory forgetting for conversation %s",
            getattr(conversation, "id", ""),
        )


def _memory_reset_active_conversation_ids(session: "WebSocketSession") -> list[str]:
    active: set[str] = set()
    for summary in session.conversation_repo.list_conversations(include_attached=True):
        if _conversation_has_active_run(session, summary.id):
            active.add(summary.id)

    try:
        from backend.agent.runtime import default_runtime

        runtime_snapshot = default_runtime().list_runs(include_subagents=True)
        run_conversations = {
            str(run.get("run_id") or ""): str(run.get("conversation_id") or "")
            for run in runtime_snapshot.get("runs", [])
            if isinstance(run, dict)
        }
        for run in runtime_snapshot.get("runs", []):
            if not isinstance(run, dict) or str(run.get("status") or "") != "running":
                continue
            conversation_id = str(run.get("conversation_id") or "").strip()
            if conversation_id:
                active.add(conversation_id)
        for child in runtime_snapshot.get("subagents", []):
            if not isinstance(child, dict):
                continue
            running = str(child.get("status") or "") == "running" or str(
                child.get("background_task") or ""
            ) in {"queued", "running"}
            if not running:
                continue
            conversation_id = run_conversations.get(
                str(child.get("parent_run_id") or ""),
                "",
            )
            if conversation_id:
                active.add(conversation_id)
    except Exception:
        logger.exception("Failed to inspect runtime before memory reset")
        active.add("runtime-status-unknown")
    return sorted(active)


async def _handle_memory_reset_impl(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    """Implement MiniCode's destructive global ``memory/reset`` contract."""

    if data.get("confirmed") is not True:
        await session.emit_command_result(
            "memory.reset",
            "Explicit confirmation is required before clearing memory.",
            level="error",
            data={"reason": "confirmation_required"},
        )
        return True

    active_conversation_ids = await to_thread_cancel_safe(_memory_reset_active_conversation_ids, session)
    if active_conversation_ids:
        await session.emit_command_result(
            "memory.reset",
            "Stop active agents before clearing memory.",
            level="warning",
            data={
                "reason": "run_active",
                "conversation_ids": active_conversation_ids,
            },
        )
        return True

    manager = getattr(session, "memory_manager", None)
    reset_files = getattr(manager, "reset", None)
    if not callable(reset_files):
        await session.emit_command_result(
            "memory.reset",
            "File-backed memory is not available.",
            level="error",
            data={"reason": "memory_unavailable"},
        )
        return True

    try:
        file_result = await to_thread_cancel_safe(reset_files)
    except Exception as exc:
        logger.exception("Failed to reset file-backed memory")
        await session.emit_command_result(
            "memory.reset",
            f"Memory files could not be cleared: {exc}",
            level="error",
            data={"reason": "file_reset_failed"},
        )
        return True

    try:
        repository_result = await to_thread_cancel_safe(
            session.conversation_repo.reset_memory_state
        )
    except Exception as exc:
        logger.exception("Memory files reset but conversation memory reset failed")
        await session.emit_command_result(
            "memory.reset",
            f"Memory files were cleared, but task memory cleanup failed: {exc}",
            level="error",
            data={"reason": "conversation_reset_failed", "files_reset": True},
        )
        return True

    for owner_session in _all_live_sessions(session):
        active_id = str(owner_session.active_conversation_id or "")
        if active_id:
            refreshed = await to_thread_cancel_safe(owner_session.conversation_repo.get_conversation, active_id)
            if refreshed is not None:
                owner_session.load_active_conversation_snapshot(
                    active_id,
                    refreshed.context_snapshot,
                    snapshot_revision=refreshed.revision,
                )
        await owner_session.send_conversation_list()

    cleanup_pending = bool(getattr(file_result, "cleanup_pending", False))
    payload = {
        "files_removed": int(getattr(file_result, "files_removed", 0)),
        "directories_removed": int(getattr(file_result, "directories_removed", 0)),
        "cleanup_pending": cleanup_pending,
        **repository_result,
    }
    await session.emit_command_result(
        "memory.reset",
        (
            "Memory was reset; an old temporary directory will be cleaned up later."
            if cleanup_pending
            else "Memory was reset. Task transcripts and memory modes were preserved."
        ),
        level="warning" if cleanup_pending else "success",
        data=payload,
    )
    return True


async def handle_memory_reset(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    """Run memory/reset behind the shared MiniCode maintenance barrier."""

    if data.get("confirmed") is not True:
        return await _handle_memory_reset_impl(session, data)
    active = _memory_reset_active_conversation_ids(session)
    if active:
        return await _handle_memory_reset_impl(session, data)

    from backend.memory.generation import begin_memory_reset, end_memory_reset

    pending = await begin_memory_reset(timeout=5.0)
    if pending is None:
        await session.emit_command_result(
            "memory.reset",
            "Memory maintenance is already stopping or resetting.",
            level="warning",
            data={"reason": "memory_maintenance_busy"},
        )
        return True
    if pending:
        await session.emit_command_result(
            "memory.reset",
            "Memory maintenance did not stop within the safety window; nothing was reset.",
            level="error",
            data={"reason": "memory_maintenance_busy", "pending_workers": len(pending)},
        )
        return True
    try:
        # The implementation performs the second active-run check after all
        # background memory writers have been drained, closing the TOCTOU gap.
        return await _handle_memory_reset_impl(session, data)
    finally:
        end_memory_reset()


async def handle_conversation_permission_mode_set(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.conversation_permission_service import plan_permission_mode_update

    plan = plan_permission_mode_update(data, active_conversation_id=str(session.active_conversation_id or ""), config=session.config)
    if plan.error_event is not None:
        from backend.ws.command_results import emit_command_error
        await emit_command_error(session, "conversation.permission_mode.set", plan.error_event)
        return True

    if plan.session_only:
        if session.set_permission_context_mode(plan.requested, source=plan.source):
            await session.emit_permission_mode_updated()
            await session.session_lifecycle.send_task_runtime_update()
        await session.send_conversation_list()
        await session.emit_command_result(
            "conversation.permission_mode.set",
            "",
            data={"mode": plan.requested, "conversation_id": ""},
        )
        return True

    updated = await to_thread_cancel_safe(
        session.conversation_repo.update_permission_mode,
        plan.conversation_id,
        plan.requested,
    )
    if updated is None:
        await emit_conversation_not_found(session, plan.conversation_id)
        from backend.ws.command_results import emit_command_error
        await emit_command_error(
            session,
            "conversation.permission_mode.set",
            f"Conversation '{plan.conversation_id}' not found",
            data={"conversation_id": plan.conversation_id},
        )
        return True

    for owner_session in _all_live_sessions(session):
        if plan.conversation_id != owner_session.active_conversation_id:
            continue
        owner_session.set_permission_context_mode(plan.requested, source=plan.source)
        await owner_session.emit_permission_mode_updated()
        if plan.auto_approve_reason:
            await owner_session.auto_approve_pending_tool_approvals(
                reason=plan.auto_approve_reason,
                conversation_id=plan.conversation_id,
            )
        await owner_session.session_lifecycle.send_task_runtime_update()

    projection_errors = await _broadcast_conversation_lists(session)
    await session.emit_command_result(
        "conversation.permission_mode.set",
        (
            "Conversation permission mode updated, but one or more windows need to resynchronize."
            if projection_errors
            else "Conversation permission mode updated."
        ),
        level="warning" if projection_errors else "info",
        data={
            "mode": plan.requested,
            "conversation_id": plan.conversation_id,
            "revision": int(getattr(updated, "revision", 0) or 0),
            "projection_errors": projection_errors,
        },
    )
    return True


async def _emit_goal_updated(
    session: "WebSocketSession",
    *,
    conversation_id: str,
    goal: dict[str, Any],
    source: str,
    updated_at: str = "",
    revision: int | None = None,
) -> None:
    from backend.services.conversation_goal_service import build_goal_updated_payload

    await session.send_payload(
        build_goal_updated_payload(
            conversation_id=conversation_id,
            goal=goal,
            source=source,
            updated_at=updated_at,
            revision=revision,
        ),
        log_context="goal.updated",
    )


async def handle_conversation_agent_mode_set(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.conversations.models import normalize_conversation_agent_mode
    from backend.ws.command_results import emit_command_error

    conversation_id = str(data.get("conversation_id") or "")
    mode = normalize_conversation_agent_mode(data.get("agent_mode"))
    updated = await to_thread_cancel_safe(session.conversation_repo.update_agent_mode, conversation_id, mode)
    if updated is None:
        await emit_command_error(session, "conversation.agent_mode.set", "Conversation not found.", data={"conversation_id": conversation_id})
        return True
    projection_errors = await _broadcast_conversation_lists(session)
    await session.emit_command_result("conversation.agent_mode.set", "Conversation mode updated.",
                                      level="warning" if projection_errors else "success",
                                      data={"conversation_id": conversation_id, "agent_mode": updated.agent_mode,
                                            "revision": updated.revision, "projection_errors": projection_errors})
    return True


async def handle_conversation_goal_set(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.conversation_goal_service import (
        GoalRequestError, normalize_goal_request, prepare_goal_action, resolve_goal_target,
    )

    conversation_id, target = resolve_goal_target(
        session.conversation_repo,
        data,
        active_conversation_id=str(session.active_conversation_id or ""),
    )
    source = str(data.get("source") or "websocket.command").strip() or "websocket.command"
    if not conversation_id:
        await session.emit_command_result("goal", "No active conversation to update.", level="warning")
        return True
    if target is None:
        await session.emit_command_result("goal", f"Conversation '{conversation_id}' not found.", level="error")
        return True

    from backend.config import load_config
    goal_config = load_config(cwd=session.session_lifecycle.workspace_root_for_conversation(target), resolve_credentials=False)
    if not goal_config.feature_flags.enabled("goals"):
        await session.emit_command_result("goal", "goals feature is disabled", level="error",
            data={"conversation_id": conversation_id})
        return True
    effective_config = goal_config.config_layer_stack.effective_config() if goal_config.config_layer_stack is not None else {}
    try:
        request = normalize_goal_request(data,
            max_token_budget=effective_config.get("goals", {}).get("max_goal_token_budget"))
    except GoalRequestError as error:
        await session.emit_command_result("goal", str(error), level="error", data={
            "conversation_id": conversation_id, "goal": dict(target.goal), "revision": target.revision,
        })
        return True

    # The permit also fences automatic admission. Validate before preparing
    # accounting, then read the actual owner and persist intent before writing.
    async with session._conversation_projection_lock(conversation_id):
        target = await to_thread_cancel_safe(
            session.conversation_repo.get_conversation_summary,
            conversation_id,
        )
        if target is None:
            await session.emit_command_result("goal", f"Conversation '{conversation_id}' not found.", level="error")
            return True
        if getattr(target, "archived", False):
            if request.action != "show":
                await session.emit_command_result(
                    "goal",
                    "Archived conversations cannot update or resume goals; unarchive the conversation first.",
                    level="error",
                    data={
                        "conversation_id": conversation_id,
                        "archived": True,
                        "reason": "conversation_archived",
                        "goal": dict(target.goal),
                        "revision": target.revision,
                    },
                )
                return True
            run_context = None
            wall_clock = None
            accounting = None
            current_goal = dict(target.goal)
            action = prepare_goal_action(
                request,
                conversation_id=conversation_id,
                current_goal=current_goal,
                source=source,
                execution_failure_goal_id="",
            )
            updated = target
        else:
            run_context = session.run_manager.context_for(conversation_id)
            store_identity = session.conversation_repo.store_instance_id()
            thread_runtime = session.execution_contexts.thread_runtime(store_identity, conversation_id)
            wall_clock = thread_runtime.goal_wall_clock
            accounting = None
            if run_context is not None:
                from backend.ws.agent_runner import is_plan_collaboration_mode

                stream_state = (getattr(session, "_conversation_streams", {}) or {}).get(conversation_id) or {}
                plan_collaboration_mode = is_plan_collaboration_mode(
                    stream_state,
                    start_request=getattr(run_context, "start_request", None),
                    conversation=target,
                )
                run_context.environment_thread_runtime = thread_runtime
                if not plan_collaboration_mode:
                    from backend.services.goal_runtime import GoalTurnAccounting
                    if run_context.goal_accounting is None:
                        run_context.goal_accounting = GoalTurnAccounting(session.conversation_repo, conversation_id,
                            wall_clock=wall_clock)
                    accounting = run_context.goal_accounting
                    if request.action == "show":
                        accounting.account()
                    else:
                        accounting.prepare_external_update()
                else:
                    wall_clock.clear_active(wall_clock.goal_id)
                    run_context.goal_accounting = None
            else:
                wall_clock.restore(target.goal)
                await to_thread_cancel_safe(wall_clock.account_idle, session.conversation_repo, conversation_id)
            target = await to_thread_cancel_safe(
                session.conversation_repo.get_conversation_summary,
                conversation_id,
            )
            if target is None:
                await session.emit_command_result("goal", f"Conversation '{conversation_id}' not found.", level="error")
                return True
            if getattr(target, "archived", False):
                await session.emit_command_result(
                    "goal",
                    "Archived conversations cannot update or resume goals; unarchive the conversation first.",
                    level="error",
                    data={
                        "conversation_id": conversation_id,
                        "archived": True,
                        "reason": "conversation_archived",
                        "goal": dict(target.goal),
                        "revision": target.revision,
                    },
                )
                return True
            current_goal = dict(target.goal)
            execution_failure_goal_id = accounting.execution_failure_goal_id if accounting is not None else ""
            action = prepare_goal_action(request, conversation_id=conversation_id,
                current_goal=current_goal, source=source,
                execution_failure_goal_id=execution_failure_goal_id)
            updated = target
            if action.should_update:
                if request.action == "clear" or request.objective is not None or request.status is not None:
                    recorded, instruction = session.conversation_repo.append_user_goal_update(conversation_id,
                        objective=request.objective, status=request.status, clear=request.action == "clear",
                        context_builder=run_context.context_builder if run_context is not None else None)
                    if recorded is None:
                        await session.emit_command_result("goal", f"Conversation '{conversation_id}' not found.", level="error")
                        return True
                    if accounting is not None:
                        accounting.pending_user_updates.append(instruction)

                previous_goal = current_goal

                def mutate_goal(current):
                    nonlocal action, previous_goal
                    previous_goal = dict(current)
                    action = prepare_goal_action(request, conversation_id=conversation_id,
                        current_goal=current, source=source,
                        execution_failure_goal_id=execution_failure_goal_id)
                    return action.next_goal

                updated = session.conversation_repo.mutate_goal(conversation_id, mutate_goal,
                    expected_goal_id=current_goal.get("id") if request.action != "clear" else None)
                if updated is None:
                    await session.emit_command_result("goal",
                        f"cannot update goal for conversation {conversation_id}: no goal exists", level="error",
                        data={"conversation_id": conversation_id})
                    return True
                if accounting is not None:
                    accounting.apply_external_update(updated.goal, previous_goal)
                elif run_context is None:
                    wall_clock.restore(updated.goal)
                if request.action == "clear":
                    try:
                        from backend.services.goal_attachment_service import cleanup_goal_attachments_for_conversation

                        ws_root = session.session_lifecycle.workspace_root_for_conversation(target)
                        await to_thread_cancel_safe(
                            cleanup_goal_attachments_for_conversation,
                            conversation_id=conversation_id,
                            workspace_root=ws_root,
                            goal=previous_goal,
                        )
                    except Exception:
                        logger.debug("Failed to clean goal attachment directory on WS clear", exc_info=True)

    projection_errors: list[str] = []
    if action.should_update and not getattr(updated, "archived", False):
        for owner_session in _all_live_sessions(session):
            if conversation_id == owner_session.active_conversation_id:
                await _emit_goal_updated(owner_session, conversation_id=conversation_id,
                    goal=updated.goal, source=source, updated_at=updated.updated_at, revision=updated.revision)
        projection_errors = await _broadcast_conversation_lists(session)
        session.schedule_next_queued_user_message(conversation_id)
    elif action.event_scope == "always":
        await _emit_goal_updated(session, conversation_id=conversation_id,
            goal=updated.goal, source=source, updated_at=updated.updated_at, revision=updated.revision)

    outcome_data = {**(action.outcome.data or {}), "goal": dict(updated.goal), "revision": updated.revision}
    if projection_errors:
        outcome_data["projection_errors"] = projection_errors
    await session.emit_command_result(
        action.outcome.command,
        (
            f"{action.outcome.message} One or more windows need to resynchronize."
            if projection_errors
            else action.outcome.message
        ),
        level="warning" if projection_errors else action.outcome.level,
        data=outcome_data,
    )
    return True


async def handle_conversation_permission_rules_list(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.permission_rules_service import build_permission_rules_list_outcome, resolve_permission_rule_target

    conversation_id, target = resolve_permission_rule_target(
        session.conversation_repo,
        data,
        active_conversation_id=str(session.active_conversation_id or ""),
    )
    if not conversation_id:
        await session.emit_command_result("permissions.rules.list", "No active conversation to inspect", level="warning")
        return True
    if target is None:
        await session.emit_command_result("permissions.rules.list", f"Conversation '{conversation_id}' not found", level="error")
        return True

    source = str(data.get("source") or "websocket.command").strip() or "websocket.command"
    await session.emit_permission_rules_updated(conversation_id=conversation_id, source=source)
    rules = session.build_permission_rules_payload(conversation=target)
    outcome = build_permission_rules_list_outcome(conversation_id, rules)
    await session.emit_command_result(
        outcome.command,
        outcome.message,
        data=outcome.data,
    )
    return True


async def handle_conversation_permission_rules_add(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.permission_rules_service import prepare_permission_rule_add, resolve_permission_rule_target

    conversation_id, target = resolve_permission_rule_target(
        session.conversation_repo,
        data,
        active_conversation_id=str(session.active_conversation_id or ""),
    )
    if not conversation_id:
        await session.emit_command_result("permissions.rules.add", "No active conversation to update", level="warning")
        return True
    if target is None:
        await session.emit_command_result("permissions.rules.add", f"Conversation '{conversation_id}' not found", level="error")
        return True

    mutation = prepare_permission_rule_add(target, data, conversation_id=conversation_id, tool_registry=session.tool_registry)
    if not mutation.should_update:
        await session.emit_command_result(
            mutation.outcome.command,
            mutation.outcome.message,
            level=mutation.outcome.level,
            data=mutation.outcome.data,
        )
        return True

    updated = session.conversation_repo.update_permission_rules(
        conversation_id, deny_rules=mutation.deny_rules, overrides=mutation.serialized_overrides,
    )
    if updated is None:
        await session.emit_command_result("permissions.rules.add", f"Conversation '{conversation_id}' not found", level="error")
        return True

    source = str(data.get("source") or "websocket.command").strip() or "websocket.command"
    projection_errors = await _project_permission_rules_update(
        session,
        conversation_id=conversation_id,
        source=source,
        overrides=mutation.overrides,
        deny_rules=mutation.deny_rules,
    )
    projection_errors.extend(await _broadcast_conversation_lists(session))
    outcome_data = {
        **dict(mutation.outcome.data or {}),
        "revision": int(getattr(updated, "revision", 0) or 0),
        "projection_errors": list(dict.fromkeys(projection_errors)),
    }
    await session.emit_command_result(
        mutation.outcome.command,
        mutation.outcome.message,
        level="warning" if projection_errors else mutation.outcome.level,
        data=outcome_data,
    )
    return True


async def handle_conversation_permission_rules_remove(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.permission_rules_service import prepare_permission_rule_remove, resolve_permission_rule_target

    conversation_id, target = resolve_permission_rule_target(
        session.conversation_repo,
        data,
        active_conversation_id=str(session.active_conversation_id or ""),
    )
    if not conversation_id:
        await session.emit_command_result("permissions.rules.remove", "No active conversation to update", level="warning")
        return True
    if target is None:
        await session.emit_command_result("permissions.rules.remove", f"Conversation '{conversation_id}' not found", level="error")
        return True

    mutation = prepare_permission_rule_remove(target, data, conversation_id=conversation_id, tool_registry=session.tool_registry)
    if not mutation.should_update:
        await session.emit_command_result(
            mutation.outcome.command,
            mutation.outcome.message,
            level=mutation.outcome.level,
            data=mutation.outcome.data,
        )
        return True

    updated = session.conversation_repo.update_permission_rules(
        conversation_id, deny_rules=mutation.deny_rules, overrides=mutation.serialized_overrides,
    )
    if updated is None:
        await session.emit_command_result("permissions.rules.remove", f"Conversation '{conversation_id}' not found", level="error")
        return True

    source = str(data.get("source") or "websocket.command").strip() or "websocket.command"
    projection_errors = await _project_permission_rules_update(
        session,
        conversation_id=conversation_id,
        source=source,
        overrides=mutation.overrides,
        deny_rules=mutation.deny_rules,
    )
    projection_errors.extend(await _broadcast_conversation_lists(session))
    outcome_data = {
        **dict(mutation.outcome.data or {}),
        "revision": int(getattr(updated, "revision", 0) or 0),
        "projection_errors": list(dict.fromkeys(projection_errors)),
    }
    await session.emit_command_result(
        mutation.outcome.command,
        mutation.outcome.message,
        level="warning" if projection_errors else mutation.outcome.level,
        data=outcome_data,
    )
    return True


async def _project_permission_rules_update(
    session: "WebSocketSession",
    *,
    conversation_id: str,
    source: str,
    overrides: dict[str, Any],
    deny_rules: list[str],
) -> list[str]:
    """Apply one authoritative rule mutation to every connected renderer."""

    errors: list[str] = []
    for owner_session in _all_live_sessions(session):
        try:
            if conversation_id == owner_session.active_conversation_id:
                owner_session.set_permission_context_rules(
                    session_overrides=overrides,
                    tool_deny_rules=deny_rules,
                    source=source,
                )
                await owner_session.session_lifecycle.send_task_runtime_update()
            await owner_session.emit_permission_rules_updated(
                conversation_id=conversation_id,
                source=source,
            )
        except Exception:
            logger.exception(
                "Failed to project permission rules for %s to session %s",
                conversation_id,
                getattr(owner_session, "session_id", ""),
            )
            errors.append(str(getattr(owner_session, "session_id", "")))
    return errors


async def _cleanup_conversation_worktree(session: "WebSocketSession", conversation: Any, *, force: bool = False, check_only: bool = False) -> dict[str, Any]:
    from backend.services.conversation_payload_service import cleanup_isolated_worktree

    current_workspace_root = None if check_only else session.session_lifecycle.current_workspace_root()
    return await to_thread_cancel_safe(
        cleanup_isolated_worktree,
        conversation,
        force=force,
        check_only=check_only,
        current_workspace_root=current_workspace_root,
        main_worktree_root=session.main_worktree_root,
        is_path_within=session.is_path_within,
        worktree_has_local_changes=session.worktree_has_local_changes,
    )


async def handle_permissions_content_rule_add(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    """Persist a global Tool(content) permission rule (settings.json).

    Drives the approval dialog's "always allow/deny this" action. The runtime
    PermissionChecker is rebuilt from load_config() on each tool call, so the
    saved rule takes effect immediately for subsequent calls.
    """
    from backend.config import SETTINGS_FILE
    from backend.hooks.runtime import ConfigChangeHookBlocked, raise_if_config_change_blocked, run_config_change_hook
    from backend.services.permission_content_service import add_permission_content_rule

    hook_result = await run_config_change_hook(source="permissions", file_path=str(SETTINGS_FILE))
    try:
        raise_if_config_change_blocked(hook_result, source="permissions", file_path=str(SETTINGS_FILE))
    except ConfigChangeHookBlocked as exc:
        await session.emit_command_result("permissions.content_rule.add", str(exc), level="error")
        return True
    result = add_permission_content_rule(
        str(data.get("rule") or ""),
        deny=bool(data.get("deny", False)),
        scope=str(data.get("scope") or "global"),
        tool_registry=session.tool_registry,
    )
    outcome = result.outcome
    await session.emit_command_result(
        outcome.command,
        outcome.message,
        level=outcome.level,
        data=outcome.data,
    )
    return True


def _capture_manual_compaction_model(session: "WebSocketSession", current: Any, conversation_id: str):
    from dataclasses import replace
    from backend.agent.model_execution import ModelExecutionSnapshot
    from backend.config import get_provider_profile_settings, load_config, resolve_legacy_custom_provider_id
    from backend.llm.model_registry import create_session_llm
    from backend.llm.model_selection import config_with_model_budget
    from backend.permissions.checker import PermissionChecker
    from backend.tools.toolsets import ToolsetPolicy
    from backend.agent.tool_schema_derivation import effective_toolset_policy, requested_tool_mode
    from backend.ws.agent_runner import (
        _config_with_selected_builtin_provider,
        _provider_section_for_settings,
        _raise_if_custom_provider_unavailable,
        _runtime_get_provider,
        _upgrade_configured_provider_id,
    )

    workspace_root = session.session_lifecycle.workspace_root_for_conversation(current)
    config = load_config(cwd=workspace_root)
    run_settings = (
        config.config_layer_stack.effective_config()
        if config.config_layer_stack is not None
        else None
    )
    model_runtime = session._model_runtime_for_conversation(conversation_id)
    if model_runtime is not None:
        model_runtime.refresh(settings_snapshot=run_settings)
    selection = dict(getattr(current, "model_selection", {}) or {})
    if selection.get("provider"):
        provider = str(selection["provider"]).strip()
    else:
        provider = _upgrade_configured_provider_id(
            config.llm.provider,
            run_settings=run_settings,
            model_runtime=model_runtime,
        )
    if selection.get("provider") == "custom" and isinstance(run_settings, dict):
        migrated_id, legacy_deleted = resolve_legacy_custom_provider_id(
            run_settings,
            model=str(selection.get("model") or "").strip(),
        )
        if legacy_deleted:
            raise RuntimeError(
                "provider_error_type=model: "
                "Selected provider 'custom' is no longer available or has been deleted. "
                "Please select another provider and model."
            )
        if migrated_id and (model_runtime is None or _runtime_get_provider(model_runtime, migrated_id) is not None):
            provider = migrated_id
    if model_runtime is not None:
        available_models = [item.id for item in model_runtime.get_models(provider)]
        if (
            provider not in {"openai", "anthropic", "custom"}
            and model_runtime.get_registered_provider_config(provider) is None
            and _runtime_get_provider(model_runtime, provider) is None
        ):
            raise RuntimeError(
                "provider_error_type=model: "
                f"Selected provider '{provider}' is no longer available or has been deleted. "
                "Please select another provider and model."
            )
    else:
        has_profile = bool(
            isinstance(run_settings, dict)
            and get_provider_profile_settings(provider, run_settings, resolve_credentials=False) is not None
        )
        if provider not in {"openai", "anthropic", "custom"} and not has_profile:
            raise RuntimeError(
                "provider_error_type=model: "
                f"Selected provider '{provider}' is no longer available or has been deleted. "
                "Please select another provider and model."
            )
        available_models = []
    config = _config_with_selected_builtin_provider(
        config, provider, settings_data=run_settings, model_runtime=model_runtime,
    )
    _raise_if_custom_provider_unavailable(
        provider,
        available_models=available_models,
        models_source="",
        config=config,
        settings_data=run_settings,
        model_runtime=model_runtime,
    )
    provider_block = _provider_section_for_settings(provider, run_settings) or {}
    model = str(selection.get("model") or "").strip() or (
        str(provider_block.get("model") or "").strip() if isinstance(provider_block, dict) else ""
    ) or config.llm.model
    config = replace(config, llm=replace(config.llm, provider=provider, model=model,
        reasoning_effort=selection.get("reasoning_effort", config.llm.reasoning_effort)))
    config = config_with_model_budget(config, model_runtime=model_runtime, provider=provider, model=model)
    registry = session._conversation_tool_registry(conversation_id).fork()
    policy = ToolsetPolicy.default()
    active_tools = session._extension_runtime_states.get(conversation_id, {}).get("active_tool_names")
    if active_tools is not None:
        policy = policy.with_active_tool_selection(active_tools)
    prepared = ModelExecutionSnapshot(config=config, llm=None, provider=provider, model=model,
        model_runtime=model_runtime, model_info=model_runtime.get_model(provider, model) if model_runtime is not None else None)
    permission = session.permission_context_for_conversation(current, source="context.compact")
    policy = effective_toolset_policy(base_policy=policy, tool_registry=registry, disabled_tools=set(),
        requires_explicit_workspace=False, workspace_root=workspace_root, permission_mode=permission.mode,
        tool_mode="code_mode" if active_tools is not None else requested_tool_mode(
            default_code_mode_only=config.agent.code_mode_only, model_execution=prepared, llm=None),
        model_execution=prepared,
        supports_search_tool=prepared.model_info.supports_search_tool if prepared.model_info is not None else config.llm.supports_search_tool)
    schemas = registry.get_schemas(permission_checker=PermissionChecker(config.permissions),
        permission_context=permission,
        toolset_policy=policy)
    adapter = create_session_llm(config, provider_override=provider, model_override=model, model_runtime=model_runtime)
    return replace(prepared, llm=adapter), workspace_root, schemas


@dataclass(eq=False)
class _ActiveManualCompaction:
    conversation_id: str
    turn_id: str
    task: asyncio.Task[bool]
    adapter: Any
    cancel_event: asyncio.Event
    admission_task: asyncio.Task[Any] | None = None
    admission_message_id: str = ""
    closed_event: asyncio.Event = field(default_factory=asyncio.Event)


def _manual_compaction_operations(session: Any) -> set[_ActiveManualCompaction]:
    ops = getattr(session, "_active_manual_compactions", None)
    if not isinstance(ops, set):
        ops = set()
        setattr(session, "_active_manual_compactions", ops)
    return ops


async def cancel_manual_compaction(
    session: Any,
    conversation_id: str,
    *,
    turn_id: str = "",
) -> bool:
    """Explicitly cancel active manual compaction operations for a conversation."""
    clean_conversation = str(conversation_id or "").strip()
    if not clean_conversation:
        return False
    clean_turn = str(turn_id or "").strip()
    ops = [
        op
        for op in list(_manual_compaction_operations(session))
        if op.conversation_id == clean_conversation
        and (not clean_turn or op.turn_id == clean_turn)
    ]
    if not ops:
        return False
    previous_close_tasks = set(getattr(session, "_llm_close_tasks", set()) or set())
    current = asyncio.current_task()
    dispatcher = getattr(session, "command_dispatcher", None)
    admissions = getattr(dispatcher, "_user_message_admissions", None)
    admission_tasks: set[asyncio.Task[Any]] = set()
    for op in ops:
        op.cancel_event.set()
        if not op.task.done():
            op.task.cancel()
        if (
            isinstance(admissions, dict)
            and op.admission_task is not None
            and op.admission_task is not current
        ):
            admission = admissions.get(op.admission_task)
            if admission is not None and not admission.interrupted:
                admission.cancel_persistence = asyncio.create_task(
                    to_thread_cancel_safe(
                        dispatcher._persist_user_admission_stop,
                        admission.command,
                        conversation_id=op.conversation_id,
                        message_id=op.admission_message_id,
                    )
                )
                admission.interrupted = True
                if not op.admission_task.done():
                    op.admission_task.cancel()
            if not op.admission_task.done():
                admission_tasks.add(op.admission_task)
    await asyncio.wait({op.task for op in ops} | admission_tasks)
    await asyncio.gather(*(op.closed_event.wait() for op in ops))
    close_tasks = set(getattr(session, "_llm_close_tasks", set()) or set()) - previous_close_tasks
    if close_tasks:
        await asyncio.shield(asyncio.gather(*close_tasks, return_exceptions=True))
    return True


async def handle_context_compact(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    """Manually trigger context compaction with an optional focus string."""
    from uuid import uuid4

    from backend.agent.context import CompactionNoopError, ContextBuilder
    from backend.agent.message import AgentEvent
    from backend.ws.command_results import emit_command_error
    from backend.services.context_budget import (
        build_context_compacted_event,
        context_ledger_snapshot,
    )

    focus = str(data.get("focus") or "").strip()
    live_context = session.context_builder
    conversation_id = str(data.get("conversation_id") or session.active_conversation_id or "").strip()

    async def publish_refusal(error_event: AgentEvent) -> bool:
        await session.send_event(error_event)
        await emit_command_error(session, "context.compact", error_event,
            data={"conversation_id": conversation_id} if conversation_id else None)
        return True

    if not conversation_id:
        return await publish_refusal(
            AgentEvent.error(
                "No active conversation to compact",
                recoverable=True,
                error_type="context",
                error_code="conversation.required",
            )
        )
    shared_context = conversation_id == session.active_conversation_id
    state = getattr(session, "last_agent_state", None) if shared_context else None
    if state is not None and state.conversation_id != conversation_id:
        state = None
    current = await to_thread_cancel_safe(session.conversation_repo.get_conversation, conversation_id)
    if current is None:
        error_event = AgentEvent.error(
            "Conversation not found",
            recoverable=True,
            error_type="context",
            error_code="conversation.not_found",
        )
        error_event.data["conversation_id"] = conversation_id
        return await publish_refusal(error_event)
    from backend.official_agents.compaction_owner import CompactionOwnerError, official_compaction_binding
    from backend.ws.compaction_coordinator import (
        CompactionCommittedProjectionError,
        _publish_snapshot_to_live_builder,
        committed_compaction_receipt,
        compact_conversation,
    )
    from backend.ws.conversation_stream import response_origin

    raw_client_command_id = str(
        getattr(getattr(session, "event_outbox", None), "client_command_id", "")
        or data.get("client_command_id")
        or ""
    ).strip()
    if raw_client_command_id:
        origin_session = str(
            response_origin(raw_client_command_id)
            or getattr(session, "session_id", "")
            or ""
        ).strip()
        compaction_command_id = (
            f"{origin_session}:{raw_client_command_id}"
            if origin_session
            else raw_client_command_id
        )
    else:
        compaction_command_id = ""
    existing_receipt = committed_compaction_receipt(current, compaction_command_id)
    if existing_receipt is not None:
        if shared_context:
            runtime = getattr(session, "conversation_runtime", None)
            wait_for_hydration = getattr(runtime, "wait_for_hydration", None)
            if callable(wait_for_hydration):
                await wait_for_hydration(conversation_id)
            _publish_snapshot_to_live_builder(
                session,
                conversation_id=conversation_id,
                context_builder=live_context,
                snapshot=copy.deepcopy(dict(getattr(current, "context_snapshot", {}) or {})),
            )
        reused_summary = str(
            existing_receipt.get("summary")
            or getattr(current, "compaction_summary", "")
            or ""
        )
        reused_item = existing_receipt.get("compaction_item")
        update_data: dict[str, Any] = {
            "conversation_id": conversation_id,
            "state": "compacted",
            "summary": reused_summary,
        }
        if isinstance(reused_item, dict) and reused_item.get("id"):
            update_data["compaction_item_id"] = reused_item["id"]
        await session.send_event(
            AgentEvent(type="conversation.compaction.updated", data=update_data)
        )
        await session.send_event(
            AgentEvent.command_result(
                "context.compact",
                "",
                level="success",
                data={"conversation_id": conversation_id},
            )
        )
        return True
    if _conversation_has_active_run(session, conversation_id):
        error_event = AgentEvent.error(
            "This conversation has an active turn. Stop it before compacting context.",
            recoverable=True,
            error_type="conversation_busy",
            error_code="conversation.active_run",
        )
        error_event.data["conversation_id"] = conversation_id
        return await publish_refusal(error_event)

    # Observers never receive the initiating window's command envelope. Keep
    # the same public operation ID even if native setup fails before item.started.
    operation_turn_id = "compact-turn-" + uuid4().hex

    async def publish_compaction_error(exc: Exception, *, interrupted_item_id: str | None = None) -> bool:
        if isinstance(exc, CompactionOwnerError):
            message = t_api(f"ws.compaction.{exc}", locale=session_locale(session))
            error_type = "unsupported" if str(exc) in {"official_managed", "official_focus"} else "context"
            error_code = f"context.{exc}"
        elif isinstance(exc, CompactionNoopError):
            message, error_type, error_code = str(exc), "context", "context.nothing_to_compact"
        elif isinstance(exc, RuntimeError) and "active turn" in str(exc):
            message, error_type, error_code = str(exc), "conversation_busy", "conversation.active_run"
        else:
            logger.warning("Manual compact failed: %s", exc)
            message, error_type, error_code = f"Compact failed: {exc}", "context", "context.compact_failed"
        error_event = AgentEvent.error(message, recoverable=True, error_type=error_type, error_code=error_code)
        error_event.data.update(conversation_id=conversation_id, turn_id=operation_turn_id)
        if interrupted_item_id and isinstance(exc, CompactionOwnerError):
            # A native capability can be withdrawn after the progress item
            # reached other windows. Settle that item with the public reason.
            error_event.data["compaction_item_id"] = interrupted_item_id
        return await publish_refusal(error_event)

    target_adapter = None
    provider_operation = None
    active_op: _ActiveManualCompaction | None = None
    cancel_event = asyncio.Event()
    dispatcher = getattr(session, "command_dispatcher", None)
    admissions = getattr(dispatcher, "_user_message_admissions", None)
    waiter_task = asyncio.current_task()
    admission = (
        admissions.get(waiter_task)
        if isinstance(admissions, dict) and waiter_task is not None
        else None
    )
    try:
        if shared_context:
            await session.conversation_runtime.wait_for_hydration(conversation_id)
            if session.active_conversation_id != conversation_id:
                raise RuntimeError("The active conversation changed while its context was loading")
        from backend.agent.state import AgentState
        from backend.ws.agent_runner import _lease_session_llm_for_task, _schedule_session_llm_close

        import time
        from backend.agent.run_context import RunContext

        official_binding = await official_compaction_binding(session.conversation_repo, conversation_id)
        if official_binding is not None:
            # Native sessions must never construct or lease the API provider.
            ctx = None
            target_schemas = None
        else:
            # A session's idle builder can still point at a retired turn adapter.
            # Capture this operation's model and network owner before cloning context.
            execution, workspace_root, target_schemas = _capture_manual_compaction_model(session, current, conversation_id)
            target_adapter = execution.llm
            ctx = ContextBuilder(token_budget=execution.config.token_budget, agent_settings=execution.config.agent,
                llm=execution.llm, conversation_id=conversation_id, workspace_root=workspace_root,
                developer_instructions=execution.config.developer_instructions)
            thread_runtime = None
            if session.__dict__.get("ws_manager") is not None:
                thread_runtime = session.ws_manager.execution_contexts.thread_runtime(
                    session.conversation_repo.store_instance_id(), conversation_id)
                ctx._async_compaction = thread_runtime.async_compaction
                ctx._async_compaction_execution = execution
            from backend.llm.base import LLMTurnContext

            manual_llm_turn_context = LLMTurnContext(cost_session_id=conversation_id)
            ctx.bind_llm_turn_context(manual_llm_turn_context)
            ctx.load_snapshot(dict(current.context_snapshot or {}))
            execution = ctx.bind_context_window_model(execution, startup=True)
            if state is not None:
                state = copy.copy(state)
                state.workspace_root = workspace_root
                state.workspace_context = session.session_lifecycle.workspace_context_for_conversation(current)
                state.prompt_context = dict(state.prompt_context)
                state.retrieved_chunks = list(state.retrieved_chunks)
            budget_state = state or AgentState(user_message="", conversation_id=conversation_id, workspace_root=workspace_root)
            manual_run_context = RunContext(context_builder=ctx, model_execution=execution,
                active_model_execution=execution, llm_turn_context=manual_llm_turn_context,
                environment_thread_runtime=thread_runtime, turn_kind="compact")

        async def run_compaction_body() -> bool:
            started = False
            completed = False
            projection_error = None
            post_stopped = None
            asyncio.current_task().set_name(operation_turn_id)
            compaction_item = {"id": "context-compaction-" + uuid4().hex, "type": "context_compaction",
                "source": "manual", "status": "in_progress", "started_at": int(time.time() * 1_000)}

            from backend.agent.context_compaction_hooks import (
                ContextCompactionStopped, context_compaction_hook_events, run_context_compaction_hook,
            )
            from backend.hooks.manager import HookEvent, load_hook_manager_for_workspace, register_hook_manager_for_session
            from backend.permissions.context import ToolExecutionContext

            async def publish_hook_event(event: AgentEvent) -> None:
                event.data.update(conversation_id=conversation_id, turn_id=operation_turn_id)
                await session.send_event(event)

            async def emit_hook_event(event_type: str, event_data: dict[str, Any]) -> None:
                await publish_hook_event(AgentEvent(event_type, event_data))

            if official_binding is None:
                try:
                    hook_manager = load_hook_manager_for_workspace(workspace_root,
                        config_layer_stack=execution.config.config_layer_stack,
                        session_id=conversation_id, owner_session_id=session.session_id)
                    manual_run_context.hook_manager = hook_manager
                    hook_context = ToolExecutionContext(
                        permission=session.permission_context_for_conversation(current, source="context.compact"),
                        session_id=session.session_id, conversation_id=conversation_id, workspace_root=workspace_root,
                        turn_id=operation_turn_id,
                        llm=target_adapter, emit_event=emit_hook_event,
                        run_context=manual_run_context,
                        metadata={"hook_session_id": conversation_id, "conversation_id": conversation_id,
                            "turn_id": operation_turn_id, "run_id": operation_turn_id, "model": execution.model},
                    )
                    hook_registry = session._conversation_tool_registry(conversation_id) if (
                        hook_manager.has_hooks(HookEvent.PRE_COMPACT) or hook_manager.has_hooks(HookEvent.POST_COMPACT)
                    ) else None
                    hook_manager.bind_runtime(llm=target_adapter, tool_registry=hook_registry, tool_context=hook_context)
                    ctx.bind_hook_manager(hook_manager)
                    ctx.bind_tool_context(hook_context)
                    register_hook_manager_for_session(conversation_id, hook_manager, owner_session_id=session.session_id)
                    await ctx._ensure_environment_project_instructions()
                    before_ledger = context_ledger_snapshot(ctx)
                    before_budget = ctx.get_budget_snapshot(state=budget_state, tool_schemas=target_schemas)
                except Exception as exc:  # noqa: BLE001 - preparation failures use the canonical command error path
                    return await publish_compaction_error(exc)

            async def publish_item(item: dict[str, Any], event_type: str) -> None:
                await session.send_event(AgentEvent(event_type, {"conversation_id": conversation_id,
                    "turn_id": operation_turn_id, "item": item}))

            async def publish_interrupted_item() -> None:
                await publish_item({**compaction_item, "status": "interrupted", "finished_at": int(time.time() * 1_000)}, "item.completed")

            async def publish_started() -> None:
                nonlocal started
                started = True
                compaction_item["started_at"] = int(time.time() * 1_000)
                await session.send_event(AgentEvent(type="conversation.compaction.updated", data={
                    "conversation_id": conversation_id, "turn_id": operation_turn_id,
                    "state": "compacting", "summary": t_api("ws.compaction.running", locale=session_locale(session)),
                    "compaction_item_id": compaction_item["id"],
                }))
                await publish_item(compaction_item, "item.started")

            async def publish_completed(commit) -> None:
                nonlocal completed
                await publish_item(commit.compaction_item, "item.completed")
                completed = True

            try:
                committed = await compact_conversation(
                    session, conversation_id=conversation_id, context_builder=ctx, focus=focus,
                    tool_schemas=target_schemas,
                    official_binding=official_binding,
                    request_metadata=None if official_binding is not None else {**hook_context.metadata, "session_id": session.session_id,
                        "thread_id": conversation_id, "query_source": "compact"},
                    restore_state=state, live_context_builder=live_context if shared_context else None,
                    on_started=publish_started,
                    on_completed=publish_completed, on_hook_event=publish_hook_event,
                    compaction_item=compaction_item, operation_turn_id=operation_turn_id,
                    compaction_command_id=compaction_command_id,
                    cancel_event=cancel_event,
                )
            except CompactionCommittedProjectionError as exc:
                logger.exception("Manual compaction committed but live context refresh failed for %s", conversation_id)
                committed, projection_error = exc.committed, exc
            except ContextCompactionStopped as exc:
                if exc.committed is None:
                    await emit_command_error(session, "context.compact", str(exc),
                        data={"conversation_id": conversation_id, "error_code": "context.compact_hook_stopped"})
                    return True
                committed, post_stopped = exc.committed, exc
            except asyncio.CancelledError:
                if started or (cancel_event.is_set() and admission is None):
                    if started:
                        await publish_interrupted_item()
                    await session.send_event(AgentEvent(type="conversation.compaction.updated", data={
                        "conversation_id": conversation_id, "turn_id": operation_turn_id,
                        "state": "failed", "summary": t_api("ws.compaction.cancelled", locale=session_locale(session)),
                        "compaction_item_id": compaction_item["id"],
                    }))
                    await emit_command_error(session, "context.compact", t_api("ws.compaction.cancelled", locale=session_locale(session)),
                        data={"conversation_id": conversation_id, "error_code": "context.compact_cancelled"})
                raise
            except Exception as exc:
                if started:
                    await publish_interrupted_item()
                    reason = (t_api(f"ws.compaction.{exc}", locale=session_locale(session))
                              if isinstance(exc, CompactionOwnerError) else str(exc))
                    await session.send_event(AgentEvent(type="conversation.compaction.updated", data={
                        "conversation_id": conversation_id, "turn_id": operation_turn_id,
                        "state": "failed", "summary": t_api("ws.compaction.failed", locale=session_locale(session), error=reason),
                        "compaction_item_id": compaction_item["id"],
                    }))
                return await publish_compaction_error(exc, interrupted_item_id=compaction_item["id"] if started else None)

            summary_text = committed.summary
            if getattr(committed, "reused", False):
                reused_item = committed.compaction_item
                update_data: dict[str, Any] = {
                    "conversation_id": conversation_id,
                    "state": "compacted",
                    "summary": summary_text,
                }
                if isinstance(reused_item, dict) and reused_item.get("id"):
                    update_data["compaction_item_id"] = reused_item["id"]
                await session.send_event(AgentEvent(type="conversation.compaction.updated", data=update_data))
                await session.send_event(AgentEvent.command_result("context.compact", "", level="success",
                    data={"conversation_id": conversation_id}))
                return True
            if not completed:
                await publish_completed(committed)
                outcome = await run_context_compaction_hook(ctx, HookEvent.POST_COMPACT, trigger="manual")
                for event in context_compaction_hook_events(outcome):
                    await publish_hook_event(event)
                if outcome is not None and outcome.prevent_continuation:
                    post_stopped = ContextCompactionStopped(HookEvent.POST_COMPACT, outcome, committed=committed)
            await session.send_event(AgentEvent(
                type="conversation.compaction.updated",
                data={
                    "conversation_id": conversation_id,
                    "turn_id": operation_turn_id,
                    "state": "compacted",
                    "summary": summary_text,
                    "compaction_item_id": compaction_item["id"],
                },
            ))
            # The native slash dispatcher collects actual command outcomes,
            # independently of the progress/compaction projection events.
            if post_stopped is not None:
                await emit_command_error(session, "context.compact", str(post_stopped),
                    data={"conversation_id": conversation_id, "error_code": "context.compact_hook_stopped"})
            else:
                await session.send_event(AgentEvent.command_result("context.compact", "", level="success",
                    data={"conversation_id": conversation_id}))
            if official_binding is not None:
                # The API builder has no access to the native thread's budget.
                return True
            if projection_error is not None:
                error_event = AgentEvent.error(
                    str(projection_error),
                    recoverable=False,
                    error_type="context",
                    error_code="context.live_projection_failed",
                )
                error_event.data["conversation_id"] = conversation_id
                await session.send_event(error_event)
                return True

            try:
                after_ledger = context_ledger_snapshot(ctx)
                after_budget = ctx.get_budget_snapshot(state=budget_state, tool_schemas=target_schemas)
                compacted_event = build_context_compacted_event(
                    summary_text,
                    before_ledger,
                    after_ledger,
                )
                compacted_event.data.update(conversation_id=conversation_id, turn_id=operation_turn_id)
                compacted_event.data["compaction_item_id"] = compaction_item["id"]
                compacted_event.data["before_tokens"] = before_budget["used"]
                compacted_event.data["after_tokens"] = after_budget["used"]
                used = after_budget["used"]
                total = after_budget["total"]
                breakdown = after_budget["breakdown"]
            except Exception as exc:
                logger.exception("Manual compaction committed but budget refresh failed for %s", conversation_id)
                error_event = AgentEvent.error(
                    f"Context was compacted and saved, but its token budget could not be refreshed: {exc}",
                    recoverable=False,
                    error_type="context",
                    error_code="context.budget_refresh_failed",
                )
                error_event.data["conversation_id"] = conversation_id
                await session.send_event(error_event)
                return True
            await session.send_event(compacted_event)
            await session.send_event(
                AgentEvent.budget_update(
                    used=used,
                    total=total,
                    breakdown=breakdown,
                    conversation_id=conversation_id,
                )
            )
            await session.send_event(
                AgentEvent.context_usage(
                    used=used,
                    limit=total,
                    conversation_id=conversation_id,
                    ledger=after_ledger,
                )
            )
            return True

        async def run_compaction_operation() -> bool:
            if official_binding is not None:
                return await run_compaction_body()
            from backend.agent.environment_selection import TurnEnvironmentSnapshot

            try:
                try:
                    # Source CompactTask captures the thread's current environments;
                    # neither an idle builder nor persisted prompt text owns a lease.
                    manual_run_context.thread_environments = (
                        thread_runtime.thread_environments if thread_runtime is not None else None)
                    if manual_run_context.thread_environments is not None:
                        await manual_run_context.capture_turn_environments()
                    else:
                        captured = TurnEnvironmentSnapshot()
                        manual_run_context.initial_turn_environments = captured
                        manual_run_context.turn_environments = captured
                except Exception as exc:  # noqa: BLE001 - snapshot preparation failures use the canonical command error path
                    return await publish_compaction_error(exc)
                return await run_compaction_body()
            finally:
                # The real side query/commit owns this capture. A cancelled WS
                # waiter cannot release it while the operation is still live.
                close_task = asyncio.create_task(manual_run_context.close_environment_snapshots())
                while not close_task.done():
                    try:
                        await asyncio.shield(close_task)
                    except asyncio.CancelledError:
                        pass
                close_task.result()

        if admission is not None and admission.interrupted:
            raise asyncio.CancelledError()
        provider_operation = asyncio.create_task(run_compaction_operation())
        retain_cleanup_task(provider_operation, session.cleanup_tasks)
        if target_adapter is not None:
            _lease_session_llm_for_task(session, target_adapter, provider_operation)
        active_ops = _manual_compaction_operations(session)
        active_op = _ActiveManualCompaction(
            conversation_id=conversation_id,
            turn_id=operation_turn_id,
            task=provider_operation,
            adapter=target_adapter,
            cancel_event=cancel_event,
            admission_task=waiter_task if admission is not None else None,
            admission_message_id=(
                str(admission.command.data.get("assistant_message_id") or "")
                if admission is not None
                else ""
            ),
        )
        active_ops.add(active_op)
        provider_operation.add_done_callback(lambda _done, op=active_op, ops=active_ops: ops.discard(op))
        if admission is not None:
            admission.active_operation = active_op
        try:
            return await asyncio.shield(provider_operation)
        except asyncio.CancelledError:
            if cancel_event.is_set() and (admission is None or not admission.interrupted):
                while not provider_operation.done():
                    try:
                        await asyncio.shield(asyncio.wait({provider_operation}))
                    except asyncio.CancelledError:
                        pass
                return True
            raise
    except Exception as exc:
        if provider_operation is not None:
            raise
        return await publish_compaction_error(exc)

    finally:
        if admission is not None and active_op is not None and getattr(admission, "active_operation", None) is active_op:
            admission.active_operation = None
        if provider_operation is not None and not provider_operation.done() and cancel_event.is_set():
            while not provider_operation.done():
                try:
                    await asyncio.shield(asyncio.wait({provider_operation}))
                except asyncio.CancelledError:
                    pass
        if target_adapter is not None:
            if provider_operation is not None and not provider_operation.done():
                # Cancelling only this waiter cannot close an adapter still
                # borrowed by the real side-query/commit operation. Retain its
                # existing lease, and close at this operation's completion, not
                # the receive task's end or a session-wide retired-model sweep.
                def _close_after_operation(_done: asyncio.Task[Any]) -> None:
                    previous_close_tasks = set(session._llm_close_tasks)
                    _schedule_session_llm_close(session, target_adapter)
                    new_close_tasks = set(session._llm_close_tasks) - previous_close_tasks
                    if active_op is not None:
                        if not new_close_tasks:
                            active_op.closed_event.set()
                        else:
                            watcher = asyncio.gather(*new_close_tasks, return_exceptions=True)
                            watcher.add_done_callback(lambda _w: active_op.closed_event.set())

                provider_operation.add_done_callback(_close_after_operation)
            else:
                try:
                    previous_close_tasks = set(session._llm_close_tasks)
                    _schedule_session_llm_close(session, target_adapter)
                    # Scheduling is synchronous: this difference is precisely our
                    # operation's close task, not a wait on unrelated model owners.
                    close_tasks = list(set(session._llm_close_tasks) - previous_close_tasks)
                    while any(not close_task.done() for close_task in close_tasks):
                        try:
                            await asyncio.shield(asyncio.gather(*close_tasks))
                        except asyncio.CancelledError:
                            pass
                finally:
                    if active_op is not None:
                        active_op.closed_event.set()
        elif active_op is not None:
            active_op.closed_event.set()


def _fork_text(value: Any) -> str:
    """Normalize transcript/context content for fork-boundary matching."""
    if isinstance(value, str):
        return " ".join(value.split())
    if isinstance(value, list):
        return " ".join(_fork_text(item) for item in value if item is not None).strip()
    if isinstance(value, dict):
        for key in ("text", "content", "value"):
            if key in value:
                return _fork_text(value.get(key))
    return str(value or "").strip()


def _history_message_matches_transcript(entry: dict[str, Any], history_message: Any) -> bool:
    """Match one persisted transcript item to one model-context message.

    Context history may contain runtime-injected prefixes, so exact equality is
    intentionally not required for user/assistant text. The ordered walk in
    ``_resolve_context_history_index`` prevents duplicate text from selecting
    an earlier turn.
    """
    role = str(entry.get("role") or "").strip().lower()
    history_role = str(getattr(history_message, "role", "") or "").strip().lower()
    if role != history_role or role not in {"user", "assistant"}:
        return False

    transcript_content = _fork_text(entry.get("content"))
    history_content = _fork_text(getattr(history_message, "content", ""))
    if transcript_content and history_content:
        if transcript_content == history_content:
            return True
        # Runtime context and attachment fallbacks are prepended to user turns.
        if role == "user" and transcript_content in history_content:
            return True
        # Providers may normalize assistant whitespace or append structured
        # text around the persisted final answer.
        if role == "assistant" and (
            transcript_content in history_content or history_content in transcript_content
        ):
            return True
        return False

    if transcript_content or history_content:
        return False
    transcript_calls = entry.get("tool_calls")
    history_calls = getattr(history_message, "tool_calls", None)
    return bool(transcript_calls or history_calls or role == "assistant")


def _resolve_context_history_index(
    context_builder: Any,
    transcript: list[dict[str, Any]],
    target_transcript_index: int,
) -> int | None:
    """Resolve a transcript boundary to the corresponding model-history index.

    The two sequences are deliberately not assumed to have the same length:
    model history can contain runtime context, tool messages, or compaction
    boundaries that are not persisted as user-facing transcript messages.
    """
    history = list(getattr(context_builder, "_history", []) or [])
    if target_transcript_index < 0 or target_transcript_index >= len(transcript):
        return None
    cursor = 0
    target_history_index: int | None = None
    forward_complete = True
    for transcript_index, entry in enumerate(transcript[: target_transcript_index + 1]):
        role = str(entry.get("role") or "").strip().lower()
        if role not in {"user", "assistant"}:
            continue
        match_index: int | None = None
        for history_index in range(cursor, len(history)):
            if _history_message_matches_transcript(entry, history[history_index]):
                match_index = history_index
                break
        if match_index is None:
            forward_complete = False
            break
        cursor = match_index + 1
        if transcript_index == target_transcript_index:
            target_history_index = match_index
    if forward_complete and target_history_index is not None:
        return target_history_index

    # Compaction can replace an old transcript prefix with a summary message.
    # Align the target against the retained suffix from the end so a recent
    # message remains forkable without pretending the old prefix still exists.
    cursor = len(history) - 1
    for transcript_index in range(len(transcript) - 1, target_transcript_index - 1, -1):
        entry = transcript[transcript_index]
        role = str(entry.get("role") or "").strip().lower()
        if role not in {"user", "assistant"}:
            continue
        match_index = None
        for history_index in range(cursor, -1, -1):
            if _history_message_matches_transcript(entry, history[history_index]):
                match_index = history_index
                break
        if match_index is None:
            return None
        cursor = match_index - 1
        if transcript_index == target_transcript_index:
            return match_index
    return None


async def handle_context_fork(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    """Fork from a stable transcript message id, with index compatibility."""
    from backend.services.conversation_payload_service import build_conversation_switched_payload
    from backend.ws.command_results import emit_command_error

    requested_message_id = str(data.get("message_id") or "").strip()
    source_conversation = getattr(session, "active_conversation", None)
    source_conversation_id = str(
        getattr(source_conversation, "id", "")
        or getattr(session, "active_conversation_id", "")
        or ""
    ).strip()
    requested_conversation_id = str(data.get("conversation_id") or "").strip()
    if requested_conversation_id and requested_conversation_id != source_conversation_id:
        await emit_command_error(session, "context.fork",
            "Fork conversation owner is stale; switch back to the originating conversation and retry",
            data={"conversation_id": requested_conversation_id, "reason": "stale_owner"})
        return True
    if "workspace_root" in data:
        from backend.owner_scope import canonical_workspace_root

        source_workspace = str(
            getattr(source_conversation, "worktree_path", "")
            or getattr(source_conversation, "workspace_root", "") or ""
        )
        if canonical_workspace_root(data["workspace_root"]) != canonical_workspace_root(source_workspace):
            await emit_command_error(session, "context.fork",
                "Fork workspace owner is stale; retry from the current workspace",
                data={"conversation_id": source_conversation_id, "reason": "stale_workspace"})
            return True
    if source_conversation is None or not source_conversation_id:
        await _emit_context_error(
            session,
            "Cannot fork context without an active conversation.",
            recoverable=True,
            command="context.fork",
        )
        return True

    requested_message_index = -1
    if not requested_message_id:
        raw_message_index = data.get("message_index", -1)
        try:
            if isinstance(raw_message_index, bool):
                raise ValueError
            if isinstance(raw_message_index, float) and not raw_message_index.is_integer():
                raise ValueError
            requested_message_index = int(raw_message_index)
        except (TypeError, ValueError, OverflowError):
            await _emit_context_error(
                session,
                "Fork message_index must be an integer.",
                recoverable=True,
                command="context.fork",
                conversation_id=source_conversation_id,
            )
            return True

    source_transcript = list(getattr(source_conversation, "transcript", []) or [])
    transcript_index = requested_message_index
    if requested_message_id:
        transcript_index = next(
            (
                index
                for index, entry in enumerate(source_transcript)
                if str(entry.get("id") or "").strip() == requested_message_id
            ),
            -1,
        )
        if transcript_index < 0:
            await _emit_context_error(
                session,
                f"Fork target message not found: {requested_message_id}",
                recoverable=True,
                command="context.fork",
                conversation_id=source_conversation_id,
            )
            return True
    else:
        if not source_transcript:
            await _emit_context_error(
                session,
                "Cannot fork context before the conversation has a visible message.",
                recoverable=True,
                command="context.fork",
                conversation_id=source_conversation_id,
            )
            return True
        if transcript_index < 0:
            transcript_index = len(source_transcript) + transcript_index
        if transcript_index < 0 or transcript_index >= len(source_transcript):
            await _emit_context_error(
                session,
                f"Fork message_index is outside the transcript: {requested_message_index}",
                recoverable=True,
                command="context.fork",
                conversation_id=source_conversation_id,
            )
            return True

    if _conversation_has_active_run(session, source_conversation_id):
        await _emit_context_error(
            session,
            "Cannot fork context while the conversation has an active turn.",
            recoverable=True,
            command="context.fork",
            conversation_id=source_conversation_id,
        )
        return True

    mutation_claim = _try_claim_conversation_mutation(
        session,
        source_conversation_id,
        operation="context_fork",
    )
    if mutation_claim is None:
        await _emit_context_error(
            session,
            "Cannot fork context while another lifecycle operation owns the conversation.",
            recoverable=True,
            command="context.fork",
            conversation_id=source_conversation_id,
        )
        return True

    try:
        await session.conversation_runtime.wait_for_hydration(source_conversation_id)
        if session.active_conversation_id != source_conversation_id:
            raise RuntimeError("The active conversation changed while its context was loading")
        ctx = session.context_builder
        context_history_index = _resolve_context_history_index(
            ctx,
            source_transcript,
            transcript_index,
        )
        if context_history_index is None:
            await _emit_context_error(
                session,
                (
                    "Fork target exists in the transcript but is no longer "
                    "available in the active model context. Compact or restore "
                    "the conversation before forking from it."
                ),
                recoverable=True,
                command="context.fork",
                conversation_id=source_conversation_id,
            )
            return True
        forked = ctx.fork_from(context_history_index)
        fork_record = session.fork_registry.create(
            parent_conversation_id=source_conversation_id,
            message_index=transcript_index,
            history_length=len(forked._history),
            estimated_tokens=forked._history_tokens_total,
        )
        fork_id = fork_record.fork_id
        fork_data = {
            "fork_id": fork_id,
            "message_index": transcript_index,
            "context_history_index": context_history_index,
            "history_length": len(forked._history),
            "estimated_tokens": forked._history_tokens_total,
            "parent_conversation_id": source_conversation_id,
            "branch_created": False,
            "branch_activated": False,
        }
        if requested_message_id:
            fork_data["message_id"] = requested_message_id
        durable_record = session.fork_registry.get(fork_id)
        if durable_record is not None:
            durable_data = durable_record.to_dict()
            if not str(durable_data.get("branch_conversation_id") or "").strip():
                durable_data.pop("branch_conversation_id", None)
            fork_data.update(durable_data)
        if source_conversation is not None and bool(data.get("create_branch", True)):
            from backend.agent.plans import cleanup_plan_file, copy_plan_for_fork

            branch_transcript = source_transcript[: max(0, transcript_index + 1)]
            branch_id = fork_id
            branch_workspace_root = str(
                getattr(source_conversation, "worktree_path", "")
                or getattr(source_conversation, "workspace_root", "")
                or ""
            )
            branch_execution_cwd = str(
                getattr(source_conversation, "execution_cwd", "") or ""
            ).strip()
            branch_config_cwd = branch_execution_cwd or branch_workspace_root
            from backend.memory.settings import memory_settings_for_workspace
            branch_memory_settings = memory_settings_for_workspace(branch_config_cwd)
            parent_effective_memory_mode = (
                "polluted"
                if bool(getattr(source_conversation, "memory_polluted", False))
                else getattr(source_conversation, "memory_mode", "enabled")
            )
            branch_memory_mode, branch_memory_polluted, branch_pollution_sources = fork_memory_state(
                parent_effective_memory_mode,
                branch_transcript,
                memory_settings=branch_memory_settings,
            )
            branch_snapshot = forked.export_snapshot()
            copied_plan_path = None
            branch = None
            try:
                # The fork owns a separate mutable plan file even though its
                # context history and workspace are copied/shared from the
                # parent. Use the live context snapshot as the source of plan
                # ownership because it is the snapshot that was actually
                # forked, not a possibly stale repository projection.
                _, copied_plan_path = copy_plan_for_fork(
                    branch_snapshot,
                    branch_snapshot,
                    branch_config_cwd or None,
                )
                branch = await to_thread_cancel_safe(
                    session.conversation_repo.create_conversation,
                    conversation_id=branch_id,
                    title=t_api("ws.fork.branch_title", locale=session_locale(session), title=getattr(source_conversation, "title", "Conversation")),
                    memory_mode=branch_memory_mode,
                    memory_polluted=branch_memory_polluted,
                    memory_pollution_sources=branch_pollution_sources,
                    permission_mode=getattr(source_conversation, "permission_mode", "confirm"),
                    permission_deny_rules=list(getattr(source_conversation, "permission_deny_rules", []) or []),
                    permission_overrides=dict(getattr(source_conversation, "permission_overrides", {}) or {}),
                    summary=str(getattr(source_conversation, "summary", "") or ""),
                    transcript=copy.deepcopy(branch_transcript),
                    context_snapshot=branch_snapshot,
                    workspace_root=branch_workspace_root,
                    execution_cwd=branch_execution_cwd,
                    projectless_output_dir=(
                        str(getattr(source_conversation, "projectless_output_dir", "") or "")
                        if not branch_workspace_root else ""
                    ),
                    projectless_browser_root=(
                        str(getattr(source_conversation, "projectless_browser_root", "") or "")
                        if not branch_workspace_root else ""
                    ),
                    git_branch=str(getattr(source_conversation, "git_branch", "") or ""),
                    worktree_path="",
                    # Context branches share the checkout but never own/delete the
                    # source conversation's isolated worktree.
                    git_isolated=False,
                    parent_conversation_id=str(source_conversation.id),
                    parent_message_index=transcript_index,
                    fork_id=fork_id,
                    branch_kind="context_fork",
                    model_selection=source_conversation.model_selection,
                )
                branch_workspace_root = str(branch.execution_cwd or branch.worktree_path or branch.workspace_root or "")
                session.attachment_store.share_for_conversation(
                    source_conversation.id,
                    branch.id,
                    branch_workspace_root,
                )
                session.artifact_store.share_for_conversation(
                    source_conversation.id,
                    branch.id,
                    branch_workspace_root,
                )
                session.diagnostic_store.share_for_conversation(source_conversation.id, branch.id)
            except Exception:
                if branch is not None:
                    with suppress(Exception):
                        session.attachment_store.delete_for_conversation(branch.id)
                    with suppress(Exception):
                        session.artifact_store.delete_for_conversation(branch.id)
                    with suppress(Exception):
                        session.diagnostic_store.delete_for_conversation(branch.id)
                    await to_thread_cancel_safe(session.conversation_repo.delete_conversation, branch.id)
                cleanup_plan_file(copied_plan_path)
                session.fork_registry.discard(fork_id)
                raise
            try:
                bound = session.fork_registry.bind_branch(fork_id, branch.id)
                if bound is not None:
                    fork_data.update(bound.to_dict())
            except Exception as exc:
                logger.exception("Failed to bind fork %s to branch %s", fork_id, branch.id)
                fork_data["registry_warning"] = str(exc)
            fork_data.update({
                "branch_conversation_id": branch.id,
                "branch_created": True,
            })
            activate_branch = bool(data.get("activate", False))
            if activate_branch and not session.session_lifecycle.foreground_navigation_is_current():
                fork_data["superseded"] = True
            elif activate_branch:
                previous_active_id = str(session.active_conversation_id or "").strip()
                previous_active = (
                    await to_thread_cancel_safe(session.conversation_repo.get_conversation, previous_active_id)
                    if previous_active_id
                    else source_conversation
                )
                try:
                    switched_payload = await asyncio.to_thread(
                        build_conversation_switched_payload, branch,
                        is_hydrating=False,
                        runtime_snapshot=session.runtime_snapshot(),
                        artifact_store=session.artifact_store,
                    )
                    if not session.session_lifecycle.foreground_navigation_is_current():
                        fork_data["superseded"] = True
                    else:
                        switched = await session.switch_workspace_for_conversation(
                            branch,
                            announce=False,
                        )
                        if not session.session_lifecycle.foreground_navigation_is_current():
                            fork_data["superseded"] = True
                        elif switched is False:
                            raise RuntimeError("branch workspace activation did not complete")
                        else:
                            session.active_conversation_id = branch.id
                            if session.ws_manager is not None:
                                if previous_active_id and previous_active_id != branch.id:
                                    session.ws_manager.unobserve_conversation_stream(session, previous_active_id)
                                await session.ws_manager.observe_conversation_stream(session, branch.id)
                            is_hydrating = bool(session.load_active_conversation_snapshot(
                                branch.id, branch.context_snapshot, snapshot_revision=branch.revision, notify=True, defer_start=True,
                            ))
                            session.sync_permission_mode_with_active_conversation(source="context.fork")
                            switched_payload["is_hydrating"] = is_hydrating
                            switched_payload["session"] = session.runtime_snapshot()
                            published = await session.send_payload(switched_payload, log_context="conversation.switched")
                            if published is False:
                                raise RuntimeError("branch activation projection could not be published")
                            fork_data["branch_activated"] = True
                            if is_hydrating and session.session_lifecycle.foreground_navigation_is_current():
                                session.start_active_conversation_hydration(branch.id)
                except Exception as exc:
                    logger.exception("Failed to activate fork branch %s", branch.id)
                    fork_data["activation_warning"] = str(exc)
                    restored_active_id = previous_active_id or source_conversation_id
                    session.active_conversation_id = restored_active_id
                    if session.ws_manager is not None:
                        session.ws_manager.unobserve_conversation_stream(session, branch.id)
                        if restored_active_id and restored_active_id != branch.id:
                            with suppress(Exception):
                                await session.ws_manager.observe_conversation_stream(
                                    session,
                                    restored_active_id,
                                    send_snapshot=False,
                                )
                    try:
                        if previous_active is not None:
                            restored = await session.switch_workspace_for_conversation(
                                previous_active,
                                announce=False,
                            )
                            if restored is False:
                                raise RuntimeError("parent workspace restoration did not complete")
                            session.load_active_conversation_snapshot(
                                previous_active.id,
                                previous_active.context_snapshot,
                                snapshot_revision=previous_active.revision,
                            )
                            session.sync_permission_mode_with_active_conversation(
                                source="context.fork.rollback"
                            )
                    except Exception as rollback_exc:
                        logger.exception("Failed to restore active conversation after fork activation", exc_info=rollback_exc)
                        fork_data["activation_recovery_required"] = True
            try:
                list_errors = await _broadcast_conversation_lists(session)
                if list_errors:
                    fork_data["inventory_warning"] = "; ".join(list_errors)
            except Exception as exc:
                logger.exception("Failed to publish conversation list after fork %s", branch.id)
                fork_data["inventory_warning"] = str(exc)
        event_conversation_id = (
            str(fork_data.get("branch_conversation_id") or "").strip()
            if bool(fork_data.get("branch_activated"))
            else source_conversation_id
        )
        await session.send_event(
            AgentEvent(
                type="context_forked",
                data={**fork_data, "conversation_id": event_conversation_id},
            )
        )
        result_data = {**fork_data, "conversation_id": source_conversation_id}
        if "activation_warning" in fork_data:
            await emit_command_error(
                session, "context.fork",
                f"Fork conversation was created, but activation failed: {fork_data['activation_warning']}",
                data={**result_data, "reason": "activation_failed", "recoverable": True},
            )
        elif "registry_warning" in fork_data:
            await emit_command_error(
                session, "context.fork",
                f"Fork conversation was created, but registry binding failed: {fork_data['registry_warning']}",
                data={**result_data, "reason": "registry_binding_failed", "recoverable": True},
            )
        elif "inventory_warning" in fork_data:
            await emit_command_error(
                session, "context.fork",
                f"Fork conversation was created, but publishing the conversation list failed: {fork_data['inventory_warning']}",
                data={**result_data, "reason": "inventory_publish_failed", "recoverable": True},
            )
        else:
            await session.send_event(AgentEvent.command_result(
                "context.fork", "", level="success", data=result_data,
            ))
    except Exception as exc:
        logger.warning("Context fork failed: %s", exc)
        await _emit_context_error(
            session,
            f"Fork failed: {exc}",
            recoverable=True,
            command="context.fork",
            conversation_id=source_conversation_id,
        )
    finally:
        _release_conversation_mutation(mutation_claim)
    return True


async def _resolve_side_query_model(
    session: "WebSocketSession",
    target: Any,
    workspace_root: Path | None,
) -> tuple[Any, Any]:
    """Resolve the owner conversation's effective config, credentials, and dedicated LLM adapter."""
    from dataclasses import replace
    from backend.agent.model_execution import capture_model_config
    from backend.config import get_provider_profile_settings, load_config, resolve_legacy_custom_provider_id
    from backend.llm.model_registry import create_session_llm
    from backend.llm.model_selection import apply_model_thinking_level, config_with_model_budget
    from backend.ws.agent_runner import (
        _config_with_selected_builtin_provider,
        _provider_section_for_settings,
        _raise_if_custom_provider_unavailable,
        _resolver_accepts_positional_arguments,
        _runtime_get_provider,
        _upgrade_configured_provider_id,
        get_available_models,
        get_llm_provider,
    )

    raw_config = await to_thread_cancel_safe(load_config, cwd=workspace_root)
    config = capture_model_config(raw_config)
    run_settings = (
        config.config_layer_stack.effective_config()
        if config.config_layer_stack is not None
        else None
    )
    model_runtime_getter = getattr(session, "_model_runtime_for_conversation", None)
    model_runtime = model_runtime_getter(target.id) if callable(model_runtime_getter) else None
    if model_runtime is not None:
        model_runtime.refresh(settings_snapshot=run_settings)

    provider_resolver = getattr(session, "_resolve_llm_provider", get_llm_provider)
    models_source_resolver = getattr(session, "_resolve_models_source", None)
    config_provider = str(getattr(config.llm, "provider", "") or "").strip().lower()
    resolved_provider = str(
        provider_resolver(run_settings)
        if _resolver_accepts_positional_arguments(provider_resolver, run_settings)
        else provider_resolver()
    ).strip().lower()
    configured_provider = (
        resolved_provider
        if (
            config_provider == "custom"
            and not str(getattr(config.llm, "base_url", "") or "").strip()
            and not str(getattr(config.llm, "model", "") or "").strip()
            and resolved_provider
        )
        else config_provider or resolved_provider
    )
    configured_provider = _upgrade_configured_provider_id(
        configured_provider,
        run_settings=run_settings,
        model_runtime=model_runtime,
    )

    selection = dict(getattr(target, "model_selection", {}) or {})
    is_active = target.id == str(getattr(session, "active_conversation_id", "") or "").strip()
    selected_provider = str(getattr(session, "provider", "") or "").strip() if is_active else ""
    selected_model = str(getattr(session, "selected_model", "") or "").strip() if is_active else ""
    preserve_provider_override = bool(
        is_active
        and getattr(session, "_provider_override_active", False)
        and model_runtime is not None
        and _runtime_get_provider(model_runtime, selected_provider) is not None
    )
    run_provider = (
        selection.get("provider")
        or (selected_provider if preserve_provider_override else configured_provider)
    )
    if selection.get("provider") == "custom" and isinstance(run_settings, dict):
        migrated_id, legacy_deleted = resolve_legacy_custom_provider_id(
            run_settings,
            model=str(selection.get("model") or "").strip(),
        )
        if legacy_deleted:
            raise RuntimeError(
                "provider_error_type=model: "
                "Selected provider 'custom' is no longer available or has been deleted. "
                "Please select another provider and model."
            )
        if migrated_id and (model_runtime is None or _runtime_get_provider(model_runtime, migrated_id) is not None):
            run_provider = migrated_id

    run_models_source = ""
    if model_runtime is not None:
        refresh_oauth = getattr(model_runtime, "refresh_oauth_credentials", None)
        if callable(refresh_oauth):
            await refresh_oauth(run_provider)
        refresh_auth = getattr(model_runtime, "refresh_provider_auth", None)
        if callable(refresh_auth):
            await refresh_auth(run_provider)
        run_available_models = [item.id for item in model_runtime.get_models(run_provider)]
        if model_runtime.get_registered_provider_config(run_provider) is not None:
            run_models_source = "extension"
        elif run_provider in {"openai", "anthropic", "custom"}:
            if models_source_resolver is not None:
                run_models_source = str(
                    models_source_resolver(run_provider, run_settings)
                    if _resolver_accepts_positional_arguments(models_source_resolver, run_provider, run_settings)
                    else models_source_resolver(run_provider)
                )
        else:
            declared = _runtime_get_provider(model_runtime, run_provider)
            if declared is None:
                raise RuntimeError(
                    "provider_error_type=model: "
                    f"Selected provider '{run_provider}' is no longer available or has been deleted. "
                    "Please select another provider and model."
                )
            run_models_source = declared.source
    else:
        has_profile = bool(
            isinstance(run_settings, dict)
            and get_provider_profile_settings(run_provider, run_settings, resolve_credentials=False) is not None
        )
        if run_provider not in {"openai", "anthropic", "custom"} and not has_profile:
            raise RuntimeError(
                "provider_error_type=model: "
                f"Selected provider '{run_provider}' is no longer available or has been deleted. "
                "Please select another provider and model."
            )
        models_resolver = getattr(session, "_resolve_available_models", get_available_models)
        run_available_models = list(
            models_resolver(run_provider, run_settings)
            if _resolver_accepts_positional_arguments(models_resolver, run_provider, run_settings)
            else models_resolver(run_provider)
        )
        if models_source_resolver is not None:
            run_models_source = str(
                models_source_resolver(run_provider, run_settings)
                if _resolver_accepts_positional_arguments(models_source_resolver, run_provider, run_settings)
                else models_source_resolver(run_provider)
            )

    config = await to_thread_cancel_safe(
        _config_with_selected_builtin_provider,
        config,
        run_provider,
        settings_data=run_settings,
        model_runtime=model_runtime,
    )
    _raise_if_custom_provider_unavailable(
        run_provider,
        available_models=run_available_models,
        models_source=run_models_source,
        config=config,
        settings_data=run_settings,
        model_runtime=model_runtime,
    )

    provider_block = _provider_section_for_settings(run_provider, run_settings) or {}
    config_model = (
        str(provider_block.get("model") or "").strip()
        if isinstance(provider_block, dict)
        else ""
    ) or str(getattr(config.llm, "model", "") or "").strip()
    if selection.get("model"):
        run_model = str(selection["model"]).strip()
    elif run_provider != selected_provider:
        run_model = config_model
    elif not (is_active and getattr(session, "_model_override_active", False)):
        run_model = config_model or selected_model
    else:
        run_model = selected_model

    if run_available_models and run_model and run_model not in run_available_models:
        raise RuntimeError(
            "provider_error_type=model: "
            f"Selected model '{run_provider}/{run_model}' is unavailable in the active provider model catalog"
        )
    if not run_model:
        raise RuntimeError(
            f"provider_error_type=model: Provider '{run_provider}' requires an explicit model selection"
        )

    if (
        run_provider != getattr(config.llm, "provider", "")
        or run_model != getattr(config.llm, "model", "")
    ):
        config = replace(
            config,
            llm=replace(config.llm, provider=run_provider, model=run_model),
        )
    side_config = config_with_model_budget(
        config,
        model_runtime=model_runtime,
        provider=run_provider,
        model=run_model,
    )
    adapter = await to_thread_cancel_safe(
        create_session_llm,
        side_config,
        model_override=run_model,
        provider_override=run_provider,
        model_runtime=model_runtime,
    )
    try:
        definition = model_runtime.get_model(run_provider, run_model) if model_runtime is not None else None
        effort = str(
            selection.get("reasoning_effort")
            or (provider_block.get("reasoning_effort") if isinstance(provider_block, dict) else "")
            or getattr(side_config.llm, "reasoning_effort", "")
            or ""
        ).strip()
        if effort:
            apply_model_thinking_level(adapter, definition, effort)
        return side_config, adapter
    except Exception:
        with suppress(Exception):
            await adapter.aclose()
        raise


def _build_side_query_state(
    session: "WebSocketSession",
    target: Any,
    workspace_root: Path | None,
) -> Any:
    """Copy or initialize AgentState authoritatively scoped to *target*."""
    from backend.agent.state import AgentState

    workspace_context = session.session_lifecycle.workspace_context_for_conversation(target)
    live_state = getattr(session, "last_agent_state", None)
    if live_state is not None and live_state.conversation_id == target.id:
        state = copy.copy(live_state)
        state.workspace_root = workspace_root
        state.workspace_context = workspace_context
        state.prompt_context = dict(state.prompt_context)
        state.retrieved_chunks = list(state.retrieved_chunks)
    else:
        state = AgentState(
            user_message="",
            conversation_id=target.id,
            workspace_root=workspace_root,
            workspace_context=workspace_context,
        )

    resolver = getattr(session, "permission_context_for_conversation", None)
    active_permission = getattr(session, "permission_context", None)
    default_source = (
        str(getattr(active_permission, "source", "") or "context.side_query")
        if getattr(active_permission, "conversation_id", "") == target.id
        else "context.side_query"
    )
    permission_ctx = resolver(target, source=default_source) if callable(resolver) else None
    mode = (
        str(getattr(permission_ctx, "mode", "") or getattr(target, "permission_mode", "") or "confirm").strip()
        or "confirm"
    )
    source = (
        str(getattr(permission_ctx, "source", "") or ("runtime" if permission_ctx is None else "context.side_query")).strip()
        or "runtime"
    )
    workspace_scope = (
        str(getattr(permission_ctx, "workspace_scope", "") or ("project" if workspace_root is not None else "computer")).strip()
        or "project"
    )
    if mode == "bypass":
        file_system_type = "unrestricted"
    elif mode == "plan":
        file_system_type = "read_only"
    elif workspace_root is not None:
        file_system_type = "workspace"
    else:
        file_system_type = "computer"

    environment = dict(state.prompt_context.get("environment") or {})
    permission = dict(environment.get("permission") or {})
    permission.update(
        {
            "mode": mode,
            "source": source,
            "workspace_scope": workspace_scope,
            "file_system_type": file_system_type,
        }
    )
    environment["permission"] = permission
    state.prompt_context["environment"] = environment
    state.prompt_context["permission_mode"] = mode
    state.prompt_context["permission_source"] = source
    state.prompt_context["workspace_scope"] = workspace_scope

    state.prompt_context["collaboration_mode"] = (
        "plan" if mode == "plan" or getattr(target, "agent_mode", "build") == "plan" else "default"
    )
    state.prompt_context["agent_mode"] = getattr(target, "agent_mode", "build")
    state.prompt_context["conversation_type"] = getattr(target, "conversation_type", "main")
    if not getattr(target, "workspace_root", "") and getattr(target, "projectless_output_dir", ""):
        state.prompt_context["projectless_context"] = {
            "cwd": str(workspace_root),
            "output_directory": target.projectless_output_dir,
            "browser_root": target.projectless_browser_root,
        }
    else:
        state.prompt_context.pop("projectless_context", None)
    return state


async def _run_owner_scoped_side_query(
    session: "WebSocketSession",
    target: Any,
    *,
    query: str,
    focus: str,
) -> str:
    """Execute a side_query using only the target conversation's owner-scoped context, config, memory, and model."""
    from dataclasses import replace
    from backend.agent.context import ContextBuilder
    from backend.llm.base import LLMTurnContext
    from backend.memory.manager import MemoryManager
    from backend.memory.settings import memory_policy_snapshot
    from backend.skills.manager import SkillManager

    repo = session.conversation_repo
    workspace_root = session.session_lifecycle.workspace_root_for_conversation(target)
    side_config, side_adapter = await _resolve_side_query_model(session, target, workspace_root)
    try:
        ws_manager = getattr(session, "ws_manager", None)
        if ws_manager is not None and getattr(ws_manager, "execution_contexts", None) is not None:
            thread_runtime = ws_manager.execution_contexts.thread_runtime(
                repo.store_instance_id(),
                target.id,
            )
            side_config = replace(
                side_config,
                memories=thread_runtime.capture_memory_settings(side_config.memories),
            )
        from backend.memory.settings import apply_conversation_memory_overrides

        side_config = replace(
            side_config,
            memories=apply_conversation_memory_overrides(side_config.memories, target),
        )
        side_memory_policy = memory_policy_snapshot(side_config)
        side_memory_manager = (
            await to_thread_cancel_safe(
                MemoryManager.for_workspace,
                workspace_root,
                version=side_config.memories.version,
            )
            if side_memory_policy["enabled"] and side_memory_policy["use_memories"]
            else None
        )
        skills = getattr(session, "skill_manager", None)
        if isinstance(skills, SkillManager):
            host_skills = skills
            skills = host_skills.clone_host_catalog()
            skills._is_snapshot = host_skills._is_snapshot
            skills.runtime_roots = None

        side_ctx = ContextBuilder(
            token_budget=side_config.token_budget,
            agent_settings=side_config.agent,
            llm=side_adapter,
            conversation_id=target.id,
            workspace_root=workspace_root,
            developer_instructions=side_config.developer_instructions,
            skill_manager=skills,
            skill_executor=getattr(session, "skill_executor", None),
            memory_manager=side_memory_manager,
        )
        side_ctx.bind_llm_turn_context(LLMTurnContext(cost_session_id=target.id))

        snapshot = dict(getattr(target, "context_snapshot", None) or {})
        live_builder = getattr(session, "context_builder", None)
        if (
            not snapshot
            and target.id == str(getattr(session, "active_conversation_id", "") or "").strip()
            and isinstance(live_builder, ContextBuilder)
            and getattr(live_builder, "_history", None)
        ):
            snapshot = live_builder.export_snapshot()
        if snapshot:
            await to_thread_cancel_safe(side_ctx.load_snapshot, snapshot)

        state = _build_side_query_state(session, target, workspace_root)
        return await side_ctx.side_query(
            query,
            focus=focus,
            state=state,
        )
    finally:
        with suppress(Exception):
            await side_adapter.aclose()


async def handle_context_side_query(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    """Run a transient side query without modifying the main context."""
    from backend.agent.context import ContextBuilder
    from backend.ws.command_results import emit_command_error

    query = str(data.get("query") or "").strip()
    focus = str(data.get("focus") or "").strip()
    requested_conversation_id = str(
        data.get("owner_conversation_id")
        or data.get("ownerConversationId")
        or data.get("conversation_id")
        or ""
    ).strip()
    active_conversation_id = str(getattr(session, "active_conversation_id", "") or "").strip()
    conversation_id = requested_conversation_id or active_conversation_id
    if not query:
        await _emit_context_error(session, "A side query is required.", recoverable=True,
                                  conversation_id=conversation_id, command="context.side_query")
        return True
    if not conversation_id:
        await _emit_context_error(
            session,
            "Cannot run a context side query without an active conversation.",
            recoverable=True,
            command="context.side_query",
        )
        return True

    repo = getattr(session, "conversation_repo", None)
    if repo is None:
        if requested_conversation_id and requested_conversation_id != active_conversation_id:
            await emit_command_error(
                session,
                "context.side_query",
                "Side query conversation owner is stale; switch back to the originating conversation and retry",
                data={"conversation_id": requested_conversation_id, "reason": "stale_owner"},
            )
            return True
        try:
            await session.conversation_runtime.wait_for_hydration(conversation_id)
            if session.active_conversation_id != conversation_id:
                raise RuntimeError("The active conversation changed while its context was loading")
            ctx = session.context_builder
            workspace_root = session.session_lifecycle.workspace_root_for_conversation()
            state = getattr(session, "last_agent_state", None)
            if state is None or state.conversation_id != conversation_id:
                from backend.agent.state import AgentState

                state = AgentState(user_message="", conversation_id=conversation_id, workspace_root=workspace_root)
            else:
                state = copy.copy(state)
                state.workspace_root = workspace_root
                state.workspace_context = session.session_lifecycle.workspace_context_for_conversation()
                state.prompt_context = dict(state.prompt_context)
                state.retrieved_chunks = list(state.retrieved_chunks)
            result = await ctx.side_query(
                query,
                focus=focus,
                state=state,
            )
            await session.send_event(
                AgentEvent(
                    type="context_side_query_result",
                    data={
                        "query": query,
                        "result": result,
                        "focus": focus,
                        "conversation_id": conversation_id,
                    },
                )
            )
        except Exception as exc:
            logger.warning("Side query failed: %s", exc)
            await _emit_context_error(
                session,
                f"Side query failed: {exc}",
                recoverable=True,
                conversation_id=conversation_id,
                command="context.side_query",
            )
        return True

    try:
        target = await to_thread_cancel_safe(repo.get_conversation, conversation_id)
        if target is None:
            await _emit_context_error(
                session,
                f"Conversation not found: {conversation_id}",
                recoverable=True,
                conversation_id=conversation_id,
                command="context.side_query",
            )
            return True
        if "workspace_root" in data:
            from backend.owner_scope import canonical_workspace_root

            requested_ws = canonical_workspace_root(data["workspace_root"])
            target_ws_candidates = {
                canonical_workspace_root(str(getattr(target, "worktree_path", "") or getattr(target, "workspace_root", "") or "")),
                canonical_workspace_root(str(getattr(target, "execution_cwd", "") or getattr(target, "workspace_root", "") or "")),
            }
            if requested_ws not in target_ws_candidates:
                await emit_command_error(
                    session,
                    "context.side_query",
                    "Side query workspace owner is stale; retry from the current workspace",
                    data={"conversation_id": conversation_id, "reason": "stale_workspace"},
                )
                return True
        runtime = getattr(session, "conversation_runtime", None)
        if conversation_id == str(getattr(session, "active_conversation_id", "") or "").strip() and runtime is not None:
            await runtime.wait_for_hydration(conversation_id)
            target = await to_thread_cancel_safe(repo.get_conversation, conversation_id)
            if target is None:
                await _emit_context_error(
                    session,
                    f"Conversation not found: {conversation_id}",
                    recoverable=True,
                    conversation_id=conversation_id,
                    command="context.side_query",
                )
                return True

        live_builder = getattr(session, "context_builder", None)
        if (
            conversation_id == str(getattr(session, "active_conversation_id", "") or "").strip()
            and live_builder is not None
            and not isinstance(live_builder, ContextBuilder)
        ):
            workspace_root = session.session_lifecycle.workspace_root_for_conversation(target)
            state = _build_side_query_state(session, target, workspace_root)
            result = await live_builder.side_query(
                query,
                focus=focus,
                state=state,
            )
        else:
            result = await _run_owner_scoped_side_query(
                session,
                target,
                query=query,
                focus=focus,
            )
        await session.send_event(
            AgentEvent(
                type="context_side_query_result",
                data={
                    "query": query,
                    "result": result,
                    "focus": focus,
                    "conversation_id": conversation_id,
                },
            )
        )
    except Exception as exc:
        logger.warning("Side query failed: %s", exc)
        await _emit_context_error(
            session,
            f"Side query failed: {exc}",
            recoverable=True,
            conversation_id=conversation_id,
            command="context.side_query",
        )
    return True


async def handle_context_ledger(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    """Return the Context Ledger — a structured audit of context composition."""
    conversation_id = str(getattr(session, "active_conversation_id", "") or "").strip()
    if not conversation_id:
        await _emit_context_error(
            session,
            "Cannot inspect the context ledger without an active conversation.",
            recoverable=True,
        )
        return True
    try:
        await session.conversation_runtime.wait_for_hydration(conversation_id)
        if session.active_conversation_id != conversation_id:
            raise RuntimeError("The active conversation changed while its context was loading")
        ctx = session.context_builder
        ledger = ctx.context_ledger()
        await session.send_event(
            AgentEvent(
                type="context_ledger",
                data={**ledger, "conversation_id": conversation_id},
            )
        )
    except Exception as exc:
        logger.warning("Context ledger failed: %s", exc)
        await _emit_context_error(
            session,
            f"Ledger failed: {exc}",
            recoverable=True,
            conversation_id=conversation_id,
        )
    return True


HANDLERS: dict[str, Any] = {
    "conversation.create": handle_conversation_create,
    "conversation.switch": handle_conversation_switch,
    "conversation.list": handle_conversation_list,
    "conversation.rename": handle_conversation_rename,
    "conversation.archive": handle_conversation_archive,
    "conversation.unarchive": handle_conversation_unarchive,
    "conversation.delete": handle_conversation_delete,
    "conversation.clear": handle_conversation_clear,
    "conversation.truncate": handle_conversation_truncate,
    "conversation.worktree.cleanup": handle_conversation_worktree_cleanup,
    "conversation.worktree.handoff.preflight": handle_conversation_worktree_handoff_preflight,
    "conversation.worktree.handoff.execute": handle_conversation_worktree_handoff_execute,
    "conversation.memory_mode.set": handle_conversation_memory_mode_set,
    "memory.reset": handle_memory_reset,
    "conversation.permission_mode.set": handle_conversation_permission_mode_set,
    "conversation.goal.set": handle_conversation_goal_set,
    "conversation.agent_mode.set": handle_conversation_agent_mode_set,
    "conversation.permission.rules.list": handle_conversation_permission_rules_list,
    "conversation.permission.rules.add": handle_conversation_permission_rules_add,
    "conversation.permission.rules.remove": handle_conversation_permission_rules_remove,
    "permissions.content_rule.add": handle_permissions_content_rule_add,
    "context.compact": handle_context_compact,
    "context.fork": handle_context_fork,
    "context.side_query": handle_context_side_query,
    "context.ledger": handle_context_ledger,
}
