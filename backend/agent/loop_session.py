"""Session-scoped helpers used by the Agent runtime.

These functions own environment projection, provider adapter limits, MCP
    registry inspection. Callers that need
one of these capabilities import its owning module directly; ``loop.py`` keeps
only the public turn entrypoint and session-context facade.
"""

from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from backend.agent.message import AgentEvent
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.permissions.context import PermissionContext
from backend.tools.toolset_runtime import resolve_context_toolset_policy
from backend.tools.toolsets import ToolsetPolicy


@dataclass
class AgentLoopSessionContext:
    """Per-session runtime dependencies bag."""

    skill_manager: Any | None = None
    permission_context: PermissionContext | None = None
    workspace_root: Path | None = None
    session_id: str = ""
    task_id: str = ""
    task_manager: Any | None = None
    background_manager: Any | None = None
    terminal_manager: Any | None = None
    permission_grants: Any | None = None
    # Host-owned lifecycle capability. The core borrows it for one turn and
    # never owns or shuts it down.
    lifecycle_runtime: Any | None = None
    # A mutable session owner may change model/tool selection between provider
    # boundaries; the loop borrows that owner instead of freezing a copy.
    agent_session: Any | None = None
    cancel_event: asyncio.Event | None = None
    stream_callback: Callable[[str], None] | None = None
    emit_event: Callable[[AgentEvent], None] | None = None
    metadata: dict[str, Any] | None = None
    run_context: RunContext | None = None
    deadline_controller: Any | None = None

def prepare_turn_state(
    state: AgentState,
    *,
    settings: Any,
    user_message: str,
    max_iterations: int,
) -> None:
    """Reset exactly the ephemeral fields owned by a new user turn.

    QueryEngine calls this for the canonical path; direct loop callers use the
    same function as a compatibility adapter. Keeping one reset contract avoids
    state leaking or being cleared twice as lifecycle ownership moves outward.
    """
    state.user_message = user_message
    state.max_iterations = max_iterations
    state.iterations = 0
    state.recovery_iterations = 0
    state.total_retries = 0
    state.provider_continuation_recovery_count = 0
    state.budget_warning_emitted = False
    state.ui_tool_started_at.clear()
    state.max_total_retries = max(0, int(getattr(settings, "turn_error_budget", 0) or 0))
    state.disabled_tools.clear()
    state.stop_hook_feedback_count = 0
    state.max_output_recovery_count = 0
    state.max_output_partial_text = ""
    state.max_output_no_progress_count = 0
    state.max_output_last_partial_text = ""
    state.reactive_compaction_attempted = False
    state.terminal_status = None
    # A turn must not inherit the previous turn's stop decision: iteration
    # admission terminates immediately on any truthy stopped_reason, so a host
    # that reuses one AgentState across turns (sdk.py and QuerySubmission.state
    # both accept a caller-supplied state) would get a turn that never calls the
    # provider and reports the previous turn's reply as completed.
    state.stopped_reason = None
    state.reply = ""
    state.clear_transition()
    if not isinstance(getattr(state, "prompt_context", None), dict):
        state.prompt_context = {}
    else:
        for ephemeral_key in (
            "delivered_parent_notification_ids",
            "delivered_swarm_message_claims",
            "hook_initial_user_message",
            "hook_watch_paths",
        ):
            state.prompt_context.pop(ephemeral_key, None)


def collect_mcp_instructions(manager: Any | None = None) -> dict[str, str]:
    """Read instructions from the manager owned by this session."""
    return manager.get_server_instructions() if manager is not None else {}


def mcp_registry_version(manager: Any | None = None) -> int:
    """Read the session's MCP generation for schema cache invalidation."""
    return manager.registry_version if manager is not None else 0


def active_toolset_policy_for_context(
    *,
    permission_context: PermissionContext,
    session_policy: ToolsetPolicy | None = None,
    metadata: dict[str, Any] | None = None,
) -> Any | None:
    # MiniCode has one canonical model-facing tool surface. Protocol-specific
    # names are translated at an external boundary, never selected by a run.
    return resolve_context_toolset_policy(
        permission_context,
        metadata,
        session_policy=session_policy or ToolsetPolicy.default(),
        prefer_active=False,
    )


def populate_prompt_context(
    *,
    state: AgentState,
    metadata: dict[str, Any],
    workspace_root: Path | None,
    permission_context: PermissionContext,
    run_context: RunContext | None = None,
) -> None:
    """Expose volatile runtime context to the next user-turn prompt block."""

    prompt_context = getattr(state, "prompt_context", None)
    if not isinstance(prompt_context, dict):
        prompt_context = {}
        state.prompt_context = prompt_context

    if session_id := str(
        metadata.get("session_id") or metadata.get("minicode_session_id") or ""
    ).strip():
        prompt_context["session_id"] = session_id
    if conversation_id := str(metadata.get("conversation_id") or "").strip():
        prompt_context["conversation_id"] = conversation_id

    environment = prompt_context.get("environment")
    if not isinstance(environment, dict):
        environment = {}
    cwd = str(workspace_root or "")
    environment["cwd"] = cwd
    projectless = metadata.get("projectless_context")
    if isinstance(projectless, dict) and projectless.get("output_directory") and projectless.get("browser_root"):
        prompt_context["projectless_context"] = dict(projectless)
    for key in ("primary_file", "active_tab_path"):
        value = str(metadata.get(key) or "").strip()
        if value:
            environment[key] = value
        else:
            environment.pop(key, None)
    if workspace_root is not None:
        environment["workspace_roots"] = [str(projectless["browser_root"])] if isinstance(projectless, dict) and projectless.get("browser_root") else [str(workspace_root)]
    else:
        environment["workspace_roots"] = []
    user_directories = {
        name: str(os.environ.get(env_name) or "").strip()
        for name, env_name in {
            "desktop": "MINICODE_DESKTOP_DIR",
            "documents": "MINICODE_DOCUMENTS_DIR",
            "downloads": "MINICODE_DOWNLOADS_DIR",
        }.items()
        if str(os.environ.get(env_name) or "").strip()
    }
    environment["user_directories"] = user_directories

    permission = environment.get("permission")
    if not isinstance(permission, dict):
        permission = {}
    mode = str(getattr(permission_context, "mode", "") or "confirm")
    if mode == "bypass":
        file_system_type = "unrestricted"
    elif mode == "plan":
        file_system_type = "read_only"
    elif workspace_root is not None:
        file_system_type = "workspace"
    else:
        file_system_type = "computer"
    permission.update(
        {
            "mode": mode,
            "source": str(getattr(permission_context, "source", "") or "runtime"),
            "workspace_scope": str(
                getattr(permission_context, "workspace_scope", "")
                or ("project" if workspace_root else "computer")
            ),
            "file_system_type": file_system_type,
        }
    )
    environment["permission"] = permission
    primary_env = None
    is_remote_env = False
    if run_context is not None and run_context.turn_environments is not None:
        from backend.workspace.executor_paths import ExecutorPath

        primary_env = run_context.turn_environments.primary()
        is_remote_env = primary_env is None or bool(primary_env.is_remote)
        environment["cwd"] = ExecutorPath.parse(primary_env.selection.cwd).native if primary_env is not None else ""
        environment["workspace_roots"] = [ExecutorPath.parse(root).native for root in primary_env.config.workspace_roots] if primary_env is not None else []
        shell = primary_env.shell if primary_env is not None else None
        environment["shell"] = shell["name"] if shell is not None else ""
        environment["platform"] = primary_env.peer_info.get("platformOs") if primary_env is not None else None
        if is_remote_env:
            environment["user_directories"] = {}
            for key in ("primary_file", "active_tab_path"):
                environment.pop(key, None)
            prompt_context.pop("projectless_context", None)

    plan_paths = list((getattr(permission_context, "filesystem_constraints", {}) or {}).get("plan_files", []))
    if mode == "plan" and len(plan_paths) == 1:
        plan_file_path = str(plan_paths[0])
        prompt_context["plan_file_path"] = plan_file_path
        scope = getattr(permission_context, "environment_scope", None)
        if is_remote_env:
            # Never stat host filesystem for a remote executor path.
            prompt_context.pop("plan_file_exists", None)
            plan_writable = (
                bool(scope.resolve_access(plan_file_path).can_write)
                if scope is not None
                else True
            )
        else:
            plan_path_obj = Path(plan_file_path).expanduser()
            try:
                prompt_context["plan_file_exists"] = plan_path_obj.exists()
            except OSError:
                prompt_context["plan_file_exists"] = False
            if scope is not None:
                plan_writable = scope.resolve_access(plan_file_path).can_write
            else:
                has_symlink = False
                for candidate in (plan_path_obj, *plan_path_obj.parents):
                    try:
                        if candidate.is_symlink():
                            has_symlink = True
                            break
                    except OSError:
                        break
                plan_writable = not has_symlink
                for raw_denied in (getattr(permission_context, "filesystem_constraints", {}) or {}).get("denylist", []):
                    try:
                        if plan_path_obj.resolve().is_relative_to(Path(str(raw_denied)).expanduser().resolve()):
                            plan_writable = False
                            break
                    except (OSError, ValueError):
                        continue
        prompt_context["plan_file_writable"] = bool(plan_writable)
    else:
        prompt_context.pop("plan_file_path", None)
        prompt_context.pop("plan_file_exists", None)
        prompt_context.pop("plan_file_writable", None)
    prompt_context["environment"] = environment
    agent_mode = str(
        metadata.get("agent_mode") or "build"
    ).strip().lower()
    if metadata.get("code_review"):
        agent_mode = "build"
    if agent_mode == "subagent":
        agent_mode = str(metadata.get("agent_role") or "").removeprefix("subagent:")
    prompt_context["agent_mode"] = (
        agent_mode if agent_mode in {"build", "plan", "review", "explore"} else "build"
    )
    raw_collab_mode = str(metadata.get("collaboration_mode") or "").strip().lower()
    conversational_plan = prompt_context["agent_mode"] == "plan" or raw_collab_mode == "plan"
    prompt_context["collaboration_mode"] = "plan" if conversational_plan else "default"
    raw_collab_instructions = metadata.get("collaboration_mode_developer_instructions")
    if isinstance(raw_collab_instructions, str):
        prompt_context["collaboration_mode_developer_instructions"] = raw_collab_instructions
    else:
        prompt_context.pop("collaboration_mode_developer_instructions", None)
    for flag in ("record_collaboration_mode", "update_plan_enabled"):
        if isinstance(metadata.get(flag), bool):
            prompt_context[flag] = metadata[flag]
    # Legacy permission planning owns a writable plan file. The composer mode
    # is Codex's conversational plan and never changes this permission profile.
    explicit_agent_mode = "agent_mode" in metadata or "collaboration_mode" in metadata
    prompt_context["collaboration_plan_style"] = (
        "conversational" if conversational_plan or (explicit_agent_mode and mode != "plan") else "permission"
    )
    prompt_context["previous_turn_aborted"] = bool(
        (
            run_context.previous_turn_aborted
            if run_context is not None
            else metadata.get("previous_turn_aborted")
        )
        or metadata.get("turn_aborted")
    )
    if run_context is not None and run_context.model_execution is not None:
        from backend.agents.source_roles import source_agent_options
        if not source_agent_options(run_context.model_execution.config)["interrupt_message"]:
            prompt_context["previous_turn_aborted"] = False
    # Keep the query-source identity in the durable turn context so
    # ContextBuilder can apply Claude Code's main-thread-only time-based
    # microcompact rule without inspecting transport metadata at provider
    # boundaries.  Subagents/side queries are filtered by their explicit role.
    prompt_context["query_source"] = str(
        metadata.get("query_source") or "user"
    ).strip() or "user"
    prompt_context["agent_role"] = str(
        metadata.get("agent_role") or "main"
    ).strip() or "main"
    prompt_context["conversation_type"] = metadata.get("conversation_type", "main")
    prompt_context["parent_conversation_id"] = metadata.get("parent_conversation_id")
    resume_claims = metadata.get("_resume_mailbox_claims")
    if (
        isinstance(resume_claims, list)
        and resume_claims
        and not prompt_context.get("delivered_swarm_message_claims")
    ):
        prompt_context["delivered_swarm_message_claims"] = list(resume_claims)
