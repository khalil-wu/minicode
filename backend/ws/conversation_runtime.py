from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from copy import deepcopy
from typing import Any

from backend.agent.context import ContextBuilder
from backend.agent.code_execution_store import CodeExecutionStore
from backend.async_cleanup import CANCELLATION_DRAIN_TIMEOUT_SECONDS, cancel_and_drain, _consume_task_result
from backend.conversations.repository import ConversationRepository
from backend.memory.pollution import pollution_sources_from_transcript

logger = logging.getLogger(__name__)

SNAPSHOT_PARTIAL_HISTORY_COUNT = 20
UI_AGENT_STATE_SNAPSHOT_KEY = "ui_agent_state"


class ConversationRuntime:
    """Owns conversation persistence, hydration, and retry rewind behavior."""

    def __init__(
        self,
        *,
        conversation_repo: ConversationRepository,
        context_builder: ContextBuilder,
        build_summary_from_transcript: Callable[..., str],
        projection_lock_for: Callable[[str], asyncio.Lock] | None = None,
    ) -> None:
        self._conversation_repo = conversation_repo
        self._context_builder = context_builder
        self._build_summary_from_transcript = build_summary_from_transcript
        self._local_projection_locks: dict[str, asyncio.Lock] = {}
        self._projection_lock_for = (
            projection_lock_for or self._local_projection_lock_for
        )

        self.active_conversation_id: str | None = None
        self._code_stores: dict[str, CodeExecutionStore] = {}
        self._hydration_task: asyncio.Task[None] | None = None
        self._retired_hydration_tasks: set[asyncio.Task[None]] = set()
        self._hydration_generation = 0
        self._hydration_source_snapshot: dict[str, Any] | None = None
        self._prepared_model_history = None
        self.hydration_error: Exception | None = None
        self._pending_hydration: tuple[
            str,
            int,
            int,
            list[dict[str, Any]] | None,
            bool,
            Callable[[str], Any] | None,
        ] | None = None

    def _local_projection_lock_for(self, conversation_id: str) -> asyncio.Lock:
        return self._local_projection_locks.setdefault(
            str(conversation_id or ""),
            asyncio.Lock(),
        )

    def get_code_store(self, conversation_id: str) -> CodeExecutionStore | None:
        return self._code_stores.get(conversation_id)

    def code_store_for(self, conversation_id: str) -> CodeExecutionStore:
        return self._code_stores.setdefault(conversation_id, CodeExecutionStore())

    def forget_code_store(self, conversation_id: str) -> int:
        store = self._code_stores.get(conversation_id)
        if store is not None and (store.runtimes or store.retirements):
            raise RuntimeError(f"Code cells for {conversation_id} have not finished shutting down")
        return int(self._code_stores.pop(conversation_id, None) is not None)

    async def close_code_store(self, conversation_id: str) -> int:
        store = self._code_stores.get(conversation_id)
        if store is None:
            return 0
        await store.interrupt_active_cells()
        if store.pending_tasks():
            raise RuntimeError(f"Code cells for {conversation_id} have pending tool cleanup")
        await store.aclose()
        return self.forget_code_store(conversation_id)

    async def close_code_stores(self) -> None:
        for conversation_id in tuple(self._code_stores):
            await self.close_code_store(conversation_id)

    @property
    def active_conversation(self) -> Any | None:
        if not self.active_conversation_id:
            return None
        return self._conversation_repo.get_conversation(self.active_conversation_id)

    def create_fresh_active_conversation(self) -> None:
        created = self._conversation_repo.create_conversation()
        self.active_conversation_id = created.id
        self.load_active_conversation_snapshot(created.id, created.context_snapshot, snapshot_revision=created.revision)

    def ensure_active_conversation(self, preferred_id: str | None = None) -> None:
        """确保有活跃对话，优先使用已存在的对话"""
        active: Any | None = None

        if self.active_conversation_id and not preferred_id:
            current = self._conversation_repo.get_conversation(self.active_conversation_id)
            if current is not None and not current.archived and getattr(current, "conversation_type", "main") == "main":
                self.load_active_conversation_snapshot(current.id, current.context_snapshot, snapshot_revision=current.revision)
                return

        if not preferred_id:
            active = self._conversation_repo.create_conversation()
            self.active_conversation_id = active.id
            self.load_active_conversation_snapshot(active.id, active.context_snapshot, snapshot_revision=active.revision)
            return

        # 1. 优先使用 preferred_id
        if preferred_id:
            candidate = self._conversation_repo.get_conversation(preferred_id)
            if candidate is not None and not candidate.archived and getattr(candidate, "conversation_type", "main") == "main":
                active = candidate

        # 2. 如果preferred_id无效，创建新会话（不再自动加载历史会话）
        if active is None:
            active = self._conversation_repo.create_conversation()

        self.active_conversation_id = active.id
        self.load_active_conversation_snapshot(active.id, active.context_snapshot, snapshot_revision=active.revision)

    def load_active_conversation_snapshot(
        self,
        conversation_id: str,
        snapshot: dict[str, Any] | None,
        *,
        snapshot_revision: int,
        notify: bool = False,
        on_hydration_complete: Callable[[str], Any] | None = None,
        defer_start: bool = False,
    ) -> bool:
        from backend.agent.plans import PLAN_FILE_REFERENCE_KEY, PLAN_RECOVERY_STATUS_KEY, PLAN_SLUG_KEY

        current_revision = self._conversation_repo.get_context_snapshot_revision(conversation_id)
        if current_revision is None:
            raise LookupError(f"Conversation disappeared during hydration: {conversation_id}")
        normalized = dict(snapshot or {})
        if current_revision > snapshot_revision or any(
            key in normalized for key in (PLAN_SLUG_KEY, PLAN_FILE_REFERENCE_KEY, PLAN_RECOVERY_STATUS_KEY)
        ):
            self.defer_repository_hydration(
                conversation_id,
                on_hydration_complete=on_hydration_complete if notify else None,
            )
            if not defer_start:
                self.start_hydration(conversation_id)
            return True
        return self._load_prepared_snapshot(
            conversation_id, normalized, snapshot_revision,
            notify=notify, on_hydration_complete=on_hydration_complete, defer_start=defer_start,
        )

    def _load_prepared_snapshot(
        self, conversation_id: str, snapshot: dict[str, Any], snapshot_revision: int, *,
        notify: bool, on_hydration_complete: Callable[[str], Any] | None, defer_start: bool,
        normalized_history: list[dict[str, Any]] | None = None,
        prepared_inactive_windows: list[dict[str, Any]] | None = None,
    ) -> bool:
        nested_phase = self._hydration_task is not None and not self._hydration_task.done() and self._hydration_task is asyncio.current_task()
        if self._hydration_task and not self._hydration_task.done() and not nested_phase:
            previous = self._hydration_task
            previous.cancel()
            self._retired_hydration_tasks.add(previous)
            previous.add_done_callback(self._retired_hydration_tasks.discard)

        if not nested_phase:
            self._hydration_generation += 1
        self.hydration_error = None
        generation = self._hydration_generation
        self._pending_hydration = None
        self._prepared_model_history = None
        self._hydration_source_snapshot = snapshot
        pending_history = self._context_builder.load_snapshot_partial(
            snapshot,
            recent_history_count=SNAPSHOT_PARTIAL_HISTORY_COUNT,
            normalized_history=normalized_history,
            prepared_inactive_windows=prepared_inactive_windows,
        )
        if not pending_history:
            self._hydration_task = None
            self._retain_prepared_history(conversation_id)
            return False

        if defer_start:
            self._pending_hydration = (
                conversation_id,
                generation,
                snapshot_revision,
                pending_history,
                notify,
                on_hydration_complete,
            )
            self._hydration_task = None
            return True

        task = self._create_hydration_task(
            conversation_id=conversation_id,
            generation=generation,
            expected_snapshot_revision=snapshot_revision,
            pending_history=pending_history,
            notify=notify,
            on_hydration_complete=on_hydration_complete,
        )
        self._hydration_task = task

        task.add_done_callback(_consume_task_result)
        return True

    def defer_repository_hydration(
        self, conversation_id: str, *, on_hydration_complete: Callable[[str], Any] | None,
    ) -> None:
        """Reserve context ownership before publishing a disk-backed UI page."""
        if self._hydration_task and not self._hydration_task.done():
            previous = self._hydration_task
            previous.cancel()
            self._retired_hydration_tasks.add(previous)
            previous.add_done_callback(self._retired_hydration_tasks.discard)
        self._hydration_generation += 1
        self.hydration_error = None
        self._prepared_model_history = None
        self._hydration_source_snapshot = None
        self._context_builder.clear()
        self._hydration_task = None
        self._pending_hydration = (conversation_id, self._hydration_generation, 0, None, True, on_hydration_complete)

    def start_hydration(self, conversation_id: str) -> bool:
        pending = self._pending_hydration
        if pending is None or pending[0] != conversation_id:
            return False
        self._pending_hydration = None
        pending_id, generation, snapshot_revision, history, notify, callback = pending
        task = self._create_hydration_task(
            conversation_id=pending_id,
            generation=generation,
            expected_snapshot_revision=snapshot_revision,
            pending_history=history,
            notify=notify,
            on_hydration_complete=callback,
        )
        self._hydration_task = task

        task.add_done_callback(_consume_task_result)
        return True

    def _create_hydration_task(
        self,
        *,
        conversation_id: str,
        generation: int,
        expected_snapshot_revision: int,
        pending_history: list[dict[str, Any]] | None,
        notify: bool,
        on_hydration_complete: Callable[[str], Any] | None,
    ) -> asyncio.Task[None]:
        if pending_history is None:
            return asyncio.create_task(self._hydrate_repository(conversation_id, generation, on_hydration_complete))
        return asyncio.create_task(
            self._hydrate_snapshot(
                conversation_id=conversation_id,
                generation=generation,
                expected_snapshot_revision=expected_snapshot_revision,
                pending_history=pending_history,
                notify=notify,
                on_hydration_complete=on_hydration_complete,
            )
        )

    async def wait_for_hydration(self, conversation_id: str) -> None:
        """Wait until the active conversation has its complete history.

        Partial snapshot loading is a UI optimization only.  A provider turn
        must never observe the recent-only prefix while the older entries are
        still being decoded in the background.
        """

        requested_id = str(conversation_id or "").strip()
        if not requested_id or requested_id != self.active_conversation_id:
            return
        task = self._hydration_task
        if task is None and self._pending_hydration is not None:
            self.start_hydration(requested_id)
            task = self._hydration_task
        if task is None:
            return
        try:
            while task is not None:
                await asyncio.shield(task)
                if task is self._hydration_task:
                    break
                task = self._hydration_task
        except asyncio.CancelledError:
            # Conversation switching cancels the old generation.  The new
            # conversation's task, if any, is installed before its next turn.
            if requested_id != self.active_conversation_id:
                return
            raise
        except Exception as exc:
            raise RuntimeError(
                f"Conversation history hydration failed for {requested_id}"
            ) from exc

    async def shutdown(self) -> bool:
        """Cancel hydration while retaining every task until bounded drain."""

        tasks = set(self._retired_hydration_tasks)
        current = self._hydration_task
        if current is not None:
            tasks.add(current)
        still_pending = await cancel_and_drain(
            tasks,
            timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
            label="conversation hydration",
        )
        self._retired_hydration_tasks = set(still_pending)
        if current is not None and current not in still_pending:
            self._hydration_task = None
        return not still_pending

    def _retain_prepared_history(self, conversation_id: str) -> None:
        history = self._context_builder._history_store
        self._prepared_model_history = (conversation_id, self._hydration_source_snapshot, history, history.revision)

    def copy_prepared_history(self, conversation_id: str, snapshot: dict[str, Any]):
        """Reuse completed parsing/accounting while keeping run mutations private.

        The worker may overlap navigation or a reader update. Only a matching,
        unchanged prepared history can seed the independently owned run.
        """
        prepared = self._prepared_model_history
        if prepared is None:
            return None
        owner, source, history, revision = prepared
        from backend.ws.execution_context import ConversationThreadRuntime
        if (owner != conversation_id or history.revision != revision
                or ConversationThreadRuntime._model_snapshot(source) != ConversationThreadRuntime._model_snapshot(snapshot)):
            return None
        copied = history.clone()
        if history.revision != revision:
            return None
        return copied

    async def _hydrate_snapshot(
        self,
        *,
        conversation_id: str,
        generation: int,
        expected_snapshot_revision: int,
        pending_history: list[dict[str, Any]],
        notify: bool,
        on_hydration_complete: Callable[[str], Any] | None,
    ) -> None:
        try:
            # load_snapshot_partial normalized and detached the whole history
            # before splitting it. Preserve that boundary during prefix decode.
            history_store = self._context_builder._history_store
            def prepare():
                messages = ContextBuilder._deserialize_normalized_history(pending_history)
                return history_store.prepare_prefix(messages)
            prepared_history = await asyncio.to_thread(prepare)
        except asyncio.CancelledError:
            return
        except Exception as exc:
            # MiniCode's session hydration skips entries line-by-line but surfaces
            # file-level failures; silently returning here would drop the
            # entire pre-recent history without a trace.
            logger.exception(
                "Failed to hydrate conversation history snapshot for %s",
                conversation_id,
            )
            if (
                notify
                and on_hydration_complete is not None
                and generation == self._hydration_generation
                and conversation_id == self.active_conversation_id
            ):
                self.hydration_error = exc
                await on_hydration_complete(conversation_id)
            raise

        async with self._projection_lock_for(conversation_id):
            current_revision = await asyncio.to_thread(
                self._conversation_repo.get_context_snapshot_revision,
                conversation_id,
            )
            if (
                generation != self._hydration_generation
                or conversation_id != self.active_conversation_id
            ):
                return
            if current_revision is None:
                return
            changed = current_revision > expected_snapshot_revision
            if not changed:
                self._context_builder.prepend_prepared_history(prepared_history)
                self._retain_prepared_history(conversation_id)
        if changed:
            await self._hydrate_repository(conversation_id, generation,
                on_hydration_complete if notify else None)
            return
        if notify and on_hydration_complete is not None:
            await on_hydration_complete(conversation_id)

    async def _hydrate_repository(self, conversation_id: str, generation: int, callback: Callable[[str], Any] | None) -> None:
        try:
            while True:
                record = await asyncio.to_thread(self._conversation_repo.get_execution_context, conversation_id,
                    prepare_resume=True)
                if record is not None:
                    normalized_history, prepared_inactive_windows = await asyncio.to_thread(
                        ContextBuilder._prepare_snapshot_history, record.context_snapshot,
                    )
                async with self._projection_lock_for(conversation_id):
                    current_revision = await asyncio.to_thread(self._conversation_repo.get_context_snapshot_revision, conversation_id)
                    if generation != self._hydration_generation or conversation_id != self.active_conversation_id:
                        return
                    if record is None or current_revision is None:
                        raise LookupError(f"Conversation disappeared during hydration: {conversation_id}")
                    if current_revision > record.revision:
                        continue
                    try:
                        pending = self._load_prepared_snapshot(
                            conversation_id, record.context_snapshot, record.revision, notify=True,
                            on_hydration_complete=callback, defer_start=True,
                            normalized_history=normalized_history,
                            prepared_inactive_windows=prepared_inactive_windows,
                        )
                    finally:
                        generation = self._hydration_generation
                    break
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if conversation_id == self.active_conversation_id and generation == self._hydration_generation:
                self.hydration_error = exc
                if callback is not None:
                    await callback(conversation_id)
            raise
        if pending:
            self.start_hydration(conversation_id)
        elif callback is not None:
            await callback(conversation_id)

    def prepare_retry_from_message(
        self,
        *,
        conversation: Any,
        retry_from_message_id: str,
    ) -> dict[str, Any] | None:
        target_id = retry_from_message_id.strip()
        if not target_id:
            return None

        transcript = list(conversation.transcript or [])
        retry_index = next(
            (
                index
                for index, message in enumerate(transcript)
                if str(message.get("id", "")).strip() == target_id
                and str(message.get("role", "")).strip() == "user"
            ),
            -1,
        )
        if retry_index == -1:
            return None

        previous_snapshot = deepcopy(dict(conversation.context_snapshot or {}))
        history = previous_snapshot.get("history")
        admissions = previous_snapshot.get("turn_admissions")
        if not isinstance(history, list) or not isinstance(admissions, dict):
            return None
        boundary = admissions.get(target_id)
        if not isinstance(boundary, dict):
            return None
        try:
            history_start = int(boundary["history_start"])
        except (KeyError, TypeError, ValueError):
            return None
        if history_start < 0 or history_start > len(history):
            return None

        trimmed_transcript = transcript[:retry_index]
        snapshot = previous_snapshot
        snapshot["history"] = deepcopy(history[:history_start])
        from backend.agent.reference_context import rewind_turn_context_items
        snapshot["turn_context_items"], snapshot["reference_context_item"] = rewind_turn_context_items(
            previous_snapshot.get("turn_context_items", []), history_start)
        from backend.agent.extension_history import rewind_extension_state
        snapshot["extension_state"] = rewind_extension_state(
            previous_snapshot.get("extension_state", {}), history_end=history_start, current_history_end=len(history),
        )
        snapshot["extension_cursor"] = {}
        retained_admissions: dict[str, dict[str, Any]] = {}
        for message_id, value in admissions.items():
            if not isinstance(value, dict) or str(message_id) == target_id:
                continue
            try:
                history_end = int(value.get("history_end") or 0)
            except (TypeError, ValueError):
                continue
            if history_end <= history_start:
                retained_admissions[str(message_id)] = deepcopy(value)
        snapshot["turn_admissions"] = retained_admissions
        snapshot.pop("context_ledger", None)
        snapshot.pop("context_sampling_usage", None)
        existing_ui_state = snapshot.get("ui_agent_state")
        if isinstance(existing_ui_state, dict):
            kept_message_ids = {
                str(msg.get("id") or "").strip()
                for msg in trimmed_transcript
                if isinstance(msg, dict) and str(msg.get("id") or "").strip()
            }
            raw_subagents = existing_ui_state.get("subagents")
            preserved_subagents = []
            if isinstance(raw_subagents, list):
                for entry in raw_subagents:
                    if not isinstance(entry, dict):
                        continue
                    parent_ref = str(
                        entry.get("parent_message_id")
                        or entry.get("message_id")
                        or entry.get("turn_message_id")
                        or ""
                    ).strip()
                    if parent_ref and parent_ref in kept_message_ids:
                        preserved_subagents.append(deepcopy(entry))
            snapshot["ui_agent_state"] = {
                "plan": None,
                "todos": [],
                "subagents": preserved_subagents,
                "agentProgress": [],
            }
        from backend.agent.plans import ensure_plan_file_for_resume
        from backend.memory.settings import memory_settings_for_workspace
        memory_settings = memory_settings_for_workspace(getattr(conversation, "worktree_path", "") or getattr(conversation, "workspace_root", ""))
        memory_pollution_sources = list(conversation.memory_pollution_sources)
        if memory_settings.disable_on_external_context:
            memory_pollution_sources = list(dict.fromkeys([*memory_pollution_sources, *pollution_sources_from_transcript(trimmed_transcript)]))

        ensure_plan_file_for_resume(
            snapshot,
            trimmed_transcript,
            getattr(conversation, "workspace_root", "") or None,
        )
        return {
            "transcript": trimmed_transcript,
            "context_snapshot": snapshot,
            "summary": self._build_summary_from_transcript(
                trimmed_transcript,
                compaction_summary=conversation.compaction_summary or "",
            ),
            "memory_pollution_sources": memory_pollution_sources,
            "expected_revision": int(getattr(conversation, "revision", 0) or 0),
            "expected_read_state_revision": conversation.read_state.get("revision", f"initial:{conversation.id}"),
        }

    def rewind_to_user_turn(
        self,
        *,
        conversation: Any,
        retry_from_message_id: str,
    ) -> Any | None:
        prepared = self.prepare_retry_from_message(
            conversation=conversation, retry_from_message_id=retry_from_message_id,
        )
        if prepared is None:
            return None
        committed = self._conversation_repo.commit_rewind_projection(
            conversation.id, **prepared,
        )
        if committed is None:
            return None
        self._context_builder.load_snapshot(prepared["context_snapshot"])
        return committed
