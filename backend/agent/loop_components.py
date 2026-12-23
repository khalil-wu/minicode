"""Wire the stable collaborators used by the Agent iteration loop."""

from __future__ import annotations

import asyncio
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from functools import partial
from typing import Any, Callable

from backend.agent.budget_termination import (
    BudgetTerminationCoordinator,
    BudgetTerminationDependencies,
)
from backend.agent.answer_committer import (
    AnswerCommitDependencies,
    AnswerCommitter,
)
from backend.agent.loop_bootstrap import AgentLoopBootstrap
from backend.agent.loop_preflight import run_stop_failure_hook
from backend.agent.loop_session import (
    active_toolset_policy_for_context,
    collect_mcp_instructions,
    mcp_registry_version,
    populate_prompt_context,
)
from backend.agent.provider_completion import ProviderCompletionCoordinator
from backend.agent.provider_protocol import (
    build_llm_request_metadata,
    prompt_cache_tracking_source,
    usage_terminal_projection,
)
from backend.agent.response_utils import append_assistant_history
from backend.agent.tool_schema_derivation import (
    TurnToolSchemaDerivation,
    effective_toolset_policy,
    requested_tool_mode,
)
from backend.agent.turn_budget import TurnBudgetController
from backend.agent.turn_budget_runtime import TurnBudgetRuntime
from backend.agent.turn_iteration_runtime import TurnIterationRuntime
from backend.agent.turn_kernel import _set_terminal_reason
from backend.llm.base import UsageInfo
from backend.permissions.checker import PermissionChecker
from backend.tools.registry import ToolRegistry
from backend.tools.realtime_tools import active_realtime_service
from backend.tools.toolsets import (
    ACTIVE_TOOLSET_POLICY_METADATA_KEY,
    SESSION_TOOLSET_POLICY_METADATA_KEY,
    ToolsetPolicy,
)
from backend.tools.toolset_runtime import restore_toolset_policy


@dataclass(slots=True)
class AgentLoopComponents:
    pending_turn_context: list[str]
    turn_tool_schema_state: TurnToolSchemaDerivation | None
    iteration_runtime: TurnIterationRuntime
    turn_start_tool_call_count: int
    turn_budget_controller: TurnBudgetController
    budget_runtime: TurnBudgetRuntime
    answer_committer: AnswerCommitter
    llm_request_metadata: dict[str, Any]
    provider_completion: ProviderCompletionCoordinator


async def capture_mcp_catalog(registry, run_context):
    mcp_manager = (registry.mcp_tool_registry._mcp_manager if registry.mcp_tool_registry is not None
        else run_context.mcp_manager)
    if mcp_manager is not None:
        await mcp_manager.capture_tool_catalogs()
    if registry.mcp_tool_registry is not None:
        registry.mcp_tool_registry.sync()
    return (
        mcp_registry_version(mcp_manager),
        collect_mcp_instructions(mcp_manager) if mcp_manager is not None else {},
    )


def build_agent_loop_components(
    *,
    bootstrap: AgentLoopBootstrap,
    tool_registry: ToolRegistry,
    permission_checker: PermissionChecker,
    usage: Callable[[], UsageInfo],
    skill_manager: Any | None = None,
) -> AgentLoopComponents:
    """Build the dependency graph after preflight."""

    state = bootstrap.state
    context = bootstrap.context
    settings = bootstrap.settings
    metadata = bootstrap.metadata
    tool_context = bootstrap.tool_context
    turn_kernel = bootstrap.turn_kernel
    run_record = turn_kernel.run_record

    pending_turn_context: list[str] = []
    for hook_result in (
        bootstrap.session_hook_result,
        bootstrap.prompt_hook_result,
    ):
        if hook_result is None:
            continue
        if hook_result.has_feedback:
            pending_turn_context.append(hook_result.feedback)

    configured_session_policy: ToolsetPolicy | None = None
    if SESSION_TOOLSET_POLICY_METADATA_KEY in metadata:
        configured_session_policy = restore_toolset_policy(
            metadata[SESSION_TOOLSET_POLICY_METADATA_KEY],
            label="session toolset policy",
        )
    elif ACTIVE_TOOLSET_POLICY_METADATA_KEY in metadata:
        # Older sessions only persisted the turn-effective policy. It is a safe,
        # narrower first-turn ceiling; new sessions immediately split the keys.
        configured_session_policy = restore_toolset_policy(
            metadata[ACTIVE_TOOLSET_POLICY_METADATA_KEY],
            label="legacy active toolset policy",
        )
    if configured_session_policy is None:
        configured_session_policy = ToolsetPolicy.default()
    metadata[SESSION_TOOLSET_POLICY_METADATA_KEY] = configured_session_policy
    tool_context.metadata[SESSION_TOOLSET_POLICY_METADATA_KEY] = configured_session_policy
    bootstrap.run_context.session_toolset_policy = configured_session_policy

    def current_session_toolset_policy() -> ToolsetPolicy | None:
        owner = bootstrap.agent_session
        active_names = getattr(owner, "active_tool_names", None)
        if active_names is not None:
            # Pi's active-tool list is a per-session selection, not a new
            # capability grant.  Intersect it with the durable ceiling so a
            # UI/extension update cannot erase parent denies, child profiles,
            # or availability filters.  Keep the immutable ceiling in its own
            # metadata slot; only the turn-effective policy is published as
            # ``ACTIVE_TOOLSET_POLICY_METADATA_KEY`` below.
            ceiling = configured_session_policy or ToolsetPolicy.default()
            # codex-mcp/src/tools.rs keeps raw ToolInfo identity separately
            # from its sanitized/hashed callable name. Resolve the selected
            # callable through this step's registry before policy filtering;
            # adding callable aliases to policy_names would conflate servers.
            selection_registry = tool_context.tool_registry or tool_registry
            selected_identities = [
                spec.policy_identity or spec.name
                for name in active_names
                if selection_registry.has_tool(name)
                for spec in (selection_registry.get_tool_spec(name),)
            ]
            policy = ceiling.with_active_tool_selection(selected_identities)
            # Delegation/resume must inherit the current session selection, not
            # fall back to the root default.  The closure retains ``ceiling``
            # separately so a later additive setActiveTools update in this
            # turn can still select another tool the parent was allowed to use.
            metadata[SESSION_TOOLSET_POLICY_METADATA_KEY] = policy
            # Tool execution and delegated child sessions receive the
            # bootstrap context's metadata object, while the loop's public
            # metadata may be a separate transport projection. Keep the
            # durable session selection on the execution context as well so
            # child creation cannot mistake a transient turn policy for its
            # inherited ceiling.
            tool_context.metadata[SESSION_TOOLSET_POLICY_METADATA_KEY] = policy
            return policy
        metadata[SESSION_TOOLSET_POLICY_METADATA_KEY] = configured_session_policy
        tool_context.metadata[SESSION_TOOLSET_POLICY_METADATA_KEY] = configured_session_policy
        return configured_session_policy

    session_toolset_policy = current_session_toolset_policy()
    base_toolset_policy = active_toolset_policy_for_context(
        permission_context=tool_context.permission,
        session_policy=session_toolset_policy,
        metadata=metadata,
    )
    issuing_snapshot = bootstrap.run_context.model_execution
    active_toolset_policy = effective_toolset_policy(
        realtime_service=active_realtime_service(tool_context),
        model_execution=issuing_snapshot,
        multi_agent_version=bootstrap.run_context.multi_agent_version,
        is_subagent=bootstrap.run_context.is_subagent or bootstrap.run_context.session_source == "subagent",
        base_policy=base_toolset_policy,
        tool_registry=tool_registry,
        disabled_tools=state.disabled_tools,
        requires_explicit_workspace=bootstrap.run_context.requires_explicit_workspace,
        workspace_root=bootstrap.workspace_root,
        permission_mode=str(tool_context.permission.mode or ""),
        supports_search_tool=(
            issuing_snapshot.model_info.supports_search_tool
            if issuing_snapshot is not None and issuing_snapshot.model_info is not None
            else issuing_snapshot.config.llm.supports_search_tool
            if issuing_snapshot is not None
            else getattr(getattr(tool_context.llm, "_settings", None), "supports_search_tool", False)
        ),
        hosted_web_search=(
            callable(getattr(tool_context.llm, "supports_hosted_web_search", None))
            and tool_context.llm.supports_hosted_web_search()
        ),
        hosted_cached_search=(callable(getattr(tool_context.llm, "hosted_web_search_supports_cached", None))
            and tool_context.llm.hosted_web_search_supports_cached()),
        tool_mode=requested_tool_mode(
            default_code_mode_only=settings.code_mode_only,
            model_execution=bootstrap.run_context.model_execution,
            llm=tool_context.llm,
        ),
    )
    tool_context.metadata[ACTIVE_TOOLSET_POLICY_METADATA_KEY] = active_toolset_policy
    bootstrap.run_context.toolset_policy = active_toolset_policy
    llm_request_metadata = build_llm_request_metadata(
        metadata=metadata,
        session_id=bootstrap.session_id,
        task_id=bootstrap.task_id,
        workspace_root=bootstrap.workspace_root,
        run_id=run_record.run_id,
        conversation_id=run_record.conversation_id,
        provider_lifecycle_runtime=bootstrap.run_context.lifecycle_runtime,
    )
    effective_cancel = interrupt_on_cancel_enabled(bootstrap.run_context, metadata)
    llm_request_metadata["interrupt_on_cancel"] = effective_cancel
    if callable(getattr(bootstrap.tool_context.llm, "configure_interrupt_on_cancel", None)):
        bootstrap.tool_context.llm.configure_interrupt_on_cancel(effective_cancel)
    bootstrap.run_context.responses_session_id = str(llm_request_metadata.get("session_id") or "")

    # The first iteration captures live model, permission and MCP changes
    # before deriving schemas. Building them here would immediately repeat
    # the same work, potentially for an already outdated tool surface.
    turn_tool_schema_state = None
    iteration_runtime = TurnIterationRuntime(
        context=context,
        state=state,
        llm=bootstrap.tool_context.llm,
        tool_registry=tool_registry,
        permission_checker=permission_checker,
        tool_context=tool_context,
        turn_kernel=turn_kernel,
        metadata=metadata,
        workspace_root=bootstrap.workspace_root,
        mcp_catalog=partial(capture_mcp_catalog, run_context=bootstrap.run_context),
        active_toolset_policy_factory=lambda *, permission_context: (
            active_toolset_policy_for_context(
                permission_context=permission_context,
                session_policy=current_session_toolset_policy(),
                metadata=metadata,
            )
        ),
        populate_prompt_context=populate_prompt_context,
        run_record=run_record,
        skill_manager=skill_manager,
        agent_session=bootstrap.agent_session,
        code_mode_only=settings.code_mode_only,
        llm_request_metadata=llm_request_metadata,
    )

    turn_start_tool_call_count = len(state.tool_calls)
    prepared_budget_controller = bootstrap.turn_budget_controller
    turn_budget_controller = (
        prepared_budget_controller
        if isinstance(prepared_budget_controller, TurnBudgetController)
        else TurnBudgetController.from_settings(
            settings,
            max_iterations=bootstrap.initial_max_iterations_limit,
        )
    )
    budget_termination = BudgetTerminationCoordinator(
        BudgetTerminationDependencies(
            state=state,
            context=context,
            set_terminal_reason=_set_terminal_reason,
            run_stop_failure_hook=partial(
                run_stop_failure_hook,
                hook_manager=bootstrap.run_context.hook_manager,
            ),
            terminal_projection=lambda status, reason: usage_terminal_projection(
                usage(),
                status=status,
                reason=reason,
            ),
        )
    )
    answer_committer = AnswerCommitter(
        AnswerCommitDependencies(
            context=context,
            state=state,
            append_assistant_history=append_assistant_history,
            set_terminal_reason=_set_terminal_reason,
        )
    )
    budget_runtime = TurnBudgetRuntime(
        state=state,
        tool_context=tool_context,
        usage=usage,
        rollout_budget=bootstrap.rollout_budget,
        deadlines=bootstrap.deadline_controller,
        controller=turn_budget_controller,
        termination=budget_termination,
        cost_session_id=bootstrap.cost_session_id,
    )

    tracking_source = prompt_cache_tracking_source(
        run_record=run_record,
        session_id=bootstrap.session_id,
        task_id=bootstrap.task_id,
    )
    provider_completion = ProviderCompletionCoordinator(
        settings=settings,
        state=state,
        turn_kernel=turn_kernel,
        prompt_cache_tracking_source=tracking_source,
        turn_started_at=bootstrap.turn_started_at,
        turn_start_tool_call_count=turn_start_tool_call_count,
    )
    return AgentLoopComponents(
        pending_turn_context=pending_turn_context,
        turn_tool_schema_state=turn_tool_schema_state,
        iteration_runtime=iteration_runtime,
        turn_start_tool_call_count=turn_start_tool_call_count,
        turn_budget_controller=turn_budget_controller,
        budget_runtime=budget_runtime,
        answer_committer=answer_committer,
        llm_request_metadata=llm_request_metadata,
        provider_completion=provider_completion,
    )


def ensure_code_execution_runtime(
    run_context: Any,
    tool_registry: Any,
    *,
    settings: Any,
    state: Any,
    context: Any,
    tool_context: Any,
    permission_checker: Any,
    skill_manager: Any,
    turn_kernel: Any,
) -> None:
    """Attach the session code runtime when canonical or legacy exec is exposed."""
    if tool_registry.get_tool("exec") is None and tool_registry.get_tool("tool_exec") is None:
        return
    existing_code_exec = run_context.code_execution
    if (
        existing_code_exec is not None
        and not getattr(existing_code_exec, "_closed", False)
        and getattr(existing_code_exec, "kernel", None) is turn_kernel
    ):
        return
    from backend.agent.code_execution import CodeExecutionRuntime
    from backend.agent.tool_execution_gate import ToolExecutionGate

    run_context.tool_execution_gate = ToolExecutionGate(
        limit=settings.max_tool_calls,
        initial_completed=len(state.tool_calls),
    )
    run_context.code_execution = CodeExecutionRuntime(
        context=context,
        state=state,
        tool_context=tool_context,
        permission_checker=permission_checker,
        skill_manager=skill_manager,
        turn_kernel=turn_kernel,
    )


def instant_interrupt_enabled(run_context: Any, metadata: Mapping[str, Any] | None = None) -> bool:
    """Resolve `Feature::InstantInterrupt` (default True; `codex-rs/core/src/session/mod.rs:4599`)."""
    if isinstance(metadata, Mapping) and isinstance(metadata.get("instant_interrupt"), bool):
        return bool(metadata["instant_interrupt"])
    model_exec = getattr(run_context, "model_execution", None)
    flags = getattr(getattr(model_exec, "config", None), "feature_flags", None)
    checker = getattr(flags, "enabled", None)
    if callable(checker):
        return bool(checker("instant_interrupt", True))
    if isinstance(flags, Mapping):
        return bool(flags.get("instant_interrupt", True))
    return True


def interrupt_on_cancel_enabled(run_context: Any, metadata: Mapping[str, Any] | None = None) -> bool:
    """Resolve `Feature::InterruptOnCancel` (default False; `codex-rs/core/src/session/turn.rs:3031`)."""
    if isinstance(metadata, Mapping) and isinstance(metadata.get("interrupt_on_cancel"), bool):
        return bool(metadata["interrupt_on_cancel"])
    model_exec = getattr(run_context, "model_execution", None)
    flags = getattr(getattr(model_exec, "config", None), "feature_flags", None)
    checker = getattr(flags, "enabled", None)
    if callable(checker):
        return bool(checker("interrupt_on_cancel", False))
    if isinstance(flags, Mapping):
        return bool(flags.get("interrupt_on_cancel", False))
    return False


@contextmanager
def bind_step_preempt_token(
    *,
    run_context: Any,
    tool_context: Any,
    turn_kernel: Any,
    metadata: Mapping[str, Any] | None = None,
    llm: Any | None = None,
    llm_request_metadata: dict[str, Any] | None = None,
) -> Iterator[asyncio.Event | None]:
    """Bind per-step `InstantInterrupt` preempt token and `InterruptOnCancel` propagation."""
    effective_cancel = interrupt_on_cancel_enabled(run_context, metadata)
    if isinstance(llm_request_metadata, dict):
        llm_request_metadata["interrupt_on_cancel"] = effective_cancel
    if llm is not None and callable(getattr(llm, "configure_interrupt_on_cancel", None)):
        llm.configure_interrupt_on_cancel(effective_cancel)

    enabled = instant_interrupt_enabled(run_context, metadata)
    previous_preempt = getattr(tool_context, "step_preempt_event", None)
    has_kernel_steer = hasattr(turn_kernel, "steer_wake_event")
    original_steer_wake = getattr(turn_kernel, "steer_wake_event", None) if has_kernel_steer else None
    preempt_event = asyncio.Event() if enabled else None
    try:
        setattr(tool_context, "step_preempt_event", preempt_event)
        if not enabled and has_kernel_steer and callable(original_steer_wake):
            @contextmanager
            def _disabled_steer_wake() -> Iterator[None]:
                yield None

            setattr(turn_kernel, "steer_wake_event", _disabled_steer_wake)
        elif enabled and preempt_event is not None and has_kernel_steer and callable(original_steer_wake):
            @contextmanager
            def _linked_steer_wake() -> Iterator[asyncio.Event]:
                with original_steer_wake() as wake_event:
                    if wake_event is not None and getattr(wake_event, "is_set", lambda: False)():
                        preempt_event.set()
                    yield wake_event

            setattr(turn_kernel, "steer_wake_event", _linked_steer_wake)
        yield preempt_event
    finally:
        setattr(tool_context, "step_preempt_event", previous_preempt)
        if has_kernel_steer and original_steer_wake is not None:
            setattr(turn_kernel, "steer_wake_event", original_steer_wake)
