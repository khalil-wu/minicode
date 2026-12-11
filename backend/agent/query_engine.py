from __future__ import annotations

from backend.mcp.approval import MCPApprovalStore

import asyncio
import logging
import time
from contextlib import AsyncExitStack, aclosing
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable, Mapping
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Any, cast
from uuid import uuid4

from backend.agent.context import ContextBuilder, clone_context_builder
from backend.agent.event_envelope import EventEnvelope
from backend.agent.loop import AgentLoopSessionContext, run_agent_loop
from backend.agent.message import AgentEvent
from backend.agent.loop_session import prepare_turn_state
from backend.agent.iteration_budget import resolve_turn_max_iterations
from backend.agent.query_journal import (
    QueryJournalRecorder,
    record_setup_failure,
    terminal_commit_failed,
    terminal_journal_failure_event,
)
from backend.agent.run_events import mark_model_only_tool_event, should_emit_event
from backend.agent.code_execution_store import CodeExecutionStore
from backend.agent.runtime import (
    AgentRuntime,
    TerminalCommitError,
    default_runtime,
)
from backend.agent.run_context import RunContext, is_turn_suspension_cancel
from backend.atomic_io import await_task_despite_cancellation
from backend.agent.query_recovery import prepare_query_recovery
from backend.agent.query_terminal import QueryTerminalTransaction
from backend.agent.state import AgentState
from backend.agent.terminal_projection import terminal_done_event
from backend.agent.turn_budget import TurnBudgetController, TurnDeadlineController
from backend.agent.loop_preflight import PhaseDeadlineExceeded, await_preflight
from backend.agent.turn_input import TurnInputQueue
from backend.agent.turn_kernel import TurnKernel
from backend.artifact.store import ArtifactStore
from backend.async_cleanup import retain_cleanup_task, to_thread_cancel_safe
from backend.config import AgentSettings, TokenBudget
from backend.agent.lifecycle_observer import (
    LifecycleObserverOwner,
    LifecycleObserverFactory,
    resolve_lifecycle_runtime,
)
from backend.llm.base import LLMAdapter, LLMTurnContext
from backend.agent.async_compaction import AsyncCompaction
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.permissions.grants import PermissionGrantStore
from backend.agent.guardian.host import GuardianHostState
from backend.tools.registry import ToolRegistry
from backend.skills.errors import RequiredSkillUnavailableError
from backend.terminal.manager import BackgroundCommandManager

if TYPE_CHECKING:
    from backend.agent.environment_selection import ThreadEnvironments


logger = logging.getLogger(__name__)


@dataclass(slots=True)
class AgentSession:
    """Long-lived dependencies shared by query turns in one agent session."""

    llm: LLMAdapter
    tool_registry: ToolRegistry
    artifact_store: ArtifactStore
    permission_checker: PermissionChecker
    agent_settings: AgentSettings
    token_budget: TokenBudget
    context_builder: ContextBuilder | None = None
    approval_handler: Callable[[str], Any] | None = None
    lifecycle_observer_factory: LifecycleObserverFactory | None = None
    lifecycle_runtime: Any | None = None
    active_turn: bool = False
    lifecycle_cleanup_tasks: set[asyncio.Task] = field(default_factory=set)
    active_tool_names: tuple[str, ...] | None = None
    code_store: CodeExecutionStore = field(default_factory=CodeExecutionStore)
    owns_code_store: bool = True
    permission_grants: PermissionGrantStore = field(default_factory=PermissionGrantStore)
    guardian_host: GuardianHostState | None = None
    mcp_tool_approvals: MCPApprovalStore = field(default_factory=MCPApprovalStore)
    network_approval_service: Any | None = None
    hook_manager: Any | None = None
    owns_artifact_store: bool = False
    owns_guardian_host: bool = True
    thread_environments: ThreadEnvironments | None = None
    owns_thread_environments: bool = False
    node_repl_companions: Any | None = None
    mcp_connections: Any | None = None
    cua_repl_companions: Any | None = None
    command_session_id: str = field(default_factory=lambda: f"agent-{uuid4().hex}", init=False)
    _owned_commands: BackgroundCommandManager | None = field(default=None, init=False, repr=False)
    _command_shutdown_task: asyncio.Task | None = field(default=None, init=False, repr=False)
    worktree: Any | None = None
    close_thread_resources: Callable[[], Awaitable[Any]] | None = None
    close_model: Callable[[], Awaitable[None]] | None = None
    model_retirement_tasks: set[asyncio.Task] = field(default_factory=set)
    async_compaction: AsyncCompaction = field(default_factory=AsyncCompaction)
    user_shell: dict[str, str] | None = None
    closed: bool = field(default=False, init=False)

    def command_manager(self, session_id: str) -> BackgroundCommandManager:
        if self._owned_commands is None:
            self._owned_commands = BackgroundCommandManager(session_id=session_id)
        return self._owned_commands

    async def aclose(self) -> None:
        """Release owned resources after their real borrowers have settled."""
        self.closed = True
        await self.async_compaction.aclose()
        await self.code_store.aclose(release_host=self.owns_code_store)
        if self.model_retirement_tasks:
            await asyncio.gather(*self.model_retirement_tasks)
            self.model_retirement_tasks.clear()
        if self._command_shutdown_task is not None:
            if self._command_shutdown_task.done():
                self._command_shutdown_task.result()
            return
        if (self._owned_commands is not None or self.close_thread_resources is not None or self.close_model is not None
                or self.guardian_host is not None and self.owns_guardian_host or self.owns_thread_environments or self.owns_artifact_store
                or self.node_repl_companions is not None or self.cua_repl_companions is not None or self.mcp_connections is not None
                or self.hook_manager is not None):
            async def close_resources() -> None:
                try:
                    if self.hook_manager is not None:
                        await self.hook_manager.finalize_async_hooks()
                    if self._owned_commands is not None:
                        await self._owned_commands.shutdown()
                        if any(command.cleanup_pending for command in self._owned_commands._commands.values()):
                            raise RuntimeError("Agent thread commands still own unsettled process cleanup")
                    if self.close_thread_resources is not None:
                        await self.close_thread_resources()
                        self.close_thread_resources = None
                    if self.guardian_host is not None and self.owns_guardian_host:
                        await self.guardian_host.aclose()
                    if self.close_model is not None:
                        await self.close_model()
                        self.close_model = None
                    if self.node_repl_companions is not None:
                        await self.node_repl_companions.aclose()
                    if self.mcp_connections is not None:
                        await self.mcp_connections.aclose()
                    if self.cua_repl_companions is not None:
                        await self.cua_repl_companions.aclose()
                    if self.owns_thread_environments and self.thread_environments is not None:
                        await self.thread_environments.aclose()
                finally:
                    if self.owns_artifact_store:
                        await self.artifact_store.aclose()

            borrowers = {task for task in self.lifecycle_cleanup_tasks if not task.done()}
            if not borrowers:
                await close_resources()
                return

            async def shutdown_after_cleanup() -> None:
                while pending := {
                    task for task in self.lifecycle_cleanup_tasks
                    if task is not asyncio.current_task() and not task.done()
                }:
                    try:
                        await asyncio.wait(pending)
                    except asyncio.CancelledError:
                        continue
                await close_resources()

            self._command_shutdown_task = asyncio.create_task(shutdown_after_cleanup())
            retain_cleanup_task(self._command_shutdown_task, self.lifecycle_cleanup_tasks)

            def shutdown_completed(task: asyncio.Task) -> None:
                if not task.cancelled() and (error := task.exception()) is not None:
                    logger.error(
                        "Agent session %s resource shutdown failed", self.command_session_id,
                        exc_info=(type(error), error, error.__traceback__),
                    )

            self._command_shutdown_task.add_done_callback(shutdown_completed)


@dataclass(slots=True)
class QuerySubmission:
    """One turn's input and runtime overrides."""

    user_message: str
    session: AgentSession | None = None
    state: AgentState | None = None
    runtime: AgentLoopSessionContext = field(default_factory=AgentLoopSessionContext)
    # Compatibility fields for callers that predate AgentSession.  Keeping
    # these here lets SDK extensions and older integrations migrate without
    # bypassing QueryEngine's lifecycle owner.
    llm: LLMAdapter | None = None
    tool_registry: ToolRegistry | None = None
    artifact_store: ArtifactStore | None = None
    permission_checker: PermissionChecker | None = None
    agent_settings: AgentSettings | None = None
    token_budget: TokenBudget | None = None
    context_builder: ContextBuilder | None = None
    approval_handler: Callable[[str], Any] | None = None
    lifecycle_observer_factory: LifecycleObserverFactory | None = None
    workspace_root: Any | None = None
    def __post_init__(self) -> None:
        if self.session is None:
            missing = [
                name
                for name, value in (
                    ("llm", self.llm),
                    ("tool_registry", self.tool_registry),
                    ("artifact_store", self.artifact_store),
                    ("permission_checker", self.permission_checker),
                    ("agent_settings", self.agent_settings),
                    ("token_budget", self.token_budget),
                )
                if value is None
            ]
            if missing:
                raise TypeError(
                    "QuerySubmission requires session=AgentSession(...) or legacy fields: "
                    + ", ".join(missing)
                )
            self.session = AgentSession(
                llm=self.llm,
                tool_registry=self.tool_registry,
                artifact_store=self.artifact_store,
                permission_checker=self.permission_checker,
                agent_settings=self.agent_settings,
                token_budget=self.token_budget,
                context_builder=self.context_builder,
                approval_handler=self.approval_handler,
                lifecycle_observer_factory=self.lifecycle_observer_factory,
            )
        if self.workspace_root is not None:
            from pathlib import Path

            requested_root = Path(self.workspace_root).expanduser().resolve()
            existing_root = self.runtime.workspace_root
            if existing_root is not None and Path(existing_root).expanduser().resolve() != requested_root:
                raise ValueError(
                    "QuerySubmission workspace_root conflicts with its runtime workspace_root"
                )
            self.runtime.workspace_root = requested_root


@dataclass(frozen=True, slots=True)
class QueryTurnContext:
    """Prepared state for a single query turn, built by QueryEngine._setup_query.

    This replaces the ad-hoc setup block that was previously the first ~80 lines
    of ``run_agent_loop``.  By owning the setup here, QueryEngine becomes the
    single lifecycle owner: callers go through ``submit`` → ``_setup_query`` →
    runner → terminal transaction, and ``run_agent_loop`` is reduced to a pure
    ReAct iteration kernel.
    """

    user_message: str
    session: AgentSession
    state: AgentState
    metadata: dict[str, Any]
    settings: AgentSettings
    budget: TokenBudget
    context_builder: ContextBuilder
    skill_manager: Any | None = None
    permission_context: PermissionContext | None = None
    session_id: str = ""
    task_id: str = ""
    task_manager: Any | None = None
    background_manager: Any | None = None
    cancel_event: asyncio.Event | None = None
    stream_callback: Any | None = None
    emit_event: Any | None = None
    turn_kernel: TurnKernel | None = None
    startup_events: tuple[AgentEvent, ...] = ()
    checkpoint_restored: bool = False
    lifecycle_observer_factory: LifecycleObserverFactory | None = None
    run_context: RunContext = field(default_factory=RunContext)


class QuerySetupError(RuntimeError):
    """A setup failure after the durable run crossed the running boundary."""

    def __init__(
        self,
        cause: BaseException,
        *,
        completion_event: AgentEvent | None,
        metadata: dict[str, Any],
        state: AgentState,
        conversation_id: str,
        run_context: RunContext | None = None,
    ) -> None:
        self.cause = cause
        self.completion_event = completion_event
        self.metadata = metadata
        self.state = state
        self.conversation_id = conversation_id
        self.run_context = run_context or RunContext()
        super().__init__("MiniCode turn setup failed after durable run start")


class QueryEngine:
    """Stable entry point for a single user-query lifecycle.

    Owns the setup → run → finalize lifecycle. ``run_agent_loop`` is the private
    iteration kernel behind it; every caller goes through ``QueryEngine.submit``.
    """

    def __init__(
        self, runner: Callable[..., AsyncIterator[AgentEvent]] | None = None
    ) -> None:
        # The runner is the private loop kernel.  External code should not
        # import or call it directly.
        # Keep the default unresolved until submit-time. Besides preserving a
        # narrow test seam, this avoids copying the kernel reference into every
        # long-lived host session. QueryEngine remains its sole authority.
        self._runner = runner

    async def submit_filtered(
        self, submission: QuerySubmission
    ) -> AsyncIterator[AgentEvent]:
        """Compatibility stream containing only the legacy public events.

        ``submit`` now includes durable run lifecycle events.  Older SDK
        consumers used ``submit_filtered`` and expect those bookkeeping
        records to stay internal, so retain that narrow adapter while routing
        all execution through the canonical lifecycle.
        """
        hidden = {"agent.run.started", "agent.run.completed"}
        async with aclosing(self.submit(submission)) as owned_events:
            async for event in owned_events:
                if event.type not in hidden:
                    yield event

    async def submit(self, submission: QuerySubmission) -> AsyncIterator[AgentEvent]:
        """Run one query while enforcing MiniCode session single-flight."""
        session = submission.session
        if session is None:  # guarded by QuerySubmission.__post_init__
            raise TypeError("QuerySubmission session was not initialized")
        if session.active_turn:
            raise RuntimeError(
                "Agent session is already processing a prompt. Queue the message "
                "as steering/follow-up input or wait for the active turn to finish."
            )
        run_context = submission.runtime.run_context
        if session.closed:
            raise RuntimeError("The agent thread session is closed")
        if any(not task.done() for task in session.lifecycle_cleanup_tasks) or (
            run_context is not None
            and any(not task.done() for task in run_context.lifecycle_cleanup_tasks)
        ):
            raise RuntimeError("Agent session still owns pending lifecycle cleanup. Wait before reusing it.")
        if run_context is None:
            run_context = RunContext(lifecycle_cleanup_tasks=session.lifecycle_cleanup_tasks)
            submission.runtime.run_context = run_context
        else:
            session.lifecycle_cleanup_tasks = run_context.lifecycle_cleanup_tasks
        if run_context.thread_environments is None:
            run_context.thread_environments = session.thread_environments
        if run_context.environment_manager is None and run_context.thread_environments is not None:
            run_context.environment_manager = run_context.thread_environments.manager
        run_context.lifecycle_cleanup_receipts.clear()
        session.active_turn = True
        active_stream = self._submit_active(submission)
        thread_runtime = run_context.environment_thread_runtime
        turn_task = asyncio.current_task()
        try:
            if thread_runtime is not None:
                thread_runtime.retain_turn(turn_task, run_context.lifecycle_cleanup_tasks)
            async for event in active_stream:
                yield event
        finally:
            try:
                await active_stream.aclose()
            finally:
                try:
                    await run_context.close_environment_snapshots()
                finally:
                    session.active_turn = False
                    if thread_runtime is not None:
                        thread_runtime.release_turn(turn_task)

    def _resolve_runner(self) -> Callable[..., AsyncIterator[AgentEvent]]:
        return self._runner or run_agent_loop

    async def _submit_active(
        self, submission: QuerySubmission
    ) -> AsyncIterator[AgentEvent]:
        """Run one query and emit one public terminal event.

        Each turn-scoped event is stamped with an :class:`EventEnvelope`
        carrying ``task_id``, ``turn_id`` (captured from the first
        ``agent.run.started``) and a monotonic ``seq``.  This provides the
        stable correlation fields the frontend needs for canonical
        ``ActivityItem`` migration (plan §7.2, §20.4).
        """
        try:
            turn_ctx = self._setup_query(submission)
        except QuerySetupError as exc:
            for event in await self._setup_failure_events(submission, exc):
                yield event
            return
        session = turn_ctx.session
        conversation_id = str(
            turn_ctx.state.conversation_id
            or turn_ctx.metadata.get("conversation_id", "")
            or ""
        )
        envelope = EventEnvelope(
            task_id=turn_ctx.task_id,
            conversation_id=conversation_id,
        )
        journal = QueryJournalRecorder(
            journal=turn_ctx.run_context.execution_journal,
            metadata=turn_ctx.metadata,
            state=turn_ctx.state,
            context_builder=turn_ctx.context_builder,
            turn_kernel=turn_ctx.turn_kernel,
            conversation_id=conversation_id,
        )
        turn_ctx.run_context.capture_context_snapshot = journal.capture_context_snapshot
        host_emit_event = turn_ctx.emit_event
        async def emit_runtime_event(event_type, data):
            # Direct tool callbacks do not travel through the yielded query
            # stream. Commit native starts and async user messages before the
            # host sees them, including SDK sessions without a host callback.
            # CodeMode and extension callbacks retain their nested route.
            native_start = event_type == "runtime.span" and data.get("event") == "tool.started"
            async_user_message = event_type in {"item.started", "item.completed"} and data.get("item", {}).get("delivery") == "async"
            if ((native_start or async_user_message)
                    and (data.get("call_source") or {}).get("kind") not in {"code_mode", "extension"}):
                await journal.record_event_async(AgentEvent(event_type, data))
            if host_emit_event is not None:
                await host_emit_event(event_type, data)
        turn_ctx = replace(turn_ctx, emit_event=emit_runtime_event)
        terminal = QueryTerminalTransaction(turn_ctx=turn_ctx, journal=journal)
        lifecycle = LifecycleObserverOwner(run_context=turn_ctx.run_context, llm=session.llm)
        runner_scope = AsyncExitStack()
        terminal_event: AgentEvent | None = None
        from backend.agent.nested_tool_events import NestedToolEvents
        nested_events = NestedToolEvents(journal, run_context=turn_ctx.run_context, llm=session.llm, background_emit=host_emit_event)
        use_nested_stream = (session.tool_registry.get_tool("exec") is not None
                or session.tool_registry.get_tool("tool_exec") is not None
                or turn_ctx.run_context.extension_actions is not None
                or turn_ctx.skill_manager is not None)
        turn_ctx.run_context.publish_nested_event = nested_events.publish
        async def observe_with_events(operation):
            from backend.agent.nested_tool_events import CallbackCompleted
            async with aclosing(nested_events.run_callback(operation)) as updates:
                async for update in updates:
                    if isinstance(update, CallbackCompleted):
                        if update.result is not None:
                            await journal.flush_progress()
                            await to_thread_cancel_safe(journal.record_event, update.result)
                            yield update.result
                        continue
                    terminal.observe_runner_event(update)
                    if not should_emit_event(update):
                        continue
                    async with aclosing(observe_with_events(lifecycle.observe(update))) as nested_updates:
                        async for nested_update in nested_updates:
                            yield nested_update
                    yield update

        try:
            try:
                deadline = submission.runtime.deadline_controller.turn_deadline
                await await_preflight(
                    self._publish_system_prompt(turn_ctx),
                    deadline=deadline,
                    cancel_event=turn_ctx.cancel_event,
                    run_context=turn_ctx.run_context,
                    llm=session.llm,
                )
                lifecycle = LifecycleObserverOwner.create(
                    turn_ctx.lifecycle_observer_factory
                    or session.lifecycle_observer_factory,
                    runner=turn_ctx.run_context.lifecycle_runtime,
                    user_message=turn_ctx.user_message,
                    metadata=turn_ctx.metadata,
                    run_context=turn_ctx.run_context,
                    llm=session.llm,
                    images=turn_ctx.state.attachments or None,
                )
                await to_thread_cancel_safe(
                    journal.record_turn_started,
                    continuing=bool(turn_ctx.turn_kernel is not None and turn_ctx.turn_kernel.started),
                )
                async with aclosing(observe_with_events(await_preflight(
                    lifecycle.start(), deadline=deadline, cancel_event=turn_ctx.cancel_event,
                    run_context=turn_ctx.run_context, llm=session.llm,
                ))) as startup_observer_events:
                    async for observer_event in startup_observer_events:
                        envelope.stamp(observer_event)
                        yield observer_event
                runner = await runner_scope.enter_async_context(
                    aclosing(self._create_runner(turn_ctx, submission))
                )
                if turn_ctx.turn_kernel is not None:
                    for started_event in turn_ctx.turn_kernel.start_events():
                        envelope.stamp(started_event)
                        yield started_event
                for startup_event in turn_ctx.startup_events:
                    envelope.stamp(startup_event)
                    yield startup_event
            except asyncio.CancelledError:
                if is_turn_suspension_cancel(turn_ctx.run_context):
                    suspend_reason = str(turn_ctx.run_context.cancel_reason or "").strip() or "session_shutdown"
                    await terminal.suspend(reason=suspend_reason)
                    await await_task_despite_cancellation(
                        asyncio.create_task(lifecycle.finish(status="suspended", reason=suspend_reason))
                    )
                    raise
                async for event in self._terminal_events(
                    terminal,
                    lifecycle,
                    envelope,
                    terminal_done_event(
                        turn_ctx,
                        status="cancelled",
                        reason="startup_cancelled",
                    ),
                    validate=False,
                ):
                    yield event
                raise
            except PhaseDeadlineExceeded:
                async for event in self._terminal_events(
                    terminal, lifecycle, envelope,
                    terminal_done_event(turn_ctx, status="partial", reason="max_turn_seconds"),
                    validate=False,
                ):
                    yield event
                return
            except Exception:
                logger.exception("MiniCode turn startup failed")
                async for event in self._terminal_events(
                    terminal,
                    lifecycle,
                    envelope,
                    terminal_done_event(turn_ctx, status="failed", reason="startup_failed"),
                    leading_events=(
                        AgentEvent.error(
                            "MiniCode could not initialize the agent turn.",
                            recoverable=False,
                            error_type="startup",
                            error_code="startup_failed",
                        ),
                    ),
                    validate=False,
                ):
                    yield event
                return

            try:
                # Cancellation can arrive in the observer while the runner
                # is suspended at a tool event. Close that execution scope
                # before the exception path commits its terminal state.
                async with runner_scope:
                    if use_nested_stream:
                        # Transfer the generator close to its producer task. A
                        # pending anext must never race aclose in this caller.
                        runner_scope.pop_all()
                        event_stream = await runner_scope.enter_async_context(aclosing(nested_events.stream(runner)))
                    else:
                        event_stream = runner
                    async for event in event_stream:
                        mark_model_only_tool_event(event, turn_ctx.run_context.active_tool_registry)
                        if event.type == "item.started" and event.data["item"].get("type") == "agent_message":
                            turn_ctx.context_builder.guardian_evidence.reserve_assistant_order(event.data["item"]["id"])
                        if not use_nested_stream:
                            await journal.record_event_async(event)
                        terminal.observe_runner_event(event)
                        if event.type in {
                            "agent.run.started",
                            "agent.run.completed",
                            "agent.terminal.intent",
                        }:
                            continue
                        if not should_emit_event(event):
                            continue
                        if lifecycle.observer is not None:
                            async with aclosing(observe_with_events(lifecycle.observe(event))) as observer_events:
                                async for observer_event in observer_events:
                                    envelope.stamp(observer_event)
                                    yield observer_event
                        if event.type == "done":
                            terminal_event = terminal.accept_done(event)
                            continue
                        envelope.stamp(event)
                        yield event
            except asyncio.CancelledError:
                if is_turn_suspension_cancel(turn_ctx.run_context):
                    suspend_reason = str(turn_ctx.run_context.cancel_reason or "").strip() or "session_shutdown"
                    await terminal.suspend(reason=suspend_reason)
                    await await_task_despite_cancellation(
                        asyncio.create_task(lifecycle.finish(status="suspended", reason=suspend_reason))
                    )
                    raise
                async for event in self._terminal_events(
                    terminal,
                    lifecycle,
                    envelope,
                    terminal_done_event(
                        turn_ctx,
                        status="cancelled",
                        reason="user_interrupted",
                    ),
                    validate=False,
                ):
                    yield event
                raise
            except RequiredSkillUnavailableError as error:
                logger.warning("Required Skill admission failed: %s", error)
                async for event in self._terminal_events(
                    terminal, lifecycle, envelope,
                    terminal_done_event(turn_ctx, status="failed", reason="required_skill_unavailable"),
                    leading_events=(AgentEvent.error(str(error), recoverable=False, error_type="required_skill_unavailable"),),
                    validate=False,
                ):
                    yield event
                return
            except Exception:
                logger.exception("Agent runtime failed outside provider recovery")
                async for event in self._terminal_events(
                    terminal,
                    lifecycle,
                    envelope,
                    terminal_done_event(turn_ctx, status="failed", reason="runtime_error"),
                    leading_events=(
                        AgentEvent.error(
                            "MiniCode internal runtime processing failed. The turn "
                            "was stopped without retrying it as a model API error.",
                            recoverable=False,
                            error_type="runtime",
                        ),
                    ),
                    validate=False,
                ):
                    yield event
                return

            async for event in self._terminal_events(
                terminal,
                lifecycle,
                envelope,
                terminal_event or terminal.default_terminal(),
                validate=True,
            ):
                yield event
        finally:
            try:
                # Also owns a runner constructed before a startup event yield.
                # The stack is empty once the iteration scope has closed it.
                await runner_scope.aclose()
            finally:
                nested_events.close()
                if not terminal.finalized:
                    if is_turn_suspension_cancel(turn_ctx.run_context):
                        suspend_reason = str(turn_ctx.run_context.cancel_reason or "").strip() or "session_shutdown"
                        await terminal.suspend(reason=suspend_reason)
                        await await_task_despite_cancellation(
                            asyncio.create_task(lifecycle.finish(status="suspended", reason=suspend_reason))
                        )
                    else:
                        closed = await terminal.commit(
                            terminal_done_event(
                                turn_ctx,
                                status="cancelled",
                                reason="consumer_closed",
                            ),
                            validate=False,
                        )
                        observer_error = await lifecycle.finish(
                            status=closed.status,
                            reason=closed.reason,
                        )
                        if observer_error is not None:
                            await to_thread_cancel_safe(terminal.record_post_commit_event, observer_error)
                        cleanup = terminal.lifecycle_cleanup_event(closed.terminal_event)
                        if cleanup is not None:
                            await to_thread_cancel_safe(terminal.record_post_commit_event, cleanup)
                if submission.runtime.metadata is not None:
                    submission.runtime.metadata.update(turn_ctx.metadata)
                if turn_ctx.run_context.extension_actions is not None:
                    try:
                        await turn_ctx.run_context.extension_actions.flush()
                    finally:
                        turn_ctx.run_context.extension_actions.close()

    async def _setup_failure_events(
        self,
        submission: QuerySubmission,
        error: QuerySetupError,
    ) -> tuple[AgentEvent, ...]:
        envelope = EventEnvelope(
            task_id=str(submission.runtime.task_id or ""),
            conversation_id=error.conversation_id,
        )
        completion = error.completion_event
        commit_failed = terminal_commit_failed(completion)
        terminal = AgentEvent.done(
            status="failed",
            reason="terminal_commit_failed" if commit_failed else "startup_failed",
            usage_reported=False,
        )
        if completion is not None and completion.type == "agent.run.completed":
            duration_ms = completion.data.get("duration_ms")
            if duration_ms is not None:
                terminal.data["duration_ms"] = duration_ms
        events: list[AgentEvent] = []
        if not commit_failed:
            events.append(
                AgentEvent.error(
                    "MiniCode could not initialize the agent turn.",
                    recoverable=False,
                    error_type="startup",
                    error_code="startup_failed",
                )
            )
        if completion is not None:
            events.append(completion)
        try:
            await to_thread_cancel_safe(
                record_setup_failure,
                error.run_context.execution_journal,
                conversation_id=error.conversation_id,
                completion_event=completion,
                terminal_event=terminal,
                code_store=submission.session.code_store,
                turn_id=str(error.metadata.get("turn_id") or error.metadata.get("run_id") or ""),
            )
        except Exception as exc:
            logger.error(
                "Execution journal could not record setup failure: %s",
                exc,
                exc_info=True,
            )
            events.append(terminal_journal_failure_event(exc))
        events.append(terminal)
        for event in events:
            envelope.stamp(event)
        return tuple(events)

    @staticmethod
    async def _publish_system_prompt(turn_ctx: QueryTurnContext) -> None:
        if str(turn_ctx.metadata.get("system_prompt") or "").strip():
            return
        # The observer starts before canonical tool/hook binding. A preview
        # may read instructions, but must not execute old InstructionsLoaded
        # callbacks or consume the real builder's load/compaction reason.
        def render_prompt() -> str:
            preview = clone_context_builder(turn_ctx.context_builder, copy_history=False)
            preview.bind_hook_manager(None)
            return str(preview.base_system_prompt(turn_ctx.state) or "").strip()

        # Instruction discovery reads the filesystem. Keep transport and Stop
        # responsive while the preview's worker retains its borrowed history.
        rendered_prompt = await to_thread_cancel_safe(render_prompt)
        if rendered_prompt:
            turn_ctx.metadata["system_prompt"] = rendered_prompt

    def _create_runner(
        self,
        turn_ctx: QueryTurnContext,
        submission: QuerySubmission,
    ) -> AsyncGenerator[AgentEvent, None]:
        session = turn_ctx.session
        approval_handler = session.approval_handler
        if approval_handler is not None:
            original_approval = approval_handler
            async def observed_approval(*args, **kwargs):
                with session.code_store.elicitations.register():
                    return await original_approval(*args, **kwargs)
            approval_handler = observed_approval
        runner = self._resolve_runner()(
            user_message=turn_ctx.user_message,
            llm=session.llm,
            tool_registry=session.tool_registry,
            artifact_store=session.artifact_store,
            permission_checker=session.permission_checker,
            agent_settings=session.agent_settings,
            token_budget=session.token_budget,
            context_builder=turn_ctx.context_builder,
            state=turn_ctx.state,
            approval_handler=approval_handler,
            skill_manager=turn_ctx.skill_manager,
            permission_context=turn_ctx.permission_context,
            session_id=turn_ctx.session_id,
            task_id=turn_ctx.task_id,
            task_manager=turn_ctx.task_manager,
            background_manager=turn_ctx.background_manager,
            stream_callback=turn_ctx.stream_callback,
            emit_event=turn_ctx.emit_event,
            metadata=turn_ctx.metadata,
            run_context=turn_ctx.run_context,
            session_context=submission.runtime,
            turn_kernel=turn_ctx.turn_kernel,
            state_prepared=True,
            initial_max_iterations_limit=turn_ctx.state.max_iterations,
            turn_budget_controller=TurnBudgetController.from_settings(
                session.agent_settings,
                max_iterations=turn_ctx.state.max_iterations,
            ),
        )
        return cast(AsyncGenerator[AgentEvent, None], runner)

    @staticmethod
    async def _terminal_events(
        terminal: QueryTerminalTransaction,
        lifecycle: LifecycleObserverOwner,
        envelope: EventEnvelope,
        terminal_event: AgentEvent,
        *,
        leading_events: tuple[AgentEvent, ...] = (),
        validate: bool,
    ) -> AsyncIterator[AgentEvent]:
        result = await terminal.commit(terminal_event, validate=validate)
        observer_error = await lifecycle.finish(
            status=result.status,
            reason=result.reason,
        )
        events = [*leading_events, *result.evidence_events]
        if observer_error is not None:
            events.append(observer_error)
            journal_error = await to_thread_cancel_safe(terminal.record_post_commit_event, observer_error)
            if journal_error is not None:
                events.append(journal_error)
        cleanup = terminal.lifecycle_cleanup_event(result.terminal_event)
        if cleanup is not None:
            journal_error = await to_thread_cancel_safe(terminal.record_post_commit_event, cleanup)
            if journal_error is not None:
                events.append(journal_error)
        if result.completion_event is not None:
            events.append(result.completion_event)
        events.append(result.terminal_event)
        for event in events:
            envelope.stamp(event)
            yield event

    # ------------------------------------------------------------------
    # Lifecycle: setup & finalize (plan §8.2 — move setup out of loop)
    # ------------------------------------------------------------------

    def _setup_query(self, submission: QuerySubmission) -> QueryTurnContext:
        """Prepare all turn-level state before invoking the runner.

        This consolidates the session-context unpacking, metadata merge,
        settings/budget resolution, state
        initialization, and per-turn ephemeral clearing that was previously
        the first phase of ``run_agent_loop``.
        """
        started_at = time.monotonic()
        session = submission.session
        if session is None:  # guarded by QuerySubmission.__post_init__
            raise TypeError("QuerySubmission session was not initialized")
        sc = submission.runtime
        if sc.permission_grants is None:
            thread_grants = getattr(
                sc.run_context.environment_thread_runtime if sc.run_context is not None else None,
                "permission_grants",
                None,
            )
            sc.permission_grants = thread_grants if thread_grants is not None else session.permission_grants

        # Unpack session_context — the loop kernel no longer needs to do this.
        skill_manager = sc.skill_manager
        permission_context = sc.permission_context
        session_id = sc.session_id or session.command_session_id
        task_id = sc.task_id
        task_manager = sc.task_manager
        background_manager = (
            sc.background_manager if sc.background_manager is not None
            else session.command_manager(session_id)
        )
        cancel_event = sc.cancel_event
        stream_callback = sc.stream_callback
        emit_event = sc.emit_event

        # Build metadata from session_context.
        metadata: dict[str, Any] = dict(sc.metadata or {})
        run_context = sc.run_context or RunContext()
        run_context.turn_diff_tracker = None
        run_context.model_owner_task = asyncio.current_task()
        run_context.active_model_execution = run_context.model_execution
        run_context.active_tool_registry = None
        if run_context.retain_model is not None:
            run_context.retain_model(session.llm, asyncio.current_task())
        run_context.code_store = session.code_store
        ctx_owner = run_context.environment_thread_runtime or session
        if session.context_builder is not None:
            session.context_builder._async_compaction = ctx_owner.async_compaction
        runtime_value = run_context.agent_runtime
        if runtime_value is None:
            runtime_value = default_runtime()
        elif not isinstance(runtime_value, AgentRuntime):
            raise TypeError("RunContext agent_runtime must be an AgentRuntime")
        run_context.agent_runtime = runtime_value
        if sc.workspace_root is None and submission.workspace_root is not None:
            from pathlib import Path

            sc.workspace_root = Path(submission.workspace_root).expanduser().resolve()
        lifecycle_runtime = resolve_lifecycle_runtime(
            session_context=sc,
            run_context=run_context,
        )
        if lifecycle_runtime is None:
            lifecycle_runtime = session.lifecycle_runtime
        bind_execution = getattr(lifecycle_runtime, "for_execution", None)
        if bind_execution is not None:
            lifecycle_runtime = bind_execution(run_context)
        run_context.lifecycle_runtime = lifecycle_runtime
        # Mutable turn-owned sink.  The loop and adapters share this exact list
        # through copied metadata so side calls remain observable after submit.
        side_call_records: list[dict[str, Any]] = []
        metadata["_side_calls"] = side_call_records
        run_context.llm_turn_context = LLMTurnContext(
            side_call_records=side_call_records,
            cost_session_id=str(run_context.cost_session_id or session_id or ""),
            lifecycle_runtime=lifecycle_runtime,
        )
        # Every execution path, including SDK and subagent turns, receives the
        # same atomic turn/mailbox owner. WebSocket sessions inject their
        # conversation-scoped instance; other callers get a turn-scoped owner.
        if run_context.turn_input_queue is None:
            run_context.turn_input_queue = TurnInputQueue()
        if session_id:
            metadata.setdefault("session_id", session_id)
            metadata.setdefault("minicode_session_id", session_id)
        if sc.workspace_root:
            metadata.setdefault("workspace_root", str(sc.workspace_root))

        # Resolve cancel_event from metadata if not already set.
        if cancel_event is None:
            raw_cancel = metadata.get("cancel_event")
            if isinstance(raw_cancel, asyncio.Event):
                cancel_event = raw_cancel
        if cancel_event is None:
            cancel_event = asyncio.Event()
        run_context.cancel_event = cancel_event

        # Resolve settings from the session/config snapshot.
        settings = session.agent_settings or AgentSettings()
        sc.deadline_controller = TurnDeadlineController(
            max_turn_seconds=max(0.0, float(settings.max_turn_seconds or 0.0)),
        )
        sc.deadline_controller.start_turn(now=started_at)

        budget = session.token_budget or TokenBudget()

        # Build context builder if not provided.
        ctx = session.context_builder or ContextBuilder(
            token_budget=budget,
            agent_settings=settings,
            llm=session.llm,
            base_instructions=(
                run_context.model_execution.config.base_instructions
                if run_context.model_execution is not None
                else None
            ),
            developer_instructions=(
                run_context.model_execution.config.developer_instructions
                if run_context.model_execution is not None
                else None
            ),
        )
        # Startup observers need a projection, not repository execution under
        # the previous turn. The canonical bootstrap binds the new authority
        # before start_turn/build performs its Git snapshot.
        ctx.bind_tool_context(None)
        ctx.bind_llm_turn_context(run_context.llm_turn_context)
        session.context_builder = ctx
        run_context.context_builder = ctx
        run_context.plugin_capability_config = None
        run_context.plugin_capabilities_changed = False
        run_context.plugin_mcp_dirty = False
        run_context.plugin_capabilities_applied_revision = run_context.plugin_capabilities_revision
        run_context.plugin_install_tools = None
        if session.guardian_host is None:
            session.guardian_host = GuardianHostState(str(metadata.get("conversation_id") or session_id), root_source=run_context.guardian_evidence_source)
        session.guardian_host.bind(ctx)
        run_context.mcp_tool_approvals = session.mcp_tool_approvals
        run_context.guardian_review_service = session.guardian_host.service
        run_context.guardian_async_service = session.guardian_host.async_service
        run_context.node_repl_review_evidence = session.guardian_host.node_repl_review_evidence
        run_context.guardian_root_evidence_source = session.guardian_host.root_snapshot

        # Resolve max iterations and create/reuse state.
        max_iterations_limit = resolve_turn_max_iterations(settings)
        state = submission.state or AgentState(
            user_message=submission.user_message,
            max_iterations=max_iterations_limit,
            workspace_root=sc.workspace_root,
        )
        if sc.workspace_root is not None:
            state.workspace_root = sc.workspace_root
        else:
            sc.workspace_root = state.workspace_root

        # Selection, readable roots and model discovery share one turn snapshot.
        from backend.skills.manager import SkillManager

        skill_manager = skill_manager or ctx.skill_manager

        # Clear per-turn ephemeral state in the lifecycle owner. Only touch
        # real AgentState instances; compatibility tests may pass mock objects.
        if isinstance(state, AgentState):
            prepare_turn_state(
                state,
                settings=settings,
                user_message=submission.user_message,
                max_iterations=max_iterations_limit,
            )
            if isinstance(metadata, Mapping):
                resume_claims = metadata.get("_resume_mailbox_claims")
                if isinstance(resume_claims, list) and resume_claims:
                    state.prompt_context["delivered_swarm_message_claims"] = list(resume_claims)
            if isinstance(metadata, Mapping) and metadata.get("selected_skills"):
                state.prompt_context["selected_skills"] = [
                    dict(item)
                    for item in metadata["selected_skills"]
                    if isinstance(item, Mapping)
                ]
        # Permission checker with workspace root.
        permission_checker = session.permission_checker
        if isinstance(permission_checker, PermissionChecker):
            permission_checker = permission_checker.with_workspace_root(
                sc.workspace_root
            )

        # Keep the exact mutable session owner supplied by the host. Extension
        # context changes it in place; cloning it would leave the loop with
        # stale model and budget dependencies.
        session.permission_checker = permission_checker
        session.agent_settings = settings
        session.token_budget = budget
        session.context_builder = ctx
        submission.runtime.agent_session = session

        try:
            turn_kernel = TurnKernel.create(
                metadata=metadata,
                state=state,
                budget=budget,
                task_id=task_id,
                session_id=session_id,
                emit_event=emit_event,
                initial_user_message=submission.user_message,
                run_context=run_context,
            )
        except Exception as exc:
            # ``TurnKernel.create`` itself crosses the durable running boundary
            # before constructing the kernel.  If construction fails, recover
            # the terminal fact here so callers still receive one canonical
            # startup failure envelope.
            completion_event: AgentEvent | None = None
            runtime = run_context.agent_runtime
            run_id = str(metadata.get("run_id") or "").strip()
            get_run = getattr(runtime, "get_run", None)
            record = get_run(run_id) if run_id and callable(get_run) else None
            if record is not None and str(getattr(record, "status", "")) == "running":
                try:
                    committed = runtime.commit_terminal(
                        run_id,
                        "failed",
                        summary="startup_failed",
                        terminal_reason="startup_failed",
                        error="startup_failed",
                    )
                    completion_event = AgentEvent.agent_run_completed(committed)
                except TerminalCommitError as commit_error:
                    completion_event = AgentEvent.error(
                        "MiniCode could not durably commit the startup failure.",
                        recoverable=False,
                        error_type="terminal_commit_failed",
                        error_code=f"runtime.{commit_error.failure_kind}",
                    )
                    completion_event.data.update(
                        {
                            "run_id": run_id,
                            "terminal_commit_failed": True,
                            "failure_kind": commit_error.failure_kind,
                        }
                    )
            elif record is not None:
                completion_event = AgentEvent.agent_run_completed(record)
            raise QuerySetupError(
                exc,
                completion_event=completion_event,
                metadata=metadata,
                state=state,
                conversation_id=str(
                    getattr(state, "conversation_id", "")
                    or metadata.get("conversation_id", "")
                    or ""
                ),
                run_context=run_context,
            ) from exc
        try:
            run_record = turn_kernel.run_record
            if run_record.conversation_id:
                metadata.setdefault("conversation_id", run_record.conversation_id)
            if isinstance(skill_manager, SkillManager):
                captured_request = run_context.start_request
                already_captured = captured_request is not None and skill_manager is captured_request.skill_manager
                execution = run_context.model_execution
                ctx.bind_skill_manager(skill_manager, sc.workspace_root, refresh=True,
                    config_stack=execution.config.config_layer_stack if execution is not None else None,
                    force_reload=not already_captured, turn_id=str(metadata["turn_id"]))
                skill_manager = ctx.skill_manager

            recovery = prepare_query_recovery(
                session_id=session_id,
                conversation_id=str(
                    run_record.conversation_id
                    or getattr(state, "conversation_id", "")
                    or metadata.get("conversation_id", "")
                    or ""
                ),
                metadata=metadata,
                state=state,
                context_builder=ctx,
                max_iterations_budget=max_iterations_limit,
                current_run_id=run_record.run_id,
                agent_runtime=run_context.agent_runtime,
                skill_manager=skill_manager,
                execution_journal=run_context.execution_journal,
                connected_mcp_servers=run_context.connected_mcp_servers,
                mcp_manager=run_context.mcp_manager,
                checkpoint_base_dir=run_context.agent_runtime.state_root,
            )
            if recovery.restored or metadata.get("_turn_admission_restored"):
                turn_kernel.discard_scheduled_user_input()

            turn_context = QueryTurnContext(
                user_message=submission.user_message,
                session=session,
                state=state,
                metadata=metadata,
                settings=settings,
                budget=budget,
                context_builder=ctx,
                skill_manager=skill_manager,
                permission_context=permission_context,
                session_id=session_id,
                task_id=task_id,
                task_manager=task_manager,
                background_manager=background_manager,
                cancel_event=cancel_event,
                stream_callback=stream_callback,
                emit_event=emit_event,
                turn_kernel=turn_kernel,
                startup_events=recovery.startup_events,
                checkpoint_restored=recovery.restored,
                lifecycle_observer_factory=(
                    submission.lifecycle_observer_factory
                    or session.lifecycle_observer_factory
                ),
                run_context=run_context,
            )
            if bind_execution is not None:
                from backend.agent.extension_actions import ExtensionExecutionActions
                run_context.extension_actions = ExtensionExecutionActions(turn_context)
            return turn_context
        except Exception as exc:
            # The durable run crossed the running boundary before recovery and
            # context preparation.  Close it on every setup failure so startup
            # cannot strand a record that recovery later misclassifies.
            completion_event: AgentEvent | None = None
            try:
                completion_event = turn_kernel.abort_startup(reason="startup_failed")
            except Exception as abort_error:
                logger.warning(
                    "Unable to commit startup failure after query setup error",
                    exc_info=True,
                )
                completion_event = AgentEvent.error(
                    "MiniCode could not durably commit the startup failure.",
                    recoverable=False,
                    error_type="terminal_commit_failed",
                    error_code="runtime.startup_abort_failed",
                )
                completion_event.data.update({
                    "run_id": turn_kernel.run_record.run_id,
                    "terminal_commit_failed": True,
                    "failure_kind": type(abort_error).__name__,
                })
            raise QuerySetupError(
                exc,
                completion_event=completion_event,
                metadata=metadata,
                state=state,
                conversation_id=str(
                    getattr(state, "conversation_id", "")
                    or metadata.get("conversation_id", "")
                    or ""
                ),
                run_context=run_context,
            ) from exc
