"""Private Guardian sessions use the existing QueryEngine and real OS sandbox."""
from __future__ import annotations

import asyncio
import base64
import json
import time
from io import BytesIO
from dataclasses import dataclass, replace
from copy import deepcopy
from pathlib import Path
from typing import Any
from uuid import uuid4

from backend.agent.context import ContextBuilder, clone_context_builder
from backend.async_cleanup import raise_collected_errors
from backend.agent.guardian.contract import GuardianReviewError
from backend.agent.guardian.config import reviewer_permission_profile
from backend.agent.guardian.context import GuardianCheckpointRecoveryNeeded, GuardianParentCheckpoint
from backend.agent.guardian.prompt import GuardianPrompt, FOLLOWUP_REMINDER
from backend.agent.loop_session import AgentLoopSessionContext
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.hooks.manager import HookManager
from backend.llm.base import LLMMessage, estimate_llm_context_tokens
from backend.media_types import media_type_for_path
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, PermissionDecision
from backend.services.llm_adapter_factory import create_session_llm
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.code_execution import ToolExecTool, ToolWaitTool
from backend.tools.command_tool import RunCommandTool
from backend.tools.monitor_tool import MonitorTool
from backend.tools.registry import ToolRegistry

REVIEWER_TOOLS = frozenset({"run_command", "monitor", "view_image", "tool_exec", "tool_wait"})
CONVERSATION_HISTORY_REVIEWER_TOOLS = frozenset({"user_message.search_messages", "user_message.read_messages"})


def conversation_history_tools_enabled(config: Any) -> bool:
    flags = getattr(config, "feature_flags", None)
    if flags is None:
        return False
    return bool(
        flags.enabled("guardian_conversation_history_tools", False)
        and flags.enabled("apps", False)
    )


def _guardian_recorded_items_enabled(parent_context: Any, fallback_config: Any) -> bool:
    parent_exec = getattr(parent_context, "model_execution", None)
    for cfg in (getattr(parent_exec, "config", None), fallback_config):
        flags = getattr(cfg, "feature_flags", None)
        if flags is not None and callable(getattr(flags, "enabled", None)):
            return bool(flags.enabled("guardian_recorded_items", False))
    return False


def _strip_executed_tool_calls(item: dict[str, Any]) -> dict[str, Any]:
    """Mirror `raw_item.clear_executed_tool_calls()` before observer forwarding."""
    sanitized = deepcopy(item)
    for key in ("executed_tool_calls", "executedToolCalls"):
        sanitized.pop(key, None)
    return sanitized


class GuardianConversationHistoryTool(BaseTool):
    """Read-only owner conversation history lookup gated by GuardianConversationHistoryTools + Apps."""

    permission = PermissionLevel.AUTO
    read_only = True

    def __init__(self, tool_name: str, config: Any) -> None:
        self.name = tool_name
        self._config = config
        if tool_name == "user_message.search_messages":
            self.description = "Search the owner's local conversation history for prior user messages."
        else:
            self.description = "Read bounded user messages from a conversation in the owner's local history."

    def get_schema(self) -> ToolSchema:
        if self.name == "user_message.search_messages":
            return ToolSchema(
                self.name,
                self.description,
                {
                    "type": "object",
                    "additionalProperties": False,
                    "properties": {
                        "query": {"type": "string"},
                        "limit": {"type": "integer", "minimum": 1, "maximum": 20},
                    },
                    "required": ["query"],
                },
            )
        return ToolSchema(
            self.name,
            self.description,
            {
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "conversation_id": {"type": "string"},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 50},
                },
                "required": ["conversation_id"],
            },
        )

    async def execute(self, args: dict[str, Any], context=None) -> ToolResult:
        if not conversation_history_tools_enabled(self._config):
            return ToolResult("Conversation history is disabled on the parent", is_error=True)
        from backend.async_cleanup import to_thread_cancel_safe
        from backend.conversations.repository import get_conversation_repository

        repo = get_conversation_repository()
        if self.name == "user_message.search_messages":
            query = str(args.get("query") or "").strip()
            limit = max(1, min(20, int(args.get("limit") or 10)))
            if not query:
                return ToolResult("Missing query argument", is_error=True)
            matches = await to_thread_cancel_safe(repo.directory.search_threads_fts, query)
            rows = []
            for entry in (matches or [])[:limit]:
                summary = entry.get("summary")
                rows.append({
                    "conversation_id": str(getattr(summary, "id", "") or ""),
                    "title": str(getattr(summary, "title", "") or ""),
                    "snippet": str(entry.get("snippet") or entry.get("preview") or "")[:500],
                })
            payload_str = json.dumps({"results": rows}, ensure_ascii=False)
        else:
            conversation_id = str(args.get("conversation_id") or "").strip()
            limit = max(1, min(50, int(args.get("limit") or 20)))
            if not conversation_id:
                return ToolResult("Missing conversation_id argument", is_error=True)
            try:
                detail = await to_thread_cancel_safe(repo.get, conversation_id)
            except Exception as exc:
                return ToolResult(f"Failed to read conversation history: {exc}", is_error=True)
            if detail is None:
                return ToolResult(f"Conversation '{conversation_id}' not found", is_error=True)
            messages = [
                {
                    "id": str(getattr(msg, "id", "") or ""),
                    "role": str(getattr(msg, "role", "") or ""),
                    "content": str(getattr(msg, "content", "") or "")[:2_000],
                }
                for msg in list(getattr(detail, "messages", ()) or ())
                if getattr(msg, "role", None) == "user"
            ][-limit:]
            payload_str = json.dumps({"conversation_id": conversation_id, "messages": messages}, ensure_ascii=False)
        from backend.agent.guardian.config import resolve_auto_review_config
        from backend.tools.command_support import truncate_output_to_token_budget

        auto_review_cfg = resolve_auto_review_config(self._config)
        max_tokens = auto_review_cfg.conversation_history_max_output_tokens
        parent_limit = getattr(self._config, "tool_output_token_limit", None)
        if isinstance(parent_limit, int) and not isinstance(parent_limit, bool) and parent_limit > 0:
            max_tokens = min(max_tokens, parent_limit)
        bounded, _orig, _truncated = truncate_output_to_token_budget(payload_str, max_tokens)
        return ToolResult(bounded)


@dataclass
class GuardianInputMessage(LLMMessage):
    guardian_parts: tuple[str, ...] = ()

    def user_text_parts(self) -> list[str]:
        return list(self.guardian_parts)


def guardian_input_messages(items):
    """Keep native inter-agent evidence between ordered user text blocks."""
    messages = []
    text_parts = []
    for item in items:
        if isinstance(item, str):
            text_parts.append(item)
            continue
        if text_parts:
            messages.append(GuardianInputMessage(role="user", content="\n".join(text_parts), guardian_parts=tuple(text_parts)))
            text_parts = []
        if item.get("type") == "input_image":
            image_url = item.get("image_url")
            if isinstance(image_url, str) and ";base64," in image_url:
                prefix, data = image_url.split(";base64,", 1)
                messages.append(
                    LLMMessage(
                        role="user",
                        content="",
                        images=[
                            {
                                "media_type": prefix.removeprefix("data:"),
                                "data": data,
                                **(
                                    {"detail": item["detail"]}
                                    if item.get("detail") is not None
                                    else {}
                                ),
                            }
                        ],
                    )
                )
            else:
                # Preserve non-data-URI images (e.g. file_id or remote HTTPS URL)
                # as native provider items instead of crashing on split().
                messages.append(LLMMessage(role="user", provider_items=[deepcopy(item)]))
            continue
        messages.append(LLMMessage(role="assistant", provider_items=[deepcopy(item)]))
    if text_parts:
        messages.append(GuardianInputMessage(role="user", content="\n".join(text_parts), guardian_parts=tuple(text_parts)))
    return messages


class GuardianContextBuilder(ContextBuilder):
    def __init__(self, *, policy: str, node_repl_policy: str = "", **kwargs):
        super().__init__(include_skill_instructions=False, **kwargs)
        self.policy = policy
        self.node_repl_policy = node_repl_policy
        self.pending_parts: tuple[str | dict[str, Any], ...] = ()
        self.followup_reminder = False
        self.parent_checkpoint: GuardianParentCheckpoint | None = None
        self.checkpoint_recovery_requested = False
        self.fresh_checkpoint_input = False
        self.reviewer_tool_schemas: list[dict[str, Any]] = []
        self.last_admitted_node_repl_response_sequence = 0
        self.pending_node_repl_evidence_admission: tuple[str, int] | None = None

    def base_system_prompt(self, state) -> str:
        return self.policy

    async def prepare_system_prompt(self, state) -> str:
        return self.policy

    async def _ensure_environment_project_instructions(self) -> None:
        # The reviewer receives the issuer's instruction evidence in its action.
        return

    def _get_project_guidelines(self, *args, **kwargs) -> str:
        # The issuing host supplies applied instruction evidence, and Source
        # Guardian does not load a second Skill/plugin/parent prompt bundle.
        return ""

    def _has_followup_reminder(self) -> bool:
        return any(
            msg.role == "developer" and msg.content == FOLLOWUP_REMINDER
            for msg in self._history_store.messages
        )

    def ensure_followup_reminder(self) -> bool:
        """Append FOLLOWUP_REMINDER to history once on subsequent reviews (preserving prefix KV cache)."""
        if not self.followup_reminder or self._has_followup_reminder():
            return False
        reminder = LLMMessage(role="developer", content=FOLLOWUP_REMINDER)
        self._history_store.append(reminder, raw_content=FOLLOWUP_REMINDER)
        return True

    async def start_turn(self, user_message: str, state) -> LLMMessage:
        self.ensure_followup_reminder()
        self.ensure_node_repl_policy()
        messages = guardian_input_messages(self.pending_parts or (user_message,))
        for message in messages:
            self._history_store.append(message, raw_content=message.content)
        self.pending_parts = ()
        return messages[-1]

    def ensure_node_repl_policy(self) -> None:
        if not self.node_repl_policy:
            return
        from backend.llm.native_compaction import native_compaction_windows

        for message in self._history_store.messages:
            if message.role == "developer" and message.content == self.node_repl_policy:
                return
            items = [item for window in native_compaction_windows(message) for item in window["output"]]
            items.extend(item for item in message.provider_items or () if isinstance(item, dict))
            if any(item.get("type") == "message" and item.get("role") == "developer" and any(
                part.get("type") == "input_text" and part.get("text") == self.node_repl_policy
                for part in item.get("content", ()) if isinstance(part, dict)) for item in items):
                return
        message = LLMMessage(role="developer", content=self.node_repl_policy,
            content_kind="guardian.node_repl_policy",
            content_metadata={"provenance": {"type": "harness", "hook": False}})
        self._history_store.append(message, raw_content=message.content)

    def admit_node_repl_evidence(self, *, boundary_input, history_start: int, history_end: int, capture_snapshot) -> None:
        # QueryEngine invokes its actual admission committer after the complete
        # user history/evidence append succeeds. A rolled-back start_turn must
        # not move this cursor merely because messages were briefly prepared.
        pending = self.pending_node_repl_evidence_admission
        context = self._tool_execution_context
        if pending is not None and context is not None and pending[0] == context.turn_id and any(
            isinstance(message, GuardianInputMessage) and any(part in {">>> TRANSCRIPT START\n", ">>> TRANSCRIPT DELTA START\n"}
                for part in message.guardian_parts) for message in self._history[history_start:history_end]):
            self.last_admitted_node_repl_response_sequence = max(self.last_admitted_node_repl_response_sequence, pending[1])
            self.pending_node_repl_evidence_admission = None

    def _render_prompt_messages(self, state, workspace_root=None, prompt_parts=None):
        return [LLMMessage(role="system", content=self.policy), *self._history_store.messages]

    async def build(self, user_message, state=None, *, allow_time_based_microcompact=True):
        if not isinstance(user_message, AgentState):
            await self.start_turn(user_message, state)
        self._history_store.ensure_timestamps()
        active = user_message if isinstance(user_message, AgentState) else state
        return self._render_prompt_messages(active)

    @property
    def token_usage(self) -> int:
        messages = self._render_prompt_messages(None)
        if self.followup_reminder and not self._has_followup_reminder():
            messages = [*messages, LLMMessage(role="developer", content=FOLLOWUP_REMINDER)]
        return estimate_llm_context_tokens(messages)

    def needs_compaction(self, *args, **kwargs) -> bool:
        # Source skips startup compaction for one fresh captured checkpoint;
        # final admission must fit the full action around that fixed state.
        if self.parent_checkpoint is not None and self.fresh_checkpoint_input:
            return False
        return super().needs_compaction(*args, **kwargs)

    async def compact(self, *args, **kwargs):
        if self.parent_checkpoint is not None:
            self.checkpoint_recovery_requested = True
            raise GuardianCheckpointRecoveryNeeded()
        # Without a parent checkpoint Source may compact this reviewer's own
        # real provider history; the fixed policy remains the startup prefix.
        return await super().compact(*args, **kwargs)


class GuardianPermissionChecker(PermissionChecker):
    def __init__(self, settings, workspace_root=None, *, allowed_tools=REVIEWER_TOOLS):
        super().__init__(settings, workspace_root)
        self._allowed_tools = frozenset(allowed_tools)

    def with_workspace_root(self, workspace_root):
        return type(self)(self._settings, workspace_root, allowed_tools=self._allowed_tools)

    def capability_available(self, tool_name, *, context=None, tool=None):
        allowed = tool_name in self._allowed_tools
        return allowed, "" if allowed else "Tool is outside Source Guardian's reviewer tool policy"

    def evaluate(self, tool_name, args=None, *, context=None, tool=None):
        allowed, reason = self.capability_available(tool_name, context=context, tool=tool)
        return PermissionDecision(PermissionLevel.AUTO if allowed else PermissionLevel.ALWAYS_DENY,
            "allow" if allowed else "deny", allowed, reason, "auto" if allowed else "deny",
            "guardian_reviewer", "source_read_only_tool_policy", "low", {"workspace_scope": "project"}, "call")


class GuardianCommandTool(RunCommandTool):
    permission = PermissionLevel.AUTO
    requires_unified_exec = True

    def __init__(self, artifacts, sandbox_policy):
        super().__init__(artifacts)
        self.review_sandbox_policy = sandbox_policy

    def check_permission(self, args=None, context=None):
        return PermissionLevel.AUTO

    def capture_exec_policy(self, request, context, permission):
        values = request.argument_values()
        if (
            values.get("sandbox_permissions", "use_default") != "use_default"
            or values.get("with_escalated_permissions") is True
        ):
            raise ValueError("Guardian commands cannot request sandbox escalation")
        scope = permission.environment_scope
        if scope is not None:
            scope = replace(scope, permission_profile=reviewer_permission_profile(scope.permission_profile))
            cwd = scope.resolve_path(values.get("cwd") or scope.cwd_uri)
            if not scope.resolve_access(cwd.uri).can_read:
                raise ValueError("Guardian's read-only policy denies the requested working directory")
        readonly = replace(permission, mode="confirm", approval_policy="never", sandbox_mode="read-only",
            allow_unsandboxed_commands=False, additional_permissions=None, environment_scope=scope)
        return super().capture_exec_policy(request, replace(context, permission=readonly,
            sandbox_policy=self.review_sandbox_policy, allow_network=False), readonly)

    def _resolve_cwd(self, cwd, context, *, allow_workspace_escape=False):
        resolved = super()._resolve_cwd(cwd, context, allow_workspace_escape=True)
        if context.turn_environment is None and resolved is not None:
            if self.review_sandbox_policy is None:
                raise ValueError("Guardian's read-only policy requires a sandbox policy for local working directory access")
            if not self.review_sandbox_policy.resolve(cwd=resolved).resolve_access(resolved).can_read:
                raise ValueError("Guardian's read-only policy denies the requested working directory")
        return resolved

    async def execute(self, args, context=None):
        if (
            args.get("with_escalated_permissions") is True
            or args.get("sandbox_permissions", "use_default") != "use_default"
        ):
            return self._error_result("Guardian commands cannot request sandbox escalation")
        scope = context.permission.environment_scope if context is not None and context.permission is not None else None
        if scope is not None:
            scope = replace(scope, permission_profile=reviewer_permission_profile(scope.permission_profile))
        readonly_permission = replace(
            context.permission,
            mode="confirm",
            approval_policy="never",
            sandbox_mode="read-only",
            allow_unsandboxed_commands=False,
            additional_permissions=None,
            environment_scope=scope,
        )
        readonly = replace(
            context,
            sandbox_policy=self.review_sandbox_policy,
            allow_network=False,
            permission=readonly_permission,
        )
        return await super().execute(args, readonly)


class GuardianViewImageTool(BaseTool):
    name = "view_image"
    permission = PermissionLevel.AUTO
    read_only = True
    requires_execution_environment = True
    workspace_path_fields = ("path",)
    description = "View a local image file from the filesystem when visual inspection is needed."

    def __init__(self, sandbox_policy):
        self.review_sandbox_policy = sandbox_policy

    def get_schema(self):
        return ToolSchema(self.name, self.description, {"type": "object", "additionalProperties": False,
            "properties": {"path": {"type": "string"}, "detail": {"type": "string", "enum": ["high", "original"]}}, "required": ["path"]})

    async def execute(self, args, context=None):
        from backend.async_cleanup import to_thread_cancel_safe
        from backend.tools.file_tools_common import MAX_FILE_READ_BYTES
        from backend.tools.view_image import (
            VIEW_IMAGE_UNSUPPORTED_MESSAGE,
            context_supports_image_inputs,
            context_supports_original_image_detail,
            normalize_view_image_detail,
            resolve_view_image_detail,
            verify_and_classify_image,
        )
        from backend.workspace.executor_service import ExecutorWorkspaceService, uses_executor_io

        if not context_supports_image_inputs(context):
            return ToolResult(VIEW_IMAGE_UNSUPPORTED_MESSAGE, is_error=True)

        path_value = str(args.get("path") or "").strip()
        if not path_value:
            return ToolResult("Missing path argument", is_error=True)

        try:
            requested_detail = normalize_view_image_detail(args.get("detail"))
        except ValueError as exc:
            return ToolResult(str(exc), is_error=True)

        effective_detail = resolve_view_image_detail(
            requested_detail,
            supports_original=context_supports_original_image_detail(context),
        )

        if uses_executor_io(context):
            scope = context.permission.environment_scope if context.permission is not None else None
            if scope is None:
                return ToolResult("Guardian's read-only policy requires an environment permission scope", is_error=True)
            readonly_scope = replace(scope, permission_profile=reviewer_permission_profile(scope.permission_profile))
            readonly = replace(context, permission=replace(context.permission, environment_scope=readonly_scope))
            try:
                async with ExecutorWorkspaceService(readonly) as service:
                    path = service.resolve(path_value)
                    if not readonly_scope.resolve_access(path.uri).can_read:
                        return ToolResult("Guardian's read-only policy denies this image path", is_error=True)
                    metadata = await service.metadata(path)
                    if metadata is None:
                        return ToolResult(
                            f"unable to locate image at `{path.native}`: file does not exist",
                            is_error=True,
                        )
                    if not metadata.get("isFile"):
                        return ToolResult(
                            f"image path `{path.native}` is not a file",
                            is_error=True,
                        )
                    size = int(metadata.get("size") or 0)
                    if size > MAX_FILE_READ_BYTES:
                        return ToolResult(
                            f"Image is too large ({size} bytes); limit is {MAX_FILE_READ_BYTES} bytes",
                            is_error=True,
                        )
                    image_bytes = await service.read_bytes(path)
                    display = path.native
            except Exception as exc:
                return ToolResult(f"unable to read image at `{path_value}`: {exc}", is_error=True)
        else:
            if self.review_sandbox_policy is None:
                return ToolResult(
                    "Guardian's read-only policy requires a sandbox policy for local image access",
                    is_error=True,
                )
            path = Path(path_value).expanduser()
            if not path.is_absolute():
                workspace_root = context.workspace_root if context is not None else None
                if workspace_root is None:
                    return ToolResult(
                        "Workspace root is required to resolve a relative image path",
                        is_error=True,
                    )
                path = workspace_root / path
            cwd_for_policy = (context.workspace_root if context is not None else None) or path.parent
            if not self.review_sandbox_policy.resolve(cwd=cwd_for_policy).resolve_access(path).can_read:
                return ToolResult("Guardian's read-only policy denies this image path", is_error=True)
            try:
                if not path.exists():
                    return ToolResult(
                        f"unable to locate image at `{path}`: file does not exist",
                        is_error=True,
                    )
                if not path.is_file():
                    return ToolResult(
                        f"image path `{path}` is not a file",
                        is_error=True,
                    )
                size = path.stat().st_size
                if size > MAX_FILE_READ_BYTES:
                    return ToolResult(
                        f"Image is too large ({size} bytes); limit is {MAX_FILE_READ_BYTES} bytes",
                        is_error=True,
                    )
                image_bytes = await to_thread_cancel_safe(path.read_bytes)
            except OSError as exc:
                return ToolResult(f"unable to read image at `{path}`: {exc}", is_error=True)
            display = str(path)

        if len(image_bytes) > MAX_FILE_READ_BYTES:
            return ToolResult(
                f"Image is too large ({len(image_bytes)} bytes); limit is {MAX_FILE_READ_BYTES} bytes",
                is_error=True,
            )

        try:
            image_type = await to_thread_cancel_safe(
                verify_and_classify_image,
                image_bytes,
                fallback_path=display,
            )
        except ValueError as exc:
            return ToolResult(str(exc), is_error=True)

        return ToolResult(
            content=f"Loaded image: {display}",
            images=[
                {
                    "data": base64.b64encode(image_bytes).decode("ascii"),
                    "media_type": image_type,
                    "detail": effective_detail,
                }
            ],
        )


class GuardianRuntime:
    """One standard harness session, shared only by its Source reviewer pool."""
    def __init__(self, *, parent_snapshot, config, policy: str, sandbox_policy, artifacts: ArtifactStore, conversation_id: str,
        node_repl_policy: str = "",
        seed_context: GuardianContextBuilder | None = None,
        parent_checkpoint: GuardianParentCheckpoint | None = None, llm_factory=create_session_llm):
        from backend.agent.query_engine import AgentSession

        self.config = config
        self.sandbox_policy = sandbox_policy
        self.workspace_root = sandbox_policy.workspace_root if sandbox_policy is not None else None
        self.id = f"guardian_{uuid4().hex}"
        self.conversation_id = conversation_id
        self.llm = llm_factory(config, model_override=config.llm.model,
            provider_override=parent_snapshot.provider, model_runtime=parent_snapshot.model_runtime)
        self.model_execution = ModelExecutionSnapshot.capture(config, self.llm)
        self.context_builder = (clone_context_builder(seed_context) if seed_context is not None else GuardianContextBuilder(policy=policy,
            node_repl_policy=node_repl_policy,
            token_budget=config.token_budget, agent_settings=config.agent, llm=self.llm,
            workspace_root=self.workspace_root, conversation_id=self.id))
        self.context_builder.bind_llm(self.llm)
        self.context_builder.parent_checkpoint = parent_checkpoint
        if seed_context is None and parent_checkpoint is not None:
            checkpoint_message = parent_checkpoint.model_message()
            self.llm.validate_context([checkpoint_message])
            self.context_builder._history_store.append(checkpoint_message)
        registry = ToolRegistry()
        registry.register(GuardianCommandTool(artifacts, sandbox_policy))
        registry.register(MonitorTool())
        registry.register(GuardianViewImageTool(sandbox_policy))
        registry.register(ToolExecTool())
        registry.register(ToolWaitTool())
        allowed_tools = set(REVIEWER_TOOLS)
        if conversation_history_tools_enabled(config):
            for history_tool_name in sorted(CONVERSATION_HISTORY_REVIEWER_TOOLS):
                registry.register(GuardianConversationHistoryTool(history_tool_name, config))
                allowed_tools.add(history_tool_name)
        self.context_builder.reviewer_tool_schemas = registry.get_schemas()
        checker = GuardianPermissionChecker(config.permissions, self.workspace_root, allowed_tools=allowed_tools)
        self.session = AgentSession(llm=self.llm, tool_registry=registry, artifact_store=artifacts,
            permission_checker=checker, agent_settings=config.agent, token_budget=config.token_budget,
            context_builder=self.context_builder, active_tool_names=tuple(sorted(allowed_tools)))
        self.completed_reviews = 0
        self.closed = False

    def committed_context(self):
        return clone_context_builder(self.context_builder)

    async def run(self, prompt: GuardianPrompt, *, cancel_event, parent_context, deadline: float | None) -> str:
        from backend.agent.query_engine import QueryEngine, QuerySubmission

        self.context_builder.pending_parts = prompt.items
        self.context_builder.checkpoint_recovery_requested = False
        self.context_builder.fresh_checkpoint_input = self.completed_reviews == 0 and self.context_builder.parent_checkpoint is not None
        self.context_builder.followup_reminder = self.completed_reviews > 0
        owner = RunContext(cancel_event=cancel_event, model_execution=self.model_execution,
            active_model_execution=self.model_execution, hook_manager=HookManager(),
            retain_model=parent_context.run_context.retain_model if parent_context.run_context is not None else None)
        parent_owner = parent_context.run_context
        if parent_owner is not None:
            owner.environment_manager = parent_owner.environment_manager
            owner.environment_manager_lease = parent_owner.environment_manager_lease
            owner.user_shell = deepcopy(parent_owner.user_shell)
            owner.environment_host_mcp_manager = parent_owner.environment_host_mcp_manager
            owner.environment_host_skill_manager = parent_owner.environment_host_skill_manager
            owner.environment_host_captured = parent_owner.environment_host_captured
            if self.session.thread_environments is None and parent_owner.turn_environments is not None:
                owner.inherited_turn_environments = parent_owner.turn_environments.clone()
                from backend.agent.environment_selection import EnvironmentConfigState, FailedTurnEnvironment, TurnEnvironment

                owner.environment_requests = tuple(
                    replace(environment.selection, config=EnvironmentConfigState.ready(replace(environment.config,
                        permission_profile=reviewer_permission_profile(environment.config.permission_profile)))).into_request()
                    if isinstance(environment, TurnEnvironment)
                    else selection.into_request()
                    for environment, selection in zip(parent_owner.turn_environments.environments,
                        parent_owner.turn_environments.all_selections())
                    if not isinstance(environment, FailedTurnEnvironment))
        owner.session_source = "guardian"
        owner.is_subagent = True
        owner.isolated = True
        permission = PermissionContext(mode="confirm", approval_policy="never", sandbox_mode="read-only",
            conversation_id=self.id, workspace_root=self.workspace_root,
            allow_unsandboxed_commands=False, sandbox_auto_allow_commands=True)
        runtime = AgentLoopSessionContext(workspace_root=self.workspace_root, session_id=self.id,
            run_context=owner, permission_context=permission, cancel_event=cancel_event)
        state = AgentState(user_message=prompt.text, conversation_id=self.id, workspace_root=self.workspace_root)
        metadata = {"query_source": "guardian_review", "conversation_id": self.id, "run_id": f"guardian_review_{uuid4().hex}",
            "parent_turn_id": parent_context.turn_id, "parent_response_id": parent_context.metadata.get("parent_response_id"),
            "internal_session_source": "guardian",
            "_source_responses_metadata": {"thread_source": "guardian_review", "turn_trigger": "guardian_review",
                "parent_thread_id": self.conversation_id, "parent_turn_id": parent_context.turn_id,
                **({"root_turn_id": parent_context.metadata["root_turn_id"]} if parent_context.metadata.get("root_turn_id") is not None else {})},
            "system_prompt": self.context_builder.policy, "prompt_cache_key": f"guardian:{self.conversation_id}"}
        runtime.metadata = metadata
        metadata["commit_turn_admission"] = self.context_builder.admit_node_repl_evidence
        self.context_builder.pending_node_repl_evidence_admission = (
            (metadata["run_id"], prompt.node_repl_evidence_sequence)
            if prompt.node_repl_evidence_sequence > self.context_builder.last_admitted_node_repl_response_sequence else None)
        if deadline is None:
            effective_limit = 0.0
        else:
            remaining_seconds = float(deadline) - time.monotonic()
            if remaining_seconds <= 0.0:
                raise GuardianReviewError("timeout", "guardian review timed out before starting")
            base_limit = float(getattr(self.config.agent, "max_turn_seconds", 0.0) or 0.0)
            effective_limit = min(base_limit, remaining_seconds) if base_limit > 0.0 else remaining_seconds
        previous_settings = self.session.agent_settings
        self.session.agent_settings = replace(self.config.agent, max_turn_seconds=effective_limit)
        terminal = None
        reply = ""
        review_started_at_ms = int(time.time() * 1000)
        forward_private_events = (
            _guardian_recorded_items_enabled(parent_context, self.config)
            and callable(getattr(parent_context, "emit_event", None))
        )
        aborted_emitted = False

        async def _emit_private_event(payload_type: str, **extra: Any) -> None:
            nonlocal aborted_emitted
            if not forward_private_events:
                return
            emit_fn = getattr(parent_context, "emit_event", None)
            if not callable(emit_fn):
                return
            if payload_type == "turn_aborted":
                if aborted_emitted:
                    return
                aborted_emitted = True
            payload: dict[str, Any] = {
                "thread_id": self.id,
                "parent_thread_id": self.conversation_id,
                "turn_id": metadata["run_id"],
                "parent_turn_id": getattr(parent_context, "turn_id", "") or "",
                "payload_type": payload_type,
                "conversation_id": getattr(parent_context, "conversation_id", "") or self.conversation_id,
                "message_id": (getattr(parent_context, "metadata", None) or {}).get("assistant_message_id", ""),
                **extra,
            }
            try:
                maybe = emit_fn("private_session_event", payload)
                if hasattr(maybe, "__await__"):
                    await asyncio.shield(maybe)
            except BaseException:
                pass

        def _turn_aborted_payload(reason_text: str) -> dict[str, Any]:
            completed_at_ms = int(time.time() * 1000)
            return {
                "root_turn_id": metadata.get("_source_responses_metadata", {}).get("root_turn_id"),
                "reason": reason_text,
                "error": {"message": reason_text} if reason_text and reason_text != "interrupted" else None,
                "started_at": review_started_at_ms,
                "completed_at": completed_at_ms,
                "duration_ms": max(0, completed_at_ms - review_started_at_ms),
            }

        try:
            async for event in QueryEngine().submit(QuerySubmission(user_message=prompt.text, session=self.session, state=state, runtime=runtime)):
                if forward_private_events:
                    if event.type == "item.completed" and isinstance(event.data, dict):
                        raw_item = event.data.get("item")
                        if isinstance(raw_item, dict):
                            await _emit_private_event("recorded_item", item=_strip_executed_tool_calls(raw_item))
                    elif event.type == "tool_result" and isinstance(event.data, dict):
                        await _emit_private_event(
                            "recorded_item",
                            item={
                                "id": str(event.data.get("id") or event.data.get("tool_call_id") or ""),
                                "type": "toolResult",
                                "name": str(event.data.get("name") or event.data.get("tool_name") or ""),
                                "status": str(event.data.get("status") or "completed"),
                                "isError": bool(event.data.get("is_error")),
                            },
                        )
                if event.type == "item.completed" and isinstance(event.data, dict):
                    item = event.data.get("item")
                    if isinstance(item, dict) and item.get("type") == "agentMessage" and item.get("phase") != "commentary":
                        text_value = item.get("text") or item.get("content")
                        if isinstance(text_value, str) and text_value:
                            reply = text_value
                elif event.type == "agent_message" and event.data.get("phase") != "commentary":
                    reply = str(event.data.get("content") or reply)
                if event.type == "done":
                    terminal = event.data
                    if forward_private_events and (terminal or {}).get("status") not in {"completed", "success"}:
                        reason_text = str((terminal or {}).get("reason") or "interrupted")
                        await _emit_private_event("turn_aborted", aborted=_turn_aborted_payload(reason_text))
        except asyncio.CancelledError:
            await _emit_private_event("turn_aborted", aborted=_turn_aborted_payload("interrupted"))
            raise
        finally:
            self.session.agent_settings = previous_settings
        if self.context_builder.checkpoint_recovery_requested:
            raise GuardianCheckpointRecoveryNeeded()
        if terminal is None or terminal.get("status") not in {"completed", "success"}:
            if cancel_event.is_set():
                await _emit_private_event("turn_aborted", aborted=_turn_aborted_payload("interrupted"))
                raise GuardianReviewError("cancelled")
            reason = str((terminal or {}).get("reason") or "guardian review did not complete")
            await _emit_private_event("turn_aborted", aborted=_turn_aborted_payload(reason))
            if reason == "max_turn_seconds":
                raise GuardianReviewError("timeout", "guardian review exceeded its wall-clock deadline")
            raise GuardianReviewError("session", reason)
        reply = state.reply or reply
        if not reply:
            raise GuardianReviewError("session", "guardian review completed without an assessment payload")
        self.completed_reviews += 1
        return reply

    async def aclose(self):
        if self.closed:
            return
        self.closed = True
        errors: list[BaseException] = []
        try:
            await self.session.aclose()
        except BaseException as exc:
            errors.append(exc)
        close_llm = getattr(self.llm, "aclose", None)
        if callable(close_llm):
            try:
                await close_llm()
            except BaseException as exc:
                errors.append(exc)
        raise_collected_errors("Failed while closing GuardianRuntime", errors)
