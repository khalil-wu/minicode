"""Conversation-owned compaction transaction."""

from __future__ import annotations

from backend.async_cleanup import to_thread_cancel_safe

import asyncio
import time
from copy import deepcopy
from dataclasses import dataclass
from typing import Any, Awaitable, Callable
from uuid import uuid4

from backend.agent.context import clone_context_builder
from backend.agent.context_window import is_context_window_rollover
from backend.agent.context_compaction_hooks import (
    ContextCompactionStopped, context_compaction_hook_events, run_context_compaction_hook,
)
from backend.agent.message import AgentEvent
from backend.hooks.manager import HookEvent
from backend.agent.conversation_query_guard import conversation_query_guards
from backend.agent.run_context import RunContext
from backend.official_agents.compaction_owner import CompactionOwnerError, official_compaction_binding, run_official_compaction
from backend.conversations.repository import ConversationWriteConflict
from backend.conversations.context_delta import rebase_turn_admissions

# Sparse fields owned by ContextBuilder.export_snapshot() that are intentionally
# omitted when None/empty (including derived fields cleared by compact()).
# Never copy these back from previous_snapshot after compaction.
_COMPACTION_OWNED_SPARSE_KEYS: frozenset[str] = frozenset({
    "turn_admissions",
    "previous_turn_settings",
    "prefix_model_slug",
    "last_announced_model_slug",
    "prefix_tool_runtime_context",
    "last_emitted_tool_runtime_context",
    "prefix_collaboration_mode",
    "prefix_persistent_mode",
    "last_emitted_collaboration_mode",
    "prefix_permissions_instructions",
    "prefix_agents_md",
    "prefix_skill_instructions",
    "last_emitted_permissions_instructions",
    "last_emitted_environment_state",
    "last_emitted_non_env_runtime",
    "needs_post_compaction_environment_context",
    "context_sampling_usage",
    "inactive_context_windows",
    "history_notes_hint",
    "baseline_conditional_rules",
    "inherited_user_instructions",
    "side_conversation_boundary_index",
    "side_conversation_mode",
})


class _TransactionalAsyncCompaction:
    """Transaction-isolated view over ``context_builder._async_compaction``.

    Allows the compaction transaction clone to consume a ready background
    compaction candidate without mutating the live builder's controller until
    the durable CAS commit succeeds.
    """

    def __init__(self, backing: Any) -> None:
        self._backing = backing
        self.consumed_candidate: Any = None

    def ready(self, context: Any, execution: Any) -> bool:
        return bool(self._backing.ready(context, execution))

    async def take(self, context: Any, execution: Any, *, wait: bool) -> Any:
        if not hasattr(self._backing, "current"):
            return await self._backing.take(context, execution, wait=wait)
        from backend.agent.async_compaction import enabled

        candidate = getattr(self._backing, "current", None)
        if candidate is None or not enabled(context, execution):
            return None
        if not candidate.matches(context, execution):
            return None
        if not candidate.task.done():
            if not wait:
                return None
            await asyncio.shield(candidate.task)
        if candidate.task.cancelled() or candidate.replacement is None or candidate.error:
            return None
        candidate.task.result()
        if not candidate.matches(context, execution):
            return None
        self.consumed_candidate = candidate
        return candidate

    def commit(self) -> None:
        if self.consumed_candidate is not None and getattr(self._backing, "current", None) is self.consumed_candidate:
            self._backing.current = None


@dataclass(frozen=True, slots=True)
class CompactionCommit:
    summary: str
    before_snapshot: dict[str, Any]
    after_snapshot: dict[str, Any]
    compaction_item: dict[str, Any] | None = None
    reused: bool = False


def committed_compaction_receipt(record: Any, compaction_command_id: str) -> dict[str, Any] | None:
    clean_command_id = str(compaction_command_id or "").strip()
    if not clean_command_id:
        return None
    mapping = getattr(record, "committed_compaction_commands", None)
    if not isinstance(mapping, dict):
        return None
    receipt = mapping.get(clean_command_id)
    return deepcopy(receipt) if isinstance(receipt, dict) else None


class CompactionCommittedProjectionError(RuntimeError):
    """The durable compaction committed, but its live builder did not refresh."""

    def __init__(self, committed: CompactionCommit) -> None:
        super().__init__("Context compaction was saved, but the active context could not be refreshed")
        self.committed = committed


def _publish_snapshot_to_live_builder(
    session: Any,
    *,
    conversation_id: str,
    context_builder: Any,
    snapshot: dict[str, Any],
) -> None:
    conversation_runtime = getattr(session, "conversation_runtime", None)
    shared_builder = getattr(conversation_runtime, "_context_builder", None)
    if (
        context_builder is shared_builder
        and str(
            getattr(conversation_runtime, "active_conversation_id", "") or ""
        ).strip()
        != conversation_id
    ):
        return
    load_snapshot = getattr(context_builder, "load_snapshot", None)
    if callable(load_snapshot):
        load_snapshot(deepcopy(snapshot))


def _common_history_suffix_length(
    before_history: list[dict[str, Any]],
    after_history: list[dict[str, Any]],
) -> int:
    limit = min(len(before_history), len(after_history))
    matched = 0
    while matched < limit:
        before = before_history[-(matched + 1)]
        after = after_history[-(matched + 1)]
        # Loading a legacy admission annotates user origin without changing
        # the retained provider item or its admission boundary.
        if (before | {"is_user_input": None}) != (after | {"is_user_input": None}):
            break
        matched += 1
    return matched


def rebase_turn_admissions_after_compaction(
    before_snapshot: dict[str, Any],
    after_snapshot: dict[str, Any],
) -> None:
    """Rebase unchanged spans and retained source user-input identities."""

    raw_admissions = before_snapshot.get("turn_admissions")
    if not isinstance(raw_admissions, dict):
        after_snapshot.pop("turn_admissions", None)
        return
    before_history = list(before_snapshot.get("history") or [])
    after_history = list(after_snapshot.get("history") or [])
    suffix_length = _common_history_suffix_length(before_history, after_history)
    removed_prefix = len(before_history) - suffix_length
    inserted_prefix = len(after_history) - suffix_length
    normalized = {
        str(message_id): {**deepcopy(boundary), "history_start": int(boundary.get("history_start") or 0),
                          "history_end": int(boundary.get("history_end") or 0)}
        for message_id, boundary in raw_admissions.items() if isinstance(boundary, dict)
    }
    retained = rebase_turn_admissions(normalized, removed_prefix=removed_prefix, inserted_prefix=inserted_prefix,
        before_history=before_history, after_history=after_history)
    if retained:
        after_snapshot["turn_admissions"] = retained
    else:
        after_snapshot.pop("turn_admissions", None)


async def compact_conversation(
    session: Any,
    *,
    conversation_id: str,
    context_builder: Any,
    focus: str = "",
    restore_state: Any = None,
    live_context_builder: Any = None,
    on_started: Callable[[], Awaitable[None]] | None = None,
    on_completed: Callable[[CompactionCommit], Awaitable[None]] | None = None,
    on_hook_event: Callable[[AgentEvent], Awaitable[None]] | None = None,
    compaction_item: dict[str, Any] | None = None,
    operation_turn_id: str = "",
    compaction_command_id: str = "",
    tool_schemas: list[dict[str, Any]] | None = None,
    request_metadata: dict[str, Any] | None = None,
    cancel_event: asyncio.Event | None = None,
    official_binding: dict[str, Any] | None = None,
) -> CompactionCommit:
    """Compact and CAS-publish one conversation snapshot."""

    def _check_cancelled() -> None:
        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError()

    clean_id = str(conversation_id or "").strip()
    if not clean_id:
        raise ValueError("conversation id is required for compaction")
    _check_cancelled()
    claim = conversation_query_guards().try_start(
        clean_id,
        owner_id=f"mutation:context.compact:{uuid4().hex}",
        owner=RunContext(turn_kind="compact"),
    )
    if claim is None:
        raise RuntimeError(
            "This conversation has an active turn. Stop it before compacting context."
        )
    projection_lock = session._conversation_projection_lock(clean_id)
    before_snapshot: dict[str, Any] | None = None
    projection_builder = context_builder if live_context_builder is None else live_context_builder
    try:
        _check_cancelled()
        conversation_runtime = getattr(session, "conversation_runtime", None)
        wait_for_hydration = getattr(
            conversation_runtime,
            "wait_for_hydration",
            None,
        )
        if callable(wait_for_hydration):
            await wait_for_hydration(clean_id)
        async with projection_lock:
            try:
                _check_cancelled()
                current = await asyncio.to_thread(
                    session.conversation_repo.get_conversation,
                    clean_id,
                )
                if current is None:
                    raise LookupError("Conversation not found")
                existing_receipt = committed_compaction_receipt(current, compaction_command_id)
                if existing_receipt is not None:
                    committed_snapshot = deepcopy(
                        dict(getattr(current, "context_snapshot", {}) or {})
                    )
                    _publish_snapshot_to_live_builder(
                        session,
                        conversation_id=clean_id,
                        context_builder=context_builder,
                        snapshot=committed_snapshot,
                    )
                    if projection_builder is not context_builder:
                        _publish_snapshot_to_live_builder(
                            session,
                            conversation_id=clean_id,
                            context_builder=projection_builder,
                            snapshot=committed_snapshot,
                        )
                    reused_item = existing_receipt.get("compaction_item")
                    return CompactionCommit(
                        summary=str(
                            existing_receipt.get("summary")
                            or getattr(current, "compaction_summary", "")
                            or ""
                        ),
                        before_snapshot=committed_snapshot,
                        after_snapshot=committed_snapshot,
                        compaction_item=deepcopy(reused_item) if isinstance(reused_item, dict) else None,
                        reused=True,
                    )
                # An account can be attached after the handler's preflight.
                # Check again under the same claim that excludes rebinds,
                # before hooks, model calls or transcript changes.
                actual_binding = await official_compaction_binding(session.conversation_repo, clean_id)
                if actual_binding != official_binding:
                    raise CompactionOwnerError("owner_unavailable")
                previous_snapshot = deepcopy(
                    dict(getattr(current, "context_snapshot", {}) or {})
                )
                before_snapshot = deepcopy(previous_snapshot)
                expected_revision = max(0, int(getattr(current, "revision", 0) or 0))

                async def save_compaction(saved_snapshot, summary_text) -> CompactionCommit:
                    completed_item = {**compaction_item, "status": "completed", "finished_at": int(time.time() * 1_000)} if compaction_item is not None else None
                    clean_command_id = str(compaction_command_id or "").strip()
                    committed = await to_thread_cancel_safe(
                        session.conversation_repo.commit_compaction,
                        clean_id,
                        context_snapshot=saved_snapshot,
                        state="compacted",
                        summary=summary_text,
                        expected_revision=expected_revision,
                        **({"compaction_item": completed_item,
                            "operation_turn_id": operation_turn_id} if compaction_item is not None else {}),
                        **({"compaction_command_id": clean_command_id} if clean_command_id else {}),
                    )
                    if committed is None:
                        raise RuntimeError(
                            "Conversation disappeared while committing compaction"
                        )
                    return CompactionCommit(summary=summary_text, before_snapshot=before_snapshot,
                        after_snapshot=saved_snapshot, compaction_item=completed_item)

                if official_binding is not None:
                    _check_cancelled()
                    await run_official_compaction(current, official_binding, focus=focus, on_started=on_started)
                    _check_cancelled()
                    # The native session owns its compacted context. Persist the
                    # timeline and receipt together, leaving API history intact.
                    result = await save_compaction(previous_snapshot, current.compaction_summary or "")
                    if on_completed is not None:
                        await on_completed(result)
                    return result

                tx_async_compaction: _TransactionalAsyncCompaction | None = None
                load_snapshot = getattr(context_builder, "load_snapshot", None)
                admitted_tool_context = getattr(context_builder, "_tool_execution_context", None)
                if callable(load_snapshot):
                    transaction_builder = clone_context_builder(context_builder)
                    transaction_builder.load_snapshot(previous_snapshot)
                    if admitted_tool_context is not None:
                        # A durable snapshot never owns process-local authority.
                        # Reattach this operation's captured StepContext after
                        # decoding, as the source foreground compactor does.
                        transaction_builder.bind_tool_context(admitted_tool_context)
                        await transaction_builder._ensure_environment_project_instructions()
                    live_async_compaction = getattr(context_builder, "_async_compaction", None)
                    if live_async_compaction is not None:
                        tx_async_compaction = _TransactionalAsyncCompaction(live_async_compaction)
                        transaction_builder._async_compaction = tx_async_compaction
                    transaction_builder._async_compaction_execution = getattr(
                        context_builder, "_async_compaction_execution", None
                    )
                else:
                    transaction_builder = context_builder
                if admitted_tool_context is not None:
                    from backend.agent.state import AgentState

                    compact_state = restore_state or AgentState(user_message="", conversation_id=clean_id,
                        workspace_root=admitted_tool_context.workspace_root)
                    # CompactTask builds World State with new_window=true. Use
                    # the captured environment's existing context consumer and
                    # add a separate trusted item, preserving user input bytes.
                    transaction_builder._needs_post_compaction_environment_context = True
                    transaction_builder._refresh_active_user_runtime_context(compact_state)
                outcome = await run_context_compaction_hook(transaction_builder, HookEvent.PRE_COMPACT, trigger="manual")
                for event in context_compaction_hook_events(outcome):
                    event.data["conversation_id"] = clean_id
                    if on_hook_event is not None:
                        await on_hook_event(event)
                    else:
                        await session.send_event(event)
                if outcome is not None and outcome.prevent_continuation:
                    raise ContextCompactionStopped(HookEvent.PRE_COMPACT, outcome)
                _check_cancelled()
                if on_started is not None:
                    await on_started()
                _check_cancelled()
                summary = await transaction_builder.compact(
                    focus=str(focus or "").strip() or None,
                    restore_state=restore_state,
                    manual=True,
                    tool_schemas=tool_schemas,
                    request_metadata=request_metadata,
                )
                _check_cancelled()
                summary_text = str(summary or "").strip()
                saved_snapshot = transaction_builder.export_snapshot()
                if not summary_text and not is_context_window_rollover(previous_snapshot, saved_snapshot):
                    from backend.agent.context import CompactionNoopError

                    raise CompactionNoopError()
                for key, value in previous_snapshot.items():
                    if key not in saved_snapshot and key not in _COMPACTION_OWNED_SPARSE_KEYS:
                        saved_snapshot[key] = deepcopy(value)
                rebase_turn_admissions_after_compaction(
                    previous_snapshot,
                    saved_snapshot,
                )
                if callable(load_snapshot):
                    # The live builder clears itself before decoding. Verify the
                    # committed snapshot on the transaction clone first, so bad
                    # serialized context never reaches disk or a live builder.
                    transaction_builder.load_snapshot(deepcopy(saved_snapshot))
                _check_cancelled()
                result = await save_compaction(saved_snapshot, summary_text)
                if tx_async_compaction is not None:
                    tx_async_compaction.commit()
                try:
                    _publish_snapshot_to_live_builder(
                        session,
                        conversation_id=clean_id,
                        context_builder=context_builder,
                        snapshot=saved_snapshot,
                    )
                    if admitted_tool_context is not None:
                        context_builder.bind_tool_context(admitted_tool_context)
                    if projection_builder is not context_builder:
                        _publish_snapshot_to_live_builder(session, conversation_id=clean_id,
                            context_builder=projection_builder, snapshot=saved_snapshot)
                except Exception as exc:
                    if (
                        conversation_runtime is not None
                        and projection_builder is getattr(conversation_runtime, "_context_builder", None)
                    ):
                        # A failed load may have cleared or partially populated the
                        # shared builder. Its next query must hydrate from the CAS
                        # committed repository snapshot before constructing a prompt.
                        conversation_runtime.defer_repository_hydration(
                            clean_id,
                            on_hydration_complete=session._on_conversation_hydration_complete,
                        )
                    raise CompactionCommittedProjectionError(result) from exc
                if on_completed is not None:
                    await on_completed(result)
                outcome = await run_context_compaction_hook(context_builder, HookEvent.POST_COMPACT, trigger="manual")
                for event in context_compaction_hook_events(outcome):
                    event.data["conversation_id"] = clean_id
                    if on_hook_event is not None:
                        await on_hook_event(event)
                    else:
                        await session.send_event(event)
                if outcome is not None and outcome.prevent_continuation:
                    raise ContextCompactionStopped(HookEvent.POST_COMPACT, outcome, committed=result)
                return result
            except ConversationWriteConflict:
                current = await asyncio.to_thread(
                    session.conversation_repo.get_conversation,
                    clean_id,
                )
                rollback_snapshot = (
                    dict(getattr(current, "context_snapshot", {}) or {})
                    if current is not None
                    else before_snapshot
                )
                if rollback_snapshot is not None:
                    _publish_snapshot_to_live_builder(
                        session,
                        conversation_id=clean_id,
                        context_builder=context_builder,
                        snapshot=rollback_snapshot,
                    )
                    if projection_builder is not context_builder:
                        _publish_snapshot_to_live_builder(
                            session,
                            conversation_id=clean_id,
                            context_builder=projection_builder,
                            snapshot=rollback_snapshot,
                        )
                _check_cancelled()
                raise
    except asyncio.CancelledError:
        # The blocking CAS may have committed before cancellation was delivered.
        # Reserve the existing repository-hydration path before another query
        # can use the shared builder's pre-compaction history.
        conversation_runtime = getattr(session, "conversation_runtime", None)
        if (
            before_snapshot is not None
            and projection_builder is getattr(conversation_runtime, "_context_builder", None)
            and conversation_runtime.active_conversation_id == clean_id
        ):
            conversation_runtime.defer_repository_hydration(
                clean_id,
                on_hydration_complete=session._on_conversation_hydration_complete,
            )
        raise
    finally:
        conversation_query_guards().end(claim)
