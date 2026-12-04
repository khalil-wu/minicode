from __future__ import annotations

import inspect
import asyncio
from contextlib import aclosing
import json
from collections.abc import AsyncIterator
from dataclasses import replace
from pathlib import Path
from typing import Any, Callable, Iterable, get_args, get_origin, get_type_hints
from uuid import uuid4

from backend.agent.code_execution_store import CodeExecutionStore
from backend.agent.context import ContextBuilder
from backend.agent.conversation_query_guard import conversation_query_guards
from backend.agent.loop import AgentLoopSessionContext
from backend.agent.message import AgentEvent
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.run_context import RunContext
from backend.agent.environment_selection import EnvironmentManagerLease, TurnEnvironmentRequest
from backend.environments.manager import EnvironmentManager
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.terminal.manager import BackgroundCommandManager
from backend.agent.execution_journal import ExecutionJournal, execution_journal_owner
from backend.agent.state import AgentState
from backend.agent.tool_batch_execution import execute_tool_batch
from backend.artifact.store import ArtifactStore
from backend.async_cleanup import retain_cleanup_task
from backend.config import AgentSettings, AppConfig, PermissionSettings, TokenBudget, load_config
from backend.feature_flags import feature_enabled
from backend.llm.base import LLMAdapter, ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.permissions.grants import PermissionGrantStore
from backend.sandbox.policy import SandboxPolicy
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.registry import ToolRegistry


JsonSchema = dict[str, Any]
ToolCallable = Callable[..., Any]


class FunctionTool(BaseTool):
    """SDK adapter that exposes a Python callable as a MiniCode tool."""

    third_party = True

    def __init__(
        self,
        *,
        name: str,
        description: str,
        func: ToolCallable,
        parameters: JsonSchema | None = None,
        permission: PermissionLevel | str = PermissionLevel.AUTO,
        read_only: bool = True,
        strict: bool = True,
    ) -> None:
        self.name = name
        self.description = description
        self._func = func
        self._parameters = parameters or _schema_from_callable(func)
        self.permission = _coerce_permission(permission)
        self.read_only = bool(read_only)
        # An arbitrary embedding callable that is not declared read-only must
        # be treated as an external side effect.  MiniCode cannot infer that it
        # only mutates the workspace, so fail toward the broader capability.
        self.mutates_external_state = not self.read_only
        self.open_world = not self.read_only
        self.strict = bool(strict)

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters=self._parameters,
            strict=self.strict,
        )

    async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
        kwargs = dict(args or {})
        if _callable_accepts_context(self._func):
            kwargs.setdefault("context", context)
        result = self._func(**kwargs)
        if inspect.isawaitable(result):
            result = await result
        return _coerce_tool_result(result)


def tool(
    func: ToolCallable | None = None,
    *,
    name: str | None = None,
    description: str | None = None,
    parameters: JsonSchema | None = None,
    permission: PermissionLevel | str = PermissionLevel.AUTO,
    read_only: bool = True,
    strict: bool = True,
) -> FunctionTool | Callable[[ToolCallable], FunctionTool]:
    """Expose a Python callable as a MiniCode tool.

    Can be used as ``tool(fn, ...)`` or ``@tool(...)``.
    """

    def _wrap(target: ToolCallable) -> FunctionTool:
        tool_name = name or target.__name__
        return FunctionTool(
            name=tool_name,
            description=description or inspect.getdoc(target) or tool_name,
            func=target,
            parameters=parameters,
            permission=permission,
            read_only=read_only,
            strict=strict,
        )

    if func is not None:
        return _wrap(func)
    return _wrap


def create_tool_registry(*tools: BaseTool) -> ToolRegistry:
    registry = ToolRegistry()
    for sdk_tool in tools:
        registry.register(sdk_tool)
    return registry


class SDKSession:
    """Stateful SDK runner with reusable context history and fork support."""

    def __init__(
        self,
        *,
        session_id: str = "sdk",
        context_builder: ContextBuilder | None = None,
        metadata: dict[str, Any] | None = None,
        **query_kwargs: Any,
    ) -> None:
        self.session_id = session_id
        self.context_builder = context_builder or ContextBuilder()
        self.metadata = dict(metadata or {"source": "sdk"})
        self._query_kwargs = dict(query_kwargs)
        configured_workspace = self._query_kwargs.get("workspace_root")
        self._query_kwargs["workspace_root"] = Path(
            configured_workspace if configured_workspace is not None else Path.cwd()
        ).expanduser().resolve()
        self._active_query = False
        self._closed = False
        self._active_query_task: asyncio.Task | None = None
        self._active_query_stream: AsyncIterator[AgentEvent] | None = None
        self._active_run_context: RunContext | None = None
        self.lifecycle_cleanup_tasks: set[asyncio.Task] = set()
        self._lifecycle_cleanup_waiters: set[asyncio.Task] = set()
        self._code_stores: dict[str, CodeExecutionStore] = {}
        self._permission_grants: dict[str, PermissionGrantStore] = {}
        external_commands = self._query_kwargs.pop("background_manager", None)
        self._owns_commands = external_commands is None
        self._commands = (
            external_commands
            if external_commands is not None
            else BackgroundCommandManager(session_id=session_id)
        )
        self._environment_manager = self._query_kwargs.pop("environment_manager", None)
        self._environment_manager_lease: EnvironmentManagerLease | None = None
        self._thread_environments = None
        self._inherited_turn_environments = None
        self._user_shell = None
        self.node_repl_companions = None
        self.cua_repl_companions = None

    async def aclose(self) -> None:
        self._closed = True
        if self._active_run_context is not None:
            self._active_run_context.cancel_event.set()
        stream = self._active_query_stream
        if stream is not None:
            if stream.ag_running and self._active_query_task is not asyncio.current_task():
                self._active_query_task.cancel()
                await asyncio.gather(self._active_query_task, return_exceptions=True)
            else:
                await stream.aclose()
        while pending := {
            task for task in self.lifecycle_cleanup_tasks | self._lifecycle_cleanup_waiters
            if not task.done()
        }:
            await asyncio.wait(pending)
        await asyncio.gather(*(store.aclose() for store in self._code_stores.values()))
        if self._owns_commands:
            await self._commands.shutdown()
        if self.node_repl_companions is not None:
            await self.node_repl_companions.aclose()
        if self.cua_repl_companions is not None:
            await self.cua_repl_companions.aclose()
        if self._thread_environments is not None:
            await self._thread_environments.aclose()
        if self._inherited_turn_environments is not None:
            await self._inherited_turn_environments.aclose()
            self._inherited_turn_environments = None
        if self._environment_manager_lease is not None:
            await self._environment_manager_lease.aclose()
        self._code_stores.clear()
        self._permission_grants.clear()
        self._active_query = False
        self._active_query_task = None
        self._active_query_stream = None
        self._active_run_context = None

    async def __aenter__(self) -> SDKSession:
        return self

    async def __aexit__(self, *_exc: Any) -> None:
        await self.aclose()

    async def query(self, message: str, **overrides: Any) -> AsyncIterator[AgentEvent]:
        if self._closed:
            raise RuntimeError("SDK session is closed. Create a new session before submitting a prompt.")
        if self._active_query or any(not task.done() for task in self.lifecycle_cleanup_tasks):
            raise RuntimeError(
                "SDK session is already processing a prompt. Wait for the active "
                "query to finish before submitting another one."
            )
        self._active_query = True
        self._active_query_task = asyncio.current_task()
        try:
            run_kwargs = dict(self._query_kwargs)
            run_kwargs.update(overrides)
            metadata = dict(self.metadata)
            metadata.update(run_kwargs.pop("metadata", {}) or {})
            session_id = str(run_kwargs.pop("session_id", self.session_id))
            context_builder = run_kwargs.pop("context_builder", self.context_builder)
            run_kwargs.setdefault("background_manager", self._commands)
            run_context = run_kwargs.pop("run_context", None)
            if run_context is None:
                run_context = RunContext(lifecycle_cleanup_tasks=self.lifecycle_cleanup_tasks)
            else:
                self.lifecycle_cleanup_tasks = run_context.lifecycle_cleanup_tasks
            if self._user_shell is None and run_context.user_shell is not None:
                self._user_shell = dict(run_context.user_shell)
            elif self._user_shell is not None:
                run_context.user_shell = dict(self._user_shell)
            manager = run_kwargs.pop("environment_manager", self._environment_manager or run_context.environment_manager)
            if manager is None:
                from backend.config import STATE_ROOT
                from backend.workspace.executor_local import LocalExecutionEnvironmentBackend

                manager = EnvironmentManager(STATE_ROOT, local_backend=LocalExecutionEnvironmentBackend())
                self._environment_manager_lease = EnvironmentManagerLease.own(manager)
            self._environment_manager = manager
            run_context.environment_manager = manager
            run_context.environment_manager_lease = self._environment_manager_lease
            external_thread_runtime = run_context.environment_thread_runtime
            if external_thread_runtime is not None:
                run_context.thread_environments = getattr(external_thread_runtime, "thread_environments", None)
            else:
                run_context.thread_environments = self._thread_environments
            run_context.inherited_turn_environments = self._inherited_turn_environments
            self._inherited_turn_environments = None
            run_context.retain_thread_environments = True
            run_context.node_repl_owner = self
            if run_context.cancel_event is None:
                run_context.cancel_event = asyncio.Event()
            self._active_run_context = run_context
            run_kwargs["run_context"] = run_context
            run_kwargs["lifecycle_cleanup_waiters"] = self._lifecycle_cleanup_waiters
            code_owner = str(metadata.get("conversation_id") or session_id)
            if "code_store" not in run_kwargs:
                run_kwargs["code_store"] = self._code_stores.setdefault(code_owner, CodeExecutionStore())
            if "permission_grants" not in run_kwargs:
                thread_grants = getattr(run_context.environment_thread_runtime, "permission_grants", None)
                run_kwargs["permission_grants"] = (
                    thread_grants
                    if thread_grants is not None
                    else self._permission_grants.setdefault(code_owner, PermissionGrantStore())
                )
            stream = query(
                message,
                session_id=session_id,
                context_builder=context_builder,
                metadata=metadata,
                **run_kwargs,
            )
            self._active_query_stream = stream
            async with aclosing(stream):
                async for event in stream:
                    yield event
        finally:
            if self._active_run_context is not None:
                if self._active_run_context.environment_thread_runtime is not None:
                    self._active_run_context.environment_thread_runtime.thread_environments = (
                        self._active_run_context.thread_environments
                    )
                else:
                    self._thread_environments = self._active_run_context.thread_environments
                if self._active_run_context.user_shell is not None:
                    self._user_shell = dict(self._active_run_context.user_shell)
            self._active_query = False
            self._active_query_task = None
            self._active_query_stream = None
            self._active_run_context = None

    async def resume_with_context(self, message: str = "继续", **overrides: Any) -> AsyncIterator[AgentEvent]:
        async with aclosing(self.query(message, **overrides)) as stream:
            async for event in stream:
                yield event

    def fork(
        self,
        *,
        session_id: str | None = None,
        system_note: str | None = None,
        metadata: dict[str, Any] | None = None,
        run_context: RunContext | None = None,
    ) -> "SDKSession":
        """Copy history with fresh execution owners and shared host services.

        Custom callbacks scoped to a child run can be supplied through its own
        run_context; a fork never reuses the parent's active execution state.
        """
        if self._closed:
            raise RuntimeError("SDK session is closed and cannot be forked.")
        if self._active_query or any(not task.done() for task in self.lifecycle_cleanup_tasks):
            raise RuntimeError("SDK session still owns an active query or pending lifecycle cleanup.")
        child_metadata = dict(self.metadata)
        child_metadata.update(metadata or {})
        child_kwargs = {
            key: value for key, value in self._query_kwargs.items()
            if key not in {"run_context", "state", "code_store", "background_manager"}
        }
        inherited = self._query_kwargs.get("run_context")
        if run_context is not None:
            child_kwargs["run_context"] = run_context
        elif inherited is not None:
            child_kwargs["run_context"] = RunContext(
                model_execution=inherited.model_execution,
                agent_runtime=inherited.agent_runtime,
                window_binding_token=inherited.window_binding_token,
                conversation_repository=inherited.conversation_repository,
                mcp_manager=inherited.environment_host_mcp_manager if inherited.environment_host_captured else inherited.mcp_manager,
                mcp_owner_session_id=inherited.mcp_owner_session_id,
                skill_manager=inherited.environment_host_skill_manager if inherited.environment_host_captured else inherited.skill_manager,
                environment_host_mcp_manager=inherited.environment_host_mcp_manager,
                environment_host_skill_manager=inherited.environment_host_skill_manager,
                environment_host_captured=inherited.environment_host_captured,
                workspace_context=inherited.workspace_context,
                requires_explicit_workspace=inherited.requires_explicit_workspace,
                connected_mcp_servers=inherited.connected_mcp_servers,
                permission_context_provider=inherited.permission_context_provider,
                toolset_policy=inherited.toolset_policy,
                session_toolset_policy=inherited.session_toolset_policy,
            )
        child = SDKSession(
            session_id=session_id or f"{self.session_id}-fork",
            context_builder=_clone_context_builder(self.context_builder),
            metadata=child_metadata,
            **child_kwargs,
        )
        child._environment_manager = self._environment_manager
        child._user_shell = dict(self._user_shell) if self._user_shell is not None else None
        if self._environment_manager_lease is not None:
            child._environment_manager_lease = self._environment_manager_lease.clone()
        if self._thread_environments is not None:
            child._inherited_turn_environments = self._thread_environments.snapshot_now()
        if system_note:
            child.context_builder.append_system_note(system_note)
        return child


def create_session(**kwargs: Any) -> SDKSession:
    return SDKSession(**kwargs)


def create_sdk_mcp_server(
    *tools: BaseTool,
    name: str = "minicode-sdk",
    instructions: str | None = None,
    permission_checker: PermissionChecker | None = None,
    permission_context: PermissionContext | None = None,
    workspace_root: str | Path | None = None,
    artifact_store: ArtifactStore | None = None,
):
    """Expose SDK tools through an in-process FastMCP server."""
    try:
        from mcp.server.fastmcp import FastMCP
    except ImportError as exc:  # pragma: no cover - depends on optional package
        raise RuntimeError("create_sdk_mcp_server() requires the MCP SDK package.") from exc

    server = FastMCP(
        name,
        instructions=instructions
        or "MiniCode SDK MCP server exposing tools registered by the embedding application.",
    )
    for sdk_tool in tools:
        schema = sdk_tool.get_schema()
        server.add_tool(
            _mcp_callable_for_tool(
                sdk_tool,
                server_name=name,
                permission_checker=permission_checker,
                permission_context=permission_context,
                workspace_root=workspace_root,
                artifact_store=artifact_store,
            ),
            name=schema.name,
            description=schema.description,
        )
    return server


async def query(
    message: str,
    *,
    llm: LLMAdapter | None = None,
    tool_registry: ToolRegistry | None = None,
    artifact_store: ArtifactStore | None = None,
    permission_checker: PermissionChecker | None = None,
    permission_context: PermissionContext | None = None,
    permission_grants: PermissionGrantStore | None = None,
    approval_handler: Callable[[str], Any] | None = None,
    tools: Iterable[BaseTool] | None = None,
    config: AppConfig | None = None,
    agent_settings: AgentSettings | None = None,
    token_budget: TokenBudget | None = None,
    state: AgentState | None = None,
    context_builder: ContextBuilder | None = None,
    session_id: str = "sdk",
    background_manager: BackgroundCommandManager | None = None,
    code_store: CodeExecutionStore | None = None,
    run_context: RunContext | None = None,
    environment_manager: EnvironmentManager | None = None,
    environment_requests: tuple[TurnEnvironmentRequest, ...] | None = None,
    lifecycle_cleanup_waiters: set[asyncio.Task] | None = None,
    workspace_root: str | Path | None = None,
    max_iterations: int | None = None,
    emit_event: Callable[[str, dict[str, Any]], Any] | None = None,
    metadata: dict[str, Any] | None = None,
) -> AsyncIterator[AgentEvent]:
    """Run one SDK turn under MiniCode's process-wide conversation fence."""
    effective_metadata = dict(metadata or {"source": "sdk"})
    metadata_conversation_id = str(
        effective_metadata.get("conversation_id") or ""
    ).strip()
    state_conversation_id = str(
        state.conversation_id if state is not None else ""
    ).strip()
    if (
        metadata_conversation_id
        and state_conversation_id
        and metadata_conversation_id != state_conversation_id
    ):
        raise ValueError(
            "SDK metadata conversation_id conflicts with the supplied AgentState"
        )
    conversation_id = metadata_conversation_id or state_conversation_id
    if conversation_id:
        effective_metadata["conversation_id"] = conversation_id
    owner_session_id = str(effective_metadata.get("session_id") or session_id or "sdk").strip()
    claim = conversation_query_guards().try_start(
        conversation_id,
        owner_id=f"sdk:{owner_session_id}:{uuid4().hex}",
    )
    if claim is None:
        active = conversation_query_guards().active_claim(conversation_id)
        error = AgentEvent.error(
            "This conversation already has an active turn.",
            recoverable=True,
            error_type="conversation_busy",
        )
        error.data["conversation_id"] = conversation_id
        yield error
        done = AgentEvent.done(status="failed", reason="conversation_busy")
        done.data["conversation_id"] = conversation_id
        if active is not None:
            done.data["active_generation"] = active.generation
        yield done
        return
    run_context = run_context if run_context is not None else RunContext()
    manager_lease = None
    waiters = lifecycle_cleanup_waiters if lifecycle_cleanup_waiters is not None else set()
    try:
        if environment_manager is not None:
            run_context.environment_manager = environment_manager
        if run_context.environment_manager is None:
            from backend.config import STATE_ROOT
            from backend.workspace.executor_local import LocalExecutionEnvironmentBackend

            manager_lease = EnvironmentManagerLease.own(EnvironmentManager(STATE_ROOT,
                local_backend=LocalExecutionEnvironmentBackend()))
            run_context.environment_manager = manager_lease.manager
            run_context.environment_manager_lease = manager_lease
        if environment_requests is not None:
            run_context.environment_requests = environment_requests
        async with aclosing(_query_unclaimed(
            message,
            llm=llm,
            tool_registry=tool_registry,
            artifact_store=artifact_store,
            permission_checker=permission_checker,
            permission_context=permission_context,
            permission_grants=permission_grants,
            approval_handler=approval_handler,
            tools=tools,
            config=config,
            agent_settings=agent_settings,
            token_budget=token_budget,
            state=state,
            context_builder=context_builder,
            session_id=session_id,
            background_manager=background_manager,
            code_store=code_store,
            run_context=run_context,
            workspace_root=workspace_root,
            max_iterations=max_iterations,
            emit_event=emit_event,
            metadata=effective_metadata,
        )) as stream:
            async for event in stream:
                if not conversation_query_guards().owns(claim):
                    done = AgentEvent.done(status="cancelled", reason="conversation_ownership_lost")
                    done.data["conversation_id"] = conversation_id
                    yield done
                    return
                yield event
    finally:
        conversation_query_guards().end_after_cleanup(
            claim, tasks=run_context.lifecycle_cleanup_tasks, waiters=waiters,
        )
        if manager_lease is not None:
            await manager_lease.aclose()


async def _query_unclaimed(
    message: str,
    *,
    llm: LLMAdapter | None = None,
    tool_registry: ToolRegistry | None = None,
    artifact_store: ArtifactStore | None = None,
    permission_checker: PermissionChecker | None = None,
    permission_context: PermissionContext | None = None,
    permission_grants: PermissionGrantStore | None = None,
    approval_handler: Callable[[str], Any] | None = None,
    tools: Iterable[BaseTool] | None = None,
    config: AppConfig | None = None,
    agent_settings: AgentSettings | None = None,
    token_budget: TokenBudget | None = None,
    state: AgentState | None = None,
    context_builder: ContextBuilder | None = None,
    session_id: str = "sdk",
    background_manager: BackgroundCommandManager | None = None,
    code_store: CodeExecutionStore | None = None,
    run_context: RunContext,
    workspace_root: str | Path | None = None,
    max_iterations: int | None = None,
    emit_event: Callable[[str, dict[str, Any]], Any] | None = None,
    metadata: dict[str, Any] | None = None,
) -> AsyncIterator[AgentEvent]:
    """Run MiniCode programmatically and yield the same AgentEvent stream as WS.

    Dependencies are injectable for tests and embedded runtimes. When omitted,
    the SDK builds the normal local config, LLM adapter, tool registry,
    artifact store, and permission checker.
    """
    if not feature_enabled("sdk_query", True):
        raise RuntimeError("MiniCode SDK query is disabled by the sdk_query feature flag.")

    state_workspace = state.workspace_root if state is not None else None
    requested_workspace_root = (
        Path(workspace_root).expanduser().resolve()
        if workspace_root is not None
        else None
    )
    state_workspace_root = (
        Path(state_workspace).expanduser().resolve()
        if state_workspace is not None
        else None
    )
    if (
        requested_workspace_root is not None
        and state_workspace_root is not None
        and requested_workspace_root != state_workspace_root
    ):
        raise ValueError(
            "SDK workspace_root conflicts with the supplied AgentState"
        )
    resolved_workspace_root = (
        requested_workspace_root or state_workspace_root or Path.cwd().resolve()
    )
    selected_snapshot = run_context.model_execution
    config = config or (selected_snapshot.config if selected_snapshot is not None
        else load_config(cwd=resolved_workspace_root))
    owns_artifact_store = artifact_store is None
    artifact_store = artifact_store if artifact_store is not None else ArtifactStore()
    if llm is None:
        if selected_snapshot is not None:
            llm = selected_snapshot.llm
        else:
            from backend.llm.model_registry import create_session_llm

            llm = create_session_llm(config)
    tool_registry_built = tool_registry is None
    if tool_registry is None:
        from backend.services.tool_registry_factory import build_tool_registry

        tool_registry = build_tool_registry(
            artifact_store,
            workspace_root=resolved_workspace_root,
            config=config,
        )
    for sdk_tool in tools or ():
        tool_registry.register(sdk_tool)
    from backend.memory.manager import MemoryManager
    from backend.memory.settings import memory_policy_snapshot
    from backend.tools.memory_tools import memory_tools_for_run

    if run_context.environment_thread_runtime is not None:
        config = replace(
            config,
            memories=run_context.environment_thread_runtime.capture_memory_settings(config.memories),
        )
    sdk_memory_policy = memory_policy_snapshot(config)
    sdk_memory_manager = (
        await asyncio.to_thread(
            MemoryManager.for_workspace,
            resolved_workspace_root,
            version=config.memories.version,
        )
        if sdk_memory_policy["enabled"] and sdk_memory_policy["use_memories"]
        else None
    )
    if tool_registry_built:
        tool_registry = memory_tools_for_run(
            tool_registry,
            sdk_memory_manager.file_memory
            if (sdk_memory_manager is not None and config.memories.dedicated_tools)
            else None,
        )
    permission_checker = permission_checker or PermissionChecker(
        config.permissions,
        resolved_workspace_root,
    )
    agent_settings = agent_settings or config.agent
    token_budget = token_budget or config.token_budget
    if max_iterations is not None:
        agent_settings = replace(agent_settings, max_iterations=max_iterations)
    conversation_id = str(
        (metadata or {}).get("conversation_id")
        or (state.conversation_id if state is not None else "")
        or ""
    ).strip()
    state = state or AgentState(
        user_message=message,
        max_iterations=agent_settings.max_iterations,
        conversation_id=conversation_id,
        workspace_root=resolved_workspace_root,
    )
    state.conversation_id = str(
        conversation_id or state.conversation_id or ""
    ).strip()
    state.workspace_root = resolved_workspace_root
    effective_metadata = dict(metadata or {"source": "sdk"})
    if state.conversation_id:
        effective_metadata["conversation_id"] = state.conversation_id
    effective_metadata["workspace_root"] = str(resolved_workspace_root)
    effective_metadata.setdefault("memory_settings", sdk_memory_policy)
    if context_builder is None:
        context_builder = ContextBuilder(
            token_budget=token_budget,
            agent_settings=agent_settings,
            memory_manager=sdk_memory_manager,
            llm=llm,
            conversation_id=state.conversation_id,
            workspace_root=resolved_workspace_root,
            base_instructions=config.base_instructions,
            developer_instructions=config.developer_instructions,
        )
    elif getattr(context_builder, "_memory_manager", None) is None and sdk_memory_manager is not None:
        context_builder._memory_manager = sdk_memory_manager

    # Route through the same QueryEngine the WS path uses so both entry points
    # share one lifecycle: workspace-root rebinding on the permission checker
    # and adapter-only event filtering (tool_call_start/delta stay internal).
    issuing_config = replace(config, agent=agent_settings, token_budget=token_budget)
    run_context.model_execution = (
        replace(selected_snapshot, config=issuing_config)
        if selected_snapshot is not None and selected_snapshot.llm is llm
        else ModelExecutionSnapshot.capture(issuing_config, llm)
    )
    effective_permission_grants = (
        permission_grants
        if permission_grants is not None
        else getattr(run_context.environment_thread_runtime, "permission_grants", None)
        or PermissionGrantStore()
    )
    submission = QuerySubmission(
        user_message=message,
        session=AgentSession(
            llm=llm,
            tool_registry=tool_registry,
            artifact_store=artifact_store,
            owns_artifact_store=owns_artifact_store,
            permission_checker=permission_checker,
            approval_handler=approval_handler,
            agent_settings=agent_settings,
            token_budget=token_budget,
            context_builder=context_builder,
            code_store=code_store or CodeExecutionStore(),
            owns_code_store=code_store is None,
            permission_grants=effective_permission_grants,
            lifecycle_cleanup_tasks=run_context.lifecycle_cleanup_tasks,
        ),
        state=state,
        runtime=AgentLoopSessionContext(
            permission_context=permission_context,
            permission_grants=effective_permission_grants,
            cancel_event=run_context.cancel_event,
            workspace_root=resolved_workspace_root,
            session_id=session_id,
            background_manager=background_manager,
            emit_event=emit_event,
            metadata=effective_metadata,
            run_context=run_context,
        ),
    )
    async with aclosing(submission.session), aclosing(QueryEngine().submit(submission)) as stream:
        async for event in stream:
            yield event


def _schema_from_callable(func: ToolCallable) -> JsonSchema:
    signature = inspect.signature(func)
    annotations = get_type_hints(func)
    properties: dict[str, Any] = {}
    required: list[str] = []
    for name, parameter in signature.parameters.items():
        if name == "context":
            continue
        properties[name] = _json_schema_for_annotation(annotations.get(name, parameter.annotation))
        if parameter.default is inspect.Parameter.empty:
            required.append(name)
    return {
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": False,
    }


def _clone_context_builder(builder: ContextBuilder) -> ContextBuilder:
    return builder.fork_from(-1)


def _mcp_callable_for_tool(
    sdk_tool: BaseTool,
    *,
    server_name: str = "minicode-sdk",
    permission_checker: PermissionChecker | None = None,
    permission_context: PermissionContext | None = None,
    workspace_root: str | Path | None = None,
    artifact_store: ArtifactStore | None = None,
) -> ToolCallable:
    schema = sdk_tool.get_schema()

    async def _run(**kwargs: Any) -> str:
        from backend.tools.base import validate_tool_input

        arguments = dict(kwargs)
        validation_error = validate_tool_input(sdk_tool, arguments)
        if validation_error:
            return f"Tool input rejected: {validation_error}"
        declared = getattr(sdk_tool, "permission", PermissionLevel.AUTO)
        try:
            level = declared if isinstance(declared, PermissionLevel) else PermissionLevel(str(declared))
        except ValueError:
            level = PermissionLevel.CONFIRM
        # An MCP server call has no MiniCode approval channel.  Only tools
        # explicitly classified as automatic may cross this embedding API.
        if level != PermissionLevel.AUTO:
            return "Tool execution rejected: this capability requires MiniCode approval."
        resolved_workspace = Path(workspace_root or Path.cwd()).expanduser().resolve()
        effective_permission = permission_context or PermissionContext(
            mode="confirm",
            workspace_root=resolved_workspace,
            conversation_id=f"sdk-mcp:{server_name}",
        )
        checker = permission_checker or PermissionChecker(
            PermissionSettings(auto_allow=[schema.name]),
            resolved_workspace,
        )
        registry = create_tool_registry(sdk_tool)
        store = artifact_store if artifact_store is not None else ArtifactStore()
        sandbox_policy = SandboxPolicy.workspace_default(resolved_workspace)
        context = ToolExecutionContext(
            permission=effective_permission,
            session_id="sdk-mcp",
            metadata={
                "source": "sdk-mcp",
                "server_name": server_name,
                "workspace_root": str(resolved_workspace),
            },
            workspace_root=resolved_workspace,
            allow_network=sandbox_policy.allow_network,
            sandbox_policy=sandbox_policy,
            permission_checker=checker,
            conversation_id=f"sdk-mcp:{server_name}",
            artifact_store=store,
        )
        call_id = f"sdk-mcp-{uuid4().hex}"
        state = AgentState(user_message=f"MCP tool call: {schema.name}", max_iterations=1)
        model_context = ContextBuilder()
        journal = ExecutionJournal(
            execution_journal_owner("sdk_mcp", server_name, schema.name)
        )
        journal.append(
            "tool_use",
            {
                "tool_call": {
                    "id": call_id,
                    "name": schema.name,
                    "arguments": arguments,
                },
                "lifecycle": "tool_claimed",
                "source": "sdk-mcp",
            },
        )
        result_event: AgentEvent | None = None
        try:
            async for event in execute_tool_batch(
                [ToolCallEvent(id=call_id, name=schema.name, arguments=arguments)],
                ctx=model_context,
                state=state,
                tool_registry=registry,
                permission_checker=checker,
                approval_handler=None,
                skill_manager=None,
                permission_context=effective_permission,
                tool_ctx=context,
            ):
                if event.type == "tool_result":
                    result_event = event
        except asyncio.CancelledError:
            receipt = dict(context.cleanup_receipts.get(call_id) or {})
            if receipt:
                journal.append_cleanup(
                    {
                        "resource_kind": "tool",
                        "resource_id": call_id,
                        "status": "pending" if receipt.get("pending") else "completed",
                        "reason": "sdk_mcp_cancelled",
                        "details": receipt,
                    }
                )
            raise
        finally:
            if artifact_store is None:
                if any(not task.done() for task in context.pending_cleanup_tasks):
                    async def close_artifacts_after_cleanup() -> None:
                        while pending := {
                            task for task in context.pending_cleanup_tasks
                            if task is not asyncio.current_task() and not task.done()
                        }:
                            try:
                                await asyncio.wait(pending)
                            except asyncio.CancelledError:
                                continue
                        await store.aclose()

                    close_task = asyncio.create_task(
                        close_artifacts_after_cleanup(), name=f"sdk-mcp-artifact-close[{call_id}]"
                    )
                    receipt = {
                        "resource_kind": "artifact_store", "resource_id": call_id,
                        "reason": "sdk_mcp_artifact_store_close", "pending": 1, "completed": False,
                    }
                    context.cleanup_receipts[f"{call_id}:artifact_store"] = receipt
                    retain_cleanup_task(close_task, context.pending_cleanup_tasks)

                    def artifacts_closed(completed: asyncio.Task) -> None:
                        receipt.update(completed=not completed.cancelled(), pending=0)
                        if not completed.cancelled() and (error := completed.exception()) is not None:
                            receipt["error"] = str(error)
                            journal.append_cleanup({**receipt, "status": "failed"})

                    close_task.add_done_callback(artifacts_closed)
                else:
                    await store.aclose()

        if result_event is None or not state.tool_calls:
            journal.append(
                "tool_result",
                {
                    "tool_call_id": call_id,
                    "tool_name": schema.name,
                    "content": "MiniCode tool execution ended without a canonical result.",
                    "status": "failed",
                    "lifecycle": "tool_completed",
                },
            )
            return "Tool execution failed: MiniCode did not produce a canonical result."

        record = state.tool_calls[-1]
        journal.append(
            "tool_result",
            {
                "tool_call_id": call_id,
                "tool_name": schema.name,
                "content": str(record.tool_output or ""),
                "status": record.status,
                "request_digest": record.request_digest,
                "cleanup_receipt": dict(record.cleanup_receipt),
                "lifecycle": "tool_completed",
            },
        )
        return str(record.tool_output or result_event.data.get("summary") or "")

    _run.__name__ = schema.name
    _run.__doc__ = schema.description
    _run.__signature__ = _signature_from_json_schema(schema.parameters)  # type: ignore[attr-defined]
    return _run


def _signature_from_json_schema(schema: JsonSchema) -> inspect.Signature:
    properties = schema.get("properties") if isinstance(schema, dict) else {}
    if not isinstance(properties, dict):
        properties = {}
    required = set(schema.get("required") or []) if isinstance(schema, dict) else set()
    parameters: list[inspect.Parameter] = []
    for name, property_schema in properties.items():
        if not isinstance(name, str):
            continue
        default = inspect.Parameter.empty if name in required else None
        parameters.append(
            inspect.Parameter(
                name,
                inspect.Parameter.KEYWORD_ONLY,
                default=default,
                annotation=_annotation_for_json_schema(property_schema),
            )
        )
    return inspect.Signature(parameters=parameters)


def _json_schema_for_annotation(annotation: Any) -> JsonSchema:
    origin = get_origin(annotation)
    args = get_args(annotation)
    if origin is not None:
        if origin is list:
            return {"type": "array"}
        if origin is dict:
            return {"type": "object"}
        if type(None) in args:
            non_none = [arg for arg in args if arg is not type(None)]
            if non_none:
                schema = _json_schema_for_annotation(non_none[0])
                if isinstance(schema.get("type"), str):
                    return {**schema, "type": [schema["type"], "null"]}
                return {"anyOf": [schema, {"type": "null"}]}
    if annotation in {str, inspect.Parameter.empty}:
        return {"type": "string"}
    if annotation is int:
        return {"type": "integer"}
    if annotation is float:
        return {"type": "number"}
    if annotation is bool:
        return {"type": "boolean"}
    if annotation in {dict, dict[str, Any]}:
        return {"type": "object"}
    if annotation in {list, list[str], list[Any]}:
        return {"type": "array"}
    return {"type": "string"}


def _annotation_for_json_schema(schema: Any) -> Any:
    if not isinstance(schema, dict):
        return str
    schema_type = schema.get("type")
    if isinstance(schema_type, list):
        schema_type = next((item for item in schema_type if item != "null"), schema_type[0] if schema_type else None)
    if schema_type == "integer":
        return int
    if schema_type == "number":
        return float
    if schema_type == "boolean":
        return bool
    if schema_type == "object":
        return dict[str, Any]
    if schema_type == "array":
        return list[Any]
    return str


def _callable_accepts_context(func: ToolCallable) -> bool:
    try:
        parameter = inspect.signature(func).parameters.get("context")
    except (TypeError, ValueError):
        return False
    return parameter is not None


def _coerce_permission(permission: PermissionLevel | str) -> PermissionLevel:
    if isinstance(permission, PermissionLevel):
        return permission
    normalized = str(permission or "").strip().lower()
    for level in PermissionLevel:
        if normalized in {level.value, level.name.lower()}:
            return level
    raise ValueError(f"Unsupported tool permission: {permission!r}")


def _coerce_tool_result(value: Any) -> ToolResult:
    if isinstance(value, ToolResult):
        return value
    if isinstance(value, str):
        return ToolResult(content=value)
    try:
        return ToolResult(content=json.dumps(value, ensure_ascii=False, default=str))
    except (TypeError, ValueError):
        return ToolResult(content=str(value))
