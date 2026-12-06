from __future__ import annotations

import asyncio
from contextlib import nullcontext
import logging
from typing import Any, TYPE_CHECKING

from backend.conversations.models import ConversationRecord

if TYPE_CHECKING:
    from backend.ws.handler import WebSocketSession

logger = logging.getLogger(__name__)

RUNTIME_PROTOCOL_VERSION = "1.0.0"


async def handle_session_tasks_inspect(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.session_inspect_service import build_tasks_inspect_outcome

    snapshot = session.runtime_snapshot()
    outcome = build_tasks_inspect_outcome(session.session_id, snapshot)
    await session.emit_command_result(
        outcome.command,
        outcome.message,
        data=outcome.data,
    )
    return True


async def handle_session_status_inspect(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.mcp_service import get_mcp_status
    from backend.services.session_inspect_service import build_status_inspect_outcome

    mcp_status = get_mcp_status(session.mcp_manager)
    # Skill selections are turn-scoped contextual input, not session state.
    active_skills: list[str] = []
    snapshot = session.runtime_snapshot()
    outcome = build_status_inspect_outcome(
        session_id=session.session_id,
        selected_model=session.selected_model,
        permission_mode=session.permission_context.mode,
        mcp_status=mcp_status,
        active_skills=active_skills,
        runtime_snapshot=snapshot,
    )
    await session.emit_command_result(
        outcome.command,
        outcome.message,
        data=outcome.data,
    )
    return True


async def emit_session_usage_snapshot(session: "WebSocketSession") -> Any:
    """Emit the authoritative budget/context projection for the active conversation."""

    from backend.llm.cost_tracker import CostTracker
    from backend.services.session_inspect_service import build_usage_inspect_result

    tracker_summary = CostTracker.get_instance().get_summary(session.session_id)
    state = session.last_agent_state
    if state is None or state.conversation_id != session.active_conversation_id:
        from backend.agent.state import AgentState
        state = AgentState(
            user_message="",
            conversation_id=str(session.active_conversation_id or ""),
            workspace_root=session.session_lifecycle.current_workspace_root(),
        )

    builder = session.context_builder
    observed = builder.context_sampling_usage(provider=session.provider, model=session.selected_model)
    if observed is not None:
        budget_snapshot = {"used": observed["used"], "total": observed["limit"]}
    else:
        # A new conversation or model has no observed sample yet.
        session.refresh_tool_registry_if_mcp_changed()
        tool_schemas = session.tool_registry.get_schemas(
            permission_checker=session.permission_checker,
            permission_context=session.permission_context,
            toolset_policy=session.runtime_toolset_policy(session.tool_registry),
        )
        budget_snapshot = builder.get_budget_snapshot(state=state, tool_schemas=tool_schemas)

    conversation_id = str(session.active_conversation_id or "").strip()
    budget_event, context_event, outcome = build_usage_inspect_result(
        session_id=session.session_id,
        conversation_id=conversation_id,
        tracker_summary=tracker_summary,
        budget_snapshot=budget_snapshot,
        context_ledger=builder.context_ledger(),
    )
    await session.send_event(budget_event)
    await session.send_event(context_event)
    return outcome


async def handle_session_usage_inspect(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    outcome = await emit_session_usage_snapshot(session)
    # `silent` callers (the usage ring's per-turn auto-refresh) only want the
    # context_usage / budget_update events above to refresh the indicator —
    # they must not append a visible "/usage" notice to the transcript.
    if not data.get("silent"):
        await session.emit_command_result(
            outcome.command,
            outcome.message,
            data=outcome.data,
        )
    return True


async def handle_session_permissions_inspect(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.session_inspect_service import build_permissions_inspect_outcome

    rules = session.build_permission_rules_payload(conversation=session.active_conversation)
    outcome = build_permissions_inspect_outcome(
        session_id=session.session_id,
        conversation_id=session.active_conversation_id,
        rules=rules,
    )
    await session.emit_command_result(
        outcome.command,
        outcome.message,
        data=outcome.data,
    )
    return True


async def handle_runtime_capabilities_inspect(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    source = str(data.get("source") or "runtime.inspect")
    if source == "sandbox.setup":
        # The user has completed host initialization. Refresh only derived
        # detection; the captured conversation permission policy stays intact.
        session.session_lifecycle.invalidate_sandbox_capabilities()
    await session.session_lifecycle.send_runtime_capabilities(
        source=source,
    )
    return True


async def handle_session_restore(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    if data.get("locale") and callable(getattr(session, "set_ui_locale", None)):
        session.set_ui_locale(data.get("locale"))
    from backend.services.conversation_payload_service import restore_tool_artifact_sources
    from backend.services.session_restore_service import (
        build_restore_conversation_switched_payload,
        build_restored_runtime_snapshot,
        build_session_restored_payload,
        seq_from_restore_payload,
    )
    from backend.ws.session_restore import SessionRestoreManager

    last_conversation_id = data.get("last_conversation_id")
    last_workspace_root = data.get("last_workspace_root")
    manager = session.ws_manager
    restore_manager = SessionRestoreManager(session.conversation_repo)
    result = await restore_manager.restore_session(
        session_id=session.session_id,
        last_conversation_id=last_conversation_id,
        last_workspace_root=last_workspace_root,
    )
    restored_conversation = result.get("conversation") if isinstance(result.get("conversation"), dict) else None
    restored_conversation_id = restored_conversation.get("id") if restored_conversation else None
    active_payload = restored_conversation
    is_hydrating = False
    superseded = not session.session_lifecycle.foreground_navigation_is_current()
    if restored_conversation_id and not superseded:
        target = ConversationRecord.from_dict(restored_conversation)
        if not target.archived and target.conversation_type == "main":
            workspace_activated = await session.switch_workspace_for_conversation(target, announce=False)
            superseded = not session.session_lifecycle.foreground_navigation_is_current()
            if not superseded:
                session.active_conversation_id = target.id
                recover_bg = getattr(
                    getattr(session, "session_lifecycle", None),
                    "recover_orphaned_background_commands_for_conversation",
                    None,
                )
                if callable(recover_bg):
                    await recover_bg(target.id)
                session.session_lifecycle.record_workspace_activation(target.id, workspace_activated)
                if not workspace_activated:
                    session.session_lifecycle.clear_workspace_runtime()
                    result["error"] = result.get("error") or (
                        "The conversation was restored, but its workspace could not be activated. "
                        "Reopen or trust the workspace before using workspace tools."
                    )
                async def restored(owner: str) -> None:
                    if owner != session.active_conversation_id or not session.session_lifecycle.foreground_navigation_is_current():
                        return
                    if session.conversation_runtime.hydration_error is not None:
                        await session._on_conversation_hydration_complete(owner)
                        await session.reemit_pending_state(
                            conversation_id=owner,
                            observe=True,
                            send_observed_snapshot=False,
                        )
                        return
                    generation = session.conversation_runtime._hydration_generation
                    conversation = await session.reconcile_persisted_ui_agent_state(owner)
                    boundary = manager.conversation_stream_lock(owner) if manager is not None else nullcontext()
                    async with boundary:
                        current_view = await asyncio.to_thread(session.conversation_repo.get_conversation_view, owner)
                        if current_view is not None:
                            current_view = await asyncio.to_thread(restore_tool_artifact_sources, current_view, session.artifact_store)
                        if (owner != session.active_conversation_id or generation != session.conversation_runtime._hydration_generation
                                or not session.session_lifecycle.foreground_navigation_is_current()):
                            return
                        if manager is not None:
                            from backend.ws.passive_context import reset_passive_context_key

                            thread_runtime = manager.execution_contexts.thread_runtime_for(
                                session.conversation_repo.store_instance_id(), owner)
                            if thread_runtime is not None:
                                reset_passive_context_key(thread_runtime)
                        session.permission_context = session.permission_context_for_conversation(conversation, source="session.restore")
                        session.refresh_llm_selection()
                        await session.send_payload(
                            build_restore_conversation_switched_payload(
                                restored_conversation_id=owner, active_payload=current_view,
                                is_hydrating=False, runtime_snapshot=session.runtime_snapshot(),
                            ), log_context="conversation.switched", wait_for_delivery=False,
                        )
                    await session.reemit_pending_state(
                        conversation_id=owner,
                        observe=True,
                        send_observed_snapshot=False,
                    )

                session.conversation_runtime.defer_repository_hydration(target.id, on_hydration_complete=restored)
                is_hydrating = True
                session.permission_context = session.permission_context_for_conversation(target, source="session.restore")
                session.session_lifecycle.schedule_runtime_capabilities(source="workspace.activate.session.restore")
                session.refresh_llm_selection()
        else:
            restored_conversation_id = None
            active_payload = None

    if superseded:
        restored_conversation_id = session.active_conversation_id
        active_payload = None
        result["error"] = None
        result["messages"] = []
    elif not restored_conversation_id and last_conversation_id:
        from backend.ws.handlers.conversation import _clear_active_conversation_runtime

        _clear_active_conversation_runtime(session)

    # Public history, cursor and FIFO publication share the same boundary as
    # live events and observers. Workspace/private hydration stays outside it.
    boundary = manager.conversation_stream_lock(restored_conversation_id) if manager is not None and restored_conversation_id else nullcontext()
    async with boundary:
        workspace_root = session.session_lifecycle.current_workspace_root() if session.active_conversation_id else None
        restored_workspace = (
            {"root_path": str(workspace_root), "name": workspace_root.name}
            if workspace_root is not None
            else None
        )
        workspace_path = session.session_lifecycle.workspace_path_for_conversation() if session.active_conversation_id else ""
        if (workspace_path.startswith("file:")
                and not session.session_lifecycle.workspace_activation_failed(session.active_conversation_id)):
            from backend.workspace.executor_paths import ExecutorPath

            executor_path = ExecutorPath.parse(workspace_path)
            restored_workspace = {"root_path": executor_path.uri, "name": executor_path.name}
        if restored_conversation_id:
            active_payload = await asyncio.to_thread(session.conversation_repo.get_conversation_view, restored_conversation_id)
        if active_payload is not None:
            active_payload = await asyncio.to_thread(restore_tool_artifact_sources, active_payload, session.artifact_store)
        if restored_conversation_id:
            result["conversation"] = active_payload
            result["messages"] = active_payload["transcript"] if active_payload is not None else []
        requested_last_seq = seq_from_restore_payload(data)
        current_seq = session.event_outbox.current_replay_seq
        replay_log_degraded = session.event_outbox.replay_log_degraded
        cursor_reset = requested_last_seq > current_seq
        last_seq = current_seq if cursor_reset else requested_last_seq
        missed_by_seq = bool(last_seq and last_seq < current_seq)
        replay_candidates, event_log_gap = (
            session.event_outbox.replay_window_after(last_seq) if last_seq else ([], False)
        )
        event_log_gap = bool(event_log_gap or cursor_reset or replay_log_degraded)
        if event_log_gap:
            replay_candidates = []
        replay_can_cover_miss = bool(replay_candidates) and not event_log_gap
        runtime_snapshot = build_restored_runtime_snapshot(
            session.runtime_snapshot(),
            restored_conversation_id=restored_conversation_id,
            active_payload=active_payload,
        )
        provider_capabilities = runtime_snapshot["capabilities"]["provider_capabilities"]
        provider_id = str((provider_capabilities or {}).get("provider_id") or "").strip()
        base_url = str((provider_capabilities or {}).get("base_url") or "").strip()
        wire_api = str((provider_capabilities or {}).get("wire_api") or "").strip()

        superseded = superseded or not session.session_lifecycle.foreground_navigation_is_current()
        restored_payload = build_session_restored_payload(
            result,
            restored_conversation_id=restored_conversation_id,
            active_payload=active_payload,
            restored_workspace=restored_workspace,
            runtime_snapshot=runtime_snapshot,
            selected_model=session.selected_model,
            provider=session.provider,
            available_models=session.available_models,
            models_source=session.models_source,
            missed_events=bool(
                cursor_reset
                or event_log_gap
                or (
                    session.event_outbox.events_dropped_during_disconnect
                    and missed_by_seq
                    and not replay_can_cover_miss
                )
            ),
            event_log_gap=event_log_gap,
            snapshot_required=bool(cursor_reset or event_log_gap),
            cursor_reset=cursor_reset,
            requested_last_seq=requested_last_seq,
            last_seq=last_seq,
            current_seq=current_seq,
            replayed_events=len(replay_candidates),
            provider_id=provider_id,
            base_url=base_url,
            wire_api=wire_api,
        )
        if superseded:
            restored_payload["conversation_switched_follows"] = False
        session.session_lifecycle.finish_foreground_navigation()
        await session.send_payload(
            restored_payload,
            log_context="session.restored", wait_for_delivery=False,
        )
        session.event_outbox.clear_disconnect_drop_marker()

        if restored_conversation_id and active_payload and not superseded:
            await session.send_payload(
                build_restore_conversation_switched_payload(
                    restored_conversation_id=restored_conversation_id,
                    active_payload=active_payload,
                    is_hydrating=is_hydrating,
                    runtime_snapshot=runtime_snapshot,
                ),
                log_context="conversation.switched", wait_for_delivery=False,
            )
            if is_hydrating:
                session.start_active_conversation_hydration(restored_conversation_id)

        if replay_candidates:
            await session.event_outbox.replay_missed_events(
                last_seq,
                events=replay_candidates,
                current_seq=current_seq, wait_for_delivery=False,
            )
    # Replay the frozen incremental window first, then replace it with the
    # authoritative accumulated stream snapshot. When hydration is in flight,
    # immediately reemit background conversations while deferring the hydrating
    # active conversation to its completion callback so it never double-emits.
    if is_hydrating and restored_conversation_id and not superseded:
        await session.reemit_pending_state(
            observe=False,
            send_observed_snapshot=False,
            exclude_conversation_id=restored_conversation_id,
        )
    else:
        await session.reemit_pending_state(send_observed_snapshot=False)
    if restored_conversation_id and not superseded and session.session_lifecycle.foreground_navigation_is_current():
        # Durable follow-ups survive a process/WebSocket restart. Dispatch only
        # after the authoritative session snapshot and replay have been applied.
        session.schedule_next_queued_user_message(restored_conversation_id)
    return True


async def handle_session_sync(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    if data.get("locale") and callable(getattr(session, "set_ui_locale", None)):
        session.set_ui_locale(data.get("locale"))
    from backend.services.conversation_payload_service import restore_tool_artifact_sources
    from backend.services.session_restore_service import build_session_synced_payload, seq_from_restore_payload
    from backend.ws.session_restore import SessionRestoreManager

    manager = session.ws_manager
    # Recovery can acquire the private projection lock; finish that work before
    # entering the public stream boundary used by terminal notifications.
    while True:
        owner = session.active_conversation_id
        if owner:
            from backend.services.conversation_projection_service import recover_persisted_conversation_projections

            async with session._conversation_projection_lock(owner):
                await recover_persisted_conversation_projections(session.conversation_repo, conversation_id=owner)
        boundary = manager.conversation_stream_lock(owner) if manager is not None and owner else nullcontext()
        async with boundary:
            active_view = await asyncio.to_thread(session.conversation_repo.get_conversation_view, owner) if owner else None
            if active_view is not None:
                active_view = await asyncio.to_thread(restore_tool_artifact_sources, active_view, session.artifact_store)
            if owner != session.active_conversation_id:
                continue

            requested_last_seq = seq_from_restore_payload(data)
            current_seq = session.event_outbox.current_replay_seq
            replay_log_degraded = session.event_outbox.replay_log_degraded
            cursor_reset = requested_last_seq > current_seq
            last_seq = current_seq if cursor_reset else requested_last_seq
            replay_candidates, event_log_gap = (
                session.event_outbox.replay_window_after(last_seq)
                if last_seq
                else ([], False)
            )
            event_log_gap = bool(event_log_gap or cursor_reset or replay_log_degraded)
            if event_log_gap:
                replay_candidates = []
            replay_can_cover_miss = bool(replay_candidates) and not event_log_gap
            restore_manager = SessionRestoreManager(session.conversation_repo)
            result = await restore_manager.sync_session(
                session_id=session.session_id,
                session_snapshot=session.runtime_snapshot(),
            )
            workspace_root = session.session_lifecycle.current_workspace_root() if session.active_conversation_id else None
            runtime_snapshot = result.get("session") if isinstance(result.get("session"), dict) else {}
            if workspace_root is None and str(runtime_snapshot.get("workspace_root") or "").startswith("file:"):
                workspace_root = runtime_snapshot["workspace_root"]
            provider_capabilities = runtime_snapshot["capabilities"]["provider_capabilities"]
            provider_id = str((provider_capabilities or {}).get("provider_id") or "").strip()
            base_url = str((provider_capabilities or {}).get("base_url") or "").strip()
            wire_api = str((provider_capabilities or {}).get("wire_api") or "").strip()

            await session.send_payload(
                build_session_synced_payload(
                    result,
                    protocol_version=RUNTIME_PROTOCOL_VERSION,
                    active_conversation=active_view,
                    active_conversation_id=session.active_conversation_id,
                    workspace_root=workspace_root,
                    selected_model=session.selected_model,
                    provider=session.provider,
                    available_models=session.available_models,
                    models_source=session.models_source,
                    last_seq=last_seq,
                    current_seq=current_seq,
                    replayed_events=len(replay_candidates),
                    event_log_gap=event_log_gap,
                    snapshot_required=bool(
                        cursor_reset
                        or event_log_gap
                        or (last_seq and last_seq < current_seq and not replay_can_cover_miss)
                    ),
                    cursor_reset=cursor_reset,
                    requested_last_seq=requested_last_seq,
                    provider_id=provider_id,
                    base_url=base_url,
                    wire_api=wire_api,
                ),
                log_context="session.synced", wait_for_delivery=False,
            )
            if replay_candidates:
                await session.event_outbox.replay_missed_events(
                    last_seq,
                    events=replay_candidates,
                    current_seq=current_seq, wait_for_delivery=False,
                )
            break
    # A stream or approval can change without changing transcript length.  The
    # replay log is the source of truth for those mutations; this snapshot is
    # only the authoritative fallback when the bounded log has a gap.
    await session.reemit_pending_state(send_observed_snapshot=False)
    active_conversation_id = str(session.active_conversation_id or "").strip()
    if active_conversation_id:
        session.schedule_next_queued_user_message(active_conversation_id)
    return True


HANDLERS: dict[str, Any] = {
    "session.tasks.inspect": handle_session_tasks_inspect,
    "session.status.inspect": handle_session_status_inspect,
    "session.usage.inspect": handle_session_usage_inspect,
    "session.permissions.inspect": handle_session_permissions_inspect,
    "runtime.capabilities.inspect": handle_runtime_capabilities_inspect,
    "session.restore": handle_session_restore,
    "session.sync": handle_session_sync,
}
