"""Explicit owners for one live agent run.

``metadata`` is still used for transport and durable projection fields.  The
objects in this container are process-local capabilities and must not be
looked up by string keys after the turn boundary has been assembled.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal

from backend.async_cleanup import cancel_and_drain_receipt, retain_cleanup_task
from backend.llm.errors import sanitize_llm_error_message
from backend.runtime_env import default_user_shell

if TYPE_CHECKING:
    from backend.permissions.context import ToolExecutionContext
    from backend.services.goal_runtime import GoalTurnAccounting
    from backend.agent.environment_selection import EnvironmentManagerLease, ThreadEnvironments, TurnEnvironmentRequest, TurnEnvironmentSnapshot
    from backend.environments.manager import EnvironmentManager
    from backend.mcp.environment_runtime import PreparedEnvironmentCapabilities
    from backend.ws.execution_context import ConversationThreadRuntime
    from backend.agent.context import ContextBuilder
    from backend.agent.extension_actions import ExtensionExecutionActions
    from backend.agent.message import UserCommand
    from backend.agent.model_execution import ModelExecutionSnapshot
    from backend.agent.model_activation import ModelActivationState
    from backend.agent.code_execution_store import CodeExecutionStore
    from backend.agent.code_execution import CodeExecutionRuntime
    from backend.agent.tool_execution_gate import ToolExecutionGate
    from backend.agent.message import AgentEvent
    from backend.agent.execution_journal import ExecutionJournal
    from backend.agent.provider_lifecycle import ProviderLifecycleRuntime
    from backend.agent.query_terminal import QueryTerminalTransaction
    from backend.agent.runtime import AgentRuntime
    from backend.agent.turn_input import RealtimeDelegationCommand, ScheduledInputCommand, TurnInputQueue
    from backend.conversations.repository import ConversationRepository
    from backend.hooks.manager import HookManager
    from backend.llm.base import LLMTurnContext
    from backend.mcp.manager import MCPServerManager
    from backend.mcp.approval import MCPApprovalStore
    from backend.tools.toolsets import ToolsetPolicy
    from backend.tools.registry import ToolRegistry
    from backend.workspace.context import WorkspaceContext
    from backend.agent.turn_diff_tracker import TurnDiffTracker
    from backend.agent.guardian.service import GuardianReviewService
    from backend.agent.guardian.async_service import GuardianAsyncService
    from backend.agent.guardian.retained import GuardianEvidenceSnapshot


SUSPEND_CANCEL_REASONS: frozenset[str] = frozenset(
    {
        "session_shutdown",
        "execution_shutdown",
        "execution_host_idle",
        "disconnect_timeout",
        "application_shutdown",
        "turn_suspended",
    }
)


def is_turn_suspension_cancel(run_context: Any | None) -> bool:
    """Return True when cancellation represents turn suspension/handoff, not user Stop."""

    reason = str(getattr(run_context, "cancel_reason", "") or "").strip()
    return reason in SUSPEND_CANCEL_REASONS


@dataclass(slots=True)
class RunContext:
    """Mutable, turn-owned runtime capabilities shared by one agent run."""

    lifecycle_runtime: ProviderLifecycleRuntime | None = None
    environment_manager: EnvironmentManager | None = None
    environment_manager_lease: EnvironmentManagerLease | None = None
    environment_requests: tuple[TurnEnvironmentRequest, ...] | None = None
    execution_cwd_uri: str = ""
    inherited_turn_environments: TurnEnvironmentSnapshot | None = None
    selected_capability_roots: tuple[dict[str, Any], ...] = ()
    environment_lock: asyncio.Lock = field(default_factory=asyncio.Lock, repr=False)
    environment_capabilities: PreparedEnvironmentCapabilities | None = None
    environment_prepared_turn_id: str = ""
    plugin_capability_config: Any | None = None
    plugin_capabilities_changed: bool = False
    plugin_mcp_dirty: bool = False
    plugin_capabilities_revision: int = 0
    plugin_capabilities_applied_revision: int = 0
    plugin_install_tools: Any | None = None
    environment_retirement_tasks: set[asyncio.Task] = field(default_factory=set, repr=False)
    cua_repl_turn: Any | None = None
    browser_execution: Any | None = None
    environment_host_mcp_manager: Any | None = None
    environment_host_skill_manager: Any | None = None
    environment_host_captured: bool = False
    start_request: Any | None = None
    skill_snapshot_task: asyncio.Task | None = None
    reserved_query_claim: Any | None = None
    mcp_connections: Any | None = None
    owns_mcp_connections: bool = False
    network_step: Any | None = None
    network_approval_service: Any | None = None
    session_source: str = "sdk"
    app_server_message_phases: bool = False
    response_item_id_generator: Callable[[str], str] | None = None
    isolated: bool = False
    # Private response capture runs the canonical turn up to provider I/O.
    # Its owner drains the turn before publishing the captured response.
    response_capture: Any | None = None
    mcp_servers_disabled: bool = False
    disabled_plugin_ids: tuple[str, ...] = ()
    is_subagent: bool = False
    thread_environments: ThreadEnvironments | None = None
    retain_thread_environments: bool = False
    user_shell: dict[str, str] | None = None
    shell_version: str | None = None
    environment_thread_runtime: ConversationThreadRuntime | None = None
    node_repl_owner: Any | None = None
    initial_turn_environments: TurnEnvironmentSnapshot | None = None
    responses_workspaces: dict[str, Any] | None = None
    git_enrichment_task: asyncio.Task[None] | None = None
    captured_turn_context_item: dict[str, Any] | None = None
    turn_environments: TurnEnvironmentSnapshot | None = None
    context_builder: ContextBuilder | None = None
    on_external_context_pollution: Callable[[list[str]], Awaitable[None]] | None = None
    capture_context_snapshot: Callable[[], dict[str, Any]] | None = None
    inject_passive_context: Callable[[Any], Awaitable[None]] | None = None
    passive_context_key_to_commit: str | None = None
    realtime_history_fragments: list[tuple[str, str]] = field(default_factory=list)
    pending_untrusted_turn_context: list[tuple[str, str, str]] = field(default_factory=list)
    extension_actions: ExtensionExecutionActions | None = None
    enqueue_extension_followup: Callable[[UserCommand], Any] | None = None
    extension_name_setter: Callable[[str], Any] | None = None
    extension_tool_selection_setter: Callable[[list[str]], None] | None = None
    cancel_event: asyncio.Event | None = None
    retain_model: Callable[[Any, asyncio.Task], None] | None = None
    retain_background_model: Callable[[asyncio.Task], None] | None = None
    lifecycle_cleanup_tasks: set[asyncio.Task] = field(default_factory=set)
    lifecycle_cleanup_receipts: dict[str, dict[str, Any]] = field(default_factory=dict)
    refresh_model_auth: Callable[[ModelExecutionSnapshot, bool, asyncio.Task], Awaitable[ModelExecutionSnapshot]] | None = None
    model_owner_task: asyncio.Task | None = None
    execution_journal: ExecutionJournal | None = None
    mcp_manager: MCPServerManager | None = None
    mcp_app_runtime: Any | None = None
    mcp_tool_approvals: MCPApprovalStore | None = None
    skill_manager: Any | None = None
    mcp_owner_session_id: str = ""
    # Selection for the next provider step. Existing calls retain their own
    # ModelExecutionSnapshot when a host publishes a replacement here.
    model_execution: ModelExecutionSnapshot | None = None
    active_model_execution: ModelExecutionSnapshot | None = None
    model_activation: ModelActivationState | None = None
    agent_runtime: AgentRuntime | None = None
    llm_turn_context: LLMTurnContext | None = None
    hook_manager: HookManager | None = None
    # Desktop reports rejected input through hook/completed. SDK callers
    # expect a failed query and a user_prompt_blocked error instead.
    prompt_rejection_status: Literal["failed", "completed"] = "failed"
    guardian_review_service: GuardianReviewService | None = None
    guardian_async_service: GuardianAsyncService | None = None
    guardian_evidence_source: Callable[[], GuardianEvidenceSnapshot] | None = None
    guardian_root_evidence_source: Callable[[], GuardianEvidenceSnapshot] | None = None
    node_repl_review_evidence: Any | None = None
    workspace_context: WorkspaceContext | None = None
    cost_session_id: str = ""
    # Canonical model-protocol rollout identity, independent of a WS window
    # or one run incarnation. The request metadata producer owns this value.
    responses_session_id: str = ""
    requires_explicit_workspace: bool = False
    connected_mcp_servers: tuple[str, ...] = ()
    permission_mode_setter: Callable[..., Any] | None = None
    permission_context_provider: Callable[..., Any] | None = None
    command_prompt_allow_rules_setter: Callable[..., Any] | None = None
    teammate_plan_approval_requester: Callable[..., Any] | None = None
    conversation_repository: ConversationRepository | None = None
    goal_accounting: GoalTurnAccounting | None = None
    multi_agent_version: str = ""
    coordination_root_context: ToolExecutionContext | None = None
    turn_input_queue: TurnInputQueue | None = None
    # These are the real owner and canonical terminal, shared by host input
    # submission. They never come from public command metadata.
    turn_kind: str = "regular"
    turn_owner_task: asyncio.Task | None = None
    accept_scheduled_input: Callable[..., Any] | None = None
    turn_terminal_receipt: asyncio.Future[dict[str, Any]] | None = None
    turn_started_receipt: asyncio.Future[dict[str, Any]] | None = None
    # Codex tasks/mod.rs:718-761 keeps the task alive after sampling finishes
    # until its host has atomically closed same-turn input admission.
    retain_completed_query: Callable[[QueryTerminalTransaction], bool] | None = None
    retained_query_terminal: QueryTerminalTransaction | None = None
    active_final_output_json_schema: dict[str, Any] | None = None
    apply_pending_turn_settings: Callable[[], Awaitable[None]] | None = None
    conversation_revision: int | None = None
    close_turn_inputs: Callable[[], None] | None = None
    initial_scheduled_input: ScheduledInputCommand | RealtimeDelegationCommand | None = None
    # Private to the initial submission. Never serialize it as query metadata
    # or deliver it to a model until UserPromptSubmit accepts the input.
    submitted_additional_context: dict[str, dict[str, str]] | list[dict[str, str]] | None = field(default=None, repr=False)
    persist_consumed_turn_input: Callable[..., Any] | None = None
    acknowledge_consumed_turn_input: Callable[..., Any] | None = None
    staged_pending_turn_inputs: list[Any] = field(default_factory=list)
    previous_turn_aborted: bool = False
    toolset_policy: ToolsetPolicy | None = None
    session_toolset_policy: ToolsetPolicy | None = None
    # Captured capability surface for the currently admitted provider step.
    # The host-owned registry remains available through AgentSession for the
    # next step's refresh.
    active_tool_registry: ToolRegistry | None = None
    code_execution: CodeExecutionRuntime | None = None
    tool_execution_gate: ToolExecutionGate | None = None
    publish_nested_event: Callable[[AgentEvent], Awaitable[None]] | None = None
    code_store: CodeExecutionStore | None = None
    turn_diff_tracker: TurnDiffTracker | None = None
    window_binding_token: str = field(default="", repr=False)
    cancel_reason: str = ""
    turn_abort_error: dict[str, str] | None = None
    record_user_cancelled: Callable[[str], None] | None = None
    user_cancel_persistence: asyncio.Task[None] | None = None
    user_input_command: Callable[[], Any | None] | None = None
    user_stop_receipt: dict[str, Any] | None = None
    user_stop_acceptance: asyncio.Future[None] | None = None
    exec_policy_owner: Any | None = None
    time_provider: Any | None = None
    clock_source: str = "system"
    nonfatal_clock_read_errors: bool = False
    turn_started_at_unix_ms: int | None = None

    @property
    def elicitations(self):
        return self.code_store.elicitations if self.code_store is not None else None

    def invalidate_plugin_capabilities(self, config_stack: Any | None = None) -> None:
        """Mark live turn plugin state dirty after mid-turn plugin changes."""
        self.plugin_capabilities_revision += 1
        self.plugin_capabilities_changed = True
        self.plugin_mcp_dirty = True
        if config_stack is not None:
            self.plugin_capability_config = config_stack

    def capture_user_shell(self) -> dict[str, str]:
        if self.user_shell is None:
            self.user_shell = default_user_shell()
        return self.user_shell

    async def capture_turn_environments(self) -> TurnEnvironmentSnapshot:
        captured = await self.thread_environments.snapshot()
        previous = self.turn_environments
        self.turn_environments = captured
        if self.initial_turn_environments is None:
            self.initial_turn_environments = captured
        if previous is not None and previous is not self.initial_turn_environments:
            await previous.aclose()
        return captured

    async def close_environment_snapshots(self) -> None:
        if (task := self.git_enrichment_task) is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        if self.code_execution is not None and self.code_execution.pending_tasks():
            self.code_store.retire(self.code_execution, self._close_environment_snapshots)
            return
        await self._close_environment_snapshots()
        if self.code_execution is not None:
            self.code_store.runtimes.discard(self.code_execution)

    async def _close_environment_snapshots(self) -> None:
        current, initial = self.turn_environments, self.initial_turn_environments
        self.turn_environments = self.initial_turn_environments = None
        if current is not None:
            await current.aclose()
        if initial is not None and initial is not current:
            await initial.aclose()
        if self.inherited_turn_environments is not None:
            await self.inherited_turn_environments.aclose()
            self.inherited_turn_environments = None
        if self.environment_capabilities is not None:
            self.environment_retirement_tasks.add(self.environment_capabilities.retire(self))
            self.environment_capabilities = None
        if self.cua_repl_turn is not None:
            original = self.cua_repl_turn
            self.cua_repl_turn = None
            consumers = tuple(self.environment_retirement_tasks)
            self.environment_retirement_tasks.add(asyncio.create_task(original.finish_after(consumers), name="cua-turn-ended"))
        if self.browser_execution is not None:
            original = self.browser_execution
            self.browser_execution = None
            consumers = tuple(self.environment_retirement_tasks | self.lifecycle_cleanup_tasks)
            self.environment_retirement_tasks.add(asyncio.create_task(original.finish_after(consumers), name="browser-turn-ended"))
        if self.owns_mcp_connections:
            connections = self.mcp_connections
            self.mcp_connections, self.owns_mcp_connections = None, False
            consumers = tuple(self.environment_retirement_tasks)

            async def close_connections():
                if consumers:
                    await asyncio.gather(*(asyncio.shield(task) for task in consumers))
                await connections.aclose()

            self.environment_retirement_tasks.add(asyncio.create_task(close_connections(), name="turn-mcp-connections-close"))
        if self.environment_retirement_tasks:
            tasks = tuple(self.environment_retirement_tasks)
            pending_tools = any(not task.done() for task in self.lifecycle_cleanup_tasks)
            pending_cells = self.code_execution is not None and any(
                cell.task is not None and not cell.task.done() for cell in self.code_execution.cells.values())
            if pending_tools or pending_cells:
                for task in tasks:
                    self.retain_lifecycle_task(task, label="environment_capabilities_retirement")
                self.environment_retirement_tasks.difference_update(tasks)
                return
            results = await asyncio.gather(*(asyncio.shield(task) for task in tasks), return_exceptions=True)
            errors = [result for result in results if isinstance(result, Exception)]
            if errors:
                raise ExceptionGroup("retired environment capabilities did not close", errors)
            self.environment_retirement_tasks.difference_update(tasks)

    def prepare_turn_owner(self, task: asyncio.Task | None = None) -> None:
        self.turn_owner_task = task if task is not None else asyncio.current_task()
        self.turn_terminal_receipt = asyncio.get_running_loop().create_future()
        self.turn_started_receipt = asyncio.get_running_loop().create_future()

    def publish_turn_started(self, turn_id: str) -> None:
        receipt = self.turn_started_receipt
        if receipt is not None and not receipt.done():
            receipt.set_result({"status": "started", "turn_id": turn_id})

    def publish_turn_terminal(self, result: dict[str, Any]) -> None:
        receipt = self.turn_terminal_receipt
        if receipt is not None and not receipt.done():
            receipt.set_result(result)

    async def wait_for_turn_release(self) -> None:
        if self.turn_owner_task is not asyncio.current_task():
            await asyncio.shield(self.turn_owner_task)
        while pending := {task for task in self.lifecycle_cleanup_tasks if not task.done()}:
            await asyncio.wait(pending)

    def retain_lifecycle_task(
        self, task: asyncio.Task, *, label: str, llm: Any = None,
        cancellation_requested: bool = False,
    ) -> dict[str, Any]:
        """Retain the real borrower, not just its terminal cleanup receipt."""
        key = f"{label}:{id(task)}"
        receipt = {
            "resource_kind": "lifecycle", "resource_id": key, "reason": label,
            "requested": cancellation_requested, "acknowledged": False,
            "completed": task.done(), "timed_out": False, "pending": int(not task.done()),
        }
        self.lifecycle_cleanup_receipts[key] = receipt
        retain_cleanup_task(task, self.lifecycle_cleanup_tasks)
        snapshot = self.active_model_execution or self.model_execution
        adapter = llm if llm is not None else snapshot.llm if snapshot is not None else None
        if self.retain_model is not None and adapter is not None:
            self.retain_model(adapter, task)

        def settled(done: asyncio.Task) -> None:
            receipt.update(completed=True, pending=0, acknowledged=receipt["requested"])
            if not done.cancelled() and (error := done.exception()) is not None:
                receipt["error"] = str(error)

        task.add_done_callback(settled)
        return receipt

    async def drain_lifecycle_task(
        self, task: asyncio.Task, *, timeout: float, label: str, llm: Any = None,
    ) -> None:
        if task.done():
            return
        evidence = self.retain_lifecycle_task(
            task, label=label, llm=llm, cancellation_requested=True,
        )
        receipt = await cancel_and_drain_receipt(
            [task], timeout=timeout, label=label, owner=self.lifecycle_cleanup_tasks,
        )
        evidence.update(
            requested=receipt.requested, acknowledged=receipt.acknowledged,
            completed=receipt.completed, timed_out=receipt.timed_out, pending=receipt.pending,
        )

    def lifecycle_cleanup_evidence(self) -> dict[str, Any]:
        receipts = {key: dict(receipt) for key, receipt in self.lifecycle_cleanup_receipts.items()}
        for receipt in receipts.values():
            if "error" in receipt:
                receipt["error"] = sanitize_llm_error_message(receipt["error"])
        return {
            "lifecycle_cleanup_receipts": receipts,
            "lifecycle_cleanup_pending_count": sum(
                not task.done() for task in self.lifecycle_cleanup_tasks
            ),
        }

__all__ = ["RunContext", "SUSPEND_CANCEL_REASONS", "is_turn_suspension_cancel"]
