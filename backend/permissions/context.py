from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field, replace
from pathlib import Path
from copy import deepcopy
from typing import TYPE_CHECKING, Any, Literal

from backend.tools.base import PermissionLevel
from backend.permissions.profiles import WorkspaceScope
from backend.agent.run_context import RunContext
from backend.permissions.grants import PermissionGrantStore
from backend.sandbox.policy import AdditionalPermissionProfile
from backend.permissions.approval_policy import ApprovalPolicy, GranularApprovalConfig

if TYPE_CHECKING:
    from backend.agent.tool_environments import ToolEnvironmentBindings
    from backend.agent.environment_selection import TurnEnvironment
    from backend.permissions.environment_scope import EnvironmentPermissionScope
    from backend.agent.model_execution import ModelExecutionSnapshot
    from backend.llm.base import ToolCallEvent
    from backend.tools.base import ToolResult
    from backend.agent.turn_diff_tracker import TurnDiffTracker
    from backend.sandbox.policy import SandboxPolicy
    from backend.sandbox.policy import ResolvedSandboxPolicy
    from backend.tasks.manager import TaskManager
    from backend.mcp.approval import MCPApprovalStore
    from backend.terminal.manager import BackgroundCommandManager
    from backend.permissions.checker import PermissionChecker

PermissionMode = Literal[
    "plan",
    "confirm",
    "bypass",
    "auto",
]
EventEmitter = Callable[[str, dict[str, Any]], Awaitable[None]]


@dataclass(frozen=True, slots=True)
class ToolCallSource:
    kind: Literal["direct", "code_mode", "extension"] = "direct"
    parent_call_id: str = ""
    cell_id: str = ""
    runtime_call_id: str = ""


DIRECT_TOOL_SOURCE = ToolCallSource()


@dataclass(frozen=True)
class PermissionDecision:
    permission_level: PermissionLevel
    decision: Literal["allow", "ask", "deny"]
    capability_allowed: bool
    capability_reason: str
    approval_policy: Literal["auto", "confirm", "diff_review", "deny"]
    matched_rule_source: str
    matched_rule: str
    risk: Literal["low", "medium", "high", "critical"]
    scope: dict[str, Any]
    expiry: Literal["call", "session", "policy"]
    # SHA-256 over the captured authorization identity + canonical args.
    # Every approval and execution boundary binds to this exact request.
    request_digest: str = ""


@dataclass(frozen=True)
class PermissionContext:
    """Structured permission state carried through one runtime/session."""

    mode: PermissionMode = "confirm"
    session_overrides: dict[str, PermissionLevel] = field(default_factory=dict)
    # Write targets the user declined in this conversation. Deliberately one
    # shared set across the turn's derived contexts: a refusal recorded while
    # one tool asked must be visible to the next tool's check.
    denied_write_paths: set[str] = field(default_factory=set, repr=False)
    # Command prompt grants are stored in the session permission context,
    # separate from literal command-content rules. Evaluation is
    # classifier-backed when the host exposes that canonical capability.
    command_prompt_allow_rules: tuple[str, ...] = ()
    tool_deny_rules: list[str] = field(default_factory=list)
    filesystem_constraints: dict[str, list[str]] = field(default_factory=dict)
    workspace_scope: WorkspaceScope = "project"
    source: str = "runtime"
    # Preserve the exact mode that was active before plan mode. It travels with
    # the live context so plan exit never trusts stale run metadata or invents
    # a lifecycle state.
    pre_plan_mode: PermissionMode | None = None
    approval_policy: str = "on-request"
    sandbox_mode: str = ""
    sandbox_policy_override: dict[str, Any] | None = None
    requirements_source: str = ""
    allow_unsandboxed_commands: bool = True
    sandbox_fail_if_unavailable: bool = True
    sandbox_auto_allow_commands: bool = False
    sandbox_excluded_commands: tuple[str, ...] = ()
    # Immutable owner for one live turn/session. Permission checks must not
    # infer cross-conversation capabilities from process-global paths.
    conversation_id: str = ""
    workspace_root: Path | None = None
    protected_state_roots: tuple[Path, ...] = ()
    additional_permissions: AdditionalPermissionProfile | None = None
    strict_auto_review: bool = False
    granular_approval: dict[str, bool] | None = None
    # Filled only by the issuing execution boundary from its actual sandbox.
    # Catalog exposure cannot derive full access from a UI mode or tool name.
    captured_mcp_permission_profile: ResolvedSandboxPolicy | None = field(default=None, repr=False)
    captured_mcp_approval_store: MCPApprovalStore | None = field(default=None, repr=False)
    captured_exec_policy: Any | None = field(default=None, repr=False)
    environment_scope: EnvironmentPermissionScope | None = field(default=None, repr=False)

    def __post_init__(self) -> None:
        # frozen=True prevents field replacement but does not protect nested
        # caller-owned containers.  Detach them at the turn boundary so a
        # policy update or subagent cannot mutate another turn's context via a
        # shared dict/list reference.
        object.__setattr__(self, "session_overrides", deepcopy(self.session_overrides))
        object.__setattr__(self, "tool_deny_rules", deepcopy(self.tool_deny_rules))
        object.__setattr__(self, "filesystem_constraints", deepcopy(self.filesystem_constraints))
        if self.sandbox_policy_override is not None:
            object.__setattr__(self, "sandbox_policy_override", deepcopy(self.sandbox_policy_override))
        object.__setattr__(self, "granular_approval", deepcopy(self.granular_approval))
        if self.approval_policy == "granular":
            object.__setattr__(self, "granular_approval", GranularApprovalConfig.parse(self.granular_approval).to_dict())

    def approval_policy_value(self) -> str | dict[str, dict[str, bool]]:
        return ApprovalPolicy.from_context(self).to_wire()


@dataclass
class ToolExecutionContext:
    """Execution context shared with tools and the orchestration runtime."""

    permission: PermissionContext
    session_id: str = ""
    task_id: str = ""
    metadata: dict[str, Any] = field(default_factory=dict)
    # Process-local owners for the active turn. Durable/transport metadata
    # remains in ``metadata``; runtime capabilities do not.
    run_context: RunContext | None = None
    model_execution: ModelExecutionSnapshot | None = None
    cancel_event: asyncio.Event | None = None
    emit_event: EventEmitter | None = None
    approval_handler: Callable[[str], Any] | None = None
    stream_callback: Callable[..., Awaitable[None]] | None = None
    workspace_root: Path | None = None  # Workspace root directory for path resolution
    allow_network: bool = False
    sandbox_policy: "SandboxPolicy | None" = None
    task_manager: "TaskManager | None" = None  # Requirement 6.1: first-class field
    background_manager: "BackgroundCommandManager | None" = None
    terminal_manager: Any | None = None
    checkpoint_manager: Any | None = None
    permission_checker: "PermissionChecker | None" = None
    conversation_id: str = ""
    llm: Any | None = None  # LLMAdapter for tools that need model calls (e.g. web_fetch prompt extraction)
    artifact_store: Any | None = None
    # One aggregate diff tracker is owned by the turn. File mutation tools feed
    # exact before/after content into it and emit authoritative snapshots.
    turn_diff_tracker: "TurnDiffTracker | None" = None
    # Absolute monotonic deadline owned by the enclosing turn supervisor.
    # Tool-level timeouts are capped to this value so a tool started near the
    # end of a turn cannot silently extend the whole turn by minutes.
    deadline_monotonic: float | None = None
    # Explicit owner for cancellation-resistant tool tasks.  A tool may have
    # already produced its user-visible timeout/cancel result while its
    # coroutine is still unwinding side effects; the enclosing turn/session
    # retains these tasks until they settle instead of relying on an anonymous
    # done callback.
    pending_cleanup_tasks: set[asyncio.Task[Any]] = field(default_factory=set, repr=False)
    # Per-call cleanup evidence is shared with the parallel batch coordinator
    # so a cancelled wrapper cannot replace a concrete call's receipt with a
    # batch-wide fallback result.
    cleanup_receipts: dict[str, dict[str, Any]] = field(default_factory=dict, repr=False)
    cleanup_tasks_by_call: dict[str, asyncio.Task[Any]] = field(default_factory=dict, repr=False)
    pending_provider_tasks: set[asyncio.Task[Any]] = field(default_factory=set, repr=False)
    # Stable identity for this concrete invocation. Keep this field last so
    # adding it does not change the positional ABI of existing constructors.
    tool_call_id: str = ""
    tool_registry: Any | None = None
    # The turn owner supplies the only mutation path for live permission
    # changes. Subagent contexts leave this unset and therefore cannot commit
    # a permission transition.
    permission_context_committer: Callable[[PermissionContext], tuple[PermissionContext, Any]] | None = None
    tool_span_started_at: dict[str, int] = field(default_factory=dict, repr=False)
    call_sources: dict[str, ToolCallSource] = field(default_factory=dict, repr=False)
    iteration_id: str = ""
    result_sink: Callable[[ToolCallEvent, ToolResult], None] | None = field(default=None, repr=False)
    window_binding_token: str = field(default="", repr=False)
    permission_grants: PermissionGrantStore = field(default_factory=PermissionGrantStore, repr=False)
    turn_id: str = ""
    environment_id: str = "local"
    authorization_digest: str = ""
    authorization_policy_identity: str = ""
    exec_policy_decision: Any | None = field(default=None, repr=False)
    final_tool_request: Any | None = field(default=None, repr=False)
    turn_environment: TurnEnvironment | None = field(default=None, repr=False)
    named_turn_environments: dict[str, TurnEnvironment] = field(default_factory=dict, repr=False)
    environment_hook_manager: Any | None = field(default=None, repr=False)
    environment_bindings: ToolEnvironmentBindings | None = field(default=None, repr=False)
    # A handler can observe a definitive cancellation while its caller is
    # draining the task. Share the result across this turn's call contexts.
    cancelled_tool_results: dict[str, ToolResult] = field(default_factory=dict, repr=False)
    # Dispatch starts before the admission lock. The handler takes ownership
    # of this timestamp when it starts, including any time spent queued.
    pending_tool_dispatches: dict[str, float] = field(default_factory=dict, repr=False)

    def source_for_call(self, call_id: str) -> ToolCallSource:
        return self.call_sources.get(call_id, DIRECT_TOOL_SOURCE)

    @property
    def command_scope_id(self) -> str:
        return self.conversation_id or self.session_id

    def __post_init__(self) -> None:
        from backend.security.sensitive_files import application_state_roots

        self.permission = replace(
            self.permission,
            protected_state_roots=tuple(dict.fromkeys((
                *self.permission.protected_state_roots,
                *application_state_roots(self.run_context),
            ))),
        )
        # Promote the pre-R1 registry slot once at the context boundary. This
        # keeps older SDK/test callers working while all runtime writes use the
        # typed field and the metadata copy no longer carries the live object.
        if self.tool_registry is None and isinstance(self.metadata, dict):
            legacy_registry = self.metadata.pop("_tool_registry", None)
            if legacy_registry is not None:
                self.tool_registry = legacy_registry
        if self.model_execution is None and self.run_context is not None:
            self.model_execution = self.run_context.model_execution
