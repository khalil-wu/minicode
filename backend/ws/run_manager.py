from __future__ import annotations

import asyncio
import logging
from collections import deque
from contextlib import nullcontext
from pathlib import Path
from typing import Any

from backend.agent.parent_notification_outbox import (
    ParentNotification,
    claim_parent_notification_wake,
    load_parent_outbox,
    release_parent_notification_wake,
    subscribe_parent_notification_enqueued,
)
from backend.agent.message import AgentEvent, UserCommand
from backend.atomic_io import await_task_despite_cancellation
from backend.ws.utils import USER_INPUT_METADATA_KEYS, project_public_user_input
from backend.agent.run_context import RunContext, SUSPEND_CANCEL_REASONS
from backend.agent.runtime import (
    AgentRuntime,
    default_runtime_if_initialized,
    subscribe_subagent_activity_changed,
)
from backend.agent.conversation_query_guard import (
    ConversationQueryClaim,
    conversation_query_guards,
)
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.turn_input import RealtimeDelegationCommand, ScheduledInputCommand, TurnInput, TurnInputQueue
from backend.async_cleanup import (
    CANCELLATION_DRAIN_TIMEOUT_SECONDS,
    await_with_deadline,
    cancel_and_drain_receipt,
    cancel_and_drain_to_completion,
    retain_cleanup_task,
    to_thread_cancel_safe,
)
from backend.conversations.repository import CONVERSATION_DATA_DIR
from backend.ws.durable_user_queue import DurableUserMessageQueue
from backend.ws.session_key import is_valid_session_storage_key
from backend.ws.turn_wait_state import TurnWaitState

logger = logging.getLogger(__name__)


class SessionRunManager:
    """Owns per-session agent run bookkeeping.

    Run handles, cancellation signals, queue state, and delivery fences belong
    to this manager.  The websocket session only exposes the composition owner
    and never stores a second copy of the run registries.
    """

    def __init__(self, session: Any) -> None:
        self._session = session
        wait_state = TurnWaitState.for_session(session)
        self._run_tasks: dict[str, asyncio.Task[Any]] = {}
        self._durable_queue_closed = False
        self._run_contexts: dict[str, RunContext] = {}
        self._lifecycle_cleanup_tasks: dict[str, set[asyncio.Task[Any]]] = {}
        self._background_model_tasks: dict[str, set[asyncio.Task[Any]]] = {}
        self._lifecycle_release_tasks: set[asyncio.Task[Any]] = set()
        self._run_task_ids: dict[str, str] = {}
        self._cancel_events: dict[str, asyncio.Event] = {}
        self._active_run_task: asyncio.Task[Any] | None = None
        self._active_task_id: str | None = None
        self._active_run_cancel_event: asyncio.Event | None = None
        session_id = str(getattr(session, "session_id", "") or "").strip()
        # The session repository owns the active conversation storage root.
        # Derive the durable queue beside that repository so a session cannot
        # load commands from a different runtime or test data root.
        conversation_repo = getattr(session, "conversation_repo", None)
        conversation_dir = getattr(conversation_repo, "_base_dir", None)

        def is_live_ephemeral(owner: str) -> bool:
            checker = getattr(getattr(session, "conversation_repo", None), "is_live_ephemeral", None)
            return bool(checker and checker(owner))

        queue_root = Path(conversation_dir or CONVERSATION_DATA_DIR).parent / "user-message-queue"
        queue_store = (
            DurableUserMessageQueue(session_id="shared", root_dir=queue_root / "conversations", shared_inputs=True,
                                    is_live_ephemeral=is_live_ephemeral)
            if session_id
            else None
        )
        self._durable_client_commands = (
            DurableUserMessageQueue(session_id=session_id, root_dir=queue_root, is_live_ephemeral=is_live_ephemeral)
            if session_id else None
        )
        self._durable_queue = queue_store
        self._legacy_queue_paths = set(queue_root.glob("*.json"))
        # A Stop archive can survive a failed first queue publish. Its window
        # still participates in upgrade migration even without a hot JSON file.
        self._legacy_queue_paths.update(
            queue_root / f"{directory.name}.json"
            for directory in (queue_root / "cancelled-inputs").glob("*")
            if directory.is_dir()
        )
        if queue_store is not None:
            try:
                # Load the shared migration receipt before looking at legacy
                # window files. Reopening a session used to re-lock and parse
                # every historical queue file even after it was already
                # migrated, adding seconds to the first WebSocket handshake.
                queue_store.load()
                migrated_sources = set(queue_store._migrated_sources)
                self._legacy_queue_paths = {
                    path for path in self._legacy_queue_paths
                    if path.name not in migrated_sources
                }
                self._migrate_legacy_user_queues()
            except BaseException:
                self.close_durable_queue()
                raise
        loaded_queues, loaded_inflight = queue_store.load() if queue_store is not None else ({}, {})
        self._user_message_queues: dict[str, deque[Any]] = {
            conversation_id: deque(commands)
            for conversation_id, commands in loaded_queues.items()
            if commands
        }
        self._inflight_user_messages: dict[str, Any] = dict(loaded_inflight)
        self._durable_turn_inputs: dict[str, list[Any]] = {}
        self._queue_dispatching: set[str] = set()
        self._queue_owned_runs: dict[str, str] = {}
        self._queue_owned_run_releases: dict[str, asyncio.Future[bool]] = {}
        self._queue_steering: set[str] = set()
        self._paused_user_queues: dict[str, str] = {}
        # TurnWaitState is the owner of turn-local interaction state.  The
        # manager provides durable queue operations, but it must not create a
        # second queue registry beside the session's wait state.
        self._turn_input_queues: dict[str, TurnInputQueue] = wait_state.turn_input_queues
        self._terminal_statuses: dict[str, str] = {}
        self._delivery_complete: set[tuple[str, str]] = set()
        self._last_delivery_complete: dict[str, str] = {}
        self._watched_notification_conversations: set[str] = set()
        self._notification_request_generation: dict[str, int] = {}
        self._notification_attempt_generation: dict[str, int] = {}
        self._notification_wake_tasks: dict[str, asyncio.Task[None]] = {}
        self._retired_notification_wake_tasks: set[asyncio.Task[Any]] = set()
        self._notification_run_task_ids: dict[str, str] = {}
        self._notification_wakes_closed = False
        self._notification_wake_owner_token = f"{session_id}:{id(self)}"
        try:
            self._notification_loop: asyncio.AbstractEventLoop | None = (
                asyncio.get_running_loop()
            )
        except RuntimeError:
            self._notification_loop = None
        self._unsubscribe_parent_notifications = (
            subscribe_parent_notification_enqueued(
                self._on_parent_notification_enqueued
            )
        )
        self._unsubscribe_subagent_activity = subscribe_subagent_activity_changed(
            self._on_subagent_activity_changed
        )

    def _on_subagent_activity_changed(self, runtime: AgentRuntime) -> None:
        loop = self._notification_loop
        if runtime is not default_runtime_if_initialized() or self._notification_wakes_closed or loop is None:
            return
        loop.call_soon_threadsafe(self._session.session_lifecycle.schedule_task_runtime_update)
        if self._session.ws_manager is not None:
            loop.call_soon_threadsafe(self._session.ws_manager.note_host_execution_activity, self._session)

    @property
    def durable_queue(self) -> DurableUserMessageQueue | None:
        return self._durable_queue

    @property
    def durable_client_commands(self) -> DurableUserMessageQueue | None:
        return self._durable_client_commands

    def close_durable_queue(self) -> None:
        self._durable_queue_closed = True
        for queue in (self._durable_queue, self._durable_client_commands):
            if queue is not None:
                queue.close()

    def _migrate_legacy_user_queues(self) -> None:
        for path in sorted(self._legacy_queue_paths):
            is_current = self._durable_client_commands is not None and path == self._durable_client_commands.path
            if not is_current and not is_valid_session_storage_key(path.stem):
                continue
            legacy = (
                self._durable_client_commands
                if is_current
                else DurableUserMessageQueue(session_id=path.stem, root_dir=path.parent, storage_key=path.stem)
            )
            try:
                transferred = legacy.migrate_user_messages_to(self._durable_queue)
            finally:
                if legacy is not self._durable_client_commands:
                    legacy.close()
            if transferred is not None:
                self._legacy_queue_paths.discard(path)

    def _persist_user_queues(
        self,
        *,
        queues: dict[str, deque[Any]] | None = None,
        inflight: dict[str, Any] | None = None,
        turn_inputs: dict[str, list[Any]] | None = None,
    ) -> None:
        queues = self._user_message_queues if queues is None else queues
        inflight = self._inflight_user_messages if inflight is None else inflight
        turn_inputs = self._durable_turn_inputs if turn_inputs is None else turn_inputs
        if self._durable_queue is not None:
            self._durable_queue.save(
                {owner: list(commands) for owner, commands in queues.items()},
                inflight,
                turn_inputs,
            )
        self._user_message_queues = queues
        self._inflight_user_messages = inflight
        self._durable_turn_inputs = turn_inputs

    def mark_terminal_status(self, conversation_id: str, status: str) -> None:
        conversation_id = str(conversation_id or "").strip()
        status = str(status or "").strip()
        if conversation_id and status:
            self._terminal_statuses[conversation_id] = status

    @staticmethod
    def _delivery_key(conversation_id: str, run_id: str = "") -> tuple[str, str]:
        return (
            str(conversation_id or "").strip(),
            str(run_id or "").strip(),
        )

    def mark_delivery_complete(self, conversation_id: str, run_id: str = "") -> None:
        conversation_id, run_id = self._delivery_key(conversation_id, run_id)
        if conversation_id:
            self._delivery_complete.add((conversation_id, run_id))
            current_run = self.run_task_ids.get(conversation_id, "")
            if current_run and current_run == run_id:
                context = self._run_contexts.get(conversation_id)
                status = self._terminal_statuses.get(conversation_id)
                if context is not None and status:
                    context.publish_turn_terminal({"status": status, "reason": status})
            if not run_id or current_run == run_id or (
                not current_run and conversation_id not in self._last_delivery_complete
            ):
                self._last_delivery_complete[conversation_id] = run_id

    def is_delivery_complete(self, conversation_id: str, run_id: str = "") -> bool:
        conversation_id, run_id = self._delivery_key(conversation_id, run_id)
        if not conversation_id:
            return False
        run_id = run_id or self.run_task_ids.get(conversation_id, "")
        if run_id:
            # New runners fence terminal delivery to the concrete managed-task
            # id.  Legacy/integration runners can only publish the
            # conversation-scoped marker; registration clears that legacy
            # marker, so it can only belong to the currently registered run.
            return (
                (conversation_id, run_id) in self._delivery_complete
                or (conversation_id, "") in self._delivery_complete
                or self._last_delivery_complete.get(conversation_id) in {run_id, ""}
            )
        # With no registered run, reconnect can still inspect the last
        # terminal delivery. Old run-scoped markers never release a new run.
        return conversation_id in self._last_delivery_complete or any(
            owner == conversation_id
            for owner, _owned_run_id in self._delivery_complete
        )

    def enqueue_user_message(self, conversation_id: str, command: Any) -> int:
        if isinstance(command, UserCommand):
            DurableUserMessageQueue.ensure_queued_identity(command)
        queue = deque(self.queued_user_messages(conversation_id))
        queue.append(command)
        self._persist_user_queues(queues={**self._user_message_queues, conversation_id: queue})
        return len(queue)

    def attachment_guard(self):
        """Serialize attachment validation and deletion with durable queue writers."""
        return self._durable_queue._locked() if self._durable_queue is not None else nullcontext()

    def add_queued_user_message(self, conversation_id: str, command: UserCommand, *, replaces_message_id: str = "") -> int:
        def validate_admission():
            record = self._session.conversation_repo.get_conversation(conversation_id)
            if record is None:
                raise ValueError("The queued conversation no longer exists")
            ids = {command.data["assistant_message_id"], command.data["user_message_id"]}
            if any(item.get("id") in ids for item in record.transcript) or command.data["user_message_id"] in record.context_snapshot.get("turn_admissions", {}):
                raise ValueError("This queued input has already been admitted")
            stream = self._session._conversation_streams.get(conversation_id)
            if stream is not None and stream.get("message_id") == command.data["assistant_message_id"]:
                raise ValueError("This queued input already belongs to an active turn")

        if self._durable_queue is not None:
            count = self._durable_queue.add_queued_user_message(conversation_id, command, validate_admission,
                                                               replaces_message_id=replaces_message_id)
            self.queued_user_messages(conversation_id)
            return count
        owned = [*self.queued_user_messages(conversation_id), *self._durable_turn_inputs.get(conversation_id, []),
            *([self._inflight_user_messages[conversation_id]] if conversation_id in self._inflight_user_messages else [])]
        if any(item.data.get("assistant_message_id") == command.data["assistant_message_id"]
            or item.data.get("user_message_id") == command.data["user_message_id"] for item in owned):
            raise ValueError("This queued input is already pending or has been claimed")
        validate_admission()
        return self.enqueue_user_message(conversation_id, command)

    def set_user_queue_paused(self, conversation_id: str, stopped_message_id: str) -> None:
        if self._durable_queue is not None:
            self._durable_queue.set_user_queue_paused(conversation_id, stopped_message_id)
        elif stopped_message_id:
            self._paused_user_queues[conversation_id] = stopped_message_id
        else:
            self._paused_user_queues.pop(conversation_id, None)

    def user_queue_paused(self, conversation_id: str) -> bool:
        return bool(self.user_queue_pause_token(conversation_id))

    def user_queue_pause_token(self, conversation_id: str) -> str:
        paused = self._durable_queue.paused_user_queues() if self._durable_queue is not None else self._paused_user_queues
        return paused.get(conversation_id, "")

    def dequeue_user_message(self, conversation_id: str) -> Any | None:
        if self._durable_queue is not None:
            local_commands = list(self._user_message_queues.get(conversation_id) or ())
            claimed = self._durable_queue.claim_user_message(conversation_id)
            try:
                remaining = self._durable_queue.pending_user_messages(conversation_id)
                command = next(
                    (candidate for candidate in local_commands if claimed is not None and self._durable_queue.same_pending_payload(candidate, claimed)),
                    claimed,
                )
                remaining = [
                    next(
                        (candidate for candidate in local_commands if self._durable_queue.same_pending_payload(candidate, persisted)),
                        persisted,
                    )
                    for persisted in remaining
                ]
            except BaseException:
                if claimed is not None:
                    self._durable_queue.settle_user_message(conversation_id, claimed, succeeded=False)
                raise
            if remaining:
                self._user_message_queues[conversation_id] = deque(remaining)
            else:
                self._user_message_queues.pop(conversation_id, None)
            if command is None:
                return None
            self._inflight_user_messages[conversation_id] = command
            return command
        queue = self._user_message_queues.get(conversation_id)
        if not queue:
            return None
        index = 0
        if pause_token := self.user_queue_pause_token(conversation_id):
            index = next((i for i, item in enumerate(queue) if item.data.get("_queue_explicit_send") == pause_token), -1)
            if index < 0:
                return None
        command = queue[index]
        del queue[index]
        self._inflight_user_messages[conversation_id] = command
        if not queue:
            self._user_message_queues.pop(conversation_id, None)
        self._persist_user_queues()
        return command

    def finish_user_message_dispatch(self, conversation_id: str, command: Any, *, succeeded: bool) -> None:
        inflight = self._inflight_user_messages.get(conversation_id)
        if inflight is not command:
            return
        if self._durable_queue is not None:
            if not isinstance(command, UserCommand):
                return
            local_commands = list(self._user_message_queues.get(conversation_id) or ())
            if not self._durable_queue.settle_user_message(
                conversation_id,
                command,
                succeeded=succeeded,
            ):
                return
            self._inflight_user_messages.pop(conversation_id, None)
            remaining = self._durable_queue.pending_user_messages(conversation_id)
            remaining = [
                next(
                    (candidate for candidate in local_commands if self._durable_queue.same_pending_payload(candidate, persisted)),
                    persisted,
                )
                for persisted in remaining
            ]
            if remaining:
                self._user_message_queues[conversation_id] = deque(remaining)
            else:
                self._user_message_queues.pop(conversation_id, None)
            return
        self._inflight_user_messages.pop(conversation_id, None)
        if not succeeded:
            self._user_message_queues.setdefault(conversation_id, deque()).appendleft(command)
        self._persist_user_queues()

    def remove_queued_user_message(self, conversation_id: str, message_id: str, *,
                                   user_message_id: str = "", preserve_attachments: bool = False) -> Any | None:
        if self._durable_queue is not None:
            removed = self._durable_queue.remove_queued_user_message(conversation_id, message_id,
                user_message_id=user_message_id, preserve_attachments=preserve_attachments)
            self.queued_user_messages(conversation_id)
            return removed
        queue = self.queued_user_messages(conversation_id)
        for index, command in enumerate(queue):
            if command.data.get("assistant_message_id") == message_id and (
                not user_message_id or command.data.get("user_message_id") == user_message_id
            ):
                self.replace_user_message_queue(conversation_id, queue[:index] + queue[index + 1:])
                return command
        return None

    def pop_queued_user_message(self, conversation_id: str, message_id: str, *, expected_turn_id: str = "",
                                expected_command: UserCommand | None = None) -> Any | None:
        """Remove and return one queued prompt without disturbing FIFO order."""
        if self._durable_queue is not None:
            local_queue = list(self._user_message_queues.get(conversation_id, ()))
            local_inputs = list(self._durable_turn_inputs.get(conversation_id, ()))
            result = self._durable_queue.promote_queued_user_message(
                conversation_id, message_id, expected_turn_id=expected_turn_id, expected_command=expected_command,
            )
            if result is None:
                self.queued_user_messages(conversation_id)
                return None
            original, promoted, remaining, turn_inputs = result
            selected = next((item for item in local_queue
                             if self._durable_queue.same_pending_payload(item, original)), promoted)
            if expected_turn_id:
                selected.data["expected_turn_id"] = expected_turn_id
            self._user_message_queues[conversation_id] = deque(
                next((item for item in local_queue if self._durable_queue.same_pending_payload(item, stored)), stored)
                for stored in remaining
            )
            if not self._user_message_queues[conversation_id]:
                self._user_message_queues.pop(conversation_id)
            self._durable_turn_inputs[conversation_id] = [
                next((item for item in local_inputs if self._durable_queue.same_pending_payload(item, stored)), stored)
                for stored in turn_inputs[:-1]
            ] + [selected]
            return selected
        queue = self.queued_user_messages(conversation_id)
        if not queue:
            return None
        commands = list(queue)
        index = next(
            (
                item_index
                for item_index, command in enumerate(commands)
                if str(getattr(command, "data", {}).get("assistant_message_id") or "").strip() == message_id
            ),
            -1,
        )
        if index < 0:
            return None
        if expected_command is not None and commands[index] is not expected_command:
            return None
        command = commands.pop(index)
        if expected_turn_id:
            command.data["expected_turn_id"] = expected_turn_id
        queues = dict(self._user_message_queues)
        if commands:
            queues[conversation_id] = deque(commands)
        else:
            queues.pop(conversation_id, None)
        turn_inputs = {
            **self._durable_turn_inputs,
            conversation_id: [*self._durable_turn_inputs.get(conversation_id, ()), command],
        }
        self._persist_user_queues(queues=queues, turn_inputs=turn_inputs)
        return command

    def queued_user_messages(self, conversation_id: str) -> list[Any]:
        if self._durable_queue is not None:
            self._migrate_legacy_user_queues()
            local = list(self._user_message_queues.get(conversation_id) or ())
            pending = self._durable_queue.pending_user_messages(conversation_id)
            commands = [
                next((command for command in local if self._durable_queue.same_pending_payload(command, persisted)), persisted)
                for persisted in pending
            ]
            if commands:
                self._user_message_queues[conversation_id] = deque(commands)
            else:
                self._user_message_queues.pop(conversation_id, None)
        return list(self._user_message_queues.get(conversation_id) or ())

    def queued_user_message_snapshot(self, conversation_id: str = "") -> list[dict[str, Any]]:
        """Return replay-safe metadata for queued follow-ups without internals."""
        target = str(conversation_id or "").strip()
        result: list[dict[str, Any]] = []
        if self._durable_queue is not None:
            self._migrate_legacy_user_queues()
        queues = self._durable_queue.pending_user_message_snapshot() if self._durable_queue is not None else self._user_message_queues
        paused = self._durable_queue.paused_user_queues() if self._durable_queue is not None else self._paused_user_queues
        for cid, commands in queues.items():
            if target and cid != target:
                continue
            for position, command in enumerate(commands, 1):
                data = dict(getattr(command, "data", {}) or {})
                result.append({
                    "conversation_id": cid,
                    "message_id": str(data.get("assistant_message_id") or ""),
                    "user_message_id": str(data.get("user_message_id") or ""),
                    **project_public_user_input({**data,
                        "content": command.public_content if isinstance(command, (ScheduledInputCommand, RealtimeDelegationCommand)) else str(data.get("content") or ""),
                        "attachments": [dict(item) for item in data.get("attachments", [])],
                    }),
                    "position": position,
                    "paused": cid in paused and data.get("_queue_explicit_send") != paused[cid],
                })
        return result

    def replace_user_message_queue(self, conversation_id: str, commands: list[Any]) -> None:
        queues = dict(self._user_message_queues)
        if commands:
            queues[conversation_id] = deque(commands)
        else:
            queues.pop(conversation_id, None)
        self._persist_user_queues(queues=queues)

    def update_queued_user_message(self, conversation_id: str, message_id: str, payload: dict[str, Any]) -> Any | None:
        if self._durable_queue is not None:
            command = self._durable_queue.update_queued_user_message(conversation_id, message_id, payload)
            self.queued_user_messages(conversation_id)
            return command
        from dataclasses import replace
        from backend.ws.utils import USER_INPUT_METADATA_KEYS

        queue = self.queued_user_messages(conversation_id)
        index = next((index for index, command in enumerate(queue)
            if command.data.get("assistant_message_id") == message_id), -1)
        if index < 0:
            return None
        data = dict(queue[index].data)
        for key in (*USER_INPUT_METADATA_KEYS, "attachments", "skills", "plugins", "passive_context",
                    "untrusted_app_message", "mcp_app_model_context_attachments", "_app_turn_input"):
            data.pop(key, None)
        data.update(payload)
        data["_submitted_content"] = payload["content"]
        queue[index] = replace(queue[index], data=data)
        self.replace_user_message_queue(conversation_id, queue)
        return queue[index]

    def reorder_queued_user_messages(self, conversation_id: str, message_ids: list[str]) -> list[Any]:
        if self._durable_queue is not None:
            self._durable_queue.reorder_queued_user_messages(conversation_id, message_ids)
            return self.queued_user_messages(conversation_id)
        queue = self.queued_user_messages(conversation_id)
        if sorted(message_ids) != sorted(command.data["assistant_message_id"] for command in queue):
            raise ValueError("queue reorder must include every queued submission exactly once")
        by_id = {command.data["assistant_message_id"]: command for command in queue}
        ordered = [by_id[message_id] for message_id in message_ids]
        self.replace_user_message_queue(conversation_id, ordered)
        return ordered

    def _without_durable_turn_input(self, conversation_id: str, command: Any) -> tuple[dict[str, list[Any]], bool]:
        turn_inputs = dict(self._durable_turn_inputs)
        pending = list(turn_inputs.get(conversation_id, ()))
        if not pending:
            return turn_inputs, False
        index = next(
            (item_index for item_index, item in enumerate(pending) if item is command),
            -1,
        )
        if index < 0:
            message_id = str(
                getattr(command, "data", {}).get("assistant_message_id") or ""
            ).strip()
            index = next(
                (
                    item_index
                    for item_index, item in enumerate(pending)
                    if message_id
                    and str(
                        getattr(item, "data", {}).get("assistant_message_id") or ""
                    ).strip()
                    == message_id
                ),
                -1,
            )
        if index < 0:
            return turn_inputs, False
        pending.pop(index)
        if pending:
            turn_inputs[conversation_id] = pending
        else:
            turn_inputs.pop(conversation_id, None)
        return turn_inputs, True

    def acknowledge_turn_input(self, conversation_id: str, command: Any) -> bool:
        """Acknowledge one promoted steer after it entered model context."""
        turn_inputs, removed = self._without_durable_turn_input(conversation_id, command)
        if not removed:
            return False
        self._persist_user_queues(turn_inputs=turn_inputs)
        return True

    def turn_input_queue(self, conversation_id: str) -> TurnInputQueue:
        self.watch_conversation_notifications(conversation_id)
        queue = self._turn_input_queues.get(conversation_id)
        if queue is None or queue.sealed:
            queue = TurnInputQueue()
            self._turn_input_queues[conversation_id] = queue
        return queue

    def steer_target_rejection(self, conversation_id: str, expected_turn_id: str) -> dict[str, Any] | None:
        stream = self._session._conversation_streams.get(conversation_id) or {}
        active_turn_id = str(stream.get("turn_id") or "").strip()
        queue = self._turn_input_queues.get(conversation_id)
        context = self._run_contexts.get(conversation_id)
        reason = ""
        if not expected_turn_id:
            reason = "steer_target_required"
        elif (self.running_task_for(conversation_id) is None or not active_turn_id
                or stream.get("terminal_fenced") or queue is None or queue.sealed or not queue.turn_id
                or context is not None and context.turn_terminal_receipt is not None and context.turn_terminal_receipt.done()):
            reason = "steer_target_unavailable"
        elif expected_turn_id != active_turn_id or expected_turn_id != queue.turn_id:
            reason = "steer_target_mismatch"
        elif context is not None and context.turn_kind != "regular":
            reason = "active_turn_not_steerable"
        if reason:
            return {"reason": reason, "error_code": reason, "conversation_id": conversation_id,
                    "expected_turn_id": expected_turn_id, "active_turn_id": active_turn_id,
                    "admitted": False, "queued": False,
                    **({"turn_kind": context.turn_kind} if reason == "active_turn_not_steerable" else {})}
        return None

    def enqueue_turn_steer(
        self,
        conversation_id: str,
        command: Any,
        *,
        expected_turn_id: str,
        target_message_id: str = "",
        queued_message_id: str = "",
        expected_queued_command: Any | None = None,
    ) -> TurnInput | None:
        if self.steer_target_rejection(conversation_id, expected_turn_id) is not None:
            return None
        queue = self._turn_input_queues[conversation_id]
        expected_queued = expected_queued_command if expected_queued_command is not None else command
        return queue.enqueue_command(
            command,
            mode="steer",
            target_message_id=target_message_id,
            expected_turn_id=expected_turn_id,
            before_publish=(lambda _item: self.pop_queued_user_message(conversation_id, queued_message_id,
                expected_turn_id=expected_turn_id, expected_command=expected_queued) is not None) if queued_message_id else None,
        )

    def enqueue_user_message_as_steer(
        self,
        conversation_id: str,
        command: Any,
        *,
        expected_turn_id: str,
        target_message_id: str = "",
    ) -> TurnInput | None:
        """Atomically accept a newly arrived prompt into the active turn.

        The captured turn must still own both the public stream and the
        turn-local queue. Acceptance persists the input before publishing it;
        retrying its client request reuses that durable acceptance.
        """
        if self.steer_target_rejection(conversation_id, expected_turn_id) is not None:
            return None
        queue = self._turn_input_queues[conversation_id]
        command_id = str(command.data.get("client_command_id") or "")
        if command_id:
            for pending in self._durable_turn_inputs.get(conversation_id, ()):
                if (pending.data.get("client_command_id") == command_id
                        and pending.data.get("_client_queue_key") == command.data.get("_client_queue_key")):
                    return TurnInput.from_command(pending, mode="steer", target_message_id=target_message_id)
        return queue.enqueue_command(
            command,
            mode="steer",
            target_message_id=target_message_id,
            expected_turn_id=expected_turn_id,
            before_publish=lambda _item: self._persist_user_queues(
                turn_inputs={
                    **self._durable_turn_inputs,
                    conversation_id: [*self._durable_turn_inputs.get(conversation_id, ()), command],
                },
            ),
        )

    def enqueue_scheduled_input(self, conversation_id: str, command: ScheduledInputCommand, *, expected_turn_id: str) -> TurnInput:
        rejection = self.steer_target_rejection(conversation_id, expected_turn_id)
        if rejection is not None:
            raise ValueError(rejection["reason"])
        conversation = self._session.conversation_repo.get_conversation(conversation_id)
        host = self._session.guardian_host_for_conversation(conversation_id,
            evidence_checkpoint=conversation.context_snapshot.get("guardian_evidence"))
        command.data["_guardian_acceptance_order"] = host.evidence.reserve_order()
        command.data["expected_turn_id"] = expected_turn_id
        item = self.enqueue_user_message_as_steer(conversation_id, command,
            expected_turn_id=expected_turn_id,
            target_message_id=str(self._session._conversation_streams[conversation_id].get("message_id") or ""))
        if item is None:
            rejection = self.steer_target_rejection(conversation_id, expected_turn_id)
            raise ValueError(rejection["reason"] if rejection is not None else "steer_target_unavailable")
        return item

    def pending_turn_input_snapshot(self) -> list[dict[str, Any]]:
        """Return non-destructive turn-local input state for session restore."""
        result: list[dict[str, Any]] = []
        for conversation_id, queue in self._turn_input_queues.items():
            if queue.sealed:
                continue
            for position, item in enumerate(queue.snapshot(), 1):
                result.append({
                    "conversation_id": conversation_id,
                    "mode": item.mode,
                    "message_id": item.message_id,
                    "user_message_id": item.user_message_id,
                    "target_message_id": item.target_message_id,
                    **project_public_user_input({**item.original_command.data,
                        "content": item.original_command.public_content if isinstance(item.original_command, (ScheduledInputCommand, RealtimeDelegationCommand)) else item.content,
                        "attachments": [dict(attachment) for attachment in item.attachments],
                    }),
                    "position": position,
                    "queued_at_ms": item.queued_at_ms,
                })
        return result

    def turn_execution_snapshot(self, conversation_id: str = "") -> list[dict[str, Any]]:
        """Expose phase ownership for restore diagnostics without queue internals."""
        target = str(conversation_id or "").strip()
        snapshots: list[dict[str, Any]] = []
        for current_id, queue in self._turn_input_queues.items():
            if target and current_id != target:
                continue
            snapshot = queue.phase_snapshot()
            snapshots.append({"conversation_id": current_id, **snapshot})
        return snapshots

    def _seal_turn_input_queue(self, conversation_id: str, *, discard_unconsumed: bool = False) -> None:
        queue = self._turn_input_queues.get(conversation_id)
        unconsumed = [item.original_command for item in queue.snapshot()] if queue is not None else []
        durable_pending = self._durable_turn_inputs.get(conversation_id, [])
        discarded: list[Any] = []
        if discard_unconsumed:
            discarded = list(durable_pending)
            discarded.extend(
                command
                for command in unconsumed
                if not any(command is pending for pending in durable_pending)
            )
            if conversation_id in self._durable_turn_inputs and not getattr(self, "_durable_queue_closed", False):
                turn_inputs = dict(self._durable_turn_inputs)
                turn_inputs.pop(conversation_id, None)
                self._persist_user_queues(queues=dict(self._user_message_queues), turn_inputs=turn_inputs)
        else:
            restored = list(durable_pending)
            restored.extend(
                command
                for command in unconsumed
                if not any(command is pending for pending in durable_pending)
            )
            if restored and not getattr(self, "_durable_queue_closed", False):
                existing = self.queued_user_messages(conversation_id)
                turn_inputs = dict(self._durable_turn_inputs)
                turn_inputs.pop(conversation_id, None)
                self._persist_user_queues(
                    queues={**self._user_message_queues, conversation_id: deque([*restored, *existing])},
                    turn_inputs=turn_inputs,
                )
        self._turn_input_queues.pop(conversation_id, None)
        if queue is not None:
            queue.seal_and_drain_commands()
        if discarded:
            self._schedule_discarded_turn_input_notices(conversation_id, discarded, reason="user_regenerated")

    def _schedule_discarded_turn_input_notices(
        self,
        conversation_id: str,
        commands: list[Any],
        *,
        reason: str,
    ) -> None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return

        async def _notify() -> None:
            for index, cmd in enumerate(commands):
                cmd_data = cmd.data if isinstance(getattr(cmd, "data", None), dict) else {}
                client_cmd_id = str(
                    getattr(cmd, "client_command_id", "") or cmd_data.get("client_command_id") or ""
                ).strip()
                user_msg_id = str(cmd_data.get("user_message_id") or "").strip()
                msg_id = str(
                    cmd_data.get("assistant_message_id")
                    or user_msg_id
                    or client_cmd_id
                    or f"discarded:{index}"
                ).strip()
                try:
                    await self._session.send_event(
                        AgentEvent.user_message_queue_updated(
                            status="cancelled",
                            conversation_id=conversation_id,
                            message_id=msg_id,
                            user_message_id=user_msg_id,
                            reason=reason,
                        )
                    )
                except Exception:
                    logger.debug("Failed to notify cancelled steer queue event for %s", conversation_id, exc_info=True)
                dispatcher = getattr(self._session, "command_dispatcher", None)
                emit_cancelled = getattr(dispatcher, "emit_cancelled_user_message", None)
                if client_cmd_id and callable(emit_cancelled):
                    try:
                        await emit_cancelled(cmd)
                    except Exception:
                        logger.debug("Failed to emit cancelled steer command receipt for %s", conversation_id, exc_info=True)

        task = loop.create_task(_notify())
        cleanup_tasks = getattr(self._session, "cleanup_tasks", None)
        if isinstance(cleanup_tasks, set):
            cleanup_tasks.add(task)
            task.add_done_callback(cleanup_tasks.discard)

    def promote_queued_user_message(self, conversation_id: str, message_id: str) -> list[Any] | None:
        """Move one queued prompt to the front and return the new queue order."""
        queue = self.queued_user_messages(conversation_id)
        if not queue:
            return None
        commands = list(queue)
        index = next(
            (
                item_index
                for item_index, command in enumerate(commands)
                if str(getattr(command, "data", {}).get("assistant_message_id") or "").strip() == message_id
            ),
            -1,
        )
        if index < 0:
            return None
        command = commands.pop(index)
        commands.insert(0, command)
        self._persist_user_queues(queues={**self._user_message_queues, conversation_id: deque(commands)})
        return commands

    def clear_user_message_queue(self, conversation_id: str, *, preserve_turn_input_queue: bool = False) -> None:
        self.queued_user_messages(conversation_id)
        queues = dict(self._user_message_queues)
        queues.pop(conversation_id, None)
        inflight = dict(self._inflight_user_messages)
        inflight.pop(conversation_id, None)
        turn_inputs = dict(self._durable_turn_inputs)
        turn_inputs.pop(conversation_id, None)
        self._persist_user_queues(queues=queues, inflight=inflight, turn_inputs=turn_inputs)
        self.set_user_queue_paused(conversation_id, "")
        self._queue_dispatching.discard(conversation_id)
        self._queue_steering.discard(conversation_id)
        if not preserve_turn_input_queue:
            queue = self._turn_input_queues.pop(conversation_id, None)
            if queue is not None:
                queue.seal_and_drain_commands()

    def forget_conversation(self, conversation_id: str) -> None:
        """Drop all stopped runtime bookkeeping for a deleted conversation."""
        owner = str(conversation_id or "").strip()
        if not owner:
            return
        self.clear_user_message_queue(owner)
        if self._durable_queue is not None:
            self._durable_queue.forget_retained_uploads(owner)
        self._delivery_complete = {
            key for key in self._delivery_complete if key[0] != owner
        }
        self._last_delivery_complete.pop(owner, None)
        self._terminal_statuses.pop(owner, None)
        self.run_tasks.pop(owner, None)
        self._run_contexts.pop(owner, None)
        self.run_task_ids.pop(owner, None)
        self.cancel_events.pop(owner, None)
        run_id = self._queue_owned_runs.pop(owner, None)
        release = self._queue_owned_run_releases.pop(run_id, None) if run_id else None
        if release is not None and not release.done():
            release.set_result(False)
        self._watched_notification_conversations.discard(owner)
        self._notification_request_generation.pop(owner, None)
        self._notification_attempt_generation.pop(owner, None)
        self._notification_run_task_ids.pop(owner, None)
        release_parent_notification_wake(
            owner,
            self._notification_wake_owner_token,
        )
        wake_task = self._notification_wake_tasks.pop(owner, None)
        if wake_task is not None and not wake_task.done():
            wake_task.cancel()

    def clear_all_user_message_queues(self) -> None:
        self._persist_user_queues(queues={}, inflight={}, turn_inputs={})
        self._queue_dispatching.clear()
        self._queue_steering.clear()
        for queue in self._turn_input_queues.values():
            queue.seal_and_drain_commands()
        self._turn_input_queues.clear()

    def begin_queue_steering(self, conversation_id: str) -> bool:
        """Pause automatic dequeue while one queued prompt is being promoted."""
        if not conversation_id or conversation_id in self._queue_steering:
            return False
        self._queue_steering.add(conversation_id)
        return True

    def finish_queue_steering(self, conversation_id: str) -> None:
        self._queue_steering.discard(conversation_id)

    def is_queue_steering(self, conversation_id: str) -> bool:
        return conversation_id in self._queue_steering

    def is_queue_dispatching(self, conversation_id: str) -> bool:
        return conversation_id in self._queue_dispatching

    def has_inflight_user_message(self, conversation_id: str) -> bool:
        return conversation_id in self._inflight_user_messages

    def mark_queue_owned_run(self, conversation_id: str, task_id: str) -> None:
        owner = str(conversation_id or "").strip()
        run_id = str(task_id or "").strip()
        if not owner or not run_id:
            raise ValueError("queue-owned runs require conversation_id and task_id")
        existing = self._queue_owned_runs.get(owner)
        if existing and existing != run_id:
            raise RuntimeError(
                f"Conversation {owner} already has queue-owned run {existing}"
            )
        if existing == run_id:
            return
        self._queue_owned_runs[owner] = run_id
        self._queue_owned_run_releases[run_id] = (
            asyncio.get_running_loop().create_future()
        )

    def is_queue_owned_run(self, task_id: str) -> bool:
        return str(task_id or "").strip() in self._queue_owned_run_releases

    def finish_queue_owned_run(self, task_id: str, *, succeeded: bool) -> None:
        run_id = str(task_id or "").strip()
        release = self._queue_owned_run_releases.get(run_id)
        if release is None:
            return
        if not release.done():
            release.set_result(bool(succeeded))

    async def wait_for_queue_owned_run(self, conversation_id: str, *, resume_on_abandon: bool = False) -> bool:
        owner = str(conversation_id or "").strip()
        run_id = self._queue_owned_runs.get(owner)
        if not run_id:
            return True
        release = self._queue_owned_run_releases.get(run_id)
        if release is None:
            raise RuntimeError(
                f"Queue-owned run {run_id} has no release signal"
            )
        def release_owner() -> None:
            if self._queue_owned_runs.get(owner) == run_id:
                self._queue_owned_runs.pop(owner, None)
            if self._queue_owned_run_releases.get(run_id) is release:
                self._queue_owned_run_releases.pop(run_id, None)

        try:
            succeeded = await asyncio.shield(release)
        except asyncio.CancelledError:
            def settle_abandoned(completed: asyncio.Future[bool]) -> None:
                release_owner()
                if resume_on_abandon and not completed.cancelled() and completed.result():
                    self._session.schedule_next_queued_user_message(owner)

            release.add_done_callback(settle_abandoned)
            raise
        release_owner()
        return bool(succeeded)

    def begin_queue_dispatch(self, conversation_id: str) -> bool:
        if conversation_id in self._queue_dispatching or conversation_query_guards().has_transition(conversation_id):
            return False
        self._queue_dispatching.add(conversation_id)
        return True

    def finish_queue_dispatch(self, conversation_id: str) -> None:
        self._queue_dispatching.discard(conversation_id)

    @property
    def run_tasks(self) -> dict[str, asyncio.Task[Any]]:
        return self._run_tasks

    @property
    def run_task_ids(self) -> dict[str, str]:
        return self._run_task_ids

    @property
    def cancel_events(self) -> dict[str, asyncio.Event]:
        return self._cancel_events

    @property
    def active_run_task(self) -> asyncio.Task[Any] | None:
        return self._active_run_task

    @property
    def active_task_id(self) -> str | None:
        return self._active_task_id

    @property
    def active_run_cancel_event(self) -> asyncio.Event | None:
        return self._active_run_cancel_event

    def has_active_run(self) -> bool:
        return bool(self.run_tasks) or any(
            self.has_pending_lifecycle_cleanup(conversation_id)
            for conversation_id in self._lifecycle_cleanup_tasks
        )

    def has_pending_lifecycle_cleanup(self, conversation_id: str) -> bool:
        return any(
            not task.done()
            for task in self._lifecycle_cleanup_tasks.get(conversation_id, ())
        )

    def running_task_for(self, conversation_id: str) -> asyncio.Task[Any] | None:
        if self.is_delivery_complete(conversation_id) and not self.queued_user_messages(
            conversation_id
        ):
            return None
        task = self.run_tasks.get(conversation_id)
        # Registration, not Task.done(), owns the conversation until cleanup.
        # This keeps a just-cancelled run from letting a new message jump ahead
        # of follow-ups that are already queued.
        return task

    def register(
        self,
        *,
        conversation_id: str,
        task: asyncio.Task[Any],
        task_id: str,
        cancel_event: asyncio.Event,
        active_conversation_id: str | None,
        run_context: RunContext | None = None,
    ) -> None:
        if conversation_id:
            # One conversation owns at most one live run. Overwriting the three
            # handles while the previous task is unfinished orphaned it: cancel()
            # and _cancel_run_tree resolve a conversation through these dicts
            # only, so Stop and interrupt could no longer reach the first run
            # while both loops streamed into the same conversation. The busy /
            # queue check upstream does not cover every entrypoint (slash
            # dispatch runs before it), so the ownership boundary refuses here.
            previous = self.run_tasks.get(conversation_id)
            if previous is not None and previous is not task and not previous.done():
                raise RuntimeError(
                    "This conversation already has a live agent run "
                    f"({self.run_task_ids.get(conversation_id) or 'unknown'}); "
                    "queue the message or cancel the active run first."
                )
            self.watch_conversation_notifications(conversation_id)
            # A new concrete run starts a fresh delivery fence. Retain the
            # previous marker after cleanup for reconnect diagnostics, but do
            # not let it satisfy this conversation's new run.
            self._delivery_complete.discard((conversation_id, ""))
            self._delivery_complete.discard((conversation_id, task_id))
            if self._last_delivery_complete.get(conversation_id) == "":
                self._last_delivery_complete.pop(conversation_id)
            self.run_tasks[conversation_id] = task
            if run_context is not None:
                self._run_contexts[conversation_id] = run_context
            else:
                self._run_contexts.pop(conversation_id, None)
            self.run_task_ids[conversation_id] = task_id
            self.cancel_events[conversation_id] = cancel_event
        if conversation_id == active_conversation_id:
            self._active_run_task = task
            self._active_task_id = task_id
            self._active_run_cancel_event = cancel_event
        self._session.session_lifecycle.schedule_task_runtime_update()

    def context_for(self, conversation_id: str) -> RunContext | None:
        return self._run_contexts.get(conversation_id)

    def active_run_contexts(self) -> tuple[tuple[str, RunContext], ...]:
        """Snapshot live run contexts owned by this session."""
        return tuple(self._run_contexts.items())

    def lifecycle_cleanup_tasks_for(self, conversation_id: str) -> set[asyncio.Task[Any]]:
        """Share callback ownership across per-turn AgentSession instances."""

        return self._lifecycle_cleanup_tasks.setdefault(conversation_id, set())

    def retain_background_model_task(self, conversation_id, task):
        tasks = self._background_model_tasks.setdefault(conversation_id, set())
        tasks.add(task)
        task.add_done_callback(tasks.discard)

    async def close_background_models(self, conversation_id=None):
        groups = (self._background_model_tasks.get(conversation_id, set()),) if conversation_id is not None else tuple(self._background_model_tasks.values())
        pending = {task for tasks in groups for task in tasks if not task.done()}
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

    def lifecycle_release_fence(
        self,
        conversation_id: str,
        *,
        after: asyncio.Task[Any] | None = None,
    ) -> asyncio.Task[None] | None:
        cleanup = self.lifecycle_cleanup_tasks_for(conversation_id)
        background = self._background_model_tasks.setdefault(conversation_id, set())
        def borrowers():
            return {task for task in cleanup | background if not task.done()}

        if (after is None or after.done()) and not borrowers():
            return None

        async def wait_for_release() -> None:
            # asyncio.wait never cancels a borrowed callback. Cancelling the
            # session teardown cannot turn an unfinished callback into a
            # released generation or allow a second conversation writer.
            pending = {after} if after is not None and not after.done() else set()
            while pending:
                try:
                    await asyncio.wait(pending)
                except asyncio.CancelledError:
                    continue
                pending = {task for task in pending if not task.done()}
            while pending := borrowers():
                try:
                    await asyncio.wait(pending)
                except asyncio.CancelledError:
                    continue

        fence = asyncio.create_task(
            wait_for_release(), name=f"lifecycle-release:{conversation_id}"
        )
        retain_cleanup_task(fence, self._lifecycle_release_tasks)
        return fence

    def release_query_claim(self, claim: ConversationQueryClaim) -> None:
        def resume_owned_queue() -> None:
            self._session.schedule_next_queued_user_message(claim.conversation_id)
            self._session.session_lifecycle.schedule_task_runtime_update()

        conversation_query_guards().end_after_cleanup(
            claim,
            tasks=self.lifecycle_cleanup_tasks_for(claim.conversation_id),
            waiters=self._lifecycle_release_tasks,
            on_released=(
                resume_owned_queue
                if self.has_pending_lifecycle_cleanup(claim.conversation_id)
                else None
            ),
        )

    def watch_conversation_notifications(self, conversation_id: str) -> None:
        """Bind one conversation to this session's mailbox wake subscriber."""

        owner = str(conversation_id or "").strip()
        if not owner or self._notification_wakes_closed:
            return
        if self._notification_loop is None:
            try:
                self._notification_loop = asyncio.get_running_loop()
            except RuntimeError:
                pass
        is_new = owner not in self._watched_notification_conversations
        self._watched_notification_conversations.add(owner)
        if is_new:
            # A durable item may predate this process/session, so first bind is
            # also a replay recheck rather than waiting for a fresh enqueue.
            self.request_parent_notification_wake(owner)

    def notification_tasks_for(self, conversation_id: str) -> set[asyncio.Task[Any]]:
        task = self._notification_wake_tasks.get(conversation_id)
        return {task} if task is not None and not task.done() else set()

    async def unwatch_conversation_notifications(self, conversation_id: str) -> None:
        """Unload one core listener without discarding its durable user queue."""
        self._watched_notification_conversations.discard(conversation_id)
        self._notification_request_generation.pop(conversation_id, None)
        self._notification_attempt_generation.pop(conversation_id, None)
        self._notification_run_task_ids.pop(conversation_id, None)
        release_parent_notification_wake(conversation_id, self._notification_wake_owner_token)
        task = self._notification_wake_tasks.pop(conversation_id, None)
        if task is not None and not task.done():
            await cancel_and_drain_receipt(
                [task], timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label=f"notification listener for {conversation_id}",
                owner=self._retired_notification_wake_tasks,
            )

    def recheck_watched_parent_notifications(self) -> None:
        """Recheck durable state after reconnect without trusting old signals."""

        for conversation_id in tuple(self._watched_notification_conversations):
            self.request_parent_notification_wake(conversation_id)

    def request_parent_notification_wake(self, conversation_id: str) -> None:
        owner = str(conversation_id or "").strip()
        loop = self._notification_loop
        if (
            not owner
            or owner not in self._watched_notification_conversations
            or self._notification_wakes_closed
            or loop is None
            or loop.is_closed()
        ):
            return
        try:
            running_loop = asyncio.get_running_loop()
        except RuntimeError:
            running_loop = None
        if running_loop is loop:
            self._request_parent_notification_wake_on_loop(owner)
        else:
            loop.call_soon_threadsafe(
                self._request_parent_notification_wake_on_loop,
                owner,
            )

    def recheck_parent_notification_wake(self, conversation_id: str) -> None:
        """Retry a previously signalled wake after a busy/user-queue fence."""

        owner = str(conversation_id or "").strip()
        loop = self._notification_loop
        if (
            not owner
            or owner not in self._watched_notification_conversations
            or self._notification_wakes_closed
            or loop is None
            or loop.is_closed()
        ):
            return
        try:
            running_loop = asyncio.get_running_loop()
        except RuntimeError:
            running_loop = None
        if running_loop is loop:
            self._schedule_parent_notification_wake(owner)
        else:
            loop.call_soon_threadsafe(
                self._schedule_parent_notification_wake,
                owner,
            )

    def _on_parent_notification_enqueued(
        self,
        notification: ParentNotification,
    ) -> None:
        # Enqueue can complete in a background hook/subagent thread.  Never
        # mutate asyncio/session state from that producer; hand the durable
        # signal back to the WebSocket session's event loop.
        if not notification.starts_turn:
            if (notification.kind not in {"mailbox_wake", "subagent_completed"}
                    or not self._automatic_agent_message_wake_allowed(notification.conversation_id)):
                return
        conversation_id = str(notification.conversation_id or "").strip()
        if self._notification_owned_by_other_live_session(
            str(notification.session_id or "").strip()
        ):
            return
        self.request_parent_notification_wake(conversation_id)

    def _notification_owned_by_other_live_session(
        self,
        notification_session_id: str,
    ) -> bool:
        owner_session_id = str(notification_session_id or "").strip()
        current_session_id = str(self._session.session_id or "").strip()
        if not owner_session_id or owner_session_id == current_session_id:
            return False
        ws_manager = self._session.ws_manager
        if ws_manager is None:
            return False
        owner_session = ws_manager.execution_host_for_session(owner_session_id)
        return bool(
            owner_session is not None
            and owner_session is not self._session
            and not owner_session.run_manager._notification_wakes_closed
        )

    def _request_parent_notification_wake_on_loop(
        self,
        conversation_id: str,
    ) -> None:
        if (
            self._notification_wakes_closed
            or conversation_id not in self._watched_notification_conversations
        ):
            return
        self._notification_request_generation[conversation_id] = (
            self._notification_request_generation.get(conversation_id, 0) + 1
        )
        self._schedule_parent_notification_wake(conversation_id)

    def _schedule_parent_notification_wake(self, conversation_id: str) -> None:
        if self._notification_wakes_closed:
            return
        requested = self._notification_request_generation.get(conversation_id, 0)
        attempted = self._notification_attempt_generation.get(conversation_id, 0)
        if requested <= attempted:
            return
        existing = self._notification_wake_tasks.get(conversation_id)
        if existing is not None and not existing.done():
            return
        scheduled_generation = requested
        task = asyncio.create_task(
            self._dispatch_parent_notification_wake(conversation_id),
            name=f"parent-notification-wake:{conversation_id}",
        )
        self._notification_wake_tasks[conversation_id] = task

        def _discard(completed: asyncio.Task[None]) -> None:
            if self._notification_wake_tasks.get(conversation_id) is completed:
                self._notification_wake_tasks.pop(conversation_id, None)
            try:
                if not completed.cancelled():
                    try:
                        completed.result()
                    except Exception:
                        logger.exception(
                            "Parent notification wake failed for conversation %s",
                            conversation_id,
                        )
                    if self._notification_request_generation.get(conversation_id, 0) > scheduled_generation:
                        self._schedule_parent_notification_wake(conversation_id)
            finally:
                ws_manager = getattr(self._session, "ws_manager", None)
                if ws_manager is not None:
                    ws_manager.note_execution_activity(conversation_id)

        task.add_done_callback(_discard)

    def _filter_replayable_parent_notifications(
        self,
        notifications: list[Any],
    ) -> bool:
        automatic_wakes: dict[str, bool] = {}

        def may_start(item: ParentNotification) -> bool:
            if item.starts_turn:
                return True
            if item.kind not in {"mailbox_wake", "subagent_completed"}:
                return False
            owner = str(item.conversation_id or "")
            if owner not in automatic_wakes:
                automatic_wakes[owner] = self._automatic_agent_message_wake_allowed(owner)
            return automatic_wakes[owner]

        return any(
            str(item.status or "pending") in {"pending", "delivered", "failed"}
            and not self._notification_owned_by_other_live_session(
                str(item.session_id or "")
            )
            and may_start(item)
            for item in notifications
        )

    def _automatic_agent_message_wake_allowed(self, conversation_id: str) -> bool:
        # Queue-only mail follows the current thread's control state. Explicit
        # follow-ups retain starts_turn and may run in Plan mode or after stop.
        if conversation_id in self._session.turn_wait_state.interrupted_conversation_ids:
            return False
        if not getattr(self._session, "_interrupted_conversation_ids", None) and getattr(self._session, "_interrupted", False):
            return False
        repo = getattr(self._session, "conversation_repo", None)
        lookup = getattr(repo, "get_conversation_summary", None) or getattr(repo, "get_conversation", None)
        conversation = lookup(conversation_id) if callable(lookup) else None
        if (conversation is None or getattr(conversation, "archived", False)
                or getattr(conversation, "conversation_type", "main") != "main"
                or getattr(conversation, "agent_mode", "build") == "plan"):
            return False
        from backend.config import load_config

        config = load_config(
            cwd=self._session.session_lifecycle.workspace_root_for_conversation(conversation),
            resolve_credentials=False,
        )
        return config.feature_flags.enabled("wake_on_agent_messages", False)

    def _has_replayable_parent_notification(self, conversation_id: str) -> bool:
        try:
            notifications = load_parent_outbox(
                conversation_id=conversation_id,
            ).replayable()
        except Exception:
            logger.exception(
                "Failed to inspect parent notifications for conversation %s",
                conversation_id,
            )
            return False
        return self._filter_replayable_parent_notifications(notifications)

    async def _has_replayable_parent_notification_async(
        self,
        conversation_id: str,
    ) -> bool:
        try:
            notifications = await load_parent_outbox(
                conversation_id=conversation_id,
            ).replayable_async()
        except Exception:
            logger.exception(
                "Failed to inspect parent notifications for conversation %s",
                conversation_id,
            )
            return False
        return self._filter_replayable_parent_notifications(notifications)

    async def _dispatch_parent_notification_wake(
        self,
        conversation_id: str,
    ) -> None:
        # Already-enqueued human input takes priority over a later mailbox wake.
        await asyncio.sleep(0)
        lifecycle_lock = self._session.conversation_lifecycle_lock()
        async with lifecycle_lock:
            requested = self._notification_request_generation.get(
                conversation_id,
                0,
            )
            attempted = self._notification_attempt_generation.get(
                conversation_id,
                0,
            )
            if (
                self._notification_wakes_closed
                or requested <= attempted
                or conversation_id not in self._watched_notification_conversations
                or not self._session.session_lifecycle.recovered_input_workspace_ready(conversation_id)
            ):
                return
            # Registration is the ownership fence until cleanup.  Do not use
            # Task.done(): the completed task may still be committing DONE,
            # transcript and turn-input state.
            if (
                conversation_id in self.run_tasks
                or conversation_id in self._queue_dispatching
                or conversation_id in self._queue_steering
                or bool(self.queued_user_messages(conversation_id))
                or conversation_id in self._inflight_user_messages
                or conversation_query_guards().has_transition(conversation_id)
                or self.has_pending_lifecycle_cleanup(conversation_id)
            ):
                return

            if not await self._has_replayable_parent_notification_async(conversation_id):
                self._notification_attempt_generation[conversation_id] = requested
                return
            if not claim_parent_notification_wake(
                conversation_id,
                self._notification_wake_owner_token,
            ):
                # Another live session has the QueryGuard-style reservation.
                # Its run or cleanup owns the next recheck.
                self._notification_attempt_generation[conversation_id] = requested
                return
            conversation_repo = getattr(self._session, "conversation_repo", None)
            get_conversation = getattr(conversation_repo, "get_conversation", None)
            conversation = (
                get_conversation(conversation_id)
                if callable(get_conversation)
                else None
            )
            if (
                conversation is None
                or bool(getattr(conversation, "archived", False))
                or str(getattr(conversation, "conversation_type", "main"))
                != "main"
            ):
                self._notification_attempt_generation[conversation_id] = requested
                release_parent_notification_wake(
                    conversation_id,
                    self._notification_wake_owner_token,
                )
                return
            try:
                from backend.services.workspace_service import conversation_execution_path

                if (conversation_execution_path(conversation).startswith("file:")
                        and not await self._session.command_dispatcher._validate_executor_input_workspace(
                            UserCommand("user_message", {"conversation_id": conversation_id}), already_locked=True,
                        )):
                    release_parent_notification_wake(conversation_id, self._notification_wake_owner_token)
                    return
                # Workspace admission may await a remote check. Revalidate
                # controls and durable mail before starting, without consuming it.
                if not await self._has_replayable_parent_notification_async(conversation_id):
                    self._notification_attempt_generation[conversation_id] = requested
                    release_parent_notification_wake(conversation_id, self._notification_wake_owner_token)
                    return
                task_id = await self._session.start_agent_run(
                    "",
                    attachments=[],
                    conversation_id=conversation_id,
                    metadata={
                        "_parent_notification_only": True,
                        "query_source": "task-notification",
                        "notification_wake_generation": requested,
                    },
                )
            except BaseException:
                self._notification_attempt_generation[conversation_id] = requested
                release_parent_notification_wake(
                    conversation_id,
                    self._notification_wake_owner_token,
                )
                raise
            self._notification_attempt_generation[conversation_id] = requested
            self._notification_run_task_ids[conversation_id] = str(task_id)

    def stop_notification_wake_intake(self) -> None:
        """Synchronously stop new mailbox wake signals during teardown."""

        if self._notification_wakes_closed:
            return
        self._notification_wakes_closed = True
        self._unsubscribe_subagent_activity()
        unsubscribe = self._unsubscribe_parent_notifications
        self._unsubscribe_parent_notifications = None
        if callable(unsubscribe):
            unsubscribe()

    async def shutdown_notification_wakes(self) -> None:
        """Detach the process signal and drain session-owned wake tasks."""

        self.stop_notification_wake_intake()
        tasks = [
            task
            for task in self._notification_wake_tasks.values()
            if not task.done() and task is not asyncio.current_task()
        ]
        self._notification_wake_tasks.clear()
        for conversation_id in tuple(self._notification_run_task_ids):
            release_parent_notification_wake(
                conversation_id,
                self._notification_wake_owner_token,
            )
        self._notification_run_task_ids.clear()
        if tasks:
            await cancel_and_drain_receipt(
                tasks,
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="parent notification wake shutdown",
                owner=self._retired_notification_wake_tasks,
            )

    def cleanup(
        self,
        *,
        conversation_id: str,
        task: asyncio.Task[Any],
        task_id: str,
        cancel_event: asyncio.Event,
    ) -> None:
        if self._notification_run_task_ids.get(conversation_id) == task_id:
            self._notification_run_task_ids.pop(conversation_id, None)
            release_parent_notification_wake(
                conversation_id,
                self._notification_wake_owner_token,
            )
        registered_task = self.run_tasks.get(conversation_id) if conversation_id else None
        newer_run_registered = registered_task is not None and registered_task is not task
        finished_run_context = self._run_contexts.get(conversation_id) if conversation_id else None
        discard_unconsumed = str(getattr(finished_run_context, "cancel_reason", "") or "") == "user_regenerated"
        self._delivery_complete.discard((conversation_id, task_id))
        if conversation_id and registered_task is task:
            self.run_tasks.pop(conversation_id, None)
            self._run_contexts.pop(conversation_id, None)
        if conversation_id and self.run_task_ids.get(conversation_id) == task_id:
            self.run_task_ids.pop(conversation_id, None)
        if conversation_id and self.cancel_events.get(conversation_id) is cancel_event:
            self.cancel_events.pop(conversation_id, None)
        if self._active_run_task is task:
            self._active_run_task = None
        if self._active_task_id == task_id:
            self._active_task_id = None
        if self._active_run_cancel_event is cancel_event:
            self._active_run_cancel_event = None
        if not newer_run_registered:
            self._seal_turn_input_queue(conversation_id, discard_unconsumed=discard_unconsumed)
            self._terminal_statuses.pop(conversation_id, "")
        # The canonical agent.run.completed event is emitted by the agent loop.
        # Cleanup only releases manager bookkeeping; recording another terminal
        # event here produced a second, run-id-less completion after DONE.
        self._session.session_lifecycle.schedule_task_runtime_update()

    def interrupt_turn_if_no_pending_input(
        self,
        conversation_id: str,
        turn_id: str,
    ) -> bool:
        """Atomically interrupt `turn_id` only if no steer, queued follow-up, or mailbox input exists."""
        cid = str(conversation_id or "").strip()
        target_turn_id = str(turn_id or "").strip()
        if not cid or not target_turn_id:
            return False
        task = self.run_tasks.get(cid)
        stream = getattr(self._session, "_conversation_streams", {}).get(cid) or {}
        active_turn_id = str(stream.get("turn_id") or "").strip()
        if (
            task is None
            or task.done()
            or stream.get("terminal_fenced")
            or (active_turn_id and active_turn_id != target_turn_id)
        ):
            return False

        def _has_pending_mailbox() -> bool:
            try:
                from backend.agent.runtime import get_agent_runtime

                rt = get_agent_runtime()
                run_ctx = self._run_contexts.get(cid)
                agent_id = (
                    str(getattr(run_ctx, "subagent_id", "") or getattr(run_ctx, "agent_id", "") or "").strip()
                    or "parent"
                )
                return bool(
                    rt.has_pending_agent_input(
                        agent_id=agent_id,
                        conversation_id=cid,
                        trigger_turn_only=False,
                    )
                )
            except Exception:
                return False

        def _has_other_pending() -> bool:
            return bool(self.queued_user_messages(cid) or self._durable_turn_inputs.get(cid))

        queue = self._turn_input_queues.get(cid)
        if queue is not None:
            accepted = queue.try_begin_interrupt_if_no_pending(
                target_turn_id,
                has_pending_mailbox=_has_pending_mailbox,
                has_other_pending=_has_other_pending,
            )
            if not accepted:
                return False
        elif _has_other_pending() or _has_pending_mailbox():
            return False

        run_ctx = self._run_contexts.get(cid)
        if run_ctx is not None and not getattr(run_ctx, "cancel_reason", ""):
            run_ctx.cancel_reason = "user_interrupted"
        cancel_event = self.cancel_events.get(cid)
        if isinstance(cancel_event, asyncio.Event):
            cancel_event.set()
        if not task.done() and not task.cancelling():
            try:
                current_task = asyncio.current_task()
            except RuntimeError:
                current_task = None
            if task is current_task:
                asyncio.get_running_loop().call_soon(task.cancel)
            else:
                task.cancel()
        return True

    async def cancel(
        self,
        *,
        conversation_id: str | None = None,
        reason: str = "run_cancelled",
    ) -> bool:
        target_conversation_id = str(conversation_id or "").strip()
        # A retained stream snapshot can outlive the registered task. A late
        # Stop must not persist a queue pause or clear another pending prompt.
        if reason == "user_interrupted" and target_conversation_id:
            target = self.run_tasks.get(target_conversation_id)
            # The task manager can still own descendants by id after the
            # local coroutine reference is gone. Their cleanup is observable.
            if (target is None and not self.run_task_ids.get(target_conversation_id)) or (
                target is not None and target.done()
            ):
                return False
        target_ids = [target_conversation_id] if target_conversation_id else list(self.run_tasks.keys())

        cancelled_any = False
        seen_tasks: set[asyncio.Task[Any]] = set()
        seen_task_ids: set[str] = set()
        tasks_to_wait: set[asyncio.Task[Any]] = set()
        persistence_tasks: set[asyncio.Task[None]] = set()
        pre_flush_errors: list[Exception] = []
        interrupted_code_store_cids: set[str] = set()
        if reason in SUSPEND_CANCEL_REASONS:
            drain_persistence = getattr(
                getattr(self._session, "event_outbox", None),
                "drain_persistence",
                None,
            )
            if callable(drain_persistence):
                try:
                    await await_task_despite_cancellation(asyncio.ensure_future(drain_persistence()))
                except Exception as exc:
                    pre_flush_errors.append(exc)

        # Capture and signal the concrete runs before awaiting cleanup. A
        # completed run may be replaced while its children are still draining.
        for cid in target_ids:
            run_context = self._run_contexts.get(cid)
            if run_context is not None and not run_context.cancel_reason:
                run_context.cancel_reason = reason
            persistence = run_context.user_cancel_persistence if run_context is not None else None
            if reason == "user_interrupted":
                stream = getattr(self._session, "_conversation_streams", {}).get(cid) or {}
                stopped_message_id = str(stream.get("message_id") or self.run_task_ids.get(cid) or "")
                if persistence is None:
                    persistence = asyncio.create_task(to_thread_cancel_safe(
                        self._persist_user_stop, cid, stopped_message_id, run_context, reason,
                    ))
                    if run_context is not None:
                        run_context.user_cancel_persistence = persistence
            if persistence is not None:
                persistence_tasks.add(persistence)
            task_id = self.run_task_ids.get(cid)
            if task_id:
                seen_task_ids.add(str(task_id))

            cancel_event = self.cancel_events.get(cid)
            if isinstance(cancel_event, asyncio.Event):
                cancel_event.set()
            task = self.run_tasks.get(cid)
            if task is not None:
                seen_tasks.add(task)
                tasks_to_wait.add(task)
                cancelled_any = True
                if not task.done() and not task.cancelling():
                    task.cancel()
            if reason in {"user_interrupted", "user_regenerated"} and cid and task is not None:
                interrupted_code_store_cids.add(cid)

        active_task = self._active_run_task
        active_task_id = self._active_task_id
        active_cancel_event = self._active_run_cancel_event

        if not target_conversation_id:
            if isinstance(active_cancel_event, asyncio.Event):
                active_cancel_event.set()
            if active_task is not None and active_task not in seen_tasks and not active_task.done():
                if not active_task.cancelling():
                    active_task.cancel()
                tasks_to_wait.add(active_task)
                cancelled_any = True
            if active_task_id and active_task_id not in seen_task_ids:
                seen_task_ids.add(str(active_task_id))

        persistence_results = await await_task_despite_cancellation(
            asyncio.gather(*persistence_tasks, return_exceptions=True),
        )
        await await_with_deadline(
            self._session.cancel_pending_approvals(
                reason=reason,
                conversation_id=target_conversation_id or None,
            ),
            timeout=0.25,
            label="pending approval cancellation",
            owner=self._session.cleanup_tasks,
        )
        tree_results = await asyncio.gather(*(
            self._cancel_run_tree(task_id, reason=reason)
            for task_id in seen_task_ids
        ), return_exceptions=True)
        current = asyncio.current_task()
        waitable = [task for task in tasks_to_wait if task is not current and not task.done()]
        if waitable:
            await cancel_and_drain_to_completion(
                waitable,
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="agent run cancellation",
            )
        conversation_runtime = getattr(self._session, "conversation_runtime", None)
        if conversation_runtime is not None and interrupted_code_store_cids:
            get_code_store = getattr(conversation_runtime, "get_code_store", None)
            stores = [
                store
                for cid in sorted(interrupted_code_store_cids)
                if callable(get_code_store) and (store := get_code_store(cid)) is not None
            ]
            if stores:
                cell_results = await await_task_despite_cancellation(
                    asyncio.gather(
                        *(store.interrupt_active_cells() for store in stores),
                        return_exceptions=True,
                    )
                )
                pre_flush_errors.extend(
                    result for result in cell_results if isinstance(result, Exception)
                )
        self._session.session_lifecycle.schedule_task_runtime_update()
        errors = [
            *pre_flush_errors,
            *(result for result in (*persistence_results, *tree_results) if isinstance(result, Exception)),
        ]
        if errors:
            raise ExceptionGroup("Stop encountered errors while settling execution", errors)
        return cancelled_any or bool(reason == "user_interrupted" and seen_task_ids)

    async def cancel_mcp_startup(self, conversation_id: str) -> None:
        manager = self._session.ws_manager
        context = manager.execution_contexts.context_for(conversation_id) if manager is not None else None
        if context is not None:
            owner = context.thread_runtime
            resources = (owner.mcp_connections, owner.node_repl_companions, owner.cua_repl_companions)
            await asyncio.gather(*(resource.cancel_startup() for resource in resources if resource is not None))

    def _persist_user_stop(
        self, conversation_id: str, message_id: str, run_context: RunContext | None, reason: str,
    ) -> None:
        if run_context is not None and run_context.record_user_cancelled is not None:
            run_context.record_user_cancelled(reason)
        self.set_user_queue_paused(conversation_id, message_id)

    async def _cancel_run_tree(self, task_id: str, *, reason: str) -> None:
        from backend.agent.runtime import default_runtime

        try:
            stopped = await default_runtime().stop_subagent_tasks_for_task(task_id, reason=reason)
            if not stopped:
                raise RuntimeError(f"Agent task {task_id} still owns unfinished subagent cleanup")
        finally:
            # Request cancellation even when child cleanup failed. TaskManager
            # publishes the parent's outcome only after its coroutine settles.
            self._session.task_manager.cancel(task_id)
