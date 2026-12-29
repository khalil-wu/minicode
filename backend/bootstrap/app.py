from __future__ import annotations

import asyncio
import logging
import os
import time
import weakref
from collections.abc import Awaitable, Callable
from inspect import Parameter, signature
from pathlib import Path
from typing import Any

from backend.config import DATA_ROOT, AppConfig, load_config
from backend.async_cleanup import (
    CANCELLATION_DRAIN_TIMEOUT_SECONDS, cancel_and_drain_receipt,
    cancel_and_retire, raise_collected_errors, retain_cleanup_task, to_thread_cancel_safe,
)
from backend.memory.file_memory import FileMemory
from backend.memory.manager import MemoryManager
from backend.mcp import MCP_MANAGER_UNSET
from backend.permissions.checker import PermissionChecker
from backend.tools.registry import ToolRegistry

logger = logging.getLogger(__name__)

_STARTUP_STEP_TIMEOUT_SECONDS = 8.0
_STARTUP_TIMED_OUT = object()
_WORKSPACE_ROOT_UNSET = object()


class _MCPServerInteractionCancelled(Exception):
    """Raised when the MCP server cancels an in-flight elicitation request."""


async def _with_startup_timeout(label: str, awaitable: Awaitable[Any], timeout: float = _STARTUP_STEP_TIMEOUT_SECONDS) -> Any:
    try:
        return await asyncio.wait_for(awaitable, timeout=timeout)
    except TimeoutError:
        logger.warning("%s init timed out after %.1fs; continuing without it", label, timeout)
        return _STARTUP_TIMED_OUT


async def _to_thread_with_timeout(label: str, func: Callable[[], Any], timeout: float = _STARTUP_STEP_TIMEOUT_SECONDS) -> Any:
    return await _with_startup_timeout(label, asyncio.to_thread(func), timeout=timeout)


class AppBootstrap:
    """Central composition root for shared backend services."""

    def __init__(
        self,
        *,
        build_tool_registry: Callable[..., ToolRegistry],
        build_status_payload: Callable[[], dict[str, Any]] | None = None,
        create_session_llm: Callable[..., Any],
        ws_manager: Any,
        on_mcp_status_change: Callable[[str, Any], Awaitable[None]],
        on_mcp_oauth_login_completed: Callable[[Any, dict[str, Any]], Awaitable[None]] | None = None,
        status_cache_ttl_seconds: float = 5.0,
    ) -> None:
        self._build_tool_registry = build_tool_registry
        self._build_status_payload = build_status_payload
        self._create_session_llm = create_session_llm
        self.ws_manager = ws_manager
        self._on_mcp_status_change = on_mcp_status_change
        self._on_mcp_oauth_login_completed = on_mcp_oauth_login_completed
        callback_parameters = signature(on_mcp_status_change).parameters.values()
        self._mcp_status_accepts_owner = any(
            parameter.kind == Parameter.VAR_POSITIONAL for parameter in callback_parameters
        ) or sum(
            parameter.kind in (Parameter.POSITIONAL_ONLY, Parameter.POSITIONAL_OR_KEYWORD)
            for parameter in callback_parameters
        ) >= 3
        self._status_cache_ttl_seconds = status_cache_ttl_seconds

        self.config: AppConfig | None = None
        self.environment_manager: Any | None = None
        self.mcp_manager: Any | None = None
        from backend.mcp.app_runtime import MCPAppRuntime

        self.mcp_apps = MCPAppRuntime(
            repository_resolver=self._resolve_mcp_app_repository,
            manager_resolver=self._resolve_mcp_app_manager,
            session_resolver=self._resolve_mcp_app_session_id,
        )
        self._mcp_managers: dict[str, Any] = {}
        self._mcp_start_tasks: dict[str, asyncio.Task[Any]] = {}
        self._mcp_reload_tasks: set[asyncio.Task[Any]] = set()
        self._mcp_reload_owners: dict[asyncio.Task[Any], Any] = {}
        self._mcp_shutting_down = False
        self._mcp_manager_lock = asyncio.Lock()
        self.skill_manager: Any | None = None
        self.runtime_skill_roots: Any | None = None
        self.skill_executor: Any | None = None
        self.file_memory: Any | None = None
        self.memory_manager: Any | None = None
        self._status_cache_payload: dict[str, Any] | None = None
        self._status_cache_expires_at = 0.0
        self.task_scheduler: Any | None = None
        self._pr_monitor_task: asyncio.Task[None] | None = None
        self._sandbox_probe_task: asyncio.Task[bool] | None = None
        self._lifecycle_cleanup_waiters: set[asyncio.Task[Any]] = set()
        self.shutdown_errors: list[BaseException] = []
        self._tool_registries: weakref.WeakSet[Any] = weakref.WeakSet()
        from backend.application_network import ApplicationNetworkController
        self.application_network = ApplicationNetworkController()

    async def startup(self) -> None:
        from backend.agent.conversation_query_guard import conversation_query_guards

        conversation_query_guards().open_admission()
        from backend.permissions.profiles import refresh_native_os_sandbox

        # Capability discovery may invoke a container CLI. Warm its cache in
        # parallel with normal startup so session snapshots remain nonblocking.
        self._sandbox_probe_task = asyncio.create_task(
            to_thread_cancel_safe(refresh_native_os_sandbox)
        )
        from backend.application_network import bind_application_network_owner, application_http_ssl_context
        bind_application_network_owner(self.application_network)
        # CA parsing takes hundreds of milliseconds on Windows. Prepare the
        # shared verified context off the event loop while services start.
        http_tls_warmup = asyncio.create_task(to_thread_cancel_safe(application_http_ssl_context))
        self.config = self.application_network.load_config(load_config)
        from backend.config import STATE_ROOT
        from backend.environments.manager import EnvironmentManager
        from backend.workspace.executor_local import LocalExecutionEnvironmentBackend

        self.environment_manager = EnvironmentManager(STATE_ROOT,
            local_backend=LocalExecutionEnvironmentBackend())
        self.application_network.bind_native_runtime(self.environment_manager.network_runtime)

        try:
            from backend.ws.client_command_log import cleanup_stale_client_command_logs
            from backend.ws.event_log import cleanup_stale_replay_logs
            from backend.ws.fork_registry import cleanup_empty_fork_registries

            cleanup_result = await _to_thread_with_timeout(
                "Websocket session log cleanup",
                lambda: (
                    cleanup_stale_replay_logs(DATA_ROOT / "ws-event-log"),
                    cleanup_stale_client_command_logs(DATA_ROOT / "client-command-log"),
                    cleanup_empty_fork_registries(DATA_ROOT / "forks"),
                ),
            )
            if cleanup_result is not _STARTUP_TIMED_OUT:
                replay_logs, command_logs, empty_forks = cleanup_result
                if replay_logs or command_logs or empty_forks:
                    logger.info(
                        "Cleaned stale websocket session logs: replay=%d command=%d empty_forks=%d",
                        replay_logs,
                        command_logs,
                        empty_forks,
                    )
        except Exception as exc:
            logger.warning("Websocket session log cleanup failed: %s", exc)

        try:
            self.file_memory = FileMemory(version=self.config.memories.version,
                initialize=self.config.feature_flags.enabled("memories"))
            self.memory_manager = MemoryManager(self.file_memory)
            logger.info("File memory is ready")
        except Exception as exc:
            logger.warning("File memory init failed: %s", exc)

        try:
            from backend.plugins.bundled_policy import sync_bundled_plugins_when_missing
            from backend.workspace.state import get_explicit_active_workspace_root

            bundled_sync = await _with_startup_timeout(
                "Bundled plugin auto-install",
                sync_bundled_plugins_when_missing(
                    workspace_root=get_explicit_active_workspace_root(),
                ),
            )
            if bundled_sync is not _STARTUP_TIMED_OUT and isinstance(bundled_sync, dict) and bundled_sync.get("installed"):
                logger.info("Auto-installed bundled plugins: %s", ", ".join(bundled_sync["installed"]))
        except Exception as exc:
            logger.warning("Bundled plugin auto-install failed: %s", exc)

        try:
            from backend.skills.executor import SkillExecutor
            from backend.skills.loader import SkillLoader
            from backend.skills.manager import SkillManager
            from backend.skills.runtime_roots import RuntimeSkillRoots

            loader = SkillLoader()
            self.runtime_skill_roots = RuntimeSkillRoots(self._skills_changed)
            self.skill_manager = SkillManager(
                loader=loader,
                runtime_roots=self.runtime_skill_roots,
            )
            self.skill_manager.discover()
            self.skill_executor = SkillExecutor(self.skill_manager)
            logger.info("Skills are ready")
        except Exception as exc:
            logger.warning("Skills init failed: %s", exc)

        try:
            from backend.workspace.state import get_explicit_active_workspace_root

            initial_workspace = get_explicit_active_workspace_root()
            if initial_workspace is not None:
                # Projectless chats retain their global MCP owner even when
                # startup opens a project. Prepare it without waiting on its
                # external servers before activating the initial workspace.
                await self._prepare_mcp_manager(None, activate=False)
            # Bind the workspace owner immediately and let external MCP
            # servers finish their own startup in the background.  The app
            # server must become available before a slow or unavailable
            # optional server finishes its initialize handshake; individual
            # turns still await required readiness through their captured
            # manager and preserve the same error projection.
            _manager, ready_task = await self.begin_mcp_workspace_activation(
                initial_workspace,
            )

            def report_mcp_startup(completed: asyncio.Task[Any]) -> None:
                try:
                    completed.result()
                except asyncio.CancelledError:
                    return
                except Exception:
                    logger.warning("MCP manager background startup failed", exc_info=True)

            ready_task.add_done_callback(report_mcp_startup)
            logger.info("MCP manager bound; external startup continues in background")
        except Exception as exc:
            logger.warning("MCP init failed: %s", exc)

        try:
            from backend.hooks.manager import HookManager, set_hook_manager
            from backend.config import SETTINGS_FILE
            from pathlib import Path
            import json

            settings_data: dict[str, Any] = {}
            if SETTINGS_FILE.exists():
                with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
                    settings_data = json.load(f)
            project_root = Path(SETTINGS_FILE).resolve().parent if SETTINGS_FILE.exists() else None
            hook_mgr = HookManager.from_settings(settings_data, workspace_root=project_root)
            set_hook_manager(hook_mgr)
            hook_count = len(hook_mgr.pre_tool) + len(hook_mgr.post_tool)
            if hook_count:
                logger.info("Hooks loaded: %d pre_tool, %d post_tool", len(hook_mgr.pre_tool), len(hook_mgr.post_tool))
        except Exception as exc:
            logger.warning("Hooks init failed: %s", exc)

        try:
            from backend.tasks.scheduler import get_global_scheduler
            self.task_scheduler = get_global_scheduler(on_fire=self._run_scheduled_task)
            self.task_scheduler.set_heartbeat_gate(self._heartbeat_block_reason)
            self.task_scheduler.set_on_change(self._broadcast_scheduled_task_state)
            await self.task_scheduler.start()
            logger.info("Task scheduler is ready")
        except Exception as exc:
            logger.warning("Task scheduler init failed: %s", exc)

        # Import the complete WebSocket command surface while the backend is
        # booting. The first renderer connection must not pay the one-time
        # import cost for terminal, preview, MCP, diff and guardian handlers.
        from backend.commands import slash_commands as _slash_commands
        from backend.ws import handlers as _ws_handlers
        _ = _slash_commands, _ws_handlers

        await http_tls_warmup
        self._pr_monitor_task = asyncio.create_task(self._run_pr_automation_monitor())

    async def _run_scheduled_task(self, task: Any, run: Any) -> dict[str, Any]:
        from backend.services.scheduled_task_runner import run_scheduled_task

        return await run_scheduled_task(
            task,
            run,
            bootstrap=self,
            bind_conversation=self.task_scheduler.bind_run_conversation,
        )

    def _heartbeat_block_reason(self, task: Any, *, manual: bool) -> str | None:
        from backend.services.scheduled_task_runner import heartbeat_block_reason

        return heartbeat_block_reason(task, bootstrap=self, manual=manual)

    def begin_drain(self) -> None:
        from backend.agent.conversation_query_guard import conversation_query_guards

        conversation_query_guards().begin_drain()

    async def _skills_changed(self) -> None:
        from backend.agent.message import AgentEvent
        from backend.api._state import invalidate_status_cache

        invalidate_status_cache()
        await self.ws_manager.broadcast_event(AgentEvent("skills/changed", {}))

    async def _scoped_scheduler_workspace_root(self, session: Any) -> str:
        lifecycle = getattr(session, "session_lifecycle", None)
        if lifecycle is None:
            return ""
        current_getter = getattr(lifecycle, "current_workspace_root", None)
        mounted = current_getter() if callable(current_getter) else None
        if mounted is not None:
            return str(mounted).strip()

        active_id = str(getattr(session, "active_conversation_id", "") or "").strip()
        if not active_id:
            return ""

        workspace_context = getattr(lifecycle, "workspace_context", None)
        session_mounted = (
            getattr(workspace_context, "root_path", None)
            if workspace_context is not None
            else getattr(lifecycle, "workspace_root", None)
        )
        if session_mounted is None or str(session_mounted).startswith("file:"):
            return ""

        repository = getattr(session, "conversation_repo", None)
        target = repository.get_conversation_summary(active_id) if repository is not None else None
        if target is None or not getattr(target, "git_isolated", False):
            return ""

        root_for_conv = getattr(lifecycle, "workspace_root_for_conversation", None)
        directory = root_for_conv(target) if callable(root_for_conv) else None
        if directory is None:
            return ""

        try:
            resolved_mounted = Path(session_mounted).expanduser().resolve()
            project_id = str(getattr(target, "project_id", "") or "").strip()
            if project_id and not project_id.startswith("file:"):
                if Path(project_id).expanduser().resolve() == resolved_mounted:
                    return str(resolved_mounted)
            from backend.services.workspace_service import main_worktree_root

            target_dir = Path(directory).expanduser()
            same_repo = await asyncio.to_thread(
                lambda: main_worktree_root(target_dir) == main_worktree_root(resolved_mounted)
            )
            return str(resolved_mounted) if same_repo else ""
        except (OSError, RuntimeError, ValueError):
            return ""

    async def _broadcast_scheduled_task_state(self) -> None:
        if self.task_scheduler is None:
            return
        from contextlib import nullcontext

        from backend.agent.message import AgentEvent
        from backend.services.scheduler_service import list_scheduled_tasks

        sessions = list(getattr(self.ws_manager, "_sessions", {}).values())
        for session in sessions:
            if not session.is_connected:
                continue
            try:
                outbox = getattr(session, "event_outbox", None)
                command_scope = (
                    outbox.bind_client_command("", "")
                    if outbox is not None and hasattr(outbox, "bind_client_command")
                    else nullcontext()
                )
                with command_scope:
                    await session.send_event(AgentEvent("scheduler.changed", {}))
                    active_conversation_id = str(getattr(session, "active_conversation_id", "") or "").strip()
                    workspace_root = await self._scoped_scheduler_workspace_root(session)
                    if workspace_root and active_conversation_id:
                        snapshot = list_scheduled_tasks(
                            self.task_scheduler,
                            workspace_root=workspace_root,
                            target_conversation_id=active_conversation_id,
                        )
                        payload = {
                            "type": "scheduler.list",
                            "tasks": snapshot.tasks,
                            "runs": snapshot.runs,
                            "conversation_id": active_conversation_id,
                            "workspace_root": workspace_root,
                        }
                        await session.send_payload(payload, log_context="scheduler.list")
                    await session.send_conversation_list()
            except Exception:
                logger.debug("Failed to broadcast scheduler update", exc_info=True)

    async def _run_pr_automation_monitor(self) -> None:
        """Poll enabled workspaces so Auto-fix does not depend on an open panel."""
        try:
            while True:
                await asyncio.sleep(60)
                await self._poll_pr_automation_once()
        except asyncio.CancelledError:
            return

    async def _poll_pr_automation_once(self) -> None:
        """Poll each connected workspace once, even when several windows use it."""

        from pathlib import Path

        from backend.services.workspace_service import read_pr_automation
        from backend.ws.handlers.workspace import handle_git_pr_status

        sessions_by_workspace: dict[str, Any] = {}
        for session in list(getattr(self.ws_manager, "_sessions", {}).values()):
            if not session.is_connected:
                continue
            try:
                raw_root = session.session_lifecycle.current_workspace_root()
                if raw_root is None:
                    continue
                workspace_key = os.path.normcase(
                    str(Path(raw_root).expanduser().resolve(strict=False))
                )
                sessions_by_workspace.setdefault(workspace_key, session)
            except (OSError, ValueError):
                logger.debug("PR automation ignored an invalid workspace", exc_info=True)

        for session in sessions_by_workspace.values():
            try:
                workspace_root = session.session_lifecycle.current_workspace_root()
                if workspace_root is None:
                    continue
                if not read_pr_automation(workspace_root).get("auto_fix"):
                    continue
                await handle_git_pr_status(session, {})
            except Exception:
                logger.debug("PR automation poll failed", exc_info=True)

    async def shutdown(self) -> None:
        self.begin_drain()
        self._mcp_shutting_down = True
        for manager in dict.fromkeys(self._mcp_managers.values()):
            manager.begin_shutdown()
        try:
            if self.runtime_skill_roots is not None:
                await self.runtime_skill_roots.aclose()
            await self.mcp_apps.aclose()
            if self._sandbox_probe_task is not None:
                if not self._sandbox_probe_task.done():
                    self._sandbox_probe_task.cancel()
                try:
                    await self._sandbox_probe_task
                except asyncio.CancelledError:
                    pass
                except Exception as exc:
                    logger.debug("Sandbox capability probe error (harmless): %s", exc)
                self._sandbox_probe_task = None
            if self._pr_monitor_task is not None:
                self._pr_monitor_task.cancel()
                try:
                    await self._pr_monitor_task
                except asyncio.CancelledError:
                    pass
                except Exception:
                    logger.warning("PR automation monitor stopped with an error", exc_info=True)
                self._pr_monitor_task = None
            try:
                from backend.memory.generation import drain_memory_background_tasks

                pending_memory = await drain_memory_background_tasks(timeout=5.0)
                if pending_memory:
                    logger.warning(
                        "Memory shutdown drain left %d worker(s) pending",
                        len(pending_memory),
                    )
            except Exception as exc:
                logger.debug("Memory worker shutdown error (continuing): %s", exc)
            if self.task_scheduler:
                try:
                    await self.task_scheduler.stop()
                except Exception as exc:
                    logger.debug("Task scheduler stop error (harmless): %s", exc)
            try:
                from backend.services.chat_api_service import _REST_LIFECYCLE_CLEANUP_WAITERS

                rest_waiters = set(self._lifecycle_cleanup_waiters) | set(_REST_LIFECYCLE_CLEANUP_WAITERS)
                if rest_waiters:
                    await cancel_and_drain_receipt(
                        rest_waiters,
                        timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                        label="REST lifecycle cleanup waiters",
                        owner=self._lifecycle_cleanup_waiters,
                    )
            except Exception as exc:
                logger.debug("REST cleanup waiters shutdown error: %s", exc)
            pending_starts = list(self._mcp_start_tasks.values())
            for task in pending_starts:
                if not task.done():
                    task.cancel()
            if pending_starts:
                await asyncio.gather(*pending_starts, return_exceptions=True)
            self._mcp_start_tasks.clear()
            reload_receipt = await cancel_and_drain_receipt(self._mcp_reload_tasks,
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS, label="MCP configuration reloads",
                owner=self._mcp_reload_tasks)
            if reload_receipt.pending:
                logger.warning("MCP shutdown retains %d configuration reload(s)", reload_receipt.pending)
            managers = list(dict.fromkeys(self._mcp_managers.values()))
            if managers:
                results = await asyncio.gather(
                    *(manager.stop_all() for manager in managers),
                    return_exceptions=True,
                )
                for manager, result in zip(managers, results):
                    if isinstance(result, BaseException):
                        logger.warning(
                            "MCP manager shutdown is incomplete; retaining its owner",
                            exc_info=(type(result), result, result.__traceback__),
                        )
                        continue
                    if any(owner is manager and not task.done() for task, owner in self._mcp_reload_owners.items()):
                        logger.warning("MCP manager still owns a pending configuration reload; retaining its owner")
                        continue
                    for key, registered in list(self._mcp_managers.items()):
                        if registered is manager:
                            self._mcp_managers.pop(key)
                    if self.mcp_manager is manager:
                        self.mcp_manager = None
                logger.info("MCP shutdown finished with %d owner(s) pending", len(self._mcp_managers))
            try:
                from backend.lsp.client import get_lsp_manager

                await get_lsp_manager().shutdown_all()
                logger.info("LSP manager stopped")
            except Exception as exc:
                logger.debug("LSP manager stop error (harmless): %s", exc)
            shutdown_errors: list[BaseException] = []
            try:
                from backend.workspace.project_index_runtime import project_index_runtime

                await project_index_runtime.shutdown()
            except BaseException as exc:
                shutdown_errors.append(exc)
                logger.warning("Project index runtime shutdown error", exc_info=True)
            execution_contexts = getattr(getattr(self, "ws_manager", None), "execution_contexts", None)
            if execution_contexts is not None:
                threads = list(execution_contexts.thread_runtimes())
                if threads:
                    results = await asyncio.gather(
                        *(thread.close_environments() for thread in threads),
                        return_exceptions=True,
                    )
                    for thread, result in zip(threads, results):
                        if isinstance(result, BaseException):
                            shutdown_errors.append(result)
                            logger.warning(
                                "Thread runtime shutdown failed for conversation %s; retaining owner",
                                getattr(thread, "conversation_id", "<unknown>"),
                                exc_info=(type(result), result, result.__traceback__),
                            )
                            continue
                        try:
                            execution_contexts.release_thread_runtime(thread)
                        except BaseException as exc:
                            shutdown_errors.append(exc)
                            logger.warning(
                                "Thread runtime release failed for conversation %s; retaining owner",
                                getattr(thread, "conversation_id", "<unknown>"),
                                exc_info=(type(exc), exc, exc.__traceback__),
                            )
            if self.environment_manager is not None:
                try:
                    await self.environment_manager.close()
                except BaseException as exc:
                    shutdown_errors.append(exc)
                    logger.warning("Environment manager shutdown failed; retaining owner", exc_info=True)
                else:
                    self.environment_manager = None
            try:
                from backend.lsp.editor import editor_language_servers
                await editor_language_servers.shutdown()
            except (RuntimeError, OSError) as exc:
                logger.error("Editor language servers could not stop: %s", exc)
            try:
                from backend.preview.launcher import stop_all_preview_launches

                await stop_all_preview_launches()
                logger.info("Preview processes stopped")
            except Exception as exc:
                logger.debug("Preview shutdown error (harmless): %s", exc)
            try:
                from backend.workspace.environment_setup import shutdown_environment_setups

                await shutdown_environment_setups()
            except Exception as exc:
                logger.debug("Environment setup shutdown error (harmless): %s", exc)
            try:
                from backend.official_agents import codex_pool

                if codex_pool._DEFAULT_POOL is not None:
                    await codex_pool._DEFAULT_POOL.aclose()
            except Exception as exc:
                logger.debug("Codex daemon pool shutdown error (harmless): %s", exc)
            registries = list(self._tool_registries)
            if registries:
                await asyncio.gather(*(reg.aclose() for reg in registries if callable(getattr(reg, "aclose", None))), return_exceptions=True)
            self.shutdown_errors = list(shutdown_errors)
            raise_collected_errors("Application shutdown encountered cleanup error(s)", shutdown_errors)
        finally:
            # The hook manager is process-global. Leaving a test/application
            # instance installed leaks hooks into the next bootstrap and can
            # execute stale or incomplete manager implementations.
            from backend.hooks.manager import set_hook_manager

            set_hook_manager(None)
            from backend.application_network import release_application_network_owner
            self.application_network.invalidate()
            release_application_network_owner(self.application_network)

    def refresh_config(self) -> AppConfig:
        self.config = self.application_network.load_config(load_config)
        return self.config

    def create_tool_registry(
        self,
        artifact_store: Any,
        *,
        workspace_root: str | Path | None | object = _WORKSPACE_ROOT_UNSET,
        config: AppConfig | None = None,
        mcp_manager: Any = MCP_MANAGER_UNSET,
    ) -> ToolRegistry:
        from backend.workspace.state import get_explicit_active_workspace_root

        if workspace_root is _WORKSPACE_ROOT_UNSET:
            resolved_workspace_root = get_explicit_active_workspace_root()
        elif workspace_root is None:
            resolved_workspace_root = None
        else:
            resolved_workspace_root = Path(workspace_root).expanduser().resolve()
        effective_config = config or load_config(cwd=resolved_workspace_root)
        registry = self._build_tool_registry(
            artifact_store,
            workspace_root=resolved_workspace_root,
            config=effective_config,
            llm_provider=lambda: self.create_llm(config=effective_config),
            mcp_manager=(
                self.get_mcp_manager_for_workspace(resolved_workspace_root)
                if mcp_manager is MCP_MANAGER_UNSET else mcp_manager
            ),
        )
        self._tool_registries.add(registry)
        return registry

    @staticmethod
    def _mcp_workspace_key(workspace_root: str | Path | None) -> str:
        from backend.owner_scope import canonical_workspace_root

        return canonical_workspace_root(workspace_root) or "<projectless>"

    async def _handle_scoped_mcp_status_change(
        self,
        manager: Any,
        server_name: str,
        status: Any,
    ) -> None:
        callback = self._on_mcp_status_change
        if self._mcp_status_accepts_owner:
            await callback(server_name, status, manager)
        elif manager is self.mcp_manager:
            await callback(server_name, status)

    def _resolve_mcp_app_repository(self, conversation_id: str) -> Any | None:
        from backend.conversations.repository import ConversationRepository

        manager = self.ws_manager
        if manager is not None:
            ecs = getattr(manager, "execution_contexts", None)
            context_for = getattr(ecs, "context_for", None)
            if callable(context_for):
                ctx = context_for(conversation_id)
                if ctx is not None:
                    repo = getattr(getattr(ctx, "host", None), "conversation_repo", None)
                    if repo is not None:
                        return repo
            iter_sessions = getattr(manager, "iter_sessions", None)
            sessions = (
                list(iter_sessions())
                if callable(iter_sessions)
                else list(getattr(manager, "_sessions", {}).values())
            )
            fallback_repo = None
            for session in sessions:
                repo = getattr(session, "conversation_repo", None)
                if repo is None:
                    continue
                if fallback_repo is None:
                    fallback_repo = repo
                get_summary = getattr(repo, "get_conversation_summary", None)
                if callable(get_summary) and get_summary(conversation_id) is not None:
                    return repo
            manager_repo = getattr(manager, "conversation_repo", None)
            if manager_repo is not None:
                return manager_repo
            if fallback_repo is not None:
                return fallback_repo
        return ConversationRepository()

    def _resolve_mcp_app_session_id(self, conversation_id: str) -> str:
        manager = self.ws_manager
        if manager is None:
            return ""
        iter_sessions = getattr(manager, "iter_sessions", None)
        sessions = (
            list(iter_sessions())
            if callable(iter_sessions)
            else list(getattr(manager, "_sessions", {}).values())
        )
        for session in sessions:
            if not getattr(session, "is_connected", False):
                continue
            if getattr(session, "active_conversation_id", "") == conversation_id:
                return str(getattr(session, "session_id", "") or "")
        for session in sessions:
            if getattr(session, "is_connected", False):
                return str(getattr(session, "session_id", "") or "")
        return ""

    async def _resolve_mcp_app_manager(self, workspace_root: Path | None) -> Any | None:
        if self._mcp_shutting_down:
            return None
        return await self.ensure_mcp_manager(workspace_root)

    def _new_mcp_manager(self, workspace_root: Path | None) -> Any:
        from backend.mcp.manager import MCPServerManager

        async def on_status_change(server_name: str, status: Any) -> None:
            await self._handle_scoped_mcp_status_change(manager, server_name, status)

        async def on_oauth_login_completed(payload: dict[str, Any]) -> None:
            if self._on_mcp_oauth_login_completed is not None:
                await self._on_mcp_oauth_login_completed(manager, payload)

        config = load_config(cwd=workspace_root, resolve_credentials=False)
        manager = MCPServerManager(
            on_status_change=on_status_change,
            on_oauth_login_completed=on_oauth_login_completed,
            elicitation_handler=self._handle_mcp_elicitation,
            workspace_root=workspace_root,
            optional_startup_grace_ms=config.mcp_optional_startup_grace_ms, feature_flags=config.feature_flags,
        )
        return manager

    async def ensure_mcp_manager(
        self,
        workspace_root: str | Path | None,
        *,
        activate: bool = False,
        reload: bool = False,
    ) -> Any:
        """Return the session MCP owner bound to one explicit workspace."""

        manager, key, start_task = await self._prepare_mcp_manager(
            workspace_root,
            activate=activate,
        )
        return await self._await_mcp_manager_ready(
            manager,
            key,
            start_task,
            reload=reload,
        )

    async def _prepare_mcp_manager(
        self,
        workspace_root: str | Path | None,
        *,
        activate: bool,
    ) -> tuple[Any, str, asyncio.Task[Any] | None]:
        """Bind the workspace owner without waiting for external servers."""

        resolved_root = (
            Path(workspace_root).expanduser().resolve()
            if workspace_root is not None and str(workspace_root).strip()
            else None
        )
        key = self._mcp_workspace_key(resolved_root)
        async with self._mcp_manager_lock:
            if self._mcp_shutting_down:
                raise RuntimeError("MCP manager creation is closed during shutdown")
            manager = self._mcp_managers.get(key)
            if manager is None:
                manager = self._new_mcp_manager(resolved_root)
                self._mcp_managers[key] = manager
                self._mcp_start_tasks[key] = asyncio.create_task(manager.start_all())
            start_task = self._mcp_start_tasks.get(key)
            if activate:
                self.mcp_manager = manager

        return manager, key, start_task

    async def _await_mcp_manager_ready(
        self,
        manager: Any,
        key: str,
        start_task: asyncio.Task[Any] | None,
        *,
        reload: bool,
    ) -> Any:
        """Wait for one prepared manager's connection lifecycle."""

        startup_result: Any = None
        if start_task is not None and not start_task.done():
            try:
                workspace_label = getattr(manager, "workspace_root", None) or "projectless"
                startup_result = await _with_startup_timeout(
                    f"MCP manager ({workspace_label})",
                    asyncio.shield(start_task),
                    timeout=30.0,
                )
            except Exception:
                if start_task.done():
                    async with self._mcp_manager_lock:
                        if self._mcp_start_tasks.get(key) is start_task:
                            self._mcp_start_tasks.pop(key, None)
                raise
            if startup_result is _STARTUP_TIMED_OUT:
                return manager
        if start_task is not None:
            try:
                await start_task
            finally:
                if start_task.done():
                    async with self._mcp_manager_lock:
                        if self._mcp_start_tasks.get(key) is start_task:
                            self._mcp_start_tasks.pop(key, None)

        if reload:
            await manager.reload_config()
        return manager

    async def begin_mcp_workspace_activation(
        self,
        workspace_root: str | Path | None,
    ) -> tuple[Any, asyncio.Task[Any]]:
        """Bind a workspace now and finish MCP startup in the background."""

        manager, key, start_task = await self._prepare_mcp_manager(
            workspace_root,
            activate=True,
        )
        ready_task = asyncio.create_task(
            self._await_mcp_manager_ready(
                manager,
                key,
                start_task,
                reload=True,
            )
        )
        # start_all has its own owner, but the subsequent reload can still
        # be reading the workspace after startup or the session has ended.
        self._track_mcp_reload(ready_task, manager)
        return manager, ready_task

    def _track_mcp_reload(self, task: asyncio.Task[Any], manager: Any) -> None:
        retain_cleanup_task(task, self._mcp_reload_tasks)
        self._mcp_reload_owners[task] = manager
        task.add_done_callback(lambda completed: self._mcp_reload_owners.pop(completed, None))

    async def activate_mcp_workspace(
        self,
        workspace_root: str | Path | None,
    ) -> Any:
        return await self.ensure_mcp_manager(
            workspace_root,
            activate=True,
            reload=True,
        )

    def get_mcp_manager_for_workspace(
        self,
        workspace_root: str | Path | None,
    ) -> Any | None:
        return self._mcp_managers.get(self._mcp_workspace_key(workspace_root))

    async def reload_mcp_managers(self, *, exclude: Any | None = None) -> None:
        from backend.mcp.manager import MCPManagerReloadError

        if self._mcp_shutting_down:
            raise RuntimeError("MCP configuration reload is closed during shutdown")
        managers = {}
        for workspace, manager in self._mcp_managers.items():
            if manager is not exclude:
                managers.setdefault(manager, workspace)
        if not managers:
            return
        tasks = [asyncio.create_task(manager.reload_config(), name=f"mcp-config-reload:{workspace}")
                 for manager, workspace in managers.items()]
        for task, manager in zip(tasks, managers):
            self._track_mcp_reload(task, manager)
        try:
            await asyncio.wait(tasks)
        except asyncio.CancelledError:
            for task in tasks:
                cancel_and_retire(task, owner=self._mcp_reload_tasks)
            raise
        results = []
        for task in tasks:
            try:
                results.append(task.result())
            except BaseException as exc:
                results.append(exc)
        failures = [
            {"workspace_root": workspace, "error_type": type(result).__name__,
             "message": str(result) or type(result).__name__}
            for workspace, result in zip(managers.values(), results)
            if isinstance(result, BaseException)
        ]
        if failures:
            raise MCPManagerReloadError(failures)

    def create_permission_checker(
        self,
        *,
        config: AppConfig | None = None,
        workspace_root: str | Path | None | object = _WORKSPACE_ROOT_UNSET,
    ) -> PermissionChecker:
        from backend.workspace.state import get_active_workspace_root

        if workspace_root is _WORKSPACE_ROOT_UNSET:
            resolved_workspace_root = get_active_workspace_root()
        elif workspace_root is None:
            resolved_workspace_root = None
        else:
            resolved_workspace_root = Path(workspace_root).expanduser().resolve()
        effective_config = config or load_config(cwd=resolved_workspace_root)
        return PermissionChecker(
            effective_config.permissions,
            resolved_workspace_root,
        )

    def create_llm(
        self,
        *,
        model_override: str | None = None,
        config: AppConfig | None = None,
    ) -> Any:
        effective_config = config or self.config or self.refresh_config()
        return self._create_session_llm(
            effective_config,
            model_override=model_override,
            provider_override=(
                str(getattr(effective_config.llm, "provider", "") or "") or None
            ),
        )

    def build_status_payload(self) -> dict[str, Any]:
        now = time.monotonic()
        if self._status_cache_payload is not None and now < self._status_cache_expires_at:
            return self._status_cache_payload

        if self._build_status_payload is not None:
            self._status_cache_payload = self._build_status_payload()
        else:
            self._status_cache_payload = {
                "mcp": self.mcp_manager.get_all_status() if self.mcp_manager else [],
                "skills": self.skill_manager.list_all() if self.skill_manager else [],
                "memory": {
                    "available": self.file_memory is not None,
                    "files": self.file_memory.list_files() if self.file_memory else [],
                },
                "capabilities": self.build_capability_snapshot(),
            }
        self._status_cache_expires_at = now + self._status_cache_ttl_seconds
        return self._status_cache_payload

    def get_mcp_status(self) -> list[dict[str, Any]]:
        if self.mcp_manager:
            return self.mcp_manager.get_all_status()
        return []

    def build_capability_snapshot(self) -> dict[str, Any]:
        from backend.artifact.store import ArtifactStore

        registry = self.create_tool_registry(ArtifactStore())
        return registry.build_snapshot()

    def _resolve_mcp_request_session(
        self,
        params: dict[str, Any],
    ) -> tuple[Any | None, dict[str, Any]]:
        owner = params.get("_minicode_owner")
        if not isinstance(owner, dict) or self.ws_manager is None:
            return None, {}
        session_id = str(owner.get("session_id") or "").strip()
        conversation_id = str(owner.get("conversation_id") or "").strip()
        owner_manager = owner.get("mcp_manager")
        app_owned = self.mcp_apps.owns_request(owner) if owner.get("mcp_app_invocation_id") else False
        if owner.get("mcp_app_invocation_id") and not app_owned:
            return None, owner
        try:
            owner_generation = int(owner.get("conversation_run_generation"))
        except (TypeError, ValueError):
            owner_generation = 0
        if (
            not session_id
            or not conversation_id
            or owner_manager is None
            or (not app_owned and owner_generation <= 0)
        ):
            return None, owner
        iter_sessions = getattr(self.ws_manager, "iter_sessions", None)
        sessions = (
            list(iter_sessions())
            if callable(iter_sessions)
            else list(getattr(self.ws_manager, "_sessions", {}).values())
        )
        for session in sessions:
            if (
                str(getattr(session, "session_id", "") or "") == session_id
                and session.is_connected
            ):
                repository = getattr(session, "conversation_repo", None)
                get_conversation = getattr(repository, "get_conversation", None)
                conversation = (
                    get_conversation(conversation_id)
                    if callable(get_conversation)
                    else None
                )
                if conversation is None:
                    return None, owner
                if app_owned:
                    if repository.store_instance_id() != owner["conversation_store_id"]:
                        return None, owner
                    return session, owner
                workspace_root = session.session_lifecycle.workspace_root_for_conversation(
                    conversation
                )
                # A captured turn serves its own receiving manager prepared
                # from the workspace's host manager; that host is the owner.
                owning_host = owner_manager
                while getattr(owning_host, "source_manager", None) is not None:
                    owning_host = owning_host.source_manager
                if self.get_mcp_manager_for_workspace(workspace_root) is not owning_host:
                    return None, owner

                from backend.agent.conversation_query_guard import (
                    conversation_query_guards,
                )

                active_claim = conversation_query_guards().active_claim(
                    conversation_id
                )
                if (
                    active_claim is None
                    or active_claim.generation != owner_generation
                ):
                    return None, owner
                return session, owner
        return None, owner

    async def _await_mcp_owner_operation(
        self,
        operation: Awaitable[Any],
        owner: dict[str, Any],
        *,
        label: str,
        maximum_seconds: float,
        server_cancel_event: asyncio.Event | None = None,
    ) -> Any:
        """Await one server-initiated operation inside its owner turn fence."""

        if isinstance(server_cancel_event, asyncio.Event) and server_cancel_event.is_set():
            raise _MCPServerInteractionCancelled()

        operation_task = asyncio.ensure_future(operation)
        cancel_event = owner.get("cancel_event")
        cancel_wait: asyncio.Task[bool] | None = None
        server_cancel_wait: asyncio.Task[bool] | None = None
        if isinstance(cancel_event, asyncio.Event):
            cancel_wait = asyncio.create_task(cancel_event.wait())
        if isinstance(server_cancel_event, asyncio.Event):
            server_cancel_wait = asyncio.create_task(server_cancel_event.wait())

        timeout = max(0.05, float(maximum_seconds))
        deadline = owner.get("deadline_monotonic")
        if isinstance(deadline, (int, float)):
            timeout = min(timeout, max(0.0, float(deadline) - time.monotonic()))

        try:
            waiters: set[asyncio.Future[Any]] = {operation_task}
            if cancel_wait is not None:
                waiters.add(cancel_wait)
            if server_cancel_wait is not None:
                waiters.add(server_cancel_wait)
            done, _ = await asyncio.wait(
                waiters,
                timeout=timeout,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if server_cancel_wait is not None and server_cancel_wait in done:
                raise _MCPServerInteractionCancelled()
            if operation_task in done:
                return operation_task.result()
            if cancel_wait is not None and cancel_wait in done:
                raise PermissionError(f"MCP {label} cancelled with its owning turn")
            raise TimeoutError(f"MCP {label} exceeded its owner deadline")
        finally:
            if not operation_task.done():
                operation_task.cancel()
                await asyncio.gather(operation_task, return_exceptions=True)
            for waiter in (cancel_wait, server_cancel_wait):
                if waiter is not None and not waiter.done():
                    waiter.cancel()
                if waiter is not None:
                    await asyncio.gather(waiter, return_exceptions=True)

    async def _handle_mcp_elicitation(self, params: dict[str, Any]) -> dict[str, Any]:
        """Handle elicitation/create request from MCP server."""
        import uuid

        from backend.hooks.manager import HookEvent

        session, owner = self._resolve_mcp_request_session(params)
        if not session:
            return {"action": "cancel", "error": "MCP elicitation has no active owning session"}

        from backend.permissions.approval_policy import ApprovalPolicy

        permission_provider = owner.get("permission_context_provider")
        permission = permission_provider() if permission_provider is not None else session.permission_context_for_conversation(
            session.conversation_repo.get_conversation(owner["conversation_id"]), source="mcp.elicitation")
        policy = ApprovalPolicy.from_context(permission)
        meta = params.get("_meta", {})
        computer_use_approval = (params.get("mode", "form") == "form"
            and meta.get("codex_approval_kind") == "mcp_tool_call"
            and meta.get("connector_id") == "computer-use")
        # Native app access is an explicit Computer Use approval, transported
        # over elicitation/create. Its empty schema is not a preapproved form.
        if not computer_use_approval and not policy.permits("mcp_elicitations"):
            from backend.sandbox.policy import SandboxEnforcement

            # Source accepts an empty form under Never only for a published
            # Disabled/External/full-disk-write profile. Granular's disabled
            # elicitation category always declines, including empty forms.
            profile = owner.get("mcp_permission_profile")
            scope = owner.get("mcp_permission_scope")
            preapproved = scope.has_full_disk_write_access() if scope is not None else profile is not None and (
                profile.enforcement in {SandboxEnforcement.DISABLED, SandboxEnforcement.EXTERNAL}
                or profile.full_disk_write
            )
            if policy.kind == "never" and preapproved and params.get("mode", "form") == "form" and isinstance(params.get("schema"), dict) and params["schema"].get("properties") == {}:
                return {"action": "accept", "content": {}}
            return {"action": "decline"}

        request_id = f"elicit_{uuid.uuid4().hex}"
        prompt = str(params.get("prompt") or params.get("message") or "")
        from backend.mcp.elicitation import ElicitationFormSchema
        from backend.agent.message import AgentEvent
        from pydantic import ValidationError

        mode = str(params.get("mode") or "form")
        conversation_id = str(owner.get("conversation_id") or "").strip()
        server_name = str(params.get("_mcp_server_name") or "")

        async def reject_form(message: str, *, details: list[dict[str, Any]] | None = None) -> dict[str, Any]:
            event = AgentEvent.command_result(
                "mcp.elicitation", message, level="error", title="MCP input failed",
                data={"request_id": request_id, "server_name": server_name, "schema_errors": details or []},
            )
            event.data["conversation_id"] = conversation_id
            event.data.update({key: owner[key] for key in ("message_id", "turn_id", "task_id") if key in owner})
            await session.send_event(event)
            return {"action": "cancel"}

        try:
            if mode != "form":
                schema = {}
            elif computer_use_approval:
                schema = params["schema"]
            else:
                schema = ElicitationFormSchema.model_validate(params.get("schema")).model_dump(by_alias=True, exclude_none=True)
        except ValidationError as exc:
            logger.warning("MCP server %s sent an invalid form schema", server_name, exc_info=True)
            return await reject_form(
                f"MCP server {server_name} sent an unsupported form schema.",
                details=exc.errors(include_input=False, include_url=False),
            )

        # cc runs Elicitation hooks and validates the requested schema
        # before prompting (elicitationHandler.ts); a blocked hook cancels.
        hook_mgr = owner.get("hook_manager")

        async def finish(response: dict[str, Any]) -> dict[str, Any]:
            if hook_mgr is not None and hook_mgr.has_hooks(HookEvent.ELICITATION_RESULT):
                hook_result = await hook_mgr.run_elicitation_result(
                    mcp_server_name=server_name, elicitation_id=request_id,
                    action=response["action"], content=response.get("content"), mode=mode,
                )
                if hook_result.elicitation_action:
                    response = {"action": hook_result.elicitation_action,
                        "content": hook_result.elicitation_content}
                elif hook_result.blocked:
                    response = {"action": "cancel", "error": hook_result.message}
            if response["action"] == "accept" and schema:
                import jsonschema

                try:
                    jsonschema.Draft202012Validator(schema).validate(response.get("content"))
                except jsonschema.ValidationError as exc:
                    return await reject_form(f"Input for MCP server {server_name} failed validation: {exc.message}")
            if mode == "url" or response["action"] != "accept":
                response.pop("content", None)
            return response

        if hook_mgr is not None and hook_mgr.has_hooks(HookEvent.ELICITATION):
            hook_result = await hook_mgr.run_elicitation(
                prompt,
                elicitation_id=request_id,
                mcp_server_name=server_name,
                mode=mode,
                url=str(params.get("url") or ""),
                requested_schema=schema or None,
            )
            if hook_result.elicitation_action:
                return await finish({"action": hook_result.elicitation_action,
                    "content": hook_result.elicitation_content})
            if hook_result.blocked:
                return await finish({
                    "action": "cancel",
                    "error": str(hook_result.message or "Elicitation blocked by hook"),
                })

        # Build the payload
        payload = {
            "type": "control_request",
            "request_id": request_id,
            "conversation_id": conversation_id,
            "request": {
                "subtype": "elicitation",
                "tool_use_id": request_id,
                "prompt": prompt,
                "question": prompt,
                "mode": mode,
                "mcp_server_name": server_name,
                **({"schema": schema} if mode == "form" else {
                    "url": params["url"],
                    "elicitation_id": params["elicitationId"],
                }),
                **({"_meta": params["_meta"]} if "_meta" in params else {}),
            }
        }
        payload.update({key: owner[key] for key in ("message_id", "turn_id", "task_id") if key in owner})

        # Register the future in the owning session's typed wait lane.  The
        # shared approval payload index remains the replay/ownership source so
        # existing clients see MCP prompts exactly like other control requests.
        server_cancel_event = params.get("_mcp_server_cancel_event")
        cancel_reason_getter = params.get("_mcp_server_cancel_reason_getter")
        if isinstance(server_cancel_event, asyncio.Event) and server_cancel_event.is_set():
            return {"action": "cancel", "error": "Interaction cancelled"}

        future = asyncio.get_running_loop().create_future()
        from backend.ws.turn_wait_state import TurnWaitState

        wait_state = TurnWaitState.for_session(session)
        wait_state.register_waiter(request_id, future, kind="elicitation")
        wait_state.pending_approval_payloads[request_id] = payload
        # Capture the claim before any waiter cleanup clears it so terminal
        # approval.cancelled delivery still succeeds after local state clears.
        notification_claim = wait_state.approval_notification_claim(request_id)
        cancel_owner = conversation_id or str(payload.get("conversation_id") or "").strip()

        async def emit_cancel_notice(reason: str) -> None:
            await session.emit_approval_cancelled_once(
                [request_id],
                reason=reason,
                conversation_id=cancel_owner,
                notification_claims={request_id: notification_claim},
            )

        async def emit_abandoned_notice(reason: str) -> None:
            abandoned_payload: dict[str, Any] = {
                "type": "elicitation_abandoned",
                "server_name": server_name,
                "id": params.get("_mcp_request_id") or request_id,
                "request_id": request_id,
                "conversation_id": cancel_owner,
                "reason": reason,
            }
            for key in ("message_id", "turn_id", "task_id"):
                if key in owner:
                    abandoned_payload[key] = owner[key]
            try:
                await session.send_payload(abandoned_payload, log_context="mcp:elicitation_abandoned")
            except BaseException:
                pass

        try:
            # Send event to client. A disconnected owner must fail immediately
            # instead of leaving an unreachable prompt registered for five
            # minutes, and every exit path below shares the same cleanup.
            sent = await session.send_payload(payload, log_context="mcp:elicitation")
            if not sent:
                wait_state.remove_waiter(request_id)
                wait_state.pending_approval_payloads.pop(request_id, None)
                await emit_cancel_notice("mcp_elicitation_delivery_failed")
                await emit_abandoned_notice("mcp_elicitation_delivery_failed")
                response = {"action": "cancel", "abandoned": True, "error": "MCP elicitation could not be delivered"}
            else:
                result = await self._await_mcp_owner_operation(
                    future,
                    owner,
                    label="elicitation",
                    maximum_seconds=300.0,
                    server_cancel_event=server_cancel_event if isinstance(server_cancel_event, asyncio.Event) else None,
                )
                action = str(result.get("action") or "").strip().lower()
                rejected = action in {"cancel", "deny", "reject", "decline"}
                wait_state.remove_waiter(request_id)
                wait_state.pending_approval_payloads.pop(request_id, None)
                await emit_cancel_notice(
                    "mcp_elicitation_rejected" if rejected else "mcp_elicitation_resolved"
                )
                response = ({"action": "decline" if action == "decline" else "cancel",
                    "error": "User cancelled the elicitation"} if rejected
                    else {"action": "accept", "content": result.get("content")}
                    if action in {"accept", "submit"}
                    else {"action": "cancel", "error": "MCP elicitation response requires an explicit action"})
                if "_meta" in result:
                    response["_meta"] = result["_meta"]
        except _MCPServerInteractionCancelled:
            wait_state.remove_waiter(request_id)
            wait_state.pending_approval_payloads.pop(request_id, None)
            cancel_reason = (
                str(cancel_reason_getter() or "") if callable(cancel_reason_getter) else ""
            ) or "mcp_elicitation_server_cancelled"
            await emit_cancel_notice(cancel_reason)
            await emit_abandoned_notice(cancel_reason)
            return {"action": "cancel", "abandoned": True, "reason": cancel_reason, "error": "Interaction cancelled by MCP server"}
        except TimeoutError:
            wait_state.remove_waiter(request_id)
            wait_state.pending_approval_payloads.pop(request_id, None)
            await emit_cancel_notice("mcp_elicitation_timeout")
            await emit_abandoned_notice("mcp_elicitation_timeout")
            response = {"action": "cancel", "abandoned": True, "reason": "mcp_elicitation_timeout", "error": "User response timed out"}
        except PermissionError as exc:
            wait_state.remove_waiter(request_id)
            wait_state.pending_approval_payloads.pop(request_id, None)
            await emit_cancel_notice("mcp_elicitation_owner_cancelled")
            await emit_abandoned_notice("mcp_elicitation_owner_cancelled")
            response = {"action": "cancel", "abandoned": True, "reason": "mcp_elicitation_owner_cancelled", "error": str(exc)}
        except asyncio.CancelledError:
            wait_state.remove_waiter(request_id)
            wait_state.pending_approval_payloads.pop(request_id, None)
            try:
                await asyncio.shield(emit_cancel_notice("mcp_elicitation_cancelled"))
            except BaseException:
                pass
            try:
                await asyncio.shield(emit_abandoned_notice("mcp_elicitation_cancelled"))
            except BaseException:
                pass
            raise
        except Exception as exc:
            wait_state.remove_waiter(request_id)
            wait_state.pending_approval_payloads.pop(request_id, None)
            await emit_cancel_notice("mcp_elicitation_failed")
            await emit_abandoned_notice("mcp_elicitation_failed")
            response = {"action": "cancel", "abandoned": True, "reason": "mcp_elicitation_failed", "error": str(exc) or "MCP elicitation failed"}
        finally:
            wait_state.remove_waiter(request_id)
            wait_state.pending_approval_payloads.pop(request_id, None)
        return await finish(response)
