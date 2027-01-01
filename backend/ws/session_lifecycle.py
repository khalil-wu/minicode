from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Iterable
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from fastapi import WebSocketDisconnect

from backend.agent.message import AgentEvent
from backend.async_cleanup import (
    CANCELLATION_DRAIN_TIMEOUT_SECONDS,
    await_with_deadline,
    cancel_and_drain_receipt,
    cancel_and_retire,
    retain_cleanup_task,
    to_thread_cancel_safe,
)
from backend.permissions.profiles import sandbox_capability_for_context
from backend.terminal.manager import BackgroundCommand
from backend.workspace.file_watcher import WorkspaceFileWatcher

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ForegroundNavigationReceipt:
    client_command_id: str
    target_conversation_id: str | None


class SessionLifecycle:
    """Own workspace, connection, and shutdown lifecycle for one WS session."""

    def __init__(self, session: Any) -> None:
        self._session = session
        self._workspace_context: Any | None = None
        self._workspace_context_task: asyncio.Task[Any] | None = None
        self._workspace_mcp_task: asyncio.Task[Any] | None = None
        self._retired_workspace_tasks: set[asyncio.Task[Any]] = set()
        self._workspace_generation = 0
        self._workspace_skill_refresh: tuple[int, asyncio.Event] | None = None
        self._workspace_root: Path | None = None
        self._failed_workspace_activations: set[str] = set()
        self._foreground_navigation_receipt: ForegroundNavigationReceipt | None = None
        self._navigation_receipt: ContextVar[ForegroundNavigationReceipt | None] = ContextVar("foreground_navigation_receipt", default=None)
        self._foreground_navigation_target_id: str | None = None
        self._foreground_navigation_pending = False
        self.file_watcher: WorkspaceFileWatcher | None = None
        self._background_recovery_lock = asyncio.Lock()
        self._background_recovery_loaded = False
        self._pending_background_recovery: list[Any] = []
        self._sandbox_capability_payload: dict[str, Any] | None = None
        self._sandbox_capability_task: asyncio.Task[Any] | None = None
        self._sandbox_capability_generation = 0
        self._sandbox_capability_scope: tuple[Any, ...] | None = None
        self._task_runtime_update_task: asyncio.Task[Any] | None = None
        self._task_runtime_update_pending = False
        self.is_shutting_down = False

    def admit_foreground_navigation(self, command: Any) -> ForegroundNavigationReceipt | None:
        """Bind selection intent before this command's first async preparation."""
        kind = command.type
        data = command.data
        target = str((data.get("last_conversation_id") if kind == "session.restore" else data.get("conversation_id")) or "")
        if kind == "context.fork" or (kind == "conversation.archive" and data.get("archive_navigation") == "home"):
            # These intents leave the source owner and assign their destination later.
            target = ""
        # Reuse admission before consulting selection state changed by newer work.
        bound = self._navigation_receipt.get()
        if (bound is not None and bound.client_command_id == str(data.get("client_command_id") or "")
                and bound.target_conversation_id == (target or None)):
            return bound
        activating = (
            kind == "conversation.switch"
            or kind == "session.restore"
            or kind in {"workspace.set", "workspace.switch", "workspace.import"}
            or (kind == "conversation.create" and data.get("activate", True)
                and data.get("conversation_type", "main") == "main")
            or (kind == "context.fork" and data.get("create_branch", True) and data.get("activate", False))
            or (kind == "conversation.archive" and data.get("archive_navigation") == "home")
            or (kind == "user_message" and not target and not self._session.active_conversation_id)
            or (kind == "user_message" and data.get("_implicit_new_conversation_id") == target
                and not self._session.active_conversation_id and not self._foreground_navigation_pending)
            or (kind == "conversation.delete" and target == (
                self._foreground_navigation_target_id if self._foreground_navigation_pending
                else self._session.active_conversation_id
            ))
        )
        if activating:
            receipt = ForegroundNavigationReceipt(str(data.get("client_command_id") or ""), target or None)
            if kind == "session.restore" and self._foreground_navigation_pending:
                return receipt
            self._foreground_navigation_receipt = receipt
            self._foreground_navigation_target_id = target or None
            self._foreground_navigation_pending = True
            return receipt
        return None

    @contextmanager
    def bind_foreground_navigation(self, receipt: ForegroundNavigationReceipt | None):
        token = self._navigation_receipt.set(receipt)
        try:
            yield
        finally:
            self._navigation_receipt.reset(token)

    def foreground_navigation_is_current(self) -> bool:
        receipt = self._navigation_receipt.get()
        return receipt is None or receipt is self._foreground_navigation_receipt

    def record_workspace_activation(self, conversation_id: str, activated: bool) -> None:
        if activated:
            self._failed_workspace_activations.discard(conversation_id)
        else:
            self._failed_workspace_activations.add(conversation_id)

    def workspace_activation_failed(self, conversation_id: str) -> bool:
        return conversation_id in self._failed_workspace_activations

    def recovered_input_workspace_ready(self, conversation_id: str) -> bool:
        """Check a recovered input's bound local workspace before consuming it."""
        if self.workspace_activation_failed(conversation_id):
            return False
        conversation = self._session.conversation_repo.get_conversation_summary(conversation_id)
        if conversation is None:
            return True
        from backend.services.workspace_service import conversation_execution_path, parse_workspace_activation_request

        workspace = conversation_execution_path(conversation)
        if not workspace or workspace.startswith("file:"):
            return True
        projectless = not conversation.workspace_root and not conversation.worktree_path
        request = (parse_workspace_activation_request(workspace, projectless=True) if projectless
                   else parse_workspace_activation_request(workspace))
        if request.error_event is not None:
            self.record_workspace_activation(conversation_id, False)
            return False
        return True

    def finish_foreground_navigation(self) -> None:
        if self._navigation_receipt.get() is not None and self.foreground_navigation_is_current():
            self._foreground_navigation_pending = False
            self._foreground_navigation_target_id = self._session.active_conversation_id

    @property
    def workspace_context(self) -> Any | None:
        return self._workspace_context

    @workspace_context.setter
    def workspace_context(self, value: Any | None) -> None:
        self._workspace_context = value

    @property
    def workspace_context_task(self) -> asyncio.Task[Any] | None:
        return self._workspace_context_task

    @workspace_context_task.setter
    def workspace_context_task(self, value: asyncio.Task[Any] | None) -> None:
        self._workspace_context_task = value

    @property
    def workspace_mcp_task(self) -> asyncio.Task[Any] | None:
        return self._workspace_mcp_task

    @workspace_mcp_task.setter
    def workspace_mcp_task(self, value: asyncio.Task[Any] | None) -> None:
        self._workspace_mcp_task = value

    @property
    def retired_workspace_tasks(self) -> set[asyncio.Task[Any]]:
        return self._retired_workspace_tasks

    @property
    def workspace_generation(self) -> int:
        return self._workspace_generation

    @workspace_generation.setter
    def workspace_generation(self, value: int) -> None:
        self._workspace_generation = value

    @property
    def workspace_root(self) -> Path | None:
        return self._workspace_root

    @workspace_root.setter
    def workspace_root(self, value: Path | None) -> None:
        self._workspace_root = value.resolve() if value is not None else None

    @property
    def background_recovery_lock(self) -> asyncio.Lock:
        return self._background_recovery_lock

    @property
    def background_recovery_loaded(self) -> bool:
        return self._background_recovery_loaded

    @background_recovery_loaded.setter
    def background_recovery_loaded(self, value: bool) -> None:
        self._background_recovery_loaded = value

    @property
    def pending_background_recovery(self) -> list[Any]:
        return self._pending_background_recovery

    @pending_background_recovery.setter
    def pending_background_recovery(self, value: list[Any]) -> None:
        self._pending_background_recovery = value

    @property
    def sandbox_capability_payload(self) -> dict[str, Any] | None:
        if self._sandbox_capability_scope != self._current_sandbox_capability_scope():
            return None
        return self._sandbox_capability_payload

    @sandbox_capability_payload.setter
    def sandbox_capability_payload(self, value: dict[str, Any] | None) -> None:
        self._sandbox_capability_payload = value

    @property
    def sandbox_capability_task(self) -> asyncio.Task[Any] | None:
        return self._sandbox_capability_task

    @sandbox_capability_task.setter
    def sandbox_capability_task(self, value: asyncio.Task[Any] | None) -> None:
        self._sandbox_capability_task = value

    @property
    def sandbox_capability_generation(self) -> int:
        return self._sandbox_capability_generation

    @sandbox_capability_generation.setter
    def sandbox_capability_generation(self, value: int) -> None:
        self._sandbox_capability_generation = value

    @property
    def file_watcher(self) -> WorkspaceFileWatcher | None:
        return self._file_watcher

    @file_watcher.setter
    def file_watcher(self, value: WorkspaceFileWatcher | None) -> None:
        self._file_watcher = value

    @property
    def task_runtime_update_task(self) -> asyncio.Task[Any] | None:
        return self._task_runtime_update_task

    @task_runtime_update_task.setter
    def task_runtime_update_task(self, value: asyncio.Task[Any] | None) -> None:
        self._task_runtime_update_task = value

    async def initialize_workspace_context(self):
        try:
            from backend.workspace.context import WorkspaceContext

            workspace_root = self.workspace_root_for_conversation()
            if workspace_root is None:
                logger.info("No workspace bound for session %s; workspace context not initialized", self._session.session_id)
                return
            ctx = WorkspaceContext(workspace_root)
            await ctx.initialize()
            self._workspace_context = ctx
            logger.info("Workspace context initialized for session %s", self._session.session_id)
        except Exception as exc:
            logger.warning("Failed to initialize workspace context: %s", exc)

    def ensure_workspace_context_task(self) -> None:
        if self._workspace_context is not None:
            return
        task = self._workspace_context_task
        if task is not None and not task.done():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._workspace_context_task = loop.create_task(self.initialize_workspace_context())

    async def on_terminal_output(
        self, session_id: str, data: str, start_cursor: int, end_cursor: int,
        conversation_id: str = "",
    ) -> None:
        try:
            await self._session.send_payload(
                {
                    "type": "terminal.output",
                    "session_id": session_id,
                    "data": data,
                    "start_cursor": start_cursor,
                    "end_cursor": end_cursor,
                    "conversation_id": str(conversation_id or ""),
                },
                log_context="terminal.output",
            )
        except Exception:
            logger.exception("Failed to send terminal.output for session %s", session_id)

    async def on_terminal_exit(self, session_id: str, exit_code: int, conversation_id: str = "") -> None:
        try:
            await self._session.send_payload(
                {
                    "type": "terminal.exit",
                    "session_id": session_id,
                    "exit_code": exit_code,
                    "conversation_id": str(conversation_id or ""),
                },
                log_context="terminal.exit",
            )
        except Exception:
            logger.exception("Failed to send terminal.exit for session %s", session_id)

    async def on_background_command_completed(self, bg_cmd: BackgroundCommand) -> None:
        try:
            output_preview = bg_cmd.output[:2000] if bg_cmd.output else ""
            lifecycle = bg_cmd.to_dict()
            await self._session.send_payload(
                {
                    "type": "background.completed",
                    "command_id": bg_cmd.command_id,
                    "command": bg_cmd.command[:100],
                    "description": bg_cmd.description,
                    "exit_code": bg_cmd.exit_code,
                    "status": bg_cmd.status,
                    "output": output_preview,
                    "duration": round(bg_cmd.completed_at - bg_cmd.started_at, 1)
                    if bg_cmd.completed_at
                    else 0,
                    "started_at": bg_cmd.started_at,
                    "completed_at": bg_cmd.completed_at,
                    "conversation_id": bg_cmd.conversation_id,
                    **{key: lifecycle[key] for key in (
                        "run_id", "task_id", "parent_run_id", "incarnation", "seq",
                        "kind", "phase", "updated_at", "started_at_ms", "completed_at_ms",
                        "result", "error",
                        # The manager records these when nothing proved the
                        # process tree exited. Omitting them told the user
                        # "cancelled" for a process that may still be running,
                        # while the backend kept the PID for a later reaper.
                        # The recovery payload below already sends both.
                        "cleanup_pending", "cleanup_reason",
                    )},
                },
                log_context="background.completed",
            )
        except Exception as exc:
            # A dropped completion leaves the UI showing the task as running
            # forever; the recovery path re-queues on failure for this reason.
            logger.error(
                "Failed to send background.completed for %s: %s",
                bg_cmd.command_id,
                exc,
                exc_info=True,
            )

    async def on_background_command_stalled(self, bg_cmd: BackgroundCommand, tail: str) -> None:
        """One-shot notice when a background command blocks on an interactive prompt."""
        try:
            from backend.agent.message import AgentEvent

            await self._session.send_event(
                AgentEvent(
                    type="background.stalled",
                    data={
                        "command_id": bg_cmd.command_id,
                        "command": bg_cmd.command[:200],
                        "description": bg_cmd.description,
                        "conversation_id": bg_cmd.conversation_id,
                        "tail": tail[-512:],
                        "advice": (
                            "The command is likely blocked on an interactive prompt. "
                            "Kill this task and re-run with piped input "
                            "(e.g., `echo y | command`) or a non-interactive flag."
                        ),
                    },
                )
            )
        except Exception as exc:
            logger.debug("Failed to send background.stalled for %s: %s", bg_cmd.command_id, exc)

    async def on_background_command_started(self, bg_cmd: BackgroundCommand) -> None:
        try:
            lifecycle = bg_cmd.to_dict()
            await self._session.send_payload(
                {
                    "type": "background.started",
                    "command_id": bg_cmd.command_id,
                    "command": bg_cmd.command[:100],
                    "description": bg_cmd.description,
                    "cwd": bg_cmd.cwd,
                    "status": bg_cmd.status,
                    "started_at": bg_cmd.started_at,
                    "conversation_id": bg_cmd.conversation_id,
                    **{key: lifecycle[key] for key in (
                        "run_id", "task_id", "parent_run_id", "incarnation", "seq",
                        "kind", "phase", "updated_at", "started_at_ms", "completed_at_ms",
                        "result", "error",
                    )},
                },
                log_context="background.started",
            )
        except Exception as exc:
            logger.debug("Failed to send background.started for %s: %s", bg_cmd.command_id, exc)

    async def _emit_recovered_background_tasks(self, tasks: Iterable[Any]) -> list[Any]:
        pending: list[Any] = []
        for task in tasks:
            conversation_id = str(task.conversation_id or "").strip()
            if not conversation_id:
                event = AgentEvent.error(
                    "A recovered background command has no conversation owner and was not projected.",
                    recoverable=True,
                    error_type="background_recovery",
                    error_code="background.owner_missing",
                )
                event.data.update(
                    {
                        "task_id": str(task.task_id or ""),
                        "cleanup_pending": bool(task.cleanup_pending),
                    }
                )
                await self._session.send_event(event)
                continue
            completed_at = float(task.cleanup_completed_at or time.time())
            payload = {
                "type": "background.completed",
                "command_id": str(task.task_id or ""),
                "command": str(task.command or "")[:100],
                "description": str(task.description or ""),
                "status": "interrupted",
                "output": "",
                "duration": max(
                    0.0,
                    round(
                        completed_at
                        - float(task.started_at or 0.0),
                        1,
                    ),
                ),
                "started_at": float(task.started_at or 0.0),
                "completed_at": completed_at,
                "conversation_id": conversation_id,
                "task_id": str(task.owner_task_id or ""),
                "parent_run_id": str(task.parent_run_id or ""),
                "cleanup_pending": bool(task.cleanup_pending),
                "cleanup_reason": str(task.cleanup_reason or "background_owner_exited"),
                "error": {
                    "code": "background_owner_exited",
                    "message": (
                        "The previous MiniCode process exited before this "
                        "background command completed."
                    ),
                },
            }
            sent = await self._session.send_payload(
                payload,
                log_context="background.completed.recovered",
            )
            if not sent and self._session.is_connected:
                pending.append(task)
        return pending

    async def recover_orphaned_background_commands(self) -> None:
        """Reconcile and project durable commands left by a dead process."""

        async with self._background_recovery_lock:
            if not self._background_recovery_loaded:
                try:
                    recovered = await asyncio.to_thread(
                        self._session.background_manager.cleanup_orphaned_tasks_on_startup
                    )
                except Exception as exc:
                    logger.exception(
                        "Background command recovery failed for session %s",
                        self._session.session_id,
                    )
                    event = AgentEvent.error(
                        "MiniCode could not reconcile background commands from the previous process.",
                        recoverable=True,
                        error_type="background_recovery",
                        error_code="background.recovery_failed",
                    )
                    event.data["detail"] = str(exc)
                    await self._session.send_event(event)
                    return
                self._pending_background_recovery = list(recovered)
                self._background_recovery_loaded = True

            self._pending_background_recovery = await self._emit_recovered_background_tasks(
                self._pending_background_recovery
            )

    async def recover_orphaned_background_commands_for_conversation(self, conversation_id: str) -> list[Any]:
        """Reconcile dead-owner persisted commands for one conversation across prior sessions."""
        clean_id = str(conversation_id or "").strip()
        if not clean_id:
            return []
        manager = getattr(self._session, "background_manager", None)
        cleanup = getattr(manager, "cleanup_orphaned_tasks_for_conversation", None)
        if not callable(cleanup):
            return []
        async with self._background_recovery_lock:
            try:
                recovered = list(await asyncio.to_thread(cleanup, clean_id))
            except Exception as exc:
                logger.exception(
                    "Conversation background recovery failed for %s in session %s",
                    clean_id,
                    self._session.session_id,
                )
                event = AgentEvent.error(
                    "MiniCode could not reconcile background commands for this conversation.",
                    recoverable=True,
                    error_type="background_recovery",
                    error_code="background.recovery_failed",
                )
                event.data["detail"] = str(exc)
                await self._session.send_event(event)
                return []
            if recovered:
                undelivered = await self._emit_recovered_background_tasks(recovered)
                if undelivered:
                    self._pending_background_recovery.extend(undelivered)
            return recovered

    def _sync_runtime_skill_watch_roots(
        self,
        workspace_root: Path | None,
        *,
        config_stack: Any = None,
        covered_by_workspace_watcher: Path | None = None,
    ) -> None:
        runtime_roots = getattr(getattr(self._session, "skill_manager", None), "runtime_roots", None)
        if runtime_roots is None or not hasattr(runtime_roots, "set_watched_roots"):
            return
        owner_id = f"session:{self._session.session_id}"
        try:
            if workspace_root is None:
                runtime_roots.clear_watched_roots(owner_id)
                return
            from backend.skills.loader import watchable_project_skill_roots

            runtime_roots.set_watched_roots(
                owner_id,
                watchable_project_skill_roots(workspace_root, config_stack=config_stack),
                covered_by_workspace_watcher=covered_by_workspace_watcher,
            )
        except Exception:
            logger.debug("Failed to sync runtime skill watch roots for session %s", self._session.session_id, exc_info=True)

    def start_file_watcher(self):
        if not self._session.is_connected:
            return
        workspace_root = self.workspace_root_for_conversation()
        if workspace_root is None:
            self._sync_runtime_skill_watch_roots(None)
            logger.info("No workspace bound for session %s; file watcher not started", self._session.session_id)
            return
        captured_workspace_root = workspace_root.resolve()

        async def on_index_invalidated(instance_id: str, revision: int) -> None:
            await self.on_project_index_invalidated(captured_workspace_root, instance_id, revision)

        async def on_change(path: Path, event_type: str) -> None:
            current_workspace_root = self.workspace_root_for_conversation()
            if current_workspace_root is None or current_workspace_root != captured_workspace_root:
                return
            await self.on_file_changed(
                path,
                event_type,
                workspace_root=current_workspace_root,
                conversation_id=str(self._session.active_conversation_id or "").strip(),
            )

        try:
            self.file_watcher = WorkspaceFileWatcher(
                workspace_root=workspace_root,
                on_change=on_change,
                on_index_invalidated=on_index_invalidated,
                stability_threshold=0.5,
            )
            self.file_watcher.start()
            self._sync_runtime_skill_watch_roots(
                captured_workspace_root,
                covered_by_workspace_watcher=captured_workspace_root,
            )
            logger.info("File watcher started for session %s", self._session.session_id)
        except Exception as exc:
            self._sync_runtime_skill_watch_roots(captured_workspace_root, covered_by_workspace_watcher=None)
            logger.error("Failed to start file watcher: %s", exc, exc_info=True)

    def restart_file_watcher(self, workspace_root: Path) -> None:
        if self.file_watcher is not None:
            self.file_watcher.stop()
            self.file_watcher = None

        if not self._session.is_connected:
            return

        resolved_workspace_root = workspace_root.resolve()

        async def on_index_invalidated(instance_id: str, revision: int) -> None:
            await self.on_project_index_invalidated(resolved_workspace_root, instance_id, revision)

        async def on_change(path: Path, event_type: str) -> None:
            current_workspace_root = self.workspace_root_for_conversation()
            if current_workspace_root is None or current_workspace_root != resolved_workspace_root:
                return
            await self.on_file_changed(
                path,
                event_type,
                workspace_root=current_workspace_root,
                conversation_id=str(self._session.active_conversation_id or "").strip(),
            )

        try:
            self.file_watcher = WorkspaceFileWatcher(
                workspace_root=resolved_workspace_root,
                on_change=on_change,
                on_index_invalidated=on_index_invalidated,
                stability_threshold=0.5,
            )
            self.file_watcher.start()
            self._sync_runtime_skill_watch_roots(
                resolved_workspace_root,
                covered_by_workspace_watcher=resolved_workspace_root,
            )
            logger.info(
                "File watcher restarted for session %s: %s",
                self._session.session_id,
                workspace_root,
            )
        except Exception as exc:
            self._sync_runtime_skill_watch_roots(resolved_workspace_root, covered_by_workspace_watcher=None)
            logger.error("Failed to restart file watcher: %s", exc, exc_info=True)

    def clear_workspace_runtime(self) -> None:
        from backend.api import _state

        self._workspace_generation += 1
        self.invalidate_sandbox_capabilities()
        self._retire_workspace_task(self._workspace_context_task)
        self._workspace_context_task = None
        self._retire_workspace_task(self._workspace_mcp_task)
        self._workspace_mcp_task = None
        self._workspace_context = None
        bootstrap = _state.bootstrap
        self._session.mcp_manager = bootstrap.get_mcp_manager_for_workspace(None) if bootstrap is not None else None
        self._session.refresh_tool_registry_if_mcp_changed(allow_when_busy=False, workspace_root=None)
        if self.file_watcher is not None:
            self.file_watcher.stop()
            self.file_watcher = None
        self._sync_runtime_skill_watch_roots(None)
        self._workspace_root = None

    def _retire_workspace_task(self, task: asyncio.Task[Any] | None) -> None:
        if task is None:
            return
        cancel_and_retire(task, owner=self._retired_workspace_tasks)

    async def create_isolated_conversation_worktree(
        self,
        conversation: Any,
        *,
        base_branch: str | None = None,
        include_uncommitted: bool = False,
        environment_name: str | None = None,
    ) -> Any | None:
        import inspect
        from backend.services.conversation_payload_service import create_isolated_worktree_binding
        from backend.workspace.worktree import WorktreeManager
        from backend.workspace.local_environment_lifecycle import context_environment_runner
        from backend.permissions.context import ToolExecutionContext
        from backend.sandbox.policy import sandbox_policy_for_permission_context

        source_workspace_root = self.workspace_root_for_conversation(conversation)
        permission = self._session.permission_context_for_conversation(conversation, source="local_environment.setup")
        context = ToolExecutionContext(permission=permission, conversation_id=conversation.id, workspace_root=source_workspace_root,
            sandbox_policy=sandbox_policy_for_permission_context(source_workspace_root, permission, config_stack=self._session.config.config_layer_stack)) if source_workspace_root is not None else None
        environment_runner = context_environment_runner(context, asyncio.get_running_loop())

        def rollback_provisional(result: Any) -> bool:
            from backend.services.worktree_settings_service import worktree_owner_thread_id
            from backend.workspace.worktree import isolated_worktree_root

            # An intervening edit or workspace binding must protect both the
            # conversation and its checkout. Never remove either on a mismatch.
            if not self._session.conversation_repo.delete_conversation(
                conversation.id, expected_revision=conversation.revision,
            ):
                return False
            if not getattr(result, "worktree_path", ""):
                return not result.created

            # The create path always uses git worktree add -b. Only unwind a
            # clean, still-owned checkout on the original base commit. Setup
            # scripts and copied local changes can leave work worth recovering.
            if source_workspace_root is None or not result.git_branch:
                return False
            base = self._session.main_worktree_root(source_workspace_root)
            path = Path(result.worktree_path)
            if (path != isolated_worktree_root(base) / conversation.id or path.is_symlink()
                    or worktree_owner_thread_id(path) != conversation.id):
                return False
            manager = WorktreeManager(base)
            item = next((entry for entry in manager.list_worktrees() if entry.path == path), None)
            if (item is None or item.branch != result.git_branch or not item.commit
                    or manager._rev_parse(base, base_branch or "HEAD") != item.commit
                    or manager.has_local_changes(path, include_ignored=True)):
                return False
            if not manager.remove_worktree(path, force=False, run_environment=False):
                return False
            if any(entry.branch == item.branch for entry in manager.list_worktrees()):
                return False
            # Compare-and-delete: a branch advanced concurrently must survive.
            return manager._git_ok(base, "update-ref", "--no-deref", "-d", f"refs/heads/{item.branch}", item.commit)

        def reconcile_failed_bind(result: Any) -> tuple[Any | None, bool]:
            # A write can report failure after publishing the manifest. Re-read
            # the durable owner before touching either the record or checkout.
            repo = self._session.conversation_repo
            current = repo.get_conversation(conversation.id)
            if current is None or current.id != conversation.id or not current.git_isolated:
                return None, False
            if current.worktree_path:
                if (current.worktree_path == result.worktree_path and current.workspace_root == result.workspace_root
                        and current.git_branch == result.git_branch):
                    return current, False
                return None, False
            if current.workspace_root != conversation.workspace_root or current.revision != conversation.revision:
                return None, False
            return None, rollback_provisional(result)

        def create_and_bind() -> tuple[Any, Any, bool]:
            binding_kwargs: dict[str, Any] = {
                "current_workspace_root": source_workspace_root,
                "main_worktree_root": self._session.main_worktree_root,
                "worktree_manager_factory": lambda root: WorktreeManager(root, environment_runner=environment_runner),
                "base_branch": base_branch,
            }
            if include_uncommitted or environment_name:
                try:
                    sig = inspect.signature(create_isolated_worktree_binding)
                    has_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())
                    if include_uncommitted and (has_var_kw or "include_uncommitted" in sig.parameters):
                        binding_kwargs["include_uncommitted"] = True
                    if environment_name and (has_var_kw or "environment_name" in sig.parameters):
                        binding_kwargs["environment_name"] = environment_name
                except (TypeError, ValueError):
                    pass
            result = create_isolated_worktree_binding(conversation, **binding_kwargs)
            if not result.created:
                if result.error_event is not None:
                    try:
                        return result, None, rollback_provisional(result)
                    except Exception:
                        logger.exception("Could not roll back isolated conversation %s", conversation.id)
                        return result, None, False
                return result, conversation, False
            try:
                updated = self._session.conversation_repo.update_workspace_binding(
                    conversation.id,
                    workspace_root=result.workspace_root,
                    git_branch=result.git_branch,
                    worktree_path=result.worktree_path,
                    git_isolated=True,
                )
            except Exception:
                logger.exception("Could not persist isolated worktree binding for %s", conversation.id)
                updated = None
            if updated is not None:
                return result, updated, False
            try:
                current, rolled_back = reconcile_failed_bind(result)
                return result, current, rolled_back
            except Exception:
                logger.exception("Could not reconcile isolated worktree binding for %s", conversation.id)
                return result, None, False

        # Cancellation cannot leave a created checkout without its durable
        # conversation owner, or release the lifecycle lock while it is written.
        result, updated, rolled_back = await to_thread_cancel_safe(create_and_bind)
        if result.created and updated is None:
            from backend.ws.command_results import emit_command_error

            message = "Could not save the conversation's isolated Git worktree."
            if not rolled_back:
                message += f" Check the worktree at {result.worktree_path} and branch {result.git_branch} before retrying."
            await emit_command_error(self._session, "conversation.create", message, data={
                "conversation_id": conversation.id,
                "reason": "workspace_binding_failed",
                "rollback_completed": rolled_back,
                "recovery_required": not rolled_back,
                "worktree_path": result.worktree_path,
                "git_branch": result.git_branch,
            })
            return None
        if result.error_event is not None:
            from backend.ws.command_results import emit_command_error

            if rolled_back and getattr(result, "setup_failed", False):
                # Setup reports a retained checkout before rollback is attempted.
                message = result.error_event.data["message"]
                result.error_event.data["message"] = message.removeprefix(
                    f"The worktree was retained at {result.worktree_path}. "
                )
            await emit_command_error(self._session, "conversation.create", result.error_event, data={
                "conversation_id": conversation.id,
                "rollback_completed": rolled_back,
                "recovery_required": not rolled_back,
            })
            return None

        if not result.created:
            return conversation

        if result.notice_event is not None:
            result.notice_event.data.setdefault(
                "conversation_id",
                str(result.conversation_id or conversation.id).strip(),
            )
            await self._session.send_event(result.notice_event)
        return updated

    async def _report_workspace_activation_error(self, event: AgentEvent, *, error_command: str | None,
                                                 conversation_id: str, workspace_root: str) -> None:
        if error_command:
            from backend.ws.command_results import emit_command_error
            await emit_command_error(self._session, error_command, event,
                data={"conversation_id": conversation_id, "workspace_root": workspace_root})
        else:
            event.data.update(conversation_id=conversation_id, workspace_root=workspace_root)
            await self._session.send_event(event)

    async def switch_workspace_for_conversation(
        self,
        conversation: Any,
        *,
        announce: bool,
        wait_for_initialize: bool = False,
        error_command: str | None = "workspace.activate",
    ) -> bool:
        from backend.services.workspace_service import (
            conversation_execution_path, parse_workspace_activation_request, workspace_matches_context,
        )

        if not self.foreground_navigation_is_current():
            return False

        workspace_path = conversation_execution_path(conversation)
        if not workspace_path:
            self.clear_workspace_runtime()
            return True
        if workspace_path.startswith("file:"):
            from backend.environments.errors import ExecutorError
            from backend.workspace.executor_activation import validate_executor_workspace

            try:
                await validate_executor_workspace(self._session, conversation)
            except ExecutorError as exc:
                if not self.foreground_navigation_is_current():
                    return False
                message = f"Failed to switch session workspace: {exc}"
                if error_command:
                    from backend.ws.command_results import emit_command_error
                    await emit_command_error(self._session, error_command, message,
                        data={"conversation_id": str(conversation.id), "workspace_root": workspace_path})
                else:
                    event = AgentEvent.error(message, recoverable=True)
                    event.data.update(conversation_id=str(conversation.id), workspace_root=workspace_path)
                    await self._session.send_event(event)
                return False
            if not self.foreground_navigation_is_current():
                return False
            self.clear_workspace_runtime()
            return True

        project_root = str(conversation.workspace_root or conversation.worktree_path or "").strip()
        if workspace_matches_context(workspace_path, self._workspace_context):
            request = (parse_workspace_activation_request(workspace_path) if project_root
                       else parse_workspace_activation_request(workspace_path, projectless=True))
            if request.error_event is not None:
                await self._report_workspace_activation_error(request.error_event, error_command=error_command,
                    conversation_id=str(conversation.id or ""), workspace_root=workspace_path)
                return False
            if project_root:
                from backend.services.workspace_service import record_recent_workspace_project, list_workspace_recent_payload

                metadata = self._workspace_context.metadata
                if metadata is None:
                    metadata = await self._workspace_context.initialize()
                if not self.foreground_navigation_is_current():
                    return False
                record_recent_workspace_project(Path(project_root), metadata)
                await self._session.send_payload(list_workspace_recent_payload(), log_context="workspace.recent.list")
            return True

        return await self.activate_workspace_path(
            workspace_path,
            announce=announce,
            wait_for_initialize=wait_for_initialize,
            error_command=error_command,
            conversation_id=str(conversation.id or "").strip(),
            project_root=project_root,
            projectless=not project_root,
        )

    async def activate_workspace_path(
        self,
        path_str: str,
        *,
        announce: bool = False,
        wait_for_initialize: bool = False,
        error_command: str | None = "workspace.activate",
        conversation_id: str | None = None,
        project_root: str = "",
        projectless: bool = False,
        prepared_context: Any | None = None,
    ) -> bool:
        from backend.services.workspace_service import (
            create_workspace_context,
            parse_workspace_activation_request,
            record_recent_workspace_project,
            list_workspace_recent_payload,
            workspace_context_root,
            workspace_imported_payload,
        )

        owner_conversation_id = str(
            conversation_id or self._session.active_conversation_id or ""
        ).strip()
        request = (parse_workspace_activation_request(path_str, projectless=True) if projectless
                   else parse_workspace_activation_request(path_str))
        if request.error_event is not None:
            await self._report_workspace_activation_error(request.error_event, error_command=error_command,
                conversation_id=owner_conversation_id, workspace_root=str(path_str))
            return False
        project_path = request.project_path
        if project_path is None:
            return False

        # Explicit activation is user-visible conversation state. On a
        # first-run session create the ordinary active conversation only after
        # path validation, so the success event is never unowned.
        if announce and not owner_conversation_id:
            self._session._ensure_active_conversation()
            owner_conversation_id = str(self._session.active_conversation_id or "").strip()
        request_id = self._session.event_outbox.client_command_id

        old_workspace_context = self._workspace_context
        old_workspace_root = workspace_context_root(old_workspace_context)
        if not wait_for_initialize:
            self._workspace_generation = int(self._workspace_generation) + 1
        activation_generation = self._workspace_generation
        ctx: Any | None = None
        restart_file_watcher = self.restart_file_watcher
        from backend.commands.slash_commands import refresh_slash_commands

        def refresh_commands(root: Path | None) -> None:
            refresh_slash_commands(self._session.command_registry,
                root, resolve_active_workspace=False)

        def activation_is_current() -> bool:
            return (
                self._workspace_generation == activation_generation
                and self._workspace_context is ctx
                and self.foreground_navigation_is_current()
            )

        async def reload_workspace_mcp(
            workspace_root: Path | None,
            *,
            enforce_generation: bool = True,
        ) -> None:
            from backend.api import _state
            from backend.services.mcp_service import get_mcp_status
            from backend.ws.mcp_projection import send_mcp_projection

            bootstrap = _state.bootstrap
            if bootstrap is not None:
                manager = await bootstrap.activate_mcp_workspace(workspace_root)
            else:
                from backend.api.routes_health import get_mcp_manager

                manager = get_mcp_manager()
                if manager is not None:
                    await manager.reload_config()
            if manager is None:
                return
            if enforce_generation and ctx is not None and not activation_is_current():
                return
            if not enforce_generation and (self._workspace_generation != activation_generation or self._workspace_context is not old_workspace_context):
                return
            self._session.mcp_manager = manager
            refresh_registry = self._session.refresh_tool_registry_if_mcp_changed
            refresh_registry(allow_when_busy=False, workspace_root=workspace_root)
            await send_mcp_projection(
                self._session, manager, {"type": "mcp_status", "servers": get_mcp_status(manager)},
            )

        refresh_registry = self._session.refresh_tool_registry_if_mcp_changed

        def publish_mcp_manager(manager: Any | None) -> None:
            self._session.mcp_manager = manager
            refresh_registry(
                allow_when_busy=False,
                workspace_root=manager.workspace_root if manager is not None else project_path,
            )

        async def begin_workspace_mcp(workspace_root: Path) -> None:
            from backend.api import _state

            bootstrap = _state.bootstrap
            ready_task: asyncio.Task[Any] | None = None
            try:
                if bootstrap is None:
                    await reload_workspace_mcp(workspace_root)
                    return

                manager, ready_task = await bootstrap.begin_mcp_workspace_activation(workspace_root)
                if not activation_is_current():
                    ready_task.cancel()
                    await asyncio.gather(ready_task, return_exceptions=True)
                    return
                publish_mcp_manager(manager)

                ready_manager = await ready_task
                if not activation_is_current():
                    return
                publish_mcp_manager(ready_manager)
                from backend.services.mcp_service import get_mcp_status
                from backend.ws.mcp_projection import send_mcp_projection

                await send_mcp_projection(
                    self._session, ready_manager, {"type": "mcp_status", "servers": get_mcp_status(ready_manager)},
                )
            except asyncio.CancelledError:
                if ready_task is not None and not ready_task.done():
                    ready_task.cancel()
                    await asyncio.gather(ready_task, return_exceptions=True)
                raise
            except Exception:
                logger.warning(
                    "Workspace MCP activation failed for %s",
                    workspace_root,
                    exc_info=True,
                )

        async def rollback_workspace() -> None:
            """Restore every session surface changed before indexing completes."""

            if ctx is None or self._workspace_generation != activation_generation or self._workspace_context is not ctx:
                return
            self._workspace_context = old_workspace_context
            restored_root = Path(old_workspace_root) if old_workspace_root else None
            if restored_root is not None:
                self._workspace_root = restored_root
                restart_file_watcher(restored_root)
            else:
                self._workspace_root = None
                self._sync_runtime_skill_watch_roots(None)
                watcher = self.file_watcher
                if watcher is not None:
                    watcher.stop()
                    self.file_watcher = None

            await reload_workspace_mcp(restored_root, enforce_generation=False)
            if self._workspace_generation != activation_generation or self._workspace_context is not old_workspace_context:
                return

            skill_manager = self._session.skill_manager
            if skill_manager is not None:
                skill_manager.set_project_root(restored_root)
            refresh_commands(restored_root)
            try:
                await self._session._run_cwd_changed_hook(
                    old_cwd=str(project_path),
                    new_cwd=str(restored_root) if restored_root is not None else "",
                )
            except Exception:
                logger.debug("Workspace rollback cwd hook failed", exc_info=True)
            await self.send_runtime_capabilities(source="workspace.activate.rollback")

        try:
            ctx = prepared_context if prepared_context is not None else create_workspace_context(project_path)
            prepared_metadata = ctx.metadata if prepared_context is not None else None
            if wait_for_initialize:
                # Blocking creation prepares the index off to the side. Its
                # old receipt must never publish a root while a newer selected
                # conversation is already opening.
                if prepared_metadata is None:
                    prepared_metadata = await ctx.initialize()
                if self._workspace_generation != activation_generation or not self.foreground_navigation_is_current():
                    return False
                self._workspace_generation = int(self._workspace_generation) + 1
                activation_generation = self._workspace_generation
            # Superseded initialization remains session-owned until it settles,
            # but must never delay this user-visible switch or publish into the
            # new generation.
            self._retire_workspace_task(self._workspace_context_task)
            self._workspace_context_task = None
            self._retire_workspace_task(self._workspace_mcp_task)
            self._workspace_mcp_task = None
            self._workspace_context = ctx
            self._workspace_root = project_path
            # Capability probes are scoped to the active workspace.  Invalidate
            # the previous projection, but let activation publish a pending
            # snapshot while the new probe runs in the background.
            self._sandbox_capability_payload = None
            if wait_for_initialize:
                publish_mcp_manager(None)
                await reload_workspace_mcp(project_path)
                if not activation_is_current():
                    await rollback_workspace()
                    return False
            else:
                # Never expose the previous workspace's MCP tools while the
                # new manager is being prepared. The preparation itself may
                # wait on config locks or external servers, so it is fully
                # background-owned in the non-blocking activation path.
                publish_mcp_manager(None)
                mcp_task = asyncio.create_task(begin_workspace_mcp(project_path))
                self._workspace_mcp_task = mcp_task

                def clear_mcp_task(completed: asyncio.Task[Any]) -> None:
                    if self._workspace_mcp_task is completed:
                        self._workspace_mcp_task = None

                mcp_task.add_done_callback(clear_mcp_task)

            # Register before scheduling the projection. A fast restore can
            # request capabilities before the worker has even started.
            pending_skills = (activation_generation, asyncio.Event())

            def finish_skill_refresh() -> None:
                pending_skills[1].set()
                if self._workspace_skill_refresh is pending_skills:
                    self._workspace_skill_refresh = None

            async def prepare_workspace_projection() -> None:
                """Finish non-index workspace projections for this generation."""

                try:
                    if not activation_is_current():
                        return
                    refresh_commands(project_path)
                    self._sync_runtime_skill_watch_roots(
                        project_path,
                        covered_by_workspace_watcher=project_path if self._session.is_connected else None,
                    )
                    skill_manager = self._session.skill_manager
                    if skill_manager is not None:
                        def discover_workspace_skills(source):
                            from backend.config import load_config_layer_stack

                            # A clone may hold the previous workspace's policy.
                            stack = load_config_layer_stack(cwd=project_path)
                            return source.snapshot(project_path, config_stack=stack, force_reload=True)

                        while True:
                            roots = skill_manager.runtime_roots
                            revision = roots.revision if roots is not None else None
                            source = skill_manager.clone_host_catalog(for_workspace_refresh=True)
                            skills = await to_thread_cancel_safe(discover_workspace_skills, source)
                            if not activation_is_current():
                                return
                            if self._session.skill_manager is not skill_manager:
                                break
                            if roots is skill_manager.runtime_roots and (roots is None or roots.revision == revision):
                                skill_manager.adopt_project_snapshot(skills)
                                break
                finally:
                    # Readers need only the catalog, never the index, MCP or hooks.
                    finish_skill_refresh()
                if not activation_is_current():
                    return
                await self._session._run_cwd_changed_hook(
                    old_cwd=old_workspace_root,
                    new_cwd=str(project_path),
                )
                if not activation_is_current():
                    return
                restart_file_watcher(project_path)

            async def prepare_workspace_projection_background() -> None:
                try:
                    await prepare_workspace_projection()
                except asyncio.CancelledError:
                    raise
                except Exception:
                    logger.warning(
                        "Workspace projection preparation failed for %s",
                        project_path,
                        exc_info=True,
                    )

            async def initialize_workspace() -> bool:
                projection_task: asyncio.Task[Any] | None = None
                try:
                    if not wait_for_initialize:
                        # Skill discovery, hooks, capability projection and
                        # workspace indexing all belong to the same retired
                        # generation, but none may delay conversation deletion
                        # or a normal conversation switch.
                        # Start the projection and the potentially slow index
                        # concurrently so a heavy skill catalog cannot delay
                        # the workspace context becoming usable.
                        projection_task = asyncio.create_task(
                            prepare_workspace_projection_background()
                        )
                    metadata = prepared_metadata if prepared_metadata is not None else await ctx.initialize()
                    if projection_task is not None:
                        await projection_task
                    if not activation_is_current():
                        if wait_for_initialize:
                            await rollback_workspace()
                        return False
                    if project_root:
                        record_recent_workspace_project(Path(project_root), metadata)
                        await self._session.send_payload(
                            list_workspace_recent_payload(),
                            log_context="workspace.recent.list",
                        )
                    if announce and project_root:
                        await self._session.send_payload(
                            workspace_imported_payload(
                                ctx,
                                metadata,
                                conversation_id=owner_conversation_id,
                                workspace_root=project_path,
                                request_id=request_id,
                            ),
                            log_context="workspace.imported",
                        )
                    return True
                except asyncio.CancelledError:
                    if projection_task is not None and not projection_task.done():
                        projection_task.cancel()
                        await asyncio.gather(projection_task, return_exceptions=True)
                    raise
                except Exception as exc:
                    if not activation_is_current():
                        if projection_task is not None and not projection_task.done():
                            projection_task.cancel()
                            await asyncio.gather(projection_task, return_exceptions=True)
                        return False
                    # Only roll back if this activation is still current. A
                    # newer switch may have replaced it while initialization
                    # was running and must not be overwritten by this failure.
                    # Background conversation activation has already committed
                    # the new owner/workspace projection. Rolling it back to a
                    # deleted or previously selected conversation would create
                    # a cross-conversation workspace mismatch, so rollback is
                    # reserved for the explicit, blocking activation contract.
                    if wait_for_initialize:
                        if projection_task is not None and not projection_task.done():
                            projection_task.cancel()
                            await asyncio.gather(projection_task, return_exceptions=True)
                        await rollback_workspace()
                    elif projection_task is not None:
                        # The non-blocking activation already committed the
                        # new workspace owner. Index failure must not suppress
                        # its independent skill/hook/watcher/capability
                        # projection or leave the session half-switched.
                        await projection_task
                    message = f"Failed to switch session workspace: {exc}"
                    if error_command:
                        from backend.ws.command_results import emit_command_error
                        await emit_command_error(self._session, error_command, message,
                            data={"conversation_id": owner_conversation_id, "workspace_root": str(project_path)})
                    else:
                        event = AgentEvent.error(message, recoverable=True)
                        event.data.update(conversation_id=owner_conversation_id, workspace_root=str(project_path))
                        await self._session.send_event(event)
                    return False

            if wait_for_initialize:
                await prepare_workspace_projection()
                return await initialize_workspace()
            else:
                self._workspace_skill_refresh = pending_skills
                context_task = asyncio.create_task(initialize_workspace())
                self._workspace_context_task = context_task

                def clear_context_task(completed: asyncio.Task[Any]) -> None:
                    # The generation may have been retired before its first step.
                    finish_skill_refresh()
                    if self._workspace_context_task is completed:
                        self._workspace_context_task = None

                context_task.add_done_callback(clear_context_task)
            return True
        except asyncio.CancelledError:
            if wait_for_initialize:
                await rollback_workspace()
            raise
        except Exception as exc:
            await rollback_workspace()
            message = f"Failed to switch session workspace: {exc}"
            if error_command:
                from backend.ws.command_results import emit_command_error
                await emit_command_error(self._session, error_command, message,
                    data={"conversation_id": owner_conversation_id, "workspace_root": str(project_path)})
            else:
                event = AgentEvent.error(message, recoverable=True)
                event.data.update(conversation_id=owner_conversation_id, workspace_root=str(project_path))
                await self._session.send_event(event)
            return False

    def _current_sandbox_capability_scope(self) -> tuple[Any, ...]:
        workspace = self.workspace_root_for_conversation()
        return (
            str(self._session.active_conversation_id or ""),
            workspace,
            self._session.permission_context,
        )

    def invalidate_sandbox_capabilities(self) -> None:
        if self._sandbox_capability_task is not None:
            retain_cleanup_task(self._sandbox_capability_task, self._retired_workspace_tasks)
        self._sandbox_capability_generation += 1
        self._sandbox_capability_task = None
        self._sandbox_capability_scope = None
        self._sandbox_capability_payload = None

    def schedule_runtime_capabilities(self, *, source: str) -> None:
        if self.is_shutting_down:
            return
        loop = asyncio.get_running_loop()
        task = loop.create_task(self.send_runtime_capabilities(source=source))
        retain_cleanup_task(task, self._retired_workspace_tasks)

    async def send_runtime_capabilities(self, *, source: str = "session", include_catalogs: bool = True) -> None:
        if self.is_shutting_down:
            return
        generation = self._workspace_generation
        workspace = self.workspace_root_for_conversation()
        # A switch changes the mount before it replaces the active record.
        # A queued capture can start in that gap, or finish after a remount
        # of the same path. Neither may rebind the session's MCP registry.
        if generation and workspace != self._workspace_root:
            return
        permission = self._session.permission_context
        scope = self._current_sandbox_capability_scope()

        def scope_is_current() -> bool:
            return (
                not self.is_shutting_down
                and generation == self._workspace_generation
                and scope == self._current_sandbox_capability_scope()
            )

        if not include_catalogs:
            from backend.config import load_config

            selection_config = self._session.config
            config = await to_thread_cancel_safe(load_config, cwd=workspace, resolve_credentials=False)
            if scope_is_current() and self._session.config is selection_config:
                await self._session.send_payload(
                    self._session.runtime_capabilities_payload(source=source, include_catalogs=False, config_snapshot=config),
                    log_context="runtime.capabilities",
                )
            return

        if self._sandbox_capability_scope != scope:
            self.invalidate_sandbox_capabilities()
            self._sandbox_capability_scope = scope
        try:
            if workspace:
                probe_task = self._sandbox_capability_task
                if self._sandbox_capability_payload is None and (
                    probe_task is None or probe_task.done()
                ):
                    self._sandbox_capability_generation += 1
                    probe_generation = self._sandbox_capability_generation
                    async def probe_and_publish() -> dict[str, Any]:
                        try:
                            result = await to_thread_cancel_safe(
                                sandbox_capability_for_context,
                                workspace,
                                permission,
                            )
                        except Exception as exc:
                            logger.debug("Sandbox capability probe failed: %s", exc)
                            result = {
                                "policy_configured": True,
                                "probe_status": "error",
                                "enforcement": "unknown",
                                "backend_available": False,
                                "backend": "unavailable",
                                "filesystem_isolated": False,
                                "network_isolated": False,
                                "deny_read_isolated": False,
                                "protected_paths_isolated": False,
                                "fail_closed": True,
                                "unavailable_action": "reject_command",
                                "reason": str(exc),
                            }
                        if (
                            probe_generation != self._sandbox_capability_generation
                            or not scope_is_current()
                        ):
                            return result
                        # A settled probe task owns a settled cache entry;
                        # deferred done callbacks must not gate publication.
                        self._sandbox_capability_payload = result
                        if self._session.is_connected:
                            self.schedule_runtime_capabilities(source="sandbox.probe")
                        return result

                    probe_task = asyncio.create_task(probe_and_publish())
                    self._sandbox_capability_task = probe_task

                # Workspace activation is latency-sensitive. Expose a pending
                # snapshot immediately and publish the probe result later.
                if self._sandbox_capability_payload is None and not source.startswith(
                    "workspace.activate"
                ):
                    result = await probe_task
                    if not scope_is_current() or probe_task is not self._sandbox_capability_task:
                        return
                    self._sandbox_capability_payload = result
        except Exception as exc:
            if not scope_is_current():
                return
            logger.debug("Sandbox capability probe failed: %s", exc)
            self._sandbox_capability_payload = {
                "policy_configured": True,
                "probe_status": "error",
                "enforcement": "unknown",
                "backend_available": False,
                "backend": "unavailable",
                "filesystem_isolated": False,
                "network_isolated": False,
                "deny_read_isolated": False,
                "protected_paths_isolated": False,
                "fail_closed": True,
                "unavailable_action": "reject_command",
                "reason": str(exc),
            }
        # Probe completion updates enforcement for the already selected scope.
        if source == "sandbox.probe":
            if not scope_is_current():
                return
            await self._session.send_payload({
                "type": "runtime.capabilities", "session_id": self._session.session_id,
                "source": source, "conversation_id": str(self._session.active_conversation_id or ""),
                "workspace_root": str(workspace or ""),
                "capabilities": {"permission": self._session._runtime_permission_payload()},
            }, log_context="runtime.capabilities")
            return
        manager = self._session.skill_manager
        selection_config = self._session.config

        def catalog_is_current() -> bool:
            return (
                scope_is_current()
                and self._session.config is selection_config
                and self._session.skill_manager is manager
            )

        pending = self._workspace_skill_refresh
        if manager is not None and source.startswith("workspace.activate") and pending and pending[0] == generation:
            # Wait for the detached scan, never for another reader. A cancelled
            # reader cannot cancel discovery. Recheck both ownership and the
            # current config stack so a policy change forces fresh discovery.
            await pending[1].wait()
            if not catalog_is_current():
                return

        def capture_catalogs():
            from backend.config import load_config
            from backend.commands.catalog import get_enabled_composer_command_catalog

            config = load_config(cwd=workspace, resolve_credentials=False)
            skills_snapshot = manager.snapshot(workspace, config_stack=config.config_layer_stack) if manager is not None else None
            commands = get_enabled_composer_command_catalog(workspace, resolve_active_workspace=False)
            return config, skills_snapshot, commands

        config, skills_snapshot, commands = await to_thread_cancel_safe(capture_catalogs)
        if not catalog_is_current():
            return
        if (
            skills_snapshot is not None
            and manager is not None
            and getattr(manager, "_is_snapshot", False)
            and workspace == self.workspace_root_for_conversation()
        ):
            from backend.skills.loader import SkillLoader

            if (
                isinstance(manager._loader, SkillLoader)
                and isinstance(skills_snapshot._loader, SkillLoader)
                and manager._loader._project_root != skills_snapshot._loader._project_root
            ):
                manager.adopt_project_snapshot(skills_snapshot)
        skills = skills_snapshot.list_all() if skills_snapshot is not None else None
        await self._session.send_payload(
            self._session.runtime_capabilities_payload(source=source, skill_catalog=skills,
                config_snapshot=config, composer_catalog=commands),
            log_context="runtime.capabilities",
        )

    def schedule_task_runtime_update(self) -> None:
        if self.is_shutting_down:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        existing = self._task_runtime_update_task
        self._task_runtime_update_pending = True
        if existing is not None and not existing.done():
            return
        async def publish_pending_updates() -> None:
            while self._task_runtime_update_pending:
                self._task_runtime_update_pending = False
                await self.send_task_runtime_update(include_capabilities=False)

        coroutine = publish_pending_updates()
        try:
            task = loop.create_task(coroutine)
        except RuntimeError:
            coroutine.close()
            return
        self._task_runtime_update_task = task

        def _clear_runtime_update(finished: asyncio.Task[None]) -> None:
            if self._task_runtime_update_task is finished:
                self._task_runtime_update_task = None

        task.add_done_callback(_clear_runtime_update)

    async def send_task_runtime_update(self, *, include_capabilities: bool = True) -> None:
        try:
            if not include_capabilities:
                data = {
                    "partial": True,
                    "session": self._session.runtime_snapshot(include_capabilities=False),
                }
            else:
                data = {"session": self._session.runtime_snapshot()}
            await self._session.send_event(
                AgentEvent(
                    type="task.update",
                    data=data,
                )
            )
        except Exception:
            logger.debug(
                "session %s task runtime update failed",
                self._session.session_id,
                exc_info=True,
            )

    def current_workspace_root(self) -> Path | None:
        """Return the workspace currently mounted by this session, if any."""
        owner = self._session.active_conversation_id
        if owner:
            target = self._session.conversation_repo.get_conversation_summary(owner)
            if target is not None:
                directory = self.workspace_root_for_conversation(target)
                if directory is None:
                    return None
                mounted = self._workspace_context.root_path if self._workspace_context is not None else self._workspace_root
                if mounted is None:
                    return None
                resolved_mounted = self._workspace_root if mounted == self._workspace_root else mounted.resolve()
                if directory != resolved_mounted:
                    return None
                return directory
        # Prefer workspace_context if available (for active conversation)
        workspace_context = self._workspace_context
        if workspace_context is not None:
            if workspace_context.root_path == self._workspace_root:
                return self._workspace_root
            resolved = workspace_context.root_path.resolve()
            self._workspace_root = resolved
            return resolved

        if self._workspace_root is not None:
            return self._workspace_root

        return None

    def workspace_path_for_conversation(self, conversation: Any | None = None) -> str:
        owner = self._session.active_conversation_id
        target = conversation if conversation is not None else self._session.conversation_repo.get_conversation_summary(owner) if owner else None
        if target is None:
            return ""
        # Browsing reads summary provenance only. Private record hydration is
        # asynchronous; an old thread without a recorded cwd stays unknown
        # until hydration or a real execution boundary establishes its owner.
        return str(target.execution_cwd or target.worktree_path or target.workspace_root or "").strip()

    def bind_execution_for_operation(self, conversation: Any, *, metadata_only: bool = False) -> Any:
        """Bind cwd/grants; metadata callers need no already-bound full record."""
        repository = self._session.conversation_repo
        if metadata_only:
            record = repository.get_conversation_summary(conversation.id)
            if not record.execution_cwd:
                # Old records may derive their original cwd from retained history.
                record = repository.get_conversation(conversation.id)
        else:
            record = repository.get_conversation(conversation.id)
        if not record.execution_cwd:
            actual_directory = Path.cwd().resolve()
            record = self._session.conversation_repo.bind_execution_cwd(record.id, str(actual_directory))
            if record.id == self._session.active_conversation_id:
                self._workspace_root = actual_directory
        self.share_execution_attachments(record)
        return record

    def share_execution_attachments(self, record: Any) -> None:
        if not record.workspace_root and not record.projectless_output_dir:
            # Old projectless uploads used the empty owner scope. Grant only
            # this same conversation's fixed cwd, keeping the original scope.
            self._session.attachment_store.share_for_conversation(record.id, record.id, record.execution_cwd, source_workspace_root="")
            self._session.artifact_store.share_for_conversation(record.id, record.id, record.execution_cwd, source_workspace_root="")

    def workspace_root_for_conversation(self, conversation: Any | None = None) -> Path | None:
        workspace_path = self.workspace_path_for_conversation(conversation)
        if not workspace_path:
            return None
        if workspace_path.startswith("file:"):
            return None
        candidate = Path(workspace_path).expanduser()
        if candidate == self._workspace_root:
            return self._workspace_root
        return candidate.resolve()

    def workspace_context_for_conversation(self, conversation: Any | None = None) -> Any | None:
        workspace_root = self.workspace_root_for_conversation(conversation)
        if workspace_root is None:
            return None
        workspace_context = self._workspace_context
        if workspace_context is not None and (
            workspace_context.root_path == workspace_root or workspace_context.root_path.resolve() == workspace_root
        ):
            return workspace_context
        return None

    async def on_project_index_invalidated(self, workspace_root: Path, instance_id: str, revision: int) -> None:
        if self.workspace_root_for_conversation() != workspace_root:
            return
        owner = str(self._session.active_conversation_id or "").strip()
        if not owner:
            return
        await self._session.send_payload({
            "type": "workspace.project_index.invalidated",
            "conversation_id": owner,
            "workspace_root": str(workspace_root),
            "index_instance_id": instance_id,
            "revision": revision,
        }, log_context="workspace.project_index.invalidated")

    async def on_file_changed(
        self,
        path: Path,
        event_type: str,
        *,
        workspace_root: Path | None = None,
        conversation_id: str = "",
    ):
        try:
            owner_workspace_root = workspace_root or self.current_workspace_root()
            if owner_workspace_root is None:
                raise RuntimeError("A file watcher event has no workspace owner")
            owner_workspace_root = owner_workspace_root.resolve()
            runtime_roots = getattr(getattr(self._session, "skill_manager", None), "runtime_roots", None)
            if runtime_roots is not None and hasattr(runtime_roots, "notify_watched_path_changed"):
                runtime_roots.notify_watched_path_changed(
                    path,
                    owner_id=f"session:{self._session.session_id}",
                    event_type=event_type,
                )
            owner_conversation_id = str(conversation_id or self._session.active_conversation_id or "").strip()
            if not owner_conversation_id:
                return
            try:
                relative_path = path.relative_to(owner_workspace_root).as_posix()
            except ValueError:
                relative_path = path.name
            await self._session.send_payload(
                {
                    "type": "file.changed",
                    "path": relative_path,
                    "event": event_type,
                    "conversation_id": owner_conversation_id,
                    "workspace_root": str(owner_workspace_root),
                },
                log_context="file.changed",
            )

            from backend.lsp.editor import editor_language_servers

            await editor_language_servers.notify_file_changes(
                owner_workspace_root,
                path,
                event_type,
            )

            from backend.preview.launcher import running_preview_processes

            active_previews = running_preview_processes(
                session_id=self._session.session_id,
                conversation_id=owner_conversation_id,
                workspace_root=owner_workspace_root,
            )
            for preview in active_previews:
                if not preview.is_active or not preview.effective_url:
                    continue
                await self._session.send_payload(
                    {
                        "type": "preview.refreshed",
                        "path": relative_path,
                        "url": preview.effective_url,
                        "conversation_id": owner_conversation_id,
                        "workspace_root": str(owner_workspace_root),
                    },
                    log_context="preview.refreshed",
                )

            from backend.agent.instruction_discovery import clear_guideline_cache, guideline_change_metadata

            guideline_change = guideline_change_metadata(path)
            if guideline_change is not None:
                logger.info("Guideline source changed, clearing guideline cache: %s", path)
                clear_guideline_cache()
                await self._session.send_payload(
                    {
                        "type": "guidelines.updated",
                        "message": "Project guidelines have been updated",
                        "conversation_id": owner_conversation_id,
                        "workspace_root": str(owner_workspace_root),
                        "path": relative_path,
                        "cache_cleared": True,
                        "effective_from": "next_turn",
                        "source_kind": guideline_change["source_kind"],
                        **(
                            {"parent_path": guideline_change["parent_path"]}
                            if guideline_change.get("parent_path")
                            else {}
                        ),
                    },
                    log_context="guidelines.updated",
                )
        except Exception as exc:
            logger.error("Error handling file change: %s", exc, exc_info=True)

    async def handle(self, *, connection_generation: int | None = None) -> None:
        active_generation = connection_generation or self._session.connection_generation
        if active_generation != self._session.connection_generation:
            return

        try:
            self.ensure_workspace_context_task()
            # Durable background-command reconciliation can inspect and reap
            # process state from the previous desktop instance. It must remain
            # owned by the session, but it cannot delay the first control-plane
            # projection or the user's next input.
            recovery_task = asyncio.create_task(
                self.recover_orphaned_background_commands(),
                name=f"background-recovery:{self._session.session_id}",
            )
            retain_cleanup_task(recovery_task, self._retired_workspace_tasks)
            from backend.services.mcp_service import get_mcp_status
            from backend.ws.mcp_projection import send_mcp_projection

            manager = self._session.mcp_manager
            mcp_status = get_mcp_status(manager) if manager is not None else []
            await send_mcp_projection(self._session, manager, {"type": "mcp_status", "servers": mcp_status})
            await self._session.send_llm_state(force=True)
            await self._session.command_dispatcher._replay_pending_client_commands(
                active_generation, replay_results=False
            )

            await self._session.command_dispatcher.run(active_generation)

        except WebSocketDisconnect:
            logger.info("session %s disconnected", self._session.session_id)
        except Exception as exc:
            logger.error("session %s failed: %s", self._session.session_id, exc, exc_info=True)
        finally:
            if active_generation == self._session.connection_generation:
                await self._session.artifact_store.flush()
                self._session.artifact_store.clear()

    def llm_borrower_tasks(self) -> frozenset[asyncio.Task[Any]]:
        """Actual model users, including independent memory maintenance."""
        return frozenset(task for owners in self._session._llm_adapter_leases.values()
            for task in owners if not task.done())

    async def _drain_llm_borrowers(self) -> None:
        deadline = asyncio.get_running_loop().time() + CANCELLATION_DRAIN_TIMEOUT_SECONDS
        current = asyncio.current_task()
        while borrowers := self.llm_borrower_tasks() - {current}:
            receipt = await cancel_and_drain_receipt(
                borrowers, timeout=deadline - asyncio.get_running_loop().time(),
                label="session model borrowers", owner=self._session.cleanup_tasks,
            )
            if receipt.pending:
                raise RuntimeError(f"Session {self._session.session_id} still owns {receipt.pending} model borrower(s)")

    async def retire_transport(self) -> None:
        """Retire connection-owned UI/RPC work while the original core lives."""
        session = self._session
        session.mark_disconnected()
        current = asyncio.current_task()
        tasks = {task for task in session.command_dispatcher.command_tasks
                 if task is not current and not task.done()}
        if tasks:
            await cancel_and_drain_receipt(
                tasks, timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="retired connection commands", owner=session.command_dispatcher.command_tasks,
            )
        # Hydration and workspace/MCP preparation can be borrowed by input
        # already accepted on Home. Those exact tasks leave with that core.
        if not session.ws_manager.core_borrows_reader_hydration(session):
            await session.conversation_runtime.shutdown()
        update = self._task_runtime_update_task
        if update is not None and update is not current and not update.done():
            await cancel_and_drain_receipt(
                [update], timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="retired connection runtime projection", owner=session.cleanup_tasks,
            )
        self._task_runtime_update_task = None
        self._task_runtime_update_pending = False
        if self.file_watcher and self.file_watcher.is_running():
            self.file_watcher.stop()
        self._sync_runtime_skill_watch_roots(None)
        from backend.preview import stop_preview_launches_for_session

        await session.terminal_manager.destroy_all()
        await stop_preview_launches_for_session(session.session_id)
        await session.event_outbox.drain_delivery()
        await session.event_outbox.drain_persistence()
        await session.artifact_store.flush()

    async def unload_conversation(self, conversation_id: str, *, reason: str) -> None:
        """Shut down one real core without closing another thread on its host."""
        session = self._session
        await session.run_manager.unwatch_conversation_notifications(conversation_id)
        await session.cancel_pending_approvals(reason=reason, conversation_id=conversation_id)
        await session.cancel_agent_runs(conversation_id=conversation_id, reason=reason)
        await session.run_manager.close_background_models(conversation_id)
        from backend.ws.model_prewarm import close_thread_model_sessions

        await close_thread_model_sessions(session, conversation_id)
        from backend.agent.runtime import default_runtime_if_initialized
        from backend.preview.launcher import stop_preview_launches_for_conversation

        runtime = default_runtime_if_initialized()
        if runtime is not None:
            stopped = await runtime.stop_subagent_tasks_for_conversation(conversation_id, reason=reason)
            if not stopped:
                raise RuntimeError(f"Subagents for {conversation_id} have not stopped")
        await session.conversation_runtime.close_code_store(conversation_id)
        await session.background_manager.destroy_for_conversation(conversation_id)
        await session.terminal_manager.destroy_sessions_for_conversation(conversation_id)
        await stop_preview_launches_for_conversation(conversation_id)
        guardian = session.__dict__.get("_conversation_guardian_hosts", {}).pop(conversation_id, None)
        if guardian is not None:
            await guardian.aclose()
        if session.ws_manager is None:
            store_identity = await to_thread_cancel_safe(session.conversation_repo.store_instance_id)
            thread = session.execution_contexts.thread_runtime_for(store_identity, conversation_id)
            if thread is not None:
                await thread.close_environments()
                session.execution_contexts.release_thread_runtime(thread)

    async def shutdown(self, *, reason: str = "session_shutdown") -> None:
        """Cancel and drain every resource owned by this websocket session."""
        self.is_shutting_down = True
        self._session.mark_disconnected()
        self._session.run_manager.stop_notification_wake_intake()
        current = asyncio.current_task()
        commands = {task for task in (self._session.command_dispatcher.execution_command_tasks
                    | self._session.command_dispatcher.command_tasks)
                    if task is not current and not task.done()}
        if commands:
            receipt = await cancel_and_drain_receipt(
                commands, timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="execution and connection command shutdown", owner=self._session.cleanup_tasks,
            )
            if receipt.pending:
                raise RuntimeError(f"Session {self._session.session_id} still owns {receipt.pending} command task(s)")
        from backend.ws.model_prewarm import release_prepared_model_context
        release_prepared_model_context(self._session)
        # Retirement stops execution, not admitted user work. Follow-ups,
        # inflight dispatches and unacknowledged steers are already durable;
        # cancellation cleanup restores the latter and closing the owner lease
        # below lets the next session recover them.
        self._workspace_generation += 1
        self._sandbox_capability_generation += 1
        await self._session.cancel_agent_runs(reason=reason)
        await self._session.run_manager.close_background_models()
        from backend.agent.runtime import default_runtime_if_initialized

        runtime = default_runtime_if_initialized()
        if runtime is not None:
            stopped = await runtime.stop_subagent_tasks_for_session(self._session.session_id, reason=reason)
            if not stopped:
                raise RuntimeError(f"Session {self._session.session_id} still owns running subagents")
        await self._session.conversation_runtime.close_code_stores()
        # A memory job can wake when its foreground turn ends. Cancel/drain
        # that exact lease owner before retiring its ModelRuntime/extensions
        # or closing the adapter it is about to use.
        await self._drain_llm_borrowers()
        # Run cancellation emits owned terminal notifications first.  The
        # state container is then the final cleanup authority for any waiter
        # whose owning task disappeared before it could run its own finally.
        self._session.turn_wait_state.clear_pending_waiters()
        self._session.approval_diff_cache.clear()
        for host in self._session.__dict__.get("_conversation_guardian_hosts", {}).values():
            await host.aclose()
        self._session.__dict__.get("_conversation_guardian_hosts", {}).clear()
        await self._session.run_manager.shutdown_notification_wakes()
        # Notification hooks are observational and session-owned. Drain them
        # before extension/session teardown so no hook runs against a retired
        # lifecycle generation.
        current = asyncio.current_task()
        notification_tasks = [
            task
            for task in list(self._session._notification_hook_tasks)
            if task is not current and not task.done()
        ]
        if notification_tasks:
            await cancel_and_drain_receipt(
                notification_tasks,
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="websocket notification hooks",
                owner=self._session._notification_hook_tasks,
            )
        retained_notification_tasks = {
            task for task in self._session._notification_hook_tasks
            if task is not current and not task.done()
        }
        self._session._notification_hook_tasks.intersection_update(retained_notification_tasks)
        background_tasks: set[asyncio.Task[Any]] = set(self._retired_workspace_tasks)
        for task in (
            self._workspace_context_task,
            self._workspace_mcp_task,
            self._sandbox_capability_task,
            self._session._extension_requested_shutdown_task,
        ):
            if task is not None:
                background_tasks.add(task)
        if background_tasks:
            await cancel_and_drain_receipt(
                background_tasks,
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="session workspace and capability tasks",
                owner=self._retired_workspace_tasks,
            )
            self._retired_workspace_tasks.intersection_update(
                task
                for task in self._retired_workspace_tasks
                if not task.done()
            )
        self._workspace_context_task = None
        self._workspace_mcp_task = None
        self._sandbox_capability_task = None
        self._session._extension_requested_shutdown_task = None
        try:
            await self._session.conversation_runtime.shutdown()
        except Exception:
            logger.debug("Failed to drain conversation hydration", exc_info=True)
        # MiniCode extension generations are session-owned. Shut them down only
        # after active turns have been cancelled so in-flight tool adapters are
        # never invalidated underneath a running turn.
        try:
            await await_with_deadline(
                self._session._shutdown_lifecycle_runtimes(reason),
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="MiniCode extension shutdown",
                owner=self._session.cleanup_tasks,
            )
        except Exception:
            logger.debug("Failed to shut down MiniCode extensions during session shutdown", exc_info=True)
        try:
            from backend.hooks.runtime import run_session_end_hook

            await await_with_deadline(
                run_session_end_hook(session_id=self._session.session_id, reason=reason),
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="session end hook shutdown",
                owner=self._session.cleanup_tasks,
            )
        except Exception:
            logger.debug("Failed to finalize session hooks during shutdown", exc_info=True)
        try:
            registry = getattr(self._session, "tool_registry", None)
            if registry is not None and callable(getattr(registry, "aclose", None)):
                await registry.aclose()
            cached_registries = getattr(self._session, "_conversation_tool_registries", None)
            if isinstance(cached_registries, dict):
                for conv_reg in list(cached_registries.values()):
                    if conv_reg is not None and conv_reg is not registry and callable(getattr(conv_reg, "aclose", None)):
                        await conv_reg.aclose()
        except Exception:
            logger.debug("Failed to close session tool registries during shutdown", exc_info=True)
        current = asyncio.current_task()
        command_dispatcher = self._session.command_dispatcher
        command_tasks = [
            task
            for task in command_dispatcher.command_tasks | self._session.execution_cleanup_tasks
            if task is not current and not task.done()
        ]
        if command_tasks:
            await cancel_and_drain_receipt(
                command_tasks,
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="websocket command tasks",
                owner=command_dispatcher.command_tasks,
            )
        command_dispatcher.prune_command_tasks()

        try:
            await await_with_deadline(
                self._session.task_manager.cancel_all_and_wait(),
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="managed task shutdown",
                owner=self._session.cleanup_tasks,
            )
        except Exception:
            logger.debug("Failed to drain managed tasks during session shutdown", exc_info=True)
        runtime_update_task = self._task_runtime_update_task
        if runtime_update_task is not None and runtime_update_task is not current:
            await cancel_and_drain_receipt(
                [runtime_update_task],
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="runtime update task",
                owner=self._session.cleanup_tasks,
            )
        self._task_runtime_update_task = None
        self._task_runtime_update_pending = False
        if self.file_watcher and self.file_watcher.is_running():
            self.file_watcher.stop()
        self._sync_runtime_skill_watch_roots(None)
        try:
            await await_with_deadline(
                self._session.terminal_manager.destroy_all(),
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="terminal shutdown",
                owner=self._session.cleanup_tasks,
            )
        except Exception as exc:
            # destroy_all/destroy_sessions_for_conversation raise naming the
            # shells whose exit was never proven. Terminals keep no durable
            # record, so a debug-level log was the only trace of a leaked
            # process tree.
            logger.error(
                "Terminals could not be proven stopped during session %s shutdown: %s",
                self._session.session_id,
                exc,
                exc_info=True,
            )
        try:
            from backend.preview import stop_preview_launches_for_session

            await await_with_deadline(
                stop_preview_launches_for_session(self._session.session_id),
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="preview shutdown",
                owner=self._session.cleanup_tasks,
            )
        except Exception as exc:
            # _stop_preview_processes raises with the surviving preview ids; a
            # dev server that outlives the session keeps writing to the
            # workspace.
            logger.error(
                "Previews could not be proven stopped during session %s shutdown: %s",
                self._session.session_id,
                exc,
                exc_info=True,
            )
        try:
            await await_with_deadline(
                self._session.background_manager.shutdown(),
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="background command shutdown",
                owner=self._session.cleanup_tasks,
            )
        except Exception as exc:
            logger.error(
                "Background commands could not be proven stopped during session %s shutdown: %s",
                self._session.session_id,
                exc,
                exc_info=True,
            )
        from backend.ws.agent_runner import _clear_session_llm_cache

        await self._drain_llm_borrowers()
        # The existing lease release callback closes retired adapters only
        # after their last real owner settles. Never force-clear that graph.
        _clear_session_llm_cache(self._session)
        closing = tuple(self._session._llm_close_tasks)
        if closing:
            done, pending = await asyncio.wait(closing, timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS)
            for task in done:
                task.result()
            if pending:
                raise RuntimeError(f"Session {self._session.session_id} still owns {len(pending)} closing model adapter(s)")
        if self._session.ws_manager is None:
            for thread in self._session.execution_contexts.thread_runtimes():
                await thread.close_environments()
                self._session.execution_contexts.release_thread_runtime(thread)
        try:
            await self._session.event_outbox.drain_delivery()
            await self._session.event_outbox.drain_persistence()
        finally:
            try:
                await self._session.artifact_store.aclose()
            finally:
                self._session.artifact_store.clear()
                self._session.run_manager.close_durable_queue()
        # Reconnection keeps the session alive. Only final shutdown releases
        # the in-process turns, after their last messages have been delivered.
        from backend.agent.runtime import default_runtime_if_initialized

        repo = self._session.conversation_repo
        for owner in repo.live_ephemeral_ids():
            if await to_thread_cancel_safe(repo.release_ephemeral, owner):
                runtime = default_runtime_if_initialized()
                if runtime is not None:
                    runtime.release_ephemeral_runs(owner)
