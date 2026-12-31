from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Iterable
from datetime import datetime, timezone
import logging
import threading
import uuid
from contextlib import nullcontext
from pathlib import Path
from typing import Any

from fastapi import WebSocket

from backend.api.i18n import normalize_locale, resolve_websocket_locale
from backend.agent.context import ContextBuilder
from backend.agent.loop_session import mcp_registry_version
from backend.agent.run_context import RunContext
from backend.agent.query_engine import QueryEngine
from backend.agent.runtime import default_runtime_if_initialized
from backend.agent.message import AgentEvent, UserCommand
from backend.atomic_io import await_task_despite_cancellation
from backend.agent.provider_protocol import provider_raw_from_event_data
from backend.async_cleanup import (
    CANCELLATION_DRAIN_TIMEOUT_SECONDS,
    cancel_and_drain_receipt,
    _consume_task_result,
    to_thread_cancel_safe,
)
from backend.attachments.store import AttachmentStore
from backend.artifact.store import ArtifactStore
from backend.checkpoint import CheckpointManager
from backend.commands.registry import CommandRegistry, slash_conversation_id
from backend.config import (
    AppConfig,
    get_available_models,
    get_llm_provider,
    get_models_source,
    load_config,
)
from backend.conversations.models import DEFAULT_CONVERSATION_PERMISSION_MODE
from backend.conversations.public_projection import (
    project_public_conversation_summary,
)
from backend.conversations.repository import CONVERSATION_DATA_DIR, ConversationRepository
from backend.llm.base import LLMAdapter
from backend.permissions.checker import PermissionChecker
from backend.permissions.profiles import (
    permission_profile_for_mode,
    sandbox_status_for,
    workspace_scope_for,
)
from backend.tasks.manager import TaskManager
from backend.terminal.session import TerminalSessionManager
from backend.terminal.manager import BackgroundCommandManager
from backend.tools.registry import ToolRegistry
from backend.ws.agent_runner import (
    SessionAgentRunnerMixin,
    _TURN_MESSAGE_SCOPED_EVENT_TYPES,
    _client_assistant_message_id,
    _llm_adapter_cache_key,
)
from backend.ws.approval_runtime import SessionApprovalRuntimeMixin
from backend.ws.command_dispatcher import AgentRunAdmissionError, SessionCommandDispatcher
from backend.ws.command_scope import CommandScope, bind_execution_command_scope
from backend.ws.conversation_stream import bind_response_origin, response_origin
from backend.ws.session_lifecycle import SessionLifecycle
from backend.ws.command_handlers import SessionCommandHandlersMixin
from backend.ws.conversation_runtime import ConversationRuntime
from backend.ws.event_outbox import EventOutbox, ReplayState
from backend.ws.event_log import is_hidden_provider_reasoning_event
from backend.ws.fork_registry import ForkRegistry
from backend.ws.manager import _SESSION_MCP_MANAGER_UNSET
from backend.ws.permission_runtime import SessionPermissionRuntimeMixin
from backend.ws.run_manager import SessionRunManager
from backend.ws.lifecycle_scope import handoff_command_lifecycle_prefix
from backend.agent.conversation_query_guard import conversation_query_guards
from backend.ws.stream_state import apply_stream_event, create_stream_state
from backend.ws.turn_wait_state import TurnWaitState
from backend.ws.ui_agent_state_store import UiAgentStateStore
from backend.ws.payload_contracts import validate_session_projection_payload
from backend.ws.terminal_owner_projection import is_workspace_terminal_payload
from backend.ws.utils import (
    build_effective_user_message,
    build_summary_from_transcript,
)

logger = logging.getLogger(__name__)
_MCP_REFRESH_SCOPE_UNSET = object()
WS_EVENT_REPLAY_MAX = 1000

_NOTIFICATION_HOOK_EVENT_TYPES = frozenset(
    {
        "system_notice",
        "error",
        "approval_request",
        "approval.file_diff",
        "ask_user",
        "request_user_input",
        "approval.cancelled",
        "idle_prompt",
        "auth_success",
        "elicitation_dialog",
        "elicitation_complete",
        "elicitation_response",
    }
)

CONVERSATION_SCOPED_EVENT_TYPES = {
    "thread/realtime/started", "thread/realtime/itemAdded", "thread/realtime/item/started",
    "thread/realtime/item/transcript/delta", "thread/realtime/item/completed", "thread/realtime/transcript/delta",
    "thread/realtime/transcript/done", "thread/realtime/outputAudio/delta", "thread/realtime/sdp",
    "thread/realtime/error", "thread/realtime/closed",
    "artifact_content",
    "item.started",
    "agent_message.delta",
    "item.completed",
    "agent.run.started",
    "agent.run.completed",
    "agent.item",
    "agent.item.delta",
    "user_message.queue.updated",
    "image_chunk",
    "thinking_delta",
    "thinking",
    "tool_call",
    "tool_output_delta",
    "tool_result",
    "guardian_assessment",
    "guardian_warning",
    "model_rerouted",
    "network_approval_resolved",
    "elicitation_abandoned",
    "patch_apply_updated",
    "private_session_event",
    "agent.progress",
    "runtime.span",
    "task.update",
    "approval_request",
    "permission.decision",
    "approval.cancelled",
    "approval.file_diff",
    "ask_user",
    "request_user_input",
    "context_usage",
    "token_count",
    "context_compacted",
    "context_forked",
    "context_ledger",
    "context_side_query_result",
    "budget_update",
    "budget.warning",
    "command_output_chunk",
    "artifact.preview",
    "done",
    "stream_resume",
    "stream_event",
    "rate_limit",
    "session.state_changed",
    "conversation.hydration.updated",
    "conversation.compaction.updated",
    "conversation.summary.updated",
    "thread/readState/changed",
    "goal.updated",
    "turn.plan.updated",
    "turn.diff.updated",
    "subagent.start",
    "subagent.event",
    "subagent.progress",
    "subagent.done",
    "citation.add",
    "inspector.update",
    "control_request",
    "checkpoint.created",
    "checkpoint.list",
    "checkpoint.rewound",
    "checkpoint.run.list",
    "checkpoint.run.resume",
    "file.changed",
    "workspace.project_index.invalidated",
    "git.pr_status",
    "terminal.output",
    "terminal.exit",
    "terminal.created",
    "terminal.killed",
    "terminal.list",
    "terminal.snapshot",
    "terminal.resized",
    "background.started",
    "background.stalled",
    "background.completed",
    "workspace.imported",
    "system_notice",
    "parent.notifications",
    "preview.servers.updated",
    "preview.server.detected",
    "preview.server.stopped",
    "preview.navigated",
    "preview.refreshed",
    "preview.launch.config",
    "preview.launch.started",
    "preview.launch.stopped",
    "preview.server.ready",
    "preview.server.output",
    "preview.server.crashed",
    "preview.server.unhealthy",
    "preview.verified",
}


def _requires_conversation_owner(event_type: str, payload: dict[str, Any]) -> bool:
    """Return whether this concrete wire shape must carry a conversation owner.

    ``task.update`` has two intentional variants: turn-owned todo mutations and
    a session-wide runtime snapshot emitted by ``TaskManager``.  Treating the
    event name alone as conversation-scoped silently dropped the latter during
    restore and task lifecycle changes.  Keep strict owner enforcement for the
    todo form while allowing only the explicit ``session`` snapshot form to be
    global.
    """

    if event_type not in CONVERSATION_SCOPED_EVENT_TYPES:
        return False
    if event_type == "task.update" and isinstance(payload.get("session"), dict):
        return False
    if is_workspace_terminal_payload(payload):
        return False
    return True

WORKSPACE_SCOPED_EVENT_TYPES = {
    "checkpoint.created",
    "checkpoint.list",
    "checkpoint.rewound",
    "checkpoint.run.list",
    "checkpoint.run.resume",
    "file.changed",
    "workspace.project_index.invalidated",
    "git.pr_status",
    "diff.git_working_tree",
    "diff.git_staged",
    "diff.git_stage_file",
    "diff.git_unstage_file",
    "diff.git_stage_hunk",
    "diff.git_unstage_hunk",
    "diff.git_stage_all",
    "diff.git_unstage_all",
    "diff.git_revert_file",
    "diff.git_revert_hunk",
    "diff.git_revert_all",
    "workspace.imported",
    "preview.servers.updated",
    "preview.server.detected",
    "preview.server.stopped",
    "preview.navigated",
    "preview.refreshed",
    "preview.launch.config",
    "preview.launch.started",
    "preview.launch.stopped",
    "preview.server.ready",
    "preview.server.output",
    "preview.server.crashed",
    "preview.server.unhealthy",
    "preview.verified",
}

# Backward-compatible re-export for existing tests and callers that still
# import the helper from backend.ws.handler after the ws.utils extraction.
_build_effective_user_message = build_effective_user_message


def _realtime_capabilities_payload(
    session: Any,
    *,
    config_snapshot: AppConfig | None = None,
    model_selection: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    config = config_snapshot if config_snapshot is not None else getattr(session, "config", None)
    if config is None or not isinstance(model_selection, dict) or not model_selection.get("provider"):
        return None
    from backend.realtime.session import project_capabilities

    return project_capabilities(
        session,
        str(getattr(session, "active_conversation_id", "") or ""),
        config=config,
        model_selection=model_selection,
    )


class WebSocketSession(
    SessionCommandHandlersMixin,
    SessionPermissionRuntimeMixin,
    SessionApprovalRuntimeMixin,
    SessionAgentRunnerMixin,
):
    """A websocket-bound runtime session with a persistent conversation store."""

    def __init__(
        self,
        session_id: str,
        websocket: WebSocket,
        llm: LLMAdapter | None,
        artifact_store: ArtifactStore,
        tool_registry: ToolRegistry,
        permission_checker: PermissionChecker,
        config: AppConfig,
        skill_manager: Any | None = None,
        runtime_skill_roots: Any | None = None,
        skill_executor: Any | None = None,
        memory_manager: Any | None = None,
        mcp_manager: Any = _SESSION_MCP_MANAGER_UNSET,
        environment_manager: Any | None = None,
        ws_manager: Any | None = None,
        replay_state: ReplayState | None = None,
        window_instance_id: str = "",
        window_owner_id: str = "",
        window_binding_token: str = "",
    ) -> None:
        self.session_id = session_id
        self.ui_locale: str = resolve_websocket_locale(websocket)
        # Explicit settings-file opens belong to this window's workspace editor,
        # including its empty-chat state. Agent permission contexts do not use these.
        self.editor_config_files: dict[tuple[str, str], str] = {}
        self.window_instance_id = window_instance_id
        self.window_owner_id = window_owner_id
        self._window_binding_token = window_binding_token
        self.ws_manager = ws_manager
        from backend.ws.execution_context import ConversationExecutionRegistry

        self.execution_contexts = ws_manager.execution_contexts if ws_manager is not None else ConversationExecutionRegistry()
        self._cleanup_tasks: set[asyncio.Task[Any]] = set()
        self.event_outbox = EventOutbox(
            session_id=session_id,
            websocket=websocket,
            replay_root=Path(CONVERSATION_DATA_DIR).parent / "ws-event-log",
            replay_limit=WS_EVENT_REPLAY_MAX,
            cleanup_tasks=self._cleanup_tasks,
            has_active_run=self._has_active_run,
            requires_conversation_owner=_requires_conversation_owner,
            workspace_scoped_event_types=WORKSPACE_SCOPED_EVENT_TYPES,
            is_live_ephemeral=lambda owner: self.conversation_repo.is_live_ephemeral(owner),
            replay_state=replay_state,
        )
        self.session_lifecycle = SessionLifecycle(self)
        self.command_dispatcher = SessionCommandDispatcher(
            self,
            root_dir=Path(CONVERSATION_DATA_DIR).parent / "client-command-log",
        )
        self.llm = llm
        self.artifact_store = artifact_store
        self.tool_registry = tool_registry
        if mcp_manager is _SESSION_MCP_MANAGER_UNSET:
            from backend.api.routes_health import get_mcp_manager

            mcp_manager = get_mcp_manager()
        self.mcp_manager = mcp_manager
        self.environment_manager = environment_manager
        # Snapshot of the MCP registry generation this tool_registry reflects.
        # Used to hot-reload MCP tools into a live session (see
        # refresh_tool_registry_if_mcp_changed) without restarting the backend.
        self._mcp_registry_version_snapshot = mcp_registry_version(mcp_manager)
        self._mcp_manager_snapshot_id = id(mcp_manager)
        self.permission_checker = permission_checker
        self.config = config
        self.skill_executor = skill_executor
        self.memory_manager = memory_manager
        self.turn_wait_state = TurnWaitState()
        self.ui_agent_state_store = UiAgentStateStore()
        self.approval_diff_cache: dict[str, dict[str, Any]] = {}
        self.last_agent_state: Any | None = None
        # Pi's ExtensionRunner/AgentSessionRuntime and Codex's thread runtime
        # are session-owner scoped.  A websocket can host several MiniCode
        # conversations, so each conversation owns its own registry and
        # extension generation instead of sharing the last-bound closures.
        self._conversation_tool_registries: dict[str, tuple[int, str, Any]] = {}
        self._extension_runtime_states: dict[str, dict[str, Any]] = {}
        self._extension_shutdown_requested = False
        self._extension_requested_shutdown_task: asyncio.Task[Any] | None = None
        self.last_pr_auto_fix_signature = ""
        self._interrupted = False
        self._interrupted_conversation_ids = self.turn_wait_state.interrupted_conversation_ids
        # Conversation lifecycle commands are received concurrently so slow
        # workspace activation cannot let a later delete/create/user message
        # overtake an earlier switch. Keep their observable order per session.
        self._conversation_lifecycle_lock = asyncio.Lock()
        self._conversation_projection_locks: dict[str, asyncio.Lock] = {}
        # HTTP uploads run outside the WebSocket command queue. Reserve their
        # conversation owner synchronously under one process lock so concurrent
        # files in the same paste/drop batch cannot each create a different
        # conversation before their bodies are read.
        self._attachment_upload_lock = threading.RLock()
        # Notification hooks observe already-committed wire events. They are
        # owned by the session but must never delay live projection.
        self._notification_hook_tasks: set[asyncio.Task[Any]] = set()
        # Streaming reconnection support
        self._conversation_streams: dict[str, dict[str, Any]] = {}
        self._directory_known_ids: set[str] = set()
        self._directory_inventory_revision = 0
        self._resolve_llm_provider = get_llm_provider
        self._resolve_available_models = get_available_models
        self._resolve_models_source = get_models_source
        self._llm_adapter_cache: dict[tuple[Any, ...], LLMAdapter] = {}
        self._model_prewarm_tasks: dict[str, tuple[tuple[Any, ...], asyncio.Task]] = {}
        self._model_prewarm_view_owner: str | None = None
        self._model_context_prewarm = None
        self._llm_close_tasks: set[asyncio.Task[Any]] = set()
        self._llm_adapter_leases: dict[int, set[asyncio.Task[Any]]] = {}
        self._retired_llm_adapters: dict[int, LLMAdapter] = {}
        self.provider = self._resolve_llm_provider()
        self.available_models = list(self._resolve_available_models(self.provider))
        self.models_source = self._resolve_models_source(self.provider)
        self.selected_model = getattr(config.llm, "model", "").strip()
        self._last_llm_state_payload: dict[str, Any] | None = None
        self._last_model_catalog_error = ""
        # Preserve an explicit configured model even when discovery no longer
        # advertises it. The run admission boundary must report that mismatch;
        # selecting the first catalog entry would change user intent silently.
        if llm is not None:
            self._llm_adapter_cache[
                _llm_adapter_cache_key(
                    config=config,
                    provider=self.provider,
                    model=self.selected_model,
                )
            ] = llm
        self._model_override_active = False
        self._provider_override_active = False

        if skill_manager is not None and hasattr(skill_manager, "clone_host_catalog"):
            # Bootstrap already owns the host catalog. Copy its discovered
            # metadata into this receiving thread instead of rescanning every
            # Skill root during the WebSocket handshake; later workspace or
            # turn scope changes still create their own snapshots.
            self.skill_manager = skill_manager.clone_host_catalog()
        elif skill_manager is not None:
            from backend.skills.loader import SkillLoader
            from backend.skills.manager import SkillManager

            self.skill_manager = SkillManager(loader=SkillLoader(project_root=None), runtime_roots=runtime_skill_roots)
            self.skill_manager.discover()
        else:
            self.skill_manager = None

        self.context_builder = ContextBuilder(
            token_budget=config.token_budget,
            agent_settings=config.agent,
            skill_executor=skill_executor,
            memory_manager=memory_manager,
            llm=llm,
            developer_instructions=config.developer_instructions,
            skill_manager=self.skill_manager,
        )
        self.attachment_store = AttachmentStore()
        self.checkpoint_manager = CheckpointManager()
        self.conversation_repo = ConversationRepository(CONVERSATION_DATA_DIR)
        self.run_manager = SessionRunManager(self)
        self.execution_cleanup_tasks: set[asyncio.Task[Any]] = set()
        # The WebSocket host owns transport/session concerns only. QueryEngine
        # owns the loop implementation and the complete setup/run/finalize
        # lifecycle, so no host-level loop injection can bypass that boundary.
        self.query_engine = QueryEngine()
        from backend.agent.diagnostic_store import DiagnosticPayloadStore

        self.diagnostic_store = DiagnosticPayloadStore()
        self.task_manager = TaskManager(
            on_change=self.session_lifecycle.schedule_task_runtime_update
        )
        self.permission_context = self.permission_checker.build_context(
            mode=DEFAULT_CONVERSATION_PERMISSION_MODE,
            workspace_scope="computer",
            source="websocket",
        )
        self._base_permission_constraints = dict(self.permission_context.filesystem_constraints)
        self._local_command_prompt_allow_rules: dict[str, tuple[str, ...]] = {}
        self.command_registry = CommandRegistry()
        self.conversation_runtime = ConversationRuntime(
            conversation_repo=self.conversation_repo,
            context_builder=self.context_builder,
            build_summary_from_transcript=build_summary_from_transcript,
            projection_lock_for=self._conversation_projection_lock,
        )
        self._register_command_handlers()
        # Wait for the client to restore or select the preferred conversation.
        # self._create_fresh_active_conversation()

        self.terminal_manager = TerminalSessionManager()
        self.active_terminal_session_id: str | None = None
        self.background_manager = BackgroundCommandManager(
            on_completed=self.session_lifecycle.on_background_command_completed,
            on_started=self.session_lifecycle.on_background_command_started,
            session_id=session_id,
        )
        self.background_manager._on_stalled = self.session_lifecycle.on_background_command_stalled
        self.fork_registry = ForkRegistry(
            session_id=session_id,
            root_dir=Path(CONVERSATION_DATA_DIR).parent / "session-forks",
        )
        self.session_lifecycle.start_file_watcher()

    @property
    def cleanup_tasks(self) -> set[asyncio.Task[Any]]:
        return self._cleanup_tasks

    def conversation_lifecycle_lock(self) -> asyncio.Lock:
        return self._conversation_lifecycle_lock

    @property
    def connection_generation(self) -> int:
        return self.event_outbox.connection_generation

    @property
    def ws(self) -> WebSocket:
        return self.event_outbox.websocket

    @ws.setter
    def ws(self, websocket: WebSocket) -> None:
        self.event_outbox.websocket = websocket

    @property
    def is_connected(self) -> bool:
        return self.event_outbox.connected

    def mark_disconnected(self) -> None:
        self.command_dispatcher.thread_samples.disconnect(self.connection_generation)
        self.event_outbox.mark_disconnected()

    def set_ui_locale(self, raw_locale: Any) -> str:
        resolved = normalize_locale(raw_locale)
        if resolved is not None:
            self.ui_locale = resolved
        return getattr(self, "ui_locale", "zh-CN")

    def attach_websocket(self, websocket: WebSocket, *, window_instance_id: str = "", window_owner_id: str = "", window_binding_token: str = "") -> tuple[WebSocket, int]:
        self.command_dispatcher.thread_samples.disconnect(self.connection_generation)
        previous, generation = self.event_outbox.attach_websocket(websocket)
        self.ui_locale = resolve_websocket_locale(
            websocket,
            default=normalize_locale(getattr(self, "ui_locale", None), default="zh-CN") or "zh-CN",
        )
        self.window_instance_id = window_instance_id
        self.window_owner_id = window_owner_id
        self._window_binding_token = window_binding_token
        self.run_manager.recheck_watched_parent_notifications()
        return previous, generation

    @property
    def active_conversation_id(self) -> str | None:
        return self.conversation_runtime.active_conversation_id

    @active_conversation_id.setter
    def active_conversation_id(self, value: str | None) -> None:
        self.conversation_runtime.active_conversation_id = value
        if value:
            self.run_manager.watch_conversation_notifications(value)

    def _create_fresh_active_conversation(self) -> None:
        self.conversation_runtime.create_fresh_active_conversation()
        self.refresh_llm_selection()
        if self.active_conversation_id:
            self.run_manager.watch_conversation_notifications(
                self.active_conversation_id
            )
        self.sync_permission_mode_with_active_conversation(source="conversation.create")

    def _ensure_active_conversation(
        self, preferred_id: str | None = None
    ) -> None:
        blank_selection = (
            not self.active_conversation_id and not preferred_id and self._model_override_active
        )
        self.conversation_runtime.ensure_active_conversation(preferred_id)
        if blank_selection:
            self.conversation_repo.update_model_selection(
                self.active_conversation_id, provider=self.provider, model=self.selected_model,
                reasoning_effort=str(self.config.llm.reasoning_effort or ""), only_if_unset=True,
            )
        self.refresh_llm_selection()
        if self.active_conversation_id:
            self.run_manager.watch_conversation_notifications(
                self.active_conversation_id
            )
        self.sync_permission_mode_with_active_conversation(source="conversation.ensure")

    @property
    def active_conversation(self):
        return self.conversation_runtime.active_conversation

    def _pending_approval_runtime_items(self) -> list[dict[str, Any]]:
        wait_state = self.turn_wait_state
        pending_payloads = wait_state.pending_approval_payloads
        request_ids = list(dict.fromkeys([
            *wait_state.pending_approvals.keys(),
            *wait_state.pending_user_input.keys(),
            *wait_state.pending_elicitations.keys(),
            *wait_state.provider_oauth_pending.keys(),
            *pending_payloads.keys(),
            *wait_state.pending_approval_responses.keys(),
        ]))
        items: list[dict[str, Any]] = []
        for request_id in request_ids:
            payload = dict(pending_payloads.get(request_id) or {})
            # Every prompt reaches the client as one ``control_request``. A
            # request id without a payload is a waiter registered before its
            # request was built, so it is reported as pending without a subtype.
            item: dict[str, Any] = {
                "request_id": request_id,
                "type": str(payload.get("type") or "approval_pending"),
            }
            conversation_id = str(payload.get("conversation_id") or "").strip()
            if conversation_id:
                item["conversation_id"] = conversation_id
            request = payload.get("request")
            if isinstance(request, dict):
                item["subtype"] = str(request.get("subtype") or "").strip()
                tool_name = str(request.get("tool_name") or "").strip()
                if tool_name:
                    item["tool_name"] = tool_name
            items.append(item)
        return items

    def runtime_snapshot(self, *, include_capabilities: bool = True) -> dict[str, Any]:
        task_summary = self.task_manager.summary()
        running_tasks = [
            task.to_dict()
            for task in self.task_manager.list()
            if task.status in {"pending", "running"}
        ]
        running_tasks.sort(key=lambda item: item.get("updated_at", ""), reverse=True)
        # Explicit Skills belong to an AgentState turn, never to the session.
        invoked_skill_names: list[str] = []
        pending_approvals = self._pending_approval_runtime_items()
        fork_records = self.fork_registry.list(
            parent_conversation_id=str(self.active_conversation_id or ""),
        )
        queued_user_messages = self.run_manager.queued_user_message_snapshot()
        pending_turn_inputs = self.run_manager.pending_turn_input_snapshot()
        runtime = default_runtime_if_initialized()
        active_subagents = runtime.active_subagent_snapshot() if runtime is not None else []
        active_stream_conversation_ids = {
            str(conversation_id)
            for conversation_id, task in self.run_manager.run_tasks.items()
            if conversation_id and task is not None and not task.done()
            and not self._conversation_streams.get(conversation_id, {}).get("terminal_fenced")
        }
        active_task_id = (self.run_manager.active_task_id
            if self.active_conversation_id in active_stream_conversation_ids else None)
        if self.ws_manager is not None:
            for conversation_id, owner in self.ws_manager.observed_conversation_owners(self).items():
                task = owner.run_manager.running_task_for(conversation_id)
                state = owner._conversation_streams.get(conversation_id, {})
                if task is not None and not task.done() and not state.get("terminal_fenced"):
                    active_stream_conversation_ids.add(conversation_id)
                    if conversation_id == self.active_conversation_id:
                        active_task_id = owner.run_manager.run_task_ids.get(conversation_id)
                pending_turn_inputs.extend(item for item in owner.run_manager.pending_turn_input_snapshot()
                    if item["conversation_id"] == conversation_id)
                pending_approvals.extend(item for item in owner._pending_approval_runtime_items()
                    if item.get("conversation_id") == conversation_id)
            active_stream_conversation_ids.update(
                self.ws_manager.directory_running_conversation_ids(
                    self,
                    directory_ids=getattr(self, "_pending_directory_known_ids", None),
                )
            )
        active = self.conversation_repo.get_conversation_summary(self.active_conversation_id) if self.active_conversation_id else None
        if active is not None and (
            getattr(active, "archived", False)
            or getattr(active, "conversation_type", "main") != "main"
        ):
            previous_active_id = self.active_conversation_id
            active = None
            self.active_conversation_id = None
            if self.ws_manager is not None and previous_active_id:
                self.ws_manager.unobserve_conversation_stream(self, previous_active_id)
        workspace_root = self.session_lifecycle.current_workspace_root() if active is not None else None
        if (active is not None and active.execution_cwd.startswith("file:")
                and not self.session_lifecycle.workspace_activation_failed(active.id)):
            workspace_root = active.execution_cwd
        workspace_scope = workspace_scope_for(
            workspace_root=getattr(active, "workspace_root", "") if active is not None else "",
            worktree_path=getattr(active, "worktree_path", "") if active is not None else "",
        )
        permission_payload = self._runtime_permission_payload(workspace_scope=workspace_scope)
        if (
            active is not None
            and workspace_scope == "computer"
            and self.permission_context.mode == DEFAULT_CONVERSATION_PERMISSION_MODE
        ):
            permission_payload = {
                **permission_payload,
                "profile": "auto",
                "sandbox_status": sandbox_status_for("auto", sandbox_mode=self.permission_context.sandbox_mode),
            }
        return {
            "session_id": self.session_id,
            "parent_session_id": None,
            "active_conversation_id": self.active_conversation_id,
            # Retain a pending project mount only while the lifecycle still
            # owns its root. A cleared/unavailable mount must publish null so
            # the renderer drops the preceding workspace without losing the
            # conversation's durable project binding.
            **({"workspace_root": str(workspace_root) if workspace_root is not None else None}
               if workspace_root is not None or workspace_scope == "computer"
               or self.session_lifecycle.workspace_root is None else {}),
            "active_conversation": project_public_conversation_summary(active)
            if active is not None
            else None,
            "active_task_id": active_task_id,
            "active_stream_conversation_ids": sorted(active_stream_conversation_ids),
            "active_subagents": active_subagents,
            "selected_model": self.selected_model or None,
            "invoked_skill_names": invoked_skill_names,
            "permission_mode": self.permission_context.mode,
            "agent_mode": active.agent_mode if active is not None else "build",
            # The renderer compares whole public snapshot revisions. The
            # private record.agent_mode_revision versions configuration only.
            "agent_mode_revision": active.revision if active is not None else 0,
            "permission_profile": permission_payload["profile"],
            "permission_source": self.permission_context.source,
            "approval_policy": self.permission_context.approval_policy_value(),
            "sandbox_mode": self.permission_context.sandbox_mode,
            "managed_requirements_source": self.permission_context.requirements_source or None,
            "workspace_scope": workspace_scope,
            "sandbox_status": permission_payload["sandbox_status"],
            "mcp": self._mcp_summary(),
            **({"capabilities": self.runtime_capability_summary(permission_payload=permission_payload)}
               if include_capabilities else {}),
            "task_summary": task_summary,
            "running_tasks": running_tasks[:5],
            "pending_approval_count": len(pending_approvals),
            "pending_approvals": pending_approvals[:5],
            "forks": [record.to_dict() for record in fork_records[-20:]],
            "queued_user_messages": queued_user_messages,
            "pending_turn_inputs": pending_turn_inputs,
            "websocket_replay": self.event_outbox.runtime_snapshot(),
        }

    def _runtime_permission_payload(
        self,
        *,
        workspace_scope: str | None = None,
    ) -> dict[str, Any]:
        profile = permission_profile_for_mode(self.permission_context.mode)
        sandbox_status = self.session_lifecycle.sandbox_capability_payload or {
            "policy_configured": True,
            "probe_status": "pending",
            "enforcement": "unknown",
            "backend_available": None,
            "backend": "unknown",
            "filesystem_isolated": None,
            "network_isolated": None,
            "deny_read_isolated": None,
            "protected_paths_isolated": None,
            "fail_closed": True,
            "unavailable_action": "await_probe",
            "reason": "Sandbox capability probe has not completed",
        }
        from backend.config import get_config_requirements

        requirements = self.config.config_layer_stack.requirements if self.config.config_layer_stack is not None else get_config_requirements()
        from backend.permissions.approval_policy import policy_for_mode

        available_modes: list[str] = []
        disabled_reasons: dict[str, str] = {}
        for mode in ("confirm", "auto", "plan", "bypass"):
            _, violation = requirements.resolve_permission_mode(
                mode,
                approval_policy=policy_for_mode(mode, self.config.permissions.approval_policy),
            )
            if violation is None:
                available_modes.append(mode)
            else:
                # Every present violation comes from a managed requirements
                # layer (system requirements.toml, enterprise, MDM, legacy
                # managed config). A user config.toml restriction would carry
                # the Codex `disabled-by-config` token.
                disabled_reasons[mode] = "disabled-by-requirements"
        return {
            "mode": self.permission_context.mode,
            "available_modes": available_modes,
            "disabled_reasons": disabled_reasons,
            "profile": profile,
            "source": self.permission_context.source,
            "approval_policy": self.permission_context.approval_policy_value(),
            "sandbox_mode": self.permission_context.sandbox_mode,
            "managed_requirements_source": self.permission_context.requirements_source or None,
            "workspace_scope": workspace_scope or getattr(self.permission_context, "workspace_scope", "computer"),
            "sandbox_status": sandbox_status,
        }

    def runtime_toolset_policy(self, registry: ToolRegistry, *, model_selection: dict[str, Any] | None = None,
                               config_snapshot: AppConfig | None = None):
        """Project the admitted tool surface, or derive the next idle surface."""
        from backend.agent.model_execution import ModelExecutionSnapshot
        from backend.agent.tool_schema_derivation import effective_toolset_policy, requested_tool_mode
        from backend.llm.provider_contracts import hosted_web_search_supported
        from backend.tools.toolsets import ToolsetPolicy
        from backend.tools.web_tools import WebSearchTool

        context = self.run_manager.context_for(self.active_conversation_id or "")
        if config_snapshot is None and context is not None and context.toolset_policy is not None:
            return context.toolset_policy
        config_snapshot = config_snapshot if config_snapshot is not None else self.config
        generation = self._extension_runtime_states.get(self.active_conversation_id, {})
        selection = generation.get("active_tool_names")
        base = ToolsetPolicy.default()
        if selection is not None:
            base = base.with_active_tool_selection(selection)
        model_runtime = self._model_runtime_for_conversation(self.active_conversation_id)
        model = model_runtime.get_model(self.provider, self.selected_model) if model_runtime is not None else None
        prepared = ModelExecutionSnapshot(config=config_snapshot, llm=None, provider=self.provider,
            model=self.selected_model, model_info=model, model_runtime=model_runtime)
        tool_mode = requested_tool_mode(default_code_mode_only=config_snapshot.agent.code_mode_only,
            model_execution=prepared, llm=None)
        hosted_search = False
        if isinstance(registry.get_tool("web_search"), WebSearchTool):
            model_selection = model_selection if model_selection is not None else self._llm_selection_payload()
            hosted_search = hosted_web_search_supported(
                wire_api=model_selection["wire_api"], base_url=model_selection["base_url"],
                declared=model_selection["supports_hosted_web_search"],
            )
        return effective_toolset_policy(
            base_policy=base,
            tool_registry=registry,
            disabled_tools=set(),
            requires_explicit_workspace=True,
            workspace_root=self.session_lifecycle.current_workspace_root(),
            permission_mode=self.permission_context.mode,
            hosted_web_search=hosted_search,
            hosted_cached_search=hosted_search and model_selection["wire_api"] == "responses",
            config_snapshot=config_snapshot, model_name=self.selected_model, model_info=model, model_runtime=model_runtime,
            supports_search_tool=model.supports_search_tool if model is not None else config_snapshot.llm.supports_search_tool,
            tool_mode="code_mode" if selection is not None else tool_mode,
        )

    def runtime_capability_summary(
        self,
        *,
        permission_payload: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Compact per-session capability contract for runtime snapshots."""
        self.refresh_tool_registry_if_mcp_changed(allow_when_busy=False)
        model_selection = self._llm_selection_payload()
        permission = permission_payload or self._runtime_permission_payload()
        registry = self.tool_registry
        summary_error: dict[str, str] | None = None
        try:
            registry_for_conversation = getattr(
                self,
                "_conversation_tool_registry",
                None,
            )
            if callable(registry_for_conversation) and self.active_conversation_id:
                registry = registry_for_conversation(self.active_conversation_id)
            summary = registry.build_capability_summary(
                permission_checker=self.permission_checker,
                permission_context=self.permission_context,
                toolset_policy=self.runtime_toolset_policy(registry, model_selection=model_selection),
            )
        except Exception as exc:
            logger.debug("session %s capability summary failed: %s", self.session_id, exc)
            summary_error = {
                "type": "capability_summary_failed",
                "detail": type(exc).__name__,
            }
            summary = {
                "tools_total": 0,
                "direct_tools": 0,
                "core_tools": 0,
                "deferred_tools": 0,
                "hidden_tools": 0,
                "mcp_proxy_tools": 0,
                "commands": 0,
                "skills": 0,
                "mcp_resource_bridge": False,
                "deferred_bridge": False,
                "skill_catalog": False,
                "status": "error",
                "error": summary_error,
            }
        realtime = _realtime_capabilities_payload(self, model_selection=model_selection)
        return {
            "version": getattr(registry, "version", 0),
            "summary": summary,
            "permission": permission,
            "mcp_registry_version": self._mcp_registry_version_snapshot,
            "provider_capabilities": self._provider_capabilities_payload(model_selection),
            **({"realtime": realtime} if realtime is not None else {}),
            **({"status": "error", "error": summary_error} if summary_error else {}),
        }

    def _provider_capabilities_payload(self, model_selection: dict[str, Any] | None = None) -> dict[str, Any]:
        from dataclasses import replace
        from backend.llm.capabilities import ProviderCapabilities, capabilities_from_settings

        # The visible conversation can change while an earlier query retains its
        # adapter. Its composer describes the selected catalog/config contract;
        # execution snapshots keep the capabilities of their own bound clients.
        selection = model_selection if model_selection is not None else self._llm_selection_payload()
        # Composer snapshots retain the resolved selection; an adapter may omit
        # a wire effort for explicit off while the selected level stays off.
        model_controls = {key: selection[key] for key in (
            "default_model_selection", "model_selection_mode", "available_model_options", "effective_reasoning_effort",
        )}
        model_controls.update({key: selection[key] for key in (
            "service_tiers", "default_service_tier", "service_tier",
        ) if key in selection})
        if selection["models_source"] == "unavailable":
            return {**ProviderCapabilities(
                provider=selection["provider"], provider_id=selection["provider_id"], model=selection["model"],
                configured_reasoning_effort=selection["configured_reasoning_effort"],
                streaming=False, tool_calling=False, reasoning_effort_supported=False,
                confidence="unavailable", limitations=("provider_catalog_unavailable",),
            ).to_dict(), **model_controls}
        fields = {key: selection[key] for key in (
            "model", "base_url", "wire_api", "context_window", "context_window_source", "context_window_verified",
            "max_context_window", "max_context_window_source", "max_context_window_verified",
            "max_output_tokens", "max_output_tokens_source", "max_output_tokens_verified",
            "default_reasoning_effort", "default_reasoning_summary", "parallel_tool_calls",
            "native_compaction", "supports_hosted_web_search", "thinking_budget",
        )}
        fields["reasoning_effort"] = selection["configured_reasoning_effort"]
        fields["reasoning_effort_levels"] = tuple(selection["reasoning_effort_levels"] if selection["wire_api"] != "anthropic" else selection["declared_reasoning_effort_levels"])
        fields["input_modalities"] = tuple(selection["input_modalities"])
        declared = replace(self.config.llm, provider=self.provider, **fields)
        return {**capabilities_from_settings(declared, provider=self.provider).to_dict(), **model_controls}

    def runtime_capability_snapshot(
        self, *, skill_catalog: list[dict[str, Any]] | None = None, include_catalogs: bool = True,
        config_snapshot: AppConfig | None = None, composer_catalog: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """Full per-session capability contract, including current permissions."""
        from backend.commands.catalog import get_enabled_composer_command_catalog
        from backend.config import load_config

        if config_snapshot is None:
            config_snapshot = load_config(
                cwd=self.session_lifecycle.workspace_root_for_conversation(), resolve_credentials=False)
        self.refresh_tool_registry_if_mcp_changed(config_snapshot=config_snapshot)
        model_selection = self._llm_selection_payload(config_snapshot=config_snapshot)
        registry = self.tool_registry
        try:
            registry_for_conversation = getattr(
                self,
                "_conversation_tool_registry",
                None,
            )
            if callable(registry_for_conversation) and self.active_conversation_id:
                registry = registry_for_conversation(self.active_conversation_id, config=config_snapshot)
            snapshot = registry.build_snapshot(
                permission_checker=self.permission_checker,
                permission_context=self.permission_context,
                toolset_policy=self.runtime_toolset_policy(registry, model_selection=model_selection, config_snapshot=config_snapshot),
                mcp_registry_version=self._mcp_registry_version_snapshot,
                include_tool_schemas=False,
            )
        except Exception as exc:
            logger.warning(
                "session %s capability snapshot failed: %s",
                self.session_id,
                exc,
            )
            snapshot = {
                "version": getattr(registry, "version", 0),
                "tools": [],
                "commands": [],
                "skills": [],
                "summary": {
                    "tools_total": 0,
                    "direct_tools": 0,
                    "core_tools": 0,
                    "deferred_tools": 0,
                    "hidden_tools": 0,
                    "mcp_proxy_tools": 0,
                    "commands": 0,
                    "skills": 0,
                    "status": "error",
                    "error": {
                        "type": "capability_snapshot_failed",
                        "detail": type(exc).__name__,
                    },
                },
                "status": "error",
                "error": {
                    "type": "capability_snapshot_failed",
                    "detail": type(exc).__name__,
                },
            }
        if not include_catalogs:
            del snapshot["skills"]
            del snapshot["summary"]["skills"]
            snapshot["summary"].pop("skill_catalog", None)
            snapshot["provider_capabilities"] = self._provider_capabilities_payload(model_selection)
            realtime = _realtime_capabilities_payload(
                self, config_snapshot=config_snapshot, model_selection=model_selection,
            )
            if realtime is not None:
                snapshot["realtime"] = realtime
            return snapshot
        extension_commands = self.command_registry.list_extension_slash_commands(
            scope_id=self.active_conversation_id
        )
        active_conversation = (
            self.conversation_repo.get_conversation_summary(self.active_conversation_id)
            if self.active_conversation_id
            else None
        )
        active_workspace_root = (
            self.session_lifecycle.workspace_root_for_conversation(active_conversation)
            if active_conversation is not None
            else None
        )
        snapshot["composer_commands"] = [
            *extension_commands,
            *(command for command in (composer_catalog if composer_catalog is not None else get_enabled_composer_command_catalog(
                active_workspace_root,
                resolve_active_workspace=False,
            )) if command["name"] != "goal" or config_snapshot.feature_flags.enabled("goals")),
        ]
        snapshot["feature_flags"] = {name: {"enabled": config_snapshot.feature_flags.enabled(name)}
            for name in config_snapshot.feature_flags.flags}
        if self.skill_manager is not None:
            skills = (skill_catalog if skill_catalog is not None
                      else self.skill_manager.snapshot(active_workspace_root).list_all())
            snapshot["skills"] = skills
            snapshot["summary"] = {
                **dict(snapshot.get("summary") or {}),
                "skills": len(skills),
                "skill_catalog": bool(skills),
            }
        snapshot["permission"] = self._runtime_permission_payload()
        snapshot["mcp_registry_version"] = self._mcp_registry_version_snapshot
        snapshot["provider_capabilities"] = self._provider_capabilities_payload(model_selection)
        realtime = _realtime_capabilities_payload(
            self, config_snapshot=config_snapshot, model_selection=model_selection,
        )
        if realtime is not None:
            snapshot["realtime"] = realtime
        return snapshot

    def runtime_capabilities_payload(
        self, *, source: str = "session", skill_catalog: list[dict[str, Any]] | None = None,
        include_catalogs: bool = True,
        config_snapshot: AppConfig | None = None, composer_catalog: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        conversation_id = str(self.active_conversation_id or "")
        workspace_root = str(self.session_lifecycle.workspace_root_for_conversation() or "")
        return {
            "type": "runtime.capabilities",
            "session_id": self.session_id,
            "source": source,
            "conversation_id": conversation_id,
            "workspace_root": workspace_root,
            "capabilities": self.runtime_capability_snapshot(skill_catalog=skill_catalog, include_catalogs=include_catalogs,
                config_snapshot=config_snapshot, composer_catalog=composer_catalog),
        }

    def _mcp_summary(self) -> dict[str, Any]:
        """Compact MCP summary for the runtime snapshot: counts + short statuses.

        Kept intentionally small (no tools/errors/full dicts) so the snapshot
        stays light. Reads the in-memory manager status; empty when no bootstrap.
        """
        manager = self.mcp_manager
        servers = manager.get_all_status() if manager is not None else []
        return {
            "connected": sum(1 for s in servers if s.get("status") == "connected"),
            "failed": sum(1 for s in servers if s.get("phase") == "failed"),
            "auth_required": sum(1 for s in servers if s.get("phase") in {"auth_required", "expired"}),
            "servers": [
                {
                    "name": s.get("name"),
                    "status": s.get("status"),
                    "phase": s.get("phase"),
                    "auth_status": s.get("auth_status"),
                }
                for s in servers
            ],
        }

    def _has_active_run(self) -> bool:
        """True when an agent run is currently in flight in this session."""
        return self.run_manager.has_active_run()

    def running_agent_task_for(self, conversation_id: str) -> asyncio.Task[None] | None:
        return self.run_manager.running_task_for(conversation_id)

    def _register_agent_run(
        self,
        *,
        conversation_id: str,
        task: asyncio.Task[None],
        task_id: str,
        cancel_event: asyncio.Event,
        run_context: RunContext | None = None,
    ) -> None:
        if self.ws_manager is not None:
            self.ws_manager.load_conversation_execution(conversation_id, self)
        self.run_manager.register(
            conversation_id=conversation_id,
            task=task,
            task_id=task_id,
            cancel_event=cancel_event,
            active_conversation_id=self.active_conversation_id,
            run_context=run_context,
        )
        if self.ws_manager is not None:
            self.ws_manager.register_conversation_execution_owner(conversation_id, self)

    def _cleanup_agent_run(
        self,
        *,
        conversation_id: str,
        task: asyncio.Task[None],
        task_id: str,
        cancel_event: asyncio.Event,
    ) -> None:
        had_inflight_user_message = self.run_manager.has_inflight_user_message(
            conversation_id
        )
        queue_owned_run = self.run_manager.is_queue_owned_run(task_id)
        owns_current_run = self.run_manager.run_task_ids.get(conversation_id) == task_id
        cleanup_succeeded = False
        try:
            self.run_manager.cleanup(
                conversation_id=conversation_id,
                task=task,
                task_id=task_id,
                cancel_event=cancel_event,
            )
            cleanup_succeeded = True
            if owns_current_run:
                self._conversation_streams.pop(conversation_id, None)
        finally:
            if queue_owned_run:
                self.run_manager.finish_queue_owned_run(
                    task_id,
                    succeeded=cleanup_succeeded,
                )
        # A queued dispatch settles its durable claim in the dispatch task's
        # finally block. Claiming the next item before that settle would make
        # the durable queue reject it as a concurrent inflight message. The
        # dispatch owner kicks the queue after settle; ordinary runs still
        # advance the queue directly here.
        if not had_inflight_user_message and not queue_owned_run:
            self.schedule_next_queued_user_message(conversation_id)
        if self.ws_manager is not None:
            self.ws_manager.schedule_observer_runtime_updates(self, conversation_ids=(conversation_id,))
        self.run_manager.recheck_parent_notification_wake(conversation_id)
        if self.ws_manager is not None:
            self.ws_manager.note_execution_activity(conversation_id)

    async def start_agent_run(
        self,
        content: str,
        *,
        attachments: list[dict[str, Any]] | None = None,
        conversation_id: str,
        metadata: dict[str, Any] | None = None,
        turn_settings: Any | None = None,
    ) -> str:
        """Schedule one agent run through the session's canonical run manager.

        The WebSocket command path and local host adapters must share exactly
        one scheduling boundary.  Keeping task registration, cancellation
        bookkeeping, and queued-message cleanup here prevents an integration
        transport from accidentally creating a second agent loop or leaving a
        run invisible to ``turn/interrupt``/session shutdown.

        ``metadata`` is owned by the caller and is copied before the runner can
        add lifecycle fields.  Local protocol adapters may provide a stable
        ``run_id`` so their response turn id matches the first streamed event;
        ordinary WebSocket commands do not set it.
        """
        target_conversation_id = str(conversation_id or "").strip()
        if not target_conversation_id:
            raise ValueError("conversation_id is required")
        repo = getattr(self, "conversation_repo", None)
        summary_lookup = (
            getattr(repo, "get_conversation_summary", getattr(repo, "get_conversation", None))
            if repo is not None
            else None
        )
        target_summary = summary_lookup(target_conversation_id) if callable(summary_lookup) else None
        if target_summary is not None and getattr(target_summary, "archived", False):
            raise AgentRunAdmissionError(
                "Archived conversations cannot start agent runs; unarchive the conversation first.",
                reason="conversation_archived",
                error_code="conversation.archived",
            )
        if metadata and "_goal_continuation" in metadata and target_summary is None:
            raise AgentRunAdmissionError(
                "Conversation not found for goal continuation.",
                reason="conversation_not_found",
                error_code="conversation.not_found",
            )
        if not self.session_lifecycle.recovered_input_workspace_ready(target_conversation_id):
            raise AgentRunAdmissionError(
                "The conversation workspace is unavailable; reopen or trust it before starting work.",
                reason="workspace_unavailable",
                error_code="workspace.unavailable",
            )
        if self.ws_manager is not None:
            self.ws_manager.load_conversation_execution(target_conversation_id, self)

        from backend.agent.turn_trace import turn_trace_reset

        capture_trace = turn_trace_reset(f"turn[{target_conversation_id}]")
        capture_trace.mark("request.capture.start")
        start_request = (self.capture_agent_run_request(target_conversation_id, turn_settings=turn_settings)
                         if turn_settings is not None else self.capture_agent_run_request(target_conversation_id))
        capture_trace.mark("request.capture.done")
        run_context = RunContext(
            turn_input_queue=self.run_manager.turn_input_queue(target_conversation_id),
            window_binding_token=self._window_binding_token,
            start_request=start_request,
        )
        run_cancel_event = asyncio.Event()
        run_metadata = dict(metadata or {})
        run_context.initial_scheduled_input = run_metadata.pop("_host_scheduled_input", None)
        if run_metadata.get("client_command_id") and not run_metadata.get("_client_queue_key"):
            run_metadata["_client_queue_key"] = self.run_manager.durable_client_commands.path.stem
        run_metadata["window_instance_id"] = self.window_instance_id
        run_metadata["window_owner_id"] = self.window_owner_id
        run_metadata.setdefault("user_message_id", f"user_{uuid.uuid4().hex}")
        assistant_message_id = (
            _client_assistant_message_id(run_metadata)
            or f"assistant_{uuid.uuid4().hex[:8]}"
        )
        run_metadata["assistant_message_id"] = assistant_message_id
        submitted_command = UserCommand(type="user_message", data={
            **run_metadata, "content": content, "attachments": list(attachments or []),
            "conversation_id": target_conversation_id,
        })
        run_metadata.setdefault("_submitted_command", {
            "type": submitted_command.type,
            "data": {**{key: value for key, value in submitted_command.data.items() if not key.startswith("_")},
                     "content": run_metadata.get("submitted_content", content)},
        })
        def record_user_cancelled(reason: str) -> None:
            if not run_metadata.get("_turn_admitted") and run_metadata.get("client_command_id"):
                captured = run_metadata["_submitted_command"]
                original = UserCommand(type=captured["type"], data={**captured["data"], **{
                    key: submitted_command.data[key] for key in ("conversation_id", "user_message_id", "assistant_message_id")
                    if key in submitted_command.data
                }})
                if run_metadata.get("_client_queue_key"):
                    original.data["_client_queue_key"] = run_metadata["_client_queue_key"]
                self.command_dispatcher.record_cancelled_user_message(original, reason=reason)
        run_context.record_user_cancelled = record_user_cancelled
        admission_required = not bool(run_metadata.get("_parent_notification_only") or run_metadata.get("_goal_continuation"))
        admission_future: asyncio.Future[dict[str, Any] | None] | None = None
        if admission_required:
            admission_future = asyncio.get_running_loop().create_future()
            run_metadata["_turn_admission_future"] = admission_future
        origin = (self.ws_manager.session_for_input_origin(str(run_metadata["_client_queue_key"]))
            if self.ws_manager is not None and run_metadata.get("_client_queue_key") else self)
        origin_id = origin.session_id if origin is not None else None
        with self.event_outbox.bind_connection_generation(None), bind_response_origin(origin_id, str(run_metadata.get("client_command_id") or "")):
            managed_run = self.task_manager.create(
                "agent.run",
                self._run_agent(
                    content,
                    attachments=list(attachments or []),
                    conversation_id=target_conversation_id,
                    metadata=run_metadata,
                    cancel_event=run_cancel_event,
                    run_context=run_context,
                ),
            )
            # Terminal delivery is fenced to this concrete run. Task creation
            # does not yield control, so the runner observes this id before its
            # first coroutine step.
            run_metadata["_run_task_id"] = str(managed_run.id)
        run_context.prepare_turn_owner(managed_run.task)
        run_context.turn_kind = "review" if run_metadata.get("code_review") is not None else "regular"

        try:
            query_guards = conversation_query_guards()
            owner_id = f"ws:{self.session_id}:{managed_run.id}"
            transition = run_metadata.pop("_conversation_transition", None)
            claim = (query_guards.handoff(transition, owner_id=owner_id, owner=run_context) if transition is not None
                else query_guards.try_start(target_conversation_id, owner_id=owner_id, owner=run_context))
            if claim is None:
                raise AgentRunAdmissionError(
                    "This conversation already owns a turn or is closing",
                    reason="conversation_busy",
                    error_code="agent.busy",
                )
            run_context.reserved_query_claim = claim
            if transition is not None:
                query_guards.bind_owner(claim, run_context)
            self._register_agent_run(
                conversation_id=target_conversation_id,
                task=managed_run.task,
                task_id=managed_run.id,
                cancel_event=run_cancel_event,
                run_context=run_context,
            )
            if run_metadata.get("_queued_user_message_dispatch"):
                self.run_manager.mark_queue_owned_run(
                    target_conversation_id,
                    str(managed_run.id),
                )
        except RuntimeError as exc:
            # The conversation already owns a live run. The task exists but is
            # unregistered, so nothing else can ever reach it — tear it down
            # here rather than leaking a second loop into this conversation.
            logger.error(
                "Refusing a second agent run for conversation %s: %s",
                target_conversation_id,
                exc,
            )
            run_cancel_event.set()
            await cancel_and_drain_receipt(
                [managed_run.task],
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label=f"rejected duplicate run for {target_conversation_id}",
                owner=self._cleanup_tasks,
            )
            if run_context.reserved_query_claim is not None:
                self.run_manager.release_query_claim(run_context.reserved_query_claim)
                run_context.reserved_query_claim = None
            busy_error = AgentEvent.error(
                str(exc),
                recoverable=True,
                error_type="conversation_busy",
                error_code="agent.busy",
            )
            busy_error.data["conversation_id"] = target_conversation_id
            await self.send_event(busy_error)
            raise

        self._conversation_streams[target_conversation_id] = create_stream_state(
            target_conversation_id, assistant_message_id,
        )

        async def _wait_and_cleanup() -> None:
            # A task that returns without the runner's delivery fence is not a
            # successful run: it means an early-return/setup path escaped the
            # canonical terminal projection.  Treat that integrity gap as a
            # failure unless cancellation or an exception gives us a more
            # specific outcome.
            terminal_status = "failed"
            terminal_reason = "terminal_delivery_missing"

            async def _ensure_durable_terminal() -> Any | None:
                nonlocal terminal_reason
                runtime = run_context.agent_runtime
                run_id = str(run_metadata.get("run_id") or "").strip()
                get_run = getattr(runtime, "get_run", None)
                record = get_run(run_id) if run_id and callable(get_run) else None
                if record is None:
                    return None
                if str(getattr(record, "status", "")) != "running":
                    return record
                commit_terminal = getattr(runtime, "commit_terminal", None)
                if not callable(commit_terminal):
                    terminal_reason = "terminal_commit_unavailable"
                    return None
                try:
                    committed = commit_terminal(
                        run_id,
                        terminal_status,
                        summary=terminal_reason or terminal_status,
                        terminal_reason=terminal_reason or terminal_status,
                        error=terminal_reason if terminal_status == "failed" else "",
                    )
                except Exception as exc:
                    terminal_reason = "terminal_commit_failed"
                    logging.error(
                        "Scheduler could not durably close run %s: %s",
                        run_id,
                        exc,
                        exc_info=True,
                    )
                    commit_error = AgentEvent.error(
                        "MiniCode could not durably commit the run terminal state.",
                        recoverable=False,
                        error_type="terminal_commit_failed",
                        error_code="runtime.scheduler_terminal_commit_failed",
                    )
                    commit_error.data.update({
                        "conversation_id": target_conversation_id,
                        "message_id": assistant_message_id,
                        "run_id": run_id,
                        "terminal_commit_failed": True,
                    })
                    await self.send_event(commit_error)
                    return None
                return committed

            try:
                if managed_run.task is not None:
                    await managed_run.task
            except asyncio.CancelledError:
                terminal_status = "cancelled"
                terminal_reason = "cancelled"
            except Exception as exc:
                terminal_status = "failed"
                terminal_reason = "runtime"
                logging.error("Chat run failed: %s", exc, exc_info=True)
                error_event = AgentEvent.error(
                    f"Chat run failed: {exc}",
                    recoverable=False,
                    error_type="runtime",
                )
                error_event.data["conversation_id"] = target_conversation_id
                error_event.data["message_id"] = assistant_message_id
                await self.send_event(error_event)
            finally:
                if run_context.user_cancel_persistence is not None:
                    try:
                        await await_task_despite_cancellation(run_context.user_cancel_persistence)
                    except Exception as exc:
                        terminal_status = "failed"
                        terminal_reason = "stop_persistence_failed"
                        error_event = AgentEvent.error(
                            f"Execution stopped, but MiniCode could not save the Stop state: {exc}",
                            recoverable=False, error_type="stop_persistence_failed",
                            error_code="runtime.stop_persistence_failed",
                        )
                        error_event.data.update({
                            "conversation_id": target_conversation_id,
                            "message_id": assistant_message_id,
                        })
                        await self.send_event(error_event)
                # Terminal delivery for a durably admitted run belongs to
                # QueryEngine's terminal transaction, and the pre-admission
                # setup zone is closed by the runner's own startup_rejected /
                # startup_failed / startup_cancelled branches.  This net covers
                # only the remaining gap: an admitted run whose delivery marker
                # never landed.  It is guarded by that marker so ordinary runs
                # are never duplicated.
                is_complete = getattr(self.run_manager, "is_delivery_complete", None)
                delivery_complete = bool(
                    callable(is_complete)
                    and is_complete(target_conversation_id, str(managed_run.id))
                )
                if not delivery_complete:
                    durable_record = await _ensure_durable_terminal()
                    if durable_record is not None:
                        durable_status = str(
                            getattr(durable_record, "status", "") or ""
                        ).strip().lower()
                        if durable_status in {
                            "completed",
                            "partial",
                            "failed",
                            "cancelled",
                            "interrupted",
                        }:
                            terminal_status = (
                                "cancelled"
                                if durable_status == "interrupted"
                                else durable_status
                            )
                        durable_reason = str(
                            getattr(durable_record, "terminal_reason", "")
                            or getattr(durable_record, "summary", "")
                            or getattr(durable_record, "error", "")
                            or ""
                        ).strip()
                        if durable_reason:
                            terminal_reason = durable_reason
                        # The runner may durably commit before losing its
                        # delivery marker. Re-project the exact record instead
                        # of fabricating a local failure terminal.
                        await self.send_event(
                            AgentEvent.agent_run_completed(durable_record)
                        )
                    done_delivered = False
                    try:
                        done_event = AgentEvent.done(
                            status=terminal_status,
                            reason=terminal_reason or terminal_status,
                        )
                        done_event.data["conversation_id"] = target_conversation_id
                        done_event.data["message_id"] = assistant_message_id
                        await self.send_event(done_event)
                        done_delivered = True

                        mark_terminal = getattr(self.run_manager, "mark_terminal_status", None)
                        owns_current_run = (
                            self.run_manager.run_task_ids.get(target_conversation_id)
                            == str(managed_run.id)
                        )
                        if owns_current_run and callable(mark_terminal):
                            mark_terminal(target_conversation_id, terminal_status)
                        mark_delivery = getattr(self.run_manager, "mark_delivery_complete", None)
                        if callable(mark_delivery):
                            mark_delivery(target_conversation_id, str(managed_run.id))

                        if owns_current_run:
                            await self.send_event(
                                AgentEvent.session_state_changed(
                                    state="idle",
                                    conversation_id=target_conversation_id,
                                    reason=terminal_reason or terminal_status,
                                )
                            )
                    except Exception:
                        logging.exception(
                            "Failed to emit fallback terminal events for conversation %s",
                            target_conversation_id,
                        )
                    if not done_delivered:
                        logging.error(
                            "Fallback terminal delivery remained incomplete for conversation %s",
                            target_conversation_id,
                        )
                if run_context.reserved_query_claim is not None:
                    self.run_manager.release_query_claim(run_context.reserved_query_claim)
                    run_context.reserved_query_claim = None
                if not delivery_complete:
                    run_context.publish_turn_terminal({"status": terminal_status, "reason": terminal_reason})
                self._cleanup_agent_run(
                    conversation_id=target_conversation_id,
                    task=managed_run.task,
                    task_id=managed_run.id,
                    cancel_event=run_cancel_event,
                )

        with self.event_outbox.bind_connection_generation(None), bind_response_origin(origin_id, str(run_metadata.get("client_command_id") or "")):
            cleanup_task = asyncio.create_task(_wait_and_cleanup())
            self.execution_cleanup_tasks.add(cleanup_task)
            cleanup_task.add_done_callback(self.execution_cleanup_tasks.discard)
            if self.ws_manager is not None:
                self.ws_manager.track_execution_cleanup(target_conversation_id, self, cleanup_task)
        # The concrete run, frozen request and cleanup owner now exist. Its slow
        # admission continues in this command's suffix, outside the window/task
        # mutation prefix. The maintenance participation and durable ACK stay owned.
        await handoff_command_lifecycle_prefix()
        if admission_future is not None:
            done, _pending = await asyncio.wait(
                {admission_future, managed_run.task},
                return_when=asyncio.FIRST_COMPLETED,
            )
            if admission_future in done:
                rejection = await admission_future
                if rejection is not None:
                    await self.send_event(AgentEvent(type="command.result", data=rejection))
            elif managed_run.task.cancelled():
                # Cancellation before the runner's first step has no runner
                # catch/finally. Its scheduler owns delivery and this accepted
                # command must complete instead of replaying after reconnect.
                await asyncio.shield(cleanup_task)
                if not run_metadata.get("_turn_admitted"):
                    if run_context.cancel_reason in {"user_interrupted", "user_regenerated"}:
                        if run_context.user_cancel_persistence is not None:
                            await await_task_despite_cancellation(run_context.user_cancel_persistence)
                        await self.command_dispatcher.emit_cancelled_user_message(submitted_command)
                        return str(managed_run.id)
                    raise RuntimeError("Agent run was cancelled before the user turn was durably admitted")
            else:
                delivery_complete = self.run_manager.is_delivery_complete(
                    target_conversation_id,
                    str(managed_run.id),
                )
                if not delivery_complete and not run_metadata.get("_turn_admitted"):
                    await managed_run.task
                if not run_metadata.get("_turn_admitted"):
                    raise RuntimeError(
                        "Agent run exited before the user turn was durably admitted"
                    )
        return str(managed_run.id)

    def schedule_next_queued_user_message(self, conversation_id: str) -> None:
        if self.ws_manager is not None:
            owner = self.ws_manager.execution_session_for_conversation(conversation_id)
            if owner is not None and owner is not self:
                return
        if (
            not conversation_id
            or self.session_lifecycle.is_shutting_down
            or not self.session_lifecycle.recovered_input_workspace_ready(conversation_id)
            or self.running_agent_task_for(conversation_id)
            or self.run_manager.is_queue_steering(conversation_id)
            or self.run_manager.has_pending_lifecycle_cleanup(conversation_id)
        ):
            return
        summary_lookup = getattr(
            self.conversation_repo,
            "get_conversation_summary",
            self.conversation_repo.get_conversation,
        )
        summary = summary_lookup(conversation_id)
        if summary is None or getattr(summary, "archived", False):
            return
        if not self.run_manager.begin_queue_dispatch(conversation_id):
            return
        command = None
        task = None
        adopted = False
        try:
            command = self.run_manager.dequeue_user_message(conversation_id)
            if command is None:
                from backend.services.goal_runtime import continuation_prompt
                from backend.config import load_config
                record = self.conversation_repo.get_conversation(conversation_id)
                if record is None or getattr(record, "archived", False):
                    return
                goal = record.goal
                goals_enabled = load_config(cwd=self.session_lifecycle.workspace_root_for_conversation(record),
                    resolve_credentials=False).feature_flags.enabled("goals")
                if goals_enabled and goal.get("status") == "active" and goal.get("_continuation_pending"):
                    async def continue_goal():
                        try:
                            # The same dispatch owner handles user and automatic input.
                            # Recheck new user arrivals before admitting automatic work.
                            current = await to_thread_cancel_safe(self.conversation_repo.get_conversation, conversation_id)
                            # Handle potential KeyError 'id' if goal is missing or incomplete
                            goal_id = goal.get("id")
                            current_goal = current.goal if current and current.goal else {}
                            if (
                                current is None
                                or getattr(current, "archived", False)
                                or self.run_manager.queued_user_messages(conversation_id)
                                or current_goal.get("id") != goal_id
                                or current_goal.get("status") != "active"
                                or not current_goal.get("_continuation_pending")
                            ):
                                return
                            await self.start_agent_run(continuation_prompt(current.goal), conversation_id=conversation_id,
                                metadata={"_goal_continuation": goal_id})
                        finally:
                            self.run_manager.finish_queue_dispatch(conversation_id)
                            latest = summary_lookup(conversation_id)
                            if (
                                latest is not None
                                and not getattr(latest, "archived", False)
                                and not self.running_agent_task_for(conversation_id)
                            ):
                                self.schedule_next_queued_user_message(conversation_id)
                    with self.event_outbox.bind_client_command("", ""), bind_response_origin(None, ""):
                        task = asyncio.create_task(continue_goal())
                    self.command_dispatcher.track_execution_command_task(task, conversation_id=conversation_id)
                    adopted = True
                return
            command.data["_queued_user_message_dispatch"] = True

            async def _dispatch() -> None:
                settled = False
                dispatch_succeeded = False

                def settle(*, succeeded: bool) -> None:
                    nonlocal settled
                    if settled:
                        return
                    settled = True
                    self.run_manager.finish_user_message_dispatch(
                        conversation_id,
                        command,
                        succeeded=succeeded,
                    )

                try:
                    if not await self.command_dispatcher._validate_executor_input_workspace(command):
                        return
                    await self.send_event(
                        AgentEvent.user_message_queue_updated(
                            status="dequeued",
                            conversation_id=conversation_id,
                            message_id=str(command.data.get("assistant_message_id") or ""),
                            user_message_id=str(command.data.get("user_message_id") or ""),
                            target_message_id=str(command.data.get("assistant_message_id") or ""),
                            turn_mode="follow_up",
                        )
                    )
                    dispatch_succeeded = await self.command_dispatcher._handle_command(command)
                    settle(succeeded=dispatch_succeeded)
                finally:
                    try:
                        if not settled:
                            settle(succeeded=False)
                        run_released = await self.run_manager.wait_for_queue_owned_run(
                            conversation_id, resume_on_abandon=dispatch_succeeded,
                        )
                    finally:
                        self.run_manager.finish_queue_dispatch(conversation_id)
                        self.run_manager.recheck_parent_notification_wake(conversation_id)
                    if (
                        dispatch_succeeded
                        and run_released
                        and not self.running_agent_task_for(conversation_id)
                    ):
                        self.schedule_next_queued_user_message(conversation_id)

            command_id = str(command.data.get("client_command_id") or "")
            origin = (self.ws_manager.session_for_input_origin(str(command.data["_client_queue_key"]))
                if self.ws_manager is not None and command.data.get("_client_queue_key") else self)
            origin_id = origin.session_id if origin is not None else None
            conversation = self.conversation_repo.get_conversation_summary(conversation_id)
            workspace = (self.session_lifecycle.workspace_root_for_conversation(conversation)
                if conversation is not None else "")
            # This task is born during the previous turn's cleanup. Its entire
            # execution, including pre-admission errors, belongs to the queued input.
            with (bind_response_origin(origin_id, command_id),
                  bind_execution_command_scope(self.session_id,
                      CommandScope(conversation_id, str(workspace or ""), command_id)),
                  self.event_outbox.bind_connection_generation(None),
                  self.event_outbox.bind_client_command(command_id, command.type,
                      owner=(conversation_id, str(workspace or "")))):
                task = asyncio.create_task(_dispatch())
            self.command_dispatcher.track_execution_command_task(task, conversation_id=conversation_id)
            adopted = True
        finally:
            if not adopted:
                if task is not None:
                    task.cancel()
                try:
                    if command is not None:
                        self.run_manager.finish_user_message_dispatch(conversation_id, command, succeeded=False)
                finally:
                    self.run_manager.finish_queue_dispatch(conversation_id)

    async def cancel_agent_runs(
        self,
        *,
        conversation_id: str | None = None,
        reason: str = "run_cancelled",
    ) -> bool:
        """Cancel one conversation run, or every run owned by this session."""
        return await self.run_manager.cancel(conversation_id=conversation_id, reason=reason)

    def refresh_tool_registry_if_mcp_changed(
        self, *, allow_when_busy: bool = True,
        workspace_root: Path | None | object = _MCP_REFRESH_SCOPE_UNSET,
        config_snapshot: AppConfig | None = None,
    ) -> bool:
        """Rebuild this session's tool registry when the MCP registry changed.

        A WS session holds a single ``tool_registry``; bumping
        ``mcp_registry_version`` only invalidates the schema cache, so a newly
        connected/removed MCP server stays invisible until the registry itself is
        rebuilt. This compares the live MCP registry version against the session
        snapshot and, on a change, rebuilds via ``bootstrap.create_tool_registry``
        (which re-registers the currently connected MCP proxies) reusing this
        session's existing ``artifact_store``.

        The rebuild always yields a NEW registry object, so an in-flight run that
        already captured the previous registry is never disturbed. MCP status
        hooks pass ``allow_when_busy=False`` to defer to the next idle refresh
        rather than swap the registry while a run is active.

        Returns True iff a rebuild happened.
        """
        if workspace_root is _MCP_REFRESH_SCOPE_UNSET:
            workspace_root = self.session_lifecycle.workspace_root_for_conversation()
        manager = self._mcp_manager_for_workspace(workspace_root)
        current_version = mcp_registry_version(manager)
        manager_snapshot_id = id(manager)
        if (
            current_version == self._mcp_registry_version_snapshot
            and manager_snapshot_id == getattr(self, "_mcp_manager_snapshot_id", 0)
        ):
            return False
        if not allow_when_busy and self._has_active_run():
            return False

        from backend.api import _state

        bootstrap = getattr(_state, "bootstrap", None)
        if bootstrap is None:
            # No bootstrap (e.g. before lifespan startup): leave the snapshot
            # stale so a later call retries once bootstrap is available.
            return False
        try:
            self.tool_registry = bootstrap.create_tool_registry(
                self.artifact_store,
                workspace_root=workspace_root,
                config=config_snapshot if config_snapshot is not None else load_config(cwd=workspace_root, resolve_credentials=False),
                mcp_manager=manager,
            )
        except Exception as exc:  # pragma: no cover - never break a run/inspect
            logger.warning("Failed to rebuild tool registry after MCP change: %s", exc)
            return False
        self._mcp_registry_version_snapshot = current_version
        self._mcp_manager_snapshot_id = manager_snapshot_id
        return True

    def cancel_pending_approvals(
        self,
        *,
        reason: str,
        conversation_id: str | None = None,
    ) -> Awaitable[list[str]]:
        return self._cancel_pending_approvals(
            reason=reason,
            conversation_id=conversation_id,
        )

    def load_active_conversation_snapshot(
        self,
        conversation_id: str,
        snapshot: dict[str, Any] | None,
        *,
        snapshot_revision: int,
        notify: bool = False,
        defer_start: bool = False,
    ) -> bool:
        hydrating = self.conversation_runtime.load_active_conversation_snapshot(
            conversation_id,
            snapshot,
            snapshot_revision=snapshot_revision,
            notify=notify,
            defer_start=defer_start,
            on_hydration_complete=self._on_conversation_hydration_complete,
        )
        if conversation_id == self.active_conversation_id:
            self.refresh_llm_selection()
        return hydrating

    def start_active_conversation_hydration(self, conversation_id: str) -> bool:
        return self.conversation_runtime.start_hydration(conversation_id)

    async def _on_conversation_hydration_complete(self, conversation_id: str) -> None:
        error = self.conversation_runtime.hydration_error
        if error is not None:
            event = AgentEvent.error(str(error), error_type="context", recoverable=True)
            event.data["conversation_id"] = conversation_id
            await self.send_event(event)
        await self.send_payload(
            {
                "type": "conversation.hydration.updated",
                "conversation_id": conversation_id,
                "is_hydrating": False,
            },
            log_context="conversation.hydration.updated",
        )

    def _prepare_retry_from_message(
        self,
        *,
        conversation: Any,
        retry_from_message_id: str,
    ) -> dict[str, Any] | None:
        return self.conversation_runtime.prepare_retry_from_message(
            conversation=conversation,
            retry_from_message_id=retry_from_message_id,
        )

    async def send_payload(
        self,
        payload: dict[str, Any],
        *,
        connection_generation: int | None = None,
        log_context: str,
        envelope: bool = True,
        wait_for_delivery: bool = True,
    ) -> bool:
        command_id = str(payload.get("client_command_id") or self.event_outbox.client_command_id)
        origin = response_origin(command_id)
        if origin != "" and origin != self.session_id and payload.get("type") in {"command.result", "approval.file_diff"}:
            self.event_outbox.record_command_result(payload)
            recipient = self.ws_manager.get_session(origin) if origin is not None else None
            if recipient is not None:
                return await recipient.event_outbox.send_payload(
                    {**payload, "client_command_id": command_id}, connection_generation=recipient.connection_generation,
                    log_context=log_context, envelope=envelope, wait_for_delivery=wait_for_delivery,
                )
            self.event_outbox.capture_undelivered_result({**payload, "client_command_id": command_id})
            return False
        command_scope = (self.event_outbox.bind_client_command("", "")
            if origin != "" and origin != self.session_id else nullcontext())
        with command_scope:
            sent = await self.event_outbox.send_payload(
                payload,
                connection_generation=connection_generation,
                log_context=log_context,
                envelope=envelope,
                wait_for_delivery=wait_for_delivery,
            )
        if self.ws_manager is not None:
            await self.ws_manager.publish_conversation_payload(self, payload)
            if payload.get("type") == "task.update" and "session" in payload:
                self.ws_manager.schedule_observer_runtime_updates(self)
        return sent

    async def send_conversation_list(self, *, archive_navigation: str | None = None) -> bool:
        from backend.workspace.recent_projects import RecentProjectStore
        from backend.conversations.sidebar_order import project_key

        projects = await asyncio.to_thread(RecentProjectStore().list)
        sections = await asyncio.to_thread(self.conversation_repo.thread_sections.list)
        project_keys = {project_key(project.path) for project in projects if project.pinned is not False}
        project_keys.update(project_key(key[8:]) for section in sections for key in section["item_keys"] if key.startswith("project:"))
        directory = await asyncio.to_thread(self.conversation_repo.directory.inventory,
            known_ids=tuple(self._directory_known_ids), since_revision=self._directory_inventory_revision,
            active_id=self.active_conversation_id, project_keys=tuple(project_keys))
        while True:
            if not self.session_lifecycle.foreground_navigation_is_current():
                return False
            owner = self.active_conversation_id
            boundary = self.ws_manager.conversation_stream_lock(owner) if self.ws_manager is not None and owner else nullcontext()
            async with boundary:
                active = await asyncio.to_thread(self.conversation_repo.get_conversation_view, owner) if owner else None
                if owner != self.active_conversation_id:
                    continue
                if not self.session_lifecycle.foreground_navigation_is_current():
                    return False
                if active is not None and (
                    active.get("archived", False)
                    or active.get("conversation_type", "main") != "main"
                ):
                    previous_active_id = owner
                    active = None
                    self.active_conversation_id = owner = None
                    if self.ws_manager is not None and previous_active_id:
                        self.ws_manager.unobserve_conversation_stream(self, previous_active_id)
                if (active is not None and not active.get("ephemeral") and not active.get("attached_to_thread_id")
                        and not any(item["id"] == owner for item in directory["conversations"])):
                    from backend.conversations.models import ConversationSummary

                    directory["conversations"].append(ConversationSummary.from_dict(active).to_dict())
                # Inventory updates change sidebar metadata, not the tool
                # catalog. Capability events own that more expensive projection.
                self._pending_directory_known_ids = (
                    set(self._directory_known_ids) | {item["id"] for item in directory["conversations"]}
                ) - set(directory.get("removed_conversation_ids") or ())
                try:
                    runtime_snapshot = self.runtime_snapshot(include_capabilities=False)
                finally:
                    self._pending_directory_known_ids = None
                if owner != self.active_conversation_id:
                    continue
                payload = {
                    "type": "conversation.list",
                    "conversation_id": owner,
                    "active_conversation_id": owner,
                    **directory,
                    "active_conversation": active,
                    "session": runtime_snapshot,
                    "snapshot_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                }
                if archive_navigation is not None:
                    payload["archive_navigation"] = archive_navigation
                sent = await self.send_payload(payload, log_context="conversation.list", wait_for_delivery=False)
                if sent:
                    self._directory_known_ids.update(item["id"] for item in directory["conversations"])
                    self._directory_known_ids.difference_update(directory["removed_conversation_ids"])
                    self._directory_inventory_revision = directory["inventory_revision"]
                return sent

    async def send_event(self, event: AgentEvent) -> None:
        # Broadcast paths may hand the same AgentEvent instance to multiple
        # sessions.  This method enriches payloads with session-owned fields,
        # so keep the caller's object immutable across deliveries.
        event = AgentEvent(type=event.type, data=dict(event.data))
        # Raw provider frames are an in-process SDK/extension surface. The
        # renderer receives typed text, tool, citation, usage, and Inspector
        # projections instead; forwarding ``sdk_only`` frames would put raw
        # reasoning, tool arguments, or provider bodies in browser memory even
        # when the UI deliberately ignores them.
        if event.type == "stream_event" and bool(
            event.data.get("sdk_only", True)
        ):
            return
        # Raw provider reasoning with timeline visibility is intentionally
        # live-only. Hide only explicit debug/internal frames here; the
        # broader replay predicate is applied by the outbox/store boundary.
        if is_hidden_provider_reasoning_event(event.to_ws_message()):
            return
        # Notices are transcript state, not session-global toasts. Producers in
        # the agent loop already stamp their immutable run owner; command-side
        # notices use the server-owned active conversation at the transport
        # boundary so a replay cannot attach them to whichever conversation the
        # renderer happens to have open later.
        if event.type == "system_notice" and not str(
            event.data.get("conversation_id") or ""
        ).strip():
            active_conversation_id = str(slash_conversation_id() or self.active_conversation_id or "").strip()
            if active_conversation_id:
                event.data["conversation_id"] = active_conversation_id
        if event.type == "command.result":
            command_id = self.event_outbox.client_command_id
            command_owner = self.event_outbox.client_command_owner
            details = event.data.get("data")
            result_data = dict(details) if isinstance(details, dict) else {}
            if command_id:
                result_data.setdefault("client_command_id", command_id)
            if "conversation_id" in event.data:
                conversation_owner = event.data["conversation_id"]
            elif "conversation_id" in result_data:
                conversation_owner = result_data["conversation_id"]
            elif command_owner is not None:
                conversation_owner = command_owner[0]
            else:
                conversation_owner = slash_conversation_id() or self.active_conversation_id
            conversation_id = str(conversation_owner or "").strip()
            if conversation_owner is not None:
                event.data.setdefault("conversation_id", conversation_id)
                result_data.setdefault("conversation_id", conversation_id)
            if "workspace_root" in event.data:
                workspace_owner = event.data["workspace_root"]
            elif "workspace_root" in result_data:
                workspace_owner = result_data["workspace_root"]
            else:
                workspace_owner = command_owner[1] if command_owner is not None else None
            if workspace_owner is not None:
                workspace_root = str(workspace_owner)
                event.data.setdefault("workspace_root", workspace_root)
                result_data.setdefault("workspace_root", workspace_root)
            if result_data:
                event.data["data"] = result_data
        # Raw provider/tool traces are retained server-side and fetched only
        # when the user opens a concrete Inspector entry. This keeps the live
        # chat stream and client store compact without losing diagnostics.
        if event.type == "inspector.update" and not event.data.get("diagnostics_loaded"):
            target_kind = str(event.data.get("target_kind") or "message")
            target_id = str(event.data.get("target_id") or "").strip()
            diagnostic_payload = event.data.get("payload")
            if target_id and isinstance(diagnostic_payload, dict):
                event.data["payload"] = self.diagnostic_store.put(
                    target_kind,
                    target_id,
                    diagnostic_payload,
                    conversation_id=str(event.data.get("conversation_id") or ""),
                )
        elif event.type == "item.completed":
            # ``tool_calls`` is adapter-local metadata consumed by Pi before
            # the event reaches this transport boundary. Sending it again to
            # the renderer duplicates tool arguments that already have typed
            # tool_call events and creates a second, unused projection path.
            event.data.pop("tool_calls", None)
            provider_raw = provider_raw_from_event_data(event.data)
            if isinstance(provider_raw, dict) and provider_raw:
                item = event.data.get("item")
                item_id = str(item.get("id") or "") if isinstance(item, dict) else ""
                trace_id = str(
                    provider_raw.get("trace_id")
                    or f"{event.data.get('message_id') or event.data.get('conversation_id') or item_id or 'provider'}:provider:item"
                )
                event.data["provider_raw"] = self.diagnostic_store.put(
                    "provider",
                    trace_id,
                    provider_raw,
                    conversation_id=str(event.data.get("conversation_id") or ""),
                )
                event.data.pop("providerRaw", None)
        elif event.type == "done":
            provider_raw = provider_raw_from_event_data(event.data)
            if isinstance(provider_raw, dict) and provider_raw:
                trace_id = str(
                    provider_raw.get("trace_id")
                    or f"{event.data.get('message_id') or event.data.get('conversation_id') or 'provider'}:provider:done"
                )
                event.data["provider_raw"] = self.diagnostic_store.put(
                    "provider",
                    trace_id,
                    provider_raw,
                    conversation_id=str(event.data.get("conversation_id") or ""),
                )
                event.data.pop("providerRaw", None)
        target_conversation_id = str(event.data.get("conversation_id") or "").strip()
        if (
            _requires_conversation_owner(event.type, event.data)
            and not target_conversation_id
        ):
            logger.warning(
                "Dropping conversation-scoped event without conversation_id: type=%s session=%s keys=%s",
                event.type,
                self.session_id,
                sorted(event.data.keys()),
            )
            return
        target_workspace_root = str(event.data.get("workspace_root") or "").strip()
        if event.type in WORKSPACE_SCOPED_EVENT_TYPES and not target_workspace_root:
            logger.warning(
                "Dropping workspace-scoped event without workspace_root: type=%s session=%s keys=%s",
                event.type,
                self.session_id,
                sorted(event.data.keys()),
            )
            return
        # Stream state is the reconnect snapshot. Validate a session
        # projection before mutating it; EventOutbox repeats the same contract
        # at the transport boundary, but a rejected payload must not leave an
        # in-memory snapshot for an event that never reached the wire/log.
        payload = self._build_ws_payload(event)
        if target_conversation_id:
            payload.setdefault("conversation_id", target_conversation_id)
            if event.type in _TURN_MESSAGE_SCOPED_EVENT_TYPES:
                stream_state = getattr(self, "_conversation_streams", {}).get(target_conversation_id)
                message_id = str((stream_state or {}).get("message_id") or "").strip()
                if message_id and not str(payload.get("message_id") or "").strip():
                    payload["message_id"] = message_id
        try:
            validate_session_projection_payload(payload)
        except ValueError as exc:
            logger.warning(
                "Dropping invalid session/conversation event before state projection: "
                "type=%s session=%s error=%s",
                event.type,
                self.session_id,
                exc,
            )
            return
        # The wire payload may acquire the stream's canonical owner when a
        # producer omitted it (for example, a command-side event emitted while
        # the assistant placeholder is already active).  Feed that same owner
        # projection into the reconnect reducer; otherwise a late event can
        # bypass the message fence even though the browser received the right
        # owner on the wire.  Keep this as a narrow copy of owner fields rather
        # than passing the transformed control payload: ``ask_user`` is still
        # reduced as its source event type while its wire shape is
        # ``control_request``.
        await self._publish_stream_projection(event, payload, target_conversation_id)
        if self.ws_manager is not None and target_conversation_id:
            run_context = self.run_manager.context_for(target_conversation_id)
            runtime = run_context.environment_thread_runtime if run_context is not None else None
            if runtime is None:
                runtime = self.ws_manager.execution_contexts.thread_runtime_for(
                    self.conversation_repo.store_instance_id(), target_conversation_id)
            if runtime is not None and runtime.realtime_runtime is not None:
                from websockets.exceptions import ConnectionClosed
                try:
                    await runtime.realtime_runtime.observe_backend_event(event.type, payload)
                except ConnectionClosed as exc:
                    await runtime.realtime_runtime._send("error", message=str(exc))
        if event.type not in _NOTIFICATION_HOOK_EVENT_TYPES:
            return
        from backend.hooks.manager import get_hook_manager_for_session

        hook_scope_id = str(payload.get("conversation_id") or self.active_conversation_id or self.session_id)
        hook_manager = get_hook_manager_for_session(hook_scope_id, owner_session_id=self.session_id)
        # Notification is observational work. It must not hold up the
        # authoritative WebSocket projection or make a started child appear
        # only after it has completed. Keep the task session-owned so shutdown
        # can cancel and drain it with explicit cleanup accounting.
        hook_task = asyncio.create_task(
            self._run_notification_hook_for_event(event, dict(payload), hook_manager),
            name=f"notification-hook:{event.type}",
        )
        self._notification_hook_tasks.add(hook_task)
        hook_task.add_done_callback(self._notification_hook_tasks.discard)
        hook_task.add_done_callback(_consume_task_result)

    async def _run_notification_hook_for_event(self, event: AgentEvent, payload: dict[str, Any], hook_manager: Any | None) -> None:
        from backend.hooks.runtime import run_notification_hook_for_event

        await run_notification_hook_for_event(event_type=event.type, payload=payload, hook_manager=hook_manager)

    async def _publish_stream_projection(self, event: AgentEvent, payload: dict[str, Any], conversation_id: str) -> None:
        boundary = (self.ws_manager.conversation_stream_lock(conversation_id)
            if self.ws_manager is not None and conversation_id else nullcontext())
        async with boundary:
            projection_data = dict(event.data)
            for owner_key in ("conversation_id", "message_id", "turn_id"):
                owner_value = payload.get(owner_key)
                if owner_value not in (None, "") and not projection_data.get(owner_key):
                    projection_data[owner_key] = owner_value
            if event.type != "stream_resume":
                stream = apply_stream_event(self._conversation_streams, conversation_id, event.type, projection_data)
                if (stream is not None and payload.get("message_id") == stream.get("message_id")
                    and (not payload.get("turn_id") or payload["turn_id"] == stream.get("turn_id"))):
                    payload["source_event_seq"] = stream["event_seq"]
            if event.type in {"approval_request", "ask_user", "request_user_input"}:
                request_id = str(payload.get("request_id") or payload.get("tool_call_id")
                    or event.data.get("request_id") or event.data.get("tool_call_id") or "").strip()
                if request_id:
                    self.turn_wait_state.pending_approval_payloads[request_id] = dict(payload)
            await self.send_payload(payload, log_context=f"event:{event.type}", wait_for_delivery=False)

    def _build_ws_payload(self, event: AgentEvent) -> dict[str, Any]:
        if event.type == "approval_request":
            return self.build_approval_request_payload(event)

        if event.type == "request_user_input":
            payload = {
                "type": "control_request",
                "request_id": event.data["tool_call_id"],
                "request": {
                    "subtype": "request_user_input",
                    "tool_use_id": event.data["tool_call_id"],
                    "questions": event.data["questions"],
                    "isBlocking": event.data["isBlocking"],
                },
            }
            for key in ("conversation_id", "turn_id", "message_id", "workspace_root", "permission_mode", "workspace_scope"):
                value = event.data.get(key)
                if value not in (None, ""):
                    payload[key] = value
            return payload

        if event.type == "ask_user":
            request_id = str(event.data.get("tool_call_id", "")).strip()
            question = str(event.data.get("question", "")).strip()
            request: dict[str, Any] = {
                "subtype": "elicitation",
                "tool_use_id": request_id,
                "prompt": question,
                "question": question,
            }
            for key in ("options", "choices", "allowed_values"):
                values = event.data.get(key)
                if isinstance(values, list):
                    request[key] = list(values)
            schema = event.data.get("schema")
            if isinstance(schema, dict):
                request["schema"] = dict(schema)
            for key in ("mode", "_meta"):
                if key in event.data:
                    request[key] = event.data[key]
            control_payload = {
                "type": "control_request",
                "request_id": request_id,
                "request": request,
            }
            # Keep the same turn/message ownership metadata as the approval
            # control path. The renderer uses these fields to bind an
            # elicitation to the assistant item that requested it.
            for key in (
                "conversation_id",
                "turn_id",
                "message_id",
                "workspace_root",
                "permission_mode",
                "workspace_scope",
                "timeout_seconds",
                "expires_at",
            ):
                value = event.data.get(key)
                if value not in (None, ""):
                    control_payload[key] = value
            return control_payload

        return event.to_ws_message()
