"""Loaded conversation ownership, independent from a WebSocket binding.

This registry is owned by the manager's event loop. It retains the original
executor; it does not clone a session, its tool context, or its resources.
Transport authentication, subscription locking and actual shutdown/drain stay
with their existing callers. No timers or transport mutations happen here.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from backend.agent.async_compaction import AsyncCompaction
from backend.async_cleanup import raise_collected_errors
from backend.permissions.grants import PermissionGrantStore
from backend.services.goal_runtime import GoalWallClockAccounting

if TYPE_CHECKING:
    from backend.llm.responses_websocket import ResponsesWebSocketSession
    from backend.memory.settings import MemorySettings, MemoryVersion
    from backend.agent.environment_selection import ThreadEnvironments
    from backend.agent.environment_prompt import ThreadInstructionCache
    from backend.ws.handler import WebSocketSession


# codex-rs/core/src/config/mod.rs: thread_unload_delay_secs defaults to 60.
DEFAULT_THREAD_UNLOAD_DELAY_SECONDS = 60.0


@dataclass(frozen=True)
class ExecutionOrigin:
    session_id: str
    window_instance_id: str
    window_owner_id: str

    def require_same_window(self, *, window_instance_id: str, window_owner_id: str) -> None:
        # The caller has already verified the native binding token. An owner
        # name alone must not let a new window instance reuse this executor.
        if (window_instance_id, window_owner_id) != (self.window_instance_id, self.window_owner_id):
            raise ValueError("The retained execution belongs to another window instance")


@dataclass(eq=False, frozen=True)
class ExecutionHost:
    session: WebSocketSession
    origin: ExecutionOrigin


@dataclass(eq=False)
class ExecutionAdmission:
    owner: ExecutionHost
    task: asyncio.Task[Any]
    context: ConversationExecutionContext | None = None


@dataclass
class ThreadUnloadingState:
    """Source thread_lifecycle.rs UnloadingState, using monotonic seconds."""

    delay: float
    has_subscribers: bool
    subscribers_changed_at: float
    is_active: bool
    activity_changed_at: float

    @classmethod
    def create(
        cls, *, has_subscribers: bool, is_active: bool, now: float,
        delay: float = DEFAULT_THREAD_UNLOAD_DELAY_SECONDS,
    ) -> ThreadUnloadingState:
        return cls(delay, has_subscribers, now, is_active, now)

    def sync(self, *, has_subscribers: bool, is_active: bool, now: float) -> None:
        if self.has_subscribers != has_subscribers:
            self.has_subscribers = has_subscribers
            self.subscribers_changed_at = now
        if self.is_active != is_active:
            self.is_active = is_active
            self.activity_changed_at = now

    def unloading_target(self) -> float | None:
        if self.has_subscribers or self.is_active:
            return None
        return max(self.subscribers_changed_at, self.activity_changed_at) + self.delay

    def should_unload_now(self, *, now: float) -> bool:
        target = self.unloading_target()
        return target is not None and target <= now

    def note_thread_activity_observed(self, *, now: float) -> None:
        # Source rechecks the actual agent when its watch still says inactive.
        # Observed running work restarts that inactive interval, not the socket
        # retirement deadline and not another thread's interval.
        if not self.is_active:
            self.activity_changed_at = now


@dataclass(eq=False, frozen=True)
class ExecutionUnload:
    context: ConversationExecutionContext


@dataclass(eq=False)
class ConversationThreadRuntime:
    """Thread-owned capabilities shared by WS and detached entry points."""

    store_identity: str
    conversation_id: str
    command_prompt_allow_rules: tuple[str, ...] = ()
    thread_environments: ThreadEnvironments | None = None
    instruction_cache: ThreadInstructionCache | None = None
    network_approval_service: Any | None = None
    environment_lock: asyncio.Lock = field(default_factory=asyncio.Lock, repr=False)
    mcp_app_runtime: Any | None = None
    node_repl_companions: Any | None = None
    mcp_connections: Any | None = None
    cua_repl_companions: Any | None = None
    exec_policy_owner: Any | None = None
    memory_version: MemoryVersion | None = None
    user_shell: dict[str, str] | None = None
    model_context: tuple[Any, dict[str, Any], int, str] | None = None
    model_context_preparation: asyncio.Task[Any] | None = None
    model_config: Any | None = None
    responses_session: ResponsesWebSocketSession | None = None
    startup_prewarm: asyncio.Task[None] | None = None
    realtime_runtime: Any | None = None
    async_compaction: AsyncCompaction = field(default_factory=AsyncCompaction)
    goal_wall_clock: GoalWallClockAccounting = field(default_factory=GoalWallClockAccounting)
    permission_grants: PermissionGrantStore = field(default_factory=PermissionGrantStore)
    last_injected_passive_context_key: str | None = None
    passive_context_compaction_count: int | None = None
    last_thread_settings: dict[str, Any] | None = None
    # Provenance lasts for this runtime, including reconnects and compaction.
    history_initialization: str | None = None
    initial_context_window_id: str | None = None
    # codex-rs core/src/codex_thread.rs:950,1263 & core/src/session/mod.rs:1283,5008.
    multi_agent_version: str | None = None
    agent_status: Any = None
    # codex-rs core/src/compact.rs:68 (AutoCompactionDisabled) and core/src/mcp.rs:48 (McpServersDisabled).
    auto_compaction_disabled: bool = False
    mcp_servers_disabled: bool = False
    _turn_borrowers: dict[asyncio.Task[Any], set[asyncio.Task[Any]]] = field(default_factory=dict, repr=False)
    _active_turn_tasks: set[asyncio.Task[Any]] = field(default_factory=set, repr=False)

    async def finish_startup_prewarm(self, *, cancel: bool = False) -> None:
        task = self.startup_prewarm
        if task is None or task is asyncio.current_task():
            return
        if cancel and not task.done():
            task.cancel()
        try:
            # Foreground cancellation also cancels setup and waits for its
            # adapter to return or discard its socket before the next turn.
            await asyncio.gather(task, return_exceptions=True)
        finally:
            if task.done() and self.startup_prewarm is task:
                self.startup_prewarm = None

    def capture_memory_settings(self, settings: MemorySettings) -> MemorySettings:
        from dataclasses import replace
        if self.memory_version is None:
            self.memory_version = settings.version
        return replace(settings, version=self.memory_version)

    def take_model_context(self, snapshot: dict[str, Any], workspace_root: Any):
        """Transfer the completed thread context to its next admitted turn."""
        retained, self.model_context = self.model_context, None
        if retained is None:
            return None
        builder, saved, history_revision, workspace = retained
        if (workspace != str(workspace_root or "") or self.pending_tasks()
                or builder._history_store.revision != history_revision
                or saved != self._model_snapshot(snapshot)):
            return None
        builder.release_turn_bindings()
        return builder

    async def acquire_model_context(self, snapshot: dict[str, Any], workspace_root: Any):
        preparation, self.model_context_preparation = self.model_context_preparation, None
        if preparation is not None:
            prepared = await asyncio.shield(preparation)
            if prepared is not None:
                builder, saved, shell, prepared_workspace = prepared
                if self.user_shell is None:
                    self.user_shell = shell
                self.retain_model_context(builder, saved, prepared_workspace)
        return self.take_model_context(snapshot, workspace_root)

    def retain_model_context(self, builder, snapshot: dict[str, Any], workspace_root: Any) -> None:
        # Snapshot branches belong to the committed repository generation.
        # A later mutation/recovery must match that generation before reuse.
        self.model_context = (builder, self._model_snapshot(snapshot), builder._history_store.revision,
            str(workspace_root or ""))

    @staticmethod
    def _model_snapshot(snapshot: dict[str, Any]) -> dict[str, Any]:
        return {key: value for key, value in snapshot.items()
            if key not in {"ui_agent_state", "_ui_agent_state_revision"}}

    def retain_turn(self, task: asyncio.Task[Any], cleanup_tasks: set[asyncio.Task[Any]]) -> None:
        self._turn_borrowers[task] = cleanup_tasks
        self._active_turn_tasks.add(task)

    def release_turn(self, task: asyncio.Task[Any]) -> None:
        self._active_turn_tasks.discard(task)

    def pending_tasks(self) -> frozenset[asyncio.Task[Any]]:
        pending = set()
        for task, cleanup in tuple(self._turn_borrowers.items()):
            active = {borrower for borrower in cleanup if not borrower.done()}
            if task in self._active_turn_tasks and not task.done():
                active.add(task)
            if active:
                pending.update(active)
            else:
                self._turn_borrowers.pop(task)
                self._active_turn_tasks.discard(task)
        return frozenset(pending)

    async def close_environments(self) -> None:
        errors: list[BaseException] = []

        async def _run_step(action: Any) -> bool:
            try:
                await action
                return True
            except BaseException as exc:
                errors.append(exc)
                return False

        await _run_step(self.finish_startup_prewarm(cancel=True))
        await _run_step(self.async_compaction.aclose())
        if self.realtime_runtime is not None:
            await _run_step(self.realtime_runtime.aclose())
        while pending := self.pending_tasks():
            if not await _run_step(asyncio.wait(pending)):
                break
        self.model_context = None
        if self.responses_session is not None:
            if await _run_step(self.responses_session.aclose()):
                self.responses_session = None
        if self.mcp_app_runtime is not None:
            if await _run_step(self.mcp_app_runtime.close_conversation(self.store_identity, self.conversation_id)):
                self.mcp_app_runtime = None
        if self.mcp_connections is not None:
            if await _run_step(self.mcp_connections.aclose()):
                self.mcp_connections = None
        if self.node_repl_companions is not None:
            if await _run_step(self.node_repl_companions.aclose()):
                self.node_repl_companions = None
        if self.cua_repl_companions is not None:
            if await _run_step(self.cua_repl_companions.aclose()):
                self.cua_repl_companions = None
        async with self.environment_lock:
            if self.thread_environments is not None:
                if await _run_step(self.thread_environments.aclose()):
                    self.thread_environments = None
        raise_collected_errors(f"Failed to close environments for conversation '{self.conversation_id}'", errors)


@dataclass(eq=False)
class ConversationExecutionContext:
    conversation_id: str
    owner: ExecutionHost
    unloading: ThreadUnloadingState
    thread_runtime: ConversationThreadRuntime
    _unload: ExecutionUnload | None = field(default=None, init=False, repr=False)
    _admission_tasks: set[asyncio.Task[Any]] = field(default_factory=set, repr=False)
    _lifecycle_tasks: set[asyncio.Task[Any]] = field(default_factory=set, repr=False)

    @property
    def host(self) -> WebSocketSession:
        return self.owner.session

    @property
    def unloading_request(self) -> ExecutionUnload | None:
        return self._unload

    @property
    def shutting_down(self) -> bool:
        return self._unload is not None

    def track_admission_task(self, task: asyncio.Task[Any]) -> None:
        if self.shutting_down:
            raise RuntimeError("This conversation execution is closing")
        self._admission_tasks.add(task)
        task.add_done_callback(self._admission_tasks.discard)

    @property
    def admission_tasks(self) -> set[asyncio.Task[Any]]:
        return self._admission_tasks

    def track_lifecycle_task(self, task: asyncio.Task[Any]) -> None:
        self._lifecycle_tasks.add(task)
        task.add_done_callback(self._lifecycle_tasks.discard)

    def has_active_execution(self) -> bool:
        realtime = self.thread_runtime.realtime_runtime
        return (self.conversation_id in self.host.run_manager.run_tasks or bool(self.pending_tasks())
            or (realtime is not None and (realtime.active or (realtime.task is not None and not realtime.task.done()))))

    def pending_tasks(self) -> frozenset[asyncio.Task[Any]]:
        # SessionRunManager remains the sole owner of the concrete run handles
        # and their borrowed callbacks. These are references to those objects,
        # not a second registry of task ids or cancellation state.
        tasks = self._admission_tasks | self._lifecycle_tasks | self.host.run_manager.lifecycle_cleanup_tasks_for(self.conversation_id)
        tasks.update(self.thread_runtime.pending_tasks())
        tasks.update(self.host.run_manager.notification_tasks_for(self.conversation_id))
        from backend.agent.runtime import default_runtime_if_initialized

        runtime = default_runtime_if_initialized()
        if runtime is not None:
            tasks.update(runtime.subagent_tasks_for_conversation(self.conversation_id))
        running = self.host.run_manager.run_tasks.get(self.conversation_id)
        if running is not None:
            tasks.add(running)
        return frozenset(task for task in tasks if not task.done())


class ConversationExecutionRegistry:
    """Strong loaded-thread/host ownership with identity-scoped release."""

    def __init__(self) -> None:
        self._hosts: dict[str, ExecutionHost] = {}
        self._conversations: dict[str, ConversationExecutionContext] = {}
        self._thread_runtimes: dict[tuple[str, str], ConversationThreadRuntime] = {}
        self._admissions: dict[asyncio.Task[Any], ExecutionAdmission] = {}

    def retain_admission(self, session: WebSocketSession, task: asyncio.Task[Any]) -> ExecutionAdmission:
        current = self._admissions.get(task)
        if current is not None:
            if current.owner.session is not session:
                raise RuntimeError("This admission task already belongs to another submitting host")
            return current
        admission = ExecutionAdmission(self.retain_host(session), task)
        self._admissions[task] = admission
        return admission

    def admission_for(self, task: asyncio.Task[Any]) -> ExecutionAdmission | None:
        return self._admissions.get(task)

    def bind_admission(self, admission: ExecutionAdmission, context: ConversationExecutionContext) -> None:
        if self._admissions.get(admission.task) is not admission or not self.is_current(context):
            raise RuntimeError("This admission no longer owns its execution boundary")
        if admission.context is not None and admission.context is not context:
            admission.context._admission_tasks.discard(admission.task)
        context.track_admission_task(admission.task)
        admission.context = context

    def finish_admission(self, admission: ExecutionAdmission) -> bool:
        if self._admissions.get(admission.task) is not admission:
            return False
        self._admissions.pop(admission.task)
        if admission.context is not None:
            admission.context._admission_tasks.discard(admission.task)
        return True

    def unbind_admission(self, admission: ExecutionAdmission) -> None:
        if self._admissions.get(admission.task) is not admission:
            raise RuntimeError("This input no longer owns its admission")
        if admission.context is not None:
            admission.context._admission_tasks.discard(admission.task)
            admission.context = None

    def admissions_for_host(self, owner: ExecutionHost) -> tuple[ExecutionAdmission, ...]:
        return tuple(admission for admission in self._admissions.values() if admission.owner is owner)

    def retain_host(self, session: WebSocketSession) -> ExecutionHost:
        owner = self._hosts.get(session.session_id)
        if owner is not None:
            if owner.session is not session:
                raise RuntimeError("This session id already owns a different execution host")
            owner.origin.require_same_window(window_instance_id=session.window_instance_id, window_owner_id=session.window_owner_id)
            return owner
        owner = ExecutionHost(session, ExecutionOrigin(session.session_id, session.window_instance_id, session.window_owner_id))
        self._hosts[session.session_id] = owner
        return owner

    def host_for_reconnect(
        self, session_id: str, *, window_instance_id: str, window_owner_id: str,
    ) -> WebSocketSession | None:
        owner = self._hosts.get(session_id)
        if owner is None:
            return None
        owner.origin.require_same_window(window_instance_id=window_instance_id, window_owner_id=window_owner_id)
        # Reuse this exact host/outbox/durable origin. The caller attaches the
        # newly authenticated socket; this method never replaces a run's token.
        return owner.session

    def load(
        self, conversation_id: str, session: WebSocketSession, *,
        has_subscribers: bool, is_active: bool, now: float,
        unload_delay: float | None = None,
    ) -> ConversationExecutionContext:
        current = self._conversations.get(conversation_id)
        if current is not None:
            if current.host is not session:
                raise RuntimeError("This conversation already has a different execution owner")
            if current.shutting_down:
                raise RuntimeError("This conversation execution is closing")
            current.owner.origin.require_same_window(window_instance_id=session.window_instance_id, window_owner_id=session.window_owner_id)
            current.unloading.sync(has_subscribers=has_subscribers, is_active=is_active, now=now)
            return current
        effective_delay = unload_delay
        if effective_delay is None:
            configured = getattr(getattr(session, "config", None), "thread_unload_delay_secs", None)
            effective_delay = (
                float(configured)
                if isinstance(configured, (int, float)) and not isinstance(configured, bool) and configured >= 0
                else DEFAULT_THREAD_UNLOAD_DELAY_SECONDS
            )
        runtime = self.thread_runtime(session.conversation_repo.store_instance_id(), conversation_id)
        if runtime.model_config is None:
            from backend.agent.model_execution import capture_model_config
            runtime.model_config = capture_model_config(session.config)
        record = session.conversation_repo.get_conversation_summary(conversation_id)
        if record is not None and session.config.feature_flags.enabled("goals"):
            runtime.goal_wall_clock.restore(record.goal)
        context = ConversationExecutionContext(conversation_id, self.retain_host(session), ThreadUnloadingState.create(
            has_subscribers=has_subscribers, is_active=is_active, now=now, delay=effective_delay), runtime)
        self._conversations[conversation_id] = context
        return context

    def context_for(self, conversation_id: str) -> ConversationExecutionContext | None:
        return self._conversations.get(conversation_id)

    def thread_runtime(self, store_identity: str, conversation_id: str) -> ConversationThreadRuntime:
        key = store_identity, conversation_id
        runtime = self._thread_runtimes.get(key)
        if runtime is None:
            runtime = ConversationThreadRuntime(store_identity, conversation_id)
            self._thread_runtimes[key] = runtime
        return runtime

    def thread_runtime_for(self, store_identity: str, conversation_id: str) -> ConversationThreadRuntime | None:
        return self._thread_runtimes.get((store_identity, conversation_id))

    def thread_runtimes(self) -> tuple[ConversationThreadRuntime, ...]:
        return tuple(self._thread_runtimes.values())

    def release_thread_runtime(self, runtime: ConversationThreadRuntime) -> bool:
        key = runtime.store_identity, runtime.conversation_id
        if self._thread_runtimes.get(key) is not runtime:
            return False
        if (
            runtime.thread_environments is not None
            or runtime.responses_session is not None
            or runtime.mcp_connections is not None
            or runtime.mcp_app_runtime is not None
            or runtime.node_repl_companions is not None
            or runtime.cua_repl_companions is not None
            or runtime.pending_tasks()
        ):
            raise RuntimeError("Thread environment runtime still owns live resources")
        runtime.goal_wall_clock.clear_active(runtime.goal_wall_clock.goal_id)
        self._thread_runtimes.pop(key)
        return True

    def is_current(self, context: ConversationExecutionContext) -> bool:
        return self._conversations.get(context.conversation_id) is context

    def contexts(self) -> tuple[ConversationExecutionContext, ...]:
        return tuple(self._conversations.values())

    def retained_hosts(self) -> tuple[ExecutionHost, ...]:
        return tuple(self._hosts.values())

    def retained_host(self, session_id: str) -> ExecutionHost | None:
        return self._hosts.get(session_id)

    def contexts_for_host(self, owner: ExecutionHost) -> tuple[ConversationExecutionContext, ...]:
        return tuple(context for context in self._conversations.values() if context.owner is owner)

    def begin_unload(self, context: ConversationExecutionContext) -> ExecutionUnload | None:
        if not self.is_current(context) or context.shutting_down:
            return None
        request = ExecutionUnload(context)
        context._unload = request
        return request

    def try_begin_idle_unload(
        self, context: ConversationExecutionContext, *, has_subscribers: bool,
        is_active: bool, now: float,
    ) -> ExecutionUnload | None:
        if not self.is_current(context) or context.shutting_down:
            return None
        context.unloading.sync(has_subscribers=has_subscribers, is_active=is_active, now=now)
        if not context.unloading.should_unload_now(now=now):
            return None
        if context.has_active_execution():
            context.unloading.note_thread_activity_observed(now=now)
            return None
        return self.begin_unload(context)

    def unload_failed(self, request: ExecutionUnload) -> bool:
        """Source SubmitFailed/TimedOut retains the original loaded runtime."""
        context = request.context
        if not self.is_current(context) or context._unload is not request:
            return False
        # Clear only this pending unload. A newly installed listener creates its
        # own UnloadingState snapshot; this is not an automatic retry/timer.
        context._unload = None
        return True

    def finish_unload(self, request: ExecutionUnload) -> bool:
        context = request.context
        if not self.is_current(context) or context._unload is not request:
            return False
        if context.pending_tasks():
            raise RuntimeError("Execution unload has undrained tasks")
        self._conversations.pop(context.conversation_id)
        return True

    def release_host(self, owner: ExecutionHost) -> bool:
        """Release only after the caller drained that exact host's resources."""
        if self._hosts.get(owner.origin.session_id) is not owner:
            return False
        if self.contexts_for_host(owner):
            raise RuntimeError("The execution host still owns loaded conversations")
        if self.admissions_for_host(owner):
            raise RuntimeError("The execution host still owns accepted admissions")
        self._hosts.pop(owner.origin.session_id)
        return True
