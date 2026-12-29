"""Agent helper tools: user clarification, artifacts, and subagents."""

from __future__ import annotations
from backend.agent.agent_identity import coordination_agent_id

import asyncio
import hashlib
import inspect
import json
from copy import copy
import logging
import os
import re
import time
from collections.abc import Callable
from contextlib import aclosing, suppress
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import Any
from uuid import uuid4

from backend.agent.agent_registry import DEFAULT_AGENT_NICKNAMES
from backend.agent.context import ContextBuilder
from backend.agent.mailbox_delivery import (
    _run_is_conversation_leader, format_subagent_mailbox_injection, is_structured_protocol_message,
    mailbox_agent_input_messages,
)
from backend.async_cleanup import to_thread_cancel_safe
from backend.atomic_io import await_task_despite_cancellation
from backend.agent.loop import AgentLoopSessionContext
from backend.agent.message import AgentEvent
from backend.agent.public_projection import project_public_subagent_result
from backend.agent.provider_protocol import provider_raw_from_event_data
from backend.agent.prompt_cache import prompt_cache_fork_diagnostic
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.run_context import RunContext
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.runtime_records import MailboxMessageClaim, new_run_id
from backend.agent.swarm_store import SubagentResourceOwnershipError
from backend.agent.rollout_budget import RolloutBudget
from backend.agent.execution_journal import (
    ExecutionJournal,
)
from backend.agent.state import AgentState
from backend.agents.loader import AgentDefinition
from backend.agents.source_roles import (
    SourceAgentRole,
    discover_execution_agents as discover_agents,
    get_execution_agent as get_custom_agent,
    is_legacy_read_only_role,
    role_tool_denials,
    source_agent_options,
)
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, AppConfig, TokenBudget, load_config
from backend.feature_flags import feature_enabled
from backend.llm.base import LLMAdapter, UsageInfo
from backend.agent.provider_protocol import add_usage
from dataclasses import asdict
from backend.llm.model_selection import (
    REASONING_LEVEL_ORDER,
    apply_model_thinking_level,
    config_with_model_budget,
    default_model_thinking_level,
    model_thinking_levels,
)
from backend.permissions.checker import (
    PermissionChecker,
    normalize_permission_mode_token,
)
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.agent_control_plane import (
    CHILD_AGENT_OPTIONS_METADATA_KEY,
    normalize_agent_fork_turns,
    normalize_agent_task_name,
)
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema, artifact_owner_workspace_root
from backend.tools.registry import ToolRegistry, get_task_tool_delegate
from backend.tools.agent_artifact_tools import ReadArtifactTool as ReadArtifactTool
from backend.tools.agent_user_tools import RequestUserInputTool as RequestUserInputTool
from backend.tools.subagent_catalog import (
    BUILTIN_AGENT_TYPES,
    agent_type_description,
    available_agent_types,
    normalize_agent_type,
)
from backend.tools.subagent_context import (
    AgentExecutionProfile,
    build_agent_execution_profile,
    build_subagent_permission_context,
    build_subagent_prompt,
    execution_profile_for_background_resume,
    resolve_agent_execution_profile,
    sanitize_subagent_runtime_metadata,
    transition_subagent_permission_mode,
)
from backend.tools.subagent_runtime import (
    route_child_approval_request,
    metadata_from_context,
    require_runtime_from_context,
)
from backend.tools.toolsets import (
    ACTIVE_TOOLSET_POLICY_METADATA_KEY,
    SESSION_TOOLSET_POLICY_METADATA_KEY,
    ToolsetPolicy,
)
from backend.tools.toolset_runtime import restore_toolset_policy


logger = logging.getLogger(__name__)


def _select_inherited_subagent_environments(
    parent_run_context: Any,
    *,
    llm_resolution: Any | None = None,
    child_thread_environments: Any | None = None,
) -> Any | None:
    """Resolve inherited TurnEnvironmentSnapshot for a newly spawned subagent.

    When ``Feature::SubagentThreadEnvironments`` is enabled, captures the parent
    thread's configured environments (``configured_snapshot_now()``) so mid-turn
    ``thread/settings/update`` changes apply to newly spawned subagents while the
    parent's active turn continues on its captured ``turn_environments``.
    """
    if child_thread_environments is not None:
        return None
    parent_feature_flags = (
        getattr(getattr(parent_run_context.model_execution, "config", None), "feature_flags", None)
        if getattr(parent_run_context, "model_execution", None) is not None
        else None
    )
    child_feature_flags = (
        getattr(getattr(llm_resolution, "config", None), "feature_flags", None)
        if llm_resolution is not None
        else None
    )
    use_configured = bool(
        (child_feature_flags is not None and child_feature_flags.enabled("subagent_thread_environments", False))
        or (parent_feature_flags is not None and parent_feature_flags.enabled("subagent_thread_environments", False))
    )
    thread_envs = getattr(parent_run_context, "thread_environments", None)
    if use_configured and thread_envs is not None and not getattr(thread_envs, "closed", False):
        return thread_envs.configured_snapshot_now()
    turn_envs = getattr(parent_run_context, "turn_environments", None)
    if turn_envs is not None:
        return turn_envs.clone()
    return None


@dataclass(slots=True)
class _SubagentExecutionRetirement:
    finished: asyncio.Future[None]
    started: asyncio.Future[None]
    cleanup_error: BaseException | None = None
    worktree_cleanup_error: BaseException | None = None
    session: AgentSession | None = None
    session_retained: bool = False
    registered_foreground_worker: bool = False

from backend.tools.subagent_support import (
    MAX_PARALLEL_CONCURRENCY,
    MAX_PARALLEL_TASKS,
    _MODEL_FAMILY_ALIASES,
    _PUBLIC_PERMISSION_MODE_TO_INTERNAL,
    _SUBAGENT_CAPACITY_MESSAGE,
    _SubagentLifecycleOwner,
    _SubagentLLMResolution,
    _UnsupportedSubagentEffort,
    _adapter_provider_model,
    _available_agent_types,
    _bool_field,
    _close_subagent_llm,
    _close_subagent_llm_resolution,
    _configured_subagent_overrides,
    _custom_agent_deny_rules,
    _admit_subagent_workspace,
    _exclusive_parallel_task_scopes,
    _fork_snapshot_for_child,
    _format_teammate_message,
    _hook_veto,
    _is_team_subagent,
    _narrowed_subagent_scope_metadata,
    _nonempty_subagent_metadata,
    _normalize_child_task_name,
    _normalize_fork_turns,
    _persisted_session_toolset_policy,
    _primary_llm_adapter,
    _prompt_scope_summary,
    _resolve_subagent_llm,
    _run_task_created_hook,
    _sanitize_teammate_name,
    _scope_is_within_any,
    _string_list,
    _subagent_display_summary,
    _subagent_metadata,
    _subagent_prompt_cache_fork_diagnostic,
    _user_visible_progress_text,
    _xml_attribute,
)


def _subagent_event_is_user_visible(event_type: str, data: dict[str, Any]) -> bool:
    if data.get("user_visible") is False or str(data.get("visibility") or "").lower() in {"hidden", "internal", "debug", "redacted"}:
        return False
    if event_type == "agent.progress" and (
        data.get("provider_state") or data.get("providerState") or data.get("label") == "provider"
    ):
        return False
    return str(data.get("tool_name") or data.get("name") or "") not in {"tool_exec", "tool_wait"}


def _task_tool_parameters(
    agent_types: list[str],
    agent_type_help: str,
) -> dict[str, Any]:
    """Build the one canonical Task input contract used by every projection.

    Optional execution restrictions narrow the inherited parent permissions;
    ordinary parallel tasks do not need to declare a write scope.
    """

    def delegation_properties(*, parallel_item: bool) -> dict[str, Any]:
        subject = "subtask" if parallel_item else "subagent"
        properties = {
            "description": {
                "type": "string",
                "description": f"Short task title for this {subject}, shown in the UI and task list.",
            },
            "prompt": {
                "type": "string",
                "description": f"Complete self-contained instructions for this {subject}.",
            },
            "task_name": {"type": "string", "description": "Canonical task-path segment for this child."},
            "fork_turns": {"type": "string", "description": "Parent history to inherit: none, all, or a positive number of recent turns."},
            "agent_type": {
                "type": "string",
                "enum": agent_types,
                "description": agent_type_help,
            },
            "model": {
                "type": "string",
                "description": "Optional model override; 'inherit' or omission keeps the session model.",
            },
            "provider": {
                "type": "string",
                "description": "Optional provider id for the delegated model; omitted inherits the parent provider.",
            },
            "reasoning_effort": {
                "type": "string",
                "description": (
                    "Optional reasoning-effort override. The value must be "
                    "declared by the resolved target model."
                ),
            },
            "cancel_with_parent": {
                "type": "boolean",
                "description": f"Whether parent cancellation also cancels this {subject}.",
            },
            "detach_from_parent": {
                "type": "boolean",
                "description": f"If true, this {subject} keeps running after parent cancellation.",
            },
            "read_only": {
                "type": "boolean",
                "description": "Optional additional read-only restriction; omission preserves the parent task's permissions.",
            },
            "write_scope": {
                "type": "array",
                "items": {"type": "string"},
                "description": f"Optional file or directory restriction on what this {subject} may modify. Omit to inherit the parent's allowed scope.",
            },
            "isolation": {
                "type": "string",
                "enum": ["worktree"],
                "description": "Optional isolation mode: run in a temporary git worktree.",
            },
            "cwd": {
                "type": "string",
                "description": "Optional absolute working directory inside the active workspace.",
            },
        }
        return properties

    def teammate_properties() -> dict[str, Any]:
        # Teammate mode uses the public {name, team_name, mode} shape; internal
        # lifecycle flags are derived from that public contract.
        return {
            "name": {
                "type": "string",
                "description": "Addressable persistent teammate name for a single task call. Uses the existing current team when team_name is omitted.",
            },
            "team_name": {
                "type": "string",
                "description": "Existing team for the named teammate in this single task call.",
            },
            "mode": {
                "type": "string",
                "enum": ["confirm", "auto", "bypass", "plan"],
                "description": "Permission mode for the spawned teammate; plan requires user review, except in a bypass session where the host approves automatically.",
            },
        }

    properties = delegation_properties(parallel_item=False)
    properties.update(teammate_properties())
    properties.update({
        "parallel_tasks": {
            "type": "array",
            "minItems": 2,
            "maxItems": MAX_PARALLEL_TASKS,
            "description": (
                "Run 2-8 ordinary independent subtasks in one call; at most four run concurrently. "
                "Each item's description is its task title. Named team members use single task calls. "
                "Children inherit the parent's current permissions. Read-only scopes may overlap; "
                "explicit write_scope restrictions for shared-workspace writers must be disjoint."
            ),
            "items": {
                "type": "object",
                "properties": delegation_properties(parallel_item=True),
                "required": ["description", "prompt"],
                "additionalProperties": False,
            },
        },
        "run_in_background": {
            "type": "boolean",
            "description": (
                "Return immediately with subagent ids instead of waiting. Background completion "
                "is delivered later; use task_status/send_message/task_stop to manage it."
            ),
        },
    })
    return {
        "type": "object",
        "properties": properties,
        "additionalProperties": False,
        "anyOf": [
            {
                "type": "object",
                "properties": {key: value for key, value in properties.items() if key not in {"parallel_tasks", "name", "team_name", "mode"}},
                "required": ["description", "prompt"],
                "additionalProperties": False,
            },
            {
                "type": "object",
                "properties": {key: value for key, value in properties.items() if key != "parallel_tasks"},
                "required": ["description", "prompt", "name"],
                "additionalProperties": False,
            },
            {
                "type": "object",
                "properties": {key: properties[key] for key in ("parallel_tasks", "run_in_background")},
                "required": ["parallel_tasks"],
                "additionalProperties": False,
            },
        ],
    }


def _child_coordination_options(context: ToolExecutionContext, config: AppConfig, *, version: str = "") -> dict[str, Any]:
    from backend.tools.agent_control_plane import AgentControlPlane

    snapshot = context.model_execution
    options = source_agent_options(config, model=snapshot.model if snapshot is not None else "",
        definition=snapshot.model_info if snapshot is not None else None,
        version=version or context.run_context.multi_agent_version)
    child_depth = len(AgentControlPlane(context).actor_public_tree_path().strip("/").split("/"))
    return {**options, "nested_delegation": options["version"] == "v1" and child_depth < options["max_depth"]}


class TaskTool(BaseTool):
    """Delegate a bounded task to an isolated subagent."""

    name = "task"
    # Delegation is a core execution capability. Hiding it behind tool_search
    # makes availability depend on discovery rather than the model's decision.
    should_defer = False
    result_kind = "subagent"
    activity_kind = "genericTool"
    display_label = "Start subagent"
    # The enclosing turn/agent lifecycle owns any configured deadline; the
    # delegation tool does not invent another wall-clock cutoff.
    timeout_seconds = None
    # Each delegated result has its own persistence/truncation boundary, so a
    # parallel batch may exceed the generic single-result backstop.
    max_result_chars = None
    description = (
        "Delegate a sub-task to an independent agent. The sub-agent has its own context and tool access. "
        "Use only for broad, complex, independent work. Read or search a known file directly instead. "
        "Ordinary independent sub-tasks use parallel_tasks (up to 8 tasks, with four running at once); "
        "each description is its task title. Named persistent teammates use individual task calls with name and an existing team. "
        "The tool returns the sub-agent's final response and terminal status."
    )
    permission = PermissionLevel.AUTO

    def get_spec(self):
        from backend.tools.contracts import ToolSpec

        return ToolSpec(
            name=self.name,
            capability="agent.delegate",
            toolset="agent",
            exposure="core",
            required_args=("description", "prompt"),
        )

    def model_description(self) -> str:
        return (
            "Delegate independent work to a subagent. For two or more ordinary independent subtasks, "
            "use parallel_tasks so they start together. Each item's description is its UI/task title; prompt contains the instructions. "
            "For a persistent named team member, use a single task call with name and an existing team_name "
            "(team_name may be omitted when the current conversation has exactly one existing team). "
            "Prefer it for bounded work that benefits from independent context. "
            "Use explorer for specific, well-scoped codebase questions and worker for execution and production work. "
            "Give implementation agents specific ownership: name the files or modules they own and the exact change. "
            "Do not delegate synthesis with vague instructions such as 'based on your findings, fix it'; "
            "understand the findings first, then delegate a concrete change. "
            "The call waits for its result unless the custom agent declares a background default. "
            "run_in_background explicitly overrides that default. Set it true only when the parent can "
            "continue without the result; background completion is delivered later. "
            "While a background agent is running, do not read its transcript/output file or predict its result. "
            "If asked before completion, report that it is still running; give status, not a guess. "
            "Use task_status to inspect, send_message to steer it, and task_stop to cancel it."
        )

    def is_concurrency_safe(self, args: dict[str, Any] | None = None) -> bool:
        """Allow separate same-turn read-only delegations to start together.

        The normal tool batcher serializes side-effecting tools. Read-only
        workers have isolated contexts and cannot mutate the workspace, so
        serializing them only delays the second spawn until the first worker
        finishes. Write-capable delegations keep
        the conservative serial behavior unless the caller uses parallel_tasks,
        whose scope validation is owned by this tool.
        """
        call_args = args if isinstance(args, dict) else {}
        if isinstance(call_args.get("parallel_tasks"), list):
            return False
        if bool(call_args.get("read_only")):
            return True
        return is_legacy_read_only_role(str(call_args.get("agent_type") or ""), self._schema_workspace_root, config=self._schema_config)

    def is_read_only(self, args: dict[str, Any] | None = None) -> bool:
        # The batch scheduler and execution gate must agree. Previously an
        # explore call entered a parallel batch and then held the writer gate,
        # serializing sibling investigations and blocking parent reads.
        call_args = args or {}
        tasks = call_args.get("parallel_tasks") or [call_args]
        return all(
            bool(task.get("read_only")) or is_legacy_read_only_role(str(task.get("agent_type") or ""), self._schema_workspace_root, config=self._schema_config)
            for task in tasks
        )

    def _model_visible_definitions(self) -> dict[str, Any]:
        definitions = discover_agents(self._schema_workspace_root, config=self._schema_config) if self._schema_config is not None else discover_agents(self._schema_workspace_root)
        visible: dict[str, Any] = {}
        for name, role in definitions.items():
            if not name:
                continue
            if isinstance(role, SourceAgentRole):
                visible[name] = role
            elif (
                isinstance(role, AgentDefinition)
                and not name.startswith("legacy:")
                and name not in {"general-purpose", "explore", "plan"}
                and getattr(role, "source", "unknown") in {"user", "project", "policy"}
            ):
                visible[name] = role
        return visible

    def model_schema_revision(self) -> tuple[tuple[str, str, str, str], ...]:
        return tuple(
            sorted(
                (
                    name,
                    str(getattr(role, "description", "") or ""),
                    str(getattr(role, "model", "") or ""),
                    str(getattr(role, "effort", "") or ""),
                )
                for name, role in self._model_visible_definitions().items()
            )
        )

    def model_schema(self) -> ToolSchema:
        visible_definitions = self._model_visible_definitions()
        agent_types = available_agent_types(lambda: visible_definitions, include_legacy=False)
        agent_type_help = agent_type_description(
            agent_types,
            get_custom_agent=visible_definitions.get,
        )
        return ToolSchema(
            name=self.name,
            description=self.model_description(),
            parameters=_task_tool_parameters(agent_types, agent_type_help),
        )

    def __init__(
        self,
        *,
        llm_provider: Any | None = None,
        tool_registry_provider: Any | None = None,
        artifact_store: ArtifactStore,
        permission_checker_provider: Any | None = None,
        agent_settings_provider: Any | None = None,
        token_budget_provider: Any | None = None,
        workspace_root: Path | None = None,
        config_snapshot: Any = None,
    ) -> None:
        self._llm_provider = llm_provider
        self._tool_registry_provider = tool_registry_provider
        self._artifact_store = artifact_store
        self._permission_checker_provider = permission_checker_provider
        self._agent_settings_provider = agent_settings_provider
        self._token_budget_provider = token_budget_provider
        # Schema discovery belongs to this registry's captured workspace.
        # Actual child execution continues to use ToolExecutionContext.
        self._schema_workspace_root = workspace_root
        self._schema_config = config_snapshot

    def get_schema(self) -> ToolSchema:
        definitions = discover_agents(self._schema_workspace_root, config=self._schema_config) if self._schema_config is not None else discover_agents(self._schema_workspace_root)
        types = available_agent_types(lambda: definitions)
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters=_task_tool_parameters(types, agent_type_description(types, get_custom_agent=definitions.get)),
        )

    async def execute(
        self,
        args: dict[str, Any],
        context: ToolExecutionContext | None = None,
    ) -> ToolResult:
        from backend.agent.side_conversation import is_side_chat_context

        if is_side_chat_context(context):
            return self._error_result(
                "Sub-agents are not allowed in a side conversation. Ask the user to switch to the main thread."
            )
        workspace_root = context.workspace_root if context is not None else None
        captured_config = context.model_execution.config if context is not None and context.model_execution is not None else self._schema_config
        coordination = source_agent_options(captured_config, model=context.model_execution.model,
            definition=context.model_execution.model_info, version=context.run_context.multi_agent_version) if context is not None and context.model_execution is not None else source_agent_options(captured_config) if captured_config is not None else None
        if coordination is not None:
            if not coordination["enabled"]:
                return self._error_result("Multi-agent tools are disabled by the current configuration")
            if coordination["max_children"] == 0:
                return self._error_result("The configured agent thread limit leaves no child execution slots")
            require_runtime_from_context(context).configure_subagent_limit(context.conversation_id, coordination["max_children"], source_v2=coordination["version"] == "v2")
            from backend.tools.agent_control_plane import AgentControlPlane

            path = AgentControlPlane(
                context,
                source_v2=coordination["version"] == "v2",
            ).actor_public_tree_path()
            if len(path.strip("/").split("/")) - 1 >= coordination["max_depth"]:
                return self._error_result("Maximum agent nesting depth reached")
        definitions = discover_agents(workspace_root, config=captured_config) if captured_config is not None else discover_agents(workspace_root)
        try:
            parallel = args.get("parallel_tasks")
            if isinstance(parallel, list) and len(parallel) >= 2:
                tasks_with_defaults = [
                    self._apply_definition_execution_defaults(item, workspace_root, definitions=definitions)
                    if isinstance(item, dict) else item
                    for item in parallel
                ]
                args = {**args, "parallel_tasks": tasks_with_defaults}
                if "run_in_background" not in args:
                    backgrounds = {bool(item.get("run_in_background")) for item in tasks_with_defaults if isinstance(item, dict)}
                    if len(backgrounds) > 1:
                        return self._error_result(
                            "parallel_tasks has mixed agent background defaults. Set run_in_background for the batch or spawn those agents separately."
                        )
                    args["run_in_background"] = next(iter(backgrounds), False)
            else:
                args = self._apply_definition_execution_defaults(args, workspace_root, definitions=definitions)
        except ValueError as exc:
            return self._error_result(str(exc))
        description = str(args.get("description") or "").strip()
        parallel_tasks = args.get("parallel_tasks")
        parent_metadata = self._metadata_from_context(context)
        run_context = context.run_context if context is not None else None
        parent_model = context.model_execution if context is not None else None
        llm = (
            (parent_model.llm if parent_model is not None else None)
            or (context.llm if context is not None else None)
            or self._resolve_llm()
        )
        tool_registry = self._resolve_tool_registry(context)
        permission_checker = (
            context.permission_checker
            if context is not None and context.permission_checker is not None
            else self._resolve_permission_checker()
        )
        if llm is None or tool_registry is None or permission_checker is None:
            return self._error_result("Subagent runtime is not configured")
        if isinstance(parallel_tasks, list) and any(
            isinstance(item, dict)
            and (
                str(item.get("name") or "").strip()
                or str(item.get("team_name") or "").strip()
                or str(item.get("mode") or "").strip()
            )
            for item in parallel_tasks
        ):
            return self._error_result(
                "Named teammates are spawned as individual task calls; "
                "parallel_tasks is reserved for ordinary independent subagents."
            )
        teammate_name = str(args.get("name") or "").strip()
        workspace_root = context.workspace_root if context is not None else None
        if self._is_recursive_subagent_call(context):
            permission = getattr(context, "permission", None)
            profile = resolve_agent_execution_profile(permission, parent_metadata)
            if profile is None:
                # Legacy transcripts may have the child identity but no
                # persisted profile.  Infer the narrowest safe surface only as
                # a compatibility fallback; all new routing is capability
                # based and provider-neutral.
                source = str(getattr(permission, "source", "") or "")
                profile = build_agent_execution_profile(
                    team_mode=source.startswith("teammate:"),
                    background=not source.startswith("teammate:"),
                )

            # Named teammates are a leader-facing roster operation, never a
            # child delegation primitive.  A teammate can launch an ordinary
            # foreground child; a hierarchical profile may opt in to either
            # foreground or background ordinary children through its
            # explicit delegation capability.
            nested_teammate = bool(teammate_name)
            nested_background = bool(args.get("run_in_background"))
            if nested_teammate:
                message = (
                    "Nested agents cannot spawn other teammates — the team roster is flat. "
                    "To spawn an ordinary child, omit the name parameter."
                )
                summary = "Blocked nested teammate"
            elif nested_background and not profile.can_delegate_background:
                if profile.team_mode:
                    message = (
                        "In-process teammates cannot spawn background agents. "
                        "Use run_in_background=false for a synchronous ordinary child."
                    )
                    summary = "Blocked teammate background subagent"
                else:
                    message = (
                        "This child execution profile cannot spawn background agents. "
                        "Complete the assigned task with the available tools."
                    )
                    summary = "Blocked background delegation"
            elif not nested_background and not profile.can_delegate_foreground:
                message = (
                    "Recursive subagent delegation is blocked. This execution profile "
                    "does not allow another child. "
                    "Complete the assigned task with the available tools."
                )
                summary = "Blocked recursive subagent"
            else:
                message = ""
                summary = ""
            if message:
                return ToolResult(
                    content=message,
                    is_error=True,
                    status="blocked",
                    display_summary=summary,
                    result_kind="subagent",
                )
        # ── Parallel execution path ──
        if isinstance(parallel_tasks, list) and len(parallel_tasks) > MAX_PARALLEL_TASKS:
            return self._error_result(
                f"Too many parallel tasks ({len(parallel_tasks)}). Max is {MAX_PARALLEL_TASKS}."
            )
        if isinstance(parallel_tasks, list) and len(parallel_tasks) == 1:
            return self._error_result(
                "parallel_tasks requires at least two tasks; use the single-task fields instead."
            )
        if isinstance(parallel_tasks, list) and len(parallel_tasks) >= 2:
            workspace_root = context.workspace_root if context is not None else None

            def resolve_custom_agent(name: str) -> dict[str, Any] | None:
                return definitions.get(name)

            tasks: list[dict[str, Any]] = []
            for item in parallel_tasks:
                if not isinstance(item, dict):
                    continue
                t_desc = str(item.get("description") or "").strip()
                t_prompt = str(item.get("prompt") or "").strip()
                t_type = str(item.get("agent_type") or "default").strip()
                if t_desc and t_prompt:
                    try:
                        resolved_type = normalize_agent_type(
                            t_type,
                            get_custom_agent=resolve_custom_agent,
                        )
                    except ValueError as exc:
                        return self._error_result(str(exc))
                    task_payload = {
                        "description": t_desc,
                        "prompt": t_prompt,
                        "agent_type": resolved_type,
                        "_source_role_requested": bool(str(item.get("agent_type") or "").strip()),
                        **_nonempty_subagent_metadata(item),
                    }
                    try:
                        task_payload = _admit_subagent_workspace(task_payload, workspace_root)
                    except ValueError as exc:
                        return self._error_result(str(exc))
                    tasks.append(task_payload)
            # A single-item batch follows the same batch path; a len>=2 gate
            # used to fall through to the single-execution
            # path, which reads a top-level prompt that parallel calls lack.
            if tasks:
                nickname_candidates: list[tuple[str, ...]] = []
                try:
                    for task in tasks:
                        task_runtime_config = _subagent_metadata(task)
                        resolution = await _resolve_subagent_llm(
                            llm,
                            parent_metadata=parent_metadata,
                            run_context=run_context,
                            model_execution=parent_model,
                            agent_type=str(task.get("agent_type") or "default"),
                            model_override=str(task_runtime_config.get("model") or ""),
                            provider_override=str(task_runtime_config.get("provider") or ""),
                            effort_override=str(task_runtime_config.get("effort") or ""),
                            workspace_root=workspace_root,
                            build_adapter=False,
                            fork_turns=_normalize_fork_turns(task.get("fork_turns", "none")),
                            role_requested=task["_source_role_requested"],
                        )
                        nickname_candidates.append(resolution.nickname_candidates)
                except (RuntimeError, ValueError) as exc:
                    return self._error_result(str(exc))
                scopes = _exclusive_parallel_task_scopes(tasks, workspace_root)
                if len(scopes) != len(tasks):
                    return self._error_result(
                        "Parallel write-capable tasks have overlapping explicit write_scope paths. "
                        "Give each worker a disjoint write_scope or run those mutations sequentially."
                    )
                if bool(args.get("run_in_background")):
                    return await self._start_background_subtasks(
                        tasks=tasks,
                        context=context,
                    )
                return await self._run_parallel_subtasks(tasks, context, nickname_candidates=nickname_candidates)

        # ── Single execution path ──
        prompt = str(args.get("prompt") or "").strip()
        team_name = str(args.get("team_name") or "").strip()
        teammate_mode = str(args.get("mode") or "").strip()
        try:
            args = _admit_subagent_workspace(args, workspace_root)
        except ValueError as exc:
            return self._error_result(str(exc))
        isolation = args["isolation"]
        try:
            agent_type = normalize_agent_type(
                str(args.get("agent_type") or "default"),
                get_custom_agent=definitions.get,
            )
        except ValueError as exc:
            return self._error_result(str(exc))
        if not description:
            return self._error_result("Missing description argument")
        if not prompt and not parent_metadata.get(CHILD_AGENT_OPTIONS_METADATA_KEY, {}).get("agent_input_messages"):
            return self._error_result("Missing prompt argument")
        runtime = require_runtime_from_context(context)
        conversation_id = str(getattr(context, "conversation_id", "") or "").strip()
        if teammate_name and not team_name:
            led_teams = runtime.list_swarm_teams(
                conversation_id=conversation_id,
                limit=100,
            )
            if not led_teams:
                return self._error_result("No team exists in this conversation. Call team_create first.")
            if len(led_teams) > 1:
                return self._error_result("Multiple teams exist in this conversation. Provide team_name explicitly.")
            team_name = led_teams[0].team_name
            args = {**args, "team_name": team_name}
        if team_name and not teammate_name:
            return self._error_result(
                "team_name only selects a team; provide name to spawn a teammate."
            )
        if teammate_mode and not (teammate_name and team_name):
            return self._error_result(
                "mode is only valid when spawning a named teammate."
            )
        if teammate_mode and teammate_mode not in _PUBLIC_PERMISSION_MODE_TO_INTERNAL:
            return self._error_result(
                f"Unsupported teammate mode: {teammate_mode!r}."
            )
        try:
            single_runtime_config = _subagent_metadata(args)
            child_options = parent_metadata.get(CHILD_AGENT_OPTIONS_METADATA_KEY, {})
            requested_fork = _normalize_fork_turns(args.get("fork_turns", child_options.get("fork_turns", "none")))
            role_requested = bool(str(args.get("agent_type") or "").strip())
            if requested_fork == "all" and not role_requested:
                agent_type = str(parent_metadata.get("agent_role", "default")).removeprefix("subagent:")
            await _resolve_subagent_llm(
                llm,
                parent_metadata=parent_metadata,
                run_context=run_context,
                model_execution=parent_model,
                agent_type=agent_type,
                model_override=str(single_runtime_config.get("model") or ""),
                provider_override=str(single_runtime_config.get("provider") or ""),
                effort_override=str(single_runtime_config.get("effort") or ""),
                workspace_root=workspace_root,
                build_adapter=False,
                fork_turns=requested_fork,
                role_requested=role_requested,
            )
        except (RuntimeError, ValueError) as exc:
            error = self._error_result(str(exc))
            if isinstance(exc, _UnsupportedSubagentEffort):
                error.runtime_metadata["effort_error"] = exc.receipt
            return error
        if teammate_name:
            team = runtime.list_swarm_teams(
                conversation_id=conversation_id,
                team_name=team_name,
                limit=1,
            )
            if not team:
                return self._error_result(
                    f'Team "{team_name}" does not exist. Call TeamCreate first to create the team.'
                )
            existing_names = {
                str(member.id or "").split("@", 1)[0].casefold()
                for member in team[0].members
            }
            unique_name = teammate_name
            suffix = 2
            while unique_name.casefold() in existing_names:
                unique_name = f"{teammate_name}-{suffix}"
                suffix += 1
            sanitized_name = _sanitize_teammate_name(unique_name)
            teammate_id = f"{sanitized_name}@{team_name}"
            teammate_metadata = self._requested_child_metadata({
                **args,
                "name": sanitized_name,
                "team_name": team_name,
                "teammate_id": teammate_id,
            })
            return await self._start_background_subtask(
                description=description,
                prompt=prompt,
                agent_type=agent_type,
                context=context,
                subagent_metadata=teammate_metadata,
                subagent_id=teammate_id,
            )
        child_metadata = self._requested_child_metadata(args)
        internal_child_options = parent_metadata.get(
            CHILD_AGENT_OPTIONS_METADATA_KEY
        )
        if isinstance(internal_child_options, dict):
            if "agent_input_messages" in internal_child_options:
                child_metadata["_agent_input_messages"] = internal_child_options["agent_input_messages"]
            raw_profile = internal_child_options.get("execution_profile")
            if isinstance(raw_profile, AgentExecutionProfile):
                child_metadata["_execution_profile"] = raw_profile
            elif isinstance(raw_profile, dict):
                child_metadata["_execution_profile"] = dict(raw_profile)
            for public_key, internal_key in (
                ("task_name", "_task_name"),
                ("fork_turns", "_fork_turns"),
            ):
                value = internal_child_options.get(public_key)
                if value not in (None, ""):
                    child_metadata[internal_key] = value
        if bool(args.get("run_in_background")):
            return await self._start_background_subtask(
                description=description,
                prompt=prompt,
                agent_type=agent_type,
                context=context,
                subagent_metadata=child_metadata,
            )

        return await self._run_foreground_subtask(
            description=description,
            prompt=prompt,
            agent_type=agent_type,
            context=context,
            subagent_metadata=child_metadata,
        )

    @staticmethod
    def _parent_transcript_message_id(context: ToolExecutionContext) -> str:
        if context.metadata.get("assistant_message_id"):
            return str(context.metadata["assistant_message_id"])
        if context.metadata.get("agent_id"):
            return f"subagent-turn-{context.metadata['turn_id']}"
        return ""

    @staticmethod
    def _requested_child_metadata(args: dict[str, Any]) -> dict[str, Any]:
        metadata = _subagent_metadata(args)
        metadata["_task_name"] = normalize_agent_task_name(args.get("task_name"), required=False)
        metadata["_fork_turns"] = normalize_agent_fork_turns(args.get("fork_turns"), default="none")
        metadata["_source_role_requested"] = args.get("_source_role_requested", bool(str(args.get("agent_type") or "").strip()))
        if "cancel_with_parent" not in args and "detach_from_parent" not in args:
            metadata.pop("cancel_with_parent")
            metadata.pop("detach_from_parent")
        return metadata

    @staticmethod
    def _apply_definition_execution_defaults(args: dict[str, Any], workspace_root: Path | None, *, definitions: dict[str, Any] | None = None) -> dict[str, Any]:
        name = str(args.get("agent_type") or "default").strip()
        definition = definitions.get(name) if definitions is not None else get_custom_agent(name, workspace_root)
        if not isinstance(definition, SourceAgentRole) and args.get("agent_type") in {"explore", "plan"}:
            args = {**args, "read_only": True}
        if definition is None:
            return args
        if isinstance(definition, SourceAgentRole):
            return args
        if definition.has_output_schema:
            raise ValueError(
                f"Agent '{definition.name}' declares has_output_schema, but MiniCode has no supported schema body for this marker. "
                "Remove has_output_schema from the agent definition before running it."
            )
        resolved = dict(args)
        if "run_in_background" not in resolved and definition.background is not None:
            resolved["run_in_background"] = definition.background
        if not str(resolved.get("mode") or "").strip() and definition.permission_mode:
            resolved["_agent_permission_mode"] = normalize_permission_mode_token(definition.permission_mode)
        return resolved

    # ------------------------------------------------------------------
    # Single subtask execution
    # ------------------------------------------------------------------

    async def _run_foreground_subtask(
        self,
        *,
        description: str,
        prompt: str,
        agent_type: str,
        context: ToolExecutionContext | None,
        subagent_metadata: dict[str, Any] | None = None,
    ) -> ToolResult:
        """Wait for a MiniCode worker slot before starting one foreground task."""

        runtime = require_runtime_from_context(context)
        subagent_id = f"subagent-{uuid4().hex[:8]}"
        acquired = await runtime.acquire_subagent_slot(
            subagent_id,
                    conversation_id=context.conversation_id,
            cancel_event=context.cancel_event if context is not None else None,
        )
        if not acquired:
            return ToolResult(
                content="Subagent was cancelled before it started.",
                is_error=False,
                status="cancelled",
                display_summary="Subagent cancelled before start",
                result_kind="subagent",
            )
        try:
            worker = asyncio.create_task(self._run_single_subtask(
                description=description,
                prompt=prompt,
                agent_type=agent_type,
                context=context,
                subagent_id=subagent_id,
                subagent_metadata=subagent_metadata,
            ), name=f"subagent-foreground:{subagent_id}")
            result = await worker
            result.runtime_metadata.setdefault("subagent_id", subagent_id)
            child_record = runtime.get_subagent(subagent_id)
            if child_record is not None:
                result.runtime_metadata["delegations"] = [self._delegation_record(child_record)]
            return result
        finally:
            # start_subagent consumes the reservation. Releasing here is still
            # required for failures before start and wakes any capacity waiters
            # after this foreground worker becomes terminal.
            runtime.release_subagent_slot(subagent_id)

    async def _start_background_subtask(
        self,
        *,
        description: str,
        prompt: str,
        agent_type: str,
        context: ToolExecutionContext | None,
        subagent_metadata: dict[str, Any] | None = None,
        subagent_id: str | None = None,
    ) -> ToolResult:
        # Resolve the shared runtime before publishing the child.  The
        # background path used to rely on an accidental free variable here;
        # the resulting NameError was swallowed by the advisory metadata
        # handler, so the task started but reported an empty output journal.
        runtime = require_runtime_from_context(context)
        subagent_id = subagent_id or f"subagent-{uuid4().hex[:8]}"
        teammate_config = _subagent_metadata(subagent_metadata)
        is_teammate = _is_team_subagent(teammate_config)
        hook_manager = (
            context.run_context.hook_manager
            if context is not None and context.run_context is not None
            else None
        )
        # Background calls return to the parent immediately, so the lifecycle
        # gate must run in this synchronous caller before a queued child task
        # is exposed as running.  The child path receives an explicit marker to
        # avoid firing TaskCreated a second time when it eventually starts.
        task_created_result = await _run_task_created_hook(
            hook_manager,
            task_id=subagent_id,
            subject=description,
            description=prompt,
            teammate_name=str(teammate_config.get("teammate_name") or agent_type),
            team_name=str(teammate_config.get("team_name") or ""),
        )
        task_created_blocked, task_created_message = _hook_veto(task_created_result)
        if task_created_blocked:
            return ToolResult(
                content=task_created_message,
                is_error=True,
                status="blocked",
                display_summary="Task creation blocked by hook",
                result_kind="subagent",
            )
        try:
            llm_resolution = await self._prepare_subagent_llm_resolution(
                context=context,
                agent_type=agent_type,
                subagent_metadata=subagent_metadata,
            )
        except ValueError as exc:
            return ToolResult(
                content=str(exc),
                is_error=True,
                status="blocked",
                display_summary="Invalid subagent model configuration",
                result_kind="subagent",
                runtime_metadata={"effort_error": exc.receipt} if isinstance(exc, _UnsupportedSubagentEffort) else {},
            )
        except Exception as exc:  # noqa: BLE001
            return ToolResult(
                content=f"Subagent LLM initialization failed: {exc}",
                is_error=True,
                status="failed",
                display_summary="Subagent LLM initialization failed",
                result_kind="subagent",
            )
        try:
            from backend.agents.source_roles import source_agent_options
            coordination = source_agent_options(context.model_execution.config, model=context.model_execution.model, definition=context.model_execution.model_info, version=context.run_context.multi_agent_version) if context.model_execution is not None else None
            wait_for_slot = coordination is None or coordination["version"] != "v2"
            if not wait_for_slot and not runtime.try_reserve_subagent_slots([subagent_id], conversation_id=context.conversation_id):
                await _close_subagent_llm_resolution(llm_resolution)
                return self._error_result(f"Maximum concurrent agents reached ({coordination['max_children'] + 1}, including root)")
            subagent_id = self._spawn_background_subtask(
                description=description,
                prompt=prompt,
                agent_type=agent_type,
                context=context,
                subagent_metadata=subagent_metadata,
                subagent_id=subagent_id,
                wait_for_slot=wait_for_slot,
                task_created_checked=True,
                prepared_llm_resolution=llm_resolution,
            )
        except RuntimeError as exc:
            runtime.release_subagent_slot(subagent_id)
            with suppress(Exception):
                await _close_subagent_llm_resolution(llm_resolution)
            path_conflict = "Agent path" in str(exc) and "already owned" in str(exc)
            return ToolResult(
                content=str(exc),
                is_error=True,
                status="blocked" if path_conflict else "failed",
                runtime_metadata={"duplicate_agent_path": True} if path_conflict else {},
                display_summary=(
                    "Duplicate agent task name"
                    if path_conflict
                    else "Subagent spawn failed"
                ),
                result_kind="subagent",
            )
        except BaseException:
            runtime.release_subagent_slot(subagent_id)
            with suppress(Exception):
                await _close_subagent_llm_resolution(llm_resolution)
            raise
        await asyncio.sleep(0)
        result_metadata = {
            "subagent_id": subagent_id,
            "provider": str(llm_resolution.provider or ""),
            "model": str(llm_resolution.model or ""),
            "effort": str(llm_resolution.effort or ""),
            "accepted": True,
        }
        child_record = runtime.get_subagent(subagent_id)
        result_metadata["child_status"] = child_record.status
        result_metadata["child_started"] = child_record.execution_started_at > 0
        result_metadata["record"] = child_record.public_dict()
        result_metadata["delegations"] = [self._delegation_record(child_record)]
        try:
            result_metadata["output_file"] = str(
                runtime.execution_journal(subagent_id).path
            )
        except Exception:
            # Advisory model-facing metadata must not roll back a child that
            # has already been durably registered with the shared runtime.
            result_metadata["output_file"] = ""

        if is_teammate:
            teammate_name = str(teammate_config.get("teammate_name") or "")
            team_name = str(teammate_config.get("team_name") or "")
            return ToolResult(
                content=(
                    "Spawned successfully.\n"
                    f"agent_id: {subagent_id}\n"
                    f"name: {teammate_name}\n"
                    f"team_name: {team_name}\n"
                    "The agent was accepted and will receive instructions via mailbox after it starts."
                ),
                display_summary=f"Teammate accepted: {teammate_name}",
                result_kind="subagent",
                status="teammate_spawned",
                runtime_metadata=result_metadata,
            )
        return ToolResult(
            content=(
                f"Accepted background subagent {subagent_id} ({agent_type}); its current state is {child_record.status}. "
                "It will report progress through subagent events and its completion is automatically injected "
                "into the parent at the next safe loop boundary. "
                "The background agent is independent of this turn. Its completion will be reported through "
                "subagent events; use task_status to inspect it or task_stop to cancel it. "
                f"Use task_stop with subagent_id={subagent_id} to cancel it."
            ),
            display_summary=f"Subagent accepted: {description[:60]}",
            result_kind="subagent",
            status="accepted",
            runtime_metadata=result_metadata,
        )

    async def _start_background_subtasks(
        self,
        *,
        tasks: list[dict[str, Any]],
        context: ToolExecutionContext | None,
    ) -> ToolResult:
        subagent_ids = [f"subagent-{uuid4().hex[:8]}" for _ in tasks]
        started: list[tuple[str, dict[str, str]]] = []
        prepared_resolutions: list[_SubagentLLMResolution] = []
        runtime = require_runtime_from_context(context)
        hook_manager = (
            context.run_context.hook_manager
            if context is not None and context.run_context is not None
            else None
        )
        parent_run_id = coordination_agent_id(metadata_from_context(context))
        try:
            # Validate every TaskCreated hook before queueing any worker.  A
            # parallel TaskTool call is one user operation; allowing the
            # first child to start and then returning a veto for the second
            # would leave a partially-created batch with no stable parent
            # result to reconcile.
            for subagent_id, task in zip(subagent_ids, tasks, strict=True):
                task_config = _subagent_metadata(task)
                task_created_result = await _run_task_created_hook(
                    hook_manager,
                    task_id=subagent_id,
                    subject=task["description"],
                    description=task["prompt"],
                    teammate_name=str(
                        task_config.get("teammate_name")
                        or task.get("agent_type", "general-purpose")
                    ),
                    team_name=str(task_config.get("team_name") or ""),
                )
                task_created_blocked, task_created_message = _hook_veto(task_created_result)
                if task_created_blocked:
                    return ToolResult(
                        content=(
                            f"Task creation blocked for {task['description']}: "
                            f"{task_created_message}"
                        ),
                        is_error=True,
                        status="blocked",
                        display_summary="Task creation blocked by hook",
                        result_kind="subagent",
                    )
            # Validate every canonical child path before creating a worker or
            # handing off an adapter. The same runtime method is called again
            # by registration as the final ownership fence.
            batch_paths: set[str] = set()
            for subagent_id, task in zip(subagent_ids, tasks, strict=True):
                canonical_task_name = _normalize_child_task_name(
                    task.get("task_name") or task.get("_task_name")
                )
                candidate_path = runtime.validate_subagent_task_registration(
                    subagent_id,
                    parent_run_id=parent_run_id,
                    canonical_task_name=canonical_task_name,
                    agent_path_segment=canonical_task_name,
                )
                if candidate_path in batch_paths:
                    return ToolResult(
                        content=f"Agent path {candidate_path!r} is duplicated in this batch.",
                        is_error=True,
                        status="blocked",
                        display_summary="Duplicate agent task name",
                        result_kind="subagent",
                    )
                batch_paths.add(candidate_path)
            # Resolve every child config before publishing any member of a
            # multi-agent spawn so an auth or
            # adapter-factory failure cannot leave a partially-created queue.
            try:
                for task in tasks:
                    prepared_resolutions.append(
                        await self._prepare_subagent_llm_resolution(
                            context=context,
                            agent_type=task.get("agent_type", "general-purpose"),
                            subagent_metadata=self._requested_child_metadata(task),
                        )
                    )
            except ValueError as exc:
                for resolution in prepared_resolutions:
                    with suppress(Exception):
                        await _close_subagent_llm_resolution(resolution)
                return ToolResult(
                    content=str(exc),
                    is_error=True,
                    status="blocked",
                    display_summary="Invalid subagent model configuration",
                    result_kind="subagent",
                )
            except Exception as exc:  # noqa: BLE001
                for resolution in prepared_resolutions:
                    with suppress(Exception):
                        await _close_subagent_llm_resolution(resolution)
                return ToolResult(
                    content=f"Subagent LLM initialization failed: {exc}",
                    is_error=True,
                    status="failed",
                    display_summary="Subagent LLM initialization failed",
                    result_kind="subagent",
                )
            except BaseException:
                # Cancelling the parent while a later child is still being
                # prepared must release the adapters already prepared for its
                # siblings: no worker has accepted them yet (Source's
                # PendingSpawn guard releases provisional children on drop).
                for resolution in prepared_resolutions:
                    with suppress(Exception):
                        await _close_subagent_llm_resolution(resolution)
                raise
            for subagent_id, task, resolution in zip(
                subagent_ids,
                tasks,
                prepared_resolutions,
                strict=True,
            ):
                self._spawn_background_subtask(
                    description=task["description"],
                    prompt=task["prompt"],
                    agent_type=task.get("agent_type", "general-purpose"),
                    context=context,
                    subagent_metadata=self._requested_child_metadata(task),
                    subagent_id=subagent_id,
                    wait_for_slot=True,
                    task_created_checked=True,
                    prepared_llm_resolution=resolution,
                )
                started.append((subagent_id, task))
        except Exception as exc:  # noqa: BLE001
            # No await occurs during the publication loop, so none of the
            # created workers can start before this rollback runs. Cancel every
            # published task and close every prepared adapter as one failed
            # batch instead of leaving an invisible partial spawn behind.
            for subagent_id, _task in started:
                with suppress(Exception):
                    runtime.cancel_subagent_task(
                        subagent_id,
                        reason="batch_spawn_failed",
                    )
            for resolution in prepared_resolutions:
                try:
                    await _close_subagent_llm_resolution(resolution)
                except Exception:
                    logger.warning(
                        "Failed closing a rolled-back queued child LLM adapter",
                        exc_info=True,
                    )
            return ToolResult(
                content=f"Subagent batch could not be published: {exc}",
                is_error=True,
                status="failed",
                display_summary="Subagent batch spawn failed",
                result_kind="subagent",
            )
        await asyncio.sleep(0)
        lines = [
            f"Queued {len(started)} background subagents; up to four run concurrently.",
            "Their completions are reported through subagent events; use task_status to inspect one or task_stop to cancel it.",
        ]
        for index, (subagent_id, task) in enumerate(started, 1):
            lines.append(f"{index}. {subagent_id} ({task.get('agent_type', 'general-purpose')}): {task['description']}")
        return ToolResult(
            content="\n".join(lines),
            display_summary=f"{len(started)} subagents queued/running",
            result_kind="subagent",
            status="accepted",
            runtime_metadata={"accepted": True, "delegations": [self._delegation_record(runtime.get_subagent(child_id))
                for child_id, _ in started], "subtasks": [
                {"subagent_id": child_id, "child_status": runtime.get_subagent(child_id).status,
                 "child_started": runtime.get_subagent(child_id).execution_started_at > 0,
                 "record": runtime.get_subagent(child_id).public_dict()}
                for child_id, _ in started
            ]},
        )

    def _spawn_background_subtask(
        self,
        *,
        description: str,
        prompt: str,
        agent_type: str,
        context: ToolExecutionContext | None,
        subagent_metadata: dict[str, Any] | None = None,
        subagent_id: str | None = None,
        wait_for_slot: bool = False,
        resume_snapshot: dict[str, Any] | None = None,
        resume_workspace_root: Path | None = None,
        task_created_checked: bool = False,
        prepared_llm_resolution: _SubagentLLMResolution | None = None,
        start_acknowledged: asyncio.Future[str] | None = None,
    ) -> str:
        subagent_id = subagent_id or f"subagent-{uuid4().hex[:8]}"
        runtime = require_runtime_from_context(context)
        subagent_cancel_event = asyncio.Event()
        background_started = False
        parent_metadata = metadata_from_context(context)
        execution_agent_type = (subagent_metadata or {}).get("_legacy_role_alias") or agent_type
        captured_config = prepared_llm_resolution.config if prepared_llm_resolution is not None else (
            context.model_execution.config if context.model_execution is not None else self._schema_config)
        definitions = discover_agents(context.workspace_root, config=captured_config) if captured_config is not None else discover_agents(context.workspace_root)
        child_config = _subagent_metadata(self._apply_definition_execution_defaults(
            {"agent_type": execution_agent_type, "run_in_background": True, **(subagent_metadata or {})},
            context.workspace_root,
            definitions=definitions,
        ))
        if "cancel_with_parent" not in (subagent_metadata or {}) and "detach_from_parent" not in (subagent_metadata or {}):
            child_config["detach_from_parent"] = True
            child_config["cancel_with_parent"] = False
        raw_profile = (subagent_metadata or {}).get("_execution_profile")
        coordination = _child_coordination_options(context, captured_config,
            version=(subagent_metadata or {}).get("_source_spawn_version", ""))
        child_config["source_spawn_version"] = coordination["version"]
        if isinstance(raw_profile, AgentExecutionProfile):
            execution_profile = raw_profile
        elif isinstance(raw_profile, dict):
            execution_profile = AgentExecutionProfile.from_mapping(raw_profile)
        else:
            execution_profile = build_agent_execution_profile(
                team_mode=_is_team_subagent(child_config), background=True,
                agent_triggers_enabled=feature_enabled("agent_triggers"),
                multi_agent_v2=coordination["version"] == "v2",
                nested_delegation=coordination["nested_delegation"],
            )
        permission_provider = context.run_context.permission_context_provider
        child_permission = self._build_permission_context(
            agent_type, replace(context, permission=permission_provider()) if permission_provider else context,
            read_only=child_config["read_only"],
            extra_deny_rules=_custom_agent_deny_rules(execution_agent_type, self._resolve_tool_registry(context), context.workspace_root),
            team_mode=_is_team_subagent(child_config), background=True,
            plan_mode_required=child_config["plan_mode_required"], requested_mode=child_config["mode"],
            agent_triggers_enabled=feature_enabled("agent_triggers"), execution_profile=execution_profile,
        )
        pending_resume_config = {
            **child_config, "execution_profile": execution_profile.to_dict(),
            "session_toolset_policy": _persisted_session_toolset_policy(parent_metadata),
            "task_name": _normalize_child_task_name((subagent_metadata or {}).get("_task_name")),
            "fork_turns": _normalize_fork_turns((subagent_metadata or {}).get("_fork_turns", "none")),
            "legacy_role_alias": (subagent_metadata or {}).get("_legacy_role_alias"),
            **({"agent_input_messages": subagent_metadata["_agent_input_messages"]}
                if "_agent_input_messages" in (subagent_metadata or {}) else {}),
            "permission_context": {
                "mode": child_permission.mode, "approval_policy": child_permission.approval_policy,
                "tool_deny_rules": child_permission.tool_deny_rules,
                "filesystem_constraints": child_permission.filesystem_constraints,
                "session_overrides": {key: value.value for key, value in child_permission.session_overrides.items()},
                "sandbox_mode": child_permission.sandbox_mode,
                "allow_unsandboxed_commands": child_permission.allow_unsandboxed_commands,
                "sandbox_fail_if_unavailable": child_permission.sandbox_fail_if_unavailable,
                "sandbox_auto_allow_commands": child_permission.sandbox_auto_allow_commands,
                "sandbox_excluded_commands": list(child_permission.sandbox_excluded_commands),
            },
            "window_instance_id": str(parent_metadata.get("window_instance_id") or ""),
            "window_owner_id": str(parent_metadata.get("window_owner_id") or ""),
        }
        if prepared_llm_resolution is not None:
            agent_settings_snapshot = asdict(prepared_llm_resolution.config.agent)
            agent_settings_snapshot["stream_retryable_substrings"] = list(
                prepared_llm_resolution.config.agent.stream_retryable_substrings
            )
            pending_resume_config.update(
                provider=prepared_llm_resolution.provider, model=prepared_llm_resolution.model,
                reasoning_effort=prepared_llm_resolution.effort,
                reasoning_effort_explicit=bool(prepared_llm_resolution.effort_explicit),
                agent_settings=agent_settings_snapshot,
                token_budget=asdict(prepared_llm_resolution.config.token_budget),
                source_role_overrides=prepared_llm_resolution.role_overrides,
                source_role_name=prepared_llm_resolution.source_role_name,
                wake_on_agent_messages=bool(
                    getattr(prepared_llm_resolution.config, "feature_flags", None)
                    and prepared_llm_resolution.config.feature_flags.enabled("wake_on_agent_messages", False)
                ),
            )

        async def _run_background() -> ToolResult:
            nonlocal background_started
            background_started = True
            resolution_handed_off = False
            try:
                if wait_for_slot:
                    acquired = await runtime.acquire_subagent_slot(
                        subagent_id,
                    conversation_id=context.conversation_id,
                        cancel_event=subagent_cancel_event,
                    )
                    if not acquired:
                        return ToolResult(
                            content=f"Background subagent {subagent_id} was cancelled before it started.",
                            is_error=False,
                            status="cancelled",
                            display_summary=f"Subagent cancelled: {description[:60]}",
                            result_kind="subagent",
                        )
                resolution_handed_off = prepared_llm_resolution is not None
                return await self._run_single_subtask(
                    description=description,
                    prompt=prompt,
                    agent_type=agent_type,
                    context=context,
                    subagent_id=subagent_id,
                    cancel_event=subagent_cancel_event,
                    subagent_metadata=subagent_metadata,
                    background=True,
                    resume_snapshot=resume_snapshot,
                    resume_workspace_root=resume_workspace_root,
                    task_created_checked=task_created_checked,
                    prepared_llm_resolution=prepared_llm_resolution,
                    start_acknowledged=start_acknowledged,
                )
            finally:
                if prepared_llm_resolution is not None and not resolution_handed_off:
                    try:
                        await _close_subagent_llm_resolution(prepared_llm_resolution)
                    except Exception:
                        logger.warning(
                            "Failed closing queued child LLM adapter for %s",
                            prepared_llm_resolution.model,
                            exc_info=True,
                        )

        task = asyncio.create_task(_run_background())
        parent_run_id = coordination_agent_id(parent_metadata)
        canonical_task_name = _normalize_child_task_name(
            (subagent_metadata or {}).get("_task_name")
            if isinstance(subagent_metadata, dict)
            else ""
        )
        try:
            runtime.register_subagent_task(
                subagent_id,
                task,
                cancel_event=subagent_cancel_event,
                parent_run_id=parent_run_id,
                parent_tool_call_id=context.tool_call_id,
                owner_task_id=str(getattr(context, "task_id", "") or ""),
                session_id=str(getattr(context, "session_id", "") or ""),
                model=prepared_llm_resolution.model if prepared_llm_resolution is not None else "",
                provider=prepared_llm_resolution.provider if prepared_llm_resolution is not None else "",
                reasoning_effort=prepared_llm_resolution.effort if prepared_llm_resolution is not None else "",
                nickname_candidates=prepared_llm_resolution.nickname_candidates if prepared_llm_resolution is not None else DEFAULT_AGENT_NICKNAMES,
                agent_type=agent_type,
                prompt_summary=description,
                input_prompt=prompt,
                background=True,
                pending=True,
                canonical_task_name=canonical_task_name,
                agent_path_segment=canonical_task_name,
                cancel_with_parent=child_config["cancel_with_parent"],
                detach_from_parent=child_config["detach_from_parent"],
                read_only=child_config["read_only"], write_scope=child_config["write_scope"],
                resume_config=pending_resume_config, teammate_name=child_config["teammate_name"],
                team_name=child_config["team_name"], permission_mode=child_permission.mode,
                plan_mode_required=child_config["plan_mode_required"],
            )
            queued_record = runtime.get_subagent(subagent_id)
            queued_incarnation = {"agent_path": queued_record.agent_path, "mailbox_epoch": queued_record.mailbox_epoch}
            task_metadata = getattr(runtime, "_subagent_task_metadata", None)
            if isinstance(task_metadata, dict):
                task_metadata_entry = task_metadata.setdefault(subagent_id, {})
                task_metadata_entry.update(
                    {
                        key: value
                        for key, value in child_config.items()
                        if key in {
                            "team_mode",
                            "plan_mode_required",
                            "plan_slug",
                            "team_name",
                            "teammate_name",
                            "teammate_id",
                            "mode",
                            "cancel_with_parent",
                            "detach_from_parent",
                        }
                        and value not in ("", None)
                    }
                )
                raw_profile = (
                    (subagent_metadata or {}).get("_execution_profile")
                    if isinstance(subagent_metadata, dict)
                    else None
                )
                if isinstance(raw_profile, AgentExecutionProfile):
                    task_metadata_entry["execution_profile"] = raw_profile.to_dict()
                elif isinstance(raw_profile, dict):
                    task_metadata_entry["execution_profile"] = (
                        AgentExecutionProfile.from_mapping(raw_profile).to_dict()
                    )
                if canonical_task_name:
                    task_metadata_entry["task_name"] = canonical_task_name
        except BaseException:
            # create_task() does not run the coroutine until control returns to
            # the event loop. If publication fails, cancel the unpublished
            # worker immediately and remove any partial runtime registration;
            # the async caller still owns and closes the prepared adapter.
            task.cancel()
            try:
                runtime.release_subagent_task(subagent_id, expected_task=task)
            except Exception:
                logger.exception(
                    "Failed to release unpublished background subtask %s",
                    subagent_id,
                )
            try:
                runtime.release_subagent_slot(subagent_id)
            except Exception:
                logger.exception(
                    "Failed to release capacity slot for unpublished background subtask %s",
                    subagent_id,
                )
            raise

        def _release_background_task(done_task: asyncio.Task[ToolResult]) -> None:
            completed_result: ToolResult | None = None
            completed_error = ""
            try:
                completed_result = done_task.result()
            except asyncio.CancelledError:
                completed_error = "Background subagent was cancelled before it started."
            except Exception as exc:  # noqa: BLE001
                completed_error = f"Background subagent failed before it started: {exc}"
            pending_record = runtime.get_subagent(subagent_id) if runtime.owns_subagent_task(subagent_id, done_task) else None
            if pending_record is not None and pending_record.status == "pending" and runtime.accepts_subagent_incarnation(
                subagent_id, **queued_incarnation,
            ):
                pending_status = "cancelled" if done_task.cancelled() or getattr(completed_result, "status", "") == "cancelled" else "failed"
                pending_reason = str((runtime.get_subagent_task_metadata(subagent_id) or {}).get("cancel_reason") or "ended_before_start")
                pending_content = completed_error or str(getattr(completed_result, "content", "") or "Subagent ended before it started.")
                terminal = runtime.complete_pending_subagent(subagent_id,
                    status=pending_status, content=pending_content, reason=pending_reason)
                if terminal is not None and context.emit_event is not None:
                    terminal_record, pending_result = terminal
                    done_event = AgentEvent.subagent_done(subagent_id=subagent_id, summary=pending_content,
                        status=pending_status, termination_reason=pending_reason,
                        agent_path=pending_record.agent_path, mailbox_epoch=pending_record.mailbox_epoch)
                    done_event.data.update(record=terminal_record.public_dict(), result=pending_result.public_dict(),
                        parent_run_id=pending_record.parent_run_id, child_started=False,
                        parent_tool_call_id=pending_record.parent_tool_call_id, delegation=self._delegation_record(terminal_record))
                    parent_message_id = self._parent_transcript_message_id(context)
                    if parent_message_id:
                        done_event.data["parent_message_id"] = parent_message_id
                    delivery_task = asyncio.create_task(context.emit_event("subagent.done", done_event.data))
                    context.run_context.retain_lifecycle_task(delivery_task, label=f"pending child terminal {subagent_id}")
            if start_acknowledged is not None and not start_acknowledged.done():
                start_acknowledged.set_result(
                    completed_error
                    or str(
                        getattr(completed_result, "content", "")
                        or "Background subagent ended before claiming its runtime identity."
                    )
                )
            if not background_started and prepared_llm_resolution is not None and prepared_llm_resolution.owns_llm:
                async def close_unstarted_adapter() -> None:
                    try:
                        await _close_subagent_llm_resolution(prepared_llm_resolution)
                    finally:
                        if runtime.release_subagent_task(subagent_id, expected_task=cleanup_task):
                            runtime.release_subagent_slot(subagent_id)

                cleanup_task = asyncio.create_task(
                    close_unstarted_adapter(), name=f"subagent-prepared-cleanup:{subagent_id}"
                )
                runtime.transfer_subagent_task_owner(subagent_id, expected_task=done_task, owner_task=cleanup_task)
                context.run_context.retain_lifecycle_task(
                    cleanup_task, label=f"unstarted child adapter {subagent_id}", llm=prepared_llm_resolution.llm
                )
                return
            released = False
            try:
                released = runtime.release_subagent_task(subagent_id, expected_task=done_task)
            except Exception:
                logger.exception(
                    "Failed to release completed background subtask %s",
                    subagent_id,
                )
            try:
                if released:
                    runtime.release_subagent_slot(subagent_id)
            except Exception:
                logger.exception(
                    "Failed to release capacity slot for completed background subtask %s",
                    subagent_id,
                )
            if completed_error and not done_task.cancelled():
                # _run_single_subtask reports failures via subagent.done. The
                # callback only prevents an unhandled task exception warning.
                logger.debug(
                    "Background subtask %s completed with an error after reporting its failure",
                    subagent_id,
                    exc_info=True,
                )

        task.add_done_callback(_release_background_task)
        if prepared_llm_resolution is not None and not prepared_llm_resolution.owns_llm and context.run_context.retain_model is not None:
            context.run_context.retain_model(prepared_llm_resolution.llm, task)
        return subagent_id

    def bind_mailbox_resumer(
        self, subagent_id: str, context: ToolExecutionContext, *, new_session: bool = False,
    ) -> None:
        runtime = require_runtime_from_context(context)
        captured_context = replace(context, metadata=dict(context.metadata))

        async def resume(claims: list[MailboxMessageClaim]) -> None:
            record = runtime.get_subagent(subagent_id)
            resume_context = replace(captured_context, cancel_event=None) if record.detach_from_parent else captured_context
            lifecycle = [claim for claim in claims if is_structured_protocol_message(claim.message)]
            runtime.ack_swarm_message_claims(lifecycle)
            model_claims = [claim for claim in claims if claim not in lifecycle]
            messages = [claim.message for claim in model_claims]
            await self.resume_background_subtask(
                subagent_id=subagent_id,
                prompt="" if any(message.author_agent_path for message in messages)
                    else format_subagent_mailbox_injection(messages),
                context=resume_context, mailbox_claims=model_claims,
            )

        runtime.bind_subagent_mailbox_resumer(subagent_id, resume, new_session=new_session)

    async def resume_background_subtask(
        self,
        *,
        subagent_id: str,
        prompt: str,
        context: ToolExecutionContext | None,
        mailbox_claims: list[MailboxMessageClaim] | None = None,
    ) -> str:
        """Resume a stopped agent from its canonical context checkpoint."""

        runtime = require_runtime_from_context(context)
        await runtime.wait_for_subagent_execution(subagent_id)
        record = runtime.get_subagent(subagent_id)
        if record is not None and record.status == "running":
            raise RuntimeError(f"Subagent {subagent_id} is already running.")
        if record is None:
            load_persisted = getattr(runtime, "load_persisted_subagent", None)
            record = load_persisted(subagent_id) if callable(load_persisted) else None
        if record is None:
            raise RuntimeError(
                f"Subagent {subagent_id} has no durable runtime record to resume."
            )
        runtime.validate_subagent_task_registration(subagent_id, parent_run_id=record.parent_run_id)
        record = runtime.upgrade_legacy_worktree_owner(subagent_id)

        from backend.agent.checkpoint import load_latest_run_checkpoint

        conversation_id = str(
            getattr(context, "conversation_id", "") if context is not None else ""
        ).strip()
        checkpoint = load_latest_run_checkpoint(
            subagent_id,
            base_dir=runtime.state_root,
            conversation_id=conversation_id or None,
        )
        if checkpoint is None or not isinstance(checkpoint.context_snapshot, dict):
            raise RuntimeError(
                f"Subagent {subagent_id} has no canonical context checkpoint to resume."
            )
        resume_snapshot = dict(checkpoint.context_snapshot)
        if not resume_snapshot:
            raise RuntimeError(
                f"Subagent {subagent_id} has an empty context checkpoint."
            )

        previous_config: dict[str, Any] = dict(record.resume_config)
        continuation_resource = next((item for item in record.cleanup_resources
            if item["resource_kind"] == "worktree" and item["state"] == "continuation"), None)
        if continuation_resource is not None:
            continuation = continuation_resource["metadata"]["continuation"]
            if continuation["agent_path"] != record.agent_path or continuation["mailbox_epoch"] != record.mailbox_epoch + 1:
                raise RuntimeError("Saved worktree continuation does not belong to the next agent incarnation")
        runtime_config = runtime.get_subagent_task_metadata(subagent_id) or {}
        previous_config.update(runtime_config)

        agent_type = record.agent_type
        legacy_role_alias = previous_config.get("legacy_role_alias")
        if "source_role_name" not in previous_config and agent_type in {"default", "explorer", "worker"}:
            legacy_name = f"legacy:{agent_type}"
            if get_custom_agent(legacy_name, context.workspace_root) is not None:
                legacy_role_alias = legacy_name
        prompt_summary = record.prompt_summary or f"Resume {agent_type}"

        resume_workspace_root: Path | None = None
        released_worktree = any(item["resource_kind"] == "worktree" and item["state"] == "released"
            and item["resource_id"] == previous_config.get("worktree_path") for item in record.cleanup_resources)
        if str(previous_config.get("isolation") or "") == "worktree" and not released_worktree:
            raw_worktree = str(previous_config.get("worktree_path") or "").strip()
            current_root = Path(context.workspace_root).resolve() if context and context.workspace_root else None
            if not raw_worktree or current_root is None:
                raise RuntimeError(
                    f"Subagent {subagent_id} used worktree isolation, but its worktree is unavailable."
                )
            candidate = Path(raw_worktree).resolve()
            from backend.agent.worktree import find_git_root

            owner_root = find_git_root(current_root)
            if owner_root is None:
                raise RuntimeError("Cannot resolve the resumed worktree's repository owner")
            from backend.services.worktree_settings_service import is_managed_worktree_path
            if not is_managed_worktree_path(candidate, owner_root):
                raise RuntimeError(
                    f"Subagent {subagent_id} has an invalid persisted worktree path."
                )
            if not candidate.is_dir():
                raise RuntimeError(
                    f"Subagent {subagent_id}'s persisted worktree no longer exists."
                )
            resume_workspace_root = candidate

        raw_persisted_cwd = str(previous_config.get("cwd") or "").strip()
        if raw_persisted_cwd:
            current_root = (
                Path(context.workspace_root).resolve()
                if context and context.workspace_root
                else None
            )
            candidate = Path(raw_persisted_cwd).expanduser().resolve()
            if current_root is None:
                raise RuntimeError(
                    f"Subagent {subagent_id} used a cwd override without an active workspace."
                )
            try:
                candidate.relative_to(current_root)
            except ValueError as exc:
                raise RuntimeError(
                    f"Subagent {subagent_id} has an invalid persisted cwd."
                ) from exc
            if not candidate.is_dir():
                raise RuntimeError(
                    f"Subagent {subagent_id}'s persisted cwd no longer exists."
                )

        persisted_effort = str(
            previous_config.get("reasoning_effort")
            or previous_config.get("effort")
            or ""
        ).strip()
        persisted_effort_explicit = previous_config.get("reasoning_effort_explicit") is True
        restored_effort_metadata: dict[str, Any] = {}
        if (
            previous_config.get("model")
            and persisted_effort
            and persisted_effort.lower() != "inherit"
        ):
            # An inherited level is a hint, even if the parent requested a
            # non-default level that the resolved child adapter cannot use.
            # Keep the previous interpretation for records predating the flag.
            legacy_override = (
                "reasoning_effort_explicit" not in previous_config and persisted_effort.lower() != "off"
            )
            if persisted_effort_explicit or legacy_override:
                restored_effort_metadata["reasoning_effort"] = persisted_effort
            else:
                restored_effort_metadata["_inherited_reasoning_effort"] = persisted_effort

        subagent_metadata = {
            "read_only": bool(
                record.read_only
            ),
            "write_scope": list(
                record.write_scope
            ),
            "cancel_with_parent": bool(
                record.cancel_with_parent
            ),
            "detach_from_parent": bool(
                record.detach_from_parent
            ),
            "team_mode": bool(previous_config.get("team_mode")),
            "plan_mode_required": bool(previous_config.get("plan_mode_required")),
            "plan_slug": str(previous_config.get("plan_slug") or ""),
            "team_name": str(previous_config.get("team_name") or ""),
            "teammate_name": record.teammate_name,
            "mode": record.permission_mode,
            "cwd": str(previous_config.get("cwd") or ""),
            **(
                {"isolation": "worktree"}
                if str(previous_config.get("isolation") or "") == "worktree"
                else {}
            ),
            **(
                {
                    "provider": str(previous_config.get("provider") or ""),
                    "model": str(previous_config["model"]),
                }
                if previous_config.get("model")
                else {}
            ),
            **restored_effort_metadata,
        }
        if previous_config.get("session_toolset_policy") is not None:
            try:
                subagent_metadata[SESSION_TOOLSET_POLICY_METADATA_KEY] = (
                    restore_toolset_policy(
                        previous_config["session_toolset_policy"],
                        label="persisted child session tool capability policy",
                    )
                )
            except ValueError as exc:
                raise RuntimeError(
                    f"Subagent {subagent_id} has an invalid persisted tool capability policy."
                ) from exc
        persisted_profile = previous_config.get("execution_profile")
        if isinstance(persisted_profile, dict):
            # Internal-only key: model-authored Task arguments are normalized
            # through ``_subagent_metadata`` and cannot set execution
            # capabilities.  Durable resume must nevertheless restore the
            # original profile so a hierarchical child does not silently lose
            # delegation capabilities after recovery.
            subagent_metadata["_execution_profile"] = (
                execution_profile_for_background_resume(
                    AgentExecutionProfile.from_mapping(persisted_profile)
                )
            )
        persisted_task_name = str(previous_config.get("task_name") or "").strip()
        if legacy_role_alias:
            subagent_metadata["_legacy_role_alias"] = legacy_role_alias
        if "source_role_name" in previous_config:
            subagent_metadata["_resume_source_role"] = True
            subagent_metadata["_resumed_role_name"] = previous_config["source_role_name"]
            subagent_metadata["_source_role_requested"] = False
        if "source_spawn_version" in previous_config:
            subagent_metadata["_source_spawn_version"] = previous_config["source_spawn_version"]
        if persisted_task_name:
            subagent_metadata["_task_name"] = persisted_task_name
        if mailbox_claims:
            subagent_metadata["_resume_mailbox_claims"] = mailbox_claims
            if any(claim.message.author_agent_path for claim in mailbox_claims):
                subagent_metadata["_agent_input_messages"] = mailbox_agent_input_messages([
                    claim.message for claim in mailbox_claims])
        if continuation_resource is not None:
            subagent_metadata["_resume_worktree_continuation"] = continuation_resource
        if resume_workspace_root is not None:
            subagent_metadata["_resume_worktree_branch"] = previous_config["worktree_branch"]
        captured_config = (
            context.model_execution.config
            if context is not None and context.model_execution is not None
            else self._schema_config
        )
        coordination = (
            source_agent_options(
                captured_config,
                model=context.model_execution.model,
                definition=context.model_execution.model_info,
                version=getattr(context.run_context, "multi_agent_version", None),
            )
            if context is not None and context.model_execution is not None
            else source_agent_options(captured_config)
            if captured_config is not None
            else None
        )
        if coordination is not None:
            if not coordination["enabled"]:
                raise RuntimeError("Multi-agent tools are disabled by the current configuration")
            if coordination["max_children"] == 0:
                raise RuntimeError("The configured agent thread limit leaves no child execution slots")
            runtime.configure_subagent_limit(
                context.conversation_id if context is not None else "",
                coordination["max_children"],
                source_v2=coordination["version"] == "v2",
            )
        llm_resolution = await self._prepare_subagent_llm_resolution(
            context=context,
            agent_type=agent_type,
            subagent_metadata=subagent_metadata,
        )
        acquired = await runtime.acquire_subagent_slot(
            subagent_id,
                    conversation_id=context.conversation_id,
            cancel_event=context.cancel_event if context is not None else None,
        )
        if not acquired:
            with suppress(Exception):
                await _close_subagent_llm_resolution(llm_resolution)
            raise RuntimeError(f"Subagent {subagent_id} resume was cancelled before it started.")
        spawned = False
        start_acknowledged = asyncio.get_running_loop().create_future()
        try:
            self._spawn_background_subtask(
                description=prompt_summary,
                prompt=prompt,
                agent_type=agent_type,
                context=context,
                subagent_metadata=subagent_metadata,
                subagent_id=subagent_id,
                wait_for_slot=False,
                resume_snapshot=resume_snapshot,
                resume_workspace_root=resume_workspace_root,
                task_created_checked=True,
                prepared_llm_resolution=llm_resolution,
                start_acknowledged=start_acknowledged,
            )
            spawned = True
            # Do not infer startup from one event-loop yield.  The explicit
            # handshake is completed only after ``start_subagent`` has claimed
            # the next mailbox epoch, so the caller can never observe a stale
            # incarnation immediately after a successful resume.
            start_error = await start_acknowledged
            if start_error:
                raise RuntimeError(start_error)
        except BaseException:
            if not spawned:
                runtime.release_subagent_slot(subagent_id)
                with suppress(Exception):
                    await _close_subagent_llm_resolution(llm_resolution)
            raise
        return subagent_id

    async def _prepare_subagent_llm_resolution(
        self,
        *,
        context: ToolExecutionContext | None,
        agent_type: str,
        subagent_metadata: dict[str, Any] | None,
    ) -> _SubagentLLMResolution:
        """Build the canonical child config before the child is published."""

        self._apply_definition_execution_defaults(
            {"agent_type": agent_type, **(subagent_metadata or {})},
            context.workspace_root if context is not None else None,
        )
        parent_metadata = self._metadata_from_context(context)
        run_context = context.run_context if context is not None else None
        inherited_llm = (
            (context.model_execution.llm if context is not None and context.model_execution is not None else None)
            or (context.llm if context is not None else None)
            or self._resolve_llm()
        )
        requested = _subagent_metadata(subagent_metadata)
        return await _resolve_subagent_llm(
            inherited_llm,
            parent_metadata=parent_metadata,
            run_context=run_context,
            model_execution=context.model_execution if context is not None else None,
            agent_type=(subagent_metadata or {}).get("_legacy_role_alias") or agent_type,
            model_override=str(requested.get("model") or ""),
            provider_override=str(requested.get("provider") or ""),
            effort_override=str(requested.get("effort") or ""),
            inherited_effort_fallback=str((subagent_metadata or {}).get("_inherited_reasoning_effort") or ""),
            workspace_root=context.workspace_root if context is not None else None,
            build_adapter=True,
            fork_turns=_normalize_fork_turns((subagent_metadata or {}).get("_fork_turns", "none")),
            role_requested=(subagent_metadata or {}).get("_source_role_requested", True),
            resume_source_role=(subagent_metadata or {}).get("_resume_source_role", False),
            resumed_role_name=(subagent_metadata or {}).get("_resumed_role_name"),
            multi_agent_version=(subagent_metadata or {}).get("_source_spawn_version", ""),
        )

    async def _run_single_subtask(
        self,
        *,
        description: str,
        prompt: str,
        agent_type: str,
        context: ToolExecutionContext | None,
        subtask_index: int | None = None,
        total_subtasks: int | None = None,
        subagent_id: str | None = None,
        cancel_event: asyncio.Event | None = None,
        subagent_metadata: dict[str, Any] | None = None,
        background: bool = False,
        resume_snapshot: dict[str, Any] | None = None,
        resume_workspace_root: Path | None = None,
        task_created_checked: bool = False,
        prepared_llm_resolution: _SubagentLLMResolution | None = None,
        start_acknowledged: asyncio.Future[str] | None = None,
    ) -> ToolResult:
        llm_resolution = prepared_llm_resolution
        try:
            if llm_resolution is None:
                llm_resolution = await self._prepare_subagent_llm_resolution(
                    context=context,
                    agent_type=agent_type,
                    subagent_metadata=subagent_metadata,
                )
        except ValueError as exc:
            return ToolResult(
                content=str(exc),
                is_error=True,
                status="blocked",
                display_summary="Invalid subagent model configuration",
                result_kind="subagent",
            )
        except Exception as exc:  # noqa: BLE001
            return ToolResult(
                content=f"Subagent LLM initialization failed: {exc}",
                is_error=True,
                status="failed",
                display_summary="Subagent LLM initialization failed",
                result_kind="subagent",
            )

        assert llm_resolution is not None
        effective_subagent_id = subagent_id or f"subagent-{uuid4().hex[:8]}"
        loop = asyncio.get_running_loop()
        retirement = _SubagentExecutionRetirement(loop.create_future(), loop.create_future())
        parent_metadata = self._metadata_from_context(context)
        rollout_budget = parent_metadata.get("_rollout_budget")
        reservation_id = effective_subagent_id
        reserved_quota = 0
        if isinstance(rollout_budget, RolloutBudget) and rollout_budget.token_limit > 0:
            child_settings = (
                llm_resolution.config.agent
                if isinstance(getattr(llm_resolution.config, "agent", None), AgentSettings)
                else self._resolve_agent_settings()
            )
            requested_quota = max(0, int(child_settings.max_turn_tokens or 0))
            reserved_quota = rollout_budget.reserve(
                reservation_id,
                requested_quota,
            )
            if reserved_quota <= 0:
                if llm_resolution.owns_llm:
                    with suppress(Exception):
                        await _close_subagent_llm_resolution(llm_resolution)
                return ToolResult(
                    content=(
                        "Subagent was not started because the root rollout token "
                        "budget has no unreserved capacity."
                    ),
                    is_error=True,
                    status="blocked",
                    display_summary="Root rollout budget exhausted",
                    result_kind="subagent",
                )
            if requested_quota <= 0 or reserved_quota < requested_quota:
                bounded_settings = replace(
                    child_settings,
                    max_turn_tokens=reserved_quota,
                )
                llm_resolution = replace(
                    llm_resolution,
                    config=replace(
                        llm_resolution.config,
                        agent=bounded_settings,
                    ),
                )
        try:
            return await self._run_single_subtask_impl(
                description=description,
                prompt=prompt,
                agent_type=agent_type,
                context=context,
                subtask_index=subtask_index,
                total_subtasks=total_subtasks,
                subagent_id=effective_subagent_id,
                cancel_event=cancel_event,
                subagent_metadata=subagent_metadata,
                background=background,
                resume_snapshot=resume_snapshot,
                resume_workspace_root=resume_workspace_root,
                task_created_checked=task_created_checked,
                llm_resolution=llm_resolution,
                start_acknowledged=start_acknowledged,
                rollout_reservation_id=(reservation_id if reserved_quota > 0 else ""),
                retirement=retirement,
            )
        finally:
            if reserved_quota > 0:
                rollout_budget.release_reservation(reservation_id)
            try:
                if llm_resolution.owns_llm and not retirement.session_retained:
                    await _close_subagent_llm_resolution(llm_resolution)
            except BaseException as exc:
                retirement.cleanup_error = exc
                raise
            finally:
                cleanup_error = retirement.cleanup_error or retirement.worktree_cleanup_error
                if cleanup_error is not None:
                    retirement.finished.set_exception(cleanup_error)
                    # The future is also the next-turn ownership barrier.
                    # Retrieve the exception even when no follow-up is queued.
                    retirement.finished.exception()
                else:
                    retirement.finished.set_result(None)
                if retirement.registered_foreground_worker:
                    require_runtime_from_context(context).release_subagent_task(
                        effective_subagent_id, expected_task=asyncio.current_task())

    async def _run_single_subtask_impl(
        self,
        *,
        description: str,
        prompt: str,
        agent_type: str,
        context: ToolExecutionContext | None,
        subtask_index: int | None = None,
        total_subtasks: int | None = None,
        subagent_id: str | None = None,
        cancel_event: asyncio.Event | None = None,
        subagent_metadata: dict[str, Any] | None = None,
        background: bool = False,
        resume_snapshot: dict[str, Any] | None = None,
        resume_workspace_root: Path | None = None,
        task_created_checked: bool = False,
        llm_resolution: _SubagentLLMResolution,
        start_acknowledged: asyncio.Future[str] | None = None,
        rollout_reservation_id: str = "",
        retirement: _SubagentExecutionRetirement,
    ) -> ToolResult:
        """Run one isolated subagent loop with progress reporting.

        Returns a structured ``ToolResult`` that includes the subagent summary,
        duration, iteration count, and tool-call statistics.
        """
        llm = llm_resolution.llm
        tool_registry = self._resolve_tool_registry(context)
        permission_checker = (
            context.permission_checker
            if context is not None and context.permission_checker is not None
            else self._resolve_permission_checker()
        )

        subagent_id = subagent_id or f"subagent-{uuid4().hex[:8]}"
        parent_id = context.task_id if context and context.task_id else context.session_id if context else ""
        emit_event = context.emit_event if context else None
        runtime = require_runtime_from_context(context)
        parent_metadata = self._metadata_from_context(context)
        parent_run_context = context.run_context

        def _live_parent_context() -> ToolExecutionContext:
            provider = parent_run_context.permission_context_provider
            return replace(context, permission=provider()) if provider is not None else context

        execution_agent_type = (subagent_metadata or {}).get("_legacy_role_alias") or agent_type
        subagent_config = _subagent_metadata(self._apply_definition_execution_defaults(
            {"agent_type": execution_agent_type, "run_in_background": background, **(subagent_metadata or {})},
            context.workspace_root,
            definitions=discover_agents(context.workspace_root, config=llm_resolution.config),
        ))
        restored_session_policy = (
            (subagent_metadata or {}).get(SESSION_TOOLSET_POLICY_METADATA_KEY)
            if isinstance(subagent_metadata, dict)
            else None
        )
        if restored_session_policy is not None:
            try:
                restored_session_policy = restore_toolset_policy(
                    restored_session_policy,
                    label="child session tool capability policy",
                )
            except ValueError as exc:
                raise RuntimeError(
                    "child session tool capability policy is invalid"
                ) from exc
        child_task_name = _normalize_child_task_name(
            (subagent_metadata or {}).get("_task_name")
            if isinstance(subagent_metadata, dict)
            else ""
        )
        fork_turns = _normalize_fork_turns(
            (subagent_metadata or {}).get("_fork_turns", "none")
            if isinstance(subagent_metadata, dict)
            else "none"
        )
        fork_snapshot = (
            None
            if resume_snapshot
            else _fork_snapshot_for_child(parent_metadata, fork_turns, parent_builder=context.run_context.context_builder)
        )
        # Journal and UI events carry the actual resolved child config, not the
        # request spelling. Resume can therefore recreate the same durable
        # child even if the parent's active model later changes.
        subagent_config["provider"] = llm_resolution.provider
        subagent_config["model"] = llm_resolution.model
        subagent_config["effort"] = llm_resolution.effort
        subagent_config["source_role_overrides"] = llm_resolution.role_overrides
        subagent_config["source_role_name"] = llm_resolution.source_role_name
        subagent_config["legacy_role_alias"] = (subagent_metadata or {}).get("_legacy_role_alias")
        coordination = _child_coordination_options(context,
            context.model_execution.config if context.model_execution is not None else llm_resolution.config,
            version=(subagent_metadata or {}).get("_source_spawn_version", "") or getattr(llm_resolution, "spawn_version", ""))
        subagent_config["source_spawn_version"] = coordination["version"]
        subagent_config["team_mode"] = team_mode = _is_team_subagent(subagent_config)
        raw_execution_profile = (
            (subagent_metadata or {}).get("_execution_profile")
            if isinstance(subagent_metadata, dict)
            else None
        )
        if isinstance(raw_execution_profile, AgentExecutionProfile):
            execution_profile = raw_execution_profile
        elif isinstance(raw_execution_profile, dict):
            execution_profile = AgentExecutionProfile.from_mapping(
                raw_execution_profile
            )
        else:
            execution_profile = build_agent_execution_profile(
                team_mode=team_mode,
                background=background,
                agent_triggers_enabled=feature_enabled("agent_triggers"),
                multi_agent_v2=subagent_config["source_spawn_version"] == "v2",
                nested_delegation=coordination["nested_delegation"],
            )
        if execution_profile.team_mode != team_mode:
            raise ValueError(
                "child execution profile role does not match teammate ownership metadata"
            )
        if background and execution_profile.delivery not in {"background", "persistent"}:
            raise ValueError(
                "background child requires a background or persistent execution profile"
            )
        if not background and execution_profile.delivery != "foreground":
            raise ValueError(
                "foreground child requires a foreground execution profile"
            )
        subagent_config["execution_profile"] = execution_profile.to_dict()
        parent_session_policy = _persisted_session_toolset_policy(parent_metadata)
        if restored_session_policy is not None:
            parent_session_policy = restored_session_policy.to_mapping()
        if parent_session_policy is not None:
            subagent_config["session_toolset_policy"] = parent_session_policy
        if child_task_name:
            subagent_config["task_name"] = child_task_name
        if fork_turns != "none":
            subagent_config["fork_turns"] = fork_turns
        # A child owns its cancellation signal. Reusing the parent's event lets a
        # child deadline cancel the parent and every sibling sharing that context.
        subagent_cancel_event = cancel_event or asyncio.Event()
        parent_run_id = coordination_agent_id(parent_metadata)

        # TaskCreated is a gate, not an audit-only notification. Run it before
        # allocating the child runtime/worktree so a veto cannot
        # leave a half-created task behind.  Background callers perform this
        # gate before queueing; foreground callers do it here.
        if not task_created_checked:
            task_created_hook_result = await _run_task_created_hook(
                parent_run_context.hook_manager,
                task_id=subagent_id,
                subject=description,
                description=prompt,
                teammate_name=agent_type,
            )
            task_created_blocked, task_created_message = _hook_veto(task_created_hook_result)
            if task_created_blocked:
                return ToolResult(
                    content=task_created_message,
                    is_error=True,
                    status="blocked",
                    display_summary="Task creation blocked by hook",
                    result_kind="subagent",
                )
        sub_settings = (
            llm_resolution.config.agent
            if isinstance(getattr(llm_resolution.config, "agent", None), AgentSettings)
            else self._resolve_agent_settings()
        )
        sub_budget = (
            llm_resolution.config.token_budget
            if isinstance(getattr(llm_resolution.config, "token_budget", None), TokenBudget)
            else self._resolve_token_budget()
        )
        sub_state = AgentState(
            user_message=prompt,
            max_iterations=sub_settings.max_iterations,
        )
        custom_deny_rules = _custom_agent_deny_rules(execution_agent_type, tool_registry, context.workspace_root)
        effective_role_config = llm_resolution.config.config_layer_stack.effective_config() if llm_resolution.config.config_layer_stack is not None else {}
        custom_deny_rules.extend(role_tool_denials({"features": llm_resolution.config.feature_flags.flags}, tool_registry))
        sub_context = self._build_permission_context(
            agent_type, _live_parent_context(), read_only=subagent_config["read_only"],
            extra_deny_rules=custom_deny_rules, team_mode=team_mode, background=background,
            plan_mode_required=bool(subagent_config.get("plan_mode_required")),
            requested_mode=str(subagent_config.get("mode") or ""),
            agent_triggers_enabled=feature_enabled("agent_triggers"), execution_profile=execution_profile,
        )

        try:
            # Explicit background work is detached by default. Explicit flags
            # always win.
            cancel_with_parent = subagent_config.get("cancel_with_parent")
            detach_from_parent = subagent_config.get("detach_from_parent")
            if (
                background
                and "cancel_with_parent" not in (subagent_metadata or {})
                and "detach_from_parent" not in (subagent_metadata or {})
            ):
                detach_from_parent = True
                cancel_with_parent = False
            subagent_record = runtime.start_subagent(
                subagent_id=subagent_id,
                parent_run_id=parent_run_id,
                parent_tool_call_id=context.tool_call_id,
                agent_type=agent_type,
                prompt_summary=description,
                input_prompt=prompt,
                background=background,
                task_id=child_task_name,
                session_id=str(getattr(context, "session_id", "") or ""),
                model=llm_resolution.model,
                provider=llm_resolution.provider,
                reasoning_effort=llm_resolution.effort,
                nickname_candidates=llm_resolution.nickname_candidates,
                objective=description,
                cancel_with_parent=cancel_with_parent,
                detach_from_parent=detach_from_parent,
                read_only=subagent_config["read_only"],
                write_scope=subagent_config["write_scope"],
                resume_config={
                    **({"worktree_branch": subagent_metadata["_resume_worktree_branch"]}
                       if resume_workspace_root is not None else {}),
                    "execution_started_at": 0,
                    "read_only": bool(subagent_config.get("read_only")),
                    "write_scope": list(subagent_config.get("write_scope") or []),
                    "cancel_with_parent": bool(cancel_with_parent),
                    "detach_from_parent": bool(detach_from_parent),
                    "isolation": str(subagent_config.get("isolation") or ""),
                    "cwd": str(subagent_config.get("cwd") or ""),
                    "provider": str(subagent_config.get("provider") or ""),
                    "model": str(subagent_config.get("model") or ""),
                    "reasoning_effort": str(subagent_config.get("effort") or ""),
                    "reasoning_effort_explicit": bool(llm_resolution.effort_explicit),
                    "team_mode": bool(subagent_config.get("team_mode")),
                    "plan_mode_required": bool(
                        subagent_config.get("plan_mode_required")
                    ),
                    "plan_slug": str(subagent_config.get("plan_slug") or ""),
                    "team_name": str(subagent_config.get("team_name") or ""),
                    "teammate_name": str(
                        subagent_config.get("teammate_name") or ""
                    ),
                    "mode": str(subagent_config.get("mode") or ""),
                    "execution_profile": execution_profile.to_dict(),
                    "session_toolset_policy": parent_session_policy,
                    "task_name": child_task_name,
                    "fork_turns": fork_turns,
                    "source_role_overrides": llm_resolution.role_overrides,
                    "source_role_name": llm_resolution.source_role_name,
                    "source_spawn_version": subagent_config["source_spawn_version"],
                    "legacy_role_alias": subagent_config["legacy_role_alias"],
                    **({"agent_input_messages": subagent_metadata["_agent_input_messages"]}
                        if "_agent_input_messages" in (subagent_metadata or {}) else {}),
                },
                teammate_name=str(subagent_config.get("teammate_name") or ""),
                team_name=str(subagent_config.get("team_name") or ""),
                permission_mode=sub_context.mode,
                plan_mode_required=bool(subagent_config.get("plan_mode_required")),
                agent_path_segment=child_task_name,
            ) if runtime is not None else None
        except RuntimeError as exc:
            return ToolResult(
                content=str(exc),
                is_error=True,
                status="blocked",
                display_summary="Subagent capacity reached",
                result_kind="subagent",
            )

        subagent_fence = {
            "agent_path": str(getattr(subagent_record, "agent_path", "") or ""),
            "mailbox_epoch": int(getattr(subagent_record, "mailbox_epoch", 0) or 0),
        }
        if not background and not runtime.has_live_subagent_task(subagent_id):
            runtime.register_subagent_task(subagent_id, asyncio.current_task(),
                cancel_event=subagent_cancel_event, parent_run_id=parent_run_id,
                parent_tool_call_id=context.tool_call_id, owner_task_id=context.task_id,
                session_id=context.session_id, model=llm_resolution.model, provider=llm_resolution.provider,
                reasoning_effort=llm_resolution.effort, agent_type=agent_type,
                prompt_summary=description, input_prompt=prompt, canonical_task_name=child_task_name)
            retirement.registered_foreground_worker = True
        runtime.register_subagent_execution(subagent_id, retirement.finished, retirement.started)
        self.bind_mailbox_resumer(subagent_id, context)
        mailbox_claims = (subagent_metadata or {}).get("_resume_mailbox_claims")
        pending_resume_mailbox_claims: list[Any] = (
            list(mailbox_claims)
            if isinstance(mailbox_claims, list) and mailbox_claims
            else []
        )
        if mailbox_claims:
            sub_state.prompt_context["delivered_swarm_message_claims"] = mailbox_claims
        execution_metadata = {
            "model": llm_resolution.model,
            "provider": llm_resolution.provider,
            "reasoning_effort": llm_resolution.effort,
        }
        child_run_context: RunContext | None = None
        child_agent_session: AgentSession | None = runtime.subagent_session(subagent_id)
        resumed_resident_session = child_agent_session is not None
        journal_events: list[dict[str, Any]] = []
        journal: ExecutionJournal | None = None
        cached_transcript_seq = -1
        cached_transcript_messages: list[dict[str, Any]] = []
        emitted_transcript_seq = 0
        transcript_projection_state: dict[str, dict[str, str]] = {}

        def _record_journal_events(*events: Any) -> None:
            for event in events:
                if event is None:
                    continue
                to_dict = getattr(event, "to_dict", None)
                payload = to_dict() if callable(to_dict) else event
                if isinstance(payload, dict):
                    journal_events.append(dict(payload))

        def _current_transcript_snapshot() -> dict[str, Any] | None:
            nonlocal cached_transcript_seq, cached_transcript_messages
            source_events = journal_events
            if journal is not None:
                source_events = [event.to_dict() for event in journal.read_events()]
                journal_events[:] = source_events
            if not source_events:
                return None
            try:
                seq = max(int(event.get("seq") or 0) for event in source_events)
            except (TypeError, ValueError):
                seq = len(source_events)
            if seq != cached_transcript_seq:
                from backend.services.subagent_service import build_subagent_transcript_messages

                cached_transcript_messages = build_subagent_transcript_messages(
                    {"events": source_events},
                )
                cached_transcript_seq = seq
            # Event delivery may enqueue this payload while the child continues
            # to append journal entries. Hand transport its own list object so a
            # later cache refresh can never mutate an already-emitted snapshot.
            return {"seq": seq, "messages": list(cached_transcript_messages)}

        def _accepts_current_incarnation(*, require_running: bool = True) -> bool:
            if runtime is None:
                return True
            return runtime.accepts_subagent_incarnation(
                subagent_id,
                require_running=require_running,
                **subagent_fence,
            )

        async def _emit_incarnation_event(
            event_type: str,
            data: dict[str, Any],
            *,
            require_running: bool = True,
            transcript_snapshot: dict[str, Any] | None = None,
            include_transcript: bool = True,
            retained_code_fact: bool = False,
        ) -> bool:
            nonlocal emitted_transcript_seq, execution_metadata
            current_incarnation = _accepts_current_incarnation(require_running=require_running)
            if not current_incarnation and not retained_code_fact:
                return False
            if child_run_context is not None and current_incarnation and not retained_code_fact:
                step_model = child_run_context.active_model_execution or child_run_context.model_execution
                current_execution = {
                    "model": step_model.model, "provider": step_model.provider,
                    "reasoning_effort": step_model.thinking_level,
                }
                if current_execution != execution_metadata:
                    execution_metadata = current_execution
                    if runtime is not None:
                        runtime.update_subagent_lifecycle(subagent_id, **subagent_fence, **execution_metadata)
            if runtime is not None and current_incarnation and not retained_code_fact and event_type == "subagent.progress" and data.get("activity_kind") in {
                "provider", "tool", "tool_result", "status", "failure",
            }:
                runtime.update_subagent_lifecycle(
                    subagent_id, **subagent_fence,
                    current_activity=data.get("current_activity"),
                    current_tool=data.get("tool_name"),
                    waiting_on=data.get("waiting_on"),
                    iteration=data.get("iteration"),
                    last_progress_at=data.get("last_progress_at"),
                )
            if emit_event is None:
                return False
            # Progress/done constructors provide a generic lifecycle envelope;
            # this producer owns the actual coordination parent for the child.
            payload = {**data, **subagent_fence, **execution_metadata, "parent_run_id": parent_run_id}
            if retained_code_fact:
                payload.update({key: data[key] for key in ("model", "provider", "reasoning_effort")})
            payload["parent_tool_call_id"] = context.tool_call_id
            chronology = runtime.get_subagent(subagent_id)
            payload["recency_at"] = max(chronology.recency_at or chronology.accepted_at,
                                        chronology.execution_started_at, chronology.last_assistant_message_at or 0)
            if chronology.last_assistant_message_at is not None:
                payload["last_assistant_message_at"] = chronology.last_assistant_message_at
            parent_message_id = self._parent_transcript_message_id(context)
            if parent_message_id:
                payload["parent_message_id"] = parent_message_id
            if event_type in {"subagent.start", "subagent.done"}:
                lifecycle_record = runtime.get_subagent(subagent_id)
                payload["delegation"] = self._delegation_record(lifecycle_record)
                payload.update(
                    display_name=lifecycle_record.display_name,
                    accepted_at=lifecycle_record.accepted_at,
                    started_at=lifecycle_record.execution_started_at,
                    completed_at=lifecycle_record.completed_at,
                )
            if transcript_snapshot is None and include_transcript and (emitted_transcript_seq == 0 or event_type == "subagent.done"):
                transcript_snapshot = _current_transcript_snapshot()
            if transcript_snapshot is not None:
                transcript_seq = int(transcript_snapshot.get("seq") or 0)
                if transcript_seq > emitted_transcript_seq or event_type == "subagent.done":
                    payload["transcript_snapshot"] = transcript_snapshot
                    emitted_transcript_seq = max(emitted_transcript_seq, transcript_seq)
                    if journal is not None:
                        from backend.services.subagent_service import seed_subagent_projection_state

                        seed_subagent_projection_state(
                            [event.to_dict() for event in journal.read_events()],
                            transcript_projection_state,
                        )
            elif include_transcript and journal is not None:
                tail = journal.read_events_since(emitted_transcript_seq)
                if tail:
                    from backend.services.subagent_service import project_subagent_transcript_events
                    transcript_seq = tail[-1].seq
                    payload["transcript_delta"] = {
                        "kind": "events", "base_seq": emitted_transcript_seq, "seq": transcript_seq,
                        "events": project_subagent_transcript_events(
                            [event.to_dict() for event in tail],
                            stream_state=transcript_projection_state,
                        ),
                    }
                    emitted_transcript_seq = transcript_seq
            await emit_event(event_type, payload)
            return True

        agent_worktree = child_agent_session.worktree if child_agent_session is not None else None
        worktree_acquisition_unpublished = False
        parent_prompt_cache_safe_params = parent_metadata.get("prompt_cache_safe_params")
        current_turn_metadata: dict[str, Any] = {}
        summary_parts: list[str] = []
        start_time = time.perf_counter()
        last_tool_name = ""
        observed_runtime_events: set[tuple[Any, ...]] = set()
        current_provider_span_id = ""
        terminal_status = "completed"
        terminal_reason = ""
        terminal_usage: dict[str, Any] = {}
        terminal_provider_raw: dict[str, Any] = {}
        last_error = ""
        cumulative_iterations = 0
        cumulative_tool_calls = 0
        cumulative_usage = UsageInfo(cost_usd=0.0)

        async def _cleanup_worktree() -> str:
            admission_error: BaseException | None = None
            try:
                runtime.close_subagent_mailbox(subagent_id, **subagent_fence)
            except BaseException as exc:
                admission_error = exc
            try:
                if admission_error is None and retirement.session_retained and (
                    resumed_resident_session or retirement.started.done() and not retirement.started.cancelled()
                ):
                    return ""
                if retirement.session_retained:
                    await runtime.close_subagent_session(subagent_id, reason="startup_not_admitted")
                    return ""
                return await _cleanup_owned_resources()
            finally:
                if admission_error is not None:
                    retirement.cleanup_error = admission_error
                    raise admission_error

        async def _cleanup_owned_resources() -> str:
            """Retire owned services even when mailbox ownership was lost."""
            nonlocal agent_worktree
            if child_agent_session is not None:
                manager = child_agent_session.command_manager(subagent_id)
                command_owner = str(getattr(context, "conversation_id", "") or subagent_id)
                commands = [manager.get_status(item["command_id"], conversation_id=command_owner)
                    for item in manager.list_commands(include_completed=True, conversation_id=command_owner)]
                try:
                    await child_agent_session.aclose()
                    pending = {task for task in child_agent_session.lifecycle_cleanup_tasks if not task.done()}
                    if pending:
                        await asyncio.wait(pending)
                    for command in commands:
                        if journal is not None:
                            journal.append_cleanup({
                                "resource_kind": "background_command", "resource_id": command.command_id,
                                "reason": "child_session_closed", "status": command.status,
                                "completed": not command.cleanup_pending, "pending": int(command.cleanup_pending),
                                "pid": command.pid, "cleanup_reason": command.cleanup_reason,
                            })
                    if any(command.cleanup_pending for command in commands):
                        raise RuntimeError("Subagent commands still own resources after session shutdown")
                except BaseException as exc:
                    retirement.cleanup_error = exc
                    raise
                retirement.cleanup_error = None
            return await _cleanup_worktree_resource()

        async def _cleanup_worktree_resource(*, discard_mail: bool = False, closing_thread: bool = False) -> str:
            nonlocal agent_worktree
            if agent_worktree is None:
                return ""
            from backend.agent.worktree import cleanup_agent_worktree, has_worktree_changes

            info = agent_worktree
            record = runtime.get_subagent(subagent_id) or runtime.load_persisted_subagent(subagent_id)
            resource_fence = {"agent_path": record.agent_path, "mailbox_epoch": record.mailbox_epoch}
            try:
                if runtime.begin_subagent_worktree_retirement(
                    subagent_id, resource_id=str(info.worktree_path), discard_mail=discard_mail, **resource_fence,
                    acquired_metadata=({"git_root": str(info.git_root), "branch": info.branch,
                        "worktree_branch": info.temporary_branch,
                        "head_commit": info.head_commit} if worktree_acquisition_unpublished else None),
                ):
                    agent_worktree = None
                    if child_agent_session is not None:
                        child_agent_session.worktree = None
                    return ""
            except BaseException as exc:
                retirement.worktree_cleanup_error = exc
                raise

            from backend.workspace.local_environment_lifecycle import context_environment_runner, context_git_metadata_runner
            loop = asyncio.get_running_loop()
            environment_runner = context_environment_runner(context, loop)
            environment_git_metadata = context_git_metadata_runner(context, loop, workspace_root=info.git_root)
            def cleanup() -> tuple[bool, str, bool]:
                had_changes = has_worktree_changes(info)
                kept, kept_path = cleanup_agent_worktree(info, environment_runner=environment_runner,
                    environment_git_metadata=environment_git_metadata)
                return kept, kept_path, had_changes

            try:
                try:
                    kept, kept_path, had_changes = await to_thread_cancel_safe(
                        runtime.cleanup_subagent_worktree_resource, subagent_id,
                        resource_id=str(info.worktree_path), cleanup=cleanup, **resource_fence,
                    )
                except SubagentResourceOwnershipError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    retirement.worktree_cleanup_error = exc
                    runtime._mark_subagent_cleanup(subagent_id, reason="worktree_cleanup_failed")
                    logger.warning("Worktree cleanup failed for %s: %s", subagent_id, exc)
                    if discard_mail or closing_thread:
                        raise
                    return f"Worktree left at {info.worktree_path} (branch {info.branch}); cleanup failed."
                if kept and not had_changes:
                    retirement.worktree_cleanup_error = RuntimeError(
                        f"Clean worktree cleanup did not release {info.worktree_path}"
                    )
                    runtime._mark_subagent_cleanup(subagent_id, reason="worktree_cleanup_failed")
                    if discard_mail or closing_thread:
                        raise retirement.worktree_cleanup_error
                if runtime is not None and (not kept or had_changes):
                    runtime.settle_subagent_cleanup_resource(
                        subagent_id, resource_kind="worktree", resource_id=str(info.worktree_path),
                        state="retained" if kept else "released",
                        receipt="retained_user_changes" if kept else "removed_clean_worktree",
                    )
                    agent_worktree = None
                    if child_agent_session is not None:
                        child_agent_session.worktree = None
                if kept:
                    return (
                        f"The subagent worked in an isolated git worktree with changes kept at: "
                        f"{kept_path} (branch {info.branch})."
                    )
                return ""
            except BaseException as exc:
                retirement.worktree_cleanup_error = exc
                raise

        def _current_prompt_cache_fork_diagnostic() -> dict[str, Any]:
            existing = current_turn_metadata.get("prompt_cache_fork")
            if isinstance(existing, dict) and existing:
                return dict(existing)
            return _subagent_prompt_cache_fork_diagnostic(
                parent_prompt_cache_safe_params,
                current_turn_metadata.get("prompt_cache_safe_params"),
            )

        def _terminal_result_payload(
            *,
            status: str,
            content: str,
            error: str = "",
            reason: str = "",
        ) -> dict[str, Any]:
            """Match the durable SubagentResultRecord shape for every transport."""
            return project_public_subagent_result({
                "subagent_id": subagent_id,
                "status": status,
                "content": content,
                "error": error,
                "duration_ms": elapsed_ms,
                "iterations": cumulative_iterations,
                "tool_call_count": cumulative_tool_calls,
                "terminal_reason": reason or status,
                "input_tokens": int(terminal_usage.get("input_tokens") or 0),
                "output_tokens": int(terminal_usage.get("output_tokens") or 0),
                "total_tokens": (
                    int(terminal_usage.get("input_tokens") or 0)
                    + int(terminal_usage.get("output_tokens") or 0)
                ),
                "usage": terminal_usage,
            })

        try:
            child_agent_session = await runtime.acquire_subagent_session(subagent_id, lambda: AgentSession(
                llm=llm, tool_registry=tool_registry, artifact_store=self._artifact_store,
                permission_checker=permission_checker, agent_settings=sub_settings, token_budget=sub_budget,
            ), conversation_id=context.conversation_id)
            retirement.session = child_agent_session
            previous_close = child_agent_session.close_model
            if previous_close is not None and child_agent_session.llm is not llm:
                pending = (child_agent_session.code_store.pending_tasks(llm=child_agent_session.llm)
                    | child_agent_session.async_compaction.pending_tasks(llm=child_agent_session.llm))
                if pending:
                    async def retire_model(tasks=tuple(pending), close=previous_close):
                        await asyncio.gather(*tasks, return_exceptions=True)
                        await close()
                    retired = asyncio.create_task(retire_model(), name=f"subagent-model-retirement:{subagent_id}")
                    child_agent_session.model_retirement_tasks.add(retired)
                    def model_retired(task, session=child_agent_session):
                        if not task.cancelled() and task.exception() is None:
                            session.model_retirement_tasks.discard(task)
                    retired.add_done_callback(model_retired)
                else:
                    await previous_close()
            child_agent_session.llm = llm
            child_agent_session.close_model = (lambda: _close_subagent_llm_resolution(llm_resolution)) if llm_resolution.owns_llm else None
            child_agent_session.close_thread_resources = lambda: _cleanup_worktree_resource(closing_thread=True)
            retirement.session_retained = True
            if team_mode and runtime is not None:
                if resume_snapshot:
                    teams = runtime.list_swarm_teams(
                        conversation_id=context.conversation_id,
                        team_name=str(subagent_config.get("team_name") or ""),
                        limit=1,
                    )
                    team = teams[0] if teams else None
                else:
                    team = runtime.add_swarm_team_member(
                        conversation_id=str(getattr(context, "conversation_id", "") or ""),
                        team_name=str(subagent_config.get("team_name") or ""),
                        member={
                            "id": subagent_id,
                            "role": str(subagent_config.get("teammate_name") or ""),
                            "agent_type": agent_type,
                            "description": description,
                        },
                    )
                if team is None:
                    raise RuntimeError(
                        f'Team "{subagent_config.get("team_name")}" no longer exists.'
                    )
                runtime_metadata = getattr(runtime, "_subagent_task_metadata", None)
                if isinstance(runtime_metadata, dict):
                    metadata_entry = runtime_metadata.setdefault(subagent_id, {})
                    metadata_entry.update(
                        {
                            "team_mode": True,
                            "plan_mode_required": bool(
                                subagent_config.get("plan_mode_required")
                            ),
                            "plan_slug": str(subagent_config.get("plan_slug") or ""),
                            "team_name": str(subagent_config.get("team_name") or ""),
                            "teammate_name": str(subagent_config.get("teammate_name") or ""),
                            "teammate_id": subagent_id,
                            "mode": str(subagent_config.get("mode") or "confirm"),
                        }
                    )

            if start_acknowledged is not None and not start_acknowledged.done():
                # The resume request owns this incarnation. Execution is a
                # separate milestone published after its preflight succeeds.
                start_acknowledged.set_result("")

            if team_mode and not str(subagent_config.get("plan_slug") or ""):
                from backend.agent.plans import bind_plan_owner, plan_slug_from_snapshot

                repository = parent_run_context.conversation_repository
                if repository is not None and context is not None:
                    parent_record = repository.get_conversation(context.conversation_id)
                    parent_snapshot = dict(
                        getattr(parent_record, "context_snapshot", {}) or {}
                    )
                    slug = plan_slug_from_snapshot(parent_snapshot)
                    if not slug:
                        slug, _plan_path = bind_plan_owner(
                            repository,
                            context.conversation_id,
                            context.workspace_root,
                        )
                    subagent_config["plan_slug"] = str(slug or "")
                    runtime_metadata = getattr(runtime, "_subagent_task_metadata", None)
                    if isinstance(runtime_metadata, dict):
                        runtime_metadata.setdefault(subagent_id, {})["plan_slug"] = str(
                            slug or ""
                        )
            # Worktree isolation
            # Created after the capacity check so a blocked delegation never leaves
            # a stray worktree behind. Isolation is fail-closed: a caller that asks
            # for a worktree must never silently run in the shared workspace.
            parent_workspace_root = (
                Path(context.workspace_root)
                if context is not None and context.workspace_root
                else Path.cwd()
            )
            if child_agent_session.worktree is not None:
                resume_workspace_root = child_agent_session.worktree.worktree_path
            if resume_workspace_root is not None:
                from backend.agent.worktree import resume_agent_worktree

                continuation_resource = (subagent_metadata or {}).get("_resume_worktree_continuation")
                continuation_metadata = continuation_resource["metadata"] if continuation_resource is not None else None
                agent_worktree = await asyncio.to_thread(
                    resume_agent_worktree,
                    resume_workspace_root,
                    expected_repo_root=parent_workspace_root,
                    expected_subagent_id=subagent_id,
                    expected_worktree_branch=(continuation_metadata["worktree_branch"] if continuation_metadata is not None
                        else subagent_record.resume_config["worktree_branch"]),
                    expected_head_commit=(continuation_metadata["head_commit"] if continuation_metadata is not None
                        else str(subagent_record.resume_config.get("worktree_head_commit") or "")),
                )
                if agent_worktree is None:
                    raise RuntimeError("The saved worktree could not be adopted by its subagent owner")
                runtime.register_subagent_cleanup_resource(
                    subagent_id,
                    resource_kind="worktree",
                    resource_id=str(agent_worktree.worktree_path),
                    metadata={"git_root": str(agent_worktree.git_root), "branch": agent_worktree.branch,
                        "worktree_branch": agent_worktree.temporary_branch, "head_commit": agent_worktree.head_commit},
                )
            explicit_child_workspace = None
            raw_child_cwd = str(subagent_config.get("cwd") or "").strip()
            if raw_child_cwd:
                explicit_child_workspace = Path(raw_child_cwd).resolve()
            if subagent_config.get("isolation") == "worktree" and resume_workspace_root is None and agent_worktree is None:
                from backend.agent.worktree import (
                    cleanup_stale_worktrees,
                    create_agent_worktree,
                )

                # First delegation per git root sweeps orphaned worktrees left by a
                # killed process (clean ones removed, changed ones kept). Best-effort.
                await to_thread_cancel_safe(cleanup_stale_worktrees, parent_workspace_root)

                wt_kwargs: dict[str, Any] = {}
                try:
                    wt_params = inspect.signature(create_agent_worktree).parameters
                    if "detached" in wt_params:
                        wt_kwargs["detached"] = True
                    if "codex_layout" in wt_params:
                        wt_kwargs["codex_layout"] = True
                    if "owner_thread_id" in wt_params:
                        wt_kwargs["owner_thread_id"] = str(
                            getattr(context, "conversation_id", "") or subagent_id
                        )
                except (TypeError, ValueError):
                    wt_kwargs = {}
                worktree_creation = asyncio.create_task(asyncio.to_thread(
                    create_agent_worktree, subagent_id, parent_workspace_root, **wt_kwargs
                ))
                try:
                    await asyncio.shield(worktree_creation)
                finally:
                    agent_worktree, worktree_reason = await worktree_creation
                    if agent_worktree is not None:
                        worktree_acquisition_unpublished = True
                        if not runtime.register_subagent_cleanup_resource(
                            subagent_id, resource_kind="worktree", resource_id=str(agent_worktree.worktree_path),
                            metadata={"git_root": str(agent_worktree.git_root), "branch": agent_worktree.branch,
                                "worktree_branch": agent_worktree.temporary_branch,
                                "head_commit": agent_worktree.head_commit},
                        ):
                            raise RuntimeError(
                                "Worktree ownership could not be persisted; the subagent was not started."
                            )
                        worktree_acquisition_unpublished = False
                if agent_worktree is None:
                    logger.warning(
                        "Worktree isolation failed for %s: %s", subagent_id, worktree_reason
                    )
                    raise RuntimeError(f"Worktree isolation failed: {worktree_reason}")
                from backend.workspace.local_environment_lifecycle import run_context_worktree_environment
                await run_context_worktree_environment(parent_workspace_root, agent_worktree.worktree_path, "setup", context)
            child_agent_session.worktree = agent_worktree

            if runtime is not None and subagent_record is not None:
                durable_resume_config = dict(subagent_record.resume_config)
                durable_resume_config.update(
                    {
                        "cancel_with_parent": bool(subagent_record.cancel_with_parent),
                        "detach_from_parent": bool(subagent_record.detach_from_parent),
                        "plan_slug": str(subagent_config.get("plan_slug") or ""),
                        "worktree_head_commit": agent_worktree.head_commit if agent_worktree is not None else "",
                        "worktree_branch": agent_worktree.temporary_branch if agent_worktree is not None else "",
                        "worktree_path": str(
                            resume_workspace_root
                            or (
                                agent_worktree.worktree_path
                                if agent_worktree is not None
                                else ""
                            )
                        ),
                    }
                )
                updated_record = runtime.update_subagent_resume_config(
                    subagent_id,
                    durable_resume_config,
                    **subagent_fence,
                )
                if updated_record is None:
                    raise RuntimeError(
                        "Subagent resume configuration could not be persisted."
                    )
                subagent_record = updated_record

            source_agent_role = llm_resolution.source_role_name is not None or execution_agent_type in {"default", "explorer", "worker"}
            agent_input_messages = (subagent_metadata or {}).get("_agent_input_messages")
            delegated_prompt = prompt if source_agent_role or agent_input_messages else self._build_subagent_prompt(
                execution_agent_type,
                prompt,
                workspace_root=(
                    explicit_child_workspace
                    or (context.workspace_root if context is not None else None)
                ),
            )
            effective_user_prompt = prompt if resume_snapshot else delegated_prompt
            if team_mode and not resume_snapshot:
                effective_user_prompt = _format_teammate_message(
                    "team-lead",
                    delegated_prompt,
                    summary=description,
                )
            journal_user_metadata: dict[str, Any] = {}
            if runtime is not None:
                try:
                    opened_journal = runtime.execution_journal(subagent_id)
                    journal_events[:] = [event.to_dict() for event in opened_journal.read_events()]
                    journal = opened_journal
                    journal_user_metadata = {
                            "provider_content": effective_user_prompt,
                            "description": description,
                            "agent_type": agent_type,
                            "background": background,
                            "cancel_with_parent": bool(
                                getattr(subagent_record, "cancel_with_parent", True)
                                if subagent_record is not None
                                else subagent_config.get("cancel_with_parent", True)
                            ),
                            "detach_from_parent": bool(
                                getattr(subagent_record, "detach_from_parent", False)
                                if subagent_record is not None
                                else subagent_config.get("detach_from_parent", False)
                            ),
                            "read_only": bool(subagent_config.get("read_only")),
                            "write_scope": list(subagent_config.get("write_scope") or []),
                            "isolation": str(subagent_config.get("isolation") or ""),
                            "cwd": str(subagent_config.get("cwd") or ""),
                            "provider": str(subagent_config.get("provider") or ""),
                            "model": str(subagent_config.get("model") or ""),
                            "reasoning_effort": str(subagent_config.get("effort") or ""),
                            "team_mode": bool(subagent_config.get("team_mode")),
                            "plan_mode_required": bool(
                                subagent_config.get("plan_mode_required")
                            ),
                            "mode": str(subagent_config.get("mode") or ""),
                            "execution_profile": execution_profile.to_dict(),
                            "task_name": child_task_name,
                            "fork_turns": fork_turns,
                            "source_role_overrides": llm_resolution.role_overrides,
                            "source_role_name": llm_resolution.source_role_name,
                            "source_spawn_version": subagent_config["source_spawn_version"],
                            **({"agent_nickname": str(getattr(subagent_record, "nickname", "") or "").strip()}
                               if str(getattr(subagent_record, "nickname", "") or "").strip() else {}),
                            "legacy_role_alias": subagent_config["legacy_role_alias"],
                            "team_name": str(subagent_config.get("team_name") or ""),
                            "teammate_name": str(
                                subagent_config.get("teammate_name") or ""
                            ),
                            "plan_slug": str(subagent_config.get("plan_slug") or ""),
                            "parent_run_id": parent_run_id,
                            "conversation_id": str(
                                getattr(context, "conversation_id", "") or ""
                            ),
                            "session_id": str(
                                getattr(context, "session_id", "") or ""
                            ),
                            "worktree_path": str(
                                resume_workspace_root
                                or (agent_worktree.worktree_path if agent_worktree is not None else "")
                            ),
                            "worktree_branch": str(
                                agent_worktree.temporary_branch if agent_worktree is not None else ""
                            ),
                    }
                except Exception as journal_exc:
                    raise RuntimeError(
                        f"Subagent journal could not be opened for {subagent_id}; "
                        "the child provider loop was not started."
                    ) from journal_exc

            lifecycle_owner = _SubagentLifecycleOwner(
                subagent_id=subagent_id,
                agent_type=agent_type,
                runtime=runtime,
                hook_manager=parent_run_context.hook_manager,
                team_mode=team_mode,
                teammate_name=str(subagent_config.get("teammate_name") or ""),
                team_name=str(subagent_config.get("team_name") or ""),
                conversation_id=str(getattr(context, "conversation_id", "") or ""),
                subject=description,
            )
            sub_state.user_message = effective_user_prompt
            if agent_input_messages:
                sub_state.prompt_context["agent_input_messages"] = agent_input_messages
            # The prompt/runtime surface is derived from the execution profile;
            # ordinary children remain non-delegating while hierarchical profiles
            # may opt into child delegation.
            lifecycle_owner.bind_turn_state(sub_state)
            # Preserve the delegated role in the prompt context. Without this,
            # explore/plan children fall back to the parent's build-mode guidance
            # even though their permission profile is read-only.
            if is_legacy_read_only_role(agent_type, context.workspace_root, config=llm_resolution.config):
                sub_state.prompt_context["agent_mode"] = agent_type

            sub_state.workspace_context = parent_run_context.workspace_context
            if context is not None:
                sub_state.conversation_id = context.conversation_id
                sub_state.checkpoint_manager = context.checkpoint_manager
            effective_child_workspace = (
                resume_workspace_root
                or (agent_worktree.worktree_path if agent_worktree is not None else None)
                or explicit_child_workspace
                or context.workspace_root
            )
            tool_registry = tool_registry.fork()
            dynamic_tool_names = tuple(
                name
                for name in list(tool_registry.list_tools())
                if tool_registry.get_tool_owner(name) == "app_server_dynamic"
            )
            inherit_dynamic_tools = bool(
                subagent_config.get("source_spawn_version") == "v2"
                and getattr(llm_resolution.config, "feature_flags", None) is not None
                and llm_resolution.config.feature_flags.enabled("multi_agent_v2_dynamic_tools", False)
            )
            if not inherit_dynamic_tools:
                for dyn_name in dynamic_tool_names:
                    tool_registry.unregister(dyn_name)
                inherited_dynamic_tools: tuple[str, ...] = ()
            else:
                inherited_dynamic_tools = dynamic_tool_names
            child_task_tool = get_task_tool_delegate(tool_registry)
            if isinstance(child_task_tool, TaskTool):
                parent_task_tool = child_task_tool
                child_task_tool = copy(child_task_tool)
                child_task_tool._schema_workspace_root = effective_child_workspace
                child_task_tool._schema_config = llm_resolution.config
                child_task_tool._llm_provider = llm_resolution.llm
                child_task_tool._tool_registry_provider = tool_registry
                child_task_tool._permission_checker_provider = PermissionChecker(llm_resolution.config.permissions, effective_child_workspace)
                child_task_tool._agent_settings_provider = llm_resolution.config.agent
                child_task_tool._token_budget_provider = llm_resolution.config.token_budget
                tool_registry._task_tool_delegate = child_task_tool
                if "task" in tool_registry.list_tools():
                    tool_registry.register(
                        child_task_tool, replace=True, owner=tool_registry.get_tool_owner("task"),
                    )
                for spawn_name in ("spawn_agent", "multi_agent_v1__spawn_agent"):
                    spawn_tool = tool_registry.get_tool(spawn_name)
                    if getattr(spawn_tool, "task_tool", None) is parent_task_tool:
                        child_spawn = copy(spawn_tool)
                        child_spawn.task_tool = child_task_tool
                        tool_registry.register(child_spawn, replace=True, owner=tool_registry.get_tool_owner(spawn_name))
            inherited_subagent_metadata = sanitize_subagent_runtime_metadata(parent_metadata)
            # Child tools may execute in an isolated worktree, but their transcript
            # is projected through the parent conversation. Keep the parent
            # conversation's workspace as the artifact owner so a later raw/read
            # request can satisfy the same composite owner scope.
            artifact_owner_workspace = artifact_owner_workspace_root(context)
            resolved_agent_nickname = str(getattr(subagent_record, "nickname", "") or "").strip()
            resolved_spawn_version = str(
                subagent_config.get("source_spawn_version")
                or getattr(llm_resolution, "spawn_version", "")
                or ""
            ).strip()
            resolved_source_role = str(getattr(llm_resolution, "source_role_name", "") or "").strip()
            subagent_metadata_payload = {
                **inherited_subagent_metadata,
                "parent_run_id": parent_run_id,
                "agent_role": f"subagent:{agent_type}",
                "agent_mode": "subagent",
                **({"agent_nickname": resolved_agent_nickname} if resolved_agent_nickname else {}),
                **({"source_role_name": resolved_source_role} if resolved_source_role else {}),
                **({"source_spawn_version": resolved_spawn_version, "multi_agent_version": resolved_spawn_version}
                   if resolved_spawn_version else {}),
                "query_source": "background" if background else "subagent",
                "run_id": subagent_id,
                "agent_id": subagent_id,
                "agent_type": agent_type,
                "_subagent_hook_start_source": "resume" if resume_snapshot else "fork" if fork_turns != "none" else "startup",
                "artifact_owner_workspace_root": artifact_owner_workspace,
                **subagent_fence,
                "cancel_event": subagent_cancel_event,
                "retain_completed_checkpoint": True,
                "_journal_user_message": prompt,
                "_journal_user_metadata": journal_user_metadata,
                "_agent_execution_profile": execution_profile,
                "task_name": child_task_name,
                "fork_turns": fork_turns,
                **({"_inherited_dynamic_tools": inherited_dynamic_tools} if inherited_dynamic_tools else {}),
                **_narrowed_subagent_scope_metadata(
                    inherited_subagent_metadata,
                    _nonempty_subagent_metadata(subagent_config),
                    workspace_root=parent_workspace_root,
                    child_workspace_root=effective_child_workspace,
                    isolated=agent_worktree is not None or resume_workspace_root is not None,
                ),
            }
            subagent_metadata_payload["window_instance_id"] = str(parent_metadata.get("window_instance_id") or "")
            subagent_metadata_payload["window_owner_id"] = str(parent_metadata.get("window_owner_id") or "")
            child_session_policy = restored_session_policy
            if child_session_policy is None and parent_session_policy is not None:
                child_session_policy = restore_toolset_policy(
                    parent_session_policy,
                    label="parent session tool capability policy",
                )
            if child_session_policy is not None:
                subagent_metadata_payload[SESSION_TOOLSET_POLICY_METADATA_KEY] = (
                    child_session_policy
                )
            if rollout_reservation_id:
                subagent_metadata_payload["_rollout_reservation_id"] = (
                    rollout_reservation_id
                )
            if team_mode:
                from backend.agent.plans import (
                    bind_plan_owner,
                    get_plan_file_path,
                    merge_plan_constraints,
                    plan_slug_from_snapshot,
                )

                teammate_plan_path: Path | None = None
                parent_snapshot = {}
                repository = parent_run_context.conversation_repository
                if repository is not None and context is not None:
                    parent_record = repository.get_conversation(context.conversation_id)
                    parent_snapshot = dict(getattr(parent_record, "context_snapshot", {}) or {})
                slug = str(subagent_config.get("plan_slug") or "") or plan_slug_from_snapshot(parent_snapshot)
                if not slug and repository is not None and context is not None:
                    slug, _main_plan_path = bind_plan_owner(
                        repository,
                        context.conversation_id,
                        context.workspace_root,
                    )
                if slug:
                    subagent_config["plan_slug"] = slug
                    subagent_metadata_payload["plan_slug"] = slug
                    runtime_metadata = getattr(runtime, "_subagent_task_metadata", None)
                    if isinstance(runtime_metadata, dict):
                        runtime_metadata.setdefault(subagent_id, {})["plan_slug"] = slug
                    teammate_plan_path = get_plan_file_path(
                        slug,
                        effective_child_workspace or (context.workspace_root if context else None),
                        agent_id=subagent_id,
                    )
                    sub_context = replace(
                        sub_context,
                        filesystem_constraints=merge_plan_constraints(
                            sub_context.filesystem_constraints,
                            teammate_plan_path,
                        ),
                    )

                async def _set_teammate_permission_mode(
                    mode: str,
                    *,
                    source: str = "teammate.plan",
                ) -> None:
                    nonlocal sub_context
                    _ = source
                    # Reject an unsupported mode instead of silently weakening
                    # it to "default"; the parent ceiling is applied downstream.
                    target_mode = normalize_permission_mode_token(mode)
                    rebuilt = transition_subagent_permission_mode(
                        agent_type,
                        _live_parent_context(),
                        sub_context,
                        target_mode,
                        read_only=bool(subagent_config.get("read_only")),
                        extra_deny_rules=custom_deny_rules,
                        plan_mode_required=bool(subagent_config.get("plan_mode_required")),
                        agent_triggers_enabled=feature_enabled("agent_triggers"),
                        execution_profile=execution_profile,
                    )
                    if teammate_plan_path is not None:
                        rebuilt = replace(
                            rebuilt,
                            filesystem_constraints=merge_plan_constraints(
                                rebuilt.filesystem_constraints,
                                teammate_plan_path,
                            ),
                        )
                    sub_context = rebuilt
                    runtime.update_subagent_lifecycle(
                        subagent_id,
                        permission_mode=rebuilt.mode,
                        agent_path=str(subagent_fence.get("agent_path") or ""),
                        mailbox_epoch=int(subagent_fence.get("mailbox_epoch") or 0),
                    )

                def _teammate_permission_context_provider() -> PermissionContext:
                    parent = _live_parent_context()
                    # Reapply the actual live parent snapshot to every role.
                    # A retained child mode cannot widen a newly narrowed parent.
                    refreshed = transition_subagent_permission_mode(
                        agent_type, parent, sub_context, sub_context.mode,
                        read_only=bool(subagent_config.get("read_only")),
                        extra_deny_rules=custom_deny_rules,
                        plan_mode_required=bool(subagent_config.get("plan_mode_required")),
                        agent_triggers_enabled=feature_enabled("agent_triggers"),
                        execution_profile=execution_profile,
                    )
                    return replace(
                        refreshed, pre_plan_mode=sub_context.pre_plan_mode,
                        filesystem_constraints=merge_plan_constraints(
                            refreshed.filesystem_constraints, teammate_plan_path,
                        ),
                    )

                async def _request_teammate_plan_approval(
                    *,
                    plan: str,
                    plan_file_path: str,
                ) -> dict[str, Any]:
                    request_id = f"plan_approval:{subagent_id}:{uuid4().hex[:12]}"
                    content = json.dumps(
                        {
                            "type": "plan_approval_request",
                            "from": str(
                                subagent_config.get("teammate_name") or subagent_id
                            ),
                            "timestamp": datetime.now(UTC).isoformat(),
                            "plan_file_path": plan_file_path,
                            "plan_content": plan,
                            "request_id": request_id,
                        },
                        ensure_ascii=False,
                    )
                    recipient_epoch = None
                    try:
                        runtime.send_swarm_message(
                            sender_id=subagent_id,
                            recipient_id="parent",
                            content=content,
                            conversation_id=str(getattr(context, "conversation_id", "") or ""),
                            team_name=str(subagent_config.get("team_name") or ""),
                            sender_mailbox_epoch=int(subagent_fence.get("mailbox_epoch") or 0),
                            recipient_mailbox_epoch=recipient_epoch,
                        )
                    except ValueError as exc:
                        return {"queued": False, "feedback": str(exc)}

                    runtime.update_subagent_lifecycle(
                        subagent_id,
                        awaiting_plan_approval=True,
                        active_plan_request_id=request_id,
                        is_idle=False,
                        current_activity="awaiting_plan_approval",
                        agent_path=str(subagent_fence.get("agent_path") or ""),
                        mailbox_epoch=int(subagent_fence.get("mailbox_epoch") or 0),
                    )
                    subagent_metadata_payload["active_plan_request_id"] = request_id
                    subagent_metadata_payload["awaiting_plan_approval"] = True
                    return {
                        "queued": True,
                        "awaiting_leader_approval": True,
                        "request_id": request_id,
                    }

            if background:
                request_metadata = subagent_metadata_payload.get("llm_request_metadata")
                if not isinstance(request_metadata, dict):
                    request_metadata = {}
                subagent_metadata_payload["llm_request_metadata"] = {
                    **request_metadata,
                    "prompt_cache_skip_write": True,
                }
            rollout_budget = parent_metadata.get("_rollout_budget")
            if rollout_budget is not None:
                subagent_metadata_payload["_rollout_budget"] = rollout_budget
            if effective_child_workspace is not None:
                # The child's toolchain follows AgentLoopSessionContext.workspace_root
                # (loop.py builds tool_ctx.workspace_root and metadata["cwd"] from it),
                # so pointing both at the worktree moves every filesystem/shell tool
                # and the path-escape boundary into the isolated copy.
                subagent_metadata_payload["cwd"] = str(effective_child_workspace)
                subagent_metadata_payload.pop("workspace_context", None)
                sub_state.workspace_context = None
            if isinstance(parent_prompt_cache_safe_params, dict):
                subagent_metadata_payload["parent_prompt_cache_safe_params"] = dict(
                    parent_prompt_cache_safe_params
                )

            parent_builder = getattr(parent_run_context, "context_builder", None)
            inherited_user_instructions = (
                parent_builder.export_inherited_user_instructions()
                if parent_builder is not None and hasattr(parent_builder, "export_inherited_user_instructions")
                else None
            )
            sub_context_builder = self._build_subagent_context_builder(
                context=context,
                token_budget=sub_budget,
                agent_settings=sub_settings,
                llm=llm,
                workspace_root=effective_child_workspace,
                developer_instructions=effective_role_config.get("developer_instructions"),
                include_skill_instructions=effective_role_config.get("skills", {}).get("include_instructions", True),
                personality=effective_role_config.get("personality"),
                skill_manager=parent_run_context.skill_manager,
                skill_config=effective_role_config.get("skills", {}),
                role_features=llm_resolution.config.feature_flags.flags,
                source_agent_role=source_agent_role,
                inherited_user_instructions=inherited_user_instructions,
            )
            if resume_snapshot:
                sub_context_builder.load_snapshot(resume_snapshot)
            elif fork_snapshot is not None:
                sub_context_builder.load_snapshot(fork_snapshot)

            parent_approval_handler = context.approval_handler if context is not None else None
            can_forward_approval = (
                callable(parent_approval_handler)
                and emit_event is not None
            )
            approval_ready: dict[str, asyncio.Event] = {}
            pending_approval_ids: set[str] = set()

            def _parent_turn_deadline() -> float | None:
                """Absolute monotonic deadline of the parent turn, if it has one."""
                raw = getattr(context, "deadline_monotonic", None)
                return None if raw is None else float(raw)

            def _parent_deadline_wait() -> asyncio.Task[None] | None:
                """Task that completes when the parent turn runs out of time."""
                deadline = _parent_turn_deadline()
                if deadline is None:
                    return None
                return asyncio.create_task(
                    asyncio.sleep(max(0.0, deadline - time.monotonic()))
                )

            def _parent_deadline_rejection() -> dict[str, str]:
                return {
                    "action": "reject",
                    "guidance": (
                        f"Subagent {subagent_id} could not obtain approval because the "
                        "parent turn's time budget expired."
                    ),
                }

            async def _await_parent_decision(parent_tool_call_id: str) -> dict[str, str] | None:
                """Forward one approval to the parent and wait within its turn budget.

                Returns the parent's decision, or ``None`` when the parent turn
                ran out of time first — the caller turns that into a rejection.
                The parent's own approval timeout can outlive the turn budget, so
                a decision that arrives after the deadline can no longer be acted
                on and must not pin the child.
                """
                response = parent_approval_handler(parent_tool_call_id)
                if not inspect.isawaitable(response):
                    return response if isinstance(response, dict) else None

                answer_task = asyncio.ensure_future(response)
                deadline_wait = _parent_deadline_wait()
                waiters: set[asyncio.Future[Any]] = {answer_task}
                if deadline_wait is not None:
                    waiters.add(deadline_wait)
                try:
                    await asyncio.wait(waiters, return_when=asyncio.FIRST_COMPLETED)
                except asyncio.CancelledError:
                    if not answer_task.done():
                        answer_task.cancel()
                    with suppress(asyncio.CancelledError, Exception):
                        await asyncio.gather(answer_task, return_exceptions=True)
                    raise
                finally:
                    if deadline_wait is not None and not deadline_wait.done():
                        deadline_wait.cancel()
                        with suppress(asyncio.CancelledError, Exception):
                            await deadline_wait
                if not answer_task.done():
                    # Abandon rather than await: a parent handler is free to
                    # swallow cancellation and keep waiting for its own timeout,
                    # and the child must not be pinned to that. Consume the
                    # eventual result so the loop does not log it as unretrieved.
                    answer_task.cancel()
                    answer_task.add_done_callback(
                        lambda finished: finished.cancelled() or finished.exception()
                    )
                    return None
                decision = answer_task.result()
                return decision if isinstance(decision, dict) else None

            async def subagent_approval_handler(tool_call_id: str) -> dict[str, str]:
                local_tool_call_id = str(tool_call_id or "").strip()
                if can_forward_approval and parent_approval_handler is not None:
                    # Child providers commonly reuse short ids such as call_1.
                    # Namespace the id before it enters the parent WebSocket
                    # approval map so parallel children cannot overwrite one
                    # another's pending Future.
                    parent_tool_call_id = f"{subagent_id}:{local_tool_call_id}"
                    ready = approval_ready.get(local_tool_call_id)
                    if ready is None:
                        ready = asyncio.Event()
                        approval_ready[local_tool_call_id] = ready
                    # A child approval only reaches the user while this child owns
                    # the current incarnation, and only while the parent turn still
                    # has time to act on it. Waiting on `ready` alone would hang
                    # past both boundaries, so bound the wait by cancellation and
                    # by the parent's absolute deadline.
                    parent_deadline = _parent_turn_deadline()
                    deadline_expired = False
                    ready_wait = asyncio.create_task(ready.wait())
                    cancel_wait = asyncio.create_task(subagent_cancel_event.wait())
                    try:
                        wait_timeout: float | None = None
                        if parent_deadline is not None:
                            wait_timeout = max(0.0, float(parent_deadline) - time.monotonic())
                        done_waits, _ = await asyncio.wait(
                            {ready_wait, cancel_wait},
                            timeout=wait_timeout,
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                        deadline_expired = not done_waits and wait_timeout is not None
                    finally:
                        for waiter in (ready_wait, cancel_wait):
                            if not waiter.done():
                                waiter.cancel()
                        with suppress(asyncio.CancelledError, Exception):
                            await asyncio.gather(
                                ready_wait, cancel_wait, return_exceptions=True
                            )
                    if deadline_expired:
                        return _parent_deadline_rejection()
                    if not ready.is_set():
                        return {
                            "action": "reject",
                            "guidance": (
                                f"Subagent {subagent_id} was cancelled before its approval "
                                "request reached the user."
                            ),
                        }
                    pending_approval_ids.add(local_tool_call_id)
                    try:
                        decision = await _await_parent_decision(parent_tool_call_id)
                        if decision is None:
                            return _parent_deadline_rejection()
                        return decision
                    finally:
                        pending_approval_ids.discard(local_tool_call_id)
                return {
                    "action": "reject",
                    "guidance": (
                        f"Subagent {subagent_id} cannot request user approvals directly. "
                        "Return a summary and let the main agent decide the next action."
                    ),
                }

            async def observe_child_runtime_event(event_type: str, data: dict[str, Any]) -> bool:
                nonlocal current_provider_span_id
                provider_progress = event_type == "agent.progress" and bool(
                    data.get("provider_state") or data.get("providerState") or data.get("label") == "provider"
                )
                runtime_event = str(data.get("event") or "")
                provider_span = event_type == "runtime.span" and runtime_event.startswith(("provider.", "recovery."))
                if not provider_progress and not provider_span:
                    return False
                if not _accepts_current_incarnation():
                    return True
                # Runtime callbacks and yielded query events are two deliveries
                # of the same source fact, not two independent child updates.
                key = (event_type, current_provider_span_id if provider_progress else "",
                    data.get("span_id") or data.get("id"), runtime_event,
                    data.get("provider_state") or data.get("providerState"), data.get("status"),
                    data.get("retry_attempt"), data.get("message"), data.get("error_message"))
                if key in observed_runtime_events:
                    return True
                observed_runtime_events.add(key)
                if runtime_event == "provider.request.started":
                    current_provider_span_id = str(data["span_id"])
                if journal is not None:
                    _record_journal_events(journal.append("system", {
                        **data, "lifecycle": "provider_progress" if provider_progress else "runtime_span",
                        "provider_span_id": current_provider_span_id,
                    }))
                provider_state = str(data.get("provider_state") or data.get("providerState") or "")
                message = _user_visible_progress_text(data.get("message") or data.get("summary"))
                failure_notice = provider_progress and (
                    data.get("visibility") in {"timeline", "compact"}
                    and provider_state in {"reconnecting", "failed"}
                    and bool(data.get("error_message"))
                )
                if provider_span and runtime_event not in {"provider.request.started", "recovery.retry.started"}:
                    return True
                waiting_on = "provider" if provider_state in {"reconnecting", "failed"} or runtime_event == "recovery.retry.started" else "model"
                progress = AgentEvent.subagent_progress(
                    subagent_id=subagent_id,
                    iteration=sub_state.iterations,
                    max_iterations=sub_settings.max_iterations,
                    current_activity=message if failure_notice else description,
                    waiting_on=waiting_on,
                    last_progress_at=int(time.time() * 1000),
                    activity_kind="provider", activity_summary=message if failure_notice else description,
                    user_visible=failure_notice, **subagent_fence,
                )
                progress.data.update({"tool_name": "", "detail": message if failure_notice else "",
                    "source_event_type": event_type})
                await _emit_incarnation_event("subagent.progress", progress.data, include_transcript=failure_notice)
                return True

            async def subagent_event_bridge(event_type: str, data: dict[str, Any]) -> None:
                source = data.get("call_source") or {}
                call_id = str(data.get("tool_call_id") or data.get("id") or data.get("step_id") or "")
                owned_cell = child_agent_session.code_store.live_tool_calls().get(call_id) if source.get("kind") == "code_mode" else None
                if (event_type in {"tool_call", "tool_result", "agent.progress", "runtime.span"}
                        and owned_cell is not None and source.get("cell_id") == owned_cell.id
                        and (event_type == "tool_result" or not _accepts_current_incarnation())):
                    # A resident cell retains its original journal and turn.
                    # Deliver that evidence without changing a newer worker's
                    # lifecycle, model header or mailbox incarnation.
                    progress = AgentEvent.subagent_progress(
                        subagent_id=subagent_id, iteration=sub_state.iterations,
                        max_iterations=sub_settings.max_iterations,
                        activity_kind="tool_result" if event_type == "tool_result" else "tool",
                        user_visible=_subagent_event_is_user_visible(event_type, data),
                        **subagent_fence,
                    )
                    progress.data.update(source_event_type=event_type, call_source=dict(source))
                    original_model = owned_cell.parent.model_execution
                    progress.data.update(model=original_model.model, provider=original_model.provider,
                        reasoning_effort=original_model.thinking_level)
                    await _emit_incarnation_event("subagent.progress", progress.data, retained_code_fact=True)
                    return
                if event_type in {"subagent.start", "subagent.progress", "subagent.done"}:
                    if journal is not None and data.get("delegation") is not None:
                        journal.append_lifecycle("subagent_delegation_updated", {
                            "parent_message_id": data["parent_message_id"],
                            "parent_tool_call_id": data["parent_tool_call_id"], "delegation": data["delegation"],
                        })
                    if emit_event is not None:
                        await emit_event(event_type, dict(data))
                    return
                if event_type == "subagent.event":
                    # Coordination tools already committed the mailbox entry.
                    # Forward its UI notification under this child's incarnation
                    # fence, just like progress and completion.
                    await _emit_incarnation_event(event_type, data)
                    return
                if await observe_child_runtime_event(event_type, data):
                    return
                if event_type not in {"tool_call", "agent.progress"}:
                    return
                if not _subagent_event_is_user_visible(event_type, data):
                    return
                if not _accepts_current_incarnation():
                    return
                tool_name = str(data.get("tool_name") or data.get("name") or "")
                tool_call_id = str(data.get("tool_call_id") or data.get("id") or "")
                message = _user_visible_progress_text(
                    data.get("message") or data.get("summary") or data.get("detail")
                )
                if event_type == "tool_call" and tool_name:
                    current_activity = description
                    waiting_on = "tool"
                    detail = ""
                else:
                    current_activity = message or description or "Working"
                    waiting_on = _user_visible_progress_text(data.get("stage")) or "tool"
                    detail = message
                progress_event = AgentEvent.subagent_progress(
                    subagent_id=subagent_id,
                    iteration=sub_state.iterations,
                    max_iterations=sub_settings.max_iterations,
                    tool_name=tool_name,
                    detail=detail,
                    current_activity=current_activity,
                    waiting_on=waiting_on,
                    last_progress_at=int(time.time() * 1000),
                    activity_kind="tool" if event_type == "tool_call" else "status",
                    activity_summary=current_activity,
                    user_visible=bool(current_activity),
                    **subagent_fence,
                )
                progress_event.data["source_event_type"] = event_type
                if tool_call_id:
                    progress_event.data["tool_call_id"] = tool_call_id
                await _emit_incarnation_event("subagent.progress", progress_event.data)

            # A named teammate keeps one child context across its own turns.
            # This is a child run/context owner inside the same MiniCode control
            # plane, not a provider-specific harness/session.
            child_agent_session.tool_registry = tool_registry
            child_agent_session.permission_checker = permission_checker
            child_agent_session.agent_settings = sub_settings
            child_agent_session.token_budget = sub_budget
            child_agent_session.context_builder = sub_context_builder
            child_agent_session.approval_handler = subagent_approval_handler

            child_model_snapshot = ModelExecutionSnapshot(
                config=llm_resolution.config, llm=llm,
                provider=llm_resolution.provider, model=llm_resolution.model,
                thinking_level=llm_resolution.effort,
                model_runtime=(context.model_execution.model_runtime if context.model_execution is not None else None),
                model_info=(context.model_execution.model_runtime.get_model(llm_resolution.provider, llm_resolution.model)
                    if context.model_execution is not None and context.model_execution.model_runtime is not None else None),
            )

            pending_extension_followup_id = ""

            async def _run_query_turn(turn_prompt: str, turn_state: AgentState) -> None:
                nonlocal last_tool_name, terminal_status, terminal_reason
                nonlocal terminal_usage, terminal_provider_raw, last_error
                nonlocal current_turn_metadata, cumulative_iterations, cumulative_tool_calls, child_model_snapshot, child_run_context
                nonlocal current_provider_span_id
                nonlocal subagent_record

                turn_run_id = new_run_id()
                terminal_status = "completed"
                terminal_reason = ""
                terminal_usage = {}
                terminal_provider_raw = {}
                last_error = ""
                observed_runtime_events.clear()
                current_provider_span_id = ""
                summary_parts.clear()
                if journal is not None:

                    async def _commit_child_turn_admission(
                        *,
                        boundary_input: Any,
                        history_start: int,
                        history_end: int,
                        capture_snapshot: Callable[[], dict[str, Any]],
                    ) -> None:
                        nonlocal pending_extension_followup_id
                        del history_end
                        admitted_content = boundary_input.content
                        if pending_extension_followup_id:
                            sub_context_builder.extension_state["followups"].pop(0)
                            child_run_context.extension_actions.changed({"fields": {"followups": {
                                "value": list(sub_context_builder.extension_state["followups"])}}, "remove": []})
                        snapshot = capture_snapshot()
                        event_id = "user_prompt_" + hashlib.sha256(
                            (
                                f"{subagent_id}\0{turn_run_id}\0{max(0, int(history_start))}\0"
                                f"{admitted_content}"
                            ).encode("utf-8")
                        ).hexdigest()
                        journal.append_once(
                            "user_prompt",
                            {
                                **journal_user_metadata,
                                "run_id": turn_run_id,
                                "content": admitted_content,
                                "provider_content": admitted_content,
                                "provider": child_model_snapshot.provider, "model": child_model_snapshot.model,
                                "reasoning_effort": child_model_snapshot.thinking_level,
                                "context_snapshot": snapshot,
                            },
                            event_id=event_id,
                        )
                        pending_extension_followup_id = ""
                        if child_run_context.extension_actions is not None:
                            await child_run_context.extension_actions.flush()

                    subagent_metadata_payload["commit_turn_admission"] = (
                        _commit_child_turn_admission
                    )

                async def _emit_live_transcript_snapshot(source_event_type: str, delta: dict[str, Any] | None = None) -> None:
                    progress_event = AgentEvent.subagent_progress(
                        subagent_id=subagent_id,
                        iteration=turn_state.iterations,
                        max_iterations=sub_settings.max_iterations,
                        tool_name="",
                        detail="",
                        current_activity=description,
                        waiting_on="model",
                        last_progress_at=int(time.time() * 1000),
                        activity_kind="narration",
                        activity_summary=description,
                        user_visible=True,
                        **subagent_fence,
                    )
                    progress_event.data["source_event_type"] = source_event_type
                    progress_event.data["tool_name"] = ""
                    await _emit_incarnation_event(
                        "subagent.progress",
                        progress_event.data,
                    )
                # Keep one owner advancing the canonical child query stream;
                # per-event tasks can otherwise reorder durable projections.
                child_run_context = RunContext(
                    lifecycle_runtime=parent_run_context.lifecycle_runtime,
                    environment_manager=parent_run_context.environment_manager,
                    environment_manager_lease=parent_run_context.environment_manager_lease,
                    environment_host_mcp_manager=parent_run_context.environment_host_mcp_manager,
                    environment_host_skill_manager=parent_run_context.environment_host_skill_manager,
                    environment_host_captured=parent_run_context.environment_host_captured,
                    inherited_turn_environments=_select_inherited_subagent_environments(
                        parent_run_context,
                        llm_resolution=llm_resolution,
                        child_thread_environments=child_agent_session.thread_environments,
                    ),
                    user_shell=copy(parent_run_context.user_shell),
                    session_source="subagent",
                    is_subagent=True,
                    isolated=agent_worktree is not None,
                    retain_model=parent_run_context.retain_model,
                    retain_background_model=parent_run_context.retain_background_model,
                    refresh_model_auth=parent_run_context.refresh_model_auth,
                    execution_journal=journal,
                    window_binding_token=context.window_binding_token,
                    mcp_manager=parent_run_context.environment_host_mcp_manager if parent_run_context.environment_manager is not None else parent_run_context.mcp_manager,
                    mcp_owner_session_id=parent_run_context.mcp_owner_session_id,
                    mcp_app_runtime=parent_run_context.mcp_app_runtime,
                    skill_manager=sub_context_builder.skill_manager,
                    model_execution=child_model_snapshot,
                    agent_runtime=runtime,
                    hook_manager=parent_run_context.hook_manager,
                    workspace_context=parent_run_context.workspace_context,
                    cost_session_id=parent_run_context.cost_session_id,
                    requires_explicit_workspace=parent_run_context.requires_explicit_workspace,
                    conversation_repository=parent_run_context.conversation_repository,
                    goal_accounting=parent_run_context.goal_accounting,
                    multi_agent_version=subagent_config["source_spawn_version"],
                    coordination_root_context=parent_run_context.coordination_root_context or context,
                    guardian_evidence_source=(parent_run_context.guardian_root_evidence_source
                        if subagent_config["source_spawn_version"] == "v2"
                        else None),
                )
                if team_mode:
                    child_run_context.permission_mode_setter = _set_teammate_permission_mode
                    child_run_context.permission_context_provider = (
                        _teammate_permission_context_provider
                    )
                    child_run_context.teammate_plan_approval_requester = (
                        _request_teammate_plan_approval
                    )
                else:
                    def _live_child_permission_context() -> PermissionContext:
                        return build_subagent_permission_context(
                            agent_type, _live_parent_context(), read_only=bool(subagent_config.get("read_only")),
                            extra_deny_rules=custom_deny_rules, background=background,
                            requested_mode=str(subagent_config.get("mode") or ""),
                            agent_triggers_enabled=feature_enabled("agent_triggers"),
                            execution_profile=execution_profile,
                        )

                    child_run_context.permission_context_provider = _live_child_permission_context
                current_turn_metadata = {
                    **subagent_metadata_payload,
                    "run_id": turn_run_id,
                    "turn_id": turn_run_id,
                    "assistant_message_id": f"subagent-turn-{turn_run_id}",
                    "parent_run_id": subagent_id if team_mode else parent_run_id,
                }
                if pending_resume_mailbox_claims:
                    current_turn_metadata["_resume_mailbox_claims"] = list(pending_resume_mailbox_claims)
                    pending_resume_mailbox_claims.clear()
                turn_started_at = int(time.time() * 1000)
                assistant_message_started_at: dict[str, int] = {}
                last_projected_message_id = ""

                def _record_assistant_message_timing(item_id: str) -> None:
                    nonlocal last_projected_message_id
                    if item_id != last_projected_message_id:
                        runtime.update_subagent_lifecycle(
                            subagent_id, **subagent_fence,
                            last_assistant_message_at=assistant_message_started_at.get(item_id, turn_started_at),
                        )
                        last_projected_message_id = item_id

                runtime.update_subagent_lifecycle(subagent_id, **subagent_fence, recency_at=turn_started_at)
                if subagent_record.execution_started_at == 0:
                    # Resource ownership is established before preflight. Only
                    # this admitted query boundary is an actual child start.
                    subagent_record = runtime.update_subagent_resume_config(
                        subagent_id,
                        {**subagent_record.resume_config, "execution_started_at": turn_started_at,
                         "execution_workspace_root": str(effective_child_workspace or "")},
                        **subagent_fence,
                    )
                    if subagent_record is None:
                        raise RuntimeError("Subagent execution start lost its owned incarnation.")
                    retirement.started.set_result(None)
                    if emit_event is not None:
                        start_event = AgentEvent.subagent_start(
                            subagent_id=subagent_id, parent_id=parent_id, role=agent_type,
                            prompt=description, current_activity=description, waiting_on="model",
                            last_progress_at=subagent_record.execution_started_at, **subagent_fence,
                        )
                        start_event.data.update(_nonempty_subagent_metadata(subagent_config))
                        start_event.data["parent_tool_call_id"] = context.tool_call_id
                        if child_task_name:
                            start_event.data["task_name"] = child_task_name
                        if fork_turns != "none":
                            start_event.data["fork_turns"] = fork_turns
                        start_event.data["record"] = subagent_record.public_dict()
                        start_event.data["parent_run_id"] = parent_run_id
                        await _emit_incarnation_event("subagent.start", start_event.data)
                query_stream = QueryEngine().submit(QuerySubmission(
                    user_message=turn_prompt,
                    session=child_agent_session,
                    state=turn_state,
                    runtime=AgentLoopSessionContext(
                        permission_context=sub_context,
                        workspace_root=effective_child_workspace,
                        session_id=subagent_id,
                        task_id=subagent_id,
                        task_manager=context.task_manager if context else None,
                        emit_event=subagent_event_bridge,
                        metadata=current_turn_metadata,
                        run_context=child_run_context,
                    ),
                ))
                # The producer must not advance the canonical query stream
                # until this projection consumer has delivered the current
                # event. Otherwise later durable facts can overtake the first
                # live snapshot even with a one-slot queue.
                event_queue: asyncio.Queue[
                    tuple[AgentEvent, asyncio.Event] | BaseException | None
                ] = asyncio.Queue(maxsize=1)

                async def _pump_query_events() -> None:
                    try:
                        # Cancellation can land while an event awaits its
                        # consumer acknowledgement. The query is suspended at
                        # yield then, so this producer must close it before its
                        # worker publishes a terminal or releases the runtime.
                        async with aclosing(query_stream):
                            async for event in query_stream:
                                consumed = asyncio.Event()
                                await event_queue.put((event, consumed))
                                await consumed.wait()
                        await event_queue.put(None)
                    except asyncio.CancelledError as exc:
                        await event_queue.put(exc)
                        raise
                    except Exception as exc:
                        await event_queue.put(exc)

                pump_task = asyncio.create_task(_pump_query_events())
                pending_consumed: asyncio.Event | None = None
                try:
                    while True:
                        if pending_consumed is not None:
                            pending_consumed.set()
                            pending_consumed = None
                        item = await event_queue.get()
                        if item is None:
                            break
                        if isinstance(item, BaseException):
                            raise item
                        event, pending_consumed = item
                        if await observe_child_runtime_event(event.type, event.data):
                            continue
                        if event.type == "agent.progress":
                            await subagent_event_bridge(event.type, event.data)
                        elif event.type == "item.started" and event.data["item"].get("type") == "agent_message":
                            message_item = event.data["item"]
                            assistant_message_started_at[message_item["id"]] = message_item.get("started_at_ms", turn_started_at)
                        elif event.type == "item.completed":
                            message_item = (
                                event.data.get("item")
                                if isinstance(event.data.get("item"), dict)
                                else {}
                            )
                            if message_item.get("type") == "agent_message":
                                content = str(message_item.get("text") or "")
                                if content:
                                    _record_assistant_message_timing(message_item["id"])
                                    summary_parts[:] = [content]
                                    turn_state.prompt_context[
                                        "last_completed_assistant_text"
                                    ] = content
                                await _emit_live_transcript_snapshot("item.completed")
                        elif event.type == "agent_message.delta":
                            if event.data.get("delta"):
                                _record_assistant_message_timing(event.data["item_id"])
                            await _emit_live_transcript_snapshot("agent_message.delta", event.data)
                        elif event.type == "thinking_delta" and event.data.get("provider_reasoning_type") == "reasoning_summary_text":
                            await _emit_live_transcript_snapshot(event.type)
                        elif event.type == "approval_request":
                            if (
                                can_forward_approval
                                and emit_event is not None
                                and _accepts_current_incarnation()
                            ):
                                local_tool_call_id = str(
                                    event.data.get("tool_call_id")
                                    or event.data.get("id")
                                    or ""
                                ).strip()
                                parent_tool_call_id = f"{subagent_id}:{local_tool_call_id}"
                                if local_tool_call_id not in approval_ready:
                                    approval_ready[local_tool_call_id] = asyncio.Event()
                                bridged_data = route_child_approval_request(event.data, child_id=subagent_id, parent=context)
                                await emit_event("approval_request", bridged_data)
                                approval_ready[local_tool_call_id].set()
                        elif event.type == "subagent.event":
                            # Code-mode tools publish coordination facts into
                            # this query stream, rather than the direct callback.
                            # Project them through the same child incarnation
                            # fence; otherwise a persisted send has no UI event.
                            await _emit_incarnation_event(event.type, event.data)
                        elif event.type == "tool_call":
                            if not _subagent_event_is_user_visible(event.type, event.data):
                                continue
                            tool_name = str(
                                event.data.get("tool_name")
                                or event.data.get("name")
                                or "tool"
                            )
                            call_id = str(
                                event.data.get("tool_call_id")
                                or event.data.get("id")
                                or ""
                            ).strip()
                            progress_event = AgentEvent.subagent_progress(
                                subagent_id=subagent_id,
                                iteration=turn_state.iterations,
                                max_iterations=sub_settings.max_iterations,
                                tool_name=tool_name,
                                detail="",
                                current_activity=description,
                                waiting_on="tool",
                                last_progress_at=int(time.time() * 1000),
                                activity_kind="tool",
                                activity_summary=description,
                                user_visible=bool(description),
                                **subagent_fence,
                            )
                            progress_event.data["source_event_type"] = "tool_call"
                            if call_id:
                                progress_event.data["tool_call_id"] = call_id
                            await _emit_incarnation_event(
                                "subagent.progress",
                                progress_event.data,
                            )
                        elif (
                            event.type == "agent.item"
                            and event.data.get("kind") == "process_text"
                        ):
                            process_text = _user_visible_progress_text(
                                event.data.get("content")
                                or event.data.get("summary")
                                or event.data.get("title")
                            )
                            item_id = str(event.data.get("item_id") or event.data.get("id") or "")
                            process_status = str(event.data.get("status") or "completed")
                            process_visibility = str(event.data.get("visibility") or "timeline")
                            visible_process = process_status != "retracted" and _subagent_event_is_user_visible(event.type, event.data)
                            if process_text or item_id:
                                if journal is not None:
                                    _record_journal_events(journal.append(
                                        "system",
                                        {
                                            "kind": "process_text",
                                            "item_id": item_id,
                                            "status": process_status,
                                            "visibility": process_visibility,
                                            "content": process_text,
                                            "source": str(
                                                event.data.get("source")
                                                or "model_preamble"
                                            ),
                                            "transcript_only": True,
                                        },
                                    ))
                                if emit_event is None:
                                    continue
                                progress_event = AgentEvent.subagent_progress(
                                    subagent_id=subagent_id,
                                    iteration=turn_state.iterations,
                                    max_iterations=sub_settings.max_iterations,
                                    tool_name="",
                                    detail=process_text if visible_process else "",
                                    current_activity=process_text if visible_process else description,
                                    waiting_on="model",
                                    last_progress_at=int(time.time() * 1000),
                                    activity_kind="narration",
                                    activity_summary=process_text if visible_process else description,
                                    user_visible=bool(process_text) and visible_process,
                                    **subagent_fence,
                                )
                                progress_event.data["source_event_type"] = "agent.item"
                                progress_event.data["tool_name"] = ""
                                if item_id:
                                    progress_event.data["item_id"] = item_id
                                await _emit_incarnation_event(
                                    "subagent.progress", progress_event.data
                                )
                        elif event.type == "error":
                            last_error = str(event.data.get("message", ""))
                            progress = AgentEvent.subagent_progress(
                                subagent_id=subagent_id, iteration=turn_state.iterations,
                                current_activity=last_error,
                                activity_kind="failure", activity_summary=last_error,
                                last_progress_at=int(time.time() * 1000), user_visible=True, **subagent_fence,
                            )
                            progress.data.update({"tool_name": "", "waiting_on": "", "source_event_type": "error"})
                            await _emit_incarnation_event("subagent.progress", progress.data)
                        elif event.type == "tool_result":
                            call_id = str(
                                event.data.get("tool_call_id")
                                or event.data.get("id")
                                or ""
                            ).strip()
                            last_tool_name = str(
                                event.data.get("tool_name")
                                or event.data.get("name")
                                or ""
                            ).strip()
                            if journal is not None:
                                if _subagent_event_is_user_visible(event.type, event.data):
                                    progress = AgentEvent.subagent_progress(
                                        subagent_id=subagent_id,
                                        iteration=turn_state.iterations,
                                        max_iterations=sub_settings.max_iterations,
                                        detail="",
                                        current_activity=description,
                                        waiting_on="model",
                                        last_progress_at=int(time.time() * 1000),
                                        activity_kind="tool_result",
                                        activity_summary=description,
                                        user_visible=bool(description),
                                        **subagent_fence,
                                    )
                                    progress.data["tool_name"] = ""
                                    await _emit_incarnation_event("subagent.progress", progress.data)
                            try:
                                from backend.agent.checkpoint import save_run_checkpoint

                                checkpoint_snapshot = (
                                    sub_context_builder.export_snapshot()
                                )
                                checkpoint_receipt: dict[str, Any] = {}
                                await to_thread_cancel_safe(save_run_checkpoint,
                                    receipt=checkpoint_receipt,
                                    session_id=subagent_id,
                                    user_message=turn_prompt,
                                    iterations=turn_state.iterations,
                                    reply=turn_state.reply,
                                    messages=checkpoint_snapshot.get("history", []),
                                    context_snapshot=checkpoint_snapshot,
                                    tool_calls=turn_state.tool_calls,
                                    active_skills=turn_state.active_skills,
                                    disabled_tools=turn_state.disabled_tools,
                                    stopped_reason="in_progress",
                                    last_mutation_index=turn_state._last_mutation_index,
                                    run_id=turn_run_id,
                                    conversation_id=str(turn_state.conversation_id or ""),
                                    resume_payload={
                                        "run_id": turn_run_id,
                                        "role": f"subagent:{agent_type}",
                                        **(
                                            {
                                                "worktree_path": str(
                                                    agent_worktree.worktree_path
                                                )
                                            }
                                            if agent_worktree is not None
                                            else {}
                                        ),
                                    },
                                )
                                if journal is not None:
                                    _record_journal_events(
                                        journal.append_lifecycle(
                                            "checkpoint_saved",
                                            {
                                                "sequence": int(
                                                    checkpoint_receipt.get("sequence")
                                                    or 0
                                                ),
                                                "context_revision": str(
                                                    checkpoint_receipt.get(
                                                        "context_revision"
                                                    )
                                                    or ""
                                                ),
                                            },
                                        )
                                    )
                            except Exception as checkpoint_exc:
                                turn_state.mark_transition(
                                    "checkpoint_save_failed",
                                    error_type=type(checkpoint_exc).__name__,
                                )
                                if journal is not None:
                                    _record_journal_events(
                                        journal.append_lifecycle(
                                            "checkpoint_save_failed",
                                            {
                                                "error_type": type(
                                                    checkpoint_exc
                                                ).__name__,
                                                "error": str(checkpoint_exc),
                                            },
                                        )
                                    )
                                raise RuntimeError(
                                    "Subagent mutation completed but its recovery checkpoint could not be persisted"
                                ) from checkpoint_exc
                        elif event.type == "done":
                            terminal_status = str(
                                event.data.get("status") or "completed"
                            )
                            terminal_reason = str(event.data.get("reason") or "")
                            if terminal_reason == "guardian_denials":
                                last_error = event.data["error"]["message"]
                            if isinstance(event.data.get("usage"), dict):
                                terminal_usage = dict(event.data["usage"])
                            provider_raw = provider_raw_from_event_data(event.data)
                            if provider_raw:
                                terminal_provider_raw = dict(provider_raw)
                finally:
                    if pending_consumed is not None:
                        pending_consumed.set()
                    if not pump_task.done():
                        pump_task.cancel()
                        # QueryEngine commits its cancelled terminal before it
                        # re-raises CancelledError.  During that commit it may
                        # yield the final run/terminal events through this
                        # acknowledged queue.  Waiting for the pump without
                        # consuming those events deadlocks cancellation: the
                        # pump waits for ``consumed`` while this task waits for
                        # the pump.  Keep draining and acknowledging until the
                        # canonical query stream has finished its terminal
                        # commit.  The owning background subagent task remains
                        # registered for the whole drain, so outer cancellation
                        # boundaries can apply their normal bounded wait and
                        # cleanup_pending contract.
                        while not pump_task.done():
                            queued_item = asyncio.create_task(event_queue.get())
                            completed, _pending = await asyncio.wait(
                                {pump_task, queued_item},
                                return_when=asyncio.FIRST_COMPLETED,
                            )
                            if queued_item in completed:
                                drained = queued_item.result()
                                if isinstance(drained, tuple):
                                    _event, consumed = drained
                                    consumed.set()
                            else:
                                queued_item.cancel()
                                with suppress(asyncio.CancelledError, Exception):
                                    await queued_item
                        with suppress(asyncio.CancelledError, Exception):
                            await pump_task
                    abort_error = child_run_context.turn_abort_error
                    if (turn_state.terminal_status == "cancelled" and abort_error is not None
                            and abort_error["turn_id"] == turn_run_id):
                        terminal_status = "cancelled"
                        terminal_reason = "guardian_denials"
                        last_error = abort_error["message"]
                    turn_usage = (
                        child_run_context.llm_turn_context.usage
                        if child_run_context.llm_turn_context is not None
                        else UsageInfo(cost_usd=0.0)
                    )
                    child_model_snapshot = child_run_context.model_execution
                    child_agent_session.llm = child_model_snapshot.llm
                    child_agent_session.token_budget = child_model_snapshot.config.token_budget
                    add_usage(cumulative_usage, turn_usage)
                    terminal_usage = asdict(cumulative_usage)
                    cumulative_iterations += turn_state.iterations
                    cumulative_tool_calls += len(turn_state.tool_calls)
            await _run_query_turn(effective_user_prompt, sub_state)

            if not team_mode:
                while True:
                    exit_decision = await lifecycle_owner.after_subagent_stop(
                        sub_state
                    )
                    followups = sub_context_builder.extension_state.get("followups", [])
                    if (terminal_status == "completed" and followups and exit_decision.action == "terminal"
                            and not sub_state.prompt_context.get("subagent_stop_prevented_continuation")):
                        command = followups[0]
                        pending_extension_followup_id = command["user_message_id"]
                        exit_decision = replace(exit_decision, action="continue", gate="extension_followup", prompt=command["content"])
                    if exit_decision.action == "terminal":
                        break
                    if exit_decision.action != "continue":
                        raise RuntimeError(
                            "Ordinary subagent reached an invalid post-stop state"
                        )
                    sub_state = AgentState(
                        user_message=exit_decision.prompt,
                        max_iterations=sub_settings.max_iterations,
                    )
                    lifecycle_owner.bind_turn_state(sub_state)
                    sub_state.workspace_context = parent_run_context.workspace_context
                    if context is not None:
                        sub_state.conversation_id = context.conversation_id
                        sub_state.checkpoint_manager = context.checkpoint_manager
                    await _run_query_turn(exit_decision.prompt, sub_state)

            if team_mode:
                teammate_name = lifecycle_owner.teammate_name
                team_name = lifecycle_owner.team_name
                conversation_id = lifecycle_owner.conversation_id
                current_prompt = effective_user_prompt
                shutdown_requested = False
                while True:
                    streamed_summary = "".join(summary_parts).strip()
                    turn_summary = sub_state.reply.strip() or streamed_summary
                    if terminal_status == "cancelled":
                        raise asyncio.CancelledError
                    if terminal_status == "failed":
                        raise RuntimeError(
                            last_error or terminal_reason or "Teammate turn failed"
                        )
                    if not turn_summary:
                        raise RuntimeError("Teammate turn ended without a final response.")

                    exit_decision = await lifecycle_owner.after_subagent_stop(
                        sub_state
                    )
                    followups = sub_context_builder.extension_state.get("followups", [])
                    if terminal_status == "completed" and followups and exit_decision.action == "idle":
                        command = followups[0]
                        pending_extension_followup_id = command["user_message_id"]
                        exit_decision = replace(exit_decision, action="continue", gate="extension_followup", prompt=command["content"])
                    if exit_decision.action == "terminal":
                        terminal_reason = exit_decision.prompt or exit_decision.gate
                        break
                    if exit_decision.action == "continue":
                        current_prompt = exit_decision.prompt
                    elif exit_decision.action == "idle":
                        if bool(subagent_metadata_payload.get("awaiting_plan_approval")):
                            runtime.update_subagent_lifecycle(
                                subagent_id,
                                is_idle=False,
                                current_activity="awaiting_plan_approval",
                                **subagent_fence,
                            )
                        else:
                            runtime.update_subagent_lifecycle(
                                subagent_id,
                                is_idle=True,
                                current_activity="idle",
                                **subagent_fence,
                            )
                        idle_notification = {
                            "type": "idle_notification",
                            "from": teammate_name,
                            "timestamp": datetime.now(UTC).isoformat(),
                            "idleReason": "available",
                            "summary": _subagent_display_summary(turn_summary),
                        }
                        runtime.send_swarm_message(
                            sender_id=subagent_id,
                            recipient_id="parent",
                            content=json.dumps(idle_notification, ensure_ascii=False),
                            conversation_id=conversation_id,
                            team_name=team_name,
                            sender_mailbox_epoch=int(
                                subagent_fence.get("mailbox_epoch") or 0
                            ),
                        )
                        if emit_event is not None:
                            await _emit_incarnation_event(
                                "subagent.progress",
                                AgentEvent.subagent_progress(
                                    subagent_id=subagent_id,
                                    iteration=cumulative_iterations,
                                    max_iterations=sub_settings.max_iterations,
                                    tool_name="",
                                    detail="",
                                    current_activity=(
                                        "Awaiting plan review"
                                        if bool(
                                            subagent_metadata_payload.get(
                                                "awaiting_plan_approval"
                                            )
                                        )
                                        else "Idle"
                                    ),
                                    waiting_on=(
                                        "approval"
                                        if bool(
                                            subagent_metadata_payload.get(
                                                "awaiting_plan_approval"
                                            )
                                        )
                                        else "message"
                                    ),
                                    last_progress_at=int(time.time() * 1000),
                                    activity_kind="status",
                                    activity_summary="Idle",
                                    user_visible=True,
                                    **subagent_fence,
                                ).data,
                            )

                        selected_claim = None
                        selected_message = None

                        def _is_leader_sender(sender_id: Any) -> bool:
                            return _run_is_conversation_leader(
                                runtime, sender_id, conversation_id,
                            )

                        wake_on_agent_messages = bool(
                            getattr(llm_resolution.config, "feature_flags", None) is not None
                            and llm_resolution.config.feature_flags.enabled("wake_on_agent_messages", False)
                        )
                        while not subagent_cancel_event.is_set():
                            claims = runtime.claim_swarm_messages(
                                participant_id=subagent_id,
                                mailbox_epoch=int(
                                    subagent_fence.get("mailbox_epoch") or 0
                                ),
                                conversation_id=conversation_id,
                                since_seq=0,
                                limit=100,
                                trigger_turn_only=not wake_on_agent_messages,
                            )
                            if not claims:
                                try:
                                    await asyncio.wait_for(
                                        subagent_cancel_event.wait(), timeout=0.5
                                    )
                                except asyncio.TimeoutError:
                                    continue
                                break

                            parsed: list[tuple[Any, dict[str, Any] | None]] = []
                            for claim in claims:
                                try:
                                    value = json.loads(str(claim.message.content or ""))
                                except (TypeError, ValueError):
                                    value = None
                                parsed.append((claim, value if isinstance(value, dict) else None))

                            active_request_id = str(
                                subagent_metadata_payload.get(
                                    "active_plan_request_id"
                                )
                                or ""
                            ).strip()
                            plan_claim = next(
                                (
                                    (claim, payload)
                                    for claim, payload in parsed
                                    if payload is not None
                                    and payload.get("type") == "plan_approval_response"
                                    and str(payload.get("request_id") or "")
                                    == active_request_id
                                    and _is_leader_sender(claim.message.sender_id)
                                    and str(claim.message.team_name or "") == team_name
                                    and int(
                                        claim.message.recipient_mailbox_epoch or 0
                                    )
                                    == int(subagent_fence.get("mailbox_epoch") or 0)
                                    and isinstance(payload.get("approved"), bool)
                                ),
                                None,
                            )
                            if plan_claim is not None:
                                claim, payload = plan_claim
                                approved = bool(payload.get("approved"))
                                if approved:
                                    target_mode = str(
                                        payload.get("permission_mode") or "confirm"
                                    ).strip()
                                    if target_mode not in {
                                        "confirm",
                                        "auto",
                                        "bypass",
                                        "plan",
                                    }:
                                        target_mode = "confirm"
                                    await _set_teammate_permission_mode(
                                        target_mode,
                                        source="teammate.plan_approved",
                                    )
                                runtime.update_subagent_lifecycle(
                                    subagent_id,
                                    awaiting_plan_approval=False,
                                    active_plan_request_id="",
                                    current_activity=(
                                        "approved" if approved else "plan_rejected"
                                    ),
                                    **subagent_fence,
                                )
                                subagent_metadata_payload[
                                    "awaiting_plan_approval"
                                ] = False
                                subagent_metadata_payload[
                                    "active_plan_request_id"
                                ] = ""
                                runtime.ack_swarm_message_claims([claim])
                                remaining = [
                                    item
                                    for item in claims
                                    if item.claim_token != claim.claim_token
                                ]
                                if remaining:
                                    runtime.release_swarm_message_claims(remaining)
                                if approved:
                                    current_prompt = _format_teammate_message(
                                        "team-lead",
                                        "Your plan was approved. Continue with implementation.",
                                    )
                                    selected_claim = claim
                                    selected_message = claim.message
                                    break
                                feedback = str(
                                    payload.get("feedback")
                                    or "Plan needs revision"
                                ).strip()
                                current_prompt = _format_teammate_message(
                                    "team-lead", feedback
                                )
                                selected_claim = claim
                                selected_message = claim.message
                                break

                            shutdown_claim = next(
                                (
                                    (claim, payload)
                                    for claim, payload in parsed
                                    if payload is not None
                                    and payload.get("type") == "shutdown_request"
                                    and _is_leader_sender(claim.message.sender_id)
                                    and str(claim.message.team_name or "") == team_name
                                    and int(
                                        claim.message.recipient_mailbox_epoch or 0
                                    )
                                    == int(subagent_fence.get("mailbox_epoch") or 0)
                                    and str(payload.get("request_id") or "").strip()
                                    and (
                                        str(payload.get("from") or "").strip() == "team-lead"
                                        or _is_leader_sender(payload.get("from"))
                                    )
                                ),
                                None,
                            )
                            if shutdown_claim is not None:
                                claim, payload = shutdown_claim
                                request_id = str(payload.get("request_id") or "").strip()
                                reservation = runtime.reserve_lifecycle_response(
                                    response_kind="shutdown_response",
                                    participant_id=subagent_id,
                                    mailbox_epoch=int(subagent_fence.get("mailbox_epoch") or 0),
                                    request_id=request_id,
                                    target_id=parent_run_id,
                                )
                                if reservation:
                                    response = json.dumps(
                                        {
                                            "type": "shutdown_response",
                                            "request_id": request_id,
                                            "from": teammate_name,
                                            "approve": True,
                                        },
                                        ensure_ascii=False,
                                    )
                                    runtime.send_swarm_message(
                                        sender_id=subagent_id,
                                        recipient_id="parent",
                                        content=response,
                                        conversation_id=conversation_id,
                                        team_name=team_name,
                                        sender_mailbox_epoch=int(
                                            subagent_fence.get("mailbox_epoch") or 0
                                        ),
                                    )
                                    runtime.commit_lifecycle_response(
                                        response_kind="shutdown_response",
                                        participant_id=subagent_id,
                                        mailbox_epoch=int(subagent_fence.get("mailbox_epoch") or 0),
                                        request_id=request_id,
                                        reservation_token=reservation,
                                    )
                                runtime.ack_swarm_message_claims([claim])
                                remaining = [
                                    item for item in claims if item.claim_token != claim.claim_token
                                ]
                                if remaining:
                                    runtime.release_swarm_message_claims(remaining)
                                shutdown_requested = True
                                break
                            work_items = [
                                item
                                for item in parsed
                                if (
                                    item[0].message.delivery_mode == "trigger_turn"
                                    or (wake_on_agent_messages and not is_structured_protocol_message(item[0].message))
                                )
                            ]
                            if not work_items:
                                runtime.release_swarm_message_claims(claims)
                                try:
                                    await asyncio.wait_for(subagent_cancel_event.wait(), timeout=0.5)
                                except asyncio.TimeoutError:
                                    continue
                                break
                            leader_claim = next(
                                (
                                    (claim, payload)
                                    for claim, payload in work_items
                                    if _is_leader_sender(claim.message.sender_id)
                                ),
                                None,
                            )
                            selected_claim, _ = (
                                shutdown_claim
                                or leader_claim
                                or work_items[0]
                            )
                            selected_message = selected_claim.message
                            current_prompt = _format_teammate_message(
                                (
                                    "team-lead"
                                    if _is_leader_sender(selected_message.sender_id)
                                    else str(selected_message.sender_id or "unknown")
                                ),
                                str(selected_message.content or ""),
                                summary=str(getattr(selected_message, "summary", "") or ""),
                            )
                            runtime.ack_swarm_message_claims([selected_claim])
                            remaining = [
                                item
                                for item in claims
                                if item.claim_token != selected_claim.claim_token
                            ]
                            if remaining:
                                runtime.release_swarm_message_claims(remaining)
                            break

                        if subagent_cancel_event.is_set():
                            raise asyncio.CancelledError
                        if shutdown_requested:
                            break
                        if selected_message is None and not current_prompt:
                            continue

                    if shutdown_requested:
                        break

                    runtime.update_subagent_lifecycle(
                        subagent_id,
                        is_idle=False,
                        current_activity=description,
                        **subagent_fence,
                    )
                    sub_state = AgentState(
                        user_message=current_prompt,
                        max_iterations=sub_settings.max_iterations,
                    )
                    lifecycle_owner.bind_turn_state(sub_state)
                    sub_state.workspace_context = parent_run_context.workspace_context
                    if context is not None:
                        sub_state.conversation_id = context.conversation_id
                        sub_state.checkpoint_manager = context.checkpoint_manager
                    await _run_query_turn(current_prompt, sub_state)

                if shutdown_requested:
                    await runtime.close_subagent_session(subagent_id, reason="shutdown_requested")

            elapsed_ms = int((time.perf_counter() - start_time) * 1000)
            streamed_summary = "".join(summary_parts).strip()
            summary = sub_state.reply.strip() or streamed_summary
            if not summary and terminal_status == "completed":
                terminal_status = "failed"
                terminal_reason = terminal_reason or "missing_final_summary"
                last_error = "Subagent ended without a final response."
            display_summary = _subagent_display_summary(summary)
            tool_call_count = cumulative_tool_calls

            if terminal_status == "cancelled":
                raise asyncio.CancelledError
            if terminal_status == "failed":
                raise RuntimeError(last_error or terminal_reason or "Subagent run failed")

            result_status = "partial" if terminal_status == "partial" else "completed"
            result_text = summary
            if result_status == "partial" and last_error and last_error not in result_text:
                result_text = f"{result_text}\n\n{last_error}".strip()
            full_result_text = result_text
            worktree_note = await _cleanup_worktree()
            if worktree_note:
                result_text += f"\n\n{worktree_note}"
                full_result_text = result_text
            result_record = None
            completed_record = None
            if runtime is not None:
                result_record = runtime.store_subagent_result(
                    subagent_id,
                    status=result_status,
                    content=full_result_text,
                    duration_ms=elapsed_ms,
                    iterations=cumulative_iterations,
                    tool_call_count=tool_call_count,
                    terminal_reason=terminal_reason or result_status,
                    usage=terminal_usage,
                    **subagent_fence,
                )
                completed_record = runtime.complete_subagent(
                    subagent_id,
                    result_status,
                    summary=display_summary,
                    tool_count=tool_call_count,
                    **subagent_fence,
                )
                if result_record is None or completed_record is None:
                    return ToolResult(
                        content=f"Discarded stale completion for subagent {subagent_id}.",
                        is_error=True,
                        status="cancelled",
                        display_summary="Stale subagent completion discarded",
                        result_kind="subagent",
                    )
            if emit_event is not None:
                done_event = AgentEvent.subagent_done(
                    subagent_id=subagent_id,
                    summary=display_summary,
                    duration_ms=elapsed_ms,
                    iterations=cumulative_iterations,
                    tool_call_count=tool_call_count,
                    status=result_status,
                    termination_reason=terminal_reason or (
                        "success" if result_status == "completed" else "partial"
                    ),
                    initiator="runtime",
                    usage=terminal_usage,
                    **subagent_fence,
                )
                done_event.data["result"] = (
                    result_record.public_dict(content_override=result_text)
                    if result_record is not None
                    else _terminal_result_payload(
                        status=result_status,
                        content=result_text,
                        reason=terminal_reason,
                    )
                )
                if completed_record is not None:
                    done_event.data["record"] = completed_record.public_dict()
                prompt_cache_fork = _current_prompt_cache_fork_diagnostic()
                if prompt_cache_fork:
                    done_event.data["prompt_cache_fork"] = prompt_cache_fork
                # The sealed result is authoritative; finish its one delivery
                # even if the caller stops while the notification is awaiting.
                await await_task_despite_cancellation(asyncio.create_task(_emit_incarnation_event(
                    "subagent.done", done_event.data, require_running=False,
                )))
            return ToolResult(
                content=result_text,
                is_error=False,
                duration_ms=elapsed_ms,
                display_summary=f"Subagent ({agent_type}): {description[:60]}",
                result_kind="subagent",
                status=result_status,
            )
        except SubagentResourceOwnershipError:
            raise
        except asyncio.CancelledError:
            elapsed_ms = int((time.perf_counter() - start_time) * 1000)
            task_runtime_metadata = (
                runtime.get_subagent_task_metadata(subagent_id)
                if runtime is not None
                else None
            )
            cancel_reason = str(
                terminal_reason if terminal_reason == "guardian_denials" else
                (task_runtime_metadata or {}).get("cancel_reason") or "cancelled"
            ).strip()[:128]
            cancel_error = last_error if cancel_reason == "guardian_denials" else "cancelled"
            record = None
            retained = sub_state.reply.strip() or "".join(summary_parts).strip()
            active_session = retirement.session or (
                runtime.subagent_session(subagent_id) if runtime is not None else None
            )
            if (
                active_session is not None
                and not active_session.closed
                and active_session.code_store is not None
            ):
                try:
                    await await_task_despite_cancellation(
                        asyncio.ensure_future(active_session.code_store.interrupt_active_cells())
                    )
                except Exception:
                    logger.warning(
                        "Subagent %s active code cell interruption did not finish",
                        subagent_id,
                        exc_info=True,
                    )
            try:
                worktree_note = await _cleanup_worktree()
                if worktree_note:
                    logger.info("Subagent %s cleanup: %s", subagent_id, worktree_note)
            except SubagentResourceOwnershipError:
                raise
            except Exception:
                logger.warning("Subagent %s cancellation cleanup did not finish", subagent_id, exc_info=True)
            if runtime is not None:
                result_record = runtime.store_subagent_result(
                    subagent_id,
                    status="cancelled",
                    content=retained,
                    error=cancel_error,
                    duration_ms=elapsed_ms,
                    iterations=cumulative_iterations,
                    tool_call_count=cumulative_tool_calls,
                    terminal_reason=cancel_reason,
                    usage=terminal_usage,
                    **subagent_fence,
                )
                if result_record is None:
                    raise RuntimeError(
                        f"Durable cancellation result could not be stored for subagent {subagent_id}."
                    )
                record = runtime.complete_subagent(
                    subagent_id,
                    "cancelled",
                    summary=cancel_error,
                    tool_count=cumulative_tool_calls,
                    **subagent_fence,
                )
                if record is None:
                    raise
            if emit_event is not None:
                done_event = AgentEvent.subagent_done(
                    subagent_id=subagent_id,
                    error=cancel_error,
                    status="cancelled",
                    termination_reason=cancel_reason,
                    duration_ms=elapsed_ms,
                    iterations=cumulative_iterations,
                    usage=terminal_usage,
                    **subagent_fence,
                )
                if record is not None:
                    done_event.data["record"] = record.public_dict()
                done_event.data["result"] = _terminal_result_payload(
                    status="cancelled",
                    content=retained,
                    error=cancel_error,
                    reason=cancel_reason,
                )
                prompt_cache_fork = _current_prompt_cache_fork_diagnostic()
                if prompt_cache_fork:
                    done_event.data["prompt_cache_fork"] = prompt_cache_fork
                await _emit_incarnation_event(
                    "subagent.done", done_event.data, require_running=False
                )
            raise
        except Exception as exc:
            elapsed_ms = int((time.perf_counter() - start_time) * 1000)
            partial_text = "".join(summary_parts).strip()
            has_partial_output = bool(partial_text)
            failure_note = (
                f"Subagent {subagent_id} ({agent_type}) did not finish: "
                f"{type(exc).__name__}: {exc}"
            )
            if has_partial_output:
                error_content = failure_note
                if partial_text:
                    error_content += f"\n\nPartial output before the failure:\n{partial_text}"
            else:
                error_content = (
                    f"Subagent {subagent_id} ({agent_type}) failed after "
                    f"{elapsed_ms}ms and {sub_state.iterations} iteration(s).\n"
                    f"Error: {type(exc).__name__}: {exc}"
                )
            failure_status = "partial" if has_partial_output else "failed"
            try:
                worktree_note = await _cleanup_worktree()
                if worktree_note:
                    error_content += f"\n{worktree_note}"
            except SubagentResourceOwnershipError:
                raise
            except Exception:
                logger.warning("Subagent %s failure cleanup did not finish", subagent_id, exc_info=True)
            record = None
            if runtime is not None:
                result_record = runtime.store_subagent_result(
                    subagent_id,
                    status=failure_status,
                    content=partial_text,
                    error=f"{type(exc).__name__}: {exc}",
                    duration_ms=elapsed_ms,
                    iterations=cumulative_iterations,
                    tool_call_count=cumulative_tool_calls,
                    terminal_reason=terminal_reason or type(exc).__name__,
                    usage=terminal_usage,
                    **subagent_fence,
                )
                if result_record is None:
                    return ToolResult(
                        content=(
                            f"Subagent {subagent_id} failed, but its durable result could not be stored. "
                            "Completion was withheld pending runtime recovery."
                        ),
                        is_error=True,
                        status="failed",
                        error_kind="subagent_result_persistence",
                        recoverable=False,
                        result_kind="subagent",
                    )
                record = runtime.complete_subagent(
                    subagent_id,
                    failure_status,
                    summary=str(exc),
                    tool_count=cumulative_tool_calls,
                    **subagent_fence,
                )
                if record is None:
                    return ToolResult(
                        content=f"Discarded stale failure for subagent {subagent_id}.",
                        is_error=True,
                        status="cancelled",
                        display_summary="Stale subagent failure discarded",
                        result_kind="subagent",
                    )
            if emit_event is not None:
                done_event = AgentEvent.subagent_done(
                    subagent_id=subagent_id,
                    summary=_subagent_display_summary(partial_text),
                    error=str(exc),
                    duration_ms=elapsed_ms,
                    iterations=cumulative_iterations,
                    tool_call_count=cumulative_tool_calls,
                    status=failure_status,
                    termination_reason=terminal_reason or type(exc).__name__,
                    usage=terminal_usage,
                    **subagent_fence,
                )
                if record is not None:
                    done_event.data["record"] = record.public_dict()
                done_event.data["result"] = _terminal_result_payload(
                    status=failure_status,
                    content=partial_text,
                    error=f"{type(exc).__name__}: {exc}",
                    reason=terminal_reason or type(exc).__name__,
                )
                prompt_cache_fork = _current_prompt_cache_fork_diagnostic()
                if prompt_cache_fork:
                    done_event.data["prompt_cache_fork"] = prompt_cache_fork
                await _emit_incarnation_event(
                    "subagent.done", done_event.data, require_running=False
                )
            return ToolResult(
                content=error_content,
                is_error=not has_partial_output,
                status=failure_status,
                duration_ms=elapsed_ms,
                display_summary=(
                    f"Subagent unfinished: {description[:60]}"
                    if has_partial_output
                    else f"Subagent failed: {description[:60]}"
                ),
                result_kind="subagent",
            )

    # ------------------------------------------------------------------
    # Parallel subtask execution
    # ------------------------------------------------------------------

    async def _run_parallel_subtasks(
        self,
        tasks: list[dict[str, Any]],
        context: ToolExecutionContext | None,
        *,
        nickname_candidates: list[tuple[str, ...]],
    ) -> ToolResult:
        """Run multiple independent subtasks concurrently."""
        total = len(tasks)
        start_time = time.perf_counter()
        runtime = require_runtime_from_context(context)
        subagent_ids = [f"subagent-{uuid4().hex[:8]}" for _ in tasks]
        results: list[ToolResult | Exception | None] = [None] * total
        parent_cancel_event = context.cancel_event if context is not None else None

        async def run_one(index: int) -> None:
            subagent_id = subagent_ids[index]
            try:
                acquired = await runtime.acquire_subagent_slot(
                    subagent_id,
                    conversation_id=context.conversation_id,
                    cancel_event=parent_cancel_event,
                )
                if not acquired:
                    results[index] = ToolResult(
                        content="Subagent was cancelled before it started.",
                        is_error=False,
                        status="cancelled",
                        display_summary="Subagent cancelled before start",
                        result_kind="subagent",
                    )
                    return
                results[index] = await self._run_single_subtask(
                    description=tasks[index]["description"],
                    prompt=tasks[index]["prompt"],
                    agent_type=tasks[index].get("agent_type", "general-purpose"),
                    context=context,
                    subtask_index=index,
                    total_subtasks=total,
                    subagent_id=subagent_id,
                    subagent_metadata={**self._requested_child_metadata(tasks[index]), "_source_role_requested": tasks[index]["_source_role_requested"]},
                )
            except asyncio.CancelledError:
                if parent_cancel_event is not None and parent_cancel_event.is_set():
                    raise
                results[index] = ToolResult(
                    content="Subagent was stopped.",
                    is_error=False,
                    status="cancelled",
                    display_summary="Subagent stopped",
                    result_kind="subagent",
                )
            except Exception as exc:  # noqa: BLE001
                results[index] = exc
            finally:
                pending_record = runtime.get_subagent(subagent_id)
                if pending_record is not None and pending_record.status == "pending":
                    result = results[index]
                    pending_status = "cancelled" if isinstance(result, ToolResult) and result.status == "cancelled" else "failed"
                    terminal = runtime.complete_pending_subagent(subagent_id, status=pending_status,
                        content=str(result.content if isinstance(result, ToolResult) else result or "Subagent ended before it started."),
                        reason="ended_before_start")
                    if terminal is not None and context.emit_event is not None:
                        terminal_record, pending_result = terminal
                        done_event = AgentEvent.subagent_done(subagent_id=subagent_id, status=pending_status,
                            summary=pending_result.content, termination_reason="ended_before_start",
                            agent_path=pending_record.agent_path, mailbox_epoch=pending_record.mailbox_epoch)
                        done_event.data.update(record=terminal_record.public_dict(), result=pending_result.public_dict(), child_started=False,
                            parent_run_id=pending_record.parent_run_id, parent_tool_call_id=pending_record.parent_tool_call_id,
                            delegation=self._delegation_record(terminal_record))
                        parent_message_id = self._parent_transcript_message_id(context)
                        if parent_message_id:
                            done_event.data["parent_message_id"] = parent_message_id
                        await context.emit_event("subagent.done", done_event.data)
                runtime.release_subagent_slot(subagent_id)
                current_task = asyncio.current_task()
                if current_task is not None:
                    runtime.release_subagent_task(subagent_id, expected_task=current_task)

        parent_metadata = metadata_from_context(context)
        parent_run_id = str(parent_metadata.get("run_id") or "")
        # The foreground batch reserves the same canonical child paths as the
        # background batch: two siblings sharing a task_name would otherwise
        # both publish as one public path and only the first could be
        # addressed.
        canonical_task_names = [
            _normalize_child_task_name(task.get("task_name") or task.get("_task_name"))
            for task in tasks
        ]
        batch_paths: set[str] = set()
        for subagent_id, canonical_task_name in zip(subagent_ids, canonical_task_names, strict=True):
            try:
                candidate_path = runtime.validate_subagent_task_registration(
                    subagent_id,
                    parent_run_id=parent_run_id,
                    canonical_task_name=canonical_task_name,
                    agent_path_segment=canonical_task_name,
                )
            except (RuntimeError, ValueError) as exc:
                return ToolResult(
                    content=f"Parallel subagents could not be registered: {exc}",
                    is_error=True,
                    status="failed",
                    display_summary="Parallel subagent registration failed",
                    result_kind="subagent",
                )
            if candidate_path in batch_paths:
                return ToolResult(
                    content=f"Agent path {candidate_path!r} is duplicated in this batch.",
                    is_error=True,
                    status="blocked",
                    display_summary="Duplicate agent task name",
                    result_kind="subagent",
                )
            batch_paths.add(candidate_path)
        worker_tasks = [asyncio.create_task(run_one(index)) for index in range(total)]
        registered_count = 0
        try:
            for index, worker_task in enumerate(worker_tasks):
                runtime.register_subagent_task(
                    subagent_ids[index],
                    worker_task,
                    parent_run_id=parent_run_id,
                    parent_tool_call_id=context.tool_call_id,
                    owner_task_id=str(getattr(context, "task_id", "") or ""),
                    session_id=str(getattr(context, "session_id", "") or ""),
                    agent_type=tasks[index].get("agent_type", "general-purpose"),
                    nickname_candidates=nickname_candidates[index],
                    prompt_summary=tasks[index]["description"],
                    input_prompt=tasks[index]["prompt"],
                    canonical_task_name=canonical_task_names[index],
                    agent_path_segment=canonical_task_names[index],
                    cancel_with_parent=_subagent_metadata(tasks[index])["cancel_with_parent"],
                    detach_from_parent=_subagent_metadata(tasks[index])["detach_from_parent"],
                    read_only=_subagent_metadata(tasks[index])["read_only"],
                    write_scope=_subagent_metadata(tasks[index])["write_scope"],
                    resume_config=_subagent_metadata(tasks[index]),
                    pending=True,
                )
                registered_count += 1
        except Exception as exc:  # noqa: BLE001
            for worker_task in worker_tasks:
                worker_task.cancel()
            for index in range(registered_count):
                runtime.release_subagent_task(
                    subagent_ids[index],
                    expected_task=worker_tasks[index],
                )
            await asyncio.gather(*worker_tasks, return_exceptions=True)
            return ToolResult(
                content=f"Parallel subagents could not be registered: {exc}",
                is_error=True,
                status="failed",
                display_summary="Parallel subagent registration failed",
                result_kind="subagent",
            )
        await asyncio.gather(*worker_tasks)

        elapsed_ms = int((time.perf_counter() - start_time) * 1000)

        parts: list[str] = []
        presentation: list[str] = []
        subtasks: list[dict[str, Any]] = []
        has_error = False
        for i, (task, result, subagent_id) in enumerate(zip(tasks, results, subagent_ids), 1):
            artifact_id = None
            if isinstance(result, Exception):
                has_error = True
                status = "failed"
                content = f"Error: {result}"
            elif isinstance(result, ToolResult):
                status = result.status or ("failed" if result.is_error else "completed")
                if result.is_error or status in {"failed", "error", "blocked", "timeout", "forbidden", "not_found"}:
                    has_error = True
                content = result.content
                artifact_id = result.artifact_id
            else:
                has_error = True
                status = "failed"
                content = str(result or "No result returned.")
            heading = f"[{i}/{total}] {task['description']} ({status})"
            parts.append(f"{heading}\nsubagent_id: {subagent_id}\n{content}")
            presentation.append(f"{heading}\n{content}")
            subtasks.append({
                "subagent_id": subagent_id,
                "status": status,
                "artifact_id": artifact_id,
            })
        statuses = {subtask["status"] for subtask in subtasks}
        overall_status = (
            "failed" if has_error
            else "completed" if statuses <= {"completed", "success"}
            else "cancelled" if statuses == {"cancelled"}
            else "partial"
        )
        return ToolResult(
            content="\n".join(parts),
            content_preview="\n".join(presentation),
            is_error=has_error,
            duration_ms=elapsed_ms,
            display_summary=f"Parallel subtasks: {total} tasks",
            result_kind="subagent",
            status=overall_status,
            runtime_metadata={"parallel_subtasks": subtasks, "delegations": [
                self._delegation_record(record) for subagent_id in subagent_ids
                if (record := runtime.get_subagent(subagent_id)) is not None
            ]},
        )

    # ------------------------------------------------------------------
    # Result formatting
    # ------------------------------------------------------------------

    @staticmethod
    def _delegation_record(record: Any) -> dict[str, Any]:
        return {"agent_id": record.subagent_id,
                "name": record.display_name, "agent_path": record.agent_path,
                "status": record.status, "started_at": record.execution_started_at,
                "accepted_at": record.accepted_at}

    def _resolve_llm(self) -> LLMAdapter | None:
        if callable(self._llm_provider):
            return self._llm_provider()
        return self._llm_provider

    def _resolve_tool_registry(self, context: ToolExecutionContext | None = None) -> ToolRegistry | None:
        if context is not None and context.tool_registry is not None:
            return context.tool_registry
        if callable(self._tool_registry_provider):
            return self._tool_registry_provider()
        return self._tool_registry_provider

    def _resolve_permission_checker(self) -> PermissionChecker | None:
        if callable(self._permission_checker_provider):
            return self._permission_checker_provider()
        return self._permission_checker_provider

    def _resolve_agent_settings(self) -> AgentSettings:
        if callable(self._agent_settings_provider):
            settings = self._agent_settings_provider()
            if isinstance(settings, AgentSettings):
                return settings
        if isinstance(self._agent_settings_provider, AgentSettings):
            return self._agent_settings_provider
        return AgentSettings(agent_mode="react")

    def _resolve_token_budget(self) -> TokenBudget:
        if callable(self._token_budget_provider):
            budget = self._token_budget_provider()
            if isinstance(budget, TokenBudget):
                return budget
        if isinstance(self._token_budget_provider, TokenBudget):
            return self._token_budget_provider
        return TokenBudget()

    @staticmethod
    def _build_permission_context(
        agent_type: str,
        parent_context: ToolExecutionContext | None,
        *,
        read_only: bool = False,
        extra_deny_rules: list[str] | None = None,
        team_mode: bool = False,
        background: bool = False,
        plan_mode_required: bool = False,
        requested_mode: str = "",
        agent_triggers_enabled: bool = False,
        execution_profile: AgentExecutionProfile | None = None,
    ) -> PermissionContext:
        return build_subagent_permission_context(
            agent_type,
            parent_context,
            read_only=read_only,
            extra_deny_rules=extra_deny_rules,
            team_mode=team_mode,
            background=background,
            plan_mode_required=plan_mode_required,
            requested_mode=requested_mode,
            agent_triggers_enabled=agent_triggers_enabled,
            execution_profile=execution_profile,
        )

    @staticmethod
    def _is_recursive_subagent_call(context: ToolExecutionContext | None) -> bool:
        if context is None:
            return False
        permission = context.permission
        if resolve_agent_execution_profile(permission, context.metadata) is not None:
            return True
        # Legacy/durable fallback for runs created before execution profiles
        # were persisted.  New authorization decisions are made from the
        # resolved profile in ``execute`` rather than these identity strings.
        if str(permission.source or "").startswith(("subagent:", "teammate:")):
            return True
        if "task" in permission.tool_deny_rules:
            return True
        return str(context.task_id or "").startswith("subagent-")

    @staticmethod
    def _build_subagent_prompt(
        agent_type: str,
        prompt: str,
        *,
        workspace_root: str | Path | None = None,
    ) -> str:
        return build_subagent_prompt(
            agent_type,
            prompt,
            get_custom_agent=lambda name: get_custom_agent(name, workspace_root),
        )

    @staticmethod
    def _metadata_from_context(context: ToolExecutionContext | None) -> dict[str, Any]:
        return metadata_from_context(context)

    @staticmethod
    def _build_subagent_context_builder(
        *,
        context: ToolExecutionContext | None,
        token_budget: TokenBudget,
        agent_settings: AgentSettings,
        llm: LLMAdapter | None = None,
        workspace_root: str | Path | None = None,
        developer_instructions: str | None = None,
        include_skill_instructions: bool = True,
        personality: str | None = None,
        skill_manager: Any = None,
        skill_config: dict[str, Any] | None = None,
        role_features: Any = None,
        source_agent_role: bool = False,
        inherited_user_instructions: str | None = None,
    ) -> ContextBuilder:
        # A worker cannot see the parent conversation. Its delegated
        # prompt is self-contained, while ContextBuilder still loads workspace
        # instructions normally. Copying history leaks sibling objectives.
        return ContextBuilder(
            token_budget=token_budget,
            agent_settings=agent_settings,
            llm=llm,
            workspace_root=workspace_root,
            developer_instructions=developer_instructions,
            include_skill_instructions=include_skill_instructions,
            personality=personality,
            skill_manager=skill_manager,
            skill_config=skill_config,
            role_features=role_features,
            source_agent_role=source_agent_role,
            inherited_user_instructions=inherited_user_instructions,
        )
